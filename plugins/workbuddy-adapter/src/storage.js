/* 持久化：插件数据目录内原子 JSON 文件 + 凭据加密 + API Key/会话绑定存储。 */
import fs from 'node:fs';
import path from 'node:path';
import { randomHex } from './crypto.js';
import { decryptJson, encryptJson, deriveKey, sha256Hex } from './crypto.js';
import { ApiError } from './errors.js';
import { CHECKIN_RECORDS_FILE, CHECKIN_SETTINGS_FILE } from './constants.js';

const ACCOUNT_ID_PATTERN = /^acc_[a-f0-9]{16}$/;
const KEY_ID_PATTERN = /^key_[a-f0-9]{16}$/;

function isPlainObject(value) {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

export function isValidAccountId(id) {
  return ACCOUNT_ID_PATTERN.test(String(id || ''));
}

export function isValidKeyId(id) {
  return KEY_ID_PATTERN.test(String(id || ''));
}

export function createStore({ dataDir, getCredentialKey }) {
  if (!dataDir) throw new Error('dataDir is required');
  if (typeof getCredentialKey !== 'function') throw new Error('getCredentialKey is required');
  fs.mkdirSync(dataDir, { recursive: true, mode: 0o700 });

  let writeQueue = Promise.resolve();
  let keyCache = { passHash: '', key: null };

  // P1-7：进程内已解析缓存（写穿透）；网关热路径读账号/Key/绑定不再每请求同步整读文件。
  // 数据目录仅本插件进程写入（含写锁内变更），读时返回克隆，避免调用方改动缓存对象。
  const parsedCache = new Map();

  function cloneData(value) {
    return value === null || typeof value !== 'object' ? value : structuredClone(value);
  }

  function filePath(name) {
    return path.join(dataDir, name);
  }

  function readJson(name, fallback) {
    if (parsedCache.has(name)) return cloneData(parsedCache.get(name));
    const target = filePath(name);
    try {
      const stat = fs.lstatSync(target);
      if (!stat.isFile() || stat.isSymbolicLink()) {
        throw new ApiError(500, 'storage_corrupt', `存储文件异常：${name}`);
      }
      const text = fs.readFileSync(target, 'utf8');
      const parsed = JSON.parse(text);
      if (isPlainObject(parsed)) {
        parsedCache.set(name, parsed);
        return cloneData(parsed);
      }
      return fallback;
    } catch (error) {
      if (error?.code === 'ENOENT') return fallback;
      if (error instanceof ApiError) throw error;
      throw new ApiError(500, 'storage_corrupt', `存储文件无法读取：${name}`);
    }
  }

  function writeJson(name, value) {
    const target = filePath(name);
    const tmp = `${target}.tmp-${randomHex(6)}`;
    const text = JSON.stringify(value);
    fs.writeFileSync(tmp, text, { encoding: 'utf8', mode: 0o600 });
    fs.renameSync(tmp, target);
    parsedCache.set(name, cloneData(value));
  }

  function withWriteLock(fn) {
    const run = writeQueue.then(fn);
    writeQueue = run.catch(() => {});
    return run;
  }

  function getKey() {
    const credentialKey = getCredentialKey();
    if (typeof credentialKey !== 'string' || credentialKey.length === 0) {
      throw new ApiError(409, 'config_required', '请先在插件配置中设置“凭据加密密钥”');
    }
    const passHash = sha256Hex(credentialKey);
    if (keyCache.key && keyCache.passHash === passHash) return keyCache.key;
    let meta = readJson('meta.json', null);
    if (!meta || typeof meta.salt !== 'string' || !/^[a-f0-9]{32}$/.test(meta.salt)) {
      meta = { version: 1, salt: randomHex(16), createdAt: new Date().toISOString() };
      writeJson('meta.json', meta);
    }
    const key = deriveKey(credentialKey, meta.salt);
    keyCache = { passHash, key };
    return key;
  }

  function clearKeyCache() {
    keyCache = { passHash: '', key: null };
  }

  function seal(value) {
    return encryptJson(getKey(), value);
  }

  function unseal(sealed) {
    const key = getKey();
    try {
      const value = decryptJson(key, sealed);
      if (!isPlainObject(value)) throw new Error('bad sealed value');
      return value;
    } catch {
      throw new ApiError(
        409,
        'credential_key_mismatch',
        '账号凭据无法解密：请恢复原“凭据加密密钥”，或删除账号后重新导入/授权',
      );
    }
  }

  // ---------- accounts ----------

  function readAccountsFile() {
    const data = readJson('accounts.json', { version: 1, accounts: {} });
    if (!isPlainObject(data.accounts)) return { version: 1, accounts: {} };
    return data;
  }

  function listAccounts() {
    const file = readAccountsFile();
    return Object.values(file.accounts)
      .filter(isPlainObject)
      .sort((a, b) => String(a.createdAt || '').localeCompare(String(b.createdAt || '')));
  }

  function getAccount(id) {
    if (!isValidAccountId(id)) return null;
    return readAccountsFile().accounts[id] || null;
  }

  function saveAccount(account) {
    if (!isValidAccountId(account?.id)) throw new Error('invalid account id');
    return withWriteLock(() => {
      const file = readAccountsFile();
      file.accounts[account.id] = account;
      writeJson('accounts.json', file);
      return account;
    });
  }

  function mutateAccounts(mutator) {
    return withWriteLock(() => {
      const file = readAccountsFile();
      const result = mutator(file.accounts);
      if (result?.changed !== false) writeJson('accounts.json', file);
      return result?.value;
    });
  }

  const GATEWAY_MERGE_FIELDS = [
    'stats',
    'cooldown',
    'errCount',
    'errWindowStart',
    'lastError',
    'lastUsedAt',
    'lastPickedAt',
    'authExpired',
  ];

  /**
   * 网关热路径（P0-2）：锁内重读 → mutator(current) 返回的补丁按白名单字段合并到**当前**记录 → 写回。
   * 记录已不存在则 no-op（不复活已删账号）；不写 authCipher；不翻转 enabled。
   */
  function mutateAccount(id, mutator) {
    if (!isValidAccountId(id)) return Promise.resolve(null);
    return withWriteLock(async () => {
      const file = readAccountsFile();
      const current = file.accounts[id];
      if (!isPlainObject(current)) return null;
      const patch = await mutator(current);
      if (!isPlainObject(patch)) return current;
      for (const key of GATEWAY_MERGE_FIELDS) {
        if (patch[key] !== undefined) current[key] = patch[key];
      }
      writeJson('accounts.json', file);
      return current;
    });
  }

  /** token 刷新结果合并（single-flight 后写回）：只写 authCipher / authExpired / lastError / updatedAt。 */
  function mergeAccountAuth(id, patch) {
    if (!isValidAccountId(id)) return Promise.resolve(null);
    return withWriteLock(() => {
      const file = readAccountsFile();
      const current = file.accounts[id];
      if (!isPlainObject(current)) return null;
      if (patch.authCipher !== undefined && patch.authCipher !== null) {
        current.authCipher = patch.authCipher;
      }
      if (patch.authExpired !== undefined) current.authExpired = Boolean(patch.authExpired);
      if (patch.lastError !== undefined) current.lastError = patch.lastError;
      current.updatedAt = new Date().toISOString();
      writeJson('accounts.json', file);
      return current;
    });
  }

  function deleteAccount(id) {
    if (!isValidAccountId(id)) return Promise.resolve(false);
    return withWriteLock(() => {
      const file = readAccountsFile();
      if (!Object.hasOwn(file.accounts, id)) return false;
      delete file.accounts[id];
      writeJson('accounts.json', file);
      return true;
    });
  }

  // ---------- API keys ----------

  function readKeysFile() {
    const data = readJson('api-keys.json', { version: 1, keys: {} });
    if (!isPlainObject(data.keys)) return { version: 1, keys: {} };
    return data;
  }

  function listKeys() {
    return Object.values(readKeysFile().keys)
      .filter(isPlainObject)
      .sort((a, b) => String(a.createdAt || '').localeCompare(String(b.createdAt || '')));
  }

  function getKeyRecord(id) {
    if (!isValidKeyId(id)) return null;
    return readKeysFile().keys[id] || null;
  }

  function saveKeyRecord(record) {
    if (!isValidKeyId(record?.id)) throw new Error('invalid key id');
    return withWriteLock(() => {
      const file = readKeysFile();
      file.keys[record.id] = record;
      writeJson('api-keys.json', file);
      return record;
    });
  }

  const keyTouchCache = new Map(); // keyId -> 最近落盘时间（内存，节流）
  const KEY_TOUCH_INTERVAL_MS = 30_000;

  /**
   * 网关路径专用（P0-2）：只更新 lastUsedAt，记录不存在则 no-op——不整条回写鉴权时读到的记录，
   * 避免与 rotateKey/deleteKey 交错后复活旧哈希或已删 Key；同 Key 至多每 30 秒落盘一次。
   */
  function touchKeyRecord(id, nowMs = Date.now()) {
    if (!isValidKeyId(id)) return Promise.resolve(false);
    const last = keyTouchCache.get(id) || 0;
    if (nowMs - last < KEY_TOUCH_INTERVAL_MS) return Promise.resolve(true);
    keyTouchCache.set(id, nowMs);
    return withWriteLock(() => {
      const file = readKeysFile();
      const current = file.keys[id];
      if (!isPlainObject(current)) return false;
      current.lastUsedAt = new Date(nowMs).toISOString();
      writeJson('api-keys.json', file);
      return true;
    });
  }

  function deleteKeyRecord(id) {
    if (!isValidKeyId(id)) return Promise.resolve(false);
    return withWriteLock(() => {
      const file = readKeysFile();
      if (!Object.hasOwn(file.keys, id)) return false;
      delete file.keys[id];
      writeJson('api-keys.json', file);
      return true;
    });
  }

  // ---------- session bindings ----------

  function readBindings() {
    const data = readJson('bindings.json', { version: 1, bindings: {}, switchEvents: {} });
    return {
      version: 1,
      bindings: isPlainObject(data.bindings) ? data.bindings : {},
      switchEvents: isPlainObject(data.switchEvents) ? data.switchEvents : {},
    };
  }

  function saveBindings(state) {
    return withWriteLock(() => {
      writeJson('bindings.json', {
        version: 1,
        bindings: isPlainObject(state?.bindings) ? state.bindings : {},
        switchEvents: isPlainObject(state?.switchEvents) ? state.switchEvents : {},
      });
    });
  }

  const BINDING_WRITE_THROTTLE_MS = 60_000;

  function bindingShapeOf(entry) {
    const { updatedAt, ...rest } = entry;
    void updatedAt;
    return JSON.stringify(rest);
  }

  /**
   * 网关路径（P0-2）：锁内重读 → 把 patch 中的绑定以「updatedAt 较新者胜出」合并 → 写回。
   * 避免并发请求各自整份快照后写覆盖先写（丢绑定）。
   * P1-7：亲和命中只刷新 updatedAt 且距上次落盘不足 60 秒时不写盘；无实际变化不写。
   */
  function mergeBindings(patch) {
    return withWriteLock(() => {
      const file = readBindings();
      const bindings = { ...file.bindings };
      let changed = false;
      for (const [key, entry] of Object.entries(patch?.bindings || {})) {
        if (!isPlainObject(entry)) continue;
        const existing = bindings[key];
        const nextAt = Number(entry.updatedAt) || 0;
        const prevAt = Number(existing?.updatedAt) || 0;
        if (existing && bindingShapeOf(existing) === bindingShapeOf(entry) && nextAt - prevAt < BINDING_WRITE_THROTTLE_MS) {
          continue;
        }
        if (!existing || nextAt >= prevAt) {
          if (!existing || JSON.stringify(existing) !== JSON.stringify(entry)) {
            bindings[key] = entry;
            changed = true;
          }
        }
      }
      const switchEvents = { ...file.switchEvents };
      for (const [key, list] of Object.entries(patch?.switchEvents || {})) {
        if (!Array.isArray(list)) continue;
        // 同一毫秒的多次切换时间戳可能相同：按长度取较全的一份（不按值去重）
        const current = Array.isArray(switchEvents[key]) ? switchEvents[key] : [];
        if (list.length > current.length || (list.length === current.length && JSON.stringify(list) !== JSON.stringify(current))) {
          switchEvents[key] = [...list];
          changed = true;
        }
      }
      if (changed) writeJson('bindings.json', { version: 1, bindings, switchEvents });
      return { changed };
    });
  }

  // ---------- 每日签到（v0.2.4 追加） ----------
  // 独立文件（固定文件名常量，路径不含任何用户输入）；不写入 accounts.json、不扩展 GATEWAY_MERGE_FIELDS、不改 migrate。
  const CHECKIN_FILE_MAX_BYTES = 1024 * 1024;

  /**
   * 严格读取（T-06.5 / D-7 fail-closed）：文件缺失 → null；
   * 存在但不可解析 / 非普通文件 / 符号链接 / 顶层不是对象 → storage_corrupt（不缓存，调用方据此停发）。
   */
  function readCheckinFile(name) {
    if (parsedCache.has(name)) return cloneData(parsedCache.get(name));
    const target = filePath(name);
    let text;
    try {
      const stat = fs.lstatSync(target);
      if (!stat.isFile() || stat.isSymbolicLink()) {
        throw new ApiError(500, 'storage_corrupt', `存储文件异常：${name}`);
      }
      text = fs.readFileSync(target, 'utf8');
    } catch (error) {
      if (error?.code === 'ENOENT') return null;
      if (error instanceof ApiError) throw error;
      throw new ApiError(500, 'storage_corrupt', `存储文件无法读取：${name}`);
    }
    let parsed;
    try {
      parsed = JSON.parse(text);
    } catch {
      throw new ApiError(500, 'storage_corrupt', `存储文件无法解析：${name}`);
    }
    if (!isPlainObject(parsed)) throw new ApiError(500, 'storage_corrupt', `存储文件格式异常：${name}`);
    parsedCache.set(name, parsed);
    return cloneData(parsed);
  }

  /** 原子写（临时文件 + rename、0600）+ 体积上限；写失败抛错，调用方不得在失败后发请求。 */
  function writeCheckinFile(name, value) {
    if (!isPlainObject(value)) throw new ApiError(500, 'storage_corrupt', '签到数据格式异常');
    const target = filePath(name);
    const text = JSON.stringify(value);
    if (Buffer.byteLength(text, 'utf8') > CHECKIN_FILE_MAX_BYTES) {
      throw new ApiError(500, 'storage_corrupt', '签到数据超过体积上限');
    }
    const tmp = `${target}.tmp-${randomHex(6)}`;
    fs.writeFileSync(tmp, text, { encoding: 'utf8', mode: 0o600 });
    fs.renameSync(tmp, target);
    parsedCache.set(name, cloneData(value));
  }

  return {
    dataDir,
    getKey,
    clearKeyCache,
    seal,
    unseal,
    listAccounts,
    getAccount,
    saveAccount,
    mutateAccounts,
    mutateAccount,
    mergeAccountAuth,
    deleteAccount,
    readCheckinRecords: () => readCheckinFile(CHECKIN_RECORDS_FILE),
    writeCheckinRecords: (value) => writeCheckinFile(CHECKIN_RECORDS_FILE, value),
    readCheckinSettings: () => readCheckinFile(CHECKIN_SETTINGS_FILE),
    writeCheckinSettings: (value) => writeCheckinFile(CHECKIN_SETTINGS_FILE, value),
    listKeys,
    getKeyRecord,
    saveKeyRecord,
    touchKeyRecord,
    deleteKeyRecord,
    readBindings,
    saveBindings,
    mergeBindings,
  };
}

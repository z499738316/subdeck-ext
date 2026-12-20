/* 持久化：插件数据目录内原子 JSON 文件 + 凭据加密 + API Key/会话绑定存储。 */
import fs from 'node:fs';
import path from 'node:path';
import { randomHex } from './crypto.js';
import { decryptJson, encryptJson, deriveKey, sha256Hex } from './crypto.js';
import { ApiError } from './errors.js';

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

  function filePath(name) {
    return path.join(dataDir, name);
  }

  function readJson(name, fallback) {
    const target = filePath(name);
    try {
      const stat = fs.lstatSync(target);
      if (!stat.isFile() || stat.isSymbolicLink()) {
        throw new ApiError(500, 'storage_corrupt', `存储文件异常：${name}`);
      }
      const text = fs.readFileSync(target, 'utf8');
      const parsed = JSON.parse(text);
      return isPlainObject(parsed) ? parsed : fallback;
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
    deleteAccount,
    listKeys,
    getKeyRecord,
    saveKeyRecord,
    deleteKeyRecord,
    readBindings,
    saveBindings,
  };
}

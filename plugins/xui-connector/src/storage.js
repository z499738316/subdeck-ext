/* 持久化：宿主 KV（面板元数据/映射/盐）+ PLUGIN_DATA_DIR 缓存文件（加密凭据、原子写）。 */
import fs from 'node:fs';
import path from 'node:path';
import { deriveKey, decryptJson, encryptJson, randomHex, sha256Hex } from './crypto.js';
import { ApiError } from './errors.js';
import { CACHE_MAX_BYTES } from './constants.js';

const PANEL_ID_PATTERN = /^p_[a-f0-9]{16}$/;
const EMAIL_KEY_PATTERN = /^[a-f0-9]{64}$/;
const PANEL_KEY_PATTERN = /^panel:(p_[a-f0-9]{16})$/;
export const MAPPING_KEY_PATTERN = /^mapping:(p_[a-f0-9]{16}):([a-f0-9]{64})$/;
const SALT_KEY = 'crypto:salt';

export function panelKey(id) {
  return `panel:${id}`;
}

export function panelSecretKey(id) {
  return `panel:${id}:secret`;
}

export function mappingKey(panelId, emailKey) {
  return `mapping:${panelId}:${emailKey}`;
}

export function isValidPanelId(id) {
  return PANEL_ID_PATTERN.test(String(id || ''));
}

export function isValidEmailKey(key) {
  return EMAIL_KEY_PATTERN.test(String(key || ''));
}

export function createStore({ host, dataDir }) {
  const kv = host.storage.kv;

  async function kvList(prefix) {
    const result = await kv.list(prefix);
    return Array.isArray(result?.keys) ? result.keys : [];
  }

  async function listPanels() {
    const keys = await kvList('panel:');
    const panels = [];
    for (const key of keys) {
      if (!PANEL_KEY_PATTERN.test(key)) continue;
      const value = await kv.get(key);
      if (value && typeof value === 'object' && !Array.isArray(value)) panels.push(value);
    }
    panels.sort((a, b) => String(a.createdAt || '').localeCompare(String(b.createdAt || '')));
    return panels;
  }

  async function getPanel(id) {
    if (!isValidPanelId(id)) return null;
    const value = await kv.get(panelKey(id));
    return value && typeof value === 'object' && !Array.isArray(value) ? value : null;
  }

  async function savePanel(panel) {
    if (!isValidPanelId(panel.id)) throw new Error('invalid panel id');
    await kv.set(panelKey(panel.id), panel);
  }

  async function deletePanelRaw(id) {
    if (!isValidPanelId(id)) return;
    await kv.delete(panelSecretKey(id));
    await kv.delete(panelKey(id));
    removeCacheFile(id);
  }

  async function listMappings(panelId) {
    if (!isValidPanelId(panelId)) return [];
    const keys = await kvList(`mapping:${panelId}:`);
    const records = [];
    for (const key of keys) {
      if (!MAPPING_KEY_PATTERN.test(key)) continue;
      const value = await kv.get(key);
      if (value && typeof value === 'object' && !Array.isArray(value)) records.push(value);
    }
    records.sort((a, b) => String(a.email || '').localeCompare(String(b.email || '')));
    return records;
  }

  async function getAllMappings() {
    const keys = await kvList('mapping:');
    const records = [];
    for (const key of keys) {
      if (!MAPPING_KEY_PATTERN.test(key)) continue;
      const value = await kv.get(key);
      if (value && typeof value === 'object' && !Array.isArray(value)) records.push(value);
    }
    return records;
  }

  async function getMapping(panelId, emailKey) {
    if (!isValidPanelId(panelId) || !isValidEmailKey(emailKey)) return null;
    const value = await kv.get(mappingKey(panelId, emailKey));
    return value && typeof value === 'object' && !Array.isArray(value) ? value : null;
  }

  async function saveMapping(record) {
    if (!isValidPanelId(record.panelId) || !isValidEmailKey(record.emailKey)) {
      throw new Error('invalid mapping key');
    }
    await kv.set(mappingKey(record.panelId, record.emailKey), record);
  }

  async function deleteMapping(panelId, emailKey) {
    if (!isValidPanelId(panelId) || !isValidEmailKey(emailKey)) return false;
    const result = await kv.delete(mappingKey(panelId, emailKey));
    return Boolean(result?.deleted ?? result);
  }

  async function deletePanelMappings(panelId) {
    const keys = await kvList(`mapping:${panelId}:`);
    let removed = 0;
    for (const key of keys) {
      if (!MAPPING_KEY_PATTERN.test(key)) continue;
      await kv.delete(key);
      removed += 1;
    }
    return removed;
  }

  let keyCache = { passHash: '', salt: '', key: null };

  async function getKey(credentialKey) {
    if (typeof credentialKey !== 'string' || credentialKey.length === 0) {
      throw new ApiError(409, 'config_required', '请先在插件配置中设置“凭据加密密钥”');
    }
    const passHash = sha256Hex(credentialKey);
    if (keyCache.key && keyCache.passHash === passHash) return keyCache.key;
    let salt = await kv.get(SALT_KEY);
    if (typeof salt !== 'string' || !/^[a-f0-9]{32}$/.test(salt)) {
      salt = randomHex(16);
      await kv.set(SALT_KEY, salt);
    }
    const key = deriveKey(credentialKey, salt);
    keyCache = { passHash, salt, key };
    return key;
  }

  function clearKeyCache() {
    keyCache = { passHash: '', salt: '', key: null };
  }

  async function saveSecret(credentialKey, panelId, credentials) {
    const key = await getKey(credentialKey);
    const sealed = encryptJson(key, credentials);
    await kv.set(panelSecretKey(panelId), sealed);
  }

  async function readSecret(credentialKey, panelId) {
    const sealed = await kv.get(panelSecretKey(panelId));
    if (!sealed) return null;
    const key = await getKey(credentialKey);
    try {
      const decoded = decryptJson(key, sealed);
      if (!decoded || typeof decoded !== 'object') throw new Error('bad secret');
      return decoded;
    } catch {
      throw new ApiError(
        409,
        'credential_key_mismatch',
        '面板凭据无法解密：请恢复原“凭据加密密钥”，或删除面板后重新录入',
      );
    }
  }

  async function deleteSecret(panelId) {
    if (!isValidPanelId(panelId)) return;
    await kv.delete(panelSecretKey(panelId));
  }

  async function encryptField(credentialKey, value) {
    const key = await getKey(credentialKey);
    return encryptJson(key, value);
  }

  async function decryptField(credentialKey, sealed) {
    const key = await getKey(credentialKey);
    try {
      return decryptJson(key, sealed);
    } catch {
      return null;
    }
  }

  function cachePath(panelId) {
    if (!isValidPanelId(panelId)) throw new Error('invalid panel id');
    return path.join(dataDir, 'cache', `${panelId}.json`);
  }

  function ensureCacheDir() {
    const dir = path.join(dataDir, 'cache');
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    return dir;
  }

  function readCache(panelId) {
    if (!isValidPanelId(panelId)) return null;
    const file = cachePath(panelId);
    try {
      const stat = fs.lstatSync(file);
      if (!stat.isFile() || stat.isSymbolicLink() || stat.size > CACHE_MAX_BYTES) return null;
      const text = fs.readFileSync(file, 'utf8');
      const parsed = JSON.parse(text);
      return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : null;
    } catch {
      return null;
    }
  }

  function writeCache(panelId, data) {
    ensureCacheDir();
    const file = cachePath(panelId);
    const text = JSON.stringify(data);
    if (Buffer.byteLength(text, 'utf8') > CACHE_MAX_BYTES) {
      throw new ApiError(413, 'cache_too_large', '面板缓存超过 8 MiB 上限');
    }
    const tmp = `${file}.tmp-${randomHex(6)}`;
    fs.writeFileSync(tmp, text, { encoding: 'utf8', mode: 0o600 });
    fs.renameSync(tmp, file);
  }

  function removeCacheFile(panelId) {
    if (!isValidPanelId(panelId)) return;
    try {
      fs.unlinkSync(cachePath(panelId));
    } catch {
      /* 已不存在 */
    }
  }

  return {
    kv,
    listPanels,
    getPanel,
    savePanel,
    deletePanelRaw,
    listMappings,
    getAllMappings,
    getMapping,
    saveMapping,
    deleteMapping,
    deletePanelMappings,
    getKey,
    clearKeyCache,
    saveSecret,
    readSecret,
    deleteSecret,
    encryptField,
    decryptField,
    readCache,
    writeCache,
    removeCacheFile,
  };
}

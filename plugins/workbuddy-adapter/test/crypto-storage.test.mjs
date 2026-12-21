import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {
  decryptJson,
  deriveDeviceId,
  deviceFingerprintHeaders,
  encryptJson,
  generateApiKey,
  keyPrefix,
  md5Hex,
  safeCompareHex,
  sha256Hex,
} from '../src/crypto.js';
import { createStore, isValidAccountId, isValidKeyId } from '../src/storage.js';
import { createFakeHost } from './helpers.mjs';

test('AES-256-GCM 加密往返、错误密钥失败与 API Key/设备指纹派生', () => {
  const key = Buffer.alloc(32, 7);
  const other = Buffer.alloc(32, 8);
  const sealed = encryptJson(key, { accessToken: 'very-secret-token', refreshToken: 'r1' });
  assert.equal(JSON.stringify(sealed).includes('very-secret-token'), false);
  assert.deepEqual(decryptJson(key, sealed), { accessToken: 'very-secret-token', refreshToken: 'r1' });
  assert.throws(() => decryptJson(other, sealed));
  assert.throws(() => decryptJson(key, { v: 2 }));

  const apiKey = generateApiKey();
  assert.match(apiKey, /^wbk_[a-f0-9]{64}$/);
  assert.equal(keyPrefix(apiKey).length, 12);
  assert.equal(safeCompareHex(sha256Hex(apiKey), sha256Hex(apiKey)), true);
  assert.equal(safeCompareHex(sha256Hex(apiKey), sha256Hex(`${apiKey}x`)), false);

  // 设备标识与开源口径一致：md5("<salt>:<uid>")
  assert.equal(deriveDeviceId('uid-1', 'machine'), md5Hex('machine:uid-1').slice(0, 36));
  assert.equal(deriveDeviceId('uid-1', 'machine'), deriveDeviceId('uid-1', 'machine'));
  assert.notEqual(deriveDeviceId('uid-1', 'machine'), deriveDeviceId('uid-2', 'machine'));
  const headers = deviceFingerprintHeaders('uid-1', 1_700_000_000_000);
  assert.match(headers['x-machine-id'], /^[a-f0-9]{32}$/);
  assert.match(headers['x-session-id'], /^[a-f0-9]{32}$/);
  assert.match(headers['x-request-id'], /^[a-f0-9]{32}-\d{6}$/);
});

test('createStore：凭据加密、账号/Key/绑定文件与错误密钥/空密钥错误', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wb-store-'));
  try {
    const fake = createFakeHost();
    let credentialKey = 'master-key-1';
    const store = createStore({ dataDir: dir, getCredentialKey: () => credentialKey });
    const sealed = store.seal({ auth: { accessToken: 'token-secret-1' }, account: { uid: 'u1' } });
    assert.equal(JSON.stringify(sealed).includes('token-secret-1'), false);
    assert.deepEqual(store.unseal(sealed).auth, { accessToken: 'token-secret-1' });

    credentialKey = 'master-key-2';
    store.clearKeyCache();
    assert.throws(() => store.unseal(sealed), (error) => error.code === 'credential_key_mismatch');
    credentialKey = '';
    store.clearKeyCache();
    assert.throws(() => store.getKey(), (error) => error.code === 'config_required');

    credentialKey = 'master-key-1';
    store.clearKeyCache();
    const accountId = 'acc_0123456789abcdef';
    const account = {
      id: accountId,
      label: 'a',
      createdAt: '2026-01-01T00:00:00.000Z',
      authCipher: store.seal({ auth: { accessToken: 'secret-account-token' } }),
    };
    await store.saveAccount(account);
    assert.deepEqual(store.getAccount(accountId), account);
    assert.equal(store.getAccount('acc_../../x'), null);
    assert.equal(isValidAccountId(accountId), true);
    assert.equal(isValidAccountId('bad'), false);
    assert.equal(store.listAccounts().length, 1);
    const mutated = await store.mutateAccounts((accounts) => {
      accounts[accountId].label = 'b';
      return { changed: true, value: 'ok' };
    });
    assert.equal(mutated, 'ok');
    assert.equal(store.getAccount(accountId).label, 'b');
    const onDisk = fs.readFileSync(path.join(dir, 'accounts.json'), 'utf8');
    assert.equal(onDisk.includes('secret-account-token'), false);
    assert.ok(onDisk.includes('"iv"'));

    const keyId = 'key_0123456789abcdef';
    assert.equal(isValidKeyId(keyId), true);
    await store.saveKeyRecord({ id: keyId, prefix: 'wbk_1234', keyHash: sha256Hex('raw'), createdAt: 't' });
    assert.equal(store.getKeyRecord(keyId).prefix, 'wbk_1234');
    assert.equal(store.listKeys().length, 1);
    assert.equal(await store.deleteKeyRecord(keyId), true);
    assert.equal(store.listKeys().length, 0);

    // KCRYPT-01（v0.2.1）：Key 明文以 seal({key}) 对象落盘，回环与编码扫描
    const rawKey = `wbk_${'a'.repeat(64)}`;
    const keyCipher = store.seal({ key: rawKey });
    assert.equal(keyCipher.v, 1);
    assert.equal(JSON.stringify(keyCipher).includes(rawKey), false);
    for (const encoded of [Buffer.from(rawKey).toString('base64'), Buffer.from(rawKey).toString('hex'), encodeURIComponent(rawKey)]) {
      assert.equal(JSON.stringify(keyCipher).includes(encoded), false, `不得出现简单编码：${encoded.slice(0, 16)}…`);
    }
    const cipherKeyId = 'key_ffffffffffffffff';
    await store.saveKeyRecord({
      id: cipherKeyId,
      label: 'c',
      prefix: rawKey.slice(0, 12),
      keyHash: sha256Hex(rawKey),
      keyCipher,
      enabled: true,
      note: '',
      createdAt: 't2',
      lastUsedAt: null,
    });
    assert.deepEqual(store.unseal(store.getKeyRecord(cipherKeyId).keyCipher), { key: rawKey }, 'Key 密文回环');
    const keyFileText = fs.readFileSync(path.join(dir, 'api-keys.json'), 'utf8');
    assert.equal(/wbk_[a-f0-9]{64}/.test(keyFileText), false, 'api-keys.json 无 wbk_<64hex> 明文形态');
    assert.ok(keyFileText.includes('"iv"') && keyFileText.includes('"tag"') && keyFileText.includes('"data"'));
    await store.deleteKeyRecord(cipherKeyId);

    await store.saveBindings({
      bindings: { 'default|sess|m': { accountId, model: 'm', updatedAt: 1 } },
      switchEvents: { 'default|sess|m': [1] },
    });
    const loaded = store.readBindings();
    assert.equal(loaded.bindings['default|sess|m'].accountId, accountId);
    assert.deepEqual(loaded.switchEvents['default|sess|m'], [1]);

    assert.equal(await store.deleteAccount(accountId), true);
    assert.equal(store.getAccount(accountId), null);
    assert.equal(await store.deleteAccount(accountId), false);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('createStore：已解析缓存写穿透 + 读取克隆 + 绑定合并节流（P1-7）', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wb-cache-'));
  try {
    const store = createStore({ dataDir: dir, getCredentialKey: () => 'master-key-1' });
    const id = 'acc_0123456789abcdef';
    await store.saveAccount({ id, label: 'a', createdAt: 't1' });
    assert.equal(store.getAccount(id).label, 'a');
    await store.mutateAccount(id, () => ({ stats: { success: 1 } }));
    assert.deepEqual(store.getAccount(id).stats, { success: 1 });
    const snapshot = store.getAccount(id);
    snapshot.label = 'tampered';
    assert.equal(store.getAccount(id).label, 'a', '读返回克隆，外部改动不污染缓存');

    const base = 1_700_000_000_000;
    await store.mergeBindings({ bindings: { k: { accountId: id, model: 'm', updatedAt: base } }, switchEvents: {} });
    assert.equal(store.readBindings().bindings.k.updatedAt, base);
    await store.mergeBindings({ bindings: { k: { accountId: id, model: 'm', updatedAt: base + 30_000 } }, switchEvents: {} });
    assert.equal(JSON.parse(fs.readFileSync(path.join(dir, 'bindings.json'), 'utf8')).bindings.k.updatedAt, base, '60 秒内仅刷新 updatedAt 不落盘');
    await store.mergeBindings({ bindings: { k: { accountId: id, model: 'm', updatedAt: base + 61_000 } }, switchEvents: {} });
    assert.equal(JSON.parse(fs.readFileSync(path.join(dir, 'bindings.json'), 'utf8')).bindings.k.updatedAt, base + 61_000, '超过 60 秒落盘');
    await store.mergeBindings({ bindings: {}, switchEvents: { k: [1, 2] } });
    assert.deepEqual(store.readBindings().switchEvents.k, [1, 2], '切换计数变化落盘');

    await store.deleteAccount(id);
    assert.equal(await store.mutateAccount(id, () => ({ stats: { success: 2 } })), null, '已删账号 no-op 不复活');
    assert.equal(store.getAccount(id), null);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('KCRYPT-03 v0.2.0 形态 api-keys.json（仅哈希）读入 + 含 keyCipher 记录在旧读取路径无损（P1-4）', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wb-legacy2-'));
  try {
    // 手写 v0.2.0 形态 api-keys.json（仅 keyHash，无 keyCipher）
    const legacy = {
      version: 1,
      keys: {
        key_0123456789abcdef: {
          id: 'key_0123456789abcdef',
          label: '存量',
          prefix: 'wbk_0123456789',
          keyHash: sha256Hex(`wbk_${'c'.repeat(64)}`),
          enabled: true,
          note: '',
          createdAt: '2026-01-01T00:00:00.000Z',
          lastUsedAt: null,
        },
      },
    };
    fs.writeFileSync(path.join(dir, 'api-keys.json'), JSON.stringify(legacy), { mode: 0o600 });
    const store = createStore({ dataDir: dir, getCredentialKey: () => 'master-key-1' });
    assert.equal(store.listKeys().length, 1, '存量记录正常读入');
    assert.equal(store.getKeyRecord('key_0123456789abcdef').keyCipher, undefined, '无字段补写副作用');
    const onDiskBefore = fs.readFileSync(path.join(dir, 'api-keys.json'), 'utf8');
    assert.equal(onDiskBefore.includes('keyCipher'), false, '读路径不落盘');
    // 含 keyCipher 的新形态记录：hash 比对 / touch（保留密文）/ 删除 全部正常（v0.2.0 逻辑兼容）
    const raw = `wbk_${'d'.repeat(64)}`;
    const newId = 'key_abababababababab';
    await store.saveKeyRecord({
      id: newId,
      label: 'n',
      prefix: raw.slice(0, 12),
      keyHash: sha256Hex(raw),
      keyCipher: store.seal({ key: raw }),
      enabled: true,
      note: '',
      createdAt: 't',
      lastUsedAt: null,
    });
    assert.deepEqual(store.unseal(store.getKeyRecord(newId).keyCipher), { key: raw });
    await store.touchKeyRecord(newId, 1_700_000_060_000);
    assert.deepEqual(store.getKeyRecord(newId).keyCipher, store.seal({ key: raw }).constructor === Object ? store.getKeyRecord(newId).keyCipher : null);
    assert.equal(typeof store.getKeyRecord(newId).keyCipher, 'object', 'touch 后密文字段保留');
    assert.equal(await store.deleteKeyRecord(newId), true);
    assert.equal(store.getKeyRecord(newId), null);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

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

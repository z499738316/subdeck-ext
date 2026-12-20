import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {
  encryptJson,
  decryptJson,
  deriveKey,
  randomHex,
  sha256Hex,
  maskSecret,
  generateRealityKeypair,
} from '../src/crypto.js';
import { createStore, mappingKey, panelKey, panelSecretKey } from '../src/storage.js';
import { createFakeHost } from './helpers.mjs';

test('AES-256-GCM 加密往返、错误密钥失败与脱敏工具', () => {
  const salt = randomHex(16);
  const key = deriveKey('pass-1', salt);
  const otherKey = deriveKey('pass-2', salt);
  const sealed = encryptJson(key, { token: 'very-secret', user: 'admin' });
  assert.equal(JSON.stringify(sealed).includes('very-secret'), false);
  assert.deepEqual(decryptJson(key, sealed), { token: 'very-secret', user: 'admin' });
  assert.throws(() => decryptJson(otherKey, sealed));
  assert.throws(() => decryptJson(key, { v: 2 }));

  const pair = generateRealityKeypair();
  assert.ok(pair.publicKey.length >= 40);
  assert.ok(pair.privateKey.length >= 40);
  assert.notEqual(pair.publicKey, pair.privateKey);

  assert.equal(maskSecret('abcdefghijkl'), 'ab********kl');
  assert.equal(maskSecret('abc'), '***');
  assert.equal(sha256Hex('x'), sha256Hex('x'));
  assert.equal(sha256Hex('x').length, 64);
});

test('createStore：面板/凭据/缓存/映射持久化与密钥不匹配错误', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'xui-store-'));
  try {
    const fake = createFakeHost();
    const store = createStore({ host: fake.host, dataDir: dir });
    const panel = {
      id: 'p_0123456789abcdef',
      name: '测试',
      baseUrl: 'https://panel.test',
      authType: 'token',
    };
    await store.savePanel(panel);
    assert.deepEqual(await store.getPanel(panel.id), panel);
    assert.equal((await store.listPanels()).length, 1);
    assert.ok(fake.state.kv.has(panelKey(panel.id)));
    assert.equal(await store.getPanel('p_../../etc'), null);

    await store.saveSecret('key-1', panel.id, { authType: 'token', apiToken: 'tok-secret' });
    assert.ok(fake.state.kv.has(panelSecretKey(panel.id)));
    assert.equal(JSON.stringify([...fake.state.kv.values()]).includes('tok-secret'), false);
    assert.deepEqual(await store.readSecret('key-1', panel.id), {
      authType: 'token',
      apiToken: 'tok-secret',
    });
    await assert.rejects(
      () => store.readSecret('key-2', panel.id),
      (error) => error.code === 'credential_key_mismatch',
    );
    await assert.rejects(() => store.getKey(''), (error) => error.code === 'config_required');

    const emailKey = sha256Hex('alice@example.com');
    const mapping = { panelId: panel.id, emailKey, email: 'alice@example.com', subscriptionId: 1 };
    await store.saveMapping(mapping);
    assert.ok(fake.state.kv.has(mappingKey(panel.id, emailKey)));
    assert.deepEqual(await store.getMapping(panel.id, emailKey), mapping);
    assert.equal((await store.listMappings(panel.id)).length, 1);
    assert.equal(await store.deleteMapping(panel.id, emailKey), true);
    await store.saveMapping(mapping);
    assert.equal(await store.deletePanelMappings(panel.id), 1);

    const cache = { v: 1, panelId: panel.id, snapshot: { nodes: [], clients: [], stats: {} } };
    store.writeCache(panel.id, cache);
    assert.deepEqual(store.readCache(panel.id), cache);
    store.removeCacheFile(panel.id);
    assert.equal(store.readCache(panel.id), null);

    await store.deletePanelRaw(panel.id);
    assert.equal(await store.getPanel(panel.id), null);
    assert.equal(fake.state.kv.has(panelSecretKey(panel.id)), false);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

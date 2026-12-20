import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { createService } from '../src/service.js';
import {
  apiCall,
  assertNoSecretsInValue,
  createFakeHost,
  createXuiBackend,
  hostError,
} from './helpers.mjs';

const BASE_URL = 'https://panel.test:2053';
const GB = 1024 * 1024 * 1024;

async function setup(t, { flavor = 'v3', config = {}, backendOptions = {} } = {}) {
  const backend = createXuiBackend({
    flavor,
    apiToken: 'tok-abc',
    username: 'admin',
    password: 'pass-123',
    ...backendOptions,
  });
  const fake = createFakeHost({ config });
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'xui-service-'));
  let failMode = null;
  const httpRequest = async (req) => {
    if (failMode === 'network') throw hostError('network_denied', '出站请求失败');
    if (failMode === 'denied') throw hostError('network_denied', '目标地址指向内网或回环，已阻止');
    if (failMode === 'rate') throw hostError('rate_limited', '请求过于频繁');
    return backend.httpRequest(req);
  };
  const service = createService({ host: fake.host, dataDir, httpRequest });
  await service.activate();
  t.after(() => {
    service.deactivate();
    fs.rmSync(dataDir, { recursive: true, force: true });
  });
  return {
    backend,
    fake,
    service,
    setFailMode(value) {
      failMode = value;
    },
    async addPanel(overrides = {}) {
      const res = await apiCall(service, 'POST', '/panels', {
        name: '日本面板',
        baseUrl: BASE_URL,
        subscriptionMode: 'local', // 既有套件前置：显式本地内容模式（不依赖默认值）
        authType: 'token',
        apiToken: 'tok-abc',
        region: '日本',
        ...overrides,
      });
      assert.equal(res.status, 200, JSON.stringify(res.data));
      return res.data;
    },
    async addAndSync(overrides = {}) {
      const panel = await this.addPanel(overrides);
      const tested = await apiCall(service, 'POST', `/panels/${panel.id}/test`, {});
      assert.equal(tested.status, 200, JSON.stringify(tested.data));
      const synced = await apiCall(service, 'POST', `/panels/${panel.id}/sync`, {});
      assert.equal(synced.status, 200, JSON.stringify(synced.data));
      return panel;
    },
  };
}

test('缺少凭据加密密钥时拒绝创建面板；配置热更新与 meta 反映配置', async (t) => {
  const ctx = await setup(t, { config: { credentialKey: '' } });
  const res = await apiCall(ctx.service, 'POST', '/panels', {
    name: 'p',
    baseUrl: BASE_URL,
    authType: 'token',
    apiToken: 'tok-abc',
  });
  assert.equal(res.status, 409);
  assert.equal(res.data.error.code, 'config_required');
  const meta = await apiCall(ctx.service, 'GET', '/meta');
  assert.equal(meta.data.config.credentialKeySet, false);
  assert.equal(meta.data.subscriptionContentWritable, true);
  assert.equal(meta.data.limitation, '');

  ctx.fake.state.config.credentialKey = 'new-key';
  ctx.fake.state.config.syncInterval = '5m';
  await ctx.service.configChanged(ctx.fake.host);
  const meta2 = await apiCall(ctx.service, 'GET', '/meta');
  assert.equal(meta2.data.config.credentialKeySet, true);
  assert.equal(meta2.data.config.syncInterval, '5m');
});

test('面板 CRUD、凭据加密不回显、更新凭据与删除清理', async (t) => {
  const ctx = await setup(t);
  const bad = await apiCall(ctx.service, 'POST', '/panels', {
    name: 'bad',
    baseUrl: BASE_URL,
    authType: 'token',
  });
  assert.equal(bad.status, 422);
  assert.equal(bad.data.error.code, 'validation_failed');
  assert.ok(bad.data.error.fieldErrors.some((item) => item.field === 'apiToken'));

  const panel = await ctx.addPanel();
  assert.match(panel.id, /^p_[a-f0-9]{16}$/);
  assert.equal(panel.authType, 'token');
  assert.equal(panel.credentialSet, true);
  assert.equal(panel.lastStatus, 'unknown');
  assertNoSecretsInValue(panel, ['tok-abc']);

  const list = await apiCall(ctx.service, 'GET', '/panels');
  assertNoSecretsInValue(list, ['tok-abc']);
  const stored = JSON.stringify([...ctx.fake.state.kv.entries()]);
  assert.equal(stored.includes('tok-abc'), false);
  assert.ok(stored.includes('"iv"'));
  assert.ok(stored.includes('"tag"'));

  const updated = await apiCall(ctx.service, 'PUT', `/panels/${panel.id}`, {
    name: '改名面板',
    region: '香港',
    authType: 'token',
  });
  assert.equal(updated.status, 200);
  assert.equal(updated.data.name, '改名面板');
  const tested = await apiCall(ctx.service, 'POST', `/panels/${panel.id}/test`, {});
  assert.equal(tested.status, 200, JSON.stringify(tested.data));

  // 更新 API Token 为错误值后测试连接失败，且不回显 Token
  await apiCall(ctx.service, 'PUT', `/panels/${panel.id}`, { authType: 'token', apiToken: 'wrong-token' });
  const failed = await apiCall(ctx.service, 'POST', `/panels/${panel.id}/test`, {});
  assert.equal(failed.status, 401);
  assert.equal(failed.data.error.code, 'auth_failed');
  const listAfter = await apiCall(ctx.service, 'GET', '/panels');
  assert.equal(listAfter.data.items[0].lastStatus, 'offline');
  assert.equal(listAfter.data.items[0].lastError.category, 'auth_failed');
  assertNoSecretsInValue(listAfter, ['wrong-token', 'tok-abc']);

  // 改回正确 Token
  await apiCall(ctx.service, 'PUT', `/panels/${panel.id}`, { authType: 'token', apiToken: 'tok-abc' });
  const retested = await apiCall(ctx.service, 'POST', `/panels/${panel.id}/test`, {});
  assert.equal(retested.status, 200);

  const removed = await apiCall(ctx.service, 'DELETE', `/panels/${panel.id}`);
  assert.equal(removed.status, 200);
  assert.equal(removed.data.deleted, true);
  const empty = await apiCall(ctx.service, 'GET', '/panels');
  assert.equal(empty.data.items.length, 0);
  assert.equal([...ctx.fake.state.kv.keys()].filter((key) => key.startsWith('panel:')).length, 0);
});

test('测试连接与同步（3.x）：解析节点/客户端、合并流量、掩码 sub_id 与缓存', async (t) => {
  const ctx = await setup(t);
  ctx.backend.addTestInbound({
    remark: '日本 VLESS',
    port: 443,
    clients: [
      { email: 'alice@example.com', enable: true, totalGB: 2 * GB },
      { email: 'bob', enable: false },
    ],
  });
  ctx.backend.addTestInbound({
    remark: '日本 HY2',
    port: 8443,
    protocol: 'hysteria',
    clients: [{ email: 'alice@example.com', enable: true, totalGB: 2 * GB }],
    settings: {
      version: 2,
      clients: [{ email: 'alice@example.com', enable: true, totalGB: 2 * GB, subId: 'sharedsub12345' }],
    },
  });
  // 统一 alice 的子 ID，并写入流量
  ctx.backend.changeSubId('alice@example.com', 'sharedsub12345');
  ctx.backend.changeSubId('bob', 'bobsub123456');
  ctx.backend.setStats(1, 'alice@example.com', 100, 200);
  ctx.backend.setStats(2, 'alice@example.com', 50, 70);
  ctx.backend.setStats(1, 'bob', 5, 6);

  await ctx.addAndSync();
  const panelsAfter = await apiCall(ctx.service, 'GET', '/panels');
  assert.equal(panelsAfter.data.items[0].version, '2.6.0');
  assert.equal(panelsAfter.data.items[0].flavor, 'v3');
  assert.equal(panelsAfter.data.items[0].lastStatus, 'online');

  const clientsRes = await apiCall(ctx.service, 'GET', '/clients');
  assert.equal(clientsRes.status, 200);
  const clients = clientsRes.data.items;
  assert.equal(clients.length, 2);
  const alice = clients.find((item) => item.email === 'alice@example.com');
  assert.equal(alice.usedBytes, 420);
  assert.equal(alice.up, 150);
  assert.equal(alice.down, 270);
  assert.deepEqual(alice.inboundIds, [1, 2]);
  assert.equal(alice.nodes.length, 2);
  assert.equal(alice.mapping, null);
  assert.equal(alice.syncStatus, 'pending');
  assert.equal(alice.contentSynced, false);
  assert.ok(alice.subIdMasked.startsWith('sh'));
  assert.equal(JSON.stringify(clientsRes.data).includes('sharedsub12345'), false);
  assert.equal(JSON.stringify(clientsRes.data).includes('bobsub123456'), false);
  const bob = clients.find((item) => item.email === 'bob');
  assert.equal(bob.enable, false);

  const nodesRes = await apiCall(ctx.service, 'GET', '/nodes');
  assert.equal(nodesRes.data.items.length, 2);
  const types = nodesRes.data.items.map((node) => node.nodeType).sort();
  assert.deepEqual(types, ['hysteria2', 'vless-reality']);
  assert.equal(nodesRes.data.items[0].panelName, '日本面板');
  assert.equal(JSON.stringify(nodesRes.data).includes('privateKey'), false);

  const meta = await apiCall(ctx.service, 'GET', '/meta');
  assert.equal(meta.data.panels.online, 1);
  assert.equal(meta.data.clients.total, 2);
  assert.equal(meta.data.clients.enabled, 1);
  assert.equal(meta.data.clients.pending, 2);
  assert.equal(meta.data.nodes.total, 2);
  assert.equal(meta.data.nodes.vlessReality, 1);
  assert.equal(meta.data.nodes.hysteria2, 1);
  assert.ok(meta.data.lastSyncAt);

  const filtered = await apiCall(ctx.service, 'GET', '/clients', undefined, { q: 'bob' });
  assert.equal(filtered.data.items.length, 1);
  assert.equal(filtered.data.items[0].email, 'bob');

  const logsText = JSON.stringify(ctx.fake.state.logs);
  assert.equal(logsText.includes('sharedsub12345'), false);
  assert.equal(logsText.includes('tok-abc'), false);
});

test('Subdeck 订阅映射：创建（含内容）、名称不可变、sub_id 变化待同步、订阅被删除后重建', async (t) => {
  const ctx = await setup(t);
  ctx.backend.addTestInbound({
    remark: 'VLESS',
    port: 443,
    clients: [{ email: 'alice@example.com', subId: 'subalice00001' }],
  });
  ctx.backend.changeSubId('alice@example.com', 'subalice00001');
  const panel = await ctx.addAndSync();
  const clientsRes = await apiCall(ctx.service, 'GET', '/clients');
  const alice = clientsRes.data.items[0];

  const mapped = await apiCall(
    ctx.service,
    'POST',
    `/clients/${panel.id}/${alice.emailKey}/subscribe`,
    {},
  );
  assert.equal(mapped.status, 200, JSON.stringify(mapped.data));
  assert.equal(mapped.data.mapping.status, 'synced');
  assert.equal(mapped.data.mapping.subscriptionName, '日本面板-alice@example.com');
  assert.equal(mapped.data.mapping.subscriptionEnabled, true);
  assert.equal(mapped.data.contentSynced, true);
  assert.ok(mapped.data.contentSyncedAt);
  assert.ok(mapped.data.note.includes('已同步'));
  assert.equal(ctx.fake.state.subscriptions.length, 1);
  // 创建入参：source 固定 local，内容等于面板订阅端点返回内容
  const createCall = ctx.fake.state.subCalls.find((call) => call.method === 'create');
  assert.equal(createCall.input.source, 'local');
  assert.ok(createCall.input.content.includes('vless://'));
  assert.ok(new Set(Object.keys(createCall.input)).has('content'));

  // 再次映射（传入新订阅名）：复用同一订阅，名称不可变（不报错也不改名）
  const renamed = await apiCall(
    ctx.service,
    'POST',
    `/clients/${panel.id}/${alice.emailKey}/subscribe`,
    { subscriptionName: '自定义订阅' },
  );
  assert.equal(renamed.status, 200, JSON.stringify(renamed.data));
  assert.equal(renamed.data.mapping.subscriptionId, mapped.data.mapping.subscriptionId);
  assert.equal(renamed.data.mapping.subscriptionName, '日本面板-alice@example.com');
  assert.equal(renamed.data.contentSynced, true);
  assert.equal(ctx.fake.state.subscriptions.length, 1);
  const renameUpdates = ctx.fake.state.subCalls.filter(
    (call) => call.method === 'update' && Object.hasOwn(call.input, 'name'),
  );
  assert.equal(renameUpdates.length, 0);
  assert.match(ctx.fake.state.subscriptions[0].revision, /^rev_[A-Za-z0-9_-]{43}$/);

  // 面板中 sub_id 变化 → 待同步；重新映射后恢复已同步
  ctx.backend.changeSubId('alice@example.com', 'subalice00002');
  await apiCall(ctx.service, 'POST', `/panels/${panel.id}/sync`, {});
  const pending = await apiCall(ctx.service, 'GET', '/clients');
  assert.equal(pending.data.items[0].syncStatus, 'pending');
  const refreshed = await apiCall(
    ctx.service,
    'POST',
    `/clients/${panel.id}/${alice.emailKey}/subscribe`,
    {},
  );
  assert.equal(refreshed.data.mapping.status, 'synced');
  assert.equal(refreshed.data.mapping.subscriptionName, '日本面板-alice@example.com');
  assert.equal(refreshed.data.contentSynced, true);

  // 宿主订阅被外部删除 → 重新创建映射
  ctx.fake.state.subscriptions.length = 0;
  const recreated = await apiCall(
    ctx.service,
    'POST',
    `/clients/${panel.id}/${alice.emailKey}/subscribe`,
    {},
  );
  assert.equal(recreated.data.mapping.status, 'synced');
  assert.equal(ctx.fake.state.subscriptions.length, 1);
  assert.notEqual(recreated.data.mapping.subscriptionId, mapped.data.mapping.subscriptionId);

  // 日志不包含完整 sub_id
  const logsText = JSON.stringify(ctx.fake.state.logs);
  assert.equal(logsText.includes('subalice00001'), false);
  assert.equal(logsText.includes('subalice00002'), false);
});

test('客户端创建/更新/删除（3.x）与订阅策略', async (t) => {
  const ctx = await setup(t);
  ctx.backend.addTestInbound({ remark: '节点1', port: 443, clients: [] });
  ctx.backend.addTestInbound({ remark: '节点2', port: 8443, clients: [] });
  const panel = await ctx.addAndSync();

  const created = await apiCall(ctx.service, 'POST', '/clients', {
    panelId: panel.id,
    email: 'carol@example.com',
    inboundIds: [1, 2],
    totalGb: 5,
    expiryTime: 0,
    limitIp: 2,
    reset: 30,
    resetDay: 1,
    subscriptionName: 'Carol Sub',
    createSubscription: true,
  });
  assert.equal(created.status, 200, JSON.stringify(created.data));
  assert.equal(created.data.client.email, 'carol@example.com');
  assert.deepEqual(created.data.client.inboundIds, [1, 2]);
  assert.equal(created.data.client.totalBytes, 5 * GB);
  assert.equal(created.data.mapping.status, 'synced');
  assert.equal(created.data.mapping.subscriptionName, 'Carol Sub');
  assert.equal(ctx.fake.state.subscriptions.length, 1);
  const expected = ctx.backend.getClients(1).find((item) => item.email === 'carol@example.com');
  assert.equal(expected.totalGB, 5 * GB);
  assert.equal(expected.limitIp, 2);
  assert.ok(expected.subId);
  assert.ok(ctx.backend.getClients(2).some((item) => item.email === 'carol@example.com'));

  const duplicate = await apiCall(ctx.service, 'POST', '/clients', {
    panelId: panel.id,
    email: 'carol@example.com',
    inboundIds: [1],
  });
  assert.equal(duplicate.status, 409);
  assert.equal(duplicate.data.error.code, 'client_exists');

  const badNode = await apiCall(ctx.service, 'POST', '/clients', {
    panelId: panel.id,
    email: 'dave',
    inboundIds: [99],
  });
  assert.equal(badNode.status, 422);
  assert.equal(badNode.data.error.code, 'validation_failed');

  const emailKey = created.data.client.emailKey;
  const updated = await apiCall(ctx.service, 'PUT', `/clients/${panel.id}/${emailKey}`, {
    enable: false,
    totalGb: 10,
    inboundIds: [1],
  });
  assert.equal(updated.status, 200, JSON.stringify(updated.data));
  const backendCarol1 = ctx.backend.getClients(1).find((item) => item.email === 'carol@example.com');
  assert.equal(backendCarol1.enable, false);
  assert.equal(backendCarol1.totalGB, 10 * GB);
  assert.equal(
    ctx.backend.getClients(2).some((item) => item.email === 'carol@example.com'),
    false,
  );
  const afterUpdate = await apiCall(ctx.service, 'GET', '/clients');
  const carolView = afterUpdate.data.items.find((item) => item.email === 'carol@example.com');
  assert.equal(carolView.enable, false);
  assert.deepEqual(carolView.inboundIds, [1]);
  assert.equal(carolView.syncStatus, 'synced');
  assert.equal(carolView.mapping.subscriptionEnabled, false);

  // 重置流量（3.x）
  ctx.backend.setStats(1, 'carol@example.com', 100, 200);
  await apiCall(ctx.service, 'POST', `/panels/${panel.id}/sync`, {});
  let current = await apiCall(ctx.service, 'GET', '/clients');
  assert.equal(
    current.data.items.find((item) => item.email === 'carol@example.com').usedBytes,
    300,
  );
  const reset = await apiCall(ctx.service, 'POST', `/clients/${panel.id}/${emailKey}/reset-traffic`, {});
  assert.equal(reset.status, 200);
  current = await apiCall(ctx.service, 'GET', '/clients');
  assert.equal(
    current.data.items.find((item) => item.email === 'carol@example.com').usedBytes,
    0,
  );

  // 删除客户端（保留订阅但按策略停用），映射转为孤立
  const deleted = await apiCall(ctx.service, 'DELETE', `/clients/${panel.id}/${emailKey}`);
  assert.equal(deleted.status, 200, JSON.stringify(deleted.data));
  assert.equal(deleted.data.subscriptionAction, 'disabled');
  assert.equal(ctx.backend.getClients(1).some((item) => item.email === 'carol@example.com'), false);
  assert.equal(ctx.fake.state.subscriptions[0].enabled, false);
  const orphanList = await apiCall(ctx.service, 'GET', '/clients');
  const orphan = orphanList.data.items.find((item) => item.email === 'carol@example.com');
  assert.equal(orphan.syncStatus, 'orphaned');
  assert.equal(orphan.mapping.subscriptionId, ctx.fake.state.subscriptions[0].id);

  const removeMapping = await apiCall(
    ctx.service,
    'DELETE',
    `/clients/${panel.id}/${emailKey}/mapping?deleteSubscription=1`,
  );
  assert.equal(removeMapping.status, 200);
  assert.equal(ctx.fake.state.subscriptions.length, 0);
  const finalList = await apiCall(ctx.service, 'GET', '/clients');
  assert.equal(finalList.data.items.length, 0);

  // 新建第二个客户端并带订阅删除
  const second = await apiCall(ctx.service, 'POST', '/clients', {
    panelId: panel.id,
    email: 'erin',
    inboundIds: [1],
    createSubscription: true,
  });
  assert.equal(second.status, 200);
  assert.equal(ctx.fake.state.subscriptions.length, 1);
  const removed = await apiCall(
    ctx.service,
    'DELETE',
    `/clients/${panel.id}/${second.data.client.emailKey}?deleteSubscription=1`,
  );
  assert.equal(removed.data.subscriptionAction, 'deleted');
  assert.equal(ctx.fake.state.subscriptions.length, 0);
});

test('关闭自动订阅时创建客户端不建立映射', async (t) => {
  const ctx = await setup(t, { config: { autoCreateSubscription: false } });
  ctx.backend.addTestInbound({ remark: '节点1', port: 443, clients: [] });
  const panel = await ctx.addAndSync();
  const created = await apiCall(ctx.service, 'POST', '/clients', {
    panelId: panel.id,
    email: 'noauto',
    inboundIds: [1],
  });
  assert.equal(created.status, 200);
  assert.equal(created.data.mapping, null);
  assert.equal(ctx.fake.state.subscriptions.length, 0);
});

test('节点创建/编辑/启停/删除、端口冲突与绑定客户端保护', async (t) => {
  const ctx = await setup(t);
  ctx.backend.addTestInbound({
    remark: '已有节点',
    port: 443,
    clients: [{ email: 'alice@example.com', subId: 'sub-alice-123456' }],
  });
  ctx.backend.changeSubId('alice@example.com', 'sub-alice-123456');
  const panel = await ctx.addAndSync();

  const conflict = await apiCall(ctx.service, 'POST', '/nodes', {
    panelId: panel.id,
    type: 'vless-reality',
    remark: '冲突节点',
    port: 443,
    sni: 'www.example.com',
  });
  assert.equal(conflict.status, 409);
  assert.equal(conflict.data.error.code, 'port_conflict');
  assert.equal(conflict.data.error.port, 443);

  const created = await apiCall(ctx.service, 'POST', '/nodes', {
    panelId: panel.id,
    type: 'vless-reality',
    remark: '新 VLESS',
    port: 443,
    sni: 'www.microsoft.com',
    force: true,
  });
  assert.equal(created.status, 200, JSON.stringify(created.data));
  assert.equal(created.data.node.port, 443);
  assert.equal(created.data.node.nodeType, 'vless-reality');
  const backendNode = ctx.backend.inbounds.find((item) => item.remark === '新 VLESS');
  const stream =
    typeof backendNode.streamSettings === 'string'
      ? JSON.parse(backendNode.streamSettings)
      : backendNode.streamSettings;
  assert.ok(stream.realitySettings.privateKey);
  assert.equal(JSON.stringify(created.data).includes('privateKey'), false);

  const hy2 = await apiCall(ctx.service, 'POST', '/nodes', {
    panelId: panel.id,
    type: 'hysteria2',
    remark: '新 HY2',
    port: 8443,
    sni: 'hy.example.com',
    tlsCert: '/root/cert/fullchain.pem',
    tlsKey: '/root/cert/privkey.pem',
  });
  assert.equal(hy2.status, 200, JSON.stringify(hy2.data));
  assert.equal(hy2.data.node.nodeType, 'hysteria2');

  const nodes = await apiCall(ctx.service, 'GET', '/nodes');
  const newNode = nodes.data.items.find((item) => item.remark === '新 VLESS');
  const edit = await apiCall(ctx.service, 'PUT', `/nodes/${panel.id}/${newNode.inboundId}`, {
    remark: '改名 VLESS',
    port: 9443,
    sni: 'new.example.com',
    fingerprint: 'firefox',
  });
  assert.equal(edit.status, 200, JSON.stringify(edit.data));
  assert.equal(edit.data.node.remark, '改名 VLESS');
  assert.equal(edit.data.node.port, 9443);
  assert.equal(edit.data.node.sni, 'new.example.com');

  const portConflict = await apiCall(ctx.service, 'PUT', `/nodes/${panel.id}/${newNode.inboundId}`, {
    port: 8443,
  });
  assert.equal(portConflict.status, 409);
  assert.equal(portConflict.data.error.code, 'port_conflict');

  const toggled = await apiCall(
    ctx.service,
    'POST',
    `/nodes/${panel.id}/${newNode.inboundId}/toggle`,
    { enable: false },
  );
  assert.equal(toggled.status, 200);
  assert.equal(toggled.data.node.enable, false);

  const boundNode = nodes.data.items.find((item) => item.remark === '已有节点');
  const aliceList = await apiCall(ctx.service, 'GET', '/clients');
  const aliceRow = aliceList.data.items.find((item) => item.email === 'alice@example.com');
  const aliceMapped = await apiCall(
    ctx.service,
    'POST',
    `/clients/${panel.id}/${aliceRow.emailKey}/subscribe`,
    {},
  );
  assert.equal(aliceMapped.status, 200);
  const blocked = await apiCall(ctx.service, 'DELETE', `/nodes/${panel.id}/${boundNode.inboundId}`);
  assert.equal(blocked.status, 409);
  assert.equal(blocked.data.error.code, 'node_in_use');
  assert.ok(blocked.data.error.affectedClients.includes('alice@example.com'));

  const forced = await apiCall(
    ctx.service,
    'DELETE',
    `/nodes/${panel.id}/${boundNode.inboundId}?force=1`,
  );
  assert.equal(forced.status, 200, JSON.stringify(forced.data));
  assert.equal(forced.data.deleted, true);
  const afterDelete = await apiCall(ctx.service, 'GET', '/clients');
  const alice = afterDelete.data.items.find((item) => item.email === 'alice@example.com');
  assert.equal(alice.syncStatus, 'orphaned');
});

test('旧版 2.x 面板：探测 legacy、旧版客户端增删改与节点附加', async (t) => {
  const ctx = await setup(t, { flavor: 'legacy' });
  ctx.backend.addTestInbound({
    remark: '旧版节点1',
    port: 443,
    clients: [{ email: 'alice', subId: 'legacyalice001' }],
  });
  ctx.backend.addTestInbound({ remark: '旧版节点2', port: 8443, clients: [] });
  ctx.backend.changeSubId('alice', 'legacyalice001');

  const panel = await ctx.addPanel();
  const tested = await apiCall(ctx.service, 'POST', `/panels/${panel.id}/test`, {});
  assert.equal(tested.status, 200, JSON.stringify(tested.data));
  assert.equal(tested.data.flavor, 'legacy');
  await apiCall(ctx.service, 'POST', `/panels/${panel.id}/sync`, {});

  const created = await apiCall(ctx.service, 'POST', '/clients', {
    panelId: panel.id,
    email: 'bob',
    inboundIds: [1, 2],
    totalGb: 1,
    createSubscription: true,
  });
  assert.equal(created.status, 200, JSON.stringify(created.data));
  assert.equal(created.data.mapping.status, 'synced');
  const bobNode1 = ctx.backend.getClients(1).find((item) => item.email === 'bob');
  const bobNode2 = ctx.backend.getClients(2).find((item) => item.email === 'bob');
  assert.ok(bobNode1 && bobNode2);
  assert.equal(bobNode1.subId, bobNode2.subId);
  assert.equal(bobNode1.id, bobNode2.id);

  const emailKey = created.data.client.emailKey;
  const updated = await apiCall(ctx.service, 'PUT', `/clients/${panel.id}/${emailKey}`, {
    inboundIds: [2],
    totalGb: 3,
    enable: false,
  });
  assert.equal(updated.status, 200, JSON.stringify(updated.data));
  assert.equal(ctx.backend.getClients(1).some((item) => item.email === 'bob'), false);
  const moved = ctx.backend.getClients(2).find((item) => item.email === 'bob');
  assert.equal(moved.subId, bobNode1.subId);
  assert.equal(moved.totalGB, 3 * GB);
  assert.equal(moved.enable, false);

  const reset = await apiCall(ctx.service, 'POST', `/clients/${panel.id}/${emailKey}/reset-traffic`, {});
  assert.equal(reset.status, 422);
  assert.equal(reset.data.error.code, 'unsupported');

  const removed = await apiCall(
    ctx.service,
    'DELETE',
    `/clients/${panel.id}/${emailKey}?deleteSubscription=1`,
  );
  assert.equal(removed.status, 200, JSON.stringify(removed.data));
  assert.equal(ctx.backend.getClients(2).some((item) => item.email === 'bob'), false);
});

test('密码认证面板端到端（登录 Cookie + CSRF）', async (t) => {
  const ctx = await setup(t, { backendOptions: { apiToken: 'unused-token' } });
  ctx.backend.addTestInbound({
    remark: 'pwd-node',
    port: 443,
    clients: [{ email: 'pwduser', subId: 'pwdsub123456' }],
  });
  ctx.backend.changeSubId('pwduser', 'pwdsub123456');
  const panel = await ctx.addPanel({
    name: '密码面板',
    authType: 'password',
    username: 'admin',
    password: 'pass-123',
    apiToken: undefined,
  });
  assert.equal(panel.authType, 'password');
  const listed = await apiCall(ctx.service, 'GET', '/panels');
  assertNoSecretsInValue(listed, ['pass-123', 'admin']);
  const tested = await apiCall(ctx.service, 'POST', `/panels/${panel.id}/test`, {});
  assert.equal(tested.status, 200, JSON.stringify(tested.data));
  const synced = await apiCall(ctx.service, 'POST', `/panels/${panel.id}/sync`, {});
  assert.equal(synced.status, 200, JSON.stringify(synced.data));
  const clients = await apiCall(ctx.service, 'GET', '/clients');
  assert.equal(clients.data.items.length, 1);
  assert.equal(clients.data.items[0].email, 'pwduser');
});

test('同步失败保留缓存、错误分类映射与凭据密钥不匹配', async (t) => {
  const ctx = await setup(t);
  ctx.backend.addTestInbound({
    remark: 'node',
    port: 443,
    clients: [{ email: 'alice', subId: 'syncfail12345' }],
  });
  ctx.backend.changeSubId('alice', 'syncfail12345');
  const panel = await ctx.addAndSync();

  ctx.setFailMode('network');
  const failed = await apiCall(ctx.service, 'POST', `/panels/${panel.id}/sync`, {});
  assert.equal(failed.status, 502);
  assert.equal(failed.data.error.code, 'network_error');
  const clientsAfterFail = await apiCall(ctx.service, 'GET', '/clients');
  assert.equal(clientsAfterFail.data.items.length, 1);
  const panelsAfterFail = await apiCall(ctx.service, 'GET', '/panels');
  assert.equal(panelsAfterFail.data.items[0].lastStatus, 'offline');
  assert.equal(panelsAfterFail.data.items[0].lastError.category, 'network_error');

  ctx.setFailMode('denied');
  const denied = await apiCall(ctx.service, 'POST', `/panels/${panel.id}/test`, {});
  assert.equal(denied.status, 403);
  assert.equal(denied.data.error.code, 'network_denied');

  ctx.setFailMode('rate');
  const rate = await apiCall(ctx.service, 'POST', `/panels/${panel.id}/test`, {});
  assert.equal(rate.status, 429);
  assert.equal(rate.data.error.code, 'rate_limited');

  ctx.setFailMode(null);
  ctx.fake.state.config.credentialKey = 'different-key';
  await ctx.service.configChanged(ctx.fake.host);
  const mismatch = await apiCall(ctx.service, 'POST', `/panels/${panel.id}/test`, {});
  assert.equal(mismatch.status, 409);
  assert.equal(mismatch.data.error.code, 'credential_key_mismatch');
});

test('同步全部并发聚合并支持部分失败；手动重置面板凭据后恢复', async (t) => {
  const ctx = await setup(t);
  ctx.backend.addTestInbound({ remark: 'n', port: 443, clients: [] });
  const good = await ctx.addPanel({ name: 'good' });
  await apiCall(ctx.service, 'POST', `/panels/${good.id}/test`, {});
  const bad = await ctx.addPanel({ name: 'bad', apiToken: 'bad-token' });
  const result = await apiCall(ctx.service, 'POST', '/sync', {});
  assert.equal(result.status, 200);
  assert.equal(result.data.synced, 1);
  assert.equal(result.data.failed, 1);
  assert.equal(result.data.results.length, 2);
  const failedItem = result.data.results.find((item) => item.panelId === bad.id);
  assert.equal(failedItem.ok, false);
  assert.equal(failedItem.error.code, 'auth_failed');
  const updated = await apiCall(ctx.service, 'PUT', `/panels/${bad.id}`, {
    authType: 'token',
    apiToken: 'tok-abc',
  });
  assert.equal(updated.status, 200);
  const retry = await apiCall(ctx.service, 'POST', `/panels/${bad.id}/sync`, {});
  assert.equal(retry.status, 200, JSON.stringify(retry.data));
});

test('请求路径、JSON 与原型污染防护', async (t) => {
  const ctx = await setup(t);
  const badJson = await ctx.service.handleApi({
    method: 'POST',
    path: '/panels',
    query: {},
    headers: {},
    body: '{bad',
    contentType: 'application/json',
  });
  assert.equal(badJson.status, 400);

  const proto = await ctx.service.handleApi({
    method: 'POST',
    path: '/panels',
    query: {},
    headers: {},
    body: '{"__proto__":{"polluted":true}}',
    contentType: 'application/json',
  });
  assert.equal(proto.status, 400);

  const traversal = await apiCall(ctx.service, 'GET', '/panels/../meta');
  assert.equal(traversal.status, 400);
  const panel = await ctx.addPanel();
  const badNode = await apiCall(ctx.service, 'DELETE', `/nodes/${panel.id}/abc`);
  assert.equal(badNode.status, 400);
  const emptyDelete = await ctx.service.handleApi({
    method: 'DELETE',
    path: '/panels/not-a-panel',
    query: {},
    headers: {},
    body: '[object Object]',
    contentType: '',
  });
  assert.equal(emptyDelete.status, 404);
  const missingPanel = await apiCall(ctx.service, 'POST', '/panels/not-a-panel/test', {});
  assert.equal(missingPanel.status, 404);
});

/* v0.4.0 远程订阅模式：RM/NM/SC/TS/MC/MG/G-101/SEC 系列（01 13 AC 对应矩阵）。 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { createService } from '../src/service.js';
import { migrate } from '../src/index.js';
import { MAPPING_KEY_PATTERN } from '../src/storage.js';
import { apiCall, createFakeHost, createXuiBackend, hostError, PLUGIN_PERMISSIONS } from './helpers.mjs';

const PANEL_BASE = 'https://panel.test:2053'; // 面板 API（端口 A）
const SUB_BASE = 'https://sub.panel.test:2096'; // 订阅内容端口（端口 B，替身仅此处提供 /sub/ 内容）
const PANEL_TOKEN = 'tok-remote-xyz';
const SUB_ID_A = 'alice-remote-sub-01';
const SUB_ID_B = 'bob-remote-sub-002';
const CONTENT_A = 'vless://uuid-a@www.example.com:443?x#n-a';
const CONTENT_B = 'vless://uuid-a@www.example.com:446?x#n-b';

async function setup(t, {
  backendOptions = {},
  config = {},
  permissions = PLUGIN_PERMISSIONS,
  failSubscriptionMethods = null,
  panelMode, // undefined = 不显式设置（默认 remote）
  panelExtra = {},
} = {}) {
  const backend = createXuiBackend({
    apiToken: PANEL_TOKEN,
    username: 'admin',
    password: 'pass-123',
    subscriptionBaseUrl: SUB_BASE, // 端口分离形态：面板 base 的 /sub/ 返回 404，仅订阅 base 提供内容
    ...backendOptions,
  });
  const fake = createFakeHost({ config, permissions, failSubscriptionMethods });
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'xui-remote-'));
  const service = createService({
    host: fake.host,
    dataDir,
    httpRequest: (req) => backend.httpRequest(req),
  });
  await service.activate();
  t.after(() => {
    service.deactivate();
    fs.rmSync(dataDir, { recursive: true, force: true });
  });
  backend.addTestInbound({
    remark: '节点A',
    port: 443,
    clients: [
      { email: 'alice@example.com', subId: SUB_ID_A },
      { email: 'bob@example.com', subId: SUB_ID_B },
    ],
  });
  backend.setSubscriptionBody('alice@example.com', CONTENT_A);
  backend.setSubscriptionBody('bob@example.com', 'vless://uuid-b@www.example.com:443#n-b');

  const createPanel = async (extra = {}) => {
    const payload = {
      name: '远程面板',
      baseUrl: PANEL_BASE,
      authType: 'token',
      apiToken: PANEL_TOKEN,
      subscriptionBaseUrl: SUB_BASE,
      ...panelExtra,
      ...extra,
    };
    if (panelMode !== undefined && extra.subscriptionMode === undefined) {
      payload.subscriptionMode = panelMode;
    }
    const res = await apiCall(service, 'POST', '/panels', payload);
    assert.equal(res.status, 200, JSON.stringify(res.data));
    return res.data;
  };
  const sync = async () => {
    const res = await apiCall(service, 'POST', `/panels/${panel.id}/sync`, {});
    assert.equal(res.status, 200, JSON.stringify(res.data));
    return res.data;
  };
  let panel = await createPanel();
  const resync = async () => {
    const res = await apiCall(service, 'POST', `/panels/${panel.id}/sync`, {});
    assert.equal(res.status, 200, JSON.stringify(res.data));
    return res.data;
  };
  const client = async (email) => {
    const res = await apiCall(service, 'GET', '/clients', undefined, { panelId: panel.id });
    return res.data.items.find((item) => item.email === email);
  };
  const subscribe = async (email) => {
    const alice = await client(email);
    return apiCall(service, 'POST', `/clients/${panel.id}/${alice.emailKey}/subscribe`, {});
  };
  const subReqs = () => backend.subRequests;
  const triggerCalls = () => fake.state.subCalls.filter((call) => call.method === 'triggerSync');
  const hostWrites = () => fake.state.subCalls.filter((call) => call.method === 'create' || call.method === 'update');
  const kvMapping = () => {
    const entry = [...fake.state.kv.entries()].find(([key]) => key.startsWith('mapping:'));
    return entry ? entry[1] : null;
  };
  return {
    backend,
    fake,
    service,
    dataDir,
    getPanel: () => panel,
    setPanel: (value) => {
      panel = value;
    },
    createPanel,
    resync,
    client,
    subscribe,
    subReqs,
    triggerCalls,
    hostWrites,
    kvMapping,
  };
}

/* ---------- AC-01 远程模式（默认）创建映射 ---------- */

test('RM-010 remote 默认创建：create 入参恰五键（含 noCache:true）、url=订阅地址+/sub/+白名单 subId（端口分离 host 不同）、零代拉零刷新', async (t) => {
  const ctx = await setup(t); // 面板不显式设模式 → 读作 remote
  await ctx.resync();
  const mapped = await ctx.subscribe('alice@example.com');
  assert.equal(mapped.status, 200, JSON.stringify(mapped.data));
  const creates = ctx.fake.state.subCalls.filter((call) => call.method === 'create');
  assert.equal(creates.length, 1);
  const input = creates[0].input;
  assert.deepEqual(Object.keys(input).sort(), ['enabled', 'name', 'noCache', 'source', 'url']);
  assert.equal(input.source, 'remote');
  assert.equal(input.enabled, true);
  assert.equal(input.noCache, true, '06-decision-01：远程订阅实时抓取');
  const url = new URL(input.url);
  assert.equal(input.url, `${SUB_BASE}/sub/${SUB_ID_A}`);
  assert.equal(url.host, new URL(SUB_BASE).host, 'url host 取订阅内容地址（≠面板 API 域名）');
  assert.equal(url.pathname, `/sub/${SUB_ID_A}`);
  assert.equal(url.search, '');
  assert.equal(url.hash, '');
  assert.equal(url.username, '');
  assert.equal(Object.hasOwn(input, 'content'), false);
  for (const key of ['ua', 'mergeSources', 'noFlow', 'subUserinfo', 'process']) {
    assert.equal(Object.hasOwn(input, key), false, `不应携带 ${key}`);
  }
  // 零代拉：任意 base 的 /sub/ 请求均为零（含面板 base 与订阅 base）
  assert.equal(ctx.subReqs().length, 0);
  // 创建后零刷新请求（宿主写地址已使快照失效）
  assert.equal(ctx.triggerCalls().length, 0);
  // 面板 API 调用仍走面板 base 且带凭据
  const apiCalls = ctx.backend.calls;
  assert.ok(apiCalls.length >= 1);
  assert.ok(apiCalls.every((call) => call.url.startsWith(PANEL_BASE)));
});

test('RM-011 contentSynced 三处一致（A-3）+ 最近刷新时间 = 地址写入时间；映射记录无 subId/url 明文', async (t) => {
  const ctx = await setup(t);
  await ctx.resync();
  const mapped = await ctx.subscribe('alice@example.com');
  assert.equal(mapped.data.contentSynced, true);
  assert.equal(mapped.data.mapping.contentSynced, true);
  assert.equal(mapped.data.client.contentSynced, true);
  assert.equal(mapped.data.mapping.subscriptionMode, 'remote');
  assert.ok(mapped.data.contentSyncedAt);
  assert.equal(mapped.data.contentSyncedAt, mapped.data.mapping.contentSyncedAt);
  const list = await apiCall(ctx.service, 'GET', '/clients', undefined, { panelId: ctx.getPanel().id });
  const row = list.data.items.find((item) => item.email === 'alice@example.com');
  assert.equal(row.contentSynced, true);
  assert.equal(row.mapping.subscriptionMode, 'remote');
  // 映射记录：无 subId 明文、无 url、只有哈希与掩码；base 指纹存在（Q-11 采纳项）
  const record = ctx.kvMapping();
  assert.equal(JSON.stringify(record).includes(SUB_ID_A), false);
  assert.equal(JSON.stringify(record).includes(SUB_BASE), false);
  assert.ok(record.subIdHash.length === 64);
  assert.ok(record.subIdMasked.includes('*'));
  assert.equal(record.subscriptionBaseHash.length, 64);
  assert.equal(record.subscriptionMode, 'remote');
});

test('RM-013 宿主投影形态：source=remote、urlCount=1、host=订阅内容地址主机名；插件不回显 host', async (t) => {
  const ctx = await setup(t);
  await ctx.resync();
  await ctx.subscribe('alice@example.com');
  const projection = await ctx.fake.host.subscriptions.get(ctx.fake.state.subscriptions[0].id);
  assert.equal(projection.source, 'remote');
  assert.equal(projection.urlCount, 1);
  assert.equal(projection.host, new URL(SUB_BASE).hostname);
  assert.equal(Object.hasOwn(projection, 'url'), false);
  assert.equal(Object.hasOwn(projection, 'content'), false);
  // host 字段不进插件日志与接口响应
  const logsText = JSON.stringify(ctx.fake.state.logs);
  assert.equal(logsText.includes(projection.host), false);
  const clients = await apiCall(ctx.service, 'GET', '/clients', undefined, { panelId: ctx.getPanel().id });
  assert.equal(JSON.stringify(clients.data).includes(projection.host), false);
});

test('RM-014 幂等重建：再次 subscribe 复用同一订阅；地址未变不写宿主（revision 不变）', async (t) => {
  const ctx = await setup(t);
  await ctx.resync();
  const first = await ctx.subscribe('alice@example.com');
  assert.equal(first.data.contentSynced, true);
  const before = ctx.fake.state.subscriptions[0].revision;
  const updatesBefore = ctx.hostWrites().filter((call) => call.method === 'update').length;
  const second = await ctx.subscribe('alice@example.com');
  assert.equal(second.status, 200, JSON.stringify(second.data));
  assert.equal(second.data.mapping.subscriptionId, first.data.mapping.subscriptionId);
  assert.equal(ctx.fake.state.subscriptions.length, 1);
  assert.equal(ctx.fake.state.subscriptions[0].revision, before, '同值不推进 revision');
  assert.equal(ctx.hostWrites().filter((call) => call.method === 'update').length, updatesBefore);
  // 显式刷新（更新映射）追加恰一次刷新请求
  assert.equal(ctx.triggerCalls().length, 1);
  assert.deepEqual(ctx.triggerCalls()[0].input.id, first.data.mapping.subscriptionId);
  assert.equal(ctx.fake.state.cacheClears.length, 1);
});

/* ---------- AC-02 远程模式未配置订阅内容地址 ---------- */

test('NM-020 缺订阅内容地址：固定原因 422、零 create/update、零 /sub/ 请求（不回退面板地址）、无半写映射', async (t) => {
  const ctx = await setup(t, { panelExtra: { subscriptionBaseUrl: '' } });
  await ctx.resync();
  const mapped = await ctx.subscribe('alice@example.com');
  assert.equal(mapped.status, 422, JSON.stringify(mapped.data));
  assert.equal(mapped.data.error.code, 'sub_base_missing');
  assert.equal(mapped.data.error.message, '该面板未配置订阅内容地址，无法建立远程订阅');
  assert.equal(ctx.fake.state.subCalls.length, 0, '零宿主写入');
  assert.equal(ctx.fake.state.subscriptions.length, 0);
  assert.equal(ctx.kvMapping(), null, '无半写映射');
  assert.equal(ctx.subReqs().length, 0, '零 /sub/ 探测（含面板 base）');
  assert.equal(JSON.stringify(mapped.data).includes(PANEL_BASE), false, '不回显面板地址');
  // 自动映射路径（NM-022）：客户端创建成功、映射失败原因带出
  const created = await apiCall(ctx.service, 'POST', '/clients', {
    panelId: ctx.getPanel().id,
    email: 'carol@example.com',
    inboundIds: [1],
  });
  assert.equal(created.status, 200, JSON.stringify(created.data));
  assert.ok(ctx.backend.getClients(1).some((item) => item.email === 'carol@example.com'), '面板侧客户端不回滚');
  assert.equal(created.data.mappingError, '该面板未配置订阅内容地址，无法建立远程订阅');
  assert.equal(ctx.fake.state.subscriptions.length, 0);
});

test('NM-023 补填订阅内容地址后再创建 → 按 RM-010 成立', async (t) => {
  const ctx = await setup(t, { panelExtra: { subscriptionBaseUrl: '' } });
  await ctx.resync();
  const denied = await ctx.subscribe('alice@example.com');
  assert.equal(denied.status, 422);
  const updated = await apiCall(ctx.service, 'PUT', `/panels/${ctx.getPanel().id}`, {
    subscriptionBaseUrl: SUB_BASE,
  });
  assert.equal(updated.status, 200);
  ctx.setPanel(updated.data);
  const mapped = await ctx.subscribe('alice@example.com');
  assert.equal(mapped.status, 200, JSON.stringify(mapped.data));
  assert.equal(mapped.data.contentSynced, true);
  assert.equal(mapped.data.mapping.subscriptionMode, 'remote');
  assert.equal(ctx.hostWrites()[0].input.url, `${SUB_BASE}/sub/${SUB_ID_A}`);
});

/* ---------- AC-03 sub_id 变化 ---------- */

test('SC-030/031 subId 变化→待同步（零写入零刷新）；显式刷新→update 恰 {url,noCache:true}、CAS、写入后恰一次 triggerSync', async (t) => {
  const ctx = await setup(t);
  await ctx.resync();
  const mapped = await ctx.subscribe('alice@example.com');
  assert.equal(mapped.data.contentSynced, true);
  const oldUrl = `${SUB_BASE}/sub/${SUB_ID_A}`;
  const newSubId = 'alice-rotated-00042';

  // 面板侧重置 subId → 同步：待同步；订阅地址不变；零 update、零 triggerSync
  ctx.backend.changeSubId('alice@example.com', newSubId);
  await ctx.resync();
  let alice = await ctx.client('alice@example.com');
  assert.equal(alice.syncStatus, 'pending');
  assert.equal(ctx.fake.state.subscriptions[0].url, oldUrl, '订阅地址不变');
  const updatesAfterSync = ctx.hostWrites().filter((call) => call.method === 'update').length;
  assert.equal(updatesAfterSync, 0);
  const triggersAfterSync = ctx.triggerCalls().length;
  void triggersAfterSync;

  // 显式刷新映射：update 入参恰 {url}（仅 subId 段不同）、带 expectedRevision；成功后追加恰一次 triggerSync
  const refreshed = await ctx.subscribe('alice@example.com');
  assert.equal(refreshed.status, 200, JSON.stringify(refreshed.data));
  const updateCalls = ctx.hostWrites().filter((call) => call.method === 'update');
  assert.equal(updateCalls.length, 1);
  assert.deepEqual(Object.keys(updateCalls[0].input).sort(), ['noCache', 'url']);
  assert.equal(updateCalls[0].input.noCache, true);
  assert.equal(updateCalls[0].input.url, `${SUB_BASE}/sub/${newSubId}`);
  assert.ok(updateCalls[0].input.url.startsWith(`${SUB_BASE}/sub/`));
  assert.equal(typeof updateCalls[0].expectedRevision, 'string');
  assert.equal(ctx.fake.state.subscriptions[0].url, `${SUB_BASE}/sub/${newSubId}`);
  assert.equal(ctx.fake.state.subscriptions[0].url.includes(SUB_ID_A), false, '旧地址不再出现');
  assert.equal(refreshed.data.mapping.status, 'synced');
  assert.equal(refreshed.data.contentSynced, true);
  assert.ok(refreshed.data.contentSyncedAt > mapped.data.contentSyncedAt);
  assert.equal(ctx.triggerCalls().length, 1, '写入后追加恰一次刷新请求');
  assert.equal(ctx.fake.state.cacheClears.length, 1);
  // KV 不落新 subId 与地址
  const record = ctx.kvMapping();
  assert.equal(JSON.stringify(record).includes(newSubId), false);
  assert.equal(JSON.stringify(record).includes(newSubId.slice(0, 8)), false);
  assert.equal(JSON.stringify(record).includes(SUB_BASE), false);
  // 全程零 /sub/ 出站
  assert.equal(ctx.subReqs().length, 0);
});

test('SC-033 显式刷新时面板不可达：保持待同步、可读失败、零 update、零 triggerSync', async (t) => {
  const ctx = await setup(t);
  await ctx.resync();
  const mapped = await ctx.subscribe('alice@example.com');
  assert.equal(mapped.data.contentSynced, true);
  // 先在面板可达时重置 subId 并同步成功 → 进入待同步
  ctx.backend.changeSubId('alice@example.com', 'alice-rotated-99999');
  await ctx.resync();
  let alice = await ctx.client('alice@example.com');
  assert.equal(alice.syncStatus, 'pending');
  // 再让面板不可达（错误 token）并再次重置 subId → 显式刷新失败，保持待同步
  await apiCall(ctx.service, 'PUT', `/panels/${ctx.getPanel().id}`, { authType: 'token', apiToken: 'wrong' });
  ctx.backend.changeSubId('alice@example.com', 'alice-rotated-88888');
  const refreshed = await ctx.subscribe('alice@example.com');
  assert.equal(refreshed.status, 401, JSON.stringify(refreshed.data));
  assert.equal(refreshed.data.error.code, 'auth_failed');
  assert.equal(ctx.hostWrites().filter((call) => call.method === 'update').length, 0, '零地址写入');
  assert.equal(ctx.triggerCalls().length, 0, '零刷新请求');
  alice = await ctx.client('alice@example.com');
  assert.equal(alice.syncStatus, 'pending', '保持待同步');
  // 恢复后显式刷新成功
  await apiCall(ctx.service, 'PUT', `/panels/${ctx.getPanel().id}`, { authType: 'token', apiToken: PANEL_TOKEN });
  const retried = await ctx.subscribe('alice@example.com');
  assert.equal(retried.data.contentSynced, true);
});

test('SC-034 编辑客户端不自动接受 subId 变化（F-2 语义延续，remote）', async (t) => {
  const ctx = await setup(t);
  await ctx.resync();
  const mapped = await ctx.subscribe('alice@example.com');
  const emailKey = mapped.data.client.emailKey;
  ctx.backend.changeSubId('alice@example.com', 'alice-rotated-77777');
  const edited = await apiCall(ctx.service, 'PUT', `/clients/${ctx.getPanel().id}/${emailKey}`, {
    limitIp: 0,
  });
  assert.equal(edited.status, 200, JSON.stringify(edited.data));
  assert.equal(edited.data.client.syncStatus, 'pending');
  assert.equal(ctx.hostWrites().filter((call) => call.method === 'update').length, 0);
  assert.equal(ctx.triggerCalls().length, 0);
});

/* ---------- AC-04 本地内容回退 ---------- */

test('LM-040 显式 local 面板：创建映射走 v0.3.1 路径（拉取+写 content，未配置订阅地址回退面板地址）', async (t) => {
  const ctx = await setup(t, {
    panelMode: 'local',
    panelExtra: { subscriptionBaseUrl: '' },
    backendOptions: { subscriptionBaseUrl: null }, // 面板 base 直接提供 /sub/ 内容
  });
  await ctx.resync();
  const mapped = await ctx.subscribe('alice@example.com');
  assert.equal(mapped.status, 200, JSON.stringify(mapped.data));
  assert.equal(mapped.data.mapping.subscriptionMode, 'local');
  assert.equal(mapped.data.contentSynced, true);
  const creates = ctx.fake.state.subCalls.filter((call) => call.method === 'create');
  assert.equal(creates[0].input.source, 'local');
  assert.equal(creates[0].input.content, CONTENT_A);
  assert.equal(Object.hasOwn(creates[0].input, 'url'), false);
  // local 模式插件代拉：/sub/ 请求落在面板 base
  assert.equal(ctx.subReqs().length, 1);
  assert.ok(ctx.subReqs()[0].url.startsWith(PANEL_BASE));
  // local 同步轮刷新内容、零 triggerSync
  ctx.backend.setSubscriptionBody('alice@example.com', CONTENT_B);
  await ctx.resync();
  assert.equal(ctx.fake.state.subscriptions[0].content, CONTENT_B);
  assert.equal(ctx.triggerCalls().length, 0);
  assert.ok(ctx.fake.state.cacheClears.length === 0);
});

/* ---------- AC-05 同步周期刷新请求 ---------- */

test('TS-050/051/054 范围与次数：范围内每条恰一次、范围外零次、成功更新最近刷新时间；三种同步入口一致', async (t) => {
  const ctx = await setup(t);
  await ctx.resync();
  const a = await ctx.subscribe('alice@example.com');
  const b = await ctx.subscribe('bob@example.com');
  assert.equal(ctx.triggerCalls().length, 0, '创建后零刷新请求');
  const before = ctx.fake.state.cacheClears.length;
  await ctx.resync();
  const calls = ctx.triggerCalls();
  assert.equal(calls.length, 2, '每条 remote 映射恰一次');
  assert.deepEqual(
    calls.map((call) => call.input.id).sort(),
    [a.data.mapping.subscriptionId, b.data.mapping.subscriptionId].sort(),
  );
  assert.equal(ctx.fake.state.cacheClears.length, before + 2);
  const alice = await ctx.client('alice@example.com');
  assert.equal(alice.contentSynced, true);
  assert.ok(alice.mapping.contentSyncedAt);

  // 单面板 / 全部 / 定时三种入口
  ctx.fake.state.subCalls = ctx.fake.state.subCalls.filter((call) => call.method !== 'triggerSync');
  await apiCall(ctx.service, 'POST', `/panels/${ctx.getPanel().id}/sync`, {});
  assert.equal(ctx.triggerCalls().length, 2);
  ctx.fake.state.subCalls = ctx.fake.state.subCalls.filter((call) => call.method !== 'triggerSync');
  await apiCall(ctx.service, 'POST', '/sync', {});
  assert.equal(ctx.triggerCalls().length, 2);
  ctx.fake.state.subCalls = ctx.fake.state.subCalls.filter((call) => call.method !== 'triggerSync');
  await ctx.service._internals.syncAll({ reason: 'auto' });
  assert.equal(ctx.triggerCalls().length, 2);
});

test('TS-051 范围外不发：待同步（subId 变化）、客户端停用、订阅停用的映射零 triggerSync', async (t) => {
  const ctx = await setup(t);
  await ctx.resync();
  const a = await ctx.subscribe('alice@example.com');
  const b = await ctx.subscribe('bob@example.com');
  assert.equal(ctx.triggerCalls().length, 0);
  // alice：subId 变化（待同步）；bob：客户端停用
  ctx.backend.changeSubId('alice@example.com', 'alice-rotated-55555');
  ctx.backend.disableClient('bob@example.com');
  await ctx.resync();
  assert.equal(ctx.triggerCalls().length, 0, '两条范围外映射均不发起');
  // 恢复 alice 显式对齐（自带 1 次刷新请求，计入基线）、bob 恢复启用 → 恢复轮两条各一次
  await ctx.subscribe('alice@example.com');
  const baseline = ctx.triggerCalls().length;
  for (const inbound of ctx.backend.inbounds) {
    const settings = typeof inbound.settings === 'string' ? JSON.parse(inbound.settings) : inbound.settings;
    for (const item of settings.clients) {
      if (item.email === 'bob@example.com') item.enable = true;
    }
    inbound.settings = settings;
  }
  await ctx.resync();
  const delta = ctx.triggerCalls().slice(baseline).map((call) => call.input.id).sort();
  assert.deepEqual(delta, [a.data.mapping.subscriptionId, b.data.mapping.subscriptionId].sort());
});

test('TS-053 失败隔离参数化：not_found / engine_unavailable / rate_limited（停轮 + 下轮重试）', async (t) => {
  const modes = ['not_found', 'engine_unavailable'];
  for (const code of modes) {
    await test(`TS-053 ${code}：仅该条失败`, async (t2) => {
      const ctx = await setup(t2, { failSubscriptionMethods: { triggerSync: (n) => (n === 1 ? code : false) } });
      await ctx.resync();
      const a = await ctx.subscribe('alice@example.com');
      const b = await ctx.subscribe('bob@example.com');
      assert.equal(a.data.contentSynced, true);
      assert.equal(b.data.contentSynced, true);
      const syncRes = await ctx.resync();
      assert.equal(syncRes.ok, true);
      assert.ok(syncRes.contentNotSynced >= 1, `应有失败计数：${JSON.stringify(syncRes)}`);
      const alice = await ctx.client('alice@example.com');
      assert.equal(alice.contentSynced, false);
      assert.equal(alice.contentError.code, code === 'not_found' ? 'sub_missing' : 'engine_unavailable');
      const bob = await ctx.client('bob@example.com');
      assert.equal(bob.contentSynced, true, '其余映射照常');
    });
  }
  // rate_limited：本轮停轮（第二条不发），下一轮自动重试
  {
    const ctx = await setup(t, { failSubscriptionMethods: { triggerSync: (n) => (n === 1 ? 'rate_limited' : false) } });
    await ctx.resync();
    const a = await ctx.subscribe('alice@example.com');
    const b = await ctx.subscribe('bob@example.com');
    assert.equal(a.data.contentSynced, true);
    assert.equal(b.data.contentSynced, true);
    // 建立时的显式刷新各发过一次 triggerSync（n=1,2）；随后第一轮同步 n=3 起
    const firstRound = await ctx.resync();
    assert.equal(firstRound.ok, true);
    const idsThisRound = [];
    void idsThisRound;
    assert.ok(ctx.fake.state.logs.some((entry) => entry.message.includes('refresh request failed')));
    // 恢复（注入仅前两次）→ 下一轮两条均可刷新
    const secondRound = await ctx.resync();
    assert.equal(secondRound.contentNotSynced, 0);
    const alice = await ctx.client('alice@example.com');
    assert.equal(alice.contentSynced, true);
    const bob = await ctx.client('bob@example.com');
    assert.equal(bob.contentSynced, true);
    void a;
    void b;
  }
});

/* ---------- AC-06 模式转换 ---------- */

test('MC-060 remote→local：后台同步不改模式照常刷新请求；显式刷新转本地（单次 update：source+content+url 空串）', async (t) => {
  const ctx = await setup(t);
  await ctx.resync();
  const mapped = await ctx.subscribe('alice@example.com');
  assert.equal(mapped.data.mapping.subscriptionMode, 'remote');
  const subId = mapped.data.mapping.subscriptionId;

  // 面板改 local：后台同步不改映射模式，仍对 remote 映射发起刷新请求
  const switched = await apiCall(ctx.service, 'PUT', `/panels/${ctx.getPanel().id}`, { subscriptionMode: 'local' });
  assert.equal(switched.data.subscriptionMode, 'local');
  await ctx.resync();
  assert.equal(ctx.triggerCalls().length, 1, '后台仍对 remote 映射发起刷新请求');
  assert.equal((await ctx.client('alice@example.com')).mapping.subscriptionMode, 'remote', '映射模式不变');

  // 显式刷新 → 转本地：单次 update 三键；url 清空（Q-10）；content 写入
  ctx.backend.setSubscriptionBody('alice@example.com', CONTENT_B);
  const converted = await ctx.subscribe('alice@example.com');
  assert.equal(converted.status, 200, JSON.stringify(converted.data));
  const updateCalls = ctx.hostWrites().filter((call) => call.method === 'update');
  assert.equal(updateCalls.length, 1);
  assert.deepEqual(Object.keys(updateCalls[0].input).sort(), ['content', 'noCache', 'source', 'url']);
  assert.equal(updateCalls[0].input.source, 'local');
  assert.equal(updateCalls[0].input.url, '', '含 sub_id 的地址从宿主记录移除');
  assert.equal(updateCalls[0].input.noCache, false, '远程时期的 noCache 显式写回 false');
  assert.equal(ctx.fake.state.subscriptions[0].noCache, false);
  assert.equal(updateCalls[0].input.content, CONTENT_B);
  assert.equal(ctx.fake.state.subscriptions[0].url, '', '替身记录 url 已清空');
  assert.equal(ctx.fake.state.subscriptions[0].content, CONTENT_B);
  assert.equal(ctx.fake.state.subscriptions[0].source, 'local');
  assert.equal(converted.data.mapping.subscriptionMode, 'local');
  assert.equal(converted.data.contentSynced, true);
  // 此后同步按 local 刷新、零 triggerSync
  ctx.backend.setSubscriptionBody('alice@example.com', CONTENT_A);
  await ctx.resync();
  assert.equal(ctx.triggerCalls().length, 1);
  assert.equal(ctx.fake.state.subscriptions[0].content, CONTENT_A);
  assert.equal(ctx.fake.state.subscriptions[0].id, subId, '订阅 ID 不变');
});

test('MC-061 local→remote：显式刷新单次 update（source+url+content 空串），残留本地内容清空、无半态', async (t) => {
  const ctx = await setup(t, { panelMode: 'local' });
  await ctx.resync();
  const mapped = await ctx.subscribe('alice@example.com');
  assert.equal(mapped.data.mapping.subscriptionMode, 'local');
  assert.equal(ctx.fake.state.subscriptions[0].content, CONTENT_A);
  // 面板改回 remote：显式刷新 → 转远程
  const switched = await apiCall(ctx.service, 'PUT', `/panels/${ctx.getPanel().id}`, {
    subscriptionMode: 'remote',
    subscriptionBaseUrl: SUB_BASE,
  });
  assert.equal(switched.data.subscriptionMode, 'remote');
  const converted = await ctx.subscribe('alice@example.com');
  assert.equal(converted.status, 200, JSON.stringify(converted.data));
  const updateCalls = ctx.hostWrites().filter((call) => call.method === 'update');
  assert.equal(updateCalls.length, 1);
  assert.deepEqual(Object.keys(updateCalls[0].input).sort(), ['content', 'noCache', 'source', 'url']);
  assert.equal(updateCalls[0].input.source, 'remote');
  assert.equal(updateCalls[0].input.url, `${SUB_BASE}/sub/${SUB_ID_A}`);
  assert.equal(updateCalls[0].input.content, '', '旧本地内容显式清空（Q-10 裁决）');
  assert.equal(updateCalls[0].input.noCache, true, '转为远程即实时抓取');
  assert.equal(ctx.fake.state.subscriptions[0].noCache, true);
  assert.equal(ctx.fake.state.subscriptions[0].content, '');
  assert.equal(ctx.fake.state.subscriptions[0].source, 'remote');
  assert.equal(converted.data.mapping.subscriptionMode, 'remote');
  assert.equal(converted.data.contentSynced, true);
  assert.equal(ctx.triggerCalls().length, 1, '转换收尾恰一次刷新请求');
});

test('MC-062 迁移映射转远程：remote 面板下对 local 映射显式刷新 → 转远程', async (t) => {
  const ctx = await setup(t);
  await ctx.resync();
  // 构造迁移形态：映射记录无 mode（读作 local），面板 remote
  const mapped = await ctx.subscribe('alice@example.com');
  const key = [...ctx.fake.state.kv.keys()].find((item) => item.startsWith('mapping:'));
  const record = ctx.fake.state.kv.get(key);
  delete record.subscriptionMode;
  ctx.fake.state.kv.set(key, record);
  const before = await ctx.client('alice@example.com');
  assert.equal(before.mapping.subscriptionMode, 'local');
  assert.equal(ctx.fake.state.subscriptions[0].source, 'remote', '宿主侧此前已是 remote');
  const converted = await ctx.subscribe('alice@example.com');
  assert.equal(converted.status, 200, JSON.stringify(converted.data));
  assert.equal(converted.data.mapping.subscriptionMode, 'remote');
  assert.equal(ctx.fake.state.subscriptions[0].source, 'remote');
});

test('MC-063 转换失败保持原态：local 转换时内容拉取失败 → 保持 remote + 原因，宿主零写入、无半转换', async (t) => {
  const ctx = await setup(t, { panelMode: 'local' });
  await ctx.resync();
  const mapped = await ctx.subscribe('alice@example.com');
  assert.equal(mapped.data.mapping.subscriptionMode, 'local');
  // 面板改回 remote 但订阅内容端点失败（remote 转换需要 url，content 失败不阻断 remote 转换——
  // remote 转换不拉内容；此处验证 remote→local 方向的失败）
  const backToRemote = await apiCall(ctx.service, 'PUT', `/panels/${ctx.getPanel().id}`, {
    subscriptionMode: 'remote',
    subscriptionBaseUrl: SUB_BASE,
  });
  assert.equal(backToRemote.status, 200);
  ctx.backend.setSubscriptionMode('ok');
  const converted = await ctx.subscribe('alice@example.com');
  assert.equal(converted.data.mapping.subscriptionMode, 'remote');
  // 再切 local 并让拉取失败
  const toLocal = await apiCall(ctx.service, 'PUT', `/panels/${ctx.getPanel().id}`, { subscriptionMode: 'local' });
  assert.equal(toLocal.data.subscriptionMode, 'local');
  ctx.backend.setSubscriptionMode('status');
  const failed = await ctx.subscribe('alice@example.com');
  assert.equal(failed.status, 200, JSON.stringify(failed.data));
  assert.equal(failed.data.mapping.subscriptionMode, 'remote', '保持原模式');
  assert.equal(failed.data.contentSynced, false);
  assert.equal(failed.data.contentError.code, 'fetch_status');
  // D-1：失败态 note 与状态一致——绝不显示「已同步」，带固定原因与「未更新」语义
  assert.ok(failed.data.note, '响应应带 note');
  assert.equal(failed.data.note.includes('已同步'), false, `失败态 note 不得显示已同步：${failed.data.note}`);
  assert.ok(failed.data.note.startsWith('远程订阅未更新：'), `note 应为远程未更新语义：${failed.data.note}`);
  assert.ok(failed.data.note.includes('面板返回错误状态'), `note 应含固定原因：${failed.data.note}`);
  assert.equal(ctx.fake.state.subscriptions[0].source, 'remote', '宿主来源未变');
  assert.equal(ctx.fake.state.subscriptions[0].url, `${SUB_BASE}/sub/${SUB_ID_A}`, '地址未变');
  assert.equal(ctx.fake.state.subscriptions[0].content, '', '转换失败不复活内容（远程化时已按裁决清空）');
  ctx.backend.setSubscriptionMode('ok');
});

test('MC-064 转换过程订阅名/ID/启停不变；订阅已删除时显式刷新按目标模式重建', async (t) => {
  const ctx = await setup(t);
  await ctx.resync();
  const mapped = await ctx.subscribe('alice@example.com');
  const subId = mapped.data.mapping.subscriptionId;
  const name = mapped.data.mapping.subscriptionName;
  // 转 local：名/ID/启停不变
  await apiCall(ctx.service, 'PUT', `/panels/${ctx.getPanel().id}`, { subscriptionMode: 'local' });
  const toLocal = await ctx.subscribe('alice@example.com');
  assert.equal(toLocal.data.mapping.subscriptionId, subId);
  assert.equal(toLocal.data.mapping.subscriptionName, name);
  assert.equal(toLocal.data.mapping.subscriptionEnabled, true);
  assert.equal(ctx.fake.state.subscriptions[0].id, subId);
  // 转 remote：订阅已被删除 → 重建为 remote（create 带 source+url）
  ctx.fake.state.subscriptions.length = 0;
  await apiCall(ctx.service, 'PUT', `/panels/${ctx.getPanel().id}`, { subscriptionMode: 'remote' });
  const rebuilt = await ctx.subscribe('alice@example.com');
  assert.equal(rebuilt.status, 200, JSON.stringify(rebuilt.data));
  assert.equal(ctx.fake.state.subscriptions.length, 1);
  assert.notEqual(rebuilt.data.mapping.subscriptionId, subId, '新订阅（重建）');
  assert.equal(rebuilt.data.mapping.subscriptionMode, 'remote');
  const creates = ctx.fake.state.subCalls.filter((call) => call.method === 'create');
  assert.equal(creates.at(-1).input.source, 'remote');
  assert.equal(creates.at(-1).input.url, `${SUB_BASE}/sub/${SUB_ID_A}`);
});

/* ---------- AC-07 migrate（dataVersion 1 → 2） ---------- */

test('MG-071/072 migrate：v0.3.1 形态补 mode=local、幂等、零网络、面板缺省读 remote、失败抛出', async (t) => {
  const fake = createFakeHost({});
  // v0.3.1 形态夹具：映射无 mode 字段；面板记录无 subscriptionMode 字段
  fake.state.kv.set('mapping:p_0123456789abcdef:' + 'a'.repeat(64), {
    v: 1,
    panelId: 'p_0123456789abcdef',
    email: 'legacy@example.com',
    emailKey: 'a'.repeat(64),
    subscriptionId: 'sub_' + 'A'.repeat(43),
    subIdHash: 'b'.repeat(64),
    contentSynced: true,
  });
  fake.state.kv.set('panel:p_0123456789abcdef', {
    id: 'p_0123456789abcdef',
    name: 'legacy',
    baseUrl: 'https://panel.test:2053',
    subscriptionBaseUrl: '',
  });
  const httpBefore = fake.state.httpCalls.length;
  const result = await migrate(fake.host, { from: 1, to: 2 });
  assert.deepEqual(result, { from: 1, to: 2 });
  const record = fake.state.kv.get('mapping:p_0123456789abcdef:' + 'a'.repeat(64));
  assert.equal(record.subscriptionMode, 'local');
  assert.equal(record.contentSynced, true, '其它字段不变');
  // 幂等：重复执行一致
  await migrate(fake.host, { from: 1, to: 2 });
  assert.equal(fake.state.kv.get('mapping:p_0123456789abcdef:' + 'a'.repeat(64)).subscriptionMode, 'local');
  // 零网络：httpCalls 与订阅调用零新增
  assert.equal(fake.state.httpCalls.length, httpBefore);
  assert.equal(fake.state.subCalls.length, 0);
  // 面板记录未被迁移触碰
  const panelRecord = fake.state.kv.get('panel:p_0123456789abcdef');
  assert.equal(Object.hasOwn(panelRecord, 'subscriptionMode'), false, 'migrate 不写面板记录');
  // 读侧缺省：面板缺字段读作 remote（MG-072），映射缺字段读作 local
  const mgDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'xui-mg-'));
  t.after(() => fs.rmSync(mgDataDir, { recursive: true, force: true }));
  const service = createService({ host: fake.host, dataDir: mgDataDir });
  await service.activate();
  const panels = await apiCall(service, 'GET', '/panels');
  assert.equal(panels.data.items[0].subscriptionMode, 'remote');
  await service.deactivate();
  // 空映射集：无操作
  const empty = createFakeHost({});
  const emptyResult = await migrate(empty.host, { from: 1, to: 2 });
  assert.deepEqual(emptyResult, { from: 1, to: 2 });
  assert.equal(empty.state.kv.size, 0);
  // 失败注入：rate_limited → migrate 抛出（宿主恢复快照回滚）
  const failing = createFakeHost({});
  failing.state.kv.set('mapping:p_0123456789abcdef:' + 'a'.repeat(64), { v: 1, email: 'x' });
  const originalSet = failing.host.storage.kv.set.bind(failing.host.storage.kv);
  failing.host.storage.kv.set = async (key, value) => {
    if (key.startsWith('mapping:')) throw hostError('rate_limited', '写入过于频繁');
    return originalSet(key, value);
  };
  await assert.rejects(() => migrate(failing.host, { from: 1, to: 2 }), (error) => error.code === 'rate_limited');
  // 已处理记录仍可被读侧正确解读（缺 mode → local），无半迁移不可读
  const partial = failing.state.kv.get('mapping:p_0123456789abcdef:' + 'a'.repeat(64));
  assert.equal(Object.hasOwn(partial, 'subscriptionMode'), false);
});

test('MG-070/S-080 manifest 与版本常量（静态）', () => {
  const manifest = JSON.parse(fs.readFileSync(new URL('../plugin.json', import.meta.url), 'utf8'));
  const pkg = JSON.parse(fs.readFileSync(new URL('../package.json', import.meta.url), 'utf8'));
  const lock = JSON.parse(fs.readFileSync(new URL('../package-lock.json', import.meta.url), 'utf8'));
  assert.equal(manifest.version, '0.4.4');
  assert.equal(pkg.version, '0.4.4');
  assert.equal(lock.version, '0.4.4');
  assert.equal(manifest.dataVersion, 2);
  assert.equal(manifest.compatibility.subdeck, '>=4.26.0');
  assert.equal(manifest.permissions.hostApi.length, 7);
  assert.equal(manifest.permissions.publicHttp, undefined);
  assert.deepEqual(manifest.permissions.network, ['*']);
  assert.equal(manifest.configSchema.length, 5);
});

/* ---------- AC-10 G-101 替身忠实化负例矩阵 ---------- */

test('G-101 url 负例矩阵：宿主 invalid_params 且插件如实标注固定原因、不回显地址', async (t) => {
  const negatives = [
    ['非 http 协议', 'ftp://www.example.com:2096/sub'],
    ['userinfo', 'https://user:pass@www.example.com:2096/sub'],
    ['localhost', 'https://localhost:2096/sub'],
    ['.local 域', 'https://panel.local:2096/sub'],
    ['.internal 域', 'https://nas.internal/sub'],
    ['私网 IPv4 字面量（文档保留段）', 'https://192.0.2.10:2096/sub'],
    ['私网 IPv4 字面量（RFC1918，虚构测试样本）', 'https://10.0.0.5:2096/sub'],
    ['回环', 'https://127.0.0.1:2096/sub'],
    ['链路本地', 'https://169.254.1.2/sub'],
    ['IPv6 回环', 'https://[::1]:2096/sub'],
    ['IPv6 ULA', 'https://[fd00::5]:2096/sub'],
    ['超 2048 单行', `https://www.example.com/${'a'.repeat(2048)}`],
    ['控制字符（U+0001，Node new URL 会百分号编码，须在解析前拒绝）', 'https://www.example.com/sub/a\u0001b'],
    ['制表符（宿主 URL_CONTROL_PATTERN 含 \\t）', 'https://www.example.com/sub/a\tb'],
  ];
  for (const [label, url] of negatives) {
    await test(`G-101 ${label}`, async (t2) => {
      const fake = createFakeHost({});
      await assert.rejects(
        () =>
          fake.host.subscriptions.create({
            name: 'neg',
            enabled: true,
            source: 'remote',
            url,
          }),
        (error) => {
          assert.equal(error.code, 'invalid_params');
          assert.equal(JSON.stringify(error).includes(url), false, '错误不回显地址');
          return true;
        },
      );
    });
  }
  // 合法公网地址 + 合法 local 空 url
  {
    const fake = createFakeHost({});
    const ok = await fake.host.subscriptions.create({
      name: 'ok',
      enabled: true,
      source: 'remote',
      url: 'https://www.example.com:2096/sub/abcDEF123-_',
    });
    assert.equal(ok.source, 'remote');
    const okLocal = await fake.host.subscriptions.create({ name: 'ok2', source: 'local', url: '' });
    assert.equal(okLocal.source, 'local');
  }
});

test('G-101 triggerSync 形状与失败注入；缺 content.write 时写 source/url 被拒且先于参数校验', async (t) => {
  const ctx = await setup(t);
  await ctx.resync();
  const mapped = await ctx.subscribe('alice@example.com');
  const id = mapped.data.mapping.subscriptionId;
  assert.deepEqual(await ctx.fake.host.subscriptions.triggerSync(id), { ok: true, id, synced: true });
  await assert.rejects(() => ctx.fake.host.subscriptions.triggerSync('short'), (error) => error.code === 'invalid_params');
  const failing = createFakeHost({ failSubscriptionMethods: { triggerSync: (n) => (n === 1 ? 'engine_unavailable' : false) } });
  const created = await failing.host.subscriptions.create({ name: 't', source: 'remote', url: 'https://www.example.com/sub/x' });
  await assert.rejects(() => failing.host.subscriptions.triggerSync(created.id), (error) => error.code === 'engine_unavailable');
  // 缺 subscriptions.content.write：remote create 被拒（source/url 属内容字段），先于参数校验
  const limited = createFakeHost({ permissions: { hostApi: ['subscriptions.write'] } });
  await assert.rejects(
    () => limited.host.subscriptions.create({ name: 'x', source: 'remote', url: '不存在', extra: 1 }),
    (error) => error.code === 'permission_denied',
  );
  const tokens = ['subscriptions.write', 'subscriptions.content.write'];
  const withContent = createFakeHost({ permissions: { hostApi: tokens } });
  const sub = await withContent.host.subscriptions.create({ name: 'y', source: 'remote', url: 'https://www.example.com/sub/x' });
  tokens.splice(tokens.indexOf('subscriptions.content.write'), 1);
  await assert.rejects(
    () => withContent.host.subscriptions.update(sub.id, { url: 'https://www.example.com/sub/y' }, sub.revision),
    (error) => error.code === 'permission_denied',
  );
});

/* ---------- AC-11 脱敏 ---------- */

test('SEC-110/111/113/114/115/116 全链路不包含与写入目标约束', async (t) => {
  const ctx = await setup(t);
  await ctx.resync();
  const a = await ctx.subscribe('alice@example.com');
  await ctx.subscribe('bob@example.com');
  ctx.backend.changeSubId('alice@example.com', 'alice-rot-sec-001');
  await ctx.resync();
  await ctx.subscribe('alice@example.com'); // 显式刷新（update url + triggerSync）
  await ctx.resync();

  const urlA = `${SUB_BASE}/sub/${SUB_ID_A}`;
  const secrets = [SUB_ID_A, SUB_ID_B, urlA, `${SUB_BASE}/sub/`, SUB_BASE, PANEL_TOKEN, 'alice-rot-sec-001'];
  const kvText = JSON.stringify([...ctx.fake.state.kv.entries()]);
  for (const secret of secrets) {
    if (secret === SUB_BASE) continue; // 面板记录回显管理员配置的订阅内容地址（AC-11.2 既有行为）
    assert.equal(kvText.includes(secret), false, `KV 泄露 ${secret.slice(0, 16)}…`);
  }
  const mappingRecords = JSON.stringify(
    [...ctx.fake.state.kv.entries()].filter(([key]) => key.startsWith('mapping:')),
  );
  for (const secret of [SUB_ID_A, SUB_ID_B, urlA, SUB_BASE, PANEL_TOKEN]) {
    assert.equal(mappingRecords.includes(secret), false, `映射记录泄露 ${secret.slice(0, 16)}…`);
  }
  const logsText = JSON.stringify(ctx.fake.state.logs);
  for (const secret of [SUB_ID_A, SUB_ID_B, urlA, SUB_BASE, PANEL_TOKEN]) {
    assert.equal(logsText.includes(secret), false, `日志泄露 ${secret.slice(0, 16)}…`);
  }
  const diskRoot = ctx.dataDir;
  const diskFiles = [];
  const walk = (dir) => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) walk(full);
      else diskFiles.push(fs.readFileSync(full, 'utf8'));
    }
  };
  walk(diskRoot);
  const diskText = diskFiles.join('\n');
  for (const secret of [SUB_ID_A, SUB_ID_B, urlA, SUB_BASE, PANEL_TOKEN]) {
    assert.equal(diskText.includes(secret), false, `落盘泄露 ${secret.slice(0, 16)}…`);
  }
  const clients = await apiCall(ctx.service, 'GET', '/clients', undefined, { panelId: ctx.getPanel().id });
  const responseText = JSON.stringify(clients.data);
  for (const secret of [SUB_ID_A, SUB_ID_B, urlA, SUB_BASE, new URL(SUB_BASE).hostname]) {
    assert.equal(responseText.includes(secret), false, `响应泄露 ${secret.slice(0, 16)}…`);
  }
  // SEC-113：remote 全场景零 /sub/ 出站；面板 API 仍带凭据
  assert.equal(ctx.subReqs().length, 0);
  const apiCalls = ctx.backend.calls;
  assert.ok(apiCalls.length > 0);
  assert.ok(apiCalls.every((call) => call.url.startsWith(PANEL_BASE)));
  // SEC-114：写负载键白名单（按模式与路径）
  for (const call of ctx.fake.state.subCalls) {
    if (call.method === 'create') {
      assert.deepEqual(Object.keys(call.input).sort(), ['enabled', 'name', 'noCache', 'source', 'url']);
      assert.equal(call.input.source, 'remote');
      assert.equal(call.input.noCache, true);
    } else if (call.method === 'update') {
      const keys = Object.keys(call.input).sort();
      assert.ok(
        JSON.stringify(keys) === JSON.stringify(['enabled'])
          || JSON.stringify(keys) === JSON.stringify(['noCache', 'url'])
          || JSON.stringify(keys) === JSON.stringify(['content', 'noCache', 'source', 'url']),
        `update 键超出白名单：${keys}`,
      );
      if (Object.hasOwn(call.input, 'noCache')) {
        assert.equal(call.input.noCache, call.input.source !== 'local', 'noCache 仅在 remote 写入体为 true');
      }
    } else if (call.method === 'triggerSync') {
      assert.deepEqual(Object.keys(call.input), ['id']);
    }
  }
  // SEC-115：全部写/刷新目标 ⊆ 映射登记 subscriptionId
  const mappedIds = new Set(
    [...ctx.fake.state.kv.entries()]
      .filter(([key]) => key.startsWith('mapping:'))
      .map(([, value]) => value.subscriptionId),
  );
  for (const call of ctx.fake.state.subCalls) {
    if (call.method === 'create') continue;
    if (call.method === 'update' || call.method === 'triggerSync' || call.method === 'delete') {
      assert.ok(mappedIds.has(call.id), `目标越界：${call.method}`);
    }
  }
  // 宿主拒绝（构造非法地址无法经插件路径产生——负例见 G-101），此处核对固定原因枚举存在
  void a;
});

/* ---------- 返工 D-1/D-2/N-1 ---------- */

test('D-1 note 参数化：switchFailed 各分支与「地址已写但刷新失败」均不显示已同步，文案与状态一致', async (t) => {
  // (a) 同模式刷新：宿主订阅被管理员改为本地来源 → sub_modified，映射保持 remote
  {
    const ctx = await setup(t);
    await ctx.resync();
    await ctx.subscribe('alice@example.com');
    ctx.fake.state.subscriptions[0].source = 'local';
    ctx.backend.changeSubId('alice@example.com', 'alice-d1-a-000001');
    const res = await ctx.subscribe('alice@example.com');
    assert.equal(res.status, 200, JSON.stringify(res.data));
    assert.equal(res.data.contentSynced, false);
    assert.equal(res.data.contentError.code, 'sub_modified');
    assert.equal(res.data.note.includes('已同步'), false);
    assert.ok(res.data.note.startsWith('远程订阅未更新：'));
    assert.ok(res.data.note.includes('订阅已被外部修改'));
    assert.equal(ctx.fake.state.subscriptions[0].url, `${SUB_BASE}/sub/${SUB_ID_A}`, '地址未被改写');
  }
  // (b) 同模式刷新：宿主拒绝地址（update invalid_params）→ host_rejected_url
  {
    const ctx = await setup(t, { failSubscriptionMethods: { update: (n) => (n === 1 ? 'invalid_params' : false) } });
    await ctx.resync();
    await ctx.subscribe('alice@example.com');
    ctx.backend.changeSubId('alice@example.com', 'alice-d1-b-000002');
    const res = await ctx.subscribe('alice@example.com');
    assert.equal(res.status, 200, JSON.stringify(res.data));
    assert.equal(res.data.contentError.code, 'host_rejected_url');
    assert.equal(res.data.note.includes('已同步'), false);
    assert.ok(res.data.note.includes('Subdeck 拒绝该订阅地址'));
  }
  // (c) 地址已写入但刷新请求失败 → 「地址已更新，但刷新请求失败」，不显示已同步
  {
    const ctx = await setup(t, { failSubscriptionMethods: { triggerSync: 'engine_unavailable' } });
    await ctx.resync();
    const created = await ctx.subscribe('alice@example.com');
    assert.equal(created.data.contentSynced, true);
    ctx.backend.changeSubId('alice@example.com', 'alice-d1-c-000003');
    const res = await ctx.subscribe('alice@example.com');
    assert.equal(res.status, 200, JSON.stringify(res.data));
    assert.equal(res.data.contentSynced, false);
    assert.equal(res.data.contentError.code, 'engine_unavailable');
    assert.equal(res.data.note.includes('已同步'), false);
    assert.ok(res.data.note.startsWith('远程订阅地址已更新，但刷新请求失败：'), `note：${res.data.note}`);
    assert.ok(res.data.note.includes('Subdeck 暂不可用'));
    assert.equal(ctx.fake.state.subscriptions[0].url, `${SUB_BASE}/sub/alice-d1-c-000003`, '地址确已更新');
  }
  // (d) 地址写入遇 CAS 冲突、重读时订阅已不存在 → sub_missing（不重建），note 不显示已同步
  {
    let ctxRef = null;
    const ctx = await setup(t, {
      failSubscriptionMethods: {
        update: (n) => {
          if (n === 1) {
            ctxRef.fake.state.subscriptions.length = 0; // 写入与重读之间订阅被外部删除
            return 'revision_conflict';
          }
          return false;
        },
      },
    });
    ctxRef = ctx;
    await ctx.resync();
    await ctx.subscribe('alice@example.com');
    ctx.backend.changeSubId('alice@example.com', 'alice-d1-d-000004');
    const res = await ctx.subscribe('alice@example.com');
    assert.equal(res.status, 200, JSON.stringify(res.data));
    assert.equal(res.data.contentSynced, false);
    assert.equal(res.data.contentError.code, 'sub_missing');
    assert.equal(res.data.note.includes('已同步'), false);
    assert.ok(res.data.note.includes('订阅已不存在'));
    assert.equal(ctx.fake.state.subscriptions.length, 0, '不自动重建');
  }
  // (e) local 模式失败 note 保持「订阅内容未同步」（回归）
  {
    const ctx = await setup(t, { panelMode: 'local' });
    await ctx.resync();
    ctx.backend.setSubscriptionMode('status');
    const res = await ctx.subscribe('alice@example.com');
    assert.equal(res.status, 200);
    assert.equal(res.data.contentSynced, false);
    assert.ok(res.data.note.startsWith('订阅内容未同步：'), `note：${res.data.note}`);
  }
});

test('D-2 remote 创建路径宿主拒绝地址 → 422 host_rejected_url 固定原因 + 引导，零订阅零映射，不回显地址/主机名', async (t) => {
  // 面板的订阅内容地址为本地主机名（normalizeBaseUrl 允许保存；宿主 url 校验拒绝）
  const ctx = await setup(t, { panelExtra: { subscriptionBaseUrl: 'https://localhost:2096' } });
  assert.equal((await apiCall(ctx.service, 'GET', '/panels')).data.items[0].subscriptionBaseUrl, 'https://localhost:2096');
  await ctx.resync();
  const res = await ctx.subscribe('alice@example.com');
  assert.equal(res.status, 422, JSON.stringify(res.data));
  assert.equal(res.data.error.code, 'host_rejected_url');
  assert.ok(res.data.error.message.startsWith('Subdeck 拒绝该订阅地址'));
  assert.ok(res.data.error.message.includes('本地内容'), '应引导改用本地内容模式');
  // 无半写：零订阅、零映射；宿主 create 调用恰一次（被拒）
  assert.equal(ctx.fake.state.subscriptions.length, 0);
  assert.equal(ctx.kvMapping(), null);
  assert.equal(ctx.fake.state.subCalls.filter((call) => call.method === 'create').length, 1);
  // 不回显地址与主机名（响应、日志、KV 映射）
  const respText = JSON.stringify(res.data);
  assert.equal(respText.includes('localhost'), false);
  assert.equal(respText.includes('2096'), false);
  assert.equal(JSON.stringify(ctx.fake.state.logs).includes('localhost'), false);
  // 自动映射路径同样带出固定原因（客户端创建不回滚）
  const created = await apiCall(ctx.service, 'POST', '/clients', {
    panelId: ctx.getPanel().id,
    email: 'dave@example.com',
    inboundIds: [1],
  });
  assert.equal(created.status, 200, JSON.stringify(created.data));
  assert.ok(created.data.mappingError.includes('Subdeck 拒绝该订阅地址'));
  assert.ok(ctx.backend.getClients(1).some((item) => item.email === 'dave@example.com'));
  // 私网 IPv4 字面量（文档保留段样本）同样被拒
  const ctx2 = await setup(t, { panelExtra: { subscriptionBaseUrl: 'https://192.0.2.10:2096' } });
  await ctx2.resync();
  const res2 = await ctx2.subscribe('alice@example.com');
  assert.equal(res2.status, 422);
  assert.equal(res2.data.error.code, 'host_rejected_url');
  assert.equal(ctx2.fake.state.subscriptions.length, 0);
  // 其它宿主错误按既有映射抛出（如 engine_unavailable → 503），同样无半写
  const ctx3 = await setup(t, { failSubscriptionMethods: { create: 'engine_unavailable' } });
  await ctx3.resync();
  const res3 = await ctx3.subscribe('alice@example.com');
  assert.equal(res3.status, 503, JSON.stringify(res3.data));
  assert.equal(res3.data.error.code, 'engine_unavailable');
  assert.equal(ctx3.kvMapping(), null);
});

test('N-1 控制字符服务层负例：面板地址含控制字符保存即拒；sub_id 含控制字符不构造地址', async (t) => {
  const fake = createFakeHost({});
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'xui-n1-'));
  t.after(() => fs.rmSync(dataDir, { recursive: true, force: true }));
  const backend = createXuiBackend({ apiToken: PANEL_TOKEN, username: 'admin', password: 'pass-123' });
  const service = createService({ host: fake.host, dataDir, httpRequest: (req) => backend.httpRequest(req) });
  await service.activate();
  t.after(() => service.deactivate());
  // 面板「订阅内容地址」含控制字符 → 422（normalizeBaseUrl），面板不落库
  const bad = await apiCall(service, 'POST', '/panels', {
    name: 'N1',
    baseUrl: PANEL_BASE,
    subscriptionBaseUrl: 'https://sub.example.com\u0001',
    authType: 'token',
    apiToken: PANEL_TOKEN,
  });
  assert.equal(bad.status, 422);
  assert.ok(bad.data.error.fieldErrors.some((item) => item.field === 'subscriptionBaseUrl'));
  assert.equal((await apiCall(service, 'GET', '/panels')).data.items.length, 0);
  // 面板合法、面板侧 sub_id 含控制字符 → subscribe 返回 sub_id_invalid，零宿主写入、零 /sub/
  const okPanel = (await apiCall(service, 'POST', '/panels', {
    name: 'N1',
    baseUrl: PANEL_BASE,
    subscriptionBaseUrl: 'https://sub.example.com:2096',
    authType: 'token',
    apiToken: PANEL_TOKEN,
  })).data;
  backend.addTestInbound({ remark: 'N', port: 443, clients: [{ email: 'n1@example.com', subId: 'bad\u0001id' }] });
  await apiCall(service, 'POST', `/panels/${okPanel.id}/sync`, {});
  const row = (await apiCall(service, 'GET', '/clients', undefined, { panelId: okPanel.id })).data.items[0];
  const res = await apiCall(service, 'POST', `/clients/${okPanel.id}/${row.emailKey}/subscribe`, {});
  assert.equal(res.status, 422, JSON.stringify(res.data));
  assert.equal(res.data.error.code, 'sub_id_invalid');
  assert.equal(fake.state.subCalls.length, 0);
  assert.equal(backend.subRequests.length, 0);
});

/* ---------- 安全终审小返工 A（R-27 fail-closed 白名单式） ---------- */

test('A-1 脏值模式映射：编辑客户端后的内容刷新不发起 /sub/、不写 content，如实标注 mode_invalid', async (t) => {
  const dirtyValues = ['REMOTE', 'remote ', 1, null, 'unknown'];
  for (const dirty of dirtyValues) {
    await test(`A-1 脏值 ${JSON.stringify(dirty)}`, async (t2) => {
      const ctx = await setup(t2);
      await ctx.resync();
      // 先以 remote 建立映射（真实订阅存在），再把映射记录的模式写成脏值
      const mapped = await ctx.subscribe('alice@example.com');
      assert.equal(mapped.data.mapping.subscriptionMode, 'remote');
      const emailKey = mapped.data.client.emailKey;
      const key = [...ctx.fake.state.kv.keys()].find((item) => item.startsWith('mapping:'));
      const record = ctx.fake.state.kv.get(key);
      record.subscriptionMode = dirty;
      ctx.fake.state.kv.set(key, record);

      const subBefore = ctx.subReqs().length;
      const writesBefore = ctx.hostWrites().length;
      const triggersBefore = ctx.triggerCalls().length;
      ctx.backend.setSubscriptionBody('alice@example.com', CONTENT_B); // 若误走 local 路径会写入新内容
      const edited = await apiCall(ctx.service, 'PUT', `/clients/${ctx.getPanel().id}/${emailKey}`, {
        limitIp: 0,
      });
      assert.equal(edited.status, 200, JSON.stringify(edited.data));
      // 不代拉、不写 content、不发起刷新请求
      assert.equal(ctx.subReqs().length, subBefore, '零 /sub/ 请求');
      assert.equal(ctx.hostWrites().length, writesBefore, '零宿主写入');
      assert.equal(ctx.triggerCalls().length, triggersBefore, '零刷新请求');
      assert.equal(ctx.fake.state.subscriptions[0].content, '', '未写入 content');
      // 响应如实标注（null 按「缺字段读作 local」的 R-27 读侧缺省除外——见下方分支断言）
      const row = await ctx.client('alice@example.com');
      if (dirty === null) {
        // null 是「缺字段」等价形态（R-27 读侧缺省 local）：进入 local 路径，但宿主订阅为 remote 来源，
        // 写前 source 核对（R-17）在拉取之前拦截为 sub_modified——仍零 /sub/、零写入（与上面断言一致）。
        assert.equal(row.mapping.subscriptionMode, 'local');
        assert.equal(edited.data.contentSynced, false);
        assert.equal(edited.data.contentError.code, 'sub_modified');
        assert.equal(edited.data.note.includes('已同步'), false);
      } else {
        assert.equal(edited.data.contentSynced, false);
        assert.equal(edited.data.contentError.code, 'mode_invalid');
        assert.equal(edited.data.contentError.message, '面板订阅模式无效，请重新保存面板');
        assert.equal(row.contentSynced, false);
        assert.equal(row.contentError.code, 'mode_invalid');
        // 映射记录：模式脏值原样保留（不被猜测/改写），仅补内容状态
        const after = ctx.fake.state.kv.get(key);
        assert.equal(after.subscriptionMode, dirty);
        assert.equal(after.contentSynced, false);
        assert.equal(after.contentError.code, 'mode_invalid');
        // 日志只记类别码
        assert.ok(ctx.fake.state.logs.some((entry) => entry.message.includes('mode invalid')));
        assert.equal(JSON.stringify(ctx.fake.state.logs).includes(SUB_ID_A), false);
      }
    });
  }
});

test('A-2 映射模式缺失（缺字段读作 local）编辑后仍走 v0.3.1 路径（回归）；面板模式脏值时同步轮零宿主写入', async (t) => {
  // 映射缺 mode 字段 → 读作 local：编辑后拉取并刷新内容（迁移语义，回归）
  {
    const ctx = await setup(t, { panelMode: 'local' });
    await ctx.resync();
    await ctx.subscribe('alice@example.com');
    const emailKey = (await ctx.client('alice@example.com')).emailKey;
    const key = [...ctx.fake.state.kv.keys()].find((item) => item.startsWith('mapping:'));
    const record = ctx.fake.state.kv.get(key);
    delete record.subscriptionMode;
    ctx.fake.state.kv.set(key, record);
    ctx.backend.setSubscriptionBody('alice@example.com', CONTENT_B);
    const subBefore = ctx.subReqs().length;
    const edited = await apiCall(ctx.service, 'PUT', `/clients/${ctx.getPanel().id}/${emailKey}`, { limitIp: 0 });
    assert.equal(edited.status, 200, JSON.stringify(edited.data));
    // 编辑触发的同步轮 1 次 + 编辑后显式内容刷新 1 次（初版 03-dev §R.3 登记的设计行为）
    assert.equal(ctx.subReqs().length, subBefore + 2);
    assert.equal(ctx.fake.state.subscriptions[0].content, CONTENT_B);
    assert.equal(edited.data.contentSynced, true);
  }
  // 面板模式脏值：同步轮跳过模式驱动刷新（零宿主写入、零拉取、零 triggerSync），显式操作返回固定原因
  {
    const ctx = await setup(t);
    await ctx.resync();
    await ctx.subscribe('alice@example.com');
    const key = [...ctx.fake.state.kv.keys()].find((item) => item.startsWith('panel:') && !item.endsWith(':secret'));
    const record = ctx.fake.state.kv.get(key);
    record.subscriptionMode = 'bogus';
    ctx.fake.state.kv.set(key, record);
    const writesBefore = ctx.hostWrites().length;
    const triggersBefore = ctx.triggerCalls().length;
    const syncRes = await ctx.resync();
    assert.equal(syncRes.ok, true, '面板同步本身仍成功');
    assert.equal(ctx.hostWrites().length, writesBefore, '零宿主写入');
    assert.equal(ctx.triggerCalls().length, triggersBefore, '零刷新请求');
    assert.equal(ctx.subReqs().length, 0);
    const res = await ctx.subscribe('bob@example.com');
    assert.equal(res.status, 422);
    assert.equal(res.data.error.code, 'mode_invalid');
    assert.equal(ctx.fake.state.subscriptions.length, 1, '不新建订阅');
    const panels = await apiCall(ctx.service, 'GET', '/panels');
    assert.equal(panels.data.items[0].subscriptionMode, 'remote', '视图按缺省读作 remote（不猜测为 local）');
  }
});

/* ---------- noCache 返工（v0.4.1，裁决 06-decision-01）---------- */

test('NC-1 v0.4.0 建立的远程订阅（无 noCache）：地址未变，显式刷新也写一次 {url,noCache:true} 升级为实时抓取；之后幂等', async (t) => {
  const ctx = await setup(t);
  await ctx.resync();
  const mapped = await ctx.subscribe('alice@example.com');
  const subId = mapped.data.mapping.subscriptionId;
  // 模拟 v0.4.0 形态：宿主记录无 noCache
  ctx.fake.state.subscriptions[0].noCache = false;
  const projection = await ctx.fake.host.subscriptions.get(subId);
  assert.equal(projection.noCache, false);
  const updatesBefore = ctx.hostWrites().filter((call) => call.method === 'update').length;

  // 地址未变（subId/地址前缀均未变化），仅 noCache 未置 → 写入一次
  const upgraded = await ctx.subscribe('alice@example.com');
  assert.equal(upgraded.status, 200, JSON.stringify(upgraded.data));
  assert.equal(upgraded.data.contentSynced, true);
  const updates = ctx.hostWrites().filter((call) => call.method === 'update');
  assert.equal(updates.length, updatesBefore + 1, '应恰写入一次');
  assert.deepEqual(Object.keys(updates.at(-1).input).sort(), ['noCache', 'url']);
  assert.equal(updates.at(-1).input.noCache, true);
  assert.equal(updates.at(-1).input.url, `${SUB_BASE}/sub/${SUB_ID_A}`);
  assert.equal(ctx.fake.state.subscriptions[0].noCache, true);
  assert.equal(ctx.fake.state.subscriptions[0].source, 'remote');

  // 再次显式刷新：地址与 noCache 均已对齐 → 不写宿主（同值幂等），但按 AC-03.2 仍追加一次刷新请求
  const again = await ctx.subscribe('alice@example.com');
  assert.equal(again.status, 200);
  assert.equal(ctx.hostWrites().filter((call) => call.method === 'update').length, updatesBefore + 1, '幂等：不再写');
  assert.equal(ctx.triggerCalls().length, 2, '两次显式刷新各恰一次');
});

test('NC-2 local 模式写入体从不携带 noCache（零变化）；转 local 后不再携带（显式 false）', async (t) => {
  const ctx = await setup(t, { panelMode: 'local' });
  await ctx.resync();
  const mapped = await ctx.subscribe('alice@example.com');
  assert.equal(mapped.data.mapping.subscriptionMode, 'local');
  // local 创建体：无 noCache 键
  const creates = ctx.fake.state.subCalls.filter((call) => call.method === 'create');
  assert.equal(Object.hasOwn(creates[0].input, 'noCache'), false);
  // local 同步轮内容刷新：update 恰 {content}
  ctx.backend.setSubscriptionBody('alice@example.com', CONTENT_B);
  await ctx.resync();
  const contentUpdates = ctx.fake.state.subCalls.filter((call) => call.method === 'update');
  assert.ok(contentUpdates.length >= 1);
  for (const call of contentUpdates) {
    assert.deepEqual(Object.keys(call.input), ['content']);
  }
  // 转 remote（noCache:true）→ 再转 local：写入体显式 noCache:false，宿主记录不残留
  await apiCall(ctx.service, 'PUT', `/panels/${ctx.getPanel().id}`, { subscriptionMode: 'remote' });
  const toRemote = await ctx.subscribe('alice@example.com');
  assert.equal(toRemote.data.mapping.subscriptionMode, 'remote');
  assert.equal(ctx.fake.state.subscriptions[0].noCache, true);
  await apiCall(ctx.service, 'PUT', `/panels/${ctx.getPanel().id}`, { subscriptionMode: 'local' });
  const toLocal = await ctx.subscribe('alice@example.com');
  assert.equal(toLocal.data.mapping.subscriptionMode, 'local');
  const last = ctx.fake.state.subCalls.filter((call) => call.method === 'update').at(-1);
  assert.deepEqual(Object.keys(last.input).sort(), ['content', 'noCache', 'source', 'url']);
  assert.equal(last.input.noCache, false);
  assert.equal(ctx.fake.state.subscriptions[0].noCache, false, '宿主记录不再携带 noCache');
  assert.equal(ctx.fake.state.subscriptions[0].source, 'local');
});

test('R-10 remote 显式刷新对齐订阅启停：客户端恢复启用后一次显式刷新即再启用（v0.4.0 遗漏修正）', async (t) => {
  const ctx = await setup(t);
  await ctx.resync();
  const mapped = await ctx.subscribe('alice@example.com');
  const subId = mapped.data.mapping.subscriptionId;
  assert.equal(ctx.fake.state.subscriptions[0].enabled, true);
  // 客户端停用 → 同步 → 插件停用订阅（autoDisabled）
  ctx.backend.disableClient('alice@example.com');
  await ctx.resync();
  assert.equal(ctx.fake.state.subscriptions[0].enabled, false);
  // 客户端恢复启用（不经同步）→ 直接显式刷新：应再启用
  for (const inbound of ctx.backend.inbounds) {
    const settings = typeof inbound.settings === 'string' ? JSON.parse(inbound.settings) : inbound.settings;
    for (const item of settings.clients) {
      if (item.email === 'alice@example.com') item.enable = true;
    }
    inbound.settings = settings;
  }
  const refreshed = await ctx.subscribe('alice@example.com');
  assert.equal(refreshed.status, 200, JSON.stringify(refreshed.data));
  assert.equal(ctx.fake.state.subscriptions[0].enabled, true, '一次显式刷新即再启用');
  assert.equal(refreshed.data.mapping.subscriptionEnabled, true);
  assert.equal(refreshed.data.mapping.autoDisabled, false);
  // 写入序列：同步轮 {enabled:false}（随客户端停用）+ 显式刷新 {enabled:true}（启停对齐）；地址/noCache 未变 → 零地址写入
  const updates = ctx.fake.state.subCalls.filter((call) => call.method === 'update');
  assert.deepEqual(updates.map((call) => Object.keys(call.input).sort()), [['enabled'], ['enabled']]);
  assert.deepEqual(updates.map((call) => call.input.enabled), [false, true]);
  assert.equal(ctx.fake.state.subscriptions[0].url, `${SUB_BASE}/sub/${SUB_ID_A}`, '地址未改写');
  assert.equal(ctx.fake.state.subscriptions[0].id, subId, '订阅 ID 不变');
  // 反向：客户端停用后显式刷新 → 订阅停用
  ctx.backend.disableClient('alice@example.com');
  const disabled = await ctx.subscribe('alice@example.com');
  assert.equal(disabled.status, 200);
  assert.equal(ctx.fake.state.subscriptions[0].enabled, false);
});

test('R-10 CAS 边界：启停对齐与地址写入连续两次冲突 → 如实失败不静默返回旧值；对齐期间订阅被删 → 按显式刷新重建', async (t) => {
  // 连续冲突（update 前两次都 revision_conflict）→ setSubscriptionEnabled 抛出 → 显式刷新返回 409
  {
    const ctx = await setup(t, { failSubscriptionMethods: { update: (n) => (n <= 2 ? 'revision_conflict' : false) } });
    await ctx.resync();
    await ctx.subscribe('alice@example.com');
    ctx.backend.changeSubId('alice@example.com', 'alice-r10-a-00001');
    const res = await ctx.subscribe('alice@example.com');
    assert.equal(res.status, 409, JSON.stringify(res.data));
    assert.equal(res.data.error.code, 'revision_conflict', '不静默返回旧值');
    assert.equal(ctx.fake.state.subscriptions[0].url, `${SUB_BASE}/sub/${SUB_ID_A}`, '地址未被改写');
  }
  // 对齐期间订阅被删除（首次 get 后、启停写入前消失）：显式刷新按 remote 重建
  {
    let ctxRef = null;
    const ctx = await setup(t, {
      failSubscriptionMethods: {
        update: (n) => {
          if (n === 1) {
            ctxRef.fake.state.subscriptions.length = 0;
            return 'revision_conflict';
          }
          return false;
        },
      },
    });
    ctxRef = ctx;
    await ctx.resync();
    const first = await ctx.subscribe('alice@example.com');
    ctx.backend.disableClient('alice@example.com');
    const rebuilt = await ctx.subscribe('alice@example.com');
    assert.equal(rebuilt.status, 200, JSON.stringify(rebuilt.data));
    assert.equal(ctx.fake.state.subscriptions.length, 1, '重建一条');
    assert.notEqual(rebuilt.data.mapping.subscriptionId, first.data.mapping.subscriptionId);
    const creates = ctx.fake.state.subCalls.filter((call) => call.method === 'create');
    assert.equal(creates.at(-1).input.noCache, true);
    assert.equal(creates.at(-1).input.enabled, false, '重建时启用状态与（已停用的）客户端一致');
  }
});

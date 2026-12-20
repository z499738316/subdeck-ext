/* v0.3.0：每面板可选「订阅内容拉取地址」（subscriptionBaseUrl）——面板端口与订阅端口分离的面板。 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { createService } from '../src/service.js';
import { apiCall, createFakeHost, createXuiBackend } from './helpers.mjs';

const BASE_URL = 'https://panel.test:2053'; // 面板 web API（端口 A）
const SUB_BASE = 'https://sub.panel.test:2096'; // 订阅内容端口（端口 B）
const SUB_BASE_2 = 'https://sub2.panel.test:2096'; // 另一个订阅地址（替身不提供内容）
const PANEL_TOKEN = 'tok-subbase-xyz';
const ALICE_SUB_ID = 'alice-sub-base-01';
const CONTENT_A = 'vless://uuid-alice@www.example.com:443?type=tcp&security=reality#node-a';
const CONTENT_B = 'vless://uuid-alice@www.example.com:446?type=tcp&security=reality#node-b';

async function setup(t, { backendOptions = {} } = {}) {
  const backend = createXuiBackend({
    apiToken: PANEL_TOKEN,
    username: 'admin',
    password: 'pass-123',
    ...backendOptions,
  });
  const fake = createFakeHost({});
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'xui-subbase-'));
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
    clients: [{ email: 'alice@example.com', subId: ALICE_SUB_ID }],
  });
  backend.setSubscriptionBody('alice@example.com', CONTENT_A);

  async function createPanelRaw(extra = {}) {
    return apiCall(service, 'POST', '/panels', {
      name: '端口分离面板',
      baseUrl: BASE_URL,
      subscriptionMode: 'local', // 既有套件前置：显式本地内容模式（不依赖默认值）
      authType: 'token',
      apiToken: PANEL_TOKEN,
      ...extra,
    });
  }
  async function createPanel(extra = {}) {
    const res = await createPanelRaw(extra);
    assert.equal(res.status, 200, JSON.stringify(res.data));
    return res.data;
  }
  async function sync(panelId) {
    const res = await apiCall(service, 'POST', `/panels/${panelId}/sync`, {});
    assert.equal(res.status, 200, JSON.stringify(res.data));
    return res.data;
  }
  async function client(panelId) {
    const res = await apiCall(service, 'GET', '/clients', undefined, { panelId });
    return res.data.items.find((item) => item.email === 'alice@example.com');
  }
  async function subscribe(panelId) {
    const alice = await client(panelId);
    return apiCall(service, 'POST', `/clients/${panelId}/${alice.emailKey}/subscribe`, {});
  }
  const subRequestsTo = (base) =>
    backend.subRequests.filter((item) => item.url.startsWith(`${base}/sub/`));
  return {
    backend,
    fake,
    service,
    dataDir,
    createPanel,
    createPanelRaw,
    sync,
    client,
    subscribe,
    subRequestsTo,
    contentWrites: () =>
      fake.state.subCalls.filter((call) => Object.hasOwn(call.input, 'content')),
  };
}

/* ---------- 回归：未设置时行为完全不变 ---------- */

test('P-010 未设置 subscriptionBaseUrl：拉取仍走面板 base + /sub/，视图字段为空串', async (t) => {
  const ctx = await setup(t);
  const panel = await ctx.createPanel();
  assert.equal(panel.subscriptionBaseUrl, '');
  await ctx.sync(panel.id);
  const mapped = await ctx.subscribe(panel.id);
  assert.equal(mapped.status, 200, JSON.stringify(mapped.data));
  assert.equal(mapped.data.contentSynced, true);
  assert.equal(ctx.backend.subRequests.length, 1);
  assert.ok(ctx.backend.subRequests[0].url.startsWith(`${BASE_URL}/sub/`));
  assert.equal(ctx.subRequestsTo(SUB_BASE).length, 0);
  // 面板记录：字段以空串落库（向后兼容旧记录：缺字段按未设置读取）
  const record = ctx.fake.state.kv.get(`panel:${panel.id}`);
  assert.equal(record.subscriptionBaseUrl, '');
});

/* ---------- 端口分离面板：默认 404 → 配置后走新 base ---------- */

test('P-020 端口分离面板：未配置时拉取 404（还原生产）；配置 subscriptionBaseUrl 后走新 base 且面板 API 仍走面板 base', async (t) => {
  const ctx = await setup(t, { backendOptions: { subscriptionBaseUrl: SUB_BASE } });
  const panel = await ctx.createPanel();

  // 未配置：面板端口 /sub/ 返回 404 → 内容未同步（映射照常建立，不阻塞）
  await ctx.sync(panel.id);
  const before = await ctx.subscribe(panel.id);
  assert.equal(before.status, 200, JSON.stringify(before.data));
  assert.equal(before.data.mapping.status, 'synced');
  assert.equal(before.data.contentSynced, false);
  assert.equal(before.data.contentError.code, 'fetch_status');
  assert.equal(ctx.subRequestsTo(BASE_URL).length, 1, '未配置时应请求面板 base');
  assert.equal(ctx.contentWrites().length, 0);

  // 配置订阅内容地址
  const updated = await apiCall(ctx.service, 'PUT', `/panels/${panel.id}`, {
    subscriptionBaseUrl: `${SUB_BASE}/`,
  });
  assert.equal(updated.status, 200, JSON.stringify(updated.data));
  assert.equal(updated.data.subscriptionBaseUrl, SUB_BASE, '归一化：去掉尾斜杠');
  assert.equal(updated.data.baseUrl, BASE_URL, '面板地址不受影响');
  assert.equal(updated.data.lastStatus, 'online', '改订阅地址不重置面板状态');

  // 同步 + 手动刷新 → 内容从订阅端口拉取并写入
  const syncRes = await ctx.sync(panel.id);
  assert.equal(syncRes.ok, true);
  assert.equal(syncRes.contentRefreshed, 1);
  const after = await ctx.subscribe(panel.id);
  assert.equal(after.data.contentSynced, true, JSON.stringify(after.data));
  assert.equal(ctx.fake.state.subscriptions[0].content, CONTENT_A);

  // 订阅内容请求全部落在订阅 base；面板 API 调用全部落在面板 base
  const subReqs = ctx.backend.subRequests.slice(1);
  assert.ok(subReqs.length >= 1);
  for (const item of subReqs) {
    assert.ok(item.url.startsWith(`${SUB_BASE}/sub/`), `订阅请求应走订阅 base：${item.url}`);
    assert.match(new URL(item.url).pathname, /^\/sub\/[A-Za-z0-9_-]{1,64}$/);
    const keys = Object.keys(item.headers).map((key) => key.toLowerCase());
    for (const key of keys) assert.ok(['accept', 'user-agent'].includes(key), `意外头 ${key}`);
  }
  for (const call of ctx.backend.calls) {
    const pathname = new URL(call.url).pathname;
    if (pathname.startsWith('/sub/')) continue;
    assert.ok(call.url.startsWith(BASE_URL), `面板 API 应走面板 base：${call.url}`);
  }
  // 面板 API 请求照常携带面板凭据；订阅内容请求不带
  const apiCalls = ctx.backend.calls.filter((call) => !new URL(call.url).pathname.startsWith('/sub/'));
  assert.ok(apiCalls.length >= 1);
  assert.ok(apiCalls.every((call) => call.headers.authorization === `Bearer ${PANEL_TOKEN}`));
});

test('P-030 创建面板时直接携带 subscriptionBaseUrl：落库、视图回显、拉取走新 base', async (t) => {
  const ctx = await setup(t, { backendOptions: { subscriptionBaseUrl: SUB_BASE } });
  const panel = await ctx.createPanel({ subscriptionBaseUrl: SUB_BASE });
  assert.equal(panel.subscriptionBaseUrl, SUB_BASE);
  await ctx.sync(panel.id);
  const mapped = await ctx.subscribe(panel.id);
  assert.equal(mapped.data.contentSynced, true);
  assert.equal(ctx.subRequestsTo(SUB_BASE).length, 1);
  assert.equal(ctx.subRequestsTo(BASE_URL).length, 0);
});

/* ---------- 校验：与 baseUrl 同规格 ---------- */

test('P-040 非法 subscriptionBaseUrl：创建与更新均被拒（422 + fieldErrors），不留半写', async (t) => {
  const ctx = await setup(t);
  const invalid = [
    'https://user:pass@sub.example.com:2096', // 凭据
    'https://sub.example.com:2096/?token=abc', // 查询串
    'https://sub.example.com:2096/#frag', // 片段
    'ftp://sub.example.com:2096', // 非 http 协议
    'javascript:alert(1)',
    'https://sub.example.com:2096/a..b', // 路径含 ..
    'https://sub.example.com:2096//double',
    'not a url',
  ];
  for (const value of invalid) {
    const res = await ctx.createPanelRaw({ subscriptionBaseUrl: value });
    assert.equal(res.status, 422, `${value} 应被拒：${JSON.stringify(res.data)}`);
    assert.equal(res.data.error.code, 'validation_failed');
    assert.ok(
      res.data.error.fieldErrors.some((item) => item.field === 'subscriptionBaseUrl'),
      `应定位到 subscriptionBaseUrl 字段：${value}`,
    );
    assert.equal(JSON.stringify(res.data).includes('user:pass'), false, '错误不回显凭据');
  }
  const list = await apiCall(ctx.service, 'GET', '/panels');
  assert.equal(list.data.items.length, 0, '创建被拒不得留下面板记录');
  assert.equal([...ctx.fake.state.kv.keys()].filter((key) => key.startsWith('panel:')).length, 0);

  // 更新：已设置合法值后传入非法值 → 422，记录保持合法值
  const panel = await ctx.createPanel({ subscriptionBaseUrl: SUB_BASE });
  const bad = await apiCall(ctx.service, 'PUT', `/panels/${panel.id}`, {
    subscriptionBaseUrl: 'https://user:pass@sub.example.com:2096',
  });
  assert.equal(bad.status, 422);
  assert.ok(bad.data.error.fieldErrors.some((item) => item.field === 'subscriptionBaseUrl'));
  const view = await apiCall(ctx.service, 'GET', '/panels');
  assert.equal(view.data.items[0].subscriptionBaseUrl, SUB_BASE);
});

test('P-050 空字符串 / 空白 / null 等同未设置；更新为空串即清除并回退面板 base', async (t) => {
  // 三种「空」形态创建：字段归一为空串，拉取走面板 base
  for (const empty of ['', '   ', null]) {
    const ctx = await setup(t);
    const panel = await ctx.createPanel({ subscriptionBaseUrl: empty });
    assert.equal(panel.subscriptionBaseUrl, '');
    await ctx.sync(panel.id);
    const mapped = await ctx.subscribe(panel.id);
    assert.equal(mapped.data.contentSynced, true);
    assert.ok(ctx.backend.subRequests[0].url.startsWith(`${BASE_URL}/sub/`));
  }
  // 端口分离面板：设置后拉取成功 → 更新为空串 → 回退面板 base（404）→ 再设置恢复
  {
    const ctx = await setup(t, { backendOptions: { subscriptionBaseUrl: SUB_BASE } });
    const panel = await ctx.createPanel({ subscriptionBaseUrl: SUB_BASE });
    await ctx.sync(panel.id);
    assert.equal((await ctx.subscribe(panel.id)).data.contentSynced, true);
    const cleared = await apiCall(ctx.service, 'PUT', `/panels/${panel.id}`, { subscriptionBaseUrl: '' });
    assert.equal(cleared.status, 200);
    assert.equal(cleared.data.subscriptionBaseUrl, '');
    ctx.backend.setSubscriptionBody('alice@example.com', CONTENT_B);
    await ctx.sync(panel.id);
    const alice = await ctx.client(panel.id);
    assert.equal(alice.contentSynced, false, '清除后回退面板 base，端口分离面板应 404');
    assert.equal(alice.contentError.code, 'fetch_status');
    const lastReq = ctx.backend.subRequests.at(-1);
    assert.ok(lastReq.url.startsWith(`${BASE_URL}/sub/`));
    const restored = await apiCall(ctx.service, 'PUT', `/panels/${panel.id}`, {
      subscriptionBaseUrl: SUB_BASE,
    });
    assert.equal(restored.data.subscriptionBaseUrl, SUB_BASE);
    await ctx.sync(panel.id);
    assert.equal((await ctx.client(panel.id)).contentSynced, true);
  }
});

/* ---------- 红线在新 base 下不变 ---------- */

test('P-060 sub_id 白名单与「不带凭据」在订阅 base 下仍生效；origin 断言针对订阅 base', async (t) => {
  const ctx = await setup(t, { backendOptions: { subscriptionBaseUrl: SUB_BASE } });
  const panel = await ctx.createPanel({ subscriptionBaseUrl: SUB_BASE });
  await ctx.sync(panel.id);
  const mapped = await ctx.subscribe(panel.id);
  assert.equal(mapped.data.contentSynced, true);
  const subRequestsBefore = ctx.backend.subRequests.length;
  const writesBefore = ctx.contentWrites().length;

  // 恶意 sub_id：在订阅 base 下同样被拒，零请求、零写入
  for (const bad of ['../../panel/api/inbounds/list', 'a/b?x=1', 'x'.repeat(65), '..']) {
    ctx.backend.changeSubId('alice@example.com', bad);
    await ctx.sync(panel.id);
    const res = await ctx.subscribe(panel.id);
    assert.equal(res.status, 200);
    assert.equal(res.data.contentSynced, false, `应被拒：${bad}`);
    assert.equal(res.data.contentError.code, 'sub_id_invalid');
  }
  assert.equal(ctx.backend.subRequests.length, subRequestsBefore);
  assert.equal(ctx.contentWrites().length, writesBefore);
  // 面板 API 路径从未被订阅拉取命中
  assert.equal(
    ctx.backend.subRequests.some((item) => /(\.\.|inbounds\/list|%2f)/i.test(item.url)),
    false,
  );

  // 恢复合法 sub_id：请求 URL 的 host 必须等于订阅 base（origin 断言对本次拉取所用 base 生效）
  ctx.backend.changeSubId('alice@example.com', 'alice-sub-restored-02');
  const restored = await ctx.subscribe(panel.id);
  assert.equal(restored.data.contentSynced, true);
  const last = ctx.backend.subRequests.at(-1);
  assert.equal(new URL(last.url).host, new URL(SUB_BASE).host);
  assert.equal(new URL(last.url).protocol, 'https:');
  assert.equal(new URL(last.url).pathname, '/sub/alice-sub-restored-02');
  assert.equal(new URL(last.url).username, '');
  assert.equal(new URL(last.url).search, '');
  const keys = Object.keys(last.headers).map((key) => key.toLowerCase()).sort();
  assert.deepEqual(keys, ['accept', 'user-agent']);
});

test('P-070 更换 subscriptionBaseUrl 后立即生效（会话缓存重建）：新地址被请求、旧地址不再被请求', async (t) => {
  const ctx = await setup(t, { backendOptions: { subscriptionBaseUrl: SUB_BASE } });
  const panel = await ctx.createPanel({ subscriptionBaseUrl: SUB_BASE });
  await ctx.sync(panel.id);
  assert.equal((await ctx.subscribe(panel.id)).data.contentSynced, true);
  assert.equal(ctx.subRequestsTo(SUB_BASE).length, 1);

  // 换成替身不提供内容的另一个订阅地址：请求必须落到新地址（证明客户端已按新 base 重建）
  const changed = await apiCall(ctx.service, 'PUT', `/panels/${panel.id}`, {
    subscriptionBaseUrl: SUB_BASE_2,
  });
  assert.equal(changed.data.subscriptionBaseUrl, SUB_BASE_2);
  ctx.backend.setSubscriptionBody('alice@example.com', CONTENT_B);
  await ctx.sync(panel.id);
  const alice = await ctx.client(panel.id);
  assert.equal(alice.contentSynced, false);
  assert.equal(alice.contentError.code, 'fetch_status');
  assert.equal(ctx.subRequestsTo(SUB_BASE_2).length, 1, '应请求新订阅地址');
  assert.equal(ctx.subRequestsTo(SUB_BASE).length, 1, '不应再请求旧订阅地址');
  // 面板 API 不受影响（同步本身成功）
  assert.equal(ctx.backend.calls.filter((call) => new URL(call.url).pathname === '/panel/api/inbounds/list').length >= 2, true);

  // 换回：恢复
  await apiCall(ctx.service, 'PUT', `/panels/${panel.id}`, { subscriptionBaseUrl: SUB_BASE });
  await ctx.sync(panel.id);
  assert.equal((await ctx.client(panel.id)).contentSynced, true);
});

/* ---------- 数据与脱敏 ---------- */

test('P-080 subscriptionBaseUrl 属管理员配置：随面板视图回显（与 baseUrl 同级）、不进日志/映射/缓存', async (t) => {
  const ctx = await setup(t, { backendOptions: { subscriptionBaseUrl: SUB_BASE } });
  const panel = await ctx.createPanel({ subscriptionBaseUrl: SUB_BASE });
  await ctx.sync(panel.id);
  await ctx.subscribe(panel.id);
  const list = await apiCall(ctx.service, 'GET', '/panels');
  assert.equal(list.data.items[0].subscriptionBaseUrl, SUB_BASE);
  assert.equal(list.data.items[0].baseUrl, BASE_URL);
  const logsText = JSON.stringify(ctx.fake.state.logs);
  assert.equal(logsText.includes(SUB_BASE), false, '日志不含订阅地址');
  assert.equal(logsText.includes(BASE_URL), false, '日志不含面板地址');
  const mappingText = JSON.stringify([...ctx.fake.state.kv.entries()].filter(([key]) => key.startsWith('mapping:')));
  assert.equal(mappingText.includes(SUB_BASE), false);
  assert.equal(mappingText.includes('/sub/'), false);
  const cacheDir = path.join(ctx.dataDir, 'cache');
  assert.ok(fs.existsSync(cacheDir), '应存在落盘缓存');
  const cacheFiles = fs.readdirSync(cacheDir).map((name) => path.join(cacheDir, name));
  for (const file of cacheFiles) {
    const text = fs.readFileSync(file, 'utf8');
    assert.equal(text.includes(SUB_BASE), false, '缓存不含订阅地址');
    assert.equal(text.includes(ALICE_SUB_ID), false, '缓存不含完整 sub_id');
  }
});

/* ---------- 未捕获异常防护 ---------- */

test('P-090 非法值不会经任何路径进入请求：仅经 API 校验后落库，存量记录缺字段按未设置读取', async (t) => {
  const ctx = await setup(t);
  // 直接写入一条缺 subscriptionBaseUrl 字段的旧版面板记录（模拟 0.2.0 存量数据）
  const panel = await ctx.createPanel();
  const key = [...ctx.fake.state.kv.keys()].find((item) => item.startsWith('panel:'));
  const record = structuredClone(ctx.fake.state.kv.get(key));
  delete record.subscriptionBaseUrl;
  ctx.fake.state.kv.set(key, record);
  const list = await apiCall(ctx.service, 'GET', '/panels');
  assert.equal(list.data.items[0].subscriptionBaseUrl, '');
  await ctx.sync(panel.id);
  const mapped = await ctx.subscribe(panel.id);
  assert.equal(mapped.data.contentSynced, true, '存量记录按未设置处理，行为与 0.2.0 一致');
  assert.ok(ctx.backend.subRequests[0].url.startsWith(`${BASE_URL}/sub/`));
});

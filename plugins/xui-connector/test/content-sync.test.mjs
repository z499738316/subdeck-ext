/* 订阅内容写入：AC-01～AC-05 / AC-08 / AC-09 相关用例（宿主替身忠实于 4.26.0 契约）。 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { createService } from '../src/service.js';
import { sha256Hex } from '../src/crypto.js';
import {
  apiCall,
  assertNoSecretsInValue,
  createFakeHost,
  createXuiBackend,
  hostError,
  PLUGIN_PERMISSIONS,
} from './helpers.mjs';

const BASE_URL = 'https://panel.test:2053';
const ALICE_SUB_ID = 'alice-sub-000001';
const BOB_SUB_ID = 'bob-sub-00000012';
const PANEL_TOKEN = 'tok-content-abc';
const CONTENT_BODY_A = 'vless://uuid-alice@www.example.com:443?type=tcp&security=reality#node-a';
const CONTENT_BODY_B = 'vless://uuid-alice@www.example.com:446?type=tcp&security=reality#node-b';
const MAX_CONTENT_BYTES = 1024 * 1024;
const CREDENTIAL_KEY = 'test-credential-key-sample';

function bodyOfBytes(bytes) {
  // 生成精确 UTF-8 字节数的单行内容（ASCII），形态校验可通过。
  const prefix = 'vless://uuid@www.example.com:443#n';
  assert.ok(bytes > prefix.length + 8);
  return prefix + 'a'.repeat(bytes - prefix.length);
}

async function setupContent(t, {
  config = {},
  permissions = PLUGIN_PERMISSIONS,
  failSubscriptionMethods = null,
  backendOptions = {},
  withBob = false,
} = {}) {
  const backend = createXuiBackend({
    apiToken: PANEL_TOKEN,
    username: 'admin',
    password: 'pass-123',
    ...backendOptions,
  });
  const fake = createFakeHost({ config: { credentialKey: CREDENTIAL_KEY, ...config }, permissions, failSubscriptionMethods });
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'xui-content-'));
  let failMode = null;
  const httpRequest = async (req) => {
    // 故障注入只作用于订阅内容端点（/sub/），面板管理 API 保持可用，贴近 AC-02 的失败面。
    const isSubFetch = String(req.url || '').includes('/sub/');
    if (isSubFetch && failMode === 'network') throw hostError('network_denied', '出站请求失败');
    if (isSubFetch && failMode === 'timeout') throw hostError('network_denied', '请求超时，已中断');
    if (isSubFetch && failMode === 'denied') {
      throw hostError('network_denied', '目标地址指向内网或回环，已阻止');
    }
    if (isSubFetch && failMode === 'rate') throw hostError('rate_limited', '请求过于频繁');
    return backend.httpRequest(req);
  };
  let clock = 1766100000000;
  const service = createService({
    host: fake.host,
    dataDir,
    httpRequest,
    now: () => (clock += 1000),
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
  if (withBob) {
    backend.addTestInbound({
      remark: '节点B',
      port: 8443,
      clients: [{ email: 'bob@example.com', subId: BOB_SUB_ID }],
    });
  }
  backend.setSubscriptionBody('alice@example.com', CONTENT_BODY_A);
  if (withBob) backend.setSubscriptionBody('bob@example.com', 'vless://uuid-bob@www.example.com:8443#node-b');

  async function addAndSync(overrides = {}) {
    const res = await apiCall(service, 'POST', '/panels', {
      name: '日本面板',
      baseUrl: BASE_URL,
      subscriptionMode: 'local', // 既有套件前置：显式本地内容模式（不依赖默认值）
      authType: 'token',
      apiToken: PANEL_TOKEN,
      ...overrides,
    });
    assert.equal(res.status, 200, JSON.stringify(res.data));
    const panel = res.data;
    const synced = await apiCall(service, 'POST', `/panels/${panel.id}/sync`, {});
    assert.equal(synced.status, 200, JSON.stringify(synced.data));
    return panel;
  }

  async function getClient(panelId, email) {
    const res = await apiCall(service, 'GET', '/clients', undefined, { panelId });
    assert.equal(res.status, 200);
    const found = res.data.items.find((item) => item.email === email);
    assert.ok(found, `客户端 ${email} 不在列表中`);
    return found;
  }

  async function subscribe(panelId, email, body = {}) {
    const client = await getClient(panelId, email);
    return apiCall(service, 'POST', `/clients/${panelId}/${client.emailKey}/subscribe`, body);
  }

  /** 递归读取临时数据目录下全部文件内容（用于落盘不包含断言）。 */
  function dataDirText() {
    const parts = [];
    const walk = (dir) => {
      for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
        const full = path.join(dir, entry.name);
        if (entry.isDirectory()) walk(full);
        else parts.push(fs.readFileSync(full, 'utf8'));
      }
    };
    walk(dataDir);
    return parts.join('\n');
  }

  return {
    backend,
    fake,
    service,
    dataDir,
    dataDirText,
    getClient,
    subscribe,
    addAndSync,
    setFailMode(value) {
      failMode = value;
    },
    subWrites: () => fake.state.subCalls.filter((call) => call.method === 'create' || call.method === 'update'),
    contentWrites: () =>
      fake.state.subCalls.filter(
        (call) => call.method === 'create' ? Object.hasOwn(call.input, 'content') : Object.hasOwn(call.input, 'content'),
      ),
  };
}

/* ---------- AC-01 创建映射时订阅内容写入成功 ---------- */

test('U-010 创建映射：内容写入成功，三处 contentSynced=true，创建入参符合白名单', async (t) => {
  const ctx = await setupContent(t);
  const panel = await ctx.addAndSync();
  const mapped = await ctx.subscribe(panel.id, 'alice@example.com');
  assert.equal(mapped.status, 200, JSON.stringify(mapped.data));

  // 操作响应三处一致
  assert.equal(mapped.data.contentSynced, true);
  assert.equal(mapped.data.mapping.contentSynced, true);
  assert.equal(mapped.data.client.contentSynced, true);
  assert.ok(mapped.data.contentSyncedAt);
  assert.ok(mapped.data.note.includes('已同步'));
  assert.equal(mapped.data.contentError, null);

  // 创建入参：键 ⊆ {name,enabled,source,content} 且 source 固定 local，内容非空
  const creates = ctx.fake.state.subCalls.filter((call) => call.method === 'create');
  assert.equal(creates.length, 1);
  const input = creates[0].input;
  for (const key of Object.keys(input)) {
    assert.ok(['name', 'enabled', 'source', 'content'].includes(key), `意外字段 ${key}`);
  }
  assert.equal(input.source, 'local');
  assert.equal(input.enabled, true);
  assert.equal(input.content, CONTENT_BODY_A);

  // 客户端列表同样真实
  const alice = await ctx.getClient(panel.id, 'alice@example.com');
  assert.equal(alice.contentSynced, true);
  assert.equal(alice.mapping.contentSynced, true);
  assert.ok(alice.mapping.contentSyncedAt);
  assert.equal(JSON.stringify(alice).includes(CONTENT_BODY_A), false, '列表响应不得携带内容正文');

  // 宿主侧投影：本地来源，revision 为字符串
  const projection = await ctx.fake.host.subscriptions.get(ctx.fake.state.subscriptions[0].id);
  assert.equal(projection.source, 'local');
  assert.match(projection.revision, /^rev_[A-Za-z0-9_-]{43}$/);
  // 投影严格 15 字段，绝不返回内容正文
  assert.deepEqual(
    Object.keys(projection).sort(),
    [
      'displayName',
      'enabled',
      'host',
      'id',
      'mergeSources',
      'name',
      'noCache',
      'noFlow',
      'processCount',
      'remark',
      'revision',
      'source',
      'tag',
      'updatedAt',
      'urlCount',
    ].sort(),
  );
  assert.equal(Object.hasOwn(projection, 'content'), false);
  assert.equal(Object.hasOwn(projection, 'url'), false);

  // 映射记录新增字段符合 R-07 白名单
  const kvMapping = JSON.stringify([...ctx.fake.state.kv.entries()].filter(([key]) => key.startsWith('mapping:')));
  assert.ok(kvMapping.includes('"contentSynced":true'));
  assert.ok(kvMapping.includes('"contentHash"'));
  assert.equal(kvMapping.includes(CONTENT_BODY_A), false);
  assert.equal(kvMapping.includes(ALICE_SUB_ID), false);
});

test('U-011 再次映射幂等：不新建订阅，复用同一 subscriptionId', async (t) => {
  const ctx = await setupContent(t);
  const panel = await ctx.addAndSync();
  const first = await ctx.subscribe(panel.id, 'alice@example.com');
  const second = await ctx.subscribe(panel.id, 'alice@example.com');
  assert.equal(second.status, 200);
  assert.equal(second.data.mapping.subscriptionId, first.data.mapping.subscriptionId);
  assert.equal(ctx.fake.state.subscriptions.length, 1);
  assert.equal(ctx.fake.state.subCalls.filter((call) => call.method === 'create').length, 1);
});

test('U-024 拉取失败排除后重试 → contentSynced=true（AC-02.5）', async (t) => {
  const ctx = await setupContent(t);
  const panel = await ctx.addAndSync();
  ctx.setFailMode('network');
  const failed = await ctx.subscribe(panel.id, 'alice@example.com');
  assert.equal(failed.status, 200);
  assert.equal(failed.data.contentSynced, false);
  assert.equal(failed.data.contentError.code, 'fetch_failed');
  ctx.setFailMode(null);
  const retried = await ctx.subscribe(panel.id, 'alice@example.com');
  assert.equal(retried.data.contentSynced, true);
  assert.equal(retried.data.contentError, null);
  assert.equal(retried.data.mapping.subscriptionId, failed.data.mapping.subscriptionId);
});

/* ---------- AC-02 四种拉取失败不阻塞映射 ---------- */

test('U-020~U-023 四种拉取失败：映射建立、contentSynced=false 带固定原因、其余不受影响', async (t) => {
  const cases = [
    { label: '连接失败', mode: () => 'network', code: 'fetch_failed' },
    { label: '超时', mode: () => 'timeout', code: 'fetch_timeout' },
    { label: '非 200', backend: 'status', code: 'fetch_status' },
    { label: '空内容', backend: 'empty', code: 'empty_content' },
    { label: '宿主网络策略拒绝', mode: () => 'denied', code: 'network_denied' },
  ];
  for (const item of cases) {
    await test(`U-02x ${item.label}：映射照常建立且原因安全`, async (t2) => {
      const ctx = await setupContent(t2, { withBob: true, backendOptions: {} });
      const panel = await ctx.addAndSync();
      if (item.mode) ctx.setFailMode(item.mode());
      if (item.backend === 'status') ctx.backend.setSubscriptionMode('status');
      if (item.backend === 'empty') ctx.backend.setSubscriptionBody('alice@example.com', '   ');
      const mapped = await ctx.subscribe(panel.id, 'alice@example.com');
      assert.equal(mapped.status, 200, JSON.stringify(mapped.data));
      assert.equal(mapped.data.mapping.status, 'synced');
      assert.equal(mapped.data.mapping.subscriptionId, ctx.fake.state.subscriptions[0].id);
      assert.equal(mapped.data.contentSynced, false);
      assert.equal(mapped.data.contentError.code, item.code);
      assert.ok(mapped.data.contentError.at);
      assert.ok(mapped.data.note.includes('未同步'));

      // 其余客户端与其余映射不受影响（故障排除后 bob 正常写入）
      if (item.mode) ctx.setFailMode(null);
      if (item.backend === 'status') ctx.backend.setSubscriptionMode('ok');
      if (item.backend === 'empty') ctx.backend.setSubscriptionBody('alice@example.com', null);
      const bobMapped = await ctx.subscribe(panel.id, 'bob@example.com');
      assert.equal(bobMapped.status, 200);
      assert.equal(bobMapped.data.contentSynced, true);

      // 面板同步结果仍成功
      const syncRes = await apiCall(ctx.service, 'POST', `/panels/${panel.id}/sync`, {});
      assert.equal(syncRes.status, 200);
      assert.equal(syncRes.data.ok, true);

      // 日志与响应不含敏感值
      const alice = await ctx.getClient(panel.id, 'alice@example.com');
      assertNoSecretsInValue([alice, mapped.data], [ALICE_SUB_ID, `/${ALICE_SUB_ID}`, CONTENT_BODY_A, PANEL_TOKEN]);
      const logsText = JSON.stringify(ctx.fake.state.logs);
      assert.equal(logsText.includes(ALICE_SUB_ID), false);
      assert.equal(logsText.includes(CONTENT_BODY_A), false);
      assert.equal(logsText.includes(BASE_URL), false);
    });
  }
});

/* ---------- AC-03 内容大小上限 ---------- */

test('U-030/U-031/U-032 上限边界：上限−1 写入；上限与上限+1 不写入；多字节按字节计', async (t) => {
  // 上限 − 1：写入成功
  {
    const ctx = await setupContent(t);
    const panel = await ctx.addAndSync();
    const body = bodyOfBytes(MAX_CONTENT_BYTES - 1);
    ctx.backend.setSubscriptionBody('alice@example.com', body);
    const mapped = await ctx.subscribe(panel.id, 'alice@example.com');
    assert.equal(mapped.status, 200);
    assert.equal(mapped.data.contentSynced, true);
    assert.equal(ctx.contentWrites().length, 1);
  }
  // 上限与上限 + 1：不发起内容写入，映射照常建立
  for (const size of [MAX_CONTENT_BYTES, MAX_CONTENT_BYTES + 1]) {
    await test(`U-031 ${size} 字节：不写入并标注超过上限`, async (t2) => {
      const ctx = await setupContent(t2);
      const panel = await ctx.addAndSync();
      ctx.backend.setSubscriptionBody('alice@example.com', bodyOfBytes(size));
      const mapped = await ctx.subscribe(panel.id, 'alice@example.com');
      assert.equal(mapped.status, 200, JSON.stringify(mapped.data));
      assert.equal(mapped.data.mapping.status, 'synced');
      assert.equal(mapped.data.contentSynced, false);
      assert.equal(mapped.data.contentError.code, 'too_large');
      assert.equal(ctx.contentWrites().length, 0);
      // 日志不含内容正文
      const logsText = JSON.stringify(ctx.fake.state.logs);
      assert.equal(logsText.includes('aaaa'), false);
    });
  }
  // 多字节样本：字符数远小于上限、字节数恰好达到上限 → 拒绝
  {
    const ctx = await setupContent(t);
    const panel = await ctx.addAndSync();
    const multibyte = `${'节'.repeat((MAX_CONTENT_BYTES - 1) / 3)}a`; // 349525×3 + 1 = 1048576 字节
    assert.equal(Buffer.byteLength(multibyte, 'utf8'), MAX_CONTENT_BYTES);
    assert.ok(multibyte.length < MAX_CONTENT_BYTES / 3 + 1, '字符数必须远小于上限');
    ctx.backend.setSubscriptionBody('alice@example.com', multibyte);
    const mapped = await ctx.subscribe(panel.id, 'alice@example.com');
    assert.equal(mapped.data.contentSynced, false);
    assert.equal(mapped.data.contentError.code, 'too_large');
    assert.equal(ctx.contentWrites().length, 0);
    // 恰好低于上限（多字节）→ 写入成功
    ctx.backend.setSubscriptionBody('alice@example.com', '节'.repeat((MAX_CONTENT_BYTES - 1) / 3));
    assert.equal(Buffer.byteLength('节'.repeat((MAX_CONTENT_BYTES - 1) / 3), 'utf8'), MAX_CONTENT_BYTES - 1);
    const retried = await ctx.subscribe(panel.id, 'alice@example.com');
    assert.equal(retried.data.contentSynced, true);
    assert.ok(retried.data.mapping.contentSyncedAt);
  }
});

/* ---------- AC-04 已有映射的内容刷新 ---------- */

test('U-040/U-041 手动与单面板/全部/自动同步路径都会刷新内容', async (t) => {
  const ctx = await setupContent(t);
  const panel = await ctx.addAndSync();
  const first = await ctx.subscribe(panel.id, 'alice@example.com');
  assert.equal(first.data.contentSynced, true);

  // 手动「刷新映射」
  ctx.backend.setSubscriptionBody('alice@example.com', CONTENT_BODY_B);
  const manual = await ctx.subscribe(panel.id, 'alice@example.com');
  assert.equal(manual.data.contentSynced, true);
  assert.ok(manual.data.contentSyncedAt > first.data.contentSyncedAt);
  assert.equal(ctx.fake.state.subscriptions[0].content, CONTENT_BODY_B);
  const writesAfterManual = ctx.contentWrites().length;
  assert.ok(writesAfterManual >= 2);

  // 单面板同步
  ctx.backend.setSubscriptionBody('alice@example.com', CONTENT_BODY_A);
  const panelSync = await apiCall(ctx.service, 'POST', `/panels/${panel.id}/sync`, {});
  assert.equal(panelSync.status, 200);
  assert.equal(ctx.fake.state.subscriptions[0].content, CONTENT_BODY_A);
  assert.equal(panelSync.data.contentRefreshed, 1);

  // 全部同步（manual）
  ctx.backend.setSubscriptionBody('alice@example.com', CONTENT_BODY_B);
  const allSync = await apiCall(ctx.service, 'POST', '/sync', {});
  assert.equal(allSync.status, 200);
  assert.equal(allSync.data.results[0].contentNotSynced, 0);
  assert.equal(ctx.fake.state.subscriptions[0].content, CONTENT_BODY_B);

  // 定时同步（reason=auto）
  ctx.backend.setSubscriptionBody('alice@example.com', CONTENT_BODY_A);
  await ctx.service._internals.syncAll({ reason: 'auto' });
  assert.equal(ctx.fake.state.subscriptions[0].content, CONTENT_BODY_A);
  const alice = await ctx.getClient(panel.id, 'alice@example.com');
  assert.equal(alice.contentSynced, true);
});

test('U-043 内容未变化：第二次同步不产生宿主内容写入调用', async (t) => {
  const ctx = await setupContent(t);
  const panel = await ctx.addAndSync();
  await ctx.subscribe(panel.id, 'alice@example.com');
  const writesAfterSubscribe = ctx.contentWrites().length;
  await apiCall(ctx.service, 'POST', `/panels/${panel.id}/sync`, {});
  await apiCall(ctx.service, 'POST', `/panels/${panel.id}/sync`, {});
  assert.equal(ctx.contentWrites().length, writesAfterSubscribe);
  const alice = await ctx.getClient(panel.id, 'alice@example.com');
  assert.equal(alice.contentSynced, true);
  assert.ok(alice.mapping.contentSyncedAt);
});

test('U-042 编辑客户端后返回前完成刷新；刷新失败不使操作整体失败', async (t) => {
  const ctx = await setupContent(t);
  const panel = await ctx.addAndSync();
  const first = await ctx.subscribe(panel.id, 'alice@example.com');
  assert.equal(first.data.contentSynced, true);
  const emailKey = first.data.client.emailKey;

  // 内容变化后编辑客户端：响应前完成刷新
  ctx.backend.setSubscriptionBody('alice@example.com', CONTENT_BODY_B);
  const updated = await apiCall(ctx.service, 'PUT', `/clients/${panel.id}/${emailKey}`, { totalGb: 3 });
  assert.equal(updated.status, 200, JSON.stringify(updated.data));
  assert.equal(updated.data.contentSynced, true);
  assert.equal(updated.data.mappingError, null);
  assert.equal(ctx.fake.state.subscriptions[0].content, CONTENT_BODY_B);

  // 刷新失败：操作成功但如实带出未同步与原因
  ctx.backend.setSubscriptionMode('status');
  ctx.backend.setSubscriptionBody('alice@example.com', CONTENT_BODY_A);
  const degraded = await apiCall(ctx.service, 'PUT', `/clients/${panel.id}/${emailKey}`, { totalGb: 4 });
  assert.equal(degraded.status, 200);
  assert.equal(degraded.data.contentSynced, false);
  assert.equal(degraded.data.contentError.code, 'fetch_status');
  assert.equal(degraded.data.mappingError, null);
  // 既有内容不被清空
  assert.equal(ctx.fake.state.subscriptions[0].content, CONTENT_BODY_B);
  ctx.backend.setSubscriptionMode('ok');
});

test('U-044 单条刷新失败隔离：冲突重试、限流停轮、引擎不可用、外部改写', async (t) => {
  // revision 冲突一次后重试成功
  {
    const ctx = await setupContent(t, {
      failSubscriptionMethods: { update: (n) => (n === 1 ? 'revision_conflict' : false) },
    });
    const panel = await ctx.addAndSync();
    const mapped = await ctx.subscribe(panel.id, 'alice@example.com');
    assert.equal(mapped.data.contentSynced, true);
  }
  // 持续冲突：仅该条 false + 原因，既有内容不清空；手动重试同样如实标注
  {
    const ctx = await setupContent(t, { failSubscriptionMethods: { update: 'revision_conflict' } });
    const panel = await ctx.addAndSync();
    const mapped = await ctx.subscribe(panel.id, 'alice@example.com');
    // 订阅创建成功且带内容；后续同步刷新遇持续冲突 → 标注冲突
    assert.equal(mapped.data.contentSynced, true);
    ctx.backend.setSubscriptionBody('alice@example.com', CONTENT_BODY_B);
    const syncRes = await apiCall(ctx.service, 'POST', `/panels/${panel.id}/sync`, {});
    assert.equal(syncRes.status, 200);
    const alice = await ctx.getClient(panel.id, 'alice@example.com');
    assert.equal(alice.contentSynced, false);
    assert.equal(alice.contentError.code, 'revision_conflict');
    assert.equal(ctx.fake.state.subscriptions[0].content, CONTENT_BODY_A);
  }
  // 限流：停止本轮余下刷新，同步结果仍成功
  {
    const ctx = await setupContent(t, { withBob: true, failSubscriptionMethods: { update: 'rate_limited' } });
    const panel = await ctx.addAndSync();
    const alice = await ctx.subscribe(panel.id, 'alice@example.com');
    const bob = await ctx.subscribe(panel.id, 'bob@example.com');
    assert.equal(alice.data.contentSynced, true);
    assert.equal(bob.data.contentSynced, true);
    ctx.backend.setSubscriptionBody('alice@example.com', CONTENT_BODY_B);
    ctx.backend.setSubscriptionBody('bob@example.com', 'vless://uuid-bob@www.example.com:8443#node-b2');
    const syncRes = await apiCall(ctx.service, 'POST', `/panels/${panel.id}/sync`, {});
    assert.equal(syncRes.status, 200);
    assert.equal(syncRes.data.ok, true);
    const aliceAfter = await ctx.getClient(panel.id, 'alice@example.com');
    assert.equal(aliceAfter.contentSynced, false);
    assert.equal(aliceAfter.contentError.code, 'rate_limited');
  }
  // 引擎不可用：仅该条失败
  {
    const ctx = await setupContent(t, { failSubscriptionMethods: { update: 'engine_unavailable' } });
    const panel = await ctx.addAndSync();
    const mapped = await ctx.subscribe(panel.id, 'alice@example.com');
    assert.equal(mapped.data.contentSynced, true);
    ctx.backend.setSubscriptionBody('alice@example.com', CONTENT_BODY_B);
    const syncRes = await apiCall(ctx.service, 'POST', `/panels/${panel.id}/sync`, {});
    assert.equal(syncRes.status, 200);
    const alice = await ctx.getClient(panel.id, 'alice@example.com');
    assert.equal(alice.contentSynced, false);
    assert.equal(alice.contentError.code, 'engine_unavailable');
  }
  // 订阅被外部改为远程来源 → 跳过写入并标注
  {
    const ctx = await setupContent(t);
    const panel = await ctx.addAndSync();
    const mapped = await ctx.subscribe(panel.id, 'alice@example.com');
    assert.equal(mapped.data.contentSynced, true);
    ctx.fake.state.subscriptions[0].source = 'remote';
    ctx.fake.state.subscriptions[0].url = 'https://remote.example.com/sub';
    ctx.backend.setSubscriptionBody('alice@example.com', CONTENT_BODY_B);
    await apiCall(ctx.service, 'POST', `/panels/${panel.id}/sync`, {});
    const alice = await ctx.getClient(panel.id, 'alice@example.com');
    assert.equal(alice.contentSynced, false);
    assert.equal(alice.contentError.code, 'sub_modified');
    // 既有内容不被清空、不被覆盖
    assert.equal(ctx.fake.state.subscriptions[0].content, CONTENT_BODY_A);
  }
  // 订阅被外部删除 → 标注「订阅已不存在」，不自动重建
  {
    const ctx = await setupContent(t);
    const panel = await ctx.addAndSync();
    const mapped = await ctx.subscribe(panel.id, 'alice@example.com');
    assert.equal(mapped.data.contentSynced, true);
    const subId = mapped.data.mapping.subscriptionId;
    ctx.fake.state.subscriptions.length = 0;
    ctx.backend.setSubscriptionBody('alice@example.com', CONTENT_BODY_B);
    await apiCall(ctx.service, 'POST', `/panels/${panel.id}/sync`, {});
    const alice = await ctx.getClient(panel.id, 'alice@example.com');
    assert.equal(alice.contentSynced, false);
    assert.equal(alice.contentError.code, 'sub_missing');
    assert.equal(ctx.fake.state.subscriptions.length, 0, '后台不得自动重建订阅');
    void subId;
  }
});

test('U-045 不自动刷新范围（A-3）：孤立/待同步/停用不发起内容写入，手动刷新可恢复', async (t) => {
  const ctx = await setupContent(t);
  const panel = await ctx.addAndSync();
  await ctx.subscribe(panel.id, 'alice@example.com');
  const baseline = ctx.contentWrites().length;

  // sub_id 变化 → 待同步：同步不写内容
  ctx.backend.changeSubId('alice@example.com', 'alice-sub-changed');
  await apiCall(ctx.service, 'POST', `/panels/${panel.id}/sync`, {});
  assert.equal(ctx.contentWrites().length, baseline);
  let alice = await ctx.getClient(panel.id, 'alice@example.com');
  assert.equal(alice.syncStatus, 'pending');
  void alice;

  // 手动刷新映射 → 写入新内容
  const refreshed = await ctx.subscribe(panel.id, 'alice@example.com');
  assert.equal(refreshed.data.contentSynced, true);
  assert.ok(ctx.contentWrites().length > baseline);
});

test('U-045b 客户端停用/孤立映射不自动刷新内容', async (t) => {
  const ctx = await setupContent(t, { withBob: true });
  const panel = await ctx.addAndSync();
  await ctx.subscribe(panel.id, 'alice@example.com');
  await ctx.subscribe(panel.id, 'bob@example.com');
  const baseline = ctx.contentWrites().length;

  // 客户端停用 → 订阅停用，内容不刷新（既有内容状态保持不变）
  ctx.backend.disableClient('bob@example.com');
  ctx.backend.setSubscriptionBody('bob@example.com', 'vless://uuid-bob@www.example.com:8443#bob-changed');
  await apiCall(ctx.service, 'POST', `/panels/${panel.id}/sync`, {});
  assert.equal(ctx.contentWrites().length, baseline, '停用映射不得发起内容写入');
  const bob = await ctx.getClient(panel.id, 'bob@example.com');
  assert.equal(bob.enable, false);
  assert.equal(bob.mapping.subscriptionEnabled, false);
  assert.equal(bob.contentSynced, true, '既有内容状态保持，不做推断');

  // 客户端消失 → 孤立，内容不刷新
  ctx.backend.setSubscriptionBody('alice@example.com', CONTENT_BODY_B);
  for (const inbound of ctx.backend.inbounds) {
    const settings = typeof inbound.settings === 'string' ? JSON.parse(inbound.settings) : inbound.settings;
    settings.clients = settings.clients.filter((item) => item.email !== 'alice@example.com');
    inbound.settings = settings;
  }
  await apiCall(ctx.service, 'POST', `/panels/${panel.id}/sync`, {});
  assert.equal(ctx.contentWrites().length, baseline);
  const aliceOrphan = await ctx.getClient(panel.id, 'alice@example.com');
  assert.equal(aliceOrphan.syncStatus, 'orphaned');
});

test('U-046 恢复启用与内容刷新相互独立：刷新失败不阻止订阅恢复启用', async (t) => {
  const ctx = await setupContent(t);
  const panel = await ctx.addAndSync();
  const mapped = await ctx.subscribe(panel.id, 'alice@example.com');
  assert.equal(mapped.data.contentSynced, true);
  const emailKey = mapped.data.client.emailKey;

  // 客户端停用 → 同步停用订阅
  ctx.backend.disableClient('alice@example.com');
  await apiCall(ctx.service, 'POST', `/panels/${panel.id}/sync`, {});
  assert.equal(ctx.fake.state.subscriptions[0].enabled, false);

  // 恢复启用 + 内容拉取失败：订阅恢复启用成功，内容如实标注失败
  for (const inbound of ctx.backend.inbounds) {
    const settings = typeof inbound.settings === 'string' ? JSON.parse(inbound.settings) : inbound.settings;
    for (const client of settings.clients) {
      if (client.email === 'alice@example.com') client.enable = true;
    }
    inbound.settings = settings;
  }
  ctx.backend.setSubscriptionMode('status');
  const syncRes = await apiCall(ctx.service, 'POST', `/panels/${panel.id}/sync`, {});
  assert.equal(syncRes.status, 200);
  assert.equal(ctx.fake.state.subscriptions[0].enabled, true);
  const alice = await ctx.getClient(panel.id, 'alice@example.com');
  assert.equal(alice.enable, true);
  assert.equal(alice.mapping.subscriptionEnabled, true);
  assert.equal(alice.contentSynced, false);
  assert.equal(alice.contentError.code, 'fetch_status');
  ctx.backend.setSubscriptionMode('ok');
});

/* ---------- AC-05 离线停用策略不回归 ---------- */

test('U-050 离线停用/恢复期间只发生启停更新，不发生内容写入', async (t) => {
  const ctx = await setupContent(t);
  const panel = await ctx.addAndSync();
  const mapped = await ctx.subscribe(panel.id, 'alice@example.com');
  assert.equal(mapped.data.contentSynced, true);

  // 消失 → 停用（仅 {enabled} 更新）
  for (const inbound of ctx.backend.inbounds) {
    const settings = typeof inbound.settings === 'string' ? JSON.parse(inbound.settings) : inbound.settings;
    settings.clients = settings.clients.filter((item) => item.email !== 'alice@example.com');
    inbound.settings = settings;
  }
  await apiCall(ctx.service, 'POST', `/panels/${panel.id}/sync`, {});
  assert.equal(ctx.fake.state.subscriptions[0].enabled, false);
  assert.equal(ctx.contentWrites().length, 1);
  const disableCalls = ctx.fake.state.subCalls.filter((call) => call.method === 'update');
  assert.ok(disableCalls.length >= 1);
  for (const call of disableCalls) {
    assert.deepEqual(Object.keys(call.input), ['enabled']);
  }

  // 重新出现 → 恢复启用
  ctx.backend.addTestInbound({
    remark: '节点A2',
    port: 1443,
    clients: [{ email: 'alice@example.com', subId: ALICE_SUB_ID }],
  });
  ctx.backend.setSubscriptionBody('alice@example.com', CONTENT_BODY_B);
  await apiCall(ctx.service, 'POST', `/panels/${panel.id}/sync`, {});
  assert.equal(ctx.fake.state.subscriptions[0].enabled, true);
  const alice = await ctx.getClient(panel.id, 'alice@example.com');
  assert.ok(['synced', 'pending'].includes(alice.syncStatus));
  assert.equal(ctx.fake.state.subscriptions[0].enabled, true);
});

/* ---------- AC-08 替身忠实化负例 ---------- */

test('G-081 缺少 subscriptions.content.write 时携内容创建/更新被 permission_denied', async (t) => {
  const limitedPermissions = {
    hostApi: PLUGIN_PERMISSIONS.hostApi.filter((token) => token !== 'subscriptions.content.write'),
  };
  const ctx = await setupContent(t, { permissions: limitedPermissions });
  const panel = await ctx.addAndSync();
  const mapped = await ctx.subscribe(panel.id, 'alice@example.com');
  assert.equal(mapped.status, 403);
  assert.equal(mapped.data.error.code, 'permission_denied');
  // 操作失败时不留下半写映射
  assert.equal(ctx.fake.state.subscriptions.length, 0);
});

test('G-081b 替身忠实宿主校验：无来源创建被拒、update 拒绝 name、权限先于参数校验', async (t) => {
  const fake = createFakeHost({});
  // 只带 name/enabled 创建（v0.1.0 行为）→ 默认 remote 必须有 URL → invalid_params
  await assert.rejects(
    () => fake.host.subscriptions.create({ name: 's1', enabled: true }),
    (error) => error.code === 'invalid_params',
  );
  // 本地来源空内容创建 → 合法
  const created = await fake.host.subscriptions.create({ name: 's2', enabled: true, source: 'local' });
  assert.equal(created.source, 'local');
  assert.equal(created.content === undefined, true);
  // update 携 name（同值）→ invalid_params + fieldErrors
  await assert.rejects(
    () => fake.host.subscriptions.update(created.id, { name: 's2' }, created.revision),
    (error) => {
      assert.equal(error.code, 'invalid_params');
      assert.deepEqual(error.extra?.fieldErrors, [{ path: 'input.name', message: '订阅名称不可变' }]);
      return true;
    },
  );
  // update 内容 + 缺 content.write → permission_denied（先于参数校验：即便同时携带非法 name）
  const tokens = ['subscriptions.write', 'subscriptions.content.write'];
  const limited = createFakeHost({ permissions: { hostApi: tokens } });
  const sub = await limited.host.subscriptions.create({ name: 's3', source: 'local', content: 'a' });
  tokens.splice(tokens.indexOf('subscriptions.content.write'), 1);
  await assert.rejects(
    () =>
      limited.host.subscriptions.update(sub.id, { name: '不允许', content: 'b' }, sub.revision),
    (error) => error.code === 'permission_denied',
  );
  // 缺 subscriptions.write 时 create 也被拒
  const readonly = createFakeHost({ permissions: { hostApi: ['subscriptions.read'] } });
  await assert.rejects(
    () => readonly.host.subscriptions.create({ name: 's4', source: 'local' }),
    (error) => error.code === 'permission_denied',
  );
  // 同值更新幂等：revision 不变
  const sameValue = await fake.host.subscriptions.update(
    created.id,
    { content: '' },
    created.revision,
  );
  assert.equal(sameValue.revision, created.revision);
  // 字符串 revision：数值/缺失 → invalid_params
  await assert.rejects(
    () => fake.host.subscriptions.update(created.id, { content: 'x' }, undefined),
    (error) => error.code === 'invalid_params',
  );
  // 重名 → already_exists
  await assert.rejects(
    () => fake.host.subscriptions.create({ name: 's2', source: 'local', content: 'a' }),
    (error) => error.code === 'already_exists',
  );
});

/* ---------- AC-09 敏感信息与写入目标 ---------- */

test('SEC-090/SEC-091 全链路不包含敏感值；拉取请求不带凭据且 URL 指向面板 base；只写自己的订阅', async (t) => {
  const ctx = await setupContent(t, { withBob: true });
  const panel = await ctx.addAndSync();
  const alice = await ctx.subscribe(panel.id, 'alice@example.com');
  assert.equal(alice.data.contentSynced, true);

  // 各种失败路径
  ctx.backend.setSubscriptionMode('html');
  const htmlFail = await ctx.subscribe(panel.id, 'bob@example.com');
  assert.equal(htmlFail.data.contentSynced, false);
  assert.equal(htmlFail.data.contentError.code, 'invalid_content');
  ctx.backend.setSubscriptionMode('json');
  const jsonFail = await ctx.subscribe(panel.id, 'bob@example.com');
  assert.equal(jsonFail.data.contentError.code, 'invalid_content');
  ctx.backend.setSubscriptionMode('ok');
  const badSub = await ctx.subscribe(panel.id, 'bob@example.com');
  assert.equal(badSub.data.contentSynced, true);

  // 订阅端点请求：只允许 accept/user-agent，URL host 与面板 base 相等
  for (const request of ctx.backend.subRequests) {
    const url = new URL(request.url);
    const base = new URL(BASE_URL);
    assert.equal(url.host, base.host);
    assert.equal(url.protocol, base.protocol);
    assert.match(url.pathname, /^\/sub\/[A-Za-z0-9_-]{1,64}$/);
    const keys = Object.keys(request.headers).map((key) => key.toLowerCase());
    for (const key of keys) {
      assert.ok(
        ['accept', 'user-agent'].includes(key),
        `订阅拉取请求出现意外头 ${key}`,
      );
    }
    assert.equal(keys.includes('authorization'), false);
    assert.equal(keys.includes('cookie'), false);
    assert.equal(keys.includes('x-csrf-token'), false);
  }

  // 订阅写入只针对映射登记的 subscriptionId
  const mappedIds = new Set(
    [...ctx.fake.state.kv.entries()]
      .filter(([key]) => key.startsWith('mapping:'))
      .map(([, value]) => value.subscriptionId),
  );
  const createCalls = ctx.fake.state.subCalls.filter((call) => call.method === 'create');
  assert.equal(createCalls.length, 2);
  for (const call of ctx.fake.state.subCalls) {
    if (call.method === 'create') continue;
    if (call.method === 'update' || call.method === 'delete') {
      assert.ok(mappedIds.has(call.id), `写操作目标越界：${call.id}`);
    }
  }
  // create/update 键符合 R-14
  for (const call of ctx.fake.state.subCalls) {
    if (call.method === 'create') {
      for (const key of Object.keys(call.input)) {
        assert.ok(['name', 'enabled', 'source', 'content'].includes(key));
      }
      assert.equal(call.input.source, 'local');
    } else if (call.method === 'update') {
      const keys = Object.keys(call.input);
      assert.ok(keys.every((key) => ['enabled', 'content'].includes(key)), `update 意外字段 ${keys}`);
      assert.ok(keys.length >= 1);
    }
  }

  // KV、日志、接口响应统一不包含敏感值（面板管理地址属插件面板配置数据，订阅地址/完整 sub_id/内容不入 KV）
  const kvText = JSON.stringify([...ctx.fake.state.kv.entries()]);
  for (const secret of [ALICE_SUB_ID, BOB_SUB_ID, CONTENT_BODY_A, PANEL_TOKEN, `/sub/${ALICE_SUB_ID}`]) {
    assert.equal(kvText.includes(secret), false, `KV 泄露 ${secret.slice(0, 12)}…`);
  }
  const logsText = JSON.stringify(ctx.fake.state.logs);
  for (const secret of [ALICE_SUB_ID, BOB_SUB_ID, CONTENT_BODY_A, PANEL_TOKEN]) {
    assert.equal(logsText.includes(secret), false, `日志泄露 ${secret.slice(0, 12)}…`);
  }
  const cacheDir = path.join(os.tmpdir());
  const clients = await apiCall(ctx.service, 'GET', '/clients');
  assertNoSecretsInValue(clients.data, [ALICE_SUB_ID, BOB_SUB_ID, CONTENT_BODY_A, 'uuid-alice']);
  const panels = await apiCall(ctx.service, 'GET', '/panels');
  assertNoSecretsInValue(panels.data, [PANEL_TOKEN]);
  void cacheDir;
  void fs;
});

/* ---------- 返工 F-2：编辑 / 节点绑定路径收敛为「仅内容刷新」（R-17 字面） ---------- */

async function mappingRecord(ctx) {
  const entry = [...ctx.fake.state.kv.entries()].find(([key]) => key.startsWith('mapping:'));
  return entry ? entry[1] : null;
}

test('F2-01 编辑/节点绑定路径不接受 sub_id 变化：保持待同步、零内容写入，显式刷新映射后才接受', async (t) => {
  const ctx = await setupContent(t);
  const panel = await ctx.addAndSync();
  ctx.backend.addTestInbound({
    remark: '节点A2',
    port: 1443,
    clients: [{ email: 'alice@example.com', subId: ALICE_SUB_ID }],
  });
  await apiCall(ctx.service, 'POST', `/panels/${panel.id}/sync`, {});
  const mapped = await ctx.subscribe(panel.id, 'alice@example.com');
  assert.equal(mapped.data.contentSynced, true);
  const subscriptionId = mapped.data.mapping.subscriptionId;
  const oldHash = sha256Hex(ALICE_SUB_ID);

  // 面板侧 sub_id 变化
  ctx.backend.changeSubId('alice@example.com', 'alice-sub-changed-002');
  const subRequestsBefore = ctx.backend.subRequests.length;
  const writesBefore = ctx.contentWrites().length;
  const createsBefore = ctx.fake.state.subCalls.filter((call) => call.method === 'create').length;

  // 节点绑定变更（PUT inboundIds）——编辑路径不得隐式接受 sub_id 变化
  const client = await ctx.getClient(panel.id, 'alice@example.com');
  const bound = await apiCall(ctx.service, 'PUT', `/clients/${panel.id}/${client.emailKey}`, {
    inboundIds: [1, 2],
  });
  assert.equal(bound.status, 200, JSON.stringify(bound.data));
  assert.equal(bound.data.client.syncStatus, 'pending');
  assert.equal(bound.data.client.mapping.subscriptionId, subscriptionId);
  const record = await mappingRecord(ctx);
  assert.equal(record.subIdHash, oldHash, '映射不得记录新 sub_id 的哈希');
  assert.equal(record.status, 'synced');
  // 字段编辑路径同样不接受
  const edited = await apiCall(ctx.service, 'PUT', `/clients/${panel.id}/${client.emailKey}`, { totalGb: 7 });
  assert.equal(edited.status, 200);
  assert.equal(edited.data.client.syncStatus, 'pending');
  // 零 /sub/ 请求、零内容写入、零新建
  assert.equal(ctx.backend.subRequests.length, subRequestsBefore);
  assert.equal(ctx.backend.subRequests.some((item) => item.url.includes('alice-sub-changed-002')), false);
  assert.equal(ctx.contentWrites().length, writesBefore);
  assert.equal(ctx.fake.state.subCalls.filter((call) => call.method === 'create').length, createsBefore);

  // 显式「刷新映射」才接受变化并写入新内容
  const refreshed = await ctx.subscribe(panel.id, 'alice@example.com');
  assert.equal(refreshed.data.mapping.status, 'synced');
  assert.equal(refreshed.data.contentSynced, true);
  assert.equal((await mappingRecord(ctx)).subIdHash, sha256Hex('alice-sub-changed-002'));
  assert.ok(ctx.backend.subRequests.some((item) => item.url.endsWith('/sub/alice-sub-changed-002')));
  assert.equal(ctx.fake.state.subscriptions.length, 1);
});

test('F2-02 编辑路径不重建已删除订阅：标注 sub_missing、映射保留；显式刷新映射才重建', async (t) => {
  const ctx = await setupContent(t);
  const panel = await ctx.addAndSync();
  const mapped = await ctx.subscribe(panel.id, 'alice@example.com');
  assert.equal(mapped.data.contentSynced, true);
  const subscriptionId = mapped.data.mapping.subscriptionId;
  // 管理员在 Subdeck 中删除该订阅
  ctx.fake.state.subscriptions.length = 0;
  const createsBefore = ctx.fake.state.subCalls.filter((call) => call.method === 'create').length;

  const client = await ctx.getClient(panel.id, 'alice@example.com');
  const edited = await apiCall(ctx.service, 'PUT', `/clients/${panel.id}/${client.emailKey}`, { totalGb: 5 });
  assert.equal(edited.status, 200, JSON.stringify(edited.data));
  assert.equal(ctx.fake.state.subscriptions.length, 0, '编辑路径不得重建已删除订阅');
  assert.equal(ctx.fake.state.subCalls.filter((call) => call.method === 'create').length, createsBefore);
  assert.equal(edited.data.contentSynced, false);
  assert.equal(edited.data.contentError.code, 'sub_missing');
  assert.equal(edited.data.client.mapping.subscriptionId, subscriptionId);
  const record = await mappingRecord(ctx);
  assert.equal(record.subscriptionId, subscriptionId);
  assert.notEqual(record.status, 'orphaned');
  assert.equal(record.contentError.code, 'sub_missing');

  // 显式「刷新映射」→ 允许重建（R-17 第一种情形）
  const refreshed = await ctx.subscribe(panel.id, 'alice@example.com');
  assert.equal(refreshed.data.contentSynced, true);
  assert.equal(ctx.fake.state.subscriptions.length, 1);
  assert.notEqual(refreshed.data.mapping.subscriptionId, subscriptionId);
});

test('F2-03 编辑路径不覆盖手工停用：订阅保持停用，只刷新内容不改启停', async (t) => {
  const ctx = await setupContent(t);
  const panel = await ctx.addAndSync();
  await ctx.subscribe(panel.id, 'alice@example.com');
  // 管理员在 Subdeck 中手工停用该订阅（插件记录仍为启用）
  ctx.fake.state.subscriptions[0].enabled = false;
  const enabledWritesBefore = ctx.fake.state.subCalls.filter(
    (call) => call.method === 'update' && Object.hasOwn(call.input, 'enabled'),
  ).length;

  ctx.backend.setSubscriptionBody('alice@example.com', CONTENT_BODY_B);
  const client = await ctx.getClient(panel.id, 'alice@example.com');
  const edited = await apiCall(ctx.service, 'PUT', `/clients/${panel.id}/${client.emailKey}`, { totalGb: 5 });
  assert.equal(edited.status, 200, JSON.stringify(edited.data));
  assert.equal(ctx.fake.state.subscriptions[0].enabled, false, '编辑不得重新启用手工停用的订阅');
  assert.equal(
    ctx.fake.state.subCalls.filter((call) => call.method === 'update' && Object.hasOwn(call.input, 'enabled')).length,
    enabledWritesBefore,
  );
  // 内容仍按 A-3 刷新（订阅停用不影响写入内容，仅不改启停）
  assert.equal(ctx.fake.state.subscriptions[0].content, CONTENT_BODY_B);
  assert.equal(edited.data.contentSynced, true);

  // 客户端在面板中停用后，编辑恢复启用 → 订阅恢复启用属于既有验收行为（AC-04.5），保持不变
  ctx.backend.disableClient('alice@example.com');
  await apiCall(ctx.service, 'POST', `/panels/${panel.id}/sync`, {});
  assert.equal(ctx.fake.state.subscriptions[0].enabled, false);
});

test('F2-04 编辑响应带顶层 mapping，内容未同步时如实带出（页面 warn 分支数据源）', async (t) => {
  const ctx = await setupContent(t);
  const panel = await ctx.addAndSync();
  const mapped = await ctx.subscribe(panel.id, 'alice@example.com');
  const emailKey = mapped.data.client.emailKey;
  ctx.backend.setSubscriptionMode('status');
  ctx.backend.setSubscriptionBody('alice@example.com', CONTENT_BODY_B);
  const edited = await apiCall(ctx.service, 'PUT', `/clients/${panel.id}/${emailKey}`, { totalGb: 5 });
  assert.equal(edited.status, 200);
  assert.ok(edited.data.mapping, '编辑响应应带顶层 mapping');
  assert.equal(edited.data.mapping.contentSynced, false);
  assert.equal(edited.data.contentSynced, false);
  assert.equal(edited.data.contentError.code, 'fetch_status');
  assert.equal(edited.data.mappingError, null);
  assert.equal(edited.data.client.mapping.contentSynced, false);
  assert.equal(ctx.fake.state.subscriptions[0].content, CONTENT_BODY_A, '失败时既有内容不清空');
});

test('F2-05 内容未变化但订阅已被外部删除/改写：不再因指纹短路误报已同步', async (t) => {
  // 订阅被删除、面板内容未变 → 标注 sub_missing（而非保持 contentSynced=true）
  {
    const ctx = await setupContent(t);
    const panel = await ctx.addAndSync();
    await ctx.subscribe(panel.id, 'alice@example.com');
    ctx.fake.state.subscriptions.length = 0;
    await apiCall(ctx.service, 'POST', `/panels/${panel.id}/sync`, {});
    const alice = await ctx.getClient(panel.id, 'alice@example.com');
    assert.equal(alice.contentSynced, false);
    assert.equal(alice.contentError.code, 'sub_missing');
    assert.equal(ctx.fake.state.subscriptions.length, 0);
  }
  // 订阅被改为远程来源、内容未变 → 标注 sub_modified，且不发起内容拉取
  {
    const ctx = await setupContent(t);
    const panel = await ctx.addAndSync();
    await ctx.subscribe(panel.id, 'alice@example.com');
    ctx.fake.state.subscriptions[0].source = 'remote';
    ctx.fake.state.subscriptions[0].url = 'https://remote.example.com/sub';
    const subRequestsBefore = ctx.backend.subRequests.length;
    await apiCall(ctx.service, 'POST', `/panels/${panel.id}/sync`, {});
    const alice = await ctx.getClient(panel.id, 'alice@example.com');
    assert.equal(alice.contentSynced, false);
    assert.equal(alice.contentError.code, 'sub_modified');
    assert.equal(ctx.backend.subRequests.length, subRequestsBefore);
  }
});

/* ---------- 返工 F-5：三条安全断言补齐（R-11 字面） ---------- */

test('SEC-092 落盘缓存与数据目录不含完整 sub_id 与订阅 URL（仅哈希与掩码）', async (t) => {
  const ctx = await setupContent(t, { withBob: true });
  const panel = await ctx.addAndSync();
  await ctx.subscribe(panel.id, 'alice@example.com');
  await ctx.subscribe(panel.id, 'bob@example.com');
  await apiCall(ctx.service, 'POST', `/panels/${panel.id}/sync`, {});
  const cacheDir = path.join(ctx.dataDir, 'cache');
  assert.ok(fs.existsSync(cacheDir), '同步后应有缓存目录');
  const cacheFiles = fs.readdirSync(cacheDir).filter((name) => name.endsWith('.json'));
  assert.equal(cacheFiles.length, 1);
  const cacheText = fs.readFileSync(path.join(cacheDir, cacheFiles[0]), 'utf8');
  const parsed = JSON.parse(cacheText);
  assert.ok(Array.isArray(parsed.snapshot?.clients) && parsed.snapshot.clients.length === 2);
  assert.ok(parsed.snapshot.clients.every((item) => typeof item.subIdHash === 'string' && item.subIdHash.length === 64));
  assert.ok(parsed.snapshot.clients.every((item) => item.subIdMasked.includes('*')));
  assert.ok(parsed.snapshot.clients.every((item) => !Object.hasOwn(item, 'subId')));
  const diskText = ctx.dataDirText();
  for (const secret of [ALICE_SUB_ID, BOB_SUB_ID, '/sub/', `${BASE_URL}/sub`, CONTENT_BODY_A, PANEL_TOKEN, CREDENTIAL_KEY]) {
    assert.equal(diskText.includes(secret), false, `落盘文件泄露 ${secret.slice(0, 16)}…`);
    assert.equal(cacheText.includes(secret), false, `缓存文件泄露 ${secret.slice(0, 16)}…`);
  }
  const stat = fs.statSync(path.join(cacheDir, cacheFiles[0]));
  assert.equal(stat.mode & 0o777, 0o600, '缓存文件应为 0600');
});

test('SEC-093 恶意 sub_id 端到端被拒：零 /sub/ 请求、零内容写入，不影响已有映射', async (t) => {
  const ctx = await setupContent(t, { withBob: true });
  const panel = await ctx.addAndSync();
  // 先为 bob 建立正常映射
  const bob = await ctx.subscribe(panel.id, 'bob@example.com');
  assert.equal(bob.data.contentSynced, true);
  const bobSubscriptionId = bob.data.mapping.subscriptionId;
  const bobContent = ctx.fake.state.subscriptions[0].content;
  const writesBefore = ctx.contentWrites().length;
  const createsBefore = ctx.fake.state.subCalls.filter((call) => call.method === 'create').length;

  const malicious = [
    '../../panel/api/inbounds/list',
    'a/b?x=1#y',
    'x'.repeat(65),
    'a b',
    'a%2fb',
    '..',
  ];
  for (const bad of malicious) {
    ctx.backend.changeSubId('alice@example.com', bad);
    await apiCall(ctx.service, 'POST', `/panels/${panel.id}/sync`, {});
    const mapped = await ctx.subscribe(panel.id, 'alice@example.com');
    assert.equal(mapped.status, 200, JSON.stringify(mapped.data));
    assert.equal(mapped.data.mapping.status, 'synced');
    assert.equal(mapped.data.contentSynced, false, `恶意 sub_id 应被拒：${bad}`);
    assert.equal(mapped.data.contentError.code, 'sub_id_invalid');
    assert.ok(mapped.data.contentError.message.length <= 14);
    assert.equal(JSON.stringify(mapped.data).includes(bad), false, '响应不得回显恶意 sub_id');
  }
  // 全程零 /sub/ 请求、内容写入计数不变、仅新建 alice 一条订阅（无内容）
  assert.equal(ctx.backend.subRequests.some((item) => /(\.\.|%2f|inbounds\/list)/i.test(item.url)), false);
  assert.equal(ctx.backend.subRequests.some((item) => item.url.includes('xxx')), false);
  assert.equal(ctx.contentWrites().length, writesBefore);
  assert.equal(ctx.fake.state.subCalls.filter((call) => call.method === 'create').length, createsBefore + 1);
  const aliceCreate = ctx.fake.state.subCalls
    .filter((call) => call.method === 'create')
    .map((call) => call.input)
    .find((input) => input.name.includes('alice'));
  assert.equal(aliceCreate.source, 'local');
  assert.equal(Object.hasOwn(aliceCreate, 'content'), false);
  // bob 的映射与订阅内容不受影响
  assert.equal(ctx.fake.state.subscriptions.find((item) => item.id === bobSubscriptionId).content, bobContent);
  const bobAfter = await ctx.getClient(panel.id, 'bob@example.com');
  assert.equal(bobAfter.contentSynced, true);
  // KV 与日志不含恶意 sub_id
  const kvText = JSON.stringify([...ctx.fake.state.kv.entries()]);
  const logsText = JSON.stringify(ctx.fake.state.logs);
  for (const bad of malicious) {
    assert.equal(kvText.includes(bad), false);
    assert.equal(logsText.includes(bad), false);
  }
  // 恢复合法 sub_id 后可正常同步
  ctx.backend.changeSubId('alice@example.com', 'alice-sub-restored-01');
  const restored = await ctx.subscribe(panel.id, 'alice@example.com');
  assert.equal(restored.data.contentSynced, true);
});

test('SEC-094 credentialKey 样例在 KV / 日志 / 落盘 / 错误回显全路径不出现', async (t) => {
  const ctx = await setupContent(t);
  const panel = await ctx.addAndSync();
  await ctx.subscribe(panel.id, 'alice@example.com');
  const responses = [];
  // 错误路径 1：错误 Token → 401
  await apiCall(ctx.service, 'PUT', `/panels/${panel.id}`, { authType: 'token', apiToken: 'wrong-token' });
  responses.push(await apiCall(ctx.service, 'POST', `/panels/${panel.id}/test`, {}));
  assert.equal(responses.at(-1).status, 401);
  await apiCall(ctx.service, 'PUT', `/panels/${panel.id}`, { authType: 'token', apiToken: PANEL_TOKEN });
  // 错误路径 2：凭据密钥被更换 → 409 credential_key_mismatch
  ctx.fake.state.config.credentialKey = 'another-credential-key-sample';
  await ctx.service.configChanged(ctx.fake.host);
  responses.push(await apiCall(ctx.service, 'POST', `/panels/${panel.id}/test`, {}));
  assert.equal(responses.at(-1).status, 409);
  assert.equal(responses.at(-1).data.error.code, 'credential_key_mismatch');
  ctx.fake.state.config.credentialKey = CREDENTIAL_KEY;
  await ctx.service.configChanged(ctx.fake.host);
  // 正常路径响应
  responses.push(await apiCall(ctx.service, 'GET', '/panels'));
  responses.push(await apiCall(ctx.service, 'GET', '/meta'));
  responses.push(await apiCall(ctx.service, 'GET', '/clients'));

  const secrets = [CREDENTIAL_KEY, 'another-credential-key-sample'];
  const kvText = JSON.stringify([...ctx.fake.state.kv.entries()]);
  assert.ok(kvText.includes('"iv"') && kvText.includes('"tag"'), '面板凭据应为密文');
  const logsText = JSON.stringify(ctx.fake.state.logs);
  const diskText = ctx.dataDirText();
  const responseText = JSON.stringify(responses.map((item) => item.data));
  for (const secret of secrets) {
    assert.equal(kvText.includes(secret), false, `KV 泄露凭据密钥 ${secret.slice(0, 8)}…`);
    assert.equal(logsText.includes(secret), false, `日志泄露凭据密钥 ${secret.slice(0, 8)}…`);
    assert.equal(diskText.includes(secret), false, `落盘泄露凭据密钥 ${secret.slice(0, 8)}…`);
    assert.equal(responseText.includes(secret), false, `响应泄露凭据密钥 ${secret.slice(0, 8)}…`);
  }
  // 错误路径 3：缺少凭据密钥 → config_required（独立实例）
  const ctx2 = await setupContent(t, { config: { credentialKey: '' } });
  const missing = await apiCall(ctx2.service, 'POST', '/panels', {
    name: 'p',
    baseUrl: BASE_URL,
    authType: 'token',
    apiToken: PANEL_TOKEN,
  });
  assert.equal(missing.status, 409);
  assert.equal(missing.data.error.code, 'config_required');
  assert.equal(JSON.stringify(missing.data).includes(CREDENTIAL_KEY), false);
});

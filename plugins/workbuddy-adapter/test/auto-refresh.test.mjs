/* 分片 B（v0.3.1 后台自动刷新）：插件进程内按 autoRefresh 间隔定时刷新账号模型与积分（不依赖页面打开）。 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { createService } from '../src/service.js';
import { AUTO_REFRESH_JITTER_RATIO, AUTO_REFRESH_MS, DEFAULT_CONFIG } from '../src/constants.js';
import { jitteredIntervalMs, shuffledIds } from '../src/scheduler.js';
import { apiCall, createFakeHost, createFakeWorkbuddyBackend, makeAuthJson } from './helpers.mjs';

/** v0.3.7：轮间隔含 ±20% 抖动，间隔断言改为范围断言。 */
function assertJitteredDelay(actual, baseSec, message = '') {
  const base = baseSec * 1000;
  const tolerance = base * AUTO_REFRESH_JITTER_RATIO;
  assert.ok(
    actual >= base - tolerance && actual <= base + tolerance,
    `${message}轮间隔应在 ${base - tolerance}~${base + tolerance}ms（±${AUTO_REFRESH_JITTER_RATIO * 100}% 抖动），实际 ${actual}ms`,
  );
}

function createFakeAutoTimers() {
  let seq = 0;
  const pending = new Map();
  return {
    api: {
      set(fn, delayMs) {
        seq += 1;
        pending.set(seq, { id: seq, fn, delayMs });
        return seq;
      },
      clear(handle) {
        pending.delete(handle);
      },
    },
    pending: () => [...pending.values()].sort((a, b) => a.id - b.id),
    count: () => pending.size,
    fireNext() {
      const first = [...pending.values()].sort((a, b) => a.id - b.id)[0];
      if (!first) return false;
      pending.delete(first.id);
      first.fn();
      return true;
    },
  };
}

async function waitFor(cond, timeoutMs = 2000, stepMs = 10) {
  const start = Date.now();
  for (;;) {
    const value = await cond();
    if (value) return value;
    if (Date.now() - start > timeoutMs) throw new Error('waitFor timeout');
    await new Promise((resolve) => setTimeout(resolve, stepMs));
  }
}

async function setup(t, { config = {}, failMode = null, delayMs = 0 } = {}) {
  const backend = createFakeWorkbuddyBackend();
  const fake = createFakeHost({ config });
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'wb-auto-'));
  const timers = createFakeAutoTimers();
  let fail = failMode;
  const httpRequest = async (req) => {
    if (delayMs > 0) await new Promise((resolve) => setTimeout(resolve, delayMs));
    if (fail === 'all') {
      if (req.url.endsWith('/models')) return { status: 503, headers: {}, body: '{"code":503,"msg":"down"}' };
      return { status: 500, headers: {}, body: '{"code":500,"msg":"down"}' };
    }
    return backend.httpRequest(req);
  };
  const service = createService({
    host: fake.host,
    dataDir,
    httpRequest,
    autoRefreshTimers: timers.api,
  });
  await service.activate();
  t.after(() => {
    service.deactivate();
    fs.rmSync(dataDir, { recursive: true, force: true });
  });
  const auth = backend.auth;
  async function importAccount(uid, label, extra = {}) {
    const res = await apiCall(service, 'POST', '/accounts/import', {
      authJson: makeAuthJson({
        uid,
        accessToken: auth.accessToken,
        refreshToken: auth.refreshToken,
        domain: auth.domain,
        nowMs: Date.now(),
      }),
      label,
      realm: 'cn',
      ...extra,
    });
    assert.equal(res.status, 200, JSON.stringify(res.data));
    return res.data.account;
  }
  const upstreamCounts = () => ({
    models: backend.calls.filter((call) => call.url.includes('/models')).length,
    balance: backend.calls.filter((call) => call.url.includes('get-user-resource')).length,
  });
  return { service, fake, backend, timers, importAccount, upstreamCounts, setFail: (v) => { fail = v; } };
}

test('AUTO-01 激活即按 autoRefresh 排期；到点由插件进程后台刷新全部启用且未登录失效账号（无需页面）', async (t) => {
  const ctx = await setup(t, { config: { autoRefresh: '60' } });
  assert.equal(ctx.timers.count(), 1, '激活后立即排期');
  assertJitteredDelay(ctx.timers.pending()[0].delayMs, 60);
  assert.deepEqual(ctx.upstreamCounts(), { models: 0, balance: 0 }, '未到点前零出站');

  const a = await ctx.importAccount('uid-auto-1', '账号A');
  const b = await ctx.importAccount('uid-auto-2', '账号B');
  ctx.timers.fireNext();
  await waitFor(() => {
    const sa = ctx.service._internals.store.getAccount(a.id);
    const sb = ctx.service._internals.store.getAccount(b.id);
    return sa?.quota?.remain === 750 && sb?.quota?.remain === 750;
  });
  assert.deepEqual(ctx.upstreamCounts(), { models: 2, balance: 2 }, '两账号各刷新一次模型与积分');
  for (const id of [a.id, b.id]) {
    const acc = ctx.service._internals.store.getAccount(id);
    assert.equal(acc.quota.total, 1000);
    assert.equal(acc.models.length, 2);
    assert.ok(acc.quota.updatedAt);
  }
  await waitFor(() => ctx.timers.count() === 1);
  assertJitteredDelay(ctx.timers.pending()[0].delayMs, 60, '批次结束后链式续排下一轮（含抖动）');
  await waitFor(() => ctx.fake.state.logs.some((entry) => entry.message === 'auto refresh batch finished'));
  const batchLog = ctx.fake.state.logs.find((entry) => entry.message === 'auto refresh batch finished');
  assert.deepEqual(batchLog.meta, { accounts: 2, refreshed: 2, failed: 0 });

  // 第二轮继续刷新（余额调用再次累计）
  ctx.timers.fireNext();
  await waitFor(() => ctx.upstreamCounts().balance === 4);
  await waitFor(() => ctx.timers.count() === 1);
});

test('AUTO-02 停用账号跳过；登录失效账号按复活间隔节流（新鲜失败不重复探测）；单账号失败只告警不阻断', async (t) => {
  const ctx = await setup(t, { config: { autoRefresh: '60' } });
  const a = await ctx.importAccount('uid-skip-1', '停用号');
  const b = await ctx.importAccount('uid-skip-2', '失效号');
  const c = await ctx.importAccount('uid-skip-3', '正常号');
  await ctx.service._internals.store.mutateAccounts((all) => {
    all[a.id].enabled = false;
    // v0.3.8：失效账号不逐出轮询，但新鲜失败（6h 内）被复活间隔节流跳过
    all[b.id].authExpired = true;
    all[b.id].lastError = { kind: 'auth', message: 'upstream 401', at: Date.now() };
    return { changed: true, value: null };
  });
  ctx.timers.fireNext();
  await waitFor(() => {
    const sc = ctx.service._internals.store.getAccount(c.id);
    return sc?.quota?.remain === 750;
  });
  await waitFor(() => ctx.timers.count() === 1);
  assert.deepEqual(ctx.upstreamCounts(), { models: 1, balance: 1 }, '停用号跳过；失效号被复活间隔节流');
  assert.equal(ctx.service._internals.store.getAccount(a.id).quota.updatedAt, null);
  assert.equal(ctx.service._internals.store.getAccount(b.id).quota.updatedAt, null);

  // 失败隔离：重置计数后让上游全部失败，批次仍完成并续排
  ctx.setFail('all');
  ctx.timers.fireNext();
  await waitFor(() => ctx.fake.state.logs.filter((entry) => entry.message === 'auto refresh account failed').length >= 1);
  await waitFor(() => ctx.timers.count() === 1);
  const failedLogs = ctx.fake.state.logs.filter((entry) => entry.message === 'auto refresh account failed');
  assert.equal(failedLogs.length, 1, '仅正常号会尝试并失败');
  assert.equal(failedLogs[0].meta.accountId, c.id);
  assertJitteredDelay(ctx.timers.pending()[0].delayMs, 60, '失败后仍按间隔续排');
});

test('AUTO-03 配置切换：off 不再排期；重新开启按新间隔排期；停用插件后清理计时器且不再出站', async (t) => {
  const ctx = await setup(t, { config: { autoRefresh: '60' } });
  await ctx.importAccount('uid-cfg-1', '账号C');
  ctx.fake.state.config.autoRefresh = 'off';
  await ctx.service.configChanged(ctx.fake.host);
  assert.equal(ctx.timers.count(), 0, 'off 清除计时器');
  assert.equal(ctx.timers.fireNext(), false);
  assert.deepEqual(ctx.upstreamCounts(), { models: 0, balance: 0 });

  ctx.fake.state.config.autoRefresh = '900';
  await ctx.service.configChanged(ctx.fake.host);
  assert.equal(ctx.timers.count(), 1);
  assertJitteredDelay(ctx.timers.pending()[0].delayMs, 900);

  ctx.fake.state.config.autoRefresh = '60';
  await ctx.service.configChanged(ctx.fake.host);
  assert.equal(ctx.timers.count(), 1);
  assertJitteredDelay(ctx.timers.pending()[0].delayMs, 60);

  ctx.service.deactivate();
  assert.equal(ctx.timers.count(), 0, '停用插件清理计时器');
  assert.equal(ctx.timers.fireNext(), false);
  await new Promise((resolve) => setTimeout(resolve, 30));
  assert.deepEqual(ctx.upstreamCounts(), { models: 0, balance: 0 }, '停用后零出站');
});

test('AUTO-04 运行中改为 off：在途账号完成后停止续跑且不再排期', async (t) => {
  const ctx = await setup(t, { config: { autoRefresh: '60' }, delayMs: 60 });
  await ctx.importAccount('uid-stop-1', '账号D');
  await ctx.importAccount('uid-stop-2', '账号E');
  await ctx.importAccount('uid-stop-3', '账号F');
  ctx.timers.fireNext();
  await new Promise((resolve) => setTimeout(resolve, 15)); // 批次已开始（前 2 个账号在途）
  ctx.fake.state.config.autoRefresh = 'off';
  await ctx.service.configChanged(ctx.fake.host);
  await waitFor(() => ctx.fake.state.logs.some((entry) => entry.message === 'auto refresh batch finished'), 2000);
  await waitFor(() => ctx.timers.count() === 0);
  assert.equal(ctx.timers.fireNext(), false);
  assert.equal(ctx.upstreamCounts().models, 2, '关闭后未启动第 3 个账号');
  assert.equal(ctx.upstreamCounts().balance, 2);
});

test('AUTO-05 同账号并发刷新（后台/手动）single-flight 合并，只发一轮上游请求', async (t) => {
  const ctx = await setup(t, { config: { autoRefresh: 'off' } });
  const a = await ctx.importAccount('uid-sf-1', '并发号');
  assert.equal(ctx.timers.count(), 0, 'off 无后台计时器');
  const [r1, r2] = await Promise.all([
    apiCall(ctx.service, 'POST', `/accounts/${a.id}/refresh`, {}),
    apiCall(ctx.service, 'POST', `/accounts/${a.id}/refresh`, {}),
  ]);
  assert.equal(r1.status, 200, JSON.stringify(r1.data));
  assert.equal(r2.status, 200, JSON.stringify(r2.data));
  assert.equal(ctx.upstreamCounts().models, 1, '并发刷新合并为一次模型查询');
  assert.equal(ctx.upstreamCounts().balance, 1, '并发刷新合并为一次积分查询');
});

// ---------- v0.3.7 降频 + 抖动 + 洗牌（2026-12-24 上游集中作废登录态的风控规避） ----------

test('AUTO-07 jitteredIntervalMs：±20% 抖动边界、off 原样、1 秒下限', () => {
  const base = 900_000;
  assert.equal(jitteredIntervalMs(base, () => 0.5), base, 'rng=0.5 → 零抖动');
  assert.equal(jitteredIntervalMs(base, () => 0), Math.round(base * (1 - AUTO_REFRESH_JITTER_RATIO)), 'rng=0 → 下边界');
  assert.equal(jitteredIntervalMs(base, () => 1), Math.round(base * (1 + AUTO_REFRESH_JITTER_RATIO)), 'rng=1 → 上边界');
  assert.equal(jitteredIntervalMs(0, () => 0.5), 0, 'off（0）原样返回');
  assert.equal(jitteredIntervalMs(-5_000, () => 0.5), -5_000, '非法负值原样返回');
  assert.equal(jitteredIntervalMs(1_000, () => 0), 1000, '抖动结果不小于 1 秒下限');
  for (let i = 0; i < 50; i += 1) {
    const value = jitteredIntervalMs(60_000);
    assert.ok(value >= 48_000 && value <= 72_000, `随机抖动落在 ±20% 内: ${value}`);
  }
});

test('AUTO-08 shuffledIds：集合不变、确定性、空/单元素', () => {
  const ids = ['a', 'b', 'c', 'd', 'e'];
  const once = shuffledIds(ids, () => 0.3);
  assert.equal(once.length, ids.length);
  assert.deepEqual([...once].sort(), [...ids].sort(), '洗牌不增不减元素');
  assert.deepEqual(shuffledIds(ids, () => 0.3), once, '同 rng 序列结果确定');
  assert.notEqual(shuffledIds(ids, Math.random), ids, '默认随机源返回新数组');
  assert.deepEqual(shuffledIds([], Math.random), []);
  assert.deepEqual(shuffledIds(['x'], Math.random), ['x']);
});

test('AUTO-09 新档位 1800/3600 生效；默认配置 900（15 分钟）', async (t) => {
  assert.equal(AUTO_REFRESH_MS[1800], 1_800_000);
  assert.equal(AUTO_REFRESH_MS[3600], 3_600_000);
  assert.equal(DEFAULT_CONFIG.autoRefresh, '900', '新装默认 15 分钟');
  const ctx = await setup(t, { config: { autoRefresh: '1800' } });
  assertJitteredDelay(ctx.timers.pending()[0].delayMs, 1800);
  ctx.fake.state.config.autoRefresh = '3600';
  await ctx.service.configChanged(ctx.fake.host);
  assertJitteredDelay(ctx.timers.pending()[0].delayMs, 3600, '1 小时档位生效');
});

test('AUTO-10 登录失效账号超过复活间隔（含 ±20% 稳定抖动上限）后被探测：models 可达即复活（authExpired 清零 + lastError 清空）', async (t) => {
  const ctx = await setup(t, { config: { autoRefresh: '60' } });
  const b = await ctx.importAccount('uid-revive-1', '可复活号');
  await ctx.service._internals.store.mutateAccounts((all) => {
    all[b.id].authExpired = true;
    // 失败时刻回拨到 9h 前（> AUTH_REVIVE_RETRY_MS 6h × 1.2 抖动上限 7.2h）→ 本轮必允许探测
    all[b.id].lastError = { kind: 'auth', message: 'upstream 401', at: Date.now() - 9 * 3600 * 1000 };
    return { changed: true, value: null };
  });
  ctx.timers.fireNext();
  await waitFor(() => {
    const acc = ctx.service._internals.store.getAccount(b.id);
    return acc?.authExpired === false && acc?.quota?.remain === 750;
  }, 2000);
  const acc = ctx.service._internals.store.getAccount(b.id);
  assert.equal(acc.authExpired, false, 'models 可达即复活并清失效标记');
  assert.equal(acc.lastError, null, '复活后清空最后错误');
});

test('AUTO-11 复活 no-op 回归：先前已被判失效的账号刷新成功后 authExpired 必须翻回 false', async (t) => {
  const ctx = await setup(t, { config: { autoRefresh: 'off' } });
  const b = await ctx.importAccount('uid-revive-2', '手动复活号');
  await ctx.service._internals.store.mutateAccounts((all) => {
    all[b.id].authExpired = true;
    all[b.id].lastError = { kind: 'auth', message: 'upstream 401', at: Date.now() - 3600 * 1000 };
    return { changed: true, value: null };
  });
  const res = await apiCall(ctx.service, 'POST', `/accounts/${b.id}/refresh`, {});
  assert.equal(res.status, 200, JSON.stringify(res.data));
  const acc = ctx.service._internals.store.getAccount(b.id);
  assert.equal(acc.authExpired, false, '手动刷新成功后失效标记翻回 false（原 no-op 写法的回归守卫）');
});

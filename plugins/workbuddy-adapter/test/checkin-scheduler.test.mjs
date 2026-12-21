/* 每日自动签到（v0.2.4）测试分片 A：AC-01 每日自动调度（CK01-01～CK01-10）。
 * 事实来源：01-requirements.md AC-01；06-decision-01.md D-1（窗口内重启 / 重开补跑一次，计入 ≤2、先落账、串行间隔）。
 * 设施：setupCheckin 夹具（虚拟时钟 + 虚拟计时器 + 固定随机源 + 模拟上游），任何用例不真实睡眠。
 * 驱动：ctx.drive(toMs) 先让在途流程在当前虚拟时刻完成，再按到期顺序触发计时器并等待每个在途流程结束。
 * 注意：日界计时器 key='day' 常驻；断言「无自动计时器」一律过滤 key 以 'acct:' 开头的条目。
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import test from 'node:test';
import { setupCheckin, bj, script, TODAY, STATUS_PATH, CLAIM_PATH, flushMicrotasks } from './checkin-fixture.mjs';
import { callGateway } from './helpers.mjs';
import { CHECKIN_LIMITS, CHECKIN_VIEW_FIELDS, dayKeyOf, windowOf } from '../src/checkin.js';

const PREFIX = 'wb-ck-sched-';
const PLUGIN_ROOT = path.resolve(import.meta.dirname, '..');
const NEXT_DAY = '2026-12-22';
const WIN_START = bj(`${TODAY} 08:00`);
const WIN_END = bj(`${TODAY} 10:00`);
const AFTER_WINDOW = bj(`${TODAY} 10:30`);
const NIGHT = bj(`${TODAY} 23:00`);
const ACCOUNT_A = { label: 'ck-A', token: 'ck-tok-a' };

async function accountsOf(ctx) {
  const res = await ctx.api('GET', '/accounts');
  assert.equal(res.status, 200, JSON.stringify(res.data));
  return res.data.items;
}

const acctTimers = (ctx) => ctx.hooks().scheduled().filter((item) => item.key.startsWith('acct:'));
const recordOf = (ctx, id, day = TODAY) => (ctx.readRecords().days[day] || {})[id] || null;
function sortedSchedules(ctx, day = TODAY) {
  return Object.values(ctx.readRecords().days[day] || {})
    .map((record) => record.scheduledAt)
    .filter((value) => value !== null)
    .sort((a, b) => a - b);
}

/** 把某日所有账号的排程时刻改写为指定值后重启（制造「同时到期」或「时刻已过」的恢复场景）。 */
async function forceSchedule(ctx, ids, atMs, day = TODAY) {
  const records = ctx.readRecords();
  for (const id of ids) {
    assert.ok(records.days[day][id], `账号 ${id} 当日无排程记录`);
    records.days[day][id].scheduledAt = atMs;
  }
  fs.writeFileSync(path.join(ctx.dataDir, 'checkin-records.json'), JSON.stringify(records));
  await ctx.restart();
}

/** 包装上游：记录每个签到请求的虚拟时刻与全池并发数（在途流程互不重叠的证明）。 */
function trackFlows(ctx) {
  const tracker = { active: 0, maxActive: 0, requests: [] };
  const original = ctx.backend.httpRequest;
  ctx.backend.httpRequest = async (req) => {
    const pathname = new URL(req.url).pathname;
    if (pathname !== STATUS_PATH && pathname !== CLAIM_PATH) return original(req);
    tracker.active += 1;
    tracker.maxActive = Math.max(tracker.maxActive, tracker.active);
    tracker.requests.push({
      at: ctx.vc.now(),
      token: String(req.headers.authorization || '').replace(/^Bearer\s+/i, ''),
      step: pathname === STATUS_PATH ? 'status' : 'claim',
    });
    try {
      return await original(req);
    } finally {
      tracker.active -= 1;
    }
  };
  return tracker;
}

test('CK01-01 跨过 08:00 生成排期：每账号窗口内恰一个独立随机时刻；当日落盘；重启 / 重载不重随；同 seed 可复现', async (t) => {
  const accounts = [ACCOUNT_A, { label: 'ck-B', token: 'ck-tok-b' }, { label: 'ck-C', token: 'ck-tok-c' }];
  const ctx = await setupCheckin(t, { prefix: PREFIX, accounts });
  const items = await accountsOf(ctx);
  assert.equal(items.length, 3);
  const times = [];
  for (const item of items) {
    assert.equal(item.checkin.status, 'scheduled', '窗口前为已排期');
    assert.equal(item.checkin.attempts, 0);
    const at = new Date(item.checkin.nextAutoAt).getTime();
    assert.ok(at >= WIN_START && at < WIN_END, `时刻须在 [08:00,10:00) 内：${new Date(at).toISOString()}`);
    assert.equal(new Date(item.checkin.scheduledAt).getTime(), at, 'nextAutoAt 与落盘的 scheduledAt 一致');
    assert.equal(recordOf(ctx, item.id).scheduledAt, at, '时刻当日落盘');
    times.push(at);
  }
  assert.equal(new Set(times).size, 3, '各账号时刻独立（互不相同）');
  assert.equal(acctTimers(ctx).length, 3, '每账号恰一个自动计时器');
  const before = sortedSchedules(ctx);
  await ctx.restart();
  assert.deepEqual(sortedSchedules(ctx), before, '重启（同 dataDir）后时刻不变');
  await ctx.service.configChanged(ctx.fake.host);
  assert.deepEqual(sortedSchedules(ctx), before, '重载配置后时刻不变');
  const again = await setupCheckin(t, { prefix: PREFIX, accounts });
  assert.deepEqual(sortedSchedules(again), before, '固定随机源下同 seed 两次构建排期逐值一致');
  assert.equal(ctx.backend.checkinCalls(), 0, '07:00 尚未到窗口：零请求');
});

test('CK01-02 触发按时刻执行；同时到期时串行（全池在途恒 ≤1），相邻流程间隔 ∈ [2000,5000]ms 且同 seed 确定', async (t) => {
  const accounts = [ACCOUNT_A, { label: 'ck-B', token: 'ck-tok-b' }, { label: 'ck-C', token: 'ck-tok-c' }];
  const run = async () => {
    const ctx = await setupCheckin(t, { prefix: PREFIX, accounts });
    const items = await accountsOf(ctx);
    const at = bj(`${TODAY} 08:30`);
    await forceSchedule(ctx, items.map((item) => item.id), at); // 三个账号同一时刻到期
    const tracker = trackFlows(ctx);
    await ctx.drive(at + 60_000);
    const starts = items.map((item) => recordOf(ctx, item.id).at).sort((a, b) => a - b);
    return { ctx, tracker, starts, at };
  };
  const first = await run();
  assert.equal(first.ctx.backend.counts.claim, 3, '三个账号各执行一次');
  assert.equal(first.tracker.maxActive, 1, '同一时刻全池至多 1 个签到流程在途（在途计数无重叠）');
  assert.equal(first.starts[0], first.at, '到点即执行');
  const gaps = [first.starts[1] - first.starts[0], first.starts[2] - first.starts[1]];
  for (const gap of gaps) {
    assert.ok(gap >= CHECKIN_LIMITS.FLOW_GAP_MIN_MS && gap <= CHECKIN_LIMITS.FLOW_GAP_MAX_MS, `相邻流程间隔须在 [2000,5000]ms：${gap}`);
  }
  assert.ok(gaps.some((gap) => gap > CHECKIN_LIMITS.FLOW_GAP_MIN_MS), '间隔为随机值而非固定下限');
  const second = await run();
  assert.deepEqual(
    second.starts.map((value) => value - second.at),
    first.starts.map((value) => value - first.at),
    '固定随机源下间隔确定为同一组值',
  );
  // 首个请求发生时其余账号尚无任何请求（串行而非并发）
  const order = first.tracker.requests.map((item) => item.token);
  assert.equal(new Set(order.slice(0, 2)).size, 1, '首个流程的状态查询与领取连续发生，中间不插入其它账号请求');
});

test('CK01-03 窗口外零请求：早于 08:00 与 10:00 及以后均不发起任何自动签到请求（含状态查询）', async (t) => {
  const early = await setupCheckin(t, { prefix: PREFIX, accounts: [ACCOUNT_A] });
  await early.drive(bj(`${TODAY} 07:59:59`));
  assert.equal(early.backend.checkinCalls(), 0, '07:59:59 之前状态查询与领取均为 0');
  assert.equal((await accountsOf(early))[0].checkin.status, 'scheduled');
  await early.drive(bj(`${TODAY} 08:00`) - 1);
  assert.equal(early.backend.checkinCalls(), 0, '08:00:00 之前仍为 0');
  const late = await setupCheckin(t, { prefix: PREFIX, accounts: [ACCOUNT_A], startMs: bj(`${TODAY} 10:00`) });
  assert.equal((await accountsOf(late))[0].checkin.status, 'none', '窗口结束后才启动：当日无排期');
  assert.equal(acctTimers(late).length, 0);
  await late.drive(NIGHT);
  assert.equal(late.backend.checkinCalls(), 0, '10:00 及以后零请求');
});

test('CK01-04 时区无关：日界与窗口按固定 UTC+8 计算；子进程 TZ=America/Los_Angeles 下排期与触发一致', async (t) => {
  assert.equal(dayKeyOf(bj(`${TODAY} 07:59:59`)), TODAY);
  assert.equal(dayKeyOf(bj(`${TODAY} 23:59:59`)), TODAY);
  assert.equal(dayKeyOf(bj(`${TODAY} 23:59:59`) + 1000), NEXT_DAY, '日界 = 北京时间 00:00');
  const window = windowOf(bj(`${TODAY} 12:00`));
  assert.equal(window.start, WIN_START);
  assert.equal(window.end, WIN_END);
  assert.equal(new Date(WIN_START).toISOString(), `${TODAY}T00:00:00.000Z`, '08:00 北京时间 = 00:00 UTC');
  for (const [clock, inside] of [['07:59:59', false], ['08:00', true], ['09:59:59', true], ['10:00', false]]) {
    const ms = bj(`${TODAY} ${clock}`);
    assert.equal(ms >= window.start && ms < window.end, inside, clock);
  }
  // 进程级验证：node 运行时改 TZ 需在进程启动前设置 → 子进程
  const fixtureUrl = new URL('./checkin-fixture.mjs', import.meta.url).href;
  const childCode = `
    import fs from 'node:fs';
    import { setupCheckin, bj } from ${JSON.stringify(fixtureUrl)};
    const ctx = await setupCheckin(null, { prefix: ${JSON.stringify(PREFIX)} + 'tz-', accounts: [{ label: 'ck-A', token: 'ck-tok-a' }] });
    const items = (await ctx.api('GET', '/accounts')).data.items;
    const at = new Date(items[0].checkin.nextAutoAt).getTime();
    await ctx.drive(bj('${TODAY} 10:30'));
    const out = { tz: process.env.TZ, offsetHours: new Date().getTimezoneOffset() / -60, inWindow: at >= bj('${TODAY} 08:00') && at < bj('${TODAY} 10:00'), claims: ctx.backend.counts.claim };
    ctx.service.deactivate();
    fs.rmSync(ctx.dataDir, { recursive: true, force: true });
    console.log(JSON.stringify(out));
    process.exit(0);
  `;
  for (const tz of ['America/Los_Angeles', 'UTC']) {
    const child = spawnSync(process.execPath, ['--input-type=module', '-e', childCode], {
      cwd: PLUGIN_ROOT,
      env: { ...process.env, TZ: tz },
      encoding: 'utf8',
      timeout: 60_000,
    });
    assert.equal(child.status, 0, `子进程 TZ=${tz} 失败：${child.stderr}`);
    const out = JSON.parse(child.stdout.trim().split('\n').pop());
    assert.equal(out.tz, tz);
    assert.equal(out.inWindow, true, `TZ=${tz} 排期仍在窗口内`);
    assert.equal(out.claims, 1, `TZ=${tz} 窗口内执行一次`);
  }
  void t;
});

test('CK01-05 先落账再发请求：上游收到首个请求的瞬间，当日尝试记录已持久化（pending、attempts=1、结果未写）', async (t) => {
  let observed = null;
  let observedAt = 0;
  const ctx = await setupCheckin(t, { prefix: PREFIX, accounts: [ACCOUNT_A] });
  const id = (await accountsOf(ctx))[0].id;
  ctx.backend.setScripts('ck-tok-a', {
    status: () => {
      // 模拟上游收到状态查询的瞬间：读记录文件
      observed = JSON.parse(fs.readFileSync(path.join(ctx.dataDir, 'checkin-records.json'), 'utf8')).days[TODAY][id];
      observedAt = ctx.vc.now();
      return script.status();
    },
    claim: script.claim({ credit: 3 }),
  });
  await ctx.drive(AFTER_WINDOW);
  assert.ok(observed, '状态查询发生时当日记录已存在');
  assert.equal(observed.pending, true, '已落账、结果未出');
  assert.equal(observed.status, 'running');
  assert.equal(observed.autoAttempts, 1);
  assert.ok(observed.at <= observedAt, '记录时间不晚于首个请求');
  assert.equal(observed.credits, null, '结果尚未写入');
  assert.equal(ctx.backend.counts.claim, 1);
  assert.equal(recordOf(ctx, id).pending, false, '流程结束后结果落账');
});

test('CK01-06 在途崩溃重启：请求已发出、结果未落账 → 重启后当日不再自动领取、显示结果未确认；次日恢复', async (t) => {
  const ctx = await setupCheckin(t, { prefix: PREFIX, accounts: [ACCOUNT_A] });
  const id = (await accountsOf(ctx))[0].id;
  ctx.backend.setScripts('ck-tok-a', { claim: script.hang() });
  await ctx.drive(bj(`${TODAY} 09:59`));
  assert.equal(ctx.backend.counts.claim, 1);
  assert.ok(ctx.hooks().inFlight(), '流程仍挂在领取请求上');
  assert.equal(recordOf(ctx, id).pending, true, '已落账未出结果');
  await ctx.restart(); // 模拟「请求已发出、结果未落账」时进程被终止并重启
  assert.equal(acctTimers(ctx).length, 0, '当日不再有自动计时器');
  let view = (await accountsOf(ctx))[0].checkin;
  assert.equal(view.status, 'unconfirmed', '页面显示结果未确认');
  assert.equal(view.nextAutoAt, null);
  assert.equal(view.attempts, 1);
  await ctx.drive(NIGHT);
  assert.equal(ctx.backend.counts.claim, 1, '当日不再自动发起领取');
  assert.equal(ctx.backend.counts.status, 1, '也不再发状态查询');
  // 次日恢复
  ctx.backend.setScripts('ck-tok-a', { claim: script.claim({ credit: 5 }) });
  await ctx.drive(bj(`${NEXT_DAY} 10:30`));
  assert.equal(ctx.backend.counts.claim, 2, '次日正常执行一次');
  view = (await accountsOf(ctx))[0].checkin;
  assert.equal(view.status, 'success');
  assert.equal(view.credits, 5);
  assert.equal(view.prevAt, null, '前一日为未确认，不进入「上次」摘要');
});

test('CK01-07a 窗口内重启恢复（时刻未到）：按原随机时刻执行，不提前也不重新随机', async (t) => {
  const ctx = await setupCheckin(t, { prefix: PREFIX, accounts: [ACCOUNT_A] });
  const id = (await accountsOf(ctx))[0].id;
  const scheduledAt = recordOf(ctx, id).scheduledAt;
  assert.ok(scheduledAt > bj(`${TODAY} 07:30`));
  let claimAt = null;
  ctx.backend.setScripts('ck-tok-a', {
    claim: () => {
      claimAt = ctx.vc.now();
      return script.claim({ credit: 1 });
    },
  });
  ctx.vc.advanceTo(bj(`${TODAY} 07:30`));
  await ctx.restart();
  assert.equal(recordOf(ctx, id).scheduledAt, scheduledAt, '原时刻保留');
  await ctx.drive(AFTER_WINDOW);
  assert.equal(claimAt, scheduledAt, '恰在原时刻执行');
  assert.equal(ctx.backend.counts.claim, 1);
});

test('CK01-07b 窗口内重启恢复（时刻已过且当日未尝试）：补跑一次，计入 ≤2、先落账', async (t) => {
  const ctx = await setupCheckin(t, { prefix: PREFIX, accounts: [ACCOUNT_A] });
  const id = (await accountsOf(ctx))[0].id;
  await forceSchedule(ctx, [id], bj(`${TODAY} 08:30`));
  let pendingAtRequest = null;
  let claimAt = null;
  ctx.backend.setScripts('ck-tok-a', {
    status: () => {
      pendingAtRequest = recordOf(ctx, id).pending;
      return script.status();
    },
    claim: () => {
      claimAt = ctx.vc.now();
      return script.claim({ credit: 1 });
    },
  });
  // 模拟停机跨过原时刻：先停用（进程退出），再把时钟推进到 09:00，然后重启
  ctx.service.deactivate();
  ctx.vc.advanceTo(bj(`${TODAY} 09:00`)); // 原时刻 08:30 已过
  await ctx.restart();
  assert.equal(acctTimers(ctx).length, 1, '重启即为已过时刻排入补跑');
  await ctx.drive(bj(`${TODAY} 09:05`));
  assert.ok(claimAt !== null && claimAt >= bj(`${TODAY} 09:00`) && claimAt < bj(`${TODAY} 09:00`) + CHECKIN_LIMITS.CATCHUP_DELAY_MAX_MS + 1000, '重启后数秒内补跑');
  assert.equal(pendingAtRequest, true, '补跑同样先落账再发请求');
  const record = recordOf(ctx, id);
  assert.equal(record.autoAttempts, 1, '补跑计入当日 ≤2 次');
  assert.equal(record.pending, false);
  await ctx.drive(NIGHT);
  assert.equal(ctx.backend.counts.claim, 1, '补跑一次后当日不再发');
});

test('CK01-07c 窗口内重启恢复（瞬时失败且次数未用尽）：按原 retryAt 续试一次，总计 ≤2', async (t) => {
  const ctx = await setupCheckin(t, { prefix: PREFIX, accounts: [ACCOUNT_A] });
  const id = (await accountsOf(ctx))[0].id;
  const retryAt = { value: null };
  ctx.backend.setScripts('ck-tok-a', {
    claim: ({ index }) => {
      if (index === 0) return script.hostError('network_denied', '出站请求超时');
      retryAt.value = ctx.vc.now();
      return script.claim({ credit: 2 });
    },
  });
  const scheduledAt = recordOf(ctx, id).scheduledAt;
  await ctx.drive(scheduledAt + 1000);
  const record = recordOf(ctx, id);
  assert.equal(record.autoAttempts, 1);
  assert.equal(record.status, 'transient');
  assert.ok(record.retryAt > ctx.vc.now(), '重试时刻在退避之后');
  await ctx.restart(); // 仍在 retryAt 之前
  const timers = acctTimers(ctx);
  assert.equal(timers.length, 1, '重试计时器按落盘的 retryAt 恢复');
  assert.equal(timers[0].fire, record.retryAt);
  await ctx.drive(record.retryAt + 1000);
  assert.equal(ctx.backend.counts.claim, 2);
  assert.equal(retryAt.value, record.retryAt, '恰在原 retryAt 重试');
  const after = recordOf(ctx, id);
  assert.equal(after.autoAttempts, 2, '总计 ≤2 次');
  assert.equal(after.status, 'success');
  assert.equal(after.retryAt, null);
});

test('CK01-07d 窗口内重启恢复（已有终态或未确认）：不再发', async (t) => {
  const success = await setupCheckin(t, { prefix: PREFIX, accounts: [ACCOUNT_A] });
  const successId = (await accountsOf(success))[0].id;
  const successAt = recordOf(success, successId).scheduledAt;
  await success.drive(successAt + 1000);
  assert.equal(success.backend.counts.claim, 1);
  await success.restart();
  assert.equal(acctTimers(success).length, 0, '已有成功结果：无自动计时器');
  await success.drive(AFTER_WINDOW);
  assert.equal(success.backend.checkinCalls(), 2, '状态 + 领取各一次，重启后零新增');

  const unconfirmed = await setupCheckin(t, { prefix: PREFIX, accounts: [ACCOUNT_A] });
  unconfirmed.backend.setScripts('ck-tok-a', {
    status: [script.status(), script.status()],
    claim: script.json(200, { code: 10001, msg: 'unknown' }),
  });
  const unconfirmedId = (await accountsOf(unconfirmed))[0].id;
  const unconfirmedAt = recordOf(unconfirmed, unconfirmedId).scheduledAt;
  await unconfirmed.drive(unconfirmedAt + 1000);
  assert.equal((await accountsOf(unconfirmed))[0].checkin.status, 'unconfirmed');
  const calls = unconfirmed.backend.checkinCalls();
  await unconfirmed.restart();
  assert.equal(acctTimers(unconfirmed).length, 0, '未确认：无自动计时器');
  await unconfirmed.drive(AFTER_WINDOW);
  assert.equal(unconfirmed.backend.checkinCalls(), calls, '重启后零新增');
});

test('CK01-08 窗口后重启：时钟已过 10:00 重启 → 当日零新增请求；次日窗口正常执行', async (t) => {
  const ctx = await setupCheckin(t, { prefix: PREFIX, accounts: [ACCOUNT_A] });
  const id = (await accountsOf(ctx))[0].id;
  await forceSchedule(ctx, [id], bj(`${TODAY} 08:30`));
  ctx.vc.advanceTo(bj(`${TODAY} 10:30`));
  await ctx.restart();
  assert.equal(acctTimers(ctx).length, 0, '窗口已过：不排补跑');
  await ctx.drive(NIGHT);
  assert.equal(ctx.backend.checkinCalls(), 0, '当日零请求');
  assert.equal((await accountsOf(ctx))[0].checkin.status, 'none');
  await ctx.drive(bj(`${NEXT_DAY} 10:30`));
  assert.equal(ctx.backend.counts.claim, 1, '次日窗口正常执行一次');
  assert.equal(recordOf(ctx, id, NEXT_DAY).autoAttempts, 1);
});

test('CK01-09a 开关关闭 → 未触发排期取消、零自动请求；窗口内重开 → 补跑一次', async (t) => {
  const ctx = await setupCheckin(t, { prefix: PREFIX, accounts: [ACCOUNT_A] });
  const id = (await accountsOf(ctx))[0].id;
  ctx.vc.advanceTo(bj(`${TODAY} 07:30`));
  const off = await ctx.api('PUT', '/checkin/settings', { autoCheckinEnabled: false });
  assert.equal(off.status, 200, JSON.stringify(off.data));
  assert.equal(acctTimers(ctx).length, 0, '未触发的当日排期已取消');
  assert.equal((await ctx.api('GET', '/meta')).data.checkin.autoEnabled, false);
  let view = (await accountsOf(ctx))[0].checkin;
  assert.equal(view.status, 'none');
  assert.equal(view.skipReason, 'auto_disabled');
  assert.equal(view.nextAutoAt, null);
  await ctx.drive(bj(`${TODAY} 08:40`));
  assert.equal(ctx.backend.checkinCalls(), 0, '关闭期间零自动请求');
  const on = await ctx.api('PUT', '/checkin/settings', { autoCheckinEnabled: true });
  assert.equal(on.status, 200);
  assert.ok(acctTimers(ctx).length >= 1, '窗口内重开：排入补跑');
  await ctx.drive(bj(`${TODAY} 09:00`));
  assert.equal(ctx.backend.counts.claim, 1, '补跑一次');
  assert.equal(recordOf(ctx, id).autoAttempts, 1, '计入当日次数');
  view = (await accountsOf(ctx))[0].checkin;
  assert.equal(view.status, 'success');
});

test('CK01-09b 开关窗口外重开 → 当日零请求，次日正常；开关状态经数据文件在重启后保持', async (t) => {
  const ctx = await setupCheckin(t, { prefix: PREFIX, accounts: [ACCOUNT_A] });
  ctx.vc.advanceTo(bj(`${TODAY} 07:30`));
  await ctx.api('PUT', '/checkin/settings', { autoCheckinEnabled: false });
  ctx.vc.advanceTo(AFTER_WINDOW);
  await ctx.restart();
  assert.equal((await ctx.api('GET', '/meta')).data.checkin.autoEnabled, false, '关闭状态重启后保持');
  const on = await ctx.api('PUT', '/checkin/settings', { autoCheckinEnabled: true });
  assert.equal(on.status, 200);
  assert.equal(acctTimers(ctx).length, 0, '已过窗口：当日不排');
  await ctx.drive(NIGHT);
  assert.equal(ctx.backend.checkinCalls(), 0, '当日零请求');
  await ctx.drive(bj(`${NEXT_DAY} 10:30`));
  assert.equal(ctx.backend.counts.claim, 1, '次日正常');
});

test('CK01-09c 进行中的流程允许完成并落账：在途时关闭开关，不再有新的自动流程', async (t) => {
  const ctx = await setupCheckin(t, { prefix: PREFIX, accounts: [ACCOUNT_A, { label: 'ck-B', token: 'ck-tok-b' }] });
  const ids = (await accountsOf(ctx)).map((item) => item.id);
  ctx.backend.setScripts('ck-tok-a', { claim: script.hold('ck-off') });
  ctx.backend.setScripts('ck-tok-b', { claim: script.claim({ credit: 1 }) });
  await forceSchedule(ctx, ids, bj(`${TODAY} 08:30`));
  ctx.vc.advanceTo(bj(`${TODAY} 08:30`)); // 两个账号同时到期；首个流程挂在领取上
  await flushMicrotasks(4);
  assert.equal(ctx.backend.counts.claim, 1);
  assert.ok(ctx.hooks().inFlight(), '首个流程在途');
  const off = await ctx.api('PUT', '/checkin/settings', { autoCheckinEnabled: false });
  assert.equal(off.status, 200);
  assert.equal(acctTimers(ctx).length, 0, '计时器全部清除');
  ctx.backend.release('ck-off', script.claim({ credit: 7 }));
  await ctx.hooks().idle();
  await ctx.drive(NIGHT);
  assert.equal(ctx.backend.counts.claim, 1, '排队中的第二个自动流程被取消，不再有新的请求');
  const record = recordOf(ctx, ids.find((id) => recordOf(ctx, id).autoAttempts === 1));
  assert.equal(record.pending, false, '在途流程完成并落账');
  assert.equal(record.status, 'success');
  assert.equal(record.credits, 7);
});

test('CK01-10 停用插件：deactivate 后零请求、无残留计时器、无未处理拒绝', async (t) => {
  const ctx = await setupCheckin(t, { prefix: PREFIX, accounts: [ACCOUNT_A, { label: 'ck-B', token: 'ck-tok-b' }] });
  // 让一个流程挂在请求上再停用：停用后在途请求的回调不得写盘、不得发起新请求
  ctx.backend.setScripts('ck-tok-a', { claim: script.hang() });
  const ids = (await accountsOf(ctx)).map((item) => item.id);
  await forceSchedule(ctx, ids, bj(`${TODAY} 08:30`));
  ctx.vc.advanceTo(bj(`${TODAY} 08:30`));
  await flushMicrotasks(4);
  assert.ok(ctx.hooks().inFlight(), '有流程在途');
  const unhandled = [];
  const listener = (reason) => unhandled.push(reason);
  process.on('unhandledRejection', listener);
  t.after(() => process.off('unhandledRejection', listener));
  const callsBefore = ctx.backend.checkinCalls();
  ctx.service.deactivate();
  assert.equal(ctx.hooks().timerCount(), 0, '无残留计时器');
  assert.equal(ctx.vc.pendingCount(), 0, '虚拟计时器表为空');
  assert.equal(ctx.hooks().inFlight(), null, '互斥与进行中标志已清');
  ctx.vc.advanceTo(bj(`${NEXT_DAY} 10:30`)); // 跨过全部剩余时刻与次日窗口
  await flushMicrotasks(4);
  assert.equal(ctx.backend.checkinCalls(), callsBefore, '停用后零新增请求');
  assert.equal(ctx.readRecords().days[TODAY][ids[0]].pending, true, '在途结果未落盘（停留为未确认，次日恢复）');
  assert.equal(acctTimers(ctx).length, 0);
  assert.deepEqual(unhandled, [], '无未处理拒绝');
});

test('CK01-S1（返工整改，T-05）日界计时器回调：剪枝写盘抛错 → 不外抛 / 无未处理拒绝、节流告警、后续访问 fail-closed、/v1/models 仍可服务、恢复后自愈', async (t) => {
  const unhandled = [];
  const onUnhandled = (reason) => unhandled.push(reason);
  process.on('unhandledRejection', onUnhandled);
  t.after(() => process.off('unhandledRejection', onUnhandled));
  const ctx = await setupCheckin(t, { prefix: PREFIX, accounts: [ACCOUNT_A] });
  const id = (await accountsOf(ctx))[0].id;
  // 视图字段白名单唯一事实来源在 src/checkin.js（返工必修 2：constants.js 过期常量已下线）
  const view = (await accountsOf(ctx))[0].checkin;
  assert.deepEqual(Object.keys(view).sort(), [...CHECKIN_VIEW_FIELDS].sort(), '账号视图 checkin 键集 == CHECKIN_VIEW_FIELDS');
  assert.equal(JSON.stringify(view).includes('failKind'), false, '不再是过期字段表');
  // 写入一条 2026-12-19 的记录：启动（12-21）时仍在保留窗口内，跨到 12-22 日界时成为可剪枝的旧日 → 日界回调必须写盘
  const records = ctx.readRecords();
  records.days['2026-12-19'] = {
    [id]: {
      day: '2026-12-19',
      scheduledAt: null,
      autoAttempts: 1,
      manualAttempts: 0,
      status: 'success',
      pending: false,
      at: bj('2026-12-19 08:30'),
      bizCode: 0,
      httpStatus: 200,
      credits: 5,
      creditDelayed: false,
      retryAt: null,
      trigger: 'auto',
    },
  };
  fs.writeFileSync(path.join(ctx.dataDir, 'checkin-records.json'), JSON.stringify(records));
  await ctx.restart();
  assert.ok(ctx.readRecords().days['2026-12-19'], '启动时旧日记录仍在保留窗口内（尚未触发剪枝写盘）');
  // 注入写盘故障（仅签到记录文件；accounts.json / api-keys.json 不受影响）
  const store = ctx.service._internals.store;
  const originalWrite = store.writeCheckinRecords;
  let writeAttempts = 0;
  store.writeCheckinRecords = () => {
    writeAttempts += 1;
    throw Object.assign(new Error('simulated ENOSPC'), { code: 'ENOSPC' });
  };
  await assert.doesNotReject(() => ctx.drive(bj(`${NEXT_DAY} 00:00:05`)), '日界回调不得把写盘异常抛到计时器之外');
  assert.ok(writeAttempts >= 1, '日界剪枝确实尝试了写盘');
  assert.deepEqual(unhandled, [], '无未处理拒绝');
  assert.equal(ctx.hooks().recordsCorrupt(), false, '剪枝失败不把记录标记为损坏（内存记录仍有效）');
  assert.ok(ctx.fake.state.logs.some((entry) => entry.level === 'warn' && entry.message === 'checkin records prune failed'), '节流告警');
  // 后续访问 fail-closed：写盘仍失败 → 手动 500 storage_corrupt（错误体不带内部原因）、零上游；自动到窗口也不发
  ctx.vc.advanceTo(ctx.vc.now() + 3000);
  const manual = await ctx.api('POST', `/accounts/${id}/checkin`, {});
  assert.equal(manual.status, 500);
  assert.equal(manual.data.error.code, 'storage_corrupt');
  assert.deepEqual(Object.keys(manual.data.error).sort(), ['accountId', 'code', 'message'], '错误体只含白名单字段（accountId / code / message）');
  assert.equal(JSON.stringify(manual.data.error).includes('ENOSPC'), false, '错误体不带内部原因（cause 不外泄）');
  await ctx.drive(bj(`${NEXT_DAY} 10:30`));
  assert.equal(ctx.backend.checkinCalls(), 0, '写盘故障期间零上游请求');
  assert.equal((await accountsOf(ctx))[0].checkin.status, 'none');
  assert.equal((await ctx.api('GET', '/meta')).status, 200);
  // 网关数据面仍可服务
  await store.mutateAccounts((all) => {
    for (const account of Object.values(all)) {
      account.models = [{ id: 'ck-model' }];
      if (!Number.isFinite(account.quota?.remain)) account.quota = { total: 1000, remain: 800, updatedAt: new Date(ctx.vc.now()).toISOString() };
    }
    return { changed: true, value: null };
  });
  const keyRes = await ctx.api('POST', '/keys', { label: 'ck-key' });
  assert.equal(keyRes.status, 200);
  const models = await callGateway(ctx.service, { method: 'GET', path: '/v1/models', headers: { authorization: `Bearer ${keyRes.data.key}` } }, {});
  assert.equal(models.status, 200, `/v1/models 仍可服务：${models.raw}`);
  assert.ok(Array.isArray(models.body?.data) && models.body.data.some((item) => item.id === 'ck-model'), `/v1/models 返回模型清单：${models.raw}`);
  // 恢复写盘 → 下次排程时剪枝自愈，签到恢复
  store.writeCheckinRecords = originalWrite;
  await ctx.api('PUT', '/checkin/settings', { autoCheckinEnabled: false });
  await ctx.api('PUT', '/checkin/settings', { autoCheckinEnabled: true }); // 触发 plan → prune
  assert.equal(ctx.readRecords().days['2026-12-19'], undefined, '恢复后旧日记录被剪枝');
  ctx.vc.advanceTo(ctx.vc.now() + 3000);
  const recovered = await ctx.api('POST', `/accounts/${id}/checkin`, {});
  assert.equal(recovered.status, 200);
  assert.equal(recovered.data.checkin.status, 'success', '恢复后手动签到正常');
  assert.deepEqual(unhandled, []);
});

/* 每日自动签到（v0.2.4）测试分片 B：AC-02 业务码处理（CK02-01～CK02-H4，另加补充 CK02-S1/S2）。
 * 事实来源：01-requirements.md AC-02 表 + 4 条硬规则；06-decision-02.md D-4（裸 403 = 受限类，不置 authExpired）；
 * 06-decision-03.md D-10②（页面文案 = chip + 行内明细，字段断言见本文件，文案样式属分片 D）。
 * 设施：setupCheckin 夹具（虚拟时钟 + 固定随机源 + 模拟上游），不真实睡眠；「当日后续请求数」
 * 一律用自动流程（ctx.drive 推进窗口）验证；手动入口用于 noop / 再试语义。每个用例独立 ctx（wb-ck-biz- 前缀）。
 */
import assert from 'node:assert/strict';
import test from 'node:test';
import { setupCheckin, bj, script, TODAY, STATUS_PATH, CLAIM_PATH } from './checkin-fixture.mjs';
import { assertNoSecretsInValue } from './helpers.mjs';
import {
  CHECKIN_KINDS,
  CHECKIN_LIMITS,
  classifyClaimResponse,
  classifyHostError,
  classifyStatusResponse,
  classifyRereadResponse,
  dayKeyOf,
  extractCredits,
  isManualTerminalKind,
  isRetryableKind,
  viewStatusOf,
} from '../src/checkin.js';

const PREFIX = 'wb-ck-biz-';
const ACCOUNTS = [{ label: 'ck-A', token: 'ck-tok-a', realm: 'cn', enterpriseId: '', expiresIn: 86400 }];
const TOKEN = 'ck-tok-a';
const WINDOW_END = bj(`${TODAY} 10:30`); // 窗口 [08:00,10:00) 已整体越过
const LATE_DAY = bj(`${TODAY} 23:00`); // 当日稍后（仍在参考日内，未跨日）

// ---------- 小工具 ----------

async function accountIdOf(ctx) {
  const res = await ctx.api('GET', '/accounts');
  assert.equal(res.status, 200);
  assert.ok(Array.isArray(res.data.items) && res.data.items.length >= 1, '夹具账号未导入');
  return res.data.items[0].id;
}

async function checkinViewOf(ctx, id) {
  const res = await ctx.api('GET', '/accounts');
  assert.equal(res.status, 200);
  const view = res.data.items.find((item) => item.id === id)?.checkin;
  assert.ok(view, `账号 ${id} 缺少 checkin 视图字段`);
  return view;
}

/** 签到不得改动的网关侧账号字段（CK05-01 口径的快照比较）。 */
const SNAPSHOT_FIELDS = ['stats', 'errCount', 'errWindowStart', 'lastError', 'lastUsedAt', 'lastPickedAt'];

function assertFieldsUnchanged(before, after, fields = SNAPSHOT_FIELDS, label = '') {
  for (const field of fields) {
    assert.deepStrictEqual(after[field], before[field], `${label}签到流程改变了账号字段 ${field}`);
  }
}

function countsSnapshot(ctx) {
  return { ...ctx.backend.counts };
}

function assertCountsEqual(before, ctx, label = '') {
  assert.deepEqual(ctx.backend.counts, before, `${label}上游请求计数发生变化`);
}

/** 手动终态（D-3）：200 返回现状 + noop:true + 零上游请求。 */
async function expectManualNoop(ctx, id, expectedStatus, label = '') {
  const before = countsSnapshot(ctx);
  const res = await ctx.api('POST', `/accounts/${id}/checkin`);
  assert.equal(res.status, 200, `${label}手动签到应 200`);
  assert.equal(res.data.noop, true, `${label}手动签到应返回 noop:true`);
  assert.equal(res.data.checkin.status, expectedStatus, `${label}noop 视图状态不符`);
  assertCountsEqual(before, ctx, `${label}noop 手动签到产生了上游请求`);
  return res;
}

/** 递归收集对象树中某键的全部取值（「不写死 100」结构化扫描用）。 */
function collectKeyValues(value, key, out = []) {
  if (Array.isArray(value)) {
    for (const item of value) collectKeyValues(item, key, out);
    return out;
  }
  if (value && typeof value === 'object') {
    for (const [k, v] of Object.entries(value)) {
      if (k === key) out.push(v);
      collectKeyValues(v, key, out);
    }
  }
  return out;
}

/** 硬规则 2：全链路（视图 / 日志 / 记录文件）任何 credits 字段都不得出现写死的 100。 */
function assertNoHardcoded100(...values) {
  for (const value of values) {
    for (const credits of collectKeyValues(value, 'credits')) {
      assert.notEqual(credits, 100, '出现写死积分 100（硬规则 2）');
    }
    const text = JSON.stringify(value);
    assert.doesNotMatch(text, /"credits"\s*:\s*100(?!\d)/, 'JSON 文本中出现写死积分 100（硬规则 2）');
  }
}

/** 捕获某签到步骤每次调用的虚拟时刻（两次调用时刻差 = 实际退避时长）。 */
function capturingStep(ctx, step, makeScript) {
  const times = [];
  const fn = ({ index }) => {
    times.push(ctx.vc.now());
    return makeScript(index);
  };
  return { times, scripts: { [step]: fn } };
}

/** 自动流程瞬时限次通用断言：两次尝试、退避 ∈ [60s,180s]、终态 detail。 */
function assertRetryBackoff(times, label = '') {
  assert.equal(times.length, 2, `${label}自动尝试次数应为 2`);
  const gap = times[1] - times[0];
  assert.ok(gap >= CHECKIN_LIMITS.RETRY_BACKOFF_MIN_MS, `${label}退避 ${gap}ms 不足下限 60s（绝不立即重试）`);
  assert.ok(gap <= CHECKIN_LIMITS.RETRY_BACKOFF_MAX_MS, `${label}退避 ${gap}ms 超过上限 180s`);
  assert.equal(dayKeyOf(times[0]), TODAY, `${label}首次尝试不在参考日`);
  assert.equal(dayKeyOf(times[1]), TODAY, `${label}重试跨日`);
  return gap;
}

// ---------- AC-02 表 12 行 + 三分支 ----------

test('CK02-01 状态查询 active=false → 活动未开放；当日零后续请求；不计失败不告警', async (t) => {
  const ctx = await setupCheckin(t, { prefix: PREFIX, accounts: ACCOUNTS });
  const id = await accountIdOf(ctx);
  const before = ctx.rawAccount(id);
  ctx.backend.setScripts(TOKEN, { status: script.inactive() });
  await ctx.drive(WINDOW_END);
  const view = await checkinViewOf(ctx, id);
  assert.equal(view.status, 'activity_inactive');
  assert.notEqual(view.status, 'failed', '活动未开放不得归为失败');
  assert.equal(view.detail, CHECKIN_KINDS.ACTIVITY_INACTIVE);
  assert.equal(ctx.backend.counts.status, 1, '当日应恰有 1 次状态查询');
  assert.equal(ctx.backend.counts.claim, 0, '活动未开放不得领取');
  assert.equal(ctx.backend.counts.balance, 0);
  assert.ok(ctx.backend.calls[0].url.endsWith(STATUS_PATH), '首次请求应为状态查询端点');
  assertFieldsUnchanged(before, ctx.rawAccount(id), SNAPSHOT_FIELDS, '活动未开放 ');
  // drive 到当日稍后：请求计数定格
  await ctx.drive(LATE_DAY);
  assert.equal(ctx.backend.counts.status, 1);
  assert.equal(ctx.backend.counts.claim, 0);
  // 日志：流程结束为 info（预期内非成功终态，不告警）
  const finished = ctx.fake.state.logs.filter((entry) => entry.message === 'checkin flow finished');
  assert.equal(finished.length, 1);
  assert.equal(finished[0].level, 'info', '活动未开放应为 info 级别');
  assert.equal(finished[0].meta.kind, 'activity_inactive');
  assert.ok(ctx.fake.state.logs.every((entry) => entry.level !== 'warn'), '活动未开放不应产生 warn 日志');
});

test('CK02-02 状态查询 today_checked_in=true → 已签短路：零领取、积分为空不虚构', async (t) => {
  const ctx = await setupCheckin(t, { prefix: PREFIX, accounts: ACCOUNTS });
  const id = await accountIdOf(ctx);
  ctx.backend.setScripts(TOKEN, { status: script.already() });
  await ctx.drive(WINDOW_END);
  const view = await checkinViewOf(ctx, id);
  assert.equal(view.status, 'success');
  assert.equal(view.detail, CHECKIN_KINDS.ALREADY);
  assert.equal(view.credits, null, '已签短路的积分必须为空（不虚构、不写死 100）');
  assert.equal(view.creditDelayed, false);
  assert.equal(ctx.backend.counts.claim, 0, '状态已签不得发领取');
  assert.equal(ctx.backend.counts.status, 1);
  await ctx.drive(LATE_DAY);
  assert.equal(ctx.backend.counts.claim, 0);
  assertNoHardcoded100((await ctx.api('GET', '/accounts')).data, ctx.fake.state.logs, ctx.readRecords());
});

test('CK02-03a 领取 code=0 + credit=88 → 成功 +88；当日不再发；余额同步恰一次', async (t) => {
  const ctx = await setupCheckin(t, { prefix: PREFIX, accounts: ACCOUNTS });
  const id = await accountIdOf(ctx);
  ctx.backend.setScripts(TOKEN, { claim: script.claim({ credit: 88 }) });
  await ctx.drive(WINDOW_END);
  const view = await checkinViewOf(ctx, id);
  assert.equal(view.status, 'success');
  assert.equal(view.credits, 88);
  assert.equal(view.bizCode, 0);
  assert.equal(view.creditDelayed, false);
  assert.equal(ctx.backend.counts.balance, 1, '成功后应恰好一次余额同步');
  assert.equal(ctx.backend.counts.claim, 1);
  await ctx.drive(LATE_DAY);
  assert.equal(ctx.backend.counts.claim, 1);
  assert.equal(ctx.backend.counts.status, 1);
  assert.equal(ctx.backend.counts.balance, 1, '当日不再有请求');
  await expectManualNoop(ctx, id, 'success', '成功后手动 ');
});

test('CK02-03b credit=0 → 回退 daily_credit+bonus_credit 之和', async (t) => {
  const ctx = await setupCheckin(t, { prefix: PREFIX, accounts: ACCOUNTS });
  const id = await accountIdOf(ctx);
  ctx.backend.setScripts(TOKEN, { claim: script.claim({ credit: 0, daily_credit: 60, bonus_credit: 28 }) });
  await ctx.drive(WINDOW_END);
  const view = await checkinViewOf(ctx, id);
  assert.equal(view.status, 'success');
  assert.equal(view.credits, 88, '应展示 60+28=88');
  assert.equal(ctx.backend.counts.balance, 1);
});

test('CK02-03c 积分字段全缺 → 已签到且积分为空；全链路无写死 100', async (t) => {
  for (const [name, claimScript] of [
    ['无任何积分字段', script.claim({ code: 0, credit: undefined })],
    ['credit=0 且无 daily/bonus', script.claim({ code: 0, credit: 0 })],
  ]) {
    const ctx = await setupCheckin(t, { prefix: PREFIX, accounts: ACCOUNTS });
    const id = await accountIdOf(ctx);
    ctx.backend.setScripts(TOKEN, { claim: claimScript });
    await ctx.drive(WINDOW_END);
    const view = await checkinViewOf(ctx, id);
    assert.equal(view.status, 'success', name);
    assert.equal(view.credits, null, `${name}：积分必须为空`);
    assert.equal(view.detail, 'success', name);
    const accountsRes = await ctx.api('GET', '/accounts');
    const dayRecord = ctx.readRecords().days[TODAY]?.[id];
    assert.ok(dayRecord, '当日记录应存在');
    assert.notEqual(dayRecord.credits, 100, name);
    assert.equal(dayRecord.status, 'success', name);
    assertNoHardcoded100(accountsRes.data, ctx.fake.state.logs, ctx.readRecords());
    await ctx.drive(LATE_DAY);
    assert.equal(ctx.backend.counts.balance, 1, name);
  }
});

test('CK02-03d credit_delayed=true → 已签到 · 待入账（含 creditDelayed 变体）', async (t) => {
  for (const [name, fields] of [
    ['credit_delayed 蛇形', { credit: 50, credit_delayed: true }],
    ['creditDelayed 驼峰', { credit: 50, creditDelayed: true }],
  ]) {
    const ctx = await setupCheckin(t, { prefix: PREFIX, accounts: ACCOUNTS });
    const id = await accountIdOf(ctx);
    ctx.backend.setScripts(TOKEN, { claim: script.claim(fields) });
    await ctx.drive(WINDOW_END);
    const view = await checkinViewOf(ctx, id);
    assert.equal(view.status, 'success_delayed', name);
    assert.equal(view.creditDelayed, true, name);
    assert.equal(view.credits, 50, name);
    assert.equal(view.detail, 'success', name);
    assert.equal(viewStatusOf(CHECKIN_KINDS.SUCCESS, true), 'success_delayed', '纯函数 viewStatusOf 待入账映射');
  }
});

test('CK02-03e 成功后推进到 23:00 → 余额同步不叠加、领取不重发、手动 noop 零请求', async (t) => {
  const ctx = await setupCheckin(t, { prefix: PREFIX, accounts: ACCOUNTS });
  const id = await accountIdOf(ctx);
  ctx.backend.setScripts(TOKEN, { claim: script.claim({ credit: 66 }) });
  await ctx.drive(WINDOW_END);
  assert.equal(ctx.backend.counts.balance, 1);
  assert.equal(ctx.backend.counts.claim, 1);
  await ctx.drive(LATE_DAY);
  assert.equal(ctx.backend.counts.balance, 1, '重复成功不得叠加余额同步');
  assert.equal(ctx.backend.counts.claim, 1);
  await expectManualNoop(ctx, id, 'success', '重复成功手动 ');
  assert.equal(ctx.backend.counts.balance, 1);
});

test('CK02-04 领取 code=1001 → 已签完成态；当日停发；再手动 noop 零请求', async (t) => {
  const ctx = await setupCheckin(t, { prefix: PREFIX, accounts: ACCOUNTS });
  const id = await accountIdOf(ctx);
  ctx.backend.setScripts(TOKEN, { claim: script.claim({ code: 1001 }) });
  await ctx.drive(WINDOW_END);
  const view = await checkinViewOf(ctx, id);
  assert.equal(view.status, 'success', '1001 是完成态，非失败');
  assert.equal(view.detail, CHECKIN_KINDS.ALREADY);
  assert.equal(view.credits, null);
  assert.equal(view.bizCode, 1001);
  assert.equal(ctx.backend.counts.claim, 1);
  assert.ok(ctx.backend.callsOf('claim')[0].url.endsWith(CLAIM_PATH), '领取请求应命中领取端点');
  await ctx.drive(LATE_DAY);
  assert.equal(ctx.backend.counts.claim, 1);
  assert.equal(ctx.backend.counts.status, 1);
  await expectManualNoop(ctx, id, 'success', '1001 后手动 ');
  assert.equal(isManualTerminalKind(CHECKIN_KINDS.ALREADY), true, '纯函数：1001 属手动终态');
});

test('CK02-05 领取 code=1002 → 无资格；当日定格；再手动 noop', async (t) => {
  const ctx = await setupCheckin(t, { prefix: PREFIX, accounts: ACCOUNTS });
  const id = await accountIdOf(ctx);
  ctx.backend.setScripts(TOKEN, { claim: script.claim({ code: 1002 }) });
  await ctx.drive(WINDOW_END);
  const view = await checkinViewOf(ctx, id);
  assert.equal(view.status, 'not_eligible');
  assert.equal(view.detail, CHECKIN_KINDS.NOT_ELIGIBLE);
  assert.equal(view.bizCode, 1002);
  await ctx.drive(LATE_DAY);
  assert.equal(ctx.backend.counts.claim, 1, '无资格当日请求定格');
  await expectManualNoop(ctx, id, 'not_eligible', '1002 后手动 ');
  assert.equal(isManualTerminalKind(CHECKIN_KINDS.NOT_ELIGIBLE), true);
});

test('CK02-06 领取 code=1003 → 活动结束；drive(23:00) 请求定格', async (t) => {
  const ctx = await setupCheckin(t, { prefix: PREFIX, accounts: ACCOUNTS });
  const id = await accountIdOf(ctx);
  ctx.backend.setScripts(TOKEN, { claim: script.claim({ code: 1003 }) });
  await ctx.drive(WINDOW_END);
  const view = await checkinViewOf(ctx, id);
  assert.equal(view.status, 'activity_ended');
  assert.equal(view.detail, CHECKIN_KINDS.ACTIVITY_ENDED);
  assert.equal(view.bizCode, 1003);
  await ctx.drive(LATE_DAY);
  assert.equal(ctx.backend.counts.claim, 1, '活动结束当天停发');
  assert.equal(ctx.backend.counts.status, 1);
});

test('CK02-07a 10001 + HTTP 400 + 企业文案 → 企业账号不支持；当日停发', async (t) => {
  const ctx = await setupCheckin(t, { prefix: PREFIX, accounts: ACCOUNTS });
  const id = await accountIdOf(ctx);
  ctx.backend.setScripts(TOKEN, { claim: script.json(400, { code: 10001, msg: '企业账号不支持该操作' }) });
  await ctx.drive(WINDOW_END);
  const view = await checkinViewOf(ctx, id);
  assert.equal(view.status, 'enterprise_unsupported');
  assert.equal(view.detail, CHECKIN_KINDS.ENTERPRISE_UNSUPPORTED);
  assert.equal(view.bizCode, 10001);
  assert.equal(view.httpStatus, 400);
  await ctx.drive(LATE_DAY);
  assert.equal(ctx.backend.counts.claim, 1, '企业拒绝当天停发');
});

test('CK02-07b 10001 + HTTP 500 → 瞬时；自动退避后重试一次、attempts 最终 ≤2', async (t) => {
  const ctx = await setupCheckin(t, { prefix: PREFIX, accounts: ACCOUNTS });
  const id = await accountIdOf(ctx);
  const { times, scripts } = capturingStep(ctx, 'claim', () => script.json(500, { code: 10001, msg: '系统繁忙，请稍后重试' }));
  ctx.backend.setScripts(TOKEN, scripts);
  await ctx.drive(bj(`${TODAY} 12:00`));
  const view = await checkinViewOf(ctx, id);
  assert.equal(view.status, 'failed');
  assert.equal(view.detail, CHECKIN_KINDS.TRANSIENT);
  assert.equal(view.httpStatus, 500);
  assert.equal(view.bizCode, 10001);
  assert.equal(view.attempts, 2, '自动尝试应恰为 2（≤ 上限）');
  assert.equal(ctx.backend.counts.claim, 2);
  assert.equal(ctx.backend.counts.status, 2);
  assertRetryBackoff(times, '10001 瞬时 ');
  await ctx.drive(LATE_DAY);
  assert.equal(ctx.backend.counts.claim, 2, '两次瞬时后当日无第 3 次请求');
});

test('CK02-07c-1 10001 其它形态 + 回读已签 → 记已签', async (t) => {
  const ctx = await setupCheckin(t, { prefix: PREFIX, accounts: ACCOUNTS });
  const id = await accountIdOf(ctx);
  ctx.backend.setScripts(TOKEN, {
    status: [script.status(), script.already()],
    claim: script.json(200, { code: 10001, msg: '今天已签到，请明天再来' }),
  });
  await ctx.drive(WINDOW_END);
  const view = await checkinViewOf(ctx, id);
  assert.equal(view.status, 'success');
  assert.equal(view.detail, CHECKIN_KINDS.ALREADY);
  assert.equal(ctx.backend.counts.status, 2, '状态查询 + 回读各一次');
  assert.equal(ctx.backend.counts.claim, 1);
  assert.equal(view.credits, null);
});

test('CK02-07c-2 回读未签 → 未确认；当日计数定格；再手动可重试', async (t) => {
  const ctx = await setupCheckin(t, { prefix: PREFIX, accounts: ACCOUNTS });
  const id = await accountIdOf(ctx);
  ctx.backend.setScripts(TOKEN, {
    status: [script.status(), script.status()],
    claim: script.json(200, { code: 10001, msg: '操作异常' }),
  });
  await ctx.drive(WINDOW_END);
  const view = await checkinViewOf(ctx, id);
  assert.equal(view.status, 'unconfirmed');
  assert.equal(view.detail, CHECKIN_KINDS.UNCONFIRMED);
  assert.equal(ctx.backend.counts.status, 2);
  assert.equal(ctx.backend.counts.claim, 1);
  assert.equal(view.attempts, 1);
  await ctx.drive(LATE_DAY);
  assert.equal(ctx.backend.counts.status, 2, '未确认当日不再自动发（计数定格）');
  assert.equal(ctx.backend.counts.claim, 1);
  // 再手动可重试（未确认不是手动终态）
  const res = await ctx.api('POST', `/accounts/${id}/checkin`);
  assert.equal(res.status, 200);
  assert.equal(res.data.noop, false, '未确认允许手动再试');
  assert.equal(res.data.checkin.status, 'unconfirmed', '回读仍未签 → 再次未确认');
  assert.equal(ctx.backend.counts.status, 4, '手动流程：状态 + 回读各一次');
  assert.equal(ctx.backend.counts.claim, 2);
  const view2 = await checkinViewOf(ctx, id);
  assert.equal(view2.manualAttempts, 1, '手动尝试计数 +1，不占自动限次');
});

test('CK02-07c-3 回读请求本身失败 → 仍按未确认', async (t) => {
  const ctx = await setupCheckin(t, { prefix: PREFIX, accounts: ACCOUNTS });
  const id = await accountIdOf(ctx);
  ctx.backend.setScripts(TOKEN, {
    status: [script.status(), script.hostError('network_denied', '出站请求超时')],
    claim: script.json(200, { code: 10001, msg: '操作异常' }),
  });
  await ctx.drive(WINDOW_END);
  const view = await checkinViewOf(ctx, id);
  assert.equal(view.status, 'unconfirmed', '回读失败按未确认处理');
  assert.equal(view.detail, CHECKIN_KINDS.UNCONFIRMED);
  assert.equal(ctx.backend.counts.status, 2);
  assert.equal(ctx.backend.counts.claim, 1);
});

test('CK02-08 领取 code=14001 → 失败（额度类）；不重试；不触发网关额度冷却', async (t) => {
  const ctx = await setupCheckin(t, { prefix: PREFIX, accounts: ACCOUNTS });
  const id = await accountIdOf(ctx);
  ctx.backend.setScripts(TOKEN, { claim: script.claim({ code: 14001 }) });
  await ctx.drive(WINDOW_END);
  const view = await checkinViewOf(ctx, id);
  assert.equal(view.status, 'failed');
  assert.equal(view.detail, CHECKIN_KINDS.BIZ_FAILED);
  assert.equal(view.bizCode, 14001);
  await ctx.drive(LATE_DAY);
  assert.equal(ctx.backend.counts.claim, 1, '14001 不重试');
  const raw = ctx.rawAccount(id);
  assert.equal(raw.cooldown.until, 0, '不得触发网关额度冷却');
  assert.equal(raw.cooldown.kind, '');
  assert.equal(raw.authExpired, false);
});

// ---------- 行 9（D-4：仅 401 / 登录类业务码 / 登录类文案置 authExpired；裸 403 = 受限类） ----------

test('CK02-09 HTTP 401/403 与登录类业务码：需重新授权 vs 裸 403 受限（D-4）', async (t) => {
  const cases = [
    { name: 'HTTP 401', claim: script.json(401, { code: 401, msg: 'invalid token' }), auth: true, httpStatus: 401 },
    { name: '裸 HTTP 403（无登录类文案）', claim: script.json(403, { code: 403, msg: 'forbidden' }), auth: false, httpStatus: 403 },
    { name: 'HTTP 403 + 登录类文案', claim: script.json(403, { code: 403, msg: 'invalid token' }), auth: true, httpStatus: 403 },
    { name: '登录类业务码 40100', claim: script.json(200, { code: 40100, msg: 'request illegal' }), auth: true, httpStatus: 200 },
  ];
  for (const item of cases) {
    const ctx = await setupCheckin(t, { prefix: PREFIX, accounts: ACCOUNTS });
    const id = await accountIdOf(ctx);
    const before = ctx.rawAccount(id);
    ctx.backend.setScripts(TOKEN, { claim: item.claim });
    const res = await ctx.api('POST', `/accounts/${id}/checkin`);
    assert.equal(res.status, 200, item.name);
    const view = res.data.checkin;
    const raw = ctx.rawAccount(id);
    if (item.auth) {
      assert.equal(view.status, 'auth_expired', item.name);
      assert.equal(view.detail, CHECKIN_KINDS.AUTH_EXPIRED, item.name);
      assert.equal(view.httpStatus, item.httpStatus, item.name);
      assert.equal(raw.authExpired, true, `${item.name} 应置 authExpired`);
      assert.equal(raw.cooldown.kind, 'auth', item.name);
      assert.equal(raw.cooldown.until - raw.cooldown.setAt, 300000, `${item.name} 冷却时长应与对话接口 AUTH 口径一致（300s）`);
      assert.equal(ctx.backend.counts.refresh, 0, `${item.name} 无「401 → 刷新 → 重试」序列`);
    } else {
      assert.equal(view.status, 'failed', `${item.name} 裸 403 按失败呈现（D-4）`);
      assert.equal(view.detail, CHECKIN_KINDS.RESTRICTED, item.name);
      assert.equal(view.httpStatus, 403, item.name);
      assert.equal(raw.authExpired, false, `${item.name} 裸 403 绝不置 authExpired`);
      assert.equal(raw.cooldown.until, 0, `${item.name} 裸 403 不加网关冷却`);
      assert.equal(raw.cooldown.kind, '', item.name);
    }
    assertFieldsUnchanged(before, raw, SNAPSHOT_FIELDS, `${item.name} `);
  }
});

// ---------- 行 10 / 行 11：限流与瞬时 ----------

test('CK02-10a 429 + Retry-After=120 → 恰按 120s 退避后重试一次并成功', async (t) => {
  const ctx = await setupCheckin(t, { prefix: PREFIX, accounts: ACCOUNTS });
  const id = await accountIdOf(ctx);
  const beforeCooldown = ctx.rawAccount(id).cooldown;
  const { times, scripts } = capturingStep(ctx, 'claim', (index) =>
    index === 0 ? script.json(429, { code: 429, msg: 'too many' }, { 'retry-after': '120' }) : script.claim({ credit: 7 }),
  );
  ctx.backend.setScripts(TOKEN, scripts);
  await ctx.drive(bj(`${TODAY} 11:00`));
  const gap = assertRetryBackoff(times, '429+Retry-After ');
  assert.ok(gap >= 120000, `重试应发生在 ≥120s 之后（实际 ${gap}ms）`);
  const view = await checkinViewOf(ctx, id);
  assert.equal(view.status, 'success', '重试后最终成功');
  assert.equal(view.credits, 7);
  assert.equal(view.attempts, 2);
  assert.equal(ctx.backend.counts.claim, 2);
  assert.equal(ctx.backend.counts.balance, 1);
  assert.deepStrictEqual(ctx.rawAccount(id).cooldown, beforeCooldown, '429 不得触发网关冷却');
});

test('CK02-10b 429 无/非法 Retry-After → 默认退避 ∈ [60,180]s，绝不立即重试，不触发网关冷却', async (t) => {
  assert.equal(isRetryableKind(CHECKIN_KINDS.RATE_LIMITED), true, '纯函数：限流属可自动重试类');
  const variants = [
    { name: '无 retry-after 头', headers: {} },
    { name: "retry-after: '0'", headers: { 'retry-after': '0' } },
    { name: "retry-after: '-5'", headers: { 'retry-after': '-5' } },
    { name: "retry-after: 'garbage'", headers: { 'retry-after': 'garbage' } },
  ];
  for (const variant of variants) {
    const ctx = await setupCheckin(t, { prefix: PREFIX, accounts: ACCOUNTS });
    const id = await accountIdOf(ctx);
    const beforeCooldown = ctx.rawAccount(id).cooldown;
    const { times, scripts } = capturingStep(ctx, 'claim', () => script.json(429, { code: 429, msg: 'too many' }, variant.headers));
    ctx.backend.setScripts(TOKEN, scripts);
    await ctx.drive(bj(`${TODAY} 12:00`));
    assertRetryBackoff(times, `${variant.name} `);
    const view = await checkinViewOf(ctx, id);
    assert.equal(view.detail, CHECKIN_KINDS.RATE_LIMITED, variant.name);
    assert.equal(view.status, 'failed', variant.name);
    assert.equal(view.attempts, 2, variant.name);
    assert.deepStrictEqual(ctx.rawAccount(id).cooldown, beforeCooldown, `${variant.name} 不得触发网关冷却`);
    await ctx.drive(LATE_DAY);
    assert.equal(ctx.backend.counts.claim, 2, `${variant.name} 当日无第 3 次请求`);
  }
});

test('CK02-11 网络错误 / 超时 / HTTP 5xx → 瞬时；自动退避后重试一次', async (t) => {
  const variants = [
    { name: '宿主超时（network_denied+出站请求超时）', step: 'status', make: () => script.hostError('network_denied', '出站请求超时') },
    { name: 'HTTP 503', step: 'claim', make: () => script.json(503, { code: 503, msg: 'unavailable' }) },
    { name: '网络错误（network_denied+无法连接）', step: 'status', make: () => script.hostError('network_denied', '无法连接上游服务') },
  ];
  for (const variant of variants) {
    const ctx = await setupCheckin(t, { prefix: PREFIX, accounts: ACCOUNTS });
    const id = await accountIdOf(ctx);
    const { times, scripts } = capturingStep(ctx, variant.step, variant.make);
    ctx.backend.setScripts(TOKEN, scripts);
    await ctx.drive(bj(`${TODAY} 12:00`));
    assertRetryBackoff(times, `${variant.name} `);
    const view = await checkinViewOf(ctx, id);
    assert.equal(view.detail, CHECKIN_KINDS.TRANSIENT, variant.name);
    assert.equal(view.status, 'failed', variant.name);
    assert.equal(view.attempts, 2, variant.name);
    assert.equal(ctx.backend.counts.claim, variant.step === 'claim' ? 2 : 0, variant.name);
    assert.equal(ctx.backend.counts.status, 2, variant.name);
    await ctx.drive(LATE_DAY);
    const recount = countsSnapshot(ctx);
    assert.equal(recount.claim + recount.status, variant.step === 'claim' ? 4 : 2, `${variant.name} 两次后当日停发`);
  }
});

// ---------- 行 12：未知业务码不猜测、不重试 ----------

async function expectUnknownBizCode(t, code, label) {
  const ctx = await setupCheckin(t, { prefix: PREFIX, accounts: ACCOUNTS });
  const id = await accountIdOf(ctx);
  ctx.backend.setScripts(TOKEN, { claim: script.claim({ code }) });
  await ctx.drive(WINDOW_END);
  const view = await checkinViewOf(ctx, id);
  assert.equal(view.status, 'failed', label);
  assert.equal(view.detail, CHECKIN_KINDS.BIZ_FAILED, label);
  assert.equal(view.bizCode, code, label);
  assert.equal(view.credits, null, label);
  await ctx.drive(LATE_DAY);
  assert.equal(ctx.backend.counts.claim, 1, `${label} 未知码不重试`);
  const raw = ctx.rawAccount(id);
  assert.equal(raw.cooldown.until, 0, `${label} 未知码不触发网关冷却`);
  assert.equal(raw.authExpired, false, label);
  return { ctx, id, view };
}

test('CK02-12a 领取 code=10000 → 未知 biz_failed，不重试', async (t) => {
  const { view } = await expectUnknownBizCode(t, 10000, 'CK02-12a');
  assert.equal(isRetryableKind(view.detail), false, '纯函数：biz_failed 不属可自动重试类');
});

test('CK02-12b 领取 code=41000 → 未知不猜测语义，不重试', async (t) => {
  await expectUnknownBizCode(t, 41000, 'CK02-12b');
});

test('CK02-12c 领取 code=40901 → 未知不重试', async (t) => {
  await expectUnknownBizCode(t, 40901, 'CK02-12c');
});

test('CK02-12d 领取 code=11140 → 未知不重试（「账号受限」醒目提示属分片 D，此处断言类别与码）', async (t) => {
  await expectUnknownBizCode(t, 11140, 'CK02-12d');
});

test('CK02-12e 渠道拦截码 11128：数字与字符串双态均未知不重试', async (t) => {
  for (const [name, code] of [
    ['数字形态', 11128],
    ['字符串形态 "11128"', '11128'],
  ]) {
    const ctx = await setupCheckin(t, { prefix: PREFIX, accounts: ACCOUNTS });
    const id = await accountIdOf(ctx);
    ctx.backend.setScripts(TOKEN, { claim: script.claim({ code }) });
    await ctx.drive(WINDOW_END);
    const view = await checkinViewOf(ctx, id);
    assert.equal(view.status, 'failed', name);
    assert.equal(view.detail, CHECKIN_KINDS.BIZ_FAILED, name);
    assert.equal(view.bizCode, 11128, `${name} 字符串码应归一为数字`);
    await ctx.drive(LATE_DAY);
    assert.equal(ctx.backend.counts.claim, 1, `${name} 不重试`);
  }
});

// ---------- 硬规则 ----------

test('CK02-H1 硬规则 1：14001+已签文案仍失败；10001 无回读佐证绝不记已签（含字符串双态）', async (t) => {
  // 服务级反例 a：14001 + msg 含「今日已签到」
  {
    const ctx = await setupCheckin(t, { prefix: PREFIX, accounts: ACCOUNTS });
    const id = await accountIdOf(ctx);
    ctx.backend.setScripts(TOKEN, { claim: script.claim({ code: 14001, msg: '今日已签到' }) });
    await ctx.drive(WINDOW_END);
    const view = await checkinViewOf(ctx, id);
    assert.equal(view.detail, CHECKIN_KINDS.BIZ_FAILED, '14001 一律按失败，文案不得改判');
    assert.notEqual(view.detail, CHECKIN_KINDS.ALREADY);
    assert.notEqual(view.status, 'success');
  }
  // 服务级反例 b：10001（200 无企业文案）+ 回读未签 → 未确认，绝非 success
  {
    const ctx = await setupCheckin(t, { prefix: PREFIX, accounts: ACCOUNTS });
    const id = await accountIdOf(ctx);
    ctx.backend.setScripts(TOKEN, { claim: script.json(200, { code: 10001 }) });
    await ctx.drive(WINDOW_END);
    const view = await checkinViewOf(ctx, id);
    assert.equal(view.status, 'unconfirmed', '10001 无已签佐证只能未确认');
    assert.notEqual(view.status, 'success');
  }
  // 纯函数穷举：14001 永不 already/success；10001 单独出现永不判已签；字符串双态一致
  const claim = (json) => classifyClaimResponse({ status: 200, headers: {}, json, parseOk: true }, { nowMs: bj(`${TODAY} 08:00`) });
  for (const code of [14001, '14001']) {
    const outcome = claim({ code });
    assert.equal(outcome.kind, CHECKIN_KINDS.BIZ_FAILED, `code=${String(code)} 必须归类 biz_failed`);
    assert.notEqual(outcome.kind, CHECKIN_KINDS.ALREADY);
    assert.notEqual(outcome.kind, CHECKIN_KINDS.SUCCESS);
    assert.equal(outcome.bizCode, 14001, `code=${String(code)} 字符串双态归一`);
  }
  for (const code of [10001, '10001']) {
    const outcome = claim({ code });
    assert.equal(outcome.kind, 'reread', `code=${String(code)} 单独出现必须走回读，不得直接判已签`);
    assert.notEqual(outcome.kind, CHECKIN_KINDS.ALREADY);
    assert.notEqual(outcome.kind, CHECKIN_KINDS.SUCCESS);
  }
  // 佐证面穷举：即使回读为真，14001 依旧失败（领取权威 + 硬规则 1）
  const reread = classifyRereadResponse({ status: 200, headers: {}, json: { code: 0, data: { today_checked_in: true } }, parseOk: true });
  assert.equal(reread.kind, CHECKIN_KINDS.ALREADY);
});

test('CK02-H2 硬规则 2：积分取值链矩阵（优先 credit → daily+bonus → 空）+ 全链路无写死 100', async (t) => {
  const cases = [
    [{ data: { credit: 88 } }, 88, false, '本次 credit 优先'],
    [{ data: { today_credit: 45 } }, 45, false, 'today_credit 回退'],
    [{ data: { daily_credit: 60, bonus_credit: 28 } }, 88, false, '每日分+加成分之和'],
    [{ data: {} }, null, false, '都没有 → 空'],
    [{ data: { credit: -5 } }, null, false, '负数 → 空'],
    [{ data: { credit: Number.NaN } }, null, false, 'NaN → 空'],
    [{ data: { credit: '88' } }, null, false, '字符串数字不采信'],
    [{ data: { credit: 1e7 } }, null, false, '超过 MAX_CREDITS 上限 → 空'],
    [{ data: { credit: CHECKIN_LIMITS.MAX_CREDITS } }, CHECKIN_LIMITS.MAX_CREDITS, false, '上限值可采信'],
    [{ data: { credit: 50, credit_delayed: true } }, 50, true, '蛇形待入账标记'],
    [{ data: { credit: 50, creditDelayed: true } }, 50, true, '驼峰待入账标记'],
    [{ data: { credit: 0, daily_credit: 0, bonus_credit: 0 } }, null, false, '全 0 → 空'],
  ];
  for (const [json, credits, delayed, name] of cases) {
    const outcome = extractCredits(json);
    assert.equal(outcome.credits, credits, name);
    assert.equal(outcome.creditDelayed, delayed, name);
  }
  // 服务级复用（03a/03b/03c 口径）：成功链路积分如实展示，全链路无 100
  const ctx = await setupCheckin(t, { prefix: PREFIX, accounts: ACCOUNTS });
  const id = await accountIdOf(ctx);
  ctx.backend.setScripts(TOKEN, { claim: script.claim({ code: 0, credit: undefined }) });
  await ctx.drive(WINDOW_END);
  const view = await checkinViewOf(ctx, id);
  assert.equal(view.status, 'success');
  assert.equal(view.credits, null, '无积分字段 → 空（不虚构）');
  assertNoHardcoded100((await ctx.api('GET', '/accounts')).data, ctx.fake.state.logs, ctx.readRecords());
  // 03a/03b 口径复述：88 两例（已在 CK02-03a/03b 服务级覆盖，此处以纯函数复述取值链）
  assert.equal(extractCredits({ data: { credit: 88 } }).credits, 88, '03a 口径');
  assert.equal(extractCredits({ data: { credit: 0, daily_credit: 60, bonus_credit: 28 } }).credits, 88, '03b 口径');
});

test('CK02-H3 硬规则 3：领取权威——状态未签 + 领取 1001 → 已签；领取 code=0 → success', async (t) => {
  // 服务级：状态查询未签（滞后/不可靠）+ 领取 code=1001 → 已签完成态
  const ctx = await setupCheckin(t, { prefix: PREFIX, accounts: ACCOUNTS });
  const id = await accountIdOf(ctx);
  ctx.backend.setScripts(TOKEN, { claim: script.claim({ code: 1001 }) });
  const res = await ctx.api('POST', `/accounts/${id}/checkin`);
  assert.equal(res.status, 200);
  assert.equal(res.data.checkin.status, 'success', '领取权威：状态未签不影响 1001 记已签');
  assert.equal(res.data.checkin.detail, CHECKIN_KINDS.ALREADY);
  assert.equal(ctx.backend.counts.claim, 1, '状态未签必须发领取（状态只作短路）');
  // 纯函数：状态已签 → 短路 already；若仍领取且 code=0 → success（领取权威）
  const statusOutcome = classifyStatusResponse(
    { status: 200, headers: {}, json: { code: 0, data: { active: true, today_checked_in: true } }, parseOk: true },
    { nowMs: bj(`${TODAY} 08:00`) },
  );
  assert.equal(statusOutcome.kind, CHECKIN_KINDS.ALREADY, '状态已签仅作短路');
  const claimOutcome = classifyClaimResponse(
    { status: 200, headers: {}, json: { code: 0, data: { credit: 5 } }, parseOk: true },
    { nowMs: bj(`${TODAY} 08:00`) },
  );
  assert.equal(claimOutcome.kind, CHECKIN_KINDS.SUCCESS, '领取 code=0 权威记成功');
  assert.equal(claimOutcome.credits, 5);
});

test('CK02-H4 硬规则 4：响应 / 日志 / 记录只含脱敏摘要与业务码，无上游原文与凭据', async (t) => {
  const ctx = await setupCheckin(t, { prefix: PREFIX, accounts: ACCOUNTS });
  const id = await accountIdOf(ctx);
  const msgMark = 'SECRET-MSG-wbckh4-7041';
  const requestIdMark = 'SECRET-REQ-wbckh4';
  const activityMark = 'SECRET-ACT-wbckh4-8891';
  ctx.backend.setScripts(TOKEN, {
    claim: script.json(200, {
      code: 0,
      msg: msgMark,
      requestId: requestIdMark,
      data: { credit: 5, activity_name: activityMark },
    }),
  });
  const res = await ctx.api('POST', `/accounts/${id}/checkin`);
  assert.equal(res.status, 200);
  const accountsRes = await ctx.api('GET', '/accounts');
  const surfaces = {
    签到响应: JSON.stringify(res.data),
    账号列表响应: JSON.stringify(accountsRes.data),
    插件日志: JSON.stringify(ctx.fake.state.logs),
    记录文件文本: ctx.readFile('checkin-records.json'),
  };
  for (const [surface, text] of Object.entries(surfaces)) {
    for (const mark of [msgMark, requestIdMark, activityMark]) {
      assert.ok(!text.includes(mark), `${surface} 泄露上游原文标记 ${mark}`);
    }
  }
  assertNoSecretsInValue([res.data, accountsRes.data, ctx.fake.state.logs, ctx.readRecords()], ctx.secrets);
  // 业务结果保留：脱敏摘要 + 业务码 + 积分
  const view = res.data.checkin;
  assert.equal(view.status, 'success');
  assert.equal(view.bizCode, 0);
  assert.equal(view.credits, 5);
  const dayRecord = ctx.readRecords().days[TODAY]?.[id];
  assert.equal(dayRecord.status, 'success');
  assert.equal(dayRecord.bizCode, 0);
});

// ---------- 补充用例（编号 CK02-S1 / CK02-S2，超出 test-plan 28 编号之外的加固） ----------

test('CK02-S1（补充）2xx 但响应体不可解析 → 回读为真记已签 / 为假记未确认', async (t) => {
  for (const [name, rereadScripts, expected] of [
    ['回读为真 → 已签', { status: [script.status(), script.already()] }, CHECKIN_KINDS.ALREADY],
    ['回读为假 → 未确认', { status: [script.status(), script.status()] }, CHECKIN_KINDS.UNCONFIRMED],
  ]) {
    const ctx = await setupCheckin(t, { prefix: PREFIX, accounts: ACCOUNTS });
    const id = await accountIdOf(ctx);
    ctx.backend.setScripts(TOKEN, { ...rereadScripts, claim: script.garbage() });
    await ctx.drive(WINDOW_END);
    const view = await checkinViewOf(ctx, id);
    assert.equal(view.status, expected === CHECKIN_KINDS.ALREADY ? 'success' : 'unconfirmed', name);
    assert.equal(view.detail, expected, name);
    assert.equal(ctx.backend.counts.status, 2, `${name} 状态 + 回读各一次`);
    assert.equal(ctx.backend.counts.claim, 1, name);
    // 纯函数口径：不可解析（parseOk=false）的 2xx 回读 → 未确认
    const pure = classifyRereadResponse({ status: 200, headers: {}, json: null, parseOk: false });
    assert.equal(pure.kind, CHECKIN_KINDS.UNCONFIRMED, name);
  }
});

test('CK02-S2（补充）宿主策略拒绝 → host_denied；authExpired 不变、当日不重试', async (t) => {
  // 纯函数口径
  assert.equal(classifyHostError({ code: 'permission_denied', message: '宿主策略拒绝' }).kind, CHECKIN_KINDS.HOST_DENIED);
  assert.equal(classifyHostError({ code: 'network_denied', message: '禁止访问内网地址' }).kind, CHECKIN_KINDS.HOST_DENIED);
  assert.equal(classifyHostError({ code: 'network_denied', message: '出站请求超时' }).kind, CHECKIN_KINDS.TRANSIENT);
  assert.equal(classifyHostError({ code: 'rate_limited', message: '' }).kind, CHECKIN_KINDS.RATE_LIMITED);
  const variants = [
    { name: 'permission_denied', step: 'claim', make: () => script.hostError('permission_denied', '宿主策略拒绝出站') },
    { name: 'network_denied + 内网文案', step: 'status', make: () => script.hostError('network_denied', '禁止访问内网地址') },
  ];
  for (const variant of variants) {
    const ctx = await setupCheckin(t, { prefix: PREFIX, accounts: ACCOUNTS });
    const id = await accountIdOf(ctx);
    const before = ctx.rawAccount(id);
    const { scripts } = capturingStep(ctx, variant.step, variant.make);
    ctx.backend.setScripts(TOKEN, scripts);
    await ctx.drive(WINDOW_END);
    const view = await checkinViewOf(ctx, id);
    assert.equal(view.status, 'failed', variant.name);
    assert.equal(view.detail, CHECKIN_KINDS.HOST_DENIED, variant.name);
    assert.equal(ctx.rawAccount(id).authExpired, false, `${variant.name} 不得误置 authExpired`);
    assertFieldsUnchanged(before, ctx.rawAccount(id), SNAPSHOT_FIELDS, `${variant.name} `);
    await ctx.drive(LATE_DAY);
    assert.equal(ctx.backend.counts.status, 1, `${variant.name} 当日不重试`);
    assert.equal(ctx.backend.counts.claim, variant.step === 'claim' ? 1 : 0, variant.name);
  }
});

test('CK02-07a-2（返工补充）分类顺序取舍：400+10001+企业文案（含 unauthorized）→ 企业不支持；无企业文案 → 登录失效；401/403/5xx 仍最优先', async (t) => {
  // 顺序：HTTP 401/403 → 429 → 5xx → 行 7a（400 + 10001 + 企业文案，文档化的特定形态）→ 登录类业务码 / 文案词表 → 其余业务码
  // 取舍依据：D-4 的目标是避免误踢健康账号；词表命中只是启发式，特定且证据为 A 级的 7a 形态优先于它；HTTP 401/403 是无歧义的登录态信号，仍最优先。
  const cases = [
    // [token, 领取响应, 期望类别, 期望 authExpired]
    ['ck-o1', script.json(400, { code: 10001, msg: '企业账号不支持该操作 unauthorized' }), CHECKIN_KINDS.ENTERPRISE_UNSUPPORTED, false],
    ['ck-o2', script.json(400, { code: 10001, msg: 'unauthorized' }), CHECKIN_KINDS.AUTH_EXPIRED, true],
    ['ck-o3', script.json(400, { code: 10001, msg: '企业账号不支持该操作 invalid token' }), CHECKIN_KINDS.ENTERPRISE_UNSUPPORTED, false],
    ['ck-o4', script.json(403, { code: 10001, msg: '企业账号不支持该操作' }), CHECKIN_KINDS.RESTRICTED, false],
    ['ck-o5', script.json(500, { code: 10001, msg: '企业账号不支持该操作 unauthorized' }), CHECKIN_KINDS.TRANSIENT, false],
    ['ck-o6', script.json(401, { code: 10001, msg: '企业账号不支持该操作' }), CHECKIN_KINDS.AUTH_EXPIRED, true],
  ];
  // 纯函数层
  for (const [, res, kind] of cases) {
    const outcome = classifyClaimResponse({ status: res.status, headers: res.headers, json: res.body, parseOk: true });
    assert.equal(outcome.kind, kind, `纯函数：HTTP ${res.status} + ${JSON.stringify(res.body)} 应为 ${kind}，实际 ${outcome.kind}`);
  }
  // 服务级：同时验证是否写 authExpired（误踢健康账号的后果）
  const ctx = await setupCheckin(t, { prefix: PREFIX, accounts: cases.map(([token]) => ({ label: `ck-${token}`, token })) });
  for (const [token, res] of cases) ctx.backend.setScripts(token, { claim: res });
  const items = (await ctx.api('GET', '/accounts')).data.items;
  for (const [index, [token, , kind, expectExpired]] of cases.entries()) {
    const id = items.find((item) => item.label === `ck-${token}`)?.id;
    assert.ok(id, token);
    const res = await ctx.api('POST', `/accounts/${id}/checkin`, {});
    assert.equal(res.status, 200, token);
    assert.equal(res.data.checkin.detail, kind, `${token}：${res.data.checkin.status}/${res.data.checkin.detail}`);
    assert.equal(ctx.rawAccount(id).authExpired, expectExpired, `${token}：authExpired 应为 ${expectExpired}`);
    if (expectExpired) assert.equal(res.data.checkin.status, 'auth_expired');
    else assert.notEqual(res.data.checkin.status, 'auth_expired', `${token}：不得置需重新授权`);
    ctx.vc.advanceTo(ctx.vc.now() + 3000);
  }
  assert.equal(ctx.backend.headerProblems.length, 0);
});

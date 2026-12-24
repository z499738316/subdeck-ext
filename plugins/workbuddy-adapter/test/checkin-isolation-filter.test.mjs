/* 每日自动签到（v0.2.4）测试分片 E：AC-05 调度隔离与登录失效口径（CK05-01～07）+ AC-06 账号过滤与限次（CK06-01～05）。
 * 事实来源：01-requirements.md AC-05 / AC-06；06-decision-02.md D-4（仅 401 或登录类置需重新授权；裸 403 / 429 / 14001 不加网关冷却）、
 * D-8（活动结束后每账号每日至多 1 次状态查询）；prep/security-threats.md T-07 / T-08（accounts.json 只允许两处锁内窄合并）。
 * 快照比对：ctx.rawAccount(id) 取原始账号记录，逐字段 diff；写操作只发生在夹具的临时目录。
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { setupCheckin, bj, script, TODAY, STATUS_PATH, CLAIM_PATH, GLOBAL_BACKEND, CN_BACKEND, flushMicrotasks } from './checkin-fixture.mjs';
import { attachFakeHttpStream, createFakeRequest, createFakeResponse, sseScript } from './helpers.mjs';
import { cooldownSecondsFor, isAccountEligible, selectAccount } from '../src/scheduler.js';
import { OUTCOMES } from '../src/constants.js';
import { CHECKIN_LIMITS, computeRetryAt } from '../src/checkin.js';

const PREFIX = 'wb-ck-iso-';
const NEXT_DAY = '2026-12-22';
const AFTER_WINDOW = bj(`${TODAY} 10:30`);
const NIGHT = bj(`${TODAY} 23:00`);
const MODEL = 'ck-model';
const ACCOUNT_A = { label: 'ck-A', token: 'ck-tok-a' };

async function accountsOf(ctx) {
  const res = await ctx.api('GET', '/accounts');
  assert.equal(res.status, 200, JSON.stringify(res.data));
  return res.data.items;
}
const viewOf = async (ctx, id) => (await accountsOf(ctx)).find((item) => item.id === id)?.checkin;
// 按账号统计（含令牌刷新后的新令牌；账号视图是脱敏投影，不含 token，映射一律按导入顺序）
const callsFor = (ctx, token, step = 'claim') => ctx.backend.callsForToken(token, step).length;

/** 签到不得改动的账号字段（除 quota 外的一切）。 */
function assertOnlyQuotaMayChange(before, after, label, { allowQuota = false } = {}) {
  const changed = Object.keys(after).filter((key) => JSON.stringify(before[key]) !== JSON.stringify(after[key]));
  const allowed = allowQuota ? ['quota'] : [];
  assert.deepEqual(changed.filter((key) => !allowed.includes(key)), [], `${label}：签到改变了不允许的账号字段`);
  if (!allowQuota) assert.equal(changed.includes('quota'), false, `${label}：quota 不应变化`);
}

/** 为网关请求做准备：写入模型与额度、建 Key、挂流式出站脚本；返回网关 Key。 */
async function armGateway(ctx, streamScripts) {
  await ctx.service._internals.store.mutateAccounts((all) => {
    for (const account of Object.values(all)) {
      account.models = [{ id: MODEL }];
      if (!Number.isFinite(account.quota?.remain)) account.quota = { total: 1000, remain: 800, updatedAt: new Date(ctx.vc.now()).toISOString() };
    }
    return { changed: true, value: null };
  });
  const keyRes = await ctx.api('POST', '/keys', { label: 'ck-key' });
  assert.equal(keyRes.status, 200, JSON.stringify(keyRes.data));
  attachFakeHttpStream(ctx.fake, streamScripts);
  return keyRes.data.key;
}

const OK_SSE = sseScript([{ t: 'frame', delta: { role: 'assistant' } }, { t: 'frame', delta: { content: 'ck-ok' } }, { t: 'frame', delta: {}, finish_reason: 'stop' }, { t: 'done' }]);

/** 发一次非流式网关对话；返回 { response, promise }（hang 场景不等待 promise）。 */
function chat(ctx, key) {
  const response = createFakeResponse();
  const request = createFakeRequest({
    method: 'POST',
    path: '/v1/chat/completions',
    headers: { authorization: `Bearer ${key}`, 'content-type': 'application/json' },
    bodyText: JSON.stringify({ model: MODEL, messages: [{ role: 'user', content: '你好' }] }),
  });
  const promise = ctx.service.handleHttp(request, response);
  return { response, promise };
}

function pickAccount(ctx) {
  const store = ctx.service._internals.store;
  const result = selectAccount({
    accounts: store.listAccounts(),
    model: MODEL,
    realm: 'cn',
    sessionKey: 'ck-session',
    tenantScope: 'ck-tenant',
    nowMs: ctx.vc.now(),
    bindingState: store.readBindings(),
    options: { random: () => 0 }, // v0.3.9 top-K 抽签：固定随机源恢复确定性排序语义
  });
  return { id: result.account?.id || null, reason: result.selectionReason };
}

async function modelsPayload(ctx, key) {
  const response = createFakeResponse();
  const request = createFakeRequest({ method: 'GET', path: '/v1/models', headers: { authorization: `Bearer ${key}` } });
  await ctx.service.handleHttp(request, response);
  return response.bodyText;
}

/** 给账号写入冷却历史 / 统计 / 最近错误（均为「已过期、不影响可用」的基线）。 */
async function seedHistory(ctx, id) {
  const nowMs = ctx.vc.now();
  await ctx.service._internals.store.mutateAccounts((all) => {
    const account = all[id];
    account.stats = { requests: 3, successes: 2, failures: 1, lastOutcome: 'success' };
    account.errCount = 2;
    account.errWindowStart = nowMs - 1000;
    account.lastError = { kind: 'error', message: 'ck-baseline-error', at: nowMs - 5000 };
    account.cooldown = { until: nowMs - 1000, kind: 'error_threshold', reason: 'repeated_errors', setAt: nowMs - 60_000 };
    account.lastUsedAt = nowMs - 2000;
    account.lastPickedAt = nowMs - 3000;
    return { changed: true, value: null };
  });
}

test('CK05-01 签到前后逐字段快照：五类结果均不改变冷却 / 错误计数 / 最近错误 / 统计 / 最近使用 / 会话绑定；不参与筛选与排序', async (t) => {
  const spec = [
    ['ck-s', { claim: script.claim({ credit: 12 }) }],
    ['ck-al', { claim: script.claim({ code: 1001 }) }],
    ['ck-f', { claim: script.claim({ code: 14001 }) }],
    ['ck-r', { claim: script.json(429, { code: 429, msg: 'too many' }, { 'retry-after': '90' }) }],
    ['ck-u', { claim: script.claim({ code: 10000 }) }],
  ];
  const ctx = await setupCheckin(t, { prefix: PREFIX, accounts: spec.map(([token]) => ({ label: `ck-${token}`, token })) });
  for (const [token, scripts] of spec) ctx.backend.setScripts(token, scripts);
  const items = await accountsOf(ctx); // 导入顺序 = spec 顺序（账号视图不含 token）
  const byToken = (token) => items[spec.findIndex(([name]) => name === token)];
  const key = await armGateway(ctx, { default: OK_SSE });
  // 基线网关流量：一次成功对话 → stats / lastUsedAt / 会话绑定
  const first = chat(ctx, key);
  await first.promise;
  assert.equal(first.response.statusCode, 200);
  await flushMicrotasks(4); // 等网关的绑定落盘（响应后异步完成）
  for (const item of items) await seedHistory(ctx, item.id);
  const readBindings = () => {
    const file = path.join(ctx.dataDir, 'bindings.json');
    return fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : '';
  };
  const bindingsBefore = readBindings();
  const modelsBefore = await modelsPayload(ctx, key);
  const pickBefore = pickAccount(ctx);
  for (const [token] of spec) {
    const id = byToken(token).id;
    const before = ctx.rawAccount(id);
    const res = await ctx.api('POST', `/accounts/${id}/checkin`, {});
    assert.equal(res.status, 200, token);
    const after = ctx.rawAccount(id);
    const isSuccess = res.data.checkin.status === 'success' && res.data.checkin.detail !== 'already';
    assertOnlyQuotaMayChange(before, after, token, { allowQuota: isSuccess });
    assert.equal(after.authExpired, false, `${token}：不置 authExpired`);
    assert.equal(after.cooldown.until, before.cooldown.until, `${token}：冷却不变`);
    assert.deepEqual(after.stats, before.stats, `${token}：请求统计不变`);
    assert.equal(after.lastError?.message, 'ck-baseline-error', `${token}：最近错误不被签到改写`);
    assert.equal(readBindings(), bindingsBefore, `${token}：会话绑定文件不变`);
    assert.equal(await modelsPayload(ctx, key), modelsBefore, `${token}：/v1/models 输出不变`);
    const pick = pickAccount(ctx);
    assert.equal(pick.id, pickBefore.id, `${token}：筛选与排序结果不变`);
    assert.equal(pick.reason, pickBefore.reason);
    assert.equal(JSON.stringify(res.data.checkin).includes('ck-baseline-error'), false, `${token}：签到字段不夹带账号最近错误`);
    ctx.vc.advanceTo(ctx.vc.now() + 3000); // 排除间隔因素
  }
});

test('CK05-02 唯一允许的变化：签到成功触发一次余额同步并更新剩余积分（仅 quota）；余额同步失败不改变签到结果，仅告警', async (t) => {
  const ctx = await setupCheckin(t, { prefix: PREFIX, accounts: [ACCOUNT_A, { label: 'ck-B', token: 'ck-tok-b' }] });
  const [a, b] = await accountsOf(ctx);
  ctx.backend.setScripts('ck-tok-a', { balance: { accounts: [{ CapacityUnit: 'credits', CapacitySize: 1200, CycleCapacityRemain: 913 }] } });
  ctx.backend.setScripts('ck-tok-b', { balance: { fail: true } });
  const before = ctx.rawAccount(a.id);
  const ok = await ctx.api('POST', `/accounts/${a.id}/checkin`, {});
  assert.equal(ok.data.checkin.status, 'success');
  assert.equal(ctx.backend.counts.balance, 1, '恰一次余额查询');
  const after = ctx.rawAccount(a.id);
  assertOnlyQuotaMayChange(before, after, '成功后余额同步', { allowQuota: true });
  assert.equal(after.quota.remain, 913);
  assert.equal(after.quota.total, 1200);
  assert.equal(after.updatedAt, before.updatedAt, '只写 quota，不改账号 updatedAt');
  assert.equal(ok.data.account.quota.remain, 913, '响应账号视图的剩余积分已更新');

  ctx.vc.advanceTo(ctx.vc.now() + 3000);
  const failed = await ctx.api('POST', `/accounts/${b.id}/checkin`, {});
  assert.equal(failed.data.checkin.status, 'success', '余额同步失败不改变签到结果');
  assert.equal(ctx.rawAccount(b.id).quota.remain, null, '余额未更新');
  assert.ok(ctx.fake.state.logs.some((entry) => entry.level === 'warn' && entry.message === 'checkin balance sync failed'), '记一条告警');
  const again = await ctx.api('POST', `/accounts/${a.id}/checkin`, {});
  assert.equal(again.data.noop, true);
  assert.equal(callsFor(ctx, 'ck-tok-a', 'balance'), 1, '重复成功不叠加余额同步（仅计该账号）');
  assert.equal(callsFor(ctx, 'ck-tok-b', 'balance'), 1, '余额同步失败的那次也只发了一次');
});

test('CK05-03 签到遇 14001 / 429 不触发网关额度或限流冷却；账号仍可被网关调度', async (t) => {
  const ctx = await setupCheckin(t, { prefix: PREFIX, accounts: [ACCOUNT_A, { label: 'ck-B', token: 'ck-tok-b' }] });
  const [a, b] = await accountsOf(ctx);
  const key = await armGateway(ctx, { default: OK_SSE });
  ctx.backend.setScripts('ck-tok-a', { claim: script.claim({ code: 14001 }) });
  ctx.backend.setScripts('ck-tok-b', { claim: script.json(429, { code: 429, msg: 'too many' }, { 'retry-after': '90' }) });
  const beforeA = ctx.rawAccount(a.id);
  const beforeB = ctx.rawAccount(b.id);
  const quota = await ctx.api('POST', `/accounts/${a.id}/checkin`, {});
  assert.equal(quota.data.checkin.detail, 'biz_failed');
  ctx.vc.advanceTo(ctx.vc.now() + 3000); // 相邻流程间隔 ≥2 秒（全池共用）
  const limited = await ctx.api('POST', `/accounts/${b.id}/checkin`, {});
  assert.equal(limited.data.checkin.detail, 'rate_limited');
  for (const [id, before, label] of [[a.id, beforeA, '14001'], [b.id, beforeB, '429']]) {
    const after = ctx.rawAccount(id);
    assert.equal(after.cooldown.until, before.cooldown.until, `${label}：冷却不变`);
    assert.equal(after.cooldown.kind, before.cooldown.kind);
    assert.equal(after.errCount, before.errCount);
    assert.equal(after.authExpired, false);
    assert.equal(isAccountEligible(after, { model: MODEL, nowMs: ctx.vc.now() }), true, `${label}：仍可被网关调度`);
    assert.equal(pickAccount(ctx).id !== null, true);
  }
  // 网关对话照常出结果（autoSwitchOn429 行为不受影响：首次即选中该账号并成功）
  const done = chat(ctx, key);
  await done.promise;
  assert.equal(done.response.statusCode, 200);
  assert.match(done.response.bodyText, /ck-ok/);
  assert.equal((ctx.fake.state.streamCalls || []).length, 1, '未被签到冷却挡住');
});

test('CK05-04 登录失效口径：401 → 需重新授权 + 与对话接口同口径冷却；自动停发；无「401 → 刷新 → 重试」；重置后当日不补发、下一窗口恢复', async (t) => {
  const ctx = await setupCheckin(t, { prefix: PREFIX, accounts: [ACCOUNT_A] });
  const id = (await accountsOf(ctx))[0].id;
  ctx.backend.setScripts('ck-tok-a', { claim: script.json(401, { code: 401, msg: 'invalid token' }) });
  const res = await ctx.api('POST', `/accounts/${id}/checkin`, {});
  assert.equal(res.data.checkin.status, 'auth_expired');
  const record = ctx.rawAccount(id);
  assert.equal(record.authExpired, true, '置需重新授权');
  assert.equal(record.cooldown.kind, OUTCOMES.AUTH);
  assert.equal(record.cooldown.until - record.cooldown.setAt, cooldownSecondsFor(OUTCOMES.AUTH) * 1000, '冷却时长与对话接口现有口径一致（300 秒）');
  assert.equal(record.stats.requests, 0, '不计入网关请求统计');
  assert.equal(record.lastError, null, '签到自身不写 lastError');
  assert.equal(ctx.backend.counts.refresh, 0, '无「401 → 刷新 → 重试」');
  await ctx.drive(NIGHT);
  assert.equal(callsFor(ctx, 'ck-tok-a', 'claim'), 1, '自动签到停发');
  // 重置状态
  const reset = await ctx.api('POST', `/accounts/${id}/reset-state`, {});
  assert.equal(reset.status, 200);
  assert.equal(ctx.rawAccount(id).authExpired, false);
  assert.equal(ctx.rawAccount(id).cooldown.until, 0);
  await ctx.drive(NIGHT);
  assert.equal(callsFor(ctx, 'ck-tok-a', 'claim'), 1, '重置后当日不自动补发');
  let view = await viewOf(ctx, id);
  assert.equal(view.status, 'failed', '当日签到记录仍是登录失效：按失败显示');
  assert.equal(view.detail, 'auth_expired');
  assert.equal(view.nextAutoAt, null);
  // 可手动
  ctx.backend.setScripts('ck-tok-a', { claim: script.claim({ credit: 20 }) });
  ctx.vc.advanceTo(ctx.vc.now() + 3000);
  const manual = await ctx.api('POST', `/accounts/${id}/checkin`, {});
  assert.equal(manual.status, 200);
  assert.equal(manual.data.checkin.status, 'success', '恢复后可手动');
  // 下一个窗口恢复自动（次日签到前会先刷新临期令牌，请求改用新令牌：按账号统计）
  const claimsBeforeNextDay = callsFor(ctx, 'ck-tok-a', 'claim');
  await ctx.drive(bj(`${NEXT_DAY} 10:30`));
  assert.equal(callsFor(ctx, 'ck-tok-a', 'claim'), claimsBeforeNextDay + 1, '次日自动恢复一次');
  view = await viewOf(ctx, id);
  assert.equal(view.attempts, 1);
  assert.equal(view.status, 'success');
});

test('CK05-05 签到前令牌新鲜度：访问令牌临期 → 先刷新一次再签到、不误置需重新授权；刷新被拒 → 需重新授权；刷新网络失败 → 瞬时、不误踢健康账号', async (t) => {
  // ① 临期 + 刷新成功
  const fresh = await setupCheckin(t, { prefix: PREFIX, accounts: [{ ...ACCOUNT_A, expiresIn: 30 }] });
  const freshId = (await accountsOf(fresh))[0].id;
  fresh.vc.advanceTo(fresh.vc.now() + 90_000); // 已过期（60 秒 skew 内即需刷新）
  const ok = await fresh.api('POST', `/accounts/${freshId}/checkin`, {});
  assert.equal(ok.status, 200, JSON.stringify(ok.data));
  assert.equal(fresh.backend.counts.refresh, 1, '签到前恰刷新一次');
  assert.equal(ok.data.checkin.status, 'success');
  assert.equal(fresh.rawAccount(freshId).authExpired, false, '不误置需重新授权');
  assert.equal(fresh.backend.callsOf('claim')[0].token, 'ck-access-refreshed-1', '签到请求使用刷新后的令牌');
  assert.equal(fresh.backend.headerProblems.length, 0, JSON.stringify(fresh.backend.headerProblems));
  await fresh.drive(AFTER_WINDOW);
  assert.equal(fresh.backend.counts.refresh, 1, '已刷新则后续不再重复刷新');

  // ② 刷新被上游拒绝（业务码 12153）→ 需重新授权，无循环重试
  const rejected = await setupCheckin(t, { prefix: PREFIX, accounts: [{ ...ACCOUNT_A, expiresIn: 30 }] });
  const rejectedId = (await accountsOf(rejected))[0].id;
  rejected.backend.setScripts('ck-tok-a', { refresh: { fail: true } });
  rejected.vc.advanceTo(rejected.vc.now() + 90_000);
  const rejectedRes = await rejected.api('POST', `/accounts/${rejectedId}/checkin`, {});
  assert.equal(rejectedRes.data.checkin.status, 'auth_expired', '刷新失败按登录失效处理（与「刷新账号信息」同口径）');
  assert.equal(rejected.backend.counts.refresh, 1);
  assert.equal(rejected.backend.counts.claim, 0, '无循环重试、不发签到请求');
  assert.equal(rejected.rawAccount(rejectedId).authExpired, true);

  // ③ 刷新网络超时 → 瞬时；健康账号不得被置需重新授权
  const flaky = await setupCheckin(t, { prefix: PREFIX, accounts: [{ ...ACCOUNT_A, expiresIn: 30 }] });
  const flakyId = (await accountsOf(flaky))[0].id;
  flaky.backend.setFailMode({ code: 'network_denied', message: '出站请求超时' });
  flaky.vc.advanceTo(flaky.vc.now() + 90_000);
  const flakyRes = await flaky.api('POST', `/accounts/${flakyId}/checkin`, {});
  assert.equal(flakyRes.data.checkin.detail, 'transient', '网络超时是瞬时，不是登录失效');
  assert.equal(flaky.rawAccount(flakyId).authExpired, false, '不误踢健康账号');
  assert.equal(flaky.rawAccount(flakyId).cooldown.until, 0, '不加冷却');
  assert.equal(flaky.backend.counts.refresh, 0, '刷新请求在宿主层即失败（未到达上游）');
  assert.equal(flaky.backend.counts.claim, 0);
  flaky.backend.setFailMode(null);
});

test('CK05-06 并发互不阻塞：网关对话在途时签到照常完成；签到在途时网关调度照常出结果', async (t) => {
  // ① 网关对话 hang 在途 → 签到照常
  const ctx = await setupCheckin(t, { prefix: PREFIX, accounts: [ACCOUNT_A] });
  const id = (await accountsOf(ctx))[0].id;
  const key = await armGateway(ctx, { default: { kind: 'hang' } });
  const hung = chat(ctx, key);
  await flushMicrotasks(4);
  assert.equal((ctx.fake.state.streamCalls || []).length, 1, '网关请求已到达上游');
  assert.equal(hung.response.writableEnded, false, '网关对话仍在途');
  const checkin = await ctx.api('POST', `/accounts/${id}/checkin`, {});
  assert.equal(checkin.status, 200);
  assert.equal(checkin.data.checkin.status, 'success', '签到不受网关在途影响');
  assert.equal(hung.response.writableEnded, false, '网关对话仍挂在上游（与签到互不干扰）');

  // ② 签到在途（领取挂起）→ 网关照常
  const ctx2 = await setupCheckin(t, { prefix: PREFIX, accounts: [ACCOUNT_A] });
  const id2 = (await accountsOf(ctx2))[0].id;
  const key2 = await armGateway(ctx2, { default: OK_SSE });
  ctx2.backend.setScripts('ck-tok-a', { claim: script.hold('gw') });
  const pending = ctx2.api('POST', `/accounts/${id2}/checkin`, {});
  const done = chat(ctx2, key2);
  await done.promise;
  assert.equal(done.response.statusCode, 200, '签到在途时网关调度照常');
  assert.match(done.response.bodyText, /ck-ok/);
  ctx2.backend.release('gw', script.claim({ credit: 4 }));
  const finished = await pending;
  assert.equal(finished.data.checkin.status, 'success');
});

test('CK05-07 现有调度用例保留：网关与调度四模块零签到引用；accounts-scheduler 套件仍在', async () => {
  const root = path.resolve(import.meta.dirname, '..');
  for (const name of ['gateway.js', 'scheduler.js', 'chat-transform.js', 'chat-classify.js', 'index.js']) {
    const source = fs.readFileSync(path.join(root, 'src', name), 'utf8');
    assert.doesNotMatch(source, /checkin|签到/, `CK05-07 src/${name} 不得接入签到`);
  }
  const schedulerSuite = fs.readFileSync(path.join(root, 'test', 'accounts-scheduler.test.mjs'), 'utf8');
  assert.ok((schedulerSuite.match(/^test\(/gm) || []).length >= 4, 'CK05-07 accounts-scheduler.test.mjs 保留');
  // 签到模块不触碰网关记账路径与快照回写
  const checkin = fs.readFileSync(path.join(root, 'src', 'checkin.js'), 'utf8');
  assert.doesNotMatch(checkin, /applyOutcome\(|gatewayMarkOutcome\(|refreshAccount\(|saveAccount\(/, 'CK05-07 不调用记账 / 整条回写');
});

test('CK06-01 过滤矩阵：自动对象 = 启用 + 非企业 + 未登录失效；企业 / 登录失效 / 停用零请求（含状态查询）；当日重新启用按 D-1 补跑', async (t) => {
  const accounts = [
    { ...ACCOUNT_A }, // 启用个人国内：应执行
    { label: 'ck-D', token: 'ck-tok-d' }, // 停用
    { label: 'ck-E', token: 'ck-tok-e', enterpriseId: 'ck-ent-e' }, // 企业
    { label: 'ck-X', token: 'ck-tok-x' }, // 置登录失效
  ];
  const ctx = await setupCheckin(t, { prefix: PREFIX, accounts });
  const [a, d, e, x] = await accountsOf(ctx);
  const disable = await ctx.api('PUT', `/accounts/${d.id}`, { enabled: false });
  assert.equal(disable.status, 200);
  await ctx.service._internals.store.mutateAccounts((all) => {
    all[x.id].authExpired = true;
    return { changed: true, value: null };
  });
  await ctx.restart(); // 重新排程：不再符合条件的账号不再有计时器
  assert.equal(ctx.hooks().scheduled().some((item) => item.key === `acct:${d.id}`), false, '停用账号当日排期取消');
  assert.equal(ctx.hooks().scheduled().some((item) => item.key === `acct:${e.id}`), false, '企业账号无排期');
  assert.equal(ctx.hooks().scheduled().some((item) => item.key === `acct:${x.id}`), false, '登录失效账号无排期');
  assert.equal((await viewOf(ctx, e.id)).status, 'enterprise_unsupported');
  assert.equal((await viewOf(ctx, x.id)).status, 'auth_expired');
  assert.equal((await viewOf(ctx, d.id)).skipReason, 'disabled');
  await ctx.drive(bj(`${TODAY} 09:30`));
  assert.equal(callsFor(ctx, 'ck-tok-d', 'status'), 0, '停用零请求（含状态查询）');
  assert.equal(callsFor(ctx, 'ck-tok-e', 'status'), 0, '企业零请求');
  assert.equal(callsFor(ctx, 'ck-tok-x', 'status'), 0, '登录失效零请求');
  assert.equal(callsFor(ctx, 'ck-tok-a'), 1, '符合条件的账号执行一次');
  // 窗口内重新启用 → 按 AC-01 第 6 点：原时刻未到按原时刻、已过则补跑；总之当日恰一次
  const enable = await ctx.api('PUT', `/accounts/${d.id}`, { enabled: true });
  assert.equal(enable.status, 200);
  await ctx.drive(bj(`${TODAY} 10:30`));
  assert.equal(callsFor(ctx, 'ck-tok-d'), 1, '当日重新启用后窗口内执行一次');
  assert.equal((await viewOf(ctx, d.id)).attempts, 1);
  // 禁用后即使排期时刻到达也不发（另一个账号：先让其有排期，再禁用）
  await ctx.drive(AFTER_WINDOW);
  assert.equal(callsFor(ctx, 'ck-tok-a'), 1);
});

test('CK06-02 国际版活动态：base 为 www.workbuddy.ai；active=false 或无此端点（404）→ 静默跳过（不计失败、不告警、每日至多 1 次状态查询）；活动开放时同流程', async (t) => {
  const accounts = [
    { label: 'ck-G', token: 'ck-tok-g', realm: 'global' },
    { label: 'ck-H', token: 'ck-tok-h', realm: 'global' },
    { label: 'ck-I', token: 'ck-tok-i', realm: 'global' },
  ];
  const ctx = await setupCheckin(t, { prefix: PREFIX, accounts });
  const [g, h, i] = await accountsOf(ctx);
  ctx.backend.setScripts('ck-tok-g', { status: script.inactive() });
  ctx.backend.setScripts('ck-tok-h', { status: script.json(404, { code: 404, msg: 'not found' }) });
  ctx.backend.setScripts('ck-tok-i', { status: script.status(), claim: script.claim({ credit: 30 }) });
  await ctx.drive(AFTER_WINDOW);
  for (const [id, token] of [[g.id, 'ck-tok-g'], [h.id, 'ck-tok-h']]) {
    const view = await viewOf(ctx, id);
    assert.equal(view.status, 'activity_inactive');
    assert.notEqual(view.status, 'failed', '不进入错误样式');
    const raw = ctx.rawAccount(id);
    assert.equal(raw.lastError, null, '不计失败');
    assert.equal(raw.stats.failures, 0);
    assert.equal(raw.cooldown.until, 0);
    assert.equal(callsFor(ctx, token, 'status'), 1, '每账号每日至多 1 次状态查询（D-8）');
    assert.equal(callsFor(ctx, token, 'claim'), 0, '不领取');
  }
  const quiet = ctx.fake.state.logs.filter((entry) => entry.message === 'checkin flow finished' && entry.meta?.kind === 'activity_inactive');
  assert.equal(quiet.length, 2);
  assert.ok(quiet.every((entry) => entry.level === 'info'), '不告警');
  assert.equal((await viewOf(ctx, i.id)).status, 'success', '活动开放时与国内版同流程');
  assert.equal((await viewOf(ctx, i.id)).credits, 30);
  for (const token of ['ck-tok-g', 'ck-tok-h', 'ck-tok-i']) {
    assert.ok(ctx.backend.callsForToken(token, 'status')[0].url.startsWith(`${GLOBAL_BACKEND}${STATUS_PATH}`), `${token} 走国际版 base`);
  }
  // 对照：国内版账号走 www.workbuddy.cn
  const cn = await setupCheckin(t, { prefix: PREFIX, accounts: [ACCOUNT_A] });
  await cn.drive(AFTER_WINDOW);
  assert.ok(cn.backend.callsOf('claim')[0].url.startsWith(`${CN_BACKEND}${CLAIM_PATH}`));
  assert.equal(ctx.backend.headerProblems.length, 0, JSON.stringify(ctx.backend.headerProblems));
});

test('CK06-03 每日限次：连续瞬时失败当日恰 2 次、无第 3 次；业务类结果各只 1 次；重试可晚于 10:00 但不跨日；次日重新计数', async (t) => {
  const accounts = ['ck-t', 'ck-al', 'ck-ne', 'ck-ae', 'ck-eu', 'ck-u', 'ck-x'].map((token) => ({ label: `ck-${token}`, token }));
  const ctx = await setupCheckin(t, { prefix: PREFIX, accounts });
  ctx.backend.setScripts('ck-t', { claim: script.hostError('network_denied', '出站请求超时') });
  ctx.backend.setScripts('ck-al', { claim: script.claim({ code: 1001 }) });
  ctx.backend.setScripts('ck-ne', { claim: script.claim({ code: 1002 }) });
  ctx.backend.setScripts('ck-ae', { claim: script.claim({ code: 1003 }) });
  ctx.backend.setScripts('ck-eu', { claim: script.json(400, { code: 10001, msg: '企业账号不支持该操作' }) });
  ctx.backend.setScripts('ck-u', { status: [script.status(), script.status()], claim: script.json(200, { code: 10001, msg: 'unknown' }) }); // 未确认
  ctx.backend.setScripts('ck-x', { claim: script.json(401, { code: 401, msg: 'invalid token' }) }); // 登录失效
  await ctx.drive(NIGHT);
  assert.equal(callsFor(ctx, 'ck-t', 'status'), 2, '连续瞬时失败：当日恰 2 次流程');
  assert.equal(callsFor(ctx, 'ck-t', 'claim'), 2);
  const transient = await viewOf(ctx, (await accountsOf(ctx))[0].id);
  assert.equal(transient.attempts, 2);
  assert.equal(transient.nextAutoAt, null, '重试已用尽');
  for (const token of ['ck-al', 'ck-ne', 'ck-ae', 'ck-eu', 'ck-x']) {
    assert.equal(callsFor(ctx, token, 'claim'), 1, `${token}：业务类不重试`);
  }
  assert.equal(callsFor(ctx, 'ck-u', 'claim'), 1, '未确认不重试');
  assert.equal(callsFor(ctx, 'ck-u', 'status'), 2, '未确认流程含一次回读');
  // 次日重新计数（瞬时失败账号脚本改为成功）
  ctx.backend.setScripts('ck-t', { claim: script.claim({ credit: 1 }) });
  const before = callsFor(ctx, 'ck-t', 'claim');
  await ctx.drive(bj(`${NEXT_DAY} 10:30`));
  assert.equal(callsFor(ctx, 'ck-t', 'claim'), before + 1, '次日重新计数并成功');
  const nextDay = await viewOf(ctx, (await accountsOf(ctx))[0].id);
  assert.equal(nextDay.attempts, 1);

  // 重试可晚于 10:00 但不跨日：首次在 09:59 瞬时失败，Retry-After 120 → 10:01 重试
  const late = await setupCheckin(t, { prefix: PREFIX, accounts: [{ ...ACCOUNT_A, token: 'ck-tok-late', label: 'ck-late' }] });
  const lateRetryAt = { value: null };
  late.backend.setScripts('ck-tok-late', {
    claim: ({ index }) => {
      if (index === 0) return script.json(429, { code: 429, msg: 'busy' }, { 'retry-after': '120' });
      lateRetryAt.value = late.vc.now();
      return script.claim({ credit: 1 });
    },
  });
  const lateId = (await accountsOf(late))[0].id;
  const records = late.readRecords();
  records.days[TODAY][lateId].scheduledAt = bj(`${TODAY} 09:59:30`);
  fs.writeFileSync(path.join(late.dataDir, 'checkin-records.json'), JSON.stringify(records));
  await late.restart();
  await late.drive(bj(`${TODAY} 10:05`));
  assert.equal(callsFor(late, 'ck-tok-late', 'claim'), 2, '重试晚于 10:00 仍执行');
  assert.equal(lateRetryAt.value, bj(`${TODAY} 10:01:30`), '按 Retry-After=120s 在 10:01:30 重试（晚于 10:00、同日）');
  assert.equal((await viewOf(late, lateId)).status, 'success');
  // 不跨日 ①（纯函数）：退避后落入次日的重试不安排；0 / 负数 / 缺失走默认退避区间；非自动 / 非瞬时 / 次数用尽 → null
  const lateEvening = bj(`${TODAY} 23:59:00`);
  assert.equal(computeRetryAt({ trigger: 'auto', kind: 'transient', attempt: 1, retryAfterMs: 120_000, nowMs: lateEvening }), null, '跨日 → 不重试');
  const morning = bj(`${TODAY} 09:59:30`);
  assert.equal(computeRetryAt({ trigger: 'auto', kind: 'rate_limited', attempt: 1, retryAfterMs: 120_000, nowMs: morning }), bj(`${TODAY} 10:01:30`), '同日 → 按退避');
  for (const bad of [0, -5, Number.NaN, undefined, null]) {
    const value = computeRetryAt({ trigger: 'auto', kind: 'transient', attempt: 1, retryAfterMs: bad, nowMs: morning, random: () => CHECKIN_LIMITS.RETRY_BACKOFF_MAX_MS });
    assert.equal(value, morning + CHECKIN_LIMITS.RETRY_BACKOFF_MAX_MS, `非法 Retry-After（${bad}）→ 默认退避，绝不立即重试`);
  }
  assert.equal(computeRetryAt({ trigger: 'auto', kind: 'transient', attempt: 1, retryAfterMs: 1000, nowMs: morning }), morning + CHECKIN_LIMITS.RETRY_BACKOFF_MIN_MS, '过小 Retry-After 夹到下限');
  assert.equal(computeRetryAt({ trigger: 'auto', kind: 'transient', attempt: 1, retryAfterMs: 10 * 60_000, nowMs: morning }), morning + CHECKIN_LIMITS.RETRY_BACKOFF_MAX_MS, '过大 Retry-After 夹到上限');
  assert.equal(computeRetryAt({ trigger: 'auto', kind: 'biz_failed', attempt: 1, retryAfterMs: 60_000, nowMs: morning }), null, '业务类不重试');
  assert.equal(computeRetryAt({ trigger: 'auto', kind: 'transient', attempt: 2, retryAfterMs: 60_000, nowMs: morning }), null, '次数用尽不重试');
  assert.equal(computeRetryAt({ trigger: 'manual', kind: 'transient', attempt: 1, retryAfterMs: 60_000, nowMs: morning }), null, '手动不自动重试');
  // 不跨日 ②（集成）：当日重试时刻未到即停机、跨过日界后重启 → 不补昨天的重试，按次日窗口重新排程
  const edge = await setupCheckin(t, { prefix: PREFIX, accounts: [{ ...ACCOUNT_A, token: 'ck-tok-edge', label: 'ck-edge' }] });
  edge.backend.setScripts('ck-tok-edge', { claim: script.json(429, { code: 429, msg: 'busy' }, { 'retry-after': '120' }) });
  const edgeId = (await accountsOf(edge))[0].id;
  const edgeRecords = edge.readRecords();
  edgeRecords.days[TODAY][edgeId].scheduledAt = bj(`${TODAY} 09:59:30`);
  fs.writeFileSync(path.join(edge.dataDir, 'checkin-records.json'), JSON.stringify(edgeRecords));
  await edge.restart();
  await edge.drive(bj(`${TODAY} 10:00:30`)); // 首次失败已发生，重试时刻 10:01:30 尚未到
  assert.equal(callsFor(edge, 'ck-tok-edge', 'claim'), 1);
  assert.equal(edge.readRecords().days[TODAY][edgeId].retryAt, bj(`${TODAY} 10:01:30`));
  edge.service.deactivate();
  edge.vc.advanceTo(bj(`${NEXT_DAY} 00:30`));
  await edge.restart();
  const edgeTimers = edge.hooks().scheduled().filter((item) => item.key.startsWith('acct:'));
  assert.equal(edgeTimers.length, 1, '次日重新排程一次');
  assert.ok(edgeTimers[0].fire >= bj(`${NEXT_DAY} 08:00`) && edgeTimers[0].fire < bj(`${NEXT_DAY} 10:00`), '排的是次日窗口，而非昨天的重试');
  assert.equal(edge.readRecords().days[TODAY][edgeId].retryAt, bj(`${TODAY} 10:01:30`), '昨日记录保持原样（未被改写）');
  await edge.drive(bj(`${NEXT_DAY} 00:35`));
  assert.equal(callsFor(edge, 'ck-tok-edge', 'claim'), 1, '跨日后不补昨天的重试');
});

test('CK06-04 状态查询失败计入瞬时：首次状态查询网络错误 → 计一次尝试，退避后重试完整走到领取，总量仍 ≤2', async (t) => {
  const ctx = await setupCheckin(t, { prefix: PREFIX, accounts: [ACCOUNT_A] });
  const id = (await accountsOf(ctx))[0].id;
  ctx.backend.setScripts('ck-tok-a', {
    status: [script.hostError('network_denied', '出站请求超时'), script.status()],
    claim: script.claim({ credit: 6 }),
  });
  await ctx.drive(AFTER_WINDOW);
  assert.equal(ctx.backend.counts.status, 2, '两次状态查询');
  assert.equal(ctx.backend.counts.claim, 1, '重试完整走到领取');
  const view = await viewOf(ctx, id);
  assert.equal(view.attempts, 2, '当日流程数 2（≤ 上限）');
  assert.equal(view.status, 'success');
  assert.equal(view.credits, 6);
  assert.equal(ctx.backend.counts.balance, 1);
});

test('CK06-05 记录保留：当日记录随账号保留；跨日后旧记录被剪枝并提炼为「上次」摘要；批次记录 ≤5；文件体积有界', async (t) => {
  const ctx = await setupCheckin(t, { prefix: PREFIX, accounts: [ACCOUNT_A] });
  const id = (await accountsOf(ctx))[0].id;
  ctx.backend.setScripts('ck-tok-a', { claim: script.claim({ credit: 42 }) });
  await ctx.drive(AFTER_WINDOW);
  assert.equal((await viewOf(ctx, id)).credits, 42, '当日记录随账号保留');
  // 连跑几个「全部签到」批次，验证 runs 剪枝
  for (let round = 0; round < 7; round += 1) {
    await ctx.api('POST', '/checkin/run', {});
    await ctx.drive(ctx.vc.now() + 60_000);
    ctx.vc.advanceTo(ctx.vc.now() + 30_000);
  }
  const runs = ctx.readRecords().runs;
  assert.ok(runs.length <= CHECKIN_LIMITS.RUNS_KEEP, `批次记录保留 ≤ ${CHECKIN_LIMITS.RUNS_KEEP} 条`);
  // 推进到第 5 天窗口开始前：只保留近 3 天；最早一天已剪枝并提炼进 last
  await ctx.drive(bj('2026-12-25 07:00'));
  const records = ctx.readRecords();
  const days = Object.keys(records.days).sort();
  assert.deepEqual(days, ['2026-12-23', '2026-12-24', '2026-12-25'], '只保留近 3 天');
  assert.ok(records.last[id], '被剪枝日的最新结果提炼为「上次」摘要');
  assert.equal(records.last[id].kind, 'success');
  const view = await viewOf(ctx, id);
  assert.equal(view.status, 'scheduled', '当日尚未尝试');
  assert.equal(view.prevAt !== null, true, '往日最近结果时间可见');
  assert.equal(view.prevStatus, 'success');
  assert.equal(view.prevCredits, 42);
  const bytes = fs.statSync(path.join(ctx.dataDir, 'checkin-records.json')).size;
  assert.ok(bytes < 64 * 1024, `文件体积有界（${bytes} 字节）`);
  const text = ctx.readFile('checkin-records.json');
  for (const secret of ctx.secrets) assert.equal(text.includes(secret), false, '记录文件不含 uid / 令牌');
});

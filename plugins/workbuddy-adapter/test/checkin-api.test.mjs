/* 每日自动签到（v0.2.4）测试分片 C：AC-03 手动签到 API 与通道边界（CK03-01～CK03-09）。
 * 事实来源：01-requirements.md AC-03；06-decision-01.md D-3（终态手动零请求、不占自动限次、共用互斥）；
 * 06-decision-02.md D-5（手动每日 ≤6 次）、D-9（单账号同步返回）；06-decision-03.md D-10④（全部签到遇在途计跳过不等待）；
 * prep/security-threats.md T-01～T-03、T-05、T-09。
 * 「零上游请求」= ctx.backend.checkinCalls()（状态查询 + 领取）不变；公共路由用 helpers.callGateway。
 */
import assert from 'node:assert/strict';
import test from 'node:test';
import { setupCheckin, bj, script, TODAY, STATUS_PATH, CLAIM_PATH, flushMicrotasks } from './checkin-fixture.mjs';
import { CHECKIN_LIMITS } from '../src/checkin.js';
import { apiCall, assertNoSecretsInValue, callGateway } from './helpers.mjs';

const PREFIX = 'wb-ck-api-';
const AFTER_WINDOW = bj(`${TODAY} 10:30`);
const ACCOUNT_A = { label: 'ck-A', token: 'ck-tok-a' };
const ACCOUNT_B = { label: 'ck-B', token: 'ck-tok-b' };

async function accountsOf(ctx) {
  const res = await ctx.api('GET', '/accounts');
  assert.equal(res.status, 200, JSON.stringify(res.data));
  return res.data.items;
}

const viewOf = async (ctx, id) => (await accountsOf(ctx)).find((item) => item.id === id)?.checkin;

/** 记录每个领取请求的虚拟时刻与账号 token（串行间隔断言）。 */
function trackClaims(ctx) {
  const claims = [];
  const original = ctx.backend.httpRequest;
  ctx.backend.httpRequest = async (req) => {
    if (new URL(req.url).pathname === CLAIM_PATH) {
      claims.push({ at: ctx.vc.now(), token: String(req.headers.authorization || '').replace(/^Bearer\s+/i, '') });
    }
    return original(req);
  };
  return claims;
}

/** 把某日所有账号的排程时刻改写为指定值后重启。 */
async function forceSchedule(ctx, ids, atMs) {
  const fs = await import('node:fs');
  const path = await import('node:path');
  const records = ctx.readRecords();
  for (const id of ids) records.days[TODAY][id].scheduledAt = atMs;
  fs.writeFileSync(path.join(ctx.dataDir, 'checkin-records.json'), JSON.stringify(records));
  await ctx.restart();
}

test('CK03-01 账号不存在 / 形状非法 → 404；路由不遮蔽 oauth / import；方法与层数不匹配 → 404；请求体与 query 无语义', async (t) => {
  const ctx = await setupCheckin(t, { prefix: PREFIX, accounts: [ACCOUNT_A] });
  const id = (await accountsOf(ctx))[0].id;
  for (const target of [`acc_${'0'.repeat(16)}`, 'abc', 'ACC_0123456789ABCDEF', 'acc_0123456789abcde', `${id}%2Fcheckin`]) {
    const res = await ctx.api('POST', `/accounts/${target}/checkin`, {});
    assert.equal(res.status, 404, `${target} 应 404`);
    assert.equal(res.data.error.code, 'not_found');
  }
  // 不遮蔽：/accounts/oauth/checkin 与 /accounts/import/checkin → 404；/accounts/oauth/start 照常
  for (const target of ['/accounts/oauth/checkin', '/accounts/import/checkin']) {
    const res = await ctx.api('POST', target, {});
    assert.equal(res.status, 404, `${target} 应 404`);
  }
  const start = await ctx.api('POST', '/accounts/oauth/start', { realm: 'cn' });
  assert.equal(start.status, 200, 'POST /accounts/oauth/start 照常');
  assert.ok(start.data.loginId);
  await ctx.api('DELETE', `/accounts/oauth/${start.data.loginId}`);
  // 方法与层数
  const mismatches = [
    ['GET', `/accounts/${id}/checkin`],
    ['PUT', `/accounts/${id}/checkin`],
    ['DELETE', `/accounts/${id}/checkin`],
    ['POST', `/accounts/${id}/checkin/extra`],
    ['POST', `/accounts/${id}`],
    ['GET', '/checkin/run'],
    ['PUT', '/checkin/run'],
    ['DELETE', '/checkin/run'],
    ['POST', '/checkin'],
    ['POST', '/v1/checkin/run'],
    ['POST', '/v1/accounts/x/checkin'],
    ['GET', '/checkin/settings'],
    ['POST', '/checkin/settings'],
    ['DELETE', '/checkin/settings'],
    ['POST', '/checkin/settings/x'],
  ];
  for (const [method, target] of mismatches) {
    const res = await ctx.api(method, target, method === 'GET' ? undefined : {});
    assert.equal(res.status, 404, `${method} ${target} 应 404`);
    assert.equal(res.data.error.code, 'not_found');
  }
  // 尾斜杠沿用 parsePath 既有约定（与 /accounts/ 等价 /accounts 相同）：归一到规范路径，不是独立路由
  const trailing = await ctx.api('POST', '/checkin/run/', {});
  assert.equal(trailing.status, 200);
  assert.equal(trailing.data.accepted, true, '/checkin/run/ 等价 /checkin/run（同一管理路由）');
  await ctx.drive(bj(`${TODAY} 07:10`));
  // 请求体 / query 无语义：不存在会被读取的 force / accountIds 之类放行开关
  const forced = await ctx.api('POST', `/accounts/${id}/checkin`, { force: true, accountIds: [id], realm: 'global' });
  assert.equal(forced.status, 200, '请求体被忽略，正常执行一次');
  assert.equal(forced.data.checkin.status, 'success');
  const after = ctx.backend.checkinCalls();
  const forcedAgain = await ctx.api('POST', `/accounts/${id}/checkin?force=true&ignoreInterval=1`, { force: true }, { force: 'true' });
  assert.equal(forcedAgain.status, 200);
  assert.equal(forcedAgain.data.noop, true, '终态：带 force 也不发请求');
  assert.equal(ctx.backend.checkinCalls(), after, '零新增上游请求');
  // 既有请求体防护继续生效：原型污染键 → 400
  const polluted = await ctx.service.handleApi({
    method: 'POST',
    path: '/checkin/run',
    query: {},
    headers: {},
    body: '{"__proto__":{"x":1}}',
    contentType: 'application/json',
  });
  assert.equal(polluted.status, 400);
  assert.equal(JSON.parse(polluted.body).error.code, 'bad_request');
  assert.equal(ctx.backend.checkinCalls(), after, '被拒绝的请求零上游调用');
});

test('CK03-02 企业账号手动签到 → 400「企业账号不支持签到」；上游请求计数（含状态查询）为 0', async (t) => {
  const ctx = await setupCheckin(t, { prefix: PREFIX, accounts: [{ ...ACCOUNT_A, enterpriseId: 'ck-ent-1' }] });
  const item = (await accountsOf(ctx))[0];
  assert.equal(item.checkin.status, 'enterprise_unsupported');
  const res = await ctx.api('POST', `/accounts/${item.id}/checkin`, {});
  assert.equal(res.status, 400);
  assert.equal(res.data.error.code, 'checkin_enterprise_unsupported');
  assert.match(res.data.error.message, /企业账号不支持签到/);
  assert.equal(ctx.backend.checkinCalls(), 0, '含状态查询在内零请求');
  await ctx.drive(AFTER_WINDOW);
  assert.equal(ctx.backend.checkinCalls(), 0, '自动同样零请求');
});

test('CK03-03 登录失效账号 → 409「需重新授权」零请求；已停用账号 → 409 零请求', async (t) => {
  const ctx = await setupCheckin(t, { prefix: PREFIX, accounts: [ACCOUNT_A, ACCOUNT_B] });
  const [a, b] = await accountsOf(ctx);
  ctx.backend.setScripts('ck-tok-a', { claim: script.json(401, { code: 401, msg: 'invalid token' }) });
  const first = await ctx.api('POST', `/accounts/${a.id}/checkin`, {});
  assert.equal(first.status, 200);
  assert.equal(first.data.checkin.status, 'auth_expired');
  const calls = ctx.backend.checkinCalls();
  ctx.vc.advanceTo(ctx.vc.now() + 3000); // 排除间隔因素
  const second = await ctx.api('POST', `/accounts/${a.id}/checkin`, {});
  assert.equal(second.status, 409);
  assert.equal(second.data.error.code, 'checkin_auth_expired');
  assert.match(second.data.error.message, /需重新授权/);
  assert.equal(ctx.backend.checkinCalls(), calls, '登录失效账号零上游请求');

  const disable = await ctx.api('PUT', `/accounts/${b.id}`, { enabled: false });
  assert.equal(disable.status, 200);
  const disabled = await ctx.api('POST', `/accounts/${b.id}/checkin`, {});
  assert.equal(disabled.status, 409);
  assert.equal(disabled.data.error.code, 'checkin_account_disabled');
  assert.equal(ctx.backend.callsOf('claim').filter((call) => call.token === 'ck-tok-b').length, 0, '停用账号零请求');
  assert.equal(ctx.backend.callsOf('status').filter((call) => call.token === 'ck-tok-b').length, 0);
});

test('CK03-04 终态手动 → 200 返回现状 + 零上游请求；失败可手动再试（不占自动限次）；手动与自动共用互斥与最小间隔', async (t) => {
  const spec = [
    ['ck-s', { claim: script.claim({ credit: 11 }) }],
    ['ck-al', { claim: script.claim({ code: 1001 }) }],
    ['ck-ne', { claim: script.claim({ code: 1002 }) }],
    ['ck-ae', { claim: script.claim({ code: 1003 }) }],
    ['ck-eu', { claim: script.json(400, { code: 10001, msg: '企业账号不支持该操作' }) }],
    ['ck-f', { claim: script.claim({ code: 14001 }) }],
  ];
  const accounts = spec.map(([token]) => ({ label: `ck-${token}`, token }));
  const ctx = await setupCheckin(t, { prefix: PREFIX, accounts });
  for (const [token, scripts] of spec) ctx.backend.setScripts(token, scripts);
  const items = await accountsOf(ctx);
  const byToken = (token) => items[accounts.findIndex((account) => account.token === token)];
  const statuses = { 'ck-s': 'success', 'ck-al': 'success', 'ck-ne': 'not_eligible', 'ck-ae': 'activity_ended', 'ck-eu': 'enterprise_unsupported', 'ck-f': 'failed' };
  for (const [token] of spec) {
    const first = await ctx.api('POST', `/accounts/${byToken(token).id}/checkin`, {});
    assert.equal(first.status, 200, token);
    assert.equal(first.data.checkin.status, statuses[token], token);
    assert.equal(first.data.account.checkin.status, statuses[token], '响应携带账号视图');
    assert.equal('authCipher' in first.data.account, false, '账号视图为脱敏投影');
    assert.equal('uid' in first.data.account, false, '不含 uid 明文');
    ctx.vc.advanceTo(ctx.vc.now() + 3000); // 排除间隔因素，只验证终态语义
  }
  // 终态：再手动 → 200 noop，零请求（即使不足 2 秒）
  const terminalTokens = ['ck-s', 'ck-al', 'ck-ne', 'ck-ae', 'ck-eu'];
  const before = ctx.backend.checkinCalls();
  for (const token of terminalTokens) {
    const again = await ctx.api('POST', `/accounts/${byToken(token).id}/checkin`, {});
    assert.equal(again.status, 200, token);
    assert.equal(again.data.noop, true, `${token} 终态应返回现状`);
    assert.equal(again.data.checkin.status, statuses[token]);
  }
  assert.equal(ctx.backend.checkinCalls(), before, '终态手动零上游请求');
  // 失败（14001）：可手动再试；不占自动限次
  ctx.vc.advanceTo(ctx.vc.now() + 3000);
  const failedAgain = await ctx.api('POST', `/accounts/${byToken('ck-f').id}/checkin`, {});
  assert.equal(failedAgain.status, 200);
  assert.equal(failedAgain.data.checkin.status, 'failed');
  assert.equal(failedAgain.data.checkin.bizCode, 14001);
  assert.equal(failedAgain.data.checkin.manualAttempts, 2, '手动次数增加');
  assert.equal(failedAgain.data.checkin.attempts, 0, '自动限次计数不变');
  assert.equal(ctx.backend.callsOf('claim').filter((call) => call.token === 'ck-f').length, 2);
  // 间隔：成功后立刻再触发（对失败账号）→ 409；≥2 秒后放行
  ctx.vc.advanceTo(ctx.vc.now() + 3000);
  await ctx.api('POST', `/accounts/${byToken('ck-f').id}/checkin`, {});
  const tooSoon = await ctx.api('POST', `/accounts/${byToken('ck-f').id}/checkin`, {});
  assert.equal(tooSoon.status, 409);
  assert.equal(tooSoon.data.error.code, 'checkin_too_frequent');
  ctx.vc.advanceTo(ctx.vc.now() + 2000);
  const spaced = await ctx.api('POST', `/accounts/${byToken('ck-f').id}/checkin`, {});
  assert.equal(spaced.status, 200, '间隔 ≥2 秒后放行');
  // 互斥：同账号在途 → 409（用非终态的失败账号）
  ctx.backend.setScripts('ck-f', { claim: script.hold('mutex') });
  ctx.vc.advanceTo(ctx.vc.now() + 3000);
  const pending = ctx.api('POST', `/accounts/${byToken('ck-f').id}/checkin`, {}); // 不等待
  const during = await ctx.api('POST', `/accounts/${byToken('ck-f').id}/checkin`, {});
  assert.equal(during.status, 409);
  assert.equal(during.data.error.code, 'checkin_in_progress');
  ctx.backend.release('mutex', script.claim({ code: 14001 }));
  const released = await pending;
  assert.equal(released.status, 200);
  assert.equal(released.data.checkin.status, 'failed');
});

test('CK03-05 互斥补充：自动流程在途时手动 → 409（同账号 in_progress / 异账号 pool_busy）；释放后恢复', async (t) => {
  const ctx = await setupCheckin(t, { prefix: PREFIX, accounts: [ACCOUNT_A, ACCOUNT_B] });
  const [a, b] = await accountsOf(ctx);
  ctx.backend.setScripts('ck-tok-a', { claim: script.hold('auto') });
  await forceSchedule(ctx, [a.id, b.id], bj(`${TODAY} 08:30`));
  ctx.vc.advanceTo(bj(`${TODAY} 08:30`));
  await flushMicrotasks(4);
  assert.ok(ctx.hooks().inFlight(), '自动流程在途');
  assert.equal(ctx.hooks().inFlight().accountId, a.id);
  const same = await ctx.api('POST', `/accounts/${a.id}/checkin`, {});
  assert.equal(same.status, 409);
  assert.equal(same.data.error.code, 'checkin_in_progress');
  const other = await ctx.api('POST', `/accounts/${b.id}/checkin`, {});
  assert.equal(other.status, 409);
  assert.equal(other.data.error.code, 'checkin_pool_busy');
  assert.equal(ctx.backend.checkinCalls(), 2, '两次 409 零上游请求');
  ctx.backend.release('auto', script.claim({ credit: 1 }));
  await ctx.hooks().idle();
  await ctx.drive(bj(`${TODAY} 08:40`));
  ctx.vc.advanceTo(ctx.vc.now() + 3000);
  // B 的自动流程已在队列中随后完成 → 此刻手动为终态：200 返回现状、零请求
  assert.equal((await viewOf(ctx, b.id)).status, 'success');
  const ok = await ctx.api('POST', `/accounts/${b.id}/checkin`, {});
  assert.equal(ok.status, 200);
  assert.equal(ok.data.noop, true);
});

test('CK03-06 全部签到：受理即返回（慢上游下不等待）；后台串行间隔 2–5s；进行中 409；空池 / 全部已签 200；不受开关影响', async (t) => {
  const accounts = [ACCOUNT_A, ACCOUNT_B, { label: 'ck-C', token: 'ck-tok-c' }];
  const ctx = await setupCheckin(t, { prefix: PREFIX, accounts });
  const claims = trackClaims(ctx);
  ctx.backend.setScripts('ck-tok-a', { claim: script.hold('run') }); // 慢上游：首个账号挂起
  const started = Date.now();
  const run = await ctx.api('POST', '/checkin/run', {});
  const elapsed = Date.now() - started;
  assert.equal(run.status, 200, JSON.stringify(run.data));
  assert.deepEqual({ accepted: run.data.accepted, total: run.data.total, skipped: run.data.skipped }, { accepted: true, total: 3, skipped: 0 });
  assert.match(run.data.runId, /^run_[a-f0-9]{16}$/);
  assert.ok(elapsed < 1000, `受理即返回，不等待执行（实际 ${elapsed}ms）`);
  const metaRun = (await ctx.api('GET', '/meta')).data.checkin;
  assert.equal(metaRun.runInProgress, true);
  assert.equal(metaRun.run.running, true);
  assert.equal(metaRun.run.done, 0, '尚未完成任何账号');
  const again = await ctx.api('POST', '/checkin/run', {});
  assert.equal(again.status, 409);
  assert.equal(again.data.error.code, 'checkin_run_in_progress');
  assert.equal(claims.length, 1, '不重复排队');
  ctx.backend.release('run', script.claim({ credit: 1 }));
  await ctx.drive(bj(`${TODAY} 07:30`));
  assert.equal(claims.length, 3, '三个账号各执行一次');
  for (let index = 1; index < claims.length; index += 1) {
    const gap = claims[index].at - claims[index - 1].at;
    assert.ok(gap >= 2000 && gap <= 5000, `后台串行间隔须在 [2000,5000]ms：${gap}`);
  }
  assert.equal(new Set(claims.map((item) => item.token)).size, 3);
  const finished = (await ctx.api('GET', '/meta')).data.checkin;
  assert.equal(finished.runInProgress, false);
  assert.equal(finished.run.running, false);
  assert.equal(finished.run.success, 3);
  assert.equal(finished.run.done, 3);
  assert.equal(finished.run.total, 3);
  assert.ok(finished.run.finishedAt >= finished.run.startedAt);
  // 全部已签 → 200，总数 0、跳过 3，非错误
  const rerun = await ctx.api('POST', '/checkin/run', {});
  assert.equal(rerun.status, 200);
  assert.deepEqual({ accepted: rerun.data.accepted, total: rerun.data.total, skipped: rerun.data.skipped }, { accepted: true, total: 0, skipped: 3 });
  await ctx.drive(AFTER_WINDOW);
  assert.equal(claims.length, 3, '已签账号在自动窗口也不再发请求');

  // 空池 → 200 总数 0
  const empty = await setupCheckin(t, { prefix: PREFIX, accounts: [] });
  const emptyRun = await empty.api('POST', '/checkin/run', {});
  assert.equal(emptyRun.status, 200);
  assert.deepEqual({ total: emptyRun.data.total, skipped: emptyRun.data.skipped }, { total: 0, skipped: 0 });

  // 不受自动签到开关影响
  const off = await setupCheckin(t, { prefix: PREFIX, accounts: [ACCOUNT_A, ACCOUNT_B] });
  const toggle = await off.api('PUT', '/checkin/settings', { autoCheckinEnabled: false });
  assert.equal(toggle.status, 200);
  const offClaims = trackClaims(off);
  const offRun = await off.api('POST', '/checkin/run', {});
  assert.equal(offRun.data.total, 2);
  await off.drive(bj(`${TODAY} 07:30`));
  assert.equal(offClaims.length, 2, '开关关闭时全部签到照常执行');
});

test('CK03-07 公共路由不可达：持有效网关 Key → 404；无 Key / 无效 Key → 401；任何路径形态都不可达且零上游调用', async (t) => {
  const ctx = await setupCheckin(t, { prefix: PREFIX, accounts: [ACCOUNT_A] });
  const id = (await accountsOf(ctx))[0].id;
  const keyRes = await ctx.api('POST', '/keys', { label: 'ck-key' });
  assert.equal(keyRes.status, 200);
  const key = keyRes.data.key;
  assert.match(key, /^wbk_[a-f0-9]{64}$/);
  const paths = [
    `/accounts/${id}/checkin`,
    '/checkin/run',
    '/v1/checkin/run',
    `/v1/accounts/${id}/checkin`,
    '/checkin',
    '/checkin/run/',
    '/checkin/settings',
    `/plugin-http/workbuddy-adapter/checkin/run`,
  ];
  const variants = [];
  for (const p of paths) {
    for (const method of ['POST', 'GET', 'PUT', 'DELETE']) {
      variants.push({ method, path: p, bodyText: method === 'GET' ? '' : '{}' });
      variants.push({ method, path: `${p}?force=true`, bodyText: method === 'GET' ? '' : '{}' });
    }
  }
  let withKey404 = 0;
  for (const variant of variants) {
    for (const headers of [
      { authorization: `Bearer ${key}` },
      { 'x-api-key': key },
      { authorization: 'Bearer wbk_not_a_valid_key_0000000000000000000000000000000000000000000000' },
      {},
    ]) {
      const res = await callGateway(ctx.service, { ...variant, headers }, {});
      assert.ok(res.status === 401 || res.status === 404, `${variant.method} ${variant.path} → ${res.status}`);
      if (headers.authorization === `Bearer ${key}` || headers['x-api-key'] === key) {
        assert.equal(res.status, 404, `持有效 Key：${variant.method} ${variant.path} 应 404 not_found`);
        assert.equal(res.body?.error?.code, 'not_found');
        withKey404 += 1;
      } else {
        assert.equal(res.status, 401, '无 Key / 无效 Key → 鉴权先于路由，401');
      }
    }
  }
  assert.ok(withKey404 >= paths.length * 8, '全部路径形态以有效 Key 访问均为 404');
  const totals = ctx.backend.counts;
  assert.equal(totals.status + totals.claim + totals.balance + totals.refresh, 0, '签到相关上游请求为 0');
  assert.equal((ctx.fake.state.httpCalls || []).filter((call) => String(call.url).includes('/checkin')).length, 0);
  assert.equal((ctx.fake.state.streamCalls || []).length, 0, '未触达任何上游（含流式通道）');
  assert.equal((await viewOf(ctx, id)).attempts + (await viewOf(ctx, id)).manualAttempts, 0, '未产生任何签到尝试');
});

test('CK03-08 删除账号 → 当日排期取消、签到记录一并删除；时钟推进后该账号零请求；其余账号照常', async (t) => {
  const ctx = await setupCheckin(t, { prefix: PREFIX, accounts: [ACCOUNT_A, ACCOUNT_B] });
  const [a, b] = await accountsOf(ctx);
  assert.ok(ctx.hooks().scheduled().some((item) => item.key === `acct:${a.id}`), '删除前有自动计时器');
  const removed = await ctx.api('DELETE', `/accounts/${a.id}`);
  assert.equal(removed.status, 200);
  assert.equal(ctx.hooks().scheduled().some((item) => item.key === `acct:${a.id}`), false, '当日排期已取消');
  const records = ctx.readRecords();
  for (const bucket of Object.values(records.days)) assert.equal(Object.hasOwn(bucket, a.id), false, '当日记录已删除');
  assert.equal(Object.hasOwn(records.last, a.id), false);
  await ctx.drive(AFTER_WINDOW);
  assert.equal(ctx.backend.callsOf('claim').filter((call) => call.token === 'ck-tok-a').length, 0, '已删账号零请求');
  assert.equal(ctx.backend.callsOf('status').filter((call) => call.token === 'ck-tok-a').length, 0);
  assert.equal(ctx.backend.callsOf('claim').filter((call) => call.token === 'ck-tok-b').length, 1, '其余账号照常');
  const list = await accountsOf(ctx);
  assert.equal(list.length, 1);
});

test('CK03-09 响应与日志不含登录凭据、uid 明文、上游原始文案；错误体字段为白名单', async (t) => {
  const ctx = await setupCheckin(t, { prefix: PREFIX, accounts: [ACCOUNT_A, ACCOUNT_B] });
  const [a, b] = await accountsOf(ctx);
  const SECRET_MSG = 'SECRET-MSG-7f3a9c上游原始文案';
  const SECRET_REQ = 'SECRET-REQ-9d2b';
  ctx.backend.setScripts('ck-tok-a', { claim: script.json(500, { code: 10001, msg: SECRET_MSG, requestId: SECRET_REQ, data: { activity_name: 'SECRET-ACT' } }) });
  ctx.backend.setScripts('ck-tok-b', { claim: script.json(401, { code: 401, msg: 'invalid token', requestId: SECRET_REQ }) });
  const bodies = [];
  for (const id of [a.id, b.id]) {
    const res = await ctx.api('POST', `/accounts/${id}/checkin`, {});
    bodies.push(JSON.stringify(res.data));
    assert.equal(JSON.stringify(res.data).includes(SECRET_MSG), false, '响应不回显上游文案');
    assert.equal(JSON.stringify(res.data).includes(SECRET_REQ), false, '响应不回显上游 requestId');
    assert.equal(JSON.stringify(res.data).includes('SECRET-ACT'), false, '响应不回显活动名');
  }
  ctx.vc.advanceTo(ctx.vc.now() + 3000);
  const errors = [
    await ctx.api('POST', `/accounts/${b.id}/checkin`, {}), // 409 auth expired
    await ctx.api('POST', '/accounts/acc_0000000000000000/checkin', {}), // 404
    await ctx.api('PUT', '/checkin/settings', { autoCheckinEnabled: 'yes' }), // 400
    await ctx.api('PUT', '/checkin/settings', { autoCheckinEnabled: true, force: true }), // 400
    await ctx.api('POST', '/checkin/run', { force: true }),
  ];
  for (const res of errors) {
    bodies.push(JSON.stringify(res.data));
    const keys = Object.keys(res.data.error || {});
    for (const key of keys) assert.ok(['code', 'message', 'accountId', 'limit'].includes(key), `错误体出现非白名单字段 ${key}`);
  }
  await ctx.drive(AFTER_WINDOW);
  const logText = JSON.stringify(ctx.fake.state.logs);
  const recordText = ctx.readFile('checkin-records.json');
  for (const text of [...bodies, logText, recordText]) {
    assertNoSecretsInValue(text, [...ctx.secrets, SECRET_MSG, SECRET_REQ, 'SECRET-ACT', 'invalid token']);
  }
  // 限次错误 extra.limit 为白名单字段
  for (let round = 0; round < 6; round += 1) {
    ctx.vc.advanceTo(ctx.vc.now() + 3000);
    await ctx.api('POST', `/accounts/${a.id}/checkin`, {});
  }
  const limited = await ctx.api('POST', `/accounts/${a.id}/checkin`, {});
  assert.equal(limited.status, 429);
  assert.equal(limited.data.error.code, 'checkin_manual_limit');
  assert.equal(limited.data.error.limit, 6);
  assert.deepEqual(Object.keys(limited.data.error).sort(), ['accountId', 'code', 'limit', 'message']);
});

test('CK03-S1（补充）T-14 时限预算：签到相关每个出站请求（状态 / 领取 / 回读 / 余额 / 签到前刷新）超时均为 5 秒，最坏 5 × 5s < 宿主 30 秒', async (t) => {
  const ctx = await setupCheckin(t, { prefix: PREFIX, accounts: [{ ...ACCOUNT_A, expiresIn: 30 }] }); // 临期令牌：流程含一次刷新
  const id = (await accountsOf(ctx))[0].id;
  // 回读：10001 多义 → 再发一次状态查询，使单流程请求数达到 3（状态 + 领取 + 回读）
  ctx.backend.setScripts('ck-tok-a', {
    status: [script.status(), script.already()],
    claim: script.json(200, { code: 10001, msg: '今天已签到，请明天再来' }),
  });
  const res = await ctx.api('POST', `/accounts/${id}/checkin`, {});
  assert.equal(res.status, 200);
  const steps = ctx.backend.calls.map((call) => call.step);
  assert.deepEqual(steps.filter((step) => step !== 'balance'), ['refresh', 'status', 'claim', 'status'], '刷新 → 状态 → 领取 → 回读');
  for (const call of ctx.backend.calls) {
    assert.equal(call.timeoutMs, CHECKIN_LIMITS.REQUEST_TIMEOUT_MS, `${call.step} 请求超时应为签到专用值`);
  }
  assert.ok(CHECKIN_LIMITS.REQUEST_TIMEOUT_MS <= 8000, 'T-14：签到专用单请求超时 ≤8 秒');
  // 最坏路径（同步单账号接口，返工修正）：签到前刷新 + 状态 + 领取 + 回读 + 余额同步 = 5 个请求（同步接口确实等待余额同步）
  assert.equal(CHECKIN_LIMITS.REQUEST_TIMEOUT_MS, 5_000, '单请求超时 5 秒');
  assert.ok(5 * CHECKIN_LIMITS.REQUEST_TIMEOUT_MS < 30_000, '最坏 5 × 5s = 25s 严格落在宿主 30 秒时限内');
  assert.equal(steps.filter((step) => step === 'balance').length + 0, 0, '已签短路路径（回读为已签）不触发余额同步');
  assert.equal(ctx.backend.callsOf('claim').length, 1);
  // 对照：既有「刷新账号信息」路径不传 timeoutMs 时沿用默认 15 秒（既有行为不变）
  ctx.backend.setScripts('ck-access-refreshed-1', { balance: { accounts: [{ CapacityUnit: 'credits', CapacitySize: 1, CycleCapacityRemain: 1 }] } });
  await ctx.api('POST', `/accounts/${id}/refresh`, {});
  const refreshCalls = ctx.backend.calls.filter((call) => call.token === 'ck-access-refreshed-1' && call.step === 'balance');
  assert.equal(refreshCalls.length, 1);
  assert.notEqual(refreshCalls[0].timeoutMs, CHECKIN_LIMITS.REQUEST_TIMEOUT_MS, '非签到路径不受签到超时影响');
});

/* AC-05 执行循环（换号/冷却/亲和/切换上限/autoSwitch/未知码）+ AC-06 输出后禁止重放 + AC-07 错误映射。 */
import assert from 'node:assert/strict';
import test from 'node:test';
import { apiCall, callGateway, parseSseFrames, sseScript, wbEnvelope } from './helpers.mjs';
import { MODEL_A, setupGateway } from './gateway-fixture.mjs';

const OK = (tag) => sseScript([{ t: 'frame', delta: { role: 'assistant' } }, { t: 'frame', delta: { content: `ok-${tag}` } }, { t: 'frame', delta: {}, finish_reason: 'stop' }, { t: 'done' }]);
const HTTP_FAIL = (status, code, msg = 'fail', shape = 'top') => ({ kind: 'http', status, envelope: wbEnvelope(shape, { code, msg }) });

function callsByToken(ctx) {
  return ctx.fake.state.streamCalls.map((call) => String(call.headers.authorization || '').replace('Bearer gw-access-token-', ''));
}

test('GEXEC-01 额度类（14018 / HTTP 402）→ 登记冷却 → 自动换 B → 成功；上游调用 2 次按账号隔离', async (t) => {
  for (const [label, first] of [['14018', HTTP_FAIL(200, 14018, '额度耗尽', 'error-nested')], ['HTTP 402', HTTP_FAIL(402, 0, 'payment required')]]) {
    await test(label, async (t2) => {
      const ctx = await setupGateway(t2, {
        accountCount: 2,
        scripts: { 0: first, 1: OK('b') },
      });
      const res = await ctx.call({ method: 'POST', path: '/v1/chat/completions', bodyText: JSON.stringify(ctx.chatBody()) });
      assert.equal(res.status, 200, res.raw);
      assert.equal(res.body.choices[0].message.content, 'ok-b');
      assert.deepEqual(callsByToken(ctx).sort(), ['1', '2']);
      const a = ctx.accountAt(0);
      const b = ctx.accountAt(1);
      assert.equal(a.stats.failures, 1);
      assert.equal(a.cooldown.kind, 'quota');
      assert.ok(a.cooldown.until > ctx.clock.value);
      assert.equal(b.stats.successes, 1);
      assert.equal(b.cooldown.until, 0);
      assert.equal(a.lastError.message.includes('额度耗尽'), false, '上游 msg 原文不落盘（P1-1）');
      assert.match(a.lastError.message, /upstream (envelope code|\d+ code)/);
    });
  }
});

test('GEXEC-02 上游限流：裸 429 带/不带 Retry-After → 短冷却（retry-after 优先）；6004 → 解析重置墙钟', async (t) => {
  // 裸 429 + Retry-After: 7 → 冷却 7s
  {
    const ctx = await setupGateway(t, { accountCount: 2, scripts: { 0: HTTP_FAIL(429, 0, 'slow down'), 1: OK('b') } });
    ctx.fake.state.streamCalls = [];
    const res = await ctx.call({ method: 'POST', path: '/v1/chat/completions', bodyText: JSON.stringify(ctx.chatBody()) });
    assert.equal(res.status, 200, res.raw);
    const a = ctx.service._internals.store.getAccount(ctx.accounts[0].id);
    assert.equal(a.cooldown.kind, 'temporary', '裸 429（无 6004）→ temporary 短冷却（与 scheduler 429 口径一致）');
    assert.equal(Math.round((a.cooldown.until - ctx.clock.value) / 1000), 10, '无 Retry-After → 既有默认 10s');
  }
  {
    const ctx = await setupGateway(t, { accountCount: 2, scripts: { 0: { ...HTTP_FAIL(429, 0, 'slow down'), headers: { 'retry-after': '30' } }, 1: OK('b') } });
    await ctx.call({ method: 'POST', path: '/v1/chat/completions', bodyText: JSON.stringify(ctx.chatBody()) });
    const a = ctx.service._internals.store.getAccount(ctx.accounts[0].id);
    assert.equal(Math.round((a.cooldown.until - ctx.clock.value) / 1000), 30, 'Retry-After 优先（temporary 下界 10s 既有口径）');
  }
  // 6004：msg 含 UTC+8 重置墙钟 → 冷却到该时刻（有界）
  {
    const baseNow = 1_700_000_000_000;
    const resetAt = new Date(baseNow + 30 * 60 * 1000 + 8 * 3600 * 1000); // 墙钟按 UTC+8 书写
    const pad = (n) => String(n).padStart(2, '0');
    const wall = `${resetAt.getUTCFullYear()}-${pad(resetAt.getUTCMonth() + 1)}-${pad(resetAt.getUTCDate())} ${pad(resetAt.getUTCHours())}:${pad(resetAt.getUTCMinutes())}:${pad(resetAt.getUTCSeconds())}`;
    const ctx = await setupGateway(t, {
      accountCount: 2,
      scripts: { 0: { kind: 'http', status: 429, envelope: { code: 6004, msg: `模型限额，将在 ${wall} UTC+8 重置` } }, 1: OK('b') },
    });
    await ctx.call({ method: 'POST', path: '/v1/chat/completions', bodyText: JSON.stringify(ctx.chatBody()) });
    const a = ctx.service._internals.store.getAccount(ctx.accounts[0].id);
    assert.equal(a.cooldown.kind, 'quota_window');
    const seconds = Math.round((a.cooldown.until - ctx.clock.value) / 1000);
    // 墙钟按 UTC+8 解释：重置时刻 = now + 30 分钟 → 冷却 ≈ 1800s（允许 ±2s）
    assert.ok(seconds >= 1798 && seconds <= 1802, `冷却应约 1800s（实际 ${seconds}s）`);
  }
});

test('GEXEC-03 登录失效（HTTP 401 / 流内 auth）→ 标记 authExpired + 冷却 → 换 B；reset-state 可解除', async (t) => {
  const ctx = await setupGateway(t, { accountCount: 2, scripts: { 0: HTTP_FAIL(401, 401, 'invalid token'), 1: OK('b') } });
  const res = await ctx.call({ method: 'POST', path: '/v1/chat/completions', bodyText: JSON.stringify(ctx.chatBody()) });
  assert.equal(res.status, 200, res.raw);
  const a = ctx.service._internals.store.getAccount(ctx.accounts[0].id);
  assert.equal(a.cooldown.kind, 'auth');
  assert.ok(a.cooldown.until > ctx.clock.value);
  assert.equal(a.authExpired, true, 'D-3（06-decision-03）：上游 401 → authExpired:true + 冷却');
  assert.equal(a.stats.failures, 1);
  // reset-state（管理页「重置状态」）可解除 authExpired 与冷却
  const reset = await apiCall(ctx.service, 'POST', `/accounts/${a.id}/reset-state`, {});
  assert.equal(reset.status, 200, JSON.stringify(reset.data));
  assert.equal(reset.data.authExpired, false);
  const cleared = ctx.service._internals.store.getAccount(a.id);
  assert.equal(cleared.authExpired, false, 'reset-state 清除 authExpired');
  assert.equal(cleared.cooldown.until, 0);

  // HTTP 200 + 错误包络（auth 类）同样置 authExpired
  {
    const ctx2 = await setupGateway(t, {
      accountCount: 2,
      scripts: { 0: { kind: 'http', status: 200, envelope: wbEnvelope('top', { code: 401, msg: 'invalid token' }) }, 1: OK('b') },
    });
    const r2 = await ctx2.call({ method: 'POST', path: '/v1/chat/completions', bodyText: JSON.stringify(ctx2.chatBody()) });
    assert.equal(r2.status, 200, r2.raw);
    assert.equal(ctx2.accountAt(0).authExpired, true);
    assert.equal(ctx2.accountAt(0).cooldown.kind, 'auth');
  }
  // 流内 auth 类错误帧（输出前）→ authExpired + 冷却；单账号耗尽 → 502 upstream_error
  {
    const ctx3 = await setupGateway(t, { accountCount: 1, scripts: { 0: sseScript([{ t: 'errorFrame', code: '401', message: 'invalid token' }]) } });
    const r3 = await ctx3.call({ method: 'POST', path: '/v1/chat/completions', bodyText: JSON.stringify(ctx3.chatBody({ stream: true })) });
    assert.equal(r3.status, 502, r3.raw);
    assert.equal(r3.body.error.code, 'upstream_error');
    assert.equal(ctx3.accountAt(0).authExpired, true);
    assert.equal(ctx3.accountAt(0).cooldown.kind, 'auth');
  }
});

test('GEXEC-04 换号耗尽（A、B、C 依次失败）→ 取最后一次类别；文案含尝试数不含账号信息；三账号状态如实更新', async (t) => {
  const ctx = await setupGateway(t, {
    accountCount: 3,
    scripts: { 0: HTTP_FAIL(402, 0, 'q'), 1: HTTP_FAIL(429, 0, 'r'), 2: HTTP_FAIL(503, 0, 'e') },
  });
  const res = await ctx.call({ method: 'POST', path: '/v1/chat/completions', bodyText: JSON.stringify(ctx.chatBody()) });
  assert.equal(res.status, 502, res.raw);
  assert.equal(res.body.error.code, 'upstream_error', '最后一次 5xx → 502（A-4）');
  assert.ok(res.body.error.message.includes('3'), `提示含已尝试账号数：${res.body.error.message}`);
  for (const secret of ['gw-access-token', 'gw-uid', ...ctx.accountIds]) {
    assert.equal(JSON.stringify(res.body).includes(secret), false, `响应不得含 ${secret}`);
  }
  assert.equal(ctx.fake.state.streamCalls.length, 3);
  assert.deepEqual(callsByToken(ctx), ['1', '2', '3']);
  for (const accountId of ctx.accountIds) {
    const account = ctx.service._internals.store.getAccount(accountId);
    assert.equal(account.stats.failures, 1);
  }
  const [a, b, c] = ctx.accountIds.map((id) => ctx.service._internals.store.getAccount(id));
  assert.equal(a.cooldown.kind, 'quota', 'A（402 额度类）登记冷却');
  assert.equal(b.cooldown.kind, 'temporary', 'B（429 限流）登记短冷却');
  assert.equal(c.errCount, 1, 'C（503 5xx）累计错误阈值（未达阈值不冷却）');
  assert.equal(c.cooldown.until, 0);
});

test('D1-01 返工 D-1：输出前首帧流内错误帧 14018 → 登记冷却并换 B 成功（流式与非流式）', async (t) => {
  for (const stream of [true, false]) {
    await test(stream ? 'stream' : 'non-stream', async (t2) => {
      const ctx = await setupGateway(t2, {
        accountCount: 2,
        scripts: { 0: sseScript([{ t: 'errorFrame', code: '14018', message: 'credits exhausted' }]), 1: OK('b') },
      });
      const res = await ctx.call({ method: 'POST', path: '/v1/chat/completions', bodyText: JSON.stringify(ctx.chatBody({ stream })) });
      assert.equal(res.status, 200, res.raw);
      if (stream) {
        assert.equal(res.response.headers['content-type'], 'text/event-stream; charset=utf-8');
        const frames = parseSseFrames(res.raw);
        assert.equal(frames.at(-1), '[DONE]');
        const text = frames.filter((frame) => frame !== '[DONE]').map((frame) => frame.choices[0].delta.content || '').join('');
        assert.equal(text, 'ok-b');
      } else {
        assert.equal(res.body.choices[0].message.content, 'ok-b');
      }
      assert.deepEqual(callsByToken(ctx), ['1', '2'], '首帧错误帧后换号（A→B）');
      assert.equal(ctx.fake.state.streamCalls.length, 2);
      const a = ctx.accountAt(0);
      assert.equal(a.cooldown.kind, 'quota');
      assert.equal(a.stats.failures, 1);
      assert.equal(a.lastError.message.includes('credits exhausted'), false, '上游错误正文不落盘');
      assert.equal(ctx.accountAt(1).stats.successes, 1);
    });
  }
});

test('D1-02 返工 D-1：输出前首帧流内错误帧 6004 → 429 rate_limit_exceeded；不换号', async (t) => {
  // 单账号（无可换账号）→ 耗尽按 externalForOutcome(quota_window) = rate_limited 429
  {
    const baseNow = 1_700_000_000_000;
    const resetAt = new Date(baseNow + 30 * 60 * 1000 + 8 * 3600 * 1000);
    const pad = (n) => String(n).padStart(2, '0');
    const wall = `${resetAt.getUTCFullYear()}-${pad(resetAt.getUTCMonth() + 1)}-${pad(resetAt.getUTCDate())} ${pad(resetAt.getUTCHours())}:${pad(resetAt.getUTCMinutes())}:${pad(resetAt.getUTCSeconds())}`;
    const ctx = await setupGateway(t, {
      accountCount: 1,
      scripts: { 0: sseScript([{ t: 'errorFrame', code: '6004', message: `模型限额，将在 ${wall} UTC+8 重置` }]) },
    });
    const res = await ctx.call({ method: 'POST', path: '/v1/chat/completions', bodyText: JSON.stringify(ctx.chatBody({ stream: true })) });
    assert.equal(res.status, 429, res.raw);
    assert.equal(res.body.error.code, 'rate_limit_exceeded');
    assert.equal(res.body.error.type, 'rate_limit_error');
    assert.equal(res.response.headers['content-type'], 'application/json; charset=utf-8');
    assert.equal(ctx.fake.state.streamCalls.length, 1, '不换号');
    const a = ctx.accountAt(0);
    assert.equal(a.cooldown.kind, 'quota_window');
    const seconds = Math.round((a.cooldown.until - ctx.clock.value) / 1000);
    assert.ok(seconds >= 1798 && seconds <= 1802, `冷却应约 1800s（实际 ${seconds}s）`);
    assert.equal(res.raw.includes('[DONE]'), false);
    assert.equal(res.raw.includes('6004'), false, '响应不含上游业务码');
  }
  // 两账号 + autoSwitchOn429 关闭：同样不换号 → 429
  {
    const ctx = await setupGateway(t, {
      accountCount: 2,
      config: { autoSwitchOn429: false },
      scripts: { 0: sseScript([{ t: 'errorFrame', code: '6004', message: 'quota window' }]), 1: OK('b') },
    });
    const res = await ctx.call({ method: 'POST', path: '/v1/chat/completions', bodyText: JSON.stringify(ctx.chatBody({ stream: true })) });
    assert.equal(res.status, 429, res.raw);
    assert.equal(res.body.error.code, 'rate_limit_exceeded');
    assert.equal(ctx.fake.state.streamCalls.length, 1, '关闭自动换号时不换号');
  }
});

test('D1-03 返工 D-1：11140（restricted）与 HTTP 同路径——冷却换号，耗尽映射 402 quota_exceeded（决策 03）', async (t) => {
  {
    const ctx = await setupGateway(t, {
      accountCount: 2,
      scripts: {
        0: sseScript([{ t: 'errorFrame', code: '11140', message: 'account restricted' }]),
        1: sseScript([{ t: 'errorFrame', code: '11140', message: 'account restricted' }]),
      },
    });
    const res = await ctx.call({ method: 'POST', path: '/v1/chat/completions', bodyText: JSON.stringify(ctx.chatBody({ stream: true })) });
    assert.equal(res.status, 402, res.raw);
    assert.equal(res.body.error.code, 'quota_exceeded');
    assert.equal(ctx.fake.state.streamCalls.length, 2);
    for (const accountId of ctx.accountIds) {
      const account = ctx.service._internals.store.getAccount(accountId);
      assert.equal(account.cooldown.kind, 'restricted');
    }
  }
  {
    const ctx = await setupGateway(t, {
      accountCount: 2,
      scripts: { 0: HTTP_FAIL(400, 11140, 'restricted', 'top'), 1: OK('b') },
    });
    const res = await ctx.call({ method: 'POST', path: '/v1/chat/completions', bodyText: JSON.stringify(ctx.chatBody()) });
    assert.equal(res.status, 200, res.raw);
    assert.equal(res.body.choices[0].message.content, 'ok-b');
    assert.equal(ctx.accountAt(0).cooldown.kind, 'restricted');
  }
});

test('GEXEC-05 内容审核拒绝（11128 / moderation 文案）→ 立即 400 content_policy_violation，不换号、不冷却', async (t) => {
  for (const [label, script] of [
    ['11128', HTTP_FAIL(400, 11128, 'Illegal API invocation from an unapproved channel')],
    ['moderation 文案', HTTP_FAIL(400, 0, 'request blocked by content moderation')],
  ]) {
    await test(label, async (t2) => {
      const ctx = await setupGateway(t2, { accountCount: 2, scripts: { 0: script, 1: OK('b') } });
      const res = await ctx.call({ method: 'POST', path: '/v1/chat/completions', bodyText: JSON.stringify(ctx.chatBody()) });
      assert.equal(res.status, 400, res.raw);
      assert.equal(res.body.error.code, 'content_policy_violation');
      assert.equal(ctx.fake.state.streamCalls.length, 1, '不换号');
      const a = ctx.service._internals.store.getAccount(ctx.accounts[0].id);
      assert.equal(a.cooldown.until, 0, '不冷却');
      assert.equal(a.errCount, 0, '不累计错误阈值');
    });
  }
});

test('GEXEC-06/07/08 会话亲和：同 Key+同 x-session-id+同模型命中同账号；绑定账号冷却后换号并更新；prompt_cache_key 回退；头优先；隔离', async (t) => {
  const ctx = await setupGateway(t, { accountCount: 3, scripts: { 0: OK('a'), 1: OK('b'), 2: OK('c') } });
  const first = await ctx.call({ method: 'POST', path: '/v1/chat/completions', headers: { 'x-session-id': 'sess-1' }, bodyText: JSON.stringify(ctx.chatBody()) });
  assert.equal(first.status, 200, first.raw);
  const firstAccount = callsByToken(ctx).at(-1);
  const second = await ctx.call({ method: 'POST', path: '/v1/chat/completions', headers: { 'x-session-id': 'sess-1' }, bodyText: JSON.stringify(ctx.chatBody()) });
  assert.equal(second.body.choices[0].message.content, first.body.choices[0].message.content, '同会话同模型命中同账号');
  assert.equal(callsByToken(ctx).at(-1), firstAccount);
  const bindings = ctx.service._internals.store.readBindings();
  const keys = Object.keys(bindings.bindings);
  assert.equal(keys.length, 1);
  assert.equal(keys[0].split('|')[0], ctx.keyId, '租户范围 = Key 记录 id（非明文/哈希）');
  assert.equal(keys[0].includes('sess-1'), false, '原始会话标识不落盘（存哈希）');
  assert.match(keys[0].split('|')[1], /^[a-f0-9]{32}$/);

  // 不同 x-session-id → 可选不同账号，不共享绑定
  const other = await ctx.call({ method: 'POST', path: '/v1/chat/completions', headers: { 'x-session-id': 'sess-2' }, bodyText: JSON.stringify(ctx.chatBody()) });
  assert.equal(other.status, 200);
  assert.equal(Object.keys(ctx.service._internals.store.readBindings().bindings).length, 2);

  // 不同模型不共享绑定
  const otherModel = await ctx.call({ method: 'POST', path: '/v1/chat/completions', headers: { 'x-session-id': 'sess-1' }, bodyText: JSON.stringify(ctx.chatBody({ model: 'glm-5.2' })) });
  assert.equal(otherModel.status, 200);
  assert.equal(Object.keys(ctx.service._internals.store.readBindings().bindings).length, 3);

  // 绑定账号冷却后 → 下一次换号并更新绑定
  const boundId = ctx.accounts[Number(firstAccount) - 1].id;
  await ctx.service._internals.store.mutateAccount(boundId, () => ({ cooldown: { until: ctx.clock.value + 600_000, kind: 'quota', reason: 'quota', setAt: ctx.clock.value } }));
  const afterCool = await ctx.call({ method: 'POST', path: '/v1/chat/completions', headers: { 'x-session-id': 'sess-1' }, bodyText: JSON.stringify(ctx.chatBody()) });
  assert.equal(afterCool.status, 200);
  assert.notEqual(callsByToken(ctx).at(-1), firstAccount, '绑定账号不可用 → 换号');
  const rebound = Object.values(ctx.service._internals.store.readBindings().bindings).find((entry) => entry.model === MODEL_A);
  assert.notEqual(rebound.accountId, boundId, '绑定已更新');

  // prompt_cache_key 回退（裁决 1）：无 x-session-id 时用请求体 prompt_cache_key → 亲和生效
  const ctx2 = await setupGateway(t, { accountCount: 2, scripts: { 0: OK('a'), 1: OK('b') } });
  const p1 = await ctx2.call({ method: 'POST', path: '/v1/chat/completions', bodyText: JSON.stringify(ctx2.chatBody({ prompt_cache_key: 'pc-1' })) });
  const p2 = await ctx2.call({ method: 'POST', path: '/v1/chat/completions', bodyText: JSON.stringify(ctx2.chatBody({ prompt_cache_key: 'pc-1' })) });
  assert.equal(p2.body.choices[0].message.content, p1.body.choices[0].message.content);
  // 头优先：x-session-id 与 prompt_cache_key 都有 → 以头为准
  const p3 = await ctx2.call({ method: 'POST', path: '/v1/chat/completions', headers: { 'x-session-id': 'head-1' }, bodyText: JSON.stringify(ctx2.chatBody({ prompt_cache_key: 'pc-1' })) });
  assert.equal(p3.status, 200);
  assert.equal(Object.keys(ctx2.service._internals.store.readBindings().bindings).length, 2);
  // 都缺 → 不做亲和
  const ctx3 = await setupGateway(t, { accountCount: 2 });
  await ctx3.call({ method: 'POST', path: '/v1/chat/completions', bodyText: JSON.stringify(ctx3.chatBody()) });
  assert.equal(Object.keys(ctx3.service._internals.store.readBindings().bindings).length, 0);
});

test('GEXEC-09 切换上限：60 秒内同会话同模型重绑超上限 → 429 rate_limit_exceeded', async (t) => {
  const ctx = await setupGateway(t, { accountCount: 5, scripts: { 0: OK('a'), 1: OK('b'), 2: OK('c'), 3: OK('d'), 4: OK('e') } });
  const send = () => ctx.call({ method: 'POST', path: '/v1/chat/completions', headers: { 'x-session-id': 'switch' }, bodyText: JSON.stringify(ctx.chatBody()) });
  // 连续让绑定账号进入冷却，迫使重绑
  let lastStatus = 200;
  for (let round = 0; round < 6; round += 1) {
    const res = await send();
    lastStatus = res.status;
    if (res.status === 429) break;
    const bound = Object.values(ctx.service._internals.store.readBindings().bindings).find((entry) => entry.model === MODEL_A);
    await ctx.service._internals.store.mutateAccount(bound.accountId, () => ({ cooldown: { until: ctx.clock.value + 600_000, kind: 'quota', reason: 'quota', setAt: ctx.clock.value } }));
  }
  assert.equal(lastStatus, 429, '超过 MAX_SESSION_SWITCHES=3 → 429');
});

test('GEXEC-10 autoSwitchOn429 关闭 → 不换号，首个账号错误直接映射；上游调用 1 次', async (t) => {
  const ctx = await setupGateway(t, { accountCount: 3, config: { autoSwitchOn429: false }, scripts: { 0: HTTP_FAIL(429, 0, 'r'), 1: OK('b'), 2: OK('c') } });
  const res = await ctx.call({ method: 'POST', path: '/v1/chat/completions', bodyText: JSON.stringify(ctx.chatBody()) });
  assert.equal(res.status, 429, res.raw);
  assert.equal(res.body.error.code, 'rate_limit_exceeded');
  assert.equal(ctx.fake.state.streamCalls.length, 1);
});

test('GEXEC-11/12 未知业务码归上游错误类（可在尝试数内换号）；重试不重复选同一账号', async (t) => {
  const ctx = await setupGateway(t, { accountCount: 3, scripts: { 0: HTTP_FAIL(500, '99999', 'weird', 'data'), 1: OK('b'), 2: OK('c') } });
  const res = await ctx.call({ method: 'POST', path: '/v1/chat/completions', bodyText: JSON.stringify(ctx.chatBody()) });
  assert.equal(res.status, 200, res.raw);
  assert.deepEqual(callsByToken(ctx), ['1', '2'], 'triedIds 去重：不重复选 1');
  const a = ctx.service._internals.store.getAccount(ctx.accounts[0].id);
  assert.equal(a.stats.lastOutcome, 'error');
});

test('GREPLAY-01/02/03/04 输出后禁止重放：首帧后断流 / 错误事件 → 仅一帧 error + end；无 [DONE]；不换号；账号如实登记', async (t) => {
  const scenarios = [
    ['断流', sseScript([{ t: 'frame', delta: { role: 'assistant' } }, { t: 'frame', delta: { content: '部分' } }, { t: 'abort' }]), 'transport', 'upstream_error'],
    ['流内错误帧 6004', sseScript([{ t: 'frame', delta: { role: 'assistant' } }, { t: 'frame', delta: { content: '部分' } }, { t: 'errorFrame', code: '6004', message: 'quota', } ]), 'quota_window', 'upstream_error'],
    ['流内错误帧 14018', sseScript([{ t: 'frame', delta: { role: 'assistant' } }, { t: 'errorFrame', code: '14018', message: 'credits' }]), 'quota', 'upstream_error'],
  ];
  for (const [label, script, outcome, externalCode] of scenarios) {
    await test(label, async (t2) => {
      const ctx = await setupGateway(t2, { accountCount: 2, scripts: { 0: script, 1: OK('b') } });
      const res = await ctx.call({ method: 'POST', path: '/v1/chat/completions', bodyText: JSON.stringify(ctx.chatBody({ stream: true })) });
      assert.equal(res.status, 200);
      assert.equal(res.response.headers['content-type'], 'text/event-stream; charset=utf-8');
      assert.equal(res.response.writableEnded, true);
      const frames = parseSseFrames(res.raw);
      assert.equal(frames.includes('[DONE]'), false, '错误后不写 [DONE]');
      const errorFrames = frames.filter((frame) => frame && frame.error);
      assert.equal(errorFrames.length, 1, '恰一帧 error');
      assert.equal(errorFrames[0].error.code, externalCode);
      const errorText = JSON.stringify(errorFrames[0]);
      for (const secret of ['gw-access-token', 'gw-uid', 'upstream-req-1', 'credit', 'quota', 'requestId']) {
        assert.equal(errorText.includes(secret), false, `错误帧含上游细节：${secret}`);
      }
      assert.equal(ctx.fake.state.streamCalls.length, 1, '输出后不换号、不重放');
      const a = ctx.service._internals.store.getAccount(ctx.accounts[0].id);
      assert.equal(a.stats.lastOutcome, outcome, '账号按类别如实登记（AC-06.3）');
      assert.equal(a.stats.failures, 1);
    });
  }
});

test('GREPLAY-05 超时注入（输出后）→ 504 upstream_timeout 错误帧；（输出前）→ 504 状态码', async (t) => {
  // 输出后：宿主出站「超时」中断
  {
    const ctx = await setupGateway(t, {
      accountCount: 1,
      scripts: { 0: sseScript([{ t: 'frame', delta: { role: 'assistant' } }, { t: 'frame', delta: { content: 'x' } }, { t: 'frame', delta: { content: 'y' } }, { t: 'frame', delta: { content: 'z' } }]) },
    });
    // 让上游在第 3 块后抛 timeout（探测已消费首块，此处按上游块计数）
    const original = ctx.fake.host.http.stream;
    ctx.fake.host.http.stream = async (req) => {
      const result = await original(req);
      const gen = result.body[Symbol.asyncIterator]();
      let count = 0;
      return {
        ...result,
        body: {
          async *[Symbol.asyncIterator]() {
            for (;;) {
              const next = await gen.next();
              if (next.done) return;
              count += 1;
              if (count >= 3) throw Object.assign(new Error('request timed out'), { code: 'timeout' });
              yield next.value;
            }
          },
        },
      };
    };
    const res = await ctx.call({ method: 'POST', path: '/v1/chat/completions', bodyText: JSON.stringify(ctx.chatBody({ stream: true })) });
    const frames = parseSseFrames(res.raw);
    const errorFrames = frames.filter((frame) => frame && frame.error);
    assert.equal(errorFrames.length, 1);
    assert.equal(errorFrames[0].error.code, 'upstream_timeout');
    assert.equal(frames.includes('[DONE]'), false);
  }
  // 输出前：首包前超时 → 504
  {
    const ctx = await setupGateway(t, { accountCount: 1 });
    ctx.fake.host.http.stream = async () => {
      throw Object.assign(new Error('first byte timeout'), { code: 'timeout' });
    };
    const res = await ctx.call({ method: 'POST', path: '/v1/chat/completions', bodyText: JSON.stringify(ctx.chatBody()) });
    assert.equal(res.status, 504, res.raw);
    assert.equal(res.body.error.code, 'upstream_timeout');
  }
});

test('GERR-07/08/09 表行：5xx 耗尽 502；宿主 API 级失败（rate_limited/network_denied）不冷却不换号', async (t) => {
  // 换号耗尽末次 5xx → 502（GEXEC-04 已覆盖 503）；此处覆盖宿主级失败
  {
    const ctx = await setupGateway(t, { accountCount: 2 });
    ctx.fake.host.http.stream = async () => {
      throw Object.assign(new Error('too many'), { code: 'rate_limited' });
    };
    const res = await ctx.call({ method: 'POST', path: '/v1/chat/completions', bodyText: JSON.stringify(ctx.chatBody()) });
    assert.equal(res.status, 429, res.raw);
    assert.equal(res.body.error.code, 'rate_limit_exceeded');
    assert.equal(res.response.headers['retry-after'], '5');
    assert.match(res.response.headers['retry-after'], /^\d+$/, 'Retry-After 纯数字秒');
    assert.equal(ctx.fake.state.streamCalls.length, 0, '宿主级失败不消耗上游调用');
    for (const accountId of ctx.accountIds) {
      const account = ctx.service._internals.store.getAccount(accountId);
      assert.equal(account.cooldown.until, 0, '宿主 API 失败不冷却账号（P1-6）');
      assert.equal(account.stats.requests, 0);
    }
  }
  {
    const ctx = await setupGateway(t, { accountCount: 1 });
    ctx.fake.host.http.stream = async () => {
      throw Object.assign(new Error('denied'), { code: 'network_denied' });
    };
    const res = await ctx.call({ method: 'POST', path: '/v1/chat/completions', bodyText: JSON.stringify(ctx.chatBody()) });
    assert.equal(res.status, 502);
    assert.equal(res.body.error.code, 'upstream_error');
  }
});

test('GERR-11/12 错误 type 与 code 清单一致；message 固定可枚举；流中错误只经 SSE（无第二个 JSON 体）', async (t) => {
  const { GATEWAY_ERRORS } = await import('../src/gateway.js');
  const expectedTypes = {
    invalid_api_key: 'authentication_error',
    service_unavailable: 'service_unavailable_error',
    quota_exceeded: 'quota_exceeded_error',
    model_not_found: 'invalid_request_error',
    invalid_request_error: 'invalid_request_error',
    content_policy_violation: 'invalid_request_error',
    rate_limit_exceeded: 'rate_limit_error',
    upstream_error: 'api_error',
    upstream_timeout: 'gateway_timeout_error',
    not_found: 'invalid_request_error',
  };
  const seen = new Set();
  for (const spec of Object.values(GATEWAY_ERRORS)) {
    assert.equal(spec.type, expectedTypes[spec.code], `${spec.code} type`);
    seen.add(spec.code);
  }
  for (const code of Object.keys(expectedTypes)) assert.ok(seen.has(code), `缺少 ${code}`);
  // 流中错误只经 SSE：已发头、无 JSON 错误体
  const ctx = await setupGateway(t, { accountCount: 1, scripts: { 0: sseScript([{ t: 'frame', delta: { content: 'a' } }, { t: 'abort' }]) } });
  const res = await ctx.call({ method: 'POST', path: '/v1/chat/completions', bodyText: JSON.stringify(ctx.chatBody({ stream: true })) });
  assert.equal(res.response.headersSent, true);
  assert.equal(res.response.headers['content-type'], 'text/event-stream; charset=utf-8');
  assert.equal(res.raw.trim().startsWith('{"error"'), false, '响应是 SSE 文本，非 JSON 错误体');
});

test('P1-4 出站头与缓存标识完全由插件派生：客户端头不进上游、原始会话标识不出站', async (t) => {
  const ctx = await setupGateway(t, { accountCount: 2, scripts: { 0: OK('a'), 1: OK('b') } });
  const body = (extra = {}) => JSON.stringify(ctx.chatBody({ prompt_cache_key: 'client-raw-cache-key', ...extra }));
  const reqHeaders = {
    'x-session-id': 'sess-raw-123',
    'user-agent': 'client-ua/1.0',
    'openai-organization': 'org-client',
    'openai-project': 'proj-client',
    'anthropic-version': '2023-06-01',
    'accept-language': 'fr-FR',
  };
  const first = await ctx.call({ method: 'POST', path: '/v1/chat/completions', headers: reqHeaders, bodyText: body() });
  assert.equal(first.status, 200, first.raw);
  const call = ctx.fake.state.streamCalls[0];
  const headers = call.headers;
  const upstreamBody = JSON.parse(call.body);
  assert.equal(headers.authorization, `Bearer ${ctx.tokens[0]}`, '出站 Authorization 只来自所选账号 AccessToken，不是入站 Key');
  assert.notEqual(headers['user-agent'], 'client-ua/1.0');
  assert.match(headers['user-agent'], /WorkBuddy/);
  for (const name of ['openai-organization', 'openai-project', 'anthropic-version', 'x-device-token']) {
    assert.equal(headers[name], undefined, `入站头 ${name} 不得进入上游请求`);
  }
  // v0.3.8：accept-language / x-session-id 由插件主动派生标准值，不透传入站值（fr-FR / sess-raw-123）
  assert.equal(headers['accept-language'], 'zh-CN', '上游 accept-language 为插件标准值，非入站 fr-FR');
  assert.match(headers['x-session-id'], /^[a-f0-9]{36}$/, '上游 x-session-id 为插件按 uid 派生的设备指纹');
  assert.notEqual(headers['x-session-id'], 'sess-raw-123');
  assert.match(headers['x-conversation-id'], /^[a-f0-9]{32}$/);
  assert.match(headers['x-conversation-request-id'], /^[a-f0-9]{32}$/);
  assert.equal(headers['x-conversation-message-id'], headers['x-conversation-request-id']);
  assert.match(headers['x-request-id'], /^[a-f0-9]{32}$/);
  assert.match(upstreamBody.prompt_cache_key, /^wb-[a-f0-9]{24}$/, '出站 prompt_cache_key 为插件派生');
  assert.notEqual(upstreamBody.prompt_cache_key, 'client-raw-cache-key');
  const wire = JSON.stringify({ headers, body: upstreamBody });
  for (const raw of ['client-raw-cache-key', 'sess-raw-123', 'client-ua/1.0', 'org-client', 'proj-client', ctx.rawKey, 'wbk_']) {
    assert.equal(wire.includes(raw), false, `原始客户端值 ${raw} 不得出站`);
  }
  // 不同会话 → 不同派生标识；同会话同账号 → 稳定
  const second = await ctx.call({ method: 'POST', path: '/v1/chat/completions', headers: { 'x-session-id': 'sess-raw-123' }, bodyText: body() });
  assert.equal(second.status, 200);
  const call2 = ctx.fake.state.streamCalls.at(-1);
  assert.equal(call2.headers['x-conversation-id'], headers['x-conversation-id'], '同账号同会话派生值稳定');
  assert.equal(JSON.parse(call2.body).prompt_cache_key, upstreamBody.prompt_cache_key);
  const other = await ctx.call({ method: 'POST', path: '/v1/chat/completions', headers: { 'x-session-id': 'sess-raw-999' }, bodyText: body() });
  assert.equal(other.status, 200);
  const call3 = ctx.fake.state.streamCalls.at(-1);
  assert.notEqual(call3.headers['x-conversation-id'], headers['x-conversation-id']);
  assert.notEqual(JSON.parse(call3.body).prompt_cache_key, upstreamBody.prompt_cache_key);
});

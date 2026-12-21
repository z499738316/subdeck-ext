/* AC-07 错误映射表逐行（GERR）：状态码/ code / type / 固定文案 / Retry-After / 流中错误仅 SSE。 */
import assert from 'node:assert/strict';
import test from 'node:test';
import { GATEWAY_ERRORS } from '../src/gateway.js';
import { GATEWAY_ERROR_TYPES } from '../src/constants.js';
import { parseSseFrames, sseScript, wbEnvelope } from './helpers.mjs';
import { MODEL_A, setupGateway } from './gateway-fixture.mjs';

// [status, code, GATEWAY_ERRORS 类别键]
const AC07_TABLE = [
  [401, 'invalid_api_key', 'invalid_key'],
  [400, 'invalid_request_error', 'invalid_request'],
  [404, 'model_not_found', 'model_not_found'],
  [400, 'content_policy_violation', 'content_policy'],
  [402, 'quota_exceeded', 'quota_exhausted'],
  [429, 'rate_limit_exceeded', 'rate_limited'],
  [502, 'upstream_error', 'upstream_error'],
  [503, 'service_unavailable', 'service_unavailable'],
  [504, 'upstream_timeout', 'upstream_timeout'],
  [404, 'not_found', 'not_found'],
];

test('GERR-11 错误映射表集中在 GATEWAY_ERRORS（status/code/type/固定文案），与 AC-07 十行逐项对齐', () => {
  for (const [status, code, category] of AC07_TABLE) {
    const spec = GATEWAY_ERRORS[category];
    assert.ok(spec, `缺少类别 ${category}`);
    assert.equal(spec.status, status, `${category} 状态码`);
    assert.equal(spec.code, code, `${category} code`);
    assert.equal(typeof spec.message, 'string');
    assert.ok(spec.message.length > 0);
    assert.equal(typeof spec.type, 'string');
  }
  // 所有 type 在 OpenAI 惯例集内
  const types = new Set([
    'authentication_error',
    'invalid_request_error',
    'quota_exceeded_error',
    'rate_limit_error',
    'api_error',
    'gateway_timeout_error',
    'service_unavailable_error',
  ]);
  for (const spec of Object.values(GATEWAY_ERRORS)) {
    assert.ok(types.has(spec.type), `未知 type ${spec.type}`);
    // R2：GATEWAY_ERRORS.type 与 constants.GATEWAY_ERROR_TYPES 同表（writeSseError 流中错误帧同表查 type）
    assert.equal(spec.type, GATEWAY_ERROR_TYPES[spec.code], `${spec.code} 与 GATEWAY_ERROR_TYPES 不一致`);
    // 固定安全文案：不含上游地址、账号字段、业务码字样、trace 信息
    for (const banned of ['workbuddy.cn', 'workbuddy.ai', 'gw-access-token', 'requestId', 'stack', 'uid', '14104', '6004', '14018', '11128']) {
      assert.equal(spec.message.includes(banned), false, `固定文案含敏感词：${banned}`);
    }
  }
});

test('GERR-03 模型不存在判定（上游 client_error "model [x] not found"）→ 404 model_not_found；不换号', async (t) => {
  const ctx = await setupGateway(t, {
    accountCount: 2,
    scripts: { 0: { kind: 'http', status: 400, envelope: wbEnvelope('top', { code: 11102, msg: 'model [unknown] not found' }) }, 1: sseScript([{ t: 'done' }]) },
  });
  const res = await ctx.call({ method: 'POST', path: '/v1/chat/completions', bodyText: JSON.stringify(ctx.chatBody()) });
  assert.equal(res.status, 404, res.raw);
  assert.equal(res.body.error.code, 'model_not_found');
  assert.equal(ctx.fake.state.streamCalls.length, 1);
});

test('GERR-04 内容审核拒绝（11128）→ 400 content_policy_violation 固定文案，无上游 msg 原文', async (t) => {
  const ctx = await setupGateway(t, {
    accountCount: 1,
    scripts: { 0: { kind: 'http', status: 400, envelope: { code: 11128, msg: 'Illegal API invocation from an unapproved channel' } } },
  });
  const res = await ctx.call({ method: 'POST', path: '/v1/chat/completions', bodyText: JSON.stringify(ctx.chatBody()) });
  assert.equal(res.status, 400);
  assert.equal(res.body.error.code, 'content_policy_violation');
  assert.equal(JSON.stringify(res.body).includes('Illegal API'), false);
  assert.equal(JSON.stringify(res.body).includes('11128'), false);
});

test('GERR-06 换号耗尽末次限流 → 429 rate_limit_exceeded；GERR-05 末次额度 → 402；GERR-09 末次超时 → 504', async (t) => {
  const scenarios = [
    ['429', { kind: 'http', status: 429, envelope: { code: 0, msg: 'rate' } }, 429, 'rate_limit_exceeded'],
    ['402', { kind: 'http', status: 402, envelope: { code: 0, msg: 'q' } }, 402, 'quota_exceeded'],
    ['504', { kind: 'fail', code: 'timeout', message: 'timeout' }, 504, 'upstream_timeout'],
  ];
  for (const [label, script, status, code] of scenarios) {
    await test(label, async (t2) => {
      const ctx = await setupGateway(t2, { accountCount: 2, scripts: { 0: script, 1: script } });
      const res = await ctx.call({ method: 'POST', path: '/v1/chat/completions', bodyText: JSON.stringify(ctx.chatBody()) });
      assert.equal(res.status, status, `${label}: ${res.raw}`);
      assert.equal(res.body.error.code, code);
    });
  }
});

test('GERR-12 Retry-After 恒为纯数字秒；错误 message 在固定文案集合内且不含上游细节', async (t) => {
  const ctx = await setupGateway(t, { accountCount: 1 });
  ctx.fake.host.http.stream = async () => {
    throw Object.assign(new Error('too many'), { code: 'rate_limited' });
  };
  const res = await ctx.call({ method: 'POST', path: '/v1/chat/completions', bodyText: JSON.stringify(ctx.chatBody()) });
  assert.equal(res.status, 429);
  assert.match(res.response.headers['retry-after'], /^\d+$/);
  const allowedMessages = new Set([
    ...Object.values(GATEWAY_ERRORS).map((spec) => spec.message),
  ]);
  // 错误 message 为固定文案或其「已尝试 N 个账号」变体
  const message = res.body.error.message;
  assert.ok(
    allowedMessages.has(message) || /^.+（已尝试 \d+ 个账号）$/.test(message),
    `message 不在固定集合：${message}`,
  );
});

test('GERR-13 流中错误只能经 SSE 错误帧表达（发头后无第二 JSON 错误体）；GERR-10 未知路径 404', async (t) => {
  const ctx = await setupGateway(t, {
    accountCount: 1,
    scripts: { 0: sseScript([{ t: 'frame', delta: { content: 'x' } }, { t: 'errorFrame', code: '6004', message: 'quota msg' }]) },
  });
  const res = await ctx.call({ method: 'POST', path: '/v1/chat/completions', bodyText: JSON.stringify(ctx.chatBody({ stream: true })) });
  assert.equal(res.response.headers['content-type'], 'text/event-stream; charset=utf-8');
  const frames = parseSseFrames(res.raw);
  const errorFrames = frames.filter((frame) => frame && frame.error);
  assert.equal(errorFrames.length, 1);
  assert.equal(errorFrames[0].error.type, GATEWAY_ERROR_TYPES.upstream_error, '流中错误帧 type 查 GATEWAY_ERROR_TYPES');
  const text = res.raw.trim();
  assert.equal(text.startsWith('{"error"'), false, '无独立 JSON 错误体');
  assert.equal(res.raw.includes('quota msg'), false, '不含上游错误正文');
  assert.equal(res.raw.includes('requestId'), false);
  const notFound = await ctx.call({ method: 'GET', path: '/v1/unknown' });
  assert.equal(notFound.status, 404);
  assert.equal(notFound.body.error.code, 'not_found');
});

test('GERR-14 错误包络三形态（top/error-nested/data）与数字/字符串码同映射（端到端）', async (t) => {
  for (const shape of ['top', 'error-nested', 'data']) {
    await test(shape, async (t2) => {
      const ctx = await setupGateway(t2, {
        accountCount: 2,
        scripts: {
          0: { kind: 'http', status: 200, envelope: wbEnvelope(shape, { code: 14018, msg: '额度耗尽', asString: shape === 'data' }) },
          1: sseScript([{ t: 'frame', delta: { content: 'ok' } }, { t: 'frame', delta: {}, finish_reason: 'stop' }, { t: 'done' }]),
        },
      });
      const res = await ctx.call({ method: 'POST', path: '/v1/chat/completions', bodyText: JSON.stringify(ctx.chatBody()) });
      assert.equal(res.status, 200, `${shape}: ${res.raw}`);
      assert.equal(res.body.choices[0].message.content, 'ok');
      const a = ctx.accountAt(0);
      assert.equal(a.cooldown.kind, 'quota');
    });
  }
});

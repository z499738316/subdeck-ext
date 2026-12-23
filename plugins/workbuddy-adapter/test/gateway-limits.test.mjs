/* v0.3.6：消息条数上限放宽（1000 → 4000）；4 MiB 字节上限仍是主边界。 */
import assert from 'node:assert/strict';
import test from 'node:test';
import { MAX_CHAT_BODY_BYTES, MAX_MESSAGES } from '../src/constants.js';
import { MODEL_A, setupGateway } from './gateway-fixture.mjs';

function messagesOf(count) {
  const list = [];
  for (let i = 0; i < count; i += 1) {
    list.push({ role: i % 2 === 0 ? 'user' : 'assistant', content: `m${i}` });
  }
  return list;
}

test('GATE-LIMIT-01 超过旧上限 1000 条的长会话消息（仍 < 4 MiB）可通过校验并调用上游', async (t) => {
  const ctx = await setupGateway(t, { accountCount: 1 });
  const count = 1500;
  assert.ok(count < MAX_MESSAGES);
  const bodyText = JSON.stringify({ model: MODEL_A, messages: messagesOf(count) });
  assert.ok(Buffer.byteLength(bodyText, 'utf8') < MAX_CHAT_BODY_BYTES);
  const res = await ctx.call({ method: 'POST', path: '/v1/chat/completions', bodyText });
  assert.equal(res.status, 200, res.raw.slice(0, 200));
  const upstreamBody = JSON.parse(ctx.fake.state.streamCalls[0].body);
  assert.ok(upstreamBody.messages.length >= count, `上游收到 ${upstreamBody.messages.length} 条消息`);
});

test('GATE-LIMIT-02 超过新上限仍 400 invalid_request_error，且不调用上游', async (t) => {
  const ctx = await setupGateway(t, { accountCount: 1 });
  const bodyText = JSON.stringify({ model: MODEL_A, messages: messagesOf(MAX_MESSAGES + 1) });
  assert.ok(Buffer.byteLength(bodyText, 'utf8') < MAX_CHAT_BODY_BYTES);
  const res = await ctx.call({ method: 'POST', path: '/v1/chat/completions', bodyText });
  assert.equal(res.status, 400, res.raw.slice(0, 200));
  assert.equal(res.body.error.code, 'invalid_request_error');
  assert.ok(res.body.error.message.includes('messages 数量过多'));
  assert.equal(ctx.fake.state.streamCalls.length, 0);
});

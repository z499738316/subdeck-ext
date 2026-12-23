/* AC-03 非流式主路径 + AC-04 流式端到端（经 handleHttp 替身 + 脚本化假上游）。 */
import assert from 'node:assert/strict';
import test from 'node:test';
import { parseSseFrames, sseScript } from './helpers.mjs';
import { createSseParser } from '../src/chat-transform.js';
import { MODEL_A, setupGateway } from './gateway-fixture.mjs';

const TEXT_SCRIPT = sseScript([
  { t: 'frame', delta: { role: 'assistant' } },
  { t: 'frame', delta: { content: '你好' } },
  { t: 'frame', delta: { content: '，世界' } },
  { t: 'frame', delta: {}, finish_reason: 'stop' },
  { t: 'done' },
]);

test('GCHAT-01/02 非流式主路径：上游强制 stream:true，插件聚合为 chat.completion（形状/model/usage/结束原因）', async (t) => {
  const ctx = await setupGateway(t, {
    accountCount: 1,
    scripts: {
      0: sseScript([
        { t: 'frame', delta: { role: 'assistant' } },
        { t: 'frame', delta: { content: '你好' } },
        { t: 'frame', delta: { content: '，世界' } },
        { t: 'frame', delta: {}, finish_reason: 'stop' },
        { t: 'frame', delta: {}, usage: { prompt_tokens: 11, completion_tokens: 5, total_tokens: 16, credit: 0.01 } },
        { t: 'done' },
      ]),
    },
  });
  const res = await ctx.call({ method: 'POST', path: '/v1/chat/completions', bodyText: JSON.stringify(ctx.chatBody()) });
  assert.equal(res.status, 200, res.raw);
  assert.equal(res.response.headers['content-type'], 'application/json; charset=utf-8');
  const completion = res.body;
  assert.equal(completion.object, 'chat.completion');
  assert.match(completion.id, /^chatcmpl-/);
  assert.equal(completion.model, MODEL_A);
  assert.equal(typeof completion.created, 'number');
  assert.equal(completion.choices.length, 1);
  assert.equal(completion.choices[0].index, 0);
  assert.equal(completion.choices[0].message.role, 'assistant');
  assert.equal(completion.choices[0].message.content, '你好，世界');
  assert.equal(completion.choices[0].finish_reason, 'stop');
  assert.deepEqual(completion.usage, { prompt_tokens: 11, completion_tokens: 5, total_tokens: 16 });
  assert.equal(Object.hasOwn(completion.usage, 'credit'), false);
  // 发往上游的请求体：强制 stream:true + include_usage；无 n；有默认 system
  const call = ctx.fake.state.streamCalls[0];
  const upstreamBody = JSON.parse(call.body);
  assert.equal(upstreamBody.stream, true);
  assert.deepEqual(upstreamBody.stream_options, { include_usage: true });
  assert.equal(upstreamBody.model, MODEL_A);
  assert.equal(upstreamBody.messages[0].role, 'system');
  assert.equal(Object.hasOwn(upstreamBody, 'n'), false);
  assert.equal(call.url, 'https://www.workbuddy.cn/v2/chat/completions');
  assert.equal(call.method, 'POST');
  assert.equal(call.headers.accept, 'text/event-stream');
  // 账号成功登记 + Key 最近使用时间更新
  const account = ctx.accountAt(0);
  assert.equal(account.stats.successes, 1);
  assert.ok(account.lastUsedAt > 0);
  const key = ctx.service._internals.store.getKeyRecord(ctx.keyId);
  assert.ok(key.lastUsedAt, 'Key 最近使用时间已更新');

  // SSE 逐帧锁值（返工断言缺口）：首帧仅 role、内容逐帧拆分、finish 在最后内容帧、[DONE] 恰一次
  const streamed = await ctx.call({ method: 'POST', path: '/v1/chat/completions', bodyText: JSON.stringify(ctx.chatBody({ stream: true })) });
  assert.equal(streamed.status, 200, streamed.raw);
  const frames = parseSseFrames(streamed.raw);
  assert.equal(frames.at(-1), '[DONE]');
  assert.equal(frames.filter((frame) => frame === '[DONE]').length, 1);
  const chunks = frames.filter((frame) => frame !== '[DONE]');
  assert.equal(chunks.length, 4, `逐帧输出数（实际 ${chunks.length}）`);
  assert.deepEqual(chunks.map((chunk) => chunk.choices[0].delta), [
    { role: 'assistant' },
    { content: '你好' },
    { content: '，世界' },
    {},
  ]);
  assert.deepEqual(chunks.map((chunk) => chunk.choices[0].finish_reason), [null, null, null, 'stop']);
});

test('GCHAT-03/05 非流式：finish_reason 映射（length/tool_calls/content_filter）与推理内容兼容字段', async (t) => {
  const cases = [
    ['length', sseScript([{ t: 'frame', delta: { content: 'a' } }, { t: 'frame', delta: {}, finish_reason: 'length' }, { t: 'done' }]), 'length'],
    ['content-filter', sseScript([{ t: 'frame', delta: { content: 'a' } }, { t: 'frame', delta: {}, finish_reason: 'content-filter' }, { t: 'done' }]), 'content_filter'],
    ['refusal', sseScript([{ t: 'frame', delta: { content: 'a' } }, { t: 'frame', delta: {}, finish_reason: 'refusal' }, { t: 'done' }]), 'content_filter'],
  ];
  for (const [label, script, expected] of cases) {
    await test(label, async (t2) => {
      const ctx = await setupGateway(t2, { accountCount: 1, scripts: { 0: script } });
      const res = await ctx.call({ method: 'POST', path: '/v1/chat/completions', bodyText: JSON.stringify(ctx.chatBody()) });
      assert.equal(res.status, 200, res.raw);
      assert.equal(res.body.choices[0].finish_reason, expected, label);
    });
  }
  // reasoning_content 兼容字段透传
  {
    const ctx = await setupGateway(t, {
      accountCount: 1,
      scripts: {
        0: sseScript([
          { t: 'frame', delta: { role: 'assistant', reasoning_content: 'Thought: 8ms\n先想' } },
          { t: 'frame', delta: { reasoning_content: '再想' } },
          { t: 'frame', delta: { content: '答' } },
          { t: 'frame', delta: {}, finish_reason: 'stop' },
          { t: 'done' },
        ]),
      },
    });
    const res = await ctx.call({ method: 'POST', path: '/v1/chat/completions', bodyText: JSON.stringify(ctx.chatBody()) });
    assert.equal(res.body.choices[0].message.reasoning_content, '先想再想');
    assert.equal(res.body.choices[0].message.content, '答');
  }
});

test('GCHAT-04 非流式工具调用聚合：id/type/function.name/arguments（合法 JSON）；合并多 call；id 缺省兜底', async (t) => {
  const ctx = await setupGateway(t, {
    accountCount: 1,
    scripts: {
      0: sseScript([
        { t: 'frame', delta: { role: 'assistant', tool_calls: [{ index: 0, id: 'call_ws', type: 'function', function: { name: 'get_weather', arguments: '' } }] } },
        { t: 'frame', delta: { tool_calls: [{ index: 0, function: { arguments: '{"city":' } }] } },
        { t: 'frame', delta: { tool_calls: [{ index: 0, function: { arguments: '"北京"}' } }] } },
        { t: 'frame', delta: { tool_calls: [{ index: 1, function: { name: 'get_time', arguments: '{}' } }] } },
        { t: 'frame', delta: {}, finish_reason: 'tool_calls' },
        { t: 'done' },
      ]),
    },
  });
  const res = await ctx.call({ method: 'POST', path: '/v1/chat/completions', bodyText: JSON.stringify(ctx.chatBody({ tools: [{ type: 'function', function: { name: 'get_weather' } }] })) });
  assert.equal(res.status, 200, res.raw);
  const message = res.body.choices[0].message;
  assert.equal(res.body.choices[0].finish_reason, 'tool_calls');
  assert.equal(message.tool_calls.length, 2);
  assert.equal(message.tool_calls[0].id, 'call_ws');
  assert.equal(message.tool_calls[0].type, 'function');
  assert.equal(message.tool_calls[0].function.name, 'get_weather');
  assert.deepEqual(JSON.parse(message.tool_calls[0].function.arguments), { city: '北京' });
  assert.equal(message.tool_calls[1].id, 'call_1', 'id 缺省 call_{i} 兜底');
  assert.equal(message.tool_calls[1].function.name, 'get_time');
  assert.equal(JSON.stringify(message).includes('index'), false, '聚合后的工具调用不含 index');
});

test('GCHAT-07 空流不伪造成功：0 有效帧 → 502 upstream_error', async (t) => {
  const ctx = await setupGateway(t, { accountCount: 1, scripts: { 0: sseScript([{ t: 'done' }]) } });
  const res = await ctx.call({ method: 'POST', path: '/v1/chat/completions', bodyText: JSON.stringify(ctx.chatBody()) });
  assert.equal(res.status, 502, res.raw);
  assert.equal(res.body.error.code, 'upstream_error');
  // 流式 0 有效帧 → 也 502（输出前，未写任何帧；JSON 错误体，无 SSE 帧）
  const ctx2 = await setupGateway(t, { accountCount: 1, scripts: { 0: sseScript([{ t: 'done' }]) } });
  const res2 = await ctx2.call({ method: 'POST', path: '/v1/chat/completions', bodyText: JSON.stringify(ctx2.chatBody({ stream: true })) });
  assert.equal(res2.status, 502, res2.raw);
  assert.equal(res2.response.headersSent, true);
  assert.equal(res2.response.headers['content-type'], 'application/json; charset=utf-8');
  assert.equal(res2.body.error.code, 'upstream_error');
  assert.equal(res2.body.error.type, 'api_error');
  assert.equal(res2.raw.includes('[DONE]'), false, '空流不写 [DONE]');
});

test('GCHAT-08 非流式缺省 usage：上游未提供 usage → {0,0,0}（A-6）', async (t) => {
  const ctx = await setupGateway(t, {
    accountCount: 1,
    scripts: { 0: sseScript([{ t: 'frame', delta: { role: 'assistant' } }, { t: 'frame', delta: { content: 'hi' } }, { t: 'frame', delta: {}, finish_reason: 'stop' }, { t: 'done' }]) },
  });
  const res = await ctx.call({ method: 'POST', path: '/v1/chat/completions', bodyText: JSON.stringify(ctx.chatBody()) });
  assert.equal(res.status, 200, res.raw);
  assert.deepEqual(res.body.usage, { prompt_tokens: 0, completion_tokens: 0, total_tokens: 0 });
});

test('GSSE-01 流式主路径：text/event-stream；chunk 形状；首帧 role；finish 在最后内容帧；[DONE] 恰好一次', async (t) => {
  const ctx = await setupGateway(t, { accountCount: 1, scripts: { 0: TEXT_SCRIPT } });
  const res = await ctx.call({ method: 'POST', path: '/v1/chat/completions', bodyText: JSON.stringify(ctx.chatBody({ stream: true })) });
  assert.equal(res.status, 200, res.raw);
  assert.equal(res.response.headers['content-type'], 'text/event-stream; charset=utf-8');
  const frames = parseSseFrames(res.raw);
  assert.equal(frames.at(-1), '[DONE]');
  assert.equal(frames.filter((frame) => frame === '[DONE]').length, 1);
  const chunks = frames.filter((frame) => frame !== '[DONE]');
  assert.ok(chunks.length >= 3);
  for (const chunk of chunks) {
    assert.equal(chunk.object, 'chat.completion.chunk');
    assert.match(chunk.id, /^chatcmpl-/);
    assert.equal(chunk.model, MODEL_A);
    assert.equal(chunk.choices[0].index, 0);
    assert.ok(Object.hasOwn(chunk.choices[0], 'delta'));
    assert.ok(Object.hasOwn(chunk.choices[0], 'finish_reason'));
  }
  assert.equal(chunks[0].choices[0].delta.role, 'assistant');
  const text = chunks.map((chunk) => chunk.choices[0].delta.content || '').join('');
  assert.equal(text, '你好，世界');
  const finishIndex = chunks.findIndex((chunk) => chunk.choices[0].finish_reason);
  assert.equal(finishIndex, chunks.length - 1, 'finish_reason 出现在最后一个内容帧');
  assert.equal(chunks[finishIndex].choices[0].finish_reason, 'stop');
  // 逐帧锁值（返工断言缺口）：role 首帧、内容逐帧拆分、终态帧空 delta
  assert.equal(chunks.length, 4);
  assert.deepEqual(chunks.map((chunk) => chunk.choices[0].delta), [
    { role: 'assistant' },
    { content: '你好' },
    { content: '，世界' },
    {},
  ]);
});

test('GSSE-02/03/04/05 流式工具调用增量（含快照模式）；推理/refusal 透传；上游空串噪声不转发', async (t) => {
  const ctx = await setupGateway(t, {
    accountCount: 1,
    scripts: {
      0: sseScript([
        { t: 'frame', delta: { role: 'assistant', content: '' } },
        { t: 'frame', delta: { reasoning_content: 'Thought: 5ms\n想' } },
        { t: 'frame', delta: { refusal: '' } },
        { t: 'frame', delta: { tool_calls: [{ index: 0, id: 'call_t', type: 'function', function: { name: 'f', arguments: '{"a"' } }] } },
        { t: 'frame', delta: { tool_calls: [{ index: 0, id: 'call_t', type: 'function', function: { name: 'f', arguments: '{"a":1}' } }] } },
        { t: 'frame', delta: { tool_calls: [{ index: 0, id: 'call_t', type: 'function', function: { name: 'f', arguments: '{"a":1}' } }] } },
        { t: 'frame', delta: {}, finish_reason: 'tool_calls' },
        { t: 'done' },
      ]),
    },
  });
  const res = await ctx.call({ method: 'POST', path: '/v1/chat/completions', bodyText: JSON.stringify(ctx.chatBody({ stream: true })) });
  assert.equal(res.status, 200, res.raw);
  const chunks = parseSseFrames(res.raw).filter((frame) => frame !== '[DONE]');
  const deltas = chunks.map((chunk) => chunk.choices[0].delta);
  assert.equal(deltas[0].role, 'assistant');
  assert.equal(deltas[0].content, undefined, '空串 content 噪声不转发');
  assert.equal(deltas[1].reasoning_content, '想');
  assert.equal(deltas[2].refusal, undefined, '空串 refusal 不转发');
  const toolDeltas = deltas.filter((delta) => delta.tool_calls);
  assert.equal(toolDeltas.length, 2, '快照模式：首帧 + 一次补差；相等帧跳过');
  assert.deepEqual(toolDeltas[0].tool_calls[0], { index: 0, id: 'call_t', type: 'function', function: { name: 'f', arguments: '{"a"' } });
  assert.deepEqual(toolDeltas[1].tool_calls[0], { index: 0, function: { arguments: ':1}' } });
  assert.equal(chunks.at(-1).choices[0].finish_reason, 'tool_calls');
});

test('GSSE-04c 上游文本回复末尾空壳 tool_calls 帧：流式/非流式均不下发幽灵工具调用且保留 finish_reason', async (t) => {
  const script = sseScript([
    { t: 'frame', delta: { role: 'assistant', content: 'OK' } },
    {
      t: 'frame',
      delta: { tool_calls: [{ index: 0, type: 'function', function: { name: '' } }] },
      finish_reason: 'stop',
      usage: { prompt_tokens: 34, completion_tokens: 3, total_tokens: 37 },
    },
    { t: 'done' },
  ]);
  const ctx = await setupGateway(t, { accountCount: 1, scripts: { 0: script } });

  const streamed = await ctx.call({ method: 'POST', path: '/v1/chat/completions', bodyText: JSON.stringify(ctx.chatBody({ stream: true })) });
  assert.equal(streamed.status, 200, streamed.raw);
  const frames = parseSseFrames(streamed.raw);
  const chunks = frames.filter((frame) => frame !== '[DONE]');
  assert.equal(chunks.some((chunk) => Array.isArray(chunk.choices[0].delta.tool_calls)), false, '不下发幽灵 tool_calls');
  assert.equal(chunks.map((chunk) => chunk.choices[0].delta.content || '').join(''), 'OK');
  const last = chunks.at(-1);
  assert.equal(last.choices[0].finish_reason, 'stop', '保留上游终态帧');
  assert.equal(last.usage.total_tokens, 37, '保留 usage');

  const nonstreamed = await ctx.call({ method: 'POST', path: '/v1/chat/completions', bodyText: JSON.stringify(ctx.chatBody({ stream: false })) });
  assert.equal(nonstreamed.status, 200, nonstreamed.raw);
  const body = JSON.parse(nonstreamed.raw);
  assert.equal(body.choices[0].message.content, 'OK');
  assert.equal(body.choices[0].message.tool_calls, undefined, '非流式不聚合幽灵 tool_calls');
  assert.equal(body.choices[0].finish_reason, 'stop');
});

test('GSSE-06 上游无 finish_reason 直接收尾 → 转换层合成终态帧再发 [DONE]', async (t) => {
  const ctx = await setupGateway(t, {
    accountCount: 1,
    scripts: { 0: sseScript([{ t: 'frame', delta: { role: 'assistant' } }, { t: 'frame', delta: { content: 'hi' } }, { t: 'done' }]) },
  });
  const res = await ctx.call({ method: 'POST', path: '/v1/chat/completions', bodyText: JSON.stringify(ctx.chatBody({ stream: true })) });
  const frames = parseSseFrames(res.raw);
  assert.equal(frames.at(-1), '[DONE]');
  const chunks = frames.filter((frame) => frame !== '[DONE]');
  const last = chunks.at(-1);
  assert.equal(last.choices[0].finish_reason, 'stop', '合成终态帧 finish_reason=stop');
  assert.deepEqual(last.choices[0].delta, {});
});

test('GSSE-07/08 逐事件单测端到端：error:null 噪声帧不误判；注释/心跳/畸形帧忽略不崩溃；未知字段不透传', async (t) => {
  const ctx = await setupGateway(t, {
    accountCount: 1,
    scripts: {
      0: sseScript([
        { t: 'raw', text: ': keep-alive\n\n' },
        { t: 'errorNull' },
        { t: 'raw', text: 'data: {not json}\n\n' },
        { t: 'frame', delta: { role: 'assistant', content: 'ok' }, errorNull: true },
        { t: 'raw', text: 'data: {"choices":[{"index":0,"delta":{"content":"尾"}}],"system_fingerprint":"fp-x","unknown":1}\n\n' },
        { t: 'frame', delta: {}, finish_reason: 'stop' },
        { t: 'done' },
      ]),
    },
  });
  const res = await ctx.call({ method: 'POST', path: '/v1/chat/completions', bodyText: JSON.stringify(ctx.chatBody({ stream: true })) });
  assert.equal(res.status, 200, res.raw);
  const chunks = parseSseFrames(res.raw).filter((frame) => frame !== '[DONE]');
  const text = chunks.map((chunk) => chunk.choices[0].delta.content || '').join('');
  assert.ok(text.includes('ok') && text.includes('尾'));
  assert.equal(JSON.stringify(chunks).includes('system_fingerprint'), false);
  assert.equal(JSON.stringify(chunks).includes('"unknown"'), false);
});

test('GSSE-11 背压：慢客户端时多次分块写、单块 ≤16 KiB、不整段缓冲', async (t) => {
  const longText = 'x'.repeat(200);
  const steps = [{ t: 'frame', delta: { role: 'assistant' } }];
  for (let i = 0; i < 20; i += 1) steps.push({ t: 'frame', delta: { content: `${longText}-${i}` } });
  steps.push({ t: 'frame', delta: {}, finish_reason: 'stop' }, { t: 'done' });
  const ctx = await setupGateway(t, { accountCount: 1, scripts: { 0: sseScript(steps) } });
  const res = await ctx.call({ method: 'POST', path: '/v1/chat/completions', bodyText: JSON.stringify(ctx.chatBody({ stream: true })) }, { writeDelayMs: 1 });
  assert.equal(res.status, 200);
  assert.ok(res.response.writes.length >= 20, '逐帧写入（多次 write 调用），非整段缓冲');
  for (const write of res.response.writes) {
    assert.ok(write.length <= 16 * 1024, '单块 ≤ 16 KiB（宿主上限）');
  }
});

test('GSSE-12 stream_options 不在对外契约：客户端传 include_usage 不报错且不转发；上游始终带 include_usage', async (t) => {
  const ctx = await setupGateway(t, { accountCount: 1, scripts: { 0: sseScript([{ t: 'frame', delta: { role: 'assistant', content: 'a' } }, { t: 'frame', delta: {}, finish_reason: 'stop' }, { t: 'done' }]) } });
  const res = await ctx.call({
    method: 'POST',
    path: '/v1/chat/completions',
    bodyText: JSON.stringify(ctx.chatBody({ stream: true, stream_options: { include_usage: false, extra_field: true } })),
  });
  assert.equal(res.status, 200, res.raw);
  const upstreamBody = JSON.parse(ctx.fake.state.streamCalls[0].body);
  assert.deepEqual(upstreamBody.stream_options, { include_usage: true }, '客户端 stream_options 被忽略并强制 include_usage');
  assert.equal(JSON.stringify(upstreamBody).includes('extra_field'), false);
  // 流式默认不带 usage（A-6）
  const chunks = parseSseFrames(res.raw).filter((frame) => frame !== '[DONE]');
  assert.ok(chunks.every((chunk) => chunk.usage === undefined || typeof chunk.usage === 'object'));
});

test('GSSE-13 CRLF 行尾归一（含跨块拆分 \\r + \\n）：流式/非流式解析与 LF 一致', async (t) => {
  const chunk = (delta, finish) => JSON.stringify({ choices: [{ index: 0, delta, ...(finish !== undefined ? { finish_reason: finish } : {}) }] });
  const crlfSteps = [
    { t: 'raw', text: `data: ${chunk({ role: 'assistant' })}\r\n\r` },
    { t: 'raw', text: `\ndata: ${chunk({ content: '你好' })}\r\n\r\n` },
    { t: 'raw', text: `data: ${chunk({ content: '，世界' })}\r\n\r\n` },
    { t: 'raw', text: `data: ${chunk({}, 'stop')}\r\n\r\n` },
    { t: 'raw', text: 'data: [DONE]\r\n\r\n' },
  ];
  const ctx = await setupGateway(t, { accountCount: 1, scripts: { 0: sseScript(crlfSteps) } });
  const res = await ctx.call({ method: 'POST', path: '/v1/chat/completions', bodyText: JSON.stringify(ctx.chatBody({ stream: true })) });
  assert.equal(res.status, 200, res.raw);
  const frames = parseSseFrames(res.raw);
  assert.equal(frames.at(-1), '[DONE]');
  const chunks = frames.filter((frame) => frame !== '[DONE]');
  assert.equal(chunks[0].choices[0].delta.role, 'assistant');
  assert.equal(chunks.map((c) => c.choices[0].delta.content || '').join(''), '你好，世界');
  assert.equal(chunks.at(-1).choices[0].finish_reason, 'stop');
  // 非流式同样聚合
  const ctx2 = await setupGateway(t, { accountCount: 1, scripts: { 0: sseScript(crlfSteps) } });
  const res2 = await ctx2.call({ method: 'POST', path: '/v1/chat/completions', bodyText: JSON.stringify(ctx2.chatBody()) });
  assert.equal(res2.status, 200, res2.raw);
  assert.equal(res2.body.choices[0].message.content, '你好，世界');
  // 解析器跨块 `\r` + `\n` 归一单测
  const parser = createSseParser();
  assert.deepEqual(parser.feed('data: 1\r').frames, []);
  const fed = parser.feed('\n\r\ndata: 2\r\n\r\n');
  assert.deepEqual(fed.frames, ['data: 1', 'data: 2']);
});

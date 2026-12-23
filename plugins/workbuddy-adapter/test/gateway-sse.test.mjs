/* AC-04 流式主路径与 SSE 转换（转换层纯单测，不发 HTTP）。 */
import assert from 'node:assert/strict';
import test from 'node:test';
import {
  buildDownstreamChunk,
  createAggregateState,
  createSseParser,
  createToolCallAccumulator,
  createUpstreamRequestBody,
  interpretSseFrame,
  mapFinishReason,
  upstreamErrorOf,
} from '../src/chat-transform.js';
import { classifyChatSignal, envelopeCodeOf, envelopeMessageOf } from '../src/chat-classify.js';

const MODEL = 'glm-5.2';

function upstreamChunk(delta, extra = {}) {
  return { id: 'up-1', object: 'chat.completion.chunk', created: 1, model: 'internal-name', choices: [{ index: 0, delta, finish_reason: null }], ...extra };
}

test('GSSE-07 逐事件类型映射：role/content/reasoning/refusal/tool_calls/function_call/finish/usage/未知字段', () => {
  const role = buildDownstreamChunk(upstreamChunk({ role: 'assistant', content: '' }), MODEL);
  assert.deepEqual(role.chunk.choices[0].delta, { role: 'assistant' });
  assert.equal(role.emitted, true);

  const text = buildDownstreamChunk(upstreamChunk({ content: '你好' }), MODEL, { hasEmittedRole: true });
  assert.deepEqual(text.chunk.choices[0].delta, { content: '你好' });

  // 上游空串噪声不转发
  const noise = buildDownstreamChunk(upstreamChunk({ content: '' }), MODEL, { hasEmittedRole: true });
  assert.equal(noise.emitted, false);

  const reasoning = buildDownstreamChunk(upstreamChunk({ reasoning_content: 'Thought: 12ms\n思考中' }), MODEL, { hasEmittedRole: true });
  assert.equal(reasoning.chunk.choices[0].delta.reasoning_content, '思考中');

  const refusal = buildDownstreamChunk(upstreamChunk({ refusal: '不能回答' }), MODEL, { hasEmittedRole: true });
  assert.equal(refusal.chunk.choices[0].delta.refusal, '不能回答');

  const legacy = buildDownstreamChunk(upstreamChunk({ function_call: { name: 'f', arguments: '{}' } }), MODEL, { hasEmittedRole: true });
  assert.equal(legacy.chunk.choices[0].delta.tool_calls[0].function.name, 'f');

  const finish = buildDownstreamChunk(upstreamChunk({}, { choices: [{ index: 0, delta: {}, finish_reason: 'tool_calls' }] }), MODEL, { hasEmittedRole: true });
  assert.equal(finish.chunk.choices[0].finish_reason, 'tool_calls');
  assert.equal(finish.finishReason, 'tool_calls');

  const usage = buildDownstreamChunk({ choices: [], usage: { prompt_tokens: 3, completion_tokens: 4, total_tokens: 7, credit: 0.5, prompt_cache_hit_tokens: 2 } }, MODEL);
  assert.deepEqual(usage.chunk.usage, { prompt_tokens: 3, completion_tokens: 4, total_tokens: 7 }, '白名单重建：credit/缓存字段不透传');
});

test('GSSE-02/白名单（P1-2）：下游 chunk 不含上游 id/model/system_fingerprint/未知键，id 由插件生成', () => {
  const built = buildDownstreamChunk(
    upstreamChunk({ content: 'x' }, { system_fingerprint: 'fp-1', service_tier: 'tier', request_id: 'req-9', user: 'u' }),
    MODEL,
    { hasEmittedRole: true },
  );
  const chunk = built.chunk;
  assert.equal(chunk.object, 'chat.completion.chunk');
  assert.equal(chunk.model, MODEL, 'model 用请求中的模型名，不回显上游内部名');
  assert.match(chunk.id, /^chatcmpl-/);
  assert.notEqual(chunk.id, 'up-1');
  for (const key of ['system_fingerprint', 'service_tier', 'request_id', 'user']) {
    assert.equal(Object.hasOwn(chunk, key), false, `不应透传 ${key}`);
  }
  assert.deepEqual(Object.keys(chunk).sort(), ['choices', 'created', 'id', 'model', 'object']);
});

test('GSSE-09 普通帧 "error":null 不是错误帧；error 非 null 才是（code 为字符串）', () => {
  assert.equal(upstreamErrorOf({ error: null, choices: [] }), null);
  assert.equal(upstreamErrorOf({}), null);
  const info = upstreamErrorOf({ error: { message: 'quota', code: '6004', requestId: 'r' } });
  assert.equal(info.codeText, '6004');
  assert.equal(info.message, 'quota');
});

test('GSSE-06 finish_reason 映射：stop/tool_calls/length/content_filter(-)/refusal/缺失/未知', () => {
  assert.equal(mapFinishReason('stop'), 'stop');
  assert.equal(mapFinishReason('tool_calls'), 'tool_calls');
  assert.equal(mapFinishReason('length'), 'length');
  assert.equal(mapFinishReason('content_filter'), 'content_filter');
  assert.equal(mapFinishReason('content-filter'), 'content_filter');
  assert.equal(mapFinishReason('refusal'), 'content_filter');
  assert.equal(mapFinishReason('', true), 'tool_calls');
  assert.equal(mapFinishReason(undefined, false), 'stop');
  assert.equal(mapFinishReason('custom_reason'), 'custom_reason');
});

test('GSSE-03/04 工具调用累积器：纯增量直通；累计快照补差；相等跳过；冲突返回 null', () => {
  const inc = createToolCallAccumulator();
  const first = inc.ingest([{ index: 0, id: 'call_a', type: 'function', function: { name: 'get_weather', arguments: '' } }]);
  assert.deepEqual(first, [{ index: 0, id: 'call_a', type: 'function', function: { name: 'get_weather' } }]);
  const args = inc.ingest([{ index: 0, function: { arguments: '{"city":' } }]);
  assert.deepEqual(args, [{ index: 0, function: { arguments: '{"city":' } }]);
  const tail = inc.ingest([{ index: 0, function: { arguments: '"上海"}' } }]);
  assert.deepEqual(tail, [{ index: 0, function: { arguments: '"上海"}' } }]);
  assert.deepEqual(JSON.parse(inc.toList()[0].function.arguments), { city: '上海' });
  assert.equal(inc.toList()[0].id, 'call_a');

  // 累计快照模式：每帧重发已累积值
  const snap = createToolCallAccumulator();
  snap.ingest([{ index: 0, id: 'c1', type: 'function', function: { name: 'f', arguments: '{"a"' } }]);
  assert.deepEqual(snap.ingest([{ index: 0, id: 'c1', type: 'function', function: { name: 'f', arguments: '{"a":1}' } }]), [{ index: 0, function: { arguments: ':1}' } }]);
  assert.deepEqual(snap.ingest([{ index: 0, id: 'c1', type: 'function', function: { name: 'f', arguments: '{"a":1}' } }]), [], '相等跳过');
  assert.equal(snap.ingest([{ index: 0, function: { name: 'other', arguments: '{}' } }]), null, '冲突：同一 index 出现不同函数名');

  // id 缺省兜底
  const noId = createToolCallAccumulator();
  noId.ingest([{ index: 0, function: { name: 'g', arguments: '{}' } }]);
  assert.equal(noId.toList()[0].id, 'call_0');
  assert.equal(noId.toList()[0].type, 'function');
});

test('GSSE-04b 工具调用累积器：空壳 tool_calls（空名/空参/无 id）忽略，不产生幽灵调用', () => {
  const acc = createToolCallAccumulator();
  assert.deepEqual(acc.ingest([{ index: 0, type: 'function', function: { name: '' } }]), [], '空名占位帧不输出');
  assert.deepEqual(acc.ingest([{ index: 0, type: 'function', function: { name: '', arguments: '' } }]), []);
  assert.equal(acc.hasAny(), false, '不建槽');
  assert.deepEqual(acc.toList(), []);

  // 正常工具调用序列不受影响；已存在槽位收到空名空参噪声不报冲突、不输出
  const first = acc.ingest([{ index: 0, id: 'call_1', type: 'function', function: { name: 'f', arguments: '{"a":' } }]);
  assert.equal(first.length, 1);
  assert.equal(first[0].function.name, 'f');
  assert.deepEqual(acc.ingest([{ index: 0, function: { name: '', arguments: '' } }]), []);
  assert.deepEqual(acc.ingest([{ index: 0, function: { arguments: '1}' } }]), [{ index: 0, function: { arguments: '1}' } }]);
  assert.equal(acc.toList()[0].function.name, 'f');
  assert.deepEqual(JSON.parse(acc.toList()[0].function.arguments), { a: 1 });
});

test('GSSE-08 保守处理：注释/心跳/无法解析帧忽略；SSE 解析缓冲有界', () => {
  assert.equal(interpretSseFrame(': keep-alive').kind, 'empty');
  assert.equal(interpretSseFrame('').kind, 'empty');
  assert.equal(interpretSseFrame('event: ping\ndata: not-json').kind, 'unparseable');
  assert.equal(interpretSseFrame('data: [DONE]').kind, 'done');
  assert.equal(interpretSseFrame('data: {"choices":[]}').kind, 'chunk');
  assert.equal(interpretSseFrame('data: [1,2]').kind, 'unparseable');

  const parser = createSseParser();
  const parsed = parser.feed('data: {"a":1}\n\ndata: {"b":2}\n\nData: partial');
  assert.equal(parsed.overflow, false);
  assert.equal(parsed.frames.length, 2);
  const overflow = parser.feed('x'.repeat(1024 * 1024 + 10));
  assert.equal(overflow.overflow, true);
});

test('GCHAT-04/05/06 非流式聚合：content/reasoning/tool_calls/usage/finish 缺省推断；白名单', () => {
  const agg = createAggregateState(MODEL);
  agg.ingestChunk(upstreamChunk({ role: 'assistant' }));
  agg.ingestChunk(upstreamChunk({ content: '你好' }));
  agg.ingestChunk(upstreamChunk({ reasoning_content: 'Thought: 3ms\n想一想' }));
  agg.ingestChunk(upstreamChunk({ tool_calls: [{ index: 0, id: 'c1', type: 'function', function: { name: 'f', arguments: '{"x":' } }] }));
  agg.ingestChunk(upstreamChunk({ tool_calls: [{ index: 0, function: { arguments: '1}' } }] }));
  agg.ingestChunk({ choices: [{ index: 0, delta: {}, finish_reason: null }], usage: { prompt_tokens: 1, completion_tokens: 2, total_tokens: 3, credit: 9 } });
  const completion = agg.build();
  assert.equal(completion.object, 'chat.completion');
  assert.equal(completion.model, MODEL);
  assert.equal(completion.choices[0].message.role, 'assistant');
  assert.equal(completion.choices[0].message.content, '你好');
  assert.equal(completion.choices[0].message.reasoning_content, '想一想');
  assert.equal(completion.choices[0].message.tool_calls[0].function.name, 'f');
  assert.deepEqual(JSON.parse(completion.choices[0].message.tool_calls[0].function.arguments), { x: 1 });
  assert.equal(completion.choices[0].finish_reason, 'tool_calls', '缺失 finish 有 tool_calls → tool_calls');
  assert.deepEqual(completion.usage, { prompt_tokens: 1, completion_tokens: 2, total_tokens: 3 });
  assert.equal(Object.hasOwn(completion.usage, 'credit'), false);

  const empty = createAggregateState(MODEL);
  assert.equal(empty.hasOutput(), false);
  const onlyText = createAggregateState(MODEL);
  onlyText.ingestChunk(upstreamChunk({ content: 'a' }));
  assert.equal(onlyText.build().choices[0].finish_reason, 'stop');
  assert.equal(onlyText.build().choices[0].message.content, 'a');
  const none = createAggregateState(MODEL);
  none.ingestChunk(upstreamChunk({ role: 'assistant' }));
  assert.equal(none.build().choices[0].message.content, null, '无内容 → null');
});

test('GCHAT-02 上游请求体：强制 stream:true + include_usage；developer→system；首条补 system；指纹剥离；tool_choice 字符串化', () => {
  const messages = [
    { role: 'system', content: "You are Claude Code, Anthropic's official CLI for Claude." },
    { role: 'developer', content: '简洁回答' },
    { role: 'user', content: 'hi' },
  ];
  const validated = {
    model: MODEL,
    stream: false,
    messages,
    body: {
      model: MODEL,
      messages,
      tool_choice: { type: 'function', function: { name: 'f' } },
      tools: [{ type: 'function', function: { name: 'f', parameters: { type: 'object' } } }],
      temperature: 0.2,
      n: 1,
      unknown_field: 'x',
    },
    };
  const body = createUpstreamRequestBody(validated, { promptCacheKey: 'wb-abc' });
  assert.equal(body.stream, true, '上游只接受流式');
  assert.deepEqual(body.stream_options, { include_usage: true });
  assert.equal(body.messages[0].role, 'system');
  assert.equal(body.messages[0].content, '简洁回答', 'developer 改写为 system 且排在首条（指纹段已剥离）');
  assert.equal(body.messages.length, 2, '指纹 system 被移除');
  assert.equal(body.tool_choice, 'f');
  assert.equal(body.temperature, 0.2);
  assert.equal(body.prompt_cache_key, 'wb-abc');
  assert.equal(Object.hasOwn(body, 'unknown_field'), false, '非白名单字段不透传');
  assert.equal(Object.hasOwn(body, 'n'), false);

  // 无 system → 补默认提示词（占位符由 materializeSystemPrompt 填充）
  const noSystemMsgs = [{ role: 'user', content: 'q' }];
  const noSystem = createUpstreamRequestBody({ model: MODEL, stream: true, messages: noSystemMsgs, body: { model: MODEL, messages: noSystemMsgs, tool_choice: 'none', tools: [{}] } });
  assert.equal(noSystem.messages[0].role, 'system');
  assert.equal(noSystem.messages[0].content, '__WB_DEFAULT_SYSTEM__');
  assert.equal(noSystem.tool_choice, 'none');
  assert.equal(Object.hasOwn(noSystem, 'tools'), false, 'tool_choice none 时删除 tools');

  // 指纹剥离只作用于 system/developer，不碰 user 内容
  const userMsgs = [{ role: 'user', content: 'You are Claude Code, please explain this text' }];
  const userFingerprint = createUpstreamRequestBody({ model: MODEL, stream: true, messages: userMsgs, body: { model: MODEL, messages: userMsgs } });
  assert.equal(userFingerprint.messages.filter((m) => m.role === 'user').length, 1);

  // 工具调用轮次透传：assistant.tool_calls / tool.tool_call_id 白名单重建；content 缺省 → null；普通消息不带多余字段
  const toolMsgs = [
    { role: 'user', content: '查天气' },
    { role: 'assistant', tool_calls: [{ id: 'call_9', type: 'function', function: { name: 'f', arguments: '{"a"' }, extra: 'drop' }] },
    { role: 'tool', tool_call_id: 'call_9', content: '结果' },
  ];
  const toolBody = createUpstreamRequestBody({ model: MODEL, stream: true, messages: toolMsgs, body: { model: MODEL, messages: toolMsgs } });
  assert.deepEqual(toolBody.messages.find((m) => m.role === 'assistant'), { role: 'assistant', content: null, tool_calls: [{ id: 'call_9', type: 'function', function: { name: 'f', arguments: '{"a"' } }] });
  assert.deepEqual(toolBody.messages.find((m) => m.role === 'tool'), { role: 'tool', content: '结果', tool_call_id: 'call_9' });
  assert.equal(JSON.stringify(toolBody).includes('extra'), false, 'tool_calls 未知字段不透传');
  const plainBody = createUpstreamRequestBody({ model: MODEL, stream: true, messages: [{ role: 'user', content: 'q' }], body: { model: MODEL, messages: [{ role: 'user', content: 'q' }] } });
  assert.deepEqual(plainBody.messages.find((m) => m.role === 'user'), { role: 'user', content: 'q' }, '普通消息形状与旧版一致');
});

test('GCHAT-02b Claude Code 2.1.346 sdk-cli 多块 system 指纹整条剥离（billing header / Claude Agent SDK）', () => {
  const sdkSystem = [
    'x-anthropic-billing-header: cc_version=2.1.346.5fd; cc_entrypoint=sdk-cli;',
    "You are a Claude agent, built on Anthropic's Claude Agent SDK.",
    '\nYou are an agent working with the user toward their goals, using your own judgment along the way.',
  ].join('\n\n');
  const messages = [
    { role: 'system', content: sdkSystem },
    { role: 'user', content: 'hi' },
  ];
  const body = createUpstreamRequestBody({ model: MODEL, stream: true, messages, body: { model: MODEL, messages } });
  assert.equal(body.messages.length, 2, '多块指纹 system 整条移除');
  assert.equal(body.messages[0].role, 'system');
  assert.equal(body.messages[0].content, '__WB_DEFAULT_SYSTEM__', '回退默认系统提示词占位符');
  assert.equal(/claude|anthropic|billing/i.test(JSON.stringify(body.messages)), false, 'system 中不残留指纹字样');

  // 仅 Claude Agent SDK 前缀（无 billing header）同样剥离
  const sdkOnly = [
    { role: 'system', content: "You are a Claude agent, built on Anthropic's Claude Agent SDK." },
    { role: 'user', content: 'q' },
  ];
  const sdkOnlyBody = createUpstreamRequestBody({ model: MODEL, stream: true, messages: sdkOnly, body: { model: MODEL, messages: sdkOnly } });
  assert.equal(sdkOnlyBody.messages[0].content, '__WB_DEFAULT_SYSTEM__');

  // 指纹块位于后续分块时也整条剥离
  const laterBlock = [
    { role: 'system', content: ['自定义业务规则', "You are Claude Code, Anthropic's official CLI for Claude."].join('\n\n') },
    { role: 'user', content: 'q' },
  ];
  const laterBody = createUpstreamRequestBody({ model: MODEL, stream: true, messages: laterBlock, body: { model: MODEL, messages: laterBlock } });
  assert.equal(laterBody.messages[0].content, '__WB_DEFAULT_SYSTEM__');

  // developer 多块指纹同样剥离；普通自定义 system 不受影响
  const developerFingerprint = [
    { role: 'developer', content: sdkSystem },
    { role: 'user', content: 'q' },
  ];
  const devBody = createUpstreamRequestBody({ model: MODEL, stream: true, messages: developerFingerprint, body: { model: MODEL, messages: developerFingerprint } });
  assert.equal(devBody.messages[0].content, '__WB_DEFAULT_SYSTEM__');
  const customSystem = [
    { role: 'system', content: '你是一名严谨的助手。' },
    { role: 'user', content: 'q' },
  ];
  const customBody = createUpstreamRequestBody({ model: MODEL, stream: true, messages: customSystem, body: { model: MODEL, messages: customSystem } });
  assert.equal(customBody.messages[0].content, '你是一名严谨的助手。');
});

test('GERR-14 错误包络三形态 + 数字/字符串 code → 同一归类', () => {
  for (const shape of ['top', 'error-nested', 'data']) {
    for (const asString of [false, true]) {
      const env = shape === 'top' ? { code: asString ? '14018' : 14018, msg: 'x' }
        : shape === 'error-nested' ? { error: { data: { code: asString ? '14018' : 14018, msg: 'x' } } }
        : { data: { code: asString ? '14018' : 14018, msg: 'x' } };
      assert.equal(envelopeCodeOf(env), '14018', `${shape}/${asString}`);
      assert.equal(envelopeMessageOf(env), 'x');
      assert.equal(classifyChatSignal({ status: 200, codeText: envelopeCodeOf(env) }), 'quota');
    }
  }
  assert.equal(envelopeCodeOf({ response: { data: { code: 6004 } } }), '6004');
  assert.equal(envelopeCodeOf('nope'), undefined);
});

test('GEXEC-11/05 信号分类：6004/14018/402/429/401/11128/11140/11102/11115/5xx/transport/未知码', () => {
  const c = (args) => classifyChatSignal(args);
  assert.equal(c({ codeText: '6004' }), 'quota_window');
  assert.equal(c({ status: 429 }), 'temporary', '裸 429（无 6004）→ temporary 短冷却（retry-after 优先）');
  assert.equal(c({ codeText: '14018' }), 'quota');
  assert.equal(c({ status: 402 }), 'quota');
  assert.equal(c({ status: 401 }), 'auth');
  assert.equal(c({ codeText: '11128', status: 400 }), 'moderation');
  assert.equal(c({ message: 'content moderation failed', status: 400 }), 'moderation');
  assert.equal(c({ codeText: '11140' }), 'restricted');
  assert.equal(c({ codeText: '11102', status: 400 }), 'client_error');
  assert.equal(c({ codeText: '11115', status: 400 }), 'client_error');
  assert.equal(c({ status: 503 }), 'error');
  assert.equal(c({ transport: true }), 'transport');
  assert.equal(c({ codeText: '99999', status: 400 }), 'client_error', '未知 4xx 业务码 → client_error（不猜测）');
  assert.equal(c({ codeText: '99999', status: 500 }), 'error', '未知 5xx 业务码 → error');
});

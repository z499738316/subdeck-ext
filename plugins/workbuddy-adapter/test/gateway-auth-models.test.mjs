/* AC-01 鉴权与路由边界 + AC-02 模型聚合 + AC-03 请求校验边界（经 handleHttp 替身）。 */
import assert from 'node:assert/strict';
import test from 'node:test';
import { callGateway } from './helpers.mjs';
import { MAX_MESSAGES } from '../src/constants.js';
import { MODEL_A, MODEL_B, setupGateway } from './gateway-fixture.mjs';

const ERROR_KEYS = ['code', 'message', 'param', 'type'];

test('GAUTH-01/02/08 缺 Key / 无效 Key / 已停用 Key / 已删除 Key → 401 invalid_api_key，文案完全一致且不含内部状态词', async (t) => {
  const ctx = await setupGateway(t);
  const missing = await callGateway(ctx.service, { method: 'GET', path: '/v1/models', headers: {} });
  assert.equal(missing.status, 401);
  assert.equal(missing.body.error.code, 'invalid_api_key');
  assert.deepEqual(Object.keys(missing.body.error).sort(), ERROR_KEYS);
  assert.equal(missing.response.headers['content-type'], 'application/json; charset=utf-8');

  const invalid = await callGateway(ctx.service, { method: 'GET', path: '/v1/models', headers: { authorization: 'Bearer wbk_' + 'f'.repeat(64) } });
  assert.equal(invalid.status, 401);
  const keysFile = ctx.service._internals.store.listKeys();
  assert.equal(keysFile.length, 1);
  const keyRecord = keysFile[0];
  await ctx.service._internals.store.saveKeyRecord({ ...keyRecord, enabled: false });
  const disabledRes = await ctx.call({ method: 'GET', path: '/v1/models' });
  assert.equal(disabledRes.status, 401);
  assert.equal(disabledRes.body.error.code, 'invalid_api_key');
  assert.equal(disabledRes.body.error.message, missing.body.error.message, '停用与缺失文案一致（不区分内部状态）');
  assert.doesNotMatch(missing.body.error.message, /停用|不存在|未配置|账号|Key 无效|前缀/);
  await ctx.service._internals.store.deleteKeyRecord(keyRecord.id);
  const deleted = await ctx.call({ method: 'GET', path: '/v1/models' });
  assert.equal(deleted.status, 401);
  assert.equal(deleted.body.error.message, missing.body.error.message);
  // Key 明文不进日志/响应
  assert.equal(ctx.logsText().includes(ctx.rawKey), false);
  assert.equal(JSON.stringify(missing.body).includes(ctx.rawKey), false);
});

test('GAUTH-03/04 双通道等价：Authorization: Bearer 与 X-API-Key；Bearer 大小写不敏感；并存时 Authorization 为准', async (t) => {
  const ctx = await setupGateway(t);
  const bearer = await callGateway(ctx.service, { method: 'GET', path: '/v1/models', headers: { authorization: `Bearer ${ctx.rawKey}` } });
  assert.equal(bearer.status, 200);
  const lower = await callGateway(ctx.service, { method: 'GET', path: '/v1/models', headers: { authorization: `bearer ${ctx.rawKey}` } });
  assert.equal(lower.status, 200, 'bearer 小写按 /^Bearer/i 接受');
  const xkey = await callGateway(ctx.service, { method: 'GET', path: '/v1/models', headers: { 'x-api-key': ctx.rawKey } });
  assert.equal(xkey.status, 200);
  // Authorization 为准：错 Bearer + 对 X-API-Key → 401
  const both = await callGateway(ctx.service, { method: 'GET', path: '/v1/models', headers: { authorization: 'Bearer wrong', 'x-api-key': ctx.rawKey } });
  assert.equal(both.status, 401);
  // query / 请求体 传 Key 不接受
  const viaQuery = await callGateway(ctx.service, { method: 'GET', path: '/v1/models', query: { api_key: ctx.rawKey }, headers: {} });
  assert.equal(viaQuery.status, 401);
});

test('GAUTH-05 未知路径与方法不匹配 → 404 not_found；HEAD 打对话路径不触发上游', async (t) => {
  const ctx = await setupGateway(t);
  const unknown = await ctx.call({ method: 'GET', path: '/v1/foo' });
  assert.equal(unknown.status, 404);
  assert.equal(unknown.body.error.code, 'not_found');
  const getChat = await ctx.call({ method: 'GET', path: '/v1/chat/completions' });
  assert.equal(getChat.status, 404);
  const postModels = await ctx.call({ method: 'POST', path: '/v1/models', bodyText: '{}' });
  assert.equal(postModels.status, 404);
  const head = await ctx.call({ method: 'HEAD', path: '/v1/chat/completions' });
  assert.equal(head.status, 404);
  assert.equal(ctx.fake.state.streamCalls.length, 0);
});

test('GAUTH-06/07 插件未就绪 → 503 service_unavailable（OpenAI 错误体）；鉴权失败不消费请求体', async (t) => {
  const ctx = await setupGateway(t);
  // 未就绪：以独立 query 加载一份全新的 index.js 模块实例（其模块级 service 尚未 activate）
  const mod = await import(`../src/index.js?notready=${Date.now()}`);
  const { createFakeRequest, createFakeResponse } = await import('./helpers.mjs');
  const response = createFakeResponse();
  await mod.handleHttp(createFakeRequest({ method: 'GET', path: '/v1/models' }), response);
  assert.equal(response.statusCode, 503);
  const body = JSON.parse(response.bodyText);
  assert.equal(body.error.code, 'service_unavailable');
  assert.equal(body.error.type, 'service_unavailable_error');
  assert.equal(response.headers['content-type'], 'application/json; charset=utf-8');
  // 鉴权失败：请求体迭代器未被消费（假 request 记录消费块数）
  let consumed = 0;
  const req = createFakeRequest({ method: 'POST', path: '/v1/chat/completions', headers: {}, bodyText: '{"model":"x"}' });
  const original = req.body[Symbol.asyncIterator]();
  req.body = {
    async *[Symbol.asyncIterator]() {
      for await (const chunk of original) {
        consumed += 1;
        yield chunk;
      }
    },
  };
  const res2 = createFakeResponse();
  await ctx.service.handleHttp(req, res2);
  assert.equal(res2.statusCode, 401);
  assert.equal(consumed, 0, '拒绝路径不消费 request.body');
});

test('GMODELS-01/02/03/04/05 可用模型聚合：只列可用账号；去重稳定排序；无可用账号空列表；ID 原样', async (t) => {
  const ctx = await setupGateway(t, { accountCount: 4 });
  const [a, b, c, d] = ctx.accounts;
  // 模型：A 独占 m-a，B 独占 m-b，C 独占 m-c，D 独占 m-d；A/B 共享 MODEL_A/MODEL_B/shared-model（真去重）
  const store = ctx.service._internals.store;
  await store.mutateAccounts((all) => {
    all[a.id].models = [{ id: MODEL_A }, { id: 'shared-model' }, { id: 'm-a' }];
    all[b.id].models = [{ id: MODEL_B }, { id: 'shared-model' }, { id: 'm-b' }];
    all[c.id].models = [{ id: MODEL_A }, { id: 'm-c' }];
    all[c.id].authExpired = true;
    all[d.id].models = [{ id: 'm-d' }];
    all[d.id].cooldown = { until: ctx.clock.value + 60_000, kind: 'quota', reason: 'quota', setAt: ctx.clock.value };
    return { changed: true, value: null };
  });
  const res = await ctx.call({ method: 'GET', path: '/v1/models' });
  assert.equal(res.status, 200);
  assert.equal(res.response.headers['content-type'], 'application/json; charset=utf-8');
  assert.equal(res.body.object, 'list');
  const expectedIds = [MODEL_A, MODEL_B, 'shared-model', 'm-a', 'm-b'].sort((x, y) => x.localeCompare(y));
  assert.deepEqual(res.body.data.map((item) => item.id), expectedIds);
  assert.equal(res.body.data.filter((item) => item.id === 'shared-model').length, 1, '两可用账号共享模型只出现一次（真去重）');
  assert.equal(res.body.data.filter((item) => item.id === MODEL_A).length, 1);
  assert.deepEqual(Object.keys(res.body.data[0]).sort(), ['created', 'id', 'object', 'owned_by']);
  assert.equal(res.body.data[0].object, 'model');
  assert.equal(res.response.headers['set-cookie'], undefined);

  // 额度未知（remain null）的启用账号其模型仍列出
  await store.mutateAccounts((all) => {
    all[a.id].quota = { total: null, remain: null, updatedAt: null };
    return { changed: true, value: null };
  });
  const unknownQuota = await ctx.call({ method: 'GET', path: '/v1/models' });
  assert.ok(unknownQuota.body.data.some((item) => item.id === 'm-a'));

  // 全部不可用 → 200 + 空列表
  await store.mutateAccounts((all) => {
    for (const account of Object.values(all)) account.enabled = false;
    return { changed: true, value: null };
  });
  const empty = await ctx.call({ method: 'GET', path: '/v1/models' });
  assert.equal(empty.status, 200);
  assert.deepEqual(empty.body, { object: 'list', data: [] });
  // 模型 ID 原样无前缀（裁决 2）：不出现 cn:/global:
  assert.equal(JSON.stringify(res.body).includes('cn:'), false);
  assert.equal(JSON.stringify(res.body).includes('global:'), false);
});

test('GVAL4xx-01/02/03 请求校验边界 → 400 invalid_request_error（固定文案；非文本内容段默认拒绝）', async (t) => {
  const ctx = await setupGateway(t);
  const cases = [
    ['非 JSON', '{bad'],
    ['不是对象', '[1,2]'],
    ['缺 model', JSON.stringify({ messages: [{ role: 'user', content: 'x' }] })],
    ['model 空串', JSON.stringify({ model: '  ', messages: [{ role: 'user', content: 'x' }] })],
    ['model 超长', JSON.stringify({ model: 'm'.repeat(201), messages: [{ role: 'user', content: 'x' }] })],
    ['messages 空', JSON.stringify({ model: MODEL_A, messages: [] })],
    ['messages 非数组', JSON.stringify({ model: MODEL_A, messages: 'x' })],
    ['messages 超上限', JSON.stringify({ model: MODEL_A, messages: new Array(MAX_MESSAGES + 1).fill({ role: 'user', content: 'x' }) })],
    ['stream 非布尔', JSON.stringify({ model: MODEL_A, messages: [{ role: 'user', content: 'x' }], stream: 'yes' })],
    ['未知 role', JSON.stringify({ model: MODEL_A, messages: [{ role: 'robot', content: 'x' }] })],
    ['tool 缺 tool_call_id', JSON.stringify({ model: MODEL_A, messages: [{ role: 'tool', content: 'r' }] })],
    ['原型污染键', '{"model":"m","messages":[{"role":"user","content":"x"}],"__proto__":{"x":1}}'],
    ['n≠1', JSON.stringify({ model: MODEL_A, messages: [{ role: 'user', content: 'x' }], n: 2 })],
  ];
  for (const [label, bodyText] of cases) {
    const res = await ctx.call({ method: 'POST', path: '/v1/chat/completions', bodyText });
    assert.equal(res.status, 400, `${label}: ${res.raw}`);
    assert.equal(res.body.error.code, 'invalid_request_error', label);
    assert.equal(res.body.error.type, 'invalid_request_error', label);
  }
  // 非文本内容段（图片以外的 input_audio / file 等）流式/非流式均在输出前 400，文案含「暂不支持该内容类型」
  for (const stream of [false, true]) {
    for (const part of [
      { type: 'input_audio', input_audio: { data: 'AAA', format: 'mp3' } },
      { type: 'file', file: { file_id: 'f-1' } },
    ]) {
      const res = await ctx.call({
        method: 'POST',
        path: '/v1/chat/completions',
        bodyText: JSON.stringify({
          model: MODEL_A,
          stream,
          messages: [{ role: 'user', content: [{ type: 'text', text: '看' }, part] }],
        }),
      });
      assert.equal(res.status, 400);
      assert.ok(res.body.error.message.includes('暂不支持该内容类型'));
      assert.equal(res.response.headersSent, true);
      assert.equal(ctx.fake.state.streamCalls.length, 0, '校验失败不触发上游');
    }
  }
  // 纯文本段数组合法
  const okText = await ctx.call({
    method: 'POST',
    path: '/v1/chat/completions',
    bodyText: JSON.stringify({ model: MODEL_A, messages: [{ role: 'user', content: [{ type: 'text', text: 'hi' }] }] }),
  });
  assert.equal(okText.status, 200, okText.raw);
  assert.equal(ctx.fake.state.streamCalls.length, 1);
});

test('GVAL4xx-04 模型判定三段：池空 503；未知模型 404；已知但全部冷却 503 / 全部额度耗尽 402（不是 404）', async (t) => {
  const emptyCtx = await setupGateway(t, { accountCount: 1 });
  await emptyCtx.service._internals.store.mutateAccounts((all) => {
    for (const account of Object.values(all)) account.enabled = false;
    return { changed: true, value: null };
  });
  // 注：enabled=false 不算「池空」；真正池空需删除账号
  await emptyCtx.service._internals.store.mutateAccounts((all) => {
    for (const id of Object.keys(all)) delete all[id];
    return { changed: true, value: null };
  });
  const poolEmpty = await emptyCtx.call({ method: 'POST', path: '/v1/chat/completions', bodyText: JSON.stringify({ model: 'never-mind', messages: [{ role: 'user', content: 'x' }] }) });
  assert.equal(poolEmpty.status, 503);
  assert.equal(poolEmpty.body.error.code, 'service_unavailable');

  // 未知模型 → 404 model_not_found
  const ctx = await setupGateway(t, { accountCount: 2 });
  const unknown = await ctx.call({ method: 'POST', path: '/v1/chat/completions', bodyText: JSON.stringify({ model: 'no-such-model', messages: [{ role: 'user', content: 'x' }] }) });
  assert.equal(unknown.status, 404);
  assert.equal(unknown.body.error.code, 'model_not_found');
  assert.equal(ctx.fake.state.streamCalls.length, 0);

  // 已知但仅冷却账号支持 → 503（关键交叉：不是 404）
  const [a, b] = ctx.accounts;
  const store = ctx.service._internals.store;
  await store.mutateAccounts((all) => {
    all[a.id].models = [{ id: 'cool-only' }];
    all[b.id].models = [{ id: MODEL_A }];
    all[a.id].cooldown = { until: ctx.clock.value + 120_000, kind: 'quota', reason: 'quota', setAt: ctx.clock.value };
    return { changed: true, value: null };
  });
  const cooled = await ctx.call({ method: 'POST', path: '/v1/chat/completions', bodyText: JSON.stringify({ model: 'cool-only', messages: [{ role: 'user', content: 'x' }] }) });
  assert.equal(cooled.status, 503, cooled.raw);
  assert.equal(cooled.body.error.code, 'service_unavailable');

  // 已知但支持账号全部额度耗尽 → 402
  await store.mutateAccounts((all) => {
    all[a.id].cooldown = { until: 0, kind: '', reason: '', setAt: 0 };
    all[a.id].quota = { total: 100, remain: 0, updatedAt: null };
    return { changed: true, value: null };
  });
  const exhausted = await ctx.call({ method: 'POST', path: '/v1/chat/completions', bodyText: JSON.stringify({ model: 'cool-only', messages: [{ role: 'user', content: 'x' }] }) });
  assert.equal(exhausted.status, 402, exhausted.raw);
  assert.equal(exhausted.body.error.code, 'quota_exceeded');
});

test('GVAL4xx-06 返工 D-2（06-decision-03）：全停用 / 全登录过期 → 503 service_unavailable（不是 404）；未知模型仍 404', async (t) => {
  for (const [label, mutate] of [
    ['全停用', (account) => { account.enabled = false; }],
    ['全登录过期', (account) => { account.authExpired = true; }],
  ]) {
    await test(label, async (t2) => {
      const ctx = await setupGateway(t2, { accountCount: 1 });
      await ctx.service._internals.store.mutateAccounts((all) => {
        for (const account of Object.values(all)) mutate(account);
        return { changed: true, value: null };
      });
      const res = await ctx.call({ method: 'POST', path: '/v1/chat/completions', bodyText: JSON.stringify(ctx.chatBody()) });
      assert.equal(res.status, 503, `${label}: ${res.raw}`);
      assert.equal(res.body.error.code, 'service_unavailable');
      assert.equal(res.body.error.type, 'service_unavailable_error');
      assert.equal(ctx.fake.state.streamCalls.length, 0);
      // 该模型仍属「已知模型全集」（所有未删除账号模型并集）→ 只有真正未知的模型才 404
      const unknown = await ctx.call({ method: 'POST', path: '/v1/chat/completions', bodyText: JSON.stringify(ctx.chatBody({ model: 'no-such-model' })) });
      assert.equal(unknown.status, 404);
      assert.equal(unknown.body.error.code, 'model_not_found');
    });
  }
});

test('GVAL4xx-05 返工断言缺口：prompt_cache_key 超长/非法字符 → 400 invalid_request_error；合法值可用', async (t) => {
  const ctx = await setupGateway(t, { accountCount: 1 });
  const tooLong = await ctx.call({ method: 'POST', path: '/v1/chat/completions', bodyText: JSON.stringify(ctx.chatBody({ prompt_cache_key: 'k'.repeat(129) })) });
  assert.equal(tooLong.status, 400);
  assert.equal(tooLong.body.error.code, 'invalid_request_error');
  assert.ok(tooLong.body.error.message.includes('prompt_cache_key 过长'));
  const badChars = await ctx.call({ method: 'POST', path: '/v1/chat/completions', bodyText: JSON.stringify(ctx.chatBody({ prompt_cache_key: 'bad key!' })) });
  assert.equal(badChars.status, 400);
  assert.equal(badChars.body.error.code, 'invalid_request_error');
  assert.ok(badChars.body.error.message.includes('会话标识无效'));
  assert.equal(ctx.fake.state.streamCalls.length, 0);
  const ok = await ctx.call({ method: 'POST', path: '/v1/chat/completions', bodyText: JSON.stringify(ctx.chatBody({ prompt_cache_key: 'ok_key-1.2:3' })) });
  assert.equal(ok.status, 200, ok.raw);
});

test('GVAL4xx-07 工具调用轮次：assistant content:null + tool_calls 合法（OpenAI 标准形态）并透传上游；非法形态仍 400', async (t) => {
  const ctx = await setupGateway(t);
  // 合法：harness 工具调用会话的历史轮次（0.2.4 曾因 content:null 判 400，生产 id=206979）
  const ok = await ctx.call({
    method: 'POST',
    path: '/v1/chat/completions',
    bodyText: JSON.stringify({
      model: MODEL_A,
      messages: [
        { role: 'user', content: '查一下天气' },
        { role: 'assistant', content: null, tool_calls: [{ id: 'call_1', type: 'function', function: { name: 'get_weather', arguments: '{"city":"上海"}' }, internal: 'x' }] },
        { role: 'tool', tool_call_id: 'call_1', content: '晴 28 度' },
      ],
    }),
  });
  assert.equal(ok.status, 200, ok.raw);
  const upstreamBody = JSON.parse(ctx.fake.state.streamCalls[0].body);
  const byRole = (role) => upstreamBody.messages.filter((m) => m.role === role);
  const [userSent] = byRole('user');
  const [assistantSent] = byRole('assistant');
  const [toolSent] = byRole('tool');
  assert.equal(assistantSent.role, 'assistant');
  assert.equal(assistantSent.content, null, 'content:null 原样保留');
  assert.deepEqual(
    assistantSent.tool_calls,
    [{ id: 'call_1', type: 'function', function: { name: 'get_weather', arguments: '{"city":"上海"}' } }],
    'tool_calls 白名单重建，未知字段不透传',
  );
  assert.equal(toolSent.tool_call_id, 'call_1', 'tool 结果消息带 tool_call_id');
  assert.equal(Object.hasOwn(userSent, 'tool_call_id'), false, '非 tool 角色不带 tool_call_id');

  // content:null 但缺 tool_calls → 仍 400
  for (const [label, message] of [
    ['assistant 无 tool_calls', { role: 'assistant', content: null }],
    ['tool_calls 条目缺 function.name', { role: 'assistant', content: null, tool_calls: [{ id: 'call_2', function: { arguments: '{}' } }] }],
    ['user content:null', { role: 'user', content: null }],
  ]) {
    const res = await ctx.call({
      method: 'POST',
      path: '/v1/chat/completions',
      bodyText: JSON.stringify({ model: MODEL_A, messages: [{ role: 'user', content: 'x' }, message] }),
    });
    assert.equal(res.status, 400, `${label}: ${res.raw}`);
    assert.equal(res.body.error.code, 'invalid_request_error', label);
  }
  assert.equal(ctx.fake.state.streamCalls.length, 1, '非法形态不触发上游');
});

test('P1-9 取证日志：仅脱敏字段；按结果类别 5 秒节流并附抑制计数；不含 Key/头/正文', async (t) => {
  const ctx = await setupGateway(t);
  const flush = () => new Promise((resolve) => setImmediate(resolve));
  const gwLogs = () => ctx.fake.state.logs.filter((entry) => entry.message === 'gateway request');
  await callGateway(ctx.service, { method: 'GET', path: '/v1/models', headers: {}, requestId: 'req-th-1' });
  await callGateway(ctx.service, { method: 'GET', path: '/v1/models', headers: {}, requestId: 'req-th-2' });
  ctx.clock.value += 6_000;
  await callGateway(ctx.service, { method: 'GET', path: '/v1/models', headers: {}, requestId: 'req-th-3' });
  await flush();
  const lines = gwLogs();
  assert.equal(lines.length, 2, JSON.stringify(lines));
  assert.equal(lines[0].meta.category, 'invalid_api_key');
  assert.equal(lines[0].meta.requestId, 'req-th-1');
  assert.equal(lines[0].meta.suppressed, undefined);
  assert.equal(lines[1].meta.requestId, 'req-th-3');
  assert.equal(lines[1].meta.suppressed, 1, '窗口内的 req-th-2 被抑制并计数');
  for (const key of Object.keys(lines[0].meta)) {
    assert.equal(['requestId', 'method', 'path', 'category', 'status', 'attempts', 'upstreamCalls', 'durationMs', 'streamed', 'cancelled', 'suppressed'].includes(key), true, `意外日志字段 ${key}`);
  }
  for (const banned of [ctx.rawKey, 'wbk_', 'authorization', 'messages']) {
    assert.equal(JSON.stringify(lines).includes(banned), false, `日志不得含 ${banned}`);
  }
});

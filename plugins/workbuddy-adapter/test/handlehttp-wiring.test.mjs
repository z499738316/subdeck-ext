/* AC-09 并发隔离（GPAR）+ index.js handleHttp 接线 + 宿主替身忠实性自证（AC-13.3）。 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import {
  callGateway,
  createFakeRequest,
  createFakeResponse,
  parseSseFrames,
  sseScript,
} from './helpers.mjs';
import { MODEL_A, MODEL_B, setupGateway } from './gateway-fixture.mjs';

function deferred() {
  let resolve;
  const promise = new Promise((res) => {
    resolve = res;
  });
  return { promise, resolve };
}

const frame = (content, finish = null) =>
  `data: ${JSON.stringify({ id: 'u', object: 'chat.completion.chunk', created: 1, model: 'm', choices: [{ index: 0, delta: content ? { content } : {}, finish_reason: finish }] })}\n\n`;

test('GPAR-01/02 并发流式隔离：两请求各选不同账号、逐帧归属不串扰（交叉交错）', async (t) => {
  const ctx = await setupGateway(t, { accountCount: 2 });
  const store = ctx.service._internals.store;
  await store.mutateAccounts((all) => {
    all[ctx.accounts[0].id].models = [{ id: MODEL_A }];
    all[ctx.accounts[1].id].models = [{ id: MODEL_B }];
    return { changed: true, value: null };
  });
  const gateA = deferred();
  const gateB = deferred();
  const usedTokens = [];
  ctx.fake.host.http.stream = async (req) => {
    const auth = String(req.headers.authorization || '');
    usedTokens.push(auth);
    const isA = auth.endsWith('gw-access-token-1');
    const tag = isA ? 'A' : 'B';
    return {
      status: 200,
      headers: { 'content-type': 'text/event-stream' },
      body: (async function* gen() {
        yield Buffer.from(frame(`${tag}1`), 'utf8');
        await (isA ? gateA.promise : gateB.promise);
        yield Buffer.from(frame(`${tag}2`), 'utf8');
        yield Buffer.from(frame(null, 'stop'), 'utf8');
        yield Buffer.from('data: [DONE]\n\n', 'utf8');
      })(),
      abort() {},
    };
  };
  const respA = createFakeResponse();
  const respB = createFakeResponse();
  const runA = ctx.service.handleHttp(
    createFakeRequest({ method: 'POST', path: '/v1/chat/completions', headers: ctx.auth({ 'x-session-id': 'sess-a' }), bodyText: JSON.stringify(ctx.chatBody({ model: MODEL_A, stream: true })) }),
    respA,
  );
  const runB = ctx.service.handleHttp(
    createFakeRequest({ method: 'POST', path: '/v1/chat/completions', headers: ctx.auth({ 'x-session-id': 'sess-b' }), bodyText: JSON.stringify(ctx.chatBody({ model: MODEL_B, stream: true })) }),
    respB,
  );
  for (let i = 0; i < 100 && (respA.writes.length === 0 || respB.writes.length === 0); i += 1) {
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  assert.ok(respA.bodyText.includes('A1'));
  assert.ok(respB.bodyText.includes('B1'));
  gateA.resolve();
  await new Promise((resolve) => setTimeout(resolve, 10));
  gateB.resolve();
  await Promise.all([runA, runB]);
  const textA = respA.bodyText;
  const textB = respB.bodyText;
  assert.ok(textA.includes('A1') && textA.includes('A2'));
  assert.equal(textA.includes('B1') || textA.includes('B2'), false, 'A 输出不含 B 内容');
  assert.ok(textB.includes('B1') && textB.includes('B2'));
  assert.equal(textB.includes('A1') || textB.includes('A2'), false, 'B 输出不含 A 内容');
  assert.deepEqual(parseSseFrames(textA).at(-1), '[DONE]');
  assert.deepEqual(parseSseFrames(textB).at(-1), '[DONE]');
  // 两请求各选不同账号（模型白名单决定）
  assert.ok(usedTokens.some((token) => token.endsWith('gw-access-token-1')));
  assert.ok(usedTokens.some((token) => token.endsWith('gw-access-token-2')));
  assert.equal(ctx.service._internals.gatewayRuntime.inFlight.size, 0);
});

test('GPAR-03 单请求异常不影响另一请求；错误只归其自身', async (t) => {
  const ctx = await setupGateway(t, { accountCount: 2 });
  const store = ctx.service._internals.store;
  await store.mutateAccounts((all) => {
    all[ctx.accounts[0].id].models = [{ id: MODEL_A }];
    all[ctx.accounts[1].id].models = [{ id: MODEL_B }];
    return { changed: true, value: null };
  });
  ctx.fake.host.http.stream = async (req) => {
    const auth = String(req.headers.authorization || '');
    if (auth.endsWith('gw-access-token-1')) {
      throw Object.assign(new Error('boom'), { code: 'internal' });
    }
    return {
      status: 200,
      headers: { 'content-type': 'text/event-stream' },
      body: (async function* gen() {
        yield Buffer.from(frame('B-ok'), 'utf8');
        yield Buffer.from(frame(null, 'stop'), 'utf8');
        yield Buffer.from('data: [DONE]\n\n', 'utf8');
      })(),
      abort() {},
    };
  };
  const [resA, resB] = await Promise.all([
    callGateway(ctx.service, { method: 'POST', path: '/v1/chat/completions', headers: ctx.auth(), bodyText: JSON.stringify(ctx.chatBody({ model: MODEL_A, stream: true })) }),
    callGateway(ctx.service, { method: 'POST', path: '/v1/chat/completions', headers: ctx.auth(), bodyText: JSON.stringify(ctx.chatBody({ model: MODEL_B, stream: true })) }),
  ]);
  assert.equal(resA.status, 502);
  assert.equal(resA.body.error.code, 'upstream_error');
  assert.equal(resB.status, 200);
  assert.ok(resB.raw.includes('B-ok'));
  assert.equal(resB.raw.includes('upstream_error'), false);
});

test('GPAR-04 模块级无请求态：index.js 仅 service 引用；并发请求各自绑定/状态不互踩', async (t) => {
  const pluginRoot = path.resolve(import.meta.dirname, '..');
  const indexSrc = fs.readFileSync(path.join(pluginRoot, 'src/index.js'), 'utf8');
  const topLets = [...indexSrc.matchAll(/^(?:let|var)\s+(\w+)/gm)].map((match) => match[1]);
  assert.deepEqual(topLets, ['service'], 'index.js 模块级可变状态只有 service');
  assert.match(indexSrc, /export async function handleHttp/);
  const mod = await import('../src/index.js?exportcheck=' + Date.now());
  assert.equal(typeof mod.handleHttp, 'function');
  assert.equal(typeof mod.handleApi, 'function');
  assert.equal(typeof mod.activate, 'function');
  // 并发两 Key 各自绑定互不可见
  const ctx = await setupGateway(t, { accountCount: 2 });
  const key2 = (await (await import('./helpers.mjs')).apiCall(ctx.service, 'POST', '/keys', { label: 'k2' })).data.key;
  await Promise.all([
    ctx.call({ method: 'POST', path: '/v1/chat/completions', headers: { 'x-session-id': 'same-sess' }, bodyText: JSON.stringify(ctx.chatBody()) }),
    callGateway(ctx.service, { method: 'POST', path: '/v1/chat/completions', headers: { authorization: `Bearer ${key2}`, 'x-session-id': 'same-sess' }, bodyText: JSON.stringify(ctx.chatBody()) }),
  ]);
  const bindings = Object.keys(ctx.service._internals.store.readBindings().bindings);
  assert.equal(bindings.length, 2, '不同 Key 相同 session id 不共享绑定');
  assert.equal(new Set(bindings.map((key) => key.split('|')[0])).size, 2);
});

test('AC-13.3 宿主替身忠实性自证：response 发头后不可改/非白名单头拒绝/end 后 write closed/abort 后 aborted/块 >16KiB 拒绝；request body 异步块与 abort', async () => {
  const res = createFakeResponse();
  res.status(200);
  res.setHeader('content-type', 'application/json');
  await res.write('a');
  assert.equal(res.headersSent, true);
  assert.throws(() => res.status(500), /headers already sent|invalid_response/);
  assert.throws(() => res.setHeader('content-type', 'text/plain'), /headers already sent|invalid_response/);
  const fresh = createFakeResponse();
  assert.throws(() => fresh.setHeader('x-custom', '1'), /not allowed|invalid_response/);
  assert.throws(() => fresh.status(99), /invalid status|invalid_response/);
  await assert.rejects(() => fresh.write(Buffer.alloc(16 * 1024 + 1)), /too large|invalid_response/);
  const ended = createFakeResponse();
  await ended.end('x');
  await assert.rejects(() => ended.write('y'), /closed/);
  await ended.end('z'); // end 幂等
  const aborted = createFakeResponse();
  aborted.abort();
  await assert.rejects(() => aborted.write('y'), /aborted/);
  // request body：块 ≤16 KiB 异步迭代；abort 后迭代抛 aborted
  const big = 'x'.repeat(40 * 1024);
  const request = createFakeRequest({ method: 'POST', path: '/x', bodyText: big });
  const chunks = [];
  for await (const chunk of request.body) {
    assert.ok(chunk.length <= 16 * 1024);
    chunks.push(chunk);
  }
  assert.equal(Buffer.concat(chunks).toString('utf8'), big);
  assert.equal(chunks.length, 3);
  const abortedReq = createFakeRequest({ method: 'POST', path: '/x', bodyText: big });
  abortedReq.abort();
  await assert.rejects(async () => {
    for await (const chunk of abortedReq.body) {
      assert.fail(`abort 后不应产出数据块：${chunk.length} 字节`);
    }
  }, /aborted/);
});

test('AC-01.5 请求体超插件上限（4 MiB）→ 400 invalid_request_error（固定文案），未调用上游', async (t) => {
  const ctx = await setupGateway(t, { accountCount: 1 });
  const tooBig = JSON.stringify({ model: MODEL_A, messages: [{ role: 'user', content: 'x'.repeat(4 * 1024 * 1024 + 10) }] });
  const res = await ctx.call({ method: 'POST', path: '/v1/chat/completions', bodyText: tooBig });
  assert.equal(res.status, 400, res.raw.slice(0, 120));
  assert.equal(res.body.error.code, 'invalid_request_error');
  assert.ok(res.body.error.message.includes('请求体过大'));
  assert.equal(ctx.fake.state.streamCalls.length, 0);
});

test('AC-01.6 会话标识边界：4096 字符 x-session-id 被拒 400；128 字符内正常', async (t) => {
  const ctx = await setupGateway(t, { accountCount: 1 });
  const longSid = 'a'.repeat(4096);
  const res = await ctx.call({ method: 'POST', path: '/v1/chat/completions', headers: { 'x-session-id': longSid }, bodyText: JSON.stringify(ctx.chatBody()) });
  assert.equal(res.status, 400);
  assert.equal(res.body.error.code, 'invalid_request_error');
  const badChars = await ctx.call({ method: 'POST', path: '/v1/chat/completions', headers: { 'x-session-id': 'sid with space' }, bodyText: JSON.stringify(ctx.chatBody()) });
  assert.equal(badChars.status, 400);
  const okSid = await ctx.call({ method: 'POST', path: '/v1/chat/completions', headers: { 'x-session-id': 'ok-sid_1.2:3' }, bodyText: JSON.stringify(ctx.chatBody()) });
  assert.equal(okSid.status, 200);
});

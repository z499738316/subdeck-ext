/* AC-08 客户端断开与取消（GCANCEL）：取消传播、账号状态如实登记、资源释放、Key 最近使用时间。 */
import assert from 'node:assert/strict';
import test from 'node:test';
import { callGateway, createFakeRequest, createFakeResponse, parseSseFrames, sseScript } from './helpers.mjs';
import { MODEL_A, setupGateway } from './gateway-fixture.mjs';

function deferred() {
  let resolve;
  let reject;
  const promise = new Promise((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function frameText(content, finish = null) {
  return `data: ${JSON.stringify({
    id: 'u',
    object: 'chat.completion.chunk',
    created: 1,
    model: 'm',
    choices: [{ index: 0, delta: content ? { content } : {}, finish_reason: finish }],
  })}\n\n`;
}

test('GCANCEL-01/02/04/06（直接构造 request）', async (t) => {
  const ctx = await setupGateway(t, { accountCount: 1 });
  const gate = deferred();
  let abortCount = 0;
  let signalSeen = null;
  let upstreamCalls = 0;
  ctx.fake.host.http.stream = async (req) => {
    upstreamCalls += 1;
    signalSeen = req.signal;
    return {
      status: 200,
      headers: { 'content-type': 'text/event-stream' },
      body: (async function* gen() {
        yield Buffer.from(frameText('第一段'), 'utf8');
        await gate.promise;
        yield Buffer.from(frameText('第二段'), 'utf8');
      })(),
      abort() {
        abortCount += 1;
        gate.resolve();
      },
    };
  };
  const request = createFakeRequest({
    method: 'POST',
    path: '/v1/chat/completions',
    headers: ctx.auth(),
    bodyText: JSON.stringify(ctx.chatBody({ stream: true })),
  });
  const response = createFakeResponse();
  const running = ctx.service.handleHttp(request, response);
  for (let i = 0; i < 100 && response.writes.length === 0; i += 1) {
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  assert.ok(response.writes.length >= 1, '已写出首帧');
  request.abort('client_aborted');
  gate.resolve();
  await running;
  assert.equal(signalSeen.aborted, true, '上游 signal 已中止（取消全链路传播）');
  assert.ok(abortCount >= 1, '上游句柄 abort 被调用');
  // 取消后不再写出第二段
  assert.equal(response.bodyText.includes('第二段'), false);
  assert.equal(response.writableEnded, true);
  assert.equal(parseSseFrames(response.bodyText).includes('[DONE]'), false, '取消后不写 [DONE]');
  // 账号：「已完成部分输出」登记：requests+1，不失败、不冷却、无 errCount（AC-08.2）
  const account = ctx.accountAt(0);
  assert.equal(account.stats.requests, 1);
  assert.equal(account.stats.failures, 0);
  assert.equal(account.cooldown.until, 0);
  assert.equal(account.errCount, 0);
  assert.equal(upstreamCalls, 1, '取消后不产生新的上游请求');
  // 资源释放（AC-08）：inFlight 归零
  assert.equal(ctx.service._internals.gatewayRuntime.inFlight.size, 0);
});

test('GCANCEL-03 上游尚未响应即取消：登记客户端取消，不冷却不计错、不换号', async (t) => {
  const ctx = await setupGateway(t, { accountCount: 2 });
  const gate = deferred();
  let streamCalls = 0;
  ctx.fake.host.http.stream = async (req) => {
    streamCalls += 1;
    await new Promise((resolve, reject) => {
      req.signal.addEventListener('abort', () => reject(Object.assign(new Error('aborted'), { code: 'aborted' })));
      gate.promise.then(resolve);
    });
    return { status: 200, headers: {}, body: (async function* () {})(), abort() {} };
  };
  const request = createFakeRequest({
    method: 'POST',
    path: '/v1/chat/completions',
    headers: ctx.auth(),
    bodyText: JSON.stringify(ctx.chatBody()),
  });
  const response = createFakeResponse();
  const running = ctx.service.handleHttp(request, response);
  for (let i = 0; i < 100 && streamCalls === 0; i += 1) {
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  request.abort('client_aborted');
  gate.resolve();
  await running;
  assert.equal(streamCalls, 1, '取消后未换号');
  const account = ctx.accountAt(0);
  assert.equal(account.stats.failures, 0);
  assert.equal(account.cooldown.until, 0);
  assert.equal(account.stats.lastOutcome, 'client_cancelled');
  assert.equal(ctx.service._internals.gatewayRuntime.inFlight.size, 0);
});

test('GCANCEL-05 Key 最近使用时间在请求进入时更新（真取消进行中请求同样生效）', async (t) => {
  const ctx = await setupGateway(t, { accountCount: 1 });
  const before = ctx.service._internals.store.getKeyRecord(ctx.keyId);
  assert.equal(before.lastUsedAt, null);
  const t0 = ctx.clock.value;
  await ctx.call({ method: 'GET', path: '/v1/models' });
  const afterFirst = ctx.service._internals.store.getKeyRecord(ctx.keyId);
  assert.ok(afterFirst.lastUsedAt, 'Key 最近使用时间已更新');
  assert.equal(afterFirst.lastUsedAt, new Date(t0).toISOString());

  // 超过 30s 节流后，发起一个上游挂起的流式请求并在进行中 abort（真取消）
  ctx.clock.value += 60_000;
  let streamStarted = false;
  ctx.fake.host.http.stream = async (req) => {
    streamStarted = true;
    return {
      status: 200,
      headers: { 'content-type': 'text/event-stream' },
      body: (async function* gen() {
        await new Promise((resolve) => {
          if (req.signal?.aborted) resolve();
          else req.signal?.addEventListener('abort', resolve, { once: true });
        });
        throw Object.assign(new Error('aborted'), { code: 'aborted' });
      })(),
      abort() {},
    };
  };
  const request = createFakeRequest({
    method: 'POST',
    path: '/v1/chat/completions',
    headers: ctx.auth(),
    bodyText: JSON.stringify(ctx.chatBody({ stream: true })),
  });
  const response = createFakeResponse();
  const running = ctx.service.handleHttp(request, response);
  for (let i = 0; i < 100 && !streamStarted; i += 1) {
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  assert.equal(streamStarted, true, '上游请求已发起（请求进行中）');
  assert.equal(request.signal.aborted, false, 'abort 前请求仍在进行');
  assert.equal(ctx.service._internals.gatewayRuntime.inFlight.size, 1, '取消前有在途请求');
  request.abort('client_aborted');
  await running;
  assert.equal(request.signal.aborted, true, '已真实取消');
  const afterCancel = ctx.service._internals.store.getKeyRecord(ctx.keyId);
  assert.equal(afterCancel.lastUsedAt, new Date(ctx.clock.value).toISOString(), '被取消的进行中请求同样更新 Key 最近使用时间');
  assert.equal(ctx.accountAt(0).stats.lastOutcome, 'client_cancelled', '未输出即取消 → 客户端取消登记');
  assert.equal(ctx.service._internals.gatewayRuntime.inFlight.size, 0, '取消后资源释放');
});

test('GCANCEL-04 慢客户端写阻塞时取消：write reject aborted 被捕获，不产生未处理拒绝', async (t) => {
  const ctx = await setupGateway(t, { accountCount: 1 });
  let unhandled = null;
  const handler = (reason) => {
    unhandled = reason;
  };
  process.on('unhandledRejection', handler);
  t.after(() => process.off('unhandledRejection', handler));
  ctx.fake.host.http.stream = async () => ({
    status: 200,
    headers: { 'content-type': 'text/event-stream' },
    body: (async function* gen() {
      for (let i = 0; i < 50; i += 1) yield Buffer.from(frameText(`段${i}`), 'utf8');
    })(),
    abort() {},
  });
  const request = createFakeRequest({ method: 'POST', path: '/v1/chat/completions', headers: ctx.auth(), bodyText: JSON.stringify(ctx.chatBody({ stream: true })) });
  const response = createFakeResponse({ writeDelayMs: 5 });
  const running = ctx.service.handleHttp(request, response);
  setTimeout(() => {
    request.abort('client_aborted');
    response.abort();
  }, 15);
  await running;
  await new Promise((resolve) => setTimeout(resolve, 30));
  assert.equal(unhandled, null, '无未处理拒绝（P0-5）');
  assert.equal(ctx.service._internals.gatewayRuntime.inFlight.size, 0);
});

/* 出站适配单测（安全红线 T-01 出站边界、T-03 非 2xx 响应体不保留、T-05 入参零参与）。
 * 传输全部走注入桩，不访问外网。
 */
import assert from 'node:assert/strict';
import test from 'node:test';
import { ENDPOINT_PATHS, REQUEST_HEADERS, UPSTREAM_TIMEOUT_MS } from '../src/constants.js';
import {
  buildUpstreamHeaders,
  buildUpstreamUrl,
  businessCodeOf,
  createUpstreamClient,
  fetchUpstreamEndpoint,
  formatWindowParam,
  hostOfRegion,
} from '../src/upstream.js';
import { FAKE_KEY, hostError } from './helpers.mjs';

const NOW = Date.UTC(2026, 11, 22, 8, 0, 0);
const PATHS = Object.values(ENDPOINT_PATHS);

function pad(value) {
  return String(value).padStart(2, '0');
}

function localTime(ms) {
  const date = new Date(ms);
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}`;
}

/** 记录型传输桩：返回预设响应，或抛宿主错误。 */
function transport(response = { status: 200, headers: { 'content-type': 'application/json' }, body: '{"code":200,"data":{}}' }) {
  const calls = [];
  const httpRequest = async (req) => {
    calls.push(structuredClone(req));
    if (response && response.throw) throw hostError(response.throw.code, response.throw.message);
    return response;
  };
  return { calls, httpRequest };
}

test('T-01-1 主机只来自冻结映射：cn → open.bigmodel.cn、intl → api.z.ai；其余查表未命中 → null', () => {
  assert.equal(hostOfRegion('cn'), 'open.bigmodel.cn');
  assert.equal(hostOfRegion('intl'), 'api.z.ai');
  for (const bad of ['CN', 'cn.example.com', 'evil.com', 'open.bigmodel.cn.evil.com', '', 'cn ', '__proto__', 'constructor', null, undefined, 1, {}]) {
    assert.equal(hostOfRegion(bad), null, `应拒绝：${String(bad)}`);
  }
});

test('T-01-2 URL = https + 常量主机 + 常量路径 + 时间参数（%20 编码）；region / endpoint 非法 → null', () => {
  assert.equal(buildUpstreamUrl('cn', 'quotaLimit'), `https://open.bigmodel.cn${ENDPOINT_PATHS.quotaLimit}`);
  const url = buildUpstreamUrl('intl', 'modelUsage', { startTime: '2026-12-21 08:00:00', endTime: '2026-12-22 08:00:00' });
  assert.equal(url, `https://api.z.ai${ENDPOINT_PATHS.modelUsage}?startTime=2026-12-21%2008%3A00%3A00&endTime=2026-12-22%2008%3A00%3A00`);
  const parsed = new URL(url);
  assert.equal(parsed.protocol, 'https:');
  assert.equal(parsed.searchParams.get('startTime'), '2026-12-21 08:00:00');
  // 只有白名单时间键、且值必须是时间串格式才进入 query；任意输入不透传
  assert.equal(buildUpstreamUrl('cn', 'toolUsage', { url: 'http://169.254.169.254/', apiKey: FAKE_KEY, startTime: 'not-a-time' }), `https://open.bigmodel.cn${ENDPOINT_PATHS.toolUsage}`);
  assert.equal(buildUpstreamUrl('evil', 'quotaLimit'), null);
  assert.equal(buildUpstreamUrl('cn', 'nope'), null);
  assert.equal(buildUpstreamUrl('cn', '__proto__'), null);
  // 恰 3 条常量路径
  assert.deepEqual(PATHS, [
    '/api/monitor/usage/quota/limit',
    '/api/monitor/usage/model-usage',
    '/api/monitor/usage/tool-usage',
  ]);
});

test('T-01-3 请求头恰为 authorization + 常量头；authorization = Key 原值，无 Bearer 前缀；无 cookie / referer / origin / x-forwarded-*', () => {
  const headers = buildUpstreamHeaders(FAKE_KEY);
  assert.deepEqual(Object.keys(headers).sort(), ['accept', 'accept-language', 'authorization', 'content-type']);
  assert.equal(headers.authorization, FAKE_KEY);
  assert.equal(headers.authorization.startsWith('Bearer '), false);
  assert.equal(headers.accept, REQUEST_HEADERS.accept);
  assert.equal(headers['content-type'], 'application/json');
  assert.ok(headers['accept-language']);
  for (const forbidden of ['cookie', 'referer', 'origin', 'host', 'x-forwarded-for', 'x-real-ip', 'user-agent']) {
    assert.equal(Object.hasOwn(headers, forbidden), false);
  }
});

test('T-14 时间参数格式 YYYY-MM-DD HH:mm:ss（进程本地时区），24h 窗口 = 当前时刻往前 24 小时', () => {
  assert.equal(formatWindowParam(NOW), localTime(NOW));
  assert.equal(formatWindowParam(NaN), null);
  const seen = [];
  const httpRequest = async (req) => {
    seen.push(req);
    return { status: 200, headers: {}, body: '{"data":{}}' };
  };
  const recording = createUpstreamClient({ httpRequest, timeoutMs: 5000 });
  return Promise.all([
    recording.fetchModelUsage('cn', FAKE_KEY, NOW - 86_400_000, NOW),
    recording.fetchToolUsage('cn', FAKE_KEY, NOW - 86_400_000, NOW),
    recording.fetchQuotaLimit('cn', FAKE_KEY),
  ]).then(() => {
    const model = new URL(seen[0].url);
    const tool = new URL(seen[1].url);
    assert.equal(model.pathname, ENDPOINT_PATHS.modelUsage);
    assert.equal(model.searchParams.get('startTime'), localTime(NOW - 86_400_000));
    assert.equal(model.searchParams.get('endTime'), localTime(NOW));
    assert.deepEqual([...model.searchParams.keys()], ['startTime', 'endTime']);
    assert.equal(tool.pathname, ENDPOINT_PATHS.toolUsage);
    assert.equal(new URL(seen[2].url).search, ''); // quota/limit 无 query
    assert.equal(seen[2].url.includes(FAKE_KEY), false); // Key 绝不进 URL
  });
});

test('T-01-4/5 Key 不合规或 region 非法 → 不出站（传输桩零调用）', async () => {
  for (const badKey of ['', '   ', null, undefined, 123, 'key with space', 'key\r\nX: 1', 'a'.repeat(513), '中文']) {
    const { calls, httpRequest } = transport();
    await assert.rejects(
      fetchUpstreamEndpoint({ region: 'cn', endpoint: 'quotaLimit', query: {}, apiKey: badKey, httpRequest }),
      (error) => error.category === 'auth',
      `Key ${JSON.stringify(badKey)} 应不出站`,
    );
    assert.equal(calls.length, 0);
  }
  const { calls, httpRequest } = transport();
  await assert.rejects(
    fetchUpstreamEndpoint({ region: 'evil.com', endpoint: 'quotaLimit', query: {}, apiKey: FAKE_KEY, httpRequest }),
    (error) => error.category === 'auth',
  );
  assert.equal(calls.length, 0);
});

test('T-01 出站请求形状：固定 GET、无 body、显式 timeoutMs（默认 15000，钳制 100–30000）', async () => {
  const { calls, httpRequest } = transport();
  await fetchUpstreamEndpoint({ region: 'cn', endpoint: 'quotaLimit', query: {}, apiKey: FAKE_KEY, httpRequest });
  assert.equal(calls.length, 1);
  assert.equal(calls[0].method, 'GET');
  assert.equal(Object.hasOwn(calls[0], 'body'), false);
  assert.equal(calls[0].timeoutMs, UPSTREAM_TIMEOUT_MS);
  assert.deepEqual(Object.keys(calls[0]).sort(), ['headers', 'method', 'timeoutMs', 'url']);
  const t2 = transport();
  await fetchUpstreamEndpoint({ region: 'cn', endpoint: 'quotaLimit', apiKey: FAKE_KEY, httpRequest: t2.httpRequest, timeoutMs: 999_999 });
  assert.equal(t2.calls[0].timeoutMs, 30000);
  const t3 = transport();
  await fetchUpstreamEndpoint({ region: 'cn', endpoint: 'quotaLimit', apiKey: FAKE_KEY, httpRequest: t3.httpRequest, timeoutMs: 1 });
  assert.equal(t3.calls[0].timeoutMs, 100);
});

test('T-21/T-03 非 2xx：只按状态分类，响应体不进错误对象（401 体含探针 Key 与 HTML 片段）', async () => {
  const leaky = JSON.stringify({ code: 1001, msg: `Token 非法: ${FAKE_KEY}`, data: null, internal: 'http://10.0.0.5:8080/upstream' });
  const cases = [
    [401, 'auth'], [403, 'auth'], [429, 'rate_limit'], [500, 'upstream'], [503, 'upstream'], [404, 'upstream'], [302, 'upstream'],
  ];
  for (const [status, category] of cases) {
    const { httpRequest } = transport({ status, headers: { 'content-type': 'application/json' }, body: leaky });
    const error = await fetchUpstreamEndpoint({ region: 'cn', endpoint: 'quotaLimit', apiKey: FAKE_KEY, httpRequest }).catch((e) => e);
    assert.equal(error.category, category, `状态 ${status}`);
    const serialized = `${error.message} ${JSON.stringify(error)} ${error.stack}`;
    assert.equal(serialized.includes(FAKE_KEY), false);
    assert.doesNotMatch(error.message, /10\.0\.0\.5|Token|1001/);
  }
  // HTML 验证页 / WAF 页：解析失败也不泄漏
  const html = transport({ status: 403, headers: { 'content-type': 'text/html' }, body: `<html><body>${FAKE_KEY}<script>alert(1)</script></body></html>` });
  const error = await fetchUpstreamEndpoint({ region: 'cn', endpoint: 'quotaLimit', apiKey: FAKE_KEY, httpRequest: html.httpRequest }).catch((e) => e);
  assert.equal(error.category, 'auth');
  assert.equal(`${error.message}${error.stack}`.includes(FAKE_KEY), false);
  assert.equal(`${error.message}`.includes('<'), false);
});

test('T-03-3 2xx 但解析失败 / 非 JSON content-type / 结构不符 / 体量超限 / 业务码失败 → format 或 upstream', async () => {
  const run = async (response) => {
    const { httpRequest } = transport(response);
    return fetchUpstreamEndpoint({ region: 'cn', endpoint: 'quotaLimit', apiKey: FAKE_KEY, httpRequest }).then(
      () => 'ok',
      (error) => error.category,
    );
  };
  assert.equal(await run({ status: 200, headers: { 'content-type': 'text/html' }, body: '<html></html>' }), 'format');
  assert.equal(await run({ status: 200, headers: { 'content-type': 'application/json' }, body: 'not json' }), 'format');
  assert.equal(await run({ status: 200, headers: { 'content-type': 'application/json' }, body: '[]' }), 'format');
  assert.equal(await run({ status: 200, headers: { 'content-type': 'application/json' }, body: '"str"' }), 'format');
  assert.equal(await run({ status: 200, headers: { 'content-type': 'application/json' }, body: 'null' }), 'format');
  assert.equal(await run({ status: 200, headers: { 'content-type': 'application/json' }, body: '{"__proto__":{"x":1},"data":{}}' }), 'format');
  assert.equal(await run({ status: 200, headers: { 'content-type': 'application/json' }, body: 'x'.repeat(1024 * 1024 + 1) }), 'format');
  assert.equal(await run({ status: 200, headers: {}, body: '{"data":{}}' }), 'ok'); // 缺 content-type 不判死
  assert.equal(await run({ status: 200, headers: { 'content-type': 'application/json' }, body: '{"code":200,"data":{}}' }), 'ok');
  assert.equal(await run({ status: 200, headers: { 'content-type': 'application/json' }, body: '{"code":0,"data":{}}' }), 'ok');
  assert.equal(await run({ status: 200, headers: { 'content-type': 'application/json' }, body: '{"code":1003,"msg":"fail","data":null}' }), 'upstream'); // 无 data 载荷 + 非成功码：明确失败
  assert.equal(await run({ status: 200, headers: { 'content-type': 'application/json' }, body: '{"code":"1302","data":{}}' }), 'ok'); // 有 data 载荷：陌生成功码不误判（真实业务码形状待 AC-08 确认）
});

test('T-21 宿主抛错（超时 / 网络策略拒绝 / 限流 / 权限）只按 error.code 分类，message 原文不外泄', async () => {
  const cases = [
    ['network_denied', 'network'], ['internal', 'network'], ['permission_denied', 'network'], ['rate_limited', 'rate_limit'],
  ];
  for (const [code, category] of cases) {
    const { httpRequest } = transport({ throw: { code, message: `connect ECONNREFUSED ${FAKE_KEY} https://10.0.0.5` } });
    const error = await fetchUpstreamEndpoint({ region: 'cn', endpoint: 'quotaLimit', apiKey: FAKE_KEY, httpRequest }).catch((e) => e);
    assert.equal(error.category, category);
    assert.equal(error.message.includes(FAKE_KEY), false);
    assert.equal(error.message.includes('10.0.0.5'), false);
    assert.equal(error.message.includes('ECONNREFUSED'), false);
  }
});

test('业务码提取：仅整数或 ^\\d{1,8}$；其余 null；不保留 payload', () => {
  assert.equal(businessCodeOf({ code: 200 }), 200);
  assert.equal(businessCodeOf({ code: '1302' }), 1302);
  assert.equal(businessCodeOf({ status: 5 }), 5);
  for (const bad of [{ code: 'abc' }, { code: '13021234567890' }, { code: 1.5 }, { code: null }, {}, null, 'x', []]) {
    assert.equal(businessCodeOf(bad), null);
  }
});

test('T-05 零入参：endpoint / region 之外没有任何调用方可控字段进入出站请求', () => {
  const url = buildUpstreamUrl('cn', 'quotaLimit', { startTime: "2026-12-22 08:00:00\r\nX-Injected: 1", endTime: '2026-12-22 08:00:00 OR 1=1' });
  assert.equal(url, `https://open.bigmodel.cn${ENDPOINT_PATHS.quotaLimit}`); // 非法时间串被丢弃，不做任何拼接
});

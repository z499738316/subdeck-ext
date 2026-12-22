/* 出站适配单测（安全红线 T-01 / T-19 / T-21 出站边界、T-03 非 2xx 响应体不保留、T-05 入参零参与）。
 * 传输全部走注入桩，不访问外网。时间参数按 Asia/Shanghai（+08:00）显式生成（裁决 2），黄金值钉死。
 */
import assert from 'node:assert/strict';
import test from 'node:test';
import {
  ENDPOINT_METHODS,
  ENDPOINT_PATHS,
  REQUEST_HEADERS,
  RESET_USE_TIMEOUT_MS,
  UPSTREAM_TIMEOUT_MS,
} from '../src/constants.js';
import {
  buildUpstreamHeaders,
  buildUpstreamUrl,
  businessCodeOf,
  createUpstreamClient,
  fetchUpstreamEndpoint,
  formatWindowParam,
  hostOfRegion,
  shanghaiDayStart,
} from '../src/upstream.js';
import { FAKE_KEY, hostError } from './helpers.mjs';

const NOW = Date.UTC(2026, 11, 22, 8, 0, 0);
const GET_PATHS = [
  ENDPOINT_PATHS.quotaLimit,
  ENDPOINT_PATHS.resetList,
  ENDPOINT_PATHS.activity,
  ENDPOINT_PATHS.usageDetail,
];

function pad(value) {
  return String(value).padStart(2, '0');
}

function shanghaiTime(ms) {
  // 对照实现：UTC 分量 + 8h（与 formatWindowParam 的固定偏移一致）。
  const shifted = new Date(ms + 8 * 3600_000);
  return `${shifted.getUTCFullYear()}-${pad(shifted.getUTCMonth() + 1)}-${pad(shifted.getUTCDate())} ${pad(shifted.getUTCHours())}:${pad(shifted.getUTCMinutes())}:${pad(shifted.getUTCSeconds())}`;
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

test('T-01-2 路径恰为 4 条 GET + 1 条 POST 常量；方法来自冻结方法表；URL = https + 常量主机 + 常量路径 + 白名单 query', () => {
  // 恰 4 条 GET 路径 + 1 条 POST 路径（T-21-1；model-usage / tool-usage 已随功能移除、不留休眠）
  assert.deepEqual(Object.keys(ENDPOINT_PATHS).sort(), ['activity', 'quotaLimit', 'resetList', 'resetUse', 'usageDetail']);
  assert.deepEqual(GET_PATHS, [
    '/api/monitor/usage/quota/limit',
    '/api/biz/customer-package-reset/list',
    '/api/monitor/token-usage/activity',
    '/api/monitor/token-usage/usage-detail',
  ]);
  assert.equal(ENDPOINT_PATHS.resetUse, '/api/biz/customer-package-reset/use');
  assert.deepEqual({ ...ENDPOINT_METHODS }, {
    quotaLimit: 'GET', resetList: 'GET', activity: 'GET', usageDetail: 'GET', resetUse: 'POST',
  });
  // /api/biz/ 下只允许 reset/list 与 reset/use 两条（T-21-1）
  assert.equal(GET_PATHS.filter((path) => path.startsWith('/api/biz/')).length, 1);
  assert.equal(buildUpstreamUrl('cn', 'quotaLimit'), `https://open.bigmodel.cn${ENDPOINT_PATHS.quotaLimit}`);
  const url = buildUpstreamUrl('cn', 'activity', { startTime: '2026-12-21 08:00:00', endTime: '2026-12-22 08:00:00', type: '1' });
  assert.equal(url, `https://open.bigmodel.cn${ENDPOINT_PATHS.activity}?startTime=2026-12-21%2008%3A00%3A00&endTime=2026-12-22%2008%3A00%3A00&type=1`);
  assert.equal(new URL(url).protocol, 'https:');
  assert.equal(new URL(url).searchParams.get('type'), '1');
  // 白名单外 / 非法值一律丢弃，不拼接（T-21-4）：usageType 非枚举、type 非常量、query 键任意注入
  assert.equal(
    buildUpstreamUrl('cn', 'usageDetail', { startTime: '2026-12-21 08:00:00', endTime: '2026-12-22 08:00:00', type: '1', usageType: 'DROP TABLE' }),
    `https://open.bigmodel.cn${ENDPOINT_PATHS.usageDetail}?startTime=2026-12-21%2008%3A00%3A00&endTime=2026-12-22%2008%3A00%3A00&type=1`,
  );
  assert.equal(
    buildUpstreamUrl('cn', 'usageDetail', { startTime: '2026-12-21 08:00:00', endTime: '2026-12-22 08:00:00', type: '9', usageType: 'MODEL', url: 'http://169.254.169.254/', apiKey: FAKE_KEY }),
    `https://open.bigmodel.cn${ENDPOINT_PATHS.usageDetail}?startTime=2026-12-21%2008%3A00%3A00&endTime=2026-12-22%2008%3A00%3A00&usageType=MODEL`,
  );
  assert.equal(buildUpstreamUrl('evil', 'quotaLimit'), null);
  assert.equal(buildUpstreamUrl('cn', 'nope'), null);
  assert.equal(buildUpstreamUrl('cn', '__proto__'), null);
});

test('T-19-2 / T-26-2 纵深防御：非 cn 主机拒绝构造 use 的 URL；use 无 query', () => {
  assert.equal(buildUpstreamUrl('intl', 'resetUse'), null);
  assert.equal(buildUpstreamUrl('evil.com', 'resetUse'), null);
  const url = buildUpstreamUrl('cn', 'resetUse');
  assert.equal(url, `https://open.bigmodel.cn${ENDPOINT_PATHS.resetUse}`);
  assert.equal(new URL(url).search, '');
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

test('T-14 时间参数按 Asia/Shanghai（+08:00）显式生成（不依赖进程本地时区）；黄金值：UTC 16:30 = 上海次日 00:30', () => {
  // 跨日界黄金值（test-plan 3.4-1）：UTC 2026-12-22T16:30Z → 上海 2026-12-23 00:30:00
  assert.equal(formatWindowParam(Date.UTC(2026, 11, 22, 16, 30, 0)), '2026-12-23 00:30:00');
  // 未跨日（test-plan 3.4-2）：UTC 2026-01-01T15:59Z → 上海 2026-01-01 23:59:00
  assert.equal(formatWindowParam(Date.UTC(2026, 0, 1, 15, 59, 0)), '2026-01-01 23:59:00');
  // 跨年 + 跨日（test-plan 3.4-3）：UTC 2025-12-31T16:30Z → 上海 2026-01-01 00:30:00
  assert.equal(formatWindowParam(Date.UTC(2025, 11, 31, 16, 30, 0)), '2026-01-01 00:30:00');
  assert.equal(formatWindowParam(NaN), null);
  // 「今天」00:00 起点：上海日界（30 天窗口 = 今天往回 29 天；3 天 = 往回 2 天）
  assert.equal(shanghaiDayStart(Date.UTC(2026, 11, 22, 16, 30, 0), 29), Date.UTC(2026, 10, 24, 0, 0, 0) - 8 * 3600_000);
  assert.equal(formatWindowParam(shanghaiDayStart(Date.UTC(2026, 11, 22, 16, 30, 0), 29)), '2026-11-24 00:00:00');
  assert.equal(formatWindowParam(shanghaiDayStart(Date.UTC(2026, 11, 22, 16, 30, 0), 2)), '2026-12-21 00:00:00');
  // 跨年黄金值：上海 2026-01-01 00:30 → 30 天窗口起点 2025-12-03 00:00:00、3 天窗口起点 2025-12-30 00:00:00
  assert.equal(formatWindowParam(shanghaiDayStart(Date.UTC(2025, 11, 31, 16, 30, 0), 29)), '2025-12-03 00:00:00');
  assert.equal(formatWindowParam(shanghaiDayStart(Date.UTC(2025, 11, 31, 16, 30, 0), 2)), '2025-12-30 00:00:00');
  assert.equal(shanghaiDayStart(NOW, -1), null);
  assert.equal(shanghaiDayStart(NaN, 1), null);
  assert.equal(shanghaiDayStart(NOW, 1.5), null);
});

test('T-14 出站 URL 的时间参数 = Asia/Shanghai 窗口；endTime 恒为当前时刻（不构造 23:59:59 结尾）', async () => {
  const seen = [];
  const httpRequest = async (req) => {
    seen.push(req);
    return { status: 200, headers: {}, body: '{"code":200,"data":{}}' };
  };
  const recording = createUpstreamClient({ httpRequest, timeoutMs: 5000 });
  const start30 = shanghaiDayStart(NOW, 29);
  const start3 = shanghaiDayStart(NOW, 2);
  await Promise.all([
    recording.fetchQuotaLimit('cn', FAKE_KEY),
    recording.fetchResetList('cn', FAKE_KEY),
    recording.fetchActivity('cn', FAKE_KEY, start30, NOW),
    recording.fetchUsageDetail('cn', FAKE_KEY, 'MODEL', start3, NOW),
    recording.fetchUsageDetail('cn', FAKE_KEY, 'MCP', start3, NOW),
  ]);
  const byPath = (path) => seen.map((req) => new URL(req.url)).filter((url) => url.pathname === path);
  assert.equal(byPath(ENDPOINT_PATHS.quotaLimit)[0].search, ''); // quota/limit 无 query
  const resetList = byPath(ENDPOINT_PATHS.resetList)[0];
  assert.deepEqual([...resetList.searchParams.keys()], ['targetType']);
  assert.equal(resetList.searchParams.get('targetType'), 'PERSONAL');
  const activity = byPath(ENDPOINT_PATHS.activity)[0];
  assert.deepEqual([...activity.searchParams.keys()], ['startTime', 'endTime', 'type']);
  assert.equal(activity.searchParams.get('startTime'), shanghaiTime(start30));
  assert.equal(activity.searchParams.get('endTime'), shanghaiTime(NOW)); // 终点恒为当前时刻
  assert.equal(activity.searchParams.get('type'), '1');
  const detailModel = byPath(ENDPOINT_PATHS.usageDetail).at(0);
  const detailMcp = byPath(ENDPOINT_PATHS.usageDetail).at(1);
  assert.equal(detailModel.searchParams.get('usageType'), 'MODEL');
  assert.equal(detailMcp.searchParams.get('usageType'), 'MCP');
  assert.equal(detailModel.searchParams.get('startTime'), shanghaiTime(start3));
  assert.equal(seen[0].url.includes(FAKE_KEY), false); // Key 绝不进 URL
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

test('T-01/T-19 出站请求形状：GET 无 body；POST 仅 use 一条常量路径、body 由插件序列化、超时 30s（钳制 100–30000）', async () => {
  const { calls, httpRequest } = transport();
  await fetchUpstreamEndpoint({ region: 'cn', endpoint: 'quotaLimit', query: {}, apiKey: FAKE_KEY, httpRequest });
  assert.equal(calls.length, 1);
  assert.equal(calls[0].method, 'GET');
  assert.equal(Object.hasOwn(calls[0], 'body'), false);
  assert.equal(calls[0].timeoutMs, UPSTREAM_TIMEOUT_MS);
  assert.deepEqual(Object.keys(calls[0]).sort(), ['headers', 'method', 'timeoutMs', 'url']);
  // POST（use）：方法/路径只来自常量表；timeoutMs 默认 30 秒（裁决 5）
  const t2 = transport();
  await fetchUpstreamEndpoint({ region: 'cn', endpoint: 'resetUse', apiKey: FAKE_KEY, httpRequest: t2.httpRequest, body: '{"targetType":"PERSONAL"}' });
  assert.equal(t2.calls[0].method, 'POST');
  assert.equal(new URL(t2.calls[0].url).pathname, ENDPOINT_PATHS.resetUse);
  assert.equal(t2.calls[0].timeoutMs, RESET_USE_TIMEOUT_MS);
  assert.equal(t2.calls[0].body, '{"targetType":"PERSONAL"}');
  const t3 = transport();
  await fetchUpstreamEndpoint({ region: 'cn', endpoint: 'resetUse', apiKey: FAKE_KEY, httpRequest: t3.httpRequest, body: 'x', timeoutMs: 999_999 });
  assert.equal(t3.calls[0].timeoutMs, 30000);
  const t4 = transport();
  await fetchUpstreamEndpoint({ region: 'cn', endpoint: 'quotaLimit', apiKey: FAKE_KEY, httpRequest: t4.httpRequest, timeoutMs: 1 });
  assert.equal(t4.calls[0].timeoutMs, 100);
  // GET 端点传入 body 也无 body 键（方法来自冻结方法表，T-19-1）
  const t5 = transport();
  await fetchUpstreamEndpoint({ region: 'cn', endpoint: 'quotaLimit', apiKey: FAKE_KEY, httpRequest: t5.httpRequest, body: '{"x":1}' });
  assert.equal(Object.hasOwn(t5.calls[0], 'body'), false);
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
  const url = buildUpstreamUrl('cn', 'activity', { startTime: "2026-12-22 08:00:00\r\nX-Injected: 1", endTime: '2026-12-22 08:00:00 OR 1=1', type: '1 OR 1=1' });
  // 非法时间串与非常量值全部丢弃（不拼接），URL 不含任何调用方可控内容。
  assert.equal(url, `https://open.bigmodel.cn${ENDPOINT_PATHS.activity}`);
});

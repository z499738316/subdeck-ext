/* 集成测试（宿主替身 + 进程内替身上游 + 假时钟驱动 service）：
 * AC-01（T-01～T-05、T-10）、AC-03（T-14～T-17）、AC-04（T-18～T-20）、AC-05（T-22～T-24）、T-05 路由、AC-09（T-39）。
 */
import assert from 'node:assert/strict';
import test from 'node:test';
import * as entry from '../src/index.js';
import { normalizeConfig } from '../src/service.js';
import {
  FAKE_KEY,
  REGION_HOSTS,
  allLogs,
  assertNoSecret,
  callApi,
  createHarness,
  jsonResponse,
  modelBody,
  outboundCount,
  quotaBody,
  refresh,
  toolBody,
} from './helpers.mjs';

const NOW = Date.UTC(2026, 11, 22, 8, 0, 0);
const INTERVAL = 15_000;

function wired(options = {}) {
  const harness = createHarness({ startMs: NOW, ...options });
  const ready = harness.service.activate();
  return { harness, ready };
}

const errorCodes = (summary) => Object.fromEntries(
  Object.entries(summary.blocks).map(([key, block]) => [key, block.state === 'error' ? block.error.code : block.state]),
);

test('T-01 未填 API Key：零出站、空态、不报错（不崩溃、无 error 日志）', async () => {
  const { harness, ready } = wired({ config: { apiKey: '', region: 'cn', autoRefresh: '300' } });
  await ready;
  const { status, data } = await refresh(harness.service);
  assert.equal(status, 200);
  assert.equal(data.ok, true);
  assert.equal(data.summary.configured, false);
  assert.equal(data.summary.regionLabel, '智谱国内');
  assert.deepEqual(errorCodes(data.summary), { quota: 'empty', model: 'empty', tool: 'empty' });
  assert.equal(outboundCount(harness), 0);
  assert.equal(allLogs(harness).some((log) => log.level === 'error' || log.level === 'warn'), false);
});

test('T-01 Key 含控制字符 / 空白 / 非 ASCII：按未配置处理，零出站（T-01-4 纵深防御）', async () => {
  for (const apiKey of ['key\r\nX-Injected: 1', 'key with space', '中文', 'a'.repeat(513), 123, null]) {
    const { harness, ready } = wired({ config: { apiKey, region: 'cn' } });
    await ready;
    const { data } = await refresh(harness.service);
    assert.equal(data.summary.configured, false, `Key ${JSON.stringify(apiKey)}`);
    assert.equal(outboundCount(harness), 0);
  }
});

test('T-02 填 Key 后：出站恰 3 个 GET 到 open.bigmodel.cn；头恰 4 个且 authorization = Key 原值（无 Bearer）', async () => {
  const { harness, ready } = wired();
  await ready;
  const { status, data } = await refresh(harness.service);
  assert.equal(status, 200);
  const summary = data.summary;
  assert.equal(summary.configured, true);
  assert.equal(summary.region, 'cn');
  assert.equal(summary.regionLabel, '智谱国内');
  assert.equal(summary.autoRefreshSec, 300);
  assert.equal(summary.level, 'Pro');
  assert.equal(outboundCount(harness), 3);
  assert.equal(harness.hostState.httpCalls.length, 3); // 确实经宿主出站
  for (const call of harness.backend.calls) {
    const url = new URL(call.url);
    assert.equal(url.protocol, 'https:');
    assert.equal(url.hostname, REGION_HOSTS.cn);
    assert.equal(url.port, '');
    assert.equal(call.method, 'GET');
    assert.equal(Object.hasOwn(call, 'body'), false);
    assert.equal(call.timeoutMs, 15_000);
    assert.deepEqual(Object.keys(call.headers).sort(), ['accept', 'accept-language', 'authorization', 'content-type']);
    assert.equal(call.headers.authorization, FAKE_KEY);
    assert.equal(call.headers['content-type'], 'application/json');
    assert.ok(call.headers['accept-language']);
    assert.equal(call.url.includes(FAKE_KEY), false);
  }
  assert.deepEqual(
    harness.backend.calls.map((call) => new URL(call.url).pathname).sort(),
    ['/api/monitor/usage/model-usage', '/api/monitor/usage/quota/limit', '/api/monitor/usage/tool-usage'],
  );
  const quota = summary.blocks.quota;
  assert.equal(quota.state, 'ok');
  assert.deepEqual(quota.limits.map((limit) => limit.id), ['5h', 'week', 'mcp']);
  const byId = Object.fromEntries(quota.limits.map((limit) => [limit.id, limit]));
  assert.equal(byId['5h'].remaining, 87.3);
  assert.equal(byId['5h'].used, 12.7);
  assert.equal(byId.week.remaining, 60);
  assert.equal(byId.mcp.remaining, 95);
  assert.deepEqual(byId.mcp.usageDetails, [
    { name: 'search-prime', value: 3, unit: null },
    { name: 'web-reader', value: 2, unit: null },
  ]);
  assert.equal(byId.mcp.usedAmount, 5); // currentValue / usage = 已用量 / 总量（参考实现佐证）
  assert.equal(byId.mcp.total, 100);
  assert.equal(byId['5h'].usedAmount, 1_200_000);
  assert.equal(byId['5h'].total, null); // 未给总量不兜底（A-3）
  assert.equal(summary.updatedAt, NOW);
});

test('T-03 区服改为 Z.ai 国际站：configReload=live 不重启即生效，出站发往 api.z.ai，标题区显示「Z.ai 国际站」', async () => {
  const { harness, ready } = wired();
  await ready;
  await refresh(harness.service);
  assert.ok(harness.backend.calls.every((call) => new URL(call.url).hostname === REGION_HOSTS.cn));
  harness.hostState.config.region = 'intl';
  await harness.service.configChanged();
  // 配置变更清缓存与冷却：立即重新查询（不受上一轮节流影响）
  const { data } = await refresh(harness.service);
  assert.equal(data.throttled, false);
  assert.equal(data.summary.regionLabel, 'Z.ai 国际站');
  assert.equal(outboundCount(harness), 6);
  const latest = harness.backend.calls.slice(3);
  assert.equal(latest.length, 3);
  for (const call of latest) {
    const url = new URL(call.url);
    assert.equal(url.hostname, REGION_HOSTS.intl);
    assert.equal(url.pathname.startsWith('/api/monitor/usage/'), true);
    assert.equal(call.headers.authorization, FAKE_KEY);
  }
});

test('T-04 Key 无效 / 与区服不匹配（401、403、2xx 鉴权业务码形态）：三区块固定 auth 文案，可重试、不崩溃', async () => {
  for (const spec of [
    { status: 401, body: { code: 401, msg: `Token 非法 ${FAKE_KEY}` } },
    { status: 403, body: '<html>forbidden</html>', headers: { 'content-type': 'text/html' } },
  ]) {
    const { harness, ready } = wired({ backend: { quota: spec, model: spec, tool: spec } });
    await ready;
    const { status, data } = await refresh(harness.service);
    assert.equal(status, 200); // 区块级降级，不是页面级错误
    for (const block of Object.values(data.summary.blocks)) {
      assert.equal(block.state, 'error');
      assert.deepEqual(block.error, { code: 'auth', message: 'API Key 无效或无权限，请到插件配置中检查' });
      assert.equal(block.stale, undefined);
    }
    assertNoSecret(data, [FAKE_KEY]);
    assertNoSecret(allLogs(harness));
    // 可重试：冷却后再次刷新重新出站
    harness.clock.advance(INTERVAL);
    await refresh(harness.service);
    assert.equal(outboundCount(harness), 6);
    harness.service.deactivate();
  }
});

test('T-05 鉴权通过但额度列表为空：额度区块 ok + limits []（页面显示「未查询到套餐额度…」），其余区块正常', async () => {
  const { harness, ready } = wired({ backend: { quota: jsonResponse({ code: 200, data: { level: 'pro', limits: [] } }) } });
  await ready;
  const { data } = await refresh(harness.service);
  assert.equal(data.summary.blocks.quota.state, 'ok');
  assert.deepEqual(data.summary.blocks.quota.limits, []);
  assert.equal(data.summary.blocks.model.state, 'ok');
  assert.equal(data.summary.blocks.tool.state, 'ok');
});

test('T-10 配置再校验：非法 region 回落 cn、非法 autoRefresh 回落 300、off → 不自动刷新；均不出站到非白名单主机', async () => {
  const bad = normalizeConfig({ apiKey: FAKE_KEY, region: 'evil.com', autoRefresh: 0 });
  assert.equal(bad.region, 'cn');
  assert.equal(bad.autoRefresh, '300');
  assert.equal(bad.apiKeyValid, true);
  const off = normalizeConfig({ apiKey: FAKE_KEY, region: 'intl', autoRefresh: 'off' });
  assert.equal(off.region, 'intl');
  assert.equal(off.autoRefresh, 'off');
  assert.equal(normalizeConfig(null).apiKeyValid, false);
  assert.equal(normalizeConfig('str').region, 'cn');
  // autoRefresh 为 0 / 负数 / '1'（低于下限）时一律回落 300：不产生低于 60 秒的刷新间隔
  for (const value of [0, -5, '1', '30', '59', true, {}]) {
    assert.equal(normalizeConfig({ apiKey: FAKE_KEY, autoRefresh: value }).autoRefresh, '300', `autoRefresh=${String(value)}`);
  }
  for (const value of [60, '60', 300, '300', 900, '900']) {
    assert.equal(normalizeConfig({ apiKey: FAKE_KEY, autoRefresh: value }).autoRefresh, String(value));
  }
  const { harness, ready } = wired({ config: { apiKey: FAKE_KEY, region: 'evil.com', autoRefresh: '1' } });
  await ready;
  const { data } = await refresh(harness.service);
  assert.equal(data.summary.region, 'cn');
  assert.equal(data.summary.autoRefreshSec, 300);
  assert.ok(harness.backend.calls.every((call) => [REGION_HOSTS.cn, REGION_HOSTS.intl].includes(new URL(call.url).hostname)));
  harness.clock.advance(3600_000); // 推进 1 小时：进程内无后台定时出站
  assert.equal(outboundCount(harness), 3);
});

test('T-23 autoRefresh=off → autoRefreshSec null（页面不调度自动刷新）；进程内不设后台定时器，无人请求即零出站', async () => {
  const { harness, ready } = wired({ config: { apiKey: FAKE_KEY, region: 'cn', autoRefresh: 'off' } });
  await ready;
  const { data } = await refresh(harness.service);
  assert.equal(data.summary.autoRefreshSec, null);
  harness.clock.advance(24 * 3600_000);
  assert.equal(outboundCount(harness), 3);
  for (const [value, sec] of [['60', 60], ['900', 900]]) {
    const other = wired({ config: { apiKey: FAKE_KEY, region: 'cn', autoRefresh: value } });
    await other.ready;
    assert.equal((await refresh(other.harness.service)).data.summary.autoRefreshSec, sec);
  }
});

test('T-14/T-15 模型用量：合计 + 窗口回显；接口未见按模型明细 → 只给合计；给出明细数组时按 tokens 降序', async () => {
  const { harness, ready } = wired();
  await ready;
  const { data } = await refresh(harness.service);
  const model = data.summary.blocks.model;
  assert.equal(model.state, 'ok');
  assert.equal(model.totalTokens, 45_230_190);
  assert.equal(model.totalCalls, 1286);
  assert.deepEqual(model.models, []); // 默认 fixture（参考实现佐证形态）无按模型明细
  assert.deepEqual(data.summary.window, { start: NOW - 86_400_000, end: NOW });
  const modelCall = harness.backend.calls.find((call) => call.url.includes('model-usage'));
  const local = (ms) => {
    const d = new Date(ms);
    const pad = (n) => String(n).padStart(2, '0');
    return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
  };
  assert.equal(new URL(modelCall.url).searchParams.get('startTime'), local(NOW - 86_400_000)); // 进程本地时区
  assert.equal(new URL(modelCall.url).searchParams.get('endTime'), local(NOW));
  assert.match(new URL(modelCall.url).searchParams.get('startTime'), /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/);
  assert.match(new URL(modelCall.url).searchParams.get('endTime'), /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/);
  harness.service.deactivate();

  const withDetails = wired({
    backend: {
      model: jsonResponse({
        data: {
          totalUsage: { totalTokensUsage: 7, totalModelCallCount: 3 },
          models: [
            { model: 'glm-4.6', totalTokensUsage: 5, callCount: 2 },
            { model: 'glm-4.5-air', totalTokensUsage: 2, callCount: 1 },
          ],
        },
      }),
    },
  });
  await withDetails.ready;
  const detailed = (await refresh(withDetails.harness.service)).data.summary.blocks.model;
  assert.equal(detailed.totalCalls, 3);
  assert.deepEqual(detailed.models, [
    { name: 'glm-4.6', tokens: 5, calls: 2 },
    { name: 'glm-4.5-air', tokens: 2, calls: 1 },
  ]);
});

test('T-16 MCP 工具用量：固定计数器形态 → 常量表显示名、按次数降序；空数据 → tools []（页面显示「近 24 小时暂无 MCP 调用」）', async () => {
  const { harness, ready } = wired();
  await ready;
  const tool = (await refresh(harness.service)).data.summary.blocks.tool;
  assert.deepEqual(tool.tools, [
    { name: 'Network Searches', calls: 12 },
    { name: 'Web Reads', calls: 7 },
    { name: 'ZRead Calls', calls: 3 },
  ]);
  harness.service.deactivate();
  const empty = wired({ backend: { tool: jsonResponse({ data: { totalUsage: {} } }) } });
  await empty.ready;
  const block = (await refresh(empty.harness.service)).data.summary.blocks.tool;
  assert.equal(block.state, 'ok');
  assert.deepEqual(block.tools, []);
});

test('T-17 区块级降级：model-usage 失败只影响模型统计区；额度区与 MCP 区正常；tool-usage 失败对称', async () => {
  const { harness, ready } = wired({ backend: { model: { status: 503, body: { msg: 'down' } } } });
  await ready;
  const { data } = await refresh(harness.service);
  assert.deepEqual(errorCodes(data.summary), { quota: 'ok', model: 'upstream', tool: 'ok' });
  assert.equal(data.summary.blocks.model.error.message, '智谱服务暂时不可用，请稍后重试');
  assert.equal(data.summary.level, 'Pro');
  assert.equal(outboundCount(harness), 3);
  harness.service.deactivate();

  const toolDown = wired({ backend: { tool: { throw: { code: 'network_denied', message: '策略拒绝' } } } });
  await toolDown.ready;
  const second = (await refresh(toolDown.harness.service)).data.summary;
  assert.deepEqual(errorCodes(second), { quota: 'ok', model: 'ok', tool: 'network' });
  assert.equal(second.blocks.tool.error.message, '无法连接智谱服务，请检查网络');
});

test('T-19 接口无到期字段 → expiry.available=false + 固定文案；不从周额度 nextResetTime 推算；其余区块不受影响', async () => {
  const { harness, ready } = wired();
  await ready;
  const { data } = await refresh(harness.service);
  assert.deepEqual(data.summary.expiry, {
    available: false,
    message: '智谱用量接口未提供订阅到期时间，请以智谱控制台为准',
  });
  assert.equal(data.summary.blocks.quota.limits.find((limit) => limit.id === 'week').nextResetAt, NOW + 3 * 86_400_000);
  assert.equal(data.summary.blocks.model.state, 'ok');
  assert.equal(data.summary.blocks.tool.state, 'ok');
});

test('T-18 接口含到期字段（未来 / 已过期）→ available=true；T-20 其余区块不受影响', async () => {
  const future = wired({ backend: { quota: jsonResponse({ ...quotaBody({ now: NOW }), data: { ...quotaBody({ now: NOW }).data, expireTime: NOW + 10 * 86_400_000 } }) } });
  await future.ready;
  const first = (await refresh(future.harness.service)).data.summary;
  assert.deepEqual(first.expiry, { available: true, date: NOW + 10 * 86_400_000, expired: false });
  assert.equal(first.blocks.quota.state, 'ok');
  future.harness.service.deactivate();

  const past = wired({ backend: { quota: jsonResponse({ ...quotaBody({ now: NOW }), data: { ...quotaBody({ now: NOW }).data, subscriptionExpiredAt: NOW - 2 * 86_400_000 } }) } });
  await past.ready;
  const second = (await refresh(past.harness.service)).data.summary;
  assert.deepEqual(second.expiry, { available: true, date: NOW - 2 * 86_400_000, expired: true });
  assert.equal(second.blocks.model.state, 'ok');
  assert.equal(second.blocks.tool.state, 'ok');
  // 非法形态（字符串日期 / 范围外）不当作到期
  const weird = wired({ backend: { quota: jsonResponse({ code: 200, data: { level: 'pro', limits: [], expireTime: '2027-01-15', planExpiredAt: 123 } }) } });
  await weird.ready;
  assert.equal((await refresh(weird.harness.service)).data.summary.expiry.available, false);
});

test('T-22 节流：冷却期内再次刷新返回上次结果（throttled=true）、更新时间不变、出站不放大；冷却到期后恢复', async () => {
  const { harness, ready } = wired();
  await ready;
  const first = (await refresh(harness.service)).data;
  assert.equal(first.throttled, false);
  harness.clock.advance(1000);
  const second = (await refresh(harness.service)).data;
  assert.equal(second.throttled, true);
  assert.equal(second.retryAfterSec, 14);
  assert.equal(second.updatedAt, first.updatedAt);
  assert.equal(second.summary.updatedAt, NOW);
  assert.deepEqual(second.summary, first.summary);
  assert.equal(outboundCount(harness), 3);
  // 连点 20 次
  for (let i = 0; i < 20; i += 1) {
    harness.clock.advance(100);
    assert.equal((await refresh(harness.service)).data.throttled, true);
  }
  assert.equal(outboundCount(harness), 3);
  harness.clock.advance(INTERVAL - 1000 - 2000 + 1);
  const third = (await refresh(harness.service)).data;
  assert.equal(third.throttled, false);
  assert.equal(third.updatedAt, harness.clock.value);
  assert.equal(outboundCount(harness), 6);
});

test('T-11 在途合并（经 service）：3 个并发刷新请求共享一轮出站，结果一致', async () => {
  const { harness, ready } = wired();
  await ready;
  const [a, b, c] = await Promise.all([refresh(harness.service), refresh(harness.service), refresh(harness.service)]);
  assert.equal(outboundCount(harness), 3);
  assert.equal(a.data.throttled, false);
  assert.equal(b.data.throttled, false);
  assert.equal(c.data.throttled, false);
  assert.deepEqual(a.data.summary, b.data.summary);
  assert.deepEqual(b.data.summary, c.data.summary);
});

test('T-24 有过成功数据后遇错：保留旧数据 + state error + stale + lastOkAt；无旧数据时只有固定错误', async () => {
  const { harness, ready } = wired();
  await ready;
  const first = (await refresh(harness.service)).data.summary;
  harness.clock.advance(INTERVAL);
  harness.backend.set('quota', { status: 500, body: { msg: 'oops' } });
  const second = (await refresh(harness.service)).data.summary;
  const quota = second.blocks.quota;
  assert.equal(quota.state, 'error');
  assert.equal(quota.stale, true);
  assert.equal(quota.lastOkAt, NOW);
  assert.deepEqual(quota.error, { code: 'upstream', message: '智谱服务暂时不可用，请稍后重试' });
  assert.deepEqual(quota.limits, first.blocks.quota.limits); // 旧数据原样保留
  assert.equal(second.level, 'Pro'); // 档位保留
  assert.equal(second.blocks.model.state, 'ok');
  assert.equal(second.blocks.model.updatedAt, NOW + INTERVAL);
  assert.equal(second.updatedAt, NOW + INTERVAL);
});

test('T-05 路由白名单：未知路径 404、已知路径方法不匹配 405、带 query/body/headers 的请求出站集合与无参完全一致', async () => {
  const { harness, ready } = wired();
  await ready;
  assert.equal((await callApi(harness.service, 'GET', '/status')).data.ok, true);
  assert.equal(outboundCount(harness), 0); // GET /status 不触发出站
  assert.equal((await callApi(harness.service, 'GET', '/nope')).status, 404);
  assert.equal((await callApi(harness.service, 'GET', '/refresh')).status, 405);
  assert.equal((await callApi(harness.service, 'POST', '/status')).status, 405);
  assert.equal((await callApi(harness.service, 'DELETE', '/refresh')).status, 405);
  assert.equal((await callApi(harness.service, 'GET', '/refresh/force')).status, 404);
  assert.equal((await callApi(harness.service, 'GET', '/status?x=1')).status, 400); // path 不应含 query
  const attacked = await callApi(harness.service, 'POST', '/refresh', { query: { force: 'true', url: 'http://127.0.0.1' }, body: '[object Object]', headers: { 'x-api-key': 'attacker', cookie: 'a=b' }, contentType: 'text/plain' });
  assert.equal(attacked.data.throttled, false);
  const shape = (call) => {
    const url = new URL(call.url);
    return { url: url.origin + url.pathname, queryKeys: [...url.searchParams.keys()], method: call.method, headers: call.headers, timeoutMs: call.timeoutMs };
  };
  const plain = harness.backend.calls.map(shape);
  assert.equal(plain.length, 3);
  harness.clock.advance(INTERVAL); // 窗口时间参数随假时钟变化，其余字段必须逐一致
  await callApi(harness.service, 'POST', '/refresh');
  assert.deepEqual(harness.backend.calls.slice(3).map(shape), plain); // 与无参请求的出站形状一致（query/body/headers 未透传）
  assert.equal((await callApi(harness.service, 'GET', '/status')).data.throttled, true); // 冷却期内读缓存：标记节流、不出站
  assert.equal(outboundCount(harness), 6);
  assert.equal((await callApi(harness.service, 'GET', '/bad\\path')).status, 400);
});

test('T-05 未就绪：入口未 activate 时 handleApi 固定 503；service 未 activate 时按未配置处理（零出站、不抛）', async () => {
  const harness = createHarness({ startMs: NOW });
  const notReady = await entry.handleApi({ method: 'POST', path: '/refresh' });
  assert.equal(notReady.status, 503);
  assert.deepEqual(JSON.parse(notReady.body), { error: { code: 'not_ready', message: '插件尚未就绪' } });
  // service 层（绕过入口守卫直接调用）未 activate 时自行读配置、按配置正常服务，不抛异常。
  const { status, data } = await callApi(harness.service, 'POST', '/refresh');
  assert.equal(status, 200);
  assert.equal(data.summary.configured, true);
  assert.equal(outboundCount(harness), 3);
});

test('T-04-2 配置变更时在途的旧请求晚到：结果丢弃、不污染新配置的数据', async () => {
  const harness = createHarness({ startMs: NOW });
  let release;
  const gate = new Promise((resolve) => {
    release = resolve;
  });
  let first = true;
  harness.hostState.config.apiKey = FAKE_KEY;
  harness.hostState.httpHandler = async (req) => {
    if (first) {
      first = false;
      await gate;
    }
    return harness.backend.httpRequest(req);
  };
  await harness.service.activate();
  const pending = refresh(harness.service); // 在途：卡在闸门
  harness.hostState.config.region = 'intl';
  await harness.service.configChanged(); // 配置先变更（代际推进、缓存清空）
  release(); // 旧代际的请求此刻才返回
  const staleResult = await pending;
  assert.equal(staleResult.status, 409); // 旧代际结果不返回给页面
  assert.equal(staleResult.data.error.code, 'stale_generation');
  assert.equal(staleResult.data.summary, undefined);
  const fresh = await refresh(harness.service);
  assert.equal(fresh.data.summary.regionLabel, 'Z.ai 国际站');
  assert.ok(harness.backend.calls.slice(-3).every((call) => new URL(call.url).hostname === REGION_HOSTS.intl));
});

test('T-39 生命周期：停止后重新启动配置保留；全程不访问 storage；入口不导出 migrate / handleHttp', async () => {
  const harness = createHarness({ startMs: NOW });
  await entry.activate(harness.host);
  await entry.configChanged(harness.host);
  const first = await entry.handleApi({ method: 'POST', path: '/refresh' });
  assert.equal(JSON.parse(first.body).summary.configured, true);
  entry.deactivate();
  const stopped = await entry.handleApi({ method: 'POST', path: '/refresh' });
  assert.equal(stopped.status, 503);
  await entry.activate(harness.host); // 重启：区服、自动刷新、Key 来自宿主配置，无需重录
  const restarted = JSON.parse((await entry.handleApi({ method: 'POST', path: '/refresh' })).body);
  assert.equal(restarted.summary.configured, true);
  assert.equal(restarted.summary.regionLabel, '智谱国内');
  assert.equal(restarted.summary.autoRefreshSec, 300);
  assert.equal(outboundCount(harness), 6);
  assert.equal(harness.hostState.storageCalls, 0);
  assert.equal(typeof entry.migrate, 'undefined');
  assert.equal(typeof entry.handleHttp, 'undefined');
  assert.deepEqual(Object.keys(entry).sort(), ['activate', 'configChanged', 'deactivate', 'handleApi']);
  entry.deactivate();
});

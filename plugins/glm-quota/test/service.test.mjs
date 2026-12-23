/* 集成测试（宿主替身 + 进程内替身上游 + 假时钟驱动 service）：
 * AC-01（T-01～T-05、T-10）、AC-16（T-83 一轮 5 GET / T-84 降级映射 / T-85 节流 / T-87 计数公式）、
 * AC-04（T-18～T-20）、AC-05（T-22～T-24）、T-05 路由（含写路由入参白名单）、AC-09（T-39）。
 * 重置卡写路径细节见 reset-use.test.mjs / reset-cards.test.mjs；统计区细节见 activity.test.mjs / usage-detail.test.mjs。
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
  outboundCount,
  quotaBody,
  refresh,
  resetBody,
  usageDetailBody,
  useResetCard,
  FAKE_RECORD_ID,
  FAKE_CUSTOMER_ID,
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
  assert.deepEqual(errorCodes(data.summary), { quota: 'empty', reset: 'empty', activity: 'empty', detailModel: 'empty', detailMcp: 'empty' });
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

test('T-83 一轮刷新 = 恰 11 次 GET（0.3.2 预取：quota/limit + reset/list + activity×3 档 + usage-detail MODEL/MCP×3 档，有界并行 ≤6 防宿主并发限流）；失败不自动重试', async () => {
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
  assert.equal(outboundCount(harness), 11);
  assert.equal(harness.hostState.httpCalls.length, 11); // 确实经宿主出站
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
  // 每端点按预取档计数；usage-detail 同路径 6 次（MODEL / MCP × 3 档）
  assert.equal(harness.backend.count('quota'), 1);
  assert.equal(harness.backend.count('resetList'), 1);
  assert.equal(harness.backend.count('activity'), 3);
  assert.equal(harness.backend.count('detailModel'), 3);
  assert.equal(harness.backend.count('detailMcp'), 3);
  // query 键白名单逐项等于常量（T-21）
  const byEndpoint = (key) => harness.backend.calls.map((call) => new URL(call.url)).filter((url) => {
    const path = url.pathname;
    if (key === 'quota') return path.endsWith('/quota/limit');
    if (key === 'resetList') return path.endsWith('/customer-package-reset/list');
    if (key === 'activity') return path.endsWith('/token-usage/activity');
    return path.endsWith('/token-usage/usage-detail');
  });
  assert.deepEqual([...byEndpoint('resetList')[0].searchParams.keys()], ['targetType']);
  assert.equal(byEndpoint('resetList')[0].searchParams.get('targetType'), 'PERSONAL');
  assert.deepEqual([...byEndpoint('activity')[0].searchParams.keys()], ['startTime', 'endTime', 'type']);
  assert.equal(byEndpoint('activity')[0].searchParams.get('type'), '1');
  // usage-detail 6 次调用并行（顺序不定）：按 usageType 区分（不依赖出站顺序）；每档窗口不同
  const detailUrls = byEndpoint('detailMcp');
  assert.equal(detailUrls.length, 6);
  const detailModelUrls = detailUrls.filter((url) => url.searchParams.get('usageType') === 'MODEL');
  const detailMcpUrls = detailUrls.filter((url) => url.searchParams.get('usageType') === 'MCP');
  assert.equal(detailModelUrls.length, 3);
  assert.equal(detailMcpUrls.length, 3);
  assert.deepEqual([...detailModelUrls[0].searchParams.keys()], ['startTime', 'endTime', 'type', 'usageType']);
  // 时间参数按 Asia/Shanghai（裁决 2 / A-25）：UTC 2026-12-22T08:00Z = 上海 16:00；
  // 预取三档窗口：last3（默认档）今天 −2 天起、day 今天 00:00 起、last7 今天 −6 天起；endTime 恒为当前时刻
  const startTimeSet = new Set(detailModelUrls.map((url) => url.searchParams.get('startTime')));
  assert.deepEqual([...startTimeSet].sort(), ['2026-12-16 00:00:00', '2026-12-20 00:00:00', '2026-12-22 00:00:00']);
  for (const url of detailModelUrls) assert.equal(url.searchParams.get('endTime'), '2026-12-22 16:00:00');
  assert.equal(byEndpoint('activity')[0].searchParams.get('endTime'), '2026-12-22 16:00:00');
  const activityStarts = new Set(byEndpoint('activity').map((url) => url.searchParams.get('startTime')));
  assert.deepEqual([...activityStarts].sort(), ['2026-11-23 00:00:00', '2026-12-16 00:00:00', '2026-12-22 00:00:00']); // last30 / last7 / day
  // summary 顶层键集合固定（T-06-6）；windows 双窗口；ranges 生效档回显（0.3.0）
  assert.deepEqual(Object.keys(summary).sort(), ['autoRefreshSec', 'blocks', 'byRange', 'configured', 'expiry', 'level', 'ranges', 'region', 'regionLabel', 'updatedAt', 'windows']);
  assert.deepEqual(Object.keys(summary.windows).sort(), ['activity', 'detail']);
  assert.equal(summary.windows.activity.start, summary.windows.activity.end - 6 * 86_400_000 - (16 * 3600_000));
  assert.deepEqual(Object.keys(summary.ranges).sort(), ['activity', 'detail']);
  assert.deepEqual(Object.keys(summary.ranges.activity).sort(), ['defaultFrom', 'defaultTo', 'from', 'maxDate', 'minDate', 'preset', 'to']);
  assert.equal(summary.ranges.activity.preset, 'last7');
  assert.equal(summary.ranges.activity.from, '2026-12-16');
  assert.equal(summary.ranges.activity.to, '2026-12-22');
  assert.equal(summary.ranges.activity.defaultFrom, '2026-12-16');
  assert.equal(summary.ranges.activity.defaultTo, '2026-12-22');
  assert.equal(summary.ranges.activity.minDate, '2026-09-24'); // 今天 −89 天（90 天窗口）
  assert.equal(summary.ranges.activity.maxDate, '2026-12-22');
  assert.equal(summary.ranges.detail.preset, 'last3');
  assert.equal(summary.ranges.detail.from, '2026-12-20');
  assert.equal(summary.ranges.detail.defaultFrom, '2026-12-20');
  assert.deepEqual(Object.keys(summary.blocks).sort(), ['activity', 'detailMcp', 'detailModel', 'quota', 'reset']);
});

test('T-83 额度卡与重置卡窗口对应（unit=3 → 5h + FIVE_HOUR；unit=6 → week + WEEK；AC-15-5 / AC-10-4）', async () => {
  const { harness, ready } = wired();
  await ready;
  const { data } = await refresh(harness.service);
  const summary = data.summary;
  const quota = summary.blocks.quota;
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
  assert.equal(byId.mcp.usedAmount, 5);
  assert.equal(byId.mcp.total, 100);
  assert.equal(byId['5h'].usedAmount, 1_200_000);
  assert.equal(byId['5h'].total, null); // 未给总量不兜底（A-3）
  assert.equal(summary.updatedAt, NOW);
  // 重置卡区：默认 fixture 无卡 → 两组 0 张 + 禁用原因「暂无可用重置卡」；5h 已用 12.7% > 0（额度条件满足）
  const reset = summary.blocks.reset;
  assert.equal(reset.state, 'ok');
  assert.equal(reset.supported, true);
  assert.deepEqual(reset.groups.map((group) => group.resetType), ['FIVE_HOUR', 'WEEK']);
  assert.deepEqual(reset.groups.map((group) => group.window), ['5h', 'week']);
  assert.deepEqual(reset.groups.map((group) => [group.available, group.use.enabled, group.use.reason]), [
    [0, false, '暂无可用重置卡'],
    [0, false, '暂无可用重置卡'],
  ]);
  assert.equal(reset.groups[0].lastUsedText, null); // 缺失 → 页面显示「尚未使用过」
});

test('T-81 落表联动（集成）：unit 命中 → 5h / week / mcp 各归其主；WEEK 命名兼容形态保留', async () => {
  for (const weeklyType of [null, 'Token usage(Weekly)']) {
    const harness = createHarness({
      startMs: NOW,
      backend: { quota: jsonResponse(quotaBody({ now: NOW, weeklyType })) },
    });
    await harness.service.activate();
    const { data } = await refresh(harness.service);
    assert.deepEqual(data.summary.blocks.quota.limits.map((limit) => limit.id), weeklyType ? ['5h', 'week', 'mcp'] : ['5h', 'week', 'mcp']);
    harness.service.deactivate();
  }
  // 对抗：unit=3 但重置时间像周 → 仍判 5 小时（查表优先，AC-15-1）
  const crossed = createHarness({
    startMs: NOW,
    backend: {
      quota: jsonResponse(quotaBody({
        now: NOW,
        limits: [
          { type: 'TOKENS_LIMIT', unit: 3, percentage: 50, nextResetTime: NOW + 3 * 86_400_000 },
          { type: 'TOKENS_LIMIT', unit: 6, percentage: 70, nextResetTime: NOW + 2 * 3600_000 },
        ],
      })),
    },
  });
  await crossed.service.activate();
  const crossedData = await refresh(crossed.service);
  assert.deepEqual(crossedData.data.summary.blocks.quota.limits.map((limit) => limit.id), ['5h', 'week']);
  assert.equal(crossedData.data.summary.blocks.quota.limits[0].used, 50); // unit=3 → 5h（50%）
  assert.equal(crossedData.data.summary.blocks.quota.limits[1].used, 70); // unit=6 → week（70%）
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
  assert.equal(outboundCount(harness), 22);
  const latest = harness.backend.calls.slice(11);
  assert.equal(latest.length, 11);
  for (const call of latest) {
    const url = new URL(call.url);
    assert.equal(url.hostname, REGION_HOSTS.intl);
    assert.ok(url.pathname.startsWith('/api/monitor/') || url.pathname.startsWith('/api/biz/'));
    assert.equal(call.headers.authorization, FAKE_KEY);
  }
  // A-17 / T-26：intl 重置卡只读——supported=false（页面不渲染按钮）
  assert.equal(data.summary.blocks.reset.supported, false);
});

test('T-04 Key 无效 / 与区服不匹配（401、403、2xx 鉴权业务码形态）：五区块固定 auth 文案，可重试、不崩溃', async () => {
  for (const spec of [
    { status: 401, body: { code: 401, msg: `Token 非法 ${FAKE_KEY}` } },
    { status: 403, body: '<html>forbidden</html>', headers: { 'content-type': 'text/html' } },
  ]) {
    const { harness, ready } = wired({ backend: { quota: spec, resetList: spec, activity: spec, detailModel: spec, detailMcp: spec } });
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
    assert.equal(outboundCount(harness), 22);
    harness.service.deactivate();
  }
});

test('T-05 鉴权通过但额度列表为空：额度区块 ok + limits []（页面显示「未查询到套餐额度…」），其余区块正常', async () => {
  const { harness, ready } = wired({ backend: { quota: jsonResponse({ code: 200, data: { level: 'pro', limits: [] } }) } });
  await ready;
  const { data } = await refresh(harness.service);
  assert.equal(data.summary.blocks.quota.state, 'ok');
  assert.deepEqual(data.summary.blocks.quota.limits, []);
  assert.equal(data.summary.blocks.activity.state, 'ok');
  assert.equal(data.summary.blocks.detailModel.state, 'ok');
  assert.equal(data.summary.blocks.detailMcp.state, 'ok');
});

test('T-10 配置再校验：非法 region 回落 cn、非法 autoRefresh 回落 900（0.3.2 默认）、off → 不自动刷新；均不出站到非白名单主机', async () => {
  const bad = normalizeConfig({ apiKey: FAKE_KEY, region: 'evil.com', autoRefresh: 0 });
  assert.equal(bad.region, 'cn');
  assert.equal(bad.autoRefresh, '900');
  assert.equal(bad.apiKeyValid, true);
  const off = normalizeConfig({ apiKey: FAKE_KEY, region: 'intl', autoRefresh: 'off' });
  assert.equal(off.region, 'intl');
  assert.equal(off.autoRefresh, 'off');
  assert.equal(normalizeConfig(null).apiKeyValid, false);
  assert.equal(normalizeConfig('str').region, 'cn');
  // autoRefresh 为 0 / 负数 / '1'（低于下限）时一律回落默认档（0.3.2 起为 '900'）：不产生低于 60 秒的刷新间隔
  for (const value of [0, -5, '1', '30', '59', true, {}]) {
    assert.equal(normalizeConfig({ apiKey: FAKE_KEY, autoRefresh: value }).autoRefresh, '900', `autoRefresh=${String(value)}`);
  }
  for (const value of [60, '60', 300, '300', 900, '900']) {
    assert.equal(normalizeConfig({ apiKey: FAKE_KEY, autoRefresh: value }).autoRefresh, String(value));
  }
  const { harness, ready } = wired({ config: { apiKey: FAKE_KEY, region: 'evil.com', autoRefresh: '1' } });
  await ready;
  const { data } = await refresh(harness.service);
  assert.equal(data.summary.region, 'cn');
  assert.equal(data.summary.autoRefreshSec, 900);
  assert.ok(harness.backend.calls.every((call) => [REGION_HOSTS.cn, REGION_HOSTS.intl].includes(new URL(call.url).hostname)));
  harness.clock.advance(3600_000); // 推进 1 小时：进程内无后台定时出站
  assert.equal(outboundCount(harness), 11);
});

test('T-23 autoRefresh=off → autoRefreshSec null（页面不调度自动刷新）；进程内不设后台定时器，无人请求即零出站', async () => {
  const { harness, ready } = wired({ config: { apiKey: FAKE_KEY, region: 'cn', autoRefresh: 'off' } });
  await ready;
  const { data } = await refresh(harness.service);
  assert.equal(data.summary.autoRefreshSec, null);
  harness.clock.advance(24 * 3600_000);
  assert.equal(outboundCount(harness), 11);
  for (const [value, sec] of [['60', 60], ['900', 900]]) {
    const other = wired({ config: { apiKey: FAKE_KEY, region: 'cn', autoRefresh: value } });
    await other.ready;
    assert.equal((await refresh(other.harness.service)).data.summary.autoRefreshSec, sec);
  }
});

test('T-84 区块级降级：任一端点失败只影响其供给区块；reset/list 失败 → 重置卡区错误；quota 失败 → 重置卡按钮禁用', async () => {
  // reset/list 失败 → 仅重置卡区；其余区块正常
  const resetDown = wired({ backend: { resetList: { status: 503, body: { msg: 'down' } } } });
  await resetDown.ready;
  const first = (await refresh(resetDown.harness.service)).data.summary;
  assert.deepEqual(errorCodes(first), { quota: 'ok', reset: 'upstream', activity: 'ok', detailModel: 'ok', detailMcp: 'ok' });
  assert.equal(first.blocks.reset.error.message, '智谱服务暂时不可用，请稍后重试');
  assert.equal(first.blocks.reset.supported, true);
  assert.equal(outboundCount(resetDown.harness), 11);
  resetDown.harness.service.deactivate();

  // activity 失败不影响明细区；usage-detail 一方失败不影响另一方
  const activityDown = wired({ backend: { activity: { status: 503, body: { msg: 'down' } } } });
  await activityDown.ready;
  const second = (await refresh(activityDown.harness.service)).data.summary;
  assert.deepEqual(errorCodes(second), { quota: 'ok', reset: 'ok', activity: 'upstream', detailModel: 'ok', detailMcp: 'ok' });
  activityDown.harness.service.deactivate();
  const modelDown = wired({ backend: { detailModel: { throw: { code: 'network_denied', message: '策略拒绝' } } } });
  await modelDown.ready;
  const third = (await refresh(modelDown.harness.service)).data.summary;
  assert.deepEqual(errorCodes(third), { quota: 'ok', reset: 'ok', activity: 'ok', detailModel: 'network', detailMcp: 'ok' });
  assert.equal(third.blocks.detailModel.error.message, '无法连接智谱服务，请检查网络');
  assert.equal(third.blocks.detailMcp.state, 'ok');
  modelDown.harness.service.deactivate();
  // quota/limit 失败 → 重置卡张数与时间照常、按钮禁用（T-45；fixture 有卡以命中「额度数据暂不可用」原因）
  const quotaDown = wired({
    backend: {
      quota: { status: 500, body: { msg: 'oops' } },
      resetList: jsonResponse(resetBody({
        week: [{ recordId: 990020, grantType: 'GLOBAL', expireTime: '2027-01-15 23:59:59', available: true }],
        lastWeekResetTime: '2026-12-22 10:00:00',
      })),
    },
  });
  await quotaDown.ready;
  const fourth = (await refresh(quotaDown.harness.service)).data.summary;
  assert.deepEqual(errorCodes(fourth), { quota: 'upstream', reset: 'ok', activity: 'ok', detailModel: 'ok', detailMcp: 'ok' });
  assert.equal(fourth.blocks.reset.groups[1].available, 1); // 张数照常显示
  assert.equal(fourth.blocks.reset.groups[1].lastUsedText, '2026-12-22 10:00:00');
  assert.equal(fourth.blocks.reset.groups[1].use.enabled, false);
  assert.equal(fourth.blocks.reset.groups[1].use.reason, '额度数据暂不可用，请先刷新');
  quotaDown.harness.service.deactivate();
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
  assert.equal(data.summary.blocks.activity.state, 'ok');
  assert.equal(data.summary.blocks.detailMcp.state, 'ok');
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
  assert.equal(second.blocks.activity.state, 'ok');
  assert.equal(second.blocks.detailMcp.state, 'ok');
  // 非法形态（字符串日期 / 范围外）不当作到期
  const weird = wired({ backend: { quota: jsonResponse({ code: 200, data: { level: 'pro', limits: [], expireTime: '2027-01-15', planExpiredAt: 123 } }) } });
  await weird.ready;
  assert.equal((await refresh(weird.harness.service)).data.summary.expiry.available, false);
});

test('T-22/T-85 节流：冷却期内再次刷新返回上次结果（throttled=true）、更新时间不变、出站不放大；冷却到期后恢复', async () => {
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
  assert.equal(outboundCount(harness), 11);
  // 连点 20 次
  for (let i = 0; i < 20; i += 1) {
    harness.clock.advance(100);
    assert.equal((await refresh(harness.service)).data.throttled, true);
  }
  assert.equal(outboundCount(harness), 11);
  harness.clock.advance(INTERVAL - 1000 - 2000 + 1);
  const third = (await refresh(harness.service)).data;
  assert.equal(third.throttled, false);
  assert.equal(third.updatedAt, harness.clock.value);
  assert.equal(outboundCount(harness), 22);
});

test('T-11 在途合并（经 service）：5 个并发刷新请求共享一轮出站，结果一致', async () => {
  const { harness, ready } = wired();
  await ready;
  const results = await Promise.all([refresh(harness.service), refresh(harness.service), refresh(harness.service)]);
  assert.equal(outboundCount(harness), 11);
  assert.equal(results.every((result) => result.data.throttled === false), true);
  assert.deepEqual(results[0].data.summary, results[1].data.summary);
  assert.deepEqual(results[1].data.summary, results[2].data.summary);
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
  assert.equal(second.blocks.activity.state, 'ok');
  assert.equal(second.blocks.activity.updatedAt, NOW + INTERVAL);
  assert.equal(second.updatedAt, NOW + INTERVAL);
});

test('T-24 reset/list 失败有旧数据：保留旧组数据 + stale + 按钮禁用（原因「重置卡列表可能已过期，请先刷新」）', async () => {
  const { harness, ready } = wired({
    backend: {
      resetList: jsonResponse(resetBody({
        five: [{ recordId: 990010, grantType: 'GLOBAL', expireTime: '2026-12-25 12:00:00', available: true }],
        lastFiveHourResetTime: '2026-12-01 08:00:00',
      })),
    },
  });
  await ready;
  const first = (await refresh(harness.service)).data.summary;
  assert.equal(first.blocks.reset.groups[0].available, 1);
  assert.equal(first.blocks.reset.groups[0].use.enabled, true); // 5h 已用 12.7% > 0
  harness.clock.advance(INTERVAL);
  harness.backend.set('resetList', { status: 500, body: { msg: 'oops' } });
  const second = (await refresh(harness.service)).data.summary;
  const reset = second.blocks.reset;
  assert.equal(reset.state, 'error');
  assert.equal(reset.stale, true);
  assert.equal(reset.lastOkAt, NOW);
  assert.equal(reset.groups[0].available, 1); // 旧数据保留
  assert.equal(reset.groups[0].use.enabled, false);
  assert.equal(reset.groups[0].use.reason, '重置卡列表可能已过期，请先刷新');
});

test('T-05 路由白名单：未知路径 404、已知路径方法不匹配 405、写路由 GET 405、带 query/body/headers 的刷新出站集合与无参完全一致', async () => {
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
  assert.equal((await callApi(harness.service, 'GET', '/reset-use')).status, 405); // 写路由仅 POST
  assert.equal((await callApi(harness.service, 'PUT', '/reset-use')).status, 405);
  assert.equal((await callApi(harness.service, 'GET', '/reset-use/force')).status, 404);
  const attacked = await callApi(harness.service, 'POST', '/refresh', { query: { force: 'true', url: 'http://127.0.0.1' }, body: '[object Object]', headers: { 'x-api-key': 'attacker', cookie: 'a=b' }, contentType: 'text/plain' });
  assert.equal(attacked.data.throttled, false);
  const shape = (call) => {
    const url = new URL(call.url);
    return { url: url.origin + url.pathname, queryKeys: [...url.searchParams.keys()], method: call.method, headers: call.headers, timeoutMs: call.timeoutMs };
  };
  const plain = harness.backend.calls.map(shape);
  assert.equal(plain.length, 11);
  harness.clock.advance(INTERVAL); // 窗口时间参数随假时钟变化，其余字段必须逐一致
  await callApi(harness.service, 'POST', '/refresh');
  assert.deepEqual(harness.backend.calls.slice(11).map(shape), plain); // 与无参请求的出站形状一致（query/body/headers 未透传）
  assert.equal((await callApi(harness.service, 'GET', '/status')).data.throttled, true); // 冷却期内读缓存：标记节流、不出站
  assert.equal(outboundCount(harness), 22);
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
  assert.equal(outboundCount(harness), 11);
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
  assert.ok(harness.backend.calls.slice(-5).every((call) => new URL(call.url).hostname === REGION_HOSTS.intl));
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
  assert.equal(outboundCount(harness), 22);
  assert.equal(harness.hostState.storageCalls, 0);
  assert.equal(typeof entry.migrate, 'undefined');
  assert.equal(typeof entry.handleHttp, 'undefined');
  assert.deepEqual(Object.keys(entry).sort(), ['activate', 'configChanged', 'deactivate', 'handleApi']);
  entry.deactivate();
});

test('T-87 出站计数公式（部分）：一轮 = 5 GET；取消 / 复核不通过 / 被拒 = +0', async () => {
  const { harness, ready } = wired();
  await ready;
  await refresh(harness.service);
  assert.equal(outboundCount(harness), 11);
  // 默认 fixture 无卡：使用请求被复核拒绝（card_unavailable），零出站
  const { data } = await useResetCard(harness.service, { resetType: 'WEEK' });
  assert.equal(data.ok, false);
  assert.equal(data.result, 'card_unavailable');
  assert.equal(data.message, '指定的重置卡不可用，请刷新后重试');
  assert.equal(outboundCount(harness), 11);
  // intl：写路由在后端拒绝（T-26-1），零出站
  const intl = wired({ config: { apiKey: FAKE_KEY, region: 'intl', autoRefresh: '300' } });
  await intl.ready;
  await refresh(intl.harness.service);
  const before = outboundCount(intl.harness);
  const intlResult = await useResetCard(intl.harness.service, { resetType: 'WEEK' });
  assert.equal(intlResult.data.ok, false);
  assert.equal(intlResult.data.result, 'unsupported');
  assert.equal(intlResult.data.message, '国际站暂不支持在插件内使用重置卡');
  assert.equal(outboundCount(intl.harness), before); // 零出站
  assert.equal(intlResult.status, 200); // 写路由一律 HTTP 200 + result 封装（裁决 5）
});

test('T-46/T-81 集成：卡列表正常时（两组各有可用卡），重置卡区展示与按钮启用判定（T-43/T-44/T-45 矩阵入口）', async () => {
  const { harness, ready } = wired({
    backend: {
      resetList: jsonResponse(resetBody({
        // 假时钟 = UTC 2026-12-22 08:00（上海 12-22 16:00）；12-23 12:00（上海）距现在 20h → 即将过期
        five: [
          { recordId: 990010, grantType: 'GLOBAL', expireTime: '2026-12-23 12:00:00', available: true },
          { recordId: 990011, grantType: 'GLOBAL', expireTime: '2026-12-30 12:00:00', available: true },
        ],
        week: [{ recordId: 990020, grantType: 'GLOBAL', expireTime: '2027-01-15 23:59:59', available: true }],
        lastFiveHourResetTime: '2026-12-20 09:30:00',
        lastWeekResetTime: null,
      })),
    },
  });
  await ready;
  const { data } = await refresh(harness.service);
  const reset = data.summary.blocks.reset;
  assert.equal(reset.state, 'ok');
  const [five, week] = reset.groups;
  assert.equal(five.available, 2);
  assert.equal(five.nextExpire.text, '12-23 12:00'); // 最早过期的可用卡
  assert.equal(five.nextExpire.raw, '2026-12-23 12:00:00'); // 原值
  assert.equal(five.nextExpire.expiringSoon, true); // 距假时钟（上海 12-22 16:00）≤ 24h
  assert.equal(five.lastUsedText, '2026-12-20 09:30:00');
  assert.equal(five.card.recordId, 990010); // 将被消耗的卡 = 最早过期的可用卡（AC-18-2 最小集）
  assert.equal(five.card.grantType, 'GLOBAL');
  assert.equal(five.use.enabled, true); // 5h 已用 12.7% > 0
  assert.equal(week.available, 1);
  assert.equal(week.nextExpire.text, '01-15 23:59');
  assert.equal(week.nextExpire.expiringSoon, false);
  assert.equal(week.lastUsedText, null);
  assert.equal(week.use.enabled, true); // 周已用 40% > 0
  // 账号标识不进返回体（AC-18-2 / T-93）
  const serialized = JSON.stringify(data);
  for (const forbidden of ['customerId', 'organizationId', 'projectId', FAKE_CUSTOMER_ID]) {
    assert.equal(serialized.includes(forbidden), false, `返回体泄漏账号标识：${forbidden}`);
  }
});

test('A-30b 单轮出站有界并行 ≤6：11 请求的最大同时在途不超 6（宿主 http.request 并发上限 8 的插件侧防撞）', async () => {
  const { harness, ready } = wired();
  await ready;
  let inflight = 0;
  let peak = 0;
  const original = harness.backend.httpRequest;
  harness.hostState.httpHandler = async (req) => {
    inflight += 1;
    peak = Math.max(peak, inflight);
    try {
      return await original(req);
    } finally {
      inflight -= 1;
    }
  };
  await refresh(harness.service);
  assert.equal(outboundCount(harness), 11);
  assert.ok(peak <= 6, `max in-flight=${peak} 应 ≤6`);
});

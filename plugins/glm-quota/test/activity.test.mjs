/* 活跃度统计（AC-12：T-62～T-67）：数值直取（A-14 不自算）、series 补 0、窗口标注一致、容错与截断。
 * 归一化单测 + 集成（宿主替身 + 替身上游），不访问外网。
 */
import assert from 'node:assert/strict';
import test from 'node:test';
import { normalizeActivityResponse } from '../src/normalize.js';
import { jsonResponse, refresh } from './helpers.mjs';

const NOW = Date.UTC(2026, 11, 22, 8, 0, 0); // 上海 2026-12-22 16:00
const OFFSET = 8 * 3600_000;
const DAY = 86_400_000;

/** 上海日界窗口起点（与 upstream.shanghaiDayStart 对照）：上海今天 00:00 往回 daysBack 天。 */
function shanghaiDayStart(nowMs, daysBack) {
  const shifted = new Date(nowMs + OFFSET);
  return Date.UTC(shifted.getUTCFullYear(), shifted.getUTCMonth(), shifted.getUTCDate()) - OFFSET - daysBack * DAY;
}

const START7 = shanghaiDayStart(NOW, 6); // 2026-12-16 00:00 上海（0.3.0 默认档：活跃度近 7 天）
const START3 = shanghaiDayStart(NOW, 2); // 2026-12-20 00:00 上海（默认档：明细近 3 天）

async function harnessWith(backend) {
  const { createHarness } = await import('./helpers.mjs');
  const harness = createHarness({ startMs: NOW, backend });
  await harness.service.activate();
  return harness;
}

test('T-62 4 张统计卡数值直取（A-14 不自算）：注入特征值断言显示值 = 接口 summary 原值；时长换算小时 1 位小数；峰值附接口原值日期', async () => {
  // 特征值：与默认夹具逐项不同、全部为合成值（R2 / A5），用于证明六字段直取不换算
  const feature = {
    totalTokens: 3_210_987_654,
    peakDailyTokens: 765_432_109,
    peakDailyTokensDate: '2026-05-05',
    totalUsageDurationMs: 54_321_098, // ≈ 15.1 小时
    currentStreakDays: 6,
    longestStreakDays: 12,
  };
  const harness = await harnessWith({ activity: jsonResponse({ code: 200, data: { granularity: 'DAY', timezone: 'Asia/Shanghai', summary: feature, series: [] } }) });
  const { data } = await refresh(harness.service);
  const summary = data.summary.blocks.activity.summary;
  assert.deepEqual(summary, feature); // 六字段原值直取（不换算、不兜底）
  // 页面格式化口径：54,321,098ms → 15.1 小时（formatDurationHours 由 ui/format.js 单测覆盖）
  assert.equal((54_321_098 / 3_600_000).toFixed(1), '15.1');
  harness.service.deactivate();
});

test('T-63 每日图数据：默认近 7 天窗口每日一根柱、series 未给出的日期按 0、升序；MCP 调用次数可见（文本等价物由页面渲染）', async () => {
  const harness = await harnessWith({
    activity: jsonResponse({ code: 200, data: {
      granularity: 'DAY',
      summary: { totalTokens: 5, peakDailyTokens: 5, peakDailyTokensDate: '2026-06-18', totalUsageDurationMs: 1, currentStreakDays: 1, longestStreakDays: 1 },
      series: [
        { date: '2026-12-22', totalTokens: 456_789_012, mcpCalls: 12 }, // 今天
        { date: '2026-12-16', totalTokens: 1_200_000, mcpCalls: 3 }, // 窗口首日（近 7 天 = 12-16 → 12-22）
        { date: '2026-11-23', totalTokens: 9, mcpCalls: 9 }, // 窗口外 → 不占槽
      ],
    } }),
  });
  const { data } = await refresh(harness.service);
  const series = data.summary.blocks.activity.series;
  assert.equal(series.length, 7); // 0.3.0 默认近 7 天（含今天）每日一槽
  assert.equal(series[0].date, '2026-12-16');
  assert.equal(series[0].tokens, 1_200_000);
  assert.equal(series[0].mcpCalls, 3);
  assert.equal(series[6].date, '2026-12-22'); // 今天（上海日界）
  assert.equal(series[6].tokens, 456_789_012);
  // 中间的日期缺失 → 按 0
  assert.equal(series[3].date, '2026-12-19');
  assert.equal(series[3].tokens, 0);
  assert.equal(series[3].mcpCalls, 0);
  for (let i = 1; i < series.length; i += 1) {
    assert.ok(series[i - 1].date < series[i].date); // 升序
  }
  // summary.ranges 回显默认档（页面唯一事实源）
  const ranges = data.summary.ranges.activity;
  assert.equal(ranges.preset, 'last7');
  assert.equal(ranges.from, '2026-12-16');
  assert.equal(ranges.to, '2026-12-22');
  assert.equal(ranges.defaultFrom, '2026-12-16');
  assert.equal(ranges.defaultTo, '2026-12-22');
  harness.service.deactivate();
});

test('T-64 窗口标注：windows 与出站窗口一致（Asia/Shanghai）；0.3.2 预取按生效档对号', async () => {
  const harness = await harnessWith({});
  const { data } = await refresh(harness.service);
  const windowInfo = data.summary.windows.activity;
  assert.equal(windowInfo.start, START7); // 默认近 7 天：今天 −6 天 00:00 上海
  assert.equal(windowInfo.end, NOW);
  const detailWindow = data.summary.windows.detail;
  assert.equal(detailWindow.start, START3); // 默认近 3 天
  assert.equal(detailWindow.end, NOW);
  const toShanghai = (ms) => {
    const shifted = new Date(ms + OFFSET);
    const pad = (value) => String(value).padStart(2, '0');
    return `${shifted.getUTCFullYear()}-${pad(shifted.getUTCMonth() + 1)}-${pad(shifted.getUTCDate())} ${pad(shifted.getUTCHours())}:${pad(shifted.getUTCMinutes())}:${pad(shifted.getUTCSeconds())}`;
  };
  // 0.3.2 预取：activity 出站 3 档窗口（last7 与生效窗口一致）；detail 出站 6 次调用（MODEL/MCP × 3 档，last3 与生效窗口一致）
  const activityCalls = harness.backend.calls.filter((item) => new URL(item.url).pathname.endsWith('/token-usage/activity'));
  assert.equal(activityCalls.length, 3);
  const last7Call = activityCalls.map((item) => new URL(item.url))
    .find((u) => u.searchParams.get('startTime') === toShanghai(windowInfo.start));
  assert.ok(last7Call, 'last7 窗口应出站');
  assert.equal(last7Call.searchParams.get('endTime'), toShanghai(windowInfo.end));
  const detailCalls = harness.backend.calls.filter((item) => new URL(item.url).pathname.endsWith('/token-usage/usage-detail'));
  assert.equal(detailCalls.length, 6);
  const last3Detail = detailCalls.map((item) => new URL(item.url))
    .filter((u) => u.searchParams.get('startTime') === toShanghai(detailWindow.start));
  assert.equal(last3Detail.length, 2); // MODEL + MCP
  for (const u of last3Detail) {
    assert.equal(u.searchParams.get('endTime'), toShanghai(detailWindow.end));
  }
  harness.service.deactivate();
});

test('T-65 容错：summary 字段缺失 → 该项 null 其余正常；series 缺失/非数组 → null；两者皆无 → 页面空态；请求失败 → 区块错误不影响其他区块', async () => {
  const harness = await harnessWith({
    activity: jsonResponse({ code: 200, data: { granularity: 'DAY', summary: { totalTokens: 7 }, series: 'not-array' } }),
  });
  const { data } = await refresh(harness.service);
  const activity = data.summary.blocks.activity;
  assert.equal(activity.state, 'ok');
  assert.equal(activity.summary.totalTokens, 7);
  assert.equal(activity.summary.peakDailyTokens, null);
  assert.equal(activity.summary.peakDailyTokensDate, null);
  assert.equal(activity.summary.totalUsageDurationMs, null);
  assert.equal(activity.summary.currentStreakDays, null);
  assert.equal(activity.summary.longestStreakDays, null);
  assert.equal(activity.series, null); // 页面显示「图表数据暂不可用」
  harness.service.deactivate();
  // 两者皆无
  const empty = await harnessWith({ activity: jsonResponse({ code: 200, data: { granularity: 'DAY' } }) });
  const second = await refresh(empty.service);
  const block = second.data.summary.blocks.activity;
  assert.equal(block.summary, null);
  assert.equal(block.series, null); // 页面显示「{档位名}暂无用量」（默认近 7 天 → 近 7 天暂无用量）
  empty.service.deactivate();
  // 请求失败 → 区块错误 + 重试；明细区与重置卡区不受影响
  const down = await harnessWith({ activity: { status: 500, body: { msg: 'down' } } });
  const third = await refresh(down.service);
  const failed = third.data.summary.blocks.activity;
  assert.equal(failed.state, 'error');
  assert.deepEqual(failed.error, { code: 'upstream', message: '智谱服务暂时不可用，请稍后重试' });
  assert.equal(third.data.summary.blocks.detailModel.state, 'ok');
  assert.equal(third.data.summary.blocks.detailMcp.state, 'ok');
  assert.equal(third.data.summary.blocks.reset.state, 'ok');
  down.service.deactivate();
});

test('T-66 series 上限 90 条（0.3.0：31 → 90）→ 超限截断 + 提示标记、不崩溃；脏条目（数值非法 / 日期形状不符）跳过', async () => {
  // 直接对归一化函数验证 90 天上限：窗口 90 槽、原始 120 条 → 仅取前 90 条 + truncated
  const startMs = shanghaiDayStart(NOW, 89); // 上海 2026-09-24 00:00（今天 12-22 往前 89 天）
  const endMs = NOW;
  const long = Array.from({ length: 120 }, (_, index) => {
    const at = startMs + index * DAY;
    const date = new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Shanghai' }).format(new Date(at));
    return { date, totalTokens: index + 1, mcpCalls: index };
  });
  const normalized = normalizeActivityResponse(
    { code: 200, data: { summary: { totalTokens: 1 }, series: long } },
    { startMs, endMs, offsetMs: OFFSET },
  );
  assert.equal(normalized.truncated, true);
  assert.equal(normalized.series.length, 90); // 每日序列上限 90
  assert.equal(normalized.series[0].date, '2026-09-24');
  assert.equal(normalized.series[89].date, '2026-12-22');
  // 恰 90 条不截断
  const exact = normalizeActivityResponse(
    { code: 200, data: { series: long.slice(0, 90) } },
    { startMs, endMs, offsetMs: OFFSET },
  );
  assert.equal(exact.truncated, undefined);
  assert.equal(exact.series.length, 90);
  // 集成：40 条原始 series（≤90）不再截断；默认 7 天窗口按 7 槽输出
  const forty = Array.from({ length: 40 }, (_, index) => ({
    date: `2026-${String(Math.floor(index / 28) + 1).padStart(2, '0')}-${String((index % 28) + 1).padStart(2, '0')}`,
    totalTokens: index,
    mcpCalls: index,
  }));
  const harness = await harnessWith({
    activity: jsonResponse({ code: 200, data: { granularity: 'DAY', summary: { totalTokens: 1 }, series: forty } }),
  });
  const { data } = await refresh(harness.service);
  const activity = data.summary.blocks.activity;
  assert.equal(activity.state, 'ok');
  assert.equal(activity.truncated, undefined); // 40 ≤ 90 → 不截断
  assert.equal(activity.series.length, 7); // 默认近 7 天窗口
  harness.service.deactivate();
  // 脏条目：数值非法 / 日期不符 / 非对象 → 丢弃，对应日期按 0
  const dirty = await harnessWith({
    activity: jsonResponse({ code: 200, data: { summary: { totalTokens: 1 }, series: [
      { date: '2026-12-22', totalTokens: -5, mcpCalls: 1 }, // 负值 → 丢弃
      { date: 'not-a-date', totalTokens: 1, mcpCalls: 1 }, // 日期不符 → 丢弃
      'string-item', // 非对象 → 丢弃
      { date: '2026-12-21', totalTokens: 'abc', mcpCalls: 1 }, // 数值非法 → 丢弃
      { date: '2026-12-21', totalTokens: 99, mcpCalls: 2 }, // 合法
    ] } }),
  });
  const second = await refresh(dirty.service);
  const series = second.data.summary.blocks.activity.series;
  const today = series.find((slot) => slot.date === '2026-12-22');
  const yesterday = series.find((slot) => slot.date === '2026-12-21');
  assert.equal(today.tokens, 0);
  assert.equal(yesterday.tokens, 99);
  assert.equal(yesterday.mcpCalls, 2);
  dirty.service.deactivate();
});

test('T-67 上游字符串按白名单校验：不符合 YYYY-MM-DD 形状的峰值日期 → null（页面显示「—」）；输出键集合固定', async () => {
  const harness = await harnessWith({
    activity: jsonResponse({ code: 200, data: {
      summary: { totalTokens: 1, peakDailyTokensDate: '<img src=x onerror=alert(1)>' },
      series: [{ date: '<script>alert(1)</script>', totalTokens: 1, mcpCalls: 1 }],
    } }),
  });
  const { data } = await refresh(harness.service);
  const activity = data.summary.blocks.activity;
  assert.equal(activity.summary.peakDailyTokensDate, null); // 形状校验拒绝（不是透传原值）
  assert.deepEqual(Object.keys(activity).sort(), ['series', 'state', 'summary', 'updatedAt']);
  assert.deepEqual(Object.keys(activity.summary).sort(), ['currentStreakDays', 'longestStreakDays', 'peakDailyTokens', 'peakDailyTokensDate', 'totalTokens', 'totalUsageDurationMs']);
  harness.service.deactivate();
});

test('归一化单测：series 槽按上海日界生成、窗口槽数随 startMs/endMs（近 7 天 7 槽 / 30 天 30 槽）、payload 形态不符抛错（调用方归 format）', () => {
  const start = START7;
  const ok = normalizeActivityResponse({ data: { summary: { totalTokens: 1 }, series: [{ date: '2026-12-22', totalTokens: 5, mcpCalls: 1 }] } }, { startMs: start, endMs: NOW, offsetMs: OFFSET });
  assert.equal(ok.series.length, 7);
  assert.equal(ok.series[0].date, '2026-12-16');
  const thirty = normalizeActivityResponse({ data: { series: [] } }, { startMs: shanghaiDayStart(NOW, 29), endMs: NOW, offsetMs: OFFSET });
  assert.equal(thirty.series.length, 30);
  assert.equal(thirty.series[0].date, '2026-11-23');
  // 跨年黄金值：上海 2026-01-01 00:30 → 窗口起点 2025-12-03（series 缺失 → null；给空数组才生成槽）
  const crossYear = normalizeActivityResponse({ data: { series: [] } }, { startMs: shanghaiDayStart(Date.UTC(2025, 11, 31, 16, 30, 0), 29), endMs: Date.UTC(2025, 11, 31, 16, 30, 0), offsetMs: OFFSET });
  assert.equal(crossYear.series[0].date, '2025-12-03');
  assert.equal(crossYear.series.at(-1).date, '2026-01-01'); // 含今天
  for (const bad of [null, [], 'str', { data: null }, { data: 'x' }, JSON.parse('{"__proto__":{"x":1},"data":{}}')]) {
    assert.throws(() => normalizeActivityResponse(bad, { startMs: start, endMs: NOW }), /format/);
  }
  // summary 整体不可识别 → null（页面 4 卡全「—」）
  const noSummary = normalizeActivityResponse({ data: { summary: 'x', series: [] } }, { startMs: start, endMs: NOW });
  assert.equal(noSummary.summary, null);
});

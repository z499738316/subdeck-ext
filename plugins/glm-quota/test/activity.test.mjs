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

const START30 = shanghaiDayStart(NOW, 29); // 2026-11-23 00:00 上海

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

test('T-63 每日图数据：窗口内每日一根柱、series 未给出的日期按 0、升序；MCP 调用次数可见（文本等价物由页面渲染）', async () => {
  const harness = await harnessWith({
    activity: jsonResponse({ code: 200, data: {
      granularity: 'DAY',
      summary: { totalTokens: 5, peakDailyTokens: 5, peakDailyTokensDate: '2026-06-18', totalUsageDurationMs: 1, currentStreakDays: 1, longestStreakDays: 1 },
      series: [
        { date: '2026-12-22', totalTokens: 456_789_012, mcpCalls: 12 }, // 今天
        { date: '2026-11-23', totalTokens: 1_200_000, mcpCalls: 3 }, // 窗口首日
      ],
    } }),
  });
  const { data } = await refresh(harness.service);
  const series = data.summary.blocks.activity.series;
  assert.equal(series.length, 30); // 近 30 天（含今天）每日一槽
  assert.equal(series[0].date, '2026-11-23');
  assert.equal(series[0].tokens, 1_200_000);
  assert.equal(series[0].mcpCalls, 3);
  assert.equal(series[29].date, '2026-12-22'); // 今天（上海日界）
  assert.equal(series[29].tokens, 456_789_012);
  // 中间的日期缺失 → 按 0
  assert.equal(series[15].date, '2026-12-08');
  assert.equal(series[15].tokens, 0);
  assert.equal(series[15].mcpCalls, 0);
  for (let i = 1; i < series.length; i += 1) {
    assert.ok(series[i - 1].date < series[i].date); // 升序
  }
  harness.service.deactivate();
});

test('T-64 窗口标注：windows.activity 与发给上游的 startTime / endTime 为同一窗口（Asia/Shanghai 换算一致）', async () => {
  const harness = await harnessWith({});
  const { data } = await refresh(harness.service);
  const windowInfo = data.summary.windows.activity;
  assert.equal(windowInfo.start, START30);
  assert.equal(windowInfo.end, NOW);
  const call = harness.backend.calls.find((item) => new URL(item.url).pathname.endsWith('/token-usage/activity'));
  const url = new URL(call.url);
  const toShanghai = (ms) => {
    const shifted = new Date(ms + OFFSET);
    const pad = (value) => String(value).padStart(2, '0');
    return `${shifted.getUTCFullYear()}-${pad(shifted.getUTCMonth() + 1)}-${pad(shifted.getUTCDate())} ${pad(shifted.getUTCHours())}:${pad(shifted.getUTCMinutes())}:${pad(shifted.getUTCSeconds())}`;
  };
  assert.equal(url.searchParams.get('startTime'), toShanghai(windowInfo.start));
  assert.equal(url.searchParams.get('endTime'), toShanghai(windowInfo.end));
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
  assert.equal(block.series, null); // 页面显示「近 30 天暂无用量」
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

test('T-66 series 超上限（>31 条）→ 截断 + 提示标记、不崩溃；脏条目（数值非法 / 日期形状不符）跳过', async () => {
  const long = Array.from({ length: 40 }, (_, index) => ({
    date: `2026-${String(Math.floor(index / 28) + 1).padStart(2, '0')}-${String((index % 28) + 1).padStart(2, '0')}`,
    totalTokens: index,
    mcpCalls: index,
  }));
  const harness = await harnessWith({
    activity: jsonResponse({ code: 200, data: { granularity: 'DAY', summary: { totalTokens: 1 }, series: long } }),
  });
  const { data } = await refresh(harness.service);
  const activity = data.summary.blocks.activity;
  assert.equal(activity.state, 'ok');
  assert.equal(activity.truncated, true); // 页面提示「数据较多，仅显示前 N 项」
  assert.ok(activity.series.length <= 30); // 窗口 30 槽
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

test('归一化单测：series 槽按上海日界生成、窗口恰 30 槽、payload 形态不符抛错（调用方归 format）', () => {
  const start = START30;
  const ok = normalizeActivityResponse({ data: { summary: { totalTokens: 1 }, series: [{ date: '2026-12-22', totalTokens: 5, mcpCalls: 1 }] } }, { startMs: start, endMs: NOW, offsetMs: OFFSET });
  assert.equal(ok.series.length, 30);
  assert.equal(ok.series[0].date, '2026-11-23');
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

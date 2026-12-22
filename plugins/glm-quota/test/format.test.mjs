/* 页面展示纯函数单测（ui/format.js，零 DOM 依赖）：T-07 / T-08 / T-09（倒计时与归零判定）/ T-18 / T-25 / T-27 文案
 * + 0.2.0 新增（T-62/T-68）：formatCompact / formatTrend / formatDurationHours / formatStreak / formatShare / chartGeometry。
 */
import assert from 'node:assert/strict';
import test from 'node:test';
import {
  chartGeometry,
  chartLabelAnchor,
  collectFutureResets,
  formatAmount,
  formatAutoRefresh,
  formatCompact,
  formatCount,
  formatCountdown,
  formatDurationHours,
  formatExpiryLine,
  formatLocalTime,
  formatPeakLabel,
  formatPercent,
  formatResetLine,
  formatShare,
  formatStreak,
  formatTrend,
  formatUpdatedAt,
  formatWindow,
  quotaStateOf,
  shouldTriggerZeroRefresh,
} from '../ui/format.js';

// 固定在本地时间 2026-12-22 14:30:00（用本地字段构造，测试与运行时区无关）。
const NOW = new Date(2026, 11, 22, 14, 30, 0).getTime();
const MIN = 60_000;
const HOUR = 3_600_000;
const DAY = 86_400_000;

const at = (year, month, day, hour = 0, minute = 0) => new Date(year, month - 1, day, hour, minute, 0).getTime();

test('T-07 formatPercent：保留 1 位小数、夹到 0–100、无 -0；非法 → 「—」', () => {
  assert.equal(formatPercent(87.3), '87.3');
  assert.equal(formatPercent(0), '0.0');
  assert.equal(formatPercent(100), '100.0');
  assert.equal(formatPercent(12.34), '12.3');
  assert.equal(formatPercent(12.25), '12.3'); // toFixed 对 12.25 → '12.3'
  assert.equal(formatPercent(-0), '0.0');
  assert.equal(formatPercent(-0.04), '0.0');
  for (const bad of [null, undefined, NaN, Infinity, -Infinity, '12']) assert.equal(formatPercent(bad), '—');
});

test('千分位：完整逗号、不用缩写；null → 「—」', () => {
  assert.equal(formatCount(45230190), '45,230,190');
  assert.equal(formatCount(1286), '1,286');
  assert.equal(formatCount(999), '999');
  assert.equal(formatCount(0), '0');
  assert.equal(formatCount(1000000000000), '1,000,000,000,000');
  assert.equal(formatCount(1234.9), '1,234');
  assert.equal(formatCount(null), '—');
  assert.equal(formatCount(NaN), '—');
});

test('formatAmount：有量有总量 → 「120 / 1,000」；只有量 → 量；无量 → null（不出现占位）', () => {
  assert.equal(formatAmount(120, 1000, ''), '120 / 1,000');
  assert.equal(formatAmount(120, 1000, '万tokens'), '120 / 1,000 万tokens');
  assert.equal(formatAmount(120, null, '万tokens'), '120 万tokens');
  assert.equal(formatAmount(120, null, null), '120');
  assert.equal(formatAmount(null, 1000, 'x'), null);
  assert.equal(formatAmount(NaN, 1, 'x'), null);
});

test('T-08 quotaStateOf：正常 / 警告 / 危险 / 已耗尽，均带文字（不只靠颜色）；非法无徽标', () => {
  assert.deepEqual(quotaStateOf(100), { key: 'ok', label: '正常', tone: 'success' });
  assert.deepEqual(quotaStateOf(20), { key: 'ok', label: '正常', tone: 'success' });
  assert.deepEqual(quotaStateOf(19.99), { key: 'ok', label: '正常', tone: 'success' }); // round1 → 20.0
  assert.deepEqual(quotaStateOf(19.9), { key: 'warn', label: '警告', tone: 'warn' });
  assert.deepEqual(quotaStateOf(10), { key: 'warn', label: '警告', tone: 'warn' });
  assert.deepEqual(quotaStateOf(9.9), { key: 'danger', label: '危险', tone: 'danger' });
  assert.deepEqual(quotaStateOf(0.1), { key: 'danger', label: '危险', tone: 'danger' });
  assert.deepEqual(quotaStateOf(0), { key: 'exhausted', label: '已耗尽', tone: 'danger' });
  assert.deepEqual(quotaStateOf(null), { key: null, label: null, tone: null });
  assert.deepEqual(quotaStateOf(NaN), { key: null, label: null, tone: null });
});

test('T-09 formatCountdown（02 §3.5）：已到 / N 分钟后 / N 小时 N 分钟后 / N 天 N 小时后', () => {
  assert.equal(formatCountdown(NOW - 1, NOW), '已到重置时间');
  assert.equal(formatCountdown(NOW, NOW), '已到重置时间');
  assert.equal(formatCountdown(NOW + 43 * MIN, NOW), '43 分钟后');
  assert.equal(formatCountdown(NOW + 30_000, NOW), '1 分钟后'); // 不足 1 分钟向上取整为 1
  assert.equal(formatCountdown(NOW + 59 * MIN + 59_000, NOW), '60 分钟后'); // 不足 1 小时按分钟向上取整
  assert.equal(formatCountdown(NOW + HOUR, NOW), '1 小时 0 分钟后');
  assert.equal(formatCountdown(NOW + 2 * HOUR + 13 * MIN, NOW), '2 小时 13 分钟后');
  assert.equal(formatCountdown(NOW + 23 * HOUR + 59 * MIN, NOW), '23 小时 59 分钟后');
  assert.equal(formatCountdown(NOW + 2 * DAY + 3 * HOUR, NOW), '2 天 3 小时后');
  assert.equal(formatCountdown(NOW + 7 * DAY, NOW), '7 天 0 小时后');
  assert.equal(formatCountdown(null, NOW), null);
  assert.equal(formatCountdown(NaN, NOW), null);
});

test('T-09 formatLocalTime：今天 HH:MM；跨日 MM-DD HH:MM；跨年 YYYY-MM-DD HH:MM', () => {
  assert.equal(formatLocalTime(at(2026, 12, 22, 16, 45), NOW), '16:45');
  assert.equal(formatLocalTime(at(2026, 12, 24, 16, 45), NOW), '12-24 16:45');
  assert.equal(formatLocalTime(at(2027, 1, 1, 0, 5), NOW), '2027-01-01 00:05');
  assert.equal(formatLocalTime(at(2026, 12, 22, 0, 0), NOW), '00:00'); // 今天更早的时刻也只显示 HH:MM
  assert.equal(formatLocalTime(NaN, NOW), null);
});

test('T-09 formatResetLine：「下次重置 2 小时 13 分钟后 · 16:45」；已到 → 「下次重置 已到重置时间」', () => {
  assert.equal(formatResetLine(at(2026, 12, 22, 16, 43), NOW), '下次重置 2 小时 13 分钟后 · 16:43');
  assert.equal(formatResetLine(at(2026, 12, 24, 16, 45), NOW), '下次重置 2 天 2 小时后 · 12-24 16:45');
  assert.equal(formatResetLine(NOW - 5 * MIN, NOW), '下次重置 已到重置时间');
  assert.equal(formatResetLine(null, NOW), null); // 无重置时间不占位
});

test('T-14 formatWindow：「MM-DD HH:mm – MM-DD HH:mm」本地时区（活跃度 / 明细双窗口共用）', () => {
  assert.equal(formatWindow(NOW - DAY, NOW), '12-21 14:30 – 12-22 14:30');
  assert.equal(formatWindow(NOW, NOW), '12-22 14:30 – 12-22 14:30');
  assert.equal(formatWindow(NOW - 29 * DAY, NOW), '11-23 14:30 – 12-22 14:30'); // 近 30 天窗口
  assert.equal(formatWindow(null, NOW), null);
});

test('T-62/T-68 formatCompact：null → 「—」；<10,000 千分位；45.2K / 848.0M / 2.41B（与 web 端同量级可对照）', () => {
  assert.equal(formatCompact(null), '—');
  assert.equal(formatCompact(NaN), '—');
  assert.equal(formatCompact(0), '0');
  assert.equal(formatCompact(45230190), '45.2M'); // ≥ 10,000 走紧凑写法（完整值在提示行 / 数据表）
  assert.equal(formatCompact(9999), '9,999'); // < 10,000 千分位整数
  assert.equal(formatCompact(10_000), '10.0K');
  assert.equal(formatCompact(45_200_000), '45.2M');
  assert.equal(formatCompact(848_000_000), '848.0M');
  assert.equal(formatCompact(2_410_000_000), '2.41B');
  assert.equal(formatCompact(-5), '—');
});

test('T-68 formatTrend：较上一周期 ↑12.3% / ↓4.5% / 持平（箭头与文字，不只靠颜色）；不可识别 → null', () => {
  assert.equal(formatTrend({ direction: 'up', percent: 12.3 }), '较上一周期 ↑12.3%');
  assert.equal(formatTrend({ direction: 'down', percent: 4.5 }), '较上一周期 ↓4.5%');
  assert.equal(formatTrend({ direction: 'flat', percent: 0 }), '较上一周期持平');
  assert.equal(formatTrend({ direction: 'flat', percent: null }), '较上一周期持平');
  assert.equal(formatTrend(null), null);
  assert.equal(formatTrend({ direction: 'sideways', percent: 1 }), null);
  assert.equal(formatTrend({ direction: 'up', percent: NaN }), null);
});

test('R1 显示层不二次换算：formatShare / formatTrend 只格式化后端已归一的 0–100 数值（真实 0–1 → 后端 ×100 → 页面 %）', () => {
  // 真实口径 '0.9768' / '0.8570' / '0.7747' / '-0.1062' / '0.0086' / '-0.0011' 经后端归一后的页面显示
  assert.equal(formatShare(97.7), '97.7%');
  assert.equal(formatShare(85.7), '85.7%');
  assert.equal(formatShare(0.9), '0.9%');
  assert.equal(formatShare(100), '100.0%');
  assert.equal(formatShare(0), '0.0%');
  assert.equal(formatTrend({ direction: 'up', percent: 77.5 }), '较上一周期 ↑77.5%');
  assert.equal(formatTrend({ direction: 'down', percent: 10.6 }), '较上一周期 ↓10.6%');
  assert.equal(formatTrend({ direction: 'up', percent: 0.9 }), '较上一周期 ↑0.9%');
  assert.equal(formatTrend({ direction: 'down', percent: 0.1 }), '较上一周期 ↓0.1%');
  // 显示层对 0–1 原值不做 ×100（换算只在后端 src/normalize.js 一处）：原值直入显示层会得到 1.0% / ↑0.8%，由后端归一保证不发生
  assert.equal(formatShare(0.9768), '1.0%');
  assert.equal(formatTrend({ direction: 'up', percent: 0.7747 }), '较上一周期 ↑0.8%');
});

test('T1b chartLabelAnchor：首槽 start 贴左缘、末两槽 end 贴右缘、其余 middle 居中（首末标签不被 SVG 边缘裁切）；非法输入 → middle', () => {
  // 30 槽（每日图）
  assert.deepEqual(chartLabelAnchor(0, 30), { anchor: 'start', x: 0 });
  assert.deepEqual(chartLabelAnchor(1, 30), { anchor: 'middle', x: null });
  assert.deepEqual(chartLabelAnchor(25, 30), { anchor: 'middle', x: null }); // 每 5 根的最后一个被标注槽（居中仍完整）
  assert.deepEqual(chartLabelAnchor(28, 30), { anchor: 'end', x: 100 });
  assert.deepEqual(chartLabelAnchor(29, 30), { anchor: 'end', x: 100 }); // 末槽（峰值日常在此）
  // 49 桶（真实只读验证观测到的分桶数）：末桶恰是最后一个被标注的桶
  assert.deepEqual(chartLabelAnchor(0, 49), { anchor: 'start', x: 0 });
  assert.deepEqual(chartLabelAnchor(36, 49), { anchor: 'middle', x: null });
  assert.deepEqual(chartLabelAnchor(48, 49), { anchor: 'end', x: 100 });
  // 4 桶 / 2 槽 / 1 槽的退化情形：首槽优先 start，其余 end
  assert.deepEqual(chartLabelAnchor(0, 4), { anchor: 'start', x: 0 });
  assert.deepEqual(chartLabelAnchor(1, 4), { anchor: 'middle', x: null });
  assert.deepEqual(chartLabelAnchor(2, 4), { anchor: 'end', x: 100 });
  assert.deepEqual(chartLabelAnchor(1, 2), { anchor: 'end', x: 100 });
  assert.deepEqual(chartLabelAnchor(0, 1), { anchor: 'start', x: 0 });
  for (const bad of [[-1, 30], [30, 30], [0, 0], [1.5, 30], ['3', 30], [3, null], [NaN, 30]]) {
    assert.deepEqual(chartLabelAnchor(...bad), { anchor: 'middle', x: null }, `输入 ${JSON.stringify(bad)}`);
  }
});

test('T-62 formatDurationHours / formatStreak / formatShare：直取换算、缺失 → null（页面显示「—」）', () => {
  assert.equal(formatDurationHours(98_765_432), '27.4 小时');
  assert.equal(formatDurationHours(0), '0.0 小时');
  assert.equal(formatDurationHours(null), null);
  assert.equal(formatDurationHours(-1), null);
  assert.equal(formatStreak(3, 7), '当前 3 天 / 最长 7 天');
  assert.equal(formatStreak(null, 7), '当前 — 天 / 最长 7 天');
  assert.equal(formatStreak(null, null), null);
  assert.equal(formatShare(87.4), '87.4%');
  assert.equal(formatShare(0), '0.0%');
  assert.equal(formatShare(null), null);
  assert.equal(formatShare(100.5), null);
});

test('T-62 chartGeometry / formatPeakLabel：槽宽下限几何与「最高 {compact}」', () => {
  assert.deepEqual(chartGeometry(30, 8), { minWidth: 240 });
  assert.deepEqual(chartGeometry(72, 12), { minWidth: 864 });
  assert.deepEqual(chartGeometry(3, 24), { minWidth: 72 });
  assert.equal(chartGeometry(0, 8), null);
  assert.equal(chartGeometry(NaN, 8), null);
  assert.equal(formatPeakLabel(848_000_000), '最高 848.0M');
  assert.equal(formatPeakLabel(0), null);
  assert.equal(formatPeakLabel(null), null);
});

test('T-18 formatExpiryLine：剩 N 天 / 今天到期 / 已到期；无到期 → null（页面用固定文案）', () => {
  assert.equal(formatExpiryLine({ available: true, date: at(2027, 1, 15), expired: false }, NOW).text, '订阅到期：2027-01-15（剩 24 天）');
  assert.equal(formatExpiryLine({ available: true, date: at(2027, 1, 15), expired: false }, at(2027, 1, 15, 0, 0)).text, '订阅到期：2027-01-15（今天到期）');
  assert.equal(formatExpiryLine({ available: true, date: at(2026, 12, 22, 23, 59), expired: false }, NOW).text, '订阅到期：2026-12-22（今天到期）'); // 当天稍后
  assert.equal(formatExpiryLine({ available: true, date: at(2026, 12, 1), expired: true }, NOW).text, '订阅到期：2026-12-01 · 已到期');
  assert.equal(formatExpiryLine({ available: true, date: at(2026, 12, 1), expired: false }, NOW).text, '订阅到期：2026-12-01 · 已到期'); // expired 标志缺失也按时间判
  assert.equal(formatExpiryLine({ available: false, message: 'x' }, NOW), null);
  assert.equal(formatExpiryLine(null, NOW), null);
  assert.equal(formatExpiryLine({ available: true, date: NaN }, NOW), null);
});

test('页头文案：更新于 HH:MM；每 1 / 5 / 15 分钟刷新 / 不自动刷新', () => {
  assert.equal(formatUpdatedAt(NOW, NOW), '更新于 14:30');
  assert.equal(formatUpdatedAt(0, NOW), null);
  assert.equal(formatUpdatedAt(null, NOW), null);
  assert.equal(formatAutoRefresh(60), '每 1 分钟刷新');
  assert.equal(formatAutoRefresh(300), '每 5 分钟刷新');
  assert.equal(formatAutoRefresh(900), '每 15 分钟刷新');
  assert.equal(formatAutoRefresh(null), '不自动刷新');
  assert.equal(formatAutoRefresh(0), '不自动刷新');
});

test('T-09 归零刷新判定（T-11-4 防循环）：仅「曾为未来」且首次归零触发一次；一开始就已过去不触发', () => {
  // 接口返回的重置时间已过去：只显示「已到重置时间」，不触发刷新
  assert.equal(shouldTriggerZeroRefresh(NOW - HOUR, NOW, false, false), false);
  // 曾为未来、现在已到、未触发过 → 触发一次
  assert.equal(shouldTriggerZeroRefresh(NOW - 1000, NOW, true, false), true);
  assert.equal(shouldTriggerZeroRefresh(NOW, NOW, true, false), true);
  // 已触发过（同一时间戳）→ 不再触发
  assert.equal(shouldTriggerZeroRefresh(NOW - 1000, NOW, true, true), false);
  // 仍在未来 → 不触发
  assert.equal(shouldTriggerZeroRefresh(NOW + MIN, NOW, true, false), false);
  assert.equal(shouldTriggerZeroRefresh(null, NOW, true, false), false);
  assert.equal(shouldTriggerZeroRefresh(NOW, NaN, true, false), false);
});

test('T-09 collectFutureResets：只登记此刻仍在未来的重置时间戳；归零循环最多一轮', () => {
  const limits = [
    { id: '5h', nextResetAt: NOW + HOUR },
    { id: 'week', nextResetAt: NOW + 3 * DAY },
    { id: 'mcp', nextResetAt: null },
    { id: 'x', nextResetAt: NOW - HOUR }, // 已过去
  ];
  const future = collectFutureResets(limits, NOW);
  assert.deepEqual([...future], [NOW + HOUR, NOW + 3 * DAY]);
  assert.equal(collectFutureResets(null, NOW).size, 0);
  assert.equal(collectFutureResets([], NOW).size, 0);

  // 模拟：拿到数据（未来）→ 时钟推过重置点 → 触发一次 → 刷新后接口仍返回同一过去时间戳 → 不再触发
  let fired = new Set();
  let wasFuture = collectFutureResets(limits, NOW);
  const later = NOW + 2 * HOUR;
  assert.equal(shouldTriggerZeroRefresh(NOW + HOUR, later, wasFuture.has(NOW + HOUR), fired.has(NOW + HOUR)), true);
  fired.add(NOW + HOUR);
  wasFuture = collectFutureResets(limits, later); // 刷新后：该时间戳已过去，不再登记
  assert.equal(wasFuture.has(NOW + HOUR), false);
  assert.equal(shouldTriggerZeroRefresh(NOW + HOUR, later, wasFuture.has(NOW + HOUR), fired.has(NOW + HOUR)), false);
});

test('T-13 页面数值不出现 NaN / undefined / null 字样', () => {
  const outputs = [
    formatPercent(NaN), formatCount(undefined), formatAmount(null, null, null),
    formatCountdown(NaN, NOW), formatResetLine(undefined, NOW), formatWindow(NaN, NaN),
    formatUpdatedAt(null), formatAutoRefresh(NaN),
  ].filter((value) => value !== null);
  assert.doesNotMatch(outputs.join(' '), /NaN|undefined|null|Infinity/);
});

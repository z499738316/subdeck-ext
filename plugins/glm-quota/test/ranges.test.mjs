/* 统计维度纯函数（0.3.0 / AC-26～AC-28 / A-25 / A-28）：档位枚举、Asia/Shanghai 日界窗口、
 * 自选日期后端钳制与 summary.ranges 回显、页面预校验 validateRangeInput。零网络、零 DOM、不读进程本地时区。
 */
import assert from 'node:assert/strict';
import test from 'node:test';
import {
  DATE_PARAM_PATTERN,
  MAX_ACTIVITY_DAYS,
  MAX_RANGE_DAYS,
  RANGE_DEFAULTS,
  RANGE_PRESETS,
  RANGE_PRESET_DAYS,
} from '../src/constants.js';
import {
  addDays,
  applyRangeInput,
  dateOfDayIndex,
  dayEndMs,
  dayIndexOf,
  dayStartMs,
  defaultWindowDates,
  rangeBounds,
  rangeSummaryOf,
  resolveRangeInput,
  shanghaiDateOf,
  windowOfRange,
} from '../src/ranges.js';
import { validateRangeInput } from '../ui/format.js';

const NOW = Date.UTC(2026, 11, 22, 8, 0, 0); // 上海 2026-12-22 16:00
const OFFSET = 8 * 3600_000;
const DAY = 86_400_000;
/** 上海日历日 00:00:00 的 UTC 毫秒（测试期望值独立计算）。 */
const shanghaiStart = (y, m, d) => Date.UTC(y, m - 1, d) - OFFSET;

test('R1 窗口函数黄金值（Asia/Shanghai +08:00）：当日 / 近 N 天 / 自选，终点恒不晚于当前时刻', () => {
  const day = windowOfRange('activity', { preset: 'day' }, NOW);
  assert.deepEqual(day, {
    preset: 'day', from: '2026-12-22', to: '2026-12-22',
    startMs: shanghaiStart(2026, 12, 22), endMs: NOW,
  });
  const last7 = windowOfRange('activity', { preset: 'last7' }, NOW);
  assert.equal(last7.preset, 'last7');
  assert.equal(last7.from, '2026-12-16');
  assert.equal(last7.to, '2026-12-22');
  assert.equal(last7.startMs, shanghaiStart(2026, 12, 16));
  assert.equal(last7.endMs, NOW);
  const last30 = windowOfRange('activity', { preset: 'last30' }, NOW);
  assert.equal(last30.from, '2026-11-23');
  assert.equal(last30.startMs, shanghaiStart(2026, 11, 23));
  const last3 = windowOfRange('detail', { preset: 'last3' }, NOW);
  assert.equal(last3.from, '2026-12-20');
  assert.equal(last3.startMs, shanghaiStart(2026, 12, 20));
  // 自选：起日 00:00:00 → min(止日 23:59:59, now)
  const pastCustom = windowOfRange('detail', { preset: 'custom', from: '2026-12-01', to: '2026-12-10' }, NOW);
  assert.deepEqual(pastCustom, {
    preset: 'custom', from: '2026-12-01', to: '2026-12-10',
    startMs: shanghaiStart(2026, 12, 1), endMs: shanghaiStart(2026, 12, 11) - 1000,
  });
  assert.equal(pastCustom.endMs, Date.UTC(2026, 11, 10, 15, 59, 59)); // 上海 12-10 23:59:59
  // 自选止日为今天 → 终点取当前时刻（不构造未来终点）
  const todayCustom = windowOfRange('activity', { preset: 'custom', from: '2026-12-20', to: '2026-12-22' }, NOW);
  assert.equal(todayCustom.endMs, NOW);
  // 单日自选
  const single = windowOfRange('activity', { preset: 'custom', from: '2026-12-01', to: '2026-12-01' }, NOW);
  assert.equal(single.startMs, shanghaiStart(2026, 12, 1));
  assert.equal(single.endMs, shanghaiStart(2026, 12, 2) - 1000);
  // 上海日界：UTC 2026-12-21T16:00:00Z 恰为上海 12-22 00:00:00 → 今天已是 12-22
  const boundary = Date.UTC(2026, 11, 21, 16, 0, 0);
  const boundaryDay = windowOfRange('activity', { preset: 'day' }, boundary);
  assert.equal(boundaryDay.from, '2026-12-22');
  assert.equal(boundaryDay.startMs, boundary);
  assert.equal(boundaryDay.endMs, boundary);
  // 上海 12-21 23:59:59 仍算 12-21
  const beforeBoundary = boundary - 1000;
  assert.equal(shanghaiDateOf(beforeBoundary), '2026-12-21');
  assert.equal(windowOfRange('activity', { preset: 'day' }, beforeBoundary).from, '2026-12-21');
  // 非法 / 缺省状态 → 该区块默认档
  assert.equal(windowOfRange('activity', null, NOW).preset, 'last7');
  assert.equal(windowOfRange('detail', { preset: 'bogus' }, NOW).preset, 'last3');
  // 非 custom 的 from/to 被忽略
  assert.equal(windowOfRange('activity', { preset: 'last30', from: '2020-01-01', to: '2020-01-02' }, NOW).from, '2026-11-23');
});

test('R1 日期工具函数：真实日历日往返校验 / 加减日 / 允许范围 / 默认窗口日期', () => {
  assert.equal(dayIndexOf('2026-12-22'), Date.UTC(2026, 11, 22));
  for (const bad of ['2026-02-30', '2026-13-01', '2026-00-10', '2026-1-1', '', '2026-12-22 ', 20261222, null, undefined]) {
    assert.equal(dayIndexOf(bad), null, `应拒绝 ${JSON.stringify(bad)}`);
  }
  assert.equal(dateOfDayIndex(Date.UTC(2026, 11, 22)), '2026-12-22');
  assert.equal(dateOfDayIndex(NaN), null);
  assert.equal(addDays('2026-12-31', 1), '2027-01-01');
  assert.equal(addDays('2026-03-01', -1), '2026-02-28');
  assert.equal(addDays('bad', 1), null);
  assert.deepEqual(rangeBounds(NOW), { minDate: '2026-09-24', maxDate: '2026-12-22' });
  assert.deepEqual(defaultWindowDates('activity', NOW), { from: '2026-12-16', to: '2026-12-22' });
  assert.deepEqual(defaultWindowDates('detail', NOW), { from: '2026-12-20', to: '2026-12-22' });
  assert.equal(dayStartMs('2026-12-22'), shanghaiStart(2026, 12, 22));
  assert.equal(dayEndMs('2026-12-22'), shanghaiStart(2026, 12, 23) - 1000);
  assert.equal(dayStartMs('2026-02-30'), null);
  assert.equal(dayEndMs('nope'), null);
});

test('R2 resolveRangeInput 后端钳制（A-28）：合法档白名单 + 自选四类非法回退默认并标记 fallback', () => {
  // 合法
  assert.deepEqual(resolveRangeInput('activity', { preset: 'day' }, NOW), { range: { preset: 'day' }, fallback: false });
  assert.deepEqual(resolveRangeInput('activity', { preset: 'last30' }, NOW), { range: { preset: 'last30' }, fallback: false });
  assert.deepEqual(resolveRangeInput('detail', { preset: 'last7' }, NOW), { range: { preset: 'last7' }, fallback: false });
  assert.deepEqual(resolveRangeInput('detail', { preset: 'last3' }, NOW), { range: { preset: 'last3' }, fallback: false });
  // 自选边界：单日合法、恰 90 天合法
  assert.deepEqual(
    resolveRangeInput('activity', { preset: 'custom', from: '2026-12-22', to: '2026-12-22' }, NOW),
    { range: { preset: 'custom', from: '2026-12-22', to: '2026-12-22' }, fallback: false },
  );
  assert.deepEqual(
    resolveRangeInput('activity', { preset: 'custom', from: '2026-09-24', to: '2026-12-22' }, NOW),
    { range: { preset: 'custom', from: '2026-09-24', to: '2026-12-22' }, fallback: false },
  );
  assert.equal(dayIndexOf('2026-09-24') !== null, true);
  assert.equal((dayIndexOf('2026-12-22') - dayIndexOf('2026-09-24')) / DAY + 1, 90);
  // 非法 → 回退该区块默认档 + fallback:true
  const invalidActivity = [
    ['91 天（起 = 今天 − 90）', { preset: 'custom', from: '2026-09-23', to: '2026-12-22' }],
    ['未来日期（止 = 明天）', { preset: 'custom', from: '2026-12-20', to: '2026-12-23' }],
    ['起 > 止', { preset: 'custom', from: '2026-12-21', to: '2026-12-20' }],
    ['不存在的日历日 2026-02-30', { preset: 'custom', from: '2026-02-30', to: '2026-12-22' }],
    ['非法格式 2026-2-3', { preset: 'custom', from: '2026-2-3', to: '2026-12-22' }],
    ['空串', { preset: 'custom', from: '', to: '' }],
    ['缺 from/to', { preset: 'custom' }],
    ['from 非字符串', { preset: 'custom', from: 20261201, to: '2026-12-22' }],
    ['preset 非本区块枚举', { preset: 'last3' }],
    ['preset 非字符串', { preset: 7 }],
    ['非对象', 'last7'],
    ['数组', ['last7']],
    ['null', null],
  ];
  for (const [label, input] of invalidActivity) {
    assert.deepEqual(
      resolveRangeInput('activity', input, NOW),
      { range: { preset: 'last7' }, fallback: true },
      `activity 应回退默认档：${label}`,
    );
  }
  // detail 档位表不同（无 last30），回退默认 last3
  assert.deepEqual(resolveRangeInput('detail', { preset: 'last30' }, NOW), { range: { preset: 'last3' }, fallback: true });
  assert.deepEqual(resolveRangeInput('detail', { preset: 'custom', from: '2026-12-22', to: '2026-12-23' }, NOW), { range: { preset: 'last3' }, fallback: true });
  // 额外键不影响合法判定；非 custom 带非法 from/to 不触发回退
  assert.deepEqual(resolveRangeInput('activity', { preset: 'last7', from: 'garbage', extra: 1 }, NOW), { range: { preset: 'last7' }, fallback: false });
});

test('R3 applyRangeInput：只应用请求给出的区块（未给出的保持生效档）；fallback 按区块独立标记', () => {
  const base = { activity: { preset: 'last7' }, detail: { preset: 'last3' } };
  const a = applyRangeInput(base, { activity: { preset: 'last30' } }, NOW);
  assert.deepEqual(a, { state: { activity: { preset: 'last30' }, detail: { preset: 'last3' } }, fallback: {} });
  const b = applyRangeInput(a.state, { detail: { preset: 'custom', from: '2026-12-01', to: '2026-12-05' } }, NOW);
  assert.deepEqual(b.state, {
    activity: { preset: 'last30' },
    detail: { preset: 'custom', from: '2026-12-01', to: '2026-12-05' },
  });
  assert.deepEqual(b.fallback, {});
  // 明细非法回退 last3，不影响已生效的活跃度 last30
  const c = applyRangeInput(b.state, { detail: { preset: 'custom', from: '2026-09-01', to: '2026-12-22' } }, NOW);
  assert.deepEqual(c.state, { activity: { preset: 'last30' }, detail: { preset: 'last3' } });
  assert.deepEqual(c.fallback, { detail: true });
  // 双区块同时提交，各自独立判定
  const d = applyRangeInput(base, { activity: { preset: 'custom', from: '2026-09-01', to: '2026-12-22' }, detail: { preset: 'day' } }, NOW);
  assert.deepEqual(d.state, { activity: { preset: 'last7' }, detail: { preset: 'day' } });
  assert.deepEqual(d.fallback, { activity: true });
  // 无入参 / null → 状态不变、无 fallback
  assert.deepEqual(applyRangeInput(a.state, null, NOW), { state: a.state, fallback: {} });
  assert.deepEqual(applyRangeInput(a.state, { unknown: { preset: 'day' } }, NOW), { state: a.state, fallback: {} });
});

test('R4 rangeSummaryOf 回显字段：preset / from / to / defaultFrom / defaultTo / minDate / maxDate / fallback?', () => {
  const last7 = rangeSummaryOf('activity', { preset: 'last7' }, NOW);
  assert.deepEqual(last7, {
    preset: 'last7', from: '2026-12-16', to: '2026-12-22',
    defaultFrom: '2026-12-16', defaultTo: '2026-12-22',
    minDate: '2026-09-24', maxDate: '2026-12-22',
  });
  assert.equal(Object.hasOwn(last7, 'fallback'), false); // 未回退时不出现在返回体
  const custom = rangeSummaryOf('detail', { preset: 'custom', from: '2026-12-01', to: '2026-12-10' }, NOW, { fallback: false });
  assert.equal(custom.preset, 'custom');
  assert.equal(custom.from, '2026-12-01');
  assert.equal(custom.to, '2026-12-10');
  assert.equal(custom.defaultFrom, '2026-12-20');
  assert.equal(custom.defaultTo, '2026-12-22');
  assert.equal(Object.hasOwn(custom, 'fallback'), false);
  const fallback = rangeSummaryOf('activity', { preset: 'last7' }, NOW, { fallback: true });
  assert.equal(fallback.preset, 'last7');
  assert.equal(fallback.fallback, true);
  // 未知档位 → 默认档回显（页面选中态 = 服务端生效档）
  assert.equal(rangeSummaryOf('activity', { preset: 'bogus' }, NOW).preset, 'last7');
  assert.equal(rangeSummaryOf('detail', null, NOW).preset, 'last3');
});

test('R5 validateRangeInput 页面预校验（与后端同口径；minDate/maxDate 缺失不阻断直接交后端钳制）', () => {
  const minDate = '2026-09-24';
  const maxDate = '2026-12-22';
  // 合法
  assert.equal(validateRangeInput('2026-12-22', '2026-12-22', minDate, maxDate), true); // 单日 / 今天
  assert.equal(validateRangeInput('2026-09-24', '2026-12-22', minDate, maxDate), true); // 恰 90 天
  assert.equal(validateRangeInput('2026-12-01', '2026-12-10', minDate, maxDate), true);
  assert.equal(validateRangeInput('2026-12-01', '2026-12-10'), true); // 无边界 → 跳过边界判断
  // 非法
  const bad = [
    ['91 天', '2026-09-23', '2026-12-22', minDate, maxDate],
    ['明天', '2026-12-20', '2026-12-23', minDate, maxDate],
    ['超 maxDate（无 min 约束）', '2026-12-20', '2026-12-23', null, maxDate],
    ['早于 minDate', '2026-09-23', '2026-10-01', minDate, maxDate],
    ['起 > 止', '2026-12-21', '2026-12-20', minDate, maxDate],
    ['不存在的日历日', '2026-02-30', '2026-12-22', minDate, maxDate],
    ['非法格式', '2026-2-3', '2026-12-22', minDate, maxDate],
    ['空 from', '', '2026-12-22', minDate, maxDate],
    ['空 to', '2026-12-01', '', minDate, maxDate],
    ['非字符串', 20261201, '2026-12-22', minDate, maxDate],
    ['缺 to', '2026-12-01', undefined, minDate, maxDate],
    ['非日期 from', 'abc', '2026-12-22', minDate, maxDate],
  ];
  for (const [label, from, to, min, max] of bad) {
    assert.equal(validateRangeInput(from, to, min, max), false, `应判非法：${label}`);
  }
});

test('R6 冻结常量：档位枚举 / 默认档 / 天数表 / 上限（MAX_RANGE_DAYS=90、MAX_ACTIVITY_DAYS=90）', () => {
  assert.deepEqual([...RANGE_PRESETS.activity], ['day', 'last7', 'last30', 'custom']);
  assert.deepEqual([...RANGE_PRESETS.detail], ['day', 'last3', 'last7', 'custom']);
  assert.deepEqual(RANGE_DEFAULTS, { activity: 'last7', detail: 'last3' });
  assert.deepEqual({ ...RANGE_PRESET_DAYS }, { day: 1, last3: 3, last7: 7, last30: 30 });
  assert.equal(MAX_RANGE_DAYS, 90);
  assert.equal(MAX_ACTIVITY_DAYS, 90); // 每日序列上限 31 → 90
  assert.equal(DATE_PARAM_PATTERN.test('2026-12-22'), true);
  assert.equal(DATE_PARAM_PATTERN.test('2026-2-3'), false);
  assert.equal(Object.isFrozen(RANGE_PRESETS.activity), true);
});

/*
 * 统计维度（0.3.0，A-25 / A-28）：档位枚举、Asia/Shanghai 日界窗口计算、自选日期校验与钳制。
 * 纯函数（零 DOM / 零网络，不读进程本地时区），可穷举单测（test-plan 约定 3）。
 *
 * 窗口口径（01 §3.3 / A-25；时间参数一律按 Asia/Shanghai +08:00 显式生成，endTime 恒不晚于当前时刻）：
 *   - 当日   ：今天 00:00:00 → 当前时刻
 *   - 近 N 天：今天 −(N−1) 天 00:00:00 → 当前时刻
 *   - 自选日期：起日 00:00:00 → min(止日 23:59:59, 当前时刻)
 * 自选日期约束（A-28 后端钳制，页面入参不可信）：YYYY-MM-DD 真实日历日、起 ≤ 止、起 ≥ 今天−89 天（minDate）、
 *   止 ≤ 今天（maxDate）、止 − 起 + 1 ≤ 90。任一不满足 → 该区块回退默认档并带 fallback 标记；
 *   非法日期串只在内部比较，绝不拼接进出站 URL（对外只输出经本模块换算后的 startMs / endMs）。
 */
import {
  CN_TIME_OFFSET_MS,
  DATE_PARAM_PATTERN,
  MAX_RANGE_DAYS,
  RANGE_DEFAULTS,
  RANGE_PRESETS,
  RANGE_PRESET_DAYS,
} from './constants.js';
import { isPlainObject } from './validate.js';

const DAY_MS = 86_400_000;
const pad = (value) => String(value).padStart(2, '0');

/** 毫秒时间戳 → Asia/Shanghai 日历日 'YYYY-MM-DD'；非法 → null。 */
export function shanghaiDateOf(ms, offsetMs = CN_TIME_OFFSET_MS) {
  const time = Number(ms);
  if (!Number.isFinite(time)) return null;
  const shifted = new Date(time + offsetMs);
  if (Number.isNaN(shifted.getTime())) return null;
  return `${shifted.getUTCFullYear()}-${pad(shifted.getUTCMonth() + 1)}-${pad(shifted.getUTCDate())}`;
}

/** 'YYYY-MM-DD' → 日历日序号（Date.UTC 毫秒，00:00:00Z）；形状不符 / 非真实日历日 → null。 */
export function dayIndexOf(dateStr) {
  if (typeof dateStr !== 'string' || !DATE_PARAM_PATTERN.test(dateStr)) return null;
  const [year, month, day] = dateStr.split('-').map(Number);
  if (month < 1 || month > 12 || day < 1 || day > 31) return null;
  const ms = Date.UTC(year, month - 1, day);
  // 回转校验：拒绝 2 月 30 日等不存在的日历日
  const back = new Date(ms);
  if (back.getUTCFullYear() !== year || back.getUTCMonth() !== month - 1 || back.getUTCDate() !== day) return null;
  return ms;
}

/** 日历日序号 → 'YYYY-MM-DD'；非法 → null。 */
export function dateOfDayIndex(index) {
  if (typeof index !== 'number' || !Number.isFinite(index)) return null;
  const date = new Date(index);
  if (Number.isNaN(date.getTime())) return null;
  return `${date.getUTCFullYear()}-${pad(date.getUTCMonth() + 1)}-${pad(date.getUTCDate())}`;
}

/** dateStr 加减 delta 个自然日；非法 → null。 */
export function addDays(dateStr, delta) {
  const index = dayIndexOf(dateStr);
  if (index === null || !Number.isInteger(delta)) return null;
  return dateOfDayIndex(index + delta * DAY_MS);
}

/** 自选日期允许范围：minDate = 今天 − 89 天、maxDate = 今天（Asia/Shanghai 日历日）。 */
export function rangeBounds(nowMs, offsetMs = CN_TIME_OFFSET_MS) {
  const today = shanghaiDateOf(nowMs, offsetMs);
  if (!today) return null;
  return { minDate: addDays(today, -(MAX_RANGE_DAYS - 1)), maxDate: today };
}

/** 某区块默认档窗口日期 { from, to }（活跃度近 7 天 / 明细近 3 天，均含今天）。 */
export function defaultWindowDates(block, nowMs, offsetMs = CN_TIME_OFFSET_MS) {
  const today = shanghaiDateOf(nowMs, offsetMs);
  if (!today) return null;
  const preset = RANGE_DEFAULTS[block];
  const days = RANGE_PRESET_DAYS[preset] || 1;
  return { from: addDays(today, -(days - 1)), to: today };
}

/** 日历日 YYYY-MM-DD 的 Asia/Shanghai 当天 00:00:00 的毫秒时间戳；非法 → null。 */
export function dayStartMs(dateStr, offsetMs = CN_TIME_OFFSET_MS) {
  const index = dayIndexOf(dateStr);
  return index === null ? null : index - offsetMs;
}

/** 日历日 YYYY-MM-DD 的 Asia/Shanghai 当天 23:59:59 的毫秒时间戳；非法 → null。 */
export function dayEndMs(dateStr, offsetMs = CN_TIME_OFFSET_MS) {
  const index = dayIndexOf(dateStr);
  return index === null ? null : index + DAY_MS - 1000 - offsetMs;
}

/**
 * 解析并钳制单个区块的维度输入（A-28 后端校验，页面传参不可信）。
 * input: 页面传入的原始值（undefined 表示未提交 / 任意类型）。
 * 返回 { range: { preset, from?, to? }, fallback: boolean }：
 *   - 合法非 custom → { preset }；合法 custom → { preset:'custom', from, to }；fallback=false。
 *   - 非法（非对象 / preset 不在该区块枚举 / custom 的 from·to 非法、未来、起>止、超 90 天窗口）→
 *     回退该区块默认档，fallback=true。
 */
export function resolveRangeInput(block, input, nowMs, offsetMs = CN_TIME_OFFSET_MS) {
  const fallbackResult = { range: { preset: RANGE_DEFAULTS[block] }, fallback: true };
  if (!hasPresets(block) || !isPlainObject(input)) return fallbackResult;
  const preset = input.preset;
  if (typeof preset !== 'string' || !RANGE_PRESETS[block].includes(preset)) return fallbackResult;
  if (preset !== 'custom') return { range: { preset }, fallback: false };
  const { from, to } = input;
  const todayIndex = dayIndexOf(shanghaiDateOf(nowMs, offsetMs));
  const fromIndex = dayIndexOf(from);
  const toIndex = dayIndexOf(to);
  if (todayIndex === null || fromIndex === null || toIndex === null) return fallbackResult;
  if (fromIndex > toIndex) return fallbackResult; // 起 > 止
  const minIndex = todayIndex - (MAX_RANGE_DAYS - 1) * DAY_MS;
  if (fromIndex < minIndex) return fallbackResult; // 超 90 天窗口（最早 = 今天 − 89 天）
  if (toIndex > todayIndex) return fallbackResult; // 未来日期
  if ((toIndex - fromIndex) / DAY_MS + 1 > MAX_RANGE_DAYS) return fallbackResult; // 双保险
  return { range: { preset: 'custom', from, to }, fallback: false };
}

/** 该区块是否有冻结档位表（activity / detail）。 */
function hasPresets(block) {
  return typeof block === 'string' && Object.hasOwn(RANGE_PRESETS, block) && Array.isArray(RANGE_PRESETS[block]);
}

/**
 * 已生效的 range 状态 → 确切窗口 { preset, from, to, startMs, endMs }。
 * state: { preset, from?, to? }（来自 applyRangeInput / 初始默认档）；缺失或非法回退默认档。
 * 非 custom：from = 今天 −(N−1)、to = 今天；startMs = from 00:00:00、endMs = 当前时刻。
 * custom：from/to 生效；startMs = from 00:00:00、endMs = min(to 23:59:59, 当前时刻)。
 */
export function windowOfRange(block, state, nowMs, offsetMs = CN_TIME_OFFSET_MS) {
  const today = shanghaiDateOf(nowMs, offsetMs);
  if (!today || !hasPresets(block) || !Number.isFinite(nowMs)) return null;
  const requested = isPlainObject(state) && RANGE_PRESETS[block].includes(state.preset) ? state.preset : RANGE_DEFAULTS[block];
  let preset = requested;
  let from = null;
  let to = null;
  if (requested === 'custom' && dayIndexOf(state.from) !== null && dayIndexOf(state.to) !== null) {
    from = state.from;
    to = state.to;
  } else {
    preset = requested === 'custom' ? RANGE_DEFAULTS[block] : requested;
    const days = RANGE_PRESET_DAYS[preset] || 1;
    from = addDays(today, -(days - 1));
    to = today;
  }
  const startMs = dayStartMs(from, offsetMs);
  const endCap = dayEndMs(to, offsetMs);
  if (startMs === null || endCap === null) return null;
  // 终点恒不晚于当前时刻（止日为今天时取当前时刻，不构造未来终点）
  const endMs = Math.min(endCap, nowMs);
  return { preset, from, to, startMs, endMs };
}

/**
 * 应用一次刷新请求携带的 ranges 输入（只影响请求里出现的区块；未出现的区块保持当前生效状态）。
 * rangeState: { activity: {...}, detail: {...} }；rangesInput: null | { activity?: raw, detail?: raw }。
 * 返回 { state: 新状态, fallback: { [block]: true } }（fallback 仅标记本次输入非法的区块）。
 */
export function applyRangeInput(rangeState, rangesInput, nowMs, offsetMs = CN_TIME_OFFSET_MS) {
  const next = {
    activity: rangeState?.activity || { preset: RANGE_DEFAULTS.activity },
    detail: rangeState?.detail || { preset: RANGE_DEFAULTS.detail },
  };
  const fallback = {};
  if (isPlainObject(rangesInput)) {
    for (const block of ['activity', 'detail']) {
      if (!Object.hasOwn(rangesInput, block)) continue;
      const resolved = resolveRangeInput(block, rangesInput[block], nowMs, offsetMs);
      next[block] = resolved.range;
      if (resolved.fallback) fallback[block] = true;
    }
  }
  return { state: next, fallback };
}

/**
 * summary.ranges[block] 回显对象（01 附裁决 2）：
 *   { preset, from, to, defaultFrom, defaultTo, minDate, maxDate, fallback? }
 * 页面以本对象为唯一事实源（选中态 = 生效档；自选校验用 minDate / maxDate；页面不做时区换算）。
 */
export function rangeSummaryOf(block, state, nowMs, { fallback = false, offsetMs = CN_TIME_OFFSET_MS } = {}) {
  const win = windowOfRange(block, state, nowMs, offsetMs);
  const def = defaultWindowDates(block, nowMs, offsetMs);
  const bounds = rangeBounds(nowMs, offsetMs);
  if (!win || !def || !bounds) return null;
  return {
    preset: win.preset,
    from: win.from,
    to: win.to,
    defaultFrom: def.from,
    defaultTo: def.to,
    minDate: bounds.minDate,
    maxDate: bounds.maxDate,
    ...(fallback ? { fallback: true } : {}),
  };
}

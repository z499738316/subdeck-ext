/*
 * 响应归一化（纯函数，零 DOM/网络依赖，可穷举单测；test-plan 约定 3）：
 * - A-1 percentage 口径换算集中在 changePercentageDirection 一个函数（口径反转只改此处 + 测试参数）。
 * - A-4 窗口识别集中在 identifyLimitWindow / windowOfTokenLimit（命名漂移或 unit 取值确认后只改此处与 UNIT_WINDOWS 表）。
 * - A-2 状态三档集中在 quotaStateOf；A-12 档位友好化集中在 friendlyLevel。
 * - MCP 已用量 / 总量的字段对应关系集中在 resolveMcpAmounts。
 * - 输出对象由白名单字段逐个构造（T-06-6），未知字段一律不透传。
 *
 * 字段形状依据（按可信度排序）：00 / 01 已核实形状 → 社区参考实现（真实调用过接口）中对字段的读取方式。
 * 两者不一致处兼容两种形态，并以测试 fixture 标注；最终以真实 Key 验证为准（AC-08）。
 */
import {
  CN_TIME_OFFSET_MS,
  FIVE_HOUR_WINDOW_MAX_MS,
  LIMIT_TYPE_FIVE_HOUR,
  LIMIT_TYPE_MCP,
  LIMIT_TYPE_WEEKLY,
  MAX_ACTIVITY_DAYS,
  MAX_BUCKETS,
  MAX_DETAIL_MCPS,
  MAX_DETAIL_MODELS,
  MAX_DISPLAY_LENGTH,
  MAX_LEVEL_LENGTH,
  MAX_LIMIT_ITEMS,
  MAX_METRICS,
  MAX_MODEL_ITEMS,
  MAX_NAME_LENGTH,
  MAX_RESET_CARDS,
  MAX_TOKENS_ARRAY,
  MAX_TOOL_ITEMS,
  MAX_UNIT_LENGTH,
  MAX_USAGE_DETAILS,
  TOOL_COUNTERS,
  UNIT_WINDOWS,
  WEEKLY_WINDOW_MAX_MS,
} from './constants.js';
import {
  finiteInteger,
  finiteNumber,
  hasDangerousKey,
  isPlainObject,
  percentage as parsePercentage,
  safeString,
  timestamp as parseTimestamp,
} from './validate.js';
import {
  lastUsedTextOf,
  pickMcpName,
  selectAvailableCards,
} from './reset.js';

/** 数字或纯数字字符串 → 有限非负数；其余 null（只做一次严格转换，不隐式 Number()）。 */
function toAmount(value) {
  if (typeof value === 'number') return finiteNumber(value, { min: 0 });
  if (typeof value === 'string' && /^\d{1,20}(\.\d{1,10})?$/.test(value)) return finiteNumber(Number(value), { min: 0 });
  return null;
}

/** 数字或纯数字字符串 → 安全非负整数；其余 null。 */
function toCount(value) {
  if (typeof value === 'number') return finiteInteger(value, { min: 0 });
  if (typeof value === 'string' && /^\d{1,18}$/.test(value)) return finiteInteger(Number(value), { min: 0 });
  return null;
}

/** 展示单位：只接受字符串（TOKENS_LIMIT 的 unit 是数字分类码，不作显示单位）。 */
function displayUnit(value) {
  return safeString(value, MAX_UNIT_LENGTH);
}

/** 载荷必须是 data 包裹的对象（quota/limit 一定如此）；否则抛错。 */
function wrappedPayloadOf(data) {
  if (!isPlainObject(data) || hasDangerousKey(data)) throw new Error('format');
  const payload = data.data;
  if (!isPlainObject(payload) || hasDangerousKey(payload)) throw new Error('format');
  return payload;
}

/**
 * model / tool 端点的载荷：优先 data.data；这两个端点可能没有 data 包裹（顶层即载荷），此时回退顶层。
 * 显式给出 data 键但不是对象（如 2xx 的 data:null 失败形态）→ 形态不符。
 */
function payloadOf(data) {
  if (!isPlainObject(data) || hasDangerousKey(data)) throw new Error('format');
  if (Object.hasOwn(data, 'data')) {
    if (!isPlainObject(data.data) || hasDangerousKey(data.data)) throw new Error('format');
    return data.data;
  }
  return data;
}

/**
 * A-1 口径换算（唯一事实来源）：接口 percentage 视为「已用百分比」，
 * 剩余 = 100 − 已用；round1 保留 1 位小数（四舍五入，处理 -0）。
 * 真实 Key 对照控制台后若口径相反，只改本函数与对应测试参数。
 */
export function changePercentageDirection(usedPercent) {
  const used = parsePercentage(usedPercent);
  if (used === null) return { used: null, remaining: null };
  const round1 = (value) => Math.round(value * 10) / 10 || 0;
  const usedRounded = round1(used);
  const remainingRounded = round1(100 - used);
  return { used: usedRounded, remaining: remainingRounded };
}

/**
 * A-4 窗口识别第一步（纯函数）：按 type 精确命名（去首尾空白）归类。
 * 返回 'mcp' | 'week' | 'token' | null：
 * - TIME_LIMIT → MCP 月额度；
 * - 'Token usage(Weekly)' → 周额度（00 所述命名，保留兼容）；
 * - TOKENS_LIMIT → 'token'，5 小时与周窗口同为该 type，由 windowOfTokenLimit 细分；
 * - 其余未知 type 忽略。
 */
export function identifyLimitWindow(type) {
  if (typeof type !== 'string') return null;
  const text = type.trim();
  if (text === LIMIT_TYPE_MCP) return 'mcp';
  if (text === LIMIT_TYPE_WEEKLY) return 'week';
  if (text === LIMIT_TYPE_FIVE_HOUR) return 'token';
  return null;
}

/**
 * A-4 窗口识别第二步：TOKENS_LIMIT 条目细分 5 小时 / 周。
 * 顺序：unit 分类码查表（UNIT_WINDOWS = {3:'5h', 6:'week'}，助理裁决 3 真实 Key 实测已落表；AC-15-1 查表优先）
 * → 未命中（其他值 / 缺失 / 非数字）时按重置时间距今的窗口长度兜底 → 兜底 5 小时。
 * 5 小时窗口的重置距现在 ≤ 5 小时；周窗口 ≤ 7 天。周窗口临近重置时两者可能同时落在 5 小时内，
 * 由 rebalanceTokenWindows 做跨条目校正（仅启发式路径生效）。
 */
export function windowOfTokenLimit(item, nowMs) {
  const unit = toAmount(item.unit);
  if (unit !== null && Object.hasOwn(UNIT_WINDOWS, unit)) return UNIT_WINDOWS[unit];
  const resetAt = parseTimestamp(item.nextResetTime ?? item.nextResetAt, nowMs);
  if (resetAt !== null) {
    const span = resetAt - nowMs;
    if (span <= FIVE_HOUR_WINDOW_MAX_MS) return '5h';
    if (span <= WEEKLY_WINDOW_MAX_MS) return 'week';
  }
  return '5h';
}

/**
 * 跨条目校正：两条 TOKENS_LIMIT 被分到同一窗口时（周窗口临近重置的边界情形），
 * 把重置时间更远的一条改判为周窗口；反向（两条都被判为周）则把更近的一条改判为 5 小时。
 * 只在两条都带可信的重置时间时比较远近；缺重置时间的条目没有窗口长度信息，不参与校正。
 * 仅在 unit 查表未命中、靠时间启发式时生效；unit 命中（3 / 6）时查表优先，不再走到这里（AC-15-1）。
 */
function rebalanceTokenWindows(entries) {
  if (entries.length !== 2) return;
  const [first, second] = entries;
  if (first.window !== second.window || first.resetAt === null || second.resetAt === null) return;
  const nearer = first.resetAt <= second.resetAt ? first : second;
  const farther = nearer === first ? second : first;
  if (first.window === '5h') farther.window = 'week';
  else nearer.window = '5h';
}

/**
 * MCP 月额度「已用量 / 总量」字段对应关系的唯一事实来源（02 §3.6、AC-08 ③）。
 * 社区参考实现（真实调用过接口）把 currentValue 作为已用量、usage 作为总量展示「MCP Used: currentValue / usage」，
 * 据此采用；任一缺失则为 null，页面只显示百分比（A-3 数值不兜底）。真实 Key 验证后若有出入只改本函数。
 */
export function resolveMcpAmounts(item) {
  return { usedAmount: toAmount(item?.currentValue), total: toAmount(item?.usage) };
}

/**
 * A-2 状态三档（按四舍五入到 1 位小数后的剩余值判定，02 §3.4；与页面显示值保持一致）。
 * 返回 { key, label }；key ∈ ok / warn / danger / exhausted / null。
 */
export function quotaStateOf(remaining) {
  if (remaining === null || remaining === undefined || !Number.isFinite(remaining)) {
    return { key: null, label: null };
  }
  const rounded = Math.round(remaining * 10) / 10;
  if (rounded <= 0) return { key: 'exhausted', label: '已耗尽' };
  if (rounded < 10) return { key: 'danger', label: '危险' };
  if (rounded < 20) return { key: 'warn', label: '警告' };
  return { key: 'ok', label: '正常' };
}

/** A-12 档位友好化：lite/pro/max（不区分大小写）→ Lite/Pro/Max；其余原值（去控制字符、限长）。 */
export function friendlyLevel(raw) {
  const text = safeString(raw, MAX_LEVEL_LENGTH);
  if (!text) return null;
  const lower = text.toLowerCase();
  if (lower === 'lite') return 'Lite';
  if (lower === 'pro') return 'Pro';
  if (lower === 'max') return 'Max';
  return text.slice(0, MAX_DISPLAY_LENGTH);
}

/** usageDetails 单条投影：{ name, value, unit }。元素形状按参考实现为 { modelCode, usage }。 */
function normalizeUsageDetail(item) {
  if (!isPlainObject(item) || hasDangerousKey(item)) return null;
  const name = safeString(item.modelCode ?? item.name ?? item.tool ?? item.model, MAX_NAME_LENGTH);
  if (!name) return null;
  return {
    name: name.slice(0, MAX_DISPLAY_LENGTH),
    value: toAmount(item.usage ?? item.value),
    unit: displayUnit(item.unit),
  };
}

/** TIME_LIMIT 的 usageDetails[] 归一化：限长、去 null、保序。 */
function normalizeUsageDetails(raw) {
  if (!Array.isArray(raw)) return [];
  const out = [];
  for (const item of raw.slice(0, MAX_USAGE_DETAILS)) {
    const detail = normalizeUsageDetail(item);
    if (detail) out.push(detail);
  }
  return out;
}

/** limits[] 单条归一化 → { id, remaining, used, usedAmount, total, unit, nextResetAt, usageDetails }。 */
function normalizeLimitItem(item, id, nowMs) {
  const conv = changePercentageDirection(item.percentage);
  const nextResetAt = parseTimestamp(item.nextResetTime ?? item.nextResetAt, nowMs);
  if (id === 'mcp') {
    return {
      id,
      remaining: conv.remaining,
      used: conv.used,
      ...resolveMcpAmounts(item),
      unit: displayUnit(item.unit),
      nextResetAt,
      usageDetails: normalizeUsageDetails(item.usageDetails),
    };
  }
  return {
    id,
    remaining: conv.remaining,
    used: conv.used,
    usedAmount: toAmount(item.number),
    // 5h / 周窗口：只有接口给出 total 时才显示总量（A-3：不使用默认总量、不做 token 换算）。
    total: toAmount(item.total),
    unit: displayUnit(item.unit),
    nextResetAt,
    usageDetails: [],
  };
}

/** data.limits[] 归一化：限长、未知 type 忽略、脏项跳过；输出与输入同序；同窗口重复条目优先保留带重置时间的一条。 */
export function normalizeLimits(raw, nowMs) {
  if (!Array.isArray(raw)) return [];
  const slots = [];
  const tokenEntries = [];
  for (const item of raw.slice(0, MAX_LIMIT_ITEMS)) {
    if (!isPlainObject(item) || hasDangerousKey(item)) continue;
    const kind = identifyLimitWindow(item.type);
    if (!kind) continue;
    if (kind === 'token') {
      const entry = {
        item,
        window: windowOfTokenLimit(item, nowMs),
        resetAt: parseTimestamp(item.nextResetTime ?? item.nextResetAt, nowMs),
        limit: null,
      };
      tokenEntries.push(entry);
      slots.push(entry);
    } else {
      slots.push({ limit: normalizeLimitItem(item, kind, nowMs) });
    }
  }
  rebalanceTokenWindows(tokenEntries);
  for (const entry of tokenEntries) entry.limit = normalizeLimitItem(entry.item, entry.window, nowMs);
  const best = new Map();
  for (const { limit } of slots) {
    const current = best.get(limit.id);
    if (!current || (current.nextResetAt === null && limit.nextResetAt !== null)) best.set(limit.id, limit);
  }
  return slots.map(({ limit }) => best.get(limit.id)).filter((limit, index, all) => all.indexOf(limit) === index);
}

/** quota/limit 响应 → { level, limits }；结构不符抛错（调用方转固定文案）。 */
export function normalizeQuotaLimitResponse(data, nowMs) {
  const payload = wrappedPayloadOf(data);
  return { level: friendlyLevel(payload.level), limits: normalizeLimits(payload.limits, nowMs) };
}

/** model-usage 响应 → { totalTokens, totalCalls, models }。结构不符抛错。 */
export function normalizeModelUsageResponse(data) {
  const payload = payloadOf(data);
  const totalUsage = isPlainObject(payload.totalUsage) && !hasDangerousKey(payload.totalUsage) ? payload.totalUsage : {};
  const totalTokens = toCount(totalUsage.totalTokensUsage);
  // 参考实现从 totalUsage 内读取调用次数；兼容位于 data 顶层的形态。
  const totalCalls = toCount(totalUsage.totalModelCallCount) ?? toCount(payload.totalModelCallCount);
  // 接口是否提供按模型明细未经确认（参考实现只展示合计）：给出数组时按白名单投影，没有则只给合计。
  const rawModels = [payload.models, payload.usage, payload.list].find((value) => Array.isArray(value)) || [];
  const models = [];
  for (const item of rawModels.slice(0, MAX_MODEL_ITEMS)) {
    if (!isPlainObject(item) || hasDangerousKey(item)) continue;
    const name = safeString(item.model ?? item.name, MAX_NAME_LENGTH);
    const tokens = toCount(item.totalTokensUsage ?? item.tokens);
    const calls = toCount(item.callCount ?? item.calls ?? item.modelCallCount);
    if (name && (tokens !== null || calls !== null)) {
      models.push({ name: name.slice(0, MAX_DISPLAY_LENGTH), tokens, calls });
    }
  }
  models.sort((a, b) => (b.tokens || 0) - (a.tokens || 0) || a.name.localeCompare(b.name));
  return { totalTokens, totalCalls, models };
}

/** tool-usage 响应 → { tools }。结构不符抛错。 */
export function normalizeToolUsageResponse(data) {
  const payload = payloadOf(data);
  const totalUsage = isPlainObject(payload.totalUsage) && !hasDangerousKey(payload.totalUsage) ? payload.totalUsage : {};
  const tools = [];
  // 形态一（参考实现佐证）：totalUsage 下的固定计数器，显示名来自代码内常量表。
  for (const counter of TOOL_COUNTERS) {
    const calls = toCount(totalUsage[counter.field]);
    if (calls !== null) tools.push({ name: counter.name, calls });
  }
  // 形态二（兼容）：按工具的数组，工具名取接口原值。
  if (tools.length === 0) {
    const rawTools = [payload.usage, payload.tools, payload.list, payload.usageDetails].find((value) => Array.isArray(value)) || [];
    for (const item of rawTools.slice(0, MAX_TOOL_ITEMS)) {
      if (!isPlainObject(item) || hasDangerousKey(item)) continue;
      const name = safeString(item.name ?? item.modelCode ?? item.tool, MAX_NAME_LENGTH);
      const calls = toCount(item.callCount ?? item.calls ?? item.count ?? item.usage);
      if (name && calls !== null) tools.push({ name: name.slice(0, MAX_DISPLAY_LENGTH), calls });
    }
  }
  tools.sort((a, b) => b.calls - a.calls || a.name.localeCompare(b.name));
  return { tools };
}

/** 到期时间可接受范围（毫秒）：2000-01-01 ～ 2100-01-01，过去时间合法（用于「已到期」）。 */
const EXPIRY_MIN_MS = Date.UTC(2000, 0, 1);
const EXPIRY_MAX_MS = Date.UTC(2100, 0, 1);
/** 候选到期字段（已核实形状与参考实现中均未见到期字段；字段名以真实响应回访后修订）。 */
const EXPIRY_FIELDS = Object.freeze([
  'expiredAt',
  'expiryTime',
  'expireTime',
  'planExpiredAt',
  'subscriptionExpiredAt',
]);

/**
 * 到期字段提取（AC-04）：仅当 data 上存在可识别的毫秒时间戳字段时返回 { date, expired }，
 * 否则 null（页面显示固定文案，不占位、不倒计时、不从周额度重置时间推算）。
 * 只接受 13 位毫秒整数（number 或数字字符串）；秒级 / ISO 日期形态待真实响应确认后再兼容。
 */
export function extractExpiry(data, nowMs) {
  if (!isPlainObject(data)) return null;
  const payload = isPlainObject(data.data) ? data.data : {};
  for (const field of EXPIRY_FIELDS) {
    if (!Object.hasOwn(payload, field)) continue;
    const raw = payload[field];
    let ts = null;
    if (typeof raw === 'number' && Number.isSafeInteger(raw)) ts = raw;
    else if (typeof raw === 'string' && /^\d{13}$/.test(raw.trim())) ts = Number(raw.trim());
    if (ts === null || ts < EXPIRY_MIN_MS || ts > EXPIRY_MAX_MS) continue;
    return { date: ts, expired: ts <= nowMs };
  }
  return null;
}

/* ==================== 0.2.0 统计区归一化（契约 ③ ④ / T-22 / T-23） ==================== */

/** summary.*.value（契约 ④：字符串数值，T-22）：number 且有限，或数字字符串一次严格转换；负值 / NaN / 空串一律 null。 */
function toSummaryValue(value) {
  if (typeof value === 'number') return finiteNumber(value, { min: 0 });
  if (typeof value === 'string' && /^\d{1,20}(\.\d{1,10})?$/.test(value)) {
    const num = Number(value);
    return Number.isFinite(num) && num >= 0 ? num : null;
  }
  return null;
}

/** 数值数组求和（T-22 / T-23-1）：每数组 ≤400 元素、元素为有限非负安全整数；越限或非法 → null（该条目「—」）。带上界累加，超过 MAX_SAFE_INTEGER → null。 */
function sumCountArray(raw, maxElements = MAX_TOKENS_ARRAY) {
  if (!Array.isArray(raw) || raw.length === 0) return null;
  if (raw.length > maxElements) return null;
  let total = 0;
  for (const item of raw) {
    const value = finiteInteger(item, { min: 0 });
    if (value === null) return null;
    total += value;
    if (!Number.isSafeInteger(total)) return null;
  }
  return total;
}

/** 日期串（T-22）：^\d{4}-\d{2}-\d{2}$；否则 null（峰值日期显示「—」）。 */
function dateKeyOf(value) {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return null;
  return value;
}

/**
 * 活跃度归一化（契约 ③ / AC-12）：
 * - summary 6 字段直取（A-14 不自算）：totalTokens / peakDailyTokens / peakDailyTokensDate（接口原值字符串）/
 *   totalUsageDurationMs / currentStreakDays / longestStreakDays；任一缺失 / 非法 → null（页面该卡显示「—」）。
 * - summary 整体不可识别（非对象 / 原型污染）→ null。
 * - series：窗口内日期集合由插件按窗口生成（T-22），上游未给出的日期按 0 显示；升序；每槽 { date, tokens, mcpCalls }。
 *   序列槽上限 MAX_ACTIVITY_DAYS（0.3.0 起 90，覆盖自选日期 90 天窗口；超上限丢弃多余并标记 truncated）。
 *   series 缺失 / 非数组 → null（页面「图表数据暂不可用」）。
 */
export function normalizeActivityResponse(data, { startMs, endMs, offsetMs = CN_TIME_OFFSET_MS } = {}) {
  const payload = payloadOf(data);
  const rawSummary = isPlainObject(payload.summary) && !hasDangerousKey(payload.summary) ? payload.summary : null;
  const summary = rawSummary
    ? {
        totalTokens: toCount(rawSummary.totalTokens),
        peakDailyTokens: toCount(rawSummary.peakDailyTokens),
        peakDailyTokensDate: dateKeyOf(rawSummary.peakDailyTokensDate),
        totalUsageDurationMs: toCount(rawSummary.totalUsageDurationMs),
        currentStreakDays: toCount(rawSummary.currentStreakDays),
        longestStreakDays: toCount(rawSummary.longestStreakDays),
      }
    : null;
  const rawSeries = Array.isArray(payload.series) ? payload.series : null;
  let series = null;
  let truncated = false;
  if (rawSeries) {
    const byDate = new Map();
    let dropped = false;
    for (const item of rawSeries.slice(0, MAX_ACTIVITY_DAYS)) {
      if (!isPlainObject(item) || hasDangerousKey(item)) continue;
      const date = dateKeyOf(item.date);
      if (!date) continue;
      const tokens = toCount(item.totalTokens);
      const mcpCalls = toCount(item.mcpCalls);
      if (tokens === null || mcpCalls === null) continue; // 数值非法的条目丢弃，对应日期按 0
      if (byDate.has(date)) continue; // 同日期重复条目保留首个（确定性）
      byDate.set(date, { tokens, mcpCalls });
    }
    if (rawSeries.length > MAX_ACTIVITY_DAYS) dropped = true;
    // 窗口内日期槽（含窗口起点日与今天）：按上海日历日生成，升序补 0。
    // T-36-7 / T-39-2：槽生成循环以 MAX_ACTIVITY_DAYS 为独立上界（窗口钳制若有缺陷也不会生成超大数组），
    // 超出上限即截断并标 truncated。
    series = [];
    const pad = (value) => String(value).padStart(2, '0');
    const windowDays = Number.isFinite(startMs) && Number.isFinite(endMs) && endMs >= startMs
      ? Math.floor((endMs - startMs) / 86_400_000) + 1
      : 0;
    const slotCount = Math.min(Math.max(0, windowDays), MAX_ACTIVITY_DAYS);
    for (let i = 0; i < slotCount; i += 1) {
      const at = startMs + i * 86_400_000;
      const shifted = new Date(at + offsetMs);
      const date = `${shifted.getUTCFullYear()}-${pad(shifted.getUTCMonth() + 1)}-${pad(shifted.getUTCDate())}`;
      const found = byDate.get(date) || null;
      series.push({
        date,
        tokens: found ? found.tokens : 0,
        mcpCalls: found ? found.mcpCalls : 0,
      });
    }
    truncated = dropped || windowDays > MAX_ACTIVITY_DAYS || series.length > MAX_ACTIVITY_DAYS;
  }
  return { summary, series, ...(truncated ? { truncated: true } : {}) };
}

/* ---------- 比率量纲归一（返工 R1；真实口径：比率 value 与全部 trend 为 0–1 数字串，2026-12-23 只读验证） ----------
 * 口径（AC-13 / AC-19-6）：真实 0–1 → 后端归一为 0–100（×100，round 1 位）→ 页面按 % 显示；显示层不再二次换算。
 * 防呆（值域自适应）：仅当同一响应内存在落在开区间 (0, 1) 的样本时才判为 0–1 量纲并放大；
 *   「全 0 / 全 ±1 边界」与全部 >1 的 0–100 兼容值没有判据 → 不放大（按 0–100 兼容口径直显）。
 */

const round1 = (value) => Math.round(value * 10) / 10 || 0; // 保留 1 位小数，无 -0

/**
 * 比率量纲判定（纯函数，可单测）。
 * samples = 同一响应内全部比率量纲样本的已解析数值：命中率 / 低峰占比的 value 与全部 4 项指标的 trend
 * （合计 / 日均 Tokens 的 value 是计数，不参与）。任一样本 |值| ∈ (0, 1) → true（0–1 量纲）；
 * 边界值 0 与 ±1 本身不构成证据——「全 0 / 全 ±1」或全部 >1 或无样本 → false（不放大）。
 */
export function isFractionRatioDomain(samples) {
  if (!Array.isArray(samples)) return false;
  return samples.some(
    (value) => typeof value === 'number' && Number.isFinite(value) && Math.abs(value) > 0 && Math.abs(value) < 1,
  );
}

/**
 * 比率值归一到 0–100：已判定为 0–1 量纲且值 ≤1 → ×100；否则按 0–100 兼容值直取。
 * round 1 位；缺失 / NaN / 负值 / 归一后 >100 → null（页面「—」）。
 */
export function normalizeRatioValue(raw, fractionDomain) {
  const value = toSummaryValue(raw);
  if (value === null) return null;
  const scaled = fractionDomain && value <= 1 ? value * 100 : value;
  if (scaled > 100) return null;
  return round1(scaled);
}

/** trend 原值解析（T-22：有限 number 且 |值| ≤ 100000，或 ^[+-]?\d{1,6}(\.\d{1,4})?%?$ 字符串，或 { direction, percent } 对象）；其余 null。 */
function parseTrend(raw) {
  if (typeof raw === 'number' && Number.isFinite(raw) && Math.abs(raw) <= 100_000) {
    return { direction: null, magnitude: raw };
  }
  if (typeof raw === 'string' && /^[+-]?\d{1,6}(\.\d{1,4})?%?$/.test(raw)) {
    return { direction: null, magnitude: Number(raw.replace(/%$/, '')) };
  }
  if (isPlainObject(raw) && !hasDangerousKey(raw)) {
    // 对象形态（宽容分支）：direction ∈ up/down/flat；up/down 必须带有限 percent。
    const direction = raw.direction;
    if (direction === 'up' || direction === 'down' || direction === 'flat') {
      return { direction, magnitude: finiteNumber(raw.percent, { min: -100_000, max: 100_000 }) };
    }
    return null;
  }
  return null;
}

/** trend 幅度归一：0–1 量纲且 |值| ≤1 → ×100；否则直取；round 1 位。 */
function scaleTrendMagnitude(magnitude, fractionDomain) {
  if (magnitude === null) return null;
  return round1(fractionDomain && Math.abs(magnitude) <= 1 ? magnitude * 100 : magnitude);
}

/**
 * trend 归一化：返回 { direction: up|down|flat, percent }（percent 为绝对值、round 1 位；符号保留在 direction）。
 * fractionDomain 未给出时按单样本自适应判定（独立调用）；normalizeUsageDetailResponse 按整响应证据传入。
 * 不可识别 → null（页面不显示趋势，主数值不受影响）。
 */
export function trendOf(raw, { fractionDomain } = {}) {
  const parsed = parseTrend(raw);
  if (!parsed) return null;
  const fraction = fractionDomain === undefined
    ? isFractionRatioDomain(parsed.magnitude === null ? [] : [parsed.magnitude])
    : Boolean(fractionDomain);
  const scaled = scaleTrendMagnitude(parsed.magnitude, fraction);
  if (parsed.direction === 'flat') return { direction: 'flat', percent: scaled === null ? 0 : Math.abs(scaled) };
  if (parsed.direction !== null) {
    return scaled === null ? null : { direction: parsed.direction, percent: Math.abs(scaled) };
  }
  if (scaled === null) return null;
  if (scaled > 0) return { direction: 'up', percent: scaled };
  if (scaled < 0) return { direction: 'down', percent: Math.abs(scaled) };
  return { direction: 'flat', percent: 0 };
}

function summaryEntryOf(entry) {
  return isPlainObject(entry) && !hasDangerousKey(entry) ? entry : {};
}

/** 指标投影（契约 ④ summary.*：{ value, trend }）；比率类（命中率 / 低峰占比）经 normalizeRatioValue 归一到 0–100。 */
function metricOf(entry, { ratio = false, fractionDomain = false } = {}) {
  const source = summaryEntryOf(entry);
  return {
    value: ratio ? normalizeRatioValue(source.value, fractionDomain) : toSummaryValue(source.value),
    trend: trendOf(source.trend, { fractionDomain }),
  };
}

/**
 * 模型分列序列（A-23，0.2.1）：条目的 totalTokensUsage 数组 → 每元素经 finiteInteger 校验后的数组；
 * 数组非数组 / 空 / 任一元素非法 → null（该模型不参与桶求和，与其他模型的求和不受影响）。
 * 返回值长度 = 原数组长度（缺位补齐由调用方按桶下标处理）。
 */
function sumCountArraySeries(raw) {
  if (!Array.isArray(raw) || raw.length === 0) return null;
  const out = [];
  for (const item of raw) {
    const value = finiteInteger(item, { min: 0 });
    if (value === null) return null;
    out.push(value);
  }
  return out;
}

/** 模型名（T-22）：modelName → modelCode 回退；≤128、去控制字符；两者皆无 → null（该条目不显示）。 */
function modelNameOf(item) {
  for (const candidate of [item.modelName, item.modelCode]) {
    const text = safeString(candidate, MAX_NAME_LENGTH);
    if (text) return text;
  }
  return null;
}

/**
 * usage-detail 归一化（契约 ④ / AC-13 / T-22 / T-23）：
 * - MODEL：granularity（只认 HOUR/DAY，其余 null 不画分桶图）、metrics 4 项直取（不自算；比率 value 与 trend
 *   按整响应证据从真实 0–1 量纲归一到 0–100，见 isFractionRatioDomain）、
 *   models（三段数组求和 + totalTokensUsage 求和、按 total 降序、名称 modelName→modelCode）、
 *   buckets（A-23，0.2.1：合计 = 各模型 totalTokensUsage 同下标求和，模型数组短 / 缺按 0 补齐；仅当没有任何
 *   模型带分列数组时回退顶层 totalTokensUsage 键（按最短取值的兼容形态）；at = 窗口起点 + granularity × 桶序号，A-21）。
 *   桶数（0.3.0 R-031）：periodTypes 为数组时以其长度为准（HOUR 真实形态不变）；真实 DAY 形态（近 7 天 / 自选长窗口）
 *   顶层无 periodTypes → 依次回退 xTime 长度 → 各模型序列最大长度 → 顶层 totalTokensUsage 长度，不再整图消失。
 *   peak：periodTypes 为数组且长度与 xTime（存在且非空时）一致时才采信，只认 PEAK（未知按非高峰）；缺失 / 不匹配 → 一律 false。
 * - MCP：totalCalls（totalUsage.totalMcpCalls 直取）、items（mcpCallCount 求和 + 占比分母 totalMcpCalls、降序、
 *   名称回退链按区服）。
 * - 超上限截断并标记 truncated（页面提示「数据较多，仅显示前 N 项」）。
 */
export function normalizeUsageDetailResponse(data, { usageType, region = 'cn', startMs, granularity: granularityHint } = {}) {
  const payload = payloadOf(data);
  const section = usageType === 'MCP'
    ? (isPlainObject(payload.mcpUsage) && !hasDangerousKey(payload.mcpUsage) ? payload.mcpUsage : {})
    : (isPlainObject(payload.modelUsage) && !hasDangerousKey(payload.modelUsage) ? payload.modelUsage : {});
  const rawGranularity = payload.granularity;
  const granularity = rawGranularity === 'HOUR' || rawGranularity === 'DAY' ? rawGranularity : null;

  if (usageType === 'MCP') {
    const totalUsage = isPlainObject(section.totalUsage) && !hasDangerousKey(section.totalUsage) ? section.totalUsage : {};
    const totalCalls = toCount(totalUsage.totalMcpCalls);
    const rawList = Array.isArray(section.mcpDataList) ? section.mcpDataList : [];
    const items = [];
    let truncated = rawList.length > MAX_DETAIL_MCPS;
    for (const item of rawList.slice(0, MAX_DETAIL_MCPS)) {
      if (!isPlainObject(item) || hasDangerousKey(item)) continue;
      const name = pickMcpName(item, region);
      const calls = sumCountArray(item.mcpCallCount);
      if (!name || calls === null) continue;
      items.push({ name, calls });
    }
    items.sort((a, b) => b.calls - a.calls || a.name.localeCompare(b.name));
    for (const item of items) {
      // 占比：分母只取已校验且 >0 的 totalMcpCalls（A-14 / T-23-2）；总数缺失或 0 → null（页面不显示占比）。
      item.share = totalCalls !== null && totalCalls > 0
        ? finiteNumber((item.calls / totalCalls) * 100, { min: 0, max: 100 })
        : null;
    }
    return {
      granularity,
      totalCalls,
      items,
      ...(truncated ? { truncated: true } : {}),
    };
  }

  const rawSummary = isPlainObject(payload.summary) && !hasDangerousKey(payload.summary) ? payload.summary : {};
  // 比率量纲按整响应证据判定（R1）：样本 = 两个比率 value + 全部 4 项 trend 的已解析数值；计数类 value 不参与。
  const ratioEntries = [rawSummary.totalTokens, rawSummary.averageDailyTokens, rawSummary.cacheHitRate, rawSummary.offPeakUsageRate]
    .map(summaryEntryOf);
  const ratioSamples = ratioEntries
    .flatMap((entry) => {
      const magnitude = parseTrend(entry.trend)?.magnitude;
      return magnitude === null || magnitude === undefined ? [] : [magnitude];
    })
    .concat([
      toSummaryValue(ratioEntries[2].value),
      toSummaryValue(ratioEntries[3].value),
    ].filter((value) => value !== null));
  const fractionDomain = isFractionRatioDomain(ratioSamples);
  const metrics = [
    { key: 'totalTokens', ...metricOf(rawSummary.totalTokens, { fractionDomain }) },
    { key: 'averageDailyTokens', ...metricOf(rawSummary.averageDailyTokens, { fractionDomain }) },
    { key: 'cacheHitRate', ...metricOf(rawSummary.cacheHitRate, { ratio: true, fractionDomain }) },
    { key: 'offPeakUsageRate', ...metricOf(rawSummary.offPeakUsageRate, { ratio: true, fractionDomain }) },
  ].slice(0, MAX_METRICS);

  const rawModels = Array.isArray(section.modelDataList) ? section.modelDataList : [];
  const models = [];
  // A-23（0.2.1）：与本条目「按模型」展示同源的分列序列（totalTokensUsage 按桶），供趋势桶求和；
  // 在同一循环内收集（过滤 / 截断后下标与 rawModels 不再对应，不能事后按下标取）。数组非法 / 空 → null（不参与求和）。
  const modelSeriesList = [];
  const truncatedModels = rawModels.length > MAX_DETAIL_MODELS;
  for (const item of rawModels.slice(0, MAX_DETAIL_MODELS)) {
    if (!isPlainObject(item) || hasDangerousKey(item)) continue;
    const name = modelNameOf(item);
    if (!name) continue;
    const cached = sumCountArray(item.cachedInputTokensUsage);
    const uncached = sumCountArray(item.uncachedInputTokensUsage);
    const output = sumCountArray(item.outputTokensUsage);
    const total = sumCountArray(item.totalTokensUsage);
    if (cached === null && uncached === null && output === null && total === null) continue;
    models.push({ name, cached, uncached, output, total });
    modelSeriesList.push(sumCountArraySeries(item.totalTokensUsage));
  }
  models.sort((a, b) => (b.total ?? -1) - (a.total ?? -1) || a.name.localeCompare(b.name));
  // 分桶趋势（P1 / AC-14 / A-23，0.2.1 修复；0.3.0 R-031 periodTypes 缺省容错）：
  // 合计 = 各模型 totalTokensUsage[bucket] 按同下标求和（与「按模型」图同源、两图总数自洽）。
  // 桶数 axisLength（上限 MAX_BUCKETS，超出截断并标记）：periodTypes 为数组时以其长度为准（HOUR 真实形态不变）；
  // 真实 DAY 形态（近 7 天 / 自选长窗口）顶层无 periodTypes（04 实测仅 modelDataList / modelSummaryList / totalUsage /
  // xTime）→ 依次回退 xTime 长度（只读长度、不解析字符串）→ 各模型序列最大长度 → 顶层 totalTokensUsage 长度，
  // 不再因缺键整图消失。某模型数组较短 / 为空 / 缺失时缺位按 0，不因此截断或整图消失，模型数组超出桶数的部分丢弃。
  // 仅当没有任何模型带可用 totalTokensUsage 序列时才回退顶层 totalTokensUsage 键（0.2.0 的按最短取值，兼容形态）；
  // 两者皆无且无桶数来源 → buckets=null。
  // peak（高峰标记）：periodTypes 为数组且长度与 xTime（存在且非空时）一致时才采信，只认 PEAK（未知值按非高峰）；
  // periodTypes 缺失或长度不匹配 → 一律 false（接口未给高峰标记时不臆造；页面无条纹但不缺图）。
  // 脏值沿用桶级规则：tokens=0、valid=false，不产生 NaN。modelSummaryList 等未知键不读取、不投影。
  const periodTypes = Array.isArray(section.periodTypes) ? section.periodTypes : null;
  const xTimeLength = Array.isArray(section.xTime) && section.xTime.length > 0 ? section.xTime.length : null;
  const bucketSource = Array.isArray(section.totalTokensUsage) ? section.totalTokensUsage : null;
  const modelSeries = modelSeriesList.filter((series) => series !== null); // 序列非法 / 空的模型不参与求和（与其「按模型」合计 = — 一致）
  const seriesMaxLength = modelSeries.length > 0 ? Math.max(...modelSeries.map((series) => series.length)) : 0;
  const axisLength = periodTypes
    ? periodTypes.length
    : (xTimeLength !== null ? xTimeLength : (seriesMaxLength > 0 ? seriesMaxLength : (bucketSource ? bucketSource.length : 0)));
  const peakTrusted = Boolean(periodTypes) && (xTimeLength === null || periodTypes.length === xTimeLength);
  let buckets = null;
  if (axisLength > 0 && granularity && granularityHint !== false && (modelSeries.length > 0 || bucketSource)) {
    const length = Math.min(axisLength, MAX_BUCKETS);
    const topLength = bucketSource ? Math.min(axisLength, bucketSource.length, MAX_BUCKETS) : 0;
    const itemCount = modelSeries.length > 0 ? length : topLength;
    // 截断标记：按模型求和时桶数以 axisLength 为准；顶层键兼容形态沿用「按最短取值」的判定
    const totalLength = modelSeries.length > 0 ? axisLength : Math.min(axisLength, bucketSource ? bucketSource.length : 0);
    if (itemCount > 0) {
      const stepMs = granularity === 'DAY' ? 86_400_000 : 3_600_000;
      const items = [];
      for (let index = 0; index < itemCount; index += 1) {
        let tokens;
        let valid;
        if (modelSeries.length > 0) {
          // 按模型同下标求和；缺位按 0（数组较短 / 为空 / 缺失的模型不贡献该桶）；求和超安全整数 → 视为无效桶
          let sum = 0;
          let hasValue = false;
          let overflow = false;
          for (const series of modelSeries) {
            const value = series[index];
            if (value === undefined) continue;
            sum += value;
            hasValue = true;
            if (!Number.isSafeInteger(sum)) {
              overflow = true;
              break;
            }
          }
          valid = hasValue && !overflow;
          tokens = valid ? sum : null;
        } else {
          const parsed = finiteInteger(bucketSource[index], { min: 0 });
          tokens = parsed;
          valid = parsed !== null;
        }
        items.push({
          at: startMs !== undefined && Number.isFinite(startMs) ? startMs + index * stepMs : null,
          tokens: tokens ?? 0,
          valid,
          peak: peakTrusted && periodTypes[index] === 'PEAK', // 无 periodTypes / 长度不匹配 → false（不臆造高峰）
        });
      }
      buckets = { items, ...(totalLength > MAX_BUCKETS ? { truncated: true } : {}) };
    }
  }

  return {
    granularity,
    metrics,
    models,
    buckets,
    ...(truncatedModels ? { truncated: true } : {}),
  };
}

/**
 * reset/list 归一化（契约 ① / A-15 / T-22）：
 * - 卡记录投影最小集 { recordId, grantType, expireTime, expireAt }（AC-18-2：账号标识字段
 *   与一切未知字段不读取、不投影）。
 * - available 判定 / 最早过期选卡集中到 selectAvailableCards（A-15）。
 * - lastFiveHourResetTime / lastWeekResetTime 按原值透出（A-19）；形状不符由页面显示「—」、缺失显示「尚未使用过」。
 * - 组定义来自常量表（FIVE_HOUR ↔ fiveHourResets、WEEK ↔ weekResets）；数组超限截断并标记。
 */
export function normalizeResetListResponse(data, { nowMs, offsetMs = CN_TIME_OFFSET_MS } = {}) {
  const payload = wrappedPayloadOf(data);
  const groups = [];
  let truncated = false;
  for (const group of [
    { resetType: 'FIVE_HOUR', records: payload.fiveHourResets },
    { resetType: 'WEEK', records: payload.weekResets },
  ]) {
    const rawRecords = Array.isArray(group.records) ? group.records : null;
    if (rawRecords && rawRecords.length > MAX_RESET_CARDS) truncated = true;
    const { cards, selected } = selectAvailableCards(rawRecords, nowMs, offsetMs);
    groups.push({
      resetType: group.resetType,
      available: cards.length,
      cards: cards.map(({ recordId, grantType, expireTime, expireAt }) => ({ recordId, grantType, expireTime, expireAt })),
      selected: selected
        ? { recordId: selected.recordId, grantType: selected.grantType, expireTime: selected.expireTime, expireAt: selected.expireAt }
        : null,
    });
  }
  return {
    lastFiveHourResetTime: lastUsedTextOf(payload.lastFiveHourResetTime),
    lastWeekResetTime: lastUsedTextOf(payload.lastWeekResetTime),
    groups,
    ...(truncated ? { truncated: true } : {}),
  };
}

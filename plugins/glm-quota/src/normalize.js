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
  FIVE_HOUR_WINDOW_MAX_MS,
  LIMIT_TYPE_FIVE_HOUR,
  LIMIT_TYPE_MCP,
  LIMIT_TYPE_WEEKLY,
  MAX_DISPLAY_LENGTH,
  MAX_LEVEL_LENGTH,
  MAX_LIMIT_ITEMS,
  MAX_MODEL_ITEMS,
  MAX_NAME_LENGTH,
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
 * 顺序：unit 分类码查表（UNIT_WINDOWS，待真实 Key 确认取值）→ 按重置时间距今的窗口长度 → 兜底 5 小时。
 * 5 小时窗口的重置距现在 ≤ 5 小时；周窗口 ≤ 7 天。周窗口临近重置时两者可能同时落在 5 小时内，
 * 由 rebalanceTokenWindows 做跨条目校正。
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
 * 仅在 unit 表为空、靠时间启发式时生效；unit 取值确认后查表优先，不再走到这里。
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

/*
 * 重置卡纯函数层（A-15 可用性判定、T-22 字段校验、A-19 时间串解析、T-20 use 响应分类）。
 * 零 DOM / 零网络依赖，可穷举单测（test-plan 约定 3）。
 * 时间串（expireTime / lastXxxResetTime）按原值显示、不做时区换算（A-19）；
 * 「是否过期 / 即将过期」按显式时区假设（cn 为 +08:00）与可注入时钟比较（T-22）。
 */
import {
  EXPIRING_SOON_MS,
  GRANT_TYPES,
  MAX_NAME_LENGTH,
  MAX_RESET_CARDS,
  RESET_USE_MESSAGES,
  TIME_PARAM_PATTERN,
} from './constants.js';

/** recordId（T-22）：number 安全整数 ≥0，或字符串 ^\d{1,18}$；其余视为不可识别。返回原类型值（T-19-5 不做隐式转换）。 */
export function validRecordId(value) {
  if (typeof value === 'number' && Number.isSafeInteger(value) && value >= 0) return value;
  if (typeof value === 'string' && /^\d{1,18}$/.test(value)) return value;
  return null;
}

/** grantType（T-22）：必须命中已知值表；未知视为不可识别。 */
export function validGrantType(value) {
  if (typeof value !== 'string') return null;
  return GRANT_TYPES.includes(value) ? value : null;
}

/**
 * 'YYYY-MM-DD HH:mm:ss' 解析（T-22：严格正则 + 日历有效回转校验，拒绝 13 月、2 月 30 日）。
 * offsetMs 为该时间串所属时区的固定偏移（cn = +08:00）。非法 → null（A-19：显示「—」，不可解析的卡不可用）。
 */
export function parseResetTimestamp(raw, offsetMs = 0) {
  if (typeof raw !== 'string' || !TIME_PARAM_PATTERN.test(raw)) return null;
  const match = /^(\d{4})-(\d{2})-(\d{2}) (\d{2}):(\d{2}):(\d{2})$/.exec(raw);
  if (!match) return null;
  const [, y, mo, d, h, mi, s] = match.map((part) => (part === undefined ? part : part));
  const year = Number(y);
  const month = Number(mo);
  const day = Number(d);
  const hour = Number(h);
  const minute = Number(mi);
  const second = Number(s);
  if (month < 1 || month > 12 || day < 1 || day > 31 || hour > 23 || minute > 59 || second > 59) return null;
  const utcMs = Date.UTC(year, month - 1, day, hour, minute, second);
  // 回转校验：按同一偏移还原各分量，必须与输入逐项一致（拒绝 2 月 30 日等无效日历值）。
  const back = new Date(utcMs);
  const pad = (value) => String(value).padStart(2, '0');
  const restored = `${back.getUTCFullYear()}-${pad(back.getUTCMonth() + 1)}-${pad(back.getUTCDate())} ${pad(back.getUTCHours())}:${pad(back.getUTCMinutes())}:${pad(back.getUTCSeconds())}`;
  if (restored !== raw) return null;
  return utcMs - offsetMs;
}

/** MM-DD HH:mm 显示文本：直接截取原值字符串（A-19 不做时区换算）；形状不符 → null。 */
export function expireDisplayText(raw) {
  if (typeof raw !== 'string' || !TIME_PARAM_PATTERN.test(raw)) return null;
  return raw.slice(5, 16);
}

/** 卡记录可用性（A-15 / T-22）：available 严格 === true、recordId / grantType 可识别、expireTime 可解析且未过期。 */
export function isCardAvailable(card, nowMs, offsetMs = 0) {
  if (!card || typeof card !== 'object' || Array.isArray(card)) return false;
  if (card.available !== true) return false;
  const recordId = validRecordId(card.recordId);
  const grantType = validGrantType(card.grantType);
  if (recordId === null || grantType === null) return false;
  const expireAt = parseResetTimestamp(card.expireTime, offsetMs);
  if (expireAt === null) return false;
  return expireAt > nowMs;
}

/**
 * 可用卡选取（A-15 / A-26）：过滤可用卡 → 按到期升序（最早在前，先过期先用；并列时保留列表原始顺序——稳定排序）；
 * 默认选中 = 最早过期的一张（= cards[0]）；无可用卡时 selected 为 null。
 * 返回 { cards: [...可用卡最小集，升序], selected }。
 */
export function selectAvailableCards(records, nowMs, offsetMs = 0) {
  const raw = Array.isArray(records) ? records.slice(0, MAX_RESET_CARDS) : [];
  const cards = [];
  const seen = new Set();
  for (const card of raw) {
    if (!isCardAvailable(card, nowMs, offsetMs)) continue;
    const recordId = validRecordId(card.recordId);
    // T-33-3：按规范键 String(recordId) 去重（与确认复核的 String 匹配、页面 String 查找同一口径）；
    // 同一标识（含 number / string 跨类型、grantType / expireTime 矛盾）只保留原始列表靠前者，available = 去重后张数。
    const key = String(recordId);
    if (seen.has(key)) continue;
    seen.add(key);
    const expireAt = parseResetTimestamp(card.expireTime, offsetMs);
    cards.push({
      recordId,
      grantType: validGrantType(card.grantType),
      expireTime: typeof card.expireTime === 'string' ? card.expireTime : '',
      expireAt,
    });
  }
  cards.sort((a, b) => a.expireAt - b.expireAt); // 升序（ES2019 稳定排序：并列的保持原始顺序）
  const selected = cards.length > 0 ? cards[0] : null;
  return { cards, selected };
}

/** 原值行文本（A-19）：缺失 → null（页面显示「尚未使用过」）；存在但形状不符 → '—'。 */
export function lastUsedTextOf(raw) {
  if (raw === undefined || raw === null || raw === '') return null;
  return TIME_PARAM_PATTERN.test(typeof raw === 'string' ? raw : '') ? raw : '—';
}

/** 名称回退链（01 §3.3）：cn 取 mcpName → mcpNameI18n → mcpCode；intl 先 mcpNameI18n。控制字符清理 + ≤128（T-22）。 */
export function pickMcpName(item, region) {
  const candidates = region === 'intl'
    ? [item?.mcpNameI18n, item?.mcpName, item?.mcpCode]
    : [item?.mcpName, item?.mcpNameI18n, item?.mcpCode];
  for (const candidate of candidates) {
    if (typeof candidate === 'string') {
      const cleaned = candidate.replace(/[\u0000-\u001f\u007f]/g, ' ').trim();
      if (cleaned) return cleaned.slice(0, MAX_NAME_LENGTH);
    }
  }
  return null;
}

/**
 * use 出站响应 → 结果类别（T-20；口径按安全终审 A1 / 返工 R2）。输入只允许 { httpStatus, code, success, kind }
 * （kind ∈ timeout | network_denied | host_error | parse_failed | bad_shape）；调用方不得把响应体原文传入本函数。
 * 映射表（03-dev §4 / §12 登记）：
 *   - 结果未知 `unknown`（进入待刷新门禁，文案不提示重试）：
 *       kind 超时 / 网络中断 / 宿主拒绝 / 响应不可解析 / 形状异常；
 *       5xx（网关可能在后端已提交之后才返回，不能证明卡未消耗）、1xx / 3xx / 无效状态；
 *       2xx 已解析但信号不足或矛盾——缺 code 或 success、code 非整数、success 非 boolean、
 *       code ≠ 200 而 success === true。
 *   - 明确失败（不置门禁）：401 / 403 → auth；429 → rate_limit；其余 4xx → business（提交前拒绝）；
 *       2xx 且形状可读的规范业务失败 → business（success === false，或 code 为整数且 ≠ 200 且 success 不为 true）。
 *   - 成功 `success`：2xx 且 code === 200 && success === true（严格相等，T-20-1）。
 */
export function classifyUseOutcome({ httpStatus = null, code = null, success = null, kind = '' } = {}) {
  if (
    kind === 'timeout' || kind === 'network_denied' || kind === 'host_error'
    || kind === 'parse_failed' || kind === 'bad_shape'
  ) {
    return 'unknown';
  }
  const status = Number.isInteger(httpStatus) ? httpStatus : null;
  if (status !== null && (status < 200 || status > 299)) {
    if (status >= 400 && status <= 499) {
      if (status === 401 || status === 403) return 'auth';
      if (status === 429) return 'rate_limit';
      return 'business';
    }
    return 'unknown'; // 5xx / 3xx / 1xx / 0（宿主未给出有效状态）：结果未知
  }
  if (code === 200 && success === true) return 'success';
  if (success === false) return 'business'; // 显式失败信号
  if (Number.isInteger(code) && code !== 200 && success !== true) return 'business'; // 规范业务码失败且信号一致
  return 'unknown';
}

/** 结果类别 → 固定文案（T-20-3；上游错误原文任何地方不出现）。 */
export function useMessageOf(outcome, resetType) {
  if (outcome === 'success') {
    return resetType === 'WEEK' ? RESET_USE_MESSAGES.successWeek : RESET_USE_MESSAGES.success5h;
  }
  return RESET_USE_MESSAGES[outcome] || RESET_USE_MESSAGES.unknown;
}

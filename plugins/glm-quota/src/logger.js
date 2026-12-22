/*
 * 日志封装（安全红线 T-02）：
 * - src 内不使用控制台输出；一切日志只经本模块。
 * - message 只用常量模板；meta 走字段白名单过滤（未知键丢弃，值只允许 number / boolean / 枚举字符串）。
 * - 不记录 config、Key、请求头、URL / query、响应体、上游 message。
 * - 守卫（T-02-5）：序列化后若包含当前 Key 字面量，丢弃该条并写一条不含任何动态值的固定告警。
 * - 写入失败 / 拒绝一律吞掉：日志不影响主流程，也不会因未处理拒绝退出进程。
 */
const ALLOWED_META_KEYS = new Set([
  'endpoint',
  'region',
  'httpStatus',
  'category',
  'cacheHit',
  'durationMs',
  'count',
  'throttled',
  'reason',
  'generation',
  'version',
  // T-27-1：写路径新增两个枚举键（使用日志只含窗口类型与结果类别）；卡记录标识 / 请求幂等键 / 账号标识键不在白名单，无法被写入。
  'resetType',
  'outcome',
]);
const ALLOWED_ENDPOINTS = new Set(['quota_limit', 'reset_list', 'activity', 'detail_model', 'detail_mcp']);
const ALLOWED_REASONS = new Set(['manual', 'auto', 'page_enter', 'reset_reached', 'block_retry']);
const ALLOWED_CATEGORIES = new Set(['auth', 'rate_limit', 'upstream', 'network', 'format']);
const ALLOWED_RESET_TYPES = new Set(['FIVE_HOUR', 'WEEK']);
const ALLOWED_OUTCOMES = new Set(['success', 'card_unavailable', 'in_progress', 'pending_refresh', 'business', 'auth', 'rate_limit', 'unknown']); // R2：写路径无 upstream 类别
const ENUM_FIELDS = {
  endpoint: ALLOWED_ENDPOINTS,
  region: new Set(['cn', 'intl']),
  reason: ALLOWED_REASONS,
  category: ALLOWED_CATEGORIES,
  resetType: ALLOWED_RESET_TYPES,
  outcome: ALLOWED_OUTCOMES,
};

/** 白名单过滤 meta：未知键丢弃；字符串只放行枚举（version 例外：去控制字符限长）。 */
export function filterMeta(meta) {
  if (!meta || typeof meta !== 'object' || Array.isArray(meta)) return undefined;
  const out = {};
  for (const [key, value] of Object.entries(meta)) {
    if (!ALLOWED_META_KEYS.has(key)) continue;
    if (ENUM_FIELDS[key]) {
      if (typeof value === 'string' && ENUM_FIELDS[key].has(value)) out[key] = value;
      continue;
    }
    if (key === 'version') {
      if (typeof value === 'string') out[key] = value.replace(/[\u0000-\u001f\u007f]/g, '').slice(0, 32);
      continue;
    }
    if (typeof value === 'number' && Number.isFinite(value)) out[key] = value;
    else if (typeof value === 'boolean') out[key] = value;
  }
  return Object.keys(out).length > 0 ? out : undefined;
}

/** 日志载荷是否携带 Key 字面量（T-02-5 守卫）。 */
export function payloadContainsSecret(serialized, apiKey) {
  if (typeof apiKey !== 'string' || apiKey.length < 8) return false;
  return typeof serialized === 'string' && serialized.includes(apiKey);
}

export function createLogger(host, options = {}) {
  const getApiKey = typeof options.getApiKey === 'function' ? options.getApiKey : () => '';

  function safeWrite(entry) {
    try {
      const result = host.log.write(entry);
      if (result && typeof result.then === 'function') result.catch(() => {});
    } catch {
      /* 日志失败不影响主流程 */
    }
  }

  function write(level, message, meta) {
    if (typeof message !== 'string') return;
    const filtered = filterMeta(meta);
    const entry = { level, message: message.slice(0, 500) };
    if (filtered) entry.meta = filtered;
    let serialized;
    try {
      serialized = JSON.stringify(entry);
    } catch {
      return;
    }
    if (payloadContainsSecret(serialized, getApiKey())) {
      safeWrite({ level: 'warn', message: 'log payload dropped by secret guard' });
      return;
    }
    if (serialized.length > 4096) return;
    safeWrite(entry);
  }

  return {
    info: (message, meta) => write('info', message, meta),
    warn: (message, meta) => write('warn', message, meta),
    error: (message, meta) => write('error', message, meta),
  };
}

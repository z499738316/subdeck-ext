/* 对话路径错误分类：上游错误包络下探（顶层 / error.data / data；数字与字符串 code 双态）与业务码归类。
 * 口径：prep/upstream-chat-protocol.md §4.6；未知码如实归 error，不猜测语义。
 */

function isPlainObject(value) {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

/** 递归下探取业务码（深度 ≤4）；数字与字符串双态，统一返回字符串。 */
export function envelopeCodeOf(envelope, depth = 0) {
  if (!isPlainObject(envelope) || depth > 4) return undefined;
  if (envelope.code !== undefined && envelope.code !== null) {
    const text = String(envelope.code).trim();
    if (text) return text;
  }
  if (isPlainObject(envelope.error)) {
    const nested = envelopeCodeOf(envelope.error, depth + 1);
    if (nested !== undefined) return nested;
  }
  if (isPlainObject(envelope.data)) {
    const nested = envelopeCodeOf(envelope.data, depth + 1);
    if (nested !== undefined) return nested;
  }
  if (isPlainObject(envelope.response)) {
    const nested = envelopeCodeOf(envelope.response, depth + 1);
    if (nested !== undefined) return nested;
  }
  return undefined;
}

/** 递归取错误文案（只用于内部归类，不对外输出）。 */
export function envelopeMessageOf(envelope, depth = 0) {
  if (!isPlainObject(envelope) || depth > 4) return '';
  if (typeof envelope.msg === 'string' && envelope.msg) return envelope.msg;
  if (typeof envelope.message === 'string' && envelope.message) return envelope.message;
  for (const key of ['error', 'data', 'response']) {
    if (isPlainObject(envelope[key])) {
      const nested = envelopeMessageOf(envelope[key], depth + 1);
      if (nested) return nested;
    }
  }
  return '';
}

const MODERATION_CODES = new Set(['11128']);
const QUOTA_WINDOW_CODES = new Set(['6004']);
const QUOTA_CODES = new Set(['14018', '402']);
const RESTRICTED_CODES = new Set(['11140']);
const CLIENT_ERROR_CODES = new Set(['11101', '11102', '11115', '11133', '11135']);

const QUOTA_WORDS = ['insufficient_quota', 'quota exceeded', 'credits exhausted', '余额不足', '额度耗尽', '额度已用尽', '额度已用完', '积分不足'];
const RATE_WORDS = ['超出频率限制', 'rate limit', 'too many requests', '请求过于频繁'];
const AUTH_WORDS = ['invalid token', 'invalid_token', 'login expired', 'session expired', 'session not found', 'offline user session', 'unauthorized', 'authentication', 'token expired', '登录过期', '未登录'];
const RESTRICTED_WORDS = ['restricted', 'forbidden', 'access denied', '风控', '账号受限', '封禁'];
const MODERATION_WORDS = ['content moderation', 'moderation', '内容审核', 'content_filter', '内容违规'];
const CLIENT_ERROR_WORDS = ['invalid image_url content', 'invalid_image_data', 'replace the image', 'model_param_invalid', 'unsupported content type'];
const IMAGE_REJECTION_WORDS = ['invalid image_url content', 'invalid_image_data', 'replace the image'];

/** 图片请求被上游拒绝的信号（业务码 11135 / 图片格式或数据错误文案）；配合 hasImages 用于对外错误文案。 */
export function isImageRejectionSignal(codeText = '', message = '') {
  const code = String(codeText ?? '').trim();
  const text = String(message ?? '').toLowerCase();
  if (code === '11135') return true;
  return IMAGE_REJECTION_WORDS.some((word) => text.includes(word));
}

/**
 * 上游信号 → 内部类别（与 scheduler OUTCOMES 同名）。
 * 顺序：moderation → quota_window → quota → restricted → auth → 429 → client_error(码) → 5xx → transport → 4xx client_error → error
 */
export function classifyChatSignal({ status = 0, codeText = '', message = '', transport = false } = {}) {
  const code = String(codeText ?? '').trim();
  const text = String(message ?? '').toLowerCase();
  if (MODERATION_CODES.has(code) || MODERATION_WORDS.some((word) => text.includes(word))) return 'moderation';
  if (QUOTA_WINDOW_CODES.has(code) || RATE_WORDS.some((word) => text.includes(word))) return 'quota_window';
  if (QUOTA_CODES.has(code) || status === 402 || status === 412 || QUOTA_WORDS.some((word) => text.includes(word))) return 'quota';
  if (RESTRICTED_CODES.has(code) || (status === 403 && RESTRICTED_WORDS.some((word) => text.includes(word)))) return 'restricted';
  if (status === 401 || AUTH_WORDS.some((word) => text.includes(word))) return 'auth';
  // 裸 429（无 6004）→ temporary（短冷却，retry-after 优先；与 scheduler 429 口径一致）；6004 → quota_window
  if (status === 429) return 'temporary';
  if (CLIENT_ERROR_CODES.has(code) || CLIENT_ERROR_WORDS.some((word) => text.includes(word))) return 'client_error';
  if (status >= 500) return 'error';
  if (transport || status === 0) return 'transport';
  if (status >= 400) return 'client_error';
  return 'error';
}

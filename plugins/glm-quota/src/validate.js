/*
 * 上游原始值校验（安全红线 T-06，纯函数，可穷举单测）：
 * - 只接受明确的类型与范围；不合法一律返回 null/undefined（调用方置「—」或忽略）。
 * - 不做隐式 Number() 转换；百分比类只接受 number（真实接口若为数字字符串，在已声明字段上做一次严格正则转换）。
 * - 不对上游对象做 spread/Object.assign 合并；输出由白名单字段逐个构造。
 */
import {
  API_KEY_MAX_LENGTH,
  API_KEY_PATTERN,
  MAX_LEVEL_LENGTH,
  MAX_LIMIT_ITEMS,
  MAX_MODEL_ITEMS,
  MAX_NAME_LENGTH,
  MAX_RESPONSE_BYTES,
  MAX_TOOL_ITEMS,
  MAX_UNIT_LENGTH,
  MAX_USAGE_DETAILS,
  TS_MAX_FUTURE_MS,
  TS_MIN_PAST_MS,
} from './constants.js';

export function isPlainObject(value) {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

/** 数值：只接受有限 number；可选范围钳制判断（越界返回 null，不钳位伪装）。 */
export function finiteNumber(value, { min = -Infinity, max = Infinity } = {}) {
  if (typeof value !== 'number' || !Number.isFinite(value)) return null;
  if (value < min || value > max) return null;
  return value;
}

/** 安全整数（用于 tokens / 调用次数 / 业务码）：超出 ±2^53−1 的值不精确，按非法处理（显示「—」）。 */
export function finiteInteger(value, { min = -Infinity, max = Infinity } = {}) {
  const num = finiteNumber(value, { min, max });
  return num !== null && Number.isSafeInteger(num) ? num : null;
}

/**
 * 百分比：只接受 0–100 的 number；兼容唯一已声明场景——数字字符串的一次严格正则转换。
 * 越界或非数值返回 null（显示「—」，不钳位伪装）。
 */
export function percentage(value) {
  if (typeof value === 'number') return finiteNumber(value, { min: 0, max: 100 });
  if (typeof value === 'string' && /^\d{1,3}(\.\d{1,15})?$/.test(value)) {
    const num = Number(value);
    return Number.isFinite(num) && num >= 0 && num <= 100 ? num : null;
  }
  return null;
}

/**
 * 时间戳（Unix ms）：安全整数且落在 [now-24h, now+400d]；否则 null（不显示倒计时、不触发归零刷新）。
 * 兼容唯一已声明场景——数字字符串（接口偶见字符串时间戳）。
 */
export function timestamp(value, nowMs) {
  let num = null;
  if (typeof value === 'number' && Number.isFinite(value)) num = value;
  else if (typeof value === 'string' && /^-?\d{1,16}$/.test(value)) num = Number(value);
  if (num === null || !Number.isSafeInteger(num)) return null;
  const base = Number.isFinite(nowMs) ? nowMs : Date.now();
  if (num < base - TS_MIN_PAST_MS) return null;
  if (num > base + TS_MAX_FUTURE_MS) return null;
  return num;
}

/** 字符串：去控制字符、限长截断；非 string 返回 null。 */
export function safeString(value, maxLength) {
  if (typeof value !== 'string') return null;
  const cleaned = value.replace(/[\u0000-\u001f\u007f]/g, ' ').trim();
  if (!cleaned) return null;
  return cleaned.slice(0, maxLength);
}

/** 出站 Key 校验（T-01-4）：trim 后非空、≤512、可见 ASCII 无空白/控制字符；不合规返回 null（不出站）。 */
export function normalizeApiKey(raw) {
  if (typeof raw !== 'string') return null;
  const key = raw.trim();
  if (!key || key.length > API_KEY_MAX_LENGTH) return null;
  if (!API_KEY_PATTERN.test(key)) return null;
  return key;
}

/** Key 是否含控制字符/空白（诊断用；不返回原文）。 */
export function apiKeyLooksInvalid(raw) {
  return normalizeApiKey(raw) === null;
}

/** 原型污染键守卫（T-06）：只对读取到的对象浅查。 */
export function hasDangerousKey(value) {
  if (!isPlainObject(value)) return false;
  return Object.keys(value).some(
    (key) => key === '__proto__' || key === 'constructor' || key === 'prototype',
  );
}

/** 响应体量级守卫（T-06-1）：string 且 ≤ 上限。 */
export function bodyWithinLimit(body) {
  if (typeof body !== 'string') return false;
  return Buffer.byteLength(body, 'utf8') <= MAX_RESPONSE_BYTES;
}

export {
  MAX_LEVEL_LENGTH,
  MAX_LIMIT_ITEMS,
  MAX_MODEL_ITEMS,
  MAX_NAME_LENGTH,
  MAX_TOOL_ITEMS,
  MAX_UNIT_LENGTH,
  MAX_USAGE_DETAILS,
};

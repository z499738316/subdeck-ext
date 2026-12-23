/*
 * 出站适配层（安全红线 T-01 / T-03 / T-19 / T-21 / T-26）：
 * - 主机名只来自 constants.REGION_HOSTS 冻结映射表；region 查表未命中不出站。
 * - URL = https + 常量主机 + 常量路径 + 常量 query 规则；query 白名单（T-21-2），非法值丢弃不拼接。
 * - 时间参数按 Asia/Shanghai（+08:00）显式生成、不依赖进程本地时区（裁决 2）；endTime 恒为当前时刻。
 * - 方法来自 ENDPOINT_METHODS 冻结表（T-19-1）；4 条 GET 无 body；POST 只可能是 resetUse 一条常量路径、无 query。
 * - buildUpstreamUrl 拒绝为非 cn 主机构造 use 的 URL（T-19-2 / T-26-2 纵深防御）。
 * - 请求头恰为 authorization（Key 原值，无 Bearer 前缀）+ 常量头；Key 不合规零出站。
 * - 非 2xx 响应体不保留不透传：只提取整数业务码；2xx 解析失败 / 非 JSON / 结构不符 → format（GET）。
 * - 传输函数可注入（test-plan 约定 1）：测试用进程内替身，不访问外网。
 */
import {
  CN_TIME_OFFSET_MS,
  ENDPOINT_METHODS,
  ENDPOINT_PATHS,
  ENDPOINT_QUERY_RULES,
  MAX_USE_BODY_BYTES,
  REGION_HOSTS,
  REQUEST_HEADERS,
  RESET_USE_TIMEOUT_MS,
  TIME_PARAM_PATTERN,
  UPSTREAM_TIMEOUT_MS,
} from './constants.js';
import { classifyHostError, classifyUpstreamFailure, UpstreamError } from './errors.js';
import { bodyWithinLimit, hasDangerousKey, isPlainObject, normalizeApiKey } from './validate.js';

/** 区服查表得主机；未命中返回 null（绝不出站、绝不拼接主机名）。 */
export function hostOfRegion(region) {
  const key = typeof region === 'string' ? region : '';
  return Object.hasOwn(REGION_HOSTS, key) ? REGION_HOSTS[key] : null;
}

/**
 * 时间参数（裁决 2）：YYYY-MM-DD HH:mm:ss 按 Asia/Shanghai（UTC+8）显式生成——
 * 用 UTC 分量 + 固定偏移换算，不读进程本地时区。时间串只由后端窗口函数给出的毫秒值格式化（0.3.0：预设档 endTime = 当前时刻；
 * 自选且止日早于今天时 endTime = 止日 23:59:59，由 src/ranges.js 生成毫秒值，此处只格式化）。
 */
export function formatWindowParam(ms, offsetMs = CN_TIME_OFFSET_MS) {
  const time = Number(ms);
  if (!Number.isFinite(time)) return null;
  const shifted = new Date(time + offsetMs);
  if (Number.isNaN(shifted.getTime())) return null;
  const pad = (value) => String(value).padStart(2, '0');
  return (
    `${shifted.getUTCFullYear()}-${pad(shifted.getUTCMonth() + 1)}-${pad(shifted.getUTCDate())} ` +
    `${pad(shifted.getUTCHours())}:${pad(shifted.getUTCMinutes())}:${pad(shifted.getUTCSeconds())}`
  );
}

/** 上海（+08:00）时区的「今天」00:00:00 起点毫秒；daysBack = 今天往回的天数（含今天：近 7 天窗口 → 6）。 */
export function shanghaiDayStart(nowMs, daysBack, offsetMs = CN_TIME_OFFSET_MS) {
  const time = Number(nowMs);
  if (!Number.isFinite(time) || !Number.isInteger(daysBack) || daysBack < 0) return null;
  const shifted = new Date(time + offsetMs);
  const dayStartShifted = Date.UTC(
    shifted.getUTCFullYear(),
    shifted.getUTCMonth(),
    shifted.getUTCDate(),
  );
  return dayStartShifted - offsetMs - daysBack * 86_400_000;
}

/**
 * 构造常量端点之一的 URL（T-21）。
 * query 按 ENDPOINT_QUERY_RULES 白名单逐键校验：时间参数匹配正则、常量键精确相等、枚举键命中枚举表；
 * 非法值丢弃、不拼接、不透传。POST 端点（resetUse）无 query；非 cn 主机拒绝构造 use 的 URL（T-26-2）。
 */
export function buildUpstreamUrl(region, endpoint, query = {}) {
  const host = hostOfRegion(region);
  const path = Object.hasOwn(ENDPOINT_PATHS, endpoint) ? ENDPOINT_PATHS[endpoint] : null;
  if (!host || !path) return null;
  if (endpoint === 'resetUse' && region !== 'cn') return null; // T-19-2 / T-26-2：intl 写请求不出站
  const rules = Object.hasOwn(ENDPOINT_QUERY_RULES, endpoint) ? ENDPOINT_QUERY_RULES[endpoint] : null;
  if (!rules) return null;
  const parts = [];
  for (const [key, rule] of rules) {
    const value = isPlainObject(query) ? query[key] : undefined;
    if (rule === 'time') {
      if (typeof value === 'string' && TIME_PARAM_PATTERN.test(value)) {
        parts.push(`${key}=${encodeURIComponent(value)}`);
      }
      continue;
    }
    if (rule && typeof rule === 'object' && Object.hasOwn(rule, 'const')) {
      if (value === rule.const) parts.push(`${key}=${encodeURIComponent(rule.const)}`);
      continue;
    }
    if (rule && typeof rule === 'object' && Object.hasOwn(rule, 'enum') && Array.isArray(rule.enum)) {
      if (typeof value === 'string' && rule.enum.includes(value)) {
        parts.push(`${key}=${encodeURIComponent(value)}`);
      }
      continue;
    }
  }
  return `https://${host}${path}${parts.length ? `?${parts.join('&')}` : ''}`;
}

/** 常量出站头（Key 由调用方保证已合规；authorization = Key 原值）。 */
export function buildUpstreamHeaders(apiKey) {
  return {
    authorization: apiKey,
    accept: REQUEST_HEADERS.accept,
    'accept-language': REQUEST_HEADERS['accept-language'],
    'content-type': REQUEST_HEADERS['content-type'],
  };
}

/** 业务码提取：仅整数或 ^\d{1,8}$（T-03-1）；其余 null。不保留 payload。 */
export function businessCodeOf(payload) {
  if (!payload || typeof payload !== 'object') return null;
  const code = Object.hasOwn(payload, 'code') ? payload.code : payload?.status;
  if (typeof code === 'number' && Number.isInteger(code)) return code;
  if (typeof code === 'string' && /^\d{1,8}$/.test(code)) return Number(code);
  return null;
}

function methodOf(endpoint) {
  return Object.hasOwn(ENDPOINT_METHODS, endpoint) ? ENDPOINT_METHODS[endpoint] : 'GET';
}

function clampTimeout(timeoutMs, fallback) {
  return Number.isFinite(timeoutMs)
    ? Math.min(30000, Math.max(100, Math.trunc(timeoutMs)))
    : fallback;
}

/**
 * 单端点出站查询，返回解析后的 JSON 对象；失败抛 UpstreamError（category ∈ AC-05 五类）。
 * method 来自 ENDPOINT_METHODS 冻结表（调用方不可传）；body 仅 POST 端点允许、由插件自己序列化（T-19）。
 * httpRequest: (req) => Promise<{ status, headers, body }>（默认 host.http.request）。
 */
export async function fetchUpstreamEndpoint({
  region,
  endpoint,
  query,
  apiKey,
  httpRequest,
  timeoutMs,
  body,
}) {
  const url = buildUpstreamUrl(region, endpoint, query);
  const key = normalizeApiKey(apiKey);
  if (!url || !key) throw new UpstreamError('auth'); // 区服 / 端点 / Key 不合规：不出站（纵深防御）
  const method = methodOf(endpoint);
  const request = {
    url,
    method,
    headers: buildUpstreamHeaders(key),
    timeoutMs: clampTimeout(timeoutMs, method === 'POST' ? RESET_USE_TIMEOUT_MS : UPSTREAM_TIMEOUT_MS),
  };
  if (method === 'POST') {
    if (typeof body !== 'string' || body.length === 0) throw new UpstreamError('format');
    request.body = body; // T-19-3：body 由插件用固定键序序列化（调用方已做过量与字段校验）
  }
  let response;
  try {
    response = await httpRequest(request);
  } catch (error) {
    // 宿主错误只按 error.code 分类，不透传 message / 堆栈。
    throw new UpstreamError(classifyHostError(error));
  }
  const status = typeof response?.status === 'number' ? response.status : 0;
  const rawBody = typeof response?.body === 'string' ? response.body : '';
  if (status < 200 || status > 299) {
    // T-03：非 2xx 响应体不保留、不记录；只为分类提取一个整数业务码后即丢弃。
    let businessCode = null;
    if (bodyWithinLimit(rawBody)) {
      try {
        const parsed = JSON.parse(rawBody);
        if (parsed && typeof parsed === 'object' && !hasDangerousKey(parsed)) businessCode = businessCodeOf(parsed);
      } catch {
        businessCode = null; // HTML 验证页 / WAF 页等：直接丢弃
      }
    }
    throw new UpstreamError(classifyUpstreamFailure({ httpStatus: status, businessCode }) || 'upstream');
  }
  if (!bodyWithinLimit(rawBody)) throw new UpstreamError('format'); // T-06-1：体量超限按格式变化处理
  const contentType = String(response?.headers?.['content-type'] || '').toLowerCase();
  if (contentType && !contentType.includes('json')) throw new UpstreamError('format'); // T-03-3
  let data;
  try {
    data = JSON.parse(rawBody);
  } catch {
    throw new UpstreamError('format');
  }
  if (!data || typeof data !== 'object' || Array.isArray(data) || hasDangerousKey(data)) {
    throw new UpstreamError('format');
  }
  const dataObject = isPlainObject(data) ? data : null;
  const businessCode = businessCodeOf(data);
  // HTTP 2xx 时只在响应「明确表示失败」才判失败：success === false，或带非成功业务码且没有可用的 data 载荷。
  // （监控接口的成功响应是否携带业务码、取值几何未经真实 Key 确认，不能把陌生成功码误判为失败。）
  const explicitlyFailed = dataObject !== null
    && (data.success === false
      || (businessCode !== null && businessCode !== 0 && businessCode !== 200 && !isPlainObject(dataObject.data)));
  if (explicitlyFailed) {
    throw new UpstreamError(classifyUpstreamFailure({ httpStatus: status, businessCode }) || 'upstream');
  }
  return { ok: true, data };
}

const windowQuery = (windowStartMs, windowEndMs) => ({
  startTime: formatWindowParam(windowStartMs),
  endTime: formatWindowParam(windowEndMs),
});

/**
 * use 写请求（唯一 POST 出站；T-19 / T-20）：
 * - 方法 / 路径只来自常量表；非 cn 主机不出站（T-19-2）；body 恰五字段、固定键序、≤1 KiB（T-19-4）。
 * - 响应不走 GET 的宽松成功判定（T-20-1：成功 = code === 200 && success === true 严格相等，由调用方分类）：
 *   返回结构化结果 { kind, ... }——kind ∈ parsed（2xx 且已解析）| parse_failed（2xx 但不可解析）| http（非 2xx）。
 *   除 code / success 两个字段外不投影任何内容（T-20-5）；响应体不进错误对象。
 * - 宿主抛错照旧抛 UpstreamError（kind ∈ timeout / network_denied / host_error → 调用方按「结果未知」分类）。
 */
export async function requestResetUse({ region, apiKey, resetType, recordId, grantType, requestId, httpRequest, timeoutMs }) {
  const url = buildUpstreamUrl(region, 'resetUse');
  const key = normalizeApiKey(apiKey);
  if (!url || !key) throw new UpstreamError('auth'); // 区服 / Key 不合规：不出站（T-26-2 纵深防御）
  const payload = { targetType: 'PERSONAL', resetType, recordId, grantType, requestId };
  const body = JSON.stringify(payload);
  if (Buffer.byteLength(body, 'utf8') > MAX_USE_BODY_BYTES) throw new UpstreamError('format'); // T-19-4：超限视为数据异常、不出站
  let response;
  try {
    response = await httpRequest({
      url,
      method: ENDPOINT_METHODS.resetUse,
      headers: buildUpstreamHeaders(key),
      body,
      timeoutMs: clampTimeout(timeoutMs, RESET_USE_TIMEOUT_MS),
    });
  } catch (error) {
    throw new UpstreamError(classifyHostError(error));
  }
  const status = typeof response?.status === 'number' ? response.status : 0;
  const rawBody = typeof response?.body === 'string' ? response.body : '';
  if (status < 200 || status > 299) {
    // T-03：非 2xx 响应体不保留；只为分类提取整数业务码后即丢弃。
    let businessCode = null;
    if (bodyWithinLimit(rawBody)) {
      try {
        const parsed = JSON.parse(rawBody);
        if (parsed && typeof parsed === 'object' && !hasDangerousKey(parsed)) businessCode = businessCodeOf(parsed);
      } catch {
        businessCode = null;
      }
    }
    return { kind: 'http', status, businessCode };
  }
  if (!bodyWithinLimit(rawBody)) return { kind: 'parse_failed' };
  const contentType = String(response?.headers?.['content-type'] || '').toLowerCase();
  if (contentType && !contentType.includes('json')) return { kind: 'parse_failed' }; // T-20-4：不可解析 = 结果未知
  let data;
  try {
    data = JSON.parse(rawBody);
  } catch {
    return { kind: 'parse_failed' };
  }
  if (!data || typeof data !== 'object' || Array.isArray(data) || hasDangerousKey(data)) return { kind: 'parse_failed' };
  return { kind: 'parsed', data: { code: data.code, success: data.success } }; // 仅投影分类所需两字段（T-20-5）
}

/**
 * 出站客户端（T-19-1：方法来自常量方法表；每轮每端点恰 1 次；节流与合并由调用方负责）。
 * fetchUsageDetail 同一路径按 usageType ∈ {MODEL, MCP} 各调一次（AC-16-1 ④⑤）。
 * useResetCard：恰 1 次 POST（postOnce，零重放由调用方保证）；结果由 requestResetUse 结构化返回。
 */
export function createUpstreamClient({ httpRequest, timeoutMs }) {
  const call = (region, endpoint, query, apiKey, extra = {}) =>
    fetchUpstreamEndpoint({ region, endpoint, query, apiKey, httpRequest, timeoutMs, ...extra });
  return {
    fetchQuotaLimit: (region, apiKey) => call(region, 'quotaLimit', {}, apiKey),
    fetchResetList: (region, apiKey) => call(region, 'resetList', { targetType: 'PERSONAL' }, apiKey),
    fetchActivity: (region, apiKey, windowStartMs, windowEndMs) =>
      call(region, 'activity', { ...windowQuery(windowStartMs, windowEndMs), type: '1' }, apiKey),
    fetchUsageDetail: (region, apiKey, usageType, windowStartMs, windowEndMs) =>
      call(region, 'usageDetail', { ...windowQuery(windowStartMs, windowEndMs), type: '1', usageType }, apiKey),
    useResetCard: ({ region, apiKey, resetType, recordId, grantType, requestId }) =>
      requestResetUse({ region, apiKey, resetType, recordId, grantType, requestId, httpRequest, timeoutMs }),
  };
}

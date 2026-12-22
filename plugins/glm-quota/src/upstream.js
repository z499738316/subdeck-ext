/*
 * 出站适配层（安全红线 T-01 / T-03）：
 * - 主机名只来自 constants.REGION_HOSTS 冻结映射表；region 查表未命中不出站。
 * - URL = https + 常量主机 + 常量路径 + 插件自己生成的时间参数；固定 GET、无 body、显式 timeoutMs。
 * - 请求头恰为 authorization（Key 原值，无 Bearer 前缀）+ 常量头；Key 不合规零出站。
 * - 非 2xx 响应体不保留不透传：只提取整数业务码；2xx 解析失败 / 非 JSON / 结构不符 → format。
 * - 传输函数可注入（test-plan 约定 1）：测试用进程内替身，不访问外网。
 */
import {
  ENDPOINT_PATHS,
  REGION_HOSTS,
  REQUEST_HEADERS,
  UPSTREAM_TIMEOUT_MS,
} from './constants.js';
import { classifyHostError, classifyUpstreamFailure, UpstreamError } from './errors.js';
import { bodyWithinLimit, hasDangerousKey, isPlainObject, normalizeApiKey } from './validate.js';

/** 区服查表得主机；未命中返回 null（绝不出站、绝不拼接主机名）。 */
export function hostOfRegion(region) {
  const key = typeof region === 'string' ? region : '';
  return Object.hasOwn(REGION_HOSTS, key) ? REGION_HOSTS[key] : null;
}

/** 24h 统计窗口时间参数：YYYY-MM-DD HH:mm:ss（进程本地时区；真实接口时区表现待 AC-08 ⑤ 确认）。 */
export function formatWindowParam(ms) {
  const date = new Date(ms);
  if (Number.isNaN(date.getTime())) return null;
  const pad = (value) => String(value).padStart(2, '0');
  return (
    `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ` +
    `${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}`
  );
}

/**
 * 构造三条常量端点之一的 URL。
 * query 只接受 startTime / endTime 两个键、值必须是时间串格式；空格编码为 %20。
 */
export function buildUpstreamUrl(region, endpoint, query = {}) {
  const host = hostOfRegion(region);
  const path = Object.hasOwn(ENDPOINT_PATHS, endpoint) ? ENDPOINT_PATHS[endpoint] : null;
  if (!host || !path) return null;
  const TIME_PARAM = /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/;
  const parts = [];
  for (const key of ['startTime', 'endTime']) {
    const value = query[key];
    if (typeof value === 'string' && TIME_PARAM.test(value)) {
      parts.push(`${key}=${encodeURIComponent(value)}`);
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

/**
 * 单端点出站查询，返回解析后的 JSON 对象；失败抛 UpstreamError（category ∈ AC-05 五类）。
 * httpRequest: (req) => Promise<{ status, headers, body }>（默认 host.http.request）。
 */
export async function fetchUpstreamEndpoint({ region, endpoint, query, apiKey, httpRequest, timeoutMs }) {
  const url = buildUpstreamUrl(region, endpoint, query);
  const key = normalizeApiKey(apiKey);
  if (!url || !key) throw new UpstreamError('auth'); // 区服 / 端点 / Key 不合规：不出站（纵深防御）
  const ms = Number.isFinite(timeoutMs)
    ? Math.min(30000, Math.max(100, Math.trunc(timeoutMs)))
    : UPSTREAM_TIMEOUT_MS;
  let response;
  try {
    response = await httpRequest({
      url,
      method: 'GET',
      headers: buildUpstreamHeaders(key),
      timeoutMs: ms,
    });
  } catch (error) {
    // 宿主错误只按 error.code 分类，不透传 message / 堆栈。
    throw new UpstreamError(classifyHostError(error));
  }
  const status = typeof response?.status === 'number' ? response.status : 0;
  const body = typeof response?.body === 'string' ? response.body : '';
  if (status < 200 || status > 299) {
    // T-03：非 2xx 响应体不保留、不记录；只为分类提取一个整数业务码后即丢弃。
    let businessCode = null;
    if (bodyWithinLimit(body)) {
      try {
        const parsed = JSON.parse(body);
        if (parsed && typeof parsed === 'object' && !hasDangerousKey(parsed)) businessCode = businessCodeOf(parsed);
      } catch {
        businessCode = null; // HTML 验证页 / WAF 页等：直接丢弃
      }
    }
    throw new UpstreamError(classifyUpstreamFailure({ httpStatus: status, businessCode }) || 'upstream');
  }
  if (!bodyWithinLimit(body)) throw new UpstreamError('format'); // T-06-1：体量超限按格式变化处理
  const contentType = String(response?.headers?.['content-type'] || '').toLowerCase();
  if (contentType && !contentType.includes('json')) throw new UpstreamError('format'); // T-03-3
  let data;
  try {
    data = JSON.parse(body);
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

/** 三个端点的只读查询（每轮每端点恰 1 次；节流与合并由调用方负责）。 */
export function createUpstreamClient({ httpRequest, timeoutMs }) {
  const call = (region, endpoint, query, apiKey) =>
    fetchUpstreamEndpoint({ region, endpoint, query, apiKey, httpRequest, timeoutMs });
  return {
    fetchQuotaLimit: (region, apiKey) => call(region, 'quotaLimit', {}, apiKey),
    fetchModelUsage: (region, apiKey, windowStartMs, windowEndMs) =>
      call(region, 'modelUsage', windowQuery(windowStartMs, windowEndMs), apiKey),
    fetchToolUsage: (region, apiKey, windowStartMs, windowEndMs) =>
      call(region, 'toolUsage', windowQuery(windowStartMs, windowEndMs), apiKey),
  };
}

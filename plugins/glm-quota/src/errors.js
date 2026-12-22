/*
 * 错误分类（安全红线 T-03：文案固定，不含上游原文 / 业务码细节 / 内部地址）。
 * 分类逻辑为纯函数（test-plan 约定 3），单测逐行覆盖 AC-05 错误表。
 */
import { ERROR_MESSAGES } from './constants.js';

export const ERROR_CATEGORIES = Object.freeze(Object.keys(ERROR_MESSAGES));

/** 携带 AC-05 类别的错误；message 恒为固定文案。 */
export class UpstreamError extends Error {
  constructor(category) {
    super(ERROR_MESSAGES[category] || ERROR_MESSAGES.upstream);
    this.name = 'UpstreamError';
    this.category = Object.hasOwn(ERROR_MESSAGES, category) ? category : 'upstream';
  }
}

/** 上游「成功」业务码（HTTP 2xx 时出现这些值视为成功）。 */
const SUCCESS_BUSINESS_CODES = new Set([0, 200]);

/**
 * 业务码 → 类别映射表（HTTP 2xx 但业务失败时使用）。
 * 智谱监控接口的业务码形状未经真实 Key 验证（AC-08 ③-⑥），首版留空：
 * 未映射的业务码一律归 upstream（固定文案「智谱服务暂时不可用」），不会泄漏细节、也不会误判；
 * 真实验证后只需在此表填入已确认的码值。
 */
const BUSINESS_CODE_CATEGORIES = Object.freeze({});

/**
 * 上游出站失败 → AC-05 类别（纯函数）。
 * 输入只允许 { httpStatus, businessCode, kind }：kind ∈ timeout | network_denied | parse_failed | bad_shape；
 * 调用方不得把响应体原文传入本函数。
 */
export function classifyUpstreamFailure({ httpStatus = null, businessCode = null, kind = '' } = {}) {
  if (kind === 'parse_failed' || kind === 'bad_shape') return 'format';
  if (kind === 'timeout' || kind === 'network_denied' || kind === 'host_error') return 'network';
  const status = Number.isInteger(httpStatus) ? httpStatus : null;
  if (status === 401 || status === 403) return 'auth';
  if (status === 429) return 'rate_limit';
  if (status !== null && status >= 500 && status <= 599) return 'upstream';
  if (status !== null && status >= 200 && status <= 299) {
    if (businessCode !== null && !SUCCESS_BUSINESS_CODES.has(businessCode)) {
      return Object.hasOwn(BUSINESS_CODE_CATEGORIES, businessCode)
        ? BUSINESS_CODE_CATEGORIES[businessCode]
        : 'upstream';
    }
    return null; // 成功
  }
  if (status !== null) return 'upstream'; // 其余 4xx（400/404 等）：上游拒绝，固定文案
  return 'network';
}

/** 宿主 http.request 抛错 → AC-05 类别：只看 error.code，不看 message 原文。 */
export function classifyHostError(error) {
  const code = String(error?.code || '');
  if (code === 'rate_limited') return 'rate_limit';
  return 'network'; // network_denied（白名单 / 私网 / DNS / 超限）、internal（超时等）、permission_denied
}

export { BUSINESS_CODE_CATEGORIES };

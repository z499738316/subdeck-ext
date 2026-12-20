/* 插件 API 错误类型与宿主错误映射（返回给页面的消息不含凭据/原始响应）。 */

export class ApiError extends Error {
  constructor(status, code, message, extra = {}) {
    super(String(message || '请求失败').slice(0, 300));
    this.name = 'ApiError';
    this.status = Number(status) || 400;
    this.code = String(code || 'bad_request');
    this.extra = extra && typeof extra === 'object' ? extra : {};
  }
}

export function badRequest(message, fieldErrors) {
  return new ApiError(400, 'bad_request', message, fieldErrors ? { fieldErrors } : {});
}

export function validationError(message, fieldErrors) {
  return new ApiError(422, 'validation_failed', message, fieldErrors ? { fieldErrors } : {});
}

export function notFound(message = '对象不存在') {
  return new ApiError(404, 'not_found', message);
}

export function conflict(code, message, extra = {}) {
  return new ApiError(409, code, message, extra);
}

export function upstreamError(code, message, extra = {}) {
  return new ApiError(502, code, message, extra);
}

export function errorBody(error) {
  if (error instanceof ApiError) {
    return {
      status: error.status,
      error: { code: error.code, message: error.message, ...error.extra },
    };
  }
  return {
    status: 500,
    error: { code: 'internal', message: '插件处理失败' },
  };
}

/** 宿主 API 抛出错误（带 code）→ 可读类别；不泄露宿主路径/堆栈。 */
export function mapHostError(error) {
  const code = String(error?.code || error?.extra?.code || '');
  const message = String(error?.message || '');
  if (code === 'permission_denied') {
    return new ApiError(403, 'permission_denied', '插件缺少所需宿主权限');
  }
  if (code === 'rate_limited') {
    return new ApiError(429, 'rate_limited', '宿主 API 调用过于频繁，请稍后重试');
  }
  if (code === 'revision_conflict') {
    return new ApiError(409, 'revision_conflict', '数据已被修改，请重试');
  }
  if (code === 'not_found') {
    return new ApiError(404, 'not_found', '目标对象不存在');
  }
  if (code === 'engine_unavailable') {
    return new ApiError(503, 'engine_unavailable', 'Subdeck 暂不可用');
  }
  if (code === 'network_denied') {
    if (message.includes('超时')) return new ApiError(504, 'timeout', '连接面板超时');
    if (message.includes('域名解析')) return new ApiError(502, 'dns_error', '面板域名解析失败');
    if (message.includes('响应超过')) {
      return new ApiError(502, 'response_too_large', '面板响应超过 5 MiB 上限');
    }
    if (message.includes('内网') || message.includes('元数据')) {
      return new ApiError(403, 'network_denied', '网络策略拒绝访问该面板地址');
    }
    return new ApiError(502, 'network_error', '无法连接面板网络');
  }
  if (code === 'invalid_params') {
    return new ApiError(422, 'invalid_params', '请求参数不合法');
  }
  if (code === 'internal') {
    if (message.includes('超时')) return new ApiError(504, 'timeout', '请求面板超时');
    return new ApiError(502, 'upstream_error', '调用面板失败');
  }
  return new ApiError(502, 'upstream_error', '调用外部服务失败');
}

/** 把任意异常归一为 ApiError，避免原始错误文本/堆栈泄漏到前端。 */
export function normalizeError(error) {
  if (error instanceof ApiError) return error;
  const code = String(error?.code || error?.extra?.code || '');
  if (code) return mapHostError(error);
  if (error instanceof SyntaxError) return badRequest('请求体不是合法 JSON');
  return new ApiError(500, 'internal', '插件处理失败');
}

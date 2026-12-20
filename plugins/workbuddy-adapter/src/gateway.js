/* 预写的对外 OpenAI 兼容入口骨架（仅 OpenAI Chat/Models）。
 * 平台公共路由与流式响应能力接入前，不会由宿主路由到本模块。
 */
import { GATEWAY_SPEC } from './constants.js';
import { sha256Hex, safeCompareHex } from './crypto.js';

function openAiError(status, code, message, type = 'invalid_request_error') {
  return {
    status,
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      error: { message: String(message || 'request failed'), type, param: null, code },
    }),
  };
}

export function extractApiKey(headers = {}) {
  const authorization = headerValue(headers, 'authorization');
  if (authorization) {
    const match = /^Bearer\s+(\S+)$/i.exec(authorization.trim());
    if (match) return match[1];
  }
  const xApiKey = headerValue(headers, 'x-api-key');
  return xApiKey ? xApiKey.trim() : '';
}

function headerValue(headers, name) {
  if (!headers || typeof headers !== 'object') return '';
  const target = name.toLowerCase();
  for (const [key, value] of Object.entries(headers)) {
    if (String(key).toLowerCase() === target) {
      return Array.isArray(value) ? String(value[0] || '') : String(value ?? '');
    }
  }
  return '';
}

export function authenticateApiKey(keys, rawKey) {
  if (!rawKey) return null;
  const hash = sha256Hex(rawKey);
  for (const record of keys) {
    if (!record || record.enabled === false) continue;
    if (record.keyHash && safeCompareHex(record.keyHash, hash)) return record;
  }
  return null;
}

export function validateChatRequestBody(rawBody) {
  let body;
  if (typeof rawBody === 'string') {
    try {
      body = JSON.parse(rawBody);
    } catch {
      throw new Error('请求体不是合法 JSON');
    }
  } else {
    body = rawBody;
  }
  if (!body || typeof body !== 'object' || Array.isArray(body)) throw new Error('请求体必须是对象');
  if (typeof body.model !== 'string' || !body.model.trim() || body.model.length > 200) {
    throw new Error('model 必须是非空字符串');
  }
  if (!Array.isArray(body.messages) || body.messages.length === 0) {
    throw new Error('messages 必须是非空数组');
  }
  if (body.messages.length > 1000) throw new Error('messages 数量过多');
  if (body.stream !== undefined && typeof body.stream !== 'boolean') {
    throw new Error('stream 必须是布尔值');
  }
  return {
    model: body.model.trim(),
    messages: body.messages,
    stream: body.stream === true,
    body,
  };
}

export function buildModelsPayload(accounts) {
  const models = new Map();
  for (const account of accounts || []) {
    if (!account || account.enabled === false || account.authExpired === true) continue;
    const list = Array.isArray(account.models) ? account.models : [];
    for (const item of list) {
      const id = typeof item === 'string' ? item : item?.id;
      if (typeof id !== 'string' || !id.trim() || models.has(id)) continue;
      models.set(id, { id, object: 'model', created: 0, owned_by: 'workbuddy' });
    }
  }
  return {
    object: 'list',
    data: [...models.values()].sort((a, b) => a.id.localeCompare(b.id)),
  };
}

/**
 * 预写入口：收到宿主公共路由转发的请求时调用。
 * 账号池调度与上游流式调用将在平台能力就绪后接入；当前返回明确的平台缺口/占位响应。
 */
export function createGatewayHandler({ store, now = () => Date.now() }) {
  return {
    spec: GATEWAY_SPEC,
    async handle(request) {
      const method = String(request?.method || 'GET').toUpperCase();
      const rawPath = String(request?.path || '/');
      const path = rawPath.startsWith('/') ? rawPath : `/${rawPath}`;
      const headers = request?.headers || {};
      const rawKey = extractApiKey(headers);
      if (!rawKey) return openAiError(401, 'invalid_api_key', '缺少 API Key', 'authentication_error');
      const record = authenticateApiKey(store.listKeys(), rawKey);
      if (!record) return openAiError(401, 'invalid_api_key', '无效的 API Key', 'authentication_error');

      if (method === 'GET' && path === '/v1/models') {
        const accounts = store.listAccounts();
        return {
          status: 200,
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify(buildModelsPayload(accounts)),
        };
      }
      if (method === 'POST' && path === '/v1/chat/completions') {
        try {
          validateChatRequestBody(request?.body);
        } catch (error) {
          return openAiError(400, 'invalid_request', error.message);
        }
        // 预留：账号池调度 + WorkBuddy 上游 OpenAI Chat 流式转换待平台提供公共路由与流式能力后接入。
        return openAiError(
          501,
          'platform_capability_missing',
          'OpenAI 兼容网关需宿主提供公共插件路由、流式响应与 host.http.stream 能力',
          'platform_error',
        );
      }
      return openAiError(404, 'not_found', '接口不存在', 'invalid_request_error');
    },
  };
}

export { openAiError };

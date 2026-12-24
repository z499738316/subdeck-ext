/* WorkBuddy 对外 OpenAI 兼容网关数据面（公共路由 /plugin-http/workbuddy-adapter/v1）。
 * 安全红线：鉴权 fail-closed、Key 明文零落点（P0-1）；账号/Key 状态经 service 注入的 mutate 锁内读-改-写（P0-2）；
 * 输出后不重放/不换号/不写 [DONE]，流中错误帧插件自建（P0-3）；客户端可控数据全部有界（P0-4）；
 * 流式路径全异常捕获 + 资源必释放（P0-5）。对外只含固定文案与 code；上游业务码只进插件日志。
 */
import { randomUUID } from 'node:crypto';
import {
  DEFAULT_SYSTEM_PROMPT,
  GATEWAY_ERROR_TYPES,
  IP_BREAKER_WINDOW_MS,
  GATEWAY_SPEC,
  MAX_CHAT_BODY_BYTES,
  MAX_IMAGES_PER_REQUEST,
  MAX_IMAGE_URL_LENGTH,
  MAX_MESSAGES,
  MAX_SESSION_KEY_LENGTH,
  MAX_SSE_FRAME_BYTES,
  MAX_TOOLS,
  MAX_TRANSPORT_RETRIES,
  MAX_UPSTREAM_ERROR_BYTES,
  WRITE_CHUNK_BYTES,
} from './constants.js';
import { sha256Hex, safeCompareHex } from './crypto.js';
import { ApiError } from './errors.js';
import { accountModelImageSupport, selectAccount } from './scheduler.js';
import { createIpBreaker } from './ip-breaker.js';
import {
  buildDownstreamChunk,
  createAggregateState,
  createSseParser,
  createToolCallAccumulator,
  createUpstreamRequestBody,
  interpretSseFrame,
  materializeSystemPrompt,
  messageMentionsMissingModel,
  upstreamErrorOf,
} from './chat-transform.js';
import { classifyChatSignal, envelopeCodeOf, envelopeMessageOf, isImageRejectionSignal } from './chat-classify.js';

const SESSION_KEY_PATTERN = /^[A-Za-z0-9._:-]{1,128}$/;
const FORBIDDEN_KEYS = new Set(['__proto__', 'constructor', 'prototype']);
const MAX_DEPTH = 32;
const SSE_CONTENT_TYPE = 'text/event-stream; charset=utf-8';
const JSON_CONTENT_TYPE = 'application/json; charset=utf-8';

export const GATEWAY_ERRORS = Object.freeze({
  // P0-1：缺失 / 无效 / 停用 / 已删除 统一同一文案（不区分内部状态）
  // type 统一取自 constants.GATEWAY_ERROR_TYPES（单一事实来源；writeSseError 流中错误帧同表）
  missing_key: { status: 401, code: 'invalid_api_key', type: GATEWAY_ERROR_TYPES.invalid_api_key, message: '无效的 API Key' },
  invalid_key: { status: 401, code: 'invalid_api_key', type: GATEWAY_ERROR_TYPES.invalid_api_key, message: '无效的 API Key' },
  service_unavailable: { status: 503, code: 'service_unavailable', type: GATEWAY_ERROR_TYPES.service_unavailable, message: '网关暂不可用，请稍后重试' },
  no_candidates: { status: 503, code: 'service_unavailable', type: GATEWAY_ERROR_TYPES.service_unavailable, message: '当前没有可用的账号，请稍后重试' },
  quota_exhausted: { status: 402, code: 'quota_exceeded', type: GATEWAY_ERROR_TYPES.quota_exceeded, message: '支持该模型的账号额度均已耗尽' },
  model_not_found: { status: 404, code: 'model_not_found', type: GATEWAY_ERROR_TYPES.model_not_found, message: '模型不存在或账号池不支持该模型' },
  invalid_request: { status: 400, code: 'invalid_request_error', type: GATEWAY_ERROR_TYPES.invalid_request_error, message: '请求参数不合法' },
  request_too_large: { status: 400, code: 'invalid_request_error', type: GATEWAY_ERROR_TYPES.invalid_request_error, message: '请求体过大，超过网关上限' },
  image_not_supported: { status: 400, code: 'invalid_request_error', type: GATEWAY_ERROR_TYPES.invalid_request_error, message: '当前模型不支持图片输入' },
  image_rejected: { status: 400, code: 'invalid_request_error', type: GATEWAY_ERROR_TYPES.invalid_request_error, message: '图片输入被上游拒绝（模型不支持图片或图片数据无效）' },
  content_policy: { status: 400, code: 'content_policy_violation', type: GATEWAY_ERROR_TYPES.content_policy_violation, message: '上游拒绝了该请求的内容' },
  rate_limited: { status: 429, code: 'rate_limit_exceeded', type: GATEWAY_ERROR_TYPES.rate_limit_exceeded, message: '请求过于频繁，请稍后重试' },
  session_switch_limit: { status: 429, code: 'rate_limit_exceeded', type: GATEWAY_ERROR_TYPES.rate_limit_exceeded, message: '会话账号切换过于频繁，请稍后重试' },
  upstream_error: { status: 502, code: 'upstream_error', type: GATEWAY_ERROR_TYPES.upstream_error, message: '上游服务错误，请稍后重试' },
  upstream_timeout: { status: 504, code: 'upstream_timeout', type: GATEWAY_ERROR_TYPES.upstream_timeout, message: '上游服务超时，请稍后重试' },
  not_found: { status: 404, code: 'not_found', type: GATEWAY_ERROR_TYPES.not_found, message: '接口不存在' },
  accounts_exhausted: { status: 502, code: 'upstream_error', type: GATEWAY_ERROR_TYPES.upstream_error, message: '已尝试多个账号均失败' },
});

/** 对外错误体（OpenAI 形状；固定文案）。 */
export function openAiError(category, detail = '') {
  const spec = GATEWAY_ERRORS[category] || GATEWAY_ERRORS.upstream_error;
  const message = detail ? `${spec.message}（${detail}）` : spec.message;
  return {
    status: spec.status,
    headers: { 'content-type': JSON_CONTENT_TYPE },
    body: JSON.stringify({ error: { message, type: spec.type, param: null, code: spec.code } }),
  };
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

/** 只认 Authorization: Bearer 与 X-API-Key；并存时 Authorization 为准；不接受 query/请求体传 Key。 */
export function extractApiKey(headers = {}) {
  const authorization = headerValue(headers, 'authorization').trim();
  if (authorization) {
    const match = /^Bearer\s+(\S+)$/i.exec(authorization);
    return match ? match[1] : '';
  }
  const xApiKey = headerValue(headers, 'x-api-key').trim();
  return xApiKey || '';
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

function isPlainObject(value) {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function hasForbiddenKey(value, depth = 0) {
  if (depth > MAX_DEPTH) return true;
  if (Array.isArray(value)) return value.some((item) => hasForbiddenKey(item, depth + 1));
  if (!isPlainObject(value)) return false;
  for (const key of Object.keys(value)) {
    if (FORBIDDEN_KEYS.has(key)) return true;
    if (hasForbiddenKey(value[key], depth + 1)) return true;
  }
  return false;
}

class GatewayValidationError extends Error {
  constructor(message) {
    super(message);
    this.name = 'GatewayValidationError';
  }
}

const IMAGE_DATA_URL_PATTERN = /^data:image\/(?:png|jpeg|jpg|webp|gif);base64,[A-Za-z0-9+/]+={0,2}$/i;
const IMAGE_DETAIL_VALUES = new Set(['auto', 'low', 'high']);

/** 图片 URL 主机是否指向本机/内网（字面 IP 与 localhost；域名解析层由上游负责）。 */
function isBlockedImageHost(hostname) {
  const host = String(hostname || '').toLowerCase().replace(/^\[|\]$/g, '');
  if (!host) return true;
  if (host === 'localhost' || host.endsWith('.localhost')) return true;
  const v4 = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(host);
  if (v4) {
    const octets = v4.slice(1).map(Number);
    if (octets.some((value) => !Number.isInteger(value) || value < 0 || value > 255)) return true;
    const [a, b] = octets;
    if (a === 0 || a === 10 || a === 127) return true;
    if (a === 169 && b === 254) return true;
    if (a === 172 && b >= 16 && b <= 31) return true;
    if (a === 192 && b === 168) return true;
    if (a === 100 && b >= 64 && b <= 127) return true;
    return false;
  }
  if (host.includes(':')) {
    if (host === '::' || host === '::1') return true;
    if (/^f[cd]/.test(host) || /^fe[89ab]/.test(host)) return true;
    const mapped = /^::ffff:(\d{1,3}\.\d{1,3}\.\d{1,3}\.\d{1,3})$/.exec(host);
    if (mapped) return isBlockedImageHost(mapped[1]);
    return false;
  }
  return false;
}

/**
 * 校验并归一化 image_url 段（v0.3.0）：
 * - 仅允许 user 消息；仅支持 data:image/(png|jpeg|jpg|webp|gif);base64,... 或 https:// 公网 URL；
 * - OpenAI 字符串简写（image_url: "..."）归一化为对象形态（上游只认对象形态，字符串会 400 code=11101）；
 * - 白名单重建 { url, detail? }，丢弃未知字段；detail 仅 auto/low/high。
 */
function normalizeImageUrlPart(part, { role }) {
  if (role !== 'user') throw new GatewayValidationError('图片输入仅支持 user 消息');
  let raw = part.image_url;
  if (typeof raw === 'string') raw = { url: raw };
  if (!isPlainObject(raw) || typeof raw.url !== 'string') {
    throw new GatewayValidationError('image_url 格式无效');
  }
  const url = raw.url.trim();
  if (!url || url.length > MAX_IMAGE_URL_LENGTH) {
    throw new GatewayValidationError('图片地址为空或过长（单张上限 2 MiB）');
  }
  let normalizedUrl;
  if (url.startsWith('data:')) {
    if (!IMAGE_DATA_URL_PATTERN.test(url)) {
      throw new GatewayValidationError('图片格式或数据无效（仅支持 png/jpeg/webp/gif base64 或 https URL）');
    }
    const payload = url.slice(url.indexOf(',') + 1);
    if (!payload || payload.length % 4 === 1) {
      throw new GatewayValidationError('图片格式或数据无效（仅支持 png/jpeg/webp/gif base64 或 https URL）');
    }
    normalizedUrl = url;
  } else {
    let parsed;
    try {
      parsed = new URL(url);
    } catch {
      throw new GatewayValidationError('图片地址无效（仅支持 https URL 或 data:image base64）');
    }
    if (parsed.protocol !== 'https:' || parsed.username || parsed.password) {
      throw new GatewayValidationError('图片地址无效（仅支持 https URL 或 data:image base64）');
    }
    if (isBlockedImageHost(parsed.hostname)) {
      throw new GatewayValidationError('图片地址不能指向本机或内网');
    }
    normalizedUrl = parsed.href;
  }
  const normalized = { url: normalizedUrl };
  if (raw.detail !== undefined) {
    if (!IMAGE_DETAIL_VALUES.has(raw.detail)) {
      throw new GatewayValidationError('图片 detail 必须是 auto/low/high');
    }
    normalized.detail = raw.detail;
  }
  return { type: 'image_url', image_url: normalized };
}

/** 请求体校验（P0-4/P1-3）。错误文案固定，不回显请求内容。 */
export function validateChatRequestBody(rawBody) {
  let body;
  if (typeof rawBody === 'string') {
    try {
      body = JSON.parse(rawBody);
    } catch {
      throw new GatewayValidationError('请求体不是合法 JSON');
    }
  } else {
    body = rawBody;
  }
  if (!isPlainObject(body)) throw new GatewayValidationError('请求体必须是对象');
  if (hasForbiddenKey(body)) throw new GatewayValidationError('请求体包含非法字段或嵌套过深');
  if (typeof body.model !== 'string' || !body.model.trim() || body.model.length > 200) {
    throw new GatewayValidationError('model 必须是非空字符串');
  }
  if (!Array.isArray(body.messages) || body.messages.length === 0) {
    throw new GatewayValidationError('messages 必须是非空数组');
  }
  if (body.messages.length > MAX_MESSAGES) throw new GatewayValidationError('messages 数量过多');
  let imageCount = 0;
  const messages = [];
  for (const message of body.messages) {
    if (!isPlainObject(message)) throw new GatewayValidationError('messages 中存在非法条目');
    if (!['system', 'user', 'assistant', 'tool', 'developer'].includes(message.role)) {
      throw new GatewayValidationError('messages 中存在未知 role');
    }
    if (message.role === 'tool' && !(typeof message.tool_call_id === 'string' && message.tool_call_id)) {
      throw new GatewayValidationError('tool 消息缺少 tool_call_id');
    }
    if (typeof message.content === 'string') {
      messages.push(message);
      continue;
    }
    if (Array.isArray(message.content)) {
      const parts = [];
      for (const part of message.content) {
        if (!isPlainObject(part)) throw new GatewayValidationError('messages 中存在非法内容段');
        if (part.type === 'text') {
          if (typeof part.text !== 'string') throw new GatewayValidationError('文本段缺少 text');
          parts.push({ type: 'text', text: part.text });
          continue;
        }
        if (part.type === 'image_url') {
          const normalizedPart = normalizeImageUrlPart(part, { role: message.role });
          imageCount += 1;
          if (imageCount > MAX_IMAGES_PER_REQUEST) {
            throw new GatewayValidationError(`图片数量过多（最多 ${MAX_IMAGES_PER_REQUEST} 张）`);
          }
          parts.push(normalizedPart);
          continue;
        }
        throw new GatewayValidationError('暂不支持该内容类型');
      }
      messages.push({ ...message, content: parts });
      continue;
    }
    // OpenAI 协议：assistant 带 tool_calls 时 content 为 null 合法（harness 工具调用轮次的标准形态）
    if (
      (message.content === null || message.content === undefined)
      && message.role === 'assistant'
      && Array.isArray(message.tool_calls)
      && message.tool_calls.length > 0
    ) {
      for (const call of message.tool_calls) {
        if (!isPlainObject(call) || !isPlainObject(call.function) || typeof call.function.name !== 'string') {
          throw new GatewayValidationError('tool_calls 条目必须包含 function.name');
        }
      }
      messages.push(message);
      continue;
    }
    throw new GatewayValidationError('messages 中 content 必须是字符串或文本段数组');
  }
  if (body.stream !== undefined && typeof body.stream !== 'boolean') {
    throw new GatewayValidationError('stream 必须是布尔值');
  }
  if (body.n !== undefined && Number(body.n) !== 1) throw new GatewayValidationError('当前仅支持 n=1');
  if (body.tools !== undefined) {
    if (!Array.isArray(body.tools) || body.tools.length > MAX_TOOLS || hasForbiddenKey(body.tools)) {
      throw new GatewayValidationError('tools 无效');
    }
  }
  if (typeof body.prompt_cache_key === 'string' && body.prompt_cache_key.length > MAX_SESSION_KEY_LENGTH) {
    throw new GatewayValidationError('prompt_cache_key 过长');
  }
  return { model: body.model.trim(), messages, stream: body.stream === true, body, hasImages: imageCount > 0, imageCount };
}

export function isAccountCurrentlyUsable(account, nowMs) {
  if (!account || account.enabled === false || account.authExpired === true) return false;
  if ((Number(account.cooldown?.until) || 0) > nowMs) return false;
  const remain = account.quota?.remain;
  if (typeof remain === 'number' && Number.isFinite(remain) && remain <= 0) return false;
  return true;
}

/** 当前可用账号支持的模型 ID 集合（与 /v1/models 聚合同口径：启用、未过期、未冷却、有额度）。 */
export function availableModelIds(accounts, nowMs = Date.now()) {
  const ids = new Set();
  for (const account of Array.isArray(accounts) ? accounts : []) {
    if (!isAccountCurrentlyUsable(account, nowMs)) continue;
    for (const item of Array.isArray(account.models) ? account.models : []) {
      const id = typeof item === 'string' ? item : item?.id;
      if (typeof id === 'string' && id.trim()) ids.add(id.trim());
    }
  }
  return ids;
}

/** 可用模型聚合（AC-02）：只列「当前有可用账号支持」的模型；去重 + 稳定排序；已知支持图片的模型透出能力字段。 */
export function buildModelsPayload(accounts, nowMs = Date.now()) {
  const models = new Map();
  const visionIds = new Set();
  for (const account of accounts || []) {
    if (!isAccountCurrentlyUsable(account, nowMs)) continue;
    for (const item of Array.isArray(account.models) ? account.models : []) {
      const id = typeof item === 'string' ? item : item?.id;
      if (typeof id !== 'string' || !id.trim()) continue;
      if (!models.has(id)) {
        models.set(id, { id, object: 'model', created: 0, owned_by: 'workbuddy' });
      }
      if (typeof item === 'object' && item?.supportsImages === true) visionIds.add(id);
    }
  }
  const data = [...models.values()]
    .map((entry) => (
      visionIds.has(entry.id)
        ? { ...entry, supports_images: true, modalities: { input: ['text', 'image'] } }
        : entry
    ))
    .sort((a, b) => a.id.localeCompare(b.id));
  return { object: 'list', data };
}

/** 会话键（裁决 01）：x-session-id 请求头 → prompt_cache_key 回退 → 都缺失不做亲和；限长限字符集。 */
export function sessionKeyOf(headers, body) {
  const header = headerValue(headers, 'x-session-id').trim();
  const candidate = header || (typeof body?.prompt_cache_key === 'string' ? body.prompt_cache_key.trim() : '');
  if (!candidate) return { key: '', invalid: false };
  if (candidate.length > MAX_SESSION_KEY_LENGTH || !SESSION_KEY_PATTERN.test(candidate)) {
    return { key: '', invalid: true };
  }
  return { key: candidate, invalid: false };
}

export function accountSupportsModel(account, model) {
  if (!model) return true;
  const allowlist = Array.isArray(account.modelAllowlist) ? account.modelAllowlist : [];
  if (allowlist.length > 0) return allowlist.includes(model);
  const models = Array.isArray(account.models) ? account.models : [];
  if (models.length === 0) return true;
  return models.some((item) => (typeof item === 'string' ? item : item?.id) === model);
}

function abortError() {
  return Object.assign(new Error('client aborted'), { code: 'client_aborted' });
}

function hostFailureOf(error) {
  const code = String(error?.code || '');
  if (code === 'rate_limited') return { ...GATEWAY_ERRORS.rate_limited, category: 'rate_limited', retryAfter: '5' };
  if (code === 'permission_denied') return { ...GATEWAY_ERRORS.service_unavailable, category: 'service_unavailable' };
  if (code === 'timeout') return { ...GATEWAY_ERRORS.upstream_timeout, category: 'upstream_timeout' };
  return { ...GATEWAY_ERRORS.upstream_error, category: 'upstream_error' };
}

function isRetryableOutcome(outcome, autoSwitch, transportRetries) {
  if (!autoSwitch) return false;
  if (outcome === 'transport') return transportRetries < MAX_TRANSPORT_RETRIES;
  return ['quota', 'quota_window', 'auth', 'restricted', 'temporary', 'error'].includes(outcome);
}

/**
 * 输出前上游失败类别 → 对外错误（AC-07；R2 修订 06-decision-03 D-1）：
 * quota（14018/402 额度耗尽）→ 402；quota_window（6004 限流窗口）→ 429；
 * restricted（11140 账号受限）→ 402；temporary（裸 429）→ 429；
 * auth（换号耗尽）→ 502 upstream_error；moderation/client_error → 400；其余 → 502。
 */
function externalForOutcome(outcome) {
  if (outcome === 'quota') return 'quota_exhausted';
  if (outcome === 'quota_window') return 'rate_limited';
  if (outcome === 'restricted') return 'quota_exhausted';
  if (outcome === 'moderation') return 'content_policy';
  if (outcome === 'client_error') return 'invalid_request';
  if (outcome === 'auth') return 'accounts_exhausted';
  if (outcome === 'temporary') return 'rate_limited';
  if (outcome === 'upstream_timeout') return 'upstream_timeout';
  return 'upstream_error';
}

/** 业务拒绝类（不换号、不重试）：moderation → content_policy；client_error → invalid_request / model_not_found；带图图片错误 → image_rejected。 */
function terminalRejectionFor(outcome, message, { hasImages = false, codeText = '' } = {}) {
  if (outcome === 'moderation') return 'content_policy';
  if (outcome === 'client_error') {
    if (hasImages && (codeText === '11133' || isImageRejectionSignal(codeText, message))) return 'image_rejected';
    return messageMentionsMissingModel(message) ? 'model_not_found' : 'invalid_request';
  }
  return null;
}

/**
 * 创建网关处理器。deps 由 service 注入（全部为闭包状态，无模块级请求态）：
 * store（读）、getConfig、log、now、touchKey(keyId)、mutateAccount(id, fn)、
 * markOutcome(accountId, outcome, options)（锁内读-改-写）、unsealAccount(account)、
 * refreshAuth(account, doc)（single-flight）、runtime { inFlight, recent429, lastPickedAt }。
 */
export function createGatewayHandler(deps) {
  const {
    store,
    upstream,
    getConfig,
    log,
    now = () => Date.now(),
    touchKey,
    mutateAccount,
    markOutcome,
    unsealAccount,
    refreshAuth,
    runtime,
    ipBreaker,
    schedulerRandom,
  } = deps;
  if (typeof upstream?.streamChat !== 'function') throw new Error('upstream.streamChat is required');
  // v0.3.9：IP 级熔断状态机（进程内，重启清零；可注入用于测试）
  const breaker = ipBreaker || createIpBreaker({ now });

  // P1-9 / 决策 02-③：取证日志按「插件 + 结果类别」节流聚合（同一类别窗口内只落一条，附抑制计数）
  const LOG_THROTTLE_MS = 5_000;
  const logThrottle = new Map(); // category -> { at, suppressed }

  async function handleHttp(request, response) {
    const startedAt = now();
    const method = String(request?.method || 'GET').toUpperCase();
    const rawPath = String(request?.path || '/');
    const path = rawPath.startsWith('/') ? rawPath : `/${rawPath}`;
    const requestId = String(request?.requestId || '');
    const state = { committed: false, upstreamCalls: 0, attempts: 0, keyId: '', model: '', streamed: false, aborted: false };
    let activeAbort = null;
    try {
      // ---------- 鉴权（先于请求体；拒绝路径不消费 body） ----------
      let keys;
      try {
        keys = store.listKeys();
      } catch {
        await endJson(response, openAiError('service_unavailable'));
        return summarize(state, 'service_unavailable', 503, startedAt, requestId);
      }
      const rawKey = extractApiKey(request?.headers);
      if (!rawKey) {
        await endJson(response, openAiError('missing_key'));
        return summarize(state, 'invalid_api_key', 401, startedAt, requestId);
      }
      const keyRecord = authenticateApiKey(keys, rawKey);
      if (!keyRecord) {
        await endJson(response, openAiError('invalid_key'));
        return summarize(state, 'invalid_api_key', 401, startedAt, requestId);
      }
      state.keyId = keyRecord.id;
      try {
        touchKey(keyRecord.id, now());
      } catch {
        /* 最近使用时间更新失败不影响请求 */
      }

      if (method === 'GET' && path === '/v1/models') {
        await endJson(response, {
          status: 200,
          headers: { 'content-type': JSON_CONTENT_TYPE },
          body: JSON.stringify(buildModelsPayload(store.listAccounts(), now())),
        });
        return summarize(state, 'success', 200, startedAt, requestId);
      }
      if (!(method === 'POST' && path === '/v1/chat/completions')) {
        await endJson(response, openAiError('not_found'));
        return summarize(state, 'not_found', 404, startedAt, requestId);
      }

      // ---------- 请求体有界读取（P0-4） ----------
      let text;
      try {
        text = await readBoundedRequestBody(request);
      } catch (error) {
        if (error?.code === 'request_too_large') {
          await endJson(response, openAiError('request_too_large'));
          return summarize(state, 'invalid_request', 400, startedAt, requestId);
        }
        if (error?.code === 'aborted' || request.signal?.aborted) {
          state.aborted = true;
          await safeEnd(response);
          return summarize(state, 'client_cancelled', 200, startedAt, requestId);
        }
        throw error;
      }
      let validated;
      try {
        validated = validateChatRequestBody(text);
      } catch (error) {
        await endJson(response, openAiError('invalid_request', error.message));
        return summarize(state, 'invalid_request', 400, startedAt, requestId);
      }
      state.model = validated.model;
      const session = sessionKeyOf(request?.headers, validated.body);
      if (session.invalid) {
        await endJson(response, openAiError('invalid_request', '会话标识无效'));
        return summarize(state, 'invalid_request', 400, startedAt, requestId);
      }

      // ---------- 账号池前置态（AC-03.6） ----------
      const accounts = store.listAccounts();
      if (accounts.length === 0) {
        await endJson(response, openAiError('no_candidates'));
        return summarize(state, 'service_unavailable', 503, startedAt, requestId);
      }
      const known = new Set();
      for (const account of accounts) {
        // 返工 D-2（06-decision-03）：已知模型全集 = 所有未删除账号（含停用/登录过期/冷却中）的模型并集；
        // 「池里有账号但都不可用」走 503 service_unavailable，不再误报 404 model_not_found。
        for (const item of Array.isArray(account.models) ? account.models : []) {
          const id = typeof item === 'string' ? item : item?.id;
          if (typeof id === 'string' && id) known.add(id);
        }
      }
      if (!known.has(validated.model)) {
        await endJson(response, openAiError('model_not_found'));
        return summarize(state, 'model_not_found', 404, startedAt, requestId);
      }

      // ---------- 执行循环（AC-05/06） ----------
      const config = getConfig();
      const autoSwitch = config.autoSwitchOn429 !== false;
      const maxAttempts = Math.max(1, Math.min(Number(config.maxAccountsPerRequest) || 3, 10));
      const triedIds = new Set();
      let transportRetries = 0;
      let lastOutcome = 'error';
      let bindingState = store.readBindings();
      const sessionHash = session.key
        ? sha256Hex(`${keyRecord.id}\u0000${session.key}\u0000${validated.model}`).slice(0, 32)
        : '';

      for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
        state.attempts = attempt;
        // v0.3.9：IP 级熔断激活中 → fail-fast（换号只会把请求放大打向同一个被拦的出口 IP）
        if (breaker.isActive()) {
          log('warn', 'ip breaker active, abort rotation', { remainingMs: breaker.remainingMs() });
          await endJson(response, openAiError('service_unavailable'));
          return summarize(state, 'service_unavailable', 503, startedAt, requestId);
        }
        let selection;
        try {
          selection = selectAccount({
            accounts: accounts.map((account) => ({
              ...account,
              lastPickedAt: runtime.lastPickedAt.get(account.id) || account.lastPickedAt || 0,
            })),
            model: validated.model,
            sessionKey: sessionHash || undefined,
            tenantScope: keyRecord.id,
            nowMs: now(),
            bindingState,
            triedIds,
            inFlight: runtime.inFlight,
            recent429: runtime.recent429,
            options: {
              sessionAffinity: config.sessionAffinity !== false,
              defaultCooldownSeconds: config.defaultCooldownSeconds,
              needsImages: validated.hasImages === true,
              // v0.3.9：top-K 抽签随机源（可注入用于测试；缺省 Math.random）
              ...(schedulerRandom ? { random: schedulerRandom } : {}),
            },
          });
        } catch (error) {
          if (error?.code === 'session_switch_limit') {
            await endJson(response, openAiError('session_switch_limit'));
            return summarize(state, 'rate_limit_exceeded', 429, startedAt, requestId);
          }
          throw error;
        }
        if (!selection.account) {
          if (triedIds.size > 0) {
            // 换号耗尽（本轮已尝试过账号，剩余候选因本轮冷却而不可用）→ 取最后一次尝试的类别（A-4）
            state.attempts = triedIds.size;
            const exhaustedCategory = externalForOutcome(lastOutcome);
            const spec = GATEWAY_ERRORS[exhaustedCategory] || GATEWAY_ERRORS.upstream_error;
            await endJson(response, openAiError(exhaustedCategory, `已尝试 ${triedIds.size} 个账号`));
            return summarize(state, spec.code, spec.status, startedAt, requestId);
          }
          // A-5：无可尝试账号（请求开始时即无可用账号）——支持该模型的账号全部额度耗尽 → 402；否则 503
          const supporters = accounts.filter(
            (account) => account.enabled !== false && account.authExpired !== true && accountSupportsModel(account, validated.model),
          );
          // v0.3.0：带图请求且支持该模型的账号都明确声明不支持图片 → 400（不发上游、不冷却）
          if (
            validated.hasImages === true
            && supporters.length > 0
            && supporters.every((account) => accountModelImageSupport(account, validated.model) === false)
          ) {
            await endJson(response, openAiError('image_not_supported'));
            return summarize(state, 'invalid_request', 400, startedAt, requestId);
          }
          const allQuota = supporters.length > 0 && supporters.every((account) => {
            const remain = account.quota?.remain;
            return typeof remain === 'number' && Number.isFinite(remain) && remain <= 0;
          });
          const category = allQuota ? 'quota_exhausted' : 'no_candidates';
          await endJson(response, openAiError(category));
          return summarize(state, category === 'quota_exhausted' ? 'quota_exceeded' : 'service_unavailable', category === 'quota_exhausted' ? 402 : 503, startedAt, requestId);
        }
        const account = selection.account;
        bindingState = selection.bindingState;
        runtime.lastPickedAt.set(account.id, now());
        runtime.inFlight.set(account.id, (runtime.inFlight.get(account.id) || 0) + 1);
        let upstreamHandle = null;
        try {
          const stored = store.getAccount(account.id);
          if (!stored) {
            triedIds.add(account.id);
            continue;
          }
          let auth;
          try {
            auth = unsealAccount(stored).auth;
          } catch {
            log('warn', 'gateway account undecryptable, skipped', { accountId: account.id });
            triedIds.add(account.id);
            continue;
          }
          let effectiveAccount = account;
          if (shouldRefresh(auth, now())) {
            try {
              const refreshed = await refreshAuth(stored, { auth });
              auth = refreshed.auth;
            } catch (error) {
              const authFailed = error?.status === 401 || error?.code === 'auth_expired';
              markOutcome(account.id, authFailed ? 'auth' : 'transport', {
                message: 'auth refresh failed',
                authExpired: authFailed,
              });
              lastOutcome = authFailed ? 'auth' : 'transport';
              triedIds.add(account.id);
              continue;
            }
            effectiveAccount = store.getAccount(account.id) || account;
          }
          const upstreamBody = materializeSystemPrompt(
            createUpstreamRequestBody(validated, {
              promptCacheKey: sessionHash
                ? `wb-${sha256Hex(`${account.id}\u0000${sessionHash}`).slice(0, 24)}`
                : undefined,
            }),
            DEFAULT_SYSTEM_PROMPT,
          );
          const call = upstream.streamChat({
            account: effectiveAccount,
            auth,
            config,
            body: upstreamBody,
            signal: request.signal,
            conversationId: sessionHash
              ? sha256Hex(`conv\u0000${account.id}\u0000${sessionHash}`).slice(0, 32)
              : randomUUID().replace(/-/g, ''),
          });
          upstreamHandle = { abort: () => {} };
          activeAbort = upstreamHandle;
          state.upstreamCalls += 1;
          const upstreamResponse = await call;
          // 头到后：把 abort 绑定到已解析的响应对象（宿主 http.stream 的 abort(reason)）
          if (typeof upstreamResponse?.abort === 'function') {
            upstreamHandle.abort = (reason) => {
              try {
                upstreamResponse.abort(reason);
              } catch {
                /* 幂等 */
              }
            };
          }
          const status = Number(upstreamResponse.status) || 0;
          if (status < 200 || status >= 300) {
            // 输出前：有界读取错误体并归类（可换号）
            const errorText = await readBounded(upstreamResponse.body, 64 * 1024, request.signal);
            const envelope = safeParse(errorText);
            const codeText = String(envelopeCodeOf(envelope) ?? '');
            const message = envelopeMessageOf(envelope);
            const outcome = classifyChatSignal({ status, codeText, message });
            lastOutcome = outcome;
            const terminal = terminalRejectionFor(outcome, message, { hasImages: validated.hasImages === true, codeText });
            if (terminal) {
              // 不换号、不冷却（AC-05.5）：moderation → 400 content_policy_violation；client_error → 400/404
              markOutcome(account.id, outcome, { message: `upstream ${status} code ${codeText || '-'}` });
              await endJson(response, openAiError(terminal, terminal === 'image_rejected' ? '' : '业务拒绝'));
              const spec = GATEWAY_ERRORS[terminal] || GATEWAY_ERRORS.upstream_error;
              return summarize(state, spec.code, spec.status, startedAt, requestId);
            }
            markOutcome(account.id, outcome, {
              message: `upstream ${status} code ${codeText || '-'}`,
              parseMessage: message,
              headers: upstreamResponse.headers,
              nowMs: now(),
              // D-3（06-decision-03）：上游 401 / auth 类错误 → authExpired:true + 冷却（reset-state 解除）
              // v0.3.9：authExpired 只在业务码 auth（401）时置位；裸 403（waf）不再误杀
              authExpired: outcome === 'auth' ? true : undefined,
            });
            // v0.3.9：网关层拒绝（waf/auth）喂 IP 级熔断状态机；多号短窗连中 → fail-fast
            if (outcome === 'waf' || outcome === 'auth') {
              const tripped = breaker.record(account.id, outcome);
              if (tripped) {
                log('warn', 'ip breaker tripped', {
                  distinctAccounts: 2,
                  kind: outcome,
                  windowMs: IP_BREAKER_WINDOW_MS,
                });
              }
            }
            if (outcome === 'transport') transportRetries += 1;
            if (!isRetryableOutcome(outcome, autoSwitch, transportRetries)) break;
            triedIds.add(account.id);
            continue;
          }
          // ---------- 2xx：流式消费（输出前可换号 → 输出后不换号） ----------
          // 上游偶发以 HTTP 200 + JSON 错误包络（非 SSE）应答（如 14018 嵌套形态）：
          // 输出前读到可解析的错误包络 → 按包络归类（可换号），不进入 SSE 消费。
          const probed = await probeJsonEnvelope(upstreamResponse, request.signal);
          if (probed.envelope && envelopeCodeOf(probed.envelope) !== undefined && !isSseText(probed.text)) {
            upstreamResponse.abort?.('envelope probe');
            const codeText = String(envelopeCodeOf(probed.envelope) ?? '');
            const message = envelopeMessageOf(probed.envelope);
            const outcome = classifyChatSignal({ status: probed.envelopeStatus, codeText, message });
            lastOutcome = outcome;
            const terminal = terminalRejectionFor(outcome, message, { hasImages: validated.hasImages === true, codeText });
            if (terminal) {
              markOutcome(account.id, outcome, { message: `upstream envelope code ${codeText}` });
              await endJson(response, openAiError(terminal, terminal === 'image_rejected' ? '' : '业务拒绝'));
              const spec = GATEWAY_ERRORS[terminal] || GATEWAY_ERRORS.upstream_error;
              return summarize(state, spec.code, spec.status, startedAt, requestId);
            }
            markOutcome(account.id, outcome, {
              message: `upstream envelope code ${codeText}`,
              parseMessage: message,
              authExpired: outcome === 'auth' ? true : undefined,
            });
            // v0.3.9：网关层拒绝（waf/auth）喂 IP 级熔断状态机（与 HTTP 层错误同口径）
            if (outcome === 'waf' || outcome === 'auth') {
              const tripped = breaker.record(account.id, outcome);
              if (tripped) log('warn', 'ip breaker tripped', { kind: outcome, windowMs: IP_BREAKER_WINDOW_MS });
            }
            if (!isRetryableOutcome(outcome, autoSwitch, transportRetries)) break;
            triedIds.add(account.id);
            continue;
          }
          const replayed = { ...upstreamResponse, body: prependToBody(probed.text, probed.iterator) };
          const result = await consumeStream({
            request, response, upstreamResponse: replayed, account, validated, state, markOutcome, log, now,
            bindingState, selection, store, activeAbortRef: () => upstreamHandle,
          });
          if (result.ok && selection.bindingState) {
            try {
              // 锁内合并（P0-2）：并发请求各自的 bindingState 不互相覆盖；await 保证响应完成前落盘
              await store.mergeBindings(selection.bindingState);
            } catch {
              /* 绑定落盘失败不影响响应 */
            }
          }
          if (result.cancelled) state.aborted = true;
          if (result.retryOutcome) {
            // D-1（06-decision-03）：输出前收到流内错误帧，与 HTTP 层错误同路径处理（可换号，耗尽按末次类别映射）
            lastOutcome = result.retryOutcome;
            if (result.retryOutcome === 'transport') transportRetries += 1;
            const terminal = terminalRejectionFor(result.retryOutcome, result.retryMessage, {
              hasImages: validated.hasImages === true,
              codeText: result.retryCodeText || '',
            });
            if (terminal) {
              await endJson(response, openAiError(terminal, terminal === 'image_rejected' ? '' : '业务拒绝'));
              const spec = GATEWAY_ERRORS[terminal] || GATEWAY_ERRORS.upstream_error;
              return summarize(state, spec.code, spec.status, startedAt, requestId);
            }
            if (!isRetryableOutcome(lastOutcome, autoSwitch, transportRetries)) break;
            triedIds.add(account.id);
            continue;
          }
          return summarize(state, result.category, result.status, startedAt, requestId);
        } catch (error) {
          if (error?.code === 'client_aborted' || request.signal?.aborted) {
            state.aborted = true;
            markOutcome(account.id, 'client_cancelled', {});
            await safeEnd(response);
            return summarize(state, 'client_cancelled', 200, startedAt, requestId);
          }
          // 宿主 API 级失败（P1-6）：不计账号结果、不换号
          const failure = hostFailureOf(error);
          if (state.committed) {
            await writeSseError(response, failure.code, failure.message);
            return summarize(state, failure.category, failure.status, startedAt, requestId);
          }
          await endJson(response, openAiError(failure.category), failure.retryAfter ? { 'retry-after': failure.retryAfter } : undefined);
          return summarize(state, failure.category, failure.status, startedAt, requestId);
        } finally {
          runtime.inFlight.set(account.id, Math.max(0, (runtime.inFlight.get(account.id) || 0) - 1));
          if (runtime.inFlight.get(account.id) === 0) runtime.inFlight.delete(account.id);
          if (upstreamHandle) {
            try {
              upstreamHandle.abort('attempt finished');
            } catch {
              /* 幂等 */
            }
          }
          if (activeAbort === upstreamHandle) activeAbort = null;
        }
      }
      // 换号耗尽（A-4）：取最后一次尝试类别；文案含尝试数、不含账号信息
      const category = externalForOutcome(lastOutcome);
      const spec = GATEWAY_ERRORS[category] || GATEWAY_ERRORS.upstream_error;
      await endJson(response, openAiError(category, `已尝试 ${state.attempts} 个账号`));
      return summarize(state, spec.code, spec.status, startedAt, requestId);
    } catch (error) {
      // P0-5：全异常捕获
      const failure = hostFailureOf(error);
      if (state.committed) {
        await writeSseError(response, failure.code, failure.message);
      } else {
        await endJson(response, openAiError(failure.category));
      }
      return summarize(state, failure.category, failure.status, startedAt, requestId);
    } finally {
      if (activeAbort) {
        try {
          activeAbort.abort('request finished');
        } catch {
          /* 幂等 */
        }
      }
    }

    function summarize(current, category, status, started, rid) {
      // P1-9：每请求一条脱敏取证日志（requestId、方法、路径、结果类别、状态、尝试数、耗时、上游调用数）；
      // 同类别 5 秒内合并计数，避免探测流量挤占日志配额。
      const at = now();
      const bucket = logThrottle.get(category);
      if (bucket && at - bucket.at < LOG_THROTTLE_MS) {
        bucket.suppressed += 1;
        return { status, category };
      }
      const suppressed = bucket ? bucket.suppressed : 0;
      logThrottle.set(category, { at, suppressed: 0 });
      log('info', 'gateway request', {
        requestId: rid || undefined,
        method,
        path,
        category,
        status,
        attempts: current.attempts,
        upstreamCalls: current.upstreamCalls,
        durationMs: Math.max(0, at - started),
        streamed: current.streamed,
        cancelled: current.aborted || undefined,
        suppressed: suppressed || undefined,
      });
      return { status, category };
    }
  }

  function shouldRefresh(auth, nowMs) {
    const expiresAt = Number(auth?.expiresAt) || 0;
    return Boolean(expiresAt && nowMs >= expiresAt - 60_000);
  }

  return { spec: GATEWAY_SPEC, handleHttp };
}

/** 流式消费与转换（AC-04/06/08）。committed 锚点 = 首次 response.write 之前。 */
async function consumeStream(ctx) {
  const { request, response, upstreamResponse, account, validated, state, markOutcome, log, now } = ctx;
  const parser = createSseParser();
  const aggregate = createAggregateState(validated.model);
  const tools = createToolCallAccumulator();
  const downstream = { streamed: validated.stream, roleEmitted: false, finishSent: false, bytes: 0, frames: 0 };
  let upstreamError = null;
  let aborted = false;
  let idleTimer = null;
  const markActive = () => {
    if (idleTimer) clearTimeout(idleTimer);
    idleTimer = setTimeout(() => ctx.activeAbortRef()?.abort('idle timeout'), 120_000);
    idleTimer.unref?.();
  };
  const writeDownstream = async (payload, raw = false) => {
    if (aborted || request.signal?.aborted) {
      aborted = true;
      return;
    }
    if (!state.committed) {
      // 首个下游帧之前：设置响应头（发头后不可改状态）
      response.status(200);
      response.setHeader('content-type', SSE_CONTENT_TYPE);
      state.committed = true;
    }
    const text = raw ? payload : `data: ${JSON.stringify(payload)}\n\n`;
    const buffer = Buffer.from(text, 'utf8');
    for (let offset = 0; offset < buffer.length; offset += WRITE_CHUNK_BYTES) {
      await response.write(buffer.subarray(offset, offset + WRITE_CHUNK_BYTES));
    }
    downstream.bytes += buffer.length;
  };
  const consume = (async () => {
    try {
      markActive();
      for await (const block of upstreamResponse.body) {
        if (request.signal?.aborted) {
          aborted = true;
          return;
        }
        const text = typeof block === 'string' ? block : Buffer.from(block).toString('utf8');
        const parsed = parser.feed(text);
        if (parsed.overflow) {
          upstreamError = { kind: 'frame_overflow', codeText: '', message: 'frame too large' };
          return;
        }
        for (const frame of parsed.frames) {
          const event = interpretSseFrame(frame);
          if (event.kind === 'done') return;
          if (event.kind !== 'chunk') continue; // 注释/空/无法解析帧：保守忽略
          const errorInfo = upstreamErrorOf(event.chunk);
          if (errorInfo) {
            upstreamError = { kind: 'error_frame', codeText: errorInfo.codeText, message: errorInfo.message };
            return;
          }
          downstream.frames += 1;
          if (!validated.stream) {
            // 非流式：聚合（上限由 aggregate.overflow 判定）
            if (!aggregate.ingestChunk(event.chunk)) {
              upstreamError = { kind: 'tool_conflict', codeText: '', message: '' };
              return;
            }
            if (aggregate.overflow) {
              upstreamError = { kind: 'aggregate_overflow', codeText: '', message: '' };
              return;
            }
            continue;
          }
          const built = buildDownstreamChunk(event.chunk, validated.model, { hasEmittedRole: downstream.roleEmitted });
          if (built.chunk.choices[0].delta.role) downstream.roleEmitted = true;
          const delta = built.chunk.choices[0].delta;
          if (Array.isArray(delta.tool_calls)) {
            const increment = tools.ingest(delta.tool_calls);
            if (increment === null) {
              upstreamError = { kind: 'tool_conflict', codeText: '', message: '' };
              return;
            }
            if (increment.length === 0) {
              // 空壳 tool_calls（如上游文本回复末尾的空名占位帧）过滤后不转发该字段；
              // 若本帧同时带 finish_reason / usage，仍按普通帧下发，避免丢失终态。
              delete delta.tool_calls;
            } else {
              delta.tool_calls = increment;
            }
          }
          if (Object.keys(delta).length === 0 && !built.finishReason) continue; // 空增量噪声不转发
          await writeDownstream(built.chunk);
          if (built.finishReason) downstream.finishSent = true;
          aggregate.ingestChunk(event.chunk);
          markActive();
        }
      }
    } catch (error) {
      if (error?.code === 'aborted' || request.signal?.aborted) aborted = true;
      else upstreamError = { kind: 'transport', codeText: '', message: String(error?.message || '') };
    } finally {
      if (idleTimer) clearTimeout(idleTimer);
    }
  })();
  await consume;
  if (aborted || request.signal?.aborted) {
    // 客户端断开（AC-08）：已开始输出按「部分完成」登记，不冷却不计错；不再写数据
    markOutcome(account.id, downstream.frames > 0 ? 'success' : 'client_cancelled', {});
    await safeEnd(response);
    return { ok: false, cancelled: true, status: 200, category: 'client_cancelled' };
  }
  if (upstreamError) {
    const outcome = upstreamError.kind === 'error_frame'
      ? classifyChatSignal({ status: 0, codeText: upstreamError.codeText, message: upstreamError.message })
      : upstreamError.kind === 'transport'
        ? 'transport'
        : 'error';
    markOutcome(account.id, outcome, {
      message: `stream ${upstreamError.kind} code ${upstreamError.codeText || '-'}`,
      // D-3（06-decision-03）：流内 auth 类错误 → authExpired:true + 冷却
      authExpired: outcome === 'auth' ? true : undefined,
      // 6004 等业务码的冷却墙钟解析（仅用于冷却计算，不落盘）
      parseMessage: upstreamError.kind === 'error_frame' ? upstreamError.message : undefined,
    });
    log('warn', 'gateway stream failed', {
      accountId: account.id,
      kind: upstreamError.kind,
      code: upstreamError.codeText || undefined,
      frames: downstream.frames,
    });
    if (state.committed) {
      // 已输出：只写一帧错误 + end；不写 [DONE]、不换号、不重放（P0-3）
      const timeout = upstreamError.kind === 'transport' && /timeout|timed out|ETIMEDOUT/i.test(upstreamError.message);
      await writeSseError(response, timeout ? 'upstream_timeout' : 'upstream_error', timeout ? GATEWAY_ERRORS.upstream_timeout.message : GATEWAY_ERRORS.upstream_error.message);
      return { ok: false, status: timeout ? 504 : 502, category: timeout ? 'upstream_timeout' : 'upstream_error' };
    }
    if (upstreamError.kind === 'error_frame') {
      // D-1（06-decision-03）：输出前（未写出任何数据帧）收到流内错误帧 → 把分类 outcome 回传执行循环，
      // 由执行循环按 isRetryableOutcome / autoSwitchOn429 决定换号或按 externalForOutcome 映射（不在此写响应）。
      return {
        ok: false,
        retryOutcome: outcome,
        retryMessage: upstreamError.message,
        retryCodeText: upstreamError.codeText,
        status: 502,
        category: 'upstream_error',
      };
    }
    if (downstream.frames === 0 && validated.stream === false) {
      await endJson(response, openAiError('upstream_error'));
      return { ok: false, status: 502, category: 'upstream_error' };
    }
    // 输出前出错但非流式聚合已有内容：按上游错误返回（可换号由外层处理——此处直接返回 502）
    await endJson(response, openAiError('upstream_error'));
    return { ok: false, status: 502, category: 'upstream_error' };
  }
  // 正常收尾
  if (!validated.stream) {
    // 非流式：空流不伪造成功
    if (!aggregate.hasOutput()) {
      markOutcome(account.id, 'error', { message: 'empty upstream stream' });
      await endJson(response, openAiError('upstream_error'));
      return { ok: false, status: 502, category: 'upstream_error' };
    }
    const completion = aggregate.build();
    markOutcome(account.id, 'success', {});
    await endJson(response, { status: 200, headers: { 'content-type': JSON_CONTENT_TYPE }, body: JSON.stringify(completion) });
    return { ok: true, status: 200, category: 'success' };
  }
  if (downstream.frames === 0) {
    // 流式 0 有效帧（上游只发 [DONE] 或空体）：未向客户端写任何帧，不伪造成功 → 502
    markOutcome(account.id, 'error', { message: 'empty upstream stream' });
    await endJson(response, openAiError('upstream_error'));
    return { ok: false, status: 502, category: 'upstream_error' };
  }
  if (!downstream.finishSent) {
    // 上游无 finish_reason 直接收尾 → 合成终态帧再发 [DONE]
    await writeDownstream({
      id: `chatcmpl-${randomUUID().replace(/-/g, '').slice(0, 24)}`,
      object: 'chat.completion.chunk',
      created: Math.floor(now() / 1000),
      model: validated.model,
      choices: [{ index: 0, delta: {}, finish_reason: aggregate.finishReasonOf() }],
    });
  }
  await writeDownstream('data: [DONE]\n\n', true);
  markOutcome(account.id, 'success', {});
  return { ok: true, status: 200, category: 'success' };
}

async function writeSseError(response, code, message) {
  // type 由 constants.GATEWAY_ERROR_TYPES 查表（与 JSON 错误体同表；未知 code 回落 api_error）
  const type = GATEWAY_ERROR_TYPES[code] || GATEWAY_ERROR_TYPES.upstream_error;
  const frame = `data: ${JSON.stringify({ error: { message, type, param: null, code } })}\n\n`;
  try {
    if (!response.headersSent) response.setHeader('content-type', SSE_CONTENT_TYPE);
    await response.write(Buffer.from(frame, 'utf8'));
    await response.end();
  } catch {
    /* 客户端已断开：write/end 的 reject 已捕获 */
  }
}

async function safeEnd(response) {
  try {
    await response.end();
  } catch {
    /* 已断开 */
  }
}

async function endJson(response, body, extraHeaders) {
  try {
    response.status(body.status);
    for (const [name, value] of Object.entries(body.headers || {})) response.setHeader(name, value);
    if (extraHeaders) {
      for (const [name, value] of Object.entries(extraHeaders)) response.setHeader(name, String(value));
    }
    await response.end(body.body);
  } catch {
    /* 已断开 */
  }
}

/**
 * 探测 2xx 响应的首块：读取至多 64 KiB，判断是 SSE 文本还是 JSON 错误包络。
 * 返回 {text, envelope}；envelope 仅在首块可解析为含业务码的 JSON 对象时非 null。
 * 读取过的文本会由 prependToBody 回放到流首，不丢数据。
 */
async function probeJsonEnvelope(upstreamResponse, signal) {
  const iterator = upstreamResponse.body[Symbol.asyncIterator]();
  let text = '';
  // 读到能判断形态为止（首个 `\n\n` 或 `\r\n\r\n` 或 64 KiB；R2：兼容 CRLF 行尾）
  while (text.length < 64 * 1024) {
    const next = await iterator.next();
    if (next.done) break;
    text += typeof next.value === 'string' ? next.value : Buffer.from(next.value).toString('utf8');
    if (text.includes('\n\n') || text.includes('\r\n\r\n')) break;
  }
  let envelope = null;
  const trimmed = text.trimStart();
  if (trimmed.startsWith('{') && !isSseText(text)) {
    try {
      const parsed = JSON.parse(trimmed);
      if (isPlainObject(parsed)) envelope = parsed;
    } catch {
      envelope = null;
    }
  }
  if (signal?.aborted) throw abortError();
  return { text, envelope, iterator };
}

function isSseText(text) {
  return /(^|\r?\n)\s*data:/.test(String(text || ''));
}

/** 用探测阶段已消费的迭代器重建流：先回放已读文本，再续读剩余块（不丢上游数据）。 */
function prependToBody(text, iterator) {
  return {
    async *[Symbol.asyncIterator]() {
      if (text) yield Buffer.from(text, 'utf8');
      for (;;) {
        const next = await iterator.next();
        if (next.done) return;
        yield next.value;
      }
    },
  };
}

async function readBoundedRequestBody(request) {
  let text = '';
  let bytes = 0;
  for await (const block of request.body) {
    const chunk = typeof block === 'string' ? block : Buffer.from(block).toString('utf8');
    bytes += Buffer.byteLength(chunk, 'utf8');
    if (bytes > MAX_CHAT_BODY_BYTES) {
      throw Object.assign(new Error('request body too large'), { code: 'request_too_large' });
    }
    text += chunk;
  }
  return text;
}

async function readBounded(body, maxBytes, signal) {
  let text = '';
  try {
    for await (const block of body) {
      text += typeof block === 'string' ? block : Buffer.from(block).toString('utf8');
      if (text.length > Math.min(maxBytes, MAX_UPSTREAM_ERROR_BYTES)) {
        text = text.slice(0, Math.min(maxBytes, MAX_UPSTREAM_ERROR_BYTES));
        break;
      }
    }
  } catch {
    /* 读取失败按已有文本归类 */
  }
  if (signal?.aborted) throw abortError();
  return text;
}

function safeParse(text) {
  try {
    const parsed = JSON.parse(text);
    return isPlainObject(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

export { ApiError, GatewayValidationError, MAX_SSE_FRAME_BYTES };

/* WorkBuddy 上游适配层：OAuth 登录、Token 刷新、模型列表与额度查询。
 * 登录口径对齐 WorkBuddy 桌面端/产品接口（国内 www.workbuddy.cn / 国际 www.workbuddy.ai），
 * 通过 host.http.request 发非流式请求。
 */
import { randomUUID } from 'node:crypto';
import {
  ACCEPT_LANGUAGE,
  CHAT_COMPLETIONS_PATH,
  CLIENT_VERSIONS,
  CLI_USER_AGENTS,
  CLI_VERSIONS,
  DAEMON_USER_AGENTS,
  DEFAULT_DOMAIN,
  DEPLOYMENT_TYPE,
  DEVICE_OS_PLATFORM,
  LOGIN_DEVICE_NAME,
  LOGIN_PLATFORMS,
  MAX_QUOTA_PACKAGES,
  OAUTH_ERROR_LABELS,
  OAUTH_PENDING_ACCOUNT_CODE,
  OAUTH_PENDING_TOKEN_CODE,
  ORIGIN_REFERER_ORIGIN,
  ORIGIN_REFERER_REFERER,
  PRODUCT_NAMES,
  UPSTREAM,
} from './constants.js';
import { ApiError, conflict, upstreamError } from './errors.js';
import { randomHex, sha256Hex } from './crypto.js';
import { authExpiresAt, normalizeModels, sanitizeErrorMessage } from './accounts.js';

function headerOf(headers, name) {
  if (!headers || typeof headers !== 'object') return '';
  const target = name.toLowerCase();
  for (const [key, value] of Object.entries(headers)) {
    if (String(key).toLowerCase() === target) {
      return Array.isArray(value) ? value.join('\n') : String(value ?? '');
    }
  }
  return '';
}

export function normalizeBackendUrl(value, fallback) {
  const raw = String(value || fallback || '').trim();
  let url;
  try {
    url = new URL(raw);
  } catch {
    throw conflict('config_invalid', '上游地址格式无效');
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    throw conflict('config_invalid', '上游地址仅支持 http/https');
  }
  if (url.username || url.password || url.search || url.hash) {
    throw conflict('config_invalid', '上游地址不能包含凭据、查询串或片段');
  }
  return `${url.protocol}//${url.host}${url.pathname.replace(/\/+$/, '')}`;
}

export function backendForRealm(realm, config) {
  if (realm === 'global') return normalizeBackendUrl(config.globalBackend, 'https://www.workbuddy.ai');
  return normalizeBackendUrl(config.cnBackend, 'https://www.workbuddy.cn');
}

function hostOf(backend) {
  try {
    return new URL(backend).host;
  } catch {
    return '';
  }
}

const NO_IDENTITY_HEADERS = Object.freeze({
  'x-no-user-id': 'true',
  'x-no-enterprise-id': 'true',
  'x-no-department-info': 'true',
});

// ---------- 登录链路 trace（对齐官方登录观测参数） ----------

export function createLoginTrace() {
  return {
    sessionId: randomUUID(),
    ownerId: randomUUID(),
    spanId: randomHex(8),
  };
}

function traceIdOf(trace) {
  const id = String(trace?.sessionId || '').replace(/-/g, '').toLowerCase();
  return /^[a-f0-9]{32}$/.test(id) ? id : sha256Hex(String(trace?.sessionId || '')) .slice(0, 32);
}

function childSpanOf(trace, kind) {
  return sha256Hex(`${trace.sessionId}\u0000${kind}`).slice(0, 16);
}

function traceparentOf(trace, kind) {
  return `00-${traceIdOf(trace)}-${childSpanOf(trace, kind)}-01`;
}

function traceRootHeaders(trace) {
  const traceId = traceIdOf(trace);
  const spanId = trace.spanId || randomHex(8);
  return {
    'x-trace-id': traceId,
    b3: `${traceId}-${spanId}-1-`,
    'x-b3-traceid': traceId,
    'x-b3-spanid': spanId,
    'x-b3-sampled': '1',
  };
}

function loginDeviceId(trace) {
  const seed = trace.ownerId || trace.sessionId;
  const bytes = Buffer.from(sha256Hex(`login-device:${seed}`).slice(0, 32), 'hex');
  bytes[6] = (bytes[6] & 0x0f) | 0x40;
  bytes[8] = (bytes[8] & 0x3f) | 0x80;
  const hex = bytes.toString('hex');
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

export function decorateAuthUrl(raw, realm, trace) {
  const version = CLIENT_VERSIONS[realm] || CLIENT_VERSIONS.cn;
  let query = `version=${encodeURIComponent(version)}`;
  if (realm !== 'global') {
    query +=
      `&traceparent=${encodeURIComponent(traceparentOf(trace, 'open_external_link'))}` +
      `&loginSessionId=${encodeURIComponent(trace.sessionId)}` +
      `&login_owner_id=${encodeURIComponent(trace.ownerId)}`;
  }
  const hashIndex = raw.indexOf('#');
  const base = hashIndex >= 0 ? raw.slice(0, hashIndex) : raw;
  const fragment = hashIndex >= 0 ? raw.slice(hashIndex) : '';
  const separator = base.includes('?') ? '&' : '?';
  return `${base}${separator}${query}${fragment}`;
}

function loginHeaders({ kind, realm, backend, trace, token = {}, cookie = '' }) {
  const version = CLIENT_VERSIONS[realm] || CLIENT_VERSIONS.cn;
  const headers = {
    accept: 'application/json, text/plain, */*',
    'x-requested-with': 'XMLHttpRequest',
    'x-request-id': randomHex(16),
    'x-product': DEPLOYMENT_TYPE,
    'user-agent': DAEMON_USER_AGENTS[realm] || DAEMON_USER_AGENTS.cn,
    'x-client-version': version,
    'x-client-platform': DEVICE_OS_PLATFORM,
    'x-client-product': PRODUCT_NAMES[realm] || PRODUCT_NAMES.cn,
  };
  if (cookie) headers.cookie = cookie;
  const spanKind =
    kind === 'state'
      ? 'get_auth_state'
      : kind === 'token'
        ? 'get_auth_token'
        : kind === 'accounts'
          ? 'get_account_list'
          : 'get_account';
  if (!(kind === 'state' && realm === 'global')) {
    Object.assign(headers, traceRootHeaders(trace));
  }
  headers.traceparent = traceparentOf(trace, spanKind);
  const host = hostOf(backend);
  if (kind === 'state') {
    headers['content-type'] = 'application/json';
    headers['x-domain'] = host;
    headers['x-custom-channel-id'] = 'unknown';
    if (realm !== 'global') {
      const deviceId = loginDeviceId(trace);
      headers['x-device-id'] = deviceId;
      headers['x-channel-device-id'] = deviceId;
      headers['x-device-name'] = encodeURIComponent(LOGIN_DEVICE_NAME);
    }
    headers['x-no-authorization'] = 'true';
    Object.assign(headers, NO_IDENTITY_HEADERS);
  } else if (kind === 'token') {
    headers['x-no-authorization'] = 'true';
    Object.assign(headers, NO_IDENTITY_HEADERS);
  } else {
    headers.authorization = `Bearer ${token.accessToken || ''}`;
    headers['x-domain'] = token.domain || host;
    if (realm === 'global') Object.assign(headers, NO_IDENTITY_HEADERS);
    else headers['x-no-enterprise-id'] = 'true';
    // v0.3.8：account 调用属管理面，对齐官方桌面端通用头（闸门头/来源域/语言；
    // uid 尚未取得，设备指纹头不发）
    headers['x-codebuddy-request'] = '1';
    headers.origin = ORIGIN_REFERER_ORIGIN[realm] || ORIGIN_REFERER_ORIGIN.cn;
    headers.referer = `${ORIGIN_REFERER_REFERER[realm] || ORIGIN_REFERER_REFERER.cn}/`;
    headers['accept-language'] = ACCEPT_LANGUAGE[realm] || ACCEPT_LANGUAGE.cn;
  }
  return headers;
}

function extractCookies(headers) {
  const raw = headerOf(headers, 'set-cookie');
  if (!raw) return '';
  const pairs = [];
  for (const line of raw.split('\n')) {
    const first = line.split(';')[0].trim();
    if (first.includes('=') && first.length <= 4096) pairs.push(first);
  }
  return pairs.join('; ');
}

/** 积分包名称：去控制字符、限长 80；缺失为空串（UI 回退「积分包」）。 */
function balancePackageName(item) {
  return String(item?.PackageName || item?.SubProductName || item?.PackageCode || '')
    .replace(/[\u0000-\u001f\u007f]/g, '')
    .trim()
    .slice(0, 80);
}

/**
 * 积分包到期时间（v0.3.2）：
 * - 优先 ExpiredTime（非空时），其次 CycleEndTime；上游字符串按北京时间 UTC+8 解析（如 "2026-12-31 23:59:59"）；
 * - 缺失时回退 DeductionEndTime（epoch ms）；均无效 → null。
 */
function parseBalanceExpiry(item) {
  for (const raw of [item?.ExpiredTime, item?.CycleEndTime]) {
    if (typeof raw !== 'string' || !raw.trim()) continue;
    const text = raw.trim();
    if (/^\d{4}-\d{2}-\d{2}[ T]\d{2}:\d{2}:\d{2}$/.test(text)) {
      const date = new Date(`${text.replace(' ', 'T')}+08:00`);
      if (!Number.isNaN(date.getTime())) return date.toISOString();
    } else {
      const ms = Date.parse(text);
      if (Number.isFinite(ms)) return new Date(ms).toISOString();
    }
  }
  const deductionEnd = Number(item?.DeductionEndTime);
  if (Number.isFinite(deductionEnd) && deductionEnd > 0) {
    const date = new Date(deductionEnd);
    if (!Number.isNaN(date.getTime())) return date.toISOString();
  }
  return null;
}

async function sendJson(httpRequest, request) {
  const response = await httpRequest(request);
  const status = Number(response?.status) || 0;
  const text = typeof response?.body === 'string' ? response.body : '';
  let json = null;
  let parseOk = false;
  if (text) {
    try {
      json = JSON.parse(text);
      parseOk = Boolean(json) && typeof json === 'object' && !Array.isArray(json);
    } catch {
      parseOk = false;
    }
  }
  return { status, headers: response?.headers || {}, json, parseOk, text };
}

function envelopeCode(env) {
  if (!env || typeof env !== 'object') return undefined;
  if (Number.isInteger(env.code)) return env.code;
  const response = env.response;
  if (response && typeof response === 'object') {
    const data = response.data;
    if (data && typeof data === 'object' && Number.isInteger(data.code)) return data.code;
    if (Number.isInteger(response.code)) return response.code;
  }
  return undefined;
}

function oauthErrorMessage(code, msg, fallback) {
  const label = OAUTH_ERROR_LABELS[code];
  const safeMsg = sanitizeErrorMessage(msg || '', 160);
  if (label) return `${label}（业务码 ${code}${safeMsg ? `：${safeMsg}` : ''}）`;
  if (safeMsg) return `${safeMsg}（业务码 ${code ?? '未知'}）`;
  return fallback || `WorkBuddy 上游返回业务码 ${code ?? '未知'}`;
}

function throwForEnvelope(res, action, { allowPending = false } = {}) {
  if (res.status >= 500) throw upstreamError('upstream_unavailable', 'WorkBuddy 上游服务暂时不可用');
  const env = res.parseOk ? res.json : null;
  const code = envelopeCode(env);
  if (allowPending && code === OAUTH_PENDING_TOKEN_CODE) return { pending: true, env };
  if (allowPending && code === OAUTH_PENDING_ACCOUNT_CODE) return { pendingAccount: true, env };
  if (res.status === 401 || res.status === 403) {
    if (code !== undefined && OAUTH_ERROR_LABELS[code]) {
      throw upstreamError('upstream_rejected', oauthErrorMessage(code, env?.msg || env?.message, ''), {
        upstreamCode: code,
      });
    }
    throw new ApiError(401, 'auth_failed', `WorkBuddy 上游认证失败（${action}）`);
  }
  if (code !== undefined && code !== 0) {
    throw upstreamError('upstream_rejected', oauthErrorMessage(code, env?.msg || env?.message, ''), {
      upstreamCode: code,
    });
  }
  if (!res.parseOk) throw upstreamError('invalid_response', 'WorkBuddy 上游返回了无法解析的响应');
  return { pending: false, env };
}

/**
 * 对话接口身份画像头（-work 档，对齐桌面端；协议笔记 §3）。
 * 完全由插件常量 + 账号身份字段派生，不读取任何客户端入站头（P1-4）；不含 X-Device-Token。
 */
export function buildChatRequestHeaders(account, auth, { conversationId, requestId } = {}) {
  const realm = account.realm === 'global' ? 'global' : 'cn';
  const headers = {
    ...buildUpstreamHeaders(account, auth, null, Date.now(), { mode: 'daemon' }),
    accept: 'text/event-stream',
    // v0.3.8：用量归因对齐桌面端——x-product 与 X-IDE-* 必须同形态（SaaS + X-IDE-* 的混搭是矛盾指纹）
    'x-product': 'WorkBuddy',
    'x-agent-purpose': 'conversation',
    'x-ide-type': 'WorkBuddy',
    'x-ide-name': 'WorkBuddy',
    'x-ide-version': CLI_VERSIONS[realm],
    'x-private-data': 'true',
    'x-agent-intent': 'craft',
    'x-agent-type': 'main',
    'x-codebuddy-request': '1',
    'x-conversation-id': conversationId,
    'x-conversation-request-id': requestId,
    'x-conversation-message-id': requestId,
    'x-stainless-arch': 'x64',
    'x-stainless-lang': 'js',
    'x-stainless-os': 'MacOS',
    'x-stainless-package-version': '4.90.0',
    'x-stainless-retry-count': '0',
    'x-stainless-runtime': 'node',
    'x-stainless-runtime-version': process.version || 'v26.0.0',
  };
  if (realm === 'global') headers['x-agent-runtime'] = 'local-agent';
  return headers;
}

export function createUpstream({ httpRequest, httpStream = null, now = () => Date.now() }) {
  if (typeof httpRequest !== 'function') throw new Error('httpRequest is required');

  function timeoutMs(config) {
    const value = Number(config?.defaultTimeoutMs);
    return Number.isFinite(value) && value >= 1000 && value <= 30000 ? Math.trunc(value) : 15000;
  }

  function call(req, config) {
    return sendJson(httpRequest, { ...req, timeoutMs: timeoutMs(config) });
  }

  return {
    async startOAuth({ realm, config }) {
      const safeRealm = realm === 'global' ? 'global' : 'cn';
      const backend = backendForRealm(safeRealm, config);
      const trace = createLoginTrace();
      const platform = LOGIN_PLATFORMS[safeRealm];
      const url = `${backend}${UPSTREAM.oauthStatePath}?platform=${encodeURIComponent(platform)}`;
      const headers = loginHeaders({ kind: 'state', realm: safeRealm, backend, trace });
      const res = await call({ url, method: 'POST', headers, body: '{}' }, config);
      const { env } = throwForEnvelope(res, 'oauth state');
      const data = env.data && typeof env.data === 'object' ? env.data : {};
      const state = String(data.state || '').trim();
      const rawAuthUrl = String(data.authUrl || '').trim();
      if (!state || !rawAuthUrl) throw upstreamError('invalid_response', 'WorkBuddy 上游未返回 state/authUrl');
      let parsedUrl;
      try {
        parsedUrl = new URL(rawAuthUrl);
      } catch {
        throw upstreamError('invalid_response', 'WorkBuddy 返回的授权链接无效');
      }
      if (parsedUrl.protocol !== 'https:' && parsedUrl.protocol !== 'http:') {
        throw upstreamError('invalid_response', 'WorkBuddy 返回的授权链接协议无效');
      }
      return {
        state,
        authUrl: decorateAuthUrl(rawAuthUrl, safeRealm, trace),
        cookie: extractCookies(res.headers),
        backend,
        realm: safeRealm,
        trace,
        createdAt: now(),
      };
    },

    async pollOAuthToken(session, config) {
      const trace = session.trace || createLoginTrace();
      const url = `${session.backend}${UPSTREAM.oauthTokenPath}?state=${encodeURIComponent(session.state)}`;
      const headers = loginHeaders({
        kind: 'token',
        realm: session.realm,
        backend: session.backend,
        trace,
        cookie: session.cookie || '',
      });
      const res = await call({ url, method: 'GET', headers }, config);
      const parsed = throwForEnvelope(res, 'oauth token', { allowPending: true });
      if (parsed.pending) return null;
      const env = parsed.env || {};
      const data = env.data && typeof env.data === 'object' ? env.data : {};
      if (typeof data.accessToken === 'string' && data.accessToken.trim()) return data;
      throw upstreamError('invalid_response', 'WorkBuddy OAuth 未返回 accessToken');
    },

    async fetchOAuthAccount(session, token, config) {
      const tokenData = typeof token === 'string' ? { accessToken: token, domain: '' } : token || {};
      const trace = session.trace || createLoginTrace();
      const global = session.realm === 'global';
      const path = global
        ? `${UPSTREAM.oauthAccountPath}?state=${encodeURIComponent(session.state)}`
        : '/v2/plugin/account';
      const url = `${session.backend}${path}`;
      const headers = loginHeaders({
        kind: 'account',
        realm: session.realm,
        backend: session.backend,
        trace,
        token: tokenData,
        cookie: session.cookie || '',
      });
      const res = await call({ url, method: 'GET', headers }, config);
      const parsed = throwForEnvelope(res, 'oauth account', { allowPending: true });
      if (parsed.pendingAccount) return { pending: true, account: null };
      const env = parsed.env || {};
      const account = env.data && typeof env.data === 'object' ? env.data : {};
      if (global) {
        // 官方登录后顺带取一次账号列表快照，失败不影响登录
        try {
          const snapshotHeaders = loginHeaders({
            kind: 'accounts',
            realm: session.realm,
            backend: session.backend,
            trace,
            token: tokenData,
            cookie: session.cookie || '',
          });
          await call(
            {
              url: `${session.backend}/v2/plugin/accounts`,
              method: 'GET',
              headers: snapshotHeaders,
            },
            config,
          );
        } catch {
          /* 快照失败不阻断登录 */
        }
      }
      return { pending: false, account };
    },

    async refreshAuth({ account, auth, config }) {
      const backend = account.backend || backendForRealm(account.realm, config);
      const refreshToken = typeof auth?.refreshToken === 'string' ? auth.refreshToken : '';
      if (!refreshToken) throw new ApiError(401, 'auth_failed', '账号缺少 refreshToken，需要重新授权');
      const trace = createLoginTrace();
      const headers = {
        ...buildUpstreamHeaders(account, auth, config, now(), { mode: 'daemon' }),
        ...traceRootHeaders(trace),
        'x-refresh-token': refreshToken,
        'x-auth-refresh-source': 'plugin',
      };
      const res = await call(
        { url: `${backend}${UPSTREAM.refreshPath}`, method: 'POST', headers, body: '{}' },
        config,
      );
      if (res.status === 401 || res.status === 403) {
        throw new ApiError(401, 'auth_failed', 'WorkBuddy 登录态刷新失败，需要重新授权');
      }
      if (res.status >= 500) throw upstreamError('upstream_unavailable', 'WorkBuddy 上游服务暂时不可用');
      if (!res.parseOk) throw upstreamError('invalid_response', 'WorkBuddy 上游返回了无法解析的响应');
      const code = envelopeCode(res.json);
      if (code !== undefined && code !== 0) {
        throw new ApiError(401, 'auth_failed', 'WorkBuddy 登录态刷新失败，需要重新授权');
      }
      const env = res.json && typeof res.json === 'object' ? res.json : {};
      const data = env.data && typeof env.data === 'object' ? env.data : null;
      if (!data) throw upstreamError('invalid_response', 'WorkBuddy Token 刷新响应缺少 data');
      const nowMs = now();
      const newAuth = { ...auth, ...data };
      newAuth.refreshToken = newAuth.refreshToken || refreshToken;
      newAuth.domain = newAuth.domain || auth.domain || '';
      newAuth.lastRefreshTime = nowMs;
      const expiresIn = Number(newAuth.expiresIn);
      if (Number.isFinite(expiresIn) && expiresIn > 0) {
        newAuth.expiresAt = nowMs + expiresIn * 1000;
      }
      const refreshExpiresIn = Number(newAuth.refreshExpiresIn);
      if (Number.isFinite(refreshExpiresIn) && refreshExpiresIn > 0) {
        newAuth.refreshExpiresAt = nowMs + refreshExpiresIn * 1000;
      }
      return newAuth;
    },

    async fetchModels({ account, auth, config }) {
      const backend = account.backend || backendForRealm(account.realm, config);
      const enterpriseKey = account.accountType === 'personal' ? 'personal' : account.enterpriseId || 'personal';
      const url = `${backend}${UPSTREAM.modelsPath(enterpriseKey)}`;
      const res = await call(
        {
          url,
          method: 'GET',
          headers: buildUpstreamHeaders(account, auth, config, now(), { mode: 'cli' }),
        },
        config,
      );
      const { env } = throwForEnvelope(res, 'models');
      const payload = env.data && typeof env.data === 'object' ? env.data : {};
      const models = [];
      if (Array.isArray(payload.models)) {
        models.push(...payload.models);
      } else if (Array.isArray(payload.agents)) {
        for (const agent of payload.agents) {
          if (!agent || typeof agent !== 'object' || !Array.isArray(agent.models)) continue;
          for (const item of agent.models) {
            if (typeof item === 'string' && item) models.push({ id: item });
            else if (item && typeof item === 'object' && item.id) models.push(item);
          }
        }
      }
      return normalizeModels(models);
    },

    /**
     * /v2/chat/completions 流式调用（host.http.stream，沿用 http.request 权限）。
     * 返回 {status, headers, body(AsyncIterable), abort(reason?)}；宿主 API 级失败按 error.code 抛出。
     */
    async streamChat({ account, auth, config, body, signal, conversationId }) {
      if (typeof httpStream !== 'function') {
        throw new ApiError(503, 'service_unavailable', '宿主未提供流式出站能力');
      }
      const backend = account.backend || backendForRealm(account.realm, config);
      const requestId = randomHex(16);
      const headers = buildChatRequestHeaders(account, auth, {
        conversationId: conversationId || randomHex(16),
        requestId,
      });
      return httpStream({
        url: `${backend}${CHAT_COMPLETIONS_PATH}`,
        method: 'POST',
        headers,
        body: JSON.stringify(body),
        signal,
      });
    },

    async fetchBalance({ account, auth, config }) {
      const backend = account.backend || backendForRealm(account.realm, config);
      const url = `${backend}${UPSTREAM.balancePath}`;
      // v0.3.8：billing 域对齐官方白名单类形态——单段 UA、无 x-product、标准 accept-language
      const headers = buildUpstreamHeaders(account, auth, config, now(), { mode: 'billing' });
      const res = await call({ url, method: 'POST', headers, body: '{}' }, config);
      const { env } = throwForEnvelope(res, 'balance');
      const accounts = env?.data?.Response?.Data?.Accounts;
      if (!Array.isArray(accounts)) return { total: null, remain: null, known: false, expiresAt: null, packages: [] };
      let total = 0;
      let remain = 0;
      let seen = false;
      let earliestExpiresAt = null;
      const packages = [];
      for (const item of accounts) {
        if (!item || typeof item !== 'object') continue;
        if (item.CapacityUnit && item.CapacityUnit !== 'credits') continue;
        seen = true;
        const size = Number(item.CapacitySize) || 0;
        const cycleRemain = Number(item.CycleCapacityRemain) || 0;
        total += size;
        remain += cycleRemain;
        if (cycleRemain > 0) {
          const expiresAt = parseBalanceExpiry(item);
          packages.push({ name: balancePackageName(item), total: size, remain: cycleRemain, expiresAt });
          if (expiresAt && (!earliestExpiresAt || expiresAt < earliestExpiresAt)) earliestExpiresAt = expiresAt;
        }
      }
      packages.sort((a, b) => {
        if (a.expiresAt && b.expiresAt && a.expiresAt !== b.expiresAt) return a.expiresAt < b.expiresAt ? -1 : 1;
        if (a.expiresAt && !b.expiresAt) return -1;
        if (!a.expiresAt && b.expiresAt) return 1;
        return b.remain - a.remain;
      });
      return seen
        ? {
            total,
            remain,
            known: true,
            expiresAt: earliestExpiresAt,
            packages: packages.slice(0, MAX_QUOTA_PACKAGES),
          }
        : { total: null, remain: null, known: false, expiresAt: null, packages: [] };
    },

    /**
     * 每日签到状态查询 / 领取（v0.2.4 追加）：国内 / 国际同路径，base 取 backendForRealm；
     * 请求体为字面 '{}'，请求头纯 buildUpstreamHeaders（daemon 档，与身份画像一致，无新增头、无 X-Device-Token）。
     * 返回原始 {status, headers, json, parseOk}，不在本层归类——三源错误分类见 checkin.js（T-07.3）。
     */
    async fetchCheckinStatus({ account, auth, config }) {
      const backend = account.backend || backendForRealm(account.realm, config);
      return sendJson(httpRequest, {
        url: `${backend}${UPSTREAM.checkinStatusPath}`,
        method: 'POST',
        headers: buildUpstreamHeaders(account, auth, config, now(), { mode: 'billing' }),
        body: '{}',
        timeoutMs: timeoutMs(config),
      });
    },

    async claimDailyCheckin({ account, auth, config }) {
      const backend = account.backend || backendForRealm(account.realm, config);
      return sendJson(httpRequest, {
        url: `${backend}${UPSTREAM.checkinClaimPath}`,
        method: 'POST',
        headers: buildUpstreamHeaders(account, auth, config, now(), { mode: 'billing' }),
        body: '{}',
        timeoutMs: timeoutMs(config),
      });
    },

    /**
     * 官方补偿活动状态查询（v0.3.9）：POST /v2/billing/meter/compensation-status。
     * active=false 是「当前无补偿活动」的正常 200 返回，不是错误。
     * 返回原始 {status, headers, json, parseOk}，语义判定在 checkin.js。
     */
    async fetchCompensationStatus({ account, auth, config }) {
      const backend = account.backend || backendForRealm(account.realm, config);
      return sendJson(httpRequest, {
        url: `${backend}${UPSTREAM.compensationStatusPath}`,
        method: 'POST',
        headers: buildUpstreamHeaders(account, auth, config, now(), { mode: 'billing' }),
        body: '{}',
        timeoutMs: timeoutMs(config),
      });
    },

    /** 官方补偿活动领取（v0.3.9）：POST /v2/billing/meter/claim-compensation，返回 credit。 */
    async claimCompensation({ account, auth, config }) {
      const backend = account.backend || backendForRealm(account.realm, config);
      return sendJson(httpRequest, {
        url: `${backend}${UPSTREAM.claimCompensationPath}`,
        method: 'POST',
        headers: buildUpstreamHeaders(account, auth, config, now(), { mode: 'billing' }),
        body: '{}',
        timeoutMs: timeoutMs(config),
      });
    },

    /**
     * 对话活跃上报（v0.3.9）：POST /v2/report，body 为单元素事件数组（照抄官方客户端
     * chat_request_send 事件全量字段形状——上游按字段形状识别，缺字段可能被静默丢弃）。
     * conversationId / requestId 由调用方生成（无需真实会话，服务端不校验一致性）。
     * 企业号不调用（growth 体系 403，发了就是零收益异常流量——门控在 checkin.js）。
     */
    async reportChatActivity({ account, auth, config, conversationId, requestId, modelId, modelName }) {
      const backend = account.backend || backendForRealm(account.realm, config);
      const event = buildChatReportEvent({
        uid: String(account.uid || ''),
        conversationId: String(conversationId || ''),
        requestId: String(requestId || conversationId || ''),
        modelId: modelId || 'deepseek-v4-flash',
        modelName: modelName || modelId || 'deepseek-v4-flash',
      });
      return sendJson(httpRequest, {
        url: `${backend}${UPSTREAM.reportPath}`,
        method: 'POST',
        headers: buildUpstreamHeaders(account, auth, config, now(), { mode: 'billing' }),
        body: JSON.stringify([event]),
        timeoutMs: timeoutMs(config),
      });
    },
  };
}

/**
 * chat_request_send 事件构造（v0.3.9）：字段名/形状/默认值照抄官方客户端抓包口径
 * （参考社区逆向实现实测），一个不缺——userId 缺失时服务端 200 但静默丢弃。
 */
export function buildChatReportEvent({ uid, conversationId, requestId, modelId, modelName, timestamp }) {
  const nowMs = Number.isFinite(timestamp) ? timestamp : Date.now();
  const effectiveRequestId = String(requestId || conversationId || '');
  const effectiveModelId = modelId || 'deepseek-v4-flash';
  const effectiveModelName = modelName || effectiveModelId;
  return {
    eventCode: 'chat_request_send',
    timestamp: nowMs,
    reportDelay: 0,
    mode: 'craft',
    conversationId,
    requestId: effectiveRequestId,
    inputLength: 12,
    requestModelId: effectiveModelId,
    requestModelName: effectiveModelName,
    isPlan: false,
    isAutoExecuteTerminal: false,
    isAutoModify: false,
    codebaseEnable: false,
    maxToken: 0,
    maxSteps: 0,
    temperature: 0,
    maxRetries: 0,
    mentionContexts: [],
    knowledgeId: [],
    knowledgeName: [],
    codebaseId: '',
    mentionContextCount: 0,
    command: '',
    expertId: '',
    recommendId: '',
    skillId: '',
    skillCount: 0,
    totalCount: 0,
    fileUri: '',
    presentAt: nowMs,
    traceId: '',
    rootRequestId: effectiveRequestId,
    parentConversationId: conversationId,
    agentName: 'default',
    agentType: 'conversation',
    userId: uid,
  };
}

/** 构造上游请求头（对齐官方桌面端/CLI 身份画像；不含 X-Machine-ID/X-Session-ID）。 */
/**
 * 账号级稳定设备指纹（v0.3.8）：按 uid + 用途盐派生 36 hex，跨重启恒定、账号间互异。
 * 官方桌面端每台设备有稳定标识；多账号共用一台宿主时若缺失/漂移会被上游按设备指纹关联风控。
 * 盐用插件自有前缀（不与账号数据耦合）；uid 为空不派生。
 */
export function deriveAccountStableID(uid, purpose) {
  return sha256Hex(`wbx-adapter:${purpose}:${String(uid || '')}`).slice(0, 36);
}

/**
 * 上游管理面通用请求头（models / balance / checkin / refresh 共用）。
 * v0.3.8 对齐官方桌面端管理面指纹（2026-12-24 管理面全 401、chat 画像对齐路径未受影响的对照结论；
 * 参考社区逆向实现 workbuddy2api-panel 的实测口径）：
 * - `x-codebuddy-request: 1`：官方客户端风控闸门头，所有 API 请求必带；
 * - `origin` / `referer` / `accept-language`：按 realm 对齐官方客户端；
 * - `x-machine-id` / `x-session-id`：账号级稳定设备指纹（uid 派生，uid 空不发）；
 * - 个人账号（无企业 ID）显式 `x-no-enterprise-id: 1`，避免按缺省判定；
 * - billing 域（balance / checkin）UA 用单段 `WorkBuddy/<ver>`（官方白名单类形态），且不发 `x-product`。
 */
export function buildUpstreamHeaders(account, auth, config, nowMs = Date.now(), options = {}) {
  const realm = account.realm === 'global' ? 'global' : 'cn';
  const mode = options.mode === 'cli' ? 'cli' : options.mode === 'billing' ? 'billing' : 'daemon';
  const version = CLIENT_VERSIONS[realm];
  const origin = ORIGIN_REFERER_ORIGIN[realm];
  const headers = {
    'content-type': 'application/json',
    accept: 'application/json',
    authorization: `Bearer ${auth?.accessToken || ''}`,
    'x-requested-with': 'XMLHttpRequest',
    'x-request-id': randomHex(16),
    origin,
    referer: `${ORIGIN_REFERER_REFERER[realm]}/`,
    'accept-language': ACCEPT_LANGUAGE[realm],
    'x-codebuddy-request': '1',
    'user-agent': (mode === 'cli' ? CLI_USER_AGENTS : DAEMON_USER_AGENTS)[realm],
    'x-client-version': version,
    'x-client-platform': DEVICE_OS_PLATFORM,
    'x-client-product': PRODUCT_NAMES[realm],
    'x-domain': String(auth?.domain || DEFAULT_DOMAIN[realm]),
  };
  // v0.3.8：管理面（models / balance / checkin / refresh）不发 x-product——官方桌面端仅 chat 归因发
  // （社区逆向口径）；billing 域 UA 用单段 WorkBuddy/<ver>，models/refresh 保持三段式。
  if (mode === 'billing') {
    headers['user-agent'] = `WorkBuddy/${version}`;
  }
  if (account.uid) {
    headers['x-user-id'] = String(account.uid);
    headers['x-machine-id'] = deriveAccountStableID(account.uid, 'machine');
    headers['x-session-id'] = deriveAccountStableID(account.uid, 'session');
  }
  if (account.enterpriseId) {
    headers['x-enterprise-id'] = String(account.enterpriseId);
    headers['x-tenant-id'] = String(account.enterpriseId);
  } else {
    headers['x-no-enterprise-id'] = '1';
  }
  if (account.departmentFullName) headers['x-department-info'] = String(account.departmentFullName);
  return headers;
}

export function shouldRefreshAuth(auth, nowMs = Date.now(), skewMs = 60_000) {
  const expiresAt = authExpiresAt(auth);
  if (!expiresAt) return false;
  return nowMs >= expiresAt - skewMs;
}

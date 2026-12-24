/* 测试替身：内存 Host API + 模拟 WorkBuddy 上游（产品 OAuth/刷新/模型/额度）。 */
import assert from 'node:assert/strict';

export function hostError(code, message) {
  const error = new Error(message);
  error.code = code;
  return error;
}

function isPlainObject(value) {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

export function createFakeHost({ config = {}, httpHandler = null } = {}) {
  const state = {
    config: {
      credentialKey: 'wb-test-credential-key',
      defaultRealm: 'cn',
      cnBackend: 'https://www.workbuddy.cn',
      globalBackend: 'https://www.workbuddy.ai',
      sessionAffinity: true,
      autoSwitchOn429: true,
      maxAccountsPerRequest: 3,
      defaultCooldownSeconds: 300,
      publicBaseUrlOverride: '',
      ...config,
    },
    logs: [],
    httpCalls: [],
    httpHandler,
  };
  const host = {
    config: {
      async get() {
        return { ...state.config };
      },
    },
    http: {
      async request(req) {
        state.httpCalls.push(structuredClone(req));
        if (typeof state.httpHandler === 'function') return state.httpHandler(req);
        throw hostError('network_denied', '未配置 http 处理器');
      },
    },
    log: {
      async write(entry) {
        state.logs.push(structuredClone(entry));
        return { ok: true };
      },
    },
  };
  return { host, state };
}

function headerOf(headers, name) {
  if (!headers || typeof headers !== 'object') return '';
  const target = name.toLowerCase();
  for (const [key, value] of Object.entries(headers)) {
    if (String(key).toLowerCase() === target) return String(value ?? '');
  }
  return '';
}

const CN_BACKEND = 'https://www.workbuddy.cn';
const GLOBAL_BACKEND = 'https://www.workbuddy.ai';

export function createFakeWorkbuddyBackend({
  cnBackend = CN_BACKEND,
  globalBackend = GLOBAL_BACKEND,
  uid = 'wb-uid-1001',
  enterpriseId = 'ent-2001',
  nickname = '测试账号',
  accountType = 'enterprise',
  departmentFullName = '研发部',
  domain = 'www.workbuddy.cn',
  accessToken = 'access-token-old-123',
  refreshToken = 'refresh-token-old-123',
} = {}) {
  const auth = {
    accessToken,
    refreshToken,
    tokenType: 'Bearer',
    expiresIn: 3600,
    domain,
    refreshExpiresIn: 7_776_000,
  };
  const calls = [];
  let tokenPolls = 0;
  let accountPolls = 0;
  let tokenReady = false;
  let tokenErrorCode = null;
  let accountInfo = { uid, enterpriseId, nickname, type: accountType, departmentFullName };
  let accountPending = false;
  let refreshCount = 0;
  let refreshShouldFail = false;
  let modelsShouldFail = false;
  let balanceShouldFail = false;
  let modelsPayload = {
    models: [
      { id: 'deepseek-v4-pro', name: 'DeepSeek V4 Pro', credits: 'x0.05' },
      { id: 'glm-5.2', name: 'GLM 5.2', credits: 'x0.00 credits' },
    ],
  };
  let balanceAccounts = [
    { CapacityUnit: 'credits', CapacitySize: 1000, CycleCapacityRemain: 750, CapacityUsed: 250 },
    { CapacityUnit: 'tokens', CapacitySize: 999, CycleCapacityRemain: 1 },
  ];
  let stateSeq = 0;
  let lastState = '';
  const issuedStates = new Map();
  const requestIds = new Set();

  function json(status, payload, extraHeaders = {}) {
    return {
      status,
      headers: { 'content-type': 'application/json', ...extraHeaders },
      body: JSON.stringify(payload),
    };
  }

  function verifyLoginCommonHeaders(req, realm) {
    const headers = req.headers || {};
    if (headers['x-product'] !== 'SaaS') return 'x-product';
    if (headerOf(headers, 'x-requested-with') !== 'XMLHttpRequest') return 'x-requested-with';
    if (!/^[a-f0-9]{32}$/.test(headerOf(headers, 'x-request-id'))) return 'x-request-id';
    const requestId = headerOf(headers, 'x-request-id');
    if (requestIds.has(requestId)) return 'reused-request-id';
    requestIds.add(requestId);
    if (headerOf(headers, 'x-client-platform') !== 'macos') return 'x-client-platform';
    const version = realm === 'global' ? '5.12.5' : '5.13.1';
    if (headerOf(headers, 'x-client-version') !== version) return 'x-client-version';
    const product = realm === 'global' ? 'workbuddy-ai' : 'WorkBuddy';
    if (headerOf(headers, 'x-client-product') !== product) return 'x-client-product';
    const ua = headerOf(headers, 'user-agent');
    if (realm === 'global') {
      if (!ua.startsWith('workbuddy-ai/5.12.5 workbuddy-ai/5.12.5 CLI/2.181.0')) return 'ua-global';
    } else if (!ua.startsWith('WorkBuddy/5.13.1 WorkBuddy/5.13.1 CLI/2.185.0')) {
      return 'ua-cn';
    }
    if (!/^00-[a-f0-9]{32}-[a-f0-9]{16}-01$/.test(headerOf(headers, 'traceparent'))) {
      return 'traceparent';
    }
    if (headers.origin || headers.referer) return 'legacy-origin';
    return '';
  }

  function verifyAuthHeaders(req, { requireCli = false } = {}) {
    const headers = req.headers || {};
    if (!String(headers.authorization || '').startsWith('Bearer ')) return false;
    if (!headerOf(headers, 'x-client-version')) return false;
    if (headerOf(headers, 'x-client-platform') !== 'macos') return false;
    if (!/^[a-f0-9]{32}$/.test(headerOf(headers, 'x-request-id'))) return false;
    // v0.3.8 管理面对齐官方桌面端：闸门头必带；设备指纹头存在时必须是 36 hex；
    // 个人账号显式 x-no-enterprise-id: 1；origin/referer 按 realm（cn=codebuddy.cn）。
    if (headerOf(headers, 'x-codebuddy-request') !== '1') return false;
    for (const name of ['x-machine-id', 'x-session-id']) {
      const value = headerOf(headers, name);
      if (value && !/^[a-f0-9]{36}$/.test(value)) return false;
    }
    // 企业头与 x-no-enterprise-id 恰好二选一（个人号显式声明无企业，企业号发企业/租户头）
    const hasEnterprise = Boolean(headers['x-enterprise-id']);
    if (hasEnterprise === Boolean(headerOf(headers, 'x-no-enterprise-id'))) return false;
    const referer = headerOf(headers, 'referer');
    if (!referer.startsWith('https://www.codebuddy.cn/') && !referer.startsWith('https://www.workbuddy.ai/')) return false;
    const lang = headerOf(headers, 'accept-language');
    if (lang !== 'zh-CN' && lang !== 'en-US') return false;
    if (requireCli && !headerOf(headers, 'user-agent').includes('WorkBuddy/') && !headerOf(headers, 'user-agent').startsWith('WorkBuddy/')) {
      return false;
    }
    return true;
  }

  async function httpRequest(req) {
    calls.push(structuredClone(req));
    const url = new URL(req.url);
    const origin = `${url.protocol}//${url.host}`;
    const realm = origin === globalBackend ? 'global' : origin === cnBackend ? 'cn' : null;
    const path = url.pathname;
    const method = String(req.method || 'GET').toUpperCase();
    const headers = req.headers || {};
    if (!realm) return json(404, { code: 404, msg: 'unexpected backend' });

    if (path === '/v2/plugin/auth/state' && method === 'POST') {
      if (url.searchParams.get('platform') !== (realm === 'global' ? 'workbuddy-ai' : 'workbuddy')) {
        return json(400, { code: 400, msg: 'platform invalid' });
      }
      const problem = verifyLoginCommonHeaders(req, realm);
      if (problem) return json(400, { code: 400, msg: `headers invalid: ${problem}` });
      if (headers['content-type'] !== 'application/json') return json(400, { code: 400, msg: 'content-type' });
      if (headers['x-domain'] !== url.host) return json(400, { code: 400, msg: 'x-domain' });
      if (headers['x-custom-channel-id'] !== 'unknown') return json(400, { code: 400, msg: 'channel' });
      if (headers['x-no-authorization'] !== 'true') return json(400, { code: 400, msg: 'no-auth' });
      if (realm === 'cn') {
        if (!/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(String(headers['x-device-id'] || ''))) {
          return json(400, { code: 400, msg: 'x-device-id' });
        }
        if (headers['x-device-id'] !== headers['x-channel-device-id']) return json(400, { code: 400, msg: 'channel-device' });
        if (headers['x-device-name'] !== 'MacBook%20Pro') return json(400, { code: 400, msg: 'device-name' });
        if (!headers['x-trace-id'] || !headers['b3']) return json(400, { code: 400, msg: 'trace root' });
      } else if (headers['x-device-id'] || headers['x-device-name']) {
        return json(400, { code: 400, msg: 'global device headers' });
      }
      stateSeq += 1;
      lastState = `state-secret-${stateSeq}`;
      const authUrl = `https://auth.example.test/authorize?state=${encodeURIComponent(lastState)}`;
      issuedStates.set(lastState, { realm });
      return json(
        200,
        { code: 0, msg: '', data: { state: lastState, authUrl } },
        { 'set-cookie': `wb_sid=sess-${stateSeq}; Path=/; HttpOnly` },
      );
    }

    if (path === '/v2/plugin/auth/token' && method === 'GET') {
      const state = url.searchParams.get('state');
      const issued = issuedStates.get(state);
      if (!issued) return json(200, { code: 11217, msg: 'login ing' });
      const problem = verifyLoginCommonHeaders(req, issued.realm);
      if (problem) return json(400, { code: 400, msg: `headers invalid: ${problem}` });
      if (headers['x-no-authorization'] !== 'true') return json(400, { code: 400, msg: 'missing no-auth header' });
      tokenPolls += 1;
      if (tokenErrorCode !== null) return json(200, { code: tokenErrorCode, msg: 'fatal login error' });
      if (!tokenReady) return json(200, { code: 11217, msg: 'login ing' });
      return json(200, {
        code: 0,
        msg: '',
        data: {
          accessToken: auth.accessToken,
          refreshToken: auth.refreshToken,
          tokenType: auth.tokenType,
          expiresIn: auth.expiresIn,
          domain: auth.domain,
          refreshExpiresIn: auth.refreshExpiresIn,
        },
      });
    }

    if (
      (path === '/v2/plugin/account' && realm === 'cn') ||
      (path === '/v2/plugin/login/account' && realm === 'global')
    ) {
      if (realm === 'global' && !url.searchParams.get('state')) return json(400, { code: 400, msg: 'state required' });
      if (!verifyAuthHeaders(req)) return json(401, { code: 401, msg: 'invalid headers' });
      if (headers.authorization !== `Bearer ${auth.accessToken}`) return json(401, { code: 401, msg: 'invalid token' });
      if (realm === 'global' && headers['x-no-user-id'] !== 'true') {
        return json(400, { code: 400, msg: 'global account no-identity' });
      }
      if (!headers['x-domain']) return json(400, { code: 400, msg: 'missing x-domain' });
      accountPolls += 1;
      if (accountPending) return json(200, { code: 12151, msg: 'account pending' });
      return json(200, { code: 0, msg: '', data: accountInfo });
    }

    if (path === '/v2/plugin/accounts' && realm === 'global' && method === 'GET') {
      return json(200, { code: 0, msg: '', data: { accounts: [] } });
    }

    if (path === '/v2/plugin/auth/token/refresh' && method === 'POST') {
      if (headers['x-auth-refresh-source'] !== 'plugin') return json(400, { code: 400, msg: 'bad refresh source' });
      if (!headers['x-refresh-token']) return json(401, { code: 401, msg: 'missing refresh token' });
      if (!verifyAuthHeaders(req)) return json(401, { code: 401, msg: 'invalid refresh headers' });
      if (!headers['x-trace-id']) return json(400, { code: 400, msg: 'missing trace root' });
      if (refreshShouldFail) return json(200, { code: 12153, msg: 'Offline user session not found' });
      refreshCount += 1;
      auth.accessToken = `access-token-refreshed-${refreshCount}`;
      auth.refreshToken = `refresh-token-refreshed-${refreshCount}`;
      return json(200, {
        code: 0,
        msg: '',
        data: {
          accessToken: auth.accessToken,
          refreshToken: auth.refreshToken,
          tokenType: 'Bearer',
          expiresIn: 7200,
          refreshExpiresIn: 7_776_000,
          domain: auth.domain,
        },
      });
    }

    if (path.startsWith('/v2/enterprises/') && path.endsWith('/models') && method === 'GET') {
      if (!verifyAuthHeaders(req, { requireCli: true })) return json(401, { code: 401, msg: 'invalid headers' });
      if (headers.authorization !== `Bearer ${auth.accessToken}`) return json(401, { code: 401, msg: 'invalid token' });
      if (modelsShouldFail) return json(503, { code: 503, msg: 'models unavailable' });
      return json(200, { code: 0, msg: '', data: modelsPayload });
    }

    if (path === '/v2/billing/meter/get-user-resource' && method === 'POST') {
      if (!verifyAuthHeaders(req)) return json(401, { code: 401, msg: 'invalid headers' });
      if (headers.authorization !== `Bearer ${auth.accessToken}`) return json(401, { code: 401, msg: 'invalid token' });
      if (headers['accept-language'] !== (realm === 'global' ? 'en-US' : 'zh-CN')) {
        return json(400, { code: 400, msg: 'accept-language' });
      }
      if (balanceShouldFail) return json(500, { code: 500, msg: 'billing unavailable' });
      return json(200, {
        code: 0,
        msg: '',
        data: { Response: { Data: { Accounts: balanceAccounts } } },
      });
    }

    return json(404, { code: 404, msg: 'not found' });
  }

  return {
    calls,
    get auth() {
      return { ...auth };
    },
    get state() {
      return lastState;
    },
    get tokenPolls() {
      return tokenPolls;
    },
    get accountPolls() {
      return accountPolls;
    },
    get refreshCount() {
      return refreshCount;
    },
    httpRequest,
    completeLogin() {
      tokenReady = true;
    },
    resetLogin() {
      tokenReady = false;
      tokenErrorCode = null;
      accountPending = false;
    },
    failTokenWithCode(code) {
      tokenErrorCode = code;
    },
    setAccountPending(value) {
      accountPending = value;
    },
    setAccountInfo(info) {
      accountInfo = { ...accountInfo, ...info };
    },
    failRefresh(value) {
      refreshShouldFail = value;
    },
    failModels(value) {
      modelsShouldFail = value;
    },
    failBalance(value) {
      balanceShouldFail = value;
    },
    setModelsPayload(payload) {
      modelsPayload = payload;
    },
    setBalanceAccounts(accounts) {
      balanceAccounts = accounts;
    },
    setAuth(patch) {
      Object.assign(auth, patch);
    },
    backendForRealm(realm) {
      return realm === 'global' ? globalBackend : cnBackend;
    },
  };
}

export function makeAuthJson({
  uid = 'wb-uid-1001',
  enterpriseId = 'ent-2001',
  nickname = '测试账号',
  type = 'enterprise',
  departmentFullName = '研发部',
  domain = 'www.workbuddy.cn',
  accessToken = 'imported-access-token-123',
  refreshToken = 'imported-refresh-token-123',
  expiresIn = 3600,
  nowMs = Date.now(),
} = {}) {
  return JSON.stringify({
    auth: {
      accessToken,
      refreshToken,
      tokenType: 'Bearer',
      domain,
      lastRefreshTime: nowMs,
      expiresIn,
      expiresAt: nowMs + expiresIn * 1000,
      refreshExpiresIn: 7_776_000,
      refreshExpiresAt: nowMs + 7_776_000 * 1000,
    },
    account: { uid, enterpriseId, nickname, type, departmentFullName },
  });
}

export function apiCall(service, method, path, body, query = {}) {
  const [cleanPath, queryString = ''] = String(path).split('?');
  const parsedQuery = {};
  for (const [key, value] of new URLSearchParams(queryString)) parsedQuery[key] = value;
  return service
    .handleApi({
      method,
      path: cleanPath,
      query: { ...parsedQuery, ...query },
      headers: { 'content-type': 'application/json' },
      body: body === undefined ? '' : JSON.stringify(body),
      contentType: 'application/json',
    })
    .then((response) => ({ status: response.status, data: JSON.parse(response.body) }));
}

export function assertNoSecretsInValue(value, secrets) {
  const text = JSON.stringify(value);
  for (const secret of secrets) {
    assert.equal(text.includes(secret), false, `泄露了敏感值：${secret}`);
  }
}

export function headerOfRequest(req, name) {
  return headerOf(req?.headers, name);
}

/* ---------- v0.2.0 网关测试替身（先于功能实现，AC-13.3） ---------- */

const ALLOWED_RESPONSE_HEADERS = new Set([
  'content-type',
  'content-disposition',
  'retry-after',
  'www-authenticate',
  'openai-processing-ms',
  'x-ratelimit-limit',
  'x-ratelimit-remaining',
  'x-ratelimit-reset',
]);

function abortReject(reason = 'aborted') {
  return Promise.reject(Object.assign(new Error(reason), { code: reason }));
}

/**
 * handleHttp `request` 替身（忠实契约）：headers 小写白名单子集；body 为 AsyncIterable<Uint8Array>（块 ≤16 KiB）；
 * signal 可在测试中 abort（abort 后 body 迭代抛 code:'aborted'）。
 */
export function createFakeRequest({
  method = 'GET',
  path = '/',
  query = {},
  headers = {},
  bodyText = '',
  requestId = 'req-test-0001',
  signal,
} = {}) {
  const controller = new AbortController();
  const lower = {};
  for (const [key, value] of Object.entries(headers)) lower[String(key).toLowerCase()] = String(value);
  const chunks = [];
  for (let offset = 0; offset < Buffer.byteLength(bodyText, 'utf8'); offset += 16 * 1024) {
    chunks.push(Buffer.from(bodyText, 'utf8').subarray(offset, offset + 16 * 1024));
  }
  const request = {
    method: String(method).toUpperCase(),
    path,
    query,
    headers: lower,
    requestId,
    signal: signal || controller.signal,
    abort: (reason) => controller.abort(reason),
    async *[Symbol.asyncIterator]() {},
  };
  request.body = (async function* iterate() {
    for (const chunk of chunks) {
      if (request.signal.aborted) throw Object.assign(new Error('aborted'), { code: 'aborted' });
      yield chunk;
    }
    if (request.signal.aborted) throw Object.assign(new Error('aborted'), { code: 'aborted' });
  })();
  return request;
}

/**
 * handleHttp `response` 替身（忠实契约）：status(200–599)/setHeader 仅发头前且白名单；首次 write 自动发头
 *（默认 200 + application/octet-stream）；write 返回 Promise（writeDelayMs 模拟慢客户端背压）；
 * end 幂等；abort 后 write reject aborted、end 后 write reject closed；单块 >16 KiB 抛错。
 */
export function createFakeResponse({ writeDelayMs = 0 } = {}) {
  const response = {
    statusCode: 200,
    headers: {},
    headersSent: false,
    writableEnded: false,
    aborted: false,
    writes: [],
    get bodyText() {
      return Buffer.concat(this.writes).toString('utf8');
    },
    status(code) {
      if (response.headersSent) throw Object.assign(new Error('headers already sent'), { code: 'invalid_response' });
      if (!Number.isInteger(code) || code < 200 || code > 599) {
        throw Object.assign(new Error('invalid status'), { code: 'invalid_response' });
      }
      response.statusCode = code;
      return response;
    },
    setHeader(name, value) {
      if (response.headersSent) throw Object.assign(new Error('headers already sent'), { code: 'invalid_response' });
      const lower = String(name).toLowerCase();
      if (!ALLOWED_RESPONSE_HEADERS.has(lower)) {
        throw Object.assign(new Error(`header not allowed: ${lower}`), { code: 'invalid_response' });
      }
      response.headers[lower] = String(value);
      return response;
    },
    async write(chunk) {
      if (response.writableEnded) throw Object.assign(new Error('closed'), { code: 'closed' });
      if (response.aborted) throw Object.assign(new Error('aborted'), { code: 'aborted' });
      const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk, 'utf8');
      if (buffer.length > 16 * 1024) throw Object.assign(new Error('chunk too large'), { code: 'invalid_response' });
      response.headersSent = true;
      response.writes.push(Buffer.from(buffer));
      if (writeDelayMs > 0) await new Promise((resolve) => setTimeout(resolve, writeDelayMs));
      return true;
    },
    async end(chunk) {
      if (response.writableEnded) return;
      if (response.aborted) throw Object.assign(new Error('aborted'), { code: 'aborted' });
      if (chunk !== undefined) {
        const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk, 'utf8');
        response.headersSent = true;
        response.writes.push(Buffer.from(buffer));
      }
      response.headersSent = true;
      response.writableEnded = true;
    },
    async json(status, body) {
      response.status(status);
      response.setHeader('content-type', 'application/json');
      await response.end(JSON.stringify(body));
    },
    abort() {
      response.aborted = true;
    },
  };
  return response;
}

/** 把 handleHttp 调用包装为 {status, body(json), raw, response}。 */
export async function callGateway(service, reqOptions, responseOptions = {}) {
  const response = createFakeResponse(responseOptions);
  const request = createFakeRequest(reqOptions);
  await service.handleHttp(request, response);
  let body = null;
  try {
    body = JSON.parse(response.bodyText);
  } catch {
    body = null;
  }
  return { status: response.statusCode, body, raw: response.bodyText, response, request };
}

/** SSE 文本 → data 帧数组（忽略注释/空行；[DONE] 保留为字符串 '[DONE]'）。 */
export function parseSseFrames(text) {
  const frames = [];
  for (const block of String(text).split('\n\n')) {
    for (const line of block.split('\n')) {
      const trimmed = line.trim();
      if (!trimmed.startsWith('data:')) continue;
      const payload = trimmed.slice(5).trim();
      if (payload === '[DONE]') frames.push('[DONE]');
      else frames.push(JSON.parse(payload));
    }
  }
  return frames;
}

/** 错误包络三形态构造器（协议笔记 §5）：top | error-nested | data；数字/字符串 code 双态。 */
export function wbEnvelope(shape, { code, msg, asString = false } = {}) {
  const value = asString ? String(code) : Number(code);
  if (shape === 'error-nested') return { error: { data: { code: value, msg } } };
  if (shape === 'data') return { data: { code: value, msg } };
  return { code: value, msg };
}

/** 把 SSE 脚本步骤渲染为上游文本块序列（每步一块）。 */
export function renderSseScript(steps, { chunkId = 'chatcmpl-upstream-1' } = {}) {
  const blocks = [];
  let created = 0;
  const wrap = (payload) => `data: ${JSON.stringify({ id: chunkId, object: 'chat.completion.chunk', created, model: 'upstream-model', ...payload })}\n\n`;
  for (const step of steps) {
    if (step.t === 'frame') {
      created += 1;
      const choice = { index: 0, ...(step.delta ? { delta: step.delta } : {}), ...(step.message ? { message: step.message } : {}) };
      if (step.finish_reason !== undefined) choice.finish_reason = step.finish_reason;
      blocks.push(
        wrap({
          choices: [choice],
          ...(step.usage ? { usage: step.usage } : {}),
          ...(step.errorNull ? { error: null } : {}),
        }),
      );
    } else if (step.t === 'raw') {
      blocks.push(step.text);
    } else if (step.t === 'errorFrame') {
      blocks.push(`data: ${JSON.stringify({ error: { message: step.message || 'upstream error', code: String(step.code), requestId: 'upstream-req-1' } })}\n\n`);
    } else if (step.t === 'errorNull') {
      blocks.push(wrap({ choices: [{ index: 0, delta: {} }], error: null }));
    } else if (step.t === 'done') {
      blocks.push('data: [DONE]\n\n');
    } else if (step.t === 'stall') {
      blocks.push({ stallMs: step.ms ?? 50 });
    } else if (step.t === 'abort') {
      blocks.push({ abort: true });
    }
  }
  return blocks;
}

/**
 * host.http.stream 假实现（挂到 createFakeHost）。按脚本返回 {status, headers, body, abort}。
 * 脚本种类：{kind:'sse', steps} | {kind:'http', status, envelope, headers?} | {kind:'fail', code}
 *          | {kind:'midStreamAbort'} | {kind:'hang'}。
 */
export function attachFakeHttpStream(fake, scripts) {
  const state = fake.state;
  state.streamCalls = [];
  state.streamAborts = [];
  fake.host.http.stream = async (req) => {
    state.streamCalls.push({
      url: req.url,
      method: req.method,
      headers: structuredClone(req.headers || {}),
      body: req.body,
      hasSignal: Boolean(req.signal),
    });
    const auth = String(req.headers?.authorization || '');
    const script = typeof scripts === 'function' ? scripts(req, state.streamCalls.length) : scripts[auth] || scripts.default;
    if (!script) throw hostError('network_denied', '未配置流式处理器');
    if (script.kind === 'fail') throw hostError(script.code, script.message || 'stream failed');
    if (script.kind === 'http') {
      return {
        status: script.status,
        headers: { 'content-type': 'application/json', ...(script.headers || {}) },
        body: (async function* gen() {
          yield Buffer.from(JSON.stringify(script.envelope ?? { code: 500, msg: 'error' }), 'utf8');
        })(),
        abort() {},
      };
    }
    if (script.kind === 'hang') {
      return {
        status: 200,
        headers: { 'content-type': 'text/event-stream' },
        body: (async function* gen() {
          await new Promise(() => {});
          yield Buffer.from('');
        })(),
        abort() {},
      };
    }
    const blocks = renderSseScript(script.steps || []);
    let aborted = false;
    return {
      status: 200,
      headers: { 'content-type': 'text/event-stream' },
      body: (async function* gen() {
        for (const block of blocks) {
          if (aborted || req.signal?.aborted) {
            throw Object.assign(new Error('aborted'), { code: 'aborted' });
          }
          if (typeof block === 'string') {
            yield Buffer.from(block, 'utf8');
            continue;
          }
          if (block.abort) {
            throw Object.assign(new Error('出站响应中断'), { code: 'network_denied' });
          }
          if (block.stallMs) await new Promise((resolve) => setTimeout(resolve, block.stallMs));
        }
      })(),
      abort(reason) {
        aborted = true;
        state.streamAborts.push(String(reason || ''));
      },
    };
  };
}

/** 快捷：配置一个返回固定 SSE 脚本的流式出站。 */
export function sseScript(steps) {
  return { kind: 'sse', steps };
}

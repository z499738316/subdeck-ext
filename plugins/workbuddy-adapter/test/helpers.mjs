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
    if (headers['x-machine-id'] || headers['x-session-id']) return false;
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
      if (headers['accept-language'] !== (realm === 'global' ? 'en' : 'zh')) {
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

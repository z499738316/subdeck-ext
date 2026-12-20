/* WorkBuddy 适配器常量与平台能力占位。 */
export const PLUGIN_ID = 'workbuddy-adapter';
export const PLUGIN_VERSION = '0.1.0';

export const REALMS = Object.freeze(['cn', 'global']);
export const REALM_LABELS = Object.freeze({ cn: '国内版', global: '国际版' });
export const DEFAULT_REALM = 'cn';
export const DEFAULT_BACKENDS = Object.freeze({
  cn: 'https://www.workbuddy.cn',
  global: 'https://www.workbuddy.ai',
});
export const DEFAULT_DOMAIN = Object.freeze({ cn: 'www.workbuddy.cn', global: 'www.workbuddy.ai' });
export const LOGIN_PLATFORMS = Object.freeze({ cn: 'workbuddy', global: 'workbuddy-ai' });
export const CLIENT_VERSIONS = Object.freeze({ cn: '5.13.1', global: '5.12.5' });
export const CLI_VERSIONS = Object.freeze({ cn: '2.185.0', global: '2.181.0' });
export const PRODUCT_NAMES = Object.freeze({ cn: 'WorkBuddy', global: 'workbuddy-ai' });
export const DAEMON_USER_AGENTS = Object.freeze({
  cn: 'WorkBuddy/5.13.1 WorkBuddy/5.13.1 CLI/2.185.0',
  global: 'workbuddy-ai/5.12.5 workbuddy-ai/5.12.5 CLI/2.181.0',
});
export const CLI_USER_AGENTS = Object.freeze({
  cn: 'WorkBuddy/5.13.1 WorkBuddy/5.13.1 CLI/2.185.0',
  global: 'WorkBuddy/5.12.5 workbuddy-ai/5.12.5 CLI/2.181.0',
});
export const DEPLOYMENT_TYPE = 'SaaS';
export const DEVICE_OS_PLATFORM = 'macos';
export const LOGIN_DEVICE_NAME = 'MacBook Pro';
export const OAUTH_PENDING_TOKEN_CODE = 11217;
export const OAUTH_PENDING_ACCOUNT_CODE = 12151;
export const OAUTH_ERROR_LABELS = Object.freeze({
  12005: '授权席位已满',
  11212: '授权已过期',
  11216: '试用已过期',
  11140: '账号受限或触发风控',
  12153: '登录会话已失效',
});
export const OAUTH_SESSION_TTL_MS = 10 * 60 * 1000;
export const DEFAULT_REFRESH_EXPIRES_IN = 7_776_000;

export const DEFAULT_CONFIG = Object.freeze({
  credentialKey: '',
  defaultRealm: DEFAULT_REALM,
  cnBackend: DEFAULT_BACKENDS.cn,
  globalBackend: DEFAULT_BACKENDS.global,
  sessionAffinity: true,
  autoSwitchOn429: true,
  maxAccountsPerRequest: 3,
  defaultCooldownSeconds: 300,
  publicBaseUrlOverride: '',
});

export const MAX_AUTH_JSON_BYTES = 64 * 1024;
export const MAX_ACCOUNTS = 200;
export const MAX_KEYS = 100;
export const MAX_MODELS_PER_ACCOUNT = 200;

export const BINDING_TTL_MS = 30 * 24 * 3600 * 1000;
export const ACTIVE_BINDING_WINDOW_MS = 5 * 60 * 1000;
export const SWITCH_WINDOW_MS = 60 * 1000;
export const MAX_SESSION_SWITCHES = 3;
export const ERROR_WINDOW_MS = 5 * 60 * 1000;
export const ERROR_THRESHOLD = 5;
export const ANTI_COLLISION_MS = 100;

export const UPSTREAM = Object.freeze({
  oauthStatePath: '/v2/plugin/auth/state',
  oauthTokenPath: '/v2/plugin/auth/token',
  oauthAccountPath: '/v2/plugin/login/account',
  refreshPath: '/v2/plugin/auth/token/refresh',
  modelsPath: (enterpriseKey) => `/v2/enterprises/${encodeURIComponent(enterpriseKey)}/models`,
  balancePath: '/v2/billing/meter/get-user-resource',
});

/** WorkBuddy 对外网关预写规格；宿主提供公共入口与流式能力前不可用。 */
export const GATEWAY_SPEC = Object.freeze({
  available: false,
  reason: 'host_public_http_missing',
  routePath: '/plugin-http/workbuddy',
  openaiPaths: Object.freeze(['/v1/chat/completions', '/v1/models']),
  requiredHostCapabilities: Object.freeze([
    'publicHttp route /plugin-http/<id>/*',
    'handleHttp streaming response (SSE/backpressure/abort)',
    'host.http.stream streaming outbound',
  ]),
  note: '当前版本已预写 OpenAI Chat 入口校验与 HTTP 处理骨架；账号池调度已就绪，待宿主提供公共入口与流式能力后接入。',
});

export const ACCOUNT_STATUS = Object.freeze({
  ACTIVE: 'active',
  COOLING: 'cooling',
  QUOTA_EXHAUSTED: 'quota_exhausted',
  AUTH_EXPIRED: 'auth_expired',
  DISABLED: 'disabled',
});

export const OUTCOMES = Object.freeze({
  SUCCESS: 'success',
  QUOTA: 'quota',
  QUOTA_WINDOW: 'quota_window',
  RESTRICTED: 'restricted',
  AUTH: 'auth',
  TEMPORARY: 'temporary',
  ERROR: 'error',
  MODERATION: 'moderation',
  CLIENT_ERROR: 'client_error',
  TRANSPORT: 'transport',
});

export const RETRYABLE_OUTCOMES = Object.freeze([
  OUTCOMES.QUOTA,
  OUTCOMES.QUOTA_WINDOW,
  OUTCOMES.RESTRICTED,
  OUTCOMES.AUTH,
  OUTCOMES.TEMPORARY,
  OUTCOMES.ERROR,
  OUTCOMES.TRANSPORT,
]);

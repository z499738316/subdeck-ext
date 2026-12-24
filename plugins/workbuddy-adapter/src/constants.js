/* WorkBuddy 适配器常量与平台能力占位。 */
export const PLUGIN_ID = 'workbuddy-adapter';
export const PLUGIN_VERSION = '0.3.10';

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

/**
 * 管理面出站 Origin/Referer/Accept-Language（v0.3.8，对齐官方桌面端）：
 * cn realm 官方客户端 Origin/Referer 用 codebuddy.cn 域（社区逆向实测口径），Accept-Language zh-CN；
 * global 用 workbuddy.ai + en-US。
 */
export const ORIGIN_REFERER_ORIGIN = Object.freeze({
  cn: 'https://www.codebuddy.cn',
  global: 'https://www.workbuddy.ai',
});
export const ORIGIN_REFERER_REFERER = Object.freeze({
  cn: 'https://www.codebuddy.cn',
  global: 'https://www.workbuddy.ai',
});
export const ACCEPT_LANGUAGE = Object.freeze({ cn: 'zh-CN', global: 'en-US' });

/**
 * 登录失效（authExpired）账号的复活探测间隔（v0.3.8）：
 * 失效账号不再被永久逐出自动刷新——每超过该间隔就随批次探测一次（models 可达即复活并清计数）。
 * 教训（参考社区实现 同类口径）：网关规则变化 / 临时抖动会造成一次性 401，「一次失败即判死」
 * 会导致可自愈账号永远无法恢复（其记录显示曾出现 13 个号全部误判的历史）。
 */
export const AUTH_REVIVE_RETRY_MS = 6 * 3600 * 1000;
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
  autoRefresh: '900',
  publicBaseUrlOverride: '',
});

/**
 * 自动刷新间隔（秒）→ 毫秒；off 不调度（v0.2.9，页面内自动刷新积分/模型）。
 * v0.3.7：默认 300 → 900（5 分钟 × 全账号 × models+balance 的整点心跳是上游风控特征，
 * 2026-12-24 全池登录态被上游集中作废，降频 + 抖动 + 洗牌降低再犯概率），并新增 30 分钟 / 1 小时档位。
 */
export const AUTO_REFRESH_MS = Object.freeze({
  off: 0,
  60: 60_000,
  300: 300_000,
  900: 900_000,
  1800: 1_800_000,
  3600: 3_600_000,
});

/** 自动刷新间隔抖动比例（v0.3.7）：下一轮间隔 = interval ± interval × 该比例，打散固定节律。 */
export const AUTO_REFRESH_JITTER_RATIO = 0.2;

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
/** FEFO 调度（v0.3.5）：临近到期积分纳入排序权重的窗口（7 天）。 */
export const EXPIRY_FEFO_WINDOW_MS = 7 * 24 * 3600 * 1000;

export const UPSTREAM = Object.freeze({
  chatCompletionsPath: '/v2/chat/completions',
  oauthStatePath: '/v2/plugin/auth/state',
  oauthTokenPath: '/v2/plugin/auth/token',
  oauthAccountPath: '/v2/plugin/login/account',
  refreshPath: '/v2/plugin/auth/token/refresh',
  modelsPath: (enterpriseKey) => `/v2/enterprises/${encodeURIComponent(enterpriseKey)}/models`,
  balancePath: '/v2/billing/meter/get-user-resource',
  checkinStatusPath: '/v2/billing/meter/checkin-activity-status',
  checkinClaimPath: '/v2/billing/meter/daily-checkin',
  compensationStatusPath: '/v2/billing/meter/compensation-status',
  claimCompensationPath: '/v2/billing/meter/claim-compensation',
  reportPath: '/v2/report',
});

/** WorkBuddy 对外网关规格（v0.2.0 起可用）：宿主公共路由 `/plugin-http/<id>/*` + handleHttp + host.http.stream。 */
export const GATEWAY_SPEC = Object.freeze({
  available: true,
  reason: '',
  routePath: '/plugin-http/workbuddy-adapter',
  publicBasePath: '/plugin-http/workbuddy-adapter/v1',
  openaiPaths: Object.freeze(['/v1/chat/completions', '/v1/models']),
  note: 'OpenAI 兼容网关数据面：插件自管 wbk_ Key 鉴权，账号池调度，上游 /v2/chat/completions 流式调用后转换为 OpenAI Chat 响应。',
});

/** 网关数据面边界常量（P0-4：一切客户端可控数据必须有远小于宿主上限的插件级上界）。 */
export const MAX_CHAT_BODY_BYTES = 4 * 1024 * 1024; // 请求体上限（流式累计计入），裁决 06-decision-02 第 1 条
export const MAX_IMAGES_PER_REQUEST = 8; // v0.3.0 图片输入：单请求最多图片段数
export const MAX_IMAGE_URL_LENGTH = 2 * 1024 * 1024; // 单张 data URL / https 图片地址字符串上限（2 MiB）
export const MAX_QUOTA_PACKAGES = 20; // v0.3.2 积分包到期明细：账号视图/落盘最多保留的积分包条数
export const MAX_SSE_FRAME_BYTES = 1024 * 1024; // 上游单帧缓冲上限
export const MAX_AGGREGATE_BYTES = 4 * 1024 * 1024; // 非流式聚合（content+reasoning+工具参数合计）上限
export const MAX_TOOL_CALLS = 64; // 单响应工具调用条数上限
// v0.3.6：1000 → 4000。Claude Code 等长会话 agent 一轮工具调用会产生多条消息，
// 单会话很容易超过 1000 条（请求体仍远小于 4 MiB）；字节上限 MAX_CHAT_BODY_BYTES 仍是主边界。
export const MAX_MESSAGES = 4000;
export const MAX_TOOLS = 64;
export const MAX_SESSION_KEY_LENGTH = 128;
export const MAX_UPSTREAM_ERROR_BYTES = 64 * 1024; // 上游错误体有界读取
export const WRITE_CHUNK_BYTES = 16 * 1024; // 宿主单块上限（按 UTF-8 字节切分）
export const MAX_TRANSPORT_RETRIES = 1; // 网络层失败重试硬上限（P1-6）
export const CHAT_COMPLETIONS_PATH = '/v2/chat/completions';
export const DEFAULT_SYSTEM_PROMPT =
  'You are a helpful assistant. Respond in the same language as the user\'s message.';
export const CLIENT_FINGERPRINT_PREFIXES = Object.freeze([
  'You are Claude Code,',
  'You are Claude Code',
  'You are a Claude agent,',
  'x-anthropic-billing-header:',
]);
export const GATEWAY_ERROR_TYPES = Object.freeze({
  invalid_api_key: 'authentication_error',
  invalid_request_error: 'invalid_request_error',
  model_not_found: 'invalid_request_error',
  content_policy_violation: 'invalid_request_error',
  quota_exceeded: 'quota_exceeded_error',
  rate_limit_exceeded: 'rate_limit_error',
  upstream_error: 'api_error',
  upstream_timeout: 'gateway_timeout_error',
  service_unavailable: 'service_unavailable_error',
  not_found: 'invalid_request_error',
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
  /** v0.3.9：裸 403（WAF/IP/指纹维度频控，无业务码）——短冷却，与 11140 受限分域。 */
  WAF: 'waf',
  TEMPORARY: 'temporary',
  ERROR: 'error',
  MODERATION: 'moderation',
  CLIENT_ERROR: 'client_error',
  TRANSPORT: 'transport',
});

/**
 * WAF（裸 403）账号级短冷却秒数（v0.3.9）：
 * 403 拦的是出口 IP/指纹而非账号本身，长冷却只会白白闲置健康号；
 * 参考 WAF 频控窗口取 10 分钟，连续命中由 IP 级熔断兜底。
 */
export const WAF_COOLDOWN_SECONDS = 600;

/**
 * IP 级熔断参数（v0.3.9）：滑动窗内不同账号命中同类网关层拒绝达阈值 → fail-fast。
 * 60s 窗 / 阈值 2（两个不同号 60s 内接连被拦已是 IP 级证据，更早止损少放大一次轮转）。
 */
export const IP_BREAKER_WINDOW_MS = 60 * 1000;
export const IP_BREAKER_THRESHOLD = 2;

/** 每日自动签到（v0.2.4）：数据文件名（固定常量；路径不含任何用户输入）。阈值常量集中在 src/checkin.js。 */
export const CHECKIN_RECORDS_FILE = 'checkin-records.json';
export const CHECKIN_SETTINGS_FILE = 'checkin-settings.json';

export const RETRYABLE_OUTCOMES = Object.freeze([
  OUTCOMES.QUOTA,
  OUTCOMES.QUOTA_WINDOW,
  OUTCOMES.RESTRICTED,
  OUTCOMES.AUTH,
  OUTCOMES.WAF,
  OUTCOMES.TEMPORARY,
  OUTCOMES.ERROR,
  OUTCOMES.TRANSPORT,
]);

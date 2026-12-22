/*
 * 代码级常量：出站主机/路径/请求头白名单、配置默认值、上限与错误文案。
 * 安全红线 T-01：主机名与路径只来自本文件的冻结常量映射表，绝不字符串拼接。
 */

/** 区服 → 出站主机映射（Object.freeze；唯一事实来源）。 */
export const REGION_HOSTS = Object.freeze({
  cn: 'open.bigmodel.cn',
  intl: 'api.z.ai',
});

/** 区服 → 页面显示名。 */
export const REGION_LABELS = Object.freeze({
  cn: '智谱国内',
  intl: 'Z.ai 国际站',
});

/** 监控端点路径（恰 3 条常量 GET，不可拼接）。 */
export const ENDPOINT_PATHS = Object.freeze({
  quotaLimit: '/api/monitor/usage/quota/limit',
  modelUsage: '/api/monitor/usage/model-usage',
  toolUsage: '/api/monitor/usage/tool-usage',
});

export const ENDPOINT_NAMES = Object.freeze({
  quotaLimit: 'quota_limit',
  modelUsage: 'model_usage',
  toolUsage: 'tool_usage',
});

/** 出站请求头白名单（键集合恰为此；authorization 值 = Key 原值，无 Bearer 前缀）。 */
export const REQUEST_HEADERS = Object.freeze({
  accept: 'application/json',
  'accept-language': 'zh-CN',
  'content-type': 'application/json',
});

export const PLUGIN_ID = 'glm-quota';
export const PLUGIN_VERSION = '0.1.0';

/** 默认配置（region 查表未命中回落 cn；autoRefresh 未命中回落 '300'）。 */
export const DEFAULT_CONFIG = Object.freeze({
  region: 'cn',
  autoRefresh: '300',
});

/** 自动刷新间隔（秒）→ 毫秒；off 不调度。 */
export const AUTO_REFRESH_MS = Object.freeze({
  off: 0,
  60: 60_000,
  300: 300_000,
  900: 900_000,
});

/** 手动/自动/进入页面/归零统一的最小刷新间隔（安全红线 T-11：≥10 秒，取 15 秒）。 */
export const MIN_REFRESH_INTERVAL_MS = 15_000;

/** 上游响应体插件侧上限（宿主上限 5 MiB，插件自设 1 MiB）。 */
export const MAX_RESPONSE_BYTES = 1024 * 1024;

/** 出站超时（host.http.request 100–30000）。 */
export const UPSTREAM_TIMEOUT_MS = 15_000;

/** Key 校验（T-01-4）：trim 后非空、≤512、可见 ASCII、无空白。 */
export const API_KEY_MAX_LENGTH = 512;
export const API_KEY_PATTERN = /^[\x21-\x7e]+$/;

/** 响应归一化上限（T-06-5）。 */
export const MAX_LIMIT_ITEMS = 50;
export const MAX_MODEL_ITEMS = 200;
export const MAX_TOOL_ITEMS = 500;
export const MAX_USAGE_DETAILS = 50;
export const MAX_LEVEL_LENGTH = 32;
export const MAX_NAME_LENGTH = 128;
export const MAX_UNIT_LENGTH = 32;
/** UI 展示层字符串上限（02 §13-5：后端截断到 64）。 */
export const MAX_DISPLAY_LENGTH = 64;

/** 时间戳合法窗口（T-06-4）：不早于当前时刻前 24 小时、不晚于后 400 天。 */
export const TS_MIN_PAST_MS = 24 * 3600_000;
export const TS_MAX_FUTURE_MS = 400 * 24 * 3600_000;

/** 错误类别（AC-05 五类，固定文案映射；页面与后端共用）。 */
export const ERROR_MESSAGES = Object.freeze({
  auth: 'API Key 无效或无权限，请到插件配置中检查',
  rate_limit: '请求过于频繁，请稍后再试',
  upstream: '智谱服务暂时不可用，请稍后重试',
  network: '无法连接智谱服务，请检查网络',
  format: '智谱接口返回格式已变化，部分数据无法展示',
});

/** 到期缺失固定文案（AC-04-2 逐字）。 */
export const EXPIRY_MISSING_MESSAGE = '智谱用量接口未提供订阅到期时间，请以智谱控制台为准';

/** 额度窗口识别（A-4 双命名兼容；T-06 只按已知路径取值）。 */
export const LIMIT_TYPE_FIVE_HOUR = 'TOKENS_LIMIT';
export const LIMIT_TYPE_WEEKLY = 'Token usage(Weekly)';
export const LIMIT_TYPE_MCP = 'TIME_LIMIT';

/**
 * TOKENS_LIMIT 的 unit（数字分类码）→ 窗口。
 * 社区参考实现表明 5 小时与周额度的 type 同为 TOKENS_LIMIT、靠 unit 区分，但 unit 的具体取值含义未经真实 Key 确认：
 * 首版留空，识别退回「按重置时间距今的窗口长度」；真实验证后在此表填入即可（无需改逻辑）。
 */
export const UNIT_WINDOWS = Object.freeze({});

/** 按重置时间区分窗口：5 小时窗口的重置距现在不超过 5 小时（留 1 小时余量）；再长的视为周窗口。 */
export const FIVE_HOUR_WINDOW_MAX_MS = 6 * 3600_000;

/** 下一班周窗口重置的最远距离（7 天 + 余量）；超出视为不可信、不据此识别。 */
export const WEEKLY_WINDOW_MAX_MS = 8 * 86_400_000;

/**
 * MCP 工具用量：接口（参考实现佐证）在 data.totalUsage 下给出若干固定计数器，而非按工具的数组。
 * 字段名 → 显示名为代码内常量映射（不依赖上游字符串）；数值缺失的计数器不列出。
 */
export const TOOL_COUNTERS = Object.freeze([
  Object.freeze({ field: 'totalNetworkSearchCount', name: 'Network Searches' }),
  Object.freeze({ field: 'totalWebReadMcpCount', name: 'Web Reads' }),
  Object.freeze({ field: 'totalZreadMcpCount', name: 'ZRead Calls' }),
]);

/** 页面接口路由白名单（T-05）。 */
export const API_ROUTES = Object.freeze({
  status: { method: 'GET', path: '/status' },
  refresh: { method: 'POST', path: '/refresh' },
});

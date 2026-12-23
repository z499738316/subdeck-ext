/*
 * 代码级常量：出站主机/路径/方法/请求头白名单、query 白名单、枚举表、配置默认值、上限与错误文案。
 * 安全红线 T-01/T-19：主机名、路径、方法只来自本文件的冻结常量映射表，绝不字符串拼接。
 * T-21：新增 4 条常量 GET 路径 + 1 条常量 POST 路径；/api/biz/ 下只允许 reset/list 与 reset/use 两条。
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

/**
 * 出站端点路径（恰 4 条 GET + 1 条 POST，不可拼接；T-21-1）。
 * usage-detail 一条路径按 usageType=MODEL / MCP 各调一次（AC-16-1 的 ④⑤）。
 * 0.1.0 的 model-usage / tool-usage 随功能移除，不留休眠常量（T-21-1）。
 */
export const ENDPOINT_PATHS = Object.freeze({
  quotaLimit: '/api/monitor/usage/quota/limit',
  resetList: '/api/biz/customer-package-reset/list',
  activity: '/api/monitor/token-usage/activity',
  usageDetail: '/api/monitor/token-usage/usage-detail',
  resetUse: '/api/biz/customer-package-reset/use',
});

/** 每条路径的 HTTP 方法（T-19-1：方法来自按端点冻结的表，传输函数不接收调用方自由传入的 method）。 */
export const ENDPOINT_METHODS = Object.freeze({
  quotaLimit: 'GET',
  resetList: 'GET',
  activity: 'GET',
  usageDetail: 'GET',
  resetUse: 'POST',
});

/** 日志端点名（logger 白名单枚举；T-27-1：新增 4 个常量名，use 不走 endpoint 键）。 */
export const ENDPOINT_NAMES = Object.freeze({
  quotaLimit: 'quota_limit',
  resetList: 'reset_list',
  activity: 'activity',
  detailModel: 'detail_model',
  detailMcp: 'detail_mcp',
});

/**
 * 每个端点允许进入 query 的键与取值规则（T-21-2）：
 *   - { const: v }：值必须精确等于常量才进入 URL（activity/detail 的 type=1、reset/list 的 targetType=PERSONAL）。
 *   - { enum: [...] }：值必须命中枚举表（usage-detail 的 usageType）。
 *   - 'time'：时间参数，必须匹配时间串正则（由调用方按 Asia/Shanghai 显式生成）。
 * 任何页面入参、配置值、上游响应字段都不进入出站 URL（T-21-4）。
 */
export const ENDPOINT_QUERY_RULES = Object.freeze({
  quotaLimit: Object.freeze([]),
  resetList: Object.freeze([Object.freeze(['targetType', Object.freeze({ const: 'PERSONAL' })])]),
  activity: Object.freeze([
    Object.freeze(['startTime', 'time']),
    Object.freeze(['endTime', 'time']),
    Object.freeze(['type', Object.freeze({ const: '1' })]),
  ]),
  usageDetail: Object.freeze([
    Object.freeze(['startTime', 'time']),
    Object.freeze(['endTime', 'time']),
    Object.freeze(['type', Object.freeze({ const: '1' })]),
    Object.freeze(['usageType', Object.freeze({ enum: Object.freeze(['MODEL', 'MCP']) })]),
  ]),
  resetUse: Object.freeze([]),
});

/** 时间参数串格式（T-21-2：生成结果仍须匹配同一正则才进 URL）。 */
export const TIME_PARAM_PATTERN = /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/;

/** 出站请求头白名单（键集合恰为此；authorization 值 = Key 原值，无 Bearer 前缀）。 */
export const REQUEST_HEADERS = Object.freeze({
  accept: 'application/json',
  'accept-language': 'zh-CN',
  'content-type': 'application/json',
});

export const PLUGIN_ID = 'glm-quota';
export const PLUGIN_VERSION = '0.3.2';

/** 默认配置（region 查表未命中回落 cn；autoRefresh 未命中回落 '900'——0.3.2 预取后每轮数据更耐用）。 */
export const DEFAULT_CONFIG = Object.freeze({
  region: 'cn',
  autoRefresh: '900',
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

/**
 * 0.3.1（A-29）：维度切换 / 自选应用声明的冷却间隔——取红线 T-11 下限 10 秒。
 * 上游上界核算：最短间隔触发源 × 每 15s 一轮 5 GET → 任何 60s 窗口 ≤ 30 请求，远低于宿主 120 次/分钟；
 * 手动刷新等其余触发源仍按 MIN_REFRESH_INTERVAL_MS（15 秒）。
 */
export const RANGE_REFRESH_INTERVAL_MS = 10_000;

/** 上游响应体插件侧上限（宿主上限 5 MiB，插件自设 1 MiB）。 */
export const MAX_RESPONSE_BYTES = 1024 * 1024;

/** 只读查询出站超时（host.http.request 100–30000）。 */
export const UPSTREAM_TIMEOUT_MS = 15_000;

/** use 写请求出站超时（01 裁决 5：30 秒）。 */
export const RESET_USE_TIMEOUT_MS = 30_000;

/** POST body 长度上限（T-19-4：自设 ≤1 KiB，超限视为数据异常、不出站）。 */
export const MAX_USE_BODY_BYTES = 1024;

/** 使用成功后追加刷新前的等待（A-16：约 2 秒、不超过 5 秒）。 */
export const RESET_USE_REFRESH_DELAY_MS = 2_000;

/** 冷却绕过标记的有效期（T-28-2：一次性、有时效，超时作废；由第一次刷新消费，页面不可设置）。 */
export const RESET_USE_BYPASS_WINDOW_MS = 10_000;

/** 页面写路由请求体上限（T-29-2：自设 ≤4 KiB，先判长度再解析）。 */
export const MAX_PAGE_BODY_BYTES = 4096;

/** Key 校验（T-01-4）：trim 后非空、≤512、可见 ASCII、无空白。 */
export const API_KEY_MAX_LENGTH = 512;
export const API_KEY_PATTERN = /^[\x21-\x7e]+$/;

/** 时间戳合法窗口（T-06-4）：不早于当前时刻前 24 小时、不晚于后 400 天。 */
export const TS_MIN_PAST_MS = 24 * 3600_000;
export const TS_MAX_FUTURE_MS = 400 * 24 * 3600_000;

/** 响应归一化上限（T-06-5 / T-22）。 */
export const MAX_LIMIT_ITEMS = 50;
export const MAX_MODEL_ITEMS = 200;
export const MAX_TOOL_ITEMS = 500;
export const MAX_USAGE_DETAILS = 50;
export const MAX_LEVEL_LENGTH = 32;
export const MAX_NAME_LENGTH = 128;
export const MAX_UNIT_LENGTH = 32;
/** UI 展示层字符串上限（02 §14-5：后端截断到 64）。 */
export const MAX_DISPLAY_LENGTH = 64;

/** 统计区上限（01 §3.3「桶数/条目数上限由研发定并写入 README」；02 §16-6 建议；0.3.0：每日序列 31 → 90，A-29）。 */
export const MAX_ACTIVITY_DAYS = 90; // 每日序列（自选日期最长 90 天；0.2.x 为 31）
export const MAX_DETAIL_MODELS = 50; // 按模型条目
export const MAX_DETAIL_MCPS = 50; // MCP 分布条目
export const MAX_BUCKETS = 96; // 分桶趋势桶数（近 3 天 = 72 桶；上限沿用）
export const MAX_TOKENS_ARRAY = 400; // *TokensUsage[] / mcpCallCount[] / series 数值数组元素数（T-22）
export const MAX_RESET_CARDS = 50; // 每组卡记录数（T-22）
export const MAX_METRICS = 8;

/** 重置卡：可用 = available === true 且 recordId / grantType 可识别且 expireTime 可解析未过期（A-15 / T-22）。 */
export const RESET_TYPES = Object.freeze(['FIVE_HOUR', 'WEEK']);
/** grantType 已知值表（首版只含已观测到的取值：真实响应为 GLOBAL；只读验证后再扩，T-22）。 */
export const GRANT_TYPES = Object.freeze(['GLOBAL']);
/** targetType 常量（reset/list query 与 use body 恒为 PERSONAL）。 */
export const TARGET_TYPE = 'PERSONAL';
/** 统计接口 type 常量（activity / usage-detail 恒为 '1'）。 */
export const TIME_TYPE = '1';

/** 重置卡组定义（顺序 FIVE_HOUR → WEEK；window 对应额度卡 id，01 §3.2）。 */
export const RESET_GROUPS = Object.freeze([
  Object.freeze({ resetType: 'FIVE_HOUR', window: '5h', label: '5 小时重置卡', windowLabel: '5 小时' }),
  Object.freeze({ resetType: 'WEEK', window: 'week', label: '周重置卡', windowLabel: '周' }),
]);

/** 「即将过期」阈值：距过期 ≤ 24 小时（01 §3.2）。 */
export const EXPIRING_SOON_MS = 24 * 3600_000;

/** 写路由固定文案（01 §3.2 文案表 + 裁决 2 门禁文案 + T-17-3 配置变更文案；R2：5xx 改归结果未知，不再使用「请稍后重试」；上游错误原文一律不透传）。 */
export const RESET_USE_MESSAGES = Object.freeze({
  success5h: '已使用 1 张5 小时重置卡，额度已回满，稍后自动刷新',
  successWeek: '已使用 1 张周重置卡，额度已回满，稍后自动刷新',
  not_updated: '；额度尚未更新，可稍后刷新查看',
  card_unavailable: '指定的重置卡不可用，请刷新后重试',
  in_progress: '已有重置操作进行中，请稍候',
  pending_refresh: '结果未确认，请先刷新后再试',
  business: '重置卡使用失败，请刷新后重试',
  auth: 'API Key 无效或无权限，请到插件配置中检查',
  rate_limit: '请求过于频繁，请稍后再试',
  // R2 / A1：写路径不再有「服务端 5xx → 稍后重试」文案——5xx 与 2xx 形状异常一律按结果未知（unknown）进门禁。
  unknown: '未能确认重置结果，请刷新后查看额度',
  unsupported: '国际站暂不支持在插件内使用重置卡',
  stale_config: '配置已变更，请重新确认',
});

/** use 结果类别（T-20-3：类别是返回给页面的唯一信息，文案来自常量表）。 */
export const RESET_USE_OUTCOMES = Object.freeze([
  'success', 'card_unavailable', 'in_progress', 'pending_refresh', 'business',
  'auth', 'rate_limit', 'unknown', 'unsupported', 'stale_config',
]);

/** 「使用重置卡」按钮禁用原因（01 §3.2 逐字 + 02 §11 #13/#14/#15/#16/#18；页面只渲染，判定在后端）。 */
export const RESET_USE_REASONS = Object.freeze({
  no_cards: '暂无可用重置卡',
  quota_unavailable: '额度数据暂不可用，请先刷新',
  five_hour_unused: '当前5 小时额度未使用，无需重置',
  week_unused: '当前周额度未使用，无需重置',
  stale_reset: '重置卡列表可能已过期，请先刷新',
});

/** 统计维度档位（0.3.0，A-25 / 01 §3.3）：两区块各自的 preset 枚举常量（段值白名单，页面入参只接受这些值）。 */
export const RANGE_PRESETS = Object.freeze({
  activity: Object.freeze(['day', 'last7', 'last30', 'custom']),
  detail: Object.freeze(['day', 'last3', 'last7', 'custom']),
});
/** 每区块默认档（近 7 天 / 近 3 天；0.2.x 活跃度近 30 天 → 0.3.0 近 7 天）。 */
export const RANGE_DEFAULTS = Object.freeze({ activity: 'last7', detail: 'last3' });
/** preset → 窗口自然日数（「含起止日」；custom 由 from/to 决定）。 */
export const RANGE_PRESET_DAYS = Object.freeze({ day: 1, last3: 3, last7: 7, last30: 30 });
/** 自选日期窗口上限（含起止日的自然日数）：止日 − 起日 + 1 ≤ 90，最早可选 = 今天 − 89 天。 */
export const MAX_RANGE_DAYS = 90;
/** 自选日期串格式（YYYY-MM-DD；后端校验并只转换为 startTime/endTime）。 */
export const DATE_PARAM_PATTERN = /^\d{4}-\d{2}-\d{2}$/;

/** cn 区时间参数时区偏移（Asia/Shanghai = UTC+8；裁决 2：不依赖进程本地时区）。 */
export const CN_TIME_OFFSET_MS = 8 * 3600_000;

/** 额度窗口识别（A-4 双命名兼容；T-06 只按已知路径取值）。 */
export const LIMIT_TYPE_FIVE_HOUR = 'TOKENS_LIMIT';
export const LIMIT_TYPE_WEEKLY = 'Token usage(Weekly)';
export const LIMIT_TYPE_MCP = 'TIME_LIMIT';

/**
 * TOKENS_LIMIT 的 unit（数字分类码）→ 窗口。
 * 助理裁决 3（2026-12-22 真实 Key 实测）：unit=3 → 5 小时额度、unit=6 → 周额度（unit=5 → MCP 月额度，
 * MCP 仍按 type=TIME_LIMIT 识别、不入本表）。查表优先于时间启发式（AC-15-1）。
 * 注：number 字段是倍率/天数类字段，不作窗口判据（裁决 3：0.1.0「靠 number=5/1 区分」的说法作废）。
 */
export const UNIT_WINDOWS = Object.freeze({ 3: '5h', 6: 'week' });

/** 按重置时间区分窗口（unit 未命中时的兜底，AC-15-2）：5 小时窗口的重置距现在不超过 5 小时（留 1 小时余量）。 */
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

/** 页面接口路由白名单（T-05；写路由 reset-use 命名在 03-dev 登记）。 */
export const API_ROUTES = Object.freeze({
  status: { method: 'GET', path: '/status' },
  refresh: { method: 'POST', path: '/refresh' },
  resetUse: { method: 'POST', path: '/reset-use' },
});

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

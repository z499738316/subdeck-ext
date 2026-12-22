/* 插件常量与默认配置。 */
export const PLUGIN_ID = 'xui-connector';
export const PLUGIN_VERSION = '0.5.0';

export const DEFAULT_TIMEOUT_MS = 10000;
export const MAX_TIMEOUT_MS = 30000;
export const MIN_TIMEOUT_MS = 1000;
export const SYNC_INTERVAL_MS = Object.freeze({
  off: 0,
  '5m': 5 * 60 * 1000,
  '15m': 15 * 60 * 1000,
  '60m': 60 * 60 * 1000,
});
export const DEFAULT_CONFIG = Object.freeze({
  credentialKey: '',
  syncInterval: 'off',
  defaultTimeoutMs: DEFAULT_TIMEOUT_MS,
  offlineClientPolicy: 'disable',
  autoCreateSubscription: true,
});
export const GB_BYTES = 1024 * 1024 * 1024;
export const MAX_NAME_LENGTH = 60;
export const MAX_EMAIL_LENGTH = 100;
export const MAX_URL_LENGTH = 500;
export const CACHE_MAX_BYTES = 8 * 1024 * 1024;
export const MAX_PANELS = 50;
export const MAX_SYNC_CONCURRENCY = 2;
export const PANEL_STATUS = Object.freeze({
  UNKNOWN: 'unknown',
  ONLINE: 'online',
  OFFLINE: 'offline',
  ERROR: 'error',
});
export const SYNC_STATUS = Object.freeze({
  SYNCED: 'synced',
  PENDING: 'pending',
  ORPHANED: 'orphaned',
});
/**
 * 面板级「订阅模式」（R-27）：
 * - 取值闭集 remote（远程订阅，默认）/ local（本地内容，回退）；面板记录缺字段读作 remote；
 * - 写入只来自 POST/PUT /panels 入参（严格校验）与 migrate 缺省；面板 API 响应与后台同步不得写入；
 * - 映射记录缺字段读作 local（migrate 语义）；集合以外脏值 fail-closed（后台跳过、显式操作报固定原因）。
 */
export const SUBSCRIPTION_MODES = Object.freeze(['remote', 'local']);
export const SUBSCRIPTION_MODE_REMOTE = 'remote';
export const SUBSCRIPTION_MODE_LOCAL = 'local';
export const PANEL_SUBSCRIPTION_MODE_DEFAULT = 'remote';
export const MAPPING_SUBSCRIPTION_MODE_DEFAULT = 'local';
/**
 * 宿主 4.26.0 起支持经 subscriptions.content.write 写入订阅内容/来源；
 * 插件在建立/刷新映射时从面板拉取内容写入 Subdeck 本地订阅。
 */
export const SUBSCRIPTION_CONTENT_WRITABLE = true;

/**
 * 订阅内容拉取与写入边界：
 * - 订阅端点路径为常量（不取面板返回的 subURI/绝对地址），实际 URL 由 buildSubscriptionUrl 集中构造；
 *   拉取所用 base 为面板记录的 subscriptionBaseUrl（管理员可选配置，端口分离的面板使用），未设置时为面板 base；
 * - 插件侧内容写入上限 1 MiB（UTF-8 字节），达到或超过即不写入并如实标注（宿主硬上限为 4 MiB，1 MiB 仅为通道分界）；
 * - 拉取超时独立且不超过面板请求超时；
 * - UA 为固定常量，拉取请求不带任何面板凭据头。
 */
export const SUBSCRIPTION_PATH = '/sub';
/**
 * 远程订阅实时抓取（裁决 06-decision-01 / S-1）：remote 映射创建、地址更新与转为远程时写入 noCache:true，
 * 订阅输出每次访问实时抓取面板地址、内容严格跟随面板（不再依赖 triggerSync 清缓存——生产实证 triggerSync 只清
 * 聚合引用快照，不清引擎侧按地址的远程抓取缓存）。转本地内容时显式写回 noCache:false；local 模式从不携带。
 */
export const REMOTE_NO_CACHE = true;
export const MAX_CONTENT_BYTES = 1024 * 1024;
export const CONTENT_FETCH_TIMEOUT_MS = 10000;
export const SUB_FETCH_USER_AGENT = 'Subdeck-xui-connector/0.5.0';

/**
 * 面板更新（0.5.0，3x-ui v3.11.0 接口）：
 * - 「检查更新」只读 getPanelUpdateInfo；「更新面板」经确认弹窗后触发 updatePanel（逐台、手动、恰一次）；
 * - 成功与否以「面板恢复后重新核对版本」为唯一判据，getUpdateStatus 仅作辅助展示（重启后内存态丢失）；
 * - 触发后最长等待 10 分钟（A3），超时只提供只读重新检测；任何路径都不自动重发更新请求；
 * - 更新中该面板互斥：拒绝并发更新与该面板的全部写操作触发；同一时间只允许一台面板更新（A2）；
 * - 不做定时/自动/批量更新、不降级、不碰 Xray 安装（installXray 不调用）。
 */
export const PANEL_UPDATE_TIMEOUT_MS = 10 * 60 * 1000;
/**
 * 返工 R1（ST-10/SR-03）：判「更新未生效」前的最短等待窗口。
 * 触发后面板可达且版本未变、辅助状态又不可判（无 runId / 内存态丢失 / 响应形态不符）时，
 * 窗口内只展示进度、不终态不解锁；仅「辅助状态明确结束」或「已过最短等待」才允许判 version_unchanged。
 */
export const PANEL_UPDATE_MIN_WAIT_MS = 90 * 1000;
/** 更新失败/终态的固定排查建议（不含面板原始响应、凭据；02 §2.5）。 */
export const PANEL_UPDATE_SUGGESTIONS = Object.freeze({
  panel_failed: '请登录服务器查看面板更新日志后重新检查更新。',
  version_unchanged: '请登录服务器查看更新脚本输出后重新检查更新。',
  timeout: '请登录服务器检查 3-x-ui 服务与更新日志后重新检测。',
});

/**
 * 内容同步失败原因：固定枚举 + 固定文案（不含订阅地址、完整 sub_id、响应正文、凭据），
 * 供映射记录 contentError.code、接口响应与页面展示共用。
 */
export const CONTENT_ERRORS = Object.freeze({
  sub_id_invalid: '客户端 sub_id 无效',
  fetch_failed: '面板订阅内容拉取失败',
  fetch_timeout: '面板连接超时',
  fetch_status: '面板返回错误状态',
  empty_content: '面板返回空订阅内容',
  network_denied: '宿主网络策略拒绝访问',
  too_large: '订阅内容超过上限',
  invalid_content: '订阅内容格式无效',
  host_rejected: 'Subdeck 拒绝写入订阅内容',
  revision_conflict: '订阅已被修改，请重试',
  rate_limited: '写入过于频繁，请稍后重试',
  engine_unavailable: 'Subdeck 暂不可用',
  sub_missing: '订阅已不存在',
  sub_modified: '订阅已被外部修改',
  not_synced: '尚未同步订阅内容',
  sub_base_missing: '该面板未配置订阅内容地址，无法建立远程订阅',
  host_rejected_url: 'Subdeck 拒绝该订阅地址',
  mode_invalid: '面板订阅模式无效，请重新保存面板',
});

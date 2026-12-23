/* GLM Coding Plan 用量插件页面：postMessage 握手 + 短期 token + 只读渲染 + 页内确认弹窗（唯一写操作）
 * + 页内多标签布局（T1，02 §13：「额度 / 统计」两个面板常驻渲染、按当前标签切换 hidden；切换标签零出站、不触发渲染）。
 * 安全红线 T-07/T-08/T-09/T-24/T-25：只用安全 DOM 构造（createElement / createTextNode / createElementNS，不拼接 HTML 字符串）；
 * token / nonce / sessionKey 只存内存；只请求 /plugin-api/glm-quota/<白名单路径>；无外链、无外部资源、无本地存储；
 * 写请求走独立的 postOnce()（零重放、30 秒超时、任何失败都不重试）；SVG 几何属性只接受校验后的有限数值，
 * 上游字符串只进 textContent / title，纹理 pattern id 为代码常量。
 */
import {
  CHART_SLOT_FILL,
  chartGeometry,
  chartLabelAnchor,
  collectFutureResets,
  formatAmount,
  formatAutoRefresh,
  formatCompact,
  formatCount,
  formatDurationHours,
  formatExpiryLine,
  formatLocalTime,
  formatPeakLabel,
  formatPercent,
  formatResetLine,
  formatShare,
  formatStreak,
  formatTrend,
  formatUpdatedAt,
  formatWindow,
  quotaStateOf,
  shouldTriggerZeroRefresh,
  validateRangeInput,
} from './format.js';

const PLUGIN_ID = 'glm-quota';
const API_BASE = `/plugin-api/${PLUGIN_ID}`;
const HANDSHAKE_TIMEOUT_MS = 8000;
const COUNTDOWN_TICK_MS = 60_000;
const TABLE_PREVIEW_ROWS = 8;
const LEVEL_LABEL_MAX = 16;
const RESET_USE_PAGE_TIMEOUT_MS = 30_000; // 页面侧写调用超时（02 §7.4；任何失败都不重放）

/* 页面级固定文案（02 §5.1）。 */
const PAGE_ERRORS = Object.freeze({
  handshake: '宿主握手未完成，请重新打开插件页面',
  token: '获取宿主令牌超时，请重试',
  api: '无法连接插件 API，请确认插件正在运行',
});

/* 区块级固定文案兜底（与后端 AC-05 五类逐字一致；正常情况下使用后端下发的 error.message）。 */
const BLOCK_ERROR_MESSAGES = Object.freeze({
  auth: 'API Key 无效或无权限，请到插件配置中检查',
  rate_limit: '请求过于频繁，请稍后再试',
  upstream: '智谱服务暂时不可用，请稍后重试',
  network: '无法连接智谱服务，请检查网络',
  format: '智谱接口返回格式已变化，部分数据无法展示',
});
const EXPIRY_MISSING_MESSAGE = '智谱用量接口未提供订阅到期时间，请以智谱控制台为准';
const THROTTLE_HINT = '刚更新过，请稍后再刷新';
/** 0.3.1（A-29）：维度切换被节流时的提示（带倒计时，自动重发）。{sec} 由 formatRangeThrottle 替换。 */
const RANGE_THROTTLE_HINT = '刚更新过，{sec} 秒后自动切换';
const NO_TOOL_MESSAGE = '近 24 小时暂无 MCP 调用';

/* 写路由固定文案兜底（与后端 RESET_USE_MESSAGES 逐字一致；正常情况下使用后端返回的 message）。 */
const RESET_USE_FALLBACK = Object.freeze({
  card_unavailable: '指定的重置卡不可用，请刷新后重试',
  in_progress: '已有重置操作进行中，请稍候',
  pending_refresh: '结果未确认，请先刷新后再试',
  business: '重置卡使用失败，请刷新后重试',
  auth: 'API Key 无效或无权限，请到插件配置中检查',
  rate_limit: '请求过于频繁，请稍后再试',
  unsupported: '国际站暂不支持在插件内使用重置卡',
  stale_config: '配置已变更，请重新确认',
  unknown: '未能确认重置结果，请刷新后查看额度',
});
const USE_UNKNOWN_MESSAGE = RESET_USE_FALLBACK.unknown;
const SUBMITTING_LABEL = '正在使用…';

/* 重置卡组定义（与后端 RESET_GROUPS 对应：FIVE_HOUR ↔ 5 小时额度卡、WEEK ↔ 周额度卡）。 */
const RESET_GROUP_DEFS = Object.freeze({
  FIVE_HOUR: Object.freeze({ window: '5h', label: '5 小时重置卡', legend: '选择5 小时重置卡', windowLabel: '5 小时', btnId: 'btn-use-5h', reasonId: 'reset-reason-5h' }),
  WEEK: Object.freeze({ window: 'week', label: '周重置卡', legend: '选择周重置卡', windowLabel: '周', btnId: 'btn-use-week', reasonId: 'reset-reason-week' }),
});
const RESET_GROUP_ORDER = Object.freeze(['FIVE_HOUR', 'WEEK']);

const CARD_TITLES = Object.freeze([
  ['5h', '5 小时额度'],
  ['week', '周额度'],
  ['mcp', 'MCP 月额度'],
]);

/* 明细指标定义（键与后端 metrics[].key 对应）。 */
const DETAIL_METRIC_LABELS = Object.freeze({
  totalTokens: '合计 Tokens',
  averageDailyTokens: '日均 Tokens',
  cacheHitRate: '缓存命中率',
  offPeakUsageRate: '低峰期占比',
});
const DETAIL_METRIC_ORDER = Object.freeze(['totalTokens', 'averageDailyTokens', 'cacheHitRate', 'offPeakUsageRate']);
const RATIO_KEYS = new Set(['cacheHitRate', 'offPeakUsageRate']);

/* 图表常量（02 §5）。 */
const SVG_NS = 'http://www.w3.org/2000/svg';
const CHART_HEIGHT = 144;
const DAILY_SLOT_WIDTH = 8; // 每日图槽宽下限（90 槽 = 720，超宽横向滚动；7 槽 = 56 铺满）
const TREND_SLOT_WIDTH = 12; // 分桶趋势槽宽下限（HOUR，72 桶 = 864）
const TREND_DAY_SLOT_WIDTH = 24; // DAY 粒度
const PATTERN_STRIPE_ID = 'glm-quota-pattern-stripe'; // 固定 id 的纹理（代码常量，上游字符串不进属性；只在趋势图 SVG 内定义一次）
const AXIS_BAND = 16; // 柱区底部预留的 x 轴标签带（12px 文字的整行盒 ≈14px + 间隙）：标签不压柱、文字盒不出 SVG（T1b）
const AXIS_LABEL_BASELINE_OFFSET = 5; // 轴标签基线距 SVG 底边（基线以下还有 descent，取 5px 让整行盒留在 SVG 内）
const PEAK_LABEL_BAND = 16; // 每日图顶部预留的峰值标注带（11px 文字整行盒 ≈13px + 间隙）：柱顶永远到不了上沿，标注始终在柱顶上方的空隙里

const BLOCK_KEYS = Object.freeze(['quota', 'reset', 'activity', 'detailModel', 'detailMcp']);

/* 统计维度（0.3.0，02 §20 / §25.2）：档位枚举与显示名（值冻结为页面常量，上游字符串不参与文案拼接）。 */
const RANGE_PRESETS = Object.freeze({
  activity: Object.freeze(['day', 'last7', 'last30', 'custom']),
  detail: Object.freeze(['day', 'last3', 'last7', 'custom']),
});
const RANGE_DEFAULTS = Object.freeze({ activity: 'last7', detail: 'last3' });
const RANGE_LABELS = Object.freeze({
  day: '当日',
  last7: '近 7 天',
  last30: '近 30 天',
  last3: '近 3 天',
  custom: '自选日期',
});
const RANGE_INVALID_HINT = '日期范围无效，已恢复默认范围';
const RANGE_DAY_NOTE = '当日仅显示单日摘要，不绘制趋势图';
/* 重置卡 grantType 显示名（代码内常量表；未知值卡已不可用、不出现）。 */
const GRANT_TYPE_LABELS = Object.freeze({ GLOBAL: '通用' });
const DATE_PARAM_RE = /^\d{4}-\d{2}-\d{2}$/;

/* 多标签布局（T1，02 §13）：标签 id 为代码常量，面板 / 骨架分组按 `tabpanel-<id>` / `loading-<id>` 对应；DOM 中标签按钮 id = `tab-<id>`。 */
const TAB_IDS = Object.freeze(['quota', 'stats']);
const TAB_DEFAULT = 'quota';

const state = {
  summary: null,
  refreshing: false,
  submitting: false, // 使用重置卡提交中（弹窗按钮 / 两组按钮 / 页头刷新全部禁用）
  dialog: null, // { resetType } | null（页内确认弹窗状态机：closed → confirm → submitting）
  pageError: null, // 'handshake' | 'token' | 'api' | { message }（后者只接收后端固定错误体）
  throttleUntil: 0,
  futureResets: new Set(), // 本次拿到数据时仍在未来的重置时间戳
  firedResets: new Set(), // 已为其触发过归零刷新的时间戳
  mcpExpanded: false, // MCP 月额度卡「本月工具明细」
  modelExpanded: false, // 明细·按模型列表展开
  mcpRowsExpanded: false, // 明细·MCP 分布展开
  activityDataOpen: false, // 活跃度每日图「查看数据」
  trendDataOpen: false, // 分桶趋势「查看数据」
  focusAfterRender: null,
  activeTab: TAB_DEFAULT, // 当前标签（仅内存：重绘 / 刷新 / 主题切换后保持；页面重开回默认「额度」，不写存储、不改 URL）
  // 0.3.0 重置卡自选（仅内存）：每组的选中 recordId（原值 number|string）；刷新后由 reconcileResetSelection 协调。
  resetSelection: { FIVE_HOUR: null, WEEK: null },
  // 0.3.0 统计维度（仅内存）：自选草稿是否展开；每区块的提示条 { text, kind: 'warn' | 'info' } | null。
  rangeDraft: { activity: false, detail: false },
  rangeHint: { activity: null, detail: null },
  // 0.3.1（A-29）：切档被节流后的自动重发排队（仅内存）：{ block, ranges, attempts, timer } | null。
  // 倒计时结束自动重发同一切档请求，最多 2 次；用户改选 / 打开弹窗 / 手动刷新成功即取消。
  rangeRetry: null,
};

const els = {
  headMeta: document.getElementById('head-meta'),
  refresh: document.getElementById('btn-refresh'),
  refreshLabel: document.getElementById('btn-refresh-label'),
  status: document.getElementById('refresh-status'),
  pageEmpty: document.getElementById('page-empty'),
  emptyRefresh: document.getElementById('btn-empty-refresh'),
  pageError: document.getElementById('page-error'),
  pageErrorText: document.getElementById('page-error-text'),
  pageRetry: document.getElementById('btn-page-retry'),
  pageLoading: document.getElementById('page-loading'),
  content: document.getElementById('content'),
  // 多标签布局（T1）
  tabBar: document.getElementById('tab-bar'),
  quotaGrid: document.getElementById('quota-grid'),
  quotaEmpty: document.getElementById('quota-empty'),
  quotaError: document.getElementById('quota-error'),
  quotaErrorText: document.getElementById('quota-error-text'),
  quotaStale: document.getElementById('quota-stale'),
  quotaStaleText: document.getElementById('quota-stale-text'),
  expiry: document.getElementById('expiry-notice'),
  // 重置卡区
  resetGrid: document.getElementById('reset-grid'),
  resetError: document.getElementById('reset-error'),
  resetErrorText: document.getElementById('reset-error-text'),
  resetStale: document.getElementById('reset-stale'),
  resetStaleText: document.getElementById('reset-stale-text'),
  resetIntl: document.getElementById('reset-intl'),
  resetStatus: document.getElementById('reset-status'),
  // 活跃度
  activityWindow: document.getElementById('activity-window'),
  activityBody: document.getElementById('activity-body'),
  activityError: document.getElementById('activity-error'),
  activityErrorText: document.getElementById('activity-error-text'),
  activityStale: document.getElementById('activity-stale'),
  activityStaleText: document.getElementById('activity-stale-text'),
  activityEmpty: document.getElementById('activity-empty'),
  activityH: document.getElementById('activity-h'),
  // 统计维度（0.3.0）
  rangeActivity: document.getElementById('range-activity'),
  customActivity: document.getElementById('custom-activity'),
  rangeActivityFrom: document.getElementById('range-activity-from'),
  rangeActivityTo: document.getElementById('range-activity-to'),
  btnRangeActivityApply: document.getElementById('btn-range-activity-apply'),
  rangeActivityHint: document.getElementById('range-activity-hint'),
  // 用量明细
  detailWindow: document.getElementById('detail-window'),
  detailBody: document.getElementById('detail-body'),
  detailTiles: document.getElementById('detail-tiles'),
  detailModelList: document.getElementById('detail-model-list'),
  detailModelError: document.getElementById('detail-model-error'),
  detailModelErrorText: document.getElementById('detail-model-error-text'),
  detailModelStale: document.getElementById('detail-model-stale'),
  detailModelStaleText: document.getElementById('detail-model-stale-text'),
  detailMcpBody: document.getElementById('detail-mcp-body'),
  detailMcpError: document.getElementById('detail-mcp-error'),
  detailMcpErrorText: document.getElementById('detail-mcp-error-text'),
  detailMcpStale: document.getElementById('detail-mcp-stale'),
  detailMcpStaleText: document.getElementById('detail-mcp-stale-text'),
  detailTrend: document.getElementById('detail-trend'),
  detailH: document.getElementById('detail-h'),
  rangeDetail: document.getElementById('range-detail'),
  customDetail: document.getElementById('custom-detail'),
  rangeDetailFrom: document.getElementById('range-detail-from'),
  rangeDetailTo: document.getElementById('range-detail-to'),
  btnRangeDetailApply: document.getElementById('btn-range-detail-apply'),
  rangeDetailHint: document.getElementById('range-detail-hint'),
  // 确认弹窗
  useDialog: document.getElementById('use-dialog'),
  useDialogTitle: document.getElementById('use-dialog-title'),
  useDialogDesc: document.getElementById('use-dialog-desc'),
  useDialogStatus: document.getElementById('use-dialog-status'),
  btnUseCancel: document.getElementById('btn-use-cancel'),
  btnUseConfirm: document.getElementById('btn-use-confirm'),
};

// ---------- 宿主握手与 token（宿主 4.26.x 契约：nonce + 文档级 sessionKey + load 后 ready）----------

let token = null;
let tokenWaiters = [];
let lastTokenRequest = 0;
let readySent = false;
// nonce 只读自 URL query；sessionKey 只经 postMessage 获取；两者与 token 都只存内存，不写 URL / 存储 / 日志。
const handshake = {
  nonce: new URLSearchParams(location.search).get('nonce') || '',
  sessionKey: '',
};
let sessionKeyWaiters = [];

function setTheme(theme) {
  document.documentElement.dataset.theme = theme === 'light' ? 'light' : 'dark';
}

function notifySessionKey() {
  const waiters = sessionKeyWaiters;
  sessionKeyWaiters = [];
  for (const waiter of waiters) waiter();
}

function waitForSessionKey(timeoutMs = HANDSHAKE_TIMEOUT_MS) {
  if (handshake.sessionKey) return Promise.resolve();
  return new Promise((resolve, reject) => {
    const wake = () => {
      clearTimeout(timer);
      resolve();
    };
    const timer = setTimeout(() => {
      const index = sessionKeyWaiters.indexOf(wake);
      if (index >= 0) sessionKeyWaiters.splice(index, 1);
      reject(new Error(PAGE_ERRORS.handshake));
    }, timeoutMs);
    sessionKeyWaiters.push(wake);
  });
}

function sendReady() {
  if (readySent || !handshake.nonce) return;
  readySent = true;
  // 宿主仅在文档 load 后受理 ready（DOM 解析阶段的 ready 会被忽略）。
  window.parent.postMessage({ source: 'plugin', type: 'subdeck:ready', nonce: handshake.nonce }, '*');
}

function requestToken(force = false) {
  if (!handshake.nonce || !handshake.sessionKey) return;
  const current = Date.now();
  if (!force && current - lastTokenRequest < 800) return;
  lastTokenRequest = current;
  window.parent.postMessage(
    { source: 'plugin', type: 'subdeck:token-request', nonce: handshake.nonce, sessionKey: handshake.sessionKey },
    '*',
  );
}

function getToken() {
  if (token) return Promise.resolve(token);
  return (async () => {
    try {
      await waitForSessionKey();
    } catch {
      throw new Error(PAGE_ERRORS.handshake);
    }
    return new Promise((resolve, reject) => {
      // token 可能在等待 sessionKey 期间已送达：直接复用，不再挂起等待。
      if (token) {
        resolve(token);
        return;
      }
      const waiter = (value) => {
        clearTimeout(timer);
        resolve(value);
      };
      const timer = setTimeout(() => {
        const index = tokenWaiters.indexOf(waiter);
        if (index >= 0) tokenWaiters.splice(index, 1);
        reject(new Error(PAGE_ERRORS.token));
      }, HANDSHAKE_TIMEOUT_MS);
      tokenWaiters.push(waiter);
      requestToken(false); // 非 force：800ms 内已请求过则不重复（init / 401 路径已发过）
    });
  })();
}

function receiveToken(value) {
  if (typeof value !== 'string' || !value) return;
  token = value;
  const waiters = tokenWaiters;
  tokenWaiters = [];
  for (const waiter of waiters) waiter(value);
}

window.addEventListener('message', (event) => {
  // 只接受宿主父窗口的消息：先校验来源，再判断消息体。
  if (event.source !== window.parent) return;
  const data = event.data;
  if (!data || data.source !== 'subdeck') return;
  if (data.type === 'subdeck:init') {
    setTheme(data.payload?.theme);
    const sessionKey = data.payload?.sessionKey;
    if (typeof sessionKey === 'string' && sessionKey && !handshake.sessionKey) {
      handshake.sessionKey = sessionKey;
      notifySessionKey();
      requestToken(true);
    }
  } else if (data.type === 'subdeck:theme') {
    // 主题只接受 dark / light。
    setTheme(data.payload?.theme);
  } else if (data.type === 'subdeck:token') {
    receiveToken(data.payload?.token);
  }
});

/** 只读路由请求（GET /status、POST /refresh）：401 只重取 token 一次并重放（读操作幂等）。
 * 0.3.0：POST /refresh 可带可选维度入参 body（{ ranges }），仅当 body 给出时写 JSON 请求体并加 content-type。 */
async function api(method, path, body, attempt = 0) {
  const current = await getToken();
  let response;
  const headers = { authorization: `Bearer ${current}` };
  if (body !== undefined) headers['content-type'] = 'application/json';
  try {
    response = await fetch(`${API_BASE}${path}`, {
      method,
      headers,
      body: body === undefined ? undefined : JSON.stringify(body),
    });
  } catch {
    throw new Error(PAGE_ERRORS.api);
  }
  if (response.status === 401 && attempt === 0) {
    token = null;
    requestToken(true); // 强制请求：401 可能紧跟上次请求（如插件重启后旧 token 立即失效），不受 800ms 去重影响
    return api(method, path, body, 1); // 401 只重取 token 一次并重放；getToken 内层的请求会被 800ms 去重，不再重复发
  }
  const data = await response.json().catch(() => ({}));
  if (!response.ok || data?.ok !== true) {
    const message = typeof data?.error?.message === 'string' ? data.error.message : '';
    const error = new Error(message || `请求失败 (${response.status})`);
    error.code = typeof data?.error?.code === 'string' ? data.error.code : '';
    throw error;
  }
  return data;
}

/**
 * 写路由专用请求（唯一写操作「使用重置卡」；02 §7.4 / T-18）：
 * - 不走 401 重放分支：任何 401 / 非 2xx / 网络失败 / 超时 / 响应不可解析一律按「结果未知」处理（宿主 401
 *   与「已发出 POST 但响应丢失」在页面上无法区分，统一引导刷新查看额度）。
 * - 自带 30 秒超时（AbortController）；零重放（插件永不自动重试 POST）。
 * 返回 { ok, result, message, summary? }；业务结果由后端封装（一律 HTTP 200）。
 */
async function postOnce(path, body) {
  const controller = typeof AbortController === 'function' ? new AbortController() : null;
  const timer = controller ? setTimeout(() => controller.abort(), RESET_USE_PAGE_TIMEOUT_MS) : null;
  let response;
  try {
    const current = await getToken();
    response = await fetch(`${API_BASE}${path}`, {
      method: 'POST',
      headers: { authorization: `Bearer ${current}`, 'content-type': 'application/json' },
      body: JSON.stringify(body),
      ...(controller ? { signal: controller.signal } : {}),
    });
  } catch {
    throw new Error(USE_UNKNOWN_MESSAGE);
  } finally {
    if (timer) clearTimeout(timer);
  }
  const data = await response.json().catch(() => null);
  if (!response.ok || !data || typeof data !== 'object' || typeof data.result !== 'string') {
    throw new Error(USE_UNKNOWN_MESSAGE);
  }
  return data;
}

// ---------- 安全 DOM 构造（上游字符串一律文本节点；上游值不进 class / href / src / SVG 几何属性）----------

const TONE_CLASS = Object.freeze({ success: 'ok', warn: 'warn', danger: 'danger' });

function h(tag, attrs = {}, ...children) {
  const node = document.createElement(tag);
  for (const [key, value] of Object.entries(attrs || {})) {
    if (value === undefined || value === null || value === false) continue;
    if (key === 'class') node.className = value;
    else if (key === 'text') node.textContent = value;
    else if (key === 'on' && typeof value === 'object') {
      for (const [name, handler] of Object.entries(value)) node.addEventListener(name, handler);
    } else if (key === 'disabled' || key === 'hidden') node[key] = Boolean(value);
    else if (key === 'dataset') {
      // 仅用于固定的 data-next-reset（值为数值时间戳）。
      for (const [name, raw] of Object.entries(value)) node.dataset[name] = String(raw);
    } else node.setAttribute(key, value === true ? '' : String(value));
  }
  for (const child of children.flat(Infinity)) {
    if (child === undefined || child === null || child === false) continue;
    node.append(typeof child === 'string' || typeof child === 'number' ? document.createTextNode(String(child)) : child);
  }
  return node;
}

/** SVG 元素构造（T-25-1：createElementNS；文本经 textContent；几何属性只写校验后的有限数值）。 */
function svgH(tag, attrs = {}, ...children) {
  const node = document.createElementNS(SVG_NS, tag);
  for (const [key, value] of Object.entries(attrs || {})) {
    if (value === undefined || value === null || value === false) continue;
    if (key === 'text') node.textContent = value;
    else node.setAttribute(key, String(value));
  }
  for (const child of children.flat(Infinity)) {
    if (child === undefined || child === null || child === false) continue;
    node.append(child);
  }
  return node;
}

function clear(node) {
  while (node.firstChild) node.removeChild(node.firstChild);
}

function show(node, visible) {
  if (Array.isArray(node)) {
    for (const item of node) show(item, visible);
    return;
  }
  if (node) node.hidden = !visible;
}

function badge(tone, label) {
  return h('span', { class: `badge ${TONE_CLASS[tone] || ''}`.trim() },
    h('i', { class: 'dot', 'aria-hidden': 'true' }), label);
}

function announce(text) {
  els.status.textContent = text;
}

/** 使用结果的可见行内状态（role=status；02 §4.2：保留到下一次使用或手动刷新）。 */
function setResetStatus(message, tone) {
  if (!els.resetStatus) return;
  els.resetStatus.textContent = message;
  els.resetStatus.className = `status-line ${TONE_CLASS[tone] || ''}`.trim();
  els.resetStatus.hidden = false;
}

function clearResetStatus() {
  if (!els.resetStatus) return;
  els.resetStatus.textContent = '';
  els.resetStatus.className = 'status-line';
  els.resetStatus.hidden = true;
}

// ---------- 刷新与节流 ----------

function setRefreshing(busy) {
  state.refreshing = busy;
  els.refresh.setAttribute('aria-busy', busy ? 'true' : 'false');
  els.refresh.classList.toggle('spinning', busy);
  els.refreshLabel.textContent = busy ? '刷新中…' : '刷新';
  syncRefreshButton();
}

/** 刷新按钮态：刷新中 / 提交中使用 / 握手或页面级错误（用「重试」）/ 节流冷却 → 禁用；空态与正常态 → 可用。 */
function syncRefreshButton() {
  const cooling = state.throttleUntil > Date.now();
  const noDataError = Boolean(state.pageError) || Boolean(state.summary && uniformTotalFailure(state.summary));
  els.refresh.disabled = state.refreshing || state.submitting || noDataError || cooling;
  if (cooling && !state.refreshing) els.refresh.setAttribute('title', THROTTLE_HINT);
  else els.refresh.removeAttribute('title');
}

function applyThrottle(data) {
  const until = data.throttled && Number.isFinite(data.retryAfterSec)
    ? Date.now() + Math.max(1, data.retryAfterSec) * 1000
    : 0;
  state.throttleUntil = until;
  if (until) {
    setTimeout(() => {
      state.throttleUntil = 0;
      syncRefreshButton();
      renderHead();
    }, until - Date.now() + 50);
  }
}

/**
 * 刷新（唯一访问 /refresh 的入口）。
 * 无参调用 = 0.2.x 行为（不带维度入参，服务端沿用当前生效档位）。
 * 0.3.0 扩展 options：{ ranges, rangeBlock, preserveHint }
 *   - ranges：只含被操作区块的维度入参 { [block]: { preset, from?, to? } }（随 POST /refresh body 发送）。
 *   - rangeBlock：本次维度动作所属区块；响应后按服务端生效视图回显，并写该区块提示条：
 *       throttled（选择未生效）→ #THROTTLE（info）；ranges[block].fallback === true → #78（warn）。
 *   - preserveHint：保留先前已设的 #78 提示（非法输入触发恢复默认档的请求，其提示不被节流提示覆盖）。
 */
async function doRefresh(options = {}) {
  if (state.refreshing) return; // 刷新中按钮已禁用；这里兜底防重复提交
  // T-24-2 / 02 §8-2：确认弹窗打开或提交中，手动 / 自动 / 归零刷新一律直接返回（防止缓存被中途替换）。
  if (state.dialog || state.submitting) return;
  const { ranges, rangeBlock = null, preserveHint = false, rangeRetryAttempt = 0 } = options || {};
  setRefreshing(true);
  try {
    const data = await api('POST', '/refresh', ranges ? { ranges } : undefined);
    state.pageError = null;
    clearResetStatus(); // 行内状态保留到下一次使用或手动刷新（02 §4.2）
    cancelRangeRetry(); // 任何成功响应（含节流缓存回显）都终止旧排队——下方按需重新排队
    if (rangeBlock && !preserveHint) {
      if (data.throttled) {
        // 0.3.1（A-29）：切档被节流 → 倒计时提示并自动重发同一切档请求。
        if (ranges?.[rangeBlock]) scheduleRangeRetry(rangeBlock, ranges, data.retryAfterSec || 10, rangeRetryAttempt);
        else setRangeHint(rangeBlock, THROTTLE_HINT, 'info'); // 普通刷新被节流仍只提示
      } else if (data.summary?.ranges?.[rangeBlock]?.fallback === true) setRangeHint(rangeBlock, RANGE_INVALID_HINT, 'warn');
      else setRangeHint(rangeBlock, null);
    }
    applySummary(data);
    const blockFailure = firstBlockError(data.summary);
    if (data.throttled) announce('刚更新过，稍后可刷新');
    else if (blockFailure) announce(`刷新失败：${blockFailure}`);
    else announce(`已更新 · ${formatLocalTime(data.summary.updatedAt, Date.now()) || ''}`);
  } catch (error) {
    cancelRangeRetry(); // 网络失败不排队（避免失败风暴），保留手动路径
    announce(`刷新失败：${error.message || firstBlockError(state.summary) || PAGE_ERRORS.api}`);
    if (!state.summary) {
      // 只接收后端固定错误体的文案（带 code）；其余一律按「无法连接插件 API」。
      state.pageError = error.code ? { message: error.message } : 'api';
      render();
    }
  } finally {
    setRefreshing(false);
    renderHead();
  }
}

function firstBlockError(summary) {
  const blocks = summary?.blocks || {};
  for (const key of BLOCK_KEYS) {
    const message = blocks[key]?.error?.message;
    if (message) return BLOCK_ERROR_MESSAGES[blocks[key].error.code] || message;
  }
  return null;
}

/** 五区块同类别且都无旧数据的全失败 → 页面级显示一次（02 §6.2）；否则 false。 */
function uniformTotalFailure(summary) {
  const blocks = BLOCK_KEYS.map((key) => summary?.blocks?.[key]);
  if (!blocks.every((block) => block && block.state === 'error' && !block.stale)) return false;
  const codes = new Set(blocks.map((block) => block.error?.code));
  if (codes.size !== 1) return false;
  return BLOCK_ERROR_MESSAGES[blocks[0].error.code] || blocks[0].error.message || PAGE_ERRORS.api;
}

function applySummary(data) {
  state.summary = data.summary;
  applyThrottle(data);
  state.futureResets = collectFutureResets(data.summary?.blocks?.quota?.limits, Date.now());
  render();
  scheduleAutoRefresh();
}

// ---------- 渲染 ----------

function renderHead() {
  const summary = state.summary;
  const now = Date.now();
  clear(els.headMeta);
  if (!summary) {
    els.headMeta.append(h('span', { class: 'muted' }, '加载中…'));
    syncRefreshButton();
    return;
  }
  const parts = [];
  const level = typeof summary.level === 'string' && summary.level ? summary.level : null;
  if (level) {
    parts.push(h('span', { class: 'badge level', title: level.length > LEVEL_LABEL_MAX ? level : null },
      level.length > LEVEL_LABEL_MAX ? `${level.slice(0, LEVEL_LABEL_MAX)}…` : level));
  }
  const items = [summary.regionLabel];
  const updatedText = formatUpdatedAt(latestUpdatedAt(summary), now);
  if (updatedText) items.push(updatedText);
  items.push(formatAutoRefresh(summary.autoRefreshSec));
  const throttled = state.throttleUntil > now;
  // 「区服 · 更新于 HH:MM · 自动刷新状态 · 稍后可刷新」
  parts.push(
    ...items.flatMap((text, index) => [
      index ? h('span', { class: 'sep', 'aria-hidden': 'true' }, '·') : null,
      h('span', { class: 'item' }, text),
    ]),
    ...(throttled ? [h('span', { class: 'sep', 'aria-hidden': 'true' }, '·'), h('span', { class: 'throttle-hint' }, '稍后可刷新')] : []),
  );
  // parts 里有 null 项（无分隔符的位置）：原生 Element.append(null) 会生成文本节点 "null"，必须先滤掉。
  els.headMeta.append(...parts.filter(Boolean));
  syncRefreshButton();
}

function latestUpdatedAt(summary) {
  const times = BLOCK_KEYS.map((key) => {
    const block = summary.blocks?.[key];
    return block && block.state === 'ok' ? block.updatedAt : 0;
  });
  return times.length ? Math.max(...times) : 0;
}

function staleText(block, now) {
  const last = formatLocalTime(block.lastOkAt, now);
  return `${BLOCK_ERROR_MESSAGES[block.error?.code] || ''} · 数据可能过期 · 上次成功 ${last || '—'}`;
}

/**
 * 区块通用（02 §5.2）：无旧数据的错误 → 替换区块内容；有旧数据（stale）→ 过期条 + 保留内容。
 * bodyEl 可为数组（明细区多个子块）；可省略（额度区的内容挂在固定的 grid / empty 两个节点上）。
 */
function decorateBlock({ block, errorEl, errorTextEl, staleEl, staleTextEl, bodyEl, renderBody }) {
  const now = Date.now();
  const failed = block && block.state === 'error';
  const message = failed ? BLOCK_ERROR_MESSAGES[block.error?.code] || '' : '';
  show(errorEl, failed && !block.stale);
  if (failed && !block.stale) errorTextEl.textContent = message;
  show(staleEl, failed && Boolean(block.stale));
  if (failed && block.stale) staleTextEl.textContent = staleText(block, now);
  const bodyEls = bodyEl === undefined ? [] : (Array.isArray(bodyEl) ? bodyEl : [bodyEl]);
  show(bodyEls, !failed || Boolean(block.stale));
  if (failed && !block.stale) {
    for (const node of bodyEls) if (node) clear(node);
    return;
  }
  renderBody();
}

function limitOf(summary, id) {
  return (summary.blocks?.quota?.limits || []).find((limit) => limit.id === id) || null;
}

function meterNode(used, tone) {
  const fill = h('div', { class: `meter-fill ${tone ? `tone-${tone}` : ''}`.trim() });
  // 进度条等数值样式只在 Number.isFinite 校验通过后用 style 设置（T-07-2）。
  if (Number.isFinite(used)) fill.style.width = `${Math.min(100, Math.max(0, used))}%`;
  return h('div', { class: 'meter', 'aria-hidden': 'true' }, fill);
}

function resetLine(limit, id) {
  if (id === 'mcp' && !Number.isFinite(limit.nextResetAt)) {
    return h('p', { class: 'quota-reset muted' }, '按月重置');
  }
  if (!Number.isFinite(limit?.nextResetAt)) return null; // 无重置时间：不显示倒计时、不占位
  return h('p', { class: 'quota-reset muted' },
    h('span', { dataset: { nextReset: limit.nextResetAt }, text: formatResetLine(limit.nextResetAt, Date.now()) || '' }));
}

function mcpDetails(limit) {
  const details = Array.isArray(limit?.usageDetails) ? limit.usageDetails : [];
  if (details.length === 0) return null;
  const listId = 'mcp-detail-list';
  const expanded = state.mcpExpanded;
  return h('div', { class: 'disclosure' },
    h('button', {
      class: 'btn btn-text', type: 'button', id: 'btn-mcp-toggle', 'aria-expanded': expanded ? 'true' : 'false',
      'aria-controls': listId,
      on: { click: () => { state.mcpExpanded = !state.mcpExpanded; state.focusAfterRender = 'btn-mcp-toggle'; render(); } },
    }, `本月工具明细（${details.length}）`),
    h('ul', { class: 'detail-list', id: listId, hidden: !expanded },
      details.map((detail) => h('li', {}, h('span', { class: 'name' }, detail.name), ' ',
        h('span', { class: 'num mono' }, formatCount(detail.value), detail.unit ? ` ${detail.unit}` : '')))));
}

function quotaCard(limit, id, title) {
  const stateOf = quotaStateOf(limit ? limit.remaining : null);
  const remaining = limit && Number.isFinite(limit.remaining) ? limit.remaining : null;
  const used = limit && Number.isFinite(limit.used) ? limit.used : null;
  const toneClass = stateOf.tone ? ` tone-${stateOf.tone}` : '';
  const amount = limit ? formatAmount(limit.usedAmount, limit.total, limit.unit) : null;
  return h('article', { class: `quota-card${id === 'mcp' ? ' quota-card-wide' : ''}`, 'aria-labelledby': `quota-${id}-h` },
    h('div', { class: 'quota-head' },
      h('h3', { id: `quota-${id}-h` }, title),
      stateOf.label ? badge(stateOf.tone, stateOf.label) : null),
    h('p', { class: `quota-value${toneClass}` }, formatPercent(remaining)),
    h('p', { class: 'quota-sub muted' },
      used === null ? '已用 —' : `已用 ${formatPercent(used)}%`, amount ? ` · ${amount}` : null),
    meterNode(used, stateOf.tone),
    limit ? resetLine(limit, id) : null,
    id === 'mcp' ? mcpDetails(limit) : null,
  );
}

function renderQuota() {
  const summary = state.summary;
  decorateBlock({
    block: summary.blocks.quota,
    errorEl: els.quotaError,
    errorTextEl: els.quotaErrorText,
    staleEl: els.quotaStale,
    staleTextEl: els.quotaStaleText,
    renderBody: () => {
      const limits = summary.blocks.quota.limits || [];
      show(els.quotaEmpty, limits.length === 0);
      clear(els.quotaGrid);
      if (limits.length === 0) return;
      els.quotaGrid.append(...CARD_TITLES.map(([id, title]) => quotaCard(limitOf(summary, id), id, title)));
    },
  });
}

function renderExpiry() {
  const summary = state.summary;
  clear(els.expiry);
  const line = formatExpiryLine(summary.expiry, Date.now());
  if (!line) {
    els.expiry.classList.remove('notice-danger');
    els.expiry.append(h('span', { class: 'muted' }, summary.expiry?.message || EXPIRY_MISSING_MESSAGE));
    return;
  }
  els.expiry.classList.toggle('notice-danger', line.expired);
  if (line.expired) {
    const [datePart] = line.text.split(' · ');
    els.expiry.append(datePart, ' · ', h('span', { class: 'text-danger' }, '已到期'));
  } else {
    els.expiry.append(line.text);
  }
}

/* ==================== 重置卡区（02 §4） ==================== */

function currentResetGroup(resetType) {
  const groups = state.summary?.blocks?.reset?.groups || [];
  return groups.find((group) => group.resetType === resetType) || null;
}

/** recordId 形态白名单（T-33-5）：非负安全整数或 ^\d{1,18}$ 字符串；不符合的卡项跳过。 */
function validRecordIdValue(value) {
  return (typeof value === 'number' && Number.isSafeInteger(value) && value >= 0)
    || (typeof value === 'string' && /^\d{1,18}$/.test(value));
}

/**
 * 该组可用卡列表（0.3.0 cards[] 升序；cards 缺失 / 非数组时回退 0.2.x 的单卡 card，兼容旧缓存与夹具）。
 * 页面渲染防御（T-34-4 / T-33-5）：最多 50 项；跳过非对象 / recordId 形态非法 / 缺必需键的项；
 * 按规范键 String(recordId) 去重（与后端去重 / 复核同一口径），只保留靠前者。
 */
function cardsOf(group) {
  if (!group) return [];
  const raw = Array.isArray(group.cards) ? group.cards : (group.card ? [group.card] : []);
  const out = [];
  const seen = new Set();
  for (const item of raw.slice(0, 50)) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) continue;
    if (!validRecordIdValue(item.recordId)) continue;
    if (typeof item.grantType !== 'string' || !item.grantType) continue;
    if (typeof item.expireText !== 'string' || !item.expireText) continue;
    const key = String(item.recordId);
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(item);
  }
  return out;
}

/** 刷新后协调每组选中项（仅内存）：原选中 recordId 仍在 cards → 保持；否则回退最早过期（cards[0]）；无卡 → null。 */
function reconcileResetSelection() {
  for (const resetType of RESET_GROUP_ORDER) {
    const cards = cardsOf(currentResetGroup(resetType));
    const current = state.resetSelection[resetType];
    const keep = current !== null && current !== undefined
      && cards.some((card) => String(card.recordId) === String(current));
    state.resetSelection[resetType] = keep
      ? current
      : (cards.length > 0 ? cards[0].recordId : null);
  }
}

/** 该组当前选中的卡（取记录原值；匹配不到回退 cards[0]）；无卡 → null。 */
function selectedCardOf(group) {
  if (!group) return null;
  const cards = cardsOf(group);
  if (cards.length === 0) return null;
  const selected = state.resetSelection[group.resetType];
  const found = selected !== null && selected !== undefined
    ? cards.find((card) => String(card.recordId) === String(selected))
    : null;
  return found || cards[0];
}

/** 单选卡列表（仅 ≥2 张可用卡时渲染；原生 radio + 整块可点 label；recordId 只进 radio 的 value 属性，不进文本）。 */
function resetChoicesNode(group) {
  const cards = cardsOf(group);
  if (cards.length < 2) return null;
  const def = RESET_GROUP_DEFS[group.resetType];
  const selected = state.resetSelection[group.resetType];
  const items = cards.map((card, index) => {
    const inputId = `reset-choice-${group.resetType}-${index}`;
    const checked = String(card.recordId) === String(selected);
    const tagLabel = GRANT_TYPE_LABELS[card.grantType];
    return h('div', { class: 'choice' },
      h('input', {
        type: 'radio',
        id: inputId,
        name: `reset-choice-${group.resetType}`,
        value: String(card.recordId),
        checked: checked ? true : undefined,
      }),
      h('label', { class: 'choice-body', for: inputId },
        h('span', { class: 'choice-title' }, `有效期至 ${card.expireText}`),
        tagLabel ? h('span', { class: 'choice-tag' }, tagLabel) : null,
        card.expiringSoon === true ? badge('warn', '即将过期') : null));
  });
  return h('fieldset', { class: 'reset-choices', id: `reset-choices-${group.resetType}` },
    h('legend', { class: 'sr-only' }, def.legend),
    ...items);
}

function resetCardNode(group, supported) {
  const def = RESET_GROUP_DEFS[group.resetType];
  const submitting = state.submitting;
  const enabled = Boolean(group.use?.enabled) && !submitting && supported;
  const reason = submitting ? null : group.use?.reason || null;
  // 「最近过期」行常驻（0.3.6）：无可用卡时显示「无」，两组结构一致便于对比。
  const row3 = h('p', { class: 'reset-meta' },
    '最近过期：',
    group.nextExpire
      ? h('span', {
          class: group.nextExpire.expiringSoon ? 'mono warn-strong' : 'mono',
          title: typeof group.nextExpire.raw === 'string' ? group.nextExpire.raw : null,
        }, group.nextExpire.text)
      : h('span', { class: 'mono muted' }, '无'));
  const lastUsed = group.lastUsedText === null || group.lastUsedText === undefined
    ? '尚未使用过'
    : group.lastUsedText;
  // 禁用原因并入按钮文案（0.3.6）：「使用重置卡（原因）」；原因另放 sr-only 供 aria-describedby 关联。
  const button = h('button', {
    class: 'btn',
    type: 'button',
    id: def.btnId,
    'aria-label': `使用${def.label}`,
    ...(reason ? { 'aria-describedby': def.reasonId } : {}),
    disabled: !enabled,
    on: { click: () => openUseDialog(group.resetType) },
  }, submitting ? SUBMITTING_LABEL : (reason ? `使用重置卡（${reason}）` : '使用重置卡'));
  // 单选列表仅在 cn 且 ≥2 张可用卡时渲染（intl 只读不渲染；1 张 / 0 张沿用 0.2.x 卡面）。
  const choices = supported ? resetChoicesNode(group) : null;
  return h('article', { class: 'reset-card', 'aria-labelledby': `reset-${group.resetType}-h` },
    h('div', { class: 'reset-head' },
      h('h3', { id: `reset-${group.resetType}-h` }, def.label),
      group.nextExpire?.expiringSoon ? badge('warn', '即将过期') : null),
    h('p', { class: 'reset-count' },
      h('span', { class: 'mono' }, formatCount(group.available)),
      h('span', { class: 'reset-count-unit' }, ' 张可用')),
    row3,
    h('p', { class: 'reset-meta muted' }, `上次使用 ${lastUsed}`),
    choices,
    supported ? button : null,
    reason ? h('span', { class: 'sr-only', id: def.reasonId }, reason) : null,
  );
}

function renderReset() {
  const summary = state.summary;
  const block = summary.blocks.reset;
  // intl：区标题下显示一次只读说明；重置卡错误态下不存在「使用」按钮（decorateBlock 换错误块）。
  show(els.resetIntl, block.supported === false);
  decorateBlock({
    block,
    errorEl: els.resetError,
    errorTextEl: els.resetErrorText,
    staleEl: els.resetStale,
    staleTextEl: els.resetStaleText,
    bodyEl: els.resetGrid,
    renderBody: () => {
      reconcileResetSelection(); // 0.3.0（A-26）：刷新后协调每组选中（原选中仍在 → 保持；消失 → 回退最早过期；清空 → null）
      clear(els.resetGrid);
      const supported = block.supported !== false;
      for (const resetType of RESET_GROUP_ORDER) {
        const group = currentResetGroup(resetType);
        if (!group) continue;
        els.resetGrid.append(resetCardNode(group, supported));
      }
    },
  });
}

// 单选卡列表事件委托（0.3.0，02 §19.3）：change 只更新内存选中，不 render、不出站、不改按钮可用性。
els.resetGrid.addEventListener('change', (event) => {
  const input = event.target;
  if (!input || typeof input.getAttribute !== 'function') return;
  if (input.getAttribute('type') !== 'radio') return;
  const name = String(input.getAttribute('name') || '');
  if (!name.startsWith('reset-choice-')) return;
  const resetType = name.slice('reset-choice-'.length);
  if (!Object.hasOwn(RESET_GROUP_DEFS, resetType)) return;
  const cards = cardsOf(currentResetGroup(resetType));
  const value = input.getAttribute('value');
  const card = cards.find((item) => String(item.recordId) === String(value));
  if (card) state.resetSelection[resetType] = card.recordId;
});

/* ==================== 图表构造（零依赖 SVG；T-25） ==================== */

/**
 * 柱区几何：属性只写校验后的有限数值（T-25-2）；柱高 = 值 / 最大值 × (柱区高 − 4)，最大值为 0 时柱高全 0（除零保护）。
 * T1b：height 为 SVG 总高；底部 AXIS_BAND 留给 x 轴标签、顶部 topBand（仅每日图）留给峰值标注（容器内边距），
 * 柱底停在基线上方、柱顶不进标注带。
 */
function barGeometry(value, max, height, topBand = 0) {
  const plotHeight = height - AXIS_BAND - topBand;
  if (!Number.isFinite(value) || value <= 0 || !Number.isFinite(max) || max <= 0) return { y: topBand + plotHeight - 1, h: 0 };
  const barHeight = Math.min(plotHeight - 4, Math.max(0, (value / max) * (plotHeight - 4)));
  return { y: topBand + plotHeight - 1 - barHeight, h: barHeight };
}

/** 柱区与标签带之间的 1px 基线（02 §5）；描边色只经 CSS 类。 */
function baselineNode(height) {
  const y = Math.round((height - AXIS_BAND - 0.5) * 100) / 100;
  return svgH('line', { class: 'chart-baseline', x1: '0%', y1: y, x2: '100%', y2: y });
}

/** 槽内柱的左缘百分数（槽内居中占 CHART_SLOT_FILL）。 */
function slotLeft(index, slotPercent) {
  return index * slotPercent + slotPercent * (1 - CHART_SLOT_FILL) / 2;
}

/** 槽内柱中心的百分数。 */
function slotCenter(index, slotPercent) {
  return index * slotPercent + slotPercent * CHART_SLOT_FILL / 2;
}

/** 文本标签的定位属性：按锚点规则（首末槽贴边），居中时落在 fallbackPercent。 */
function labelAttrs(anchor, fallbackPercent) {
  return { 'text-anchor': anchor.anchor, x: `${anchor.x === null ? fallbackPercent : anchor.x}%` };
}

function patternDefs(id, kind) {
  const rectClass = kind === 'dots' ? 'pattern-dots' : 'pattern-stripe';
  return svgH('defs', {},
    svgH('pattern', { id, patternUnits: 'userSpaceOnUse', width: 6, height: 6 },
      kind === 'dots'
        ? svgH('circle', { class: rectClass, cx: 3, cy: 3, r: 1.5 })
        : svgH('rect', { class: rectClass, x: 0, y: 2, width: 6, height: 2 })));
}

/** x 轴标签（部分柱，避免重叠）：MM-DD / HH:mm 文本由调用方给定；锚点按 chartLabelAnchor（首末槽贴边，T1b）。 */
function axisLabelNode(xPercent, text, height, anchor = { anchor: 'middle', x: null }) {
  return svgH('text', {
    class: 'axis',
    ...labelAttrs(anchor, xPercent),
    y: height - AXIS_LABEL_BASELINE_OFFSET,
  }, document.createTextNode(text));
}

/**
 * 峰值标注定位（T1b）：始终在柱顶上方的标注带内（每日图为它预留了 PEAK_LABEL_BAND，柱顶到不了上沿）；
 * 横向按 chartLabelAnchor——首末槽贴边，不被 SVG 左右缘裁切。
 */
function peakLabelPlacement(index, slotCount, centerPercent, barTop) {
  return { ...labelAttrs(chartLabelAnchor(index, slotCount), centerPercent), y: Math.round((barTop - 5) * 100) / 100 };
}

/**
 * 活跃度合并图（0.3.0，AC-29 / 02 §21）：一张 SVG = 每日 Tokens 柱（主轴，chart-1 实色）+ MCP 调用圆点与折线
 * （次轴，按 maxMcp 独立归一，chart-2 点线）。绘制顺序：基线 → Tokens 柱 → 峰值标注 + x 轴标签 → MCP 折线 → MCP 圆点。
 * 边界：maxMcp=0 不绘制点线（无 NaN/Infinity）；maxTokens=0 柱高全 0；单槽只画 1 柱 + 1 点、不画折线；
 * 值缺失 / 非法按 0。几何属性只写校验后的有限数值（T-25-2）。
 */
function activityChart(series) {
  const geometry = chartGeometry(series.length, DAILY_SLOT_WIDTH);
  if (!geometry) return null;
  const slotCount = series.length;
  const slotPercent = 100 / slotCount;
  const maxTokens = series.reduce((peak, slot) => Math.max(peak, Number.isFinite(slot.tokens) ? slot.tokens : 0), 0);
  const maxMcp = series.reduce((peak, slot) => Math.max(peak, Number.isFinite(slot.mcpCalls) ? slot.mcpCalls : 0), 0);
  const children = [baselineNode(CHART_HEIGHT)];
  const mcpYs = [];
  let peakMarked = false;
  series.forEach((slot, index) => {
    const tokensValue = Number.isFinite(slot.tokens) ? slot.tokens : 0;
    const mcpValue = Number.isFinite(slot.mcpCalls) ? slot.mcpCalls : 0;
    const { y, h: barHeight } = barGeometry(tokensValue, maxTokens, CHART_HEIGHT, PEAK_LABEL_BAND);
    const x = slotLeft(index, slotPercent);
    const dateText = typeof slot.date === 'string' ? slot.date : '';
    const titleText = `${dateText} · 每日 Tokens ${formatCount(tokensValue)} · MCP 调用 ${formatCount(mcpValue)}`;
    children.push(svgH('rect', {
      class: 'bar',
      x: `${x}%`,
      y: Math.round(y * 100) / 100,
      width: `${slotPercent * CHART_SLOT_FILL}%`,
      height: Math.round(barHeight * 100) / 100,
    }, svgH('title', {}, document.createTextNode(titleText))));
    // 峰值日柱顶标注（只标一根；落在顶部标注带内、不压柱，首末槽贴边不被 SVG 左右缘裁切）。
    if (!peakMarked && maxTokens > 0 && tokensValue === maxTokens) {
      peakMarked = true;
      children.push(svgH('text', {
        class: 'bar-label',
        ...peakLabelPlacement(index, slotCount, slotCenter(index, slotPercent), y),
      }, document.createTextNode(formatCompact(tokensValue))));
    }
    // 每 5 槽一个 x 轴标签：MM-DD（接口 date 去年）；单槽（自选单日）标签居中（02 §21.5）。
    if (index % 5 === 0) {
      const axisAnchor = slotCount === 1 ? { anchor: 'middle', x: null } : chartLabelAnchor(index, slotCount);
      children.push(axisLabelNode(slotCenter(index, slotPercent), dateText.slice(5), CHART_HEIGHT, axisAnchor));
    }
    // MCP 次轴（独立归一）：与柱同一绘图区；0 / 非法值落在基线上（barGeometry 对 0 的归位）。
    mcpYs.push(maxMcp > 0 ? Math.round(barGeometry(mcpValue, maxMcp, CHART_HEIGHT, PEAK_LABEL_BAND).y * 100) / 100 : 0);
  });
  if (maxMcp > 0) {
    // 折线：相邻槽连线（多段 line，x 用百分比与柱同一坐标体系）；单槽不画折线。
    for (let index = 1; index < slotCount; index += 1) {
      children.push(svgH('line', {
        class: 'mcp-line',
        x1: `${slotCenter(index - 1, slotPercent)}%`,
        y1: mcpYs[index - 1],
        x2: `${slotCenter(index, slotPercent)}%`,
        y2: mcpYs[index],
      }));
    }
    // 圆点（压在最上层，不被柱遮挡）；不重复放 <title>（每槽 <title> 在柱上）。
    series.forEach((slot, index) => {
      children.push(svgH('circle', {
        class: 'mcp-dot',
        cx: `${slotCenter(index, slotPercent)}%`,
        cy: mcpYs[index],
        r: 2.5,
      }));
    });
  }
  const svg = svgH('svg', {
    class: 'chart',
    'aria-hidden': 'true',
    focusable: 'false',
  }, children);
  svg.style.width = '100%';
  svg.style.minWidth = `${geometry.minWidth}px`;
  return svg;
}

/** 分桶趋势图（P1；HOUR 每 12 桶 HH:mm、本地 0 点 MM-DD；DAY 每桶 MM-DD；PEAK 桶叠加 stripe 纹理）。 */
function trendChart(buckets, granularity) {
  const slotWidth = granularity === 'DAY' ? TREND_DAY_SLOT_WIDTH : TREND_SLOT_WIDTH;
  const geometry = chartGeometry(buckets.length, slotWidth);
  if (!geometry) return null;
  const max = buckets.reduce((peak, bucket) => Math.max(peak, Number.isFinite(bucket.tokens) ? bucket.tokens : 0), 0);
  const children = [patternDefs(PATTERN_STRIPE_ID, 'stripe'), baselineNode(CHART_HEIGHT)];
  const slotPercent = 100 / buckets.length;
  const hour12 = granularity === 'HOUR' ? 12 : 1;
  buckets.forEach((bucket, index) => {
    const { y, h: barHeight } = barGeometry(bucket.tokens, max, CHART_HEIGHT);
    const x = slotLeft(index, slotPercent);
    const at = bucket.at;
    const titleText = `${axisTextOf(at, granularity, true)} · ${bucket.peak ? '高峰' : '非高峰'} · Tokens ${formatCount(bucket.tokens)}`;
    children.push(svgH('rect', {
      class: 'bar',
      x: `${x}%`,
      y: Math.round(y * 100) / 100,
      width: `${slotPercent * 0.6}%`,
      height: Math.round(barHeight * 100) / 100,
    }, svgH('title', {}, document.createTextNode(titleText))));
    if (bucket.peak) {
      // PEAK 桶叠加固定 id 的 stripe 纹理（深浅色下均可辨，非颜色唯一区分：另有图例与数据表「类型」列）。
      // T1b：覆盖层不得带 .bar 类——CSS 的 `.bar { fill }` 会覆盖 fill 表现属性，纹理在真实浏览器不可见（首轮遗留）。
      children.push(svgH('rect', {
        class: 'bar-peak-pattern',
        x: `${x}%`,
        y: Math.round(y * 100) / 100,
        width: `${slotPercent * 0.6}%`,
        height: Math.round(barHeight * 100) / 100,
        fill: `url(#${PATTERN_STRIPE_ID})`,
      }));
    }
    if (index % hour12 === 0) {
      // 首末桶标签贴边（T1b）：真实 49 桶时末桶恰是最后一个被标注的桶，居中会被右缘裁掉一半。
      children.push(axisLabelNode(slotCenter(index, slotPercent), axisTextOf(at, granularity, false), CHART_HEIGHT, chartLabelAnchor(index, buckets.length)));
    }
  });
  const svg = svgH('svg', { class: 'chart', 'aria-hidden': 'true', focusable: 'false' }, children);
  svg.style.width = '100%';
  svg.style.minWidth = `${geometry.minWidth}px`;
  return svg;
}

/** 分桶横轴文本（A-21：横轴按窗口起点 + granularity × 桶序号；页面按浏览器本地时区显示）。 */
function axisTextOf(at, granularity, withDate) {
  if (!Number.isFinite(at)) return '';
  const date = new Date(at);
  if (Number.isNaN(date.getTime())) return '';
  const pad = (value) => String(value).padStart(2, '0');
  const md = `${pad(date.getMonth() + 1)}-${pad(date.getDate())}`;
  if (granularity === 'DAY') return md;
  const hm = `${pad(date.getHours())}:${pad(date.getMinutes())}`;
  const isLocalMidnight = date.getHours() === 0 && date.getMinutes() === 0;
  if (withDate || isLocalMidnight) return `${md} ${hm}`;
  return hm;
}

/** 「查看数据（N）」披露 + 真实 <table>（读屏与键盘的文本等价物；02 §5）。 */
function dataTable({ caption, headers, rows, expanded, onToggle, toggleId, tableId }) {
  if (rows.length === 0) return null;
  const scroll = h('div', {
    class: 'data-table-scroll',
    role: 'region',
    'aria-label': caption,
    tabindex: '0',
    hidden: !expanded,
  }, h('table', { class: 'data-table', id: tableId, hidden: !expanded },
    h('caption', { class: 'sr-only' }, caption),
    h('thead', {}, h('tr', {}, headers.map((header, index) => h('th', { scope: 'col', class: index ? 'num' : 'name' }, header)))),
    h('tbody', {}, rows.map((row) => h('tr', {}, row.map((cell, index) => h('td', { class: index ? 'num mono' : 'name' }, cell)))))));
  const button = h('button', {
    class: 'btn btn-text', type: 'button', id: toggleId, 'aria-expanded': expanded ? 'true' : 'false',
    'aria-controls': tableId,
    on: { click: () => { onToggle(); state.focusAfterRender = toggleId; render(); } },
  }, expanded ? '收起' : `查看数据（${rows.length}）`);
  return [button, scroll];
}

function truncationNote(count) {
  return h('p', { class: 'chart-note' }, `数据较多，仅显示前 ${formatCount(count)} 项`);
}

/* ==================== 统计维度（0.3.0，02 §20 / §25.3）：分段切换 + 自选日期 ==================== */

/** 合法日期串（形状 + 真实日历日）：写入 input 的 min / max / 预填 value 前必须通过（T-36-8 / T-38-2）。 */
function isRealDateParam(value) {
  return typeof value === 'string' && DATE_PARAM_RE.test(value) && validateRangeInput(value, value);
}

function rangeEls(block) {
  return block === 'activity'
    ? { root: els.rangeActivity, custom: els.customActivity, from: els.rangeActivityFrom, to: els.rangeActivityTo, hint: els.rangeActivityHint, heading: els.activityH }
    : { root: els.rangeDetail, custom: els.customDetail, from: els.rangeDetailFrom, to: els.rangeDetailTo, hint: els.rangeDetailHint, heading: els.detailH };
}

/**
 * 服务端生效档位（唯一事实源 = summary.ranges[block]；缺失 / 未知档 → 该区块默认档）。
 * 返回 { preset, from?, to?, defaultFrom?, defaultTo?, minDate?, maxDate?, fallback? } 的浅拷贝。
 */
function effectiveRange(block) {
  const raw = state.summary?.ranges?.[block];
  const record = raw && typeof raw === 'object' ? raw : {};
  const preset = RANGE_PRESETS[block].includes(record.preset) ? record.preset : RANGE_DEFAULTS[block];
  return { ...record, preset };
}

function rangeLabelOf(preset) {
  return RANGE_LABELS[preset] || '';
}

/** 提示条状态（只存内存；#78 与 #THROTTLE 的文字均为页面常量）。kind: 'warn' | 'info'。 */
function setRangeHint(block, text, kind) {
  state.rangeHint[block] = text ? { text, kind: kind === 'info' ? 'info' : 'warn' } : null;
}

function clearRangeHint(block) {
  state.rangeHint[block] = null;
}

/**
 * 同步一个区块的段控与自选表单（不重建节点）：选中态 = 服务端生效档（aria-checked / roving tabindex）、
 * 区块标题、日期输入 min/max 边界、草稿表单显隐与提示条。输入框值不在此函数改写（避免异步回显抢焦点 / 覆盖用户草稿）。
 */
function syncRangeControls(block) {
  const refs = rangeEls(block);
  const range = effectiveRange(block);
  const preset = range.preset;
  const label = rangeLabelOf(preset);
  if (refs.heading) refs.heading.textContent = block === 'activity' ? `活跃度（${label}）` : `用量明细（${label}）`;
  if (refs.root) {
    for (const seg of Array.from(refs.root.children || [])) {
      if (!seg || typeof seg.getAttribute !== 'function' || !seg.getAttribute('data-range')) continue;
      const selected = seg.getAttribute('data-range') === preset;
      seg.setAttribute('aria-checked', selected ? 'true' : 'false');
      seg.setAttribute('tabindex', selected ? '0' : '-1');
    }
  }
  for (const input of [refs.from, refs.to]) {
    if (!input) continue;
    if (isRealDateParam(range.minDate)) input.setAttribute('min', range.minDate);
    else if (typeof input.removeAttribute === 'function') input.removeAttribute('min');
    if (isRealDateParam(range.maxDate)) input.setAttribute('max', range.maxDate);
    else if (typeof input.removeAttribute === 'function') input.removeAttribute('max');
  }
  // 自选表单：正在草稿（rangeDraft）或生效档为自选 → 展开；否则收起。
  // 生效为自选且未在编辑草稿、输入为空（如页面重开 / 服务端已生效自选）→ 回填生效起止；
  // 已有输入值（用户草稿 / 异步回显）一律不改写，避免覆盖用户输入或抢焦点。
  const draftOpen = Boolean(state.rangeDraft[block]) || preset === 'custom';
  if (preset === 'custom' && !state.rangeDraft[block] && refs.from && refs.to && !refs.from.value && !refs.to.value) {
    if (isRealDateParam(range.from)) refs.from.value = range.from;
    if (isRealDateParam(range.to)) refs.to.value = range.to;
  }
  show(refs.custom, draftOpen);
  const hint = state.rangeHint[block];
  if (refs.hint) {
    show(refs.hint, Boolean(hint));
    if (hint) {
      refs.hint.textContent = hint.text;
      refs.hint.className = hint.kind === 'info' ? 'range-hint info' : 'range-hint';
    } else {
      refs.hint.textContent = '';
    }
  }
}

/** 打开「自选日期」草稿（不请求）：草稿从关→开时预填（生效为自选 → 回填生效 from/to；否则回填 defaultFrom/defaultTo），聚焦开始日期。 */
function openCustomDraft(block) {
  const refs = rangeEls(block);
  const range = effectiveRange(block);
  if (!state.rangeDraft[block]) {
    state.rangeDraft[block] = true;
    if (range.preset === 'custom') {
      // 生效为自选 → 回填生效起止；形状不符不写入（T-36-8 / T-38-2）
      if (refs.from) refs.from.value = isRealDateParam(range.from) ? range.from : '';
      if (refs.to) refs.to.value = isRealDateParam(range.to) ? range.to : '';
    } else {
      if (refs.from) refs.from.value = isRealDateParam(range.defaultFrom) ? range.defaultFrom : '';
      if (refs.to) refs.to.value = isRealDateParam(range.defaultTo) ? range.defaultTo : '';
    }
  }
  syncRangeControls(block);
  if (refs.from && typeof refs.from.focus === 'function') refs.from.focus();
}

/** 切档（段控点击 / 方向键）。点当前生效档：只收草稿、零请求；点「自选日期」：只展开草稿、零请求；其余 → POST /refresh 带 ranges。 */
function onRangePick(block, preset) {
  if (state.dialog || state.submitting) return;
  if (!RANGE_PRESETS[block].includes(preset)) return;
  clearRangeHint(block);
  if (preset === 'custom') {
    openCustomDraft(block);
    return;
  }
  state.rangeDraft[block] = false;
  if (preset === effectiveRange(block).preset) {
    syncRangeControls(block);
    return;
  }
  requestRange(block, { preset });
}

/** 「应用」自选日期：页面先校验（format.js validateRangeInput，与后端钳制规则同口径）；非法走非法反馈，合法才出站。 */
function onApplyRange(block) {
  if (state.dialog || state.submitting) return;
  clearRangeHint(block);
  const refs = rangeEls(block);
  const range = effectiveRange(block);
  const from = refs.from ? refs.from.value : '';
  const to = refs.to ? refs.to.value : '';
  if (!validateRangeInput(from, to, range.minDate, range.maxDate)) {
    handleInvalidRange(block);
    return;
  }
  requestRange(block, { preset: 'custom', from, to });
}

/**
 * 页面预校验失败（#78，AC-28）：收起自选表单 + 提示「日期范围无效，已恢复默认范围」。
 * 若当前生效档不是默认档 → 以默认档发一次 POST /refresh（保留 #78 不被节流提示覆盖）；
 * 已是默认档 → 零出站，仅重绘回显。
 */
function handleInvalidRange(block) {
  setRangeHint(block, RANGE_INVALID_HINT, 'warn');
  state.rangeDraft[block] = false;
  syncRangeControls(block); // 立即收起表单并显示 #78（恢复默认档的请求在途 / 失败也不丢提示）
  if (effectiveRange(block).preset !== RANGE_DEFAULTS[block]) {
    requestRange(block, { preset: RANGE_DEFAULTS[block] }, { preserveHint: true });
    return;
  }
  render();
}

/**
 * 0.3.1（A-29）：切档被节流后的倒计时提示与自动重发。
 * 提示文案随剩余秒数每秒更新；倒计时结束自动重发同一切档请求（最多 2 次）。
 * 用户改选其他档位 / 打开弹窗 / 手动刷新成功 / 页面级错误 → cancelRangeRetry 取消排队。
 */
function cancelRangeRetry() {
  if (!state.rangeRetry) return;
  if (state.rangeRetry.timer) clearTimeout(state.rangeRetry.timer);
  if (state.rangeRetry.tick) clearInterval(state.rangeRetry.tick);
  state.rangeRetry = null;
}

function formatRangeThrottle(sec) {
  return RANGE_THROTTLE_HINT.replace('{sec}', String(Math.max(1, sec)));
}

function scheduleRangeRetry(block, ranges, retryAfterSec, attempts = 0) {
  cancelRangeRetry();
  if (attempts >= 2) {
    setRangeHint(block, THROTTLE_HINT, 'info'); // 自动重发用尽：退回手动提示，不留不兑现的倒计时
    return;
  }
  const delayMs = Math.max(1, retryAfterSec) * 1000 + 150; // 提前量避开服务端边界
  let remain = Math.ceil(delayMs / 1000);
  setRangeHint(block, formatRangeThrottle(remain), 'info');
  const fire = () => {
    const queued = state.rangeRetry;
    cancelRangeRetry();
    if (state.dialog || state.submitting) return; // 弹窗期间排队作废（T-24-2 口径）
    void doRefresh({ ranges: queued.ranges, rangeBlock: queued.block, rangeRetryAttempt: queued.attempts + 1 });
  };
  const timer = setTimeout(fire, delayMs);
  const tick = setInterval(() => {
    remain -= 1;
    if (state.rangeRetry) setRangeHint(state.rangeRetry.block, formatRangeThrottle(Math.max(1, remain)), 'info');
  }, 1000);
  state.rangeRetry = { block, ranges, attempts, timer, tick };
}

/**
 * 维度请求入口：始终走 refresh（POST /refresh 可选 body `{ ranges: { [block]: { preset, from?, to? } } }`）。
 * 刷新在途（或服务端节流命中）：选择不生效、不新增出站（合并在途轮次）；在途时先示节流提示，响应后由
 * doRefresh 按服务端生效视图回显（summary.ranges 为唯一事实源），被节流时保留 info 提示。
 * 0.3.1（A-29）：被节流时不再只提示——排队倒计时并自动重发（服务端 0.3.1 起切档冷却已降为 10 秒，
 * 与手动 15 秒冷却解耦，多数情况一次排队内即可生效）。
 */
function requestRange(block, payload, options = {}) {
  if (state.dialog || state.submitting) return;
  if (state.refreshing) {
    if (!options.preserveHint) setRangeHint(block, THROTTLE_HINT, 'info');
    render();
    return;
  }
  cancelRangeRetry(); // 新切档请求取代旧排队
  void doRefresh({ ranges: { [block]: payload }, rangeBlock: block, preserveHint: Boolean(options.preserveHint) });
}

function segOf(root, node) {
  for (let cur = node; cur && cur !== root; cur = cur.parentNode) {
    if (cur && typeof cur.getAttribute === 'function' && cur.getAttribute('role') === 'radio' && cur.getAttribute('data-range')) return cur;
  }
  return null;
}

function segForPreset(root, preset) {
  for (const node of Array.from(root.children || [])) {
    if (node && typeof node.getAttribute === 'function' && node.getAttribute('data-range') === preset) return node;
  }
  return null;
}

/** 段控事件（两区块共用）：点击选中；方向键 / Home / End 循环移动焦点并选择（roving tabindex 由 syncRangeControls 维护）。 */
function wireRangeSegmented(block, root) {
  if (!root) return;
  root.addEventListener('click', (event) => {
    const seg = segOf(root, event.target);
    if (!seg) return;
    onRangePick(block, seg.getAttribute('data-range'));
  });
  root.addEventListener('keydown', (event) => {
    if (!['ArrowRight', 'ArrowDown', 'ArrowLeft', 'ArrowUp', 'Home', 'End'].includes(event.key)) return;
    if (state.dialog || state.submitting) return;
    const seg = segOf(root, event.target);
    if (!seg) return;
    const presets = RANGE_PRESETS[block];
    const current = presets.indexOf(seg.getAttribute('data-range'));
    if (current < 0) return;
    let next = current;
    if (event.key === 'ArrowRight' || event.key === 'ArrowDown') next = (current + 1) % presets.length;
    else if (event.key === 'ArrowLeft' || event.key === 'ArrowUp') next = (current + presets.length - 1) % presets.length;
    else if (event.key === 'Home') next = 0;
    else if (event.key === 'End') next = presets.length - 1;
    if (typeof event.preventDefault === 'function') event.preventDefault();
    const targetPreset = presets[next];
    if (targetPreset !== 'custom') {
      const targetSeg = segForPreset(root, targetPreset);
      if (targetSeg && typeof targetSeg.focus === 'function') targetSeg.focus();
    }
    onRangePick(block, targetPreset); // 自选日期 → openCustomDraft 聚焦开始日期（覆盖上面的段控聚焦）
  });
}

/* ==================== 活跃度区（02 §6.1 / AC-12） ==================== */

function statWell({ label, value, hint }, ...hintRest) {
  return h('div', { class: 'stat-well' },
    h('p', { class: 'stat-label' }, label),
    h('p', { class: 'stat-value' }, value),
    hint ? h('p', { class: 'stat-hint' }, hint, ...hintRest) : null);
}

function renderActivity() {
  const summary = state.summary;
  const block = summary.blocks.activity;
  const range = effectiveRange('activity');
  const label = rangeLabelOf(range.preset);
  syncRangeControls('activity');
  const windowInfo = summary.windows?.activity;
  els.activityWindow.textContent = formatWindow(windowInfo?.start, windowInfo?.end) || '';
  els.activityEmpty.textContent = `${label}暂无用量`;
  decorateBlock({
    block,
    errorEl: els.activityError,
    errorTextEl: els.activityErrorText,
    staleEl: els.activityStale,
    staleTextEl: els.activityStaleText,
    bodyEl: [els.activityBody, els.activityEmpty],
    renderBody: () => {
      clear(els.activityBody);
      const data = block;
      const hasSummary = data.summary !== null && typeof data.summary === 'object';
      const hasSeries = Array.isArray(data.series) && data.series.length > 0;
      // 两者皆无 → 「{档位名}暂无用量」（不留空图 / 空井）。
      if (!hasSummary && !hasSeries) {
        show(els.activityBody, false);
        show(els.activityEmpty, true);
        els.activityEmpty.textContent = `${label}暂无用量`;
        return;
      }
      show(els.activityEmpty, false);
      show(els.activityBody, true);
      if (hasSummary) {
        const s = data.summary;
        els.activityBody.append(h('div', { class: 'stat-grid' },
          statWell({ label: '累计 Tokens', value: formatCompact(s.totalTokens), hint: formatCount(s.totalTokens) }),
          statWell({ label: '峰值 Tokens', value: formatCompact(s.peakDailyTokens), hint: s.peakDailyTokensDate || '—' }),
          statWell({ label: '累计使用时长', value: formatDurationHours(s.totalUsageDurationMs) || '—', hint: null }),
          statWell({ label: '连续使用', value: formatStreak(s.currentStreakDays, s.longestStreakDays) || '—', hint: null }),
        ));
      }
      if (!hasSeries) {
        // series 缺失 → 统计卡照常，图块位置「图表数据暂不可用」（当日档同样优先于此判断，AC-30-6）。
        els.activityBody.append(h('p', { class: 'state muted' }, '图表数据暂不可用'));
        return;
      }
      const series = data.series;
      if (range.preset === 'day') {
        // 当日档（AC-30 / 02 §21.3）：四个统计井照常，不渲染合并图 SVG，改为单日说明条。
        els.activityBody.append(h('p', { class: 'notice range-note' }, RANGE_DAY_NOTE));
      } else {
        const maxTokens = series.reduce((peak, slot) => Math.max(peak, Number.isFinite(slot.tokens) ? slot.tokens : 0), 0);
        const chart = activityChart(series);
        const chartBlock = h('div', { class: 'chart-block' },
          h('div', { class: 'chart-head' },
            h('h3', {}, '每日用量'),
            formatPeakLabel(maxTokens) ? h('span', { class: 'chart-peak mono' }, formatPeakLabel(maxTokens)) : null),
          h('div', { class: 'legend' },
            h('span', {}, h('i', { class: 'swatch solid-1', 'aria-hidden': 'true' }), '每日 Tokens'),
            h('span', {}, h('i', { class: 'swatch line-2', 'aria-hidden': 'true' }), 'MCP 调用')),
          h('div', {
            class: 'chart-scroll',
            role: 'region',
            'aria-label': `${label}每日用量与 MCP 调用图`,
            tabindex: '0',
          }, chart));
        els.activityBody.append(chartBlock);
      }
      if (data.truncated) els.activityBody.append(truncationNote(series.length));
      const table = dataTable({
        caption: range.preset === 'day' ? '当日用量数据' : `${label}每日用量数据`,
        headers: ['日期', '每日 Tokens', 'MCP 调用'],
        rows: series.map((slot) => [slot.date, formatCount(slot.tokens), formatCount(slot.mcpCalls)]),
        expanded: state.activityDataOpen,
        toggleId: 'btn-activity-data',
        tableId: 'activity-data-table',
        onToggle: () => { state.activityDataOpen = !state.activityDataOpen; },
      });
      if (table) els.activityBody.append(...table);
    },
  });
}

/* ==================== 用量明细区（02 §6.1 / AC-13 / AC-14） ==================== */

function trendNode(trend) {
  const text = formatTrend(trend);
  if (!text) return null;
  const tone = trend.direction === 'up' ? 'trend-up' : trend.direction === 'down' ? 'trend-down' : '';
  return h('span', { class: tone }, text);
}

function detailMetricWell(metric) {
  const label = DETAIL_METRIC_LABELS[metric.key] || metric.key;
  const isRatio = RATIO_KEYS.has(metric.key);
  const value = metric.value;
  const main = isRatio
    ? formatShare(value) || '—'
    : formatCompact(value);
  const hintParts = [];
  if (!isRatio && Number.isFinite(value)) hintParts.push(formatCount(value));
  const trend = trendNode(metric.trend);
  // T1b：完整值与趋势之间补分隔「·」（此前两项直接相连成「2,410,000,000较上一周期 ↑77.5%」）；
  // 「完整值 ·」作为不可拆的一组，窄屏（390）下在分隔之后折行，分隔符不会落单到行首。
  if (trend && hintParts.length) {
    return statWell({
      label,
      value: main,
      hint: h('span', { class: 'stat-hint-item' }, hintParts[0], h('span', { class: 'stat-hint-sep', 'aria-hidden': 'true' }, '·')),
    }, trend);
  }
  if (trend) hintParts.push(trend);
  return statWell({ label, value: main, hint: hintParts.length ? hintParts : null });
}

function modelRowNode(model, basis) {
  const segments = [
    { key: 'cached', label: '缓存输入', segClass: 'seg-cached', value: model.cached },
    { key: 'uncached', label: '未缓存输入', segClass: 'seg-uncached', value: model.uncached },
    { key: 'output', label: '输出', segClass: 'seg-output', value: model.output },
  ];
  const stack = h('div', { class: 'bar-stack', 'aria-hidden': 'true' });
  for (const segment of segments) {
    if (!Number.isFinite(segment.value) || segment.value <= 0 || basis <= 0) continue;
    const width = Math.min(100, (segment.value / basis) * 100);
    const fill = h('span', { class: `bar-seg ${segment.segClass}` });
    fill.style.width = `${width}%`; // 数值校验后经 style 设置（T-07-2）
    stack.append(fill);
  }
  const segmentText = segments
    .map((segment) => `${segment.label} ${formatCompact(segment.value)}`)
    .join(' · ');
  const sumOfThree = segments.reduce((total, segment) => total + (Number.isFinite(segment.value) ? segment.value : 0), 0);
  // 三段之和 ≠ totalTokensUsage 求和时两者如实显示（01 §3.3：不强行对齐）。
  const mismatch = Number.isFinite(model.total) && sumOfThree > 0 && Math.abs(sumOfThree - model.total) > 0.5
    ? `（分段合计 ${formatCompact(sumOfThree)}）`
    : null;
  return h('div', { class: 'model-row' },
    h('div', { class: 'model-row-head' },
      h('span', { class: 'name', title: model.name }, model.name),
      h('span', { class: 'num mono' }, formatCompact(model.total))),
    stack,
    h('p', { class: 'model-segments' }, segmentText, mismatch ? ` · ${mismatch.replace(/[（）]/g, '')}` : null));
}

function mcpRowNode(item) {
  const shareText = Number.isFinite(item.share) ? ` · ${formatShare(item.share)}` : '';
  const bar = Number.isFinite(item.share)
    ? (() => {
        const fill = h('span', { class: 'mcp-bar-fill' });
        fill.style.width = `${Math.min(100, Math.max(0, item.share))}%`;
        return h('div', { class: 'mcp-bar', 'aria-hidden': 'true' }, fill);
      })()
    : null;
  return h('div', { class: 'mcp-row' },
    h('div', { class: 'mcp-row-head' },
      h('span', { class: 'name', title: item.name }, item.name),
      h('span', { class: 'num mono' }, `${formatCount(item.calls)} 次${shareText}`)),
    bar);
}

function renderDetail() {
  const summary = state.summary;
  const block = summary.blocks.detailModel;
  const mcpBlock = summary.blocks.detailMcp;
  const range = effectiveRange('detail');
  const label = rangeLabelOf(range.preset);
  syncRangeControls('detail');
  const windowInfo = summary.windows?.detail;
  els.detailWindow.textContent = formatWindow(windowInfo?.start, windowInfo?.end) || '';
  // 模型半区（指标 + 按模型 + 分桶趋势）；失败无旧数据 → 跨两列错误块、MCP 半区照常（02 §6.1）。
  decorateBlock({
    block,
    errorEl: els.detailModelError,
    errorTextEl: els.detailModelErrorText,
    staleEl: els.detailModelStale,
    staleTextEl: els.detailModelStaleText,
    bodyEl: [els.detailTiles, els.detailModelList, els.detailTrend],
    renderBody: () => {
      els.detailBody.classList.toggle('model-error', false);
      clear(els.detailTiles);
      clear(els.detailModelList);
      clear(els.detailTrend);
      const metrics = Array.isArray(block.metrics) ? block.metrics : [];
      const byKey = new Map(metrics.map((metric) => [metric.key, metric]));
      els.detailTiles.append(...DETAIL_METRIC_ORDER.map((key) => detailMetricWell(byKey.get(key) || { key, value: null, trend: null })));
      // 按模型列表
      const models = Array.isArray(block.models) ? block.models : [];
      if (models.length === 0) {
        els.detailModelList.append(h('p', { class: 'state muted' }, `${label}暂无模型用量`));
      } else {
        // 条长基准 = 各模型 max(合计, 三段之和) 的最大值（02 §5）。
        const basis = models.reduce((peak, model) => {
          const sumOfThree = [model.cached, model.uncached, model.output]
            .reduce((total, value) => total + (Number.isFinite(value) ? value : 0), 0);
          return Math.max(peak, Number.isFinite(model.total) ? model.total : 0, sumOfThree);
        }, 0);
        const listId = 'detail-model-rows';
        const visible = state.modelExpanded ? models : models.slice(0, TABLE_PREVIEW_ROWS);
        els.detailModelList.append(
          h('div', { class: 'chart-head' },
            h('h3', {}, '按模型'),
            h('div', { class: 'legend' },
              h('span', {}, h('i', { class: 'swatch solid-1', 'aria-hidden': 'true' }), '缓存输入'),
              h('span', {}, h('i', { class: 'swatch stripe', 'aria-hidden': 'true' }), '未缓存输入'),
              h('span', {}, h('i', { class: 'swatch dots', 'aria-hidden': 'true' }), '输出'))),
          ...visible.map((model) => modelRowNode(model, basis)),
        );
        if (models.length > TABLE_PREVIEW_ROWS) {
          els.detailModelList.append(h('button', {
            class: 'btn btn-text expand-row', type: 'button', id: 'btn-detail-model-expand',
            'aria-expanded': state.modelExpanded ? 'true' : 'false', 'aria-controls': listId,
            on: { click: () => { state.modelExpanded = !state.modelExpanded; state.focusAfterRender = 'btn-detail-model-expand'; render(); } },
          }, state.modelExpanded ? '收起' : `展开全部（${models.length}）`));
        }
        if (block.truncated) els.detailModelList.append(truncationNote(models.length));
      }
      // 分桶趋势（P1；granularity 未知 / 缺绘图字段 → 整个图块不渲染、不留占位）。
      const buckets = block.buckets && Array.isArray(block.buckets.items) ? block.buckets.items : null;
      if (buckets && buckets.length > 0 && block.granularity) {
        const max = buckets.reduce((peak, bucket) => Math.max(peak, bucket.tokens || 0), 0);
        const chart = trendChart(buckets, block.granularity);
        els.detailTrend.append(
          h('div', { class: 'chart-head' },
            h('h3', {}, '分桶趋势'),
            formatPeakLabel(max) ? h('span', { class: 'chart-peak mono' }, formatPeakLabel(max)) : null),
          h('div', { class: 'legend' },
            h('span', {}, h('i', { class: 'swatch solid-1', 'aria-hidden': 'true' }), '非高峰'),
            h('span', {}, h('i', { class: 'swatch stripe', 'aria-hidden': 'true' }), '高峰')),
          h('div', {
            class: 'chart-scroll',
            role: 'region',
            'aria-label': `${label}分桶趋势图`,
            tabindex: '0',
          }, chart),
        );
        if (block.buckets.truncated) els.detailTrend.append(truncationNote(buckets.length));
        const table = dataTable({
          caption: `${label}分桶趋势数据`,
          headers: ['时段', 'Tokens', '类型'],
          rows: buckets.map((bucket) => [axisTextOf(bucket.at, block.granularity, true), formatCount(bucket.tokens), bucket.peak ? '高峰' : '非高峰']),
          expanded: state.trendDataOpen,
          toggleId: 'btn-detail-trend-data',
          tableId: 'detail-trend-data-table',
          onToggle: () => { state.trendDataOpen = !state.trendDataOpen; },
        });
        if (table) els.detailTrend.append(...table);
      }
    },
  });
  // 模型半区失败无旧数据 → 隐藏 tiles / model / trend（MCP 半区照常）。
  const modelFailedNoData = block && block.state === 'error' && !block.stale;
  els.detailBody.classList.toggle('model-error', Boolean(modelFailedNoData));
  // MCP 半区（独立降级）。
  decorateBlock({
    block: mcpBlock,
    errorEl: els.detailMcpError,
    errorTextEl: els.detailMcpErrorText,
    staleEl: els.detailMcpStale,
    staleTextEl: els.detailMcpStaleText,
    bodyEl: els.detailMcpBody,
    renderBody: () => {
      clear(els.detailMcpBody);
      const items = Array.isArray(mcpBlock.items) ? mcpBlock.items : [];
      if (items.length === 0) {
        els.detailMcpBody.append(h('p', { class: 'state muted' }, `${label}暂无 MCP 调用`));
        return;
      }
      const total = mcpBlock.totalCalls;
      const listId = 'detail-mcp-rows';
      const visible = state.mcpRowsExpanded ? items : items.slice(0, TABLE_PREVIEW_ROWS);
      els.detailMcpBody.append(
        h('div', { class: 'chart-head' },
          h('h3', {}, 'MCP 调用分布'),
          Number.isFinite(total) && total > 0 ? h('span', { class: 'chart-peak mono' }, `共 ${formatCount(total)} 次`) : null),
        ...visible.map((item) => mcpRowNode(item)),
      );
      if (items.length > TABLE_PREVIEW_ROWS) {
        els.detailMcpBody.append(h('button', {
          class: 'btn btn-text expand-row', type: 'button', id: 'btn-detail-mcp-expand',
          'aria-expanded': state.mcpRowsExpanded ? 'true' : 'false', 'aria-controls': listId,
          on: { click: () => { state.mcpRowsExpanded = !state.mcpRowsExpanded; state.focusAfterRender = 'btn-detail-mcp-expand'; render(); } },
        }, state.mcpRowsExpanded ? '收起' : `展开全部（${items.length}）`));
      }
      if (mcpBlock.truncated) els.detailMcpBody.append(truncationNote(items.length));
    },
  });
}

/* ==================== 确认弹窗（页内；T-17 / T-24；02 §4.3） ==================== */

function openUseDialog(resetType) {
  const def = RESET_GROUP_DEFS[resetType];
  const group = currentResetGroup(resetType);
  if (!def || !group || !group.use?.enabled || !selectedCardOf(group)) return; // 只在按钮启用且有卡时打开；未确认零出站
  cancelRangeRetry(); // 弹窗期间作废切档排队（T-24-2：弹窗期间不换缓存）
  state.dialog = { resetType };
  state.submitting = false;
  fillUseDialog(def, group);
  els.useDialogStatus.textContent = '';
  els.useDialog.setAttribute('aria-busy', 'false');
  els.useDialog.showModal();
  els.useDialog.focus(); // tabindex=-1：提交中先聚焦 dialog 本身，焦点不落到弹窗外
  els.btnUseCancel.focus(); // 默认焦点在「取消」（AC-11-1）
}

function fillUseDialog(def, group) {
  els.useDialogTitle.textContent = `使用${def.windowLabel}重置卡？`;
  const card = selectedCardOf(group); // 0.3.0：正文有效期取所选卡（默认最早过期）
  const expireText = card?.expireText || '—';
  els.useDialogDesc.textContent = `将消耗 1 张${def.windowLabel}重置卡（有效期至 ${expireText}），把${def.windowLabel}额度回满。此操作不可撤销。`;
  els.btnUseCancel.disabled = false;
  els.btnUseConfirm.disabled = false;
  els.btnUseConfirm.textContent = '确认使用';
}

function syncSubmittingUi() {
  const submitting = state.submitting;
  els.useDialog.setAttribute('aria-busy', submitting ? 'true' : 'false');
  els.useDialogStatus.textContent = submitting ? SUBMITTING_LABEL : '';
  els.btnUseCancel.disabled = submitting;
  els.btnUseConfirm.disabled = submitting;
  els.btnUseConfirm.textContent = submitting ? SUBMITTING_LABEL : '确认使用';
  // 两组「使用重置卡」提交中全部禁用（T-24-2）；非提交态由 renderReset 按最新 use 判定恢复。
  for (const resetType of RESET_GROUP_ORDER) {
    const button = document.getElementById(RESET_GROUP_DEFS[resetType].btnId);
    if (button) {
      button.disabled = true;
      button.textContent = submitting ? SUBMITTING_LABEL : '使用重置卡';
    }
  }
  syncRefreshButton();
}

/** 关闭弹窗（关闭后焦点归位：触发按钮；已禁用 / 不存在 → #reset-status）。 */
function closeUseDialog(resetType) {
  if (els.useDialog.open) els.useDialog.close();
  state.dialog = null;
  state.focusAfterRender = resetType ? RESET_GROUP_DEFS[resetType].btnId : 'reset-status';
}

async function confirmUse() {
  if (state.submitting || !state.dialog) return; // 连点不产生第 2 次 POST（AC-11-5）
  const resetType = state.dialog.resetType;
  state.submitting = true;
  els.useDialog.focus(); // T-24：提交中先聚焦 dialog（tabindex=-1）再禁用按钮，焦点不落到弹窗外
  syncSubmittingUi();
  try {
    // 0.3.0（AC-25）：页面提交 { resetType, recordId }（recordId = 所选卡；仅在防御性无卡分支省略 → 0.2.x 语义兼容）。
    const body = { resetType };
    const card = selectedCardOf(currentResetGroup(resetType));
    if (card) body.recordId = card.recordId;
    const data = await postOnce('/reset-use', body);
    closeUseDialog(resetType);
    state.submitting = false;
    const tone = data.result === 'success'
      ? (typeof data.message === 'string' && data.message.includes('额度尚未更新') ? 'warn' : 'success')
      : 'danger';
    const message = typeof data.message === 'string' && data.message
      ? data.message
      : RESET_USE_FALLBACK[data.result] || USE_UNKNOWN_MESSAGE;
    setResetStatus(message, tone); // 先写状态行，再渲染（焦点归位判定需要状态行可见）
    if (data.summary && typeof data.summary === 'object') applySummary(data); // 与 doRefresh 同一入口（data 含 summary / throttled）
    else render(); // 失败 / 被拒：无新 summary，按当前状态恢复（旧数据保留）
  } catch (error) {
    closeUseDialog(resetType);
    state.submitting = false;
    // 超时 / 网络 / 非 2xx / 响应不可解析 → 统一「结果未知」，不自动刷新、不重试（T-20-4 / 02 §7.4）。
    setResetStatus(error && typeof error.message === 'string' && error.message ? error.message : USE_UNKNOWN_MESSAGE, 'danger');
    render();
  } finally {
    syncRefreshButton();
  }
}

els.useDialog.addEventListener('cancel', (event) => {
  // Esc：空闲 = 取消（零出站）；提交中不关闭（T-24-3）。
  if (state.submitting) {
    event.preventDefault();
    return;
  }
  const resetType = state.dialog?.resetType || null;
  closeUseDialog(resetType);
  render();
});

// 显式 Tab 循环（弹窗内两点循环；原生 inert 兜底，02 §4.3）。
els.useDialog.addEventListener('keydown', (event) => {
  if (state.submitting || event.key !== 'Tab') return;
  const active = document.activeElement;
  if (active === els.btnUseConfirm && !event.shiftKey) {
    event.preventDefault();
    els.btnUseCancel.focus();
  } else if (active === els.btnUseCancel && event.shiftKey) {
    event.preventDefault();
    els.btnUseConfirm.focus();
  }
});

els.btnUseCancel.addEventListener('click', () => {
  if (state.submitting) return; // 提交中按钮已禁用
  const resetType = state.dialog?.resetType || null;
  closeUseDialog(resetType);
  render();
});

els.btnUseConfirm.addEventListener('click', () => void confirmUse());

/* ==================== 多标签布局（T1，02 §13）：常驻渲染 + 容器 hidden 切换；切标签零出站 ==================== */

function tabButton(id) {
  return document.getElementById(`tab-${id}`);
}

/** 事件目标所属的标签 id（沿 parentNode 上溯到 role=tab；非标签栏内的标签按钮 → null）。 */
function tabIdOf(node) {
  for (let current = node; current && current !== els.tabBar; current = current.parentNode) {
    if (current.getAttribute?.('role') === 'tab') {
      const id = String(current.id || '').replace(/^tab-/, '');
      return TAB_IDS.includes(id) ? id : null;
    }
  }
  return null;
}

/** 目标是否位于「当前隐藏的面板」内（沿 parentNode 上溯到 role=tabpanel；不用 closest——测试桩不支持）。 */
function inHiddenTabpanel(node) {
  for (let current = node; current && typeof current === 'object'; current = current.parentNode) {
    if (current.getAttribute?.('role') === 'tabpanel') return current.hidden === true;
  }
  return false;
}

/**
 * 按当前标签同步标签栏、两个面板与两组骨架：aria-selected / tabindex（roving tabindex）、面板与骨架的 hidden。
 * mode 由 render() 的出口给出：'loading' | 'content' → 显示标签栏；'empty' | 'error' → 隐藏（没有可切换的内容）；
 * 未给出（selectTab 调用）→ 不改标签栏自身的显隐。不请求、不渲染、不改 summary。
 */
function syncTabs(mode) {
  const active = TAB_IDS.includes(state.activeTab) ? state.activeTab : TAB_DEFAULT;
  for (const id of TAB_IDS) {
    const selected = id === active;
    const tab = tabButton(id);
    if (tab) {
      tab.setAttribute('aria-selected', selected ? 'true' : 'false');
      tab.setAttribute('tabindex', selected ? '0' : '-1');
    }
    const panel = document.getElementById(`tabpanel-${id}`);
    if (panel) panel.hidden = !selected;
    const skeleton = document.getElementById(`loading-${id}`);
    if (skeleton) skeleton.hidden = !selected;
  }
  if (mode !== undefined) show(els.tabBar, mode === 'loading' || mode === 'content');
}

/**
 * 切换标签（点击 / 方向键）：改 state.activeTab → 切面板与骨架组的 hidden → 更新 aria-selected / tabindex → 聚焦该标签。
 * 不调用 fetch、不触发 render()、不改 summary（数据仍按刷新轮全量拉取，AC-16 计数公式不变）。
 * 确认弹窗打开期间直接返回：原生 modal 已让页面其余部分 inert，这里是守卫的二次保险（提交中弹窗保持打开，同样被挡）。
 */
function selectTab(id) {
  if (state.dialog) return;
  if (!TAB_IDS.includes(id)) return;
  state.activeTab = id;
  syncTabs();
  tabButton(id)?.focus(); // 点击：选中并显式聚焦（Safari 点击不聚焦按钮；指针触发的聚焦不显示 :focus-visible 环）
}

// 标签栏事件委托：点击 = 选中；→ / ← = 自动激活另一标签并把焦点移过去（仅两项，不实现 Home / End）。
els.tabBar.addEventListener('click', (event) => {
  const id = tabIdOf(event.target);
  if (id) selectTab(id);
});
els.tabBar.addEventListener('keydown', (event) => {
  if (state.dialog) return; // 弹窗打开 / 提交中：原生 modal 已让标签栏 inert，此处不拦截按键、不切换
  if (event.key !== 'ArrowRight' && event.key !== 'ArrowLeft') return;
  const current = tabIdOf(event.target);
  if (!current) return;
  event.preventDefault();
  const step = event.key === 'ArrowRight' ? 1 : TAB_IDS.length - 1;
  selectTab(TAB_IDS[(TAB_IDS.indexOf(current) + step) % TAB_IDS.length]);
});

/* ==================== 总渲染入口 ==================== */

function renderPageError(message) {
  els.pageErrorText.textContent = message;
  show(els.pageError, true);
  show(els.pageEmpty, false);
  show(els.pageLoading, false);
  show(els.content, false);
  syncTabs('error'); // 页面级错误：没有可切换的内容，隐藏标签栏
  syncRefreshButton();
  renderHead();
}

function render() {
  const summary = state.summary;
  show(els.pageLoading, false);
  const failed = uniformTotalFailure(summary);
  if (state.pageError) {
    renderPageError(typeof state.pageError === 'string' ? PAGE_ERRORS[state.pageError] : state.pageError.message);
    return;
  }
  if (failed) {
    renderPageError(failed);
    return;
  }
  show(els.pageError, false);
  if (!summary) {
    show(els.pageLoading, true);
    show(els.content, false);
    show(els.pageEmpty, false);
    syncTabs('loading'); // 加载：显示标签栏与当前标签的骨架组
    renderHead();
    return;
  }
  if (summary.configured === false) {
    show(els.pageEmpty, true);
    show(els.content, false);
    syncTabs('empty'); // 页面级空态：隐藏标签栏
    renderHead();
    return;
  }
  show(els.pageEmpty, false);
  show(els.content, true);
  renderHead();
  renderQuota();
  renderReset();
  renderExpiry();
  renderActivity();
  renderDetail();
  updateCountdowns();
  syncTabs('content'); // 内容：两个面板都已重绘（隐藏的一并更新），只切换显隐；state.activeTab 不被重置
  if (state.focusAfterRender) {
    const raw = state.focusAfterRender;
    state.focusAfterRender = null;
    const target = raw === 'reset-status' ? els.resetStatus : document.getElementById(raw);
    // T1 焦点归位守卫（02 §13.9-4）：目标落在当前隐藏的面板内 → 改为聚焦当前标签（兜底；触发按钮都在当前可见面板内）。
    const targetHidden = inHiddenTabpanel(target);
    const statusHidden = inHiddenTabpanel(els.resetStatus);
    if (!state.dialog && target && !target.disabled && !target.hidden && !targetHidden) target.focus();
    else if (!state.dialog && !statusHidden && els.resetStatus && !els.resetStatus.hidden) els.resetStatus.focus();
    else if (!state.dialog && (targetHidden || statusHidden)) tabButton(state.activeTab)?.focus();
  }
}

/** 倒计时在页面内走动：每 60 秒重算文本，不产生上游请求。 */
function updateCountdowns() {
  const now = Date.now();
  for (const node of document.querySelectorAll('[data-next-reset]')) {
    const at = Number(node.dataset.nextReset);
    node.textContent = formatResetLine(at, now) || '';
  }
}

/** 倒计时归零 → 仅为「曾为未来」且未触发过的重置时间刷新一次（同一时间戳只触发一次）。 */
function checkZeroRefresh() {
  const limits = state.summary?.blocks?.quota?.limits || [];
  const now = Date.now();
  for (const limit of limits) {
    const at = limit.nextResetAt;
    if (shouldTriggerZeroRefresh(at, now, state.futureResets.has(at), state.firedResets.has(at))) {
      state.firedResets.add(at);
      void doRefresh();
      return; // 一轮全量刷新覆盖全部额度
    }
  }
}

// ---------- 定时器：自动刷新按配置链式调度；页面不可见时跳过 ----------

let autoTimer = null;
let countdownTimer = null;

function scheduleAutoRefresh() {
  clearTimeout(autoTimer);
  autoTimer = null;
  const sec = state.summary?.autoRefreshSec;
  if (!Number.isFinite(sec) || sec <= 0) return; // 关闭：只在进入页面、手动刷新、倒计时归零时查询
  autoTimer = setTimeout(() => {
    autoTimer = null;
    if (!document.hidden) void doRefresh(); // 弹窗打开 / 提交中：doRefresh 守卫直接返回（02 §8-2）
    scheduleAutoRefresh();
  }, sec * 1000);
}

document.addEventListener('visibilitychange', () => {
  if (document.hidden) return;
  updateCountdowns();
  const sec = state.summary?.autoRefreshSec;
  const updatedAt = latestUpdatedAt(state.summary || {});
  if (Number.isFinite(sec) && sec > 0 && Date.now() - updatedAt >= sec * 1000) void doRefresh();
});

// ---------- 事件与启动 ----------

els.refresh.addEventListener('click', () => void doRefresh());
els.emptyRefresh.addEventListener('click', () => void doRefresh());
els.pageRetry.addEventListener('click', () => void doRefresh());
for (const id of [
  'btn-quota-retry', 'btn-quota-error-retry',
  'btn-reset-retry', 'btn-reset-error-retry',
  'btn-activity-retry', 'btn-activity-error-retry',
  'btn-detail-model-retry', 'btn-detail-model-error-retry',
  'btn-detail-mcp-retry', 'btn-detail-mcp-error-retry',
]) {
  // 区块「重试」= 一次全量刷新，与页头「刷新」共享同一节流（02 审查意见 #4）。
  document.getElementById(id)?.addEventListener('click', () => void doRefresh());
}

// 统计维度段控（0.3.0，02 §20）：两区块各自委托点击 / 方向键；「应用」按钮在自选日期表单内。
wireRangeSegmented('activity', els.rangeActivity);
wireRangeSegmented('detail', els.rangeDetail);
els.btnRangeActivityApply?.addEventListener('click', () => onApplyRange('activity'));
els.btnRangeDetailApply?.addEventListener('click', () => onApplyRange('detail'));

async function boot() {
  setRefreshing(true);
  render();
  try {
    applySummary(await api('POST', '/refresh'));
  } catch (error) {
    if (error.message === PAGE_ERRORS.handshake) state.pageError = 'handshake';
    else if (error.message === PAGE_ERRORS.token) state.pageError = 'token';
    else {
      // 只接收后端固定错误体的文案（带 code）；其余一律按「无法连接插件 API」。
      state.pageError = error.code ? { message: error.message } : 'api';
    }
    render();
  } finally {
    setRefreshing(false);
    renderHead();
  }
}

if (document.readyState === 'complete') sendReady();
else window.addEventListener('load', sendReady);
countdownTimer = setInterval(() => {
  updateCountdowns();
  checkZeroRefresh();
}, COUNTDOWN_TICK_MS);
void boot();

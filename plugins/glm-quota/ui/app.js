/* GLM Coding Plan 用量插件页面：postMessage 握手 + 短期 token + 只读渲染。
 * 安全红线 T-07/T-08/T-09：只用安全 DOM 构造（createElement / createTextNode，不拼接 HTML 字符串）；token / nonce / sessionKey 只存内存；
 * 只请求 /plugin-api/glm-quota/<白名单路径>；无外链、无外部资源、无本地存储。
 * 页面只做格式化、状态档位与倒计时；窗口识别、口径换算、错误分类、字符串限长均在插件后端完成。
 */
import {
  collectFutureResets,
  formatAmount,
  formatAutoRefresh,
  formatCount,
  formatExpiryLine,
  formatLocalTime,
  formatPercent,
  formatResetLine,
  formatUpdatedAt,
  formatWindow,
  quotaStateOf,
  shouldTriggerZeroRefresh,
} from './format.js';

const PLUGIN_ID = 'glm-quota';
const API_BASE = `/plugin-api/${PLUGIN_ID}`;
const HANDSHAKE_TIMEOUT_MS = 8000;
const COUNTDOWN_TICK_MS = 60_000;
const TABLE_PREVIEW_ROWS = 8;
const LEVEL_LABEL_MAX = 16;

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
const NO_TOOL_MESSAGE = '近 24 小时暂无 MCP 调用';

const CARD_TITLES = Object.freeze([
  ['5h', '5 小时额度'],
  ['week', '周额度'],
  ['mcp', 'MCP 月额度'],
]);

const state = {
  summary: null,
  refreshing: false,
  pageError: null, // 'handshake' | 'token' | 'api' | { message }（后者只接收后端固定错误体）
  throttleUntil: 0,
  futureResets: new Set(), // 本次拿到数据时仍在未来的重置时间戳
  firedResets: new Set(), // 已为其触发过归零刷新的时间戳
  mcpExpanded: false,
  modelExpanded: false,
  toolExpanded: false,
  focusAfterRender: null,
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
  quotaGrid: document.getElementById('quota-grid'),
  quotaEmpty: document.getElementById('quota-empty'),
  quotaError: document.getElementById('quota-error'),
  quotaErrorText: document.getElementById('quota-error-text'),
  quotaStale: document.getElementById('quota-stale'),
  quotaStaleText: document.getElementById('quota-stale-text'),
  expiry: document.getElementById('expiry-notice'),
  modelWindow: document.getElementById('model-window'),
  modelBody: document.getElementById('model-body'),
  modelError: document.getElementById('model-error'),
  modelErrorText: document.getElementById('model-error-text'),
  modelStale: document.getElementById('model-stale'),
  modelStaleText: document.getElementById('model-stale-text'),
  toolWindow: document.getElementById('tool-window'),
  toolBody: document.getElementById('tool-body'),
  toolError: document.getElementById('tool-error'),
  toolErrorText: document.getElementById('tool-error-text'),
  toolStale: document.getElementById('tool-stale'),
  toolStaleText: document.getElementById('tool-stale-text'),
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

async function api(method, path, attempt = 0) {
  const current = await getToken();
  let response;
  try {
    response = await fetch(`${API_BASE}${path}`, {
      method,
      headers: { authorization: `Bearer ${current}` },
      body: undefined,
    });
  } catch {
    throw new Error(PAGE_ERRORS.api);
  }
  if (response.status === 401 && attempt === 0) {
    token = null;
    requestToken(true); // 强制请求：401 可能紧跟上次请求（如插件重启后旧 token 立即失效），不受 800ms 去重影响
    return api(method, path, 1); // 401 只重取 token 一次并重放；getToken 内层的请求会被 800ms 去重，不再重复发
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

// ---------- 安全 DOM 构造（上游字符串一律文本节点；上游值不进 class / href / src）----------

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

function clear(node) {
  while (node.firstChild) node.removeChild(node.firstChild);
}

function show(node, visible) {
  if (node) node.hidden = !visible;
}

function badge(tone, label) {
  return h('span', { class: `badge ${TONE_CLASS[tone] || ''}`.trim() },
    h('i', { class: 'dot', 'aria-hidden': 'true' }), label);
}

function announce(text) {
  els.status.textContent = text;
}

// ---------- 刷新与节流 ----------

function setRefreshing(busy) {
  state.refreshing = busy;
  els.refresh.setAttribute('aria-busy', busy ? 'true' : 'false');
  els.refresh.classList.toggle('spinning', busy);
  els.refreshLabel.textContent = busy ? '刷新中…' : '刷新';
  syncRefreshButton();
}

/** 刷新按钮态：刷新中 / 握手或页面级错误（用「重试」）/ 节流冷却 → 禁用；空态与正常态 → 可用。 */
function syncRefreshButton() {
  const cooling = state.throttleUntil > Date.now();
  const noDataError = Boolean(state.pageError) || Boolean(state.summary && uniformTotalFailure(state.summary));
  els.refresh.disabled = state.refreshing || noDataError || cooling;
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

async function doRefresh() {
  if (state.refreshing) return; // 刷新中按钮已禁用；这里兜底防重复提交
  setRefreshing(true);
  try {
    const data = await api('POST', '/refresh');
    state.pageError = null;
    applySummary(data);
    const blockFailure = firstBlockError(data.summary);
    if (data.throttled) announce('刚更新过，稍后可刷新');
    else if (blockFailure) announce(`刷新失败：${blockFailure}`);
    else announce(`已更新 · ${formatLocalTime(data.summary.updatedAt, Date.now()) || ''}`);
  } catch (error) {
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
  for (const key of ['quota', 'model', 'tool']) {
    const message = blocks[key]?.error?.message;
    if (message) return BLOCK_ERROR_MESSAGES[blocks[key].error.code] || message;
  }
  return null;
}

/** 三区块同类别且都无旧数据的全失败 → 页面级显示一次（02 §5.1）；否则 false。 */
function uniformTotalFailure(summary) {
  const blocks = [summary?.blocks?.quota, summary?.blocks?.model, summary?.blocks?.tool];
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
  els.headMeta.append(...parts);
  syncRefreshButton();
}

function latestUpdatedAt(summary) {
  const times = [summary.blocks?.quota, summary.blocks?.model, summary.blocks?.tool]
    .map((block) => (block && block.state === 'ok' ? block.updatedAt : 0));
  return times.length ? Math.max(...times) : 0;
}

function staleText(block, now) {
  const last = formatLocalTime(block.lastOkAt, now);
  return `${BLOCK_ERROR_MESSAGES[block.error?.code] || ''} · 数据可能过期 · 上次成功 ${last || '—'}`;
}

/**
 * 区块通用（02 §5.2）：无旧数据的错误 → 替换区块内容；有旧数据（stale）→ 过期条 + 保留内容。
 * bodyEl 可省略（额度区的内容挂在固定的 grid / empty 两个节点上，由 renderBody 自行切换）。
 */
function decorateBlock({ block, errorEl, errorTextEl, staleEl, staleTextEl, bodyEl, renderBody }) {
  const now = Date.now();
  const failed = block && block.state === 'error';
  const message = failed ? BLOCK_ERROR_MESSAGES[block.error?.code] || '' : '';
  show(errorEl, failed && !block.stale);
  if (failed && !block.stale) errorTextEl.textContent = message;
  show(staleEl, failed && Boolean(block.stale));
  if (failed && block.stale) staleTextEl.textContent = staleText(block, now);
  show(bodyEl, !failed || Boolean(block.stale));
  if (failed && !block.stale) {
    if (bodyEl) clear(bodyEl);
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

function summaryList(entries) {
  return h('dl', { class: 'summary' }, entries.flatMap(([label, value]) => [
    h('dt', {}, label), h('dd', { class: 'mono' }, value),
  ]));
}

function usageTable({ caption, headers, rows, expanded, onToggle, toggleId }) {
  if (rows.length === 0) return null;
  const visible = expanded ? rows : rows.slice(0, TABLE_PREVIEW_ROWS);
  const table = h('table', { class: 'usage-table' },
    h('caption', { class: 'sr-only' }, caption),
    h('thead', {}, h('tr', {}, headers.map((header, index) => h('th', { scope: 'col', class: index ? 'num' : 'name' }, header)))),
    h('tbody', {}, visible.map((row) => h('tr', {}, row.map((cell, index) => h('td', { class: index ? 'num mono' : 'name' }, cell))))));
  const nodes = [h('div', { class: 'table-wrap' }, table)];
  if (rows.length > TABLE_PREVIEW_ROWS) {
    nodes.push(h('button', {
      class: 'btn btn-text expand-row', type: 'button', id: toggleId, 'aria-expanded': expanded ? 'true' : 'false',
      on: { click: onToggle },
    }, expanded ? '收起' : `展开全部（${rows.length}）`));
  }
  return nodes;
}

function renderModel() {
  const summary = state.summary;
  decorateBlock({
    block: summary.blocks.model,
    errorEl: els.modelError,
    errorTextEl: els.modelErrorText,
    staleEl: els.modelStale,
    staleTextEl: els.modelStaleText,
    renderBody: () => {
      const block = summary.blocks.model;
      els.modelWindow.textContent = formatWindow(summary.window?.start, summary.window?.end) || '';
      clear(els.modelBody);
      els.modelBody.append(summaryList([
        ['合计 tokens', formatCount(block.totalTokens)],
        ['调用次数', formatCount(block.totalCalls)],
      ]));
      const rows = (block.models || []).map((model) => [model.name, formatCount(model.tokens), formatCount(model.calls)]);
      const table = usageTable({
        caption: '按模型用量明细',
        headers: ['模型', 'tokens', '调用次数'],
        rows,
        expanded: state.modelExpanded,
        toggleId: 'btn-model-expand',
        onToggle: () => { state.modelExpanded = !state.modelExpanded; state.focusAfterRender = 'btn-model-expand'; render(); },
      });
      if (table) els.modelBody.append(...table); // 明细缺失或为空：只显示合计，不出空表（AC-03-2）
    },
  });
}

function renderTool() {
  const summary = state.summary;
  decorateBlock({
    block: summary.blocks.tool,
    errorEl: els.toolError,
    errorTextEl: els.toolErrorText,
    staleEl: els.toolStale,
    staleTextEl: els.toolStaleText,
    renderBody: () => {
      const block = summary.blocks.tool;
      els.toolWindow.textContent = formatWindow(summary.window?.start, summary.window?.end) || '';
      clear(els.toolBody);
      const tools = block.tools || [];
      if (tools.length === 0) {
        els.toolBody.append(h('p', { class: 'state muted' }, NO_TOOL_MESSAGE));
        return;
      }
      const total = tools.reduce((sum, tool) => sum + (Number.isFinite(tool.calls) ? tool.calls : 0), 0);
      els.toolBody.append(summaryList([['调用次数', formatCount(total)]]));
      const table = usageTable({
        caption: '按 MCP 工具用量明细',
        headers: ['工具', '调用次数'],
        rows: tools.map((tool) => [tool.name, formatCount(tool.calls)]),
        expanded: state.toolExpanded,
        toggleId: 'btn-tool-expand',
        onToggle: () => { state.toolExpanded = !state.toolExpanded; state.focusAfterRender = 'btn-tool-expand'; render(); },
      });
      if (table) els.toolBody.append(...table);
    },
  });
}

function renderPageError(message) {
  els.pageErrorText.textContent = message;
  show(els.pageError, true);
  show(els.pageEmpty, false);
  show(els.pageLoading, false);
  show(els.content, false);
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
    renderHead();
    return;
  }
  if (summary.configured === false) {
    show(els.pageEmpty, true);
    show(els.content, false);
    renderHead();
    return;
  }
  show(els.pageEmpty, false);
  show(els.content, true);
  renderHead();
  renderQuota();
  renderExpiry();
  renderModel();
  renderTool();
  updateCountdowns();
  if (state.focusAfterRender) {
    const target = document.getElementById(state.focusAfterRender);
    state.focusAfterRender = null;
    if (target) target.focus();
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
    if (!document.hidden) void doRefresh();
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
  'btn-model-retry', 'btn-model-error-retry',
  'btn-tool-retry', 'btn-tool-error-retry',
]) {
  // 区块「重试」= 一次全量刷新，与页头「刷新」共享同一节流（02 审查意见 #4）。
  document.getElementById(id)?.addEventListener('click', () => void doRefresh());
}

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

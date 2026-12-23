/* WorkBuddy 适配器页面：postMessage 握手 + 短期 token + 账号池/Key/调度管理。 */
import { computeModelDiff, parseResourceLines } from './model-diff.js';

const PLUGIN_ID = 'workbuddy-adapter';
/** 页头「刷新」并发上限：每账号刷新内部并行 2 个上游 GET，2 账号并发 = 最多 4 个出站（宿主每插件并发 8）。 */
const REFRESH_ALL_CONCURRENCY = 2;

const state = {
  meta: null,
  accounts: [],
  keys: [],
  bindings: [],
  tab: 'accounts',
  filters: { realm: '', status: 'all', q: '' },
  loading: true,
  error: null,
  refreshingAll: false,
  busy: new Set(),
  modal: null,
  oauthTimer: null,
  resourceOpen: false,
  resourceInput: '',
  resourceModels: null,
  // 全部签到运行态（02-ui §4.2）：轮询只拉 /meta + /accounts，局部替换各行签到槽，不整表重绘
  checkinRun: { phase: 'idle', total: null, skipped: null, failures: 0, timer: null },
  // 自动签到开关切换失败提示（开关下 role="alert" 一行；状态不变）
  checkinSettingsAlert: null,
  // 轮询：请求不重叠（pollInFlight）；工具栏节点引用供局部更新（不重建工具栏，搜索框不丢焦点）
  checkinPollInFlight: false,
  checkinRunSummary: null,
  checkinToolbarNodes: null,
};

const els = {
  stats: document.getElementById('stats'),
  toolbar: document.getElementById('toolbar'),
  content: document.getElementById('content'),
  modalRoot: document.getElementById('modal-root'),
  toastRoot: document.getElementById('toast-root'),
  tabs: Array.from(document.querySelectorAll('.tab')),
  refresh: document.getElementById('btn-refresh'),
  addAccount: document.getElementById('btn-add-account'),
};

// ---------- 宿主握手与 token（宿主 4.26 契约：nonce + 文档级 sessionKey + load 后 ready）----------

let token = null;
let tokenWaiters = [];
let lastTokenRequest = 0;
let readySent = false;
// nonce 只读自 URL query；sessionKey 只经 postMessage 获取；两者与 token 都只存内存，不写 URL/存储/日志。
const handshake = {
  nonce: new URLSearchParams(location.search).get('nonce') || '',
  sessionKey: '',
};
let sessionKeyWaiters = [];
let refreshAllPromise = null;
let autoRefreshTimer = null;

function setTheme(theme) {
  document.documentElement.dataset.theme = theme === 'light' ? 'light' : 'dark';
}

function notifySessionKey() {
  const waiters = sessionKeyWaiters;
  sessionKeyWaiters = [];
  for (const waiter of waiters) waiter();
}

function waitForSessionKey(timeoutMs = 8000) {
  if (handshake.sessionKey) return Promise.resolve();
  return new Promise((resolve, reject) => {
    const wake = () => {
      clearTimeout(timer);
      resolve();
    };
    const timer = setTimeout(() => {
      const index = sessionKeyWaiters.indexOf(wake);
      if (index >= 0) sessionKeyWaiters.splice(index, 1);
      reject(new Error('宿主握手未完成，请重新打开插件页面'));
    }, timeoutMs);
    sessionKeyWaiters.push(wake);
  });
}

function sendReady() {
  if (readySent || !handshake.nonce) return;
  readySent = true;
  // 宿主仅在文档 load 后受理 ready（DOM 解析阶段的 ready 会被忽略）。
  window.parent.postMessage(
    { source: 'plugin', type: 'subdeck:ready', nonce: handshake.nonce },
    '*',
  );
}

function requestToken(force = false) {
  if (!handshake.nonce || !handshake.sessionKey) return;
  const nowMs = Date.now();
  if (!force && nowMs - lastTokenRequest < 800) return;
  lastTokenRequest = nowMs;
  window.parent.postMessage(
    {
      source: 'plugin',
      type: 'subdeck:token-request',
      nonce: handshake.nonce,
      sessionKey: handshake.sessionKey,
    },
    '*',
  );
}

function getToken() {
  if (token) return Promise.resolve(token);
  return (async () => {
    try {
      await waitForSessionKey();
    } catch (error) {
      throw new Error(error?.message || '宿主握手未完成，请重新打开插件页面');
    }
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        const index = tokenWaiters.indexOf(waiter);
        if (index >= 0) tokenWaiters.splice(index, 1);
        reject(new Error('获取宿主令牌超时，请重试'));
      }, 8000);
      const waiter = (value) => {
        clearTimeout(timer);
        resolve(value);
      };
      tokenWaiters.push(waiter);
      requestToken(true);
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
  // 只接受宿主父窗口的消息：忽略同页其它框架投递的伪造 init/token。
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
    render();
  } else if (data.type === 'subdeck:theme') {
    setTheme(data.payload?.theme);
  } else if (data.type === 'subdeck:token') {
    receiveToken(data.payload?.token);
  }
});

async function api(method, path, body, attempt = 0, timeoutMs = 0) {
  const current = await getToken();
  const headers = { authorization: `Bearer ${current}` };
  if (body !== undefined) headers['content-type'] = 'application/json';
  // timeoutMs（可选，v0.2.4 签到用）：超时抛 error.timeout=true，由调用方以重新读取状态为准、不直接重发
  const controller = timeoutMs > 0 ? new AbortController() : null;
  const timer = controller ? setTimeout(() => controller.abort(), timeoutMs) : null;
  let response;
  try {
    response = await fetch(`/plugin-api/${PLUGIN_ID}${path}`, {
      method,
      headers,
      body: body === undefined ? undefined : JSON.stringify(body),
      ...(controller ? { signal: controller.signal } : {}),
    });
  } catch (error) {
    if (controller?.signal.aborted) {
      const timeoutError = new Error('请求超时');
      timeoutError.timeout = true;
      throw timeoutError;
    }
    throw new Error('无法连接插件 API，请确认插件正在运行');
  } finally {
    if (timer) clearTimeout(timer);
  }
  if (response.status === 401 && attempt === 0) {
    token = null;
    requestToken(true);
    return api(method, path, body, 1);
  }
  const data = await response.json().catch(() => ({}));
  if (!response.ok) {
    const error = new Error(data?.error?.message || `请求失败 (${response.status})`);
    error.code = data?.error?.code || '';
    error.details = data?.error || null;
    throw error;
  }
  return data;
}

// ---------- DOM / 格式化 ----------

function h(tag, attrs = {}, ...children) {
  const node = document.createElement(tag);
  for (const [key, value] of Object.entries(attrs || {})) {
    if (value === undefined || value === null || value === false) continue;
    if (key === 'class') node.className = value;
    else if (key === 'text') node.textContent = value;
    else if (key === 'dataset') Object.assign(node.dataset, value);
    else if (key.startsWith('on') && typeof value === 'function') {
      node.addEventListener(key.slice(2).toLowerCase(), value);
    } else if (key === 'disabled' || key === 'checked' || key === 'selected' || key === 'hidden' || key === 'required' || key === 'readOnly') {
      node[key] = Boolean(value);
    } else if (key === 'value') {
      node.value = value;
    } else {
      node.setAttribute(key, value === true ? '' : String(value));
    }
  }
  for (const child of children.flat(Infinity)) {
    if (child === undefined || child === null || child === false) continue;
    if (typeof child === 'string' || typeof child === 'number') node.append(document.createTextNode(String(child)));
    else node.append(child);
  }
  return node;
}

function badge(label, tone = '') {
  return h('span', { class: `badge ${tone}`.trim() }, label);
}

function formatTime(iso) {
  if (!iso) return '—';
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return '—';
  return date.toLocaleString('zh-CN', { hour12: false });
}

function formatShortTime(iso) {
  if (!iso) return '—';
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return '—';
  const pad = (n) => String(n).padStart(2, '0');
  return `${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}`;
}

function formatNumber(value) {
  if (typeof value !== 'number' || !Number.isFinite(value)) return '—';
  return value.toLocaleString('zh-CN');
}

// 签到时间一律按北京时间展示（02-ui §2.2），不随浏览器时区；当日「今天 HH:mm」、往日「上次 MM-DD HH:mm」。
const beijingClock = new Intl.DateTimeFormat('zh-CN', {
  timeZone: 'Asia/Shanghai',
  hour: '2-digit',
  minute: '2-digit',
  hourCycle: 'h23',
});
const beijingDate = new Intl.DateTimeFormat('zh-CN', {
  timeZone: 'Asia/Shanghai',
  year: 'numeric',
  month: '2-digit',
  day: '2-digit',
});
const beijingDateTime = new Intl.DateTimeFormat('zh-CN', {
  timeZone: 'Asia/Shanghai',
  year: 'numeric',
  month: '2-digit',
  day: '2-digit',
  hour: '2-digit',
  minute: '2-digit',
  hourCycle: 'h23',
});

function beijingDateTimeText(value) {
  if (!value) return '';
  const date = value instanceof Date ? value : new Date(value);
  if (Number.isNaN(date.getTime())) return '';
  return beijingDateTime.format(date);
}

function beijingDayKey(value) {
  if (!value) return null;
  const date = value instanceof Date ? value : new Date(value);
  if (Number.isNaN(date.getTime())) return null;
  const parts = beijingDate.formatToParts(date);
  const pick = (type) => parts.find((part) => part.type === type)?.value || '';
  return `${pick('year')}-${pick('month')}-${pick('day')}`;
}

function beijingClockText(value) {
  const date = value instanceof Date ? value : new Date(value);
  if (Number.isNaN(date.getTime())) return '';
  return beijingClock.format(date);
}

/** 当日记录「今天 HH:mm」，往日记录「上次 MM-DD HH:mm」（均为北京时间）。 */
function checkinTimeText(iso) {
  if (!iso) return '';
  const day = beijingDayKey(iso);
  const clock = beijingClockText(iso);
  if (!day || !clock) return '';
  return day === beijingDayKey(new Date()) ? `今天 ${clock}` : `上次 ${day.slice(5)} ${clock}`;
}

function formatDuration(seconds) {
  const total = Math.max(0, Math.round(Number(seconds) || 0));
  if (total < 60) return `${total} 秒`;
  if (total < 3600) return `${Math.floor(total / 60)} 分 ${total % 60} 秒`;
  if (total < 86400) return `${Math.floor(total / 3600)} 小时 ${Math.floor((total % 3600) / 60)} 分`;
  return `${Math.floor(total / 86400)} 天 ${Math.floor((total % 86400) / 3600)} 小时`;
}

function maskUid(uid) {
  const text = String(uid || '');
  if (!text) return '—';
  if (text.length <= 8) return `${text.slice(0, 2)}***`;
  return `${text.slice(0, 4)}***${text.slice(-2)}`;
}

function formatApiError(err) {
  const lines = [err?.message || '操作失败'];
  const details = err?.details;
  if (details?.fieldErrors && Array.isArray(details.fieldErrors)) {
    for (const item of details.fieldErrors) {
      const text = item.field ? `${item.field}: ${item.message}` : item.message;
      if (text && !lines.includes(text)) lines.push(text);
    }
  }
  return lines.join('\n');
}

function showToast(message, tone = 'info') {
  const node = h('div', { class: `toast ${tone}` }, String(message));
  els.toastRoot.append(node);
  setTimeout(() => node.remove(), 4500);
}

function setDisabled(button, disabled, busyLabel) {
  if (!button) return;
  if (disabled) {
    button.dataset.originalText = button.textContent;
    button.disabled = true;
    if (busyLabel) button.textContent = busyLabel;
  } else {
    button.disabled = false;
    if (button.dataset.originalText) {
      button.textContent = button.dataset.originalText;
      delete button.dataset.originalText;
    }
  }
}

async function copyText(text) {
  try {
    if (navigator.clipboard && typeof navigator.clipboard.writeText === 'function') {
      await navigator.clipboard.writeText(text);
      return true;
    }
  } catch {
    /* fallback */
  }
  try {
    const area = h('textarea', { value: text, readOnly: true, style: 'position:fixed;opacity:0' });
    document.body.append(area);
    area.select();
    const ok = document.execCommand('copy');
    area.remove();
    return ok;
  } catch {
    return false;
  }
}

// ---------- 数据加载 ----------

async function loadAll({ silent = false } = {}) {
  if (!silent) {
    state.loading = true;
    state.error = null;
    render();
  }
  try {
    const [meta, accounts, keys, bindings] = await Promise.all([
      api('GET', '/meta'),
      api('GET', '/accounts'),
      api('GET', '/keys'),
      api('GET', '/bindings'),
    ]);
    state.meta = meta;
    state.accounts = accounts.items || [];
    state.keys = keys.items || [];
    state.bindings = bindings.items || [];
    state.error = null;
    // 刷新后仍有「全部签到」在进行中 → 渲染运行态并从轮询继续（02-ui §4.2 刷新恢复）
    if (meta.checkin?.runInProgress && state.checkinRun.phase !== 'running') {
      state.checkinRun.phase = 'running';
      state.checkinRun.failures = 0;
      scheduleCheckinPoll(CHECKIN_POLL_BASE_MS);
    }
  } catch (err) {
    state.error = err?.message || '加载失败';
  } finally {
    state.loading = false;
    render();
    if (!refreshAllPromise) scheduleAutoRefresh();
  }
}

async function runAction(key, fn) {
  if (state.busy.has(key)) return;
  state.busy.add(key);
  render();
  try {
    await fn();
    await loadAll({ silent: true });
  } catch (err) {
    showToast(formatApiError(err), 'error');
  } finally {
    state.busy.delete(key);
    render();
  }
}

// ---------- 积分/模型刷新：页头刷新全部、添加账号后自动刷新、页面同步（v0.3.1 起后台插件定时刷新，页面只同步状态） ----------

function autoRefreshIntervalMs() {
  const sec = state.meta?.config?.autoRefreshSec;
  return Number.isFinite(sec) && sec > 0 ? sec * 1000 : 0;
}

/** 自动刷新对象：启用的、未标记登录失效的账号（停用/需重新授权的账号不自动出站）。 */
function autoRefreshCandidates() {
  return state.accounts.filter((account) => account.enabled !== false && account.authExpired !== true);
}

/** 进入页面 / 回到页面时判断是否有账号的积分超过自动刷新间隔（或无积分数据）。 */
function accountsNeedAutoRefresh() {
  const intervalMs = autoRefreshIntervalMs();
  if (!intervalMs || state.accounts.length === 0) return false;
  const nowMs = Date.now();
  return autoRefreshCandidates().some((account) => {
    const updatedAt = account.quota?.updatedAt ? Date.parse(account.quota.updatedAt) : NaN;
    return !Number.isFinite(updatedAt) || nowMs - updatedAt >= intervalMs;
  });
}

function clearAutoRefreshTimer() {
  if (autoRefreshTimer) {
    clearTimeout(autoRefreshTimer);
    autoRefreshTimer = null;
  }
}

/** 页面内静默同步：只回读 /meta + /accounts 并局部更新（后台插件按 autoRefresh 定时刷新上游，页面不重复触发）。 */
async function syncStateSilently() {
  try {
    const [meta, accounts] = await Promise.all([api('GET', '/meta'), api('GET', '/accounts')]);
    state.meta = meta;
    state.accounts = accounts.items || [];
  } catch {
    return; // 静默同步失败时保留现有数据
  }
  renderStats();
  if (!state.modal) renderContent();
}

/** 链式调度：页面可见期间按 autoRefresh 间隔同步后台刷新后的最新状态；页面不可见或弹窗打开时跳过本轮。 */
function scheduleAutoRefresh() {
  clearAutoRefreshTimer();
  const intervalMs = autoRefreshIntervalMs();
  if (!intervalMs || document.hidden) return;
  autoRefreshTimer = setTimeout(async () => {
    autoRefreshTimer = null;
    if (!document.hidden && !state.modal && !refreshAllPromise) {
      await syncStateSilently();
    }
    scheduleAutoRefresh();
  }, intervalMs);
}

function renderRefreshButton() {
  els.refresh.disabled = state.loading || state.refreshingAll;
  els.refresh.textContent = state.refreshingAll ? '刷新中' : '刷新';
}

/** 添加账号（导入/OAuth）成功后自动刷新该账号；失败不阻断账号加入，由调用方以告警形式提示。 */
async function autoRefreshAddedAccount(accountId) {
  const busyKey = `acc-refresh:${accountId}`;
  state.busy.add(busyKey);
  try {
    const result = await api('POST', `/accounts/${accountId}/refresh`, {});
    const warnings = result.warnings || [];
    if (warnings.length) {
      return { ok: false, message: `刷新有告警：${warnings.map((item) => item.message).join('；')}` };
    }
    return { ok: true, message: '已自动刷新模型与积分' };
  } catch (err) {
    return { ok: false, message: `积分刷新失败：${formatApiError(err).replace(/\s+/g, ' ')}` };
  } finally {
    state.busy.delete(busyKey);
  }
}

function refreshOneAccount(accountId) {
  return runAction(`acc-refresh:${accountId}`, async () => {
    const result = await api('POST', `/accounts/${accountId}/refresh`, {});
    const warnings = result.warnings || [];
    if (warnings.length) {
      showToast(`已刷新，但有告警：${warnings.map((item) => item.message).join('；')}`, 'error');
    } else {
      showToast(`已刷新：${result.account?.models?.length || 0} 个模型，额度已更新`, 'success');
    }
  });
}

/**
 * 刷新账号：manual = 页头「刷新」全量刷新（含停用账号，失败逐个汇总）；
 * auto = 进入页面/回到前台时若数据已过期则追加一次静默刷新（仅启用且未登录失效账号；后台插件本身也会按间隔刷新）。
 */
function refreshAllAccounts({ reason = 'manual' } = {}) {
  if (refreshAllPromise) return refreshAllPromise;
  const manual = reason === 'manual';
  const candidates = manual ? state.accounts.slice() : autoRefreshCandidates();
  if (candidates.length === 0) {
    if (manual) showToast(state.accounts.length ? '没有可刷新的账号' : '还没有账号可刷新', 'info');
    scheduleAutoRefresh();
    return Promise.resolve();
  }
  state.refreshingAll = true;
  if (manual) render();
  else renderRefreshButton();
  refreshAllPromise = (async () => {
    let cursor = 0;
    let completed = 0;
    const issues = [];
    const worker = async () => {
      while (cursor < candidates.length) {
        const account = candidates[cursor];
        cursor += 1;
        const busyKey = `acc-refresh:${account.id}`;
        if (state.busy.has(busyKey)) continue;
        state.busy.add(busyKey);
        if (manual) renderContent();
        try {
          const result = await api('POST', `/accounts/${account.id}/refresh`, {});
          completed += 1;
          const warnings = result.warnings || [];
          if (warnings.length) {
            issues.push(`${accountDisplayName(account)}：${warnings.map((item) => item.message).join('；')}`);
          }
          if (result.account) {
            const index = state.accounts.findIndex((item) => item.id === account.id);
            if (index >= 0) state.accounts[index] = result.account;
          }
        } catch (err) {
          issues.push(`${accountDisplayName(account)}：${formatApiError(err).replace(/\s+/g, ' ')}`);
        } finally {
          state.busy.delete(busyKey);
          if (manual) renderContent();
        }
      }
    };
    try {
      await Promise.all(
        Array.from({ length: Math.min(REFRESH_ALL_CONCURRENCY, candidates.length) }, () => worker()),
      );
      if (manual) {
        if (completed > 0 && issues.length === 0) {
          showToast(`已刷新 ${completed} 个账号的模型与积分`, 'success');
        } else if (completed > 0) {
          showToast(`已刷新 ${completed} 个账号，${issues.length} 个有告警或失败：${issues.join('；')}`, 'error');
        } else {
          showToast(`刷新失败：${issues.join('；')}`, 'error');
        }
        await loadAll({ silent: true });
      } else {
        await syncStateSilently();
      }
    } finally {
      state.refreshingAll = false;
      refreshAllPromise = null;
      renderRefreshButton();
      scheduleAutoRefresh();
    }
  })();
  return refreshAllPromise;
}

// ---------- 顶部/统计/标签 ----------

function statCard(label, value, hint = '', title = '') {
  return h(
    'div',
    { class: 'stat', title: title || undefined },
    h('div', { class: 'stat-label', text: label }),
    h('div', { class: 'stat-value', text: value }),
    hint ? h('div', { class: 'stat-hint', text: hint }) : null,
  );
}

function renderStats() {
  const meta = state.meta;
  if (!meta) {
    els.stats.replaceChildren(...[0, 1, 2, 3, 4].map(() => h('div', { class: 'stat' }, h('div', { class: 'skeleton-row' }))));
    return;
  }
  const poolExpiry = poolExpirySummary(state.accounts);
  els.stats.replaceChildren(
    statCard('账号', `${meta.accounts.active} / ${meta.accounts.total}`),
    statCard(
      '剩余积分',
      meta.accounts.quotaKnown > 0 ? formatNumber(meta.accounts.quotaRemainSum) : '—',
    ),
    statCard('最近到期积分', poolExpiry.value, poolExpiry.hint, poolExpiry.title),
    statCard('对外 API Key', String(meta.keys.total)),
    statCard('会话绑定', String(meta.bindings.total)),
  );
}

function renderTabs() {
  for (const tab of els.tabs) {
    tab.setAttribute('aria-selected', String(tab.dataset.tab === state.tab));
  }
}

// ---------- 工具栏 ----------

function segmented(options, active, onPick) {
  return h(
    'div',
    { class: 'segmented', role: 'group' },
    options.map(([value, label]) =>
      h(
        'button',
        {
          type: 'button',
          'aria-pressed': String(active === value),
          onclick: () => onPick(value),
        },
        label,
      ),
    ),
  );
}

function renderToolbar() {
  if (state.tab === 'accounts') {
    const statusSelect = h(
      'select',
      {
        class: 'select',
        'aria-label': '按状态筛选',
        onchange: (event) => {
          state.filters.status = event.target.value;
          renderContent();
        },
      },
      h('option', { value: 'all' }, '全部状态'),
      h('option', { value: 'active' }, '可用'),
      h('option', { value: 'cooling' }, '冷却中'),
      h('option', { value: 'disabled' }, '已停用'),
      h('option', { value: 'quota_exhausted' }, '额度耗尽'),
      h('option', { value: 'auth_expired' }, '需重新授权'),
    );
    statusSelect.value = state.filters.status;
    els.toolbar.replaceChildren(
      segmented(
        [
          ['', '全部区服'],
          ['cn', '国内版'],
          ['global', '国际版'],
        ],
        state.filters.realm,
        (value) => {
          state.filters.realm = value;
          render();
        },
      ),
      statusSelect,
      h('input', {
        class: 'input search',
        type: 'search',
        placeholder: '搜索名称 / UID / 域名',
        'aria-label': '搜索账号',
        value: state.filters.q || '',
        oninput: (event) => {
          state.filters.q = event.target.value;
          renderContent();
        },
      }),
      checkinToolbarNodes(),
    );
    state.checkinToolbarNodes = els.toolbar.lastElementChild?._checkinNodes || null;
    return;
  }
  if (state.tab === 'keys') {
    els.toolbar.replaceChildren(
      h('span', { class: 'spacer' }),
      h('button', { class: 'btn sm primary', type: 'button', onclick: () => openCreateKeyModal() }, '+ 生成 Key'),
    );
    return;
  }
  els.toolbar.replaceChildren();
}

function emptyState(title, hint, actionLabel, onAction) {
  return h(
    'div',
    { class: 'empty' },
    h('div', { class: 'cell-main', text: title }),
    hint ? h('div', { class: 'muted', text: hint }) : null,
    actionLabel ? h('button', { class: 'btn primary', type: 'button', onclick: onAction }, actionLabel) : null,
  );
}

function tableNode(columns, rows, options = {}) {
  const normalized = columns.map((col) => (typeof col === 'string' ? { label: col } : col));
  const hasWidth = normalized.some((col) => col.width);
  return h(
    'div',
    { class: 'table-wrap', tabindex: '0', role: 'region', 'aria-label': '数据表格，可横向滚动' },
    h(
      'table',
      { style: options.minWidth ? `min-width:${options.minWidth}px` : undefined },
      hasWidth
        ? h(
            'colgroup',
            {},
            // 列宽：数字按 px；字符串（如 CSS 变量）原样使用（v0.2.4 首列宽度随断点变化）
            normalized.map((col) => h('col', col.width ? { style: `width:${typeof col.width === 'number' ? `${col.width}px` : col.width}` } : {})),
          )
        : null,
      h('thead', {}, h('tr', {}, normalized.map((col) => h('th', { scope: 'col' }, col.label)))),
      h('tbody', {}, rows),
    ),
  );
}

const STATUS_META = {
  active: ['可用', 'ok'],
  cooling: ['冷却中', 'warn'],
  disabled: ['已停用', ''],
  quota_exhausted: ['额度耗尽', 'danger'],
  auth_expired: ['需重新授权', 'danger'],
};

function accountStatusBadge(account) {
  const [label, tone] = STATUS_META[account.status] || [account.status, ''];
  const suffix =
    account.status === 'cooling' && account.cooldown?.remainingSeconds
      ? ` ${formatDuration(account.cooldown.remainingSeconds)}`
      : '';
  return badge(`${label}${suffix}`, tone);
}

// ---------- 每日签到（02-ui §3；chip 只用 12 态文案，其余语义落在明细行） ----------

/** 12 态映射：chip 文案 / tone / 右侧值类别。键集与账号视图 checkin.status 一一对应。 */
const CHECKIN_STATUS_META = {
  none: { label: '未签到', tone: '', value: null },
  scheduled: { label: '已排期', tone: 'info', value: 'time' },
  running: { label: '签到中', tone: 'info', value: null, spinning: true },
  success: { label: '已签到', tone: 'ok', value: 'credits' },
  success_delayed: { label: '已签到 · 待入账', tone: 'ok', value: 'credits' },
  failed: { label: '失败', tone: 'danger', value: null },
  unconfirmed: { label: '结果未确认', tone: 'warn', value: null },
  not_eligible: { label: '无领取资格', tone: 'warn', value: null },
  activity_ended: { label: '活动已结束', tone: '', value: null },
  activity_inactive: { label: '活动未开放', tone: '', value: null },
  enterprise_unsupported: { label: '企业账号不支持', tone: '', value: null },
  auth_expired: { label: '需重新授权', tone: 'danger', value: null },
};

/** 终态不可用手动签到（02-ui §3.2 第三行）。 */
const CHECKIN_TERMINAL_STATUSES = new Set([
  'success',
  'success_delayed',
  'not_eligible',
  'activity_ended',
  'activity_inactive',
  'enterprise_unsupported',
  'auth_expired',
]);

const CHECKIN_SKIP_REASON_TEXT = {
  enterprise: '企业账号不参与签到',
  auth_expired: '登录已失效，签到已停止',
  disabled: '账号已停用，不自动签到',
  settings_error: '状态读取异常，自动签到已暂停',
  auto_disabled: '自动签到已关闭',
};

/** 是否还有自动重试，一律以 nextAutoAt 是否存在判断（02-ui §3.1）。 */
function checkinRetrySuffix(checkin) {
  return checkin.nextAutoAt ? '稍后自动重试' : '今日不再自动重试';
}

/** 「失败」明细行文案（按账号视图 detail 分支；业务码只在整数时渲染）。 */
function checkinFailureDetail(checkin) {
  const detail = checkin.detail;
  if (detail === 'rate_limited') return `被限流 · ${checkinRetrySuffix(checkin)}`;
  if (detail === 'biz_failed') {
    if (!Number.isInteger(checkin.bizCode)) return '业务码未知';
    // 11140（账号受限）额外醒目提示（AC-02 第 12 行）；其余业务码只显示数字，不回显上游文案
    return checkin.bizCode === 11140 ? `业务码 ${checkin.bizCode} · 账号受限` : `业务码 ${checkin.bizCode}`;
  }
  if (detail === 'restricted') return '受限（HTTP 403）';
  if (detail === 'host_denied') return '宿主策略拒绝签到请求';
  if (detail === 'credential') return '凭据不可用，请重新导入或授权';
  if (detail === 'auth_expired') return '需重新授权';
  if (detail === 'already') return '今日已签到';
  return checkinRetrySuffix(checkin);
}

/** 记录文件损坏时的统一提示（服务端 viewFor / metaView 的 recordsError；fail-closed 期间自动与手动签到均不发请求）。 */
const CHECKIN_RECORDS_ERROR_TEXT = '签到记录文件异常，自动与手动签到已暂停；请按插件文档恢复该文件';

/** 12 态明细行文案：最近时间 + 原因，用「 · 」连接。 */
function checkinDetailText(checkin) {
  const status = checkin.status;
  if (checkin.recordsError === true && (status === 'none' || status === 'scheduled')) return '签到记录文件异常，签到已暂停';
  if (status === 'enterprise_unsupported') return '企业账号不参与签到';
  if (status === 'auth_expired') return '登录已失效，签到已停止';
  const time = checkinTimeText(checkin.lastAt) || checkinTimeText(checkin.prevAt);
  const prefix = time ? `${time} · ` : '';
  switch (status) {
    case 'success':
    case 'scheduled':
    case 'running':
      return time;
    case 'none':
      return checkin.skipReason ? `${prefix}${CHECKIN_SKIP_REASON_TEXT[checkin.skipReason] || ''}`.trim() : time;
    case 'success_delayed':
      return `${time ? `${time} · ` : ''}待入账`;
    case 'failed':
      return `${prefix}${checkinFailureDetail(checkin)}`;
    case 'unconfirmed':
      return `${prefix}今日不再自动重试`;
    case 'not_eligible':
      return `${prefix}今日不再重试`;
    case 'activity_ended':
    case 'activity_inactive':
      return `${prefix}今日不再请求`;
    default:
      return time;
  }
}

/** 失败明细样式：业务码 / 受限 / 凭据 / 需重新授权用 error 色，瞬时限流保持普通。 */
function checkinDetailClass(checkin) {
  if (checkin.recordsError === true && checkin.status !== 'failed') return 'cell-sub warn';
  if (checkin.status === 'auth_expired') return 'cell-sub error';
  if (checkin.status === 'failed') {
    if (checkin.detail === 'auth_expired') return 'cell-sub error';
    if (['biz_failed', 'restricted', 'host_denied', 'credential'].includes(checkin.detail)) return 'cell-sub error';
    return 'cell-sub';
  }
  return 'cell-sub';
}

/** chip 右侧值：到账积分（+100，不带单位）或预计时间（HH:mm）；金额拿不到不显示。 */
function checkinValueNode(checkin) {
  const meta = CHECKIN_STATUS_META[checkin.status];
  if (!meta?.value) return null;
  if (meta.value === 'credits' && Number.isFinite(Number(checkin.credits))) {
    return h('strong', { class: 'checkin-value' }, `+${formatNumber(Number(checkin.credits))}`);
  }
  if (meta.value === 'time' && checkin.scheduledAt) {
    const clock = beijingClockText(checkin.scheduledAt);
    if (clock) return h('strong', { class: 'checkin-value', title: '预计签到时间（北京时间）' }, clock);
  }
  return null;
}

/** 11140 受限醒目提示（AC-02 第 12 行）：加粗 + title。 */
function checkinDetailTitle(checkin) {
  if (checkin.status === 'failed' && checkin.detail === 'biz_failed' && checkin.bizCode === 11140) {
    return '账号可能被上游限制，建议关闭自动签到并观察';
  }
  return null;
}

/** 全部签到是否进行中（以接口 meta.checkin.runInProgress 为准）。 */
function checkinRunInProgress() {
  return Boolean(state.meta?.checkin?.runInProgress) || state.checkinRun.phase === 'running';
}

/**
 * 「立即签到」按钮态（02-ui §3.2）：可用 / 进行中 / 终态不可用 / 批量进行中。
 * 特殊态：status==='failed' && detail==='auth_expired' 按失败显示、按钮可用（可手动再试）。
 */
function checkinButtonSpec(account) {
  const checkin = account.checkin;
  const status = checkin?.status || 'none';
  const runBusy = checkinRunInProgress();
  const busySelf = state.busy.has(`acc-checkin:${account.id}`) || status === 'running';
  const spec = { disabled: false, label: '立即签到', title: null, ariaBusy: busySelf };
  if (runBusy) {
    return { ...spec, disabled: true, title: busySelf ? spec.title : '全部签到进行中', label: busySelf ? '签到中…' : spec.label };
  }
  if (busySelf) return { ...spec, disabled: true, label: '签到中…' };
  if (status === 'failed') return { ...spec, title: '再试一次' };
  if (CHECKIN_TERMINAL_STATUSES.has(status)) {
    const detail = checkinDetailText(checkin);
    return { ...spec, disabled: true, title: detail || spec.title };
  }
  return spec;
}

/** 静态骨架：账号视图缺 checkin 字段时占位 80×20（02-ui §3.3 加载态）。 */
function checkinSkeletonNode() {
  return h('div', {
    class: 'skeleton-row checkin-skeleton',
    role: 'status',
    'aria-label': '签到信息加载中',
  });
}

/**
 * 账号行签到块（02-ui §2.2）：chip + 值 + 明细 +（仅需重新授权）行内「重置状态」。
 * 带 data-account-id 供轮询局部替换与焦点归还使用。
 */
function checkinSlotNode(account) {
  const checkin = account.checkin;
  const spec = checkinButtonSpec(account);
  const button = h(
    'button',
    {
      class: 'btn sm checkin-btn',
      type: 'button',
      'aria-label': `立即签到 ${accountDisplayName(account)}`,
      title: spec.title || undefined,
      disabled: spec.disabled,
      onclick: () => runManualCheckin(account, button),
    },
    spec.label,
  );
  const slot = h('div', {
    class: 'checkin',
    role: 'group',
    'aria-label': '今日签到',
    'data-account-id': account.id,
    'aria-busy': spec.ariaBusy ? 'true' : undefined,
  });
  if (!checkin) {
    slot.append(checkinSkeletonNode());
    return { slot, button };
  }
  // 本账号手动签到进行中：行内立即呈现「签到中」（02-ui §4.1 第 1 步，不等服务端返回）
  const busySelf = state.busy.has(`acc-checkin:${account.id}`);
  const view = busySelf ? { ...checkin, status: 'running' } : checkin;
  const meta = CHECKIN_STATUS_META[view.status] || { label: view.status, tone: '' };
  const chip = meta.spinning
    ? badge(meta.label, `${meta.tone} checkin-chip-running`.trim())
    : badge(meta.label, meta.tone);
  if (meta.spinning) {
    chip.prepend(h('span', { class: 'spinner', 'aria-hidden': 'true' }));
  }
  const line = h('div', { class: 'row-inline checkin-line' }, chip, checkinValueNode(view));
  const detailText = checkinDetailText(view);
  const detailClass = checkinDetailClass(view);
  const detailTitle = checkinDetailTitle(view);
  const detailNode = detailText
    ? h(
        'div',
        {
          class: `${detailClass}${detailTitle ? ' checkin-risk' : ''}`,
          title: detailTitle || undefined,
        },
        detailText,
      )
    : null;
  slot.append(line);
  if (detailNode) slot.append(detailNode);
  // 「需重新授权」行内引导：走既有 reset-state；failed+auth_expired（已重置未落新记录）也可重置
  if (view.status === 'auth_expired' || (view.status === 'failed' && view.detail === 'auth_expired')) {
    const busyReset = state.busy.has(`acc-reset:${account.id}`);
    slot.append(
      h(
        'button',
        {
          class: 'btn sm ghost',
          type: 'button',
          disabled: busyReset,
          onclick: () =>
            runAction(`acc-reset:${account.id}`, async () => {
              await api('POST', `/accounts/${account.id}/reset-state`, {});
              showToast('账号状态已重置，自动签到自下一个窗口恢复', 'success');
            }),
        },
        busyReset ? '重置中' : '重置状态',
      ),
    );
  }
  return { slot, button };
}

// ---------- 每日签到：交互（02-ui §4；只经 /plugin-api，令牌只存内存） ----------

const CHECKIN_POLL_BASE_MS = 3000; // 轮询间隔（T-10.6：下限 ≥2 秒）
const CHECKIN_POLL_BACKOFFS_MS = [3000, 6000, 12000]; // 连续失败退避；连续 CHECKIN_POLL_MAX_FAILURES 次停止
const CHECKIN_POLL_MAX_FAILURES = 5;
const CHECKIN_MANUAL_TIMEOUT_MS = 35000; // 单账号同步接口的前端兜底（服务端最坏约 24 秒）
const CHECKIN_RULES_OPEN =
  '自动签到已开启：每天北京时间 08:00–10:00 内，每个启用的个人账号在一个随机时刻签到一次，账号间串行、间隔 2–5 秒；每账号每天最多 2 次，不跨日补签。企业账号与登录失效账号不参与；活动未开放或已结束时当天不再请求。';
const CHECKIN_RULES_CLOSED =
  '自动签到已关闭：不再发起自动签到请求，尚未触发的今日排期已取消，进行中的会完成并记录。手动「立即签到」「全部签到」不受影响。重新开启后，仍在当日窗口内则补跑一次，否则从下一个窗口开始。';

/** 可参与签到的账号：启用、非企业、未登录失效（02-ui §2.3 的 N）。 */
function checkinCandidates() {
  return state.accounts.filter(
    (account) =>
      account.enabled !== false &&
      account.authExpired !== true &&
      account.checkin?.skipReason !== 'enterprise' &&
      account.checkin?.status !== 'enterprise_unsupported',
  );
}

/** n / N：今日已签到（含待入账）的账号数 / 可参与签到的账号数。 */
function checkinProgress() {
  const pool = checkinCandidates();
  const done = pool.filter((account) => ['success', 'success_delayed'].includes(account.checkin?.status)).length;
  return { pool: pool.length, done };
}

function checkinAutoOn() {
  const checkin = state.meta?.checkin;
  return Boolean(checkin) && checkin.settingsError !== true && checkin.autoEnabled === true;
}

/** 工具栏入口计算（02-ui §4.2）。 */
function checkinToolbarSpec() {
  if (checkinRunInProgress()) return { text: '全部签到进行中', disabled: true, label: '全部签到中', busy: true };
  if (checkinCandidates().length === 0) return { text: '暂无可签到账号', disabled: true, label: '全部签到' };
  const { pool, done } = checkinProgress(); // pool 已是数量（checkinProgress 返回 { pool: 数量, done: 数量 }）
  if (done >= pool) return { text: '今日可签账号均已签到', disabled: true, label: '全部签到' };
  return { text: `今日已签 ${done} / ${pool}`, disabled: false, label: '全部签到' };
}

/** 工具栏右端：「今日已签 n / N」+「全部签到」；节点引用挂在容器上供局部更新。 */
function checkinToolbarNodes() {
  const spec = checkinToolbarSpec();
  const summary = h('span', { class: 'muted small checkin-summary', text: spec.text });
  const button = h(
    'button',
    { class: 'btn sm checkin-all', type: 'button', disabled: spec.disabled, onclick: () => openCheckinAll() },
    spec.label,
  );
  if (spec.busy) button.setAttribute('aria-busy', 'true');
  const wrap = h('div', { class: 'checkin-toolbar' }, summary, button);
  wrap._checkinNodes = { summary, button };
  return wrap;
}

function updateCheckinToolbarNodes() {
  const nodes = state.checkinToolbarNodes;
  if (!nodes) return;
  const spec = checkinToolbarSpec();
  nodes.summary.textContent = spec.text;
  nodes.button.disabled = spec.disabled;
  nodes.button.textContent = spec.label;
  if (spec.busy) nodes.button.setAttribute('aria-busy', 'true');
  else nodes.button.removeAttribute('aria-busy');
}

/** 账号显示名（v0.3.3）：有备注时显示「名称（备注）」，无备注只显示名称（均去首尾空白）。 */
function accountDisplayName(account) {
  const label = String(account?.label || '').trim() || 'WorkBuddy 账号';
  const note = String(account?.note || '').trim();
  return note ? `${label}（${note}）` : label;
}

/** 账号表首列内容：账号名（含备注）+ 「立即签到」/ 昵称 · uid / 区服 · 域名 / 签到块（02-ui §2.2）。 */
function realmLabel(account) {
  if (account.realm === 'global') return '国际版';
  if (account.realm === 'cn') return '国内版';
  return '';
}

function accountCellChildren(account) {
  const { slot, button } = checkinSlotNode(account);
  const realmText = realmLabel(account);
  const displayName = accountDisplayName(account);
  return [
    h('div', { class: 'account-head' }, h('span', { class: 'cell-main', title: displayName, text: displayName }), button),
    h('div', { class: 'cell-sub' }, account.nickname ? `${account.nickname} · ` : '', account.uidMasked || 'uid —'),
    h('div', {
      class: 'cell-sub ellipsis',
      title: account.domain || '',
      text: [realmText, account.accountType || '', account.domain || '域 —'].filter(Boolean).join(' · '),
    }),
    slot,
  ];
}

/** 局部更新：只替换该行首列内容（不重建工具栏与表格其它列，搜索框不丢焦点）。 */
function updateCheckinRow(accountId) {
  const row = els.content.querySelector(`tr[data-account-id="${accountId}"]`);
  const account = state.accounts.find((item) => item.id === accountId);
  if (!row || !account) return;
  const hadFocus = row.contains(document.activeElement);
  row.querySelector('td').replaceChildren(...accountCellChildren(account));
  if (hadFocus) restoreCheckinFocus(row);
}

/** 焦点归还（02-ui §4.1 第 5 步）：优先同账号「立即签到」，已禁用则该行「刷新」。 */
function restoreCheckinFocus(row) {
  if (!row) return;
  const target = row.querySelector('.checkin-btn:not([disabled])') || row.querySelector('.actions .btn:not([disabled])');
  if (target && typeof target.focus === 'function') {
    try {
      target.focus();
    } catch {
      /* ignore */
    }
  }
}

/** 单账号结果 toast（02-ui §5.5）：文案来自类别枚举，不回显上游文本。 */
function checkinToast(view) {
  if (!view) return ['已更新', 'info'];
  if (view.status === 'success_delayed') return ['已签到，积分待入账', 'success'];
  if (view.status === 'success') {
    if (view.detail === 'already') return ['今日已签到', 'success'];
    return [view.credits !== null && view.credits !== undefined ? `已签到，+${formatNumber(view.credits)} 积分` : '已签到', 'success'];
  }
  if (view.status === 'unconfirmed') return ['签到结果未确认，今日不再自动重试', 'warn'];
  if (view.status === 'auth_expired') return ['登录已失效，请重置状态或重新授权', 'error'];
  if (view.status === 'failed') {
    const reasons = {
      rate_limited: '被限流',
      biz_failed: Number.isInteger(view.bizCode) ? `业务码 ${view.bizCode}` : '业务码未知',
      transient: '稍后自动重试',
      restricted: '受限（HTTP 403）',
      host_denied: '宿主策略拒绝',
      credential: '凭据不可用',
      auth_expired: '需重新授权',
    };
    return [`签到失败：${reasons[view.detail] || '请稍后重试'}`, 'error'];
  }
  return [CHECKIN_STATUS_META[view.status]?.label || '已更新', 'info'];
}

/** 「立即签到」（02-ui §4.1）：行内立即进入进行态 → 同步接口 → 局部更新 → toast → 静默全量刷新。 */
async function runManualCheckin(account) {
  const key = `acc-checkin:${account.id}`;
  if (state.busy.has(key) || checkinRunInProgress()) return;
  state.busy.add(key);
  updateCheckinRow(account.id);
  try {
    const result = await api('POST', `/accounts/${account.id}/checkin`, {}, 0, CHECKIN_MANUAL_TIMEOUT_MS);
    if (result?.checkin) account.checkin = result.checkin;
    updateCheckinRow(account.id);
    const [text, tone] = checkinToast(result?.checkin);
    showToast(text, tone);
  } catch (err) {
    if (err?.timeout) showToast('请求超时，正在确认结果', 'warn');
    else if (err?.code === 'checkin_in_progress') showToast('该账号正在签到，请稍候', 'error');
    else showToast(formatApiError(err), 'error');
  } finally {
    state.busy.delete(key);
    // 静默全量刷新：更新账号状态与余额（AC-05）；超时分支此时行可能显示「结果未确认」
    await loadAll({ silent: true });
    restoreCheckinFocus(els.content.querySelector(`tr[data-account-id="${account.id}"]`));
  }
}

/** 「全部签到」：二次确认只拼数字 N / k（02-ui §5.3），受理即返回后转入轮询。 */
function openCheckinAll() {
  const spec = checkinToolbarSpec();
  if (spec.disabled) return;
  const { pool, done } = checkinProgress();
  const message =
    `将对 ${pool} 个账号依次签到：逐个串行执行，相邻间隔 2–5 秒。` +
    (done > 0 ? `今日已签到的 ${done} 个账号会跳过，不向上游发请求。` : '') +
    '按账号池全部账号执行，不受当前筛选影响。企业账号、登录失效与已停用的账号不参与。';
  openConfirm({
    title: '全部签到',
    message,
    confirmLabel: '开始签到',
    onConfirm: async () => {
      try {
        return { result: await api('POST', '/checkin/run', {}) };
      } catch (err) {
        if (err?.code === 'checkin_run_in_progress') return { alreadyRunning: true };
        throw err;
      }
    },
    afterClose: async (payload) => {
      if (payload?.alreadyRunning) showToast('已有全部签到在进行中', 'warn');
      else showToast(`已开始全部签到：共 ${payload.result.total} 个，跳过 ${payload.result.skipped} 个`, 'info');
      startCheckinPolling();
    },
  });
}

function stopCheckinPolling() {
  if (state.checkinRun.timer) {
    clearTimeout(state.checkinRun.timer);
    state.checkinRun.timer = null;
  }
}

function startCheckinPolling() {
  stopCheckinPolling();
  if (state.tab !== 'accounts') return; // 离开账号池标签不轮询；回到标签按已知状态恢复
  state.checkinRun.phase = 'running';
  state.checkinRun.failures = 0;
  renderContent();
  scheduleCheckinPoll(CHECKIN_POLL_BASE_MS);
}

function scheduleCheckinPoll(delayMs) {
  if (state.checkinRun.timer || state.tab !== 'accounts') return;
  if (document.visibilityState === 'hidden') return; // 页面不可见时暂停，可见后恢复
  state.checkinRun.timer = setTimeout(() => {
    state.checkinRun.timer = null;
    void pollCheckinRun();
  }, delayMs);
}

async function pollCheckinRun() {
  if (state.checkinPollInFlight || state.tab !== 'accounts') return;
  state.checkinPollInFlight = true;
  try {
    // 只拉运行状态与账号列表，不拉 keys / bindings
    const [meta, accounts] = await Promise.all([api('GET', '/meta'), api('GET', '/accounts')]);
    state.meta = { ...state.meta, checkin: meta.checkin };
    state.accounts = Array.isArray(accounts.items) ? accounts.items : [];
    state.checkinRun.failures = 0;
    refreshCheckinDom();
    if (meta.checkin?.runInProgress) scheduleCheckinPoll(CHECKIN_POLL_BASE_MS);
    else await finishCheckinRun(meta.checkin?.run || null);
  } catch {
    state.checkinRun.failures += 1;
    if (state.checkinRun.failures >= CHECKIN_POLL_MAX_FAILURES) {
      state.checkinRun.phase = 'poll-error';
      updateCheckinBanner();
      return;
    }
    const index = Math.min(state.checkinRun.failures - 1, CHECKIN_POLL_BACKOFFS_MS.length - 1);
    scheduleCheckinPoll(CHECKIN_POLL_BACKOFFS_MS[index]);
  } finally {
    state.checkinPollInFlight = false;
  }
}

/** 轮询期间的局部刷新：各行首列 + 横幅 + 工具栏按钮态；不重建工具栏与表格其它列。 */
function refreshCheckinDom() {
  for (const row of els.content.querySelectorAll('tr[data-account-id]')) updateCheckinRow(row.dataset.accountId);
  updateCheckinBanner();
  updateCheckinToolbarNodes();
}

async function finishCheckinRun(run) {
  stopCheckinPolling();
  state.checkinRun.phase = 'idle';
  state.checkinRunSummary = run;
  await loadAll({ silent: true });
  if (!run) return;
  const failed = Number(run.failed) || 0;
  showToast(
    `全部签到完成：成功 ${run.success || 0} · 已签 ${run.already || 0} · 跳过 ${run.skipped || 0} · 失败 ${failed}`,
    failed > 0 ? 'warn' : 'success',
  );
}

/** 运行横幅模型（02-ui §5.4）：运行中 / 完成（失败 > 0 用默认 warn 底色）/ 轮询失败。 */
function checkinBannerModel() {
  const run = state.checkinRun;
  if (run.phase === 'running') return { tone: '', title: '全部签到进行中', desc: '账号状态会逐个更新；刷新页面后仍可看到进度' };
  if (run.phase === 'poll-error') return { tone: '', title: '进度获取失败', desc: '', retry: true };
  const summary = state.checkinRunSummary;
  if (summary && summary.running !== true) {
    const failed = Number(summary.failed) || 0;
    return {
      tone: failed > 0 ? '' : 'ok',
      title: '全部签到完成',
      desc: `成功 ${summary.success || 0} · 已签 ${summary.already || 0} · 跳过 ${summary.skipped || 0} · 失败 ${failed}`,
      closable: true,
    };
  }
  return null;
}

function checkinBannerNode() {
  const model = checkinBannerModel();
  if (!model) return null;
  const action = model.closable
    ? h(
        'button',
        {
          class: 'btn sm ghost',
          type: 'button',
          'aria-label': '关闭提示',
          onclick: () => {
            state.checkinRunSummary = null;
            renderContent();
          },
        },
        '关闭',
      )
    : model.retry
      ? h('button', { class: 'btn sm', type: 'button', onclick: () => loadAll() }, '刷新')
      : null;
  return h(
    'div',
    { class: `banner run-banner${model.tone ? ` ${model.tone}` : ''}`, role: 'status', 'aria-live': 'polite' },
    h('div', { class: 'banner-head' }, h('span', { class: 'banner-title', text: model.title }), model.desc ? h('span', { class: 'banner-desc', text: model.desc }) : null),
    action,
  );
}

/** 账号池内容区说明行：签到日口径；开关关闭时追加 warn 文案与「去开启」（02-ui §2.3 / §4.3 第 5 步）。 */
function checkinNoteNode() {
  const checkin = state.meta?.checkin;
  const parts = [h('span', { text: '签到日按北京时间自然日计算' })];
  if (checkin && (checkin.settingsError === true || checkin.autoEnabled !== true)) {
    parts.push(h('span', { class: 'warn', text: checkin.settingsError ? '状态读取异常，自动签到已暂停' : '自动签到已关闭' }));
    if (checkin.settingsError !== true) {
      parts.push(h('button', { class: 'btn sm ghost', type: 'button', onclick: () => gotoAutoCheckinSwitch() }, '去开启'));
    }
  }
  if (checkin?.recordsError === true) {
    parts.push(h('span', { class: 'warn', role: 'alert', text: CHECKIN_RECORDS_ERROR_TEXT }));
  }
  return h('div', { class: 'toolbar-note muted small' }, ...parts);
}

/** 横幅与说明行的容器（局部更新时只替换其子节点）。 */
function checkinTopNode() {
  const banner = checkinBannerNode();
  return h('div', { class: 'checkin-top' }, banner, checkinNoteNode());
}

function updateCheckinBanner() {
  const top = els.content.querySelector('.checkin-top');
  if (!top) {
    renderContent();
    return;
  }
  const banner = checkinBannerNode();
  top.replaceChildren(banner, checkinNoteNode());
}

/** 自动签到开关（02-ui §2.4 / §4.3）：走 PUT /checkin/settings；失败回滚显示；无任何自动重新开启的路径。 */
function autoCheckinSwitchNode() {
  const checkin = state.meta?.checkin;
  const known = Boolean(checkin) && checkin.settingsError !== true;
  const enabled = known && checkin.autoEnabled === true;
  const busy = state.busy.has('checkin-settings');
  const loading = !checkin;
  const help = loading
    ? '加载中'
    : checkin.settingsError === true
      ? '状态读取异常，自动签到已暂停'
      : enabled
        ? '关闭后立即停止，无需重启'
        : '已关闭，不再发起自动签到';
  const statusWord = loading ? '加载中' : checkin.settingsError === true ? '读取异常' : enabled ? '开启' : '已关闭';
  const control = h(
    'button',
    {
      id: 'auto-checkin-switch',
      class: 'switch',
      type: 'button',
      role: 'switch',
      'aria-checked': String(enabled),
      'aria-label': '自动签到',
      'aria-busy': busy ? 'true' : undefined,
      disabled: !known || busy,
      title: help,
      onclick: () => toggleAutoCheckin(!enabled),
    },
    h('span', { class: 'switch-track', 'aria-hidden': 'true' }, h('span', { class: 'switch-thumb' })),
  );
  const node = h(
    'div',
    { class: 'kv checkin-kv' },
    h('div', { class: 'kv-key', text: '自动签到' }),
    h('div', { class: 'kv-val checkin-switch-row' }, control, h('span', { class: enabled ? '' : 'warn-text', text: statusWord })),
    h('span', { class: 'help', text: help }),
  );
  if (state.checkinSettingsAlert) node.append(h('div', { class: 'cell-sub error', role: 'alert', text: state.checkinSettingsAlert }));
  if (checkin?.recordsError === true) node.append(h('div', { class: 'cell-sub warn', text: CHECKIN_RECORDS_ERROR_TEXT }));
  return node;
}

async function toggleAutoCheckin(next) {
  if (state.busy.has('checkin-settings')) return;
  state.busy.add('checkin-settings');
  renderContent();
  try {
    await api('PUT', '/checkin/settings', { autoCheckinEnabled: next });
    state.checkinSettingsAlert = null;
    state.meta = { ...state.meta, checkin: { ...state.meta.checkin, autoEnabled: next, settingsError: false } };
    showToast(next ? '自动签到已开启，即时生效' : '自动签到已关闭，即时生效', next ? 'success' : 'info');
    await loadAll({ silent: true }); // 各行的跳过原因会变
  } catch (err) {
    // 切换失败：状态不变，开关下一行 role="alert"
    state.checkinSettingsAlert = formatApiError(err);
    showToast(formatApiError(err), 'error');
  } finally {
    state.busy.delete('checkin-settings');
    render();
  }
}

/** 「去开启」：切到「调度与会话」并把焦点放到开关上。 */
function gotoAutoCheckinSwitch() {
  state.tab = 'pool';
  render();
  const target = document.getElementById('auto-checkin-switch');
  if (!target) return;
  const focusTarget = target.disabled ? target.closest('.kv') || target : target;
  if (focusTarget !== target) focusTarget.setAttribute('tabindex', '-1');
  try {
    focusTarget.focus();
  } catch {
    /* ignore */
  }
}

/** 按到期日（北京时间）汇总剩余积分（同到期日合并）；detailLines 为各积分包明细（用于悬停提示）。 */
function quotaExpiryGroups(quota) {
  const packages = Array.isArray(quota?.packages) ? quota.packages : [];
  const groups = new Map();
  const detailLines = [];
  for (const item of packages) {
    if (!item || typeof item.remain !== 'number' || !Number.isFinite(item.remain) || item.remain <= 0) continue;
    const day = item.expiresAt ? beijingDayKey(item.expiresAt) : '';
    const expireText = item.expiresAt ? beijingDateTimeText(item.expiresAt) : '';
    const line = `${item.name || '积分包'}：剩 ${formatNumber(item.remain)}${typeof item.total === 'number' ? ` / ${formatNumber(item.total)}` : ''}${expireText ? `，到期 ${expireText}` : ''}`;
    detailLines.push(line);
    if (day) groups.set(day, (groups.get(day) || 0) + item.remain);
  }
  return {
    groups: [...groups.entries()].sort((a, b) => a[0].localeCompare(b[0])),
    detailLines,
  };
}

/** 账号行到期摘要（v0.3.4）：只显示最近到期日与该日到期积分；悬停 title 展示全部积分包明细。 */
function quotaExpirySummary(quota) {
  const { groups, detailLines } = quotaExpiryGroups(quota);
  const title = detailLines.join('\n');
  if (groups.length > 0) {
    const [day, remain] = groups[0];
    return { text: `最近到期 ${day} · ${formatNumber(remain)} 积分`, title };
  }
  if (quota?.expiresAt) {
    const day = beijingDayKey(quota.expiresAt);
    if (day) return { text: `最近到期 ${day}`, title };
  }
  return { text: '', title };
}

/** 顶部「最近到期积分」卡片（v0.3.4）：全池最早到期日的剩余积分合计；悬停显示各到期日汇总与账号明细。 */
function poolExpirySummary(accounts) {
  const dayTotals = new Map();
  const detailLines = [];
  for (const account of accounts || []) {
    const { groups, detailLines: lines } = quotaExpiryGroups(account.quota);
    for (const [day, remain] of groups) dayTotals.set(day, (dayTotals.get(day) || 0) + remain);
    if (lines.length) {
      const name = accountDisplayName(account);
      for (const line of lines) detailLines.push(`${name}：${line}`);
    }
  }
  const sorted = [...dayTotals.entries()].sort((a, b) => a[0].localeCompare(b[0]));
  if (sorted.length === 0) {
    return { value: '—', hint: '', title: '' };
  }
  const [day, remain] = sorted[0];
  const summaryLines = sorted.map(([d, sum]) => `${d}：${formatNumber(sum)} 积分`);
  return {
    value: formatNumber(remain),
    hint: `${day} 到期`,
    title: [...summaryLines, '', ...detailLines].join('\n').trim(),
  };
}

function renderAccountRows() {
  const keyword = (state.filters.q || '').trim().toLowerCase();
  const rowsData = state.accounts.filter((account) => {
    if (state.filters.realm && account.realm !== state.filters.realm) return false;
    if (state.filters.status !== 'all' && account.status !== state.filters.status) return false;
    if (!keyword) return true;
    return [account.label, account.nickname, account.note, account.domain, account.uidMasked]
      .join(' ')
      .toLowerCase()
      .includes(keyword);
  });

  if (state.accounts.length === 0) {
    return emptyState('还没有 WorkBuddy 账号', '', '+ 添加账号', () => openAddAccountModal());
  }
  if (rowsData.length === 0) return emptyState('没有符合条件的账号');

  const rows = rowsData.map((account) => {
    const busyRefresh = state.busy.has(`acc-refresh:${account.id}`);
    const busyReset = state.busy.has(`acc-reset:${account.id}`);
    const models = Array.isArray(account.models) ? account.models : [];
    const modelChips = models.slice(0, 2).map((item) => {
      const id = typeof item === 'string' ? item : item?.id;
      return h('span', { class: 'chip', title: id || '' }, id || '—');
    });
    if (models.length > 2) modelChips.push(h('span', { class: 'chip' }, `+${models.length - 2}`));
    if (account.modelAllowlist?.length) {
      modelChips.unshift(
        h('span', { class: 'chip', title: account.modelAllowlist.join(', ') }, `白名单 ${account.modelAllowlist.length}`),
      );
    }
    const quotaRemain = account.quota.remain;
    const quotaTotal = account.quota.total;
    const quotaText =
      typeof quotaRemain === 'number'
        ? `剩余 ${formatNumber(quotaRemain)}${typeof quotaTotal === 'number' ? ` / ${formatNumber(quotaTotal)}` : ''}`
        : '—';
    const quotaPercent =
      typeof quotaRemain === 'number' && typeof quotaTotal === 'number' && quotaTotal > 0
        ? Math.max(0, Math.min(100, (quotaRemain / quotaTotal) * 100))
        : null;
    const quotaExpiry = quotaExpirySummary(account.quota);
    const requests = account.stats.requests;
    const successes = account.stats.successes;
    const failures = account.stats.failures;
    const successRate = requests > 0 ? Math.round((successes / requests) * 100) : null;
    const errText = account.lastError?.message || '';
    return h(
      'tr',
      { dataset: { accountId: account.id } },
      h('td', {}, ...accountCellChildren(account)),
      h(
        'td',
        {},
        h('div', { class: 'cell-main', text: quotaText }),
        quotaPercent !== null
          ? h('div', { class: 'progress' }, h('span', { style: `width:${quotaPercent}%` }))
          : null,
        quotaExpiry.text
          ? h('div', { class: 'cell-sub quota-expiry', title: quotaExpiry.title || undefined, text: quotaExpiry.text })
          : null,
        h('div', { class: 'cell-sub', text: `更新 ${formatShortTime(account.quota.updatedAt)}` }),
      ),
      h(
        'td',
        {},
        h('div', { class: 'cell-sub', text: `已同步 ${models.length} 个模型` }),
        modelChips.length ? h('div', { class: 'chips' }, modelChips) : null,
      ),
      h(
        'td',
        {},
        accountStatusBadge(account),
        account.priority ? h('div', { class: 'cell-sub', text: `优先级 ${account.priority}` }) : null,
        errText ? h('div', { class: 'cell-sub error', title: errText, text: errText }) : null,
        h('div', { class: 'cell-sub', text: `请求 ${requests} · 成功 ${successes}` }),
        h(
          'div',
          { class: 'cell-sub' },
          failures > 0
            ? `失败 ${failures}${successRate !== null ? ` · 成功率 ${successRate}%` : ''}`
            : `成功率 ${successRate !== null ? `${successRate}%` : '—'}`,
        ),
        h('div', {
          class: 'cell-sub',
          title: formatTime(account.lastUsedAt),
          text: `最近 ${formatShortTime(account.lastUsedAt)}`,
        }),
      ),
      h(
        'td',
        {},
        h(
          'div',
          { class: 'actions grid2' },
          h(
            'button',
            {
              class: 'btn sm',
              type: 'button',
              title: '刷新模型列表与积分额度',
              disabled: busyRefresh,
              onclick: () => refreshOneAccount(account.id),
            },
            busyRefresh ? '刷新中' : '刷新',
          ),
          h('button', { class: 'btn sm', type: 'button', onclick: () => openEditAccountModal(account) }, '编辑'),
          h(
            'button',
            {
              class: 'btn sm',
              type: 'button',
              title: '清除冷却与登录失效标记；自动签到自下一个窗口恢复',
              disabled: busyReset,
              onclick: () =>
                runAction(`acc-reset:${account.id}`, async () => {
                  await api('POST', `/accounts/${account.id}/reset-state`, {});
                  showToast('账号状态已重置，自动签到自下一个窗口恢复', 'success');
                }),
            },
            busyReset ? '重置中' : '重置',
          ),
          h(
            'button',
            {
              class: 'btn sm danger',
              type: 'button',
              onclick: () =>
                openConfirm({
                  title: '删除账号',
                  message: `确认删除账号「${accountDisplayName(account)}」？删除后其登录态密文与会话绑定将被移除。`,
                  confirmLabel: '删除账号',
                  danger: true,
                  onConfirm: async () => {
                    await api('DELETE', `/accounts/${account.id}`);
                    showToast('账号已删除', 'success');
                  },
                }),
            },
            '删除',
          ),
        ),
      ),
    );
  });
  // 首列「账号 / 今日签到」：宽度经 CSS 变量随断点变化（<720 占满可见宽度，02-ui §6）。
  // v0.2.6 排版收敛 7→5 列：区服/域并入首列、状态与统计合并，总宽 1197→968，
  // 宿主内容框典型宽度（约 1000–1200px）不再横向滚动、操作列始终可见。
  const table = tableNode(
    [
      { label: '账号 / 今日签到', width: 'var(--account-col-width)' },
      { label: '积分 / 额度', width: 150 },
      { label: '模型', width: 180 },
      { label: '状态 / 统计', width: 190 },
      { label: '操作', width: 172 },
    ],
    rows,
    { minWidth: 968 },
  );
  return h('div', { class: 'checkin-account-view' }, checkinTopNode(), table);
}

function pageOrigin() {
  try {
    return new URL(location.href).origin;
  } catch {
    return location.origin;
  }
}

/** 对外 Base URL：覆盖值优先；否则 页面 origin + 公共路由路径（/plugin-http/workbuddy-adapter/v1）。 */
function gatewayBaseUrl() {
  const override = String(state.meta?.config?.publicBaseUrlOverride || state.meta?.gateway?.baseUrlOverride || '').trim();
  if (override) return { url: override.replace(/\/+$/, ''), fromOverride: true };
  const path = state.meta?.gateway?.publicBasePath || '/plugin-http/workbuddy-adapter/v1';
  return { url: `${pageOrigin()}${path}`.replace(/\/+$/, ''), fromOverride: false };
}

function renderKeysTab() {
  const gateway = state.meta?.gateway || {};
  const accounts = state.meta?.accounts || {};
  const keys = state.meta?.keys || {};
  const { url: baseUrl, fromOverride } = gatewayBaseUrl();
  const copyBtn = h(
    'button',
    {
      class: 'btn sm',
      type: 'button',
      onclick: async () => {
        const ok = await copyText(baseUrl);
        showToast(ok ? 'Base URL 已复制' : '复制失败，请手动选择复制', ok ? 'success' : 'error');
      },
    },
    '复制',
  );
  const availableParts = [h('span', {}, '可用账号 ', h('strong', { class: 'cell-main', text: `${accounts.active ?? 0}` }), ` / ${accounts.total ?? 0}`)];
  const unavailable = [
    ['冷却中', accounts.cooling],
    ['已停用', accounts.disabled],
    ['额度耗尽', accounts.quotaExhausted],
    ['需重新授权', accounts.authExpired],
  ].filter(([, count]) => Number(count) > 0);
  for (const [label, count] of unavailable) availableParts.push(` · ${label} ${count}`);
  const warnings = [];
  if (!gateway.available) warnings.push(`入口暂不可用：${gateway.reason || '入口暂不可用'}`);
  if ((accounts.total ?? 0) === 0) {
    warnings.push('还没有账号，请求将返回 503；请先添加账号');
  } else if ((accounts.active ?? 0) === 0) {
    warnings.push('暂无可用账号，请求将返回 503（账号额度耗尽时为 402）；请在「账号池」查看');
  }
  if ((keys.total ?? 0) === 0) warnings.push('尚无 API Key，请先生成 Key');
  else if ((keys.enabled ?? 0) === 0) warnings.push('没有启用中的 API Key，请求将返回 401');
  if (fromOverride && !/\/v1$/.test(baseUrl)) warnings.push('配置的 Base URL 不以 /v1 结尾，客户端可能请求到错误路径');
  const info = h(
    'div',
    { class: 'info-box' },
    h(
      'div',
      { class: 'info-head' },
      h('h3', { text: 'OpenAI 兼容入口' }),
      gateway.available ? badge('可用', 'ok') : badge('未就绪', 'warn'),
    ),
    h('div', { class: 'cell-sub' }, ...availableParts),
    h(
      'div',
      { class: 'copy-row' },
      h('input', { class: 'input mono', readOnly: true, value: baseUrl, 'aria-label': '对外 Base URL' }),
      copyBtn,
    ),
    h('div', { class: 'muted small', text: '仅支持 /v1/models 与 /v1/chat/completions；支持文本与图片输入（图片需所选模型支持，见 /v1/models 能力标记）。' }),
    h('div', {
      class: 'muted small',
      text: fromOverride
        ? '来自插件配置「对外 Base URL」。'
        : '按当前访问地址推算；经反向代理访问时以反代配置为准，可在插件配置填写「对外 Base URL」。',
    }),
    ...warnings.map((text) => h('div', { class: 'cell-sub warn', text })),
  );

  if (state.keys.length === 0) {
    return h(
      'div',
      { class: 'content', style: 'display:grid;gap:12px' },
      info,
      renderResourceSyncBlock(),
      h('div', { class: 'muted small', text: 'Key 已加密保存，可在列表「查看」随时复制；更换凭据加密密钥后需重新轮换。' }),
      emptyState('还没有对外 API Key', '', '+ 生成 Key', () => openCreateKeyModal()),
    );
  }

  const rows = state.keys.map((key) => {
    const busyRotate = state.busy.has(`key-rotate:${key.id}`);
    const revealBtn = h(
      'button',
      {
        class: 'btn sm',
        type: 'button',
        onclick: () => revealKeyFlow(key, revealBtn),
      },
      '查看',
    );
    const rotateBtn = h(
      'button',
      {
        class: 'btn sm',
        type: 'button',
        disabled: busyRotate,
        onclick: () => rotateKeyFlow(key, { returnFocus: revealBtn }),
      },
      busyRotate ? '处理中' : '轮换',
    );
    return h(
      'tr',
      {},
      h(
        'td',
        {},
        h('div', { class: 'cell-main', text: key.label || '未命名 Key' }),
        key.note ? h('div', { class: 'cell-sub', text: key.note }) : null,
      ),
      h('td', {}, h('span', { class: 'mono', text: `${key.prefix}…` })),
      h('td', {}, key.enabled ? badge('启用', 'ok') : badge('停用', 'warn')),
      h(
        'td',
        {},
        h('div', { text: formatTime(key.createdAt) }),
        h('div', { class: 'cell-sub', text: `最近使用 ${formatTime(key.lastUsedAt)}` }),
      ),
      h(
        'td',
        {},
        h(
          'div',
          { class: 'actions' },
          revealBtn,
          rotateBtn,
          h(
            'button',
            {
              class: 'btn sm danger',
              type: 'button',
              onclick: () =>
                openConfirm({
                  title: '删除 API Key',
                  message: `确认删除 Key「${key.label || key.id}」？使用该 Key 的客户端将立即失效。`,
                  confirmLabel: '删除',
                  danger: true,
                  returnFocus: revealBtn,
                  onConfirm: async () => {
                    await api('DELETE', `/keys/${key.id}`);
                    showToast('API Key 已删除', 'success');
                  },
                }),
            },
            '删除',
          ),
        ),
      ),
    );
  });
  const keyNote = h(
    'div',
    { class: 'muted small', text: 'Key 已加密保存，可在列表「查看」随时复制；更换凭据加密密钥后需重新轮换。' },
  );
  const resourceBlock = renderResourceSyncBlock();
  return h(
    'div',
    { class: 'content', style: 'display:grid;gap:12px' },
    info,
    ...(resourceBlock ? [resourceBlock] : []),
    keyNote,
    tableNode(
      [
        { label: '名称', width: 190 },
        { label: 'Key 前缀', width: 200 },
        { label: '状态', width: 100 },
        { label: '创建 / 使用', width: 230 },
        { label: '操作', width: 190 },
      ],
      rows,
      { minWidth: 910 },
    ),
  );
}

/**
 * 「查看」流程（02-ui §4.1）：确认 → POST /keys/:id/reveal {confirm:true} →
 * 明文弹窗 / 不可恢复提示弹窗（旧版、凭据密钥已更换）/ 未设置凭据密钥提示；其它错误留在确认框。
 * 分支依据是接口错误码（credential_key_mismatch / config_required / key_not_recoverable），不解析错误文案以外内容。
 */
function revealKeyFlow(key, returnFocus) {
  openConfirm({
    title: '查看 API Key',
    message: `将显示 Key「${key.label || key.id}」的明文并可复制。明文即访问凭据，请勿截图或外传；复制后请及时关闭。`,
    confirmLabel: '显示明文',
    returnFocus,
    onConfirm: async () => {
      try {
        return await api('POST', `/keys/${key.id}/reveal`, { confirm: true });
      } catch (err) {
        if (err?.code === 'key_not_recoverable') {
          openKeyRevealModal(null, key, '查看 API Key', {
            unrecoverable: { message: '该 Key 创建于旧版，明文不可恢复；轮换后即可随时查看。', rotatable: true },
            returnFocus,
          });
          return null;
        }
        if (err?.code === 'credential_key_mismatch_key') {
          openKeyRevealModal(null, key, '查看 API Key', {
            unrecoverable: { message: '凭据加密密钥已更换，该 Key 明文无法恢复，请轮换。', rotatable: true },
            returnFocus,
          });
          return null;
        }
        if (err?.code === 'config_required') {
          openKeyRevealModal(null, key, '查看 API Key', {
            unrecoverable: { message: '尚未设置凭据加密密钥，无法解密 Key 明文；请在插件配置中设置后再试。', rotatable: false },
            returnFocus,
          });
          return null;
        }
        throw err;
      }
    },
    afterClose: async (result) => {
      if (!result) return;
      openKeyRevealModal(result.key, result.record, '查看 API Key', { returnFocus });
    },
  });
}

/**
 * 「同步到 Subdeck 资源」辅助块（02-ui §6，AC-06）：只读展示 + 用户粘贴差异 + 一键复制。
 * 粘贴内容只在本页内存中计算差异，不经 api() 发送、不写日志（KSYNC-06）。
 */
function renderResourceSyncBlock() {
  const accounts = state.meta?.accounts || {};
  const toggle = h(
    'button',
    {
      class: 'btn sm',
      type: 'button',
      'aria-expanded': state.resourceOpen ? 'true' : 'false',
      onclick: async () => {
        state.resourceOpen = !state.resourceOpen;
        render();
        if (state.resourceOpen && !state.resourceModels) {
          try {
            state.resourceModels = await api('GET', '/models-sync');
            render();
          } catch (err) {
            state.resourceModels = { error: formatApiError(err) };
            render();
          }
        }
      },
    },
    '同步到 Subdeck 资源',
  );
  if (!state.resourceOpen) {
    return h('div', { class: 'info-box' }, h('div', { class: 'info-head' }, h('h3', { text: '资源接入辅助' }), toggle));
  }
  const models = state.resourceModels;
  const known = Array.isArray(models?.known) ? models.known : [];
  const available = Array.isArray(models?.available) ? models.available : [];
  const collapseBtn = h(
    'button',
    { class: 'btn sm', type: 'button', 'aria-expanded': 'true', onclick: () => { state.resourceOpen = false; render(); } },
    '收起',
  );
  const chipList = (ids, warn = false) => h('div', { class: 'chips model-list' }, ids.map((id) => chipOf(id, warn)));
  const copyBtn = available.length > 0 || known.length > 0
    ? h(
        'button',
        {
          class: 'btn sm',
          type: 'button',
          onclick: async () => {
            const list = available.length > 0 ? available : known;
            const ok = await copyText(list.join('\n'));
            showToast(
              ok ? `已复制模型清单（${list.length} 个）` : '复制失败，请手动选择复制',
              ok ? 'success' : 'error',
            );
          },
        },
        available.length > 0 ? `复制当前可用（${available.length}）` : `复制已知全集（${known.length}）`,
      )
    : null;
  const summaryNode = h('div', { class: 'muted small' });
  const diffNode = h('div', {});
  const chipOf = (id, warn = false) => h('span', { class: `chip${warn ? ' warn' : ''}`, title: id, text: id });
  /** 输入时只更新差异区域（不重绘整块，避免粘贴区丢焦点）。 */
  const renderDiff = () => {
    const current = state.resourceInput.trim() ? parseResourceLines(state.resourceInput) : null;
    const currentDiff = current ? computeModelDiff(known, current.ids) : null;
    if (!currentDiff) {
      summaryNode.textContent = '';
      diffNode.replaceChildren();
      return;
    }
    summaryNode.textContent = current.truncated ? '粘贴内容超过 2000 行，超出部分已忽略。' : '';
    if (currentDiff.missing.length === 0 && currentDiff.extra.length === 0) {
      diffNode.replaceChildren(h('div', { class: 'muted small', text: '与资源当前模型行一致' }));
      return;
    }
    diffNode.replaceChildren(
      h('div', { class: 'muted small', text: `与资源对比：缺失 ${currentDiff.missing.length} · 多余 ${currentDiff.extra.length} · 一致 ${currentDiff.common.length}` }),
      currentDiff.missing.length ? h('div', { class: 'chips' }, currentDiff.missing.map((id) => chipOf(id, true)), h('span', { class: 'cell-sub', text: '缺失（账号池有、资源无）' })) : null,
      currentDiff.extra.length ? h('div', { class: 'chips' }, currentDiff.extra.map((id) => chipOf(id)), h('span', { class: 'cell-sub', text: '多余（资源里有、账号池没有，如占位值）' })) : null,
    );
  };
  const pasteArea = h('textarea', {
    class: 'textarea',
    style: 'min-height: 90px',
    placeholder: '粘贴 Subdeck 资源里现有的上游模型名，每行一个',
    'aria-label': '资源当前模型行（可选）',
    value: state.resourceInput,
  });
  pasteArea.addEventListener('input', () => {
    state.resourceInput = pasteArea.value;
    renderDiff();
  });
  const body = h(
    'div',
    { class: 'info-box' },
    h('div', { class: 'info-head' }, h('h3', { text: '同步到 Subdeck 资源' }), collapseBtn),
    h('div', { class: 'muted small', text: '资源写入走 Subdeck 管理页，插件不直接改资源。' }),
    h('div', { class: 'muted small', text: '资源指向本入口不在 Subdeck 网关契约支持范围内，反向代理或升级变更后需复查。' }),
    h('div', { class: 'muted small', text: '账号池有可用账号后，可在 Subdeck 资源页的模型列表点「从上游获取模型」一键导入；也可按下方清单手动添加。' }),
    (accounts.total ?? 0) === 0
      ? h(
          'div',
          { class: 'cell-sub warn', text: '账号池为空，暂无模型；资源测试会返回 404 / 503' },
        )
      : null,
    models?.error
      ? h('div', { class: 'cell-sub warn', text: `模型清单加载失败：${models.error}` })
      : null,
    !models || models.error
      ? h('div', { class: 'muted small', text: '正在加载模型…' })
      : h(
          'div',
          {},
          h(
            'div',
            { class: 'kv-grid' },
            h('div', { class: 'field' }, h('label', {}, `已知模型全集（${known.length}）`), chipList(known)),
            h('div', { class: 'field' }, h('label', {}, `当前可用模型（${available.length}）`), chipList(available)),
          ),
          available.length > 0 || known.length > 0 ? h('div', {}, copyBtn) : null,
          available.length === 0 && known.length > 0
            ? h('div', { class: 'cell-sub warn', text: '当前无可用模型，清单为账号池已同步到的全部模型' })
            : null,
          known.length > available.length && available.length > 0
            ? h('div', { class: 'cell-sub warn', text: `另有 ${known.length - available.length} 个已知模型当前无可用账号，未包含在清单中。` })
            : null,
        ),
    (accounts.total ?? 0) === 0 ? null : h(
      'div',
      { class: 'field full' },
      h('label', {}, '资源当前模型行（可选）'),
      pasteArea,
      h('span', { class: 'help', text: '只在本页比较，不会保存' }),
      summaryNode,
      diffNode,
    ),
  );
  return body;
}

function kvItem(label, value) {
  return h(
    'div',
    { class: 'kv' },
    h('div', { class: 'kv-key', text: label }),
    h('div', { class: 'kv-val', text: value }),
  );
}

function renderPoolTab() {
  const meta = state.meta;
  const settings = h(
    'div',
    {},
    h('h3', { text: '调度配置' }),
    h(
      'div',
      { class: 'kv-grid' },
      kvItem('默认区服', meta.config.defaultRealm === 'global' ? '国际版' : '国内版'),
      kvItem('会话亲和', meta.config.sessionAffinity ? '开启' : '关闭'),
      kvItem('自动切换', meta.config.autoSwitchOn429 ? '开启' : '关闭'),
      kvItem('单请求尝试上限', String(meta.config.maxAccountsPerRequest)),
      kvItem('默认冷却', `${meta.config.defaultCooldownSeconds} 秒`),
      kvItem('凭据密钥', meta.config.credentialKeySet ? '已设置' : '未设置'),
      kvItem('国内上游', meta.config.cnBackend),
      kvItem('国际上游', meta.config.globalBackend),
      autoCheckinSwitchNode(),
    ),
  );

  const maxAttempts = meta.config.maxAccountsPerRequest;
  const rules = h(
    'div',
    {},
    h('h3', { text: '调度规则' }),
    h(
      'div',
      { class: 'kv-grid' },
      kvItem(
        '会话识别',
        meta.config.sessionAffinity
          ? '同一 Key + 同一模型下，按请求头 x-session-id 识别会话并尽量固定账号；没有该请求头时用请求体的 prompt_cache_key；两者都没有则按普通调度，不做绑定。'
          : '会话亲和已关闭：每个请求按普通调度，不建立会话绑定。',
      ),
      kvItem(
        '换号规则',
        meta.config.autoSwitchOn429
          ? `账号被限流、额度不足或登录失效时，在向客户端输出内容前换下一个账号重试，单请求最多尝试 ${maxAttempts} 个账号；已开始输出后出错只返回错误，不换号、不重放。`
          : '自动切换已关闭：账号出错时直接把错误返回客户端，不换号。已开始输出后出错只返回错误，不重放。',
      ),
      h(
        'div',
        { class: 'kv span2' },
        h('div', { class: 'kv-key', text: '每日签到' }),
        h('div', { class: 'kv-val', text: checkinAutoOn() ? CHECKIN_RULES_OPEN : CHECKIN_RULES_CLOSED }),
      ),
    ),
  );

  const bindingSection = h(
    'div',
    {},
    h(
      'div',
      { class: 'toolbar' },
      h('h3', { style: 'margin:0', text: `会话绑定（${state.bindings.length}）` }),
      h('span', { class: 'spacer' }),
      state.bindings.length
        ? h(
            'button',
            {
              class: 'btn sm danger',
              type: 'button',
              onclick: () =>
                openConfirm({
                  title: '清空会话绑定',
                  message: '确认清空全部会话绑定与切换计数？',
                  confirmLabel: '清空',
                  danger: true,
                  onConfirm: async () => {
                    await api('DELETE', '/bindings');
                    showToast('会话绑定已清空', 'success');
                  },
                }),
            },
            '清空绑定',
          )
        : null,
    ),
  );

  if (state.bindings.length === 0) {
    bindingSection.append(h('div', { class: 'muted small', style: 'margin-top:8px', text: '暂无绑定' }));
  } else {
    const rows = state.bindings.map((item) =>
      h(
        'tr',
        {},
        h('td', {}, h('span', { class: 'mono', text: item.sessionHash || '—' })),
        h('td', {}, h('span', { class: 'mono', text: item.model || '—' })),
        h('td', {}, item.accountLabel || item.accountId),
        h('td', {}, item.active ? badge('活跃', 'ok') : badge('空闲')),
        h('td', { text: String(item.switches || 0) }),
        h('td', { text: formatTime(item.updatedAt ? new Date(item.updatedAt).toISOString() : null) }),
      ),
    );
    bindingSection.append(
      h(
        'div',
        { style: 'margin-top:8px' },
        tableNode(
          [
            { label: '会话（哈希）', width: 150 },
            { label: '模型', width: 180 },
            { label: '账号', width: 180 },
            { label: '状态', width: 90 },
            { label: '切换次数', width: 90 },
            { label: '最近更新', width: 210 },
          ],
          rows,
          { minWidth: 900 },
        ),
      ),
    );
  }

  return h('div', { class: 'content', style: 'display:grid;gap:14px' }, settings, rules, bindingSection);
}

function renderContent() {
  if (state.error) {
    els.content.replaceChildren(
      h(
        'div',
        { class: 'error-box' },
        h('div', { text: `加载失败：${state.error}` }),
        h(
          'div',
          { style: 'margin-top:8px' },
          h(
            'button',
            {
              class: 'btn sm',
              type: 'button',
              onclick: () => {
                token = null;
                loadAll();
              },
            },
            '重试',
          ),
        ),
      ),
    );
    return;
  }
  if (state.loading && !state.meta) {
    els.content.replaceChildren(
      h('div', { class: 'state' }, [0, 1, 2].map(() => h('div', { class: 'skeleton-row', style: 'width:100%' }))),
    );
    return;
  }
  if (state.tab === 'accounts') els.content.replaceChildren(renderAccountRows());
  else if (state.tab === 'keys') els.content.replaceChildren(renderKeysTab());
  else els.content.replaceChildren(renderPoolTab());
}

function render() {
  renderStats();
  renderTabs();
  renderToolbar();
  renderContent();
  renderRefreshButton();
  els.addAccount.disabled = state.loading && !state.meta;
}

// ---------- 弹窗基础 ----------

function clearOAuthTimer() {
  if (state.oauthTimer) {
    clearInterval(state.oauthTimer);
    state.oauthTimer = null;
  }
}

function closeModal() {
  clearOAuthTimer();
  const current = state.modal;
  state.modal = null;
  els.modalRoot.replaceChildren();
  if (current?.onClose) {
    try {
      current.onClose();
    } catch {
      /* ignore */
    }
  }
  // 焦点归还（02-ui 必做 G）：关闭弹窗后把焦点还给打开前的触发元素
  if (current?.returnFocus && typeof current.returnFocus.focus === 'function') {
    try {
      current.returnFocus.focus();
    } catch {
      /* ignore */
    }
  }
}

function showModal({ title, subtitle = '', wide = false, content, onClose = null, initialFocus = null, returnFocus = null }) {
  closeModal();
  const errorBox = h('div', { class: 'form-error', hidden: true });
  const setError = (message) => {
    if (message) {
      errorBox.hidden = false;
      errorBox.textContent = message;
    } else {
      errorBox.hidden = true;
      errorBox.textContent = '';
    }
  };
  const modal = h(
    'div',
    { class: `modal${wide ? ' wide' : ''}`, role: 'dialog', 'aria-modal': 'true', 'aria-label': title },
    h(
      'div',
      { class: 'modal-head' },
      h('div', {}, h('h2', { text: title }), subtitle ? h('p', { class: 'muted', text: subtitle }) : null),
      h('button', { class: 'btn sm ghost', type: 'button', 'aria-label': '关闭弹窗', onclick: closeModal }, '✕'),
    ),
    errorBox,
    content,
  );
  const overlay = h(
    'div',
    {
      class: 'modal-backdrop',
      onclick: (event) => {
        if (event.target === overlay) closeModal();
      },
    },
    modal,
  );
  els.modalRoot.replaceChildren(overlay);
  state.modal = { setError, close: closeModal, onClose, returnFocus };
  // 必做 G：初始焦点——指定控件 → 弹窗内第一个可聚焦控件 → 右上角关闭按钮
  const focusTarget = initialFocus
    || modal.querySelector('.modal-body button, .modal-body input, .modal-body textarea, .modal-body select, .modal-body [tabindex]')
    || modal.querySelector('button');
  if (focusTarget && typeof focusTarget.focus === 'function') {
    try {
      focusTarget.focus();
    } catch {
      /* ignore */
    }
  }
  return { setError, modal };
}

function field(label, control, { full = false, help } = {}) {
  return h(
    'div',
    { class: `field${full ? ' full' : ''}` },
    h('label', {}, label),
    control,
    help ? h('span', { class: 'help', text: help }) : null,
  );
}

function option(value, label) {
  return h('option', { value }, label);
}

function openConfirm({ title, message, confirmLabel = '确认', danger = false, onConfirm, afterClose = null, initialFocus = null, returnFocus = null }) {
  const cancel = h('button', { class: 'btn', type: 'button', onclick: closeModal }, '取消');
  const confirm = h('button', { class: `btn${danger ? ' danger' : ' primary'}`, type: 'button' }, confirmLabel);
  const content = h(
    'div',
    { class: 'modal-body' },
    h('p', { class: 'muted', text: message }),
    h('div', { class: 'modal-foot' }, cancel, confirm),
  );
  const { setError } = showModal({ title, content, initialFocus: initialFocus || cancel, returnFocus });
  confirm.addEventListener('click', async () => {
    setDisabled(confirm, true, '处理中…');
    const ownModal = state.modal;
    try {
      const result = await onConfirm();
      // onConfirm 可能打开了新弹窗(如 Key 查看的引导版式):此时本弹窗已被替换,跳过关闭与 afterClose
      if (state.modal !== ownModal) return;
      closeModal();
      if (afterClose) await afterClose(result);
      await loadAll({ silent: true });
    } catch (err) {
      setError(formatApiError(err));
      setDisabled(confirm, false);
    }
  });
}

/**
 * Key 明文弹窗（v0.2.1，02-ui §4.2 两种版式；创建/轮换/查看共用）。
 * 明文只存在于本弹窗构建时的局部变量与输入框 value；关闭即随节点移除，不写 state、不写日志。
 * @param key 明文（可为 null → 不可恢复/引导版式）
 * @param record Key 记录（列表投影）
 * @param title 弹窗标题
 * @param unrecoverable 不可恢复说明（key 为 null 时必传；前两种情形提供轮换入口）
 * @param returnFocus 关闭后归还焦点的元素（02-ui 必做 G）
 */
function openKeyRevealModal(rawKey, record, title = 'API Key 已生成', { unrecoverable = null, returnFocus = null } = {}) {
  const modalTitle = title;
  if (!rawKey) {
    // 不可恢复版式：一句原因 + 「轮换 Key」（unrecoverable.rotatable）或仅「关闭」
    const rotateBtn = unrecoverable?.rotatable && record?.id
      ? h(
          'button',
          {
            class: 'btn primary',
            type: 'button',
            onclick: () => rotateKeyFlow({ id: record.id, label: record.label || '' }, { returnFocus: null }),
          },
          '轮换 Key',
        )
      : null;
    const content = h(
      'div',
      { class: 'modal-body' },
      h(
        'div',
        { class: 'key-reveal' },
        h('div', { class: 'cell-main', text: record?.label || 'WorkBuddy 网关 Key' }),
        h('div', { class: 'muted small', text: unrecoverable?.message || '该 Key 明文不可恢复；请轮换后使用新 Key。' }),
      ),
      h(
        'div',
        { class: 'modal-foot' },
        rotateBtn,
        h('button', { class: 'btn', type: 'button', onclick: closeModal }, '关闭'),
      ),
    );
    showModal({ title: modalTitle, content, initialFocus: rotateBtn || content.querySelector('.modal-foot button'), returnFocus });
    return;
  }
  // 有明文版式
  const input = h('input', {
    class: 'input mono',
    readOnly: true,
    value: rawKey,
    'aria-label': 'API Key 明文',
    autocomplete: 'off',
  });
  const copy = h('button', { class: 'btn', type: 'button' }, '复制');
  copy.addEventListener('click', async () => {
    const ok = await copyText(rawKey);
    showToast(ok ? 'API Key 已复制' : '复制失败，请手动选择复制', ok ? 'success' : 'error');
  });
  const content = h(
    'div',
    { class: 'modal-body' },
    h(
      'div',
      { class: 'key-reveal' },
      h('div', { class: 'cell-main', text: record?.label || 'WorkBuddy 网关 Key' }),
      h('div', { class: 'copy-row' }, input, copy),
      h('div', { class: 'muted small', text: '已加密保存，可在列表「查看」随时复制。' }),
      h('div', { class: 'muted small', text: '客户端以 Authorization: Bearer <Key> 或 X-API-Key 传入；请勿截图或外传。' }),
    ),
    h('div', { class: 'modal-foot' }, h('button', { class: 'btn primary', type: 'button', onclick: closeModal }, '关闭')),
  );
  showModal({ title: modalTitle, content, initialFocus: copy, returnFocus });
}

/** 行内「轮换」与不可恢复弹窗共用流程（02-ui §4.1）：先确认，再轮换，成功后弹新明文。 */
function rotateKeyFlow(key, { returnFocus = null } = {}) {
  const busyRotate = state.busy.has(`key-rotate:${key.id}`);
  openConfirm({
    title: '轮换 API Key',
    message: `确认轮换 Key「${key.label || key.id}」？旧 Key 立即失效，新 Key 将加密保存，可在列表随时查看。`,
    confirmLabel: '轮换',
    danger: true,
    returnFocus,
    onConfirm: async () => api('POST', `/keys/${key.id}/rotate`, {}),
    afterClose: async (result) => {
      openKeyRevealModal(result.key, result.record, 'API Key 已轮换', { returnFocus });
    },
  });
}

// ---------- 添加账号 ----------

function openAddAccountModal() {
  let mode = 'oauth';
  let cleanup = null;
  const modeSwitch = h(
    'div',
    { class: 'mode-switch', role: 'group', 'aria-label': '添加账号方式' },
    h('button', { type: 'button', 'data-mode': 'oauth', 'aria-pressed': 'true' }, 'OAuth 授权'),
    h('button', { type: 'button', 'data-mode': 'import', 'aria-pressed': 'false' }, '导入登录态'),
  );
  const body = h('div', { class: 'modal-body' });
  const { setError } = showModal({
    title: '添加 WorkBuddy 账号',
    wide: true,
    content: h('div', { class: 'modal-body' }, modeSwitch, body),
    onClose: () => {
      if (cleanup) cleanup();
      cleanup = null;
    },
  });

  function setMode(next) {
    if (cleanup) {
      cleanup();
      cleanup = null;
    }
    mode = next;
    for (const button of modeSwitch.querySelectorAll('button')) {
      button.setAttribute('aria-pressed', String(button.dataset.mode === next));
    }
    setError('');
    body.replaceChildren();
    if (next === 'oauth') renderOAuthBody();
    else renderImportBody();
  }

  for (const button of modeSwitch.querySelectorAll('button')) {
    button.addEventListener('click', () => setMode(button.dataset.mode));
  }

  function renderOAuthBody() {
    clearOAuthTimer();
    const realmSelect = h(
      'select',
      { class: 'select' },
      option('cn', '国内版'),
      option('global', '国际版'),
    );
    realmSelect.value = state.meta?.config?.defaultRealm || 'cn';
    const startBtn = h('button', { class: 'btn primary', type: 'button' }, '生成授权链接');
    const resultBox = h('div', { class: 'modal-body' });
    const form = h(
      'div',
      { class: 'modal-body' },
      h(
        'div',
        { class: 'start-row' },
        h(
          'div',
          { class: 'field', style: 'flex:1 1 220px' },
          h('label', {}, '区服'),
          realmSelect,
        ),
        startBtn,
      ),
      resultBox,
      h('div', { class: 'modal-foot' }, h('button', { class: 'btn', type: 'button', onclick: closeModal }, '取消')),
    );
    body.replaceChildren(form);
    let activeLoginId = '';
    cleanup = () => {
      clearOAuthTimer();
      if (activeLoginId) {
        const id = activeLoginId;
        activeLoginId = '';
        void api('DELETE', `/accounts/oauth/${id}`).catch(() => {});
      }
    };

    startBtn.addEventListener('click', async () => {
      setError('');
      setDisabled(startBtn, true, '生成中…');
      clearOAuthTimer();
      if (activeLoginId) {
        const old = activeLoginId;
        activeLoginId = '';
        void api('DELETE', `/accounts/oauth/${old}`).catch(() => {});
      }
      resultBox.replaceChildren();
      try {
        const started = await api('POST', '/accounts/oauth/start', { realm: realmSelect.value });
        activeLoginId = started.loginId;
        setDisabled(startBtn, false);
        startBtn.textContent = '重新生成';
        const urlInput = h('input', { class: 'input mono', readOnly: true, value: started.authUrl, 'aria-label': '授权链接' });
        const copyBtn = h('button', { class: 'btn', type: 'button' }, '复制链接');
        copyBtn.addEventListener('click', async () => {
          const ok = await copyText(started.authUrl);
          showToast(ok ? '授权链接已复制' : '复制失败，请手动复制', ok ? 'success' : 'error');
        });
        const statusBox = h('div', { class: 'muted small', text: '等待登录…' });
        const readyBox = h('div', { class: 'modal-body' });
        resultBox.replaceChildren(
          h(
            'div',
            { class: 'info-box' },
            h('div', { class: 'copy-row' }, urlInput, copyBtn),
            statusBox,
          ),
          readyBox,
        );
        realmSelect.disabled = true;
        let polling = false;
        const pollOnce = async () => {
          if (polling || !activeLoginId) return;
          polling = true;
          try {
            const status = await api('GET', `/accounts/oauth/${activeLoginId}`);
            if (status.status === 'pending') {
              statusBox.textContent = '等待登录…';
              return;
            }
            clearOAuthTimer();
            if (status.status === 'error') {
              statusBox.textContent = `授权失败：${status.message || '未知错误'}`;
              statusBox.className = 'form-error';
              setDisabled(startBtn, false);
              realmSelect.disabled = false;
              return;
            }
            statusBox.textContent = '登录完成';
            statusBox.className = 'muted small';
            renderReady(status.account || {});
          } catch (err) {
            clearOAuthTimer();
            statusBox.textContent = `轮询失败：${err.message}`;
            statusBox.className = 'form-error';
            setDisabled(startBtn, false);
            realmSelect.disabled = false;
          } finally {
            polling = false;
          }
        };
        const renderReady = (accountInfo) => {
          const labelInput = h('input', {
            class: 'input',
            maxlength: 60,
            value: accountInfo.nickname || accountInfo.uid || 'WorkBuddy 账号',
          });
          const noteInput = h('input', { class: 'input', maxlength: 200, placeholder: '可选' });
          const priorityInput = h('input', { class: 'input', type: 'number', min: '-100', max: '100', step: '1', value: '0' });
          const commitBtn = h('button', { class: 'btn primary', type: 'button' }, '加入账号池');
          commitBtn.addEventListener('click', async () => {
            setError('');
            setDisabled(commitBtn, true, '保存中…');
            try {
              const result = await api('POST', `/accounts/oauth/${activeLoginId}/commit`, {
                label: labelInput.value.trim(),
                note: noteInput.value.trim(),
                priority: Number(priorityInput.value) || 0,
              });
              activeLoginId = '';
              commitBtn.textContent = '刷新积分中…';
              const refresh = await autoRefreshAddedAccount(result.account.id);
              const baseLabel = result.updated ? '账号已更新并加入账号池' : '账号已加入账号池';
              showToast(`${baseLabel}，${refresh.message}`, refresh.ok ? 'success' : 'error');
              closeModal();
              await loadAll({ silent: true });
            } catch (err) {
              setError(formatApiError(err));
              setDisabled(commitBtn, false);
            }
          });
          readyBox.replaceChildren(
            h(
              'div',
              { class: 'info-box' },
              h(
                'div',
                { class: 'kv-grid' },
                kvItem('昵称', accountInfo.nickname || '—'),
                kvItem('UID', maskUid(accountInfo.uid)),
                kvItem('企业 ID', accountInfo.enterpriseId ? maskUid(accountInfo.enterpriseId) : '—'),
                kvItem('域 / 区服', `${accountInfo.domain || '—'} · ${realmSelect.value === 'global' ? '国际版' : '国内版'}`),
              ),
              h(
                'div',
                { class: 'form-grid' },
                field('账号名称', labelInput),
                field('优先级', priorityInput),
                field('备注', noteInput, { full: true }),
              ),
              h('div', { class: 'modal-foot' }, commitBtn),
            ),
          );
        };
        state.oauthTimer = setInterval(() => void pollOnce(), 2500);
      } catch (err) {
        setError(formatApiError(err));
        setDisabled(startBtn, false);
      }
    });
  }

  function renderImportBody() {
    cleanup = null;
    const textarea = h('textarea', {
      class: 'textarea',
      placeholder: '粘贴 .info JSON',
      'aria-label': '登录态 JSON',
    });
    const fileInput = h('input', { type: 'file', accept: '.json,.info,application/json' });
    fileInput.addEventListener('change', () => {
      const file = fileInput.files && fileInput.files[0];
      if (!file) return;
      if (file.size > 64 * 1024) {
        setError('登录态文件超过 64 KiB 上限');
        return;
      }
      const reader = new FileReader();
      reader.onload = () => {
        textarea.value = String(reader.result || '');
        setError('');
      };
      reader.onerror = () => setError('读取文件失败');
      reader.readAsText(file);
    });
    const labelInput = h('input', { class: 'input', maxlength: 60, placeholder: '可选' });
    const realmSelect = h(
      'select',
      { class: 'select' },
      option('', '自动识别（按 domain）'),
      option('cn', '国内版'),
      option('global', '国际版'),
    );
    realmSelect.value = '';
    const noteInput = h('input', { class: 'input', maxlength: 200, placeholder: '可选' });
    const priorityInput = h('input', { class: 'input', type: 'number', min: '-100', max: '100', step: '1', value: '0' });
    const overwriteInput = h('input', { type: 'checkbox' });
    const submit = h('button', { class: 'btn primary', type: 'submit' }, '导入账号');
    const cancel = h('button', { class: 'btn', type: 'button', onclick: closeModal }, '取消');
    const form = h(
      'form',
      { class: 'modal-body' },
      h(
        'div',
        { class: 'form-grid' },
        field('登录态文件（.info / .json）', fileInput, { full: true }),
        field('登录态 JSON', textarea, { full: true }),
        field('账号名称（可选）', labelInput),
        field('区服', realmSelect),
        field('优先级', priorityInput),
        field('备注', noteInput),
        h('div', { class: 'field full' }, h('label', { class: 'check' }, overwriteInput, '已存在同 UID 账号时覆盖更新')),
      ),
      h('div', { class: 'modal-foot' }, cancel, submit),
    );
    body.replaceChildren(form);
    form.addEventListener('submit', async (event) => {
      event.preventDefault();
      setError('');
      if (!textarea.value.trim()) {
        setError('请粘贴登录态 JSON 或选择 .info 文件');
        return;
      }
      const payload = {
        authJson: textarea.value,
        label: labelInput.value.trim(),
        realm: realmSelect.value || undefined,
        note: noteInput.value.trim(),
        priority: Number(priorityInput.value) || 0,
        overwrite: overwriteInput.checked,
      };
      setDisabled(submit, true, '导入中…');
      try {
        const result = await api('POST', '/accounts/import', payload);
        submit.textContent = '刷新积分中…';
        const refresh = await autoRefreshAddedAccount(result.account.id);
        const baseLabel = result.updated ? '账号已更新' : '账号已导入';
        showToast(`${baseLabel}，${refresh.message}`, refresh.ok ? 'success' : 'error');
        closeModal();
        await loadAll({ silent: true });
      } catch (err) {
        setError(formatApiError(err));
        setDisabled(submit, false);
      }
    });
  }

  setMode('oauth');
}

async function openEditAccountModal(account) {
  const labelInput = h('input', { class: 'input', maxlength: 60, value: account.label || '', required: true });
  const noteInput = h('input', { class: 'input', maxlength: 200, value: account.note || '' });
  const priorityInput = h('input', {
    class: 'input',
    type: 'number',
    min: '-100',
    max: '100',
    step: '1',
    value: String(account.priority ?? 0),
  });
  const concurrencyInput = h('input', {
    class: 'input',
    type: 'number',
    min: '1',
    max: '50',
    step: '1',
    value: String(account.maxConcurrency ?? 3),
  });
  const rpmInput = h('input', {
    class: 'input',
    type: 'number',
    min: '0',
    max: '6000',
    step: '1',
    value: String(account.rpm ?? 0),
  });
  const allowlistInput = h('textarea', {
    class: 'textarea',
    style: 'min-height:90px',
    placeholder: '留空使用同步模型，每行一个',
  });
  allowlistInput.value = (account.modelAllowlist || []).join('\n');
  const enabledInput = h('input', { type: 'checkbox', checked: account.enabled !== false });
  const submit = h('button', { class: 'btn primary', type: 'submit' }, '保存');
  const cancel = h('button', { class: 'btn', type: 'button', onclick: closeModal }, '取消');
  const form = h(
    'form',
    { class: 'modal-body' },
    h(
      'div',
      { class: 'form-grid' },
      field('账号名称', labelInput),
      field('备注', noteInput),
      field('优先级', priorityInput),
      field('并发上限', concurrencyInput, { help: 'v0.2.0 暂未强制生效（受宿主每插件并发 8 限制）' }),
      field('RPM 上限', rpmInput, { help: 'v0.2.0 暂未强制生效；0 表示不限' }),
      field('模型白名单', allowlistInput, { full: true }),
      h('div', { class: 'field full' }, h('label', { class: 'check' }, enabledInput, '启用账号')),
    ),
    h('div', { class: 'modal-foot' }, cancel, submit),
  );
  const { setError } = showModal({
    title: '编辑账号',
    subtitle: `${account.realm === 'global' ? '国际版' : '国内版'} · UID ${account.uidMasked || '—'}`,
    content: form,
  });
  form.addEventListener('submit', async (event) => {
    event.preventDefault();
    setError('');
    const allowlist = allowlistInput.value
      .split(/[\n,]/)
      .map((item) => item.trim())
      .filter(Boolean);
    setDisabled(submit, true, '保存中…');
    try {
      await api('PUT', `/accounts/${account.id}`, {
        label: labelInput.value.trim(),
        note: noteInput.value.trim(),
        priority: Number(priorityInput.value) || 0,
        maxConcurrency: Number(concurrencyInput.value) || 3,
        rpm: Number(rpmInput.value) || 0,
        modelAllowlist: allowlist,
        enabled: enabledInput.checked,
      });
      showToast('账号已更新', 'success');
      closeModal();
      await loadAll({ silent: true });
    } catch (err) {
      setError(formatApiError(err));
      setDisabled(submit, false);
    }
  });
}

// ---------- 对外 Key 弹窗 ----------

function openCreateKeyModal() {
  const labelInput = h('input', { class: 'input', maxlength: 60, placeholder: '如：我的客户端', required: true });
  const noteInput = h('input', { class: 'input', maxlength: 200, placeholder: '可选' });
  const submit = h('button', { class: 'btn primary', type: 'submit' }, '生成 Key');
  const cancel = h('button', { class: 'btn', type: 'button', onclick: closeModal }, '取消');
  const form = h(
    'form',
    { class: 'modal-body' },
    h(
      'div',
      { class: 'form-grid' },
      field('名称', labelInput),
      field('备注', noteInput, { full: true }),
    ),
    h('div', { class: 'modal-foot' }, cancel, submit),
  );
  const { setError } = showModal({ title: '生成对外 API Key', content: form });
  form.addEventListener('submit', async (event) => {
    event.preventDefault();
    setError('');
    setDisabled(submit, true, '生成中…');
    try {
      const result = await api('POST', '/keys', {
        label: labelInput.value.trim(),
        note: noteInput.value.trim(),
      });
      await loadAll({ silent: true });
      openKeyRevealModal(result.key, result.record, 'API Key 已生成');
    } catch (err) {
      setError(formatApiError(err));
      setDisabled(submit, false);
    }
  });
}

// ---------- 事件与启动 ----------

els.tabs.forEach((tab) => {
  tab.addEventListener('click', () => {
    state.tab = tab.dataset.tab;
    render();
    // 离开账号池标签即停止轮询；回来时按最近已知状态恢复（02-ui §4.2 第 6 步）
    if (state.tab !== 'accounts') stopCheckinPolling();
    else if (state.checkinRun.phase === 'running') scheduleCheckinPoll(CHECKIN_POLL_BASE_MS);
  });
});

// 页面不可见时暂停轮询与自动刷新，重新可见后恢复（T-10.6）
document.addEventListener('visibilitychange', () => {
  if (document.visibilityState !== 'visible') {
    stopCheckinPolling();
    clearAutoRefreshTimer();
    return;
  }
  if (state.checkinRun.phase === 'running' && state.tab === 'accounts') scheduleCheckinPoll(CHECKIN_POLL_BASE_MS);
  if (state.meta && accountsNeedAutoRefresh()) void refreshAllAccounts({ reason: 'auto' });
  else scheduleAutoRefresh();
});

els.refresh.addEventListener('click', () => void refreshAllAccounts({ reason: 'manual' }));
els.addAccount.addEventListener('click', () => openAddAccountModal());

document.addEventListener('keydown', (event) => {
  if (event.key === 'Escape' && state.modal) closeModal();
});

const params = new URLSearchParams(location.search);
setTheme(params.get('theme') || 'dark');
render();
// 4.26 握手：load 后发 ready（携带 URL nonce）；sessionKey 由 subdeck:init 交付后发 token-request。
if (document.readyState === 'complete') sendReady();
else window.addEventListener('load', sendReady);
void (async () => {
  await loadAll();
  scheduleAutoRefresh();
  // 进入页面：账号积分已超过自动刷新间隔（或无积分数据）时立即静默刷新
  if (state.meta && accountsNeedAutoRefresh()) void refreshAllAccounts({ reason: 'auto' });
})();

/* WorkBuddy 适配器页面：postMessage 握手 + 短期 token + 账号池/Key/调度管理。 */
const PLUGIN_ID = 'workbuddy-adapter';

const state = {
  meta: null,
  accounts: [],
  keys: [],
  bindings: [],
  tab: 'accounts',
  filters: { realm: '', status: 'all', q: '' },
  loading: true,
  error: null,
  busy: new Set(),
  modal: null,
  oauthTimer: null,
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

async function api(method, path, body, attempt = 0) {
  const current = await getToken();
  const headers = { authorization: `Bearer ${current}` };
  if (body !== undefined) headers['content-type'] = 'application/json';
  let response;
  try {
    response = await fetch(`/plugin-api/${PLUGIN_ID}${path}`, {
      method,
      headers,
      body: body === undefined ? undefined : JSON.stringify(body),
    });
  } catch {
    throw new Error('无法连接插件 API，请确认插件正在运行');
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
  } catch (err) {
    state.error = err?.message || '加载失败';
  } finally {
    state.loading = false;
    render();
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

// ---------- 顶部/统计/标签 ----------

function statCard(label, value, hint = '') {
  return h(
    'div',
    { class: 'stat' },
    h('div', { class: 'stat-label', text: label }),
    h('div', { class: 'stat-value', text: value }),
    hint ? h('div', { class: 'stat-hint', text: hint }) : null,
  );
}

function renderStats() {
  const meta = state.meta;
  if (!meta) {
    els.stats.replaceChildren(...[0, 1, 2, 3].map(() => h('div', { class: 'stat' }, h('div', { class: 'skeleton-row' }))));
    return;
  }
  els.stats.replaceChildren(
    statCard('账号', `${meta.accounts.active} / ${meta.accounts.total}`),
    statCard(
      '剩余积分',
      meta.accounts.quotaKnown > 0 ? formatNumber(meta.accounts.quotaRemainSum) : '—',
    ),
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
    );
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
            normalized.map((col) => h('col', col.width ? { style: `width:${col.width}px` } : {})),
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
    const requests = account.stats.requests;
    const successes = account.stats.successes;
    const failures = account.stats.failures;
    const successRate = requests > 0 ? Math.round((successes / requests) * 100) : null;
    const errText = account.lastError?.message || '';
    return h(
      'tr',
      {},
      h(
        'td',
        {},
        h('div', { class: 'cell-main', text: account.label }),
        h(
          'div',
          { class: 'cell-sub' },
          account.nickname ? `${account.nickname} · ` : '',
          account.uidMasked || 'uid —',
        ),
        account.note ? h('div', { class: 'cell-note', text: account.note }) : null,
      ),
      h(
        'td',
        {},
        h(
          'div',
          { class: 'row-inline' },
          badge(account.realm === 'global' ? '国际版' : '国内版', 'info'),
          account.accountType ? h('span', { class: 'cell-sub', text: account.accountType }) : null,
        ),
        h('div', {
          class: 'cell-sub mono ellipsis',
          title: account.domain || '',
          text: account.domain || '—',
        }),
      ),
      h(
        'td',
        {},
        h('div', { class: 'cell-main', text: quotaText }),
        quotaPercent !== null
          ? h('div', { class: 'progress' }, h('span', { style: `width:${quotaPercent}%` }))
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
      ),
      h(
        'td',
        {},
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
              onclick: () =>
                runAction(`acc-refresh:${account.id}`, async () => {
                  const result = await api('POST', `/accounts/${account.id}/refresh`, {});
                  const warnings = result.warnings || [];
                  if (warnings.length) {
                    showToast(`已刷新，但有告警：${warnings.map((item) => item.message).join('；')}`, 'error');
                  } else {
                    showToast(`已刷新：${result.account?.models?.length || 0} 个模型，额度已更新`, 'success');
                  }
                }),
            },
            busyRefresh ? '刷新中' : '刷新',
          ),
          h('button', { class: 'btn sm', type: 'button', onclick: () => openEditAccountModal(account) }, '编辑'),
          h(
            'button',
            {
              class: 'btn sm',
              type: 'button',
              title: '清除冷却与错误状态',
              disabled: busyReset,
              onclick: () =>
                runAction(`acc-reset:${account.id}`, async () => {
                  await api('POST', `/accounts/${account.id}/reset-state`, {});
                  showToast('账号状态已重置', 'success');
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
                  message: `确认删除账号「${account.label}」？删除后其登录态密文与会话绑定将被移除。`,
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
  return tableNode(
    [
      { label: '账号', width: 215 },
      { label: '区服 / 域', width: 150 },
      { label: '积分 / 额度', width: 155 },
      { label: '模型', width: 190 },
      { label: '状态', width: 145 },
      { label: '统计', width: 145 },
      { label: '操作', width: 172 },
    ],
    rows,
    { minWidth: 1172 },
  );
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
    h('div', { class: 'muted small', text: '仅支持 /v1/models 与 /v1/chat/completions；暂不支持图片输入。' }),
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
      emptyState('还没有对外 API Key', '', '+ 生成 Key', () => openCreateKeyModal()),
    );
  }

  const rows = state.keys.map((key) => {
    const busyRotate = state.busy.has(`key-rotate:${key.id}`);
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
          h(
            'button',
            {
              class: 'btn sm',
              type: 'button',
              disabled: busyRotate,
              onclick: () =>
                openConfirm({
                  title: '轮换 API Key',
                  message: `确认轮换 Key「${key.label || key.id}」？旧 Key 立即失效，新 Key 只显示一次。`,
                  confirmLabel: '轮换',
                  danger: true,
                  onConfirm: async () => api('POST', `/keys/${key.id}/rotate`, {}),
                  afterClose: async (result) => {
                    showKeyRevealModal(result.key, result.record, 'API Key 已轮换');
                  },
                }),
            },
            busyRotate ? '处理中' : '轮换',
          ),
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
  return h(
    'div',
    { class: 'content', style: 'display:grid;gap:12px' },
    info,
    tableNode(
      [
        { label: '名称', width: 230 },
        { label: 'Key 前缀', width: 200 },
        { label: '状态', width: 100 },
        { label: '创建 / 使用', width: 230 },
        { label: '操作', width: 150 },
      ],
      rows,
      { minWidth: 910 },
    ),
  );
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
  els.refresh.disabled = state.loading;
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
}

function showModal({ title, subtitle = '', wide = false, content, onClose = null }) {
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
  state.modal = { setError, close: closeModal, onClose };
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

function openConfirm({ title, message, confirmLabel = '确认', danger = false, onConfirm, afterClose = null }) {
  const cancel = h('button', { class: 'btn', type: 'button', onclick: closeModal }, '取消');
  const confirm = h('button', { class: `btn${danger ? ' danger' : ' primary'}`, type: 'button' }, confirmLabel);
  const content = h(
    'div',
    { class: 'modal-body' },
    h('p', { class: 'muted', text: message }),
    h('div', { class: 'modal-foot' }, cancel, confirm),
  );
  const { setError } = showModal({ title, content });
  confirm.addEventListener('click', async () => {
    setDisabled(confirm, true, '处理中…');
    try {
      const result = await onConfirm();
      closeModal();
      if (afterClose) await afterClose(result);
      await loadAll({ silent: true });
    } catch (err) {
      setError(formatApiError(err));
      setDisabled(confirm, false);
    }
  });
}

function openKeyRevealModal(rawKey, record, title = 'API Key 已生成') {
  const input = h('input', { class: 'input mono', readOnly: true, value: rawKey, 'aria-label': '新 API Key' });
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
      h('div', { class: 'muted small', text: '明文只显示一次；客户端以 Authorization: Bearer <Key> 或 X-API-Key 传入' }),
    ),
    h('div', { class: 'modal-foot' }, h('button', { class: 'btn primary', type: 'button', onclick: closeModal }, '我已保存')),
  );
  showModal({ title, content });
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
              showToast(result.updated ? '账号已更新并加入账号池' : '账号已加入账号池', 'success');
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
        showToast(result.updated ? '账号已更新' : '账号已导入', 'success');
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
  });
});

els.refresh.addEventListener('click', () => loadAll());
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
void loadAll();

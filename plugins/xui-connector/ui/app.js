/* 3x-ui 连接器插件页面：postMessage 握手 + 短期 token + 面板/客户端/节点管理。 */
const PLUGIN_ID = 'xui-connector';
const GB = 1024 * 1024 * 1024;

const state = {
  meta: null,
  panels: [],
  clients: [],
  nodes: [],
  tab: 'clients',
  filters: {
    panelStatus: 'all',
    panelQuery: '',
    clientStatus: 'all',
    clientPanel: '',
    clientQuery: '',
    nodePanel: '',
    nodeQuery: '',
  },
  loading: true,
  error: null,
  busy: new Set(),
  modal: null,
};

const els = {
  banner: document.getElementById('banner'),
  stats: document.getElementById('stats'),
  toolbar: document.getElementById('toolbar'),
  content: document.getElementById('content'),
  modalRoot: document.getElementById('modal-root'),
  toastRoot: document.getElementById('toast-root'),
  tabs: Array.from(document.querySelectorAll('.tab')),
  syncAll: document.getElementById('btn-sync-all'),
  addPanel: document.getElementById('btn-add-panel'),
};

// ---------- 宿主握手与 token（宿主 4.26.0 契约：nonce + 文档级 sessionKey + load 后 ready）----------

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
  const now = Date.now();
  if (!force && now - lastTokenRequest < 800) return;
  lastTokenRequest = now;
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
  // 只接受宿主父窗口的消息：忽略同页其它框架（如别的插件 iframe）投递的伪造 init/token。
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

// ---------- DOM 与格式化辅助 ----------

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
    if (typeof child === 'string' || typeof child === 'number') {
      node.append(document.createTextNode(String(child)));
    } else {
      node.append(child);
    }
  }
  return node;
}

function option(value, label) {
  return h('option', { value }, label);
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

function formatBytes(bytes) {
  const value = Number(bytes) || 0;
  if (value <= 0) return '0 B';
  const units = ['B', 'KiB', 'MiB', 'GiB', 'TiB'];
  let index = 0;
  let num = value;
  while (num >= 1024 && index < units.length - 1) {
    num /= 1024;
    index += 1;
  }
  return `${num >= 10 || index === 0 ? num.toFixed(0) : num.toFixed(1)} ${units[index]}`;
}

function formatExpiry(ms) {
  const value = Number(ms) || 0;
  if (value <= 0) return { text: '永不过期', expired: false };
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return { text: '—', expired: false };
  return {
    text: date.toLocaleString('zh-CN', { hour12: false }),
    expired: value < Date.now(),
  };
}

function gbFromBytes(bytes) {
  const value = (Number(bytes) || 0) / GB;
  return value ? String(Math.round(value * 100) / 100) : '';
}

function toLocalDatetime(ms) {
  const date = new Date(Number(ms) || 0);
  if (!ms || Number.isNaN(date.getTime())) return '';
  const pad = (n) => String(n).padStart(2, '0');
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}T${pad(
    date.getHours(),
  )}:${pad(date.getMinutes())}`;
}

function numOrZero(value) {
  if (value === '' || value === null || value === undefined) return 0;
  const num = Number(value);
  return Number.isFinite(num) ? num : 0;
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
  if (details?.affectedClients && Array.isArray(details.affectedClients) && details.affectedClients.length) {
    lines.push(`受影响客户端：${details.affectedClients.join('、')}`);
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

// ---------- 数据加载 ----------

async function loadAll({ silent = false } = {}) {
  if (!silent) {
    state.loading = true;
    state.error = null;
    render();
  }
  try {
    const [meta, panels, clients, nodes] = await Promise.all([
      api('GET', '/meta'),
      api('GET', '/panels'),
      api('GET', '/clients'),
      api('GET', '/nodes'),
    ]);
    state.meta = meta;
    state.panels = panels.items || [];
    state.clients = clients.items || [];
    state.nodes = nodes.items || [];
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

// ---------- 渲染：头部/统计/标签 ----------

function renderBanner() {
  const text = state.meta?.limitation || '';
  els.banner.hidden = !text;
  els.banner.textContent = text ? `能力提示：${text}` : '';
}

function statCard(label, value, hint) {
  return h(
    'div',
    { class: 'stat' },
    h('div', { class: 'stat-label', text: label }),
    h('div', { class: 'stat-value', text: value }),
    h('div', { class: 'stat-hint', text: hint }),
  );
}

function renderStats() {
  const meta = state.meta;
  if (!meta) {
    els.stats.replaceChildren(...[0, 1, 2, 3].map(() => h('div', { class: 'stat' }, h('div', { class: 'skeleton-row' }))));
    return;
  }
  const autoLabel = meta.config.syncInterval === 'off' ? '自动同步关闭' : `自动同步：${meta.config.syncInterval}`;
  els.stats.replaceChildren(
    statCard('面板', `${meta.panels.online} / ${meta.panels.total}`, '在线 / 已配置'),
    statCard(
      '客户端',
      `${meta.clients.enabled} / ${meta.clients.total}`,
      `已映射 ${meta.clients.synced} · 待同步 ${meta.clients.pending}`,
    ),
    statCard(
      '节点',
      String(meta.nodes.total),
      `VLESS + Reality ${meta.nodes.vlessReality} · Hysteria2 ${meta.nodes.hysteria2}`,
    ),
    statCard('最近同步', meta.lastSyncAt ? formatTime(meta.lastSyncAt) : '—', autoLabel),
  );
}

function renderTabs() {
  for (const tab of els.tabs) {
    tab.setAttribute('aria-selected', String(tab.dataset.tab === state.tab));
  }
}

// ---------- 渲染：工具栏 ----------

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

function panelSelect(value, onChange, labelAll = '全部面板') {
  const select = h(
    'select',
    { class: 'select', 'aria-label': '按面板筛选', onchange: (e) => onChange(e.target.value) },
    h('option', { value: '' }, labelAll),
    state.panels.map((panel) => option(panel.id, panel.name)),
  );
  select.value = value || '';
  return select;
}

function searchInput(value, placeholder, onInput) {
  return h('input', {
    class: 'input search',
    type: 'search',
    placeholder,
    'aria-label': placeholder,
    value: value || '',
    oninput: (event) => onInput(event.target.value),
  });
}

function renderToolbar() {
  if (state.tab === 'panels') {
    els.toolbar.replaceChildren(
      segmented(
        [
          ['all', '全部'],
          ['online', '在线'],
          ['offline', '离线'],
        ],
        state.filters.panelStatus,
        (value) => {
          state.filters.panelStatus = value;
          render();
        },
      ),
      searchInput(state.filters.panelQuery, '搜索面板名称/地址', (value) => {
        state.filters.panelQuery = value;
        renderContent();
      }),
      h('span', { class: 'spacer' }),
      h('button', { class: 'btn sm', type: 'button', onclick: () => loadAll() }, '刷新'),
    );
    return;
  }
  if (state.tab === 'clients') {
    els.toolbar.replaceChildren(
      segmented(
        [
          ['all', '全部'],
          ['synced', '已同步'],
          ['pending', '待同步'],
        ],
        state.filters.clientStatus,
        (value) => {
          state.filters.clientStatus = value;
          render();
        },
      ),
      panelSelect(state.filters.clientPanel, (value) => {
        state.filters.clientPanel = value;
        render();
      }),
      searchInput(state.filters.clientQuery, '搜索客户端/面板/订阅', (value) => {
        state.filters.clientQuery = value;
        renderContent();
      }),
      h('span', { class: 'spacer' }),
      h('button', { class: 'btn sm', type: 'button', onclick: () => loadAll() }, '刷新'),
      h('button', { class: 'btn sm primary', type: 'button', onclick: () => openClientModal('create') }, '+ 添加客户端'),
    );
    return;
  }
  els.toolbar.replaceChildren(
    panelSelect(state.filters.nodePanel, (value) => {
      state.filters.nodePanel = value;
      render();
    }),
    searchInput(state.filters.nodeQuery, '搜索节点名称/协议/端口', (value) => {
      state.filters.nodeQuery = value;
      renderContent();
    }),
    h('span', { class: 'spacer' }),
    h('button', { class: 'btn sm', type: 'button', onclick: () => loadAll() }, '刷新'),
    h('button', { class: 'btn sm primary', type: 'button', onclick: () => openNodeModal('create') }, '+ 创建节点'),
  );
}

// ---------- 渲染：内容 ----------

function emptyState(title, hint, actionLabel, onAction) {
  return h(
    'div',
    { class: 'empty' },
    h('div', { class: 'cell-main', text: title }),
    hint ? h('div', { class: 'muted', text: hint }) : null,
    actionLabel ? h('button', { class: 'btn primary', type: 'button', onclick: onAction }, actionLabel) : null,
  );
}

function tableNode(columns, rows) {
  return h(
    'div',
    { class: 'table-wrap', tabindex: '0', role: 'region', 'aria-label': '数据表格，可横向滚动' },
    h(
      'table',
      {},
      h('thead', {}, h('tr', {}, columns.map((col) => h('th', { scope: 'col' }, col)))),
      h('tbody', {}, rows),
    ),
  );
}

/** 订阅单元格：未映射 / 处理中 / 内容已同步 / 内容未同步（02 §4 四态；最多 1 枚徽标，不显示地址与内容）。 */
const REMOTE_BADGE_TITLE = '内容由 Subdeck 按订阅地址获取，新鲜度取决于 Subdeck 缓存策略';

function panelModeOf(panel) {
  return panel?.subscriptionMode === 'local' ? 'local' : 'remote';
}

function mappingModeOf(mapping) {
  return mapping?.subscriptionMode === 'remote' ? 'remote' : 'local';
}

/** 订阅单元格：按映射模式分流（02 §4/§5）；remote 三态 / local 沿用 v0.3.1 / 未映射带原因与「配置面板」。 */
function subscriptionCell(client, busy, panel = null) {
  const mapping = client.mapping;
  const cell = h('div', { class: 'sub-cell' });
  if (!mapping) {
    cell.append(h('div', { class: 'cell-sub', text: '未映射' }));
    if (panel && panelModeOf(panel) === 'remote' && !(panel.subscriptionBaseUrl || '').trim()) {
      cell.append(h('div', { class: 'cell-sub', text: '该面板未配置订阅内容地址，无法建立远程订阅' }));
      cell.append(
        h(
          'button',
          { class: 'btn sm', type: 'button', onclick: () => openPanelModal(panel) },
          '配置面板',
        ),
      );
    }
    return cell;
  }
  cell.append(
    h('div', {
      class: 'cell-main',
      text: mapping.subscriptionName || `订阅 #${mapping.subscriptionId}`,
    }),
  );
  if (busy) {
    cell.setAttribute('aria-busy', 'true');
    cell.append(
      h(
        'div',
        { class: 'cell-sub' },
        mapping.subscriptionEnabled ? '启用' : '停用',
        ' · ',
        badge('同步中'),
      ),
    );
    return cell;
  }
  const mode = mappingModeOf(mapping);
  const synced = client.contentSynced === true;
  const pending = client.syncStatus === 'pending';
  if (mode === 'remote') {
    const badgeNode = pending
      ? badge('远程订阅 · 待同步', 'warn')
      : synced
        ? badge('远程订阅', 'info')
        : badge('远程订阅 · 刷新失败', 'warn');
    badgeNode.title = REMOTE_BADGE_TITLE;
    cell.append(
      h(
        'div',
        { class: 'cell-sub' },
        mapping.subscriptionEnabled ? '启用' : '停用',
        ' · ',
        badgeNode,
      ),
    );
    if (pending) {
      cell.append(
        h('div', { class: 'cell-sub', text: '面板订阅信息已变化，刷新映射后更新订阅地址' }),
      );
    } else if (synced) {
      if (client.contentSyncedAt) {
        cell.append(h('div', { class: 'cell-sub', text: `已请求刷新 ${formatTime(client.contentSyncedAt)}` }));
      }
    } else {
      cell.append(h('div', { class: 'cell-sub', text: client.contentError?.message || '原因未记录' }));
      if (client.contentError?.at) {
        cell.append(h('div', { class: 'cell-sub', text: `最近尝试 ${formatTime(client.contentError.at)}` }));
      }
    }
  } else {
    cell.append(
      h(
        'div',
        { class: 'cell-sub' },
        mapping.subscriptionEnabled ? '启用' : '停用',
        ' · ',
        synced ? badge('内容已同步', 'ok') : badge('内容未同步', 'warn'),
      ),
    );
    if (panel && panelModeOf(panel) === 'remote') {
      cell.append(
        h('div', {
          class: 'cell-sub',
          text: (panel.subscriptionBaseUrl || '').trim()
            ? '面板订阅模式已改为远程订阅，刷新映射后转为远程'
            : '面板订阅模式已改为远程订阅，需先填写订阅内容地址',
        }),
      );
    }
    if (synced) {
      if (client.contentSyncedAt) {
        cell.append(h('div', { class: 'cell-sub', text: `内容同步于 ${formatTime(client.contentSyncedAt)}` }));
      }
    } else {
      cell.append(h('div', { class: 'cell-sub', text: client.contentError?.message || '原因未记录' }));
      if (client.contentError?.at) {
        cell.append(h('div', { class: 'cell-sub', text: `最近尝试 ${formatTime(client.contentError.at)}` }));
      }
    }
  }
  return cell;
}

/** 行主按钮标签（02 §6.1）：未映射→创建订阅；待同步→刷新映射；模式不一致→转为…；上次失败按模式；否则更新映射。 */
function mapActionLabels(client, panel = null) {
  const mapping = client.mapping;
  if (!mapping) return { label: '创建订阅', busyLabel: '创建中…' };
  if (client.syncStatus === 'pending') return { label: '刷新映射', busyLabel: '刷新中…' };
  const mode = mappingModeOf(mapping);
  const panelMode = panel ? panelModeOf(panel) : mode;
  if (mode !== panelMode) {
    return panelMode === 'remote'
      ? { label: '转为远程订阅', busyLabel: '转换中…' }
      : { label: '转为本地内容', busyLabel: '转换中…' };
  }
  if (client.contentSynced === false) {
    return mode === 'local'
      ? { label: '刷新内容', busyLabel: '刷新中…' }
      : { label: '刷新映射', busyLabel: '刷新中…' };
  }
  return { label: '更新映射', busyLabel: '更新中…' };
}

/** 面板同步结果反馈（面板行 / 客户端行共用；有告警时 warn 并指向列表，不再报纯成功）。 */
function syncResultToast(result) {
  const warnCount = (result.warnings?.length || 0) + (result.contentNotSynced || 0);
  if (warnCount > 0) {
    showToast(`同步完成，${warnCount} 条订阅需要处理，原因见「客户端与订阅」`, 'warn');
  } else {
    showToast(`同步完成：${result.stats.nodeCount} 节点 / ${result.stats.clientCount} 客户端`, 'success');
  }
}

/** 映射操作结果反馈：按模式与是否发生转换分流（02 §6.2）。 */
function mapResultToast(result, created, previousMode = null) {
  const synced = result.contentSynced === true;
  const mode = mappingModeOf(result.mapping || {});
  const converted = previousMode !== null && previousMode !== mode;
  const reason = result.contentError?.message || '原因未记录';
  if (mode === 'remote') {
    if (!synced) {
      showToast(
        converted ? `订阅已转为远程订阅，但刷新请求失败：${reason}` : `${created ? '订阅已创建' : '订阅映射已保存'}，但刷新请求失败：${reason}`,
        'warn',
      );
    } else if (converted) {
      showToast('订阅已转为远程订阅，已请求 Subdeck 刷新', 'success');
    } else if (created) {
      showToast('订阅已创建（远程订阅），内容由 Subdeck 自行获取', 'success');
    } else {
      showToast('订阅映射已更新，已请求 Subdeck 刷新', 'success');
    }
    return;
  }
  if (converted) {
    showToast(synced ? '订阅已转为本地内容，内容已同步' : `订阅已转为本地内容，但内容未同步：${reason}`, synced ? 'success' : 'warn');
    return;
  }
  if (synced) {
    showToast(created ? '订阅已创建，内容已同步' : '订阅映射已更新，内容已同步', 'success');
  } else {
    showToast(`${created ? '订阅已创建' : '订阅映射已保存'}，但内容未同步：${reason}`, 'warn');
  }
}

function panelStatusBadge(panel) {
  if (panel.lastStatus === 'online') return badge('在线', 'ok');
  if (panel.lastStatus === 'unknown') return badge('未测试');
  return badge('离线', 'danger');
}

function syncStatusBadge(status) {
  if (status === 'synced') return badge('已映射', 'ok');
  if (status === 'pending') return badge('待同步', 'warn');
  if (status === 'orphaned') return badge('已孤立', 'danger');
  return badge('待同步', 'warn');
}

function nodeProtocolBadge(node) {
  if (node.nodeType === 'vless-reality') return badge('VLESS + Reality', 'info');
  if (node.nodeType === 'hysteria2') return badge('Hysteria2', 'info');
  return badge(node.protocolLabel || node.protocol || '未知');
}

function panelById(id) {
  return state.panels.find((panel) => panel.id === id) || null;
}

function renderPanelRows() {
  const keyword = state.filters.panelQuery.trim().toLowerCase();
  const rowsData = state.panels.filter((panel) => {
    if (state.filters.panelStatus === 'online' && panel.lastStatus !== 'online') return false;
    if (state.filters.panelStatus === 'offline' && panel.lastStatus === 'online') return false;
    if (!keyword) return true;
    return [
      panel.name,
      panel.baseUrl,
      panel.subscriptionBaseUrl || '',
      panelModeOf(panel) === 'remote' ? '远程订阅' : '本地内容',
      panel.region,
      panel.note,
    ]
      .join(' ')
      .toLowerCase()
      .includes(keyword);
  });
  if (state.panels.length === 0) {
    return emptyState('还没有 3x-ui 面板', '添加第一个面板后即可同步节点与客户端。', '+ 添加面板', () => openPanelModal());
  }
  if (rowsData.length === 0) return emptyState('没有符合筛选条件的面板', '调整筛选或搜索关键词。');

  const rows = rowsData.map((panel) => {
    const busyTest = state.busy.has(`panel-test:${panel.id}`);
    const busySync = state.busy.has(`panel-sync:${panel.id}`);
    return h(
      'tr',
      {},
      h(
        'td',
        {},
        h('div', { class: 'cell-main', text: panel.name }),
        h(
          'div',
          { class: 'cell-sub' },
          `v${panel.version || '?'} · ${panel.flavor === 'v3' ? '3.x API' : panel.flavor === 'legacy' ? '旧版 API' : '未探测'}`,
        ),
      ),
      h(
        'td',
        {},
        h('div', { class: 'mono', text: panel.baseUrl }),
        (() => {
          const mode = panelModeOf(panel);
          const base = (panel.subscriptionBaseUrl || '').trim();
          const modeLabel = mode === 'remote' ? '远程订阅' : '本地内容';
          if (base) {
            return h('div', { class: 'cell-sub', text: `${modeLabel} · 订阅内容地址 ${panel.subscriptionBaseUrl}` });
          }
          if (mode === 'remote') {
            return h('div', { class: 'cell-sub' }, `${modeLabel} · `, h('span', { class: 'warn', text: '未填写订阅内容地址' }));
          }
          return h('div', { class: 'cell-sub', text: `${modeLabel} · 未填写时沿用面板地址` });
        })(),
        panel.region ? h('div', { class: 'cell-sub', text: panel.region }) : null,
      ),
      h('td', { text: String(panel.stats.nodes) }),
      h('td', { text: String(panel.stats.clients) }),
      h('td', {}, h('div', { text: formatTime(panel.lastSyncAt) }), panel.lastError ? h('div', { class: 'cell-sub', text: panel.lastError.message }) : null),
      h('td', {}, panelStatusBadge(panel), panel.enabled === false ? h('div', { class: 'cell-sub', text: '已停用' }) : null),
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
              disabled: busyTest,
              onclick: () =>
                runAction(`panel-test:${panel.id}`, async () => {
                  const result = await api('POST', `/panels/${panel.id}/test`, {});
                  showToast(
                    `测试连接成功：${result.version ? `v${result.version}` : '版本未知'}，${result.flavor === 'v3' ? '3.x' : '旧版'} API，${result.nodeCount} 节点 / ${result.clientCount} 客户端`,
                    'success',
                  );
                }),
            },
            busyTest ? '测试中…' : '测试连接',
          ),
          h(
            'button',
            {
              class: 'btn sm',
              type: 'button',
              disabled: busySync,
              onclick: () =>
                runAction(`panel-sync:${panel.id}`, async () => {
                  const result = await api('POST', `/panels/${panel.id}/sync`, {});
                  syncResultToast(result);
                }),
            },
            busySync ? '同步中…' : '立即同步',
          ),
          h('button', { class: 'btn sm', type: 'button', onclick: () => openPanelModal(panel) }, '配置'),
          h(
            'button',
            {
              class: 'btn sm danger',
              type: 'button',
              onclick: () =>
                openConfirm({
                  title: '删除面板',
                  message: `确认删除面板「${panel.name}」？将移除该面板的插件配置、缓存与客户端映射；Subdeck 中已创建的订阅不会被删除。`,
                  confirmLabel: '删除面板',
                  danger: true,
                  onConfirm: async () => {
                    const result = await api('DELETE', `/panels/${panel.id}`);
                    showToast(`面板已删除（移除 ${result.removedMappings} 条映射）`, 'success');
                  },
                }),
            },
            '删除',
          ),
        ),
      ),
    );
  });
  return tableNode(['面板', '地址', '节点', '客户端', '最近同步', '状态', '操作'], rows);
}

function clientTrafficCell(client) {
  const total = Number(client.totalBytes) || 0;
  const used = Number(client.usedBytes) || 0;
  const over = total > 0 && used > total;
  const percent = total > 0 ? Math.min(100, (used / total) * 100) : 0;
  const text = total > 0 ? `${formatBytes(used)} / ${formatBytes(total)}` : `${formatBytes(used)} / 不限`;
  return h(
    'div',
    {},
    h('div', { class: 'small', text }),
    total > 0
      ? h('div', { class: `progress${over ? ' over' : ''}` }, h('span', { style: `width:${percent}%` }))
      : null,
    h('div', { class: 'cell-sub', text: `↑ ${formatBytes(client.up)} · ↓ ${formatBytes(client.down)}` }),
  );
}

function renderClientRows() {
  const keyword = state.filters.clientQuery.trim().toLowerCase();
  const panelFilter = state.filters.clientPanel;
  const statusFilter = state.filters.clientStatus;
  const rowsData = state.clients.filter((client) => {
    if (panelFilter && client.panelId !== panelFilter) return false;
    if (statusFilter === 'synced' && client.syncStatus !== 'synced') return false;
    if (statusFilter === 'pending' && client.syncStatus !== 'pending') return false;
    if (!keyword) return true;
    const haystack = [
      client.email,
      client.panelName,
      client.mapping?.subscriptionName || '',
      ...(client.nodes || []).map((node) => node.remark || ''),
    ]
      .join(' ')
      .toLowerCase();
    return haystack.includes(keyword);
  });

  if (state.panels.length === 0) {
    return emptyState('还没有 3x-ui 面板', '先添加面板并同步，客户端会按面板自动汇总到这里。', '+ 添加面板', () => openPanelModal());
  }
  if (rowsData.length === 0) {
    return emptyState(
      '没有符合条件的客户端',
      state.clients.length === 0 ? '同步面板或手动添加客户端。' : '调整筛选或搜索关键词。',
      state.clients.length === 0 ? '+ 添加客户端' : null,
      state.clients.length === 0 ? () => openClientModal('create') : null,
    );
  }

  const rows = rowsData.map((client) => {
    const panel = panelById(client.panelId);
    const expiry = formatExpiry(client.expiryTime);
    const busySync = state.busy.has(`panel-sync:${client.panelId}`);
    const busyMap = state.busy.has(`client-map:${client.panelId}:${client.emailKey}`);
    const busyDelete = state.busy.has(`client-del:${client.panelId}:${client.emailKey}`);
    const nodeChips = (client.nodes || []).slice(0, 3).map((node) =>
      h('span', { class: 'chip', title: node.remark || '' }, node.remark || `inbound #${node.inboundId}`),
    );
    if ((client.nodes || []).length > 3) {
      nodeChips.push(h('span', { class: 'chip' }, `+${client.nodes.length - 3}`));
    }
    const mapping = client.mapping;
    const subCell = subscriptionCell(client, busyMap, panel);

    const actionNodes = [];
    if (client.syncStatus === 'orphaned') {
      actionNodes.push(
        h(
          'button',
          {
            class: 'btn sm danger',
            type: 'button',
            disabled: busyDelete,
            onclick: () =>
              openConfirm({
                title: '删除订阅映射',
                message: `客户端「${client.email}」已不在面板中。删除映射不会影响 3x-ui 数据。`,
                confirmLabel: '删除映射',
                danger: true,
                checkbox: { label: '同时删除对应的 Subdeck 订阅（不可恢复）', key: 'deleteSubscription' },
                onConfirm: async (values) => {
                  await api(
                    'DELETE',
                    `/clients/${client.panelId}/${client.emailKey}/mapping?deleteSubscription=${values.deleteSubscription ? '1' : '0'}`,
                  );
                  showToast('订阅映射已删除', 'success');
                },
              }),
          },
          '删除映射',
        ),
      );
    } else {
      const { label: mapLabel, busyLabel: mapBusyLabel } = mapActionLabels(client, panel);
      actionNodes.push(
        h(
          'button',
          {
            class: 'btn sm primary',
            type: 'button',
            disabled: busyMap,
            onclick: () =>
              runAction(`client-map:${client.panelId}:${client.emailKey}`, async () => {
                const result = await api('POST', `/clients/${client.panelId}/${client.emailKey}/subscribe`, {});
                mapResultToast(result, !mapping, mapping ? mappingModeOf(mapping) : null);
              }),
          },
          busyMap ? mapBusyLabel : mapLabel,
        ),
      );
      actionNodes.push(h('button', { class: 'btn sm', type: 'button', onclick: () => openClientModal('edit', client) }, '编辑'));
      if (panel?.flavor === 'v3') {
        actionNodes.push(
          h(
            'button',
            {
              class: 'btn sm',
              type: 'button',
              onclick: () =>
                openConfirm({
                  title: '重置客户端流量',
                  message: `确认重置客户端「${client.email}」的已用流量？此操作会修改 3x-ui 面板中的流量统计。`,
                  confirmLabel: '重置流量',
                  danger: true,
                  onConfirm: async () => {
                    await api('POST', `/clients/${client.panelId}/${client.emailKey}/reset-traffic`, {});
                    showToast('客户端流量已重置', 'success');
                  },
                }),
            },
            '重置流量',
          ),
        );
      }
      actionNodes.push(
        h(
          'button',
          {
            class: 'btn sm',
            type: 'button',
            disabled: busySync,
            onclick: () =>
              runAction(`panel-sync:${client.panelId}`, async () => {
                const result = await api('POST', `/panels/${client.panelId}/sync`, {});
                syncResultToast(result);
              }),
          },
          busySync ? '同步中…' : '同步',
        ),
      );
      actionNodes.push(
        h(
          'button',
          {
            class: 'btn sm danger',
            type: 'button',
            disabled: busyDelete,
            onclick: () =>
              openConfirm({
                title: '删除客户端',
                message: `确认在 3x-ui 面板中删除客户端「${client.email}」？此操作会修改面板配置。`,
                confirmLabel: '删除客户端',
                danger: true,
                checkbox: { label: '同时删除对应的 Subdeck 订阅（不可恢复）', key: 'deleteSubscription' },
                onConfirm: async (values) => {
                  const result = await api(
                    'DELETE',
                    `/clients/${client.panelId}/${client.emailKey}?deleteSubscription=${values.deleteSubscription ? '1' : '0'}`,
                  );
                  showToast(
                    result.syncWarning ? `客户端已删除，但刷新缓存失败：${result.syncWarning}` : '客户端已删除',
                    result.syncWarning ? 'error' : 'success',
                  );
                },
              }),
          },
          busyDelete ? '删除中…' : '删除',
        ),
      );
    }

    return h(
      'tr',
      {},
      h(
        'td',
        {},
        h('div', { class: 'cell-main', text: client.email }),
        h('div', { class: 'cell-sub mono', text: client.subIdMasked ? `sub_id ${client.subIdMasked}` : 'sub_id —' }),
        client.enable === false ? badge('已停用', 'warn') : null,
      ),
      h('td', {}, h('div', { text: client.panelName }), panel?.region ? h('div', { class: 'cell-sub', text: panel.region }) : null),
      h('td', {}, nodeChips.length ? h('div', { class: 'chips' }, nodeChips) : h('span', { class: 'muted', text: '—' })),
      h('td', {}, clientTrafficCell(client)),
      h(
        'td',
        {},
        h('div', { text: expiry.text }),
        expiry.expired ? badge('已过期', 'danger') : null,
      ),
      h('td', {}, subCell),
      h(
        'td',
        {},
        syncStatusBadge(client.syncStatus),
        h('div', { class: 'cell-sub', text: formatTime(client.lastSyncAt) }),
        mapping?.lastError ? h('div', { class: 'cell-sub', text: mapping.lastError.message }) : null,
      ),
      h('td', {}, h('div', { class: 'actions' }, actionNodes)),
    );
  });
  return tableNode(
    ['客户端', '所属面板', '绑定节点', '流量 / 额度', '到期', 'Subdeck 订阅', '同步状态 / 时间', '操作'],
    rows,
  );
}

function renderNodeRows() {
  const keyword = state.filters.nodeQuery.trim().toLowerCase();
  const panelFilter = state.filters.nodePanel;
  const rowsData = state.nodes.filter((node) => {
    if (panelFilter && node.panelId !== panelFilter) return false;
    if (!keyword) return true;
    return [node.remark, node.tag, node.protocolLabel, String(node.port), node.panelName]
      .join(' ')
      .toLowerCase()
      .includes(keyword);
  });

  if (state.panels.length === 0) {
    return emptyState('还没有 3x-ui 面板', '先添加面板并同步，节点（inbound）会汇总到这里。', '+ 添加面板', () => openPanelModal());
  }
  if (rowsData.length === 0) {
    return emptyState(
      '没有符合条件的节点',
      state.nodes.length === 0 ? '同步面板后查看已有节点，或在面板中创建新节点。' : '调整筛选或搜索关键词。',
      '+ 创建节点',
      () => openNodeModal('create', null, panelFilter || undefined),
    );
  }

  const rows = rowsData.map((node) => {
    const busyToggle = state.busy.has(`node-toggle:${node.panelId}:${node.inboundId}`);
    const chips = node.boundClients.slice(0, 3).map((email) => h('span', { class: 'chip', title: email }, email));
    if (node.boundClients.length > 3) chips.push(h('span', { class: 'chip' }, `+${node.boundClients.length - 3}`));
    return h(
      'tr',
      {},
      h(
        'td',
        {},
        h('div', { class: 'cell-main', text: node.remark || `节点 #${node.inboundId}` }),
        h('div', { class: 'cell-sub', text: `inbound #${node.inboundId}${node.sni ? ` · SNI ${node.sni}` : ''}` }),
      ),
      h('td', { text: node.panelName }),
      h('td', {}, nodeProtocolBadge(node)),
      h('td', { text: String(node.port) }),
      h('td', {}, chips.length ? h('div', { class: 'chips' }, chips) : h('span', { class: 'muted', text: '—' })),
      h('td', {}, node.enable ? badge('启用', 'ok') : badge('停用', 'warn')),
      h(
        'td',
        {},
        h(
          'div',
          { class: 'actions' },
          h('button', { class: 'btn sm', type: 'button', onclick: () => openBindModal(node) }, '绑定客户端'),
          h('button', { class: 'btn sm', type: 'button', onclick: () => openNodeModal('edit', node) }, '编辑'),
          h(
            'button',
            {
              class: 'btn sm',
              type: 'button',
              disabled: busyToggle,
              onclick: () =>
                runAction(`node-toggle:${node.panelId}:${node.inboundId}`, async () => {
                  await api('POST', `/nodes/${node.panelId}/${node.inboundId}/toggle`, { enable: !node.enable });
                  showToast(node.enable ? '节点已停用' : '节点已启用', 'success');
                }),
            },
            busyToggle ? '处理中…' : node.enable ? '停用' : '启用',
          ),
          h(
            'button',
            {
              class: 'btn sm danger',
              type: 'button',
              onclick: () =>
                openConfirm({
                  title: '删除节点',
                  message:
                    node.boundClients.length > 0
                      ? `节点「${node.remark || node.inboundId}」仍绑定 ${node.boundClients.length} 个客户端（${node.boundClients.slice(0, 5).join('、')}${node.boundClients.length > 5 ? ' 等' : ''}）。删除会修改面板配置并影响相关订阅。`
                      : `确认删除节点「${node.remark || node.inboundId}」？此操作会修改面板配置。`,
                  confirmLabel: '删除节点',
                  danger: true,
                  checkbox:
                    node.boundClients.length > 0
                      ? {
                          label: '我已确认强制删除并承担对已绑定客户端的影响',
                          key: 'force',
                          required: true,
                          requiredMessage: '请先勾选确认',
                        }
                      : null,
                  onConfirm: async (values) => {
                    const force = values.force ? '1' : '0';
                    const result = await api(
                      'DELETE',
                      `/nodes/${node.panelId}/${node.inboundId}?force=${force}`,
                    );
                    showToast(
                      result.syncWarning ? `节点已删除，但刷新缓存失败：${result.syncWarning}` : '节点已删除',
                      result.syncWarning ? 'error' : 'success',
                    );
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
    ['节点', '所属面板', '协议', '端口', '绑定客户端', '状态', '操作'],
    rows,
  );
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
  if (state.tab === 'panels') els.content.replaceChildren(renderPanelRows());
  else if (state.tab === 'clients') els.content.replaceChildren(renderClientRows());
  else els.content.replaceChildren(renderNodeRows());
}

function render() {
  renderBanner();
  renderStats();
  renderTabs();
  renderToolbar();
  renderContent();
  els.syncAll.disabled = state.busy.has('sync-all') || state.loading;
  els.addPanel.disabled = state.loading && !state.meta;
}

// ---------- 弹窗基础 ----------

function closeModal() {
  state.modal = null;
  els.modalRoot.replaceChildren();
}

function showModal({ title, subtitle = '', wide = false, content }) {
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
  state.modal = { setError, close: closeModal };
  return { setError, modal };
}

function field(label, control, { full = false, help, helpId } = {}) {
  return h(
    'div',
    { class: `field${full ? ' full' : ''}` },
    h('label', {}, label),
    control,
    help ? h('span', { class: 'help', text: help, ...(helpId ? { id: helpId } : {}) }) : null,
  );
}

function openConfirm({ title, message, confirmLabel = '确认', danger = false, checkbox = null, onConfirm }) {
  const checkInput = checkbox ? h('input', { type: 'checkbox' }) : null;
  const cancel = h('button', { class: 'btn', type: 'button', onclick: closeModal }, '取消');
  const confirm = h('button', { class: `btn${danger ? ' danger' : ' primary'}`, type: 'button' }, confirmLabel);
  const content = h(
    'div',
    { class: 'modal-body' },
    h('p', { class: 'muted', text: message }),
    checkbox ? h('label', { class: 'check' }, checkInput, checkbox.label) : null,
    h('div', { class: 'modal-foot' }, cancel, confirm),
  );
  const { setError } = showModal({ title, content });
  confirm.addEventListener('click', async () => {
    if (checkbox?.required && !checkInput.checked) {
      setError(checkbox.requiredMessage || '请先勾选确认');
      return;
    }
    confirm.disabled = true;
    const original = confirm.textContent;
    confirm.textContent = '处理中…';
    try {
      await onConfirm({ [checkbox?.key || 'checked']: Boolean(checkInput?.checked) });
      closeModal();
      await loadAll({ silent: true });
    } catch (err) {
      setError(formatApiError(err));
      confirm.disabled = false;
      confirm.textContent = original;
    }
  });
}

// ---------- 面板弹窗 ----------

function openPanelModal(panel = null) {
  const editing = Boolean(panel);
  const nameInput = h('input', {
    class: 'input',
    name: 'name',
    value: panel?.name || '',
    required: true,
    maxlength: 60,
    placeholder: '如：日本 · 主面板',
  });
  const urlInput = h('input', {
    class: 'input',
    name: 'baseUrl',
    value: panel?.baseUrl || '',
    required: true,
    maxlength: 500,
    placeholder: 'https://panel.example.com:2053 或 http://内网地址:2053/路径',
  });
  const subBaseUrlInput = h('input', {
    class: 'input',
    name: 'subscriptionBaseUrl',
    value: panel?.subscriptionBaseUrl || '',
    maxlength: 500,
    autocomplete: 'off',
    'aria-describedby': 'help-subscription-base-url',
  });
  // 订阅模式卡片（02 §4.2，默认远程；编辑态取面板记录，缺字段按远程）
  let selectedMode = panelModeOf(panel);
  const originalMode = selectedMode;
  const modeCards = h(
    'div',
    { class: 'radio-cards full', role: 'group', 'aria-label': '订阅模式' },
    [
      ['remote', '远程订阅（默认）', 'Subdeck 直接按地址获取，必须填写订阅内容地址'],
      ['local', '本地内容', '内网面板选此项，插件拉取内容后写入 Subdeck'],
    ].map(([value, title, hint]) =>
      h(
        'button',
        {
          class: 'pick-card',
          type: 'button',
          'aria-pressed': String(selectedMode === value),
          'data-mode': value,
          onclick: () => {
            selectedMode = value;
            for (const button of modeCards.querySelectorAll('button')) {
              const active = button.dataset.mode === selectedMode;
              button.setAttribute('aria-pressed', String(active));
              const marker = button.querySelector('.pick-marker');
              if (marker) marker.textContent = active ? '已选择' : '';
            }
            syncModeFields();
          },
        },
        h(
          'span',
          {},
          h('strong', { text: title }),
          h('div', { class: 'muted small', text: hint }),
        ),
        h('span', { class: 'muted small pick-marker', text: selectedMode === value ? '已选择' : '' }),
      ),
    ),
  );
  const modeChangeHint = h('span', {
    class: 'help mode-change-hint',
    text: '已有映射保持原模式，逐条点「刷新映射」后转换',
    hidden: true,
  });
  const subBaseField = field('订阅内容地址（选填）', subBaseUrlInput, {
    full: true,
    help: '',
    helpId: 'help-subscription-base-url',
  });
  subBaseField.append(modeChangeHint);
  function syncModeFields() {
    const isRemote = selectedMode === 'remote';
    const filled = Boolean(subBaseUrlInput.value.trim());
    const label = subBaseField.querySelector('label');
    if (label) label.textContent = isRemote ? '订阅内容地址' : '订阅内容地址（选填）';
    subBaseUrlInput.placeholder = isRemote
      ? '面板的订阅访问地址（http / https，可带端口）'
      : '选填：订阅端口与面板不同时填写，如 https://sub.example.com:2096';
    const helpNode = subBaseField.querySelector('.help');
    if (helpNode) {
      if (isRemote && !filled) {
        helpNode.textContent = '远程订阅必须填写订阅内容地址，否则无法建立映射';
        helpNode.classList.add('warn');
      } else if (isRemote) {
        helpNode.textContent = '仅用于拼接订阅地址；面板 API 仍使用面板地址';
        helpNode.classList.remove('warn');
      } else {
        helpNode.textContent = '选填；留空则沿用面板地址拉取内容';
        helpNode.classList.remove('warn');
      }
    }
    const changedHint = subBaseField.querySelector('.mode-change-hint');
    if (changedHint) changedHint.hidden = !(editing && selectedMode !== originalMode);
  }
  subBaseUrlInput.addEventListener('input', syncModeFields);
  const authSelect = h(
    'select',
    { class: 'select', name: 'authType' },
    option('token', 'API Token（推荐，3.x）'),
    option('password', '用户名 + 密码（会话登录）'),
  );
  authSelect.value = panel?.authType || 'token';
  const tokenInput = h('input', {
    class: 'input',
    name: 'apiToken',
    type: 'password',
    autocomplete: 'off',
    placeholder: editing ? '留空保持不变' : '粘贴 3x-ui API Token',
  });
  const usernameInput = h('input', {
    class: 'input',
    name: 'username',
    autocomplete: 'off',
    placeholder: editing ? '留空保持不变' : '面板管理员用户名',
  });
  const passwordInput = h('input', {
    class: 'input',
    name: 'password',
    type: 'password',
    autocomplete: 'new-password',
    placeholder: editing ? '留空保持不变' : '面板管理员密码',
  });
  const regionInput = h('input', {
    class: 'input',
    name: 'region',
    value: panel?.region || '',
    maxlength: 60,
    placeholder: '如：日本 / 香港（可选）',
  });
  const noteInput = h('input', {
    class: 'input',
    name: 'note',
    value: panel?.note || '',
    maxlength: 200,
    placeholder: '备注（可选）',
  });
  const enabledInput = h('input', { type: 'checkbox', checked: panel ? panel.enabled !== false : true });
  const testAfterInput = h('input', { type: 'checkbox', checked: !editing });

  const tokenField = field('API Token', tokenInput, {
    full: true,
    help: editing ? '留空保留原 Token；切换认证方式时必须重新填写。' : '3x-ui 设置 → 安全 → API Token。',
  });
  const usernameField = field('用户名', usernameInput);
  const passwordField = field('密码', passwordInput);
  const passwordFields = h('div', { class: 'form-grid full' }, usernameField, passwordField);
  const authFields = h('div', { class: 'form-grid full' }, tokenField, passwordFields);
  usernameField.classList.add('full');
  passwordField.classList.add('full');
  const syncAuthFields = () => {
    tokenField.hidden = authSelect.value !== 'token';
    passwordFields.hidden = authSelect.value !== 'password';
  };
  authSelect.addEventListener('change', syncAuthFields);
  syncAuthFields();

  const submit = h('button', { class: 'btn primary', type: 'submit' }, editing ? '保存' : '添加面板');
  const cancel = h('button', { class: 'btn', type: 'button', onclick: closeModal }, '取消');

  const form = h(
    'form',
    { class: 'modal-body', novalidate: false },
    h(
      'div',
      { class: 'form-grid' },
      field('面板名称', nameInput, { required: true }),
      field('面板地址', urlInput, { required: true }),
      modeCards,
      subBaseField,
      field('认证方式', authSelect),
      field('地区 / 标签', regionInput),
      authFields,
      field('备注', noteInput, { full: true }),
      h(
        'div',
        { class: 'field full' },
        h('label', { class: 'check' }, enabledInput, '启用（参与自动同步与统一操作）'),
        h('label', { class: 'check' }, testAfterInput, '保存后测试连接'),
      ),
      h(
        'p',
        { class: 'muted small full' },
        '面板凭据会使用插件配置中的“凭据加密密钥”加密保存，不会回显。内网地址需要插件拥有访问内网权限；自签 HTTPS 证书不受支持。远程订阅的内容由 Subdeck 自行获取，新鲜度取决于 Subdeck 的缓存策略，插件不承诺实时。',
      ),
    ),
    h('div', { class: 'modal-foot' }, cancel, submit),
  );

  const { setError } = showModal({
    title: editing ? '编辑面板' : '添加面板',
    subtitle: '支持多个 3x-ui 面板；凭据加密保存在插件存储中。',
    wide: true,
    content: form,
  });
  syncModeFields();

  form.addEventListener('submit', async (event) => {
    event.preventDefault();
    setError('');
    const payload = {
      name: nameInput.value.trim(),
      baseUrl: urlInput.value.trim(),
      subscriptionMode: selectedMode,
      subscriptionBaseUrl: subBaseUrlInput.value.trim(),
      authType: authSelect.value,
      region: regionInput.value.trim(),
      note: noteInput.value.trim(),
      enabled: enabledInput.checked,
    };
    if (authSelect.value === 'token') {
      if (tokenInput.value.trim()) payload.apiToken = tokenInput.value.trim();
    } else {
      if (usernameInput.value.trim()) payload.username = usernameInput.value.trim();
      if (passwordInput.value) payload.password = passwordInput.value;
    }
    setDisabled(submit, true, '保存中…');
    try {
      const saved = editing
        ? await api('PUT', `/panels/${panel.id}`, payload)
        : await api('POST', '/panels', payload);
      const remoteWithoutBase = payload.subscriptionMode === 'remote' && !payload.subscriptionBaseUrl;
      if (remoteWithoutBase) {
        showToast(
          `${editing ? '面板已更新' : '面板已添加'}，但未填写订阅内容地址，无法建立远程订阅映射`,
          'warn',
        );
      } else if (testAfterInput.checked && saved?.id) {
        try {
          const tested = await api('POST', `/panels/${saved.id}/test`, {});
          showToast(
            `已保存并连接成功（${tested.version ? `v${tested.version}` : '版本未知'}，${tested.flavor === 'v3' ? '3.x' : '旧版'} API）`,
            'success',
          );
        } catch (err) {
          showToast(`已保存，但测试连接失败：${formatApiError(err)}`, 'error');
        }
      } else {
        showToast(editing ? '面板已更新' : '面板已添加', 'success');
      }
      closeModal();
      await loadAll({ silent: true });
    } catch (err) {
      setError(formatApiError(err));
      setDisabled(submit, false);
    }
  });
}

// ---------- 客户端弹窗 ----------

async function openClientModal(mode, client = null) {
  const editing = mode === 'edit';
  if (!editing && state.panels.length === 0) {
    showToast('请先添加 3x-ui 面板', 'error');
    return;
  }
  const initialPanelId = client?.panelId || state.filters.clientPanel || state.panels[0]?.id || '';
  const panelSelect = h(
    'select',
    { class: 'select', required: true },
    state.panels.map((panel) => option(panel.id, `${panel.name} · ${panel.baseUrl}`)),
  );
  panelSelect.value = initialPanelId;
  panelSelect.disabled = editing;
  const emailInput = h('input', {
    class: 'input',
    value: client?.email || '',
    required: true,
    maxlength: 100,
    placeholder: '如：alice@example.com 或 user1',
  });
  if (editing) emailInput.readOnly = true;
  const quotaInput = h('input', {
    class: 'input',
    type: 'number',
    min: '0',
    step: '0.1',
    value: editing ? gbFromBytes(client.totalBytes) : '',
    placeholder: '0 或留空表示不限',
  });
  const expiryInput = h('input', {
    class: 'input',
    type: 'datetime-local',
    value: editing ? toLocalDatetime(client.expiryTime) : '',
  });
  const limitIpInput = h('input', {
    class: 'input',
    type: 'number',
    min: '0',
    step: '1',
    value: editing && client.limitIp ? String(client.limitIp) : '',
    placeholder: '0 表示不限',
  });
  const resetInput = h('input', {
    class: 'input',
    type: 'number',
    min: '0',
    step: '1',
    value: editing && client.reset ? String(client.reset) : '',
    placeholder: '如 30（天，0 关闭）',
  });
  const resetDayInput = h('input', {
    class: 'input',
    type: 'number',
    min: '0',
    max: '31',
    step: '1',
    value: editing && client.resetDay ? String(client.resetDay) : '',
    placeholder: '1–31（每月续期日）',
  });
  const enableInput = h('input', { type: 'checkbox', checked: client ? client.enable !== false : true });
  const subNameInput = h('input', {
    class: 'input',
    maxlength: 100,
    placeholder: '留空自动命名：面板名-客户端名',
  });
  const createSubInput = h('input', {
    type: 'checkbox',
    checked: state.meta?.config?.autoCreateSubscription !== false,
  });

  const selected = new Set(client?.inboundIds || []);
  const nodePicker = h('div', { class: 'node-picker' }, h('div', { class: 'muted small', text: '正在加载节点…' }));
  let loadedNodes = [];

  function renderPicker() {
    if (!loadedNodes.length) {
      nodePicker.replaceChildren(
        h('div', { class: 'muted small', text: '该面板暂无节点，请先在“节点管理”创建节点。' }),
      );
      return;
    }
    nodePicker.replaceChildren(
      ...loadedNodes.map((node) => {
        const active = selected.has(node.inboundId);
        return h(
          'button',
          {
            class: 'pick-card',
            type: 'button',
            'aria-pressed': String(active),
            onclick: () => {
              if (selected.has(node.inboundId)) selected.delete(node.inboundId);
              else selected.add(node.inboundId);
              renderPicker();
            },
          },
          h(
            'span',
            {},
            nodeProtocolBadge(node),
            ' ',
            h('strong', { text: node.remark || `节点 #${node.inboundId}` }),
            h('span', { class: 'muted small', text: ` · 端口 ${node.port}` }),
          ),
          h('span', { class: 'muted small', text: active ? '已选择' : node.enable ? '点击选择' : '已停用' }),
        );
      }),
    );
  }

  async function loadNodes() {
    const panelId = panelSelect.value;
    if (!panelId) {
      loadedNodes = [];
      renderPicker();
      return;
    }
    nodePicker.replaceChildren(h('div', { class: 'muted small', text: '正在加载节点…' }));
    try {
      const result = await api('GET', `/nodes?panelId=${encodeURIComponent(panelId)}`);
      loadedNodes = result.items || [];
      if (!editing && state.modal) {
        // 创建模式下切换面板时清空已选节点
      }
      renderPicker();
    } catch (err) {
      nodePicker.replaceChildren(h('div', { class: 'form-error', text: err.message }));
    }
  }

  if (!editing) {
    panelSelect.addEventListener('change', () => {
      selected.clear();
      void loadNodes();
    });
  }

  const submit = h('button', { class: 'btn primary', type: 'submit' }, editing ? '保存修改' : '创建并同步');
  const cancel = h('button', { class: 'btn', type: 'button', onclick: closeModal }, '取消');

  const form = h(
    'form',
    { class: 'modal-body' },
    h(
      'div',
      { class: 'form-grid' },
      field('所属面板', panelSelect),
      field('客户端名称 / email', emailInput, { required: true }),
      field('绑定节点（可多选）', nodePicker, { full: true, help: '一个客户端绑定多个节点时，对应订阅会包含多个节点。' }),
      field('流量额度（GB）', quotaInput, { help: '3x-ui 按 up + down 统计单段流量；VPS 双向计费约按 2 倍换算。' }),
      field('到期时间', expiryInput, { help: '留空表示永不过期；按本地时间填写。' }),
      field('并发 IP 限制', limitIpInput),
      field('重置周期（天）', resetInput),
      field('每月重置日', resetDayInput),
    ),
    editing
      ? h('div', { class: 'field full' }, h('label', { class: 'check' }, enableInput, '启用客户端'))
      : h(
          'div',
          { class: 'form-grid' },
          field('Subdeck 订阅名（可选）', subNameInput, { full: true, help: '创建后不可修改' }),
          h(
            'div',
            { class: 'field full' },
            h('label', { class: 'check' }, createSubInput, '创建后在 Subdeck 建立对应订阅映射'),
            h('span', { class: 'help map-mode-help', text: '' }),
          ),
        ),
    h('div', { class: 'modal-foot' }, cancel, submit),
  );

  const { setError } = showModal({
    title: editing ? '编辑客户端' : '添加客户端',
    subtitle: editing ? `在 3x-ui 面板中更新客户端 ${client.email} 并同步缓存` : '在 3x-ui 面板中创建客户端并绑定节点',
    wide: true,
    content: form,
  });
  const syncCreateSubHelp = () => {
    const helpNode = form.querySelector('.map-mode-help');
    if (!helpNode) return;
    const selectedPanel = state.panels.find((item) => item.id === panelSelect.value);
    const remoteNoBase =
      selectedPanel
      && panelModeOf(selectedPanel) === 'remote'
      && !(selectedPanel.subscriptionBaseUrl || '').trim();
    if (remoteNoBase) {
      helpNode.textContent = '该面板未配置订阅内容地址，将无法建立映射';
      helpNode.classList.add('warn');
    } else {
      helpNode.textContent = '创建后自动建立订阅映射';
      helpNode.classList.remove('warn');
    }
  };
  syncCreateSubHelp();
  if (!editing) {
    panelSelect.addEventListener('change', syncCreateSubHelp);
  }
  void loadNodes();

  form.addEventListener('submit', async (event) => {
    event.preventDefault();
    setError('');
    if (selected.size === 0) {
      setError('请至少绑定一个节点');
      return;
    }
    const payload = {
      inboundIds: [...selected].sort((a, b) => a - b),
      totalGb: quotaInput.value === '' ? 0 : numOrZero(quotaInput.value),
      expiryTime: expiryInput.value ? new Date(expiryInput.value).getTime() : 0,
      limitIp: numOrZero(limitIpInput.value),
      reset: numOrZero(resetInput.value),
      resetDay: numOrZero(resetDayInput.value),
    };
    if (editing) {
      payload.enable = enableInput.checked;
    } else {
      payload.panelId = panelSelect.value;
      payload.email = emailInput.value.trim();
      payload.createSubscription = createSubInput.checked;
      if (subNameInput.value.trim()) payload.subscriptionName = subNameInput.value.trim();
    }
    setDisabled(submit, true, '提交中…');
    try {
      const result = editing
        ? await api('PUT', `/clients/${client.panelId}/${client.emailKey}`, payload)
        : await api('POST', '/clients', payload);
      const notes = [];
      if (result.syncWarning) notes.push(`同步告警：${result.syncWarning}`);
      if (result.mappingError) notes.push(`订阅映射失败：${result.mappingError}`);
      if (notes.length) showToast(notes.join('；'), 'error');
      else if ((result.mapping || result.client?.mapping) && result.contentSynced === false && result.contentError) {
        const mappingMode = mappingModeOf(result.mapping || result.client.mapping);
        const reasonText = result.contentError.message;
        showToast(
          mappingMode === 'remote'
            ? `${editing ? '客户端已更新' : '客户端已创建'}，但订阅刷新请求失败：${reasonText}`
            : `${editing ? '客户端已更新' : '客户端已创建'}，但订阅内容未同步：${reasonText}`,
          'warn',
        );
      } else {
        showToast(editing ? '客户端已更新' : '客户端已创建并同步', 'success');
      }
      closeModal();
      await loadAll({ silent: true });
    } catch (err) {
      setError(formatApiError(err));
      setDisabled(submit, false);
    }
  });
}

// ---------- 节点弹窗 ----------

function openNodeModal(mode, node = null, presetPanelId = undefined) {
  const editing = mode === 'edit';
  if (!editing && state.panels.length === 0) {
    showToast('请先添加 3x-ui 面板', 'error');
    return;
  }
  const panelSelect = h(
    'select',
    { class: 'select', required: true },
    state.panels.map((panel) => option(panel.id, `${panel.name} · ${panel.baseUrl}`)),
  );
  panelSelect.value = node?.panelId || presetPanelId || state.filters.nodePanel || state.panels[0]?.id || '';
  panelSelect.disabled = editing;

  let nodeType = node?.nodeType || 'vless-reality';
  if (nodeType !== 'vless-reality' && nodeType !== 'hysteria2') nodeType = node?.nodeType || 'other';
  const typeLabel = nodeProtocolBadge(node || { nodeType });

  const typeButtons = h(
    'div',
    { class: 'radio-cards full' },
    [
      ['vless-reality', 'VLESS + Reality', 'TCP + Reality，默认 xtls-rprx-vision'],
      ['hysteria2', 'Hysteria2', 'UDP / TLS，需要面板侧证书路径'],
    ].map(([value, title, hint]) =>
      h(
        'button',
        {
          class: 'pick-card',
          type: 'button',
          'aria-pressed': String(nodeType === value),
          onclick: () => {
            nodeType = value;
            for (const button of typeButtons.querySelectorAll('button')) {
              const active = button.dataset.type === value;
              button.setAttribute('aria-pressed', String(active));
              const marker = button.querySelector('.pick-marker');
              if (marker) marker.textContent = active ? '已选择' : '';
            }
            syncTypeFields();
          },
          'data-type': value,
        },
        h('span', {}, h('strong', { text: title }), h('div', { class: 'muted small', text: hint })),
        h('span', { class: 'muted small pick-marker', text: nodeType === value ? '已选择' : '' }),
      ),
    ),
  );

  const remarkInput = h('input', {
    class: 'input',
    required: true,
    maxlength: 60,
    value: node?.remark || '',
    placeholder: '如：VLESS-443 / HY2-8443',
  });
  const portInput = h('input', {
    class: 'input',
    type: 'number',
    required: true,
    min: '1',
    max: '65535',
    value: node?.port ? String(node.port) : '',
    placeholder: '如 443 / 8443',
  });
  const sniInput = h('input', {
    class: 'input',
    required: true,
    maxlength: 253,
    value: node?.sni || '',
    placeholder: '如 www.microsoft.com / hy.example.com',
  });
  const flowInput = h('input', { class: 'input', value: 'xtls-rprx-vision', placeholder: 'xtls-rprx-vision' });
  const fingerprintInput = h('input', {
    class: 'input',
    value: editing ? '' : 'chrome',
    placeholder: editing ? '留空保持当前' : 'chrome',
  });
  const publicKeyInput = h('input', {
    class: 'input mono',
    placeholder: editing ? '留空保持不变' : '留空自动生成 X25519 公钥',
  });
  const privateKeyInput = h('input', {
    class: 'input mono',
    type: 'password',
    autocomplete: 'off',
    placeholder: editing ? '留空保持不变' : '留空自动生成 X25519 私钥',
  });
  const shortIdInput = h('input', {
    class: 'input mono',
    placeholder: editing ? '留空保持不变' : '留空自动生成（2–16 位十六进制）',
  });
  const tlsCertInput = h('input', {
    class: 'input mono',
    placeholder: editing ? '留空保持不变' : '面板服务器证书路径，如 /root/cert/fullchain.pem',
  });
  const tlsKeyInput = h('input', {
    class: 'input mono',
    placeholder: editing ? '留空保持不变' : '面板服务器私钥路径，如 /root/cert/privkey.pem',
  });
  const forceInput = h('input', { type: 'checkbox' });

  const vlessFields = h(
    'div',
    { class: 'form-grid full' },
    editing ? null : field('Flow', flowInput),
    field('Fingerprint', fingerprintInput),
    field('Reality Public Key', publicKeyInput, { help: editing ? '留空保留当前值' : '留空自动生成' }),
    field('Reality Private Key', privateKeyInput, { help: '私钥只在创建/提交时发往面板，不会回显或保存到页面。' }),
    field('Short ID', shortIdInput, { full: false }),
  );
  const hysteriaFields = h(
    'div',
    { class: 'form-grid full' },
    field('TLS 证书路径（面板服务器）', tlsCertInput, { full: true }),
    field('TLS 私钥路径（面板服务器）', tlsKeyInput, { full: true }),
    h(
      'p',
      { class: 'muted small full' },
      'Hysteria2 需要 3x-ui 面板所在服务器可用的证书与私钥路径；留空时由面板配置校验，失败会返回可读错误。',
    ),
  );
  const typeSpecific = h('div', { class: 'form-grid full' }, vlessFields, hysteriaFields);
  function syncTypeFields() {
    vlessFields.hidden = nodeType !== 'vless-reality';
    hysteriaFields.hidden = nodeType !== 'hysteria2';
    typeSpecific.hidden = nodeType === 'other';
  }
  syncTypeFields();

  const submit = h('button', { class: 'btn primary', type: 'submit' }, editing ? '保存修改' : '创建节点');
  const cancel = h('button', { class: 'btn', type: 'button', onclick: closeModal }, '取消');

  const form = h(
    'form',
    { class: 'modal-body' },
    h(
      'div',
      { class: 'form-grid' },
      field('所属面板', panelSelect),
      editing
        ? field('节点类型', h('div', {}, typeLabel))
        : field('节点类型', typeButtons, { full: true }),
      field('节点名称', remarkInput),
      field('监听端口', portInput),
      field('SNI / 伪装域名', sniInput, { full: true }),
      editing ? null : typeSpecific,
      h(
        'div',
        { class: 'field full' },
        h('label', { class: 'check' }, forceInput, '端口冲突时强制继续（谨慎使用）'),
        editing ? h('span', { class: 'help', text: '编辑节点不会改变节点类型；Reality 密钥与证书留空表示保持原值。' }) : null,
      ),
    ),
    h('div', { class: 'modal-foot' }, cancel, submit),
  );

  const { setError } = showModal({
    title: editing ? '编辑节点' : '创建节点',
    subtitle: '节点即 3x-ui inbound；绑定客户端后才会进入对应订阅。',
    wide: true,
    content: form,
  });

  form.addEventListener('submit', async (event) => {
    event.preventDefault();
    setError('');
    const payload = {
      remark: remarkInput.value.trim(),
      port: Number(portInput.value),
      sni: sniInput.value.trim(),
      force: forceInput.checked,
    };
    if (editing) {
      if (nodeType === 'vless-reality') {
        if (publicKeyInput.value.trim()) payload.publicKey = publicKeyInput.value.trim();
        if (privateKeyInput.value.trim()) payload.privateKey = privateKeyInput.value.trim();
        if (shortIdInput.value.trim()) payload.shortId = shortIdInput.value.trim();
        if (fingerprintInput.value.trim()) payload.fingerprint = fingerprintInput.value.trim();
      }
      if (nodeType === 'hysteria2') {
        if (tlsCertInput.value.trim() || tlsKeyInput.value.trim()) {
          payload.tlsCert = tlsCertInput.value.trim();
          payload.tlsKey = tlsKeyInput.value.trim();
        }
      }
    } else {
      payload.panelId = panelSelect.value;
      payload.type = nodeType;
      if (nodeType === 'vless-reality') {
        payload.flow = flowInput.value.trim();
        payload.fingerprint = fingerprintInput.value.trim();
        if (publicKeyInput.value.trim()) payload.publicKey = publicKeyInput.value.trim();
        if (privateKeyInput.value.trim()) payload.privateKey = privateKeyInput.value.trim();
        if (shortIdInput.value.trim()) payload.shortId = shortIdInput.value.trim();
      } else if (nodeType === 'hysteria2') {
        if (tlsCertInput.value.trim()) payload.tlsCert = tlsCertInput.value.trim();
        if (tlsKeyInput.value.trim()) payload.tlsKey = tlsKeyInput.value.trim();
      }
    }
    setDisabled(submit, true, '提交中…');
    try {
      const result = editing
        ? await api('PUT', `/nodes/${node.panelId}/${node.inboundId}`, payload)
        : await api('POST', '/nodes', payload);
      if (result.syncWarning) showToast(`已提交，但刷新缓存失败：${result.syncWarning}`, 'error');
      else showToast(editing ? '节点已更新' : '节点已创建', 'success');
      closeModal();
      await loadAll({ silent: true });
    } catch (err) {
      setError(formatApiError(err));
      setDisabled(submit, false);
    }
  });
}

// ---------- 节点绑定客户端弹窗 ----------

async function openBindModal(node) {
  const listBox = h('div', { class: 'node-picker' }, h('div', { class: 'muted small', text: '正在加载客户端…' }));
  const submit = h('button', { class: 'btn primary', type: 'submit' }, '保存绑定');
  const cancel = h('button', { class: 'btn', type: 'button', onclick: closeModal }, '取消');
  const form = h('form', { class: 'modal-body' }, listBox, h('div', { class: 'modal-foot' }, cancel, submit));
  const { setError } = showModal({
    title: '绑定客户端',
    subtitle: `节点「${node.remark || `#${node.inboundId}`}」· ${node.protocolLabel} · 端口 ${node.port}`,
    wide: true,
    content: form,
  });

  let clients = [];
  const desired = new Map();
  try {
    const result = await api('GET', `/clients?panelId=${encodeURIComponent(node.panelId)}`);
    clients = (result.items || []).filter((client) => client.syncStatus !== 'orphaned');
    if (clients.length === 0) {
      listBox.replaceChildren(
        h('div', { class: 'muted small', text: '该面板暂无客户端，请先在“客户端与订阅”中添加客户端。' }),
      );
    } else {
      listBox.replaceChildren(
        ...clients.map((client) => {
          const bound = (client.inboundIds || []).includes(node.inboundId);
          desired.set(client.emailKey, bound);
          const check = h('input', { type: 'checkbox', checked: bound });
          check.addEventListener('change', () => desired.set(client.emailKey, check.checked));
          const nodeNames = (client.nodes || []).map((item) => item.remark || `#${item.inboundId}`).join('、') || '无';
          return h(
            'label',
            { class: 'pick-card', style: 'cursor:pointer' },
            h(
              'span',
              {},
              h('strong', { text: client.email }),
              h('div', { class: 'muted small', text: `当前节点：${nodeNames}` }),
            ),
            check,
          );
        }),
      );
    }
  } catch (err) {
    listBox.replaceChildren(h('div', { class: 'form-error', text: err.message }));
  }

  form.addEventListener('submit', async (event) => {
    event.preventDefault();
    setError('');
    const changes = [];
    for (const client of clients) {
      const want = desired.get(client.emailKey) === true;
      const had = (client.inboundIds || []).includes(node.inboundId);
      if (want === had) continue;
      const next = new Set(client.inboundIds || []);
      if (want) next.add(node.inboundId);
      else next.delete(node.inboundId);
      if (next.size === 0) {
        setError(`客户端 ${client.email} 至少需要保留一个绑定节点`);
        return;
      }
      changes.push({ client, inboundIds: [...next].sort((a, b) => a - b) });
    }
    if (changes.length === 0) {
      closeModal();
      return;
    }
    setDisabled(submit, true, '保存中…');
    const errors = [];
    let contentIssue = null;
    for (const change of changes) {
      try {
        const result = await api('PUT', `/clients/${change.client.panelId}/${change.client.emailKey}`, {
          inboundIds: change.inboundIds,
        });
        if ((result.mapping || result.client?.mapping) && result.contentSynced === false && result.contentError) {
          contentIssue = {
            ...result.contentError,
            message:
              mappingModeOf(result.mapping || result.client.mapping) === 'remote'
                ? `订阅刷新请求失败：${result.contentError.message}`
                : result.contentError.message,
          };
        }
      } catch (err) {
        errors.push(`${change.client.email}：${err.message}`);
      }
    }
    if (errors.length) {
      setError(errors.join('\n'));
      setDisabled(submit, false);
      return;
    }
    if (contentIssue) {
      showToast(`节点绑定已更新，但订阅内容未同步：${contentIssue.message}`, 'warn');
    } else {
      showToast('节点绑定已更新', 'success');
    }
    closeModal();
    await loadAll({ silent: true });
  });
}

// ---------- 事件与启动 ----------

els.tabs.forEach((tab) => {
  tab.addEventListener('click', () => {
    state.tab = tab.dataset.tab;
    render();
  });
});

els.addPanel.addEventListener('click', () => openPanelModal());

els.syncAll.addEventListener('click', () => {
  void runAction('sync-all', async () => {
    const result = await api('POST', '/sync', {});
    const failed = (result.results || []).filter((item) => !item.ok);
    if (failed.length) {
      showToast(
        `同步完成：成功 ${result.synced}，失败 ${result.failed}（${failed[0].name}：${failed[0].error?.message || '失败'}）`,
        'error',
      );
    } else {
      showToast(`同步完成：成功 ${result.synced} 个面板`, 'success');
    }
  });
});

document.addEventListener('keydown', (event) => {
  if (event.key === 'Escape' && state.modal) closeModal();
});

const params = new URLSearchParams(location.search);
setTheme(params.get('theme') || 'dark');
render();
// 4.26.0 握手：load 后发 ready（携带 URL nonce）；sessionKey 由 subdeck:init 交付后发 token-request。
if (document.readyState === 'complete') sendReady();
else window.addEventListener('load', sendReady);
void loadAll();

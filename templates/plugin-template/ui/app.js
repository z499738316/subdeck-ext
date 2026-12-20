/* 示例插件页面脚本：postMessage 握手 + 短期 token + /plugin-api 调用。 */
const PLUGIN_ID = '<plugin-id>';
const els = {
  loading: document.getElementById('loading'),
  error: document.getElementById('error'),
  errorText: document.getElementById('error-text'),
  content: document.getElementById('content'),
  health: document.getElementById('health'),
  refresh: document.getElementById('refresh'),
  retry: document.getElementById('retry'),
};

let token = null; // 仅内存保存，禁止写入浏览器持久存储/URL/日志
let loading = false;

function setTheme(theme) {
  document.documentElement.dataset.theme = theme === 'light' ? 'light' : 'dark';
}

function show(state) {
  els.loading.hidden = state !== 'loading';
  els.error.hidden = state !== 'error';
  els.content.hidden = state !== 'content';
}

function requestToken() {
  window.parent.postMessage({ source: 'plugin', type: 'subdeck:token-request' }, '*');
}

async function api(method, path, body) {
  const headers = { authorization: `Bearer ${token}` };
  if (body !== undefined) headers['content-type'] = 'application/json';
  const res = await fetch(`/plugin-api/${PLUGIN_ID}${path}`, {
    method,
    headers,
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data?.error?.message || `请求失败 (${res.status})`);
  return data;
}

async function load() {
  if (loading) return;
  if (!token) {
    show('loading');
    requestToken();
    return;
  }
  loading = true;
  show('loading');
  try {
    const data = await api('GET', '/health');
    els.health.textContent = JSON.stringify(data);
    show('content');
  } catch (err) {
    els.errorText.textContent = err instanceof Error ? err.message : '加载失败';
    show('error');
  } finally {
    loading = false;
  }
}

window.addEventListener('message', (event) => {
  const data = event.data;
  if (!data || data.source !== 'subdeck') return;
  if (data.type === 'subdeck:init') {
    setTheme(data.payload?.theme);
  } else if (data.type === 'subdeck:theme') {
    setTheme(data.payload?.theme);
  } else if (data.type === 'subdeck:token') {
    token = data.payload?.token || null;
    void load();
  }
});

els.refresh.addEventListener('click', () => void load());
els.retry.addEventListener('click', () => void load());

const params = new URLSearchParams(location.search);
setTheme(params.get('theme') || 'dark');
show('loading');
window.parent.postMessage({ source: 'plugin', type: 'subdeck:ready' }, '*');
requestToken();

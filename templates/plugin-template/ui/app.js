/* 示例插件页面脚本：宿主 4.26 契约握手（nonce + 文档级 sessionKey + load 后 ready）+ 短期 token + /plugin-api 调用。 */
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

// ---------- 宿主握手与 token（nonce 只读自 URL query；sessionKey 只经 postMessage 获取）----------
// 两者与 token 都只存内存，不写 URL/存储/日志。ready 必须在文档 load 事件后发送（DOM 解析阶段的 ready 被宿主忽略）。
const handshake = {
  nonce: new URLSearchParams(location.search).get('nonce') || '',
  sessionKey: '',
};

let token = null; // 仅内存保存，禁止写入浏览器持久存储/URL/日志
let loading = false;
let readySent = false;
let lastTokenRequest = 0;

function setTheme(theme) {
  document.documentElement.dataset.theme = theme === 'light' ? 'light' : 'dark';
}

function show(state) {
  els.loading.hidden = state !== 'loading';
  els.error.hidden = state !== 'error';
  els.content.hidden = state !== 'content';
}

function sendReady() {
  if (readySent || !handshake.nonce) return;
  readySent = true;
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

function waitForSessionKey(timeoutMs = 8000) {
  if (handshake.sessionKey) return Promise.resolve();
  return new Promise((resolve, reject) => {
    setTimeout(() => reject(new Error('宿主握手未完成，请重新打开插件页面')), timeoutMs).unref?.();
  });
}

function getToken() {
  if (token) return Promise.resolve(token);
  return (async () => {
    await waitForSessionKey();
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('获取宿主令牌超时，请重试')), 8000);
      tokenWaiters.push((value) => {
        clearTimeout(timer);
        resolve(value);
      });
    });
  })();
}

const tokenWaiters = [];

function receiveToken(value) {
  if (typeof value !== 'string' || !value) return;
  token = value;
  const waiters = tokenWaiters.splice(0, tokenWaiters.length);
  for (const waiter of waiters) waiter(token);
}

async function api(method, path, body, attempt = 0) {
  const current = await getToken();
  const headers = { authorization: `Bearer ${current}` };
  if (body !== undefined) headers['content-type'] = 'application/json';
  const res = await fetch(`/plugin-api/${PLUGIN_ID}${path}`, {
    method,
    headers,
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  if (res.status === 401 && attempt === 0) {
    token = null;
    requestToken(true);
    return api(method, path, body, 1);
  }
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data?.error?.message || `请求失败 (${res.status})`);
  return data;
}

async function load() {
  if (loading) return;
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
  // 只接受宿主父窗口的消息：忽略同页其它框架投递的伪造 init/token。
  if (event.source !== window.parent) return;
  const data = event.data;
  if (!data || data.source !== 'subdeck') return;
  if (data.type === 'subdeck:init') {
    setTheme(data.payload?.theme);
    const sessionKey = data.payload?.sessionKey;
    if (typeof sessionKey === 'string' && sessionKey && !handshake.sessionKey) {
      handshake.sessionKey = sessionKey;
      requestToken(true);
    }
  } else if (data.type === 'subdeck:theme') {
    setTheme(data.payload?.theme);
  } else if (data.type === 'subdeck:token') {
    receiveToken(data.payload?.token);
  }
});

els.refresh.addEventListener('click', () => void load());
els.retry.addEventListener('click', () => void load());

const params = new URLSearchParams(location.search);
setTheme(params.get('theme') || 'dark');
show('loading');
// 4.26 握手：load 后发 ready（携带 URL nonce）；sessionKey 由 subdeck:init 交付后发 token-request。
if (document.readyState === 'complete') sendReady();
else window.addEventListener('load', sendReady);

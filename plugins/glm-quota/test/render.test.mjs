/* 页面渲染运行时冒烟（node:vm + 极简 DOM 桩，零依赖、不访问外网）：
 * 弥补 test-plan 未覆盖点 3/4 —— app.js 在 Node 中真实执行一遍：握手、token、四态渲染、节流冷却、
 * 区块级降级与过期条、归零刷新判定、上游字符串纯文本渲染。真实视口 / 主题效果仍由安装冒烟截图核对。
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import vm from 'node:vm';

const pluginRoot = path.resolve(import.meta.dirname, '..');
const html = fs.readFileSync(path.join(pluginRoot, 'ui/index.html'), 'utf8');

/* ---------- 极简 DOM 桩 ---------- */
class TextNode {
  constructor(text) {
    this.text = String(text);
  }
  get textContent() {
    return this.text;
  }
  set textContent(value) {
    this.text = String(value);
  }
}

const VOID_TAGS = new Set(['meta', 'link', 'br', 'hr', 'img', 'input', 'path', 'source']);

class Element {
  constructor(doc, tag) {
    this.ownerDocument = doc;
    this.tagName = tag.toUpperCase();
    this.children = [];
    this.parentNode = null;
    this.attrs = {};
    this.dataset = {};
    this.style = {};
    this.listeners = {};
    this.hidden = false;
    this.disabled = false;
    this.className = '';
  }
  append(...nodes) {
    for (let node of nodes) {
      if (typeof node === 'string' || typeof node === 'number') node = new TextNode(node);
      if (!node) continue;
      node.parentNode = this;
      this.children.push(node);
    }
  }
  appendChild(node) {
    this.append(node);
    return node;
  }
  removeChild(node) {
    this.children = this.children.filter((child) => child !== node);
    return node;
  }
  get firstChild() {
    return this.children[0] ?? null;
  }
  get textContent() {
    return this.children.map((child) => child.textContent).join('');
  }
  set textContent(value) {
    this.children = value === '' ? [] : [new TextNode(value)];
  }
  setAttribute(name, value) {
    this.attrs[name] = String(value);
    if (name === 'id') this.ownerDocument._byId.set(String(value), this); // 动态元素也可被 getElementById 找到
  }
  getAttribute(name) {
    return Object.hasOwn(this.attrs, name) ? this.attrs[name] : null;
  }
  removeAttribute(name) {
    delete this.attrs[name];
  }
  addEventListener(type, handler) {
    (this.listeners[type] ||= []).push(handler);
  }
  dispatch(type, event = {}) {
    for (const handler of this.listeners[type] ?? []) handler(event);
  }
  get classList() {
    const self = this;
    const set = () => new Set(self.className.split(/\s+/).filter(Boolean));
    return {
      toggle(name, force) {
        const names = set();
        const on = force === undefined ? !names.has(name) : Boolean(force);
        if (on) names.add(name);
        else names.delete(name);
        self.className = [...names].join(' ');
        return on;
      },
      add: (name) => {
        const names = set();
        names.add(name);
        self.className = [...names].join(' ');
      },
      remove: (name) => {
        const names = set();
        names.delete(name);
        self.className = [...names].join(' ');
      },
      contains: (name) => set().has(name),
    };
  }
  focus() {
    this.ownerDocument.activeElement = this;
  }
  get id() {
    return this.attrs.id ?? '';
  }
  /** 深度优先收集元素。 */
  queryAll(predicate, out = []) {
    for (const child of this.children) {
      if (child instanceof Element) {
        if (predicate(child)) out.push(child);
        child.queryAll(predicate, out);
      }
    }
    return out;
  }
  /** 近似 innerText：自身及后代的文本拼接。 */
  get innerText() {
    if (this.hidden) return '';
    return this.children.map((child) => (child instanceof Element ? child.innerText : child.textContent)).join(' ');
  }
}

function createDocument() {
  const byId = new Map();
  const doc = {
    _byId: byId,
    readyState: 'loading',
    hidden: false,
    activeElement: null,
    listeners: {},
    documentElement: null,
    body: null,
    createElement(tag) {
      return new Element(doc, tag);
    },
    createTextNode(text) {
      return new TextNode(text);
    },
    getElementById(id) {
      return byId.get(id) ?? null;
    },
    querySelectorAll(selector) {
      assert.equal(selector, '[data-next-reset]');
      return doc.body.queryAll((el) => Object.hasOwn(el.dataset, 'nextReset'));
    },
    addEventListener(type, handler) {
      (doc.listeners[type] ||= []).push(handler);
    },
  };
  doc.documentElement = new Element(doc, 'html');
  // 按 index.html 构建静态骨架（忽略内联脚本与注释）。
  const source = html.replace(/<script\b[^>]*>[\s\S]*?<\/script>/gi, '').replace(/<!--[\s\S]*?-->/g, '');
  const tokenRe = /<([a-zA-Z0-9]+)((?:\s+[^>]*)?)>|<\/([a-zA-Z0-9]+)\s*>|([^<]+)/g;
  const stack = [doc.documentElement];
  let match;
  while ((match = tokenRe.exec(source))) {
    if (match[1]) {
      const element = new Element(doc, match[1]);
      for (const attr of match[2].matchAll(/([a-zA-Z-]+)(?:="([^"]*)")?/g)) {
        const name = attr[1];
        const value = attr[2] ?? '';
        if (name === 'id') byId.set(value, element);
        else if (name === 'class') element.className = value;
        else if (name === 'hidden') element.hidden = true;
        else element.setAttribute(name, value);
      }
      stack.at(-1).append(element);
      if (match[1].toLowerCase() === 'body') doc.body = element;
      if (!VOID_TAGS.has(match[1].toLowerCase())) stack.push(element);
    } else if (match[3]) {
      stack.pop();
    } else if (match[4] && match[4].trim()) {
      stack.at(-1).append(new TextNode(match[4]));
    }
  }
  return doc;
}

/* ---------- 页面运行环境（vm context） ---------- */

function loadPage({ startNow = Date.now() } = {}) {
  const doc = createDocument();
  const posted = [];
  const fetchCalls = [];
  const timers = { timeouts: new Map(), intervals: new Map(), next: 1 };
  let fakeNow = startNow;
  let fetchResponder = async () => ({ status: 200, body: { ok: true, summary: { configured: false }, throttled: false, retryAfterSec: 0 } });
  const window = {
    parent: {
      postMessage(message, target) {
        posted.push({ message, target });
      },
    },
    listeners: {},
    addEventListener(type, handler) {
      (window.listeners[type] ||= []).push(handler);
    },
  };
  const location = { search: '?nonce=nonce-0001&theme=light' };
  class FakeDate extends Date {
    static now() {
      return fakeNow;
    }
  }
  const formatSrc = fs.readFileSync(path.join(pluginRoot, 'ui/format.js'), 'utf8').replace(/^export /gm, '');
  const appSrc = fs
    .readFileSync(path.join(pluginRoot, 'ui/app.js'), 'utf8')
    .replace(/import\s*\{[^}]*\}\s*from\s*'\.\/format\.js';/, '');
  assert.doesNotMatch(appSrc, /^\s*import\s/m); // transform 后不得残留 import
  const sandbox = {
    document: doc,
    window,
    location,
    URLSearchParams,
    Date: FakeDate,
    fetch: async (url, init) => {
      fetchCalls.push({ url, init });
      const raw = await fetchResponder(url, init);
      // responder 可返回完整响应 { status, body }，或直接返回 body（视为 200）。
      const response = Object.hasOwn(raw, 'status') ? raw : { status: 200, body: raw };
      return { status: response.status, ok: response.status >= 200 && response.status < 300, json: async () => response.body };
    },
    setTimeout: (fn, ms) => {
      const id = timers.next++;
      timers.timeouts.set(id, { fn, ms });
      return id;
    },
    clearTimeout: (id) => timers.timeouts.delete(id),
    setInterval: (fn, ms) => {
      const id = timers.next++;
      timers.intervals.set(id, { fn, ms });
      return id;
    },
    clearInterval: (id) => timers.intervals.delete(id),
  };
  const api = vm.runInNewContext(
    `(function () {\n${formatSrc}\n${appSrc}\nreturn { state, doRefresh, render, updateCountdowns, checkZeroRefresh, uniformTotalFailure, handshake: () => ({ nonce: handshake.nonce, hasSessionKey: Boolean(handshake.sessionKey) }) };\n})()`,
    sandbox,
    { filename: 'ui/app.js (vm)' },
  );
  const flush = async (rounds = 6) => {
    for (let i = 0; i < rounds; i += 1) await new Promise((resolve) => setImmediate(resolve));
  };
  const message = (data, source = window.parent) => {
    for (const handler of window.listeners.message ?? []) handler({ source, data });
  };
  const text = (id) => doc.getElementById(id)?.innerText ?? null;
  const visible = (id) => {
    const element = doc.getElementById(id);
    return Boolean(element) && !element.hidden;
  };
  return {
    doc, posted, fetchCalls, timers, api, flush, message, text, visible,
    fireLoad: () => {
      doc.readyState = 'complete';
      for (const handler of window.listeners.load ?? []) handler();
    },
    setResponder: (fn) => { fetchResponder = fn; },
    advance: (ms) => { fakeNow += ms; },
    now: () => fakeNow,
    /** 完成握手并投递 token。 */
    async handshake() {
      doc.readyState = 'complete';
      for (const handler of window.listeners.load ?? []) handler();
      message({ source: 'subdeck', type: 'subdeck:init', payload: { theme: 'dark', sessionKey: 'sk-0001' } });
      await flush(2); // 宿主收到 token-request 后才下发 token（至少一次 postMessage 往返）
      message({ source: 'subdeck', type: 'subdeck:token', payload: { token: 'tok-0001' } });
      await flush();
    },
  };
}

function okSummary(overrides = {}) {
  const now = overrides.__now ?? Date.now();
  return {
    ok: true,
    throttled: false,
    retryAfterSec: 0,
    updatedAt: now,
    summary: {
      configured: true,
      region: 'cn',
      regionLabel: '智谱国内',
      autoRefreshSec: 300,
      level: 'Pro',
      expiry: { available: false, message: '智谱用量接口未提供订阅到期时间，请以智谱控制台为准' },
      window: { start: now - 86_400_000, end: now },
      updatedAt: now,
      blocks: {
        quota: {
          state: 'ok',
          updatedAt: now,
          limits: [
            { id: '5h', remaining: 87.3, used: 12.7, usedAmount: 120, total: null, unit: '万tokens', nextResetAt: now + 2 * 3_600_000 + 13 * 60_000, usageDetails: [] },
            { id: 'week', remaining: 19.9, used: 80.1, usedAmount: null, total: null, unit: null, nextResetAt: now + 3 * 86_400_000, usageDetails: [] },
            { id: 'mcp', remaining: 0, used: 100, usedAmount: null, total: null, unit: null, nextResetAt: null, usageDetails: [{ name: 'web_search', value: 3, unit: '次' }] },
          ],
        },
        model: { state: 'ok', updatedAt: now, totalTokens: 45_230_190, totalCalls: 1286, models: [{ name: 'glm-4.6', tokens: 31_204_118, calls: 842 }] },
        tool: { state: 'ok', updatedAt: now, tools: [{ name: 'web_search', calls: 12 }] },
      },
      ...overrides.summary,
    },
  };
}

test('页面运行时：加载态 → 握手（ready / token-request 带 nonce+sessionKey）→ 伪造消息被忽略', async () => {
  const page = loadPage();
  await page.flush();
  assert.equal(page.visible('page-loading'), true); // 首次进入：骨架
  assert.equal(page.visible('page-empty'), false);
  assert.equal(page.doc.getElementById('btn-refresh').disabled, true); // 刷新中禁用
  assert.equal(page.doc.getElementById('btn-refresh').getAttribute('aria-busy'), 'true');
  assert.equal(page.fetchCalls.length, 0); // 握手完成前不请求
  page.fireLoad();
  await page.flush();
  const postedJson = () => JSON.stringify(page.posted); // vm context 内对象原型不同：按 JSON 比较
  assert.equal(postedJson(), JSON.stringify([{ message: { source: 'plugin', type: 'subdeck:ready', nonce: 'nonce-0001' }, target: '*' }]));
  // 伪造来源 / 伪造 source 字段的消息一律忽略
  page.message({ source: 'subdeck', type: 'subdeck:init', payload: { theme: 'light', sessionKey: 'evil' } }, {});
  page.message({ source: 'attacker', type: 'subdeck:token', payload: { token: 'evil' } });
  await page.flush();
  assert.equal(page.posted.length, 1);
  assert.equal(page.api.handshake().hasSessionKey, false);
  assert.equal(page.fetchCalls.length, 0);
  page.message({ source: 'subdeck', type: 'subdeck:init', payload: { theme: 'light', sessionKey: 'sk-1' } });
  await page.flush();
  assert.equal(
    JSON.stringify(page.posted[1]),
    JSON.stringify({ message: { source: 'plugin', type: 'subdeck:token-request', nonce: 'nonce-0001', sessionKey: 'sk-1' }, target: '*' }),
  );
  assert.equal(page.doc.documentElement.dataset.theme, 'light');
  page.message({ source: 'subdeck', type: 'subdeck:theme', payload: { theme: 'neon' } });
  assert.equal(page.doc.documentElement.dataset.theme, 'dark'); // 非法主题回落 dark
  assert.equal(page.fetchCalls.length, 0); // 宿主不在 ready 时交付 token：没有 token 不会请求
  // token 在内层等待器注册前送达（init 后同步紧接）：页面直接复用，不会永久挂起
  page.message({ source: 'subdeck', type: 'subdeck:token', payload: { token: 'tok-early' } });
  page.setResponder(async () => ({ status: 200, body: { ok: true, throttled: false, retryAfterSec: 0, updatedAt: 0, summary: { configured: false } } }));
  await page.flush(10);
  assert.equal(page.fetchCalls.length, 1);
  assert.equal(page.fetchCalls[0].init.headers.authorization, 'Bearer tok-early');
  assert.equal(page.fetchCalls[0].url, '/plugin-api/glm-quota/refresh');
  assert.equal(page.fetchCalls[0].init.method, 'POST');
});

test('页面运行时：空态（未配置）→ 不请求出站；成功态渲染三卡 / 到期条 / 统计；刷新结果播报', async () => {
  const page = loadPage();
  page.setResponder(async () => ({ status: 200, body: { ok: true, throttled: false, retryAfterSec: 0, updatedAt: 0, summary: { configured: false, regionLabel: '智谱国内', autoRefreshSec: 300, level: null, expiry: { available: false, message: '智谱用量接口未提供订阅到期时间，请以智谱控制台为准' }, window: null, updatedAt: 0, blocks: { quota: { state: 'empty' }, model: { state: 'empty' }, tool: { state: 'empty' } } } } }));
  await page.handshake();
  assert.equal(page.visible('page-empty'), true);
  assert.match(page.text('page-empty'), /尚未配置智谱 API Key/);
  assert.match(page.text('page-empty'), /插件管理 → GLM Coding Plan 用量 → 配置 填写，然后回到本页刷新/);
  assert.equal(page.visible('content'), false);
  assert.equal(page.fetchCalls.length, 1); // 页面只调插件 API；上游出站由插件进程决定（未配置时为零，见 service 测试）
  assert.equal(page.doc.getElementById('btn-refresh').disabled, false); // 空态可点「刷新」
  assert.match(page.text('head-meta'), /智谱国内/);

  page.setResponder(async () => okSummary());
  page.doc.getElementById('btn-empty-refresh').dispatch('click');
  await page.flush(10);
  assert.equal(page.visible('page-empty'), false);
  assert.equal(page.visible('content'), true);
  const head = page.text('head-meta');
  assert.match(head, /Pro/);
  assert.match(head, /智谱国内 · 更新于 \d{2}:\d{2} · 每 5 分钟刷新/);
  assert.match(page.text('refresh-status'), /已更新 · \d{2}:\d{2}/);
  // 三张额度卡
  const grid = page.doc.getElementById('quota-grid');
  const cards = grid.queryAll((el) => el.tagName === 'ARTICLE' && el.className.includes('quota-card'));
  assert.equal(cards.length, 3);
  const cardText = cards.map((card) => card.innerText.replace(/\s+/g, ' '));
  assert.match(cardText[0], /5 小时额度/);
  assert.match(cardText[0], /正常/);
  assert.match(cardText[0], /87\.3/);
  assert.match(cardText[0], /已用 12\.7% · 120 万tokens/);
  assert.doesNotMatch(page.doc.getElementById('content').innerText + page.text('head-meta'), /\[object/); // 子节点未被当作数组追加
  assert.match(cardText[0], /下次重置 2 小时 13 分钟后 · /);
  assert.match(cardText[1], /周额度/);
  assert.match(cardText[1], /警告/);
  assert.match(cardText[1], /19\.9/);
  assert.match(cardText[1], /已用 80\.1%/);
  assert.match(cardText[1], /3 天 0 小时后/);
  assert.match(cardText[2], /MCP 月额度/);
  assert.match(cardText[2], /已耗尽/);
  assert.match(cardText[2], /0\.0/);
  assert.match(cardText[2], /按月重置/); // 无重置时间不推算日期
  assert.match(cardText[2], /本月工具明细（1）/);
  assert.equal(page.text('quota-empty'), ''); // hidden
  // 进度条：数值校验后经 style 设置，已耗尽填满
  const fills = grid.queryAll((el) => el.className.includes('meter-fill'));
  assert.equal(fills.length, 3);
  assert.equal(fills[0].style.width, '12.7%');
  assert.equal(fills[1].style.width, '80.1%');
  assert.equal(fills[2].style.width, '100%');
  // 到期条固定文案 + 统计面板
  assert.match(page.text('expiry-notice'), /^智谱用量接口未提供订阅到期时间，请以智谱控制台为准$/);
  assert.match(page.text('panel-model'), /模型用量（近 24 小时）/);
  assert.match(page.text('model-window'), /^\d{2}-\d{2} \d{2}:\d{2} – \d{2}-\d{2} \d{2}:\d{2}$/);
  assert.match(page.text('panel-model'), /合计 tokens 45,230,190 调用次数 1,286/);
  assert.match(page.text('panel-model'), /glm-4\.6 31,204,118 842/);
  assert.match(page.text('panel-tool'), /MCP 工具用量（近 24 小时）/);
  assert.match(page.text('panel-tool'), /调用次数 12/);
  assert.match(page.text('panel-tool'), /web_search 12/);
  assert.match(page.doc.getElementById('content').innerText, /本插件只读查询智谱用量监控接口，不会调用模型或修改账号设置；额度口径以智谱控制台为准。/);
  assert.doesNotMatch(page.doc.getElementById('content').innerText, /NaN|undefined|null|Infinity/);
  // MCP 明细默认折叠，点击展开（aria-expanded / aria-controls）
  const toggle = page.doc.getElementById('btn-mcp-toggle');
  assert.equal(toggle.getAttribute('aria-expanded'), 'false');
  assert.equal(page.doc.getElementById('mcp-detail-list').hidden, true);
  toggle.dispatch('click');
  assert.equal(page.doc.getElementById('btn-mcp-toggle').getAttribute('aria-expanded'), 'true');
  assert.equal(page.doc.getElementById('mcp-detail-list').hidden, false);
  assert.match(page.doc.getElementById("mcp-detail-list").innerText.replace(/\s+/g, " "), /web_search 3 次/);
  assert.equal(page.doc.activeElement?.id, 'btn-mcp-toggle'); // 重绘后焦点回到触发按钮
});

test('页面运行时：节流冷却（按钮禁用 + 「稍后可刷新」+ 更新时间不变）与 401 重取 token 一次', async () => {
  const page = loadPage();
  page.setResponder(async () => okSummary());
  await page.handshake();
  const firstHead = page.text('head-meta');
  page.setResponder(async () => ({ ...okSummary(), throttled: true, retryAfterSec: 14 }));
  page.doc.getElementById('btn-refresh').dispatch('click');
  await page.flush(10);
  assert.equal(page.doc.getElementById('btn-refresh').disabled, true);
  assert.equal(page.doc.getElementById('btn-refresh').getAttribute('title'), '刚更新过，请稍后再刷新');
  assert.match(page.text('head-meta'), /稍后可刷新/);
  const updatedOf = (value) => /更新于 \d{2}:\d{2}/.exec(value)?.[0]; // 命中节流：更新时间保持不变
  assert.equal(updatedOf(page.text('head-meta')), updatedOf(firstHead));
  assert.ok(updatedOf(firstHead));
  assert.match(page.text('refresh-status'), /刚更新过，稍后可刷新/);
  // 冷却到点：恢复可点
  for (const timer of page.timers.timeouts.values()) if (timer.ms <= 20_000) timer.fn();
  await page.flush();
  assert.equal(page.doc.getElementById('btn-refresh').disabled, false);
  assert.doesNotMatch(page.text('head-meta'), /稍后可刷新/);
  // 401 → 重发 token-request（仅一次）→ 重试成功
  let call = 0;
  page.setResponder(async () => {
    call += 1;
    if (call === 1) return { status: 401, body: {} };
    return okSummary();
  });
  const before = page.posted.length;
  page.doc.getElementById('btn-refresh').dispatch('click');
  await page.flush(4);
  assert.equal(page.posted.length, before + 1);
  assert.equal(page.posted.at(-1).message.type, 'subdeck:token-request');
  page.message({ source: 'subdeck', type: 'subdeck:token', payload: { token: 'tok-0002' } });
  await page.flush(10);
  assert.equal(page.fetchCalls.length, 4);
  assert.equal(page.fetchCalls.at(-1).init.headers.authorization, 'Bearer tok-0002');
  assert.match(page.text('refresh-status'), /已更新/);
});

test('页面运行时：区块级降级 —— 单接口失败只降该区块；有旧数据时保留内容并显示过期条；三区块同因全失败升级为页面级', async () => {
  const page = loadPage();
  page.setResponder(async () => okSummary());
  await page.handshake();
  const stale = okSummary();
  stale.summary.blocks.model = {
    state: 'error',
    error: { code: 'upstream', message: '智谱服务暂时不可用，请稍后重试' },
    stale: true,
    lastOkAt: page.now() - 60_000,
    totalTokens: 45_230_190,
    totalCalls: 1286,
    models: [{ name: 'glm-4.6', tokens: 31_204_118, calls: 842 }],
    updatedAt: page.now() - 60_000,
  };
  page.setResponder(async () => stale);
  page.doc.getElementById('btn-refresh').dispatch('click');
  await page.flush(10);
  assert.equal(page.visible('model-stale'), true);
  assert.match(page.text('model-stale'), /智谱服务暂时不可用，请稍后重试 · 数据可能过期 · 上次成功 \d{2}:\d{2}/);
  assert.equal(page.visible('model-error'), false);
  assert.match(page.text('panel-model'), /45,230,190/); // 旧数据保留
  assert.match(page.text('panel-tool'), /调用次数 12/); // 其它区块正常
  assert.match(page.text('quota-grid'), /87\.3/);
  assert.match(page.text('refresh-status'), /刷新失败：智谱服务暂时不可用，请稍后重试/);

  // 无旧数据的失败：区块换成错误块 + 重试；其它区块正常
  const noData = okSummary();
  noData.summary.blocks.tool = { state: 'error', error: { code: 'network', message: '无法连接智谱服务，请检查网络' } };
  page.setResponder(async () => noData);
  page.doc.getElementById('btn-model-retry').dispatch('click'); // 区块「重试」= 全量刷新
  await page.flush(10);
  assert.equal(page.visible('tool-error'), true);
  assert.match(page.text('tool-error'), /无法连接智谱服务，请检查网络/);
  assert.equal(page.visible('tool-stale'), false);
  assert.equal(page.visible('model-stale'), false);
  assert.equal(page.fetchCalls.length, 3);
  assert.equal(page.doc.getElementById('btn-refresh').disabled, false); // 类别不同 → 仍为区块级

  // 三区块同类别且都无旧数据 → 页面级错误一次（避免三块重复红框），「重试」可恢复
  const allDown = okSummary();
  for (const key of ['quota', 'model', 'tool']) {
    allDown.summary.blocks[key] = { state: 'error', error: { code: 'auth', message: 'API Key 无效或无权限，请到插件配置中检查' } };
  }
  page.setResponder(async () => allDown);
  page.doc.getElementById('btn-tool-error-retry').dispatch('click');
  await page.flush(10);
  assert.equal(page.visible('page-error'), true);
  assert.match(page.text('page-error'), /^API Key 无效或无权限，请到插件配置中检查\s*重试$/);
  assert.equal(page.visible('content'), false);
  assert.equal(page.doc.getElementById('btn-refresh').disabled, true);
  page.setResponder(async () => okSummary());
  page.doc.getElementById('btn-page-retry').dispatch('click');
  await page.flush(10);
  assert.equal(page.visible('page-error'), false);
  assert.equal(page.visible('content'), true);
});

test('页面运行时：倒计时页面内走动（不出站）；归零仅对「曾为未来」的时间戳刷新一次；已过去的重置时间不触发', async () => {
  const start = Date.now();
  const page = loadPage({ startNow: start });
  const body = okSummary({ __now: start });
  body.summary.blocks.quota.limits[0].nextResetAt = start + 2 * 60_000 + 30_000; // 2 分 30 秒后
  body.summary.blocks.quota.limits[1].nextResetAt = start - 3_600_000; // 接口直接返回过去时间
  page.setResponder(async () => body);
  await page.handshake();
  assert.equal(page.fetchCalls.length, 1);
  const tick = () => {
    for (const timer of page.timers.intervals.values()) timer.fn();
  };
  page.advance(60_000); // 走 1 分钟：文本更新，不产生请求
  tick();
  await page.flush();
  assert.match(page.text('quota-grid'), /2 分钟后 · /);
  assert.equal(page.fetchCalls.length, 1);
  assert.equal(page.timers.intervals.size, 1);
  assert.equal([...page.timers.intervals.values()][0].ms, 60_000);
  assert.equal([...page.timers.timeouts.values()].filter((timer) => timer.ms === 300_000).length, 1); // 自动刷新（300s）已调度
  page.advance(2 * 60_000); // 越过重置点：首次归零 → 触发一次刷新
  tick();
  await page.flush(10);
  assert.equal(page.fetchCalls.length, 2);
  assert.match(page.text('quota-grid'), /下次重置 已到重置时间/);
  assert.equal(page.text('quota-grid').includes('已到重置时间 ·'), false); // 归零后不拼接时刻
  // 刷新后接口仍返回同一过去时间戳：不再触发（每个时间戳仅一次），另一条一开始就已过去的时间戳从未触发
  page.advance(5 * 60_000);
  tick();
  tick();
  await page.flush(10);
  assert.equal(page.fetchCalls.length, 2);
  page.doc.getElementById('btn-refresh').dispatch('click'); // 手动刷新拿到新的未来时间
  const renewed = okSummary({ __now: page.now() });
  page.setResponder(async () => renewed);
  await page.flush(10);
  assert.equal(page.fetchCalls.length, 3);
  assert.match(page.text('quota-grid'), /2 小时 13 分钟后/);
});

test('页面运行时：自动刷新按配置间隔链式调度；关闭时不调度；页面不可见时跳过；MCP 工具空数据显示空态文案', async () => {
  const page = loadPage();
  const body = okSummary();
  body.summary.autoRefreshSec = null; // off
  body.summary.blocks.tool = { state: 'ok', updatedAt: page.now(), tools: [] };
  body.summary.blocks.model = { state: 'ok', updatedAt: page.now(), totalTokens: null, totalCalls: null, models: [] };
  page.setResponder(async () => body);
  await page.handshake();
  assert.match(page.text('head-meta'), /不自动刷新/);
  assert.equal([...page.timers.timeouts.values()].some((timer) => timer.ms === 300_000), false); // 关闭：不调度
  assert.match(page.text('tool-body'), /近 24 小时暂无 MCP 调用/);
  assert.equal(page.doc.getElementById('tool-body').queryAll((el) => el.tagName === 'TABLE').length, 0); // 无空表
  assert.match(page.text('model-body'), /合计 tokens — 调用次数 —/); // 数值缺失显示「—」
  assert.equal(page.doc.getElementById('model-body').queryAll((el) => el.tagName === 'TABLE').length, 0); // 明细缺失不出空表

  // 开启自动刷新：链式 setTimeout，上一次完成后再排下一次
  const auto = okSummary();
  auto.summary.autoRefreshSec = 60;
  page.setResponder(async () => auto);
  page.doc.getElementById('btn-refresh').dispatch('click');
  await page.flush(10);
  const autoTimer = [...page.timers.timeouts.values()].find((timer) => timer.ms === 60_000);
  assert.ok(autoTimer, '应调度 60s 自动刷新');
  page.doc.hidden = true;
  autoTimer.fn(); // 不可见：跳过本轮，但继续排下一次
  await page.flush(10);
  assert.equal(page.fetchCalls.length, 2);
  page.doc.hidden = false;
  [...page.timers.timeouts.values()].find((timer) => timer.ms === 60_000).fn();
  await page.flush(10);
  assert.equal(page.fetchCalls.length, 3);
});

test('页面运行时（T-34）：上游 HTML 字符串按纯文本渲染 —— 不创建对应元素、不写入 class / href / src', async () => {
  const page = loadPage();
  const body = okSummary();
  body.summary.level = '<img src=x onerror=alert(1)>';
  body.summary.blocks.model.models = [{ name: '<svg onload=alert(1)>', tokens: 1, calls: 1 }];
  body.summary.blocks.tool.tools = [{ name: '<a href="javascript:alert(1)">x</a>', calls: 1 }];
  body.summary.blocks.quota.limits[2].usageDetails = [{ name: '<script>alert(1)</script>', value: 1, unit: null }];
  page.setResponder(async () => body);
  await page.handshake();
  const content = page.doc.getElementById('content');
  const headMeta = page.doc.getElementById('head-meta');
  const rendered = [...content.queryAll(() => true), ...headMeta.queryAll(() => true)];
  assert.match(headMeta.innerText, /<img src=x onerr… 智谱国内 · 更新于/); // 档位超 16 字符截断显示（02 §4 #1），原样作为文字（页头）
  assert.equal(headMeta.queryAll((el) => el.className.includes('badge level'))[0].getAttribute('title'), '<img src=x onerror=alert(1)>'); // 全文只进 title 属性值
  assert.match(content.innerText, /<svg onload=alert\(1\)> 1 1/);
  assert.match(content.innerText, /<a href="javascript:alert\(1\)">x<\/a> 1/);
  const tags = new Set(rendered.map((el) => el.tagName));
  for (const forbidden of ['IMG', 'SVG', 'A', 'SCRIPT', 'IFRAME']) assert.equal(tags.has(forbidden), false, `不应创建 ${forbidden} 元素`);
  for (const element of rendered) {
    assert.equal(element.getAttribute('href'), null);
    assert.equal(element.getAttribute('src'), null);
    assert.doesNotMatch(element.className, /[<>"]/);
  }
});

test('页面运行时：接口不可达 / 握手超时 → 页面级固定错误 + 重试；插件固定错误体原样显示，非固定文案不上页面', async () => {
  const page = loadPage();
  page.setResponder(async () => {
    throw new Error('connect ECONNREFUSED 10.0.0.5');
  });
  await page.handshake();
  assert.equal(page.visible('page-error'), true);
  assert.equal(page.text('page-error-text'), '无法连接插件 API，请确认插件正在运行');
  assert.equal(page.visible('page-loading'), false);
  assert.equal(page.doc.getElementById('btn-refresh').disabled, true);
  assert.doesNotMatch(page.doc.body.innerText, /10\.0\.0\.5|ECONNREFUSED/);

  const err = loadPage();
  err.setResponder(async () => ({ status: 409, body: { error: { code: 'stale_generation', message: '配置已变更，请重新刷新' } } }));
  await err.handshake();
  assert.equal(err.text('page-error-text'), '配置已变更，请重新刷新');
  const raw = loadPage();
  raw.setResponder(async () => ({ status: 502, body: { error: { message: 'upstream said: secret-path' } } })); // 无 code → 视为非固定文案
  await raw.handshake();
  assert.equal(raw.text('page-error-text'), '无法连接插件 API，请确认插件正在运行');

  // 握手超时（8s 内未收到 init）→ 固定文案
  const slow = loadPage();
  slow.fireLoad();
  for (const handler of slow.timers.timeouts.values()) if (handler.ms === 8000) handler.fn(); // 触发握手超时
  await slow.flush(10);
  assert.equal(slow.visible('page-error'), true);
  assert.equal(slow.text('page-error-text'), '宿主握手未完成，请重新打开插件页面');
  assert.equal(slow.fetchCalls.length, 0);
});

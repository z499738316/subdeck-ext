/* 页面渲染运行时冒烟（node:vm + 极简 DOM 桩，零依赖、不访问外网）：
 * app.js 在 Node 中真实执行一遍：握手、token、四态渲染、节流冷却、五区块降级与过期条、归零刷新判定、
 * 确认弹窗状态机（打开 / 取消零出站 / 确认恰 1 次 / 提交中禁用 / Esc / 结果文案）、上游字符串纯文本渲染。
 * 原生 inert 与真实视口 / 主题效果仍由安装冒烟截图核对（02 §16：原生 inert 由显式 Tab 循环断言替代）。
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import vm from 'node:vm';
import { normalizeUsageDetailResponse } from '../src/normalize.js';
import { usageDetailBody } from './helpers.mjs';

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
    this._open = false; // <dialog> open 状态（showModal / close）
  }
  append(...nodes) {
    // 与浏览器一致：非节点参数（含 null / undefined / false）一律字符串化为文本节点——原生 Element.append(null)
    // 会生成字面量 "null"（首轮遗留缺陷曾在页头出现「Pro null · 智谱国内」而旧桩静默跳过）。调用方须自行滤掉空值。
    for (let node of nodes) {
      if (!(node instanceof TextNode) && !(node instanceof Element)) node = new TextNode(String(node));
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
    // T1（02 §13.9）：事件沿 parentNode 冒泡并自动补 target，与浏览器一致——原桩只在目标元素触发，
    // 无法覆盖 #tab-bar 上的事件委托（标签点击 / 方向键）。页面内祖先链上只有 #tab-bar 有委托监听，既有用例不受影响。
    if (event.target === undefined) event.target = this;
    let stopped = false;
    if (event.stopPropagation === undefined) event.stopPropagation = () => { stopped = true; };
    for (let node = this; node && !stopped; node = node.parentNode) {
      for (const handler of node.listeners?.[type] ?? []) handler(event);
    }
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
  /** 原生 <dialog> 等价（桩）：showModal 置 open 并聚焦；close 置 open=false。 */
  showModal() {
    this.open = true;
    this.ownerDocument.activeElement = this;
  }
  close() {
    this.open = false;
  }
  get open() {
    return this._open;
  }
  set open(value) {
    this._open = Boolean(value);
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
    createElementNS(namespace, tag) {
      // SVG 构造与 HTML 同一桩（属性 / children 语义一致；T-25-1 的禁用标签断言在静态扫描）。
      assert.equal(namespace, 'http://www.w3.org/2000/svg');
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
        if (name === 'id') {
          byId.set(value, element);
          element.setAttribute('id', value); // 静态元素的 id 也要可读（activeElement.id 断言依赖）
        } else if (name === 'class') element.className = value;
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
    AbortController, // 写路由 30 秒超时（真实实现，桩 fetch 忽略 signal）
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

/** T1 多标签（02 §13）：点标签。桩的 dispatch 不自动带 event.target（真实浏览器必有），这里显式给出。 */
function clickTab(page, id) {
  const tab = page.doc.getElementById(`tab-${id}`);
  tab.dispatch('click', { target: tab });
  return tab;
}

/** T1：在标签上按方向键（→ / ←），返回按键后应获得焦点的元素。 */
function pressArrowOn(page, id, key) {
  const tab = page.doc.getElementById(`tab-${id}`);
  let prevented = false;
  tab.dispatch('keydown', { key, target: tab, preventDefault: () => { prevented = true; } });
  return { prevented };
}

/** T1：两个标签的当前态（aria-selected / tabindex / 面板 hidden / state.activeTab）。 */
function tabState(page) {
  const doc = page.doc;
  const tab = (id) => ({
    selected: doc.getElementById(`tab-${id}`).getAttribute('aria-selected'),
    tabindex: doc.getElementById(`tab-${id}`).getAttribute('tabindex'),
  });
  return {
    quota: tab('quota'),
    stats: tab('stats'),
    quotaPanelHidden: doc.getElementById('tabpanel-quota').hidden,
    statsPanelHidden: doc.getElementById('tabpanel-stats').hidden,
    activeTab: page.api.state.activeTab,
  };
}

const TAB_DEFAULT_STATE = {
  quota: { selected: 'true', tabindex: '0' },
  stats: { selected: 'false', tabindex: '-1' },
  quotaPanelHidden: false,
  statsPanelHidden: true,
  activeTab: 'quota',
};
const TAB_STATS_STATE = {
  quota: { selected: 'false', tabindex: '-1' },
  stats: { selected: 'true', tabindex: '0' },
  quotaPanelHidden: true,
  statsPanelHidden: false,
  activeTab: 'stats',
};

/** T1：id 对应的元素是否位于 ancestorId 元素之内（沿 parentNode 上溯）。 */
function inside(page, id, ancestorId) {
  const ancestor = page.doc.getElementById(ancestorId);
  for (let node = page.doc.getElementById(id); node; node = node.parentNode) {
    if (node === ancestor) return true;
  }
  return false;
}

/** 每日序列（默认 7 槽 = 0.3.0 默认近 7 天；缺失日已由后端补 0）。 */
function dailySeries(endMs, days = 7, overrides = []) {
  const byDate = new Map(overrides.map((slot) => [slot.date, slot]));
  const series = [];
  const pad = (value) => String(value).padStart(2, '0');
  for (let i = days - 1; i >= 0; i -= 1) {
    const at = endMs - i * 86_400_000;
    const date = new Date(at);
    const key = `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`;
    const found = byDate.get(key);
    series.push({ date: key, tokens: found ? found.tokens : 0, mcpCalls: found ? found.mcpCalls : 0 });
  }
  return series;
}

function okSummary(overrides = {}) {
  const now = overrides.__now ?? Date.now();
  const start7 = now - 6 * 86_400_000;
  const start3 = now - 2 * 86_400_000;
  const minDateKey = todayKey(now - 89 * 86_400_000);
  const maxDateKey = todayKey(now);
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
      windows: {
        activity: { start: start7, end: now },
        detail: { start: start3, end: now },
      },
      // 0.3.0 生效档位回显（页面唯一事实源；默认：活跃度近 7 天 / 明细近 3 天）
      ranges: {
        activity: { preset: 'last7', from: todayKey(start7), to: maxDateKey, defaultFrom: todayKey(start7), defaultTo: maxDateKey, minDate: minDateKey, maxDate: maxDateKey },
        detail: { preset: 'last3', from: todayKey(start3), to: maxDateKey, defaultFrom: todayKey(start3), defaultTo: maxDateKey, minDate: minDateKey, maxDate: maxDateKey },
      },
      updatedAt: now,
      blocks: {
        quota: {
          state: 'ok',
          updatedAt: now,
          limits: [
            { id: '5h', remaining: 87.3, used: 12.7, usedAmount: 120, total: null, unit: null, nextResetAt: now + 2 * 3_600_000 + 13 * 60_000, usageDetails: [] },
            { id: 'week', remaining: 19.9, used: 80.1, usedAmount: null, total: null, unit: null, nextResetAt: now + 3 * 86_400_000, usageDetails: [] },
            { id: 'mcp', remaining: 0, used: 100, usedAmount: null, total: null, unit: null, nextResetAt: null, usageDetails: [{ name: 'web_search', value: 3, unit: '次' }] },
          ],
        },
        reset: {
          state: 'ok',
          updatedAt: now,
          supported: true,
          groups: [
            {
              resetType: 'FIVE_HOUR', window: '5h', label: '5 小时重置卡', available: 2,
              nextExpire: { text: '12-23 12:00', raw: '2026-12-23 12:00:00', expiringSoon: true },
              lastUsedText: '2026-12-20 09:30:00',
              card: { recordId: 990001, grantType: 'GLOBAL', expireText: '12-23 12:00' },
              use: { enabled: true, reason: null },
            },
            {
              resetType: 'WEEK', window: 'week', label: '周重置卡', available: 0,
              nextExpire: null,
              lastUsedText: null,
              card: null,
              use: { enabled: false, reason: '暂无可用重置卡' },
            },
          ],
        },
        activity: {
          state: 'ok',
          updatedAt: now,
          // 合成值（R2 / A5）：与 helpers.activityBody 同一组同量级假值，不是真实用量统计
          summary: {
            totalTokens: 1_234_567_890,
            peakDailyTokens: 456_789_012,
            peakDailyTokensDate: '2026-06-18',
            totalUsageDurationMs: 98_765_432,
            currentStreakDays: 3,
            longestStreakDays: 7,
          },
          series: dailySeries(now, 7, [
            { date: todayKey(now), tokens: 456_789_012, mcpCalls: 12 },
            { date: todayKey(start7), tokens: 1_111_111, mcpCalls: 3 },
          ]),
        },
        detailModel: {
          state: 'ok',
          updatedAt: now,
          granularity: 'HOUR',
          metrics: [
            // 后端已归一的 0–100 数值（真实 0–1 口径 ×100：'0.9768' → 97.7、'0.7747' → ↑77.5 等）；页面只格式化、不再换算（R1）
            { key: 'totalTokens', value: 2_410_000_000, trend: { direction: 'up', percent: 77.5 } },
            { key: 'averageDailyTokens', value: 803_000_000, trend: { direction: 'down', percent: 10.6 } },
            { key: 'cacheHitRate', value: 97.7, trend: { direction: 'up', percent: 0.9 } },
            { key: 'offPeakUsageRate', value: 85.7, trend: { direction: 'down', percent: 0.1 } },
          ],
          models: [
            { name: 'GLM-5.4', cached: 845_200_000, uncached: 310_400_000, output: 74_600_000, total: 1_230_200_000 },
            { name: 'glm-5.3-flash', cached: 10_000, uncached: 5_000, output: 1_000, total: 16_000 },
          ],
          buckets: {
            items: Array.from({ length: 4 }, (_, i) => ({ at: start3 + i * 3_600_000, tokens: [120, 845, 30, 5][i], valid: true, peak: i === 1 })),
          },
        },
        detailMcp: {
          state: 'ok',
          updatedAt: now,
          totalCalls: 2_064,
          items: [
            { name: '联网搜索', calls: 1262, share: 61.1 },
            { name: 'Web Reader', calls: 540, share: 26.2 },
          ],
        },
      },
      ...overrides.summary,
    },
  };
}

function todayKey(ms) {
  const date = new Date(ms);
  const pad = (value) => String(value).padStart(2, '0');
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`;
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

test('页面运行时：空态（未配置）→ 不请求出站；成功态渲染额度 / 重置卡 / 到期条 / 活跃度 / 明细；刷新结果播报', async () => {
  const page = loadPage();
  page.setResponder(async () => ({ status: 200, body: { ok: true, throttled: false, retryAfterSec: 0, updatedAt: 0, summary: { configured: false, regionLabel: '智谱国内', autoRefreshSec: 300, level: null, expiry: { available: false, message: '智谱用量接口未提供订阅到期时间，请以智谱控制台为准' }, windows: null, updatedAt: 0, blocks: { quota: { state: 'empty' }, reset: { state: 'empty' }, activity: { state: 'empty' }, detailModel: { state: 'empty' }, detailMcp: { state: 'empty' } } } } }));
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
  assert.match(cardText[0], /87\.3/);
  assert.match(cardText[1], /周额度/);
  assert.match(cardText[1], /3 天 0 小时后/);
  assert.match(cardText[2], /MCP 月额度/);
  assert.match(cardText[2], /按月重置/);
  assert.match(cardText[2], /本月工具明细（1）/); // 与「近 3 天」MCP 分布明确区分
  assert.equal(page.text('quota-empty'), ''); // hidden
  // 重置卡区：两组卡片、张数 / 最近过期 / 上次使用 / 即将过期徽标 / 按钮
  const resetGrid = page.doc.getElementById('reset-grid');
  const resetCards = resetGrid.queryAll((el) => el.tagName === 'ARTICLE' && el.className.includes('reset-card'));
  assert.equal(resetCards.length, 2);
  const resetText = resetCards.map((card) => card.innerText.replace(/\s+/g, ' '));
  assert.match(page.text('reset-section'), /重置卡/);
  assert.match(page.text('reset-section'), /使用后立即回满对应窗口额度；每张卡只能用一次，不可撤销/);
  assert.match(resetText[0], /5 小时重置卡/);
  assert.match(resetText[0], /2 张可用/);
  assert.match(resetText[0], /最近过期： 12-23 12:00/);
  assert.match(resetText[0], /即将过期/); // 徽标（文字 + 样式）
  assert.match(resetText[0], /上次使用 2026-12-20 09:30:00/); // 原值
  const fiveBtn = page.doc.getElementById('btn-use-5h');
  assert.equal(fiveBtn.disabled, false);
  assert.equal(fiveBtn.getAttribute('aria-label'), '使用5 小时重置卡');
  assert.match(resetText[1], /周重置卡/);
  assert.match(resetText[1], /0 张可用/);
  assert.match(resetText[1], /尚未使用过/); // 缺失 → 固定文案
  assert.match(resetText[1], /最近过期： 无/); // 无可用卡 → 常驻行显示「无」
  const weekBtn = page.doc.getElementById('btn-use-week');
  assert.equal(weekBtn.disabled, true);
  assert.equal(weekBtn.getAttribute('aria-describedby'), 'reset-reason-week');
  assert.match(page.doc.getElementById('reset-reason-week').innerText, /暂无可用重置卡/);
  // 到期条 + 活跃度 4 井 + 合并图（每日用量：Tokens 柱 + MCP 点线）+ 查看数据
  assert.match(page.text('expiry-notice'), /^智谱用量接口未提供订阅到期时间，请以智谱控制台为准$/);
  assert.match(page.text('panel-activity'), /活跃度（近 7 天）/);
  assert.match(page.text('activity-window'), /^\d{2}-\d{2} \d{2}:\d{2} – \d{2}-\d{2} \d{2}:\d{2}$/);
  assert.match(page.text('activity-body'), /累计 Tokens/);
  assert.match(page.text('activity-body'), /1\.23B/); // 紧凑写法
  assert.match(page.text('activity-body'), /1,234,567,890/); // 完整值提示行
  assert.match(page.text('activity-body'), /27\.4 小时/);
  assert.match(page.text('activity-body'), /当前 3 天 \/ 最长 7 天/);
  assert.match(page.text('activity-body'), /每日用量/);
  assert.match(page.text('activity-body'), /每日 Tokens/);
  assert.match(page.text('activity-body'), /MCP 调用/);
  assert.match(page.text('activity-body'), /最高 456\.8M/);
  assert.match(page.text('activity-body'), /查看数据（7）/);
  const activitySvgs = page.doc.getElementById('activity-body').queryAll((el) => el.tagName === 'SVG');
  assert.equal(activitySvgs.length, 1); // 0.3.0：两张旧图合并为一张 SVG（Tokens 柱 + MCP 点线）
  const actCls = (el) => (el.getAttribute('class') || '').split(/\s+/);
  const actSvg = activitySvgs[0];
  assert.equal(actSvg.queryAll((el) => actCls(el).includes('bar')).length, 7); // 7 槽 Tokens 柱
  assert.equal(actSvg.queryAll((el) => actCls(el).includes('mcp-dot')).length, 7); // 7 个 MCP 圆点（maxMcp = 12 > 0）
  assert.equal(actSvg.queryAll((el) => actCls(el).includes('mcp-line')).length, 6); // 折线 = N − 1
  assert.equal(actSvg.queryAll((el) => el.tagName === 'RECT').length, 7); // 仅列 Tokens 柱（无迷你图柱）
  assert.match(actSvg.queryAll((el) => el.tagName === 'TITLE').map((el) => el.textContent).join('|'), /每日 Tokens .*MCP 调用/); // 每槽 <title> 文本等价物
  // 明细：4 井 + 按模型 + MCP 分布 + 分桶趋势 + 峰谷说明
  assert.match(page.text('panel-detail'), /用量明细（近 3 天）/);
  assert.match(page.text('detail-body'), /合计 Tokens/);
  assert.match(page.text('detail-body'), /日均 Tokens/);
  assert.match(page.text('detail-body'), /缓存命中率 97\.7%/); // 与智谱 web 端同量级（真实 0.9768 → 97.7%）
  assert.match(page.text('detail-body'), /低峰期占比 85\.7%/);
  assert.match(page.text('detail-body'), /较上一周期 ↑77\.5%/);
  assert.match(page.text('detail-body'), /较上一周期 ↓10\.6%/);
  assert.match(page.text('detail-body'), /较上一周期 ↑0\.9%/); // '0.0086' → ↑0.9%（不再显示「持平」）
  assert.match(page.text('detail-body'), /较上一周期 ↓0\.1%/); // '-0.0011' → ↓0.1%
  assert.doesNotMatch(page.text('detail-body'), /1\.0%|持平/);
  assert.match(page.text('detail-body'), /按模型/);
  assert.match(page.text('detail-body'), /GLM-5\.4/);
  assert.match(page.text('detail-body'), /缓存输入 845\.2M · 未缓存输入 310\.4M · 输出 74\.6M/);
  assert.match(page.text('detail-body'), /MCP 调用分布/);
  assert.match(page.text('detail-body'), /1,262 次 · 61\.1%/);
  assert.match(page.text('detail-body'), /分桶趋势/);
  assert.match(page.text('detail-body'), /高峰/);
  const peakLine = html.split('\n').find((line) => line.includes('高峰期（'));
  const peakNote = peakLine.replace(/^.*>([^<]+)<.*$/u, '$1');
  assert.equal(page.text('peak-note'), peakNote); // 逐字（en dash 等字符以 index.html 为准）
  assert.doesNotMatch(page.doc.getElementById('content').innerText + page.text('head-meta'), /NaN|undefined|null|Infinity|\[object/);
  // 脚注在「额度」面板内（T1）：在切标签之前断言（桩的 #content.innerText 按直接子面板的 hidden 聚合）
  assert.match(page.doc.getElementById('content').innerText, /本插件查询智谱用量接口，仅在你确认后使用重置卡；不会调用模型或修改账号设置。额度与统计口径以智谱控制台为准。/);
  // 查看数据披露（每日图）—— T1：该按钮在「统计」面板内，真实用户须先切到统计标签（焦点归位守卫对隐藏面板内的目标改为聚焦当前标签）
  clickTab(page, 'stats');
  assert.equal(page.api.state.activeTab, 'stats');
  const dataToggle = page.doc.getElementById('btn-activity-data');
  assert.equal(dataToggle.getAttribute('aria-expanded'), 'false');
  assert.equal(page.doc.getElementById('activity-data-table').hidden, true);
  dataToggle.dispatch('click');
  assert.equal(page.doc.getElementById('btn-activity-data').getAttribute('aria-expanded'), 'true');
  assert.equal(page.doc.getElementById('activity-data-table').hidden, false);
  assert.match(page.doc.getElementById('activity-data-table').innerText, /每日 Tokens/);
  assert.equal(page.doc.activeElement?.id, 'btn-activity-data'); // 重绘后焦点回到触发按钮（统计标签下）
});

test('页面运行时：节流冷却（按钮禁用 + 「稍后可刷新」+ 更新时间不变）与 401 重取 token 一次（只读路由）', async () => {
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
  // 401 → 重发 token-request（仅一次）→ 重试成功（只读路由保留重放）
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
  assert.equal(page.fetchCalls.at(-1).init.headers.authorization, 'Bearer tok-0002');
  assert.match(page.text('refresh-status'), /已更新/);
});

test('页面运行时：区块级降级 —— 单端点失败只降对应区块；有旧数据保留 + 过期条；五区块同因全失败升级为页面级', async () => {
  const page = loadPage();
  page.setResponder(async () => okSummary());
  await page.handshake();
  const stale = okSummary();
  stale.summary.blocks.detailModel = {
    state: 'error',
    error: { code: 'upstream', message: '智谱服务暂时不可用，请稍后重试' },
    stale: true,
    lastOkAt: page.now() - 60_000,
    granularity: 'HOUR',
    metrics: [],
    models: [{ name: 'GLM-5.4', cached: 1, uncached: 2, output: 3, total: 6 }],
    updatedAt: page.now() - 60_000,
  };
  page.setResponder(async () => stale);
  page.doc.getElementById('btn-refresh').dispatch('click');
  await page.flush(10);
  assert.equal(page.visible('detail-model-stale'), true);
  assert.match(page.text('detail-model-stale'), /智谱服务暂时不可用，请稍后重试 · 数据可能过期 · 上次成功 \d{2}:\d{2}/);
  assert.equal(page.visible('detail-model-error'), false);
  assert.match(page.text('detail-body'), /GLM-5\.4/); // 旧数据保留
  assert.match(page.text('detail-mcp-body'), /联网搜索/); // MCP 半区照常
  assert.match(page.text('activity-body'), /1\.23B/); // 活跃度照常
  assert.match(page.text('refresh-status'), /刷新失败：智谱服务暂时不可用，请稍后重试/);

  // 无旧数据的失败：区块换成错误块 + 重试；其它区块正常
  const noData = okSummary();
  noData.summary.blocks.detailMcp = { state: 'error', error: { code: 'network', message: '无法连接智谱服务，请检查网络' } };
  page.setResponder(async () => noData);
  page.doc.getElementById('btn-detail-mcp-error-retry').dispatch('click'); // 区块「重试」= 全量刷新
  await page.flush(10);
  assert.equal(page.visible('detail-mcp-error'), true);
  assert.match(page.text('detail-mcp-error'), /无法连接智谱服务，请检查网络/);
  assert.equal(page.visible('detail-mcp-stale'), false);
  assert.equal(page.visible('detail-model-stale'), false);
  assert.match(page.text('detail-mcp-error'), /无法连接智谱服务，请检查网络/); // MCP 错误块（无旧数据不留空图）
  assert.match(page.text('detail-body'), /GLM-5\.4/); // 模型半区照常

  // 五区块同类别且都无旧数据 → 页面级错误一次，「重试」可恢复
  const allDown = okSummary();
  for (const key of ['quota', 'reset', 'activity', 'detailModel', 'detailMcp']) {
    allDown.summary.blocks[key] = { state: 'error', error: { code: 'auth', message: 'API Key 无效或无权限，请到插件配置中检查' } };
  }
  page.setResponder(async () => allDown);
  page.doc.getElementById('btn-detail-mcp-error-retry').dispatch('click');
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

test('页面运行时：倒计时页面内走动（不出站）；归零仅对「曾为未来」的时间戳刷新一次；弹窗打开或提交中时自动 / 归零刷新被守卫拦下', async () => {
  const start = Date.now();
  const page = loadPage({ startNow: start });
  const body = okSummary({ __now: start });
  body.summary.blocks.quota.limits[0].nextResetAt = start + 2 * 60_000 + 30_000; // 2 分 30 秒后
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
  // 弹窗打开：自动刷新触发被守卫拦下（不出站）
  const autoTimer = [...page.timers.timeouts.values()].find((timer) => timer.ms === 300_000);
  assert.ok(autoTimer, '应调度 300s 自动刷新');
  page.doc.getElementById('btn-use-5h').dispatch('click'); // 打开弹窗
  await page.flush();
  assert.equal(page.doc.getElementById('use-dialog').open, true);
  autoTimer.fn(); // 弹窗打开中触发自动刷新 → 守卫直接返回
  await page.flush(10);
  assert.equal(page.fetchCalls.length, 1); // 零出站
  page.doc.getElementById('btn-use-cancel').dispatch('click');
  await page.flush();
  assert.equal(page.doc.getElementById('use-dialog').open, false);
  page.advance(2 * 60_000); // 越过重置点：归零刷新正常触发
  tick();
  await page.flush(10);
  assert.equal(page.fetchCalls.length, 2);
});

test('页面运行时（T-50/T-51）：确认弹窗 —— 页内 dialog、标题 / 正文 / 按钮逐字、默认焦点取消；取消 / Esc 零出站', async () => {
  const page = loadPage();
  page.setResponder(async () => okSummary());
  await page.handshake();
  assert.equal(page.fetchCalls.length, 1);
  const dialog = page.doc.getElementById('use-dialog');
  // 打开（5h 组）
  page.doc.getElementById('btn-use-5h').dispatch('click');
  await page.flush();
  assert.equal(dialog.open, true); // 页内 <dialog>（非浏览器原生弹窗）
  assert.equal(page.doc.activeElement?.id, 'btn-use-cancel'); // 默认焦点在「取消」
  assert.equal(page.doc.getElementById('use-dialog-title').innerText, '使用5 小时重置卡？'); // 模板逐字不加空格（裁决 4）
  assert.equal(
    page.doc.getElementById('use-dialog-desc').innerText,
    '将消耗 1 张5 小时重置卡（有效期至 12-23 12:00），把5 小时额度回满。此操作不可撤销。',
  ); // 有效期 = 该组最早过期的可用卡
  assert.equal(page.doc.getElementById('btn-use-confirm').className.includes('danger'), true);
  // Esc 关闭（空闲）→ 零出站
  dialog.dispatch('cancel');
  await page.flush();
  assert.equal(dialog.open, false);
  assert.equal(page.fetchCalls.length, 1);
  // 再打开 → 点取消 → 零出站；焦点归位
  page.doc.getElementById('btn-use-5h').dispatch('click');
  await page.flush();
  assert.equal(dialog.open, true);
  page.doc.getElementById('btn-use-cancel').dispatch('click');
  await page.flush();
  assert.equal(dialog.open, false);
  assert.equal(page.fetchCalls.length, 1);
  assert.equal(page.doc.activeElement?.id, 'btn-use-5h'); // 关闭后焦点归位（AC-11-1）
  // 周组按钮禁用（fixture 无可用卡）→ 点击不打开弹窗、内容不变（openUseDialog 只在按钮启用时打开）
  page.doc.getElementById('btn-use-week').dispatch('click');
  await page.flush();
  assert.equal(dialog.open, false); // 上一步已关闭；禁用按钮不触发打开
  assert.equal(page.doc.getElementById('use-dialog-title').innerText, '使用5 小时重置卡？');
});

test('页面运行时（T-55/T-58）：确认使用 → 恰 1 次写请求、提交中全禁用 + 「正在使用…」、成功文案与焦点归位', async () => {
  const page = loadPage();
  page.setResponder(async () => okSummary());
  await page.handshake();
  let release;
  const gate = new Promise((resolve) => {
    release = resolve;
  });
  let confirmCount = 0;
  page.setResponder(async (url, init) => {
    if (String(url).endsWith('/reset-use')) {
      confirmCount += 1;
      assert.equal(init.method, 'POST');
      const body = JSON.parse(init.body);
      assert.deepEqual(Object.keys(body).sort(), ['recordId', 'resetType']); // 0.3.0 / AC-25：{ resetType, recordId }
      assert.equal(body.resetType, 'FIVE_HOUR');
      assert.equal(body.recordId, 990001); // = fixture 该组 card（cards[0]，最早过期）的 recordId
      await gate; // 在途：第二个确认进入不了
      return { status: 200, body: { ok: true, result: 'success', message: '已使用 1 张5 小时重置卡，额度已回满，稍后自动刷新', updatedAt: page.now(), summary: okSummary({ __now: page.now() }).summary } };
    }
    return okSummary({ __now: page.now() });
  });
  const dialog = page.doc.getElementById('use-dialog');
  page.doc.getElementById('btn-use-5h').dispatch('click');
  await page.flush();
  // 连点确认（提交中兜底）
  page.doc.getElementById('btn-use-confirm').dispatch('click');
  page.doc.getElementById('btn-use-confirm').dispatch('click');
  page.doc.getElementById('btn-use-confirm').dispatch('click');
  await page.flush();
  assert.equal(dialog.open, true); // 提交中弹窗未关闭
  assert.equal(page.doc.getElementById('btn-use-confirm').disabled, true);
  assert.equal(page.doc.getElementById('btn-use-cancel').disabled, true);
  assert.equal(page.doc.getElementById('btn-use-confirm').innerText, '正在使用…');
  assert.equal(page.doc.getElementById('btn-use-5h').disabled, true); // 两组按钮禁用
  assert.equal(page.doc.getElementById('btn-use-week').disabled, true);
  assert.equal(page.doc.getElementById('btn-use-week').innerText, '正在使用…');
  assert.equal(page.doc.getElementById('btn-refresh').disabled, true); // 页面「刷新」禁用
  assert.equal(page.doc.getElementById('use-dialog').getAttribute('aria-busy'), 'true');
  assert.equal(page.doc.getElementById('use-dialog-status').innerText, '正在使用…');
  // 提交中 Esc 不关闭（T-24-3）
  dialog.dispatch('cancel', { preventDefault: () => { dialog._preventDefaultCalled = true; } });
  assert.equal(dialog._preventDefaultCalled, true);
  assert.equal(dialog.open, true);
  assert.equal(confirmCount, 1); // 连点不产生第 2 次写请求（AC-11-5）
  release();
  await page.flush(10);
  assert.equal(dialog.open, false); // 成功 → 弹窗关闭
  assert.equal(confirmCount, 1);
  assert.equal(page.doc.getElementById('reset-status').innerText, '已使用 1 张5 小时重置卡，额度已回满，稍后自动刷新');
  assert.equal(page.doc.getElementById('reset-status').className.includes('ok'), true);
  assert.equal(page.doc.getElementById('btn-refresh').disabled, false); // 提交结束恢复
  // 成功后（窗口已用归零）按钮可能禁用 → 焦点归位到状态行（role=status，读屏可感知）
  assert.ok(['btn-use-5h', 'reset-status'].includes(page.doc.activeElement?.id), `焦点归位：${page.doc.activeElement?.id}`);
});

test('页面运行时（T-59）：失败映射固定文案（业务失败 / 结果未知）、不追加请求、按钮按当前状态恢复', async () => {
  for (const scenario of [
    { result: 'business', message: '重置卡使用失败，请刷新后重试' },
    { result: 'card_unavailable', message: '指定的重置卡不可用，请刷新后重试' },
    { result: 'in_progress', message: '已有重置操作进行中，请稍候' },
  ]) {
    const page = loadPage();
    page.setResponder(async () => okSummary());
    await page.handshake();
    page.setResponder(async (url) => {
      if (String(url).endsWith('/reset-use')) return { status: 200, body: { ok: false, result: scenario.result, message: scenario.message } };
      return okSummary();
    });
    page.doc.getElementById('btn-use-5h').dispatch('click');
    await page.flush();
    page.doc.getElementById('btn-use-confirm').dispatch('click');
    await page.flush(10);
    assert.equal(page.doc.getElementById('use-dialog').open, false);
    assert.equal(page.doc.getElementById('reset-status').innerText, scenario.message);
    assert.equal(page.doc.getElementById('reset-status').className.includes('danger'), true);
    assert.equal(page.doc.getElementById('btn-use-5h').disabled, false); // 按钮按当前状态恢复
    assert.equal(page.fetchCalls.filter((call) => String(call.url).endsWith('/reset-use')).length, 1); // 不追加任何请求
  }
  // 结果未知（网络失败 / 非 2xx / 不可解析）→ 固定文案「未能确认重置结果…」
  const page = loadPage();
  page.setResponder(async () => okSummary());
  await page.handshake();
  page.setResponder(async (url) => {
    if (String(url).endsWith('/reset-use')) return { status: 500, body: { error: { code: 'internal', message: 'boom' } } }; // 非 2xx：不走重放
    return okSummary();
  });
  page.doc.getElementById('btn-use-5h').dispatch('click');
  await page.flush();
  const before = page.fetchCalls.length;
  page.doc.getElementById('btn-use-confirm').dispatch('click');
  await page.flush(10);
  assert.equal(page.doc.getElementById('reset-status').innerText, '未能确认重置结果，请刷新后查看额度');
  assert.equal(page.fetchCalls.filter((call) => String(call.url).endsWith('/reset-use')).length, 1); // 任何失败都不重放（T-18-2）
  assert.equal(page.fetchCalls.length, before + 1);
});

test('页面运行时（T-18-2 / R2）：写路由收到 401 → 不重放、不重取 token，恰 1 次写请求，按「结果未知」提示', async () => {
  const page = loadPage();
  page.setResponder(async () => okSummary());
  await page.handshake();
  const postedBefore = page.posted.length;
  const fetchBefore = page.fetchCalls.length;
  // 只读 api() 的 401 分支：token 置空 + 重发 token-request + 重放；写路由 postOnce() 不得走这条分支
  page.setResponder(async (url, init) => {
    if (String(url).endsWith('/reset-use')) {
      assert.equal(init.method, 'POST');
      return { status: 401, body: { error: { code: 'unauthorized', message: 'token expired secret-path' } } };
    }
    return okSummary();
  });
  page.doc.getElementById('btn-use-5h').dispatch('click');
  await page.flush();
  page.doc.getElementById('btn-use-confirm').dispatch('click');
  await page.flush(14);
  const writes = page.fetchCalls.slice(fetchBefore).filter((call) => String(call.url).endsWith('/reset-use'));
  assert.equal(writes.length, 1); // 401 之后没有第 2 次写请求（T-18 终审证据）
  assert.equal(page.posted.length, postedBefore); // 未重发 subdeck:token-request（没有触发 401 重取 token）
  assert.equal(page.doc.getElementById('reset-status').innerText, '未能确认重置结果，请刷新后查看额度'); // 宿主 401 与「已发出但响应丢失」统一按结果未知
  assert.equal(page.doc.getElementById('reset-status').className.includes('danger'), true);
  assert.equal(page.doc.getElementById('use-dialog').open, false);
  assert.equal(page.doc.getElementById('btn-use-5h').disabled, false); // 按钮按当前状态恢复
  assert.equal(page.doc.getElementById('btn-refresh').disabled, false);
  assert.doesNotMatch(page.doc.body.innerText, /token expired|unauthorized|secret-path/); // 上游 / 宿主原文不上页面
  assert.equal(page.fetchCalls.length, fetchBefore + 1); // 没有任何自动刷新 / 轮询
  // 写路由的 401 不置空 token：后续只读刷新仍用原 token、照常成功
  page.setResponder(async () => okSummary());
  page.doc.getElementById('btn-refresh').dispatch('click');
  await page.flush(10);
  assert.equal(page.fetchCalls.at(-1).init.headers.authorization, 'Bearer tok-0001');
  assert.match(page.text('refresh-status'), /已更新/);
  assert.equal(page.fetchCalls.filter((call) => String(call.url).endsWith('/reset-use')).length, 1);
});

test('页面运行时：自动刷新按配置间隔链式调度；关闭时不调度；页面不可见时跳过；MCP 月额度卡空明细与「近 3 天」空态并存', async () => {
  const page = loadPage();
  const body = okSummary();
  body.summary.autoRefreshSec = null; // off
  body.summary.blocks.detailMcp = { state: 'ok', updatedAt: page.now(), totalCalls: null, items: [] };
  page.setResponder(async () => body);
  await page.handshake();
  assert.match(page.text('head-meta'), /不自动刷新/);
  assert.equal([...page.timers.timeouts.values()].some((timer) => timer.ms === 300_000), false); // 关闭：不调度
  assert.match(page.text('detail-mcp-body'), /近 3 天暂无 MCP 调用/); // 明细半区空态
  assert.match(page.text('quota-grid'), /本月工具明细（1）/); // 月额度卡明细保留（两处文案明确区分）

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

test('页面运行时（T-34/T-67）：上游 HTML 字符串按纯文本渲染 —— 不创建对应元素、不写入 class / href / src；SVG 无禁用标签', async () => {
  const page = loadPage();
  const body = okSummary();
  body.summary.level = '<img src=x onerror=alert(1)>';
  body.summary.blocks.activity.summary.peakDailyTokensDate = '<svg onload=alert(1)>';
  body.summary.blocks.detailModel.models = [
    { name: '<svg onload=alert(1)>', cached: 1, uncached: 2, output: 3, total: 6 },
  ];
  body.summary.blocks.detailMcp.items = [{ name: '<a href="javascript:alert(1)">x</a>', calls: 1, share: null }];
  body.summary.blocks.quota.limits[2].usageDetails = [{ name: '<script>alert(1)</script>', value: 1, unit: null }];
  page.setResponder(async () => body);
  await page.handshake();
  // T1：模型名 / MCP 名在「统计」面板内；桩的 #content.innerText 不含隐藏的直接子面板 → 先切到统计标签再断言
  clickTab(page, 'stats');
  const content = page.doc.getElementById('content');
  const headMeta = page.doc.getElementById('head-meta');
  const rendered = [...content.queryAll(() => true), ...headMeta.queryAll(() => true)];
  assert.match(headMeta.innerText, /<img src=x onerr… 智谱国内 · 更新于/); // 档位截断显示（原样作为文字）
  assert.match(content.innerText, /<svg onload=alert\(1\)>/); // 模型名原样文本
  assert.match(content.innerText, /<a href="javascript:alert\(1\)">x<\/a>/); // MCP 名原样文本
  const tags = new Set(rendered.map((el) => el.tagName));
  for (const forbidden of ['IMG', 'A', 'SCRIPT', 'IFRAME', 'CANVAS']) assert.equal(tags.has(forbidden), false, `不应创建 ${forbidden} 元素`);
  // MCP 月额度卡的「本月工具明细」默认折叠：上游 <script> 名在 DOM 中以文本存在（textContent 不受 hidden 影响）
  assert.match(page.doc.getElementById('quota-grid').textContent, /<script>alert\(1\)<\/script>/);
  for (const element of rendered) {
    assert.equal(element.getAttribute('href'), null);
    assert.equal(element.getAttribute('src'), null);
    assert.doesNotMatch(element.className, /[<>"]/);
  }
  // SVG 子元素只允许安全标签（rect / title / text / defs / pattern / circle）
  const svgTags = new Set(page.doc.getElementById('content').queryAll((el) => el.ownerDocument !== undefined).map((el) => el.tagName));
  for (const forbidden of ['IMAGE', 'USE', 'STYLE', 'ANIMATE', 'SET', 'FOREIGNOBJECT']) {
    assert.equal(svgTags.has(forbidden), false, `SVG 不应包含 ${forbidden}`);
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

/* ==================== T1 多标签布局（02 §13）：常驻渲染 + 容器 hidden 切换；切换零出站 ==================== */

test('页面运行时（T1 / 02 §13.2–13.5）：默认「额度」；点击与方向键切换只互换 aria-selected / tabindex / 面板 hidden 并聚焦新标签，零出站、不重渲染；加载态骨架随标签分组；焦点归位守卫', async () => {
  const page = loadPage();
  // 加载态（握手前）：标签栏可见，默认显示额度骨架组；加载中切换只换骨架组，零出站
  await page.flush();
  assert.equal(page.visible('tab-bar'), true);
  assert.equal(page.visible('page-loading'), true);
  assert.equal(page.doc.getElementById('loading-quota').hidden, false);
  assert.equal(page.doc.getElementById('loading-stats').hidden, true);
  clickTab(page, 'stats');
  assert.equal(page.api.state.activeTab, 'stats');
  assert.equal(page.doc.getElementById('loading-stats').hidden, false);
  assert.equal(page.doc.getElementById('loading-quota').hidden, true);
  clickTab(page, 'quota');
  assert.equal(page.doc.getElementById('loading-quota').hidden, false);
  assert.equal(page.fetchCalls.length, 0);

  page.setResponder(async () => okSummary());
  await page.handshake();
  const quotaTab = page.doc.getElementById('tab-quota');
  const statsTab = page.doc.getElementById('tab-stats');
  const bar = page.doc.getElementById('tab-bar');
  // needle #65「额度」/ #66「统计」/ #67「视图」逐字 + 结构语义（tablist / tab / tabpanel / aria-controls ↔ 面板 id）
  assert.equal(quotaTab.innerText, '额度');
  assert.equal(statsTab.innerText, '统计');
  assert.equal(bar.getAttribute('aria-label'), '视图');
  assert.equal(bar.getAttribute('role'), 'tablist');
  assert.equal(bar.children.length, 2); // 无图标、无计数、无徽标：只有两个标签按钮
  for (const [tab, panelId] of [[quotaTab, 'tabpanel-quota'], [statsTab, 'tabpanel-stats']]) {
    assert.equal(tab.tagName, 'BUTTON');
    assert.equal(tab.getAttribute('type'), 'button');
    assert.equal(tab.getAttribute('role'), 'tab');
    assert.equal(tab.getAttribute('aria-controls'), panelId);
    const panel = page.doc.getElementById(panelId);
    assert.equal(panel.getAttribute('role'), 'tabpanel');
    assert.equal(panel.getAttribute('aria-labelledby'), tab.id);
    assert.equal(panel.getAttribute('tabindex'), '0'); // Tab 从标签进入面板有确定停靠点
  }
  assert.deepEqual(tabState(page), TAB_DEFAULT_STATE);
  assert.equal(page.doc.getElementById('page-loading').hidden, true);
  assert.equal(page.visible('tab-bar'), true);
  // 常驻渲染：隐藏的统计面板同样已渲染（两个面板的数据来自同一份 summary）
  assert.match(page.text('quota-grid'), /87\.3/);
  assert.match(page.text('reset-section'), /5 小时重置卡/);
  assert.match(page.text('expiry-notice'), /智谱用量接口未提供订阅到期时间/);
  assert.match(page.text('panel-activity'), /活跃度（近 7 天）/);
  assert.match(page.text('panel-detail'), /用量明细（近 3 天）/);
  // 面板归属：额度 = 套餐额度 + 重置卡 + 到期条 + 脚注；统计 = 活跃度 + 用量明细（含峰谷说明条）；弹窗仍在 main 之外
  for (const id of ['quota-h', 'reset-section', 'expiry-notice']) assert.equal(inside(page, id, 'tabpanel-quota'), true, `${id} 应在额度面板`);
  for (const id of ['panel-activity', 'panel-detail', 'peak-note']) assert.equal(inside(page, id, 'tabpanel-stats'), true, `${id} 应在统计面板`);
  for (const id of ['quota-h', 'reset-section', 'expiry-notice']) assert.equal(inside(page, id, 'tabpanel-stats'), false, id);
  for (const id of ['panel-activity', 'panel-detail']) assert.equal(inside(page, id, 'tabpanel-quota'), false, id);
  const quotaPanel = page.doc.getElementById('tabpanel-quota');
  assert.equal(quotaPanel.queryAll((el) => el.className.split(/\s+/).includes('footnote')).length, 1);
  assert.equal(page.doc.getElementById('panel-detail').queryAll((el) => el.id === 'peak-note').length, 1);
  assert.equal(inside(page, 'use-dialog', 'content'), false);

  // 点击「统计」：只换状态与焦点；零出站、不重渲染（DOM 节点身份不变）、summary 不变
  const fetchBefore = page.fetchCalls.length;
  const postedBefore = page.posted.length;
  const gridFirst = page.doc.getElementById('quota-grid').firstChild;
  const activityFirst = page.doc.getElementById('activity-body').firstChild;
  const summaryBefore = page.api.state.summary;
  const statusBefore = page.text('refresh-status');
  clickTab(page, 'stats');
  assert.deepEqual(tabState(page), TAB_STATS_STATE);
  assert.equal(page.doc.activeElement?.id, 'tab-stats'); // 选中并显式聚焦
  assert.equal(page.fetchCalls.length, fetchBefore);
  assert.equal(page.posted.length, postedBefore);
  assert.equal(page.api.state.summary, summaryBefore);
  assert.equal(page.doc.getElementById('quota-grid').firstChild, gridFirst);
  assert.equal(page.doc.getElementById('activity-body').firstChild, activityFirst);
  assert.equal(page.text('refresh-status'), statusBefore); // 切换不播报、不改写读屏状态
  // ← 回「额度」、→ 再到「统计」（自动激活 + 焦点随标签移动；不自动跳进面板）
  assert.equal(pressArrowOn(page, 'stats', 'ArrowLeft').prevented, true);
  assert.deepEqual(tabState(page), TAB_DEFAULT_STATE);
  assert.equal(page.doc.activeElement?.id, 'tab-quota');
  assert.equal(pressArrowOn(page, 'quota', 'ArrowRight').prevented, true);
  assert.deepEqual(tabState(page), TAB_STATS_STATE);
  assert.equal(page.doc.activeElement?.id, 'tab-stats');
  // 非方向键不处理、不拦截默认行为；点击已选中的标签不改变状态
  assert.equal(pressArrowOn(page, 'stats', 'Enter').prevented, false);
  assert.equal(tabState(page).activeTab, 'stats');
  clickTab(page, 'stats');
  assert.deepEqual(tabState(page), TAB_STATS_STATE);
  assert.equal(page.fetchCalls.length, fetchBefore);
  // 焦点归位守卫（02 §13.9-4，兜底）：归位目标落在当前隐藏的面板内 → 改聚焦当前标签
  page.api.state.focusAfterRender = 'btn-use-5h'; // 额度面板内的按钮，此时额度面板隐藏
  page.api.render();
  assert.equal(page.doc.activeElement?.id, 'tab-stats');
  clickTab(page, 'quota');
  page.api.state.focusAfterRender = 'btn-activity-data'; // 统计面板内的按钮，此时统计面板隐藏
  page.api.render();
  assert.equal(page.doc.activeElement?.id, 'tab-quota');
  // 归位目标在当前可见面板内：行为不变（焦点回到触发按钮）
  page.api.state.focusAfterRender = 'btn-mcp-toggle';
  page.api.render();
  assert.equal(page.doc.activeElement?.id, 'btn-mcp-toggle');
});

test('页面运行时（T1 / 02 §13.4、§13.7）：停在「统计」刷新后仍是统计且两个面板同时重绘；隐藏的额度面板内倒计时照常走动且不产生请求；页面级空态 / 错误隐藏标签栏；重新打开回默认「额度」', async () => {
  const start = Date.now();
  const page = loadPage({ startNow: start });
  const body = okSummary({ __now: start });
  body.summary.blocks.quota.limits[0].nextResetAt = start + 2 * 60_000 + 30_000; // 2 分 30 秒后
  page.setResponder(async () => body);
  await page.handshake();
  clickTab(page, 'stats');
  assert.deepEqual(tabState(page), TAB_STATS_STATE);
  // 主题切换只影响 CSS：标签保持
  page.message({ source: 'subdeck', type: 'subdeck:theme', payload: { theme: 'light' } });
  assert.equal(page.doc.documentElement.dataset.theme, 'light');
  assert.equal(page.api.state.activeTab, 'stats');
  // 停在统计标签触发一轮刷新：仍是统计；可见的统计面板与隐藏的额度面板同时更新（出站仍是一轮，与标签无关）
  const next = okSummary({ __now: page.now() });
  next.summary.blocks.quota.limits[0].remaining = 55.5;
  next.summary.blocks.quota.limits[0].used = 44.5;
  next.summary.blocks.quota.limits[0].nextResetAt = page.now() + 2 * 60_000 + 30_000;
  next.summary.blocks.activity.summary.totalTokens = 3_210_987_654; // → 3.21B
  next.summary.blocks.detailModel.metrics[0].value = 987_654_321; // → 987.7M
  page.setResponder(async () => next);
  const fetchBefore = page.fetchCalls.length;
  page.doc.getElementById('btn-refresh').dispatch('click');
  await page.flush(10);
  assert.equal(page.fetchCalls.length, fetchBefore + 1); // 页面只调插件 API 一次（一轮 5 GET 由插件进程发出）
  assert.deepEqual(tabState(page), TAB_STATS_STATE);
  assert.equal(page.doc.activeElement?.id, 'tab-stats'); // 刷新不抢焦点、不重置标签（桩的点击不移动焦点）
  assert.match(page.text('activity-body'), /3\.21B/);
  assert.match(page.text('detail-tiles'), /987\.7M/);
  assert.match(page.text('quota-grid'), /55\.5/); // 隐藏面板同步重绘
  // 隐藏的额度面板内倒计时照常走动（updateCountdowns 扫描全部 [data-next-reset]，与可见性无关），不产生请求
  assert.match(page.text('quota-grid'), /3 分钟后 · /); // 2 分 30 秒 → 分钟向上取整
  page.advance(60_000);
  for (const timer of page.timers.intervals.values()) timer.fn();
  await page.flush();
  assert.match(page.text('quota-grid'), /2 分钟后 · /); // 隐藏的额度面板内文本已随假时钟更新
  assert.equal(page.api.state.activeTab, 'stats'); // 归零前不切标签、不刷新
  assert.equal(page.fetchCalls.length, fetchBefore + 1);
  // 切回额度：直接看到走动中的倒计时与刷新后的数据，无需再出站
  clickTab(page, 'quota');
  assert.deepEqual(tabState(page), TAB_DEFAULT_STATE);
  assert.equal(page.fetchCalls.length, fetchBefore + 1);
  assert.equal(page.visible('tab-quota'), true);

  // 页面级空态（未配置 Key）：没有可切换的内容 → 标签栏隐藏；重新配置后恢复
  const empty = okSummary({ __now: page.now() });
  empty.summary.configured = false;
  page.setResponder(async () => empty);
  page.doc.getElementById('btn-refresh').dispatch('click');
  await page.flush(10);
  assert.equal(page.visible('page-empty'), true);
  assert.equal(page.visible('tab-bar'), false);
  page.setResponder(async () => next);
  page.doc.getElementById('btn-empty-refresh').dispatch('click');
  await page.flush(10);
  assert.equal(page.visible('tab-bar'), true);
  assert.deepEqual(tabState(page), TAB_DEFAULT_STATE); // 空态期间 activeTab 仍为额度（未改）

  // 页面级错误（五区块同因全失败）：标签栏隐藏；「重试」恢复后显示
  const allDown = okSummary({ __now: page.now() });
  for (const key of ['quota', 'reset', 'activity', 'detailModel', 'detailMcp']) {
    allDown.summary.blocks[key] = { state: 'error', error: { code: 'auth', message: 'API Key 无效或无权限，请到插件配置中检查' } };
  }
  page.setResponder(async () => allDown);
  page.doc.getElementById('btn-refresh').dispatch('click');
  await page.flush(10);
  assert.equal(page.visible('page-error'), true);
  assert.equal(page.visible('tab-bar'), false);
  page.setResponder(async () => next);
  page.doc.getElementById('btn-page-retry').dispatch('click');
  await page.flush(10);
  assert.equal(page.visible('tab-bar'), true);
  // 区块级失败不隐藏、不禁用、不改写标签（02 §13.7）：统计端点失败时停在额度标签看不到任何错误
  const statsDown = okSummary({ __now: page.now() });
  statsDown.summary.blocks.activity = { state: 'error', error: { code: 'upstream', message: '智谱服务暂时不可用，请稍后重试' } };
  page.setResponder(async () => statsDown);
  page.doc.getElementById('btn-refresh').dispatch('click');
  await page.flush(10);
  assert.equal(page.visible('tab-bar'), true);
  assert.equal(page.doc.getElementById('tab-stats').disabled, false);
  assert.equal(page.doc.getElementById('tab-stats').getAttribute('aria-selected'), 'false');
  assert.equal(page.visible('page-error'), false);
  assert.deepEqual(tabState(page), TAB_DEFAULT_STATE);

  // 握手 / 接口不可达的页面级错误：标签栏同样隐藏
  const broken = loadPage();
  broken.setResponder(async () => {
    throw new Error('connect ECONNREFUSED 10.0.0.5');
  });
  await broken.handshake();
  assert.equal(broken.visible('page-error'), true);
  assert.equal(broken.visible('tab-bar'), false);
  assert.equal(broken.api.state.activeTab, 'quota');

  // 会话内记忆 vs 重开回落：切到统计后保持；重新打开（新的页面实例）回到默认「额度」
  clickTab(page, 'stats');
  assert.equal(page.api.state.activeTab, 'stats');
  page.setResponder(async () => next);
  page.doc.getElementById('btn-refresh').dispatch('click');
  await page.flush(10);
  assert.equal(page.api.state.activeTab, 'stats');
  const reopened = loadPage();
  reopened.setResponder(async () => next);
  await reopened.handshake();
  assert.deepEqual(tabState(reopened), TAB_DEFAULT_STATE);
});

test('页面运行时（T1 / 02 §13.4）：确认弹窗打开或提交中时点标签 / 按方向键均被守卫拦下（不切换、不动焦点、零出站）；关闭后仍在额度标签且可切换', async () => {
  const page = loadPage();
  page.setResponder(async () => okSummary());
  await page.handshake();
  page.doc.getElementById('btn-use-5h').dispatch('click');
  await page.flush();
  assert.equal(page.doc.getElementById('use-dialog').open, true);
  const fetchBefore = page.fetchCalls.length;
  clickTab(page, 'stats');
  assert.deepEqual(tabState(page), TAB_DEFAULT_STATE);
  assert.equal(page.doc.activeElement?.id, 'btn-use-cancel'); // 焦点仍在弹窗的「取消」上
  assert.equal(pressArrowOn(page, 'quota', 'ArrowRight').prevented, false); // 弹窗打开时标签栏按键处理器直接返回：不拦截、不切换
  assert.equal(page.api.state.activeTab, 'quota');
  assert.equal(page.fetchCalls.length, fetchBefore);
  // 提交中：弹窗保持打开（原生 modal 挡住页面），守卫同样拦下
  page.doc.getElementById('btn-use-confirm').dispatch('click');
  assert.equal(page.api.state.submitting, true);
  clickTab(page, 'stats');
  assert.equal(pressArrowOn(page, 'quota', 'ArrowRight').prevented, false);
  assert.deepEqual(tabState(page), TAB_DEFAULT_STATE);
  assert.equal(page.doc.getElementById('use-dialog').open, true);
  assert.equal(page.doc.activeElement?.id, 'use-dialog'); // 提交中先聚焦 dialog 本身（既有行为不变）
  await page.flush(12);
  // 响应返回：弹窗关闭，仍在额度标签，焦点归位到「使用重置卡」按钮
  assert.equal(page.doc.getElementById('use-dialog').open, false);
  assert.equal(page.api.state.submitting, false);
  assert.deepEqual(tabState(page), TAB_DEFAULT_STATE);
  assert.equal(page.doc.activeElement?.id, 'btn-use-5h');
  assert.equal(page.fetchCalls.filter((call) => String(call.url).endsWith('/reset-use')).length, 1);
  assert.equal(page.visible('tab-bar'), true);
  // 关闭后可切换
  clickTab(page, 'stats');
  assert.deepEqual(tabState(page), TAB_STATS_STATE);
  // 使用结果的行内状态在额度面板内；切到统计不显示它（hidden 面板移出可访问性树）
  assert.equal(inside(page, 'reset-status', 'tabpanel-quota'), true);
});

/* ==================== T1b 抛光（03 §13.7 裁决）：PEAK 纹理可见、图表标签不裁不压柱、指标井提示行分隔 ==================== */

test('页面运行时（T1b / AC-14-2 / AC-29）：PEAK 纹理覆盖层存在且不被 .bar 类覆盖、文档内仅一个 pattern；合并图柱区留出标签带与基线；首末标签贴边；峰值标注不压柱；MCP 点线在柱之上', async () => {
  const page = loadPage();
  page.setResponder(async () => okSummary());
  await page.handshake();
  clickTab(page, 'stats');
  const doc = page.doc;
  const svgOf = (id) => doc.getElementById(id).queryAll((el) => el.tagName === 'SVG');
  const byClass = (root, cls) => root.queryAll((el) => (el.getAttribute('class') || '').split(/\s+/).includes(cls));
  const hasClass = (el, cls) => (el.getAttribute('class') || '').split(/\s+/).includes(cls);
  const ancestryHas = (node, ancestor) => {
    for (let cur = node; cur; cur = cur.parentNode) if (cur === ancestor) return true;
    return false;
  };
  // 0.3.0：activity-body 只有一张合并 SVG（Tokens 柱 + MCP 点线）；趋势图仍一张
  const [mergedSvg] = svgOf('activity-body');
  const [trendSvg] = svgOf('detail-trend');
  assert.equal(svgOf('activity-body').length, 1);
  const HEIGHT = 144;
  const AXIS_BAND = 16;

  // ① PEAK 纹理：文档内恰一个 <pattern>（id 为代码常量），定义在趋势图 SVG 内；合并图不内嵌 pattern
  const patterns = doc.body.queryAll((el) => el.tagName === 'PATTERN');
  assert.equal(patterns.length, 1);
  assert.equal(patterns[0].id, 'glm-quota-pattern-stripe');
  assert.equal(ancestryHas(patterns[0], trendSvg), true);
  assert.equal(mergedSvg.queryAll((el) => el.tagName === 'PATTERN').length, 0);
  // fixture：4 桶，periodTypes = OFF_PEAK / PEAK / OFF_PEAK / WEIRD → 恰一个高峰桶
  const overlays = byClass(trendSvg, 'bar-peak-pattern');
  assert.equal(overlays.length, 1);
  assert.equal(overlays[0].getAttribute('fill'), 'url(#glm-quota-pattern-stripe)');
  assert.equal(hasClass(overlays[0], 'bar'), false); // 不得带 .bar：其 CSS fill 会覆盖表现属性（首轮遗留，纹理不可见）
  // 覆盖层与所属高峰桶的矩形完全重合
  const trendBars = byClass(trendSvg, 'bar');
  assert.equal(trendBars.length, 4);
  for (const attr of ['x', 'y', 'width', 'height']) {
    assert.equal(overlays[0].getAttribute(attr), trendBars[1].getAttribute(attr), `覆盖层 ${attr} 应与 PEAK 桶一致`);
  }
  assert.equal(byClass(mergedSvg, 'bar-peak-pattern').length, 0);

  // ② 标签带与基线：每张图恰一条基线，位于柱区与标签带之间（y = 高 − 标签带 − 0.5）；柱底不越过基线
  for (const [svg, height] of [[mergedSvg, HEIGHT], [trendSvg, HEIGHT]]) {
    const baselines = byClass(svg, 'chart-baseline');
    assert.equal(baselines.length, 1);
    assert.equal(baselines[0].tagName, 'LINE');
    assert.equal(Number(baselines[0].getAttribute('y1')), height - AXIS_BAND - 0.5);
    assert.equal(baselines[0].getAttribute('y2'), baselines[0].getAttribute('y1'));
    for (const bar of byClass(svg, 'bar')) {
      assert.ok(Number(bar.getAttribute('y')) + Number(bar.getAttribute('height')) <= height - AXIS_BAND - 1, '柱底应在基线上方');
    }
    // 轴标签整行落在标签带内（基线 = 高 − 5，其下仍有 descent）：不压柱
    const axis = byClass(svg, 'axis');
    assert.ok(axis.length >= 1);
    for (const label of axis) {
      assert.equal(Number(label.getAttribute('y')), height - 5);
      assert.ok(Number(label.getAttribute('y')) - 12 >= height - AXIS_BAND - 1, '轴标签应在基线下方');
    }
  }
  // MCP 圆点全部落在绘图区内（基线上方、顶部标注带之下），折线在圆点之下绘制（文档顺序：先 line 后 circle）
  const dots = byClass(mergedSvg, 'mcp-dot');
  const mcpLines = byClass(mergedSvg, 'mcp-line');
  assert.equal(dots.length, 7);
  assert.equal(mcpLines.length, 6);
  for (const dot of dots) {
    assert.ok(Number.isFinite(Number(dot.getAttribute('cy'))));
    assert.ok(Number(dot.getAttribute('cy')) <= HEIGHT - AXIS_BAND && Number(dot.getAttribute('cy')) >= 16);
    assert.match(dot.getAttribute('cx'), /^\d+(\.\d+)?%$/);
  }
  const mergedChildren = mergedSvg.children;
  const firstLineIndex = mergedChildren.findIndex((child) => hasClass(child, 'mcp-line'));
  const firstDotIndex = mergedChildren.findIndex((child) => hasClass(child, 'mcp-dot'));
  assert.ok(firstLineIndex > 0 && firstDotIndex > firstLineIndex, '绘制顺序：折线在圆点之前（点线压在柱上）');

  // ③ 首末标签贴边：首槽 start @0%；峰值标注（末槽）end @100% 且落在顶部标注带内、不压柱
  for (const svg of [mergedSvg, trendSvg]) {
    assert.equal(byClass(svg, 'axis')[0].getAttribute('text-anchor'), 'start');
    assert.equal(byClass(svg, 'axis')[0].getAttribute('x'), '0%');
  }
  const peakLabels = byClass(mergedSvg, 'bar-label');
  assert.equal(peakLabels.length, 1);
  assert.equal(peakLabels[0].getAttribute('text-anchor'), 'end');
  assert.equal(peakLabels[0].getAttribute('x'), '100%');
  assert.ok(Number(peakLabels[0].getAttribute('y')) < 16, '峰值标注应在顶部标注带内');
  for (const bar of byClass(mergedSvg, 'bar')) assert.ok(Number(bar.getAttribute('y')) >= 16, '合并图柱顶不得进入标注带');
  // 7 槽时轴标签为下标 0 / 5：末标签（倒数第二槽）贴右
  const axis7 = byClass(mergedSvg, 'axis');
  assert.equal(axis7.length, 2);
  assert.equal(axis7[1].getAttribute('text-anchor'), 'end');
  assert.equal(axis7[1].getAttribute('x'), '100%');

  // ④ 49 桶（真实只读验证观测到的分桶数）：末桶恰是最后一个被标注的桶 → end @100%；高峰桶各有一层纹理
  const start3 = page.now() - 2 * 86_400_000;
  const many = okSummary({ __now: page.now() });
  many.summary.blocks.detailModel.buckets = {
    items: Array.from({ length: 49 }, (_, i) => ({ at: start3 + i * 3_600_000, tokens: 1_000_000 * (i + 1), valid: true, peak: i >= 45 })),
  };
  page.setResponder(async () => many);
  page.doc.getElementById('btn-refresh').dispatch('click');
  await page.flush(10);
  const [trendSvg49] = svgOf('detail-trend');
  const axis49 = byClass(trendSvg49, 'axis');
  assert.equal(axis49.length, 5); // 0 / 12 / 24 / 36 / 48
  assert.equal(axis49.at(-1).getAttribute('text-anchor'), 'end');
  assert.equal(axis49.at(-1).getAttribute('x'), '100%');
  assert.equal(axis49[1].getAttribute('text-anchor'), 'middle');
  assert.equal(byClass(trendSvg49, 'bar-peak-pattern').length, 4);
  assert.equal(doc.body.queryAll((el) => el.tagName === 'PATTERN').length, 1);
});

test('页面运行时（T1b）：指标井提示行「完整值 ·」与趋势之间有分隔，窄屏折行时分隔符不落单；比率类指标无分隔', async () => {
  const page = loadPage();
  page.setResponder(async () => okSummary());
  await page.handshake();
  // HTML 元素的 class 由 h() 直接赋 className（桩的 getAttribute 不反映 className），这里按 className 匹配
  const classOf = (el) => (el.className || '').split(/\s+/);
  const wells = page.doc.getElementById('detail-tiles').queryAll((el) => classOf(el).includes('stat-well'));
  assert.equal(wells.length, 4);
  const hintOf = (well) => well.queryAll((el) => classOf(el).includes('stat-hint'))[0];
  const [total, average, hitRate, offPeak] = wells;
  for (const [well, fullValue] of [[total, '2,410,000,000'], [average, '803,000,000']]) {
    const hint = hintOf(well);
    assert.equal(hint.children.length, 2, '提示行 = [完整值 + 分隔] + 趋势');
    const [item, trend] = hint.children;
    assert.equal(classOf(item).includes('stat-hint-item'), true); // 「完整值 ·」为一组（nowrap）
    assert.equal(item.children[0].textContent, fullValue);
    const sep = item.children[1];
    assert.equal(sep.className, 'stat-hint-sep');
    assert.equal(sep.textContent, '·');
    assert.equal(sep.getAttribute('aria-hidden'), 'true');
    assert.match(trend.className, /^trend-(up|down)$/);
    assert.match(hint.innerText.replace(/\s+/g, ' '), new RegExp(`^${fullValue.replaceAll(',', ',')} · 较上一周期 [↑↓]`)); // 有「 · 」分隔，不再相连
  }
  assert.equal(hintOf(average).children[1].textContent, '较上一周期 ↓10.6%');
  assert.equal(hintOf(total).children[1].textContent, '较上一周期 ↑77.5%');
  for (const well of [hitRate, offPeak]) {
    const hint = hintOf(well);
    assert.equal(hint.queryAll((el) => el.className === 'stat-hint-sep').length, 0); // 比率类只有趋势，无分隔
    assert.equal(hint.children.length, 1);
  }
  assert.doesNotMatch(page.doc.getElementById('detail-tiles').innerText, /NaN|undefined|null|Infinity/);
});

test('页面运行时（0.2.1 / AC-21 / AC-22）：真实形状（modelUsage 无顶层 totalTokensUsage）经归一化后渲染分桶趋势图——柱数 = periodTypes 数、PEAK 纹理桶数 = periodTypes 中 PEAK 个数', async () => {
  // 原始响应 = 真实形状夹具（helpers.usageDetailBody 默认：顶层无 totalTokensUsage，按桶合计仅在各模型条目）
  const raw = usageDetailBody('MODEL');
  assert.equal(Object.hasOwn(raw.data.modelUsage, 'totalTokensUsage'), false); // 真实形状前提
  const block = normalizeUsageDetailResponse(raw, { usageType: 'MODEL', region: 'cn' });
  assert.equal(block.buckets.items.length, 4);
  assert.equal(block.buckets.items.filter((bucket) => bucket.peak).length, 1); // periodTypes = [OFF_PEAK, PEAK, OFF_PEAK, WEIRD]

  const page = loadPage();
  const body = okSummary();
  body.summary.blocks.detailModel = {
    state: 'ok', updatedAt: page.now(), granularity: block.granularity, metrics: block.metrics, models: block.models, buckets: block.buckets,
  };
  page.setResponder(async () => body);
  await page.handshake();
  clickTab(page, 'stats');
  const trendRoot = page.doc.getElementById('detail-trend');
  const svgs = trendRoot.queryAll((el) => el.tagName === 'SVG');
  assert.equal(svgs.length, 1);
  const cls = (el) => (el.getAttribute('class') || '').split(/\s+/);
  assert.equal(svgs[0].queryAll((el) => el.tagName === 'RECT' && cls(el).includes('bar')).length, 4); // 每桶一柱
  assert.equal(svgs[0].queryAll((el) => el.tagName === 'RECT' && cls(el).includes('bar-peak-pattern')).length, 1); // PEAK 纹理桶数 = PEAK 个数
  assert.match(page.text('detail-trend'), /分桶趋势/);
  assert.match(page.text('detail-trend'), /查看数据（4）/);
  // 数据表「类型」列与 periodTypes 对齐：第 2 桶（下标 1）为「高峰」，其余「非高峰」（WEIRD 按非高峰）
  const table = page.doc.getElementById('detail-trend-data-table');
  assert.ok(table);
  const typeCells = table.queryAll((el) => el.tagName === 'TD').filter((cell) => cell.textContent === '高峰' || cell.textContent === '非高峰');
  assert.deepEqual(typeCells.map((cell) => cell.textContent), ['非高峰', '高峰', '非高峰', '非高峰']);
});

/* ==================== 0.3.0 增量：重置卡自选 / 统计维度 / 合并图 / 当日档 / 键盘（AC-24～AC-30 / AC-33） ==================== */

const RANGE_LABEL_BY_PRESET = Object.freeze({
  day: '当日', last7: '近 7 天', last30: '近 30 天', last3: '近 3 天', custom: '自选日期',
});
const RANGE_DAYS_BY_PRESET = Object.freeze({ day: 1, last3: 3, last7: 7, last30: 30 });

/** 段控按钮列表（#range-{block} 的直接子按钮）。 */
function segsOf(page, block) {
  return page.doc.getElementById(`range-${block}`).queryAll((el) => clsOf(el).includes('seg'));
}
function segOf(page, block, preset) {
  return segsOf(page, block).find((el) => el.getAttribute('data-range') === preset);
}
function clickSeg(page, block, preset) {
  const seg = segOf(page, block, preset);
  seg.dispatch('click', { target: seg });
  return seg;
}
function pressKeyOn(page, block, preset, key) {
  const seg = segOf(page, block, preset);
  let prevented = false;
  seg.dispatch('keydown', { key, target: seg, preventDefault: () => { prevented = true; } });
  return { seg, prevented };
}
/** HTML 元素 class 经 className，SVG 经 setAttribute('class')（桩语义）。 */
function clsOf(el) {
  return String(el.className || el.getAttribute('class') || '').split(/\s+/).filter(Boolean);
}
/** 按请求体里的 ranges 构造下一轮 summary（模拟后端生效档 + 窗口）。 */
function applyRangeToSummary(next, block, reqRange) {
  const now = next.summary.updatedAt;
  const range = next.summary.ranges[block];
  const preset = reqRange.preset;
  range.preset = preset;
  if (preset === 'custom') {
    range.from = reqRange.from;
    range.to = reqRange.to;
  } else {
    const days = RANGE_DAYS_BY_PRESET[preset] || 1;
    range.from = todayKey(now - (days - 1) * 86_400_000);
    range.to = todayKey(now);
  }
  next.summary.windows[block] = { start: now - 86_400_000, end: now };
}
/** 响应函数：/refresh 带 ranges 时按请求更新 summary；无 body 时返回默认 summary。 */
function rangedResponder({ onRefresh } = {}) {
  return async (url, init) => {
    if (!String(url).endsWith('/refresh')) return okSummary();
    const payload = init?.body ? JSON.parse(init.body) : null;
    const next = okSummary();
    if (payload?.ranges) {
      if (payload.ranges.activity) applyRangeToSummary(next, 'activity', payload.ranges.activity);
      if (payload.ranges.detail) applyRangeToSummary(next, 'detail', payload.ranges.detail);
    }
    if (onRefresh) onRefresh(payload, next);
    return next;
  };
}
async function loadWithSummary(body) {
  const page = loadPage();
  page.setResponder(async () => body);
  await page.handshake();
  return page;
}

test('页面运行时（0.3.0 / AC-24）：≥2 张可用卡渲染原生 radio 列表（默认最早 + 有效期至 + 通用 + 即将过期）；1 张 / 0 张 / intl 不渲染；recordId 不进文本', async () => {
  const cardOf = (recordId, expireText, extra = {}) => ({ recordId, grantType: 'GLOBAL', expireText, expiringSoon: false, ...extra });
  const resetOf = (cards, supported = true, weekCards = []) => {
    const groupOf = (resetType, def, list) => ({
      resetType, window: def.window, label: def.label, available: list.length,
      nextExpire: list.length ? { text: list[0].expireText, raw: '2026-12-23 12:00:00', expiringSoon: list[0].expiringSoon } : null,
      lastUsedText: null,
      card: list.length ? { recordId: list[0].recordId, grantType: list[0].grantType, expireText: list[0].expireText } : null,
      cards: list,
      use: list.length ? { enabled: true, reason: null } : { enabled: false, reason: '暂无可用重置卡' },
    });
    return { state: 'ok', updatedAt: Date.now(), supported, groups: [
      groupOf('FIVE_HOUR', { window: '5h', label: '5 小时重置卡' }, cards),
      groupOf('WEEK', { window: 'week', label: '周重置卡' }, weekCards),
    ] };
  };
  const three = [
    cardOf(990001, '12-23 12:00', { expiringSoon: true }),
    cardOf(990002, '12-28 12:00'),
    cardOf(990003, '12-30 12:00', { grantType: 'OTHER' }),
  ];
  const body = okSummary();
  body.summary.blocks.reset = resetOf(three, true, [cardOf(990010, '01-15 23:59')]);
  const page = await loadWithSummary(body);
  const resetGrid = page.doc.getElementById('reset-grid');
  const radios = resetGrid.queryAll((el) => el.tagName === 'INPUT' && el.getAttribute('type') === 'radio');
  assert.equal(radios.length, 3); // 仅 5 小时组 3 张；周组 1 张不渲染列表
  // fieldset / legend / id / name / value / checked
  const fieldset = resetGrid.queryAll((el) => el.tagName === 'FIELDSET' && clsOf(el).includes('reset-choices'));
  assert.equal(fieldset.length, 1);
  assert.equal(fieldset[0].getAttribute('id'), 'reset-choices-FIVE_HOUR');
  const legend = fieldset[0].queryAll((el) => el.tagName === 'LEGEND')[0];
  assert.equal(legend.innerText, '选择5 小时重置卡');
  assert.equal(clsOf(legend).includes('sr-only'), true);
  assert.equal(resetGrid.queryAll((el) => el.tagName === 'LEGEND').some((el) => el.innerText === '选择周重置卡'), false);
  radios.forEach((radio, index) => {
    assert.equal(radio.getAttribute('id'), `reset-choice-FIVE_HOUR-${index}`);
    assert.equal(radio.getAttribute('name'), 'reset-choice-FIVE_HOUR');
    assert.equal(radio.getAttribute('value'), String(three[index].recordId));
    assert.equal(radio.getAttribute('checked'), index === 0 ? '' : null); // 默认最早过期（cards[0]）
  });
  // label 文本：有效期至 + 通用 + 即将过期（仅第一张）
  const labels = fieldset[0].queryAll((el) => el.tagName === 'LABEL');
  assert.equal(labels.length, 3);
  assert.equal(labels[0].getAttribute('for'), 'reset-choice-FIVE_HOUR-0');
  assert.match(labels[0].innerText.replace(/\s+/g, ' '), /有效期至 12-23 12:00 通用 即将过期/);
  assert.match(labels[1].innerText.replace(/\s+/g, ' '), /有效期至 12-28 12:00 通用/);
  assert.doesNotMatch(labels[1].innerText, /即将过期/);
  assert.match(labels[2].innerText, /有效期至 12-30 12:00/);
  assert.doesNotMatch(labels[2].innerText, /通用/); // 未知 grantType 不渲染类型标签
  // recordId 不进入任何文本节点（仅 radio value 属性与内存态）
  const gridText = resetGrid.innerText.replace(/\s+/g, ' ');
  for (const recordId of [990001, 990002, 990003, 990010]) {
    assert.equal(gridText.includes(String(recordId)), false, `recordId ${recordId} 不应出现在文本中`);
  }
  // 1 张 / 0 张不渲染列表
  const oneBody = okSummary();
  oneBody.summary.blocks.reset = resetOf([cardOf(990001, '12-23 12:00')], true, []);
  const onePage = await loadWithSummary(oneBody);
  assert.equal(onePage.doc.getElementById('reset-grid').queryAll((el) => el.tagName === 'INPUT' && el.getAttribute('type') === 'radio').length, 0);
  assert.equal(onePage.doc.getElementById('reset-grid').queryAll((el) => el.tagName === 'FIELDSET').length, 0);
  assert.match(onePage.text('reset-grid'), /1\s+张可用/);
  const zeroBody = okSummary();
  zeroBody.summary.blocks.reset = resetOf([], true, []);
  const zeroPage = await loadWithSummary(zeroBody);
  assert.equal(zeroPage.doc.getElementById('reset-grid').queryAll((el) => el.tagName === 'INPUT').length, 0);
  assert.match(zeroPage.text('reset-grid'), /0\s+张可用/);
  assert.match(zeroPage.text('reset-grid'), /暂无可用重置卡/);
  // intl：即使 ≥2 张也不渲染列表与按钮
  const intlBody = okSummary();
  intlBody.summary.blocks.reset = resetOf(three, false, []);
  const intlPage = await loadWithSummary(intlBody);
  assert.equal(intlPage.doc.getElementById('reset-grid').queryAll((el) => el.tagName === 'INPUT').length, 0);
  assert.equal(intlPage.doc.getElementById('reset-grid').queryAll((el) => el.tagName === 'BUTTON').length, 0); // 无「使用重置卡」按钮（intl 只读）
  assert.equal(intlPage.text('reset-grid').includes('使用重置卡'), false);
  assert.equal(intlPage.visible('reset-intl'), true);
});

test('页面运行时（0.3.0 / AC-25）：点选另一张卡零出站、不改按钮可用性；弹窗正文取所选卡；确认 body { resetType, recordId: 所选 }', async () => {
  const body = okSummary();
  const five = body.summary.blocks.reset.groups[0];
  const cards = [
    { recordId: 990001, grantType: 'GLOBAL', expireText: '12-23 12:00', expiringSoon: true },
    { recordId: 990002, grantType: 'GLOBAL', expireText: '12-28 12:00', expiringSoon: false },
  ];
  five.available = 2;
  five.cards = cards;
  five.card = { recordId: 990001, grantType: 'GLOBAL', expireText: '12-23 12:00' };
  five.nextExpire = { text: '12-23 12:00', raw: '2026-12-23 12:00:00', expiringSoon: true };
  const resetBodies = [];
  const page = loadPage();
  page.setResponder(async (url, init) => {
    if (String(url).endsWith('/reset-use')) {
      resetBodies.push(JSON.parse(init.body));
      return { ok: true, result: 'success', message: '已使用 1 张5 小时重置卡，额度已回满，稍后自动刷新' };
    }
    return body;
  });
  await page.handshake();
  const fetchBefore = page.fetchCalls.length;
  const radios = page.doc.getElementById('reset-grid').queryAll((el) => el.tagName === 'INPUT' && el.getAttribute('type') === 'radio');
  assert.equal(radios.length, 2);
  const second = radios[1];
  second.dispatch('change', { target: second });
  assert.equal(page.api.state.resetSelection.FIVE_HOUR, 990002); // 内存选中更新
  assert.equal(page.fetchCalls.length, fetchBefore); // 零出站
  assert.equal(page.doc.getElementById('btn-use-5h').disabled, false); // 按钮可用性不变
  // 打开弹窗：正文有效期取所选卡（而非最早过期卡）
  page.doc.getElementById('btn-use-5h').dispatch('click');
  await page.flush();
  assert.equal(page.doc.getElementById('use-dialog').open, true);
  const desc = page.doc.getElementById('use-dialog-desc').innerText;
  assert.match(desc, /有效期至 12-28 12:00/);
  assert.doesNotMatch(desc, /有效期至 12-23 12:00/);
  assert.equal(page.doc.getElementById('use-dialog-title').innerText, '使用5 小时重置卡？');
  // 确认：写请求 body = { resetType, recordId: 所选 }
  page.doc.getElementById('btn-use-confirm').dispatch('click');
  await page.flush(10);
  assert.equal(resetBodies.length, 1);
  assert.deepEqual(resetBodies[0], { resetType: 'FIVE_HOUR', recordId: 990002 });
  assert.equal(page.doc.getElementById('use-dialog').open, false);
});

test('页面运行时（0.3.0 / AC-24）：刷新后协调选中（仍在 → 保持；消失 → 回退 cards[0]；清空 → null）并回显 checked', async () => {
  const makeBody = (cards) => {
    const body = okSummary();
    const five = body.summary.blocks.reset.groups[0];
    five.available = cards.length;
    five.cards = cards;
    five.card = cards.length ? { recordId: cards[0].recordId, grantType: 'GLOBAL', expireText: cards[0].expireText } : null;
    five.use = cards.length ? { enabled: true, reason: null } : { enabled: false, reason: '暂无可用重置卡' };
    return body;
  };
  const cardOf = (recordId, expireText) => ({ recordId, grantType: 'GLOBAL', expireText, expiringSoon: false });
  let current = makeBody([cardOf(990001, '12-23 12:00'), cardOf(990002, '12-28 12:00')]);
  const page = loadPage();
  page.setResponder(async () => current);
  await page.handshake();
  const radios = () => page.doc.getElementById('reset-grid').queryAll((el) => el.tagName === 'INPUT' && el.getAttribute('type') === 'radio');
  const checkedValues = () => radios().filter((el) => el.getAttribute('checked') === '').map((el) => el.getAttribute('value'));
  // 用户选中第 2 张
  radios()[1].dispatch('change', { target: radios()[1] });
  assert.equal(page.api.state.resetSelection.FIVE_HOUR, 990002);
  // 刷新后仍在（990001 消失）→ 保持 990002
  current = makeBody([cardOf(990002, '12-28 12:00'), cardOf(990003, '12-30 12:00')]);
  page.doc.getElementById('btn-refresh').dispatch('click');
  await page.flush(10);
  assert.equal(page.api.state.resetSelection.FIVE_HOUR, 990002);
  assert.deepEqual(checkedValues(), ['990002']);
  // 刷新后选中卡消失（仅剩 990003 单卡）→ 回退 cards[0]，列表不渲染
  current = makeBody([cardOf(990003, '12-30 12:00')]);
  page.doc.getElementById('btn-refresh').dispatch('click');
  await page.flush(10);
  assert.equal(page.api.state.resetSelection.FIVE_HOUR, 990003);
  assert.equal(radios().length, 0);
  // 刷新后清空 → 选中 null、按钮禁用
  current = makeBody([]);
  page.doc.getElementById('btn-refresh').dispatch('click');
  await page.flush(10);
  assert.equal(page.api.state.resetSelection.FIVE_HOUR, null);
  assert.equal(page.doc.getElementById('btn-use-5h').disabled, true);
  assert.equal(radios().length, 0);
});

test('页面运行时（0.3.0 / AC-26 / AC-27）：段控默认态与切档——点击活跃度「近 30 天」→ 1 次 POST /refresh body.ranges 仅活跃度；回显标题 / aria / caption / 空态', async () => {
  const page = loadPage();
  page.setResponder(rangedResponder());
  await page.handshake();
  // 默认选中态：活跃度 last7、明细 last3；roving tabindex
  const stateOf = (block) => Object.fromEntries(segsOf(page, block).map((el) => [el.getAttribute('data-range'), [el.getAttribute('aria-checked'), el.getAttribute('tabindex')]]));
  assert.deepEqual(stateOf('activity'), {
    day: ['false', '-1'], last7: ['true', '0'], last30: ['false', '-1'], custom: ['false', '-1'],
  });
  assert.deepEqual(stateOf('detail'), {
    day: ['false', '-1'], last3: ['true', '0'], last7: ['false', '-1'], custom: ['false', '-1'],
  });
  assert.match(page.text('activity-h'), /活跃度（近 7 天）/);
  assert.match(page.text('detail-h'), /用量明细（近 3 天）/);
  const fetchBefore = page.fetchCalls.length;
  clickSeg(page, 'activity', 'last30');
  await page.flush(10);
  assert.equal(page.fetchCalls.length, fetchBefore + 1);
  const req = page.fetchCalls.at(-1);
  assert.equal(req.url, '/plugin-api/glm-quota/refresh');
  assert.equal(req.init.method, 'POST');
  assert.deepEqual(JSON.parse(req.init.body), { ranges: { activity: { preset: 'last30' } } }); // 只含被操作区块
  // 回显：标题 / 段控 / 图表 aria / 表 caption 全部随生效档
  assert.match(page.text('activity-h'), /活跃度（近 30 天）/);
  assert.deepEqual(stateOf('activity'), {
    day: ['false', '-1'], last7: ['false', '-1'], last30: ['true', '0'], custom: ['false', '-1'],
  });
  assert.deepEqual(stateOf('detail'), {
    day: ['false', '-1'], last3: ['true', '0'], last7: ['false', '-1'], custom: ['false', '-1'],
  });
  const chartRegion = page.doc.getElementById('activity-body').queryAll((el) => clsOf(el).includes('chart-scroll'))[0];
  assert.equal(chartRegion.getAttribute('aria-label'), '近 30 天每日用量与 MCP 调用图');
  const caption = page.doc.getElementById('activity-body').queryAll((el) => el.tagName === 'CAPTION')[0];
  assert.equal(caption.innerText, '近 30 天每日用量数据');
  // 空态标签随档位：活跃度无 summary 且无 series → 「近 30 天暂无用量」
  const emptyPage = loadPage();
  emptyPage.setResponder(rangedResponder({ onRefresh: (payload, next) => {
    if (payload?.ranges?.activity) next.summary.blocks.activity = { state: 'ok', updatedAt: next.summary.updatedAt, summary: null, series: null };
  } }));
  await emptyPage.handshake();
  clickSeg(emptyPage, 'activity', 'last30');
  await emptyPage.flush(10);
  assert.equal(emptyPage.visible('activity-empty'), true);
  assert.equal(emptyPage.text('activity-empty'), '近 30 天暂无用量');
  assert.match(emptyPage.text('activity-h'), /活跃度（近 30 天）/);
});

test('页面运行时（0.3.1 / A-29）：被节流时选择不生效并回显旧生效档 + 倒计时提示并自动重发；刷新在途时点档位零新请求 + 提示；完成后清提示', async () => {
  const page = loadPage();
  page.setResponder(async (url, init) => {
    if (!String(url).endsWith('/refresh')) return okSummary();
    const payload = init?.body ? JSON.parse(init.body) : null;
    if (!payload) return okSummary(); // 握手首轮
    return { ...okSummary(), throttled: true, retryAfterSec: 14 }; // 冷却内：返回旧生效档
  });
  await page.handshake();
  const fetchBefore = page.fetchCalls.length;
  clickSeg(page, 'activity', 'last30');
  await page.flush(10);
  assert.equal(page.fetchCalls.length, fetchBefore + 1);
  // 被节流：选中态回旧生效档（last7），标题不变，提示条为倒计时轻提示（info）
  assert.equal(segOf(page, 'activity', 'last7').getAttribute('aria-checked'), 'true');
  assert.equal(segOf(page, 'activity', 'last30').getAttribute('aria-checked'), 'false');
  assert.match(page.text('activity-h'), /活跃度（近 7 天）/);
  assert.equal(page.visible('range-activity-hint'), true);
  assert.equal(page.text('range-activity-hint'), '刚更新过，15 秒后自动切换');
  assert.equal(clsOf(page.doc.getElementById('range-activity-hint')).includes('info'), true);
  assert.equal(page.api.state.rangeHint.activity.kind, 'info');
  assert.equal(page.visible('range-detail-hint'), false); // 另一区块不受影响

  // 自动重发（A-29）：倒计时 timer 到点 → 自动重发同一切档请求；仍被节流则再排队（最多 2 次后退回手动提示）
  for (const timer of [...page.timers.timeouts.values()]) if (timer.ms <= 20_000) timer.fn(); // 触发第 1 次排队重发
  await page.flush(10);
  assert.equal(page.fetchCalls.length, fetchBefore + 2); // 自动重发真的发出了
  const retryInit = JSON.parse(page.fetchCalls[page.fetchCalls.length - 1].init.body);
  assert.deepEqual(retryInit.ranges, { activity: { preset: 'last30' } }); // 同一切档请求
  assert.equal(page.text('range-activity-hint'), '刚更新过，15 秒后自动切换'); // 仍节流：再次排队倒计时
  for (const timer of [...page.timers.timeouts.values()]) if (timer.ms <= 20_000) timer.fn(); // 第 2 次
  await page.flush(10);
  assert.equal(page.fetchCalls.length, fetchBefore + 3);
  for (const timer of [...page.timers.timeouts.values()]) if (timer.ms <= 20_000) timer.fn(); // 第 3 次：attempts 用尽不再排队
  await page.flush(10);
  assert.equal(page.fetchCalls.length, fetchBefore + 3); // 无第 4 次请求
  assert.equal(page.text('range-activity-hint'), '刚更新过，请稍后再刷新'); // 退回手动提示
  assert.equal(page.api.state.rangeRetry, null);

  // 在途：第一轮（last30）尚未返回时点「当日」→ 零新请求 + 节流提示（合并在途轮次）
  let release;
  const gate = new Promise((resolve) => { release = resolve; });
  page.setResponder(async (url, init) => {
    if (!String(url).endsWith('/refresh')) return okSummary();
    const payload = init?.body ? JSON.parse(init.body) : null;
    if (!payload) return okSummary();
    await gate;
    const next = okSummary();
    if (payload.ranges?.activity) applyRangeToSummary(next, 'activity', payload.ranges.activity);
    return next;
  });
  clickSeg(page, 'activity', 'last30');
  await page.flush(3); // 让首轮 fetch 发出并被门控挂起
  assert.equal(page.api.state.refreshing, true);
  const beforeInFlightClick = page.fetchCalls.length;
  clickSeg(page, 'activity', 'day'); // 在途点击：不发新请求
  await page.flush(2);
  assert.equal(page.fetchCalls.length, beforeInFlightClick);
  assert.equal(page.text('range-activity-hint'), '刚更新过，请稍后再刷新'); // 在途点击（非排队重发）仍为普通节流提示
  assert.equal(clsOf(page.doc.getElementById('range-activity-hint')).includes('info'), true);
  assert.equal(page.api.state.summary.ranges.activity.preset, 'last7'); // 尚未回显
  release();
  await page.flush(12);
  // 第一轮生效：回显 last30、提示清空
  assert.match(page.text('activity-h'), /活跃度（近 30 天）/);
  assert.equal(segOf(page, 'activity', 'last30').getAttribute('aria-checked'), 'true');
  assert.equal(segOf(page, 'activity', 'day').getAttribute('aria-checked'), 'false'); // 在途点击未生效
  assert.equal(page.visible('range-activity-hint'), false);
  assert.equal(page.api.state.rangeHint.activity, null);
});

test('页面运行时（0.3.0 / AC-28）：自选日期——展开预填零请求、合法应用带 custom、非法四类拦截（默认档零请求 / 非默认档恢复默认并显示 #78）、后端 fallback 显示 #78', async () => {
  let throttledRecovery = false;
  let live = okSummary();
  const page = loadPage();
  page.setResponder(async (url, init) => {
    if (!String(url).endsWith('/refresh')) return okSummary();
    const payload = init?.body ? JSON.parse(init.body) : null;
    if (!payload) { live = okSummary(); return live; }
    const r = payload.ranges?.activity;
    if (r && r.preset === 'last7' && throttledRecovery) return { ...live, throttled: true, retryAfterSec: 14 };
    live = okSummary();
    if (r) applyRangeToSummary(live, 'activity', r);
    if (payload.ranges?.detail) applyRangeToSummary(live, 'detail', payload.ranges.detail);
    return live;
  });
  await page.handshake();
  const now = page.now();
  const fetchBefore = page.fetchCalls.length;
  // 点「自选日期」：展开表单、预填 defaultFrom/defaultTo、聚焦开始日期、零请求
  clickSeg(page, 'activity', 'custom');
  await page.flush();
  assert.equal(page.fetchCalls.length, fetchBefore);
  assert.equal(page.visible('custom-activity'), true);
  const fromInput = page.doc.getElementById('range-activity-from');
  const toInput = page.doc.getElementById('range-activity-to');
  assert.equal(fromInput.value, todayKey(now - 6 * 86_400_000));
  assert.equal(toInput.value, todayKey(now));
  assert.equal(page.doc.activeElement?.id, 'range-activity-from');
  assert.equal(segOf(page, 'activity', 'last7').getAttribute('aria-checked'), 'true'); // 选中态不变
  assert.equal(fromInput.getAttribute('min'), todayKey(now - 89 * 86_400_000));
  assert.equal(fromInput.getAttribute('max'), todayKey(now));

  // 非法（起 > 止）且当前生效为默认档 → 零出站 + 收起表单 + #78
  fromInput.value = '2026-12-21';
  toInput.value = '2026-12-20';
  page.doc.getElementById('btn-range-activity-apply').dispatch('click');
  await page.flush();
  assert.equal(page.fetchCalls.length, fetchBefore);
  assert.equal(page.visible('range-activity-hint'), true);
  assert.equal(page.text('range-activity-hint'), '日期范围无效，已恢复默认范围');
  assert.equal(clsOf(page.doc.getElementById('range-activity-hint')).includes('info'), false); // warn 样式
  assert.equal(page.visible('custom-activity'), false);
  assert.match(page.text('activity-h'), /活跃度（近 7 天）/);

  // 合法应用：仅带 custom from/to 的 1 次 POST /refresh；回显「自选日期」
  clickSeg(page, 'activity', 'custom'); // 重新展开（清 #78、预填默认档）
  assert.equal(page.visible('range-activity-hint'), false);
  fromInput.value = '2026-12-01';
  toInput.value = '2026-12-05';
  page.doc.getElementById('btn-range-activity-apply').dispatch('click');
  await page.flush(10);
  assert.equal(page.fetchCalls.length, fetchBefore + 1);
  assert.deepEqual(JSON.parse(page.fetchCalls.at(-1).init.body), {
    ranges: { activity: { preset: 'custom', from: '2026-12-01', to: '2026-12-05' } },
  });
  assert.match(page.text('activity-h'), /活跃度（自选日期）/);
  assert.equal(segOf(page, 'activity', 'custom').getAttribute('aria-checked'), 'true');
  assert.equal(page.visible('custom-activity'), true);
  assert.equal(page.visible('range-activity-hint'), false);
  assert.equal(fromInput.value, '2026-12-01'); // 表单输入保留
  assert.equal(toInput.value, '2026-12-05');

  // 生效为自选（非默认档）时非法应用：收起表单 + #78；恢复默认档请求被节流 → 保留 #78（#78 优先于节流提示）
  throttledRecovery = true;
  fromInput.value = '2026-12-21';
  toInput.value = '2026-12-20';
  page.doc.getElementById('btn-range-activity-apply').dispatch('click');
  await page.flush(10);
  assert.equal(page.fetchCalls.length, fetchBefore + 2);
  assert.deepEqual(JSON.parse(page.fetchCalls.at(-1).init.body), { ranges: { activity: { preset: 'last7' } } });
  assert.equal(page.text('range-activity-hint'), '日期范围无效，已恢复默认范围'); // 不被节流提示覆盖
  assert.match(page.text('activity-h'), /活跃度（自选日期）/); // 被节流：生效档不变
  assert.equal(segOf(page, 'activity', 'custom').getAttribute('aria-checked'), 'true');
  throttledRecovery = false;

  // 非法四类（默认档下）均页面拦截：未来 / 91 天 / 不存在日历日 / 空 → 零出站 + #78
  const badPage = loadPage();
  badPage.setResponder(rangedResponder());
  await badPage.handshake();
  const badFetch = badPage.fetchCalls.length;
  const badCases = [
    [todayKey(badPage.now() - 86_400_000), todayKey(badPage.now() + 86_400_000)], // 明天（未来，超 maxDate）
    [`${todayKey(badPage.now() - 90 * 86_400_000)}`, todayKey(badPage.now())], // 91 天
    ['2026-02-30', '2026-12-22'], // 不存在日期
    ['', ''], // 空
  ];
  for (const [from, to] of badCases) {
    clickSeg(badPage, 'activity', 'custom');
    badPage.doc.getElementById('range-activity-from').value = from;
    badPage.doc.getElementById('range-activity-to').value = to;
    badPage.doc.getElementById('btn-range-activity-apply').dispatch('click');
    await badPage.flush();
    assert.equal(badFetch, badPage.fetchCalls.length, `非法 ${from}~${to} 不应出站`);
    assert.equal(badPage.text('range-activity-hint'), '日期范围无效，已恢复默认范围');
    assert.equal(badPage.visible('custom-activity'), false);
    assert.match(badPage.text('activity-h'), /活跃度（近 7 天）/);
  }

  // 后端钳制回退（ranges.fallback:true）→ 显示 #78 并按回显默认档选中
  const fbPage = loadPage();
  fbPage.setResponder(async (url, init) => {
    const payload = init?.body ? JSON.parse(init.body) : null;
    const next = okSummary();
    if (payload?.ranges?.activity) {
      next.summary.ranges.activity = { ...next.summary.ranges.activity, preset: 'last7', fallback: true };
    }
    return next;
  });
  await fbPage.handshake();
  clickSeg(fbPage, 'activity', 'custom');
  fbPage.doc.getElementById('range-activity-from').value = '2026-12-01';
  fbPage.doc.getElementById('range-activity-to').value = '2026-12-05';
  fbPage.doc.getElementById('btn-range-activity-apply').dispatch('click');
  await fbPage.flush(10);
  assert.equal(fbPage.text('range-activity-hint'), '日期范围无效，已恢复默认范围');
  assert.equal(segOf(fbPage, 'activity', 'last7').getAttribute('aria-checked'), 'true');
  assert.match(fbPage.text('activity-h'), /活跃度（近 7 天）/);
});

test('页面运行时（0.3.0 / AC-29）：合并图——1 个 SVG、Tokens 柱 + MCP 点线独立归一、峰值 1 处、图例两项、每槽 title、合并表 caption/行', async () => {
  const body = okSummary();
  const now = Date.now();
  const tokens = [100, 200, 400, 0, 50, 300, 0];
  const mcp = [1, 2, 4, 0, 10, 5, 5];
  const dates = Array.from({ length: 7 }, (_, i) => todayKey(now - (6 - i) * 86_400_000));
  body.summary.blocks.activity.series = dates.map((date, i) => ({ date, tokens: tokens[i], mcpCalls: mcp[i] }));
  const page = await loadWithSummary(body);
  const root = page.doc.getElementById('activity-body');
  const svgs = root.queryAll((el) => el.tagName === 'SVG');
  assert.equal(svgs.length, 1);
  const svg = svgs[0];
  const byClass = (cls) => svg.queryAll((el) => clsOf(el).includes(cls));
  const bars = byClass('bar');
  const dots = byClass('mcp-dot');
  const lines = byClass('mcp-line');
  assert.equal(bars.length, 7);
  assert.equal(dots.length, 7);
  assert.equal(lines.length, 6);
  // 图头 / 图例（恰两项，线点图例为 line-2）
  const h3 = root.queryAll((el) => el.tagName === 'H3')[0];
  assert.equal(h3.innerText, '每日用量');
  const legend = root.queryAll((el) => clsOf(el).includes('legend') && el.tagName === 'DIV')[0];
  assert.equal(legend.children.length, 2);
  assert.match(legend.innerText, /每日 Tokens/);
  assert.match(legend.innerText, /MCP 调用/);
  const swatches = legend.queryAll((el) => clsOf(el).includes('swatch'));
  assert.equal(clsOf(swatches[0]).includes('solid-1'), true);
  assert.equal(clsOf(swatches[1]).includes('line-2'), true);
  // 每槽 title：date · 每日 Tokens n · MCP 调用 m（挂在该槽 rect.bar 上）
  const titles = bars.map((bar) => bar.queryAll((el) => el.tagName === 'TITLE')[0]?.textContent);
  assert.equal(titles[2], `${dates[2]} · 每日 Tokens 400 · MCP 调用 4`);
  assert.equal(titles[4], `${dates[4]} · 每日 Tokens 50 · MCP 调用 10`);
  // 独立归一：bar 按 maxTokens=400、dot 按 maxMcp=10（绘图区顶 y=19，基线 y=127）
  assert.equal(Number(bars[2].getAttribute('y')), 19); // maxTokens 顶到绘图区上沿
  assert.equal(Number(bars[0].getAttribute('y')), 100); // 100/400 → 柱高 27 → y=127-27
  assert.equal(Number(dots[4].getAttribute('cy')), 19); // maxMcp 顶到同一上沿（不按 tokens 比例）
  assert.equal(Number(dots[2].getAttribute('cy')), 83.8); // 4/10 → 柱高 43.2 → cy=127-43.2
  assert.equal(Number(dots[0].getAttribute('cy')), 116.2); // 1/10 → 柱高 10.8
  // 柱高为 0 的槽仍有柱与 title；圆点 0 值落基线
  assert.equal(Number(bars[3].getAttribute('height')), 0);
  assert.equal(Number(dots[3].getAttribute('cy')), 127); // 0 → 基线上沿（127 = topBand+plotHeight-1）
  // 峰值标注恰 1 处（Tokens 峰值 400，槽位居中）
  const peak = byClass('bar-label');
  assert.equal(peak.length, 1);
  assert.equal(peak[0].textContent, '400');
  assert.equal(root.queryAll((el) => clsOf(el).includes('chart-peak'))[0].innerText, '最高 400');
  // 滚动容器 aria-label + 合并表 caption / 表头 / 7 行
  const region = root.queryAll((el) => clsOf(el).includes('chart-scroll'))[0];
  assert.equal(region.getAttribute('aria-label'), '近 7 天每日用量与 MCP 调用图');
  const caption = root.queryAll((el) => el.tagName === 'CAPTION')[0];
  assert.equal(caption.innerText, '近 7 天每日用量数据');
  const table = page.doc.getElementById('activity-data-table');
  const headers = table.queryAll((el) => el.tagName === 'TH').map((th) => th.innerText);
  assert.deepEqual(headers, ['日期', '每日 Tokens', 'MCP 调用']);
  assert.equal(table.queryAll((el) => el.tagName === 'TR').length, 8); // 表头 + 7 行
  assert.equal(page.text('btn-activity-data'), '查看数据（7）');
  // 无 NaN / Infinity / undefined
  const attrText = svg.queryAll(() => true).map((el) => Object.values(el.attrs || {}).join(',')).join(',');
  assert.doesNotMatch(attrText, /NaN|Infinity|undefined/);
});

test('页面运行时（0.3.0 / AC-29 边界）：maxMcp=0 无点线；maxTokens=0 柱高 0 无峰值标注；单槽 1 柱 1 点无折线；值缺失按 0', async () => {
  const mk = async (series) => {
    const body = okSummary();
    body.summary.blocks.activity.series = series;
    return loadWithSummary(body);
  };
  // a) maxMcp = 0：不绘制任何 line / circle
  const dates = (n) => Array.from({ length: n }, (_, i) => todayKey(Date.now() - (n - 1 - i) * 86_400_000));
  const noMcp = await mk(dates(7).map((date, i) => ({ date, tokens: 10 * (i + 1), mcpCalls: 0 })));
  const svgA = noMcp.doc.getElementById('activity-body').queryAll((el) => el.tagName === 'SVG')[0];
  assert.equal(svgA.queryAll((el) => clsOf(el).includes('bar')).length, 7);
  assert.equal(svgA.queryAll((el) => clsOf(el).includes('mcp-dot')).length, 0);
  assert.equal(svgA.queryAll((el) => clsOf(el).includes('mcp-line')).length, 0);
  // b) maxTokens = 0、有 MCP：柱高全 0、无峰值标注；点线照常
  const noTokens = await mk(dates(7).map((date, i) => ({ date, tokens: 0, mcpCalls: i + 1 })));
  const svgB = noTokens.doc.getElementById('activity-body').queryAll((el) => el.tagName === 'SVG')[0];
  const barsB = svgB.queryAll((el) => clsOf(el).includes('bar'));
  assert.equal(barsB.length, 7);
  assert.equal(barsB.every((bar) => bar.getAttribute('height') === '0'), true);
  assert.equal(svgB.queryAll((el) => clsOf(el).includes('bar-label')).length, 0);
  assert.equal(svgB.queryAll((el) => clsOf(el).includes('mcp-dot')).length, 7);
  assert.equal(svgB.queryAll((el) => clsOf(el).includes('mcp-line')).length, 6);
  assert.equal(noTokens.doc.getElementById('activity-body').queryAll((el) => clsOf(el).includes('chart-peak')).length, 0);
  // c) 单槽：1 柱 + 1 点、无折线；轴标签居中；minWidth 8px；峰值标注 1 处
  const single = await mk([{ date: todayKey(Date.now()), tokens: 10, mcpCalls: 3 }]);
  const svgC = single.doc.getElementById('activity-body').queryAll((el) => el.tagName === 'SVG')[0];
  assert.equal(svgC.queryAll((el) => clsOf(el).includes('bar')).length, 1);
  assert.equal(svgC.queryAll((el) => clsOf(el).includes('mcp-dot')).length, 1);
  assert.equal(svgC.queryAll((el) => clsOf(el).includes('mcp-line')).length, 0);
  assert.equal(svgC.queryAll((el) => clsOf(el).includes('chart-baseline')).length, 1);
  const axis = svgC.queryAll((el) => clsOf(el).includes('axis'));
  assert.equal(axis.length, 1);
  assert.equal(axis[0].getAttribute('text-anchor'), 'middle');
  assert.equal(axis[0].getAttribute('x'), '30%');
  assert.equal(svgC.queryAll((el) => clsOf(el).includes('bar-label')).length, 1);
  assert.equal(svgC.style.minWidth, '8px');
  // d) 值缺失 / 非法按 0（不崩溃、无 NaN）
  const missing = await mk([{ date: dates(2)[0] }, { date: dates(2)[1], tokens: null, mcpCalls: 'x' }]);
  const svgD = missing.doc.getElementById('activity-body').queryAll((el) => el.tagName === 'SVG')[0];
  const barsD = svgD.queryAll((el) => clsOf(el).includes('bar'));
  assert.equal(barsD.length, 2);
  assert.equal(barsD.every((bar) => bar.getAttribute('height') === '0'), true);
  assert.equal(svgD.queryAll((el) => clsOf(el).includes('mcp-dot')).length, 0); // maxMcp = 0
  assert.doesNotMatch(svgD.queryAll(() => true).map((el) => Object.values(el.attrs || {}).join(',')).join(','), /NaN|Infinity|undefined/);
});

test('页面运行时（0.3.0 / AC-30）：活跃度当日档——4 井 + 说明条（无 SVG）+ 1 行表 caption 当日用量数据；空态 当日暂无用量；series 缺失优先 图表数据暂不可用；明细当日正常渲染', async () => {
  const body = okSummary();
  const now = Date.now();
  body.summary.ranges.activity = { ...body.summary.ranges.activity, preset: 'day', from: todayKey(now), to: todayKey(now) };
  body.summary.ranges.detail = { ...body.summary.ranges.detail, preset: 'day', from: todayKey(now), to: todayKey(now) };
  body.summary.blocks.activity.series = [{ date: todayKey(now), tokens: 123, mcpCalls: 4 }];
  const page = await loadWithSummary(body);
  assert.match(page.text('activity-h'), /活跃度（当日）/);
  assert.equal(segOf(page, 'activity', 'day').getAttribute('aria-checked'), 'true');
  // 4 张统计井照常
  assert.equal(page.doc.getElementById('activity-body').queryAll((el) => clsOf(el).includes('stat-well')).length, 4);
  // 不渲染合并图 SVG / 图例，改为说明条
  assert.equal(page.doc.getElementById('activity-body').queryAll((el) => el.tagName === 'SVG').length, 0);
  const note = page.doc.getElementById('activity-body').queryAll((el) => clsOf(el).includes('range-note'))[0];
  assert.ok(note);
  assert.equal(note.innerText, '当日仅显示单日摘要，不绘制趋势图');
  assert.equal(clsOf(note).includes('notice'), true);
  assert.equal(page.text('activity-body').includes('每日 Tokens'), false); // 图例不渲染（表默认 hidden）
  // 1 行表：caption 当日用量数据，表头 3 列
  assert.equal(page.text('btn-activity-data'), '查看数据（1）');
  page.doc.getElementById('btn-activity-data').dispatch('click');
  const table = page.doc.getElementById('activity-data-table');
  assert.equal(table.hidden, false);
  assert.equal(table.queryAll((el) => el.tagName === 'CAPTION')[0].innerText, '当日用量数据');
  assert.equal(table.queryAll((el) => el.tagName === 'TR').length, 2);
  assert.equal(table.queryAll((el) => el.tagName === 'TD').length, 3);
  // 明细当日：正常渲染（带分桶趋势），标题与 aria / caption 随 label
  assert.match(page.text('detail-h'), /用量明细（当日）/);
  assert.equal(segOf(page, 'detail', 'day').getAttribute('aria-checked'), 'true');
  assert.equal(page.doc.getElementById('detail-trend').queryAll((el) => el.tagName === 'SVG').length, 1);
  assert.equal(page.doc.getElementById('detail-trend').queryAll((el) => clsOf(el).includes('chart-scroll'))[0].getAttribute('aria-label'), '当日分桶趋势图');
  assert.equal(page.doc.getElementById('detail-trend').queryAll((el) => el.tagName === 'CAPTION')[0].innerText, '当日分桶趋势数据');

  // 空态：无 summary 且无 series → 当日暂无用量；明细空态随 label
  const emptyBody = okSummary();
  emptyBody.summary.ranges.activity = { ...emptyBody.summary.ranges.activity, preset: 'day', from: todayKey(Date.now()), to: todayKey(Date.now()) };
  emptyBody.summary.ranges.detail = { ...emptyBody.summary.ranges.detail, preset: 'day', from: todayKey(Date.now()), to: todayKey(Date.now()) };
  emptyBody.summary.blocks.activity = { state: 'ok', updatedAt: Date.now(), summary: null, series: null };
  emptyBody.summary.blocks.detailModel = { state: 'ok', updatedAt: Date.now(), granularity: 'HOUR', metrics: [], models: [], buckets: null };
  emptyBody.summary.blocks.detailMcp = { state: 'ok', updatedAt: Date.now(), totalCalls: 0, items: [] };
  const emptyPage = await loadWithSummary(emptyBody);
  assert.equal(emptyPage.visible('activity-empty'), true);
  assert.equal(emptyPage.text('activity-empty'), '当日暂无用量');
  assert.match(emptyPage.text('detail-body'), /当日暂无模型用量/);
  assert.match(emptyPage.text('detail-body'), /当日暂无 MCP 调用/);

  // summary 存在但 series 缺失 → 「图表数据暂不可用」优先（不显示当日说明条）
  const noSeriesBody = okSummary();
  noSeriesBody.summary.ranges.activity = { ...noSeriesBody.summary.ranges.activity, preset: 'day', from: todayKey(Date.now()), to: todayKey(Date.now()) };
  noSeriesBody.summary.blocks.activity = {
    state: 'ok', updatedAt: Date.now(),
    summary: { totalTokens: 7, peakDailyTokens: 7, peakDailyTokensDate: todayKey(Date.now()), totalUsageDurationMs: 1, currentStreakDays: 1, longestStreakDays: 1 },
    series: null,
  };
  const noSeries = await loadWithSummary(noSeriesBody);
  assert.match(noSeries.text('activity-body'), /图表数据暂不可用/);
  assert.doesNotMatch(noSeries.text('activity-body'), /当日仅显示单日摘要，不绘制趋势图/);
  assert.equal(noSeries.visible('activity-empty'), false);
  assert.equal(noSeries.doc.getElementById('activity-body').queryAll((el) => el.tagName === 'SVG').length, 0);
});

test('页面运行时（0.3.0 / AC-27 / AC-30）：明细档位联动——切明细到当日 / 自选只带 detail 入参；标题 / 空态 / 趋势 aria 与 caption 随 label；活跃度不受影响', async () => {
  const page = loadPage();
  page.setResponder(rangedResponder({ onRefresh: (payload, next) => {
    if (payload?.ranges?.detail) {
      next.summary.blocks.detailModel = { state: 'ok', updatedAt: next.summary.updatedAt, granularity: 'HOUR', metrics: [], models: [], buckets: null };
      next.summary.blocks.detailMcp = { state: 'ok', updatedAt: next.summary.updatedAt, totalCalls: 0, items: [] };
    }
  } }));
  await page.handshake();
  const fetchBefore = page.fetchCalls.length;
  clickSeg(page, 'detail', 'day');
  await page.flush(10);
  assert.equal(page.fetchCalls.length, fetchBefore + 1);
  assert.deepEqual(JSON.parse(page.fetchCalls.at(-1).init.body), { ranges: { detail: { preset: 'day' } } });
  assert.match(page.text('detail-h'), /用量明细（当日）/);
  assert.equal(segOf(page, 'detail', 'day').getAttribute('aria-checked'), 'true');
  assert.equal(segOf(page, 'activity', 'last7').getAttribute('aria-checked'), 'true'); // 活跃度未被切档
  assert.match(page.text('activity-h'), /活跃度（近 7 天）/);
  assert.match(page.text('detail-model-list'), /当日暂无模型用量/);
  assert.match(page.text('detail-mcp-body'), /当日暂无 MCP 调用/);

  // 明细自选：点「自选日期」展开预填（默认档窗口）零请求；合法应用 → custom detail；标题 / 趋势随 label
  const beforeCustom = page.fetchCalls.length;
  clickSeg(page, 'detail', 'custom');
  await page.flush();
  assert.equal(page.fetchCalls.length, beforeCustom);
  assert.equal(page.visible('custom-detail'), true);
  const now = page.now();
  assert.equal(page.doc.getElementById('range-detail-from').value, todayKey(now - 2 * 86_400_000)); // defaultFrom
  assert.equal(page.doc.getElementById('range-detail-to').value, todayKey(now));
  assert.equal(page.doc.activeElement?.id, 'range-detail-from');
  page.doc.getElementById('range-detail-from').value = todayKey(now - 5 * 86_400_000);
  page.doc.getElementById('range-detail-to').value = todayKey(now - 1 * 86_400_000);
  page.doc.getElementById('btn-range-detail-apply').dispatch('click');
  await page.flush(10);
  assert.equal(page.fetchCalls.length, beforeCustom + 1);
  assert.deepEqual(JSON.parse(page.fetchCalls.at(-1).init.body), {
    ranges: { detail: { preset: 'custom', from: todayKey(now - 5 * 86_400_000), to: todayKey(now - 1 * 86_400_000) } },
  });
  assert.match(page.text('detail-h'), /用量明细（自选日期）/);
  assert.equal(segOf(page, 'detail', 'custom').getAttribute('aria-checked'), 'true');
  assert.match(page.text('activity-h'), /活跃度（近 7 天）/);
  assert.equal(page.visible('range-detail-hint'), false);
});

test('页面运行时（0.3.0 / AC-33）：段控键盘——方向键循环 / Home / End 移动焦点并切档；自选日期聚焦开始日期；弹窗打开时守卫拦下（零出站）', async () => {
  const page = loadPage();
  page.setResponder(rangedResponder());
  await page.handshake();
  const fetchCount = () => page.fetchCalls.length;
  // ArrowRight：last7 → last30（切档 + 焦点跟随）
  let start = fetchCount();
  const r1 = pressKeyOn(page, 'activity', 'last7', 'ArrowRight');
  assert.equal(r1.prevented, true);
  await page.flush(10);
  assert.equal(fetchCount(), start + 1);
  assert.deepEqual(JSON.parse(page.fetchCalls.at(-1).init.body), { ranges: { activity: { preset: 'last30' } } });
  assert.equal(page.doc.activeElement, segOf(page, 'activity', 'last30'));
  assert.equal(segOf(page, 'activity', 'last30').getAttribute('aria-checked'), 'true');
  // ArrowLeft：last30 → last7
  start = fetchCount();
  pressKeyOn(page, 'activity', 'last30', 'ArrowLeft');
  await page.flush(10);
  assert.equal(fetchCount(), start + 1);
  assert.deepEqual(JSON.parse(page.fetchCalls.at(-1).init.body), { ranges: { activity: { preset: 'last7' } } });
  assert.equal(page.doc.activeElement, segOf(page, 'activity', 'last7'));
  // ArrowDown：last7 → last30
  start = fetchCount();
  pressKeyOn(page, 'activity', 'last7', 'ArrowDown');
  await page.flush(10);
  assert.equal(fetchCount(), start + 1);
  assert.deepEqual(JSON.parse(page.fetchCalls.at(-1).init.body), { ranges: { activity: { preset: 'last30' } } });
  assert.equal(page.doc.activeElement, segOf(page, 'activity', 'last30'));
  // ArrowUp：last30 → last7
  start = fetchCount();
  pressKeyOn(page, 'activity', 'last30', 'ArrowUp');
  await page.flush(10);
  assert.equal(fetchCount(), start + 1);
  assert.deepEqual(JSON.parse(page.fetchCalls.at(-1).init.body), { ranges: { activity: { preset: 'last7' } } });
  assert.equal(page.doc.activeElement, segOf(page, 'activity', 'last7'));
  // End：last7 → 最后一档（自选日期）→ 不请求、展开表单并聚焦开始日期
  start = fetchCount();
  pressKeyOn(page, 'activity', 'last7', 'End');
  await page.flush();
  assert.equal(fetchCount(), start);
  assert.equal(page.visible('custom-activity'), true);
  assert.equal(page.doc.activeElement?.id, 'range-activity-from');
  assert.equal(segOf(page, 'activity', 'last7').getAttribute('aria-checked'), 'true');
  // Home：last7 → 第一档（当日）→ 切档 + 焦点跟随
  start = fetchCount();
  pressKeyOn(page, 'activity', 'last7', 'Home');
  await page.flush(10);
  assert.equal(fetchCount(), start + 1);
  assert.deepEqual(JSON.parse(page.fetchCalls.at(-1).init.body), { ranges: { activity: { preset: 'day' } } });
  assert.equal(page.doc.activeElement, segOf(page, 'activity', 'day'));
  assert.equal(segOf(page, 'activity', 'day').getAttribute('aria-checked'), 'true');
  // 弹窗打开时守卫：点击 / 方向键均被拦下（零出站）
  page.doc.getElementById('btn-use-5h').dispatch('click');
  await page.flush();
  assert.equal(page.doc.getElementById('use-dialog').open, true);
  start = fetchCount();
  clickSeg(page, 'activity', 'last30');
  pressKeyOn(page, 'activity', 'day', 'ArrowRight');
  await page.flush();
  assert.equal(fetchCount(), start);
  assert.equal(segOf(page, 'activity', 'day').getAttribute('aria-checked'), 'true'); // 保持原生效档
  page.doc.getElementById('btn-use-cancel').dispatch('click');
  await page.flush();
  assert.equal(page.doc.getElementById('use-dialog').open, false);
});

test('页面运行时（0.3.0 / T-34 / T-38 信任边界）：畸形 cards / ranges 字段防御——非法卡项跳过并去重、卡数 ≤50；ranges 非法字段不写入 min/max/预填，未知档位回退默认（aria-checked 恰一个 true）', async () => {
  // ① 畸形卡列表：recordId 形态非法 / 缺键 / 非对象 / 重复 → 跳过；HTML 文本按纯文本渲染
  const body = okSummary();
  const five = body.summary.blocks.reset.groups[0];
  const valid = [
    { recordId: 990001, grantType: 'GLOBAL', expireText: '12-23 12:00', expiringSoon: false },
    { recordId: '990002', grantType: 'GLOBAL', expireText: '12-24 12:00', expiringSoon: false },
    { recordId: 990001, grantType: 'GLOBAL', expireText: '12-25 12:00', expiringSoon: false }, // 重复（String 键）→ 跳过
    { recordId: 990004, grantType: 'GLOBAL', expireText: '<img src=x onerror=alert(1)>', expiringSoon: false }, // 文本按纯文本
  ];
  five.cards = [
    null,
    'string-item',
    [],
    { recordId: -1, grantType: 'GLOBAL', expireText: '12-23 12:00' },
    { recordId: 1.5, grantType: 'GLOBAL', expireText: '12-23 12:00' },
    { recordId: '1234567890123456789', grantType: 'GLOBAL', expireText: '12-23 12:00' },
    { recordId: 'abc', grantType: 'GLOBAL', expireText: '12-23 12:00' },
    { recordId: 990003, grantType: 'GLOBAL' }, // 缺 expireText
    { recordId: 990005, expireText: '12-23 12:00' }, // 缺 grantType
    ...valid,
  ];
  five.available = 4;
  five.card = valid[0];
  const page = await loadWithSummary(body);
  const resetGrid = page.doc.getElementById('reset-grid');
  const radios = resetGrid.queryAll((el) => el.tagName === 'INPUT' && el.getAttribute('type') === 'radio');
  assert.deepEqual(radios.map((el) => el.getAttribute('value')), ['990001', '990002', '990004']); // 非法/重复/缺键跳过
  assert.equal(resetGrid.queryAll((el) => el.tagName === 'IMG' || el.tagName === 'SCRIPT' || el.tagName === 'A').length, 0);
  assert.match(resetGrid.innerText, /<img src=x onerror=alert\(1\)>/); // 纯文本呈现，不是节点

  // 上限 50：60 张合法卡只渲染前 50 张
  const manyBody = okSummary();
  const manyFive = manyBody.summary.blocks.reset.groups[0];
  manyFive.cards = Array.from({ length: 60 }, (_, i) => ({
    recordId: 991000 + i, grantType: 'GLOBAL', expireText: `12-23 12:${String(i % 60).padStart(2, '0')}`, expiringSoon: false,
  }));
  manyFive.available = 60;
  manyFive.card = { recordId: 991000, grantType: 'GLOBAL', expireText: '12-23 12:00' };
  const manyPage = await loadWithSummary(manyBody);
  const manyRadios = manyPage.doc.getElementById('reset-grid').queryAll((el) => el.tagName === 'INPUT' && el.getAttribute('type') === 'radio');
  assert.equal(manyRadios.length, 50);

  // ② 畸形 ranges：非法 min/max 不写入，非法 defaultFrom/defaultTo 不预填，未知 preset 回退默认档
  const bad = okSummary();
  bad.summary.ranges.activity = {
    preset: 'bogus',
    from: '"><script>alert(1)</script>',
    to: 'x',
    defaultFrom: '<img src=x onerror=alert(1)>',
    defaultTo: '2026-02-30',
    minDate: '"><script>',
    maxDate: '2026-02-30',
  };
  const badPage = await loadWithSummary(bad);
  const segs = segsOf(badPage, 'activity');
  assert.equal(segs.filter((el) => el.getAttribute('aria-checked') === 'true').length, 1); // 恰一个 true
  assert.equal(segOf(badPage, 'activity', 'last7').getAttribute('aria-checked'), 'true'); // 未知档回退默认
  assert.match(badPage.text('activity-h'), /活跃度（近 7 天）/);
  const fromInput = badPage.doc.getElementById('range-activity-from');
  const toInput = badPage.doc.getElementById('range-activity-to');
  assert.equal(fromInput.getAttribute('min'), null); // 非法形状不写入
  assert.equal(toInput.getAttribute('max'), null);
  clickSeg(badPage, 'activity', 'custom');
  await badPage.flush();
  assert.equal(fromInput.value, ''); // 非法 defaultFrom 不预填
  assert.equal(toInput.value, '');
  assert.equal(badPage.fetchCalls.length, 1); // 仅握手首轮，展开草稿零出站
  const activityPanel = badPage.doc.getElementById('panel-activity');
  assert.equal(activityPanel.queryAll((el) => el.tagName === 'SCRIPT' || el.tagName === 'IMG').length, 0);
});

/* ==================== 返工 R-031（0.3.0 / AC-31-3）：真实 DAY 形态趋势图端到端 ==================== */

/** 真实 DAY 形态夹具（04 实测近 7 天：modelUsage 顶层仅 modelDataList / modelSummaryList / totalUsage / xTime，无 periodTypes）；数值合成。 */
function r031DayRaw(startMs) {
  const pad = (value) => String(value).padStart(2, '0');
  const shDate = (ms) => {
    const d = new Date(ms + 8 * 3600_000);
    return `${d.getUTCFullYear()}-${pad(d.getUTCMonth() + 1)}-${pad(d.getUTCDate())}`;
  };
  const series = [
    [1_170_000_000, 60_200_000, 0, 1_234_567, 9_876_543, 12, 345_678],
    [16_000, 0, 5_000, 0, 1, 0, 2],
    [10, 20, 30, 40, 50, 60, 70],
  ];
  return {
    code: 200,
    data: {
      granularity: 'DAY', timezone: 'Asia/Shanghai',
      summary: { totalTokens: { value: '1000', trend: '0.1' }, averageDailyTokens: { value: '100', trend: '0.2' }, cacheHitRate: { value: '0.9', trend: '0.001' }, offPeakUsageRate: { value: '0.8', trend: '-0.001' } },
      modelUsage: {
        xTime: Array.from({ length: 7 }, (_, i) => shDate(startMs + i * 86_400_000)),
        totalUsage: { totalTokens: 999 },
        modelSummaryList: [{ modelCode: 'glm-a', totalTokens: 1, summaryProbe: 'R031-PROBE-SUMMARY-LIST' }],
        modelDataList: [
          { modelCode: 'glm-a', modelName: 'GLM-A', sortOrder: 1, cachedInputTokensUsage: series[0], uncachedInputTokensUsage: series[1], outputTokensUsage: series[2], totalTokensUsage: series[0] },
          { modelCode: 'glm-b', modelName: '', sortOrder: 2, cachedInputTokensUsage: [10_000], uncachedInputTokensUsage: [5_000], outputTokensUsage: [1_000], totalTokensUsage: series[1] },
          { modelCode: 'glm-c', modelName: 'GLM-C', sortOrder: 3, cachedInputTokensUsage: [1], uncachedInputTokensUsage: [1], outputTokensUsage: [1], totalTokensUsage: series[2] },
        ],
      },
    },
  };
}

test('页面运行时（R-031 / AC-31-3）：真实 DAY 形态（近 7 天，无 periodTypes）→ 趋势图照常渲染（7 柱、无高峰条纹、数据表 7 行全「非高峰」）；当日 HOUR 带 periodTypes → 条纹仍在', async () => {
  // ① 近 7 天（DAY、无 periodTypes）：归一化后 buckets 非 null、7 桶、peak 全 false
  const page = loadPage();
  const now = page.now();
  const start7 = now - 6 * 86_400_000;
  const rawDay = r031DayRaw(start7);
  assert.equal(Object.hasOwn(rawDay.data.modelUsage, 'periodTypes'), false); // 真实形状前提
  const dayBlock = normalizeUsageDetailResponse(rawDay, { usageType: 'MODEL', region: 'cn', startMs: start7 });
  assert.equal(dayBlock.granularity, 'DAY');
  assert.equal(dayBlock.buckets.items.length, 7);
  assert.equal(dayBlock.buckets.items.some((bucket) => bucket.peak), false);
  const body = okSummary();
  body.summary.ranges.detail = { ...body.summary.ranges.detail, preset: 'last7', from: todayKey(start7), to: todayKey(now), defaultFrom: todayKey(start7) };
  body.summary.blocks.detailModel = {
    state: 'ok', updatedAt: now, granularity: dayBlock.granularity, metrics: dayBlock.metrics, models: dayBlock.models, buckets: dayBlock.buckets,
  };
  page.setResponder(async () => body);
  await page.handshake();
  clickTab(page, 'stats');
  assert.match(page.text('detail-h'), /用量明细（近 7 天）/);
  assert.equal(segOf(page, 'detail', 'last7').getAttribute('aria-checked'), 'true');
  // 趋势图块渲染（旧实现 buckets=null → 整块静默消失）
  const trendRoot = page.doc.getElementById('detail-trend');
  const svgs = trendRoot.queryAll((el) => el.tagName === 'SVG');
  assert.equal(svgs.length, 1);
  assert.equal(svgs[0].queryAll((el) => el.tagName === 'RECT' && clsOf(el).includes('bar')).length, 7); // 每桶一柱
  assert.equal(svgs[0].queryAll((el) => clsOf(el).includes('bar-peak-pattern')).length, 0); // 接口未给高峰标记 → 无条纹（不臆造）
  assert.equal(docPatterns(page).length, 1); // pattern 仍由趋势图定义一次（T1b 约束保持）；DAY 形态无覆盖层引用它
  assert.equal(trendRoot.queryAll((el) => clsOf(el).includes('chart-scroll'))[0].getAttribute('aria-label'), '近 7 天分桶趋势图');
  assert.match(page.text('detail-trend'), /分桶趋势/);
  assert.match(page.text('detail-trend'), /查看数据（7）/);
  assert.doesNotMatch(page.doc.getElementById('detail-body').innerText, /NaN|undefined|Infinity|R031-PROBE/);
  // 数据表：caption 随档位、7 行、「类型」列全部「非高峰」
  page.doc.getElementById('btn-detail-trend-data').dispatch('click');
  const table = page.doc.getElementById('detail-trend-data-table');
  assert.equal(table.hidden, false);
  assert.equal(table.queryAll((el) => el.tagName === 'CAPTION')[0].innerText, '近 7 天分桶趋势数据');
  assert.equal(table.queryAll((el) => el.tagName === 'TR').length, 8); // 表头 + 7 行
  const typeCells = table.queryAll((el) => el.tagName === 'TD').filter((cell) => cell.textContent === '高峰' || cell.textContent === '非高峰');
  assert.deepEqual(typeCells.map((cell) => cell.textContent), Array.from({ length: 7 }, () => '非高峰'));
  // x 轴标签：DAY 每桶一个（hour12 = 1）→ 7 个；首槽 start 贴左、末两桶 end 贴右（T1b 锚点规则）
  const axis = svgs[0].queryAll((el) => clsOf(el).includes('axis'));
  assert.equal(axis.length, 7);
  assert.equal(axis[0].getAttribute('text-anchor'), 'start');
  assert.equal(axis[0].getAttribute('x'), '0%');
  assert.equal(axis[5].getAttribute('text-anchor'), 'end');
  assert.equal(axis[6].getAttribute('text-anchor'), 'end');
  assert.equal(axis[6].getAttribute('x'), '100%');

  // ② 当日（HOUR、periodTypes 10 = xTime 10）：条纹仍在（PEAK 个数 = 覆盖层数）
  const hourPeriodTypes = ['OFF_PEAK', 'PEAK', 'PEAK', 'OFF_PEAK', 'OFF_PEAK', 'OFF_PEAK', 'OFF_PEAK', 'OFF_PEAK', 'WEIRD', 'OFF_PEAK'];
  const hourSeries = hourPeriodTypes.map((_, i) => 100 + i);
  const todayStart = now - (now % 86_400_000); // 仅用于 at 推算的任意窗口起点（页面不显示 at 原值）
  const hourBlock = normalizeUsageDetailResponse({
    code: 200,
    data: {
      granularity: 'HOUR', timezone: 'Asia/Shanghai',
      summary: { totalTokens: { value: '1000', trend: '0.1' } },
      modelUsage: {
        periodTypes: hourPeriodTypes,
        xTime: hourPeriodTypes.map((_, i) => `2026-12-22 ${String(i).padStart(2, '0')}:00`),
        totalUsage: { totalTokens: 999 },
        modelSummaryList: [{ modelCode: 'glm-a', summaryProbe: 'R031-PROBE-HOUR' }],
        modelDataList: [{ modelCode: 'glm-a', modelName: 'GLM-A', totalTokensUsage: hourSeries, cachedInputTokensUsage: hourSeries }],
      },
    },
  }, { usageType: 'MODEL', region: 'cn', startMs: todayStart });
  assert.equal(hourBlock.buckets.items.filter((bucket) => bucket.peak).length, 2);
  const bodyHour = okSummary();
  bodyHour.summary.ranges.detail = { ...bodyHour.summary.ranges.detail, preset: 'day', from: todayKey(now), to: todayKey(now) };
  bodyHour.summary.blocks.detailModel = {
    state: 'ok', updatedAt: now, granularity: hourBlock.granularity, metrics: hourBlock.metrics, models: hourBlock.models, buckets: hourBlock.buckets,
  };
  const hourPage = await loadWithSummary(bodyHour);
  clickTab(hourPage, 'stats');
  assert.match(hourPage.text('detail-h'), /用量明细（当日）/);
  const hourSvg = hourPage.doc.getElementById('detail-trend').queryAll((el) => el.tagName === 'SVG')[0];
  assert.equal(hourSvg.queryAll((el) => el.tagName === 'RECT' && clsOf(el).includes('bar')).length, 10);
  assert.equal(hourSvg.queryAll((el) => clsOf(el).includes('bar-peak-pattern')).length, 2); // PEAK ×2 → 条纹 ×2（WEIRD 不算）
  assert.equal(docPatterns(hourPage).length, 1); // pattern 同样只定义一次（与 DAY 形态一致）
  assert.equal(hourSvg.queryAll((el) => clsOf(el).includes('axis')).length, 1); // HOUR 每 12 桶一个标签 → 10 桶仅首槽
  assert.equal(hourPage.doc.getElementById('detail-trend').queryAll((el) => clsOf(el).includes('chart-scroll'))[0].getAttribute('aria-label'), '当日分桶趋势图');
  hourPage.doc.getElementById('btn-detail-trend-data').dispatch('click');
  const hourTable = hourPage.doc.getElementById('detail-trend-data-table');
  assert.equal(hourTable.queryAll((el) => el.tagName === 'CAPTION')[0].innerText, '当日分桶趋势数据');
  const hourTypes = hourTable.queryAll((el) => el.tagName === 'TD').filter((cell) => cell.textContent === '高峰' || cell.textContent === '非高峰').map((cell) => cell.textContent);
  assert.deepEqual(hourTypes, ['非高峰', '高峰', '高峰', '非高峰', '非高峰', '非高峰', '非高峰', '非高峰', '非高峰', '非高峰']);
});

/** 文档内 <pattern> 元素（仅趋势图 PEAK 覆盖层定义一次）。 */
function docPatterns(page) {
  return page.doc.body.queryAll((el) => el.tagName === 'PATTERN');
}

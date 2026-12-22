/* 页面渲染运行时冒烟（node:vm + 极简 DOM 桩，零依赖、不访问外网）：
 * app.js 在 Node 中真实执行一遍：握手、token、四态渲染、节流冷却、五区块降级与过期条、归零刷新判定、
 * 确认弹窗状态机（打开 / 取消零出站 / 确认恰 1 次 / 提交中禁用 / Esc / 结果文案）、上游字符串纯文本渲染。
 * 原生 inert 与真实视口 / 主题效果仍由安装冒烟截图核对（02 §15：原生 inert 由显式 Tab 循环断言替代）。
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
    this._open = false; // <dialog> open 状态（showModal / close）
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

/** 30 槽每日序列（窗口 30 天：起点日 → 今天；缺失日已由后端补 0）。 */
function dailySeries(endMs, overrides = []) {
  const byDate = new Map(overrides.map((slot) => [slot.date, slot]));
  const series = [];
  const pad = (value) => String(value).padStart(2, '0');
  for (let i = 29; i >= 0; i -= 1) {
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
  const start30 = now - 29 * 86_400_000;
  const start3 = now - 2 * 86_400_000;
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
        activity: { start: start30, end: now },
        detail: { start: start3, end: now },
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
          series: dailySeries(now, [
            { date: todayKey(now), tokens: 456_789_012, mcpCalls: 12 },
            { date: todayKey(start30), tokens: 1_111_111, mcpCalls: 3 },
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
  assert.doesNotMatch(resetText[1], /最近过期/); // 无可用卡不渲染行 3
  const weekBtn = page.doc.getElementById('btn-use-week');
  assert.equal(weekBtn.disabled, true);
  assert.equal(weekBtn.getAttribute('aria-describedby'), 'reset-reason-week');
  assert.match(page.doc.getElementById('reset-reason-week').innerText, /暂无可用重置卡/);
  // 到期条 + 活跃度 4 井 + 每日图 + MCP 迷你图 + 查看数据
  assert.match(page.text('expiry-notice'), /^智谱用量接口未提供订阅到期时间，请以智谱控制台为准$/);
  assert.match(page.text('panel-activity'), /活跃度（近 30 天）/);
  assert.match(page.text('activity-window'), /^\d{2}-\d{2} \d{2}:\d{2} – \d{2}-\d{2} \d{2}:\d{2}$/);
  assert.match(page.text('activity-body'), /累计 Tokens/);
  assert.match(page.text('activity-body'), /1\.23B/); // 紧凑写法
  assert.match(page.text('activity-body'), /1,234,567,890/); // 完整值提示行
  assert.match(page.text('activity-body'), /27\.4 小时/);
  assert.match(page.text('activity-body'), /当前 3 天 \/ 最长 7 天/);
  assert.match(page.text('activity-body'), /每日 Tokens/);
  assert.match(page.text('activity-body'), /MCP 调用/);
  assert.match(page.text('activity-body'), /最高 456\.8M/);
  assert.match(page.text('activity-body'), /查看数据（30）/);
  const activitySvgs = page.doc.getElementById('activity-body').queryAll((el) => el.tagName === 'SVG');
  assert.equal(activitySvgs.length, 2); // 每日图 + MCP 迷你图
  assert.equal(page.doc.getElementById('activity-body').queryAll((el) => el.tagName === 'RECT').length, 61); // 30+30 柱 + pattern 内 1 条刮色条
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
  // 查看数据披露（每日图）
  const dataToggle = page.doc.getElementById('btn-activity-data');
  assert.equal(dataToggle.getAttribute('aria-expanded'), 'false');
  assert.equal(page.doc.getElementById('activity-data-table').hidden, true);
  dataToggle.dispatch('click');
  assert.equal(page.doc.getElementById('btn-activity-data').getAttribute('aria-expanded'), 'true');
  assert.equal(page.doc.getElementById('activity-data-table').hidden, false);
  assert.match(page.doc.getElementById('activity-data-table').innerText, /每日 Tokens/);
  assert.equal(page.doc.activeElement?.id, 'btn-activity-data'); // 重绘后焦点回到触发按钮
  assert.match(page.doc.getElementById('content').innerText, /本插件查询智谱用量接口，仅在你确认后使用重置卡；不会调用模型或修改账号设置。额度与统计口径以智谱控制台为准。/);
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
      assert.deepEqual(Object.keys(body), ['resetType']); // 裁决 1：页面仅传 resetType
      assert.equal(body.resetType, 'FIVE_HOUR');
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

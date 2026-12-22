/* 安全测试（AC-07 / AC-06，安全红线 T-01～T-15 的自动化证据）：
 * T-32 假 Key 探针「不包含」断言、T-33 出站白名单、T-34 上游字符串纯文本渲染（静态）、
 * T-02 日志白名单、T-06-6 响应无未知键、T-12/T-14 静态扫描。出站全部走注入桩。
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { createLogger, filterMeta, payloadContainsSecret } from '../src/logger.js';
import {
  FAKE_KEY,
  REGION_HOSTS,
  allLogs,
  assertNoSecret,
  callApi,
  createHarness,
  jsonResponse,
  refresh,
} from './helpers.mjs';

const pluginRoot = path.resolve(import.meta.dirname, '..');
const read = (name) => fs.readFileSync(path.join(pluginRoot, name), 'utf8');
const srcFiles = fs.readdirSync(path.join(pluginRoot, 'src')).filter((name) => name.endsWith('.js'));
const srcAll = srcFiles.map((name) => read(`src/${name}`)).join('\n');
const uiAll = ['ui/index.html', 'ui/app.js', 'ui/format.js', 'ui/styles.css'].map(read).join('\n');
const NOW = Date.UTC(2026, 11, 22, 8, 0, 0);

async function runAllScenarios() {
  const responses = [];
  const logs = [];
  const outbound = [];
  const scenarios = [
    { name: '成功', backend: {} },
    { name: '401 含探针', backend: { quota: { status: 401, body: { code: 1001, msg: `Token 非法: ${FAKE_KEY}` } } } },
    { name: '403 HTML', backend: { model: { status: 403, headers: { 'content-type': 'text/html' }, body: `<html>${FAKE_KEY}</html>` } } },
    { name: '429', backend: { tool: { status: 429, body: { msg: FAKE_KEY } } } },
    { name: '5xx', backend: { quota: { status: 503, body: { msg: `err ${FAKE_KEY}` } } } },
    { name: '超时', backend: { model: { throw: { code: 'internal', message: `timeout ${FAKE_KEY}` } } } },
    { name: '网络策略拒绝', backend: { tool: { throw: { code: 'network_denied', message: ` denied ${FAKE_KEY}` } } } },
    { name: '非 JSON', backend: { quota: { status: 200, headers: { 'content-type': 'text/html' }, body: `<script>${FAKE_KEY}</script>` } } },
    // 上游正常显示字段里的 HTML 字符串（不含探针：这是显示数据而非泄漏，T-34 单独验证纯文本渲染）
    { name: 'HTML 注入字符串', backend: { quota: jsonResponse({ code: 200, data: { level: '<img src=x onerror=alert(1)>', limits: [{ type: 'TOKENS_LIMIT', percentage: 1, unit: '<b>x</b>', nextResetTime: NOW + 3600_000 }] } }), model: jsonResponse({ code: 200, data: { totalUsage: { totalTokensUsage: 1 }, totalModelCallCount: 1, models: [{ model: '<svg onload=alert(1)>', totalTokensUsage: 1, callCount: 1 }] } }), tool: jsonResponse({ code: 200, data: { tools: [{ name: '<a href="javascript:alert(1)">x</a>', callCount: 1 }] } }) } },
    { name: '未配置', config: { apiKey: '', region: 'cn' } },
    { name: 'Key 含控制字符', config: { apiKey: `bad\r\n${FAKE_KEY}`, region: 'cn' } },
    { name: '区服 intl', config: { apiKey: FAKE_KEY, region: 'intl', autoRefresh: 'off' } },
    { name: '非法配置值', config: { apiKey: FAKE_KEY, region: 'evil.com', autoRefresh: '1' } },
    { name: '过期后遇错', backend: {}, mutate: async (harness) => {
      harness.clock.advance(15_000);
      harness.backend.set('quota', { status: 500, body: { msg: FAKE_KEY } });
    } },
  ];
  for (const scenario of scenarios) {
    const harness = createHarness({ startMs: NOW, config: scenario.config, backend: scenario.backend });
    await harness.service.activate();
    let result = await refresh(harness.service);
    responses.push(result.data);
    if (scenario.mutate) {
      await scenario.mutate(harness);
      result = await refresh(harness.service);
      responses.push(result.data);
    }
    // 连点（节流）+ 带攻击载荷的请求 + 非法路径
    for (let i = 0; i < 5; i += 1) responses.push((await callApi(harness.service, 'POST', '/refresh', { query: { apiKey: FAKE_KEY }, body: FAKE_KEY, headers: { authorization: FAKE_KEY } })).data);
    responses.push((await callApi(harness.service, 'GET', '/status')).data);
    responses.push((await callApi(harness.service, 'GET', '/nope')).data);
    responses.push((await callApi(harness.service, 'GET', '/refresh')).data);
    // 配置热更新后再刷一轮
    harness.hostState.config.region = harness.hostState.config.region === 'intl' ? 'cn' : 'intl';
    await harness.service.configChanged();
    responses.push((await refresh(harness.service)).data);
    harness.service.deactivate();
    responses.push((await callApi(harness.service, 'POST', '/refresh')).data);
    logs.push(...allLogs(harness));
    outbound.push(...harness.backend.calls, ...harness.hostState.httpCalls);
  }
  return { responses, logs, outbound };
}

test('T-32 假 Key 探针：全部场景跑完后，插件返回体与宿主日志均不含探针明文', async () => {
  const { responses, logs } = await runAllScenarios();
  const serialized = JSON.stringify({ responses, logs });
  assert.equal(serialized.includes(FAKE_KEY), false);
  // 探针的任何 ≥8 字符片段也不出现（防部分回显）
  for (const fragment of [FAKE_KEY.slice(0, 12), FAKE_KEY.slice(-12), 'deadbeef', 'fake-key-probe']) {
    assert.equal(serialized.includes(fragment), false, `出现探针片段：${fragment}`);
  }
  assert.ok(responses.length > 20);
  // 日志条数有限（无洪泛）：每个场景 ≤ 6 条
  assert.ok(logs.length <= 14 * 6, `日志条数 ${logs.length}`);
});

test('T-33 出站白名单：每次出站主机 ∈ 两个冻结域名、路径 ∈ 3 条常量、GET、无 body、Key 只在 authorization 头', async () => {
  const { outbound } = await runAllScenarios();
  assert.ok(outbound.length > 20);
  const allowedHosts = new Set(Object.values(REGION_HOSTS));
  const allowedPaths = new Set(['/api/monitor/usage/quota/limit', '/api/monitor/usage/model-usage', '/api/monitor/usage/tool-usage']);
  for (const call of outbound) {
    const url = new URL(call.url);
    assert.equal(url.protocol, 'https:');
    assert.ok(allowedHosts.has(url.hostname), `非法主机 ${url.hostname}`);
    assert.equal(url.port, '');
    assert.equal(url.username, '');
    assert.equal(url.password, '');
    assert.ok(allowedPaths.has(url.pathname), `非法路径 ${url.pathname}`);
    assert.equal(call.method, 'GET');
    assert.equal(Object.hasOwn(call, 'body'), false);
    assert.deepEqual(Object.keys(call.headers).sort(), ['accept', 'accept-language', 'authorization', 'content-type']);
    assert.equal(call.url.includes(FAKE_KEY), false);
  }
});

test('T-34 上游字符串按纯文本：含 HTML / 事件属性的字符串原样作为文本值下发（不转义、不执行），页面无注入执行点', async () => {
  const harness = createHarness({
    startMs: NOW,
    backend: {
      quota: jsonResponse({ code: 200, data: { level: '<img src=x onerror=alert(1)>', limits: [{ type: 'TIME_LIMIT', percentage: 1, usageDetails: [{ name: '<script>alert(1)</script>', value: 1 }] }] } }),
      model: jsonResponse({ code: 200, data: { totalUsage: { totalTokensUsage: 1 }, totalModelCallCount: 1, models: [{ model: '<svg onload=alert(1)>', totalTokensUsage: 1, callCount: 1 }] } }),
      tool: jsonResponse({ code: 200, data: { tools: [{ name: '"><iframe src=javascript:alert(1)>', callCount: 1 }] } }),
    },
  });
  await harness.service.activate();
  const { data } = await refresh(harness.service);
  assert.equal(data.summary.level, '<img src=x onerror=alert(1)>');
  assert.equal(data.summary.blocks.model.models[0].name, '<svg onload=alert(1)>');
  assert.equal(data.summary.blocks.tool.tools[0].name, '"><iframe src=javascript:alert(1)>');
  assert.equal(data.summary.blocks.quota.limits[0].usageDetails[0].name, '<script>alert(1)</script>');
  // 上游字符串不进入任何 class / 结构键：输出键集合固定
  assert.deepEqual(Object.keys(data.summary.blocks.tool.tools[0]).sort(), ['calls', 'name']);
  const app = read('ui/app.js');
  assert.doesNotMatch(app, /innerHTML|outerHTML|insertAdjacentHTML|document\.write|\beval\s*\(|new Function|setAttribute\(\s*['"](href|src|style|class)['"]/);
  assert.match(app, /createTextNode/);
  assert.match(app, /node\.className = value/); // class 只来自代码内常量
});

test('T-06-6 响应投影：上游的账号 / 订单 / 未知字段一律不出现在返回体', async () => {
  const harness = createHarness({
    startMs: NOW,
    backend: {
      quota: jsonResponse({ code: 200, requestId: 'req-1', data: { level: 'pro', userId: 'u-123', account: { email: 'a@b.c', phone: '13800000000' }, orderId: 'ORDER-9', limits: [{ type: 'TOKENS_LIMIT', percentage: 1, orderId: 'ORDER-10', userToken: 'ut-1', nextResetTime: NOW + 3600_000 }] } }),
      model: jsonResponse({ code: 200, data: { totalUsage: { totalTokensUsage: 1, apiKeyHash: 'h' }, totalModelCallCount: 1, userId: 'u-1' } }),
      tool: jsonResponse({ code: 200, data: { tools: [{ name: 't', callCount: 1, sessionId: 's-1' }] } }),
    },
  });
  await harness.service.activate();
  const body = (await refresh(harness.service)).data;
  const text = JSON.stringify(body);
  for (const forbidden of ['userId', 'account', 'email', 'phone', 'orderId', 'ORDER-', 'requestId', 'userToken', 'apiKeyHash', 'sessionId', 'u-123', 'a@b.c', '13800000000']) {
    assert.equal(text.includes(forbidden), false, `返回体泄漏上游字段：${forbidden}`);
  }
  assert.deepEqual(Object.keys(body.summary).sort(), ['autoRefreshSec', 'blocks', 'configured', 'expiry', 'level', 'region', 'regionLabel', 'updatedAt', 'window']);
});

test('T-02 日志白名单：config / apiKey / headers / url / body / message / stack 等键一律丢弃；只放行枚举与数值', () => {
  assert.deepEqual(filterMeta(undefined), undefined);
  assert.deepEqual(filterMeta('str'), undefined);
  assert.deepEqual(filterMeta([]), undefined);
  assert.deepEqual(
    filterMeta({ endpoint: 'quota_limit', region: 'cn', category: 'auth', httpStatus: 401, durationMs: 12, throttled: true, reason: 'manual', version: '0.1.0\u0000' }),
    { endpoint: 'quota_limit', region: 'cn', category: 'auth', httpStatus: 401, durationMs: 12, throttled: true, reason: 'manual', version: '0.1.0' },
  );
  assert.deepEqual(
    filterMeta({ config: { apiKey: FAKE_KEY }, apiKey: FAKE_KEY, headers: { authorization: FAKE_KEY }, url: 'https://x', body: FAKE_KEY, message: FAKE_KEY, stack: FAKE_KEY, query: FAKE_KEY, response: FAKE_KEY, msg: FAKE_KEY }),
    undefined, // 全部被丢弃
  );
  // 非枚举字符串不放行（防把任意文本塞进白名单键）
  assert.deepEqual(filterMeta({ endpoint: FAKE_KEY, region: 'evil', category: FAKE_KEY, reason: FAKE_KEY }), undefined);
  assert.deepEqual(filterMeta({ endpoint: 'quota_limit ' }), undefined); // 不 trim，严格匹配
  assert.deepEqual(filterMeta({ httpStatus: '401' }), undefined); // 字符串数值不放行
  assert.deepEqual(filterMeta({ count: NaN, count2: Infinity }), undefined);
});

test('T-02-5 日志守卫：载荷含当前 Key 字面量 → 丢弃该条并写固定告警（告警本身不含 Key）', async () => {
  const logs = [];
  const host = { log: { async write(entry) { logs.push(entry); return { ok: true }; } } };
  const log = createLogger(host, { getApiKey: () => FAKE_KEY });
  log.info('glm-quota activated', { version: '0.1.0' });
  assert.equal(logs.length, 1);
  // 守卫是结构性之外的兜底：即便 message 被污染也不落盘
  log.warn(`unexpected ${FAKE_KEY}`, {});
  assert.equal(logs.length, 2);
  assert.equal(logs[1].message, 'log payload dropped by secret guard');
  assert.equal(JSON.stringify(logs).includes(FAKE_KEY), false);
  assert.equal(payloadContainsSecret(`x ${FAKE_KEY} y`, FAKE_KEY), true);
  assert.equal(payloadContainsSecret('plain', FAKE_KEY), false);
  assert.equal(payloadContainsSecret(`x ${FAKE_KEY}`, ''), false); // 无 Key 时不误报
});

test('T-02 日志写入失败 / 拒绝不影响主流程（宿主无 --unhandled-rejections）', async () => {
  const rejecting = createLogger({ log: { write: () => Promise.reject(new Error('log down')) } }, {});
  assert.doesNotThrow(() => rejecting.info('x', {}));
  const throwing = createLogger({ log: { write: () => { throw new Error('sync down'); } } }, {});
  assert.doesNotThrow(() => throwing.warn('y', {}));
  const missing = createLogger({}, {});
  assert.doesNotThrow(() => missing.error('z', {}));
});

test('T-12 不越权（全量 src 静态扫描）：无禁用模块 / 子进程 / 动态加载 / 宿主内部资源 / 直连网络 / process.env', () => {
  assert.doesNotMatch(srcAll, /child_process|worker_threads|node:(net|http|https|dns|dgram|tls|vm|fs|os|path)\b/);
  assert.doesNotMatch(srcAll, /process\.(binding|dlopen|kill|send|_|exit|env)/);
  assert.doesNotMatch(srcAll, /\bimport\s*\(|\brequire\s*\(/);
  assert.doesNotMatch(srcAll, /subdeck\.db|secret\.key|\/api\/v1\//);
  assert.doesNotMatch(srcAll, /\bfetch\s*\(|XMLHttpRequest|WebSocket/);
  assert.doesNotMatch(srcAll, /eval\s*\(|new Function/);
  // 只 import 本插件相对模块（无裸包名）
  for (const name of srcFiles) {
    for (const match of read(`src/${name}`).matchAll(/from\s+'([^']+)'/g)) {
      assert.match(match[1], /^\.\.?\/[a-z]+\.js$/, `${name}: ${match[1]}`);
    }
  }
});

test('T-02/T-14 日志与落盘卫生（全量 src）：无 console.*、无文件写入、不引用数据目录 / storage.kv / notifications', () => {
  assert.doesNotMatch(srcAll, /console\./);
  assert.doesNotMatch(srcAll, /writeFile|appendFile|createWriteStream|mkdir|mkdtemp|PLUGIN_DATA_DIR|storage\.kv|notifications/);
  assert.doesNotMatch(srcAll, /baseUrl|proxy|upstreamUrl|customUrl|NODE_TLS_REJECT_UNAUTHORIZED/); // 不提供自定义上游 / 代理 / 关闭 TLS 校验
});

test('T-07/T-09 UI 静态：无危险 API、无本地存储、无外链与外部资源、无第二套壳层、无 fixed 全屏覆盖', () => {
  const app = read('ui/app.js');
  const html = read('ui/index.html');
  const css = read('ui/styles.css');
  assert.doesNotMatch(uiAll, /innerHTML|outerHTML|insertAdjacentHTML|document\.write|\beval\s*\(|new Function/);
  assert.doesNotMatch(uiAll, /setTimeout\s*\(\s*['"`]|setInterval\s*\(\s*['"`]/); // 不使用字符串形式的定时器
  assert.doesNotMatch(uiAll, /localStorage|sessionStorage|document\.cookie|indexedDB/);
  assert.doesNotMatch(uiAll, /window\.open|window\.top|\.top\.location|javascript:/);
  assert.doesNotMatch(uiAll, /<base\b|<iframe\b|<object\b|<embed\b|<form\b|<link[^>]+rel="[^"]*stylesheet[^"]*"[^>]+href="https?:/i);
  // 无外部资源：script / link / img 的引用只能是本插件 ui/ 下的相对路径
  for (const match of html.matchAll(/<(script|link|img)\b[^>]*?(src|href)="([^"]+)"/gi)) {
    assert.match(match[3], /^\.\/[a-z]+\.(js|css)$/, `外部资源 ${match[3]}`);
  }
  assert.doesNotMatch(html + app + css, /https?:\/\//); // 页面内不出现任何外部 URL
  assert.doesNotMatch(html, /<aside\b|class="[^"]*\b(sidebar|topbar|navbar|breadcrumb)\b/i);
  assert.doesNotMatch(css, /position:\s*fixed/);
  assert.doesNotMatch(css, /overflow-x:\s*hidden/);
  // 静态 HTML 不内嵌数据 / 内联 JSON
  assert.doesNotMatch(html, /<script[^>]*>\s*\{|"apiKey"\s*:|__INITIAL|window\.__/);
});

/* UI 静态约定（对齐 xui-connector/test/ui.test.mjs 风格）：T-25 四态与文案、T-26 握手与硬约束、T-27 响应式与主题。
 * 真实视口 / 主题渲染无法在 node 中自动化（test-plan 未覆盖点 3）：由安装冒烟截图核对。
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';

const pluginRoot = path.resolve(import.meta.dirname, '..');
const read = (name) => fs.readFileSync(path.join(pluginRoot, name), 'utf8');
const html = read('ui/index.html');
const app = read('ui/app.js');
const format = read('ui/format.js');
const css = read('ui/styles.css');
const constants = read('src/constants.js');
const must = (source, needle, label = needle) => assert.ok(source.includes(needle), `缺少文案 / 片段：${label}`);

test('T-26 握手协议：五类消息齐全；来源校验先于消息体判断；token 只走 /plugin-api/<id> 且只存内存', () => {
  assert.match(app, /source: 'plugin', type: 'subdeck:ready'/);
  assert.match(app, /type: 'subdeck:token-request'/);
  assert.match(app, /'subdeck:init'/);
  assert.match(app, /'subdeck:theme'/);
  assert.match(app, /'subdeck:token'/);
  // event.source === window.parent 校验必须出现在读取 data.type 之前
  const sourceCheck = app.indexOf('if (event.source !== window.parent) return;');
  const sourceFieldCheck = app.indexOf("if (!data || data.source !== 'subdeck') return;");
  const firstTypeCheck = app.indexOf("if (data.type === 'subdeck:init')");
  assert.ok(sourceCheck > 0 && sourceCheck < sourceFieldCheck && sourceFieldCheck < firstTypeCheck);
  // ready 在 load 后发送；token-request 同时携带 nonce 与 sessionKey；主题只接受 dark / light
  assert.match(app, /window\.addEventListener\('load', sendReady\)/);
  assert.match(app, /type: 'subdeck:token-request', nonce: handshake\.nonce, sessionKey: handshake\.sessionKey/);
  assert.match(app, /theme === 'light' \? 'light' : 'dark'/);
  assert.match(app, /const PLUGIN_ID = 'glm-quota';/);
  assert.match(app, /\/plugin-api\/\$\{PLUGIN_ID\}/);
  assert.match(app, /authorization: `Bearer \$\{current\}`/);
  assert.match(app, /401 只重取 token 一次/);
  assert.doesNotMatch(app, /\/api\/v1\//);
  assert.doesNotMatch(app, /localStorage|sessionStorage|document\.cookie|indexedDB/);
  assert.doesNotMatch(app, /window\.top|window\.open|\.parent\.location/);
  assert.doesNotMatch(app, /innerHTML|outerHTML|insertAdjacentHTML|document\.write|\beval\s*\(|new Function/);
  assert.doesNotMatch(app, /document\.cookie|credentials:/);
  // token / nonce / sessionKey 不进 URL、存储、DOM：仅内存变量
  assert.doesNotMatch(app, /location\.href\s*=|location\.replace|history\.(push|replace)State/);
  assert.doesNotMatch(app, /dataset\.(token|nonce|sessionKey)/);
});

test('T-26 页面只请求白名单路径：/status 与 /refresh；无自由 URL / 时间范围输入', () => {
  const calls = [...new Set([...app.matchAll(/api\('([A-Z]+)', '([^']+)'/g)].map((m) => `${m[1]} ${m[2]}`))].sort();
  assert.deepEqual(calls, ['POST /refresh']);
  assert.doesNotMatch(app, /api\([^)]*\$\{/); // 路径不拼接变量
  assert.match(html, /<script type="module" src="\.\/app\.js"><\/script>/);
  assert.match(html, /<link rel="stylesheet" href="\.\/styles\.css" \/>/);
});

test('T-25 文档结构：单一 h1 / main、中文语言、主题兜底、无第二套侧栏 / 顶栏', () => {
  assert.match(html, /<html lang="zh-CN" data-theme="dark">/);
  assert.match(html, /<meta name="viewport" content="width=device-width, initial-scale=1" \/>/);
  assert.equal((html.match(/<h1/g) || []).length, 1);
  assert.equal((html.match(/<main\b/g) || []).length, 1);
  must(html, '<h1>GLM Coding Plan 用量</h1>');
  assert.match(html, /new URLSearchParams\(location\.search\)\.get\('theme'\)/); // 首屏主题兜底
  assert.doesNotMatch(html, /<aside\b|<nav\b|<iframe\b|<header[^>]*class="[^"]*(topbar|navbar)|breadcrumb/i);
  // 四态区块齐全（加载 / 空 / 错误 / 内容）
  for (const id of ['page-loading', 'page-empty', 'page-error', 'content', 'refresh-status', 'btn-refresh']) {
    must(html, `id="${id}"`);
  }
  assert.match(html, /id="page-loading" role="status" aria-busy="true" aria-label="正在加载"/);
  assert.match(html, /id="refresh-status" class="sr-only" role="status" aria-live="polite"/);
  assert.match(html, /id="page-error" class="error-box" role="alert" hidden/);
  // 错误块 role=alert：页面级 1 + 额度 / 模型 / 工具区块级各 1（过期条不用 alert，避免自动刷新重复打断）
  assert.equal((html.match(/role="alert"/g) || []).length, 4);
  assert.equal((html.match(/class="stale-bar"/g) || []).length, 3);
});

test('T-25 文案 needle（02 §10 逐字）', () => {
  must(html, '尚未配置智谱 API Key');
  must(html, '请到 插件管理 → GLM Coding Plan 用量 → 配置 填写，然后回到本页刷新');
  must(html, '未查询到套餐额度，请确认该 API Key 属于 GLM Coding Plan');
  must(html, '本插件只读查询智谱用量监控接口，不会调用模型或修改账号设置；额度口径以智谱控制台为准。');
  must(html, '套餐额度');
  must(html, '模型用量（近 24 小时）');
  must(html, 'MCP 工具用量（近 24 小时）');
  must(html, '重试');
  must(html, '刷新');
  for (const text of ['5 小时额度', '周额度', 'MCP 月额度', '已用 ', '按月重置', '本月工具明细（', '合计 tokens', '调用次数',
    '近 24 小时暂无 MCP 调用', '展开全部（', '收起', '数据可能过期 · 上次成功 ', '稍后可刷新', '已更新 · ', '刷新失败：',
    '刚更新过，请稍后再刷新', '刷新中…']) must(app, text);
  // 五类区块错误文案与 AC-05 逐字一致，且与后端 constants 相同
  for (const message of [
    'API Key 无效或无权限，请到插件配置中检查', '请求过于频繁，请稍后再试', '智谱服务暂时不可用，请稍后重试',
    '无法连接智谱服务，请检查网络', '智谱接口返回格式已变化，部分数据无法展示',
  ]) {
    must(app, message);
    must(constants, message);
  }
  for (const message of ['宿主握手未完成，请重新打开插件页面', '获取宿主令牌超时，请重试', '无法连接插件 API，请确认插件正在运行']) must(app, message);
  must(app, '智谱用量接口未提供订阅到期时间，请以智谱控制台为准');
  for (const text of ['正常', '警告', '危险', '已耗尽', '已到重置时间', '下次重置 ', '订阅到期：', '已到期', '（今天到期）', '（剩 ', '更新于 ',
    '每 1 分钟刷新', '每 5 分钟刷新', '每 15 分钟刷新', '不自动刷新', '—']) must(format, text);
  for (const text of ['智谱国内', 'Z.ai 国际站']) must(constants, text);
  // 面板 h2 与区块 id
  for (const id of ['quota-h', 'quota-grid', 'expiry-notice', 'panel-model', 'panel-tool', 'model-h', 'tool-h']) must(html, `id="${id}"`);
});

test('T-25 可访问性：刷新结果有文本播报、错误块 role=alert、披露与展开按钮带 aria-expanded / aria-controls、进度条 aria-hidden', () => {
  assert.match(app, /'aria-expanded': expanded \? 'true' : 'false'/);
  assert.match(app, /'aria-controls': listId/);
  assert.match(app, /class: 'meter', 'aria-hidden': 'true'/);
  assert.match(app, /'aria-labelledby': `quota-\$\{id\}-h`/);
  assert.match(app, /scope: 'col'/);
  assert.match(app, /els\.status\.textContent = text/);
  assert.match(html, /aria-labelledby="quota-h"/);
  assert.match(html, /aria-labelledby="model-h"/);
  assert.match(html, /aria-labelledby="tool-h"/);
  assert.match(html, /class="notice" id="expiry-notice" aria-label="订阅到期"/);
});

test('T-25 刷新行为：刷新中禁用防重复提交；节流冷却禁用；区块重试 = 全量刷新；倒计时页面内走动；归零仅刷新一次', () => {
  assert.match(app, /els\.refresh\.disabled = state\.refreshing \|\| noDataError \|\| cooling/);
  assert.match(app, /if \(state\.refreshing\) return;/);
  assert.match(app, /'aria-busy', busy \? 'true' : 'false'/);
  // 区块重试按钮全部绑定同一全量刷新
  for (const id of ['btn-quota-retry', 'btn-quota-error-retry', 'btn-model-retry', 'btn-model-error-retry', 'btn-tool-retry', 'btn-tool-error-retry']) {
    must(app, `'${id}'`);
    must(html, `id="${id}"`);
  }
  assert.match(app, /const COUNTDOWN_TICK_MS = 60_000/);
  assert.match(app, /updateCountdowns\(\);\s*checkZeroRefresh\(\);/); // 倒计时 tick 只更新文本，不出站
  assert.match(app, /state\.firedResets\.add\(at\)/);
  assert.match(app, /shouldTriggerZeroRefresh\(at, now, state\.futureResets\.has\(at\), state\.firedResets\.has\(at\)\)/);
  // 自动刷新：链式 setTimeout、按配置间隔、不可见时跳过；关闭时不调度
  assert.match(app, /const sec = state\.summary\?\.autoRefreshSec;/);
  assert.match(app, /if \(!Number\.isFinite\(sec\) \|\| sec <= 0\) return;/);
  assert.match(app, /if \(!document\.hidden\) void doRefresh\(\);\s*scheduleAutoRefresh\(\);/);
  assert.match(app, /\}, sec \* 1000\);/);
  assert.match(app, /addEventListener\('visibilitychange'/);
  // 有旧数据时保留内容并显示过期条；无旧数据时显示区块错误块
  assert.match(app, /show\(errorEl, failed && !block\.stale\)/);
  assert.match(app, /show\(staleEl, failed && Boolean\(block\.stale\)\)/);
  assert.match(app, /数据可能过期 · 上次成功 /);
  // 三区块同类别全失败 → 页面级显示一次
  assert.match(app, /function uniformTotalFailure\(summary\)/);
});

test('T-27 响应式与主题：深浅色两套 + color-scheme 双值；断点仅 390 / 720 / 900 / 1200；三列挂 ≥900；无 overflow-x:hidden 与 position:fixed', () => {
  assert.match(css, /\[data-theme='light'\]\s*\{/);
  assert.match(css, /:root,\s*\n\[data-theme='dark'\]\s*\{/);
  assert.equal((css.match(/color-scheme:\s*(dark|light);/g) || []).length, 2);
  assert.match(css, /\[hidden\]\s*\{\s*display:\s*none\s*!important;/);
  const breakpoints = [...css.matchAll(/@media \((?:min|max)-width:\s*(\d+)px\)/g)].map((m) => Number(m[1])).sort((a, b) => a - b);
  assert.deepEqual(breakpoints, [390, 720, 900, 1200]);
  assert.match(css, /@media \(min-width: 1200px\)\s*\{\s*:root\s*\{\s*--text-display:\s*36px;/); // 镜像 token 源的响应式值
  assert.doesNotMatch(css, /overflow-x:\s*hidden/);
  assert.doesNotMatch(css, /position:\s*fixed/);
  assert.match(css, /\.table-wrap\s*\{[^}]*overflow-x:\s*auto/); // 仅表格容器兜底
  assert.match(css, /@media \(prefers-reduced-motion: reduce\)/);
  assert.match(css, /:focus-visible\s*\{\s*outline:\s*2px solid var\(--color-focus\);\s*outline-offset:\s*2px;/);
  // 三列额度卡挂 ≥900（1440 视口下内容框约 1078 宽）；720–899 双列且 MCP 卡跨全宽
  const media900 = css.slice(css.indexOf('@media (min-width: 900px)'));
  assert.match(media900, /\.quota-grid\s*\{\s*grid-template-columns:\s*repeat\(3, minmax\(0, 1fr\)\)/);
  assert.match(media900, /\.stats-grid\s*\{\s*grid-template-columns:\s*repeat\(2, minmax\(0, 1fr\)\)/);
  const media720 = css.slice(css.indexOf('@media (min-width: 720px)'), css.indexOf('@media (min-width: 900px)'));
  assert.match(media720, /\.quota-grid\s*\{\s*grid-template-columns:\s*repeat\(2, minmax\(0, 1fr\)\)/);
  assert.match(media720, /\.quota-card-wide\s*\{\s*grid-column:\s*1 \/ -1/);
  // 默认（<720，含 390 视口的 iframe 约 348 宽）单列
  assert.match(css, /\.quota-grid\s*\{\s*display:\s*grid;\s*grid-template-columns:\s*minmax\(0, 1fr\)/);
});

test('T-27 触控与 390：按钮命中 ≥40px（--tap-min token）；数值 tabular-nums；长名称 overflow-wrap；页面容器 min-width:0', () => {
  assert.match(css, /--tap-min: 40px;/);
  assert.match(css, /\.btn\s*\{[^}]*min-height:\s*var\(--tap-min\)/);
  assert.match(css, /\.btn-text\s*\{/); // 文字按钮在 .btn 基础上覆盖配色，命中高度沿用 --tap-min
  assert.doesNotMatch(app, /class: 'btn-text(?! btn)[^']*'/); // 所有文字按钮都同时带 btn 类
  assert.match(css, /\.btn \.icon\s*\{/);
  assert.match(css, /\.quota-value\s*\{[^}]*font-variant-numeric:\s*tabular-nums/);
  assert.match(css, /\.usage-table \.num\s*\{[^}]*white-space:\s*nowrap/);
  assert.match(css, /\.usage-table \.name\s*\{[^}]*overflow-wrap:\s*anywhere/);
  assert.match(css, /\.quota-head h3\s*\{[^}]*overflow-wrap:\s*anywhere/);
  assert.match(css, /\.page\s*\{[^}]*min-width:\s*0/);
  assert.match(css, /\.quota-card\s*\{[^}]*min-width:\s*0/);
});

test('T-07 样式 token 纪律：hex / rgba 只出现在文件头镜像段；组件只用 var()；不新增 token', () => {
  const mirrorEnd = css.indexOf('/* ---------- 基础 ----------');
  assert.ok(mirrorEnd > 0);
  const body = css.slice(mirrorEnd);
  assert.doesNotMatch(body, /#[0-9a-fA-F]{3,8}\b/);
  assert.doesNotMatch(body, /rgba?\(/);
  // 镜像段的变量名必须是 design-tokens.css 已有 token（不新增 token）
  const defined = new Set([...css.matchAll(/^\s*(--[a-z0-9-]+)\s*:/gm)].map((m) => m[1]));
  const tokens = fs.readFileSync(path.resolve(pluginRoot, '../../docs/design-tokens.css'), 'utf8');
  for (const name of defined) {
    assert.ok(tokens.includes(`${name}:`), `新增了 design-tokens 中不存在的 token：${name}`);
  }
  assert.match(css, /--text-display: 36px;/); // 与 token 源的 ≥1200 响应式值一致
});

/* UI 静态约定（对齐 xui-connector/test/ui.test.mjs 风格）：T-25 四态与文案（02 §11 逐字 64 条）、
 * T-26 握手与硬约束（写路由不经过 401 重放）、T-27 响应式与主题。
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

test('T-26 页面只请求白名单路径：只读 api() = POST /refresh；写路由走独立 postOnce()（不经过 401 重放分支，T-18-2）', () => {
  // 只读路由白名单：api() 调用点仍只有 /refresh（/status 未使用，保留后端能力）
  const calls = [...new Set([...app.matchAll(/api\('([A-Z]+)', '([^']+)'/g)].map((m) => `${m[1]} ${m[2]}`))].sort();
  assert.deepEqual(calls, ['POST /refresh']);
  assert.doesNotMatch(app, /api\([^)]*\$\{/); // 路径不拼接变量
  // 写路由：postOnce 独立函数，任何失败都不重放（T-18-2 / 02 §7.4）
  assert.match(app, /async function postOnce\(/);
  assert.match(app, /await postOnce\('\/reset-use', body\)/);
  const postOnceStart = app.indexOf('async function postOnce(');
  const postOnceBody = app.slice(postOnceStart, app.indexOf('// ---------- 安全 DOM 构造'));
  assert.doesNotMatch(postOnceBody, /401 只重取 token 一次|attempt/); // 无重放分支
  assert.match(postOnceBody, /RESET_USE_PAGE_TIMEOUT_MS/); // 30 秒超时
  assert.match(postOnceBody, /AbortController/);
  // 写请求 body（0.3.0 / AC-25）：{ resetType, recordId }（recordId = 所选卡，防御性无卡分支省略）；
  // grantType / requestId / targetType 仍由后端补齐，页面不得出现在写路由调用中
  assert.match(app, /const body = \{ resetType \};/);
  assert.match(app, /if \(card\) body\.recordId = card\.recordId;/);
  assert.doesNotMatch(app, /postOnce\([^)]*grantType|postOnce\([^)]*requestId|postOnce\([^)]*targetType/);
  assert.match(html, /<script type="module" src="\.\/app\.js"><\/script>/);
  assert.match(html, /<link rel="stylesheet" href="\.\/styles\.css" \/>/);
});

test('T-25 文档结构：单一 h1 / main、中文语言、主题兜底、无第二套侧栏 / 顶栏；页内确认弹窗为静态 <dialog>', () => {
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
  // 错误块 role=alert：页面级 1 + 额度 / 重置卡 / 活跃度 / 明细模型 / 明细 MCP 各 1（02 §3.1：4 → 6）
  assert.equal((html.match(/role="alert"/g) || []).length, 6);
  // 过期条 stale-bar：5 处（quota / reset / activity / detail-model / detail-mcp）
  assert.equal((html.match(/class="stale-bar"/g) || []).length, 5);
  // 确认弹窗：原生 <dialog>、aria、默认按钮、无关闭图标（关闭路径只有取消与 Esc）
  // class="dialog" 必须在：样式全部挂在 dialog.dialog / dialog.dialog::backdrop 上，缺类名则弹窗退回浏览器默认外观（首轮遗留，T1 真实视口自检发现）
  assert.match(html, /<dialog id="use-dialog" class="dialog" aria-labelledby="use-dialog-title" aria-describedby="use-dialog-desc">/);
  assert.match(css, /dialog\.dialog \{/);
  assert.match(css, /dialog\.dialog::backdrop \{[^}]*background:\s*var\(--color-overlay\)/);
  assert.equal((html.match(/<dialog\b/g) || []).length, 1);
  for (const id of ['use-dialog-title', 'use-dialog-desc', 'use-dialog-status', 'btn-use-cancel', 'btn-use-confirm']) must(html, `id="${id}"`);
  assert.doesNotMatch(html, /dialog-close|btn-dialog-x|aria-label="关闭"/);
  // 使用结果行内状态（读屏可感知）
  assert.match(html, /id="reset-status" class="status-line" role="status" tabindex="-1" hidden/);
});

test('T-25/T-110 文案 needle（02 §11 逐字 + 裁决 #2 门禁文案）', () => {
  must(html, '尚未配置智谱 API Key');
  must(html, '请到 插件管理 → GLM Coding Plan 用量 → 配置 填写，然后回到本页刷新');
  must(html, '未查询到套餐额度，请确认该 API Key 属于 GLM Coding Plan');
  // #1 页脚（改写：不再自称只读）
  must(html, '本插件查询智谱用量接口，仅在你确认后使用重置卡；不会调用模型或修改账号设置。额度与统计口径以智谱控制台为准。');
  must(html, '套餐额度');
  must(html, '重试');
  must(html, '刷新');
  // #2-3 重置卡区标题 / 副标题
  must(html, '重置卡');
  must(html, '使用后立即回满对应窗口额度；每张卡只能用一次，不可撤销');
  // #29 改写（静态默认 #93）/ #44 统计区标题、#62 峰谷说明（静态逐字）
  must(html, '活跃度（近 7 天）'); // #93
  must(html, '用量明细（近 3 天）'); // #44 不变
  must(html, '高峰期（周一至周五 14:00–18:00，UTC+8）按 3 倍计算，非高峰期按 1 倍；以智谱官方说明为准。');
  // 02 §11 沿用不变项
  for (const text of ['5 小时额度', '周额度', 'MCP 月额度', '已用 ', '按月重置', '本月工具明细（', '展开全部（', '收起', '数据可能过期 · 上次成功 ', '稍后可刷新', '已更新 · ', '刷新失败：',
    '刚更新过，请稍后再刷新', '刷新中…', '近 24 小时暂无 MCP 调用', '正在使用…']) must(app, text);
  // #4-5 组标题、#8 徽标；#13 / #14 / #15 / #16 / #18 按钮禁用原因由后端下发（页面只渲染；常量在 src/constants.js）
  for (const text of ['5 小时重置卡', '周重置卡', '即将过期',
    '最近过期：', '上次使用 ', '尚未使用过', '使用重置卡', ' 张可用']) must(app, text);
  for (const text of ['暂无可用重置卡', '当前5 小时额度未使用，无需重置', '当前周额度未使用，无需重置',
    '额度数据暂不可用，请先刷新', '国际站暂不支持在插件内使用重置卡', '重置卡列表可能已过期，请先刷新']) must(constants, text);
  // #19-20 弹窗标题 / 正文（模板逐字不加空格，裁决 4：拼接模板「使用5 小时重置卡？」）
  assert.match(app, /使用\$\{def\.windowLabel\}重置卡？/);
  assert.match(app, /将消耗 1 张\$\{def\.windowLabel\}重置卡（有效期至 \$\{expireText\}），把\$\{def\.windowLabel\}额度回满。此操作不可撤销。/);
  assert.match(app, /'aria-label': `使用\$\{def\.label\}`/); // #11 可访问名（使用5 小时重置卡 / 使用周重置卡）
  // #21-22 弹窗按钮（静态 HTML）
  must(html, '取消');
  must(html, '确认使用');
  // #23-28 使用结果固定文案（页面兜底表与后端常量逐字一致）
  for (const text of [
    '指定的重置卡不可用，请刷新后重试', '已有重置操作进行中，请稍候', '重置卡使用失败，请刷新后重试',
    '未能确认重置结果，请刷新后查看额度', '结果未确认，请先刷新后再试', '配置已变更，请重新确认',
  ]) must(app, text);
  for (const text of ['已使用 1 张5 小时重置卡，额度已回满，稍后自动刷新', '已使用 1 张周重置卡，额度已回满，稍后自动刷新',
    '；额度尚未更新，可稍后刷新查看']) must(constants, text);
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
  // #30-35 活跃度井、#34 / #35 值形态、#36 改写为模板 #90（{档位名}暂无用量）、#38-39 图例、#40 图头、#41 披露
  for (const text of ['累计 Tokens', '峰值 Tokens', '累计使用时长', '连续使用', '暂无用量', '图表数据暂不可用',
    '每日 Tokens', 'MCP 调用', '查看数据（']) must(app, text);
  // #45-48 明细井、#49 趋势、#50-51 改写为模板 #91/#92、#52-54 小标题、#55-57 / #58-59 图例、#60 次数、#61 分段合计、#63 截断
  for (const text of ['合计 Tokens', '日均 Tokens', '缓存命中率', '低峰期占比', '暂无模型用量', '暂无 MCP 调用',
    '按模型', 'MCP 调用分布', '分桶趋势', '缓存输入', '未缓存输入', '输出', '非高峰', '高峰', ' 次', '分段合计', '数据较多，仅显示前 '] ) must(app, text);
  // 0.3.0 新增 needle #68–#92（#93 见上方 html 静态默认）
  for (const text of ['当日', '近 7 天', '近 30 天', '近 3 天', '自选日期']) must(app, text); // #68–#72 档位名（RANGE_LABELS）
  for (const text of ['开始日期', '结束日期', '应用']) must(html, text); // #75–#77（自选日期表单）
  must(html, 'aria-label="活跃度时间范围"'); // #73（radiogroup 可访问名）
  must(html, 'aria-label="用量明细时间范围"'); // #74
  must(app, '日期范围无效，已恢复默认范围'); // #78
  for (const text of ['选择5 小时重置卡', '选择周重置卡']) must(app, text); // #79–#80 legend 字面量
  must(app, '有效期至 '); // #81 模板前缀（有效期至 {expireText}）
  must(app, "GLOBAL: '通用'"); // #82 grantType 显示名
  must(app, '每日用量'); // #83 合并图图头 h3
  must(app, '每日用量与 MCP 调用图'); // #84 滚动容器 aria-label 模板
  must(app, '每日用量数据'); // #85 合并表 caption 模板
  must(app, '当日用量数据'); // #86 当日档 caption
  must(app, '分桶趋势图'); // #87 分桶趋势 aria-label 模板
  must(app, '分桶趋势数据'); // #88 分桶趋势 caption 模板
  must(app, '当日仅显示单日摘要，不绘制趋势图'); // #89 当日说明条
  must(html, 'aria-label="活跃度时间范围"');
  for (const text of ['较上一周期 ↑', '较上一周期 ↓', '较上一周期持平']) must(format, text);
  for (const text of ['正常', '警告', '危险', '已耗尽', '已到重置时间', '下次重置 ', '当前 ', ' 天 / 最长 ', ' 小时', '订阅到期：', '已到期', '（今天到期）', '（剩 ', '更新于 ',
    '每 1 分钟刷新', '每 5 分钟刷新', '每 15 分钟刷新', '不自动刷新', '—', '最高 ']) must(format, text);
  for (const text of ['智谱国内', 'Z.ai 国际站']) must(constants, text);
  // 面板 h2 与区块 id
  for (const id of ['quota-h', 'quota-grid', 'expiry-notice', 'reset-h', 'reset-grid', 'activity-h', 'activity-body', 'detail-h', 'detail-body', 'peak-note']) must(html, `id="${id}"`);
});

test('T-25 可访问性：刷新结果有文本播报、错误块 role=alert、披露与展开按钮带 aria-expanded / aria-controls、弹窗焦点管理', () => {
  assert.match(app, /'aria-expanded': expanded \? 'true' : 'false'/);
  assert.match(app, /'aria-controls': tableId/);
  assert.match(app, /class: 'meter', 'aria-hidden': 'true'/);
  assert.match(app, /'aria-labelledby': `quota-\$\{id\}-h`/);
  assert.match(app, /scope: 'col'/);
  assert.match(app, /els\.status\.textContent = text/);
  assert.match(html, /aria-labelledby="quota-h"/);
  assert.match(html, /aria-labelledby="reset-h"/);
  assert.match(html, /aria-labelledby="activity-h"/);
  assert.match(html, /aria-labelledby="detail-h"/);
  assert.match(html, /class="notice" id="expiry-notice" aria-label="订阅到期"/);
  // 弹窗：打开后焦点在取消；Tab 循环；提交中 Esc 不关闭；关闭后焦点归位（T-52 / AC-11-1）
  assert.match(app, /els\.btnUseCancel\.focus\(\); \/\/ 默认焦点在「取消」/);
  assert.match(app, /els\.useDialog\.addEventListener\('cancel'/);
  assert.match(app, /event\.preventDefault\(\);\s*\n\s*return;/);
  assert.match(app, /active === els\.btnUseConfirm && !event\.shiftKey/);
  assert.match(app, /active === els\.btnUseCancel && event\.shiftKey/);
  assert.match(app, /state\.focusAfterRender = resetType \? RESET_GROUP_DEFS\[resetType\]\.btnId : 'reset-status'/);
  // 每组按钮 aria-label 区分；禁用原因经 aria-describedby 关联
  assert.match(app, /'aria-describedby': def\.reasonId/);
  // 图表：SVG aria-hidden、滚动容器与数据表为具名 region
  assert.match(app, /'aria-hidden': 'true',\s*\n\s*focusable: 'false'/);
  assert.match(app, /role: 'region',/);
  // 0.3.0：图表容器 aria-label 随生效档位 label（模板常量 + 页面常量表）
  assert.match(app, /'aria-label': `\$\{label\}每日用量与 MCP 调用图`/);
  assert.match(app, /'aria-label': `\$\{label\}分桶趋势图`/);
  // 段控可访问性（02 §24.2）：radiogroup ×2 + role=radio ×8 + aria-checked / roving tabindex + 组可访问名
  assert.equal((html.match(/role="radiogroup"/g) || []).length, 2);
  assert.equal((html.match(/role="radio"/g) || []).length, 8);
  assert.match(html, /role="radiogroup" aria-label="活跃度时间范围"/);
  assert.match(html, /role="radiogroup" aria-label="用量明细时间范围"/);
  assert.match(app, /seg\.setAttribute\('aria-checked', selected \? 'true' : 'false'\)/);
  assert.match(app, /seg\.setAttribute\('tabindex', selected \? '0' : '-1'\)/);
  // 自选日期：4 个原生 date 输入各配 label for（#75/#76）；提示条 role=status（#78 可读屏）
  assert.equal((html.match(/type="date"/g) || []).length, 4);
  for (const id of ['range-activity-from', 'range-activity-to', 'range-detail-from', 'range-detail-to']) {
    assert.match(html, new RegExp(`<label class="range-label" for="${id}">`));
    assert.match(html, new RegExp(`<input id="${id}" class="range-input" type="date"`));
  }
  assert.equal((html.match(/id="range-activity-hint" class="range-hint" role="status" hidden/g) || []).length, 1);
  assert.equal((html.match(/id="range-detail-hint" class="range-hint" role="status" hidden/g) || []).length, 1);
});

test('T-25 刷新行为：刷新中 / 提交中 / 弹窗打开时禁用与守卫；区块重试 = 全量刷新；倒计时页面内走动；归零仅刷新一次', () => {
  assert.match(app, /state\.refreshing \|\| state\.submitting \|\| noDataError \|\| cooling/);
  assert.match(app, /if \(state\.refreshing\) return;/);
  assert.match(app, /if \(state\.dialog \|\| state\.submitting\) return;/);
  assert.match(app, /'aria-busy', busy \? 'true' : 'false'/);
  // 区块重试按钮全部绑定同一全量刷新（5 区块 ×2）
  for (const id of ['btn-quota-retry', 'btn-quota-error-retry', 'btn-reset-retry', 'btn-reset-error-retry', 'btn-activity-retry', 'btn-activity-error-retry',
    'btn-detail-model-retry', 'btn-detail-model-error-retry', 'btn-detail-mcp-retry', 'btn-detail-mcp-error-retry']) {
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
  assert.match(app, /if \(!document\.hidden\) void doRefresh\(\);/);
  assert.match(app, /scheduleAutoRefresh\(\);\s*\n\s*\}, sec \* 1000\);/);
  assert.match(app, /addEventListener\('visibilitychange'/);
  // 有旧数据时保留内容并显示过期条；无旧数据时显示区块错误块
  assert.match(app, /show\(errorEl, failed && !block\.stale\)/);
  assert.match(app, /show\(staleEl, failed && Boolean\(block\.stale\)\)/);
  assert.match(app, /数据可能过期 · 上次成功 /);
  // 五区块同类别全失败 → 页面级显示一次（02 §6.2：区块集合 3 → 5）
  assert.match(app, /function uniformTotalFailure\(summary\)/);
  assert.match(app, /const BLOCK_KEYS = Object\.freeze\(\['quota', 'reset', 'activity', 'detailModel', 'detailMcp'\]\)/);
  assert.match(app, /for \(const key of BLOCK_KEYS\)/);
});

test('T-27 响应式与主题：深浅色两套 + color-scheme 双值；断点仅 390 / 720 / 900 / 1200；无 overflow-x:hidden 与 position:fixed', () => {
  assert.match(css, /\[data-theme='light'\]\s*\{/);
  assert.match(css, /:root,\s*\n\[data-theme='dark'\]\s*\{/);
  assert.equal((css.match(/color-scheme:\s*(dark|light);/g) || []).length, 2);
  assert.match(css, /\[hidden\]\s*\{\s*display:\s*none\s*!important;/);
  const breakpoints = [...css.matchAll(/@media \((?:min|max)-width:\s*(\d+)px\)/g)].map((m) => Number(m[1])).sort((a, b) => a - b);
  assert.deepEqual(breakpoints, [390, 720, 900, 1200]);
  assert.match(css, /@media \(min-width: 1200px\)\s*\{\s*:root\s*\{\s*--text-display:\s*36px;/); // 镜像 token 源的响应式值
  assert.doesNotMatch(css, /overflow-x:\s*hidden/);
  assert.doesNotMatch(css, /position:\s*fixed/); // 弹窗用原生 <dialog>（sr-only 的 absolute 为标准用法）
  assert.match(css, /\.table-wrap\s*\{[^}]*overflow-x:\s*auto/); // 仅表格容器兜底
  assert.match(css, /\.chart-scroll\s*\{[^}]*overflow-x:\s*auto/); // 分桶趋势容器内滚动（390 不溢出）
  assert.match(css, /@media \(prefers-reduced-motion: reduce\)/);
  assert.match(css, /:focus-visible\s*\{\s*outline:\s*2px solid var\(--color-focus\);\s*outline-offset:\s*2px;/);
  // 三列额度卡挂 ≥900（1440 视口下内容框约 1078 宽）；720–899 双列且 MCP 卡跨全宽；明细区 ≥900 双列
  const media900 = css.slice(css.indexOf('@media (min-width: 900px)'));
  assert.match(media900, /\.quota-grid\s*\{\s*grid-template-columns:\s*repeat\(3, minmax\(0, 1fr\)\)/);
  assert.match(media900, /#detail-body\s*\{[^}]*grid-template-columns:\s*minmax\(0, 1fr\) minmax\(0, 1fr\)/);
  const media720 = css.slice(css.indexOf('@media (min-width: 720px)'), css.indexOf('@media (min-width: 900px)'));
  assert.match(media720, /\.quota-grid\s*\{\s*grid-template-columns:\s*repeat\(2, minmax\(0, 1fr\)\)/);
  assert.match(media720, /\.quota-card-wide\s*\{\s*grid-column:\s*1 \/ -1/);
  assert.match(media720, /\.reset-grid\s*\{\s*grid-template-columns:\s*repeat\(2, minmax\(0, 1fr\)\)/);
  // 默认（<720，含 390 视口的 iframe 约 348 宽）单列
  assert.match(css, /\.quota-grid\s*\{\s*display:\s*grid;\s*grid-template-columns:\s*minmax\(0, 1fr\)/);
  assert.match(css, /\.reset-grid\s*\{\s*display:\s*grid;\s*grid-template-columns:\s*minmax\(0, 1fr\)/);
  // 确认弹窗：<dialog> 原生（零定位 CSS）；::backdrop 用 token；390 下宽度受控、按钮命中 ≥40px
  assert.match(css, /dialog\.dialog\s*\{[^}]*width:\s*min\(480px, 100% - 32px\)/);
  assert.match(css, /dialog\.dialog::backdrop\s*\{[^}]*background:\s*var\(--color-overlay\)/);
  assert.match(css, /@media \(max-width: 390px\)[\s\S]*\.dialog-foot \.btn\s*\{[^}]*flex:\s*1/);
});

test('T-27/T-108 触控与 390：按钮命中 ≥40px（--tap-min token）；数值 tabular-nums；长名称 overflow-wrap；页面容器 min-width:0', () => {
  assert.match(css, /--tap-min: 40px;/);
  assert.match(css, /\.btn\s*\{[^}]*min-height:\s*var\(--tap-min\)/);
  assert.match(css, /\.btn-text\s*\{/); // 文字按钮在 .btn 基础上覆盖配色，命中高度沿用 --tap-min
  assert.doesNotMatch(app, /class: 'btn-text(?! btn)[^']*'/); // 所有文字按钮都同时带 btn 类
  assert.match(css, /\.btn\.danger\s*\{[^}]*border-color:\s*var\(--color-danger\)/); // 危险按钮（红字红边，不用实底红）
  assert.match(css, /\.btn \.icon\s*\{/);
  assert.match(css, /\.quota-value\s*\{[^}]*font-variant-numeric:\s*tabular-nums/);
  assert.match(css, /\.reset-count\s*\{[^}]*font-variant-numeric:\s*tabular-nums/);
  assert.match(css, /\.usage-table \.num,\n\.data-table \.num \{[^}]*white-space:\s*nowrap/);
  assert.match(css, /\.usage-table \.name,\n\.data-table \.name \{[^}]*overflow-wrap:\s*anywhere/);
  assert.match(css, /\.quota-head h3\s*\{[^}]*overflow-wrap:\s*anywhere/);
  assert.match(css, /\.page\s*\{[^}]*min-width:\s*0/);
  assert.match(css, /\.quota-card\s*\{[^}]*min-width:\s*0/);
  assert.match(css, /\.reset-card\s*\{[^}]*min-width:\s*0/);
});

test('T-07/T-107 样式 token 纪律：hex / rgba 只出现在文件头镜像段；组件只用 var()；不新增 token；图表只经 CSS 类与 var()', () => {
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
  // 02 §12：本版镜像补齐的变量（overlay / modal 阴影 / chart 三系列 / 轴色）两主题齐备
  for (const name of ['--color-overlay', '--shadow-modal', '--color-chart-1', '--color-chart-2', '--color-chart-3', '--color-chart-axis']) {
    assert.equal([...css.matchAll(new RegExp(`${name}:`, 'g'))].length, 2, `${name} 应在两主题镜像`);
  }
  // SVG 内不写颜色字面量：柱色 / 纹理 / 轴全部走类 + var()
  assert.match(css, /\.chart-scroll svg \.bar\s*\{[^}]*fill:\s*var\(--color-chart-1\)/);
  // 0.3.0：MCP 迷你图（.svg-mini / .bar-mcp）已并入合并图，改由 .mcp-dot / .mcp-line 复用 --color-chart-2
  assert.match(css, /\.chart-scroll svg \.mcp-dot\s*\{[^}]*fill:\s*var\(--color-chart-2\)/);
  assert.match(css, /\.chart-scroll svg \.mcp-line\s*\{[^}]*stroke:\s*var\(--color-chart-2\)/);
  assert.doesNotMatch(css.replace(/\/\*[^]*?\*\//g, ''), /\.bar-mcp|\.svg-mini/); // 旧样式已删除
  assert.match(css, /\.swatch\.line-2\s*\{[^}]*var\(--color-chart-2\)/);
  assert.match(css, /\.chart-scroll svg \.axis\s*\{[^}]*fill:\s*var\(--color-chart-axis\)/);
  assert.match(app, /svgH\('rect', \{\s*\n\s*class: 'bar',/);
  assert.doesNotMatch(app, /fill=\{['"`]#/); // SVG 属性无颜色字面量
});

test('T-110 图表零依赖与无壳层（A-20）：无外部字体 / 脚本 / 图片；SVG / CSS 手绘；无热力图 / 日期选择器', () => {
  assert.doesNotMatch(html + app + css, /<canvas|<img|@font-face/);
  assert.doesNotMatch(css, /url\(/); // CSS 无 url() 引用（纹理用 repeating-linear-gradient / radial-gradient）
  assert.match(app, /url\(#\$\{PATTERN_STRIPE_ID\}\)/); // 唯一 url() 引用：同文档 pattern id（非外部资源）
  assert.match(app, /createElementNS/);
  // 0.3.0（裁决 3 / AC-28）：原生 <input type="date"> 允许（自选日期），仍禁第三方日期组件 / 热力图 / 外链
  assert.equal((html.match(/<input [^>]*type="date"/g) || []).length, 4);
  assert.doesNotMatch(app + html, /热力图|date-picker|datepicker|flatpickr|pikaday|air-datepicker/i);
  assert.doesNotMatch(app + html, /localStorage|sessionStorage|indexedDB/);
  assert.doesNotMatch(app, /foreignObject|<image|xlink:href|<use\b|<animate|<set\b|<a\b/);
  // 纹理 pattern id 是代码常量（上游字符串不进属性）
  assert.match(app, /const PATTERN_STRIPE_ID = 'glm-quota-pattern-stripe';/);
  assert.match(app, /fill: `url\(#\$\{PATTERN_STRIPE_ID\}\)`/);
});

test('T1（02 §13）多标签布局静态：tablist / tab ×2 / tabpanel ×2、默认态属性、needle #65–#67、面板归属、#expiry-notice 属性串不变、标签栏无 overflow 且只用既有 token', () => {
  // 结构（§13.2）：标签栏在页头之后、页面级态之前；两个标签按钮；两个面板（统计默认 hidden）；骨架分两组
  assert.match(html, /<div id="tab-bar" role="tablist" aria-label="视图">/); // needle #67
  assert.equal((html.match(/role="tablist"/g) || []).length, 1);
  assert.equal((html.match(/role="tab"/g) || []).length, 2);
  assert.equal((html.match(/role="tabpanel"/g) || []).length, 2);
  assert.match(html, /<button id="tab-quota" class="tab" type="button" role="tab" aria-controls="tabpanel-quota" aria-selected="true" tabindex="0">额度<\/button>/); // #65 + 默认选中
  assert.match(html, /<button id="tab-stats" class="tab" type="button" role="tab" aria-controls="tabpanel-stats" aria-selected="false" tabindex="-1">统计<\/button>/); // #66 + roving tabindex
  assert.match(html, /<div id="tabpanel-quota" role="tabpanel" aria-labelledby="tab-quota" tabindex="0">/);
  assert.match(html, /<div id="tabpanel-stats" role="tabpanel" aria-labelledby="tab-stats" tabindex="0" hidden>/);
  assert.match(html, /<div id="loading-quota" class="loading-group">/);
  assert.match(html, /<div id="loading-stats" class="loading-group" hidden>/);
  assert.ok(html.indexOf('</header>') < html.indexOf('id="tab-bar"'));
  assert.ok(html.indexOf('id="refresh-status"') < html.indexOf('id="tab-bar"'));
  assert.ok(html.indexOf('id="tab-bar"') < html.indexOf('id="page-empty"'));
  // 既有属性整串不变：#expiry-notice、#page-loading、#reset-status（被静态断言整串匹配的节点移动时不得改写）
  assert.match(html, /<section class="notice" id="expiry-notice" aria-label="订阅到期"><\/section>/);
  assert.match(html, /id="page-loading" role="status" aria-busy="true" aria-label="正在加载"/);
  // 面板归属与顺序（§13.1）：额度 = 套餐额度 → 重置卡 → 到期条 → 脚注；统计 = 活跃度 → 用量明细（含峰谷说明条）
  const order = (a, b) => assert.ok(html.indexOf(a) < html.indexOf(b), `${a} 应在 ${b} 之前`);
  order('id="tabpanel-quota"', 'id="quota-h"');
  order('id="quota-h"', 'id="reset-section"');
  order('id="reset-section"', 'id="expiry-notice"');
  order('id="expiry-notice"', 'class="footnote"');
  order('class="footnote"', 'id="tabpanel-stats"');
  order('id="tabpanel-stats"', 'id="panel-activity"');
  order('id="panel-activity"', 'id="panel-detail"');
  order('id="detail-trend"', 'id="peak-note"');
  order('id="peak-note"', '</main>');
  // 额度骨架组：额度 ×3 → 重置卡 ×2 → 到期条；统计骨架组：两面板
  const quotaSkeleton = html.slice(html.indexOf('id="loading-quota"'), html.indexOf('id="loading-stats"'));
  assert.equal((quotaSkeleton.match(/quota-card skeleton-card/g) || []).length, 3);
  assert.equal((quotaSkeleton.match(/reset-card skeleton-card/g) || []).length, 2);
  assert.equal((quotaSkeleton.match(/notice skeleton-card/g) || []).length, 1);
  const statsSkeleton = html.slice(html.indexOf('id="loading-stats"'), html.indexOf('</div>\n\n      <!-- 内容区'));
  assert.equal((statsSkeleton.match(/panel skeleton-card/g) || []).length, 2);
  // 弹窗仍在 main 之外；无新增壳层元素（标签栏之外不出现导航 / 侧栏）
  assert.ok(html.indexOf('</main>') < html.indexOf('<dialog id="use-dialog"'));
  assert.doesNotMatch(html, /<aside\b|<nav\b|class="[^"]*\b(sidebar|topbar|navbar|breadcrumb)\b/i);
  // 既有静态计数不变（T-25）：role=alert 6、stale-bar 5
  assert.equal((html.match(/role="alert"/g) || []).length, 6);
  assert.equal((html.match(/class="stale-bar"/g) || []).length, 5);
  // app.js：常量与状态；selectTab 守卫在前、不请求不渲染；render 四条出口各调一次 syncTabs；方向键；焦点守卫不用 closest
  assert.match(app, /const TAB_IDS = Object\.freeze\(\['quota', 'stats'\]\);/);
  assert.match(app, /activeTab: TAB_DEFAULT/);
  assert.match(app, /function selectTab\(id\) \{\s*\n\s*if \(state\.dialog\) return;/);
  const selectTabBody = app.slice(app.indexOf('function selectTab(id)'), app.indexOf('function selectTab(id)') + 520);
  assert.doesNotMatch(selectTabBody, /fetch\(|api\(|postOnce\(|doRefresh|applySummary|\brender\(\)/); // 零出站、不触发渲染
  assert.match(selectTabBody, /state\.activeTab = id;\s*\n\s*syncTabs\(\);\s*\n\s*tabButton\(id\)\?\.focus\(\);/);
  assert.deepEqual(
    [...app.matchAll(/syncTabs\('(loading|empty|error|content)'\)/g)].map((match) => match[1]).sort(),
    ['content', 'empty', 'error', 'loading'], // 四条出口各恰一次
  );
  assert.match(app, /els\.tabBar\.addEventListener\('click'/); // #tab-bar 上委托
  assert.match(app, /els\.tabBar\.addEventListener\('keydown'/);
  assert.match(app, /event\.key !== 'ArrowRight' && event\.key !== 'ArrowLeft'/);
  // 方向键禁令只约束 #tab-bar 的 keydown 处理块（0.3.0 裁决 3：段控 radiogroup 支持上下键 / Home / End）
  const tabKeyStart = app.indexOf("els.tabBar.addEventListener('keydown'");
  const tabKeyBody = app.slice(tabKeyStart, app.indexOf('});', tabKeyStart));
  assert.ok(tabKeyStart > 0);
  assert.doesNotMatch(tabKeyBody, /event\.key\s*[!=]==\s*'(ArrowDown|ArrowUp|Home|End)'/);
  // 段控（0.3.0）：radiogroup / radio 计数与默认态；不与 T1 tablist / tab 计数冲突
  assert.equal((html.match(/role="radiogroup"/g) || []).length, 2);
  assert.equal((html.match(/role="radio"/g) || []).length, 8);
  assert.match(html, /<h2 id="activity-h">活跃度（近 7 天）<\/h2>/);
  assert.match(html, /<h2 id="detail-h">用量明细（近 3 天）<\/h2>/);
  for (const [rangeId, def] of [['range-activity', 'last7'], ['range-detail', 'last3']]) {
    assert.match(html, new RegExp(`<div id="${rangeId}" class="segmented" role="radiogroup" aria-label="${rangeId === 'range-activity' ? '活跃度时间范围' : '用量明细时间范围'}">`));
    const start = html.indexOf(`id="${rangeId}"`);
    const block = html.slice(start, html.indexOf('</div>', start));
    assert.equal((block.match(/class="seg"/g) || []).length, 4);
    assert.match(block, new RegExp(`data-range="${def}" aria-checked="true" tabindex="0"`));
    assert.equal((block.match(/aria-checked="false" tabindex="-1"/g) || []).length, 3);
  }
  for (const id of ['custom-activity', 'custom-detail']) {
    const start = html.indexOf(`id="${id}"`);
    const block = html.slice(start, html.indexOf('</div>\n              <p ', start));
    assert.match(html, new RegExp(`id="${id}" class="range-custom" hidden`));
    assert.equal((block.match(/type="date"/g) || []).length, 2);
    assert.match(block, /class="btn range-apply" type="button">应用<\/button>/);
  }
  for (const id of ['range-activity-hint', 'range-detail-hint']) must(html, `id="${id}" class="range-hint" role="status" hidden`);
  assert.match(app, /function syncRangeControls\(block\)/);
  assert.match(app, /const RANGE_INVALID_HINT = '日期范围无效，已恢复默认范围';/);
  assert.match(app, /const GRANT_TYPE_LABELS = Object\.freeze\(\{ GLOBAL: '通用' \}\);/);
  assert.match(app, /function inHiddenTabpanel\(node\)/); // 焦点归位守卫
  assert.doesNotMatch(app, /\.closest\(/); // 沿 parentNode 上溯，不用 closest
  assert.match(app, /tabButton\(state\.activeTab\)\?\.focus\(\)/);
  // 会话内记忆只存内存：无本地存储、不改 URL / history / hash
  assert.doesNotMatch(app, /localStorage|sessionStorage|history\.(push|replace)State|location\.hash|location\.href\s*=/);
  // 五个区块渲染 / 刷新 / 倒计时函数未因标签而分叉：render() 仍依次渲染五区块
  assert.match(app, /renderQuota\(\);\s*\n\s*renderReset\(\);\s*\n\s*renderExpiry\(\);\s*\n\s*renderActivity\(\);\s*\n\s*renderDetail\(\);\s*\n\s*updateCountdowns\(\);/);
  // styles.css（§13.3 / §13.6）：下划线式页签；不设 overflow；只用既有 token；面板容器承接原 #content 的栅格；#content 纯包裹
  const rule = (selector) => {
    const start = css.indexOf(`${selector} {`);
    assert.ok(start >= 0, `缺少规则 ${selector}`);
    return css.slice(start, css.indexOf('}', start)).replace(/\/\*[^]*?\*\//g, ''); // 剥掉注释再断言
  };
  const bar = rule('#tab-bar');
  assert.match(bar, /display:\s*flex/);
  assert.match(bar, /gap:\s*8px/);
  assert.match(bar, /min-height:\s*44px/);
  assert.match(bar, /border-bottom:\s*1px solid var\(--sd-border-soft\)/);
  assert.doesNotMatch(bar, /overflow|flex-wrap/); // 不滚动、不换行（不裁切焦点环）
  const tab = rule('.tab');
  assert.match(tab, /min-height:\s*40px/); // 命中高度 ≥ 40（--tap-min 量级；与页签栏 44 高配套）
  assert.match(tab, /padding:\s*0 16px/);
  assert.match(tab, /border-bottom:\s*2px solid transparent/);
  assert.match(tab, /color:\s*var\(--color-muted\)/);
  assert.match(tab, /font-size:\s*var\(--text-body\)/); // 15px
  assert.match(tab, /font-weight:\s*500/);
  assert.match(css, /\.tab\[aria-selected='true'\]\s*\{[^}]*color:\s*var\(--color-accent\)[^}]*border-bottom-color:\s*var\(--color-accent\)[^}]*font-weight:\s*600/); // 文字色 + 下划线 + 字重 + 语义四重表达
  assert.doesNotMatch(css, /\.tab\b[^{]*\{[^}]*background:\s*var\(--color-accent/); // 选下划线不选胶囊：选中态无填充底
  assert.match(css, /\[role='tabpanel'\],\n\.loading-group\s*\{[^}]*display:\s*grid[^}]*gap:\s*16px[^}]*min-width:\s*0/);
  assert.doesNotMatch(rule('#content'), /display:\s*grid/); // #content 改为纯包裹
  for (const selector of ['#tab-bar', '.tab', ".tab[aria-selected='true']"]) {
    assert.doesNotMatch(rule(selector), /#[0-9a-fA-F]{3,8}\b|rgba?\(/, `${selector} 不得出现颜色字面量`);
  }
  const panelRuleStart = css.indexOf("[role='tabpanel'],"); // 分组选择器：面板 + 骨架分组共用一条规则
  assert.doesNotMatch(css.slice(panelRuleStart, css.indexOf('}', panelRuleStart)), /#[0-9a-fA-F]{3,8}\b|rgba?\(/);
  // 标签栏 / 面板规则不落在任何媒体查询内（不新增断点；断点集合仍由 T-27 断言为 390 / 720 / 900 / 1200）
  const firstMedia = css.indexOf('@media (min-width: 720px)');
  assert.ok(css.indexOf('#tab-bar {') < firstMedia);
  assert.ok(css.indexOf("[role='tabpanel'],") < firstMedia);
});

test('T1b（03 §13.7 裁决）静态：PEAK 纹理覆盖层无任何 CSS fill 规则且 .bar-peak 死规则已删；pattern 仅趋势图定义一次；基线 / 提示行分隔样式只用既有 token；锚点规则用于三张图', () => {
  const cssCode = css.replace(/\/\*[^]*?\*\//g, ''); // 断言用：先剥掉注释（注释里会提到类名）
  const ruleOf = (selector) => {
    const start = cssCode.indexOf(`${selector} {`);
    return start >= 0 ? cssCode.slice(start, cssCode.indexOf('}', start)) : null;
  };
  // ① 纹理覆盖层：类名不命中任何 CSS 规则（CSS fill 会覆盖 SVG 表现属性 fill="url(#…)"）
  assert.doesNotMatch(cssCode, /bar-peak-pattern[^{]*\{[^}]*\}/); // 不得为该类写任何规则
  assert.equal(ruleOf('.chart-scroll svg .bar-peak'), null); // 首轮遗留的 .bar-peak { fill } 死规则已移除
  assert.ok(ruleOf('.chart-scroll svg .bar'));
  assert.match(app, /class: 'bar-peak-pattern',[\s\S]{0,160}fill: `url\(#\$\{PATTERN_STRIPE_ID\}\)`/); // 同一个 rect：类名 + 纹理引用
  assert.equal((app.match(/fill: `url\(#\$\{PATTERN_STRIPE_ID\}\)`/g) || []).length, 1); // 纹理引用只在覆盖层
  assert.equal((app.match(/patternDefs\(/g) || []).length, 2); // 定义 + 趋势图内的一次调用（每日图不再内嵌同 id pattern）
  assert.match(app, /const children = \[patternDefs\(PATTERN_STRIPE_ID, 'stripe'\), baselineNode\(CHART_HEIGHT\)\]/);
  assert.doesNotMatch(app, /const children = \[patternDefs\(PATTERN_STRIPE_ID, 'stripe'\)\];/);
  // ② 标签带 / 基线 / 锚点
  assert.match(app, /const AXIS_BAND = 16;/);
  assert.match(app, /const PEAK_LABEL_BAND = 16;/);
  assert.match(app, /const AXIS_LABEL_BASELINE_OFFSET = 5;/);
  assert.equal((app.match(/baselineNode\(/g) || []).length, 3); // 定义 + 合并图 / 趋势图各一（0.3.0 迷你图已并入合并图）
  assert.equal((app.match(/chartLabelAnchor\(/g) || []).length, 3); // 峰值定位定义 + 合并图 / 趋势图各一
  assert.match(app, /function peakLabelPlacement\(index, slotCount, centerPercent, barTop\)/);
  assert.match(app, /barGeometry\(tokensValue, maxTokens, CHART_HEIGHT, PEAK_LABEL_BAND\)/); // 合并图 Tokens 柱顶部预留峰值标注带
  assert.match(app, /function activityChart\(series\)/);
  assert.doesNotMatch(app, /dailyChart|mcpMiniChart/); // 两张旧图已由合并图替代
  assert.match(css, /\.chart-scroll svg \.chart-baseline\s*\{[^}]*stroke:\s*var\(--color-chart-axis\)[^}]*stroke-width:\s*1/);
  // ③ 指标井提示行分隔：只用既有 token，无颜色字面量
  const item = ruleOf('.stat-well .stat-hint-item');
  const sep = ruleOf('.stat-well .stat-hint-sep');
  assert.ok(item && /white-space:\s*nowrap/.test(item));
  assert.ok(sep && /color:\s*var\(--color-muted\)/.test(sep) && /margin/.test(sep));
  for (const text of [ruleOf('.chart-scroll svg .chart-baseline'), item, sep]) {
    assert.doesNotMatch(text, /#[0-9a-fA-F]{3,8}\b|rgba?\(|url\(/);
  }
  assert.doesNotMatch(css, /url\(/); // T-110 既有约束保持：CSS（含注释）不出现 url(
});

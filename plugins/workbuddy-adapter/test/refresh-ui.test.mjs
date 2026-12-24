/* 分片 R（v0.2.9 刷新修复）：页头刷新全部账号 / 添加账号后自动刷新 / 页面内定时自动刷新（源码级静态断言）。
 * 仓库无 DOM 运行时且不新增依赖；真实交互与视口由测试阶段用 headless Chromium 替身页面核对。
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';

const pluginRoot = path.resolve(import.meta.dirname, '..');
const read = (name) => fs.readFileSync(path.join(pluginRoot, name), 'utf8');
const json = (name) => JSON.parse(read(name));

function sliceBetween(source, startMark, endMark, label) {
  const start = source.indexOf(startMark);
  assert.ok(start >= 0, `${label}：缺少起点标记 ${startMark}`);
  const end = source.indexOf(endMark, start);
  assert.ok(end > start, `${label}：缺少终点标记 ${endMark}`);
  return source.slice(start, end);
}

test('RU-01 页头「刷新」= 刷新全部账号（模型与积分），不是仅重读本地缓存', () => {
  const js = read('ui/app.js');
  assert.ok(js.includes('const REFRESH_ALL_CONCURRENCY = 2;'), '并发上限 2');
  assert.ok(js.includes('function refreshAllAccounts({ reason = \'manual\' } = {})'), '刷新全部函数');
  assert.ok(
    js.includes("els.refresh.addEventListener('click', () => void refreshAllAccounts({ reason: 'manual' }));"),
    '页头刷新点击触发全量刷新',
  );
  assert.equal(js.includes("els.refresh.addEventListener('click', () => loadAll())"), false, '不再仅调用 loadAll');
  assert.ok(js.includes("state.refreshingAll = true;"), '刷新中状态');
  assert.ok(js.includes("els.refresh.textContent = state.refreshingAll ? '刷新中' : '刷新';"), '按钮文案显示刷新中');
  assert.ok(js.includes('`acc-refresh:${account.id}`'), '复用单账号刷新接口');
  assert.ok(js.includes("api('POST', `/accounts/${account.id}/refresh`, {})"), '逐账号调用刷新接口');
  assert.ok(
    js.includes('Array.from({ length: Math.min(REFRESH_ALL_CONCURRENCY, candidates.length) }, () => worker())'),
    '受限并发执行',
  );
  assert.ok(js.includes('`已刷新 ${completed} 个账号的模型与积分`'), '全部成功汇总');
  assert.ok(js.includes('`已刷新 ${completed} 个账号，${issues.length} 个有告警或失败：${issues.join(\'；\')}`'), '部分失败汇总');
  assert.ok(js.includes("`刷新失败：${issues.join('；')}`"), '全部失败提示');
  assert.ok(js.includes("没有可刷新的账号"), '空池提示');
  const refreshAll = sliceBetween(js, "function refreshAllAccounts(", "// ---------- 顶部/统计/标签", 'RU-01 refreshAllAccounts');
  assert.ok(refreshAll.includes('await loadAll({ silent: true })'), '手动刷新后回读最新视图');
  assert.ok(refreshAll.includes("refreshAllPromise = (async () => {"), '单飞 promise');
  assert.ok(refreshAll.includes('refreshAllPromise = null;'), '结束释放单飞');
  assert.ok(refreshAll.includes('scheduleAutoRefresh();'), '刷新完成后重排自动刷新');
});

test('RU-02 添加账号（导入 / OAuth 提交）成功后自动刷新该账号模型与积分；失败不丢账号', () => {
  const js = read('ui/app.js');
  assert.ok(js.includes("async function autoRefreshAddedAccount(accountId)"), '自动刷新新账号函数');
  const helper = sliceBetween(js, 'async function autoRefreshAddedAccount(', 'function refreshOneAccount(', 'RU-02 helper');
  assert.ok(helper.includes("api('POST', `/accounts/${accountId}/refresh`, {})"), '调用单账号刷新');
  assert.ok(helper.includes("message: '已自动刷新模型与积分'"), '成功文案');
  assert.ok(helper.includes('积分刷新失败：'), '失败降级文案');
  assert.ok(helper.includes("message: `刷新有告警："), '部分告警文案');
  assert.ok(helper.includes('return { ok: false, message: `积分刷新失败：'), '刷新失败返回而非抛出');

  const importBlock = sliceBetween(
    js,
    "const result = await api('POST', '/accounts/import', payload);",
    'setError(formatApiError(err));',
    'RU-02 import',
  );
  assert.ok(importBlock.includes('submit.textContent = \'刷新积分中…\''), '导入后按钮进入刷新态');
  assert.ok(importBlock.includes('const refresh = await autoRefreshAddedAccount(result.account.id);'), '导入后自动刷新');
  assert.ok(importBlock.includes("const baseLabel = result.updated ? '账号已更新' : '账号已导入';"), '保留导入成功文案');
  assert.ok(importBlock.includes('showToast(`${baseLabel}，${refresh.message}`, refresh.ok ? \'success\' : \'error\');'), '合并结果提示');
  assert.ok(importBlock.includes('closeModal();'), '刷新后关闭弹窗');
  assert.ok(importBlock.includes('await loadAll({ silent: true });'), '刷新后回读列表');

  const oauthBlock = sliceBetween(
    js,
    'const result = await api(\'POST\', `/accounts/oauth/${activeLoginId}/commit`, {',
    'setError(formatApiError(err));',
    'RU-02 oauth commit',
  );
  assert.ok(oauthBlock.includes("commitBtn.textContent = '刷新积分中…'"), '提交后按钮进入刷新态');
  assert.ok(oauthBlock.includes('const refresh = await autoRefreshAddedAccount(result.account.id);'), '提交后自动刷新');
  assert.ok(
    oauthBlock.includes("const baseLabel = result.updated ? '账号已更新并加入账号池' : '账号已加入账号池';"),
    '保留 OAuth 成功文案',
  );
  assert.ok(oauthBlock.includes("showToast(`${baseLabel}，${refresh.message}`, refresh.ok ? 'success' : 'error');"), '合并结果提示');
  assert.ok(oauthBlock.includes('closeModal();') && oauthBlock.includes('await loadAll({ silent: true });'), '关闭并回读');

  // 行内「刷新」仍保持单账号行为
  assert.ok(js.includes('onclick: () => refreshOneAccount(account.id),'), '行内刷新按钮');
  assert.ok(js.includes("showToast(`已刷新：${result.account?.models?.length || 0} 个模型，额度已更新`, 'success');"), '行内刷新成功文案保留');
});

test('RU-03 页面周期同步（v0.3.1）：按配置间隔只回读状态不重复刷新上游；进入页面/回到页面按过期判断触发一次刷新', () => {
  const js = read('ui/app.js');
  const timerBlock = sliceBetween(
    js,
    'function autoRefreshIntervalMs()',
    'function renderRefreshButton()',
    'RU-03 timer block',
  );
  assert.ok(timerBlock.includes('const sec = state.meta?.config?.autoRefreshSec;'), '间隔来自后端配置');
  assert.ok(timerBlock.includes('account.enabled !== false && account.authExpired !== true'), '自动刷新跳过停用/登录失效账号');
  assert.ok(timerBlock.includes('account.quota?.updatedAt ? Date.parse(account.quota.updatedAt) : NaN'), '按 quota.updatedAt 判断过期');
  assert.ok(timerBlock.includes('nowMs - updatedAt >= intervalMs'), '超过间隔才触发页面追加刷新');
  assert.ok(timerBlock.includes('async function syncStateSilently()'), '页面静默同步函数');
  assert.ok(timerBlock.includes("const [meta, accounts] = await Promise.all([api('GET', '/meta'), api('GET', '/accounts')]);"), '静默同步只回读状态');
  assert.ok(timerBlock.includes('renderStats();'), '更新顶部统计');
  assert.ok(timerBlock.includes('if (!state.modal) renderContent();'), '更新内容区且不打断弹窗');
  assert.ok(timerBlock.includes('clearTimeout(autoRefreshTimer);'), '链式调度前清理旧定时器');
  assert.ok(timerBlock.includes('setTimeout(async () => {'), '定时器');
  assert.ok(timerBlock.includes('if (!document.hidden && !state.modal && !refreshAllPromise)'), '不可见/弹窗/刷新中跳过');
  assert.ok(timerBlock.includes('await syncStateSilently();'), '到期仅同步后台刷新后的状态');
  assert.equal(timerBlock.includes("refreshAllAccounts({ reason: 'auto' })"), false, '页面定时器不再重复触发上游刷新（后台插件负责）');
  assert.ok(timerBlock.includes('scheduleAutoRefresh();'), '同步后重排');
  assert.equal(timerBlock.includes('loadAll('), false, '同步不重建工具栏（避免搜索框丢焦点）');

  const refreshAll = sliceBetween(js, 'function refreshAllAccounts(', '// ---------- 顶部/统计/标签', 'RU-03 refreshAllAccounts');
  assert.ok(refreshAll.includes('await syncStateSilently();'), '过期追加刷新后静默同步状态');

  // 启动：首次加载后检查过期并可能立即静默刷新
  const bootBlock = sliceBetween(js, 'void (async () => {\n  await loadAll();', '})();\n', 'RU-03 boot');
  assert.ok(bootBlock.includes('scheduleAutoRefresh();'));
  assert.ok(bootBlock.includes('if (state.meta && accountsNeedAutoRefresh()) void refreshAllAccounts({ reason: \'auto\' });'));

  // 可见性切换：隐藏清理定时器；可见时按过期判断，否则重新排期同步状态
  const visibleBlock = sliceBetween(js, "document.addEventListener('visibilitychange'", 'els.refresh.addEventListener', 'RU-03 visibility');
  assert.ok(visibleBlock.includes('stopCheckinPolling();'));
  assert.ok(visibleBlock.includes('clearAutoRefreshTimer();'));
  assert.ok(visibleBlock.includes('if (state.meta && accountsNeedAutoRefresh()) void refreshAllAccounts({ reason: \'auto\' });'));
  assert.ok(visibleBlock.includes('else scheduleAutoRefresh();'));
});

test('RU-04 配置与文档：autoRefresh 后台定时刷新（off/60/300/900/1800/3600，默认 900）、meta 暴露 autoRefreshSec、README 登记', () => {
  const manifest = json('plugin.json');
  assert.equal(manifest.version, '0.3.10');
  const field = manifest.configSchema.find((item) => item.key === 'autoRefresh');
  assert.ok(field, 'configSchema 登记 autoRefresh');
  assert.equal(field.type, 'select');
  assert.equal(field.default, '900');
  assert.ok(String(field.help || '').includes('后台'), 'config help 说明后台刷新');
  assert.ok(String(field.help || '').includes('抖动'), 'config help 说明抖动（v0.3.7 风控规避）');
  assert.deepEqual(field.options.map((item) => item.value), ['off', '60', '300', '900', '1800', '3600']);
  assert.equal(JSON.stringify(manifest.configSchema).includes('autoCheckinEnabled'), false);

  const constantsSrc = read('src/constants.js');
  assert.ok(constantsSrc.includes("PLUGIN_VERSION = '0.3.10'"));
  assert.ok(constantsSrc.includes("autoRefresh: '900'"));
  assert.ok(constantsSrc.includes('export const AUTO_REFRESH_MS = Object.freeze({'));
  assert.ok(constantsSrc.includes('off: 0,'));
  assert.ok(constantsSrc.includes('AUTO_REFRESH_JITTER_RATIO = 0.2'), '抖动比例常量');

  const serviceSrc = read('src/service.js');
  assert.ok(serviceSrc.includes('const autoRefreshKey = String(config.autoRefresh);'));
  assert.ok(serviceSrc.includes("Object.hasOwn(AUTO_REFRESH_MS, autoRefreshKey) ? autoRefreshKey : DEFAULT_CONFIG.autoRefresh"));
  assert.ok(serviceSrc.includes('autoRefreshSec: autoRefreshSecondsOf(config),'));
  assert.ok(serviceSrc.includes('function autoRefreshSecondsOf(config)'));
  assert.ok(serviceSrc.includes('async function runAutoRefreshBatch()'), '插件后台刷新批次');
  assert.ok(serviceSrc.includes('function scheduleAutoRefresh()'), '插件后台计时器调度');
  assert.ok(serviceSrc.includes('autoRefreshIntervalMsOf()'), '读取 autoRefresh 间隔');
  assert.ok(serviceSrc.includes('autoRefreshAccountIds()'), '只刷新启用且未登录失效账号');
  assert.ok(serviceSrc.includes("'auto refresh batch finished'"), '批次汇总日志');
  assert.ok(serviceSrc.includes('refreshAccountInFlight'), '同账号并发刷新 single-flight');
  assert.ok(serviceSrc.includes('jitteredIntervalMs'), '轮间隔抖动（v0.3.7）');
  assert.ok(serviceSrc.includes('shuffledIds'), '账号洗牌（v0.3.7）');

  const readme = read('README.md');
  assert.ok(readme.includes('| `autoRefresh` | select | `900` |'), 'README 配置项表登记 autoRefresh');
  assert.ok(readme.includes('插件后台自动刷新间隔'), 'README 说明后台自动刷新');
  assert.ok(readme.includes('页面关闭/未打开也生效'), 'README 说明页面关闭也生效');
  assert.ok(readme.includes('升级提示（0.3.1）'), 'README 0.3.1 升级提示');
  assert.ok(readme.includes('页头「刷新」'), 'README 描述页头刷新行为');
  assert.ok(readme.includes('添加账号'), 'README 描述添加账号自动刷新');
});

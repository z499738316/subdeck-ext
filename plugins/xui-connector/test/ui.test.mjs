import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';

const pluginRoot = path.resolve(import.meta.dirname, '..');
const read = (name) => fs.readFileSync(path.join(pluginRoot, name), 'utf8');

test('插件 UI 静态约定：握手协议、仅走 /plugin-api、token 不落存储', () => {
  const html = read('ui/index.html');
  const js = read('ui/app.js');
  const css = read('ui/styles.css');

  assert.match(js, /source: 'plugin', type: 'subdeck:ready'/);
  assert.match(js, /type: 'subdeck:token-request'/);
  assert.match(js, /subdeck:init/);
  assert.match(js, /subdeck:theme/);
  assert.match(js, /subdeck:token/);
  assert.match(js, /\/plugin-api\/\$\{PLUGIN_ID\}/);
  assert.doesNotMatch(js, /\/api\/v1\//);
  assert.doesNotMatch(js, /localStorage|sessionStorage|document\.cookie/);
  assert.doesNotMatch(js, /window\.top\.document/);
  assert.doesNotMatch(js, /\.innerHTML\s*=|outerHTML|document\.write/);
  assert.doesNotMatch(js, /eval\(|new Function/);
  // 默认打开客户端与订阅 tab
  assert.match(js, /tab: 'clients'/);

  assert.doesNotMatch(html, /<aside|<iframe|class="[^"]*sidebar/);
  assert.match(html, /id="stats"/);
  assert.match(html, /data-tab="panels"/);
  assert.match(html, /data-tab="clients"/);
  assert.match(html, /data-tab="nodes"/);
  assert.match(css, /\[data-theme='light'\]/);
  assert.match(css, /\[hidden\]\s*\{\s*display:\s*none\s*!important;/);
  assert.match(css, /@media \(max-width: 720px\)/);
  // 0.5.0 排版走查 #1：固定断点 900/720/390；390 统计 2×2（480 单列规则删除）
  assert.match(css, /@media \(max-width: 900px\)/);
  assert.match(css, /@media \(max-width: 390px\)/);
  assert.doesNotMatch(css, /@media \(max-width: 480px\)/);
  assert.doesNotMatch(css, /@media \(max-width: 1020px\)/);
  // 走查 #3：移除 overflow-x:hidden，不掩盖横向溢出
  assert.doesNotMatch(css, /overflow-x:\s*hidden/);
  // fixed 只允许用于 iframe 内的弹窗遮罩与 toast
  const fixedRules = [...css.matchAll(/([^{}]+)\{[^}]*position:\s*fixed;/g)].map((m) => m[1].trim());
  for (const selector of fixedRules) {
    assert.match(selector, /\.(modal-backdrop|toast-root)/, `不允许对页面壳层使用 fixed：${selector}`);
  }
});

test('0.5.0 排版走查：触控命中、间距 8 倍数、弹窗档位、toast 穿透、分段焦点', () => {
  const css = read('ui/styles.css');
  // 走查 #1：≤900 统计 2 列（删除 480 单列）
  const media900 = css.slice(css.indexOf('@media (max-width: 900px)'), css.indexOf('@media (max-width: 900px)') + 200);
  assert.match(media900, /repeat\(2, minmax\(0, 1fr\)\)/);
  // 走查 #2：窄屏触控命中 ≥40（页签/分段/复选/输入/选择卡片）
  const media720 = css.slice(css.indexOf('@media (max-width: 720px)'), css.indexOf('@media (max-width: 390px)'));
  for (const needle of ['min-height: 40px']) {
    assert.ok(media720.includes(needle), `720 媒体查询缺少 ${needle}`);
  }
  assert.match(css, /\.tab\s*\{[^}]*min-height:\s*40px/);
  assert.match(css, /\.toolbar \.spacer\s*\{\s*display:\s*none/);
  // 走查 #8：弹窗 480/640 档、圆角 20、限高滚动 + footer 吸底（sticky 而非 fixed）
  assert.match(css, /width:\s*min\(480px,\s*100%\)/);
  assert.match(css, /\.modal\.wide\s*\{[^}]*min\(640px,\s*100%\)/);
  assert.match(css, /border-radius:\s*var\(--radius-xl\)/);
  assert.match(css, /max-height:\s*calc\(100dvh - 32px\)/);
  assert.match(css, /\.modal-foot\s*\{[^}]*position:\s*sticky/);
  assert.match(css, /background:\s*var\(--overlay\)/);
  // 走查 #3/线索 10：窄屏 toast 全宽 + 容器点击穿透
  assert.match(media720, /pointer-events:\s*none/);
  assert.match(media720, /pointer-events:\s*auto/);
  // 走查 #10：分段筛选焦点不被裁切
  assert.match(css, /\.segmented\s*\{[^}]*overflow:\s*visible/);
  // 走查 #11：控件边框用 control token、浅色遮罩主题化
  assert.match(css, /\.input,\s*\n\s*\.select,\s*\n\s*\.textarea\s*\{[^}]*var\(--border-control\)/);
  assert.match(css, /--overlay: rgba\(16, 36, 52, 0\.4\)/);
  // 走查 #4：面板行 3 列固定网格
  assert.match(css, /\.actions-grid\s*\{[^}]*repeat\(3, minmax\(0, 1fr\)\)/);
  assert.match(css, /\.actions-grid\s*\{[^}]*width:\s*240px/);
  // 走查 #7：地址列与面板列限宽换行
  assert.match(css, /\.cell-url\s*\{[^}]*max-width:\s*200px/);
  assert.match(css, /\.panel-info\s*\{[^}]*max-width:\s*260px/);
  assert.match(css, /\.mono\s*\{[^}]*overflow-wrap:\s*anywhere/);
});

test('0.5.0 面板更新 UI：入口条件、检查三态、确认弹窗、互斥提示、无自动检查（A4）', () => {
  const js = read('ui/app.js');
  const css = read('ui/styles.css');
  // 入口显示/隐藏规则：已停用 / 旧版 API 面板不提供更新入口（AC-01/PU-013 UI 层）
  assert.match(js, /function panelUpdateEligible\(panel\)/);
  assert.match(js, /panel\.enabled !== false && panel\.flavor !== 'legacy'/);
  // 检查三态文案（02 §2.3 逐字）
  for (const needle of ['已是最新', '有可用更新', '检查失败', '检查于 ', '正在检查更新…', '检查中…']) {
    assert.ok(js.includes(needle), `app.js 缺少检查三态文案 ${needle}`);
  }
  for (const needle of ['连接失败 / 超时', '认证失败', '面板版本不支持该接口', '面板获取最新版本失败', '未知错误']) {
    assert.ok(js.includes(needle), `app.js 缺少检查失败类别 ${needle}`);
  }
  // 检查结果行内展示（不只靠 toast）：update-block + role=status
  assert.match(js, /class: 'update-block', role: 'status', 'aria-live': 'polite'/);
  assert.match(css, /\.update-block\s*\{/);
  // 确认弹窗：标题/副标题/四条风险/预计窗口/取消默认焦点/确认 danger 且初始禁用（AC-02/PU-022）
  for (const needle of [
    'title: \'更新面板\'',
    '更新说明与风险',
    '将执行 3-x-ui 官方更新脚本并重启面板服务，期间面板短暂不可用。',
    '更新期间，该面板的订阅实时抓取会短暂失败，节点代理连接可能短暂中断；面板恢复后自动继续。',
    '只更新面板到稳定版最新版本，不更新 Xray 核心，不提供版本降级。',
    '更新失败需到服务器排查，插件不提供自动回滚。',
    '最长等待 10 分钟；确认后该面板操作会锁定至更新结束或超时，超时后仅可重新检测，不会自动重试。',
    '正在核对最新版本…',
    '当前 ${versionLabel(result.currentVersion, \'?\')} → 目标 ${versionLabel(result.latestVersion)}', // R2：版本标签去重 v
    '已是最新版本 ${versionLabel(result.latestVersion)}，无需更新',
    '无需更新',
    '无法确认最新版本：',
    'class: \'btn danger\', type: \'button\', disabled: true',
    "initialFocus: cancel",
    '提交中…',
  ]) {
    assert.ok(js.includes(needle), `app.js 缺少确认弹窗要素 ${needle}`);
  }
  // 取消安全：取消/关闭/Esc/遮罩只 closeModal（零更新请求），核对结果丢弃
  assert.match(js, /onclick: \(\) => closeModal\(\)\s*\}, '取消'\);/);
  assert.match(js, /if \(!state\.modal\) return; \/\/ 弹窗已关闭：丢弃核对结果/);
  // 弹窗内核对为只读检查接口，不发更新请求；仅确认提交才 POST start
  assert.match(js, /api\('POST', `\/panels\/\$\{panel\.id\}\/update\/check`/);
  assert.match(js, /api\('POST', `\/panels\/\$\{panel\.id\}\/update\/start`/);
  assert.equal((js.match(/update\/start/g) || []).length, 1, 'update/start 仅在确认提交处出现');
  // 更新阶段/终态文案（02 §2.5 逐字）
  for (const needle of [
    '已触发', '已提交更新请求',
    '更新执行中',
    '面板重启中，等待恢复', '面板尚未恢复响应，正在等待恢复（最长等待 10 分钟）',
    '结果待确认', '更新请求未确认返回，正在等待面板恢复后核对版本（不会自动重试）',
    '已确认版本', '正在核对面板版本',
    '更新完成', '更新失败', '更新未生效', '更新超时',
    '完成于 ',
  ]) {
    assert.ok(js.includes(needle), `app.js 缺少更新阶段/终态文案 ${needle}`);
  }
  // 失败后的重试入口文案变体（重新检查更新 / 重新检测）
  assert.match(js, /function checkButtonLabel\(panel\)/);
  assert.ok(js.includes("'重新检查更新'"));
  assert.ok(js.includes("'重新检测'"));
  // 互斥（A2）：更新面板置灰 + 行内可见提示（不只靠 title）
  assert.ok(js.includes('另一台面板更新中，请稍后再试'), '缺少互斥提示文案');
  // 更新中行：6 操作全部置灰（服务层另有守卫）
  assert.match(js, /disabled: updating \|\| busyTest/);
  assert.match(js, /disabled: updating \|\| busySync/);
  assert.match(js, /disabled: updating \|\| busyCheck/);
  assert.match(js, /disabled: updating, onclick: \(\) => openPanelModal\(panel\)/);
  // 轮询：仅活动更新时启用；页面隐藏暂停（visibilitychange 跳过）；终态停止
  assert.match(js, /UPDATE_POLL_MS = 2500/);
  assert.match(js, /if \(document\.hidden \|\| updatePollInFlight\) return;/); // 返工 R1：页面隐藏暂停 + 在途互斥
  assert.match(js, /function stopUpdatePolling\(\)/);
  // A4：页面加载不自动检查更新（启动序列只有主题/handshake/loadAll）
  const boot = js.slice(js.indexOf('const params = new URLSearchParams(location.search)'));
  assert.doesNotMatch(boot, /check|Update/i, '启动序列不得自动触发检查更新');
  // 跨 tab 置灰与标注（AC-05）
  assert.ok(js.includes("'面板更新中'"), '缺少跨 tab 更新中标注');
  // 同步全部：跳过面板中性提示，不计失败
  assert.ok(js.includes('更新中已跳过'), '缺少同步跳过中性提示');
  // 弹窗焦点管理与 label 关联（走查 #9）
  assert.match(js, /function trapModalFocus\(event\)/);
  assert.match(js, /previouslyFocused/);
  assert.match(js, /class: 'form-error', role: 'alert'/);
  assert.match(js, /'aria-label': ariaLabel/);
  assert.ok(js.includes("'面板状态筛选'"), '缺少分段筛选 group 名称（面板）');
  assert.ok(js.includes("'客户端同步状态筛选'"), '缺少分段筛选 group 名称（客户端）');
  assert.match(js, /h\('label', isFormControl && controlId \? \{ for: controlId \} : \{\}, label\)/);
});

test('返工 R1（security-threats ST-02/ST-13）：触发传输失败保持锁定、轮询在途互斥、互斥入口置灰', () => {
  const js = read('ui/app.js');
  // ST-02/SR-02：只有插件明确回答「未执行更新」的错误码才恢复「确认更新」可点态
  assert.match(js, /const UPDATE_START_DEFINITE_CODES = new Set\(\[/);
  for (const code of ['another_panel_updating', 'panel_updating', 'no_update_available', 'auth_failed', 'panel_rejected', 'panel_disabled']) {
    assert.ok(js.includes(`'${code}'`), `明确错误码集合缺少 ${code}`);
  }
  // 非明确错误（网络失败/宿主路由错误/超时）：不恢复按钮，进入「结果待确认」并由轮询收敛
  const handler = js.slice(js.indexOf("confirm.addEventListener('click'"), js.indexOf('/** 更新信息块'));
  // R2 起明确判定收敛到 isDefiniteUpdateRejection（服务端 updateTriggered:false 优先、错误码清单兜底）
  assert.ok(handler.includes('isDefiniteUpdateRejection(err)'), 'catch 分支须按明确错误码区分');
  assert.ok(handler.includes("status: 'awaiting'"), '非明确失败须进入结果待确认占位');
  assert.ok(handler.includes('ensureUpdatePolling()'), '非明确失败须启动轮询收敛');
  const restoreCount = (handler.match(/confirm\.disabled = false/g) || []).length;
  assert.equal(restoreCount, 1, '只允许在明确拒绝分支恢复一次确认按钮');
  assert.ok(handler.indexOf('isDefiniteUpdateRejection(err)') < handler.indexOf('confirm.disabled = false'), '恢复按钮只能发生在明确拒绝分支');
  // 插件侧无登记（请求未送达）→ 解锁并提示，不残留本地占位
  assert.ok(js.includes('info.known === false'), '缺少 known:false 解锁分支');
  assert.ok(js.includes('未触发更新；请重新检查更新后再试'), '缺少未送达提示');
  // ST-13/SR-05：轮询在途互斥
  assert.match(js, /if \(document\.hidden \|\| updatePollInFlight\) return;/);
  assert.match(js, /updatePollInFlight = true;/);
  assert.match(js, /updatePollInFlight = false;/);
  // 阶段视图：awaiting 映射「结果待确认」、占位 starting
  assert.ok(js.includes("info.status === 'awaiting'"));
  assert.ok(js.includes('正在提交更新请求…'));
  // 互斥：入口可见但置灰（02 §2.1）
  assert.match(js, /disabled: mutexHint/);
});

test('S-03 握手符合宿主 4.26.0 契约：nonce + sessionKey + load 后 ready', () => {
  const js = read('ui/app.js');
  // ready 只在 load 后发送且携带 URL nonce
  assert.match(js, /addEventListener\('load', sendReady\)/);
  assert.match(js, /type: 'subdeck:ready', nonce: handshake\.nonce/);
  // token-request 携带 nonce 与 sessionKey
  assert.match(js, /type: 'subdeck:token-request',\s*\n\s*nonce: handshake\.nonce,\s*\n\s*sessionKey: handshake\.sessionKey/);
  // nonce 只读自 URL query；sessionKey 只来自 subdeck:init payload
  assert.match(js, /new URLSearchParams\(location\.search\)\.get\('nonce'\)/);
  assert.match(js, /data\.payload\?\.sessionKey/);
  // 不从 URL/存储读取 token；token 只存内存
  assert.doesNotMatch(js, /token\s*=\s*new URLSearchParams/);
  assert.doesNotMatch(js, /localStorage|sessionStorage|document\.cookie/);
});

test('AC-07 内容同步状态展示：四态文案、重试入口、过时文案清除、无敏感值', () => {
  const js = read('ui/app.js');
  const css = read('ui/styles.css');
  // 三态徽标 + 处理中 + aria-busy
  for (const needle of ['内容已同步', '内容未同步', '同步中', 'aria-busy', '刷新内容', '未映射']) {
    assert.ok(js.includes(needle), `app.js 缺少 ${needle}`);
  }
  // 过时文案清除
  assert.doesNotMatch(js, /待宿主|只开放订阅名称|内容同步待宿主支持/);
  // 订阅名不可变提示与新帮助文案
  assert.ok(js.includes('创建后不可修改'));
  assert.ok(js.includes('创建后自动建立订阅映射')); // v0.4.0：help 改为模式中立文案
  // 徽标/反馈区分
  for (const needle of ['订阅已创建，内容已同步', '订阅映射已更新，内容已同步', '但内容未同步：']) {
    assert.ok(js.includes(needle), `app.js 缺少反馈文案 ${needle}`);
  }
  // 表格滚动区可聚焦（建议 H）
  assert.match(js, /role: 'region', 'aria-label': '数据表格，可横向滚动'/);
  // 样式：warn toast、sub-cell 限宽、浅色主题对齐后的状态色
  assert.match(css, /\.toast\.warn/);
  assert.match(css, /\.sub-cell/);
  assert.match(css, /--warn: #7a5200/);
  assert.match(css, /--success: #176743/);
  assert.match(css, /color-scheme: light/);
  assert.match(css, /color-scheme: dark/);
  // 页面不出现订阅地址形态与内容正文（无 /sub/ 拼接、无内容渲染点）
  assert.doesNotMatch(js, /\/sub\//);
});

test('插件 manifest 与包结构符合 host.v1 约定', () => {
  const manifest = JSON.parse(read('plugin.json'));
  assert.equal(manifest.apiVersion, 'host.v1');
  assert.equal(manifest.id, 'xui-connector');
  assert.equal(manifest.type, 'connector');
  assert.match(manifest.id, /^[a-z][a-z0-9-]{0,38}[a-z0-9]$/);
  assert.equal(manifest.entry, 'src/index.js');
  assert.ok(fs.existsSync(path.join(pluginRoot, manifest.entry)));
  assert.ok(fs.existsSync(path.join(pluginRoot, manifest.ui.entry)));
  assert.equal(manifest.menu.path, '/plugins/xui-connector');
  assert.ok(manifest.permissions.allowPrivateNetwork);
  assert.ok(manifest.permissions.network.includes('*'));
  for (const token of manifest.permissions.hostApi) {
    assert.ok(
      [
        'config.read',
        'storage.kv',
        'http.request',
        'subscriptions.read',
        'subscriptions.write',
        'subscriptions.content.write',
        'aggregates.read',
        'aggregates.write',
        'resources.read',
        'notifications.emit',
        'log.write',
      ].includes(token),
      `未知 hostApi token ${token}`,
    );
  }
  const pkg = JSON.parse(read('package.json'));
  assert.equal(pkg.type, 'module');
  assert.ok(pkg.scripts.test);
  assert.ok(fs.existsSync(path.join(pluginRoot, 'package-lock.json')));
});

test('入口模块导出 host.v1 生命周期函数', async () => {
  const mod = await import('../src/index.js');
  assert.equal(typeof mod.activate, 'function');
  assert.equal(typeof mod.deactivate, 'function');
  assert.equal(typeof mod.configChanged, 'function');
  assert.equal(typeof mod.migrate, 'function');
  assert.equal(typeof mod.handleApi, 'function');
  const notReady = await mod.handleApi({ method: 'GET', path: '/meta', query: {}, body: '' });
  assert.equal(notReady.status, 503);
});

test('返工 F-4：握手只接受宿主父窗口消息；编辑/绑定响应兼容顶层 mapping 与 client.mapping', () => {
  const js = read('ui/app.js');
  // event.source 校验必须先于消息体判断
  const listener = js.slice(js.indexOf("window.addEventListener('message'"), js.indexOf("window.addEventListener('message'") + 400);
  const sourceCheck = listener.indexOf('event.source !== window.parent');
  const bodyCheck = listener.indexOf("data.source !== 'subdeck'");
  assert.ok(sourceCheck >= 0, '缺少 event.source === window.parent 校验');
  assert.ok(bodyCheck >= 0 && sourceCheck < bodyCheck, 'event.source 校验须先于消息体判断');
  // 编辑 / 节点绑定的「内容未同步」warn 分支数据源兼容两种响应形状
  const tolerant = js.match(/result\.mapping \|\| result\.client\?\.mapping/g) || [];
  assert.equal(tolerant.length, 2, '编辑弹窗与绑定弹窗各应有一处');
});

test('v0.3.0 面板表单含可选「订阅内容地址」输入，列表仅在设置时显示一行小字；页面不拼接订阅路径', () => {
  const js = read('ui/app.js');
  assert.ok(js.includes("name: 'subscriptionBaseUrl'"));
  assert.ok(js.includes('订阅内容地址（选填）')); // v0.4.0：标签随模式切换（本地内容态）
  assert.ok(js.includes('订阅内容地址 ${panel.subscriptionBaseUrl}'));
  // 提交时始终携带（空串 = 清除/未设置），编辑态预填
  assert.ok(js.includes('subscriptionBaseUrl: subBaseUrlInput.value.trim()'));
  assert.ok(js.includes("value: panel?.subscriptionBaseUrl || ''"));
  // 帮助文案带 aria-describedby 关联；页面仍不出现 /sub/ 拼接
  assert.ok(js.includes("'aria-describedby': 'help-subscription-base-url'"));
  assert.ok(js.includes('helpId'));
  assert.doesNotMatch(js, /\/sub\//);
});

test('v0.4.0 远程订阅模式 UI：模式卡片、远程三态、转换按钮、缺地址引导与脱敏', () => {
  const js = read('ui/app.js');
  const css = read('ui/styles.css');
  // 面板表单：订阅模式选择卡片与文案
  for (const needle of ['订阅模式', '远程订阅（默认）', '内网面板选此项', '已有映射保持原模式', "role: 'group', 'aria-label': '订阅模式'"]) {
    assert.ok(js.includes(needle), `app.js 缺少 ${needle}`);
  }
  // 订阅单元格远程三态与提示
  for (const needle of ['远程订阅', '远程订阅 · 待同步', '远程订阅 · 刷新失败', '已请求刷新', '配置面板', '该面板未配置订阅内容地址，无法建立远程订阅']) {
    assert.ok(js.includes(needle), `app.js 缺少 ${needle}`);
  }
  // 行主按钮与反馈
  for (const needle of ['转为远程订阅', '转为本地内容', '转换中…', '已请求 Subdeck 刷新', '订阅刷新请求失败', '创建后自动建立订阅映射']) {
    assert.ok(js.includes(needle), `app.js 缺少 ${needle}`);
  }
  // remote 行不再使用「刷新内容」语义（仅 local 保留）
  assert.ok(js.includes("mode === 'local'"));
  // 警示样式
  assert.match(css, /\.field \.help\.warn/);
  assert.match(css, /\.cell-sub \.warn/);
  // 页面不出现订阅地址拼接 / sub_id 形态
  assert.doesNotMatch(js, /\/sub\//);
  assert.doesNotMatch(js, /subIdMasked \+|subscriptionUrl/);
});

test('返工 R2（04-test 缺陷① + security-review SR-N04/双 v）：终态后入口恢复、收敛不失真、版本标签去重', () => {
  const js = read('ui/app.js');
  // 缺陷①：历史终态不再永久否决「更新面板」入口（showUpdate 不含 hasFinishedResult；仍以晚于终态的新检查结果为准）
  assert.doesNotMatch(js, /hasFinishedResult/, 'showUpdate 不得再被历史终态否决');
  const showUpdate = js.slice(js.indexOf('const showUpdate ='), js.indexOf('const showUpdate =') + 260);
  assert.match(showUpdate, /eligible && !updating/);
  assert.match(showUpdate, /check\?\.phase === 'done' && check\.result\?\.hasUpdate === true/);
  assert.match(js, /function effectiveCheckOf\(panelId\)/, '仍只采用晚于终态完成时间的新检查结果');
  // SR-N04 b：明确拒绝以服务端 updateTriggered:false 为准，错误码清单兜底且与服务层对齐
  assert.match(js, /function isDefiniteUpdateRejection\(err\)/);
  assert.match(js, /err\?\.details\?\.updateTriggered === false/);
  const handler = js.slice(js.indexOf("confirm.addEventListener('click'"), js.indexOf('/** 更新信息块'));
  assert.ok(handler.includes('isDefiniteUpdateRejection(err)'), '提交处理器须使用统一判定');
  for (const code of ['rate_limited', 'network_denied']) {
    assert.ok(js.includes(`'${code}'`), `明确码集合应与服务层对齐：${code}`);
  }
  // SR-N04 a：提交前记下旧终态；轮询取回同一旧终态 → 视为本次未登记，不当本次结果展示
  assert.match(js, /attemptAfter: previousTerminal/);
  assert.match(js, /const staleTerminal =/);
  assert.match(js, /info\.known === false \|\| staleTerminal/);
  // 双 v 去重：版本拼接统一走 versionLabel，不再直接 `v${…}`
  assert.match(js, /function versionLabel\(value, fallback = '版本未知'\)/);
  assert.match(js, /replace\(\/\^v\+\/i, ''\)/);
  const rawConcat = [...js.matchAll(/`[^`]*\bv\$\{/g)];
  assert.equal(rawConcat.length, 1, '除 versionLabel 自身外不得再有 v${…} 拼接');
  for (const needle of [
    '当前 ${versionLabel(result.currentVersion',
    '目标 ${versionLabel(result.latestVersion)}',
    '最新 ${versionLabel(result.latestVersion)}',
    '已是最新版本 ${versionLabel(result.latestVersion)}',
    '${versionLabel(panel.version, \'?\')}',
  ]) {
    assert.ok(js.includes(needle), `缺少版本标签渲染：${needle}`);
  }
});


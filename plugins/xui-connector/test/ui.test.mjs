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
  assert.match(css, /@media \(max-width: 480px\)/);
  // fixed 只允许用于 iframe 内的弹窗遮罩与 toast
  const fixedRules = [...css.matchAll(/([^{}]+)\{[^}]*position:\s*fixed;/g)].map((m) => m[1].trim());
  for (const selector of fixedRules) {
    assert.match(selector, /\.(modal-backdrop|toast-root)/, `不允许对页面壳层使用 fixed：${selector}`);
  }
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

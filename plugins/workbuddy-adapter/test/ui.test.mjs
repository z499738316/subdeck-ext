import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { GATEWAY_SPEC } from '../src/constants.js';

const pluginRoot = path.resolve(import.meta.dirname, '..');
const read = (name) => fs.readFileSync(path.join(pluginRoot, name), 'utf8');

test('插件 UI 静态约定：握手、仅走 /plugin-api、无存储 token、响应式与 fixed 限制', () => {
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
  assert.match(js, /tab: 'accounts'/);
  assert.match(js, /plugin-http\/workbuddy-adapter\/v1/, 'Base URL 为完整公共路由路径（含 /v1）');

  assert.doesNotMatch(html, /<aside|<iframe|class="[^"]*sidebar/);
  assert.match(html, /id="stats"/);
  assert.match(html, /data-tab="accounts"/);
  assert.match(html, /data-tab="keys"/);
  assert.match(html, /data-tab="pool"/);
  assert.match(css, /\[data-theme='light'\]/);
  assert.match(css, /\[hidden\]\s*\{\s*display:\s*none\s*!important;/);
  assert.match(css, /@media \(max-width: 720px\)/);
  assert.match(css, /@media \(max-width: 480px\)/);
  const fixedRules = [...css.matchAll(/([^{}]+)\{[^}]*position:\s*fixed;/g)].map((m) => m[1].trim());
  for (const selector of fixedRules) {
    assert.match(selector, /\.(modal-backdrop|toast-root|textarea)/, `不允许对页面壳层使用 fixed：${selector}`);
  }
});

test('S-03 握手符合宿主 4.26 契约：nonce + sessionKey + load 后 ready + 来源校验', () => {
  const js = read('ui/app.js');
  assert.match(js, /addEventListener\('load', sendReady\)/);
  assert.match(js, /type: 'subdeck:ready', nonce: handshake\.nonce/);
  assert.match(js, /type: 'subdeck:token-request',\s*\n\s*nonce: handshake\.nonce,\s*\n\s*sessionKey: handshake\.sessionKey/);
  assert.match(js, /new URLSearchParams\(location\.search\)\.get\('nonce'\)/);
  assert.match(js, /data\.payload\?\.sessionKey/);
  assert.doesNotMatch(js, /token\s*=\s*new URLSearchParams/);
  assert.doesNotMatch(js, /localStorage|sessionStorage|document\.cookie/);
  // event.source 校验先于消息体判断；不接受 basePath
  const listener = js.slice(js.indexOf("window.addEventListener('message'"), js.indexOf("window.addEventListener('message'") + 400);
  const sourceCheck = listener.indexOf('event.source !== window.parent');
  const bodyCheck = listener.indexOf("data.source !== 'subdeck'");
  assert.ok(sourceCheck >= 0 && bodyCheck >= 0 && sourceCheck < bodyCheck);
  assert.doesNotMatch(js, /basePath/);
});

test('AC-11 网关状态卡语义：入口状态/可用账号/Base URL/提示/调度规则；过时文案清除', () => {
  const js = read('ui/app.js');
  const css = read('ui/styles.css');
  for (const needle of [
    'OpenAI 兼容入口',
    '可用账号',
    '暂无可用账号，请求将返回 503',
    '请先生成 Key',
    '经反向代理访问时以反代配置为准',
    '调度规则',
    'x-session-id',
    'prompt_cache_key',
    '仅支持 /v1/models 与 /v1/chat/completions',
    '支持文本与图片输入（图片需所选模型支持，见 /v1/models 能力标记）',
    '还没有账号，请求将返回 503；请先添加账号',
    '没有启用中的 API Key，请求将返回 401',
    '配置的 Base URL 不以 /v1 结尾，客户端可能请求到错误路径',
    '来自插件配置「对外 Base URL」。',
    '未就绪',
    'v0.2.0 暂未强制生效',
  ]) {
    assert.ok(js.includes(needle), `app.js 缺少 ${needle}`);
  }
  // 过时文案清除
  assert.doesNotMatch(js, /公共入口待接入|待接入|平台能力缺失|Subdeck 上游/);
  // 浅色 token 对齐 + 警示样式
  assert.match(css, /\.cell-sub\.warn/);
  assert.match(css, /--warn: #7a5200/);
  assert.match(css, /--success: #176743/);
  assert.match(css, /color-scheme: light/);
  assert.match(css, /color-scheme: dark/);
  // 不出现 Key 明文/登录态展示字段
  assert.doesNotMatch(js, /\.keyHash|authCipher|accessToken\s*:/);
});

test('KUI-01~06 v0.2.1 查看交互 / 文案更新 / 明文零驻留 / 资源同步入口（静态断言）', () => {
  const js = read('ui/app.js');
  const css = read('ui/styles.css');
  // KUI-01 查看按钮 + 确认框 + 复制 + 提示
  for (const needle of [
    '查看',
    '查看 API Key',
    '显示明文',
    '将显示 Key「',
    '的明文并可复制。明文即访问凭据，请勿截图或外传；复制后请及时关闭。',
    "'查看'",
    'reveal',
    '/reveal`',
    "confirm: true",
    'API Key 已复制',
  ]) {
    assert.ok(js.includes(needle), `app.js 缺少 ${needle}`);
  }
  // KUI-02 过时文案清除 + 新「可重看」说明（查看弹窗与轮换确认框两处）
  assert.doesNotMatch(js, /只显示一次/, '「只显示一次」类文案必须清除');
  assert.ok(js.includes('已加密保存，可在列表「查看」随时复制。'), '查看弹窗可重看说明');
  assert.ok(js.includes('新 Key 将加密保存，可在列表随时查看。'), '轮换确认框可重看说明');
  assert.ok(js.includes('Key 已加密保存，可在列表「查看」随时复制；更换凭据加密密钥后需重新轮换。'), 'Key 区说明行');
  // KUI-03 存量 Key 引导
  assert.ok(js.includes('该 Key 创建于旧版，明文不可恢复；轮换后即可随时查看。'), '旧版 Key 引导文案');
  assert.ok(js.includes("'轮换 Key'"), '不可恢复弹窗提供轮换入口');
  // KUI-04 凭据密钥不匹配引导
  assert.ok(js.includes('凭据加密密钥已更换，该 Key 明文无法恢复，请轮换。'), '密钥不匹配引导文案');
  // config_required 引导
  assert.ok(js.includes('尚未设置凭据加密密钥，无法解密 Key 明文；请在插件配置中设置后再试。'), '未设置凭据密钥引导');
  // KUI-05 明文零驻留：不写 state、无存储、弹窗局部变量；无 keyCipher 字段名
  assert.doesNotMatch(js, /state\.reveal|dataset\.key|\.key\s*=\s*result/);
  assert.doesNotMatch(js, /keyCipher/);
  assert.doesNotMatch(js, /localStorage|sessionStorage|document\.cookie/);
  assert.ok(js.includes('autocomplete'), '明文输入框 autocomplete="off"');
  assert.ok(js.includes("'aria-label': 'API Key 明文'"), '明文输入框 aria-label');
  // 必做 G 焦点管理
  assert.ok(js.includes('initialFocus'), 'showModal 支持初始焦点');
  assert.ok(js.includes('returnFocus'), 'closeModal 焦点归还');
  // 明文弹窗按钮为「关闭」
  assert.ok(js.includes("'关闭'"));
  assert.doesNotMatch(js, /我已保存/, '旧「我已保存」按钮文案已更新');
  // AC-06 资源同步入口（KSYNC-05 詳细断言在 model-sync.test.mjs）
  assert.ok(js.includes('同步到 Subdeck 资源'));
  assert.match(css, /\.model-list/, '辅助块清单滚动样式');
});

test('KUI-06 主题/断点/可达性既有断言保留 + 版本 0.2.1（并入下方 manifest 用例）', () => {
  const css = read('ui/styles.css');
  assert.match(css, /\[data-theme='light'\]/);
  assert.match(css, /@media \(max-width: 720px\)/);
  assert.match(css, /@media \(max-width: 480px\)/);
  const fixedRules = [...css.matchAll(/([^{}]+)\{[^}]*position:\s*fixed;/g)].map((m) => m[1].trim());
  for (const selector of fixedRules) {
    assert.match(selector, /\.(modal-backdrop|toast-root|textarea)/, `不允许对页面壳层使用 fixed：${selector}`);
  }
});

test('插件 manifest（v0.2.1、publicHttp）与网关规格符合 host.v1 约定', () => {
  const manifest = JSON.parse(read('plugin.json'));
  assert.equal(manifest.apiVersion, 'host.v1');
  assert.equal(manifest.id, 'workbuddy-adapter');
  assert.equal(manifest.type, 'ai-adapter');
  assert.equal(manifest.version, '0.3.10');
  assert.equal(manifest.compatibility.subdeck, '>=4.25.0');
  assert.match(manifest.id, /^[a-z][a-z0-9-]{0,38}[a-z0-9]$/);
  assert.equal(manifest.entry, 'src/index.js');
  assert.ok(fs.existsSync(path.join(pluginRoot, manifest.entry)));
  assert.ok(fs.existsSync(path.join(pluginRoot, manifest.ui.entry)));
  assert.equal(manifest.menu.path, '/plugins/workbuddy-adapter');
  assert.equal(manifest.permissions.publicHttp, true);
  assert.equal(manifest.permissions.allowPrivateNetwork, false);
  assert.equal(manifest.permissions.network.includes('copilot.tencent.com'), true);
  assert.equal(manifest.permissions.hostApi.includes('storage.kv'), false);
  assert.deepEqual(manifest.permissions.hostApi, ['config.read', 'http.request', 'log.write']);
  assert.equal(manifest.dataVersion, 1);
  const credentialField = manifest.configSchema.find((field) => field.key === 'credentialKey');
  assert.equal(credentialField.type, 'password');
  assert.equal(credentialField.required, true);
  assert.equal(manifest.configReload, 'live');
  const override = manifest.configSchema.find((field) => field.key === 'publicBaseUrlOverride');
  assert.ok(override.help.includes('反向代理'));
  assert.equal(override.help.includes('当前仅展示'), false);
  assert.equal(manifest.description.includes('待宿主平台接入'), false);

  assert.equal(GATEWAY_SPEC.available, true);
  assert.equal(GATEWAY_SPEC.reason, '');
  assert.equal(GATEWAY_SPEC.routePath, '/plugin-http/workbuddy-adapter');
  assert.equal(GATEWAY_SPEC.publicBasePath, '/plugin-http/workbuddy-adapter/v1');
  assert.deepEqual(GATEWAY_SPEC.openaiPaths, ['/v1/chat/completions', '/v1/models']);

  const pkg = JSON.parse(read('package.json'));
  assert.equal(pkg.type, 'module');
  assert.equal(pkg.version, '0.3.10');
  assert.ok(pkg.scripts.test);
  assert.ok(fs.existsSync(path.join(pluginRoot, 'package-lock.json')));
  assert.equal(Object.keys(pkg.dependencies || {}).length, 0, '零运行时依赖');
});

test('入口模块导出 host.v1 生命周期函数与 handleHttp', async () => {
  const mod = await import('../src/index.js');
  assert.equal(typeof mod.activate, 'function');
  assert.equal(typeof mod.deactivate, 'function');
  assert.equal(typeof mod.configChanged, 'function');
  assert.equal(typeof mod.migrate, 'function');
  assert.equal(typeof mod.handleApi, 'function');
  assert.equal(typeof mod.handleHttp, 'function');
  const notReady = await mod.handleApi({ method: 'GET', path: '/meta', query: {}, body: '' });
  assert.equal(notReady.status, 503);
});

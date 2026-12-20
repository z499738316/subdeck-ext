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
  assert.match(js, /plugin-http\/workbuddy/);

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

test('插件 manifest 与半成品边界符合 host.v1 约定', () => {
  const manifest = JSON.parse(read('plugin.json'));
  assert.equal(manifest.apiVersion, 'host.v1');
  assert.equal(manifest.id, 'workbuddy-adapter');
  assert.equal(manifest.type, 'ai-adapter');
  assert.match(manifest.id, /^[a-z][a-z0-9-]{0,38}[a-z0-9]$/);
  assert.equal(manifest.entry, 'src/index.js');
  assert.ok(fs.existsSync(path.join(pluginRoot, manifest.entry)));
  assert.ok(fs.existsSync(path.join(pluginRoot, manifest.ui.entry)));
  assert.equal(manifest.menu.path, '/plugins/workbuddy-adapter');
  assert.equal(manifest.permissions.allowPrivateNetwork, false);
  assert.equal(manifest.permissions.network.includes('copilot.tencent.com'), true);
  assert.equal(manifest.permissions.hostApi.includes('storage.kv'), false);
  const allowedTokens = [
    'config.read',
    'storage.kv',
    'http.request',
    'subscriptions.read',
    'subscriptions.write',
    'aggregates.read',
    'aggregates.write',
    'resources.read',
    'notifications.emit',
    'log.write',
  ];
  for (const token of manifest.permissions.hostApi) assert.ok(allowedTokens.includes(token), token);
  const credentialField = manifest.configSchema.find((field) => field.key === 'credentialKey');
  assert.equal(credentialField.type, 'password');
  assert.equal(credentialField.required, true);
  assert.equal(manifest.configReload, 'live');

  assert.equal(GATEWAY_SPEC.available, false);
  assert.equal(GATEWAY_SPEC.reason, 'host_public_http_missing');
  assert.deepEqual(GATEWAY_SPEC.openaiPaths, ['/v1/chat/completions', '/v1/models']);
  assert.ok(GATEWAY_SPEC.requiredHostCapabilities.length >= 3);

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

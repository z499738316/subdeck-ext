/* manifest 与包结构（AC-06：T-28 标识、T-29 权限恰等、T-30 configSchema、T-31 零依赖与锁文件）。
 * 权限与配置项用精确相等断言，不用包含断言（安全红线 T-13）。
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import * as entry from '../src/index.js';

const pluginRoot = path.resolve(import.meta.dirname, '..');
const manifest = JSON.parse(fs.readFileSync(path.join(pluginRoot, 'plugin.json'), 'utf8'));
const pkg = JSON.parse(fs.readFileSync(path.join(pluginRoot, 'package.json'), 'utf8'));
const lock = JSON.parse(fs.readFileSync(path.join(pluginRoot, 'package-lock.json'), 'utf8'));
const HOST_API_TOKENS = [
  'config.read', 'storage.kv', 'http.request', 'subscriptions.read', 'subscriptions.write',
  'subscriptions.content.write', 'aggregates.read', 'aggregates.write', 'resources.read',
  'notifications.emit', 'log.write',
];

test('T-28/T-89 标识与 3.1 一致（id 与目录同名、name / menu.label、type、version、icon、path、dataVersion、configReload）', () => {
  assert.equal(manifest.apiVersion, 'host.v1');
  assert.equal(manifest.id, 'glm-quota');
  assert.equal(path.basename(pluginRoot), manifest.id);
  assert.equal(manifest.name, 'GLM Coding Plan 用量');
  assert.equal(manifest.version, '0.3.5');
  assert.equal(manifest.type, 'utility');
  assert.equal(manifest.entry, 'src/index.js');
  assert.deepEqual(manifest.ui, { entry: 'ui/index.html' });
  assert.deepEqual(manifest.menu, { label: 'GLM Coding Plan 用量', icon: 'activity', path: '/plugins/glm-quota' });
  assert.ok(manifest.menu.label.length <= 20);
  assert.equal(manifest.dataVersion, 1);
  assert.equal(manifest.configReload, 'live');
  assert.ok(fs.existsSync(path.join(pluginRoot, manifest.entry)));
  assert.ok(fs.existsSync(path.join(pluginRoot, manifest.ui.entry)));
  assert.ok(manifest.description.length <= 200);
  // 0.2.0 描述变更（裁决 4 的唯一 manifest 豁免项）：含「使用重置卡」、不再自称「只读」
  assert.ok(manifest.description.includes('使用重置卡'), manifest.description);
  assert.equal(manifest.description.includes('只读'), false, 'description 不再自称只读');
  assert.equal(pkg.version, '0.3.5');
  assert.equal(pkg.description.includes('使用重置卡'), true);
  assert.equal(pkg.description.includes('纯只读'), false);
});

test('T-28 compatibility：下限高于 4.26.1（02 审查意见 #1：宿主 4.26.1 及更早不反射 ACAO: null，页面无响应）', () => {
  const match = /^>=\s*(\d+)\.(\d+)\.(\d+)$/.exec(manifest.compatibility.subdeck);
  assert.ok(match, `compatibility 形态：${manifest.compatibility.subdeck}`);
  const [major, minor, patch] = match.slice(1).map(Number);
  assert.ok(major === 4 && (minor > 26 || (minor === 26 && patch >= 2)), '下限必须 ≥ 4.26.2');
  assert.deepEqual(Object.keys(manifest.compatibility), ['subdeck']);
});

test('T-29 权限恰为冻结值（精确相等）：network 两域名、allowPrivateNetwork=false、不声明 publicHttp、hostApi 恰三项', () => {
  assert.deepEqual(Object.keys(manifest.permissions).sort(), ['allowPrivateNetwork', 'hostApi', 'network']);
  assert.deepEqual(manifest.permissions.network, ['open.bigmodel.cn', 'api.z.ai']); // 无通配、无端口、无路径
  for (const hostName of manifest.permissions.network) assert.doesNotMatch(hostName, /[*:/?#]/);
  assert.equal(manifest.permissions.allowPrivateNetwork, false);
  assert.equal(Object.hasOwn(manifest.permissions, 'publicHttp'), false);
  assert.deepEqual([...manifest.permissions.hostApi].sort(), ['config.read', 'http.request', 'log.write']);
  for (const token of manifest.permissions.hostApi) assert.ok(HOST_API_TOKENS.includes(token), `不在 host.v1 11 token 白名单：${token}`);
  const joined = JSON.stringify(manifest.permissions);
  for (const forbidden of ['storage.kv', 'notifications', 'subscriptions.', 'aggregates.', 'resources.read', '"*"', '*.']) {
    assert.equal(joined.includes(forbidden), false, `出现未申请的权限形态：${forbidden}`);
  }
  assert.equal(manifest.permissions.hostApi.length, new Set(manifest.permissions.hostApi).size); // 不重复
});

test('T-30 configSchema 恰 3 项（apiKey password 必填无默认、region、autoRefresh），不含自定义上游地址 / 超时 / 代理类字段', () => {
  const schema = manifest.configSchema;
  assert.equal(schema.length, 3);
  assert.deepEqual(schema.map((field) => field.key), ['apiKey', 'region', 'autoRefresh']);
  const [apiKey, region, autoRefresh] = schema;
  assert.equal(apiKey.type, 'password');
  assert.equal(apiKey.required, true);
  assert.equal(Object.hasOwn(apiKey, 'default'), false); // 密钥字段无默认、不回显
  assert.ok(apiKey.help.length <= 20); // 02 §10：hint ≤20 字、只写约束
  assert.equal(region.type, 'select');
  assert.equal(region.default, 'cn');
  assert.deepEqual(region.options, [{ value: 'cn', label: '智谱国内' }, { value: 'intl', label: 'Z.ai 国际站' }]);
  assert.equal(autoRefresh.type, 'select');
  assert.equal(autoRefresh.default, '900');
  assert.deepEqual(autoRefresh.options.map((option) => option.value), ['off', '60', '300', '900']);
  for (const field of schema) {
    for (const key of Object.keys(field)) {
      assert.ok(['key', 'label', 'type', 'required', 'default', 'placeholder', 'help', 'pattern', 'min', 'max', 'options'].includes(key), `非法字段属性 ${key}`);
    }
    assert.ok(field.label.length >= 1 && field.label.length <= 60);
    assert.notEqual(field.type, 'url');
    assert.notEqual(field.type, 'string'); // 无自由 string 类型（T-10）
    assert.ok(!/url|host|endpoint|proxy|timeout|base/i.test(field.key));
  }
});

test('T-13 manifest 无未知顶层字段', () => {
  const allowed = ['apiVersion', 'id', 'name', 'version', 'type', 'entry', 'description', 'compatibility', 'permissions', 'ui', 'menu', 'dataVersion', 'configSchema', 'configReload'];
  for (const key of Object.keys(manifest)) assert.ok(allowed.includes(key), `未知顶层字段：${key}`);
});

test('T-31 零运行时依赖：package.json 无依赖 / 生命周期脚本 / workspaces / overrides；锁文件仅根包且 name / version 一致；无 node_modules / .env / .npmrc', () => {
  assert.equal(pkg.name, 'subdeck-plugin-glm-quota');
  assert.equal(pkg.version, manifest.version);
  assert.equal(pkg.type, 'module');
  for (const key of ['dependencies', 'devDependencies', 'optionalDependencies', 'peerDependencies', 'workspaces', 'overrides', 'preinstall', 'install', 'postinstall', 'prepare', 'prepublish']) {
    assert.equal(Object.hasOwn(pkg, key), false, `package.json 不应包含 ${key}`);
  }
  assert.deepEqual(Object.keys(pkg.scripts), ['test']);
  assert.equal(pkg.scripts.test, 'node --test test/*.test.mjs');
  assert.equal(pkg.private, true);
  // 锁文件
  assert.equal(lock.name, pkg.name);
  assert.equal(lock.version, pkg.version);
  assert.equal(lock.lockfileVersion, 3);
  assert.deepEqual(Object.keys(lock.packages), ['']);
  assert.equal(lock.packages[''].name, pkg.name);
  assert.equal(lock.packages[''].version, pkg.version);
  for (const key of ['dependencies', 'devDependencies', 'optionalDependencies', 'peerDependencies']) {
    assert.equal(Object.hasOwn(lock.packages[''], key), false);
  }
  // 目录卫生
  const entries = fs.readdirSync(pluginRoot);
  for (const forbidden of ['node_modules', '.env', '.npmrc', '.git', 'tmp', 'logs']) {
    assert.equal(entries.includes(forbidden), false, `插件目录不应包含 ${forbidden}`);
  }
  assert.deepEqual(entries.sort(), ['README.md', 'package-lock.json', 'package.json', 'plugin.json', 'src', 'test', 'ui']);
});

test('T-13 入口导出：activate 必有；无 handleHttp（未声明 publicHttp）、无 migrate（dataVersion=1、无迁移面）', () => {
  assert.equal(typeof entry.activate, 'function');
  assert.equal(typeof entry.deactivate, 'function');
  assert.equal(typeof entry.configChanged, 'function');
  assert.equal(typeof entry.handleApi, 'function');
  assert.equal(typeof entry.handleHttp, 'undefined');
  assert.equal(typeof entry.migrate, 'undefined');
  assert.deepEqual(Object.keys(entry).sort(), ['activate', 'configChanged', 'deactivate', 'handleApi']);
});

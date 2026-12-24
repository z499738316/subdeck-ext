/* AC-10 manifest 与校验器规则（GVAL）：夹具目录 + spawnSync 调 scripts/validate-plugin.mjs。 */
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

const repoRoot = path.resolve(import.meta.dirname, '../../..');
const validator = path.join(repoRoot, 'scripts/validate-plugin.mjs');

function makeFixture(t, { manifestPatch = {}, entrySource = 'export async function activate() {}\n', id = 'fx-plugin' } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wb-val-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const pluginDir = path.join(dir, 'fx-plugin');
  fs.mkdirSync(path.join(pluginDir, 'src'), { recursive: true });
  const manifest = {
    apiVersion: 'host.v1',
    id,
    name: '夹具',
    version: '0.1.0',
    type: 'utility',
    entry: 'src/index.js',
    compatibility: { subdeck: '>=4.25.0' },
    permissions: { publicHttp: true },
    ...manifestPatch,
  };
  fs.writeFileSync(path.join(pluginDir, 'plugin.json'), JSON.stringify(manifest));
  fs.writeFileSync(path.join(pluginDir, 'package.json'), JSON.stringify({ name: 'fx', version: '0.1.0', type: 'module', scripts: { test: 'node --test' } }));
  fs.writeFileSync(path.join(pluginDir, 'src', 'index.js'), entrySource);
  return pluginDir;
}

function runValidator(pluginDir) {
  const result = spawnSync(process.execPath, [validator, pluginDir], { encoding: 'utf8' });
  return { status: result.status, out: `${result.stdout}\n${result.stderr}` };
}

const HANDLE_HTTP_SRC = 'export async function activate() {}\nexport async function handleHttp(req, res) {}\n';

test('GVAL-02 publicHttp 只接受布尔：非布尔失败；缺省/false 通过（无 publicHttp 规则）', (t) => {
  for (const bad of ['true', 1, null]) {
    const dir = makeFixture(t, {
      manifestPatch: { permissions: { publicHttp: bad }, compatibility: { subdeck: '>=4.25.0' } },
      entrySource: HANDLE_HTTP_SRC,
    });
    const res = runValidator(dir);
    assert.notEqual(res.status, 0, `publicHttp=${JSON.stringify(bad)} 应失败`);
    assert.match(res.out, /publicHttp: 必须是布尔值/);
  }
  const okFalse = makeFixture(t, { manifestPatch: { permissions: { publicHttp: false } } });
  assert.equal(runValidator(okFalse).status, 0);
  const noPublic = makeFixture(t, { manifestPatch: { permissions: { hostApi: ['config.read'] } } });
  assert.equal(runValidator(noPublic).status, 0, '未声明 publicHttp 行为不变（无需 handleHttp）');
});

test('GVAL-03 publicHttp:true 兼容下限：<4.25.0 失败；>=4.25.0 通过', (t) => {
  for (const low of ['>=4.24.0', '>=4.20.0', '>4.24.9']) {
    const dir = makeFixture(t, { manifestPatch: { compatibility: { subdeck: low } }, entrySource: HANDLE_HTTP_SRC });
    const res = runValidator(dir);
    assert.notEqual(res.status, 0, `${low} 应失败`);
    assert.match(res.out, /publicHttp 时兼容下限不得低于 4\.25\.0/);
  }
  for (const good of ['>=4.25.0', '>=4.26.0', '>=4.25.0 <5.0.0']) {
    const dir = makeFixture(t, { manifestPatch: { compatibility: { subdeck: good } }, entrySource: HANDLE_HTTP_SRC });
    const res = runValidator(dir);
    assert.equal(res.status, 0, `${good} 应通过：${res.out}`);
  }
});

test('GVAL-04 publicHttp:true 入口须静态导出 handleHttp：无导出失败；三种导出形态通过', (t) => {
  const missing = makeFixture(t, { entrySource: 'export async function activate() {}\n' });
  const res = runValidator(missing);
  assert.notEqual(res.status, 0);
  assert.match(res.out, /声明 publicHttp 时入口须导出 handleHttp/);
  for (const src of [
    HANDLE_HTTP_SRC,
    'export function handleHttp() {}\n',
    'async function handleHttp() {}\nexport { handleHttp };\n',
    'function h() {}\nexport { h as handleHttp };\n',
    'export const handleHttp = async () => {};\n',
  ]) {
    const dir = makeFixture(t, { entrySource: src });
    assert.equal(runValidator(dir).status, 0, `应通过：${src}`);
  }
});

test('GVAL-01/05/06 本插件 manifest 0.2.1 断言；模板不声明 publicHttp；全仓 validate 通过', () => {
  const pluginRoot = path.resolve(import.meta.dirname, '..');
  const manifest = JSON.parse(fs.readFileSync(path.join(pluginRoot, 'plugin.json'), 'utf8'));
  const pkg = JSON.parse(fs.readFileSync(path.join(pluginRoot, 'package.json'), 'utf8'));
  assert.equal(manifest.version, '0.3.10');
  assert.equal(pkg.version, '0.3.10');
  assert.equal(manifest.compatibility.subdeck, '>=4.25.0');
  assert.equal(manifest.permissions.publicHttp, true);
  assert.deepEqual(manifest.permissions.hostApi, ['config.read', 'http.request', 'log.write']);
  assert.equal(manifest.permissions.allowPrivateNetwork, false);
  assert.equal(manifest.dataVersion, 1);
  assert.equal(manifest.description.includes('待宿主平台接入'), false);
  const override = manifest.configSchema.find((field) => field.key === 'publicBaseUrlOverride');
  assert.ok(override.help.includes('反向代理'));
  assert.equal(override.help.includes('当前仅展示'), false);
  // 入口源码导出 handleHttp（静态）
  const entry = fs.readFileSync(path.join(pluginRoot, 'src/index.js'), 'utf8');
  assert.match(entry, /export async function handleHttp/);
  // 模板不声明 publicHttp
  const template = JSON.parse(fs.readFileSync(path.join(repoRoot, 'templates/plugin-template/plugin.json'), 'utf8'));
  assert.equal(template.permissions?.publicHttp === true, false);
  // 全仓 validate 通过
  const all = spawnSync(process.execPath, [validator], { encoding: 'utf8', cwd: repoRoot });
  assert.equal(all.status, 0, all.stdout + all.stderr);
  assert.match(all.stdout, /校验通过/);
  // xui-connector 不声明 publicHttp（不受影响）
  const xui = JSON.parse(fs.readFileSync(path.join(repoRoot, 'plugins/xui-connector/plugin.json'), 'utf8'));
  assert.notEqual(xui.permissions.publicHttp, true);
});

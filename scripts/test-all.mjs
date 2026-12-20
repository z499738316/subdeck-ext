#!/usr/bin/env node
/*
 * 运行所有插件（plugins/<id>/test/*.test.mjs）的 Node 内置测试。
 * 逐个插件在各自目录执行 `node --test test/*.test.mjs`，保证相对路径与 npm test 一致。
 */
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const pluginsDir = path.join(ROOT, 'plugins');
const plugins = fs.existsSync(pluginsDir)
  ? fs
      .readdirSync(pluginsDir, { withFileTypes: true })
      .filter((entry) => entry.isDirectory() && !entry.name.startsWith('.'))
      .map((entry) => path.join(pluginsDir, entry.name))
      .filter((dir) => fs.existsSync(path.join(dir, 'test')))
  : [];

if (plugins.length === 0) {
  console.log('没有发现带 test/ 的插件。');
  process.exit(0);
}

let failed = false;
for (const dir of plugins) {
  const testDir = path.join(dir, 'test');
  const files = fs
    .readdirSync(testDir)
    .filter((name) => name.endsWith('.test.mjs'))
    .sort()
    .map((name) => path.join('test', name));
  if (files.length === 0) continue;
  console.log(`\n▶ ${path.relative(ROOT, dir)}（${files.length} 个测试文件）`);
  const result = spawnSync(process.execPath, ['--test', ...files], {
    cwd: dir,
    stdio: 'inherit',
  });
  if (result.status !== 0) failed = true;
}

process.exit(failed ? 1 : 0);

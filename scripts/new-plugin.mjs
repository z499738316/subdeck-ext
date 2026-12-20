#!/usr/bin/env node
/*
 * 从 templates/plugin-template/ 生成一个新插件目录到 plugins/<id>/。
 * 用法：
 *   npm run new-plugin -- --id my-plugin --name "我的插件" --type connector [--desc "描述"] [--icon server]
 */
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const TEMPLATE = path.join(ROOT, 'templates/plugin-template');
const ID_PATTERN = /^[a-z][a-z0-9-]{0,38}[a-z0-9]$/;
const TYPES = ['connector', 'ai-adapter', 'utility'];
const ICONS = [
  'puzzle',
  'server',
  'terminal',
  'database',
  'cloud',
  'shield',
  'link',
  'bell',
  'globe',
  'activity',
  'plug',
  'settings',
];

function parseArgs(argv) {
  const out = {};
  for (let i = 0; i < argv.length; i += 1) {
    const item = argv[i];
    if (!item.startsWith('--')) continue;
    const key = item.slice(2);
    const next = argv[i + 1];
    if (next === undefined || next.startsWith('--')) {
      out[key] = true;
    } else {
      out[key] = next;
      i += 1;
    }
  }
  return out;
}

function fail(message) {
  console.error(`错误：${message}`);
  process.exit(1);
}

const args = parseArgs(process.argv.slice(2));
const id = args.id;
const name = args.name;
const type = args.type || 'utility';
const desc = typeof args.desc === 'string' ? args.desc : `${name} 插件`;
const icon = args.icon || 'puzzle';

if (typeof id !== 'string' || !ID_PATTERN.test(id)) {
  fail('--id 必填，且需符合 ^[a-z][a-z0-9-]{0,38}[a-z0-9]$');
}
if (typeof name !== 'string' || name.length < 1 || name.length > 20) {
  fail('--name 必填，1–20 字符（用于菜单标签，也用作默认显示名）');
}
if (!TYPES.includes(type)) fail(`--type 仅支持 ${TYPES.join('/')}`);
if (!ICONS.includes(icon)) fail(`--icon 仅支持 ${ICONS.join('/')}`);
if (desc.length > 200) fail('--desc 最长 200 字符');

const target = path.join(ROOT, 'plugins', id);
if (fs.existsSync(target)) fail(`目标目录已存在：plugins/${id}`);
if (!fs.existsSync(TEMPLATE)) fail('缺少 templates/plugin-template');

function copyTree(from, to) {
  fs.mkdirSync(to, { recursive: true });
  for (const entry of fs.readdirSync(from, { withFileTypes: true })) {
    const src = path.join(from, entry.name);
    const dst = path.join(to, entry.name);
    if (entry.isDirectory()) {
      copyTree(src, dst);
    } else if (entry.isFile()) {
      const text = fs.readFileSync(src, 'utf8');
      const replaced = text
        .replaceAll('<plugin-id>', id)
        .replaceAll('<插件名称>', name)
        .replaceAll('<描述>', desc);
      fs.writeFileSync(dst, replaced, 'utf8');
    }
  }
}

copyTree(TEMPLATE, target);

const manifestPath = path.join(target, 'plugin.json');
const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
manifest.type = type;
manifest.menu.icon = icon;
manifest.version = '0.1.0';
fs.writeFileSync(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`, 'utf8');

try {
  execFileSync('npm', ['install', '--package-lock-only', '--ignore-scripts', '--no-audit', '--no-fund'], {
    cwd: target,
    stdio: 'ignore',
  });
} catch {
  console.warn('警告：未生成 package-lock.json（可稍后在插件目录手动执行 npm install --package-lock-only --ignore-scripts）');
}

console.log(`已创建插件：plugins/${id}`);
console.log('下一步：');
console.log(`  1. 编辑 plugins/${id}/src/index.js 与 ui/ 实现功能`);
console.log(`  2. 更新 plugins/${id}/test/ 测试`);
console.log(`  3. 在仓库根执行 npm run validate && npm test`);

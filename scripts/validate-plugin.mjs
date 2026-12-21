#!/usr/bin/env node
/*
 * 校验 plugins/<id>/ 下的插件包是否符合 Subdeck L2 插件契约（host.v1）。
 * 只使用 Node 标准库；用法：
 *   node scripts/validate-plugin.mjs [pluginDir ...]
 * 不传目录时校验 plugins/ 下全部插件与 templates/plugin-template。
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

const HOST_API_VERSION = 'host.v1';
const ID_PATTERN = /^[a-z][a-z0-9-]{0,38}[a-z0-9]$/;
const VERSION_PATTERN = /^\d+\.\d+\.\d+$/;
const CONFIG_KEY_PATTERN = /^[a-zA-Z][a-zA-Z0-9_]{0,63}$/;
const CONFIG_TYPES = ['string', 'password', 'url', 'number', 'boolean', 'select', 'list'];
const TYPES = ['connector', 'ai-adapter', 'utility'];
/* 与宿主 4.26.0 HOST_API_TOKENS 一致（共 11 个）。 */
const HOST_API_TOKENS = [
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
];
const MENU_ICONS = [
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
const ALLOWED_TOP = new Set([
  'apiVersion',
  'id',
  'name',
  'version',
  'type',
  'entry',
  'description',
  'compatibility',
  'permissions',
  'ui',
  'menu',
  'dataVersion',
  'configSchema',
  'configReload',
]);
const ALLOWED_PERMISSIONS = new Set(['network', 'allowPrivateNetwork', 'publicHttp', 'hostApi']);
/* 声明 publicHttp:true 时的最低宿主兼容版本（宿主公共插件路由自 4.25.0 提供）。 */
const PUBLIC_HTTP_MIN_SUBDECK = [4, 25, 0];
const ALLOWED_CONFIG_KEYS = new Set([
  'key',
  'label',
  'type',
  'required',
  'default',
  'placeholder',
  'help',
  'pattern',
  'min',
  'max',
  'options',
]);
const CONTROL = /[\u0000-\u001f\u007f]/;

function isObject(value) {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function textOk(value, min, max) {
  return typeof value === 'string' && value.length >= min && value.length <= max && !CONTROL.test(value);
}

function parseCompatTokens(expr) {
  if (typeof expr !== 'string' || !expr.trim() || expr.length > 100) return false;
  const tokens = expr.trim().split(/\s+/);
  for (const token of tokens) {
    if (!/^(?:>=|<=|>|<|=)?\d+\.\d+\.\d+$/.test(token)) return false;
  }
  return tokens.length > 0;
}

function parseVersionTuple(text) {
  const match = /^(\d+)\.(\d+)\.(\d+)$/.exec(String(text || '').trim());
  if (!match) return null;
  return [Number(match[1]), Number(match[2]), Number(match[3])];
}

function compareVersion(a, b) {
  for (let i = 0; i < 3; i += 1) {
    if (a[i] !== b[i]) return a[i] < b[i] ? -1 : 1;
  }
  return 0;
}

/** 解析 compatibility 表达式的最低允许版本（仅用于 publicHttp 下限检查）。 */
function compatLowerBound(expr) {
  if (typeof expr !== 'string' || !expr.trim()) return null;
  let lowest = null;
  for (const token of expr.trim().split(/\s+/)) {
    // 上界（< / <=）不抬高下限，忽略
    if (token.startsWith('<')) continue;
    const match = /^(>=|>|=)?(\d+\.\d+\.\d+)$/.exec(token);
    if (!match) return null; // 非法 token → 无法证明下限，按不满足处理
    const version = parseVersionTuple(match[2]);
    if (!version) return null;
    if (!lowest || compareVersion(version, lowest) < 0) lowest = version;
  }
  return lowest;
}

function networkRuleOk(rule) {
  if (typeof rule !== 'string' || !rule || rule.length > 200) return false;
  if (CONTROL.test(rule)) return false;
  if (/[/?#@\s\\]/.test(rule)) return false;
  return /^(?:\*|(?:\*\.)?[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)*|\[[0-9a-f:.]+\])(?::\d{1,5})?$/i.test(
    rule,
  );
}

function fieldError(errors, pathName, message) {
  errors.push(`${pathName}: ${message}`);
}

function validateConfigField(raw, index, errors, seen) {
  const prefix = `configSchema[${index}]`;
  if (!isObject(raw)) return fieldError(errors, prefix, '配置项必须是对象');
  for (const key of Object.keys(raw)) {
    if (!ALLOWED_CONFIG_KEYS.has(key)) fieldError(errors, `${prefix}.${key}`, '不支持的字段');
  }
  if (typeof raw.key !== 'string' || !CONFIG_KEY_PATTERN.test(raw.key)) {
    fieldError(errors, `${prefix}.key`, 'key 格式无效');
  } else if (seen.has(raw.key)) {
    fieldError(errors, `${prefix}.key`, 'key 重复');
  } else {
    seen.add(raw.key);
  }
  if (!textOk(raw.label, 1, 60)) fieldError(errors, `${prefix}.label`, 'label 需为 1–60 字符');
  if (!CONFIG_TYPES.includes(raw.type)) fieldError(errors, `${prefix}.type`, '不支持的配置类型');
  if (raw.required !== undefined && typeof raw.required !== 'boolean') {
    fieldError(errors, `${prefix}.required`, 'required 必须是布尔值');
  }
  for (const key of ['placeholder', 'help', 'pattern']) {
    if (raw[key] !== undefined && typeof raw[key] !== 'string') {
      fieldError(errors, `${prefix}.${key}`, '必须是字符串');
    }
  }
  if (typeof raw.help === 'string' && raw.help.length > 200) {
    fieldError(errors, `${prefix}.help`, 'help 最长 200 字符');
  }
  for (const key of ['min', 'max']) {
    if (raw[key] !== undefined && (typeof raw[key] !== 'number' || !Number.isFinite(raw[key]))) {
      fieldError(errors, `${prefix}.${key}`, '必须是有限数值');
    }
  }
  if (raw.type === 'select') {
    if (!Array.isArray(raw.options) || raw.options.length < 1 || raw.options.length > 100) {
      fieldError(errors, `${prefix}.options`, 'select 必须提供 1–100 个选项');
    } else {
      for (const [optIndex, opt] of raw.options.entries()) {
        if (
          !isObject(opt) ||
          Object.keys(opt).some((key) => key !== 'value' && key !== 'label') ||
          typeof opt.value !== 'string' ||
          opt.value.length > 200 ||
          !textOk(opt.label, 1, 60)
        ) {
          fieldError(errors, `${prefix}.options[${optIndex}]`, '选项格式无效');
        }
      }
    }
  }
}

function validateManifest(manifest, errors) {
  if (!isObject(manifest)) {
    fieldError(errors, 'plugin.json', '必须是 JSON 对象');
    return;
  }
  const bytes = Buffer.byteLength(JSON.stringify(manifest), 'utf8');
  if (bytes > 64 * 1024) fieldError(errors, 'plugin.json', '超过 64 KiB');
  for (const key of Object.keys(manifest)) {
    if (!ALLOWED_TOP.has(key)) fieldError(errors, `plugin.json.${key}`, '不支持的字段');
  }
  if (manifest.apiVersion !== HOST_API_VERSION) {
    fieldError(errors, 'plugin.json.apiVersion', '必须为 host.v1');
  }
  if (typeof manifest.id !== 'string' || !ID_PATTERN.test(manifest.id)) {
    fieldError(errors, 'plugin.json.id', '需符合 ^[a-z][a-z0-9-]{0,38}[a-z0-9]$');
  }
  if (!textOk(manifest.name, 1, 60)) fieldError(errors, 'plugin.json.name', '需为 1–60 字符');
  if (
    typeof manifest.version !== 'string' ||
    !VERSION_PATTERN.test(manifest.version) ||
    manifest.version.length > 20
  ) {
    fieldError(errors, 'plugin.json.version', '需为 x.y.z');
  }
  if (!TYPES.includes(manifest.type)) {
    fieldError(errors, 'plugin.json.type', '需为 connector/ai-adapter/utility');
  }
  if (
    typeof manifest.entry !== 'string' ||
    !manifest.entry ||
    manifest.entry.length > 200 ||
    manifest.entry.startsWith('/') ||
    manifest.entry.includes('..') ||
    manifest.entry.includes('\\') ||
    CONTROL.test(manifest.entry) ||
    !/\.(?:js|mjs)$/.test(manifest.entry)
  ) {
    fieldError(errors, 'plugin.json.entry', '必须是插件根内 .js/.mjs 相对路径');
  }
  if (manifest.description !== undefined && manifest.description !== '') {
    if (!textOk(manifest.description, 0, 200)) {
      fieldError(errors, 'plugin.json.description', '最长 200 字符纯文本');
    }
  }
  if (
    !isObject(manifest.compatibility) ||
    Object.keys(manifest.compatibility).some((key) => key !== 'subdeck') ||
    !parseCompatTokens(manifest.compatibility.subdeck)
  ) {
    fieldError(errors, 'plugin.json.compatibility', '需为 { subdeck: ">=x.y.z" } 形式');
  }
  if (manifest.dataVersion !== undefined) {
    if (
      typeof manifest.dataVersion !== 'number' ||
      !Number.isInteger(manifest.dataVersion) ||
      manifest.dataVersion < 1
    ) {
      fieldError(errors, 'plugin.json.dataVersion', '必须是 ≥1 的整数');
    }
  }
  if (manifest.configReload !== undefined && !['restart', 'live'].includes(manifest.configReload)) {
    fieldError(errors, 'plugin.json.configReload', '需为 restart 或 live');
  }
  if (manifest.permissions !== undefined) {
    const perms = manifest.permissions;
    if (!isObject(perms)) {
      fieldError(errors, 'plugin.json.permissions', '必须是对象');
    } else {
      for (const key of Object.keys(perms)) {
        if (!ALLOWED_PERMISSIONS.has(key)) fieldError(errors, `plugin.json.permissions.${key}`, '不支持的字段');
      }
      if (perms.network !== undefined) {
        if (!Array.isArray(perms.network) || perms.network.length > 50) {
          fieldError(errors, 'plugin.json.permissions.network', '必须是字符串数组（≤50）');
        } else {
          for (const [index, rule] of perms.network.entries()) {
            if (!networkRuleOk(rule)) {
              fieldError(errors, `plugin.json.permissions.network[${index}]`, '网络规则格式无效');
            }
          }
        }
      }
      if (perms.allowPrivateNetwork !== undefined && typeof perms.allowPrivateNetwork !== 'boolean') {
        fieldError(errors, 'plugin.json.permissions.allowPrivateNetwork', '必须是布尔值');
      }
      if (perms.allowPrivateNetwork === true && (!Array.isArray(perms.network) || perms.network.length === 0)) {
        fieldError(errors, 'plugin.json.permissions.network', '允许内网时必须声明 network');
      }
      if (perms.publicHttp !== undefined && typeof perms.publicHttp !== 'boolean') {
        fieldError(errors, 'plugin.json.permissions.publicHttp', '必须是布尔值');
      }
      if (perms.publicHttp === true) {
        // 声明公共路由时：兼容下限不得低于 4.25.0（按语义版本解析下界）
        const lower = compatLowerBound(manifest.compatibility?.subdeck);
        if (!lower || compareVersion(lower, PUBLIC_HTTP_MIN_SUBDECK) < 0) {
          fieldError(
            errors,
            'plugin.json.compatibility.subdeck',
            '声明 publicHttp 时兼容下限不得低于 4.25.0',
          );
        }
      }
      if (perms.hostApi !== undefined) {
        if (!Array.isArray(perms.hostApi)) {
          fieldError(errors, 'plugin.json.permissions.hostApi', '必须是数组');
        } else {
          const seen = new Set();
          for (const [index, token] of perms.hostApi.entries()) {
            if (!HOST_API_TOKENS.includes(token)) {
              fieldError(errors, `plugin.json.permissions.hostApi[${index}]`, `未知权限 ${token}`);
            } else if (seen.has(token)) {
              fieldError(errors, `plugin.json.permissions.hostApi[${index}]`, '权限重复');
            }
            seen.add(token);
          }
        }
      }
    }
  }
  if (manifest.configSchema !== undefined) {
    if (!Array.isArray(manifest.configSchema) || manifest.configSchema.length > 50) {
      fieldError(errors, 'plugin.json.configSchema', '必须是最多 50 项的数组');
    } else {
      const seen = new Set();
      manifest.configSchema.forEach((field, index) => validateConfigField(field, index, errors, seen));
    }
  }
  if (manifest.ui !== undefined) {
    const ui = manifest.ui;
    if (!isObject(ui) || Object.keys(ui).some((key) => key !== 'entry')) {
      fieldError(errors, 'plugin.json.ui', 'ui 只允许 entry 字段');
    } else if (
      typeof ui.entry !== 'string' ||
      ui.entry.length > 100 ||
      !ui.entry.startsWith('ui/') ||
      !ui.entry.endsWith('.html') ||
      ui.entry.includes('..') ||
      ui.entry.includes('\\') ||
      CONTROL.test(ui.entry)
    ) {
      fieldError(errors, 'plugin.json.ui.entry', '必须是 ui/ 下的 .html 相对路径');
    }
  }
  if (manifest.menu !== undefined) {
    const menu = manifest.menu;
    if (!manifest.ui) {
      fieldError(errors, 'plugin.json.menu', '声明 menu 时必须同时声明 ui');
    } else if (!isObject(menu)) {
      fieldError(errors, 'plugin.json.menu', '必须是对象');
    } else {
      for (const key of Object.keys(menu)) {
        if (!['label', 'icon', 'path'].includes(key)) {
          fieldError(errors, `plugin.json.menu.${key}`, '不支持的字段');
        }
      }
      if (!textOk(menu.label, 1, 20)) fieldError(errors, 'plugin.json.menu.label', '需为 1–20 字符');
      if (menu.icon !== undefined && !textOk(menu.icon, 1, 32)) {
        fieldError(errors, 'plugin.json.menu.icon', '格式无效');
      }
      if (menu.icon !== undefined && !MENU_ICONS.includes(menu.icon)) {
        fieldError(errors, 'plugin.json.menu.icon', `未知图标（可用：${MENU_ICONS.join(', ')}）`);
      }
      if (menu.path !== undefined && menu.path !== `/plugins/${manifest.id}`) {
        fieldError(errors, 'plugin.json.menu.path', '只能是 /plugins/<id>');
      }
    }
  }
}

function validatePlugin(dir, errors, warnings) {
  const abs = path.resolve(ROOT, dir);
  if (!fs.existsSync(abs) || !fs.statSync(abs).isDirectory()) {
    errors.push(`${dir}: 目录不存在`);
    return;
  }
  for (const name of ['node_modules', '.env']) {
    if (fs.existsSync(path.join(abs, name))) {
      errors.push(`${dir}/${name}: 不应提交`);
    }
  }
  const manifestPath = path.join(abs, 'plugin.json');
  if (!fs.existsSync(manifestPath)) {
    errors.push(`${dir}: 缺少 plugin.json`);
    return;
  }
  let manifest;
  try {
    manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
  } catch (err) {
    errors.push(`${dir}/plugin.json: JSON 解析失败（${err.message}）`);
    return;
  }
  validateManifest(manifest, errors);
  if (typeof manifest.id === 'string' && manifest.id !== path.basename(abs)) {
    errors.push(`${dir}: 目录名应与 manifest.id（${manifest.id}）一致`);
  }
  if (typeof manifest.entry === 'string' && !manifest.entry.startsWith('/') && !manifest.entry.includes('..')) {
    const entryFile = path.join(abs, manifest.entry);
    if (!fs.existsSync(entryFile) || !fs.statSync(entryFile).isFile()) {
      errors.push(`${dir}: 入口文件不存在 ${manifest.entry}`);
    }
  }
  if (isObject(manifest.ui) && typeof manifest.ui.entry === 'string' && manifest.ui.entry.startsWith('ui/')) {
    const uiEntry = path.join(abs, manifest.ui.entry);
    if (!fs.existsSync(uiEntry) || !fs.statSync(uiEntry).isFile()) {
      errors.push(`${dir}: UI 入口不存在 ${manifest.ui.entry}`);
    }
  }
  const pkgPath = path.join(abs, 'package.json');
  if (!fs.existsSync(pkgPath)) {
    errors.push(`${dir}: 缺少 package.json`);
  } else {
    try {
      const pkg = JSON.parse(fs.readFileSync(pkgPath, 'utf8'));
      if (pkg.type !== 'module') errors.push(`${dir}/package.json: 必须声明 "type": "module"`);
      if (!pkg.scripts || typeof pkg.scripts.test !== 'string') {
        errors.push(`${dir}/package.json: 缺少 scripts.test`);
      }
      const deps = Object.keys(pkg.dependencies || {});
      const lockPath = path.join(abs, 'package-lock.json');
      if (deps.length > 0 && !fs.existsSync(lockPath)) {
        errors.push(`${dir}: 有生产依赖但缺少 package-lock.json`);
      } else if (!fs.existsSync(lockPath)) {
        warnings.push(`${dir}: 建议提交 package-lock.json（当前零依赖）`);
      }
    } catch (err) {
      errors.push(`${dir}/package.json: JSON 解析失败（${err.message}）`);
    }
  }
  const uiDir = path.join(abs, 'ui');
  if (fs.existsSync(uiDir)) {
    const walk = (current) => {
      for (const entry of fs.readdirSync(current, { withFileTypes: true })) {
        const full = path.join(current, entry.name);
        if (entry.isSymbolicLink()) {
          errors.push(`${path.relative(ROOT, full)}: 不允许符号链接`);
          continue;
        }
        if (entry.isDirectory()) {
          if (entry.name === 'node_modules' || entry.name.startsWith('.')) {
            errors.push(`${path.relative(ROOT, full)}: UI 目录不允许 ${entry.name}`);
            continue;
          }
          walk(full);
          continue;
        }
        if (!/\.(?:html|js|mjs|css|json|svg|png|jpe?g|gif|webp|ico)$/i.test(entry.name)) continue;
        if (entry.name.startsWith('.')) {
          errors.push(`${path.relative(ROOT, full)}: 不允许隐藏文件`);
          continue;
        }
        const text = fs.readFileSync(full, 'utf8');
        if (/\blocalStorage\b|\bsessionStorage\b/.test(text)) {
          errors.push(`${path.relative(ROOT, full)}: iframe 为 opaque origin，禁止使用 localStorage/sessionStorage`);
        }
        if (/\/api\/v1\//.test(text) && /\.(?:js|mjs|html)$/i.test(entry.name)) {
          warnings.push(`${path.relative(ROOT, full)}: 插件页面不应访问 /api/v1，应走 /plugin-api/<id>/`);
        }
      }
    };
    walk(uiDir);
  }
  const srcFile = typeof manifest.entry === 'string' ? path.join(abs, manifest.entry) : null;
  if (srcFile && fs.existsSync(srcFile)) {
    const text = fs.readFileSync(srcFile, 'utf8');
    if (/from\s+['"]\.\.\/\.\.\/(?:src|\.\.)/.test(text)) {
      errors.push(`${dir}/${manifest.entry}: 禁止 import 宿主内部模块`);
    }
    // 声明 publicHttp:true 时入口源码须静态可见 handleHttp 导出（不 import() 插件入口）
    if (isObject(manifest.permissions) && manifest.permissions.publicHttp === true && !hasHandleHttpExport(text)) {
      errors.push(`${dir}/${manifest.entry}: 声明 publicHttp 时入口须导出 handleHttp`);
    }
  }
}

/** 静态检测入口源码是否导出 handleHttp（export [async] function handleHttp / export { ... handleHttp ... }）。 */
function hasHandleHttpExport(text) {
  if (/\bexport\s+(?:async\s+)?function\s+handleHttp\s*\(/.test(text)) return true;
  if (/\bexport\s+(?:const|let|var)\s+handleHttp\b/.test(text)) return true;
  for (const match of text.matchAll(/\bexport\s*\{([^}]*)\}/g)) {
    const items = match[1].split(',').map((item) => item.trim());
    for (const item of items) {
      // 形式：handleHttp | handleHttp as x | h as handleHttp | default as handleHttp
      if (/^(?:[\w$]+\s+as\s+)?handleHttp$/.test(item)) return true;
    }
  }
  return false;
}

function discoverPlugins() {
  const dirs = [];
  const pluginsDir = path.join(ROOT, 'plugins');
  if (fs.existsSync(pluginsDir)) {
    for (const entry of fs.readdirSync(pluginsDir, { withFileTypes: true })) {
      if (entry.isDirectory() && !entry.name.startsWith('.')) dirs.push(`plugins/${entry.name}`);
    }
  }
  return dirs;
}

const args = process.argv.slice(2);
const targets = args.length > 0 ? args : discoverPlugins();
if (targets.length === 0) {
  console.log('未发现插件目录。');
  process.exit(0);
}

const errors = [];
const warnings = [];
const seenIds = new Map();
for (const target of targets) {
  validatePlugin(target, errors, warnings);
  const abs = path.resolve(ROOT, target);
  try {
    const manifest = JSON.parse(fs.readFileSync(path.join(abs, 'plugin.json'), 'utf8'));
    if (typeof manifest.id === 'string') {
      if (seenIds.has(manifest.id)) {
        errors.push(`插件 id 重复：${manifest.id}（${seenIds.get(manifest.id)} 与 ${target}）`);
      } else {
        seenIds.set(manifest.id, target);
      }
    }
  } catch {
    /* 已在 validatePlugin 报告 */
  }
}

for (const warning of warnings) console.warn(`WARN  ${warning}`);
if (errors.length > 0) {
  for (const error of errors) console.error(`ERROR ${error}`);
  console.error(`\n校验失败：${errors.length} 个错误`);
  process.exit(1);
}
console.log(`校验通过：${targets.join(', ')}`);

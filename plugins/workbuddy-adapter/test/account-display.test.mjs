/* 分片 N（v0.3.3 账号显示名）：备注内联到账号名「名称（备注）」；无备注不显示括号；不再单独占行。 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';

const root = path.resolve(import.meta.dirname, '..');
const read = (name) => fs.readFileSync(path.join(root, name), 'utf8');

test('DISP-01 账号名内联备注：有备注显示「名称（备注）」，无备注无括号；移除单独备注行；相关文案统一用显示名', () => {
  const js = read('ui/app.js');
  const css = read('ui/styles.css');
  const readme = read('README.md');
  const manifest = JSON.parse(read('plugin.json'));
  assert.equal(manifest.version, '0.3.10');
  assert.ok(js.includes('function accountDisplayName(account)'), '显示名函数');
  assert.ok(js.includes("const note = String(account?.note || '').trim();"), '备注去首尾空白');
  assert.ok(js.includes('return note ? `${label}（${note}）` : label;'), '有备注加全角括号，无备注不加');
  assert.ok(js.includes('const displayName = accountDisplayName(account);'), '账号行使用显示名');
  assert.ok(js.includes("h('span', { class: 'cell-main', title: displayName, text: displayName })"), '首列标题渲染显示名');
  assert.equal(js.includes('cell-note'), false, '不再渲染单独备注行');
  assert.equal(css.includes('.cell-note'), false, '移除单独备注行样式');
  assert.ok(js.includes("'aria-label': `立即签到 ${accountDisplayName(account)}`"), '签到按钮 aria-label 用显示名');
  assert.ok(js.includes('确认删除账号「${accountDisplayName(account)}」'), '删除确认用显示名');
  assert.ok(js.includes('issues.push(`${accountDisplayName(account)}：${warnings.map'), '批量刷新告警用显示名');
  assert.ok(js.includes('issues.push(`${accountDisplayName(account)}：${formatApiError(err)'), '批量刷新失败用显示名');
  // 搜索仍可按备注匹配
  assert.ok(js.includes('[account.label, account.nickname, account.note, account.domain, account.uidMasked]'), '搜索保留备注字段');
  assert.ok(readme.includes('账号名内联备注'), 'README 说明');
  assert.ok(readme.includes('忙碌的咸鱼（陶洪）'), 'README 示例');
  assert.ok(readme.includes('升级提示（0.3.3）'));
});

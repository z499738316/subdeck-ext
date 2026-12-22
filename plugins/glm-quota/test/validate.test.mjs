/* 原始值校验单测（安全红线 T-01-4 Key 规范化、T-06 类型 / 范围 / 原型污染键）。 */
import assert from 'node:assert/strict';
import test from 'node:test';
import { API_KEY_MAX_LENGTH } from '../src/constants.js';
import {
  apiKeyLooksInvalid,
  bodyWithinLimit,
  finiteInteger,
  finiteNumber,
  hasDangerousKey,
  isPlainObject,
  normalizeApiKey,
  percentage,
  safeString,
  timestamp,
} from '../src/validate.js';

const NOW = Date.UTC(2026, 11, 22, 8, 0, 0);

test('T-01-4 Key 规范化：trim 后非空、可见 ASCII、无空白 / 控制字符、≤512；不合规 → null（调用方零出站）', () => {
  assert.equal(normalizeApiKey('  abc.DEF-123_456  '), 'abc.DEF-123_456'); // 首尾空白 trim
  assert.equal(normalizeApiKey('a'.repeat(API_KEY_MAX_LENGTH)).length, API_KEY_MAX_LENGTH);
  assert.equal(normalizeApiKey('a.b.c:d/e%f+g=h'), 'a.b.c:d/e%f+g=h'); // 可见 ASCII 标点合法
  for (const bad of [
    '', '   ', null, undefined, 123, {}, [],
    'key with space',          // 内部空白
    'key\twith\ttab',          // 制表
    'key\r\nX-Injected: 1',    // CR/LF：头拆分 / 头注入
    'key\u0000null',           // NUL
    'key\u007fdel',            // DEL
    '中文key',                 // 非 ASCII
    'a'.repeat(API_KEY_MAX_LENGTH + 1), // 超长
  ]) {
    assert.equal(normalizeApiKey(bad), null, `应拒绝：${JSON.stringify(bad)}`);
    assert.equal(apiKeyLooksInvalid(bad), true);
  }
});

test('T-06-3 百分比：只接受 0–100 的 number（及已声明的数字字符串）；越界 / 非数值 → null，不钳位', () => {
  assert.equal(percentage(0), 0);
  assert.equal(percentage(100), 100);
  assert.equal(percentage(12.34), 12.34);
  assert.equal(percentage('12.5'), 12.5);
  for (const bad of [-0.1, 100.1, 1e308, NaN, Infinity, -Infinity, 'abc', '', ' 12 ', true, null, undefined, {}, []]) {
    assert.equal(percentage(bad), null, `应拒绝：${String(bad)}`);
  }
});

test('T-06-4 时间戳：安全整数且落在 [now−24h, now+400d]；其余 null', () => {
  assert.equal(timestamp(NOW, NOW), NOW);
  assert.equal(timestamp(NOW - 24 * 3600_000, NOW), NOW - 24 * 3600_000);
  assert.equal(timestamp(NOW + 400 * 86_400_000, NOW), NOW + 400 * 86_400_000);
  assert.equal(timestamp(String(NOW + 1000), NOW), NOW + 1000); // 数字字符串兼容
  for (const bad of [
    NOW - 24 * 3600_000 - 1,
    NOW + 400 * 86_400_000 + 1,
    Math.floor(NOW / 1000), // 秒级
    1.5,
    NaN,
    Infinity,
    'abc',
    '12.5',
    null,
    undefined,
    {},
  ]) {
    assert.equal(timestamp(bad, NOW), null, `应拒绝：${String(bad)}`);
  }
});

test('T-06-5 字符串：非 string → null；去控制字符（替换为空格）、trim、限长截断', () => {
  assert.equal(safeString('  abc  ', 10), 'abc');
  assert.equal(safeString('a\u0000b\u001fc\u007f', 10), 'a b c');
  assert.equal(safeString('abcdef', 3), 'abc');
  for (const bad of [null, undefined, 123, '', '   ', {}, []]) assert.equal(safeString(bad, 10), null);
});

test('数值与整数：只接受有限 number，可选范围；不做隐式转换', () => {
  assert.equal(finiteNumber(1.5), 1.5);
  assert.equal(finiteNumber(5, { min: 0, max: 10 }), 5);
  for (const bad of [-1, 11, NaN, Infinity, '5', null, undefined]) {
    assert.equal(finiteNumber(bad, { min: 0, max: 10 }), null);
  }
  assert.equal(finiteInteger(7, { min: 0 }), 7);
  for (const bad of [7.5, -1, NaN, '7', null, {}]) assert.equal(finiteInteger(bad, { min: 0 }), null);
  // 大整数 tokens（超 2^53）按不安全处理 → null（页面显示「—」，不显示错误数字）
  assert.equal(finiteInteger(2 ** 53, { min: 0 }), null);
});

test('T-06 原型污染键守卫：__proto__ / constructor / prototype 作为自有键即判定危险', () => {
  assert.equal(hasDangerousKey(JSON.parse('{"__proto__":{"a":1}}')), true);
  assert.equal(hasDangerousKey(JSON.parse('{"constructor":{"a":1}}')), true);
  assert.equal(hasDangerousKey(JSON.parse('{"prototype":1}')), true);
  assert.equal(hasDangerousKey(JSON.parse('{"type":"TOKENS_LIMIT"}')), false);
  assert.equal(hasDangerousKey(null), false);
  assert.equal(hasDangerousKey([]), false);
  assert.equal(hasDangerousKey('x'), false);
  assert.equal({}.a, undefined);
});

test('isPlainObject：只认非 null 非数组的普通对象', () => {
  assert.equal(isPlainObject({}), true);
  for (const bad of [null, undefined, [], 1, 'x', true, () => {}]) assert.equal(isPlainObject(bad), false);
});

test('T-06-1 响应体量级：必须是 string 且 UTF-8 字节 ≤ 1 MiB', () => {
  assert.equal(bodyWithinLimit(''), true);
  assert.equal(bodyWithinLimit('x'.repeat(1024 * 1024)), true);
  assert.equal(bodyWithinLimit('x'.repeat(1024 * 1024 + 1)), false);
  assert.equal(bodyWithinLimit('中'.repeat(400_000)), false); // 3 字节 / 字符 → 约 1.17 MiB
  for (const bad of [null, undefined, {}, 123, Buffer.from('x')]) assert.equal(bodyWithinLimit(bad), false);
});

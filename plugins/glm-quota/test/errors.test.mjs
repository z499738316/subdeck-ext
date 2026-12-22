/* 错误分类单测（T-21：AC-05 错误表逐行；文案固定，不含上游原文 / 业务码细节 / 内部地址）。 */
import assert from 'node:assert/strict';
import test from 'node:test';
import { ERROR_MESSAGES } from '../src/constants.js';
import {
  BUSINESS_CODE_CATEGORIES,
  ERROR_CATEGORIES,
  UpstreamError,
  classifyHostError,
  classifyUpstreamFailure,
} from '../src/errors.js';

const EXPECTED = Object.freeze({
  auth: 'API Key 无效或无权限，请到插件配置中检查',
  rate_limit: '请求过于频繁，请稍后再试',
  upstream: '智谱服务暂时不可用，请稍后重试',
  network: '无法连接智谱服务，请检查网络',
  format: '智谱接口返回格式已变化，部分数据无法展示',
});

test('AC-05 固定文案表恰为五类且逐字一致', () => {
  assert.deepEqual(ERROR_MESSAGES, EXPECTED);
  assert.deepEqual([...ERROR_CATEGORIES].sort(), ['auth', 'format', 'network', 'rate_limit', 'upstream']);
});

test('T-21 鉴权失败：HTTP 401 / 403 → auth', () => {
  assert.equal(classifyUpstreamFailure({ httpStatus: 401 }), 'auth');
  assert.equal(classifyUpstreamFailure({ httpStatus: 403 }), 'auth');
});

test('T-21 限流：HTTP 429 → rate_limit；宿主 rate_limited 同类', () => {
  assert.equal(classifyUpstreamFailure({ httpStatus: 429 }), 'rate_limit');
  assert.equal(classifyHostError({ code: 'rate_limited' }), 'rate_limit');
});

test('T-21 服务端错误：5xx → upstream；其余 4xx 也归固定上游文案', () => {
  for (const status of [500, 502, 503, 504]) {
    assert.equal(classifyUpstreamFailure({ httpStatus: status }), 'upstream');
  }
  for (const status of [400, 404, 422]) assert.equal(classifyUpstreamFailure({ httpStatus: status }), 'upstream');
});

test('T-21 超时 / 网络错误 / 宿主网络策略拒绝 → network', () => {
  assert.equal(classifyUpstreamFailure({ kind: 'timeout' }), 'network');
  assert.equal(classifyUpstreamFailure({ kind: 'network_denied' }), 'network');
  assert.equal(classifyUpstreamFailure({ kind: 'host_error' }), 'network');
  assert.equal(classifyUpstreamFailure({}), 'network'); // 无状态码（传输层失败）
  for (const code of ['network_denied', 'internal', 'permission_denied', 'invalid_params', 'unknown', '']) {
    assert.equal(classifyHostError({ code, message: `上游原文不应影响分类 ${code}` }), 'network');
  }
  assert.equal(classifyHostError(null), 'network');
});

test('T-21 响应解析失败 / 结构不符 → format', () => {
  assert.equal(classifyUpstreamFailure({ kind: 'parse_failed' }), 'format');
  assert.equal(classifyUpstreamFailure({ kind: 'bad_shape' }), 'format');
});

test('T-21 HTTP 2xx：无业务码或成功码 → 成功（null）；未映射业务码 → upstream（不泄漏、不误判）', () => {
  assert.equal(classifyUpstreamFailure({ httpStatus: 200 }), null);
  assert.equal(classifyUpstreamFailure({ httpStatus: 200, businessCode: 0 }), null);
  assert.equal(classifyUpstreamFailure({ httpStatus: 200, businessCode: 200 }), null);
  assert.equal(classifyUpstreamFailure({ httpStatus: 200, businessCode: 1003 }), 'upstream');
  assert.equal(classifyUpstreamFailure({ httpStatus: 204 }), null);
  // 业务码映射表首版为空（待真实 Key 验证 AC-08 后填写）；填表后未映射码仍归 upstream。
  assert.deepEqual(BUSINESS_CODE_CATEGORIES, {});
});

test('T-03 非 2xx 时业务码不改变 HTTP 状态决定的类别（401 带任意业务码仍是 auth）', () => {
  assert.equal(classifyUpstreamFailure({ httpStatus: 401, businessCode: 1302 }), 'auth');
  assert.equal(classifyUpstreamFailure({ httpStatus: 429, businessCode: 1003 }), 'rate_limit');
});

test('UpstreamError：message 恒为固定文案；未知类别回落 upstream；不携带任何额外字段', () => {
  for (const category of ERROR_CATEGORIES) {
    const error = new UpstreamError(category);
    assert.equal(error.message, EXPECTED[category]);
    assert.equal(error.category, category);
    assert.equal(error.name, 'UpstreamError');
    // Error.message 不可枚举，用 getOwnPropertyNames 核对：除 message / name / category 外无任何字段（无响应体、无 URL、无头）。
    assert.deepEqual(Object.getOwnPropertyNames(error).sort(), ['category', 'message', 'name', 'stack']);
  }
  const fallback = new UpstreamError('不存在的类别');
  assert.equal(fallback.category, 'upstream');
  assert.equal(fallback.message, EXPECTED.upstream);
  const nul = new UpstreamError(null);
  assert.equal(nul.category, 'upstream');
});

test('T-21 文案不含上游原文 / 业务码数字 / 内部地址形态', () => {
  const all = Object.values(ERROR_MESSAGES).join('\n');
  assert.doesNotMatch(all, /\d{3,}/); // 无业务码数字、无状态码细节
  assert.doesNotMatch(all, /https?:\/\/|\b\d{1,3}(\.\d{1,3}){3}\b|localhost|127\.0\.0\.1/);
  assert.doesNotMatch(all, /token|key=|authorization/i);
});

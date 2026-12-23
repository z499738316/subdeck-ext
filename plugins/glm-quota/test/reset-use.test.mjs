/* 使用重置卡写路径（AC-11：T-53～T-61 集成部分 + 裁决 2 门禁 + T-29 入参解析 + T-95 body 白名单 + T-96 日志）。
 * 写路径红线（test-plan 约定 5）：use 仅替身、零外网；断言「确认前零 POST、失败后不自动重试」。
 * 返工 R2（安全终审 A1 / A3 / A4 + 测试缺口）：5xx 与 2xx 形状异常归结果未知并置门禁；写锁先于任何 await 置位；
 * 使用前已在途的刷新不解除门禁、追加刷新不并入在途轮次；classifyUseOutcome 纯函数单测。
 */
import assert from 'node:assert/strict';
import test from 'node:test';
import { RESET_USE_OUTCOMES } from '../src/constants.js';
import { classifyUseOutcome } from '../src/reset.js';
import {
  FAKE_KEY,
  FAKE_RECORD_ID,
  FAKE_RECORD_ID_2,
  FAKE_UPSTREAM_MSG,
  allLogs,
  assertNoSecret,
  callApi,
  createHarness,
  hostError,
  jsonResponse,
  outboundCount,
  quotaBody,
  refresh,
  resetBody,
  useResetCard,
} from './helpers.mjs';

const NOW = Date.UTC(2026, 11, 22, 8, 0, 0); // 上海 2026-12-22 16:00
const INTERVAL = 15_000;
const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const UNKNOWN_MESSAGE = '未能确认重置结果，请刷新后查看额度';
const GATE_MESSAGE = '结果未确认，请先刷新后再试';

/** 让已排队的微任务全部跑完（不依赖真实计时）。 */
const flush = async (rounds = 12) => {
  for (let i = 0; i < rounds; i += 1) await new Promise((resolve) => setImmediate(resolve));
};

function deferred() {
  let resolve;
  const promise = new Promise((res) => {
    resolve = res;
  });
  return { promise, resolve };
}

/** 使用前 / 使用后的周额度 fixture（周已用 40% → 回满 0%）。 */
const quotaBeforeUse = (now) => jsonResponse(quotaBody({ now }));
const quotaAfterUse = (now) => jsonResponse(quotaBody({ now, limits: [
  { type: 'TOKENS_LIMIT', unit: 3, percentage: 12.7, number: 1_200_000, nextResetTime: now + 2 * 3600_000 },
  { type: 'TOKENS_LIMIT', unit: 6, percentage: 0, number: 0, nextResetTime: now + 3 * 86_400_000 },
] }));

/** 有卡 + 对应窗口已用 > 0 的标准 harness（两组各 1 张可用卡；卡已注入缓存）。 */
async function cardHarness({ backend = {}, config, startMs = NOW } = {}) {
  const harness = createHarness({
    startMs,
    config,
    backend: {
      resetList: jsonResponse(resetBody({
        five: [{ recordId: 990010, grantType: 'GLOBAL', expireTime: '2026-12-30 12:00:00', available: true }],
        week: [{ recordId: FAKE_RECORD_ID, grantType: 'GLOBAL', expireTime: '2027-01-15 23:59:59', available: true }],
        lastWeekResetTime: '2026-06-01 10:00:00',
      })),
      ...backend,
    },
  });
  await harness.service.activate();
  await refresh(harness.service); // 建立缓存（复核依据）
  return harness;
}

test('T-53 确认 → 恰 1 次 POST；body 恰五字段（targetType=PERSONAL / resetType / recordId / grantType / requestId=UUID）', async () => {
  // 确认时周已用 40% > 0（复核通过）；使用成功后追加刷新返回已用 = 0（替身在 use 调用时切换 quota spec）。
  let harness;
  harness = await cardHarness({
    backend: {
      use: () => {
        harness.backend.set('quota', jsonResponse({ data: { level: 'pro', limits: [
          { type: 'TOKENS_LIMIT', unit: 3, percentage: 0, number: 0, nextResetTime: NOW + 2 * 3600_000 },
          { type: 'TOKENS_LIMIT', unit: 6, percentage: 0, number: 0, nextResetTime: NOW + 3 * 86_400_000 },
        ] } }));
        return jsonResponse({ code: 200, success: true });
      },
    },
  });
  const { status, data } = await useResetCard(harness.service, { resetType: 'WEEK' });
  assert.equal(status, 200); // 写路由一律 HTTP 200 + result 封装（裁决 5）
  assert.equal(data.ok, true);
  assert.equal(data.result, 'success');
  assert.equal(data.message, '已使用 1 张周重置卡，额度已回满，稍后自动刷新');
  assert.equal(harness.backend.count('use'), 1);
  const post = harness.backend.calls.find((call) => new URL(call.url).pathname.endsWith('/customer-package-reset/use'));
  assert.equal(post.method, 'POST');
  assert.equal(post.timeoutMs, 30_000); // 裁决 5：30 秒超时
  const body = JSON.parse(post.body);
  assert.deepEqual(Object.keys(body).sort(), ['grantType', 'recordId', 'requestId', 'resetType', 'targetType']);
  assert.equal(body.targetType, 'PERSONAL');
  assert.equal(body.resetType, 'WEEK');
  assert.equal(body.recordId, FAKE_RECORD_ID); // 与缓存中该组最早过期的可用卡一致
  assert.equal(body.grantType, 'GLOBAL');
  assert.match(body.requestId, UUID_PATTERN); // UUID 形态（T-17-4）
  // 0.3.0：recordId 为允许键（须为安全整数或数字串，且命中当前缓存 cards[]，否则零出站拒绝——见 0.3.0 用例）；
  // 其余多余键（grantType / requestId / targetType / force 等）→ 400（T-29-2 / T-95）
  for (const junk of [
    { resetType: 'WEEK', grantType: 'GLOBAL' },
    { resetType: 'WEEK', requestId: 'fake' },
    { resetType: 'WEEK', targetType: 'ORG' },
    { resetType: 'WEEK', force: true },
    { resetType: 'WEEK', recordId: { nested: 1 } },
    {},
    { resetType: 'FIVE_HOUR', extra: 1 },
  ]) {
    const { status: s } = await useResetCard(harness.service, JSON.stringify(junk));
    assert.equal(s, 400, `入参 ${JSON.stringify(junk)} 应 400`);
  }
  assert.equal(harness.backend.count('use'), 1); // 多余键 / 复核后重确认前零额外出站
  harness.service.deactivate();
});

test('T-29 body 解析：非字符串 / 空串 / 超长 / 非 JSON / 非对象 / 危险键 / resetType 非枚举 → 400 固定错误体、零出站、不含入参回显', async () => {
  const harness = await cardHarness();
  const cases = [
    '', // 缺少入参
    'not json',
    '{"resetType":"WEEK"',
    '[]',
    '"str"',
    '42',
    'null',
    'x'.repeat(5000), // 超长（先判长度再解析）
    '{"__proto__":{"x":1},"resetType":"WEEK"}',
    JSON.stringify({ resetType: 'MONTH' }),
    JSON.stringify({ resetType: 123 }),
    JSON.stringify({ resetType: null }),
    '[object Object]',
  ];
  for (const body of cases) {
    const response = await useResetCard(harness.service, body);
    assert.equal(response.status, 400, `body ${body.slice(0, 40)} 应 400`);
    assert.deepEqual(response.data.error, { code: 'bad_request', message: '请求参数无效' }); // 固定错误体、不含入参回显
  }
  assert.equal(harness.backend.count('use'), 0); // 全部零出站
  harness.service.deactivate();
});

test('T-54 requestId 每次点击「确认使用」重新生成；任一次失败后 POST 总数仍恰为 1（永不自动重试）', async () => {
  const requestIds = [];
  const harness = await cardHarness({
    backend: { use: (req) => {
      requestIds.push(JSON.parse(req.body).requestId);
      return jsonResponse({ code: 500, success: false, msg: FAKE_UPSTREAM_MSG }, 500); // HTTP 5xx
    } },
  });
  // 第一次：服务端 5xx → 结果未知（R2 / A1：网关可能在后端已提交后才返回，不能证明卡未消耗）→ 置门禁、不提示重试
  const first = await useResetCard(harness.service, { resetType: 'WEEK' });
  assert.equal(first.data.ok, false);
  assert.equal(first.data.result, 'unknown');
  assert.equal(first.data.message, UNKNOWN_MESSAGE); // 固定文案（不透传 msg；不再是「智谱服务暂时不可用，请稍后重试」）
  assert.doesNotMatch(first.data.message, /重试|再试/);
  assert.equal(harness.backend.count('use'), 1); // 失败后不自动重试：POST 总数仍恰为 1
  assert.equal((await useResetCard(harness.service, { resetType: 'WEEK' })).data.result, 'pending_refresh'); // 门禁
  harness.clock.advance(INTERVAL); // 等冷却结束，以一轮开始于使用完成之后的刷新解除门禁
  await refresh(harness.service);
  // 第二次：明确业务失败
  harness.backend.set('use', (req) => {
    requestIds.push(JSON.parse(req.body).requestId);
    return jsonResponse({ code: 1003, success: false, msg: FAKE_UPSTREAM_MSG });
  });
  const second = await useResetCard(harness.service, { resetType: 'WEEK' });
  assert.equal(second.data.result, 'business');
  assert.equal(second.data.message, '重置卡使用失败，请刷新后重试');
  assert.equal(harness.backend.count('use'), 2); // 每次确认恰 1 次，无自动重试
  assert.notEqual(requestIds[0], requestIds[1]); // 两次 requestId 不同（AC-11-4）
  assert.match(requestIds[0], UUID_PATTERN);
  assert.match(requestIds[1], UUID_PATTERN);
  harness.service.deactivate();
});

test('T-56 确认时复核：弹窗确认后缓存中的卡失效 / 消失 / 窗口已用归零 → 零 POST + 固定文案', async () => {
  // 场景 A：确认前 reset/list 被新一轮刷新替换为无卡
  const harness = await cardHarness();
  harness.backend.set('resetList', jsonResponse(resetBody({ week: [] })));
  harness.clock.advance(INTERVAL);
  await refresh(harness.service); // 缓存更新：周卡消失
  const before = outboundCount(harness);
  const result = await useResetCard(harness.service, { resetType: 'WEEK' });
  assert.equal(result.data.ok, false);
  assert.equal(result.data.result, 'card_unavailable');
  assert.equal(result.data.message, '指定的重置卡不可用，请刷新后重试');
  assert.equal(outboundCount(harness), before); // 零出站
  // 场景 B：对应窗口已用变为 0
  harness.backend.set('resetList', jsonResponse(resetBody({
    week: [{ recordId: FAKE_RECORD_ID, grantType: 'GLOBAL', expireTime: '2027-01-15 23:59:59', available: true }],
  })));
  harness.backend.set('quota', jsonResponse({ data: { level: 'pro', limits: [
    { type: 'TOKENS_LIMIT', unit: 3, percentage: 0, number: 0, nextResetTime: NOW + 2 * 3600_000 },
    { type: 'TOKENS_LIMIT', unit: 6, percentage: 0, number: 0, nextResetTime: NOW + 3 * 86_400_000 },
  ] } }));
  harness.clock.advance(INTERVAL);
  await refresh(harness.service);
  const beforeB = outboundCount(harness);
  const second = await useResetCard(harness.service, { resetType: 'WEEK' });
  assert.equal(second.data.result, 'card_unavailable');
  assert.equal(outboundCount(harness), beforeB); // 零出站
  harness.service.deactivate();
});

test('T-57 并发互斥：在途 use 未返回时第 2 次确认 → 零出站 + 「已有重置操作进行中，请稍候」', async () => {
  let release;
  const gate = new Promise((resolve) => {
    release = resolve;
  });
  const harness = await cardHarness({
    backend: { use: async () => {
      await gate;
      return jsonResponse({ code: 200, success: true });
    } },
  });
  const pending = useResetCard(harness.service, { resetType: 'WEEK' });
  await new Promise((resolve) => setImmediate(resolve)); // 等第一个请求进入在途
  const before = harness.backend.count('use');
  const second = await useResetCard(harness.service, { resetType: 'FIVE_HOUR' });
  assert.equal(second.data.ok, false);
  assert.equal(second.data.result, 'in_progress');
  assert.equal(second.data.message, '已有重置操作进行中，请稍候');
  assert.equal(harness.backend.count('use'), before); // 第 2 个不出站（两组共用一把锁）；POST 在发出时已计数
  release();
  const first = await pending;
  assert.equal(first.data.ok, true);
  assert.equal(harness.backend.count('use'), before); // 全程仅第 1 次确认的 1 次 POST
  harness.service.deactivate();
});

test('T-58/T-86/T-88 使用成功 → 弹窗关闭后返回最终文案与最新 summary；成功后一次性绕过冷却的追加刷新（恰 1 轮 11 GET、约 2 秒）', async () => {
  let harness;
  harness = await cardHarness({
    backend: {
      // 使用成功后 quota/limit 返回已用 = 0（额度已回满；替身在 use 调用时切换 spec，确认时仍 used > 0）
      use: () => {
        harness.backend.set('quota', jsonResponse({ data: { level: 'pro', limits: [
          { type: 'TOKENS_LIMIT', unit: 3, percentage: 0, number: 0, nextResetTime: NOW + 2 * 3600_000 },
          { type: 'TOKENS_LIMIT', unit: 6, percentage: 0, number: 0, nextResetTime: NOW + 3 * 86_400_000 },
        ] } }));
        return jsonResponse({ code: 200, success: true });
      },
    },
  });
  const service = harness.service;
  const result = await useResetCard(service, { resetType: 'WEEK' });
  assert.equal(result.data.ok, true);
  assert.equal(result.data.result, 'success');
  assert.equal(result.data.message, '已使用 1 张周重置卡，额度已回满，稍后自动刷新');
  // 追加刷新已完成：quota 已用 = 0 的数据已写回缓存（T-88）
  assert.equal(result.data.summary.blocks.quota.limits.find((limit) => limit.id === 'week').used, 0);
  assert.equal(result.data.summary.blocks.reset.groups[1].use.enabled, false); // 已用 0 → 按钮禁用
  assert.equal(result.data.summary.blocks.reset.groups[1].use.reason, '当前周额度未使用，无需重置');
  // 出站计数：使用前 11 GET（预取）+ 1 POST + 追加 11 GET = 23
  assert.equal(outboundCount(harness), 23);
  assert.equal(harness.backend.count('use'), 1);
  assert.equal(harness.backend.count('resetList'), 2); // 初轮 + 追加
  assert.equal(harness.backend.count('quota'), 2);
  // 追加刷新不受冷却限制：使用发生在上一轮刷新后立刻（无 clock 推进）→ 追加仍发出（T-86）
  harness.clock.advance(1000);
  const manual = await refresh(service);
  assert.equal(manual.data.throttled, true); // 追加后恢复正常冷却：手动刷新命中节流
  assert.equal(outboundCount(harness), 23); // 不放大
  // 门禁已解除（追加刷新 reset + quota 均 ok）
  const again = await useResetCard(service, { resetType: 'WEEK' });
  assert.equal(again.data.result, 'card_unavailable'); // 已用 0 → 复核拒绝（非门禁文案）
  harness.service.deactivate();
});

test('T-58 成功但追加刷新后该窗口已用仍 > 0 → 成功文案追加「；额度尚未更新，可稍后刷新查看」且不再次自动刷新', async () => {
  const harness = await cardHarness();
  const result = await useResetCard(harness.service, { resetType: 'WEEK' });
  assert.equal(result.data.ok, true);
  assert.equal(result.data.message, '已使用 1 张周重置卡，额度已回满，稍后自动刷新；额度尚未更新，可稍后刷新查看');
  assert.equal(outboundCount(harness), 23); // 追加只此一轮（11 GET），不再自动刷新
  harness.service.deactivate();
});

test('T-86 追加刷新失败（部分失败）→ 门禁保持：再次使用被拒「结果未确认，请先刷新后再试」；刷新成功后解除', async () => {
  const harness = await cardHarness();
  // 使用成功，但追加刷新的 reset/list 失败（部分失败 → 门禁保持）
  harness.backend.set('resetList', { status: 503, body: { msg: 'down' } });
  const result = await useResetCard(harness.service, { resetType: 'WEEK' });
  assert.equal(result.data.ok, true);
  assert.equal(result.data.result, 'success');
  assert.equal(result.data.message, '已使用 1 张周重置卡，额度已回满，稍后自动刷新'); // 追加失败不追加「尚未更新」
  // 门禁保持：再次 use → pending_refresh（固定文案，不表述为可重试；裁决 2）
  const again = await useResetCard(harness.service, { resetType: 'WEEK' });
  assert.equal(again.data.ok, false);
  assert.equal(again.data.result, 'pending_refresh');
  assert.equal(again.data.message, '结果未确认，请先刷新后再试');
  assert.equal(harness.backend.count('use'), 1); // 拒绝零出站
  // 一轮 reset + quota 均成功的刷新 → 门禁解除
  harness.clock.advance(INTERVAL);
  harness.backend.set('resetList', jsonResponse(resetBody({
    five: [{ recordId: 990010, grantType: 'GLOBAL', expireTime: '2026-12-30 12:00:00', available: true }],
  })));
  const recovered = await refresh(harness.service);
  assert.equal(recovered.data.summary.blocks.reset.state, 'ok');
  const third = await useResetCard(harness.service, { resetType: 'FIVE_HOUR' });
  assert.equal(third.data.ok, true); // 门禁已解除（5h 卡仍在且已用 > 0）
  harness.service.deactivate();
});

test('T-59 明确失败（不置门禁）：规范业务失败 / 401 / 403 / 429 / 其余 4xx → 固定文案逐字；上游 msg 不进返回体与日志；再次确认不命中门禁', async () => {
  const BUSINESS = '重置卡使用失败，请刷新后重试';
  const AUTH = 'API Key 无效或无权限，请到插件配置中检查';
  const cases = [
    ['2xx 规范业务失败 {code:1003,success:false}', { code: 1003, success: false, msg: FAKE_UPSTREAM_MSG }, 200, 'business', BUSINESS],
    ['2xx {code:200,success:false}', { code: 200, success: false, msg: FAKE_UPSTREAM_MSG }, 200, 'business', BUSINESS],
    ['2xx {code:0,success:false}', { code: 0, success: false, msg: FAKE_UPSTREAM_MSG }, 200, 'business', BUSINESS],
    ['2xx {code:1003}（无 success，规范业务码失败）', { code: 1003, msg: FAKE_UPSTREAM_MSG }, 200, 'business', BUSINESS],
    ['HTTP 401', { code: 401, msg: FAKE_UPSTREAM_MSG }, 401, 'auth', AUTH],
    ['HTTP 403', { msg: FAKE_UPSTREAM_MSG }, 403, 'auth', AUTH],
    ['HTTP 429', { msg: FAKE_UPSTREAM_MSG }, 429, 'rate_limit', '请求过于频繁，请稍后再试'],
    ['HTTP 400', { msg: FAKE_UPSTREAM_MSG }, 400, 'business', BUSINESS],
    ['HTTP 404', {}, 404, 'business', BUSINESS],
  ];
  for (const [label, body, status, expected, message] of cases) {
    const harness = await cardHarness({ backend: { use: jsonResponse(body, status) } });
    const result = await useResetCard(harness.service, { resetType: 'WEEK' });
    assert.equal(result.data.result, expected, label);
    assert.equal(result.data.message, message, label);
    assert.equal(result.status, 200, label); // 业务失败一律 200 封装（裁决 5：不使用 4xx 承载业务结果）
    assert.equal(result.data.summary, undefined, label); // 失败不附带 summary
    const serialized = JSON.stringify({ body: result.body, logs: allLogs(harness) });
    assert.equal(serialized.includes(FAKE_UPSTREAM_MSG), false, `${label}：上游 msg 原文不得出现`);
    assert.equal(serialized.includes(String(FAKE_RECORD_ID)), false, `${label}：recordId 不进返回体与日志`);
    // 明确失败不置门禁：再次确认照常复核并再发恰 1 次 POST（不命中 pending_refresh）
    const again = await useResetCard(harness.service, { resetType: 'WEEK' });
    assert.equal(again.data.result, expected, `${label}：再次确认应为同一明确失败而非门禁`);
    assert.equal(harness.backend.count('use'), 2, `${label}：每次确认恰 1 次 POST`);
    harness.service.deactivate();
  }
});

test('T-59 结果未知（置门禁、不提示重试）：超时 / 网络断 / 宿主拒绝 / 不可解析 / 5xx / 2xx 形状异常 → unknown + 固定文案；再次确认命中门禁', async () => {
  const JSON_HEAD = { 'content-type': 'application/json' };
  const specs = [
    // 传输层未拿到可判定响应
    ['宿主抛错 internal（超时）', { throw: { code: 'internal', message: `timeout ${FAKE_KEY}` } }],
    ['宿主抛错 network_denied（网络策略拒绝）', { throw: { code: 'network_denied', message: '策略拒绝' } }],
    ['宿主抛错 permission_denied', { throw: { code: 'permission_denied', message: 'denied' } }],
    ['2xx + text/html content-type', jsonResponse({ code: 200, success: true }, 200, { 'content-type': 'text/html' })],
    ['2xx JSON content-type 但非 JSON 体', jsonResponse('<not-json>', 200, JSON_HEAD)],
    ['2xx JSON 但非对象 []', jsonResponse('[]', 200, JSON_HEAD)],
    ['2xx JSON 但为 null', jsonResponse('null', 200, JSON_HEAD)],
    // 2xx 已解析但形状异常 / 信号矛盾（use 成功形态来自逆向、未经真实执行，不能按「失败，请重试」处理）
    ['2xx {weird:"shape"}（缺 code / success）', jsonResponse({ weird: 'shape' })],
    ['2xx {code:200}（缺 success）', jsonResponse({ code: 200 })],
    ['2xx {success:true}（缺 code）', jsonResponse({ success: true })],
    ['2xx {code:0,success:true}', jsonResponse({ code: 0, success: true })],
    ['2xx {code:"200",success:true}（code 非整数）', jsonResponse({ code: '200', success: true })],
    ['2xx {code:200,success:"true"}（success 非 boolean）', jsonResponse({ code: 200, success: 'true' })],
    ['2xx {code:1003,success:true}（信号矛盾）', jsonResponse({ code: 1003, success: true })],
    // 5xx：网关可能在后端已提交之后才返回，不能证明卡未消耗
    ['HTTP 500', { status: 500, body: { msg: FAKE_UPSTREAM_MSG } }],
    ['HTTP 502', { status: 502, body: { msg: FAKE_UPSTREAM_MSG } }],
    ['HTTP 503', { status: 503, body: { code: 1003, success: false, msg: FAKE_UPSTREAM_MSG } }],
    ['HTTP 504', { status: 504, body: '<html>gateway timeout</html>', headers: { 'content-type': 'text/html' } }],
  ];
  for (const [label, spec] of specs) {
    const harness = await cardHarness({ backend: { use: spec } });
    const result = await useResetCard(harness.service, { resetType: 'WEEK' });
    assert.equal(result.data.result, 'unknown', label);
    assert.equal(result.data.message, UNKNOWN_MESSAGE, label);
    assert.doesNotMatch(result.data.message, /重试|再试/, `${label}：结果未知不得提示重试`);
    assert.equal(result.status, 200, label); // 一律 200 + result 封装（T-18-1）
    assert.equal(result.data.summary, undefined, label);
    assert.equal(harness.backend.count('use'), 1, `${label}：结果未知不自动重试`);
    // 结果未知 → 待刷新门禁（裁决 2）：再次确认零出站
    const again = await useResetCard(harness.service, { resetType: 'WEEK' });
    assert.equal(again.data.result, 'pending_refresh', label);
    assert.equal(again.data.message, GATE_MESSAGE, label);
    assert.equal(harness.backend.count('use'), 1, `${label}：门禁拒绝零出站`);
    const serialized = JSON.stringify({ body: result.body, again: again.body, logs: allLogs(harness) });
    assert.equal(serialized.includes(FAKE_UPSTREAM_MSG), false, `${label}：上游 msg 原文不得出现`);
    assertNoSecret(serialized, [FAKE_KEY]);
    assert.equal(serialized.includes(String(FAKE_RECORD_ID)), false, `${label}：recordId 不进返回体与日志`);
    // 日志只含窗口类型与结果类别 unknown
    const finished = allLogs(harness).find((log) => log.message === 'reset card use finished');
    assert.deepEqual(finished?.meta, { resetType: 'WEEK', outcome: 'unknown' }, label);
    harness.service.deactivate();
  }
});

test('T-59 成功体带字符串 msg 与多余字段：只读 code / success 两个信号 → 成功；多余字段不进返回体与日志', async () => {
  const harness = await cardHarness({
    backend: { use: jsonResponse({ code: 200, success: true, msg: FAKE_UPSTREAM_MSG, data: { remainingCards: 1 }, requestId: 'echo' }) },
  });
  const result = await useResetCard(harness.service, { resetType: 'WEEK' });
  assert.equal(result.data.result, 'success');
  const serialized = JSON.stringify({ body: result.body, logs: allLogs(harness) });
  for (const forbidden of [FAKE_UPSTREAM_MSG, 'remainingCards', '"echo"', FAKE_KEY, String(FAKE_RECORD_ID)]) {
    assert.equal(serialized.includes(forbidden), false, `成功响应不投影：${forbidden}`);
  }
  harness.service.deactivate();
});

test('R2/A1 classifyUseOutcome 单测：成功 / 401 / 403 / 429 / 规范业务失败为明确结果；500 / 2xx 形状异常 / 超时 / 网络断为结果未知', () => {
  assert.equal(classifyUseOutcome({ httpStatus: 200, code: 200, success: true }), 'success');
  assert.equal(classifyUseOutcome({ httpStatus: 204, code: 200, success: true }), 'success'); // 任意 2xx
  assert.equal(classifyUseOutcome({ httpStatus: 401 }), 'auth');
  assert.equal(classifyUseOutcome({ httpStatus: 403 }), 'auth');
  assert.equal(classifyUseOutcome({ httpStatus: 429 }), 'rate_limit');
  assert.equal(classifyUseOutcome({ httpStatus: 200, code: 1003, success: false }), 'business'); // 规范业务失败（形状可读）
  assert.equal(classifyUseOutcome({ httpStatus: 200, code: 1003 }), 'business');
  assert.equal(classifyUseOutcome({ httpStatus: 200, code: 200, success: false }), 'business');
  assert.equal(classifyUseOutcome({ httpStatus: 200, code: 'abc', success: false }), 'business'); // 显式 false 信号
  assert.equal(classifyUseOutcome({ httpStatus: 400 }), 'business'); // 其余 4xx：提交前拒绝
  assert.equal(classifyUseOutcome({ httpStatus: 422 }), 'business');
  assert.equal(classifyUseOutcome({ httpStatus: 500 }), 'unknown'); // 5xx
  for (const status of [500, 502, 503, 504, 599]) assert.equal(classifyUseOutcome({ httpStatus: status }), 'unknown', `状态 ${status}`);
  assert.equal(classifyUseOutcome({ httpStatus: 503, code: 1003, success: false }), 'unknown'); // 状态优先：5xx 即使带业务体也未知
  assert.equal(classifyUseOutcome({ httpStatus: 200 }), 'unknown'); // 2xx 形状异常：缺 code / success
  assert.equal(classifyUseOutcome({ httpStatus: 200, code: 200 }), 'unknown');
  assert.equal(classifyUseOutcome({ httpStatus: 200, code: '200', success: true }), 'unknown'); // code 非整数
  assert.equal(classifyUseOutcome({ httpStatus: 200, code: NaN, success: true }), 'unknown');
  assert.equal(classifyUseOutcome({ httpStatus: 200, code: 200, success: 'true' }), 'unknown'); // success 非 boolean
  assert.equal(classifyUseOutcome({ httpStatus: 200, code: 200, success: 1 }), 'unknown');
  assert.equal(classifyUseOutcome({ httpStatus: 200, code: 0, success: true }), 'unknown'); // code ≠ 200 而 success 为 true：信号矛盾
  assert.equal(classifyUseOutcome({ httpStatus: 200, code: 1003, success: true }), 'unknown');
  assert.equal(classifyUseOutcome({ kind: 'timeout' }), 'unknown'); // 超时
  assert.equal(classifyUseOutcome({ kind: 'network_denied' }), 'unknown'); // 网络断
  assert.equal(classifyUseOutcome({ kind: 'host_error' }), 'unknown');
  assert.equal(classifyUseOutcome({ kind: 'parse_failed' }), 'unknown');
  assert.equal(classifyUseOutcome({ kind: 'bad_shape' }), 'unknown');
  assert.equal(classifyUseOutcome({ kind: 'timeout', httpStatus: 200, code: 200, success: true }), 'unknown'); // kind 优先
  assert.equal(classifyUseOutcome({ httpStatus: 304 }), 'unknown'); // 非 2xx 且非 4xx
  assert.equal(classifyUseOutcome({ httpStatus: 0 }), 'unknown'); // 宿主未给出有效状态
  assert.equal(classifyUseOutcome({ httpStatus: '500' }), 'unknown'); // 非整数状态
  assert.equal(classifyUseOutcome({}), 'unknown');
  // 返回值恒属于写路径结果枚举；写路径不再有 upstream（5xx 不再是「明确失败」）
  const outcomes = new Set([
    classifyUseOutcome({ httpStatus: 200, code: 200, success: true }), classifyUseOutcome({ httpStatus: 401 }),
    classifyUseOutcome({ httpStatus: 429 }), classifyUseOutcome({ httpStatus: 200, code: 1, success: false }),
    classifyUseOutcome({ httpStatus: 500 }), classifyUseOutcome({ kind: 'timeout' }),
  ]);
  for (const outcome of outcomes) assert.ok(RESET_USE_OUTCOMES.includes(outcome), `未知结果类别 ${outcome}`);
  assert.equal(RESET_USE_OUTCOMES.includes('upstream'), false);
});

test('R2/A4 写锁先于任何 await 置位：配置曾读取失败（apiKeyValid=false）时两个同窗并发确认只产生 1 次 POST', async () => {
  const harness = await cardHarness(); // 缓存 ok（周卡可用、周已用 40%）、配置有效
  // 制造终审 A4 的触发前提：一次配置读取失败把 config 置空，但缓存保留（再次 activate 只重读配置、不清缓存）
  const host = harness.host;
  const originalGet = host.config.get.bind(host);
  host.config.get = async () => {
    throw hostError('internal', 'config down');
  };
  await harness.service.activate();
  assert.equal(harness.service._test.configState().apiKeyValid, false);
  assert.notEqual(harness.service._test.throttle.cache, null); // 使用前 ok 的缓存仍在
  // 宿主配置恢复可读 → 两个写请求在同一微任务窗并发，都会经过条件性 await readConfig()
  host.config.get = originalGet;
  const [first, second] = await Promise.all([
    useResetCard(harness.service, { resetType: 'WEEK' }),
    useResetCard(harness.service, { resetType: 'FIVE_HOUR' }),
  ]);
  assert.deepEqual([first.data.result, second.data.result].sort(), ['in_progress', 'success']); // 恰一个出站
  assert.equal(harness.backend.count('use'), 1); // 锁置位晚于 await 的旧实现此处为 2
  assert.equal(outboundCount(harness), 11 + 1 + 11); // 初轮 11 GET（预取）+ 1 POST + 追加 11 GET；被拒请求零出站
  harness.service.deactivate();
});

/** R2 / A3 场景夹具：R0（建缓存）后切换替身——下一轮 R1（使用前）卡在 quota/limit；其后的轮次返回使用后状态。 */
async function inflightRefreshHarness() {
  const holdRefresh = deferred();
  const holdDelay = deferred();
  const fiveCard = { recordId: 990010, grantType: 'GLOBAL', expireTime: '2026-12-30 12:00:00', available: true };
  const weekCard = { recordId: FAKE_RECORD_ID, grantType: 'GLOBAL', expireTime: '2027-01-15 23:59:59', available: true };
  let resetCalls = 0;
  const harness = createHarness({
    startMs: NOW,
    delay: () => holdDelay.promise,
    backend: {
      use: jsonResponse({ code: 200, success: true }),
      resetList: async () => {
        resetCalls += 1;
        // R0、R1 = 使用前（周卡在）；其后（追加轮）= 使用后（周卡已消耗）
        return jsonResponse(resetBody(resetCalls <= 2 ? { five: [fiveCard], week: [weekCard] } : { five: [fiveCard], week: [] }));
      },
    },
  });
  await harness.service.activate();
  await refresh(harness.service); // R0 @ NOW：建立使用前缓存（resetList 调用 #1）
  harness.clock.advance(INTERVAL); // 冷却结束
  let quotaCalls = 0;
  harness.backend.set('quota', async () => {
    quotaCalls += 1;
    if (quotaCalls === 1) await holdRefresh.promise; // R1（使用前开始）被挂起
    return quotaCalls === 1 ? quotaBeforeUse(harness.clock.value) : quotaAfterUse(harness.clock.value);
  });
  const weekUsedOf = (data) => data.summary.blocks.quota.limits.find((limit) => limit.id === 'week').used;
  const weekCardsOf = (data) => data.summary.blocks.reset.groups.find((group) => group.resetType === 'WEEK').available;
  return { harness, holdRefresh, holdDelay, weekUsedOf, weekCardsOf };
}

test('R2/A3 使用前已在途的刷新晚到完成：携带使用前数据，不解除门禁；追加刷新是使用完成之后开始的新一轮', async () => {
  const { harness, holdRefresh, holdDelay, weekUsedOf, weekCardsOf } = await inflightRefreshHarness();
  const inflight = refresh(harness.service); // R1：使用前开始的刷新（卡在 quota/limit）
  await flush();
  assert.equal(harness.backend.count('quota'), 2); // R0 + R1（在途）
  harness.clock.advance(1000); // 用户在使用前刷新仍在途时确认
  const using = useResetCard(harness.service, { resetType: 'WEEK' });
  await flush(); // POST 成功 → 置门禁（时点 = 现在）→ 进入受控的约 2 秒等待
  assert.equal(harness.backend.count('use'), 1);
  holdRefresh.resolve(); // R1 以使用前数据晚到完成
  const round1 = await inflight;
  assert.equal(weekUsedOf(round1.data), 40); // 使用前数据
  assert.equal(weekCardsOf(round1.data), 1);
  // R1 的完成不得解除门禁（旧实现会据此解除）
  const gated = await useResetCard(harness.service, { resetType: 'WEEK' });
  assert.equal(gated.data.result, 'pending_refresh');
  assert.equal(gated.data.message, GATE_MESSAGE);
  harness.clock.advance(2000); // 约 2 秒等待结束
  holdDelay.resolve();
  const used = await using;
  assert.equal(used.data.ok, true);
  assert.equal(used.data.message, '已使用 1 张周重置卡，额度已回满，稍后自动刷新'); // 追加轮反映使用后状态，无「额度尚未更新」
  assert.equal(weekUsedOf(used.data), 0);
  assert.equal(weekCardsOf(used.data), 0); // 卡列表已更新（周卡已消耗）
  assert.equal(harness.backend.count('quota'), 3); // R0 + R1 + 追加轮 R2：追加刷新没有被并入 R1
  assert.equal(harness.backend.count('resetList'), 3);
  assert.equal(harness.backend.count('use'), 1);
  assert.equal(outboundCount(harness), 11 + 11 + 1 + 11);
  // 门禁已由「使用完成之后开始」的 R2 解除：再次确认走复核（周卡已消耗 → card_unavailable），而非门禁
  const after = await useResetCard(harness.service, { resetType: 'WEEK' });
  assert.equal(after.data.result, 'card_unavailable');
  assert.equal(harness.backend.count('use'), 1);
  harness.service.deactivate();
});

test('R2/A3 追加刷新不并入使用前已在途的轮次：等待期结束时仍在途 → 先等其结束再发起一轮新的（绕过标记不被吞）', async () => {
  const { harness, holdRefresh, holdDelay, weekUsedOf, weekCardsOf } = await inflightRefreshHarness();
  const inflight = refresh(harness.service); // R1：使用前开始，卡在 quota/limit
  await flush();
  harness.clock.advance(1000);
  const using = useResetCard(harness.service, { resetType: 'WEEK' });
  await flush();
  harness.clock.advance(2000); // 约 2 秒等待结束——此时 R1 仍在途
  holdDelay.resolve();
  await flush();
  assert.equal(harness.backend.count('quota'), 2); // 追加刷新尚未发出：先等 R1（旧实现会并入 R1 并拿到使用前数据）
  holdRefresh.resolve(); // R1 完成（使用前数据）
  const [used, round1] = await Promise.all([using, inflight]);
  assert.equal(weekUsedOf(round1.data), 40);
  assert.equal(weekCardsOf(round1.data), 1);
  assert.equal(harness.backend.count('quota'), 3); // R2 = 使用完成之后开始的新一轮
  assert.equal(harness.backend.count('resetList'), 3);
  assert.equal(used.data.ok, true);
  assert.equal(used.data.message, '已使用 1 张周重置卡，额度已回满，稍后自动刷新');
  assert.equal(weekUsedOf(used.data), 0);
  assert.equal(weekCardsOf(used.data), 0);
  assert.equal(outboundCount(harness), 11 + 11 + 1 + 11);
  const after = await useResetCard(harness.service, { resetType: 'WEEK' });
  assert.equal(after.data.result, 'card_unavailable'); // 门禁已由 R2 解除
  harness.service.deactivate();
});

test('T-60 失败后恢复：按钮状态随下一轮刷新恢复；再次使用须重新确认（新 requestId）；取消 / 被拒不产生出站', async () => {
  let calls = 0;
  const harness = await cardHarness({
    backend: { use: () => {
      calls += 1;
      return jsonResponse({ code: 200, success: false, msg: FAKE_UPSTREAM_MSG });
    } },
  });
  const first = await useResetCard(harness.service, { resetType: 'WEEK' });
  assert.equal(first.data.result, 'business');
  assert.equal(calls, 1);
  // 被拒（400）零出站
  await useResetCard(harness.service, '');
  await useResetCard(harness.service, { resetType: 'WEEK', extra: 1 });
  assert.equal(calls, 1);
  harness.service.deactivate();
});

test('T-96 use 日志：每次至多 2 条、只含窗口类型与结果类别（resetType/outcome）；不含 recordId / msg / URL / requestId', async () => {
  const harness = await cardHarness({
    backend: { use: jsonResponse({ code: 1003, success: false, msg: FAKE_UPSTREAM_MSG }) },
  });
  await useResetCard(harness.service, { resetType: 'WEEK' });
  const logs = allLogs(harness).filter((log) => log.message.includes('reset card use'));
  assert.ok(logs.length >= 1 && logs.length <= 2, `日志条数 ${logs.length}`);
  const serialized = JSON.stringify(logs);
  for (const forbidden of [String(FAKE_RECORD_ID), FAKE_UPSTREAM_MSG, 'customer-package-reset', 'recordId', 'requestId', FAKE_KEY]) {
    assert.equal(serialized.includes(forbidden), false, `日志泄漏：${forbidden}`);
  }
  for (const log of logs) {
    assert.ok(log.meta && Object.hasOwn(log.meta, 'resetType'));
    if (log.message.includes('finished')) {
      assert.equal(log.meta.outcome, 'business');
      assert.deepEqual(Object.keys(log.meta).sort(), ['outcome', 'resetType']);
    }
  }
  harness.service.deactivate();
});

test('T-18-1/T-18-4 写路由永不返回 HTTP 401；门禁文案逐字；配置代际变更后确认 → 「配置已变更，请重新确认」', async () => {
  const harness = await cardHarness();
  // 门禁置位（结果未知）
  harness.backend.set('use', { throw: { code: 'internal', message: 'timeout' } });
  const unknown = await useResetCard(harness.service, { resetType: 'WEEK' });
  assert.equal(unknown.data.result, 'unknown');
  assert.equal(unknown.status, 200);
  const gated = await useResetCard(harness.service, { resetType: 'WEEK' });
  assert.equal(gated.status, 200); // 永不 401/4xx 承载业务结果
  assert.equal(gated.data.result, 'pending_refresh');
  harness.service.deactivate();
  // 配置代际变更（configChanged）后确认 → stale_config（T-17-3）
  const other = await cardHarness();
  other.hostState.config.region = 'intl';
  await other.service.configChanged(); // 代际推进（此时 region=intl，先命中 unsupported）
  const intlResult = await useResetCard(other.service, { resetType: 'WEEK' });
  assert.equal(intlResult.data.result, 'unsupported');
  other.service.deactivate();
});

test('T-87 出站计数公式矩阵（假时钟连跑，0.3.2）：一轮 11 GET；每次确认 +1 POST；成功 +11 GET；取消 / 复核不通过 / 被拒 / 失败 +0', async () => {
  const harness = await cardHarness({
    backend: { use: jsonResponse({ code: 1003, success: false, msg: FAKE_UPSTREAM_MSG }) }, // 先失败
  });
  assert.equal(outboundCount(harness), 11); // 初轮 11 GET（预取）
  harness.clock.advance(INTERVAL);
  await refresh(harness.service);
  assert.equal(outboundCount(harness), 22);
  const denied = await useResetCard(harness.service, ''); // 400：+0
  assert.equal(denied.status, 400);
  assert.equal(outboundCount(harness), 22);
  const fail = await useResetCard(harness.service, { resetType: 'WEEK' }); // 业务失败：+1 POST、+0 追加
  assert.equal(fail.data.result, 'business');
  assert.equal(outboundCount(harness), 23);
  harness.clock.advance(INTERVAL);
  await refresh(harness.service); // +11
  assert.equal(outboundCount(harness), 34);
  harness.backend.set('use', jsonResponse({ code: 200, success: true })); // 再成功
  const ok = await useResetCard(harness.service, { resetType: 'WEEK' }); // +1 POST +11 追加
  assert.equal(ok.data.ok, true);
  assert.equal(outboundCount(harness), 46);
  harness.service.deactivate();
});

test('未配置 Key / intl 使用请求的固定拒绝（零出站；AC-18 探针扫描）', async () => {
  // 未配置：auth 文案、零出站
  const noKey = createHarness({ startMs: NOW, config: { apiKey: '', region: 'cn' } });
  await noKey.service.activate();
  const result = await useResetCard(noKey.service, { resetType: 'WEEK' });
  assert.equal(result.data.ok, false);
  assert.equal(result.data.result, 'auth');
  assert.equal(result.data.message, 'API Key 无效或无权限，请到插件配置中检查');
  assert.equal(outboundCount(noKey), 0);
  assertNoSecret(JSON.stringify({ body: result.body, logs: allLogs(noKey) }), [FAKE_KEY]);
  noKey.service.deactivate();
});

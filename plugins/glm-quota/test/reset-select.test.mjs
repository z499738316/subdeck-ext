/* 重置卡自选与写路由 recordId 校验（0.3.0 / AC-24 / AC-25 / A-26 / A-29）：
 * cards[] 升序与 expiringSoon、card = cards[0]；写路由 { resetType, recordId? }：
 * 缺省 = 最早可用卡（0.2.x）、传值须命中当前缓存该组 cards[] 且可用（否则零出站 card_unavailable）、
 * 格式非法（非安全整数 / 负数 / 超长串 / 非数字串 / 嵌套）→ 400 固定错误体零出站；
 * 与门禁 / 互斥 / requestId 幂等完全正交，且不记录 recordId 日志。
 * use 路径一律替身（进程内智谱替身），零外网。
 */
import assert from 'node:assert/strict';
import test from 'node:test';
import {
  FAKE_KEY,
  allLogs,
  assertNoSecret,
  createHarness,
  jsonResponse,
  refresh,
  resetBody,
  useResetCard,
} from './helpers.mjs';

const NOW = Date.UTC(2026, 11, 22, 8, 0, 0); // 上海 2026-12-22 16:00
const INTERVAL = 15_000;
const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const CARD_UNAVAILABLE = '指定的重置卡不可用，请刷新后重试';

/** 合成卡夹具（明显假 recordId；时间相对假时钟 NOW = 上海 2026-12-22 16:00）。 */
const card = (recordId, expireTime, extra = {}) => ({
  recordId, grantType: 'GLOBAL', expireTime, available: true, ...extra,
});

/** 建 harness 并完成一轮刷新建立缓存（复核依据）。 */
async function cachedHarness({ five = [], week = [], quota } = {}) {
  const harness = createHarness({
    startMs: NOW,
    backend: {
      quota: quota ? jsonResponse(quota) : undefined,
      resetList: jsonResponse(resetBody({ five, week, lastWeekResetTime: '2026-06-01 10:00:00' })),
    },
  });
  await harness.service.activate();
  const first = await refresh(harness.service);
  assert.equal(first.status, 200);
  return harness;
}

test('RSel-1 cards[] 输出（A-26）：可用卡按到期升序（并列稳定）、最小字段集 + expiringSoon（≤24h 含边界）、card = cards[0]', async () => {
  const five = [
    card(990003, '2026-12-23 16:00:01'), // 距过期 24h + 1s → 非即将过期
    card(990001, '2026-12-23 12:00:00'), // 20h → 即将过期
    card(990007, '2026-12-23 16:00:00'), // 恰 24h → 即将过期（≤24h）；与 990002 并列，保持原始先后
    card(990002, '2026-12-23 16:00:00'), // 恰 24h → 即将过期；并列在后
    card(990004, '2026-12-22 15:59:59'), // 已过期（now 前 1 秒）→ 过滤
    card(990005, '2026-12-30 12:00:00', { available: false }), // 不可用 → 过滤
    card(990006, '2026-12-26 12:00:00', { grantType: 'WEIRD' }), // 未知 grantType → 不可用 → 过滤
  ];
  const week = [card(990010, '2027-01-15 23:59:59')];
  const harness = await cachedHarness({ five, week });
  const { data } = await refresh(harness.service);
  const groups = data.summary.blocks.reset.groups;
  const fiveGroup = groups.find((group) => group.resetType === 'FIVE_HOUR');
  const weekGroup = groups.find((group) => group.resetType === 'WEEK');
  assert.equal(fiveGroup.available, 4);
  assert.deepEqual(fiveGroup.cards.map((item) => item.recordId), [990001, 990007, 990002, 990003]); // 升序 + 稳定
  assert.deepEqual(fiveGroup.cards.map((item) => item.expiringSoon), [true, true, true, false]);
  assert.deepEqual(fiveGroup.cards.map((item) => item.expireText), ['12-23 12:00', '12-23 16:00', '12-23 16:00', '12-23 16:00']);
  for (const item of fiveGroup.cards) {
    assert.deepEqual(Object.keys(item).sort(), ['expireText', 'expiringSoon', 'grantType', 'recordId']);
    assert.equal(item.grantType, 'GLOBAL');
  }
  // 保留兼容字段 card = cards[0]（最小集，无 expiringSoon）
  assert.deepEqual(fiveGroup.card, { recordId: 990001, grantType: 'GLOBAL', expireText: '12-23 12:00' });
  assert.deepEqual(fiveGroup.nextExpire, { text: '12-23 12:00', raw: '2026-12-23 12:00:00', expiringSoon: true });
  // 周组单卡：升序不适用、expiringSoon=false
  assert.equal(weekGroup.cards.length, 1);
  assert.deepEqual(weekGroup.cards[0].recordId, 990010);
  assert.equal(weekGroup.cards[0].expiringSoon, false);
  assert.deepEqual(weekGroup.card, { recordId: 990010, grantType: 'GLOBAL', expireText: '01-15 23:59' });
  // 原始 expireTime 键不投影（仅 nextExpire.raw 派生值；不出现 expireTime 键名）
  assert.equal(JSON.stringify(data).includes('"expireTime"'), false);
  // 空组：cards 为空数组、card null
  const emptyHarness = await cachedHarness();
  const emptyGroups = (await refresh(emptyHarness.service)).data.summary.blocks.reset.groups;
  for (const group of emptyGroups) {
    assert.deepEqual(group.cards, []);
    assert.equal(group.card, null);
  }
  harness.service.deactivate();
  emptyHarness.service.deactivate();
});

test('RSel-2 写路由指定 recordId：上游用 body 恰五字段且 recordId/grantType 取缓存；缺省 = 最早可用卡（0.2.x 兼容）', async () => {
  const five = [
    card(990001, '2026-12-23 12:00:00'),
    card(990002, '2026-12-28 12:00:00'), // 较晚过期
  ];
  // 指定第 2 张（较晚过期）→ 出站使用所选卡
  const selected = await cachedHarness({ five });
  const beforeSelected = selected.backend.calls.length;
  const res1 = await useResetCard(selected.service, { resetType: 'FIVE_HOUR', recordId: 990002 });
  assert.equal(res1.status, 200);
  assert.equal(res1.data.result, 'success');
  const useCalls = selected.backend.calls.slice(beforeSelected).filter((call) => call.method === 'POST');
  assert.equal(useCalls.length, 1);
  const body1 = JSON.parse(useCalls[0].body);
  assert.deepEqual(Object.keys(body1).sort(), ['grantType', 'recordId', 'requestId', 'resetType', 'targetType']);
  assert.equal(body1.targetType, 'PERSONAL');
  assert.equal(body1.resetType, 'FIVE_HOUR');
  assert.equal(body1.recordId, 990002); // 所选卡（不是 cards[0]）
  assert.equal(body1.grantType, 'GLOBAL'); // 取缓存，不信页面
  assert.match(body1.requestId, UUID_PATTERN);
  assert.equal(selected.backend.count('use'), 1);
  // 日志不含 recordId（T-27 脱敏）
  const logsText = JSON.stringify(allLogs(selected));
  assert.equal(logsText.includes('990002'), false);
  assert.equal(logsText.includes('990001'), false);
  assertNoSecret(res1.data, [FAKE_KEY]);
  selected.service.deactivate();

  // 缺省 recordId → 最早过期卡（cards[0]）
  const auto = await cachedHarness({ five });
  const res2 = await useResetCard(auto.service, { resetType: 'FIVE_HOUR' });
  assert.equal(res2.data.result, 'success');
  const autoUse = auto.backend.calls.find((call) => call.method === 'POST');
  const body2 = JSON.parse(autoUse.body);
  assert.deepEqual(Object.keys(body2).sort(), ['grantType', 'recordId', 'requestId', 'resetType', 'targetType']);
  assert.equal(body2.recordId, 990001);
  assert.equal(auto.backend.count('use'), 1);
  auto.service.deactivate();
});

test('RSel-3 recordId 格式校验：非安全整数 / 负数 / 超长 / 非数字串 / 嵌套 / null → 400 固定错误体、零出站、不回显入参', async () => {
  const harness = await cachedHarness({ five: [card(990001, '2026-12-23 12:00:00')] });
  const before = harness.backend.calls.length;
  const illegalIds = [
    -1, -990001, 1.5, 0.1, 9007199254740992, 1e30, // 负数 / 小数 / 超安全整数
    '1234567890123456789', // 19 位（超 ^\d{1,18}$）
    '-1', '12a', ' 990001', '990001 ', '990001\n', '0x10', '', '  ', // 非数字串 / 空白
    null, true, false, [990001], { id: 990001 }, [], {}, // 非标量
  ];
  for (const recordId of illegalIds) {
    const response = await useResetCard(harness.service, { resetType: 'FIVE_HOUR', recordId });
    assert.equal(response.status, 400, `recordId ${JSON.stringify(recordId)} 应 400`);
    assert.deepEqual(response.data.error, { code: 'bad_request', message: '请求参数无效' });
    assert.equal(JSON.stringify(response.data).includes('990001'), false); // 不回显入参 / recordId
  }
  // 原始 body 中数字形态非 JSON 合法值 / NaN 等也不会进入出站
  for (const raw of [
    '{"resetType":"FIVE_HOUR","recordId":-0.5}',
    '{"resetType":"FIVE_HOUR","recordId":1e400}', // 解析为 Infinity → 非安全整数
    '{"resetType":"FIVE_HOUR","recordId":-9007199254740991}',
    '{"resetType":"FIVE_HOUR","recordId":"12345678901234567890"}',
    '{"resetType":"FIVE_HOUR","recordId":{"nested":990001}}',
    '{"resetType":"FIVE_HOUR","recordId":null}',
  ]) {
    const response = await useResetCard(harness.service, raw);
    assert.equal(response.status, 400, raw);
    assert.deepEqual(response.data.error, { code: 'bad_request', message: '请求参数无效' });
  }
  assert.equal(harness.backend.count('use'), 0); // 零出站
  assert.equal(harness.backend.calls.length, before);
  // 未消耗锁 / 未置门禁：随后的合法请求正常成功
  const ok = await useResetCard(harness.service, { resetType: 'FIVE_HOUR', recordId: 990001 });
  assert.equal(ok.data.result, 'success');
  assert.equal(harness.backend.count('use'), 1);
  harness.service.deactivate();
});

test('RSel-4 recordId 不可用（不在缓存 / 属另一组 / 已过滤 / 缓存 stale / 极大安全整数）→ card_unavailable 零出站，不置门禁不改互斥', async () => {
  const five = [card(990001, '2026-12-23 12:00:00'), card(990002, '2026-12-28 12:00:00')];
  const week = [card(990010, '2027-01-15 23:59:59')];
  const seven = await cachedHarness({ five, week });
  const baseline = seven.backend.calls.length;
  const unavailable = [
    990010, // 属周组，不在五小时组 cards[]
    '990010',
    999999, // 不在缓存
    990004, // 已过期（被 A-15 过滤，不在 cards[]）
    9007199254740991, // 合法安全整数但不在缓存
    '123456789012345678', // 合法数字串但不在缓存
  ];
  for (const recordId of unavailable) {
    const response = await useResetCard(seven.service, { resetType: 'FIVE_HOUR', recordId });
    assert.equal(response.status, 200, `recordId ${JSON.stringify(recordId)}`);
    assert.deepEqual(response.data, { ok: false, result: 'card_unavailable', message: CARD_UNAVAILABLE });
  }
  assert.equal(seven.backend.count('use'), 0);
  assert.equal(seven.backend.calls.length, baseline); // 全部零出站
  // 未被拒绝置门禁、锁已释放：随后指定有效第 2 张卡成功
  const ok = await useResetCard(seven.service, { resetType: 'FIVE_HOUR', recordId: 990002 });
  assert.equal(ok.data.result, 'success');
  assert.equal(seven.backend.count('use'), 1);
  const sent = JSON.parse(seven.backend.calls.find((call) => call.method === 'POST').body);
  assert.equal(sent.recordId, 990002);
  seven.service.deactivate();

  // 缓存 stale（重置卡列表刷新失败保留旧组）→ 一律 card_unavailable、零出站
  const stale = await cachedHarness({ five, week });
  stale.backend.set('resetList', { status: 500, body: { msg: 'down' } });
  stale.clock.advance(INTERVAL);
  const failed = await refresh(stale.service);
  assert.equal(failed.status, 200);
  assert.equal(failed.data.summary.blocks.reset.stale, true);
  const before = stale.backend.calls.length;
  for (const recordId of [990001, 990002, undefined]) {
    const payload = recordId === undefined ? { resetType: 'FIVE_HOUR' } : { resetType: 'FIVE_HOUR', recordId };
    const response = await useResetCard(stale.service, payload);
    assert.equal(response.status, 200);
    assert.deepEqual(response.data, { ok: false, result: 'card_unavailable', message: CARD_UNAVAILABLE });
  }
  assert.equal(stale.backend.count('use'), 0);
  assert.equal(stale.backend.calls.length, before);
  stale.service.deactivate();
});

test('RSel-5 与门禁 / 幂等正交：结果未知置门禁后 recordId 请求仍为 pending_refresh；缓存 recordId 数字 / 字符串按 String 命中并以缓存原值出站', async () => {
  // ① 未知结果 → 门禁优先于 recordId 复核（零出站）
  let useCount = 0;
  const gated = await cachedHarness({ five: [card(990001, '2026-12-23 12:00:00'), card(990002, '2026-12-28 12:00:00')], week: [card(990010, '2027-01-15 23:59:59')] });
  gated.backend.set('use', () => {
    useCount += 1;
    return { status: 500, body: { code: 500 } };
  });
  const unknown = await useResetCard(gated.service, { resetType: 'FIVE_HOUR', recordId: 990002 });
  assert.equal(unknown.data.result, 'unknown');
  assert.equal(useCount, 1);
  const blocked = await useResetCard(gated.service, { resetType: 'FIVE_HOUR', recordId: 999999 });
  assert.equal(blocked.status, 200);
  assert.equal(blocked.data.result, 'pending_refresh'); // 门禁先于 card_unavailable
  assert.equal(useCount, 1); // 零出站
  // 刷新解除门禁（开始于使用完成之后的轮次）
  gated.backend.set('resetList', jsonResponse(resetBody({ five: [card(990001, '2026-12-23 12:00:00'), card(990002, '2026-12-28 12:00:00')], week: [card(990010, '2027-01-15 23:59:59')] })));
  gated.clock.advance(INTERVAL);
  await refresh(gated.service);
  const stillBad = await useResetCard(gated.service, { resetType: 'FIVE_HOUR', recordId: 999999 });
  assert.equal(stillBad.data.result, 'card_unavailable'); // 门禁解除后回到 recordId 校验
  assert.equal(useCount, 1);
  gated.backend.set('use', jsonResponse({ code: 200, success: true }));
  const allowed = await useResetCard(gated.service, { resetType: 'FIVE_HOUR', recordId: 990002 });
  assert.equal(allowed.data.result, 'success');
  assert.equal(gated.backend.count('use'), 2); // 1 次未知 + 1 次成功（每次请求只发 1 次，无重试）
  gated.service.deactivate();

  // ② 缓存 recordId = 数字，请求传等值数字串 → 命中，出站取缓存原值（数字）
  const numCache = await cachedHarness({ five: [card(990002, '2026-12-28 12:00:00')] });
  const numRes = await useResetCard(numCache.service, { resetType: 'FIVE_HOUR', recordId: '990002' });
  assert.equal(numRes.data.result, 'success');
  const numBody = JSON.parse(numCache.backend.calls.find((call) => call.method === 'POST').body);
  assert.equal(numBody.recordId, 990002);
  assert.equal(typeof numBody.recordId, 'number');
  numCache.service.deactivate();

  // ③ 缓存 recordId = 数字串（16 位，等值数字为安全整数），请求传数字 → 命中，出站取缓存原值（字符串）
  const strCache = await cachedHarness({ five: [card('1234567890123456', '2026-12-28 12:00:00')] });
  const strRes = await useResetCard(strCache.service, { resetType: 'FIVE_HOUR', recordId: 1234567890123456 });
  assert.equal(strRes.data.result, 'success');
  const strBody = JSON.parse(strCache.backend.calls.find((call) => call.method === 'POST').body);
  assert.equal(strBody.recordId, '1234567890123456');
  assert.equal(typeof strBody.recordId, 'string');
  strCache.service.deactivate();
});


test('RSel-6 cards[] 去重（T-33-3）：规范键 String(recordId) 去重（含 number/string 跨类型与矛盾记录），available = 去重后张数；选择任一方式只消耗一张', async () => {
  const five = [
    card(990001, '2026-12-23 12:00:00'), // number 先出现 → 保留
    { recordId: '990001', grantType: 'GLOBAL', expireTime: '2026-12-22 16:00:05', available: true }, // 跨类型同标识、更早过期 → 丢弃
    { recordId: '990002', grantType: 'GLOBAL', expireTime: '2026-12-24 12:00:00', available: true }, // string 先出现 → 保留
    card(990002, '2026-12-22 16:00:05'), // number 同标识、更早过期 → 丢弃
    card(990003, '2026-12-25 12:00:00'),
    { recordId: 990003, grantType: 'GLOBAL', expireTime: '2026-12-26 12:00:00', available: true }, // 同类型重复 → 丢弃
  ];
  const harness = await cachedHarness({ five });
  const { data } = await refresh(harness.service);
  const group = data.summary.blocks.reset.groups.find((item) => item.resetType === 'FIVE_HOUR');
  assert.equal(group.available, 3); // 去重后张数（原 6 条）
  assert.deepEqual(group.cards.map((item) => item.recordId), [990001, '990002', 990003]);
  assert.deepEqual(group.cards.map((item) => typeof item.recordId), ['number', 'string', 'number']);
  assert.deepEqual(group.cards.map((item) => item.expireText), ['12-23 12:00', '12-24 12:00', '12-25 12:00']);
  assert.deepEqual(group.card, { recordId: 990001, grantType: 'GLOBAL', expireText: '12-23 12:00' });
  // 选 number 990002 → String 规范键命中缓存中的 string '990002'，出站取缓存原值（string）
  const res = await useResetCard(harness.service, { resetType: 'FIVE_HOUR', recordId: 990002 });
  assert.equal(res.data.result, 'success');
  const useCalls = harness.backend.calls.filter((call) => call.method === 'POST');
  assert.equal(useCalls.length, 1);
  assert.equal(JSON.parse(useCalls[0].body).recordId, '990002');
  assert.equal(harness.backend.count('use'), 1);
  harness.service.deactivate();
});

test('RSel-7 确认时按当前时刻复查过期（T-32-5）：缓存仍可用但确认前过期 → card_unavailable 零出站；未过期卡正常成功', async () => {
  // NOW = 上海 16:00:00：990001 于 16:00:20 过期（≤24h → 即将过期）；990002 次日过期
  const five = [
    card(990001, '2026-12-22 16:00:20'),
    card(990002, '2026-12-23 12:00:00'),
  ];
  const harness = await cachedHarness({ five });
  const view = (await refresh(harness.service)).data.summary.blocks.reset.groups.find((item) => item.resetType === 'FIVE_HOUR');
  assert.equal(view.cards[0].expiringSoon, true);
  const before = harness.backend.calls.length;
  // 推进 20 秒：990001 过期（缓存未更新，仍展示为可用）
  harness.clock.advance(20_000);
  for (const payload of [
    { resetType: 'FIVE_HOUR', recordId: 990001 },
    { resetType: 'FIVE_HOUR' }, // 缺省自动选出的 cards[0] 同样按当前时刻复查 → 已过期
  ]) {
    const res = await useResetCard(harness.service, payload);
    assert.equal(res.status, 200);
    assert.deepEqual(res.data, { ok: false, result: 'card_unavailable', message: CARD_UNAVAILABLE });
  }
  assert.equal(harness.backend.count('use'), 0);
  assert.equal(harness.backend.calls.length, before); // 零出站
  // 未过期的 990002 可正常使用
  const ok = await useResetCard(harness.service, { resetType: 'FIVE_HOUR', recordId: 990002 });
  assert.equal(ok.data.result, 'success');
  assert.equal(harness.backend.count('use'), 1);
  assert.equal(JSON.parse(harness.backend.calls.find((call) => call.method === 'POST').body).recordId, 990002);
  harness.service.deactivate();
});

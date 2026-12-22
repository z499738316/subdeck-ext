/* 归一化纯函数单测：T-06（A-4 窗口识别）、T-07（A-1 口径换算）、T-08（A-2 三档）、T-10/T-11（MCP、A-3）、
 * T-12（A-12 档位）、T-13（脏数据）+ T-06 响应信任边界（原型污染、越界、限长）。
 * fixture 形态依据见 test/helpers.mjs 头注释（社区参考实现对字段读取方式的佐证 + 00 所述命名的兼容形态）。
 */
import assert from 'node:assert/strict';
import test from 'node:test';
import {
  changePercentageDirection,
  extractExpiry,
  friendlyLevel,
  identifyLimitWindow,
  normalizeLimits,
  normalizeModelUsageResponse,
  normalizeQuotaLimitResponse,
  normalizeToolUsageResponse,
  quotaStateOf,
  resolveMcpAmounts,
  windowOfTokenLimit,
} from '../src/normalize.js';

const NOW = Date.UTC(2026, 11, 22, 8, 0, 0);
const HOUR = 3_600_000;
const DAY = 86_400_000;

// 默认（参考实现佐证）形态：5 小时与周同为 TOKENS_LIMIT，靠 unit 区分。
const FIVE = { type: 'TOKENS_LIMIT', unit: 1, percentage: 12.7, number: 1_200_000, nextResetTime: NOW + 2 * HOUR };
const WEEK = { type: 'TOKENS_LIMIT', unit: 2, percentage: 40, number: 40_000_000, nextResetTime: NOW + 3 * DAY };
// 兼容形态：00-request 所述命名。
const WEEK_NAMED = { type: 'Token usage(Weekly)', percentage: 40, number: 400, nextResetTime: NOW + 3 * DAY };
const MCP = {
  type: 'TIME_LIMIT',
  percentage: 5,
  currentValue: 5,
  usage: 100,
  usageDetails: [
    { modelCode: 'search-prime', usage: 3 },
    { modelCode: 'web-reader', usage: 2 },
  ],
};

function quotaResponse(limits, level = 'pro') {
  return { data: { level, limits } };
}

const byId = (limits) => Object.fromEntries(limits.map((limit) => [limit.id, limit]));

test('T-06 A-4 窗口识别第一步：type 精确命名 → mcp / week / token；未知 / 非字符串忽略', () => {
  assert.equal(identifyLimitWindow('TIME_LIMIT'), 'mcp');
  assert.equal(identifyLimitWindow('Token usage(Weekly)'), 'week');
  assert.equal(identifyLimitWindow('TOKENS_LIMIT'), 'token'); // 5 小时与周同为该 type，待细分
  assert.equal(identifyLimitWindow(' TOKENS_LIMIT '), 'token'); // 首尾空白容错
  assert.equal(identifyLimitWindow('tokens_limit'), null); // 不做模糊匹配，避免误判
  assert.equal(identifyLimitWindow('UNKNOWN_TYPE'), null);
  assert.equal(identifyLimitWindow(123), null);
  assert.equal(identifyLimitWindow(null), null);
});

test('T-06 A-4 窗口识别第二步：TOKENS_LIMIT 按重置时间窗口长度细分（unit 表为空时的启发式）', () => {
  assert.equal(windowOfTokenLimit(FIVE, NOW), '5h'); // 2 小时后重置
  assert.equal(windowOfTokenLimit(WEEK, NOW), 'week'); // 3 天后重置
  assert.equal(windowOfTokenLimit({ type: 'TOKENS_LIMIT', nextResetTime: NOW + 5 * HOUR }, NOW), '5h'); // 5 小时边界内
  assert.equal(windowOfTokenLimit({ type: 'TOKENS_LIMIT', nextResetTime: NOW + 6 * HOUR }, NOW), '5h'); // 余量边界
  assert.equal(windowOfTokenLimit({ type: 'TOKENS_LIMIT', nextResetTime: NOW + 6 * HOUR + 1 }, NOW), 'week');
  assert.equal(windowOfTokenLimit({ type: 'TOKENS_LIMIT', nextResetTime: NOW + 8 * DAY }, NOW), 'week');
  // 无 / 不可信的重置时间：兜底 5 小时（不猜测）
  assert.equal(windowOfTokenLimit({ type: 'TOKENS_LIMIT' }, NOW), '5h');
  assert.equal(windowOfTokenLimit({ type: 'TOKENS_LIMIT', nextResetTime: NOW + 30 * DAY }, NOW), '5h');
  assert.equal(windowOfTokenLimit({ type: 'TOKENS_LIMIT', nextResetTime: 'abc' }, NOW), '5h');
});

test('T-06 A-4 归属互不串：默认形态（两条 TOKENS_LIMIT）与兼容命名形态，顺序打乱后 5h / 周 / MCP 各归其主（输出同序）', () => {
  const fiveId = '5h';
  const weekId = 'week';
  const cases = [
    [[FIVE, WEEK, MCP], [fiveId, weekId, 'mcp']],
    [[MCP, FIVE, WEEK], ['mcp', fiveId, weekId]],
    [[WEEK, MCP, FIVE], [weekId, 'mcp', fiveId]],
    [[WEEK_NAMED, FIVE, MCP], [weekId, fiveId, 'mcp']], // 兼容命名
    [[FIVE, WEEK_NAMED, MCP], [fiveId, weekId, 'mcp']],
    [[FIVE, WEEK, MCP, { type: 'FUTURE_TYPE', percentage: 1 }], [fiveId, weekId, 'mcp']], // 未知项忽略
  ];
  for (const [order, expectedIds] of cases) {
    const { limits } = normalizeQuotaLimitResponse(quotaResponse(order), NOW);
    assert.deepEqual(limits.map((limit) => limit.id), expectedIds);
    const map = byId(limits);
    assert.equal(map['5h'].used, 12.7);
    assert.equal(map.week.used, 40);
    assert.equal(map.mcp.used, 5);
    assert.equal(map['5h'].nextResetAt, NOW + 2 * HOUR);
    assert.equal(map.week.nextResetAt, NOW + 3 * DAY);
  }
});

test('T-06 周窗口临近重置（两条 TOKENS_LIMIT 都在 5 小时内重置）：跨条目校正——重置更远的一条判为周', () => {
  const nearWeek = { type: 'TOKENS_LIMIT', unit: 2, percentage: 70, nextResetTime: NOW + 4 * HOUR };
  for (const order of [[FIVE, nearWeek], [nearWeek, FIVE]]) {
    const limits = normalizeLimits(order, NOW);
    assert.deepEqual(limits.map((limit) => limit.id), order.map((item) => (item === FIVE ? '5h' : 'week')));
    assert.equal(byId(limits).week.used, 70);
    assert.equal(byId(limits)['5h'].used, 12.7);
  }
  // 反向：两条都被判为周（如 5 小时窗口刚重置、下次重置被判得很远）时，更近的一条判为 5 小时
  const odd = normalizeLimits([{ ...WEEK }, { ...WEEK, percentage: 1, nextResetTime: NOW + 2 * DAY }], NOW);
  assert.deepEqual(odd.map((limit) => limit.id), ['week', '5h']);
});

test('T-06 同窗口重复条目：带重置时间者优先，其余忽略，不重复、不串位', () => {
  const limits = normalizeLimits([{ ...FIVE }, { ...FIVE, percentage: 99 }, WEEK, MCP], NOW);
  assert.equal(limits.filter((limit) => limit.id === '5h').length, 1);
  assert.equal(byId(limits)['5h'].used, 12.7);
  const preferReset = normalizeLimits([{ type: 'TOKENS_LIMIT', percentage: 50 }, FIVE], NOW);
  assert.equal(byId(preferReset)['5h'].nextResetAt, NOW + 2 * HOUR);
});

test('T-07 A-1 口径换算集中在 changePercentageDirection：剩余 = 100 − 已用，保留 1 位小数', () => {
  assert.deepEqual(changePercentageDirection(0), { used: 0, remaining: 100 });
  assert.deepEqual(changePercentageDirection(100), { used: 100, remaining: 0 });
  assert.deepEqual(changePercentageDirection(12.7), { used: 12.7, remaining: 87.3 });
  assert.deepEqual(changePercentageDirection(12.34), { used: 12.3, remaining: 87.7 }); // 100 − 12.34 = 87.66 → 87.7
  assert.deepEqual(changePercentageDirection(37.45), { used: 37.5, remaining: 62.6 }); // 四舍五入到 1 位（100 − 37.45 = 62.55 → 62.6）
  assert.deepEqual(changePercentageDirection(-0), { used: 0, remaining: 100 }); // 无 -0
  for (const bad of [-1, 100.5, 1e308, NaN, Infinity, 'abc', null, undefined, {}, []]) {
    assert.deepEqual(changePercentageDirection(bad), { used: null, remaining: null }, `输入 ${String(bad)}`);
  }
  assert.deepEqual(changePercentageDirection('12.5'), { used: 12.5, remaining: 87.5 }); // 数字字符串只在已声明字段做一次严格转换
});

test('T-08 A-2 状态三档边界（按四舍五入到 1 位后的剩余值判定）', () => {
  const label = (remaining) => quotaStateOf(remaining).label;
  assert.equal(label(100), '正常'); // 剩余 100 = 已用 0，也是正常
  assert.equal(label(20), '正常');
  assert.equal(label(19.99), '正常'); // round1(19.99) = 20.0，与页面显示一致
  assert.equal(label(19.9), '警告');
  assert.equal(label(10), '警告');
  assert.equal(label(9.99), '警告'); // round1(9.99) = 10.0
  assert.equal(label(9.9), '危险');
  assert.equal(label(0.1), '危险');
  assert.equal(label(0), '已耗尽');
  assert.deepEqual(quotaStateOf(null), { key: null, label: null });
  assert.deepEqual(quotaStateOf(NaN), { key: null, label: null });
  const state = (used) => quotaStateOf(changePercentageDirection(used).remaining).label;
  assert.equal(state(0.1), '正常');
  assert.equal(state(80.1), '警告');
  assert.equal(state(90.1), '危险');
  assert.equal(state(99.9), '危险');
  assert.equal(state(99.96), '已耗尽'); // 剩余 round1(0.04) = 0.0
  assert.equal(state(100), '已耗尽');
});

test('T-10 MCP TIME_LIMIT：currentValue / usage = 已用量 / 总量（参考实现佐证，集中 resolveMcpAmounts）；usageDetails 为 { modelCode, usage }', () => {
  assert.deepEqual(resolveMcpAmounts(MCP), { usedAmount: 5, total: 100 });
  assert.deepEqual(resolveMcpAmounts({ type: 'TIME_LIMIT', percentage: 50 }), { usedAmount: null, total: null }); // 缺字段不兜底
  assert.deepEqual(resolveMcpAmounts(null), { usedAmount: null, total: null });
  const [mcp] = normalizeLimits([MCP], NOW);
  assert.equal(mcp.id, 'mcp');
  assert.equal(mcp.used, 5);
  assert.equal(mcp.remaining, 95);
  assert.equal(mcp.usedAmount, 5);
  assert.equal(mcp.total, 100);
  assert.equal(mcp.unit, null);
  assert.deepEqual(mcp.usageDetails, [
    { name: 'search-prime', value: 3, unit: null },
    { name: 'web-reader', value: 2, unit: null },
  ]);
  assert.equal(mcp.nextResetAt, null); // 无重置时间 → 页面只标「按月重置」，不推算日期
  // usageDetails 脏条目：非对象 / 无名称 / 名称含 HTML（原值文本）/ 数值非法
  const [dirty] = normalizeLimits([{ ...MCP, usageDetails: [null, 1, { usage: 2 }, { modelCode: '' }, { modelCode: '<b>x</b>', usage: 'n/a' }] }], NOW);
  assert.deepEqual(dirty.usageDetails, [{ name: '<b>x</b>', value: null, unit: null }]);
});

test('T-11 A-3：5h / 周只有接口给出 total 时才显示总量；unit 为数字分类码时不作显示单位', () => {
  const map = byId(normalizeLimits([FIVE, WEEK], NOW));
  assert.equal(map['5h'].usedAmount, 1_200_000);
  assert.equal(map['5h'].total, null); // 未给总量：不使用默认总量、不做 token 换算
  assert.equal(map['5h'].unit, null); // unit: 1 是分类码，不是「万 tokens」
  const withTotal = normalizeLimits([{ ...FIVE, total: '94671852' }], NOW)[0];
  assert.equal(withTotal.total, 94_671_852); // 接口给出总量（数字字符串）则展示
  const namedUnit = normalizeLimits([{ ...FIVE, unit: '万tokens' }], NOW)[0];
  assert.equal(namedUnit.unit, '万tokens'); // 字符串单位才作为显示单位
  const bare = normalizeLimits([{ type: 'TOKENS_LIMIT', percentage: 50 }], NOW)[0];
  assert.equal(bare.usedAmount, null);
  assert.equal(bare.total, null);
  assert.equal(bare.remaining, 50);
});

test('T-12 A-12 档位：lite/pro/max 不区分大小写 → Lite/Pro/Max；未知原值；缺失 null', () => {
  assert.equal(friendlyLevel('lite'), 'Lite');
  assert.equal(friendlyLevel('PRO'), 'Pro');
  assert.equal(friendlyLevel('Max'), 'Max');
  assert.equal(friendlyLevel('team-2027'), 'team-2027');
  assert.equal(friendlyLevel('<img src=x onerror=alert(1)>'), '<img src=x onerror=alert(1)>'); // 原值文本（页面按纯文本渲染）
  assert.equal(friendlyLevel(undefined), null);
  assert.equal(friendlyLevel(''), null);
  assert.equal(friendlyLevel(42), null);
  assert.equal(friendlyLevel('x'.repeat(200)).length, 32); // 超长截断（档位 ≤32，T-06-5）
  assert.equal(friendlyLevel('a\u0000b\u001fc'), 'a b c'); // 控制字符替换为空格
});

test('T-13 脏数据：未知 type 忽略；percentage 越界 / 非数值 / 缺字段 → 该项数值 null，不影响其他项', () => {
  const { limits } = normalizeQuotaLimitResponse(
    quotaResponse([
      { type: 'SOMETHING_ELSE', percentage: 1 },
      { type: 'TOKENS_LIMIT', percentage: 120, number: 1 }, // 越界
      { type: 'Token usage(Weekly)', percentage: 'abc' }, // 非数值
      { type: 'TIME_LIMIT' }, // 缺字段
    ]),
    NOW,
  );
  assert.deepEqual(limits.map((limit) => limit.id), ['5h', 'week', 'mcp']);
  for (const limit of limits) {
    assert.equal(limit.remaining, null);
    assert.equal(limit.used, null);
    assert.equal(limit.nextResetAt, null);
  }
  assert.equal(limits[0].usedAmount, 1); // 合法字段仍保留
  assert.doesNotMatch(JSON.stringify(limits), /NaN|undefined|Infinity/);
});

test('T-13 时间戳范围：过去超过 24h、未来超过 400 天、秒级、非法 → null（不触发归零刷新）', () => {
  const cases = [NOW - 25 * HOUR, NOW + 401 * DAY, Math.floor(NOW / 1000), 'abc', null, {}];
  for (const bad of cases) {
    const [limit] = normalizeLimits([{ ...FIVE, nextResetTime: bad }], NOW);
    assert.equal(limit.nextResetAt, null, `时间戳 ${String(bad)}`);
  }
  assert.equal(normalizeLimits([{ ...FIVE, nextResetTime: NOW + 1000 }], NOW)[0].nextResetAt, NOW + 1000);
  assert.equal(normalizeLimits([{ ...FIVE, nextResetTime: NOW - HOUR }], NOW)[0].nextResetAt, NOW - HOUR); // 刚过去：显示「已到重置时间」
});

test('T-06 响应信任边界：原型污染键 / 非对象 → 抛错（调用方归 format）；quota 必须有 data 包裹；输出无未知键', () => {
  for (const bad of [null, [], 'str', 42, {}, { data: null }, { data: [] }, { data: 'x' }, JSON.parse('{"data":{"limits":[]},"__proto__":{"x":1}}')]) {
    assert.throws(() => normalizeQuotaLimitResponse(bad, NOW), /format/);
  }
  // 条目级原型污染键：忽略该条，不抛、不合并
  const polluted = JSON.parse('{"data":{"level":"pro","limits":[{"type":"TOKENS_LIMIT","percentage":1,"__proto__":{"polluted":true}}]}}');
  assert.deepEqual(normalizeQuotaLimitResponse(polluted, NOW).limits, []);
  assert.equal(Object.prototype.polluted, undefined);
  const clean = normalizeQuotaLimitResponse(quotaResponse([FIVE, MCP]), NOW);
  assert.deepEqual(Object.keys(clean).sort(), ['level', 'limits']);
  assert.deepEqual(
    Object.keys(clean.limits[0]).sort(),
    ['id', 'nextResetAt', 'remaining', 'total', 'unit', 'usageDetails', 'used', 'usedAmount'],
  );
});

test('T-06 限长：额度条目 ≤50、usageDetails ≤50；数组非数组 → 空列表', () => {
  const many = Array.from({ length: 80 }, (_, index) => ({ ...FIVE, percentage: index % 100 }));
  assert.equal(normalizeLimits(many, NOW).length, 1); // 同窗口去重
  assert.deepEqual(normalizeLimits('not-array', NOW), []);
  assert.deepEqual(normalizeLimits(null, NOW), []);
  const details = Array.from({ length: 80 }, (_, index) => ({ modelCode: `t${index}`, usage: index }));
  assert.equal(normalizeLimits([{ ...MCP, usageDetails: details }], NOW)[0].usageDetails.length, 50);
  assert.deepEqual(normalizeLimits([{ ...MCP, usageDetails: { a: 1 } }], NOW)[0].usageDetails, []); // 非数组视为无明细
});

test('model-usage：合计在 totalUsage 内（totalModelCallCount 也在其中）；无明细数组只给合计；顶层无 data 包裹也兼容', () => {
  const totals = normalizeModelUsageResponse({ data: { totalUsage: { totalTokensUsage: 45_230_190, totalModelCallCount: 1286 } } });
  assert.deepEqual(totals, { totalTokens: 45_230_190, totalCalls: 1286, models: [] });
  const topLevel = normalizeModelUsageResponse({ totalUsage: { totalTokensUsage: '7', totalModelCallCount: '1' } }); // 无 data 包裹
  assert.deepEqual(topLevel, { totalTokens: 7, totalCalls: 1, models: [] });
  const callsAtTop = normalizeModelUsageResponse({ data: { totalUsage: { totalTokensUsage: 7 }, totalModelCallCount: 1 } }); // 兼容调用次数在顶层
  assert.equal(callsAtTop.totalCalls, 1);
  const full = normalizeModelUsageResponse({
    data: {
      totalUsage: { totalTokensUsage: 100, totalModelCallCount: 6 },
      models: [
        { model: 'b', totalTokensUsage: 60, callCount: 2 },
        { model: 'a', totalTokensUsage: 60, callCount: 3 },
        { model: 'c', totalTokensUsage: 150, callCount: 1 },
        { model: '', totalTokensUsage: 1 },
      ],
    },
  });
  assert.deepEqual(full.models, [
    { name: 'c', tokens: 150, calls: 1 },
    { name: 'a', tokens: 60, calls: 3 },
    { name: 'b', tokens: 60, calls: 2 },
  ]);
  const empty = normalizeModelUsageResponse({ data: {} });
  assert.equal(empty.totalTokens, null);
  assert.equal(empty.totalCalls, null);
  for (const bad of [null, [], 'str', { data: null }, { data: 'x' }, { data: [] }, JSON.parse('{"__proto__":{"x":1},"data":{}}')]) {
    assert.throws(() => normalizeModelUsageResponse(bad), /format/);
  }
  assert.deepEqual(normalizeModelUsageResponse({ code: 200, data: { models: 'x' } }).models, []); // 明细键非数组 → 视为无明细
});

test('tool-usage：固定计数器形态（参考实现佐证）→ 显示名来自常量表、按次数降序；数组形态兼容；全缺 → 空', () => {
  const counters = normalizeToolUsageResponse({ data: { totalUsage: { totalNetworkSearchCount: 12, totalWebReadMcpCount: 7, totalZreadMcpCount: 3 } } });
  assert.deepEqual(counters.tools, [
    { name: 'Network Searches', calls: 12 },
    { name: 'Web Reads', calls: 7 },
    { name: 'ZRead Calls', calls: 3 },
  ]);
  const partial = normalizeToolUsageResponse({ data: { totalUsage: { totalWebReadMcpCount: '9', totalZreadMcpCount: null } } });
  assert.deepEqual(partial.tools, [{ name: 'Web Reads', calls: 9 }]); // 缺失的计数器不列出
  const topLevel = normalizeToolUsageResponse({ totalUsage: { totalZreadMcpCount: 1 } }); // 无 data 包裹
  assert.deepEqual(topLevel.tools, [{ name: 'ZRead Calls', calls: 1 }]);
  const arrayForm = normalizeToolUsageResponse({ data: { tools: [{ name: 'b', callCount: 1 }, { name: 'a', callCount: 9 }, { callCount: 3 }] } });
  assert.deepEqual(arrayForm.tools, [{ name: 'a', calls: 9 }, { name: 'b', calls: 1 }]);
  assert.deepEqual(normalizeToolUsageResponse({ data: { tools: [] } }).tools, []);
  assert.deepEqual(normalizeToolUsageResponse({ data: {} }).tools, []);
  for (const bad of [null, [], 'str', { data: null }, { data: 'x' }, JSON.parse('{"__proto__":{"x":1},"data":{}}')]) {
    assert.throws(() => normalizeToolUsageResponse(bad), /format/);
  }
});

test('T-18/T-19 到期字段提取：有可识别毫秒字段 → { date, expired }；无 → null', () => {
  const future = NOW + 10 * DAY;
  assert.deepEqual(extractExpiry({ data: { expireTime: future } }, NOW), { date: future, expired: false });
  assert.deepEqual(extractExpiry({ data: { subscriptionExpiredAt: String(NOW - DAY) } }, NOW), { date: NOW - DAY, expired: true });
  assert.equal(extractExpiry({ data: { level: 'pro', limits: [] } }, NOW), null);
  assert.equal(extractExpiry({ data: { expireTime: '2027-01-15' } }, NOW), null); // 非毫秒形态不猜
  assert.equal(extractExpiry({ data: { expireTime: 123 } }, NOW), null); // 范围外
  assert.equal(extractExpiry(null, NOW), null);
});

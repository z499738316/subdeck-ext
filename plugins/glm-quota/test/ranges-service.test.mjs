/* 统计维度服务集成（0.3.0 / AC-26～AC-28 / AC-31）：POST /refresh 维度入参、Asia/Shanghai 窗口、
 * 后端钳制回退默认档 + summary.ranges.fallback、节流 / 在途合并下选择不生效、每轮恰 5 GET + 0 上游 POST。
 * 出站全部经宿主替身 → 进程内智谱替身；不访问外网。
 */
import assert from 'node:assert/strict';
import test from 'node:test';
import {
  FAKE_KEY,
  callApi,
  createHarness,
  jsonResponse,
  refresh,
} from './helpers.mjs';

const NOW = Date.UTC(2026, 11, 22, 8, 0, 0); // 上海 2026-12-22 16:00
const INTERVAL = 15_000;
const OFFSET = 8 * 3600_000;
const DAY = 86_400_000;
/** 本地期望值：上海日历日 00:00:00 的 UTC 毫秒。 */
const shanghaiStart = (y, m, d) => Date.UTC(y, m - 1, d) - OFFSET;
/** 毫秒 → 'YYYY-MM-DD HH:mm:ss'（Asia/Shanghai）。 */
function shanghaiText(ms) {
  const d = new Date(ms + OFFSET);
  const pad = (value) => String(value).padStart(2, '0');
  return `${d.getUTCFullYear()}-${pad(d.getUTCMonth() + 1)}-${pad(d.getUTCDate())} ${pad(d.getUTCHours())}:${pad(d.getUTCMinutes())}:${pad(d.getUTCSeconds())}`;
}

function newHarness(backend = {}) {
  const harness = createHarness({ startMs: NOW, backend });
  return harness.service.activate().then(() => harness);
}

/** 一轮刷新（可带 ranges body）。自动推进时钟越过 15 秒冷却。 */
async function round(harness, ranges, { advance = true } = {}) {
  if (advance) harness.clock.advance(INTERVAL);
  const before = harness.backend.calls.length;
  const extra = ranges === undefined ? {} : { body: JSON.stringify({ ranges }) };
  const response = await refresh(harness.service, extra);
  return { ...response, calls: harness.backend.calls.slice(before) };
}

/** 本轮新增的 GET 调用按端点过滤（不依赖顺序）。 */
function callsOf(calls, endpoint) {
  return calls
    .map((call) => ({ call, url: new URL(call.url) }))
    .filter(({ url, call }) => {
      if (call.method !== 'GET') return false;
      if (endpoint === 'activity') return url.pathname.endsWith('/token-usage/activity');
      if (endpoint === 'detail') return url.pathname.endsWith('/token-usage/usage-detail');
      return false;
    });
}

function detailQuery(calls, usageType) {
  const all = callsOf(calls, 'detail').map(({ url }) => url);
  return all.find((url) => url.searchParams.get('usageType') === usageType);
}

test('RS-1 默认档与切档：POST /refresh 带 ranges 只改该区块窗口；每轮恰 5 GET + 0 上游 POST；/status 回显生效档', async () => {
  const harness = await newHarness();
  const first = await round(harness, undefined, { advance: false });
  assert.equal(first.status, 200);
  assert.equal(first.calls.length, 5);
  assert.equal(first.calls.every((call) => call.method === 'GET'), true);
  assert.equal(first.data.summary.ranges.activity.preset, 'last7');
  assert.equal(first.data.summary.ranges.detail.preset, 'last3');
  assert.equal(first.data.summary.windows.activity.start, shanghaiStart(2026, 12, 16));
  assert.equal(first.data.summary.blocks.activity.series.length, 7);
  assert.equal(Object.hasOwn(first.data.summary.ranges.activity, 'fallback'), false);

  // 切活跃度到近 30 天：只改活跃度窗口，明细保持近 3 天
  const second = await round(harness, { activity: { preset: 'last30' } });
  const stamp2 = shanghaiText(harness.clock.value); // 本轮 now（round 先推进 15 秒冷却）
  assert.equal(second.data.throttled, false);
  assert.equal(second.calls.length, 5);
  assert.equal(second.calls.every((call) => call.method === 'GET'), true); // 无上游 POST
  const actUrl30 = callsOf(second.calls, 'activity')[0].url;
  assert.equal(actUrl30.searchParams.get('startTime'), '2026-11-23 00:00:00');
  assert.equal(actUrl30.searchParams.get('endTime'), stamp2);
  const modelUrl = detailQuery(second.calls, 'MODEL');
  assert.equal(modelUrl.searchParams.get('startTime'), '2026-12-20 00:00:00');
  assert.equal(modelUrl.searchParams.get('endTime'), stamp2);
  const s2 = second.data.summary;
  assert.equal(s2.ranges.activity.preset, 'last30');
  assert.equal(s2.ranges.activity.from, '2026-11-23');
  assert.equal(s2.ranges.activity.to, '2026-12-22');
  assert.equal(s2.ranges.detail.preset, 'last3'); // 未给出的区块保持生效档
  assert.equal(s2.windows.activity.start, shanghaiStart(2026, 11, 23));
  assert.equal(s2.windows.activity.end, harness.clock.value);
  assert.equal(s2.blocks.activity.series.length, 30);
  // 请求参数只读语义：GET 无 body，URL 无非法日期串
  for (const call of second.calls) {
    assert.equal(Object.hasOwn(call, 'body'), false);
    assert.equal(call.url.includes(FAKE_KEY), false);
  }

  // /status（GET）返回同一生效档，零新增出站
  const callsBeforeStatus = harness.backend.calls.length;
  const status = await callApi(harness.service, 'GET', '/status');
  assert.equal(status.status, 200);
  assert.equal(status.data.summary.ranges.activity.preset, 'last30');
  assert.equal(status.data.summary.ranges.detail.preset, 'last3');
  assert.equal(harness.backend.calls.length, callsBeforeStatus);

  // 切明细到当日：活跃度保持 last30
  const third = await round(harness, { detail: { preset: 'day' } });
  const stamp3 = shanghaiText(harness.clock.value);
  assert.equal(third.calls.length, 5);
  const modelDay = detailQuery(third.calls, 'MODEL');
  const mcpDay = detailQuery(third.calls, 'MCP');
  assert.equal(modelDay.searchParams.get('startTime'), '2026-12-22 00:00:00');
  assert.equal(modelDay.searchParams.get('endTime'), stamp3);
  assert.equal(mcpDay.searchParams.get('startTime'), '2026-12-22 00:00:00');
  assert.equal(mcpDay.searchParams.get('endTime'), stamp3);
  assert.equal(third.data.summary.ranges.detail.preset, 'day');
  assert.equal(third.data.summary.ranges.detail.from, '2026-12-22');
  assert.equal(third.data.summary.ranges.activity.preset, 'last30');
  assert.equal(callsOf(third.calls, 'activity')[0].url.searchParams.get('startTime'), '2026-11-23 00:00:00');
  assert.equal(third.data.summary.windows.detail.start, shanghaiStart(2026, 12, 22));
  assert.equal(third.data.summary.windows.detail.end, harness.clock.value);

  // 活跃度切当日：单槽（1 天）
  const fourth = await round(harness, { activity: { preset: 'day' } });
  assert.equal(fourth.calls.length, 5);
  assert.equal(callsOf(fourth.calls, 'activity')[0].url.searchParams.get('startTime'), '2026-12-22 00:00:00');
  assert.equal(fourth.data.summary.blocks.activity.series.length, 1);
  assert.equal(fourth.data.summary.blocks.activity.series[0].date, '2026-12-22');
  assert.equal(fourth.data.summary.ranges.activity.preset, 'day');
  assert.equal(fourth.data.summary.ranges.detail.preset, 'day'); // 明细保持上一次生效档

  // 明细切近 7 天
  const fifth = await round(harness, { detail: { preset: 'last7' } });
  assert.equal(fifth.data.summary.ranges.detail.preset, 'last7');
  assert.equal(fifth.data.summary.ranges.detail.from, '2026-12-16');
  assert.equal(detailQuery(fifth.calls, 'MCP').searchParams.get('startTime'), '2026-12-16 00:00:00');

  // 无 ranges 的普通刷新（手动 / 自动 / 归零）：沿用当前生效档，不出站额外请求
  const sixth = await round(harness, undefined);
  assert.equal(sixth.calls.length, 5);
  assert.equal(sixth.data.summary.ranges.activity.preset, 'day');
  assert.equal(sixth.data.summary.ranges.detail.preset, 'last7');
  assert.equal(callsOf(sixth.calls, 'activity')[0].url.searchParams.get('startTime'), '2026-12-22 00:00:00');
  assert.equal(detailQuery(sixth.calls, 'MODEL').searchParams.get('startTime'), '2026-12-16 00:00:00');
  assert.equal(harness.backend.count('use'), 0);
  harness.service.deactivate();
});

test('RS-2 自选日期合法生效：窗口起 00:00:00 → min(止日 23:59:59, now)；单日 / 恰 90 天 / 止日昨天', async () => {
  const harness = await newHarness();
  // 活跃度自选 12-01 → 12-10（过去区间，终点 = 止日 23:59:59 上海）
  const a = await round(harness, { activity: { preset: 'custom', from: '2026-12-01', to: '2026-12-10' } }, { advance: false });
  assert.equal(a.status, 200);
  assert.equal(a.data.throttled, false);
  assert.equal(a.calls.length, 5);
  const act = callsOf(a.calls, 'activity')[0].url;
  assert.equal(act.searchParams.get('startTime'), '2026-12-01 00:00:00');
  assert.equal(act.searchParams.get('endTime'), '2026-12-10 23:59:59');
  assert.equal(a.data.summary.windows.activity.start, shanghaiStart(2026, 12, 1));
  assert.equal(a.data.summary.windows.activity.end, shanghaiStart(2026, 12, 11) - 1000);
  assert.equal(a.data.summary.ranges.activity.preset, 'custom');
  assert.equal(a.data.summary.ranges.activity.from, '2026-12-01');
  assert.equal(a.data.summary.ranges.activity.to, '2026-12-10');
  assert.equal(Object.hasOwn(a.data.summary.ranges.activity, 'fallback'), false);
  assert.equal(a.data.summary.blocks.activity.series.length, 10);
  assert.equal(a.data.summary.blocks.activity.series[0].date, '2026-12-01');
  assert.equal(a.data.summary.blocks.activity.series.at(-1).date, '2026-12-10');
  // 明细保持默认
  assert.equal(detailQuery(a.calls, 'MODEL').searchParams.get('startTime'), '2026-12-20 00:00:00');
  assert.equal(a.data.summary.ranges.detail.preset, 'last3');

  // 明细自选单日 = 今天：止日 23:59:59 被 now 截断 → endTime = 当前时刻，窗口 1 槽
  const b = await round(harness, { detail: { preset: 'custom', from: '2026-12-22', to: '2026-12-22' } });
  const stampB = shanghaiText(harness.clock.value);
  const bModel = detailQuery(b.calls, 'MODEL');
  assert.equal(bModel.searchParams.get('startTime'), '2026-12-22 00:00:00');
  assert.equal(bModel.searchParams.get('endTime'), stampB);
  assert.equal(detailQuery(b.calls, 'MCP').searchParams.get('endTime'), stampB);
  assert.equal(b.data.summary.ranges.detail.preset, 'custom');
  assert.equal(b.data.summary.ranges.detail.from, '2026-12-22');
  assert.equal(b.data.summary.ranges.detail.to, '2026-12-22');
  assert.equal(b.data.summary.windows.detail.end, harness.clock.value);
  assert.equal(b.data.summary.ranges.activity.preset, 'custom'); // 活跃度保持上一轮自选
  assert.equal(b.data.summary.ranges.activity.from, '2026-12-01');

  // 活跃度自选恰 90 天（09-24 → 12-22）：合法；每日序列 90 槽（31 → 90）
  const c = await round(harness, { activity: { preset: 'custom', from: '2026-09-24', to: '2026-12-22' } });
  assert.equal(c.calls.length, 5);
  const cAct = callsOf(c.calls, 'activity')[0].url;
  assert.equal(cAct.searchParams.get('startTime'), '2026-09-24 00:00:00');
  assert.equal(cAct.searchParams.get('endTime'), shanghaiText(harness.clock.value));
  assert.equal(c.data.summary.ranges.activity.preset, 'custom');
  assert.equal(c.data.summary.ranges.activity.from, '2026-09-24');
  assert.equal(c.data.summary.ranges.activity.to, '2026-12-22');
  assert.equal(Object.hasOwn(c.data.summary.ranges.activity, 'fallback'), false);
  assert.equal(c.data.summary.blocks.activity.series.length, 90);
  assert.equal(c.data.summary.blocks.activity.series[0].date, '2026-09-24');
  assert.equal(c.data.summary.blocks.activity.series.at(-1).date, '2026-12-22');
  assert.equal(c.data.summary.windows.activity.start, shanghaiStart(2026, 9, 24));

  // 明细自选到昨天：终点 = 昨天 23:59:59（now 晚于昨天末）
  const d = await round(harness, { detail: { preset: 'custom', from: '2026-12-20', to: '2026-12-21' } });
  const dModel = detailQuery(d.calls, 'MODEL');
  assert.equal(dModel.searchParams.get('startTime'), '2026-12-20 00:00:00');
  assert.equal(dModel.searchParams.get('endTime'), '2026-12-21 23:59:59');
  assert.equal(d.data.summary.windows.detail.end, shanghaiStart(2026, 12, 22) - 1000);
  assert.equal(d.data.summary.ranges.detail.preset, 'custom');
  harness.service.deactivate();
});

test('RS-3 后端钳制（A-28）：非法自选 / 90 天超限 / 未来 / 起>止 → 回退该区块默认档 + summary.ranges.fallback；另一区块不受影响', async () => {
  const harness = await newHarness();
  // 先把活跃度设为有效 last30，验证后续明细非法回退不影响活跃度
  const setup = await round(harness, { activity: { preset: 'last30' } }, { advance: false });
  assert.equal(setup.data.summary.ranges.activity.preset, 'last30');

  const invalidCases = [
    ['91 天（09-23 → 12-22）', { preset: 'custom', from: '2026-09-23', to: '2026-12-22' }],
    ['未来日期（止 = 明天）', { preset: 'custom', from: '2026-12-20', to: '2026-12-23' }],
    ['起 > 止', { preset: 'custom', from: '2026-12-21', to: '2026-12-20' }],
    ['非法格式（2026-02-30）', { preset: 'custom', from: '2026-02-30', to: '2026-12-22' }],
    ['空串', { preset: 'custom', from: '', to: '' }],
    ['缺失 from/to', { preset: 'custom' }],
    ['未知 preset', { preset: 'last3' }], // 活跃度档位表不含 last3
  ];
  for (const [label, input] of invalidCases) {
    const r = await round(harness, { activity: input });
    assert.equal(r.status, 200, label); // 非法维度入参不 400
    assert.equal(r.calls.length, 5, label);
    assert.equal(r.data.throttled, false, label);
    // 回退默认档（活跃度 default = last7）并带 fallback 标记
    assert.equal(r.data.summary.ranges.activity.preset, 'last7', label);
    assert.equal(r.data.summary.ranges.activity.from, '2026-12-16', label);
    assert.equal(r.data.summary.ranges.activity.fallback, true, label);
    assert.equal(r.data.summary.ranges.detail.preset, 'last3', label);
    assert.equal(Object.hasOwn(r.data.summary.ranges.detail, 'fallback'), false, label);
    // 出站 URL 使用回退后的默认窗口（非法日期串绝不进入 URL）
    const actUrl = callsOf(r.calls, 'activity')[0].url;
    assert.equal(actUrl.searchParams.get('startTime'), '2026-12-16 00:00:00', label);
    assert.equal(actUrl.searchParams.get('endTime'), shanghaiText(harness.clock.value), label);
    for (const value of actUrl.searchParams.values()) {
      assert.doesNotMatch(value, /2026-09-23|2026-12-23|2026-02-30/, `${label} 非法日期进入 URL`);
    }
    assert.equal(r.data.summary.blocks.activity.series.length, 7, label);
  }

  // 下一轮无 ranges 刷新：fallback 标记消失，但回退后的默认档保持生效
  const after = await round(harness, undefined);
  assert.equal(after.data.summary.ranges.activity.preset, 'last7');
  assert.equal(Object.hasOwn(after.data.summary.ranges.activity, 'fallback'), false);
  assert.equal(after.calls.length, 5);

  // 明细 91 天非法 → 回退 detail 默认 last3；活跃度有效 last30 保持且无 fallback
  const good = await round(harness, { activity: { preset: 'last30' } });
  assert.equal(good.data.summary.ranges.activity.preset, 'last30');
  const badDetail = await round(harness, { detail: { preset: 'custom', from: '2026-09-23', to: '2026-12-22' } });
  assert.equal(badDetail.status, 200);
  assert.equal(badDetail.data.summary.ranges.detail.preset, 'last3');
  assert.equal(badDetail.data.summary.ranges.detail.fallback, true);
  assert.equal(badDetail.data.summary.ranges.activity.preset, 'last30');
  assert.equal(Object.hasOwn(badDetail.data.summary.ranges.activity, 'fallback'), false);
  assert.equal(detailQuery(badDetail.calls, 'MODEL').searchParams.get('startTime'), '2026-12-20 00:00:00');
  // 明细档位表不含 last30 → 回退 last3
  const badPreset = await round(harness, { detail: { preset: 'last30' } });
  assert.equal(badPreset.data.summary.ranges.detail.preset, 'last3');
  assert.equal(badPreset.data.summary.ranges.detail.fallback, true);
  harness.service.deactivate();
});

test('RS-4 节流命中与在途合并：选择不生效（summary.ranges 保持旧生效档）、不新增出站；冷却后生效', async () => {
  const harness = await newHarness();
  const first = await round(harness, undefined, { advance: false });
  assert.equal(first.calls.length, 5);
  const totalAfterFirst = harness.backend.calls.length;
  // 冷却内（仅过 1 秒）切活跃度 last30 → 0.3.1（A-29）切档按 10s 冷却：仍被节流（1s < 10s）、选择不生效、上游 0 新增出站
  harness.clock.advance(1000);
  const throttled = await refresh(harness.service, { body: JSON.stringify({ ranges: { activity: { preset: 'last30' } } }) });
  assert.equal(throttled.status, 200);
  assert.equal(throttled.data.throttled, true);
  assert.equal(throttled.data.retryAfterSec > 0, true);
  assert.equal(harness.backend.calls.length, totalAfterFirst);
  assert.equal(throttled.data.summary.ranges.activity.preset, 'last7'); // 旧生效档
  assert.equal(throttled.data.summary.windows.activity.start, shanghaiStart(2026, 12, 16));
  assert.equal(throttled.data.summary.blocks.activity.series.length, 7);
  // 0.3.1（A-29）：切档冷却 10s——过 10s（未到 15s）同一请求即生效
  harness.clock.advance(10_000);
  const appliedShort = await refresh(harness.service, { body: JSON.stringify({ ranges: { activity: { preset: 'last30' } } }) });
  assert.equal(appliedShort.data.throttled, false);
  assert.equal(appliedShort.data.summary.ranges.activity.preset, 'last30');
  assert.equal(appliedShort.data.summary.blocks.activity.series.length, 30);
  assert.equal(harness.backend.calls.length, totalAfterFirst + 5);
  // 0.3.1（A-29）：不带 ranges 的普通刷新仍按 15s 冷却——刚完成 5s 后仍节流
  harness.clock.advance(5_000);
  const normalThrottled = await refresh(harness.service);
  assert.equal(normalThrottled.data.throttled, true);
  assert.equal(harness.backend.calls.length, totalAfterFirst + 5);
  harness.clock.advance(INTERVAL - 5_000);
  const kept = await refresh(harness.service);
  assert.equal(kept.data.throttled, false);
  assert.equal(kept.data.summary.ranges.activity.preset, 'last30'); // 已生效的 last30 保持
  // 冷却结束后同一请求生效
  harness.clock.advance(INTERVAL);
  const applied = await refresh(harness.service, { body: JSON.stringify({ ranges: { activity: { preset: 'last30' } } }) });
  assert.equal(applied.data.throttled, false);
  assert.equal(applied.data.summary.ranges.activity.preset, 'last30');
  assert.equal(applied.data.summary.blocks.activity.series.length, 30);

  // 在途合并：第一轮（last30 → day）在途时，第二轮带 detail 维度选择被并入在途轮次；选择不生效
  harness.clock.advance(INTERVAL);
  let release;
  const gate = new Promise((resolve) => { release = resolve; });
  let gated = false;
  const activitySpec = harness.backend.calls.length;
  // 替换替身 activity 为门控函数（仅拦一次）
  const original = harness.backend.httpRequest;
  harness.hostState.httpHandler = async (req) => {
    if (!gated && new URL(req.url).pathname.endsWith('/token-usage/activity')) {
      gated = true;
      await gate;
    }
    return original(req);
  };
  const beforeInflight = harness.backend.calls.length;
  const inflightFirst = refresh(harness.service, { body: JSON.stringify({ ranges: { activity: { preset: 'day' } } }) });
  await new Promise((resolve) => setImmediate(resolve));
  const inflightSecond = refresh(harness.service, { body: JSON.stringify({ ranges: { detail: { preset: 'day' } } }) });
  release();
  const [r1, r2] = await Promise.all([inflightFirst, inflightSecond]);
  assert.equal(harness.backend.calls.length, beforeInflight + 5); // 在途合并：两请求共享一轮 5 GET
  assert.equal(r1.data.throttled, false);
  assert.equal(r2.data.throttled, false);
  // 第一轮生效档 = day（其 ranges 在途前已应用）；第二轮并入，detail 选择未生效（仍 last3）
  assert.equal(r1.data.summary.ranges.activity.preset, 'day');
  assert.equal(r2.data.summary.ranges.activity.preset, 'day');
  assert.equal(r2.data.summary.ranges.detail.preset, 'last3');
  assert.equal(activitySpec >= 0, true);
  harness.service.deactivate();
});

test('RS-5 /refresh 结构化白名单（T-35）：结构非法 → 400 固定体零出站零改档；缺省 / "[object Object]" → 行为同 0.2.x；语义非法 → 200 fallback', async () => {
  const harness = await newHarness();
  await round(harness, { activity: { preset: 'last30' } }, { advance: false });
  const baselineCalls = harness.backend.calls.length;
  const fixedError = { error: { code: 'bad_request', message: '请求参数无效' } };
  // ① 结构非法 → HTTP 400 固定错误体、零出站、不改变生效档位、不回显入参
  const structuralInvalid = [
    'not json',
    '{"ranges":',
    '[]',
    '"str"',
    'null',
    '42',
    '{"force":true}',
    '{"bypassCooldown":true}',
    '{"skipCooldown":true}',
    '{"ignoreThrottle":true}',
    '{"apiKey":"leak-probe"}',
    '{"noRanges":true}',
    '{"ranges":"last7"}',
    '{"ranges":[]}',
    '{"ranges":null}',
    '{"ranges":42}',
    '{"ranges":{"foo":{"preset":"day"}}}',
    '{"ranges":{"__proto__":{"x":1}}}',
    '{"ranges":{"activity":"last7"}}',
    '{"ranges":{"activity":null}}',
    '{"ranges":{"activity":{"preset":"last7","force":true}}}',
    '{"ranges":{"activity":{"preset":["last7"]}}}',
    '{"ranges":{"activity":{"preset":7}}}',
    '{"ranges":{"activity":{}}}',
    '{"ranges":{"activity":{"from":"2026-12-01","to":"2026-12-22"}}}',
    '{"ranges":{"activity":{"preset":"day","from":"2026-12-01"}}}',
    '{"ranges":{"activity":{"preset":"day","to":"2026-12-22"}}}',
    '{"ranges":{"activity":{"preset":"last7","from":"2026-12-01"}}}',
    '{"ranges":{"activity":{"preset":"custom","from":20261201,"to":"2026-12-22"}}}',
    '{"ranges":{"activity":{"preset":"custom","from":"2026-12-01","to":null}}}',
    '{"ranges":{"activity":{"preset":"custom","from":["2026-12-01"],"to":"2026-12-22"}}}',
    '{"ranges":{"activity":{"__proto__":{"x":1},"preset":"day"}}}',
    '{"ranges":{"activity":{"constructor":{"x":1},"preset":"day"}}}',
    '{"__proto__":{"x":1}}',
    '{"constructor":{"prototype":{}}}',
    '{"prototype":{"x":1},"ranges":{"activity":{"preset":"day"}}}',
    '{"ranges":{"detail":{"preset":"last3"}},"extra":1}',
    '{"force":true,"ranges":{"activity":{"preset":"day"}}}',
    'x'.repeat(5000), // 超长（先判长度再解析）
  ];
  for (const body of structuralInvalid) {
    const response = await refresh(harness.service, { body, contentType: 'application/json' });
    assert.equal(response.status, 400, `结构非法应 400：${body.slice(0, 48)}`);
    assert.deepEqual(response.data, fixedError, `固定错误体：${body.slice(0, 48)}`);
    assert.equal(JSON.stringify(response.data).includes('leak-probe'), false); // 不回显入参
  }
  assert.equal(harness.backend.calls.length, baselineCalls); // 全部零出站
  const statusAfterInvalid = await callApi(harness.service, 'GET', '/status');
  assert.equal(statusAfterInvalid.data.summary.ranges.activity.preset, 'last30'); // 生效档未改变

  // ② 未携带维度入参（0.2.x 行为）：空 body / 非 JSON content-type 的 "[object Object]" / {} / {"ranges":{}} → 正常刷新一轮
  const noInputs = [
    { body: '' },
    { body: undefined },
    { body: '[object Object]', contentType: 'text/plain' },
    { body: '{}', contentType: 'application/json' },
    { body: '{"ranges":{}}', contentType: 'application/json' },
  ];
  let expectedCalls = baselineCalls;
  for (const extra of noInputs) {
    harness.clock.advance(INTERVAL);
    const response = await callApi(harness.service, 'POST', '/refresh', extra);
    expectedCalls += 5;
    assert.equal(response.status, 200);
    assert.equal(response.data.throttled, false);
    assert.equal(harness.backend.calls.length, expectedCalls);
    assert.equal(response.data.summary.ranges.activity.preset, 'last30'); // 沿用当前生效档
    assert.equal(Object.hasOwn(response.data.summary.ranges.activity, 'fallback'), false);
    assert.equal(response.data.summary.blocks.activity.series.length, 30);
  }

  // ③ 语义非法（结构合法）：preset 不在档位表 / custom 缺 from/to → 200 + 该区块默认档 + fallback
  harness.clock.advance(INTERVAL);
  const missingFromTo = await refresh(harness.service, { body: JSON.stringify({ ranges: { activity: { preset: 'custom' } } }) });
  expectedCalls += 5;
  assert.equal(missingFromTo.status, 200);
  assert.equal(harness.backend.calls.length, expectedCalls);
  assert.equal(missingFromTo.data.summary.ranges.activity.preset, 'last7');
  assert.equal(missingFromTo.data.summary.ranges.activity.fallback, true);
  assert.equal(missingFromTo.data.summary.ranges.detail.preset, 'last3');
  harness.clock.advance(INTERVAL);
  const unknownPreset = await refresh(harness.service, { body: JSON.stringify({ ranges: { detail: { preset: 'bogus' } } }) });
  expectedCalls += 5;
  assert.equal(unknownPreset.status, 200);
  assert.equal(harness.backend.calls.length, expectedCalls);
  assert.equal(unknownPreset.data.summary.ranges.detail.preset, 'last3');
  assert.equal(unknownPreset.data.summary.ranges.detail.fallback, true);
  assert.equal(unknownPreset.data.summary.ranges.activity.preset, 'last7');

  // ④ 页面 query / headers 永远不读：带 force / apiKey 的 query 与 headers 不能绕过节流，也不改出站
  harness.clock.advance(1000); // 冷却内
  const throttled = await callApi(harness.service, 'POST', '/refresh', {
    query: { force: '1', apiKey: 'leak-probe' },
    headers: { 'x-force': '1', authorization: 'Bearer leak-probe' },
    body: JSON.stringify({ ranges: { activity: { preset: 'day' } } }),
  });
  assert.equal(throttled.status, 200);
  assert.equal(throttled.data.throttled, true);
  assert.equal(harness.backend.calls.length, expectedCalls); // 冷却内零新增出站
  assert.equal(throttled.data.summary.ranges.activity.preset, 'last7');
  const logsText = JSON.stringify(harness.hostState.logs);
  assert.equal(logsText.includes('leak-probe'), false);
  assert.equal(logsText.includes('2026-12-01'), false);
  harness.service.deactivate();
});

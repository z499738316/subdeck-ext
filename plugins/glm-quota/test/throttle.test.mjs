/* 节流 / 缓存 / 在途合并单测（安全红线 T-11，假时钟驱动，无真实 sleep）。 */
import assert from 'node:assert/strict';
import test from 'node:test';
import { MIN_REFRESH_INTERVAL_MS } from '../src/constants.js';
import { createThrottle } from '../src/throttle.js';
import { createClock } from './helpers.mjs';

const INTERVAL = MIN_REFRESH_INTERVAL_MS;

function deferred() {
  let resolve;
  const promise = new Promise((res) => {
    resolve = res;
  });
  return { promise, resolve };
}

test('T-11-1 首次刷新执行真实查询；冷却期内再次触发返回缓存并标记节流（真实查询不执行）', async () => {
  const clock = createClock();
  const throttle = createThrottle({ now: clock.now });
  let runs = 0;
  const run = async () => ({ id: ++runs });
  const first = await throttle.run(run);
  assert.deepEqual(first, { summary: { id: 1 }, updatedAt: clock.value, throttled: false });

  clock.advance(1000);
  const second = await throttle.run(run);
  assert.equal(second.throttled, true);
  assert.equal(second.fromThrottle, true);
  assert.equal(second.summary.id, 1); // 返回上次结果
  assert.equal(second.updatedAt, first.updatedAt); // 更新时间不变
  assert.equal(second.retryAfterSec, Math.ceil((INTERVAL - 1000) / 1000));
  assert.equal(runs, 1);

  clock.advance(INTERVAL - 1000 - 1);
  assert.equal((await throttle.run(run)).throttled, true);
  clock.advance(1);
  const third = await throttle.run(run);
  assert.equal(third.throttled, false);
  assert.equal(third.summary.id, 2);
  assert.equal(runs, 2);
});

test('T-22 连点 20 次（1 秒内）：真实查询只执行 1 次；每次都返回同一份缓存', async () => {
  const clock = createClock();
  const throttle = createThrottle({ now: clock.now });
  let runs = 0;
  const run = async () => ({ id: ++runs });
  await throttle.run(run);
  for (let i = 0; i < 20; i += 1) {
    clock.advance(50);
    const result = await throttle.run(run);
    assert.equal(result.throttled, true);
    assert.equal(result.summary.id, 1);
  }
  assert.equal(runs, 1);
});

test('T-11-2 在途合并：3 个并发触发共享同一 Promise，真实查询只执行 1 次，结果一致', async () => {
  const clock = createClock();
  const throttle = createThrottle({ now: clock.now });
  const gate = deferred();
  let runs = 0;
  const run = async () => {
    runs += 1;
    await gate.promise;
    return { id: runs };
  };
  const pending = [throttle.run(run), throttle.run(run), throttle.run(run)];
  assert.equal(runs, 1); // 第一个 await 之前已登记在途：后两个调用不再触发查询
  assert.equal(throttle.inFlight !== null, true);
  gate.resolve();
  const results = await Promise.all(pending);
  assert.equal(runs, 1);
  assert.deepEqual(results.map((r) => r.summary.id), [1, 1, 1]);
  assert.equal(throttle.inFlight, null); // finally 清理在途表
});

test('T-11 多页面实例同时请求：冷却期内的并发请求全部命中缓存，真实查询仍为 1 次', async () => {
  const clock = createClock();
  const throttle = createThrottle({ now: clock.now });
  let runs = 0;
  const run = async () => ({ id: ++runs });
  await throttle.run(run);
  clock.advance(2000);
  const results = await Promise.all(Array.from({ length: 10 }, () => throttle.run(run)));
  assert.equal(runs, 1);
  assert.equal(results.every((r) => r.throttled && r.summary.id === 1), true);
});

test('T-04-2 代际推进：在途的旧请求晚于配置变更返回 → 结果丢弃、不回写缓存；新代际重新查询', async () => {
  const clock = createClock();
  const throttle = createThrottle({ now: clock.now });
  const gate = deferred();
  let runs = 0;
  const run = async () => {
    runs += 1;
    if (runs === 1) await gate.promise;
    return { id: runs };
  };
  const stale = throttle.run(run);
  assert.equal(throttle.generation, 0);
  throttle.bumpGeneration(); // configChanged / deactivate
  assert.equal(throttle.generation, 1);
  assert.equal(throttle.cache, null); // 缓存已清
  gate.resolve();
  const staleResult = await stale;
  assert.equal(staleResult.staleGeneration, true);
  assert.equal(staleResult.summary, null);
  assert.equal(throttle.cache, null); // 旧结果没有回写
  assert.equal(throttle.inFlight, null);
  // 新代际：冷却不适用（lastCompletedAt 未被旧结果推进），立即真实查询
  const fresh = await throttle.run(run);
  assert.equal(fresh.throttled, false);
  assert.equal(fresh.summary.id, 2);
});

test('T-04-2 代际推进后，旧代际的在途请求不与新代际合并', async () => {
  const clock = createClock();
  const throttle = createThrottle({ now: clock.now });
  const gate = deferred();
  let runs = 0;
  const run = async () => {
    runs += 1;
    if (runs === 1) await gate.promise;
    return { id: runs };
  };
  const old = throttle.run(run);
  throttle.bumpGeneration();
  const fresh = await throttle.run(run); // 不等待旧在途
  assert.equal(fresh.summary.id, 2);
  gate.resolve();
  assert.equal((await old).staleGeneration, true);
  assert.equal(throttle.cache.id, 2); // 新结果未被旧结果覆盖
});

test('真实查询抛错：在途表清空、缓存不变、不产生未处理拒绝', async () => {
  const clock = createClock();
  const throttle = createThrottle({ now: clock.now });
  await assert.rejects(throttle.run(async () => { throw new Error('boom'); }), /boom/);
  assert.equal(throttle.inFlight, null);
  assert.equal(throttle.cache, null);
  assert.equal(throttle.isThrottled(), false);
});

test('冷却判定与时钟：冷却剩余毫秒单调递减到 0；reset 清空一切', async () => {
  const clock = createClock();
  const throttle = createThrottle({ now: clock.now, minIntervalMs: 10_000 });
  await throttle.run(async () => ({ id: 1 }));
  assert.equal(throttle.cooldownRemainingMs(), 10_000);
  clock.advance(2500);
  assert.equal(throttle.cooldownRemainingMs(), 7500);
  clock.advance(10_000);
  assert.equal(throttle.cooldownRemainingMs(), 0);
  assert.equal(throttle.isThrottled(), false);
  throttle.reset();
  assert.equal(throttle.cache, null);
  assert.equal(throttle.lastCompletedAt, 0);
  assert.equal(throttle.cacheUpdatedAt, 0);
});

test('T-11-1 最小刷新间隔不低于 10 秒（安全红线）', () => {
  assert.ok(MIN_REFRESH_INTERVAL_MS >= 10_000, `MIN_REFRESH_INTERVAL_MS=${MIN_REFRESH_INTERVAL_MS}`);
  assert.equal(INTERVAL, 15_000); // README 声明值
});

// ---------- 0.3.1（A-29）：触发源声明冷却间隔 ----------

test('A-29 短冷却：intervalMs 声明 10s 时，完成 10s 后即可再次执行（同刻 15s 判定仍节流）', async () => {
  const clock = createClock();
  const throttle = createThrottle({ now: clock.now });
  let runs = 0;
  const run = async () => ({ id: ++runs });
  await throttle.run(run);
  clock.advance(10_000);
  // 默认 15s 判定：仍节流
  assert.equal((await throttle.run(run)).throttled, true);
  // 声明 10s（切档）：解除，真实执行
  const short = await throttle.run(run, { intervalMs: 10_000 });
  assert.equal(short.throttled, false);
  assert.equal(short.summary.id, 2);
  assert.equal(runs, 2);
});

test('A-29 短冷却边界：完成 9.9s 时声明 10s 仍节流；retryAfterSec 按声明间隔计', async () => {
  const clock = createClock();
  const throttle = createThrottle({ now: clock.now });
  let runs = 0;
  const run = async () => ({ id: ++runs });
  await throttle.run(run);
  clock.advance(9_900);
  const result = await throttle.run(run, { intervalMs: 10_000 });
  assert.equal(result.throttled, true);
  assert.equal(result.retryAfterSec, 1);
  clock.advance(100);
  assert.equal((await throttle.run(run, { intervalMs: 10_000 })).throttled, false);
  assert.equal(runs, 2);
});

test('A-29 短冷却完成后节流起点统一：短冷却轮次完成同样写 lastCompletedAt，下一默认触发源按 15s 判定', async () => {
  const clock = createClock();
  const throttle = createThrottle({ now: clock.now });
  let runs = 0;
  const run = async () => ({ id: ++runs });
  await throttle.run(run); // t=0 完成
  clock.advance(10_000);
  await throttle.run(run, { intervalMs: 10_000 }); // t=10s 完成（写 lastCompletedAt=10s）
  clock.advance(5_000); // t=15s：距上一完成 5s
  assert.equal((await throttle.run(run)).throttled, true); // 默认 15s：节流
  clock.advance(10_000); // t=25s：距上一完成 15s
  assert.equal((await throttle.run(run)).throttled, false);
  assert.equal(runs, 3);
});

test('A-29 冷却剩余毫秒按声明间隔查询；cooldownRemainingMs 缺省仍为 minIntervalMs', async () => {
  const clock = createClock();
  const throttle = createThrottle({ now: clock.now });
  await throttle.run(async () => ({ id: 1 }));
  clock.advance(3_000);
  assert.equal(throttle.cooldownRemainingMs(), 12_000);
  assert.equal(throttle.cooldownRemainingMs(10_000), 7_000);
  assert.equal(throttle.cooldownRemainingMs(5_000), 2_000);
});

test('A-29 声明间隔不得低于红线 10 秒（RANGE_REFRESH_INTERVAL_MS 常量约束）', async () => {
  const { RANGE_REFRESH_INTERVAL_MS } = await import('../src/constants.js');
  assert.ok(RANGE_REFRESH_INTERVAL_MS >= 10_000, `RANGE_REFRESH_INTERVAL_MS=${RANGE_REFRESH_INTERVAL_MS}`);
});

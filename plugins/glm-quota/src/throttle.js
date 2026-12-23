/*
 * 节流、缓存与在途合并（安全红线 T-11，时钟可注入：test-plan 约定 2）：
 * - 单一节流器，对进入页面 / 手动 / 自动 / 归零四种触发源一律生效；间隔内返回缓存并标记节流。
 * - 在途合并：并发触发共享同一 Promise；每个代际最多一组在途（即 3 个上游请求）。
 * - 代际（configChanged / deactivate）推进后，旧在途请求返回的结果被丢弃，不回写缓存。
 * - 进程内不设任何后台定时出站（T-11-6）：只有页面请求到来才可能出站。
 * - 归零刷新的「仅一次」判定在页面侧（ui/format.js shouldTriggerZeroRefresh），本模块只保证不放大。
 */
import { MIN_REFRESH_INTERVAL_MS, RANGE_REFRESH_INTERVAL_MS } from './constants.js';

export function createThrottle({ now = () => Date.now(), minIntervalMs = MIN_REFRESH_INTERVAL_MS } = {}) {
  let generation = 0;
  let lastCompletedAt = 0; // 上一轮刷新完成时间（节流起点）
  let inFlight = null; // { promise, generation }
  let cache = null; // 已归一化的 summary（只含展示字段，不含 Key / 请求上下文，T-04-1）
  let cacheUpdatedAt = 0;

  /**
   * 剩余冷却（0.3.1 A-29：间隔由调用方按触发源声明——
   * 维度切换 / 自选应用声明 RANGE_REFRESH_INTERVAL_MS（10s，红线 T-11 下限），
   * 其余触发源（进入页面 / 手动 / 自动 / 归零）仍按 minIntervalMs（15s）。
   * 完成时刻统一记 lastCompletedAt，各触发源按自己的间隔判定；无独立时钟。
   */
  function cooldownRemainingMs(intervalMs = minIntervalMs) {
    if (!lastCompletedAt) return 0;
    return Math.max(0, intervalMs - (now() - lastCompletedAt));
  }

  function isThrottled(intervalMs = minIntervalMs) {
    return cache !== null && cooldownRemainingMs(intervalMs) > 0;
  }

  function throttledResponse(intervalMs = minIntervalMs) {
    return {
      summary: cache,
      updatedAt: cacheUpdatedAt,
      throttled: true,
      retryAfterSec: Math.max(1, Math.ceil(cooldownRemainingMs(intervalMs) / 1000)),
    };
  }

  /**
   * 节流 + 在途合并入口。
   * run: () => Promise<summary>（真实刷新，调用方保证每端点恰 1 次请求、不自动重试）。
   * options.bypassCooldown：一次性冷却绕过（T-28-2：成功使用重置卡后的追加刷新是唯一允许绕过冷却的路径，
   * 由调用方消费一次性标记后传入；页面无法设置——/refresh 不接受任何参数）。在途合并不受绕过影响。
   * options.intervalMs（0.3.1 A-29）：本触发源声明的冷却间隔（缺省 minIntervalMs）。
   *   仅用于节流判定；完成后的节流起点仍统一写 lastCompletedAt，下一个触发源按自己的间隔判定。
   *   上游上界：最短间隔触发源（切档 10s）× 每 15s 一轮 5 GET → 任何 60s 窗口 ≤ 30 请求，远低于宿主 120/分钟。
   * 返回 { summary, updatedAt, throttled, retryAfterSec?, staleGeneration?, fromThrottle? }。
   */
  async function run(run, { bypassCooldown = false, intervalMs = minIntervalMs } = {}) {
    const existing = inFlight;
    if (existing && existing.generation === generation) return existing.promise; // 在途合并
    if (!bypassCooldown && isThrottled(intervalMs)) return { ...throttledResponse(intervalMs), fromThrottle: true };
    const currentGeneration = generation;
    // 在第一个 await 之前把 Promise 放入在途表（T-11-2）。
    const promise = (async () => {
      try {
        const summary = await run();
        if (currentGeneration !== generation) {
          // 代际已推进（配置变更 / 停用）：丢弃结果，不回写缓存。
          return { summary: null, updatedAt: 0, throttled: false, staleGeneration: true };
        }
        cache = summary;
        cacheUpdatedAt = now();
        lastCompletedAt = now();
        return { summary, updatedAt: cacheUpdatedAt, throttled: false };
      } finally {
        if (inFlight && inFlight.generation === currentGeneration) inFlight = null;
      }
    })();
    inFlight = { promise, generation: currentGeneration };
    return promise;
  }

  return {
    get generation() {
      return generation;
    },
    get cache() {
      return cache;
    },
    get cacheUpdatedAt() {
      return cacheUpdatedAt;
    },
    get inFlight() {
      return inFlight;
    },
    get lastCompletedAt() {
      return lastCompletedAt;
    },
    cooldownRemainingMs,
    isThrottled,
    throttledResponse,
    run,
    /** 代际推进：清缓存与归零去重；在途结果由 run 内按代际丢弃。 */
    bumpGeneration() {
      generation += 1;
      cache = null;
      cacheUpdatedAt = 0;
      return generation;
    },
    /** 停用清理。 */
    reset() {
      inFlight = null;
      cache = null;
      cacheUpdatedAt = 0;
      lastCompletedAt = 0;
    },
  };
}

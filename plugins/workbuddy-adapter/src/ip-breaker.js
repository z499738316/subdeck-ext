/* IP 级熔断状态机（v0.3.9）：
 * 短滑动窗内 ≥ 阈值个「不同」账号接连命中同类上游拒绝（裸 403 / 裸 401 网关层 HTML），
 * 判定拦截对象是出口 IP/指纹而非账号 → 激活 fail-fast，轮转循环直接短路返回 503，
 * 不再逐号试（换号重试会把一次客户端请求放大 N 倍打向同一个被封的 IP，加重风控）。
 * 单号反复命中永不触发（那归账号级冷却管）；只数不同号。
 * 进程内状态、重启清零（窗口短，重建成本极低）。
 */
import { IP_BREAKER_WINDOW_MS, IP_BREAKER_THRESHOLD } from './constants.js';

export function createIpBreaker({ now = () => Date.now() } = {}) {
  let activeUntil = 0;
  const hits = new Map(); // accountId -> { kind, at }（仅保留窗口内的最近命中）

  function prune(nowMs) {
    for (const [id, hit] of hits) {
      if (nowMs - hit.at > IP_BREAKER_WINDOW_MS) hits.delete(id);
    }
  }

  return {
    /** 该账号刚刚命中一次上游拒绝（kind: 'waf' | 'auth'）。返回是否刚触发了熔断激活。 */
    record(accountId, kind) {
      const nowMs = now();
      prune(nowMs);
      hits.set(accountId, { kind, at: nowMs });
      const distinct = new Set();
      for (const hit of hits.values()) distinct.add(hit.kind === 'auth' ? `auth:${hit.at}` : hit.kind);
      // 判定只看「不同账号数」；kind 记录用于日志区分（同窗混两种也算多号证据）
      const distinctIds = new Set(hits.keys());
      if (distinctIds.size >= IP_BREAKER_THRESHOLD && nowMs >= activeUntil) {
        activeUntil = nowMs + IP_BREAKER_WINDOW_MS;
        return true;
      }
      return false;
    },

    /** 熔断激活中（新请求直接短路，不再选号出站）。 */
    isActive() {
      return now() < activeUntil;
    },

    /** 激活剩余毫秒（日志/响应用）。 */
    remainingMs() {
      return Math.max(0, activeUntil - now());
    },

    /** 测试/运维：重置状态。 */
    reset() {
      hits.clear();
      activeUntil = 0;
    },
  };
}

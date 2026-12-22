/*
 * 业务服务层：配置归一化、生命周期、summary 聚合查询、节流/缓存、页面 API 路由、使用重置卡写路径。
 * 安全红线：T-02（日志白名单）、T-03（错误固定文案）、T-04（缓存一致性/代际）、T-05（路由白名单）、
 * T-10（配置再校验）、T-11（节流/合并，进程内无后台定时出站）、T-12/T-13（只用宿主白名单 API）、
 * T-17（确认复核 / 在途互斥 / randomUUID）、T-18（待刷新门禁，写路由永不返回 401）、
 * T-19（出站形状：方法/路径/body 全部来自常量表）、T-20（上游原文不透传、结果未知门禁）、
 * T-26（intl 只读在后端强制）、T-28（追加刷新为唯一冷却绕过：一次性、有时效、不可叠加）、T-29（body 解析）。
 */
import { randomUUID } from 'node:crypto';
import {
  API_ROUTES,
  AUTO_REFRESH_MS,
  DEFAULT_CONFIG,
  CN_TIME_OFFSET_MS,
  ENDPOINT_NAMES,
  ERROR_MESSAGES,
  EXPIRY_MISSING_MESSAGE,
  EXPIRING_SOON_MS,
  MAX_PAGE_BODY_BYTES,
  PLUGIN_VERSION,
  REGION_LABELS,
  RESET_GROUPS,
  RESET_USE_BYPASS_WINDOW_MS,
  RESET_USE_MESSAGES,
  RESET_USE_REASONS,
  RESET_USE_REFRESH_DELAY_MS,
  ACTIVITY_WINDOW_DAYS,
  DETAIL_WINDOW_DAYS,
} from './constants.js';
import { UpstreamError } from './errors.js';
import { createLogger } from './logger.js';
import {
  extractExpiry,
  normalizeActivityResponse,
  normalizeQuotaLimitResponse,
  normalizeResetListResponse,
  normalizeUsageDetailResponse,
} from './normalize.js';
import { classifyUseOutcome, expireDisplayText, useMessageOf } from './reset.js';
import { createThrottle } from './throttle.js';
import { createUpstreamClient, shanghaiDayStart } from './upstream.js';
import { hasDangerousKey, isPlainObject, normalizeApiKey } from './validate.js';

/** 配置归一化（T-10）：region / autoRefresh 查表，非法回落默认；Key 不合规 → null（不出站）。 */
export function normalizeConfig(raw) {
  const source = isPlainObject(raw) ? raw : {};
  const apiKey = normalizeApiKey(source.apiKey);
  return {
    region: Object.hasOwn(REGION_LABELS, source.region) ? source.region : DEFAULT_CONFIG.region,
    autoRefresh: Object.hasOwn(AUTO_REFRESH_MS, source.autoRefresh)
      ? String(source.autoRefresh)
      : DEFAULT_CONFIG.autoRefresh,
    // Key 只在服务层闭包内持有（T-04-4）：不进缓存、不进日志、不进任何返回值。
    apiKey,
    apiKeyValid: apiKey !== null,
  };
}

function autoRefreshSecondsOf(config) {
  const ms = AUTO_REFRESH_MS[config.autoRefresh];
  return ms ? ms / 1000 : null; // off → null（页面显示「不自动刷新」）
}

function json(status, data) {
  return { status, contentType: 'application/json', body: JSON.stringify(data) };
}

function errorBody(status, code, message) {
  return json(status, { error: { code, message } });
}

/** 页面写路由统一响应形态（裁决 5：一律 HTTP 200 + result 封装，不用 401/4xx 承载业务结果）。 */
function resultBody({ ok, result, message, summary, updatedAt }) {
  return json(200, {
    ok,
    result,
    message,
    ...(summary !== undefined && summary !== null ? { summary } : {}),
    ...(Number.isFinite(updatedAt) && updatedAt > 0 ? { updatedAt } : {}),
  });
}

export function createService(options = {}) {
  const host = options.host;
  if (!host) throw new Error('host is required');
  const now = typeof options.now === 'function' ? options.now : () => Date.now();
  const httpRequest = options.httpRequest || ((req) => host.http.request(req));
  const upstream = createUpstreamClient({ httpRequest, timeoutMs: options.timeoutMs });
  const throttle = createThrottle({ now, minIntervalMs: options.minRefreshIntervalMs });
  // 追加刷新等待可注入（测试假时钟驱动，不真实 sleep；A-16 约 2 秒）。
  const delay = typeof options.delay === 'function' ? options.delay : (ms) => new Promise((resolve) => setTimeout(resolve, ms));
  let config = normalizeConfig(options.initialConfig);
  const log = createLogger(host, { getApiKey: () => config.apiKey || '' });
  // T-28-2：一次性冷却绕过标记（时间戳 >now 时下一次刷新绕过冷却；用后清零；页面不可设置）。
  let bypassCooldownUntil = 0;
  // T-18-4：使用后待刷新门禁——下一轮 reset/list 与 quota/limit 均成功的刷新完成之前，再次 use 一律拒绝。
  let awaitingResetRefresh = false;
  // R2 / A3：门禁只由「开始于使用请求完成之后」的刷新轮次解除——记录使用请求完成时刻与每轮真实刷新的开始时刻
  //（按 summary 对象关联；在途合并的多个调用方拿到同一 summary，即同一轮次）。使用前已在途的轮次晚到完成也不解除门禁。
  let resetGateNotBefore = 0;
  const roundStartedAt = new WeakMap();
  // T-17-1：进程内单一在途锁（两组共用一把），第一个 await 之前置位、finally 清除。
  let useInFlight = false;

  async function readConfig() {
    try {
      config = normalizeConfig(await host.config.get());
    } catch {
      // 配置读取失败：按未配置处理（零出站、不崩溃）。
      config = normalizeConfig({});
    }
    return config;
  }

  async function activate() {
    // T-11-6：启动只读配置，不发起上游请求。
    await readConfig();
    log.info('glm-quota activated', { version: PLUGIN_VERSION });
  }

  async function configChanged() {
    await readConfig();
    throttle.bumpGeneration();
    // 日志只带区服枚举（logger 白名单只放行 cn / intl），不带 config 对象。
    const { region } = config;
    log.info('glm-quota config reloaded', { region });
  }

  function deactivate() {
    throttle.bumpGeneration();
    throttle.reset();
  }

  /**
   * 单端点执行：出站 + 归一化；失败转固定类别（不向上抛、不含上游原文）。
   * 返回 { state: 'ok', data, rawData } | { state: 'error', category }（rawData 仅调用方闭包内使用）。
   */
  async function runBlock(endpoint, runner, normalizer) {
    let result;
    try {
      result = await runner();
    } catch (error) {
      const category = error instanceof UpstreamError ? error.category : 'network';
      log.warn('upstream query failed', { endpoint, category });
      return { state: 'error', category };
    }
    try {
      const at = now();
      const data = normalizer(result.data, at);
      return { state: 'ok', data, rawData: result.data, at };
    } catch {
      // 2xx 但结构不符 / 类型异常 → 格式已变化（T-03-3）。
      log.warn('upstream response format changed', { endpoint, category: 'format' });
      return { state: 'error', category: 'format' };
    }
  }

  /**
   * 区块视图（02 §5.2）：成功 → 白名单数据 + state ok；
   * 失败且有旧数据 → 保留旧数据 + state error + stale + lastOkAt；失败且无旧数据 → 仅固定错误。
   */
  function blockView(outcome, previousBlock) {
    if (outcome.state === 'ok') return { ...outcome.data, state: 'ok', updatedAt: outcome.at };
    const keep = previousBlock && previousBlock.state === 'ok';
    return {
      ...(keep ? previousBlock : {}),
      state: 'error',
      error: { code: outcome.category, message: ERROR_MESSAGES[outcome.category] },
      ...(keep ? { stale: true, lastOkAt: previousBlock.updatedAt } : {}),
    };
  }

  /** 未配置 / Key 不合规：零出站的空态 summary。 */
  function unconfiguredSummary(current) {
    return {
      configured: false,
      region: current.region,
      regionLabel: REGION_LABELS[current.region] || REGION_LABELS.cn,
      autoRefreshSec: autoRefreshSecondsOf(current),
      level: null,
      expiry: { available: false, message: EXPIRY_MISSING_MESSAGE },
      windows: null,
      updatedAt: 0,
      blocks: {
        quota: { state: 'empty' },
        reset: { state: 'empty' },
        activity: { state: 'empty' },
        detailModel: { state: 'empty' },
        detailMcp: { state: 'empty' },
      },
    };
  }

  /** 已配置但尚无任何数据：各区块 idle（页面显示骨架）。 */
  function idleSummary(current) {
    return {
      ...unconfiguredSummary(current),
      configured: true,
      blocks: {
        quota: { state: 'idle' },
        reset: { state: 'idle' },
        activity: { state: 'idle' },
        detailModel: { state: 'idle' },
        detailMcp: { state: 'idle' },
      },
    };
  }

  /** 重置卡组「使用」按钮判定（01 §3.2 启用条件 + 02 §4.1 优先级 + 裁决 3 过期数据文案；原因文案来自常量表）。 */
  function useEnablementOf({ supported, resetStale, group, quotaBlock }) {
    if (!supported) return null; // intl：页面不渲染按钮（#reset-intl 提示一次）
    if (resetStale) return { enabled: false, reason: RESET_USE_REASONS.stale_reset };
    if (!group || group.available <= 0) return { enabled: false, reason: RESET_USE_REASONS.no_cards };
    const limit = quotaBlock && quotaBlock.state === 'ok'
      ? (Array.isArray(quotaBlock.limits) ? quotaBlock.limits : []).find((item) => item.id === group.window)
      : null;
    if (!limit || !Number.isFinite(limit.used)) return { enabled: false, reason: RESET_USE_REASONS.quota_unavailable };
    if (limit.used <= 0) {
      return { enabled: false, reason: group.window === '5h' ? RESET_USE_REASONS.five_hour_unused : RESET_USE_REASONS.week_unused };
    }
    return { enabled: true, reason: null };
  }

  /** reset/list 归一化输出 + 额度区块 → 页面重置卡区块（02 §7.1 字段映射；选卡在后端，AC-18-2 最小集）。 */
  function resetBlockView(outcome, quotaBlock, nowMs, region) {
    const supported = region === 'cn'; // A-17 / T-26：intl 重置卡只读
    if (outcome.state !== 'ok') {
      const view = blockView(outcome, null);
      return { ...view, supported, groups: [] };
    }
    const data = outcome.data;
    const groups = RESET_GROUPS.map((groupDef) => {
      const normalized = data.groups.find((group) => group.resetType === groupDef.resetType) || null;
      const selected = normalized && normalized.selected ? normalized.selected : null;
      const expireText = selected ? expireDisplayText(selected.expireTime) : null;
      const nextExpire = selected && expireText
        ? {
            text: expireText,
            raw: selected.expireTime,
            // 「即将过期」= 距过期 ≤ 24 小时（01 §3.2；expireAt 按 +08:00 解析，可用卡必未过期）。
            expiringSoon: Number.isFinite(selected.expireAt) && selected.expireAt - nowMs <= EXPIRING_SOON_MS,
          }
        : null;
      const lastUsedText = groupDef.resetType === 'FIVE_HOUR' ? data.lastFiveHourResetTime : data.lastWeekResetTime;
      return {
        resetType: groupDef.resetType,
        window: groupDef.window,
        label: groupDef.label,
        available: normalized ? normalized.available : 0,
        nextExpire,
        lastUsedText: typeof lastUsedText === 'string' ? lastUsedText : null,
        // 将被消耗的卡（AC-18-2 最小集：recordId / grantType / 有效期文本；recordId 低敏可下发（T-27-2），
        // 页面只渲染 expireText、不回显卡记录标识（02 §16）；提交所需值由后端复核时从本缓存直接取用）。
        card: selected && expireText
          ? { recordId: selected.recordId, grantType: selected.grantType, expireText }
          : null,
        ...(normalized && normalized.truncated ? { truncated: true } : {}),
      };
    });
    const stale = Boolean(outcome.stale);
    return {
      state: 'ok',
      updatedAt: outcome.at,
      supported,
      groups: groups.map((group) => ({
        ...group,
        use: useEnablementOf({ supported, resetStale: false, group, quotaBlock }) || { enabled: false, reason: null },
      })),
      ...(data.truncated ? { truncated: true } : {}),
    };
  }

  /** 组装完成后的最终 reset 区块（含 use 判定；有旧数据保留时沿用旧 groups 但按钮按最新可靠性禁用）。 */
  function finalizeResetBlock(block, quotaBlock, resetStale, region) {
    const supported = region === 'cn';
    if (!block || block.state !== 'ok') {
      // 失败但有旧数据（stale）：保留旧组数据，按钮按「列表可能已过期」禁用（02 §6.1 / 裁决 3）。
      if (block && block.stale && Array.isArray(block.groups)) {
        return {
          ...block,
          supported,
          groups: block.groups.map((group) => ({
            ...group,
            use: useEnablementOf({ supported, resetStale: true, group, quotaBlock }) || { enabled: false, reason: null },
          })),
        };
      }
      return block;
    }
    return {
      ...block,
      supported,
      groups: (block.groups || []).map((group) => ({
        ...group,
        use: useEnablementOf({ supported, resetStale, group, quotaBlock }) || { enabled: false, reason: null },
      })),
    };
  }

  /**
   * 一轮全量刷新：恰 5 次 GET 并行、各恰 1 次请求、失败不自动重试（AC-16-1）；任一失败只影响对应区块。
   * 一轮 = quota/limit + reset/list + activity + usage-detail MODEL + usage-detail MCP（同路径两种 query）。
   * 返回 summary（已归一化、白名单字段、不含 Key）；失败区块保留上一份缓存里的旧数据（T-04-1）。
   */
  async function refreshOnce() {
    const roundStarted = now(); // 本轮真实刷新的开始时刻（R2 / A3：门禁解除以此为准）
    const current = config.apiKeyValid ? config : await readConfig();
    if (!current.apiKey) return unconfiguredSummary(current);
    const startedAt = now();
    // A-13 / 裁决 2：窗口为「含今天」的自然日窗口，日界按 Asia/Shanghai（+08:00）显式推算；终点恒为当前时刻。
    const activityStart = shanghaiDayStart(startedAt, ACTIVITY_WINDOW_DAYS - 1);
    const detailStart = shanghaiDayStart(startedAt, DETAIL_WINDOW_DAYS - 1);
    const { region } = current;
    const { apiKey } = current;
    const previous = throttle.cache;

    const [quota, resetList, activity, detailModel, detailMcp] = await Promise.all([
      runBlock(
        ENDPOINT_NAMES.quotaLimit,
        () => upstream.fetchQuotaLimit(region, apiKey),
        (data, ts) => normalizeQuotaLimitResponse(data, ts),
      ),
      runBlock(
        ENDPOINT_NAMES.resetList,
        () => upstream.fetchResetList(region, apiKey),
        (data, ts) => normalizeResetListResponse(data, { nowMs: ts, offsetMs: CN_TIME_OFFSET_MS }),
      ),
      runBlock(
        ENDPOINT_NAMES.activity,
        () => upstream.fetchActivity(region, apiKey, activityStart, startedAt),
        (data) => normalizeActivityResponse(data, { startMs: activityStart, endMs: startedAt, offsetMs: CN_TIME_OFFSET_MS }),
      ),
      runBlock(
        ENDPOINT_NAMES.detailModel,
        () => upstream.fetchUsageDetail(region, apiKey, 'MODEL', detailStart, startedAt),
        (data) => normalizeUsageDetailResponse(data, { usageType: 'MODEL', region, startMs: detailStart }),
      ),
      runBlock(
        ENDPOINT_NAMES.detailMcp,
        () => upstream.fetchUsageDetail(region, apiKey, 'MCP', detailStart, startedAt),
        (data) => normalizeUsageDetailResponse(data, { usageType: 'MCP', region, startMs: detailStart }),
      ),
    ]);
    const updatedAt = now();
    const prevBlocks = previous?.blocks || {};
    // 到期字段以真实响应为准（AC-04）：接口给出可识别字段才 available；原始响应只在本闭包内使用。
    const expiry = quota.state === 'ok'
      ? (() => {
          const found = extractExpiry(quota.rawData, updatedAt);
          return found ? { available: true, ...found } : { available: false, message: EXPIRY_MISSING_MESSAGE };
        })()
      : previous?.expiry || { available: false, message: EXPIRY_MISSING_MESSAGE };
    const quotaView = blockView(quota, prevBlocks.quota);
    const resetView = resetList.state === 'ok'
      ? resetBlockView(resetList, quotaView, updatedAt, region)
      // 失败且有旧数据：保留旧组数据 + stale（按钮按过期数据禁用）；无旧数据 → 仅固定错误、无组（页面渲染错误块）。
      : { ...blockView(resetList, prevBlocks.reset), supported: region === 'cn' };
    const resetStale = Boolean(resetView.stale);
    const summary = {
      configured: true,
      region,
      regionLabel: REGION_LABELS[region] || REGION_LABELS.cn,
      autoRefreshSec: autoRefreshSecondsOf(current),
      level: quota.state === 'ok' ? quota.data.level : previous?.level ?? null,
      expiry,
      windows: {
        activity: { start: activityStart, end: startedAt },
        detail: { start: detailStart, end: startedAt },
      },
      updatedAt,
      blocks: {
        quota: quotaView,
        reset: finalizeResetBlock(resetView, quotaView, resetStale, region),
        activity: blockView(activity, prevBlocks.activity),
        detailModel: blockView(detailModel, prevBlocks.detailModel),
        detailMcp: blockView(detailMcp, prevBlocks.detailMcp),
      },
    };
    roundStartedAt.set(summary, roundStarted); // 不进返回体：仅服务闭包内用于门禁解除判定
    return summary;
  }

  /**
   * 节流 + 在途合并入口（T-11-1/2）。不读取任何页面入参（T-05-2）。
   * bypassCooldown 只能来自插件内部一次性标记（使用成功后的追加刷新，T-28-2）；/refresh 不接受任何参数。
   */
  async function refresh() {
    const bypass = bypassCooldownUntil > now();
    if (bypass) bypassCooldownUntil = 0; // 一次性：消费即作废（不可叠加）
    const result = await throttle.run(refreshOnce, { bypassCooldown: bypass });
    if (result.staleGeneration) {
      return { ok: false, error: { code: 'stale_generation', message: '配置已变更，请重新刷新' } };
    }
    // T-18-4 门禁解除：一轮 reset/list 与 quota/limit 均成功的刷新完成后解除（失败 / 部分失败则保持）。
    // R2 / A3：且该轮必须开始于使用请求完成之后（resetGateNotBefore）——使用前已在途、晚到完成的轮次
    // 携带的是使用前数据，不得据此解除门禁；冷却期内返回的旧缓存同理（其轮次开始时刻更早）。
    const summary = result.summary;
    const startedAt = summary ? roundStartedAt.get(summary) : undefined;
    if (
      awaitingResetRefresh
      && startedAt !== undefined
      && startedAt >= resetGateNotBefore
      && summary.blocks?.reset?.state === 'ok'
      && summary.blocks?.quota?.state === 'ok'
      && !summary.blocks.reset.stale
      && !summary.blocks.quota.stale
    ) {
      awaitingResetRefresh = false;
    }
    return {
      ok: true,
      summary: result.summary,
      updatedAt: result.updatedAt,
      throttled: Boolean(result.throttled),
      retryAfterSec: result.throttled ? result.retryAfterSec : 0,
    };
  }

  // ---------- 使用重置卡（唯一写操作；01 §3.2 / T-17～T-20 / T-24 / T-26 / T-28 / T-29） ----------

  /**
   * 写路由入参解析（T-29；裁决 1：页面仅传 { resetType }，recordId / grantType / requestId / targetType
   * 由插件后端提供或生成，任何多余键 400 而不是静默忽略）。
   * 返回 { resetType } | null（非法 → 400 固定错误体）。
   */
  function parseUseRequestBody(request) {
    const raw = request?.body;
    const contentType = String(request?.contentType || '').toLowerCase();
    if (typeof raw !== 'string' || raw === '') return null; // 缺少入参
    // 宿主对无请求体请求在非 JSON content-type 下可能转发字符串 "[object Object]"：视为缺少入参。
    if (raw === '[object Object]' && contentType !== 'application/json') return null;
    if (raw.length > MAX_PAGE_BODY_BYTES) return null; // 先判长度再解析（T-29-2）
    let parsed;
    try {
      parsed = JSON.parse(raw);
    } catch {
      return null;
    }
    if (!isPlainObject(parsed)) return null; // 扁平普通对象；嵌套 / 数组 / 标量拒绝
    for (const key of Object.keys(parsed)) {
      if (key === '__proto__' || key === 'constructor' || key === 'prototype') return null;
    }
    const keys = Object.keys(parsed);
    if (keys.length !== 1 || !Object.hasOwn(parsed, 'resetType')) return null; // 多余键 400
    if (parsed.resetType !== 'FIVE_HOUR' && parsed.resetType !== 'WEEK') return null;
    return { resetType: parsed.resetType };
  }

  /**
   * 确认时复核（T-17-2，同步执行、无 await，依据当前缓存）：
   * reset 区块成功且未标过期、该组存在可用卡（最早过期者优先，recordId / grantType 取自缓存中已校验记录）、
   * quota 区块成功且对应窗口 used > 0。返回 { card, window } | null（任一不满足）。
   */
  function reviewUseRequest(resetType, cache) {
    if (!isPlainObject(cache) || cache.configured !== true) return null;
    const resetBlock = cache.blocks?.reset;
    const quotaBlock = cache.blocks?.quota;
    if (!resetBlock || resetBlock.state !== 'ok' || resetBlock.stale) return null;
    if (!quotaBlock || quotaBlock.state !== 'ok' || quotaBlock.stale) return null;
    const groupDef = RESET_GROUPS.find((group) => group.resetType === resetType);
    if (!groupDef) return null;
    const group = Array.isArray(resetBlock.groups)
      ? resetBlock.groups.find((item) => item.resetType === resetType)
      : null;
    if (!group || group.available <= 0 || !isPlainObject(group.card)) return null;
    if (typeof group.card.recordId === 'undefined' || group.card.recordId === null) return null;
    if (typeof group.card.grantType !== 'string' || !group.card.grantType) return null;
    const limit = Array.isArray(quotaBlock.limits)
      ? quotaBlock.limits.find((item) => item.id === groupDef.window)
      : null;
    if (!limit || !Number.isFinite(limit.used) || limit.used <= 0) return null;
    return { card: group.card, window: groupDef.window };
  }

  /** 追加刷新后该窗口已用仍 > 0 → 成功文案追加「额度尚未更新」（AC-11-8）。 */
  function usedOfWindow(summary, window) {
    const limit = (summary?.blocks?.quota?.limits || []).find((item) => item.id === window);
    return limit && Number.isFinite(limit.used) ? limit.used : null;
  }

  /** UpstreamError 类别 → use 结果类别（R2 / A1：仅鉴权与限流为明确失败；网络 / 宿主拒绝 / 服务端失败等一律结果未知）。 */
  function outcomeOfCategory(category) {
    if (category === 'auth' || category === 'rate_limit') return category;
    return 'unknown';
  }

  /** 置待刷新门禁并记录时点：只有开始于此时刻之后的刷新轮次才能解除（R2 / A3）。 */
  function openResetGate() {
    awaitingResetRefresh = true;
    resetGateNotBefore = now();
  }

  /** 等待当前在途的刷新轮次结束（R2 / A3：追加刷新不得并入使用前已在途的轮次，否则拿到使用前数据且绕过标记被吞）。 */
  async function waitForInflightRound() {
    const existing = throttle.inFlight;
    if (!existing) return;
    try {
      await existing.promise;
    } catch {
      /* 在途轮次失败不影响追加刷新继续（冷却期保证其后不会立刻再有新轮次） */
    }
  }

  /**
   * POST /reset-use：复核 → 恰 1 次 POST（postOnce 零重放）→ 结果三态 → 成功后一次性绕过冷却的追加刷新。
   * 结果口径（R2 / A1）：成功；明确失败 = auth / rate_limit / business（不置门禁）；
   * 结果未知 = unknown（超时、网络中断、宿主拒绝、不可解析、5xx、2xx 形状异常——置门禁且文案不提示重试）。
   * 成功后同样置门禁，直到「开始于使用请求完成之后」的刷新成功才解除（R2 / A3）。
   */
  async function handleResetUse(request) {
    const input = parseUseRequestBody(request);
    if (!input) return errorBody(400, 'bad_request', '请求参数无效'); // T-29-3：固定错误体、不含入参回显
    const respond = (payload) => resultBody(payload);

    // T-18-4 待刷新门禁：结果未知 / 成功后，在使用完成之后开始的刷新成功之前一律拒绝（裁决 2；文案不表述为可直接重试）。
    if (awaitingResetRefresh) {
      return respond({ ok: false, result: 'pending_refresh', message: RESET_USE_MESSAGES.pending_refresh });
    }
    // T-17-1 并发互斥（全局单锁，两组共用）。R2 / A4：检查与置位在同一同步段完成，且先于本函数内的任何 await
    //（下方配置重读是条件性 await）——消除「检查通过 → await → 置位」之间的竞态窗口；此后全部路径（含早退）经 finally 释放。
    if (useInFlight) {
      return respond({ ok: false, result: 'in_progress', message: RESET_USE_MESSAGES.in_progress });
    }
    useInFlight = true;
    try {
      const current = config.apiKeyValid ? config : await readConfig();
      if (!current.apiKey) {
        return respond({ ok: false, result: 'auth', message: RESET_USE_MESSAGES.auth });
      }
      // T-26-1：intl 只读在后端强制（零出站）；页面能力标志由 summary.blocks.reset.supported 下发。
      if (current.region !== 'cn') {
        return respond({ ok: false, result: 'unsupported', message: RESET_USE_MESSAGES.unsupported });
      }

      const generationAtCheck = throttle.generation;
      // 确认时复核（T-17-2，同步、无 await；依据当前缓存）。取卡直接用缓存的最早过期可用卡（裁决 1）。
      const review = reviewUseRequest(input.resetType, throttle.cache);
      if (!review) {
        return respond({ ok: false, result: 'card_unavailable', message: RESET_USE_MESSAGES.card_unavailable });
      }
      // T-17-3：出站前比对配置代际；复核通过到发出 POST 之间无任何可被页面影响的 await。
      if (throttle.generation !== generationAtCheck) {
        return respond({ ok: false, result: 'stale_config', message: RESET_USE_MESSAGES.stale_config });
      }
      const requestId = randomUUID(); // T-17-4：每次点击「确认使用」新值；宿主重定向重放同 body（幂等键稳定）
      log.info('reset card use started', { resetType: input.resetType });
      let outcome;
      try {
        const response = await upstream.useResetCard({
          region: current.region,
          apiKey: current.apiKey,
          resetType: input.resetType,
          recordId: review.card.recordId,
          grantType: review.card.grantType,
          requestId,
        });
        // T-20-1：成功判定严格相等 code === 200 && success === true；响应体只投影 code/success（T-20-5）。
        if (response.kind === 'parsed') {
          outcome = classifyUseOutcome({ httpStatus: 200, code: response.data.code, success: response.data.success });
        } else if (response.kind === 'parse_failed') {
          outcome = 'unknown'; // 2xx 但不可解析：结果未知（可能已消耗，进入待刷新门禁）
        } else {
          outcome = classifyUseOutcome({ httpStatus: response.status }); // 非 2xx：401/403/429/其余 4xx 为明确失败；5xx 等结果未知
        }
      } catch (error) {
        outcome = error instanceof UpstreamError ? outcomeOfCategory(error.category) : 'unknown';
      }
      // 日志只含窗口类型与结果类别（T-27-1：meta 白名单只有 resetType / outcome；不含卡记录标识 / 上游原文 / URL）。
      log.info('reset card use finished', { resetType: input.resetType, outcome });

      if (outcome !== 'success') {
        if (outcome === 'unknown') openResetGate(); // 裁决 2 / R2-A1：结果未知（含 5xx、2xx 形状异常）进入待刷新门禁
        return respond({ ok: false, result: outcome, message: useMessageOf(outcome, input.resetType) });
      }

      // 成功：置门禁（时点 = 使用请求完成）→ 等待约 2 秒（A-16）→ 等在途轮次结束 → 一次性绕过冷却追加恰好 1 轮新刷新
      //（T-28-2 唯一绕过路径；R2 / A3：不并入使用前已在途的轮次，保证这一轮反映使用后状态）。
      openResetGate();
      await delay(RESET_USE_REFRESH_DELAY_MS);
      await waitForInflightRound();
      bypassCooldownUntil = now() + RESET_USE_BYPASS_WINDOW_MS;
      let summary = null;
      let updatedAt = 0;
      try {
        const refreshed = await refresh();
        if (refreshed.ok && refreshed.summary) {
          summary = refreshed.summary;
          updatedAt = refreshed.updatedAt;
        }
      } catch {
        summary = null; // 追加刷新失败：保留成功文案，不追加「尚未更新」提示（区块错误由区块级降级呈现）
      }
      let message = useMessageOf('success', input.resetType);
      // 「额度尚未更新」追加条件：追加刷新成功且 reset + quota 均 ok，该窗口已用仍 > 0（AC-11-8）。
      const refreshUsable = Boolean(summary)
        && summary.blocks?.reset?.state === 'ok'
        && summary.blocks?.quota?.state === 'ok';
      const used = refreshUsable ? usedOfWindow(summary, review.window) : null;
      if (used !== null && used > 0) message += RESET_USE_MESSAGES.not_updated;
      return respond({ ok: true, result: 'success', message, summary, updatedAt });
    } finally {
      useInFlight = false; // T-17-1：finally 清除（含全部早退路径）
    }
  }

  // ---------- 页面 API（T-05：路由白名单；/status、/refresh 零入参不变） ----------

  function statusPayload(summary, throttled = false, retryAfterSec = 0) {
    return { ok: true, summary, updatedAt: summary?.updatedAt || 0, throttled, retryAfterSec };
  }

  /** GET /status：只读当前缓存，不触发出站。 */
  async function handleStatus() {
    const cache = throttle.cache;
    if (cache) {
      const cooldown = throttle.cooldownRemainingMs();
      return json(
        200,
        statusPayload(
          cache,
          cooldown > 0,
          cooldown > 0 ? Math.max(1, Math.ceil(cooldown / 1000)) : 0,
        ),
      );
    }
    const current = config.apiKeyValid ? config : await readConfig();
    return json(
      200,
      statusPayload(current.apiKey ? idleSummary(current) : unconfiguredSummary(current)),
    );
  }

  /** POST /refresh：节流刷新；query / body / headers 一律忽略（T-05 / T-28-2：不接受 force 等参数）。 */
  async function handleRefresh() {
    const result = await refresh();
    if (!result.ok) {
      return errorBody(409, result.error.code, result.error.message);
    }
    return json(
      200,
      statusPayload(result.summary, result.throttled, result.retryAfterSec),
    );
  }

  function route(method, path) {
    if (path === API_ROUTES.status.path) {
      return method === API_ROUTES.status.method ? handleStatus() : errorBody(405, 'method_not_allowed', '方法不允许');
    }
    if (path === API_ROUTES.refresh.path) {
      return method === API_ROUTES.refresh.method ? handleRefresh() : errorBody(405, 'method_not_allowed', '方法不允许');
    }
    return errorBody(404, 'not_found', '接口不存在');
  }

  async function handleApi(request) {
    try {
      const method = String(request?.method || 'GET').toUpperCase();
      const rawPath = String(request?.path || '/');
      // 宿主契约中 path 不含 query（query 单独放在 request.query）；含 ? / # 的路径不是合法形态，直接拒绝。
      if (rawPath.includes('\\') || rawPath.includes('?') || rawPath.includes('#') || /[\u0000-\u001f\u007f]/.test(rawPath)) {
        return errorBody(400, 'bad_request', '请求路径无效');
      }
      // T-05-2：/status 与 /refresh 只认 method 与 path（body/query/headers 不读取）；
      // 仅写路由 /reset-use 解析 request.body（T-29-1）。
      if (rawPath === API_ROUTES.resetUse.path) {
        if (method !== API_ROUTES.resetUse.method) {
          return errorBody(405, 'method_not_allowed', '方法不允许');
        }
        return await handleResetUse(request);
      }
      return await route(method, rawPath);
    } catch {
      // T-02-4：顶层兜底，一切异常映射为固定错误体（不携带堆栈 / 上游原文）。
      return errorBody(500, 'internal', '插件处理失败');
    }
  }

  return {
    activate,
    deactivate,
    configChanged,
    handleApi,
    /** 测试与内部诊断用（不含 Key）。 */
    _test: {
      throttle,
      configState: () => ({ region: config.region, autoRefresh: config.autoRefresh, apiKeyValid: config.apiKeyValid }),
    },
  };
}

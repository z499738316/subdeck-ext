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
  MAX_RANGE_DAYS,
  RANGE_DEFAULTS,
  RANGE_PRESETS,
  RANGE_REFRESH_INTERVAL_MS,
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
import { applyRangeInput, rangeSummaryOf, resolveRangeInput, windowOfRange } from './ranges.js';
import { classifyUseOutcome, expireDisplayText, useMessageOf, validRecordId } from './reset.js';
import { createThrottle } from './throttle.js';
import { createUpstreamClient } from './upstream.js';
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
  // 0.3.0（T-32-1）：与 summary 同一轮的全量可用卡索引（含 expireAt；只存服务闭包、不下发页面；
  // 页面可见 cards[] 仍受 T-34 最小集约束）。确认时的 recordId 归属与过期复查都以此为唯一数据源。
  const cardIndexBySummary = new WeakMap();
  // T-17-1：进程内单一在途锁（两组共用一把），第一个 await 之前置位、finally 清除。
  let useInFlight = false;
  // 0.3.0 统计维度（A-25）：两区块各自的生效档位状态（仅内存；默认 活跃度 last7 / 明细 last3）。
  // 只在刷新轮次真正执行（非节流、非在途合并）时应用页面提交的维度入参（AC-27-2/3）；配置变更保留当前档位。
  let rangeState = {
    activity: { preset: RANGE_DEFAULTS.activity },
    detail: { preset: RANGE_DEFAULTS.detail },
  };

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
    rangeState = {
      activity: { preset: RANGE_DEFAULTS.activity },
      detail: { preset: RANGE_DEFAULTS.detail },
    };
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

  /** 当前生效维度的回显对象（summary.ranges；空态 / idle 也给出默认档，页面据此回显选中态）。 */
  function rangesSnapshot(atMs, fallback = {}) {
    return {
      activity: rangeSummaryOf('activity', rangeState.activity, atMs, { fallback: Boolean(fallback.activity) }),
      detail: rangeSummaryOf('detail', rangeState.detail, atMs, { fallback: Boolean(fallback.detail) }),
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
      ranges: rangesSnapshot(now()),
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
      const normalizedCards = normalized && Array.isArray(normalized.cards) ? normalized.cards : [];
      // 0.3.0（A-26）：每组下发按到期升序的可用卡列表 cards[]（最小集 { recordId, grantType, expireText, expiringSoon }，
      // 已按 A-15 过滤；recordId 低敏可下发（T-27-2），页面不回显为文本、只作 radio value 与内存态）；
      // 保留 card = cards[0]（0.2.x 兼容字段）。
      const cards = [];
      for (const card of normalizedCards) {
        const expireText = expireDisplayText(card.expireTime);
        if (!expireText) continue;
        cards.push({
          recordId: card.recordId,
          grantType: card.grantType,
          expireText,
          // 「即将过期」= 距过期 ≤ 24 小时（01 §3.2 / 裁决 1：后端按 +08:00 解析的 expireAt 与当前时刻比较，页面不做时区换算）。
          expiringSoon: Number.isFinite(card.expireAt) && card.expireAt - nowMs <= EXPIRING_SOON_MS,
        });
      }
      const firstCard = cards.length > 0 ? cards[0] : null;
      const firstRaw = normalizedCards.length > 0 ? normalizedCards[0] : null;
      const nextExpire = firstCard && firstRaw
        ? { text: firstCard.expireText, raw: firstRaw.expireTime, expiringSoon: firstCard.expiringSoon }
        : null;
      const lastUsedText = groupDef.resetType === 'FIVE_HOUR' ? data.lastFiveHourResetTime : data.lastWeekResetTime;
      return {
        resetType: groupDef.resetType,
        window: groupDef.window,
        label: groupDef.label,
        available: normalized ? normalized.available : 0,
        nextExpire,
        lastUsedText: typeof lastUsedText === 'string' ? lastUsedText : null,
        // 默认将被消耗的卡（= cards[0]；AC-18-2 最小集：recordId / grantType / 有效期文本）。
        card: firstCard
          ? { recordId: firstCard.recordId, grantType: firstCard.grantType, expireText: firstCard.expireText }
          : null,
        cards,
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
   * 一轮（0.3.2 预取）：quota/limit + reset/list + activity×预设档 + usage-detail MODEL×预设档 + usage-detail
   * MCP×预设档，全部并行（11 GET；生效档为 custom 时再加该窗口 3 个请求）。失败区块保留上一份缓存里的旧数据（T-04-1）。
   * 返回 summary（已归一化、白名单字段、不含 Key）。
   */
  async function refreshOnce(fallback = {}) {
    const roundStarted = now(); // 本轮真实刷新的开始时刻（R2 / A3：门禁解除以此为准）
    const current = config.apiKeyValid ? config : await readConfig();
    if (!current.apiKey) return unconfiguredSummary(current);
    const startedAt = now();
    // A-25（0.3.0）：两区块各自的生效档位窗口，日界按 Asia/Shanghai（+08:00）显式推算；终点恒不晚于当前时刻。
    // T-36-4 纵深防御：出站前断言窗口不变量（有限、start ≤ end ≤ now、跨度 ≤ 90 天），任一不成立则按默认窗口出站。
    const usableWindow = (win) => Boolean(win)
      && Number.isFinite(win.startMs) && Number.isFinite(win.endMs)
      && win.startMs <= win.endMs && win.endMs <= startedAt
      && (win.endMs - win.startMs) <= MAX_RANGE_DAYS * 86_400_000;
    const effectiveFallback = { ...fallback };
    let activityWindow = windowOfRange('activity', rangeState.activity, startedAt);
    if (!usableWindow(activityWindow)) {
      activityWindow = windowOfRange('activity', { preset: RANGE_DEFAULTS.activity }, startedAt);
      effectiveFallback.activity = true;
    }
    let detailWindow = windowOfRange('detail', rangeState.detail, startedAt);
    if (!usableWindow(detailWindow)) {
      detailWindow = windowOfRange('detail', { preset: RANGE_DEFAULTS.detail }, startedAt);
      effectiveFallback.detail = true;
    }
    const { region } = current;
    const { apiKey } = current;
    const previous = throttle.cache;
    const prevBlocks = previous?.blocks || {};

    // 0.3.2（A-30）预取窗口集：预设档恒拉（页面本地切档零出站的依据）+ 生效 custom 窗口（若非 custom 则省）。
    // 生效档窗口包含在对应预设档集合中（预设档）或单独追加（custom）。
    const activityPresets = RANGE_PRESETS.activity.filter((preset) => preset !== 'custom');
    const detailPresets = RANGE_PRESETS.detail.filter((preset) => preset !== 'custom');
    const windowsOf = (block, preset) => {
      const win = windowOfRange(block, { preset }, startedAt);
      return usableWindow(win) ? win : null;
    };

    // 每轮请求清单：{ key, endpoint, runner, normalizer }；key 用于 byRange 归位与端点名区分。
    const jobs = [
      { key: 'quota', endpoint: ENDPOINT_NAMES.quotaLimit, runner: () => upstream.fetchQuotaLimit(region, apiKey), normalizer: (data, ts) => normalizeQuotaLimitResponse(data, ts) },
      { key: 'reset', endpoint: ENDPOINT_NAMES.resetList, runner: () => upstream.fetchResetList(region, apiKey), normalizer: (data, ts) => normalizeResetListResponse(data, { nowMs: ts, offsetMs: CN_TIME_OFFSET_MS }) },
    ];
    const activityJobs = {}; // preset → jobs 下标
    const detailModelJobs = {};
    const detailMcpJobs = {};
    for (const preset of activityPresets) {
      const win = windowsOf('activity', preset);
      if (!win) continue;
      activityJobs[preset] = jobs.length;
      jobs.push({
        key: `activity:${preset}`,
        endpoint: ENDPOINT_NAMES.activity,
        runner: () => upstream.fetchActivity(region, apiKey, win.startMs, win.endMs),
        normalizer: (data) => normalizeActivityResponse(data, { startMs: win.startMs, endMs: win.endMs, offsetMs: CN_TIME_OFFSET_MS }),
        window: { start: win.startMs, end: win.endMs },
      });
    }
    if (rangeState.activity.preset === 'custom' && usableWindow(activityWindow)) {
      jobs.push({
        key: 'activity:custom',
        endpoint: ENDPOINT_NAMES.activity,
        runner: () => upstream.fetchActivity(region, apiKey, activityWindow.startMs, activityWindow.endMs),
        normalizer: (data) => normalizeActivityResponse(data, { startMs: activityWindow.startMs, endMs: activityWindow.endMs, offsetMs: CN_TIME_OFFSET_MS }),
        window: { start: activityWindow.startMs, end: activityWindow.endMs },
      });
    }
    for (const preset of detailPresets) {
      const win = windowsOf('detail', preset);
      if (!win) continue;
      detailModelJobs[preset] = jobs.length;
      detailMcpJobs[preset] = jobs.length + 1;
      jobs.push({
        key: `detailModel:${preset}`,
        endpoint: ENDPOINT_NAMES.detailModel,
        runner: () => upstream.fetchUsageDetail(region, apiKey, 'MODEL', win.startMs, win.endMs),
        normalizer: (data) => normalizeUsageDetailResponse(data, { usageType: 'MODEL', region, startMs: win.startMs }),
        window: { start: win.startMs, end: win.endMs },
      });
      jobs.push({
        key: `detailMcp:${preset}`,
        endpoint: ENDPOINT_NAMES.detailMcp,
        runner: () => upstream.fetchUsageDetail(region, apiKey, 'MCP', win.startMs, win.endMs),
        normalizer: (data) => normalizeUsageDetailResponse(data, { usageType: 'MCP', region, startMs: win.startMs }),
        window: { start: win.startMs, end: win.endMs },
      });
    }
    if (rangeState.detail.preset === 'custom' && usableWindow(detailWindow)) {
      jobs.push({
        key: 'detailModel:custom',
        endpoint: ENDPOINT_NAMES.detailModel,
        runner: () => upstream.fetchUsageDetail(region, apiKey, 'MODEL', detailWindow.startMs, detailWindow.endMs),
        normalizer: (data) => normalizeUsageDetailResponse(data, { usageType: 'MODEL', region, startMs: detailWindow.startMs }),
        window: { start: detailWindow.startMs, end: detailWindow.endMs },
      });
      jobs.push({
        key: 'detailMcp:custom',
        endpoint: ENDPOINT_NAMES.detailMcp,
        runner: () => upstream.fetchUsageDetail(region, apiKey, 'MCP', detailWindow.startMs, detailWindow.endMs),
        normalizer: (data) => normalizeUsageDetailResponse(data, { usageType: 'MCP', region, startMs: detailWindow.startMs }),
        window: { start: detailWindow.startMs, end: detailWindow.endMs },
      });
    }

    // 0.3.2b：有界并行执行（≤6 在途）——宿主 http.request 单插件并发上限 8（≥8 直接 rate_limited 无排队），
    // 一轮 11 请求全并行必撞限；6 留出余量，按顺序复用空闲槽（每轮请求数不变，仅并行度受控）。
    const OUTBOUND_CONCURRENCY = 6;
    let nextJob = 0;
    const results = new Array(jobs.length);
    await Promise.all(
      Array.from({ length: Math.min(OUTBOUND_CONCURRENCY, jobs.length) }, async () => {
        while (nextJob < jobs.length) {
          const index = nextJob++;
          results[index] = await runBlock(jobs[index].endpoint, jobs[index].runner, (data, ts) => jobs[index].normalizer(data, ts));
        }
      }),
    );
    const outcomes = results;
    const outcomeOf = (index) => outcomes[index];
    const quota = outcomeOf(0);
    const resetList = outcomeOf(1);
    const updatedAt = now();
    // 到期字段以真实响应为准（AC-04）：接口给出可识别字段才 available；原始响应只在本闭包内使用。
    const expiry = quota.state === 'ok'
      ? (() => {
          const found = extractExpiry(quota.rawData, updatedAt);
          return found ? { available: true, ...found } : { available: false, message: EXPIRY_MISSING_MESSAGE };
        })()
      : previous?.expiry || { available: false, message: EXPIRY_MISSING_MESSAGE };
    // 0.3.0（T-32-1 / T-33-3）：本轮 reset/list 成功时记录全量已校验可用卡（去重后、含 expireAt），
    // 与即将下发的 summary 绑定；失败轮不发索引（确认复核 fail-closed → card_unavailable）。
    const resetCardIndex = resetList.state === 'ok'
      ? (() => {
          const index = { FIVE_HOUR: [], WEEK: [] };
          for (const group of resetList.data.groups || []) {
            if (!Object.hasOwn(index, group.resetType)) continue;
            index[group.resetType] = (Array.isArray(group.cards) ? group.cards : []).map((card) => ({
              recordId: card.recordId,
              grantType: card.grantType,
              expireAt: card.expireAt,
            }));
          }
          return index;
        })()
      : null;
    const quotaView = blockView(quota, prevBlocks.quota);
    const resetView = resetList.state === 'ok'
      ? resetBlockView(resetList, quotaView, updatedAt, region)
      // 失败且有旧数据：保留旧组数据 + stale（按钮按过期数据禁用）；无旧数据 → 仅固定错误、无组（页面渲染错误块）。
      : { ...blockView(resetList, prevBlocks.reset), supported: region === 'cn' };
    const resetStale = Boolean(resetView.stale);
    // 0.3.2（A-30）预取缓存：每档 { block, window }；生效档 block 同时放 blocks.*（页面兼容），其余档仅 byRange。
    // 失败档保留上一份 byRange 对应档的旧 block（与 blocks.* 的 stale 语义一致）。
    const prevByRange = previous?.byRange || null;
    const activityByRange = {};
    for (const preset of Object.keys(activityJobs)) {
      const outcome = outcomeOf(activityJobs[preset]);
      activityByRange[preset] = {
        block: blockView(outcome, prevByRange?.activity?.[preset]?.block || prevBlocks.activity),
        window: jobs[activityJobs[preset]].window,
      };
    }
    if (rangeState.activity.preset === 'custom' && usableWindow(activityWindow)) {
      const idx = jobs.findIndex((job) => job.key === 'activity:custom');
      activityByRange.custom = {
        block: blockView(outcomeOf(idx), prevByRange?.activity?.custom?.block || prevBlocks.activity),
        window: { start: activityWindow.startMs, end: activityWindow.endMs },
      };
    }
    const detailByRange = {};
    for (const preset of Object.keys(detailModelJobs)) {
      const modelOutcome = outcomeOf(detailModelJobs[preset]);
      const mcpOutcome = outcomeOf(detailMcpJobs[preset]);
      detailByRange[preset] = {
        block: blockView(modelOutcome, prevByRange?.detail?.[preset]?.block || prevBlocks.detailModel),
        mcpBlock: blockView(mcpOutcome, prevByRange?.detail?.[preset]?.mcpBlock || prevBlocks.detailMcp),
        window: jobs[detailModelJobs[preset]].window,
      };
    }
    if (rangeState.detail.preset === 'custom' && usableWindow(detailWindow)) {
      const idx = jobs.findIndex((job) => job.key === 'detailModel:custom');
      detailByRange.custom = {
        block: blockView(outcomeOf(idx), prevByRange?.detail?.custom?.block || prevBlocks.detailModel),
        mcpBlock: blockView(outcomeOf(idx + 1), prevByRange?.detail?.custom?.mcpBlock || prevBlocks.detailMcp),
        window: { start: detailWindow.startMs, end: detailWindow.endMs },
      };
    }
    // 生效档 block：预设档从预取结果直接取（同一次请求，不重复出站）；custom 从追加请求取。
    const effectiveActivity = rangeState.activity.preset === 'custom'
      ? activityByRange.custom?.block
      : activityByRange[rangeState.activity.preset]?.block;
    const effectiveDetailModel = rangeState.detail.preset === 'custom'
      ? detailByRange.custom?.block
      : detailByRange[rangeState.detail.preset]?.block;
    const effectiveDetailMcp = rangeState.detail.preset === 'custom'
      ? detailByRange.custom?.mcpBlock
      : detailByRange[rangeState.detail.preset]?.mcpBlock;
    const effectiveActivityWindow = rangeState.activity.preset === 'custom'
      ? { start: activityWindow.startMs, end: activityWindow.endMs }
      : activityByRange[rangeState.activity.preset]?.window;
    const effectiveDetailWindow = rangeState.detail.preset === 'custom'
      ? { start: detailWindow.startMs, end: detailWindow.endMs }
      : detailByRange[rangeState.detail.preset]?.window;
    const summary = {
      configured: true,
      region,
      regionLabel: REGION_LABELS[region] || REGION_LABELS.cn,
      autoRefreshSec: autoRefreshSecondsOf(current),
      level: quota.state === 'ok' ? quota.data.level : previous?.level ?? null,
      expiry,
      windows: {
        activity: effectiveActivityWindow,
        detail: effectiveDetailWindow,
      },
      // 0.3.0（01 附裁决 2）：生效档位回显（页面唯一事实源；选中态 = 生效档；fallback 仅本轮回退时出现）。
      ranges: rangesSnapshot(startedAt, effectiveFallback),
      // 0.3.2（A-30）预取缓存：预设档切换本地渲染零出站的数据源；结构 { activity: { preset → { block, window } }, detail: { preset → { block, mcpBlock, window } } }。
      byRange: { activity: activityByRange, detail: detailByRange },
      updatedAt,
      blocks: {
        quota: quotaView,
        reset: finalizeResetBlock(resetView, quotaView, resetStale, region),
        activity: effectiveActivity || { state: 'empty' },
        detailModel: effectiveDetailModel || { state: 'empty' },
        detailMcp: effectiveDetailMcp || { state: 'empty' },
      },
    };
    roundStartedAt.set(summary, roundStarted); // 不进返回体：仅服务闭包内用于门禁解除判定
    if (resetCardIndex) cardIndexBySummary.set(summary, resetCardIndex); // 不进返回体：仅服务闭包内复核用
    return summary;
  }

  /**
   * 0.3.1（A-29）：维度切换判定（只读预判，不写状态）。
   * 本次 rangesInput 是否会把某区块的生效档改为不同档位（含 custom 日期变化）：
   *   - 与当前生效档相同（重复点同一档）→ false，按普通 15 秒冷却；
   *   - 任一区块档位将变化 → true，按 RANGE_REFRESH_INTERVAL_MS（10 秒，红线 T-11 下限）。
   * 判定用与 applyRangeInput 同一套 resolveRangeInput（非法输入 fallback 到默认档也算变化——
   * 页面会看到 fallback 提示，属真实状态迁移）。rangeState 仍只在 throttle 回调里真正应用（AC-27-2/3 不变）。
   */
  function isRangeSwitch(rangesInput) {
    if (!rangesInput || typeof rangesInput !== 'object') return false;
    const nowMs = now();
    for (const block of ['activity', 'detail']) {
      if (!rangesInput || !Object.hasOwn(rangesInput, block)) continue;
      const resolved = resolveRangeInput(block, rangesInput[block], nowMs);
      const current = rangeState?.[block] || { preset: RANGE_DEFAULTS[block] };
      if (resolved.range.preset !== current.preset) return true;
      if (resolved.range.preset === 'custom'
        && (resolved.range.from !== current.from || resolved.range.to !== current.to)) return true;
    }
    return false;
  }

  /**
   * 0.3.2（A-30）：预设档本地切换。
   * 前提：本轮缓存（throttle.cache）已有该预设档的预取块（byRange）。
   * 行为：把 rangeState 推进到目标档、用缓存里的预取块重排生效 blocks/windows、返回同一轮缓存 summary 的新视图
   * ——零出站、不受节流（无上游请求，红线 T-11 只约束出站）。任何档缺预取块（未配置 / 该档失败无旧数据）→ null
   * 由调用方回退完整刷新。
   * 只接受预设档（custom 走完整刷新，其窗口数据可能不在缓存里）。
   */
  function switchPresetRange(rangesInput) {
    const cache = throttle.cache;
    if (!isPlainObject(cache) || cache.configured !== true || !isPlainObject(cache.byRange)) return null;
    if (!rangesInput || typeof rangesInput !== 'object') return null;
    const next = { activity: rangeState.activity, detail: rangeState.detail };
    for (const block of ['activity', 'detail']) {
      if (!Object.hasOwn(rangesInput, block)) continue;
      const raw = rangesInput[block];
      if (!isPlainObject(raw) || typeof raw.preset !== 'string') return null;
      if (!RANGE_PRESETS[block].includes(raw.preset) || raw.preset === 'custom') return null;
      if (raw.from !== undefined || raw.to !== undefined) return null; // 预设档不带日期
      next[block] = { preset: raw.preset };
    }
    const byRange = cache.byRange;
    if (!isPlainObject(byRange.activity) || !isPlainObject(byRange.detail)) return null;
    const activityEntry = byRange.activity[next.activity.preset];
    const detailEntry = byRange.detail[next.detail.preset];
    if (!isPlainObject(activityEntry) || !isPlainObject(activityEntry.block) || !isPlainObject(detailEntry)
      || !isPlainObject(detailEntry.block) || !isPlainObject(detailEntry.mcpBlock)) return null;
    rangeState = next;
    // 直接重排缓存对象（同一引用）：/status 与后续切档看到的生效视图一致；byRange 快照原样保留。
    // updatedAt / lastCompletedAt 不动（数据仍是本轮真实刷新的产物，切换只是视图重排）。
    cache.windows = {
      activity: activityEntry.window || cache.windows?.activity || null,
      detail: detailEntry.window || cache.windows?.detail || null,
    };
    cache.ranges = {
      activity: rangeSummaryOf('activity', next.activity, now(), {}),
      detail: rangeSummaryOf('detail', next.detail, now(), {}),
    };
    cache.blocks = {
      ...cache.blocks,
      activity: activityEntry.block,
      detailModel: detailEntry.block,
      detailMcp: detailEntry.mcpBlock,
    };
    return cache;
  }

  /**
   * 节流 + 在途合并入口（T-11-1/2）。不读取任何页面入参（T-05-2）。
   * bypassCooldown 只能来自插件内部一次性标记（使用成功后的追加刷新，T-28-2）；/refresh 不接受任何参数。
   * 0.3.2（A-30）：预设档切换且预取块可用 → switchPresetRange 本地重排、零出站、不受节流；
   * 其余（custom / 预取缺失 / 普通刷新）走完整轮：改变生效档位的切换按 10 秒冷却（A-29），其余 15 秒。
   */
  async function refresh(options = {}) {
    const bypass = bypassCooldownUntil > now();
    if (bypass) bypassCooldownUntil = 0; // 一次性：消费即作废（不可叠加）
    const presetView = switchPresetRange(options.rangesInput);
    if (presetView) {
      return { ok: true, summary: presetView, updatedAt: throttle.cacheUpdatedAt, throttled: false, retryAfterSec: 0 };
    }
    const intervalMs = isRangeSwitch(options.rangesInput) ? RANGE_REFRESH_INTERVAL_MS : undefined;
    const result = await throttle.run(() => {
      // 0.3.0（AC-27-2/3）：只有本轮真正执行（非节流、非在途合并）时才应用页面提交的维度入参；
      // 被节流 / 在途合并时选择不生效，summary.ranges 仍为旧生效档。
      const applied = applyRangeInput(rangeState, options.rangesInput || null, now());
      rangeState = applied.state;
      return refreshOnce(applied.fallback);
    }, { bypassCooldown: bypass, ...(intervalMs !== undefined ? { intervalMs } : {}) });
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
   * 页面 body 通用信封解析（T-29 / T-35-3 共用；两条页面路由各自再套键白名单）：
   *   - { kind: 'none' }    ：未携带请求体（空串 / 非字符串）或非 JSON content-type 下的 "[object Object]"
   *                           → 视为无入参（0.2.x 语义）；
   *   - { kind: 'invalid' } ：超长（> MAX_PAGE_BODY_BYTES，先判长度再解析）/ JSON 解析失败 / 非扁平普通对象 /
   *                           含 __proto__ / constructor / prototype 危险键 → 调用方回 400 固定错误体（零出站、不回显入参）；
   *   - { kind: 'object', value }：解析成功的普通对象（已过危险键检查）。
   * query / headers 不读取。
   */
  function parsePageBodyEnvelope(request) {
    const raw = request?.body;
    const contentType = String(request?.contentType || '').toLowerCase();
    if (typeof raw !== 'string' || raw === '') return { kind: 'none' };
    if (raw === '[object Object]' && contentType !== 'application/json') return { kind: 'none' };
    if (raw.length > MAX_PAGE_BODY_BYTES) return { kind: 'invalid' };
    let parsed;
    try {
      parsed = JSON.parse(raw);
    } catch {
      return { kind: 'invalid' };
    }
    if (!isPlainObject(parsed)) return { kind: 'invalid' };
    if (hasDangerousKey(parsed)) return { kind: 'invalid' };
    return { kind: 'object', value: parsed };
  }

  /**
   * 写路由入参解析（T-29；0.3.0：允许键恰 resetType（必填枚举）与 recordId（可选）；grantType / requestId /
   * targetType 仍由插件后端补齐，任何其他键 / 嵌套 / 危险键 → 400）。
   * recordId 合法形态 = 非负安全整数或 ^\d{1,18}$ 字符串（validRecordId）；格式非法 → 400 固定错误体。
   * 返回 { resetType, recordId? } | null。
   */
  function parseUseRequestBody(request) {
    const env = parsePageBodyEnvelope(request);
    if (env.kind === 'invalid') return null;
    if (env.kind !== 'object') return null; // 缺省 / "[object Object]" → 缺少入参 → 400
    const { value: parsed } = env;
    const keys = Object.keys(parsed);
    for (const key of keys) {
      if (key !== 'resetType' && key !== 'recordId') return null; // 多余键 400（recordId 是唯一新增允许键）
    }
    if (!Object.hasOwn(parsed, 'resetType')) return null;
    if (parsed.resetType !== 'FIVE_HOUR' && parsed.resetType !== 'WEEK') return null;
    const input = { resetType: parsed.resetType };
    if (Object.hasOwn(parsed, 'recordId')) {
      const recordId = validRecordId(parsed.recordId);
      if (recordId === null) return null; // 格式非法（非整数 / 负数 / 超长 / 非数字串 / 非标量 / null）→ 400
      input.recordId = recordId;
    }
    return input;
  }

  /**
   * 确认时复核（T-17-2 / T-32，同步执行、无 await，依据当前缓存）：
   * reset 区块成功且未标过期、该组存在可用卡、quota 区块成功且对应窗口 used > 0。
   * recordId 缺省 → 取最早过期的可用卡（cards[0]，0.2.x 语义）；传值 → 必须命中当次缓存同一轮的全量可用卡索引
   * （cardIndexBySummary，已去重、含 expireAt；不存在 / 属另一组 / 已不可用 / 缓存 stale 或无索引 → null →
   * card_unavailable，零出站）。匹配用规范键 String（与 selectAvailableCards 去重键同一口径，T-33-2）。
   * 确认时按 now() 复查所选卡 expireAt > now（T-32-5）。所选卡的 recordId / grantType 只取出站缓存记录。
   * 返回 { card, window } | null（任一不满足）。
   */
  function reviewUseRequest(resetType, cache, recordId) {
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
    if (!group || group.available <= 0) return null;
    // T-32-1：比较基准 = 与本缓存 summary 同一轮的全量已校验可用卡（去重后，含 expireAt；不用页面回传的 cards[]）
    const index = cardIndexBySummary.get(cache);
    const cards = index && Array.isArray(index[resetType]) ? index[resetType] : null;
    if (!cards || cards.length === 0) return null;
    let card = null;
    if (recordId === undefined) {
      card = cards[0]; // 缺省：最早过期可用卡（0.2.x 行为兼容）
    } else {
      // T-33-2：按规范键 String 匹配（与 selectAvailableCards 去重键同一口径）；出站仍取缓存卡原值
      card = cards.find((item) => String(item.recordId) === String(recordId)) || null;
      if (!card) return null;
    }
    if (!card || !isPlainObject(card)) return null;
    if (typeof card.recordId === 'undefined' || card.recordId === null) return null;
    if (typeof card.grantType !== 'string' || !card.grantType) return null;
    // T-32-5：确认时按当前时刻复查过期（缓存可任意旧；expireAt 为归一化时按 +08:00 解析的毫秒值）
    if (!Number.isFinite(card.expireAt) || card.expireAt <= now()) return null;
    const limit = Array.isArray(quotaBlock.limits)
      ? quotaBlock.limits.find((item) => item.id === groupDef.window)
      : null;
    if (!limit || !Number.isFinite(limit.used) || limit.used <= 0) return null;
    return { card, window: groupDef.window };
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
      // 确认时复核（T-17-2，同步、无 await；依据当前缓存）。recordId 缺省取最早过期可用卡，传值须命中缓存该组可用卡。
      const review = reviewUseRequest(input.resetType, throttle.cache, input.recordId);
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

  /**
   * POST /refresh 的可选 body（T-35 两级分类，结构白名单严格）：
   *   - 结构非法 → { kind: 'invalid' }（HTTP 400 固定错误体、零出站、不改变生效档）：信封非法（非 JSON / 超长 / 非对象 /
   *     危险键）；顶层键含 ranges 以外的任何键（force / bypassCooldown / apiKey / …）；ranges 非普通对象或含危险键；
   *     ranges 键不属于 { activity, detail }；区块入参非普通对象或含危险键；区块键不属于 { preset, from, to }；
   *     preset 缺失 / 非字符串；from / to 存在但非字符串；非 custom 档携带 from / to。
   *   - 未携带维度入参 → { kind: 'none' }（空 body / "[object Object]" 非 JSON content-type / 无 ranges / ranges 为空对象 /
   *     顶层无键）→ 行为同 0.2.x（沿用当前生效档）。
   *   - { kind: 'ok', rangesInput }：结构合法；语义非法（preset 不在该区块档位表、custom 缺 from/to、日期格式 / 日历 /
   *     起止 / 未来 / 90 天规则）交给 ranges 模块按区块回退默认档并带 fallback（不 400）。
   * query / headers 仍不读取；冷却绕过不可由页面设置。
   */
  function parseRefreshBody(request) {
    const env = parsePageBodyEnvelope(request);
    if (env.kind !== 'object') return env; // none / invalid
    const parsed = env.value;
    for (const key of Object.keys(parsed)) {
      if (key !== 'ranges') return { kind: 'invalid' }; // 任何未登记顶层键（force / bypassCooldown / apiKey / …）→ 400
    }
    if (!Object.hasOwn(parsed, 'ranges')) return { kind: 'none' }; // {} → 无入参
    const ranges = parsed.ranges;
    if (!isPlainObject(ranges) || hasDangerousKey(ranges)) return { kind: 'invalid' };
    for (const block of Object.keys(ranges)) {
      if (block !== 'activity' && block !== 'detail') return { kind: 'invalid' };
    }
    const out = {};
    for (const block of ['activity', 'detail']) {
      if (!Object.hasOwn(ranges, block)) continue;
      const input = ranges[block];
      if (!isPlainObject(input) || hasDangerousKey(input)) return { kind: 'invalid' };
      for (const key of Object.keys(input)) {
        if (key !== 'preset' && key !== 'from' && key !== 'to') return { kind: 'invalid' };
      }
      if (typeof input.preset !== 'string') return { kind: 'invalid' };
      const hasFrom = Object.hasOwn(input, 'from');
      const hasTo = Object.hasOwn(input, 'to');
      if (hasFrom && typeof input.from !== 'string') return { kind: 'invalid' };
      if (hasTo && typeof input.to !== 'string') return { kind: 'invalid' };
      if (input.preset !== 'custom' && (hasFrom || hasTo)) return { kind: 'invalid' }; // 非 custom 携带 from/to → 400
      const clean = { preset: input.preset };
      if (hasFrom) clean.from = input.from;
      if (hasTo) clean.to = input.to;
      out[block] = clean;
    }
    return Object.keys(out).length > 0 ? { kind: 'ok', rangesInput: out } : { kind: 'none' };
  }

  /** POST /refresh：节流刷新；可选维度入参（ranges）；query / headers 一律忽略（T-05 / T-28-2：不接受 force 等参数）。 */
  async function handleRefresh(request) {
    const parsed = parseRefreshBody(request);
    if (parsed.kind === 'invalid') return errorBody(400, 'bad_request', '请求参数无效'); // T-35：结构非法零出站
    const rangesInput = parsed.kind === 'ok' ? parsed.rangesInput : null;
    const result = await refresh({ rangesInput });
    if (!result.ok) {
      return errorBody(409, result.error.code, result.error.message);
    }
    return json(
      200,
      statusPayload(result.summary, result.throttled, result.retryAfterSec),
    );
  }

  function route(method, path, request) {
    if (path === API_ROUTES.status.path) {
      return method === API_ROUTES.status.method ? handleStatus() : errorBody(405, 'method_not_allowed', '方法不允许');
    }
    if (path === API_ROUTES.refresh.path) {
      return method === API_ROUTES.refresh.method ? handleRefresh(request) : errorBody(405, 'method_not_allowed', '方法不允许');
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
      // T-05-2：/status 不读 body/query/headers；/refresh 只额外读取可选的维度入参 body（0.3.0，A-28）；
      // 写路由 /reset-use 解析 request.body（T-29-1）。query / headers 在任何路由都不读取。
      if (rawPath === API_ROUTES.resetUse.path) {
        if (method !== API_ROUTES.resetUse.method) {
          return errorBody(405, 'method_not_allowed', '方法不允许');
        }
        return await handleResetUse(request);
      }
      return await route(method, rawPath, request);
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

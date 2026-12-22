/*
 * 业务服务层：配置归一化、生命周期、summary 聚合查询、节流/缓存、页面 API 路由。
 * 安全红线：T-02（日志白名单）、T-03（错误固定文案）、T-04（缓存一致性/代际）、T-05（路由白名单零入参）、
 * T-10（配置再校验）、T-11（节流/合并，进程内无后台定时出站）、T-12/T-13（只用宿主白名单 API，无写操作）。
 */
import {
  API_ROUTES,
  AUTO_REFRESH_MS,
  DEFAULT_CONFIG,
  ENDPOINT_NAMES,
  ERROR_MESSAGES,
  EXPIRY_MISSING_MESSAGE,
  PLUGIN_VERSION,
  REGION_LABELS,
} from './constants.js';
import { UpstreamError } from './errors.js';
import { createLogger } from './logger.js';
import {
  extractExpiry,
  normalizeModelUsageResponse,
  normalizeQuotaLimitResponse,
  normalizeToolUsageResponse,
} from './normalize.js';
import { createThrottle } from './throttle.js';
import { createUpstreamClient } from './upstream.js';
import { isPlainObject, normalizeApiKey } from './validate.js';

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

export function createService(options = {}) {
  const host = options.host;
  if (!host) throw new Error('host is required');
  const now = typeof options.now === 'function' ? options.now : () => Date.now();
  const httpRequest = options.httpRequest || ((req) => host.http.request(req));
  const upstream = createUpstreamClient({ httpRequest, timeoutMs: options.timeoutMs });
  const throttle = createThrottle({ now, minIntervalMs: options.minRefreshIntervalMs });
  let config = normalizeConfig(options.initialConfig);
  const log = createLogger(host, { getApiKey: () => config.apiKey || '' });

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
      window: null,
      updatedAt: 0,
      blocks: {
        quota: { state: 'empty' },
        model: { state: 'empty' },
        tool: { state: 'empty' },
      },
    };
  }

  /** 已配置但尚无任何数据：各区块 idle（页面显示骨架）。 */
  function idleSummary(current) {
    return {
      ...unconfiguredSummary(current),
      configured: true,
      blocks: { quota: { state: 'idle' }, model: { state: 'idle' }, tool: { state: 'idle' } },
    };
  }

  /**
   * 一轮全量刷新：三个端点并行、各恰 1 次请求、失败不自动重试；任一失败只影响对应区块。
   * 返回 summary（已归一化、白名单字段、不含 Key）；失败区块保留上一份缓存里的旧数据（T-04-1）。
   */
  async function refreshOnce() {
    const current = config.apiKeyValid ? config : await readConfig();
    if (!current.apiKey) return unconfiguredSummary(current);
    const startedAt = now();
    const windowStart = startedAt - 24 * 3600_000;
    const { region } = current;
    const { apiKey } = current;
    const previous = throttle.cache;

    const [quota, model, tool] = await Promise.all([
      runBlock(
        ENDPOINT_NAMES.quotaLimit,
        () => upstream.fetchQuotaLimit(region, apiKey),
        (data, ts) => normalizeQuotaLimitResponse(data, ts),
      ),
      runBlock(
        ENDPOINT_NAMES.modelUsage,
        () => upstream.fetchModelUsage(region, apiKey, windowStart, startedAt),
        (data) => normalizeModelUsageResponse(data),
      ),
      runBlock(
        ENDPOINT_NAMES.toolUsage,
        () => upstream.fetchToolUsage(region, apiKey, windowStart, startedAt),
        (data) => normalizeToolUsageResponse(data),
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
    return {
      configured: true,
      region,
      regionLabel: REGION_LABELS[region] || REGION_LABELS.cn,
      autoRefreshSec: autoRefreshSecondsOf(current),
      level: quota.state === 'ok' ? quota.data.level : previous?.level ?? null,
      expiry,
      window: { start: windowStart, end: startedAt },
      updatedAt,
      blocks: {
        quota: blockView(quota, prevBlocks.quota),
        model: blockView(model, prevBlocks.model),
        tool: blockView(tool, prevBlocks.tool),
      },
    };
  }

  /** 节流 + 在途合并入口（T-11-1/2）。不读取任何页面入参（T-05-2）。 */
  async function refresh() {
    const result = await throttle.run(refreshOnce);
    if (result.staleGeneration) {
      return { ok: false, error: { code: 'stale_generation', message: '配置已变更，请重新刷新' } };
    }
    return {
      ok: true,
      summary: result.summary,
      updatedAt: result.updatedAt,
      throttled: Boolean(result.throttled),
      retryAfterSec: result.throttled ? result.retryAfterSec : 0,
    };
  }

  // ---------- 页面 API（T-05：路由白名单、零入参、只读） ----------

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

  /** POST /refresh：节流刷新；query / body / headers 一律忽略。 */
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
      // T-05-2：只认 method 与 path；request.query / body / headers 不读取、不透传出站。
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

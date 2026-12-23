/* 测试替身：内存 Host API（宿主 host.v1 契约子集）+ 进程内智谱接口替身（5 GET + POST use）+ 可注入假时钟 + 假 Key 探针。
 * 全程不访问外网、不监听端口（test-plan 测试架构约定 1/2/4）。
 * 写路径红线（约定 5）：use 只经 service 确认路径发出，替身记录每次出站并按脚本化 spec 应答；任何测试不得构造对真实端点的 POST。
 */
import assert from 'node:assert/strict';
import { createService } from '../src/service.js';

/** 固定假 Key 探针（明显为假，仅测试用；用于 AC-18「不包含」断言）。 */
export const FAKE_KEY = 'fake-key-probe-glm-0000-deadbeef';

/** 假卡记录与假账号标识 / 假上游 msg 探针（全部明显为假，仅测试夹具；AC-18 扫描面）。 */
export const FAKE_RECORD_ID = 990001;
export const FAKE_RECORD_ID_2 = 990002;
export const FAKE_CUSTOMER_ID = 'fake-customer-0001';
export const FAKE_ORGANIZATION_ID = 'fake-org-0001';
export const FAKE_PROJECT_ID = 'fake-project-0001';
export const FAKE_UPSTREAM_MSG = 'fake-upstream-msg-probe-0002';

export const REGION_HOSTS = Object.freeze({ cn: 'open.bigmodel.cn', intl: 'api.z.ai' });

/** 替身上游端点路径 fixture（与 src/constants.js 的 5 条常量路径一一对应；T-83）。 */
const ENDPOINT_PATHS = Object.freeze({
  quota: '/api/monitor/usage/quota/limit',
  resetList: '/api/biz/customer-package-reset/list',
  activity: '/api/monitor/token-usage/activity',
  usageDetail: '/api/monitor/token-usage/usage-detail',
  use: '/api/biz/customer-package-reset/use',
});

export function hostError(code, message = '模拟宿主错误') {
  const error = new Error(message);
  error.code = code;
  return error;
}

/** 假时钟：now() 可注入 service / throttle，推进不依赖真实 sleep。 */
export function createClock(startMs = Date.UTC(2026, 11, 22, 8, 0, 0)) {
  let current = startMs;
  return {
    now: () => current,
    advance: (ms) => {
      current += ms;
    },
    set: (ms) => {
      current = ms;
    },
    get value() {
      return current;
    },
  };
}

/* ---------- fixture ----------
 * 形态依据（00-request 契约，2026-12-22 真实 Key 只读验证）：
 *   - quota/limit：TOKENS_LIMIT 两条 unit=3（5h）/ unit=6（week）（助理裁决 3 实测）；TIME_LIMIT（MCP 月）。
 *     number 字段是倍率/天数类字段，不作窗口判据。
 *   - reset/list：{ customerId, targetType, organizationId, projectId, lastFiveHourResetTime, lastWeekResetTime,
 *     fiveHourResets: [], weekResets: [{ recordId, grantType, expireTime, available }] }——customerId 等账号标识
 *     进 fixture 仅用于 T-93「不包含」反证；假 recordId 用明显假的值（990001），不得使用生产真实 recordId。
 *   - activity：{ granularity:'DAY', timezone, summary:{ totalTokens, peakDailyTokens, peakDailyTokensDate,
 *     totalUsageDurationMs, currentStreakDays, longestStreakDays }, series:[{ date, totalTokens, mcpCalls }] }。
 *   - usage-detail MODEL：{ granularity:'HOUR', summary:{ totalTokens:{value,trend}, ... },
 *     modelUsage:{ periodTypes, xTime, totalUsage:{totalTokens}, modelDataList:[{ ..., totalTokensUsage:[按桶] }] } }。
 *     **按真实形状（0.2.1 / DEF-1，生产实测 2026-12-23）**：modelUsage 顶层**没有** totalTokensUsage 按桶合计数组
 *     （0.2.0 夹具曾合成该键，掩盖了趋势图不渲染的缺陷）；按桶合计只存在于 modelDataList 各条目（插件按同下标求和）；
 *     顶层只有 totalUsage:{totalTokens} 标量，并有 xTime（字符串数组，与桶序号对应；0.3.0 R-031：插件只读其长度作为
 *     periodTypes 缺失时的桶数回退，不解析字符串）。**真实 DAY 形态（近 7 天窗口，0.3.0 04 实测）顶层无 periodTypes**
 *     （仅 modelDataList / modelSummaryList / totalUsage / xTime），夹具见 usage-detail.test.mjs 的 dayRealShape。
 *     趋势桶「顶层键」兼容形态只在显式用例中传入。
 *     比率口径（04-test 真实只读验证，返工 R1）：cacheHitRate / offPeakUsageRate 的 value 与全部 4 项 trend
 *     均为 **0–1 量纲的数字字符串**（如 '0.9768' / '-0.1062'，trend 可为负、无 % 无单位）；插件归一为 0–100 后下发页面。
 *     默认 fixture 即真实形状；0–100 兼容形状（'87.4' / '+12.3%'）仅在 compat 用例中显式传入。
 *     MCP：{ mcpUsage:{ periodTypes, totalUsage:{totalMcpCalls}, mcpDataList:[{ mcpCode, mcpName, mcpNameI18n, mcpCallCount }] } }。
 *   - use 成功：{ code:200, success:true }；失败：code!=200 || success!=true，msg 为可读原因（插件不透传）。
 * 时间串夹具全部用合成值（与 00 中真实时间串不同），避免真实记录号 / 时间串进仓库（security T-27-3）。
 */

export function quotaBody({ now = Date.now(), weeklyType = null, level = 'pro', limits, unit5h = 3, unitWeek = 6 } = {}) {
  if (limits) return { data: { level, limits } };
  const weekly = weeklyType
    ? { type: weeklyType, percentage: 40, number: 40_000_000, nextResetTime: now + 3 * 86_400_000 }
    : { type: 'TOKENS_LIMIT', unit: unitWeek, percentage: 40, number: 40_000_000, nextResetTime: now + 3 * 86_400_000 };
  return {
    data: {
      level,
      limits: [
        { type: 'TOKENS_LIMIT', unit: unit5h, percentage: 12.7, number: 1_200_000, nextResetTime: now + 2 * 3600_000 },
        weekly,
        {
          type: 'TIME_LIMIT',
          percentage: 5,
          currentValue: 5,
          usage: 100,
          usageDetails: [
            { modelCode: 'search-prime', usage: 3 },
            { modelCode: 'web-reader', usage: 2 },
          ],
        },
      ],
    },
  };
}

/** reset/list fixture（契约 ①）。cards: { five?: [卡...], week?: [...] }；含假账号标识供 T-93 反证。 */
export function resetBody({ five = [], week = [], lastFiveHourResetTime = null, lastWeekResetTime = null, withAccountFields = true } = {}) {
  const data = {
    targetType: 'PERSONAL',
    lastFiveHourResetTime,
    lastWeekResetTime,
    fiveHourResets: five,
    weekResets: week,
  };
  if (withAccountFields) {
    // 账号标识字段：只用于断言「不进返回体」（AC-18-2 / T-93）；值为明显假的夹具。
    data.customerId = FAKE_CUSTOMER_ID;
    data.organizationId = FAKE_ORGANIZATION_ID;
    data.projectId = FAKE_PROJECT_ID;
  }
  return { code: 200, data };
}

// 全部为合成值（安全终审 A5 / 返工 R2）：与真实账号用量同量级，但不得把真实用量统计数字复制进仓库夹具。
// series 日期 = 夹具时钟的窗口日（2026-12-22 为假时钟「今天」），不是真实统计日期。
export const activityBody = {
  code: 200,
  data: {
    granularity: 'DAY',
    timezone: 'Asia/Shanghai',
    summary: {
      totalTokens: 1_234_567_890,
      peakDailyTokens: 456_789_012,
      peakDailyTokensDate: '2026-06-18',
      totalUsageDurationMs: 98_765_432, // ≈ 27.4 小时
      currentStreakDays: 3,
      longestStreakDays: 7,
    },
    series: [
      { date: '2026-12-21', totalTokens: 1_111_111, mcpCalls: 3 },
      { date: '2026-12-22', totalTokens: 456_789_012, mcpCalls: 12 },
    ],
  },
};

/** usage-detail fixture（契约 ④）：MODEL 带 summary/modelUsage；MCP 带 mcpUsage。 */
export function usageDetailBody(usageType = 'MODEL', overrides = {}) {
  if (usageType === 'MCP') {
    const base = {
      code: 200,
      data: {
        granularity: 'HOUR',
        timezone: 'Asia/Shanghai',
        mcpUsage: {
          periodTypes: ['OFF_PEAK', 'PEAK'],
          totalUsage: { totalMcpCalls: 2_064 },
          mcpDataList: [
            { mcpCode: 'search-prime', mcpName: '联网搜索', mcpNameI18n: 'Web Search', sortOrder: 1, mcpCallCount: [120, 1142] },
            { mcpCode: 'web-reader', mcpName: '', mcpNameI18n: 'Web Reader', sortOrder: 2, mcpCallCount: [40, 500] },
            { mcpCode: 'zread', mcpName: 'ZRead', mcpNameI18n: '', sortOrder: 3, mcpCallCount: [12, 250] },
          ],
        },
      },
    };
    return deepMerge(base, overrides);
  }
  const base = {
    code: 200,
    data: {
      granularity: 'HOUR',
      timezone: 'Asia/Shanghai',
      summary: {
        // 真实形状（0–1 量纲数字字符串；trend 可为负）：归一后期望 97.7 / 85.7、↑77.5 / ↓10.6 / ↑0.9 / ↓0.1
        totalTokens: { value: '2410000000', trend: '0.7747' },
        averageDailyTokens: { value: '803000000', trend: '-0.1062' },
        cacheHitRate: { value: '0.9768', trend: '0.0086' },
        offPeakUsageRate: { value: '0.8570', trend: '-0.0011' },
      },
      modelUsage: {
        periodTypes: ['OFF_PEAK', 'PEAK', 'OFF_PEAK', 'WEIRD'],
        // 真实形状（DEF-1）：顶层无 totalTokensUsage 按桶合计数组；趋势桶 = 各模型 totalTokensUsage 同下标求和
        // = [1_170_000_000 + 16_000, 60_200_000 + 0, 0 + 0, 0 + 0]（glm-5.3-flash 数组较短，缺位按 0）
        xTime: ['2026-12-20 00:00', '2026-12-20 01:00', '2026-12-20 02:00', '2026-12-20 03:00'],
        totalUsage: { totalTokens: 999 },
        modelDataList: [
          {
            modelCode: 'glm-5.4', modelName: 'GLM-5.4', sortOrder: 1,
            cachedInputTokensUsage: [800_000_000, 45_200_000],
            uncachedInputTokensUsage: [300_000_000, 10_400_000],
            outputTokensUsage: [70_000_000, 4_600_000],
            totalTokensUsage: [1_170_000_000, 60_200_000],
          },
          {
            modelCode: 'glm-5.3-flash', modelName: '', sortOrder: 2,
            cachedInputTokensUsage: [10_000],
            uncachedInputTokensUsage: [5_000],
            outputTokensUsage: [1_000],
            totalTokensUsage: [16_000],
          },
        ],
      },
    },
  };
  return deepMerge(base, overrides);
}

function deepMerge(base, overrides) {
  if (!overrides || typeof overrides !== 'object') return base;
  const out = structuredClone(base);
  for (const [key, value] of Object.entries(overrides)) {
    if (value === undefined) continue;
    if (value && typeof value === 'object' && !Array.isArray(value) && out[key] && typeof out[key] === 'object' && !Array.isArray(out[key])) {
      out[key] = deepMerge(out[key], value);
    } else {
      out[key] = structuredClone(value);
    }
  }
  return out;
}

/* ---------- 宿主替身 ---------- */

export function createFakeHost({ config = {}, permissions = ['config.read', 'http.request', 'log.write'] } = {}) {
  const has = (token) => permissions.includes(token);
  const state = {
    config: structuredClone(config),
    logs: [],
    httpCalls: [],
    configCalls: 0,
    storageCalls: 0,
    httpHandler: null,
  };
  const host = {
    config: {
      async get() {
        if (!has('config.read')) throw hostError('permission_denied', '缺少权限');
        state.configCalls += 1;
        return structuredClone(state.config);
      },
    },
    http: {
      async request(req) {
        if (!has('http.request')) throw hostError('permission_denied', '缺少权限');
        state.httpCalls.push(structuredClone(req));
        if (typeof state.httpHandler === 'function') return state.httpHandler(req);
        throw hostError('network_denied', '未配置出站处理器');
      },
    },
    log: {
      async write(entry) {
        if (!has('log.write')) throw hostError('permission_denied', '缺少权限');
        state.logs.push(structuredClone(entry));
        return { ok: true };
      },
    },
  };
  // 插件未申请 storage.kv：任何访问都计数并按宿主行为拒绝（AC-09：无持久化业务数据）。
  Object.defineProperty(host, 'storage', {
    enumerable: false,
    get() {
      state.storageCalls += 1;
      throw hostError('permission_denied', '插件未申请存储权限');
    },
  });
  return { host, state };
}

/* ---------- 智谱接口替身（进程内，记录每次出站；5 GET + POST use） ---------- */

function endpointOf(url) {
  const { pathname } = new URL(url);
  if (pathname.endsWith(ENDPOINT_PATHS.quota)) return 'quota';
  if (pathname.endsWith(ENDPOINT_PATHS.resetList)) return 'resetList';
  if (pathname.endsWith(ENDPOINT_PATHS.activity)) return 'activity';
  if (pathname.endsWith(ENDPOINT_PATHS.use)) return 'use';
  if (pathname.endsWith(ENDPOINT_PATHS.usageDetail)) {
    // 同一路径两种 query（AC-16-1 ④⑤）：按 usageType 分流（MODEL / MCP）。
    const usageType = new URL(url).searchParams.get('usageType');
    return usageType === 'MCP' ? 'detailMcp' : 'detailModel';
  }
  return null;
}

export function jsonResponse(body, status = 200, headers = { 'content-type': 'application/json' }) {
  return { status, headers, body: typeof body === 'string' ? body : JSON.stringify(body) };
}

/**
 * specs.quota / resetList / activity / detailModel / detailMcp / use 每项可为：
 *   响应对象 { status, headers, body }（body 为对象时自动 JSON 化）；
 *   { throw: { code, message } }（模拟宿主抛错，如超时 / 网络策略拒绝）；
 *   函数 (req, callIndex) => 响应对象。
 */
export function createZhipuBackend({
  quota,
  resetList,
  activity,
  detailModel,
  detailMcp,
  use,
  now = Date.now(),
} = {}) {
  const specs = {
    quota: quota ?? jsonResponse(quotaBody({ now })),
    resetList: resetList ?? jsonResponse(resetBody()),
    activity: activity ?? jsonResponse(activityBody),
    detailModel: detailModel ?? jsonResponse(usageDetailBody('MODEL')),
    detailMcp: detailMcp ?? jsonResponse(usageDetailBody('MCP')),
    use: use ?? jsonResponse({ code: 200, success: true }),
  };
  const calls = [];
  async function httpRequest(req) {
    calls.push(structuredClone(req));
    const key = endpointOf(req.url);
    if (!key) return { status: 404, headers: {}, body: 'not found' };
    let spec = specs[key];
    if (typeof spec === 'function') spec = await spec(req, calls.length);
    if (spec && spec.throw) throw hostError(spec.throw.code, spec.throw.message ?? '模拟宿主错误');
    return jsonResponse(spec?.body ?? {}, spec?.status ?? 200, spec?.headers ?? { 'content-type': 'application/json' });
  }
  return {
    httpRequest,
    calls,
    set(key, spec) {
      specs[key] = spec;
    },
    count(key) {
      return calls.filter((call) => endpointOf(call.url) === key).length;
    },
  };
}

/* ---------- 组装：service + 替身宿主 + 替身上游 + 假时钟 ---------- */

export function createHarness({
  config = { apiKey: FAKE_KEY, region: 'cn', autoRefresh: '300' },
  permissions,
  backend: backendOptions = {},
  startMs,
  minRefreshIntervalMs,
  delay,
} = {}) {
  const clock = createClock(startMs);
  // 替身上游的 fixture 时钟与注入 service 的假时钟一致（额度重置时间落在合法窗口内）。
  const backend = createZhipuBackend({ now: clock.value, ...backendOptions });
  const fakeHost = createFakeHost({ config, permissions });
  // 默认传输路径：service → host.http.request → 替身上游（验证插件确实只经宿主出站）。
  fakeHost.state.httpHandler = (req) => backend.httpRequest(req);
  const service = createService({
    host: fakeHost.host,
    now: clock.now,
    ...(minRefreshIntervalMs ? { minRefreshIntervalMs } : {}),
    // 追加刷新等待可注入（T-86 假时钟驱动，不真实 sleep）；默认真实 2 秒等待。
    delay: delay ?? ((ms) => new Promise((resolve) => setTimeout(resolve, Math.min(ms, 5)))),
  });
  return { clock, backend, host: fakeHost.host, hostState: fakeHost.state, service };
}

export function parse(response) {
  return { status: response.status, data: JSON.parse(response.body) };
}

/** 页面 API 调用（带宿主可能附带的 query / body / headers，用于 T-05 零入参断言）。 */
export function callApi(service, method, path, extra = {}) {
  return service
    .handleApi({ method, path, query: {}, body: '', contentType: 'application/json', headers: {}, ...extra })
    .then(parse);
}

export function refresh(service, extra) {
  return callApi(service, 'POST', '/refresh', extra);
}

/** 使用重置卡（写路由；仅替身——任何测试不得对真实端点发 POST，test-plan 红线）。 */
export function useResetCard(service, body, extra = {}) {
  return callApi(service, 'POST', '/reset-use', {
    body: typeof body === 'string' ? body : JSON.stringify(body ?? { resetType: 'WEEK' }),
    contentType: 'application/json',
    ...extra,
  });
}

/** 测试用「上一轮出站总数」。 */
export function outboundCount(harness) {
  return harness.backend.calls.length;
}

/** 断言文本 / 结构化值中不含敏感值（AC-07 / AC-18）。 */
export function assertNoSecret(value, secrets = [FAKE_KEY]) {
  const text = typeof value === 'string' ? value : JSON.stringify(value);
  for (const secret of secrets) {
    assert.equal(text.includes(secret), false, `泄露了敏感值（长度 ${secret.length}）`);
  }
}

export function allLogs(harness) {
  return harness.hostState.logs;
}

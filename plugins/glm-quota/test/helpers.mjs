/* 测试替身：内存 Host API（宿主 host.v1 契约子集）+ 进程内智谱监控接口替身 + 可注入假时钟 + 假 Key 探针。
 * 全程不访问外网、不监听端口（test-plan 测试架构约定 1/2/4）。
 */
import assert from 'node:assert/strict';
import { createService } from '../src/service.js';

/** 固定假 Key 探针（明显为假，仅测试用；用于 AC-07「不包含」断言）。 */
export const FAKE_KEY = 'fake-key-probe-glm-0000-deadbeef';

export const REGION_HOSTS = Object.freeze({ cn: 'open.bigmodel.cn', intl: 'api.z.ai' });

const ENDPOINT_PATHS = Object.freeze({
  quota: '/api/monitor/usage/quota/limit',
  model: '/api/monitor/usage/model-usage',
  tool: '/api/monitor/usage/tool-usage',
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
 * 默认形态 = 社区参考实现（真实调用过监控接口）对各字段读取方式的佐证：
 *   - quota/limit：5 小时与周窗口的 type 同为 TOKENS_LIMIT、靠 unit（数字分类码）区分；TIME_LIMIT 的 currentValue / usage
 *     分别为已用量 / 总量；usageDetails 元素为 { modelCode, usage }；成功响应顶层即 { data }。
 *   - model-usage：合计在 data.totalUsage 内（totalTokensUsage / totalModelCallCount），未见按模型明细。
 *   - tool-usage：data.totalUsage 下的固定计数器（totalNetworkSearchCount / totalWebReadMcpCount / totalZreadMcpCount）。
 * unit 的取值在这里只是占位（真实含义待真实 Key 确认，识别当前靠重置时间窗口长度）。
 * 00-request 所述的另一种命名（周额度 type 为 'Token usage(Weekly)'）作为兼容形态，在用例里显式传入。
 */

export function quotaBody({ now = Date.now(), weeklyType = null, level = 'pro', limits } = {}) {
  if (limits) return { data: { level, limits } };
  const weekly = weeklyType
    ? { type: weeklyType, percentage: 40, number: 40_000_000, nextResetTime: now + 3 * 86_400_000 }
    : { type: 'TOKENS_LIMIT', unit: 2, percentage: 40, number: 40_000_000, nextResetTime: now + 3 * 86_400_000 };
  return {
    data: {
      level,
      limits: [
        { type: 'TOKENS_LIMIT', unit: 1, percentage: 12.7, number: 1_200_000, nextResetTime: now + 2 * 3600_000 },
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

export const modelBody = {
  data: { totalUsage: { totalTokensUsage: 45_230_190, totalModelCallCount: 1286 } },
};

export const toolBody = {
  data: { totalUsage: { totalNetworkSearchCount: 12, totalWebReadMcpCount: 7, totalZreadMcpCount: 3 } },
};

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

/* ---------- 智谱监控接口替身（进程内，记录每次出站） ---------- */

function endpointOf(url) {
  const { pathname } = new URL(url);
  if (pathname.endsWith(ENDPOINT_PATHS.quota)) return 'quota';
  if (pathname.endsWith(ENDPOINT_PATHS.model)) return 'model';
  if (pathname.endsWith(ENDPOINT_PATHS.tool)) return 'tool';
  return null;
}

export function jsonResponse(body, status = 200, headers = { 'content-type': 'application/json' }) {
  return { status, headers, body: typeof body === 'string' ? body : JSON.stringify(body) };
}

/**
 * specs.quota / model / tool 每项可为：
 *   响应对象 { status, headers, body }（body 为对象时自动 JSON 化）；
 *   { throw: { code, message } }（模拟宿主抛错，如超时 / 网络策略拒绝）；
 *   函数 (req, callIndex) => 响应对象。
 */
export function createZhipuBackend({ quota, model, tool, now = Date.now() } = {}) {
  const specs = {
    quota: quota ?? jsonResponse(quotaBody({ now })),
    model: model ?? jsonResponse(modelBody),
    tool: tool ?? jsonResponse(toolBody),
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

/** 测试用「上一轮出站总数」。 */
export function outboundCount(harness) {
  return harness.backend.calls.length;
}

/** 断言文本 / 结构化值中不含敏感值（AC-07）。 */
export function assertNoSecret(value, secrets = [FAKE_KEY]) {
  const text = typeof value === 'string' ? value : JSON.stringify(value);
  for (const secret of secrets) {
    assert.equal(text.includes(secret), false, `泄露了敏感值（长度 ${secret.length}）`);
  }
}

export function allLogs(harness) {
  return harness.hostState.logs;
}

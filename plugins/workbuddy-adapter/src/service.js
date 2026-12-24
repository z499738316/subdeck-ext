/* WorkBuddy 适配器业务层：账号池、OAuth/导入、刷新额度与模型、对外 Key、绑定与 API。 */
import {
  ACCOUNT_STATUS,
  AUTH_REVIVE_RETRY_MS,
  AUTO_REFRESH_MS,
  BINDING_TTL_MS,
  DEFAULT_BACKENDS,
  DEFAULT_CONFIG,
  DEFAULT_REALM,
  GATEWAY_SPEC,
  MAX_KEYS,
  OAUTH_SESSION_TTL_MS,
  PLUGIN_ID,
  PLUGIN_VERSION,
  REALMS,
} from './constants.js';
import {
  ApiError,
  badRequest,
  conflict,
  normalizeError,
  notFound,
  validationError,
} from './errors.js';
import { unionModelIds } from './model-diff.js';
import {
  attachAuthDocument,
  buildAuthDocument,
  extractAuthMeta,
  inferRealm,
  parseAccountImport,
  publicAccount,
  sanitizeErrorMessage,
  validateAccountPatch,
  validateRealm,
  dedupeKeyForAccount,
  assertAccountCapacity,
  cleanText,
} from './accounts.js';
import { generateApiKey, keyPrefix, randomId, randomLoginId, sha256Hex } from './crypto.js';
import { availableModelIds, createGatewayHandler, isAccountCurrentlyUsable } from './gateway.js';
import { createCheckinManager } from './checkin.js';
import { createStore, isValidAccountId, isValidKeyId } from './storage.js';
import {
  applyOutcome,
  classifyError,
  cooldownSecondsFor,
  jitteredIntervalMs,
  listBindings,
  pruneBindingState,
  selectAccount,
  shuffledIds,
} from './scheduler.js';
import {
  backendForRealm,
  createUpstream,
  shouldRefreshAuth,
} from './upstream.js';

const CONTROL_PATTERN = /[\u0000-\u001f\u007f]/;

function isPlainObject(value) {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function hasForbiddenKey(value, depth = 0) {
  if (depth > 6) return true;
  if (Array.isArray(value)) return value.some((item) => hasForbiddenKey(item, depth + 1));
  if (!isPlainObject(value)) return false;
  for (const key of Object.keys(value)) {
    if (key === '__proto__' || key === 'constructor' || key === 'prototype') return true;
    if (hasForbiddenKey(value[key], depth + 1)) return true;
  }
  return false;
}

function parseRequestBody(req) {
  const raw = req?.body;
  const contentType = String(req?.contentType || '').toLowerCase();
  if (raw === undefined || raw === null || raw === '') return {};
  if (raw === '[object Object]' && contentType !== 'application/json') return {};
  if (typeof raw !== 'string') throw badRequest('请求体格式无效');
  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw badRequest('请求体不是合法 JSON');
  }
  if (!isPlainObject(parsed)) throw badRequest('请求体必须是对象');
  if (hasForbiddenKey(parsed)) throw badRequest('请求体包含非法字段');
  return parsed;
}

function parsePath(rawPath) {
  const raw = String(rawPath || '/');
  if (raw.includes('\\') || raw.includes('\0') || CONTROL_PATTERN.test(raw)) {
    throw badRequest('请求路径无效');
  }
  const segments = raw
    .split('/')
    .filter(Boolean)
    .map((segment) => {
      try {
        return decodeURIComponent(segment);
      } catch {
        throw badRequest('请求路径编码无效');
      }
    });
  if (segments.some((segment) => segment === '.' || segment === '..')) {
    throw badRequest('请求路径无效');
  }
  return segments;
}

function queryValue(query, key) {
  if (!query || typeof query !== 'object') return undefined;
  const value = query[key];
  if (typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean') return value;
  return Array.isArray(value) ? value[0] : undefined;
}

function clampInt(value, min, max, fallback) {
  const number = Number(value);
  if (!Number.isFinite(number)) return fallback;
  return Math.min(max, Math.max(min, Math.trunc(number)));
}

function normalizeConfig(raw) {
  const source = isPlainObject(raw) ? raw : {};
  const config = { ...DEFAULT_CONFIG, ...source };
  config.credentialKey = typeof config.credentialKey === 'string' ? config.credentialKey : '';
  if (!REALMS.includes(config.defaultRealm)) config.defaultRealm = DEFAULT_REALM;
  config.cnBackend = typeof config.cnBackend === 'string' && config.cnBackend.trim() ? config.cnBackend.trim().replace(/\/+$/, '') : DEFAULT_BACKENDS.cn;
  config.globalBackend = typeof config.globalBackend === 'string' && config.globalBackend.trim() ? config.globalBackend.trim().replace(/\/+$/, '') : DEFAULT_BACKENDS.global;
  config.sessionAffinity = config.sessionAffinity !== false;
  config.autoSwitchOn429 = config.autoSwitchOn429 !== false;
  config.maxAccountsPerRequest = clampInt(config.maxAccountsPerRequest, 1, 10, 3);
  config.defaultCooldownSeconds = clampInt(config.defaultCooldownSeconds, 10, 86400, 300);
  const autoRefreshKey = String(config.autoRefresh);
  config.autoRefresh = Object.hasOwn(AUTO_REFRESH_MS, autoRefreshKey) ? autoRefreshKey : DEFAULT_CONFIG.autoRefresh;
  config.publicBaseUrlOverride = typeof config.publicBaseUrlOverride === 'string' ? config.publicBaseUrlOverride.trim() : '';
  return config;
}

/** 页面自动刷新间隔（秒）；off → null（页面不调度自动刷新）。 */
function autoRefreshSecondsOf(config) {
  const ms = AUTO_REFRESH_MS[config.autoRefresh];
  return ms ? ms / 1000 : null;
}

function nowIso(nowMs) {
  return new Date(nowMs).toISOString();
}

function publicKeyRecord(record) {
  return {
    id: record.id,
    label: record.label || '',
    prefix: record.prefix || '',
    enabled: record.enabled !== false,
    note: record.note || '',
    createdAt: record.createdAt || null,
    lastUsedAt: record.lastUsedAt || null,
  };
}

export function createService({
  host,
  dataDir,
  httpRequest,
  httpStream,
  now = () => Date.now(),
  rng,
  timers,
  autoRefreshTimers,
  autoRefreshRng,
  schedulerRandom,
}) {
  if (!host) throw new Error('host is required');
  if (!dataDir) throw new Error('dataDir is required');
  const effectiveHttp = httpRequest || ((req) => host.http.request(req));
  const effectiveStream = httpStream || ((req) => host.http.stream(req));
  let config = { ...DEFAULT_CONFIG };
  let service = null;
  const store = createStore({
    dataDir,
    getCredentialKey: () => config.credentialKey,
  });
  const upstream = createUpstream({ httpRequest: effectiveHttp, httpStream: effectiveStream, now });
  const oauthSessions = new Map();
  const recent429 = new Map();
  // 网关运行态：服务级闭包（非模块级）；每请求只更新自己账号的条目，finally 必释放
  const gatewayRuntime = { inFlight: new Map(), lastPickedAt: new Map() };
  const authRefreshInFlight = new Map(); // accountId -> Promise（single-flight，P0-2/c）
  const refreshAccountInFlight = new Map(); // accountId -> Promise（后台/手动刷新 single-flight）
  // 后台自动刷新计时器（v0.3.1）：独立于签到虚拟计时器，默认真实定时器并 unref（不阻止进程退出）
  const autoRefreshTimerApi = autoRefreshTimers || {
    set(fn, delayMs) {
      const handle = setTimeout(fn, delayMs);
      if (typeof handle?.unref === 'function') handle.unref();
      return handle;
    },
    clear(handle) {
      clearTimeout(handle);
    },
  };
  // v0.3.7：刷新抖动/洗牌随机源；独立注入（签到 rng 是 rng(min,max) 整数签名，不能混用），缺省 Math.random
  const autoRefreshRandom = typeof autoRefreshRng === 'function' ? autoRefreshRng : Math.random;
  let autoRefreshTimer = null;
  let autoRefreshActivated = false;
  let autoRefreshStopped = true;
  let autoRefreshRunning = false;

  /** 账号对外视图：既有 publicAccount 投影 + 纯新增的签到字段（v0.2.4；显式白名单投影，见 checkin.viewFor）。 */
  function accountView(account, nowMs = now()) {
    return { ...publicAccount(account, nowMs), checkin: checkin.viewFor(account, nowMs) };
  }

  // 每日签到（v0.2.4）：独立模块；rng / timers 可注入（测试用固定随机源与虚拟时钟）
  const checkin = createCheckinManager({
    store,
    upstream,
    getConfig: () => config,
    ensureFreshAuth,
    decrypt: decryptAccountDoc,
    log,
    now,
    ...(rng ? { rng } : {}),
    ...(timers ? { timers } : {}),
  });

  function log(level, message, meta) {
    const payload = { level, message: String(message).slice(0, 500) };
    if (meta !== undefined) payload.meta = meta;
    Promise.resolve()
      .then(() => host.log.write(payload))
      .catch(() => {});
  }

  async function reloadConfig() {
    const raw = await host.config.get();
    const next = normalizeConfig(raw);
    try {
      backendForRealm('cn', next);
      backendForRealm('global', next);
    } catch (error) {
      log('warn', 'invalid backend config, fallback to defaults', { category: normalizeError(error).code });
      next.cnBackend = DEFAULT_BACKENDS.cn;
      next.globalBackend = DEFAULT_BACKENDS.global;
    }
    config = next;
    store.clearKeyCache();
  }

  async function activate() {
    await reloadConfig();
    // 每日签到（v0.2.4）：同步读盘 + 同步排程计算，不 await 网络；窗口内补跑经计时器延后到 activate 返回之后（T-05.5）
    checkin.load();
    checkin.start();
    // 后台自动刷新（v0.3.1）：页面关闭也按 autoRefresh 间隔刷新启用且未登录失效账号的模型与积分
    autoRefreshActivated = true;
    autoRefreshStopped = false;
    scheduleAutoRefresh();
    log('info', 'workbuddy-adapter activated', { version: PLUGIN_VERSION });
  }

  async function configChanged() {
    await reloadConfig();
    resumeAutoRefreshSchedule();
    log('info', 'workbuddy-adapter config reloaded', { defaultRealm: config.defaultRealm });
  }

  function deactivate() {
    // 每日签到（v0.2.4）：置停止标志、清计时器、清互斥与进行中标志；之后零上游调用、零写盘（T-05.2）
    checkin.stop();
    autoRefreshStopped = true;
    autoRefreshActivated = false;
    clearAutoRefreshTimer();
    refreshAccountInFlight.clear();
    oauthSessions.clear();
    recent429.clear();
    gatewayRuntime.inFlight.clear();
    gatewayRuntime.lastPickedAt.clear();
    authRefreshInFlight.clear();
  }

  /** 后台自动刷新间隔（毫秒）；off / 非法回落 → 0。 */
  function autoRefreshIntervalMsOf(current = config) {
    const ms = AUTO_REFRESH_MS[current.autoRefresh];
    return ms > 0 ? ms : 0;
  }

  function autoRefreshAccountIds() {
    return store
      .listAccounts()
      .filter((account) => account.enabled !== false)
      .map((account) => account.id);
  }

  /**
   * 登录失效账号的复活探测节流（v0.3.8）：距上次失败不足 AUTH_REVIVE_RETRY_MS 不重复探测。
   * v0.3.9：阈值按 accountId 稳定派生 ±20% 抖动（确定性——同一账号的探测周期恒定，
   * 不同账号互相错开），探测时刻不可预测且批次内天然分散。
   * 用 lastError.at 作为失败时刻（无记录视为可立即探测）。
   */
  function authReviveDue(account) {
    if (account.authExpired !== true) return true;
    const failedAt = Number(account.lastError?.at);
    if (!Number.isFinite(failedAt) || failedAt <= 0) return true;
    let hash = 0;
    const id = String(account.id || '');
    for (let index = 0; index < id.length; index += 1) hash = (hash * 31 + id.charCodeAt(index)) >>> 0;
    const jitterRatio = 0.8 + ((hash % 41) / 100); // 0.80 ~ 1.20
    return now() - failedAt >= AUTH_REVIVE_RETRY_MS * jitterRatio;
  }

  function clearAutoRefreshTimer() {
    if (autoRefreshTimer !== null) {
      autoRefreshTimerApi.clear(autoRefreshTimer);
      autoRefreshTimer = null;
    }
  }

  /** 链式调度：本轮批次结束后再排下一轮；关闭/停用/停用插件后不再调度。 */
  function scheduleAutoRefresh() {
    clearAutoRefreshTimer();
    if (autoRefreshStopped || !autoRefreshActivated) return;
    const intervalMs = autoRefreshIntervalMsOf();
    if (!intervalMs) return;
    // v0.3.7：轮间隔加 ±20% 抖动，打散「整点 × 固定间隔」的批量心跳节律（上游风控特征）
    autoRefreshTimer = autoRefreshTimerApi.set(() => {
      autoRefreshTimer = null;
      if (autoRefreshStopped || !autoRefreshActivated) return;
      if (autoRefreshRunning) {
        scheduleAutoRefresh();
        return;
      }
      void runAutoRefreshBatch();
    }, jitteredIntervalMs(intervalMs, autoRefreshRandom));
  }

  /** 配置变更：清旧计时器；无批次在跑则按新间隔重新排期（运行中的批次结束后按新配置续排）。 */
  function resumeAutoRefreshSchedule() {
    clearAutoRefreshTimer();
    if (!autoRefreshRunning) scheduleAutoRefresh();
  }

  /**
   * 后台刷新一批账号（v0.3.1）：启用且未登录失效的账号，账号并发上限 2（每账号 2 个并发出站 → 最多 4 个）；
   * 单账号失败只记告警不阻断其他账号；完成后按 autoRefresh 间隔链式续排。deactivate / 改为 off 后停止续跑。
   */
  async function runAutoRefreshBatch() {
    if (autoRefreshStopped || !autoRefreshActivated || autoRefreshRunning) {
      if (!autoRefreshStopped && autoRefreshActivated) scheduleAutoRefresh();
      return;
    }
    if (!autoRefreshIntervalMsOf()) return;
    autoRefreshRunning = true;
    try {
      // v0.3.7：账号顺序洗牌，避免每轮以固定顺序对同一批账号齐发出站请求
      const ids = shuffledIds(autoRefreshAccountIds(), autoRefreshRandom);
      let cursor = 0;
      let refreshed = 0;
      let failed = 0;
      const worker = async () => {
        while (!autoRefreshStopped && autoRefreshActivated && autoRefreshIntervalMsOf() > 0 && cursor < ids.length) {
          const id = ids[cursor];
          cursor += 1;
          const current = store.getAccount(id);
          if (!current || current.enabled === false) continue;
          // v0.3.8：登录失效账号按 AUTH_REVIVE_RETRY_MS 节流探测（models 可达即复活），不再永久逐出
          if (!authReviveDue(current)) continue;
          try {
            await refreshAccount(id);
            refreshed += 1;
          } catch (error) {
            failed += 1;
            log('warn', 'auto refresh account failed', { accountId: id, category: normalizeError(error).code });
          }
        }
      };
      if (ids.length > 0) {
        await Promise.all(Array.from({ length: Math.min(2, ids.length) }, () => worker()));
        log('info', 'auto refresh batch finished', { accounts: ids.length, refreshed, failed });
      }
    } catch (error) {
      log('warn', 'auto refresh batch failed', { category: normalizeError(error).code });
    } finally {
      autoRefreshRunning = false;
      if (!autoRefreshStopped && autoRefreshActivated) scheduleAutoRefresh();
    }
  }

  function pruneOAuthSessions() {
    const current = now();
    for (const [loginId, session] of oauthSessions) {
      if (current - session.createdAt > OAUTH_SESSION_TTL_MS) oauthSessions.delete(loginId);
    }
  }

  function requireAccount(id) {
    if (!isValidAccountId(id)) throw notFound('账号不存在');
    const account = store.getAccount(id);
    if (!account) throw notFound('账号不存在');
    return account;
  }

  function decryptAccountDoc(account) {
    if (!account.authCipher) throw new ApiError(409, 'credential_missing', '账号凭据缺失，请重新导入或授权');
    return store.unseal(account.authCipher);
  }

  function applyAuthDoc(account, doc) {
    attachAuthDocument(account, doc);
    account.authCipher = store.seal(doc);
    return account;
  }

  function createAccountRecord({ doc, meta, realm, label, note, priority }) {
    const timestamp = nowIso(now());
    const account = {
      id: randomId('acc_'),
      label: label || meta.nickname || meta.uid || 'WorkBuddy 账号',
      note: note || '',
      realm,
      backend: null,
      enabled: true,
      priority: Number.isInteger(priority) ? priority : 0,
      maxConcurrency: 3,
      rpm: 0,
      modelAllowlist: [],
      models: [],
      modelsUpdatedAt: null,
      quota: { total: null, remain: null, updatedAt: null },
      cooldown: { until: 0, kind: '', reason: '', setAt: 0 },
      errCount: 0,
      errWindowStart: 0,
      lastError: null,
      authExpired: false,
      lastUsedAt: null,
      lastPickedAt: null,
      stats: { requests: 0, successes: 0, failures: 0, lastOutcome: '' },
      createdAt: timestamp,
      updatedAt: timestamp,
      authCipher: null,
    };
    applyAuthDoc(account, doc);
    return account;
  }

  function applyImportedDoc(account, doc, { label, note, priority, overwrite, preserveMeta = false }) {
    applyAuthDoc(account, doc);
    // v0.3.10：覆盖更新（重新授权）时空值不再清空既有元数据——重新授权的语义是「更新登录态」，
    // 用户没填的字段（备注/优先级）保留原值，避免 OAuth 弹窗空备注框把「这个号是谁的」抹掉。
    if (label && (overwrite || !account.label)) account.label = label;
    if (note !== undefined && note !== '') account.note = note;
    else if (preserveMeta) account.note = account.note;
    if (priority !== undefined) account.priority = priority;
    account.enabled = true;
    account.authExpired = false;
    account.cooldown = { until: 0, kind: '', reason: '', setAt: 0 };
    account.errCount = 0;
    account.errWindowStart = 0;
    account.lastError = null;
    account.updatedAt = nowIso(now());
    return account;
  }

  function findDuplicateAccount(accounts, uid, realm, doc) {
    const meta = extractAuthMeta(doc);
    if (meta.uid) {
      return (
        Object.values(accounts).find((item) => item.realm === realm && item.uid === meta.uid) || null
      );
    }
    if (meta.domain && meta.nickname) {
      return (
        Object.values(accounts).find(
          (item) => item.realm === realm && item.domain === meta.domain && item.nickname === meta.nickname,
        ) || null
      );
    }
    return null;
  }

  async function upsertAccountFromAuth({
    doc,
    realm,
    label,
    note,
    priority,
    overwrite = false,
  }) {
    const meta = extractAuthMeta(doc);
    let result;
    try {
      result = await store.mutateAccounts((accounts) => {
        const existing = findDuplicateAccount(accounts, meta.uid, realm, doc);
        if (existing) {
          if (!overwrite) {
            throw conflict('account_exists', '该账号已存在，可选择覆盖更新', {
              accountId: existing.id,
              label: existing.label,
            });
          }
          // v0.3.10：覆盖更新 = 重新授权语义，preserveMeta 保住旧备注/旧优先级
          applyImportedDoc(existing, doc, { label, note, priority, overwrite: true, preserveMeta: true });
          return { changed: true, value: { account: existing, updated: true } };
        }
        assertAccountCapacity(Object.keys(accounts));
        const account = createAccountRecord({ doc, meta, realm, label, note, priority });
        accounts[account.id] = account;
        return { changed: true, value: { account, updated: false } };
      });
    } catch (error) {
      if (error instanceof ApiError) throw error;
      throw normalizeError(error);
    }
    log('info', result.updated ? 'account updated' : 'account imported', {
      accountId: result.account.id,
      realm,
    });
    return result;
  }

  async function ensureFreshAuth(account, doc, { timeoutMs } = {}) {
    if (!shouldRefreshAuth(doc.auth, now(), 60_000)) return { account, doc, refreshed: false };
    // single-flight（P0-2/c）：同账号并发请求等待同一次刷新，结果锁内合并到当前记录（不回写调用前快照）
    const pending = authRefreshInFlight.get(account.id);
    if (pending) {
      const result = await pending;
      const latest = store.getAccount(account.id) || account;
      const latestDoc = latest.authCipher ? store.unseal(latest.authCipher) : result.doc;
      return { account: latest, doc: latestDoc, refreshed: true };
    }
    const task = (async () => {
      try {
        // 签到路径（v0.2.4）传入 timeoutMs：刷新请求沿用签到专用短超时，使同步接口落在宿主 30s 时限内（T-14）
        const refreshConfig = timeoutMs ? { ...config, defaultTimeoutMs: timeoutMs } : config;
        const newAuth = await upstream.refreshAuth({ account, auth: doc.auth, config: refreshConfig });
        const newDoc = { ...doc, auth: newAuth };
        const updated = await store.mergeAccountAuth(account.id, {
          authCipher: store.seal(newDoc),
          authExpired: false,
          lastError: null,
        });
        log('info', 'account token refreshed', { accountId: account.id });
        return { account: updated || account, doc: newDoc, refreshed: true };
      } catch (error) {
        const apiErr = normalizeError(error);
        const authFailed = apiErr.code === 'auth_failed' || apiErr.code === 'auth_expired' || apiErr.status === 401;
        await store
          .mergeAccountAuth(account.id, {
            authExpired: authFailed ? true : undefined,
            lastError: { kind: 'auth', message: sanitizeErrorMessage(apiErr.message), at: now() },
          })
          .catch(() => {});
        log('warn', 'account token refresh failed', { accountId: account.id, category: apiErr.code });
        throw new ApiError(
          apiErr.status === 401 ? 401 : apiErr.status,
          apiErr.code === 'auth_failed' ? 'auth_expired' : apiErr.code,
          apiErr.code === 'auth_failed'
            ? '账号登录态刷新失败，需要重新授权或导入登录态'
            : apiErr.message,
        );
      }
    })();
    authRefreshInFlight.set(account.id, task);
    try {
      return await task;
    } finally {
      authRefreshInFlight.delete(account.id);
    }
  }

  function refreshAccount(accountId) {
    const pending = refreshAccountInFlight.get(accountId);
    if (pending) return pending;
    const task = (async () => {
      const existing = requireAccount(accountId);
      const initialDoc = decryptAccountDoc(existing);
      const { account, doc } = await ensureFreshAuth(existing, initialDoc);
      const auth = doc.auth;
      const results = await Promise.allSettled([
        upstream.fetchModels({ account, auth, config }),
        upstream.fetchBalance({ account, auth, config }),
      ]);
      const errors = [];
      const updated = structuredClone(account);
      const timestamp = nowIso(now());
      let modelsUpdated = false;
      let quotaUpdated = false;
      if (results[0].status === 'fulfilled') {
        updated.models = results[0].value;
        updated.modelsUpdatedAt = timestamp;
        modelsUpdated = true;
      } else {
        const err = normalizeError(results[0].reason);
        errors.push({ field: 'models', code: err.code, message: err.message });
        if (err.code === 'auth_failed' || err.status === 401) updated.authExpired = true;
      }
      if (results[1].status === 'fulfilled') {
        const balance = results[1].value;
        if (balance.known) {
          updated.quota = {
            total: balance.total,
            remain: balance.remain,
            updatedAt: timestamp,
            expiresAt: balance.expiresAt || null,
            packages: Array.isArray(balance.packages) ? balance.packages : [],
          };
          quotaUpdated = true;
        } else {
          errors.push({ field: 'quota', code: 'quota_unknown', message: '上游未返回可解析的积分额度' });
        }
      } else {
        const err = normalizeError(results[1].reason);
        errors.push({ field: 'quota', code: err.code, message: err.message });
        if (err.code === 'auth_failed' || err.status === 401) updated.authExpired = true;
      }
      if (modelsUpdated || quotaUpdated) {
        updated.lastError = null;
        // v0.3.8：任一上游查询成功即证明登录态可用，复活并清失效标记（原写法对已置 true 的账号是 no-op，
        // 导致可自愈账号一旦被标记就永远无法恢复——社区同类项目曾因此误杀 13 个号）
        updated.authExpired = false;
      } else if (errors.length > 0) {
        updated.lastError = {
          kind: errors[0].code,
          message: sanitizeErrorMessage(errors[0].message),
          at: now(),
        };
      }
      updated.updatedAt = timestamp;
      await store.saveAccount(updated);
      if (!modelsUpdated && !quotaUpdated) {
        const first = errors[0];
        throw new ApiError(502, first.code || 'upstream_error', first.message || '刷新账号信息失败');
      }
      log('info', 'account refreshed', {
        accountId: updated.id,
        models: updated.models.length,
        quotaUpdated,
      });
      return {
        account: accountView(updated, now()),
        modelsUpdated,
        quotaUpdated,
        warnings: errors,
      };
    })();
    refreshAccountInFlight.set(accountId, task);
    return task.finally(() => {
      if (refreshAccountInFlight.get(accountId) === task) refreshAccountInFlight.delete(accountId);
    });
  }

  // ---------- accounts ----------

  async function listAccounts(query = {}) {
    const realm = queryValue(query, 'realm');
    const statusFilter = String(queryValue(query, 'status') || 'all').toLowerCase();
    const keyword = String(queryValue(query, 'q') || '').trim().toLowerCase();
    const nowMs = now();
    const items = store
      .listAccounts()
      .map((account) => accountView(account, nowMs))
      .filter((account) => {
        if (realm && account.realm !== realm) return false;
        if (statusFilter !== 'all' && account.status !== statusFilter) return false;
        if (!keyword) return true;
        return [account.label, account.nickname, account.note, account.domain, account.uidMasked]
          .join(' ')
          .toLowerCase()
          .includes(keyword);
      });
    return { items, total: items.length };
  }

  async function importAccount(body) {
    const parsed = parseAccountImport(body, { defaultRealm: config.defaultRealm });
    store.getKey();
    const result = await upsertAccountFromAuth({
      doc: parsed.doc,
      realm: parsed.realm,
      label: parsed.label,
      note: parsed.note,
      priority: parsed.priority,
      overwrite: body.overwrite === true,
    });
    // 每日签到（v0.2.4）：新账号 / 重新导入（登录失效解除）→ 幂等重排（窗口内按 D-1 补跑）
    checkin.requestPlan();
    return {
      account: accountView(result.account, now()),
      updated: result.updated,
    };
  }

  async function updateAccount(accountId, body) {
    const patch = validateAccountPatch(body);
    const existing = requireAccount(accountId);
    const updated = { ...existing, ...patch, updatedAt: nowIso(now()) };
    await store.saveAccount(updated);
    // 每日签到（v0.2.4）：启停变化 → 幂等重排（plan 会清掉不再符合条件的账号计时器；当日重新启用按 D-1 补跑）
    if (patch.enabled !== undefined) checkin.requestPlan();
    log('info', 'account updated', { accountId });
    return accountView(updated, now());
  }

  async function deleteAccount(accountId) {
    const existing = requireAccount(accountId);
    await store.deleteAccount(accountId);
    // 每日签到（v0.2.4，T-03.5）：取消当日排程、移出队列、删除签到记录（流程续体不会复活已删账号）
    checkin.forgetAccount(accountId);
    const state = pruneBindingState(store.readBindings(), now());
    let changed = false;
    for (const [key, entry] of Object.entries(state.bindings)) {
      if (entry?.accountId === accountId) {
        delete state.bindings[key];
        delete state.switchEvents[key];
        changed = true;
      }
    }
    if (changed) await store.saveBindings(state);
    log('info', 'account deleted', { accountId });
    return { deleted: true, accountId: existing.id };
  }

  async function resetAccountState(accountId) {
    const existing = requireAccount(accountId);
    const updated = structuredClone(existing);
    updated.cooldown = { until: 0, kind: '', reason: '', setAt: 0 };
    updated.errCount = 0;
    updated.errWindowStart = 0;
    updated.authExpired = false;
    updated.lastError = null;
    updated.updatedAt = nowIso(now());
    await store.saveAccount(updated);
    // 每日签到（v0.2.4，AC-05.4）：重置后自动签到自下一个窗口恢复——当日不自动补发（仍可手动）
    checkin.blockAutoForToday(accountId);
    log('info', 'account state reset', { accountId });
    return accountView(updated, now());
  }

  /**
   * 手动单账号签到（v0.2.4，仅管理通道）：同步返回该账号签到视图。
   * 账号形状 / 存在性先于一切（T-02.1：requireAccount → 形状非法即 404，零存储以外动作、零上游调用）；
   * 企业 / 登录失效 / 停用 / 终态在 acquire 内判定（零上游请求）；账号投影用 accountView（不展开存储记录）。
   */
  async function manualCheckin(accountId) {
    requireAccount(accountId);
    const outcome = await checkin.checkinAccount(accountId);
    const latest = store.getAccount(accountId);
    if (!latest) throw notFound('账号不存在');
    return { checkin: outcome.checkin, noop: outcome.noop === true, account: accountView(latest) };
  }

  // ---------- OAuth ----------

  async function startOAuth(body) {
    const realm = validateRealm(body.realm, config.defaultRealm);
    store.getKey();
    pruneOAuthSessions();
    const started = await upstream.startOAuth({ realm, config });
    const loginId = randomLoginId();
    oauthSessions.set(loginId, {
      loginId,
      state: started.state,
      authUrl: started.authUrl,
      cookie: started.cookie,
      backend: started.backend,
      realm,
      trace: started.trace,
      createdAt: now(),
      status: 'pending',
      token: null,
      payload: null,
      error: '',
    });
    log('info', 'oauth session started', { realm, loginIdPrefix: loginId.slice(0, 6) });
    return {
      loginId,
      authUrl: started.authUrl,
      realm,
      expiresIn: Math.round(OAUTH_SESSION_TTL_MS / 1000),
    };
  }

  function publicOAuthAccount(meta) {
    return {
      nickname: meta.nickname || '',
      uid: meta.uid || '',
      enterpriseId: meta.enterpriseId || '',
      departmentFullName: meta.departmentFullName || '',
      domain: meta.domain || '',
      tokenExpiresAt: meta.tokenExpiresAt || null,
    };
  }

  async function pollOAuth(loginId) {
    pruneOAuthSessions();
    const session = oauthSessions.get(loginId);
    if (!session) throw notFound('授权会话不存在或已过期');
    if (session.status === 'ready') {
      return { status: 'ready', account: publicOAuthAccount(session.payload.meta) };
    }
    if (session.status === 'error') {
      return { status: 'error', message: session.error };
    }
    try {
      if (!session.token) {
        const token = await upstream.pollOAuthToken(session, config);
        if (!token) return { status: 'pending' };
        session.token = token;
      }
      const accountResult = await upstream.fetchOAuthAccount(session, session.token, config);
      if (accountResult?.pending) return { status: 'pending' };
      const accountData = accountResult?.account && typeof accountResult.account === 'object'
        ? accountResult.account
        : {};
      const nowMs = now();
      const doc = buildAuthDocument({ token: session.token, account: accountData, nowMs });
      const meta = extractAuthMeta(doc);
      session.payload = { doc, meta };
      session.status = 'ready';
      log('info', 'oauth login ready', {
        realm: session.realm,
        uid: meta.uid ? 'present' : 'missing',
      });
      return { status: 'ready', account: publicOAuthAccount(meta) };
    } catch (error) {
      const apiErr = normalizeError(error);
      session.status = 'error';
      session.error = sanitizeErrorMessage(apiErr.message, 180);
      log('warn', 'oauth login failed', { realm: session.realm, category: apiErr.code });
      return { status: 'error', message: session.error };
    }
  }

  async function commitOAuth(loginId, body) {
    pruneOAuthSessions();
    const session = oauthSessions.get(loginId);
    if (!session) throw notFound('授权会话不存在或已过期');
    if (session.status !== 'ready' || !session.payload) {
      throw conflict('oauth_not_ready', '授权尚未完成，请先在浏览器完成登录');
    }
    const meta = session.payload.meta;
    const label = cleanText(body.label || meta.nickname || meta.uid || 'WorkBuddy 账号', 60);
    const note = body.note !== undefined ? cleanText(body.note, 200) : '';
    const priority = body.priority === undefined ? 0 : Number(body.priority);
    if (!Number.isInteger(priority) || priority < -100 || priority > 100) {
      throw validationError('优先级无效', [{ field: 'priority', message: '优先级需为 -100 到 100 的整数' }]);
    }
    const result = await upsertAccountFromAuth({
      doc: session.payload.doc,
      realm: session.realm,
      label,
      note,
      priority,
      overwrite: true,
    });
    oauthSessions.delete(loginId);
    checkin.requestPlan();
    return {
      account: accountView(result.account, now()),
      updated: result.updated,
    };
  }

  function cancelOAuth(loginId) {
    const existed = oauthSessions.delete(loginId);
    return { cancelled: existed };
  }

  // ---------- API keys ----------

  function listKeys() {
    return {
      items: store.listKeys().map(publicKeyRecord),
      total: store.listKeys().length,
    };
  }

  async function createKey(body) {
    const label = cleanText(body.label || 'WorkBuddy 网关 Key', 60);
    const note = cleanText(body.note, 200);
    if (!label) throw validationError('Key 名称无效', [{ field: 'label', message: '名称不能为空' }]);
    const existing = store.listKeys();
    if (existing.length >= MAX_KEYS) throw conflict('key_limit', `最多支持 ${MAX_KEYS} 个对外 API Key`);
    const raw = generateApiKey();
    const timestamp = nowIso(now());
    const record = {
      id: randomId('key_'),
      label,
      prefix: keyPrefix(raw),
      keyHash: sha256Hex(raw),
      enabled: true,
      note,
      createdAt: timestamp,
      lastUsedAt: null,
    };
    // 决策 01-6：credentialKey 未设置时维持 v0.2.0 行为（允许创建 hash-only 旧形态，查看时提示先配置）；
    // 已设置时先 seal 后落盘（P0-3），轮换/查看都以密文为准。
    if (config.credentialKey) {
      record.keyCipher = store.seal({ key: raw });
    }
    await store.saveKeyRecord(record);
    log('info', 'api key created', { keyId: record.id });
    return { key: raw, record: publicKeyRecord(record) };
  }

  async function rotateKey(keyId) {
    if (!isValidKeyId(keyId)) throw notFound('API Key 不存在');
    const existing = store.getKeyRecord(keyId);
    if (!existing) throw notFound('API Key 不存在');
    const raw = generateApiKey();
    // P0-3（v0.2.1）：以新明文重新 seal——不能沿用 {...existing} 带入的旧 keyCipher，否则「查看」会返回已失效的旧明文。
    // credentialKey 缺失时保持 hash-only（与决策 01-6 的 createKey 行为一致）。
    const updated = {
      ...existing,
      prefix: keyPrefix(raw),
      keyHash: sha256Hex(raw),
      keyCipher: config.credentialKey ? store.seal({ key: raw }) : undefined,
      enabled: true,
      updatedAt: nowIso(now()),
    };
    if (!updated.keyCipher) delete updated.keyCipher;
    await store.saveKeyRecord(updated);
    log('info', 'api key rotated', { keyId });
    return { key: raw, record: publicKeyRecord(updated) };
  }

  /**
   * 查看单枚 Key 明文（v0.2.1，仅管理通道；决策 01-1：POST + body {confirm:true}）。
   * 五类失败固定响应（P0-2），判定顺序：无密文先于解密（避免旧版记录误报密钥不匹配）。
   * 成功 { key, record } 与 create/rotate 一致；审计日志只含 keyId 与结果类别，不含明文/密文。
   */
  async function revealKey(keyId, body) {
    if (!isValidKeyId(keyId) || !store.getKeyRecord(keyId)) throw notFound('API Key 不存在');
    if (!isPlainObject(body) || body.confirm !== true) throw new ApiError(400, 'invalid_request', '缺少确认标志，需 {confirm:true}');
    const record = store.getKeyRecord(keyId);
    const audit = (outcome) => log('info', 'api key reveal', { keyId, outcome });
    if (!config.credentialKey) {
      audit('config_required');
      throw new ApiError(409, 'config_required', '请先在插件配置中设置“凭据加密密钥”，再查看 Key 明文');
    }
    // 存量记录无密文（v0.2.0 及更早创建）：明确「不可恢复」，先于解密判定
    if (!record.keyCipher || typeof record.keyCipher !== 'object') {
      audit('not_recoverable');
      throw new ApiError(409, 'key_not_recoverable', '该 Key 创建于旧版，明文不可恢复；请轮换后使用新 Key', { action: 'rotate' });
    }
    let doc;
    try {
      doc = store.unseal(record.keyCipher);
    } catch {
      // Key 面向文案（决策 01-7）：不改 storage.unseal 的账号面向文案，在 service 层捕获改写
      audit('credential_key_mismatch');
      throw new ApiError(409, 'credential_key_mismatch_key', '凭据加密密钥已更换，该 Key 明文无法恢复，请轮换');
    }
    const raw = doc?.key;
    if (typeof raw !== 'string' || !/^wbk_[a-f0-9]{64}$/.test(raw) || sha256Hex(raw) !== record.keyHash) {
      audit('not_recoverable');
      throw new ApiError(409, 'key_not_recoverable', 'Key 密文无法还原为有效明文；请轮换后使用新 Key', { action: 'rotate' });
    }
    audit('revealed');
    return { key: raw, record: publicKeyRecord(record) };
  }

  /** 模型并集只读接口（v0.2.1 AC-06）：known=所有未删除账号模型并集；available=当前可用账号支持模型。 */
  function getModelsSync() {
    const accounts = store.listAccounts();
    const nowMs = now();
    const known = unionModelIds(accounts);
    const availableIds = availableModelIds(accounts, nowMs);
    const available = unionModelIds(accounts.filter((account) => isAccountCurrentlyUsable(account, nowMs))).filter((id) => availableIds.has(id));
    return { known, available };
  }

  async function deleteKey(keyId) {
    if (!isValidKeyId(keyId)) throw notFound('API Key 不存在');
    const existing = store.getKeyRecord(keyId);
    if (!existing) throw notFound('API Key 不存在');
    await store.deleteKeyRecord(keyId);
    log('info', 'api key deleted', { keyId });
    return { deleted: true, keyId };
  }

  // ---------- bindings / meta ----------

  function getBindings() {
    const state = pruneBindingState(store.readBindings(), now());
    const accounts = new Map(store.listAccounts().map((account) => [account.id, account]));
    const items = listBindings(state, now()).map((item) => ({
      ...item,
      accountLabel: accounts.get(item.accountId)?.label || '(已删除)',
      model: item.model,
    }));
    return { items, total: items.length };
  }

  async function clearBindings() {
    await store.saveBindings({ bindings: {}, switchEvents: {} });
    log('info', 'session bindings cleared');
    return { cleared: true };
  }

  async function getMeta() {
    const nowMs = now();
    const accounts = store.listAccounts().map((account) => publicAccount(account, nowMs));
    const keys = store.listKeys();
    const pruned = pruneBindingState(store.readBindings(), nowMs);
    const counts = {
      total: accounts.length,
      active: 0,
      cooling: 0,
      disabled: 0,
      quotaExhausted: 0,
      authExpired: 0,
    };
    let quotaRemainSum = 0;
    let quotaKnown = 0;
    for (const account of accounts) {
      if (account.status === ACCOUNT_STATUS.ACTIVE) counts.active += 1;
      else if (account.status === ACCOUNT_STATUS.COOLING) counts.cooling += 1;
      else if (account.status === ACCOUNT_STATUS.DISABLED) counts.disabled += 1;
      else if (account.status === ACCOUNT_STATUS.QUOTA_EXHAUSTED) counts.quotaExhausted += 1;
      else if (account.status === ACCOUNT_STATUS.AUTH_EXPIRED) counts.authExpired += 1;
      if (typeof account.quota.remain === 'number' && Number.isFinite(account.quota.remain)) {
        quotaRemainSum += account.quota.remain;
        quotaKnown += 1;
      }
    }
    return {
      plugin: { id: PLUGIN_ID, version: PLUGIN_VERSION },
      config: {
        credentialKeySet: Boolean(config.credentialKey),
        defaultRealm: config.defaultRealm,
        cnBackend: config.cnBackend,
        globalBackend: config.globalBackend,
        sessionAffinity: config.sessionAffinity,
        autoSwitchOn429: config.autoSwitchOn429,
        maxAccountsPerRequest: config.maxAccountsPerRequest,
        defaultCooldownSeconds: config.defaultCooldownSeconds,
        autoRefresh: config.autoRefresh,
        autoRefreshSec: autoRefreshSecondsOf(config),
        publicBaseUrlOverride: config.publicBaseUrlOverride,
      },
      accounts: { ...counts, quotaRemainSum, quotaKnown },
      keys: { total: keys.length, enabled: keys.filter((item) => item.enabled !== false).length },
      bindings: { total: Object.keys(pruned.bindings).length },
      gateway: {
        ...GATEWAY_SPEC,
        baseUrlOverride: config.publicBaseUrlOverride,
      },
      // 每日签到（v0.2.4）：开关状态、运行状态（刷新后仍可见）、窗口说明
      checkin: checkin.metaView(),
    };
  }

  // ---------- route ----------

  async function route(method, parts, query, body) {
    if (parts.length === 0) throw notFound('接口不存在');
    if (parts[0] === 'meta' && parts.length === 1 && method === 'GET') return getMeta();
    if (parts[0] === 'accounts') {
      if (parts.length === 1 && method === 'GET') return listAccounts(query);
      if (parts.length === 2 && parts[1] === 'import' && method === 'POST') return importAccount(body);
      if (parts.length === 3 && parts[1] === 'oauth' && parts[2] === 'start' && method === 'POST') {
        return startOAuth(body);
      }
      if (parts.length === 3 && parts[1] === 'oauth' && method === 'GET') {
        return pollOAuth(parts[2]);
      }
      if (parts.length === 4 && parts[1] === 'oauth' && parts[3] === 'commit' && method === 'POST') {
        return commitOAuth(parts[2], body);
      }
      if (parts.length === 3 && parts[1] === 'oauth' && method === 'DELETE') {
        return cancelOAuth(parts[2]);
      }
      if (parts.length === 2 && method === 'PUT') return updateAccount(parts[1], body);
      if (parts.length === 2 && method === 'DELETE') return deleteAccount(parts[1]);
      if (parts.length === 3 && parts[2] === 'refresh' && method === 'POST') {
        return refreshAccount(parts[1]);
      }
      if (parts.length === 3 && parts[2] === 'reset-state' && method === 'POST') {
        return resetAccountState(parts[1]);
      }
      // 每日签到（v0.2.4，仅管理通道；T-02.2）：放在 oauth 分支之后并显式排除保留段，不遮蔽 /accounts/oauth/* 与 /accounts/import
      if (parts.length === 3 && parts[2] === 'checkin' && method === 'POST' && parts[1] !== 'oauth' && parts[1] !== 'import') {
        return manualCheckin(parts[1]);
      }
    }
    if (parts[0] === 'keys') {
      if (parts.length === 1 && method === 'GET') return listKeys();
      if (parts.length === 1 && method === 'POST') return createKey(body);
      if (parts.length === 2 && method === 'DELETE') return deleteKey(parts[1]);
      if (parts.length === 3 && parts[2] === 'rotate' && method === 'POST') return rotateKey(parts[1]);
      if (parts.length === 3 && parts[2] === 'reveal' && method === 'POST') return revealKey(parts[1], body);
    }
    // 每日签到（v0.2.4，仅管理通道）：全部签到（受理即返回）与自动签到开关；请求体 / query 对签到接口无语义（T-02.3/4）
    if (parts[0] === 'checkin') {
      if (parts.length === 2 && parts[1] === 'run' && method === 'POST') return checkin.runAll();
      if (parts.length === 2 && parts[1] === 'settings' && method === 'PUT') return checkin.updateSettings(body);
    }
    if (parts[0] === 'models-sync' && parts.length === 1 && method === 'GET') return getModelsSync();
    if (parts[0] === 'bindings') {
      if (parts.length === 1 && method === 'GET') return getBindings();
      if (parts.length === 1 && method === 'DELETE') return clearBindings();
    }
    throw notFound('接口不存在');
  }

  async function handleApi(request) {
    try {
      const method = String(request?.method || 'GET').toUpperCase();
      const parts = parsePath(request?.path || '/');
      const query = isPlainObject(request?.query) ? request.query : {};
      const body = method === 'GET' || method === 'HEAD' ? {} : parseRequestBody(request);
      const data = await route(method, parts, query, body);
      return { status: 200, contentType: 'application/json', body: JSON.stringify(data) };
    } catch (error) {
      const apiErr = normalizeError(error);
      return {
        status: apiErr.status,
        contentType: 'application/json',
        body: JSON.stringify({ error: { code: apiErr.code, message: apiErr.message, ...apiErr.extra } }),
      };
    }
  }

  // ---------- 网关数据面（公共路由） ----------

  /** 账号结果登记（P0-2）：锁内读-改-写，只合并状态字段；client_cancelled 不计失败不冷却（AC-08）。 */
  function gatewayMarkOutcome(accountId, outcome, options = {}) {
    const nowMs = now();
    return store
      .mutateAccount(accountId, (current) => {
        if (outcome === 'client_cancelled') {
          return {
            stats: {
              requests: (Number(current.stats?.requests) || 0) + 1,
              successes: Number(current.stats?.successes) || 0,
              failures: Number(current.stats?.failures) || 0,
              lastOutcome: 'client_cancelled',
            },
            lastUsedAt: nowMs,
          };
        }
        const next = applyOutcome(current, outcome, {
          nowMs,
          message: options.message || 'upstream error',
          headers: options.headers,
          cooldownSeconds:
            options.cooldownSeconds
            ?? cooldownSecondsFor(outcome, {
              headers: options.headers,
              // parseMessage 仅用于解析重置墙钟（6004），不落盘；lastError.message 只用脱敏摘要（P1-1）
              message: options.parseMessage ?? options.message,
              defaultCooldownSeconds: config.defaultCooldownSeconds,
              nowMs,
            }),
          authExpired: options.authExpired === true,
        });
        return {
          stats: next.stats,
          cooldown: next.cooldown,
          errCount: next.errCount,
          errWindowStart: next.errWindowStart,
          lastError: next.lastError,
          lastUsedAt: next.lastUsedAt ?? current.lastUsedAt,
          authExpired: next.authExpired,
        };
      })
      .catch(() => null);
  }

  const gateway = createGatewayHandler({
    store,
    upstream,
    getConfig: () => config,
    log,
    now,
    touchKey: (keyId, atMs) => {
      store.touchKeyRecord(keyId, atMs).catch(() => {});
    },
    mutateAccount: (id, mutator) => store.mutateAccount(id, mutator),
    markOutcome: gatewayMarkOutcome,
    unsealAccount: (account) => store.unseal(account.authCipher),
    refreshAuth: async (account, { auth }) => {
      const refreshed = await ensureFreshAuth(account, { auth });
      return { auth: refreshed.doc.auth };
    },
    runtime: gatewayRuntime,
    // v0.3.9：选号抽签随机源（测试注入确定性 rng；缺省 Math.random）。
    // 注意不复用签到 rng：那是 rng(min,max) 整数签名，抽签需要 () => [0,1) 无参签名。
    schedulerRandom: typeof schedulerRandom === 'function' ? schedulerRandom : undefined,
  });

  /** 公共路由入口：可并发重入，每请求状态全在 gateway.handleHttp 闭包内。 */
  async function handleHttp(request, response) {
    return gateway.handleHttp(request, response);
  }

  service = {
    activate,
    deactivate,
    configChanged,
    handleApi,
    handleHttp,
    _internals: {
      store,
      upstream,
      gateway,
      scheduler: { applyOutcome, classifyError, listBindings, pruneBindingState, selectAccount },
      checkin,
      getConfig: () => config,
      gatewayRuntime,
      setRecent429: (accountId, count) => recent429.set(accountId, { count, at: now() }),
    },
  };
  return service;
}

export { dedupeKeyForAccount, inferRealm };

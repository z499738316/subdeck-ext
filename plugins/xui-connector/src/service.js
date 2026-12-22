/* 业务服务层：面板管理、同步、客户端/节点操作、Subdeck 订阅映射与 API 路由。 */
import {
  GB_BYTES,
  MAX_PANELS,
  MAX_SYNC_CONCURRENCY,
  DEFAULT_CONFIG,
  DEFAULT_TIMEOUT_MS,
  MIN_TIMEOUT_MS,
  MAX_TIMEOUT_MS,
  MAX_CONTENT_BYTES,
  CONTENT_FETCH_TIMEOUT_MS,
  CONTENT_ERRORS,
  SUBSCRIPTION_MODE_REMOTE,
  SUBSCRIPTION_MODE_LOCAL,
  PANEL_SUBSCRIPTION_MODE_DEFAULT,
  MAPPING_SUBSCRIPTION_MODE_DEFAULT,
  REMOTE_NO_CACHE,
  PANEL_STATUS,
  SYNC_STATUS,
  SYNC_INTERVAL_MS,
  PLUGIN_ID,
  PLUGIN_VERSION,
  SUBSCRIPTION_CONTENT_WRITABLE,
  PANEL_UPDATE_TIMEOUT_MS,
  PANEL_UPDATE_MIN_WAIT_MS,
  PANEL_UPDATE_SUGGESTIONS,
} from './constants.js';
import {
  ApiError,
  badRequest,
  conflict,
  notFound,
  validationError,
  normalizeError,
  mapHostError,
  errorBody,
} from './errors.js';
import { randomId, sha256Hex } from './crypto.js';
import { createStore, isValidPanelId } from './storage.js';
import {
  normalizeBaseUrl as normalizeSubscriptionBaseOf,
  versionEquals,
  sanitizeText,
  sanitizeVersionText,
  versionLabel,
} from './xui.js';
import {
  createXuiClient,
  deriveSnapshot,
  buildNodePayload,
  buildClientCreateBodyV3,
  buildLegacyClientConfig,
  addLegacyClientToInbound,
  updateLegacyClientInInbound,
  updateNodePayloadFromInput,
  validatePanelFields,
  buildInboundPayload,
  isPlausibleSubscriptionContent,
  subIdIndexFromInbounds,
  findRawClientConfig,
  buildV3UpdateBody,
  buildSubscriptionUrl,
} from './xui.js';

const CONTROL_PATTERN = /[\u0000-\u001f\u007f]/;
const SUB_ID_PATTERN = /^[A-Za-z0-9_-]{1,64}$/;

/** 面板订阅模式读取（R-27）：缺字段读作 remote；集合以外脏值返回 null（fail-closed，由调用方处理）。 */
function panelModeOf(panel) {
  const value = panel?.subscriptionMode;
  if (value === undefined || value === null || value === '') return PANEL_SUBSCRIPTION_MODE_DEFAULT;
  return value === SUBSCRIPTION_MODE_REMOTE || value === SUBSCRIPTION_MODE_LOCAL ? value : null;
}

/** 映射订阅模式读取（R-27）：缺字段读作 local（migrate 语义）；集合以外脏值返回 null。 */
function mappingModeOf(mapping) {
  const value = mapping?.subscriptionMode;
  if (value === undefined || value === null || value === '') return MAPPING_SUBSCRIPTION_MODE_DEFAULT;
  return value === SUBSCRIPTION_MODE_REMOTE || value === SUBSCRIPTION_MODE_LOCAL ? value : null;
}

/** 面板记录的订阅内容地址归一化（remote 模式专用分支，R-26b：不使用 createXuiClient 的回退解析）；非法/未配置返回 null。 */
function normalizedSubscriptionBase(panel) {
  const raw = panel?.subscriptionBaseUrl;
  if (typeof raw !== 'string' || !raw.trim()) return null;
  try {
    return normalizeSubscriptionBaseOf(raw);
  } catch {
    return null;
  }
}

/** 订阅内容地址指纹（非敏感：管理员配置的 base，不含 subId；Q-11 采纳项，R-07 已登记例外）。 */
function baseHashOf(panel) {
  const base = normalizedSubscriptionBase(panel);
  return base ? sha256Hex(base) : null;
}

/** remote 映射的地址前缀是否已与面板现值不一致（Q-11/R-31：标记待同步、停止刷新请求）。 */
function mappingBaseStale(mapping, panel) {
  if (mappingModeOf(mapping) !== SUBSCRIPTION_MODE_REMOTE) return false;
  const current = baseHashOf(panel);
  if (!current) return true;
  const recorded = typeof mapping.subscriptionBaseHash === 'string' ? mapping.subscriptionBaseHash : '';
  return !recorded || recorded !== current;
}

function contentResultOf(code, at) {
  return { code, message: CONTENT_ERRORS[code] || CONTENT_ERRORS.fetch_failed, at };
}

function contentNoteOf(mode, contentSynced, contentError, refreshRequested = false, hasMapping = true, urlWritten = false) {
  if (!hasMapping) return '';
  if (mode === SUBSCRIPTION_MODE_REMOTE) {
    if (!contentSynced) {
      // 失败态文案与实际状态一致：地址已写入但刷新请求失败 / 未写入（保持原状）两种情形分开表述。
      const reason = contentError?.message || CONTENT_ERRORS.not_synced;
      return urlWritten
        ? `远程订阅地址已更新，但刷新请求失败：${reason}。可稍后重试。`
        : `远程订阅未更新：${reason}。映射保持原状，可稍后重试。`;
    }
    return refreshRequested
      ? '远程订阅地址已写入（实时抓取），并已请求 Subdeck 刷新。'
      : '远程订阅地址已写入 Subdeck（实时抓取），内容由 Subdeck 每次访问按地址获取。';
  }
  if (contentSynced) return '订阅内容已同步至 Subdeck 本地订阅。';
  const reason = contentError?.message || CONTENT_ERRORS.not_synced;
  return `订阅内容未同步：${reason}。映射已保存，可稍后重试。`;
}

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
  // 宿主对无请求体的 DELETE 等请求在非 JSON content-type 下可能转发字符串 "[object Object]"；视为空请求体。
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
  const segments = raw.split('/').filter(Boolean).map((segment) => {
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
  if (typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean') {
    return value;
  }
  return Array.isArray(value) ? value[0] : undefined;
}

function queryBool(query, key, fallback = false) {
  const value = queryValue(query, key);
  if (value === undefined) return fallback;
  if (typeof value === 'boolean') return value;
  if (value === 'true' || value === '1') return true;
  if (value === 'false' || value === '0') return false;
  return fallback;
}

function toIso(ms) {
  return new Date(ms).toISOString();
}

function normalizeConfig(raw) {
  const source = isPlainObject(raw) ? raw : {};
  const config = { ...DEFAULT_CONFIG, ...source };
  if (!Object.hasOwn(SYNC_INTERVAL_MS, config.syncInterval)) config.syncInterval = 'off';
  const timeout = Number(config.defaultTimeoutMs);
  config.defaultTimeoutMs = Number.isFinite(timeout)
    ? Math.min(MAX_TIMEOUT_MS, Math.max(MIN_TIMEOUT_MS, Math.trunc(timeout)))
    : DEFAULT_TIMEOUT_MS;
  if (config.offlineClientPolicy !== 'disable' && config.offlineClientPolicy !== 'keep') {
    config.offlineClientPolicy = 'disable';
  }
  config.autoCreateSubscription = config.autoCreateSubscription !== false;
  config.credentialKey = typeof config.credentialKey === 'string' ? config.credentialKey : '';
  return config;
}

function parseInboundIds(raw, field = 'inboundIds') {
  if (!Array.isArray(raw) || raw.length === 0 || raw.length > 100) {
    throw validationError('绑定节点无效', [{ field, message: '请至少选择一个绑定节点' }]);
  }
  const ids = [];
  for (const item of raw) {
    const id = Number(item);
    if (!Number.isInteger(id) || id < 1) {
      throw validationError('绑定节点无效', [{ field, message: '节点 ID 必须是正整数' }]);
    }
    if (!ids.includes(id)) ids.push(id);
  }
  return ids.sort((a, b) => a - b);
}

function parseInboundId(raw) {
  const id = Number(raw);
  if (!Number.isInteger(id) || id < 1) throw badRequest('节点 ID 无效');
  return id;
}

function validateSubscriptionName(raw) {
  const name = typeof raw === 'string' ? raw.trim() : '';
  if (!name || name.length > 100 || CONTROL_PATTERN.test(name)) {
    throw validationError('订阅名称无效', [
      { field: 'subscriptionName', message: '订阅名称需为 1–100 字符' },
    ]);
  }
  return name;
}

function sanitizeStoredError(error) {
  if (!error || typeof error !== 'object') return null;
  return {
    category: String(error.category || 'error').slice(0, 60),
    message: String(error.message || '操作失败').slice(0, 200),
    at: String(error.at || ''),
  };
}

/* ---------- 面板更新：检查失败固定分类（AC-01 五类，不含面板原始响应/凭据） ---------- */

const PANEL_UPDATE_CHECK_CATEGORIES = Object.freeze({
  auth: '认证失败',
  unreachable: '连接失败 / 超时',
  unsupported: '面板版本不支持该接口',
  panel_error: '面板获取最新版本失败',
  unknown: '未知错误',
});

/** 触发请求的明确错误码（弹窗就近显示，不进入「结果待确认」）；其余视为结果未知。 */
const PANEL_UPDATE_TRIGGER_DEFINITE_CODES = Object.freeze([
  'auth_failed',
  'not_found',
  'unsupported',
  'panel_rejected',
  'permission_denied',
  'invalid_params',
  'credential_missing',
  'config_required',
  'credential_key_mismatch',
  // 宿主在请求离开前即拒绝（出站限流 / 策略拒绝内网地址）：面板必然未收到触发请求，属明确失败。
  'rate_limited',
  'network_denied',
]);

function updateCheckCategoryOf(apiErr) {
  const code = String(apiErr?.code || '');
  if (code === 'auth_failed') return 'auth';
  if (['timeout', 'network_error', 'dns_error', 'network_denied', 'response_too_large'].includes(code)) {
    return 'unreachable';
  }
  if (['not_found', 'not_supported', 'unsupported'].includes(code)) return 'unsupported';
  if (
    [
      'panel_rejected',
      'update_info_invalid',
      'panel_unavailable',
      'invalid_response',
      'login_failed',
      'upstream_error',
      'credential_missing',
      'config_required',
      'credential_key_mismatch',
      'engine_unavailable',
    ].includes(code)
  ) {
    return 'panel_error';
  }
  return 'unknown';
}

function buildClientPatch(body) {
  const patch = {};
  const legacy = {};
  if (body.enable !== undefined) {
    if (typeof body.enable !== 'boolean') {
      throw validationError('启用状态无效', [{ field: 'enable', message: 'enable 必须是布尔值' }]);
    }
    patch.enable = body.enable;
    legacy.enable = body.enable;
  }
  if (body.totalGb !== undefined && body.totalGb !== null && body.totalGb !== '') {
    const gb = Number(body.totalGb);
    if (!Number.isFinite(gb) || gb < 0 || gb > 1000000) {
      throw validationError('流量额度无效', [{ field: 'totalGb', message: '流量额度需为 0–1000000 GB' }]);
    }
    const bytes = Math.round(gb * GB_BYTES);
    patch.totalGB = bytes;
    legacy.totalGB = bytes;
  }
  if (body.expiryTime !== undefined && body.expiryTime !== null && body.expiryTime !== '') {
    const expiry = Number(body.expiryTime);
    if (!Number.isFinite(expiry) || expiry < 0) {
      throw validationError('到期时间无效', [{ field: 'expiryTime', message: '到期时间需为 ≥0 的毫秒时间戳' }]);
    }
    patch.expiryTime = Math.trunc(expiry);
    legacy.expiryTime = patch.expiryTime;
  }
  for (const key of ['limitIp', 'reset', 'resetDay', 'resetMax', 'resetWeekday']) {
    if (body[key] !== undefined && body[key] !== null && body[key] !== '') {
      const value = Number(body[key]);
      if (!Number.isInteger(value) || value < 0) {
        throw validationError(`${key} 无效`, [{ field: key, message: '需为 ≥0 的整数' }]);
      }
      patch[key] = value;
      legacy[key] = value;
    }
  }
  if (body.flow !== undefined) {
    if (typeof body.flow !== 'string' || body.flow.length > 100 || CONTROL_PATTERN.test(body.flow)) {
      throw validationError('Flow 无效', [{ field: 'flow', message: 'Flow 格式无效' }]);
    }
    patch.flow = body.flow.trim();
    legacy.flow = patch.flow;
  }
  if (body.comment !== undefined) {
    if (typeof body.comment !== 'string' || body.comment.length > 200 || CONTROL_PATTERN.test(body.comment)) {
      throw validationError('备注无效', [{ field: 'comment', message: '备注最长 200 字符' }]);
    }
    patch.comment = body.comment.trim();
    legacy.comment = patch.comment;
  }
  return { patch, legacy };
}

export function createService(options) {
  const { host, dataDir, now = () => Date.now(), syncConcurrency = MAX_SYNC_CONCURRENCY } = options;
  if (!host) throw new Error('host is required');
  if (!dataDir) throw new Error('dataDir is required');
  const store = createStore({ host, dataDir });
  const httpRequest = options.httpRequest || ((req) => host.http.request(req));

  let config = { ...DEFAULT_CONFIG };
  let syncTimer = null;
  const sessions = new Map();
  const inFlightSync = new Map();
  /** 面板更新状态机：内存为准 + 活动态持久化到插件 KV（ST-12），进程启动时经 loadPanelUpdates 恢复。 */
  const panelUpdates = new Map();
  /** 同一面板在途的状态推进（ST-13：并发状态查询合并为同一 Promise）。 */
  const inFlightUpdateAdvances = new Map();

  function log(level, message, meta) {
    const payload = { level, message: String(message).slice(0, 500) };
    if (meta !== undefined) payload.meta = meta;
    Promise.resolve()
      .then(() => host.log.write(payload))
      .catch(() => {});
  }

  function clearTimer() {
    if (syncTimer) {
      clearInterval(syncTimer);
      syncTimer = null;
    }
  }

  function startTimer() {
    clearTimer();
    const ms = SYNC_INTERVAL_MS[config.syncInterval] || 0;
    if (!ms) return;
    syncTimer = setInterval(() => {
      void syncAll({ reason: 'auto' }).catch((error) => {
        log('warn', '自动同步失败', { category: normalizeError(error).code });
      });
    }, ms);
    syncTimer.unref?.();
  }

  async function reloadConfig() {
    const raw = await host.config.get();
    config = normalizeConfig(raw);
    store.clearKeyCache();
    sessions.clear();
    startTimer();
  }

  async function activate() {
    await reloadConfig();
    await loadPanelUpdates();
    log('info', 'xui-connector activated', { version: PLUGIN_VERSION });
  }

  async function configChanged() {
    await reloadConfig();
    log('info', 'xui-connector config reloaded', { syncInterval: config.syncInterval });
  }

  function deactivate() {
    clearTimer();
    sessions.clear();
    panelUpdates.clear();
    inFlightUpdateAdvances.clear();
  }

  // ---------- 面板与连接 ----------

  async function requirePanel(panelId) {
    const panel = await store.getPanel(panelId);
    if (!panel) throw notFound('面板不存在');
    return panel;
  }

  async function credentialsFor(panel) {
    const creds = await store.readSecret(config.credentialKey, panel.id);
    if (!creds) throw new ApiError(409, 'credential_missing', '面板凭据缺失，请重新编辑面板并填写凭据');
    return creds;
  }

  function signatureOf(panel, creds) {
    return sha256Hex(
      JSON.stringify([
        panel.baseUrl,
        panel.subscriptionBaseUrl || '',
        creds.authType,
        creds.apiToken || '',
        creds.username || '',
        creds.password || '',
        config.defaultTimeoutMs,
      ]),
    );
  }

  function clientFor(panel, creds, { fresh = false } = {}) {
    const sig = signatureOf(panel, creds);
    const cached = sessions.get(panel.id);
    if (!fresh && cached && cached.sig === sig) return cached.client;
    const client = createXuiClient({
      baseUrl: panel.baseUrl,
      subscriptionBaseUrl: panel.subscriptionBaseUrl || '',
      credentials: creds,
      timeoutMs: config.defaultTimeoutMs,
      httpRequest,
      now,
    });
    sessions.set(panel.id, { sig, client });
    return client;
  }

  function invalidateSession(panelId) {
    sessions.delete(panelId);
  }

  function getPanelCache(panelId) {
    const cache = store.readCache(panelId);
    if (!cache || !cache.snapshot || !Array.isArray(cache.snapshot.clients)) return null;
    return cache;
  }

  function emptySnapshot() {
    return {
      nodes: [],
      clients: [],
      stats: {
        nodeCount: 0,
        clientCount: 0,
        enabledClientCount: 0,
        vlessReality: 0,
        hysteria2: 0,
        nodeTypeCounts: {},
      },
    };
  }

  function computeSyncStatus(client, mapping, panel = null) {
    if (!mapping) return SYNC_STATUS.PENDING;
    if (mapping.status === SYNC_STATUS.ORPHANED) return SYNC_STATUS.ORPHANED;
    // Q-11/R-31：remote 映射的地址前缀与面板现值不一致 → 待同步（地址待更新），停止自动刷新请求。
    if (panel && mappingModeOf(mapping) === SUBSCRIPTION_MODE_REMOTE && mappingBaseStale(mapping, panel)) {
      return SYNC_STATUS.PENDING;
    }
    return mapping.subIdHash === client.subIdHash ? SYNC_STATUS.SYNCED : SYNC_STATUS.PENDING;
  }

  /** 投影内容同步字段（白名单输出；code 只允许固定枚举，message 用固定文案）。 */
  function publicContentOf(mapping) {
    if (!mapping || typeof mapping !== 'object') {
      return { contentSynced: false, contentError: null, contentSyncedAt: null };
    }
    const synced = mapping.contentSynced === true;
    if (synced) {
      return {
        contentSynced: true,
        contentError: null,
        contentSyncedAt: mapping.contentSyncedAt || null,
      };
    }
    const rawCode = mapping.contentError && typeof mapping.contentError === 'object'
      ? String(mapping.contentError.code || '')
      : '';
    const code = Object.hasOwn(CONTENT_ERRORS, rawCode) ? rawCode : 'not_synced';
    const at = mapping.contentError && typeof mapping.contentError === 'object'
      ? String(mapping.contentError.at || '')
      : '';
    return {
      contentSynced: false,
      contentError: { code, message: CONTENT_ERRORS[code], at },
      contentSyncedAt: null,
    };
  }

  function publicMapping(mapping, client, panel = null) {
    if (!mapping) return null;
    return {
      status: computeSyncStatus(client, mapping, panel),
      subscriptionMode: mappingModeOf(mapping) || MAPPING_SUBSCRIPTION_MODE_DEFAULT,
      subscriptionId: mapping.subscriptionId || null,
      subscriptionName: mapping.subscriptionName || '',
      subscriptionEnabled: mapping.subscriptionEnabled !== false,
      subscriptionRevision: mapping.subscriptionRevision || null,
      syncedAt: mapping.syncedAt || null,
      updatedAt: mapping.updatedAt || null,
      ...publicContentOf(mapping),
      autoDisabled: Boolean(mapping.autoDisabled),
      lastError: mapping.lastError || null,
    };
  }

  function publicClient(panel, client, mapping) {
    return {
      panelId: panel.id,
      panelName: panel.name,
      email: client.email,
      emailKey: client.emailKey,
      enable: client.enable !== false,
      subIdMasked: client.subIdMasked || '',
      totalBytes: client.totalBytes || 0,
      usedBytes: client.usedBytes || 0,
      up: client.up || 0,
      down: client.down || 0,
      expiryTime: client.expiryTime || 0,
      limitIp: client.limitIp || 0,
      reset: client.reset || 0,
      resetDay: client.resetDay || 0,
      resetMax: client.resetMax || 0,
      resetWeekday: client.resetWeekday || 0,
      inboundIds: client.inboundIds || [],
      nodes: client.nodes || [],
      mapping: publicMapping(mapping, client, panel),
      syncStatus: computeSyncStatus(client, mapping, panel),
      ...publicContentOf(mapping),
      lastSyncAt: panel.lastSyncAt || null,
    };
  }

  function orphanClientFromMapping(panel, mapping) {
    return {
      panelId: panel.id,
      panelName: panel.name,
      email: mapping.email,
      emailKey: mapping.emailKey,
      enable: false,
      subIdMasked: mapping.subIdMasked || '',
      totalBytes: 0,
      usedBytes: 0,
      up: 0,
      down: 0,
      expiryTime: 0,
      limitIp: 0,
      reset: 0,
      resetDay: 0,
      resetMax: 0,
      resetWeekday: 0,
      inboundIds: [],
      nodes: [],
      mapping: publicMapping({ ...mapping, status: SYNC_STATUS.ORPHANED }, { subIdHash: mapping.subIdHash }, panel),
      syncStatus: SYNC_STATUS.ORPHANED,
      ...publicContentOf(mapping),
      lastSyncAt: panel.lastSyncAt || null,
    };
  }

  function publicNode(panel, node) {
    return {
      ...node,
      panelId: panel.id,
      panelName: panel.name,
    };
  }

  function panelView(panel, cache, mappings) {
    const snapshot = cache?.snapshot || emptySnapshot();
    const mappingMap = new Map(mappings.map((item) => [item.emailKey, item]));
    const clientKeys = new Set(snapshot.clients.map((client) => client.emailKey));
    let syncedClients = 0;
    let pendingClients = 0;
    for (const client of snapshot.clients) {
      const status = computeSyncStatus(client, mappingMap.get(client.emailKey), panel);
      if (status === SYNC_STATUS.SYNCED) syncedClients += 1;
      else if (status === SYNC_STATUS.PENDING) pendingClients += 1;
    }
    const orphanedMappings = mappings.filter(
      (mapping) => mapping.status === SYNC_STATUS.ORPHANED || !clientKeys.has(mapping.emailKey),
    ).length;
    return {
      id: panel.id,
      name: panel.name,
      baseUrl: panel.baseUrl,
      subscriptionBaseUrl: panel.subscriptionBaseUrl || '',
      subscriptionMode: panelModeOf(panel) || PANEL_SUBSCRIPTION_MODE_DEFAULT,
      authType: panel.authType,
      region: panel.region || '',
      note: panel.note || '',
      enabled: panel.enabled !== false,
      createdAt: panel.createdAt,
      updatedAt: panel.updatedAt,
      credentialSet: true,
      version: panel.version || cache?.version || null,
      flavor: panel.flavor || cache?.flavor || null,
      lastStatus: panel.lastStatus || PANEL_STATUS.UNKNOWN,
      lastError: sanitizeStoredError(panel.lastError),
      lastTestAt: panel.lastTestAt || null,
      lastSyncAt: panel.lastSyncAt || cache?.fetchedAt || null,
      cacheFetchedAt: cache?.fetchedAt || null,
      stats: {
        nodes: snapshot.stats.nodeCount || 0,
        clients: snapshot.stats.clientCount || 0,
        enabledClients: snapshot.stats.enabledClientCount || 0,
        vlessReality: snapshot.stats.vlessReality || 0,
        hysteria2: snapshot.stats.hysteria2 || 0,
        syncedClients,
        pendingClients,
        orphanedMappings,
      },
    };
  }

  async function getPanelView(panel) {
    const cache = getPanelCache(panel.id);
    const mappings = await store.listMappings(panel.id);
    return panelView(panel, cache, mappings);
  }

  async function createPanel(body) {
    const fields = validatePanelFields(body, { partial: false });
    const panels = await store.listPanels();
    if (panels.length >= MAX_PANELS) {
      throw conflict('panel_limit', `最多支持 ${MAX_PANELS} 个面板`);
    }
    const credentials =
      fields.authType === 'token'
        ? { authType: 'token', apiToken: fields.apiToken }
        : { authType: 'password', username: fields.username, password: fields.password };
    await store.getKey(config.credentialKey);
    const id = randomId('p_');
    const timestamp = toIso(now());
    const panel = {
      id,
      name: fields.name,
      baseUrl: fields.baseUrl,
      subscriptionBaseUrl: fields.subscriptionBaseUrl || '',
      subscriptionMode: fields.subscriptionMode || PANEL_SUBSCRIPTION_MODE_DEFAULT,
      authType: fields.authType,
      region: fields.region || '',
      note: fields.note || '',
      enabled: fields.enabled !== false,
      createdAt: timestamp,
      updatedAt: timestamp,
      version: null,
      flavor: null,
      lastStatus: PANEL_STATUS.UNKNOWN,
      lastError: null,
      lastTestAt: null,
      lastSyncAt: null,
    };
    try {
      await store.saveSecret(config.credentialKey, id, credentials);
      await store.savePanel(panel);
    } catch (error) {
      await store.deleteSecret(id).catch(() => {});
      await store.deletePanelRaw(id).catch(() => {});
      throw error;
    }
    log('info', 'panel created', { panelId: id });
    return getPanelView(panel);
  }

  async function updatePanel(panelId, body) {
    const existing = await requirePanel(panelId);
    ensurePanelNotUpdating(panelId);
    if (!isPlainObject(body)) throw badRequest('请求体必须是对象');
    const nextAuthType = body.authType ?? existing.authType;
    const fields = validatePanelFields(
      { ...body, authType: nextAuthType },
      { partial: true, existing },
    );
    const currentCreds = await credentialsFor(existing);
    let credentials = currentCreds;
    let credsChanged = false;

    if (nextAuthType !== existing.authType) {
      if (nextAuthType === 'token') {
        if (!fields.apiToken) {
          throw validationError('切换认证方式需要填写 API Token', [
            { field: 'apiToken', message: '请填写 API Token' },
          ]);
        }
        credentials = { authType: 'token', apiToken: fields.apiToken };
      } else {
        if (!fields.username || !fields.password) {
          throw validationError('切换认证方式需要填写用户名和密码', [
            { field: 'username', message: '请填写用户名' },
            { field: 'password', message: '请填写密码' },
          ]);
        }
        credentials = { authType: 'password', username: fields.username, password: fields.password };
      }
      credsChanged = true;
    } else if (nextAuthType === 'token') {
      if (fields.apiToken !== undefined) {
        credentials = { authType: 'token', apiToken: fields.apiToken };
        credsChanged = true;
      }
    } else {
      const username = fields.username ?? currentCreds.username;
      const password = fields.password ?? currentCreds.password;
      if (fields.username !== undefined || fields.password !== undefined) {
        credentials = { authType: 'password', username, password };
        credsChanged = true;
      }
    }

    const baseUrlChanged =
      fields.baseUrl !== undefined && fields.baseUrl !== existing.baseUrl;
    const subscriptionBaseUrlChanged =
      fields.subscriptionBaseUrl !== undefined
      && fields.subscriptionBaseUrl !== (existing.subscriptionBaseUrl || '');
    if (credsChanged || baseUrlChanged || subscriptionBaseUrlChanged) {
      if (credsChanged || baseUrlChanged) {
        await store.saveSecret(config.credentialKey, existing.id, credentials);
      }
      invalidateSession(existing.id);
    }
    const next = {
      ...existing,
      ...(fields.name !== undefined ? { name: fields.name } : {}),
      ...(fields.baseUrl !== undefined ? { baseUrl: fields.baseUrl } : {}),
      ...(fields.subscriptionMode !== undefined ? { subscriptionMode: fields.subscriptionMode } : {}),
      ...(fields.subscriptionBaseUrl !== undefined
        ? { subscriptionBaseUrl: fields.subscriptionBaseUrl }
        : {}),
      ...(fields.region !== undefined ? { region: fields.region } : {}),
      ...(fields.note !== undefined ? { note: fields.note } : {}),
      ...(fields.enabled !== undefined ? { enabled: fields.enabled } : {}),
      authType: nextAuthType,
      updatedAt: toIso(now()),
    };
    if (baseUrlChanged) {
      next.version = null;
      next.flavor = null;
      next.lastStatus = PANEL_STATUS.UNKNOWN;
      next.lastError = null;
      next.lastTestAt = null;
      next.lastSyncAt = null;
      store.removeCacheFile(existing.id);
    }
    await store.savePanel(next);
    log('info', 'panel updated', { panelId: existing.id, credentialsChanged: credsChanged });
    return getPanelView(next);
  }

  async function deletePanel(panelId) {
    const panel = await requirePanel(panelId);
    ensurePanelNotUpdating(panelId);
    const removedMappings = await store.deletePanelMappings(panelId);
    await store.deletePanelRaw(panelId);
    invalidateSession(panelId);
    panelUpdates.delete(panelId);
    await deletePanelUpdateRecord(panelId);
    log('info', 'panel deleted', { panelId, removedMappings });
    return { deleted: true, panelId: panel.id, removedMappings };
  }

  async function testPanel(panelId) {
    const panel = await requirePanel(panelId);
    ensurePanelNotUpdating(panelId);
    const creds = await credentialsFor(panel);
    const client = clientFor(panel, creds, { fresh: true });
    try {
      const result = await client.testConnection();
      panel.version = result.version || panel.version || null;
      panel.flavor = result.flavor || panel.flavor || null;
      panel.lastStatus = PANEL_STATUS.ONLINE;
      panel.lastError = null;
      panel.lastTestAt = toIso(now());
      await store.savePanel(panel);
      log('info', 'panel connection tested', { panelId, ok: true, flavor: result.flavor });
      return { panelId, ...result };
    } catch (error) {
      const apiErr = normalizeError(error);
      panel.lastStatus = PANEL_STATUS.OFFLINE;
      panel.lastError = { category: apiErr.code, message: apiErr.message, at: toIso(now()) };
      panel.lastTestAt = panel.lastError.at;
      await store.savePanel(panel).catch(() => {});
      log('warn', 'panel connection test failed', { panelId, category: apiErr.code });
      throw apiErr;
    }
  }

  // ---------- 面板更新（0.5.0：逐台、手动、确认后触发；成功以恢复后重查版本为唯一判据） ----------

  /*
   * 返工 R1（prep/security-threats.md）：
   * - ST-01 / SR-01：互斥检查与占位状态登记在同一同步段完成（中间无 await），登记先于凭据读取、版本重查与
   *   updatePanel 触发；明确失败回滚占位；触发窗口内该面板写操作与删除被拒绝；面板已不存在的状态在读路径丢弃。
   * - ST-10 / SR-03：判 version_unchanged 前至少满足「辅助状态明确结束」或「已过最短等待」之一；
   *   窗口内面板可达且版本未变只展示进度，不终态、不解锁。panel_failed 只在面板显式报告失败时成立（ST-11 保守解析）。
   * - ST-12 / SR-04：活动状态持久化到插件 KV（panel-update:<panelId>；0.4.4 不读该前缀，忽略不报错）；
   *   读时按 startedAt 判过期并惰性收尾为 timeout —— 无人轮询、会话恢复、进程重启后都不产生永久锁或幽灵状态。
   * - ST-13 / SR-05：同一面板并发状态查询合并为同一 Promise，不叠加面板请求、不占满宿主出站并发。
   */
  const PANEL_UPDATE_KEY_PREFIX = 'panel-update:';

  function panelUpdateKey(panelId) {
    return `${PANEL_UPDATE_KEY_PREFIX}${panelId}`;
  }

  function newPanelUpdateState(panelId, init = {}) {
    return {
      panelId,
      status: 'running',
      phase: 'starting',
      runId: null,
      targetVersion: null,
      result: null,
      resultMessage: '',
      panelMessage: '',
      observedDown: false,
      auxFinishedSeen: false,
      settling: false,
      startedAt: toIso(now()),
      finishedAt: null,
      ...init,
    };
  }

  /** 持久化更新状态（ST-12）：失败只记日志，不影响本进程内的状态机（内存态为准）。 */
  async function persistPanelUpdate(state) {
    if (!state) return;
    try {
      await store.kv.set(panelUpdateKey(state.panelId), {
        v: 1,
        panelId: state.panelId,
        status: state.status,
        phase: String(state.phase || '').slice(0, 32),
        runId: typeof state.runId === 'string' ? state.runId.slice(0, 128) : null,
        targetVersion: typeof state.targetVersion === 'string' ? state.targetVersion.slice(0, 32) : null,
        result: state.result || null,
        resultMessage: String(state.resultMessage || '').slice(0, 200),
        panelMessage: String(state.panelMessage || '').slice(0, 160),
        observedDown: state.observedDown === true,
        auxFinishedSeen: state.auxFinishedSeen === true,
        startedAt: state.startedAt,
        finishedAt: state.finishedAt || null,
      });
    } catch (error) {
      log('warn', 'panel update state persist failed', {
        panelId: state.panelId,
        category: normalizeError(error).code,
      });
    }
  }

  async function deletePanelUpdateRecord(panelId) {
    if (!isValidPanelId(panelId)) return;
    try {
      await store.kv.delete(panelUpdateKey(panelId));
    } catch {
      /* 清理失败不影响流程；残留记录下次读取按过期收尾 */
    }
  }

  /** 进程启动时从 KV 恢复更新状态（ST-12/ST-15）：只认合法 panelId、合法 status 与限长字段。 */
  async function loadPanelUpdates() {
    panelUpdates.clear();
    let keys = [];
    try {
      const result = await store.kv.list(PANEL_UPDATE_KEY_PREFIX);
      keys = Array.isArray(result?.keys) ? result.keys : [];
    } catch {
      return;
    }
    for (const key of Array.isArray(keys) ? keys : []) {
      const id = String(key).slice(PANEL_UPDATE_KEY_PREFIX.length);
      if (!isValidPanelId(id)) continue;
      let value = null;
      try {
        value = await store.kv.get(key);
      } catch {
        value = null;
      }
      if (!isPlainObject(value) || value.panelId !== id) continue;
      if (value.status !== 'running' && value.status !== 'awaiting' && value.status !== 'done') continue;
      panelUpdates.set(id, newPanelUpdateState(id, {
        status: value.status,
        phase: String(value.phase || 'executing').slice(0, 32),
        runId: typeof value.runId === 'string' ? value.runId.slice(0, 128) : null,
        targetVersion: typeof value.targetVersion === 'string' ? value.targetVersion.slice(0, 32) : null,
        result: value.result || null,
        resultMessage: typeof value.resultMessage === 'string' ? value.resultMessage.slice(0, 200) : '',
        panelMessage: String(value.panelMessage || '').slice(0, 160),
        observedDown: value.observedDown === true,
        auxFinishedSeen: value.auxFinishedSeen === true,
        startedAt: typeof value.startedAt === 'string' ? value.startedAt : toIso(now()),
        finishedAt: typeof value.finishedAt === 'string' ? value.finishedAt : null,
      }));
    }
  }

  function elapsedOfPanelUpdate(state) {
    const startedMs = Date.parse(state?.startedAt || '');
    const nowMs = now();
    // 时间戳不可读、或时钟被回拨使 startedAt 落后当前时钟 60s 以上（SR-N03）：按已过期处理（fail-open 释放锁，不产生永久锁）。
    if (!Number.isFinite(startedMs) || startedMs > nowMs + 60_000) return PANEL_UPDATE_TIMEOUT_MS;
    return Math.max(0, nowMs - startedMs);
  }

  function isPanelUpdateExpired(state) {
    return Boolean(state) && state.status !== 'done' && elapsedOfPanelUpdate(state) >= PANEL_UPDATE_TIMEOUT_MS;
  }

  function isActivePanelUpdate(state) {
    return Boolean(state) && (state.status === 'running' || state.status === 'awaiting');
  }

  /**
   * 惰性收尾过期状态（ST-12/SR-04）：读时发现超过 10 分钟上限 → 直接判 timeout 终态（面板标离线）。
   * 不依赖轮询在途；settling 标记防止并发重复收尾。
   */
  async function settleExpiredPanelUpdate(panelId) {
    const state = panelUpdates.get(panelId);
    if (!isPanelUpdateExpired(state) || state.settling) return;
    state.settling = true;
    try {
      const panel = await store.getPanel(panelId);
      if (!panel) {
        panelUpdates.delete(panelId);
        await deletePanelUpdateRecord(panelId);
        return;
      }
      finalizePanelUpdate(panel, state, 'timeout');
    } catch (error) {
      log('warn', 'panel update expire settle failed', {
        panelId,
        category: normalizeError(error).code,
      });
    } finally {
      state.settling = false;
    }
  }

  /** 活动更新状态：过期即视为不占用锁（并异步收尾），终态不占用锁。 */
  function activeUpdateOf(panelId) {
    const state = panelUpdates.get(panelId);
    if (!isActivePanelUpdate(state)) return null;
    if (isPanelUpdateExpired(state)) {
      void settleExpiredPanelUpdate(panelId);
      return null;
    }
    return state;
  }

  /** 该面板更新中 → 拒绝写操作触发（AC-03 六操作置灰的服务层兜底，PU-032；SR-01 触发窗口内同样生效）。 */
  function ensurePanelNotUpdating(panelId) {
    if (activeUpdateOf(panelId)) {
      throw conflict('panel_updating', '面板更新中，请等待更新结束或超时后再操作');
    }
  }

  function publicUpdateState(state) {
    if (!state) return null;
    return {
      panelId: state.panelId,
      active: state.status !== 'done' && !isPanelUpdateExpired(state),
      status: state.status,
      phase: state.phase,
      targetVersion: state.targetVersion || null,
      result: state.result || null,
      resultMessage: state.resultMessage || '',
      suggestion: state.result && state.result !== 'success' ? PANEL_UPDATE_SUGGESTIONS[state.result] || '' : '',
      panelMessage: state.panelMessage || '',
      startedAt: state.startedAt || null,
      finishedAt: state.finishedAt || null,
    };
  }

  function finalizePanelUpdate(panel, state, result, { panelMessage = '' } = {}) {
    if (!state || state.status === 'done') return;
    // SR-N05：状态归属已变更（新一轮 start 已登记新占位）→ 旧状态不再写回面板记录与 KV。
    if (panelUpdates.get(panel.id) !== state) return;
    const finishedAt = toIso(now());
    state.status = 'done';
    state.phase = 'done';
    state.result = result;
    state.panelMessage = panelMessage;
    state.finishedAt = finishedAt;
    if (result === 'success') {
      state.resultMessage = `已更新到 ${versionLabel(state.targetVersion, 'v?')}`;
      panel.version = state.targetVersion;
      panel.lastStatus = PANEL_STATUS.ONLINE;
      panel.lastError = null;
    } else if (result === 'panel_failed') {
      state.resultMessage = `面板报告更新失败${panelMessage ? `：${panelMessage}` : ''}`;
      panel.lastStatus = PANEL_STATUS.ONLINE;
    } else if (result === 'version_unchanged') {
      state.resultMessage = '面板已恢复，但版本未变化（更新未生效）';
      panel.lastStatus = PANEL_STATUS.ONLINE;
    } else {
      state.resultMessage = '更新超时：面板尚未恢复';
      panel.lastStatus = PANEL_STATUS.OFFLINE;
      panel.lastError = { category: 'panel_update_timeout', message: state.resultMessage, at: finishedAt };
    }
    store.savePanel(panel).catch(() => {});
    void persistPanelUpdate(state);
    const logMeta = {
      panelId: panel.id,
      result,
      targetVersion: sanitizeText(state.targetVersion, 32), // SR-N01：进日志的面板来源文本先收敛
      ...(panelMessage ? { detail: sanitizeText(panelMessage, 120) } : {}),
    };
    if (result === 'success') log('info', 'panel update finished', logMeta);
    else log('warn', 'panel update finished', logMeta);
  }

  /** 检查更新（只读，AC-01）：不写入任何更新状态；结果带检查时间。 */
  async function checkPanelUpdate(panelId) {
    const panel = await requirePanel(panelId);
    ensurePanelNotUpdating(panelId);
    if (panel.enabled === false) {
      throw conflict('panel_disabled', '面板已停用，请先启用后再检查更新');
    }
    if (panel.flavor === 'legacy') {
      throw new ApiError(422, 'unsupported', '旧版 API 面板不支持检查更新');
    }
    const creds = await credentialsFor(panel);
    const client = clientFor(panel, creds);
    try {
      const info = await client.getPanelUpdateInfo();
      log('info', 'panel update checked', {
        panelId,
        currentVersion: sanitizeText(info.currentVersion, 32), // SR-N01
        latestVersion: sanitizeText(info.latestVersion, 32),
        hasUpdate: info.hasUpdate,
      });
      return {
        panelId,
        currentVersion: info.currentVersion,
        latestVersion: info.latestVersion,
        hasUpdate: info.hasUpdate,
        checkedAt: toIso(now()),
      };
    } catch (error) {
      const apiErr = normalizeError(error);
      const category = updateCheckCategoryOf(apiErr);
      log('warn', 'panel update check failed', { panelId, category });
      throw new ApiError(apiErr.status || 502, apiErr.code || 'upstream_error', apiErr.message, { category });
    }
  }

  /**
   * 触发面板更新（AC-03；返工 R1 ST-01）：
   * - 互斥检查通过后，在同一同步段登记占位状态（phase:'starting'），之后才做任何 await；
   *   并发/重放的 update/start 至多产生一次面板 updatePanel 调用（SR-01）；
   * - 目标版本取触发前重新检查的结果（AC-02）；触发前任何失败（已是最新/认证/不支持/凭据缺失）→ 回滚占位；
   * - 触发请求面板明确拒绝 → 回滚占位并抛出（弹窗就近显示）；传输失败/超时/结果未知 → 不判失败、不重发，
   *   进入「结果待确认」走恢复探测（AC-04.4）。
   */
  async function startPanelUpdate(panelId) {
    const panel = await requirePanel(panelId);
    // 返工 R2（SR-N04 b）：明确「未执行更新」的拒绝统一带 updateTriggered:false，页面据此恢复按钮，
    // 不依赖页面侧与错误码清单保持同步。
    const notTriggered = (error) => {
      error.extra = { ...(error.extra || {}), updateTriggered: false };
      return error;
    };
    if (panel.enabled === false) {
      throw notTriggered(conflict('panel_disabled', '面板已停用，无法更新'));
    }
    if (panel.flavor === 'legacy') {
      throw notTriggered(new ApiError(422, 'unsupported', '旧版 API 面板不支持面板更新'));
    }
    // 本面板上一轮若已过期：先惰性收尾，避免把过期活动态当作「上一终态」恢复。
    await settleExpiredPanelUpdate(panelId);
    // ST-01：互斥检查 + 占位登记在同一同步段（无 await），先占锁再做任何后续 I/O。
    for (const [otherId, other] of panelUpdates.entries()) {
      if (!isActivePanelUpdate(other) || isPanelUpdateExpired(other)) continue;
      if (otherId === panelId) throw notTriggered(conflict('panel_updating', '该面板正在更新中'));
      throw notTriggered(conflict('another_panel_updating', '另一台面板更新中，请稍后再试'));
    }
    const previous = panelUpdates.get(panelId) || null;
    const previousTerminal = previous && previous.status === 'done' ? previous : null;
    const state = newPanelUpdateState(panelId, { status: 'running', phase: 'starting' });
    panelUpdates.set(panelId, state);
    let triggerSent = false;
    const rollback = async (error) => {
      if (panelUpdates.get(panelId) !== state) throw error; // SR-N05：归属已变更，不动当前状态
      notTriggered(error);
      if (previousTerminal) {
        panelUpdates.set(panelId, previousTerminal);
        void persistPanelUpdate(previousTerminal);
      } else {
        panelUpdates.delete(panelId);
        await deletePanelUpdateRecord(panelId);
      }
      throw error;
    };
    const categorized = (apiErr) =>
      new ApiError(apiErr.status || 502, apiErr.code || 'upstream_error', apiErr.message, {
        category: updateCheckCategoryOf(apiErr),
        updateTriggered: false,
      });
    try {
      await persistPanelUpdate(state);
      const creds = await credentialsFor(panel);
      const client = clientFor(panel, creds);
      let verified = null;
      try {
        verified = await client.getPanelUpdateInfo();
      } catch (error) {
        // 触发前的只读重查失败：面板未被触发，属明确失败 → 回滚占位。
        await rollback(categorized(normalizeError(error)));
      }
      if (!verified.hasUpdate) {
        await rollback(
          conflict(
            'no_update_available',
            `已是最新版本${verified.currentVersion ? ` ${versionLabel(verified.currentVersion, 'v?')}` : ''}，无需更新`,
          ),
        );
      }
      state.targetVersion = verified.latestVersion;
      state.phase = 'triggered';
      triggerSent = true;
      let triggered = null;
      try {
        triggered = await client.updatePanel();
      } catch (error) {
        const apiErr = normalizeError(error);
        if (PANEL_UPDATE_TRIGGER_DEFINITE_CODES.includes(String(apiErr.code))) {
          // 面板/宿主明确拒绝（未执行更新）：回滚占位并抛出，由确认弹窗就近显示。
          log('warn', 'panel update trigger rejected', { panelId, category: apiErr.code });
          await rollback(categorized(apiErr));
        }
        // 传输失败/超时/结果未知：不判失败、不重发，保持锁定进入「结果待确认」走恢复探测（AC-04.4）。
        state.status = 'awaiting';
        state.phase = 'restarting';
        await persistPanelUpdate(state);
        log('warn', 'panel update trigger unconfirmed', { panelId, category: apiErr.code });
        return publicUpdateState(state);
      }
      state.runId = triggered?.runId || null;
      await persistPanelUpdate(state);
      log('info', 'panel update started', {
        panelId,
        targetVersion: sanitizeText(state.targetVersion, 32), // SR-N01
        runIdProvided: Boolean(state.runId),
      });
      return publicUpdateState(state);
    } catch (error) {
      // 兜底：触发前出现任何未归类异常 → 回滚占位，不留幽灵锁（rollback 已处理的不会重复）。
      if (!triggerSent && panelUpdates.get(panelId) === state) {
        panelUpdates.delete(panelId);
        await deletePanelUpdateRecord(panelId).catch(() => {});
      }
      throw error;
    }
  }

  /**
   * 状态机推进（前端轮询驱动，惰性执行；无定时器）：
   * 每次调用最多一轮 = 一次辅助状态查询（可选）+ 一次恢复探测 + 一次版本重查（≤3 个面板请求）。
   * 阶段：starting → triggered/executing → restarting → verifying → done；10 分钟 deadline（A3）注入时钟可测。
   * 成功与否只看「探测恢复后的版本比对」；panel_failed 只在面板显式报告失败时提前终态；
   * version_unchanged 受最短等待宽限约束（ST-10）。
   */
  async function advancePanelUpdate(panelId, state) {
    if (!state || state.status === 'done') return;
    const panel = await store.getPanel(panelId);
    if (!panel) {
      // 面板已不存在：丢弃状态（读路径同样处理，ST-01 幽灵状态）。
      panelUpdates.delete(panelId);
      await deletePanelUpdateRecord(panelId);
      return;
    }
    if (panelUpdates.get(panelId) !== state) return; // SR-N05：状态归属已变更（新一轮已登记），旧状态不再推进
    const elapsed = elapsedOfPanelUpdate(state);
    if (elapsed >= PANEL_UPDATE_TIMEOUT_MS) {
      finalizePanelUpdate(panel, state, 'timeout');
      return;
    }
    let client = null;
    try {
      const creds = await credentialsFor(panel);
      client = clientFor(panel, creds);
    } catch (error) {
      // 凭据缺失等无法推进：保持当前阶段，等待超时兜底（不误判失败）。
      log('warn', 'panel update advance skipped', { panelId, category: normalizeError(error).code });
      return;
    }

    // 1) 辅助状态查询（有 runId 才查）：只记录面板自报结论，是否终态统一在探测之后判定——
    //    面板「显式报告失败」且仍可达（未重启）→ panel_failed（AC-04.1）；若正在重启（不可达）则等恢复后按版本判定，
    //    避免把「失败后重启」误收尾。其余（不可用/丢失/形态不符/零值）不作判据（ST-11 / SR-N06）。
    let auxRunning = false;
    let auxFinished = false;
    let auxFailed = false;
    let auxMessage = '';
    if (state.runId) {
      try {
        const status = await client.getUpdateStatus(state.runId);
        auxRunning = status.running === true;
        auxFinished = status.finished === true;
        auxFailed = status.failed === true;
        auxMessage = status.message || '';
      } catch {
        auxRunning = false;
        auxFinished = false;
        auxFailed = false;
      }
    }

    // 2) 恢复探测：/server/status 不可达 → 重启窗口，等待恢复（PU-033；不按普通离线报错）。
    let statusVersion = null;
    try {
      const status = await client.getStatus();
      const rawVersion = status ? String(status.panelVersion || status.version || '').trim() : '';
      // SR-N01：/server/status 自报版本先过白名单；不合规但存在时只作截断比较值（不会等于目标，按版本未变处理）。
      statusVersion = rawVersion ? sanitizeVersionText(rawVersion) || rawVersion.slice(0, 32) : null;
    } catch {
      statusVersion = null;
    }
    if (!statusVersion) {
      state.observedDown = true;
      if (state.phase !== 'restarting') {
        state.phase = 'restarting';
        void persistPanelUpdate(state);
      }
      return;
    }

    // 3) 面板已响应且版本已等于目标 → 成功（任何时候成立；版本重查是唯一成功判据）。
    if (versionEquals(statusVersion, state.targetVersion)) {
      state.phase = 'verifying';
      finalizePanelUpdate(panel, state, 'success');
      return;
    }

    // 4) 面板可达且显式报告任务失败（未重启、版本未变）→ panel_failed（AC-04.1，真实形态 state:"failed"+exitCode）。
    if (auxFailed) {
      finalizePanelUpdate(panel, state, 'panel_failed', {
        panelMessage: auxMessage || '面板未提供原因',
      });
      return;
    }

    // 5) 版本未变：面板仍自报执行中 → 继续轮询（R2：真实形态 running/pending 继续轮询）。
    if (auxRunning) {
      if (state.phase !== 'executing') {
        state.phase = 'executing';
        void persistPanelUpdate(state);
      }
      return;
    }

    // 6) 辅助状态首次报告「结束」：再等一轮回探才允许判未生效（SR-N06 b：防「先报 finished、后异步重启」）。
    if (auxFinished && !state.auxFinishedSeen) {
      state.auxFinishedSeen = true;
      if (state.phase !== 'executing') {
        state.phase = 'executing';
      }
      void persistPanelUpdate(state);
      return;
    }

    // 7) 其余：须满足宽限条件（已过最短等待，或辅助状态已确认结束）才允许判 version_unchanged（ST-10/SR-03）。
    if (!(auxFinished || elapsed >= PANEL_UPDATE_MIN_WAIT_MS)) {
      if (state.phase !== 'executing') {
        state.phase = 'executing';
        void persistPanelUpdate(state);
      }
      return;
    }

    // 8) 宽限已过：重查版本作为唯一成功判据（PU-041；PU-080 版本 ≠ 目标 → version_unchanged）。
    state.phase = 'verifying';
    let currentVersion = statusVersion;
    try {
      const info = await client.getPanelUpdateInfo();
      if (info.currentVersion) currentVersion = info.currentVersion;
    } catch {
      // 版本重查失败：退回 /server/status 自报版本。
    }
    if (versionEquals(currentVersion, state.targetVersion)) {
      finalizePanelUpdate(panel, state, 'success');
    } else {
      finalizePanelUpdate(panel, state, 'version_unchanged');
    }
  }

  /** ST-13/SR-05：同一面板并发状态查询合并为同一 Promise（在途互斥），不叠加面板请求。 */
  function advancePanelUpdateOnce(panelId, state) {
    const existing = inFlightUpdateAdvances.get(panelId);
    if (existing) return existing;
    const promise = advancePanelUpdate(panelId, state)
      .catch((error) => {
        log('warn', 'panel update advance failed', { panelId, category: normalizeError(error).code });
      })
      .finally(() => {
        if (inFlightUpdateAdvances.get(panelId) === promise) inFlightUpdateAdvances.delete(panelId);
      });
    inFlightUpdateAdvances.set(panelId, promise);
    return promise;
  }

  /** 轮询入口：返回当前状态（无状态时 active:false / known:false）；活动更新时推进一轮（并发合并）。 */
  async function getPanelUpdateStatus(panelId) {
    const state = panelUpdates.get(panelId);
    if (!state) return { panelId, active: false, known: false };
    if (state.status !== 'done') {
      if (isPanelUpdateExpired(state)) await settleExpiredPanelUpdate(panelId);
      else await advancePanelUpdateOnce(panelId, state);
    }
    return publicUpdateState(state) || { panelId, active: false, known: false };
  }

  // ---------- 同步与映射 ----------

  async function fetchSubscription(id) {
    try {
      return await host.subscriptions.get(id);
    } catch (error) {
      const mapped = mapHostError(error);
      if (mapped.code === 'not_found') return null;
      throw mapped;
    }
  }

  /**
   * 启停订阅（安全红线 R-14：update 键 = {enabled}；宿主不接受 name，订阅名创建后不可变）。
   * 返回 null 表示订阅已不存在。
   */
  async function setSubscriptionEnabled(id, enabled) {
    for (let attempt = 0; attempt < 2; attempt += 1) {
      const current = await fetchSubscription(id);
      if (!current) return null;
      if (Boolean(current.enabled) === Boolean(enabled)) return current;
      try {
        return await host.subscriptions.update(id, { enabled: Boolean(enabled) }, current.revision);
      } catch (error) {
        const mapped = mapHostError(error);
        if (mapped.code === 'revision_conflict' && attempt === 0) continue;
        throw mapped;
      }
    }
    return fetchSubscription(id);
  }

  /** 把宿主写入错误映射为固定内容失败类别（安全红线 R-09：固定文案，不回显宿主细节）。 */
  function hostContentErrorOf(apiErr, at) {
    const code = String(apiErr?.code || '');
    if (code === 'rate_limited') return { result: contentResultOf('rate_limited', at), rateLimited: true };
    if (code === 'revision_conflict') return { result: contentResultOf('revision_conflict', at) };
    if (code === 'not_found') return { result: contentResultOf('sub_missing', at) };
    if (code === 'engine_unavailable' || code === 'internal' || code === 'timeout') {
      return { result: contentResultOf('engine_unavailable', at) };
    }
    return { result: contentResultOf('host_rejected', at) };
  }

  /**
   * 拉取面板订阅内容并做完整成功响应 + 形态/上限校验（安全红线 R-03/R-04）。
   * 返回 { ok:true, content, bytes } 或 { ok:false, result }；不落盘、不入日志。
   */
  async function fetchPanelSubscriptionContent(xuiClient, subId) {
    const at = toIso(now());
    if (!SUB_ID_PATTERN.test(String(subId || ''))) {
      return { ok: false, result: contentResultOf('sub_id_invalid', at) };
    }
    let response;
    try {
      response = await xuiClient.fetchSubscriptionContent(subId, {
        timeoutMs: Math.min(config.defaultTimeoutMs, CONTENT_FETCH_TIMEOUT_MS),
      });
    } catch (error) {
      const apiErr = error instanceof ApiError ? error : normalizeError(error);
      if (String(apiErr.code || '') === 'sub_id_invalid') {
        return { ok: false, result: contentResultOf('sub_id_invalid', at) };
      }
      if (String(apiErr.code || '') === 'network_denied') {
        return { ok: false, result: contentResultOf('network_denied', at) };
      }
      if (String(apiErr.code || '') === 'response_too_large') {
        return { ok: false, result: contentResultOf('too_large', at) };
      }
      if (String(apiErr.code || '') === 'timeout') {
        return { ok: false, result: contentResultOf('fetch_timeout', at) };
      }
      return { ok: false, result: contentResultOf('fetch_failed', at) };
    }
    if (Number(response.status) !== 200) {
      return { ok: false, result: contentResultOf('fetch_status', at) };
    }
    const text = typeof response.text === 'string' ? response.text : '';
    const bytes = Buffer.byteLength(text, 'utf8');
    if (!text.trim()) return { ok: false, result: contentResultOf('empty_content', at) };
    // A-2：达到或超过插件侧 1 MiB 上限即不写入。
    if (bytes >= MAX_CONTENT_BYTES) {
      return { ok: false, result: contentResultOf('too_large', at) };
    }
    if (!isPlausibleSubscriptionContent(text)) {
      return { ok: false, result: contentResultOf('invalid_content', at) };
    }
    return { ok: true, content: text, bytes };
  }

  /**
   * 把已校验内容写入既有 Subdeck 订阅（安全红线 R-14/R-15/R-17）：
   * update 键 = {content}；写前校验投影 source === 'local'；CAS 失败重读重试一次；
   * not_found 标注「订阅已不存在」，不自动重建。
   * knownCurrent：调用方已读取的当前投影（用于避免重复读取）；冲突重试时置空重读。
   */
  async function writeContentToSubscription(subscriptionId, content, knownCurrent = null) {
    const at = toIso(now());
    let current = knownCurrent;
    for (let attempt = 0; attempt < 2; attempt += 1) {
      if (!current) {
        try {
          current = await fetchSubscription(subscriptionId);
        } catch (error) {
          return hostContentErrorOf(normalizeError(error), at);
        }
        if (!current) return { result: contentResultOf('sub_missing', at) };
        if (current.source !== 'local') return { result: contentResultOf('sub_modified', at) };
      }
      try {
        const updated = await host.subscriptions.update(subscriptionId, { content }, current.revision);
        return { ok: true, subscription: updated };
      } catch (error) {
        const mapped = mapHostError(error);
        if (mapped.code === 'revision_conflict' && attempt === 0) {
          current = null;
          continue;
        }
        return hostContentErrorOf(mapped, at);
      }
    }
    return { result: contentResultOf('revision_conflict', at) };
  }

  /**
   * 刷新单条映射的订阅内容：先核对订阅仍存在且为本地来源（内容刷新仅限未删除映射，R-17）
   * → 拉取 → 形态/上限 → SHA-256 比对（未变化不写宿主）→ 写入。
   * 返回 { ok, unchanged?, bytes?, hash?, result?, rateLimited? }；调用方负责把结果落到映射记录。
   */
  async function refreshMappingContent(xuiClient, mapping, subId) {
    const at = toIso(now());
    let current;
    try {
      current = await fetchSubscription(mapping.subscriptionId);
    } catch (error) {
      return { result: hostContentErrorOf(normalizeError(error), at).result };
    }
    if (!current) return { result: contentResultOf('sub_missing', at) };
    if (current.source !== 'local') return { result: contentResultOf('sub_modified', at) };
    const fetched = await fetchPanelSubscriptionContent(xuiClient, subId);
    if (!fetched.ok) return { result: fetched.result };
    const hash = sha256Hex(fetched.content);
    if (mapping.contentHash === hash) {
      return { ok: true, unchanged: true, bytes: fetched.bytes, hash };
    }
    const written = await writeContentToSubscription(mapping.subscriptionId, fetched.content, current);
    if (!written.ok) return { ...written };
    return {
      ok: true,
      unchanged: false,
      bytes: fetched.bytes,
      hash,
      subscription: written.subscription,
    };
  }

  /**
   * 用户编辑客户端 / 变更节点绑定后的「仅内容刷新」（01 §3 不做项与 R-17 的字面收敛）：
   * - 只对「映射存在、未孤立、sub_id 未变化、客户端启用、订阅（按映射记录）启用、订阅未删除」的映射刷新内容；
   * - 不接受 sub_id 变化（保持「待同步」）、不改订阅启停、不重建已删除的订阅（标注「订阅已不存在」）；
   * - 需要重建或接受变化时，由用户显式「刷新映射 / 创建订阅」（subscribeClient）。
   * 返回更新后的映射记录；任何失败都不抛出（由同步告警/内容状态体现）。
   */
  async function refreshMappingContentAfterEdit(panel, emailKey) {
    const mapping = await store.getMapping(panel.id, emailKey);
    if (!mapping || !mapping.subscriptionId || mapping.status === SYNC_STATUS.ORPHANED) return mapping;
    // R-27 fail-closed（白名单式）：仅 local 模式走插件拉取路径。
    // - remote：编辑客户端不自动接受 sub_id 变化（A-4），也不代发刷新请求（刷新请求只在同步周期与显式刷新）；
    // - 脏值模式：一律不代拉、不写 content，如实标注 mode_invalid（引导重新保存面板 / 刷新映射），不写宿主。
    const editMode = mappingModeOf(mapping);
    if (editMode !== SUBSCRIPTION_MODE_LOCAL) {
      if (editMode === null) {
        const timestamp = toIso(now());
        mapping.contentSynced = false;
        mapping.contentError = { code: 'mode_invalid', at: timestamp };
        mapping.updatedAt = timestamp;
        try {
          await store.saveMapping(mapping);
        } catch {
          /* 标注落库失败不影响已完成的客户端编辑；下一轮同步仍按脏值跳过。 */
        }
        log('warn', 'mapping subscription mode invalid, edit refresh skipped', {
          panelId: panel.id,
          subscriptionId: mapping.subscriptionId,
          category: 'mode_invalid',
        });
      }
      return mapping;
    }
    let xuiClient;
    let subId = '';
    try {
      const creds = await credentialsFor(panel);
      xuiClient = clientFor(panel, creds);
      const inbounds = await xuiClient.listInbounds();
      const fresh = deriveSnapshot(inbounds).clients.find((item) => item.emailKey === emailKey) || null;
      if (!fresh) return mapping;
      if (fresh.subIdHash !== mapping.subIdHash) return mapping;
      if (fresh.enable === false || mapping.subscriptionEnabled === false) return mapping;
      subId = subIdIndexFromInbounds(inbounds).get(emailKey) || '';
    } catch {
      return mapping;
    }
    try {
      const outcome = await refreshMappingContent(xuiClient, mapping, subId);
      if (applyContentOutcome(mapping, outcome, toIso(now()))) await store.saveMapping(mapping);
      if (outcome.result) {
        log('warn', 'subscription content refresh after edit failed', {
          panelId: panel.id,
          subscriptionId: mapping.subscriptionId,
          category: outcome.result.code,
        });
      } else if (!outcome.unchanged) {
        log('info', 'subscription content refreshed after edit', {
          panelId: panel.id,
          subscriptionId: mapping.subscriptionId,
          bytes: outcome.bytes,
        });
      }
    } catch {
      /* 内容刷新失败不影响已完成的客户端编辑；状态由下一轮同步或手动刷新修正。 */
    }
    return mapping;
  }

  /** 把内容结果落到映射记录（安全红线 R-07 字段白名单），返回是否有字段变化。 */
  function applyContentOutcome(mapping, outcome, timestamp) {
    let changed = false;
    const synced = !outcome.result;
    if (mapping.contentSynced !== synced) {
      mapping.contentSynced = synced;
      changed = true;
    }
    const nextError = outcome.result
      ? { code: outcome.result.code, at: outcome.result.at }
      : null;
    const errorChanged = Boolean(mapping.contentError) !== Boolean(nextError)
      || (nextError
        && (mapping.contentError.code !== nextError.code || mapping.contentError.at !== nextError.at));
    if (errorChanged) {
      mapping.contentError = nextError;
      changed = true;
    }
    if (synced && !outcome.unchanged) {
      // 真实写入成功：刷新最近同步时间与内容指纹。
      if (mapping.contentSyncedAt !== timestamp) {
        mapping.contentSyncedAt = timestamp;
        changed = true;
      }
      if (mapping.contentBytes !== outcome.bytes) {
        mapping.contentBytes = outcome.bytes;
        changed = true;
      }
      if (mapping.contentHash !== outcome.hash) {
        mapping.contentHash = outcome.hash;
        changed = true;
      }
    } else if (synced && outcome.unchanged && mapping.contentHash !== outcome.hash) {
      // 内容未变化：补齐缺失的指纹（不更新最近同步时间）。
      mapping.contentBytes = outcome.bytes;
      mapping.contentHash = outcome.hash;
      changed = true;
    }
    return changed;
  }


  async function deleteSubscriptionForMapping(mapping) {
    const current = await fetchSubscription(mapping.subscriptionId);
    if (!current) return { deleted: false, missing: true };
    try {
      await host.subscriptions.delete(mapping.subscriptionId, current.revision);
      return { deleted: true, missing: false };
    } catch (error) {
      const mapped = mapHostError(error);
      if (mapped.code === 'revision_conflict') {
        const again = await fetchSubscription(mapping.subscriptionId);
        if (!again) return { deleted: false, missing: true };
        await host.subscriptions.delete(mapping.subscriptionId, again.revision).catch((err) => {
          const m2 = mapHostError(err);
          if (m2.code !== 'not_found') throw m2;
        });
        return { deleted: true, missing: false };
      }
      if (mapped.code === 'not_found') return { deleted: false, missing: true };
      throw mapped;
    }
  }

  async function reconcileMappings(panel, snapshot) {
    const mappings = await store.listMappings(panel.id);
    const clientByKey = new Map(snapshot.clients.map((client) => [client.emailKey, client]));
    const warnings = [];
    for (const mapping of mappings) {
      const client = clientByKey.get(mapping.emailKey);
      let changed = false;
      const timestamp = toIso(now());
      if (!client) {
        if (mapping.status !== SYNC_STATUS.ORPHANED) {
          mapping.status = SYNC_STATUS.ORPHANED;
          mapping.updatedAt = timestamp;
          mapping.lastError = {
            code: 'client_missing',
            message: '面板中已不存在该客户端',
            at: timestamp,
          };
          changed = true;
        }
        if (
          config.offlineClientPolicy === 'disable' &&
          mapping.subscriptionId &&
          mapping.subscriptionEnabled !== false
        ) {
          try {
            const updated = await setSubscriptionEnabled(mapping.subscriptionId, false);
            if (updated) {
              mapping.subscriptionEnabled = updated.enabled;
              mapping.subscriptionRevision = updated.revision;
              mapping.autoDisabled = true;
              mapping.updatedAt = timestamp;
              changed = true;
            }
          } catch (error) {
            const apiErr = normalizeError(error);
            warnings.push({ subscriptionId: mapping.subscriptionId, code: apiErr.code });
            mapping.lastError = { code: apiErr.code, message: apiErr.message, at: timestamp };
            changed = true;
          }
        }
      } else {
        if (mapping.status === SYNC_STATUS.ORPHANED) {
          mapping.status =
            mapping.subIdHash === client.subIdHash ? SYNC_STATUS.SYNCED : SYNC_STATUS.PENDING;
          mapping.lastError = null;
          mapping.updatedAt = timestamp;
          changed = true;
        }
        if (
          config.offlineClientPolicy === 'disable' &&
          mapping.subscriptionId
        ) {
          const desired = client.enable !== false;
          if (
            mapping.subscriptionEnabled !== desired &&
            (mapping.autoDisabled || !desired)
          ) {
            try {
              const updated = await setSubscriptionEnabled(mapping.subscriptionId, desired);
              if (updated) {
                mapping.subscriptionEnabled = updated.enabled;
                mapping.subscriptionRevision = updated.revision;
                mapping.autoDisabled = !desired;
                mapping.updatedAt = timestamp;
                changed = true;
              }
            } catch (error) {
              const apiErr = normalizeError(error);
              warnings.push({ subscriptionId: mapping.subscriptionId, code: apiErr.code });
            }
          }
        }
      }
      if (changed) await store.saveMapping(mapping);
    }
    return warnings;
  }

  /**
   * 同步周期内的订阅内容刷新（假设 A-3 范围）：只刷新「映射已同步 + 客户端启用 + 订阅启用」
   * 的映射；孤立、待同步（sub_id 变化）、停用的映射不自动刷新。
   * 单条失败只影响该条；遇宿主写限流即停止本轮余下刷新。
   */
  /**
   * 同步周期内的映射刷新（按模式分流，R-27/R-28）：
   * - local 模式：v0.3.1 内容刷新路径（拉取 → 形态/上限/指纹 → 写 content）；
   * - remote 模式：读投影核对 source==='remote'（R-17）后发起 subscriptions.triggerSync 恰一次；
   *   成功 → contentSynced=true + 最近刷新时间；失败只影响该条；rate_limited 停止本轮余下；
   * - 模式脏值 / 地址前缀变更（待同步）/ 孤立 / 客户端或订阅停用：一律跳过；后台不改动映射模式（A-2）。
   * 面板模式脏值：整体跳过本面板的模式驱动刷新（不写宿主、不拉取、不 triggerSync）。
   */
  async function refreshContentsForPanel(panel, snapshot, subIdIndex, xuiClient) {
    if (panelModeOf(panel) === null) {
      log('warn', 'panel subscription mode invalid, refresh skipped', { panelId: panel.id });
      return { refreshed: 0, failed: 0, rateLimited: false, skippedInvalidMode: true };
    }
    const mappings = await store.listMappings(panel.id);
    const clientByKey = new Map(snapshot.clients.map((client) => [client.emailKey, client]));
    let refreshed = 0;
    let failed = 0;
    let rateLimited = false;
    for (const mapping of mappings) {
      if (rateLimited) break;
      const client = clientByKey.get(mapping.emailKey);
      if (!client) continue;
      if (computeSyncStatus(client, mapping, panel) !== SYNC_STATUS.SYNCED) continue;
      if (client.enable === false) continue;
      if (mapping.subscriptionEnabled === false) continue;
      if (!mapping.subscriptionId) continue;
      const mode = mappingModeOf(mapping);
      if (mode === null) continue; // 模式脏值：跳过（R-27）
      const outcome = mode === SUBSCRIPTION_MODE_REMOTE
        ? await triggerSubscriptionRefresh(panel, mapping)
        : await refreshMappingContent(
            xuiClient,
            mapping,
            subIdIndex.get(mapping.emailKey) || '',
          );
      const timestamp = toIso(now());
      const changed = applyContentOutcome(mapping, outcome, timestamp);
      if (outcome.ok && !outcome.unchanged) refreshed += 1;
      if (outcome.result) failed += 1;
      if (outcome.rateLimited) rateLimited = true;
      if (changed) await store.saveMapping(mapping);
      if (outcome.result) {
        log('warn', mode === SUBSCRIPTION_MODE_REMOTE ? 'subscription refresh request failed' : 'subscription content refresh failed', {
          panelId: panel.id,
          subscriptionId: mapping.subscriptionId,
          category: outcome.result.code,
        });
      } else if (!outcome.unchanged) {
        log('info', mode === SUBSCRIPTION_MODE_REMOTE ? 'subscription refresh requested' : 'subscription content refreshed', {
          panelId: panel.id,
          subscriptionId: mapping.subscriptionId,
          ...(mode === SUBSCRIPTION_MODE_REMOTE ? {} : { bytes: outcome.bytes }),
        });
      }
    }
    return { refreshed, failed, rateLimited };
  }

  /**
   * 远程映射的刷新请求（R-17/R-28）：先读投影核对 source==='remote' 与存在性，
   * 再对映射登记的 subscriptionId 发起一次 triggerSync（只清空引用该订阅的聚合内容快照；
   * 普通订阅的实时抓取由写入 noCache:true 保证——生产实证 triggerSync 不清引擎侧按地址的远程抓取缓存）。
   */
  async function triggerSubscriptionRefresh(panel, mapping) {
    const at = toIso(now());
    let current;
    try {
      current = await fetchSubscription(mapping.subscriptionId);
    } catch (error) {
      return hostContentErrorOf(normalizeError(error), at);
    }
    if (!current) return { result: contentResultOf('sub_missing', at) };
    if (current.source !== SUBSCRIPTION_MODE_REMOTE) {
      return { result: contentResultOf('sub_modified', at) };
    }
    try {
      await host.subscriptions.triggerSync(mapping.subscriptionId);
      return { ok: true, unchanged: false };
    } catch (error) {
      return hostContentErrorOf(mapHostError(error), at);
    }
  }


  async function doSyncPanel(panelId, { reason = 'manual' } = {}) {
    const panel = await requirePanel(panelId);
    // 更新窗口互斥（AC-05）：手动立即同步直接拒绝（UI 已置灰）；批量/定时同步由 syncAll 跳过并标注。
    ensurePanelNotUpdating(panelId);
    try {
      const creds = await credentialsFor(panel);
      const client = clientFor(panel, creds);
      const inbounds = await client.listInbounds();
      // 完整 sub_id 仅存在于本轮同步内存中（R-06），不进入缓存/映射等落盘结构。
      const subIdIndex = subIdIndexFromInbounds(inbounds);
      const snapshot = deriveSnapshot(inbounds);
      const fetchedAt = toIso(now());
      const info = client.getSessionInfo();
      store.writeCache(panelId, {
        v: 1,
        panelId,
        fetchedAt,
        version: panel.version || info.version || null,
        flavor: info.flavor || panel.flavor || null,
        snapshot,
      });
      panel.lastSyncAt = fetchedAt;
      panel.lastStatus = PANEL_STATUS.ONLINE;
      panel.lastError = null;
      if (!panel.flavor && info.flavor) panel.flavor = info.flavor;
      if (!panel.version && info.version) panel.version = info.version;
      await store.savePanel(panel);
      const warnings = await reconcileMappings(panel, snapshot);
      let content = { refreshed: 0, failed: 0 };
      try {
        content = await refreshContentsForPanel(panel, snapshot, subIdIndex, client);
      } catch (error) {
        log('warn', 'subscription content refresh aborted', {
          panelId,
          category: normalizeError(error).code,
        });
      }
      log('info', 'panel synced', {
        panelId,
        nodes: snapshot.stats.nodeCount,
        clients: snapshot.stats.clientCount,
        reason,
        contentRefreshed: content.refreshed,
        contentFailed: content.failed,
      });
      return {
        panelId,
        name: panel.name,
        ok: true,
        fetchedAt,
        stats: snapshot.stats,
        warnings,
        contentRefreshed: content.refreshed,
        contentNotSynced: content.failed,
      };
    } catch (error) {
      const apiErr = normalizeError(error);
      const at = toIso(now());
      panel.lastStatus = PANEL_STATUS.OFFLINE;
      panel.lastError = { category: apiErr.code, message: apiErr.message, at };
      await store.savePanel(panel).catch(() => {});
      log('warn', 'panel sync failed', { panelId, category: apiErr.code, reason });
      throw apiErr;
    }
  }

  function syncPanel(panelId, options = {}) {
    const existing = inFlightSync.get(panelId);
    if (existing) return existing;
    const promise = doSyncPanel(panelId, options).finally(() => {
      if (inFlightSync.get(panelId) === promise) inFlightSync.delete(panelId);
    });
    inFlightSync.set(panelId, promise);
    return promise;
  }

  async function syncAll({ reason = 'manual' } = {}) {
    const panels = (await store.listPanels()).filter((panel) => panel.enabled !== false);
    const results = [];
    let cursor = 0;
    const workerCount = Math.min(Math.max(1, syncConcurrency), Math.max(1, panels.length));
    async function worker() {
      for (;;) {
        const index = cursor;
        cursor += 1;
        if (index >= panels.length) return;
        const panel = panels[index];
        // 更新窗口守卫（AC-05，手动与定时共用本分支，PU-074）：跳过更新中面板，标注「面板更新中」，不计为失败。
        if (activeUpdateOf(panel.id)) {
          results.push({
            panelId: panel.id,
            name: panel.name,
            ok: true,
            skipped: true,
            skipReason: 'panel_updating',
            note: '面板更新中，已跳过本轮同步',
          });
          continue;
        }
        try {
          const result = await syncPanel(panel.id, { reason });
          results.push({
            panelId: panel.id,
            name: panel.name,
            ok: true,
            fetchedAt: result.fetchedAt,
            stats: result.stats,
            warnings: result.warnings,
            contentRefreshed: result.contentRefreshed,
            contentNotSynced: result.contentNotSynced,
          });
        } catch (error) {
          const apiErr = normalizeError(error);
          results.push({
            panelId: panel.id,
            name: panel.name,
            ok: false,
            skipped: apiErr.code === 'panel_updating',
            error: { code: apiErr.code, message: apiErr.message },
          });
        }
      }
    }
    await Promise.all(Array.from({ length: workerCount }, () => worker()));
    results.sort((a, b) => a.panelId.localeCompare(b.panelId));
    return {
      results,
      synced: results.filter((item) => item.ok && !item.skipped).length,
      skipped: results.filter((item) => item.skipped).length,
      failed: results.filter((item) => !item.ok).length,
    };
  }

  async function uniqueSubscriptionName(panel, client) {
    const base = `${panel.name}-${client.email}`.replace(/\s+/g, ' ').trim().slice(0, 100);
    const list = await host.subscriptions.list();
    const names = new Set((list?.items || []).map((item) => item.name));
    if (!names.has(base)) return base;
    const suffix = `-${panel.id.slice(-4)}`;
    let candidate = `${base.slice(0, 100 - suffix.length)}${suffix}`;
    let n = 2;
    while (names.has(candidate)) {
      const extra = `-${n}`;
      candidate = `${base.slice(0, 100 - extra.length)}${extra}`;
      n += 1;
    }
    return candidate;
  }

  /**
   * 建立/刷新「面板客户端 ↔ Subdeck 订阅」映射并同步订阅内容（AC-01/AC-02 主路径）：
   * - 订阅名创建后不可变（宿主 update 拒绝 name）：已有订阅只同步启停，传入新名称不报错也不改名；
   * - 内容拉取失败不阻塞映射：订阅以 source:'local'（必要时无 content）建立，contentSynced=false 带原因；
   * - 完整 sub_id 只在本调用内存周期内使用（R-06）；拉取请求不带面板凭据（R-02）。
   */
  /**
   * 建立/刷新「面板客户端 ↔ Subdeck 订阅」映射（按面板当前订阅模式，A-2）：
   * - remote（默认）：地址 = 面板订阅内容地址 + /sub/<白名单 sub_id>（R-01 集中构造，base 只取
   *   subscriptionBaseUrl 的显式解析，不回退面板地址、不使用 createXuiClient 的回退分支，R-26）；
   *   不拉取内容、对 /sub/ 零请求（AC-01）；创建后不额外发起刷新请求（宿主写地址已使快照失效）；
   *   显式刷新（已有订阅）在地址写入/对齐后追加恰一次 triggerSync（AC-03.2）；
   *   未配置订阅内容地址 → 固定原因失败，不写宿主、不留半写映射（AC-02/裁决 2）。
   * - local：v0.3.1 路径原样（拉取 → 形态/上限/指纹 → 写 content，失败不阻塞映射）。
   * - 模式互转（Q-10）：单次 update 完成；转 local 必须显式 url:''（移除含 sub_id 的地址），
   *   转 remote 必须显式 content:''（旧本地内容不再参与输出）；拉取失败不执行转本地（R-29）。
   * - 后台同步不改映射模式；sub_id 变化仅显式刷新时接受（A-4）。
   */
  async function subscribeClient(panelId, emailKey, body = {}) {
    const panel = await requirePanel(panelId);
    ensurePanelNotUpdating(panelId);
    const panelMode = panelModeOf(panel);
    if (panelMode === null) {
      throw new ApiError(422, 'mode_invalid', CONTENT_ERRORS.mode_invalid);
    }
    const cache = getPanelCache(panelId);
    const cachedClient = cache?.snapshot?.clients?.find((item) => item.emailKey === emailKey) || null;

    // 先从面板取新鲜数据（含完整 sub_id）；面板不可达时 local 退回缓存继续建立映射，remote 需要新鲜 sub_id。
    let freshClient = null;
    let subIdIndex = null;
    let xuiClient = null;
    let panelFetchError = null;
    try {
      const creds = await credentialsFor(panel);
      xuiClient = clientFor(panel, creds);
      const inbounds = await xuiClient.listInbounds();
      subIdIndex = subIdIndexFromInbounds(inbounds);
      const snapshot = deriveSnapshot(inbounds);
      freshClient = snapshot.clients.find((item) => item.emailKey === emailKey) || null;
    } catch (error) {
      freshClient = null;
      subIdIndex = null;
      panelFetchError = error;
    }
    const client = freshClient || cachedClient;
    if (!client) throw notFound('客户端不存在或尚无同步缓存，请先同步面板');

    let mapping = await store.getMapping(panelId, emailKey);
    const mappingMode = mappingModeOf(mapping);
    if (mapping && mappingMode === null) {
      throw new ApiError(422, 'mode_invalid', CONTENT_ERRORS.mode_invalid);
    }
    const existingSub = mapping?.subscriptionId ? await fetchSubscription(mapping.subscriptionId) : null;
    const isCreate = !existingSub;
    const isModeSwitch = !isCreate && mappingMode !== panelMode;
    const timestamp = toIso(now());

    // 订阅名：仅创建时生效；对已有映射传入新名称不报错也不改名（宿主订阅名不可变）。
    let subName = mapping?.subscriptionName || (await uniqueSubscriptionName(panel, client));
    if (isCreate && body.subscriptionName !== undefined) {
      subName = validateSubscriptionName(body.subscriptionName);
    }

    let subscription = null;
    let contentState = null;
    let refreshedAfterWrite = false;
    let urlWritten = false;
    let switchFailed = null;

    if (panelMode === SUBSCRIPTION_MODE_REMOTE) {
      // ---- remote 分支（R-26：base 只取订阅内容地址的显式解析；不回退、不探测）----
      const base = normalizedSubscriptionBase(panel);
      if (!base) {
        throw new ApiError(422, 'sub_base_missing', CONTENT_ERRORS.sub_base_missing);
      }
      if (!subIdIndex || !xuiClient) {
        // remote 需要新鲜 sub_id 构造地址；面板不可达时不猜测（AC-03.4：保持待同步、可读失败）。
        throw panelFetchError
          ? normalizeError(panelFetchError)
          : notFound('客户端不存在或尚无同步缓存，请先同步面板');
      }
      const subId = subIdIndex.get(emailKey) || '';
      let url;
      try {
        url = buildSubscriptionUrl(base, subId);
      } catch (error) {
        if (error instanceof ApiError && error.code === 'sub_id_invalid') throw error;
        throw new ApiError(502, 'fetch_failed', CONTENT_ERRORS.fetch_failed);
      }
      const subIdChanged = !mapping || mapping.subIdHash !== client.subIdHash;
      if (isCreate || !existingSub) {
        // 创建 / 显式重建（R-17 第一种情形）：恰五键（noCache:true = 实时抓取，裁决 06-decision-01），无 content。
        // D-2：宿主拒绝地址（invalid_params：本地/私网字面量、userinfo 等）→ 固定原因 host_rejected_url + 引导，
        // 不回显地址；其它宿主错误按既有映射抛出。创建失败发生在任何 KV 写入之前，无半写状态。
        try {
          subscription = await host.subscriptions.create({
            name: subName,
            enabled: Boolean(client.enable),
            source: SUBSCRIPTION_MODE_REMOTE,
            url,
            noCache: REMOTE_NO_CACHE,
          });
        } catch (error) {
          const mapped = mapHostError(error);
          if (mapped.code === 'invalid_params') {
            throw new ApiError(
              422,
              'host_rejected_url',
              `${CONTENT_ERRORS.host_rejected_url}；请在面板配置中更换订阅内容地址，或把订阅模式改为本地内容`,
            );
          }
          throw mapped;
        }
        contentState = {
          contentSynced: true,
          contentError: null,
          contentSyncedAt: timestamp,
        };
      } else {
        // 同模式刷新：写前核对投影来源（R-17）——订阅被管理员改为其它来源 → 「订阅已被外部修改」不动。
        // 模式转换是显式重写（01 §5 第 13 项已接受覆盖同名订阅的来源与地址），不做该核对（见 03-dev R-17 扩展口径）。
        if (!isModeSwitch && existingSub.source !== SUBSCRIPTION_MODE_REMOTE) {
          contentState = {
            contentSynced: false,
            contentError: { code: 'sub_modified', at: timestamp },
          };
          switchFailed = 'sub_modified';
        } else {
          // R-10：与 local 分支一致，显式刷新先把订阅启停对齐客户端启用状态（v0.4.0 remote 分支遗漏，
          // 导致「客户端恢复后经显式刷新再启用」不生效）；对齐返回的投影带最新 revision，供地址写入 CAS 使用。
          const aligned = await setSubscriptionEnabled(mapping.subscriptionId, Boolean(client.enable));
          if (!aligned) {
            // 对齐期间订阅被删除：按「显式刷新可重建」语义重建（R-17 第一种情形）。
            subscription = await host.subscriptions.create({
              name: subName,
              enabled: Boolean(client.enable),
              source: SUBSCRIPTION_MODE_REMOTE,
              url,
              noCache: REMOTE_NO_CACHE,
            });
            urlWritten = true;
          }
          const base = aligned;
          // 地址写入体携带 noCache:true：v0.4.0 建立的远程订阅经一次显式刷新即升级为实时抓取
          //（地址未变但 noCache 未置时也写一次；宿主同值幂等）。
          const needUrlWrite = Boolean(aligned)
            && (isModeSwitch || subIdChanged || mappingBaseStale(mapping, panel) || aligned.noCache !== REMOTE_NO_CACHE);
          if (aligned && needUrlWrite) {
            const body = isModeSwitch
              ? { source: SUBSCRIPTION_MODE_REMOTE, url, content: '', noCache: REMOTE_NO_CACHE } // Q-10：清旧本地内容
              : { url, noCache: REMOTE_NO_CACHE };
            try {
              subscription = await host.subscriptions.update(mapping.subscriptionId, body, base.revision);
              urlWritten = true;
            } catch (error) {
              const mapped = mapHostError(error);
              if (mapped.code === 'revision_conflict') {
                // CAS 冲突：重读一次再试（仅核对存在性）；仍失败按失败处理（不半转换）。
                const again = await fetchSubscription(mapping.subscriptionId);
                if (again) {
                  subscription = await host.subscriptions.update(mapping.subscriptionId, body, again.revision);
                  urlWritten = true;
                } else {
                  contentState = {
                    contentSynced: false,
                    contentError: { code: 'sub_missing', at: timestamp },
                  };
                  switchFailed = 'sub_missing';
                }
              } else if (mapped.code === 'invalid_params') {
                contentState = {
                  contentSynced: false,
                  contentError: { code: 'host_rejected_url', at: timestamp },
                };
                switchFailed = 'host_rejected_url';
              } else {
                contentState = {
                  contentSynced: false,
                  contentError: { code: hostContentErrorOf(mapped, timestamp).result.code, at: timestamp },
                };
                switchFailed = hostContentErrorOf(mapped, timestamp).result.code;
              }
            }
          } else if (aligned) {
            subscription = aligned; // 地址与 noCache 均已对齐：不写宿主（宿主同值幂等）
          }
          if (subscription && !contentState) {
            contentState = {
              contentSynced: true,
              contentError: null,
              contentSyncedAt: timestamp,
            };
          }
          // 显式刷新（含转换）在写入/对齐后追加恰一次刷新请求（AC-03.2）；仅对 remote 订阅发起（R-17）。
          if (subscription && !switchFailed && subscription.source === SUBSCRIPTION_MODE_REMOTE) {
            try {
              await host.subscriptions.triggerSync(subscription.id);
              refreshedAfterWrite = true;
            } catch (error) {
              const mapped = mapHostError(error);
              const outcome = hostContentErrorOf(mapped, timestamp);
              contentState = {
                contentSynced: false,
                contentError: { code: outcome.result.code, at: timestamp },
              };
            }
          }
        }
      }
    } else {
      // ---- local 分支（v0.3.1 原样）----
      let contentOutcome;
      if (subIdIndex) {
        const subId = subIdIndex.get(emailKey) || '';
        contentOutcome = xuiClient
          ? await fetchPanelSubscriptionContent(xuiClient, subId)
          : { ok: false, result: contentResultOf('fetch_failed', toIso(now())) };
      } else {
        contentOutcome = { ok: false, result: contentResultOf('fetch_failed', toIso(now())) };
      }

      let writeOutcome = null;
      const switchingToRemote = isModeSwitch; // remote → local 的转换
      if (!isCreate) {
        subscription = await setSubscriptionEnabled(existingSub.id, Boolean(client.enable));
        if (!subscription) {
          subscription = null; // 订阅已消失：显式刷新映射允许重建（R-17）
        } else if (contentOutcome.ok) {
          if (switchingToRemote) {
            // remote → local 转换：单次 update 写 source+content 并显式清 url（Q-10/R-29），拉取成功才发起。
            try {
              const updated = await host.subscriptions.update(
                mapping.subscriptionId,
                // Q-10 + 06-decision-01：清含 sub_id 的地址，并把远程时期的 noCache 显式写回 false（不留两态）
                { source: SUBSCRIPTION_MODE_LOCAL, content: contentOutcome.content, url: '', noCache: false },
                subscription.revision,
              );
              subscription = updated;
              writeOutcome = { ok: true, subscription: updated };
            } catch (error) {
              const mapped = mapHostError(error);
              if (mapped.code === 'revision_conflict') {
                const again = await fetchSubscription(mapping.subscriptionId);
                if (again && again.source === SUBSCRIPTION_MODE_LOCAL) {
                  const updated = await host.subscriptions.update(
                    mapping.subscriptionId,
                    { source: SUBSCRIPTION_MODE_LOCAL, content: contentOutcome.content, url: '', noCache: false },
                    again.revision,
                  );
                  subscription = updated;
                  writeOutcome = { ok: true, subscription: updated };
                } else {
                  contentOutcome = { ok: false, result: contentResultOf(again ? 'sub_modified' : 'sub_missing', toIso(now())) };
                }
              } else if (mapped.code === 'invalid_params') {
                contentOutcome = { ok: false, result: contentResultOf('host_rejected_url', toIso(now())) };
              } else {
                contentOutcome = { ok: false, result: hostContentErrorOf(mapped, toIso(now())).result };
              }
            }
          } else {
            writeOutcome = await writeContentToSubscription(existingSub.id, contentOutcome.content);
          }
        }
      }
      if (!subscription) {
        const createInput = {
          name: subName,
          enabled: Boolean(client.enable),
          source: SUBSCRIPTION_MODE_LOCAL,
        };
        if (contentOutcome.ok) createInput.content = contentOutcome.content;
        subscription = await host.subscriptions.create(createInput);
        if (contentOutcome.ok) {
          writeOutcome = { ok: true, subscription };
        }
      }

      if (writeOutcome && writeOutcome.ok) {
        contentState = {
          contentSynced: true,
          contentError: null,
          contentSyncedAt: timestamp,
          contentBytes: contentOutcome.bytes,
          contentHash: sha256Hex(contentOutcome.content),
        };
      } else if (writeOutcome && writeOutcome.result) {
        contentState = {
          contentSynced: false,
          contentError: { code: writeOutcome.result.code, at: writeOutcome.result.at },
        };
      } else {
        contentState = {
          contentSynced: false,
          contentError: { code: contentOutcome.result.code, at: contentOutcome.result.at },
        };
      }
      if (switchingToRemote && (!subscription || !contentState.contentSynced)) {
        // R-29：拉取失败 / 宿主拒绝 / 订阅已删除（不重建为 local）——保持原模式与原状态 + 原因（MC-063）。
        const failureCode = contentState.contentError?.code || contentOutcome.result?.code || 'fetch_failed';
        if (!contentState.contentError) {
          contentState = {
            contentSynced: false,
            contentError: { code: failureCode, at: timestamp },
          };
        }
        switchFailed = failureCode;
      }
    }

    if (switchFailed) {
      // 转换/刷新失败：保持原模式与原状态 + 原因（MC-063，不出现半转换）。
      mapping.contentSynced = contentState.contentSynced;
      mapping.contentError = contentState.contentError;
      mapping.updatedAt = timestamp;
      await store.saveMapping(mapping);
      log('warn', 'client subscription switch failed', {
        panelId,
        subscriptionId: mapping.subscriptionId,
        category: switchFailed,
      });
      const fields = publicContentOf(mapping);
      return {
        client: publicClient(panel, client, mapping),
        mapping: publicMapping(mapping, client, panel),
        ...fields,
        // D-1：按映射的实际模式与失败原因生成 note（失败态绝不显示「已同步」）。
        note: contentNoteOf(mappingModeOf(mapping), mapping.contentSynced, fields.contentError, false, Boolean(mapping)),
      };
    }

    const nextMode = panelMode;
    mapping = {
      v: 1,
      panelId,
      panelName: panel.name,
      email: client.email,
      emailKey,
      subscriptionId: subscription.id,
      subscriptionName: subscription.name,
      subscriptionRevision: subscription.revision,
      subscriptionEnabled: subscription.enabled !== false,
      subIdHash: client.subIdHash || '',
      subIdMasked: client.subIdMasked || '',
      status: SYNC_STATUS.SYNCED,
      autoDisabled: subscription.enabled === false && client.enable !== false,
      createdAt: mapping?.createdAt || timestamp,
      updatedAt: timestamp,
      syncedAt: timestamp,
      lastError: null,
      subscriptionMode: nextMode,
      ...(nextMode === SUBSCRIPTION_MODE_REMOTE
        ? { subscriptionBaseHash: sha256Hex(normalizedSubscriptionBase(panel) || '') }
        : {}),
      ...contentState,
    };
    if (nextMode !== SUBSCRIPTION_MODE_REMOTE) delete mapping.subscriptionBaseHash;
    if (nextMode === SUBSCRIPTION_MODE_REMOTE) {
      delete mapping.contentBytes;
      delete mapping.contentHash;
    }
    await store.saveMapping(mapping);
    log('info', 'client subscription mapped', {
      panelId,
      subscriptionId: subscription.id,
      mode: nextMode,
      urlWritten: nextMode === SUBSCRIPTION_MODE_REMOTE,
      refreshRequested: refreshedAfterWrite,
      contentSynced: mapping.contentSynced,
      ...(mapping.contentSynced ? {} : { contentCategory: mapping.contentError.code }),
    });
    const contentFields = publicContentOf(mapping);
    return {
      client: publicClient(panel, client, mapping),
      mapping: publicMapping(mapping, client, panel),
      ...contentFields,
      note: contentNoteOf(nextMode, mapping.contentSynced, contentFields.contentError, refreshedAfterWrite, true, urlWritten),
    };
  }

  // ---------- 客户端操作 ----------

  async function createClient(body) {
    if (!isPlainObject(body)) throw badRequest('请求体必须是对象');
    const panelId = typeof body.panelId === 'string' ? body.panelId : '';
    if (!panelId) throw validationError('缺少面板', [{ field: 'panelId', message: '请选择面板' }]);
    const panel = await requirePanel(panelId);
    ensurePanelNotUpdating(panelId);
    const createBody = buildClientCreateBodyV3(body);
    const email = createBody.email;
    const inboundIds = parseInboundIds(body.inboundIds);
    const creds = await credentialsFor(panel);
    const client = clientFor(panel, creds);
    const inbounds = await client.listInbounds();
    const snapshot = deriveSnapshot(inbounds);
    if (snapshot.clients.some((item) => item.email === email)) {
      throw conflict('client_exists', `客户端 ${email} 已存在`);
    }
    for (const id of inboundIds) {
      if (!inbounds.some((inbound) => inbound.id === id)) {
        throw validationError('绑定节点不存在', [{ field: 'inboundIds', message: `节点 ${id} 不存在` }]);
      }
    }
    const flavor = await client.getFlavor();
    if (flavor === 'v3') {
      await client.addClientV3(createBody, inboundIds);
    } else {
      const updated = [];
      try {
        const firstInbound = inbounds.find((inbound) => inbound.id === inboundIds[0]);
        const seed = buildLegacyClientConfig(firstInbound.protocol, body);
        const shared = {
          id: seed.id,
          password: seed.password,
          auth: seed.auth,
          subId: seed.subId,
          flow: seed.flow,
        };
        for (const id of inboundIds) {
          const target = inbounds.find((inbound) => inbound.id === id);
          const cfg = buildLegacyClientConfig(target.protocol, body, shared);
          const originalPayload = buildInboundPayload(target);
          const payload = addLegacyClientToInbound(target, cfg);
          await client.updateInbound(id, payload);
          updated.push({ id, originalPayload });
        }
      } catch (error) {
        for (const item of updated.reverse()) {
          await client.updateInbound(item.id, item.originalPayload).catch(() => {});
        }
        throw normalizeError(error);
      }
    }
    let syncWarning = null;
    try {
      await syncPanel(panelId, { reason: 'client-create' });
    } catch (error) {
      syncWarning = normalizeError(error).message;
    }
    const freshCache = getPanelCache(panelId);
    const created = freshCache?.snapshot?.clients?.find((item) => item.email === email) || null;
    let mapping = null;
    let mappingError = null;
    if (config.autoCreateSubscription && body.createSubscription !== false && created) {
      try {
        const subscribeBody =
          typeof body.subscriptionName === 'string' && body.subscriptionName.trim()
            ? { subscriptionName: body.subscriptionName.trim() }
            : {};
        const result = await subscribeClient(panelId, created.emailKey, subscribeBody);
        mapping = result.mapping;
      } catch (error) {
        mappingError = normalizeError(error).message;
      }
    }
    log('info', 'client created', { panelId, inboundCount: inboundIds.length });
    let currentMapping = null;
    if (created) {
      currentMapping = await store.getMapping(panelId, created.emailKey);
      if (mapping && currentMapping) mapping = publicMapping(currentMapping, created);
    }
    const hasMapping = Boolean(currentMapping);
    const contentFields = publicContentOf(currentMapping || {});
    return {
      client: created ? publicClient(panel, created, currentMapping) : null,
      mapping,
      syncWarning,
      mappingError,
      ...contentFields,
      note: contentNoteOf(
        mappingModeOf(currentMapping || {}),
        contentFields.contentSynced,
        contentFields.contentError,
        false,
        hasMapping,
      ),
    };
  }

  async function updateClient(panelId, emailKey, body) {
    if (!isPlainObject(body)) throw badRequest('请求体必须是对象');
    const panel = await requirePanel(panelId);
    ensurePanelNotUpdating(panelId);
    const cache = getPanelCache(panelId);
    const existing = cache?.snapshot?.clients?.find((item) => item.emailKey === emailKey);
    if (!existing) throw notFound('客户端不存在或尚无同步缓存，请先同步面板');
    // 客户端名称（email）是映射与面板的身份键，编辑不支持改名：携带不同 email 明确拒绝，不静默忽略。
    if (body.email !== undefined && String(body.email).trim() !== existing.email) {
      throw validationError('客户端名称不可修改', [
        { field: 'email', message: '编辑客户端不支持修改名称；如需改名请删除后重新创建' },
      ]);
    }
    const { patch, legacy } = buildClientPatch(body);
    let targetInboundIds = existing.inboundIds;
    if (body.inboundIds !== undefined) {
      targetInboundIds = parseInboundIds(body.inboundIds);
    }
    if (Object.keys(patch).length === 0 && body.inboundIds === undefined) {
      throw validationError('没有可更新字段', [{ field: 'patch', message: '请至少修改一项内容' }]);
    }
    const creds = await credentialsFor(panel);
    const client = clientFor(panel, creds);
    const inbounds = await client.listInbounds();
    for (const id of targetInboundIds) {
      if (!inbounds.some((inbound) => inbound.id === id)) {
        throw validationError('绑定节点不存在', [{ field: 'inboundIds', message: `节点 ${id} 不存在` }]);
      }
    }
    const flavor = await client.getFlavor();
    const attach = targetInboundIds.filter((id) => !existing.inboundIds.includes(id));
    const detach = existing.inboundIds.filter((id) => !targetInboundIds.includes(id));

    if (flavor === 'v3') {
      if (Object.keys(patch).length > 0) {
        // 3.x updateclient 为整体替换语义且体内 email 必填（R-7）：
        // 以面板原始配置为底、叠加本次修改，避免省略字段被零值覆盖；找不到原始配置则拒绝而不是猜测。
        const raw = findRawClientConfig(inbounds, existing.email, existing.inboundIds);
        if (!raw) throw notFound('客户端不存在或已被修改，请先同步面板后重试');
        const current = {
          enable: existing.enable,
          totalGB: existing.totalBytes,
          expiryTime: existing.expiryTime,
          limitIp: existing.limitIp,
          reset: existing.reset,
          resetDay: existing.resetDay,
          resetMax: existing.resetMax,
          resetWeekday: existing.resetWeekday,
        };
        await client.updateClientV3(existing.email, buildV3UpdateBody(existing.email, { raw, current, patch }));
      }
      if (attach.length > 0) await client.attachClientV3(existing.email, attach);
      if (detach.length > 0) await client.detachClientV3(existing.email, detach);
    } else {
      const affected = [...new Set([...existing.inboundIds, ...targetInboundIds])];
      const inboundMap = new Map(inbounds.map((inbound) => [inbound.id, inbound]));
      let sourceConfig = null;
      for (const id of existing.inboundIds) {
        const inbound = inboundMap.get(id);
        const list = Array.isArray(inbound?.settings?.clients) ? inbound.settings.clients : [];
        const found = list.find((item) => String(item.email) === existing.email);
        if (found) {
          sourceConfig = found;
          break;
        }
      }
      const backups = [];
      try {
        for (const id of affected) {
          const inbound = inboundMap.get(id);
          if (!inbound) continue;
          const wasBound = existing.inboundIds.includes(id);
          const willBound = targetInboundIds.includes(id);
          if (wasBound && willBound) {
            const payload = updateLegacyClientInInbound(inbound, existing.email, legacy);
            backups.push({ id, originalPayload: buildInboundPayload(inbound) });
            await client.updateInbound(id, payload);
          } else if (wasBound && !willBound) {
            const payload = updateLegacyClientInInbound(inbound, existing.email, {}, { remove: true });
            if (payload) {
              backups.push({ id, originalPayload: buildInboundPayload(inbound) });
              await client.updateInbound(id, payload);
            }
          } else if (!wasBound && willBound) {
            let cfg;
            if (sourceConfig) {
              cfg = { ...structuredClone(sourceConfig), ...legacy, email: existing.email };
            } else {
              cfg = buildLegacyClientConfig(inbound.protocol, {
                email: existing.email,
                enable: legacy.enable ?? existing.enable,
                totalGb: legacy.totalGB !== undefined ? legacy.totalGB / GB_BYTES : existing.totalBytes / GB_BYTES,
                expiryTime: legacy.expiryTime ?? existing.expiryTime,
                limitIp: legacy.limitIp ?? existing.limitIp,
                reset: legacy.reset ?? existing.reset,
                resetDay: legacy.resetDay ?? existing.resetDay,
                resetMax: legacy.resetMax ?? existing.resetMax,
                resetWeekday: legacy.resetWeekday ?? existing.resetWeekday,
              });
            }
            backups.push({ id, originalPayload: buildInboundPayload(inbound) });
            await client.updateInbound(id, addLegacyClientToInbound(inbound, cfg));
          }
        }
      } catch (error) {
        for (const item of backups.reverse()) {
          await client.updateInbound(item.id, item.originalPayload).catch(() => {});
        }
        throw normalizeError(error);
      }
    }

    let syncWarning = null;
    try {
      await syncPanel(panelId, { reason: 'client-update' });
    } catch (error) {
      syncWarning = normalizeError(error).message;
    }
    const freshCache = getPanelCache(panelId);
    const updated = freshCache?.snapshot?.clients?.find((item) => item.emailKey === emailKey) || null;
    // 编辑 / 节点绑定路径只做「仅内容刷新」：不隐式调用 subscribeClient ——
    // 不自动接受 sub_id 变化（保持「待同步」）、不改订阅启停、不重建已删除的订阅（R-17）。
    let mapping = await store.getMapping(panelId, emailKey);
    const mappingError = null;
    if (mapping && updated && config.autoCreateSubscription) {
      mapping = await refreshMappingContentAfterEdit(panel, emailKey);
    }
    log('info', 'client updated', { panelId, attach: attach.length, detach: detach.length });
    const contentFields = publicContentOf(mapping || {});
    return {
      client: updated ? publicClient(panel, updated, mapping) : null,
      // 与创建响应同构：页面据顶层 mapping + 内容状态区分「已更新」与「已更新但内容未同步」。
      mapping: updated && mapping ? publicMapping(mapping, updated, panel) : null,
      syncWarning,
      mappingError,
      ...contentFields,
      note: contentNoteOf(
        mappingModeOf(mapping || {}),
        contentFields.contentSynced,
        contentFields.contentError,
        false,
        Boolean(mapping),
      ),
    };
  }

  async function deleteClient(panelId, emailKey, { deleteSubscription = false } = {}) {
    const panel = await requirePanel(panelId);
    ensurePanelNotUpdating(panelId);
    const cache = getPanelCache(panelId);
    const existing = cache?.snapshot?.clients?.find((item) => item.emailKey === emailKey);
    if (!existing) throw notFound('客户端不存在或尚无同步缓存，请先同步面板');
    const creds = await credentialsFor(panel);
    const client = clientFor(panel, creds);
    const flavor = await client.getFlavor();
    if (flavor === 'v3') {
      await client.deleteClientV3(existing.email);
    } else {
      const inbounds = await client.listInbounds();
      const backups = [];
      try {
        for (const id of existing.inboundIds) {
          const inbound = inbounds.find((item) => item.id === id);
          if (!inbound) continue;
          const payload = updateLegacyClientInInbound(inbound, existing.email, {}, { remove: true });
          if (!payload) continue;
          backups.push({ id, originalPayload: buildInboundPayload(inbound) });
          await client.updateInbound(id, payload);
        }
      } catch (error) {
        for (const item of backups.reverse()) {
          await client.updateInbound(item.id, item.originalPayload).catch(() => {});
        }
        throw normalizeError(error);
      }
    }
    const warnings = [];
    let mapping = await store.getMapping(panelId, emailKey);
    let subscriptionAction = 'none';
    let mappingDeleted = false;
    if (mapping) {
      if (deleteSubscription && mapping.subscriptionId) {
        try {
          await deleteSubscriptionForMapping(mapping);
          await store.deleteMapping(panelId, emailKey);
          mapping = null;
          mappingDeleted = true;
          subscriptionAction = 'deleted';
        } catch (error) {
          warnings.push({ code: normalizeError(error).code, message: '删除 Subdeck 订阅失败' });
          subscriptionAction = 'delete_failed';
        }
      }
      if (mapping) {
        if (!deleteSubscription && config.offlineClientPolicy === 'disable' && mapping.subscriptionId) {
          try {
            const updated = await setSubscriptionEnabled(mapping.subscriptionId, false);
            if (updated) {
              mapping.subscriptionEnabled = updated.enabled;
              mapping.subscriptionRevision = updated.revision;
              mapping.autoDisabled = true;
              subscriptionAction = 'disabled';
            }
          } catch (error) {
            warnings.push({ code: normalizeError(error).code, message: '停用 Subdeck 订阅失败' });
            subscriptionAction = 'disable_failed';
          }
        }
        const timestamp = toIso(now());
        mapping.status = SYNC_STATUS.ORPHANED;
        mapping.lastError = { code: 'client_deleted', message: '客户端已从面板删除', at: timestamp };
        mapping.updatedAt = timestamp;
        await store.saveMapping(mapping);
      }
    }
    let syncWarning = null;
    try {
      await syncPanel(panelId, { reason: 'client-delete' });
    } catch (error) {
      syncWarning = normalizeError(error).message;
    }
    log('info', 'client deleted', { panelId, subscriptionAction });
    return { deleted: true, subscriptionAction, mappingDeleted, syncWarning, warnings };
  }

  async function deleteClientMapping(panelId, emailKey, { deleteSubscription = false } = {}) {
    const panel = await requirePanel(panelId);
    ensurePanelNotUpdating(panelId);
    const mapping = await store.getMapping(panelId, emailKey);
    if (!mapping) throw notFound('订阅映射不存在');
    let subscriptionAction = 'none';
    const warnings = [];
    if (deleteSubscription && mapping.subscriptionId) {
      try {
        await deleteSubscriptionForMapping(mapping);
        subscriptionAction = 'deleted';
      } catch (error) {
        const apiErr = normalizeError(error);
        warnings.push({ code: apiErr.code, message: '删除 Subdeck 订阅失败' });
        throw apiErr;
      }
    }
    await store.deleteMapping(panelId, emailKey);
    log('info', 'client mapping deleted', { panelId, subscriptionAction });
    return { deleted: true, panelId: panel.id, subscriptionAction, warnings };
  }

  async function resetClientTraffic(panelId, emailKey) {
    const panel = await requirePanel(panelId);
    ensurePanelNotUpdating(panelId);
    const cache = getPanelCache(panelId);
    const existing = cache?.snapshot?.clients?.find((item) => item.emailKey === emailKey);
    if (!existing) throw notFound('客户端不存在或尚无同步缓存，请先同步面板');
    const creds = await credentialsFor(panel);
    const client = clientFor(panel, creds);
    const flavor = await client.getFlavor();
    if (flavor !== 'v3') {
      throw new ApiError(422, 'unsupported', '旧版面板不支持单独重置客户端流量，请在 3x-ui 面板操作');
    }
    await client.resetClientTrafficV3(existing.email);
    let syncWarning = null;
    try {
      await syncPanel(panelId, { reason: 'client-reset' });
    } catch (error) {
      syncWarning = normalizeError(error).message;
    }
    log('info', 'client traffic reset', { panelId });
    return { reset: true, syncWarning };
  }

  // ---------- 节点（inbound）操作 ----------

  async function createNode(body) {
    if (!isPlainObject(body)) throw badRequest('请求体必须是对象');
    const panelId = typeof body.panelId === 'string' ? body.panelId : '';
    if (!panelId) throw validationError('缺少面板', [{ field: 'panelId', message: '请选择面板' }]);
    const panel = await requirePanel(panelId);
    ensurePanelNotUpdating(panelId);
    const payload = buildNodePayload(body.type, body);
    const creds = await credentialsFor(panel);
    const client = clientFor(panel, creds);
    const inbounds = await client.listInbounds();
    const newPort = Number(payload.port);
    const conflictNode = inbounds.find((inbound) => inbound.port === newPort);
    if (conflictNode && body.force !== true) {
      throw conflict('port_conflict', `端口 ${newPort} 已被节点「${conflictNode.remark || conflictNode.id}」占用`, {
        port: newPort,
        inboundId: conflictNode.id,
        remark: conflictNode.remark,
      });
    }
    await client.addInbound(payload);
    let syncWarning = null;
    let node = null;
    try {
      await syncPanel(panelId, { reason: 'node-create' });
      const fresh = getPanelCache(panelId)?.snapshot?.nodes || [];
      const created = fresh
        .filter((item) => item.port === newPort && item.remark === payload.remark)
        .sort((a, b) => b.inboundId - a.inboundId)[0];
      if (created) node = publicNode(panel, created);
    } catch (error) {
      syncWarning = normalizeError(error).message;
    }
    log('info', 'node created', { panelId, type: body.type, port: newPort });
    return { node, syncWarning };
  }

  async function updateNode(panelId, inboundId, body) {
    if (!isPlainObject(body)) throw badRequest('请求体必须是对象');
    const panel = await requirePanel(panelId);
    ensurePanelNotUpdating(panelId);
    const id = parseInboundId(inboundId);
    const creds = await credentialsFor(panel);
    const client = clientFor(panel, creds);
    const inbound = await client.getInbound(id);
    const payload = updateNodePayloadFromInput(inbound, body);
    if (body.port !== undefined && Number(body.port) !== inbound.port) {
      const inbounds = await client.listInbounds();
      const conflictNode = inbounds.find(
        (item) => item.id !== id && item.port === Number(body.port),
      );
      if (conflictNode && body.force !== true) {
        throw conflict('port_conflict', `端口 ${body.port} 已被节点「${conflictNode.remark || conflictNode.id}」占用`, {
          port: Number(body.port),
          inboundId: conflictNode.id,
          remark: conflictNode.remark,
        });
      }
    }
    await client.updateInbound(id, payload);
    let syncWarning = null;
    let node = null;
    try {
      await syncPanel(panelId, { reason: 'node-update' });
      const fresh = getPanelCache(panelId)?.snapshot?.nodes || [];
      const updated = fresh.find((item) => item.inboundId === id);
      if (updated) node = publicNode(panel, updated);
    } catch (error) {
      syncWarning = normalizeError(error).message;
    }
    log('info', 'node updated', { panelId, inboundId: id });
    return { node, syncWarning };
  }

  async function toggleNode(panelId, inboundId, body) {
    if (!isPlainObject(body) || typeof body.enable !== 'boolean') {
      throw validationError('启用状态无效', [{ field: 'enable', message: 'enable 必须是布尔值' }]);
    }
    const panel = await requirePanel(panelId);
    ensurePanelNotUpdating(panelId);
    const id = parseInboundId(inboundId);
    const creds = await credentialsFor(panel);
    const client = clientFor(panel, creds);
    await client.setInboundEnable(id, body.enable);
    let syncWarning = null;
    let node = null;
    try {
      await syncPanel(panelId, { reason: 'node-toggle' });
      const fresh = getPanelCache(panelId)?.snapshot?.nodes || [];
      const updated = fresh.find((item) => item.inboundId === id);
      if (updated) node = publicNode(panel, updated);
    } catch (error) {
      syncWarning = normalizeError(error).message;
    }
    log('info', 'node toggled', { panelId, inboundId: id, enable: body.enable });
    return { node, syncWarning };
  }

  async function deleteNode(panelId, inboundId, { force = false } = {}) {
    const panel = await requirePanel(panelId);
    ensurePanelNotUpdating(panelId);
    const id = parseInboundId(inboundId);
    const creds = await credentialsFor(panel);
    const client = clientFor(panel, creds);
    const inbound = await client.getInbound(id);
    const bound = new Set();
    for (const item of Array.isArray(inbound.settings?.clients) ? inbound.settings.clients : []) {
      if (item?.email) bound.add(String(item.email));
    }
    for (const stat of inbound.clientStats || []) {
      if (stat?.email && stat.enable !== false) bound.add(String(stat.email));
    }
    const affectedClients = [...bound].sort();
    if (affectedClients.length > 0 && !force) {
      throw conflict('node_in_use', '节点仍绑定客户端，请先解绑或确认强制删除', {
        affectedCount: affectedClients.length,
        affectedClients: affectedClients.slice(0, 20),
      });
    }
    await client.deleteInbound(id);
    let syncWarning = null;
    let warnings = [];
    try {
      const result = await syncPanel(panelId, { reason: 'node-delete' });
      warnings = result.warnings || [];
    } catch (error) {
      syncWarning = normalizeError(error).message;
    }
    log('info', 'node deleted', { panelId, inboundId: id, forced: Boolean(force) });
    return {
      deleted: true,
      forced: Boolean(force),
      affectedClientsBefore: affectedClients.length,
      syncWarning,
      warnings,
    };
  }

  // ---------- 查询 ----------

  async function listPanels() {
    const panels = await store.listPanels();
    const views = [];
    for (const panel of panels) {
      views.push(await getPanelView(panel));
    }
    return { items: views };
  }

  async function listClients(query = {}) {
    const panelFilter = typeof queryValue(query, 'panelId') === 'string' ? String(queryValue(query, 'panelId')) : '';
    const statusFilter = String(queryValue(query, 'status') || 'all').toLowerCase();
    const keyword = String(queryValue(query, 'q') || '').trim().toLowerCase();
    const panels = panelFilter ? [await requirePanel(panelFilter)] : await store.listPanels();
    const items = [];
    for (const panel of panels) {
      const cache = getPanelCache(panel.id);
      const snapshot = cache?.snapshot || emptySnapshot();
      const mappings = await store.listMappings(panel.id);
      const mappingMap = new Map(mappings.map((item) => [item.emailKey, item]));
      const seen = new Set();
      for (const client of snapshot.clients) {
        seen.add(client.emailKey);
        items.push(publicClient(panel, client, mappingMap.get(client.emailKey)));
      }
      for (const mapping of mappings) {
        if (seen.has(mapping.emailKey)) continue;
        items.push(orphanClientFromMapping(panel, mapping));
      }
    }
    const filtered = items.filter((item) => {
      if (statusFilter !== 'all' && item.syncStatus !== statusFilter) return false;
      if (!keyword) return true;
      const haystack = [
        item.email,
        item.panelName,
        item.mapping?.subscriptionName || '',
        ...(item.nodes || []).map((node) => node.remark || ''),
      ]
        .join(' ')
        .toLowerCase();
      return haystack.includes(keyword);
    });
    filtered.sort(
      (a, b) => a.panelName.localeCompare(b.panelName) || a.email.localeCompare(b.email),
    );
    return { items: filtered, total: filtered.length };
  }

  async function listNodes(query = {}) {
    const panelFilter = typeof queryValue(query, 'panelId') === 'string' ? String(queryValue(query, 'panelId')) : '';
    const keyword = String(queryValue(query, 'q') || '').trim().toLowerCase();
    const panels = panelFilter ? [await requirePanel(panelFilter)] : await store.listPanels();
    const items = [];
    for (const panel of panels) {
      const cache = getPanelCache(panel.id);
      const snapshot = cache?.snapshot || emptySnapshot();
      for (const node of snapshot.nodes) {
        if (keyword) {
          const haystack = [node.remark, node.tag, node.protocolLabel, String(node.port), panel.name]
            .join(' ')
            .toLowerCase();
          if (!haystack.includes(keyword)) continue;
        }
        items.push(publicNode(panel, node));
      }
    }
    items.sort(
      (a, b) =>
        a.panelName.localeCompare(b.panelName) || a.inboundId - b.inboundId,
    );
    return { items, total: items.length };
  }

  async function getMeta() {
    const listed = await store.listPanels();
    // 返工 R1（ST-12/SR-04、ST-01）：读路径惰性收尾过期更新状态（无人轮询 / 会话恢复时直接判超时）；
    // 面板已不存在的状态丢弃并清理持久化记录（不留幽灵锁）。收尾后重读面板列表以反映离线标记。
    const knownIds = new Set(listed.map((panel) => panel.id));
    let settled = false;
    for (const id of [...panelUpdates.keys()]) {
      if (!knownIds.has(id)) {
        panelUpdates.delete(id);
        void deletePanelUpdateRecord(id);
        continue;
      }
      const state = panelUpdates.get(id);
      if (isActivePanelUpdate(state) && isPanelUpdateExpired(state)) {
        await settleExpiredPanelUpdate(id);
        settled = true;
      }
    }
    const panels = settled ? await store.listPanels() : listed;
    let online = 0;
    let clientsTotal = 0;
    let clientsEnabled = 0;
    let synced = 0;
    let pending = 0;
    let orphaned = 0;
    let nodesTotal = 0;
    let vlessReality = 0;
    let hysteria2 = 0;
    let lastSyncAt = null;
    for (const panel of panels) {
      if (panel.lastStatus === PANEL_STATUS.ONLINE) online += 1;
      const cache = getPanelCache(panel.id);
      const snapshot = cache?.snapshot || emptySnapshot();
      const mappings = await store.listMappings(panel.id);
      const mappingMap = new Map(mappings.map((item) => [item.emailKey, item]));
      const seen = new Set();
      clientsTotal += snapshot.clients.length;
      for (const client of snapshot.clients) {
        seen.add(client.emailKey);
        if (client.enable !== false) clientsEnabled += 1;
        const status = computeSyncStatus(client, mappingMap.get(client.emailKey), panel);
        if (status === SYNC_STATUS.SYNCED) synced += 1;
        else if (status === SYNC_STATUS.PENDING) pending += 1;
      }
      for (const mapping of mappings) {
        if (!seen.has(mapping.emailKey) || mapping.status === SYNC_STATUS.ORPHANED) orphaned += 1;
      }
      nodesTotal += snapshot.stats.nodeCount || 0;
      vlessReality += snapshot.stats.vlessReality || 0;
      hysteria2 += snapshot.stats.hysteria2 || 0;
      const panelSync = panel.lastSyncAt || cache?.fetchedAt || null;
      if (panelSync && (!lastSyncAt || panelSync > lastSyncAt)) lastSyncAt = panelSync;
    }
    return {
      plugin: { id: PLUGIN_ID, version: PLUGIN_VERSION },
      config: {
        credentialKeySet: Boolean(config.credentialKey),
        syncInterval: config.syncInterval,
        defaultTimeoutMs: config.defaultTimeoutMs,
        offlineClientPolicy: config.offlineClientPolicy,
        autoCreateSubscription: config.autoCreateSubscription,
      },
      panels: { total: panels.length, online },
      clients: {
        total: clientsTotal,
        enabled: clientsEnabled,
        synced,
        pending,
        orphaned,
      },
      nodes: {
        total: nodesTotal,
        vlessReality,
        hysteria2,
      },
      lastSyncAt,
      subscriptionContentWritable: SUBSCRIPTION_CONTENT_WRITABLE,
      limitation: '',
      panelUpdates: [...panelUpdates.values()].map((state) => publicUpdateState(state)).filter(Boolean),
    };
  }

  // ---------- API 路由 ----------

  async function route(method, parts, query, body) {
    if (parts.length === 0) throw notFound('接口不存在');
    if (parts[0] === 'meta' && parts.length === 1 && method === 'GET') {
      return getMeta();
    }
    if (parts[0] === 'panels') {
      if (parts.length === 1 && method === 'GET') return listPanels();
      if (parts.length === 1 && method === 'POST') return createPanel(body);
      if (parts.length === 2 && method === 'PUT') return updatePanel(parts[1], body);
      if (parts.length === 2 && method === 'DELETE') return deletePanel(parts[1]);
      if (parts.length === 3 && parts[2] === 'test' && method === 'POST') return testPanel(parts[1]);
      if (parts.length === 3 && parts[2] === 'sync' && method === 'POST') {
        return syncPanel(parts[1], { reason: 'manual' });
      }
      // 面板更新（0.5.0）：只读检查 / 触发（确认后） / 状态轮询（AC-01～AC-04）
      if (parts.length === 4 && parts[2] === 'update' && parts[3] === 'check' && method === 'POST') {
        return checkPanelUpdate(parts[1]);
      }
      if (parts.length === 4 && parts[2] === 'update' && parts[3] === 'start' && method === 'POST') {
        return startPanelUpdate(parts[1]);
      }
      if (parts.length === 4 && parts[2] === 'update' && parts[3] === 'status' && method === 'GET') {
        return getPanelUpdateStatus(parts[1]);
      }
    }
    if (parts[0] === 'sync' && parts.length === 1 && method === 'POST') {
      return syncAll({ reason: 'manual' });
    }
    if (parts[0] === 'clients') {
      if (parts.length === 1 && method === 'GET') return listClients(query);
      if (parts.length === 1 && method === 'POST') return createClient(body);
      if (parts.length === 3 && method === 'PUT') {
        return updateClient(parts[1], parts[2], body);
      }
      if (parts.length === 3 && method === 'DELETE') {
        return deleteClient(parts[1], parts[2], {
          deleteSubscription: queryBool(query, 'deleteSubscription') || body.deleteSubscription === true,
        });
      }
      if (parts.length === 4 && parts[3] === 'subscribe' && method === 'POST') {
        return subscribeClient(parts[1], parts[2], body);
      }
      if (parts.length === 4 && parts[3] === 'reset-traffic' && method === 'POST') {
        return resetClientTraffic(parts[1], parts[2]);
      }
      if (parts.length === 4 && parts[3] === 'mapping' && method === 'DELETE') {
        return deleteClientMapping(parts[1], parts[2], {
          deleteSubscription: queryBool(query, 'deleteSubscription') || body.deleteSubscription === true,
        });
      }
    }
    if (parts[0] === 'nodes') {
      if (parts.length === 1 && method === 'GET') return listNodes(query);
      if (parts.length === 1 && method === 'POST') return createNode(body);
      if (parts.length === 3 && method === 'PUT') return updateNode(parts[1], parts[2], body);
      if (parts.length === 4 && parts[3] === 'toggle' && method === 'POST') {
        return toggleNode(parts[1], parts[2], body);
      }
      if (parts.length === 3 && method === 'DELETE') {
        return deleteNode(parts[1], parts[2], {
          force: queryBool(query, 'force') || body.force === true,
        });
      }
    }
    throw notFound('接口不存在');
  }

  async function handleApi(request) {
    try {
      const method = String(request?.method || 'GET').toUpperCase();
      const parts = parsePath(request?.path || '/');
      const query = isPlainObject(request?.query) ? request.query : {};
      const body =
        method === 'GET' || method === 'HEAD' ? {} : parseRequestBody(request);
      const data = await route(method, parts, query, body);
      return { status: 200, contentType: 'application/json', body: JSON.stringify(data) };
    } catch (error) {
      const apiErr = normalizeError(error);
      const payload = errorBody(apiErr);
      return {
        status: payload.status,
        contentType: 'application/json',
        body: JSON.stringify({ error: payload.error }),
      };
    }
  }

  return {
    activate,
    deactivate,
    configChanged,
    handleApi,
    // 供测试直接调用
    _internals: { store, syncPanel, syncAll, createXuiClient },
  };
}

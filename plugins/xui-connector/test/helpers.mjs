/* 测试替身：内存 Host API（忠实宿主 4.26.0 契约）+ 模拟 3x-ui 面板 HTTP 后端（含订阅内容端点）。 */
import assert from 'node:assert/strict';
import crypto from 'node:crypto';

export function hostError(code, message) {
  const error = new Error(message);
  error.code = code;
  return error;
}

function isPlainObject(value) {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

/* 与宿主 host-subscriptions.ts / host-input.ts / input.ts 一致的常量与校验。 */
export const CONTENT_FIELDS = new Set([
  'source',
  'url',
  'content',
  'mergeSources',
  'ua',
  'subUserinfo',
  'process',
  'noCache',
  'noFlow',
]);
export const METADATA_FIELDS = new Set(['displayName', 'remark', 'tag', 'enabled']);
const CREATE_FIELDS = new Set([
  'name',
  'displayName',
  'remark',
  'tag',
  'enabled',
  'source',
  'url',
  'content',
  'mergeSources',
  'ua',
  'subUserinfo',
  'noCache',
  'noFlow',
  'process',
]);
const UPDATE_FIELDS = new Set([...CREATE_FIELDS].filter((key) => key !== 'name'));
const DEF_FIELDS = [
  'source',
  'mergeSources',
  'url',
  'content',
  'ua',
  'subUserinfo',
  'noCache',
  'noFlow',
  'process',
  'displayName',
  'remark',
  'tag',
];
const CONTROL_PATTERN = /[\u0000-\u001f\u007f]/;
const CONTENT_CONTROL_PATTERN = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/;
const REVISION_PATTERN = /^[A-Za-z0-9_-]{1,64}$/;
const SUB_ID_PATTERN = /^sub_[A-Za-z0-9_-]{43}$/;
const SUB_ID_PATTERN_RE = SUB_ID_PATTERN;
const CONTENT_MAX = 4 * 1024 * 1024;

function randomSubId() {
  return `sub_${crypto.randomBytes(32).toString('base64url')}`;
}

function randomRevision() {
  return `rev_${crypto.randomBytes(32).toString('base64url')}`;
}

/** 与宿主 sanitizeSubscriptionProjection 一致的严格 15 字段投影（绝不返回 url/content 等）。 */
function publicSub(item) {
  const urlLines = String(item.url || '')
    .split('\n')
    .map((line) => line.trim())
    .filter(Boolean);
  let host = '';
  if (urlLines.length > 0) {
    try {
      host = new URL(urlLines[0]).hostname.toLowerCase().replace(/\.$/, '');
    } catch {
      host = '';
    }
  }
  return {
    id: item.id,
    name: item.name,
    displayName: String(item.displayName || ''),
    remark: String(item.remark || ''),
    tag: Array.isArray(item.tag) ? item.tag.map((entry) => String(entry)) : [],
    enabled: item.enabled === true,
    source: item.source === 'local' ? 'local' : 'remote',
    mergeSources: ['localFirst', 'remoteFirst'].includes(item.mergeSources) ? item.mergeSources : '',
    host,
    urlCount: urlLines.length,
    processCount: Array.isArray(item.process) ? item.process.length : 0,
    noCache: item.noCache === true,
    noFlow: item.noFlow === true,
    revision: String(item.revision || ''),
    updatedAt: typeof item.updatedAt === 'string' ? item.updatedAt : null,
  };
}

function fieldFail(field, message) {
  const error = hostError('invalid_params', '参数不合法');
  error.extra = { fieldErrors: [{ path: `input.${field}`, message }] };
  throw error;
}

/*
 * url 形态校验（忠实宿主 input.ts assertSubscriptionUrls + net-guard 主要形态）：
 * 总长 ≤64 KiB、单行 ≤2048、仅 http/https、禁 userinfo、必须有主机名；
 * 本地域名（localhost / *.localhost / *.local / *.internal / *.lan，去尾点归一化）与
 * IP 字面量的私网 / 回环 / 链路本地 / CGNAT / 组播 / 广播 / 保留段拒绝（IPv6 覆盖回环 /
 * 链路本地 / ULA fc00::/7 / 未指定 / 内嵌私网的 mapped 主要形态）。
 */
const URL_LOCAL_SUFFIXES = ['.localhost', '.local', '.internal', '.lan'];

function isLocalIpv4(host) {
  const parts = host.split('.');
  if (parts.length !== 4 || parts.some((part) => part === '' || part.length > 3)) return false;
  const octets = parts.map((part) => (/^\d{1,3}$/.test(part) ? Number(part) : -1));
  if (octets.some((value) => value < 0 || value > 255)) return false;
  const [a, b] = octets;
  if (a === 0 || a === 10 || a === 127) return true; // 未指定 / 私网 / 回环
  if (a === 169 && b === 254) return true; // 链路本地
  if (a === 172 && b >= 16 && b <= 31) return true;
  if (a === 192 && b === 168) return true;
  if (a === 100 && b >= 64 && b <= 127) return true; // CGNAT
  if (a >= 224) return true; // 组播 / 保留 / 广播
  if (a === 192 && b === 0 && octets[2] === 2) return true; // 192.0.2.0/24 文档段
  if (a === 198 && b === 51 && octets[2] === 100) return true; // 198.51.100.0/24
  if (a === 203 && b === 0 && octets[2] === 113) return true; // 203.0.113.0/24
  return false;
}

function isLocalIpv6(host) {
  const value = host.toLowerCase();
  if (value === '::' || value === '::1') return true;
  if (/^f[cd][0-9a-f]{2}:/.test(value)) return true; // ULA fc00::/7
  if (/^fe[89ab][0-9a-f]:/.test(value)) return true; // 链路本地 fe80::/10
  const mapped = /^::ffff:(\d{1,3}(?:\.\d{1,3}){3})$/.exec(value);
  if (mapped) return isLocalIpv4(mapped[1]);
  return false;
}

// 宿主 URL_CONTROL_PATTERN（input.ts:14）：换行归一（\r\n 与单独 \r → \n）后，禁止其余控制字符
//（含 \t 与单独 \r；Node `new URL` 会把控制字符百分号编码，必须在解析前对原始文本检查）。
const URL_CONTROL_PATTERN = /[\u0000-\u0009\u000b-\u001f\u007f]/; // eslint-disable-line no-control-regex

function assertSubscriptionUrls(url) {
  const text = typeof url === 'string' ? url : '';
  if (Buffer.byteLength(text, 'utf8') > 64 * 1024) fieldFail('url', '地址总长超限');
  const normalized = text.replace(/\r\n?/g, '\n');
  if (URL_CONTROL_PATTERN.test(normalized)) fieldFail('url', '不能包含控制字符');
  for (const line of normalized.split('\n')) {
    if (line.length > 2048) fieldFail('url', '单行地址过长');
    const trimmed = line.trim();
    if (!trimmed) continue;
    let parsed;
    try {
      parsed = new URL(trimmed);
    } catch {
      fieldFail('url', '地址格式无效');
    }
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
      fieldFail('url', '地址仅支持 http/https');
    }
    if (parsed.username || parsed.password) fieldFail('url', '地址不能包含账号密码');
    if (!parsed.hostname) fieldFail('url', '地址必须有主机名');
    const host = parsed.hostname.toLowerCase().replace(/\.$/, '');
    if (host === 'localhost' || URL_LOCAL_SUFFIXES.some((suffix) => host.endsWith(suffix))) {
      fieldFail('url', '地址指向本地网络');
    }
    if (/^\d{1,3}(\.\d{1,3}){3}$/.test(host) && isLocalIpv4(host)) {
      fieldFail('url', '地址指向内网地址');
    }
    if (host.startsWith('[') && host.endsWith(']') && isLocalIpv6(host.slice(1, -1))) {
      fieldFail('url', '地址指向内网地址');
    }
  }
}

/** 与宿主 validateSubscriptionState 一致的最终有效状态校验。 */
function validateEffectiveState({ source, mergeSources, url, content }) {
  if (mergeSources && source === 'local') fieldFail('mergeSources', '本地内容模式不能配置合并来源');
  if (url) assertSubscriptionUrls(url);
  if (content) {
    if (content.length > CONTENT_MAX) fieldFail('content', `不能超过 ${CONTENT_MAX} 个字符`);
    if (Buffer.byteLength(content, 'utf8') > CONTENT_MAX) fieldFail('content', '内容不能超过 4 MiB');
    if (CONTENT_CONTROL_PATTERN.test(content)) fieldFail('content', '不能包含控制字符');
  }
  if (mergeSources) {
    if (!url) fieldFail('url', '合并来源必须填写订阅地址');
    if (!content.trim()) fieldFail('content', '合并来源必须填写本地内容');
    return;
  }
  if (source === 'remote' && !url) fieldFail('url', '远程订阅必须填写订阅地址');
}

function normalizeName(value) {
  const name = typeof value === 'string' ? value.trim() : '';
  if (!name || name.length > 128 || name.includes('/') || CONTROL_PATTERN.test(name)) {
    fieldFail('name', '订阅名称需为 1–128 字符且不含 / 或控制字符');
  }
  return name;
}

/** 字段级权限矩阵（宿主权威校验，先于参数校验执行）。 */
function subscriptionMethodAllowed(perms, method, input) {
  const keys = isPlainObject(input) ? Object.keys(input) : [];
  const hasContent = keys.some((key) => CONTENT_FIELDS.has(key));
  const hasMetadata = keys.some((key) => METADATA_FIELDS.has(key));
  const has = (token) => perms.hostApi.includes(token);
  if (method === 'subscriptions.create') {
    if (!has('subscriptions.write')) return false;
    return !hasContent || has('subscriptions.content.write');
  }
  if (method === 'subscriptions.update') {
    if (hasContent && hasMetadata) {
      return has('subscriptions.write') && has('subscriptions.content.write');
    }
    if (hasContent) return has('subscriptions.content.write');
    return has('subscriptions.write');
  }
  return has('subscriptions.write');
}

export const PLUGIN_PERMISSIONS = {
  hostApi: [
    'config.read',
    'storage.kv',
    'http.request',
    'subscriptions.read',
    'subscriptions.write',
    'subscriptions.content.write',
    'log.write',
  ],
};

export function createFakeHost({
  config = {},
  httpHandler = null,
  permissions = PLUGIN_PERMISSIONS,
  failSubscriptionMethods = null,
} = {}) {
  const perms = isPlainObject(permissions) ? permissions : PLUGIN_PERMISSIONS;
  // 注入通道：值可为 true（engine_unavailable）、错误码字符串、或 (调用序号) => code|false（一次性注入）。
  const failCounters = new Map();
  function failCodeOf(method) {
    const rule = failSubscriptionMethods?.[method];
    if (!rule) return false;
    if (typeof rule === 'function') {
      const count = (failCounters.get(method) || 0) + 1;
      failCounters.set(method, count);
      return rule(count) || false;
    }
    return rule === true ? 'engine_unavailable' : String(rule);
  }
  const state = {
    config: {
      credentialKey: 'test-credential-key',
      syncInterval: 'off',
      defaultTimeoutMs: 3000,
      offlineClientPolicy: 'disable',
      autoCreateSubscription: true,
      ...config,
    },
    kv: new Map(),
    logs: [],
    subscriptions: [],
    subCalls: [],
    cacheClears: [],
    httpCalls: [],
    httpHandler,
  };

  function validateKey(key) {
    if (typeof key !== 'string' || !/^[a-zA-Z0-9._:-]{1,128}$/.test(key)) {
      throw hostError('invalid_params', '存储键格式无效');
    }
  }

  const host = {
    config: {
      async get() {
        return { ...state.config };
      },
    },
    storage: {
      kv: {
        async get(key) {
          validateKey(key);
          return state.kv.has(key) ? structuredClone(state.kv.get(key)) : null;
        },
        async set(key, value) {
          validateKey(key);
          const text = JSON.stringify(value);
          if (Buffer.byteLength(text, 'utf8') > 64 * 1024) {
            throw hostError('invalid_params', '存储值超过 64 KiB 上限');
          }
          state.kv.set(key, structuredClone(value));
          return { ok: true };
        },
        async delete(key) {
          validateKey(key);
          return { deleted: state.kv.delete(key) };
        },
        async list(prefix) {
          const keys = [...state.kv.keys()]
            .filter((key) => (prefix ? key.startsWith(prefix) : true))
            .sort();
          return { keys };
        },
      },
    },
    http: {
      async request(req) {
        state.httpCalls.push(structuredClone(req));
        if (typeof state.httpHandler === 'function') return state.httpHandler(req);
        throw hostError('network_denied', '未配置 http 处理器');
      },
    },
    subscriptions: {
      async list() {
        if (!perms.hostApi.includes('subscriptions.read')) throw hostError('permission_denied', '缺少权限');
        if (failSubscriptionMethods?.list) throw hostError('engine_unavailable', '订阅引擎不可用');
        return { items: state.subscriptions.map(publicSub) };
      },
      async get(id) {
        if (!perms.hostApi.includes('subscriptions.read')) throw hostError('permission_denied', '缺少权限');
        if (failSubscriptionMethods?.get) throw hostError('engine_unavailable', '订阅引擎不可用');
        if (typeof id !== 'string' || !SUB_ID_PATTERN.test(id)) {
          throw hostError('invalid_params', '订阅 ID 无效');
        }
        const item = state.subscriptions.find((sub) => sub.id === id);
        if (!item) throw hostError('not_found', '订阅不存在');
        return publicSub(item);
      },
      async create(input) {
        // 权限先于参数校验（宿主权威顺序）。
        if (!subscriptionMethodAllowed(perms, 'subscriptions.create', input)) {
          throw hostError('permission_denied', '缺少所需宿主权限');
        }
        const createFail = failCodeOf('create');
        if (createFail) throw hostError(createFail, '订阅操作失败');
        state.subCalls.push({ method: 'create', input: structuredClone(input) });
        if (!isPlainObject(input)) throw hostError('invalid_params', '参数必须是对象');
        for (const key of Object.keys(input)) {
          if (!CREATE_FIELDS.has(key)) {
            throw hostError('invalid_params', '包含不支持的字段');
          }
        }
        const name = normalizeName(input.name);
        const payload = {
          source: input.source === 'local' ? 'local' : 'remote',
          mergeSources: input.mergeSources || '',
          url: typeof input.url === 'string' ? input.url : '',
          content: typeof input.content === 'string' ? input.content : '',
        };
        validateEffectiveState(payload);
        if (state.subscriptions.some((sub) => sub.name === name)) {
          throw hostError('already_exists', '订阅名称已存在');
        }
        const item = {
          id: randomSubId(),
          name,
          displayName: typeof input.displayName === 'string' ? input.displayName : '',
          remark: typeof input.remark === 'string' ? input.remark : '',
          tag: Array.isArray(input.tag) ? input.tag.map((entry) => String(entry)) : [],
          enabled: input.enabled !== false,
          ...payload,
          ua: typeof input.ua === 'string' ? input.ua : '',
          subUserinfo: typeof input.subUserinfo === 'string' ? input.subUserinfo : '',
          noCache: input.noCache === true,
          noFlow: input.noFlow === true,
          process: Array.isArray(input.process) ? input.process : [],
          revision: randomRevision(),
          updatedAt: new Date().toISOString(),
          gen: 1,
        };
        state.subscriptions.push(item);
        return publicSub(item);
      },
      async update(id, input, expectedRevision) {
        if (!subscriptionMethodAllowed(perms, 'subscriptions.update', input)) {
          throw hostError('permission_denied', '缺少所需宿主权限');
        }
        const updateFail = failCodeOf('update');
        if (updateFail) throw hostError(updateFail, '订阅操作失败');
        state.subCalls.push({
          method: 'update',
          id,
          input: structuredClone(input),
          expectedRevision: structuredClone(expectedRevision),
        });
        if (typeof id !== 'string' || !SUB_ID_PATTERN.test(id)) {
          throw hostError('invalid_params', '订阅 ID 无效');
        }
        // 宿主契约：expectedRevision 必须是字符串且格式合法。
        if (typeof expectedRevision !== 'string' || !REVISION_PATTERN.test(expectedRevision)) {
          throw hostError('invalid_params', 'expectedRevision 无效');
        }
        const item = state.subscriptions.find((sub) => sub.id === id);
        if (!item) throw hostError('not_found', '订阅不存在');
        if (item.revision !== expectedRevision) throw hostError('revision_conflict', '数据已被修改，请重试');
        if (!isPlainObject(input)) throw hostError('invalid_params', '参数必须是对象');
        // 订阅名称不可变：即使同值也拒绝。
        if (Object.hasOwn(input, 'name')) {
          const error = hostError('invalid_params', '包含不支持的字段');
          error.extra = { fieldErrors: [{ path: 'input.name', message: '订阅名称不可变' }] };
          throw error;
        }
        for (const key of Object.keys(input)) {
          if (!UPDATE_FIELDS.has(key)) throw hostError('invalid_params', '包含不支持的字段');
        }
        if (Object.keys(input).length === 0) {
          throw hostError('invalid_params', '至少提供一个可更新字段');
        }
        const effective = {
          source: input.source !== undefined
            ? (input.source === 'local' ? 'local' : 'remote')
            : (item.source === 'local' ? 'local' : 'remote'),
          mergeSources: input.mergeSources !== undefined ? input.mergeSources : item.mergeSources,
          url: input.url !== undefined ? input.url : item.url,
          content: input.content !== undefined ? input.content : item.content,
        };
        validateEffectiveState(effective);
        // 同值更新幂等：不推进 revision/updatedAt。
        const changedDef = DEF_FIELDS.some(
          (key) => input[key] !== undefined && JSON.stringify(input[key]) !== JSON.stringify(item[key]),
        );
        const enabledChanged = input.enabled !== undefined && input.enabled !== item.enabled;
        if (changedDef) {
          for (const key of DEF_FIELDS) {
            if (input[key] !== undefined) item[key] = structuredClone(input[key]);
          }
        }
        if (enabledChanged) item.enabled = input.enabled;
        if (changedDef || enabledChanged) {
          item.revision = randomRevision();
          item.updatedAt = new Date().toISOString();
        }
        return publicSub(item);
      },
      async delete(id, expectedRevision) {
        if (!perms.hostApi.includes('subscriptions.write')) throw hostError('permission_denied', '缺少权限');
        state.subCalls.push({ method: 'delete', id, expectedRevision: structuredClone(expectedRevision) });
        if (typeof expectedRevision !== 'string' || !REVISION_PATTERN.test(expectedRevision)) {
          throw hostError('invalid_params', 'expectedRevision 无效');
        }
        const index = state.subscriptions.findIndex((sub) => sub.id === id);
        if (index < 0) throw hostError('not_found', '订阅不存在');
        if (state.subscriptions[index].revision !== expectedRevision) {
          throw hostError('revision_conflict', '数据已被修改，请重试');
        }
        state.subscriptions.splice(index, 1);
        return { deleted: true, id };
      },
      async triggerSync(id) {
        // 忠实宿主 host-port.ts triggerSync：权限先于参数；id 形态校验（sub_+43 位 base64url）；
        // 订阅不存在 → not_found；成功 = 清引用内容快照 → {ok:true,id,synced:true}（不抓取远程地址）。
        if (!perms.hostApi.includes('subscriptions.write')) throw hostError('permission_denied', '缺少权限');
        state.subCalls.push({ method: 'triggerSync', id: structuredClone(id), input: { id: structuredClone(id) } });
        if (typeof id !== 'string' || !SUB_ID_PATTERN_RE.test(id)) {
          throw hostError('invalid_params', '订阅 ID 无效');
        }
        const failCode = failCodeOf('triggerSync');
        if (failCode) throw hostError(failCode, '订阅刷新请求失败');
        const item = state.subscriptions.find((sub) => sub.id === id);
        if (!item) throw hostError('not_found', '订阅不存在');
        state.cacheClears.push({ id, at: new Date().toISOString() });
        return { ok: true, id, synced: true };
      },
    },
    log: {
      async write(entry) {
        state.logs.push(structuredClone(entry));
        return { ok: true };
      },
    },
  };

  return { host, state };
}

let idCounter = 1;
function newId() {
  const value = idCounter;
  idCounter += 1;
  return value;
}

function randomSub() {
  return `sub${Math.random().toString(36).slice(2, 12)}`;
}

function clone(value) {
  return structuredClone(value);
}

export function createXuiBackend({
  baseUrl = 'https://panel.test:2053',
  flavor = 'v3',
  apiToken = 'token-abc',
  username = 'admin',
  password = 'pass-123',
  version = '2.6.0',
  subPath = '/sub',
  subscriptionMode = 'ok',
  subscriptionBody = null,
  // 订阅内容端点所在 base（忠实还原「面板端口 / 订阅端口分离」的面板）：
  // 未设置时与面板 base 相同；设置时面板 base 下的 /sub/ 返回 404，仅 subscriptionBaseUrl 下的 /sub/ 提供内容。
  subscriptionBaseUrl = null,
  // 面板更新（0.5.0）：getPanelUpdateInfo 的当前/最新版本；latestVersion 缺省与 version 相同（视为已是最新）。
  latestVersion = null,
} = {}) {
  const subBase = subscriptionBaseUrl || baseUrl;
  const isRead = (req) => ['GET', 'HEAD'].includes(String(req.method || 'GET').toUpperCase());
  const inbounds = [];
  const stats = new Map(); // `${inboundId}:${email}` -> {up, down}
  let nextInboundId = 1;
  const calls = [];
  const subRequests = [];
  let subMode = subscriptionMode;
  const subBodyOverrides = new Map();
  // ---- 面板更新替身状态（忠实 3.11.0 假设形态，RE-2 抓取后回填）----
  let panelVersion = version;
  let updateInfoCurrent = version;
  let updateInfoLatest = latestVersion || version;
  let updateInfoMode = 'ok'; // ok | timeout | rate | unauthorized | unsupported | panel_error
  let updateInfoOverridden = false; // setUpdateInfo 显式设置后，重启切版不再联动 currentVersion
  let updateTriggerMode = 'ok'; // ok | timeout | unauthorized | unsupported | panel_error | restart
  const updatePanelCalls = [];
  let updateStatusMode = 'idle'; // idle | running | failed | done | lost | unavailable | zero | custom
  let updateStatusMessage = '';
  let updateStatusObject = null; // custom 模式的原始 obj（RE-2 真实形态）
  let restartUntil = 0;
  let restartPendingVersion = null;
  // 确定性控制（优先于时间窗口）：'down' → server/status 503；'ok' + pendingVersion → 恢复并切版本。
  let serverStatusOverride = null;
  let serverStatusPendingVersion = null;
  let serverStatusVersionText = null; // 非 null 时 /server/status 原样返回该 panelVersion（SR-N01 白名单负例）
  // 闸门（并发/在途用例）：非 null 时对应端点在响应前先 await 该 Promise；resolve 由测试控制。
  let updateTriggerGate = null;
  let serverStatusGate = null;

  function settingsOf(inbound) {
    return typeof inbound.settings === 'string' ? JSON.parse(inbound.settings) : inbound.settings;
  }

  function setSettings(inbound, settings) {
    inbound.settings = flavor === 'v3' ? settings : JSON.stringify(settings);
  }

  function clientsOf(inbound) {
    const settings = settingsOf(inbound);
    if (!Array.isArray(settings.clients)) settings.clients = [];
    return settings.clients;
  }

  function allClientEmails() {
    const emails = new Set();
    for (const inbound of inbounds) {
      for (const client of clientsOf(inbound)) {
        if (client.email) emails.add(client.email);
      }
    }
    return emails;
  }

  function findClientConfig(email) {
    for (const inbound of inbounds) {
      const found = clientsOf(inbound).find((client) => client.email === email);
      if (found) return clone(found);
    }
    return null;
  }

  function ensureClientDefaults(client) {
    const next = { ...client };
    if (!next.subId) next.subId = randomSub();
    if (!next.id && !next.password && !next.auth) {
      next.id = `uuid-${newId()}`;
    }
    if (next.enable === undefined) next.enable = true;
    return next;
  }

  function buildInboundView(inbound) {
    const settings = settingsOf(inbound);
    const clients = Array.isArray(settings.clients) ? settings.clients : [];
    const clientStats = clients.map((client) => {
      const stat = stats.get(`${inbound.id}:${client.email}`) || { up: 0, down: 0 };
      return {
        email: client.email,
        enable: client.enable !== false,
        up: stat.up,
        down: stat.down,
        total: client.totalGB || 0,
        expiryTime: client.expiryTime || 0,
        subId: client.subId || '',
        inboundId: inbound.id,
        reset: client.reset || 0,
        resetDay: client.resetDay || 0,
        resetMax: client.resetMax || 0,
        resetWeekday: client.resetWeekday || 0,
        uuid: client.id || '',
      };
    });
    return {
      id: inbound.id,
      remark: inbound.remark,
      tag: inbound.tag || '',
      protocol: inbound.protocol,
      port: inbound.port,
      enable: inbound.enable,
      listen: inbound.listen || '',
      up: 0,
      down: 0,
      total: 0,
      expiryTime: 0,
      settings: flavor === 'v3' ? clone(settings) : JSON.stringify(settings),
      streamSettings:
        flavor === 'v3' ? clone(inbound.streamSettings || {}) : JSON.stringify(inbound.streamSettings || {}),
      sniffing: flavor === 'v3' ? clone(inbound.sniffing || {}) : JSON.stringify(inbound.sniffing || {}),
      clientStats,
    };
  }

  function authCheck(req) {
    const headers = req.headers || {};
    const authorization = headers.authorization || headers.Authorization || '';
    if (authorization === `Bearer ${apiToken}`) return { ok: true, mode: 'token' };
    const cookie = headers.cookie || headers.Cookie || '';
    if (cookie.includes('3x-ui=session-abc')) {
      const unsafe = !['GET', 'HEAD'].includes(String(req.method || 'GET').toUpperCase());
      if (flavor === 'v3' && unsafe) {
        const csrf = headers['x-csrf-token'] || '';
        if (csrf !== 'csrf-xyz') return { ok: false, status: 403, msg: 'csrf token mismatch' };
      }
      return { ok: true, mode: 'cookie' };
    }
    return { ok: false, status: 401, msg: 'unauthorized' };
  }

  function json(status, payload) {
    return { status, headers: { 'content-type': 'application/json' }, body: JSON.stringify(payload) };
  }

  function text(status, body, headers = {}) {
    return { status, headers: { 'content-type': 'text/plain', ...headers }, body };
  }

  function success(obj = null) {
    return json(200, { success: true, msg: '', obj });
  }

  function failure(msg, status = 200) {
    return json(status, { success: false, msg, obj: null });
  }

  function parseBody(req) {
    if (!req.body) return {};
    return JSON.parse(req.body);
  }

  function normalizeInboundInput(body) {
    const settings =
      typeof body.settings === 'string' ? JSON.parse(body.settings || '{}') : body.settings || {};
    const streamSettings =
      typeof body.streamSettings === 'string'
        ? JSON.parse(body.streamSettings || '{}')
        : body.streamSettings || {};
    const sniffing =
      typeof body.sniffing === 'string' ? JSON.parse(body.sniffing || '{}') : body.sniffing || {};
    if (!Array.isArray(settings.clients)) settings.clients = [];
    return {
      remark: String(body.remark || ''),
      tag: String(body.tag || ''),
      protocol: String(body.protocol || 'vless').toLowerCase(),
      port: Number(body.port) || 0,
      enable: body.enable !== false,
      listen: String(body.listen || ''),
      settings,
      streamSettings,
      sniffing,
    };
  }

  /** 面板订阅内容端点：按 sub_id 返回节点链接列表（默认内容为虚构 example.com 链接）。 */
  function defaultSubBody(email) {
    const lines = [];
    for (const inbound of inbounds) {
      const client = clientsOf(inbound).find((item) => item.email === email);
      if (!client) continue;
      lines.push(
        `vless://${client.id || 'uuid'}@www.example.com:${inbound.port}?type=tcp&security=reality&fp=chrome#${encodeURIComponent(
          `${inbound.remark}-${email}`,
        )}`,
      );
    }
    return lines.join('\n');
  }

  function handleSubscription(req, path) {
    const prefix = `${subPath}/`;
    if (!path.startsWith(prefix)) return null;
    const subId = path.slice(prefix.length);
    let email = '';
    for (const inbound of inbounds) {
      const found = clientsOf(inbound).find((client) => client.subId === subId);
      if (found) {
        email = found.email;
        break;
      }
    }
    if (!email) return text(404, 'not found');
    if (subMode === 'status') return text(503, 'service unavailable');
    if (subMode === 'unauthorized') return text(401, 'unauthorized');
    if (subMode === 'html') {
      return text(200, '<!DOCTYPE html><html><body><h1>error</h1></body></html>');
    }
    if (subMode === 'json') {
      return text(200, JSON.stringify({ success: false, msg: 'panel api error' }));
    }
    if (subMode === 'control') return text(200, `vless://a@www.example.com:443#x\n\t\b`);
    const override = subBodyOverrides.get(email);
    const body = typeof override === 'string' ? override : defaultSubBody(email);
    return text(200, body);
  }

  async function handle(req) {
    calls.push(clone(req));
    const method = String(req.method || 'GET').toUpperCase();
    if (!req.url.startsWith(baseUrl)) {
      // 端口分离的面板：订阅内容只在 subscriptionBaseUrl 下提供
      if (
        subscriptionBaseUrl
        && req.url.startsWith(`${subBase}${subPath}/`)
        && isRead(req)
      ) {
        const result = handleSubscription(req, req.url.slice(subBase.length).split('?')[0]);
        return result || text(404, 'not found');
      }
      return text(404, 'wrong base');
    }
    const path = req.url.slice(baseUrl.length).split('?')[0];
    const segments = path.split('/').filter(Boolean).map((item) => decodeURIComponent(item));

    if (path.startsWith(`${subPath}/`) && isRead(req)) {
      // 面板端口不提供订阅内容（端口分离时与生产一致返回 404）
      if (subscriptionBaseUrl) return text(404, 'not found');
      const result = handleSubscription(req, path);
      return result || text(404, 'not found');
    }

    if (path === '/login' && method === 'POST') {
      const body = parseBody(req);
      if (body.username === username && body.password === password) {
        return json(
          200,
          { success: true, msg: '', obj: null },
        );
      }
      return failure('Wrong username or password');
    }
    if (path === '/csrftoken' || path === '/csrf-token') {
      return json(200, { success: true, msg: '', obj: 'csrf-xyz' });
    }
    // 注入 set-cookie 需要单独处理 /login 响应头
    if (path === '/login' && method === 'POST') return failure('unreachable');

    // 上面的 login 分支需要用带 set-cookie 的响应
    if (path === '/login') {
      return text(404, 'not found');
    }

    if (segments[0] === 'panel' && segments[1] === 'api') {
      const auth = authCheck(req);
      if (!auth.ok) {
        if (auth.status === 403 && auth.msg.includes('csrf')) return failure(auth.msg);
        return json(auth.status, { success: false, msg: auth.msg, obj: null });
      }
      const rest = segments.slice(2);
      if (rest[0] === 'server' && rest[1] === 'status' && method === 'GET') {
        if (serverStatusGate) await serverStatusGate;
        // 面板重启窗口（simulateRestart / setServerStatusMode）：不可达 → 503；恢复后切换为新版本。
        if (serverStatusOverride === 'down') {
          return json(503, { success: false, msg: 'panel restarting', obj: null });
        }
        if (serverStatusOverride === 'timeout') {
          throw hostError('network_denied', '请求面板超时: context deadline exceeded');
        }
        if (restartUntil && Date.now() < restartUntil) {
          return json(503, { success: false, msg: 'panel restarting', obj: null });
        }
        if (serverStatusPendingVersion) {
          panelVersion = serverStatusPendingVersion;
          serverStatusPendingVersion = null;
          restartPendingVersion = null;
          if (!updateInfoOverridden) updateInfoCurrent = panelVersion;
        }
        if (restartPendingVersion) {
          panelVersion = restartPendingVersion;
          restartPendingVersion = null;
          // 面板实际运行版本联动：getPanelUpdateInfo 的 currentVersion 与 /server/status 一致（未显式 setUpdateInfo 时）
          if (!updateInfoOverridden) updateInfoCurrent = panelVersion;
        }
        return success({ panelVersion: serverStatusVersionText ?? panelVersion, cpu: 1 });
      }
      // ---- 3.11.0 面板更新三端点（响应形态按合理假设构造，RE-2 真实抓取后回填）----
      if (rest[0] === 'server' && rest[1] === 'getPanelUpdateInfo' && method === 'GET') {
        if (updateInfoMode === 'timeout') throw hostError('network_denied', '请求面板超时: context deadline exceeded');
        if (updateInfoMode === 'rate') throw hostError('rate_limited', '请求过于频繁');
        if (updateInfoMode === 'unsupported') return text(404, 'not found');
        if (updateInfoMode === 'unauthorized') return json(401, { success: false, msg: 'unauthorized', obj: null });
        if (updateInfoMode === 'panel_error') return failure('failed to fetch latest release');
        return success({ currentVersion: updateInfoCurrent, latestVersion: updateInfoLatest });
      }
      if (rest[0] === 'server' && rest[1] === 'updatePanel' && method === 'POST') {
        const contentType = String(
          req.headers['content-type'] || req.headers['Content-Type'] || '',
        ).toLowerCase();
        if (!contentType.includes('application/x-www-form-urlencoded')) {
          return failure('updatePanel requires form body');
        }
        updatePanelCalls.push(clone(req));
        if (updateTriggerGate) await updateTriggerGate;
        if (updateTriggerMode === 'timeout') throw hostError('network_denied', '请求面板超时: context deadline exceeded');
        if (updateTriggerMode === 'unsupported') return text(404, 'not found');
        if (updateTriggerMode === 'unauthorized') return json(401, { success: false, msg: 'unauthorized', obj: null });
        if (updateTriggerMode === 'panel_error') return failure('update not allowed by panel');
        // SR-N02：HTTP 200 但响应不可判（非 JSON / 缺 success 字段）——面板是否已执行更新未知
        if (updateTriggerMode === 'nonjson') return text(200, 'ok');
        if (updateTriggerMode === 'nosuccess') return json(200, { msg: '', obj: { runId: 'run-implicit' } });
        if (updateTriggerMode === 'restart') {
          restartUntil = Date.now() + 150;
          updateStatusMode = 'lost';
          return success({ runId: `run-${updatePanelCalls.length}` });
        }
        return success({ runId: `run-${updatePanelCalls.length}` });
      }
      if (rest[0] === 'server' && rest[1] === 'getUpdateStatus' && method === 'GET') {
        if (updateStatusMode === 'custom') return success(clone(updateStatusObject));
        if (updateStatusMode === 'unavailable') return failure('update status not available');
        if (updateStatusMode === 'lost') return failure('update state lost after restart');
        if (updateStatusMode === 'running') return success({ running: true, progress: 'downloading' });
        if (updateStatusMode === 'failed') {
          return success({ running: false, finished: true, success: false, message: updateStatusMessage || 'download failed' });
        }
        if (updateStatusMode === 'done') return success({ running: false, finished: true, success: true });
        // ST-11：面板重启后对旧 runId 返回零值对象（Go 零值 success:false）——不得被判为失败
        if (updateStatusMode === 'zero') return success({ running: false, finished: false, success: false, error: '' });
        return success({ running: false, finished: false });
      }
      if (rest[0] === 'clients' && rest[1] === 'list' && method === 'GET') {
        if (flavor !== 'v3') return text(404, 'not found');
        return success(allClientEmails().size);
      }
      if (rest[0] === 'inbounds') {
        if (rest[1] === 'list' && method === 'GET') {
          return success(inbounds.map(buildInboundView));
        }
        if (rest[1] === 'get' && rest[2] && method === 'GET') {
          const inbound = inbounds.find((item) => item.id === Number(rest[2]));
          if (!inbound) return failure('inbound not found');
          return success(buildInboundView(inbound));
        }
        if (rest[1] === 'add' && method === 'POST') {
          const body = parseBody(req);
          const data = normalizeInboundInput(body);
          const inbound = { id: nextInboundId, ...data };
          nextInboundId += 1;
          inbounds.push(inbound);
          for (const client of clientsOf(inbound)) {
            const next = ensureClientDefaults(client);
            Object.assign(client, next);
            if (!stats.has(`${inbound.id}:${client.email}`)) {
              stats.set(`${inbound.id}:${client.email}`, { up: 0, down: 0 });
            }
          }
          return success({ id: inbound.id });
        }
        if (rest[1] === 'update' && rest[2] && method === 'POST') {
          const inbound = inbounds.find((item) => item.id === Number(rest[2]));
          if (!inbound) return failure('inbound not found');
          const body = parseBody(req);
          const data = normalizeInboundInput(body);
          if (flavor === 'v3') {
            inbound.remark = data.remark;
            inbound.port = data.port;
            inbound.protocol = data.protocol;
            inbound.streamSettings = data.streamSettings;
            inbound.sniffing = data.sniffing;
            const oldSettings = settingsOf(inbound);
            inbound.settings =
              flavor === 'v3'
                ? { ...data.settings, clients: oldSettings.clients || [] }
                : JSON.stringify({ ...data.settings, clients: oldSettings.clients || [] });
          } else {
            inbound.remark = data.remark;
            inbound.port = data.port;
            inbound.protocol = data.protocol;
            inbound.enable = data.enable;
            inbound.streamSettings = data.streamSettings;
            inbound.sniffing = data.sniffing;
            inbound.settings = JSON.stringify(data.settings);
          }
          return success(null);
        }
        if (rest[1] === 'del' && rest[2] && method === 'POST') {
          const index = inbounds.findIndex((item) => item.id === Number(rest[2]));
          if (!inbounds[index]) return failure('inbound not found');
          const [removed] = inbounds.splice(index, 1);
          for (const key of [...stats.keys()]) {
            if (key.startsWith(`${removed.id}:`)) stats.delete(key);
          }
          return success(null);
        }
        if (rest[1] === 'setEnable' && rest[2] && method === 'POST') {
          const inbound = inbounds.find((item) => item.id === Number(rest[2]));
          if (!inbound) return failure('inbound not found');
          const body = parseBody(req);
          inbound.enable = Boolean(body.enable);
          return success(null);
        }
      }
      if (rest[0] === 'clients' && flavor === 'v3') {
        if (rest[1] === 'add' && method === 'POST') {
          const body = parseBody(req);
          const client = body.client || {};
          const inboundIds = body.inboundIds || [];
          if (!client.email) return failure('email required');
          if (allClientEmails().has(client.email)) return failure('Duplicate email');
          const config = ensureClientDefaults({ ...client });
          for (const id of inboundIds) {
            const inbound = inbounds.find((item) => item.id === Number(id));
            if (!inbound) return failure(`inbound ${id} not found`);
            clientsOf(inbound).push(clone(config));
            stats.set(`${inbound.id}:${config.email}`, { up: 0, down: 0 });
          }
          return success(null);
        }
        if (rest[1] === 'update' && rest[2] && method === 'POST') {
          // 忠实 3.11.0 `POST /panel/api/clients/update/:email`（上游 controller/client.go update +
          // service/client_crud.go Update + UpdateInboundClient）：
          //  - 请求体绑定 model.Client：体内 email 必填（trim 后为空 → 「client email is required」）；
          //  - 整体替换：可编辑字段按请求体覆盖，省略即零值（enable=false、数值=0、字符串=''），
          //    仅凭据（id/password/auth）、subId、created_at/updated_at 空则保留既有值；
          //  - 体内 email 与路径 email 不同 → 改名（重名拒绝）。
          const pathEmail = rest[2];
          const body = parseBody(req);
          const bodyEmail = typeof body.email === 'string' ? body.email.trim() : '';
          if (!bodyEmail) return failure('somethingWentWrong\nclient email is required');
          if (!allClientEmails().has(pathEmail)) return failure('client not found');
          if (bodyEmail !== pathEmail && allClientEmails().has(bodyEmail)) {
            return failure(`Duplicate email: ${bodyEmail}`);
          }
          const ZERO = {
            enable: false,
            totalGB: 0,
            expiryTime: 0,
            limitIp: 0,
            reset: 0,
            resetDay: 0,
            resetMax: 0,
            resetWeekday: 0,
            flow: '',
            comment: '',
            tgId: 0,
            group: '',
          };
          for (const inbound of inbounds) {
            const client = clientsOf(inbound).find((item) => item.email === pathEmail);
            if (!client) continue;
            for (const key of Object.keys(ZERO)) {
              client[key] = body[key] === undefined ? ZERO[key] : body[key];
            }
            if (bodyEmail !== pathEmail) {
              client.email = bodyEmail;
              if (stats.has(`${inbound.id}:${pathEmail}`)) {
                stats.set(`${inbound.id}:${bodyEmail}`, stats.get(`${inbound.id}:${pathEmail}`));
                stats.delete(`${inbound.id}:${pathEmail}`);
              }
            }
          }
          return success(null);
        }
        if (rest[1] === 'del' && rest[2] && method === 'POST') {
          const email = rest[2];
          for (const inbound of inbounds) {
            const settings = settingsOf(inbound);
            settings.clients = (settings.clients || []).filter((item) => item.email !== email);
            inbound.settings = flavor === 'v3' ? settings : JSON.stringify(settings);
            stats.delete(`${inbound.id}:${email}`);
          }
          return success(null);
        }
        if (rest[1] === 'resetTraffic' && rest[2] && method === 'POST') {
          const email = rest[2];
          for (const inbound of inbounds) {
            if (stats.has(`${inbound.id}:${email}`)) stats.set(`${inbound.id}:${email}`, { up: 0, down: 0 });
          }
          return success(null);
        }
        if (rest[2] === 'attach' && method === 'POST') {
          const email = rest[1];
          const body = parseBody(req);
          const source = findClientConfig(email);
          if (!source) return failure('client not found');
          for (const id of body.inboundIds || []) {
            const inbound = inbounds.find((item) => item.id === Number(id));
            if (!inbound) return failure(`inbound ${id} not found`);
            if (!clientsOf(inbound).some((item) => item.email === email)) {
              clientsOf(inbound).push(clone(source));
              stats.set(`${inbound.id}:${email}`, { up: 0, down: 0 });
            }
          }
          return success(null);
        }
        if (rest[2] === 'detach' && method === 'POST') {
          const email = rest[1];
          const body = parseBody(req);
          for (const id of body.inboundIds || []) {
            const inbound = inbounds.find((item) => item.id === Number(id));
            if (!inbound) continue;
            const settings = settingsOf(inbound);
            settings.clients = (settings.clients || []).filter((item) => item.email !== email);
            inbound.settings = flavor === 'v3' ? settings : JSON.stringify(settings);
            stats.delete(`${inbound.id}:${email}`);
          }
          return success(null);
        }
      }
      return text(404, 'not found');
    }
    return text(404, 'not found');
  }

  // 覆盖 /login 响应以带 set-cookie
  async function httpRequest(req) {
    const url = new URL(req.url);
    const path = req.url.startsWith(baseUrl) ? req.url.slice(baseUrl.length).split('?')[0] : null;
    if (path === '/login' && String(req.method || 'GET').toUpperCase() === 'POST') {
      calls.push(clone(req));
      const body = parseBody(req);
      if (body.username === username && body.password === password) {
        return {
          status: 200,
          headers: { 'content-type': 'application/json', 'set-cookie': '3x-ui=session-abc; Path=/; HttpOnly' },
          body: JSON.stringify({ success: true, msg: '', obj: null }),
        };
      }
      return failure('Wrong username or password');
    }
    // 记录所有命中订阅路径的请求（无论落在面板 base 还是订阅 base），供「拉取走哪个 base / 不带凭据」断言
    if (new URL(req.url).pathname.startsWith(`${subPath}/`) && isRead(req)) {
      subRequests.push({ url: clone(req.url), headers: clone(req.headers || {}) });
    }
    return handle(req);
  }

  function addTestInbound({ remark, port, protocol = 'vless', enable = true, clients = [], streamSettings, settings }) {
    const id = nextInboundId;
    nextInboundId += 1;
    const defaultStream =
      protocol === 'hysteria'
        ? { network: 'hysteria', security: 'tls', tlsSettings: { serverName: 'hy.example.com' } }
        : {
            network: 'tcp',
            security: 'reality',
            realitySettings: {
              serverNames: ['www.example.com'],
              dest: 'www.example.com:443',
              settings: { publicKey: 'pub', fingerprint: 'chrome' },
            },
          };
    const inboundSettings = settings || {
      clients: clients.map((client) => ensureClientDefaults(client)),
      ...(protocol === 'hysteria' ? { version: 2 } : { decryption: 'none' }),
    };
    if (!Array.isArray(inboundSettings.clients)) inboundSettings.clients = [];
    const inbound = {
      id,
      remark,
      tag: `in-${port}`,
      protocol,
      port,
      enable,
      listen: '',
      settings: flavor === 'v3' ? clone(inboundSettings) : JSON.stringify(inboundSettings),
      streamSettings: clone(streamSettings || defaultStream),
      sniffing: { enabled: true, destOverride: ['http', 'tls'] },
    };
    inbounds.push(inbound);
    for (const client of inboundSettings.clients) {
      stats.set(`${id}:${client.email}`, { up: 0, down: 0 });
    }
    return id;
  }

  return {
    flavor,
    calls,
    httpRequest,
    addTestInbound,
    getInbound: (id) => inbounds.find((item) => item.id === id),
    getClients: (id) => clientsOf(inbounds.find((item) => item.id === id)),
    setStats(inboundId, email, up, down) {
      stats.set(`${inboundId}:${email}`, { up, down });
    },
    changeSubId(email, subId) {
      for (const inbound of inbounds) {
        for (const client of clientsOf(inbound)) {
          if (client.email === email) client.subId = subId;
        }
      }
    },
    disableClient(email) {
      for (const inbound of inbounds) {
        for (const client of clientsOf(inbound)) {
          if (client.email === email) client.enable = false;
        }
      }
    },
    /** 订阅内容端点失败模式：ok / status / unauthorized / empty / html / json / control。 */
    setSubscriptionMode(mode) {
      subMode = mode;
    },
    /** 覆盖指定客户端的订阅内容（传 null 恢复默认）。 */
    setSubscriptionBody(email, body) {
      if (body === null) subBodyOverrides.delete(email);
      else subBodyOverrides.set(email, body);
    },
    /** 面板订阅端点收到的请求（url + headers），用于不带凭据与 URL 构造断言。 */
    subRequests,
    inbounds,
    /* ---- 面板更新替身控制（0.5.0）---- */
    /** getPanelUpdateInfo 的当前/最新版本（面板恢复后 setUpdateInfo 切版本供「重查判据」）。 */
    setUpdateInfo({ currentVersion, latestVersion: nextLatest, mode } = {}) {
      if (currentVersion !== undefined) {
        updateInfoCurrent = currentVersion;
        updateInfoOverridden = true;
      }
      if (nextLatest !== undefined) updateInfoLatest = nextLatest;
      if (mode !== undefined) updateInfoMode = mode;
    },
    /** updatePanel 触发模式：ok / timeout / unauthorized / unsupported / panel_error / restart。 */
    setUpdateTriggerMode(mode) {
      updateTriggerMode = mode;
    },
    /** getUpdateStatus 内存态：idle / running / failed / done / lost（重启丢失）/ unavailable。 */
    setUpdateStatusMode(mode, message = '') {
      updateStatusMode = mode;
      updateStatusMessage = message;
    },
    /** RE-2 真实形态（R2 回填）：obj = { runId, state, exitCode, finishedAt }，原样返回。 */
    setUpdateStatusObject(obj) {
      updateStatusObject = obj;
      updateStatusMode = 'custom';
    },
    /** /server/status 自报版本原文（SR-N01：含换行/控制字符/超长的负例）。传 null 恢复。 */
    setPanelVersionText(value) {
      serverStatusVersionText = value;
    },
    /** 模拟面板重启：server/status 短暂不可达（默认 150ms），恢复后切换版本；重启清空内存态。 */
    simulateRestart({ downtimeMs = 150, newVersion = null } = {}) {
      restartUntil = Date.now() + downtimeMs;
      restartPendingVersion = newVersion;
      updateStatusMode = 'lost';
      updateStatusMessage = '';
    },
    /** 确定性控制（优先于时间窗口，测试用）：'down'=server/status 503；'ok'+newVersion=恢复并切版本。 */
    setServerStatusMode(mode, newVersion = null) {
      serverStatusOverride = mode === 'ok' ? null : mode;
      serverStatusPendingVersion = mode === 'ok' ? newVersion : null;
      if (mode === 'ok') {
        restartUntil = 0; // 手动控制优先：清除可能残留的 simulateRestart 时间窗口
        restartPendingVersion = null;
      }
      if (newVersion) {
        updateStatusMode = 'lost';
        updateStatusMessage = '';
      }
    },
    /** updatePanel 请求记录（表单编码断言与「恰一次」计数）。 */
    getUpdatePanelCalls() {
      return updatePanelCalls;
    },
    /** 闸门：挂起 updatePanel 响应直到 release()（并发/触发在途用例）。 */
    holdUpdateTrigger() {
      let release = () => {};
      updateTriggerGate = new Promise((resolve) => {
        release = resolve;
      });
      return () => {
        updateTriggerGate = null;
        release();
      };
    },
    /** 闸门：挂起 server/status 响应直到 release()（重叠轮询/在途合并用例）。 */
    holdServerStatus() {
      let release = () => {};
      serverStatusGate = new Promise((resolve) => {
        release = resolve;
      });
      return () => {
        serverStatusGate = null;
        release();
      };
    },
  };
}

export function parseJsonResponse(response) {
  return JSON.parse(response.body);
}

export function apiCall(service, method, path, body, query = {}) {
  const [cleanPath, queryString = ''] = String(path).split('?');
  const parsedQuery = {};
  for (const [key, value] of new URLSearchParams(queryString)) parsedQuery[key] = value;
  return service
    .handleApi({
      method,
      path: cleanPath,
      query: { ...parsedQuery, ...query },
      headers: { 'content-type': 'application/json' },
      body: body === undefined ? '' : JSON.stringify(body),
      contentType: 'application/json',
    })
    .then((response) => ({
      status: response.status,
      data: JSON.parse(response.body),
    }));
}

export function assertNoSecretsInValue(value, secrets) {
  const text = JSON.stringify(value);
  for (const secret of secrets) {
    assert.equal(text.includes(secret), false, `响应泄露了敏感值：${secret}`);
  }
}

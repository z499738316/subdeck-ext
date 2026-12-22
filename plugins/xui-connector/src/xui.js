/* 3x-ui 协议适配层：URL/配置校验、请求客户端、inbound 解析、快照派生与 payload 构造。 */
import {
  ApiError,
  badRequest,
  validationError,
  upstreamError,
  mapHostError,
} from './errors.js';
import {
  GB_BYTES,
  MAX_EMAIL_LENGTH,
  MAX_NAME_LENGTH,
  MAX_TIMEOUT_MS,
  MAX_URL_LENGTH,
  MIN_TIMEOUT_MS,
  DEFAULT_TIMEOUT_MS,
  SUBSCRIPTION_PATH,
  SUB_FETCH_USER_AGENT,
} from './constants.js';
import {
  generateRealityKeypair,
  randomHex,
  randomSubId,
  sha256Hex,
  maskSecret,
} from './crypto.js';

const CONTROL_PATTERN = /[\u0000-\u001f\u007f]/;
const EMAIL_PATTERN = /^[^\s/\\\u0000-\u001f\u007f]{1,100}$/;

function isPlainObject(value) {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function toInt(value, fallback = 0) {
  const num = Number(value);
  if (!Number.isFinite(num)) return fallback;
  return Math.trunc(num);
}

export function sanitizeText(value, max = 160) {
  const text = String(value ?? '')
    .replace(/[\u0000-\u001f\u007f]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  if (!text) return '';
  const redacted = text
    .replace(/Bearer\s+[A-Za-z0-9._~+/=-]+/gi, 'Bearer ***')
    .replace(/[a-f0-9]{16,}/gi, '***')
    .slice(0, max);
  return redacted;
}

export function validatePanelFields(raw, { partial = false, existing = null } = {}) {
  if (!isPlainObject(raw)) throw badRequest('请求体必须是对象');
  const fieldErrors = [];
  const out = {};

  if (!partial || raw.name !== undefined) {
    const name = typeof raw.name === 'string' ? raw.name.trim() : '';
    if (!name || name.length > MAX_NAME_LENGTH || CONTROL_PATTERN.test(name)) {
      fieldErrors.push({ field: 'name', message: `名称需为 1–${MAX_NAME_LENGTH} 字符` });
    } else {
      out.name = name;
    }
  }

  if (!partial || raw.baseUrl !== undefined) {
    try {
      out.baseUrl = normalizeBaseUrl(raw.baseUrl);
    } catch (err) {
      fieldErrors.push({ field: 'baseUrl', message: err.message });
    }
  }

  // 可选：订阅模式（R-27 闭集枚举 remote/local，缺省 remote）；脏值 422。
  if (raw.subscriptionMode !== undefined) {
    const mode = raw.subscriptionMode;
    if (mode !== 'remote' && mode !== 'local') {
      fieldErrors.push({ field: 'subscriptionMode', message: '订阅模式仅支持 remote / local' });
    } else {
      out.subscriptionMode = mode;
    }
  }

  // 可选：订阅内容拉取地址（面板 web 端口与订阅端口分离的面板填写）；空串/空白/null 等同未设置。
  // 与 baseUrl 同规格校验（同一信任级：管理员配置，非面板返回数据）。
  if (raw.subscriptionBaseUrl !== undefined) {
    const rawSub = raw.subscriptionBaseUrl;
    if (rawSub === null || (typeof rawSub === 'string' && rawSub.trim() === '')) {
      out.subscriptionBaseUrl = '';
    } else {
      try {
        out.subscriptionBaseUrl = normalizeBaseUrl(rawSub, { label: '订阅内容地址' });
      } catch (err) {
        fieldErrors.push({ field: 'subscriptionBaseUrl', message: err.message });
      }
    }
  }

  if (!partial || raw.region !== undefined) {
    if (raw.region !== undefined && raw.region !== null && raw.region !== '') {
      const region = String(raw.region).trim();
      if (region.length > 60 || CONTROL_PATTERN.test(region)) {
        fieldErrors.push({ field: 'region', message: '地区/标签最长 60 字符' });
      } else {
        out.region = region;
      }
    } else {
      out.region = '';
    }
  }

  if (!partial || raw.note !== undefined) {
    if (raw.note !== undefined && raw.note !== null && raw.note !== '') {
      const note = String(raw.note).trim();
      if (note.length > 200 || CONTROL_PATTERN.test(note)) {
        fieldErrors.push({ field: 'note', message: '备注最长 200 字符' });
      } else {
        out.note = note;
      }
    } else {
      out.note = '';
    }
  }

  if (!partial || raw.enabled !== undefined) {
    if (raw.enabled !== undefined && typeof raw.enabled !== 'boolean') {
      fieldErrors.push({ field: 'enabled', message: 'enabled 必须是布尔值' });
    } else {
      out.enabled = raw.enabled === undefined ? true : raw.enabled;
    }
  }

  const authType = raw.authType ?? existing?.authType;
  if (!partial || raw.authType !== undefined || raw.apiToken !== undefined || raw.username !== undefined || raw.password !== undefined) {
    if (authType !== 'token' && authType !== 'password') {
      fieldErrors.push({ field: 'authType', message: '认证方式仅支持 token 或 password' });
    } else {
      out.authType = authType;
    }
    if (authType === 'token') {
      if (typeof raw.apiToken === 'string' && raw.apiToken.trim()) {
        const token = raw.apiToken.trim();
        if (token.length > 2048 || CONTROL_PATTERN.test(token)) {
          fieldErrors.push({ field: 'apiToken', message: 'API Token 格式无效' });
        } else {
          out.apiToken = token;
        }
      } else if (!partial) {
        fieldErrors.push({ field: 'apiToken', message: '请填写 API Token' });
      }
    } else if (authType === 'password') {
      if (typeof raw.username === 'string' && raw.username.trim()) {
        const username = raw.username.trim();
        if (username.length > 100 || CONTROL_PATTERN.test(username)) {
          fieldErrors.push({ field: 'username', message: '用户名格式无效' });
        } else {
          out.username = username;
        }
      } else if (!partial) {
        fieldErrors.push({ field: 'username', message: '请填写面板用户名' });
      }
      if (typeof raw.password === 'string' && raw.password) {
        if (raw.password.length > 2048 || CONTROL_PATTERN.test(raw.password)) {
          fieldErrors.push({ field: 'password', message: '密码格式无效' });
        } else {
          out.password = raw.password;
        }
      } else if (!partial) {
        fieldErrors.push({ field: 'password', message: '请填写面板密码' });
      }
    }
  }

  if (fieldErrors.length > 0) {
    throw validationError('面板参数校验失败', fieldErrors);
  }
  return out;
}

/**
 * 面板地址 / 订阅内容地址共用校验：http/https、允许路径、禁凭据/查询串/片段/非 http 协议。
 * label 仅用于错误文案中的字段名。
 */
export function normalizeBaseUrl(raw, { label = '面板地址' } = {}) {
  if (typeof raw !== 'string') throw badRequest(`${label}不能为空`);
  const text = raw.trim();
  if (!text || text.length > MAX_URL_LENGTH) throw badRequest(`${label}长度无效`);
  if (CONTROL_PATTERN.test(text)) throw badRequest(`${label}包含非法字符`);
  let url;
  try {
    url = new URL(text);
  } catch {
    throw badRequest(`${label}格式无效`);
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    throw badRequest(`${label}仅支持 http/https`);
  }
  if (url.username || url.password) throw badRequest(`${label}不能包含账号密码`);
  if (url.search || url.hash) throw badRequest(`${label}不能包含查询串或片段`);
  const pathname = url.pathname.replace(/\/+$/, '');
  if (pathname.includes('..') || pathname.includes('//')) throw badRequest(`${label}路径无效`);
  // 主机名去尾点（与宿主读取投影 hostOf 的归一化一致；替身对齐前提，见 03-dev）
  const hostname = url.hostname.toLowerCase().replace(/\.$/, '');
  const host = url.port ? `${hostname}:${url.port}` : hostname;
  return `${url.protocol}//${host}${pathname}`;
}

export function validateEmail(raw) {
  const email = typeof raw === 'string' ? raw.trim() : '';
  if (!email || email.length > MAX_EMAIL_LENGTH || !EMAIL_PATTERN.test(email) || email === '.' || email === '..') {
    throw validationError('客户端名称无效', [
      { field: 'email', message: '客户端名称需为 1–100 字符，且不能包含空白/斜杠' },
    ]);
  }
  return email;
}

const SUB_ID_PATTERN = /^[A-Za-z0-9_-]{1,64}$/;

/**
 * 集中构造订阅内容拉取 URL（安全红线 R-01）：
 * - sub_id 必须匹配 ^[A-Za-z0-9_-]{1,64}$，不满足即拒绝（不发起请求）；
 * - 订阅路径为常量 SUBSCRIPTION_PATH（禁止使用面板返回的 subURI/绝对订阅地址/外部代理地址）；
 * - 拼接后用 new URL() 解析并断言 protocol/host（含端口）与「本次拉取所用 base」完全相等
 *   （面板 base，或管理员为该面板配置的订阅内容地址；两者同为管理员配置、写入前已归一化校验）；
 * - 禁止 new URL(面板提供的值, base) 形式；解析失败一律转固定文案 ApiError，不回显原始 URL。
 */
export function buildSubscriptionUrl(baseUrl, subId) {
  const id = typeof subId === 'string' ? subId : '';
  if (!SUB_ID_PATTERN.test(id)) {
    throw new ApiError(422, 'sub_id_invalid', '客户端 sub_id 无效');
  }
  let base;
  try {
    base = normalizeBaseUrl(baseUrl);
  } catch {
    throw new ApiError(502, 'fetch_failed', '面板订阅内容拉取失败');
  }
  let parsed;
  let baseParsed;
  try {
    parsed = new URL(`${base}${SUBSCRIPTION_PATH}/${id}`);
    baseParsed = new URL(base);
  } catch {
    throw new ApiError(502, 'fetch_failed', '面板订阅内容拉取失败');
  }
  if (parsed.protocol !== baseParsed.protocol || parsed.host !== baseParsed.host) {
    throw new ApiError(502, 'fetch_failed', '面板订阅内容拉取失败');
  }
  return parsed.href;
}

/**
 * 订阅内容最小形态校验（安全红线 R-04）：线性扫描、无回溯正则、不加工内容。
 * 拒绝明显不是订阅的响应：空白、HTML/错误页（`<` 开头或含 html 标记）、JSON API 响应
 * （`{`/`[` 开头）、含控制字符（允许 \t \n \r）。通过返回 true；只做接受或拒绝。
 */
export function isPlausibleSubscriptionContent(text) {
  if (typeof text !== 'string') return false;
  const trimmed = text.trim();
  if (!trimmed) return false;
  const head = trimmed.slice(0, 256).toLowerCase();
  if (head.startsWith('<') || head.startsWith('{') || head.startsWith('[')) return false;
  if (head.includes('<!doctype html') || head.includes('<html')) return false;
  for (let i = 0; i < text.length; i += 1) {
    const code = text.charCodeAt(i);
    if (code < 32 && code !== 9 && code !== 10 && code !== 13) return false;
    if (code === 127) return false;
  }
  return true;
}

/**
 * 从 inbounds 提取 emailKey → 完整 sub_id 的内存索引（安全红线 R-06）：
 * 仅存在于同步周期的内存中，不写入缓存/映射/任何落盘结构；缓存仍只存哈希与掩码。
 */
export function subIdIndexFromInbounds(inbounds) {
  const index = new Map();
  for (const inbound of Array.isArray(inbounds) ? inbounds : []) {
    if (!isPlainObject(inbound)) continue;
    const clients = Array.isArray(inbound.settings?.clients)
      ? inbound.settings.clients.filter(isPlainObject)
      : [];
    for (const client of clients) {
      const email = String(client.email || '').trim();
      const subId = typeof client.subId === 'string' ? client.subId.trim() : '';
      if (email && subId) {
        const key = sha256Hex(email);
        if (!index.has(key)) index.set(key, subId);
      }
    }
    for (const stat of Array.isArray(inbound.clientStats) ? inbound.clientStats : []) {
      const email = String(stat?.email || '').trim();
      const subId = typeof stat?.subId === 'string' ? stat.subId.trim() : '';
      if (email && subId) {
        const key = sha256Hex(email);
        if (!index.has(key)) index.set(key, subId);
      }
    }
  }
  return index;
}

export function parseJsonField(value, fallback = {}) {
  if (typeof value === 'string') {
    const trimmed = value.trim();
    if (!trimmed) return fallback;
    try {
      const parsed = JSON.parse(trimmed);
      return parsed && typeof parsed === 'object' ? parsed : fallback;
    } catch {
      return fallback;
    }
  }
  if (value && typeof value === 'object' && !Array.isArray(value)) return value;
  return fallback;
}

export function normalizeInbound(raw) {
  if (!isPlainObject(raw)) return null;
  const id = toInt(raw.id, 0);
  if (!id) return null;
  const settings = parseJsonField(raw.settings, {});
  const streamSettings = parseJsonField(raw.streamSettings, {});
  const sniffing = parseJsonField(raw.sniffing, {});
  const clientStats = Array.isArray(raw.clientStats)
    ? raw.clientStats
        .filter(isPlainObject)
        .map((stat) => ({
          email: String(stat.email || ''),
          enable: stat.enable !== false,
          up: toInt(stat.up),
          down: toInt(stat.down),
          total: toInt(stat.total),
          expiryTime: toInt(stat.expiryTime),
          subId: String(stat.subId || ''),
          inboundId: toInt(stat.inboundId, id),
          reset: toInt(stat.reset),
          resetDay: toInt(stat.resetDay),
          resetMax: toInt(stat.resetMax),
          resetWeekday: toInt(stat.resetWeekday),
        }))
        .filter((stat) => stat.email)
    : [];
  return {
    id,
    remark: String(raw.remark || ''),
    tag: String(raw.tag || ''),
    protocol: String(raw.protocol || '').toLowerCase(),
    port: toInt(raw.port),
    enable: raw.enable !== false,
    listen: String(raw.listen || ''),
    up: toInt(raw.up),
    down: toInt(raw.down),
    total: toInt(raw.total),
    expiryTime: toInt(raw.expiryTime),
    settings,
    streamSettings,
    sniffing,
    clientStats,
  };
}

export function nodeTypeOf(inbound) {
  const security = String(inbound.streamSettings?.security || '').toLowerCase();
  const protocol = String(inbound.protocol || '').toLowerCase();
  if (protocol === 'vless' && security === 'reality') return 'vless-reality';
  if (protocol === 'hysteria') {
    const version = Number(inbound.settings?.version || inbound.streamSettings?.hysteriaSettings?.version || 0);
    if (version === 2 || version === 0) return 'hysteria2';
  }
  return protocol || 'unknown';
}

export function protocolLabel(nodeType) {
  if (nodeType === 'vless-reality') return 'VLESS + Reality';
  if (nodeType === 'hysteria2') return 'Hysteria2';
  if (!nodeType || nodeType === 'unknown') return '未知';
  return String(nodeType).toUpperCase();
}

export function sniOfInbound(inbound) {
  const reality = inbound.streamSettings?.realitySettings;
  if (reality) {
    const serverNames = Array.isArray(reality.serverNames) ? reality.serverNames.filter(Boolean) : [];
    if (serverNames.length > 0) return String(serverNames[0]);
    if (reality.dest) return String(reality.dest).split(':')[0];
    if (reality.settings?.serverName) return String(reality.settings.serverName);
  }
  const tls = inbound.streamSettings?.tlsSettings;
  if (tls?.serverName) return String(tls.serverName);
  return '';
}

/**
 * 由 inbounds 派生 UI 快照：节点列表 + 按 email 合并的客户端（同 email 跨 inbound 流量合并）。
 * 快照不含客户端凭据（id/password/auth）与 Reality 私钥。
 */
export function deriveSnapshot(inbounds) {
  const nodes = [];
  const clientMap = new Map();

  function ensureClient(email) {
    let record = clientMap.get(email);
    if (!record) {
      record = {
        email,
        emailKey: sha256Hex(email),
        subId: '',
        subIdMasked: '',
        enable: true,
        hasEnableConfig: false,
        totalBytes: 0,
        expiryTime: 0,
        limitIp: 0,
        reset: 0,
        resetDay: 0,
        resetMax: 0,
        resetWeekday: 0,
        up: 0,
        down: 0,
        inboundIds: new Set(),
        inboundNodes: new Map(),
        hasStats: false,
      };
      clientMap.set(email, record);
    }
    return record;
  }

  for (const inbound of inbounds) {
    const nodeType = nodeTypeOf(inbound);
    const clients = Array.isArray(inbound.settings?.clients) ? inbound.settings.clients.filter(isPlainObject) : [];
    const inboundEmails = new Set();
    for (const client of clients) {
      const email = String(client.email || '').trim();
      if (!email) continue;
      inboundEmails.add(email);
      const record = ensureClient(email);
      record.inboundIds.add(inbound.id);
      if (client.enable !== undefined) {
        const enabled = client.enable !== false;
        record.enable = record.hasEnableConfig ? record.enable && enabled : enabled;
        record.hasEnableConfig = true;
      }
      if (client.totalGB !== undefined) record.totalBytes = Math.max(record.totalBytes, toInt(client.totalGB));
      if (client.total !== undefined) record.totalBytes = Math.max(record.totalBytes, toInt(client.total));
      if (client.expiryTime !== undefined) record.expiryTime = Math.max(record.expiryTime, toInt(client.expiryTime));
      if (client.limitIp !== undefined) record.limitIp = Math.max(record.limitIp, toInt(client.limitIp));
      if (client.reset !== undefined) record.reset = Math.max(record.reset, toInt(client.reset));
      if (client.resetDay !== undefined) record.resetDay = Math.max(record.resetDay, toInt(client.resetDay));
      if (client.resetMax !== undefined) record.resetMax = Math.max(record.resetMax, toInt(client.resetMax));
      if (client.resetWeekday !== undefined) {
        record.resetWeekday = Math.max(record.resetWeekday, toInt(client.resetWeekday));
      }
      if (client.subId && !record.subId) record.subId = String(client.subId);
    }

    for (const stat of inbound.clientStats || []) {
      const email = String(stat.email || '').trim();
      if (!email) continue;
      inboundEmails.add(email);
      const record = ensureClient(email);
      record.inboundIds.add(inbound.id);
      record.hasStats = true;
      record.up += toInt(stat.up);
      record.down += toInt(stat.down);
      if (stat.total > 0) record.totalBytes = Math.max(record.totalBytes, toInt(stat.total));
      if (stat.expiryTime > 0) record.expiryTime = Math.max(record.expiryTime, toInt(stat.expiryTime));
      if (stat.subId && !record.subId) record.subId = String(stat.subId);
      if (!record.hasEnableConfig && stat.enable !== undefined) {
        record.enable = stat.enable !== false;
      }
      if (stat.resetDay !== undefined) record.resetDay = Math.max(record.resetDay, toInt(stat.resetDay));
    }

    const boundClients = [...inboundEmails].sort();
    nodes.push({
      inboundId: inbound.id,
      remark: inbound.remark,
      tag: inbound.tag,
      protocol: inbound.protocol,
      nodeType,
      protocolLabel: protocolLabel(nodeType),
      port: inbound.port,
      enable: inbound.enable,
      security: String(inbound.streamSettings?.security || ''),
      network: String(inbound.streamSettings?.network || ''),
      sni: sniOfInbound(inbound),
      boundClients,
      clientCount: boundClients.length,
    });

    for (const email of inboundEmails) {
      const record = ensureClient(email);
      record.inboundNodes.set(inbound.id, {
        inboundId: inbound.id,
        remark: inbound.remark,
        nodeType,
        protocolLabel: protocolLabel(nodeType),
        port: inbound.port,
        enable: inbound.enable,
      });
    }
  }

  const clients = [...clientMap.values()]
    .map((record) => {
      const inboundIds = [...record.inboundIds].sort((a, b) => a - b);
      return {
        email: record.email,
        emailKey: record.emailKey,
        subIdHash: record.subId ? sha256Hex(record.subId) : '',
        subIdMasked: record.subId ? maskSecret(record.subId) : '',
        enable: record.enable,
        totalBytes: record.totalBytes,
        expiryTime: record.expiryTime,
        limitIp: record.limitIp,
        reset: record.reset,
        resetDay: record.resetDay,
        resetMax: record.resetMax,
        resetWeekday: record.resetWeekday,
        up: record.up,
        down: record.down,
        usedBytes: record.up + record.down,
        inboundIds,
        nodes: inboundIds.map((id) => record.inboundNodes.get(id)).filter(Boolean),
      };
    })
    .sort((a, b) => a.email.localeCompare(b.email));

  const nodeTypeCounts = {};
  for (const node of nodes) {
    nodeTypeCounts[node.nodeType] = (nodeTypeCounts[node.nodeType] || 0) + 1;
  }

  return {
    nodes: nodes.sort((a, b) => a.inboundId - b.inboundId),
    clients,
    stats: {
      nodeCount: nodes.length,
      clientCount: clients.length,
      enabledClientCount: clients.filter((client) => client.enable).length,
      vlessReality: nodeTypeCounts['vless-reality'] || 0,
      hysteria2: nodeTypeCounts.hysteria2 || 0,
      nodeTypeCounts,
    },
  };
}

function redactPanelMessage(msg) {
  const text = sanitizeText(msg, 140);
  if (!text) return '面板返回失败';
  if (/wrong\s+username|wrong\s+password|unauthorized|invalid\s+(?:token|session)|login/i.test(text)) {
    return '__AUTH__';
  }
  return text;
}

/**
 * 面板自报版本串收敛（返工 R1 ST-06/SR-06；R2 SR-N01 扩展到全部来源）：形如 v3.11.0 / 3.11.0 /
 * v3.11.0-beta.1，≤32 字符；不合规返回 null。返回值统一去掉前导 v（真实面板 latestVersion 带 v 前缀而
 * currentVersion 不带，展示层再统一加 v，避免「vv3.12.0」）。
 * 所有面板自报版本入口（getPanelUpdateInfo、/server/status 回退、testConnection）都必须经过本函数。
 */
const VERSION_TEXT_PATTERN = /^v?\d{1,4}(?:\.\d{1,4}){0,3}[A-Za-z0-9.+_-]{0,24}$/;

export function sanitizeVersionText(value) {
  const text =
    typeof value === 'number' && Number.isFinite(value)
      ? String(value)
      : typeof value === 'string'
        ? value.trim()
        : '';
  if (!text || text.length > 32 || !VERSION_TEXT_PATTERN.test(text)) return null;
  return text.replace(/^v/i, '');
}

function pickVersionField(obj, keys) {
  if (!obj || typeof obj !== 'object' || Array.isArray(obj)) return null;
  for (const key of keys) {
    const version = sanitizeVersionText(obj[key]);
    if (version) return version;
  }
  return null;
}

/** 展示用版本标签：去重前导 v 后统一加 v（面板记录 version 可能为 v3.11.0 / 3.11.0）。 */
export function versionLabel(value, fallback = '?') {
  const text = String(value ?? '').trim().replace(/^v+/i, '');
  return text ? `v${text}` : fallback;
}

/** 版本比较用归一化：去前导 v、去空白、小写（3x-ui 版本形如 v3.11.0 / 3.11.0）。 */
export function normalizeVersionText(value) {
  const text = String(value ?? '').trim();
  return text ? text.replace(/^v/i, '').toLowerCase() : '';
}

export function versionEquals(a, b) {
  const left = normalizeVersionText(a);
  const right = normalizeVersionText(b);
  return Boolean(left) && Boolean(right) && left === right;
}

export function createXuiClient({
  baseUrl,
  subscriptionBaseUrl = '',
  credentials,
  timeoutMs = DEFAULT_TIMEOUT_MS,
  httpRequest,
  now = () => Date.now(),
}) {
  if (typeof httpRequest !== 'function') throw new Error('httpRequest is required');
  const base = normalizeBaseUrl(baseUrl);
  // 订阅内容拉取所用 base：未设置时与面板 base 相同；设置时重新归一化校验，
  // 非法存量值回退面板 base（绝不向未经校验的 origin 发请求）。面板 API/登录/探测始终使用 base。
  let subscriptionBase = base;
  if (typeof subscriptionBaseUrl === 'string' && subscriptionBaseUrl.trim()) {
    try {
      subscriptionBase = normalizeBaseUrl(subscriptionBaseUrl, { label: '订阅内容地址' });
    } catch {
      subscriptionBase = base;
    }
  }
  const timeout = Math.min(
    MAX_TIMEOUT_MS,
    Math.max(MIN_TIMEOUT_MS, Number(timeoutMs) || DEFAULT_TIMEOUT_MS),
  );
  const authType = credentials?.authType;
  if (authType !== 'token' && authType !== 'password') {
    throw badRequest('面板认证配置无效');
  }
  if (authType === 'token' && !credentials.apiToken) throw badRequest('缺少 API Token');
  if (authType === 'password' && (!credentials.username || !credentials.password)) {
    throw badRequest('缺少面板用户名或密码');
  }

  let session = {
    cookie: '',
    csrf: '',
    expiresAt: 0,
    flavor: null,
    version: null,
  };

  function headerOf(headers, name) {
    if (!headers || typeof headers !== 'object') return '';
    const target = name.toLowerCase();
    for (const [key, value] of Object.entries(headers)) {
      if (String(key).toLowerCase() === target) {
        return Array.isArray(value) ? value.join('\n') : String(value ?? '');
      }
    }
    return '';
  }

  function extractCookie(headers) {
    const raw = headerOf(headers, 'set-cookie');
    if (!raw) return '';
    const match = /(?:^|\n)\s*3x-ui=([^;\n]+)/i.exec(raw) || /(?:^|\n)\s*([^=;\n\s]+)=([^;\n]+)/.exec(raw);
    if (!match) return '';
    return match[2] !== undefined ? `${match[1]}=${match[2]}` : `3x-ui=${match[1]}`;
  }

  async function sendHttp(method, path, { headers = {}, body, timeoutOverride, url = null } = {}) {
    const reqHeaders = { accept: 'application/json', ...headers };
    let text;
    try {
      const response = await httpRequest({
        url: url || `${base}${path}`,
        method,
        headers: reqHeaders,
        ...(body !== undefined ? { body: typeof body === 'string' ? body : JSON.stringify(body) } : {}),
        timeoutMs: timeoutOverride || timeout,
      });
      return {
        status: Number(response?.status) || 0,
        headers: response?.headers || {},
        text: typeof response?.body === 'string' ? response.body : '',
      };
    } catch (error) {
      throw mapHostError(error);
    }
  }

  async function fetchCsrf() {
    if (authType !== 'password' || !session.cookie) return '';
    try {
      const res = await sendHttp('GET', '/csrf-token', { headers: { cookie: session.cookie } });
      if (res.status !== 200) return '';
      const json = JSON.parse(res.text);
      if (json?.success === true && typeof json.obj === 'string') return json.obj;
      if (json?.success === true && typeof json.obj?.token === 'string') return json.obj.token;
      return '';
    } catch {
      return '';
    }
  }

  async function login() {
    const res = await sendHttp('POST', '/login', {
      headers: { 'content-type': 'application/json' },
      body: { username: credentials.username, password: credentials.password },
    });
    let json = null;
    try {
      json = JSON.parse(res.text);
    } catch {
      json = null;
    }
    if (res.status === 404) throw upstreamError('not_supported', '面板登录接口不存在，请检查地址/路径');
    if (res.status >= 400 || !json || json.success !== true) {
      const reason = redactPanelMessage(json?.msg || '');
      if (reason === '__AUTH__' || res.status === 401 || res.status === 403) {
        throw new ApiError(401, 'auth_failed', '面板认证失败，请检查用户名或密码');
      }
      throw upstreamError('login_failed', reason === '__AUTH__' ? '面板登录失败' : reason || '面板登录失败');
    }
    const cookie = extractCookie(res.headers);
    if (!cookie) {
      throw upstreamError('not_supported', '面板登录未返回会话 Cookie，可能版本不兼容或地址路径错误');
    }
    session.cookie = cookie;
    session.expiresAt = now() + 10 * 60 * 1000;
    session.csrf = await fetchCsrf();
  }

  async function sessionForRequest(unsafe) {
    if (authType === 'token') return;
    if (!session.cookie || session.expiresAt <= now()) {
      session.cookie = '';
      session.csrf = '';
      await login();
    }
    if (unsafe && !session.csrf) {
      session.csrf = await fetchCsrf();
    }
  }

  function authHeaders(unsafe) {
    if (authType === 'token') return { authorization: `Bearer ${credentials.apiToken}` };
    const headers = { cookie: session.cookie };
    if (unsafe && session.csrf) headers['x-csrf-token'] = session.csrf;
    return headers;
  }

  async function request(method, path, options = {}) {
    const {
      body,
      allowStatus = false,
      retryAuth = true,
      retryCsrf = true,
      skipAuth = false,
    } = options;
    const upper = String(method || 'GET').toUpperCase();
    const unsafe = upper !== 'GET' && upper !== 'HEAD';

    if (!skipAuth) await sessionForRequest(unsafe);
    const headers = {
      ...(skipAuth ? {} : authHeaders(unsafe)),
      ...(body !== undefined ? { 'content-type': 'application/json' } : {}),
    };

    const res = await sendHttp(upper, path, { headers, body });

    if ((res.status === 401 || res.status === 403) && authType === 'password' && retryAuth) {
      session.cookie = '';
      session.csrf = '';
      return request(method, path, { ...options, retryAuth: false });
    }

    let json = null;
    let parseOk = false;
    if (res.text) {
      try {
        json = JSON.parse(res.text);
        parseOk = true;
      } catch {
        parseOk = false;
      }
    }

    if (allowStatus) {
      return { status: res.status, headers: res.headers, json, text: res.text, ok: parseOk };
    }

    if (res.status === 401 || res.status === 403) {
      throw new ApiError(401, 'auth_failed', '面板认证失败或凭据无效');
    }
    if (!parseOk) {
      if (res.status === 404) throw new ApiError(404, 'not_found', '面板接口不存在或地址路径有误');
      throw upstreamError('invalid_response', '面板返回了无法解析的响应');
    }
    if (res.status >= 500) throw upstreamError('panel_unavailable', '面板服务暂时不可用');
    if (res.status >= 400) {
      const msg = redactPanelMessage(json?.msg || '');
      if (res.status === 429) throw new ApiError(429, 'rate_limited', '面板请求过于频繁');
      throw upstreamError('panel_rejected', msg === '__AUTH__' ? '面板请求被拒绝' : msg || '面板请求被拒绝');
    }
    if (json && json.success === false) {
      const msg = redactPanelMessage(json.msg || '');
      if (msg === '__AUTH__') throw new ApiError(401, 'auth_failed', '面板认证失败，请检查凭据');
      if (/csrf/i.test(String(json.msg || '')) && authType === 'password' && retryCsrf) {
        session.csrf = '';
        return request(method, path, { ...options, retryCsrf: false });
      }
      throw upstreamError('panel_rejected', msg || '面板操作失败');
    }
    return { status: res.status, headers: res.headers, json, text: res.text, ok: true };
  }

  async function call(method, path, body) {
    const res = await request(method, path, { body });
    return res.json;
  }

  /**
   * 拉取面板订阅内容（安全红线 R-02/R-03）：
   * - 请求头只允许 accept 与固定常量 user-agent，不携带 Authorization/Cookie/x-csrf-token，不触发登录；
   * - URL 由 buildSubscriptionUrl 集中构造（白名单 sub_id + 常量路径 + 与本次拉取所用 base 的 origin 断言）；
   *   base = 管理员配置的订阅内容地址（未设置时为面板 base）；
   * - 只返回原始 { status, text }，由调用方判定完整成功响应后才能进入写入流程。
   */
  async function fetchSubscriptionContent(subId, { timeoutMs } = {}) {
    const url = buildSubscriptionUrl(subscriptionBase, subId);
    if (!url.startsWith(`${subscriptionBase}${SUBSCRIPTION_PATH}/`)) {
      throw new ApiError(502, 'fetch_failed', '面板订阅内容拉取失败');
    }
    const override = Math.min(
      MAX_TIMEOUT_MS,
      Math.max(MIN_TIMEOUT_MS, Number(timeoutMs) || DEFAULT_TIMEOUT_MS),
    );
    const res = await sendHttp('GET', '', {
      url,
      headers: { accept: 'text/plain, */*', 'user-agent': SUB_FETCH_USER_AGENT },
      timeoutOverride: override,
    });
    return { status: res.status, text: res.text };
  }

  async function probe(path) {
    const res = await request('GET', path, { allowStatus: true, retryAuth: false });
    return {
      ok: res.status === 200 && res.json?.success === true,
      status: res.status,
      json: res.json,
    };
  }

  async function detectFlavor(force = false) {
    if (!force && session.flavor) return session.flavor;
    const v3 = await probe('/panel/api/clients/list');
    session.flavor = v3.ok ? 'v3' : 'legacy';
    return session.flavor;
  }

  function ensureId(id) {
    const num = Number(id);
    if (!Number.isInteger(num) || num < 1) throw badRequest('inbound id 无效');
    return num;
  }

  return {
    async testConnection() {
      const started = now();
      const status = await probe('/panel/api/server/status');
      const list = await call('GET', '/panel/api/inbounds/list');
      const rawInbounds = Array.isArray(list?.obj) ? list.obj : [];
      const inbounds = rawInbounds.map(normalizeInbound).filter(Boolean);
      const flavor = await detectFlavor(true);
      const version =
        (status.ok && (status.json?.obj?.panelVersion || status.json?.obj?.version)) ||
        null;
      // SR-N01：/server/status 自报版本过同一白名单（否则为 null，不得把未收敛字符串回退给检查结果）。
      session.version = sanitizeVersionText(version);
      return {
        ok: true,
        version: session.version,
        flavor,
        nodeCount: inbounds.length,
        clientCount: deriveSnapshot(inbounds).stats.clientCount,
        latencyMs: Math.max(0, now() - started),
      };
    },

    async getStatus() {
      const res = await probe('/panel/api/server/status');
      return res.ok ? res.json.obj : null;
    },

    async listInbounds() {
      const res = await call('GET', '/panel/api/inbounds/list');
      const list = Array.isArray(res?.obj) ? res.obj : [];
      return list.map(normalizeInbound).filter(Boolean);
    },

    async getInbound(id) {
      const inboundId = ensureId(id);
      const res = await call('GET', `/panel/api/inbounds/get/${inboundId}`);
      const inbound = normalizeInbound(res?.obj);
      if (!inbound) throw new ApiError(404, 'not_found', '节点不存在');
      return inbound;
    },

    async addInbound(payload) {
      const res = await call('POST', '/panel/api/inbounds/add', payload);
      return res?.obj ?? true;
    },

    async updateInbound(id, payload) {
      const inboundId = ensureId(id);
      return call('POST', `/panel/api/inbounds/update/${inboundId}`, payload);
    },

    async deleteInbound(id) {
      const inboundId = ensureId(id);
      return call('POST', `/panel/api/inbounds/del/${inboundId}`);
    },

    async setInboundEnable(id, enable) {
      const inboundId = ensureId(id);
      try {
        return await call('POST', `/panel/api/inbounds/setEnable/${inboundId}`, { enable: Boolean(enable) });
      } catch (error) {
        if (error instanceof ApiError && (error.status === 404 || error.code === 'not_found')) {
          const inbound = await this.getInbound(inboundId);
          const payload = buildInboundPayload({ ...inbound, enable: Boolean(enable) });
          return call('POST', `/panel/api/inbounds/update/${inboundId}`, payload);
        }
        throw error;
      }
    },

    async getFlavor() {
      return detectFlavor();
    },

    /**
     * 3.x `GET /panel/api/server/getPanelUpdateInfo`（只读）：当前版本 + 官方最新版本。
     * 响应字段以真实实例抓取为准（RE-2 回填），此处按 obj 对象宽松提取常见字段名；
     * 未返回最新版本 → 「面板获取最新版本失败」（AC-01 分类）。
     */
    async getPanelUpdateInfo() {
      const res = await call('GET', '/panel/api/server/getPanelUpdateInfo');
      const obj = res?.obj;
      const currentVersion = pickVersionField(obj, [
        'currentVersion',
        'current_version',
        'version',
        'current',
      ]);
      const latestVersion = pickVersionField(obj, [
        'latestVersion',
        'latest_version',
        'newVersion',
        'latest',
        'targetVersion',
        'target_version',
      ]);
      if (!latestVersion) {
        throw upstreamError('update_info_invalid', '面板获取最新版本失败');
      }
      const current = currentVersion || sanitizeVersionText(session.version) || null;
      return {
        currentVersion: current,
        latestVersion,
        hasUpdate: !versionEquals(current, latestVersion),
      };
    },

    /**
     * 3.x `POST /panel/api/server/updatePanel`：表单编码端点，无参数时也发送空表单体
     * （部分 Go 路由依赖 content-type 解析空表单）。触发官方 update.sh 下载安装并重启面板服务。
     * 只负责触发与 runId 提取；成功与否由服务层「恢复后重查版本」判定。
     */
    async updatePanel() {
      await sessionForRequest(true);
      const headers = { ...authHeaders(true), 'content-type': 'application/x-www-form-urlencoded' };
      const res = await sendHttp('POST', '/panel/api/server/updatePanel', { headers, body: '' });
      let json = null;
      try {
        json = res.text ? JSON.parse(res.text) : null;
      } catch {
        json = null;
      }
      if (res.status === 401 || res.status === 403) {
        throw new ApiError(401, 'auth_failed', '面板认证失败，请检查凭据');
      }
      if (res.status === 404) {
        throw new ApiError(404, 'not_found', '面板接口不存在或地址路径有误');
      }
      if (res.status >= 400) {
        throw upstreamError('panel_unavailable', '面板服务暂时不可用');
      }
      if (!json || typeof json !== 'object') {
        // SR-N02：HTTP<400 但响应不是 JSON（空体、网关页、重定向后的 HTML）——无法判断面板是否已执行更新，
        // 不得当作「面板明确拒绝」回滚占位（否则用户可立即再点形成双触发）；按结果未知进入「结果待确认」。
        throw upstreamError('invalid_response', '面板返回了无法解析的响应');
      }
      if (json.success === false) {
        const msg = redactPanelMessage(json.msg || '');
        if (msg === '__AUTH__') throw new ApiError(401, 'auth_failed', '面板认证失败，请检查凭据');
        throw upstreamError('panel_rejected', msg || '面板拒绝更新请求');
      }
      if (json.success !== true) {
        // 缺少 success 字段：同样不可判，走待确认（RE-2 已证实真实成功响应为 success:true，此处仅防御其它形态）。
        throw upstreamError('invalid_response', '面板返回了无法确认的响应');
      }
      const obj = json.obj;
      let runId = null;
      if (obj && typeof obj === 'object' && !Array.isArray(obj)) {
        runId = typeof obj.runId === 'string' && obj.runId.trim() ? obj.runId.trim() : null;
        if (!runId && typeof obj.id === 'string' && obj.id.trim()) runId = obj.id.trim();
      } else if (typeof obj === 'string' && obj.trim()) {
        runId = obj.trim();
      }
      return { runId };
    },

    /**
     * 3.x `GET /panel/api/server/getUpdateStatus`（按 runId 查询，面板内存态，重启后丢失）。
     * 仅作辅助展示。返工 R2 按 RE-2 真实形态回填：
     *   {"success":true,"obj":{"runId":"…","state":"failed","exitCode":2,"finishedAt":1797929387}}
     * - state ∈ {failed, error} → 面板显式报告失败（AC-04.1）；`expired` 仅在带非零 exitCode（任务确实跑过并以失败退出）时
     *   才算失败——无 exitCode 的 expired 可能是重启后记录过期的内存态残留，按不可判处理（04-test / SR-N06）；
     * - state ∈ {running, pending, started, …} → 仍在执行，继续轮询；
     * - finishedAt > 0 / finished / done / isDone → 任务完结标记；
     * - 兼容旧假设字段（running/isRunning/finished/done/isDone/success/error/status/message/progress）；
     * - 零值对象、未知形态一律「不可判」，交由恢复探测与最短等待收尾（ST-11）。
     */
    async getUpdateStatus(runId) {
      const suffix = runId ? `?runId=${encodeURIComponent(String(runId))}` : '';
      const res = await call('GET', `/panel/api/server/getUpdateStatus${suffix}`);
      const obj = res?.obj;
      let running = false;
      let finished = false;
      let failed = false;
      let message = '';
      if (obj && typeof obj === 'object' && !Array.isArray(obj)) {
        const stateText = String(obj.state || obj.status || '').toLowerCase();
        const exitCode = Number.isFinite(Number(obj.exitCode)) ? Number(obj.exitCode) : null;
        running =
          ['running', 'pending', 'started', 'queued', 'downloading', 'installing', 'in_progress'].includes(stateText)
          || obj.running === true
          || obj.isRunning === true;
        const finishedAt = Number(obj.finishedAt);
        finished =
          (Number.isFinite(finishedAt) && finishedAt > 0)
          || obj.finished === true
          || obj.done === true
          || obj.isDone === true
          || ['finished', 'done', 'completed', 'success', 'succeeded'].includes(stateText);
        const errorText = typeof obj.error === 'string' ? obj.error.trim() : '';
        failed =
          !running
          && (['failed', 'error'].includes(stateText)
            || (stateText === 'expired' && exitCode !== null && exitCode !== 0)
            || (obj.success === false && (finished || errorText !== '')));
        const parts = [];
        if (exitCode !== null && exitCode !== 0) parts.push(`exit code ${exitCode}`);
        const detail = sanitizeText(obj.msg || obj.message || obj.error || obj.progress || '', 120);
        if (detail) parts.push(detail);
        message = parts.join('；');
      } else if (typeof obj === 'string' && obj.trim()) {
        message = sanitizeText(obj, 120);
      }
      return { running, finished, failed, message };
    },

    async addClientV3(client, inboundIds) {
      return call('POST', '/panel/api/clients/add', { client, inboundIds });
    },

    /**
     * 3.x `POST /panel/api/clients/update/:email`：请求体为完整客户端定义（整体替换语义），
     * 体内 `email` 必填（缺失面板报「client email is required」）。此处强制以路径 email 为准，
     * 调用方漏传或传入不同 email 都不会触发面板改名。
     */
    async updateClientV3(email, body) {
      return call('POST', `/panel/api/clients/update/${encodeURIComponent(email)}`, {
        ...(isPlainObject(body) ? body : {}),
        email,
      });
    },

    async deleteClientV3(email) {
      return call('POST', `/panel/api/clients/del/${encodeURIComponent(email)}`);
    },

    async attachClientV3(email, inboundIds) {
      return call('POST', `/panel/api/clients/${encodeURIComponent(email)}/attach`, { inboundIds });
    },

    async detachClientV3(email, inboundIds) {
      return call('POST', `/panel/api/clients/${encodeURIComponent(email)}/detach`, { inboundIds });
    },

    async resetClientTrafficV3(email) {
      return call('POST', `/panel/api/clients/resetTraffic/${encodeURIComponent(email)}`);
    },

    getSessionInfo() {
      return { flavor: session.flavor, version: session.version };
    },

    fetchSubscriptionContent,
  };
}

/** 把归一化 inbound 转成 3x-ui add/update 请求体（settings 等用 JSON 字符串，兼容 2.x/3.x）。 */
export function buildInboundPayload(inbound) {
  const payload = {
    enable: inbound.enable !== false,
    remark: inbound.remark || '',
    listen: inbound.listen || '',
    port: toInt(inbound.port),
    protocol: inbound.protocol,
    expiryTime: toInt(inbound.expiryTime),
    total: toInt(inbound.total),
    settings: JSON.stringify(inbound.settings || {}),
    streamSettings: JSON.stringify(inbound.streamSettings || {}),
    sniffing: JSON.stringify(inbound.sniffing || {}),
  };
  if (inbound.tag) payload.tag = inbound.tag;
  return payload;
}

export function buildVlessRealityPayload(raw) {
  const fieldErrors = [];
  if (!isPlainObject(raw)) throw badRequest('请求体必须是对象');
  const remark = typeof raw.remark === 'string' ? raw.remark.trim() : '';
  if (!remark || remark.length > MAX_NAME_LENGTH || CONTROL_PATTERN.test(remark)) {
    fieldErrors.push({ field: 'remark', message: `节点名称需为 1–${MAX_NAME_LENGTH} 字符` });
  }
  const port = Number(raw.port);
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    fieldErrors.push({ field: 'port', message: '端口需为 1–65535 的整数' });
  }
  const sni = typeof raw.sni === 'string' ? raw.sni.trim() : '';
  if (!sni || sni.length > 253 || CONTROL_PATTERN.test(sni) || /[\s/\\]/.test(sni)) {
    fieldErrors.push({ field: 'sni', message: 'SNI/伪装域名无效' });
  }
  const flow = typeof raw.flow === 'string' && raw.flow.trim() ? raw.flow.trim() : 'xtls-rprx-vision';
  if (!['xtls-rprx-vision', ''].includes(flow)) {
    fieldErrors.push({ field: 'flow', message: 'Flow 仅支持 xtls-rprx-vision' });
  }
  const fingerprint =
    typeof raw.fingerprint === 'string' && raw.fingerprint.trim() ? raw.fingerprint.trim() : 'chrome';
  if (fingerprint.length > 32 || CONTROL_PATTERN.test(fingerprint)) {
    fieldErrors.push({ field: 'fingerprint', message: 'Fingerprint 无效' });
  }
  let shortId = typeof raw.shortId === 'string' ? raw.shortId.trim() : '';
  if (shortId && !/^[a-f0-9]{2,16}$/i.test(shortId)) {
    fieldErrors.push({ field: 'shortId', message: 'Short ID 需为 2–16 位十六进制' });
  }
  let publicKey = typeof raw.publicKey === 'string' ? raw.publicKey.trim() : '';
  let privateKey = typeof raw.privateKey === 'string' ? raw.privateKey.trim() : '';
  if (fieldErrors.length > 0) throw validationError('节点参数校验失败', fieldErrors);
  if (!shortId) shortId = randomHex(4);
  if (!publicKey || !privateKey) {
    const pair = generateRealityKeypair();
    publicKey = publicKey || pair.publicKey;
    privateKey = privateKey || pair.privateKey;
  }
  const dest = typeof raw.dest === 'string' && raw.dest.trim() ? raw.dest.trim() : `${sni}:443`;
  return {
    enable: raw.enable === undefined ? true : Boolean(raw.enable),
    remark,
    listen: '',
    port,
    protocol: 'vless',
    expiryTime: 0,
    total: 0,
    settings: JSON.stringify({ clients: [], decryption: 'none', fallbacks: [] }),
    streamSettings: JSON.stringify({
      network: 'tcp',
      security: 'reality',
      tcpSettings: { acceptProxyProtocol: false, header: { type: 'none' } },
      realitySettings: {
        show: false,
        xver: 0,
        dest,
        serverNames: [sni],
        privateKey,
        shortIds: [shortId],
        settings: { publicKey, fingerprint, serverName: '', spiderX: '/' },
      },
    }),
    sniffing: JSON.stringify({ enabled: true, destOverride: ['http', 'tls', 'quic'] }),
  };
}

export function buildHysteria2Payload(raw) {
  if (!isPlainObject(raw)) throw badRequest('请求体必须是对象');
  const fieldErrors = [];
  const remark = typeof raw.remark === 'string' ? raw.remark.trim() : '';
  if (!remark || remark.length > MAX_NAME_LENGTH || CONTROL_PATTERN.test(remark)) {
    fieldErrors.push({ field: 'remark', message: `节点名称需为 1–${MAX_NAME_LENGTH} 字符` });
  }
  const port = Number(raw.port);
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    fieldErrors.push({ field: 'port', message: '端口需为 1–65535 的整数' });
  }
  const sni = typeof raw.sni === 'string' ? raw.sni.trim() : '';
  if (!sni || sni.length > 253 || CONTROL_PATTERN.test(sni) || /[\s/\\]/.test(sni)) {
    fieldErrors.push({ field: 'sni', message: 'SNI/域名无效' });
  }
  const tlsCert = typeof raw.tlsCert === 'string' ? raw.tlsCert.trim() : '';
  const tlsKey = typeof raw.tlsKey === 'string' ? raw.tlsKey.trim() : '';
  if (tlsCert.length > 500 || tlsKey.length > 500 || CONTROL_PATTERN.test(tlsCert) || CONTROL_PATTERN.test(tlsKey)) {
    fieldErrors.push({ field: 'tlsCert', message: 'TLS 证书路径无效' });
  }
  if (Boolean(tlsCert) !== Boolean(tlsKey)) {
    fieldErrors.push({ field: 'tlsKey', message: 'TLS 证书与私钥路径需同时填写' });
  }
  if (fieldErrors.length > 0) throw validationError('节点参数校验失败', fieldErrors);

  const tlsSettings = {
    serverName: sni,
    alpn: ['h3'],
  };
  if (tlsCert && tlsKey) {
    tlsSettings.certificates = [{ certificateFile: tlsCert, keyFile: tlsKey }];
  }
  return {
    enable: raw.enable === undefined ? true : Boolean(raw.enable),
    remark,
    listen: '',
    port,
    protocol: 'hysteria',
    expiryTime: 0,
    total: 0,
    settings: JSON.stringify({ version: 2, clients: [] }),
    streamSettings: JSON.stringify({
      network: 'hysteria',
      security: 'tls',
      tlsSettings,
      hysteriaSettings: { version: 2, udpIdleTimeout: 60 },
    }),
    sniffing: JSON.stringify({ enabled: false, destOverride: [] }),
  };
}

export function buildNodePayload(type, input) {
  if (type === 'vless-reality') return buildVlessRealityPayload(input);
  if (type === 'hysteria2') return buildHysteria2Payload(input);
  throw validationError('节点类型无效', [{ field: 'type', message: '仅支持 vless-reality / hysteria2' }]);
}

/** 3.x /clients/add 的 client 对象（凭据由服务端生成）。 */
export function buildClientCreateBodyV3(raw) {
  const email = validateEmail(raw.email);
  const body = { email };
  if (raw.enable !== undefined) body.enable = Boolean(raw.enable);
  else body.enable = true;
  if (raw.totalGb !== undefined && raw.totalGb !== null && raw.totalGb !== '') {
    const gb = Number(raw.totalGb);
    if (!Number.isFinite(gb) || gb < 0 || gb > 1000000) {
      throw validationError('流量额度无效', [{ field: 'totalGb', message: '流量额度需为 0–1000000 GB' }]);
    }
    body.totalGB = Math.round(gb * GB_BYTES);
  }
  if (raw.expiryTime !== undefined && raw.expiryTime !== null && raw.expiryTime !== '') {
    const expiry = Number(raw.expiryTime);
    if (!Number.isFinite(expiry) || expiry < 0) {
      throw validationError('到期时间无效', [{ field: 'expiryTime', message: '到期时间需为 ≥0 的时间戳（毫秒）' }]);
    }
    body.expiryTime = Math.trunc(expiry);
  }
  if (raw.limitIp !== undefined && raw.limitIp !== null && raw.limitIp !== '') {
    const limit = Number(raw.limitIp);
    if (!Number.isInteger(limit) || limit < 0) {
      throw validationError('并发 IP 限制无效', [{ field: 'limitIp', message: '需为 ≥0 的整数' }]);
    }
    body.limitIp = limit;
  }
  if (raw.reset !== undefined && raw.reset !== null && raw.reset !== '') {
    body.reset = Math.max(0, toInt(raw.reset));
  }
  if (raw.resetDay !== undefined && raw.resetDay !== null && raw.resetDay !== '') {
    body.resetDay = Math.max(0, toInt(raw.resetDay));
  }
  if (raw.resetMax !== undefined && raw.resetMax !== null && raw.resetMax !== '') {
    body.resetMax = Math.max(0, toInt(raw.resetMax));
  }
  if (raw.resetWeekday !== undefined && raw.resetWeekday !== null && raw.resetWeekday !== '') {
    body.resetWeekday = Math.max(0, toInt(raw.resetWeekday));
  }
  if (typeof raw.flow === 'string' && raw.flow.trim()) body.flow = raw.flow.trim();
  if (typeof raw.comment === 'string' && raw.comment.trim()) body.comment = raw.comment.trim().slice(0, 200);
  if (typeof raw.subId === 'string' && raw.subId.trim()) {
    const subId = raw.subId.trim();
    if (!/^[A-Za-z0-9_-]{1,64}$/.test(subId)) {
      throw validationError('subId 格式无效', [{ field: 'subId', message: '仅支持字母/数字/_/-（1–64 位）' }]);
    }
    body.subId = subId;
  }
  return body;
}

/** 从面板原始 inbounds 中定位客户端配置（按 inbound 顺序取第一个包含该 email 的 settings.clients 项）。 */
export function findRawClientConfig(inbounds, email, inboundIds = []) {
  const target = String(email || '').trim();
  if (!target) return null;
  const list = Array.isArray(inbounds) ? inbounds : [];
  const ordered = [
    ...inboundIds.map((id) => list.find((inbound) => inbound?.id === id)).filter(Boolean),
    ...list,
  ];
  for (const inbound of ordered) {
    const clients = Array.isArray(inbound.settings?.clients) ? inbound.settings.clients : [];
    const found = clients.find((client) => isPlainObject(client) && String(client.email || '').trim() === target);
    if (found) return found;
  }
  return null;
}

/**
 * 3.x updateclient 的可编辑标量字段（面板 model.Client 中按请求体整体覆盖的字段）。
 * 不含凭据（id/password/auth 等）、subId、created_at/updated_at —— 面板对空值保留既有值，插件不携带。
 */
export const V3_UPDATE_FIELDS = Object.freeze([
  'totalGB',
  'expiryTime',
  'limitIp',
  'reset',
  'resetDay',
  'resetWeekday',
  'resetMax',
  'flow',
  'comment',
  'tgId',
  'group',
]);

function primitiveValue(value) {
  const type = typeof value;
  if (type === 'string' || type === 'number' || type === 'boolean') {
    return Number.isFinite(value) || type !== 'number' ? value : undefined;
  }
  return undefined;
}

/**
 * 构造 3.x updateclient 的完整请求体（R-7 根因修复）：
 * 面板对该端点按「整体替换」处理 —— 体内省略的 enable、totalGB、expiryTime、limitIp、reset 系列、flow、comment
 * 会被零值覆盖（仅凭据、subId、created_at 空则保留）。因此请求体 = 面板现值（raw 优先，其次快照 current）
 * + 本次修改（patch）+ email。enable 缺省按 true（省略等于停用，必须显式）。
 */
export function buildV3UpdateBody(email, { raw = null, current = null, patch = {} } = {}) {
  const target = String(email || '').trim();
  if (!target) throw validationError('客户端名称无效', [{ field: 'email', message: '缺少客户端名称' }]);
  const src = isPlainObject(raw) ? raw : {};
  const cur = isPlainObject(current) ? current : {};
  const changes = isPlainObject(patch) ? patch : {};
  const body = { email: target };
  for (const key of V3_UPDATE_FIELDS) {
    const value = primitiveValue(Object.hasOwn(src, key) ? src[key] : cur[key]);
    if (value !== undefined) body[key] = value;
  }
  const enable = Object.hasOwn(changes, 'enable')
    ? changes.enable
    : Object.hasOwn(src, 'enable')
      ? src.enable
      : cur.enable;
  body.enable = enable === undefined || enable === null ? true : Boolean(enable);
  if (!Object.hasOwn(body, 'totalGB')) body.totalGB = 0;
  if (!Object.hasOwn(body, 'expiryTime')) body.expiryTime = 0;
  if (!Object.hasOwn(body, 'limitIp')) body.limitIp = 0;
  for (const [key, value] of Object.entries(changes)) {
    if (key === 'email') continue;
    const clean = primitiveValue(value);
    if (clean !== undefined) body[key] = clean;
  }
  return body;
}

/** 旧版 2.x 客户端配置：需要自行生成协议凭据；shared 用于同一客户端绑定多个节点时复用 subId/凭据。 */
export function buildLegacyClientConfig(protocol, raw, shared = {}) {
  const base = buildClientCreateBodyV3(raw);
  const config = { ...base };
  config.subId = config.subId || shared.subId || randomSubId(16);
  const proto = String(protocol || '').toLowerCase();
  if (proto === 'vless' || proto === 'vmess') {
    config.id =
      shared.id || randomHex(16).replace(/(.{8})(.{4})(.{4})(.{4})(.{12})/, '$1-$2-$3-$4-$5');
    if (proto === 'vless' && (raw.flow || shared.flow)) config.flow = String(raw.flow || shared.flow);
  } else if (proto === 'trojan') {
    config.password = shared.password || randomHex(12);
  } else if (proto === 'hysteria') {
    config.auth = shared.auth || randomHex(16);
  } else if (proto === 'shadowsocks') {
    config.password = shared.password || randomHex(16);
  } else {
    config.password = shared.password || randomHex(12);
  }
  return config;
}

function inboundClientsArray(inbound) {
  if (!inbound.settings || typeof inbound.settings !== 'object') inbound.settings = {};
  if (!Array.isArray(inbound.settings.clients)) inbound.settings.clients = [];
  return inbound.settings.clients;
}

export function addLegacyClientToInbound(inbound, clientConfig) {
  const copy = structuredClone(inbound);
  const clients = inboundClientsArray(copy);
  if (clients.some((client) => String(client.email) === clientConfig.email)) {
    throw new ApiError(409, 'client_exists', `客户端 ${clientConfig.email} 已绑定到该节点`);
  }
  clients.push(clientConfig);
  return buildInboundPayload(copy);
}

export function updateLegacyClientInInbound(inbound, email, patch, { remove = false } = {}) {
  const copy = structuredClone(inbound);
  const clients = inboundClientsArray(copy);
  const index = clients.findIndex((client) => String(client.email) === email);
  if (index < 0) {
    if (remove) return null;
    throw new ApiError(404, 'not_found', '客户端不在该节点中');
  }
  if (remove) {
    clients.splice(index, 1);
  } else {
    clients[index] = { ...clients[index], ...patch, email };
  }
  return buildInboundPayload(copy);
}

export function updateNodePayloadFromInput(inbound, input) {
  const patch = isPlainObject(input) ? input : {};
  const copy = structuredClone(inbound);
  if (patch.remark !== undefined) {
    const remark = String(patch.remark).trim();
    if (!remark || remark.length > MAX_NAME_LENGTH || CONTROL_PATTERN.test(remark)) {
      throw validationError('节点名称无效', [{ field: 'remark', message: `需为 1–${MAX_NAME_LENGTH} 字符` }]);
    }
    copy.remark = remark;
  }
  if (patch.port !== undefined) {
    const port = Number(patch.port);
    if (!Number.isInteger(port) || port < 1 || port > 65535) {
      throw validationError('端口无效', [{ field: 'port', message: '端口需为 1–65535 的整数' }]);
    }
    copy.port = port;
  }
  const nodeType = nodeTypeOf(copy);
  if (patch.sni !== undefined) {
    const sni = String(patch.sni).trim();
    if (!sni || sni.length > 253 || /[\s/\\]/.test(sni) || CONTROL_PATTERN.test(sni)) {
      throw validationError('SNI 无效', [{ field: 'sni', message: 'SNI/域名无效' }]);
    }
    if (nodeType === 'vless-reality') {
      const reality = copy.streamSettings?.realitySettings || {};
      reality.serverNames = [sni];
      reality.dest = `${sni}:443`;
      reality.settings = { ...(reality.settings || {}), serverName: '' };
      copy.streamSettings = { ...(copy.streamSettings || {}), realitySettings: reality };
    } else {
      copy.streamSettings = {
        ...(copy.streamSettings || {}),
        tlsSettings: { ...(copy.streamSettings?.tlsSettings || {}), serverName: sni },
      };
    }
  }
  if (nodeType === 'vless-reality') {
    const reality = copy.streamSettings?.realitySettings || {};
    if (patch.publicKey !== undefined && String(patch.publicKey).trim()) {
      reality.settings = { ...(reality.settings || {}), publicKey: String(patch.publicKey).trim() };
    }
    if (patch.privateKey !== undefined && String(patch.privateKey).trim()) {
      reality.privateKey = String(patch.privateKey).trim();
    }
    if (patch.shortId !== undefined && String(patch.shortId).trim()) {
      const shortId = String(patch.shortId).trim();
      if (!/^[a-f0-9]{2,16}$/i.test(shortId)) {
        throw validationError('Short ID 无效', [{ field: 'shortId', message: '需为 2–16 位十六进制' }]);
      }
      reality.shortIds = [shortId];
    }
    if (patch.fingerprint !== undefined && String(patch.fingerprint).trim()) {
      reality.settings = { ...(reality.settings || {}), fingerprint: String(patch.fingerprint).trim() };
    }
    copy.streamSettings = { ...(copy.streamSettings || {}), realitySettings: reality };
  }
  if (nodeType === 'hysteria2') {
    const tls = copy.streamSettings?.tlsSettings || {};
    if (patch.tlsCert !== undefined && patch.tlsKey !== undefined) {
      const cert = String(patch.tlsCert || '').trim();
      const key = String(patch.tlsKey || '').trim();
      if (Boolean(cert) !== Boolean(key)) {
        throw validationError('TLS 证书路径不完整', [{ field: 'tlsKey', message: '证书与私钥需同时填写' }]);
      }
      if (cert && key) tls.certificates = [{ certificateFile: cert, keyFile: key }];
    }
    copy.streamSettings = { ...(copy.streamSettings || {}), tlsSettings: tls };
  }
  return buildInboundPayload(copy);
}

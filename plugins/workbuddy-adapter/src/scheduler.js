/* 账号池调度：健康过滤、会话亲和、优先级/临期积分(FEFO)/余额/LRU、防撞号、错误分类与冷却。 */
import {
  ACTIVE_BINDING_WINDOW_MS,
  ANTI_COLLISION_MS,
  AUTO_REFRESH_JITTER_RATIO,
  BINDING_TTL_MS,
  EXPIRY_FEFO_WINDOW_MS,
  ERROR_THRESHOLD,
  ERROR_WINDOW_MS,
  MAX_SESSION_SWITCHES,
  OUTCOMES,
  RETRYABLE_OUTCOMES,
  SWITCH_WINDOW_MS,
  WAF_COOLDOWN_SECONDS,
} from './constants.js';
import { ApiError } from './errors.js';

const MODERATION_CODES = new Set(['11128']);
const QUOTA_WINDOW_CODES = new Set(['6004']);
const QUOTA_CODES = new Set(['14018']);
const RESTRICTED_CODES = new Set(['11140']);
const QUOTA_WORDS = [
  'insufficient_quota',
  'quota exceeded',
  'credits exhausted',
  '余额不足',
  '额度耗尽',
  '额度已用尽',
  '额度已用完',
  '积分不足',
];
const RATE_WORDS = ['超出频率限制', 'rate limit', 'too many requests', '请求过于频繁'];
const AUTH_WORDS = [
  'invalid token',
  'invalid_token',
  'login expired',
  'session expired',
  'session not found',
  'offline user session',
  'unauthorized',
  'authentication',
  'token expired',
  '登录过期',
  '未登录',
];
const RESTRICTED_WORDS = ['restricted', 'forbidden', 'access denied', '风控', '账号受限', '封禁'];
const MODERATION_WORDS = ['content moderation', 'moderation', '内容审核', 'content_filter', '内容违规'];

function lower(value) {
  return String(value ?? '').toLowerCase();
}

export function classifyError({ status = 0, code = '', message = '', transport = false } = {}) {
  const codeText = String(code ?? '').trim();
  const text = lower(message);
  if (MODERATION_CODES.has(codeText) || MODERATION_WORDS.some((word) => text.includes(word))) {
    return OUTCOMES.MODERATION;
  }
  if (QUOTA_WINDOW_CODES.has(codeText) || RATE_WORDS.some((word) => text.includes(word))) {
    return OUTCOMES.QUOTA_WINDOW;
  }
  if (QUOTA_CODES.has(codeText) || (status === 402 || status === 412) || QUOTA_WORDS.some((word) => text.includes(word))) {
    return OUTCOMES.QUOTA;
  }
  if (RESTRICTED_CODES.has(codeText) || RESTRICTED_WORDS.some((word) => text.includes(word))) {
    return OUTCOMES.RESTRICTED;
  }
  // v0.3.9：裸 403（无业务码、无受限措辞——上游 WAF 网关层 HTML 页）是 IP/指纹维度频控信号，
  // 不是账号该杀的证据：短冷却（WAF_COOLDOWN_SECONDS），与 11140 受限（长冷却）分域。
  // 教训（参考社区实现 wafip 口径）：2026-12-24 事故即网关层 HTML 401/403 无业务码，当时全按 auth 处理。
  if (status === 403) return OUTCOMES.WAF;
  if (status === 401 || AUTH_WORDS.some((word) => text.includes(word))) return OUTCOMES.AUTH;
  if (status === 403) return OUTCOMES.WAF;
  if (status === 429) return OUTCOMES.TEMPORARY;
  if (status >= 500) return OUTCOMES.ERROR;
  if (transport || status === 0) return OUTCOMES.TRANSPORT;
  if (status >= 400) return OUTCOMES.CLIENT_ERROR;
  return OUTCOMES.ERROR;
}

function headerOf(headers, name) {
  if (!headers || typeof headers !== 'object') return '';
  const target = name.toLowerCase();
  for (const [key, value] of Object.entries(headers)) {
    if (String(key).toLowerCase() === target) {
      return Array.isArray(value) ? value.join(',') : String(value ?? '');
    }
  }
  return '';
}

export function parseRetryAfter(headers, nowMs = Date.now()) {
  const raw = headerOf(headers, 'retry-after').trim();
  if (!raw) return null;
  const seconds = Number(raw);
  if (Number.isFinite(seconds)) return seconds >= 0 ? seconds : null;
  const date = Date.parse(raw);
  if (Number.isFinite(date)) return Math.max(0, Math.ceil((date - nowMs) / 1000));
  return null;
}

export function parseResetDelay(message, nowMs = Date.now()) {
  const match = /(\d{4}-\d{2}-\d{2})\s+(\d{2}:\d{2}:\d{2})(?:\s*UTC([+-]\d{1,2}))?/.exec(String(message || ''));
  if (!match) return null;
  const offsetHours = match[3] !== undefined ? Number(match[3]) : 8;
  const local = Date.parse(`${match[1]}T${match[2]}Z`);
  if (!Number.isFinite(local)) return null;
  const targetMs = local - offsetHours * 3600 * 1000;
  const delay = Math.ceil((targetMs - nowMs) / 1000);
  return delay > 0 && delay <= 7 * 86400 ? delay : null;
}

export function cooldownSecondsFor(
  outcome,
  { headers, message, defaultCooldownSeconds = 300, nowMs = Date.now() } = {},
) {
  const retryAfter = parseRetryAfter(headers, nowMs);
  if (outcome === OUTCOMES.QUOTA || outcome === OUTCOMES.QUOTA_WINDOW) {
    const seconds = retryAfter ?? parseResetDelay(message, nowMs) ?? defaultCooldownSeconds;
    return Math.max(1, Math.min(7 * 86400, Math.round(seconds)));
  }
  if (outcome === OUTCOMES.RESTRICTED) return 86400;
  if (outcome === OUTCOMES.WAF) return WAF_COOLDOWN_SECONDS;
  if (outcome === OUTCOMES.AUTH) return 300;
  if (outcome === OUTCOMES.TEMPORARY) {
    const seconds = retryAfter ?? 10;
    return Math.max(10, Math.min(86400, Math.round(seconds)));
  }
  if (outcome === OUTCOMES.ERROR) return 60;
  if (outcome === OUTCOMES.TRANSPORT) return 0;
  return 0;
}

export function isRetryableOutcome(outcome) {
  return RETRYABLE_OUTCOMES.includes(outcome);
}

function sanitizeMessage(message, max = 160) {
  return String(message ?? '')
    .replace(/[\u0000-\u001f\u007f]/g, ' ')
    .replace(/Bearer\s+\S+/gi, 'Bearer ***')
    .replace(/[A-Za-z0-9_\-.]{32,}/g, '***')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, max);
}

/** 更新账号状态（返回新对象，不修改入参）。 */
export function applyOutcome(account, outcome, options = {}) {
  const nowMs = options.nowMs ?? Date.now();
  const next = structuredClone(account);
  next.stats = {
    requests: Number(next.stats?.requests) || 0,
    successes: Number(next.stats?.successes) || 0,
    failures: Number(next.stats?.failures) || 0,
    lastOutcome: outcome,
  };
  next.stats.requests += 1;
  if (outcome === OUTCOMES.SUCCESS) {
    next.stats.successes += 1;
    next.errCount = 0;
    next.errWindowStart = 0;
    next.cooldown = { until: 0, kind: '', reason: '', setAt: 0 };
    next.authExpired = false;
    next.lastError = null;
    next.lastUsedAt = nowMs;
    return next;
  }
  next.stats.failures += 1;
  next.lastError = {
    kind: outcome,
    message: sanitizeMessage(options.message || 'upstream error'),
    at: nowMs,
  };
  const cooldownSeconds = options.cooldownSeconds ?? cooldownSecondsFor(outcome, { ...options, nowMs });
  if (outcome === OUTCOMES.QUOTA || outcome === OUTCOMES.QUOTA_WINDOW) {
    next.errCount = 0;
    next.cooldown = {
      until: nowMs + cooldownSeconds * 1000,
      kind: outcome,
      reason: 'quota',
      setAt: nowMs,
    };
    return next;
  }
  if (outcome === OUTCOMES.RESTRICTED || outcome === OUTCOMES.AUTH || outcome === OUTCOMES.TEMPORARY) {
    next.errCount = 0;
    next.cooldown = {
      until: nowMs + cooldownSeconds * 1000,
      kind: outcome,
      reason: outcome,
      setAt: nowMs,
    };
    if (outcome === OUTCOMES.AUTH && options.authExpired === true) next.authExpired = true;
    return next;
  }
  if (outcome === OUTCOMES.ERROR) {
    const windowStart = Number(next.errWindowStart) || 0;
    if (!windowStart || nowMs - windowStart > ERROR_WINDOW_MS) {
      next.errCount = 0;
      next.errWindowStart = nowMs;
    }
    next.errCount = (Number(next.errCount) || 0) + 1;
    if (next.errCount >= ERROR_THRESHOLD) {
      next.errCount = 0;
      next.errWindowStart = 0;
      next.cooldown = {
        until: nowMs + cooldownSeconds * 1000,
        kind: 'error_threshold',
        reason: 'repeated_errors',
        setAt: nowMs,
      };
    }
    return next;
  }
  // transport / moderation / client_error：记录错误，不加冷却也不累计错误阈值
  return next;
}

export function accountModelAllowed(account, model) {
  if (!model) return true;
  const allowlist = Array.isArray(account.modelAllowlist) ? account.modelAllowlist : [];
  if (allowlist.length > 0) return allowlist.includes(model);
  const models = Array.isArray(account.models) ? account.models : [];
  if (models.length > 0) {
    return models.some((item) => (typeof item === 'string' ? item : item?.id) === model);
  }
  return true;
}

/** 模型条目的图片能力：true 支持 / false 不支持 / null 未知（旧缓存或上游未声明）。 */
export function accountModelImageSupport(account, model) {
  const models = Array.isArray(account?.models) ? account.models : [];
  const entry = models.find((item) => (typeof item === 'string' ? item : item?.id) === model);
  if (!entry || typeof entry === 'string') return null;
  if (entry.supportsImages === true) return true;
  if (entry.supportsImages === false) return false;
  return null;
}

export function isAccountEligible(account, { model, realm, nowMs, triedIds, needsImages = false } = {}) {
  if (!account) return false;
  if (account.enabled === false) return false;
  if (account.authExpired === true) return false;
  if (realm && account.realm !== realm) return false;
  if (triedIds && triedIds.has(account.id)) return false;
  const coolUntil = Number(account.cooldown?.until) || 0;
  if (coolUntil > nowMs) return false;
  const remain = account.quota?.remain;
  if (typeof remain === 'number' && Number.isFinite(remain) && remain <= 0) return false;
  if (!accountModelAllowed(account, model)) return false;
  // 图片请求：模型目录明确声明不支持图片的账号跳过（未知能力的旧缓存仍尝试上游，由上游错误兜底）
  if (needsImages === true && accountModelImageSupport(account, model) === false) return false;
  return true;
}

export function bindingKeyOf(tenantScope, sessionKey, model) {
  return `${tenantScope || 'default'}|${sessionKey}|${model || 'default'}`;
}

export function pruneBindingState(state, nowMs = Date.now()) {
  const bindings = {};
  for (const [key, entry] of Object.entries(state?.bindings || {})) {
    if (!entry || typeof entry !== 'object') continue;
    const updatedAt = Number(entry.updatedAt) || 0;
    if (nowMs - updatedAt > BINDING_TTL_MS) continue;
    bindings[key] = entry;
  }
  const switchEvents = {};
  for (const [key, list] of Object.entries(state?.switchEvents || {})) {
    if (!Array.isArray(list)) continue;
    const recent = list.filter((ts) => Number.isFinite(ts) && nowMs - ts <= SWITCH_WINDOW_MS);
    if (recent.length > 0) switchEvents[key] = recent;
  }
  const entries = Object.entries(bindings);
  if (entries.length > 5000) {
    entries.sort((a, b) => (Number(b[1].updatedAt) || 0) - (Number(a[1].updatedAt) || 0));
    return {
      bindings: Object.fromEntries(entries.slice(0, 5000)),
      switchEvents,
    };
  }
  return { bindings, switchEvents };
}

export function selectAccount({
  accounts,
  model,
  realm,
  sessionKey,
  tenantScope,
  nowMs = Date.now(),
  bindingState = { bindings: {}, switchEvents: {} },
  triedIds = new Set(),
  inFlight = new Map(),
  recent429 = new Map(),
  options = {},
}) {
  const sessionAffinity = options.sessionAffinity !== false;
  const antiCollisionMs = options.antiCollisionMs ?? ANTI_COLLISION_MS;
  const maxSessionSwitches = options.maxSessionSwitches ?? MAX_SESSION_SWITCHES;
  const activeWindowMs = options.activeWindowMs ?? ACTIVE_BINDING_WINDOW_MS;
  const needsImages = options.needsImages === true;
  const random = typeof options.random === 'function' ? options.random : Math.random;
  const state = pruneBindingState(bindingState, nowMs);
  const eligible = accounts.filter((account) =>
    isAccountEligible(account, { model, realm, nowMs, triedIds, needsImages }),
  );
  const eligibleById = new Map(eligible.map((account) => [account.id, account]));

  let bindingKey = null;
  let previousBinding = null;
  let switchCount = 0;
  if (sessionAffinity && sessionKey && model) {
    bindingKey = bindingKeyOf(tenantScope, sessionKey, model);
    previousBinding = state.bindings[bindingKey] || null;
    switchCount = (state.switchEvents[bindingKey] || []).length;
    if (previousBinding) {
      const bound = eligibleById.get(previousBinding.accountId);
      if (bound) {
        state.bindings[bindingKey] = { ...previousBinding, updatedAt: nowMs };
        return {
          account: bound,
          bindingState: state,
          selectionReason: 'session_binding',
          candidateCount: eligible.length,
        };
      }
      if (switchCount >= maxSessionSwitches) {
        throw new ApiError(429, 'session_switch_limit', '会话账号切换过于频繁，请稍后重试');
      }
      delete state.bindings[bindingKey];
    }
  }

  if (eligible.length === 0) {
    return {
      account: null,
      bindingState: state,
      selectionReason: 'no_candidate',
      candidateCount: 0,
    };
  }

  const loads = new Map();
  if (model) {
    for (const entry of Object.values(state.bindings)) {
      if (!entry || entry.model !== model) continue;
      if (nowMs - (Number(entry.updatedAt) || 0) > activeWindowMs) continue;
      loads.set(entry.accountId, (loads.get(entry.accountId) || 0) + 1);
    }
  }

  const pressure = (account) =>
    Math.max(0, Number(inFlight.get(account.id)) || 0) + Math.min(2, Number(recent429.get(account.id)) || 0);

  const antiCollision = eligible.filter((account) => {
    const lastPickedAt = Number(account.lastPickedAt) || 0;
    return !lastPickedAt || nowMs - lastPickedAt >= antiCollisionMs;
  });
  const pool = antiCollision.length > 0 ? antiCollision : eligible;

  const quotaValue = (account) => {
    const remain = account.quota?.remain;
    return typeof remain === 'number' && Number.isFinite(remain) ? remain : -1;
  };
  // FEFO（先到期先用，v0.3.5）：临近到期仍可消耗的积分（默认 7 天内）越多越优先；
  // 无临期积分的账号该值为 0，自然排在有临期积分的账号之后。
  const expiringSoon = (account, windowMs = EXPIRY_FEFO_WINDOW_MS) => {
    const packages = Array.isArray(account.quota?.packages) ? account.quota.packages : [];
    let total = 0;
    for (const pkg of packages) {
      const expiresAt = Date.parse(pkg?.expiresAt);
      if (!Number.isFinite(expiresAt) || expiresAt <= nowMs) continue;
      if (expiresAt - nowMs > windowMs) continue;
      const remain = Number(pkg?.remain);
      if (Number.isFinite(remain) && remain > 0) total += remain;
    }
    return total;
  };
  const ranked = [...pool].sort((a, b) => {
    const priorityDiff = (Number(b.priority) || 0) - (Number(a.priority) || 0);
    if (priorityDiff !== 0) return priorityDiff;
    const fefoDiff = expiringSoon(b) - expiringSoon(a);
    if (fefoDiff !== 0) return fefoDiff;
    const quotaDiff = quotaValue(b) - quotaValue(a);
    if (quotaDiff !== 0) return quotaDiff;
    const lastUsedDiff = (Number(a.lastUsedAt) || 0) - (Number(b.lastUsedAt) || 0);
    if (lastUsedDiff !== 0) return lastUsedDiff;
    const pressureDiff = pressure(a) - pressure(b);
    if (pressureDiff !== 0) return pressureDiff;
    const loadDiff = (loads.get(a.id) || 0) - (loads.get(b.id) || 0);
    if (loadDiff !== 0) return loadDiff;
    return String(a.id).localeCompare(String(b.id));
  });
  // v0.3.9：选号加权随机（top-K 抽签）——排序保留 FEFO 优先级语义（头部都是「该用的号」），
  // 但从确定性的 ranked[0] 改为头部 K 名中按 8:4:1 偏好随机抽一个，消除「永远精确命中同一个号」
  // 的可预测流量模式（风控特征；参考社区实现加权随机选号口径）。K=3 且池不足 K 名时全池抽签。
  let chosen = ranked[0];
  if (ranked.length > 1) {
    const topK = ranked.slice(0, Math.min(3, ranked.length));
    const weights = topK.map((_, index) => (index === 0 ? 8 : index === 1 ? 4 : 1));
    const totalWeight = weights.reduce((sum, w) => sum + w, 0);
    let roll = random() * totalWeight;
    for (let index = 0; index < topK.length; index += 1) {
      roll -= weights[index];
      if (roll < 0) {
        chosen = topK[index];
        break;
      }
    }
  }
  if (bindingKey) {
    state.bindings[bindingKey] = {
      accountId: chosen.id,
      provider: 'workbuddy',
      model,
      updatedAt: nowMs,
    };
    if (previousBinding) {
      const list = (state.switchEvents[bindingKey] || []).filter(
        (ts) => nowMs - ts <= SWITCH_WINDOW_MS,
      );
      list.push(nowMs);
      state.switchEvents[bindingKey] = list;
    }
  }
  return {
    account: chosen,
    bindingState: state,
    selectionReason: previousBinding ? 'rebound_after_unavailable' : 'initial',
    candidateCount: eligible.length,
  };
}

export function listBindings(bindingState, nowMs = Date.now()) {
  const entries = [];
  for (const [key, entry] of Object.entries(bindingState?.bindings || {})) {
    if (!entry) continue;
    const parts = String(key).split('|');
    entries.push({
      key: parts.map((part, index) => (index === 1 ? `${part.slice(0, 8)}…` : part)).join('|'),
      sessionHash: `${String(parts[1] || '').slice(0, 8)}…`,
      tenantScope: parts[0] || 'default',
      model: entry.model || parts[2] || '',
      accountId: entry.accountId,
      updatedAt: entry.updatedAt || null,
      active: nowMs - (Number(entry.updatedAt) || 0) <= ACTIVE_BINDING_WINDOW_MS,
      switches: (bindingState?.switchEvents?.[key] || []).length,
    });
  }
  entries.sort((a, b) => (Number(b.updatedAt) || 0) - (Number(a.updatedAt) || 0));
  return entries;
}

/**
 * 自动刷新轮间隔抖动（v0.3.7）：interval ± interval × AUTO_REFRESH_JITTER_RATIO，打散固定节律
 * （2026-12-24 上游集中作废登录态的教训：整点等间隔 × 全账号齐发的批量心跳是可识别的机器模式）。
 * interval ≤ 0（off）原样返回；结果下限 1 秒，防止极短间隔被抖成 0/negative。
 */
export function jitteredIntervalMs(intervalMs, random = Math.random) {
  const base = Number(intervalMs) || 0;
  if (base <= 0) return base;
  const delta = base * AUTO_REFRESH_JITTER_RATIO;
  const jittered = Math.round(base + (random() * 2 - 1) * delta);
  return Math.max(1000, jittered);
}

/** 账号洗牌（v0.3.7，Fisher–Yates）：后台刷新批次的账号顺序随机化，避免固定顺序齐发。 */
export function shuffledIds(ids, random = Math.random) {
  const arr = Array.isArray(ids) ? ids.slice() : [];
  for (let i = arr.length - 1; i > 0; i -= 1) {
    const j = Math.floor(random() * (i + 1));
    [arr[i], arr[j]] = [arr[j], arr[i]];
  }
  return arr;
}

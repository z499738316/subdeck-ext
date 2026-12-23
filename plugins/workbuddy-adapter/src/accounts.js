/* 账号文档解析、导入校验、状态计算与脱敏视图。 */
import {
  ACCOUNT_STATUS,
  DEFAULT_REALM,
  MAX_ACCOUNTS,
  MAX_AUTH_JSON_BYTES,
  MAX_MODELS_PER_ACCOUNT,
  MAX_QUOTA_PACKAGES,
  REALMS,
} from './constants.js';
import { ApiError, validationError } from './errors.js';
import { sha256Hex } from './crypto.js';

const CONTROL_PATTERN = /[\u0000-\u001f\u007f]/;
const EMAIL_LIKE = /[\u0000-\u001f\u007f]/;

function isPlainObject(value) {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function hasForbiddenKey(value, depth = 0) {
  if (depth > 8) return true;
  if (Array.isArray(value)) return value.some((item) => hasForbiddenKey(item, depth + 1));
  if (!isPlainObject(value)) return false;
  for (const key of Object.keys(value)) {
    if (key === '__proto__' || key === 'constructor' || key === 'prototype') return true;
    if (hasForbiddenKey(value[key], depth + 1)) return true;
  }
  return false;
}

function cleanText(value, max = 120) {
  const text = String(value ?? '')
    .replace(/[\u0000-\u001f\u007f]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  return text.slice(0, max);
}

export function inferRealm(domain) {
  const value = String(domain || '').trim().toLowerCase();
  if (!value) return null;
  if (/(?:^|\.)(?:workbuddy|codebuddy)\.ai$/i.test(value)) return 'global';
  return 'cn';
}

export function validateRealm(value, fallback = DEFAULT_REALM) {
  if (value === undefined || value === null || value === '') return fallback;
  if (!REALMS.includes(value)) {
    throw validationError('区服无效', [{ field: 'realm', message: '仅支持 cn 或 global' }]);
  }
  return value;
}

export function authExpiresAt(auth) {
  if (!isPlainObject(auth)) return 0;
  const direct = Number(auth.expiresAt);
  if (Number.isFinite(direct) && direct > 0) return direct;
  const last = Number(auth.lastRefreshTime);
  const expiresIn = Number(auth.expiresIn);
  if (Number.isFinite(last) && last > 0 && Number.isFinite(expiresIn) && expiresIn > 0) {
    return last + expiresIn * 1000;
  }
  return 0;
}

export function normalizeAuthDocument(raw) {
  if (!isPlainObject(raw)) throw validationError('登录态格式无效', [{ field: 'authJson', message: '必须是 JSON 对象' }]);
  if (hasForbiddenKey(raw)) throw validationError('登录态格式无效', [{ field: 'authJson', message: '包含非法字段' }]);
  let doc = raw;
  if (!isPlainObject(doc.auth) && typeof doc.accessToken === 'string') {
    doc = { auth: doc, account: isPlainObject(doc.account) ? doc.account : {} };
  }
  if (!isPlainObject(doc.auth)) {
    throw validationError('登录态格式无效', [{ field: 'authJson', message: '缺少 auth 对象' }]);
  }
  const auth = doc.auth;
  const account = isPlainObject(doc.account) ? doc.account : {};
  const accessToken = typeof auth.accessToken === 'string' ? auth.accessToken.trim() : '';
  if (!accessToken || accessToken.length > 8192 || CONTROL_PATTERN.test(accessToken)) {
    throw validationError('登录态格式无效', [{ field: 'authJson', message: '缺少有效 accessToken' }]);
  }
  if (auth.refreshToken !== undefined && typeof auth.refreshToken !== 'string') {
    throw validationError('登录态格式无效', [{ field: 'authJson', message: 'refreshToken 格式无效' }]);
  }
  const authCopy = { ...auth, accessToken };
  if (typeof auth.refreshToken === 'string') authCopy.refreshToken = auth.refreshToken.trim();
  if (typeof auth.domain === 'string') authCopy.domain = cleanText(auth.domain, 200);
  const accountCopy = { ...account };
  for (const key of [
    'uid',
    'enterpriseId',
    'nickname',
    'type',
    'enterpriseName',
    'departmentFullName',
    'oneidAccountId',
    'idp',
  ]) {
    if (accountCopy[key] !== undefined) accountCopy[key] = cleanText(accountCopy[key], 200);
  }
  const normalized = { auth: authCopy, account: accountCopy };
  const bytes = Buffer.byteLength(JSON.stringify(normalized), 'utf8');
  if (bytes > MAX_AUTH_JSON_BYTES) {
    throw validationError('登录态过大', [{ field: 'authJson', message: '登录态 JSON 超过 64 KiB' }]);
  }
  return normalized;
}

export function extractAuthMeta(doc) {
  const auth = isPlainObject(doc?.auth) ? doc.auth : {};
  const account = isPlainObject(doc?.account) ? doc.account : {};
  return {
    uid: cleanText(account.uid, 120),
    enterpriseId: cleanText(account.enterpriseId, 120),
    nickname: cleanText(account.nickname, 80),
    accountType: cleanText(account.type, 40),
    departmentFullName: cleanText(account.departmentFullName, 200),
    oneidAccountId: cleanText(account.oneidAccountId, 200),
    idp: cleanText(account.idp, 120),
    domain: cleanText(auth.domain, 200),
    accessToken: typeof auth.accessToken === 'string' ? auth.accessToken : '',
    refreshToken: typeof auth.refreshToken === 'string' ? auth.refreshToken : '',
    tokenExpiresAt: authExpiresAt(auth),
  };
}

export function buildAuthDocument({ token, account, nowMs = Date.now() }) {
  const safeToken = isPlainObject(token) ? token : {};
  const safeAccount = isPlainObject(account) ? account : {};
  const expiresIn = Number(safeToken.expiresIn) || 0;
  let refreshExpiresIn = Number(safeToken.refreshExpiresIn) || 0;
  if (refreshExpiresIn <= 0) refreshExpiresIn = 7_776_000;
  const auth = {
    accessToken: String(safeToken.accessToken || ''),
    refreshToken: String(safeToken.refreshToken || ''),
    tokenType: cleanText(safeToken.tokenType, 40) || 'Bearer',
    domain: cleanText(safeToken.domain, 200),
    lastRefreshTime: nowMs,
  };
  if (expiresIn > 0) {
    auth.expiresIn = expiresIn;
    auth.expiresAt = nowMs + expiresIn * 1000;
  }
  auth.refreshExpiresIn = refreshExpiresIn;
  auth.refreshExpiresAt = nowMs + refreshExpiresIn * 1000;
  const accountDoc = {
    uid: cleanText(safeAccount.uid, 120),
    enterpriseId: cleanText(safeAccount.enterpriseId, 120),
    nickname: cleanText(safeAccount.nickname, 80),
  };
  for (const key of ['type', 'enterpriseName', 'departmentFullName', 'oneidAccountId', 'idp']) {
    if (safeAccount[key] !== undefined && safeAccount[key] !== null && safeAccount[key] !== '') {
      accountDoc[key] = cleanText(safeAccount[key], key === 'type' || key === 'idp' ? 40 : 200);
    }
  }
  return { auth, account: accountDoc };
}

export function parseAccountImport(body, { defaultRealm = DEFAULT_REALM } = {}) {
  if (!isPlainObject(body)) throw validationError('请求体必须是对象');
  const fieldErrors = [];
  let raw = body.authJson;
  if (typeof raw === 'string') {
    const text = raw.trim();
    if (!text) fieldErrors.push({ field: 'authJson', message: '请粘贴 .info 登录态 JSON' });
    else if (Buffer.byteLength(text, 'utf8') > MAX_AUTH_JSON_BYTES) {
      fieldErrors.push({ field: 'authJson', message: '登录态 JSON 超过 64 KiB' });
    } else {
      try {
        raw = JSON.parse(text);
      } catch {
        fieldErrors.push({ field: 'authJson', message: '不是合法 JSON' });
        raw = null;
      }
    }
  }
  if (fieldErrors.length > 0) throw validationError('账号导入参数校验失败', fieldErrors);
  const doc = normalizeAuthDocument(raw);
  const meta = extractAuthMeta(doc);
  const realm =
    body.realm !== undefined && body.realm !== ''
      ? validateRealm(body.realm, defaultRealm)
      : inferRealm(meta.domain) || validateRealm(defaultRealm, 'cn');
  const label = cleanText(body.label || meta.nickname || meta.uid || 'WorkBuddy 账号', 60);
  if (!label) fieldErrors.push({ field: 'label', message: '账号名称不能为空' });
  const note = cleanText(body.note, 200);
  const priorityRaw = body.priority === undefined ? 0 : Number(body.priority);
  if (!Number.isInteger(priorityRaw) || priorityRaw < -100 || priorityRaw > 100) {
    fieldErrors.push({ field: 'priority', message: '优先级需为 -100 到 100 的整数' });
  }
  if (fieldErrors.length > 0) throw validationError('账号导入参数校验失败', fieldErrors);
  return { doc, meta, realm, label, note, priority: priorityRaw };
}

export function validateAccountPatch(body) {
  if (!isPlainObject(body)) throw validationError('请求体必须是对象');
  const fieldErrors = [];
  const patch = {};
  if (body.label !== undefined) {
    const label = cleanText(body.label, 60);
    if (!label) fieldErrors.push({ field: 'label', message: '账号名称不能为空' });
    else patch.label = label;
  }
  if (body.note !== undefined) patch.note = cleanText(body.note, 200);
  if (body.enabled !== undefined) {
    if (typeof body.enabled !== 'boolean') fieldErrors.push({ field: 'enabled', message: 'enabled 必须是布尔值' });
    else patch.enabled = body.enabled;
  }
  if (body.priority !== undefined) {
    const priority = Number(body.priority);
    if (!Number.isInteger(priority) || priority < -100 || priority > 100) {
      fieldErrors.push({ field: 'priority', message: '优先级需为 -100 到 100 的整数' });
    } else patch.priority = priority;
  }
  if (body.maxConcurrency !== undefined) {
    const limit = Number(body.maxConcurrency);
    if (!Number.isInteger(limit) || limit < 1 || limit > 50) {
      fieldErrors.push({ field: 'maxConcurrency', message: '并发上限需为 1–50 的整数' });
    } else patch.maxConcurrency = limit;
  }
  if (body.rpm !== undefined) {
    const rpm = Number(body.rpm);
    if (!Number.isInteger(rpm) || rpm < 0 || rpm > 6000) {
      fieldErrors.push({ field: 'rpm', message: 'RPM 需为 0–6000 的整数（0 不限）' });
    } else patch.rpm = rpm;
  }
  if (body.modelAllowlist !== undefined) {
    if (!Array.isArray(body.modelAllowlist) || body.modelAllowlist.length > 100) {
      fieldErrors.push({ field: 'modelAllowlist', message: '模型白名单最多 100 项' });
    } else {
      const list = [];
      for (const item of body.modelAllowlist) {
        if (typeof item !== 'string' || !item.trim() || item.length > 120 || CONTROL_PATTERN.test(item)) {
          fieldErrors.push({ field: 'modelAllowlist', message: '模型名格式无效' });
          break;
        }
        const value = item.trim();
        if (!list.includes(value)) list.push(value);
      }
      patch.modelAllowlist = list;
    }
  }
  if (fieldErrors.length > 0) throw validationError('账号参数校验失败', fieldErrors);
  if (Object.keys(patch).length === 0) throw validationError('没有可更新字段', [{ field: 'patch', message: '请至少修改一项' }]);
  return patch;
}

export function normalizeModels(rawModels) {
  if (!Array.isArray(rawModels)) return [];
  const out = [];
  const seen = new Set();
  for (const item of rawModels) {
    if (out.length >= MAX_MODELS_PER_ACCOUNT) break;
    let model;
    if (typeof item === 'string') model = { id: item.trim() };
    else if (isPlainObject(item)) {
      model = {
        id: cleanText(item.id || item.model || item.name, 120),
        name: cleanText(item.name || item.id || item.model, 120),
      };
      if (item.credits !== undefined) model.credits = cleanText(item.credits, 120);
      if (item.creditMultiplier !== undefined) model.creditMultiplier = Number(item.creditMultiplier);
      // v0.3.0：保留上游模型目录的图片能力声明（supportsImages），供图片请求筛选账号与 /v1/models 能力透出
      if (typeof item.supportsImages === 'boolean') model.supportsImages = item.supportsImages;
      else if (typeof item.supports_images === 'boolean') model.supportsImages = item.supports_images;
    } else continue;
    if (!model.id || model.id.length > 120 || CONTROL_PATTERN.test(model.id) || seen.has(model.id)) continue;
    seen.add(model.id);
    out.push(model);
  }
  return out;
}

export function computeAccountStatus(account, nowMs = Date.now()) {
  if (account.enabled === false) return { status: ACCOUNT_STATUS.DISABLED, cooldownRemainingSeconds: 0 };
  if (account.authExpired === true) return { status: ACCOUNT_STATUS.AUTH_EXPIRED, cooldownRemainingSeconds: 0 };
  const coolUntil = Number(account.cooldown?.until) || 0;
  if (coolUntil > nowMs) {
    return {
      status: ACCOUNT_STATUS.COOLING,
      cooldownRemainingSeconds: Math.ceil((coolUntil - nowMs) / 1000),
      cooldownKind: account.cooldown?.kind || 'cooldown',
    };
  }
  const remain = account.quota?.remain;
  if (typeof remain === 'number' && Number.isFinite(remain) && remain <= 0) {
    return { status: ACCOUNT_STATUS.QUOTA_EXHAUSTED, cooldownRemainingSeconds: 0 };
  }
  return { status: ACCOUNT_STATUS.ACTIVE, cooldownRemainingSeconds: 0 };
}

export function maskIdentifier(value, visible = 4) {
  const text = String(value || '');
  if (!text) return '';
  if (text.length <= visible * 2) return `${text.slice(0, 1)}***`;
  return `${text.slice(0, visible)}***${text.slice(-2)}`;
}

export function publicAccount(account, nowMs = Date.now()) {
  const state = computeAccountStatus(account, nowMs);
  return {
    id: account.id,
    label: account.label,
    note: account.note || '',
    realm: account.realm,
    nickname: account.nickname || '',
    uidMasked: maskIdentifier(account.uid || ''),
    domain: account.domain || '',
    accountType: account.accountType || '',
    enterpriseIdMasked: maskIdentifier(account.enterpriseId || ''),
    enabled: account.enabled !== false,
    priority: Number(account.priority) || 0,
    maxConcurrency: Number(account.maxConcurrency) || 3,
    rpm: Number(account.rpm) || 0,
    modelAllowlist: Array.isArray(account.modelAllowlist) ? account.modelAllowlist : [],
    models: Array.isArray(account.models) ? account.models : [],
    modelsUpdatedAt: account.modelsUpdatedAt || null,
    quota: {
      total: account.quota?.total ?? null,
      remain: account.quota?.remain ?? null,
      updatedAt: account.quota?.updatedAt || null,
      expiresAt: account.quota?.expiresAt || null,
      packages: Array.isArray(account.quota?.packages)
        ? account.quota.packages
            .filter((item) => isPlainObject(item) && typeof item.remain === 'number' && Number.isFinite(item.remain))
            .slice(0, MAX_QUOTA_PACKAGES)
            .map((item) => ({
              name: cleanText(item.name, 80),
              total: typeof item.total === 'number' && Number.isFinite(item.total) ? item.total : null,
              remain: item.remain,
              expiresAt: typeof item.expiresAt === 'string' && item.expiresAt ? item.expiresAt : null,
            }))
        : [],
    },
    status: state.status,
    cooldown: {
      kind: account.cooldown?.kind || '',
      until: Number(account.cooldown?.until) || 0,
      reason: account.cooldown?.reason || '',
      remainingSeconds: state.cooldownRemainingSeconds || 0,
    },
    authExpired: account.authExpired === true,
    tokenExpiresAt: account.authExpiresAt || null,
    lastError: account.lastError || null,
    lastUsedAt: account.lastUsedAt || null,
    lastPickedAt: account.lastPickedAt || null,
    createdAt: account.createdAt || null,
    updatedAt: account.updatedAt || null,
    stats: {
      requests: Number(account.stats?.requests) || 0,
      successes: Number(account.stats?.successes) || 0,
      failures: Number(account.stats?.failures) || 0,
      lastOutcome: account.stats?.lastOutcome || '',
    },
  };
}

export function attachAuthDocument(account, doc) {
  account.authCipher = null;
  account.uid = cleanText(doc?.account?.uid, 120);
  account.enterpriseId = cleanText(doc?.account?.enterpriseId, 120);
  account.nickname = cleanText(doc?.account?.nickname, 80);
  account.accountType = cleanText(doc?.account?.type, 40);
  account.departmentFullName = cleanText(doc?.account?.departmentFullName, 200);
  account.oneidAccountId = cleanText(doc?.account?.oneidAccountId, 200);
  account.idp = cleanText(doc?.account?.idp, 120);
  account.domain = cleanText(doc?.auth?.domain, 200);
  account.authExpiresAt = authExpiresAt(doc?.auth);
  account.authExpired = false;
  account.authUpdatedAt = new Date().toISOString();
  return account;
}

export function dedupeKeyForAccount(account) {
  if (account.uid) return `uid:${account.realm}:${account.uid}`;
  if (account.domain && account.nickname) {
    return `meta:${account.realm}:${account.domain}:${account.nickname}`;
  }
  return `acc:${account.id}:${sha256Hex(account.id).slice(0, 8)}`;
}

export function assertAccountCapacity(accounts) {
  if (accounts.length >= MAX_ACCOUNTS) {
    throw new ApiError(409, 'account_limit', `最多支持 ${MAX_ACCOUNTS} 个账号`);
  }
}

export function sanitizeErrorMessage(value, max = 160) {
  const text = String(value ?? '')
    .replace(/[\u0000-\u001f\u007f]/g, ' ')
    .replace(/Bearer\s+[^\s]+/gi, 'Bearer ***')
    .replace(/[A-Za-z0-9_\-.]{32,}/g, '***')
    .replace(/\s+/g, ' ')
    .trim();
  return text.slice(0, max);
}

export { cleanText, isPlainObject, EMAIL_LIKE };

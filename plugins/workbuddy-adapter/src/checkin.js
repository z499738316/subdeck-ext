/* 每日自动签到（v0.2.4）：排程、单账号流程、业务码分类、记录文件与视图投影。
 * 独立模块——不触碰网关记账 / 冷却 / 会话亲和路径（T-08）。
 *
 * 安全红线落点（prep/security-threats.md）：
 * - T-03 互斥：进程内同步 check-and-set（activeFlow + lastFlowAt，acquire 内无 await）；持久化记录只是崩溃安全层；
 *   锁在 finally / stop 中无条件释放。
 * - T-04 频率特征是代码约束：窗口 / 日界 / 串行 / 间隔 / 限次 / 单流程请求上限全部是下方模块常量；
 *   每个流程的首次上游调用之前在 acquire 的同一段同步代码里复核；日界用固定 UTC+8 算术，不用容器时区 API。
 * - T-05 后台任务全异常捕获；stop() 置停止标志、清计时器、清互斥；停止后零上游调用、零写盘。
 * - T-06 记录文件字段白名单、独立文件原子写；损坏 fail-closed（D-7）；开关文件损坏按关闭（D-6）。
 * - T-07 三源错误分类：宿主 API 错误只看原始 error.code；存储阶段异常不发请求、不改 authExpired；上游按 HTTP 状态 + 业务码。
 * - T-08 对 accounts.json 的写入只有两处锁内窄合并：登录失效（authExpired + 冷却）、签到成功后的余额同步（仅 quota）。
 * - T-09 日志字段白名单：账号 id、触发方式、步骤、类别、业务码、HTTP 状态、尝试序号、耗时；不含 uid / 令牌 / 上游原文。
 */
import { randomInt as cryptoRandomInt } from 'node:crypto';
import { randomHex } from './crypto.js';
import { OUTCOMES } from './constants.js';
import { ApiError, conflict } from './errors.js';
import { classifyError, cooldownSecondsFor, parseRetryAfter } from './scheduler.js';

/** 签到阈值（全部为模块常量：不进 configSchema、不接受请求参数）。 */
export const CHECKIN_LIMITS = Object.freeze({
  UTC8_OFFSET_MS: 8 * 3600 * 1000,
  DAY_MS: 86400 * 1000,
  WINDOW_START_MS: 8 * 3600 * 1000, // 北京时间 08:00
  WINDOW_END_MS: 10 * 3600 * 1000, // 北京时间 10:00（不含）
  FLOW_GAP_MIN_MS: 2_000, // 同账号任意两次流程 / 相邻两个流程的最小间隔
  FLOW_GAP_MAX_MS: 5_000, // 相邻流程随机间隔上界（含）
  CATCHUP_DELAY_MIN_MS: 1_000, // 窗口内恢复 / 重开后的补跑延迟下界
  CATCHUP_DELAY_MAX_MS: 5_000,
  MAX_AUTO_ATTEMPTS_PER_DAY: 2,
  MAX_MANUAL_ATTEMPTS_PER_DAY: 6,
  MAX_REQUESTS_PER_FLOW: 3, // 状态、领取、回读各至多 1 次
  REQUEST_TIMEOUT_MS: 5_000, // 签到专用单请求超时（T-14：同步接口最坏 刷新+状态+领取+回读+余额 = 5 × 5s = 25s < 宿主 30s）
  RETRY_BACKOFF_MIN_MS: 60_000,
  RETRY_BACKOFF_MAX_MS: 180_000,
  TIMER_DELAY_MAX_MS: 24 * 3600 * 1000, // 计时器延迟上限（分段续约），防 2^31-1 溢出
  RECORDS_KEEP_DAYS: 3,
  RUNS_KEEP: 5,
  MAX_CREDITS: 1e6,
  WARN_THROTTLE_MS: 60_000,
});

/** 结果类别（记录文件 status 字段枚举）。 */
export const CHECKIN_KINDS = Object.freeze({
  SUCCESS: 'success',
  ALREADY: 'already',
  NOT_ELIGIBLE: 'not_eligible',
  ACTIVITY_ENDED: 'activity_ended',
  ACTIVITY_INACTIVE: 'activity_inactive',
  ENTERPRISE_UNSUPPORTED: 'enterprise_unsupported',
  UNCONFIRMED: 'unconfirmed',
  AUTH_EXPIRED: 'auth_expired',
  RATE_LIMITED: 'rate_limited',
  TRANSIENT: 'transient',
  RESTRICTED: 'restricted',
  HOST_DENIED: 'host_denied',
  CREDENTIAL: 'credential',
  BIZ_FAILED: 'biz_failed',
  RUNNING: 'running',
});

const KIND_SET = new Set(Object.values(CHECKIN_KINDS));
/** 预期内的非成功终态（不告警，日志级别 info）。 */
const CHECKIN_QUIET_KINDS = new Set([CHECKIN_KINDS.SUCCESS, CHECKIN_KINDS.ALREADY, CHECKIN_KINDS.ACTIVITY_INACTIVE]);

/** 视图 12 态（02-ui §3.1；账号视图 checkin.status 的取值集合）。 */
export const CHECKIN_VIEW_STATUS = Object.freeze([
  'none',
  'scheduled',
  'running',
  'success',
  'success_delayed',
  'failed',
  'unconfirmed',
  'not_eligible',
  'activity_ended',
  'activity_inactive',
  'enterprise_unsupported',
  'auth_expired',
]);

/** 账号视图签到字段白名单（T-06.9）：viewFor 的输出键集恰好等于此表；不含 uid / 昵称 / 企业 ID / 令牌 / 上游原文。 */
export const CHECKIN_VIEW_FIELDS = Object.freeze([
  'status',
  'detail',
  'bizCode',
  'httpStatus',
  'credits',
  'creditDelayed',
  'lastAt',
  'prevAt',
  'prevStatus',
  'prevCredits',
  'attempts',
  'manualAttempts',
  'nextAutoAt',
  'scheduledAt',
  'skipReason',
  'recordsError',
]);
/** 自动可重试（仅瞬时类，且仅一次）。 */
const RETRYABLE_KINDS = new Set([CHECKIN_KINDS.RATE_LIMITED, CHECKIN_KINDS.TRANSIENT]);
/** 手动零请求的当日终态（06 D-3；活动未开放按 D-10③ 允许手动再试）。 */
const MANUAL_TERMINAL_KINDS = new Set([
  CHECKIN_KINDS.SUCCESS,
  CHECKIN_KINDS.ALREADY,
  CHECKIN_KINDS.NOT_ELIGIBLE,
  CHECKIN_KINDS.ACTIVITY_ENDED,
  CHECKIN_KINDS.ENTERPRISE_UNSUPPORTED,
]);
const TRIGGERS = new Set(['auto', 'manual', 'run']);
/** 明确登录类业务码（HTTP 401 与 AUTH 词表命中之外的补充；国际版未登录码）。 */
const AUTH_BIZ_CODES = new Set([40100]);
const ENTERPRISE_WORDS = ['企业', 'enterprise'];
const HOST_POLICY_WORDS = ['内网', '元数据'];
const ACCOUNT_ID_SHAPE = /^acc_[a-f0-9]{16}$/;
const DAY_KEY_SHAPE = /^\d{4}-\d{2}-\d{2}$/;

const ERROR_MESSAGES = Object.freeze({
  records_corrupt: '签到记录文件异常，已停止自动与手动签到；请按文档恢复该文件',
  not_found: '账号不存在',
  in_progress: '该账号正在签到，请稍候',
  pool_busy: '已有签到流程进行中，请稍候',
  too_frequent: '签到操作过于频繁，请稍候',
  enterprise: '企业账号不支持签到',
  auth_expired: '账号需重新授权后才能签到',
  disabled: '账号已停用，不参与签到',
  manual_limit: '已达今日手动签到次数上限',
  run_in_progress: '已有全部签到在进行中',
  settings_invalid: '请求体须为 {autoCheckinEnabled: boolean}，且不接受其它字段',
  not_ready: '插件正在停止，请稍后重试',
});

function isPlainObject(value) {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

// ---------- 时间（固定 UTC+8 算术；禁止 getHours/getDate/toLocaleDateString） ----------

export function dayKeyOf(nowMs) {
  return new Date(nowMs + CHECKIN_LIMITS.UTC8_OFFSET_MS).toISOString().slice(0, 10);
}

export function dayStartMs(dayKey) {
  return Date.parse(`${dayKey}T00:00:00Z`) - CHECKIN_LIMITS.UTC8_OFFSET_MS;
}

export function windowOf(nowMs) {
  const start = dayStartMs(dayKeyOf(nowMs)) + CHECKIN_LIMITS.WINDOW_START_MS;
  return { start, end: start + (CHECKIN_LIMITS.WINDOW_END_MS - CHECKIN_LIMITS.WINDOW_START_MS) };
}

/** 计时器延迟：有限非负整数且 ≤ 上限（T-04.4）；NaN / 负数 → 0，由回调内的执行时复核兜底。 */
export function safeTimerDelay(targetMs, nowMs) {
  const diff = Number(targetMs) - Number(nowMs);
  if (!Number.isFinite(diff) || diff <= 0) return 0;
  return Math.min(Math.ceil(diff), CHECKIN_LIMITS.TIMER_DELAY_MAX_MS);
}

// ---------- 上游响应提取与分类（纯函数；上游文案只在内存中做关键词判定，不落盘不入日志） ----------

/** 业务码：数字与字符串双态；非整数 → undefined（按未知处理）。 */
function bizCodeOf(json) {
  if (!isPlainObject(json) || json.code === undefined || json.code === null) return undefined;
  if (Number.isInteger(json.code)) return json.code;
  if (typeof json.code === 'string') {
    const text = json.code.trim();
    if (/^-?\d{1,9}$/.test(text)) return Number(text);
  }
  return undefined;
}

function messageOf(json) {
  if (!isPlainObject(json)) return '';
  if (typeof json.msg === 'string') return json.msg;
  if (typeof json.message === 'string') return json.message;
  return '';
}

/** 现有 AUTH 词表命中（复用 scheduler.classifyError 的纯判断，不走记账路径）。 */
function isAuthMessage(message) {
  return classifyError({ status: 0, code: '', message: String(message || '') }) === OUTCOMES.AUTH;
}

function dataOf(json) {
  return isPlainObject(json) && isPlainObject(json.data) ? json.data : {};
}

function finiteOrNull(value) {
  const number = Number(value);
  return Number.isFinite(number) && number > 0 ? number : null;
}

function validCredits(value) {
  if (typeof value !== 'number' || !Number.isFinite(value)) return null;
  return value >= 0 && value <= CHECKIN_LIMITS.MAX_CREDITS ? value : null;
}

/** 积分取值链（硬规则 2）：本次 credit → daily_credit + bonus_credit → 空；不写死 100。 */
export function extractCredits(json) {
  const data = dataOf(json);
  const delayed = data.credit_delayed === true || data.creditDelayed === true;
  const credit = validCredits(data.credit) ?? validCredits(data.today_credit);
  if (credit !== null && credit > 0) return { credits: credit, creditDelayed: delayed };
  const sum = (validCredits(data.daily_credit) ?? 0) + (validCredits(data.bonus_credit) ?? 0);
  return { credits: sum > 0 ? sum : null, creditDelayed: delayed };
}

function result(kind, extra = {}) {
  const retry = Number(extra.retryAfterMs);
  return {
    kind,
    bizCode: Number.isInteger(extra.bizCode) ? extra.bizCode : null,
    httpStatus: Number.isInteger(extra.httpStatus) ? extra.httpStatus : null,
    credits: validCredits(extra.credits),
    creditDelayed: extra.creditDelayed === true,
    retryAfterMs: Number.isFinite(retry) && retry > 0 ? Math.round(retry) : null,
  };
}

function retryAfterMsOf(headers, nowMs) {
  const seconds = parseRetryAfter(headers, nowMs);
  return Number.isFinite(seconds) && seconds > 0 ? seconds * 1000 : null;
}

/** 宿主 API 抛出的错误（带 error.code）→ 类别：只看原始 code，不用映射后的 HTTP 状态（T-07.3）。 */
export function classifyHostError(error) {
  const code = String(error?.code || '');
  const message = String(error?.message || '');
  if (code === 'permission_denied' || code === 'invalid_params') return result(CHECKIN_KINDS.HOST_DENIED);
  if (code === 'network_denied' && HOST_POLICY_WORDS.some((word) => message.includes(word))) {
    return result(CHECKIN_KINDS.HOST_DENIED);
  }
  // rate_limited / 超时 / 网络 / 宿主内部错误：瞬时退避，绝不立即重试（T-04.7）
  if (code === 'rate_limited') return result(CHECKIN_KINDS.RATE_LIMITED);
  return result(CHECKIN_KINDS.TRANSIENT);
}

/** HTTP 401 / 登录类文案 / 登录类业务码 → 需重新授权；裸 403 → 受限类失败（06 D-4）。 */
function authOrRestricted(status, json) {
  const code = bizCodeOf(json);
  if (status === 401 || AUTH_BIZ_CODES.has(code) || isAuthMessage(messageOf(json))) {
    return result(CHECKIN_KINDS.AUTH_EXPIRED, { bizCode: code, httpStatus: status });
  }
  return result(CHECKIN_KINDS.RESTRICTED, { bizCode: code, httpStatus: status });
}

/**
 * 状态查询 → 类别；可领取时 kind 为 'proceed'。
 * 404 = 该区服无此活动端点 → 活动未开放（AC-06.2 静默跳过）；5xx / 网络 / 不可解析 / 其它 4xx = 瞬时（CK06-04）。
 */
export function classifyStatusResponse(res, { nowMs = 0 } = {}) {
  const status = Number(res?.status) || 0;
  const json = res?.parseOk ? res.json : null;
  if (status === 401 || status === 403) return authOrRestricted(status, json);
  if (status === 429) return result(CHECKIN_KINDS.RATE_LIMITED, { httpStatus: status, retryAfterMs: retryAfterMsOf(res?.headers, nowMs) });
  if (status === 404) return result(CHECKIN_KINDS.ACTIVITY_INACTIVE, { httpStatus: status });
  if (status < 200 || status >= 300 || !json) return result(CHECKIN_KINDS.TRANSIENT, { httpStatus: status || null });
  const data = dataOf(json);
  if (data.active === false) return result(CHECKIN_KINDS.ACTIVITY_INACTIVE, { httpStatus: status });
  if (data.today_checked_in === true || data.todayCheckedIn === true) return result(CHECKIN_KINDS.ALREADY, { httpStatus: status });
  return result('proceed', { httpStatus: status });
}

/** 回读状态（7c / 2xx 不可解析）：仅 today_checked_in 为真 → 已签；其余一律未确认。 */
export function classifyRereadResponse(res) {
  const status = Number(res?.status) || 0;
  const data = dataOf(res?.parseOk ? res.json : null);
  if (status >= 200 && status < 300 && (data.today_checked_in === true || data.todayCheckedIn === true)) {
    return result(CHECKIN_KINDS.ALREADY, { httpStatus: status });
  }
  return result(CHECKIN_KINDS.UNCONFIRMED, { httpStatus: status || null });
}

/**
 * 领取 → 类别（AC-02 表行 3–12；硬规则 1：绝不仅凭 10001 / 14001 记已签）；需回读时 kind 为 'reread'。
 * 顺序：401/403 → 429 → 5xx → 行 7a（400 + 10001 + 企业文案）→ 登录类业务码 / 文案 → 2xx/400/409 业务码 → 其它 4xx 未知失败。
 */
export function classifyClaimResponse(res, { nowMs = 0 } = {}) {
  const status = Number(res?.status) || 0;
  const json = res?.parseOk ? res.json : null;
  const code = bizCodeOf(json);
  if (status === 401 || status === 403) return authOrRestricted(status, json);
  if (status === 429) return result(CHECKIN_KINDS.RATE_LIMITED, { bizCode: code, httpStatus: status, retryAfterMs: retryAfterMsOf(res?.headers, nowMs) });
  if (status >= 500) return result(CHECKIN_KINDS.TRANSIENT, { bizCode: code, httpStatus: status }); // 含 10001 瞬时（行 7b）
  // 行 7a（HTTP 400 + 10001 + 企业拒绝文案）是文档化的特定形态，先于通用登录文案词表判定：
  // 词表只是启发式，D-4 的目标是避免误踢健康账号，特定形态优先；HTTP 401/403 仍最优先（见上）。
  if (code === 10001 && status === 400 && ENTERPRISE_WORDS.some((word) => messageOf(json).toLowerCase().includes(word))) {
    return result(CHECKIN_KINDS.ENTERPRISE_UNSUPPORTED, { bizCode: code, httpStatus: status });
  }
  if (AUTH_BIZ_CODES.has(code) || isAuthMessage(messageOf(json))) {
    return result(CHECKIN_KINDS.AUTH_EXPIRED, { bizCode: code, httpStatus: status || null });
  }
  const okStatus = status >= 200 && status < 300;
  if (code === undefined) {
    // 2xx 但响应体不可解析 / 无业务码（T-13.3）：不记成功、不盲目重试，走一次回读
    if (okStatus) return result('reread', { httpStatus: status });
    return result(CHECKIN_KINDS.BIZ_FAILED, { httpStatus: status || null });
  }
  if (okStatus || status === 400 || status === 409) {
    if (code === 0) {
      if (!okStatus) return result(CHECKIN_KINDS.BIZ_FAILED, { bizCode: code, httpStatus: status });
      return result(CHECKIN_KINDS.SUCCESS, { bizCode: 0, httpStatus: status, ...extractCredits(json) });
    }
    if (code === 1001) return result(CHECKIN_KINDS.ALREADY, { bizCode: code, httpStatus: status });
    if (code === 1002) return result(CHECKIN_KINDS.NOT_ELIGIBLE, { bizCode: code, httpStatus: status });
    if (code === 1003) return result(CHECKIN_KINDS.ACTIVITY_ENDED, { bizCode: code, httpStatus: status });
    if (code === 10001) return result('reread', { bizCode: code, httpStatus: status }); // 行 7c（行 7a 已在上方先行判定）
    return result(CHECKIN_KINDS.BIZ_FAILED, { bizCode: code, httpStatus: status }); // 14001 与未知码：不猜测
  }
  return result(CHECKIN_KINDS.BIZ_FAILED, { bizCode: code, httpStatus: status });
}

export function isRetryableKind(kind) {
  return RETRYABLE_KINDS.has(kind);
}

export function isManualTerminalKind(kind) {
  return MANUAL_TERMINAL_KINDS.has(kind);
}

/** 记录类别 → 视图 12 态（02-ui §3.1）。 */
export function viewStatusOf(kind, creditDelayed = false) {
  if (kind === CHECKIN_KINDS.SUCCESS) return creditDelayed ? 'success_delayed' : 'success';
  if (kind === CHECKIN_KINDS.ALREADY) return 'success';
  if (kind === CHECKIN_KINDS.NOT_ELIGIBLE) return 'not_eligible';
  if (kind === CHECKIN_KINDS.ACTIVITY_ENDED) return 'activity_ended';
  if (kind === CHECKIN_KINDS.ACTIVITY_INACTIVE) return 'activity_inactive';
  if (kind === CHECKIN_KINDS.ENTERPRISE_UNSUPPORTED) return 'enterprise_unsupported';
  if (kind === CHECKIN_KINDS.AUTH_EXPIRED) return 'auth_expired';
  if (kind === CHECKIN_KINDS.UNCONFIRMED) return 'unconfirmed';
  return 'failed';
}

// ---------- 记录文件（字段白名单 + 读入校验；T-06） ----------

function blankRecord(day) {
  return {
    day,
    scheduledAt: null,
    autoAttempts: 0,
    manualAttempts: 0,
    status: 'none',
    pending: false,
    at: null,
    bizCode: null,
    httpStatus: null,
    credits: null,
    creditDelayed: false,
    retryAt: null,
    trigger: null,
  };
}

/**
 * 读入校验：可解析但字段非法的条目按「已尝试、未确认」处理，绝不当成新记录（T-06.5）。
 * 返回 null 表示无记录。
 */
export function normalizeRecord(raw, day) {
  if (!isPlainObject(raw)) return null;
  const autoAttempts = Number.isInteger(raw.autoAttempts) && raw.autoAttempts >= 0 ? raw.autoAttempts : -1;
  const manualAttempts = Number.isInteger(raw.manualAttempts) && raw.manualAttempts >= 0 ? raw.manualAttempts : -1;
  const statusOk = typeof raw.status === 'string' && (KIND_SET.has(raw.status) || raw.status === 'none');
  const dayOk = raw.day === undefined || raw.day === day;
  if (!dayOk || autoAttempts < 0 || manualAttempts < 0 || !statusOk) {
    return {
      ...blankRecord(day),
      autoAttempts: Math.max(1, autoAttempts),
      manualAttempts: Math.max(0, manualAttempts),
      status: CHECKIN_KINDS.UNCONFIRMED,
      at: finiteOrNull(raw.at),
    };
  }
  return {
    day,
    scheduledAt: finiteOrNull(raw.scheduledAt),
    autoAttempts: Math.min(autoAttempts, CHECKIN_LIMITS.MAX_AUTO_ATTEMPTS_PER_DAY + 2),
    manualAttempts: Math.min(manualAttempts, CHECKIN_LIMITS.MAX_MANUAL_ATTEMPTS_PER_DAY + 2),
    // 崩溃残留的 running 保留 pending 语义：视图按「在途 → running，否则未确认」判定
    status: raw.status === CHECKIN_KINDS.RUNNING ? CHECKIN_KINDS.UNCONFIRMED : raw.status,
    pending: raw.pending === true,
    at: finiteOrNull(raw.at),
    bizCode: Number.isInteger(raw.bizCode) ? raw.bizCode : null,
    httpStatus: Number.isInteger(raw.httpStatus) ? raw.httpStatus : null,
    credits: validCredits(raw.credits),
    creditDelayed: raw.creditDelayed === true,
    retryAt: finiteOrNull(raw.retryAt),
    trigger: TRIGGERS.has(raw.trigger) ? raw.trigger : null,
  };
}

function emptyRecords() {
  return { version: 1, days: {}, last: {}, runs: [] };
}

/** 顶层结构校验：version / days / last / runs 形状不符 → null（视为损坏，fail-closed）。 */
export function normalizeRecords(raw) {
  if (raw === null || raw === undefined) return emptyRecords();
  if (!isPlainObject(raw) || raw.version !== 1) return null;
  if (raw.days !== undefined && !isPlainObject(raw.days)) return null;
  if (raw.last !== undefined && !isPlainObject(raw.last)) return null;
  if (raw.runs !== undefined && !Array.isArray(raw.runs)) return null;
  return {
    version: 1,
    days: isPlainObject(raw.days) ? raw.days : {},
    last: isPlainObject(raw.last) ? raw.last : {},
    runs: Array.isArray(raw.runs) ? raw.runs : [],
  };
}

export function normalizeSettings(raw) {
  // 缺失 → 默认开启（D-2）；存在但非法 → null（调用方按关闭 fail-closed，D-6）
  if (raw === null || raw === undefined) return { autoCheckinEnabled: true };
  if (!isPlainObject(raw) || typeof raw.autoCheckinEnabled !== 'boolean') return null;
  return { autoCheckinEnabled: raw.autoCheckinEnabled };
}

/** 默认退避：[下限, 上限] 内随机毫秒。 */
function defaultBackoffMs(random) {
  return random(CHECKIN_LIMITS.RETRY_BACKOFF_MIN_MS, CHECKIN_LIMITS.RETRY_BACKOFF_MAX_MS + 1);
}

/**
 * 自动重试时刻（纯函数）：仅「自动触发 + 瞬时类 + 次数未用尽」才重试；
 * Retry-After / 默认退避夹到 [RETRY_BACKOFF_MIN_MS, RETRY_BACKOFF_MAX_MS]；0 / 负数 / 缺失 → 默认退避（绝不立即重试）；跨日 → null。
 */
export function computeRetryAt({ trigger, kind, attempt, retryAfterMs, nowMs, random = defaultBackoffMs }) {
  if (trigger !== 'auto' || !isRetryableKind(kind) || attempt >= CHECKIN_LIMITS.MAX_AUTO_ATTEMPTS_PER_DAY) return null;
  const backoff = Number.isFinite(retryAfterMs) && retryAfterMs > 0 ? retryAfterMs : random(CHECKIN_LIMITS.RETRY_BACKOFF_MIN_MS, CHECKIN_LIMITS.RETRY_BACKOFF_MAX_MS + 1);
  const clamped = Math.min(Math.max(backoff, CHECKIN_LIMITS.RETRY_BACKOFF_MIN_MS), CHECKIN_LIMITS.RETRY_BACKOFF_MAX_MS);
  const candidate = nowMs + clamped;
  return dayKeyOf(candidate) === dayKeyOf(nowMs) ? candidate : null;
}

// ---------- 管理器 ----------

/**
 * @param deps {{ store, upstream, getConfig, ensureFreshAuth, decrypt, log, now, rng, timers }}
 *   rng(min, maxExclusive) → 整数；timers.set(fn, delayMs) → handle，timers.clear(handle)。两者可注入（测试用虚拟时钟 / 固定随机源）。
 */
export function createCheckinManager(deps) {
  const {
    store,
    upstream,
    getConfig,
    ensureFreshAuth,
    decrypt,
    log,
    now = () => Date.now(),
    rng = (min, max) => cryptoRandomInt(min, max),
    timers = {
      set: (fn, delayMs) => {
        const handle = setTimeout(fn, delayMs);
        handle.unref?.();
        return handle;
      },
      clear: (handle) => clearTimeout(handle),
    },
  } = deps;
  if (!store || !upstream || typeof getConfig !== 'function' || typeof ensureFreshAuth !== 'function' || typeof decrypt !== 'function') {
    throw new Error('checkin deps incomplete');
  }

  const L = CHECKIN_LIMITS;
  let stopped = true; // start() 之前与 stop() 之后都不发请求
  let records = emptyRecords();
  const activityReportedAt = new Map(); // accountId -> dayKey（v0.3.9 活跃上报当日去重，进程内）
  let recordsCorrupt = false;
  let activeFlow = null; // { accountId, trigger, startedAt, requests, attempt } —— 全池至多 1 个
  let lastFlowEndAt = 0; // 最近一个流程（任意账号、任意触发）结束时间：相邻流程间隔基准
  let nextFlowEarliest = 0; // 下一个排队流程最早可开始的时刻（管理器级：队列排空后再次入队也必须间隔 2–5 秒）
  const lastFlowAt = new Map(); // accountId → 最近流程开始时间（内存）
  const queue = []; // { accountId, trigger, onDone }
  let pumping = false;
  let currentRun = null; // 进行中的「全部签到」批次（内存引用；落盘在 records.runs）
  const scheduled = new Map(); // timerKey → { handle, fire }
  const waiters = new Set(); // sleep 等待者（stop 时统一唤醒）
  const warnAt = new Map(); // 日志节流（T-09.4）

  function randomInt(min, max) {
    if (max <= min) return min;
    const value = Number(rng(min, max));
    return Number.isInteger(value) ? Math.min(Math.max(value, min), max - 1) : min;
  }

  function warnThrottled(key, message, meta) {
    const current = now();
    if (current - (warnAt.get(key) || 0) < L.WARN_THROTTLE_MS) return;
    warnAt.set(key, current);
    log('warn', message, meta);
  }

  function isEnterprise(account) {
    return Boolean(String(account?.enterpriseId || '').trim());
  }

  /** 自动签到对象 = 启用 + 非企业 + 未登录失效（AC-06.1）。 */
  function autoEligible(account) {
    return Boolean(account) && account.enabled !== false && !isEnterprise(account) && account.authExpired !== true;
  }

  // ----- 计时器（全部可注入、有上限、stop 时清理） -----

  function clearTimer(key) {
    const entry = scheduled.get(key);
    if (!entry) return;
    scheduled.delete(key);
    try {
      timers.clear(entry.handle);
    } catch {
      /* ignore */
    }
  }

  /** 目标时刻 > now 时排程（分段续约：回调时若尚未到期则重排），≤ now 立即执行。 */
  function setTimer(key, fireMs, fn) {
    clearTimer(key);
    const schedule = () => {
      const handle = timers.set(() => {
        scheduled.delete(key);
        if (stopped) return;
        if (fireMs > now()) {
          schedule();
          return;
        }
        fn();
      }, safeTimerDelay(fireMs, now()));
      scheduled.set(key, { handle, fire: fireMs });
    };
    schedule();
  }

  function sleep(ms) {
    return new Promise((resolve) => {
      if (stopped || !(ms > 0)) {
        resolve(!stopped);
        return;
      }
      const waiter = { handle: null, resolve };
      waiter.handle = timers.set(() => {
        waiters.delete(waiter);
        resolve(!stopped);
      }, safeTimerDelay(now() + ms, now()));
      waiters.add(waiter);
    });
  }

  function stopWaiters() {
    for (const waiter of [...waiters]) {
      try {
        timers.clear(waiter.handle);
      } catch {
        /* ignore */
      }
      waiters.delete(waiter);
      waiter.resolve(false);
    }
  }

  // ----- 记录读写（commit：先克隆再原子写，写成功才替换内存） -----

  function ensureRecords() {
    if (!recordsCorrupt) return true;
    try {
      const next = normalizeRecords(store.readCheckinRecords());
      if (!next) return false;
      records = next;
      recordsCorrupt = false;
      prune();
      return true;
    } catch {
      return false;
    }
  }

  function readSettings() {
    try {
      const parsed = normalizeSettings(store.readCheckinSettings());
      if (!parsed) return { autoEnabled: false, settingsError: true };
      return { autoEnabled: parsed.autoCheckinEnabled, settingsError: false };
    } catch {
      return { autoEnabled: false, settingsError: true };
    }
  }

  function commit(mutator) {
    const next = structuredClone(records);
    const changed = mutator(next);
    if (changed === false) return false;
    store.writeCheckinRecords(next);
    records = next;
    return true;
  }

  /** 剪枝（T-06.7）：只保留近 RECORDS_KEEP_DAYS 天；被删日的最新终态提炼进 last；批次记录保留最近 RUNS_KEEP 条。 */
  function prune() {
    const keepFromMs = dayStartMs(dayKeyOf(now())) - (L.RECORDS_KEEP_DAYS - 1) * L.DAY_MS;
    const next = { ...records, days: {}, last: { ...records.last }, runs: records.runs.slice(-L.RUNS_KEEP) };
    let changed = next.runs.length !== records.runs.length;
    for (const [day, bucket] of Object.entries(records.days)) {
      const dayMs = DAY_KEY_SHAPE.test(day) ? dayStartMs(day) : NaN;
      const keepBucket = {};
      if (Number.isFinite(dayMs) && dayMs >= keepFromMs && isPlainObject(bucket)) {
        for (const [accountId, raw] of Object.entries(bucket)) {
          if (!ACCOUNT_ID_SHAPE.test(accountId)) {
            changed = true;
            continue;
          }
          keepBucket[accountId] = raw;
        }
      } else {
        changed = true;
        for (const [accountId, raw] of Object.entries(isPlainObject(bucket) ? bucket : {})) {
          const rec = normalizeRecord(raw, day);
          if (!ACCOUNT_ID_SHAPE.test(accountId) || !rec || rec.pending || rec.at === null || rec.status === 'none') continue;
          const prev = next.last[accountId];
          if (!isPlainObject(prev) || (Number(prev.at) || 0) < rec.at) {
            next.last[accountId] = { at: rec.at, kind: rec.status, credits: rec.credits, creditDelayed: rec.creditDelayed };
          }
        }
      }
      if (Object.keys(keepBucket).length > 0) next.days[day] = keepBucket;
    }
    if (changed) {
      try {
        store.writeCheckinRecords(next);
        records = next;
      } catch (error) {
        // 剪枝写盘失败不得外抛（T-05）：日界计时器回调内同步抛错会成为 uncaughtException → 插件进程退出 → 网关数据面全量 503。
        // 保留旧记录，下次排程 / 日界再试；期间任何流程的落账写盘同样会失败 → acquire 已 fail-closed（不发请求）。
        warnThrottled('prune', 'checkin records prune failed', { category: String(error?.code || 'internal') });
      }
    }
  }

  function recordOf(accountId, day) {
    const bucket = records.days[day];
    if (!isPlainObject(bucket) || !Object.hasOwn(bucket, accountId)) return null;
    return normalizeRecord(bucket[accountId], day);
  }

  /** 在 next（待写入的克隆）里取 / 建当日桶并归一化该账号记录。 */
  function touchRecord(next, accountId, day) {
    if (!isPlainObject(next.days[day])) next.days[day] = {};
    const raw = next.days[day][accountId];
    return normalizeRecord(raw, day) || blankRecord(day);
  }

  // ----- 视图 -----

  function publicRun(run) {
    if (!isPlainObject(run)) return null;
    return {
      id: String(run.id || ''),
      running: run.running === true,
      startedAt: run.startedAt || null,
      finishedAt: run.finishedAt || null,
      total: Number(run.total) || 0,
      skipped: Number(run.skipped) || 0,
      done: Number(run.done) || 0,
      success: Number(run.success) || 0,
      already: Number(run.already) || 0,
      failed: Number(run.failed) || 0,
    };
  }

  /** 账号视图签到字段（显式白名单投影；T-06.9）。记录文件损坏时不在此重试读盘（由 acquire / metaView 负责）。 */
  function viewFor(account, nowMs = now()) {
    const view = {
      status: 'none',
      detail: null,
      bizCode: null,
      httpStatus: null,
      credits: null,
      creditDelayed: false,
      lastAt: null,
      prevAt: null,
      prevStatus: null,
      prevCredits: null,
      attempts: 0,
      manualAttempts: 0,
      nextAutoAt: null,
      scheduledAt: null,
      skipReason: null,
      recordsError: false,
    };
    if (!account) return view;
    const { autoEnabled, settingsError } = readSettings();
    const autoOn = autoEnabled && !settingsError;
    const day = dayKeyOf(nowMs);
    const rec = recordsCorrupt ? null : recordOf(account.id, day);
    view.recordsError = recordsCorrupt;
    const attempted = Boolean(rec) && rec.autoAttempts + rec.manualAttempts > 0;
    if (rec) {
      view.attempts = rec.autoAttempts;
      view.manualAttempts = rec.manualAttempts;
      view.scheduledAt = rec.scheduledAt !== null ? new Date(rec.scheduledAt).toISOString() : null;
      if (rec.at !== null) view.lastAt = new Date(rec.at).toISOString();
      if (attempted) {
        view.bizCode = rec.bizCode;
        view.httpStatus = rec.httpStatus;
        view.credits = rec.credits;
        view.creditDelayed = rec.creditDelayed;
      }
    }
    // 账号级原因优先：企业 / 登录失效 → 固定态；停用 / 开关 → 跳过原因
    if (isEnterprise(account)) {
      view.status = 'enterprise_unsupported';
      view.detail = CHECKIN_KINDS.ENTERPRISE_UNSUPPORTED;
      view.skipReason = 'enterprise';
      return view;
    }
    if (account.authExpired === true) {
      view.status = 'auth_expired';
      view.detail = CHECKIN_KINDS.AUTH_EXPIRED;
      view.skipReason = 'auth_expired';
      return view;
    }
    if (account.enabled === false) view.skipReason = 'disabled';
    else if (!autoOn) view.skipReason = settingsError ? 'settings_error' : 'auto_disabled';
    if (activeFlow?.accountId === account.id) {
      view.status = 'running';
      view.detail = CHECKIN_KINDS.RUNNING;
      view.lastAt = new Date(activeFlow.startedAt).toISOString();
      return view;
    }
    if (!rec || !attempted) {
      // 已排期只在「自动开启 + 账号启用 + 窗口尚未结束」时呈现；关闭 / 停用 / 已过窗口 → 「未签到」（落盘的时刻保留，重开后续跑）
      if (rec && rec.scheduledAt !== null && autoOn && account.enabled !== false && nowMs < windowOf(nowMs).end) {
        view.status = 'scheduled';
        view.detail = 'scheduled';
        view.nextAutoAt = view.scheduledAt;
      }
      const prev = records.last[account.id];
      if (isPlainObject(prev) && Number.isFinite(Number(prev.at))) {
        view.prevAt = new Date(Number(prev.at)).toISOString();
        view.prevStatus = viewStatusOf(String(prev.kind || ''), prev.creditDelayed === true);
        view.prevCredits = validCredits(prev.credits);
      }
      return view;
    }
    if (rec.pending) {
      view.status = 'unconfirmed';
      view.detail = CHECKIN_KINDS.UNCONFIRMED;
      return view;
    }
    view.detail = rec.status;
    view.status = viewStatusOf(rec.status, rec.creditDelayed);
    if (rec.status === CHECKIN_KINDS.ALREADY) view.credits = null;
    // 账号已被「重置状态」恢复但当日签到记录仍是登录失效 → 显示失败（可手动再试；自动当日不补发）
    if (rec.status === CHECKIN_KINDS.AUTH_EXPIRED) view.status = 'failed';
    if (isRetryableKind(rec.status) && rec.retryAt !== null && autoOn && account.enabled !== false) {
      view.nextAutoAt = new Date(rec.retryAt).toISOString();
    }
    return view;
  }

  function metaView() {
    const { autoEnabled, settingsError } = readSettings();
    ensureRecords();
    const run = currentRun || records.runs[records.runs.length - 1] || null;
    return {
      autoEnabled,
      settingsError,
      recordsError: recordsCorrupt,
      window: { start: '08:00', end: '10:00', timeZone: 'UTC+8', maxAutoAttempts: L.MAX_AUTO_ATTEMPTS_PER_DAY },
      run: publicRun(run),
      runInProgress: Boolean(currentRun),
    };
  }

  // ----- 互斥与限次（同步 check-and-set，无 await；T-03 / T-04.1） -----

  function reject(status, code, messageKey, extra) {
    return { ok: false, reason: 'rejected', error: new ApiError(status, code, ERROR_MESSAGES[messageKey], extra) };
  }

  /**
   * 统一入口的同步复核段。返回：
   *   { ok:true, account }                → 已占锁、已落账，可发请求
   *   { ok:false, noop:true, view }       → 手动终态：200 返回现状，零请求
   *   { ok:false, wait:n }                → 自动 / 全部签到：全池忙或间隔不足，n 毫秒后重试
   *   { ok:false, reason:'skip', skip }   → 自动：不发（终态 / 窗口外 / 被过滤 / 限次）
   *   { ok:false, reason:'rejected', error } → 手动：4xx / 5xx
   */
  function acquire(accountId, trigger, { waitWhenBusy = false } = {}) {
    const nowMs = now();
    if (stopped) return waitWhenBusy ? { ok: false, reason: 'skip', skip: 'stopped' } : reject(503, 'not_ready', 'not_ready');
    if (!ensureRecords()) {
      return waitWhenBusy ? { ok: false, reason: 'skip', skip: 'records_corrupt' } : reject(500, 'storage_corrupt', 'records_corrupt', { accountId });
    }
    const account = store.getAccount(accountId);
    if (!account) {
      return waitWhenBusy ? { ok: false, reason: 'skip', skip: 'not_found' } : reject(404, 'not_found', 'not_found');
    }
    const settings = readSettings();
    const autoOn = settings.autoEnabled && !settings.settingsError;
    if (trigger === 'auto') {
      // 过滤矩阵 + 开关（每次自动流程之前复核；进行中的流程允许完成并落账——AC-01.7）
      if (!autoOn || !autoEligible(account)) return { ok: false, reason: 'skip', skip: 'filtered' };
    } else {
      if (isEnterprise(account)) return reject(400, 'checkin_enterprise_unsupported', 'enterprise', { accountId });
      if (account.authExpired === true) return reject(409, 'checkin_auth_expired', 'auth_expired', { accountId });
      if (account.enabled === false) return reject(409, 'checkin_account_disabled', 'disabled', { accountId });
    }
    const day = dayKeyOf(nowMs);
    const rec = recordOf(accountId, day);
    if (trigger === 'auto') {
      if (rec?.pending) return { ok: false, reason: 'skip', skip: 'unconfirmed' };
      // 当日已有任何来源（自动 / 手动 / 全部签到）产生的业务终态 → 自动停发；仅瞬时类可续试（AC-02 各行「当日后续」、06 D-3）
      if (rec && !isRetryableKind(rec.status) && (rec.autoAttempts >= 1 || rec.manualAttempts >= 1)) {
        return { ok: false, reason: 'skip', skip: 'terminal' };
      }
    } else if (rec && !rec.pending && isManualTerminalKind(rec.status)) {
      return { ok: false, noop: true, view: viewFor(account, nowMs) };
    }
    // 互斥：全池在途为 0 且本账号不在途（同一同步段内占位）
    if (activeFlow) {
      if (waitWhenBusy) return { ok: false, wait: 1000 };
      return activeFlow.accountId === accountId
        ? reject(409, 'checkin_in_progress', 'in_progress', { accountId })
        : reject(409, 'checkin_pool_busy', 'pool_busy', { accountId });
    }
    // 间隔：距该账号上一次流程、以及全池上一个流程结束，都须 ≥ FLOW_GAP_MIN_MS（自动 / 手动 / 全部签到 / 重试共用同一基准）
    const lastAt = Math.max(lastFlowAt.get(accountId) || 0, rec?.at || 0, lastFlowEndAt);
    if (nowMs - lastAt < L.FLOW_GAP_MIN_MS) {
      const wait = L.FLOW_GAP_MIN_MS - (nowMs - lastAt);
      return waitWhenBusy ? { ok: false, wait } : reject(409, 'checkin_too_frequent', 'too_frequent', { accountId });
    }
    if (trigger === 'auto') {
      const attempts = rec?.autoAttempts || 0;
      if (attempts >= L.MAX_AUTO_ATTEMPTS_PER_DAY) return { ok: false, reason: 'skip', skip: 'limit' };
      if (attempts === 0) {
        // 首次自动尝试必须在当日窗口内（执行时复核，不只看排程）
        const { start, end } = windowOf(nowMs);
        if (nowMs < start || nowMs >= end) return { ok: false, reason: 'skip', skip: 'outside_window' };
      } else if (!isRetryableKind(rec.status) || rec.retryAt === null || rec.retryAt > nowMs || dayKeyOf(rec.retryAt) !== day) {
        // 重试：仅瞬时类、重试时刻已到、不跨日（可晚于 10:00）
        return { ok: false, reason: 'skip', skip: 'not_due' };
      }
    } else {
      const manual = rec?.manualAttempts || 0;
      if (manual >= L.MAX_MANUAL_ATTEMPTS_PER_DAY) {
        return reject(429, 'checkin_manual_limit', 'manual_limit', { accountId, limit: L.MAX_MANUAL_ATTEMPTS_PER_DAY });
      }
    }
    // 占锁 + 先落账（同一同步段；写失败 → 释放锁、不发请求）
    activeFlow = { accountId, trigger, startedAt: nowMs, requests: 0, attempt: 0 };
    lastFlowAt.set(accountId, nowMs);
    let wrote = false;
    try {
      wrote = commit((next) => {
        const current = touchRecord(next, accountId, day);
        const autoAttempts = current.autoAttempts + (trigger === 'auto' ? 1 : 0);
        const manualAttempts = current.manualAttempts + (trigger === 'auto' ? 0 : 1);
        activeFlow.attempt = trigger === 'auto' ? autoAttempts : manualAttempts;
        next.days[day][accountId] = {
          day,
          scheduledAt: current.scheduledAt,
          autoAttempts,
          manualAttempts,
          status: CHECKIN_KINDS.RUNNING,
          pending: true,
          at: nowMs,
          bizCode: null,
          httpStatus: null,
          credits: null,
          creditDelayed: false,
          retryAt: null,
          trigger,
        };
        return true;
      });
    } catch {
      wrote = false;
    }
    if (!wrote) {
      activeFlow = null;
      lastFlowAt.delete(accountId);
      return reject(500, 'storage_corrupt', 'records_corrupt', { accountId });
    }
    return { ok: true, account };
  }

  // ----- 上游调用（每流程对签到端点请求数 ≤ MAX_REQUESTS_PER_FLOW；每个 await 之后判停止标志） -----

  function checkinConfig() {
    return { ...getConfig(), defaultTimeoutMs: L.REQUEST_TIMEOUT_MS };
  }

  async function callUpstream(step, fn) {
    const flow = activeFlow;
    if (stopped || !flow) return { __aborted: true };
    if (flow.requests >= L.MAX_REQUESTS_PER_FLOW) return { __aborted: true };
    flow.requests += 1;
    const stepStartedAt = now();
    try {
      return await fn(checkinConfig());
    } catch (error) {
      const outcome = classifyHostError(error);
      const meta = { accountId: flow.accountId, trigger: flow.trigger, step, kind: outcome.kind, tookMs: Math.max(0, now() - stepStartedAt) };
      if (outcome.kind === CHECKIN_KINDS.HOST_DENIED) log('warn', 'checkin request denied by host policy', meta);
      else log('info', 'checkin request failed before upstream', meta);
      return { __hostError: true, outcome };
    }
  }

  /** 流程收尾：写记录（停止后不写盘）、登录失效联动。 */
  async function finish(flow, outcome) {
    if (stopped) return; // 在途请求结果直接丢弃：记录停留在「已尝试、无结果」= 未确认，次日恢复
    const nowMs = now();
    const day = dayKeyOf(flow.startedAt);
    if (day !== dayKeyOf(nowMs)) return; // 跨日才返回的结果：不回写新一天，旧记录保持未确认
    if (!store.getAccount(flow.accountId)) return; // 账号已删除：不复活记录
    // 重试时刻：见 computeRetryAt（仅瞬时类、退避有界、不跨日）
    const finalRetryAt = computeRetryAt({
      trigger: flow.trigger,
      kind: outcome.kind,
      attempt: flow.attempt,
      retryAfterMs: outcome.retryAfterMs,
      nowMs,
      random: randomInt,
    });
    let recorded = false;
    try {
      recorded = commit((next) => {
        const current = touchRecord(next, flow.accountId, day);
        next.days[day][flow.accountId] = {
          ...current,
          status: outcome.kind,
          pending: false,
          bizCode: outcome.bizCode,
          httpStatus: outcome.httpStatus,
          credits: outcome.credits,
          creditDelayed: outcome.creditDelayed,
          retryAt: finalRetryAt,
          trigger: flow.trigger,
        };
        return true;
      });
    } catch (error) {
      warnThrottled('finish', 'checkin record write failed', { accountId: flow.accountId, category: String(error?.code || 'internal') });
    }
    // 重试落盘成功后排计时器（执行时 acquire 仍会复核：仅瞬时类、次数未用尽、同日）
    if (recorded && finalRetryAt !== null) scheduleAuto(flow.accountId, finalRetryAt);
    // accounts.json 写入点 ①（T-08.2）：仅登录失效 → authExpired + 与对话接口同口径的冷却时长；不写 stats / lastError / lastUsedAt
    if (outcome.kind === CHECKIN_KINDS.AUTH_EXPIRED && !stopped) {
      const seconds = cooldownSecondsFor(OUTCOMES.AUTH);
      const setAt = now();
      await store
        .mutateAccount(flow.accountId, () => ({
          authExpired: true,
          cooldown: { until: setAt + seconds * 1000, kind: OUTCOMES.AUTH, reason: OUTCOMES.AUTH, setAt },
        }))
        .catch(() => null);
    }
  }

  /** accounts.json 写入点 ②（T-08.2）：签到成功后一次余额同步，锁内窄合并只写 quota；失败只告警。 */
  async function syncBalance(account, auth, flow) {
    try {
      const balance = await upstream.fetchBalance({ account, auth, config: checkinConfig() });
      if (stopped || !balance?.known) return;
      const updatedAt = new Date(now()).toISOString();
      await store.mutateAccounts((accounts) => {
        const current = accounts[account.id];
        if (!isPlainObject(current)) return { changed: false };
        current.quota = {
          total: balance.total,
          remain: balance.remain,
          updatedAt,
          expiresAt: balance.expiresAt || null,
          packages: Array.isArray(balance.packages) ? balance.packages : [],
        };
        return { changed: true, value: null };
      });
    } catch (error) {
      log('warn', 'checkin balance sync failed', {
        accountId: account.id,
        trigger: flow.trigger,
        step: 'balance',
        category: String(error?.code || 'upstream_error'),
      });
    }
  }

  // ----- 官方补偿领取（v0.3.9）+ 对话活跃上报（v0.3.9）：签到成功后的顺带动作 -----

  /**
   * 补偿活动领取（先查状态再决定）：active && !claimed && credit>0 才发领取请求。
   * active=false 是正常返回（无活动），静默；真实失败记 warn（不阻断主流程）。
   * 仅个人号（企业号 claim-compensation 400「企业账号不支持」——零收益异常流量）。
   */
  async function claimCompensationQuiet(account, auth, flow) {
    if (isEnterprise(account)) return;
    try {
      const res = await upstream.fetchCompensationStatus({ account, auth, config: checkinConfig() });
      if (stopped) return;
      const env = res?.json;
      const data = env?.data && typeof env.data === 'object' ? env.data : {};
      const status = {
        active: data.active === true,
        claimed: data.claimed === true,
        creditNum: Number(data.credit_num) || 0,
      };
      if (!status.active || status.claimed || status.creditNum <= 0) return;
      const claimRes = await upstream.claimCompensation({ account, auth, config: checkinConfig() });
      if (stopped) return;
      const claimEnv = claimRes?.json;
      const claimData = claimEnv?.data && typeof claimEnv.data === 'object' ? claimEnv.data : {};
      const credit = Number(claimData.credit) || 0;
      log('info', 'checkin compensation claimed', { accountId: account.id, credit });
    } catch (error) {
      // 查询/领取失败只记日志：补偿可选，不因它影响签到结果与记录
      log('warn', 'checkin compensation failed', {
        accountId: account.id,
        step: 'compensation',
        category: String(error?.code || 'upstream_error'),
      });
    }
  }

  /**
   * 对话活跃上报（v0.3.9）：每号每天至多 1 次（进程内当日去重；重启丢失最多多报一次，
   * 上报本身幂等无害），点亮 growth 连登记录。
   * 仅个人号（企业号 growth 体系 403，report 也会被静默丢弃——零收益）。事件字段照抄官方
   * 客户端形状（见 upstream.buildChatReportEvent）；conversationId 本地生成（服务端不校验）。
   */
  async function reportActivityQuiet(account, auth, flow) {
    if (isEnterprise(account)) return;
    const dayKey = dayKeyOf(now());
    if (activityReportedAt.get(account.id) === dayKey) return;
    try {
      // 官方客户端 conversationId 是 32 位 hex（UUID 去横线）；照此生成（v0.3.9 首版
      // 用 wbx-<36进制> 前缀串，超上游 32 字符限制报 ERR_OUT_OF_RANGE）
      const conversationId = randomHex(16);
      await upstream.reportChatActivity({
        account,
        auth,
        config: checkinConfig(),
        conversationId,
        requestId: conversationId,
      });
      if (stopped) return;
      activityReportedAt.set(account.id, dayKey);
      log('info', 'checkin activity reported', { accountId: account.id });
    } catch (error) {
      log('warn', 'checkin activity report failed', {
        accountId: account.id,
        step: 'activity',
        category: String(error?.code || 'upstream_error'),
      });
    }
  }

  /**
   * 单账号签到流程主体（已占锁、已落账）。返回结果 outcome（类别等）或 null（已停止）。
   * 不在此处计算视图：此时仍持锁，viewFor 会判为 running；视图由调用方在 release() 之后计算。
   */
  async function execute(accountId, trigger, account) {
    const flow = activeFlow;
    let outcome = null;
    let doc = null;
    let current = account;
    try {
      // 存储阶段：凭据缺失 / 无法解密 → 不发请求、不改 authExpired
      try {
        doc = decrypt(current);
      } catch (error) {
        outcome = result(CHECKIN_KINDS.CREDENTIAL, { httpStatus: Number(error?.status) || null });
      }
      if (!outcome) {
        // 签到前登录态新鲜度（AC-05.5）：复用 ensureFreshAuth 的 single-flight；失败与「刷新账号信息」同口径，不循环重试
        let refreshed = null;
        let refreshError = null;
        try {
          refreshed = await ensureFreshAuth(current, doc, { timeoutMs: L.REQUEST_TIMEOUT_MS });
        } catch (error) {
          refreshError = error;
        }
        if (stopped) return null;
        if (!refreshed) {
          // 仅登录类失败（auth_failed / 401）才置需重新授权；网络 / 超时 / 5xx 是瞬时；凭据问题是存储阶段——三者都不得误踢健康账号（T-07 / D-4）
          const code = String(refreshError?.code || '');
          const status = Number(refreshError?.status) || 0;
          if (status === 409 && code.startsWith('credential_')) {
            outcome = result(CHECKIN_KINDS.CREDENTIAL, { httpStatus: 409 });
          } else if (code === 'auth_failed' || code === 'auth_expired' || status === 401) {
            outcome = result(CHECKIN_KINDS.AUTH_EXPIRED, { httpStatus: 401 });
          } else {
            outcome = result(CHECKIN_KINDS.TRANSIENT, { httpStatus: status >= 500 ? status : null });
          }
        } else {
          // 刷新等待期间账号可能被禁用 / 删除：读当前记录复核（T-04.1）
          const latest = store.getAccount(accountId);
          if (!latest || (trigger === 'auto' && !autoEligible(latest))) return null;
          current = latest;
          doc = refreshed.doc;
        }
      }
      if (!outcome) {
        const statusRes = await callUpstream('status', (config) => upstream.fetchCheckinStatus({ account: current, auth: doc.auth, config }));
        if (stopped) return null;
        const statusResult = statusRes.__aborted
          ? result(CHECKIN_KINDS.TRANSIENT)
          : statusRes.__hostError
            ? statusRes.outcome
            : classifyStatusResponse(statusRes, { nowMs: now() });
        if (statusResult.kind !== 'proceed') {
          outcome = statusResult;
        } else {
          const claimRes = await callUpstream('claim', (config) => upstream.claimDailyCheckin({ account: current, auth: doc.auth, config }));
          if (stopped) return null;
          let claimResult = claimRes.__aborted
            ? result(CHECKIN_KINDS.TRANSIENT)
            : claimRes.__hostError
              ? claimRes.outcome
              : classifyClaimResponse(claimRes, { nowMs: now() });
          if (claimResult.kind === 'reread') {
            const rereadRes = await callUpstream('reread', (config) => upstream.fetchCheckinStatus({ account: current, auth: doc.auth, config }));
            if (stopped) return null;
            claimResult = rereadRes.__aborted || rereadRes.__hostError
              ? result(CHECKIN_KINDS.UNCONFIRMED)
              : classifyRereadResponse(rereadRes);
          }
          outcome = claimResult;
        }
      }
    } catch (error) {
      // 任何未预期异常都收敛为未确认（不成为未处理拒绝；记录不丢）
      outcome = result(CHECKIN_KINDS.UNCONFIRMED);
      warnThrottled(`flow:${accountId}`, 'checkin flow error', { accountId, trigger, category: String(error?.code || 'internal') });
    }
    if (stopped) return null;
    await finish(flow, outcome);
    if (stopped) return null;
    const meta = {
      accountId,
      trigger,
      kind: outcome.kind,
      attempt: flow.attempt,
      tookMs: Math.max(0, now() - flow.startedAt),
    };
    if (outcome.bizCode !== null) meta.bizCode = outcome.bizCode;
    if (outcome.httpStatus !== null) meta.httpStatus = outcome.httpStatus;
    if (typeof outcome.credits === 'number') meta.credits = outcome.credits;
    // 活动未开放是预期内的非成功终态（AC-02 行 1 / AC-06.2：不计失败、不告警）→ info；其余非成功结果 → warn
    const quietKinds = CHECKIN_QUIET_KINDS;
    log(quietKinds.has(outcome.kind) ? 'info' : 'warn', 'checkin flow finished', meta);
    if (outcome.kind === CHECKIN_KINDS.SUCCESS) {
      const latest = store.getAccount(accountId);
      if (latest) {
        await syncBalance(latest, doc.auth, flow);
        // v0.3.9：签到成功后顺带——官方补偿领取（待领才领）+ 对话活跃上报（每号每日 1 次）。
        // 两者失败只记日志，绝不影响签到结果；企业号在各自函数内门控跳过。
        await claimCompensationQuiet(latest, doc.auth, flow);
        await reportActivityQuiet(latest, doc.auth, flow);
      }
    }
    return outcome;
  }

  /** 释放锁（成功、异常、取消全部路径）。 */
  function release(accountId) {
    if (activeFlow?.accountId === accountId) activeFlow = null;
    lastFlowEndAt = now();
  }

  // ----- 串行队列（全池至多 1 个流程在途；相邻流程随机间隔 2–5 秒） -----

  function enqueue(accountId, trigger) {
    return new Promise((resolve) => {
      if (stopped) {
        resolve({ ok: false, reason: 'stopped' });
        return;
      }
      queue.push({ accountId, trigger, onDone: resolve });
      void pump().catch((error) => log('warn', 'checkin queue error', { category: String(error?.code || 'internal') }));
    });
  }

  async function pump() {
    if (pumping) return;
    pumping = true;
    try {
      while (queue.length > 0 && !stopped) {
        // nextFlowEarliest：下一个流程最早可开始的时刻（管理器级）。每个流程完成后随机一次（2–5 秒，相对其结束时间），
        // 醒来只按最小间隔校正、不重复随机；队列排空后再次入队同样受它约束
        if (nextFlowEarliest > now()) {
          if (!(await sleep(nextFlowEarliest - now())) || stopped) break;
          // 等待期间若有手动流程结束：保证与它至少间隔 FLOW_GAP_MIN_MS
          if (lastFlowEndAt + L.FLOW_GAP_MIN_MS > now()) {
            nextFlowEarliest = lastFlowEndAt + L.FLOW_GAP_MIN_MS;
            continue;
          }
        }
        const item = queue[0];
        const acq = acquire(item.accountId, item.trigger, { waitWhenBusy: true });
        if (acq.ok) {
          queue.shift();
          let outcome = null;
          try {
            outcome = await execute(item.accountId, item.trigger, acq.account);
          } finally {
            release(item.accountId);
          }
          nextFlowEarliest = lastFlowEndAt + randomInt(L.FLOW_GAP_MIN_MS, L.FLOW_GAP_MAX_MS + 1);
          const latest = store.getAccount(item.accountId);
          item.onDone({ ok: true, outcome, view: outcome && latest ? viewFor(latest) : null });
        } else if (acq.wait) {
          if (!(await sleep(acq.wait)) || stopped) break;
        } else {
          queue.shift();
          item.onDone(acq);
        }
      }
    } finally {
      pumping = false;
    }
  }

  // ----- 排程 -----

  /** plan 的安全包装：排程只是尽力而为，失败只告警（不拒绝 activate / 不让账号管理接口 500、不让计时器回调外抛）。 */
  function safePlan(source) {
    try {
      return plan();
    } catch (error) {
      warnThrottled(`plan:${source}`, 'checkin plan failed', { category: String(error?.code || 'internal') });
      return [];
    }
  }

  /** 为某账号排一个自动流程（首次 / 重试共用；到点后仍经 acquire 的同步复核）。 */
  function scheduleAuto(accountId, atMs) {
    setTimer(`acct:${accountId}`, atMs, () => {
      void enqueue(accountId, 'auto').catch(() => {});
    });
  }

  /**
   * 取消全部自动计时器与队列中的自动项（「全部签到」的队列项保留：不受开关影响）。
   * 落盘的 scheduledAt / retryAt 保留：它们是当日事实（时刻当日落盘不重随）；关闭期间无计时器即零请求，重开后按 D-1 续跑。
   */
  function cancelAutoSchedule() {
    for (const key of [...scheduled.keys()]) clearTimer(key);
    for (let index = queue.length - 1; index >= 0; index -= 1) {
      if (queue[index].trigger === 'auto') {
        const [item] = queue.splice(index, 1);
        item.onDone({ ok: false, reason: 'cancelled' });
      }
    }
  }

  function scheduleDayRollover(nowMs) {
    setTimer('day', dayStartMs(dayKeyOf(nowMs)) + L.DAY_MS + 1000, () => {
      // 日界回调在计时器内同步执行：任何异常都不得外抛（T-05）。prune 自身已不外抛，此处再兜一层并覆盖 plan。
      try {
        prune();
      } catch (error) {
        warnThrottled('rollover:prune', 'checkin day rollover prune failed', { category: String(error?.code || 'internal') });
      }
      try {
        plan();
      } catch (error) {
        warnThrottled('rollover:plan', 'checkin day rollover plan failed', { category: String(error?.code || 'internal') });
      }
    });
  }

  /**
   * 幂等排程：已落盘的 scheduledAt / retryAt 不重随（CK01-01）；窗口内恢复 / 重开 → 已过时刻立即补跑（06 D-1）；
   * 窗口结束后才恢复 → 当日不排（执行时 acquire 还会复核窗口）。返回本次排入计时器的条目。
   */
  function plan() {
    if (stopped) return [];
    const nowMs = now();
    if (!ensureRecords()) {
      warnThrottled('records', 'checkin records file unreadable, checkin stopped', {});
      return [];
    }
    prune();
    const settings = readSettings();
    if (!settings.autoEnabled || settings.settingsError) {
      cancelAutoSchedule();
      return [];
    }
    const { start, end } = windowOf(nowMs);
    const day = dayKeyOf(nowMs);
    const accounts = store.listAccounts().filter(autoEligible);
    // 不再符合条件的账号（停用 / 置为登录失效 / 成为企业账号）：清其自动计时器（AC-06.3 当日排期取消）
    const eligibleIds = new Set(accounts.map((account) => account.id));
    for (const key of [...scheduled.keys()]) {
      if (key.startsWith('acct:') && !eligibleIds.has(key.slice(5))) clearTimer(key);
    }
    try {
      commit((next) => {
        let changed = false;
        for (const account of accounts) {
          const bucket = isPlainObject(next.days[day]) ? next.days[day] : null;
          const rec = bucket ? normalizeRecord(bucket[account.id], day) : null;
          const untouched = !rec || (rec.autoAttempts === 0 && rec.manualAttempts === 0 && rec.status === 'none' && rec.scheduledAt === null);
          if (!untouched) continue;
          if (nowMs >= end) continue; // 窗口已过：当日不排，次日正常
          const at = nowMs >= start
            ? nowMs + randomInt(L.CATCHUP_DELAY_MIN_MS, L.CATCHUP_DELAY_MAX_MS + 1) // 窗口内恢复 / 重开：补跑
            : randomInt(start, end); // 首次排程：窗口内独立随机
          touchRecord(next, account.id, day);
          next.days[day][account.id] = { ...blankRecord(day), day, scheduledAt: at };
          changed = true;
        }
        return changed;
      });
    } catch {
      warnThrottled('plan', 'checkin schedule write failed, auto checkin skipped', {});
      return [];
    }
    scheduleDayRollover(nowMs);
    const planned = [];
    for (const account of accounts) {
      const rec = recordOf(account.id, day);
      if (!rec || rec.pending) continue;
      // 首排只在窗口尚未结束时才排计时器（窗口已过 → 当日不可能执行，不注册无意义计时器）
      if (rec.autoAttempts === 0 && rec.scheduledAt !== null && rec.manualAttempts === 0) {
        if (nowMs >= end) continue;
        planned.push({ accountId: account.id, atMs: rec.scheduledAt, kind: 'first' });
      } else if (rec.autoAttempts >= 1 && isRetryableKind(rec.status) && rec.retryAt !== null && rec.autoAttempts < L.MAX_AUTO_ATTEMPTS_PER_DAY && dayKeyOf(rec.retryAt) === day) {
        planned.push({ accountId: account.id, atMs: rec.retryAt, kind: 'retry' });
      }
    }
    for (const item of planned) scheduleAuto(item.accountId, item.atMs);
    return planned;
  }

  // ----- 对外：手动单账号 / 全部签到 / 开关 -----

  /** 手动单账号（同步返回）：返回 { checkin: 视图 } 或终态现状 { checkin, noop: true }；账号投影由 service 层完成。 */
  async function checkinAccount(accountId) {
    if (stopped) throw new ApiError(503, 'not_ready', ERROR_MESSAGES.not_ready);
    const acq = acquire(accountId, 'manual');
    if (!acq.ok) {
      if (acq.noop) return { checkin: acq.view, noop: true };
      throw acq.error;
    }
    let outcome = null;
    try {
      outcome = await execute(accountId, 'manual', acq.account);
    } finally {
      release(accountId);
    }
    const latest = store.getAccount(accountId);
    if (!latest) throw new ApiError(404, 'not_found', ERROR_MESSAGES.not_found);
    return { checkin: viewFor(latest), outcome };
  }

  function runAll() {
    if (stopped) throw new ApiError(503, 'not_ready', ERROR_MESSAGES.not_ready);
    if (currentRun) throw conflict('checkin_run_in_progress', ERROR_MESSAGES.run_in_progress);
    if (!ensureRecords()) throw new ApiError(500, 'storage_corrupt', ERROR_MESSAGES.records_corrupt);
    const nowMs = now();
    const day = dayKeyOf(nowMs);
    const targets = [];
    let skipped = 0;
    for (const account of store.listAccounts().filter(autoEligible)) {
      const rec = recordOf(account.id, day);
      if (rec && !rec.pending && isManualTerminalKind(rec.status)) skipped += 1; // 当日已签 / 终态：跳过，不发请求
      else targets.push(account.id);
    }
    const run = {
      id: `run_${randomHex(8)}`,
      startedAt: nowMs,
      finishedAt: null,
      running: true,
      total: targets.length,
      skipped,
      done: 0,
      success: 0,
      already: 0,
      failed: 0,
    };
    try {
      commit((next) => {
        // 批次记录追加即裁剪（T-06.7 体积有界，不依赖日界剪枝时机）
        next.runs = [...next.runs.slice(-(L.RUNS_KEEP - 1)), run];
        return true;
      });
    } catch (error) {
      // 落账失败：fixed 文案，extra 不带内部原因（错误体白名单只有 accountId / limit，T-02.6）；原因只进日志
      warnThrottled('run', 'checkin run record write failed', { category: String(error?.code || 'internal') });
      throw new ApiError(500, 'storage_corrupt', ERROR_MESSAGES.records_corrupt);
    }
    currentRun = run;
    // 受理即返回；后台串行执行，每个账号独立 try/catch，整体 .catch 兜底（T-05.1）
    void (async () => {
      const counts = { done: 0, success: 0, already: 0, failed: 0, skipped: run.skipped };
      try {
        for (const accountId of targets) {
          if (stopped) break;
          let outcome = null;
          try {
            outcome = await enqueue(accountId, 'run');
          } catch {
            outcome = { ok: false, reason: 'error' };
          }
          if (stopped) break;
          counts.done += 1;
          if (outcome?.ok && outcome.view) {
            if (outcome.view.status === 'success' || outcome.view.status === 'success_delayed') counts.success += 1;
            else if (outcome.view.detail === CHECKIN_KINDS.ALREADY) counts.already += 1;
            else counts.failed += 1;
          } else if (outcome?.reason === 'rejected') {
            counts.failed += 1; // 手动次数上限等
          } else {
            counts.skipped += 1; // 账号被删 / 被过滤 / 记录不可用：计跳过，不等待
          }
          if (currentRun) Object.assign(currentRun, counts);
        }
        if (stopped) return;
        const finished = { ...run, ...counts, running: false, finishedAt: now() };
        currentRun = null;
        try {
          commit((next) => {
            const index = next.runs.findIndex((item) => item.id === run.id);
            if (index >= 0) next.runs[index] = finished;
            else next.runs.push(finished);
            return true;
          });
        } catch (error) {
          warnThrottled('run', 'checkin run record write failed', { category: String(error?.code || 'internal') });
        }
        log('info', 'checkin run finished', {
          trigger: 'run',
          total: finished.total,
          skipped: finished.skipped,
          success: finished.success,
          already: finished.already,
          failed: finished.failed,
          tookMs: Math.max(0, now() - run.startedAt),
        });
      } catch (error) {
        currentRun = null;
        log('warn', 'checkin run aborted', { trigger: 'run', category: String(error?.code || 'internal') });
      }
    })().catch(() => {});
    return { accepted: true, runId: run.id, total: run.total, skipped: run.skipped };
  }

  function updateSettings(body) {
    if (!isPlainObject(body) || typeof body.autoCheckinEnabled !== 'boolean' || Object.keys(body).some((key) => key !== 'autoCheckinEnabled')) {
      throw new ApiError(400, 'invalid_request', ERROR_MESSAGES.settings_invalid);
    }
    if (stopped) throw new ApiError(503, 'not_ready', ERROR_MESSAGES.not_ready);
    const previous = readSettings();
    store.writeCheckinSettings({ version: 1, autoCheckinEnabled: body.autoCheckinEnabled, updatedAt: new Date(now()).toISOString() });
    if (body.autoCheckinEnabled) {
      if (ensureRecords()) safePlan('settings');
    } else {
      cancelAutoSchedule();
    }
    log('info', 'checkin auto schedule toggled', { autoEnabled: body.autoCheckinEnabled, previousKnown: !previous.settingsError });
    return { autoCheckinEnabled: body.autoCheckinEnabled };
  }

  /** 删除账号：取消当日排程、移出队列、删除签到记录（不复活）。 */
  function forgetAccount(accountId) {
    clearTimer(`acct:${accountId}`);
    for (let index = queue.length - 1; index >= 0; index -= 1) {
      if (queue[index].accountId === accountId) {
        const [item] = queue.splice(index, 1);
        item.onDone({ ok: false, reason: 'deleted' });
      }
    }
    if (!ensureRecords()) return;
    try {
      commit((next) => {
        let changed = false;
        for (const bucket of Object.values(next.days)) {
          if (isPlainObject(bucket) && Object.hasOwn(bucket, accountId)) {
            delete bucket[accountId];
            changed = true;
          }
        }
        if (Object.hasOwn(next.last, accountId)) {
          delete next.last[accountId];
          changed = true;
        }
        return changed;
      });
    } catch {
      /* 记录不可写：排程已取消、账号已删，不会有后续请求 */
    }
  }

  /**
   * 「重置状态」后（AC-05.4 / 01 §6 #8）：自动签到自下一个窗口恢复，当日不自动补发（仍可手动）。
   * 对当日尚未尝试的账号写入一条不可自动重试的当日记录；已有结果或未确认的记录不动。
   */
  function blockAutoForToday(accountId) {
    clearTimer(`acct:${accountId}`);
    if (!ensureRecords()) return;
    const nowMs = now();
    const day = dayKeyOf(nowMs);
    try {
      commit((next) => {
        const current = touchRecord(next, accountId, day);
        if (current.autoAttempts > 0 || current.pending) return false;
        next.days[day][accountId] = {
          ...blankRecord(day),
          day,
          manualAttempts: current.manualAttempts,
          autoAttempts: 1,
          status: CHECKIN_KINDS.AUTH_EXPIRED,
          pending: false,
          at: nowMs,
          trigger: 'manual',
        };
        return true;
      });
    } catch {
      /* 记录不可写：最坏情况为当日自动一次；账号状态本身已恢复 */
    }
  }

  // ----- 生命周期 -----

  /** activate 时调用：只做同步读盘（T-05.5），不排程；补跑由 start() 经计时器延后。 */
  function load() {
    try {
      const next = normalizeRecords(store.readCheckinRecords());
      if (!next) throw new ApiError(500, 'storage_corrupt', '签到记录文件异常');
      records = next;
      recordsCorrupt = false;
      // 上次进程被杀时残留的「进行中」批次：标记为已中断（不复活后台任务；刷新后不再显示进行中）
      const index = records.runs.findIndex((item) => item?.running === true);
      if (index >= 0) {
        try {
          commit((draft) => {
            const item = draft.runs[index];
            if (item) draft.runs[index] = { ...item, running: false, finishedAt: now(), interrupted: true };
            return true;
          });
        } catch {
          /* 下次启动再试 */
        }
      }
      prune();
    } catch {
      // 损坏文件不写回（不覆盖可恢复的数据）：内存保持空视图并标记损坏，每次访问重试读取（D-7 fail-closed）
      records = emptyRecords();
      recordsCorrupt = true;
    }
    const settings = readSettings();
    if (recordsCorrupt) warnThrottled('records', 'checkin records file unreadable, checkin stopped', {});
    if (settings.settingsError) warnThrottled('settings', 'checkin settings file unreadable, auto checkin paused', {});
  }

  /** activate 返回前调用：只做同步排程计算与计时器；窗口内补跑经计时器（≥1s）延后。 */
  function start() {
    stopped = false;
    safePlan('start');
  }

  function stop() {
    stopped = true;
    for (const key of [...scheduled.keys()]) clearTimer(key);
    stopWaiters();
    for (const item of queue.splice(0)) item.onDone({ ok: false, reason: 'stopped' });
    activeFlow = null; // 在途请求结果到达后被丢弃（finish 判 stopped）
    lastFlowAt.clear();
    lastFlowEndAt = 0;
    nextFlowEarliest = 0;
    currentRun = null;
    warnAt.clear();
  }

  function requestPlan() {
    if (stopped) return;
    safePlan('request');
  }

  return {
    load,
    start,
    stop,
    requestPlan,
    viewFor,
    metaView,
    checkinAccount,
    runAll,
    updateSettings,
    forgetAccount,
    blockAutoForToday,
    runState: () => publicRun(currentRun || records.runs[records.runs.length - 1] || null),
    _internals: {
      acquire,
      release,
      /**
       * 等待全部在途流程结束（测试驱动用：推进虚拟时钟 → fireDue → idle）。
       * 先让出一轮宏任务：计时器回调只同步 resolve 等待 Promise，pump 的续体（占锁）在微任务里才发生。
       * 返回时 activeFlow 为空；若仍有排队项，它们一定挂在等待计时器上（由虚拟时钟推进唤醒）。
       */
      idle: async () => {
        for (let index = 0; index < 4000; index += 1) {
          await new Promise((resolve) => setImmediate(resolve));
          if (!activeFlow) return true;
        }
        return false;
      },
      /** 全部未触发计时器（key 为 'sleep' 的是流程间隔 / 等待类）。 */
      scheduled: () => [
        ...[...scheduled.entries()].map(([key, entry]) => ({ key, fire: entry.fire })),
        ...[...waiters].map(() => ({ key: 'sleep', fire: null })),
      ],
      queueLength: () => queue.length,
      inFlight: () => (activeFlow ? { ...activeFlow } : null),
      timerCount: () => scheduled.size + waiters.size,
      records: () => structuredClone(records),
      recordsCorrupt: () => recordsCorrupt,
    },
  };
}

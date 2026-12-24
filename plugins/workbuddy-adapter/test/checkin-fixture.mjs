/* 每日签到测试夹具（v0.2.4，test-plan §4 测试设施扩展）：
 *  - 模拟上游签到端点（状态 / 领取 / 余额 / 刷新）按账号 accessToken 路由脚本，头校验与既有夹具同等严格；
 *  - 虚拟时钟 + 虚拟计时器 + 固定随机源（全部注入 service），任何用例不得真实睡眠等待窗口 / 退避；
 *  - setupCheckin()：真实 service + 临时数据目录 + 假宿主；drive()：推进虚拟时间并按序触发计时器、等待在途流程。
 * 夹具全部合成：不出现真实登录态 / uid / 令牌。
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { apiCall, createFakeHost, createFakeWorkbuddyBackend, hostError, makeAuthJson } from './helpers.mjs';
import { createService } from '../src/service.js';

export const STATUS_PATH = '/v2/billing/meter/checkin-activity-status';
export const CLAIM_PATH = '/v2/billing/meter/daily-checkin';
export const BALANCE_PATH = '/v2/billing/meter/get-user-resource';
export const REFRESH_PATH = '/v2/plugin/auth/token/refresh';
export const CN_BACKEND = 'https://www.workbuddy.cn';
export const GLOBAL_BACKEND = 'https://www.workbuddy.ai';
export const CHECKIN_PATHS = new Set([STATUS_PATH, CLAIM_PATH, BALANCE_PATH, REFRESH_PATH]);
/** 夹具参考日：北京时间 2026-12-21（周二）。 */
export const TODAY = '2026-12-21';
export const MINUTE = 60 * 1000;
export const HOUR = 60 * MINUTE;

/** 北京时间 `YYYY-MM-DD HH:mm[:ss]` → epoch ms（固定 UTC+8，与容器时区无关）。 */
export function bj(text) {
  const match = /^(\d{4}-\d{2}-\d{2})[ T](\d{2}):(\d{2})(?::(\d{2}))?$/.exec(String(text));
  if (!match) throw new Error(`bad bj() input: ${text}`);
  const ms = Date.parse(`${match[1]}T${match[2]}:${match[3]}:${match[4] || '00'}Z`) - 8 * HOUR;
  return ms;
}

// ---------- 虚拟时钟与计时器 ----------

/** 虚拟时钟：now() 注入 service；timers 注入签到模块；advanceTo() 触发到期计时器（同步回调）。 */
export function createVirtualClock(startMs) {
  const clock = { value: startMs, now: () => clock.value };
  let seq = 0;
  const pending = new Map();
  const fired = [];
  const timers = {
    set(fn, delayMs) {
      seq += 1;
      if (!Number.isFinite(delayMs) || delayMs < 0 || delayMs > 24 * 3600 * 1000 + 1) {
        throw new Error(`illegal timer delay: ${delayMs}`);
      }
      pending.set(seq, { id: seq, fn, at: clock.value + delayMs, delayMs });
      return seq;
    },
    clear(handle) {
      pending.delete(handle);
    },
  };
  const vc = {
    clock,
    timers,
    now: () => clock.value,
    fired,
    /** 未触发计时器（按到期时间升序）。 */
    pending: () => [...pending.values()].sort((a, b) => a.at - b.at).map((item) => ({ at: item.at, delayMs: item.delayMs })),
    pendingCount: () => pending.size,
    nextAt: () => {
      const list = vc.pending();
      return list.length ? list[0].at : null;
    },
    /** 推进到 toMs 并按序触发全部到期计时器；返回触发数。 */
    advanceTo(toMs) {
      if (!(toMs >= clock.value)) throw new Error('virtual clock cannot go backwards');
      clock.value = toMs;
      let count = 0;
      for (;;) {
        const due = [...pending.values()].filter((item) => item.at <= clock.value).sort((a, b) => a.at - b.at);
        if (due.length === 0) break;
        for (const item of due) {
          pending.delete(item.id);
          fired.push({ at: item.at });
          item.fn();
        }
        count += due.length;
      }
      return count;
    },
  };
  return vc;
}

/** 固定随机源（LCG）：同 seed 两次构建的排期与间隔逐字节一致。返回 [min, max) 整数。 */
export function createSeededRng(seed = 1) {
  let state = (Number(seed) >>> 0) || 1;
  const calls = [];
  const rng = (min, max) => {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
    const value = min + (state % Math.max(1, max - min));
    calls.push({ min, max, value });
    return value;
  };
  rng.calls = calls;
  return rng;
}

// ---------- 模拟上游 ----------

function headerOf(headers, name) {
  const target = String(name).toLowerCase();
  for (const [key, value] of Object.entries(headers || {})) {
    if (String(key).toLowerCase() === target) return String(value ?? '');
  }
  return '';
}

function jsonResponse(status, payload, headers = {}) {
  return { status, headers: { 'content-type': 'application/json', ...headers }, body: JSON.stringify(payload) };
}

/** 脚本构造器（每步可用；也可直接传字面量对象）。 */
export const script = {
  /** 状态端点：默认活动开放、今日未签。 */
  status: (fields = {}) => ({ kind: 'status', active: true, today_checked_in: false, ...fields }),
  inactive: (fields = {}) => ({ kind: 'status', active: false, ...fields }),
  already: (fields = {}) => ({ kind: 'status', active: true, today_checked_in: true, ...fields }),
  /** 领取端点：默认成功 +100（测试请显式传 credit 以免与「写死 100」混淆）。 */
  claim: (fields = {}) => ({ kind: 'claim', code: 0, credit: 100, ...fields }),
  /** 原始 JSON 响应（任意状态 / 体 / 头）。 */
  json: (status, body, headers = {}) => ({ kind: 'json', status, body, headers }),
  /** 宿主 API 抛错（code 为宿主错误码）。 */
  hostError: (code, message = '') => ({ kind: 'hostError', code, message }),
  /** 永不返回（在途崩溃 / 停用用例）。 */
  hang: () => ({ kind: 'hang' }),
  /** 挂起直到测试调用 backend.release(key, finalScript)。 */
  hold: (key, finalScript = script.claim()) => ({ kind: 'hold', key, finalScript }),
  /** 2xx 但响应体不可解析。 */
  garbage: (status = 200) => ({ kind: 'garbage', status }),
  /** 按调用顺序消费，最后一个重复。 */
  queue: (...steps) => steps,
};

/**
 * 模拟上游：拦截签到相关 4 个端点按账号 token 路由，其余委托既有 createFakeWorkbuddyBackend。
 * 脚本形态见 script.*；每个账号的脚本可为 { status, claim, balance, refresh } 或函数（收到 { index, token } 返回单步脚本）
 * 或数组（按该端点调用次序消费，最后一个重复）。
 */
export function createCheckinBackend({ baseOptions = {} } = {}) {
  const base = createFakeWorkbuddyBackend(baseOptions);
  const counts = { status: 0, claim: 0, balance: 0, refresh: 0, other: 0 };
  const calls = []; // { step, token, body, headers, at? , accountHint }
  const headerProblems = [];
  const perToken = new Map(); // token → { status, claim, balance, refresh }
  const tokenIndex = new Map(); // token → { status, claim, balance, refresh } 调用计数
  const requestIds = new Set();
  const held = new Map(); // key → [{ resolve, reject, script }]
  const preReleased = new Map(); // key → script：release() 先于 hold 到达时的预释放，免除测试时序依赖
  const aliasOf = new Map(); // 刷新后的新令牌 → 原导入令牌（按账号统计请求时合并）
  let defaultScripts = { status: script.status(), claim: script.claim(), balance: null, refresh: null };
  let failMode = null; // { code, message }：宿主 API 层抛错（先于上游）
  let realmOfToken = new Map(); // token → 'cn' | 'global'（由 registerAccount 登记）

  const STEP_OF_PATH = {
    [STATUS_PATH]: 'status',
    [CLAIM_PATH]: 'claim',
    [BALANCE_PATH]: 'balance',
    [REFRESH_PATH]: 'refresh',
  };

  function registerAccount(token, realm = 'cn', scriptsOfToken = {}) {
    realmOfToken.set(token, realm);
    perToken.set(token, { ...defaultScripts, ...perToken.get(token), ...scriptsOfToken });
    if (!tokenIndex.has(token)) tokenIndex.set(token, { status: 0, claim: 0, balance: 0, refresh: 0 });
  }

  function setScripts(token, patch) {
    if (!perToken.has(token)) registerAccount(token);
    Object.assign(perToken.get(token), patch);
  }

  function setDefaultScripts(patch) {
    defaultScripts = { ...defaultScripts, ...patch };
    for (const [token, entry] of perToken) {
      perToken.set(token, { ...defaultScripts, ...entry, ...patch });
    }
  }

  function verifyHeaders(req, step, token) {
    const headers = req.headers || {};
    const problems = [];
    if (String(req.method || '').toUpperCase() !== 'POST') problems.push('method');
    if (req.body !== '{}') problems.push('body');
    if (headers['content-type'] !== 'application/json') problems.push('content-type');
    if (!String(headers.authorization || '').startsWith('Bearer ')) problems.push('authorization');
    if (headerOf(headers, 'authorization') !== `Bearer ${token}`) problems.push('token-mismatch');
    if (!/^[a-f0-9]{32}$/.test(headerOf(headers, 'x-request-id'))) problems.push('x-request-id');
    const requestId = headerOf(headers, 'x-request-id');
    if (requestIds.has(requestId)) problems.push('reused-request-id');
    requestIds.add(requestId);
    if (headerOf(headers, 'x-client-platform') !== 'macos') problems.push('x-client-platform');
    if (!headerOf(headers, 'x-client-version')) problems.push('x-client-version');
    // v0.3.8 billing 档：单段 UA、无 x-product；闸门头必带；设备指纹 36 hex；cn origin/referer。
    if (headers['x-product'] !== undefined) problems.push('x-product-present');
    const ua = headerOf(headers, 'user-agent');
    if (step === 'refresh') {
      if (!(ua.startsWith('WorkBuddy/') && ua.includes('CLI/'))) problems.push('refresh-ua');
    } else if (!/^WorkBuddy\/5\.(13\.1|12\.5)$/.test(ua)) problems.push('billing-ua');
    if (headerOf(headers, 'x-codebuddy-request') !== '1') problems.push('x-codebuddy-request');
    for (const name of ['x-machine-id', 'x-session-id']) {
      const value = headerOf(headers, name);
      if (value && !/^[a-f0-9]{36}$/.test(value)) problems.push('machine-or-session-id-format');
    }
    if (Boolean(headers['x-enterprise-id']) === Boolean(headerOf(headers, 'x-no-enterprise-id'))) problems.push('enterprise-head-xor');
    if (headers['x-device-token'] || headers['X-Device-Token']) problems.push('device-token');
    // v0.3.8 origin/referer 按 realm：cn=codebuddy.cn、global=workbuddy.ai（两者其一且成对）
    const origin = String(headers.origin || '');
    const referer = String(headers.referer || '');
    const originOk = origin.startsWith('https://www.codebuddy.cn') || origin.startsWith('https://www.workbuddy.ai');
    const refererOk = referer.startsWith('https://www.codebuddy.cn/') || referer.startsWith('https://www.workbuddy.ai/');
    if (!originOk || !refererOk || !referer.startsWith(origin)) problems.push('origin-or-referer');
    if (step !== 'refresh' && !headerOf(headers, 'x-domain')) problems.push('x-domain');
    if (step === 'refresh' && headers['x-auth-refresh-source'] !== 'plugin') problems.push('refresh-source');
    return problems;
  }

  function resolveStep(entry, step, token) {
    const index = tokenIndex.get(token) || { status: 0, claim: 0, balance: 0, refresh: 0 };
    let value = entry?.[step] ?? defaultScripts[step];
    if (typeof value === 'function') {
      value = value({ index: index[step], token, step });
    }
    if (Array.isArray(value)) {
      if (value.length === 0) throw new Error(`empty script queue for ${step}`);
      value = value[Math.min(index[step], value.length - 1)];
    }
    return value;
  }

  function renderStatus(stepScript) {
    const data = {
      active: stepScript.active !== false,
      today_checked_in: stepScript.today_checked_in === true,
      ...(stepScript.todayCheckedIn !== undefined ? { todayCheckedIn: stepScript.todayCheckedIn } : {}),
      ...(stepScript.end_time !== undefined ? { end_time: stepScript.end_time } : {}),
      ...(stepScript.streak_days !== undefined ? { streak_days: stepScript.streak_days } : {}),
      ...(stepScript.activity_name !== undefined ? { activity_name: stepScript.activity_name } : {}),
      ...(stepScript.dataExtra || {}),
    };
    return jsonResponse(stepScript.httpStatus ?? 200, { code: stepScript.code ?? 0, msg: stepScript.msg ?? '', data, ...(stepScript.requestId ? { requestId: stepScript.requestId } : {}) }, stepScript.headers || {});
  }

  function renderClaim(stepScript) {
    const data = {};
    for (const key of ['credit', 'today_credit', 'daily_credit', 'bonus_credit', 'credit_delayed', 'creditDelayed', 'streak_days']) {
      if (stepScript[key] !== undefined) data[key] = stepScript[key];
    }
    return jsonResponse(
      stepScript.httpStatus ?? 200,
      { code: stepScript.code ?? 0, msg: stepScript.msg ?? '', data, ...(stepScript.requestId ? { requestId: stepScript.requestId } : {}) },
      stepScript.headers || {},
    );
  }

  function renderBalance(stepScript) {
    if (!stepScript || stepScript.fail) return jsonResponse(500, { code: 500, msg: 'billing unavailable' });
    const accounts = stepScript.accounts || [{ CapacityUnit: 'credits', CapacitySize: 1000, CycleCapacityRemain: 750 }];
    return jsonResponse(stepScript.httpStatus ?? 200, {
      code: 0,
      msg: '',
      data: { Response: { Data: { Accounts: accounts } } },
    });
  }

  function renderRefresh(stepScript, token) {
    if (!stepScript) {
      // 计数已在 httpRequest 统一完成；这里只取序号生成新令牌
      const n = counts.refresh;
      const fresh = `ck-access-refreshed-${n}`;
      // 刷新后的新 token 也登记到同一账号脚本（realm 继承）
      aliasOf.set(fresh, token);
      const realm = realmOfToken.get(token) || 'cn';
      const entry = perToken.get(token);
      if (entry) {
        realmOfToken.set(fresh, realm);
        perToken.set(fresh, entry);
        tokenIndex.set(fresh, tokenIndex.get(token));
      }
      return jsonResponse(200, { code: 0, msg: '', data: { accessToken: fresh, refreshToken: `ck-refresh-refreshed-${n}`, tokenType: 'Bearer', expiresIn: 7200, refreshExpiresIn: 7_776_000, domain: realm === 'global' ? 'www.workbuddy.ai' : 'www.workbuddy.cn' } });
    }
    if (stepScript.fail) return jsonResponse(200, { code: stepScript.code ?? 12153, msg: stepScript.msg ?? 'Offline user session not found' });
    return jsonResponse(stepScript.httpStatus ?? 200, stepScript.body || { code: 0, msg: '', data: { accessToken: `ck-access-rotated-${token}`, refreshToken: 'ck-refresh-rotated', expiresIn: 7200, refreshExpiresIn: 7_776_000 } });
  }

  async function runScript(stepScript, render, token, step) {
    if (!stepScript || typeof stepScript !== 'object') throw new Error(`bad script for ${step}: ${JSON.stringify(stepScript)}`);
    switch (stepScript.kind) {
      case 'hostError':
        throw hostError(stepScript.code, stepScript.message || 'host error');
      case 'hang':
        return new Promise(() => {});
      case 'hold': {
        const pre = preReleased.get(stepScript.key);
        if (pre) {
          preReleased.delete(stepScript.key);
          return runScript(pre, step === 'status' ? renderStatus : renderClaim, token, step);
        }
        return new Promise((resolve, reject) => {
          if (!held.has(stepScript.key)) held.set(stepScript.key, []);
          held.get(stepScript.key).push({ resolve, reject, finalScript: stepScript.finalScript });
        });
      }
      case 'garbage':
        return { status: stepScript.status, headers: { 'content-type': 'application/json' }, body: '{not json' };
      case 'json':
        return jsonResponse(stepScript.status, stepScript.body, stepScript.headers || {});
      default:
        return render(stepScript);
    }
  }

  async function httpRequest(req) {
    const url = new URL(req.url);
    const step = STEP_OF_PATH[url.pathname];
    const token = String(req.headers?.authorization || '').replace(/^Bearer\s+/i, '');
    if (!step || !perToken.has(token)) {
      // 非签到端点或未登记 token：交给既有夹具（登录链路 / 模型等）；余额端点对未登记 token 也按原夹具口径 401
      counts.other += 1;
      return base.httpRequest(req);
    }
    const index = tokenIndex.get(token);
    // 先按「调用前序号」解析队列脚本（第 n 次调用取 steps[n-1]），再计数
    const stepScript = resolveStep(perToken.get(token), step, token);
    index[step] += 1;
    counts[step] += 1;
    calls.push({ step, token, body: req.body, headers: structuredClone(req.headers || {}), url: req.url, timeoutMs: req.timeoutMs });
    const problems = verifyHeaders(req, step, token);
    if (problems.length) {
      headerProblems.push({ step, token, problems });
      return jsonResponse(400, { code: 400, msg: `headers invalid: ${problems.join(',')}` });
    }
    if (step === 'balance') {
      // v0.3.8 统一 accept-language：zh-CN / en-US（与 buildUpstreamHeaders 对齐）
      if (headerOf(req.headers, 'accept-language') !== (realmOfToken.get(token) === 'global' ? 'en-US' : 'zh-CN')) {
        headerProblems.push({ step, token, problems: ['accept-language'] });
      }
      const balanceScript = perToken.get(token).balance;
      return runScript(balanceScript, renderBalance, token, step);
    }
    if (step === 'refresh') return renderRefresh(perToken.get(token).refresh, token);
    return runScript(stepScript, step === 'status' ? renderStatus : renderClaim, token, step);
  }

  return {
    base,
    counts,
    calls,
    headerProblems,
    httpRequest,
    registerAccount,
    setScripts,
    setDefaultScripts,
    /**
     * 释放 hold：以 finalScript 结束该 key 的全部挂起调用。
     * 若此刻尚无挂起（请求还在途中），记为预释放：随后到达的该 key hold 立即以 finalScript 返回，避免测试时序竞态。
     */
    release(key, finalScript) {
      const list = held.get(key) || [];
      held.delete(key);
      if (list.length === 0) preReleased.set(key, finalScript);
      for (const item of list) {
        const rendered = finalScript || item.finalScript;
        Promise.resolve().then(() => item.resolve(rendered.kind ? runScript(rendered, rendered.kind === 'status' ? renderStatus : renderClaim, 'released', 'claim') : rendered));
      }
      return list.length;
    },
    heldCount: (key) => (held.get(key) || []).length,
    setFailMode(value) {
      failMode = value;
    },
    failModeError: () => (failMode ? hostError(failMode.code, failMode.message) : null),
    count: (step) => counts[step],
    /** 签到端点请求总数（状态 + 领取）。 */
    checkinCalls: () => counts.status + counts.claim,
    /** 按账号（原导入令牌及其刷新后令牌）统计某端点请求：返回调用记录数组。 */
    callsForToken: (token, step = 'claim') => {
      const tokens = new Set([token, ...[...aliasOf.entries()].filter(([, origin]) => origin === token).map(([fresh]) => fresh)]);
      return calls.filter((item) => item.step === step && tokens.has(item.token));
    },
    callsOf: (step) => calls.filter((item) => item.step === step),
  };
}

// ---------- service 组装 ----------

/**
 * 建一个运行中的插件：虚拟时钟置于 startMs（默认参考日 07:00 北京时间，窗口之前），账号按 accounts 导入。
 * accounts[]: { label, token, realm?, uid?, enterpriseId?, expiresIn?, enabled?, authExpired? }
 */
export async function setupCheckin(
  t,
  {
    prefix = 'wb-ck-',
    startMs = bj(`${TODAY} 07:00`),
    seed = 20261221,
    config = {},
    accounts = [{ label: 'ck-账号A', token: 'ck-tok-a' }],
    backendOptions = {},
    rngFactory = createSeededRng,
  } = {},
) {
  const vc = createVirtualClock(startMs);
  const backend = createCheckinBackend({ baseOptions: backendOptions });
  const fake = createFakeHost({ config });
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  const rng = rngFactory(seed);
  const secrets = [];
  let service = null;

  function build() {
    return createService({
      host: fake.host,
      dataDir,
      httpRequest: (req) => {
        const forced = backend.failModeError();
        if (forced) return Promise.reject(forced);
        return backend.httpRequest(req);
      },
      now: vc.now,
      rng,
      timers: vc.timers,
    });
  }

  async function importAccount(overrides = {}) {
    const { label, token, realm = 'cn', uid, enterpriseId = '', expiresIn = 86400, priority, note } = {
      label: `ck-账号${secrets.length + 1}`,
      token: `ck-tok-${secrets.length + 1}`,
      uid: `ck-uid-${secrets.length + 1}`,
      ...overrides,
    };
    backend.registerAccount(token, realm);
    if (token) secrets.push(token);
    if (uid) secrets.push(uid);
    const authJson = makeAuthJson({
      uid,
      enterpriseId,
      nickname: label,
      type: enterpriseId ? 'enterprise' : 'personal',
      domain: realm === 'global' ? 'www.workbuddy.ai' : 'www.workbuddy.cn',
      accessToken: token,
      refreshToken: `${token}-refresh`,
      expiresIn,
      nowMs: vc.now(),
    });
    secrets.push(`${token}-refresh`);
    const res = await apiCall(service, 'POST', '/accounts/import', {
      authJson,
      label,
      realm,
      ...(priority !== undefined ? { priority } : {}),
      ...(note !== undefined ? { note } : {}),
    });
    if (res.status !== 200) throw new Error(`import failed: ${res.status} ${JSON.stringify(res.data)}`);
    return res.data.account;
  }

  /** 同数据目录重启：停用旧实例 → 新实例（独立写队列与缓存）。 */
  async function restart({ activate = true } = {}) {
    if (service) service.deactivate();
    service = build();
    if (activate) await service.activate();
    return service;
  }

  /**
   * 推进虚拟时间到 toMs：按到期顺序触发计时器并等待每个在途流程结束。
   * 在途流程结束时才登记的下一个计时器（间隔 / 重试）若仍 ≤ toMs 会被继续处理，直到稳定（无在途流程且无 ≤ toMs 的计时器）。
   */
  async function drive(toMs) {
    // 先让当前在途流程在「当前虚拟时刻」完成（不推进时钟），避免把它的结束时间与后续间隔推到 toMs 之后
    await service._internals.checkin._internals.idle();
    for (let outer = 0; outer < 200; outer += 1) {
      for (let round = 0; round < 2000; round += 1) {
        const next = vc.nextAt();
        if (next === null || next > toMs) break;
        vc.advanceTo(next);
        await service._internals.checkin._internals.idle();
      }
      if (vc.now() < toMs) vc.advanceTo(toMs);
      await service._internals.checkin._internals.idle();
      const next = vc.nextAt();
      if (next === null || next > toMs) return;
    }
    throw new Error('drive() did not settle');
  }

  service = build();
  await service.activate();
  for (const item of accounts) {
    await importAccount(item);
  }
  const ctx = {
    get service() {
      return service;
    },
    backend,
    fake,
    vc,
    clock: vc.clock,
    dataDir,
    rng,
    secrets,
    importAccount,
    restart,
    drive,
    api: (method, path_, body, query) => apiCall(service, method, path_, body, query),
    /** 签到管理器（viewFor / metaView / runState …）。 */
    checkin: () => service._internals.checkin,
    /** 签到测试钩子：idle() / scheduled() / inFlight() / timerCount() / records() / recordsCorrupt() / acquire()。 */
    hooks: () => service._internals.checkin._internals,
    /** 账号签到视图（取列表）。 */
    viewOf: async (accountId) => {
      const res = await apiCall(service, 'GET', '/accounts');
      return res.data.items.find((item) => item.id === accountId)?.checkin || null;
    },
    /** 原始账号记录（快照比对用）。 */
    rawAccount: (accountId) => structuredClone(service._internals.store.getAccount(accountId)),
    readFile: (name) => fs.readFileSync(path.join(dataDir, name), 'utf8'),
    readRecords: () => JSON.parse(fs.readFileSync(path.join(dataDir, 'checkin-records.json'), 'utf8')),
  };
  if (t && typeof t.after === 'function') {
    t.after(() => {
      if (service) service.deactivate();
      fs.rmSync(dataDir, { recursive: true, force: true });
    });
  }
  return ctx;
}

/** 等待真实事件循环若干轮（用于「不等待执行完成」类断言前的微任务冲刷）。 */
export function flushMicrotasks(rounds = 6) {
  let promise = Promise.resolve();
  for (let index = 0; index < rounds; index += 1) {
    promise = promise.then(() => new Promise((resolve) => setImmediate(resolve)));
  }
  return promise;
}

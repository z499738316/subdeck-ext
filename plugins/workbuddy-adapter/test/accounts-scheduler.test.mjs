import assert from 'node:assert/strict';
import test from 'node:test';
import {
  applyOutcome,
  classifyError,
  cooldownSecondsFor,
  listBindings,
  pruneBindingState,
  selectAccount,
  parseResetDelay,
  parseRetryAfter,
} from '../src/scheduler.js';
import { OUTCOMES } from '../src/constants.js';
import { parseAccountImport, buildAuthDocument, publicAccount, validateAccountPatch } from '../src/accounts.js';
import { makeAuthJson } from './helpers.mjs';

function makeAccount(id, overrides = {}) {
  return {
    id,
    label: id,
    realm: 'cn',
    enabled: true,
    priority: 0,
    models: [{ id: 'deepseek-v4-pro' }],
    modelAllowlist: [],
    quota: { total: 1000, remain: 500, updatedAt: null },
    cooldown: { until: 0, kind: '', reason: '', setAt: 0 },
    errCount: 0,
    errWindowStart: 0,
    authExpired: false,
    lastUsedAt: 0,
    lastPickedAt: 0,
    stats: { requests: 0, successes: 0, failures: 0 },
    ...overrides,
  };
}

test('parseAccountImport：支持 .info JSON、区服推断、错误校验与元数据脱敏', () => {
  const parsed = parseAccountImport({
    authJson: makeAuthJson({ uid: 'u-1', nickname: 'Alice', domain: 'www.workbuddy.ai' }),
    note: '备注',
  });
  assert.equal(parsed.realm, 'global');
  assert.equal(parsed.label, 'Alice');
  assert.equal(parsed.meta.uid, 'u-1');
  assert.equal(parsed.note, '备注');

  const cn = parseAccountImport({ authJson: JSON.parse(makeAuthJson({ domain: 'copilot.tencent.com' })) });
  assert.equal(cn.realm, 'cn');

  const explicit = parseAccountImport({
    authJson: makeAuthJson({ domain: 'copilot.tencent.com' }),
    realm: 'global',
    label: '自定义',
    priority: 5,
  });
  assert.equal(explicit.realm, 'global');
  assert.equal(explicit.label, '自定义');
  assert.equal(explicit.priority, 5);

  assert.throws(() => parseAccountImport({ authJson: '{bad' }), (error) => error.code === 'validation_failed');
  assert.throws(() => parseAccountImport({ authJson: '{"auth":{}}' }), (error) => error.code === 'validation_failed');
  assert.throws(
    () => parseAccountImport({ authJson: '{"__proto__":{"x":1}}' }),
    (error) => error.code === 'validation_failed',
  );
  assert.throws(
    () => parseAccountImport({ authJson: JSON.stringify({ auth: { accessToken: 'x'.repeat(70 * 1024) } }) }),
    (error) => error.code === 'validation_failed',
  );
  assert.throws(
    () => parseAccountImport({ authJson: makeAuthJson(), priority: 999 }),
    (error) => error.code === 'validation_failed',
  );

  const doc = buildAuthDocument({
    token: { accessToken: 'at', refreshToken: 'rt', expiresIn: 3600, domain: 'shop.workbuddy.cn' },
    account: { uid: 'u-2', enterpriseId: 'e-2', nickname: 'Bob', type: 'personal' },
    nowMs: 1_000_000,
  });
  assert.equal(doc.auth.expiresAt, 1_000_000 + 3_600_000);
  assert.equal(doc.auth.refreshExpiresIn, 7_776_000);
  assert.equal(doc.account.uid, 'u-2');
  assert.equal(doc.account.type, 'personal');

  const view = publicAccount(
    makeAccount('acc_0123456789abcdef', {
      uid: 'uid-very-long-1234',
      authCipher: { v: 1, data: 'secret' },
      nickname: 'Alice',
      quota: { total: 1000, remain: 500, updatedAt: null },
    }),
  );
  assert.equal(view.uidMasked.includes('uid-'), true);
  assert.equal(view.uidMasked.includes('very-long'), false);
  assert.equal(JSON.stringify(view).includes('authCipher'), false);
  assert.equal(view.status, 'active');

  const patch = validateAccountPatch({ label: '新名字', priority: 2, maxConcurrency: 5, rpm: 60, modelAllowlist: ['m1', 'm1', 'm2'] });
  assert.deepEqual(patch.modelAllowlist, ['m1', 'm2']);
  assert.throws(() => validateAccountPatch({ rpm: -1 }), (error) => error.code === 'validation_failed');
  assert.throws(() => validateAccountPatch({}), (error) => error.code === 'validation_failed');
});

test('错误分类与冷却：WorkBuddy 业务码、HTTP 状态、Retry-After 与重置时间', () => {
  assert.equal(classifyError({ status: 200, code: '11128', message: 'content filter' }), OUTCOMES.MODERATION);
  assert.equal(classifyError({ status: 200, code: '6004', message: '' }), OUTCOMES.QUOTA_WINDOW);
  assert.equal(classifyError({ message: '超出频率限制' }), OUTCOMES.QUOTA_WINDOW);
  assert.equal(classifyError({ status: 200, code: '14018' }), OUTCOMES.QUOTA);
  assert.equal(classifyError({ status: 200, message: '余额不足' }), OUTCOMES.QUOTA);
  assert.equal(classifyError({ status: 402 }), OUTCOMES.QUOTA);
  assert.equal(classifyError({ code: '11140' }), OUTCOMES.RESTRICTED);
  assert.equal(classifyError({ status: 401 }), OUTCOMES.AUTH);
  assert.equal(classifyError({ message: 'Offline user session not found' }), OUTCOMES.AUTH);
  assert.equal(classifyError({ status: 429 }), OUTCOMES.TEMPORARY);
  assert.equal(classifyError({ status: 503 }), OUTCOMES.ERROR);
  assert.equal(classifyError({ status: 0, transport: true }), OUTCOMES.TRANSPORT);
  assert.equal(classifyError({ status: 400 }), OUTCOMES.CLIENT_ERROR);

  const nowMs = Date.parse('2026-12-18T10:00:00Z');
  assert.equal(parseRetryAfter({ 'Retry-After': '45' }, nowMs), 45);
  assert.equal(parseRetryAfter({ 'retry-after': new Date(nowMs + 90_000).toUTCString() }, nowMs), 90);
  assert.equal(cooldownSecondsFor(OUTCOMES.QUOTA_WINDOW, { headers: { 'retry-after': '120' }, nowMs }), 120);
  assert.equal(cooldownSecondsFor(OUTCOMES.QUOTA, { headers: { 'retry-after': '30' }, nowMs }), 30);
  assert.equal(
    cooldownSecondsFor(OUTCOMES.QUOTA, { message: '额度重置时间 2026-12-18 20:00:00 UTC+8', nowMs }),
    2 * 3600,
  );
  assert.equal(cooldownSecondsFor(OUTCOMES.QUOTA, { nowMs, defaultCooldownSeconds: 300 }), 300);
  assert.equal(cooldownSecondsFor(OUTCOMES.RESTRICTED, { nowMs }), 86400);
  assert.equal(cooldownSecondsFor(OUTCOMES.AUTH, { nowMs }), 300);
  assert.equal(cooldownSecondsFor(OUTCOMES.TEMPORARY, { nowMs }), 10);
  assert.equal(cooldownSecondsFor(OUTCOMES.TEMPORARY, { headers: { 'retry-after': '5' }, nowMs }), 10);
  assert.equal(cooldownSecondsFor(OUTCOMES.ERROR, { nowMs }), 60);
  assert.equal(parseResetDelay('bad message', nowMs), null);
});

test('applyOutcome：成功清零、额度冷却、错误阈值累计与审核不冷却', () => {
  const nowMs = 1_000_000;
  const base = makeAccount('acc_0123456789abcdef', { errCount: 2, cooldown: { until: nowMs + 10, kind: 'error', reason: 'x', setAt: 1 } });
  const ok = applyOutcome(base, OUTCOMES.SUCCESS, { nowMs });
  assert.equal(ok.errCount, 0);
  assert.equal(ok.cooldown.until, 0);
  assert.equal(ok.stats.requests, 1);
  assert.equal(ok.stats.successes, 1);
  assert.equal(ok.lastUsedAt, nowMs);

  const quota = applyOutcome(base, OUTCOMES.QUOTA_WINDOW, {
    nowMs,
    headers: { 'retry-after': '120' },
  });
  assert.equal(quota.cooldown.kind, 'quota_window');
  assert.equal(quota.cooldown.until, nowMs + 120_000);
  assert.equal(quota.errCount, 0);
  assert.equal(quota.stats.failures, 1);

  const moderation = applyOutcome(base, OUTCOMES.MODERATION, { nowMs, message: 'content moderation' });
  assert.equal(moderation.cooldown.until, nowMs + 10);
  assert.equal(moderation.errCount, 2);
  assert.equal(moderation.lastError.kind, 'moderation');

  let errorAcc = makeAccount('acc_0123456789abcdef', { errCount: 0, errWindowStart: 0 });
  for (let index = 0; index < 4; index += 1) {
    errorAcc = applyOutcome(errorAcc, OUTCOMES.ERROR, { nowMs: nowMs + index * 1000 });
    assert.equal(errorAcc.cooldown.until, 0);
    assert.equal(errorAcc.errCount, index + 1);
  }
  errorAcc = applyOutcome(errorAcc, OUTCOMES.ERROR, { nowMs: nowMs + 5000 });
  assert.equal(errorAcc.cooldown.kind, 'error_threshold');
  assert.equal(errorAcc.cooldown.until, nowMs + 5000 + 60_000);
  assert.equal(errorAcc.errCount, 0);

  const auth = applyOutcome(base, OUTCOMES.AUTH, { nowMs, authExpired: true });
  assert.equal(auth.cooldown.kind, 'auth');
  assert.equal(auth.authExpired, true);

  const original = makeAccount('acc_0123456789abcdef', { errCount: 0 });
  const snapshot = JSON.stringify(original);
  applyOutcome(original, OUTCOMES.QUOTA, { nowMs });
  assert.equal(JSON.stringify(original), snapshot, '不应修改入参');
});

test('selectAccount：健康过滤、优先级/额度/LRU、防撞号、会话亲和与切换上限', () => {
  const nowMs = 1_700_000_000_000;
  const accounts = [
    makeAccount('acc_0000000000000001', { priority: 0, quota: { remain: 100 } }),
    makeAccount('acc_0000000000000002', { priority: 1, quota: { remain: 50 } }),
    makeAccount('acc_0000000000000003', { priority: 1, quota: { remain: 200 } }),
    makeAccount('acc_0000000000000004', { enabled: false }),
    makeAccount('acc_0000000000000005', { authExpired: true }),
    makeAccount('acc_0000000000000006', { cooldown: { until: nowMs + 10_000, kind: 'quota' } }),
    makeAccount('acc_0000000000000007', { quota: { remain: 0 } }),
    makeAccount('acc_0000000000000008', { realm: 'global', priority: 99 }),
    makeAccount('acc_0000000000000009', { models: [{ id: 'other-model' }], priority: 99 }),
    makeAccount('acc_0000000000000010', { modelAllowlist: ['deepseek-v4-pro'], priority: 50, quota: { remain: 100 } }),
  ];
  const result = selectAccount({
    accounts,
    model: 'deepseek-v4-pro',
    realm: 'cn',
    nowMs,
    options: { sessionAffinity: true, random: () => 0 },
  });
  // 优先级 50 的 allowlist 账号优于优先级 1 的账号
  assert.equal(result.account.id, 'acc_0000000000000010');
  assert.equal(result.bindingState.bindings && Object.keys(result.bindingState.bindings).length, 0);

  // 同优先级按额度 -> 若额度相同按 LRU -> 压力
  const samePriority = [
    makeAccount('acc_0000000000000001', { priority: 1, quota: { remain: 100 }, lastUsedAt: 500 }),
    makeAccount('acc_0000000000000002', { priority: 1, quota: { remain: 200 }, lastUsedAt: 900 }),
  ];
  assert.equal(selectAccount({ accounts: samePriority, model: 'deepseek-v4-pro', realm: 'cn', nowMs, options: { random: () => 0 } }).account.id, 'acc_0000000000000002');
  const sameQuota = [
    makeAccount('acc_0000000000000001', { priority: 1, quota: { remain: 100 }, lastUsedAt: 900 }),
    makeAccount('acc_0000000000000002', { priority: 1, quota: { remain: 100 }, lastUsedAt: 100 }),
  ];
  assert.equal(selectAccount({ accounts: sameQuota, model: 'deepseek-v4-pro', realm: 'cn', nowMs, options: { random: () => 0 } }).account.id, 'acc_0000000000000002');

  // 防撞号：最近 100ms 内被选过的账号在存在其他候选时跳过
  const anti = [
    makeAccount('acc_0000000000000001', { priority: 5, lastPickedAt: nowMs - 10 }),
    makeAccount('acc_0000000000000002', { priority: 1, lastPickedAt: nowMs - 500 }),
  ];
  assert.equal(selectAccount({ accounts: anti, model: 'deepseek-v4-pro', realm: 'cn', nowMs, options: { random: () => 0 } }).account.id, 'acc_0000000000000002');
  // 若全部刚被选过则兜底
  const allRecent = [
    makeAccount('acc_0000000000000001', { priority: 5, lastPickedAt: nowMs - 10 }),
    makeAccount('acc_0000000000000002', { priority: 1, lastPickedAt: nowMs - 20 }),
  ];
  assert.equal(selectAccount({ accounts: allRecent, model: 'deepseek-v4-pro', realm: 'cn', nowMs, options: { random: () => 0 } }).account.id, 'acc_0000000000000001');

  // triedIds 排除
  const tried = new Set(['acc_0000000000000001']);
  assert.equal(selectAccount({ accounts, model: 'deepseek-v4-pro', realm: 'cn', nowMs, triedIds: tried }).account.id !== 'acc_0000000000000001', true);

  // 会话亲和：绑定后复用，不受余额变化影响
  const affAccounts = [
    makeAccount('acc_0000000000000001', { quota: { remain: 100 } }),
    makeAccount('acc_0000000000000002', { quota: { remain: 500 } }),
  ];
  const first = selectAccount({
    accounts: affAccounts,
    model: 'deepseek-v4-pro',
    realm: 'cn',
    sessionKey: 'sess-1',
    tenantScope: 'key-1',
    nowMs,
    options: { random: () => 0 },
  });
  assert.equal(first.account.id, 'acc_0000000000000002');
  assert.equal(first.selectionReason, 'initial');
  const second = selectAccount({
    accounts: affAccounts,
    model: 'deepseek-v4-pro',
    realm: 'cn',
    sessionKey: 'sess-1',
    tenantScope: 'key-1',
    nowMs: nowMs + 1000,
    bindingState: first.bindingState,
    options: { random: () => 0 },
  });
  assert.equal(second.account.id, 'acc_0000000000000002');
  assert.equal(second.selectionReason, 'session_binding');

  // 绑定账号不可用：重绑并记录切换事件；60 秒内切换超过 3 次抛错
  const rebound = selectAccount({
    accounts: [makeAccount('acc_0000000000000001'), makeAccount('acc_0000000000000002', { enabled: false })],
    model: 'deepseek-v4-pro',
    realm: 'cn',
    sessionKey: 'sess-1',
    tenantScope: 'key-1',
    nowMs: nowMs + 2000,
    bindingState: first.bindingState,
  });
  assert.equal(rebound.account.id, 'acc_0000000000000001');
  assert.equal(rebound.selectionReason, 'rebound_after_unavailable');
  const bindKey = 'key-1|sess-1|deepseek-v4-pro';
  assert.deepEqual(rebound.bindingState.switchEvents[bindKey], [nowMs + 2000]);

  const stateAtLimit = {
    bindings: { [bindKey]: { accountId: 'acc_0000000000000002', model: 'deepseek-v4-pro', updatedAt: nowMs } },
    switchEvents: { [bindKey]: [nowMs - 1000, nowMs - 900, nowMs - 800] },
  };
  assert.throws(
    () =>
      selectAccount({
        accounts: [makeAccount('acc_0000000000000001'), makeAccount('acc_0000000000000002', { enabled: false })],
        model: 'deepseek-v4-pro',
        realm: 'cn',
        sessionKey: 'sess-1',
        tenantScope: 'key-1',
        nowMs,
        bindingState: stateAtLimit,
      }),
    (error) => error.code === 'session_switch_limit' && error.status === 429,
  );

  // 无可用候选
  const none = selectAccount({
    accounts: [makeAccount('acc_0000000000000001', { enabled: false })],
    model: 'deepseek-v4-pro',
    realm: 'cn',
    nowMs,
  });
  assert.equal(none.account, null);
  assert.equal(none.selectionReason, 'no_candidate');

  // 绑定列表脱敏显示 session hash
  const listed = listBindings(first.bindingState, nowMs + 1000);
  assert.equal(listed.length, 1);
  assert.equal(listed[0].model, 'deepseek-v4-pro');
  assert.equal(listed[0].sessionHash.endsWith('…'), true);
  const pruned = pruneBindingState(first.bindingState, nowMs + 31 * 24 * 3600 * 1000);
  assert.equal(Object.keys(pruned.bindings).length, 0);
});

test('selectAccount：FEFO 临期积分优先（v0.3.5）', () => {
  const nowMs = 1_700_000_000_000;
  const day = 24 * 3600 * 1000;

  // 临期积分多的账号优先于余额更高的账号（同优先级）
  const fefo = [
    makeAccount('acc_0000000000000001', { quota: { remain: 4000, packages: [] } }),
    makeAccount('acc_0000000000000002', {
      quota: {
        remain: 2200,
        packages: [
          { name: 'p1', total: 500, remain: 500, expiresAt: new Date(nowMs + 2 * day).toISOString() },
          { name: 'p2', total: 1500, remain: 1500, expiresAt: new Date(nowMs + 20 * day).toISOString() },
        ],
      },
    }),
  ];
  assert.equal(selectAccount({ accounts: fefo, model: 'deepseek-v4-pro', realm: 'cn', nowMs, options: { random: () => 0 } }).account.id, 'acc_0000000000000002');

  // 临期窗口（7 天）外的积分不计入
  const outsideWindow = [
    makeAccount('acc_0000000000000001', { quota: { remain: 4000, packages: [{ name: 'far', total: 900, remain: 900, expiresAt: new Date(nowMs + 8 * day).toISOString() }] } }),
    makeAccount('acc_0000000000000002', { quota: { remain: 2200, packages: [{ name: 'near', total: 100, remain: 100, expiresAt: new Date(nowMs + 6 * day).toISOString() }] } }),
  ];
  assert.equal(selectAccount({ accounts: outsideWindow, model: 'deepseek-v4-pro', realm: 'cn', nowMs, options: { random: () => 0 } }).account.id, 'acc_0000000000000002');

  // 已过期积分包不参与
  const expired = [
    makeAccount('acc_0000000000000001', { quota: { remain: 4000, packages: [{ name: 'old', total: 500, remain: 500, expiresAt: new Date(nowMs - day).toISOString() }] } }),
    makeAccount('acc_0000000000000002', { quota: { remain: 100, packages: [{ name: 'near', total: 10, remain: 10, expiresAt: new Date(nowMs + day).toISOString() }] } }),
  ];
  assert.equal(selectAccount({ accounts: expired, model: 'deepseek-v4-pro', realm: 'cn', nowMs, options: { random: () => 0 } }).account.id, 'acc_0000000000000002');

  // 无临期积分时回落到余额排序（两号都无临期）
  const fallback = [
    makeAccount('acc_0000000000000001', { quota: { remain: 4000, packages: [] } }),
    makeAccount('acc_0000000000000002', { quota: { remain: 100, packages: [] } }),
  ];
  assert.equal(selectAccount({ accounts: fallback, model: 'deepseek-v4-pro', realm: 'cn', nowMs, options: { random: () => 0 } }).account.id, 'acc_0000000000000001');

  // 优先级仍高于 FEFO
  const priorityFirst = [
    makeAccount('acc_0000000000000001', { priority: 10, quota: { remain: 100, packages: [] } }),
    makeAccount('acc_0000000000000002', { priority: 0, quota: { remain: 100, packages: [{ name: 'near', total: 900, remain: 900, expiresAt: new Date(nowMs + day).toISOString() }] } }),
  ];
  assert.equal(selectAccount({ accounts: priorityFirst, model: 'deepseek-v4-pro', realm: 'cn', nowMs, options: { random: () => 0 } }).account.id, 'acc_0000000000000001');
});

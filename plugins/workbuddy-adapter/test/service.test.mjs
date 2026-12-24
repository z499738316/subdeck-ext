import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { createService } from '../src/service.js';
import {
  apiCall,
  assertNoSecretsInValue,
  createFakeHost,
  createFakeRequest,
  createFakeResponse,
  createFakeWorkbuddyBackend,
  hostError,
  makeAuthJson,
} from './helpers.mjs';

async function setup(t, { config = {}, backendOptions = {}, nowStart = 1_700_000_000_000 } = {}) {
  const backend = createFakeWorkbuddyBackend(backendOptions);
  const fake = createFakeHost({ config });
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'wb-service-'));
  const clock = { value: nowStart, now: () => clock.value };
  let failMode = null;
  const httpRequest = async (req) => {
    if (failMode === 'timeout') throw hostError('network_denied', '出站请求超时');
    if (failMode === 'denied') throw hostError('network_denied', '目标地址指向内网或回环，已阻止');
    if (failMode === 'rate') throw hostError('rate_limited', '请求过于频繁');
    return backend.httpRequest(req);
  };
  const service = createService({
    host: fake.host,
    dataDir,
    httpRequest,
    now: clock.now,
  });
  await service.activate();
  t.after(() => {
    service.deactivate();
    fs.rmSync(dataDir, { recursive: true, force: true });
  });
  return {
    backend,
    fake,
    dataDir,
    clock,
    service,
    setFailMode(value) {
      failMode = value;
    },
    async importAccount(overrides = {}) {
      const backendAuth = backend.auth;
      const res = await apiCall(service, 'POST', '/accounts/import', {
        authJson: makeAuthJson({
          nowMs: clock.value,
          accessToken: backendAuth.accessToken,
          refreshToken: backendAuth.refreshToken,
          domain: backendAuth.domain,
        }),
        label: '测试账号A',
        realm: 'cn',
        ...overrides,
      });
      return res;
    },
  };
}

test('meta 与配置：网关规格（v0.2.1 可用）、公共路径与凭据密钥检查', async (t) => {
  const ctx = await setup(t);
  const meta = await apiCall(ctx.service, 'GET', '/meta');
  assert.equal(meta.status, 200);
  assert.equal(meta.data.plugin.id, 'workbuddy-adapter');
  assert.equal(meta.data.plugin.version, '0.3.10');
  assert.equal(meta.data.gateway.available, true);
  assert.equal(meta.data.gateway.reason, '');
  assert.equal(meta.data.gateway.routePath, '/plugin-http/workbuddy-adapter');
  assert.equal(meta.data.gateway.publicBasePath, '/plugin-http/workbuddy-adapter/v1');
  assert.deepEqual(meta.data.gateway.openaiPaths, ['/v1/chat/completions', '/v1/models']);
  assert.equal(meta.data.config.credentialKeySet, true);
  assert.equal(meta.data.accounts.total, 0);

  ctx.fake.state.config.defaultRealm = 'global';
  ctx.fake.state.config.maxAccountsPerRequest = 5;
  await ctx.service.configChanged(ctx.fake.host);
  const meta2 = await apiCall(ctx.service, 'GET', '/meta');
  assert.equal(meta2.data.config.defaultRealm, 'global');
  assert.equal(meta2.data.config.maxAccountsPerRequest, 5);
  assert.equal(meta.data.config.autoRefresh, '900', '默认每 15 分钟自动刷新（v0.3.7 降频）');
  assert.equal(meta.data.config.autoRefreshSec, 900);

  ctx.fake.state.config.autoRefresh = 'off';
  await ctx.service.configChanged(ctx.fake.host);
  const offMeta = await apiCall(ctx.service, 'GET', '/meta');
  assert.equal(offMeta.data.config.autoRefresh, 'off');
  assert.equal(offMeta.data.config.autoRefreshSec, null, 'off 不调度自动刷新');
  ctx.fake.state.config.autoRefresh = '60';
  await ctx.service.configChanged(ctx.fake.host);
  assert.equal((await apiCall(ctx.service, 'GET', '/meta')).data.config.autoRefreshSec, 60);
  ctx.fake.state.config.autoRefresh = '5';
  await ctx.service.configChanged(ctx.fake.host);
  const fallbackMeta = await apiCall(ctx.service, 'GET', '/meta');
  assert.equal(fallbackMeta.data.config.autoRefresh, '900', '非法间隔回落默认');
  assert.equal(fallbackMeta.data.config.autoRefreshSec, 900);

  ctx.fake.state.config.credentialKey = '';
  await ctx.service.configChanged(ctx.fake.host);
  const blocked = await ctx.importAccount();
  assert.equal(blocked.status, 409);
  assert.equal(blocked.data.error.code, 'config_required');
});

test('账号导入/列表/更新/删除与加密脱敏', async (t) => {
  const ctx = await setup(t);
  const imported = await ctx.importAccount({
    authJson: makeAuthJson({ accessToken: 'import-token-secret', nowMs: ctx.clock.value }),
  });
  assert.equal(imported.status, 200, JSON.stringify(imported.data));
  assert.equal(imported.data.updated, false);
  const account = imported.data.account;
  assert.match(account.id, /^acc_[a-f0-9]{16}$/);
  assert.equal(account.label, '测试账号A');
  assert.equal(account.status, 'active');
  assertNoSecretsInValue(imported.data, ['import-token-secret', 'imported-refresh-token-123']);

  const fileText = fs.readFileSync(path.join(ctx.dataDir, 'accounts.json'), 'utf8');
  assert.equal(fileText.includes('import-token-secret'), false);
  assert.ok(fileText.includes('"iv"'));
  const logText = JSON.stringify(ctx.fake.state.logs);
  assert.equal(logText.includes('import-token-secret'), false);

  const duplicate = await ctx.importAccount();
  assert.equal(duplicate.status, 409);
  assert.equal(duplicate.data.error.code, 'account_exists');
  assert.equal(duplicate.data.error.accountId, account.id);

  const overwritten = await ctx.importAccount({ label: '覆盖后的名称', overwrite: true });
  assert.equal(overwritten.status, 200);
  assert.equal(overwritten.data.updated, true);
  assert.equal(overwritten.data.account.id, account.id);
  assert.equal(overwritten.data.account.label, '覆盖后的名称');

  const globalImport = await apiCall(ctx.service, 'POST', '/accounts/import', {
    authJson: makeAuthJson({ uid: 'uid-global', domain: 'www.workbuddy.ai', nowMs: ctx.clock.value }),
    realm: 'global',
    label: '国际账号',
  });
  assert.equal(globalImport.status, 200);
  const list = await apiCall(ctx.service, 'GET', '/accounts');
  assert.equal(list.data.items.length, 2);
  const filteredRealm = await apiCall(ctx.service, 'GET', '/accounts?realm=global');
  assert.equal(filteredRealm.data.items.length, 1);
  const filteredStatus = await apiCall(ctx.service, 'GET', '/accounts?status=disabled');
  assert.equal(filteredStatus.data.items.length, 0);
  const searched = await apiCall(ctx.service, 'GET', '/accounts?q=覆盖');
  assert.equal(searched.data.items.length, 1);

  const updated = await apiCall(ctx.service, 'PUT', `/accounts/${account.id}`, {
    label: '新名称',
    note: '备注',
    priority: 5,
    maxConcurrency: 4,
    rpm: 60,
    modelAllowlist: ['deepseek-v4-pro'],
    enabled: false,
  });
  assert.equal(updated.status, 200, JSON.stringify(updated.data));
  assert.equal(updated.data.label, '新名称');
  assert.equal(updated.data.priority, 5);
  assert.equal(updated.data.status, 'disabled');
  assert.deepEqual(updated.data.modelAllowlist, ['deepseek-v4-pro']);

  const reset = await apiCall(ctx.service, 'POST', `/accounts/${account.id}/reset-state`, {});
  assert.equal(reset.status, 200);
  assert.equal(reset.data.status, 'disabled');

  const deleted = await apiCall(ctx.service, 'DELETE', `/accounts/${account.id}`);
  assert.equal(deleted.status, 200);
  assert.equal(deleted.data.deleted, true);
  const afterDelete = await apiCall(ctx.service, 'GET', '/accounts');
  assert.equal(afterDelete.data.items.length, 1);
});

test('账号刷新：自动刷新过期 Token、同步模型与额度，并处理部分失败/认证失效', async (t) => {
  const ctx = await setup(t);
  // expiresAt 已过期 -> refresh 自动发生
  const expiredJson = makeAuthJson({
    accessToken: 'access-token-old-123',
    refreshToken: 'refresh-token-old-123',
    expiresIn: 10,
    nowMs: ctx.clock.value - 3600 * 1000,
  });
  const imported = await ctx.importAccount({ authJson: expiredJson });
  assert.equal(imported.status, 200, JSON.stringify(imported.data));
  const accountId = imported.data.account.id;

  const refreshed = await apiCall(ctx.service, 'POST', `/accounts/${accountId}/refresh`, {});
  assert.equal(refreshed.status, 200, JSON.stringify(refreshed.data));
  assert.equal(refreshed.data.modelsUpdated, true);
  assert.equal(refreshed.data.quotaUpdated, true);
  assert.equal(refreshed.data.account.models.length, 2);
  assert.equal(refreshed.data.account.quota.remain, 750);
  assert.equal(refreshed.data.account.quota.total, 1000);
  assert.equal(ctx.backend.refreshCount, 1);
  const refreshCall = ctx.backend.calls.find((call) => call.url.endsWith('/v2/plugin/auth/token/refresh'));
  assert.equal(refreshCall.headers['x-refresh-token'], 'refresh-token-old-123');
  assert.equal(refreshCall.headers['x-auth-refresh-source'], 'plugin');

  // 新 token 已保存且下次不再 refresh
  const second = await apiCall(ctx.service, 'POST', `/accounts/${accountId}/refresh`, {});
  assert.equal(second.status, 200, JSON.stringify(second.data));
  assert.equal(ctx.backend.refreshCount, 1);

  // 部分失败：模型失败但额度成功 -> 200 + warnings
  ctx.backend.failModels(true);
  const partial = await apiCall(ctx.service, 'POST', `/accounts/${accountId}/refresh`, {});
  assert.equal(partial.status, 200, JSON.stringify(partial.data));
  assert.equal(partial.data.modelsUpdated, false);
  assert.equal(partial.data.quotaUpdated, true);
  assert.equal(partial.data.warnings.length, 1);
  assert.equal(partial.data.warnings[0].field, 'models');
  ctx.backend.failModels(false);

  // 全部失败 -> 502
  ctx.backend.failModels(true);
  ctx.backend.failBalance(true);
  const failed = await apiCall(ctx.service, 'POST', `/accounts/${accountId}/refresh`, {});
  assert.equal(failed.status, 502);
  assert.equal(failed.data.error.code, 'upstream_unavailable');
  ctx.backend.failModels(false);
  ctx.backend.failBalance(false);

  // Token 刷新失败 -> authExpired
  ctx.backend.failRefresh(true);
  ctx.clock.value += 3 * 3600 * 1000; // 让当前 token 过期
  const authFailed = await apiCall(ctx.service, 'POST', `/accounts/${accountId}/refresh`, {});
  assert.equal(authFailed.status, 401);
  assert.equal(authFailed.data.error.code, 'auth_expired');
  const list = await apiCall(ctx.service, 'GET', '/accounts');
  assert.equal(list.data.items[0].status, 'auth_expired');
  assert.equal(list.data.items[0].authExpired, true);

  // 重新导入覆盖后恢复可用
  const reimported = await ctx.importAccount({ authJson: makeAuthJson({ nowMs: ctx.clock.value }), overwrite: true });
  assert.equal(reimported.status, 200);
  assert.equal(reimported.data.account.status, 'active');

  // 凭据加密密钥变更 -> 不可解密
  ctx.fake.state.config.credentialKey = 'another-key';
  await ctx.service.configChanged(ctx.fake.host);
  const mismatch = await apiCall(ctx.service, 'POST', `/accounts/${accountId}/refresh`, {});
  assert.equal(mismatch.status, 409);
  assert.equal(mismatch.data.error.code, 'credential_key_mismatch');
});

test('OAuth 流程：start/poll pending/ready/commit、重复账号更新、取消与过期', async (t) => {
  const ctx = await setup(t);
  const started = await apiCall(ctx.service, 'POST', '/accounts/oauth/start', { realm: 'cn' });
  assert.equal(started.status, 200, JSON.stringify(started.data));
  assert.ok(started.data.loginId);
  assert.match(started.data.authUrl, /^https:\/\/auth\.example\.test\//);
  assert.equal(started.data.authUrl.includes('state-secret'), true); // 授权链接本身包含 state，但不单独返回 state
  assert.equal(JSON.stringify(started.data).includes('"state"'), false);
  const loginId = started.data.loginId;

  const pending = await apiCall(ctx.service, 'GET', `/accounts/oauth/${loginId}`);
  assert.equal(pending.status, 200);
  assert.equal(pending.data.status, 'pending');

  ctx.backend.completeLogin();
  // 账号接口返回 12151（账号尚未就绪）：保持 pending，且后续轮询复用已取到的 token 不重复轮询 token 端点
  ctx.backend.setAccountPending(true);
  const waitingAccount = await apiCall(ctx.service, 'GET', `/accounts/oauth/${loginId}`);
  assert.equal(waitingAccount.status, 200);
  assert.equal(waitingAccount.data.status, 'pending');
  const tokenPollsAfterPending = ctx.backend.tokenPolls;
  ctx.backend.setAccountPending(false);
  const ready = await apiCall(ctx.service, 'GET', `/accounts/oauth/${loginId}`);
  assert.equal(ready.status, 200, JSON.stringify(ready.data));
  assert.equal(ready.data.status, 'ready');
  assert.equal(ready.data.account.nickname, '测试账号');
  assert.equal(ready.data.account.uid, 'wb-uid-1001');
  assert.equal(ready.data.account.departmentFullName, '研发部');
  assert.equal(ctx.backend.tokenPolls, tokenPollsAfterPending);
  assert.ok(ctx.backend.accountPolls >= 2);
  assertNoSecretsInValue(ready.data, ['access-token-old-123', 'refresh-token-old-123']);

  const committed = await apiCall(ctx.service, 'POST', `/accounts/oauth/${loginId}/commit`, {
    label: 'OAuth 账号',
    note: '通过链接添加',
    priority: 3,
  });
  assert.equal(committed.status, 200, JSON.stringify(committed.data));
  assert.equal(committed.data.account.label, 'OAuth 账号');
  assert.equal(committed.data.account.priority, 3);
  const accountId = committed.data.account.id;

  const afterCommit = await apiCall(ctx.service, 'GET', `/accounts/oauth/${loginId}`);
  assert.equal(afterCommit.status, 404);

  // 再次 OAuth 同 UID -> 覆盖更新已有账号
  ctx.backend.resetLogin();
  const second = await apiCall(ctx.service, 'POST', '/accounts/oauth/start', { realm: 'cn' });
  ctx.backend.completeLogin();
  const ready2 = await apiCall(ctx.service, 'GET', `/accounts/oauth/${second.data.loginId}`);
  assert.equal(ready2.data.status, 'ready');
  const commit2 = await apiCall(ctx.service, 'POST', `/accounts/oauth/${second.data.loginId}/commit`, {
    label: '再次授权',
  });
  assert.equal(commit2.status, 200);
  assert.equal(commit2.data.updated, true);
  assert.equal(commit2.data.account.id, accountId);
  assert.equal(commit2.data.account.label, '再次授权');

  // 取消会话
  const third = await apiCall(ctx.service, 'POST', '/accounts/oauth/start', { realm: 'cn' });
  const cancelled = await apiCall(ctx.service, 'DELETE', `/accounts/oauth/${third.data.loginId}`);
  assert.equal(cancelled.status, 200);
  assert.equal(cancelled.data.cancelled, true);
  assert.equal((await apiCall(ctx.service, 'GET', `/accounts/oauth/${third.data.loginId}`)).status, 404);

  // 会话过期
  ctx.backend.resetLogin();
  const fourth = await apiCall(ctx.service, 'POST', '/accounts/oauth/start', { realm: 'cn' });
  ctx.clock.value += 11 * 60 * 1000;
  const expired = await apiCall(ctx.service, 'GET', `/accounts/oauth/${fourth.data.loginId}`);
  assert.equal(expired.status, 404);

  // OAuth 错误码 -> status error，不无限 pending
  const fifth = await apiCall(ctx.service, 'POST', '/accounts/oauth/start', { realm: 'cn' });
  ctx.backend.failTokenWithCode(14018);
  const errored = await apiCall(ctx.service, 'GET', `/accounts/oauth/${fifth.data.loginId}`);
  assert.equal(errored.status, 200);
  assert.equal(errored.data.status, 'error');
  assert.match(errored.data.message, /业务码|额度|14018|失败/);

  // 未完成不能 commit
  const notReady = await apiCall(ctx.service, 'POST', `/accounts/oauth/${fifth.data.loginId}/commit`, {});
  assert.equal(notReady.status, 409);
  assert.equal(notReady.data.error.code, 'oauth_not_ready');

  // 国际版 OAuth：使用 workbuddy-ai platform 与 /v2/plugin/login/account?state=...
  ctx.backend.resetLogin();
  const globalStart = await apiCall(ctx.service, 'POST', '/accounts/oauth/start', { realm: 'global' });
  assert.equal(globalStart.status, 200, JSON.stringify(globalStart.data));
  ctx.backend.completeLogin();
  const globalReady = await apiCall(ctx.service, 'GET', `/accounts/oauth/${globalStart.data.loginId}`);
  assert.equal(globalReady.status, 200, JSON.stringify(globalReady.data));
  assert.equal(globalReady.data.status, 'ready');
  const globalCommit = await apiCall(ctx.service, 'POST', `/accounts/oauth/${globalStart.data.loginId}/commit`, {
    label: '国际 OAuth 账号',
  });
  assert.equal(globalCommit.status, 200, JSON.stringify(globalCommit.data));
  assert.equal(globalCommit.data.account.realm, 'global');
  assert.ok(ctx.backend.calls.some((call) => call.url.includes('platform=workbuddy-ai')));
});

test('对外 API Key 管理与 OpenAI 网关入口（鉴权/模型列表/请求校验）', async (t) => {
  const ctx = await setup(t);
  const imported = await ctx.importAccount();
  assert.equal(imported.status, 200);
  await apiCall(ctx.service, 'POST', `/accounts/${imported.data.account.id}/refresh`, {});

  const created = await apiCall(ctx.service, 'POST', '/keys', { label: 'Subdeck 上游', note: '测试' });
  assert.equal(created.status, 200, JSON.stringify(created.data));
  const rawKey = created.data.key;
  assert.match(rawKey, /^wbk_[a-f0-9]{64}$/);
  assert.equal(created.data.record.prefix, rawKey.slice(0, 12));
  const keyId = created.data.record.id;

  const fileText = fs.readFileSync(path.join(ctx.dataDir, 'api-keys.json'), 'utf8');
  assert.equal(fileText.includes(rawKey), false);
  assert.ok(fileText.includes('keyHash'));
  // v0.2.1（KREVEAL-01 补充）：落盘含 keyCipher 密文（v1 结构），仍无明文/简单编码
  assert.ok(fileText.includes('keyCipher'));
  assert.ok(fileText.includes('"iv"') && fileText.includes('"tag"') && fileText.includes('"data"'));
  for (const encoded of [Buffer.from(rawKey).toString('base64'), Buffer.from(rawKey).toString('hex'), encodeURIComponent(rawKey)]) {
    assert.equal(fileText.includes(encoded), false, `不得出现简单编码：${encoded.slice(0, 16)}…`);
  }
  const list = await apiCall(ctx.service, 'GET', '/keys');
  assert.equal(list.data.total, 1);
  assertNoSecretsInValue(list.data, [rawKey]);
  // v0.2.1（KREVEAL-13）：列表项字段集冻结，不含密文与哈希
  const FIELD_SET = ['createdAt', 'enabled', 'id', 'label', 'lastUsedAt', 'note', 'prefix'];
  assert.deepEqual(Object.keys(list.data.items[0]).sort(), FIELD_SET, '列表项字段集恰好冻结');
  assert.equal(JSON.stringify(list.data).includes('keyHash'), false);
  assert.equal(JSON.stringify(list.data).includes('keyCipher'), false);

  // 网关入口（经 handleHttp 接线）：校验 Key 与模型列表；细粒度数据面用例见 gateway-*.test.mjs
  const gatewayCall = (req) => {
    const response = createFakeResponse();
    const request = createFakeRequest(req);
    return ctx.service.handleHttp(request, response).then(() => ({ status: response.statusCode, body: response.bodyText }));
  };
  const unauth = await gatewayCall({ method: 'GET', path: '/v1/models', headers: {} });
  assert.equal(unauth.status, 401);
  const badKey = await gatewayCall({ method: 'GET', path: '/v1/models', headers: { authorization: 'Bearer bad' } });
  assert.equal(badKey.status, 401);
  const listModels = await gatewayCall({
    method: 'GET',
    path: '/v1/models',
    headers: { authorization: `Bearer ${rawKey}` },
  });
  assert.equal(listModels.status, 200);
  const modelsBody = JSON.parse(listModels.body);
  assert.deepEqual(modelsBody.data.map((item) => item.id), ['deepseek-v4-pro', 'glm-5.2']);
  const badChat = await gatewayCall({
    method: 'POST',
    path: '/v1/chat/completions',
    headers: { authorization: `Bearer ${rawKey}` },
    bodyText: '{"model":"deepseek-v4-pro","messages":[]}',
  });
  assert.equal(badChat.status, 400);
  assert.equal(JSON.parse(badChat.body).error.code, 'invalid_request_error');

  // 轮换后旧 Key 失效、新 Key 可用
  const rotated = await apiCall(ctx.service, 'POST', `/keys/${keyId}/rotate`, {});
  assert.equal(rotated.status, 200);
  const newKey = rotated.data.key;
  assert.notEqual(newKey, rawKey);
  const oldKeyCheck = await gatewayCall({ method: 'GET', path: '/v1/models', headers: { authorization: `Bearer ${rawKey}` } });
  assert.equal(oldKeyCheck.status, 401);
  const newKeyCheck = await gatewayCall({ method: 'GET', path: '/v1/models', headers: { authorization: `Bearer ${newKey}` } });
  assert.equal(newKeyCheck.status, 200);

  const deleted = await apiCall(ctx.service, 'DELETE', `/keys/${keyId}`);
  assert.equal(deleted.status, 200);
  assert.equal((await apiCall(ctx.service, 'GET', '/keys')).data.total, 0);
  const deletedCheck = await gatewayCall({ method: 'GET', path: '/v1/models', headers: { authorization: `Bearer ${newKey}` } });
  assert.equal(deletedCheck.status, 401);
});

test('会话绑定查询/清空、错误处理与请求安全', async (t) => {
  const ctx = await setup(t);
  const accountId = 'acc_0123456789abcdef';
  await ctx.service._internals.store.saveBindings({
    bindings: {
      'scope|sessionhash1234|deepseek-v4-pro': {
        accountId,
        provider: 'workbuddy',
        model: 'deepseek-v4-pro',
        updatedAt: ctx.clock.value,
      },
    },
    switchEvents: {},
  });
  const bindings = await apiCall(ctx.service, 'GET', '/bindings');
  assert.equal(bindings.status, 200);
  assert.equal(bindings.data.items.length, 1);
  assert.equal(bindings.data.items[0].sessionHash, 'sessionh…');
  assert.equal(bindings.data.items[0].model, 'deepseek-v4-pro');
  assert.equal(bindings.data.items[0].active, true);

  const cleared = await apiCall(ctx.service, 'DELETE', '/bindings');
  assert.equal(cleared.status, 200);
  assert.equal((await apiCall(ctx.service, 'GET', '/bindings')).data.items.length, 0);

  const badJson = await ctx.service.handleApi({
    method: 'POST',
    path: '/accounts/import',
    query: {},
    headers: {},
    body: '{bad',
    contentType: 'application/json',
  });
  assert.equal(badJson.status, 400);
  const proto = await ctx.service.handleApi({
    method: 'POST',
    path: '/accounts/import',
    query: {},
    headers: {},
    body: '{"__proto__":{"polluted":true}}',
    contentType: 'application/json',
  });
  assert.equal(proto.status, 400);
  const traversal = await apiCall(ctx.service, 'GET', '/accounts/../meta');
  assert.equal(traversal.status, 400);
  const missingAccount = await apiCall(ctx.service, 'POST', '/accounts/acc_ffffffffffffffff/refresh', {});
  assert.equal(missingAccount.status, 404);
  const emptyDelete = await ctx.service.handleApi({
    method: 'DELETE',
    path: '/bindings',
    query: {},
    headers: {},
    body: '[object Object]',
    contentType: '',
  });
  assert.equal(emptyDelete.status, 200);

  ctx.setFailMode('timeout');
  const started = await ctx.service.handleApi({
    method: 'POST',
    path: '/accounts/oauth/start',
    query: {},
    headers: {},
    body: JSON.stringify({ realm: 'cn' }),
    contentType: 'application/json',
  });
  assert.equal(started.status, 504);
  assert.equal(JSON.parse(started.body).error.code, 'timeout');
  ctx.setFailMode('denied');
  const denied = await ctx.service.handleApi({
    method: 'POST',
    path: '/accounts/oauth/start',
    query: {},
    headers: {},
    body: JSON.stringify({ realm: 'cn' }),
    contentType: 'application/json',
  });
  assert.equal(denied.status, 403);
  assert.equal(JSON.parse(denied.body).error.code, 'network_denied');
  ctx.setFailMode('rate');
  const rate = await ctx.service.handleApi({
    method: 'POST',
    path: '/accounts/oauth/start',
    query: {},
    headers: {},
    body: JSON.stringify({ realm: 'cn' }),
    contentType: 'application/json',
  });
  assert.equal(rate.status, 429);
  assert.equal(JSON.parse(rate.body).error.code, 'rate_limited');
});

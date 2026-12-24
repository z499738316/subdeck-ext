import assert from 'node:assert/strict';
import test from 'node:test';
import {
  backendForRealm,
  buildUpstreamHeaders,
  createUpstream,
  decorateAuthUrl,
  createLoginTrace,
  shouldRefreshAuth,
} from '../src/upstream.js';
import { buildAuthDocument } from '../src/accounts.js';
import { ApiError } from '../src/errors.js';
import { createFakeHost, createFakeWorkbuddyBackend, headerOfRequest } from './helpers.mjs';

const CN = 'https://www.workbuddy.cn';
const GLOBAL = 'https://www.workbuddy.ai';

function setup(backendOptions = {}) {
  const backend = createFakeWorkbuddyBackend(backendOptions);
  const fake = createFakeHost({ httpHandler: backend.httpRequest });
  const nowRef = { value: 1_700_000_000_000 };
  const upstream = createUpstream({ httpRequest: fake.host.http.request, now: () => nowRef.value });
  const config = {
    cnBackend: CN,
    globalBackend: GLOBAL,
    defaultTimeoutMs: 5000,
  };
  return { backend, fake, nowRef, upstream, config };
}

test('上游后端与请求头：WorkBuddy 桌面端身份画像、无旧设备指纹头、区服默认值', () => {
  assert.equal(backendForRealm('cn', { cnBackend: `${CN}/`, globalBackend: GLOBAL }), CN);
  assert.equal(backendForRealm('global', { cnBackend: CN, globalBackend: `${GLOBAL}/` }), GLOBAL);
  assert.throws(() => backendForRealm('cn', { cnBackend: 'ftp://x' }), (error) => error.code === 'config_invalid');
  assert.throws(() => backendForRealm('cn', { cnBackend: 'https://u:p@x' }), (error) => error.code === 'config_invalid');

  const cnAccount = {
    realm: 'cn',
    uid: 'u-1',
    enterpriseId: 'e-1',
    departmentFullName: '研发部',
    domain: 'www.workbuddy.cn',
  };
  const cnHeaders = buildUpstreamHeaders(
    cnAccount,
    { accessToken: 'tok', domain: 'www.workbuddy.cn' },
    {},
    1_700_000_000_000,
  );
  assert.equal(cnHeaders.authorization, 'Bearer tok');
  assert.equal(cnHeaders['x-user-id'], 'u-1');
  assert.equal(cnHeaders['x-enterprise-id'], 'e-1');
  assert.equal(cnHeaders['x-tenant-id'], 'e-1');
  assert.equal(cnHeaders['x-department-info'], '研发部');
  assert.equal(cnHeaders['x-domain'], 'www.workbuddy.cn');
  // v0.3.8：管理面不发 x-product；闸门头/来源域/语言/设备指纹按 uid 稳定派生
  assert.equal(cnHeaders['x-product'], undefined);
  assert.equal(cnHeaders['x-codebuddy-request'], '1');
  assert.equal(cnHeaders['origin'], 'https://www.codebuddy.cn');
  assert.equal(cnHeaders['referer'], 'https://www.codebuddy.cn/');
  assert.equal(cnHeaders['accept-language'], 'zh-CN');
  assert.match(cnHeaders['x-machine-id'], /^[a-f0-9]{36}$/);
  assert.match(cnHeaders['x-session-id'], /^[a-f0-9]{36}$/);
  assert.equal(cnHeaders['x-requested-with'], 'XMLHttpRequest');
  assert.equal(cnHeaders['x-client-version'], '5.13.1');
  assert.equal(cnHeaders['x-client-platform'], 'macos');
  assert.equal(cnHeaders['x-client-product'], 'WorkBuddy');
  assert.equal(cnHeaders['user-agent'], 'WorkBuddy/5.13.1 WorkBuddy/5.13.1 CLI/2.185.0');
  assert.match(cnHeaders['x-request-id'], /^[a-f0-9]{32}$/);
  const another = buildUpstreamHeaders(
    cnAccount,
    { accessToken: 'tok', domain: 'www.workbuddy.cn' },
    {},
    1_700_000_000_000,
  );
  assert.notEqual(another['x-request-id'], cnHeaders['x-request-id']);
  // 设备指纹跨调用恒定（uid 派生），仅 request-id 每次新
  assert.equal(another['x-machine-id'], cnHeaders['x-machine-id']);
  assert.equal(another['x-session-id'], cnHeaders['x-session-id']);

  const globalHeaders = buildUpstreamHeaders(
    { realm: 'global', uid: 'u-g', enterpriseId: '', domain: 'www.workbuddy.ai' },
    { accessToken: 'tok-g', domain: 'www.workbuddy.ai' },
    {},
    1_700_000_000_000,
    { mode: 'cli' },
  );
  assert.equal(globalHeaders['x-client-version'], '5.12.5');
  assert.equal(globalHeaders['x-client-product'], 'workbuddy-ai');
  assert.equal(globalHeaders['user-agent'], 'WorkBuddy/5.12.5 workbuddy-ai/5.12.5 CLI/2.181.0');
  assert.equal(globalHeaders['x-enterprise-id'], undefined);
  assert.equal(globalHeaders['x-department-info'], undefined);
  // 个人号显式声明无企业；global 来源域与语言对齐国际客户端
  assert.equal(globalHeaders['x-no-enterprise-id'], '1');
  assert.equal(globalHeaders['origin'], 'https://www.workbuddy.ai');
  assert.equal(globalHeaders['accept-language'], 'en-US');

  assert.equal(shouldRefreshAuth({ expiresAt: 1_700_000_100_000 }, 1_700_000_000_000), false);
  assert.equal(shouldRefreshAuth({ expiresAt: 1_700_000_030_000 }, 1_700_000_000_000), true);
  assert.equal(shouldRefreshAuth({ lastRefreshTime: 1_700_000_000_000, expiresIn: 30 }, 1_700_000_000_000), true);
  assert.equal(shouldRefreshAuth({}, 1_700_000_000_000), false);
});

test('授权链接修饰：国内版含 version+trace 参数，国际版仅 version，保留原查询串与 hash', () => {
  const trace = createLoginTrace();
  const cn = decorateAuthUrl('https://auth.example/x?a=1#frag', 'cn', trace);
  assert.match(cn, /^https:\/\/auth\.example\/x\?a=1&version=5\.13\.1&traceparent=00-[a-f0-9]{32}-[a-f0-9]{16}-01&loginSessionId=/);
  assert.match(cn, new RegExp(`loginSessionId=${trace.sessionId}`));
  assert.match(cn, new RegExp(`login_owner_id=${trace.ownerId}`));
  assert.match(cn, /#frag$/);
  const global = decorateAuthUrl('https://auth.example/y', 'global', trace);
  assert.equal(global, 'https://auth.example/y?version=5.12.5');
});

test('OAuth 国内版：platform=workbuddy、auth/token pending 11217、/v2/plugin/account 取账号与 12151', async () => {
  const { backend, fake, upstream, config } = setup();
  const started = await upstream.startOAuth({ realm: 'cn', config });
  assert.match(started.state, /^state-secret-/);
  assert.match(started.authUrl, /version=5\.13\.1/);
  assert.match(started.authUrl, /loginSessionId=/);
  assert.match(started.cookie, /wb_sid=/);

  const stateCall = backend.calls.find((call) => call.url.includes('/v2/plugin/auth/state'));
  assert.match(stateCall.url, /platform=workbuddy$/);
  assert.equal(headerOfRequest(stateCall, 'x-custom-channel-id'), 'unknown');
  assert.equal(headerOfRequest(stateCall, 'x-device-name'), 'MacBook%20Pro');
  assert.equal(headerOfRequest(stateCall, 'x-product'), 'SaaS');
  assert.equal(headerOfRequest(stateCall, 'origin'), '');

  const session = { ...started, realm: 'cn' };
  assert.equal(await upstream.pollOAuthToken(session, config), null);
  backend.completeLogin();
  const token = await upstream.pollOAuthToken(session, config);
  assert.equal(token.accessToken, 'access-token-old-123');
  assert.equal(token.tokenType, 'Bearer');

  backend.setAccountPending(true);
  assert.deepEqual(await upstream.fetchOAuthAccount(session, token, config), {
    pending: true,
    account: null,
  });
  backend.setAccountPending(false);
  const result = await upstream.fetchOAuthAccount(session, token, config);
  assert.equal(result.pending, false);
  assert.equal(result.account.uid, 'wb-uid-1001');
  assert.equal(result.account.departmentFullName, '研发部');
  const accountCall = backend.calls.find((call) => new URL(call.url).pathname === '/v2/plugin/account');
  assert.ok(accountCall, '国内版账号接口应为 /v2/plugin/account');
  assert.equal(new URL(accountCall.url).search, '');
  assert.equal(headerOfRequest(accountCall, 'x-domain'), 'www.workbuddy.cn');

  const doc = buildAuthDocument({ token, account: result.account, nowMs: 1_700_000_000_000 });
  assert.equal(doc.auth.accessToken, 'access-token-old-123');
  assert.equal(doc.auth.tokenType, 'Bearer');
  assert.equal(doc.auth.expiresAt, 1_700_000_000_000 + 3_600_000);
  assert.equal(doc.account.uid, 'wb-uid-1001');
  assert.equal(doc.account.departmentFullName, '研发部');
  assert.equal(doc.account.type, 'enterprise');

  assert.equal(JSON.stringify(fake.state.logs).includes('state-secret-'), false);
});

test('OAuth 国际版：platform=workbuddy-ai、账号接口带 state 与 no-identity、账号列表快照', async () => {
  const { backend, upstream, config } = setup();
  const started = await upstream.startOAuth({ realm: 'global', config });
  const stateCall = backend.calls.find((call) => call.url.includes('/v2/plugin/auth/state'));
  assert.match(stateCall.url, /platform=workbuddy-ai$/);
  assert.equal(headerOfRequest(stateCall, 'x-client-product'), 'workbuddy-ai');
  assert.equal(headerOfRequest(stateCall, 'x-device-id'), '');
  assert.match(started.authUrl, /version=5\.12\.5/);
  assert.equal(started.authUrl.includes('loginSessionId'), false);

  const session = { ...started, realm: 'global' };
  backend.completeLogin();
  const token = await upstream.pollOAuthToken(session, config);
  const result = await upstream.fetchOAuthAccount(session, token, config);
  assert.equal(result.pending, false);
  assert.equal(result.account.uid, 'wb-uid-1001');
  const accountCall = backend.calls.find(
    (call) => new URL(call.url).pathname === '/v2/plugin/login/account',
  );
  assert.ok(accountCall);
  assert.equal(new URL(accountCall.url).searchParams.get('state'), started.state);
  assert.equal(headerOfRequest(accountCall, 'x-no-user-id'), 'true');
  assert.ok(backend.calls.some((call) => new URL(call.url).pathname === '/v2/plugin/accounts'));
});

test('OAuth 错误码：12005/11212/11216 等授权错误给出可读标签且不假装 pending', async () => {
  for (const [code, label] of [
    [12005, '授权席位已满'],
    [11212, '授权已过期'],
    [11216, '试用已过期'],
  ]) {
    const { backend, upstream, config } = setup();
    const started = await upstream.startOAuth({ realm: 'cn', config });
    backend.failTokenWithCode(code);
    const session = { ...started, realm: 'cn' };
    await assert.rejects(
      () => upstream.pollOAuthToken(session, config),
      (error) =>
        error.code === 'upstream_rejected' &&
        error.extra?.upstreamCode === code &&
        error.message.includes(label) &&
        error.message.includes(String(code)),
    );
  }
  const { backend, upstream, config } = setup();
  const started = await upstream.startOAuth({ realm: 'cn', config });
  backend.failTokenWithCode(14018);
  await assert.rejects(
    () => upstream.pollOAuthToken({ ...started, realm: 'cn' }, config),
    (error) => error.code === 'upstream_rejected' && error.extra?.upstreamCode === 14018,
  );
  await assert.rejects(
    () => upstream.startOAuth({ realm: 'cn', config: { ...config, cnBackend: 'ftp://bad' } }),
    (error) => error.code === 'config_invalid',
  );
});

test('Token 刷新：refresh 头、trace、返回新令牌与错误映射', async () => {
  const { backend, upstream, config } = setup();
  const account = {
    realm: 'cn',
    uid: 'wb-uid-1001',
    enterpriseId: 'ent-2001',
    departmentFullName: '研发部',
    domain: 'www.workbuddy.cn',
  };
  const auth = {
    accessToken: 'access-token-old-123',
    refreshToken: 'refresh-token-old-123',
    tokenType: 'Bearer',
    domain: 'www.workbuddy.cn',
    expiresAt: 1,
  };
  const refreshed = await upstream.refreshAuth({ account, auth, config });
  assert.equal(refreshed.accessToken, 'access-token-refreshed-1');
  assert.equal(refreshed.refreshToken, 'refresh-token-refreshed-1');
  assert.equal(refreshed.domain, 'www.workbuddy.cn');
  assert.equal(refreshed.lastRefreshTime, 1_700_000_000_000);
  assert.equal(refreshed.expiresAt, 1_700_000_000_000 + 7200 * 1000);
  const call = backend.calls.find((item) => item.url.endsWith('/v2/plugin/auth/token/refresh'));
  assert.equal(headerOfRequest(call, 'x-refresh-token'), 'refresh-token-old-123');
  assert.equal(headerOfRequest(call, 'x-auth-refresh-source'), 'plugin');
  assert.match(headerOfRequest(call, 'authorization'), /^Bearer access-token-old-123/);
  assert.ok(headerOfRequest(call, 'x-trace-id'));

  await assert.rejects(
    () => upstream.refreshAuth({ account, auth: { ...auth, refreshToken: '' }, config }),
    (error) => error.code === 'auth_failed' && error.status === 401,
  );
  backend.failRefresh(true);
  await assert.rejects(
    () => upstream.refreshAuth({ account, auth: refreshed, config }),
    (error) => error.code === 'auth_failed' && error.status === 401,
  );
});

test('模型列表与积分额度：请求头、两种模型结构、credits 汇总与错误映射', async () => {
  const { backend, upstream, config } = setup();
  const account = {
    realm: 'cn',
    uid: 'wb-uid-1001',
    enterpriseId: 'ent-2001',
    accountType: 'enterprise',
    departmentFullName: '研发部',
    domain: 'www.workbuddy.cn',
  };
  const auth = backend.auth;

  const models = await upstream.fetchModels({ account, auth, config });
  assert.equal(models.length, 2);
  assert.equal(models[0].id, 'deepseek-v4-pro');
  assert.equal(models[0].credits, 'x0.05');
  const call = backend.calls.find((item) => item.url.includes('/v2/enterprises/ent-2001/models'));
  assert.equal(headerOfRequest(call, 'x-user-id'), 'wb-uid-1001');
  assert.equal(headerOfRequest(call, 'x-department-info'), '研发部');
  assert.equal(headerOfRequest(call, 'x-client-product'), 'WorkBuddy');

  const personal = await upstream.fetchModels({
    account: { ...account, accountType: 'personal' },
    auth,
    config,
  });
  assert.equal(personal.length, 2);
  assert.ok(backend.calls.some((item) => item.url.includes('/v2/enterprises/personal/models')));

  backend.setModelsPayload({
    agents: [{ models: ['m-a', 'm-b'] }, { models: [{ id: 'm-b' }, { id: 'm-c' }] }],
  });
  const fallbackModels = await upstream.fetchModels({ account, auth, config });
  assert.deepEqual(fallbackModels.map((item) => item.id), ['m-a', 'm-b', 'm-c']);

  const balance = await upstream.fetchBalance({ account, auth, config });
  assert.deepEqual(balance, {
    total: 1000,
    remain: 750,
    known: true,
    expiresAt: null,
    packages: [{ name: '', total: 1000, remain: 750, expiresAt: null }],
  });
  const balanceCall = backend.calls.find((item) => item.url.endsWith('/v2/billing/meter/get-user-resource'));
  // v0.3.8 billing 档：统一 accept-language zh-CN、单段 UA、无 x-product
  assert.equal(headerOfRequest(balanceCall, 'accept-language'), 'zh-CN');
  assert.equal(headerOfRequest(balanceCall, 'user-agent'), 'WorkBuddy/5.13.1');
  assert.equal(headerOfRequest(balanceCall, 'x-product'), '');
  assert.equal(headerOfRequest(balanceCall, 'x-codebuddy-request'), '1');

  backend.setBalanceAccounts([{ CapacityUnit: 'tokens', CapacitySize: 5 }]);
  const unknown = await upstream.fetchBalance({ account, auth, config });
  assert.equal(unknown.known, false);
  assert.equal(unknown.expiresAt, null);
  assert.deepEqual(unknown.packages, []);

  backend.failModels(true);
  await assert.rejects(
    () => upstream.fetchModels({ account, auth, config }),
    (error) => error.code === 'upstream_unavailable',
  );
  backend.failModels(false);
  backend.failBalance(true);
  await assert.rejects(
    () => upstream.fetchBalance({ account, auth, config }),
    (error) => error.code === 'upstream_unavailable',
  );
  backend.failBalance(false);

  await assert.rejects(
    () => upstream.fetchModels({ account, auth: { ...auth, accessToken: 'wrong' }, config }),
    (error) => error instanceof ApiError && error.code === 'auth_failed' && error.status === 401,
  );
});

test('积分到期明细（v0.3.2）：ExpiredTime / CycleEndTime(+08:00) / DeductionEndTime 回退、过滤零余额与非 credits、按到期排序', async () => {
  const { backend, upstream, config } = setup();
  const account = {
    realm: 'cn',
    uid: 'wb-uid-1001',
    enterpriseId: 'ent-2001',
    accountType: 'enterprise',
    departmentFullName: '研发部',
    domain: 'www.workbuddy.cn',
  };
  const auth = backend.auth;
  backend.setBalanceAccounts([
    {
      CapacityUnit: 'credits',
      CapacitySize: 500,
      CycleCapacityRemain: 272,
      PackageName: 'Buddy AI个人体验版',
      CycleEndTime: '2026-12-31 23:59:59',
    },
    {
      CapacityUnit: 'credits',
      CapacitySize: 100,
      CycleCapacityRemain: 0,
      PackageName: '零余额包',
      CycleEndTime: '2026-12-01 00:00:00',
    },
    {
      CapacityUnit: 'credits',
      CapacitySize: 200,
      CycleCapacityRemain: 100,
      PackageName: 'Buddy AI个人国内运营裂变包',
      CycleEndTime: '2027-01-22 08:13:49',
    },
    {
      CapacityUnit: 'credits',
      CapacitySize: 300,
      CycleCapacityRemain: 50,
      PackageName: '优先 ExpiredTime 包',
      ExpiredTime: '2027-01-02 08:00:00',
      CycleEndTime: '2027-02-01 00:00:00',
    },
    {
      CapacityUnit: 'credits',
      CapacitySize: 40,
      CycleCapacityRemain: 25,
      PackageName: '仅 DeductionEndTime 包',
      DeductionEndTime: 1800576829000,
    },
    { CapacityUnit: 'tokens', CapacitySize: 999, CycleCapacityRemain: 888 },
  ]);
  const balance = await upstream.fetchBalance({ account, auth, config });
  assert.equal(balance.known, true);
  assert.equal(balance.total, 1140);
  assert.equal(balance.remain, 447);
  // 最早到期：2026-12-31 23:59:59 +08:00 = 2026-12-31T15:59:59.000Z
  assert.equal(balance.expiresAt, '2026-12-31T15:59:59.000Z');
  assert.deepEqual(balance.packages, [
    { name: 'Buddy AI个人体验版', total: 500, remain: 272, expiresAt: '2026-12-31T15:59:59.000Z' },
    { name: '优先 ExpiredTime 包', total: 300, remain: 50, expiresAt: '2027-01-02T00:00:00.000Z' },
    { name: 'Buddy AI个人国内运营裂变包', total: 200, remain: 100, expiresAt: '2027-01-22T00:13:49.000Z' },
    { name: '仅 DeductionEndTime 包', total: 40, remain: 25, expiresAt: new Date(1800576829000).toISOString() },
  ]);
});

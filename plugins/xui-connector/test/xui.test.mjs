import assert from 'node:assert/strict';
import test from 'node:test';
import {
  normalizeBaseUrl,
  validatePanelFields,
  validateEmail,
  parseJsonField,
  normalizeInbound,
  nodeTypeOf,
  deriveSnapshot,
  buildVlessRealityPayload,
  buildHysteria2Payload,
  buildClientCreateBodyV3,
  buildLegacyClientConfig,
  addLegacyClientToInbound,
  updateLegacyClientInInbound,
  updateNodePayloadFromInput,
  createXuiClient,
  sanitizeText,
  buildSubscriptionUrl,
  isPlausibleSubscriptionContent,
  subIdIndexFromInbounds,
  buildV3UpdateBody,
  findRawClientConfig,
  V3_UPDATE_FIELDS,
} from '../src/xui.js';
import { ApiError } from '../src/errors.js';
import { generateRealityKeypair, maskSecret, sha256Hex } from '../src/crypto.js';
import { createXuiBackend, hostError } from './helpers.mjs';

test('normalizeBaseUrl 接受 http/https 与路径，拒绝凭据/查询串/非 http', () => {
  assert.equal(normalizeBaseUrl(' https://panel.example.com:2053/ '), 'https://panel.example.com:2053');
  assert.equal(normalizeBaseUrl('http://192.168.10.9:2053/base/'), 'http://192.168.10.9:2053/base');
  assert.throws(() => normalizeBaseUrl('ftp://host'), /仅支持/);
  assert.throws(() => normalizeBaseUrl('https://user:pass@host'), /账号密码/);
  assert.throws(() => normalizeBaseUrl('https://host/?a=1'), /查询串/);
  assert.throws(() => normalizeBaseUrl('not a url'), /长度|格式/);
});

test('validatePanelFields 校验面板参数与认证方式', () => {
  const valid = validatePanelFields({
    name: '日本面板',
    baseUrl: 'https://panel.example.com:2053',
    authType: 'token',
    apiToken: 'secret-token',
    region: '日本',
  });
  assert.equal(valid.name, '日本面板');
  assert.equal(valid.apiToken, 'secret-token');
  assert.equal(valid.enabled, true);

  assert.throws(
    () => validatePanelFields({ name: '', baseUrl: 'https://a.test', authType: 'token' }),
    (error) => error instanceof ApiError && error.code === 'validation_failed',
  );
  assert.throws(
    () => validatePanelFields({ name: 'a', baseUrl: 'https://a.test', authType: 'password', username: 'u' }),
    (error) => error.extra?.fieldErrors?.some((item) => item.field === 'password'),
  );
  assert.throws(() => validateEmail('..'), /客户端名称无效/);
  assert.equal(validateEmail('user@example.com'), 'user@example.com');
});

test('parseJsonField 与 normalizeInbound 兼容字符串与对象形式', () => {
  assert.deepEqual(parseJsonField('{"clients":[]}'), { clients: [] });
  assert.deepEqual(parseJsonField({ a: 1 }), { a: 1 });
  assert.deepEqual(parseJsonField('bad'), {});

  const legacy = normalizeInbound({
    id: 2,
    remark: 'vless',
    protocol: 'vless',
    port: 443,
    enable: true,
    settings: JSON.stringify({ clients: [{ email: 'a' }] }),
    streamSettings: JSON.stringify({ network: 'tcp', security: 'reality' }),
    sniffing: '{}',
    clientStats: [{ email: 'a', up: 10, down: 20, subId: 'sub123456', total: 100 }],
  });
  assert.equal(legacy.id, 2);
  assert.equal(legacy.settings.clients[0].email, 'a');
  assert.equal(legacy.streamSettings.security, 'reality');
  assert.equal(nodeTypeOf(legacy), 'vless-reality');
  assert.equal(legacy.clientStats[0].up, 10);

  const hysteria = normalizeInbound({
    id: 3,
    protocol: 'hysteria',
    port: 8443,
    settings: { version: 2, clients: [] },
    streamSettings: { network: 'hysteria', security: 'tls' },
  });
  assert.equal(nodeTypeOf(hysteria), 'hysteria2');
});

test('deriveSnapshot 按 email 合并多 inbound 流量并掩码 sub_id', () => {
  const nodeA = normalizeInbound({
    id: 1,
    remark: '日本 VLESS',
    protocol: 'vless',
    port: 443,
    enable: true,
    settings: {
      clients: [
        { email: 'alice@example.com', enable: true, totalGB: 1024 * 1024 * 1024 },
        { email: 'bob', enable: false },
      ],
    },
    streamSettings: { network: 'tcp', security: 'reality', realitySettings: { serverNames: ['x.test'] } },
    clientStats: [
      { email: 'alice@example.com', up: 100, down: 200, subId: 'abcdefgh1234', total: 1024 * 1024 * 1024 },
      { email: 'bob', up: 5, down: 6, subId: 'bobsub123456', enable: false },
    ],
  });
  const nodeB = normalizeInbound({
    id: 2,
    remark: '日本 HY2',
    protocol: 'hysteria',
    port: 8443,
    enable: true,
    settings: { version: 2, clients: [{ email: 'alice@example.com', enable: true }] },
    streamSettings: { network: 'hysteria', security: 'tls' },
    clientStats: [{ email: 'alice@example.com', up: 50, down: 70, subId: 'abcdefgh1234' }],
  });
  const snapshot = deriveSnapshot([nodeA, nodeB]);
  assert.equal(snapshot.nodes.length, 2);
  assert.equal(snapshot.stats.nodeCount, 2);
  assert.equal(snapshot.stats.vlessReality, 1);
  assert.equal(snapshot.stats.hysteria2, 1);
  assert.equal(snapshot.nodes[0].sni, 'x.test');
  assert.deepEqual(snapshot.nodes[0].boundClients, ['alice@example.com', 'bob']);

  const alice = snapshot.clients.find((client) => client.email === 'alice@example.com');
  assert.equal(alice.up, 150);
  assert.equal(alice.down, 270);
  assert.equal(alice.usedBytes, 420);
  assert.deepEqual(alice.inboundIds, [1, 2]);
  assert.equal(alice.subIdMasked, maskSecret('abcdefgh1234'));
  assert.equal(alice.subId, undefined);
  assert.equal(typeof alice.subIdHash, 'string');
  assert.equal(alice.subIdHash.length, 64);
  assert.equal(JSON.stringify(snapshot).includes('abcdefgh1234'), false);

  const bob = snapshot.clients.find((client) => client.email === 'bob');
  assert.equal(bob.enable, false);
});

test('Reality / Hysteria2 payload 构造与校验', () => {
  const vless = buildVlessRealityPayload({
    remark: 'VLESS-443',
    port: 443,
    sni: 'www.microsoft.com',
  });
  const stream = JSON.parse(vless.streamSettings);
  assert.equal(vless.protocol, 'vless');
  assert.equal(stream.realitySettings.serverNames[0], 'www.microsoft.com');
  assert.ok(stream.realitySettings.privateKey.length > 20);
  assert.ok(stream.realitySettings.settings.publicKey.length > 20);
  assert.match(stream.realitySettings.shortIds[0], /^[a-f0-9]{8}$/);
  assert.throws(
    () => buildVlessRealityPayload({ remark: '', port: 70000, sni: 'bad domain' }),
    (error) => error.code === 'validation_failed' && error.extra.fieldErrors.length >= 2,
  );

  const pair = generateRealityKeypair();
  assert.notEqual(pair.publicKey, pair.privateKey);
  const hy2 = buildHysteria2Payload({
    remark: 'HY2-8443',
    port: 8443,
    sni: 'hy.example.com',
    tlsCert: '/root/cert/fullchain.pem',
    tlsKey: '/root/cert/privkey.pem',
  });
  const hyStream = JSON.parse(hy2.streamSettings);
  assert.equal(hy2.protocol, 'hysteria');
  assert.equal(hyStream.network, 'hysteria');
  assert.equal(hyStream.tlsSettings.alpn[0], 'h3');
  assert.equal(hyStream.tlsSettings.certificates[0].certificateFile, '/root/cert/fullchain.pem');
  assert.equal(JSON.parse(hy2.settings).version, 2);
  assert.throws(
    () => buildHysteria2Payload({ remark: 'x', port: 1, sni: 'a.test', tlsCert: '/a' }),
    (error) => error.extra?.fieldErrors?.some((item) => item.field === 'tlsKey'),
  );
});

test('客户端构造与旧版 inbound 客户端增删改辅助', () => {
  const v3 = buildClientCreateBodyV3({
    email: 'carol',
    totalGb: 2,
    expiryTime: 123456,
    limitIp: 3,
    reset: 30,
    resetDay: 1,
  });
  assert.equal(v3.email, 'carol');
  assert.equal(v3.totalGB, 2 * 1024 * 1024 * 1024);
  assert.equal(v3.expiryTime, 123456);
  assert.equal(v3.limitIp, 3);

  const legacy = buildLegacyClientConfig('vless', { email: 'carol', totalGb: 1 });
  assert.ok(legacy.subId);
  assert.ok(legacy.id);
  assert.equal(legacy.totalGB, 1024 * 1024 * 1024);
  const shared = { id: legacy.id, subId: legacy.subId };
  const legacyHy = buildLegacyClientConfig('hysteria', { email: 'carol', totalGb: 1 }, shared);
  assert.equal(legacyHy.subId, legacy.subId);
  assert.ok(legacyHy.auth);
  assert.equal(legacyHy.id, undefined);

  const inbound = normalizeInbound({
    id: 5,
    remark: 'n',
    protocol: 'vless',
    port: 443,
    enable: true,
    settings: { clients: [], decryption: 'none' },
    streamSettings: { network: 'tcp', security: 'reality' },
    sniffing: {},
  });
  const addPayload = addLegacyClientToInbound(inbound, legacy);
  const addedSettings = JSON.parse(addPayload.settings);
  assert.equal(addedSettings.clients.length, 1);
  assert.equal(addedSettings.clients[0].email, 'carol');
  const updatedInbound = normalizeInbound({ ...inbound, settings: addedSettings });
  const updatePayload = updateLegacyClientInInbound(updatedInbound, 'carol', { enable: false });
  assert.equal(JSON.parse(updatePayload.settings).clients[0].enable, false);
  const removePayload = updateLegacyClientInInbound(updatedInbound, 'carol', {}, { remove: true });
  assert.equal(JSON.parse(removePayload.settings).clients.length, 0);

  const editPayload = updateNodePayloadFromInput(updatedInbound, {
    remark: 'renamed',
    port: 444,
    sni: 'new.example.com',
  });
  const editStream = JSON.parse(editPayload.streamSettings);
  assert.equal(editPayload.remark, 'renamed');
  assert.equal(editPayload.port, 444);
  assert.equal(editStream.realitySettings.serverNames[0], 'new.example.com');
});

test('createXuiClient：token 认证探测 3.x、调用端点并缓存 flavor', async () => {
  const backend = createXuiBackend({ flavor: 'v3', apiToken: 'tok-xyz' });
  backend.addTestInbound({ remark: 'vless', port: 443, clients: [{ email: 'a' }] });
  const client = createXuiClient({
    baseUrl: 'https://panel.test:2053',
    credentials: { authType: 'token', apiToken: 'tok-xyz' },
    timeoutMs: 2000,
    httpRequest: backend.httpRequest,
  });
  const result = await client.testConnection();
  assert.equal(result.ok, true);
  assert.equal(result.flavor, 'v3');
  assert.equal(result.version, '2.6.0');
  assert.equal(result.nodeCount, 1);
  assert.equal(result.clientCount, 1);
  const req = backend.calls.find((call) => call.url.endsWith('/panel/api/inbounds/list'));
  assert.equal(req.headers.authorization, 'Bearer tok-xyz');
  const inbounds = await client.listInbounds();
  assert.equal(inbounds.length, 1);
  assert.equal(inbounds[0].remark, 'vless');
  const added = await client.addInbound(
    buildVlessRealityPayload({ remark: 'n2', port: 444, sni: 'a.test' }),
  );
  assert.ok(added);
  assert.equal((await client.listInbounds()).length, 2);
  await client.deleteInbound(2);
  assert.equal((await client.listInbounds()).length, 1);
});

test('createXuiClient：密码登录 + CSRF + 401 重新登录；认证失败映射 auth_failed', async () => {
  const backend = createXuiBackend({ flavor: 'v3', username: 'admin', password: 'pass-123' });
  backend.addTestInbound({ remark: 'vless', port: 443, clients: [] });
  const client = createXuiClient({
    baseUrl: 'https://panel.test:2053',
    credentials: { authType: 'password', username: 'admin', password: 'pass-123' },
    timeoutMs: 2000,
    httpRequest: backend.httpRequest,
  });
  const result = await client.testConnection();
  assert.equal(result.flavor, 'v3');
  const loginCall = backend.calls.find((call) => call.url.endsWith('/login'));
  assert.ok(loginCall);
  assert.equal(JSON.parse(loginCall.body).username, 'admin');
  // 写操作带 Cookie 与 CSRF 头
  const before = backend.calls.length;
  await client.addInbound(buildVlessRealityPayload({ remark: 'n2', port: 444, sni: 'a.test' }));
  const writeCall = backend.calls.slice(before).find((call) => call.url.includes('/inbounds/add'));
  assert.match(writeCall.headers.cookie, /3x-ui=session-abc/);
  assert.equal(writeCall.headers['x-csrf-token'], 'csrf-xyz');

  const badClient = createXuiClient({
    baseUrl: 'https://panel.test:2053',
    credentials: { authType: 'password', username: 'admin', password: 'wrong' },
    timeoutMs: 2000,
    httpRequest: backend.httpRequest,
  });
  await assert.rejects(
    () => badClient.testConnection(),
    (error) => error instanceof ApiError && error.code === 'auth_failed' && error.status === 401,
  );
});

test('createXuiClient：旧版 flavor 探测与错误分类/脱敏', async () => {
  const legacy = createXuiBackend({ flavor: 'legacy', apiToken: 'tok-legacy' });
  legacy.addTestInbound({ remark: 'vless', port: 443, clients: [] });
  const client = createXuiClient({
    baseUrl: 'https://panel.test:2053',
    credentials: { authType: 'token', apiToken: 'tok-legacy' },
    timeoutMs: 2000,
    httpRequest: legacy.httpRequest,
  });
  const result = await client.testConnection();
  assert.equal(result.flavor, 'legacy');

  const badToken = createXuiClient({
    baseUrl: 'https://panel.test:2053',
    credentials: { authType: 'token', apiToken: 'wrong' },
    timeoutMs: 2000,
    httpRequest: legacy.httpRequest,
  });
  await assert.rejects(
    () => badToken.listInbounds(),
    (error) => error.code === 'auth_failed',
  );

  const networkFail = createXuiClient({
    baseUrl: 'https://panel.test:2053',
    credentials: { authType: 'token', apiToken: 'tok-legacy' },
    timeoutMs: 2000,
    httpRequest: async () => {
      throw hostError('network_denied', '目标地址指向内网或回环，已阻止');
    },
  });
  await assert.rejects(
    () => networkFail.listInbounds(),
    (error) => error.code === 'network_denied' && error.status === 403,
  );

  const timeoutFail = createXuiClient({
    baseUrl: 'https://panel.test:2053',
    credentials: { authType: 'token', apiToken: 'tok-legacy' },
    timeoutMs: 2000,
    httpRequest: async () => {
      throw hostError('network_denied', '出站请求超时');
    },
  });
  await assert.rejects(
    () => timeoutFail.listInbounds(),
    (error) => error.code === 'timeout' && error.status === 504,
  );

  assert.equal(sanitizeText('Bearer abcdef1234567890 password=secret'), 'Bearer *** password=secret');
});

test('R-01 buildSubscriptionUrl：sub_id 白名单、常量路径与 origin 断言', () => {
  assert.equal(
    buildSubscriptionUrl('https://panel.test:2053', 'abcDEF123-_'),
    'https://panel.test:2053/sub/abcDEF123-_',
  );
  assert.equal(
    buildSubscriptionUrl('https://panel.test:2053/base/', 'sub123'),
    'https://panel.test:2053/base/sub/sub123',
  );
  // 非法 sub_id：路径漂移、编码、超长、空值一律拒绝
  for (const bad of ['../panel/api/inbounds/list', 'a/b', 'a?x=1', 'a#f', 'a%2fb', 'a b', 'a\\b', '.', '..', 'x'.repeat(65), '']) {
    assert.throws(() => buildSubscriptionUrl('https://panel.test:2053', bad), /sub_id 无效/, bad);
  }
  assert.throws(() => buildSubscriptionUrl('https://panel.test:2053', undefined), /sub_id 无效/);
  // 面板 base 自身非法 → 固定文案，不回显 URL
  assert.throws(
    () => buildSubscriptionUrl('not-a-url', 'abc123'),
    (error) => error.code === 'fetch_failed',
  );
});

test('R-04 isPlausibleSubscriptionContent：拒绝 HTML/JSON/空白/控制字符，接受链接列表与 base64', () => {
  assert.equal(isPlausibleSubscriptionContent('vless://uuid@www.example.com:443?x#n1\ntrojan://pw@www.example.com:443#n2'), true);
  assert.equal(isPlausibleSubscriptionContent('dmxlc3M6Ly91dWlkQHd3dy5leGFtcGxlLmNvbTo0NDMjbg=='), true);
  assert.equal(isPlausibleSubscriptionContent('  \n'), false);
  assert.equal(isPlausibleSubscriptionContent(''), false);
  assert.equal(isPlausibleSubscriptionContent('<!DOCTYPE html><html><body>x</body></html>'), false);
  assert.equal(isPlausibleSubscriptionContent('{"success":false,"msg":"panel api error"}'), false);
  assert.equal(isPlausibleSubscriptionContent('[{"a":1}]'), false);
  assert.equal(isPlausibleSubscriptionContent('vless://a@h:1#x\n\b'), false);
  assert.equal(isPlausibleSubscriptionContent('ok\u007f'), false);
  // CRLF 与制表符允许（订阅内容常规换行形态）
  assert.equal(isPlausibleSubscriptionContent('vless://a@h:1#x\r\nvless://b@h:2#y\t'), true);
  assert.equal(isPlausibleSubscriptionContent(123), false);
});

test('R-04 形态校验有界：5 MiB 病态输入线性完成且无异常', () => {
  const samples = ['<'.repeat(5 * 1024 * 1024), ' '.repeat(5 * 1024 * 1024), 'a'.repeat(5 * 1024 * 1024)];
  const started = Date.now();
  for (const sample of samples) {
    assert.equal(typeof isPlausibleSubscriptionContent(sample), 'boolean');
  }
  assert.ok(Date.now() - started < 200, `形态校验耗时过长：${Date.now() - started}ms`);
});

test('R-06 subIdIndexFromInbounds：emailKey → 完整 sub_id 仅内存索引', () => {
  const inbounds = [
    {
      id: 1,
      settings: { clients: [{ email: 'alice@example.com', subId: 'alice-sub' }, { email: 'no-sub', subId: '' }] },
      clientStats: [{ email: 'alice@example.com', subId: 'from-stat' }],
    },
    {
      id: 2,
      settings: JSON.stringify({ clients: [{ email: 'bob', subId: 'bob-sub' }] }),
      clientStats: [],
    },
  ];
  const index = subIdIndexFromInbounds(inbounds.map((inbound) => normalizeInbound(inbound)).filter(Boolean));
  assert.equal(index.size, 2);
  assert.equal(index.get(sha256Hex('alice@example.com')), 'alice-sub');
  assert.equal(index.get(sha256Hex('bob')), 'bob-sub');
  // 快照派生不含完整 sub_id（缓存只存哈希与掩码）
  const snapshot = deriveSnapshot(inbounds.map((inbound) => normalizeInbound(inbound)).filter(Boolean));
  assert.equal(snapshot.clients[0].subId, undefined);
  assert.equal(snapshot.clients[0].subIdHash.length, 64);
  assert.ok(snapshot.clients[0].subIdMasked.includes('*'));
});

/* ---------- v0.3.0：每面板可选订阅内容拉取地址 ---------- */

test('v0.3.0 validatePanelFields：subscriptionBaseUrl 与 baseUrl 同规格校验，空值等同未设置', () => {
  const base = { name: 'p', baseUrl: 'https://panel.example.com:51022/web', authType: 'token', apiToken: 't' };
  // 合法：归一化（去尾斜杠、保留路径）
  assert.equal(
    validatePanelFields({ ...base, subscriptionBaseUrl: ' https://sub.example.com:2096/sub-root/ ' }).subscriptionBaseUrl,
    'https://sub.example.com:2096/sub-root',
  );
  // 未提供：不输出该字段
  assert.equal(Object.hasOwn(validatePanelFields(base), 'subscriptionBaseUrl'), false);
  // 空串 / 空白 / null → ''
  for (const empty of ['', '  ', null]) {
    assert.equal(validatePanelFields({ ...base, subscriptionBaseUrl: empty }).subscriptionBaseUrl, '');
  }
  // 非法：定位到 subscriptionBaseUrl 字段，文案不回显输入
  for (const bad of [
    'https://u:p@sub.example.com:2096',
    'https://sub.example.com:2096/?a=1',
    'https://sub.example.com:2096/#x',
    'ftp://sub.example.com:2096',
    'https://sub.example.com:2096/a..b',
  ]) {
    assert.throws(
      () => validatePanelFields({ ...base, subscriptionBaseUrl: bad }),
      (error) =>
        error.code === 'validation_failed'
        && error.extra.fieldErrors.some((item) => item.field === 'subscriptionBaseUrl' && item.message.startsWith('订阅内容地址'))
        && !JSON.stringify(error.extra).includes('u:p'),
    );
  }
  // 非字符串（数字/对象）→ 拒绝
  assert.throws(
    () => validatePanelFields({ ...base, subscriptionBaseUrl: 123 }),
    (error) => error.extra.fieldErrors.some((item) => item.field === 'subscriptionBaseUrl'),
  );
});

test('v0.3.0 buildSubscriptionUrl：以传入的拉取 base 构造并做 origin 断言（订阅端口分离）', () => {
  assert.equal(
    buildSubscriptionUrl('https://sub.example.com:2096', 'abc123'),
    'https://sub.example.com:2096/sub/abc123',
  );
  assert.equal(
    buildSubscriptionUrl('https://sub.example.com:2096/root/', 'abc123'),
    'https://sub.example.com:2096/root/sub/abc123',
  );
  // 非法 sub_id 在任意 base 下都拒绝
  assert.throws(() => buildSubscriptionUrl('https://sub.example.com:2096', '../x'), /sub_id 无效/);
  assert.throws(() => buildSubscriptionUrl('https://sub.example.com:2096', 'a'.repeat(65)), /sub_id 无效/);
});

test('v0.3.0 createXuiClient：subscriptionBaseUrl 只影响订阅内容拉取；面板 API/登录仍走面板 base；非法存量值回退', async () => {
  const calls = [];
  const httpRequest = async (req) => {
    calls.push(req);
    if (new URL(req.url).pathname.startsWith('/sub/')) {
      return { status: 200, headers: { 'content-type': 'text/plain' }, body: 'vless://a@www.example.com:443#n' };
    }
    return { status: 200, headers: {}, body: JSON.stringify({ success: true, msg: '', obj: [] }) };
  };
  const creds = { authType: 'token', apiToken: 'tok-unit' };
  const client = createXuiClient({
    baseUrl: 'https://panel.example.com:51022/web',
    subscriptionBaseUrl: 'https://sub.example.com:2096',
    credentials: creds,
    httpRequest,
  });
  const content = await client.fetchSubscriptionContent('abc123');
  assert.equal(content.status, 200);
  assert.equal(calls.at(-1).url, 'https://sub.example.com:2096/sub/abc123');
  assert.equal(calls.at(-1).method, 'GET');
  assert.deepEqual(Object.keys(calls.at(-1).headers).sort(), ['accept', 'user-agent']);
  await client.listInbounds();
  assert.equal(calls.at(-1).url, 'https://panel.example.com:51022/web/panel/api/inbounds/list');
  assert.equal(calls.at(-1).headers.authorization, 'Bearer tok-unit');

  // 非法存量值 / 空值：回退面板 base（不向未校验 origin 发请求）
  for (const value of ['ftp://sub.example.com:2096', 'https://u:p@sub.example.com:2096', '', '   ', undefined, 123]) {
    const fallback = createXuiClient({
      baseUrl: 'https://panel.example.com:51022/web',
      subscriptionBaseUrl: value,
      credentials: creds,
      httpRequest,
    });
    await fallback.fetchSubscriptionContent('abc123');
    assert.equal(calls.at(-1).url, 'https://panel.example.com:51022/web/sub/abc123', `回退失败：${String(value)}`);
  }
});

/* ---------- v0.3.1（R-7）：3.x updateclient 完整请求体 ---------- */

test('R-7 buildV3UpdateBody：面板现值透传 + patch 覆盖 + email 必带；不携带凭据/subId；enable 缺省显式 true', () => {
  const raw = {
    id: 'uuid-keep',
    password: 'pw-keep',
    subId: 'sub-keep',
    email: 'alice@example.com',
    enable: false,
    totalGB: 2 * 1024 ** 3,
    expiryTime: 1900000000000,
    limitIp: 3,
    reset: 30,
    resetDay: 5,
    resetMax: 4,
    resetWeekday: 2,
    flow: 'xtls-rprx-vision',
    comment: 'vip',
    tgId: 123,
    group: 'team',
    created_at: 1,
    updated_at: 2,
  };
  const body = buildV3UpdateBody('alice@example.com', { raw, patch: { limitIp: 0 } });
  assert.equal(body.email, 'alice@example.com');
  assert.equal(body.limitIp, 0, 'patch 覆盖');
  assert.equal(body.enable, false, '面板现值透传（即使为 false）');
  assert.equal(body.totalGB, 2 * 1024 ** 3);
  assert.equal(body.expiryTime, 1900000000000);
  assert.equal(body.resetMax, 4);
  assert.equal(body.flow, 'xtls-rprx-vision');
  assert.equal(body.comment, 'vip');
  assert.equal(body.tgId, 123);
  assert.equal(body.group, 'team');
  for (const key of ['id', 'password', 'subId', 'created_at', 'updated_at', 'inboundIds']) {
    assert.equal(Object.hasOwn(body, key), false, `不应携带 ${key}`);
  }
  // patch 的 enable 覆盖现值
  assert.equal(buildV3UpdateBody('a@x', { raw, patch: { enable: true } }).enable, true);
  // 无 raw：以快照 current 兜底；enable 缺省 true；数值缺省 0
  const fallback = buildV3UpdateBody('a@x', {
    current: { enable: undefined, totalGB: 5, expiryTime: 9, limitIp: 1 },
    patch: {},
  });
  assert.equal(fallback.enable, true);
  assert.equal(fallback.totalGB, 5);
  assert.equal(fallback.expiryTime, 9);
  assert.equal(fallback.limitIp, 1);
  assert.equal(fallback.reset, undefined);
  // 非原始值（对象/数组/NaN）被过滤；patch 中 email 被忽略（以入参为准）
  const dirty = buildV3UpdateBody('a@x', {
    raw: { ...raw, comment: { x: 1 }, tgId: NaN },
    patch: { email: 'evil@x', flow: ['a'], totalGB: Number.NaN, limitIp: 2 },
  });
  assert.equal(dirty.email, 'a@x');
  assert.equal(Object.hasOwn(dirty, 'comment'), false);
  assert.equal(Object.hasOwn(dirty, 'tgId'), false);
  assert.equal(dirty.flow, 'xtls-rprx-vision', '非法 patch 值不覆盖现值');
  assert.equal(dirty.limitIp, 2);
  // 空 email 拒绝
  assert.throws(() => buildV3UpdateBody('', { raw }), /客户端名称无效/);
  // 字段清单与面板 model.Client 的可编辑标量字段一致（不含凭据/subId）
  assert.deepEqual([...V3_UPDATE_FIELDS], [
    'totalGB', 'expiryTime', 'limitIp', 'reset', 'resetDay', 'resetWeekday', 'resetMax',
    'flow', 'comment', 'tgId', 'group',
  ]);
});

test('R-7 findRawClientConfig：按给定 inbound 顺序定位原始配置；找不到返回 null', () => {
  const inbounds = [
    { id: 1, settings: { clients: [{ email: 'bob', flow: '' }] } },
    { id: 2, settings: { clients: [{ email: 'alice', flow: 'f2' }] } },
    { id: 3, settings: { clients: [{ email: 'alice', flow: 'f3' }] } },
    { id: 4, settings: JSON.stringify({ clients: [{ email: 'carol' }] }) },
  ];
  assert.equal(findRawClientConfig(inbounds, 'alice', [3, 2]).flow, 'f3', '按 inboundIds 顺序优先');
  assert.equal(findRawClientConfig(inbounds, 'alice', [2, 3]).flow, 'f2');
  assert.equal(findRawClientConfig(inbounds, 'alice').flow, 'f2', '未指定顺序取第一个包含者');
  assert.equal(findRawClientConfig(inbounds, '  alice  ').flow, 'f2', '两端空白容忍');
  assert.equal(findRawClientConfig(inbounds, 'nobody'), null);
  assert.equal(findRawClientConfig(inbounds, ''), null);
});

test('R-7 updateClientV3：请求体始终并入路径 email（调用方漏传或传入不同 email 都不触发改名）', async () => {
  const calls = [];
  const httpRequest = async (req) => {
    calls.push(req);
    return { status: 200, headers: {}, body: JSON.stringify({ success: true, msg: '', obj: null }) };
  };
  const client = createXuiClient({
    baseUrl: 'https://panel.example.com:2053',
    credentials: { authType: 'token', apiToken: 'tok' },
    httpRequest,
  });
  await client.updateClientV3('alice@example.com', { limitIp: 0 });
  assert.ok(calls.at(-1).url.endsWith('/panel/api/clients/update/alice%40example.com'));
  assert.equal(JSON.parse(calls.at(-1).body).email, 'alice@example.com');
  await client.updateClientV3('alice@example.com', { email: 'other@example.com', totalGB: 1 });
  assert.equal(JSON.parse(calls.at(-1).body).email, 'alice@example.com', '路径 email 为准');
  await client.updateClientV3('alice@example.com', undefined);
  assert.deepEqual(JSON.parse(calls.at(-1).body), { email: 'alice@example.com' });
});

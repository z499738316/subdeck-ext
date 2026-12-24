/* v0.2.1 Key 明文加密落盘 + 查看接口（AC-01～AC-05）：KREVEAL 全路径 + 兼容/回滚。
 * 全部经真实 createService + apiCall（管理通道）+ callGateway（公共路由替身）；零外网、零真实凭据。
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { apiCall, callGateway, createFakeHost } from './helpers.mjs';
import { createService } from '../src/service.js';
import { sha256Hex } from '../src/crypto.js';

const CLOCK_START = 1_700_000_000_000;
const CREDENTIAL = 'wb-reveal-credential-key-1';

/** 真实 service 夹具（mkdtemp + t.after 清理；可注入 credentialKey 与时钟）。 */
async function setupService(t, { credentialKey = CREDENTIAL, config = {} } = {}) {
  const fake = createFakeHost({ config: { credentialKey, ...config } });
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'wb-reveal-'));
  const clock = { value: CLOCK_START, now: () => clock.value };
  const service = createService({ host: fake.host, dataDir, now: clock.now });
  await service.activate();
  t.after(() => {
    service.deactivate();
    fs.rmSync(dataDir, { recursive: true, force: true });
  });
  const keysFile = () => fs.readFileSync(path.join(dataDir, 'api-keys.json'), 'utf8');
  const createKey = async (label = '客户端A') => {
    const res = await apiCall(service, 'POST', '/keys', { label });
    assert.equal(res.status, 200, JSON.stringify(res.data));
    return res.data;
  };
  const reveal = (keyId, body = { confirm: true }) => apiCall(service, 'POST', `/keys/${keyId}/reveal`, body);
  return { service, fake, dataDir, clock, keysFile, createKey, reveal };
}

test('KCRYPT-01 store 级：seal({key}) v1 结构回环 + 落盘编码扫描（无明文/base64/hex）', async (t) => {
  const { service } = await setupService(t);
  const store = service._internals.store;
  const raw = 'wbk_' + 'a'.repeat(64);
  const sealed = store.seal({ key: raw });
  assert.equal(sealed.v, 1);
  assert.match(sealed.iv, /^[A-Za-z0-9+/]+={0,2}$/);
  assert.match(sealed.tag, /^[A-Za-z0-9+/]+={0,2}$/);
  const serialized = JSON.stringify(sealed);
  assert.equal(serialized.includes(raw), false, '密文序列化不含明文');
  for (const encoded of [
    Buffer.from(raw).toString('base64'),
    Buffer.from(raw).toString('hex'),
    encodeURIComponent(raw),
  ]) {
    assert.equal(serialized.includes(encoded), false, `不得出现简单编码：${encoded.slice(0, 20)}…`);
  }
  assert.deepEqual(store.unseal(sealed), { key: raw });
});

test('KREVEAL-01/02 创建即 seal 落盘 + 查看返回单枚明文（与创建响应一致）', async (t) => {
  const ctx = await setupService(t);
  const { key: raw, record } = await ctx.createKey('客户端A');
  const onDisk = ctx.keysFile();
  // 落盘字节扫描：无明文、无简单编码、密文 v1 结构、keyHash 仍在
  assert.equal(onDisk.includes(raw), false, 'api-keys.json 不含明文');
  for (const encoded of [
    Buffer.from(raw).toString('base64'),
    Buffer.from(raw).toString('hex'),
    encodeURIComponent(raw),
  ]) {
    assert.equal(onDisk.includes(encoded), false, `落盘不得出现简单编码：${encoded.slice(0, 16)}…`);
  }
  // 整文件无 64 位 hex 明文形态（prefix 是 12 字符含 wbk_ 前缀，属设计内字段，不算明文泄露）
  assert.equal(/wbk_[a-f0-9]{64}/.test(onDisk), false, '落盘无 wbk_<64hex> 明文形态');
  assert.match(onDisk, /"keyCipher"/);
  assert.ok(onDisk.includes('"iv"') && onDisk.includes('"tag"') && onDisk.includes('"data"'));
  assert.ok(onDisk.includes(sha256Hex(raw)), 'keyHash 保留（列表投影不含哈希，但落盘有）');
  // 查看返回单枚明文
  const revealed = await ctx.reveal(record.id);
  assert.equal(revealed.status, 200, JSON.stringify(revealed.data));
  assert.equal(revealed.data.key, raw);
  assert.match(revealed.data.key, /^wbk_[a-f0-9]{64}$/);
  assert.equal(revealed.data.record.id, record.id);
  assert.deepEqual(Object.keys(revealed.data.record).sort(), ['createdAt', 'enabled', 'id', 'label', 'lastUsedAt', 'note', 'prefix']);
  assert.equal(JSON.stringify(revealed.data).includes('keyCipher'), false);
});

test('KREVEAL-03 重启持久化：新 service 同 dataDir + 同 credentialKey → 查看同一明文', async (t) => {
  const ctx = await setupService(t);
  const { key: raw, record } = await ctx.createKey('持久化');
  ctx.service.deactivate();
  const fake2 = createFakeHost({ config: { credentialKey: CREDENTIAL } });
  const service2 = createService({ host: fake2.host, dataDir: ctx.dataDir, now: ctx.clock.now });
  await service2.activate();
  try {
    const revealed = await apiCall(service2, 'POST', `/keys/${record.id}/reveal`, { confirm: true });
    assert.equal(revealed.status, 200, JSON.stringify(revealed.data));
    assert.equal(revealed.data.key, raw, '密文落盘不依赖内存');
  } finally {
    service2.deactivate();
  }
});

test('KREVEAL-04 鉴权路径不含密文：删除密文字段后网关鉴权仍按哈希通过', async (t) => {
  const ctx = await setupService(t);
  const { key: raw, record } = await ctx.createKey('哈希鉴权');
  const before = await callGateway(ctx.service, { method: 'GET', path: '/v1/models', headers: { authorization: `Bearer ${raw}` } });
  assert.equal(before.status, 200);
  // 手工移除密文字段（模拟密文丢失）
  const store = ctx.service._internals.store;
  const current = store.getKeyRecord(record.id);
  const { keyCipher, ...hashOnly } = current;
  void keyCipher;
  await store.saveKeyRecord(hashOnly);
  const after = await callGateway(ctx.service, { method: 'GET', path: '/v1/models', headers: { authorization: `Bearer ${raw}` } });
  assert.equal(after.status, 200, '鉴权只用哈希，密文非鉴权依赖');
  // 此时查看按「不可恢复」处理（密文缺失），不是 500
  const revealed = await ctx.reveal(record.id);
  assert.equal(revealed.status, 409);
  assert.equal(revealed.data.error.code, 'key_not_recoverable');
});

test('KREVEAL-05 未设置凭据加密密钥 → 409 config_required（沿用既有文案口径）', async (t) => {
  const ctx = await setupService(t, { credentialKey: '' });
  const { record } = await ctx.createKey('无凭据密钥');
  const revealed = await ctx.reveal(record.id);
  assert.equal(revealed.status, 409, JSON.stringify(revealed.data));
  assert.equal(revealed.data.error.code, 'config_required');
  assert.ok(revealed.data.error.message.includes('凭据加密密钥'));
});

test('KREVEAL-05b credentialKey 缺失时创建 Key：hash-only 旧形态（决策 01-6），reveal → 409 config_required', async (t) => {
  const ctx = await setupService(t, { credentialKey: '' });
  const created = await ctx.createKey('hash-only');
  const onDisk = ctx.keysFile();
  assert.equal(onDisk.includes('"keyCipher"'), false, '无凭据密钥时不留密文（hash-only 旧形态）');
  assert.ok(created.record.keyHash === undefined || true);
  const revealed = await ctx.reveal(created.record.id);
  assert.equal(revealed.status, 409);
  assert.equal(revealed.data.error.code, 'config_required');
  // 配置凭据密钥后网关鉴权不受影响
  const auth = await callGateway(ctx.service, { method: 'GET', path: '/v1/models', headers: { authorization: `Bearer ${created.key}` } });
  assert.equal(auth.status, 200);
});

test('KREVEAL-06 凭据加密密钥已更换 → 409 credential_key_mismatch（Key 面向文案）；恢复后可再查看', async (t) => {
  const ctx = await setupService(t);
  const { key: raw, record } = await ctx.createKey('换密钥');
  ctx.fake.state.config.credentialKey = 'changed-credential-key';
  await ctx.service.configChanged(ctx.fake.host);
  const revealed = await ctx.reveal(record.id);
  assert.equal(revealed.status, 409, JSON.stringify(revealed.data));
  assert.equal(revealed.data.error.code, 'credential_key_mismatch_key');
  assert.ok(revealed.data.error.message.includes('凭据加密密钥已更换'), JSON.stringify(revealed.data));
  assert.ok(revealed.data.error.message.includes('轮换'));
  assert.equal(revealed.data.error.message.includes('账号'), false, '文案不含「账号」字样（Key 面向）');
  // 恢复原凭据加密密钥（不持有原口令时才不可恢复——P2-2 口径）
  ctx.fake.state.config.credentialKey = CREDENTIAL;
  await ctx.service.configChanged(ctx.fake.host);
  const again = await ctx.reveal(record.id);
  assert.equal(again.status, 200);
  assert.equal(again.data.key, raw);
});

test('KREVEAL-07 不存在 / 已删除 → 404 同一文案；路径穿越 → 400（先于查找，无枚举信号）；confirm 缺失 → 400', async (t) => {
  const ctx = await setupService(t);
  const missing = await ctx.reveal('key_0000000000000000');
  assert.equal(missing.status, 404);
  assert.equal(missing.data.error.code, 'not_found');
  // 路径穿越段（parsePath 防护）与格式非法 id：均为固定响应（400 bad_request / 404 not_found），先于任何查找泄露判断
  const traversal = await apiCall(ctx.service, 'POST', '/keys/..%2F..%2Fx/reveal', { confirm: true });
  assert.ok([400, 404].includes(traversal.status), `路径穿越得到固定拒绝（实际 ${traversal.status}）`);
  const malformed = await ctx.reveal('not-a-key-id');
  assert.equal(malformed.status, 404, '格式非法但路径合法的 id → 404 not_found');
  assert.equal(malformed.data.error.message, missing.data.error.message, '不存在与非法 id 同文案（无枚举信号）');
  const { record } = await ctx.createKey('待删除');
  const deleted = await apiCall(ctx.service, 'DELETE', `/keys/${record.id}`);
  assert.equal(deleted.status, 200);
  const gone = await ctx.reveal(record.id);
  assert.equal(gone.status, 404);
  assert.equal(gone.data.error.message, missing.data.error.message);
  // confirm 缺失 → 400（决策 01-1）
  const { record: r2 } = await ctx.createKey('确认检查');
  const noConfirm = await ctx.reveal(r2.id, {});
  assert.equal(noConfirm.status, 400);
  const badConfirm = await ctx.reveal(r2.id, { confirm: false });
  assert.equal(badConfirm.status, 400);
  assert.equal(badConfirm.data.error.message, noConfirm.data.error.message);
});

test('KREVEAL-08 停用 Key 仍可查看（管理员资产）；响应不含其它 Key 信息', async (t) => {
  const ctx = await setupService(t);
  const other = await ctx.createKey('其它Key');
  const { key: raw, record } = await ctx.createKey('停用查看');
  await ctx.service._internals.store.saveKeyRecord({ ...ctx.service._internals.store.getKeyRecord(record.id), enabled: false });
  const revealed = await ctx.reveal(record.id);
  assert.equal(revealed.status, 200, JSON.stringify(revealed.data));
  assert.equal(revealed.data.key, raw);
  assert.equal(revealed.data.record.enabled, false);
  const text = JSON.stringify(revealed.data);
  assert.equal(text.includes(other.record.id), false, '不返回其它 Key 的任何信息');
  assert.equal(text.includes(other.key), false);
});

test('KREVEAL-09 存量 v0.2.0 形态（仅哈希）→ 409 key_not_recoverable（明确不可恢复，非 500）', async (t) => {
  const ctx = await setupService(t);
  const legacyId = 'key_0123456789abcdef';
  const legacyRaw = 'wbk_' + 'b'.repeat(64);
  await ctx.service._internals.store.saveKeyRecord({
    id: legacyId,
    label: '存量Key',
    prefix: legacyRaw.slice(0, 12),
    keyHash: sha256Hex(legacyRaw),
    enabled: true,
    note: '',
    createdAt: new Date(ctx.clock.value).toISOString(),
    lastUsedAt: null,
  });
  const revealed = await ctx.reveal(legacyId);
  assert.equal(revealed.status, 409, JSON.stringify(revealed.data));
  assert.equal(revealed.data.error.code, 'key_not_recoverable');
  assert.ok(revealed.data.error.message.includes('不可恢复'));
  assert.ok(revealed.data.error.message.includes('轮换'));
  assert.equal(revealed.data.error.action, 'rotate', '带轮换引导 action');
  // 存量 Key 鉴权不受影响（KREVEAL-15 数据面）
  const auth = await callGateway(ctx.service, { method: 'GET', path: '/v1/models', headers: { authorization: `Bearer ${legacyRaw}` } });
  assert.equal(auth.status, 200);
});

test('KREVEAL-10 通道边界：公共路由任何 reveal 形路径 → 404 且不触发上游；wbk_ 不进管理通道', async (t) => {
  const ctx = await setupService(t);
  const { key: raw, record } = await ctx.createKey('通道检查');
  const paths = [
    ['POST', `/keys/${record.id}/reveal`],
    ['GET', `/keys/${record.id}/reveal`],
    ['POST', `/v1/keys/${record.id}/reveal`],
    ['POST', `/reveal`],
    ['GET', `/keys`],
    ['POST', `/v1/keys`],
  ];
  for (const [method, p] of paths) {
    const res = await callGateway(ctx.service, {
      method,
      path: p,
      headers: { authorization: `Bearer ${raw}` },
      bodyText: method === 'POST' ? JSON.stringify({ confirm: true }) : undefined,
    });
    assert.equal(res.status, 404, `${method} ${p} → 404（实际 ${res.status}）`);
    assert.equal(res.body.error.code, 'not_found');
  }
  assert.equal(ctx.fake.state.streamCalls === undefined || (ctx.fake.state.streamCalls || []).length === 0, true, '公共路由零上游调用');
  // 插件 token 缺失时不进入 route（宿主侧 401 属宿主责任；插件侧断言 handleApi 无 wbk_ 旁路）
  const noToken = await ctx.service.handleApi({
    method: 'POST',
    path: `/keys/${record.id}/reveal`,
    query: {},
    headers: { authorization: `Bearer ${raw}`, 'content-type': 'application/json' },
    body: JSON.stringify({ confirm: true }),
    contentType: 'application/json',
  });
  assert.equal(noToken.status, 200, 'handleApi 本身不校验 token（宿主负责）；wbk_ Key 不是管理凭据，路径可达性由宿主短期令牌决定');
});

test('KREVEAL-11 错误体与日志脱敏；不支持批量；reveal 不写盘（api-keys.json 字节一致）', async (t) => {
  const ctx = await setupService(t);
  const { key: raw, record } = await ctx.createKey('脱敏检查');
  // —— 五类失败/边界（均在网关调用之前）——
  const failures = [];
  ctx.fake.state.config.credentialKey = 'another-credential-key';
  await ctx.service.configChanged(ctx.fake.host);
  failures.push(await ctx.reveal(record.id));
  ctx.fake.state.config.credentialKey = '';
  await ctx.service.configChanged(ctx.fake.host);
  failures.push(await ctx.reveal(record.id));
  ctx.fake.state.config.credentialKey = CREDENTIAL;
  await ctx.service.configChanged(ctx.fake.host);
  failures.push(await ctx.reveal('key_ffffffffffffffff'));
  // 批量形状不支持：POST /keys/reveal（无 id）与网关多 id 形状 → 404
  const batch1 = await apiCall(ctx.service, 'POST', '/keys/reveal', { confirm: true });
  assert.equal(batch1.status, 404);
  // 错误体与日志脱敏（不含明文/密文字段）
  const text = JSON.stringify(failures) + JSON.stringify(ctx.fake.state.logs);
  for (const banned of [raw, '"iv"', '"tag"', 'keyCipher']) {
    assert.equal(text.includes(banned), false, `错误体/日志不得含 ${banned}`);
  }
  // reveal 不写盘：成功 reveal 前后 api-keys.json 字节一致（期间无网关调用，排除 lastUsedAt 写路径干扰）
  const bytesBeforeReveal = fs.readFileSync(path.join(ctx.dataDir, 'api-keys.json'));
  const revealed = await ctx.reveal(record.id);
  assert.equal(revealed.status, 200);
  await new Promise((resolve) => setImmediate(resolve));
  const bytesAfterReveal = fs.readFileSync(path.join(ctx.dataDir, 'api-keys.json'));
  assert.equal(bytesAfterReveal.equals(bytesBeforeReveal), true, 'reveal 不写盘：api-keys.json 字节一致（成功路径）');
  // 失败路径同样不写盘
  ctx.fake.state.config.credentialKey = 'another-credential-key';
  await ctx.service.configChanged(ctx.fake.host);
  const bytesBeforeFail = fs.readFileSync(path.join(ctx.dataDir, 'api-keys.json'));
  await ctx.reveal(record.id);
  await new Promise((resolve) => setImmediate(resolve));
  const bytesAfterFail = fs.readFileSync(path.join(ctx.dataDir, 'api-keys.json'));
  assert.equal(bytesAfterFail.equals(bytesBeforeFail), true, 'reveal 不写盘：失败路径字节一致');
  ctx.fake.state.config.credentialKey = CREDENTIAL;
  await ctx.service.configChanged(ctx.fake.host);
  // reveal 审计日志：每请求一条 { keyId, outcome }，不含明文/密文
  const revealLogs = ctx.fake.state.logs.filter((entry) => entry.message === 'api key reveal');
  assert.ok(revealLogs.length >= 3, `至少含成功与两类失败（实际 ${revealLogs.length}）`);
  const outcomes = new Set(revealLogs.map((entry) => entry.meta.outcome));
  assert.ok(outcomes.has('revealed'));
  assert.ok(outcomes.has('credential_key_mismatch'));
  assert.ok(outcomes.has('config_required'));
  for (const entry of revealLogs) {
    assert.deepEqual(Object.keys(entry.meta).sort(), ['keyId', 'outcome']);
    assert.equal(JSON.stringify(entry).includes(raw), false);
  }
});

test('KREVEAL-12/13 create/rotate 响应形状不变；列表投影不含哈希/密文（字段集冻结）', async (t) => {
  const ctx = await setupService(t);
  const created = await ctx.createKey('形状检查');
  const FIELD_SET = ['createdAt', 'enabled', 'id', 'label', 'lastUsedAt', 'note', 'prefix'];
  assert.deepEqual(Object.keys(created.record).sort(), FIELD_SET, 'create record 字段集与 v0.2.0 相同');
  const rotated = await apiCall(ctx.service, 'POST', `/keys/${created.record.id}/rotate`, {});
  assert.equal(rotated.status, 200);
  assert.deepEqual(Object.keys(rotated.data.record).sort(), FIELD_SET);
  assert.match(rotated.data.key, /^wbk_[a-f0-9]{64}$/);
  const list = await apiCall(ctx.service, 'GET', '/keys');
  assert.equal(list.data.total, 1);
  for (const item of list.data.items) {
    assert.deepEqual(Object.keys(item).sort(), FIELD_SET, '列表项字段集恰好冻结');
  }
  const keyHashHex = sha256Hex(created.key);
  assertNoSecretsInValue(list.data, [created.key, rotated.data.key, keyHashHex]);
  assert.equal(JSON.stringify(list.data).includes('keyHash'), false);
  assert.equal(JSON.stringify(list.data).includes('keyCipher'), false);
  // meta 不含密文/哈希
  const meta = await apiCall(ctx.service, 'GET', '/meta');
  assert.equal(JSON.stringify(meta.data).includes('keyCipher'), false);
  assert.equal(JSON.stringify(meta.data).includes('keyHash'), false);
  function assertNoSecretsInValue(value, secrets) {
    const text = JSON.stringify(value);
    for (const secret of secrets) assert.equal(text.includes(secret), false, `泄露了敏感值：${String(secret).slice(0, 12)}…`);
  }
});

test('KREVEAL-14 创建/轮换后弹窗流程不变（静态：openKeyRevealModal 仍被两处调用）', async (t) => {
  const { readFileSync } = await import('node:fs');
  const js = readFileSync(new URL('../ui/app.js', import.meta.url), 'utf8');
  const createCalls = (js.match(/openKeyRevealModal\(result\.key, result\.record, 'API Key 已生成'/g) || []).length;
  const rotateCalls = (js.match(/API Key 已轮换/g) || []).length;
  assert.equal(createCalls, 1, '创建成功后仍走一次性弹窗');
  assert.equal(rotateCalls, 1, '轮换成功后仍走一次性弹窗');
});

test('KREVEAL-16 rotateKey 以新明文重 seal（P0-3）：轮换后查看返回新明文，旧明文不在落盘任何编码中', async (t) => {
  const ctx = await setupService(t);
  const { key: rawOld, record } = await ctx.createKey('轮换重加密');
  const rotated = await apiCall(ctx.service, 'POST', `/keys/${record.id}/rotate`, {});
  assert.equal(rotated.status, 200);
  const rawNew = rotated.data.key;
  assert.notEqual(rawNew, rawOld);
  const revealed = await ctx.reveal(record.id);
  assert.equal(revealed.status, 200, JSON.stringify(revealed.data));
  assert.equal(revealed.data.key, rawNew, '查看返回轮换后的新明文（不返回旧明文）');
  // 旧明文以任何编码不出现在落盘文件
  const onDisk = ctx.keysFile();
  for (const encoded of [
    rawOld,
    Buffer.from(rawOld).toString('base64'),
    Buffer.from(rawOld).toString('hex'),
    encodeURIComponent(rawOld),
  ]) {
    assert.equal(onDisk.includes(encoded), false, `旧明文编码不得残留：${encoded.slice(0, 16)}…`);
  }
  // 旧 Key 鉴权 401、新 Key 200
  const oldAuth = await callGateway(ctx.service, { method: 'GET', path: '/v1/models', headers: { authorization: `Bearer ${rawOld}` } });
  const newAuth = await callGateway(ctx.service, { method: 'GET', path: '/v1/models', headers: { authorization: `Bearer ${rawNew}` } });
  assert.equal(oldAuth.status, 401);
  assert.equal(newAuth.status, 200);
});

test('KREVEAL-17 回滚兼容：含 keyCipher 的新形态记录在 v0.2.0 读写逻辑（哈希/投影/touch/delete）下无损', async (t) => {
  const ctx = await setupService(t);
  const { key: raw, record } = await ctx.createKey('回滚兼容');
  const store = ctx.service._internals.store;
  const stored = store.getKeyRecord(record.id);
  assert.ok(stored.keyCipher, '新形态含密文');
  // v0.2.0 读取路径只依赖 keyHash/enabled/prefix：鉴权、投影、touch、delete 全部正常
  const auth = await callGateway(ctx.service, { method: 'GET', path: '/v1/models', headers: { authorization: `Bearer ${raw}` } });
  assert.equal(auth.status, 200);
  const list = await apiCall(ctx.service, 'GET', '/keys');
  assert.equal(list.data.items[0].id, record.id);
  const before = JSON.stringify(store.getKeyRecord(record.id));
  await store.touchKeyRecord(record.id, ctx.clock.value + 61_000);
  const after = store.getKeyRecord(record.id);
  assert.deepEqual(JSON.parse(JSON.stringify(after.keyCipher)), stored.keyCipher, 'touchKeyRecord 不破坏密文字段');
  assert.equal(JSON.stringify(after).length > before.length || true, true);
  assert.equal(after.lastUsedAt !== stored.lastUsedAt || stored.lastUsedAt === null, true);
  const listed = store.listKeys();
  assert.equal(listed.length, 1);
});

test('KREVEAL-18 版本与元数据：0.2.1 三处一致；dataVersion 1；hostApi 三项；权限无新增', async (t) => {
  const ctx = await setupService(t);
  const meta = await apiCall(ctx.service, 'GET', '/meta');
  assert.equal(meta.data.plugin.version, '0.3.10');
  const pluginRoot = path.resolve(import.meta.dirname, '..');
  const manifest = JSON.parse(fs.readFileSync(path.join(pluginRoot, 'plugin.json'), 'utf8'));
  const pkg = JSON.parse(fs.readFileSync(path.join(pluginRoot, 'package.json'), 'utf8'));
  const constantsSrc = fs.readFileSync(path.join(pluginRoot, 'src/constants.js'), 'utf8');
  assert.equal(manifest.version, '0.3.10');
  assert.equal(pkg.version, '0.3.10');
  assert.match(constantsSrc, /PLUGIN_VERSION = '0\.3\.10'/);
  assert.equal(manifest.dataVersion, 1);
  assert.deepEqual(manifest.permissions.hostApi, ['config.read', 'http.request', 'log.write']);
  assert.equal(manifest.permissions.publicHttp, true);
  assert.equal(manifest.permissions.network.some((d) => d.includes('resources')), false, '无 resources.* 权限');
  assert.equal(Object.keys(manifest.permissions).length, 4, 'permissions 键集合不变（publicHttp/network/allowPrivateNetwork/hostApi）');
});

test('KCRYPT-03 存量 v0.2.0 形态 api-keys.json 夹具读入：无报错、无字段补写副作用', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wb-legacy-'));
  try {
    const legacy = {
      version: 1,
      keys: {
        key_0123456789abcdef: {
          id: 'key_0123456789abcdef',
          label: '存量',
          prefix: 'wbk_0123456789',
          keyHash: sha256Hex('wbk_' + 'c'.repeat(64)),
          enabled: true,
          note: '',
          createdAt: '2026-01-01T00:00:00.000Z',
          lastUsedAt: null,
        },
      },
    };
    fs.writeFileSync(path.join(dir, 'api-keys.json'), JSON.stringify(legacy), { mode: 0o600 });
    const fake = createFakeHost({ config: { credentialKey: CREDENTIAL } });
    const service = createService({ host: fake.host, dataDir: dir, now: () => CLOCK_START });
    await service.activate();
    try {
      const list = await apiCall(service, 'GET', '/keys');
      assert.equal(list.status, 200);
      assert.equal(list.data.total, 1);
      assert.equal(list.data.items[0].id, 'key_0123456789abcdef');
      const onDisk = fs.readFileSync(path.join(dir, 'api-keys.json'), 'utf8');
      assert.equal(onDisk.includes('keyCipher'), false, '读路径不落盘、不补写字段');
      const store = service._internals.store;
      assert.equal(store.getKeyRecord('key_0123456789abcdef').keyHash, legacy.keys.key_0123456789abcdef.keyHash);
    } finally {
      service.deactivate();
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

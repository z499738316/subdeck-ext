/* R-7：3.x 面板 `clients/update/:email` 契约——请求体须含 email 且为整体替换语义（v0.3.1）。 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { createService } from '../src/service.js';
import { apiCall, createFakeHost, createXuiBackend } from './helpers.mjs';

const BASE_URL = 'https://panel.test:2053';
const PANEL_TOKEN = 'tok-r7-abc';
const GB = 1024 * 1024 * 1024;
const EXPIRY = 1900000000000;
const EMAIL = 'alice@example.com';
const RAW_SEED = {
  email: EMAIL,
  subId: 'alice-r7-sub-0001',
  enable: true,
  totalGB: 2 * GB,
  expiryTime: EXPIRY,
  limitIp: 3,
  reset: 30,
  resetDay: 5,
  resetMax: 4,
  resetWeekday: 2,
  flow: 'xtls-rprx-vision',
  comment: 'vip-user',
  tgId: 123456,
  group: 'team-a',
};

async function setup(t) {
  const backend = createXuiBackend({ apiToken: PANEL_TOKEN, username: 'admin', password: 'pass-123' });
  const fake = createFakeHost({});
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'xui-r7-'));
  const service = createService({
    host: fake.host,
    dataDir,
    httpRequest: (req) => backend.httpRequest(req),
  });
  await service.activate();
  t.after(() => {
    service.deactivate();
    fs.rmSync(dataDir, { recursive: true, force: true });
  });
  backend.addTestInbound({ remark: '节点A', port: 443, clients: [{ ...RAW_SEED }] });
  backend.addTestInbound({ remark: '节点B', port: 8443, clients: [{ ...RAW_SEED }] });
  const panelRes = await apiCall(service, 'POST', '/panels', {
    name: 'R7 面板',
    baseUrl: BASE_URL,
    authType: 'token',
    apiToken: PANEL_TOKEN,
  });
  assert.equal(panelRes.status, 200, JSON.stringify(panelRes.data));
  const panel = panelRes.data;
  const synced = await apiCall(service, 'POST', `/panels/${panel.id}/sync`, {});
  assert.equal(synced.status, 200, JSON.stringify(synced.data));
  const alice = (await apiCall(service, 'GET', '/clients', undefined, { panelId: panel.id })).data.items[0];
  const updateCalls = () =>
    backend.calls.filter((call) => decodeURIComponent(call.url).includes('/panel/api/clients/update/'));
  const lastUpdateBody = () => {
    const call = updateCalls().at(-1);
    return call ? JSON.parse(call.body) : null;
  };
  const panelClient = (inboundId, email = EMAIL) =>
    backend.getClients(inboundId).find((item) => item.email === email);
  return { backend, fake, service, panel, alice, updateCalls, lastUpdateBody, panelClient };
}

/* ---------- 编辑不改 email（生产冒烟同款请求） ---------- */

test('R7-01 编辑不改 email：update 请求体含 email，且面板现值（额度/到期/启用/flow/评论等）不被零值覆盖', async (t) => {
  const ctx = await setup(t);
  // 生产冒烟失败的同一请求形态：仅改 limitIp
  const res = await apiCall(
    ctx.service,
    'PUT',
    `/clients/${ctx.panel.id}/${ctx.alice.emailKey}`,
    { limitIp: 0 },
  );
  assert.equal(res.status, 200, JSON.stringify(res.data));
  assert.equal(ctx.updateCalls().length, 1);
  const call = ctx.updateCalls()[0];
  assert.ok(decodeURIComponent(call.url).endsWith(`/panel/api/clients/update/${EMAIL}`));
  assert.equal(call.method, 'POST');
  const body = JSON.parse(call.body);
  // 体内 email = 现有 email（3.x 契约必填）
  assert.equal(body.email, EMAIL);
  // 本次修改生效
  assert.equal(body.limitIp, 0);
  // 其余字段按面板现值透传（缺省会被面板按零值覆盖）
  assert.equal(body.enable, true);
  assert.equal(body.totalGB, 2 * GB);
  assert.equal(body.expiryTime, EXPIRY);
  assert.equal(body.reset, 30);
  assert.equal(body.resetDay, 5);
  assert.equal(body.resetMax, 4);
  assert.equal(body.resetWeekday, 2);
  assert.equal(body.flow, 'xtls-rprx-vision');
  assert.equal(body.comment, 'vip-user');
  assert.equal(body.tgId, 123456);
  assert.equal(body.group, 'team-a');
  // 不携带凭据 / subId / 面板自管字段（面板对空值保留既有值）
  for (const key of ['id', 'password', 'auth', 'subId', 'created_at', 'updated_at', 'inboundIds']) {
    assert.equal(Object.hasOwn(body, key), false, `请求体不应携带 ${key}`);
  }
  // 面板侧结果：只有 limitIp 变化
  for (const inboundId of [1, 2]) {
    const client = ctx.panelClient(inboundId);
    assert.equal(client.limitIp, 0);
    assert.equal(client.enable, true);
    assert.equal(client.totalGB, 2 * GB);
    assert.equal(client.expiryTime, EXPIRY);
    assert.equal(client.flow, 'xtls-rprx-vision');
    assert.equal(client.comment, 'vip-user');
    assert.equal(client.subId, RAW_SEED.subId);
  }
  // 页面编辑表单的字段集（不含 flow/comment）提交后同样不丢 flow/comment
  const uiLike = await apiCall(
    ctx.service,
    'PUT',
    `/clients/${ctx.panel.id}/${ctx.alice.emailKey}`,
    { enable: true, totalGb: 2, expiryTime: EXPIRY, limitIp: 3, reset: 30, resetDay: 5 },
  );
  assert.equal(uiLike.status, 200, JSON.stringify(uiLike.data));
  assert.equal(ctx.lastUpdateBody().email, EMAIL);
  assert.equal(ctx.lastUpdateBody().flow, 'xtls-rprx-vision');
  assert.equal(ctx.lastUpdateBody().comment, 'vip-user');
  assert.equal(ctx.panelClient(1).flow, 'xtls-rprx-vision');
  assert.equal(ctx.panelClient(1).comment, 'vip-user');
});

/* ---------- 编辑同时带 email 的两分支 ---------- */

test('R7-02 编辑请求携带 email：与现有相同 → 正常更新且体内 email 为现有值；不同 → 422 拒绝、面板零请求', async (t) => {
  const ctx = await setup(t);
  const same = await apiCall(
    ctx.service,
    'PUT',
    `/clients/${ctx.panel.id}/${ctx.alice.emailKey}`,
    { limitIp: 1, email: EMAIL },
  );
  assert.equal(same.status, 200, JSON.stringify(same.data));
  assert.equal(ctx.lastUpdateBody().email, EMAIL);
  assert.equal(ctx.panelClient(1).email, EMAIL);
  assert.equal(ctx.panelClient(1).limitIp, 1);

  const callsBefore = ctx.updateCalls().length;
  const renamed = await apiCall(
    ctx.service,
    'PUT',
    `/clients/${ctx.panel.id}/${ctx.alice.emailKey}`,
    { limitIp: 2, email: 'renamed@example.com' },
  );
  assert.equal(renamed.status, 422);
  assert.equal(renamed.data.error.code, 'validation_failed');
  assert.ok(renamed.data.error.fieldErrors.some((item) => item.field === 'email'));
  assert.equal(ctx.updateCalls().length, callsBefore, '拒绝改名时不得向面板发起 update');
  assert.equal(ctx.panelClient(1).email, EMAIL, '面板侧 email 不变');
  assert.equal(ctx.panelClient(1).limitIp, 1, '被拒请求不应产生副作用');
});

/* ---------- 替身忠实性：缺 email 被拒 / 稀疏体零值覆盖 / 不同 email 改名 ---------- */

test('R7-03 替身忠实 3.11.0 语义：缺 email 拒绝「client email is required」、稀疏体按零值整体覆盖、不同 email 即改名', async (t) => {
  const ctx = await setup(t);
  const auth = { authorization: `Bearer ${PANEL_TOKEN}`, 'content-type': 'application/json' };
  const post = (url, body) =>
    ctx.backend.httpRequest({ url: `${BASE_URL}${url}`, method: 'POST', headers: auth, body: JSON.stringify(body) });

  // 1) 缺 email → 面板原文拒绝；面板侧无变化
  const missing = await post(`/panel/api/clients/update/${EMAIL}`, { limitIp: 0 });
  assert.equal(missing.status, 200);
  const missingJson = JSON.parse(missing.body);
  assert.equal(missingJson.success, false);
  assert.ok(missingJson.msg.includes('client email is required'));
  assert.equal(ctx.panelClient(1).limitIp, 3);

  // 2) 稀疏体（只带 email + totalGB）→ 其余可编辑字段被零值覆盖（整体替换语义）
  const sparse = await post(`/panel/api/clients/update/${EMAIL}`, { email: EMAIL, totalGB: 1 });
  assert.equal(JSON.parse(sparse.body).success, true);
  const afterSparse = ctx.panelClient(1);
  assert.equal(afterSparse.totalGB, 1);
  assert.equal(afterSparse.enable, false, '省略 enable → 面板按 false 覆盖');
  assert.equal(afterSparse.expiryTime, 0);
  assert.equal(afterSparse.limitIp, 0);
  assert.equal(afterSparse.flow, '');
  assert.equal(afterSparse.comment, '');
  assert.equal(afterSparse.subId, RAW_SEED.subId, 'subId 省略 → 面板保留');
  assert.ok(afterSparse.id, '凭据省略 → 面板保留');

  // 3) 体内 email 与路径不同 → 面板改名（插件 updateClientV3 强制路径 email，永不触发；此处直接打替身验证忠实度）
  const rename = await post(`/panel/api/clients/update/${EMAIL}`, { email: 'renamed@example.com', totalGB: 1 });
  assert.equal(JSON.parse(rename.body).success, true);
  assert.equal(
    ctx.backend.getClients(ctx.backend.inbounds[0].id).some((item) => item.email === 'renamed@example.com'),
    true,
  );
});

/* ---------- 面板侧原始配置缺失时拒绝而不是猜测 ---------- */

test('R7-04 面板侧已无该客户端原始配置（缓存过期）：404 提示先同步，面板零 update 请求', async (t) => {
  const ctx = await setup(t);
  for (const inbound of ctx.backend.inbounds) {
    inbound.settings.clients = inbound.settings.clients.filter((item) => item.email !== EMAIL);
  }
  const res = await apiCall(
    ctx.service,
    'PUT',
    `/clients/${ctx.panel.id}/${ctx.alice.emailKey}`,
    { limitIp: 0 },
  );
  assert.equal(res.status, 404, JSON.stringify(res.data));
  assert.equal(res.data.error.code, 'not_found');
  assert.ok(res.data.error.message.includes('请先同步面板'));
  assert.equal(ctx.updateCalls().length, 0);
});

/* ---------- 回归：仅改绑定（无字段 patch）不发 update；legacy 路径不受影响 ---------- */

test('R7-05 仅变更节点绑定不触发 clients/update；编辑与绑定同时变更时 update 仍为完整请求体', async (t) => {
  const ctx = await setup(t);
  ctx.backend.addTestInbound({ remark: '节点C', port: 9443, clients: [] });
  await apiCall(ctx.service, 'POST', `/panels/${ctx.panel.id}/sync`, {});
  const alice = (await apiCall(ctx.service, 'GET', '/clients', undefined, { panelId: ctx.panel.id })).data.items[0];
  // 仅绑定
  const bindOnly = await apiCall(ctx.service, 'PUT', `/clients/${ctx.panel.id}/${alice.emailKey}`, {
    inboundIds: [1, 2, 3],
  });
  assert.equal(bindOnly.status, 200, JSON.stringify(bindOnly.data));
  assert.equal(ctx.updateCalls().length, 0);
  // 绑定 + 字段同时变更
  const both = await apiCall(ctx.service, 'PUT', `/clients/${ctx.panel.id}/${alice.emailKey}`, {
    inboundIds: [1, 2, 3],
    totalGb: 7,
  });
  assert.equal(both.status, 200, JSON.stringify(both.data));
  assert.equal(ctx.updateCalls().length, 1);
  const body = ctx.lastUpdateBody();
  assert.equal(body.email, EMAIL);
  assert.equal(body.totalGB, 7 * GB);
  assert.equal(body.flow, 'xtls-rprx-vision');
  assert.equal(body.enable, true);
  for (const inboundId of [1, 2, 3]) {
    const client = ctx.backend.getClients(inboundId).find((item) => item.email === EMAIL);
    assert.ok(client, `节点 ${inboundId} 应已绑定`);
    assert.equal(client.flow, 'xtls-rprx-vision');
  }
});

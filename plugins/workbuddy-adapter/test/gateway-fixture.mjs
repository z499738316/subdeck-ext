/* 网关端到端共用夹具：真实 service + 假宿主 + 脚本化假上游（先于功能实现，AC-13.3）。 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  apiCall,
  attachFakeHttpStream,
  callGateway,
  createFakeHost,
  createFakeWorkbuddyBackend,
  makeAuthJson,
  sseScript,
} from './helpers.mjs';
import { createService } from '../src/service.js';

export const MODEL_A = 'deepseek-v4-pro';
export const MODEL_B = 'glm-5.2';
const NOW_START = 1_700_000_000_000;

/** 建一个带 N 个可用账号 + 1 枚 Key 的运行中插件；流式出站按账号 accessToken 路由脚本。 */
export async function setupGateway(t, { config = {}, accountCount = 1, scripts = {}, models = [MODEL_A, MODEL_B], streamHandler } = {}) {
  const backend = createFakeWorkbuddyBackend();
  const fake = createFakeHost({ config });
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'wb-gw-'));
  const clock = { value: NOW_START, now: () => clock.value };
  const accounts = [];
  for (let index = 0; index < accountCount; index += 1) {
    accounts.push({
      accessToken: `gw-access-token-${index + 1}`,
      refreshToken: `gw-refresh-token-${index + 1}`,
      label: `账号${index + 1}`,
    });
  }
  // 用真实 service 导入账号（经 handleApi），再刷新模型
  const service = createService({
    host: fake.host,
    dataDir,
    httpRequest: (req) => backend.httpRequest(req),
    httpStream: streamHandler || null,
    now: clock.now,
    // v0.3.9：选号 top-K 抽签随机源固定为 0 → 恒取排序第 1 名，恢复确定性调度语义
    schedulerRandom: () => 0,
  });
  await service.activate();
  const imported = [];
  for (const [index, item] of accounts.entries()) {
    const res = await apiCall(service, 'POST', '/accounts/import', {
      authJson: makeAuthJson({
        uid: `gw-uid-${item.accessToken}`,
        accessToken: item.accessToken,
        refreshToken: item.refreshToken,
        expiresIn: 3600,
        nowMs: clock.value,
      }),
      label: item.label,
      realm: 'cn',
      // priority 递减 → 调度排序确定（账号1 最先被选）
      priority: accountCount - index,
    });
    assert.equal(res.status, 200, JSON.stringify(res.data));
    imported.push(res.data.account);
  }
  // 直接写模型列表（避免依赖刷新接口的 token 校验）
  await service._internals.store.mutateAccounts((all) => {
    for (const account of Object.values(all)) {
      account.models = models.map((id) => ({ id }));
      account.quota = { total: 1000, remain: 800, updatedAt: new Date(clock.value).toISOString() };
    }
    return { changed: true, value: null };
  });
  const keyRes = await apiCall(service, 'POST', '/keys', { label: 'gw' });
  const rawKey = keyRes.data.key;
  const keyId = keyRes.data.record.id;

  // 流式出站：按 Bearer token 路由
  const routedScripts = {};
  accounts.forEach((item, index) => {
    routedScripts[`Bearer ${item.accessToken}`] = scripts[index] || scripts.default || sseScript([{ t: 'frame', delta: { role: 'assistant' } }, { t: 'frame', delta: { content: `ok-${index + 1}` } }, { t: 'frame', delta: {}, finish_reason: 'stop' }, { t: 'done' }]);
  });
  if (streamHandler) {
    fake.host.http.stream = streamHandler;
    fake.state.streamCalls = [];
    fake.state.streamAborts = [];
  } else {
    attachFakeHttpStream(fake, (req, n) => {
      const auth = String(req.headers?.authorization || '');
      const script = routedScripts[auth];
      return typeof script === 'function' ? script(req, n) : script;
    });
  }

  t.after(async () => {
    service.deactivate();
    fs.rmSync(dataDir, { recursive: true, force: true });
  });

  const auth = (extra = {}) => ({ authorization: `Bearer ${rawKey}`, ...extra });
  const chatBody = (extra = {}) => ({ model: MODEL_A, messages: [{ role: 'user', content: '你好' }], ...extra });
  /** 发网关请求：默认带 Key；req.headers 与鉴权头深合并（不会覆盖 Authorization）。 */
  const call = (req = {}, responseOptions) => {
    const { headers = {}, ...rest } = req;
    return callGateway(service, { requestId: 'req-gw-1', ...rest, headers: auth(headers) }, responseOptions);
  };
  return {
    service,
    fake,
    backend,
    dataDir,
    clock,
    rawKey,
    keyId,
    accounts: imported,
    accountIds: imported.map((account) => account.id),
    /** 读取当前账号记录（锁外只读快照） */
    accountAt: (index) => service._internals.store.getAccount(imported[index].id),
    tokens: accounts.map((item) => item.accessToken),
    auth,
    chatBody,
    call,
    logsText: () => JSON.stringify(fake.state.logs),
  };
}

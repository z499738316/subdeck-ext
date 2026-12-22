/* 面板更新（0.5.0）：PU-010~PU-093 关键路径（prep/test-plan.md SU-1~SU-9；AC-01～AC-05/AC-08）。 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { createService } from '../src/service.js';
import { PANEL_UPDATE_MIN_WAIT_MS, PANEL_UPDATE_TIMEOUT_MS } from '../src/constants.js';
import {
  apiCall,
  assertNoSecretsInValue,
  createFakeHost,
  createXuiBackend,
  hostError,
} from './helpers.mjs';

const BASE_URL = 'https://panel.test:2053';
const API_TOKEN = 'tok-update-xyz';

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function setup(t, { backendOptions = {}, config = {}, now = null, panels = 1 } = {}) {
  const backend = createXuiBackend({
    apiToken: API_TOKEN,
    username: 'admin',
    password: 'pass-123',
    version: '3.11.0',
    latestVersion: '3.11.0',
    ...backendOptions,
  });
  const fake = createFakeHost({ config });
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'xui-update-'));
  const ctx = { backend, fake, dataDir, service: null, panels: [] };
  const createServiceInstance = async () => {
    ctx.service = createService({
      host: fake.host,
      dataDir,
      httpRequest: (req) => backend.httpRequest(req),
      ...(now ? { now } : {}),
    });
    await ctx.service.activate();
  };
  await createServiceInstance();
  t.after(() => {
    ctx.service.deactivate();
    fs.rmSync(dataDir, { recursive: true, force: true });
  });
  const service = ctx.service;
  /** 模拟插件进程重启：停用当前 service，在同一宿主 KV / 数据目录上新建并激活（ST-12 持久化用例）。 */
  ctx.restartService = async () => {
    ctx.service.deactivate();
    await createServiceInstance();
  };
  const created = ctx.panels;
  for (let i = 0; i < panels; i += 1) {
    const res = await apiCall(service, 'POST', '/panels', {
      name: `面板${i + 1}`,
      baseUrl: BASE_URL,
      subscriptionMode: 'local',
      authType: 'token',
      apiToken: API_TOKEN,
    });
    assert.equal(res.status, 200, JSON.stringify(res.data));
    created.push(res.data);
  }
  return ctx;
}

async function checkUpdate(service, panelId) {
  return apiCall(service, 'POST', `/panels/${panelId}/update/check`, {});
}

async function startUpdate(service, panelId) {
  return apiCall(service, 'POST', `/panels/${panelId}/update/start`, {});
}

async function updateStatus(service, panelId) {
  return apiCall(service, 'GET', `/panels/${panelId}/update/status`);
}

async function listPanels(service) {
  const res = await apiCall(service, 'GET', '/panels');
  return res.data.items;
}

const updatePanelCallCount = (backend) => backend.getUpdatePanelCalls().length;

/* ---------- SU-1 检查更新三态（AC-01） ---------- */

test('PU-010 已是最新：hasUpdate=false，无目标版本可更新（服务层不提供 start 前置）', async (t) => {
  const ctx = await setup(t);
  const res = await checkUpdate(ctx.service, ctx.panels[0].id);
  assert.equal(res.status, 200);
  assert.equal(res.data.hasUpdate, false);
  assert.equal(res.data.currentVersion, '3.11.0');
  assert.equal(res.data.latestVersion, '3.11.0');
  assert.ok(res.data.checkedAt, '检查结果带检查时间');
});

test('PU-011 有新版本：返回当前→最新；另一面板检查互不影响', async (t) => {
  const ctx = await setup(t, { panels: 2, backendOptions: { latestVersion: '3.11.2' } });
  const first = await checkUpdate(ctx.service, ctx.panels[0].id);
  assert.equal(first.data.hasUpdate, true);
  assert.equal(first.data.currentVersion, '3.11.0');
  assert.equal(first.data.latestVersion, '3.11.2');
  const second = await checkUpdate(ctx.service, ctx.panels[1].id);
  assert.equal(second.status, 200, JSON.stringify(second.data));
  assert.equal(second.data.hasUpdate, true);
});

test('PU-012 检查失败五类：unreachable/auth/unsupported/panel_error/unknown 可读分类', async (t) => {
  const cases = [
    ['timeout', 'unreachable'],
    ['unauthorized', 'auth'],
    ['unsupported', 'unsupported'],
    ['panel_error', 'panel_error'],
    ['rate', 'unknown'],
  ];
  for (const [mode, category] of cases) {
    const ctx = await setup(t, { backendOptions: { latestVersion: '3.12.0' } });
    ctx.backend.setUpdateInfo({ mode });
    const res = await checkUpdate(ctx.service, ctx.panels[0].id);
    assert.equal(res.status >= 400, true, `mode=${mode} 应失败`);
    assert.equal(res.data.error.category, category, `mode=${mode}`);
    assertNoSecretsInValue(res.data, [API_TOKEN]);
    // 检查失败后无活动更新状态残留
    const status = await updateStatus(ctx.service, ctx.panels[0].id);
    assert.equal(status.data.active, false);
  }
});

test('PU-013 已停用 / 旧版 API 面板：服务层直接拒绝（不进入检查流程）', async (t) => {
  const ctx = await setup(t);
  await apiCall(ctx.service, 'PUT', `/panels/${ctx.panels[0].id}`, { enabled: false });
  const disabled = await checkUpdate(ctx.service, ctx.panels[0].id);
  assert.equal(disabled.status, 409);
  assert.equal(disabled.data.error.code, 'panel_disabled');

  const legacy = await setup(t, { backendOptions: { flavor: 'legacy' } });
  await apiCall(legacy.service, 'POST', `/panels/${legacy.panels[0].id}/test`, {});
  const res = await checkUpdate(legacy.service, legacy.panels[0].id);
  assert.equal(res.status, 422);
  assert.equal(res.data.error.code, 'unsupported');
});

test('PU-014 未探测面板允许检查；PU-018 检查结果写插件日志且不含凭据', async (t) => {
  const ctx = await setup(t, { backendOptions: { latestVersion: '3.12.0' } });
  const res = await checkUpdate(ctx.service, ctx.panels[0].id);
  assert.equal(res.status, 200, JSON.stringify(res.data));
  assert.equal(res.data.hasUpdate, true);
  const logs = ctx.fake.state.logs.filter((entry) => entry.message === 'panel update checked');
  assert.equal(logs.length, 1, '应记录检查结果日志');
  assertNoSecretsInValue(logs, [API_TOKEN]);
});

test('PU-017 检查更新中的面板再次检查被拒绝（服务层 busy 守卫）', async (t) => {
  // 两个 backend 分别代表两台面板；这里验证「更新中面板不可检查」（AC-03 置灰的服务层兜底）
  const ctx = await setup(t, { backendOptions: { latestVersion: '3.12.0' } });
  ctx.backend.setUpdateTriggerMode('restart');
  const start = await startUpdate(ctx.service, ctx.panels[0].id);
  assert.equal(start.status, 200, JSON.stringify(start.data));
  const again = await checkUpdate(ctx.service, ctx.panels[0].id);
  assert.equal(again.status, 409);
  assert.equal(again.data.error.code, 'panel_updating');
});

/* ---------- SU-2 确认弹窗（AC-02；服务层口径） ---------- */

test('PU-020 目标版本取触发时重查结果（非过期检查结果）', async (t) => {
  const ctx = await setup(t);
  await checkUpdate(ctx.service, ctx.panels[0].id); // 旧检查：3.11.0 已是最新
  ctx.backend.setUpdateInfo({ currentVersion: '3.11.0', latestVersion: '3.11.3' });
  const res = await startUpdate(ctx.service, ctx.panels[0].id);
  assert.equal(res.status, 200, JSON.stringify(res.data));
  assert.equal(res.data.targetVersion, '3.11.3');
});

test('PU-023 互斥（A2）：一台更新中时另一台 start 被拒，检查不受影响', async (t) => {
  const ctx = await setup(t, { panels: 2, backendOptions: { latestVersion: '3.12.0' } });
  const startA = await startUpdate(ctx.service, ctx.panels[0].id);
  assert.equal(startA.status, 200);
  const startB = await startUpdate(ctx.service, ctx.panels[1].id);
  assert.equal(startB.status, 409);
  assert.equal(startB.data.error.code, 'another_panel_updating');
  // 检查更新不被全局互斥锁（AC-01：其他面板行不受影响）
  const checkB = await checkUpdate(ctx.service, ctx.panels[1].id);
  assert.equal(checkB.status, 200, JSON.stringify(checkB.data));
});

/* ---------- SU-3 触发与阶段（AC-03） ---------- */

test('PU-030 确认后恰一次 POST updatePanel（表单编码），runId 正确解析', async (t) => {
  const ctx = await setup(t, { backendOptions: { latestVersion: '3.12.0' } });
  const res = await startUpdate(ctx.service, ctx.panels[0].id);
  assert.equal(res.status, 200, JSON.stringify(res.data));
  assert.equal(res.data.phase, 'triggered');
  assert.equal(updatePanelCallCount(ctx.backend), 1);
  const calls = ctx.backend.getUpdatePanelCalls();
  assert.equal(calls.length, 1);
  const contentType = String(calls[0].headers['content-type'] || '').toLowerCase();
  assert.ok(contentType.includes('application/x-www-form-urlencoded'), '表单编码');
  assert.equal(calls[0].body, '', '无参数时也发送空表单体');
  assert.ok(res.data.panelId);
});

test('PU-031 阶段状态机：triggered → executing（面板自报 running）→ restarting → verifying → success', async (t) => {
  const ctx = await setup(t, { backendOptions: { latestVersion: '3.12.0' } });
  const start = await startUpdate(ctx.service, ctx.panels[0].id);
  assert.equal(start.data.phase, 'triggered');
  // 面板自报更新中
  ctx.backend.setUpdateStatusMode('running');
  let st = await updateStatus(ctx.service, ctx.panels[0].id);
  assert.equal(st.data.phase, 'executing');
  assert.equal(st.data.active, true);
  // 面板重启（不可达窗口 + 恢复后新版本）：确定性控制，不依赖真实时间窗
  ctx.backend.setServerStatusMode('down');
  st = await updateStatus(ctx.service, ctx.panels[0].id); // 探测失败 → restarting
  assert.equal(st.data.phase, 'restarting');
  ctx.backend.setServerStatusMode('ok', '3.12.0'); // 恢复（新版本生效、内存态丢失）
  st = await updateStatus(ctx.service, ctx.panels[0].id); // 恢复 → 版本重查 → success
  assert.equal(st.data.active, false);
  assert.equal(st.data.result, 'success');
  assert.equal(st.data.resultMessage, '已更新到 v3.12.0');
  // 面板记录版本更新（AC-03 行内版本号更新）
  const panels = await listPanels(ctx.service);
  assert.equal(panels[0].version, '3.12.0');
  assert.equal(panels[0].lastStatus, 'online');
  // 成功后需重新检查才有更新入口：此时已是最新 → start 拒绝
  const noUpdate = await startUpdate(ctx.service, ctx.panels[0].id);
  assert.equal(noUpdate.status, 409);
  assert.equal(noUpdate.data.error.code, 'no_update_available');
});

test('PU-032 更新中：面板六操作与客户端/节点写操作服务层全部拒绝；其他面板不受影响', async (t) => {
  const ctx = await setup(t, { panels: 2, backendOptions: { latestVersion: '3.12.0' } });
  await apiCall(ctx.service, 'POST', `/panels/${ctx.panels[0].id}/test`, {}); // 探测 flavor
  await apiCall(ctx.service, 'POST', `/panels/${ctx.panels[1].id}/test`, {});
  ctx.backend.setUpdateTriggerMode('restart');
  await startUpdate(ctx.service, ctx.panels[0].id);
  const panelId = ctx.panels[0].id;
  const rejects = async () => {
    const test = await apiCall(ctx.service, 'POST', `/panels/${panelId}/test`, {});
    assert.equal(test.status, 409);
    assert.equal(test.data.error.code, 'panel_updating');
    const sync = await apiCall(ctx.service, 'POST', `/panels/${panelId}/sync`, {});
    assert.equal(sync.status, 409);
    const edit = await apiCall(ctx.service, 'PUT', `/panels/${panelId}`, { note: 'x' });
    assert.equal(edit.status, 409);
    const del = await apiCall(ctx.service, 'DELETE', `/panels/${panelId}`);
    assert.equal(del.status, 409);
    const check = await apiCall(ctx.service, 'POST', `/panels/${panelId}/update/check`, {});
    assert.equal(check.status, 409);
    const again = await apiCall(ctx.service, 'POST', `/panels/${panelId}/update/start`, {});
    assert.equal(again.status, 409);
    const node = await apiCall(ctx.service, 'POST', '/nodes', {
      panelId,
      type: 'vless-reality',
      remark: 'n',
      port: 4545,
      sni: 'www.example.com',
    });
    assert.equal(node.status, 409);
    const nodeEdit = await apiCall(ctx.service, 'PUT', `/nodes/${panelId}/1`, { remark: 'x' });
    assert.equal(nodeEdit.status, 409);
    const client = await apiCall(ctx.service, 'POST', '/clients', {
      panelId,
      email: 'new@example.com',
      inboundIds: [1],
    });
    assert.equal(client.status, 409);
    const clientEdit = await apiCall(ctx.service, 'PUT', `/clients/${panelId}/k`, {});
    assert.equal(clientEdit.status, 409);
  };
  await rejects();
  // 其他面板操作不受影响
  const otherTest = await apiCall(ctx.service, 'POST', `/panels/${ctx.panels[1].id}/test`, {});
  assert.equal(otherTest.status, 200, JSON.stringify(otherTest.data));
});

test('PU-033 重启不可达窗口进入 restarting，不按普通离线报错', async (t) => {
  const ctx = await setup(t, { backendOptions: { latestVersion: '3.12.0' } });
  ctx.backend.setUpdateTriggerMode('restart');
  await startUpdate(ctx.service, ctx.panels[0].id);
  ctx.backend.setServerStatusMode('down');
  const st = await updateStatus(ctx.service, ctx.panels[0].id);
  assert.equal(st.data.phase, 'restarting');
  assert.equal(st.data.active, true);
  // 面板记录保持原状态（不写 offline）
  const panels = await listPanels(ctx.service);
  assert.notEqual(panels[0].lastStatus, 'offline');
});

/* ---------- SU-4 轮询与恢复判定（AC-03/04） ---------- */

test('PU-040 getUpdateStatus 内存态丢失后不卡死：转恢复探测并以重查版本收尾', async (t) => {
  const ctx = await setup(t, { backendOptions: { latestVersion: '3.12.0' } });
  ctx.backend.setUpdateStatusMode('running');
  const start = await startUpdate(ctx.service, ctx.panels[0].id);
  assert.equal(start.status, 200);
  ctx.backend.setUpdateStatusMode('lost'); // 重启内存态丢失
  ctx.backend.setServerStatusMode('down'); // 重启不可达窗口
  let st = await updateStatus(ctx.service, ctx.panels[0].id);
  assert.equal(st.data.phase, 'restarting', '不可达时不卡死在更新中');
  ctx.backend.setServerStatusMode('ok', '3.12.0'); // 恢复（新版本生效）
  st = await updateStatus(ctx.service, ctx.panels[0].id);
  assert.equal(st.data.active, false);
  assert.equal(st.data.result, 'success', '以恢复后重查版本收尾');
});

test('PU-041 恢复后重查版本等于目标 → success（唯一成功判据）', async (t) => {
  const ctx = await setup(t, { backendOptions: { latestVersion: '3.12.0' } });
  ctx.backend.setUpdateStatusMode('done'); // 面板自报完成
  await startUpdate(ctx.service, ctx.panels[0].id);
  ctx.backend.setServerStatusMode('ok', '3.12.0'); // 重启恢复（新版本生效）
  const st = await updateStatus(ctx.service, ctx.panels[0].id);
  assert.equal(st.data.result, 'success', JSON.stringify(st.data));
  const logs = ctx.fake.state.logs.filter((entry) => entry.message === 'panel update finished');
  assert.equal(logs.length, 1);
  assert.equal(logs[0].level, 'info');
});

test('PU-042 轮询频率守卫：单轮推进至多 3 个面板请求（宿主 http.request 120/分）', async (t) => {
  const ctx = await setup(t, { backendOptions: { latestVersion: '3.12.0' } });
  await startUpdate(ctx.service, ctx.panels[0].id);
  const baseline = ctx.fake.state.httpCalls.length;
  for (let i = 0; i < 5; i += 1) await updateStatus(ctx.service, ctx.panels[0].id);
  const used = ctx.fake.state.httpCalls.length - baseline;
  assert.ok(used <= 5 * 3, `5 轮轮询面板请求数 ${used} 应 ≤ 15`);
});

test('PU-043 刷新恢复：活动状态经 /meta 暴露；重开页面只读轮询不重复触发', async (t) => {
  const ctx = await setup(t, { backendOptions: { latestVersion: '3.12.0' } });
  ctx.backend.setUpdateStatusMode('running');
  await startUpdate(ctx.service, ctx.panels[0].id);
  const meta = await apiCall(ctx.service, 'GET', '/meta');
  const active = (meta.data.panelUpdates || []).filter((item) => item.active);
  assert.equal(active.length, 1, JSON.stringify(meta.data.panelUpdates));
  assert.equal(active[0].panelId, ctx.panels[0].id);
  assert.equal(updatePanelCallCount(ctx.backend), 1, '重开页面不得重复触发');
  const st = await updateStatus(ctx.service, ctx.panels[0].id);
  assert.equal(st.data.active, true);
});

/* ---------- SU-5 超时上限（AC-04.3，A3） ---------- */

test('PU-050 注入时钟：10 分钟未恢复 → timeout、面板标离线、无自动重发', async (t) => {
  let nowMs = 1_700_000_000_000;
  const ctx = await setup(t, {
    backendOptions: { latestVersion: '3.12.0' },
    now: () => nowMs,
  });
  await startUpdate(ctx.service, ctx.panels[0].id);
  nowMs += PANEL_UPDATE_TIMEOUT_MS + 1000;
  const st = await updateStatus(ctx.service, ctx.panels[0].id);
  assert.equal(st.data.active, false);
  assert.equal(st.data.result, 'timeout');
  assert.equal(st.data.resultMessage, '更新超时：面板尚未恢复');
  const panels = await listPanels(ctx.service);
  assert.equal(panels[0].lastStatus, 'offline');
  assert.equal(updatePanelCallCount(ctx.backend), 1, '超时不重发更新请求');
});

test('PU-051 超时上限常量为 10 分钟且不可配置', async (t) => {
  assert.equal(PANEL_UPDATE_TIMEOUT_MS, 10 * 60 * 1000);
  const ctx = await setup(t);
  const meta = await apiCall(ctx.service, 'GET', '/meta');
  assert.equal(Object.hasOwn(meta.data.config, 'panelUpdateTimeoutMs'), false, '不提供超时配置项');
});

/* ---------- SU-6 失败路径不自动重发（AC-04） ---------- */

test('PU-060 面板报告更新失败（未重启）：panel_failed + 原因摘要 + 面板保持在线旧版本', async (t) => {
  const ctx = await setup(t, { backendOptions: { latestVersion: '3.12.0' } });
  await apiCall(ctx.service, 'POST', `/panels/${ctx.panels[0].id}/test`, {}); // 探测版本 3.11.0
  ctx.backend.setUpdateStatusMode('failed', 'download failed: checksum mismatch');
  await startUpdate(ctx.service, ctx.panels[0].id);
  const st = await updateStatus(ctx.service, ctx.panels[0].id);
  assert.equal(st.data.active, false);
  assert.equal(st.data.result, 'panel_failed');
  assert.ok(st.data.resultMessage.includes('面板报告更新失败'));
  assert.ok(st.data.suggestion.includes('重新检查更新'));
  const panels = await listPanels(ctx.service);
  assert.equal(panels[0].version, '3.11.0', '版本未变');
  assert.equal(panels[0].lastStatus, 'online');
});

test('PU-061 面板恢复但版本未变：宽限窗口后 version_unchanged + 排查建议 + 可重新检查', async (t) => {
  // 返工 R1（ST-10）：辅助状态丢失时，须过最短等待（90 秒）才允许判「更新未生效」。
  let nowMs = 1_700_000_000_000;
  const ctx = await setup(t, { backendOptions: { latestVersion: '3.12.0' }, now: () => nowMs });
  await startUpdate(ctx.service, ctx.panels[0].id);
  ctx.backend.setUpdateStatusMode('lost');
  ctx.backend.setServerStatusMode('down');
  let st = await updateStatus(ctx.service, ctx.panels[0].id);
  assert.equal(st.data.phase, 'restarting');
  ctx.backend.setServerStatusMode('ok'); // 重启恢复但版本未变
  nowMs += PANEL_UPDATE_MIN_WAIT_MS + 1000;
  st = await updateStatus(ctx.service, ctx.panels[0].id);
  assert.equal(st.data.result, 'version_unchanged', JSON.stringify(st.data));
  assert.ok(st.data.resultMessage.includes('版本未变化'));
  assert.ok(st.data.suggestion.includes('重新检查更新'));
  const recheck = await checkUpdate(ctx.service, ctx.panels[0].id);
  assert.equal(recheck.status, 200, JSON.stringify(recheck.data));
});

test('PU-062 触发请求超时：不判失败，进入「结果待确认」并走恢复探测', async (t) => {
  const ctx = await setup(t, { backendOptions: { latestVersion: '3.12.0' } });
  ctx.backend.setUpdateTriggerMode('timeout');
  const start = await startUpdate(ctx.service, ctx.panels[0].id);
  assert.equal(start.status, 200, JSON.stringify(start.data));
  assert.equal(start.data.status, 'awaiting');
  assert.equal(start.data.phase, 'restarting');
  assert.equal(updatePanelCallCount(ctx.backend), 1, '触发失败不重发');
  // 恢复探测：面板重启后恢复（新版本生效）→ 以重查版本收尾为 success
  ctx.backend.setUpdateTriggerMode('ok');
  ctx.backend.setServerStatusMode('ok', '3.12.0');
  const st = await updateStatus(ctx.service, ctx.panels[0].id);
  assert.equal(st.data.result, 'success', JSON.stringify(st.data));
  assert.equal(updatePanelCallCount(ctx.backend), 1, '全程恰一次触发');
});

test('PU-063 核心守卫：全部失败/超时路径 updatePanel 计数恒等于确认次数（=1）', async (t) => {
  // panel_failed
  {
    const ctx = await setup(t, { backendOptions: { latestVersion: '3.12.0' } });
    ctx.backend.setUpdateStatusMode('failed', 'download failed');
    await startUpdate(ctx.service, ctx.panels[0].id);
    await updateStatus(ctx.service, ctx.panels[0].id);
    await updateStatus(ctx.service, ctx.panels[0].id);
    assert.equal(updatePanelCallCount(ctx.backend), 1);
  }
  // version_unchanged（过宽限窗口后）
  {
    let nowMs = 1_700_000_000_000;
    const ctx = await setup(t, { backendOptions: { latestVersion: '3.12.0' }, now: () => nowMs });
    await startUpdate(ctx.service, ctx.panels[0].id);
    ctx.backend.setUpdateStatusMode('lost');
    ctx.backend.setServerStatusMode('ok'); // 恢复但版本未变
    nowMs += PANEL_UPDATE_MIN_WAIT_MS + 1000;
    await updateStatus(ctx.service, ctx.panels[0].id);
    await updateStatus(ctx.service, ctx.panels[0].id);
    assert.equal(updatePanelCallCount(ctx.backend), 1);
  }
  // timeout
  {
    let nowMs = 1_700_000_000_000;
    const ctx = await setup(t, { backendOptions: { latestVersion: '3.12.0' }, now: () => nowMs });
    await startUpdate(ctx.service, ctx.panels[0].id);
    nowMs += PANEL_UPDATE_TIMEOUT_MS + 1000;
    await updateStatus(ctx.service, ctx.panels[0].id);
    assert.equal(updatePanelCallCount(ctx.backend), 1);
  }
  // 触发被面板明确拒绝（弹窗就近显示）后不进入状态机
  {
    const ctx = await setup(t, { backendOptions: { latestVersion: '3.12.0' } });
    ctx.backend.setUpdateTriggerMode('panel_error');
    const start = await startUpdate(ctx.service, ctx.panels[0].id);
    assert.equal(start.status, 502);
    assert.equal(start.data.error.code, 'panel_rejected');
    assert.equal(updatePanelCallCount(ctx.backend), 1);
  }
});

/* ---------- SU-7 更新窗口同步互斥守卫（AC-05） ---------- */

async function setupSyncScenario(t) {
  const ctx = await setup(t, { panels: 2, backendOptions: { latestVersion: '3.12.0' } });
  // 预置客户端数据并同步（建立快照，供映射场景使用）
  ctx.backend.addTestInbound({
    remark: '节点A',
    port: 443,
    clients: [{ email: 'alice@example.com', subId: 'alice-sub-01' }],
  });
  for (const panel of ctx.panels) {
    const synced = await apiCall(ctx.service, 'POST', `/panels/${panel.id}/sync`, {});
    assert.equal(synced.status, 200, JSON.stringify(synced.data));
  }
  return ctx;
}

test('PU-070/074 同步全部与定时同步跳过更新中面板（零面板请求、标注、不计失败），B 正常同步', async (t) => {
  for (const reason of ['manual', 'auto']) {
    const ctx = await setupSyncScenario(t);
    await apiCall(ctx.service, 'POST', `/panels/${ctx.panels[0].id}/test`, {});
    ctx.backend.setUpdateTriggerMode('restart');
    await startUpdate(ctx.service, ctx.panels[0].id);
    const baseline = ctx.fake.state.httpCalls.length;
    const res = await apiCall(ctx.service, 'POST', '/sync', {});
    assert.equal(res.status, 200, JSON.stringify(res.data));
    assert.equal(res.data.synced, 1, `reason=${reason}`);
    assert.equal(res.data.skipped, 1);
    assert.equal(res.data.failed, 0);
    const skipped = res.data.results.find((item) => item.skipped);
    assert.equal(skipped.panelId, ctx.panels[0].id);
    assert.equal(skipped.skipReason, 'panel_updating');
    assert.ok(skipped.note.includes('面板更新中'));
    assert.equal(res.data.results.find((item) => item.panelId === ctx.panels[1].id).ok, true);
    assert.equal(updatePanelCallCount(ctx.backend), 1);
  }
});

test('PU-071 更新期间映射不判孤立、订阅不被停用（subCalls 无 enabled:false）', async (t) => {
  const ctx = await setupSyncScenario(t);
  // 建立映射
  const clients = await apiCall(ctx.service, 'GET', '/clients', undefined, { panelId: ctx.panels[0].id });
  const first = clients.data.items[0];
  const mapped = await apiCall(ctx.service, 'POST', `/clients/${ctx.panels[0].id}/${first.emailKey}/subscribe`, {});
  assert.equal(mapped.status, 200, JSON.stringify(mapped.data));
  ctx.backend.setUpdateTriggerMode('restart');
  await startUpdate(ctx.service, ctx.panels[0].id);
  const res = await apiCall(ctx.service, 'POST', '/sync', {});
  assert.equal(res.status, 200);
  const disableWrites = ctx.fake.state.subCalls.filter(
    (call) => call.method === 'update' && call.input && call.input.enabled === false,
  );
  assert.equal(disableWrites.length, 0, '不得停用订阅');
  const item = await apiCall(ctx.service, 'GET', '/clients', undefined, { panelId: ctx.panels[0].id });
  assert.equal(item.data.items[0].syncStatus, 'synced', '映射不判孤立');
});

test('PU-072 更新中对 A 的立即同步：服务层拒绝（409 panel_updating）', async (t) => {
  const ctx = await setupSyncScenario(t);
  ctx.backend.setUpdateTriggerMode('restart');
  await startUpdate(ctx.service, ctx.panels[0].id);
  const res = await apiCall(ctx.service, 'POST', `/panels/${ctx.panels[0].id}/sync`, {});
  assert.equal(res.status, 409);
  assert.equal(res.data.error.code, 'panel_updating');
});

test('PU-073 A 恢复后下一轮同步正常、不重复建订阅', async (t) => {
  const ctx = await setupSyncScenario(t);
  const clients = await apiCall(ctx.service, 'GET', '/clients', undefined, { panelId: ctx.panels[0].id });
  const first = clients.data.items[0];
  const mapped = await apiCall(ctx.service, 'POST', `/clients/${ctx.panels[0].id}/${first.emailKey}/subscribe`, {});
  assert.equal(mapped.status, 200);
  const createCountBefore = ctx.fake.state.subCalls.filter((call) => call.method === 'create').length;
  ctx.backend.setUpdateTriggerMode('restart');
  await startUpdate(ctx.service, ctx.panels[0].id);
  ctx.backend.setServerStatusMode('ok', '3.12.0'); // 重启恢复（新版本生效）
  const st = await updateStatus(ctx.service, ctx.panels[0].id);
  assert.equal(st.data.result, 'success', JSON.stringify(st.data));
  const res = await apiCall(ctx.service, 'POST', '/sync', {});
  assert.equal(res.status, 200, JSON.stringify(res.data));
  assert.equal(res.data.skipped, 0);
  const createCountAfter = ctx.fake.state.subCalls.filter((call) => call.method === 'create').length;
  assert.equal(createCountAfter, createCountBefore, '不重复建订阅');
});

/* ---------- SU-8 版本重查确认（AC-03 成功判据） ---------- */

test('PU-080 getUpdateStatus 报告成功但重查版本 ≠ 目标 → 按「版本未变化」处理', async (t) => {
  const ctx = await setup(t, { backendOptions: { latestVersion: '3.12.0' } });
  ctx.backend.setUpdateStatusMode('done');
  await startUpdate(ctx.service, ctx.panels[0].id);
  ctx.backend.setServerStatusMode('ok', '3.11.0'); // 重启恢复但版本没升上去
  ctx.backend.setUpdateStatusMode('done'); // 辅助状态「显式结束」
  // 返工 R2（SR-N06 b）：首次看到「结束」先再回探一轮（防「先报 finished、后异步重启」），第二轮才判版本
  const first = await updateStatus(ctx.service, ctx.panels[0].id);
  assert.equal(first.data.active, true, JSON.stringify(first.data));
  assert.equal(first.data.phase, 'executing');
  const st = await updateStatus(ctx.service, ctx.panels[0].id);
  assert.equal(st.data.result, 'version_unchanged', JSON.stringify(st.data));
  assert.equal(st.data.resultMessage.includes('更新成功'), false);
});

test('PU-081 getUpdateStatus 不可用 → 流程不依赖它收尾，仅以重查版本判定', async (t) => {
  const ctx = await setup(t, { backendOptions: { latestVersion: '3.12.0' } });
  ctx.backend.setUpdateStatusMode('unavailable');
  await startUpdate(ctx.service, ctx.panels[0].id);
  ctx.backend.setServerStatusMode('ok', '3.12.0'); // 重启恢复（新版本生效）
  const st = await updateStatus(ctx.service, ctx.panels[0].id);
  assert.equal(st.data.result, 'success', JSON.stringify(st.data));
});

/* ---------- 返工 R1：安全审查 ST-01/ST-02/ST-06/ST-10/ST-11/ST-12/ST-13（prep/security-threats.md） ---------- */

test('PU-R1-01（ST-01/SR-01）并发 start：服务层只放行一次，updatePanel 恰一次', async (t) => {
  const ctx = await setup(t, { backendOptions: { latestVersion: '3.12.0' } });
  const release = ctx.backend.holdUpdateTrigger(); // 挂起面板触发响应，扩大并发窗口
  const pending = [1, 2, 3].map(() => startUpdate(ctx.service, ctx.panels[0].id));
  await sleep(40); // 三个请求均已抵达服务层：第一个卡在面板闸门，其余应已被占位状态拒绝
  const meta = await apiCall(ctx.service, 'GET', '/meta');
  const entry = meta.data.panelUpdates.find((item) => item.panelId === ctx.panels[0].id);
  assert.ok(entry && entry.active, '占位状态在触发返回前已登记');
  release();
  const settled = await Promise.all(pending);
  const accepted = settled.filter((item) => item.status === 200);
  const rejected = settled.filter((item) => item.status === 409);
  assert.equal(accepted.length, 1, JSON.stringify(settled.map((item) => [item.status, item.data?.error?.code])));
  assert.equal(rejected.length, 2);
  for (const item of rejected) assert.equal(item.data.error.code, 'panel_updating');
  assert.equal(updatePanelCallCount(ctx.backend), 1, '并发/重放至多一次面板 updatePanel');
});

test('PU-R1-02（ST-01/SR-01）触发在途窗口：删除与写操作被拒；收尾后删除清理状态不留幽灵锁，其它面板可更新', async (t) => {
  const ctx = await setup(t, { panels: 2, backendOptions: { latestVersion: '3.12.0' } });
  const [a, b] = ctx.panels;
  const release = ctx.backend.holdUpdateTrigger();
  const pending = startUpdate(ctx.service, a.id);
  await sleep(40);
  // 窗口内：该面板删除/测试/同步/检查更新全部被拒；另一台面板 start 被互斥拒绝
  const del = await apiCall(ctx.service, 'DELETE', `/panels/${a.id}`);
  assert.equal(del.status, 409);
  assert.equal(del.data.error.code, 'panel_updating');
  for (const [method, url, body] of [
    ['POST', `/panels/${a.id}/test`, {}],
    ['POST', `/panels/${a.id}/sync`, {}],
    ['POST', `/panels/${a.id}/update/check`, {}],
    ['PUT', `/panels/${a.id}`, { note: 'x' }],
  ]) {
    const res = await apiCall(ctx.service, method, url, body);
    assert.equal(res.status, 409, `${method} ${url}`);
    assert.equal(res.data.error.code, 'panel_updating');
  }
  const startB = await startUpdate(ctx.service, b.id);
  assert.equal(startB.status, 409);
  assert.equal(startB.data.error.code, 'another_panel_updating');
  release();
  const started = await pending;
  assert.equal(started.status, 200, JSON.stringify(started.data));
  // 面板报告失败 → 终态（锁解除）
  ctx.backend.setUpdateStatusMode('failed', 'download failed');
  const st = await updateStatus(ctx.service, a.id);
  assert.equal(st.data.active, false);
  // 终态后删除 A：内存与 KV 记录一并清理，/meta 不再出现
  const removed = await apiCall(ctx.service, 'DELETE', `/panels/${a.id}`);
  assert.equal(removed.status, 200, JSON.stringify(removed.data));
  const meta = await apiCall(ctx.service, 'GET', '/meta');
  assert.equal((meta.data.panelUpdates || []).some((item) => item.panelId === a.id), false);
  assert.equal([...ctx.fake.state.kv.keys()].some((key) => key === `panel-update:${a.id}`), false, 'KV 记录已清理');
  // 其它面板随后可正常更新（无幽灵互斥）
  const next = await startUpdate(ctx.service, b.id);
  assert.equal(next.status, 200, JSON.stringify(next.data));
});

test('PU-R1-03（ST-10/SR-03）触发后面板可达、辅助状态丢失、版本未变：90 秒内保持 active 且不解锁', async (t) => {
  let nowMs = 1_700_000_000_000;
  const ctx = await setup(t, { backendOptions: { latestVersion: '3.12.0' }, now: () => nowMs });
  const panelId = ctx.panels[0].id;
  ctx.backend.setUpdateStatusMode('lost');
  await startUpdate(ctx.service, panelId);
  // 首轮轮询（+2.5s）：面板可达、版本未变 → 只展示进度，不终态
  nowMs += 2500;
  let st = await updateStatus(ctx.service, panelId);
  assert.equal(st.data.active, true, JSON.stringify(st.data));
  assert.equal(st.data.result, null);
  assert.equal(st.data.phase, 'executing');
  // 窗口内继续轮询：仍 active，互斥仍生效
  nowMs += 30_000;
  st = await updateStatus(ctx.service, panelId);
  assert.equal(st.data.active, true);
  const again = await startUpdate(ctx.service, panelId);
  assert.equal(again.status, 409);
  const sync = await apiCall(ctx.service, 'POST', `/panels/${panelId}/sync`, {});
  assert.equal(sync.status, 409);
  // 过最短等待：版本仍未变 → 才判 version_unchanged
  nowMs += PANEL_UPDATE_MIN_WAIT_MS;
  st = await updateStatus(ctx.service, panelId);
  assert.equal(st.data.active, false);
  assert.equal(st.data.result, 'version_unchanged', JSON.stringify(st.data));
  assert.equal(updatePanelCallCount(ctx.backend), 1);
});

test('PU-R1-04（ST-10/SR-03）触发超时进入待确认（无 runId）：面板仍在更新时不首轮判「未生效」', async (t) => {
  let nowMs = 1_700_000_000_000;
  const ctx = await setup(t, { backendOptions: { latestVersion: '3.12.0' }, now: () => nowMs });
  const panelId = ctx.panels[0].id;
  ctx.backend.setUpdateTriggerMode('timeout'); // 触发请求超时，但面板实际已开始更新
  const start = await startUpdate(ctx.service, panelId);
  assert.equal(start.data.status, 'awaiting');
  nowMs += 10_000;
  let st = await updateStatus(ctx.service, panelId);
  assert.equal(st.data.active, true, '不得首轮即判 version_unchanged');
  assert.equal(st.data.status, 'awaiting');
  assert.equal(st.data.result, null);
  // 窗口内面板完成升级 → 以重查版本判成功
  ctx.backend.setServerStatusMode('ok', '3.12.0');
  st = await updateStatus(ctx.service, panelId);
  assert.equal(st.data.result, 'success', JSON.stringify(st.data));
  assert.equal(updatePanelCallCount(ctx.backend), 1);
});

test('PU-R1-05（ST-11）面板重启后对旧 runId 返回零值对象：不判失败，走宽限收尾', async (t) => {
  let nowMs = 1_700_000_000_000;
  const ctx = await setup(t, { backendOptions: { latestVersion: '3.12.0' }, now: () => nowMs });
  const panelId = ctx.panels[0].id;
  await startUpdate(ctx.service, panelId);
  ctx.backend.setUpdateStatusMode('zero'); // Go 零值：success:false / finished:false / error:''
  nowMs += 2500;
  let st = await updateStatus(ctx.service, panelId);
  assert.equal(st.data.result, null, JSON.stringify(st.data));
  assert.equal(st.data.active, true);
  assert.equal(st.data.phase, 'executing');
  nowMs += PANEL_UPDATE_MIN_WAIT_MS + 1000;
  st = await updateStatus(ctx.service, panelId);
  assert.equal(st.data.result, 'version_unchanged', '零值对象不得被当作面板报告失败');
});

test('PU-R1-06（ST-12/SR-04）无人轮询超过 10 分钟：读时直接判 timeout、面板离线、锁释放', async (t) => {
  let nowMs = 1_700_000_000_000;
  const ctx = await setup(t, { panels: 2, backendOptions: { latestVersion: '3.12.0' }, now: () => nowMs });
  const [a, b] = ctx.panels;
  await startUpdate(ctx.service, a.id); // 用户随后关闭页面：无任何轮询
  nowMs += PANEL_UPDATE_TIMEOUT_MS + 1000;
  // 会话恢复 / 页面刷新：/meta 读路径按持久化触发时间戳直接判超时
  const meta = await apiCall(ctx.service, 'GET', '/meta');
  const entry = meta.data.panelUpdates.find((item) => item.panelId === a.id);
  assert.equal(entry.active, false, JSON.stringify(entry));
  assert.equal(entry.result, 'timeout');
  assert.equal(entry.resultMessage, '更新超时：面板尚未恢复');
  const panels = await listPanels(ctx.service);
  assert.equal(panels.find((item) => item.id === a.id).lastStatus, 'offline');
  // 锁已释放：同步不再跳过、另一台面板可更新
  const synced = await apiCall(ctx.service, 'POST', '/sync', {});
  assert.equal(synced.data.skipped, 0, JSON.stringify(synced.data));
  const startB = await startUpdate(ctx.service, b.id);
  assert.equal(startB.status, 200, JSON.stringify(startB.data));
  // 超时判定不依赖面板网络：状态查询直接返回终态，零面板请求
  const baseline = ctx.fake.state.httpCalls.length;
  const st = await updateStatus(ctx.service, a.id);
  assert.equal(st.data.result, 'timeout');
  assert.equal(ctx.fake.state.httpCalls.length - baseline, 0);
});

test('PU-R1-07（ST-12）进程重启后按持久化触发时间戳恢复：未过期继续推进收尾，已过期直接判超时', async (t) => {
  let nowMs = 1_700_000_000_000;
  const ctx = await setup(t, { panels: 2, backendOptions: { latestVersion: '3.12.0' }, now: () => nowMs });
  const [a, b] = ctx.panels;
  await startUpdate(ctx.service, a.id);
  const record = ctx.fake.state.kv.get(`panel-update:${a.id}`);
  assert.ok(record && record.status === 'running', '活动状态已持久化到插件 KV');
  const startedAt = record.startedAt;

  // 重启（未过期）：恢复为活动态，面板已恢复新版本 → 以重查版本收尾 success
  await ctx.restartService();
  let meta = await apiCall(ctx.service, 'GET', '/meta');
  let entry = meta.data.panelUpdates.find((item) => item.panelId === a.id);
  assert.equal(entry.active, true, JSON.stringify(entry));
  assert.equal(entry.startedAt, startedAt, '沿用持久化的触发时间戳');
  ctx.backend.setServerStatusMode('ok', '3.12.0');
  const st = await updateStatus(ctx.service, a.id);
  assert.equal(st.data.result, 'success', JSON.stringify(st.data));

  // 另一台：触发后关闭页面，超过 10 分钟再重启 → 直接判 timeout，无永久锁
  // （两台面板共用替身后端：A 升级后需再放出更高版本，B 的触发前重查才会放行）
  ctx.backend.setUpdateInfo({ currentVersion: '3.12.0', latestVersion: '3.13.0' });
  const startB = await startUpdate(ctx.service, b.id);
  assert.equal(startB.status, 200, JSON.stringify(startB.data));
  nowMs += PANEL_UPDATE_TIMEOUT_MS + 5000;
  await ctx.restartService();
  meta = await apiCall(ctx.service, 'GET', '/meta');
  entry = meta.data.panelUpdates.find((item) => item.panelId === b.id);
  assert.equal(entry.active, false, JSON.stringify(entry));
  assert.equal(entry.result, 'timeout');
  const panels = await listPanels(ctx.service);
  assert.equal(panels.find((item) => item.id === b.id).lastStatus, 'offline');
  const sync = await apiCall(ctx.service, 'POST', `/panels/${b.id}/sync`, {});
  assert.equal(sync.status, 200, JSON.stringify(sync.data));
});

test('PU-R1-08（ST-13/SR-05）并发状态查询合并：同一面板至多一轮在途推进，面板请求不叠加', async (t) => {
  const ctx = await setup(t, { backendOptions: { latestVersion: '3.12.0' } });
  const panelId = ctx.panels[0].id;
  ctx.backend.setUpdateStatusMode('running');
  await startUpdate(ctx.service, panelId);
  const release = ctx.backend.holdServerStatus(); // 探测挂起（模拟重启窗口连接挂起）
  const baseline = ctx.fake.state.httpCalls.length;
  const pending = Array.from({ length: 4 }, () => updateStatus(ctx.service, panelId));
  await sleep(40);
  release();
  const results = await Promise.all(pending);
  const used = ctx.fake.state.httpCalls.length - baseline;
  assert.ok(used <= 3, `4 个并发状态查询只应推进一轮（≤3 个面板请求），实际 ${used}`);
  for (const item of results) {
    assert.equal(item.status, 200);
    assert.equal(item.data.active, true);
    assert.equal(item.data.phase, results[0].data.phase, '合并后的响应一致');
  }
});

test('PU-R1-09（ST-01/SR-09）持久化键与旧版命名空间隔离：不落入 panel:/mapping: 前缀，面板列表不受影响', async (t) => {
  const ctx = await setup(t, { backendOptions: { latestVersion: '3.12.0' } });
  await startUpdate(ctx.service, ctx.panels[0].id);
  const keys = [...ctx.fake.state.kv.keys()];
  assert.ok(keys.includes(`panel-update:${ctx.panels[0].id}`));
  assert.equal(keys.some((key) => key.startsWith('panel:') && key.includes('update')), false);
  assert.equal(keys.some((key) => key.startsWith('mapping:')), false);
  const panels = await listPanels(ctx.service);
  assert.equal(panels.length, 1);
  assert.equal(Object.hasOwn(panels[0], 'runId'), false, '面板记录不混入更新状态');
});

test('PU-R1-10（ST-06/SR-06）面板自报版本串白名单：含换行/控制字符/超长归「面板获取最新版本失败」，日志不含原文', async (t) => {
  const cases = ['v3.12.0\nX-Injected: 1', 'v3.12.0\u0007', 'v' + '9'.repeat(40), 'latest; drop table'];
  for (const bad of cases) {
    const ctx = await setup(t);
    ctx.backend.setUpdateInfo({ latestVersion: bad });
    const res = await checkUpdate(ctx.service, ctx.panels[0].id);
    assert.equal(res.status, 502, JSON.stringify(res.data));
    assert.equal(res.data.error.category, 'panel_error');
    assert.equal(JSON.stringify(res.data).includes('Injected'), false);
    assert.equal(JSON.stringify(ctx.fake.state.logs).includes('Injected'), false);
  }
  // 合法形态保留，且输出去前导 v（R2：展示层统一加 v，避免「vv3.12.0」）
  const ctx = await setup(t);
  ctx.backend.setUpdateInfo({ currentVersion: 'v3.11.0', latestVersion: 'v3.12.0-beta.1' });
  const ok = await checkUpdate(ctx.service, ctx.panels[0].id);
  assert.equal(ok.data.latestVersion, '3.12.0-beta.1');
  assert.equal(ok.data.currentVersion, '3.11.0');
  assert.equal(ok.data.hasUpdate, true);
});

/* ---------- 返工 R2：测试实测缺陷①② + 安全终审 SR-N01/SR-N02/SR-N04/SR-N06（04-test / security-review） ---------- */

test('PU-R2-01（缺陷①，服务层）终态后重新检查发现新版本 → 可再次触发；每次确认恰一次 updatePanel', async (t) => {
  let nowMs = 1_700_000_000_000;
  const ctx = await setup(t, { backendOptions: { latestVersion: '3.12.0' }, now: () => nowMs });
  const panelId = ctx.panels[0].id;
  // 第一轮：面板报告失败 → 终态
  ctx.backend.setUpdateStatusMode('failed', 'download failed');
  await startUpdate(ctx.service, panelId);
  let st = await updateStatus(ctx.service, panelId);
  assert.equal(st.data.result, 'panel_failed');
  assert.equal(st.data.active, false);
  // 终态保留展示（/meta 仍可见）
  let meta = await apiCall(ctx.service, 'GET', '/meta');
  assert.equal(meta.data.panelUpdates.find((item) => item.panelId === panelId).result, 'panel_failed');
  // 服务器修复后重新检查：发现新版本（hasUpdate）→ 入口恢复（服务层允许再次触发）
  const recheck = await checkUpdate(ctx.service, panelId);
  assert.equal(recheck.data.hasUpdate, true, JSON.stringify(recheck.data));
  const second = await startUpdate(ctx.service, panelId);
  assert.equal(second.status, 200, JSON.stringify(second.data));
  assert.equal(second.data.active, true);
  assert.equal(updatePanelCallCount(ctx.backend), 2, '每次确认恰一次触发');
  // 第二轮成功收尾：版本更新
  ctx.backend.setServerStatusMode('ok', '3.12.0');
  st = await updateStatus(ctx.service, panelId);
  assert.equal(st.data.result, 'success', JSON.stringify(st.data));
  assert.equal(st.data.resultMessage, '已更新到 v3.12.0');
});

test('PU-R2-02（缺陷②）getUpdateStatus 真实形态 state:"failed"+exitCode → panel_failed 并带可读摘要（面板保持在线）', async (t) => {
  const ctx = await setup(t, { backendOptions: { latestVersion: '3.12.0' } });
  const panelId = ctx.panels[0].id;
  await startUpdate(ctx.service, panelId);
  // RE-2 真实抓取形态
  ctx.backend.setUpdateStatusObject({ runId: '1797929376695778631', state: 'failed', exitCode: 2, finishedAt: 1797929387 });
  const st = await updateStatus(ctx.service, panelId);
  assert.equal(st.data.active, false, JSON.stringify(st.data));
  assert.equal(st.data.result, 'panel_failed');
  assert.ok(st.data.resultMessage.includes('面板报告更新失败'), st.data.resultMessage);
  assert.ok(st.data.resultMessage.includes('exit code 2'), st.data.resultMessage);
  assert.ok(st.data.suggestion.includes('重新检查更新'));
  const panels = await listPanels(ctx.service);
  assert.equal(panels[0].lastStatus, 'online', '面板未重启，保持在线');
  assert.equal(panels[0].version, null, '失败终态不改写面板版本');
  assert.equal(updatePanelCallCount(ctx.backend), 1);
});

test('PU-R2-03（缺陷②）真实形态 state:"running"/"pending" → 继续轮询（保持 active、执行中），不提前终态', async (t) => {
  let nowMs = 1_700_000_000_000;
  const ctx = await setup(t, { backendOptions: { latestVersion: '3.12.0' }, now: () => nowMs });
  const panelId = ctx.panels[0].id;
  await startUpdate(ctx.service, panelId);
  ctx.backend.setUpdateStatusObject({ runId: 'r1', state: 'pending', exitCode: 0, finishedAt: 0 });
  nowMs += 2500;
  let st = await updateStatus(ctx.service, panelId);
  assert.equal(st.data.active, true);
  assert.equal(st.data.phase, 'executing');
  ctx.backend.setUpdateStatusObject({ runId: 'r1', state: 'running', exitCode: 0, finishedAt: 0 });
  // 即使已过 90 秒宽限，面板仍自报执行中 → 不判未生效、不解锁
  nowMs += PANEL_UPDATE_MIN_WAIT_MS + 60_000;
  st = await updateStatus(ctx.service, panelId);
  assert.equal(st.data.active, true, JSON.stringify(st.data));
  assert.equal(st.data.result, null);
  const again = await startUpdate(ctx.service, panelId);
  assert.equal(again.status, 409);
  // 任务完成后面板切到新版本 → success
  ctx.backend.setUpdateStatusObject({ runId: 'r1', state: 'completed', exitCode: 0, finishedAt: 1797929500 });
  ctx.backend.setServerStatusMode('ok', '3.12.0');
  st = await updateStatus(ctx.service, panelId);
  assert.equal(st.data.result, 'success', JSON.stringify(st.data));
});

test('PU-R2-04（缺陷② / SR-N06）真实形态 state:"expired"：无 exitCode 不判失败（走宽限）；带非零 exitCode 才判 panel_failed', async (t) => {
  // (a) 无 exitCode：可能是重启后记录过期的内存态残留 → 不可判，过宽限后按版本判定
  let nowMs = 1_700_000_000_000;
  let ctx = await setup(t, { backendOptions: { latestVersion: '3.12.0' }, now: () => nowMs });
  let panelId = ctx.panels[0].id;
  await startUpdate(ctx.service, panelId);
  ctx.backend.setUpdateStatusObject({ runId: 'r1', state: 'expired', finishedAt: 0 });
  nowMs += 2500;
  let st = await updateStatus(ctx.service, panelId);
  assert.equal(st.data.active, true, JSON.stringify(st.data));
  assert.equal(st.data.result, null, '不得被判为面板报告失败');
  nowMs += PANEL_UPDATE_MIN_WAIT_MS;
  st = await updateStatus(ctx.service, panelId);
  assert.equal(st.data.result, 'version_unchanged', JSON.stringify(st.data));
  // (b) 带非零 exitCode：任务确实以失败退出 → panel_failed
  ctx = await setup(t, { backendOptions: { latestVersion: '3.12.0' } });
  panelId = ctx.panels[0].id;
  await startUpdate(ctx.service, panelId);
  ctx.backend.setUpdateStatusObject({ runId: 'r2', state: 'expired', exitCode: 1, finishedAt: 1797929387 });
  st = await updateStatus(ctx.service, panelId);
  assert.equal(st.data.result, 'panel_failed', JSON.stringify(st.data));
  assert.ok(st.data.resultMessage.includes('exit code 1'));
});

test('PU-R2-05（SR-N01）/server/status 自报版本含控制字符：白名单回退路径不外泄，检查日志 meta 已收敛', async (t) => {
  const ctx = await setup(t, { backendOptions: { latestVersion: '3.12.0' } });
  const panelId = ctx.panels[0].id;
  const dirty = 'v3.11.0\nX-Injected: 1';
  ctx.backend.setPanelVersionText(dirty);
  // 测试连接：session.version 过白名单 → 不合规为 null，面板记录不写入未收敛字符串
  const tested = await apiCall(ctx.service, 'POST', `/panels/${panelId}/test`, {});
  assert.equal(tested.status, 200, JSON.stringify(tested.data));
  assert.equal(tested.data.version, null, '不合规版本串不得回显');
  // 检查更新：当前版本缺失时回退 session.version（已收敛为 null），latest 合法
  ctx.backend.setUpdateInfo({ currentVersion: '', latestVersion: '3.12.0' });
  const res = await checkUpdate(ctx.service, panelId);
  assert.equal(res.status, 200, JSON.stringify(res.data));
  assert.equal(res.data.currentVersion, null, '回退路径不得使用未过白名单的 session.version');
  assert.equal(res.data.hasUpdate, true);
  assert.equal(JSON.stringify(res.data).includes('Injected'), false);
  assert.equal(JSON.stringify(ctx.fake.state.logs).includes('Injected'), false, '日志 meta 不含原文');
  const panels = await listPanels(ctx.service);
  assert.equal(panels[0].version, null);
});

test('PU-R2-06（SR-N02）updatePanel HTTP 200 但非 JSON / 缺 success 字段：不判明确拒绝、不回滚占位，进入待确认走宽限', async (t) => {
  for (const mode of ['nonjson', 'nosuccess']) {
    let nowMs = 1_700_000_000_000;
    const ctx = await setup(t, { backendOptions: { latestVersion: '3.12.0' }, now: () => nowMs });
    const panelId = ctx.panels[0].id;
    ctx.backend.setUpdateTriggerMode(mode);
    const start = await startUpdate(ctx.service, panelId);
    assert.equal(start.status, 200, `mode=${mode}：${JSON.stringify(start.data)}`);
    assert.equal(start.data.status, 'awaiting', `mode=${mode} 不可判 → 结果待确认`);
    assert.equal(start.data.active, true, '保持锁定');
    assert.equal(updatePanelCallCount(ctx.backend), 1);
    // 锁定期间不可再次触发、不可写
    const again = await startUpdate(ctx.service, panelId);
    assert.equal(again.status, 409);
    const del = await apiCall(ctx.service, 'DELETE', `/panels/${panelId}`);
    assert.equal(del.status, 409);
    // 过宽限：面板可达、版本未变 → version_unchanged（面板在线）
    nowMs += PANEL_UPDATE_MIN_WAIT_MS + 1000;
    const st = await updateStatus(ctx.service, panelId);
    assert.equal(st.data.result, 'version_unchanged', `mode=${mode}：${JSON.stringify(st.data)}`);
    assert.equal(updatePanelCallCount(ctx.backend), 1, '全程恰一次，不自动重发');
  }
  // 对照：面板显式 success:false → 明确拒绝（panel_rejected + updateTriggered:false），占位回滚
  const ctx = await setup(t, { backendOptions: { latestVersion: '3.12.0' } });
  ctx.backend.setUpdateTriggerMode('panel_error');
  const rejected = await startUpdate(ctx.service, ctx.panels[0].id);
  assert.equal(rejected.status, 502);
  assert.equal(rejected.data.error.code, 'panel_rejected');
  assert.equal(rejected.data.error.updateTriggered, false);
  const st = await updateStatus(ctx.service, ctx.panels[0].id);
  assert.equal(st.data.known, false, '占位已回滚，无残留状态');
});

test('PU-R2-07（SR-N04 b）明确拒绝一律带 updateTriggered:false（页面据此恢复按钮，不依赖平行错误码清单）', async (t) => {
  const ctx = await setup(t, { panels: 2, backendOptions: { latestVersion: '3.12.0' } });
  const [a, b] = ctx.panels;
  // 已停用
  await apiCall(ctx.service, 'PUT', `/panels/${b.id}`, { enabled: false });
  const disabled = await startUpdate(ctx.service, b.id);
  assert.equal(disabled.data.error.updateTriggered, false);
  // 已是最新
  ctx.backend.setUpdateInfo({ latestVersion: '3.11.0' });
  const latest = await startUpdate(ctx.service, a.id);
  assert.equal(latest.status, 409);
  assert.equal(latest.data.error.code, 'no_update_available');
  assert.equal(latest.data.error.updateTriggered, false);
  assert.ok(latest.data.error.message.includes('已是最新版本 v3.11.0'));
  // 触发前重查失败（认证失败）→ 明确拒绝标记
  ctx.backend.setUpdateInfo({ latestVersion: '3.12.0', mode: 'unauthorized' });
  const auth = await startUpdate(ctx.service, a.id);
  assert.equal(auth.data.error.updateTriggered, false);
  ctx.backend.setUpdateInfo({ mode: 'ok' });
  // 互斥：本面板更新中 / 另一台更新中（先重新启用 b，避免先命中 panel_disabled）
  const enabled = await apiCall(ctx.service, 'PUT', `/panels/${b.id}`, { enabled: true });
  assert.equal(enabled.status, 200, JSON.stringify(enabled.data));
  ctx.backend.setUpdateStatusMode('running');
  await startUpdate(ctx.service, a.id);
  const self = await startUpdate(ctx.service, a.id);
  assert.equal(self.data.error.code, 'panel_updating');
  assert.equal(self.data.error.updateTriggered, false);
  const other = await startUpdate(ctx.service, b.id);
  assert.equal(other.status, 409);
  assert.equal(other.data.error.code, 'another_panel_updating');
  assert.equal(other.data.error.updateTriggered, false);
});

test('PU-R2-08（SR-N06 b）辅助状态首次报告结束 → 先再回探一轮，第二轮才判「未生效」', async (t) => {
  let nowMs = 1_700_000_000_000;
  const ctx = await setup(t, { backendOptions: { latestVersion: '3.12.0' }, now: () => nowMs });
  const panelId = ctx.panels[0].id;
  await startUpdate(ctx.service, panelId);
  ctx.backend.setServerStatusMode('ok', '3.11.0'); // 面板仍可达、版本未变
  ctx.backend.setUpdateStatusObject({ runId: 'r1', state: 'success', exitCode: 0, finishedAt: 1797929400 }); // 须在切版之后设置
  nowMs += 2500;
  const first = await updateStatus(ctx.service, panelId);
  assert.equal(first.data.active, true, '首次看到结束不立即终态');
  assert.equal(first.data.phase, 'executing');
  const second = await updateStatus(ctx.service, panelId);
  assert.equal(second.data.result, 'version_unchanged', JSON.stringify(second.data));
});

test('PU-R2-09（SR-N03）时钟回拨：startedAt 落后当前时钟 60s 以上 → 视同时间戳不可读，按过期释放锁', async (t) => {
  let nowMs = 5_000_000_000_000; // 远大于 persisted startedAt（模拟时钟被大幅回拨）
  const ctx = await setup(t, { backendOptions: { latestVersion: '3.12.0' }, now: () => nowMs });
  // 直接写入一条「来自未来」的持久化活动状态（等价于回拨前的记录）
  const panelId = ctx.panels[0].id;
  const future = new Date(nowMs + 3_600_000).toISOString();
  await ctx.fake.host.storage.kv.set(`panel-update:${panelId}`, {
    v: 1, panelId, status: 'running', phase: 'executing', runId: 'r1', targetVersion: '3.12.0',
    result: null, resultMessage: '', panelMessage: '', startedAt: future, finishedAt: null,
  });
  await ctx.restartService();
  const res = await apiCall(ctx.service, 'POST', `/panels/${panelId}/sync`, {});
  assert.equal(res.status, 200, JSON.stringify(res.data), '回拨不得造成永久锁');
  const meta = await apiCall(ctx.service, 'GET', '/meta');
  const entry = meta.data.panelUpdates.find((item) => item.panelId === panelId);
  assert.equal(entry.result, 'timeout', JSON.stringify(entry));
});

test('PU-R2-10（展示去重 v）latestVersion 真实带 v 前缀：成功文案与已最新文案不出现「vv」', async (t) => {
  const ctx = await setup(t, { backendOptions: { latestVersion: 'v3.12.0' } });
  const panelId = ctx.panels[0].id;
  const check = await checkUpdate(ctx.service, panelId);
  assert.equal(check.data.latestVersion, '3.12.0', '对外版本号规范化（无前导 v）');
  assert.equal(check.data.currentVersion, '3.11.0');
  await startUpdate(ctx.service, panelId);
  ctx.backend.setServerStatusMode('ok', '3.12.0');
  const st = await updateStatus(ctx.service, panelId);
  assert.equal(st.data.resultMessage, '已更新到 v3.12.0');
  assert.equal(st.data.resultMessage.includes('vv'), false);
  const again = await startUpdate(ctx.service, panelId);
  assert.equal(again.data.error.message.includes('vv'), false, again.data.error.message);
  assert.ok(again.data.error.message.includes('v3.12.0'));
});

/* ---------- SU-9 manifest/密钥静态（AC-08） ---------- */

test('PU-091 更新相关出站请求全部走宿主受控通道：源码无 fetch/直连/关闭 TLS 校验', async (t) => {
  const srcDir = path.resolve(import.meta.dirname, '../src');
  for (const name of fs.readdirSync(srcDir)) {
    if (!name.endsWith('.js')) continue;
    const text = fs.readFileSync(path.join(srcDir, name), 'utf8');
    assert.doesNotMatch(text, /(^|[^.\w])fetch\(/, `${name} 不得使用 fetch`);
    assert.doesNotMatch(text, /rejectUnauthorized|NODE_TLS_REJECT_UNAUTHORIZED/, `${name} 不得关闭 TLS 校验`);
    assert.doesNotMatch(text, /require\(['"]node:(http|https|net|tls)|from ['"]node:(http|https|net|tls)/, `${name} 不得引入 Node 网络模块`);
    assert.doesNotMatch(text, /(^|[^.\w])(http|https)\.request\(/, `${name} 只经 host.http.request 出站`);
  }
});

test('PU-092 更新相关响应与日志不含凭据/token', async (t) => {
  const ctx = await setup(t, { backendOptions: { latestVersion: '3.12.0' } });
  const check = await checkUpdate(ctx.service, ctx.panels[0].id);
  assertNoSecretsInValue(check.data, [API_TOKEN]);
  const start = await startUpdate(ctx.service, ctx.panels[0].id);
  assertNoSecretsInValue(start.data, [API_TOKEN]);
  const st = await updateStatus(ctx.service, ctx.panels[0].id);
  assertNoSecretsInValue(st.data, [API_TOKEN]);
  assertNoSecretsInValue(ctx.fake.state.logs, [API_TOKEN]);
});

test('PU-093 工作区 diff 仅限插件目录与任务产物/文档登记（仓库级守卫，任一插件任务期间均应通过）', async (t) => {
  const { execFileSync } = await import('node:child_process');
  const repoRoot = path.resolve(import.meta.dirname, '../../..');
  const out = execFileSync('git', ['status', '--porcelain', repoRoot], { encoding: 'utf8' });
  const outside = out
    .split('\n')
    .filter(Boolean)
    .map((line) => line.slice(3).trim())
    // 排除式白名单：只允许插件包、任务产物、仓库级文档登记三类路径，其余一律越界
    .filter((file) =>
      !file.startsWith('plugins/') &&
      !file.startsWith('.claude/pipeline/') &&
      !(file === 'AGENTS.md' || file === 'README.md' || file.startsWith('docs/'))
    );
  assert.deepEqual(outside, [], `diff 越界文件：${outside.join('、')}`);
});

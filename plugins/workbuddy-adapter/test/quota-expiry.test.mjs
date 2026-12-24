/* 分片 E（v0.3.2 积分到期）：余额解析到期字段、账号视图/落盘、签到余额同步保留与 UI 到期列表渲染。 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { createService } from '../src/service.js';
import { apiCall, createFakeHost, createFakeWorkbuddyBackend, makeAuthJson } from './helpers.mjs';
import { setupCheckin } from './checkin-fixture.mjs';

const PACKAGES = [
  {
    CapacityUnit: 'credits',
    CapacitySize: 500,
    CycleCapacityRemain: 272,
    PackageName: 'Buddy AI个人体验版',
    CycleEndTime: '2026-12-31 23:59:59',
  },
  {
    CapacityUnit: 'credits',
    CapacitySize: 5000,
    CycleCapacityRemain: 4204,
    PackageName: 'Buddy AI个人国内运营裂变包',
    CycleEndTime: '2027-03-17 10:21:51',
  },
  {
    CapacityUnit: 'credits',
    CapacitySize: 100,
    CycleCapacityRemain: 0,
    PackageName: '零余额包',
    CycleEndTime: '2026-12-01 00:00:00',
  },
];

test('EXP-01 刷新账号：账号视图与落盘 quota 保留 expiresAt 与 packages（过滤零余额，按到期升序）', async (t) => {
  const backend = createFakeWorkbuddyBackend();
  backend.setBalanceAccounts(PACKAGES);
  const fake = createFakeHost();
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'wb-exp-refresh-'));
  const service = createService({ host: fake.host, dataDir, httpRequest: (req) => backend.httpRequest(req) });
  await service.activate();
  t.after(() => {
    service.deactivate();
    fs.rmSync(dataDir, { recursive: true, force: true });
  });
  const auth = backend.auth;
  const imported = await apiCall(service, 'POST', '/accounts/import', {
    authJson: makeAuthJson({
      accessToken: auth.accessToken,
      refreshToken: auth.refreshToken,
      domain: auth.domain,
      nowMs: Date.now(),
    }),
    label: '到期账号',
    realm: 'cn',
  });
  assert.equal(imported.status, 200, JSON.stringify(imported.data));
  const id = imported.data.account.id;
  const refreshed = await apiCall(service, 'POST', `/accounts/${id}/refresh`, {});
  assert.equal(refreshed.status, 200, JSON.stringify(refreshed.data));
  const quota = refreshed.data.account.quota;
  assert.equal(quota.total, 5600);
  assert.equal(quota.remain, 4476);
  assert.equal(quota.expiresAt, '2026-12-31T15:59:59.000Z');
  assert.deepEqual(quota.packages, [
    { name: 'Buddy AI个人体验版', total: 500, remain: 272, expiresAt: '2026-12-31T15:59:59.000Z' },
    { name: 'Buddy AI个人国内运营裂变包', total: 5000, remain: 4204, expiresAt: '2027-03-17T02:21:51.000Z' },
  ]);
  const stored = service._internals.store.getAccount(id);
  assert.equal(stored.quota.expiresAt, '2026-12-31T15:59:59.000Z');
  assert.equal(stored.quota.packages.length, 2);
  const listed = await apiCall(service, 'GET', '/accounts');
  assert.deepEqual(listed.data.items[0].quota.packages, quota.packages);
  // 不落盘/不回显账号标识类字段（仅 name/total/remain/expiresAt）
  for (const item of stored.quota.packages) {
    assert.deepEqual(Object.keys(item).sort(), ['expiresAt', 'name', 'remain', 'total']);
  }
});

test('EXP-02 签到余额同步同样更新到期明细（不只 remain/total）', async (t) => {
  const ctx = await setupCheckin(t, { prefix: 'wb-exp-ck-', accounts: [{ label: '到期签到号', token: 'ck-tok-exp' }] });
  const list = await ctx.api('GET', '/accounts');
  const id = list.data.items[0].id;
  ctx.backend.setScripts('ck-tok-exp', { balance: { accounts: PACKAGES } });
  const res = await ctx.api('POST', `/accounts/${id}/checkin`, {});
  assert.equal(res.status, 200, JSON.stringify(res.data));
  assert.equal(res.data.checkin.status, 'success');
  assert.equal(res.data.account.quota.remain, 4476);
  assert.equal(res.data.account.quota.expiresAt, '2026-12-31T15:59:59.000Z');
  assert.equal(res.data.account.quota.packages.length, 2);
  const raw = ctx.rawAccount(id);
  assert.equal(raw.quota.expiresAt, '2026-12-31T15:59:59.000Z');
  assert.deepEqual(raw.quota.packages.map((item) => item.name), ['Buddy AI个人体验版', 'Buddy AI个人国内运营裂变包']);
});

test('EXP-03 UI：顶部最近到期积分卡片 + 账号行仅显示最近到期积分（悬停完整明细，北京时间）', () => {
  const root = path.resolve(import.meta.dirname, '..');
  const js = fs.readFileSync(path.join(root, 'ui/app.js'), 'utf8');
  const css = fs.readFileSync(path.join(root, 'ui/styles.css'), 'utf8');
  const readme = fs.readFileSync(path.join(root, 'README.md'), 'utf8');
  const manifest = JSON.parse(fs.readFileSync(path.join(root, 'plugin.json'), 'utf8'));
  assert.equal(manifest.version, '0.3.10');
  assert.ok(js.includes('function quotaExpiryGroups(quota)'), '按到期日归组函数');
  assert.ok(js.includes('function quotaExpirySummary(quota)'), '账号行到期摘要函数');
  assert.ok(js.includes('function poolExpirySummary(accounts)'), '全池到期汇总函数');
  assert.ok(js.includes('return { text: `最近到期 ${day} · ${formatNumber(remain)} 积分`, title };'), '账号行只显示最近到期日与积分');
  assert.ok(js.includes("statCard('最近到期积分', poolExpiry.value, poolExpiry.hint, poolExpiry.title)"), '顶部统计新增最近到期积分卡片');
  assert.ok(js.includes('hint: `${day} 到期`'), '卡片提示到期日');
  assert.ok(js.includes("els.stats.replaceChildren(...[0, 1, 2, 3, 4].map("), '骨架 5 张卡片');
  assert.ok(css.includes('grid-template-columns: repeat(5, minmax(0, 1fr));'), '桌面统计网格 5 列');
  assert.ok(js.includes("const beijingDateTime = new Intl.DateTimeFormat('zh-CN', {"), '北京时间格式化');
  assert.ok(js.includes("timeZone: 'Asia/Shanghai'"));
  assert.ok(js.includes("item.name || '积分包'"), '积分包名称回退');
  assert.ok(js.includes('const quotaExpiry = quotaExpirySummary(account.quota);'), '账号行计算到期摘要');
  assert.ok(js.includes("class: 'cell-sub quota-expiry', title: quotaExpiry.title || undefined, text: quotaExpiry.text"), '渲染到期行与悬停明细');
  assert.ok(js.includes('最近到期'), '最近到期文案');
  assert.ok(readme.includes('升级提示（0.3.4）'));
  assert.ok(readme.includes('升级提示（0.3.2）'));
  assert.ok(readme.includes('积分到期（v0.3.2）'));
});

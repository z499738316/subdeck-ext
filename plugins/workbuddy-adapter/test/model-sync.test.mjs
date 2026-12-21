/* v0.2.1 资源同步辅助（AC-06）：GET /models-sync 并集接口 + model-diff 纯函数 + 粘贴解析。
 * 全部经真实 createService + apiCall；差异计算直接 import 纯函数（零外网、零真实账号）。
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { apiCall, assertNoSecretsInValue, createFakeHost, makeAuthJson } from './helpers.mjs';
import { createService } from '../src/service.js';
import { computeModelDiff, parseResourceLines, unionModelIds } from '../src/model-diff.js';

const CLOCK_START = 1_700_000_000_000;

async function setupService(t, { config = {} } = {}) {
  const fake = createFakeHost({ config });
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'wb-msync-'));
  const clock = { value: CLOCK_START, now: () => clock.value };
  const service = createService({ host: fake.host, dataDir, now: clock.now });
  await service.activate();
  t.after(() => {
    service.deactivate();
    fs.rmSync(dataDir, { recursive: true, force: true });
  });
  /** 直写账号记录（模型/状态组合），避开刷新接口的 token 校验 */
  const seedAccount = async (overrides = {}) => {
    const res = await apiCall(service, 'POST', '/accounts/import', {
      authJson: makeAuthJson({ nowMs: clock.value }),
      label: overrides.label || '测试账号',
      realm: overrides.realm || 'cn',
    });
    assert.equal(res.status, 200, JSON.stringify(res.data));
    const id = res.data.account.id;
    if (Object.keys(overrides).length) {
      await service._internals.store.mutateAccount(id, () => overrides.patch || {});
    }
    return id;
  };
  return { service, fake, dataDir, clock, seedAccount };
}

test('KSYNC-01 并集接口：known=所有未删除账号模型并集（含停用/过期/冷却）；available=可用账号支持模型；去重排序', async (t) => {
  const ctx = await setupService(t);
  const imported = await apiCall(ctx.service, 'POST', '/accounts/import', {
    authJson: makeAuthJson({ nowMs: ctx.clock.value }),
    label: 'A',
    realm: 'cn',
  });
  const a = imported.data.account.id;
  const imported2 = await apiCall(ctx.service, 'POST', '/accounts/import', {
    authJson: makeAuthJson({ nowMs: ctx.clock.value, accessToken: 'msync-token-b', uid: 'msync-uid-b' }),
    label: 'B',
    realm: 'cn',
  });
  const b = imported2.data.account.id;
  await ctx.service._internals.store.mutateAccounts((all) => {
    all[a].models = [{ id: 'm1' }, { id: 'm2' }, { id: 'm2' }];
    all[a].quota = { total: 100, remain: 50, updatedAt: null };
    all[b].models = [{ id: 'm2' }, 'm3'];
    all[b].quota = { total: 100, remain: 50, updatedAt: null };
    return { changed: true, value: null };
  });
  const res = await apiCall(ctx.service, 'GET', '/models-sync');
  assert.equal(res.status, 200, JSON.stringify(res.data));
  assert.deepEqual(res.data.known, ['m1', 'm2', 'm3'], '并集去重 + localeCompare 排序');
  assert.deepEqual(res.data.available, ['m1', 'm2', 'm3']);
  // 停用账号模型仍进 known（R2 口径：所有未删除账号并集），不进 available
  await ctx.service._internals.store.mutateAccounts((all) => {
    all[b].enabled = false;
    all[b].models = [{ id: 'm4' }];
    return { changed: true, value: null };
  });
  const after = await apiCall(ctx.service, 'GET', '/models-sync');
  assert.deepEqual(after.data.known, ['m1', 'm2', 'm4'], '停用账号模型仍在已知全集');
  assert.deepEqual(after.data.available, ['m1', 'm2'], '停用账号模型不在可用清单');
});

test('KSYNC-02 空池：两组皆空 200（结构可区分空态）', async (t) => {
  const ctx = await setupService(t);
  const res = await apiCall(ctx.service, 'GET', '/models-sync');
  assert.equal(res.status, 200);
  assert.deepEqual(res.data, { known: [], available: [] });
});

test('KSYNC-03 响应脱敏：只含模型 ID，不含账号 id/label/uid/token/凭据', async (t) => {
  const ctx = await setupService(t);
  const imported = await apiCall(ctx.service, 'POST', '/accounts/import', {
    authJson: makeAuthJson({ nowMs: ctx.clock.value, accessToken: 'msync-secret-token', uid: 'msync-uid-1' }),
    label: '秘密账号',
    realm: 'cn',
  });
  await ctx.service._internals.store.mutateAccount(imported.data.account.id, () => ({ models: [{ id: 'm1' }] }));
  const res = await apiCall(ctx.service, 'GET', '/models-sync');
  assert.equal(res.status, 200);
  assertNoSecretsInValue(res.data, ['msync-secret-token', 'msync-uid-1', '秘密账号', imported.data.account.id, 'authCipher', 'accessToken']);
  for (const key of Object.keys(res.data)) assert.ok(['known', 'available'].includes(key));
});

test('KSYNC-04 差异纯函数：占位值归多余、缺失/一致/重复行/空白行/JSON 数组/超长截断', () => {
  // 基础差异
  const diff = computeModelDiff(['m1', 'm2', 'm3'], parseResourceLines('m2\nm3\nworkbuddy-auto\n').ids);
  assert.deepEqual(diff.missing, ['m1']);
  assert.deepEqual(diff.extra, ['workbuddy-auto'], '占位值（资源有、并集无）归多余');
  assert.deepEqual(diff.common, ['m2', 'm3']);
  // 一致
  const same = computeModelDiff(['a', 'b'], parseResourceLines('b\na\n').ids);
  assert.deepEqual(same.missing, []);
  assert.deepEqual(same.extra, []);
  assert.deepEqual(same.common, ['a', 'b']);
  // 重复行与空白行
  const dup = parseResourceLines('a\n\n  a  \nb\n\n');
  assert.deepEqual(dup.ids, ['a', 'b']);
  // JSON 数组（字符串或 model 字段）
  const json = parseResourceLines('["x", {"model": "y"}, {"id": "z"}]');
  assert.deepEqual(json.ids, ['x', 'y', 'z']);
  // 引号与逗号清洗
  const quoted = parseResourceLines('"q1",\n\'q2\'\n');
  assert.deepEqual(quoted.ids, ['q1', 'q2']);
  // 行长上限：>128 字符丢弃
  const long = 'l'.repeat(129);
  const capped = parseResourceLines(`${long}\nok`);
  assert.deepEqual(capped.ids, ['ok']);
  // 行数上限：>2000 行截断
  const many = parseResourceLines(Array.from({ length: 2001 }, (_, i) => `m${i}`).join('\n'));
  assert.equal(many.truncated, true);
  assert.equal(many.ids.length, 2000);
  // unionModelIds 兼容对象/字符串/坏值
  assert.deepEqual(unionModelIds([{ models: [{ id: 'b' }, 'a'] }, null, { models: 'x' }, { models: [] }]), ['a', 'b']);
});

test('KSYNC-05/06 UI 入口与提示（静态断言）；粘贴内容不发送、不写日志', async (t) => {
  const fsMod = await import('node:fs');
  const js = fsMod.readFileSync(new URL('../ui/app.js', import.meta.url), 'utf8');
  for (const needle of [
    '同步到 Subdeck 资源',
    '收起',
    '资源写入走 Subdeck 管理页，插件不直接改资源。',
    '资源指向本入口不在 Subdeck 网关契约支持范围内，反向代理或升级变更后需复查。',
    '从上游获取模型',
    '已知模型全集',
    '当前可用模型',
    '复制当前可用',
    '复制已知全集',
    '另有 ',
    ' 个已知模型当前无可用账号，未包含在清单中。',
    '资源当前模型行（可选）',
    '只在本页比较，不会保存',
    '粘贴 Subdeck 资源里现有的上游模型名，每行一个',
    '与资源对比：缺失 ',
    '与资源当前模型行一致',
    '多余（资源里有、账号池没有，如占位值）',
    '账号池为空，暂无模型；资源测试会返回 404 / 503',
    '已复制模型清单（',
    'parseResourceLines',
    'computeModelDiff',
  ]) {
    assert.ok(js.includes(needle), `app.js 缺少 ${needle}`);
  }
  // 粘贴区只走前端计算：差异计算经 model-diff import，不经 api()；state.resourceInput 不出现在任何 api() 调用中
  assert.doesNotMatch(js, /api\((['"`])[^'"`]*resourceInput/);
  assert.doesNotMatch(js, /resourceModels\s*=\s*parseResourceLines/);
  // models-sync 是唯一新增 api 调用（GET），POST 只允许既有路径（keys/accounts/bindings）
  // v0.2.4 每日签到：白名单追加签到接口（POST /checkin/run；单账号签到走既有 /accounts 前缀）
  const posts = [...js.matchAll(/api\(\s*(['"`])POST\1\s*,\s*([`'"])([^'"`]+)\2/g)].map((m) => m[3]);
  for (const p of posts) {
    assert.match(p, /^(\/accounts|\/keys|\/bindings|\/checkin\/run$)/, `POST 只允许既有管理路径：${p}`);
  }
  // 签到触发类接口一律 POST/PUT：UI 不得以 GET / DELETE / PATCH 调用 /checkin
  assert.doesNotMatch(js, /api\(\s*(['"`])(GET|DELETE|PATCH)\1\s*,\s*[`'"]\/checkin/, '签到触发类接口不提供 GET / DELETE 调用');
});

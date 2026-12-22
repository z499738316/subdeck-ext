/* 重置卡区展示与可用性（AC-10：T-42～T-49）+ A-15 可用性判定 / A-19 时间串（单测 + 集成）。
 * 全部走替身上游，不访问外网；假卡记录全部用合成值（security T-27-3）。
 */
import assert from 'node:assert/strict';
import test from 'node:test';
import {
  expireDisplayText,
  isCardAvailable,
  lastUsedTextOf,
  parseResetTimestamp,
  selectAvailableCards,
  validGrantType,
  validRecordId,
} from '../src/reset.js';
import { GRANT_TYPES, RESET_GROUPS, EXPIRING_SOON_MS } from '../src/constants.js';
import {
  FAKE_ORGANIZATION_ID,
  FAKE_PROJECT_ID,
  jsonResponse,
  refresh,
  resetBody,
} from './helpers.mjs';

const NOW = Date.UTC(2026, 11, 22, 8, 0, 0); // 上海 2026-12-22 16:00
const OFFSET = 8 * 3600_000;
const HOUR = 3_600_000;
const DAY = 86_400_000;

/* ---------- 单测：A-15 可用性判定（T-43） ---------- */

test('T-43 A-15 可用性判定：available 严格 === true；recordId / grantType 可识别；expireTime 可解析未过期', () => {
  const card = { recordId: 990001, grantType: 'GLOBAL', expireTime: '2026-12-30 12:00:00', available: true };
  assert.equal(isCardAvailable(card, NOW, OFFSET), true);
  // available 非严格 true（'true'、1）→ 不可用
  assert.equal(isCardAvailable({ ...card, available: 'true' }, NOW, OFFSET), false);
  assert.equal(isCardAvailable({ ...card, available: 1 }, NOW, OFFSET), false);
  assert.equal(isCardAvailable({ ...card, available: undefined }, NOW, OFFSET), false);
  // recordId 不可识别（负数 / 非安全整数 / 空串 / 非数字串 / 对象）
  for (const bad of [-1, 1.5, 2 ** 53, '', '990001abc', null, {}, '0x10']) {
    assert.equal(isCardAvailable({ ...card, recordId: bad }, NOW, OFFSET), false, `recordId ${JSON.stringify(bad)}`);
  }
  // recordId：number 安全整数 ≥0 或字符串 ^\d{1,18}$（返回原类型）
  assert.equal(validRecordId(990001), 990001);
  assert.equal(validRecordId('0099001'), '0099001');
  assert.equal(validRecordId('9'.repeat(18)), '9'.repeat(18));
  assert.equal(validRecordId('9'.repeat(19)), null);
  assert.equal(validRecordId(0), 0);
  // grantType 必须命中已知值表（首版只含 GLOBAL）；未知 → 不可识别
  assert.deepEqual(GRANT_TYPES, ['GLOBAL']);
  assert.equal(validGrantType('GLOBAL'), 'GLOBAL');
  assert.equal(validGrantType('global'), null); // 不做大小写模糊
  assert.equal(validGrantType('UNKNOWN_TYPE'), null);
  assert.equal(validGrantType(123), null);
  assert.equal(isCardAvailable({ ...card, grantType: 'MYSTERY' }, NOW, OFFSET), false);
  // expireTime 不可解析 → 不可用
  assert.equal(isCardAvailable({ ...card, expireTime: '2026-12-30' }, NOW, OFFSET), false);
  assert.equal(isCardAvailable({ ...card, expireTime: '2027-13-30 12:00:00' }, NOW, OFFSET), false); // 13 月
  assert.equal(isCardAvailable({ ...card, expireTime: '2027-02-30 12:00:00' }, NOW, OFFSET), false); // 2 月 30 日
  assert.equal(isCardAvailable({ ...card, expireTime: 12345 }, NOW, OFFSET), false);
  assert.equal(isCardAvailable({ ...card, expireTime: '2026-12-22 15:59:59' }, NOW, OFFSET), false); // 已过期（上海 23:59 前一刻）
  assert.equal(isCardAvailable(null, NOW, OFFSET), false);
  assert.equal(isCardAvailable([card], NOW, OFFSET), false);
});

test('T-43 最早过期选卡（先过期先用）：≥2 张有效期不同 → 唯一确定；不可用卡不参与', () => {
  const early = { recordId: 990001, grantType: 'GLOBAL', expireTime: '2026-12-23 12:00:00', available: true };
  const late = { recordId: 990002, grantType: 'GLOBAL', expireTime: '2027-01-15 23:59:59', available: true };
  const dead = { recordId: 990003, grantType: 'GLOBAL', expireTime: '2026-12-22 10:00:00', available: true }; // 已过期
  const off = { recordId: 990004, grantType: 'GLOBAL', expireTime: '2026-12-23 00:00:00', available: false };
  const unknown = { recordId: 990005, grantType: 'MYSTERY', expireTime: '2026-12-23 00:00:00', available: true };
  const { cards, selected } = selectAvailableCards([late, off, unknown, dead, early], NOW, OFFSET);
  assert.equal(cards.length, 2);
  assert.equal(selected.recordId, 990001); // 最早过期的可用卡
  // 并列过期时间：取列表靠前者（选择唯一且确定）
  const tie = { recordId: 990006, grantType: 'GLOBAL', expireTime: '2026-12-23 12:00:00', available: true };
  assert.equal(selectAvailableCards([early, tie], NOW, OFFSET).selected.recordId, 990001);
  assert.equal(selectAvailableCards([tie, early], NOW, OFFSET).selected.recordId, 990006);
  // 全不可用 → selected null
  assert.equal(selectAvailableCards([dead, off, unknown], NOW, OFFSET).selected, null);
  assert.deepEqual(selectAvailableCards('not-array', NOW, OFFSET).cards, []);
  assert.deepEqual(selectAvailableCards(null, NOW, OFFSET).cards, []);
  // 投影最小集（AC-18-2）：只含 recordId / grantType / expireTime / expireAt
  assert.deepEqual(Object.keys(selected).sort(), ['expireAt', 'expireTime', 'grantType', 'recordId']);
});

test('T-47/T-49 A-19 时间串解析：严格形状 + 日历有效回转；MM-DD HH:mm 截取原值；上次使用缺失 → null、形状不符 → —', () => {
  assert.equal(parseResetTimestamp('2026-12-23 12:00:00', OFFSET), Date.UTC(2026, 11, 23, 4, 0, 0));
  assert.equal(parseResetTimestamp('2026-13-01 00:00:00', OFFSET), null); // 13 月
  assert.equal(parseResetTimestamp('2026-02-30 00:00:00', OFFSET), null); // 2 月 30 日
  assert.equal(parseResetTimestamp('2026-12-23 24:00:00', OFFSET), null); // 24 时
  assert.equal(parseResetTimestamp('2026-12-23T12:00:00', OFFSET), null); // ISO 形态不猜
  assert.equal(parseResetTimestamp('2026-12-23 12:00', OFFSET), null);
  assert.equal(parseResetTimestamp(12345, OFFSET), null);
  assert.equal(parseResetTimestamp(null, OFFSET), null);
  assert.equal(expireDisplayText('2026-12-23 12:00:00'), '12-23 12:00');
  assert.equal(expireDisplayText('2026-12-23 12:00'), null);
  // lastUsedTextOf：缺失（undefined/null/空串）→ null（页面「尚未使用过」）；形状不符 → '—'
  assert.equal(lastUsedTextOf(undefined), null);
  assert.equal(lastUsedTextOf(null), null);
  assert.equal(lastUsedTextOf(''), null);
  assert.equal(lastUsedTextOf('2026-06-01 10:00:00'), '2026-06-01 10:00:00'); // 原值不换算
  assert.equal(lastUsedTextOf('2026-12-22'), '—');
  assert.equal(lastUsedTextOf(123), '—');
});

/* ---------- 集成：重置卡区展示（T-42 / T-44 / T-45 / T-48 / T-49） ---------- */

/** 简写：构造已激活 harness。 */
async function harnessWith(backendOptions, startMs = NOW) {
  const { createHarness } = await import('./helpers.mjs');
  const harness = createHarness({ startMs, backend: backendOptions });
  await harness.service.activate();
  return harness;
}

test('T-42 仅一组有卡：另一组 0 张可用 + 「暂无可用重置卡」，时间行缺失 → 尚未使用过；组定义与窗口对应固定', async () => {
  const harness = await harnessWith({
    resetList: jsonResponse(resetBody({
      week: [{ recordId: 990020, grantType: 'GLOBAL', expireTime: '2027-01-15 23:59:59', available: true }],
      lastWeekResetTime: '2026-06-01 10:00:00',
    })),
  });
  const { data } = await refresh(harness.service);
  const reset = data.summary.blocks.reset;
  const [five, week] = reset.groups;
  assert.equal(five.available, 0);
  assert.equal(five.nextExpire, null);
  assert.equal(five.lastUsedText, null); // 缺失 → 页面「尚未使用过」
  assert.equal(five.use.enabled, false);
  assert.equal(five.use.reason, '暂无可用重置卡');
  assert.equal(week.available, 1);
  assert.equal(week.lastUsedText, '2026-06-01 10:00:00'); // 原值显示（A-19）
  // 组定义与窗口对应固定（AC-10-4）：FIVE_HOUR ↔ 5h 额度卡、WEEK ↔ week 额度卡
  assert.deepEqual(RESET_GROUPS.map((group) => [group.resetType, group.window]), [['FIVE_HOUR', '5h'], ['WEEK', 'week']]);
  harness.service.deactivate();
});

test('T-44 「即将过期」判定：距过期 ≤24h → expiringSoon true；>24h → false（文字徽标由页面渲染）', async () => {
  const soon = '2026-12-23 10:00:00'; // 上海 12-23 10:00 − 12-22 16:00 = 18h
  const far = '2026-12-25 12:00:00'; // 2 天 20h
  assert.ok(EXPIRING_SOON_MS === 24 * 3600_000);
  const harness = await harnessWith({
    resetList: jsonResponse(resetBody({
      five: [
        { recordId: 990001, grantType: 'GLOBAL', expireTime: far, available: true },
        { recordId: 990002, grantType: 'GLOBAL', expireTime: soon, available: true },
      ],
    })),
  });
  const { data } = await refresh(harness.service);
  const five = data.summary.blocks.reset.groups[0];
  assert.equal(five.available, 2);
  assert.equal(five.nextExpire.text, '12-23 10:00'); // 取最早过期者
  assert.equal(five.nextExpire.expiringSoon, true);
  harness.service.deactivate();
  const noneSoon = await harnessWith({
    resetList: jsonResponse(resetBody({
      five: [{ recordId: 990003, grantType: 'GLOBAL', expireTime: far, available: true }],
    })),
  });
  const second = await refresh(noneSoon.service);
  assert.equal(second.data.summary.blocks.reset.groups[0].nextExpire.expiringSoon, false);
  noneSoon.service.deactivate();
});

test('T-45 启用条件矩阵：对应窗口已用 = 0 → 「当前{5 小时|周}额度未使用，无需重置」；窗口对应固定', async () => {
  // 5h 已用 12.7% > 0、周已用 40% > 0（默认 fixture）——把 5h 改为 0 已用 → 5h 按钮禁用、周按钮启用
  const harness = await harnessWith({
    quota: jsonResponse({ data: { level: 'pro', limits: [
      { type: 'TOKENS_LIMIT', unit: 3, percentage: 0, number: 0, nextResetTime: NOW + 2 * HOUR },
      { type: 'TOKENS_LIMIT', unit: 6, percentage: 40, number: 40_000_000, nextResetTime: NOW + 3 * DAY },
    ] } }),
    resetList: jsonResponse(resetBody({
      five: [{ recordId: 990001, grantType: 'GLOBAL', expireTime: '2026-12-30 12:00:00', available: true }],
      week: [{ recordId: 990020, grantType: 'GLOBAL', expireTime: '2027-01-15 23:59:59', available: true }],
    })),
  });
  const { data } = await refresh(harness.service);
  const [five, week] = data.summary.blocks.reset.groups;
  assert.equal(five.use.enabled, false);
  assert.equal(five.use.reason, '当前5 小时额度未使用，无需重置'); // 逐字（模板不加空格，裁决 4）
  assert.equal(week.use.enabled, true);
  harness.service.deactivate();
  // 反向：周已用 0 → 周禁用（5h 已用 12.7% 且有卡 → 启用）
  const other = await harnessWith({
    quota: jsonResponse({ data: { level: 'pro', limits: [
      { type: 'TOKENS_LIMIT', unit: 3, percentage: 12.7, number: 1_200_000, nextResetTime: NOW + 2 * HOUR },
      { type: 'TOKENS_LIMIT', unit: 6, percentage: 0, number: 0, nextResetTime: NOW + 3 * DAY },
    ] } }),
    resetList: jsonResponse(resetBody({
      five: [{ recordId: 990001, grantType: 'GLOBAL', expireTime: '2026-12-30 12:00:00', available: true }],
      week: [{ recordId: 990020, grantType: 'GLOBAL', expireTime: '2027-01-15 23:59:59', available: true }],
    })),
  });
  const second = await refresh(other.service);
  const [five2, week2] = second.data.summary.blocks.reset.groups;
  assert.equal(five2.use.enabled, true);
  assert.equal(week2.use.enabled, false);
  assert.equal(week2.use.reason, '当前周额度未使用，无需重置'); // 逐字
  other.service.deactivate();
});

test('T-48 两组均无可用卡（含空数组）：每组 0 张 + 「暂无可用重置卡」，不留空卡片', async () => {
  const harness = await harnessWith({
    resetList: jsonResponse(resetBody({ five: [], week: [] })),
  });
  const { data } = await refresh(harness.service);
  const reset = data.summary.blocks.reset;
  assert.equal(reset.state, 'ok');
  for (const group of reset.groups) {
    assert.equal(group.available, 0);
    assert.equal(group.nextExpire, null);
    assert.equal(group.card, null);
    assert.equal(group.use.enabled, false);
    assert.equal(group.use.reason, '暂无可用重置卡');
  }
  harness.service.deactivate();
  // available=false / 已过期 / 未知 grantType 的记录不计数、不显示
  const dirty = await harnessWith({
    resetList: jsonResponse(resetBody({
      five: [
        { recordId: 990010, grantType: 'GLOBAL', expireTime: '2026-12-23 10:00:00', available: false },
        { recordId: 990011, grantType: 'GLOBAL', expireTime: '2026-12-22 10:00:00', available: true }, // 已过期
        { recordId: 990012, grantType: 'MYSTERY', expireTime: '2026-12-23 10:00:00', available: true },
        { recordId: 990013, grantType: 'GLOBAL', expireTime: 'not-a-date', available: true },
        { grantType: 'GLOBAL', expireTime: '2026-12-23 10:00:00', available: true }, // 缺 recordId
      ],
    })),
  });
  const second = await refresh(dirty.service);
  assert.equal(second.data.summary.blocks.reset.groups[0].available, 0);
  assert.equal(second.data.summary.blocks.reset.groups[0].card, null);
  dirty.service.deactivate();
});

test('T-49 局部字段异常：fiveHourResets 非数组 / weekResets 缺失 / 缺 lastWeekResetTime / 组织与项目标识字段 → 对应项按空处理、不崩溃', async () => {
  const harness = await harnessWith({
    resetList: jsonResponse({
      code: 200,
      data: {
        targetType: 'PERSONAL',
        fiveHourResets: 'not-an-array',
        lastFiveHourResetTime: '2026-12-22 08:00:00',
        // weekResets 缺失；lastWeekResetTime 缺失
        customerId: 'fake-cx',
        organizationId: FAKE_ORGANIZATION_ID,
        projectId: FAKE_PROJECT_ID,
        unknownField: { nested: 'leak?' },
      },
    }),
  });
  const { data } = await refresh(harness.service);
  const reset = data.summary.blocks.reset;
  assert.equal(reset.state, 'ok'); // 本区其余内容正常
  assert.equal(reset.groups[0].available, 0); // 非数组 → 空
  assert.equal(reset.groups[1].available, 0); // 缺失 → 空
  assert.equal(reset.groups[0].lastUsedText, '2026-12-22 08:00:00');
  assert.equal(reset.groups[1].lastUsedText, null);
  // 一切未知字段与账号标识不进返回体（AC-18-2 / T-93）
  const serialized = JSON.stringify(data);
  for (const forbidden of ['customerId', 'organizationId', 'projectId', 'unknownField', FAKE_ORGANIZATION_ID, FAKE_PROJECT_ID, 'nested']) {
    assert.equal(serialized.includes(forbidden), false, `返回体泄漏上游字段：${forbidden}`);
  }
  harness.service.deactivate();
});

test('T-47 形状不符的时间串：上次使用 → 「—」（后端 lastUsedText）；expireTime 形状不符 → 卡不可用、不计数', async () => {
  const harness = await harnessWith({
    resetList: jsonResponse(resetBody({
      five: [{ recordId: 990001, grantType: 'GLOBAL', expireTime: '2026-12-23 12:00:00', available: true }],
      week: [{ recordId: 990020, grantType: 'GLOBAL', expireTime: '12/25/2026', available: true }],
      lastFiveHourResetTime: 'not-a-time',
      lastWeekResetTime: { object: true },
    })),
  });
  const { data } = await refresh(harness.service);
  const [five, week] = data.summary.blocks.reset.groups;
  assert.equal(five.lastUsedText, '—'); // 形状不符 → 「—」
  assert.equal(five.available, 1); // expireTime 合法的卡照常
  assert.equal(week.available, 0); // expireTime 形状不符 → 不可用、不计数
  assert.equal(week.lastUsedText, '—');
  harness.service.deactivate();
});

/* 用量明细（AC-13：T-68～T-73 + AC-14：T-75～T-77 集成部分）：数值直取、数组求和与占比、名称回退链、
 * 分桶（A-21 横轴推算 + PEAK 归一化）、MODEL/MCP 半区独立降级。峰谷说明静态 needle 见本文件末（T-74）。
 * 返工 R1：比率 value 与 trend 的真实口径为 0–1（04-test §4-④），按整响应证据自适应归一到 0–100（T-68 + R1 边界用例）。
 * 全部走替身上游，不访问外网。
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import {
  isFractionRatioDomain,
  normalizeRatioValue,
  normalizeUsageDetailResponse,
  trendOf,
} from '../src/normalize.js';
import { jsonResponse, refresh, usageDetailBody } from './helpers.mjs';

const NOW = Date.UTC(2026, 11, 22, 8, 0, 0); // 上海 2026-12-22 16:00
const OFFSET = 8 * 3600_000;
const DAY = 86_400_000;

function shanghaiDayStart(nowMs, daysBack) {
  const shifted = new Date(nowMs + OFFSET);
  return Date.UTC(shifted.getUTCFullYear(), shifted.getUTCMonth(), shifted.getUTCDate()) - OFFSET - daysBack * DAY;
}

const START3 = shanghaiDayStart(NOW, 2); // 2026-12-20 00:00 上海

async function harnessWith(backend, config) {
  const { createHarness, FAKE_KEY } = await import('./helpers.mjs');
  const harness = createHarness({ startMs: NOW, backend, ...(config ? { config: { apiKey: FAKE_KEY, ...config } } : {}) });
  await harness.service.activate();
  return harness;
}

/** 纯归一化入口：给定 summary → metrics 映射（不经 service）。summary 整体替换（不与默认 fixture 合并，避免残留样本提供量纲证据）。 */
function metricsOfSummary(summary) {
  const block = normalizeUsageDetailResponse(
    { code: 200, data: { granularity: 'HOUR', summary } },
    { usageType: 'MODEL', region: 'cn' },
  );
  return Object.fromEntries(block.metrics.map((metric) => [metric.key, metric]));
}

test('T-68 4 个指标：计数类 value 原值直取（字符串数值一次严格转换，不自算）；比率 value 与 trend 按真实 0–1 量纲归一为 0–100（R1）', async () => {
  // 默认 fixture = 真实形状：cacheHitRate '0.9768' / offPeakUsageRate '0.8570'；trend '0.7747' / '-0.1062' / '0.0086' / '-0.0011'
  const harness = await harnessWith({});
  const { data } = await refresh(harness.service);
  const model = data.summary.blocks.detailModel;
  assert.equal(model.state, 'ok');
  assert.equal(model.granularity, 'HOUR');
  const metrics = Object.fromEntries(model.metrics.map((metric) => [metric.key, metric]));
  assert.equal(metrics.totalTokens.value, 2_410_000_000); // '2410000000' → 数字（计数类不换算）
  assert.deepEqual(metrics.totalTokens.trend, { direction: 'up', percent: 77.5 }); // '0.7747' ×100 = 77.47 → 77.5
  assert.equal(metrics.averageDailyTokens.value, 803_000_000);
  assert.deepEqual(metrics.averageDailyTokens.trend, { direction: 'down', percent: 10.6 }); // '-0.1062' → -10.6（符号保留在 direction）
  assert.equal(metrics.cacheHitRate.value, 97.7); // '0.9768' → 97.68 → 97.7（旧实现误显 1.0%）
  assert.deepEqual(metrics.cacheHitRate.trend, { direction: 'up', percent: 0.9 }); // '0.0086' → 0.86 → ↑0.9%（旧实现误判「持平」）
  assert.equal(metrics.offPeakUsageRate.value, 85.7); // '0.8570'
  assert.deepEqual(metrics.offPeakUsageRate.trend, { direction: 'down', percent: 0.1 }); // '-0.0011' → -0.11 → ↓0.1%
  // A-23（0.2.1 / DEF-1）：真实形状无顶层合计键 → 趋势桶 = 各模型 totalTokensUsage 同下标求和（缺位按 0）
  const buckets = model.buckets.items;
  assert.equal(buckets.length, 4); // 桶数 = periodTypes 长度（模型数组较短不截断）
  assert.deepEqual(buckets.map((bucket) => bucket.tokens), [1_170_016_000, 60_200_000, 0, 0]);
  assert.deepEqual(buckets.map((bucket) => bucket.valid), [true, true, false, false]); // 后两桶全部模型缺位 → valid=false
  assert.deepEqual(buckets.map((bucket) => bucket.peak), [false, true, false, false]); // WEIRD → 非高峰
  assert.equal(model.buckets.truncated, undefined);
  harness.service.deactivate();
});

test('T-68 trend 三形态（字符串 / 数值 / 对象）与 0–100 兼容口径；不可识别 → null（主数值不受影响）', () => {
  assert.deepEqual(trendOf('+12.3%'), { direction: 'up', percent: 12.3 }); // >1 → 0–100 兼容，不放大
  assert.deepEqual(trendOf('-4.5'), { direction: 'down', percent: 4.5 });
  assert.deepEqual(trendOf('0%'), { direction: 'flat', percent: 0 });
  assert.deepEqual(trendOf(12.34), { direction: 'up', percent: 12.3 });
  assert.deepEqual(trendOf(0), { direction: 'flat', percent: 0 });
  assert.deepEqual(trendOf({ direction: 'up', percent: 8 }), { direction: 'up', percent: 8 });
  assert.deepEqual(trendOf({ direction: 'down', percent: 8 }), { direction: 'down', percent: 8 });
  assert.deepEqual(trendOf({ direction: 'flat', percent: 'x' }), { direction: 'flat', percent: 0 });
  for (const bad of ['abc', '12.3.4%', {}, [], null, undefined, 1e21, NaN, Infinity, { direction: 'sideways', percent: 1 }, { direction: 'up' }, { direction: 'down', percent: 'x' }]) {
    assert.equal(trendOf(bad), null, `trend ${JSON.stringify(bad)}`);
  }
});

test('R1 比率量纲判定（纯函数 isFractionRatioDomain）：仅存在 (0,1) 开区间样本才判为 0–1 量纲；全 0 / 全 ±1 边界与 >1 兼容值不放大', () => {
  assert.equal(isFractionRatioDomain([0.9768, 0.857, 0.7747, -0.1062]), true); // 真实形状
  assert.equal(isFractionRatioDomain([1, 0.0086]), true); // 一个开区间样本即足够
  assert.equal(isFractionRatioDomain([-0.0011]), true); // 负的微小 trend 也是证据
  assert.equal(isFractionRatioDomain([87.4, 0.5]), true); // 混合：有开区间样本即判 0–1
  assert.equal(isFractionRatioDomain([1, 1, 1, 1, 1, 1]), false); // 全 1：无判据 → 不放大（防呆）
  assert.equal(isFractionRatioDomain([1, -1, 1, -1, 1, -1]), false); // 全 ±1
  assert.equal(isFractionRatioDomain([0, 0, 0, 0, 0, 0]), false); // 全 0
  assert.equal(isFractionRatioDomain([1, -1, 0, 0]), false); // 边界混合仍无判据
  assert.equal(isFractionRatioDomain([87.4, 62.8, 12.3, 4.5, 0]), false); // 全部 >1 的 0–100 兼容值（含边界 0）
  assert.equal(isFractionRatioDomain([]), false); // 无样本
  assert.equal(isFractionRatioDomain(null), false);
  assert.equal(isFractionRatioDomain([NaN, Infinity, '0.5', null, undefined]), false); // 非数值不构成证据
});

test('R1 normalizeRatioValue：0–1 量纲 ×100 后 round 1 位；兼容值直取；边界 0 / 1；缺失 / NaN / 负值 / >100 → null', () => {
  assert.equal(normalizeRatioValue('0.9768', true), 97.7);
  assert.equal(normalizeRatioValue('0.8570', true), 85.7);
  assert.equal(normalizeRatioValue('0.0086', true), 0.9);
  assert.equal(normalizeRatioValue('1', true), 100); // 量纲已判定：边界 1 = 100%
  assert.equal(normalizeRatioValue(1, true), 100);
  assert.equal(normalizeRatioValue('1.0000', true), 100);
  assert.equal(normalizeRatioValue('0', true), 0); // 边界 0：放不放大的结果相同
  assert.equal(normalizeRatioValue('0', false), 0);
  assert.equal(normalizeRatioValue('1', false), 1); // 全 ±1 边界无判据 → 不放大（防呆）
  assert.equal(normalizeRatioValue('87.4', false), 87.4); // >1 的 0–100 兼容值
  assert.equal(normalizeRatioValue('62.8', false), 62.8);
  assert.equal(normalizeRatioValue('87.4', true), 87.4); // 量纲判定为 0–1 时，>1 的值仍不放大（混合响应）
  assert.equal(normalizeRatioValue(100, true), 100);
  assert.equal(normalizeRatioValue('100', false), 100);
  assert.equal(normalizeRatioValue('100.04', false), null); // >100 → 「—」
  assert.equal(normalizeRatioValue('100.04', true), null);
  assert.equal(normalizeRatioValue(100.04, true), null);
  for (const bad of [undefined, null, '', 'abc', '-1', -0.5, NaN, Infinity, '1e309', {}, [], '97.68%', '0,9768']) {
    assert.equal(normalizeRatioValue(bad, true), null, `value ${JSON.stringify(bad)}（0–1 量纲）`);
    assert.equal(normalizeRatioValue(bad, false), null, `value ${JSON.stringify(bad)}（兼容量纲）`);
  }
});

test('R1 trend 真实 0–1 量纲（含负号与微小值）：×100、round 1 位、符号保留在 direction', () => {
  assert.deepEqual(trendOf('0.7747'), { direction: 'up', percent: 77.5 });
  assert.deepEqual(trendOf('-0.1062'), { direction: 'down', percent: 10.6 });
  assert.deepEqual(trendOf('-0.1430'), { direction: 'down', percent: 14.3 });
  assert.deepEqual(trendOf('0.0086'), { direction: 'up', percent: 0.9 }); // 不再被舍入为「持平」
  assert.deepEqual(trendOf('-0.0011'), { direction: 'down', percent: 0.1 }); // 负的微小 trend → ↓0.1%
  assert.deepEqual(trendOf(-0.5), { direction: 'down', percent: 50 });
  assert.deepEqual(trendOf(0.5), { direction: 'up', percent: 50 });
  assert.deepEqual(trendOf({ direction: 'down', percent: 0.143 }), { direction: 'down', percent: 14.3 });
  assert.deepEqual(trendOf({ direction: 'up', percent: 0.7747 }), { direction: 'up', percent: 77.5 });
  // 单样本恰为边界 ±1 / 0：无判据 → 不放大（防呆）；显式给定 0–1 量纲时 ±1 → ±100
  assert.deepEqual(trendOf('1'), { direction: 'up', percent: 1 });
  assert.deepEqual(trendOf('-1'), { direction: 'down', percent: 1 });
  assert.deepEqual(trendOf('0'), { direction: 'flat', percent: 0 });
  assert.deepEqual(trendOf('1', { fractionDomain: true }), { direction: 'up', percent: 100 });
  assert.deepEqual(trendOf('-1', { fractionDomain: true }), { direction: 'down', percent: 100 });
  assert.deepEqual(trendOf('0', { fractionDomain: true }), { direction: 'flat', percent: 0 });
  // 显式给定 0–100 兼容量纲：不放大
  assert.deepEqual(trendOf('0.7747', { fractionDomain: false }), { direction: 'up', percent: 0.8 });
  // 放大后 round 1 位为 0.0 的极小值 → 持平（显示精度 1 位）
  assert.deepEqual(trendOf(0.00004), { direction: 'flat', percent: 0 }); // 0.004% → 0.0
  assert.deepEqual(trendOf(-0.00004), { direction: 'flat', percent: 0 });
  assert.deepEqual(trendOf(0.0006), { direction: 'up', percent: 0.1 }); // 0.06% → 0.1
});

test('R1 边界（整响应）：边界 1 / 0 随同响应的开区间证据放大（1 → 100%）；计数类 value 不参与量纲、绝不放大', () => {
  const withEvidence = metricsOfSummary({
    totalTokens: { value: '1', trend: '0.5' }, // 计数类 value = 1（非比率）：不放大
    averageDailyTokens: { value: '0' },
    cacheHitRate: { value: '1', trend: '1' }, // 边界 1 + 同响应证据（trend 0.5）→ 100
    offPeakUsageRate: { value: '0', trend: '0' }, // 边界 0
  });
  assert.equal(withEvidence.totalTokens.value, 1); // 计数：直取
  assert.deepEqual(withEvidence.totalTokens.trend, { direction: 'up', percent: 50 }); // '0.5' 提供证据
  assert.equal(withEvidence.cacheHitRate.value, 100); // 边界 1 → 100%
  assert.deepEqual(withEvidence.cacheHitRate.trend, { direction: 'up', percent: 100 }); // 边界 trend 1 → ↑100%
  assert.equal(withEvidence.offPeakUsageRate.value, 0);
  assert.deepEqual(withEvidence.offPeakUsageRate.trend, { direction: 'flat', percent: 0 });
});

test('R1 边界（整响应）：全 ±1 / 全 0 无判据 → 不放大，按 0–100 兼容口径直显（防呆）', () => {
  const allOnes = metricsOfSummary({
    totalTokens: { value: '2410000000', trend: '1' },
    averageDailyTokens: { value: '803000000', trend: '-1' },
    cacheHitRate: { value: '1' },
    offPeakUsageRate: { value: '1.0000' },
  });
  assert.equal(allOnes.cacheHitRate.value, 1); // 不放大 → 页面显示 1.0%
  assert.equal(allOnes.offPeakUsageRate.value, 1);
  assert.deepEqual(allOnes.totalTokens.trend, { direction: 'up', percent: 1 });
  assert.deepEqual(allOnes.averageDailyTokens.trend, { direction: 'down', percent: 1 });
  const allZeros = metricsOfSummary({
    totalTokens: { value: '2410000000', trend: '0' },
    averageDailyTokens: { value: '803000000', trend: '0.0000' },
    cacheHitRate: { value: '0', trend: '0' },
    offPeakUsageRate: { value: '0.0000', trend: '0' },
  });
  assert.equal(allZeros.cacheHitRate.value, 0);
  assert.equal(allZeros.offPeakUsageRate.value, 0);
  for (const key of ['totalTokens', 'averageDailyTokens', 'cacheHitRate', 'offPeakUsageRate']) {
    assert.deepEqual(allZeros[key].trend, { direction: 'flat', percent: 0 }, key);
  }
});

test('R1 0–100 兼容口径：比率与 trend 全部 >1 或边界 → 不放大，直取显示（87.4% / 62.8% / ↑12.3% / ↓4.5%）', async () => {
  const harness = await harnessWith({
    detailModel: jsonResponse(usageDetailBody('MODEL', { data: { summary: {
      totalTokens: { value: '2410000000', trend: '+12.3%' },
      averageDailyTokens: { value: '803000000', trend: '-4.5' },
      cacheHitRate: { value: '87.4', trend: '0' },
      offPeakUsageRate: { value: '62.8', trend: null }, // 显式置空：deepMerge 保留 base 键，避免默认 fixture 的 trend 残留
    } } })),
  });
  const { data } = await refresh(harness.service);
  const metrics = Object.fromEntries(data.summary.blocks.detailModel.metrics.map((metric) => [metric.key, metric]));
  assert.equal(metrics.cacheHitRate.value, 87.4);
  assert.deepEqual(metrics.cacheHitRate.trend, { direction: 'flat', percent: 0 });
  assert.equal(metrics.offPeakUsageRate.value, 62.8);
  assert.equal(metrics.offPeakUsageRate.trend, null); // 无 trend → 页面不显示趋势
  assert.deepEqual(metrics.totalTokens.trend, { direction: 'up', percent: 12.3 }); // '+12.3%' 剥 % 后直取
  assert.deepEqual(metrics.averageDailyTokens.trend, { direction: 'down', percent: 4.5 });
  harness.service.deactivate();
});

test('R1 混合响应：比率 value 为 0–1（量纲判为 0–1），个别 trend >1 → 该样本仍不放大', () => {
  const mixed = metricsOfSummary({
    cacheHitRate: { value: '0.9768', trend: '12.3' },
    offPeakUsageRate: { value: '0.8570', trend: '0.7747' },
  });
  assert.equal(mixed.cacheHitRate.value, 97.7);
  assert.deepEqual(mixed.cacheHitRate.trend, { direction: 'up', percent: 12.3 }); // >1：兼容直取
  assert.equal(mixed.offPeakUsageRate.value, 85.7);
  assert.deepEqual(mixed.offPeakUsageRate.trend, { direction: 'up', percent: 77.5 });
  // 反向：比率 value >1（兼容）+ trend 0–1（提供证据）→ trend 放大，>1 的 value 不放大
  const reverse = metricsOfSummary({
    cacheHitRate: { value: '87.4', trend: '-0.1062' },
    offPeakUsageRate: { value: '62.8', trend: '0.0086' },
  });
  assert.equal(reverse.cacheHitRate.value, 87.4);
  assert.deepEqual(reverse.cacheHitRate.trend, { direction: 'down', percent: 10.6 });
  assert.equal(reverse.offPeakUsageRate.value, 62.8);
  assert.deepEqual(reverse.offPeakUsageRate.trend, { direction: 'up', percent: 0.9 });
});

test('R1 缺失 / null / NaN / 非法：比率 value 与 trend → null；非法样本不参与量纲判定', () => {
  const block = metricsOfSummary({
    totalTokens: { value: 'abc', trend: NaN },
    averageDailyTokens: { value: null, trend: null },
    cacheHitRate: { value: 'abc', trend: 'n/a' },
    offPeakUsageRate: { value: '1' }, // 非法样本不提供证据 → 边界 1 无判据 → 不放大
  });
  assert.equal(block.totalTokens.value, null);
  assert.equal(block.totalTokens.trend, null);
  assert.equal(block.averageDailyTokens.value, null);
  assert.equal(block.averageDailyTokens.trend, null);
  assert.equal(block.cacheHitRate.value, null); // 页面「—」
  assert.equal(block.cacheHitRate.trend, null);
  assert.equal(block.offPeakUsageRate.value, 1);
  assert.equal(block.offPeakUsageRate.trend, null); // 缺失 → 不显示趋势
  // summary 整体缺失 / 为 null：4 指标全部 value null、trend null（不崩溃、无 NaN / undefined 字样）
  for (const summary of [null, 'not-an-object', []]) {
    const empty = metricsOfSummary(summary);
    for (const key of ['totalTokens', 'averageDailyTokens', 'cacheHitRate', 'offPeakUsageRate']) {
      assert.deepEqual(empty[key], { key, value: null, trend: null }, `${key} / summary=${JSON.stringify(summary)}`);
    }
    assert.doesNotMatch(JSON.stringify(empty), /NaN|undefined|Infinity/);
  }
});

test('T-69 按模型堆叠柱：三段 = 各数组求和；按 totalTokensUsage 求和降序；模型名 modelName → modelCode 回退、纯文本', async () => {
  const harness = await harnessWith({});
  const { data } = await refresh(harness.service);
  const models = data.summary.blocks.detailModel.models;
  assert.equal(models.length, 2);
  assert.equal(models[0].name, 'GLM-5.4'); // modelName 优先
  assert.equal(models[0].cached, 845_200_000); // 800M + 45.2M
  assert.equal(models[0].uncached, 310_400_000);
  assert.equal(models[0].output, 74_600_000);
  assert.equal(models[0].total, 1_230_200_000); // totalTokensUsage 求和
  assert.equal(models[1].name, 'glm-5.3-flash'); // modelName 空 → modelCode 回退
  assert.equal(models[1].total, 16_000);
  assert.ok(models[0].total > models[1].total); // 降序
  harness.service.deactivate();
});

test('T-69 三段之和与 totalTokensUsage 求和不一致 → 两者如实输出（页面不强行对齐）', async () => {
  const harness = await harnessWith({
    detailModel: jsonResponse(usageDetailBody('MODEL', {
      data: {
        modelUsage: {
          modelDataList: [
            {
              modelCode: 'm1', modelName: 'M1',
              cachedInputTokensUsage: [100],
              uncachedInputTokensUsage: [50],
              outputTokensUsage: [10],
              totalTokensUsage: [999], // 与三段之和 160 不一致
            },
          ],
        },
      },
    })),
  });
  const { data } = await refresh(harness.service);
  const [model] = data.summary.blocks.detailModel.models;
  assert.equal(model.cached, 100);
  assert.equal(model.uncached, 50);
  assert.equal(model.output, 10);
  assert.equal(model.total, 999); // 原值保留（页面同时显示「分段合计 160」）
  harness.service.deactivate();
});

test('T-70 MCP 分布：名称回退链（cn：mcpName → mcpNameI18n → mcpCode；intl 先 mcpNameI18n）；调用次数求和；占比分母 = totalMcpCalls；降序', async () => {
  const harness = await harnessWith({});
  const { data } = await refresh(harness.service);
  const mcp = data.summary.blocks.detailMcp;
  assert.equal(mcp.state, 'ok');
  assert.equal(mcp.totalCalls, 2_064);
  assert.deepEqual(mcp.items.map((item) => item.name), ['联网搜索', 'Web Reader', 'ZRead']);
  // 名称回退：mcpName 空 → mcpNameI18n；mcpNameI18n 空 → mcpCode
  assert.deepEqual(mcp.items.map((item) => item.calls), [1262, 540, 262]); // 降序
  assert.ok(Math.abs(mcp.items[0].share - (1262 / 2064) * 100) < 1e-9);
  assert.equal(mcp.items[0].share > mcp.items[1].share, true);
  harness.service.deactivate();
  // intl：名称先 mcpNameI18n（mcpNameI18n 优先于 mcpName）
  const intl = await harnessWith({}, { region: 'intl' });
  const intlData = await refresh(intl.service);
  const intlItems = intlData.data.summary.blocks.detailMcp.items;
  assert.deepEqual(intlItems.map((item) => item.name), ['Web Search', 'Web Reader', 'ZRead']); // mcpNameI18n 空 → mcpName
  intl.service.deactivate();
});

test('T-70 占比分母缺失 / 0 → share null（页面不显示占比）；总数缺失 → totalCalls null', async () => {
  const harness = await harnessWith({
    detailMcp: jsonResponse(usageDetailBody('MCP', {
      data: {
        mcpUsage: {
          totalUsage: { totalMcpCalls: null }, // 显式置空（deepMerge 保留 base 键）
          mcpDataList: [
            { mcpCode: 'a', mcpCallCount: [5] },
            { mcpCode: 'b', mcpCallCount: [0] },
          ],
        },
      },
    })),
  });
  const { data } = await refresh(harness.service);
  const mcp = data.summary.blocks.detailMcp;
  assert.equal(mcp.totalCalls, null);
  assert.deepEqual(mcp.items.map((item) => [item.name, item.calls, item.share]), [['a', 5, null], ['b', 0, null]]);
  harness.service.deactivate();
});

test('T-71 兼容形态（仅顶层合计键）：数组长度与 periodTypes 不一致 → 按最短取值；未知 periodTypes → 非高峰；超上限截断 + 提示标记', async () => {
  const harness = await harnessWith({
    detailModel: jsonResponse(usageDetailBody('MODEL', {
      data: {
        modelUsage: {
          periodTypes: ['PEAK', 'OFF_PEAK', 'WEIRD', 'PEAK'], // 4 项
          totalTokensUsage: [10, 20, 30], // 3 项 → 按最短 3 取（顶层键为 A-23 的回退兼容形态）
          modelDataList: [],
        },
      },
    })),
  });
  const { data } = await refresh(harness.service);
  const buckets = data.summary.blocks.detailModel.buckets.items;
  assert.equal(buckets.length, 3);
  assert.deepEqual(buckets.map((bucket) => bucket.peak), [true, false, false]); // WEIRD → 非高峰
  assert.equal(data.summary.blocks.detailModel.buckets.truncated, undefined);
  harness.service.deactivate();
  // 超上限（>96 桶）截断
  const long = await harnessWith({
    detailModel: jsonResponse(usageDetailBody('MODEL', {
      data: {
        modelUsage: {
          periodTypes: Array.from({ length: 120 }, (_, i) => (i % 2 ? 'OFF_PEAK' : 'PEAK')),
          totalTokensUsage: Array.from({ length: 120 }, (_, i) => i), // 顶层键兼容形态（A-23 回退）
          modelDataList: [],
        },
      },
    })),
  });
  const second = await refresh(long.service);
  const longBuckets = second.data.summary.blocks.detailModel.buckets;
  assert.equal(longBuckets.items.length, 96); // MAX_BUCKETS
  assert.equal(longBuckets.truncated, true);
  long.service.deactivate();
});

test('T-71 脏数据：数组元素非法 → 该桶 tokens 置 0 且 valid false；summary 值非法 → null；输出键集合固定', async () => {
  const harness = await harnessWith({
    detailModel: jsonResponse(usageDetailBody('MODEL', {
      data: {
        summary: { totalTokens: { value: '-5' }, averageDailyTokens: { value: 'abc' }, cacheHitRate: { value: 1e10 }, offPeakUsageRate: { value: '1e309' } },
        modelUsage: { periodTypes: ['PEAK'], totalTokensUsage: [null], modelDataList: [] },
      },
    })),
  });
  const { data } = await refresh(harness.service);
  const block = data.summary.blocks.detailModel;
  assert.equal(block.state, 'ok');
  const metrics = Object.fromEntries(block.metrics.map((metric) => [metric.key, metric]));
  for (const metric of Object.values(metrics)) assert.equal(metric.value, null); // 负值 / 非数值 / 越界 → 「—」
  assert.equal(block.buckets.items[0].tokens, 0);
  assert.equal(block.buckets.items[0].valid, false);
  assert.deepEqual(Object.keys(block).sort(), ['buckets', 'granularity', 'metrics', 'models', 'state', 'updatedAt']);
  harness.service.deactivate();
});

test('T-72 空数据：模型列表空 → models []（页面「近 3 天暂无模型用量」）；MCP 列表空 → items []（页面「近 3 天暂无 MCP 调用」）', async () => {
  const harness = await harnessWith({
    detailModel: jsonResponse(usageDetailBody('MODEL', { data: { modelUsage: { modelDataList: [] } } })),
    detailMcp: jsonResponse(usageDetailBody('MCP', { data: { mcpUsage: { mcpDataList: [] } } })),
  });
  const { data } = await refresh(harness.service);
  assert.deepEqual(data.summary.blocks.detailModel.models, []);
  assert.deepEqual(data.summary.blocks.detailMcp.items, []);
  harness.service.deactivate();
});

test('T-73 MODEL 与 MCP 两次调用独立降级：一方失败有旧数据 → 保留 + 过期标注；另一方与活跃度区正常', async () => {
  const harness = await harnessWith({});
  const first = (await refresh(harness.service)).data.summary;
  harness.clock.advance(15_000);
  harness.backend.set('detailModel', { status: 503, body: { msg: 'down' } });
  const second = (await refresh(harness.service)).data.summary;
  const model = second.blocks.detailModel;
  assert.equal(model.state, 'error');
  assert.equal(model.stale, true);
  assert.equal(model.lastOkAt, NOW);
  assert.deepEqual(model.models, first.blocks.detailModel.models); // 旧数据保留
  assert.equal(second.blocks.detailMcp.state, 'ok'); // MCP 半区正常
  assert.equal(second.blocks.activity.state, 'ok'); // 活跃度正常
  harness.service.deactivate();
  // MCP 失败不影响模型半区
  const other = await harnessWith({ detailMcp: { status: 503, body: { msg: 'down' } } });
  const third = (await refresh(other.service)).data.summary;
  assert.equal(third.blocks.detailMcp.state, 'error');
  assert.equal(third.blocks.detailModel.state, 'ok');
  other.service.deactivate();
});

test('T-75 分桶横轴推算（A-21）：at = 窗口起点 + granularity × 桶序号（HOUR 步长 1h、DAY 步长 1 天）', async () => {
  const harness = await harnessWith({});
  const { data } = await refresh(harness.service);
  const buckets = data.summary.blocks.detailModel.buckets.items;
  assert.equal(buckets.length, 4); // fixture periodTypes 4 项
  assert.equal(buckets[0].at, START3);
  assert.equal(buckets[1].at, START3 + 3_600_000);
  assert.equal(buckets[2].at, START3 + 2 * 3_600_000);
  assert.equal(buckets[3].at, START3 + 3 * 3_600_000);
  harness.service.deactivate();
  // DAY 粒度（T-77）：步长 1 天
  // 顶层键兼容形态（A-23 回退）
  const dayHarness = await harnessWith({
    detailModel: jsonResponse(usageDetailBody('MODEL', { data: { granularity: 'DAY', modelUsage: { periodTypes: ['OFF_PEAK', 'PEAK'], totalTokensUsage: [10, 20], modelDataList: [] } } })),
  });
  const second = await refresh(dayHarness.service);
  const dayBuckets = second.data.summary.blocks.detailModel.buckets.items;
  assert.equal(dayBuckets.length, 2);
  assert.equal(dayBuckets[0].at, START3);
  assert.equal(dayBuckets[1].at, START3 + DAY);
  assert.deepEqual(dayBuckets.map((bucket) => bucket.peak), [false, true]);
  dayHarness.service.deactivate();
});

test('A-23（0.2.1 / AC-21）趋势桶取数顺序：按模型求和优先；顶层键为回退；两者皆无 → buckets=null（四指标 / 按模型 / MCP 不受影响）', async () => {
  const metricOf = async (harness) => {
    const { data } = await refresh(harness.service);
    const block = data.summary.blocks.detailModel;
    return { buckets: block.buckets, models: block.models, metrics: block.metrics, mcp: data.summary.blocks.detailMcp };
  };
  // 两者都有 → 以求和为准（顶层键被忽略）
  const both = await metricOf(await harnessWith({
    detailModel: jsonResponse(usageDetailBody('MODEL', { data: { granularity: 'HOUR', modelUsage: {
      periodTypes: ['OFF_PEAK', 'PEAK'],
      totalTokensUsage: [10, 20],
      modelDataList: [{ modelCode: 'a', totalTokensUsage: [1, 2] }],
    } } })),
  }));
  assert.deepEqual(both.buckets.items.map((bucket) => bucket.tokens), [1, 2]);
  assert.equal(both.models.length, 1);
  assert.equal(both.mcp.state, 'ok');
  both.harness?.deactivate?.();
  // 真实形状：2 模型、其一数组较短（缺位按 0，不截断）
  const realShape = await metricOf(await harnessWith({
    detailModel: jsonResponse(usageDetailBody('MODEL', { data: { granularity: 'HOUR', modelUsage: {
      periodTypes: ['OFF_PEAK', 'PEAK', 'OFF_PEAK', 'PEAK'],
      modelDataList: [
        { modelCode: 'a', modelName: 'A', totalTokensUsage: [10, 20, 30, 40] },
        { modelCode: 'b', totalTokensUsage: [1, 2] }, // 短数组：桶 2、3 缺位按 0
      ],
    } } })),
  }));
  assert.equal(realShape.buckets.items.length, 4); // 桶数 = periodTypes 长度
  assert.deepEqual(realShape.buckets.items.map((bucket) => bucket.tokens), [11, 22, 30, 40]);
  assert.deepEqual(realShape.buckets.items.map((bucket) => bucket.peak), [false, true, false, true]);
  realShape.harness?.deactivate?.();
  // 仅顶层键 → 回退（按最短取值）
  const topOnly = await metricOf(await harnessWith({
    detailModel: jsonResponse(usageDetailBody('MODEL', { data: { granularity: 'HOUR', modelUsage: {
      periodTypes: ['OFF_PEAK', 'PEAK'],
      totalTokensUsage: [10, 20],
      modelDataList: [{ modelCode: 'a' }], // 无 totalTokensUsage 分列
    } } })),
  }));
  assert.deepEqual(topOnly.buckets.items.map((bucket) => bucket.tokens), [10, 20]);
  topOnly.harness?.deactivate?.();
  // 两者皆无（模型有三分列、但无 totalTokensUsage 分列）→ buckets=null；四指标 / 按模型 / MCP 不受影响
  const none = await metricOf(await harnessWith({
    detailModel: jsonResponse(usageDetailBody('MODEL', { data: { granularity: 'HOUR', modelUsage: {
      periodTypes: ['OFF_PEAK', 'PEAK'],
      modelDataList: [{ modelCode: 'a', cachedInputTokensUsage: [1] }],
    } } })),
  }));
  assert.equal(none.buckets, null);
  assert.equal(none.metrics.length, 4);
  assert.equal(none.models.length, 1);
  assert.equal(none.mcp.state, 'ok');
  none.harness?.deactivate?.();
});

test('A-23（0.2.1 / AC-21）脏值与边界：模型数组短缺位按 0 不消失；全部模型该桶非法 → valid=false；分列数组任一元素非法 → 该模型不参与求和（其余照常）；390 渲染无溢出由 T1b 用例覆盖', async () => {
  const metricOf = async (backend) => {
    const harness = await harnessWith(backend);
    const { data } = await refresh(harness.service);
    harness.service.deactivate();
    return data.summary.blocks.detailModel;
  };
  // 模型数组完全为空 → 不参与；另一模型照常出图
  const block = await metricOf({
    detailModel: jsonResponse(usageDetailBody('MODEL', { data: { granularity: 'HOUR', modelUsage: {
      periodTypes: ['OFF_PEAK', 'PEAK'],
      modelDataList: [
        { modelCode: 'a', totalTokensUsage: [] },
        { modelCode: 'b', totalTokensUsage: [7, 9] },
      ],
    } } })),
  });
  assert.deepEqual(block.buckets.items.map((bucket) => bucket.tokens), [7, 9]);
  assert.deepEqual(block.models.map((model) => model.name), ['b']); // 空数组的模型无合计 → 「按模型」不列出
  // 分列数组元素非法 → 该模型不参与求和（其余照常出图）
  const dirty = await metricOf({
    detailModel: jsonResponse(usageDetailBody('MODEL', { data: { granularity: 'HOUR', modelUsage: {
      periodTypes: ['OFF_PEAK', 'PEAK'],
      modelDataList: [
        { modelCode: 'a', totalTokensUsage: [1, -5] }, // 负值 → 非法
        { modelCode: 'b', totalTokensUsage: [3, 4] },
      ],
    } } })),
  });
  assert.deepEqual(dirty.buckets.items.map((bucket) => bucket.tokens), [3, 4]);
  // 全部模型序列非法（小数 / 非数值 / 负值）→ 无可用序列 → 回退顶层键（无）→ buckets=null；不产生 NaN / undefined
  const invalid = await metricOf({
    detailModel: jsonResponse(usageDetailBody('MODEL', { data: { granularity: 'HOUR', modelUsage: {
      periodTypes: ['OFF_PEAK', 'PEAK'],
      modelDataList: [
        { modelCode: 'a', totalTokensUsage: [1.5, 2.5] },
        { modelCode: 'b', totalTokensUsage: [0.5, 'x'] },
      ],
    } } })),
  });
  assert.equal(invalid.buckets, null);
  assert.doesNotMatch(JSON.stringify(invalid), /NaN|undefined/);
  // 部分模型序列非法、其余可用 → 可用模型照常出图；缺位桶 valid=false、tokens=0
  const partial = await metricOf({
    detailModel: jsonResponse(usageDetailBody('MODEL', { data: { granularity: 'HOUR', modelUsage: {
      periodTypes: ['OFF_PEAK', 'PEAK', 'OFF_PEAK'],
      modelDataList: [
        { modelCode: 'a', totalTokensUsage: [1.5, 2.5, 3.5] },
        { modelCode: 'b', totalTokensUsage: [3, 4] },
      ],
    } } })),
  });
  assert.deepEqual(partial.buckets.items.map((bucket) => [bucket.tokens, bucket.valid]), [[3, true], [4, true], [0, false]]);
});

test('T-75/T-77 granularity 非 HOUR/DAY → 不画分桶图（buckets null）；periodTypes/totalTokensUsage 缺失 → 图块不渲染', async () => {
  const weird = await harnessWith({
    // 顶层键兼容形态 + granularity 非 HOUR/DAY
    detailModel: jsonResponse(usageDetailBody('MODEL', { data: { granularity: 'WEEK', modelUsage: { periodTypes: ['PEAK'], totalTokensUsage: [1], modelDataList: [] } } })),
  });
  const first = await refresh(weird.service);
  assert.equal(first.data.summary.blocks.detailModel.buckets, null);
  weird.service.deactivate();
  const missing = await harnessWith({
    detailModel: jsonResponse(usageDetailBody('MODEL', { data: { granularity: 'HOUR', modelUsage: { periodTypes: null, totalTokensUsage: null, modelDataList: [] } } })),
  });
  const second = await refresh(missing.service);
  assert.equal(second.data.summary.blocks.detailModel.buckets, null);
  missing.service.deactivate();
});

test('归一化单测：payload 形态不符抛错（调用方归 format）；MCP 未知 section 字段不投影', () => {
  for (const bad of [null, [], 'str', { data: null }, { data: 'x' }, JSON.parse('{"__proto__":{"x":1},"data":{}}')]) {
    assert.throws(() => normalizeUsageDetailResponse(bad, { usageType: 'MODEL' }), /format/);
    assert.throws(() => normalizeUsageDetailResponse(bad, { usageType: 'MCP' }), /format/);
  }
  const mcp = normalizeUsageDetailResponse({ data: { mcpUsage: { totalUsage: { totalMcpCalls: 3 }, mcpDataList: [{ mcpCode: 'a', mcpCallCount: [1], secretField: 'leak?' }] } } }, { usageType: 'MCP' });
  assert.equal(JSON.stringify(mcp).includes('secretField'), false);
  assert.deepEqual(Object.keys(mcp).sort(), ['granularity', 'items', 'totalCalls']); // 无截断时不出现 truncated 键
  assert.deepEqual(Object.keys(mcp.items[0]).sort(), ['calls', 'name', 'share']);
});

test('T-74 峰谷说明静态逐字 + 与 MCP 月额度卡「本月工具明细」并存（两个 needle）', () => {
  const pluginRoot = path.resolve(import.meta.dirname, '..');
  const html = fs.readFileSync(path.join(pluginRoot, 'ui/index.html'), 'utf8');
  const app = fs.readFileSync(path.join(pluginRoot, 'ui/app.js'), 'utf8');
  assert.ok(html.includes('高峰期（周一至周五 14:00–18:00，UTC+8）按 3 倍计算，非高峰期按 1 倍；以智谱官方说明为准。'));
  assert.ok(app.includes('本月工具明细（')); // MCP 月额度卡文案保留，与「近 3 天」MCP 分布明确区分
  assert.ok(app.includes('MCP 调用分布'));
});

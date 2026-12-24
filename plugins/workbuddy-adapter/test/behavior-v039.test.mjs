/* v0.3.9 行为像官方客户端专项：IP 级熔断、裸 403 分域（WAF 短冷却不误杀）、
 * 选号 top-K 加权随机、活跃上报事件形状与每日去重、补偿领取三态判据。
 */
import assert from 'node:assert/strict';
import test from 'node:test';
import { createIpBreaker } from '../src/ip-breaker.js';
import { buildChatReportEvent } from '../src/upstream.js';
import { classifyError, cooldownSecondsFor } from '../src/scheduler.js';
import { selectAccount } from '../src/scheduler.js';
import { IP_BREAKER_THRESHOLD, IP_BREAKER_WINDOW_MS, OUTCOMES, WAF_COOLDOWN_SECONDS } from '../src/constants.js';

function makeAccount(id, extra = {}) {
  return {
    id,
    realm: 'cn',
    enabled: true,
    authExpired: false,
    priority: 0,
    models: [{ id: 'deepseek-v4-pro' }],
    quota: { remain: 100 },
    cooldown: { until: 0, kind: '', reason: '', setAt: 0 },
    ...extra,
  };
}

// ---------- IP 级熔断 ----------

test('IPBRK-01 两个不同账号短窗内接连命中 → 激活；单号反复命中永不触发', () => {
  let t = 1_000_000;
  const clock = () => t;
  const breaker = createIpBreaker({ now: clock });
  assert.equal(breaker.isActive(), false);
  // 单号连续命中（超过阈值次）也不触发
  for (let i = 0; i < 5; i += 1) {
    assert.equal(breaker.record('acc-a', 'waf'), false);
  }
  assert.equal(breaker.isActive(), false, '单号反复 403 归账号级冷却，不触发 IP 熔断');
  // 第二个不同号命中 → 激活
  assert.equal(breaker.record('acc-b', 'waf'), true, '两个不同号在窗内接连命中 → 触发');
  assert.equal(breaker.isActive(), true);
  assert.ok(breaker.remainingMs() > 0 && breaker.remainingMs() <= IP_BREAKER_WINDOW_MS);
});

test('IPBRK-02 激活到期自然解除；不同 kind 混合也算多号证据', () => {
  let t = 1_000_000;
  const breaker = createIpBreaker({ now: () => t });
  breaker.record('acc-a', 'waf');
  assert.equal(breaker.record('acc-b', 'auth'), true, 'waf + auth 混合同样是多号证据');
  assert.equal(breaker.isActive(), true);
  t += IP_BREAKER_WINDOW_MS + 1;
  assert.equal(breaker.isActive(), false, '窗口过后自然解除');
  assert.equal(breaker.record('acc-c', 'waf'), false, '解除后重新累计');
});

test('IPBRK-03 激活期内新命中不续期（保守：窗口自然到期）', () => {
  let t = 1_000_000;
  const breaker = createIpBreaker({ now: () => t });
  breaker.record('acc-a', 'waf');
  assert.equal(breaker.record('acc-b', 'waf'), true);
  const firstExpiry = t + IP_BREAKER_WINDOW_MS;
  t += IP_BREAKER_WINDOW_MS / 2;
  breaker.record('acc-c', 'waf'); // 激活期内第三个号
  t = firstExpiry + 1;
  assert.equal(breaker.isActive(), false, '激活不因新命中延长');
});

test('IPBRK-04 阈值常量与窗口口径', () => {
  assert.equal(IP_BREAKER_THRESHOLD, 2);
  assert.equal(IP_BREAKER_WINDOW_MS, 60_000);
});

// ---------- 裸 403 分域 ----------

test('WAF-01 裸 403 → waf 类（短冷却），带 11140/受限措辞 → restricted（长冷却），401 → auth', () => {
  assert.equal(classifyError({ status: 403, code: '', message: '' }), OUTCOMES.WAF);
  assert.equal(
    classifyError({ status: 403, code: '11140', message: 'request illegal' }),
    OUTCOMES.RESTRICTED,
    '带业务码 11140 仍是 restricted',
  );
  assert.equal(
    classifyError({ status: 403, code: '', message: '账号受限' }),
    OUTCOMES.RESTRICTED,
    '受限措辞优先于裸 403',
  );
  assert.equal(classifyError({ status: 401, code: '', message: '' }), OUTCOMES.AUTH);
});

test('WAF-02 waf 冷却 10 分钟；restricted 仍 1 天；waf 不置 authExpired（网关层不误杀）', () => {
  const waf = cooldownSecondsFor(OUTCOMES.WAF, { defaultCooldownSeconds: 300 });
  assert.equal(waf, WAF_COOLDOWN_SECONDS);
  assert.equal(WAF_COOLDOWN_SECONDS, 600);
  assert.equal(cooldownSecondsFor(OUTCOMES.RESTRICTED), 86400);
  assert.ok(cooldownSecondsFor(OUTCOMES.RESTRICTED) > WAF_COOLDOWN_SECONDS, '受限仍远长于 waf');
});

// ---------- 选号 top-K 加权随机 ----------

test('PICK-01 top-K 抽签：rng=0 恒取第 1 名（确定性回归）；rng=0.99 大概率取后位', () => {
  const accounts = [
    makeAccount('acc-1', { priority: 2 }),
    makeAccount('acc-2', { priority: 1 }),
    makeAccount('acc-3', { priority: 0 }),
    makeAccount('acc-4', { priority: 0 }),
  ];
  const base = { model: 'deepseek-v4-pro', realm: 'cn', nowMs: 1_700_000_000_000 };
  const first = selectAccount({ ...base, accounts, options: { random: () => 0 } });
  assert.equal(first.account.id, 'acc-1', 'rng=0 → 第 1 名');
  const last = selectAccount({ ...base, accounts, options: { random: () => 0.99 } });
  assert.equal(last.account.id, 'acc-3', 'rng=0.99 → 8:4:1 中最后一个（acc-3，前两名权重 12/13 已被跳过）');
});

test('PICK-02 top-K 抽签分布：大量抽样下第 1 名仍是众数（8:4:1 偏好），但非 100%', () => {
  const accounts = [
    makeAccount('acc-1', { priority: 2 }),
    makeAccount('acc-2', { priority: 1 }),
    makeAccount('acc-3', { priority: 0 }),
  ];
  let seq = 12345;
  const rng = () => {
    seq = (Math.imul(seq, 1664525) + 1013904223) >>> 0;
    return seq / 2 ** 32;
  };
  const counts = { 'acc-1': 0, 'acc-2': 0, 'acc-3': 0 };
  for (let i = 0; i < 2000; i += 1) {
    const result = selectAccount({
      model: 'deepseek-v4-pro',
      realm: 'cn',
      nowMs: 1_700_000_000_000,
      accounts,
      options: { random: rng },
    });
    counts[result.account.id] += 1;
  }
  assert.ok(counts['acc-1'] > counts['acc-2'] / 1.5, `首位偏好成立: ${JSON.stringify(counts)}`);
  assert.ok(counts['acc-3'] > 50, `第三名也有真实被选概率（打散模式）: ${counts['acc-3']}`);
  assert.ok(counts['acc-1'] < 2000, `首位非独占: ${counts['acc-1']}`);
});

test('PICK-03 池只有 1 个可用账号 → 恒选它（无抽签空间）', () => {
  const result = selectAccount({
    model: 'deepseek-v4-pro',
    realm: 'cn',
    nowMs: 1_700_000_000_000,
    accounts: [makeAccount('only')],
    options: { random: () => 0.9 },
  });
  assert.equal(result.account.id, 'only');
});

// ---------- 活跃上报事件形状 ----------

test('ACT-01 chat_request_send 事件 36 字段齐全且关键值正确（照抄官方形状）', () => {
  const event = buildChatReportEvent({
    uid: 'uid-x',
    conversationId: 'conv-1',
    requestId: 'req-1',
    modelId: 'glm-5.2',
    modelName: 'GLM 5.2',
    timestamp: 1_700_000_000_000,
  });
  assert.equal(event.eventCode, 'chat_request_send');
  assert.equal(event.userId, 'uid-x', 'userId 缺失会被服务端静默丢弃');
  assert.equal(event.mode, 'craft');
  assert.equal(event.conversationId, 'conv-1');
  assert.equal(event.requestId, 'req-1');
  assert.equal(event.requestModelId, 'glm-5.2');
  assert.equal(event.requestModelName, 'GLM 5.2');
  assert.equal(event.rootRequestId, 'req-1');
  assert.equal(event.parentConversationId, 'conv-1');
  assert.equal(event.agentName, 'default');
  assert.equal(event.agentType, 'conversation');
  assert.deepEqual(event.mentionContexts, []);
  assert.deepEqual(event.knowledgeId, []);
  assert.deepEqual(event.knowledgeName, []);
  assert.equal(event.timestamp, 1_700_000_000_000);
  assert.equal(event.presentAt, 1_700_000_000_000);
  assert.equal(event.reportDelay, 0);
  assert.equal(event.isPlan, false);
  // 全字段存在性：与官方客户端抓包形状逐字段对齐（一个不缺）
  const required = [
    'eventCode', 'timestamp', 'reportDelay', 'mode', 'conversationId', 'requestId',
    'inputLength', 'requestModelId', 'requestModelName', 'isPlan', 'isAutoExecuteTerminal',
    'isAutoModify', 'codebaseEnable', 'maxToken', 'maxSteps', 'temperature', 'maxRetries',
    'mentionContexts', 'knowledgeId', 'knowledgeName', 'codebaseId', 'mentionContextCount',
    'command', 'expertId', 'recommendId', 'skillId', 'skillCount', 'totalCount', 'fileUri',
    'presentAt', 'traceId', 'rootRequestId', 'parentConversationId', 'agentName', 'agentType',
    'userId',
  ];
  for (const field of required) {
    assert.ok(Object.hasOwn(event, field), `缺少字段 ${field}`);
  }
  assert.equal(Object.keys(event).length, required.length, '无多余字段');
});

test('ACT-02 缺省回落：requestId 空 → 用 conversationId；model 缺省 deepseek-v4-flash', () => {
  const event = buildChatReportEvent({ uid: 'u', conversationId: 'c1', requestId: '', timestamp: 1 });
  assert.equal(event.requestId, 'c1');
  assert.equal(event.requestModelId, 'deepseek-v4-flash');
  assert.equal(event.requestModelName, 'deepseek-v4-flash');
});

/* 分片 I（v0.3.0 图片输入）：请求校验/归一化、能力筛选、/v1/models 能力透出、上游错误映射与模型目录能力同步。 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { MAX_IMAGE_URL_LENGTH } from '../src/constants.js';
import { createService } from '../src/service.js';
import { accountModelImageSupport, isAccountEligible } from '../src/scheduler.js';
import {
  apiCall,
  createFakeHost,
  createFakeWorkbuddyBackend,
  makeAuthJson,
} from './helpers.mjs';
import { MODEL_A, setupGateway } from './gateway-fixture.mjs';

const PNG_DATA_URL = 'data:image/png;base64,QUJD';
const userImageBody = (content, extra = {}) => ({
  model: MODEL_A,
  messages: [{ role: 'user', content }],
  ...extra,
});

test('IMG-01 图片输入合法形态：data URL / https URL / 字符串简写归一化为对象形态并透传上游', async (t) => {
  const ctx = await setupGateway(t);
  const bodyText = JSON.stringify(
    userImageBody(
      [
        { type: 'text', text: '看图' },
        { type: 'image_url', image_url: { url: PNG_DATA_URL, detail: 'low', unknown_field: 'drop-me' } },
        { type: 'image_url', image_url: 'https://example.com/a.png' },
        { type: 'image_url', image_url: { url: 'https://example.com/b.jpg', detail: 'high' } },
        { type: 'image_url', image_url: { url: 'data:image/jpeg;base64,QUJD' } },
        { type: 'image_url', image_url: { url: 'data:image/webp;base64,QUJD' } },
        { type: 'image_url', image_url: { url: 'data:image/gif;base64,QUJD' } },
      ],
      { stream: false },
    ),
  );
  const res = await ctx.call({ method: 'POST', path: '/v1/chat/completions', bodyText });
  assert.equal(res.status, 200, res.raw);
  assert.equal(ctx.fake.state.streamCalls.length, 1);
  const upstreamBody = JSON.parse(ctx.fake.state.streamCalls[0].body);
  const userMessage = upstreamBody.messages.find((message) => message.role === 'user');
  assert.deepEqual(userMessage.content, [
    { type: 'text', text: '看图' },
    { type: 'image_url', image_url: { url: PNG_DATA_URL, detail: 'low' } },
    { type: 'image_url', image_url: { url: 'https://example.com/a.png' } },
    { type: 'image_url', image_url: { url: 'https://example.com/b.jpg', detail: 'high' } },
    { type: 'image_url', image_url: { url: 'data:image/jpeg;base64,QUJD' } },
    { type: 'image_url', image_url: { url: 'data:image/webp;base64,QUJD' } },
    { type: 'image_url', image_url: { url: 'data:image/gif;base64,QUJD' } },
  ]);
  assert.equal(JSON.stringify(upstreamBody).includes('drop-me'), false, '未知字段被白名单重建丢弃');
  assert.equal(JSON.stringify(upstreamBody).includes('unknown_field'), false);

  // 流式同样接受（仅校验/透传差异；响应为 SSE）
  const streamRes = await ctx.call({
    method: 'POST',
    path: '/v1/chat/completions',
    bodyText: JSON.stringify(userImageBody([{ type: 'image_url', image_url: PNG_DATA_URL }], { stream: true })),
  });
  assert.equal(streamRes.status, 200, streamRes.raw);
  assert.equal(ctx.fake.state.streamCalls.length, 2);
  const streamUser = JSON.parse(ctx.fake.state.streamCalls[1].body).messages.find((m) => m.role === 'user');
  assert.deepEqual(streamUser.content, [{ type: 'image_url', image_url: { url: PNG_DATA_URL } }]);
});

test('IMG-02 图片校验拒绝矩阵：角色/形态/协议/内网/详情/数量/长度均 400 且零出站', async (t) => {
  const ctx = await setupGateway(t);
  const tooMany = Array.from({ length: 9 }, () => ({ type: 'image_url', image_url: { url: PNG_DATA_URL } }));
  const cases = [
    ['system 带图', { model: MODEL_A, messages: [{ role: 'system', content: [{ type: 'image_url', image_url: { url: PNG_DATA_URL } }] }] }, '图片输入仅支持 user 消息'],
    ['assistant 带图', { model: MODEL_A, messages: [{ role: 'assistant', content: [{ type: 'image_url', image_url: { url: PNG_DATA_URL } }] }] }, '图片输入仅支持 user 消息'],
    ['tool 带图', { model: MODEL_A, messages: [{ role: 'tool', tool_call_id: 'call_1', content: [{ type: 'image_url', image_url: { url: PNG_DATA_URL } }] }] }, '图片输入仅支持 user 消息'],
    ['未知段 input_audio', userImageBody([{ type: 'input_audio', input_audio: { data: 'AA', format: 'mp3' } }]), '暂不支持该内容类型'],
    ['未知段 file', userImageBody([{ type: 'file', file: { file_id: 'f' } }]), '暂不支持该内容类型'],
    ['非对象内容段', userImageBody(['raw']), 'messages 中存在非法内容段'],
    ['文本段缺 text', userImageBody([{ type: 'text' }]), '文本段缺少 text'],
    ['缺 image_url', userImageBody([{ type: 'image_url' }]), 'image_url 格式无效'],
    ['image_url 非对象/字符串', userImageBody([{ type: 'image_url', image_url: 123 }]), 'image_url 格式无效'],
    ['image_url.url 非字符串', userImageBody([{ type: 'image_url', image_url: { url: 123 } }]), 'image_url 格式无效'],
    ['空 url', userImageBody([{ type: 'image_url', image_url: { url: '' } }]), '图片地址为空或过长'],
    ['svg data URL', userImageBody([{ type: 'image_url', image_url: { url: 'data:image/svg+xml;base64,QUJD' } }]), '图片格式或数据无效'],
    ['data URL 空载荷', userImageBody([{ type: 'image_url', image_url: { url: 'data:image/png;base64,' } }]), '图片格式或数据无效'],
    ['data URL 非法字符', userImageBody([{ type: 'image_url', image_url: { url: 'data:image/png;base64,@@@@' } }]), '图片格式或数据无效'],
    ['data URL 非法长度', userImageBody([{ type: 'image_url', image_url: { url: 'data:image/png;base64,AAAAA' } }]), '图片格式或数据无效'],
    ['http URL', userImageBody([{ type: 'image_url', image_url: { url: 'https://example.com/a.png'.replace('https', 'http') } }]), '仅支持 https URL 或 data:image base64'],
    ['URL 带凭据', userImageBody([{ type: 'image_url', image_url: { url: 'https://user:pass@example.com/a.png' } }]), '仅支持 https URL 或 data:image base64'],
    ['localhost', userImageBody([{ type: 'image_url', image_url: { url: 'https://localhost/a.png' } }]), '图片地址不能指向本机或内网'],
    ['127.0.0.1', userImageBody([{ type: 'image_url', image_url: { url: 'https://127.0.0.1/a.png' } }]), '图片地址不能指向本机或内网'],
    ['10.x', userImageBody([{ type: 'image_url', image_url: { url: 'https://10.0.0.8/a.png' } }]), '图片地址不能指向本机或内网'],
    ['172.16.x', userImageBody([{ type: 'image_url', image_url: { url: 'https://172.16.0.1/a.png' } }]), '图片地址不能指向本机或内网'],
    ['192.168.x', userImageBody([{ type: 'image_url', image_url: { url: 'https://192.168.1.1/a.png' } }]), '图片地址不能指向本机或内网'],
    ['IPv6 回环', userImageBody([{ type: 'image_url', image_url: { url: 'https://[::1]/a.png' } }]), '图片地址不能指向本机或内网'],
    ['非法 detail', userImageBody([{ type: 'image_url', image_url: { url: PNG_DATA_URL, detail: 'ultra' } }]), '图片 detail 必须是 auto/low/high'],
    ['图片超过 8 张', userImageBody(tooMany), '图片数量过多（最多 8 张）'],
    ['图片地址超长', userImageBody([{ type: 'image_url', image_url: { url: `data:image/png;base64,${'A'.repeat(MAX_IMAGE_URL_LENGTH)}` } }]), '图片地址为空或过长'],
  ];
  for (const [label, body, expected] of cases) {
    const res = await ctx.call({ method: 'POST', path: '/v1/chat/completions', bodyText: JSON.stringify(body) });
    assert.equal(res.status, 400, `${label}: ${res.raw}`);
    assert.equal(res.body.error.code, 'invalid_request_error', label);
    assert.ok(res.body.error.message.includes(expected), `${label}: ${res.body.error.message}`);
  }
  assert.equal(ctx.fake.state.streamCalls.length, 0, '全部校验失败零出站');
  // 恰好 8 张合法
  const eight = await ctx.call({
    method: 'POST',
    path: '/v1/chat/completions',
    bodyText: JSON.stringify(userImageBody(Array.from({ length: 8 }, () => ({ type: 'image_url', image_url: { url: PNG_DATA_URL } })), { stream: false })),
  });
  assert.equal(eight.status, 200, eight.raw);
  assert.equal(ctx.fake.state.streamCalls.length, 1);
});

test('IMG-03 图片能力筛选：跳过明确不支持图片的账号、未知能力仍尝试；全不支持 400；/v1/models 透出能力字段', async (t) => {
  const ctx = await setupGateway(t, { accountCount: 3 });
  const [a, b, c] = ctx.accounts;
  const store = ctx.service._internals.store;
  await store.mutateAccounts((all) => {
    all[a.id].models = [{ id: MODEL_A, supportsImages: false }];
    all[a.id].priority = 30;
    all[b.id].models = [{ id: MODEL_A, supportsImages: true }];
    all[b.id].priority = 20;
    all[c.id].models = [{ id: MODEL_A }]; // 旧缓存：能力未知
    all[c.id].priority = 10;
    return { changed: true, value: null };
  });

  // 文本请求仍选优先级最高的 a
  const textRes = await ctx.call({ method: 'POST', path: '/v1/chat/completions', bodyText: JSON.stringify({ model: MODEL_A, messages: [{ role: 'user', content: 'hi' }] }) });
  assert.equal(textRes.status, 200, textRes.raw);
  assert.equal(ctx.fake.state.streamCalls[0].headers.authorization, `Bearer ${ctx.tokens[0]}`);

  // 图片请求跳过 a（明确 false），选 b（true，优先级 20 高于 c 的 10）
  const imageRes = await ctx.call({ method: 'POST', path: '/v1/chat/completions', bodyText: JSON.stringify(userImageBody([{ type: 'image_url', image_url: PNG_DATA_URL }])) });
  assert.equal(imageRes.status, 200, imageRes.raw);
  assert.equal(ctx.fake.state.streamCalls[1].headers.authorization, `Bearer ${ctx.tokens[1]}`);

  // b 也改为 false 后，未知能力的 c 仍允许尝试
  await store.mutateAccounts((all) => {
    all[b.id].models = [{ id: MODEL_A, supportsImages: false }];
    return { changed: true, value: null };
  });
  const unknownRes = await ctx.call({ method: 'POST', path: '/v1/chat/completions', bodyText: JSON.stringify(userImageBody([{ type: 'image_url', image_url: PNG_DATA_URL }])) });
  assert.equal(unknownRes.status, 200, unknownRes.raw);
  assert.equal(ctx.fake.state.streamCalls[2].headers.authorization, `Bearer ${ctx.tokens[2]}`);

  // /v1/models：仅当存在可用且支持图片的账号时透出能力字段
  const modelsBefore = await ctx.call({ method: 'GET', path: '/v1/models' });
  assert.equal(modelsBefore.status, 200);
  assert.deepEqual(modelsBefore.body.data[0], { id: MODEL_A, object: 'model', created: 0, owned_by: 'workbuddy' });

  await store.mutateAccounts((all) => {
    all[c.id].models = [{ id: MODEL_A, supportsImages: false }];
    return { changed: true, value: null };
  });
  const modelsFalse = await ctx.call({ method: 'GET', path: '/v1/models' });
  assert.deepEqual(modelsFalse.body.data[0], { id: MODEL_A, object: 'model', created: 0, owned_by: 'workbuddy' });

  await store.mutateAccounts((all) => {
    all[b.id].models = [{ id: MODEL_A, supportsImages: true }];
    return { changed: true, value: null };
  });
  const modelsVision = await ctx.call({ method: 'GET', path: '/v1/models' });
  assert.equal(modelsVision.body.data[0].supports_images, true);
  assert.deepEqual(modelsVision.body.data[0].modalities, { input: ['text', 'image'] });

  // 全明确不支持 → 400 image_not_supported，零出站、不冷却
  await store.mutateAccounts((all) => {
    all[b.id].models = [{ id: MODEL_A, supportsImages: false }];
    all[c.id].models = [{ id: MODEL_A, supportsImages: false }];
    return { changed: true, value: null };
  });
  const beforeCalls = ctx.fake.state.streamCalls.length;
  const blocked = await ctx.call({ method: 'POST', path: '/v1/chat/completions', bodyText: JSON.stringify(userImageBody([{ type: 'image_url', image_url: PNG_DATA_URL }])) });
  assert.equal(blocked.status, 400, blocked.raw);
  assert.equal(blocked.body.error.code, 'invalid_request_error');
  assert.ok(blocked.body.error.message.includes('当前模型不支持图片输入'));
  assert.equal(ctx.fake.state.streamCalls.length, beforeCalls, '不支持图片不发上游');
  assert.equal(ctx.accountAt(0).cooldown.until, 0);
  assert.equal(ctx.accountAt(1).cooldown.until, 0);

  // 调度器纯函数口径
  const account = { models: [{ id: MODEL_A, supportsImages: false }, { id: 'vision', supportsImages: true }, { id: 'unknown' }] };
  assert.equal(accountModelImageSupport(account, MODEL_A), false);
  assert.equal(accountModelImageSupport(account, 'vision'), true);
  assert.equal(accountModelImageSupport(account, 'unknown'), null);
  assert.equal(isAccountEligible(account, { model: MODEL_A, nowMs: 1, needsImages: true }), false);
  assert.equal(isAccountEligible(account, { model: MODEL_A, nowMs: 1, needsImages: false }), true);
  assert.equal(isAccountEligible(account, { model: 'vision', nowMs: 1, needsImages: true }), true);
});

test('IMG-04 上游图片拒绝映射：400 image_rejected、不换号、不冷却；文本请求 11133 不误标图片', async (t) => {
  const imageBody = JSON.stringify(userImageBody([{ type: 'image_url', image_url: PNG_DATA_URL }]));
  const cases = [
    ['11135 invalid_image_data', { kind: 'http', status: 400, envelope: { code: 11135, msg: 'invalid_image_data' } }, imageBody, '图片输入被上游拒绝'],
    ['11101 invalid image_url content', { kind: 'http', status: 400, envelope: { code: 11101, msg: 'Parse message failed: invalid image_url content' } }, imageBody, '图片输入被上游拒绝'],
    ['11133 带图（模型不支持图片）', { kind: 'http', status: 400, envelope: { code: 11133, msg: 'model_param_invalid' } }, imageBody, '图片输入被上游拒绝'],
    ['流内错误帧 11135', { kind: 'sse', steps: [{ t: 'errorFrame', code: 11135, message: 'invalid_image_data' }] }, imageBody, '图片输入被上游拒绝'],
  ];
  for (const [label, script, bodyText, expected] of cases) {
    const ctx = await setupGateway(t, { accountCount: 2, scripts: { default: script } });
    const res = await ctx.call({ method: 'POST', path: '/v1/chat/completions', bodyText });
    assert.equal(res.status, 400, `${label}: ${res.raw}`);
    assert.equal(res.body.error.code, 'invalid_request_error', label);
    assert.ok(res.body.error.message.includes(expected), `${label}: ${res.body.error.message}`);
    assert.equal(ctx.fake.state.streamCalls.length, 1, `${label}: 不换号重试`);
    assert.equal(ctx.accountAt(0).cooldown.until, 0, `${label}: 不冷却`);
    assert.equal(ctx.accountAt(0).authExpired, false, `${label}: 不标记登录失效`);
  }
  // 纯文本请求 11133 不误标为图片错误
  const textCtx = await setupGateway(t, { accountCount: 2, scripts: { default: { kind: 'http', status: 400, envelope: { code: 11133, msg: 'model_param_invalid' } } } });
  const textRes = await textCtx.call({ method: 'POST', path: '/v1/chat/completions', bodyText: JSON.stringify({ model: MODEL_A, messages: [{ role: 'user', content: 'hi' }] }) });
  assert.equal(textRes.status, 400, textRes.raw);
  assert.equal(textRes.body.error.message.includes('图片输入被上游拒绝'), false, textRes.raw);
  assert.equal(textCtx.fake.state.streamCalls.length, 1);
});

test('IMG-05 模型目录能力同步：normalizeModels 保留 supportsImages 布尔值', async (t) => {
  const backend = createFakeWorkbuddyBackend();
  backend.setModelsPayload({
    models: [
      { id: 'vision-model', name: 'Vision', credits: 'x0.10', supportsImages: true },
      { id: 'text-model', name: 'Text', supportsImages: false },
      { id: 'unknown-model', name: 'Unknown' },
    ],
  });
  const fake = createFakeHost();
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'wb-img-sync-'));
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
    label: '同步账号',
    realm: 'cn',
  });
  assert.equal(imported.status, 200, JSON.stringify(imported.data));
  const refreshed = await apiCall(service, 'POST', `/accounts/${imported.data.account.id}/refresh`, {});
  assert.equal(refreshed.status, 200, JSON.stringify(refreshed.data));
  const models = refreshed.data.account.models;
  const byId = new Map(models.map((item) => [item.id, item]));
  assert.equal(byId.get('vision-model').supportsImages, true);
  assert.equal(byId.get('text-model').supportsImages, false);
  assert.equal(Object.hasOwn(byId.get('unknown-model'), 'supportsImages'), false);
});

test('IMG-06 文档与 UI 文案同步：版本 0.3.10、README 图片输入说明、不再出现「暂不支持图片输入」', () => {
  const root = path.resolve(import.meta.dirname, '..');
  const manifest = JSON.parse(fs.readFileSync(path.join(root, 'plugin.json'), 'utf8'));
  const pkg = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8'));
  const readme = fs.readFileSync(path.join(root, 'README.md'), 'utf8');
  const ui = fs.readFileSync(path.join(root, 'ui/app.js'), 'utf8');
  assert.equal(manifest.version, '0.3.10');
  assert.equal(pkg.version, '0.3.10');
  assert.ok(readme.includes('当前 `0.3.10`'));
  assert.ok(readme.includes('`version: 0.3.10`'));
  assert.ok(readme.includes('升级提示（0.3.0）'));
  assert.ok(readme.includes('升级提示（0.3.1）'));
  assert.ok(readme.includes('图片输入（v0.3.0）'));
  assert.ok(readme.includes('supports_images'));
  assert.equal(readme.includes('暂不支持图片输入'), false);
  assert.equal(ui.includes('暂不支持图片输入'), false);
  assert.ok(ui.includes('支持文本与图片输入（图片需所选模型支持，见 /v1/models 能力标记）'));
});

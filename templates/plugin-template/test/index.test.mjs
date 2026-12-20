import assert from 'node:assert/strict';
import test from 'node:test';
import { activate, handleApi } from '../src/index.js';

function fakeHost() {
  const logs = [];
  return {
    logs,
    config: { greeting: 'hello' },
    async configGet() {
      return this.config;
    },
    host: {
      config: { get: async () => ({ greeting: 'hello' }) },
      log: { write: async (entry) => logs.push(entry) },
    },
  };
}

test('handleApi GET /health 返回配置与版本', async () => {
  const fake = fakeHost();
  await activate(fake.host);
  const res = await handleApi({
    method: 'GET',
    path: '/health',
    query: {},
    headers: {},
    body: '',
    contentType: '',
  });
  assert.equal(res.status, 200);
  assert.equal(res.contentType, 'application/json');
  const data = JSON.parse(res.body);
  assert.equal(data.ok, true);
  assert.equal(data.greeting, 'hello');
  assert.equal(fake.logs.length, 1);
});

test('handleApi 未知路径返回 404', async () => {
  await activate(fakeHost().host);
  const res = await handleApi({
    method: 'GET',
    path: '/missing',
    query: {},
    headers: {},
    body: '',
    contentType: '',
  });
  assert.equal(res.status, 404);
  assert.equal(JSON.parse(res.body).error.code, 'not_found');
});

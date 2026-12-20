/*
 * 插件入口示例（host.v1，零依赖 ESM）。
 * 只通过 host 对象访问宿主能力；不要直接读写主库/secret.key 或绕过网络白名单。
 */
let runtime = { host: null, config: {} };

function json(status, data) {
  return { status, contentType: 'application/json', body: JSON.stringify(data) };
}

function error(status, code, message) {
  return json(status, { error: { code, message } });
}

export async function activate(host) {
  runtime.host = host;
  runtime.config = (await host.config.get()) || {};
  await host.log.write({ level: 'info', message: 'plugin activated' });
}

export async function deactivate() {
  runtime = { host: null, config: {} };
}

export async function configChanged(host) {
  runtime.host = host;
  runtime.config = (await host.config.get()) || {};
}

export async function handleApi(request) {
  const path = String(request.path || '/');
  const method = String(request.method || 'GET').toUpperCase();

  if (method === 'GET' && path === '/health') {
    return json(200, { ok: true, greeting: runtime.config.greeting || '', dataVersion: 1 });
  }

  return error(404, 'not_found', '接口不存在');
}

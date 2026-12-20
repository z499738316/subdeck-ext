/* host.v1 插件入口：导出 activate/deactivate/configChanged/migrate/handleApi。 */
import { createService } from './service.js';

let service = null;

function dataDirOf() {
  return process.env.PLUGIN_DATA_DIR || process.cwd();
}

export async function activate(host) {
  if (service) service.deactivate();
  service = createService({ host, dataDir: dataDirOf() });
  await service.activate();
}

export async function deactivate() {
  if (service) {
    service.deactivate();
    service = null;
  }
}

export async function configChanged(host) {
  if (!service) {
    await activate(host);
    return;
  }
  await service.configChanged(host);
}

export async function migrate(_host, meta) {
  const from = Number(meta?.from || 1);
  const to = Number(meta?.to || from);
  if (from > to) throw new Error('invalid migration direction');
  // dataVersion 1：当前没有历史结构化数据需要迁移；保留幂等入口。
  return { from, to };
}

export async function handleApi(request) {
  if (!service) {
    return {
      status: 503,
      contentType: 'application/json',
      body: JSON.stringify({ error: { code: 'not_ready', message: '插件尚未就绪' } }),
    };
  }
  return service.handleApi(request);
}

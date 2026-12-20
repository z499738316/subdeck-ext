/* host.v1 插件入口：导出 activate/deactivate/configChanged/migrate/handleApi。 */
import { createService } from './service.js';
import { MAPPING_KEY_PATTERN } from './storage.js';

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

export async function migrate(host, meta) {
  const from = Number(meta?.from || 1);
  const to = Number(meta?.to || from);
  if (from > to) throw new Error('invalid migration direction');
  // dataVersion 1 → 2（R-30）：给存量映射补 subscriptionMode:'local'（v0.3.1 行为不变）。
  // 只用插件自身 KV；只处理匹配 mapping: 键正则的记录；幂等（已有合法模式跳过）；
  // 不访问面板 / 订阅接口 / 数据目录文件；限流或任何错误立即抛出（宿主恢复快照并回滚），不在迁移内等待限流窗口。
  if (to >= 2 && from < 2) {
    const kv = host.storage.kv;
    const result = await kv.list('mapping:');
    const keys = Array.isArray(result?.keys) ? result.keys : [];
    for (const key of keys) {
      if (!MAPPING_KEY_PATTERN.test(key)) continue;
      const value = await kv.get(key);
      if (!value || typeof value !== 'object' || Array.isArray(value)) continue;
      if (value.subscriptionMode === 'remote' || value.subscriptionMode === 'local') continue;
      await kv.set(key, { ...value, subscriptionMode: 'local' });
    }
  }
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

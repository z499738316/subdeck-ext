/* host.v1 插件入口：只导出宿主契约函数（activate/deactivate/configChanged/handleApi）。
 * 无 migrate（dataVersion=1、无持久化数据）、无 handleHttp（不声明 publicHttp）——安全红线 T-12/T-13。
 */
import { createService } from './service.js';

let service = null;

export async function activate(host) {
  if (service) service.deactivate();
  service = createService({ host });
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

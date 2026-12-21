/* host.v1 插件入口：导出 activate/deactivate/configChanged/migrate/handleApi/handleHttp。 */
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

const NOT_READY_BODY = JSON.stringify({
  error: {
    message: '网关暂不可用，请稍后重试',
    type: 'service_unavailable_error',
    param: null,
    code: 'service_unavailable',
  },
});

/**
 * 公共路由入口（宿主 /plugin-http/workbuddy-adapter/*，AC-01）。
 * 可并发重入，不共享模块级请求态；未就绪 → OpenAI 形状 503；
 * 顶层兜底捕获防止未处理拒绝（宿主启动参数无 --unhandled-rejections，P0-5 纵深）。
 */
export async function handleHttp(request, response) {
  const replyNotReady = async () => {
    try {
      if (response.writableEnded) return;
      response.status(503);
      response.setHeader('content-type', 'application/json; charset=utf-8');
      await response.end(NOT_READY_BODY);
    } catch {
      /* 客户端已断开 */
    }
  };
  if (!service) {
    await replyNotReady();
    return;
  }
  try {
    await service.handleHttp(request, response);
  } catch {
    await replyNotReady();
  }
}

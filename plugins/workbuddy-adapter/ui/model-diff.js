/* 模型并集与资源模型行差异计算（纯函数，零依赖，可并发重入）。
 * AC-06（v0.2.1）：known = 所有未删除账号（含停用/登录过期/冷却中）已同步模型并集；
 * available = 当前可用账号支持的模型；diff = 用户粘贴的资源模型行 vs 并集。
 * 用户粘贴内容只在本函数内存中处理，不落盘、不写日志。
 */

const MAX_LINES = 2000;
const MAX_LINE_LENGTH = 128;

function normalizeId(value) {
  if (typeof value !== 'string') return '';
  let text = value.trim();
  // 兼容 JSON 数组元素：去引号与结尾逗号
  text = text.replace(/^["']|["'],?$/g, '').trim();
  if (!text || text.length > MAX_LINE_LENGTH) return '';
  return text;
}

/** 账号模型并集（已去重、按 ID localeCompare 排序）。账号对象形状与 store.listAccounts() 一致。 */
export function unionModelIds(accounts) {
  const ids = new Set();
  for (const account of Array.isArray(accounts) ? accounts : []) {
    if (!account || typeof account !== 'object') continue;
    const models = Array.isArray(account.models) ? account.models : [];
    for (const item of models) {
      const id = typeof item === 'string' ? item : item?.id;
      if (typeof id === 'string' && id.trim()) ids.add(id.trim());
    }
  }
  return [...ids].sort((a, b) => a.localeCompare(b));
}

/**
 * 解析用户粘贴的资源模型行 → 去重后的 ID 数组（保持首次出现顺序用于展示顺序无关的集合比较）。
 * 兼容「每行一个」与 JSON 数组（字符串或带 model 字段的对象）；空行/超长行丢弃。
 * 输入限长：≤2000 行（超出部分丢弃，返回 { ids, truncated }）。
 */
export function parseResourceLines(input) {
  const text = typeof input === 'string' ? input : '';
  let items = [];
  const trimmedStart = text.trimStart();
  if (trimmedStart.startsWith('[')) {
    try {
      const parsed = JSON.parse(trimmedStart);
      if (Array.isArray(parsed)) {
        items = parsed.map((item) => {
          if (typeof item === 'string') return item;
          if (item && typeof item === 'object') return item.model ?? item.id ?? '';
          return '';
        });
      }
    } catch {
      items = trimmedStart.split(/\r?\n/);
    }
  } else {
    items = text.split(/\r?\n/);
  }
  const ids = [];
  const seen = new Set();
  let truncated = false;
  let counted = 0;
  for (const raw of items) {
    const line = String(raw ?? '');
    if (line.trim() === '') continue;
    counted += 1;
    if (counted > MAX_LINES) {
      truncated = true;
      break;
    }
    const id = normalizeId(line);
    if (!id || seen.has(id)) continue;
    seen.add(id);
    ids.push(id);
  }
  return { ids, truncated };
}

/**
 * 资源模型行 vs 已知全集差异。
 * 返回 { missing:[]（并集有、资源无）, extra:[]（资源有、并集无，如占位值）, common:[]（一致项）}，
 * 各组去重、按 ID localeCompare 排序。
 */
export function computeModelDiff(unionIds, resourceIds) {
  const union = new Set((Array.isArray(unionIds) ? unionIds : []).map((id) => String(id ?? '').trim()).filter(Boolean));
  const resource = new Set((Array.isArray(resourceIds) ? resourceIds : []).map((id) => String(id ?? '').trim()).filter(Boolean));
  const sort = (list) => [...list].sort((a, b) => a.localeCompare(b));
  return {
    missing: sort([...union].filter((id) => !resource.has(id))),
    extra: sort([...resource].filter((id) => !union.has(id))),
    common: sort([...union].filter((id) => resource.has(id))),
  };
}

/*
 * 纯展示函数（零 DOM 依赖，node --test 可直接 import；对齐 workbuddy-adapter/ui/model-diff.js 拆分方式）：
 * 百分比格式化、千分位、倒计时文本、窗口格式化、状态档位、本地时刻。
 * 所有数值入口只接受 number|null；非有限数一律返回「—」，页面任何位置不出现 NaN/undefined/null 字样。
 */

/** 数值通用规则（02 §4）：百分比 toFixed(1)，处理 -0、夹到 0–100。 */
export function formatPercent(value) {
  if (value === null || value === undefined || !Number.isFinite(value)) return '—';
  const clamped = Math.min(100, Math.max(0, value));
  const text = clamped.toFixed(1);
  return text === '-0.0' ? '0.0' : text;
}

/** 整数千分位（完整逗号，不用缩写）；null/非有限 → 「—」。 */
export function formatCount(value) {
  if (value === null || value === undefined || !Number.isFinite(value)) return '—';
  const int = Math.trunc(value);
  const sign = int < 0 ? '-' : '';
  return sign + Math.abs(int).toString().replace(/\B(?=(\d{3})+(?!\d))/g, ',');
}

/** 带单位量值「120 / 1,000」；量缺失 → null（调用方不渲染该段）。 */
export function formatAmount(usedAmount, total, unit) {
  if (usedAmount === null || usedAmount === undefined || !Number.isFinite(usedAmount)) return null;
  const used = formatCount(usedAmount);
  const unitText = typeof unit === 'string' && unit ? ` ${unit}` : '';
  if (total === null || total === undefined || !Number.isFinite(total)) return used + unitText;
  return `${used} / ${formatCount(total)}${unitText}`;
}

const pad2 = (value) => String(value).padStart(2, '0');

/** 本地时刻：今天 HH:MM；跨日 MM-DD HH:MM；跨年 YYYY-MM-DD HH:MM。 */
export function formatLocalTime(ms, nowMs = Date.now()) {
  if (!Number.isFinite(ms)) return null;
  const date = new Date(ms);
  if (Number.isNaN(date.getTime())) return null;
  const now = new Date(nowMs);
  const time = `${pad2(date.getHours())}:${pad2(date.getMinutes())}`;
  const sameYear = date.getFullYear() === now.getFullYear();
  const sameDay = sameYear && date.getMonth() === now.getMonth() && date.getDate() === now.getDate();
  if (sameDay) return time;
  const md = `${pad2(date.getMonth() + 1)}-${pad2(date.getDate())}`;
  if (sameYear) return `${md} ${time}`;
  return `${date.getFullYear()}-${md} ${time}`;
}

/** 窗口端点「MM-DD HH:mm」（本地时区，始终带日期；24h 窗口不会跨年歧义）。 */
function formatMonthDayTime(ms) {
  if (!Number.isFinite(ms)) return null;
  const date = new Date(ms);
  if (Number.isNaN(date.getTime())) return null;
  return `${pad2(date.getMonth() + 1)}-${pad2(date.getDate())} ${pad2(date.getHours())}:${pad2(date.getMinutes())}`;
}

/** 窗口起止「MM-DD HH:mm – MM-DD HH:mm」（本地时区）。 */
export function formatWindow(startMs, endMs) {
  const start = formatMonthDayTime(startMs);
  const end = formatMonthDayTime(endMs);
  if (!start || !end) return null;
  return `${start} – ${end}`;
}

/**
 * 倒计时文本（02 §3.5）：
 * Δ≤0 已到重置时间；<1h N 分钟后；<24h N 小时 N 分钟后；≥24h N 天 N 小时后。
 */
export function formatCountdown(resetAtMs, nowMs = Date.now()) {
  if (!Number.isFinite(resetAtMs)) return null;
  const delta = resetAtMs - nowMs;
  if (delta <= 0) return '已到重置时间';
  if (delta < 3_600_000) return `${Math.max(1, Math.ceil(delta / 60_000))} 分钟后`; // <1h：分钟向上取整
  const hours = Math.floor(delta / 3_600_000);
  const minutes = Math.floor((delta % 3_600_000) / 60_000);
  if (delta < 86_400_000) return `${hours} 小时 ${minutes} 分钟后`;
  const days = Math.floor(delta / 86_400_000);
  return `${days} 天 ${Math.floor((delta % 86_400_000) / 3_600_000)} 小时后`;
}

/** 倒计时整行「下次重置 N 小时 N 分钟后 · 16:45」；无重置时间 → null。 */
export function formatResetLine(resetAtMs, nowMs = Date.now()) {
  if (!Number.isFinite(resetAtMs)) return null;
  const countdown = formatCountdown(resetAtMs, nowMs);
  if (!countdown) return null;
  if (countdown === '已到重置时间') return `下次重置 ${countdown}`;
  const local = formatLocalTime(resetAtMs, nowMs);
  return local ? `下次重置 ${countdown} · ${local}` : null;
}

/** A-2 状态档位（按剩余值，四舍五入 1 位后判定）。 */
export function quotaStateOf(remaining) {
  if (remaining === null || remaining === undefined || !Number.isFinite(remaining)) {
    return { key: null, label: null, tone: null };
  }
  const rounded = Math.round(remaining * 10) / 10;
  if (rounded <= 0) return { key: 'exhausted', label: '已耗尽', tone: 'danger' };
  if (rounded < 10) return { key: 'danger', label: '危险', tone: 'danger' };
  if (rounded < 20) return { key: 'warn', label: '警告', tone: 'warn' };
  return { key: 'ok', label: '正常', tone: 'success' };
}

/** 本地日历日起点（毫秒）。 */
function startOfLocalDay(ms) {
  const date = new Date(ms);
  date.setHours(0, 0, 0, 0);
  return date.getTime();
}

/**
 * 到期条文案（02 §3.7，按本地日期差）：
 * 有到期 → 「订阅到期：YYYY-MM-DD（剩 N 天）」；当天 → 「（今天到期）」；过期 → 「订阅到期：YYYY-MM-DD · 已到期」。
 * expiry 形状来自插件接口：{ available, date(ms), expired }。
 */
export function formatExpiryLine(expiry, nowMs = Date.now()) {
  if (!expiry || expiry.available !== true || !Number.isFinite(expiry.date)) return null;
  const date = new Date(expiry.date);
  if (Number.isNaN(date.getTime())) return null;
  const ymd = `${date.getFullYear()}-${pad2(date.getMonth() + 1)}-${pad2(date.getDate())}`;
  const daysLeft = Math.round((startOfLocalDay(expiry.date) - startOfLocalDay(nowMs)) / 86_400_000);
  if (daysLeft < 0) return { text: `订阅到期：${ymd} · 已到期`, expired: true };
  const suffix = daysLeft === 0 ? '（今天到期）' : `（剩 ${daysLeft} 天）`;
  return { text: `订阅到期：${ymd}${suffix}`, expired: false };
}

/** 「更新于 HH:MM」。 */
export function formatUpdatedAt(ms, nowMs = Date.now()) {
  if (!Number.isFinite(ms) || ms <= 0) return null;
  const local = formatLocalTime(ms, nowMs);
  return local ? `更新于 ${local}` : null;
}

/** 自动刷新状态文案：每 1/5/15 分钟刷新 / 不自动刷新。 */
export function formatAutoRefresh(sec) {
  if (!Number.isFinite(sec) || sec <= 0) return '不自动刷新';
  if (sec === 60) return '每 1 分钟刷新';
  if (sec === 300) return '每 5 分钟刷新';
  if (sec === 900) return '每 15 分钟刷新';
  return `每 ${formatCount(sec)} 秒刷新`;
}

/**
 * 归零刷新判定（02 §3.5、安全红线 T-11-4，纯函数）：
 * 仅当该重置时间「本次拿到数据时还在未来」（wasFuture）且「尚未为此时间戳触发过」且「现在已到」时触发一次。
 * 接口返回的重置时间一开始就已过去 → wasFuture 为 false → 不触发（防止请求循环）。
 */
export function shouldTriggerZeroRefresh(resetAtMs, nowMs, wasFuture, alreadyFired) {
  if (!Number.isFinite(resetAtMs) || !Number.isFinite(nowMs)) return false;
  if (!wasFuture || alreadyFired) return false;
  return resetAtMs <= nowMs;
}

/** 收到数据时登记「此刻仍在未来」的重置时间戳集合（倒计时归零时据此判定是否刷新）。 */
export function collectFutureResets(limits, nowMs = Date.now()) {
  const out = new Set();
  for (const limit of Array.isArray(limits) ? limits : []) {
    if (Number.isFinite(limit?.nextResetAt) && limit.nextResetAt > nowMs) out.add(limit.nextResetAt);
  }
  return out;
}

/* ==================== 0.2.0 统计区展示（零 DOM 依赖，node --test 可直接单测） ==================== */

/**
 * 大数紧凑写法（02 §5）：null/非有限 → 「—」；< 10,000 千分位整数；< 1e6 → 45.2K；< 1e9 → 848.0M；否则 2.41B。
 * 与 web 端同量级可对照；完整值一律 formatCount（提示行与数据表）。
 */
export function formatCompact(value) {
  if (value === null || value === undefined || !Number.isFinite(value) || value < 0) return '—';
  if (value < 10_000) return formatCount(value);
  if (value < 1e6) return `${(value / 1e3).toFixed(1)}K`;
  if (value < 1e9) return `${(value / 1e6).toFixed(1)}M`;
  return `${(value / 1e9).toFixed(2)}B`;
}

/** 趋势文字（02 §7.2）：「较上一周期 ↑12.3%」/「较上一周期 ↓4.5%」/「较上一周期持平」；不可识别 → null。 */
export function formatTrend(trend) {
  if (!trend || typeof trend !== 'object') return null;
  const { direction, percent } = trend;
  if (direction === 'flat') return '较上一周期持平';
  if (direction === 'up' && Number.isFinite(percent)) return `较上一周期 ↑${formatTrendPercent(percent)}%`;
  if (direction === 'down' && Number.isFinite(percent)) return `较上一周期 ↓${formatTrendPercent(percent)}%`;
  return null;
}

/** 趋势百分比（1 位小数；非有限 → '—' 保持数值位不出现 NaN）。 */
function formatTrendPercent(value) {
  if (!Number.isFinite(value)) return '—';
  return (Math.round(value * 10) / 10).toFixed(1);
}

/** 累计使用时长（AC-12：换算为小时、1 位小数）→「27.4 小时」；缺失/非法 → null。 */
export function formatDurationHours(ms) {
  if (ms === null || ms === undefined || !Number.isFinite(ms) || ms < 0) return null;
  return `${(ms / 3_600_000).toFixed(1)} 小时`;
}

/** 连续使用（AC-12-1）：「当前 N 天 / 最长 M 天」；缺一天 → 「—」。 */
export function formatStreak(current, longest) {
  const hasCurrent = Number.isFinite(current) && current >= 0;
  const hasLongest = Number.isFinite(longest) && longest >= 0;
  if (!hasCurrent && !hasLongest) return null;
  const currentText = hasCurrent ? formatCount(current) : '—';
  const longestText = hasLongest ? formatCount(longest) : '—';
  return `当前 ${currentText} 天 / 最长 ${longestText} 天`;
}

/**
 * 比率显示（缓存命中率 / 低峰期占比）：0–100 数 → 「X.X%」；null/非有限 → null（井显示「—」）。
 * 入参是后端已归一的 0–100 数（接口真实口径为 0–1，由 src/normalize.js 按整响应证据 ×100）；本函数只格式化，不做量纲换算。
 */
export function formatShare(value) {
  if (value === null || value === undefined || !Number.isFinite(value) || value < 0 || value > 100) return null;
  return `${(Math.round(value * 10) / 10).toFixed(1)}%`;
}

/** 每槽柱宽（02 §5：槽内占 60%）。 */
export const CHART_SLOT_FILL = 0.6;

/**
 * 图表标签锚点（T1b，02 §5 / §14；纯函数）：首槽 start 贴 SVG 左缘、末两槽 end 贴右缘，其余 middle 居中于槽。
 * 标签文字宽约「字数 × 6.6px」，首末槽若居中会有一半伸出 SVG 被裁（SVG 默认 overflow hidden）。
 * 返回 { anchor, x }：x 为百分数（start=0 / end=100），居中时为 null（由调用方按槽位计算）。
 */
export function chartLabelAnchor(index, slotCount) {
  if (!Number.isInteger(index) || !Number.isInteger(slotCount) || slotCount <= 0 || index < 0 || index >= slotCount) {
    return { anchor: 'middle', x: null };
  }
  if (index === 0) return { anchor: 'start', x: 0 };
  if (index >= slotCount - 2) return { anchor: 'end', x: 100 };
  return { anchor: 'middle', x: null };
}

/** 图表几何（02 §14：纯函数）——滚动容器最小宽度 = 槽数 × 槽宽下限；非有限输入 → null。 */

export function chartGeometry(slotCount, minSlotWidth) {
  if (!Number.isFinite(slotCount) || !Number.isFinite(minSlotWidth) || slotCount <= 0 || minSlotWidth <= 0) return null;
  return { minWidth: Math.ceil(slotCount * minSlotWidth) };
}

/** 「最高 {compact}」（02 §11 #40）：最大值非法 → null。 */
export function formatPeakLabel(max) {
  if (!Number.isFinite(max) || max <= 0) return null;
  return `最高 ${formatCompact(max)}`;
}

/* ==================== 0.3.0 统计维度：自选日期预校验（纯函数，不读浏览器本地时区） ==================== */

/** 'YYYY-MM-DD' → 日历日序号（UTC 毫秒）；形状不符 / 非真实日历日（如 2026-02-30）→ null。 */
function rangeDayIndex(dateStr) {
  if (typeof dateStr !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(dateStr)) return null;
  const [year, month, day] = dateStr.split('-').map(Number);
  if (month < 1 || month > 12 || day < 1 || day > 31) return null;
  const ms = Date.UTC(year, month - 1, day);
  const back = new Date(ms);
  if (back.getUTCFullYear() !== year || back.getUTCMonth() !== month - 1 || back.getUTCDate() !== day) return null;
  return ms;
}

/**
 * 自选日期页面预校验（0.3.0，02 §20.3）：from / to 必须匹配 YYYY-MM-DD 且为真实日历日、from ≤ to、
 * to − from + 1 ≤ 90（UTC 毫秒差）；minDate / maxDate 为合法 YYYY-MM-DD 时才生效（缺失时不阻断，
 * 直接发请求由后端钳制并靠 summary.ranges.fallback 回显）。返回 true（合法）/ false（非法）。
 */
export function validateRangeInput(from, to, minDate, maxDate) {
  const fromMs = rangeDayIndex(from);
  const toMs = rangeDayIndex(to);
  if (fromMs === null || toMs === null) return false;
  if (fromMs > toMs) return false;
  if ((toMs - fromMs) / 86_400_000 + 1 > 90) return false;
  const minMs = rangeDayIndex(minDate);
  if (minMs !== null && fromMs < minMs) return false;
  const maxMs = rangeDayIndex(maxDate);
  if (maxMs !== null && toMs > maxMs) return false;
  return true;
}

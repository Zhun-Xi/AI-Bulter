export const SCHEDULE_HOUR_MS = 60 * 60 * 1000;

const DAY_MS = 86_400_000;
const MAX_VISUAL_DETAIL_CHARS = 18;

export function pad2(value: number): string {
  return String(value).padStart(2, "0");
}

export function formatClock(ms: number): string {
  const date = new Date(ms);
  return `${pad2(date.getHours())}:${pad2(date.getMinutes())}`;
}

function chinesePeriod(hour: number): string {
  if (hour < 12) {
    return "上午";
  }
  if (hour < 13) {
    return "中午";
  }
  if (hour < 18) {
    return "下午";
  }
  return "晚上";
}

function displayHour12(hour: number): number {
  return hour % 12 === 0 ? 12 : hour % 12;
}

export function formatChineseClock(ms: number): string {
  const date = new Date(ms);
  return `${chinesePeriod(date.getHours())} ${displayHour12(date.getHours())}:${pad2(date.getMinutes())}`;
}

/** 中文时段区间：同上午/下午/晚上时省略结束时段，例如「下午 1:00-2:00」。 */
export function formatChineseRange(start_ms: number, end_ms: number | null): string {
  const start = formatChineseClock(start_ms);
  if (end_ms === null || end_ms <= start_ms) {
    return start;
  }
  const start_date = new Date(start_ms);
  const end_date = new Date(end_ms);
  const same_period = chinesePeriod(start_date.getHours()) === chinesePeriod(end_date.getHours());
  if (same_period) {
    return `${start}-${displayHour12(end_date.getHours())}:${pad2(end_date.getMinutes())}`;
  }
  return `${start}-${formatChineseClock(end_ms)}`;
}

/** 摘要卡片用状态文案：未开始显示倒计时，进行中/结束显示状态，避免误导。 */
export function formatCountdownLabel(
  start_ms: number,
  now_ms: number,
  end_ms?: number | null,
): string {
  if (now_ms >= start_ms) {
    return end_ms !== undefined && end_ms !== null && now_ms >= end_ms ? "已结束" : "进行中";
  }
  const minutes = Math.max(0, Math.round((start_ms - now_ms) / 60_000));
  if (minutes <= 0) {
    return "马上开始";
  }
  return `${minutes} 分钟后`;
}

/** 进行中事件右侧的剩余时间；结束时间缺失或已结束返回 null（不占头部空间）。 */
export function formatOngoingRemainingLabel(
  end_ms: number | null | undefined,
  now_ms: number,
): string | null {
  if (end_ms === undefined || end_ms === null || end_ms <= now_ms) {
    return null;
  }
  const minutes = Math.max(1, Math.ceil((end_ms - now_ms) / 60_000));
  return `还剩 ${minutes} 分钟`;
}

function startOfLocalDay(ms: number): number {
  const date = new Date(ms);
  return new Date(date.getFullYear(), date.getMonth(), date.getDate()).getTime();
}

/** 事件相对当前的日期标签：今天 / 明天 / 后天，更远时退回月日。 */
export function resolveEventDayLabel(start_ms: number, now_ms: number): string {
  const diff_days = Math.round((startOfLocalDay(start_ms) - startOfLocalDay(now_ms)) / DAY_MS);
  if (diff_days <= 0) {
    return "今天";
  }
  if (diff_days === 1) {
    return "明天";
  }
  if (diff_days === 2) {
    return "后天";
  }
  const date = new Date(start_ms);
  return `${date.getMonth() + 1}月${date.getDate()}日`;
}

/**
 * 摘要卡片只展示可扫读的短语（地点、同行人、备注）。
 * 口语复述、时间承诺和过长说明不进入卡片，避免把对话原文搬到界面上。
 */
export function compactEventDetail(detail: unknown, title?: string): string | null {
  if (typeof detail !== "string") {
    return null;
  }
  const normalized = detail.replace(/\s+/g, " ").trim();
  if (!normalized) {
    return null;
  }
  if (Array.from(normalized).length > MAX_VISUAL_DETAIL_CHARS) {
    return null;
  }
  if (/(分钟后|小时后|点钟|点半|提醒我|记得|帮我)/.test(normalized)) {
    return null;
  }
  if (title && normalized.includes(title) && /(去|要|做|进行)/.test(normalized)) {
    return null;
  }
  return normalized;
}

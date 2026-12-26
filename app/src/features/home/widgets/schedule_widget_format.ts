export const SCHEDULE_HOUR_MS = 60 * 60 * 1000;

const DAY_MS = 86_400_000;

export function pad2(value: number): string {
  return String(value).padStart(2, "0");
}

export function formatClock(ms: number): string {
  const date = new Date(ms);
  return `${pad2(date.getHours())}:${pad2(date.getMinutes())}`;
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

/** 提醒卡右侧状态：未到点显示「X 分钟后」，到点后显示「刚刚到点 / X 分钟前」。 */
export function formatReminderRelativeLabel(start_ms: number, now_ms: number): string {
  if (now_ms >= start_ms) {
    const elapsed_minutes = Math.max(0, Math.floor((now_ms - start_ms) / 60_000));
    return elapsed_minutes <= 0 ? "刚刚到点" : `${elapsed_minutes} 分钟前`;
  }
  const minutes = Math.max(1, Math.ceil((start_ms - now_ms) / 60_000));
  return `${minutes} 分钟后`;
}

/** 待办截止卡右侧倒计时：≤1 分钟显示「马上截止」，否则「X 分钟后」（规则窗口上限 120 分钟）。 */
export function formatDeadlineCountdown(end_ms: number, now_ms: number): string {
  const delta = end_ms - now_ms;
  if (delta <= 0) {
    return "马上截止";
  }
  const minutes = Math.max(1, Math.ceil(delta / 60_000));
  return `${minutes} 分钟后`;
}

/** 待办截止卡截止行：「今天 18:00 / 明天 00:30 / M月D日 HH:MM」。 */
export function formatDeadlineDueLabel(end_ms: number, now_ms: number): string {
  const diff_days = Math.round((startOfLocalDay(end_ms) - startOfLocalDay(now_ms)) / DAY_MS);
  if (diff_days === 0) {
    return `今天 ${formatClock(end_ms)}`;
  }
  if (diff_days === 1) {
    return `明天 ${formatClock(end_ms)}`;
  }
  const date = new Date(end_ms);
  return `${date.getMonth() + 1}月${date.getDate()}日 ${formatClock(end_ms)}`;
}

/** 逾期待办行右侧时间：今天 HH:MM / 昨天 HH:MM / M月D日 / YYYY年M月D日。 */
export function formatOverdueDueLabel(end_ms: number, now_ms: number): string {
  const diff_days = Math.round((startOfLocalDay(now_ms) - startOfLocalDay(end_ms)) / DAY_MS);
  if (diff_days <= 0) {
    return `今天 ${formatClock(end_ms)}`;
  }
  if (diff_days === 1) {
    return `昨天 ${formatClock(end_ms)}`;
  }
  const due = new Date(end_ms);
  const now = new Date(now_ms);
  if (due.getFullYear() === now.getFullYear()) {
    return `${due.getMonth() + 1}月${due.getDate()}日`;
  }
  return `${due.getFullYear()}年${due.getMonth() + 1}月${due.getDate()}日`;
}

export function isDeadlineUrgent(end_ms: number, now_ms: number): boolean {
  return end_ms - now_ms <= 30 * 60_000;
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



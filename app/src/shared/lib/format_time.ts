const MINUTE_MS = 60_000;
const HOUR_MS = 60 * MINUTE_MS;
const DAY_MS = 24 * HOUR_MS;

/** 会话列表用的相对时间：刚刚 / N 分钟前 / N 小时前 / 昨天 / 日期。 */
export function formatRelativeTime(timestamp: number, now: number = Date.now()): string {
  const delta = now - timestamp;
  if (delta < MINUTE_MS) {
    return "刚刚";
  }
  if (delta < HOUR_MS) {
    return `${Math.floor(delta / MINUTE_MS)} 分钟前`;
  }
  if (delta < DAY_MS) {
    return `${Math.floor(delta / HOUR_MS)} 小时前`;
  }

  const now_date = new Date(now);
  const target_date = new Date(timestamp);
  const start_of_today = new Date(
    now_date.getFullYear(),
    now_date.getMonth(),
    now_date.getDate(),
  ).getTime();
  if (timestamp >= start_of_today - DAY_MS && timestamp < start_of_today) {
    return "昨天";
  }

  const month = target_date.getMonth() + 1;
  const day = target_date.getDate();
  if (target_date.getFullYear() === now_date.getFullYear()) {
    return `${month}月${day}日`;
  }
  return `${target_date.getFullYear()}年${month}月${day}日`;
}

/** 会话列表用的紧凑时间：省略「前」字，给行尾的「…」留出对齐空间。 */
export function formatConversationTime(timestamp: number, now: number = Date.now()): string {
  return formatRelativeTime(timestamp, now).replace(/前$/, "");
}

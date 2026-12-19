const WEEKDAY_LABELS = ["日", "一", "二", "三", "四", "五", "六"];

function pad_two(value: number): string {
  return String(value).padStart(2, "0");
}

/** `2026-12-14 09:05` 这样的完整时间；用于详情、依据与历史记录。 */
export function formatDateTime(timestamp: number): string {
  const date = new Date(timestamp);
  return `${date.getFullYear()}-${pad_two(date.getMonth() + 1)}-${pad_two(date.getDate())} ${pad_two(
    date.getHours(),
  )}:${pad_two(date.getMinutes())}`;
}

/** `12月14日 周一`。 */
export function formatDayWithWeekday(timestamp: number): string {
  const date = new Date(timestamp);
  return `${date.getMonth() + 1}月${date.getDate()}日 周${WEEKDAY_LABELS[date.getDay()]}`;
}

/** `09:05`。 */
export function formatClock(timestamp: number): string {
  const date = new Date(timestamp);
  return `${pad_two(date.getHours())}:${pad_two(date.getMinutes())}`;
}

/** `M月D日`。 */
export function formatMonthDay(timestamp: number): string {
  const date = new Date(timestamp);
  return `${date.getMonth() + 1}月${date.getDate()}日`;
}

export function getWeekdayLabel(timestamp: number): string {
  return WEEKDAY_LABELS[new Date(timestamp).getDay()];
}

/** 把毫秒时间戳转成原生 `datetime-local` 输入框的值。 */
export function toLocalInputValue(timestamp: number): string {
  const date = new Date(timestamp);
  return `${date.getFullYear()}-${pad_two(date.getMonth() + 1)}-${pad_two(date.getDate())}T${pad_two(
    date.getHours(),
  )}:${pad_two(date.getMinutes())}`;
}

/** 把 `datetime-local` 的值转回毫秒时间戳；空串或非法值返回 null。 */
export function fromLocalInputValue(value: string): number | null {
  if (!value) {
    return null;
  }
  const parsed = new Date(value).getTime();
  return Number.isFinite(parsed) ? parsed : null;
}

/** 把毫秒时间戳转成原生 `date` 输入框的值。 */
export function toDateInputValue(timestamp: number): string {
  const date = new Date(timestamp);
  return `${date.getFullYear()}-${pad_two(date.getMonth() + 1)}-${pad_two(date.getDate())}`;
}

/** 把 `date` 输入框的值转成当天零点的毫秒时间戳。 */
export function fromDateInputValue(value: string): number | null {
  if (!value) {
    return null;
  }
  const parsed = new Date(`${value}T00:00:00`).getTime();
  return Number.isFinite(parsed) ? parsed : null;
}

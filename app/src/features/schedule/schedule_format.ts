import type {
  ExtraReminder,
  RepeatEnd,
  RepeatRule,
  RepeatUnit,
  ScheduleKind,
  ScheduleOccurrence,
  TriggerSpec,
} from "@/types/domain";
import {
  formatClock,
  formatDayWithWeekday,
  fromDateInputValue,
  fromLocalInputValue,
  toDateInputValue,
  toLocalInputValue,
} from "@/shared/lib/format_datetime";

const DAY_MS = 86_400_000;
const MAX_VISUAL_DETAIL_CHARS = 18;

function pad2(value: number): string {
  return String(value).padStart(2, "0");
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

export const SCHEDULE_KIND_LABELS: Record<ScheduleKind, string> = {
  todo: "待办",
  reminder: "提醒",
  event: "事件",
};

/** 三种类型各自的色条与标签色调。 */
export const SCHEDULE_KIND_STYLES: Record<
  ScheduleKind,
  { bar_class: string; tag_class: string }
> = {
  todo: { bar_class: "bg-accent", tag_class: "bg-accent-soft text-accent" },
  reminder: { bar_class: "bg-[#d08a2e]", tag_class: "bg-[#d08a2e]/15 text-[#a86a1c]" },
  event: { bar_class: "bg-[#7c5cd6]", tag_class: "bg-[#7c5cd6]/15 text-[#5b3fb3]" },
};

export const REMINDER_METHOD_LABELS = {
  alarm: "闹钟",
  popup: "弹窗",
} as const;

export const TRIGGER_KIND_OPTIONS: { value: TriggerSpec["dateKind"]; label: string }[] = [
  { value: "absolute", label: "指定日期" },
  { value: "every_day", label: "每天" },
  { value: "weekday", label: "每周几" },
  { value: "day_of_month", label: "每月几号" },
  { value: "month_day", label: "每年几月几日" },
];

export const WEEKDAY_OPTIONS: { value: string; label: string }[] = [
  { value: "1", label: "周一" },
  { value: "2", label: "周二" },
  { value: "3", label: "周三" },
  { value: "4", label: "周四" },
  { value: "5", label: "周五" },
  { value: "6", label: "周六" },
  { value: "7", label: "周日" },
];

export const REPEAT_KIND_OPTIONS: { value: RepeatRule["kind"]; label: string }[] = [
  { value: "daily", label: "每天" },
  { value: "weekly", label: "每周" },
  { value: "monthly", label: "每月" },
  { value: "custom", label: "自定义间隔" },
];

export const REPEAT_UNIT_OPTIONS: { value: RepeatUnit; label: string }[] = [
  { value: "day", label: "天" },
  { value: "week", label: "周" },
  { value: "month", label: "月" },
];

export const REPEAT_END_OPTIONS: { value: RepeatEnd["kind"]; label: string }[] = [
  { value: "never", label: "永不" },
  { value: "count", label: "按次数" },
  { value: "until", label: "截止日期" },
];

/** 当地时间零点。 */
export function dayStartOf(date: Date): number {
  return new Date(date.getFullYear(), date.getMonth(), date.getDate()).getTime();
}

/** 按本地日历日加减（跨夏令时仍落在当地同一时刻，不用固定 86_400_000 毫秒）。 */
export function addLocalDays(timestamp: number, days: number): number {
  const date = new Date(timestamp);
  return new Date(date.getFullYear(), date.getMonth(), date.getDate() + days).getTime();
}

/** 附加提醒时刻列表的紧凑展示：去重排序后最多展示前 `max` 个，其余折叠为总数。 */
export function formatExtraReminderTimes(
  times: number[],
  formatter: (timestamp: number) => string,
  max = 3,
): string {
  const unique = [...new Set(times)].sort((left, right) => left - right);
  if (unique.length === 0) {
    return "";
  }
  const head = unique.slice(0, max).map(formatter).join("、");
  return unique.length > max ? `${head} 等 ${unique.length} 次` : head;
}

/** 时间段文案：同天只显示一次日期，跨天两端都带日期。 */
export function describeTimeOfSpan(start_at: number, end_at: number | null): string {
  const start = new Date(start_at);
  const end = end_at === null ? null : new Date(end_at);
  if (!end) {
    return `${formatDayWithWeekday(start_at)} ${formatClock(start_at)} 起`;
  }
  const is_same_day =
    start.getFullYear() === end.getFullYear() &&
    start.getMonth() === end.getMonth() &&
    start.getDate() === end.getDate();
  if (is_same_day) {
    return `${formatDayWithWeekday(start_at)} ${formatClock(start_at)} – ${formatClock(end.getTime())}`;
  }
  return `${formatDayWithWeekday(start_at)} ${formatClock(start_at)} – ${formatDayWithWeekday(
    end.getTime(),
  )} ${formatClock(end.getTime())}`;
}

/** 重复规则的人类可读描述；无规则时返回 null。 */
export function describeRepeat(rule: RepeatRule | null): string | null {
  if (!rule) {
    return null;
  }
  const head =
    rule.kind === "daily"
      ? "每天"
      : rule.kind === "weekly"
        ? "每周"
        : rule.kind === "monthly"
          ? "每月"
          : `每隔 ${Math.max(1, rule.interval ?? 1)} ${
              rule.unit === "week" ? "周" : rule.unit === "month" ? "月" : "天"
            }`;
  if (rule.end.kind === "count") {
    return `${head}，共 ${rule.end.count} 次`;
  }
  if (rule.end.kind === "until") {
    return `${head}，至 ${rule.end.date}`;
  }
  return `${head}，长期重复`;
}

/** 触发时间的人类可读描述。 */
export function describeTrigger(trigger: TriggerSpec | null): string {
  if (!trigger) {
    return "—";
  }
  const time = trigger.timeOfDay.slice(0, 5);
  switch (trigger.dateKind) {
    case "absolute":
      return `${trigger.dateValue} ${time}`;
    case "every_day":
      return `每天 ${time}`;
    case "weekday": {
      const names = trigger.dateValue
        .split(/[,，、\s]+/)
        .map((part) => WEEKDAY_OPTIONS.find((option) => option.value === part.trim())?.label)
        .filter(Boolean);
      return `每周${names.join("、")} ${time}`;
    }
    case "day_of_month":
      return `每月 ${trigger.dateValue} 日 ${time}`;
    case "month_day":
      return `每年 ${trigger.dateValue} ${time}`;
    default:
      return `—`;
  }
}

/** 附加提醒的时间点与方法。 */
export function describeExtraReminder(extra: ExtraReminder | null): string | null {
  if (!extra) {
    return null;
  }
  const trigger = describeTrigger(extra.trigger);
  const methods = (extra.methods ?? [])
    .map((method) => REMINDER_METHOD_LABELS[method])
    .join("/");
  return methods ? `${trigger} · ${methods}` : trigger;
}

export { formatClock, formatDayWithWeekday, fromDateInputValue, fromLocalInputValue, toDateInputValue, toLocalInputValue };

/** 重复规则自身的合法性；通过返回 null，否则返回错误文案。 */
export function validateRepeatRule(rule: RepeatRule): string | null {
  if (rule.end.kind === "count" && (!Number.isInteger(rule.end.count) || rule.end.count < 1)) {
    return "重复次数至少为 1";
  }
  if (rule.end.kind === "until" && !rule.end.date) {
    return "请选择截止日期";
  }
  if (rule.kind === "custom") {
    if (!Number.isInteger(rule.interval ?? 0) || (rule.interval ?? 0) < 1) {
      return "自定义间隔至少为 1";
    }
    if (!rule.unit) {
      return "请选择间隔单位";
    }
  }
  return null;
}

/** 重复间隔（毫秒）；用于「持续时间不能超过重复间隔」的校验。 */
export function repeatIntervalMs(rule: RepeatRule): number {
  if (rule.kind === "daily") {
    return DAY_MS;
  }
  if (rule.kind === "weekly") {
    return 7 * DAY_MS;
  }
  if (rule.kind === "monthly") {
    return 28 * DAY_MS;
  }
  const interval = Math.max(1, rule.interval ?? 1);
  const unit_days = rule.unit === "week" ? 7 : rule.unit === "month" ? 28 : 1;
  return interval * unit_days * DAY_MS;
}

/**
 * 触发时间与重复规则是否相容。
 *
 * 与后端 `validate_repeat_for_trigger` 逐条对齐：绝对时间点不能重复，
 * 每天/周几/几号/几月几号各自只接受特定的重复粒度。
 */
export function validateRepeatForTrigger(
  date_kind: TriggerSpec["dateKind"],
  rule: RepeatRule,
): string | null {
  switch (date_kind) {
    case "absolute":
      return "触发时间为绝对时间点时不支持重复规则";
    case "every_day":
      // 与 Rust 对齐：自定义间隔未写 unit 时按天处理。
      return rule.kind === "daily" ||
        (rule.kind === "custom" && (rule.unit === undefined || rule.unit === "day"))
        ? null
        : "每天触发仅支持每天或每隔 N 天重复";
    case "weekday":
      if (rule.kind === "weekly") {
        return null;
      }
      if (rule.kind === "custom") {
        if (rule.unit === "week") {
          return null;
        }
        if (rule.unit === "day" && (rule.interval ?? 0) % 7 === 0) {
          return null;
        }
      }
      return "周几触发仅支持每周重复，或每隔 7 的倍数天重复";
    case "day_of_month":
      return rule.kind === "monthly" || (rule.kind === "custom" && rule.unit === "month")
        ? null
        : "几号触发不支持每周重复，仅支持每月或每隔 N 月重复";
    case "month_day":
      return rule.kind === "custom" && rule.unit === "month" && (rule.interval ?? 0) % 12 === 0
        ? null
        : "几月几号触发仅支持按年重复（每隔 12 的倍数月）";
    default:
      return "触发日期段取值非法";
  }
}

/** 触发时间自身的完整性。 */
export function validateTrigger(trigger: TriggerSpec): string | null {
  if (!trigger.timeOfDay) {
    return "请补全触发时间";
  }
  switch (trigger.dateKind) {
    case "absolute":
      return trigger.dateValue ? null : "请补全触发时间";
    case "weekday":
      return trigger.dateValue.trim() ? null : "请补全触发时间";
    case "day_of_month": {
      const day = Number(trigger.dateValue);
      return Number.isInteger(day) && day >= 1 && day <= 31 ? null : "请补全触发时间";
    }
    case "month_day":
      return trigger.dateValue ? null : "请补全触发时间";
    default:
      return null;
  }
}

/** occurrence 是否已逾期：未完成的待办且结束时间已过。 */
export function isOccurrenceOverdue(occurrence: ScheduleOccurrence, now: number): boolean {
  return (
    occurrence.kind === "todo" &&
    occurrence.status !== "done" &&
    occurrence.endAt !== null &&
    occurrence.endAt < now
  );
}

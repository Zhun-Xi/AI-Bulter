import type { RepeatRule, ScheduleKind, TriggerSpec } from "@/types/domain";

/** 三类日程的展示样式：标签文案 + 左侧色条 + 胶囊配色。 */
export interface ScheduleKindStyle {
  label: string;
  bar_class: string;
  tag_class: string;
}

export const SCHEDULE_KIND_STYLES: Record<ScheduleKind, ScheduleKindStyle> = {
  todo: {
    label: "待办",
    bar_class: "bg-line-strong",
    tag_class: "border-line bg-canvas text-muted",
  },
  reminder: {
    label: "提醒",
    bar_class: "bg-[#dcc08a]",
    tag_class: "border-[#ecdcc0] bg-[#faf4e8] text-[#8a6a2f]",
  },
  event: {
    label: "事件",
    bar_class: "bg-fg/70",
    tag_class: "border-line-strong bg-canvas text-fg",
  },
};

const WEEKDAY_LABELS = ["日", "一", "二", "三", "四", "五", "六"];

export function weekday_label(date: Date): string {
  return WEEKDAY_LABELS[date.getDay()];
}

export function pad_two(value: number): string {
  return value < 10 ? `0${value}` : String(value);
}

/** 'HH:MM:SS' → 'HH:MM'。 */
export function format_time_of_day(value: string): string {
  const parts = value.split(":");
  return `${pad_two(Number(parts[0] ?? 0))}:${pad_two(Number(parts[1] ?? 0))}`;
}

/** 毫秒时间戳 → 当天 'HH:MM'。 */
export function format_clock(millis: number): string {
  const date = new Date(millis);
  return `${pad_two(date.getHours())}:${pad_two(date.getMinutes())}`;
}

/** 毫秒时间戳 → datetime-local 输入值。 */
export function to_local_input_value(millis: number): string {
  const date = new Date(millis);
  return `${date.getFullYear()}-${pad_two(date.getMonth() + 1)}-${pad_two(date.getDate())}T${pad_two(date.getHours())}:${pad_two(date.getMinutes())}`;
}

/** datetime-local 输入值 → 毫秒时间戳；空值返回 null。 */
export function from_local_input_value(value: string): number | null {
  if (!value) {
    return null;
  }
  const millis = new Date(value).getTime();
  return Number.isFinite(millis) ? millis : null;
}

/** 'YYYY-MM-DD' 输入值 → 本地当天 0 点毫秒。 */
export function from_date_input_value(value: string): number | null {
  if (!value) {
    return null;
  }
  const [year, month, day] = value.split("-").map(Number);
  if (!year || !month || !day) {
    return null;
  }
  return new Date(year, month - 1, day, 0, 0, 0, 0).getTime();
}

/** 毫秒时间戳 → 'YYYY-MM-DD' 输入值。 */
export function to_date_input_value(millis: number): string {
  const date = new Date(millis);
  return `${date.getFullYear()}-${pad_two(date.getMonth() + 1)}-${pad_two(date.getDate())}`;
}

/** 重复规则的中文摘要。 */
export function describe_repeat(rule: RepeatRule | null): string {
  if (!rule) {
    return "单次";
  }
  const kind_label = (() => {
    switch (rule.kind) {
      case "daily":
        return "每天";
      case "weekly":
        return "每周";
      case "monthly":
        return "每月";
      case "custom": {
        const unit_label = rule.unit === "week" ? "周" : rule.unit === "month" ? "月" : "天";
        return `每隔 ${rule.interval ?? 1} ${unit_label}`;
      }
      default:
        return "自定义";
    }
  })();
  const end_label = (() => {
    switch (rule.end.kind) {
      case "never":
        return "无限重复";
      case "count":
        return `共 ${rule.end.count} 次`;
      case "until":
        return `至 ${rule.end.date}`;
      default:
        return "";
    }
  })();
  return `${kind_label} · ${end_label}`;
}

/** 触发时间的中文摘要（日期段 + 时刻）。 */
export function describe_trigger(spec: TriggerSpec | null): string {
  if (!spec) {
    return "";
  }
  const time = format_time_of_day(spec.timeOfDay);
  switch (spec.dateKind) {
    case "absolute":
      return `${spec.dateValue} ${time}`;
    case "every_day":
      return `每天 ${time}`;
    case "weekday": {
      // 支持多值「1,3,5」：显示为「每周一、三、五」。
      const weekdays = spec.dateValue
        .split(",")
        .map((item) => Number(item.trim()))
        .filter((value) => value >= 1 && value <= 7);
      const labels = weekdays
        .map((value) => WEEKDAY_LABELS[value % 7])
        .join("、");
      return labels ? `每周${labels} ${time}` : `每周 ${time}`;
    }
    case "day_of_month":
      return `每月 ${Number(spec.dateValue)} 号 ${time}`;
    case "month_day":
      return `每年 ${spec.dateValue} ${time}`;
    default:
      return time;
  }
}

/**
 * 列表/时间轴共用的一次日程时间描述。
 *
 * 同一天只显示「HH:MM–HH:MM」；跨天必须把**两端**的日期都带上——
 * 原来只给结束侧补日期，开始侧仍只有时分，用户看到「08:00 – 12/31 23:59」
 * 无法判断这是哪天开始的。
 */
export function describe_time_of_span(occurrence: {
  kind: ScheduleKind;
  startAt: number;
  endAt: number | null;
}): string {
  const start = format_clock(occurrence.startAt);
  if (occurrence.kind === "reminder") {
    return start;
  }
  if (occurrence.endAt === null) {
    return `${start} 起 · 无截止`;
  }
  const end_date = new Date(occurrence.endAt);
  const start_date = new Date(occurrence.startAt);
  const same_day =
    start_date.getFullYear() === end_date.getFullYear() &&
    start_date.getMonth() === end_date.getMonth() &&
    start_date.getDate() === end_date.getDate();
  if (same_day) {
    return `${start}–${format_clock(occurrence.endAt)}`;
  }
  // 跨天：两端都补日期；跨年时补全到年份，避免 12/31 → 1/1 被读错。
  const same_year = start_date.getFullYear() === end_date.getFullYear();
  const date_label = (date: Date): string =>
    same_year
      ? `${date.getMonth() + 1}/${date.getDate()}`
      : `${date.getFullYear()}/${date.getMonth() + 1}/${date.getDate()}`;
  return `${date_label(start_date)} ${start} – ${date_label(end_date)} ${format_clock(occurrence.endAt)}`;
}

/** 触发日期段的选项列表。 */
export const TRIGGER_KIND_OPTIONS: { value: TriggerSpec["dateKind"]; label: string }[] = [
  { value: "absolute", label: "指定日期" },
  { value: "every_day", label: "每天" },
  { value: "weekday", label: "每周几" },
  { value: "day_of_month", label: "每月几号" },
  { value: "month_day", label: "每年几月几号" },
];

export const WEEKDAY_OPTIONS = [
  { value: "1", label: "周一" },
  { value: "2", label: "周二" },
  { value: "3", label: "周三" },
  { value: "4", label: "周四" },
  { value: "5", label: "周五" },
  { value: "6", label: "周六" },
  { value: "7", label: "周日" },
];

/** 重复间隔单位选项。 */
export const REPEAT_UNIT_OPTIONS = [
  { value: "day", label: "天" },
  { value: "week", label: "周" },
  { value: "month", label: "月" },
];

/**
 * 与后端同规则的客户端校验：返回错误文案，合法返回 null。
 * 只拦截明显错误，最终以后端校验为准。
 */
export function validate_repeat_rule(
  rule: RepeatRule,
  kind: ScheduleKind,
  start_at: number | null,
  end_at: number | null,
  trigger: TriggerSpec | null,
): string | null {
  if (rule.end.kind === "count" && (!Number.isInteger(rule.end.count) || rule.end.count < 1)) {
    return "重复次数至少为 1";
  }
  if (rule.end.kind === "until" && !rule.end.date) {
    return "请选择截止日期";
  }
  if (rule.kind === "custom" && (!rule.interval || rule.interval < 1)) {
    return "自定义间隔至少为 1";
  }

  if (kind === "reminder") {
    if (!trigger) {
      return null;
    }
    switch (trigger.dateKind) {
      case "absolute":
        return "触发时间为绝对时间点时不支持重复规则";
      case "every_day":
        if (rule.kind !== "daily" && !(rule.kind === "custom" && rule.unit === "day")) {
          return "每天触发仅支持每天或每隔 N 天重复";
        }
        return null;
      case "weekday":
        // 多值（每周一三五）与单值一样：只允许每周或 7 的倍数天。
        if (rule.kind === "weekly") {
          return null;
        }
        if (rule.kind === "custom" && rule.unit === "day" && (rule.interval ?? 0) % 7 === 0) {
          return null;
        }
        if (rule.kind === "custom" && rule.unit === "week") {
          return null;
        }
        return "周几触发仅支持每周重复，或每隔 7 的倍数天重复";
      case "day_of_month":
        if (rule.kind !== "monthly" && !(rule.kind === "custom" && rule.unit === "month")) {
          return "几号触发不支持每周重复，仅支持每月或每隔 N 月重复";
        }
        return null;
      case "month_day":
        if (!(rule.kind === "custom" && rule.unit === "month" && (rule.interval ?? 0) % 12 === 0)) {
          return "几月几号触发仅支持按年重复（每隔 12 的倍数月）";
        }
        return null;
      default:
        return null;
    }
  }

  // 待办/事件：间隔 ≥ 时长。待办缺省开始时间按创建时刻（回填值）估算。
  if (kind === "todo" && end_at === null) {
    return "待办只有设置了截止时间才支持重复";
  }
  if (end_at === null) {
    return null;
  }
  const effective_start = start_at ?? Date.now();
  const duration = end_at - effective_start;
  const interval_ms = (() => {
    switch (rule.kind) {
      case "daily":
        return 86_400_000;
      case "weekly":
        return 7 * 86_400_000;
      case "monthly":
        return 28 * 86_400_000;
      case "custom": {
        const interval = Math.max(1, rule.interval ?? 1);
        if (rule.unit === "week") {
          return interval * 7 * 86_400_000;
        }
        if (rule.unit === "month") {
          return interval * 28 * 86_400_000;
        }
        return interval * 86_400_000;
      }
      default:
        return 86_400_000;
    }
  })();
  if (duration > interval_ms) {
    return `日程持续时间不能超过重复间隔（${Math.floor(interval_ms / 86_400_000)} 天）`;
  }
  return null;
}

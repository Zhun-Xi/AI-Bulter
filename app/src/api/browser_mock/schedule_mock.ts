import { generateId } from "@/shared/lib/id";
import type {
  ExtraReminder,
  RepeatRule,
  ScheduleAttachment,
  ScheduleInput,
  ScheduleKind,
  ScheduleOccurrence,
  ScheduleRecord,
  TodoStatus,
  TriggerSpec,
} from "@/types/domain";
import {
  BUILTIN_SCHEDULE_SERVER_ID,
  createMockError,
  loadMockDatabase,
  readString,
  saveMockDatabaseNow,
} from "./mock_state";
import type { MockArgs, MockHandler } from "./mock_state";

const DAY_MS = 86_400_000;
const MIN_MONTH_MS = 28 * DAY_MS;
const HOUR_MS = 3_600_000;
const MAX_TITLE_CHARS = 200;
const MAX_DETAIL_CHARS = 20_000;
const MAX_SUBTASKS = 50;
const MAX_ATTACHMENTS = 10;
const MAX_ATTACHMENT_TOTAL_BYTES = 200 * 1024 * 1024;
const MAX_RANGE_SPAN_MS = 366 * DAY_MS;
const MAX_EXPAND_STEPS = 20_000;
const MAX_OUTPUT_OCCURRENCES = 5_000;
const EXTRA_LOOKBACK_MS = 90 * DAY_MS;
const MAX_EXTRA_REMINDER_TIMES = 50;
const MAX_SEARCH_LIMIT = 20;
const MAX_OCCURRENCE_LIMIT = 500;

const SCHEDULE_KIND_SET = new Set<string>(["todo", "reminder", "event"]);
const TRIGGER_KIND_SET = new Set<string>([
  "absolute",
  "every_day",
  "weekday",
  "day_of_month",
  "month_day",
]);
const REPEAT_KIND_SET = new Set<string>(["daily", "weekly", "monthly", "custom"]);
const REPEAT_UNIT_SET = new Set<string>(["day", "week", "month"]);
const STATUS_SET = new Set<string>(["open", "done"]);

// ---------------------------------------------------------------------------
// 日期工具：全部用本地时区，与 Rust chrono Local 语义对齐
// ---------------------------------------------------------------------------

function days_in_month(year: number, month: number): number {
  return new Date(year, month, 0).getDate();
}

/** 'YYYY-MM-DD' → 本地零点；非法返回 null。 */
function parse_date(value: string): Date | null {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(value.trim());
  if (!match) {
    return null;
  }
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  if (month < 1 || month > 12 || day < 1 || day > days_in_month(year, month)) {
    return null;
  }
  return new Date(year, month - 1, day, 0, 0, 0, 0);
}

/** 'HH:MM:SS'（兼容 'HH:MM'）→ 当天毫秒偏移；非法返回 null。 */
function parse_time_of_day(value: string): number | null {
  const match = /^(\d{1,2}):(\d{2})(?::(\d{2}))?$/.exec(value.trim());
  if (!match) {
    return null;
  }
  const hour = Number(match[1]);
  const minute = Number(match[2]);
  const second = Number(match[3] ?? 0);
  if (hour > 23 || minute > 59 || second > 59) {
    return null;
  }
  return hour * HOUR_MS + minute * 60_000 + second * 1000;
}

/** 日期 → 周几数值（1=周一 … 7=周日）。 */
function weekday_number(date: Date): number {
  return ((date.getDay() + 6) % 7) + 1;
}

/** 月份加法：保持日不变；目标月没有该日时返回 null（跳过该月）。 */
function add_months(base: Date, months: number): Date | null {
  const target = new Date(base.getFullYear(), base.getMonth() + months, 1, 0, 0, 0, 0);
  if (base.getDate() > days_in_month(target.getFullYear(), target.getMonth() + 1)) {
    return null;
  }
  target.setDate(base.getDate());
  return target;
}

function start_of_day(date: Date): Date {
  return new Date(date.getFullYear(), date.getMonth(), date.getDate(), 0, 0, 0, 0);
}

/** 按本地日历天平移并保留当地时刻，跨夏令时不会漂移一小时（对齐 Rust add_local_days）。 */
function add_local_days_ms(base_ms: number, days: number): number {
  const date = new Date(base_ms);
  return new Date(
    date.getFullYear(),
    date.getMonth(),
    date.getDate() + days,
    date.getHours(),
    date.getMinutes(),
    date.getSeconds(),
    date.getMilliseconds(),
  ).getTime();
}

/** 保留当地时刻的月份加法；目标月没有该日返回 null。 */
function step_months_ms(base_ms: number, months: number): number | null {
  const base = new Date(base_ms);
  const target = new Date(base.getFullYear(), base.getMonth() + months, 1);
  if (base.getDate() > days_in_month(target.getFullYear(), target.getMonth() + 1)) {
    return null;
  }
  return new Date(
    target.getFullYear(),
    target.getMonth(),
    base.getDate(),
    base.getHours(),
    base.getMinutes(),
    base.getSeconds(),
    base.getMilliseconds(),
  ).getTime();
}

// ---------------------------------------------------------------------------
// 校验：与 Rust `validate_schedule_input` 同一套规则
// ---------------------------------------------------------------------------

function validate_trigger(trigger: TriggerSpec): void {
  if (!TRIGGER_KIND_SET.has(trigger.dateKind)) {
    throw createMockError("invalidInput", `触发日期段取值非法: ${trigger.dateKind}`);
  }
  if (parse_time_of_day(trigger.timeOfDay) === null) {
    throw createMockError("invalidInput", `时刻格式非法：${trigger.timeOfDay}，应为 'HH:MM:SS'`);
  }
  switch (trigger.dateKind) {
    case "absolute":
      if (parse_date(trigger.dateValue) === null) {
        throw createMockError("invalidInput", `日期格式非法：${trigger.dateValue}，应为 'YYYY-MM-DD'`);
      }
      break;
    case "every_day":
      break;
    case "weekday": {
      // 支持多值「1,3,5」：逐项校验，至少一项。
      const parts = trigger.dateValue
        .split(/[,，、\s]+/)
        .map((item) => item.trim())
        .filter(Boolean);
      if (parts.length === 0) {
        throw createMockError("invalidInput", "周几取值必须是 1-7（1 表示周一）");
      }
      for (const part of parts) {
        const value = Number(part);
        if (!Number.isInteger(value) || value < 1 || value > 7) {
          throw createMockError("invalidInput", "周几取值必须是 1-7（1 表示周一）");
        }
      }
      break;
    }
    case "day_of_month": {
      const value = Number(trigger.dateValue);
      if (!Number.isInteger(value) || value < 1 || value > 31) {
        throw createMockError("invalidInput", "几号取值必须是 1-31");
      }
      break;
    }
    case "month_day": {
      if (parse_date(`2000-${trigger.dateValue}`) === null) {
        throw createMockError("invalidInput", "几月几号取值不是有效日期");
      }
      break;
    }
  }
}

function repeat_interval_ms(rule: RepeatRule): number {
  switch (rule.kind) {
    case "daily":
      return DAY_MS;
    case "weekly":
      return 7 * DAY_MS;
    case "monthly":
      return MIN_MONTH_MS;
    case "custom": {
      const interval = Math.max(1, rule.interval ?? 1);
      switch (rule.unit) {
        case "week":
          return interval * 7 * DAY_MS;
        case "month":
          return interval * MIN_MONTH_MS;
        case "day":
        default:
          return interval * DAY_MS;
      }
    }
  }
}

function validate_repeat_rule(input: ScheduleInput, rule: RepeatRule, now: number): void {
  if (!REPEAT_KIND_SET.has(rule.kind)) {
    throw createMockError("invalidInput", `重复类型取值非法: ${rule.kind}`);
  }
  if (rule.kind === "custom") {
    if (!rule.unit || !REPEAT_UNIT_SET.has(rule.unit)) {
      throw createMockError("invalidInput", "自定义间隔必须提供单位（天/周/月）");
    }
    if (!rule.interval || rule.interval < 1) {
      throw createMockError("invalidInput", "自定义间隔必须提供间隔数值（>=1）");
    }
  }
  const end = rule.end;
  if (!end || typeof end !== "object") {
    throw createMockError("invalidInput", "重复规则必须提供结束条件");
  }
  if (end.kind === "count" && (!Number.isInteger(end.count) || end.count < 1)) {
    throw createMockError("invalidInput", "重复次数至少为 1");
  }
  if (end.kind === "until" && parse_date(end.date) === null) {
    throw createMockError("invalidInput", `截止日期格式非法：${end.date}`);
  }

  if (input.kind === "reminder") {
    const trigger = input.trigger;
    if (!trigger) {
      throw createMockError("invalidInput", "提醒缺少触发时间");
    }
    validate_repeat_for_trigger(trigger.dateKind, rule);
    return;
  }

  const start_at = input.startAt ?? now;
  if (input.kind === "todo") {
    if (input.endAt === null || input.endAt === undefined) {
      throw createMockError("invalidInput", "待办只有设置了截止时间才支持重复");
    }
  } else if (input.startAt === null || input.startAt === undefined || input.endAt === null || input.endAt === undefined) {
    throw createMockError("invalidInput", "事件必须同时提供开始与结束时间");
  }
  const duration = (input.endAt as number) - start_at;
  if (duration > repeat_interval_ms(rule)) {
    const days = Math.floor(repeat_interval_ms(rule) / DAY_MS);
    throw createMockError(
      "invalidInput",
      `日程持续时间不能超过重复间隔（${days} 天）`,
    );
  }
  void now;
}

function validate_repeat_for_trigger(date_kind: TriggerSpec["dateKind"], rule: RepeatRule): void {
  const allowed = (() => {
    switch (date_kind) {
      case "absolute":
        return { ok: false, message: "触发时间为绝对时间点时不支持重复规则" };
      case "every_day":
        return {
          ok:
            rule.kind === "daily" ||
            (rule.kind === "custom" && (rule.unit == null || rule.unit === "day")),
          message: "每天触发仅支持每天或每隔 N 天重复",
        };
      case "weekday":
        if (rule.kind === "weekly") {
          return { ok: true, message: "" };
        }
        if (rule.kind === "custom") {
          if (rule.unit === "day") {
            return {
              ok: (rule.interval ?? 0) % 7 === 0,
              message: "周几触发仅支持每周重复，或每隔 7 的倍数天重复",
            };
          }
          if (rule.unit === "week") {
            return { ok: true, message: "" };
          }
        }
        return { ok: false, message: "周几触发仅支持每周重复，或每隔 7 的倍数天重复" };
      case "day_of_month":
        return {
          ok: rule.kind === "monthly" || (rule.kind === "custom" && rule.unit === "month"),
          message: "几号触发不支持每周重复，仅支持每月或每隔 N 月重复",
        };
      case "month_day":
        return {
          ok: rule.kind === "custom" && rule.unit === "month" && (rule.interval ?? 0) % 12 === 0,
          message: "几月几号触发仅支持按年重复（每隔 12 的倍数月）",
        };
      default:
        return { ok: false, message: "触发日期段取值非法" };
    }
  })();
  if (!allowed.ok) {
    throw createMockError("invalidInput", allowed.message);
  }
}

function validate_extra_reminder(input: ScheduleInput, extra: ExtraReminder): void {
  if (input.kind === "reminder") {
    throw createMockError("invalidInput", "提醒不需要附加提醒");
  }
  validate_trigger(extra.trigger);
  if (input.kind === "todo" && (input.endAt === null || input.endAt === undefined)) {
    throw createMockError("invalidInput", "无截止时间的待办不能设置附加提醒");
  }
  const boundary = input.kind === "todo" ? (input.endAt as number) : (input.startAt as number);
  if (extra.trigger.dateKind === "absolute") {
    if (input.repeatRule) {
      throw createMockError(
        "invalidInput",
        "重复日程的附加提醒不支持绝对触发时间，请使用周几等相对触发",
      );
    }
    const time = parse_time_of_day(extra.trigger.timeOfDay) ?? 0;
    const date = parse_date(extra.trigger.dateValue);
    if (!date || date.getTime() + time >= boundary) {
      throw createMockError(
        "invalidInput",
        "附加提醒的触发时间不能晚于日程边界（待办截止 / 事件开始）",
      );
    }
  }
  if (extra.repeatRule) {
    validate_repeat_for_trigger(extra.trigger.dateKind, extra.repeatRule);
    // 附加提醒没有时长，跳过「间隔 ≥ 时长」约束。
  }
}

function validate_schedule_input(raw: unknown, now: number): ScheduleInput {
  if (!raw || typeof raw !== "object") {
    throw createMockError("invalidInput", "缺少日程输入参数");
  }
  const input = raw as ScheduleInput;
  if (!SCHEDULE_KIND_SET.has(input.kind)) {
    throw createMockError("invalidInput", `日程类型取值非法: ${String(input.kind)}`);
  }
  const title = (input.title ?? "").trim();
  if (title === "") {
    throw createMockError("invalidInput", "日程标题不能为空");
  }
  if (Array.from(title).length > MAX_TITLE_CHARS) {
    throw createMockError("invalidInput", `日程标题不能超过 ${MAX_TITLE_CHARS} 字`);
  }
  if (Array.from(input.detail ?? "").length > MAX_DETAIL_CHARS) {
    throw createMockError("invalidInput", `日程详情不能超过 ${MAX_DETAIL_CHARS} 字`);
  }
  // 事件不保留子任务：与 Rust normalize_input 一致，先清空再校验/落库。
  if (input.kind !== "event") {
    if ((input.subtasks ?? []).length > MAX_SUBTASKS) {
      throw createMockError("invalidInput", `子任务不能超过 ${MAX_SUBTASKS} 个`);
    }
    for (const subtask of input.subtasks ?? []) {
      if (!subtask.title?.trim()) {
        throw createMockError("invalidInput", "子任务标题不能为空");
      }
    }
  }

  if (input.kind === "event") {
    if (input.trigger) {
      throw createMockError("invalidInput", "事件不使用触发时间字段");
    }
    if (input.startAt === null || input.startAt === undefined || input.endAt === null || input.endAt === undefined) {
      throw createMockError("invalidInput", "事件必须同时提供开始与结束时间");
    }
    if ((input.endAt as number) <= (input.startAt as number)) {
      throw createMockError("invalidInput", "事件的结束时间必须晚于开始时间");
    }
  } else if (input.kind === "todo") {
    if (input.trigger) {
      throw createMockError("invalidInput", "待办不使用触发时间字段");
    }
    if (
      input.startAt !== null &&
      input.startAt !== undefined &&
      input.endAt !== null &&
      input.endAt !== undefined &&
      (input.endAt as number) <= (input.startAt as number)
    ) {
      throw createMockError("invalidInput", "待办的结束时间必须晚于开始时间");
    }
  } else {
    if (input.startAt !== null && input.startAt !== undefined) {
      throw createMockError("invalidInput", "提醒不使用起止时间字段，请通过触发时间表达");
    }
    if (!input.trigger) {
      throw createMockError("invalidInput", "提醒必须提供触发时间");
    }
    validate_trigger(input.trigger);
  }

  if (input.repeatRule) {
    validate_repeat_rule(input, input.repeatRule, now);
  }
  if (input.extraReminder) {
    validate_extra_reminder(input, input.extraReminder);
  }
  return input;
}

// ---------------------------------------------------------------------------
// 展开：与 Rust `repeat.rs` 同一套语义
// ---------------------------------------------------------------------------

interface Span {
  startAt: number;
  endAt: number | null;
  /** 重复待办/事件的上一次边界，用于切分本次实例的附加提醒。 */
  prevBoundary?: number | null;
}

function normalize_repeat(rule: RepeatRule | null | undefined): RepeatRule | null {
  if (!rule) {
    return null;
  }
  if (rule.kind === "custom") {
    return { ...rule, unit: rule.unit ?? "day", interval: Math.max(1, rule.interval ?? 1) };
  }
  return { ...rule, unit: undefined, interval: undefined };
}

function reminder_anchor_date(trigger: TriggerSpec, created: Date): Date | null {
  switch (trigger.dateKind) {
    case "every_day":
      return start_of_day(created);
    case "weekday": {
      // 支持多值（'1,3,5'）：取创建日之后最近的匹配日作为锚点。
      // 只认单值会让多周几的附加提醒直接返回 null、整条不展开（与 Rust 侧同源问题）。
      const weekdays = trigger.dateValue
        .split(/[,，、\s]+/)
        .map((part) => Number(part.trim()))
        .filter((value) => Number.isInteger(value) && value >= 1 && value <= 7);
      if (weekdays.length === 0) {
        return null;
      }
      const candidates = weekdays.map((target) => {
        const delta = (((target - weekday_number(created)) % 7) + 7) % 7;
        const anchor = start_of_day(created);
        anchor.setDate(anchor.getDate() + delta);
        return anchor;
      });
      return candidates.reduce((earliest, item) => (item < earliest ? item : earliest));
    }
    case "day_of_month": {
      const day = Number(trigger.dateValue);
      const month_floor = start_of_day(created);
      for (let ahead = 0; ahead < 1200; ahead += 1) {
        const month_start = add_months(month_floor, ahead);
        if (!month_start) {
          continue;
        }
        if (day > days_in_month(month_start.getFullYear(), month_start.getMonth() + 1)) {
          continue;
        }
        const candidate = new Date(month_start);
        candidate.setDate(day);
        if (candidate >= start_of_day(created)) {
          return candidate;
        }
      }
      return null;
    }
    case "month_day": {
      const parts = /^(\d{2})-(\d{2})$/.exec(trigger.dateValue.trim());
      if (!parts) {
        return null;
      }
      const month = Number(parts[1]);
      const day = Number(parts[2]);
      for (let ahead = 0; ahead < 200; ahead += 1) {
        const candidate = new Date(created.getFullYear() + ahead, month - 1, day, 0, 0, 0, 0);
        if (candidate >= start_of_day(created)) {
          return candidate;
        }
      }
      return null;
    }
    default:
      return null;
  }
}

function step_reminder_date(anchor: Date, rule: RepeatRule, k: number): Date | null {
  if (k === 0) {
    return anchor;
  }
  const result = new Date(anchor);
  switch (rule.kind) {
    case "daily":
      result.setDate(result.getDate() + k);
      return result;
    case "weekly":
      result.setDate(result.getDate() + k * 7);
      return result;
    case "monthly":
      return add_months(anchor, k);
    case "custom": {
      const interval = rule.interval ?? 1;
      if (rule.unit === "week") {
        result.setDate(result.getDate() + k * interval * 7);
        return result;
      }
      if (rule.unit === "month") {
        return add_months(anchor, k * interval);
      }
      result.setDate(result.getDate() + k * interval);
      return result;
    }
    default:
      return null;
  }
}

function is_count_reached(rule: RepeatRule | null, generated: number): boolean {
  return rule?.kind !== undefined && rule.end.kind === "count" && generated >= rule.end.count;
}

function is_until_reached(rule: RepeatRule, occ_start: number): boolean {
  if (rule.end.kind !== "until") {
    return false;
  }
  const until = parse_date(rule.end.date);
  if (!until) {
    return false;
  }
  until.setHours(23, 59, 59, 0);
  return occ_start > until.getTime();
}

function instant_of(date: Date, time_of_day: string): number {
  return date.getTime() + (parse_time_of_day(time_of_day) ?? 0);
}

function reminder_spans(record: ScheduleRecord, from: number, to: number): Span[] {
  const trigger = record.trigger;
  if (!trigger) {
    return [];
  }
  if (trigger.dateKind === "absolute") {
    const date = parse_date(trigger.dateValue);
    const time = parse_time_of_day(trigger.timeOfDay);
    if (!date || time === null) {
      return [];
    }
    const instant = date.getTime() + time;
    return instant >= from && instant <= to ? [{ startAt: instant, endAt: null }] : [];
  }

  const rule = normalize_repeat(record.repeatRule);
  const created_at = record.createdAt;

  // 多周几（'1,3,5'）：与 Rust 侧一致，周期内先按时间排序再消费 count / until。
  const weekday_list = trigger.dateKind === "weekday"
    ? trigger.dateValue
        .split(/[,，、\s]+/)
        .map((part) => Number(part.trim()))
        .filter((value) => Number.isInteger(value) && value >= 1 && value <= 7)
    : [];
  if (weekday_list.length > 1) {
    const cycle_days = multi_weekday_cycle_days(rule);
    const created_day = start_of_day(new Date(created_at));
    // 周期统一锚定创建周的周一，避免创建日不是周一时各周期错位。
    const week_start = new Date(created_day);
    week_start.setDate(week_start.getDate() - (weekday_number(created_day) - 1));
    const spans: Span[] = [];
    let generated = 0;
    for (let cycle = 0; cycle < MAX_EXPAND_STEPS; cycle += 1) {
      const cycle_start = new Date(week_start);
      cycle_start.setDate(cycle_start.getDate() + cycle * cycle_days);
      const cycle_instants = [
        ...new Set(
          weekday_list
            .map((target) => {
              const delta = (((target - weekday_number(cycle_start)) % 7) + 7) % 7;
              const day = new Date(cycle_start);
              day.setDate(day.getDate() + delta);
              return instant_of(day, trigger.timeOfDay);
            })
            .filter((instant) => instant >= created_at),
        ),
      ].sort((left, right) => left - right);
      if (cycle_instants.length === 0) {
        continue;
      }
      if (cycle_instants[0] > to) {
        break;
      }
      for (const instant of cycle_instants) {
        if (instant > to) {
          break;
        }
        if (rule && is_until_reached(rule, instant)) {
          return spans;
        }
        if (is_count_reached(rule, generated)) {
          return spans;
        }
        generated += 1;
        if (instant >= from && spans.length < MAX_OUTPUT_OCCURRENCES) {
          spans.push({ startAt: instant, endAt: null });
        }
      }
    }
    return spans;
  }

  const anchor = reminder_anchor_date(trigger, start_of_day(new Date(record.createdAt)));
  if (!anchor) {
    return [];
  }
  const spans: Span[] = [];
  let generated = 0;
  for (let k = 0; k < MAX_EXPAND_STEPS; k += 1) {
    const date = rule ? step_reminder_date(anchor, rule, k) : k === 0 ? anchor : null;
    if (!date) {
      if (!rule) {
        break;
      }
      continue;
    }
    const instant = instant_of(date, trigger.timeOfDay);
    if (instant > to) {
      break;
    }
    // 相对触发不得早于创建时刻，且不消耗 count。
    if (instant < created_at) {
      continue;
    }
    // 截止日：与次数一样是结束条件，缺了会让 until 退化成 never。
    if (rule && is_until_reached(rule, instant)) {
      break;
    }
    if (is_count_reached(rule, generated)) {
      break;
    }
    generated += 1;
    if (instant >= from && spans.length < MAX_OUTPUT_OCCURRENCES) {
      spans.push({ startAt: instant, endAt: null });
    }
  }
  return spans;
}

/** 多周几展开时一个周期覆盖的天数（对齐 Rust multi_weekday_cycle_days）。 */
function multi_weekday_cycle_days(rule: RepeatRule | null): number {
  if (!rule) {
    return 7;
  }
  if (rule.kind === "weekly") {
    return 7;
  }
  if (rule.kind === "custom") {
    const interval = Math.max(1, rule.interval ?? 1);
    if (rule.unit === "day") {
      return interval;
    }
    if (rule.unit === "month") {
      return 7;
    }
    return interval * 7;
  }
  return 7;
}

function windowed_spans(record: ScheduleRecord, from: number, to: number): Span[] {
  const base_start = record.startAt ?? record.createdAt;
  const duration = record.endAt === null ? null : record.endAt - base_start;
  const rule = normalize_repeat(record.repeatRule);
  if (!rule) {
    const overlaps =
      base_start <= to && (record.endAt === null || record.endAt >= from);
    return overlaps ? [{ startAt: base_start, endAt: record.endAt, prevBoundary: null }] : [];
  }

  const spans: Span[] = [];
  let generated = 0;
  let previous_boundary: number | null = null;
  for (let k = 0; k < MAX_EXPAND_STEPS; k += 1) {
    const occ_start = step_span_start(base_start, rule, k);
    if (occ_start === null) {
      continue;
    }
    if (occ_start > to) {
      break;
    }
    if (is_count_reached(rule, generated)) {
      break;
    }
    if (is_until_reached(rule, occ_start)) {
      break;
    }
    generated += 1;
    const occ_end = duration === null ? null : occ_start + duration;
    if (occ_start <= to && (occ_end === null || occ_end >= from) && spans.length < MAX_OUTPUT_OCCURRENCES) {
      spans.push({ startAt: occ_start, endAt: occ_end, prevBoundary: previous_boundary });
    }
    // 即使本次不在窗口内，也要推进「上一次边界」，供后续实例切分附加提醒。
    previous_boundary =
      record.kind === "todo" ? occ_end : record.kind === "event" ? occ_start : null;
  }
  return spans;
}

function step_span_start(base_start: number, rule: RepeatRule, k: number): number | null {
  if (k === 0) {
    return base_start;
  }
  switch (rule.kind) {
    case "daily":
      return add_local_days_ms(base_start, k);
    case "weekly":
      return add_local_days_ms(base_start, k * 7);
    case "monthly":
      return step_months_ms(base_start, k);
    case "custom": {
      const interval = Math.max(1, rule.interval ?? 1);
      if (rule.unit === "week") {
        return add_local_days_ms(base_start, k * interval * 7);
      }
      if (rule.unit === "month") {
        return step_months_ms(base_start, k * interval);
      }
      return add_local_days_ms(base_start, k * interval);
    }
    default:
      return null;
  }
}

function finalize_extra_instants(instants: number[]): number[] {
  return [...new Set(instants)].sort((left, right) => left - right).slice(0, MAX_EXTRA_REMINDER_TIMES);
}

function extra_instants_between(
  extra: ExtraReminder,
  created_at: number,
  lower: number,
  boundary: number,
  window_end: number,
): number[] {
  const instants: number[] = [];
  if (extra.trigger.dateKind === "absolute") {
    const date = parse_date(extra.trigger.dateValue);
    const time = parse_time_of_day(extra.trigger.timeOfDay);
    if (date && time !== null) {
      const instant = date.getTime() + time;
      if (instant >= lower && instant < boundary) {
        instants.push(instant);
      }
    }
    return instants;
  }

  const created_day = start_of_day(new Date(created_at));
  const upper = Math.min(boundary, window_end + EXTRA_LOOKBACK_MS);
  const rule = normalize_repeat(extra.repeatRule);

  // 多周几：与主提醒共享周期展开，按时间序消费 count / until。
  const weekdays =
    extra.trigger.dateKind === "weekday"
      ? extra.trigger.dateValue
          .split(/[,，、\s]+/)
          .map((part) => Number(part.trim()))
          .filter((value) => Number.isInteger(value) && value >= 1 && value <= 7)
      : [];
  if (weekdays.length > 1) {
    const cycle_days = multi_weekday_cycle_days(rule);
    const week_start = new Date(created_day);
    week_start.setDate(week_start.getDate() - (weekday_number(created_day) - 1));
    let generated = 0;
    for (let cycle = 0; cycle < MAX_EXPAND_STEPS; cycle += 1) {
      const cycle_start = new Date(week_start);
      cycle_start.setDate(cycle_start.getDate() + cycle * cycle_days);
      const cycle_instants = [
        ...new Set(
          weekdays
            .map((target) => {
              const delta = (((target - weekday_number(cycle_start)) % 7) + 7) % 7;
              const day = new Date(cycle_start);
              day.setDate(day.getDate() + delta);
              return instant_of(day, extra.trigger.timeOfDay);
            })
            .filter((instant) => instant >= created_at),
        ),
      ].sort((left, right) => left - right);
      if (cycle_instants.length === 0) {
        continue;
      }
      if (cycle_instants[0] > upper) {
        break;
      }
      for (const instant of cycle_instants) {
        if (instant > upper) {
          break;
        }
        if (rule && is_until_reached(rule, instant)) {
          return finalize_extra_instants(instants);
        }
        if (is_count_reached(rule, generated)) {
          return finalize_extra_instants(instants);
        }
        generated += 1;
        if (instant >= lower && instant < boundary && instants.length < MAX_OUTPUT_OCCURRENCES) {
          instants.push(instant);
        }
      }
    }
    return finalize_extra_instants(instants);
  }

  const anchor = reminder_anchor_date(extra.trigger, created_day);
  if (!anchor) {
    return instants;
  }
  let generated = 0;
  for (let k = 0; k < MAX_EXPAND_STEPS; k += 1) {
    const date = rule ? step_reminder_date(anchor, rule, k) : k === 0 ? anchor : null;
    if (!date) {
      if (!rule) {
        break;
      }
      continue;
    }
    const instant = instant_of(date, extra.trigger.timeOfDay);
    if (instant > upper) {
      break;
    }
    if (instant < created_at) {
      continue;
    }
    if (rule && is_until_reached(rule, instant)) {
      break;
    }
    if (is_count_reached(rule, generated)) {
      break;
    }
    generated += 1;
    if (instant >= lower && instant < boundary && instants.length < MAX_OUTPUT_OCCURRENCES) {
      instants.push(instant);
    }
  }
  return finalize_extra_instants(instants);
}

function build_occurrence(
  record: ScheduleRecord,
  span: Span,
  window_end: number,
  now: number,
): ScheduleOccurrence {
  const is_recurring = record.repeatRule !== null;
  const override_key = String(span.startAt);
  const done =
    record.kind === "todo"
      ? is_recurring
        ? (record.occurrenceOverrides[override_key] ?? false)
        : record.status === "done"
      : false;
  const overdue = record.kind === "todo" && !done && span.endAt !== null && span.endAt < now;
  const status: ScheduleOccurrence["status"] = done
    ? "done"
    : overdue
      ? "overdue"
      : "open";

  const extra_reminder_times = record.extraReminder
    ? (() => {
        const boundary =
          record.kind === "todo" ? span.endAt : record.kind === "event" ? span.startAt : null;
        if (boundary === null) {
          return [];
        }
        // 每次父实例只负责「上一次边界之后 ~ 本次边界之前」的附加提醒；
        // 首次实例从创建时刻起算。
        const lower = Math.max(span.prevBoundary ?? record.createdAt, record.createdAt);
        return extra_instants_between(
          record.extraReminder!,
          record.createdAt,
          lower,
          boundary,
          window_end,
        );
      })()
    : [];

  return {
    occurrenceId: `${record.id}:${span.startAt}`,
    scheduleId: record.id,
    kind: record.kind,
    title: record.title,
    startAt: span.startAt,
    endAt: span.endAt,
    status,
    subtasksTotal: record.subtasks.length,
    subtasksDone: record.subtasks.filter((subtask) => subtask.done).length,
    reminderMethods: record.kind === "reminder" ? record.reminderMethods : [],
    extraReminderTimes: extra_reminder_times,
    isRecurring: is_recurring,
  };
}

function expand_record(
  record: ScheduleRecord,
  from: number,
  to: number,
  now: number,
): ScheduleOccurrence[] {
  const spans = record.kind === "reminder" ? reminder_spans(record, from, to) : windowed_spans(record, from, to);
  return spans.map((span) => build_occurrence(record, span, to, now));
}

/** 展开单条记录（供主动服务等需要自定义窗口的调用方复用同一套语义）。 */
export function expandMockScheduleRecord(
  record: ScheduleRecord,
  from: number,
  to: number,
  now: number,
): ScheduleOccurrence[] {
  return expand_record(record, from, to, now);
}

/** 供主动服务 mock 复用同一套重复展开逻辑（本地时区窗口）。 */
export function expandMockScheduleOccurrences(
  from: number,
  to: number,
  now: number,
  kind?: ScheduleKind | null,
): ScheduleOccurrence[] {
  return loadMockDatabase()
    .schedules.filter((record) => (kind ? record.kind === kind : true))
    .flatMap((record) => expand_record(record, from, to, now))
    .sort((left, right) => left.startAt - right.startAt);
}

// ---------------------------------------------------------------------------
// 命令处理
// ---------------------------------------------------------------------------

function find_record(schedule_id: string): ScheduleRecord {
  const record = loadMockDatabase().schedules.find((item) => item.id === schedule_id);
  if (!record) {
    throw createMockError("notFound", `日程 ${schedule_id} 不存在`);
  }
  return record;
}

function normalize_trigger(trigger: TriggerSpec | null | undefined): TriggerSpec | null {
  if (!trigger) {
    return null;
  }
  const date_value = trigger.dateKind === "every_day" ? "" : trigger.dateValue.trim();
  return { ...trigger, dateValue: date_value, timeOfDay: trigger.timeOfDay.trim() };
}

function build_record(
  input: ScheduleInput,
  id: string,
  created_at: number,
  now: number,
  /** 整体更新时传入原记录：子任务的完成状态要按 id 继承，否则每次编辑都会清零。 */
  existing: ScheduleRecord | null = null,
): ScheduleRecord {
  const start_at =
    input.kind === "reminder"
      ? null
      : input.kind === "todo" && input.startAt == null
        ? created_at
        : (input.startAt ?? null);
  return {
    id,
    kind: input.kind,
    title: input.title.trim(),
    detail: (input.detail ?? "").trim(),
    startAt: start_at,
    endAt: input.kind === "reminder" ? null : (input.endAt ?? null),
    trigger: normalize_trigger(input.trigger),
    repeatRule: normalize_repeat(input.repeatRule ?? null),
    reminderMethods:
      input.kind === "reminder" ? [...(input.reminderMethods ?? [])] : [],
    status: "open",
    // 事件不保留子任务（对齐 Rust normalize_input）。
    subtasks: (input.kind === "event" ? [] : (input.subtasks ?? [])).map((subtask) => {
      const subtask_id = subtask.id?.trim() || generateId();
      // 与 Rust 侧一致：显式 done 优先；没传则按 id 从原记录继承；新增项默认未完成。
      const done =
        subtask.done ??
        existing?.subtasks.find((item) => item.id === subtask_id)?.done ??
        false;
      return {
        id: subtask_id,
        title: subtask.title.trim(),
        note: (subtask.note ?? "").trim(),
        done,
      };
    }),
    occurrenceOverrides: {},
    extraReminder: input.extraReminder
      ? { ...input.extraReminder, trigger: normalize_trigger(input.extraReminder.trigger)! }
      : null,
    attachments: [],
    createdAt: created_at,
    updatedAt: now,
  };
}

function parse_kind(kind: unknown): ScheduleKind | null {
  if (typeof kind !== "string" || kind.trim() === "") {
    return null;
  }
  if (!SCHEDULE_KIND_SET.has(kind)) {
    throw createMockError("invalidInput", `参数 kind 取值非法: ${kind}`);
  }
  return kind as ScheduleKind;
}

function list_schedules(args: MockArgs): ScheduleRecord[] {
  const kind = parse_kind(args.kind);
  const query = typeof args.query === "string" ? args.query.trim() : "";
  const records = loadMockDatabase().schedules;
  return records
    .filter((record) => (kind ? record.kind === kind : true))
    .filter((record) => {
      if (!query) {
        return true;
      }
      return record.title.includes(query) || record.detail.includes(query);
    })
    .sort((left, right) => right.createdAt - left.createdAt);
}

function search_schedules(args: MockArgs): ScheduleRecord[] {
  const query = readString(args, "query");
  const limit = typeof args.limit === "number" ? args.limit : 5;
  if (limit < 1 || limit > MAX_SEARCH_LIMIT) {
    throw createMockError("invalidInput", `参数 limit 必须在 1-${MAX_SEARCH_LIMIT} 之间`);
  }
  return list_schedules({ query })
    .sort((left, right) => right.updatedAt - left.updatedAt)
    .slice(0, limit);
}

function create_schedule(args: MockArgs): ScheduleRecord {
  const now = Date.now();
  const input = validate_schedule_input(args.input, now);
  const record = build_record(input, generateId(), now, now);
  const database = loadMockDatabase();
  database.schedules.push(record);
  saveMockDatabaseNow();
  return record;
}

function update_schedule(args: MockArgs): ScheduleRecord {
  const now = Date.now();
  const schedule_id = readString(args, "scheduleId");
  const existing = find_record(schedule_id);
  const raw_input = { ...(args.input as Record<string, unknown>) };
  // 待办未设置开始时间 → 沿用原值。
  if (raw_input.startAt == null && existing.kind === "todo") {
    raw_input.startAt = existing.startAt;
  }
  const input = validate_schedule_input(raw_input, now);
  const rule_changed =
    JSON.stringify(normalize_repeat(existing.repeatRule)) !==
    JSON.stringify(normalize_repeat(input.repeatRule ?? null));
  // 实例身份由「起点 + 规则」共同决定：起点变了，旧 key 就命中不到新序列的实例。
  // 与 Rust 侧 update_schedule 的清理条件保持一致。
  const start_changed = existing.startAt !== (input.startAt ?? null);

  const rebuilt = build_record(input, existing.id, existing.createdAt, now, existing);
  rebuilt.status = existing.kind === rebuilt.kind ? existing.status : "open";
  rebuilt.attachments = existing.attachments;
  rebuilt.occurrenceOverrides =
    rule_changed || start_changed || existing.kind !== rebuilt.kind
      ? {}
      : existing.occurrenceOverrides;

  const database = loadMockDatabase();
  const index = database.schedules.findIndex((item) => item.id === schedule_id);
  if (index < 0) {
    throw createMockError("notFound", `日程 ${schedule_id} 不存在`);
  }
  database.schedules[index] = rebuilt;
  saveMockDatabaseNow();
  return rebuilt;
}

function delete_schedule(args: MockArgs): { id: string; title: string } {
  const schedule_id = readString(args, "scheduleId");
  const existing = find_record(schedule_id);
  const database = loadMockDatabase();
  database.schedules = database.schedules.filter((item) => item.id !== schedule_id);
  saveMockDatabaseNow();
  return { id: existing.id, title: existing.title };
}

function set_schedule_status(args: MockArgs): ScheduleRecord {
  const schedule_id = readString(args, "scheduleId");
  const status = readString(args, "status");
  if (!STATUS_SET.has(status)) {
    throw createMockError("invalidInput", `参数 status 取值非法: ${status}`);
  }
  const occurrence_start_at =
    typeof args.occurrenceStartAt === "number" ? args.occurrenceStartAt : null;
  const record = find_record(schedule_id);
  if (record.kind !== "todo") {
    throw createMockError("invalidInput", "只有待办支持完成状态");
  }
  const now = Date.now();
  if (record.repeatRule) {
    if (occurrence_start_at === null) {
      throw createMockError(
        "invalidInput",
        "重复日程需要指定某一次的开始时间（occurrenceStartAt）",
      );
    }
    // occurrenceStartAt 必须是该重复规则真实展开出的某一次开始，避免脏 key 落库。
    const valid_occurrence = expand_record(
      record,
      occurrence_start_at,
      occurrence_start_at,
      now,
    ).some((occurrence) => occurrence.startAt === occurrence_start_at);
    if (!valid_occurrence) {
      throw createMockError(
        "invalidInput",
        "occurrenceStartAt 不是该重复待办的有效实例开始时间",
      );
    }
    const key = String(occurrence_start_at);
    if (status === "done") {
      record.occurrenceOverrides[key] = true;
    } else {
      delete record.occurrenceOverrides[key];
    }
  } else {
    record.status = status as TodoStatus;
  }
  record.updatedAt = now;
  saveMockDatabaseNow();
  return record;
}

function set_subtask_status(args: MockArgs): ScheduleRecord {
  const schedule_id = readString(args, "scheduleId");
  const subtask_id = readString(args, "subtaskId");
  const record = find_record(schedule_id);
  const subtask = record.subtasks.find((item) => item.id === subtask_id);
  if (!subtask) {
    throw createMockError("notFound", `子任务 ${subtask_id} 不存在`);
  }
  subtask.done = args.done === true;
  record.updatedAt = Date.now();
  saveMockDatabaseNow();
  return record;
}

function list_schedule_occurrences(args: MockArgs): ScheduleOccurrence[] {
  const from = typeof args.from === "number" ? args.from : NaN;
  const to = typeof args.to === "number" ? args.to : NaN;
  if (!Number.isFinite(from) || !Number.isFinite(to)) {
    throw createMockError("invalidInput", "缺少窗口起点/终点");
  }
  if (to < from) {
    throw createMockError("invalidInput", "查询窗口结束必须不早于起点");
  }
  if (to - from > MAX_RANGE_SPAN_MS) {
    throw createMockError("invalidInput", "查询窗口不能超过 366 天");
  }
  const kind = parse_kind(args.kind);
  const limit =
    typeof args.limit === "number" ? Math.min(Math.max(1, args.limit), MAX_OCCURRENCE_LIMIT) : 100;
  const now = Date.now();
  const occurrences = loadMockDatabase()
    .schedules.filter((record) => (kind ? record.kind === kind : true))
    .flatMap((record) => expand_record(record, from, to, now))
    .sort((left, right) => left.startAt - right.startAt);
  return occurrences.slice(0, limit);
}

function add_schedule_attachment(args: MockArgs): ScheduleRecord {
  const schedule_id = readString(args, "scheduleId");
  const record = find_record(schedule_id);
  if (record.attachments.length >= MAX_ATTACHMENTS) {
    throw createMockError("invalidInput", `单条日程最多 ${MAX_ATTACHMENTS} 个附件`);
  }
  const name = (args.name as string | undefined)?.trim() || "attachment";
  const total = record.attachments.reduce((sum, item) => sum + item.size, 0);
  const size = typeof args.size === "number" ? args.size : 0;
  if (total + size > MAX_ATTACHMENT_TOTAL_BYTES) {
    throw createMockError("invalidInput", "日程附件合计超过 200MB 上限");
  }
  record.attachments.push({
    id: generateId(),
    name,
    size,
    storedName: `${generateId()}_${name}`,
    addedAt: Date.now(),
  } satisfies ScheduleAttachment);
  record.updatedAt = Date.now();
  saveMockDatabaseNow();
  return record;
}

function remove_schedule_attachment(args: MockArgs): ScheduleRecord {
  const schedule_id = readString(args, "scheduleId");
  const attachment_id = readString(args, "attachmentId");
  const record = find_record(schedule_id);
  const index = record.attachments.findIndex((item) => item.id === attachment_id);
  if (index < 0) {
    throw createMockError("notFound", `附件 ${attachment_id} 不存在`);
  }
  record.attachments.splice(index, 1);
  record.updatedAt = Date.now();
  saveMockDatabaseNow();
  return record;
}

export const schedule_command_handlers: Record<string, MockHandler> = {
  list_schedules,
  search_schedules,
  get_schedule: (args) => find_record(readString(args, "scheduleId")),
  create_schedule,
  update_schedule,
  delete_schedule,
  set_schedule_status,
  set_subtask_status,
  list_schedule_occurrences,
  add_schedule_attachment,
  remove_schedule_attachment,
  // 浏览器预览没有本地文件可打开；保持命令存在但不做任何事。
  open_schedule_attachment: () => undefined,
};

// 供内置日程 MCP 相关展示与调试使用的常量。
export const MOCK_BUILTIN_SCHEDULE_SERVER_ID = BUILTIN_SCHEDULE_SERVER_ID;

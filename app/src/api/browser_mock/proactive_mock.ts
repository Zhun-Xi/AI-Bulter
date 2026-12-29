import type {
  DataRequirement,
  MatchedWidget,
  ProactiveCondition,
  ProactiveHomeState,
  ProactiveRule,
  ProactiveScheduleItem,
  ProactiveServiceRegistration,
  ProactiveServiceView,
  ProactiveTrigger,
  ScheduleOccurrence,
} from "@/types/domain";
import {
  BUILTIN_SCHEDULE_SERVER_ID,
  PROACTIVE_FIRST_OPEN_DATE_KEY,
  createMockError,
  listTempSessionRecords,
  loadMockDatabase,
  saveMockDatabaseNow,
} from "./mock_state";
import type { MockArgs, MockHandler } from "./mock_state";
import { expandMockScheduleOccurrences, expandMockScheduleRecord } from "./schedule_mock";

const MINUTE_MS = 60_000;
const DAY_MS = 86_400_000;
const EVENT_LOOKAROUND_DAYS = 30;
const LEAD_MINUTES = 60;
const EVENING_FROM = "18:00";
const EVENING_TO = "24:00";
const SCHEDULE_SERVICE_ID = "builtin-schedule.home";

const SCHEDULE_HOME_SERVICE: ProactiveServiceRegistration = {
  id: SCHEDULE_SERVICE_ID,
  pluginId: BUILTIN_SCHEDULE_SERVER_ID,
  name: "日程主动服务",
  description: "在合适的时机把今天、明天和即将开始的事件整理到首页。",
  data: [
    { key: "today", provider: "schedule.occurrences", params: { day: "today" } },
    { key: "tomorrow", provider: "schedule.occurrences", params: { day: "tomorrow" } },
    { key: "next", provider: "schedule.next", params: {} },
    { key: "overdue", provider: "schedule.overdue", params: { limit: 5 } },
  ],
  rules: [
    {
      id: "today_first_open",
      when: {
        kind: "app_open_day_has_items",
        dataKey: "today",
        firstOpenOnly: true,
      },
      widgets: [
        {
          key: "today_day",
          type: "schedule_day",
          size: "2x1",
          priority: 30,
          props: {
            dayLabel: "今天",
            date: { $ref: "today.date" },
            occurrences: { $ref: "today.occurrences" },
          },
        },
      ],
    },
    {
      id: "tomorrow_evening_open",
      when: {
        kind: "app_open_day_has_items",
        dataKey: "tomorrow",
        dayPart: { from: EVENING_FROM, to: EVENING_TO },
      },
      widgets: [
        {
          key: "tomorrow_day",
          type: "schedule_day",
          size: "2x1",
          priority: 20,
          props: {
            dayLabel: "明天",
            date: { $ref: "tomorrow.date" },
            occurrences: { $ref: "tomorrow.occurrences" },
          },
        },
      ],
    },
    {
      id: "upcoming_event_in_gap",
      when: {
        kind: "ongoing_or_upcoming_event",
        dataKey: "next",
        nextKind: "event",
        maxLeadMinutes: LEAD_MINUTES,
      },
      widgets: [
        {
          key: "next_event",
          type: "schedule_event",
          size: "1x1",
          priority: 40,
          props: {
            event: { $ref: "next.focusEvent" },
            now: { $ref: "next.now" },
          },
        },
      ],
    },
    {
      id: "reminder_due_soon",
      when: {
        kind: "item_within_window",
        dataKey: "next",
        itemField: "focusReminder",
        timeField: "startAt",
        beforeMinutes: 30,
        afterMinutes: 15,
      },
      widgets: [
        {
          key: "reminder_due",
          type: "schedule_reminder",
          size: "1x1",
          priority: 45,
          props: {
            now: { $ref: "next.now" },
            reminder: { $ref: "next.focusReminder" },
          },
        },
      ],
    },
    {
      id: "todo_due_soon",
      when: {
        kind: "item_within_window",
        dataKey: "next",
        itemField: "focusDueTodo",
        timeField: "endAt",
        beforeMinutes: 120,
      },
      widgets: [
        {
          key: "deadline_soon",
          type: "schedule_deadline",
          size: "1x1",
          priority: 38,
          props: {
            now: { $ref: "next.now" },
            todo: { $ref: "next.focusDueTodo" },
          },
        },
      ],
    },
    {
      id: "overdue_todos_present",
      when: {
        kind: "count_at_least",
        dataKey: "overdue",
        path: "total",
        min: 1,
      },
      widgets: [
        {
          key: "overdue_todos",
          type: "schedule_overdue",
          size: "2x1",
          priority: 35,
          props: {
            now: { $ref: "overdue.now" },
            total: { $ref: "overdue.total" },
            items: { $ref: "overdue.items" },
          },
        },
      ],
    },
  ],
};

// ---------------------------------------------------------------------------
// 本地日期/时间工具（与 Rust chrono Local 语义对齐）
// ---------------------------------------------------------------------------

function startOfLocalDay(ms: number): number {
  const date = new Date(ms);
  return new Date(date.getFullYear(), date.getMonth(), date.getDate(), 0, 0, 0, 0).getTime();
}

function addLocalDays(day_start: number, days: number): number {
  const date = new Date(day_start);
  return new Date(
    date.getFullYear(),
    date.getMonth(),
    date.getDate() + days,
    0,
    0,
    0,
    0,
  ).getTime();
}

function formatLocalDate(ms: number): string {
  const date = new Date(ms);
  const year = date.getFullYear();
  const month = String(date.getMonth() + 1).padStart(2, "0");
  const day = String(date.getDate()).padStart(2, "0");
  return `${year}-${month}-${day}`;
}

/** "HH:MM"（含 "24:00"）→ 当天毫秒偏移；非法返回 NaN。 */
function parseHmToMs(value: string): number {
  const match = /^(\d{1,2}):(\d{2})$/.exec(value.trim());
  if (!match) {
    return NaN;
  }
  const hour = Number(match[1]);
  const minute = Number(match[2]);
  if (hour > 24 || minute > 59 || (hour === 24 && minute !== 0)) {
    return NaN;
  }
  return hour * 60 * MINUTE_MS + minute * MINUTE_MS;
}

// ---------------------------------------------------------------------------
// 数据提供者：schedule.occurrences / schedule.next
// ---------------------------------------------------------------------------

function toProactiveItem(
  occurrence: ScheduleOccurrence,
  detail: string,
): ProactiveScheduleItem {
  return {
    occurrenceId: occurrence.occurrenceId,
    scheduleId: occurrence.scheduleId,
    kind: occurrence.kind,
    title: occurrence.title,
    detail,
    startAt: occurrence.startAt,
    endAt: occurrence.endAt,
    status: occurrence.status,
    subtasksTotal: occurrence.subtasksTotal,
    subtasksDone: occurrence.subtasksDone,
    isRecurring: occurrence.isRecurring,
  };
}

function scheduleDetailMap(): Map<string, string> {
  return new Map(
    loadMockDatabase().schedules.map((record) => [record.id, record.detail]),
  );
}

function resolveScheduleOccurrences(
  day: "today" | "tomorrow",
  now: number,
): { date: string; occurrences: ProactiveScheduleItem[] } {
  const today_start = startOfLocalDay(now);
  const day_start = day === "tomorrow" ? addLocalDays(today_start, 1) : today_start;
  const day_end = addLocalDays(day_start, 1);
  const details = scheduleDetailMap();
  const occurrences = expandMockScheduleOccurrences(day_start, day_end, now)
    .filter((occurrence) => !(occurrence.kind === "todo" && occurrence.status === "done"))
    .map((occurrence) =>
      toProactiveItem(occurrence, details.get(occurrence.scheduleId) ?? ""),
    );
  return { date: formatLocalDate(day_start), occurrences };
}

interface ScheduleNextResult {
  data: {
    now: number;
    insideEvent: boolean;
    currentEvent: ProactiveScheduleItem | null;
    nextEvent: ProactiveScheduleItem | null;
    focusEvent: ProactiveScheduleItem | null;
    focusReminder: ProactiveScheduleItem | null;
    focusDueTodo: ProactiveScheduleItem | null;
  };
  insideEventEndAt: number | null;
}

const REMINDER_RECENT_GRACE_MS = 15 * MINUTE_MS;

function resolveScheduleOverdue(
  params: Record<string, unknown>,
  now: number,
): { now: number; total: number; items: ProactiveScheduleItem[] } {
  const raw_limit =
    typeof params.limit === "number" && Number.isFinite(params.limit)
      ? Math.trunc(params.limit)
      : 5;
  const limit = Math.min(20, Math.max(1, raw_limit));
  const max_range_span_ms = 366 * DAY_MS;
  const past_start = now - max_range_span_ms;
  const overdue: { occurrence: ReturnType<typeof expandMockScheduleRecord>[number]; detail: string }[] =
    [];
  for (const record of loadMockDatabase().schedules) {
    if (record.kind !== "todo") {
      continue;
    }
    const occurrences =
      record.repeatRule === null
        ? (() => {
            // 一次性待办不限制时间跨度：直接以截止时刻为窗口起点展开。
            const end_at = record.endAt ?? now;
            return expandMockScheduleRecord(record, end_at, Math.max(now, end_at), now);
          })()
        : // 周期待办按实例逐一判定逾期（最多回看一年）。
          expandMockScheduleRecord(record, past_start, now, now);
    for (const occurrence of occurrences) {
      if (occurrence.status === "overdue") {
        overdue.push({ occurrence, detail: record.detail });
      }
    }
  }
  // 最近逾期在前，更早的通过「还有 N 项」提示。
  overdue.sort((left, right) => {
    const end_diff =
      (right.occurrence.endAt ?? Number.MIN_SAFE_INTEGER) -
      (left.occurrence.endAt ?? Number.MIN_SAFE_INTEGER);
    if (end_diff !== 0) {
      return end_diff;
    }
    const start_diff = right.occurrence.startAt - left.occurrence.startAt;
    if (start_diff !== 0) {
      return start_diff;
    }
    return right.occurrence.occurrenceId.localeCompare(left.occurrence.occurrenceId);
  });
  const items: ProactiveScheduleItem[] = overdue
    .slice(0, limit)
    .map(({ occurrence, detail }) => toProactiveItem(occurrence, detail));
  return { now, total: overdue.length, items };
}

function resolveScheduleNext(now: number): ScheduleNextResult {
  const details = scheduleDetailMap();
  const events = expandMockScheduleOccurrences(
    now - EVENT_LOOKAROUND_DAYS * DAY_MS,
    now + EVENT_LOOKAROUND_DAYS * DAY_MS,
    now,
    "event",
  );
  // 多个事件重叠时取最近开始的一场，作为「正在进行」的当前事件。
  const inside =
    [...events]
      .reverse()
      .find(
        (occurrence) =>
          occurrence.startAt <= now &&
          occurrence.endAt !== null &&
          now < occurrence.endAt,
      ) ?? null;
  const next = events.find((occurrence) => occurrence.startAt > now) ?? null;
  const current_item = inside
    ? toProactiveItem(inside, details.get(inside.scheduleId) ?? "")
    : null;
  const next_item = next ? toProactiveItem(next, details.get(next.scheduleId) ?? "") : null;

  // 提醒：最近 15 分钟内优先，否则取未来 24 小时内最近一条。
  const reminder_past_start = now - REMINDER_RECENT_GRACE_MS;
  const recent_reminder =
    expandMockScheduleOccurrences(reminder_past_start, now, now, "reminder")
      .filter(
        (occurrence) =>
          occurrence.startAt >= reminder_past_start && occurrence.startAt <= now,
      )
      .sort((left, right) => right.startAt - left.startAt)[0] ?? null;
  const next_reminder =
    expandMockScheduleOccurrences(now, now + DAY_MS, now, "reminder")
      .filter((occurrence) => occurrence.startAt > now)
      .sort((left, right) => left.startAt - right.startAt)[0] ?? null;
  const focus_reminder = recent_reminder ?? next_reminder;
  const focus_reminder_item = focus_reminder
    ? toProactiveItem(focus_reminder, details.get(focus_reminder.scheduleId) ?? "")
    : null;

  // 待办截止：未完成、有截止时间且 endAt > now 的最近一条。
  const future_todos = expandMockScheduleOccurrences(now, now + DAY_MS, now, "todo");
  const focus_due_todo =
    future_todos
      .filter(
        (occurrence) =>
          occurrence.status !== "done" &&
          occurrence.endAt !== null &&
          occurrence.endAt > now,
      )
      .sort(
        (left, right) => (left.endAt as number) - (right.endAt as number),
      )[0] ?? null;
  const focus_due_todo_item = focus_due_todo
    ? toProactiveItem(focus_due_todo, details.get(focus_due_todo.scheduleId) ?? "")
    : null;

  return {
    data: {
      now,
      insideEvent: inside !== null,
      currentEvent: current_item,
      nextEvent: next_item,
      focusEvent: current_item ?? next_item,
      focusReminder: focus_reminder_item,
      focusDueTodo: focus_due_todo_item,
    },
    insideEventEndAt: inside?.endAt ?? null,
  };
}

function resolveProvider(
  provider: string,
  params: Record<string, unknown>,
  now: number,
): unknown {
  if (provider === "schedule.occurrences") {
    const day = params.day === "tomorrow" ? "tomorrow" : params.day === "today" ? "today" : null;
    if (!day) {
      throw new Error(`schedule.occurrences 参数非法: ${String(params.day)}`);
    }
    return resolveScheduleOccurrences(day, now);
  }
  if (provider === "schedule.next") {
    return resolveScheduleNext(now).data;
  }
  if (provider === "schedule.overdue") {
    return resolveScheduleOverdue(params, now);
  }
  throw new Error(`未知数据提供者 ${provider}`);
}

// ---------------------------------------------------------------------------
// 条件求值与 props $ref 解析
// ---------------------------------------------------------------------------

function resolveFieldPath(root: unknown, path: string): unknown {
  if (!path) {
    return root;
  }
  let current: unknown = root;
  for (const segment of path.split(".")) {
    if (segment === "") {
      return undefined;
    }
    if (Array.isArray(current)) {
      const index = Number(segment);
      if (!Number.isInteger(index) || index < 0 || index >= current.length) {
        return undefined;
      }
      current = current[index];
    } else if (current && typeof current === "object") {
      const record = current as Record<string, unknown>;
      if (!(segment in record)) {
        return undefined;
      }
      current = record[segment];
    } else {
      return undefined;
    }
  }
  return current;
}

function matchesOptionalWindow(
  condition: {
    dayPart?: { from: string; to: string };
    firstOpenOnly?: boolean;
  },
  now: number,
  first_open_today: boolean,
): boolean {
  if (condition.firstOpenOnly === true && !first_open_today) {
    return false;
  }
  if (condition.dayPart) {
    const from_ms = parseHmToMs(condition.dayPart.from);
    const to_ms = parseHmToMs(condition.dayPart.to);
    if (!Number.isFinite(from_ms) || !Number.isFinite(to_ms)) {
      return false;
    }
    const now_of_day = now - startOfLocalDay(now);
    if (now_of_day < from_ms || now_of_day >= to_ms) {
      return false;
    }
  }
  return true;
}

function evaluateCondition(
  condition: ProactiveCondition,
  data: Record<string, unknown>,
  now: number,
  first_open_today: boolean,
): boolean {
  if (condition.kind === "app_open_day_has_items") {
    const result = data[condition.dataKey] as
      | { occurrences?: ProactiveScheduleItem[] }
      | undefined;
    if (!result || !Array.isArray(result.occurrences)) {
      return false;
    }
    if (result.occurrences.length === 0) {
      return false;
    }
    if (condition.firstOpenOnly === true && !first_open_today) {
      return false;
    }
    if (condition.dayPart) {
      const from_ms = parseHmToMs(condition.dayPart.from);
      const to_ms = parseHmToMs(condition.dayPart.to);
      if (!Number.isFinite(from_ms) || !Number.isFinite(to_ms)) {
        return false;
      }
      const now_of_day = now - startOfLocalDay(now);
      if (now_of_day < from_ms || now_of_day >= to_ms) {
        return false;
      }
    }
    return true;
  }
  if (condition.kind === "gap_before_next") {
    const result = data[condition.dataKey] as
      | { insideEvent?: boolean; nextEvent?: ProactiveScheduleItem | null }
      | undefined;
    if (!result) {
      return false;
    }
    if (result.insideEvent !== false) {
      return false;
    }
    const next_event = result.nextEvent;
    if (!next_event) {
      return false;
    }
    if (next_event.kind !== condition.nextKind) {
      return false;
    }
    const delta = next_event.startAt - now;
    return delta > 0 && delta <= condition.maxLeadMinutes * MINUTE_MS;
  }
  if (condition.kind === "ongoing_or_upcoming_event") {
    const result = data[condition.dataKey] as
      | {
          insideEvent?: boolean;
          currentEvent?: ProactiveScheduleItem | null;
          nextEvent?: ProactiveScheduleItem | null;
        }
      | undefined;
    if (!result) {
      return false;
    }
    const current_event = result.currentEvent;
    if (
      current_event &&
      current_event.kind === condition.nextKind &&
      current_event.startAt <= now &&
      (current_event.endAt === null || now < current_event.endAt)
    ) {
      return true;
    }
    if (result.insideEvent !== false) {
      return false;
    }
    const next_event = result.nextEvent;
    if (!next_event || next_event.kind !== condition.nextKind) {
      return false;
    }
    const delta = next_event.startAt - now;
    return delta > 0 && delta <= condition.maxLeadMinutes * MINUTE_MS;
  }
  if (condition.kind === "count_at_least") {
    if (!matchesOptionalWindow(condition, now, first_open_today)) {
      return false;
    }
    const result = data[condition.dataKey];
    if (result === undefined) {
      return false;
    }
    const path = condition.path?.trim();
    const target = path ? resolveFieldPath(result, path) : result;
    return typeof target === "number" && Number.isFinite(target) && target >= condition.min;
  }
  if (condition.kind === "item_within_window") {
    if (!matchesOptionalWindow(condition, now, first_open_today)) {
      return false;
    }
    if (condition.timeField !== "startAt" && condition.timeField !== "endAt") {
      return false;
    }
    const result = data[condition.dataKey];
    if (!result || typeof result !== "object") {
      return false;
    }
    const item = (result as Record<string, unknown>)[condition.itemField];
    if (!item || typeof item !== "object") {
      return false;
    }
    const at = (item as Record<string, unknown>)[condition.timeField];
    if (typeof at !== "number" || !Number.isFinite(at)) {
      return false;
    }
    const delta = at - now;
    return (
      delta <= condition.beforeMinutes * MINUTE_MS &&
      delta >= -(condition.afterMinutes ?? 0) * MINUTE_MS
    );
  }
  if (condition.kind === "elapsed_between") {
    if (!matchesOptionalWindow(condition, now, first_open_today)) {
      return false;
    }
    const result = data[condition.dataKey];
    if (result === undefined) {
      return false;
    }
    const timestamp = resolveFieldPath(result, condition.field);
    if (typeof timestamp !== "number" || !Number.isFinite(timestamp)) {
      return false;
    }
    const age = now - timestamp;
    if (age < condition.minMinutes * MINUTE_MS) {
      return false;
    }
    if (
      condition.maxMinutes !== undefined &&
      age > condition.maxMinutes * MINUTE_MS
    ) {
      return false;
    }
    return true;
  }
  return false;
}

class MissingRefError extends Error {}

function resolveRef(ref: string, data: Record<string, unknown>): unknown {
  const segments = ref.split(".");
  const key = segments[0];
  if (!key || !(key in data)) {
    throw new MissingRefError(ref);
  }
  let current: unknown = data[key];
  for (let index = 1; index < segments.length; index += 1) {
    const segment = segments[index];
    if (current === null || current === undefined) {
      throw new MissingRefError(ref);
    }
    if (Array.isArray(current)) {
      const array_index = Number(segment);
      if (
        !Number.isInteger(array_index) ||
        array_index < 0 ||
        array_index >= current.length
      ) {
        throw new MissingRefError(ref);
      }
      current = current[array_index];
    } else if (typeof current === "object") {
      const record = current as Record<string, unknown>;
      if (!(segment in record)) {
        throw new MissingRefError(ref);
      }
      current = record[segment];
    } else {
      throw new MissingRefError(ref);
    }
  }
  if (current === undefined) {
    throw new MissingRefError(ref);
  }
  return current;
}

function resolveProps(value: unknown, data: Record<string, unknown>): unknown {
  if (Array.isArray(value)) {
    return value.map((item) => resolveProps(item, data));
  }
  if (value && typeof value === "object") {
    const record = value as Record<string, unknown>;
    if (typeof record.$ref === "string") {
      return resolveRef(record.$ref, data);
    }
    const resolved: Record<string, unknown> = {};
    for (const [key, item] of Object.entries(record)) {
      resolved[key] = resolveProps(item, data);
    }
    return resolved;
  }
  return value;
}

// ---------------------------------------------------------------------------
// 求值、聚合与 nextEvaluationAt
// ---------------------------------------------------------------------------

function computeNextEvaluationAt(now: number, schedule_enabled: boolean): number {
  const candidates: number[] = [];
  const today_start = startOfLocalDay(now);
  const tomorrow_start = addLocalDays(today_start, 1);
  candidates.push(tomorrow_start);
  const today_evening = today_start + parseHmToMs(EVENING_FROM);
  if (today_evening > now) {
    candidates.push(today_evening);
  }
  candidates.push(tomorrow_start + parseHmToMs(EVENING_FROM));
  if (schedule_enabled) {
    const next_info = resolveScheduleNext(now);
    const next_event = next_info.data.nextEvent;
    if (next_event) {
      const lead_at = next_event.startAt - LEAD_MINUTES * MINUTE_MS;
      if (lead_at > now) {
        candidates.push(lead_at);
      }
      if (next_event.startAt > now) {
        candidates.push(next_event.startAt);
      }
      if (next_event.endAt !== null && next_event.endAt > now) {
        candidates.push(next_event.endAt);
      }
    }
    if (next_info.insideEventEndAt !== null && next_info.insideEventEndAt > now) {
      candidates.push(next_info.insideEventEndAt);
    }
    const focus_reminder = next_info.data.focusReminder;
    if (focus_reminder) {
      for (const candidate of [
        focus_reminder.startAt - 30 * MINUTE_MS,
        focus_reminder.startAt,
        focus_reminder.startAt + 15 * MINUTE_MS,
      ]) {
        if (candidate > now) {
          candidates.push(candidate);
        }
      }
    }
    const focus_due_todo = next_info.data.focusDueTodo;
    if (focus_due_todo && focus_due_todo.endAt !== null) {
      for (const candidate of [
        focus_due_todo.endAt - 120 * MINUTE_MS,
        focus_due_todo.endAt,
      ]) {
        if (candidate > now) {
          candidates.push(candidate);
        }
      }
    }
  }
  const future = candidates.filter((candidate) => candidate > now);
  if (future.length === 0) {
    return now + MINUTE_MS;
  }
  return Math.min(...future);
}

function isNewUser(): boolean {
  const database = loadMockDatabase();
  const has_persistent_user = database.conversations.some((record) =>
    record.nodes.some((node) => node.role === "user"),
  );
  if (has_persistent_user) {
    return false;
  }
  return !listTempSessionRecords().some((record) =>
    record.nodes.some((node) => node.role === "user"),
  );
}

function evaluateProactiveHome(
  trigger: ProactiveTrigger,
  now: number,
): ProactiveHomeState {
  const database = loadMockDatabase();
  const today = formatLocalDate(now);
  let first_open_today = false;
  if (trigger === "home_open") {
    const stored = database.app_settings[PROACTIVE_FIRST_OPEN_DATE_KEY];
    first_open_today = stored !== today;
    if (stored !== today) {
      database.app_settings = {
        ...database.app_settings,
        [PROACTIVE_FIRST_OPEN_DATE_KEY]: today,
      };
      saveMockDatabaseNow();
    }
  }

  if (isNewUser()) {
    return {
      state: "welcome",
      reason: "new_user",
      generatedAt: now,
      nextEvaluationAt: null,
    };
  }

  const schedule_enabled = database.plugins.some(
    (plugin) => plugin.id === BUILTIN_SCHEDULE_SERVER_ID && plugin.enabled,
  );
  const services: ProactiveServiceRegistration[] = schedule_enabled
    ? [SCHEDULE_HOME_SERVICE]
    : [];
  if (services.length === 0) {
    return {
      state: "welcome",
      reason: "no_services",
      generatedAt: now,
      nextEvaluationAt: null,
    };
  }

  interface MatchedEntry {
    widget: MatchedWidget;
    service_index: number;
    rule_index: number;
    widget_index: number;
  }
  const matched: MatchedEntry[] = [];
  for (let service_index = 0; service_index < services.length; service_index += 1) {
    const service = services[service_index];
    const data: Record<string, unknown> = {};
    const provider_cache = new Map<string, unknown>();
    for (const requirement of service.data as DataRequirement[]) {
      const cache_key = `${requirement.provider}:${JSON.stringify(requirement.params)}`;
      if (!provider_cache.has(cache_key)) {
        try {
          provider_cache.set(
            cache_key,
            resolveProvider(requirement.provider, requirement.params, now),
          );
        } catch {
          provider_cache.set(cache_key, undefined);
        }
      }
      const resolved = provider_cache.get(cache_key);
      if (resolved !== undefined) {
        data[requirement.key] = resolved;
      }
    }
    for (let rule_index = 0; rule_index < service.rules.length; rule_index += 1) {
      const rule: ProactiveRule = service.rules[rule_index];
      if (!(rule.when.dataKey in data)) {
        continue;
      }
      if (!evaluateCondition(rule.when, data, now, first_open_today)) {
        continue;
      }
      for (
        let widget_index = 0;
        widget_index < rule.widgets.length;
        widget_index += 1
      ) {
        const activation = rule.widgets[widget_index];
        let props: Record<string, unknown>;
        try {
          const resolved = resolveProps(activation.props, data);
          if (!resolved || typeof resolved !== "object" || Array.isArray(resolved)) {
            continue;
          }
          props = resolved as Record<string, unknown>;
        } catch {
          // 缺失路径：跳过该激活项。
          continue;
        }
        matched.push({
          widget: {
            instanceId: `${service.id}:${activation.key}`,
            serviceId: service.id,
            serviceName: service.name,
            pluginId: service.pluginId,
            ruleId: rule.id,
            type: activation.type,
            size: activation.size,
            priority: activation.priority ?? 0,
            props,
          },
          service_index,
          rule_index,
          widget_index,
        });
      }
    }
  }

  const dedup = new Map<string, MatchedEntry>();
  for (const entry of matched) {
    const existing = dedup.get(entry.widget.instanceId);
    if (!existing || entry.widget.priority > existing.widget.priority) {
      dedup.set(entry.widget.instanceId, entry);
    }
  }
  const entries = Array.from(dedup.values()).sort(
    (left, right) =>
      right.widget.priority - left.widget.priority ||
      left.service_index - right.service_index ||
      left.rule_index - right.rule_index ||
      left.widget_index - right.widget_index,
  );
  const widgets = entries.map((entry) => entry.widget);
  const next_evaluation_at = computeNextEvaluationAt(now, schedule_enabled);
  if (widgets.length === 0) {
    return {
      state: "idle",
      serviceCount: services.length,
      generatedAt: now,
      nextEvaluationAt: next_evaluation_at,
    };
  }
  return {
    state: "matched",
    serviceCount: services.length,
    widgets,
    generatedAt: now,
    nextEvaluationAt: next_evaluation_at,
  };
}

function listProactiveServices(): ProactiveServiceView[] {
  const database = loadMockDatabase();
  const enabled = database.plugins.some(
    (plugin) => plugin.id === BUILTIN_SCHEDULE_SERVER_ID && plugin.enabled,
  );
  return [
    {
      id: SCHEDULE_HOME_SERVICE.id,
      pluginId: SCHEDULE_HOME_SERVICE.pluginId,
      name: SCHEDULE_HOME_SERVICE.name,
      description: SCHEDULE_HOME_SERVICE.description,
      enabled,
      dataKeys: SCHEDULE_HOME_SERVICE.data.map((item) => item.key),
      dataProviders: Array.from(
        new Set(SCHEDULE_HOME_SERVICE.data.map((item) => item.provider)),
      ),
      ruleCount: SCHEDULE_HOME_SERVICE.rules.length,
    },
  ];
}

function parseTrigger(value: unknown): ProactiveTrigger {
  if (
    value === "home_open" ||
    value === "foreground" ||
    value === "data_change" ||
    value === "clock"
  ) {
    return value;
  }
  throw createMockError("invalidInput", `未知的主动服务触发类型: ${String(value)}`);
}

export const proactive_command_handlers: Record<string, MockHandler> = {
  resolve_proactive_home: (args: MockArgs) =>
    evaluateProactiveHome(parseTrigger(args.trigger), Date.now()),
  list_proactive_services: () => listProactiveServices(),
};

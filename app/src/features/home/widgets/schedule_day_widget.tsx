import type { CSSProperties } from "react";
import type { ProactiveScheduleItem, WidgetSize } from "@/types/domain";
import { cn } from "@/shared/lib/cn";

const HOUR_MS = 60 * 60 * 1000;
const DEFAULT_EVENT_DURATION_MS = 30 * 60 * 1000;

export interface ScheduleDayWidgetProps {
  size: WidgetSize;
  props: unknown;
}

interface ScheduleDayData {
  dayLabel: string;
  date: string;
  occurrences: ProactiveScheduleItem[];
}

function isScheduleItem(value: unknown): value is ProactiveScheduleItem {
  if (!value || typeof value !== "object") {
    return false;
  }
  const item = value as Record<string, unknown>;
  return (
    typeof item.title === "string" &&
    typeof item.startAt === "number" &&
    (item.kind === "todo" || item.kind === "reminder" || item.kind === "event")
  );
}

function readData(raw: unknown): ScheduleDayData {
  const record = raw && typeof raw === "object" ? (raw as Record<string, unknown>) : {};
  const day_label = typeof record.dayLabel === "string" ? record.dayLabel : "今天";
  const date = typeof record.date === "string" ? record.date : "";
  const occurrences = Array.isArray(record.occurrences)
    ? record.occurrences.filter(isScheduleItem)
    : [];
  return { dayLabel: day_label, date, occurrences };
}

function parseDateParts(date: string): { year: number; month: number; day: number } | null {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(date.trim());
  if (!match) {
    return null;
  }
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  if (!Number.isFinite(year) || !Number.isFinite(month) || !Number.isFinite(day)) {
    return null;
  }
  return { year, month, day };
}

function formatMonthDay(date: string): string {
  const parts = parseDateParts(date);
  if (!parts) {
    return date;
  }
  return `${parts.month}月${parts.day}日`;
}

function resolveDayBounds(date: string): { start: number; end: number } | null {
  const parts = parseDateParts(date);
  if (!parts) {
    return null;
  }
  const start = new Date(parts.year, parts.month - 1, parts.day, 0, 0, 0, 0).getTime();
  const end = new Date(parts.year, parts.month - 1, parts.day + 1, 0, 0, 0, 0).getTime();
  return { start, end };
}

function pad2(value: number): string {
  return String(value).padStart(2, "0");
}

function formatClock(ms: number): string {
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

function formatChineseClock(ms: number): string {
  const date = new Date(ms);
  const hour = date.getHours();
  const display_hour = hour % 12 === 0 ? 12 : hour % 12;
  return `${chinesePeriod(hour)} ${display_hour}:${pad2(date.getMinutes())}`;
}

function formatChineseRange(start_ms: number, end_ms: number | null): string {
  const start = formatChineseClock(start_ms);
  if (end_ms === null || end_ms <= start_ms) {
    return start;
  }
  const start_date = new Date(start_ms);
  const end_date = new Date(end_ms);
  const same_period = chinesePeriod(start_date.getHours()) === chinesePeriod(end_date.getHours());
  if (same_period) {
    const display_hour = end_date.getHours() % 12 === 0 ? 12 : end_date.getHours() % 12;
    return `${start}-${display_hour}:${pad2(end_date.getMinutes())}`;
  }
  return `${start}-${formatChineseClock(end_ms)}`;
}

interface ClippedEvent {
  item: ProactiveScheduleItem;
  start: number;
  end: number;
  lane: number;
}

function assignLanes(events: { item: ProactiveScheduleItem; start: number; end: number }[]): {
  events: ClippedEvent[];
  lanes: number;
} {
  const sorted = [...events].sort(
    (left, right) => left.start - right.start || right.end - left.end,
  );
  const lane_ends: number[] = [];
  const assigned: ClippedEvent[] = [];
  for (const event of sorted) {
    let lane = lane_ends.findIndex((end_at) => end_at <= event.start);
    if (lane < 0) {
      lane = lane_ends.length;
      lane_ends.push(event.end);
    } else {
      lane_ends[lane] = event.end;
    }
    assigned.push({ ...event, lane });
  }
  return { events: assigned, lanes: Math.max(1, lane_ends.length) };
}

/** 今日/明日全日日程小组件：时间轴 + 事件块 + 非事件紧凑列表。 */
export function ScheduleDayWidget({ size, props }: ScheduleDayWidgetProps) {
  const data = readData(props);
  const is_2x2 = size === "2x2";
  const formatted_date = formatMonthDay(data.date);
  const day_bounds = resolveDayBounds(data.date);
  const event_items = data.occurrences.filter((item) => item.kind === "event");
  const compact_items = data.occurrences.filter((item) => item.kind !== "event");

  const clipped: { item: ProactiveScheduleItem; start: number; end: number }[] = [];
  if (day_bounds) {
    for (const item of event_items) {
      const start = Math.max(item.startAt, day_bounds.start);
      const raw_end =
        item.endAt !== null ? item.endAt : item.startAt + DEFAULT_EVENT_DURATION_MS;
      const end = Math.min(Math.max(raw_end, start + DEFAULT_EVENT_DURATION_MS), day_bounds.end);
      if (start < day_bounds.end && end > day_bounds.start) {
        clipped.push({ item, start, end: Math.max(end, start + 5 * 60 * 1000) });
      }
    }
  } else {
    for (const item of event_items) {
      const end =
        item.endAt !== null ? item.endAt : item.startAt + DEFAULT_EVENT_DURATION_MS;
      clipped.push({ item, start: item.startAt, end: Math.max(end, item.startAt + 5 * 60 * 1000) });
    }
  }

  const lane_result = assignLanes(clipped);

  let range_start_ms = 0;
  let hour_count = 0;
  let timeline_height = 0;
  let hour_height = 0;

  const compact_limit = is_2x2 ? 6 : 2;
  const visible_compact = compact_items.slice(0, compact_limit);
  const hidden_compact_count = Math.max(0, compact_items.length - visible_compact.length);
  const content_height = is_2x2 ? 326 : 128;
  const has_timeline = clipped.length > 0 && day_bounds !== null;
  const compact_reserve =
    has_timeline && visible_compact.length > 0
      ? visible_compact.length * 24 + Math.min(1, hidden_compact_count) * 22 + 8
      : 0;
  let timeline_display_height = 0;

  if (has_timeline) {
    const earliest = Math.min(...clipped.map((event) => event.start));
    const latest = Math.max(...clipped.map((event) => event.end));
    let start_hour = Math.floor((earliest - day_bounds.start) / HOUR_MS);
    let end_hour = Math.ceil((latest - day_bounds.start) / HOUR_MS);
    start_hour = Math.max(0, Math.min(23, start_hour));
    end_hour = Math.max(1, Math.min(24, end_hour));
    if (end_hour - start_hour < 2) {
      if (start_hour <= 22) {
        end_hour = start_hour + 2;
      } else {
        start_hour = 22;
        end_hour = 24;
      }
    }
    hour_count = end_hour - start_hour;
    range_start_ms = day_bounds.start + start_hour * HOUR_MS;
    const available = Math.max(28, content_height - compact_reserve);
    hour_height = Math.max(28, Math.min(64, available / hour_count));
    timeline_height = hour_height * hour_count;
    timeline_display_height = Math.min(timeline_height, available);
  }

  const lanes = lane_result.lanes;
  const aria_label = `${data.dayLabel}${formatted_date ? ` ${formatted_date}` : ""}的日程`;

  return (
    <section
      aria-label={aria_label}
      className="flex h-full w-full flex-col gap-2 overflow-hidden rounded-card bg-surface p-3.5 text-fg shadow-card"
    >
      <header className="flex shrink-0 items-baseline justify-between gap-2">
        <span className="text-[15px] font-semibold leading-tight text-fg">{data.dayLabel}</span>
        {formatted_date ? (
          <span className="shrink-0 text-[12.5px] tabular-nums text-muted">{formatted_date}</span>
        ) : null}
      </header>

      {has_timeline ? (
        <div
          className="relative min-h-0 shrink-0 overflow-hidden"
          style={{ height: timeline_display_height }}
        >
          <div aria-hidden="true" className="pointer-events-none absolute inset-0">
            {Array.from({ length: hour_count + 1 }, (_, index) => {
              const top = index * hour_height;
              return (
                <div key={index} className="absolute left-0 right-0" style={{ top }}>
                  <span className="absolute left-0 top-0 text-[11.5px] leading-none tabular-nums text-muted">
                    {pad2(new Date(range_start_ms + index * HOUR_MS).getHours())}:00
                  </span>
                  <span
                    className="absolute left-[42px] right-0 top-0 h-px bg-line"
                    style={{ display: index === 0 ? "none" : undefined }}
                  />
                </div>
              );
            })}
          </div>

          <div className="absolute bottom-0 left-[42px] right-0 top-0">
            {lane_result.events.map((event) => {
              const top =
                ((event.start - range_start_ms) / HOUR_MS) * hour_height;
              const height = Math.max(
                28,
                ((event.end - event.start) / HOUR_MS) * hour_height - 2,
              );
              const width =
                lanes > 1 ? `calc((100% - ${(lanes - 1) * 4}px) / ${lanes})` : "100%";
              const left =
                lanes > 1
                  ? `calc(${event.lane} * ((100% - ${(lanes - 1) * 4}px) / ${lanes} + 4px))`
                  : "0px";
              const show_time = height >= 46;
              const show_detail = height >= 64;
              const block_style: CSSProperties = {
                top,
                height,
                left,
                width,
                background: "var(--color-accent-soft)",
                border: "1.5px dashed var(--color-accent)",
                borderRadius: "var(--radius-control)",
                padding: "8px 10px",
                color: "var(--color-accent)",
              };
              return (
                <div
                  key={event.item.occurrenceId || `${event.item.scheduleId}-${event.start}`}
                  title={`${event.item.title} · ${formatChineseRange(event.start, event.end)}${
                    event.item.detail ? ` · ${event.item.detail}` : ""
                  }`}
                  className="absolute overflow-hidden"
                  style={block_style}
                >
                  <p
                    className={cn(
                      "text-[15px] font-semibold leading-[1.25]",
                      height < 34 ? "truncate" : "line-clamp-2",
                    )}
                  >
                    {event.item.title}
                  </p>
                  {show_time ? (
                    <p className="mt-0.5 truncate text-[12px] leading-tight">
                      {formatChineseRange(event.start, event.end)}
                    </p>
                  ) : null}
                  {show_detail && event.item.detail ? (
                    <p className="mt-0.5 truncate text-[12px] leading-tight opacity-90">
                      {event.item.detail}
                    </p>
                  ) : null}
                </div>
              );
            })}
          </div>
        </div>
      ) : null}

      {compact_items.length > 0 ? (
        <div className="flex min-h-0 shrink-0 flex-col gap-1 overflow-hidden">
          {visible_compact.map((item) => {
            const time_label =
              item.kind === "reminder"
                ? formatClock(item.startAt)
                : item.endAt !== null
                  ? `截止 ${formatClock(item.endAt)}`
                  : "待办";
            return (
              <div
                key={item.occurrenceId || `${item.scheduleId}-${item.startAt}`}
                className="flex h-6 min-w-0 items-center gap-2"
              >
                <span
                  aria-hidden="true"
                  className={cn(
                    "size-1.5 shrink-0 rounded-full",
                    item.kind === "reminder" ? "bg-accent" : "bg-fg-soft",
                  )}
                />
                <span className="min-w-0 flex-1 truncate text-[13px] text-fg">
                  {item.title}
                </span>
                <span className="shrink-0 tabular-nums text-[11.5px] text-muted">
                  {time_label}
                </span>
              </div>
            );
          })}
          {hidden_compact_count > 0 ? (
            <p className="pl-[14px] text-[11.5px] leading-[22px] text-muted">
              +{hidden_compact_count}
            </p>
          ) : null}
        </div>
      ) : !has_timeline ? (
        <p className="flex flex-1 items-center justify-center text-[12.5px] text-muted">
          {data.dayLabel}没有安排
        </p>
      ) : null}
    </section>
  );
}

import type { ProactiveScheduleItem, WidgetSize } from "@/types/domain";
import { ScheduleEventRow } from "@/features/schedule/schedule_event_block";
import { compactEventDetail, formatChineseRange } from "@/features/schedule/schedule_format";
import { SCHEDULE_HOUR_MS, formatClock } from "./schedule_widget_format";

/** 卡片内容区可用高度：行高 184px，减去内边距、头部与上下间距（2x1 / 2x2）。 */
const CONTENT_HEIGHT_2X1 = 126;
const CONTENT_HEIGHT_2X2 = 322;
const EVENT_ROW_MIN_HEIGHT = 60;
const EVENT_ROW_GAP = 12;
const EVENT_ROW_INSET = 6;
/** 「另有 N 项」行高 18px + 上间距 4px。 */
const MORE_EVENTS_LINE_HEIGHT = 22;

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

interface VisibleEvents {
  visible: ProactiveScheduleItem[];
  hidden: number;
  row_height: number;
}

/**
 * 不按真实时长分配高度：只按可用高度决定能放下几块事件。
 * 放不下的进入「另有 N 项日程」，保证每块都保持可读的最小行高。
 */
function resolveVisibleEvents(
  events: ProactiveScheduleItem[],
  stage_height: number,
  max_rows: number,
): VisibleEvents {
  if (events.length === 0) {
    return { visible: [], hidden: 0, row_height: 0 };
  }
  const row_area = Math.max(0, stage_height - EVENT_ROW_INSET * 2);
  const fit_count = (area: number): number =>
    Math.max(1, Math.floor((area + EVENT_ROW_GAP) / (EVENT_ROW_MIN_HEIGHT + EVENT_ROW_GAP)));

  let height_for_rows = row_area;
  let count = Math.min(events.length, max_rows, fit_count(height_for_rows));
  let hidden = events.length - count;
  if (hidden > 0) {
    height_for_rows = Math.max(0, row_area - MORE_EVENTS_LINE_HEIGHT);
    count = Math.min(count, fit_count(height_for_rows));
    hidden = events.length - count;
  }
  const row_height = Math.max(0, (height_for_rows - (count - 1) * EVENT_ROW_GAP) / count);
  return { visible: events.slice(0, count), hidden, row_height };
}

/** 今日/明日全日日程小组件：整块事件（左上开始 / 左下结束）+ 非事件紧凑列表。 */
export function ScheduleDayWidget({ size, props }: ScheduleDayWidgetProps) {
  const data = readData(props);
  const is_2x2 = size === "2x2";
  const formatted_date = formatMonthDay(data.date);
  const event_items = data.occurrences
    .filter((item) => item.kind === "event")
    .sort((left, right) => left.startAt - right.startAt);
  const compact_items = data.occurrences
    .filter((item) => item.kind !== "event")
    .sort((left, right) => left.startAt - right.startAt);

  const compact_limit = is_2x2 ? 6 : 2;
  const visible_compact = compact_items.slice(0, compact_limit);
  const hidden_compact_count = Math.max(0, compact_items.length - visible_compact.length);
  const compact_rows_height =
    visible_compact.length > 0
      ? visible_compact.length * 24 +
        Math.max(0, visible_compact.length - 1) * 4 +
        (hidden_compact_count > 0 ? 18 : 0)
      : 0;
  const content_height = is_2x2 ? CONTENT_HEIGHT_2X2 : CONTENT_HEIGHT_2X1;
  const compact_reserve = compact_rows_height > 0 ? compact_rows_height + 8 : 0;
  const max_event_rows = is_2x2 ? 4 : 2;
  const events = resolveVisibleEvents(
    event_items,
    content_height - compact_reserve,
    max_event_rows,
  );

  const aria_label = `${data.dayLabel}${formatted_date ? ` ${formatted_date}` : ""}的日程`;

  return (
    <section
      aria-label={aria_label}
      className="flex h-full w-full flex-col gap-2 overflow-hidden rounded-card bg-surface p-3.5 text-fg shadow-card"
    >
      <header className="flex shrink-0 items-baseline justify-between gap-2">
        <span className="text-[17px] font-semibold leading-tight tracking-[-0.015em] text-fg">
          {data.dayLabel}
        </span>
        {formatted_date ? (
          <span className="shrink-0 text-[13px] tabular-nums text-muted">{formatted_date}</span>
        ) : null}
      </header>

      {event_items.length > 0 ? (
        <div className="flex min-h-0 flex-1 flex-col">
          <div className="flex min-h-0 flex-1 flex-col gap-3 py-1.5">
            {events.visible.map((item) => {
              const end_ms =
                item.endAt !== null && item.endAt > item.startAt
                  ? item.endAt
                  : item.startAt + SCHEDULE_HOUR_MS;
              const time_label = formatChineseRange(item.startAt, item.endAt);
              const compact_detail = compactEventDetail(item.detail, item.title);
              return (
                <ScheduleEventRow
                  key={item.occurrenceId || `${item.scheduleId}-${item.startAt}`}
                  title={item.title}
                  time_label={time_label}
                  detail={compact_detail}
                  start_label={formatClock(item.startAt)}
                  end_label={formatClock(end_ms)}
                  show_time
                  show_detail={Boolean(compact_detail) && events.row_height >= 64}
                  large={events.row_height >= 96}
                  label_width_px={38}
                  className="flex-1"
                  title_attr={`${item.title} · ${time_label}${
                    item.detail ? ` · ${item.detail}` : ""
                  }`}
                />
              );
            })}
          </div>
          {events.hidden > 0 ? (
            <p className="mt-1 shrink-0 pl-[42px] text-[11.5px] leading-[18px] text-muted">
              另有 {events.hidden} 项日程
            </p>
          ) : null}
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
                  className={
                    item.kind === "reminder"
                      ? "size-1.5 shrink-0 rounded-full bg-accent"
                      : "size-1.5 shrink-0 rounded-full bg-fg-soft"
                  }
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
            <p className="pl-[14px] text-[11.5px] leading-[18px] text-muted">
              +{hidden_compact_count}
            </p>
          ) : null}
        </div>
      ) : event_items.length === 0 ? (
        <p className="flex flex-1 items-center justify-center text-[12.5px] text-muted">
          {data.dayLabel}没有安排
        </p>
      ) : null}
    </section>
  );
}

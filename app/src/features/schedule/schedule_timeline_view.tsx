import { useEffect, useRef } from "react";
import { Bell, Check } from "lucide-react";
import type { ScheduleOccurrence } from "@/types/domain";
import { formatClock, formatDayWithWeekday } from "@/shared/lib/format_datetime";
import { cn } from "@/shared/lib/cn";
import { useIsNarrow } from "@/shared/lib/use_breakpoint";
import { ElasticScrollView } from "@/ui/primitives/elastic_scroll";
import {
  addLocalDays,
  describeTimeOfSpan,
  formatExtraReminderTimes,
  isOccurrenceOverdue,
  REMINDER_METHOD_LABELS,
  SCHEDULE_KIND_LABELS,
  SCHEDULE_KIND_STYLES,
} from "./schedule_format";

const START_HOUR = 0;
const END_HOUR = 24;
/** 桌面网格每小时的高度；窄屏按行排，不用这个值。 */
const HOUR_HEIGHT_PX = 56;
const MIN_BLOCK_HEIGHT_PX = 30;
/** 「现在」线滚进视野时上方留白：窄屏留出顶栏，桌面留出页头。 */
const NOW_SCROLL_MARGIN_PX = { narrow: 64, wide: 160 };
/** 相邻提醒间隔小于这个值就合并成一簇。 */
const REMINDER_CLUSTER_MS = 15 * 60 * 1000;

export interface ScheduleTimelineViewProps {
  date: Date;
  occurrences: ScheduleOccurrence[];
  on_open: (occurrence: ScheduleOccurrence) => void;
  on_toggle: (occurrence: ScheduleOccurrence) => void;
}

/** 时间线视图：桌面是 0–24 点网格，窄屏退化为按小时分行。 */
export function ScheduleTimelineView({
  date,
  occurrences,
  on_open,
  on_toggle,
}: ScheduleTimelineViewProps) {
  const is_narrow = useIsNarrow();
  const day_start = new Date(date.getFullYear(), date.getMonth(), date.getDate()).getTime();
  const day_end = addLocalDays(day_start, 1);
  const now = Date.now();
  const is_today = now >= day_start && now < day_end;

  /** 跨天待办不画进小时网格：只列出覆盖当天的那几条。 */
  const cross_day_todos = occurrences.filter(
    (occurrence) =>
      occurrence.kind === "todo" &&
      occurrence.startAt < day_start &&
      (occurrence.endAt === null || occurrence.endAt > day_end),
  );
  const in_grid = occurrences.filter(
    (occurrence) => !cross_day_todos.includes(occurrence),
  );
  const blocks = in_grid.filter((occurrence) => occurrence.kind !== "reminder");
  const reminders = in_grid.filter((occurrence) => occurrence.kind === "reminder");

  if (is_narrow) {
    return (
      <NarrowTimeline
        day_start={day_start}
        blocks={blocks}
        reminders={reminders}
        cross_day_todos={cross_day_todos}
        is_today={is_today}
        now={now}
        on_open={on_open}
        on_toggle={on_toggle}
      />
    );
  }

  return (
    <section className="flex flex-col gap-2">
      <header className="flex items-baseline gap-2">
        <h3 className="text-[15px] font-medium text-fg">{formatDayWithWeekday(day_start)}</h3>
        <span className="text-[12px] text-muted">00:00–24:00 · 重叠日程自动分列</span>
      </header>
      <div className="overflow-hidden rounded-card bg-surface shadow-card">
        <ElasticScrollView className="max-h-[calc(100vh-260px)]">
          <div
            className="relative grid"
            style={{
              gridTemplateColumns: "56px minmax(0, 1fr)",
              height: (END_HOUR - START_HOUR) * HOUR_HEIGHT_PX,
            }}
          >
            <div className="relative border-r border-line">
              {Array.from({ length: END_HOUR - START_HOUR }, (_, index) => (
                <span
                  key={index}
                  className="absolute left-2 -translate-y-1/2 rounded-pill bg-hover px-1.5 text-[11px] tabular-nums text-muted"
                  style={{ top: index * HOUR_HEIGHT_PX }}
                >
                  {String(START_HOUR + index).padStart(2, "0")}:00
                </span>
              ))}
            </div>
            <div className="relative">
              {Array.from({ length: END_HOUR - START_HOUR }, (_, index) => (
                <div
                  key={index}
                  className="absolute inset-x-0 border-t border-line"
                  style={{ top: index * HOUR_HEIGHT_PX }}
                />
              ))}
              <DesktopBlocks
                day_start={day_start}
                day_end={day_end}
                blocks={blocks}
                now={now}
                on_open={on_open}
                on_toggle={on_toggle}
              />
              <ReminderMarkers
                day_start={day_start}
                reminders={reminders}
                on_open={on_open}
              />
              {is_today ? (
                <NowLine day_start={day_start} now={now} />
              ) : null}
            </div>
          </div>
          {cross_day_todos.length > 0 ? (
            <CrossDayTodoList
              occurrences={cross_day_todos}
              now={now}
              on_open={on_open}
              on_toggle={on_toggle}
            />
          ) : null}
        </ElasticScrollView>
      </div>
    </section>
  );
}

/** 桌面网格：贪心分列避免重叠。 */
function DesktopBlocks({
  day_start,
  day_end,
  blocks,
  now,
  on_open,
  on_toggle,
}: {
  day_start: number;
  day_end: number;
  blocks: ScheduleOccurrence[];
  now: number;
  on_open: (occurrence: ScheduleOccurrence) => void;
  on_toggle: (occurrence: ScheduleOccurrence) => void;
}) {
  const effectiveEnd = (occurrence: ScheduleOccurrence): number =>
    occurrence.endAt ?? occurrence.startAt + 3_600_000;
  const sorted = [...blocks].sort(
    (left, right) =>
      left.startAt - right.startAt || effectiveEnd(left) - effectiveEnd(right),
  );

  // 先按「重叠连通簇」分组：互不重叠的两簇各自占满整列宽度，只有簇内才分列。
  const intervals = sorted.map((occurrence) => ({
    occurrence,
    visible_start: Math.max(occurrence.startAt, day_start),
    visible_end: Math.min(effectiveEnd(occurrence), day_end),
  }));
  const placements: {
    occurrence: ScheduleOccurrence;
    column: number;
    column_count: number;
    visible_start: number;
    visible_end: number;
  }[] = [];
  let cluster: typeof intervals = [];
  let cluster_columns: number[] = [];
  let cluster_end = -Infinity;
  let columns_end: number[] = [];

  const flush = (): void => {
    if (cluster.length === 0) {
      return;
    }
    const column_count = Math.max(1, columns_end.length);
    cluster.forEach((item, index) => {
      placements.push({
        occurrence: item.occurrence,
        column: cluster_columns[index],
        column_count,
        visible_start: item.visible_start,
        visible_end: item.visible_end,
      });
    });
    cluster = [];
    cluster_columns = [];
    columns_end = [];
    cluster_end = -Infinity;
  };

  for (const item of intervals) {
    if (cluster.length > 0 && item.visible_start >= cluster_end) {
      flush();
    }
    let column = columns_end.findIndex((end) => end <= item.visible_start);
    if (column === -1) {
      column = columns_end.length;
      columns_end.push(item.visible_end);
    } else {
      columns_end[column] = item.visible_end;
    }
    cluster.push(item);
    cluster_columns.push(column);
    cluster_end = Math.max(cluster_end, item.visible_end);
  }
  flush();

  return (
    <>
      {placements.map(({ occurrence, column, column_count, visible_start, visible_end }) => {
        const top = ((visible_start - day_start) / 3_600_000) * HOUR_HEIGHT_PX;
        const height = Math.max(
          MIN_BLOCK_HEIGHT_PX,
          ((visible_end - visible_start) / 3_600_000) * HOUR_HEIGHT_PX,
        );
        const width_percent = 100 / column_count;
        return (
          <div
            key={occurrence.occurrenceId}
            className="absolute pr-1"
            style={{
              top,
              height,
              left: `${column * width_percent}%`,
              width: `${width_percent}%`,
            }}
          >
            <ScheduleBlockCard
              occurrence={occurrence}
              is_overdue={isOccurrenceOverdue(occurrence, now)}
              on_open={() => on_open(occurrence)}
              on_toggle={() => on_toggle(occurrence)}
            />
          </div>
        );
      })}
    </>
  );
}

function ReminderMarkers({
  day_start,
  reminders,
  on_open,
}: {
  day_start: number;
  reminders: ScheduleOccurrence[];
  on_open: (occurrence: ScheduleOccurrence) => void;
}) {
  // 相邻 15 分钟内的提醒错开 24px 叠放，避免互相遮住。
  const sorted = [...reminders].sort((left, right) => left.startAt - right.startAt);
  let last_time = -Infinity;
  let stack_index = 0;
  return (
    <>
      {sorted.map((occurrence) => {
        if (occurrence.startAt - last_time > REMINDER_CLUSTER_MS) {
          stack_index = 0;
        } else {
          stack_index += 1;
        }
        last_time = occurrence.startAt;
        const top =
          ((occurrence.startAt - day_start) / 3_600_000) * HOUR_HEIGHT_PX +
          stack_index * 24;
        return (
          <div
            key={occurrence.occurrenceId}
            className="absolute left-2 right-2"
            style={{ top }}
          >
            <ReminderMarker occurrence={occurrence} on_open={() => on_open(occurrence)} />
          </div>
        );
      })}
    </>
  );
}

function NowLine({ day_start, now }: { day_start: number; now: number }) {
  const top = ((now - day_start) / 3_600_000) * HOUR_HEIGHT_PX;
  return (
    <div
      className="pointer-events-none absolute inset-x-0 z-10 flex items-center"
      style={{ top }}
      aria-hidden="true"
    >
      <span className="-ml-1 size-2 rounded-full bg-accent" />
      <span className="h-px flex-1 bg-accent/40" />
      <span className="rounded-pill bg-accent px-1.5 text-[10.5px] text-accent-fg">
        现在 {formatClock(now)}
      </span>
    </div>
  );
}

/** 窄屏：24 个小时行，行内堆叠该小时的块与提醒。 */
function NarrowTimeline({
  day_start,
  blocks,
  reminders,
  cross_day_todos,
  is_today,
  now,
  on_open,
  on_toggle,
}: {
  day_start: number;
  blocks: ScheduleOccurrence[];
  reminders: ScheduleOccurrence[];
  cross_day_todos: ScheduleOccurrence[];
  is_today: boolean;
  now: number;
  on_open: (occurrence: ScheduleOccurrence) => void;
  on_toggle: (occurrence: ScheduleOccurrence) => void;
}) {
  const scroll_ref = useRef<HTMLDivElement | null>(null);
  const now_row_ref = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    const container = scroll_ref.current;
    const row = now_row_ref.current;
    if (!container || !row || !is_today) {
      return;
    }
    container.scrollTop = Math.max(0, row.offsetTop - NOW_SCROLL_MARGIN_PX.narrow);
  }, [day_start, is_today]);

  const current_hour = new Date(now).getHours();
  const day_date = new Date(day_start);

  return (
    <section className="flex min-h-0 flex-1 flex-col overflow-hidden">
      <header className="flex shrink-0 items-baseline gap-2 pb-2">
        <h3 className="text-[15px] font-medium text-fg">{formatDayWithWeekday(day_start)}</h3>
        <span className="text-[12px] text-muted">按小时排列</span>
      </header>
      <ElasticScrollView
        scroll_ref={scroll_ref}
        className="min-h-0 flex-1 rounded-card bg-surface shadow-card"
      >
        {Array.from({ length: END_HOUR - START_HOUR }, (_, index) => {
          const hour = START_HOUR + index;
          const hour_start = new Date(
            day_date.getFullYear(),
            day_date.getMonth(),
            day_date.getDate(),
            hour,
          ).getTime();
          const hour_end =
            hour + 1 >= END_HOUR
              ? addLocalDays(day_start, 1)
              : new Date(
                  day_date.getFullYear(),
                  day_date.getMonth(),
                  day_date.getDate(),
                  hour + 1,
                ).getTime();
          const hour_blocks = blocks.filter(
            (occurrence) =>
              occurrence.startAt < hour_end && (occurrence.endAt ?? occurrence.startAt) >= hour_start,
          );
          const hour_reminders = reminders.filter(
            (occurrence) => occurrence.startAt >= hour_start && occurrence.startAt < hour_end,
          );
          const is_current_hour = is_today && hour === current_hour;
          return (
            <div
              key={hour}
              ref={is_current_hour ? now_row_ref : undefined}
              className="flex min-h-8 gap-2 border-b border-line px-2 py-1 last:border-b-0"
            >
              <span className="mt-1 w-12 shrink-0 rounded-pill bg-hover px-1.5 text-center text-[11px] tabular-nums text-muted">
                {String(hour).padStart(2, "0")}:00
              </span>
              <div className="flex min-w-0 flex-1 flex-col gap-1">
                {is_current_hour ? (
                  <div className="flex items-center gap-2">
                    <span className="size-2 rounded-full bg-accent" />
                    <span className="h-px flex-1 bg-accent/40" />
                    <span className="rounded-pill bg-accent px-1.5 text-[10.5px] text-accent-fg">
                      现在 {formatClock(now)}
                    </span>
                  </div>
                ) : null}
                {hour_blocks.map((occurrence) => (
                  <ScheduleBlockCard
                    key={occurrence.occurrenceId}
                    occurrence={occurrence}
                    is_overdue={isOccurrenceOverdue(occurrence, now)}
                    on_open={() => on_open(occurrence)}
                    on_toggle={() => on_toggle(occurrence)}
                  />
                ))}
                {hour_reminders.map((occurrence) => (
                  <ReminderMarker
                    key={occurrence.occurrenceId}
                    occurrence={occurrence}
                    on_open={() => on_open(occurrence)}
                  />
                ))}
              </div>
            </div>
          );
        })}
        {cross_day_todos.length > 0 ? (
          <CrossDayTodoList
            occurrences={cross_day_todos}
            now={now}
            on_open={on_open}
            on_toggle={on_toggle}
          />
        ) : null}
      </ElasticScrollView>
    </section>
  );
}

function ScheduleBlockCard({
  occurrence,
  is_overdue,
  on_open,
  on_toggle,
}: {
  occurrence: ScheduleOccurrence;
  is_overdue: boolean;
  on_open: () => void;
  on_toggle: () => void;
}) {
  const is_done = occurrence.status === "done";
  const style = SCHEDULE_KIND_STYLES[occurrence.kind];
  return (
    <div
      role="button"
      tabIndex={0}
      onClick={on_open}
      onKeyDown={(event) => {
        if (event.key === "Enter" || event.key === " ") {
          event.preventDefault();
          on_open();
        }
      }}
      className={cn(
        "flex min-w-0 items-start gap-2 overflow-hidden rounded-control bg-hover/70 px-2 py-1.5 text-left",
        "transition-colors hover:bg-hover",
        is_overdue && "ring-1 ring-danger/40",
        is_done && "opacity-60",
      )}
    >
      <span className={cn("w-1 self-stretch shrink-0 rounded-pill", style.bar_class)} />
      {occurrence.kind === "todo" ? (
        <button
          type="button"
          aria-label={is_done ? "标记未完成" : "标记完成"}
          onClick={(event) => {
            event.stopPropagation();
            on_toggle();
          }}
          className="touch-target mt-0.5 flex size-4 shrink-0 items-center justify-center rounded-full border border-line-strong text-accent"
        >
          {is_done ? <Check size={11} /> : null}
        </button>
      ) : null}
      <div className="flex min-w-0 flex-1 flex-col">
        <div className="flex min-w-0 items-center gap-1.5">
          <span className={cn("shrink-0 rounded-pill px-1.5 text-[10px]", style.tag_class)}>
            {SCHEDULE_KIND_LABELS[occurrence.kind]}
          </span>
          <span
            className={cn(
              "min-w-0 flex-1 truncate text-[12.5px]",
              is_done ? "line-through text-muted" : "text-fg",
              is_overdue && "text-danger",
            )}
          >
            {occurrence.title}
          </span>
        </div>
        <span className="truncate text-[11px] text-muted">
          {describeTimeOfSpan(occurrence.startAt, occurrence.endAt)}
          {occurrence.subtasksTotal > 0
            ? ` · 子任务 ${occurrence.subtasksDone}/${occurrence.subtasksTotal}`
            : ""}
          {occurrence.isRecurring ? " · 重复" : ""}
        </span>
        {occurrence.extraReminderTimes.length > 0 ? (
          <span className="flex items-center gap-1 truncate text-[11px] text-[#a86a1c]">
            <Bell size={10} />
            附加提醒 {formatExtraReminderTimes(occurrence.extraReminderTimes, formatClock)}
          </span>
        ) : null}
      </div>
    </div>
  );
}

function ReminderMarker({
  occurrence,
  on_open,
}: {
  occurrence: ScheduleOccurrence;
  on_open: () => void;
}) {
  return (
    <button
      type="button"
      onClick={on_open}
      className="flex min-w-0 touch:min-h-11 items-center gap-1.5 rounded-control bg-[#d08a2e]/12 px-2 py-1 text-left transition-colors hover:bg-[#d08a2e]/20"
    >
      <Bell size={11} className="shrink-0 text-[#a86a1c]" />
      <span className="min-w-0 flex-1 truncate text-[12.5px] text-fg">{occurrence.title}</span>
      <span className="shrink-0 text-[11px] tabular-nums text-muted">
        {formatClock(occurrence.startAt)}
      </span>
      {occurrence.reminderMethods.length > 0 ? (
        <span className="shrink-0 text-[10.5px] text-muted">
          {occurrence.reminderMethods.map((method) => REMINDER_METHOD_LABELS[method]).join("/")}
        </span>
      ) : null}
    </button>
  );
}

function CrossDayTodoList({
  occurrences,
  now,
  on_open,
  on_toggle,
}: {
  occurrences: ScheduleOccurrence[];
  now: number;
  on_open: (occurrence: ScheduleOccurrence) => void;
  on_toggle: (occurrence: ScheduleOccurrence) => void;
}) {
  return (
    <div className="border-t border-line p-2">
      <p className="px-1 pb-1.5 text-[12px] font-medium text-fg-soft">
        跨天待办 · {occurrences.length} 项 · 不在小时线上
      </p>
      <div className="flex flex-col gap-1">
        {occurrences.map((occurrence) => (
          <ScheduleBlockCard
            key={occurrence.occurrenceId}
            occurrence={occurrence}
            is_overdue={isOccurrenceOverdue(occurrence, now)}
            on_open={() => on_open(occurrence)}
            on_toggle={() => on_toggle(occurrence)}
          />
        ))}
      </div>
    </div>
  );
}

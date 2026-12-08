import { useEffect, useMemo, useRef, type RefObject } from "react";
import { Bell } from "lucide-react";
import { cn } from "@/shared/lib/cn";
import { useBreakpoint } from "@/shared/lib/use_breakpoint";
import type { ScheduleOccurrence } from "@/types/domain";
import {
  SCHEDULE_KIND_STYLES,
  describe_time_of_span,
  format_clock,
  weekday_label,
} from "./schedule_format";

const START_HOUR = 0;
const END_HOUR = 24;
const HOUR_HEIGHT_PX = 56;
const TIMELINE_HEIGHT_PX = (END_HOUR - START_HOUR) * HOUR_HEIGHT_PX;
const HOURS = Array.from({ length: END_HOUR - START_HOUR }, (_, index) => START_HOUR + index);
const MIN_BLOCK_HEIGHT_PX = 30;
/** 进入时间线时「现在」标记距滚动区顶部的留白：桌面一小时 56px，手机一小时约 40px。 */
const NOW_SCROLL_MARGIN_PX = { narrow: 64, wide: 160 } as const;

/** 与窗口相交、带展开列信息的条目。 */
interface BlockItem {
  occurrence: ScheduleOccurrence;
  top: number;
  height: number;
  column: number;
  columns: number;
}

/** 提醒时间点标记。 */
interface MarkerItem {
  occurrence: ScheduleOccurrence;
  top: number;
  column: number;
  columns: number;
}

export interface ScheduleTimelineViewProps {
  date: Date;
  occurrences: ScheduleOccurrence[];
  on_open: (occurrence: ScheduleOccurrence) => void;
  on_toggle: (occurrence: ScheduleOccurrence) => void;
}

export function ScheduleTimelineView({
  date,
  occurrences,
  on_open,
  on_toggle,
}: ScheduleTimelineViewProps) {
  const breakpoint = useBreakpoint();
  const scroll_ref = useRef<HTMLDivElement>(null);
  // 「现在」标记所在的元素：桌面是时间轴线，手机是当前小时那一行。
  const now_anchor_ref = useRef<HTMLDivElement>(null);
  const is_narrow = breakpoint === "narrow";

  const now = Date.now();
  const day_start = new Date(date.getFullYear(), date.getMonth(), date.getDate()).getTime();
  const day_end = day_start + 86_400_000;
  const now_minutes = new Date().getHours() * 60 + new Date().getMinutes();
  const now_top = (now_minutes / 60) * HOUR_HEIGHT_PX;

  // 挂载后滚动到当前时刻附近，避免用户从午夜开始翻。
  useEffect(() => {
    const container = scroll_ref.current;
    const anchor = now_anchor_ref.current;
    if (!container || !anchor) {
      return;
    }
    const anchor_top =
      anchor.getBoundingClientRect().top -
      container.getBoundingClientRect().top +
      container.scrollTop;
    const scroll_margin = is_narrow
      ? NOW_SCROLL_MARGIN_PX.narrow
      : NOW_SCROLL_MARGIN_PX.wide;
    container.scrollTo({ top: Math.max(0, anchor_top - scroll_margin) });
    // 仅在进入页面、换天或横竖屏切换时滚动，用户手动翻动后不再打扰。
  }, [date, is_narrow]);

  const { blocks, markers, cross_day } = useMemo(
    () => layout_occurrences(occurrences, day_start, day_end),
    [occurrences, day_start, day_end],
  );

  const day_title = `${date.getMonth() + 1}月${date.getDate()}日 周${weekday_label(date)}`;

  if (is_narrow) {
    return (
      <section className="flex min-h-0 flex-1 flex-col overflow-hidden rounded-panel border border-line bg-bg shadow-card">
        <TimelineHeader title={day_title} subtitle="按小时排列" />
        {/* 手机上时间线自己滚动：工具栏与日期留在上方，24 小时在下面翻。 */}
        <div ref={scroll_ref} className="min-h-0 flex-1 overflow-y-auto overscroll-contain">
          <NarrowTimeline
            blocks={blocks}
            markers={markers}
            now_minutes={now_minutes}
            now_anchor_ref={now_anchor_ref}
            on_open={on_open}
            on_toggle={on_toggle}
          />
          <CrossDayTodoList items={cross_day} on_open={on_open} on_toggle={on_toggle} />
        </div>
      </section>
    );
  }

  return (
    <section className="overflow-hidden rounded-panel border border-line bg-bg shadow-card">
      <TimelineHeader title={day_title} subtitle="00:00–24:00 · 重叠日程自动分列" />
      <div ref={scroll_ref} className="max-h-[calc(100vh-260px)] overflow-y-auto">
        <div className="flex p-3 md:p-4">
          <div className="relative w-14 shrink-0" style={{ height: TIMELINE_HEIGHT_PX }}>
            {HOURS.map((hour) => (
              <span
                key={hour}
                className="absolute right-2 -translate-y-1/2"
                style={{ top: hour * HOUR_HEIGHT_PX }}
              >
                <span className="inline-flex rounded-full bg-canvas px-1.5 text-[10.5px] leading-5 text-muted">
                  {String(hour).padStart(2, "0")}:00
                </span>
              </span>
            ))}
          </div>
          <div
            className="relative flex-1 border-l border-line"
            style={{ height: TIMELINE_HEIGHT_PX }}
          >
            {HOURS.map((hour) => (
              <div
                key={hour}
                className="absolute inset-x-0 border-t border-line/70"
                style={{ top: hour * HOUR_HEIGHT_PX }}
              />
            ))}

            {blocks.map((block) => (
              <div
                key={block.occurrence.occurrenceId}
                className="absolute px-1"
                style={{
                  top: block.top,
                  height: block.height,
                  left: `${(block.column / block.columns) * 100}%`,
                  width: `${(1 / block.columns) * 100}%`,
                }}
              >
                <ScheduleBlockCard
                  occurrence={block.occurrence}
                  on_open={on_open}
                  on_toggle={on_toggle}
                />
              </div>
            ))}

            {markers.map((marker) => (
              <div
                key={marker.occurrence.occurrenceId}
                className="absolute px-1"
                style={{
                  top: marker.top,
                  left: `${(marker.column / marker.columns) * 100}%`,
                  width: `${(1 / marker.columns) * 100}%`,
                }}
              >
                <ReminderMarker occurrence={marker.occurrence} on_open={on_open} />
              </div>
            ))}

            {now_top >= 0 && now_top <= TIMELINE_HEIGHT_PX ? (
              <div
                ref={now_anchor_ref}
                className="pointer-events-none absolute inset-x-0 z-10"
                style={{ top: now_top }}
              >
                <div className="relative h-px bg-fg/40">
                  <span className="absolute -top-2 right-0 rounded-full bg-canvas px-2 text-[10px] leading-4 text-muted">
                    现在 {format_clock(now)}
                  </span>
                </div>
              </div>
            ) : null}
          </div>
        </div>
        {cross_day.length > 0 ? (
          <div className="border-t border-line/70 px-3 pb-3 md:px-4 md:pb-4">
            <CrossDayTodoList items={cross_day} on_open={on_open} on_toggle={on_toggle} />
          </div>
        ) : null}
      </div>
    </section>
  );
}

function TimelineHeader({ title, subtitle }: { title: string; subtitle: string }) {
  return (
    <div className="flex flex-wrap items-center justify-between gap-2 border-b border-line/70 px-4 py-3">
      <div>
        <h2 className="text-[15px] font-medium tracking-[-0.01em] text-fg">{title}</h2>
        <p className="text-[11.5px] text-muted">{subtitle}</p>
      </div>
    </div>
  );
}

/**
 * 区间图着色：把时间重叠的条目分到不同列。
 * 事件/待办窗口进入 blocks；提醒进入 markers（点标记）。
 *
 * 跨天的**待办**不参与时间线布局：它的开始和结束分属两天，
 * 按当天裁剪后会变成一条占满全天的大块，既挡视线又几乎没有信息量。
 * 这类条目收集到 `cross_day`，由时间线下方单独列成清单。
 * 跨天事件仍按原样裁剪显示（事件本身有明确起止，整段可见有意义）。
 */
function layout_occurrences(
  occurrences: ScheduleOccurrence[],
  day_start: number,
  day_end: number,
): { blocks: BlockItem[]; markers: MarkerItem[]; cross_day: ScheduleOccurrence[] } {
  const blocks: BlockItem[] = [];
  const reminders: ScheduleOccurrence[] = [];
  const cross_day: ScheduleOccurrence[] = [];

  for (const occurrence of occurrences) {
    if (occurrence.kind === "reminder") {
      if (occurrence.startAt < day_start || occurrence.startAt > day_end) {
        continue;
      }
      reminders.push(occurrence);
      continue;
    }

    // 跨天待办：开始早于今天、或结束晚于今天结束时刻，都算跨天。
    const is_cross_day =
      occurrence.kind === "todo" &&
      (occurrence.startAt < day_start || (occurrence.endAt ?? day_start) > day_end);
    if (is_cross_day) {
      // 只在该待办覆盖今天时才列出：开始不晚于今天结束、且结束不早于今天开始。
      const covers_today =
        occurrence.startAt <= day_end && (occurrence.endAt ?? day_end) >= day_start;
      if (covers_today) {
        cross_day.push(occurrence);
      }
      continue;
    }

    const start = Math.max(occurrence.startAt, day_start);
    const raw_end = occurrence.endAt ?? day_end;
    const end = Math.min(raw_end, day_end);
    if (start >= end) {
      continue;
    }
    const top = ((start - day_start) / 86_400_000) * 24 * HOUR_HEIGHT_PX;
    const height = Math.max(((end - start) / 86_400_000) * 24 * HOUR_HEIGHT_PX, MIN_BLOCK_HEIGHT_PX);
    blocks.push({
      occurrence,
      top,
      height,
      column: 0,
      columns: 1,
    });
  }

  assign_columns(blocks);
  const markers = assign_marker_columns(reminders, day_start);
  cross_day.sort((left, right) => left.startAt - right.startAt);
  return { blocks, markers, cross_day };
}

/** 贪心分列：按开始时间排序，重叠的依次放进新列。 */
function assign_columns(blocks: BlockItem[]): void {
  const sorted = [...blocks].sort((left, right) => left.top - right.top || right.height - left.height);
  const cluster: BlockItem[] = [];
  const flush = (): void => {
    if (cluster.length === 0) {
      return;
    }
    const column_ends: number[] = [];
    for (const block of cluster) {
      let placed = false;
      for (let index = 0; index < column_ends.length; index += 1) {
        if (block.top >= column_ends[index] - 2) {
          block.column = index;
          column_ends[index] = block.top + block.height;
          placed = true;
          break;
        }
      }
      if (!placed) {
        block.column = column_ends.length;
        column_ends.push(block.top + block.height);
      }
    }
    const columns = column_ends.length;
    for (const block of cluster) {
      block.columns = columns;
    }
    cluster.length = 0;
  };
  let cluster_end = -1;
  for (const block of sorted) {
    if (cluster.length > 0 && block.top >= cluster_end - 2) {
      flush();
      cluster_end = -1;
    }
    cluster.push(block);
    cluster_end = Math.max(cluster_end, block.top + block.height);
  }
  flush();
}

/** 提醒标记分列：同一时刻附近的提醒横向错开。 */
function assign_marker_columns(reminders: ScheduleOccurrence[], day_start: number): MarkerItem[] {
  const sorted = [...reminders].sort((left, right) => left.startAt - right.startAt);
  const markers: MarkerItem[] = [];
  let cluster: ScheduleOccurrence[] = [];
  const flush = (): void => {
    if (cluster.length === 0) {
      return;
    }
    cluster.forEach((occurrence, index) => {
      const top = ((occurrence.startAt - day_start) / 86_400_000) * 24 * HOUR_HEIGHT_PX
        + index * 24;
      markers.push({ occurrence, top, column: 0, columns: 1 });
    });
    cluster = [];
  };
  let cluster_start = -1;
  for (const occurrence of sorted) {
    if (cluster.length > 0 && occurrence.startAt - cluster_start > 15 * 60_000) {
      flush();
      cluster_start = -1;
    }
    if (cluster.length === 0) {
      cluster_start = occurrence.startAt;
    }
    cluster.push(occurrence);
  }
  flush();
  return markers;
}

function NarrowTimeline({
  blocks,
  markers,
  now_minutes,
  now_anchor_ref,
  on_open,
  on_toggle,
}: {
  blocks: BlockItem[];
  markers: MarkerItem[];
  now_minutes: number;
  /** 挂到当前小时那一行上，供进入时滚动定位。 */
  now_anchor_ref: RefObject<HTMLDivElement | null>;
  on_open: (occurrence: ScheduleOccurrence) => void;
  on_toggle: (occurrence: ScheduleOccurrence) => void;
}) {
  interface HourRow {
    hour: number;
    blocks: BlockItem[];
    markers: MarkerItem[];
  }
  const rows: HourRow[] = HOURS.map((hour) => ({
    hour,
    blocks: [],
    markers: [],
  }));
  for (const block of blocks) {
    const hour = Math.floor(block.top / HOUR_HEIGHT_PX);
    rows[Math.min(hour, rows.length - 1)]?.blocks.push(block);
  }
  for (const marker of markers) {
    const hour = Math.floor(marker.top / HOUR_HEIGHT_PX);
    rows[Math.min(hour, rows.length - 1)]?.markers.push(marker);
  }
  const now_row_hour = Math.min(Math.floor(now_minutes / 60), END_HOUR - 1);

  return (
    <div className="flex flex-col p-3 md:p-4">
      {rows.map((row) => (
        <div
          key={row.hour}
          ref={row.hour === now_row_hour ? now_anchor_ref : undefined}
          className="flex min-h-8 gap-3 border-b border-line/60 py-1.5 last:border-b-0"
        >
          <span className="w-12 shrink-0 pt-0.5">
            <span className="inline-flex rounded-full bg-canvas px-1.5 text-[10.5px] leading-5 text-muted">
              {String(row.hour).padStart(2, "0")}:00
            </span>
          </span>
          <div className="flex min-w-0 flex-1 flex-col gap-1.5">
            {row.hour === now_row_hour ? (
              <div className="flex items-center gap-2">
                <span className="shrink-0 rounded-full bg-canvas px-2 text-[10px] leading-4 text-muted">
                  现在 {format_clock(Date.now())}
                </span>
                <span className="h-px flex-1 bg-fg/40" />
              </div>
            ) : null}
            {row.blocks.map((block) => (
              <ScheduleBlockCard
                key={block.occurrence.occurrenceId}
                occurrence={block.occurrence}
                on_open={on_open}
                on_toggle={on_toggle}
              />
            ))}
            {row.markers.map((marker) => (
              <ReminderMarker
                key={marker.occurrence.occurrenceId}
                occurrence={marker.occurrence}
                on_open={on_open}
              />
            ))}
          </div>
        </div>
      ))}
    </div>
  );
}

/** 时间轴上的日程块：事件/待办窗口。 */
function ScheduleBlockCard({
  occurrence,
  on_open,
  on_toggle,
}: {
  occurrence: ScheduleOccurrence;
  on_open: (occurrence: ScheduleOccurrence) => void;
  on_toggle: (occurrence: ScheduleOccurrence) => void;
}) {
  const style = SCHEDULE_KIND_STYLES[occurrence.kind];
  const is_done = occurrence.status === "done";
  const is_overdue = occurrence.status === "overdue";
  const time_text = describe_time_of_span(occurrence);

  return (
    <div
      role="button"
      tabIndex={0}
      onClick={() => on_open(occurrence)}
      onKeyDown={(event) => {
        if (event.key === "Enter") {
          on_open(occurrence);
        }
      }}
      className={cn(
        "relative h-full cursor-pointer overflow-hidden rounded-card border bg-canvas/60 py-1.5 pl-3.5 pr-2.5",
        "transition-[border-color,background-color] hover:border-line-strong hover:bg-canvas",
        is_overdue ? "border-danger/40" : "border-line",
        is_done && "opacity-60",
      )}
    >
      <span className={cn("absolute inset-y-0 left-0 w-[3px]", style.bar_class)} />
      <div className="flex min-w-0 items-center gap-1.5">
        <span
          className={cn(
            "shrink-0 rounded-full border px-2 text-[10.5px] leading-5",
            style.tag_class,
          )}
        >
          {style.label}
        </span>
        <span
          className={cn(
            "truncate text-[12px] font-medium",
            is_done ? "text-muted line-through" : "text-fg",
          )}
        >
          {occurrence.title}
        </span>
        {occurrence.kind === "todo" ? (
          <button
            type="button"
            aria-label={is_done ? "标记未完成" : "标记完成"}
            onClick={(event) => {
              event.stopPropagation();
              on_toggle(occurrence);
            }}
            // touch-target：圆点只有 20px，触控时居中垫出 44×44 热区。
            className={cn(
              "touch-target ml-auto flex size-5 shrink-0 items-center justify-center rounded-full border text-[10px]",
              is_done ? "border-line-strong bg-fg text-bg" : "border-line hover:border-line-strong",
            )}
          >
            {is_done ? "✓" : ""}
          </button>
        ) : null}
      </div>
      <p className={cn("truncate text-[11px]", is_overdue ? "text-danger" : "text-muted")}>
        {time_text}
        {occurrence.subtasksTotal > 0
          ? ` · 子任务 ${occurrence.subtasksDone}/${occurrence.subtasksTotal}`
          : ""}
        {occurrence.isRecurring ? " · 重复" : ""}
      </p>
      {occurrence.extraReminderTimes.length > 0 ? (
        <p className="truncate text-[10.5px] text-[#8a6a2f]">
          <Bell size={10} className="mr-1 inline" />
          附加提醒 {occurrence.extraReminderTimes.map(format_clock).join("、")}
        </p>
      ) : null}
    </div>
  );
}

/**
 * 跨天待办清单：时间线下方的独立区块。
 *
 * 跨天待办的起止分属两天，画进小时网格只会变成占满全天的大块；
 * 这里用普通清单展示「哪天到哪天」，信息更完整也更省地方。
 */
function CrossDayTodoList({
  items,
  on_open,
  on_toggle,
}: {
  items: ScheduleOccurrence[];
  on_open: (occurrence: ScheduleOccurrence) => void;
  on_toggle: (occurrence: ScheduleOccurrence) => void;
}) {
  if (items.length === 0) {
    return null;
  }
  return (
    <div className="flex flex-col gap-2 px-3 pb-3 pt-3 md:px-4 md:pb-4">
      <div className="flex items-baseline gap-2">
        <h3 className="text-[13px] font-medium tracking-[-0.01em] text-fg">跨天待办</h3>
        <span className="text-[11px] text-muted">{items.length} 项 · 不在小时线上</span>
      </div>
      <div className="flex flex-col gap-1.5">
        {items.map((occurrence) => {
          const style = SCHEDULE_KIND_STYLES[occurrence.kind];
          const is_done = occurrence.status === "done";
          const is_overdue = occurrence.status === "overdue";
          return (
            <div
              key={occurrence.occurrenceId}
              role="button"
              tabIndex={0}
              onClick={() => on_open(occurrence)}
              onKeyDown={(event) => {
                if (event.key === "Enter") {
                  on_open(occurrence);
                }
              }}
              className={cn(
                "relative flex min-w-0 cursor-pointer items-start gap-2 rounded-card border bg-canvas/60 py-2 pl-3.5 pr-2.5",
                "transition-[border-color,background-color] hover:border-line-strong hover:bg-canvas",
                is_overdue ? "border-danger/40" : "border-line",
                is_done && "opacity-60",
              )}
            >
              <span className={cn("absolute inset-y-0 left-0 w-[3px]", style.bar_class)} />
              <div className="min-w-0 flex-1">
                <div className="flex min-w-0 items-center gap-1.5">
                  <span
                    className={cn(
                      "shrink-0 rounded-full border px-2 text-[10.5px] leading-5",
                      style.tag_class,
                    )}
                  >
                    {style.label}
                  </span>
                  <span
                    className={cn(
                      "truncate text-[12px] font-medium",
                      is_done ? "text-muted line-through" : "text-fg",
                    )}
                  >
                    {occurrence.title}
                  </span>
                </div>
                <p
                  className={cn(
                    "mt-0.5 text-[11px] leading-snug break-words",
                    is_overdue ? "text-danger" : "text-muted",
                  )}
                >
                  {describe_time_of_span(occurrence)}
                  {occurrence.subtasksTotal > 0
                    ? ` · 子任务 ${occurrence.subtasksDone}/${occurrence.subtasksTotal}`
                    : ""}
                  {occurrence.isRecurring ? " · 重复" : ""}
                </p>
              </div>
              <button
                type="button"
                aria-label={is_done ? "标记未完成" : "标记完成"}
                onClick={(event) => {
                  event.stopPropagation();
                  on_toggle(occurrence);
                }}
                className={cn(
                  "touch-target mt-0.5 flex size-5 shrink-0 items-center justify-center rounded-full border text-[10px]",
                  is_done
                    ? "border-line-strong bg-fg text-bg"
                    : "border-line hover:border-line-strong",
                )}
              >
                {is_done ? "✓" : ""}
              </button>
            </div>
          );
        })}
      </div>
    </div>
  );
}

/** 时间轴上的提醒点标记。 */
function ReminderMarker({
  occurrence,
  on_open,
}: {
  occurrence: ScheduleOccurrence;
  on_open: (occurrence: ScheduleOccurrence) => void;
}) {
  const style = SCHEDULE_KIND_STYLES.reminder;
  return (
    <div
      role="button"
      tabIndex={0}
      onClick={() => on_open(occurrence)}
      onKeyDown={(event) => {
        if (event.key === "Enter") {
          on_open(occurrence);
        }
      }}
      className={cn(
        "flex cursor-pointer items-center gap-1.5 rounded-card border py-1 pl-2.5 pr-2",
        style.tag_class,
        "bg-canvas/70 hover:bg-canvas",
      )}
    >
      <Bell size={12} className="shrink-0" />
      <span className="truncate text-[12px] font-medium">{occurrence.title}</span>
      <span className="shrink-0 text-[10.5px] text-muted">{format_clock(occurrence.startAt)}</span>
      {occurrence.reminderMethods.length > 0 ? (
        <span className="shrink-0 text-[10px] text-muted">
          {occurrence.reminderMethods
            .map((method) => (method === "alarm" ? "闹钟" : "弹窗"))
            .join("/")}
        </span>
      ) : null}
    </div>
  );
}


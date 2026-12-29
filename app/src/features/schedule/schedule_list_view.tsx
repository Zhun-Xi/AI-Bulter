import { Bell, CalendarDays, CheckSquare } from "lucide-react";
import type { ScheduleOccurrence } from "@/types/domain";
import { formatRelativeTime } from "@/shared/lib/format_time";
import { formatDayWithWeekday } from "@/shared/lib/format_datetime";
import { cn } from "@/shared/lib/cn";
import { FLIP_ITEM_ATTRIBUTE, useFlipList } from "@/ui/motion/use_flip_list";
import { EmptyState } from "@/ui/primitives/feedback";
import {
  addLocalDays,
  describeExtraReminder,
  describeTimeOfSpan,
  formatExtraReminderTimes,
  isOccurrenceOverdue,
  SCHEDULE_KIND_LABELS,
  SCHEDULE_KIND_STYLES,
} from "./schedule_format";

export interface ScheduleListViewProps {
  occurrences: ScheduleOccurrence[];
  on_open: (occurrence: ScheduleOccurrence) => void;
  on_toggle: (occurrence: ScheduleOccurrence) => void;
}

/** 列表视图：按本地日期分组的 occurrence。 */
export function ScheduleListView({
  occurrences,
  on_open,
  on_toggle,
}: ScheduleListViewProps) {
  const groups: { day: number; label: string; items: ScheduleOccurrence[] }[] = [];
  const now = Date.now();
  const today_start = startOfDay(now);
  const tomorrow_start = addLocalDays(today_start, 1);

  for (const occurrence of occurrences) {
    const day = startOfDay(occurrence.startAt);
    let group = groups.find((item) => item.day === day);
    if (!group) {
      const base = formatDayWithWeekday(occurrence.startAt);
      const label =
        day === today_start
          ? `今天 · ${base}`
          : day === tomorrow_start
            ? `明天 · ${base}`
            : base;
      group = { day, label, items: [] };
      groups.push(group);
    }
    group.items.push(occurrence);
  }

  const list_ref = useFlipList<HTMLDivElement>([occurrences]);

  if (occurrences.length === 0) {
    return (
      <div className="rounded-card bg-surface py-10 shadow-card">
        <EmptyState
          icon={<CalendarDays size={22} />}
          title="窗口内还没有日程"
          description="点右上角「新建日程」，或在对话里让 AI 帮你安排。"
        />
      </div>
    );
  }

  return (
    <div ref={list_ref} className="flex flex-col gap-3">
      {groups.map((group) => (
        <section key={group.day} className="overflow-hidden rounded-card bg-surface shadow-card">
          <header className="flex items-center gap-2 border-b border-line px-4 py-2.5">
            <h3
              className={cn(
                "min-w-0 flex-1 truncate text-[14px] font-medium",
                group.day === today_start ? "text-fg" : "text-fg-soft",
              )}
            >
              {group.label}
            </h3>
            <span className="shrink-0 text-[12px] text-muted">{group.items.length} 项</span>
          </header>
          <div className="divide-y divide-line">
            {group.items.map((occurrence) => (
              <div key={occurrence.occurrenceId} {...{ [FLIP_ITEM_ATTRIBUTE]: occurrence.occurrenceId }}>
                <OccurrenceRow
                  occurrence={occurrence}
                  is_overdue={isOccurrenceOverdue(occurrence, now)}
                  on_open={() => on_open(occurrence)}
                  on_toggle={() => on_toggle(occurrence)}
                />
              </div>
            ))}
          </div>
        </section>
      ))}
    </div>
  );
}

function startOfDay(timestamp: number): number {
  const date = new Date(timestamp);
  return new Date(date.getFullYear(), date.getMonth(), date.getDate()).getTime();
}

function OccurrenceRow({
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
      className="flex w-full items-start gap-3 px-4 py-3 text-left transition-colors hover:bg-hover"
    >
      {occurrence.kind === "todo" ? (
        <button
          type="button"
          aria-label={is_done ? "标记未完成" : "标记完成"}
          onClick={(event) => {
            event.stopPropagation();
            on_toggle();
          }}
          className="touch-target mt-0.5 flex size-5 shrink-0 items-center justify-center rounded-full border border-line-strong text-accent transition-colors hover:border-accent"
        >
          {is_done ? <CheckSquare size={15} /> : null}
        </button>
      ) : (
        <span className={cn("mt-1 h-8 w-1 shrink-0 rounded-pill", style.bar_class)} />
      )}

      <div className="flex min-w-0 flex-1 flex-col gap-1">
        <div className="flex flex-wrap items-center gap-1.5">
          <span className={cn("rounded-pill px-2 py-0.5 text-[11px]", style.tag_class)}>
            {SCHEDULE_KIND_LABELS[occurrence.kind]}
          </span>
          {is_overdue ? (
            <span className="rounded-pill bg-danger-soft px-2 py-0.5 text-[11px] text-danger">
              已逾期
            </span>
          ) : null}
          {occurrence.isRecurring ? (
            <span className="rounded-pill bg-hover px-2 py-0.5 text-[11px] text-fg-soft">
              重复
            </span>
          ) : null}
        </div>
        <p className={cn("text-[14.5px] text-fg", is_done && "line-through text-muted")}>
          {occurrence.title}
        </p>
        <p className="text-[12.5px] text-muted">
          {describeTimeOfSpan(occurrence.startAt, occurrence.endAt)}
          {occurrence.subtasksTotal > 0
            ? ` · 子任务 ${occurrence.subtasksDone}/${occurrence.subtasksTotal}`
            : ""}
        </p>
        {occurrence.extraReminderTimes.length > 0 ? (
          <p className="flex items-center gap-1 text-[12px] text-[#a86a1c]">
            <Bell size={11} />
            附加提醒 {formatExtraReminderTimes(occurrence.extraReminderTimes, formatClockShort)}
          </p>
        ) : null}
      </div>

      <span className="shrink-0 text-[11.5px] text-muted">
        {formatRelativeTime(occurrence.startAt)}
      </span>
    </div>
  );
}

function formatClockShort(timestamp: number): string {
  const date = new Date(timestamp);
  return `${String(date.getHours()).padStart(2, "0")}:${String(date.getMinutes()).padStart(2, "0")}`;
}

export { describeExtraReminder };

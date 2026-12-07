import { useMemo } from "react";
import { useAutoAnimate } from "@formkit/auto-animate/react";
import { Bell, CheckSquare, CalendarDays } from "lucide-react";
import { cn } from "@/shared/lib/cn";
import { formatRelativeTime } from "@/shared/lib/format_time";
import type { ScheduleOccurrence } from "@/types/domain";
import { SCHEDULE_KIND_STYLES, describe_time_of_span, format_clock } from "./schedule_format";

export interface ScheduleListViewProps {
  /** 已按开始时间升序的窗口内 occurrences。 */
  occurrences: ScheduleOccurrence[];
  on_open: (occurrence: ScheduleOccurrence) => void;
  on_toggle: (occurrence: ScheduleOccurrence) => void;
}

export function ScheduleListView({ occurrences, on_open, on_toggle }: ScheduleListViewProps) {
  const groups = useMemo(() => group_by_day(occurrences), [occurrences]);
  // 勾选完成、按类型筛选后让行平滑让位。
  const [rows_ref] = useAutoAnimate<HTMLDivElement>({
    duration: 180,
    easing: "ease-out",
  });

  if (groups.length === 0) {
    return (
      <section className="overflow-hidden rounded-panel border border-line bg-bg shadow-card">
        <div className="flex flex-col items-center gap-2 px-6 py-16 text-center">
          <CalendarDays size={22} className="text-muted" />
          <p className="text-[13px] text-fg">窗口内还没有日程</p>
          <p className="text-[11.5px] text-muted">
            点右上角「新建日程」，或在对话里让 AI 帮你安排。
          </p>
        </div>
      </section>
    );
  }

  return (
    <div className="flex flex-col gap-3">
      {groups.map((group) => (
        <section
          key={group.key}
          className="overflow-hidden rounded-panel border border-line bg-bg shadow-card"
        >
          <div className="flex items-center justify-between border-b border-line/70 px-4 py-2.5">
            <h2
              className={cn(
                "text-[13.5px] font-medium tracking-[-0.01em]",
                group.is_today ? "text-fg" : "text-fg/80",
              )}
            >
              {group.label}
            </h2>
            <span className="text-[11px] text-muted">{group.items.length} 项</span>
          </div>
          <div ref={rows_ref} className="flex flex-col p-1.5">
            {group.items.map((occurrence) => (
              <OccurrenceRow
                key={occurrence.occurrenceId}
                occurrence={occurrence}
                on_open={on_open}
                on_toggle={on_toggle}
              />
            ))}
          </div>
        </section>
      ))}
    </div>
  );
}

interface DayGroup {
  key: string;
  label: string;
  is_today: boolean;
  items: ScheduleOccurrence[];
}

function group_by_day(occurrences: ScheduleOccurrence[]): DayGroup[] {
  const today = new Date();
  const tomorrow = new Date(today.getFullYear(), today.getMonth(), today.getDate() + 1);
  const groups: DayGroup[] = [];
  for (const occurrence of occurrences) {
    const date = new Date(occurrence.startAt);
    const key = `${date.getFullYear()}-${date.getMonth()}-${date.getDate()}`;
    let group = groups.find((item) => item.key === key);
    if (!group) {
      const is_today = date.toDateString() === today.toDateString();
      const is_tomorrow = date.toDateString() === tomorrow.toDateString();
      const label = is_today
        ? `今天 · ${date.getMonth() + 1}月${date.getDate()}日 周${"日一二三四五六"[date.getDay()]}`
        : is_tomorrow
          ? `明天 · ${date.getMonth() + 1}月${date.getDate()}日 周${"日一二三四五六"[date.getDay()]}`
          : `${date.getMonth() + 1}月${date.getDate()}日 周${"日一二三四五六"[date.getDay()]}`;
      group = { key, label, is_today, items: [] };
      groups.push(group);
    }
    group.items.push(occurrence);
  }
  return groups;
}

function OccurrenceRow({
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
  const is_todo = occurrence.kind === "todo";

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
        "flex cursor-pointer items-start gap-2.5 rounded-card px-2.5 py-2 transition-colors hover:bg-hover",
        is_done && "opacity-60",
      )}
    >
      {is_todo ? (
        <button
          type="button"
          aria-label={is_done ? "标记未完成" : "标记完成"}
          onClick={(event) => {
            event.stopPropagation();
            on_toggle(occurrence);
          }}
          // touch-target：圆点只有 20px，触控时居中垫出 44×44 热区。
          className={cn(
            "touch-target mt-0.5 flex size-5 shrink-0 items-center justify-center rounded-full border",
            is_done ? "border-line-strong bg-fg text-bg" : "border-line hover:border-line-strong",
          )}
        >
          {is_done ? <CheckSquare size={11} /> : null}
        </button>
      ) : (
        <span className={cn("mt-1 h-4 w-[3px] shrink-0 rounded-full", style.bar_class)} />
      )}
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
              "truncate text-[12.5px] font-medium",
              is_done ? "text-muted line-through" : "text-fg",
            )}
          >
            {occurrence.title}
          </span>
          {is_overdue ? (
            <span className="shrink-0 rounded-full border border-danger/40 px-2 text-[10px] leading-5 text-danger">
              已逾期
            </span>
          ) : null}
          {occurrence.isRecurring ? (
            <span className="shrink-0 rounded-full border border-line px-2 text-[10px] leading-5 text-muted">
              重复
            </span>
          ) : null}
        </div>
        <p className={cn("mt-0.5 truncate text-[11px]", is_overdue ? "text-danger" : "text-muted")}>
          {describe_time_of_span(occurrence)}
          {occurrence.subtasksTotal > 0
            ? ` · 子任务 ${occurrence.subtasksDone}/${occurrence.subtasksTotal}`
            : ""}
        </p>
        {occurrence.extraReminderTimes.length > 0 ? (
          <p className="mt-0.5 truncate text-[10.5px] text-[#8a6a2f]">
            <Bell size={10} className="mr-1 inline" />
            附加提醒 {occurrence.extraReminderTimes.map(format_clock).join("、")}
          </p>
        ) : null}
      </div>
      <span className="shrink-0 pt-0.5 text-[10.5px] text-muted">
        {formatRelativeTime(occurrence.startAt)}
      </span>
    </div>
  );
}

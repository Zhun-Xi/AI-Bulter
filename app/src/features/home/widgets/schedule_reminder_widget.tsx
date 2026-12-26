import { useNavigate } from "react-router-dom";
import type { ProactiveScheduleItem, WidgetSize } from "@/types/domain";
import { cn } from "@/shared/lib/cn";
import { formatClock, formatReminderRelativeLabel } from "./schedule_widget_format";

export interface ScheduleReminderWidgetProps {
  size: WidgetSize;
  props: unknown;
}

function isReminderItem(value: unknown): value is ProactiveScheduleItem {
  if (!value || typeof value !== "object") {
    return false;
  }
  const item = value as Record<string, unknown>;
  return (
    typeof item.title === "string" &&
    typeof item.startAt === "number" &&
    item.kind === "reminder"
  );
}

/**
 * 提醒到点卡（1x1）：最近一条提醒在 30 分钟内或刚过点 15 分钟宽限期内展示。
 * 到点时头部文案与底部时间胶囊一起反色；整卡点击进入日程页。
 */
export function ScheduleReminderWidget({ props }: ScheduleReminderWidgetProps) {
  const navigate = useNavigate();
  const record = props && typeof props === "object" ? (props as Record<string, unknown>) : {};
  const reminder = isReminderItem(record.reminder) ? record.reminder : null;
  const now = typeof record.now === "number" ? record.now : Date.now();

  if (!reminder) {
    return (
      <section
        aria-label="提醒"
        className="flex h-full w-full items-center justify-center overflow-hidden rounded-card bg-surface p-3.5 text-[12.5px] text-muted shadow-card"
      >
        提醒暂不可用
      </section>
    );
  }

  const is_due = now >= reminder.startAt;
  const relative_label = formatReminderRelativeLabel(reminder.startAt, now);
  const repeat_label = reminder.isRecurring ? "重复" : null;
  const clock_label = formatClock(reminder.startAt);

  return (
    <button
      type="button"
      onClick={() => navigate("/schedule")}
      aria-label={`提醒：${relative_label}，${reminder.title}，${clock_label}${
        repeat_label ? `，${repeat_label}` : ""
      }`}
      className="flex h-full w-full flex-col overflow-hidden rounded-card bg-surface p-3.5 text-left text-fg shadow-card transition-colors duration-[var(--duration-instant)] hover:bg-hover/40"
    >
      <header className="flex shrink-0 items-center justify-between gap-2">
        <span
          className={cn(
            "min-w-0 truncate text-[15px] font-semibold leading-tight tracking-[-0.01em] transition-colors",
            is_due ? "text-fg" : "text-fg-soft",
          )}
        >
          {is_due ? "到点了" : "提醒"}
        </span>
        <span className="shrink-0 whitespace-nowrap text-[13px] font-medium tabular-nums text-accent">
          {relative_label}
        </span>
      </header>

      <div className="flex min-h-0 flex-1 items-center px-0.5 py-2">
        <h3 className="line-clamp-2 text-[19px] font-semibold leading-[1.3] tracking-[-0.02em] text-fg">
          {reminder.title}
        </h3>
      </div>

      <div
        className={cn(
          "flex min-h-9 shrink-0 items-center justify-between gap-2 rounded-control px-2.5 py-[7px] text-[13px] font-medium transition-colors",
          is_due ? "bg-accent text-accent-fg" : "bg-accent-soft text-accent",
        )}
      >
        <span className="tabular-nums">{clock_label}</span>
        {repeat_label ? (
          <span
            className={cn(
              "rounded-pill px-1.5 py-0.5 text-[11.5px] font-medium leading-[1.4]",
              is_due
                ? "bg-accent-fg/20 text-accent-fg"
                : "bg-accent/[0.12] text-accent",
            )}
          >
            {repeat_label}
          </span>
        ) : null}
      </div>
    </button>
  );
}

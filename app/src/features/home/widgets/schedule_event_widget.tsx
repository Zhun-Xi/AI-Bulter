import type { ProactiveScheduleItem, WidgetSize } from "@/types/domain";
import { cn } from "@/shared/lib/cn";

export interface ScheduleEventWidgetProps {
  size: WidgetSize;
  props: unknown;
}

function isScheduleItem(value: unknown): value is ProactiveScheduleItem {
  if (!value || typeof value !== "object") {
    return false;
  }
  const item = value as Record<string, unknown>;
  return (
    typeof item.title === "string" &&
    typeof item.startAt === "number" &&
    typeof item.endAt !== "undefined" &&
    (item.endAt === null || typeof item.endAt === "number")
  );
}

function pad2(value: number): string {
  return String(value).padStart(2, "0");
}

function formatClock(ms: number): string {
  const date = new Date(ms);
  return `${pad2(date.getHours())}:${pad2(date.getMinutes())}`;
}

function formatRange(start_ms: number, end_ms: number | null): string {
  if (end_ms === null || end_ms <= start_ms) {
    return formatClock(start_ms);
  }
  return `${formatClock(start_ms)}–${formatClock(end_ms)}`;
}

function formatCountdown(start_ms: number, now_ms: number): string {
  const minutes = Math.max(0, Math.round((start_ms - now_ms) / 60000));
  if (minutes <= 0) {
    return "即将开始";
  }
  return `还有 ${minutes} 分钟`;
}

/** 即将开始的事件小组件：1x1 纵向紧凑、2x1 左右分列。 */
export function ScheduleEventWidget({ size, props }: ScheduleEventWidgetProps) {
  const record = props && typeof props === "object" ? (props as Record<string, unknown>) : {};
  const event = isScheduleItem(record.event) ? record.event : null;
  const now = typeof record.now === "number" ? record.now : Date.now();

  if (!event) {
    return (
      <section
        aria-label="即将开始的事件"
        className="flex h-full w-full items-center justify-center overflow-hidden rounded-card bg-surface p-3.5 text-[12.5px] text-muted shadow-card"
      >
        暂无即将开始的事件
      </section>
    );
  }

  const range = formatRange(event.startAt, event.endAt);
  const countdown = formatCountdown(event.startAt, now);

  if (size === "1x1") {
    return (
      <section
        aria-label={`即将开始：${event.title}`}
        className="flex h-full w-full flex-col justify-between gap-2 overflow-hidden rounded-card bg-surface p-3.5 text-fg shadow-card"
      >
        <div className="flex min-h-0 flex-col gap-1">
          <span className="shrink-0 text-[11.5px] font-medium text-accent">即将开始</span>
          <h3 className="line-clamp-2 text-[15px] font-semibold leading-[1.3] tracking-[-0.01em] text-fg">
            {event.title}
          </h3>
        </div>
        <div className="flex shrink-0 flex-col gap-1">
          <span className="inline-flex w-fit max-w-full items-center rounded-pill bg-accent-soft px-2.5 py-1 text-[12px] font-medium tabular-nums text-accent">
            {countdown}
          </span>
          <span className="truncate text-[12px] tabular-nums text-muted">{range}</span>
        </div>
      </section>
    );
  }

  return (
    <section
      aria-label={`即将开始：${event.title}`}
      className="flex h-full w-full items-stretch gap-3 overflow-hidden rounded-card bg-surface p-3.5 text-fg shadow-card"
    >
      <div className="flex min-w-0 flex-1 flex-col justify-between gap-2">
        <div className="flex min-h-0 flex-col gap-1">
          <span className="shrink-0 text-[11.5px] font-medium text-accent">即将开始</span>
          <h3 className="line-clamp-2 text-[15px] font-semibold leading-[1.35] tracking-[-0.01em] text-fg">
            {event.title}
          </h3>
        </div>
        {event.detail ? (
          <p className="truncate text-[12px] text-muted" title={event.detail}>
            {event.detail}
          </p>
        ) : null}
      </div>

      <div className="flex shrink-0 flex-col items-end justify-center gap-1.5">
        <span
          className={cn(
            "inline-flex items-center rounded-pill bg-accent-soft px-2.5 py-1",
            "text-[12px] font-medium tabular-nums text-accent",
          )}
        >
          {countdown}
        </span>
        <span className="text-[12px] tabular-nums text-muted">{range}</span>
      </div>
    </section>
  );
}

import type { ProactiveScheduleItem, WidgetSize } from "@/types/domain";
import { cn } from "@/shared/lib/cn";
import { ScheduleEventRow } from "@/features/schedule/schedule_event_block";
import { compactEventDetail, formatChineseRange } from "@/features/schedule/schedule_format";
import {
  SCHEDULE_HOUR_MS,
  formatClock,
  formatCountdownLabel,
  formatOngoingRemainingLabel,
  resolveEventDayLabel,
} from "./schedule_widget_format";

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

/**
 * 即将开始的事件摘要卡片：整块事件 + 左上开始时刻 / 左下结束时刻。
 *
 * 对齐参考稿：头部左侧是日期语义（今天/明天）、右侧是倒计时；
 * 事件块填满中间区域，顶部虚线左侧标开始时间、底部虚线左侧标结束时间，
 * 高度不随时长变化。卡片只做信息摘要，不放额外操作按钮。
 */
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

  const is_compact = size === "1x1";
  const is_ongoing =
    now >= event.startAt && (event.endAt === null || now < event.endAt);
  // 进行中直接用状态做标题，不再重复「今天」；右侧只保留剩余时间。
  const header_label = is_ongoing ? "进行中" : resolveEventDayLabel(event.startAt, now);
  const header_meta = is_ongoing
    ? formatOngoingRemainingLabel(event.endAt, now)
    : formatCountdownLabel(event.startAt, now, event.endAt);
  const time_label = formatChineseRange(event.startAt, event.endAt);
  const detail = compactEventDetail(event.detail, event.title);
  const end_ms =
    event.endAt !== null && event.endAt > event.startAt
      ? event.endAt
      : event.startAt + SCHEDULE_HOUR_MS;
  const block_title = `${event.title} · ${time_label}${event.detail ? ` · ${event.detail}` : ""}`;
  const aria_label = `${header_label}${header_meta ? ` ${header_meta}` : ""}：${event.title}，${time_label}${
    detail ? `，${detail}` : ""
  }`;

  return (
    <section
      aria-label={aria_label}
      className="flex h-full w-full flex-col overflow-hidden rounded-card bg-surface p-3.5 text-fg shadow-card"
    >
      <header className="flex shrink-0 items-center justify-between gap-2">
        <span
          className={cn(
            "min-w-0 truncate font-semibold leading-tight tracking-[-0.015em] text-fg",
            is_compact ? "text-[15px]" : "text-[17px]",
          )}
        >
          {header_label}
        </span>
        {header_meta ? (
          <span
            className={cn(
              "shrink-0 font-medium tabular-nums text-accent",
              is_compact ? "text-[11px] whitespace-nowrap" : "text-[13px]",
            )}
          >
            {header_meta}
          </span>
        ) : null}
      </header>

      <div className="relative mt-2 min-h-0 flex-1 py-1.5">
        <ScheduleEventRow
          title={event.title}
          time_label={time_label}
          detail={detail}
          start_label={formatClock(event.startAt)}
          end_label={formatClock(end_ms)}
          show_time
          show_detail={Boolean(detail)}
          large={!is_compact}
          label_width_px={is_compact ? 30 : 38}
          className="h-full"
          title_attr={block_title}
        />
      </div>
    </section>
  );
}

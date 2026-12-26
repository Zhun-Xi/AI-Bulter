import type { CSSProperties } from "react";
import { cn } from "@/shared/lib/cn";

export interface ScheduleEventBlockProps {
  title: string;
  time_label: string;
  detail?: string | null;
  show_time?: boolean;
  show_detail?: boolean;
  /** 大时间块：字号与内边距抬一档，对齐参考稿里的饱满事件块。 */
  large?: boolean;
  className?: string;
  style?: CSSProperties;
  title_attr?: string;
  /** 传入后在整块事件上提供点击交互（消息卡片内用于打开详情）。 */
  on_click?: () => void;
  aria_label?: string;
}

/**
 * 事件块：浅强调底 + 虚线强调描边 + 强调色文字。
 * 位置与尺寸由调用方通过 style / className 定位。
 */
export function ScheduleEventBlock({
  title,
  time_label,
  detail,
  show_time = true,
  show_detail = false,
  large = false,
  className,
  style,
  title_attr,
  on_click,
  aria_label,
}: ScheduleEventBlockProps) {
  const block_class = cn(
    "flex min-w-0 flex-col overflow-hidden rounded-control border-[1.5px] border-dashed border-accent bg-accent-soft text-accent",
    large ? "px-3 py-2.5" : "px-2.5 py-1",
    on_click && "cursor-pointer appearance-none text-left transition-colors duration-[var(--duration-instant)] hover:bg-accent/15",
    className,
  );
  const content = (
    <>
      <p
        className={cn(
          "truncate font-semibold text-accent",
          large ? "text-[17px] leading-[1.25]" : "text-[15px] leading-[1.2]",
        )}
      >
        {title}
      </p>
      {show_time ? (
        <p
          className={cn(
            "truncate font-medium tabular-nums text-accent",
            large ? "mt-1 text-[13px] leading-tight" : "mt-0.5 text-[12px] leading-[1.2]",
          )}
        >
          {time_label}
        </p>
      ) : null}
      {show_time && show_detail && detail ? (
        <p
          className={cn(
            "truncate tabular-nums text-accent opacity-90",
            large ? "mt-1 text-[13px] leading-tight" : "mt-0.5 text-[12px] leading-[1.2]",
          )}
        >
          {detail}
        </p>
      ) : null}
    </>
  );
  if (on_click) {
    return (
      <button
        type="button"
        className={block_class}
        style={style}
        title={title_attr}
        aria-label={aria_label}
        onClick={on_click}
      >
        {content}
      </button>
    );
  }
  return (
    <div className={block_class} style={style} title={title_attr}>
      {content}
    </div>
  );
}

export interface ScheduleEventRowProps {
  title: string;
  time_label: string;
  detail?: string | null;
  /** 行顶部左侧的开始时刻（HH:MM）。 */
  start_label: string;
  /** 行底部左侧的结束时刻（HH:MM）。 */
  end_label: string;
  show_time?: boolean;
  show_detail?: boolean;
  large?: boolean;
  /** 左侧时刻列宽度，默认 38px。 */
  label_width_px?: number;
  className?: string;
  style?: CSSProperties;
  title_attr?: string;
  /** 传入后整块事件可点击。 */
  on_click?: () => void;
  aria_label?: string;
}

/**
 * 摘要卡片里的单个事件：整块事件填满可用区域，不再按真实时长分配高度。
 *
 * 视觉规则对齐参考稿：事件块顶部虚线左侧是开始时间，底部虚线左侧是结束时间，
 * 两条浅色水平引导线从时刻延伸到事件块边缘。`className` / `style` 负责外部尺寸。
 */
export function ScheduleEventRow({
  title,
  time_label,
  detail,
  start_label,
  end_label,
  show_time = true,
  show_detail = false,
  large = false,
  label_width_px = 38,
  className,
  style,
  title_attr,
  on_click,
  aria_label,
}: ScheduleEventRowProps) {
  const block_left = label_width_px + 4;
  const label_style: CSSProperties = { width: label_width_px };
  return (
    <div className={cn("relative min-h-0 min-w-0", className)} style={style}>
      <span
        aria-hidden="true"
        className="pointer-events-none absolute right-0 top-0 h-px bg-line"
        style={{ left: block_left }}
      />
      <span
        aria-hidden="true"
        className="pointer-events-none absolute bottom-0 right-0 h-px bg-line"
        style={{ left: block_left }}
      />
      <span
        aria-hidden="true"
        className="pointer-events-none absolute left-0 top-0 -translate-y-1/2 text-left text-[11px] leading-none tabular-nums text-muted"
        style={label_style}
      >
        {start_label}
      </span>
      <span
        aria-hidden="true"
        className="pointer-events-none absolute bottom-0 left-0 translate-y-1/2 text-left text-[11px] leading-none tabular-nums text-muted"
        style={label_style}
      >
        {end_label}
      </span>
      <ScheduleEventBlock
        title={title}
        time_label={time_label}
        detail={detail}
        show_time={show_time}
        show_detail={show_detail}
        large={large}
        className="absolute bottom-0 right-0 top-0"
        style={{ left: block_left }}
        title_attr={title_attr}
        on_click={on_click}
        aria_label={aria_label}
      />
    </div>
  );
}

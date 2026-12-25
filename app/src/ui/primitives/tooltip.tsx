import { useEffect, useRef, useState, type ReactNode } from "react";
import { cn } from "@/shared/lib/cn";
import { Presence, type PresenceMotion } from "@/ui/motion/presence";
import { DURATION_INSTANT, DURATION_QUICK, EASE_IN, EASE_OUT } from "@/ui/motion/curves";

/**
 * 悬浮提示气泡：白底圆角 + 顶部小尖角 + 浮层阴影，贴近 iOS Popover 的观感。
 *
 * 进场从锚点方向轻轻探出（位移 + 缩放），退场短暂收回；复用全站 `Presence`
 * 编排，中途移开再移入不会闪回。
 */
const TOOLTIP_MOTION: Record<TooltipSide, PresenceMotion> = {
  bottom: {
    enter: {
      from: { opacity: "0", transform: "translateY(-4px) scale(0.96)" },
      to: { opacity: "1", transform: "translateY(0) scale(1)" },
      duration: DURATION_QUICK,
      easing: EASE_OUT,
    },
    exit: {
      from: { opacity: "1", transform: "translateY(0) scale(1)" },
      to: { opacity: "0", transform: "translateY(-2px) scale(0.98)" },
      duration: DURATION_INSTANT,
      easing: EASE_IN,
    },
  },
  top: {
    enter: {
      from: { opacity: "0", transform: "translateY(4px) scale(0.96)" },
      to: { opacity: "1", transform: "translateY(0) scale(1)" },
      duration: DURATION_QUICK,
      easing: EASE_OUT,
    },
    exit: {
      from: { opacity: "1", transform: "translateY(0) scale(1)" },
      to: { opacity: "0", transform: "translateY(2px) scale(0.98)" },
      duration: DURATION_INSTANT,
      easing: EASE_IN,
    },
  },
};

/** 提示出现前的悬停停顿，避免扫过按钮时闪一下。 */
const SHOW_DELAY_MS = 220;

export type TooltipSide = "bottom" | "top";
export type TooltipAlign = "center" | "start" | "end";

export interface TooltipProps {
  /** 气泡文案，同时作为无障碍名称的来源。 */
  label: string;
  /** 被提示的触发元素（通常是一个图标按钮）。 */
  children: ReactNode;
  side?: TooltipSide;
  align?: TooltipAlign;
  className?: string;
}

/**
 * 悬停 / 键盘聚焦时在触发元素旁弹出文字气泡。
 *
 * 触控端没有悬停，气泡直接隐藏；键盘聚焦立即显示，失焦或指针移出即收起。
 */
export function Tooltip({
  label,
  children,
  side = "bottom",
  align = "center",
  className,
}: TooltipProps) {
  const [is_open, setOpen] = useState(false);
  const timer_ref = useRef<number | null>(null);

  function clearTimer(): void {
    if (timer_ref.current !== null) {
      window.clearTimeout(timer_ref.current);
      timer_ref.current = null;
    }
  }

  useEffect(() => clearTimer, []);

  function show(delay_ms: number): void {
    clearTimer();
    if (delay_ms <= 0) {
      setOpen(true);
      return;
    }
    timer_ref.current = window.setTimeout(() => {
      timer_ref.current = null;
      setOpen(true);
    }, delay_ms);
  }

  function hide(): void {
    clearTimer();
    setOpen(false);
  }

  return (
    <span
      className="relative inline-flex"
      onPointerEnter={(event) => {
        if (event.pointerType === "mouse") {
          show(SHOW_DELAY_MS);
        }
      }}
      onPointerLeave={(event) => {
        if (event.pointerType === "mouse") {
          hide();
        }
      }}
      onFocus={() => show(0)}
      onBlur={hide}
    >
      {children}
      <span
        className={cn(
          "pointer-events-none absolute z-50 flex",
          side === "bottom" ? "top-full mt-1.5" : "bottom-full mb-1.5",
          align === "end"
            ? "right-0"
            : align === "start"
              ? "left-0"
              : "left-1/2 -translate-x-1/2",
        )}
      >
        <Presence
          open={is_open}
          motion={TOOLTIP_MOTION[side]}
          role="tooltip"
          className={cn(
            "relative rounded-control bg-surface px-2.5 py-1.5 text-[12.5px] font-medium leading-none whitespace-nowrap text-fg shadow-float",
            "touch:hidden",
            className,
          )}
        >
          {label}
          <span
            aria-hidden="true"
            className={cn(
              "absolute flex size-2.5",
              side === "bottom" ? "top-0 -translate-y-1/2" : "bottom-0 translate-y-1/2",
              align === "end"
                ? "right-[13px]"
                : align === "start"
                  ? "left-[13px]"
                  : "left-1/2 -translate-x-1/2",
            )}
          >
            <span className="size-full rotate-45 rounded-[1px] bg-surface" />
          </span>
        </Presence>
      </span>
    </span>
  );
}

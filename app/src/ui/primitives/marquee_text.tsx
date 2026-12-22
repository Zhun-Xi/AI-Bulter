import { useLayoutEffect, useRef, useState } from "react";
import { cn } from "@/shared/lib/cn";
import { prefersReducedMotion } from "@/ui/motion/reduced_motion";

const LEFT_FADE_PX = 6;
const RIGHT_FADE_PX = 12;
const COPY_GAP_PX = 28;
/** 恒定滚动速度（px/s）：不同长度的模型名都保持一致的阅读节奏。 */
const SCROLL_SPEED_PX_PER_S = 28;
/** 每次回到起点后先静止停留，便于第一眼辨认前缀并建立循环节奏。 */
const DWELL_PAUSE_MS = 1800;
/** 防止极短溢出滚动过快闪烁，给动画一个最短位移时长。 */
const MIN_SCROLL_MS = 2200;

const MARQUEE_MASK = `linear-gradient(to right, transparent 0px, #000 ${LEFT_FADE_PX}px, #000 calc(100% - ${RIGHT_FADE_PX}px), transparent 100%)`;

export interface MarqueeTextProps {
  text: string;
  className?: string;
}

/**
 * 溢出自动跑马灯文本：
 * - 未溢出时保持普通单行展示，无遮罩、无动画；
 * - 溢出时两侧施加 `mask-image` 渐隐遮罩（左侧内缩留白，保证静止首帧首字锐利）；
 * - 以 WAAPI 驱动 `translate3d` 恒速向左无缝循环，静止停留 1.8s → 恒速左移 → 衔接下一轮；
 * - 鼠标悬停所在按钮时暂停以便阅读与点击，尊重系统「减少动态效果」设置。
 */
export function MarqueeText({ text, className }: MarqueeTextProps) {
  const container_ref = useRef<HTMLSpanElement | null>(null);
  const measure_ref = useRef<HTMLSpanElement | null>(null);
  const track_ref = useRef<HTMLSpanElement | null>(null);
  const [overflow_width, setOverflowWidth] = useState(0);

  useLayoutEffect(() => {
    const container = container_ref.current;
    const measure = measure_ref.current;
    if (!container || !measure) {
      return;
    }

    const syncOverflow = (): void => {
      const style = window.getComputedStyle(container);
      const pad_left = Number.parseFloat(style.paddingLeft) || 0;
      const available = container.clientWidth - pad_left;
      const natural = measure.getBoundingClientRect().width;
      if (available > 0 && natural > available + 0.5) {
        setOverflowWidth((prev) => (Math.abs(prev - natural) < 0.5 ? prev : natural));
      } else {
        setOverflowWidth((prev) => (prev === 0 ? prev : 0));
      }
    };

    syncOverflow();
    if (typeof ResizeObserver === "undefined") {
      return;
    }
    const observer = new ResizeObserver(syncOverflow);
    observer.observe(container);
    return () => observer.disconnect();
  }, [text]);

  const is_overflowing = overflow_width > 0;
  const should_animate = is_overflowing && !prefersReducedMotion();

  useLayoutEffect(() => {
    const track = track_ref.current;
    const container = container_ref.current;
    if (!should_animate || !track || !container) {
      return;
    }

    const distance = overflow_width + COPY_GAP_PX;
    const scroll_ms = Math.max(MIN_SCROLL_MS, (distance / SCROLL_SPEED_PX_PER_S) * 1000);
    const total_ms = DWELL_PAUSE_MS + scroll_ms;
    const hold_offset = DWELL_PAUSE_MS / total_ms;

    const animation = track.animate(
      [
        { transform: "translate3d(0, 0, 0)", offset: 0 },
        { transform: "translate3d(0, 0, 0)", offset: hold_offset },
        { transform: `translate3d(-${distance}px, 0, 0)`, offset: 1 },
      ],
      {
        duration: total_ms,
        iterations: Infinity,
        easing: "linear",
      },
    );

    const hover_host = container.closest("button") ?? container;
    const handlePointerEnter = (event: Event): void => {
      if (event instanceof PointerEvent && event.pointerType !== "mouse") {
        return;
      }
      animation.pause();
    };
    const handlePointerLeave = (): void => {
      animation.play();
    };

    hover_host.addEventListener("pointerenter", handlePointerEnter);
    hover_host.addEventListener("pointerleave", handlePointerLeave);

    return () => {
      hover_host.removeEventListener("pointerenter", handlePointerEnter);
      hover_host.removeEventListener("pointerleave", handlePointerLeave);
      animation.cancel();
    };
  }, [should_animate, overflow_width, text]);

  return (
    <span
      ref={container_ref}
      title={text}
      style={
        should_animate
          ? {
              marginLeft: -LEFT_FADE_PX,
              paddingLeft: LEFT_FADE_PX,
              WebkitMaskImage: MARQUEE_MASK,
              maskImage: MARQUEE_MASK,
            }
          : undefined
      }
      className={cn(
        "relative block min-w-0 flex-1 overflow-hidden whitespace-nowrap",
        !should_animate && "truncate",
        className,
      )}
    >
      <span
        ref={track_ref}
        style={should_animate ? { gap: COPY_GAP_PX } : undefined}
        className={cn(
          should_animate ? "inline-flex w-max will-change-transform" : "inline",
        )}
      >
        <span
          ref={measure_ref}
          className={should_animate ? "inline-block whitespace-nowrap" : "inline whitespace-nowrap"}
        >
          {text}
        </span>
        {should_animate ? (
          <span aria-hidden="true" className="inline-block whitespace-nowrap">
            {text}
          </span>
        ) : null}
      </span>
    </span>
  );
}

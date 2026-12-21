import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { ChevronRight } from "lucide-react";
import type { SummaryItem } from "@/types/domain";
import { cn } from "@/shared/lib/cn";
import { prefersReducedMotion } from "@/ui/motion/reduced_motion";
import { SummaryBehaviorIcon } from "./summary_icons";

export interface SummaryBarProps {
  current: SummaryItem;
  previous: SummaryItem | null;
  transition_key: number;
  on_open_drawer: () => void;
}

const TRANSITION_DURATION_MS = 380;

/**
 * 本轮处理期间的常驻行为摘要行。
 *
 * 视觉与动效规范：
 * - 透明背景框，单行折叠：`图标 + 摘要文本 + >`；
 * - 点击整行或 `>` 只打开“查看过程”抽屉，绝不在主页面重绘高度展开；
 * - 常驻左到右高光扫过动画（`mask-image` + `background-color`）；
 * - 旧→新切换：旧文本模糊+变透明+上移，新文本由模糊渐清晰+渐显+上移，
 *   使用相同 `translateY` 与 `ease-in-out` 曲线，容器上下保留 `0.3 * height` 透明遮罩；
 * - `>` span 随文本宽度变化平滑避让移动，避免遮挡文本；
 * - 支持 `prefers-reduced-motion` 降级。
 */
export function SummaryBar({
  current,
  previous,
  transition_key,
  on_open_drawer,
}: SummaryBarProps) {
  const reduced_motion = prefersReducedMotion();
  const [exiting, setExiting] = useState<{ item: SummaryItem; key: number } | null>(null);
  const [text_width_px, setTextWidthPx] = useState<number | null>(null);

  const track_ref = useRef<HTMLDivElement | null>(null);
  const measure_ref = useRef<HTMLSpanElement | null>(null);

  // 记录旧文本并在过渡结束后卸载。
  useEffect(() => {
    if (reduced_motion || !previous || transition_key === 0) {
      setExiting(null);
      return;
    }
    setExiting({ item: previous, key: transition_key });
    const timer = window.setTimeout(() => {
      setExiting((active) => (active?.key === transition_key ? null : active));
    }, TRANSITION_DURATION_MS + 30);
    return () => window.clearTimeout(timer);
  }, [transition_key, previous, reduced_motion]);

  // 测量当前摘要文本的实际像素宽度（并按可用轨道宽度封顶），驱动 `>` 平滑避让。
  useLayoutEffect(() => {
    function measure(): void {
      const measure_el = measure_ref.current;
      const track_el = track_ref.current;
      if (!measure_el || !track_el) {
        return;
      }
      const natural_width = Math.ceil(measure_el.getBoundingClientRect().width);
      // 预留右侧 `>` 与间距宽度，避免箭头溢出容器。
      const available_width = Math.max(48, Math.floor(track_el.clientWidth - 24));
      setTextWidthPx(Math.min(natural_width, available_width));
    }
    measure();
    const track_el = track_ref.current;
    if (!track_el || typeof ResizeObserver === "undefined") {
      return;
    }
    const observer = new ResizeObserver(measure);
    observer.observe(track_el);
    return () => observer.disconnect();
  }, [current.text, transition_key]);

  return (
    <div className="flex w-full justify-start">
      <button
        type="button"
        onClick={on_open_drawer}
        aria-label={`查看处理过程：${current.text}`}
        className={cn(
          "group/summary relative flex w-full max-w-full md:max-w-[680px] touch:min-h-11 items-center gap-2",
          "bg-transparent px-1 py-1.5 text-left text-[13.5px] leading-6 text-fg-soft",
          "focus-visible:rounded-control",
        )}
      >
        <span className="flex size-5 shrink-0 items-center justify-center text-fg-soft transition-colors group-hover/summary:text-fg">
          <SummaryBehaviorIcon
            key={`${current.behavior}-${current.icon ?? "default"}`}
            behavior={current.behavior}
            icon={current.icon}
            size={14}
            className={cn(!reduced_motion && transition_key > 0 && "summary-icon-pop")}
          />
        </span>

        {/* 文本与 `>` 避让轨道：严格固定单行高度，点击不重绘主对话流高度。 */}
        <div
          ref={track_ref}
          className="relative flex min-w-0 flex-1 items-center"
          style={{ height: "var(--summary-bar-height)" }}
        >
          {/* 离屏同字号测量标尺，用于精确计算当前摘要文本宽度以驱动 `>` 避让位移。 */}
          <span
            ref={measure_ref}
            aria-hidden="true"
            className="pointer-events-none invisible fixed whitespace-nowrap text-[13.5px] font-normal tracking-normal"
          >
            {current.text}
          </span>

          {/* 上下各保留 0.3 * height 透明过渡区的遮罩视口，防止 translateY 视觉溢出。 */}
          <div
            className="summary-mask-viewport relative min-w-0 flex-1 overflow-hidden"
            style={{ maxWidth: "calc(100% - 22px)" }}
          >
            {exiting && !reduced_motion ? (
              <span
                key={`exit-${exiting.key}-${exiting.item.id}`}
                aria-hidden="true"
                className="summary-line summary-line-exit"
              >
                <span className="summary-text-base">{exiting.item.text}</span>
              </span>
            ) : null}

            <span
              key={`active-${transition_key}-${current.id}`}
              className={cn(
                "summary-line",
                transition_key > 0
                  ? reduced_motion
                    ? "summary-line-enter-reduced"
                    : "summary-line-enter"
                  : undefined,
              )}
            >
              <span className="summary-text-base">{current.text}</span>
              <span
                aria-hidden="true"
                className={cn(
                  "summary-text-shimmer",
                  reduced_motion && "summary-text-shimmer-static",
                )}
              >
                {current.text}
              </span>
            </span>
          </div>

          {/* `>` 避让图标：纯 GPU transform 平滑移动到不遮挡当前摘要文本的位置。 */}
          <span
            aria-hidden="true"
            className="summary-chevron pointer-events-none absolute left-0 top-1/2 inline-flex -translate-y-1/2 items-center justify-center text-muted transition-colors group-hover/summary:text-fg"
            style={{
              transform: `translate3d(${(text_width_px ?? 0) + 4}px, -50%, 0)`,
              opacity: text_width_px !== null ? 1 : 0,
              transition: reduced_motion
                ? "none"
                : `transform ${TRANSITION_DURATION_MS}ms ease-in-out, opacity 160ms ease, color 180ms ease`,
            }}
          >
            <ChevronRight size={14} />
          </span>
        </div>
      </button>
    </div>
  );
}

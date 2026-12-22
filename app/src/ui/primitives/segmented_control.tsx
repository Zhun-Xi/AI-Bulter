import { useLayoutEffect, useRef, useState } from "react";
import { cn } from "@/shared/lib/cn";

export interface SegmentedOption<T extends string> {
  value: T;
  label: string;
}

export interface SegmentedControlProps<T extends string> {
  options: SegmentedOption<T>[];
  value: T;
  onChange: (value: T) => void;
  aria_label: string;
  size?: "sm" | "md";
  /** 允许长文案在窄屏上自然折成两行，避免截断。 */
  multiline?: boolean;
  /** 选项较多时允许横向滚动。 */
  scrollable?: boolean;
  className?: string;
}

/**
 * 胶囊式分段选择器：浅灰轨道 + 白色悬浮滑块（跟随 ResizeObserver 平滑切换），
 * 支持鼠标点击与键盘左右方向键切换。
 */
export function SegmentedControl<T extends string>({
  options,
  value,
  onChange,
  aria_label,
  size = "md",
  multiline = false,
  scrollable = false,
  className,
}: SegmentedControlProps<T>) {
  const active_index = Math.max(
    0,
    options.findIndex((option) => option.value === value),
  );
  const track_ref = useRef<HTMLDivElement | null>(null);
  const item_refs = useRef<(HTMLButtonElement | null)[]>([]);
  const [thumb, setThumb] = useState<{ left: number; width: number } | null>(null);

  useLayoutEffect(() => {
    const syncThumb = (): void => {
      const target = item_refs.current[active_index];
      if (!target) {
        return;
      }
      setThumb({ left: target.offsetLeft, width: target.offsetWidth });
    };
    syncThumb();
    const track = track_ref.current;
    if (!track || typeof ResizeObserver === "undefined") {
      return;
    }
    const observer = new ResizeObserver(syncThumb);
    observer.observe(track);
    return () => observer.disconnect();
  }, [active_index, options.length, multiline, size]);

  function handleKeyDown(event: React.KeyboardEvent<HTMLButtonElement>, index: number): void {
    if (options.length <= 1) {
      return;
    }
    let next_index = -1;
    if (event.key === "ArrowRight" || event.key === "ArrowDown") {
      next_index = (index + 1) % options.length;
    } else if (event.key === "ArrowLeft" || event.key === "ArrowUp") {
      next_index = (index - 1 + options.length) % options.length;
    } else if (event.key === "Home") {
      next_index = 0;
    } else if (event.key === "End") {
      next_index = options.length - 1;
    }
    if (next_index < 0) {
      return;
    }
    event.preventDefault();
    const target = options[next_index];
    if (target) {
      onChange(target.value);
      item_refs.current[next_index]?.focus();
    }
  }

  return (
    <div
      ref={track_ref}
      role="radiogroup"
      aria-label={aria_label}
      data-swipe-exempt={scrollable ? "" : undefined}
      className={cn(
        "relative flex w-full items-stretch gap-0.5 rounded-full bg-fg/[0.055] p-1",
        scrollable && "overflow-x-auto [scrollbar-width:none]",
        className,
      )}
    >
      {thumb ? (
        <span
          aria-hidden="true"
          style={{
            width: thumb.width,
            transform: `translate3d(${thumb.left - 4}px, 0, 0)`,
          }}
          className="pointer-events-none absolute bottom-1 left-1 top-1 rounded-full bg-surface shadow-[0_1px_4px_rgba(16,24,40,0.12),0_0_0_0.5px_rgba(16,24,40,0.05)] transition-[transform,width] duration-[260ms] ease-[cubic-bezier(0.32,0.72,0,1)] motion-reduce:transition-none"
        />
      ) : null}
      {options.map((option, index) => {
        const is_selected = index === active_index;
        return (
          <button
            key={option.value}
            ref={(el) => {
              item_refs.current[index] = el;
            }}
            type="button"
            role="radio"
            aria-checked={is_selected}
            tabIndex={is_selected ? 0 : -1}
            onClick={() => onChange(option.value)}
            onKeyDown={(event) => handleKeyDown(event, index)}
            className={cn(
              "relative z-10 flex flex-1 items-center justify-center rounded-full text-center font-medium",
              "transition-colors duration-[var(--duration-quick)] motion-reduce:transition-none",
              "focus-visible:outline-2 focus-visible:outline-offset-0 focus-visible:outline-accent",
              size === "sm"
                ? "min-h-8 min-w-[40px] px-2 py-1 text-[12px]"
                : multiline
                  ? "min-h-10 touch:min-h-11 min-w-0 px-2 py-1.5 text-[11.5px] leading-[1.3] sm:px-2.5 sm:text-[12.5px]"
                  : "min-h-9 touch:min-h-10 min-w-0 px-2.5 py-1.5 text-[13px]",
              multiline ? "whitespace-normal text-balance" : "whitespace-nowrap truncate",
              is_selected ? "text-fg" : "text-fg-soft hover:text-fg",
            )}
          >
            {option.label}
          </button>
        );
      })}
    </div>
  );
}

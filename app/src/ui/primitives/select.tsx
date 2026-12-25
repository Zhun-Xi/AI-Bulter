import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { Check, ChevronDown } from "lucide-react";
import { cn } from "@/shared/lib/cn";
import { OverlayPortal } from "@/ui/motion/overlay";
import { useOverlayState } from "@/ui/motion/use_presence";
import { LiquidGlassSurface } from "./liquid_glass";

export interface SelectOption {
  value: string;
  label: string;
  hint?: string;
}

export interface SelectDropdownProps {
  value: string;
  options: SelectOption[];
  aria_label: string;
  onChange: (value: string) => void;
  disabled?: boolean;
  variant?: "outline" | "filled";
  className?: string;
}

interface FloatingStyle {
  left: number;
  width: number;
  maxHeight: number;
  top?: number;
  bottom?: number;
}

const VIEWPORT_MARGIN = 8;

/**
 * 自定义下拉：替换浏览器原生 `<select>` 的默认弹出样式。
 *
 * 通过 Portal 固定定位并按视口可用空间动态夹紧位置与高度，
 * 确保在窄屏、滚动容器与抽屉内选项始终完整落在屏幕内。
 */
export function SelectDropdown({
  value,
  options,
  aria_label,
  onChange,
  disabled = false,
  variant = "outline",
  className,
}: SelectDropdownProps) {
  const { is_open, setOpen } = useOverlayState({ close_on_escape: true });
  const [floating, setFloating] = useState<FloatingStyle | null>(null);
  const root_ref = useRef<HTMLDivElement | null>(null);
  const panel_ref = useRef<HTMLDivElement | null>(null);

  useLayoutEffect(() => {
    if (!is_open) {
      setFloating(null);
      return;
    }
    const syncPosition = (): void => {
      const trigger = root_ref.current;
      if (!trigger) {
        return;
      }
      const rect = trigger.getBoundingClientRect();
      const vw = window.innerWidth;
      const vh = window.innerHeight;
      const width = Math.min(Math.max(rect.width, 180), vw - VIEWPORT_MARGIN * 2);
      const left = Math.min(
        Math.max(VIEWPORT_MARGIN, rect.left),
        Math.max(VIEWPORT_MARGIN, vw - width - VIEWPORT_MARGIN),
      );
      const space_below = Math.max(0, vh - rect.bottom - VIEWPORT_MARGIN - 6);
      const space_above = Math.max(0, rect.top - VIEWPORT_MARGIN - 6);
      const drop_up = space_below < 220 && space_above > space_below;
      const maxHeight = Math.max(120, Math.min(264, drop_up ? space_above : space_below));
      setFloating(
        drop_up
          ? { left, width, maxHeight, bottom: vh - rect.top + 6 }
          : { left, width, maxHeight, top: rect.bottom + 6 },
      );
    };
    syncPosition();
    window.addEventListener("resize", syncPosition);
    window.addEventListener("scroll", syncPosition, true);
    return () => {
      window.removeEventListener("resize", syncPosition);
      window.removeEventListener("scroll", syncPosition, true);
    };
  }, [is_open]);

  useEffect(() => {
    if (!is_open) {
      return;
    }
    const on_down = (event: PointerEvent): void => {
      const target = event.target as Node;
      if (
        root_ref.current?.contains(target) ||
        panel_ref.current?.contains(target)
      ) {
        return;
      }
      setOpen(false);
    };
    document.addEventListener("pointerdown", on_down, true);
    return () => document.removeEventListener("pointerdown", on_down, true);
  }, [is_open, setOpen]);

  const selected = options.find((option) => option.value === value);

  return (
    <div ref={root_ref} className={cn("relative", className)}>
      <button
        type="button"
        aria-label={aria_label}
        aria-haspopup="listbox"
        aria-expanded={is_open}
        disabled={disabled}
        onClick={() => setOpen(!is_open)}
        className={cn(
          "flex w-full touch:min-h-11 items-center justify-between gap-2 text-left",
          "text-[14px] touch:text-[16px] text-fg",
          "transition-[background-color,border-color,box-shadow] duration-[var(--duration-instant)]",
          variant === "filled"
            ? "min-h-[46px] rounded-[11px] border-0 bg-fg/[0.045] px-3.5 hover:bg-fg/[0.075] focus:bg-fg/[0.075] focus:outline-none focus:ring-2 focus:ring-accent-soft"
            : "h-10 rounded-control border border-line-strong bg-surface px-3 focus:border-accent focus:outline-none focus:ring-3 focus:ring-accent-soft",
          disabled && "cursor-default opacity-50",
        )}
      >
        <span className={cn("min-w-0 truncate", selected ? "text-fg" : "text-muted")}>
          {selected?.label ?? value}
        </span>
        <ChevronDown
          size={15}
          className={cn(
            "shrink-0 text-muted transition-transform duration-[var(--duration-quick)]",
            is_open && "rotate-180",
          )}
        />
      </button>
      {is_open && floating ? (
        <OverlayPortal>
          <LiquidGlassSurface
            asChild
            variant="card"
            requireRefractionInLight={false}
            tintMode="uniform"
            tintAlpha={0.78}
            light_group="modal"
          >
            <div
              ref={panel_ref}
              role="listbox"
              aria-label={aria_label}
              style={{
                left: floating.left,
                width: floating.width,
                maxHeight: floating.maxHeight,
                top: floating.top,
                bottom: floating.bottom,
              }}
              className="fade-rise fixed z-[120] flex flex-col overflow-hidden rounded-card p-1.5 shadow-float"
            >
              <div className="relative z-10 min-h-0 overflow-y-auto overscroll-contain">
                {options.map((option) => {
                  const is_selected = option.value === value;
                  return (
                    <button
                      key={option.value}
                      type="button"
                      role="option"
                      aria-selected={is_selected}
                      onClick={() => {
                        onChange(option.value);
                        setOpen(false);
                      }}
                      className={cn(
                        "flex w-full touch:min-h-11 items-start gap-2 rounded-control px-2.5 py-2 text-left",
                        "transition-colors duration-[var(--duration-instant)] hover:bg-hover",
                        is_selected && "bg-hover",
                      )}
                    >
                      <span className="mt-0.5 inline-flex size-4 shrink-0 items-center justify-center">
                        {is_selected ? <Check size={13} className="text-accent" /> : null}
                      </span>
                      <span className="flex min-w-0 flex-1 flex-col gap-0.5">
                        <span className="break-words text-[14px] leading-snug text-fg">
                          {option.label}
                        </span>
                        {option.hint ? (
                          <span className="text-[12px] leading-snug text-fg-soft">{option.hint}</span>
                        ) : null}
                      </span>
                    </button>
                  );
                })}
              </div>
            </div>
          </LiquidGlassSurface>
        </OverlayPortal>
      ) : null}
    </div>
  );
}

/** 可多选/单选的胶囊组：思考档位、输入类型、模型能力都用它。 */
export function ChipGroup({
  options,
  selected,
  onToggle,
  disabled,
  className,
}: {
  options: { value: string; label: string; locked?: boolean }[];
  selected: string[];
  onToggle: (value: string) => void;
  disabled?: boolean;
  className?: string;
}) {
  return (
    <div className={cn("flex flex-wrap gap-1.5", className)}>
      {options.map((option) => {
        const is_selected = selected.includes(option.value);
        return (
          <button
            key={option.value}
            type="button"
            disabled={disabled || option.locked}
            aria-pressed={is_selected}
            onClick={() => onToggle(option.value)}
            className={cn(
              "inline-flex touch:min-h-11 items-center gap-1 rounded-pill px-3 py-1.5 text-[13px]",
              "transition-[background-color,color,border-color] duration-[var(--duration-instant)]",
              is_selected
                ? "bg-accent text-accent-fg"
                : "border border-line-strong bg-surface text-fg hover:bg-hover",
              (disabled || option.locked) && "cursor-not-allowed opacity-60",
            )}
          >
            {option.label}
            {option.locked ? <span className="text-[11px] opacity-75">锁定</span> : null}
          </button>
        );
      })}
    </div>
  );
}

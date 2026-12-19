import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { Check, ChevronDown } from "lucide-react";
import { cn } from "@/shared/lib/cn";
import { useOverlayState } from "@/ui/motion/use_presence";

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
  className?: string;
}

/**
 * 自定义下拉：替换浏览器原生 `<select>` 的默认弹出样式。
 *
 * 打开时若下方空间不足（弹窗内靠下的字段会被容器裁剪）自动向上展开。
 * 点面板外或 Esc 关闭；Esc 在捕获阶段拦截，避免连弹窗一起关掉。
 */
export function SelectDropdown({
  value,
  options,
  aria_label,
  onChange,
  disabled = false,
  className,
}: SelectDropdownProps) {
  const { is_open, setOpen } = useOverlayState({ close_on_escape: true });
  const [drop_up, setDropUp] = useState(false);
  const root_ref = useRef<HTMLDivElement | null>(null);

  useLayoutEffect(() => {
    if (!is_open) {
      return;
    }
    const trigger = root_ref.current;
    if (!trigger) {
      return;
    }
    const rect = trigger.getBoundingClientRect();
    setDropUp(rect.bottom + 260 > window.innerHeight && rect.top > 260);
  }, [is_open]);

  useEffect(() => {
    if (!is_open) {
      return;
    }
    const on_down = (event: PointerEvent): void => {
      if (root_ref.current && !root_ref.current.contains(event.target as Node)) {
        setOpen(false);
      }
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
          "flex h-10 w-full touch:min-h-11 items-center justify-between gap-2 rounded-control border border-line-strong bg-surface px-3 text-left",
          "text-[14px] touch:text-[16px] text-fg",
          "transition-[border-color,box-shadow] duration-[var(--duration-instant)]",
          "focus:border-accent focus:outline-none focus:ring-3 focus:ring-accent-soft",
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
      {is_open ? (
        <div
          role="listbox"
          aria-label={aria_label}
          className={cn(
            "absolute left-0 right-0 z-50 max-h-64 overflow-y-auto rounded-card bg-surface p-1.5 shadow-float",
            "fade-rise",
            drop_up ? "bottom-full mb-1.5" : "top-full mt-1.5",
          )}
        >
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
                  <span className="truncate text-[14px] text-fg">{option.label}</span>
                  {option.hint ? (
                    <span className="text-[12px] leading-snug text-muted">{option.hint}</span>
                  ) : null}
                </span>
              </button>
            );
          })}
        </div>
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

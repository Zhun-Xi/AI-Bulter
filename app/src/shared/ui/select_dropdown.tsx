import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { Check, ChevronDown } from "lucide-react";
import { useBackDismiss } from "@/shared/lib/use_back_dismiss";
import { cn } from "@/shared/lib/cn";

export interface SelectDropdownOption {
  value: string;
  label: string;
}

// 触控环境（touch 变体）补到 44px 热区与 16px 字号；桌面保持紧凑的 36px。
const TRIGGER_CLASS =
  "h-9 touch:min-h-11 touch:text-[16px] w-full rounded-control border border-line bg-bg px-3 text-[13px] text-fg transition-[border-color,box-shadow] focus:border-line-strong focus:outline-none focus:ring-3 focus:ring-fg/10";

/**
 * 自定义下拉：替换浏览器原生 `<select>` 的默认弹出样式。
 *
 * 与模型 ID 候选面板同一观感——黑色文字、选中项带勾、悬停反色；
 * 打开时若下方空间不足（弹窗内靠下的字段会被容器裁剪）自动向上展开。
 * 点击面板外或 Esc 关闭；Esc 在捕获阶段拦截，避免连弹窗一起关掉。
 */
export function SelectDropdown({
  value,
  options,
  aria_label,
  onChange,
  disabled = false,
  className,
}: {
  value: string;
  options: SelectDropdownOption[];
  aria_label: string;
  onChange: (value: string) => void;
  disabled?: boolean;
  className?: string;
}) {
  const [is_open, setOpen] = useState(false);
  const [drop_up, setDropUp] = useState(false);
  const root_ref = useRef<HTMLDivElement>(null);

  // 面板打开期间按返回键只收面板，不动路由。
  useBackDismiss(is_open, () => setOpen(false));

  // 打开瞬间测量下方空间，不够就向上展开。
  useLayoutEffect(() => {
    if (!is_open) {
      return;
    }
    const trigger = root_ref.current;
    if (!trigger) {
      return;
    }
    const rect = trigger.getBoundingClientRect();
    setDropUp(rect.bottom + 240 > window.innerHeight && rect.top > 240);
  }, [is_open]);

  useEffect(() => {
    if (!is_open) {
      return;
    }
    const on_down = (event: MouseEvent) => {
      if (root_ref.current && !root_ref.current.contains(event.target as Node)) {
        setOpen(false);
      }
    };
    // 捕获阶段拦 Esc：面板开着时 Esc 只收面板，不冒泡给外层弹窗。
    const on_key = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        event.stopPropagation();
        setOpen(false);
      }
    };
    document.addEventListener("mousedown", on_down);
    document.addEventListener("keydown", on_key, true);
    return () => {
      document.removeEventListener("mousedown", on_down);
      document.removeEventListener("keydown", on_key, true);
    };
  }, [is_open]);

  const selected = options.find((option) => option.value === value);

  return (
    <div ref={root_ref} className={cn("relative", className)}>
      <button
        type="button"
        aria-label={aria_label}
        aria-haspopup="listbox"
        aria-expanded={is_open}
        disabled={disabled}
        onClick={() => setOpen((previous) => !previous)}
        className={cn(
          TRIGGER_CLASS,
          "flex items-center justify-between gap-2 text-left",
          disabled && "cursor-default opacity-50",
        )}
      >
        <span className={cn("min-w-0 truncate", selected ? "text-fg" : "text-muted")}>
          {selected?.label ?? value}
        </span>
        <ChevronDown
          size={14}
          className={cn("shrink-0 text-muted transition-transform", is_open && "rotate-180")}
        />
      </button>
      {is_open ? (
        <div
          role="listbox"
          aria-label={aria_label}
          className={cn(
            "absolute left-0 right-0 z-50 max-h-60 overflow-y-auto rounded-control border border-line bg-bg p-1 shadow-float",
            drop_up ? "bottom-full mb-1" : "top-full mt-1",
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
                  "flex w-full touch:min-h-11 items-center gap-1.5 rounded px-2 py-1.5 text-left text-[12.5px] text-fg hover:bg-canvas",
                  is_selected && "bg-canvas",
                )}
              >
                <span className="inline-flex size-3.5 shrink-0 items-center justify-center">
                  {is_selected ? <Check size={12} /> : null}
                </span>
                <span className="min-w-0 flex-1 truncate">{option.label}</span>
              </button>
            );
          })}
        </div>
      ) : null}
    </div>
  );
}

import { cn } from "@/shared/lib/cn";

export interface SwitchProps {
  checked: boolean;
  onCheckedChange: (checked: boolean) => void;
  disabled?: boolean;
  /** 无障碍标签；没有可见标签时必填。 */
  aria_label?: string;
  id?: string;
  className?: string;
}

/**
 * 开关。
 *
 * 打开态用主题强调色：设置页里开关是少数几个「状态色」，值得占一个颜色位。
 * 拇指位移走同一条缓动，弹到位而不是机械线性。
 * 自身只有 40×24，触控热区由 `touch-target` 居中垫到 44×44。
 */
export function Switch({
  checked,
  onCheckedChange,
  disabled = false,
  aria_label,
  id,
  className,
}: SwitchProps) {
  return (
    <button
      type="button"
      role="switch"
      id={id}
      aria-checked={checked}
      aria-label={aria_label}
      disabled={disabled}
      onClick={() => onCheckedChange(!checked)}
      className={cn(
        "touch-target relative inline-flex h-6 w-10 shrink-0 items-center rounded-full",
        "transition-colors duration-[var(--duration-instant)] motion-reduce:transition-none",
        checked ? "bg-accent" : "bg-line-strong",
        disabled && "cursor-not-allowed opacity-50",
        className,
      )}
    >
      <span
        className={cn(
          "block size-5 rounded-full bg-surface shadow-[0_1px_2px_rgba(16,24,40,.2)]",
          "transition-transform duration-[var(--duration-quick)] ease-[var(--ease-out)] motion-reduce:transition-none",
          checked ? "translate-x-[18px]" : "translate-x-0.5",
        )}
      />
    </button>
  );
}

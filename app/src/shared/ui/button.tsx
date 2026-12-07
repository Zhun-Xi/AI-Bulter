import type { ComponentProps } from "react";
import { cn } from "@/shared/lib/cn";

export type ButtonVariant = "primary" | "secondary" | "ghost" | "danger";
export type ButtonSize = "sm" | "md";

/**
 * 按钮变体。`primary` 与 `secondary` 视觉一致（中性白底灰边），
 * 保留为独立变体名是为了让调用点继续表达「这是主操作」的语义，
 * 将来若要再加一级强调只需改这一处。
 */
const VARIANT_CLASS: Record<ButtonVariant, string> = {
  primary:
    "border border-line bg-bg text-fg hover:border-line-strong hover:bg-canvas active:bg-hover disabled:border-line disabled:bg-canvas disabled:text-muted",
  secondary:
    "border border-line bg-bg text-fg hover:border-line-strong hover:bg-canvas disabled:text-muted",
  ghost: "text-fg hover:bg-hover disabled:text-muted",
  danger:
    "border border-danger/30 bg-bg text-danger hover:border-danger/50 hover:bg-danger/5 disabled:text-danger/50",
};

// 触控环境下（touch 变体）统一抬到 44px 热区；桌面保持紧凑。
const SIZE_CLASS: Record<ButtonSize, string> = {
  sm: "h-8 touch:min-h-11 touch:min-w-11 px-3 text-[12.5px]",
  md: "h-9 touch:min-h-11 touch:min-w-11 px-4 text-[13px]",
};

export interface ButtonProps extends ComponentProps<"button"> {
  variant?: ButtonVariant;
  size?: ButtonSize;
}

export function Button({
  variant = "secondary",
  size = "md",
  type = "button",
  className,
  ...props
}: ButtonProps) {
  return (
    <button
      type={type}
      className={cn(
        "inline-flex shrink-0 items-center justify-center gap-1.5 rounded-control font-medium",
        "transition-[background-color,border-color,color,box-shadow,transform] duration-150",
        // 按压缩放只给细指针（鼠标）：触控端缩放会把 44px 热区一起缩小。
        "fine:active:scale-[0.97] motion-reduce:transition-none",
        "disabled:cursor-not-allowed",
        VARIANT_CLASS[variant],
        SIZE_CLASS[size],
        className,
      )}
      {...props}
    />
  );
}

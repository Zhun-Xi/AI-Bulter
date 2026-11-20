import type { ComponentProps } from "react";
import { cn } from "@/shared/lib/cn";

export type ButtonVariant = "primary" | "secondary" | "ghost" | "danger";
export type ButtonSize = "sm" | "md";

const VARIANT_CLASS: Record<ButtonVariant, string> = {
  primary:
    "border border-accent/25 bg-accent-soft text-accent-fg hover:bg-[#b9efd1] active:bg-[#aaebc7] disabled:border-line disabled:bg-canvas disabled:text-muted",
  secondary:
    "border border-line bg-bg text-fg hover:border-line-strong hover:bg-canvas disabled:text-muted",
  ghost: "text-fg hover:bg-hover disabled:text-muted",
  danger:
    "border border-danger/30 bg-bg text-danger hover:border-danger/50 hover:bg-danger/5 disabled:text-danger/50",
};

const SIZE_CLASS: Record<ButtonSize, string> = {
  sm: "h-8 px-3 text-[12.5px]",
  md: "h-9 px-4 text-[13px]",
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
        "transition-[background-color,border-color,color,box-shadow] duration-150",
        "disabled:cursor-not-allowed",
        VARIANT_CLASS[variant],
        SIZE_CLASS[size],
        className,
      )}
      {...props}
    />
  );
}

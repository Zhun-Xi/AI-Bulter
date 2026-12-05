import type { ComponentProps, ReactNode } from "react";
import { cn } from "@/shared/lib/cn";

export interface IconButtonProps extends Omit<ComponentProps<"button">, "children" | "aria-label"> {
  /** 供无障碍与原生 hover 提示使用。 */
  label: string;
  variant?: "ghost" | "secondary";
  size?: "sm" | "md";
  children: ReactNode;
}

export function IconButton({
  label,
  variant = "ghost",
  size = "md",
  type = "button",
  className,
  children,
  ...props
}: IconButtonProps) {
  return (
    <button
      type={type}
      aria-label={label}
      title={label}
      className={cn(
        "inline-flex shrink-0 items-center justify-center rounded-control text-muted transition-colors duration-150",
        "hover:bg-hover hover:text-fg disabled:cursor-not-allowed disabled:opacity-40 disabled:hover:bg-transparent",
        variant === "secondary" && "border border-line bg-bg text-fg hover:border-line-strong",
        // 触控环境下的热区不小于 44px；调用点不必再手工补。
        size === "sm" ? "size-8 touch:min-h-11 touch:min-w-11" : "size-9 touch:min-h-11 touch:min-w-11",
        className,
      )}
      {...props}
    >
      {children}
    </button>
  );
}

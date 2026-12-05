import type { ComponentProps } from "react";
import { cn } from "@/shared/lib/cn";

export function TextInput({ className, type = "text", ...props }: ComponentProps<"input">) {
  return (
    <input
      type={type}
      className={cn(
        "h-9 w-full rounded-control border border-line bg-bg px-3 text-[13px] text-fg",
        // 触控环境：热区抬到 44px，字号 16px（系统键盘聚焦时不再自动放大页面）。
        "touch:min-h-11 touch:text-[16px]",
        "placeholder:text-muted",
        "transition-[border-color,box-shadow] focus:border-line-strong focus:outline-none focus:ring-3 focus:ring-fg/10",
        "disabled:cursor-not-allowed disabled:bg-canvas disabled:text-muted",
        className,
      )}
      {...props}
    />
  );
}

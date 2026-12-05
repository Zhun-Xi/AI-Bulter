import type { ComponentProps } from "react";
import { cn } from "@/shared/lib/cn";

export function TextArea({ className, ...props }: ComponentProps<"textarea">) {
  return (
    <textarea
      className={cn(
        "min-h-24 w-full resize-y rounded-control border border-line bg-bg px-3.5 py-2.5 text-[13px] text-fg",
        // 触控环境：字号 16px（系统键盘聚焦时不再自动放大页面）。
        "touch:text-[16px]",
        "placeholder:text-muted",
        "transition-[border-color,box-shadow] focus:border-line-strong focus:outline-none focus:ring-3 focus:ring-fg/10",
        "disabled:cursor-not-allowed disabled:bg-canvas disabled:text-muted",
        className,
      )}
      {...props}
    />
  );
}

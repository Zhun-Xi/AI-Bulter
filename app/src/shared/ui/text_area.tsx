import type { ComponentProps } from "react";
import { cn } from "@/shared/lib/cn";

export function TextArea({ className, ...props }: ComponentProps<"textarea">) {
  return (
    <textarea
      className={cn(
        "min-h-24 w-full resize-y rounded-control border border-line bg-bg px-3.5 py-2.5 text-[13px] text-fg",
        "placeholder:text-muted",
        "transition-[border-color,box-shadow] focus:border-accent/60 focus:outline-none focus:ring-3 focus:ring-accent/10",
        "disabled:cursor-not-allowed disabled:bg-canvas disabled:text-muted",
        className,
      )}
      {...props}
    />
  );
}

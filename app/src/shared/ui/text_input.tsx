import type { ComponentProps } from "react";
import { cn } from "@/shared/lib/cn";

export function TextInput({ className, type = "text", ...props }: ComponentProps<"input">) {
  return (
    <input
      type={type}
      className={cn(
        "h-9 w-full rounded-control border border-line bg-bg px-3 text-[13px] text-fg",
        "placeholder:text-muted",
        "transition-[border-color,box-shadow] focus:border-accent/60 focus:outline-none focus:ring-3 focus:ring-accent/10",
        "disabled:cursor-not-allowed disabled:bg-canvas disabled:text-muted",
        className,
      )}
      {...props}
    />
  );
}

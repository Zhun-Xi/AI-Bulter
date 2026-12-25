import type { ComponentProps } from "react";
import { cn } from "@/shared/lib/cn";

export type BadgeTone = "accent" | "neutral" | "danger";

const TONE_CLASS: Record<BadgeTone, string> = {
  accent: "bg-accent-soft text-accent",
  neutral: "bg-fg/[0.06] text-fg-soft",
  danger: "bg-danger-soft text-danger",
};

export interface BadgeProps extends ComponentProps<"span"> {
  tone?: BadgeTone;
}

/** 统一小标签：10.5px 字号、胶囊形、4px 行高基准。 */
export function Badge({ tone = "neutral", className, ...props }: BadgeProps) {
  return (
    <span
      className={cn(
        "inline-flex shrink-0 items-center rounded-pill px-1.5 text-[10.5px] font-medium leading-4",
        TONE_CLASS[tone],
        className,
      )}
      {...props}
    />
  );
}

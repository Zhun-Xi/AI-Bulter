import type { ComponentProps } from "react";
import { cn } from "@/shared/lib/cn";

/**
 * 原生日期 / 时间输入：与 TextInput 同一套外观、焦点态和触控尺寸。
 *
 * `type` 取 "date" | "time" | "datetime-local"，其余属性原样透传给 `<input>`。
 */
export function DateInput({
  className,
  type = "date",
  ...props
}: ComponentProps<"input">) {
  return (
    <input
      type={type}
      className={cn(
        "h-9 w-full rounded-control border border-line bg-bg px-3 text-[13px] text-fg",
        "touch:min-h-11 touch:text-[16px]",
        "transition-[border-color,box-shadow] focus:border-line-strong focus:outline-none focus:ring-3 focus:ring-fg/10",
        "disabled:cursor-not-allowed disabled:bg-canvas disabled:text-muted",
        className,
      )}
      {...props}
    />
  );
}

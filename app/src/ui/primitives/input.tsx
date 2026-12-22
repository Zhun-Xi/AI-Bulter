import type { ComponentProps } from "react";
import { cn } from "@/shared/lib/cn";

export type InputVariant = "outline" | "filled";

const BASE_FIELD_CLASS = cn(
  "w-full text-fg",
  "transition-[background-color,border-color,box-shadow] duration-[var(--duration-instant)]",
  "disabled:cursor-not-allowed disabled:text-muted",
);

const VARIANT_FIELD_CLASS: Record<InputVariant, string> = {
  outline: cn(
    "rounded-control border border-line-strong bg-surface placeholder:text-muted",
    "focus:border-accent focus:outline-none focus:ring-3 focus:ring-accent-soft",
    "disabled:bg-hover",
  ),
  filled: cn(
    "rounded-[11px] border-0 bg-fg/[0.045] placeholder:text-fg-soft/70",
    "hover:bg-fg/[0.065] focus:bg-fg/[0.065] focus:outline-none focus:ring-2 focus:ring-accent-soft",
    "disabled:opacity-55",
  ),
};

export interface TextInputProps extends ComponentProps<"input"> {
  variant?: InputVariant;
}

/** 单行输入；触控环境抬到 44px、字号 16px（系统键盘聚焦时不再自动放大页面）。 */
export function TextInput({
  className,
  type = "text",
  variant = "outline",
  ...props
}: TextInputProps) {
  return (
    <input
      type={type}
      className={cn(
        BASE_FIELD_CLASS,
        VARIANT_FIELD_CLASS[variant],
        variant === "filled"
          ? "h-[44px] touch:min-h-11 touch:text-[16px] px-3.5 text-[14px]"
          : "h-10 touch:min-h-11 touch:text-[16px] px-3 text-[14px]",
        className,
      )}
      {...props}
    />
  );
}

export interface TextAreaProps extends ComponentProps<"textarea"> {
  variant?: InputVariant;
}

export function TextArea({
  className,
  rows = 3,
  variant = "outline",
  ...props
}: TextAreaProps) {
  return (
    <textarea
      rows={rows}
      className={cn(
        BASE_FIELD_CLASS,
        VARIANT_FIELD_CLASS[variant],
        "resize-y touch:text-[16px] px-3 py-2.5 text-[14px] leading-relaxed",
        className,
      )}
      {...props}
    />
  );
}

/** 原生日期/时间输入：外观与文本框一致。 */
export function DateInput({
  className,
  variant = "outline",
  ...props
}: TextInputProps) {
  return (
    <input
      type="date"
      className={cn(
        BASE_FIELD_CLASS,
        VARIANT_FIELD_CLASS[variant],
        "h-10 touch:min-h-11 touch:text-[16px] px-3 text-[14px]",
        className,
      )}
      {...props}
    />
  );
}

/** 表单里的一行：标签在上、控件在下，手机上永远竖排，桌面上可横排。 */
export function Field({
  label,
  hint,
  error,
  children,
  className,
}: {
  label: string;
  hint?: string;
  error?: string | null;
  children: React.ReactNode;
  className?: string;
}) {
  return (
    <label className={cn("flex min-w-0 flex-col gap-1.5", className)}>
      <span className="text-[13px] font-medium text-fg-soft">{label}</span>
      {children}
      {error ? (
        <span className="text-[12px] leading-snug text-danger">{error}</span>
      ) : hint ? (
        <span className="text-[12px] leading-snug text-muted">{hint}</span>
      ) : null}
    </label>
  );
}

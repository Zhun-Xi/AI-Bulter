import type { ComponentProps, ReactNode } from "react";
import { ChevronRight } from "lucide-react";
import { cn } from "@/shared/lib/cn";

/** 白色圆角卡片：页面上所有「浮在背景上」的内容块都用它。 */
export function Surface({ className, ...props }: ComponentProps<"div">) {
  return (
    <div
      className={cn(
        "rounded-card bg-surface shadow-card",
        className,
      )}
      {...props}
    />
  );
}

/** 分组标题：设置页里卡片上方的灰色小标题。 */
export function GroupLabel({ className, ...props }: ComponentProps<"p">) {
  return (
    <p
      className={cn("px-1 text-[13px] font-medium text-fg-soft", className)}
      {...props}
    />
  );
}

/**
 * 分组卡片：若干行 `SettingRow` 的容器。
 *
 * 行与行之间的分割线由容器统一画（`divide-y` + 行内缩进），
 * 这样最后一行下面不会多出一条线。
 */
export function GroupCard({ className, ...props }: ComponentProps<"div">) {
  return (
    <div
      className={cn(
        "divide-y divide-line overflow-hidden rounded-card bg-surface shadow-card",
        className,
      )}
      {...props}
    />
  );
}

export interface SettingRowProps {
  /** 行首图标；不传则文字顶到左边。 */
  icon?: ReactNode;
  label: string;
  /** 标签下方的补充说明。 */
  description?: string;
  /** 右侧控件：开关、数值、标签等。不传且 `onClick` 存在时显示右箭头。 */
  trailing?: ReactNode;
  onClick?: () => void;
  /** 点击后是否显示右箭头（默认在有 onClick 时显示）。 */
  show_chevron?: boolean;
  /** 行首图标的色调。 */
  tone?: "default" | "danger";
  disabled?: boolean;
  className?: string;
}

/**
 * 设置页的一行：图标 + 标签（+ 说明）+ 右侧控件。
 *
 * 可点击的行整行都是热区，触控端高度不低于 44px。
 */
export function SettingRow({
  icon,
  label,
  description,
  trailing,
  onClick,
  show_chevron,
  tone = "default",
  disabled = false,
  className,
}: SettingRowProps) {
  const is_clickable = Boolean(onClick) && !disabled;
  const should_show_chevron = show_chevron ?? Boolean(onClick);
  const Tag = is_clickable ? "button" : "div";

  return (
    <Tag
      {...(is_clickable ? { type: "button" as const, onClick, disabled } : {})}
      className={cn(
        "flex w-full min-w-0 items-center gap-3 px-4 py-3 text-left",
        "touch:min-h-12",
        is_clickable &&
          "transition-colors duration-[var(--duration-instant)] hover:bg-hover fine:active:bg-hover",
        tone === "danger" && "text-danger",
        className,
      )}
    >
      {icon ? (
        <span
          className={cn(
            "flex size-6 shrink-0 items-center justify-center",
            tone === "danger" ? "text-danger" : "text-fg-soft",
          )}
        >
          {icon}
        </span>
      ) : null}
      <span className="flex min-w-0 flex-1 flex-col gap-0.5">
        <span className="truncate text-[15px] text-fg">{label}</span>
        {description ? (
          <span className="text-[12.5px] leading-snug text-muted">{description}</span>
        ) : null}
      </span>
      {trailing ? <span className="flex shrink-0 items-center gap-2">{trailing}</span> : null}
      {should_show_chevron ? (
        <ChevronRight size={16} className="shrink-0 text-muted" aria-hidden="true" />
      ) : null}
    </Tag>
  );
}

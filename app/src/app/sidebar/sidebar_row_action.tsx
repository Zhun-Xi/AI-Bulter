import type { ButtonHTMLAttributes } from "react";
import { Ellipsis } from "lucide-react";
import { cn } from "@/shared/lib/cn";
import { MenuTrigger } from "@/ui/primitives/menu";

export interface SidebarRowMenuTriggerProps
  extends Omit<ButtonHTMLAttributes<HTMLButtonElement>, "children" | "aria-label"> {
  label: string;
}

/**
 * 会话 / 文件夹行的「…」菜单触发钮。
 * 28px 视觉尺寸 + 触控 44px 热区，所有行级菜单共用这一份样式。
 */
export function SidebarRowMenuTrigger({
  label,
  className,
  ...props
}: SidebarRowMenuTriggerProps) {
  return (
    <MenuTrigger
      aria-label={label}
      className={cn(
        "inline-flex size-7 shrink-0 touch:size-11 items-center justify-center rounded-full text-muted",
        "transition-[color,background-color,opacity] duration-[var(--duration-instant)]",
        "hover:bg-hover hover:text-fg",
        className,
      )}
      {...props}
    >
      <Ellipsis size={14} aria-hidden="true" />
    </MenuTrigger>
  );
}

import * as DropdownMenuPrimitive from "@radix-ui/react-dropdown-menu";
import { useState, type ComponentProps } from "react";
import { useBackDismiss } from "@/shared/lib/use_back_dismiss";
import { cn } from "@/shared/lib/cn";

export const DropdownMenuTrigger = DropdownMenuPrimitive.Trigger;
export const DropdownMenuSeparator = DropdownMenuPrimitive.Separator;

type DropdownMenuProps = ComponentProps<typeof DropdownMenuPrimitive.Root>;

/**
 * 下拉菜单根节点：在 Radix 之上记住开合状态并接入返回手势——
 * Android 返回键先收起打开的菜单，而不是直接退出页面。
 * 受控（传 open）与非受控两种用法都支持。
 */
export function DropdownMenu({
  open,
  defaultOpen,
  onOpenChange,
  ...props
}: DropdownMenuProps) {
  const [is_internally_open, setInternallyOpen] = useState(defaultOpen ?? false);
  const is_open = open ?? is_internally_open;

  function handleOpenChange(next_open: boolean): void {
    setInternallyOpen(next_open);
    onOpenChange?.(next_open);
  }

  useBackDismiss(is_open, () => handleOpenChange(false));

  return (
    <DropdownMenuPrimitive.Root open={is_open} onOpenChange={handleOpenChange} {...props} />
  );
}

export function DropdownMenuContent({
  className,
  sideOffset = 4,
  ...props
}: ComponentProps<typeof DropdownMenuPrimitive.Content>) {
  return (
    <DropdownMenuPrimitive.Portal>
      <DropdownMenuPrimitive.Content
        sideOffset={sideOffset}
        // 距屏幕边缘至少留 8px，窄屏上长菜单不会被裁掉。
        collisionPadding={8}
        className={cn(
          "z-50 min-w-[176px] max-w-[calc(100vw-16px)] rounded-card border border-line bg-bg p-1.5 shadow-float",
          className,
        )}
        {...props}
      />
    </DropdownMenuPrimitive.Portal>
  );
}

export interface DropdownMenuItemProps
  extends ComponentProps<typeof DropdownMenuPrimitive.Item> {
  tone?: "default" | "danger";
}

export function DropdownMenuItem({
  className,
  tone = "default",
  ...props
}: DropdownMenuItemProps) {
  return (
    <DropdownMenuPrimitive.Item
      className={cn(
        "flex cursor-pointer select-none items-center gap-2 rounded-control px-2 py-1.5 text-[13px] outline-none",
        // 触控环境下菜单行抬到 44px。
        "touch:min-h-11",
        "data-[highlighted]:bg-hover data-[disabled]:pointer-events-none data-[disabled]:text-muted",
        tone === "danger" ? "text-danger data-[highlighted]:bg-danger/5" : "text-fg",
        className,
      )}
      {...props}
    />
  );
}

export function DropdownMenuLabel({ children }: { children: React.ReactNode }) {
  return (
    <div className="px-2 py-1 text-[11px] font-medium text-muted">{children}</div>
  );
}

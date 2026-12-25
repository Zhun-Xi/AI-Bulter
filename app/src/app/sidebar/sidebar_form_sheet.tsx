import type { ReactNode } from "react";
import { Sheet, SheetFooter } from "@/ui/primitives/sheet";

export interface SidebarFormSheetProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  title: string;
  description?: string;
  footer: ReactNode;
  children: ReactNode;
}

/**
 * 侧栏表单弹窗：统一走新 `Sheet`（桌面居中卡片 / 窄屏底部抽屉），
 * 不再使用已进入淘汰期的旧 `Dialog`。
 */
export function SidebarFormSheet({
  open,
  onOpenChange,
  title,
  description,
  footer,
  children,
}: SidebarFormSheetProps) {
  return (
    <Sheet
      open={open}
      onOpenChange={onOpenChange}
      title={title}
      desktop_width_class="max-w-[400px]"
      auto_focus={false}
    >
      <div className="flex min-h-0 flex-1 flex-col">
        {description ? (
          <p className="shrink-0 px-4 pb-2 text-[13px] leading-snug text-muted">
            {description}
          </p>
        ) : null}
        <div className="min-h-0 flex-1 overflow-y-auto px-4 pb-3 pt-1">{children}</div>
        <SheetFooter>{footer}</SheetFooter>
      </div>
    </Sheet>
  );
}

import type { ReactNode } from "react";
import { cn } from "@/shared/lib/cn";

export interface SectionHeaderProps {
  title: string;
  description?: string;
  action?: ReactNode;
  className?: string;
}

export function SectionHeader({ title, description, action, className }: SectionHeaderProps) {
  // 手机上标题、说明与操作上下排：操作按钮挤在右侧会把说明压成一条窄列。
  return (
    <div className={cn("flex items-start justify-between gap-4 max-md:flex-col max-md:gap-3", className)}>
      <div className="min-w-0">
        <h2 className="text-[16px] font-semibold tracking-[-0.01em] text-fg">{title}</h2>
        {description ? <p className="mt-1 text-[12.5px] text-muted">{description}</p> : null}
      </div>
      {action ? <div className="flex shrink-0 items-center gap-2">{action}</div> : null}
    </div>
  );
}

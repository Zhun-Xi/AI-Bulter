import type { WidgetSize } from "@/types/domain";
import { CircleSlash } from "lucide-react";

export interface UnknownWidgetCardProps {
  type: string;
  size: WidgetSize;
}

/** 未知小组件类型的统一占位卡：不崩整页，提示暂不可用。 */
export function UnknownWidgetCard({ type, size }: UnknownWidgetCardProps) {
  return (
    <section
      aria-label="不可用的小组件"
      className="flex h-full w-full flex-col items-center justify-center gap-2 overflow-hidden rounded-card bg-surface p-3.5 text-center text-muted shadow-card"
    >
      <CircleSlash size={20} aria-hidden="true" />
      <p className="text-[13px] font-medium text-fg-soft">此小组件暂不可用</p>
      <p className="max-w-full truncate font-mono text-[11px] text-muted" title={type}>
        {type || "unknown"} · {size}
      </p>
    </section>
  );
}

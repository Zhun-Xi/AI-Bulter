import { Info } from "lucide-react";
import { cn } from "@/shared/lib/cn";

export interface UnavailableNoteProps {
  description?: string;
  className?: string;
}

/** 尚未开放能力的统一说明：面向用户表达期待，不暴露内部阶段信息。 */
export function UnavailableNote({ description, className }: UnavailableNoteProps) {
  return (
    <div
      className={cn(
        "flex items-start gap-2.5 rounded-card border border-line bg-canvas p-4",
        className,
      )}
    >
      <Info size={16} className="mt-0.5 shrink-0 text-accent" />
      <div className="min-w-0 text-[13px]">
        <p className="font-medium text-fg">即将上线，敬请期待</p>
        {description ? <p className="mt-1 text-muted">{description}</p> : null}
      </div>
    </div>
  );
}

import { Info } from "lucide-react";
import { cn } from "@/shared/lib/cn";

export interface UnavailableNoteProps {
  /** 能力归属阶段，例如「第三阶段」。 */
  phase: string;
  description?: string;
  className?: string;
}

/** 后续阶段能力的统一说明：只做告知，不提供无行为的假按钮。 */
export function UnavailableNote({ phase, description, className }: UnavailableNoteProps) {
  return (
    <div
      className={cn(
        "flex items-start gap-2.5 rounded-card border border-line bg-canvas p-4",
        className,
      )}
    >
      <Info size={16} className="mt-0.5 shrink-0 text-accent" />
      <div className="min-w-0 text-[13px]">
        <p className="font-medium text-fg">该能力属于{phase}，当前版本暂未开放</p>
        {description ? <p className="mt-1 text-muted">{description}</p> : null}
      </div>
    </div>
  );
}

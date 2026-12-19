import type { ReactNode } from "react";
import { cn } from "@/shared/lib/cn";

export interface EmptyStateProps {
  title: string;
  description?: string;
  icon?: ReactNode;
  action?: ReactNode;
  className?: string;
}

export function EmptyState({ title, description, icon, action, className }: EmptyStateProps) {
  return (
    <div className={cn("flex flex-col items-center justify-center gap-2 px-6 py-12 text-center", className)}>
      {icon ? <div className="mb-2 text-muted">{icon}</div> : null}
      <p className="text-[16px] font-medium tracking-[-0.01em] text-fg">{title}</p>
      {description ? (
        <p className="max-w-sm text-[13px] leading-relaxed text-muted">{description}</p>
      ) : null}
      {action ? <div className="mt-3">{action}</div> : null}
    </div>
  );
}

/** 一条骨架块；三块错峰起搏：同一节奏整体闪烁会像「卡住」。 */
export function Skeleton({ className, delay_ms = 0 }: { className?: string; delay_ms?: number }) {
  return (
    <div
      className={cn("animate-pulse rounded-control bg-hover", className)}
      style={delay_ms ? { animationDelay: `${delay_ms}ms` } : undefined}
    />
  );
}

/** 尚未上线功能的占位说明。 */
export function UnavailableNote({ description }: { description: string }) {
  return (
    <div className="rounded-card bg-surface/70 px-4 py-3 text-[13px] leading-relaxed text-fg-soft shadow-card">
      <p className="font-medium text-fg">即将上线，敬请期待</p>
      <p className="mt-1">{description}</p>
    </div>
  );
}

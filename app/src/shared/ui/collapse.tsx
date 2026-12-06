import type { ReactNode } from "react";
import { cn } from "@/shared/lib/cn";

export interface CollapseProps {
  /** 展开为 true、收起为 false；内容始终保留在 DOM 里，才能做双向高度过渡。 */
  open: boolean;
  children: ReactNode;
  className?: string;
}

/**
 * 高度过渡的折叠容器。
 *
 * 用 `grid-template-rows: 0fr → 1fr` 做动画：内容自身高度未知也能过渡，
 * 且不需要测量 DOM。收起时 `inert` + `aria-hidden`，键盘与读屏都不会进入不可见内容。
 * 系统开启「减少动态效果」时不做过渡。
 */
export function Collapse({ open, children, className }: CollapseProps) {
  return (
    <div
      className={cn(
        "grid transition-[grid-template-rows] duration-200 ease-out motion-reduce:transition-none",
        open ? "grid-rows-[1fr]" : "grid-rows-[0fr]",
        className,
      )}
      aria-hidden={!open}
      inert={!open}
    >
      <div className="min-h-0 overflow-hidden">{children}</div>
    </div>
  );
}

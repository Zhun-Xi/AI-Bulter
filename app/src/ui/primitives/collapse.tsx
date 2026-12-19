import type { ReactNode } from "react";
import { cn } from "@/shared/lib/cn";

export interface CollapseProps {
  /** 展开为 true、收起为 false；内容始终保留在 DOM 里，才能做双向高度过渡。 */
  open: boolean;
  children: ReactNode;
  className?: string;
  /**
   * 过渡时长（ms），默认走 `--duration-smooth`。
   *
   * 流式生成期间传 0：消息列表靠 scrollHeight 自动贴底，高度动画会和它抢时序，
   * 表现为「已经在流式输出、页面却看着没动」。
   */
  duration?: number;
}

/**
 * 高度过渡的折叠容器。
 *
 * 用 `grid-template-rows: 0fr → 1fr` 做动画：内容自身高度未知也能过渡，
 * 且不需要测量 DOM。收起时 `inert` + `aria-hidden`，键盘与读屏都不会进入不可见内容。
 */
export function Collapse({ open, children, className, duration }: CollapseProps) {
  return (
    <div
      className={cn(
        "grid grid-rows-[0fr] transition-[grid-template-rows] ease-[var(--ease-out)] motion-reduce:transition-none",
        open && "grid-rows-[1fr]",
        className,
      )}
      style={duration === undefined ? undefined : { transitionDuration: `${duration}ms` }}
      aria-hidden={!open}
      inert={!open}
    >
      <div className="min-h-0 overflow-hidden">{children}</div>
    </div>
  );
}

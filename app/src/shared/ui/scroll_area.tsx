import * as ScrollAreaPrimitive from "@radix-ui/react-scroll-area";
import type { ReactNode } from "react";
import { cn } from "@/shared/lib/cn";

export interface ScrollAreaProps {
  children: ReactNode;
  className?: string;
  viewportClassName?: string;
}

export function ScrollArea({ children, className, viewportClassName }: ScrollAreaProps) {
  return (
    <ScrollAreaPrimitive.Root
      type="hover"
      className={cn("relative overflow-hidden", className)}
    >
      <ScrollAreaPrimitive.Viewport
        className={cn("size-full", viewportClassName)}
        // 关闭 Radix 自动注入的 display:table 包裹层，否则内容按 max-content 撑宽，
        // 侧栏行会超出容器并被 overflow-hidden 裁掉右侧。
        disableImplicitContentElement
      >
        <ScrollAreaPrimitive.Content
          className="w-full"
          style={{ display: "block", minWidth: 0 }}
        >
          {children}
        </ScrollAreaPrimitive.Content>
      </ScrollAreaPrimitive.Viewport>
      <ScrollAreaPrimitive.Scrollbar
        orientation="vertical"
        className={cn(
          "flex w-2 touch-none select-none p-0.5",
          // 滚动条按 Radix 的显示状态渐隐，避免滚动结束瞬间消失。
          "transition-opacity duration-150",
          "data-[state=hidden]:opacity-0 data-[state=visible]:opacity-100",
        )}
      >
        <ScrollAreaPrimitive.Thumb className="flex-1 rounded-full bg-zinc-300" />
      </ScrollAreaPrimitive.Scrollbar>
      <ScrollAreaPrimitive.Corner />
    </ScrollAreaPrimitive.Root>
  );
}

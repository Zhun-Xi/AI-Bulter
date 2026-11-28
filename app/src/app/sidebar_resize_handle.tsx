import { useCallback, useRef } from "react";
import type { MouseEvent as ReactMouseEvent } from "react";

export interface SidebarResizeHandleProps {
  /** 当前侧边栏宽度；拖拽起点宽度以它为准。 */
  width: number;
  /** 拖拽过程中的实时调宽（内存态）。 */
  on_resize: (width: number) => void;
  /** 松开鼠标时落盘；不传则本次调整只生效到刷新前。 */
  on_commit?: () => void;
  /** 拖拽开始/结束信号；宿主用它临时关掉宽度过渡动画，保证跟手。 */
  on_drag_start?: () => void;
  on_drag_end?: () => void;
}

/**
 * 侧边栏右缘的拖拽调宽把手。
 *
 * 拖拽期间监听 document 的 mousemove/mouseup：宽度跟随鼠标（向右拖变宽、
 * 向左拖变窄，与抓住右缘拉伸的直觉一致），
 * 并临时关闭文本选择避免选中侧栏内容。把手是 6px 的透明竖条，悬停才显色。
 */
export function SidebarResizeHandle({
  width,
  on_resize,
  on_commit,
  on_drag_start,
  on_drag_end,
}: SidebarResizeHandleProps) {
  const drag_state = useRef<{ start_x: number; start_width: number } | null>(null);

  const handleMouseDown = useCallback(
    (event: ReactMouseEvent<HTMLDivElement>) => {
      event.preventDefault();
      drag_state.current = { start_x: event.clientX, start_width: width };
      document.body.style.cursor = "col-resize";
      document.body.style.userSelect = "none";
      on_drag_start?.();
      const handleMove = (move_event: MouseEvent) => {
        const state = drag_state.current;
        if (!state) {
          return;
        }
        // 侧栏左缘固定、右缘跟随鼠标：鼠标右移即变宽。
        on_resize(state.start_width + (move_event.clientX - state.start_x));
      };
      const handleUp = () => {
        drag_state.current = null;
        document.body.style.cursor = "";
        document.body.style.userSelect = "";
        document.removeEventListener("mousemove", handleMove);
        document.removeEventListener("mouseup", handleUp);
        on_commit?.();
        on_drag_end?.();
      };
      document.addEventListener("mousemove", handleMove);
      document.addEventListener("mouseup", handleUp);
    },
    [width, on_resize, on_commit, on_drag_start, on_drag_end],
  );

  return (
    <div
      role="separator"
      aria-orientation="vertical"
      aria-label="拖拽调整侧边栏宽度"
      title="拖拽调整侧边栏宽度"
      onMouseDown={handleMouseDown}
      className="absolute inset-y-0 right-0 z-10 w-1.5 cursor-col-resize transition-colors hover:bg-fg/10"
    />
  );
}

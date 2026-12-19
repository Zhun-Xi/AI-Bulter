import type { ReactNode } from "react";
import { cn } from "@/shared/lib/cn";
import { useAppStore } from "@/stores/app_store";
import { useBackDismiss } from "@/shared/lib/use_back_dismiss";
import { useDrag } from "@/ui/motion/use_drag";
import type { SessionDrawerController } from "./use_session_drawer";

/** 屏幕最左这条留给系统返回手势：Android 手势导航会抢走从这里起手的横滑。 */
const SYSTEM_EDGE_GUARD_PX = 28;

/** 手势目标上不该起手滑动的元素：输入、可选中文本、显式标注的区域。 */
const EXCLUDED_SELECTOR = [
  "input",
  "textarea",
  "select",
  "[contenteditable='true']",
  "pre",
  "[data-no-swipe]",
  "[data-swipe-exempt]",
  "[role='slider']",
  "[role='listbox']",
].join(",");

/** 打开中的浮层：有浮层时用户是在操作弹窗，不是想拉抽屉。 */
const OVERLAY_SELECTOR = '[role="dialog"], [role="menu"], [role="listbox"]';

export interface SessionDrawerProps {
  controller: SessionDrawerController;
  width: number;
  /** 手势是否启用（只在聊天页启用）。 */
  gesture_enabled: boolean;
  children: ReactNode;
}

/**
 * 窄屏会话抽屉。
 *
 * 面板与遮罩**始终挂载**：面板平时藏在屏外（`visibility: hidden`），
 * 拖动第一帧就能出画面，不存在「先渲染再滑动」的滞后。
 * 两者由同一个进度驱动，位移与遮罩不透明度不会不同步。
 */
export function SessionDrawer({
  controller,
  width,
  gesture_enabled,
  children,
}: SessionDrawerProps) {
  const is_open = useAppStore((state) => state.is_session_drawer_open);
  const closeSessionDrawer = useAppStore((state) => state.closeSessionDrawer);

  useBackDismiss(is_open, closeSessionDrawer);

  useDrag({
    enabled: gesture_enabled,
    axis: "x",
    extent: width,
    // 只做打开：已打开时不再跟手。关闭走遮罩、返回键与抽屉内导航——
    // 抽屉打开后左滑会撞上系统返回手势，前端不硬扛。
    is_locked: is_open,
    can_start: (event) => {
      // 没有原生排除带之后，最左缘这条窄带留给系统手势。
      if (event.clientX <= SYSTEM_EDGE_GUARD_PX) {
        return false;
      }
      const target = event.target;
      if (target instanceof Element && target.closest(EXCLUDED_SELECTOR)) {
        return false;
      }
      return document.querySelector(OVERLAY_SELECTOR) === null;
    },
    render: controller.follow,
    on_settle: controller.settle,
  });

  return (
    <>
      <div
        ref={controller.mask_ref}
        aria-hidden="true"
        onClick={closeSessionDrawer}
        className="fixed left-0 top-[var(--safe-top)] z-40 h-[var(--app-height)] w-full bg-[#101828]/28"
        style={{ opacity: 0, visibility: "hidden" }}
      />
      <div
        ref={controller.panel_ref}
        role="navigation"
        aria-label="会话历史"
        aria-hidden={!is_open}
        className={cn(
          "fixed bottom-0 left-0 top-[var(--safe-top)] z-40 flex flex-col overflow-hidden",
          "rounded-r-panel bg-surface pb-[var(--safe-bottom)] shadow-float",
          // 面板不参与布局测量，拖动时只改 transform。
          "contain-[layout_paint]",
        )}
        style={{
          width,
          transform: `translate3d(${-width}px, 0, 0)`,
          visibility: "hidden",
        }}
      >
        {children}
      </div>
    </>
  );
}

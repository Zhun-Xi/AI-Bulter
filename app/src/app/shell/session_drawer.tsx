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
    // 抽屉已开时左滑能推回、右滑继续推：同一根手指全程归它。
    allow_reverse: () => is_open,
    on_start: controller.begin,
    on_move: controller.follow,
    // 速度单位是 px/ms，向右为正。
    on_end: (_delta, velocity) => controller.end(velocity),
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
        // 不用 aria-hidden 表达开合：它一变会让整棵子树重渲染，
        // 面板里是完整会话列表，这一下正好卡在动画起步的那一帧。
        // 收起时 visibility: hidden 本身就会把内容移出无障碍树。
        className={cn(
          "fixed bottom-0 left-0 top-[var(--safe-top)] z-40 flex flex-col overflow-hidden",
          "rounded-r-panel bg-surface pb-[var(--safe-bottom)] shadow-float",
          // 面板不参与布局测量，拖动时只改 transform。
          "contain-[layout_paint]",
        )}
        style={{
          width,
          transform: `translate3d(${-(width + 24)}px, 0, 0)`,
          visibility: "hidden",
          // 提升成独立合成层：每帧只改 transform，不触发重绘/重排。
          willChange: "transform",
        }}
      >
        {/* 首次打开前不渲染列表：冷启动时几十个会话行各自订阅 store，
            提前挂上会把「点按钮」那一下变成一次长渲染。 */}
        {controller.is_content_mounted ? children : null}
      </div>
    </>
  );
}

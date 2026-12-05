import { useEffect, useRef, useState } from "react";
import { useBackDismiss } from "@/shared/lib/use_back_dismiss";
import type { Breakpoint } from "@/shared/lib/use_breakpoint";
import { isDesktopRuntime } from "@/shared/lib/platform";
import { cn } from "@/shared/lib/cn";
import { useAppStore } from "@/stores/app_store";
import { Sidebar, type SidebarVariant } from "./sidebar";
import { SidebarResizeHandle } from "./sidebar_resize_handle";
import { TITLEBAR_HEIGHT } from "./title_bar";

/** 抽屉右侧至少留出的遮罩宽度：再窄就没有地方可点着关闭。 */
const OVERLAY_MASK_MIN_WIDTH = 56;
/** 抽屉的最小宽度：再窄连会话标题都放不下。 */
const OVERLAY_MIN_WIDTH = 160;

/** 抽屉的实际宽度：窄屏上不超出「视口减去关闭热区」。 */
export function resolveSidebarOverlayWidth(sidebar_width: number): number {
  return Math.max(
    OVERLAY_MIN_WIDTH,
    Math.min(sidebar_width, window.innerWidth - OVERLAY_MASK_MIN_WIDTH),
  );
}

export interface SidebarRegionProps {
  breakpoint: Breakpoint;
  variant: SidebarVariant;
  /** 左缘右滑过程中的实时位移；非滑动期间为 null。 */
  swipe_offset: number | null;
}

/**
 * 侧栏区域：同一份侧栏内容，三种出场的统一入口。
 * - 宽屏：常驻，可拖拽调宽、可折叠成图标条；
 * - 中屏：常驻图标条，点徽标展开为覆盖层；
 * - 窄屏：无常驻，汉堡按钮或左缘右滑唤出抽屉。
 */
export function SidebarRegion({ breakpoint, variant, swipe_offset }: SidebarRegionProps) {
  const is_sidebar_collapsed = useAppStore((state) => state.is_sidebar_collapsed);
  const is_overlay_open = useAppStore((state) => state.is_sidebar_overlay_open);
  const sidebar_width = useAppStore((state) => state.sidebar_width);
  const toggleSidebarCollapsed = useAppStore((state) => state.toggleSidebarCollapsed);
  const setSidebarWidth = useAppStore((state) => state.setSidebarWidth);
  const commitSidebarWidth = useAppStore((state) => state.commitSidebarWidth);
  const openSidebarOverlay = useAppStore((state) => state.openSidebarOverlay);
  const closeSidebarOverlay = useAppStore((state) => state.closeSidebarOverlay);
  // 拖拽调宽时关闭宽度过渡，把手才会跟手而不是慢半拍。
  const [is_resizing, setResizing] = useState(false);
  // 抽屉若是滑出来的，松手后接着显示打开态，不再重播一遍入场动画。
  const is_opened_by_swipe = useRef(false);

  useBackDismiss(is_overlay_open, closeSidebarOverlay);

  const is_docked = breakpoint !== "narrow";
  const is_medium = breakpoint === "medium";
  const is_swiping = breakpoint === "narrow" && swipe_offset !== null;
  const show_overlay = is_medium
    ? is_overlay_open
    : breakpoint === "narrow" && (is_overlay_open || is_swiping);

  useEffect(() => {
    if (is_swiping) {
      is_opened_by_swipe.current = true;
    } else if (!is_overlay_open) {
      is_opened_by_swipe.current = false;
    }
  }, [is_swiping, is_overlay_open]);

  return (
    <>
      {is_docked ? (
        <aside
          className={cn(
            "relative h-full shrink-0 overflow-hidden border-r border-line bg-sidebar transition-[width] duration-200",
            (is_medium || is_sidebar_collapsed) && "w-16",
          )}
          style={
            !is_medium && !is_sidebar_collapsed
              ? {
                  width: sidebar_width,
                  transitionDuration: is_resizing ? "0s" : undefined,
                }
              : undefined
          }
        >
          <Sidebar
            collapsed={is_medium || is_sidebar_collapsed}
            variant={variant}
            onToggleCollapse={is_medium ? undefined : toggleSidebarCollapsed}
            onExpand={is_medium ? openSidebarOverlay : undefined}
            onNavigate={is_medium ? closeSidebarOverlay : undefined}
          />
          {breakpoint === "wide" && !is_sidebar_collapsed ? (
            <SidebarResizeHandle
              width={sidebar_width}
              on_resize={setSidebarWidth}
              on_commit={commitSidebarWidth}
              on_drag_start={() => setResizing(true)}
              on_drag_end={() => setResizing(false)}
            />
          ) : null}
        </aside>
      ) : null}

      {show_overlay ? (
        <SidebarOverlay
          width={resolveSidebarOverlayWidth(sidebar_width)}
          variant={variant}
          swipe_offset={is_swiping ? swipe_offset : null}
          // 桌面窄窗口里从标题栏下沿开始，避免盖住窗口控制按钮；手机与平板让开状态栏即可。
          top={isDesktopRuntime() ? TITLEBAR_HEIGHT : "var(--safe-top)"}
          // 窄屏有底部标签栏，抽屉里不再重复顶级入口，只留会话相关内容。
          show_destinations={is_medium}
          show_resize_handle={is_medium}
          animate={!is_opened_by_swipe.current}
          on_close={closeSidebarOverlay}
        />
      ) : null}
    </>
  );
}

interface SidebarOverlayProps {
  width: number;
  variant: SidebarVariant;
  /** 不为 null 表示正处于左缘滑动中：跟手位移，遮罩不拦截触摸。 */
  swipe_offset: number | null;
  top: number | string;
  show_destinations: boolean;
  show_resize_handle: boolean;
  animate: boolean;
  on_close: () => void;
}

/** 覆盖在内容之上的侧栏：中屏展开层与窄屏抽屉共用，也承接边缘滑动的跟手预览。 */
function SidebarOverlay({
  width,
  variant,
  swipe_offset,
  top,
  show_destinations,
  show_resize_handle,
  animate,
  on_close,
}: SidebarOverlayProps) {
  const sidebar_width = useAppStore((state) => state.sidebar_width);
  const setSidebarWidth = useAppStore((state) => state.setSidebarWidth);
  const commitSidebarWidth = useAppStore((state) => state.commitSidebarWidth);
  const is_swiping = swipe_offset !== null;

  return (
    <div
      className="fixed inset-x-0 bottom-0 z-40"
      style={{ top }}
      aria-hidden={is_swiping || undefined}
    >
      <div
        className={cn("absolute inset-0 bg-[#101828]/20", is_swiping && "pointer-events-none")}
        style={is_swiping ? { opacity: Math.min(swipe_offset / width, 1) } : undefined}
        onClick={is_swiping ? undefined : on_close}
        aria-hidden="true"
      />
      <div
        className={cn(
          "absolute left-0 top-0 h-full overflow-hidden border-r border-line bg-sidebar pb-[var(--safe-bottom)] shadow-float",
          animate && "drawer-slide",
        )}
        style={{
          width,
          transform: is_swiping ? `translateX(${swipe_offset - width}px)` : undefined,
        }}
      >
        <Sidebar
          collapsed={false}
          variant={variant}
          show_destinations={show_destinations}
          onNavigate={on_close}
        />
        {show_resize_handle ? (
          <SidebarResizeHandle
            width={sidebar_width}
            on_resize={setSidebarWidth}
            on_commit={commitSidebarWidth}
          />
        ) : null}
      </div>
    </div>
  );
}

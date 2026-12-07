import { m, useTransform, type MotionValue } from "motion/react";
import { useEffect, useState } from "react";
import { useBackDismiss } from "@/shared/lib/use_back_dismiss";
import type { Breakpoint } from "@/shared/lib/use_breakpoint";
import { isDesktopRuntime } from "@/shared/lib/platform";
import { cn } from "@/shared/lib/cn";
import { useAppStore } from "@/stores/app_store";
import { Sidebar, type SidebarVariant } from "./sidebar";
import { SidebarResizeHandle } from "./sidebar_resize_handle";
import { TITLEBAR_HEIGHT } from "./title_bar";
import type { SidebarDrawerController } from "./use_sidebar_drawer";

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
  /** 窄屏抽屉的开合编排（手势、吸附、按钮开关共用）。 */
  drawer: SidebarDrawerController;
}

/**
 * 侧栏区域：同一份侧栏内容，三种出场的统一入口。
 * - 宽屏：常驻，可拖拽调宽、可折叠成图标条；
 * - 中屏：常驻图标条，点徽标展开为覆盖层；
 * - 窄屏：无常驻，汉堡按钮或任意处右滑唤出抽屉。
 */
export function SidebarRegion({ breakpoint, variant, drawer }: SidebarRegionProps) {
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

  useBackDismiss(is_overlay_open, closeSidebarOverlay);

  const is_docked = breakpoint !== "narrow";
  const is_medium = breakpoint === "medium";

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

      {/* 中屏覆盖层：点徽标展开，行为不变，仍由 open 状态直接控制。 */}
      {is_medium && is_overlay_open ? (
        <MediumOverlay
          width={resolveSidebarOverlayWidth(sidebar_width)}
          variant={variant}
          on_close={closeSidebarOverlay}
        />
      ) : null}

      {/* 窄屏抽屉：挂载与位移由 progress 单一驱动，关到底才卸载。 */}
      {breakpoint === "narrow" && drawer.is_mounted ? (
        <NarrowDrawer
          width={resolveSidebarOverlayWidth(sidebar_width)}
          variant={variant}
          progress={drawer.progress}
          on_close={closeSidebarOverlay}
        />
      ) : null}
    </>
  );
}

interface SidebarOverlayShellProps {
  width: number;
  variant: SidebarVariant;
  on_close: () => void;
  show_destinations?: boolean;
  show_resize_handle?: boolean;
}

/** 中屏覆盖层：从标题栏下沿开始，避免盖住窗口控制按钮。 */
function MediumOverlay({
  width,
  variant,
  on_close,
}: SidebarOverlayShellProps) {
  const sidebar_width = useAppStore((state) => state.sidebar_width);
  const setSidebarWidth = useAppStore((state) => state.setSidebarWidth);
  const commitSidebarWidth = useAppStore((state) => state.commitSidebarWidth);

  return (
    <div
      className="fixed inset-x-0 bottom-0 z-40"
      // 桌面窄窗口里从标题栏下沿开始；手机与平板让开状态栏即可。
      style={{ top: isDesktopRuntime() ? TITLEBAR_HEIGHT : "var(--safe-top)" }}
    >
      <div
        className="absolute inset-0 bg-[#101828]/20 animate-in fade-in-0 duration-150"
        onClick={on_close}
        aria-hidden="true"
      />
      <div
        className={cn(
          "absolute left-0 top-0 h-full overflow-hidden border-r border-line bg-sidebar pb-[var(--safe-bottom)] shadow-float",
          "animate-in slide-in-from-left duration-200",
        )}
        style={{ width }}
      >
        <Sidebar
          collapsed={false}
          variant={variant}
          show_destinations
          onNavigate={on_close}
        />
        <SidebarResizeHandle
          width={sidebar_width}
          on_resize={setSidebarWidth}
          on_commit={commitSidebarWidth}
        />
      </div>
    </div>
  );
}

interface NarrowDrawerProps {
  width: number;
  variant: SidebarVariant;
  progress: MotionValue<number>;
  on_close: () => void;
}

/**
 * 窄屏抽屉。
 *
 * 位移与遮罩透明度都从同一个 progress 派生：
 * progress = 0 时抽屉完全在屏幕外、遮罩透明；= width 时完全打开。
 * 因为 progress 由手势和弹簧共同驱动，拖动中途松手不会有跳变。
 */
function NarrowDrawer({ width, variant, progress, on_close }: NarrowDrawerProps) {
  const drawer_x = useTransform(progress, (value) => value - width);
  const mask_opacity = useTransform(progress, [0, width], [0, 1]);
  // 完全打开后遮罩要能点着关闭；拖动中不拦截触摸。
  const [is_settled_open, setSettledOpen] = useState(false);

  useEffect(() => {
    function sync(value: number): void {
      setSettledOpen(value >= width - 1);
    }
    sync(progress.get());
    return progress.on("change", sync);
  }, [progress, width]);

  return (
    <div
      className="fixed inset-x-0 bottom-0 z-40"
      style={{ top: "var(--safe-top)" }}
    >
      <m.div
        className={cn(
          "absolute inset-0 bg-[#101828]/20",
          !is_settled_open && "pointer-events-none",
        )}
        style={{ opacity: mask_opacity }}
        onClick={is_settled_open ? on_close : undefined}
        aria-hidden="true"
      />
      <m.div
        className="absolute left-0 top-0 h-full overflow-hidden border-r border-line bg-sidebar pb-[var(--safe-bottom)] shadow-float"
        style={{ width, x: drawer_x }}
      >
        <Sidebar
          collapsed={false}
          variant={variant}
          show_destinations={false}
          onNavigate={on_close}
        />
      </m.div>
    </div>
  );
}

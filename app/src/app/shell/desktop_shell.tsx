import { useEffect, useRef, useState } from "react";
import { Outlet, useLocation, useNavigate } from "react-router-dom";
import { PanelLeftOpen } from "lucide-react";
import { cn } from "@/shared/lib/cn";
import {
  DEFAULT_SIDEBAR_WIDTH,
  SIDEBAR_MAX_WIDTH,
  SIDEBAR_MIN_WIDTH,
  useAppStore,
} from "@/stores/app_store";
import { useBreakpoint } from "@/shared/lib/use_breakpoint";
import { SessionSidebar } from "@/app/sidebar/session_sidebar";
import { SidebarBrandHeader } from "@/app/sidebar/sidebar_brand_header";
import {
  SidebarPrimaryNav,
  SidebarSettingsNav,
} from "@/app/sidebar/sidebar_nav";
import { IconButton } from "@/ui/primitives/button";
import { Presence, type PresenceMotion } from "@/ui/motion/presence";
import { DURATION_QUICK, EASE_IN, EASE_OUT } from "@/ui/motion/curves";
import { GLIDE_CLOSE_MS, GLIDE_EASING, GLIDE_OPEN_MS } from "@/ui/motion/spring";
import { OverlayPortal, useFocusTrap, useScrollLock } from "@/ui/motion/overlay";
import { useOverlayState } from "@/ui/motion/use_presence";
import { useDrag } from "@/ui/motion/use_drag";
import { PageTabBarHost } from "./mobile_tab_bar";
import { PRIMARY_NAV_ENTRIES } from "./nav_entries";
import { usePageChromeStore } from "./page_chrome";
import { PageHeaderHost } from "./page_header";
import { TitleBar, TITLEBAR_HEIGHT } from "./title_bar";

const OVERLAY_MASK_MOTION: PresenceMotion = {
  enter: { from: { opacity: "0" }, to: { opacity: "1" }, duration: DURATION_QUICK, easing: EASE_OUT },
  exit: { from: { opacity: "1" }, to: { opacity: "0" }, duration: DURATION_QUICK, easing: EASE_IN },
};

/** 侧栏覆盖层复用 HIG glide：开从容、关干脆。 */
const OVERLAY_PANEL_MOTION: PresenceMotion = {
  enter: {
    from: { transform: "translate3d(-100%, 0, 0)" },
    to: { transform: "translate3d(0, 0, 0)" },
    duration: GLIDE_OPEN_MS,
    easing: GLIDE_EASING,
  },
  exit: {
    from: { transform: "translate3d(0, 0, 0)" },
    to: { transform: "translate3d(-100%, 0, 0)" },
    duration: GLIDE_CLOSE_MS,
    easing: GLIDE_EASING,
  },
};

/**
 * 桌面形态：自绘标题栏 + 常驻侧栏 + 内容区。
 *
 * 布局与重写前完全一致：
 * - 宽屏（≥1024）：常驻侧栏，可拖拽调宽、可折叠成图标条；
 * - 中屏（768–1023）：默认图标条，点徽标展开为覆盖层。
 * 只换视觉语言。侧栏内容在设置路由下换成设置导航，其余时候是会话列表。
 */
export function DesktopShell() {
  const location = useLocation();
  const navigate = useNavigate();
  const breakpoint = useBreakpoint();
  const sidebar_width = useAppStore((state) => state.sidebar_width);
  const is_collapsed = useAppStore((state) => state.is_sidebar_collapsed);
  const is_overlay_open = useAppStore((state) => state.is_sidebar_overlay_open);
  const setSidebarWidth = useAppStore((state) => state.setSidebarWidth);
  const commitSidebarWidth = useAppStore((state) => state.commitSidebarWidth);
  const toggleSidebarCollapsed = useAppStore((state) => state.toggleSidebarCollapsed);
  const openSidebarOverlay = useAppStore((state) => state.openSidebarOverlay);
  const closeSidebarOverlay = useAppStore((state) => state.closeSidebarOverlay);
  const has_header = usePageChromeStore((state) => Boolean(state.header));
  const show_desktop_tab_bar = usePageChromeStore(
    (state) => state.tab_bar.visible && state.tab_bar.showOnDesktop,
  );
  const [is_resizing, setResizing] = useState(false);
  const overlay_content_ref = useRef<HTMLDivElement | null>(null);

  const is_settings = location.pathname.startsWith("/settings");
  const is_medium = breakpoint === "medium";
  // 中屏默认收成图标条：空间不够放会话列表，展开要盖住内容。
  const show_rail = is_medium || is_collapsed;

  const overlay_open = is_medium && is_overlay_open;
  const { is_open: is_overlay_shown } = useOverlayState({
    open: overlay_open,
    on_open_change: (open) => {
      if (!open) {
        closeSidebarOverlay();
      }
    },
  });
  useFocusTrap(overlay_content_ref, is_overlay_shown, true);
  useScrollLock(is_overlay_shown);

  // 断点变化即关闭覆盖层：中屏展开层不会跨形态残留。
  useEffect(() => {
    closeSidebarOverlay();
  }, [breakpoint, closeSidebarOverlay]);

  function navigateTo(to: string): void {
    void navigate(to);
  }

  function handleOverlayNavigate(to: string): void {
    closeSidebarOverlay();
    navigateTo(to);
  }

  return (
    <div className="flex h-full min-h-0 w-full flex-col overflow-hidden">
      <TitleBar />
      <div className="flex min-h-0 w-full flex-1 overflow-hidden">
        <aside
          className={cn(
            "relative flex h-full shrink-0 flex-col overflow-hidden border-r border-line",
            "bg-surface-raised transition-[width] duration-[var(--duration-smooth)] ease-[var(--ease-out)] motion-reduce:transition-none",
          )}
          style={{
            width: show_rail ? 64 : sidebar_width,
            transitionDuration: is_resizing ? "0s" : undefined,
          }}
        >
          <div
            key={show_rail ? "rail" : "expanded"}
            className="sidebar-content-enter flex h-full min-h-0 flex-col"
          >
            {show_rail ? (
              <CollapsedRail
                is_settings={is_settings}
                on_expand={is_medium ? openSidebarOverlay : toggleSidebarCollapsed}
                on_navigate={navigateTo}
              />
            ) : (
              <div className="flex h-full min-h-0 flex-col">
                <SidebarBrandHeader
                  toggle_label="收起侧边栏"
                  on_toggle={toggleSidebarCollapsed}
                />

                {is_settings ? (
                  <div className="min-h-0 flex-1 overflow-y-auto px-2 pb-3 pt-3">
                    <SidebarSettingsNav variant="row" on_navigate={navigateTo} />
                  </div>
                ) : (
                  <>
                    <div className="min-h-0 flex-1">
                      <SessionSidebar show_header />
                    </div>
                    <SidebarPrimaryNav
                      variant="row"
                      entries={PRIMARY_NAV_ENTRIES.filter((entry) => entry.to !== "/chat")}
                      on_navigate={navigateTo}
                      className="shrink-0 border-t border-line px-2 py-2"
                    />
                  </>
                )}
              </div>
            )}
          </div>

          {show_rail ? null : (
            <SidebarResizeHandle
              width={sidebar_width}
              on_resize={setSidebarWidth}
              on_commit={commitSidebarWidth}
              on_drag_start={() => setResizing(true)}
              on_drag_end={() => setResizing(false)}
            />
          )}
        </aside>

        {/* 中屏展开层：点图标条上的展开键打开；点遮罩、按 Esc / 返回键或导航后收起。 */}
        <OverlayPortal>
          <Presence
            open={is_overlay_shown}
            motion={OVERLAY_MASK_MOTION}
            className="fixed inset-x-0 bottom-0 z-40 bg-mask"
            style={{ top: TITLEBAR_HEIGHT }}
            onClick={closeSidebarOverlay}
          />
          <Presence
            open={is_overlay_shown}
            motion={OVERLAY_PANEL_MOTION}
            role="dialog"
            aria-modal
            aria-label="侧边栏"
            className="fixed bottom-0 left-0 z-40 flex flex-col overflow-hidden rounded-r-panel bg-surface shadow-float"
            style={{ top: TITLEBAR_HEIGHT, width: sidebar_width }}
          >
            <div ref={overlay_content_ref} className="flex h-full min-h-0 flex-col">
              <SidebarBrandHeader
                toggle_label="关闭侧边栏"
                on_toggle={closeSidebarOverlay}
              />
              {is_settings ? (
                <div className="min-h-0 flex-1 overflow-y-auto px-2 pb-3 pt-3">
                  <SidebarSettingsNav variant="row" on_navigate={handleOverlayNavigate} />
                </div>
              ) : (
                <div className="min-h-0 flex-1">
                  <SessionSidebar show_header on_navigate={closeSidebarOverlay} />
                </div>
              )}
            </div>
          </Presence>
        </OverlayPortal>

        <div
          className="relative flex min-w-0 flex-1 flex-col overflow-hidden"
          style={
            {
              "--page-header-offset": has_header ? "var(--page-header-height)" : "0px",
              "--mobile-tab-bar-offset": show_desktop_tab_bar
                ? "var(--mobile-tab-bar-clearance)"
                : "0px",
            } as React.CSSProperties
          }
        >
          <PageHeaderHost />
          <Outlet />
          {show_desktop_tab_bar ? <PageTabBarHost /> : null}
        </div>
      </div>
    </div>
  );
}

function CollapsedRail({
  is_settings,
  on_expand,
  on_navigate,
}: {
  is_settings: boolean;
  on_expand: () => void;
  on_navigate: (to: string) => void;
}) {
  return (
    <div className="flex h-full min-h-0 flex-col items-center gap-1 px-2 py-3">
      <IconButton label="展开侧边栏" size="sm" className="mb-2" onClick={on_expand}>
        <PanelLeftOpen size={16} />
      </IconButton>
      {is_settings ? (
        <SidebarSettingsNav variant="rail" on_navigate={on_navigate} />
      ) : (
        <SidebarPrimaryNav variant="rail" on_navigate={on_navigate} />
      )}
    </div>
  );
}

/** 侧栏右侧的拖拽调宽把手：只有宽屏常驻侧栏才有，支持指针拖拽与方向键。 */
function SidebarResizeHandle({
  width,
  on_resize,
  on_commit,
  on_drag_start,
  on_drag_end,
}: {
  width: number;
  on_resize: (width: number) => void;
  on_commit: () => void;
  on_drag_start: () => void;
  on_drag_end: () => void;
}) {
  const handle_ref = useRef<HTMLDivElement | null>(null);
  const width_ref = useRef(width);
  width_ref.current = width;
  const start_width_ref = useRef(width);

  const clamp_width = (value: number): number =>
    Math.min(SIDEBAR_MAX_WIDTH, Math.max(SIDEBAR_MIN_WIDTH, Math.round(value)));

  function handleKeyDown(event: React.KeyboardEvent<HTMLDivElement>): void {
    if (event.key !== "ArrowLeft" && event.key !== "ArrowRight") {
      return;
    }
    event.preventDefault();
    const step = event.shiftKey ? 48 : 16;
    const next = clamp_width(width_ref.current + (event.key === "ArrowRight" ? step : -step));
    on_resize(next);
    on_commit();
  }

  useDrag({
    enabled: true,
    axis: "x",
    root_ref: handle_ref,
    can_start: (event) => event.button === 0,
    on_start: () => {
      start_width_ref.current = width_ref.current;
      on_drag_start();
      document.body.style.userSelect = "none";
      document.body.style.cursor = "col-resize";
    },
    on_move: (delta) => {
      on_resize(clamp_width(start_width_ref.current + delta));
    },
    on_end: () => {
      document.body.style.userSelect = "";
      document.body.style.cursor = "";
      on_commit();
      on_drag_end();
    },
  });

  return (
    <div
      ref={handle_ref}
      role="separator"
      tabIndex={0}
      aria-orientation="vertical"
      aria-label="调整侧栏宽度"
      aria-valuemin={SIDEBAR_MIN_WIDTH}
      aria-valuemax={SIDEBAR_MAX_WIDTH}
      aria-valuenow={width}
      title="拖动或使用方向键调整侧栏宽度"
      onKeyDown={handleKeyDown}
      className={cn(
        "absolute right-0 top-0 h-full w-2 cursor-col-resize touch-none transition-colors",
        "hover:bg-accent/30 focus-visible:bg-accent/40 focus-visible:outline-none",
      )}
    />
  );
}

export { DEFAULT_SIDEBAR_WIDTH };

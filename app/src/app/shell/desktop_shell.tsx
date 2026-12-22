import { useEffect, useRef, useState } from "react";
import { NavLink, Outlet, useLocation, useNavigate } from "react-router-dom";
import { MessageCircle, PanelLeftClose, PanelLeftOpen } from "lucide-react";
import app_icon_url from "@/assets/app_icon.png";
import { cn } from "@/shared/lib/cn";
import { useAppStore } from "@/stores/app_store";
import { useBreakpoint } from "@/shared/lib/use_breakpoint";
import { SessionSidebar } from "@/app/sidebar/session_sidebar";
import { Presence, type PresenceMotion } from "@/ui/motion/presence";
import { DURATION_QUICK, DURATION_SMOOTH, EASE_IN, EASE_OUT } from "@/ui/motion/curves";
import { PageTabBarHost } from "./mobile_tab_bar";
import {
  PRIMARY_NAV_ENTRIES,
  SETTINGS_NAV_ENTRIES,
  type NavEntry,
  type SettingsNavEntry,
} from "./nav_entries";
import { usePageChromeStore } from "./page_chrome";
import { PageHeaderHost } from "./page_header";
import { TitleBar } from "./title_bar";

/** 侧栏宽度可调范围与默认值。 */
const SIDEBAR_MIN_WIDTH = 240;
const SIDEBAR_MAX_WIDTH = 480;
const DEFAULT_SIDEBAR_WIDTH = 300;

const OVERLAY_MASK_MOTION: PresenceMotion = {
  enter: { from: { opacity: "0" }, to: { opacity: "1" }, duration: DURATION_QUICK, easing: EASE_OUT },
  exit: { from: { opacity: "1" }, to: { opacity: "0" }, duration: DURATION_QUICK, easing: EASE_IN },
};

const OVERLAY_PANEL_MOTION: PresenceMotion = {
  enter: {
    from: { transform: "translate3d(-100%, 0, 0)" },
    to: { transform: "translate3d(0, 0, 0)" },
    duration: DURATION_SMOOTH,
    easing: EASE_OUT,
  },
  exit: {
    from: { transform: "translate3d(0, 0, 0)" },
    to: { transform: "translate3d(-100%, 0, 0)" },
    duration: DURATION_QUICK,
    easing: EASE_IN,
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

  const is_settings = location.pathname.startsWith("/settings");
  const is_medium = breakpoint === "medium";
  // 中屏默认收成图标条：空间不够放会话列表，展开要盖住内容。
  const show_rail = is_medium || is_collapsed;

  // 断点变化即关闭覆盖层：中屏展开层不会跨形态残留。
  useEffect(() => {
    closeSidebarOverlay();
  }, [breakpoint, closeSidebarOverlay]);

  function navigateTo(to: string): void {
    void navigate(to);
  }

  return (
    <div className="flex h-full min-h-0 w-full flex-col overflow-hidden">
      <TitleBar />
      <div className="flex min-h-0 w-full flex-1 overflow-hidden">
        <aside
          className={cn(
            "relative flex h-full shrink-0 flex-col overflow-hidden border-r border-line",
            "bg-surface-raised transition-[width] duration-[var(--duration-quick)]",
          )}
          style={{
            width: show_rail ? 64 : sidebar_width,
            transitionDuration: is_resizing ? "0s" : undefined,
          }}
        >
          {show_rail ? (
            <CollapsedRail
              is_settings={is_settings}
              on_expand={is_medium ? openSidebarOverlay : toggleSidebarCollapsed}
              on_navigate={navigateTo}
            />
          ) : (
            <div className="flex h-full min-h-0 flex-col">
              <div className="flex shrink-0 items-center gap-2 px-3 pt-3">
                <img src={app_icon_url} alt="" className="size-7 rounded-lg" />
                <span className="min-w-0 flex-1 truncate text-[14px] font-semibold tracking-[-0.01em] text-fg">
                  AI-Bulter
                </span>
                <button
                  type="button"
                  aria-label="收起侧边栏"
                  title="收起侧边栏"
                  onClick={toggleSidebarCollapsed}
                  className="inline-flex size-8 items-center justify-center rounded-full text-muted transition-colors hover:bg-hover hover:text-fg"
                >
                  <PanelLeftClose size={16} />
                </button>
              </div>

              {is_settings ? (
                <nav className="flex min-h-0 flex-1 flex-col gap-0.5 overflow-y-auto px-2 pb-3 pt-3">
                  <button
                    type="button"
                    onClick={() => navigateTo("/chat")}
                    className="mb-2 flex items-center gap-2 rounded-control px-2.5 py-2 text-left text-[13.5px] text-fg-soft transition-colors hover:bg-hover hover:text-fg"
                  >
                    <MessageCircle size={16} />
                    返回对话
                  </button>
                  {SETTINGS_NAV_ENTRIES.map((entry) => (
                    <NavLink
                      key={entry.to}
                      to={entry.to}
                      onClick={(event) => {
                        if (event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) {
                          return;
                        }
                        event.preventDefault();
                        navigateTo(entry.to);
                      }}
                      className={({ isActive }) =>
                        cn(
                          "flex items-center gap-2.5 rounded-control px-2.5 py-2 text-[14px] transition-colors",
                          isActive
                            ? "bg-hover font-medium text-fg"
                            : "text-fg-soft hover:bg-hover hover:text-fg",
                        )
                      }
                    >
                      <entry.icon size={16} />
                      {entry.label}
                    </NavLink>
                  ))}
                </nav>
              ) : (
                <>
                  <div className="min-h-0 flex-1">
                    <SessionSidebar show_header show_destinations={false} />
                  </div>
                  <nav className="flex shrink-0 flex-col gap-0.5 border-t border-line px-2 py-2">
                    {PRIMARY_NAV_ENTRIES.filter((entry) => entry.to !== "/chat").map((entry) => (
                      <NavLink
                        key={entry.to}
                        to={entry.to}
                        onClick={(event) => {
                          if (event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) {
                            return;
                          }
                          event.preventDefault();
                          navigateTo(entry.to);
                        }}
                        className={({ isActive }) =>
                          cn(
                            "flex items-center gap-2.5 rounded-control px-2.5 py-2 text-[14px] transition-colors",
                            isActive
                              ? "bg-hover font-medium text-fg"
                              : "text-fg-soft hover:bg-hover hover:text-fg",
                          )
                        }
                      >
                        <entry.icon size={16} />
                        {entry.label}
                      </NavLink>
                    ))}
                  </nav>
                </>
              )}
            </div>
          )}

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

        {/* 中屏展开层：点图标条上的徽标展开，点遮罩或导航后收起。 */}
        <Presence
          open={is_medium && is_overlay_open}
          motion={OVERLAY_MASK_MOTION}
          className="fixed inset-x-0 bottom-0 z-40 bg-[#101828]/28"
          style={{ top: 36 }}
          onClick={closeSidebarOverlay}
        />
        <Presence
          open={is_medium && is_overlay_open}
          motion={OVERLAY_PANEL_MOTION}
          role="navigation"
          aria-label="侧边栏"
          className="fixed bottom-0 left-0 z-40 flex flex-col overflow-hidden rounded-r-panel bg-surface shadow-float"
          style={{ top: 36, width: sidebar_width }}
        >
          <div className="flex shrink-0 items-center gap-2 px-3 pt-3">
            <img src={app_icon_url} alt="" className="size-7 rounded-lg" />
            <span className="min-w-0 flex-1 truncate text-[14px] font-semibold tracking-[-0.01em] text-fg">
              AI-Bulter
            </span>
            <button
              type="button"
              aria-label="收起侧边栏"
              title="收起侧边栏"
              onClick={closeSidebarOverlay}
              className="inline-flex size-8 items-center justify-center rounded-full text-muted transition-colors hover:bg-hover hover:text-fg"
            >
              <PanelLeftClose size={16} />
            </button>
          </div>
          <div className="min-h-0 flex-1">
            <SessionSidebar
              show_header={!is_settings}
              show_destinations={false}
              on_navigate={closeSidebarOverlay}
            />
          </div>
        </Presence>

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

/** 图标条里两类入口（顶级导航与设置子项）共用一个选中判定。 */
function isEntryActive(entry: NavEntry | SettingsNavEntry, pathname: string): boolean {
  if ("matchPath" in entry) {
    return entry.matchPath(pathname);
  }
  return pathname === entry.to || pathname.startsWith(`${entry.to}/`);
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
  const location = useLocation();
  const entries = is_settings ? SETTINGS_NAV_ENTRIES : PRIMARY_NAV_ENTRIES;
  return (
    <div className="flex h-full min-h-0 flex-col items-center gap-1 px-2 py-3">
      <button
        type="button"
        aria-label="展开侧边栏"
        title="展开侧边栏"
        onClick={on_expand}
        className="mb-2 inline-flex size-9 items-center justify-center rounded-full text-muted transition-colors hover:bg-hover hover:text-fg"
      >
        <PanelLeftOpen size={16} />
      </button>
      {entries.map((entry) => {
        const is_active = isEntryActive(entry, location.pathname);
        return (
          <button
            key={entry.to}
            type="button"
            aria-label={entry.label}
            title={entry.label}
            aria-current={is_active ? "page" : undefined}
            onClick={() => on_navigate(entry.to)}
            className={cn(
              "inline-flex size-10 items-center justify-center rounded-control transition-colors",
              is_active ? "bg-hover text-fg" : "text-fg-soft hover:bg-hover hover:text-fg",
            )}
          >
            <entry.icon size={17} />
          </button>
        );
      })}
    </div>
  );
}

/** 侧栏右侧的拖拽调宽把手：只有宽屏常驻侧栏才有。 */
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
  const start_ref = useRef({ x: 0, width: 0 });

  function handleMouseDown(event: React.MouseEvent<HTMLDivElement>): void {
    event.preventDefault();
    start_ref.current = { x: event.clientX, width };
    on_drag_start();
    const previous_user_select = document.body.style.userSelect;
    const previous_cursor = document.body.style.cursor;
    document.body.style.userSelect = "none";
    document.body.style.cursor = "col-resize";

    function handleMouseMove(move_event: MouseEvent): void {
      const next = start_ref.current.width + (move_event.clientX - start_ref.current.x);
      on_resize(Math.min(SIDEBAR_MAX_WIDTH, Math.max(SIDEBAR_MIN_WIDTH, next)));
    }
    function handleMouseUp(): void {
      document.removeEventListener("mousemove", handleMouseMove);
      document.removeEventListener("mouseup", handleMouseUp);
      document.body.style.userSelect = previous_user_select;
      document.body.style.cursor = previous_cursor;
      on_commit();
      on_drag_end();
    }
    document.addEventListener("mousemove", handleMouseMove);
    document.addEventListener("mouseup", handleMouseUp);
  }

  return (
    <div
      role="separator"
      aria-orientation="vertical"
      aria-label="调整侧栏宽度"
      onMouseDown={handleMouseDown}
      className="absolute right-0 top-0 h-full w-1.5 cursor-col-resize transition-colors hover:bg-accent/30"
    />
  );
}

export { DEFAULT_SIDEBAR_WIDTH };

import { useEffect, useRef, type ReactNode } from "react";
import { useLocation, useNavigate } from "react-router-dom";
import { useAppStore } from "@/stores/app_store";
import { SessionSidebar } from "@/app/sidebar/session_sidebar";
import { isEntryActive, PRIMARY_NAV_ENTRIES } from "./nav_entries";
import { PillTrack } from "@/ui/primitives/pill_track";
import { GradualBlur } from "@/ui/primitives/gradual_blur";
import { Presence, type PresenceMotion } from "@/ui/motion/presence";
import { DURATION_QUICK, EASE_IN, EASE_OUT } from "@/ui/motion/curves";
import { GLIDE_CLOSE_MS, GLIDE_EASING, GLIDE_OPEN_MS } from "@/ui/motion/spring";
import { OverlayPortal, useFocusTrap, useScrollLock } from "@/ui/motion/overlay";
import { useOverlayState } from "@/ui/motion/use_presence";
import { PageTabBarHost } from "./mobile_tab_bar";
import { usePageChromeStore } from "./page_chrome";
import { navigateToChatTarget } from "@/features/home/chat_target_store";
import { TitleBar, TITLEBAR_HEIGHT } from "./title_bar";

const OVERLAY_MASK_MOTION: PresenceMotion = {
  enter: { from: { opacity: "0" }, to: { opacity: "1" }, duration: DURATION_QUICK, easing: EASE_OUT },
  exit: { from: { opacity: "1" }, to: { opacity: "0" }, duration: DURATION_QUICK, easing: EASE_IN },
};

/** 侧栏抽屉复用 HIG glide：开从容、关干脆。 */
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
 * 桌面形态：统一顶部工具栏 + 固定图标导航轨 + 内容区。
 *
 * 布局按「靠左 / 居中 / 靠右」三段重构：
 * - 顶部工具栏左侧：侧栏展开钮 + 当前页标题（与徽章 / 副标题）；
 * - 顶部工具栏右侧：页面动作按钮 + 窗口控制按钮；
 * - 左侧仅保留固定图标导航轨，不再常驻完整会话侧栏；
 * - 需要会话列表时点左上角展开钮，以覆盖层抽屉滑出。
 */
export function DesktopShell({ page }: { page: ReactNode }) {
  const navigate = useNavigate();
  const sidebar_width = useAppStore((state) => state.sidebar_width);
  const is_overlay_open = useAppStore((state) => state.is_sidebar_overlay_open);
  const openSidebarOverlay = useAppStore((state) => state.openSidebarOverlay);
  const closeSidebarOverlay = useAppStore((state) => state.closeSidebarOverlay);
  const show_desktop_tab_bar = usePageChromeStore(
    (state) => state.tab_bar.visible && state.tab_bar.showOnDesktop,
  );
  const overlay_content_ref = useRef<HTMLDivElement | null>(null);

  const overlay_open = is_overlay_open;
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

  useEffect(() => {
    return () => {
      closeSidebarOverlay();
    };
  }, [closeSidebarOverlay]);

  function navigateTo(to: string): void {
    if (to === "/chat") {
      navigateToChatTarget(navigate);
      return;
    }
    void navigate(to);
  }

  function handleToggleOverlay(): void {
    if (overlay_open) {
      closeSidebarOverlay();
    } else {
      openSidebarOverlay();
    }
  }

  return (
    <div className="relative flex h-full min-h-0 w-full flex-col overflow-hidden">
      {/* 顶栏悬浮在内容之上：内容可以滚到其下方，由主内容区的渐进模糊柔化过渡。 */}
      <div className="absolute inset-x-0 top-0 z-30">
        <TitleBar sidebar_open={overlay_open} on_toggle_sidebar={handleToggleOverlay} />
      </div>
      <div className="flex min-h-0 w-full flex-1 overflow-hidden">
        <FixedNavRail on_navigate={navigateTo} />

        {/* 会话列表覆盖层：点左上角展开键打开；点遮罩、按 Esc / 返回键或导航后收起。 */}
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
            aria-label="会话列表"
            className="fixed bottom-0 left-0 z-40 flex flex-col overflow-hidden rounded-r-[14px] bg-surface shadow-float"
            style={{ top: TITLEBAR_HEIGHT, width: sidebar_width }}
          >
            <div ref={overlay_content_ref} className="flex h-full min-h-0 flex-col">
              <SessionSidebar show_header on_navigate={() => closeSidebarOverlay()} />
            </div>
          </Presence>
        </OverlayPortal>

        <div
          className="relative flex min-w-0 flex-1 flex-col overflow-hidden"
          style={
            {
              // 与悬浮顶栏等高：内容在静止态从顶栏下方开始，滚动时穿过顶栏下方的渐进模糊带。
              "--page-header-offset": `${TITLEBAR_HEIGHT}px`,
              "--mobile-tab-bar-offset": show_desktop_tab_bar
                ? "var(--mobile-tab-bar-clearance)"
                : "0px",
            } as React.CSSProperties
          }
        >
          {/* 主内容区顶部渐进模糊：与页面标题栏相同的 6 层 GradualBlur + 顶部柔和过渡遮罩。 */}
          <div
            aria-hidden="true"
            className="pointer-events-none absolute inset-x-0 top-0 z-20"
            style={{ height: TITLEBAR_HEIGHT }}
          >
            <GradualBlur
              position="top"
              target="parent"
              height={`${TITLEBAR_HEIGHT}px`}
              strength={1.6}
              divCount={6}
              curve="ease-out"
              zIndex={0}
            />
            <div
              className="pointer-events-none absolute inset-x-0 top-0"
              style={{
                height: TITLEBAR_HEIGHT,
                background:
                  "linear-gradient(to bottom, color-mix(in srgb, var(--color-bg-top) 56%, transparent) 0%, transparent 100%)",
              }}
            />
          </div>
          {page}
          {show_desktop_tab_bar ? <PageTabBarHost /> : null}
        </div>
      </div>
    </div>
  );
}

/**
 * 固定图标导航轨：桌面端只保留这一列悬浮液态玻璃图标，选中胶囊复用唯一 PillTrack。
 * 悬停或键盘聚焦时轨道向右展开显示标签，不挤占主内容区布局。
 */
function FixedNavRail({ on_navigate }: { on_navigate: (to: string) => void }) {
  const { pathname } = useLocation();
  const active_entry = PRIMARY_NAV_ENTRIES.find((entry) => isEntryActive(entry, pathname));
  const items = PRIMARY_NAV_ENTRIES.map((entry) => ({
    value: entry.to,
    label: entry.label,
    icon: entry.icon,
    href: `#${entry.to}`,
  }));

  return (
    // 整列 aside 与顶栏同处 z-30 且 DOM 在后：不关掉命中测试会盖住左上角展开钮，
    // 只让真正可点的导航轨接收指针事件（悬停展开时溢出的部分仍可点）。
    <aside className="pointer-events-none relative z-30 ml-2 flex w-[52px] shrink-0 flex-col items-start justify-center">
      <PillTrack
        variant="glass"
        orientation="vertical"
        icon_only
        expand_on_hover
        tint_alpha={0.52}
        aria_label="主导航"
        items={items}
        value={active_entry?.to ?? ""}
        onChange={on_navigate}
        on_navigate={on_navigate}
        sync_key={pathname}
        className="pointer-events-auto fine:hover:shadow-[0_2px_6px_rgba(16,24,40,.10)]"
      />
    </aside>
  );
}

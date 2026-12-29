import { memo, useRef, type CSSProperties } from "react";
import { useNavigate } from "react-router-dom";
import { X } from "lucide-react";
import { SidebarSettingsNav } from "@/app/sidebar/sidebar_nav";
import { SETTINGS_BACK_ENTRY } from "@/app/shell/nav_entries";
import { Presence, type PresenceMotion } from "@/ui/motion/presence";
import { OverlayPortal, useFocusTrap, useScrollLock } from "@/ui/motion/overlay";
import { useOverlayState } from "@/ui/motion/use_presence";
import {
  DURATION_QUICK,
  DURATION_SMOOTH,
  EASE_IN,
  EASE_OUT,
} from "@/ui/motion/curves";
import { LiquidGlassSurface } from "@/ui/primitives/liquid_glass";
import { SettingsEmbeddedContext } from "./settings_embedded";
import { SettingsRouteContent } from "./settings_route_content";
import { navigateToChatTarget } from "@/features/home/chat_target_store";

const MASK_MOTION: PresenceMotion = {
  enter: {
    from: { opacity: "0" },
    to: { opacity: "1" },
    duration: DURATION_QUICK + 40,
    easing: EASE_OUT,
  },
  exit: {
    from: { opacity: "1" },
    to: { opacity: "0" },
    duration: DURATION_QUICK,
    easing: EASE_IN,
  },
};

const PANEL_MOTION: PresenceMotion = {
  enter: {
    from: { opacity: "0", transform: "scale(0.96) translate3d(0, 12px, 0)" },
    to: { opacity: "1", transform: "scale(1) translate3d(0, 0, 0)" },
    duration: DURATION_SMOOTH,
    easing: EASE_OUT,
  },
  exit: {
    from: { opacity: "1", transform: "scale(1) translate3d(0, 0, 0)" },
    to: { opacity: "0", transform: "scale(0.97) translate3d(0, 8px, 0)" },
    duration: DURATION_QUICK,
    easing: EASE_IN,
  },
};

export interface SettingsOverlayProps {
  open: boolean;
  on_close: () => void;
}

/**
 * 桌面端设置弹层：
 * - 使用与 Alert 相同的液态玻璃背景（`variant="card"` + 78% 均匀着色）与 30px 圆角；
 * - 左右两栏：左栏只加一层极薄的亮度区分底（亮色加黑、暗色加亮），无阴影无分割线；
 * - 背景保持当前会话不动，点击遮罩、Esc / 返回键、关闭钮或「返回对话」均可收起。
 */
export const SettingsOverlay = memo(function SettingsOverlay({
  open,
  on_close,
}: SettingsOverlayProps) {
  const navigate = useNavigate();
  const panel_ref = useRef<HTMLDivElement | null>(null);
  const { is_open } = useOverlayState({
    open,
    on_open_change: (next_open) => {
      if (!next_open) {
        on_close();
      }
    },
  });
  useFocusTrap(panel_ref, is_open, true);
  useScrollLock(is_open);

  function handleNavigate(to: string): void {
    if (to === SETTINGS_BACK_ENTRY.to) {
      navigateToChatTarget(navigate);
      return;
    }
    void navigate(to);
  }

  return (
    <OverlayPortal>
      <Presence
        open={is_open}
        motion={MASK_MOTION}
        className="fixed left-0 top-[var(--app-top)] z-40 h-[var(--app-height)] w-full bg-[#101828]/28"
        onClick={on_close}
      />
      {/*
       * asChild 会把这里的 className 合并到玻璃宿主 div 上：
       * 只放定位 / 尺寸 / 圆角等外壳样式，不要放 flex / flex-col 等布局方向类，
       * 否则会覆盖宿主自身的 `flex`（左右两栏），导致侧栏与内容上下堆叠。
       */}
      <Presence
        asChild
        open={is_open}
        motion={PANEL_MOTION}
        role="dialog"
        aria-modal
        aria-label="设置"
        className="fixed left-1/2 top-[calc(var(--app-top)+var(--app-height)/2)] z-40 h-[min(700px,calc(var(--app-height)-64px))] w-[min(960px,calc(100vw-48px))] -translate-x-1/2 -translate-y-1/2 overflow-hidden rounded-[30px] shadow-float outline-none"
      >
        <LiquidGlassSurface
          asChild
          variant="card"
          requireRefractionInLight={false}
          tintMode="uniform"
          tintAlpha={0.78}
          light_group="modal"
        >
          <div
            ref={panel_ref}
            tabIndex={-1}
            className="relative z-10 flex h-full min-h-0 w-full"
          >
            <SettingsEmbeddedContext.Provider value>
              <aside className="flex w-[216px] shrink-0 flex-col bg-glass-rail px-3 pb-4 pt-4">
                <div className="mb-2 flex items-center justify-between px-1.5">
                  <span className="text-[12.5px] font-semibold tracking-[0.01em] text-fg-soft">
                    设置
                  </span>
                  <button
                    type="button"
                    aria-label="关闭设置"
                    onClick={on_close}
                    className="inline-flex size-7 shrink-0 items-center justify-center rounded-full bg-fg/[0.06] text-fg-soft transition-colors hover:bg-fg/10 hover:text-fg active:bg-fg/15"
                  >
                    <X size={14} strokeWidth={2.2} />
                  </button>
                </div>
                <div className="min-h-0 flex-1 overflow-y-auto">
                  <SidebarSettingsNav variant="row" on_navigate={handleNavigate} />
                </div>
              </aside>
              <div
                className="flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden"
                style={
                  {
                    "--page-header-offset": "0px",
                    "--mobile-tab-bar-offset": "0px",
                  } as CSSProperties
                }
              >
                <SettingsRouteContent />
              </div>
            </SettingsEmbeddedContext.Provider>
          </div>
        </LiquidGlassSurface>
      </Presence>
    </OverlayPortal>
  );
});

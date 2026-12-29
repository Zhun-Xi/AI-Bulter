import { type MouseEvent, type PointerEvent } from "react";
import { useLocation, useNavigate } from "react-router-dom";
import { cn } from "@/shared/lib/cn";
import { usePointerLight } from "@/ui/motion/use_light_field";
import { LiquidGlassSurface } from "@/ui/primitives/liquid_glass";
import { PillTrack } from "@/ui/primitives/pill_track";
import { isNavEntryActive, SETTINGS_ENTRY, TAB_ENTRIES, type NavEntry } from "./nav_entries";
import { usePageChromeStore } from "./page_chrome";
import { navigateToChatTarget } from "@/features/home/chat_target_store";

export interface MobileTabBarProps {
  /** 主胶囊页签项；默认使用 `TAB_ENTRIES`（聊天 / 记忆 / 日程）。 */
  entries?: NavEntry[];
  /** 右侧独立圆形按钮；默认使用 `SETTINGS_ENTRY`（设置），传 `null` 时隐藏。 */
  trailingEntry?: NavEntry | null;
  /** 是否在底栏与主内容区之间显示对比度增强渐变（默认 true）。 */
  scrim?: boolean;
  /** 页签切换是否替换当前历史条目（默认 false）。见 `PageTabBarConfig.replaceHistory`。 */
  replaceHistory?: boolean;
}

/**
 * 移动端 Apple HIG 液态玻璃标签页栏：
 *
 * - 悬浮于内容之上（内容从玻璃底部滑过产生真实折射与模糊）；
 * - 左侧主胶囊承载页签（默认三个核心页签），右侧独立圆形玻璃钮承载「设置」；
 * - 主胶囊直接复用唯一 `PillTrack`（glass 变体），与页面内分段选择器共享同一套
 *   点击弹簧过渡、横向 1:1 拖动搓选与松手速度吸附物理。
 */
export function MobileTabBar({
  entries = TAB_ENTRIES,
  trailingEntry = SETTINGS_ENTRY,
  scrim = true,
  replaceHistory = false,
}: MobileTabBarProps = {}) {
  const { pathname } = useLocation();
  const navigate = useNavigate();
  const pointer_light = usePointerLight({ intensity: 0.9 });

  const is_trailing_active = trailingEntry ? trailingEntry.matchPath(pathname) : false;
  const active_entry = entries.find((entry) => isNavEntryActive(entry, pathname));
  const items = entries.map((entry) => ({
    value: entry.to,
    label: entry.label,
    icon: entry.icon,
    href: `#${entry.to}`,
  }));

  function handleNavigate(next: string): void {
    if (next === "/chat") {
      navigateToChatTarget(navigate);
      return;
    }
    void navigate(next, replaceHistory ? { replace: true } : undefined);
  }

  function handleTrailingClick(): void {
    if (!trailingEntry || is_trailing_active) {
      return;
    }
    void navigate(trailingEntry.to, replaceHistory ? { replace: true } : undefined);
  }

  function handleTrailingPointerDown(event: PointerEvent<HTMLButtonElement>): void {
    if (event.button !== 0) {
      return;
    }
    pointer_light.on_pointer_down(event);
  }

  function handleTrailingClickEvent(event: MouseEvent<HTMLButtonElement>): void {
    // 键盘触发的 click（detail === 0）在圆心补一次脉冲；指针点击由抬起事件在落点激发。
    if (event.detail === 0) {
      pointer_light.pulse_from_keyboard_click(event.currentTarget);
    }
    handleTrailingClick();
  }

  function renderTrailingButton(
    entry: NavEntry,
    button_class: string,
    aria_current?: "page",
  ) {
    const Icon = entry.icon;
    return (
      <button
        type="button"
        aria-label={entry.label}
        aria-current={aria_current}
        onPointerDown={handleTrailingPointerDown}
        onClick={handleTrailingClickEvent}
        className={button_class}
      >
        <Icon
          size={21}
          strokeWidth={is_trailing_active ? 2.15 : 1.75}
          className="relative z-10"
          aria-hidden="true"
        />
        <span className="relative z-10">{entry.label}</span>
      </button>
    );
  }

  const trailing_button_class = cn(
    "pointer-events-auto relative flex size-[var(--mobile-tab-bar-height)] shrink-0 flex-col items-center justify-center gap-[3px] rounded-full",
    "text-[10.5px] font-medium leading-none tracking-[0.01em] shadow-[var(--shadow-tab-bar)]",
    "transition-[color,transform] duration-[var(--duration-instant)] ease-[var(--ease-out)]",
    "fine:active:scale-[0.93] motion-reduce:transition-none motion-reduce:active:scale-100",
    is_trailing_active
      ? "bg-accent font-semibold text-accent-fg"
      : "text-[var(--color-tab-inactive-fg)]",
  );

  return (
    <div className="pointer-events-none absolute inset-x-0 bottom-0 z-30">
      {/* 底部对比度增强渐变：在底栏与主内容区之间铺一层薄渐变，避免硬切割。 */}
      {scrim ? (
        <div
          aria-hidden="true"
          className="pointer-events-none absolute inset-x-0 bottom-0 h-[calc(var(--mobile-tab-bar-clearance)+20px)]"
          style={{
            background:
              "linear-gradient(to top, rgba(0, 0, 0, 0.08) 0%, rgba(0, 0, 0, 0) 100%)",
          }}
        />
      ) : null}

      <nav
        aria-label="主导航"
        className="relative mx-auto flex w-full items-center gap-[var(--mobile-tab-bar-gap)] px-[var(--mobile-tab-bar-inset-x)] pb-[var(--mobile-tab-bar-bottom)] pt-1 md:max-w-[440px]"
      >
        {/* 主悬浮液态玻璃胶囊 */}
        <PillTrack
          variant="glass"
          size="tab"
          aria_label="主导航"
          items={items}
          value={active_entry?.to ?? ""}
          onChange={handleNavigate}
          on_navigate={handleNavigate}
          sync_key={pathname}
          className="pointer-events-auto flex-1"
        />

        {/* 右侧独立悬浮圆形玻璃钮（默认：设置，对应 Apple HIG 独立角色圆钮） */}
        {trailingEntry ? (
          is_trailing_active ? (
            renderTrailingButton(trailingEntry, trailing_button_class, "page")
          ) : (
            <LiquidGlassSurface
              asChild
              variant="capsule"
              requireRefractionInLight={false}
              tintMode="subtle"
              tintAlpha={0.44}
            >
              {renderTrailingButton(trailingEntry, trailing_button_class)}
            </LiquidGlassSurface>
          )
        ) : null}
      </nav>
    </div>
  );
}

/**
 * 壳层底栏宿主：订阅页面注册的 `tab_bar` 配置并渲染已实现的 `MobileTabBar`。
 */
export function PageTabBarHost() {
  const tab_bar = usePageChromeStore((state) => state.tab_bar);
  if (!tab_bar.visible) {
    return null;
  }
  return (
    <MobileTabBar
      entries={tab_bar.entries}
      trailingEntry={tab_bar.trailingEntry}
      scrim={tab_bar.scrim}
      replaceHistory={tab_bar.replaceHistory}
    />
  );
}

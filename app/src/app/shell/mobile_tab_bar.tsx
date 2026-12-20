import { useLayoutEffect, useRef } from "react";
import { useLocation, useNavigate } from "react-router-dom";
import { cn } from "@/shared/lib/cn";
import { prefersReducedMotion } from "@/ui/motion/reduced_motion";
import { EASE_OUT, DURATION_SMOOTH } from "@/ui/motion/curves";
import { navigateWithTransition } from "./navigate_with_transition";
import { isNavEntryActive, SETTINGS_ENTRY, TAB_ENTRIES } from "./nav_entries";

/**
 * 窄屏主导航：白色胶囊里的三个页签 + 右侧独立的日程圆钮。
 *
 * 选中态是一颗在页签之间滑动的浅色胶囊：切页时它从旧位置滑到新位置，
 * 而不是「这边消失、那边出现」。胶囊的位移由 FLIP 补上——选中项变化时
 * 记下旧位置、在下一帧量新位置，差值作为起点反做一次变换再放开。
 */
export function MobileTabBar() {
  const { pathname } = useLocation();
  const navigate = useNavigate();
  const bar_ref = useRef<HTMLDivElement | null>(null);
  const pill_ref = useRef<HTMLSpanElement | null>(null);
  const previous_left_ref = useRef<number | null>(null);

  const is_settings_active = SETTINGS_ENTRY.matchPath(pathname);

  useLayoutEffect(() => {
    const bar = bar_ref.current;
    const pill = pill_ref.current;
    if (!bar || !pill) {
      return;
    }
    const active = bar.querySelector<HTMLElement>("[data-active='true']");
    const next_left = active ? active.offsetLeft : 0;
    const next_width = active ? active.offsetWidth : 0;
    const previous_left = previous_left_ref.current;
    previous_left_ref.current = next_left;

    pill.style.width = `${next_width}px`;
    pill.style.transform = `translate3d(${next_left}px, 0, 0)`;
    pill.style.opacity = active ? "1" : "0";

    if (
      previous_left === null ||
      previous_left === next_left ||
      prefersReducedMotion() ||
      !active
    ) {
      return;
    }
    // FLIP：先按旧位置画一帧，再放开让浏览器过渡到新位置。
    pill.animate(
      [
        { transform: `translate3d(${previous_left}px, 0, 0)` },
        { transform: `translate3d(${next_left}px, 0, 0)` },
      ],
      { duration: DURATION_SMOOTH, easing: EASE_OUT },
    );
  }, [pathname]);

  function go(to: string, is_active: boolean, event: React.MouseEvent): void {
    // 中键/修饰键点击保持浏览器默认行为（新标签页等）。
    if (is_active || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) {
      return;
    }
    event.preventDefault();
    navigateWithTransition(navigate, to);
  }

  return (
    <nav
      aria-label="主导航"
      className="flex shrink-0 items-center gap-2 px-3 pb-[calc(var(--safe-bottom)+10px)] pt-2"
    >
      <div
        ref={bar_ref}
        className="relative flex h-15 flex-1 items-center rounded-pill bg-surface p-1 shadow-float"
      >
        <span
          ref={pill_ref}
          aria-hidden="true"
          className="pointer-events-none absolute left-0 top-1 h-[calc(100%-8px)] rounded-pill bg-hover"
          style={{ opacity: 0, width: 0 }}
        />
        {TAB_ENTRIES.map((entry) => {
          const is_active = isNavEntryActive(entry, pathname);
          return (
            <a
              key={entry.to}
              href={`#${entry.to}`}
              data-active={is_active}
              aria-current={is_active ? "page" : undefined}
              onClick={(event) => go(entry.to, is_active, event)}
              className={cn(
                // min-h-11：页签本身内容只有图标 + 文字（约 40px），
                // 不垫高就达不到 44px 触控下限。
                "relative z-10 flex min-h-11 min-w-0 flex-1 flex-col items-center justify-center gap-0.5 rounded-pill",
                "text-[11px] transition-colors duration-[var(--duration-instant)]",
                is_active ? "text-fg" : "text-muted",
              )}
            >
              <entry.icon size={20} strokeWidth={is_active ? 2.1 : 1.8} />
              {entry.label}
            </a>
          );
        })}
      </div>

      <button
        type="button"
        aria-label={SETTINGS_ENTRY.label}
        aria-current={is_settings_active ? "page" : undefined}
        onClick={(event) => go(SETTINGS_ENTRY.to, is_settings_active, event)}
        className={cn(
          "flex size-15 shrink-0 flex-col items-center justify-center gap-0.5 rounded-full text-[11px]",
          "shadow-float transition-[background-color,color,transform] duration-[var(--duration-instant)]",
          "fine:active:scale-[0.95] motion-reduce:transition-none",
          is_settings_active ? "bg-accent text-accent-fg" : "bg-surface text-fg",
        )}
      >
        <SETTINGS_ENTRY.icon size={20} strokeWidth={is_settings_active ? 2.1 : 1.8} />
        {SETTINGS_ENTRY.label}
      </button>
    </nav>
  );
}

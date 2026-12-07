import { m, useReducedMotion } from "motion/react";
import { Link, useLocation, useNavigate } from "react-router-dom";
import { cn } from "@/shared/lib/cn";
import { navigateWithTransition } from "@/shared/lib/navigate_with_transition";
import { isNavEntryActive, PRIMARY_NAV_ENTRIES } from "@/shared/lib/nav_entries";

/**
 * 窄屏的主导航：常驻底部的四个标签。
 *
 * 窄屏没有常驻侧栏，记忆 / 日程 / 设置靠这里切换，拇指够得着；
 * 侧栏在窄屏退化为抽屉，只负责会话列表。键盘弹出时由应用壳隐藏，把空间让给输入区。
 *
 * 选中态用一个共享 layoutId 的白色胶囊：切页时它在标签之间滑动，
 * 而不是「这边消失、那边出现」。减少动效时退化为普通换底。
 */
export function BottomTabBar() {
  const { pathname } = useLocation();
  const navigate = useNavigate();
  const reduce_motion = useReducedMotion();

  return (
    <nav
      aria-label="主导航"
      className="flex shrink-0 items-stretch border-t border-line/80 bg-sidebar pb-[var(--safe-bottom)]"
    >
      {PRIMARY_NAV_ENTRIES.map((entry) => {
        const is_active = isNavEntryActive(entry, pathname);
        return (
          <Link
            key={entry.to}
            to={entry.to}
            aria-current={is_active ? "page" : undefined}
            onClick={(event) => {
              // 中键/修饰键点击保持浏览器默认行为（新标签页等）。
              if (
                is_active ||
                event.metaKey ||
                event.ctrlKey ||
                event.shiftKey ||
                event.altKey
              ) {
                return;
              }
              event.preventDefault();
              navigateWithTransition(navigate, entry.to);
            }}
            className={cn(
              "flex min-h-14 flex-1 flex-col items-center justify-center gap-0.5 text-[10.5px] transition-colors",
              is_active ? "text-fg" : "text-muted",
            )}
          >
            <span className="relative flex h-7 min-w-14 items-center justify-center">
              {is_active ? (
                reduce_motion ? (
                  <span className="absolute inset-0 rounded-full bg-bg shadow-[0_1px_1px_rgba(16,24,40,.04)]" />
                ) : (
                  <m.span
                    layoutId="bottom-tab-pill"
                    className="absolute inset-0 rounded-full bg-bg shadow-[0_1px_1px_rgba(16,24,40,.04)]"
                    transition={{ type: "spring", stiffness: 500, damping: 38, mass: 0.7 }}
                  />
                )
              ) : null}
              <entry.icon
                size={19}
                strokeWidth={is_active ? 2 : 1.75}
                className="relative"
              />
            </span>
            {entry.label}
          </Link>
        );
      })}
    </nav>
  );
}

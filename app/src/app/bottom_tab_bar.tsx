import { Link, useLocation } from "react-router-dom";
import { cn } from "@/shared/lib/cn";
import { isNavEntryActive, PRIMARY_NAV_ENTRIES } from "@/shared/lib/nav_entries";

/**
 * 窄屏的主导航：常驻底部的四个标签。
 *
 * 窄屏没有常驻侧栏，记忆 / 日程 / 设置靠这里切换，拇指够得着；
 * 侧栏在窄屏退化为抽屉，只负责会话列表。键盘弹出时由应用壳隐藏，把空间让给输入区。
 */
export function BottomTabBar() {
  const { pathname } = useLocation();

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
            className={cn(
              "flex min-h-14 flex-1 flex-col items-center justify-center gap-0.5 text-[10.5px] transition-colors",
              is_active ? "text-fg" : "text-muted",
            )}
          >
            <span
              className={cn(
                "flex h-7 min-w-14 items-center justify-center rounded-full transition-colors",
                is_active && "bg-bg shadow-[0_1px_1px_rgba(16,24,40,.04)]",
              )}
            >
              <entry.icon size={19} strokeWidth={is_active ? 2 : 1.75} />
            </span>
            {entry.label}
          </Link>
        );
      })}
    </nav>
  );
}

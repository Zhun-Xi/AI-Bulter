import { useLocation, useNavigate } from "react-router-dom";
import { navigateToChatTarget } from "@/features/home/chat_target_store";
import {
  isEntryActive,
  PRIMARY_NAV_ENTRIES,
  SETTINGS_BACK_ENTRY,
  SETTINGS_NAV_ENTRIES,
  type NavEntry,
  type SettingsNavEntry,
} from "@/app/shell/nav_entries";
import { cn } from "@/shared/lib/cn";
import { SIDEBAR_ROW_X } from "./sidebar_geometry";

export type SidebarNavVariant = "row" | "rail";

type SidebarNavItemEntry = Pick<NavEntry | SettingsNavEntry, "to" | "label" | "icon"> & {
  matchPath?: (pathname: string) => boolean;
};

const ROW_CLASS =
  `flex min-w-0 touch:min-h-11 items-center gap-2.5 rounded-control ${SIDEBAR_ROW_X} py-2 text-left text-[14px] transition-colors duration-[var(--duration-instant)]`;
const RAIL_CLASS =
  "inline-flex size-10 touch:size-11 shrink-0 items-center justify-center rounded-control transition-colors duration-[var(--duration-instant)]";
const ACTIVE_CLASS = "bg-accent-soft font-medium text-accent";
const INACTIVE_CLASS = "text-fg-soft hover:bg-hover hover:text-fg";

export interface SidebarNavItemProps {
  entry: SidebarNavItemEntry;
  variant?: SidebarNavVariant;
  on_navigate?: (to: string) => void;
  className?: string;
}

/**
 * 侧栏唯一导航项：展开行与折叠图标条共用同一套选中态、hover、图标尺寸与焦点。
 *
 * 用 `<a href="#/...">` 保留中键/修饰键开新标签的行为，普通点击走站内路由回调。
 */
export function SidebarNavItem({
  entry,
  variant = "row",
  on_navigate,
  className,
}: SidebarNavItemProps) {
  const { pathname } = useLocation();
  const navigate = useNavigate();
  const is_active = isEntryActive(entry as NavEntry | SettingsNavEntry, pathname);
  const icon_size = variant === "rail" ? 17 : 16;

  return (
    <a
      href={`#${entry.to}`}
      title={variant === "rail" ? entry.label : undefined}
      aria-label={variant === "rail" ? entry.label : undefined}
      aria-current={is_active ? "page" : undefined}
      onClick={(event) => {
        if (event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) {
          return;
        }
        event.preventDefault();
        if (entry.to === "/chat") {
          // 走统一的聊天目标恢复：导航到 /chat 后设置弹层/抽屉会自动因路由离开而收起，
          // 不再调 on_navigate 触发旧的「退栈回设置前页面」，避免两次导航互相覆盖。
          navigateToChatTarget(navigate);
          return;
        }
        on_navigate?.(entry.to);
      }}
      className={cn(
        variant === "rail" ? RAIL_CLASS : ROW_CLASS,
        is_active ? ACTIVE_CLASS : INACTIVE_CLASS,
        className,
      )}
    >
      <entry.icon size={icon_size} aria-hidden="true" />
      {variant === "row" ? <span className="min-w-0 flex-1 truncate">{entry.label}</span> : null}
    </a>
  );
}

export interface SidebarNavGroupProps {
  variant?: SidebarNavVariant;
  on_navigate?: (to: string) => void;
  className?: string;
  aria_label?: string;
}

/** 设置导航：返回对话 + 设置子项，全形态共用一份定义。 */
export function SidebarSettingsNav({
  variant = "row",
  on_navigate,
  className,
  aria_label = "设置导航",
}: SidebarNavGroupProps) {
  const entries = [SETTINGS_BACK_ENTRY, ...SETTINGS_NAV_ENTRIES];
  return (
    <nav
      aria-label={aria_label}
      className={cn(
        variant === "rail" ? "flex flex-col items-center gap-1" : "flex flex-col gap-0.5",
        className,
      )}
    >
      {entries.map((entry, index) => (
        <SidebarNavItem
          key={entry.to}
          entry={entry}
          variant={variant}
          on_navigate={on_navigate}
          className={variant === "row" && index === 0 ? "mb-2" : undefined}
        />
      ))}
    </nav>
  );
}

/** 主导航：桌面侧栏底部与折叠图标条共用。 */
export function SidebarPrimaryNav({
  variant = "row",
  entries = PRIMARY_NAV_ENTRIES,
  on_navigate,
  className,
  aria_label = "主导航",
}: SidebarNavGroupProps & { entries?: NavEntry[] }) {
  return (
    <nav
      aria-label={aria_label}
      className={cn(
        variant === "rail" ? "flex flex-col items-center gap-1" : "flex flex-col gap-0.5",
        className,
      )}
    >
      {entries.map((entry) => (
        <SidebarNavItem
          key={entry.to}
          entry={entry}
          variant={variant}
          on_navigate={on_navigate}
        />
      ))}
    </nav>
  );
}

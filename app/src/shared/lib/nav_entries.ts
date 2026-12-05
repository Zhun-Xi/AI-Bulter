import type { LucideIcon } from "lucide-react";
import { Brain, CalendarDays, MessageCircle, Settings } from "lucide-react";

export interface PrimaryNavEntry {
  /** 点击后进入的路由地址。 */
  to: string;
  label: string;
  icon: LucideIcon;
  /** 判断某个路径是否属于本入口；「设置」要覆盖它的全部子页。 */
  matchPath: (pathname: string) => boolean;
}

/** 顶级导航入口的唯一数据源：底部标签栏与侧边栏共用。 */
export const PRIMARY_NAV_ENTRIES: PrimaryNavEntry[] = [
  {
    to: "/chat",
    label: "对话",
    icon: MessageCircle,
    matchPath: (pathname) => pathname.startsWith("/chat"),
  },
  { to: "/memory", label: "记忆", icon: Brain, matchPath: (pathname) => pathname === "/memory" },
  {
    to: "/schedule",
    label: "日程",
    icon: CalendarDays,
    matchPath: (pathname) => pathname === "/schedule",
  },
  {
    to: "/settings/model",
    label: "设置",
    icon: Settings,
    matchPath: (pathname) => pathname.startsWith("/settings"),
  },
];

export function isNavEntryActive(entry: PrimaryNavEntry, pathname: string): boolean {
  return entry.matchPath(pathname);
}

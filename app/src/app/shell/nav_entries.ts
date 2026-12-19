import type { LucideIcon } from "lucide-react";
import {
  Brain,
  CalendarDays,
  Cpu,
  Info,
  MessageCircle,
  Palette,
  Plug,
  RefreshCw,
  Settings,
  UserRound,
} from "lucide-react";

export interface NavEntry {
  /** 点击后进入的路由地址。 */
  to: string;
  label: string;
  icon: LucideIcon;
  /** 判断某个路径是否属于本入口；「设置」要覆盖它的全部子页。 */
  matchPath: (pathname: string) => boolean;
}

/**
 * 手机底栏的三个页签：聊天、记忆、设置。
 *
 * 日程不在这里：它由底栏右侧的独立圆钮进入，点开后内容区切到日程，
 * 底栏本身保持可见，所以选中态也不体现在页签上。
 */
export const TAB_ENTRIES: NavEntry[] = [
  {
    to: "/chat",
    label: "聊天",
    icon: MessageCircle,
    matchPath: (pathname) => pathname.startsWith("/chat"),
  },
  { to: "/memory", label: "记忆", icon: Brain, matchPath: (pathname) => pathname === "/memory" },
  {
    to: "/settings",
    label: "设置",
    icon: Settings,
    matchPath: (pathname) => pathname.startsWith("/settings"),
  },
];

/** 日程入口：底栏右侧的独立圆钮。 */
export const SCHEDULE_ENTRY: NavEntry = {
  to: "/schedule",
  label: "日程",
  icon: CalendarDays,
  matchPath: (pathname) => pathname === "/schedule",
};

/** 桌面侧栏里的顶级导航：四个入口并列。 */
export const PRIMARY_NAV_ENTRIES: NavEntry[] = [...TAB_ENTRIES, SCHEDULE_ENTRY];

export function isNavEntryActive(entry: NavEntry, pathname: string): boolean {
  return entry.matchPath(pathname);
}

export interface SettingsNavEntry {
  to: string;
  label: string;
  icon: LucideIcon;
}

/**
 * 设置页子项。
 *
 * 手机端按图2 分成两组：模型与 MCP 归「连接器」，其余归「通用」；
 * 桌面端由侧栏的设置变体平铺显示，不分组。
 */
export const SETTINGS_NAV_ENTRIES: SettingsNavEntry[] = [
  { to: "/settings/model", label: "模型配置", icon: Cpu },
  { to: "/settings/mcp", label: "MCP 服务器", icon: Plug },
  { to: "/settings/appearance", label: "外观", icon: Palette },
  { to: "/settings/persona", label: "人格", icon: UserRound },
  { to: "/settings/sync", label: "同步", icon: RefreshCw },
  { to: "/settings/about", label: "关于", icon: Info },
];

/** 手机设置页「连接器」分组里的子项。 */
export const CONNECTOR_SETTINGS_ENTRIES = SETTINGS_NAV_ENTRIES.filter(
  (entry) => entry.to === "/settings/model" || entry.to === "/settings/mcp",
);

/** 手机设置页「通用」分组里的子项。 */
export const GENERAL_SETTINGS_ENTRIES = SETTINGS_NAV_ENTRIES.filter(
  (entry) => entry.to !== "/settings/model" && entry.to !== "/settings/mcp",
);

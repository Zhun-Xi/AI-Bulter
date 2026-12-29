import type { LucideIcon } from "lucide-react";
import {
  ArrowLeft,
  Brain,
  CalendarDays,
  Cpu,
  Info,
  MessageCircle,
  Palette,
  Plug,
  PlusCircle,
  RefreshCw,
  Server,
  Settings,
  Sparkles,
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
 * 手机底栏的三个页签：聊天、记忆、日程。
 *
 * 设置不在这里：它由底栏右侧的独立圆钮进入，是整页推入、隐藏底栏的二级页。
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
    to: "/schedule",
    label: "日程",
    icon: CalendarDays,
    matchPath: (pathname) => pathname === "/schedule",
  },
];

/** 底栏右侧的独立圆钮：设置。 */
export const SETTINGS_ENTRY: NavEntry = {
  to: "/settings",
  label: "设置",
  icon: Settings,
  matchPath: (pathname) => pathname.startsWith("/settings"),
};

/** 桌面侧栏里的顶级导航：四个入口并列。 */
export const PRIMARY_NAV_ENTRIES: NavEntry[] = [...TAB_ENTRIES, SETTINGS_ENTRY];

export function isNavEntryActive(entry: NavEntry, pathname: string): boolean {
  return isEntryActive(entry, pathname);
}

export interface SettingsNavEntry {
  to: string;
  label: string;
  icon: LucideIcon;
}

/** 侧栏唯一选中判定：带 matchPath 的走显式匹配，设置子项按路径边界前缀匹配。 */
export function isEntryActive(entry: NavEntry | SettingsNavEntry, pathname: string): boolean {
  if ("matchPath" in entry) {
    return entry.matchPath(pathname);
  }
  return pathname === entry.to || pathname.startsWith(`${entry.to}/`);
}

/** 设置导航顶部的返回入口；展开侧栏、中屏覆盖层与折叠图标条共用。 */
export const SETTINGS_BACK_ENTRY: SettingsNavEntry = {
  to: "/chat",
  label: "返回对话",
  icon: ArrowLeft,
};

/**
 * 设置页子项。
 *
 * 手机端按图2 分成两组：模型与 MCP 归「连接器」，其余归「通用」；
 * 桌面端由侧栏的设置变体平铺显示，不分组。
 */
export const SETTINGS_NAV_ENTRIES: SettingsNavEntry[] = [
  { to: "/settings/model", label: "模型配置", icon: Cpu },
  { to: "/settings/plugins", label: "插件", icon: Plug },
  { to: "/settings/appearance", label: "外观", icon: Palette },
  { to: "/settings/persona", label: "人格", icon: UserRound },
  { to: "/settings/sync", label: "同步", icon: RefreshCw },
  { to: "/settings/update", label: "软件更新", icon: Sparkles },
  { to: "/settings/about", label: "关于", icon: Info },
];

/** 手机设置页「连接器」分组里的子项。 */
export const CONNECTOR_SETTINGS_ENTRIES = SETTINGS_NAV_ENTRIES.filter(
  (entry) => entry.to === "/settings/model" || entry.to === "/settings/plugins",
);

/** 手机设置页「通用」分组里的子项。 */
export const GENERAL_SETTINGS_ENTRIES = SETTINGS_NAV_ENTRIES.filter(
  (entry) => entry.to !== "/settings/model" && entry.to !== "/settings/plugins",
);

/** 模型配置区底栏的三个页面：管理服务商（默认首页）、新增来源、选用模型（末位）。 */
export const MODEL_SETTINGS_TAB_ENTRIES: NavEntry[] = [
  {
    to: "/settings/model",
    label: "管理服务商",
    icon: Server,
    matchPath: (pathname) =>
      pathname === "/settings/model" || pathname.startsWith("/settings/model/providers"),
  },
  {
    to: "/settings/model/add",
    label: "新增来源",
    icon: PlusCircle,
    matchPath: (pathname) => pathname === "/settings/model/add",
  },
  {
    to: "/settings/model/selection",
    label: "选用模型",
    icon: Cpu,
    matchPath: (pathname) => pathname === "/settings/model/selection",
  },
];

export const MODEL_SETTINGS_TAB_BAR_CONFIG = {
  visible: true,
  entries: MODEL_SETTINGS_TAB_ENTRIES,
  trailingEntry: null,
  scrim: true,
  showOnDesktop: true,
  // 三页共享一个历史位置：切页签不压历史，返回键直接回设置首页。
  replaceHistory: true,
} as const;

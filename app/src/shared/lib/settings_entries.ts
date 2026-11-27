import { Cpu, Info, Plug, RefreshCw, UserRound } from "lucide-react";
import type { LucideIcon } from "lucide-react";

export interface SettingsNavEntry {
  to: string;
  label: string;
  icon: LucideIcon;
}

/** 设置页导航的唯一数据源：侧栏设置变体与窄屏顶部 pills 共用。 */
export const SETTINGS_NAV_ENTRIES: SettingsNavEntry[] = [
  { to: "/settings/model", label: "模型", icon: Cpu },
  { to: "/settings/persona", label: "人格", icon: UserRound },
  { to: "/settings/mcp", label: "MCP", icon: Plug },
  { to: "/settings/sync", label: "同步", icon: RefreshCw },
  { to: "/settings/about", label: "关于", icon: Info },
];

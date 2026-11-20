import { NavLink, Outlet } from "react-router-dom";
import { Cpu, Info, Plug, RefreshCw, UserRound } from "lucide-react";
import type { LucideIcon } from "lucide-react";
import { PageHeader } from "@/app/page_header";
import { cn } from "@/shared/lib/cn";

interface SettingsNavEntry {
  to: string;
  label: string;
  icon: LucideIcon;
}

const SETTINGS_NAV: SettingsNavEntry[] = [
  { to: "/settings/model", label: "模型", icon: Cpu },
  { to: "/settings/persona", label: "人格", icon: UserRound },
  { to: "/settings/mcp", label: "MCP", icon: Plug },
  { to: "/settings/sync", label: "同步", icon: RefreshCw },
  { to: "/settings/about", label: "关于", icon: Info },
];

export function SettingsLayout() {
  return (
    <div className="flex h-full min-h-0 flex-col bg-canvas">
      <PageHeader title="设置" subtitle="管理模型、人格与集成" />
      <div className="flex min-h-0 flex-1 flex-col md:flex-row">
        <nav
          className={cn(
            "flex shrink-0 gap-1 overflow-x-auto p-2",
            "md:w-[176px] md:flex-col md:gap-0.5 md:overflow-visible md:p-4 md:pr-0",
          )}
        >
          {SETTINGS_NAV.map((entry) => (
            <NavLink
              key={entry.to}
              to={entry.to}
              className={({ isActive }) =>
                cn(
                  "flex min-h-9 shrink-0 items-center gap-2 whitespace-nowrap rounded-full px-3 py-1.5 text-[13px] transition-colors",
                  isActive
                    ? "bg-bg font-medium text-fg shadow-[0_1px_1px_rgba(16,24,40,.04)]"
                    : "text-muted hover:bg-bg/60 hover:text-fg",
                )
              }
            >
              <entry.icon size={15} />
              {entry.label}
            </NavLink>
          ))}
        </nav>
        <div className="min-h-0 flex-1 overflow-y-auto p-4 md:p-8">
          <Outlet />
        </div>
      </div>
    </div>
  );
}

import { NavLink, Outlet, useNavigate } from "react-router-dom";
import { PageHeader } from "@/app/page_header";
import { cn } from "@/shared/lib/cn";
import { navigateWithTransition } from "@/shared/lib/navigate_with_transition";
import { SETTINGS_NAV_ENTRIES } from "@/shared/lib/settings_entries";

export function SettingsLayout() {
  const navigate = useNavigate();

  return (
    <div className="flex h-full min-h-0 flex-col bg-canvas">
      <PageHeader title="设置" subtitle="管理模型、人格与集成" />
      <div className="flex min-h-0 flex-1 flex-col">
        {/*
         * 桌面端导航由全局侧栏的设置变体承担，这里不再重复一条竖栏；
         * 只在窄屏（<768，全局侧栏消失）退化为顶部横向 pills，避免无法切页。
         * 顶级页面之间的切换由底部标签栏负责，这里只管设置的子页。
         */}
        <nav
          className="flex shrink-0 gap-1 overflow-x-auto p-2 [scrollbar-width:none] md:hidden"
          // 横向滚动容器：声明后横滑归它，不触发「任意处右滑开抽屉」。
          data-swipe-exempt
        >
          {SETTINGS_NAV_ENTRIES.map((entry) => (
            <NavLink
              key={entry.to}
              to={entry.to}
              onClick={(event) => {
                if (event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) {
                  return;
                }
                event.preventDefault();
                navigateWithTransition(navigate, entry.to);
              }}
              className={({ isActive }) =>
                cn(
                  "flex min-h-9 touch:min-h-11 shrink-0 items-center gap-2 whitespace-nowrap rounded-full px-3 py-1.5 text-[13px] transition-colors",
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
        <div className="min-h-0 flex-1 overflow-y-auto overscroll-contain p-4 md:p-8">
          <Outlet />
        </div>
      </div>
    </div>
  );
}

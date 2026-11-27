import type { ReactNode } from "react";
import { ArrowLeft, Menu } from "lucide-react";
import { useNavigate } from "react-router-dom";
import { IconButton } from "@/shared/ui/icon_button";
import { useAppStore } from "@/stores/app_store";

export interface PageHeaderProps {
  title: string;
  subtitle?: string;
  actions?: ReactNode;
  /**
   * 窄屏左上角按钮的形态：
   * - `drawer`（默认）打开侧栏抽屉；
   * - `back` 直接返回对话页——设置页在小屏已经有顶部横向导航，
   *   再叠一层抽屉只会让同一个导航出现两遍。
   */
  mobile_leading?: "drawer" | "back";
}

export function PageHeader({
  title,
  subtitle,
  actions,
  mobile_leading = "drawer",
}: PageHeaderProps) {
  const openMobileDrawer = useAppStore((state) => state.openMobileDrawer);
  const navigate = useNavigate();
  const is_back = mobile_leading === "back";

  return (
    <header className="flex h-[52px] shrink-0 items-center gap-2 border-b border-line/70 px-3 md:px-6">
      <IconButton
        label={is_back ? "返回会话" : "打开侧边栏"}
        onClick={is_back ? () => navigate("/chat") : openMobileDrawer}
        className="max-md:size-11 md:hidden"
      >
        {is_back ? <ArrowLeft size={18} /> : <Menu size={18} />}
      </IconButton>
      <div className="min-w-0 flex-1">
        <h1 className="truncate text-[14px] font-medium tracking-[-0.01em] leading-snug text-fg">
          {title}
        </h1>
        {subtitle ? (
          <p className="truncate text-[11.5px] leading-snug text-muted">{subtitle}</p>
        ) : null}
      </div>
      {actions ? <div className="flex shrink-0 items-center gap-2">{actions}</div> : null}
    </header>
  );
}

import app_icon_url from "@/assets/app_icon.png";
import { PanelLeftClose } from "lucide-react";
import { IconButton } from "@/ui/primitives/button";

export interface SidebarBrandHeaderProps {
  toggle_label: string;
  on_toggle: () => void;
}

/**
 * 侧栏品牌行：展开侧栏与中屏覆盖层共用。
 * 收起按钮走统一 `IconButton`，自动获得 44px 触控热区与按压反馈。
 */
export function SidebarBrandHeader({ toggle_label, on_toggle }: SidebarBrandHeaderProps) {
  return (
    <div className="flex shrink-0 items-center gap-2 px-3 pt-3">
      <img src={app_icon_url} alt="" className="size-7 rounded-lg" />
      <span className="min-w-0 flex-1 truncate text-[14px] font-semibold tracking-[-0.01em] text-fg">
        AI-Bulter
      </span>
      <IconButton label={toggle_label} size="sm" onClick={on_toggle}>
        <PanelLeftClose size={16} />
      </IconButton>
    </div>
  );
}

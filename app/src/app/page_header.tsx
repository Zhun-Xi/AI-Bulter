import type { ReactNode } from "react";
import { Menu } from "lucide-react";
import { IconButton } from "@/shared/ui/icon_button";
import { useAppStore } from "@/stores/app_store";

export interface PageHeaderProps {
  title: string;
  subtitle?: string;
  actions?: ReactNode;
}

export function PageHeader({ title, subtitle, actions }: PageHeaderProps) {
  const openMobileDrawer = useAppStore((state) => state.openMobileDrawer);

  return (
    <header className="flex h-[52px] shrink-0 items-center gap-2 border-b border-line/70 px-3 md:px-6">
      <IconButton
        label="打开侧边栏"
        onClick={openMobileDrawer}
        className="max-md:size-11 md:hidden"
      >
        <Menu size={18} />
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

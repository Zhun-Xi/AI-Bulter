import type { ReactNode } from "react";

export interface PageHeaderProps {
  title: string;
  subtitle?: string;
  actions?: ReactNode;
}

/**
 * 功能页页头：标题、副标题与右侧操作。
 *
 * 这里不放导航按钮：桌面靠常驻侧栏，窄屏靠底部标签栏；
 * 会话列表的抽屉入口只属于对话页自己的页头。
 */
export function PageHeader({ title, subtitle, actions }: PageHeaderProps) {
  return (
    <header className="flex min-h-[52px] shrink-0 items-center gap-2 border-b border-line/70 px-3 py-1 md:px-6">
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

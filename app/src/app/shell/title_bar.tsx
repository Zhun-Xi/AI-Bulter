import { useEffect, useState } from "react";
import {
  Maximize,
  Minimize,
  Minus,
  PanelLeftClose,
  PanelLeftOpen,
  X,
} from "lucide-react";
import { cn } from "@/shared/lib/cn";
import { isDesktopRuntime } from "@/shared/lib/platform";
import { CircleButton } from "@/ui/primitives/button";
import { LiquidGlassSurface } from "@/ui/primitives/liquid_glass";
import { HeaderActionItem } from "./page_header";
import { usePageChromeStore } from "./page_chrome";

/** 统一顶部工具栏高度（px）；中屏 / 会话列表覆盖层用它在下方留出空间。 */
export const TITLEBAR_HEIGHT = 68;

export interface TitleBarProps {
  /** 会话列表覆盖层是否展开（控制左上角折叠钮的图标与语义）。 */
  sidebar_open: boolean;
  on_toggle_sidebar: () => void;
}

/**
 * 桌面端统一顶部工具栏（仅桌面壳渲染）。
 *
 * 按「靠左 / 居中 / 靠右」三段重构：
 * - 靠左：侧栏折叠钮 + 当前页标题（与徽章 / 副标题），对齐参考图的左上角标题区；
 * - 居中：留白，由左右两段自适应分配；
 * - 靠右：页面动作按钮（新建会话 / 新建记忆等）紧邻窗口最小化、最大化、关闭按钮。
 *
 * 浏览器预览没有原生窗口，省略窗口三键，其余布局保持一致。
 */
export function TitleBar({ sidebar_open, on_toggle_sidebar }: TitleBarProps) {
  const is_desktop = isDesktopRuntime();
  const [is_maximized, setMaximized] = useState(false);
  const header = usePageChromeStore((state) => state.header);

  useEffect(() => {
    if (!is_desktop) {
      return;
    }
    let is_cancelled = false;
    let unlisten: (() => void) | undefined;

    void (async () => {
      const { getCurrentWindow } = await import("@tauri-apps/api/window");
      const app_window = getCurrentWindow();
      // 初始态 + 跟随最大化/还原事件同步按钮图标。
      try {
        const maximized = await app_window.isMaximized();
        if (!is_cancelled) {
          setMaximized(maximized);
        }
      } catch {
        // 读不到就按未最大化渲染，不影响使用。
      }
      unlisten = await app_window.onResized(async () => {
        try {
          const maximized = await app_window.isMaximized();
          if (!is_cancelled) {
            setMaximized(maximized);
          }
        } catch {
          // 忽略：下一次 resize 再试。
        }
      });
    })();

    return () => {
      is_cancelled = true;
      unlisten?.();
    };
  }, [is_desktop]);

  /** 取当前窗口；失败返回 null（调用方静默跳过）。 */
  async function getAppWindow() {
    const { getCurrentWindow } = await import("@tauri-apps/api/window");
    return getCurrentWindow();
  }

  function handleMinimize(): void {
    void getAppWindow()
      .then((app_window) => app_window.minimize())
      .catch(() => {});
  }

  function handleToggleMaximize(): void {
    if (!is_desktop) {
      return;
    }
    void getAppWindow()
      .then((app_window) => app_window.toggleMaximize())
      .catch(() => {});
  }

  function handleClose(): void {
    void getAppWindow()
      .then((app_window) => app_window.close())
      .catch(() => {});
  }

  function handleHeaderDoubleClick(event: React.MouseEvent<HTMLElement>): void {
    // 按钮 / 可交互标题上的双击不应触发窗口最大化。
    if ((event.target as HTMLElement).closest("button, a, input, textarea, [role='button']")) {
      return;
    }
    handleToggleMaximize();
  }

  const left_actions = header?.leftActions ?? [];
  const right_actions = header?.rightActions ?? [];
  const title_node =
    header === null ? null : typeof header.title === "string" ? (
      <h1 className="truncate text-[15px] font-semibold tracking-[-0.01em] text-fg">
        {header.title}
      </h1>
    ) : (
      header.title
    );

  const toggle_label = sidebar_open ? "收起会话列表" : "展开会话列表";

  return (
    <header
      data-tauri-drag-region
      onDoubleClick={handleHeaderDoubleClick}
      className="relative z-30 flex shrink-0 select-none items-center"
      style={{ height: TITLEBAR_HEIGHT }}
    >
      {/* 靠左：折叠按钮 + 页面标题区 */}
      <div
        data-tauri-drag-region
        className="flex min-w-0 flex-1 items-center gap-2 pl-3 pr-2"
      >
        <CircleButton
          label={toggle_label}
          title={toggle_label}
          aria-expanded={sidebar_open}
          onClick={on_toggle_sidebar}
          className="shrink-0"
        >
          {sidebar_open ? <PanelLeftClose size={17} /> : <PanelLeftOpen size={17} />}
        </CircleButton>

        {left_actions.length > 0 ? (
          <div className="flex shrink-0 items-center gap-1.5">
            {left_actions.map((action) => (
              <HeaderActionItem key={action.id} action={action} is_narrow={false} />
            ))}
          </div>
        ) : null}

        {header !== null ? (
          <div
            data-tauri-drag-region
            className="flex min-w-0 flex-1 flex-col justify-center"
          >
            <div data-tauri-drag-region className="flex min-w-0 items-center gap-1.5">
              {title_node}
              {header.badge}
            </div>
            {header.subtitle ? (
              <p
                data-tauri-drag-region
                className="truncate text-[11px] leading-[1.25] text-muted"
              >
                {header.subtitle}
              </p>
            ) : null}
          </div>
        ) : (
          <div data-tauri-drag-region className="min-w-0 flex-1" />
        )}
      </div>

      {/* 靠右：页面动作按钮 + 窗口控制三键 */}
      <div className="flex h-full shrink-0 items-center">
        {right_actions.length > 0 ? (
          <div className="flex shrink-0 items-center gap-1.5 pl-2 pr-1.5">
            {right_actions.map((action) => (
              <HeaderActionItem key={action.id} action={action} is_narrow={false} />
            ))}
          </div>
        ) : null}

        {is_desktop ? (
          <div className="flex h-full shrink-0 items-center pr-3">
            <LiquidGlassSurface
              asChild
              variant="capsule"
              requireRefractionInLight={false}
              tintMode="subtle"
              tintAlpha={0.52}
            >
              <div className="relative flex items-center gap-1 rounded-pill p-1 transition-shadow duration-[var(--duration-instant)] fine:hover:shadow-[0_2px_6px_rgba(16,24,40,.10)]">
                <TitleBarButton label="最小化" onClick={handleMinimize}>
                  <Minus size={17} />
                </TitleBarButton>
                <TitleBarButton
                  label={is_maximized ? "还原" : "最大化"}
                  onClick={handleToggleMaximize}
                >
                  {is_maximized ? <Minimize size={17} /> : <Maximize size={17} />}
                </TitleBarButton>
                <TitleBarButton label="关闭" tone="danger" onClick={handleClose}>
                  <X size={17} />
                </TitleBarButton>
              </div>
            </LiquidGlassSurface>
          </div>
        ) : null}
      </div>
    </header>
  );
}

function TitleBarButton({
  label,
  tone = "normal",
  onClick,
  children,
}: {
  label: string;
  tone?: "normal" | "danger";
  onClick: () => void;
  children: React.ReactNode;
}) {
  return (
    <button
      type="button"
      aria-label={label}
      title={label}
      onClick={onClick}
      className={cn(
        "relative z-10 flex size-9 items-center justify-center rounded-full text-[var(--color-tab-inactive-fg)]",
        "transition-[color,background-color,transform] duration-[var(--duration-instant)] ease-[var(--ease-out)]",
        "fine:active:scale-[0.94] motion-reduce:transition-none motion-reduce:active:scale-100",
        tone === "danger"
          ? "hover:bg-window-close hover:text-white"
          : "hover:bg-hover hover:text-fg",
      )}
    >
      {children}
    </button>
  );
}

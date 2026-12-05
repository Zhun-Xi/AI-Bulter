import { useEffect, useState } from "react";
import { Minus, Square, X, Copy } from "lucide-react";
import { cn } from "@/shared/lib/cn";
import { isDesktopRuntime } from "@/shared/lib/platform";

/** 标题栏高度（px）；AppShell 用它给下方内容留出空间。 */
export const TITLEBAR_HEIGHT = 36;

/**
 * 自绘标题栏（仅桌面端）。
 *
 * 系统装饰已在 tauri.conf.json 关闭（`decorations: false`），这里接管三件事：
 * 窗口拖拽（空白区按下即拖）、双击最大化/还原、右侧三枚控制按钮。
 *
 * 移动端不渲染：Android/iOS 的窗口由系统管理，没有「标题栏」这个概念，
 * 渲染出来只会是一条挡住状态栏的空白条。浏览器预览下同样不渲染。
 */
export function TitleBar() {
  const [is_maximized, setMaximized] = useState(false);

  useEffect(() => {
    if (!isDesktopRuntime()) {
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
  }, []);

  if (!isDesktopRuntime()) {
    return null;
  }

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
    void getAppWindow()
      .then((app_window) => app_window.toggleMaximize())
      .catch(() => {});
  }

  function handleClose(): void {
    void getAppWindow()
      .then((app_window) => app_window.close())
      .catch(() => {});
  }

  function handleDragRegionDoubleClick(): void {
    handleToggleMaximize();
  }

  return (
    <header
      // 空白区即拖拽区；按钮自己声明 data-tauri-drag-region 为 false 的容器不参与。
      data-tauri-drag-region
      onDoubleClick={handleDragRegionDoubleClick}
      className="flex h-9 shrink-0 select-none items-center justify-between border-b border-line bg-sidebar pl-3"
      style={{ height: TITLEBAR_HEIGHT }}
    >
      <div
        data-tauri-drag-region
        className="flex min-w-0 flex-1 items-center gap-2 text-[12px] text-muted"
      >
        <span data-tauri-drag-region className="truncate">
          AI-Bulter
        </span>
      </div>

      <div className="flex h-full shrink-0 items-stretch">
        <TitleBarButton label="最小化" onClick={handleMinimize}>
          <Minus size={14} />
        </TitleBarButton>
        <TitleBarButton
          label={is_maximized ? "还原" : "最大化"}
          onClick={handleToggleMaximize}
        >
          {is_maximized ? <Copy size={12} /> : <Square size={11} />}
        </TitleBarButton>
        <TitleBarButton label="关闭" tone="danger" onClick={handleClose}>
          <X size={14} />
        </TitleBarButton>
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
        "flex w-[46px] items-center justify-center text-muted transition-colors",
        tone === "danger"
          ? "hover:bg-[#e81123] hover:text-white"
          : "hover:bg-canvas hover:text-fg",
      )}
    >
      {children}
    </button>
  );
}

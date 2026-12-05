import { X } from "lucide-react";
import { cn } from "@/shared/lib/cn";
import { useAppStore } from "@/stores/app_store";

/** 右下角全局提示队列。 */
export function ToastViewport() {
  const toasts = useAppStore((state) => state.toasts);
  const dismissToast = useAppStore((state) => state.dismissToast);

  if (toasts.length === 0) {
    return null;
  }

  return (
    // 宽屏贴右下角；窄屏移到页头下方——手机上右下角正是输入框和发送键的位置，盖住会挡住操作。
    <div className="pointer-events-none fixed z-[60] flex w-[calc(100vw-32px)] max-w-sm flex-col gap-2 bottom-4 right-4 max-md:bottom-auto max-md:right-auto max-md:left-1/2 max-md:top-[calc(var(--safe-top)+60px)] max-md:w-[calc(100vw-24px)] max-md:-translate-x-1/2">
      {toasts.map((toast) => (
        <div
          key={toast.id}
          role="status"
          // 本体不拦截触摸：提示飘过时，底下被盖住的按钮照样能点。
          className={cn(
            "flex items-start gap-2 rounded-card border bg-bg p-3 text-[12.5px] shadow-float",
            toast.tone === "error" ? "border-danger/30 text-danger" : "border-line text-fg",
          )}
        >
          <span className="min-w-0 flex-1 break-words">{toast.message}</span>
          <button
            type="button"
            aria-label="关闭提示"
            onClick={() => dismissToast(toast.id)}
            // touch-target：图标很小，触控时居中垫出 44×44 热区。
            className="pointer-events-auto touch-target -m-2 mt-0 shrink-0 p-2 text-muted transition-colors hover:text-fg"
          >
            <X size={14} />
          </button>
        </div>
      ))}
    </div>
  );
}

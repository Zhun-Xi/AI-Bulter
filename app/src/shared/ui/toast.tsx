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
    <div className="pointer-events-none fixed bottom-4 right-4 z-[60] flex w-[calc(100vw-32px)] max-w-sm flex-col gap-2">
      {toasts.map((toast) => (
        <div
          key={toast.id}
          role="status"
          className={cn(
            "pointer-events-auto flex items-start gap-2 rounded-card border bg-bg p-3 text-[12.5px] shadow-float",
            toast.tone === "error" ? "border-danger/30 text-danger" : "border-line text-fg",
          )}
        >
          <span className="min-w-0 flex-1 break-words">{toast.message}</span>
          <button
            type="button"
            aria-label="关闭提示"
            onClick={() => dismissToast(toast.id)}
            className="mt-0.5 shrink-0 text-muted transition-colors hover:text-fg"
          >
            <X size={14} />
          </button>
        </div>
      ))}
    </div>
  );
}

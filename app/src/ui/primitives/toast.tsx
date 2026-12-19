import { useEffect, useState } from "react";
import { X } from "lucide-react";
import { cn } from "@/shared/lib/cn";
import { useAppStore, type ToastItem } from "@/stores/app_store";
import { Presence, type PresenceMotion } from "@/ui/motion/presence";
import { DURATION_INSTANT, DURATION_QUICK, EASE_IN, EASE_OUT } from "@/ui/motion/curves";

const TOAST_MOTION: PresenceMotion = {
  enter: {
    from: { opacity: "0", transform: "translate3d(0, -8px, 0) scale(0.98)" },
    to: { opacity: "1", transform: "translate3d(0, 0, 0) scale(1)" },
    duration: DURATION_QUICK,
    easing: EASE_OUT,
  },
  exit: {
    from: { opacity: "1", transform: "translate3d(0, 0, 0) scale(1)" },
    to: { opacity: "0", transform: "translate3d(0, -6px, 0) scale(0.98)" },
    duration: DURATION_INSTANT,
    easing: EASE_IN,
  },
};

/**
 * 全局提示队列。
 *
 * 退场由 `Presence` 播完后才把条目从 store 里删掉，所以 store 的自动消失定时器
 * 不会被动画拖住：到点只是把 `open` 置假，动画播完才真正卸载。
 *
 * 宽屏贴右下角；窄屏移到页头下方——手机上右下角正是输入框和发送键的位置，
 * 盖住会挡住操作。
 */
export function ToastViewport() {
  const toasts = useAppStore((state) => state.toasts);

  return (
    <div className="pointer-events-none fixed z-[60] flex w-[calc(100vw-32px)] max-w-sm flex-col gap-2 bottom-4 right-4 max-md:bottom-auto max-md:right-auto max-md:left-1/2 max-md:top-[calc(var(--safe-top)+60px)] max-md:w-[calc(100vw-24px)] max-md:-translate-x-1/2">
      {toasts.map((toast) => (
        <ToastRow key={toast.id} toast={toast} />
      ))}
    </div>
  );
}

function ToastRow({ toast }: { toast: ToastItem }) {
  const dismissToast = useAppStore((state) => state.dismissToast);
  // 到点或手动关闭只置假；真正的删除等退场播完，避免提示「闪一下就没」。
  const [is_open, setOpen] = useState(true);

  useEffect(() => {
    const remaining = toast.expires_at - Date.now();
    const timer = window.setTimeout(() => setOpen(false), Math.max(0, remaining));
    return () => window.clearTimeout(timer);
  }, [toast.expires_at]);

  return (
    <Presence
      open={is_open}
      motion={TOAST_MOTION}
      role="status"
      on_exit_complete={() => dismissToast(toast.id)}
      className={cn(
        "pointer-events-none flex items-start gap-2 rounded-card p-3 text-[13.5px] shadow-float",
        toast.tone === "error" ? "bg-danger text-white" : "bg-bubble-user text-bubble-user-fg",
      )}
    >
      <span className="min-w-0 flex-1 break-words">{toast.message}</span>
      <button
        type="button"
        aria-label="关闭提示"
        onClick={() => setOpen(false)}
        // touch-target：图标很小，触控时居中垫出 44×44 热区。
        className="touch-target pointer-events-auto -m-2 mt-0 shrink-0 p-2 opacity-70 transition-opacity hover:opacity-100"
      >
        <X size={14} />
      </button>
    </Presence>
  );
}

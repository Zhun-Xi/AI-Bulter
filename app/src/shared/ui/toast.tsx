import { X } from "lucide-react";
import { AnimatePresence, m, useReducedMotion } from "motion/react";
import { cn } from "@/shared/lib/cn";
import { useAppStore } from "@/stores/app_store";

/**
 * 全局提示队列。
 *
 * store 到点直接从数组里删掉条目；AnimatePresence 会记住正在退出的节点，
 * 等退场动画播完再移除 DOM，所以不需要改 store 的定时逻辑。
 * 用 popLayout 让上方提示在下方条带收起时平滑补位。
 */
export function ToastViewport() {
  const toasts = useAppStore((state) => state.toasts);
  const dismissToast = useAppStore((state) => state.dismissToast);
  const reduce_motion = useReducedMotion();

  return (
    // 宽屏贴右下角；窄屏移到页头下方——手机上右下角正是输入框和发送键的位置，盖住会挡住操作。
    <div className="pointer-events-none fixed z-[60] flex w-[calc(100vw-32px)] max-w-sm flex-col gap-2 bottom-4 right-4 max-md:bottom-auto max-md:right-auto max-md:left-1/2 max-md:top-[calc(var(--safe-top)+60px)] max-md:w-[calc(100vw-24px)] max-md:-translate-x-1/2">
      <AnimatePresence initial={false} mode="popLayout">
        {toasts.map((toast) => (
          <m.div
            key={toast.id}
            role="status"
            layout={!reduce_motion}
            initial={reduce_motion ? false : { opacity: 0, y: -8, scale: 0.98 }}
            animate={{ opacity: 1, y: 0, scale: 1 }}
            exit={reduce_motion ? undefined : { opacity: 0, y: -6, scale: 0.98 }}
            transition={{ duration: 0.16, ease: [0.22, 1, 0.36, 1] }}
            // 本体不拦截触摸：提示飘过时，底下被盖住的按钮照样能点。
            className={cn(
              "pointer-events-none flex items-start gap-2 rounded-card border bg-bg p-3 text-[12.5px] shadow-float",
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
          </m.div>
        ))}
      </AnimatePresence>
    </div>
  );
}

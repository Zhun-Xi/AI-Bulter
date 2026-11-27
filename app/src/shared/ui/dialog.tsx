import * as DialogPrimitive from "@radix-ui/react-dialog";
import { X } from "lucide-react";
import type { ComponentProps, ReactNode } from "react";
import { cn } from "@/shared/lib/cn";

export const Dialog = DialogPrimitive.Root;
export const DialogTrigger = DialogPrimitive.Trigger;
export const DialogClose = DialogPrimitive.Close;

/** 弹窗宽度档位：小确认框到超长表单宽弹窗。 */
export type DialogSize = "sm" | "md" | "lg" | "xl";

const CONTENT_SIZE_CLASS: Record<DialogSize, string> = {
  sm: "max-w-sm",
  md: "max-w-md",
  lg: "max-w-2xl",
  xl: "w-[min(1024px,calc(100vw-48px))] max-w-none",
};

export interface DialogContentProps
  extends ComponentProps<typeof DialogPrimitive.Content> {
  /** 宽度档位，默认 `md`（448px）；`xl` 按视口比例放大并封顶 1024px。 */
  size?: DialogSize;
}

export function DialogContent({
  className,
  children,
  size = "md",
  ...props
}: DialogContentProps) {
  return (
    <DialogPrimitive.Portal>
      <DialogPrimitive.Overlay className="fixed inset-0 z-50 bg-[#101828]/25 backdrop-blur-[1px]" />
      <DialogPrimitive.Content
        className={cn(
          // 宽度按视口留边、高度封顶 dvh：小窗口也不会顶出屏幕。
          "fixed left-1/2 top-1/2 z-50 w-[calc(100vw-32px)] -translate-x-1/2 -translate-y-1/2",
          "max-h-[calc(100dvh-32px)] overflow-y-auto",
          "rounded-panel border border-line bg-bg p-5 shadow-float",
          CONTENT_SIZE_CLASS[size],
          className,
        )}
        {...props}
      >
        {children}
        <DialogPrimitive.Close asChild>
          <button
            type="button"
            aria-label="关闭"
            // 窄屏补到 44px 触控热区（图标不变），宽屏保持紧凑。
            className="absolute right-3 top-3 inline-flex size-8 items-center justify-center rounded-control text-muted transition-colors hover:bg-hover hover:text-fg max-md:right-1.5 max-md:top-1.5 max-md:size-11"
          >
            <X size={15} />
          </button>
        </DialogPrimitive.Close>
      </DialogPrimitive.Content>
    </DialogPrimitive.Portal>
  );
}

export function DialogHeader({
  title,
  description,
}: {
  title: string;
  description?: string;
}) {
  return (
    <div className="mb-4 max-md:pr-12 pr-8">
      <DialogPrimitive.Title className="text-[15px] font-semibold tracking-[-0.01em] text-fg">
        {title}
      </DialogPrimitive.Title>
      {description ? (
        <DialogPrimitive.Description className="mt-1 text-[13px] text-muted">
          {description}
        </DialogPrimitive.Description>
      ) : null}
    </div>
  );
}

export function DialogBody({ children }: { children: ReactNode }) {
  return <div className="flex flex-col gap-3">{children}</div>;
}

/**
 * 底部操作区。内容在 Content 里滚动时本区吸附在底边。
 * 用 `shadow-[0_-8px_0_var(--color-bg)]` 在顶部铺一条与背景同色的“补丁”，
 * 遮住滚动内容从缝隙透出的部分；不用负底部外边距，避免内容溢出边框。
 */
export function DialogFooter({ children }: { children: ReactNode }) {
  return (
    <div className="sticky bottom-0 z-10 mt-5 flex items-center justify-end gap-2 border-t border-line/70 bg-bg px-0 pb-1 pt-3">
      {children}
    </div>
  );
}

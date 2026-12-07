import * as DialogPrimitive from "@radix-ui/react-dialog";
import { X } from "lucide-react";
import { m, useDragControls, useReducedMotion, type PanInfo } from "motion/react";
import {
  createContext,
  useContext,
  useRef,
  useState,
  type ComponentProps,
  type ReactNode,
} from "react";
import { useBackDismiss } from "@/shared/lib/use_back_dismiss";
import { useBreakpoint, type Breakpoint } from "@/shared/lib/use_breakpoint";
import { cn } from "@/shared/lib/cn";

/** 弹窗宽度档位：小确认框到超长表单宽弹窗。 */
export type DialogSize = "sm" | "md" | "lg" | "xl";

/**
 * 弹窗的呈现形态：
 * - modal：宽屏，屏幕居中的卡片；
 * - sheet：窄屏短表单，从底部滑出，点遮罩即可放弃；
 * - fullscreen：窄屏长内容，铺满整屏当独立页面用。
 */
type DialogPresentation = "modal" | "sheet" | "fullscreen";

const DialogPresentationContext = createContext<DialogPresentation>("modal");

function resolveDialogPresentation(
  size: DialogSize,
  breakpoint: Breakpoint,
): DialogPresentation {
  if (breakpoint !== "narrow") {
    return "modal";
  }
  return size === "lg" || size === "xl" ? "fullscreen" : "sheet";
}

const MODAL_MAX_WIDTH_CLASS: Record<DialogSize, string> = {
  sm: "max-w-sm",
  md: "max-w-md",
  lg: "max-w-2xl",
  xl: "w-[min(1024px,calc(100vw-48px))] max-w-none",
};

const PRESENTATION_CLASS: Record<DialogPresentation, string> = {
  // 四周至少留 16px，高度封顶可用视口；垂直中心跟随可视视口（键盘顶起时一起平移）。
  // Tailwind v4 的居中走 `translate` 属性，tw-animate-css 的 keyframes 走 `transform`，
  // 两者互不覆盖，所以缩放动画不会把位置动画掉。
  modal: cn(
    "left-1/2 top-[calc(var(--app-top)+var(--app-height)/2)] w-[calc(100vw-32px)] -translate-x-1/2 -translate-y-1/2",
    "max-h-[calc(var(--app-height)-32px)] rounded-panel",
  ),
  // 顶部至少露出 40px 遮罩，保证有地方可点着关闭。
  // 底部按键盘高度抬起：position:fixed 锚在布局视口，不减掉键盘就会整块落到键盘下面。
  sheet: cn(
    "inset-x-0 bottom-[var(--keyboard-inset)] w-full rounded-t-panel",
    "max-h-[calc(var(--app-height)-var(--safe-top)-40px)]",
  ),
  // 铺满可用视口，自己让开顶部安全区与可视视口偏移。
  fullscreen:
    "inset-x-0 top-[var(--app-top)] h-[var(--app-height)] w-full pt-[var(--safe-top)]",
};

/**
 * 进出场动画：交给 Radix Presence 的 data-state。
 *
 * Presence 只认 animationend，所以进出场必须是 animation（不是 transition）：
 * 关闭时挂 data-[state=closed] 的 animate-out，播完才卸载 DOM。
 */
const PRESENTATION_ANIMATION: Record<DialogPresentation, string> = {
  // 桌面：从 96% 轻微放大并淡入，退场对称。
  modal: cn(
    "data-[state=open]:animate-in data-[state=open]:fade-in-0 data-[state=open]:zoom-in-95",
    "data-[state=closed]:animate-out data-[state=closed]:fade-out-0 data-[state=closed]:zoom-out-95",
    "duration-150",
  ),
  // 手机短表单：从底边滑上来，关闭时滑回去。
  sheet: cn(
    "data-[state=open]:animate-in data-[state=open]:slide-in-from-bottom",
    "data-[state=closed]:animate-out data-[state=closed]:slide-out-to-bottom",
    "duration-200",
  ),
  // 全屏页：只做淡入淡出，避免整屏缩放发虚。
  fullscreen: cn(
    "data-[state=open]:animate-in data-[state=open]:fade-in-0",
    "data-[state=closed]:animate-out data-[state=closed]:fade-out-0",
    "duration-150",
  ),
};

const CLOSE_BUTTON_CLASS: Record<DialogPresentation, string> = {
  modal: "right-3 top-3",
  // 手机形态落在 52px 标题条内，与标题的垂直中线对齐。
  sheet: "right-2 top-1",
  fullscreen: "right-2 top-[calc(var(--safe-top)+0.25rem)]",
};

type DialogProps = ComponentProps<typeof DialogPrimitive.Root>;

/**
 * 弹窗根节点：在 Radix 之上记住开合状态并接入返回手势——
 * Android 返回键先关最上层弹窗，而不是直接退出页面。
 * 受控（传 open）与非受控两种用法都支持。
 */
export function Dialog({ open, defaultOpen, onOpenChange, ...props }: DialogProps) {
  const [is_internally_open, setInternallyOpen] = useState(defaultOpen ?? false);
  const is_open = open ?? is_internally_open;

  function handleOpenChange(next_open: boolean): void {
    setInternallyOpen(next_open);
    onOpenChange?.(next_open);
  }

  useBackDismiss(is_open, () => handleOpenChange(false));

  return (
    <DialogPrimitive.Root open={is_open} onOpenChange={handleOpenChange} {...props} />
  );
}

export const DialogTrigger = DialogPrimitive.Trigger;
export const DialogClose = DialogPrimitive.Close;

export interface DialogContentProps
  extends ComponentProps<typeof DialogPrimitive.Content> {
  /** 宽度档位，默认 `md`（448px）；窄屏下同时决定形态：sm/md 为底部抽屉，lg/xl 为全屏页。 */
  size?: DialogSize;
}

export function DialogContent({
  className,
  children,
  size = "md",
  onOpenAutoFocus,
  ...props
}: DialogContentProps) {
  const breakpoint = useBreakpoint();
  const presentation = resolveDialogPresentation(size, breakpoint);
  const is_modal = presentation === "modal";

  /**
   * 手机形态（抽屉/全屏）打开时不自动聚焦第一个输入框：
   * 那会直接弹出软键盘，把刚打开的弹窗挤到只剩半屏。
   * 桌面端保持 Radix 的默认行为（调用方显式传入的 onOpenAutoFocus 照旧）。
   */
  function handleOpenAutoFocus(event: Event): void {
    if (breakpoint === "narrow") {
      event.preventDefault();
    }
    onOpenAutoFocus?.(event);
  }

  return (
    <DialogPresentationContext.Provider value={presentation}>
      <DialogPrimitive.Portal>
        {presentation !== "fullscreen" ? (
          <DialogPrimitive.Overlay
            className={cn(
              "fixed left-0 top-[var(--app-top)] z-50 h-[var(--app-height)] w-full bg-[#101828]/25 backdrop-blur-[1px]",
              // 遮罩淡入淡出；不要动 backdrop-blur，合成层开销在低端 WebView 上很明显。
              "data-[state=open]:animate-in data-[state=open]:fade-in-0",
              "data-[state=closed]:animate-out data-[state=closed]:fade-out-0",
              "duration-150",
            )}
          />
        ) : null}
        {presentation === "sheet" ? (
          <SheetDialogContent className={className} {...props}>
            {children}
          </SheetDialogContent>
        ) : (
          <DialogPrimitive.Content
            className={cn(
              "fixed z-50 flex flex-col overflow-hidden border border-line bg-bg shadow-float",
              PRESENTATION_CLASS[presentation],
              PRESENTATION_ANIMATION[presentation],
              is_modal && MODAL_MAX_WIDTH_CLASS[size],
              className,
            )}
            onOpenAutoFocus={handleOpenAutoFocus}
            {...props}
          >
            {renderDialogBody(children, is_modal)}
            <DialogCloseButton presentation={presentation} />
          </DialogPrimitive.Content>
        )}
      </DialogPrimitive.Portal>
    </DialogPresentationContext.Provider>
  );
}

/**
 * 手机底部抽屉：手指下拉可关闭。
 *
 * 拖动只跟手 `y`（transform），松手按位移或速度决定甩关；
 * 关闭走 Radix 自己的 Close 控件，退场动画（slide-out-to-bottom）自然接上，
 * 不会先弹回原位再消失。
 */
function SheetDialogContent({
  className,
  children,
  onOpenAutoFocus,
  ...props
}: Omit<DialogContentProps, "size">) {
  const reduce_motion = useReducedMotion();
  const drag_controls = useDragControls();
  // Radix 的关闭入口是它自己的 Close 控件；这里用 ref 代按，保持卸载时序不变。
  const close_ref = useRef<HTMLButtonElement | null>(null);

  function handleDragEnd(
    _event: PointerEvent | MouseEvent | TouchEvent,
    info: PanInfo,
  ): void {
    // 位移超过 96px 或向下甩的速度超过 500 px/s，就认定用户想关。
    const should_close = info.offset.y > 96 || info.velocity.y > 500;
    if (should_close) {
      close_ref.current?.click();
    }
  }

  return (
    <DialogPrimitive.Content
      className={cn(
        "fixed z-50 flex flex-col overflow-hidden border border-line bg-bg shadow-float",
        PRESENTATION_CLASS.sheet,
        PRESENTATION_ANIMATION.sheet,
        className,
      )}
      onOpenAutoFocus={onOpenAutoFocus}
      {...props}
    >
      <m.div
        drag={reduce_motion ? false : "y"}
        dragListener={false}
        dragControls={drag_controls}
        dragConstraints={{ top: 0, bottom: 0 }}
        dragElastic={{ top: 0, bottom: 0.55 }}
        onDragEnd={handleDragEnd}
        className="flex min-h-0 flex-1 flex-col"
      >
        {/* 拖拽把手：只有从它起手才拖，正文照常滚动与选中文本。 */}
        <div
          className="flex h-5 shrink-0 cursor-grab touch-none items-center justify-center active:cursor-grabbing"
          onPointerDown={(event) => {
            if (!reduce_motion) {
              drag_controls.start(event);
            }
          }}
          aria-hidden="true"
        >
          <span className="h-1 w-9 rounded-full bg-line-strong" />
        </div>
        {renderDialogBody(children, false)}
      </m.div>
      <DialogCloseButton presentation="sheet" />
      {/* 只用于代码触发关闭；视觉上的关闭键由上面那个负责。 */}
      <DialogPrimitive.Close ref={close_ref} className="hidden" aria-hidden="true" />
    </DialogPrimitive.Content>
  );
}

/** 弹窗内容区：桌面单列内边距，手机多包一层弹性列（详见下方注释）。 */
function renderDialogBody(children: ReactNode, is_modal: boolean): ReactNode {
  return (
    <div
      className={cn(
        "min-h-0 flex-1 overflow-y-auto overscroll-contain",
        is_modal && "p-5",
      )}
    >
      {is_modal ? (
        children
      ) : (
        <div className="flex min-h-full flex-col p-5 [&>*]:shrink-0">
          {children}
        </div>
      )}
    </div>
  );
}

function DialogCloseButton({ presentation }: { presentation: DialogPresentation }) {
  return (
    <DialogPrimitive.Close asChild>
      <button
        type="button"
        aria-label="关闭"
        // 触控环境补到 44px 热区（图标不变），桌面保持紧凑。
        className={cn(
          "absolute z-20 inline-flex size-8 touch:min-h-11 touch:min-w-11 items-center justify-center rounded-control text-muted transition-colors hover:bg-hover hover:text-fg",
          CLOSE_BUTTON_CLASS[presentation],
        )}
      >
        <X size={15} />
      </button>
    </DialogPrimitive.Close>
  );
}

export function DialogHeader({
  title,
  description,
}: {
  title: string;
  description?: string;
}) {
  const is_modal = useContext(DialogPresentationContext) === "modal";

  return (
    <div
      className={cn(
        "mb-4",
        // 右侧给关闭按钮让位：桌面 32px，手机 44px（热区更大）。
        is_modal ? "pr-8" : "pr-14",
        // 手机形态：标题条吸顶，长内容滚到中间也知道自己在哪、随时能关。
        !is_modal && "sticky top-0 z-10 -mx-5 -mt-5 flex flex-col bg-bg px-5",
      )}
    >
      <DialogPrimitive.Title
        className={cn(
          "text-[15px] font-semibold tracking-[-0.01em] text-fg",
          // 标题独占 52px 一行并垂直居中（与页面头同高），正好落在关闭键的中线上。
          !is_modal && "flex min-h-[52px] items-center",
        )}
      >
        {title}
      </DialogPrimitive.Title>
      {description ? (
        <DialogPrimitive.Description
          className={cn("mt-1 text-[13px] text-muted", !is_modal && "-mt-1.5 pb-2")}
        >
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
 * 底部操作区。内容滚动时本区吸附在底边。
 * 手机形态下通栏铺到弹窗边缘，并让开底部手势条安全区。
 */
export function DialogFooter({ children }: { children: ReactNode }) {
  const presentation = useContext(DialogPresentationContext);

  return (
    <>
      {/* 内容不足一屏时靠这段自动外边距把操作区推到底边；内容超出时它收缩为 0。 */}
      {presentation === "modal" ? null : (
        <div aria-hidden className="mt-auto" />
      )}
      <div
        className={cn(
          "sticky bottom-0 z-10 mt-5 flex items-center justify-end gap-2 border-t border-line/70 bg-bg pt-3",
          presentation === "modal"
            ? "px-0 pb-1"
            : "-mx-5 -mb-5 px-5 pb-[calc(var(--safe-bottom)+12px)]",
        )}
      >
        {children}
      </div>
    </>
  );
}

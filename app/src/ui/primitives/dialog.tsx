import {
  createContext,
  useContext,
  useRef,
  useState,
  type ComponentProps,
  type ReactNode,
} from "react";
import { X } from "lucide-react";
import { cn } from "@/shared/lib/cn";
import { useBreakpoint, type Breakpoint } from "@/shared/lib/use_breakpoint";
import { Presence, type PresenceMotion } from "@/ui/motion/presence";
import { OverlayPortal, useFocusTrap, useScrollLock } from "@/ui/motion/overlay";
import { useOverlayState } from "@/ui/motion/use_presence";
import { useDrag } from "@/ui/motion/use_drag";
import {
  DURATION_QUICK,
  DURATION_SMOOTH,
  EASE_IN,
  EASE_OUT,
  settleDuration,
  velocityMatchedEasing,
} from "@/ui/motion/curves";

import { LiquidGlassSurface } from "./liquid_glass";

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

function resolveDialogPresentation(size: DialogSize, breakpoint: Breakpoint): DialogPresentation {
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

const MASK_MOTION: PresenceMotion = {
  enter: { from: { opacity: "0" }, to: { opacity: "1" }, duration: DURATION_QUICK, easing: EASE_OUT },
  exit: { from: { opacity: "1" }, to: { opacity: "0" }, duration: DURATION_QUICK, easing: EASE_IN },
};

const CONTENT_MOTION: Record<DialogPresentation, PresenceMotion> = {
  // 桌面：从 96% 轻微放大并淡入，落点轻；退场略快、收得更紧。
  modal: {
    enter: {
      from: { opacity: "0", transform: "scale(0.96) translateY(8px)" },
      to: { opacity: "1", transform: "scale(1) translateY(0)" },
      duration: DURATION_SMOOTH,
      easing: EASE_OUT,
    },
    exit: {
      from: { opacity: "1", transform: "scale(1) translateY(0)" },
      to: { opacity: "0", transform: "scale(0.97) translateY(4px)" },
      duration: DURATION_QUICK,
      easing: EASE_IN,
    },
  },
  // 手机短表单：从底边滑上来。
  sheet: {
    enter: {
      from: { transform: "translate3d(0, 100%, 0)" },
      to: { transform: "translate3d(0, 0, 0)" },
      duration: DURATION_SMOOTH + 40,
      easing: EASE_OUT,
    },
    exit: {
      from: { transform: "translate3d(0, 0, 0)" },
      to: { transform: "translate3d(0, 100%, 0)" },
      duration: DURATION_SMOOTH - 60,
      easing: EASE_IN,
    },
  },
  // 全屏页：从右侧滑入，当二级页面用。
  fullscreen: {
    enter: {
      from: { opacity: "0", transform: "translate3d(24px, 0, 0)" },
      to: { opacity: "1", transform: "translate3d(0, 0, 0)" },
      duration: DURATION_SMOOTH,
      easing: EASE_OUT,
    },
    exit: {
      from: { opacity: "1", transform: "translate3d(0, 0, 0)" },
      to: { opacity: "0", transform: "translate3d(24px, 0, 0)" },
      duration: DURATION_QUICK,
      easing: EASE_IN,
    },
  },
};

interface DialogContextValue {
  is_open: boolean;
  setOpen: (open: boolean) => void;
}

const DialogContext = createContext<DialogContextValue | null>(null);

export interface DialogProps {
  open?: boolean;
  defaultOpen?: boolean;
  onOpenChange?: (open: boolean) => void;
  children: ReactNode;
}

/** 弹窗根节点：记住开合状态并接入返回手势——Android 返回键先关最上层弹窗。 */
export function Dialog({ open, defaultOpen, onOpenChange, children }: DialogProps) {
  const { is_open, setOpen } = useOverlayState({
    open,
    default_open: defaultOpen,
    on_open_change: onOpenChange,
  });
  return (
    <DialogContext.Provider value={{ is_open, setOpen }}>{children}</DialogContext.Provider>
  );
}

export interface DialogContentProps extends Omit<ComponentProps<"div">, "onClick"> {
  /** 宽度档位，默认 `md`；窄屏下同时决定形态：sm/md 为底部抽屉，lg/xl 为全屏页。 */
  size?: DialogSize;
  children: ReactNode;
  /** 标题栏右侧的额外操作（关闭键之外）。 */
  header_actions?: ReactNode;
  /** 点遮罩是否关闭；默认关闭。 */
  close_on_mask_click?: boolean;
  /** 玻璃背景是否启用折射；默认开启。 */
  refraction?: boolean;
  /** 玻璃背景是否启用模糊；默认开启。 */
  blur?: boolean;
}

/**
 * 弹窗内容。
 *
 * 进出场由自研 `Presence` 驱动：退场播完才卸载，中途重开从当前那一帧反向续播。
 */
export function DialogContent({
  size = "md",
  className,
  children,
  header_actions,
  close_on_mask_click = true,
  refraction = true,
  blur = true,
  ...props
}: DialogContentProps) {
  const context = useContext(DialogContext);
  if (!context) {
    throw new Error("DialogContent 必须在 Dialog 内使用");
  }
  const { is_open, setOpen } = context;
  const breakpoint = useBreakpoint();
  const presentation = resolveDialogPresentation(size, breakpoint);
  const is_modal = presentation === "modal";
  const content_ref = useRef<HTMLDivElement | null>(null);
  // 玻璃材质即动画宿主本身；底部抽屉拖拽也直接移动整块玻璃，而不是只拖内容。
  const panel_ref = useRef<HTMLDivElement | null>(null);

  useFocusTrap(content_ref, is_open, is_modal);
  useScrollLock(is_open);

  return (
    <DialogPresentationContext.Provider value={presentation}>
      <OverlayPortal>
        {presentation === "fullscreen" ? null : (
          <Presence
            open={is_open}
            motion={MASK_MOTION}
            className="fixed left-0 top-[var(--app-top)] z-50 h-[var(--app-height)] w-full bg-[#101828]/28"
            onClick={close_on_mask_click ? () => setOpen(false) : undefined}
          />
        )}
        <Presence
          asChild
          open={is_open}
          motion={CONTENT_MOTION[presentation]}
          role="dialog"
          aria-modal
          className={cn(
            "fixed z-50 flex flex-col overflow-hidden",
            presentation === "modal" &&
              cn(
                "left-1/2 top-[calc(var(--app-top)+var(--app-height)/2)] w-[calc(100vw-32px)] -translate-x-1/2 -translate-y-1/2",
                "max-h-[calc(var(--app-height)-32px)] rounded-panel shadow-float",
                MODAL_MAX_WIDTH_CLASS[size],
              ),
            // 顶部至少露出 40px 遮罩，保证有地方可点着关闭。
            // 底部按键盘高度抬起：position:fixed 锚在布局视口，不减掉键盘就会整块落到键盘下面。
            presentation === "sheet" &&
              "inset-x-0 bottom-[var(--keyboard-inset)] w-full max-h-[calc(var(--app-height)-var(--safe-top)-40px)] rounded-t-panel shadow-float",
            // 铺满可用视口，自己让开顶部安全区与可视视口偏移。
            presentation === "fullscreen" &&
              "inset-x-0 top-[var(--app-top)] h-[var(--app-height)] w-full pt-[var(--safe-top)]",
            className,
          )}
        >
          <LiquidGlassSurface
            ref={panel_ref}
            asChild
            variant="card"
            requireRefractionInLight={false}
            tintMode="uniform"
            tintAlpha={0.78}
            light_group="modal"
            refraction={refraction}
            blur={blur}
          >
            <div ref={content_ref} className="relative z-10 flex min-h-0 flex-1 flex-col" {...props}>
              {presentation === "sheet" ? (
                <SheetDragHandle content_ref={panel_ref} on_close={() => setOpen(false)} />
              ) : null}
              {children}
            </div>
          </LiquidGlassSurface>
        </Presence>
      </OverlayPortal>
    </DialogPresentationContext.Provider>
  );
}

/**
 * 手机底部抽屉的拖拽把手：只有从它起手才拖，正文照常滚动与选中文本。
 *
 * 跟手阶段直接写 transform，不触发渲染；松手按位移或速度决定去留，
 * 收尾用 WAAPI，时长按剩余距离与手速换算。
 */
/**
 * 矮抽屉的收尾：按剩余距离与手速算时长，用速度匹配的缓动接上手感。
 *
 * 这是「下拉关闭」，和侧边抽屉不同——它是单向的短距离动作，
 * 用缓动比弹簧更干脆（弹簧会先回弹再滑走，显得拖沓）。
 */
function animateSheetSettle(
  element: HTMLElement,
  from: number,
  to: number,
  velocity: number,
  on_done: () => void,
): void {
  const distance = Math.abs(to - from);
  if (distance < 1) {
    on_done();
    return;
  }
  const animation = element.animate(
    [
      { transform: `translate3d(0, ${from}px, 0)` },
      { transform: `translate3d(0, ${to}px, 0)` },
    ],
    {
      duration: settleDuration(distance, velocity),
      easing: velocityMatchedEasing((velocity * 200) / Math.max(distance, 1)),
      fill: "both",
    },
  );
  animation.finished.then(
    () => {
      // 先写回终点内联样式再取消 fill，避免取消后回到拖动旧位置闪一下。
      element.style.transform = `translate3d(0, ${to}px, 0)`;
      animation.cancel();
      on_done();
    },
    () => {},
  );
}

function SheetDragHandle({
  content_ref,
  on_close,
}: {
  content_ref: React.RefObject<HTMLDivElement | null>;
  on_close: () => void;
}) {
  const [extent, setExtent] = useState(320);
  const transition_ref = useRef("");

  useDrag({
    enabled: true,
    axis: "y",
    root_ref: content_ref,
    can_start: (event) =>
      event.target instanceof Element && event.target.closest("[data-drag-handle]") !== null,
    on_start: () => {
      const element = content_ref.current;
      if (element) {
        transition_ref.current = element.style.transitionProperty;
        element.style.transitionProperty = "none";
        setExtent(element.offsetHeight);
      }
    },
    on_move: (delta) => {
      const element = content_ref.current;
      if (element) {
        // 只往下拉；往上拉不回弹（松手回原位即可）。
        element.style.transform = `translate3d(0, ${Math.max(0, delta)}px, 0)`;
      }
    },
    on_end: (delta, velocity) => {
      const element = content_ref.current;
      if (!element) {
        return;
      }
      const offset = Math.max(0, delta);
      // 下拉关闭：位移超过 96px 或向下速度超过 0.5px/ms。
      const should_close = offset > 96 || velocity > 0.5;
      const target = should_close ? extent : 0;
      animateSheetSettle(element, offset, target, velocity, () => {
        if (should_close) {
          on_close();
        } else {
          element.style.transform = "";
          element.style.transitionProperty = transition_ref.current;
        }
      });
    },
  });

  return (
    <div
      data-drag-handle=""
      className="flex h-5 shrink-0 cursor-grab touch-none items-center justify-center active:cursor-grabbing"
      aria-hidden="true"
    >
      <span className="h-1 w-9 rounded-full bg-line-strong" />
    </div>
  );
}

export interface DialogHeaderProps {
  title: string;
  description?: string;
  /** 手机形态（抽屉/全屏）标题条右侧的操作。 */
  actions?: ReactNode;
}

export function DialogHeader({ title, description, actions }: DialogHeaderProps) {
  const context = useContext(DialogContext);
  const presentation = useContext(DialogPresentationContext);
  const is_modal = presentation === "modal";

  return (
    <div
      className={cn(
        "shrink-0",
        is_modal
          ? "px-5 pt-5"
          : // 手机形态：标题条吸顶，长内容滚到中间也知道自己在哪、随时能关。
            "sticky top-0 z-10 flex flex-col border-b border-line bg-surface/70 backdrop-blur-md px-4",
      )}
    >
      <div className={cn("flex items-center gap-2", !is_modal && "min-h-[52px]")}>
        <h2
          className={cn(
            "min-w-0 flex-1 truncate text-[16px] font-semibold tracking-[-0.01em] text-fg",
          )}
        >
          {title}
        </h2>
        {actions}
        <button
          type="button"
          aria-label="关闭"
          onClick={() => context?.setOpen(false)}
          className={cn(
            "inline-flex shrink-0 items-center justify-center rounded-full transition-colors",
            is_modal
              ? "size-8 text-muted hover:bg-hover hover:text-fg"
              : "size-11 text-fg-soft hover:bg-hover hover:text-fg",
          )}
        >
          <X size={is_modal ? 16 : 18} />
        </button>
      </div>
      {description ? (
        <p className={cn("text-[13px] leading-snug text-muted", is_modal ? "mt-1" : "pb-3")}>
          {description}
        </p>
      ) : null}
    </div>
  );
}

/** 桌面弹窗右上角的关闭键（手机形态的关闭键在标题条里）。 */
export function DialogCloseButton() {
  const context = useContext(DialogContext);
  const presentation = useContext(DialogPresentationContext);
  if (presentation !== "modal") {
    return null;
  }
  return (
    <button
      type="button"
      aria-label="关闭"
      onClick={() => context?.setOpen(false)}
      className="absolute right-3 top-3 z-20 inline-flex size-8 items-center justify-center rounded-full text-muted transition-colors hover:bg-hover hover:text-fg"
    >
      <X size={15} />
    </button>
  );
}

export function DialogBody({ children, className }: { children: ReactNode; className?: string }) {
  const presentation = useContext(DialogPresentationContext);
  const is_modal = presentation === "modal";
  return (
    <div
      className={cn(
        "min-h-0 flex-1 overflow-y-auto overscroll-contain",
        is_modal ? "p-5" : "px-4 py-3",
        className,
      )}
    >
      {children}
    </div>
  );
}

/**
 * 底部操作区。内容滚动时本区吸附在底边。
 * 手机形态下通栏铺到弹窗边缘，并让开底部手势条安全区。
 */
export function DialogFooter({ children }: { children: ReactNode }) {
  const presentation = useContext(DialogPresentationContext);
  const is_modal = presentation === "modal";

  return (
    <div
      className={cn(
        "flex shrink-0 items-center justify-end gap-2 border-t border-line bg-transparent",
        is_modal ? "px-5 py-3.5" : "px-4 pb-[calc(var(--safe-bottom)+12px)] pt-3",
      )}
    >
      {children}
    </div>
  );
}

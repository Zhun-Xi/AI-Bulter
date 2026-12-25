import {
  useEffect,
  useId,
  useLayoutEffect,
  useRef,
  useState,
  useSyncExternalStore,
  type ComponentProps,
  type ReactNode,
} from "react";
import { X } from "lucide-react";
import { cn } from "@/shared/lib/cn";
import { useIsNarrow } from "@/shared/lib/use_breakpoint";
import { Presence, type PresenceMotion } from "@/ui/motion/presence";
import { OverlayPortal, useFocusTrap, useScrollLock } from "@/ui/motion/overlay";
import { useOverlayState } from "@/ui/motion/use_presence";
import { useDrag } from "@/ui/motion/use_drag";
import { prefersReducedMotion } from "@/ui/motion/reduced_motion";
import {
  DURATION_QUICK,
  EASE_IN,
  EASE_OUT,
  settleDuration,
  velocityMatchedEasing,
} from "@/ui/motion/curves";
import { GLIDE_EASING, GLIDE_OPEN_MS } from "@/ui/motion/spring";
import { LiquidGlassSurface } from "./liquid_glass";

// ── 全局多级 Sheet 栈：任意组件树打开的 Sheet 自动感知层级与堆叠深度 ──────────

let open_sheet_ids: string[] = [];
const stack_listeners = new Set<() => void>();

function notifyStack(): void {
  for (const listener of stack_listeners) {
    listener();
  }
}

function subscribeSheetStack(listener: () => void): () => void {
  stack_listeners.add(listener);
  return () => stack_listeners.delete(listener);
}

function getSheetStackSnapshot(): string[] {
  return open_sheet_ids;
}

function pushSheet(id: string): void {
  if (!open_sheet_ids.includes(id)) {
    open_sheet_ids = [...open_sheet_ids, id];
    notifyStack();
  }
}

function removeSheet(id: string): void {
  if (open_sheet_ids.includes(id)) {
    open_sheet_ids = open_sheet_ids.filter((item) => item !== id);
    notifyStack();
  }
}

// ── 动效规格 ─────────────────────────────────────────────────────────────────

const MASK_MOTION: PresenceMotion = {
  enter: {
    from: { opacity: "0" },
    to: { opacity: "1" },
    duration: DURATION_QUICK + 40,
    easing: EASE_OUT,
  },
  exit: {
    from: { opacity: "1" },
    to: { opacity: "0" },
    duration: DURATION_QUICK,
    easing: EASE_IN,
  },
};

const BOTTOM_SHEET_MOTION: PresenceMotion = {
  enter: {
    from: { transform: "translate3d(0, 100%, 0)" },
    to: { transform: "translate3d(0, 0, 0)" },
    duration: 380,
    easing: GLIDE_EASING,
  },
  exit: {
    from: { transform: "translate3d(0, 0, 0)" },
    to: { transform: "translate3d(0, 100%, 0)" },
    // 使用与入场同源的快起缓落曲线：点击关闭瞬间立刻下滑让路，不再出现 ease-in 起步迟滞。
    duration: 320,
    easing: GLIDE_EASING,
  },
};

const CENTER_MODAL_MOTION: PresenceMotion = {
  enter: {
    from: { opacity: "0", transform: "scale(0.95) translate3d(0, 10px, 0)" },
    to: { opacity: "1", transform: "scale(1) translate3d(0, 0, 0)" },
    duration: GLIDE_OPEN_MS - 40,
    easing: GLIDE_EASING,
  },
  exit: {
    from: { opacity: "1", transform: "scale(1) translate3d(0, 0, 0)" },
    to: { opacity: "0", transform: "scale(0.96) translate3d(0, 6px, 0)" },
    duration: DURATION_QUICK + 40,
    easing: GLIDE_EASING,
  },
};

/** 向上越界拖拽时的橡皮筋阻尼（Apple HIG Rubber-banding）。 */
function rubberband(overshoot: number, dimension = 180, constant = 0.28): number {
  return (overshoot * dimension * constant) / (dimension + constant * Math.abs(overshoot));
}

/** 动量投射：松手后按速度预测惯性落点，决定关闭还是弹回。 */
function projectMomentum(velocity_px_per_ms: number, deceleration_rate = 0.996): number {
  const velocity_px_per_s = velocity_px_per_ms * 1000;
  return ((velocity_px_per_s / 1000) * deceleration_rate) / (1 - deceleration_rate);
}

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
      // 先把终点写回内联样式再取消 fill：否则会瞬间跳回拖动中的旧内联位置再触发关闭/归位。
      element.style.transform = `translate3d(0, ${to}px, 0)`;
      animation.cancel();
      on_done();
    },
    () => {},
  );
}

export interface SheetProps extends Omit<ComponentProps<"div">, "onClick"> {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  /** 可选顶部标题；提供时会渲染 Apple HIG 风格的简洁标题栏与关闭按钮。 */
  title?: string;
  /** 标题栏右侧自定义扩展操作（位于关闭键左侧）。 */
  header_actions?: ReactNode;
  /** 是否显示顶部拖拽把手（仅手机端生效）；默认 true。 */
  show_grabber?: boolean;
  /** 点击遮罩是否关闭；默认 true。 */
  close_on_mask_click?: boolean;
  /** 内容高度变化时是否平滑过渡高度；默认 true，避免切换内容时抽屉瞬移。 */
  animate_height?: boolean;
  /** 桌面端最大宽度类名；默认 `max-w-[460px]`。 */
  desktop_width_class?: string;
  /** 打开时是否自动聚焦首个控件；自动弹出的引导工作表可设为 false 避免关闭键出现焦点框。 */
  auto_focus?: boolean;
  /** 玻璃背景是否启用折射；默认开启。 */
  refraction?: boolean;
  /** 玻璃背景是否启用模糊；默认开启。 */
  blur?: boolean;
  children: ReactNode;
}

/**
 * 通用 Apple HIG 多级模态工作表（Sheet）：
 * - 自动接入全局 `SheetStack`：同时打开多层 Sheet 时自动递进缩放、上移并叠加暗幕，无需手动维护层级；
 * - 窄屏（手机端）：从底部弹出、圆角顶部、支持跟手拖拽关闭、向上橡皮筋回弹与动量投射；
 * - 宽屏（桌面端）：居中浮动卡片，保持同一套堆叠视觉层次；
 * - 内容高度变化时自动平滑过渡（WAAPI height morph），杜绝切换子视图或列表时的高度瞬移。
 */
export function Sheet({
  open,
  onOpenChange,
  title,
  header_actions,
  show_grabber = true,
  close_on_mask_click = true,
  animate_height = true,
  desktop_width_class = "max-w-[460px]",
  auto_focus,
  refraction = true,
  blur = true,
  className,
  children,
  ...props
}: SheetProps) {
  const sheet_id = useId();
  const is_narrow = useIsNarrow();
  const stack = useSyncExternalStore(
    subscribeSheetStack,
    getSheetStackSnapshot,
    getSheetStackSnapshot,
  );

  const { is_open, setOpen } = useOverlayState({
    open,
    on_open_change: onOpenChange,
    // 只有栈顶 Sheet 响应 Esc，避免按一次 Esc 把多层一起关掉。
    close_on_escape: stack.length === 0 || stack[stack.length - 1] === sheet_id,
  });

  useEffect(() => {
    if (!is_open) {
      removeSheet(sheet_id);
      return;
    }
    pushSheet(sheet_id);
    return () => removeSheet(sheet_id);
  }, [is_open, sheet_id]);

  // 记住退场前的层级，避免刚关闭的瞬间 z-index 掉到下层后面闪烁。
  const stack_index_live = stack.indexOf(sheet_id);
  const last_index_ref = useRef(0);
  if (stack_index_live >= 0) {
    last_index_ref.current = stack_index_live;
  }
  const stack_level = stack_index_live >= 0 ? stack_index_live : last_index_ref.current;
  const depth_above =
    stack_index_live >= 0 ? Math.max(0, stack.length - 1 - stack_index_live) : 0;
  const is_stacked_under = depth_above > 0;

  const content_ref = useRef<HTMLDivElement | null>(null);
  const inner_measure_ref = useRef<HTMLDivElement | null>(null);
  const is_dragging_ref = useRef(false);
  const height_anim_ref = useRef<Animation | null>(null);
  const last_height_ref = useRef<number | null>(null);

  useFocusTrap(content_ref, is_open && !is_stacked_under, auto_focus ?? !is_narrow);
  useScrollLock(is_open && stack_level === 0);

  // 动态内容高度平滑过渡：使用 layout 高度（offsetHeight），不受堆叠 scale 影响，
  // 观察自然高度容器 inner_measure_ref，避免动画期间 ResizeObserver 自激循环。
  useLayoutEffect(() => {
    if (!is_open || !animate_height) {
      last_height_ref.current = null;
      height_anim_ref.current?.cancel();
      height_anim_ref.current = null;
      return;
    }
    const shell = content_ref.current;
    const inner = inner_measure_ref.current;
    if (!shell || !inner || typeof ResizeObserver === "undefined") {
      return;
    }

    const readTargetHeight = (): number => {
      const natural = inner.offsetHeight;
      // 合并为单一玻璃宿主后，maxHeight 直接写在 shell 自身上。
      const max_px = parseFloat(window.getComputedStyle(shell).maxHeight);
      return Number.isFinite(max_px) && max_px > 0 ? Math.min(natural, max_px) : natural;
    };

    last_height_ref.current = readTargetHeight();

    const observer = new ResizeObserver(() => {
      const next_height = readTargetHeight();
      if (is_dragging_ref.current || prefersReducedMotion()) {
        last_height_ref.current = next_height;
        return;
      }
      const prev_height = last_height_ref.current;
      if (prev_height === null) {
        last_height_ref.current = next_height;
        return;
      }
      if (Math.abs(next_height - prev_height) < 2) {
        return;
      }
      // 若上一段高度动画还在跑，取此刻真实 layout 高度无缝衔接。
      const from_height = height_anim_ref.current ? shell.offsetHeight : prev_height;
      height_anim_ref.current?.cancel();
      height_anim_ref.current = null;
      last_height_ref.current = next_height;

      const anim = shell.animate(
        [{ height: `${from_height}px` }, { height: `${next_height}px` }],
        {
          duration: 260,
          easing: GLIDE_EASING,
        },
      );
      height_anim_ref.current = anim;
      anim.finished.then(
        () => {
          if (height_anim_ref.current === anim) {
            height_anim_ref.current = null;
          }
        },
        () => {},
      );
    });

    observer.observe(inner);
    return () => {
      observer.disconnect();
      height_anim_ref.current?.cancel();
      height_anim_ref.current = null;
    };
  }, [is_open, animate_height]);

  const z_index = 50 + stack_level * 10;
  const stacked_scale = Math.max(0.84, 1 - depth_above * 0.065);
  const stacked_offset_y = -depth_above * 11;
  const veil_opacity = Math.min(0.28, depth_above * 0.14);
  const top_clearance = 24 + Math.min(stack_level, 3) * 18;
  const max_height_css = is_narrow
    ? `calc(var(--app-height) - var(--safe-top) - ${top_clearance}px)`
    : "calc(var(--app-height) - 48px)";

  return (
    <OverlayPortal>
      <Presence
        open={is_open}
        motion={MASK_MOTION}
        style={{ zIndex: z_index }}
        className={cn(
          "fixed left-0 top-[var(--app-top)] h-[var(--app-height)] w-full",
          stack_level === 0 ? "bg-[#101828]/32" : "bg-[#101828]/16",
        )}
        onClick={close_on_mask_click ? () => setOpen(false) : undefined}
      />

      {/*
       * 玻璃材质直接落在 Presence 的动画宿主自身上（asChild）：
       * 进出场 / 堆叠的 transform、opacity 与 backdrop-filter 同属一个元素，
       * 动画期间不会因祖先成为 Backdrop Root 而让折射与模糊突然透明。
       */}
      <Presence
        asChild
        open={is_open}
        motion={is_narrow ? BOTTOM_SHEET_MOTION : CENTER_MODAL_MOTION}
        role="dialog"
        aria-modal
        aria-label={title}
        style={{
          zIndex: z_index,
          maxHeight: max_height_css,
          transform: is_stacked_under
            ? `translate3d(0, ${stacked_offset_y}px, 0) scale(${stacked_scale})`
            : "translate3d(0, 0, 0) scale(1)",
          transformOrigin: is_narrow ? "center top" : "center center",
          // 进入堆叠时与上层 Sheet 同步退后；退出堆叠时延迟 45ms，让上层先滑走一段，下层再顺势归位。
          transitionProperty: "transform, border-radius",
          transitionDuration: is_stacked_under ? "380ms" : "340ms",
          transitionTimingFunction: GLIDE_EASING,
          transitionDelay: is_stacked_under ? "0ms" : "45ms",
        }}
        className={cn(
          "fixed flex flex-col overflow-hidden outline-none motion-reduce:transition-none",
          is_narrow
            ? "inset-x-0 bottom-[var(--keyboard-inset)] w-full"
            : cn(
                "left-1/2 top-[calc(var(--app-top)+var(--app-height)/2)] w-[calc(100vw-32px)] -translate-x-1/2 -translate-y-1/2",
                desktop_width_class,
              ),
          is_narrow
            ? is_stacked_under
              ? "rounded-t-[22px]"
              : "rounded-t-[26px]"
            : "rounded-[24px] shadow-float",
          is_stacked_under && "pointer-events-none select-none",
          className,
        )}
      >
        <LiquidGlassSurface
          asChild
          variant="card"
          requireRefractionInLight={false}
          tintMode="uniform"
          tintAlpha={0.78}
          light_group="modal"
          refraction={refraction}
          blur={blur}
        >
          <div ref={content_ref} tabIndex={-1} {...props}>
            {/*
             * shrink-0 + 直接引用视口级 maxHeight（而非父级百分比）：
             * 外层 shell 播 height 动画时，flex-col 不会把内层压扁，
             * inner_measure_ref 始终稳定在目标自然高度，杜绝增大时 ResizeObserver 逐帧重入。
             */}
            <div
              ref={inner_measure_ref}
              style={{ maxHeight: max_height_css }}
              className="relative z-10 flex min-h-0 shrink-0 flex-col"
            >
              {is_narrow && show_grabber ? (
                <SheetGrabber
                  content_ref={content_ref}
                  is_dragging_ref={is_dragging_ref}
                  on_close={() => setOpen(false)}
                />
              ) : null}

              {title ? (
                <div
                  data-sheet-drag-zone=""
                  className={cn(
                    "flex shrink-0 items-center justify-between gap-2 px-4",
                    is_narrow ? "pb-2 pt-0.5" : "pb-2 pt-4",
                  )}
                >
                  <h2 className="min-w-0 flex-1 truncate text-[16px] font-semibold tracking-[-0.015em] text-fg">
                    {title}
                  </h2>
                  {header_actions}
                  <button
                    type="button"
                    aria-label="关闭"
                    onClick={() => setOpen(false)}
                    className="inline-flex size-8 touch:size-9 shrink-0 items-center justify-center rounded-full bg-fg/[0.06] text-fg-soft transition-colors hover:bg-fg/10 hover:text-fg active:bg-fg/15"
                  >
                    <X size={15} strokeWidth={2.2} />
                  </button>
                </div>
              ) : null}

              <div className="flex min-h-0 flex-1 flex-col">{children}</div>
            </div>

            {/* 堆叠暗幕：覆盖在下层 Sheet 之上，与缩放节奏完全同步。 */}
            <div
              aria-hidden="true"
              style={{
                opacity: is_stacked_under ? 1 : 0,
                backgroundColor: `rgba(16, 24, 40, ${veil_opacity || 0.14})`,
                transitionProperty: "opacity",
                transitionDuration: is_stacked_under ? "340ms" : "300ms",
                transitionTimingFunction: GLIDE_EASING,
                transitionDelay: is_stacked_under ? "0ms" : "45ms",
              }}
              className="pointer-events-none absolute inset-0 z-30 motion-reduce:transition-none"
            />
          </div>
        </LiquidGlassSurface>
      </Presence>
    </OverlayPortal>
  );
}

/**
 * 工作表底部操作区：吸附底边，统一桌面 / 窄屏内边距与底部安全区。
 * 取消在左、主操作在右。
 */
export function SheetFooter({
  children,
  className,
}: {
  children: ReactNode;
  className?: string;
}) {
  return (
    <div
      className={cn(
        "flex shrink-0 items-center justify-end gap-2 border-t border-line bg-transparent px-4 pb-[calc(var(--safe-bottom)+12px)] pt-3 md:pb-4",
        className,
      )}
    >
      {children}
    </div>
  );
}

function SheetGrabber({
  content_ref,
  is_dragging_ref,
  on_close,
}: {
  content_ref: React.RefObject<HTMLDivElement | null>;
  is_dragging_ref: React.MutableRefObject<boolean>;
  on_close: () => void;
}) {
  const [extent, setExtent] = useState(360);
  const transition_ref = useRef("");

  useDrag({
    enabled: true,
    axis: "y",
    root_ref: content_ref,
    allow_reverse: () => true,
    can_start: (event) =>
      event.target instanceof Element &&
      event.target.closest("[data-sheet-drag-zone]") !== null &&
      event.target.closest("button") === null,
    on_start: () => {
      is_dragging_ref.current = true;
      const element = content_ref.current;
      if (element) {
        // 堆叠态的 transform 过渡不参与跟手拖动，否则每一帧都被 transition 延迟拖住。
        transition_ref.current = element.style.transitionProperty;
        element.style.transitionProperty = "none";
        setExtent(element.offsetHeight);
      }
    },
    on_move: (delta) => {
      const element = content_ref.current;
      if (!element) {
        return;
      }
      const y = delta >= 0 ? delta : rubberband(delta);
      element.style.transform = `translate3d(0, ${y}px, 0)`;
    },
    on_end: (delta, velocity) => {
      const element = content_ref.current;
      if (!element) {
        is_dragging_ref.current = false;
        return;
      }
      const current_y = delta >= 0 ? delta : rubberband(delta);
      const projected = current_y + projectMomentum(velocity);
      const should_close = current_y > 0 && (projected > 110 || velocity > 0.45);
      const target = should_close ? extent : 0;
      animateSheetSettle(element, current_y, target, velocity, () => {
        is_dragging_ref.current = false;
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
      data-sheet-drag-zone=""
      className="flex h-6 shrink-0 cursor-grab touch-none items-center justify-center active:cursor-grabbing"
      aria-hidden="true"
    >
      <span className="h-[5px] w-9 rounded-full bg-fg/18" />
    </div>
  );
}

import {
  createContext,
  useContext,
  useEffect,
  useLayoutEffect,
  useRef,
  type HTMLAttributes,
  type ReactNode,
} from "react";
import { cn } from "@/shared/lib/cn";
import { prefersReducedMotion } from "@/ui/motion/reduced_motion";

// 临界阻尼弹簧角频率：ω = 19 时约 0.3s 收敛 97.8%（零过冲），
// 且目标尺寸在流式吐字期间连续变化时保留当前速度，不会像 CSS transition 那样每次重启归零造成一顿一顿。
const SPRING_OMEGA = 19;
const SETTLE_POS_EPS_PX = 0.2;
const SETTLE_VEL_EPS_PX_S = 1;
const MAX_FRAME_DT_S = 0.05;

/** 单例列宽订阅接口：避免 N 个气泡各自挂 ResizeObserver 并调用 getComputedStyle。 */
export interface ChatColumnWidthStore {
  getWidth: () => number;
  subscribe: (listener: (width: number) => void) => () => void;
}

const ChatColumnWidthContext = createContext<ChatColumnWidthStore | null>(null);

export function ChatColumnWidthProvider({
  store,
  children,
}: {
  store: ChatColumnWidthStore;
  children: ReactNode;
}) {
  return (
    <ChatColumnWidthContext.Provider value={store}>
      {children}
    </ChatColumnWidthContext.Provider>
  );
}

export interface AnimatedBubbleProps
  extends Omit<HTMLAttributes<HTMLDivElement>, "children" | "className"> {
  /** 视觉层样式（背景、圆角、阴影等）；padding 需放在 `inner_class_name`。 */
  className?: string;
  /** 内部内容测量层样式（padding、字号、行高、文字颜色等），其 border-box 即 targetSize。 */
  inner_class_name?: string;
  /** 尺寸变化时的锚点方向：助手/系统消息靠左展开（start），用户消息靠右展开（end）。 */
  align?: "start" | "end";
  /** 是否铺满父容器宽度（如功能卡片）；默认 false，保持 width/height: fit-content。 */
  full_width?: boolean;
  /** 是否启用动态监听与弹簧裁剪动画；定稿历史消息传 false 休眠为原生 fit-content。 */
  animate?: boolean;
  /** `clip-path: inset(... round ...)` 使用的圆角值，保证横向裁剪期间圆角完全不变形。 */
  clip_radius?: string;
  children: ReactNode;
}

interface Size {
  width: number;
  height: number;
}

/** 临界阻尼弹簧闭式解析解：任意帧率下均稳定且在 target 频繁切换时保持速度连续。 */
function stepCriticallyDampedSpring(
  current: number,
  velocity: number,
  target: number,
  omega: number,
  dt: number,
): [number, number] {
  const displacement = current - target;
  const exp = Math.exp(-omega * dt);
  const coeff = velocity + omega * displacement;
  const next_displacement = (displacement + coeff * dt) * exp;
  const next_velocity = (velocity - coeff * omega * dt) * exp;
  if (
    Math.abs(next_displacement) < SETTLE_POS_EPS_PX &&
    Math.abs(next_velocity) < SETTLE_VEL_EPS_PX_S
  ) {
    return [target, 0];
  }
  return [target + next_displacement, next_velocity];
}

function clampWidth(width: number, max_width: number): number {
  const rounded = Math.ceil(width);
  return max_width > 0 ? Math.min(rounded, max_width) : rounded;
}

function measureBorderBox(inner: HTMLElement, max_width: number): Size {
  const rect = inner.getBoundingClientRect();
  return {
    width: clampWidth(rect.width, max_width),
    height: Math.ceil(rect.height),
  };
}

function readFallbackParentWidth(outer: HTMLElement): number {
  const parent = outer.parentElement;
  if (!parent) {
    return 0;
  }
  return Math.max(0, Math.floor(parent.clientWidth));
}

/**
 * 高性能气泡尺寸平滑过渡容器（targetSize / currentSize 分离 + 横向 clip-path + 休眠机制）。
 *
 * 性能设计：
 * 1. **横向 `clip-path`（零逐帧 Layout）**：外层 `width` 仅在 `targetSize` 变更时更新一次，
 *    逐帧弹簧动画只写 `visual_ref` 的 `clip-path: inset(... round ...)`，不触发重排且圆角完全不变形；
 * 2. **纵向按需弹簧**：仅在真正发生换行/`target_h` 变化时才驱动 `outer.style.height`，
 *    流式同行的 90%+ 帧数零 Layout；
 * 3. **共享单例 `parent_observer` + `borderBoxSize`**：通过 `ChatColumnWidthContext` 接收列表级
 *    单观察器列宽，内部读取 `entry.borderBoxSize`，避免 N×2 个 Observer 与 `getComputedStyle`；
 * 4. **空闲休眠**：`animate=false` 的历史气泡不挂任何观察器与内联样式，直接走原生 CSS `fit-content`；
 *    从 `true -> false` 时先完成最后一次追随收敛，再释放观察器与内联样式。
 */
export function AnimatedBubble({
  className,
  inner_class_name,
  align = "start",
  full_width = false,
  animate = false,
  clip_radius,
  children,
  ...rest
}: AnimatedBubbleProps) {
  const column_store = useContext(ChatColumnWidthContext);
  const outer_ref = useRef<HTMLDivElement | null>(null);
  const visual_ref = useRef<HTMLDivElement | null>(null);
  const carrier_ref = useRef<HTMLDivElement | null>(null);
  const inner_ref = useRef<HTMLDivElement | null>(null);

  const animate_ref = useRef(animate);
  const ctrl_ref = useRef<{ setAnimate: (active: boolean) => void } | null>(null);

  const resolved_clip_radius =
    clip_radius ?? (align === "end" ? "22px 22px 8px 22px" : "20px");

  useLayoutEffect(() => {
    const outer = outer_ref.current;
    const visual = visual_ref.current;
    const carrier = carrier_ref.current;
    const inner = inner_ref.current;
    if (!outer || !visual || !carrier || !inner) {
      return;
    }

    const reduced_motion = prefersReducedMotion();
    let active_parent_width = 0;
    let is_active = false;
    let hibernate_on_settle = false;
    let initialized = false;

    let current_w = 0;
    let current_h = 0;
    let vel_w = 0;
    let vel_h = 0;
    let target_w = 0;
    let target_h = 0;
    let raf_id: number | null = null;
    let last_frame_ms = 0;
    let inner_observer: ResizeObserver | null = null;
    let unsub_parent: (() => void) | null = null;
    let fallback_parent_observer: ResizeObserver | null = null;

    function stopAnimation(): void {
      if (raf_id !== null) {
        window.cancelAnimationFrame(raf_id);
        raf_id = null;
      }
      last_frame_ms = 0;
    }

    function clearInlineStyles(): void {
      if (!outer || !visual || !carrier) {
        return;
      }
      outer.style.width = "";
      outer.style.height = "";
      visual.style.clipPath = "";
      visual.style.willChange = "";
      carrier.style.position = "";
      carrier.style.top = "";
      carrier.style.left = "";
      carrier.style.right = "";
      carrier.style.width = "";
    }

    function disconnectObservers(): void {
      inner_observer?.disconnect();
      inner_observer = null;
      unsub_parent?.();
      unsub_parent = null;
      fallback_parent_observer?.disconnect();
      fallback_parent_observer = null;
    }

    function hibernateNow(): void {
      stopAnimation();
      disconnectObservers();
      clearInlineStyles();
      is_active = false;
      hibernate_on_settle = false;
      initialized = false;
    }

    function setCarrierLayout(parent_width: number): void {
      if (!carrier) {
        return;
      }
      carrier.style.position = "absolute";
      carrier.style.top = "0px";
      carrier.style.width = `${parent_width}px`;
      if (align === "end") {
        carrier.style.right = "0px";
        carrier.style.left = "auto";
      } else {
        carrier.style.left = "0px";
        carrier.style.right = "auto";
      }
    }

    function applyVisualClip(width: number): void {
      if (!visual) {
        return;
      }
      const clip_px = Math.max(0, target_w - width);
      if (clip_px > 0.05) {
        visual.style.clipPath =
          align === "end"
            ? `inset(0 0 0 ${clip_px.toFixed(2)}px round ${resolved_clip_radius})`
            : `inset(0 ${clip_px.toFixed(2)}px 0 0 round ${resolved_clip_radius})`;
        visual.style.willChange = "clip-path";
      } else {
        visual.style.clipPath = "";
        visual.style.willChange = "";
      }
    }

    function snapToTarget(next: Size): void {
      stopAnimation();
      if (!outer) {
        return;
      }
      current_w = next.width;
      current_h = next.height;
      target_w = next.width;
      target_h = next.height;
      vel_w = 0;
      vel_h = 0;
      outer.style.width = `${next.width}px`;
      outer.style.height = `${next.height}px`;
      applyVisualClip(next.width);
    }

    function tick(now_ms: number): void {
      if (!outer) {
        stopAnimation();
        return;
      }
      const dt =
        last_frame_ms === 0
          ? 1 / 60
          : Math.min(MAX_FRAME_DT_S, Math.max(0.001, (now_ms - last_frame_ms) / 1000));
      last_frame_ms = now_ms;

      const prev_h = current_h;
      [current_w, vel_w] = stepCriticallyDampedSpring(
        current_w,
        vel_w,
        target_w,
        SPRING_OMEGA,
        dt,
      );
      [current_h, vel_h] = stepCriticallyDampedSpring(
        current_h,
        vel_h,
        target_h,
        SPRING_OMEGA,
        dt,
      );

      // 横向仅更新 clip-path（零 Layout）；仅当纵向实际变化时才写 height。
      applyVisualClip(current_w);
      if (current_h !== prev_h) {
        outer.style.height = `${current_h}px`;
      }

      const settled =
        current_w === target_w && current_h === target_h && vel_w === 0 && vel_h === 0;
      if (settled) {
        raf_id = null;
        last_frame_ms = 0;
        if (hibernate_on_settle) {
          hibernateNow();
        }
        return;
      }
      raf_id = window.requestAnimationFrame(tick);
    }

    function retarget(next: Size): void {
      if (!outer) {
        return;
      }
      const width_changed = next.width !== target_w;
      target_w = next.width;
      target_h = next.height;
      if (reduced_motion) {
        snapToTarget(next);
        if (hibernate_on_settle) {
          hibernateNow();
        }
        return;
      }
      if (width_changed) {
        // outer 宽度只在 target 变更时更新一次（而非每帧更新）。
        outer.style.width = `${target_w}px`;
        applyVisualClip(current_w);
      }
      if (
        current_w === target_w &&
        current_h === target_h &&
        vel_w === 0 &&
        vel_h === 0
      ) {
        if (hibernate_on_settle) {
          hibernateNow();
        }
        return;
      }
      if (raf_id === null) {
        last_frame_ms = 0;
        raf_id = window.requestAnimationFrame(tick);
      }
    }

    function readColumnWidth(): number {
      if (column_store) {
        const stored = column_store.getWidth();
        if (stored > 0) {
          return stored;
        }
      }
      return outer ? readFallbackParentWidth(outer) : 0;
    }

    function handleParentWidthChange(next_parent_width: number): void {
      if (!outer || !inner || next_parent_width <= 0) {
        return;
      }
      if (!initialized || active_parent_width <= 0) {
        active_parent_width = next_parent_width;
        setCarrierLayout(next_parent_width);
        snapToTarget(measureBorderBox(inner, next_parent_width));
        initialized = true;
        return;
      }
      if (Math.abs(next_parent_width - active_parent_width) < 0.5) {
        return;
      }
      active_parent_width = next_parent_width;
      setCarrierLayout(next_parent_width);
      const next = measureBorderBox(inner, next_parent_width);
      if (next.width === target_w && next.height === target_h) {
        return;
      }
      snapToTarget(next);
    }

    function activate(): void {
      if (is_active) {
        hibernate_on_settle = false;
        return;
      }
      if (!outer || !inner) {
        return;
      }
      is_active = true;
      hibernate_on_settle = false;

      const parent_width = readColumnWidth();
      if (parent_width > 0) {
        active_parent_width = parent_width;
        setCarrierLayout(parent_width);
        snapToTarget(measureBorderBox(inner, parent_width));
        initialized = true;
      }

      if (typeof ResizeObserver !== "undefined") {
        inner_observer = new ResizeObserver((entries) => {
          if (!outer || !inner) {
            return;
          }
          if (!initialized || active_parent_width <= 0) {
            const width = readColumnWidth();
            if (width > 0) {
              handleParentWidthChange(width);
            }
            return;
          }
          const entry = entries[0];
          const box = entry?.borderBoxSize?.[0];
          const next: Size = box
            ? {
                width: clampWidth(box.inlineSize, active_parent_width),
                height: Math.ceil(box.blockSize),
              }
            : measureBorderBox(inner, active_parent_width);
          if (next.width === target_w && next.height === target_h) {
            return;
          }
          retarget(next);
        });
        inner_observer.observe(inner);
      }

      if (column_store) {
        unsub_parent = column_store.subscribe(handleParentWidthChange);
      } else if (outer.parentElement && typeof ResizeObserver !== "undefined") {
        fallback_parent_observer = new ResizeObserver(() => {
          if (outer) {
            handleParentWidthChange(readFallbackParentWidth(outer));
          }
        });
        fallback_parent_observer.observe(outer.parentElement);
      }
    }

    function setAnimate(next_active: boolean): void {
      animate_ref.current = next_active;
      if (next_active) {
        activate();
        return;
      }
      if (!is_active) {
        return;
      }
      hibernate_on_settle = true;
      // 退出前补测一次，保证同帧完成的最终文本/卡片加载仍能平滑收敛后再休眠。
      if (outer && inner && initialized && active_parent_width > 0) {
        const final_size = measureBorderBox(inner, active_parent_width);
        if (final_size.width !== target_w || final_size.height !== target_h) {
          retarget(final_size);
          return;
        }
      }
      if (raf_id === null) {
        hibernateNow();
      }
    }

    ctrl_ref.current = { setAnimate };
    if (animate_ref.current) {
      activate();
    }

    return () => {
      ctrl_ref.current = null;
      hibernateNow();
    };
  }, [align, column_store, resolved_clip_radius]);

  useEffect(() => {
    ctrl_ref.current?.setAnimate(animate);
  }, [animate]);

  return (
    <div
      ref={outer_ref}
      {...rest}
      className={cn(
        "animated-bubble-outer relative h-fit max-w-full shrink-0",
        full_width ? "w-full" : "w-fit",
      )}
    >
      <div
        ref={visual_ref}
        className={cn(
          "animated-bubble-frame relative h-full w-full",
          className,
        )}
      >
        <div
          ref={carrier_ref}
          className={cn(
            "flex",
            full_width ? "w-full justify-start" : align === "end" ? "justify-end" : "justify-start",
          )}
        >
          <div
            ref={inner_ref}
            className={cn(
              "box-border h-fit max-w-full break-words",
              full_width ? "w-full" : "w-fit",
              inner_class_name,
            )}
          >
            {children}
          </div>
        </div>
      </div>
    </div>
  );
}

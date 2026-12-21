import { useLayoutEffect, useRef, type ReactNode } from "react";
import { cn } from "@/shared/lib/cn";
import { prefersReducedMotion } from "@/ui/motion/reduced_motion";

// 临界阻尼弹簧角频率：ω = 19 时约 0.3s 收敛 97.8%（零过冲），
// 且目标尺寸在流式吐字期间连续变化时保留当前速度，不会像 CSS transition 那样每次重启归零造成一顿一顿。
const SPRING_OMEGA = 19;
const SETTLE_POS_EPS_PX = 0.2;
const SETTLE_VEL_EPS_PX_S = 1;
const MAX_FRAME_DT_S = 0.05;

export interface AnimatedBubbleProps {
  /** 外层气泡样式（背景、圆角、阴影等）；padding 需放在 `inner_class_name`。 */
  className?: string;
  /** 内部内容测量层样式（padding、字号、行高、文字颜色等），其 border-box 即 targetSize。 */
  inner_class_name?: string;
  /** 尺寸变化时的锚点方向：助手/系统消息靠左展开（start），用户消息靠右展开（end）。 */
  align?: "start" | "end";
  /** 是否铺满父容器宽度（如功能卡片）；默认 false，保持 width/height: fit-content。 */
  full_width?: boolean;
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

function readParentContentWidth(outer: HTMLElement): number {
  const parent = outer.parentElement;
  if (!parent) {
    return 0;
  }
  const style = window.getComputedStyle(parent);
  const pad_left = Number.parseFloat(style.paddingLeft) || 0;
  const pad_right = Number.parseFloat(style.paddingRight) || 0;
  return Math.max(0, Math.floor(parent.clientWidth - pad_left - pad_right));
}

function measureTargetSize(inner: HTMLElement, max_width: number): Size {
  const rect = inner.getBoundingClientRect();
  const width = Math.ceil(rect.width);
  const height = Math.ceil(rect.height);
  return {
    width: max_width > 0 ? Math.min(width, max_width) : width,
    height,
  };
}

/**
 * 气泡尺寸平滑过渡容器（targetSize / currentSize 分离 + 速度连续临界阻尼弹簧）。
 *
 * 原理：
 * - 外层帧（`outer_ref`）持有背景、圆角、阴影与 `overflow: clip`，由 rAF 驱动的临界阻尼弹簧
 *   把 `currentSize` 持续平滑追随到 `targetSize`（约 0.3s 收敛，零过冲）；
 * - 流式生成期间 `targetSize` 每变化一次只直接更新目标值，保留当前速度继续运动，
 *   避免 CSS transition 每次重启 `expo-out` 曲线导致「一顿一顿」；
 * - 宽度承载层（`carrier_ref`）绝对定位并始终等于父容器真实可用宽度（非外层动画宽度），
 *   内部测量层（`inner_ref`）在其中按 `fit-content`（受限于父容器可用宽度）独立排版，
 *   因此外层裁剪动画绝不会导致内部文本重排或引发 `targetSize` 震荡刷新。
 * - 内容仅渲染一份，避免重复解析 Markdown、KaTeX 或重复请求数据。
 */
export function AnimatedBubble({
  className,
  inner_class_name,
  align = "start",
  full_width = false,
  children,
}: AnimatedBubbleProps) {
  const outer_ref = useRef<HTMLDivElement | null>(null);
  const carrier_ref = useRef<HTMLDivElement | null>(null);
  const inner_ref = useRef<HTMLDivElement | null>(null);

  useLayoutEffect(() => {
    const outer = outer_ref.current;
    const carrier = carrier_ref.current;
    const inner = inner_ref.current;
    const parent = outer?.parentElement ?? null;
    if (!outer || !carrier || !inner || !parent) {
      return;
    }

    const reduced_motion = prefersReducedMotion();
    let active_parent_width = 0;
    let initialized = false;
    let current_w = 0;
    let current_h = 0;
    let vel_w = 0;
    let vel_h = 0;
    let target_w = 0;
    let target_h = 0;
    let raf_id: number | null = null;
    let last_frame_ms = 0;

    function stopAnimation(): void {
      if (raf_id !== null) {
        window.cancelAnimationFrame(raf_id);
        raf_id = null;
      }
      last_frame_ms = 0;
    }

    function writeFrameSize(width: number, height: number): void {
      if (!outer) {
        return;
      }
      outer.style.width = `${width}px`;
      outer.style.height = `${height}px`;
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

    function snapToTarget(next: Size): void {
      stopAnimation();
      current_w = next.width;
      current_h = next.height;
      target_w = next.width;
      target_h = next.height;
      vel_w = 0;
      vel_h = 0;
      writeFrameSize(next.width, next.height);
    }

    function tick(now_ms: number): void {
      const dt =
        last_frame_ms === 0
          ? 1 / 60
          : Math.min(MAX_FRAME_DT_S, Math.max(0.001, (now_ms - last_frame_ms) / 1000));
      last_frame_ms = now_ms;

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
      writeFrameSize(current_w, current_h);

      const settled =
        current_w === target_w && current_h === target_h && vel_w === 0 && vel_h === 0;
      if (settled) {
        raf_id = null;
        last_frame_ms = 0;
        return;
      }
      raf_id = window.requestAnimationFrame(tick);
    }

    function retarget(next: Size): void {
      target_w = next.width;
      target_h = next.height;
      if (reduced_motion) {
        snapToTarget(next);
        return;
      }
      if (
        current_w === target_w &&
        current_h === target_h &&
        vel_w === 0 &&
        vel_h === 0
      ) {
        return;
      }
      if (raf_id === null) {
        last_frame_ms = 0;
        raf_id = window.requestAnimationFrame(tick);
      }
    }

    function syncInitialLayout(): boolean {
      if (!outer || !inner) {
        return false;
      }
      const parent_width = readParentContentWidth(outer);
      if (parent_width <= 0) {
        return false;
      }
      active_parent_width = parent_width;
      setCarrierLayout(parent_width);
      const initial = measureTargetSize(inner, parent_width);
      snapToTarget(initial);
      initialized = true;
      return true;
    }

    syncInitialLayout();

    const inner_observer =
      typeof ResizeObserver === "undefined"
        ? null
        : new ResizeObserver(() => {
            if (!outer || !inner) {
              return;
            }
            if (!initialized || active_parent_width <= 0) {
              syncInitialLayout();
              return;
            }
            const next = measureTargetSize(inner, active_parent_width);
            if (next.width === target_w && next.height === target_h) {
              return;
            }
            // targetSize 一变化立即切换动画目标，保留当前速度连续过渡。
            retarget(next);
          });

    const parent_observer =
      typeof ResizeObserver === "undefined"
        ? null
        : new ResizeObserver(() => {
            if (!outer || !inner) {
              return;
            }
            const next_parent_width = readParentContentWidth(outer);
            if (next_parent_width <= 0) {
              return;
            }
            if (!initialized || active_parent_width <= 0) {
              syncInitialLayout();
              return;
            }
            if (Math.abs(next_parent_width - active_parent_width) < 0.5) {
              return;
            }
            active_parent_width = next_parent_width;
            setCarrierLayout(next_parent_width);
            const next = measureTargetSize(inner, next_parent_width);
            if (next.width === target_w && next.height === target_h) {
              return;
            }
            snapToTarget(next);
          });

    inner_observer?.observe(inner);
    parent_observer?.observe(parent);

    return () => {
      stopAnimation();
      inner_observer?.disconnect();
      parent_observer?.disconnect();
      outer.style.width = "";
      outer.style.height = "";
      carrier.style.position = "";
      carrier.style.top = "";
      carrier.style.left = "";
      carrier.style.right = "";
      carrier.style.width = "";
    };
  }, [align]);

  return (
    <div
      ref={outer_ref}
      className={cn(
        "animated-bubble-frame relative h-fit max-w-full shrink-0",
        full_width ? "w-full" : "w-fit",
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
  );
}

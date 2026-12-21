import { useLayoutEffect, useRef, type ReactNode } from "react";
import { cn } from "@/shared/lib/cn";
import { prefersReducedMotion } from "@/ui/motion/reduced_motion";

const SIZE_TRANSITION_MS = 300;
const SIZE_TRANSITION = `width ${SIZE_TRANSITION_MS}ms var(--ease-out), height ${SIZE_TRANSITION_MS}ms var(--ease-out)`;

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
 * 气泡尺寸平滑过渡容器（targetSize / currentSize 分离）。
 *
 * 原理：
 * - 外层帧（`outer_ref`）持有背景、圆角、阴影与 `overflow: clip`，负责用 0.3s 过渡动画
 *   把 `currentSize` 平滑收敛到 `targetSize`；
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
    let last_size: Size | null = null;
    let transition_enabled = false;
    let enable_raf: number | null = null;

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

    function applySize(next: Size, animate: boolean): void {
      if (!outer) {
        return;
      }
      if (!animate || reduced_motion) {
        outer.style.transition = "none";
        outer.style.width = `${next.width}px`;
        outer.style.height = `${next.height}px`;
        if (transition_enabled && !reduced_motion) {
          // 窗口尺寸变化后立即提交新尺寸，再恢复过渡，避免后续内容变更丢动画。
          void outer.offsetWidth;
          outer.style.transition = SIZE_TRANSITION;
        }
        last_size = next;
        return;
      }

      if (!transition_enabled) {
        void outer.offsetWidth;
        outer.style.transition = SIZE_TRANSITION;
        transition_enabled = true;
      }
      outer.style.width = `${next.width}px`;
      outer.style.height = `${next.height}px`;
      last_size = next;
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
      applySize(initial, false);
      if (!reduced_motion && enable_raf === null) {
        enable_raf = window.requestAnimationFrame(() => {
          enable_raf = null;
          if (!outer_ref.current || transition_enabled) {
            return;
          }
          outer_ref.current.style.transition = SIZE_TRANSITION;
          transition_enabled = true;
        });
      }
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
            if (active_parent_width <= 0) {
              syncInitialLayout();
              return;
            }
            const next = measureTargetSize(inner, active_parent_width);
            if (
              last_size &&
              next.width === last_size.width &&
              next.height === last_size.height
            ) {
              return;
            }
            applySize(next, last_size !== null);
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
            if (active_parent_width <= 0) {
              syncInitialLayout();
              return;
            }
            if (Math.abs(next_parent_width - active_parent_width) < 0.5) {
              return;
            }
            active_parent_width = next_parent_width;
            setCarrierLayout(next_parent_width);
            const next = measureTargetSize(inner, next_parent_width);
            if (
              last_size &&
              next.width === last_size.width &&
              next.height === last_size.height
            ) {
              return;
            }
            applySize(next, false);
          });

    inner_observer?.observe(inner);
    parent_observer?.observe(parent);

    return () => {
      if (enable_raf !== null) {
        window.cancelAnimationFrame(enable_raf);
      }
      inner_observer?.disconnect();
      parent_observer?.disconnect();
      outer.style.transition = "";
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

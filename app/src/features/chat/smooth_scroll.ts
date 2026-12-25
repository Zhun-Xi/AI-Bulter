import { FLIGHT_DURATION_MS, FLIGHT_Y_EASE, cubic_bezier_ease } from "./message_flight_math";

export interface SmoothScrollHandle {
  cancel: () => void;
}

export interface SmoothScrollOptions {
  duration_ms?: number;
  /** 返回 true 时中止（例如用户主动滚轮/触摸打断）。 */
  should_cancel?: () => boolean;
  on_finish?: () => void;
  on_cancel?: () => void;
}

/**
 * 与消息飞行同步的平滑贴底。
 *
 * 用 rAF 逐帧写 scrollTop（原生 smooth 时长不可控），时长 1s、缓动与飞行垂直方向一致；
 * 每帧重算目标，流式内容继续撑高时也能跟上。只负责滚动，不碰列表布局。
 */
export function animate_scroll_to_bottom(
  container: HTMLElement,
  options?: SmoothScrollOptions,
): SmoothScrollHandle {
  const duration_ms = options?.duration_ms ?? FLIGHT_DURATION_MS;
  const from = container.scrollTop;
  const started_at = performance.now();
  let raf_id = 0;
  let active = true;

  const cancel = (): void => {
    if (!active) {
      return;
    }
    active = false;
    cancelAnimationFrame(raf_id);
    options?.on_cancel?.();
  };

  const step = (now: number): void => {
    if (!active) {
      return;
    }
    if (options?.should_cancel?.()) {
      cancel();
      return;
    }
    const progress = Math.min(1, Math.max(0, (now - started_at) / duration_ms));
    const eased = cubic_bezier_ease(progress, ...FLIGHT_Y_EASE);
    const target = Math.max(0, container.scrollHeight - container.clientHeight);
    container.scrollTop = from + (target - from) * eased;
    if (progress >= 1) {
      active = false;
      container.scrollTop = container.scrollHeight;
      options?.on_finish?.();
      return;
    }
    raf_id = requestAnimationFrame(step);
  };
  raf_id = requestAnimationFrame(step);
  return { cancel };
}

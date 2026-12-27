import { prefersReducedMotion } from "@/ui/motion/reduced_motion";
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

export interface BottomScrollFollowerHandle {
  /** 目标位置发生变化或新内容撑高时调用，唤醒平滑跟随。 */
  kick: () => void;
  cancel: () => void;
  is_running: () => boolean;
}

export interface BottomScrollFollowerOptions {
  /** 指数平滑时间常数（ms）：越小越跟手，默认 95ms（约 350ms 内收敛到 99%）。 */
  time_constant_ms?: number;
  on_active_change?: (active: boolean) => void;
}

/**
 * 持续贴底的指数平滑跟随器（用于流式增长、待发送入队/出队与批量转正）。
 *
 * 与固定时长的 `animate_scroll_to_bottom` 不同：目标位置每帧重算，连续 `kick()` 不会重启缓动，
 * 因此连续入队、流式撑高与 DOM 高度过渡叠加时速度始终连续，不会一顿一顿。
 * 仅在未收敛期间运行 rAF，静止后自动休眠；用户滚轮/触摸调用 `cancel()` 立即交还控制权。
 */
export function create_bottom_scroll_follower(
  container: HTMLElement,
  options?: BottomScrollFollowerOptions,
): BottomScrollFollowerHandle {
  const time_constant_ms = options?.time_constant_ms ?? 95;
  let raf_id = 0;
  let running = false;
  let last_time = 0;
  // 独立维护浮点滚动位置，避免像素量化（dpr=1/2 四舍五入）或非整数缩放比（125%/150%）下
  // `scrollHeight - clientHeight` 与真实可滚上限相差 <1px 导致 rAF 死循环。
  let virtual_top: number | null = null;
  let stalled_frames = 0;

  const set_running = (next: boolean): void => {
    if (running === next) {
      return;
    }
    running = next;
    options?.on_active_change?.(next);
  };

  const finish = (target: number): void => {
    container.scrollTop = target;
    raf_id = 0;
    last_time = 0;
    virtual_top = null;
    stalled_frames = 0;
    set_running(false);
  };

  const step = (now: number): void => {
    if (!running) {
      return;
    }
    const dt_ms = last_time === 0 ? 16 : Math.min(50, Math.max(1, now - last_time));
    last_time = now;
    const target = Math.max(0, container.scrollHeight - container.clientHeight);
    const dom_top = container.scrollTop;
    if (virtual_top === null || Math.abs(dom_top - virtual_top) > 2) {
      virtual_top = dom_top;
    }
    const distance = target - virtual_top;
    if (Math.abs(distance) < 0.5) {
      finish(target);
      return;
    }
    const alpha = 1 - Math.exp(-dt_ms / time_constant_ms);
    const next_virtual = virtual_top + distance * alpha;
    virtual_top = next_virtual;
    container.scrollTop = next_virtual;
    const after = container.scrollTop;
    // 若浏览器把 scrollTop 夹紧在物理边界（非整数 DPI 下常见），连续两帧无推进且已贴近目标则停机。
    if (
      Math.abs(next_virtual - dom_top) >= 1 &&
      Math.abs(after - dom_top) < 0.01 &&
      Math.abs(target - after) <= 2
    ) {
      stalled_frames += 1;
      if (stalled_frames >= 2) {
        finish(target);
        return;
      }
    } else if (Math.abs(after - dom_top) >= 0.01) {
      stalled_frames = 0;
    }
    raf_id = requestAnimationFrame(step);
  };

  const cancel = (): void => {
    if (raf_id !== 0) {
      cancelAnimationFrame(raf_id);
      raf_id = 0;
    }
    last_time = 0;
    virtual_top = null;
    stalled_frames = 0;
    set_running(false);
  };

  const kick = (): void => {
    const target = Math.max(0, container.scrollHeight - container.clientHeight);
    if (prefersReducedMotion()) {
      cancel();
      container.scrollTop = target;
      return;
    }
    if (running) {
      return;
    }
    // 已处于底部（含内容未溢出）时不空转唤醒 rAF。
    if (Math.abs(target - container.scrollTop) < 0.5) {
      if (container.scrollTop !== target) {
        container.scrollTop = target;
      }
      return;
    }
    last_time = 0;
    virtual_top = container.scrollTop;
    stalled_frames = 0;
    set_running(true);
    raf_id = requestAnimationFrame(step);
  };

  return {
    kick,
    cancel,
    is_running: () => running,
  };
}

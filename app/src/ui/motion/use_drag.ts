import { useEffect, useRef, type RefObject } from "react";
import { prefersReducedMotion } from "./reduced_motion";

/**
 * 方向锁：横向位移先过这个值，才参与「是不是横滑」的判定。
 *
 * 太小会把手指的轻微抖动当成横滑；太大则用户抱怨「拉不出来」。
 */
const DEFAULT_SLOP = 12;
/** 纵向明显占优（超过横向的这个倍数）就判定为滚动，立即放手。 */
const DEFAULT_DOMINANCE = 1.15;
/** 速度采样窗口：只取最近这段时间的位移算速度。 */
const VELOCITY_WINDOW_MS = 100;

interface VelocitySample {
  time: number;
  value: number;
}

export interface UseDragOptions {
  /** 是否启用手势。 */
  enabled: boolean;
  /** 拖拽轴：`x` 横向（侧边抽屉）、`y` 纵向（底部矮抽屉）。 */
  axis: "x" | "y";
  /**
   * 起手监听范围。
   *
   * 不传时监听整个窗口（侧边抽屉：任意处右滑）。传了则只在这个元素上起手
   * （底部矮抽屉：只有把手能拖，正文照常滚动与选中文本）。
   */
  root_ref?: RefObject<HTMLElement | null>;
  /** 位移上界：抽屉宽度或高度（px）。 */
  extent: number;
  /**
   * 这次按下能不能起手。
   *
   * 用来排除输入框、可选文本、已打开的浮层——那些地方横滑有别的含义。
   */
  can_start: (event: PointerEvent) => boolean;
  /**
   * 跟手渲染：每个 `pointermove` 同步调用一次。
   *
   * **必须只写样式**（`style.transform` / `style.opacity` / `dataset`），
   * 不要 setState：拖动期间的任何重渲染都会让画面落后于手指。
   */
  render: (offset: number) => void;
  /** 松手（或被系统取消）后的结论：是否提交，以及当时的位移与速度。 */
  on_settle: (should_commit: boolean, offset: number, velocity: number) => void;
  /** 起手判定通过、开始跟手的瞬间（同样只写样式）。 */
  on_drag_start?: () => void;
  /** 手势结束（无论提交还是放弃）时的清理。 */
  on_drag_end?: () => void;
  /** 松手吸附的位移阈值：取「范围 × 比例」与像素上限的较小者。 */
  threshold_ratio?: number;
  threshold_max_px?: number;
  /** 快速轻扫（px/ms）时忽略位移阈值，直接按方向判定。 */
  fling_velocity?: number;
  /** 方向锁阈值（px）。 */
  slop?: number;
  /** 纵向/横向占优倍数。 */
  dominance?: number;
  /**
   * 只接管正方向的拖拽（抽屉只做打开）。
   *
   * 为 true 时，已打开的状态下不再跟手——关闭交给遮罩、返回键与抽屉内导航。
   */
  is_locked?: boolean;
}

/**
 * 跟手拖拽（侧边抽屉、底部矮抽屉共用）。
 *
 * 交互契约：
 * - 起手先判主方向，纵向占优立即放手，页面照常滚动；
 * - 判定通过后每个 `pointermove` 同步写 transform，不改布局、不触发渲染；
 * - 松手按位移阈值或近 100ms 采样算出的速度判定，由调用方用 WAAPI 收尾；
 * - `pointercancel`（系统手势抢占、来电、页面切换）按当前位移收尾，
 *   不把已经跟出去的一半无声吞掉。
 */
export function useDrag({
  enabled,
  axis,
  root_ref,
  extent,
  can_start,
  render,
  on_settle,
  on_drag_start,
  on_drag_end,
  threshold_ratio = 0.35,
  threshold_max_px = 88,
  fling_velocity = 0.25,
  slop = DEFAULT_SLOP,
  dominance = DEFAULT_DOMINANCE,
  is_locked = false,
}: UseDragOptions): void {
  const latest = useRef({
    extent,
    can_start,
    render,
    on_settle,
    on_drag_start,
    on_drag_end,
    threshold_ratio,
    threshold_max_px,
    fling_velocity,
    slop,
    dominance,
    is_locked,
  });
  latest.current = {
    extent,
    can_start,
    render,
    on_settle,
    on_drag_start,
    on_drag_end,
    threshold_ratio,
    threshold_max_px,
    fling_velocity,
    slop,
    dominance,
    is_locked,
  };

  useEffect(() => {
    if (!enabled) {
      return;
    }
    const root = root_ref?.current ?? window;

    let tracking = false;
    let decided = false;
    let start_x = 0;
    let start_y = 0;
    let offset = 0;
    let samples: VelocitySample[] = [];

    function readAxis(event: PointerEvent): number {
      return axis === "x" ? event.clientX : event.clientY;
    }

    function readCrossAxis(event: PointerEvent): number {
      return axis === "x" ? event.clientY : event.clientX;
    }

    function pushSample(value: number): void {
      const now = performance.now();
      samples.push({ time: now, value });
      const cutoff = now - VELOCITY_WINDOW_MS;
      while (samples.length > 2 && samples[0].time < cutoff) {
        samples.shift();
      }
    }

    /** 近 100ms 的平均速度（px/ms）；样本不足时按 0 处理。 */
    function readVelocity(): number {
      if (samples.length < 2) {
        return 0;
      }
      const first = samples[0];
      const last = samples[samples.length - 1];
      const elapsed = last.time - first.time;
      if (elapsed <= 0) {
        return 0;
      }
      return (last.value - first.value) / elapsed;
    }

    function finish(was_decided: boolean): void {
      tracking = false;
      decided = false;
      const current = latest.current;
      const settled_offset = offset;
      const velocity = readVelocity();
      samples = [];
      offset = 0;
      current.on_drag_end?.();
      if (!was_decided) {
        return;
      }
      const threshold = Math.min(
        current.extent * current.threshold_ratio,
        current.threshold_max_px,
      );
      current.on_settle(
        settled_offset >= threshold || velocity >= current.fling_velocity,
        settled_offset,
        velocity,
      );
    }

    function handlePointerDown(event: PointerEvent): void {
      // 只认主指针（忽略多指缩放等）。
      if (!event.isPrimary || latest.current.is_locked) {
        return;
      }
      if (!latest.current.can_start(event)) {
        return;
      }
      tracking = true;
      decided = false;
      start_x = readAxis(event);
      start_y = readCrossAxis(event);
      offset = 0;
      samples = [];
    }

    function handlePointerMove(event: PointerEvent): void {
      if (!tracking) {
        return;
      }
      if (!event.isPrimary) {
        finish(false);
        return;
      }
      const current = latest.current;
      const delta = readAxis(event) - start_x;
      const cross_delta = readCrossAxis(event) - start_y;

      if (!decided) {
        // 纵向明显占优：用户在滚页面，立即放手。
        if (
          Math.abs(cross_delta) > current.slop &&
          Math.abs(cross_delta) > Math.abs(delta) * current.dominance
        ) {
          finish(false);
          return;
        }
        const is_primary_direction =
          Math.abs(delta) >= current.slop &&
          Math.abs(delta) > Math.abs(cross_delta) * current.dominance;
        if (!is_primary_direction) {
          return;
        }
        // 只接管正向拖拽；反向留给页面自己的手势。
        if (delta <= 0) {
          return;
        }
        decided = true;
        current.on_drag_start?.();
      }

      offset = Math.max(0, Math.min(delta, current.extent));
      pushSample(offset);
      current.render(offset);
      // 已经判定为拖拽：阻止浏览器的默认横滑（侧滑返回 / 横向滚动）。
      if (event.cancelable) {
        event.preventDefault();
      }
    }

    function handlePointerUp(): void {
      if (!tracking) {
        return;
      }
      finish(decided);
    }

    function handlePointerCancel(): void {
      if (!tracking) {
        return;
      }
      // 已经跟出去了却被取消：按当前位移收尾，而不是无声归零。
      finish(decided);
    }

    // pointerdown 用 passive：按下阶段不需要 preventDefault。
    // pointermove 必须 passive: false —— 判定为拖拽后要阻止默认行为。
    // move/up 始终挂在 window 上：手势一旦开始，手指滑出起始元素也必须跟得住。
    root.addEventListener("pointerdown", handlePointerDown as EventListener, { passive: true });
    window.addEventListener("pointermove", handlePointerMove, { passive: false });
    window.addEventListener("pointerup", handlePointerUp);
    window.addEventListener("pointercancel", handlePointerCancel);

    return () => {
      root.removeEventListener("pointerdown", handlePointerDown as EventListener);
      window.removeEventListener("pointermove", handlePointerMove);
      window.removeEventListener("pointerup", handlePointerUp);
      window.removeEventListener("pointercancel", handlePointerCancel);
    };
  }, [enabled, axis, root_ref]);
}

/**
 * 把松手后的收尾动画写进元素。
 *
 * 用 WAAPI 而不是弹簧：时长按「剩余距离 ÷ 当前速度」估算、起步斜率按手速匹配，
 * 收尾的第一帧速度接上手的速度，所以不会出现「手指停了、画面才慢半拍」。
 */
export function animateTo(
  element: HTMLElement,
  frames: [Keyframe, Keyframe],
  options: { duration: number; easing: string },
): Animation | null {
  if (prefersReducedMotion()) {
    const final_frame = frames[1];
    Object.assign(element.style, final_frame);
    return null;
  }
  return element.animate(frames, { ...options, fill: "both" });
}

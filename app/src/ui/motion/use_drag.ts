import { useEffect, useRef, type RefObject } from "react";

/**
 * 跟手拖拽识别器。
 *
 * 逐条对齐 DSH Go 的 `DrawerDragRecognizer`（`references/dsh-Go/app/lib/ui/shell/drawer_drag.dart`）：
 *
 * 1. **横向 slop 取 8px，必须小于浏览器的 touch slop（约 18px）**。
 *    浏览器在 18px 就会把手势判定成自己的横向平移并发 `pointercancel`；
 *    我们要在它之前表态。8px 既赶在前面，又足以过滤指尖落下的抖动。
 * 2. **竖向 slop 取 18px 且要求纵向占优**才让位给滚动。用累积位移判断，
 *    不看单帧——单帧容易误判。
 * 3. **起手时绝不表态**：松手前没动过就是点击，必须完整放行给底下的按钮。
 * 4. **抽下的位移不丢**：slop 期间攒的位移在判定通过后补发一次，
 *    否则抽屉起手会「跳一下」才跟上手指。
 * 5. **抽屉已开时双向都归它**：右滑继续开、左滑推回。只做打开会让用户
 *    觉得「这只手突然不管用了」。
 */

/** 横向判定阈值：必须小于浏览器 touch slop（约 18px）。 */
const HORIZONTAL_SLOP = 8;
/** 竖向让位阈值：对齐 Flutter 的 `kTouchSlop`。 */
const VERTICAL_SLOP = 18;
/** 速度采样窗口。 */
const VELOCITY_WINDOW_MS = 100;

export type DragAxis = "x" | "y";

interface VelocitySample {
  time: number;
  value: number;
}

export interface UseDragOptions {
  enabled: boolean;
  /** 拖拽轴；侧边抽屉用 x，底部矮抽屉用 y。 */
  axis: DragAxis;
  /**
   * 起手监听范围。不传时监听整个窗口（抽屉：任意处滑）；
   * 传了则只在这个元素上起手（矮抽屉：只有把手能拖）。
   */
  root_ref?: RefObject<HTMLElement | null>;
  /**
   * 这次按下能不能起手。用来排除输入框、可选文本、已打开的浮层。
   */
  can_start: (event: PointerEvent) => boolean;
  /**
   * 方向判定通过时调用一次。调用方据此开始跟手（通常是停掉在跑的动画）。
   */
  on_start: () => void;
  /**
   * 跟手：只在通过方向判定后才开始调用，首次会补发 slop 期间累积的位移。
   *
   * **必须只写样式**，不要 setState。
   */
  on_move: (delta: number) => void;
  /**
   * 结束：位移（相对起点）与速度（px/ms，正向为拉开方向）。
   *
   * `pointercancel` 也走这里——系统把手指收走时用户动作已经发生，
   * 不该无声归零。
   */
  on_end: (delta: number, velocity: number) => void;
  /**
   * 是否允许反向拖拽。抽屉打开后为 true（左滑能推回）；
   * 只做单向时保持 false。
   */
  allow_reverse?: () => boolean;
}

export function useDrag({
  enabled,
  axis,
  root_ref,
  can_start,
  on_start,
  on_move,
  on_end,
  allow_reverse,
}: UseDragOptions): void {
  const latest = useRef({
    can_start,
    on_start,
    on_move,
    on_end,
    allow_reverse,
  });
  latest.current = { can_start, on_start, on_move, on_end, allow_reverse };

  useEffect(() => {
    if (!enabled) {
      return;
    }
    const root: EventTarget = root_ref?.current ?? window;

    /** 累积位移（由当前坐标减起点算出，避免 touch 下 movementX 不稳定/单位漂移）。 */
    let start_main = 0;
    let start_cross = 0;
    let accum = 0;
    let accum_cross = 0;
    /** 待写入的最新位移；由 rAF 取走，保证一帧只写一次样式。 */
    let pending_move: number | null = null;
    let move_frame = 0;

    function flushMove(): void {
      move_frame = 0;
      const value = pending_move;
      pending_move = null;
      if (value !== null) {
        latest.current.on_move(value);
      }
    }

    /** 合并到下一帧再写样式：手势事件可能比帧密，直接写会白算。 */
    function scheduleMove(value: number): void {
      pending_move = value;
      if (move_frame === 0) {
        move_frame = requestAnimationFrame(flushMove);
      }
    }

    function cancelMoveFrame(): void {
      if (move_frame !== 0) {
        cancelAnimationFrame(move_frame);
        move_frame = 0;
      }
      pending_move = null;
    }
    let accepted = false;
    let tracking = false;
    let pointer_id: number | null = null;
    let touch_id: number | null = null;
    let touch_start_x = 0;
    let touch_start_y = 0;
    let samples: VelocitySample[] = [];

    function readAxis(event: PointerEvent): number {
      return axis === "x" ? event.clientX : event.clientY;
    }

    /** 记录某一时刻的坐标，用于松手时算瞬时速度。 */
    function trackVelocity(value: number): void {
      const now = performance.now();
      samples.push({ time: now, value });
      const cutoff = now - VELOCITY_WINDOW_MS;
      while (samples.length > 2 && samples[0].time < cutoff) {
        samples.shift();
      }
    }

    /** 近 100ms 的平均速度（px/ms）；读取时按当前时间过滤，避免拿手指停住前的旧速度。 */
    function readVelocity(): number {
      const now = performance.now();
      const cutoff = now - VELOCITY_WINDOW_MS;
      while (samples.length > 0 && samples[0].time < cutoff) {
        samples.shift();
      }
      if (samples.length < 2) {
        return 0;
      }
      const first = samples[0];
      const last = samples[samples.length - 1];
      const elapsed = last.time - first.time;
      return elapsed > 0 ? (last.value - first.value) / elapsed : 0;
    }

    function resetTracking(): void {
      cancelMoveFrame();
      tracking = false;
      accepted = false;
      touch_id = null;
      accum = 0;
      accum_cross = 0;
      samples = [];
      pointer_id = null;
    }

    function handlePointerDown(event: PointerEvent): void {
      // 只认主指针（忽略多指缩放）。
      if (!event.isPrimary) {
        return;
      }
      if (!latest.current.can_start(event)) {
        return;
      }
      tracking = true;
      accepted = false;
      start_main = readAxis(event);
      start_cross = axis === "x" ? event.clientY : event.clientX;
      accum = 0;
      accum_cross = 0;
      samples = [];
      pointer_id = event.pointerId;
      trackVelocity(start_main);
    }

    function handlePointerMove(event: PointerEvent): void {
      if (!tracking || event.pointerId !== pointer_id) {
        return;
      }
      if (!event.isPrimary) {
        // 多指介入：按取消处理，别留在半途。
        if (accepted) {
          latest.current.on_end(accum, readVelocity());
        }
        resetTracking();
        return;
      }

      // 直接取当前坐标减起手坐标：与速度采样同一坐标系，绝不漂移，
      // 也不受部分 WebView touch pointer 下 movementX/Y 为 0 或物理像素单位的影响。
      accum = readAxis(event) - start_main;
      accum_cross = (axis === "x" ? event.clientY : event.clientX) - start_cross;

      if (accepted) {
        trackVelocity(readAxis(event));
        scheduleMove(accum);
        if (event.cancelable) {
          event.preventDefault();
        }
        return;
      }

      // 竖向为主：用户在滚列表，让位。
      if (Math.abs(accum_cross) > VERTICAL_SLOP && Math.abs(accum_cross) > Math.abs(accum)) {
        resetTracking();
        return;
      }

      // 还没过横向阈值：继续攒，什么都不宣布。
      if (Math.abs(accum) < HORIZONTAL_SLOP) {
        return;
      }

      // 横向意图成立。允许反向时两个方向都接管；否则只认正向。
      const can_reverse = latest.current.allow_reverse?.() ?? false;
      if (!can_reverse && accum < 0) {
        resetTracking();
        return;
      }

      accepted = true;
      latest.current.on_start();
      // slop 期间攒下的位移补发一次，抽屉才不会「跳一下」才跟上。
      // 这里同步写：起手那一帧必须立刻可见，不能等下一帧。
      trackVelocity(readAxis(event));
      latest.current.on_move(accum);
      if (event.cancelable) {
        event.preventDefault();
      }
    }

    function handlePointerUp(event: PointerEvent): void {
      if (!tracking || event.pointerId !== pointer_id) {
        return;
      }
      if (accepted) {
        accum = readAxis(event) - start_main;
        cancelMoveFrame();
        // 先同步补齐最后一帧位移，松手判定用的 progress 不会比手指位置慢一帧。
        latest.current.on_move(accum);
        latest.current.on_end(accum, readVelocity());
      }
      resetTracking();
    }

    function handlePointerCancel(event: PointerEvent): void {
      if (!tracking || event.pointerId !== pointer_id) {
        return;
      }
      // 已经跟出去了却被系统收走：按当前位移与速度收尾，而不是无声归零。
      // pointercancel 的 clientX 可能不可靠，沿用最近一次 move 的 accum。
      if (accepted) {
        cancelMoveFrame();
        latest.current.on_move(accum);
        latest.current.on_end(accum, readVelocity());
      }
      resetTracking();
    }

    /**
     * 原生 touchmove 拦截：防止 Chromium 在 ~16px 触摸 slop 时把横滑当成页面平移
     * 并发 pointercancel 抢走手势（styles.css 的 touch-action: pan-y 在内部滚动容器
     * 上会按规范在滚动容器处截断交集，拦不住这件事）。
     *
     * 注意 touchmove 先于对应的 pointermove 派发，所以这里独立算 dx/dy；
     * 只有主轴位移已过 8px 且主轴占优（且方向允许）才 preventDefault：
     * - 点击/轻触（未过 8px）不拦截，按钮 click 完整保留；
     * - 纵向滚列表不拦截（竖向占优直接让位）。
     */
    function handleTouchStart(event: TouchEvent): void {
      if (!tracking || touch_id !== null) {
        return;
      }
      for (let index = 0; index < event.touches.length; index += 1) {
        const touch = event.touches.item(index);
        if (touch) {
          touch_id = touch.identifier;
          touch_start_x = touch.clientX;
          touch_start_y = touch.clientY;
          return;
        }
      }
    }

    function handleTouchMove(event: TouchEvent): void {
      if (!tracking || touch_id === null) {
        return;
      }
      let main_touch: Touch | null = null;
      for (let index = 0; index < event.touches.length; index += 1) {
        const touch = event.touches.item(index);
        if (touch && touch.identifier === touch_id) {
          main_touch = touch;
          break;
        }
      }
      if (!main_touch) {
        return;
      }
      const dx = main_touch.clientX - touch_start_x;
      const dy = main_touch.clientY - touch_start_y;
      const main = axis === "x" ? dx : dy;
      const cross = axis === "x" ? dy : dx;
      if (Math.abs(main) < HORIZONTAL_SLOP) {
        return;
      }
      if (Math.abs(cross) > VERTICAL_SLOP && Math.abs(cross) > Math.abs(main)) {
        return;
      }
      const can_reverse = accepted || (latest.current.allow_reverse?.() ?? false);
      if (!can_reverse && main < 0) {
        return;
      }
      if (event.cancelable) {
        event.preventDefault();
      }
    }

    // pointerdown 用 passive：按下阶段不 preventDefault。
    // pointermove 必须 passive: false —— 判定为拖拽后要阻止浏览器默认横滑。
    root.addEventListener("pointerdown", handlePointerDown as EventListener, {
      passive: true,
    });
    root.addEventListener("touchstart", handleTouchStart as EventListener, { passive: true });
    // 显式 passive: false，覆盖浏览器对 window/document 默认 passive 的策略。
    window.addEventListener("touchmove", handleTouchMove as EventListener, { passive: false });
    window.addEventListener("pointermove", handlePointerMove, { passive: false });
    window.addEventListener("pointerup", handlePointerUp);
    window.addEventListener("pointercancel", handlePointerCancel);

    return () => {
      root.removeEventListener("pointerdown", handlePointerDown as EventListener);
      root.removeEventListener("touchstart", handleTouchStart as EventListener);
      window.removeEventListener("touchmove", handleTouchMove as EventListener);
      window.removeEventListener("pointermove", handlePointerMove);
      window.removeEventListener("pointerup", handlePointerUp);
      window.removeEventListener("pointercancel", handlePointerCancel);
    };
  }, [enabled, axis, root_ref]);
}

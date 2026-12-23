import { useEffect, useRef } from "react";

const DEFAULT_DELAY_MS = 450;
const MOVE_CANCEL_PX = 10;

export interface LongPressPoint {
  x: number;
  y: number;
}

export interface UseLongPressOptions {
  on_long_press: (point: LongPressPoint) => void;
  disabled?: boolean;
  delay_ms?: number;
}

export interface LongPressHandlers {
  onPointerDown: (event: React.PointerEvent<HTMLElement>) => void;
  onPointerMove: (event: React.PointerEvent<HTMLElement>) => void;
  onPointerUp: () => void;
  onPointerCancel: () => void;
  onPointerLeave: () => void;
  onContextMenu: (event: React.MouseEvent<HTMLElement>) => void;
  /** 在按钮的 onClick 最前面调用：返回 true 表示本次松手刚触发过长按，应吞掉 click。 */
  consumeLongPressClick: () => boolean;
}

/**
 * 统一长按手势识别：
 * - 仅响应主指针按下，移动超过 10px（滚动列表等）立即取消；
 * - 触发长按后自动吞掉随后的那一次 click，避免同时误触点击选择；
 * - 屏蔽触控长按触发的系统上下文菜单。
 */
export function useLongPress({
  on_long_press,
  disabled = false,
  delay_ms = DEFAULT_DELAY_MS,
}: UseLongPressOptions): LongPressHandlers {
  const timer_ref = useRef<number | null>(null);
  const start_ref = useRef<{ x: number; y: number } | null>(null);
  const triggered_ref = useRef(false);
  const callback_ref = useRef(on_long_press);
  callback_ref.current = on_long_press;

  function clearTimer(): void {
    if (timer_ref.current !== null) {
      window.clearTimeout(timer_ref.current);
      timer_ref.current = null;
    }
    start_ref.current = null;
  }

  useEffect(() => clearTimer, []);

  return {
    onPointerDown: (event) => {
      triggered_ref.current = false;
      if (disabled) {
        return;
      }
      if (event.pointerType === "mouse" && event.button !== 0) {
        return;
      }
      clearTimer();
      const point: LongPressPoint = { x: event.clientX, y: event.clientY };
      start_ref.current = point;
      timer_ref.current = window.setTimeout(() => {
        timer_ref.current = null;
        start_ref.current = null;
        triggered_ref.current = true;
        callback_ref.current(point);
      }, delay_ms);
    },
    onPointerMove: (event) => {
      const start = start_ref.current;
      if (!start || timer_ref.current === null) {
        return;
      }
      if (
        Math.abs(event.clientX - start.x) > MOVE_CANCEL_PX ||
        Math.abs(event.clientY - start.y) > MOVE_CANCEL_PX
      ) {
        clearTimer();
      }
    },
    onPointerUp: clearTimer,
    onPointerCancel: clearTimer,
    onPointerLeave: clearTimer,
    onContextMenu: (event) => {
      if (!disabled && (timer_ref.current !== null || triggered_ref.current)) {
        event.preventDefault();
      }
    },
    consumeLongPressClick: () => {
      if (triggered_ref.current) {
        triggered_ref.current = false;
        return true;
      }
      return false;
    },
  };
}

/**
 * 文档级指针跟踪：把「按下」留在触发元素上，把「移动 / 离开 / 抬起」挂到 document。
 *
 * 用于所有跟随手指 / 指针的交互（底栏胶囊搓选、点光源跟随）：
 * - 指针移出整个窗口（坐标越界、pointerleave 且无 relatedTarget、窗口失焦、页面隐藏）
 *   会在下一帧自动结束会话并标记 `inside_window = false`，交由调用方走 onleave 收尾；
 * - 不在元素上调用 pointer capture，避免不同交互抢占捕获；
 * - 所有监听器在结束或卸载时统一注销，静置时零常驻开销。
 */

export interface DocumentPointerCallbacks {
  /** 指针仍在窗口内移动时回调视口坐标。 */
  on_move: (x: number, y: number) => void;
  /** 会话结束：inside_window=false 表示移出整个窗口 / 取消 / 失焦，应走 onleave 语义。 */
  on_end: (x: number, y: number, inside_window: boolean) => void;
}

export interface DocumentPointerTracking {
  detach: () => void;
}

/** 视口坐标是否已经离开整个窗口（含窗口外边缘）。 */
export function isPointOutsideViewport(x: number, y: number): boolean {
  if (typeof window === "undefined") {
    return false;
  }
  return x < 0 || y < 0 || x > window.innerWidth || y > window.innerHeight;
}

export function trackDocumentPointer(
  pointer_id: number,
  initial_x: number,
  initial_y: number,
  callbacks: DocumentPointerCallbacks,
): DocumentPointerTracking {
  if (typeof document === "undefined" || typeof window === "undefined") {
    callbacks.on_end(initial_x, initial_y, false);
    return { detach: () => {} };
  }

  let last_x = initial_x;
  let last_y = initial_y;
  let finished = false;

  function detach(): void {
    document.removeEventListener("pointermove", handle_move);
    document.removeEventListener("pointerup", handle_up);
    document.removeEventListener("pointercancel", handle_cancel);
    document.removeEventListener("pointerleave", handle_leave, true);
    window.removeEventListener("blur", handle_blur);
    document.removeEventListener("visibilitychange", handle_visibility);
  }

  function finish(x: number, y: number, inside_window: boolean): void {
    if (finished) {
      return;
    }
    finished = true;
    last_x = x;
    last_y = y;
    detach();
    callbacks.on_end(x, y, inside_window);
  }

  function handle_move(event: PointerEvent): void {
    if (event.pointerId !== pointer_id) {
      return;
    }
    if (isPointOutsideViewport(event.clientX, event.clientY)) {
      // 手指 / 指针越过窗口边界：自动 onleave，不再继续跟随。
      finish(event.clientX, event.clientY, false);
      return;
    }
    last_x = event.clientX;
    last_y = event.clientY;
    callbacks.on_move(event.clientX, event.clientY);
  }

  function handle_up(event: PointerEvent): void {
    if (event.pointerId !== pointer_id) {
      return;
    }
    const inside = !isPointOutsideViewport(event.clientX, event.clientY);
    finish(event.clientX, event.clientY, inside);
  }

  function handle_cancel(event: PointerEvent): void {
    if (event.pointerId !== pointer_id) {
      return;
    }
    finish(last_x, last_y, false);
  }

  function handle_leave(event: PointerEvent): void {
    if (event.pointerId !== pointer_id) {
      return;
    }
    // 从子元素移到另一个子元素时 relatedTarget 非空，不算离开窗口。
    if (event.relatedTarget !== null) {
      return;
    }
    finish(last_x, last_y, false);
  }

  function handle_blur(): void {
    finish(last_x, last_y, false);
  }

  function handle_visibility(): void {
    if (document.visibilityState === "hidden") {
      finish(last_x, last_y, false);
    }
  }

  document.addEventListener("pointermove", handle_move, { passive: true });
  document.addEventListener("pointerup", handle_up, { passive: true });
  document.addEventListener("pointercancel", handle_cancel, { passive: true });
  document.addEventListener("pointerleave", handle_leave, true);
  window.addEventListener("blur", handle_blur);
  document.addEventListener("visibilitychange", handle_visibility);

  return { detach };
}

import { useEffect, useRef } from "react";

/** 从屏幕左缘多少像素内起手才算「拉抽屉」；再靠里就是正常滚动/点按。 */
const EDGE_WIDTH = 24;
/** 判定为水平滑动而非垂直滚动的角度余量（px）。 */
const HORIZONTAL_SLOP = 12;
/** 松手时抽屉至少露出这个比例才吸附打开，否则回弹关闭。 */
const OPEN_THRESHOLD_RATIO = 0.4;
/** 快速轻扫（px/ms）时忽略位移阈值，直接按方向判定。 */
const FLING_VELOCITY = 0.4;

export interface UseEdgeSwipeDrawerOptions {
  /** 是否启用边缘滑动（只在窄屏、抽屉未打开、非设置页时为 true）。 */
  enabled: boolean;
  /** 抽屉真实宽度；用于计算吸附阈值。 */
  drawer_width: number;
  /** 拖拽过程中的实时位移（0..drawer_width），由调用方映射成 translateX。 */
  on_progress: (offset: number) => void;
  /** 松手后：true = 打开，false = 关闭。 */
  on_settle: (open: boolean) => void;
}

/**
 * 屏幕左缘右滑拉出侧边抽屉。
 *
 * 只在边缘 24px 内起手，避免和消息列表的横向操作、纵向滚动打架：
 * 起手后先判定主方向，纵向占优就立刻放弃，让页面正常滚动。
 * 拖拽期间跟手（调用方把 offset 写成 translateX），松手按位移比例或
 * 快速轻扫方向吸附——与原生抽屉的手感一致。
 *
 * 用 Pointer Events + `touch-action: pan-y`，手指开始横向拖动时浏览器不会
 * 把事件抢走；桌面鼠标拖拽同样可用（便于调试）。
 */
export function useEdgeSwipeDrawer({
  enabled,
  drawer_width,
  on_progress,
  on_settle,
}: UseEdgeSwipeDrawerOptions): void {
  // 回调放进 ref：订阅只建立一次，避免每次渲染重绑监听。
  const latest = useRef({ drawer_width, on_progress, on_settle });
  latest.current = { drawer_width, on_progress, on_settle };

  useEffect(() => {
    if (!enabled) {
      return;
    }

    let tracking = false;
    let decided = false;
    let start_x = 0;
    let start_y = 0;
    let start_time = 0;
    let last_offset = 0;

    function reset(): void {
      tracking = false;
      decided = false;
      last_offset = 0;
    }

    function handlePointerDown(event: PointerEvent): void {
      // 只认主指针（忽略多指缩放等）。
      if (!event.isPrimary || event.clientX > EDGE_WIDTH) {
        return;
      }
      tracking = true;
      decided = false;
      start_x = event.clientX;
      start_y = event.clientY;
      start_time = performance.now();
      last_offset = 0;
    }

    function handlePointerMove(event: PointerEvent): void {
      if (!tracking) {
        return;
      }
      const dx = event.clientX - start_x;
      const dy = event.clientY - start_y;

      if (!decided) {
        // 先看主方向：纵向更大说明用户在滚页面，交还控制权。
        if (Math.abs(dy) > Math.abs(dx) && Math.abs(dy) > HORIZONTAL_SLOP) {
          reset();
          return;
        }
        if (dx < HORIZONTAL_SLOP) {
          // 还没向右挪够，继续等。
          return;
        }
        decided = true;
      }

      if (dx <= 0) {
        latest.current.on_progress(0);
        last_offset = 0;
        return;
      }
      const width = latest.current.drawer_width;
      const offset = Math.min(dx, width);
      last_offset = offset;
      latest.current.on_progress(offset);
      // 阻止浏览器边滑边返回上一页（Android 手势导航）。
      if (event.cancelable) {
        event.preventDefault();
      }
    }

    function handlePointerUp(): void {
      if (!tracking) {
        return;
      }
      const was_decided = decided;
      const offset = last_offset;
      const elapsed = Math.max(performance.now() - start_time, 1);
      const velocity = offset / elapsed;
      reset();
      if (!was_decided) {
        return;
      }
      const width = latest.current.drawer_width;
      const should_open =
        offset >= width * OPEN_THRESHOLD_RATIO || velocity >= FLING_VELOCITY;
      latest.current.on_settle(should_open);
    }

    // passive: false —— 需要 preventDefault 阻止 Android 的「边缘返回」手势。
    window.addEventListener("pointerdown", handlePointerDown, { passive: true });
    window.addEventListener("pointermove", handlePointerMove, { passive: false });
    window.addEventListener("pointerup", handlePointerUp);
    window.addEventListener("pointercancel", reset);

    return () => {
      window.removeEventListener("pointerdown", handlePointerDown);
      window.removeEventListener("pointermove", handlePointerMove);
      window.removeEventListener("pointerup", handlePointerUp);
      window.removeEventListener("pointercancel", reset);
    };
  }, [enabled]);
}

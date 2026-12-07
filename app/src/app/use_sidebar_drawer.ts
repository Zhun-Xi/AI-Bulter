import { animate, useMotionValue, type MotionValue } from "motion/react";
import { useCallback, useEffect, useRef, useState } from "react";

/**
 * 抽屉吸附的弹簧参数：偏「快而不过冲」。
 *
 * 手势已经把抽屉带到目标附近，这里只补最后一段；过冲太多会显得飘。
 */
const SETTLE_SPRING = { type: "spring", stiffness: 420, damping: 42, mass: 0.9 } as const;

export interface SidebarDrawerController {
  /** 窄屏抽屉当前露出多少像素：0 = 完全关闭，width = 完全打开。 */
  progress: MotionValue<number>;
  /** 抽屉是否要留在 DOM 里（拖动、开合动画期间都为 true）。 */
  is_mounted: boolean;
  /** 手势跟手：由 useSwipeDrawer 的 on_progress 调用。 */
  follow: (offset: number) => void;
  /** 手势松手吸附：决定打开还是关闭，弹簧跑完后才提交状态。 */
  settle: (should_open: boolean) => void;
}

interface UseSidebarDrawerOptions {
  /** 抽屉宽度；用作 progress 的上界。 */
  width: number;
  is_open: boolean;
  open: () => void;
  close: () => void;
}

/**
 * 窄屏抽屉的开合编排。
 *
 * 单一数据源：`progress`（露出宽度）。手势、按钮、遮罩、返回键都只改它；
 * 抽屉位移与遮罩透明度都由它派生，不会出现「抽屉到位了、遮罩还半透明」。
 *
 * 打开状态（store 里的 is_sidebar_overlay_open）是权威数据：
 * 任何入口把 is_open 置真，这里负责从当前位置补动画到 width；置假则滑回 0 再卸载。
 * 手势方向额外说明：settle 在动画结束后才提交 store，避免中途 is_open 抖动。
 */
export function useSidebarDrawer({
  width,
  is_open,
  open,
  close,
}: UseSidebarDrawerOptions): SidebarDrawerController {
  const progress = useMotionValue(0);
  const [is_mounted, setMounted] = useState(false);
  const animation_ref = useRef<{ stop: () => void } | null>(null);
  /** 动画回调是闭包，不能读渲染期的 props；统一走 ref。 */
  const latest = useRef({ width, open, close, is_open });
  latest.current = { width, open, close, is_open };
  /** 手势吸附正在进行时的目标状态；避免 effect 重复接管。 */
  const settle_target_ref = useRef<boolean | null>(null);

  const stopAnimation = useCallback(() => {
    animation_ref.current?.stop();
    animation_ref.current = null;
  }, []);

  const follow = useCallback(
    (offset: number) => {
      stopAnimation();
      settle_target_ref.current = null;
      // 位移归零（取消手势的复位）时不要再挂载，否则会留下一个透明空壳。
      if (offset <= 0) {
        progress.set(0);
        if (!latest.current.is_open) {
          setMounted(false);
        }
        return;
      }
      setMounted(true);
      progress.set(offset);
    },
    [progress, stopAnimation],
  );

  const settle = useCallback(
    (should_open: boolean) => {
      stopAnimation();
      // 手势已经定了结论，记下来让 is_open 的 effect 不要重复播动画。
      settle_target_ref.current = should_open;
      const target = should_open ? latest.current.width : 0;
      const controls = animate(progress, target, SETTLE_SPRING);
      animation_ref.current = controls;
      void controls.then(() => {
        animation_ref.current = null;
        if (should_open) {
          latest.current.open();
          return;
        }
        latest.current.close();
        settle_target_ref.current = null;
        setMounted(false);
      });
    },
    [progress, stopAnimation],
  );

  // 打开状态是权威：任何入口（汉堡按钮、中屏展开、路由）改它，这里补动画。
  useEffect(() => {
    if (is_open) {
      setMounted(true);
      // 手势刚吸附到打开位，或者已经是全开：不需要再动。
      if (settle_target_ref.current === true || progress.get() >= width - 1) {
        settle_target_ref.current = null;
        return;
      }
      stopAnimation();
      const controls = animate(progress, width, SETTLE_SPRING);
      animation_ref.current = controls;
      void controls.then(() => {
        animation_ref.current = null;
      });
      return;
    }

    // 关闭：手势吸附到关闭位时已经处理过，不再重复。
    if (settle_target_ref.current === false) {
      return;
    }
    if (progress.get() <= 0) {
      setMounted(false);
      return;
    }
    stopAnimation();
    const controls = animate(progress, 0, SETTLE_SPRING);
    animation_ref.current = controls;
    void controls.then(() => {
      animation_ref.current = null;
      setMounted(false);
    });
  }, [is_open, width, progress, stopAnimation]);

  // 组件卸载时别把动画留在后台。
  useEffect(() => stopAnimation, [stopAnimation]);

  return { progress, is_mounted, follow, settle };
}

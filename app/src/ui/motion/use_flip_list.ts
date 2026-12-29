import { useLayoutEffect, useRef } from "react";
import { EASE_OUT, DURATION_QUICK } from "./curves";
import { prefersReducedMotion } from "./reduced_motion";

/** 列表行统一带上的标记：FLIP 靠它定位每个参与动画的子节点。 */
export const FLIP_ITEM_ATTRIBUTE = "data-flip-key";

interface Rect {
  top: number;
  left: number;
}

/**
 * 元素当前是否真实可见（不在 visibility:hidden 的抽屉里、也不在收起的 Collapse 内）。
 * 不可见时不播合成 transform 动画，避免在隐藏容器里提升子层导致重绘空白。
 */
function isElementRendered(element: HTMLElement): boolean {
  if (element.closest("[inert], [aria-hidden='true']")) {
    return false;
  }
  if (typeof element.checkVisibility === "function") {
    return element.checkVisibility({ visibilityProperty: true, opacityProperty: true });
  }
  return element.getClientRects().length > 0 && getComputedStyle(element).visibility !== "hidden";
}

/**
 * 列表增删排序的 FLIP 过渡。
 *
 * 先记下每个子节点的位置，DOM 更新后量新位置，差值作为起点反做一次变换再放开，
 * 于是「原本在哪、现在在哪」之间的位移由动画补上。移除的节点由调用方自己处理
 * （FLIP 只能管还在树里的节点）。
 *
 * **消息列表不要用**：流式期间内容高度持续变化，会和贴底滚动抢时序。
 */
export function useFlipList<T extends HTMLElement = HTMLDivElement>(
  dependencies: readonly unknown[],
  duration: number = DURATION_QUICK,
) {
  const container_ref = useRef<T | null>(null);
  const previous_ref = useRef<Map<string, Rect>>(new Map());
  const running_ref = useRef<Map<string, Animation>>(new Map());

  useLayoutEffect(() => {
    const container = container_ref.current;
    if (!container) {
      return;
    }

    const running = running_ref.current;
    const items = Array.from(
      container.querySelectorAll<HTMLElement>(`[${FLIP_ITEM_ATTRIBUTE}]`),
    );

    // 面板隐藏（如抽屉收起期间后台刷新列表）或列表在收起的分组里：不做动画，
    // 同时取消还在跑的旧动画并清空历史位置，等重新可见时从当前位置直接展示。
    const reduce_motion = prefersReducedMotion();
    if (reduce_motion || items.some((item) => !isElementRendered(item))) {
      for (const animation of running.values()) {
        animation.cancel();
      }
      running.clear();
      previous_ref.current = new Map();
      return;
    }

    const previous = previous_ref.current;
    const next = new Map<string, Rect>();
    for (const item of items) {
      const key = item.getAttribute(FLIP_ITEM_ATTRIBUTE);
      if (key) {
        next.set(key, { top: item.offsetTop, left: item.offsetLeft });
      }
    }

    for (const item of items) {
      const key = item.getAttribute(FLIP_ITEM_ATTRIBUTE);
      const before = key ? previous.get(key) : undefined;
      if (!key || !before) {
        continue;
      }
      const after = next.get(key);
      if (!after) {
        continue;
      }
      const delta_x = before.left - after.left;
      const delta_y = before.top - after.top;

      // 同一行上若有上一次未播完的 FLIP 动画，先取消再重起，杜绝多动画叠加锁层。
      running.get(key)?.cancel();
      running.delete(key);

      if (delta_x === 0 && delta_y === 0) {
        continue;
      }

      const animation = item.animate(
        [
          { transform: `translate(${delta_x}px, ${delta_y}px)` },
          { transform: "translate(0, 0)" },
        ],
        { duration, easing: EASE_OUT },
      );
      running.set(key, animation);
      void animation.finished.then(
        () => {
          if (running.get(key) === animation) {
            running.delete(key);
          }
        },
        () => {
          // 被新动画或隐藏分支主动 cancel 时静默忽略。
        },
      );
    }

    previous_ref.current = next;
    // 依赖由调用方显式给出：只有列表内容真的变了才重新测量。
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [...dependencies, duration]);

  // 卸载时取消所有未完成的动画，避免组件已不在树上还留着合成层动画。
  useLayoutEffect(
    () => () => {
      for (const animation of running_ref.current.values()) {
        animation.cancel();
      }
      running_ref.current.clear();
    },
    [],
  );

  return container_ref;
}

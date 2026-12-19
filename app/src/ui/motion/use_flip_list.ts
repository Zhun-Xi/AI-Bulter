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

  useLayoutEffect(() => {
    const container = container_ref.current;
    if (!container) {
      return;
    }
    const previous = previous_ref.current;
    const items = Array.from(
      container.querySelectorAll<HTMLElement>(`[${FLIP_ITEM_ATTRIBUTE}]`),
    );
    const next = new Map<string, Rect>();
    for (const item of items) {
      const key = item.getAttribute(FLIP_ITEM_ATTRIBUTE);
      if (key) {
        next.set(key, { top: item.offsetTop, left: item.offsetLeft });
      }
    }

    const reduce_motion = prefersReducedMotion();
    if (!reduce_motion) {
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
        if (delta_x === 0 && delta_y === 0) {
          continue;
        }
        item.animate(
          [
            { transform: `translate(${delta_x}px, ${delta_y}px)` },
            { transform: "translate(0, 0)" },
          ],
          { duration, easing: EASE_OUT },
        );
      }
    }
    previous_ref.current = next;
    // 依赖由调用方显式给出：只有列表内容真的变了才重新测量。
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [...dependencies, duration]);

  return container_ref;
}

import { useCallback, useEffect, useRef } from "react";
import { useAppStore } from "@/stores/app_store";
import { settleDuration, velocityMatchedEasing } from "@/ui/motion/curves";
import { prefersReducedMotion } from "@/ui/motion/reduced_motion";

/**
 * 侧边抽屉的开合控制器。
 *
 * 与旧实现的关键差别：**抽屉永远挂载**，只在屏外待命。
 * 旧实现靠 React state 控制挂载，拖动第一帧要先渲染一次 DOM 再动，
 * 手感上就是「慢半拍」；这里拖动与收尾全程只写 `style.transform`，
 * 拖动期间一个渲染都不触发。
 *
 * 面板位移与遮罩不透明度始终同源，不会出现「面板到位了、遮罩还半透明」。
 */
export interface SessionDrawerController {
  /** 面板元素：位移写在它身上。 */
  panel_ref: React.RefObject<HTMLDivElement | null>;
  /** 遮罩元素：不透明度写在它身上。 */
  mask_ref: React.RefObject<HTMLDivElement | null>;
  /** 手势跟手：写样式，不渲染。 */
  follow: (offset: number) => void;
  /** 手势松手：按结论收尾。 */
  settle: (should_open: boolean, offset: number, velocity: number) => void;
}

export function useSessionDrawer(width: number): SessionDrawerController {
  const panel_ref = useRef<HTMLDivElement | null>(null);
  const mask_ref = useRef<HTMLDivElement | null>(null);
  const is_open = useAppStore((state) => state.is_session_drawer_open);
  const offset_ref = useRef(0);
  const width_ref = useRef(width);
  width_ref.current = width;
  const animation_ref = useRef<Animation | null>(null);
  const is_open_ref = useRef(is_open);
  is_open_ref.current = is_open;

  const write = useCallback((offset: number): void => {
    offset_ref.current = offset;
    const panel = panel_ref.current;
    if (panel) {
      panel.style.transform = `translate3d(${offset - width_ref.current}px, 0, 0)`;
      // 完全收起时不可见也不拦截指针，避免屏外面板挡到页面点击。
      panel.style.visibility = offset <= 0 ? "hidden" : "visible";
    }
    const mask = mask_ref.current;
    if (mask) {
      const progress = width_ref.current > 0 ? offset / width_ref.current : 0;
      mask.style.opacity = String(progress);
      mask.style.visibility = offset <= 0 ? "hidden" : "visible";
    }
  }, []);

  const animateTo = useCallback(
    (target_offset: number, velocity: number): void => {
      const panel = panel_ref.current;
      if (!panel) {
        return;
      }
      animation_ref.current?.cancel();
      animation_ref.current = null;
      const from = offset_ref.current;
      const distance = Math.abs(target_offset - from);
      if (prefersReducedMotion() || distance < 1) {
        write(target_offset);
        return;
      }
      const duration = settleDuration(distance, velocity);
      const easing = velocityMatchedEasing((velocity * duration) / Math.max(distance, 1));
      const panel_animation = panel.animate(
        [
          { transform: `translate3d(${from - width_ref.current}px, 0, 0)` },
          { transform: `translate3d(${target_offset - width_ref.current}px, 0, 0)` },
        ],
        { duration, easing, fill: "both" },
      );
      const mask = mask_ref.current;
      const mask_animation = mask
        ? mask.animate(
            [
              { opacity: from / width_ref.current },
              { opacity: target_offset / width_ref.current },
            ],
            { duration, easing: "linear", fill: "both" },
          )
        : null;
      animation_ref.current = panel_animation;
      void panel_animation.finished.then(
        () => {
          if (animation_ref.current !== panel_animation) {
            return;
          }
          animation_ref.current = null;
          mask_animation?.cancel();
          write(target_offset);
        },
        () => {
          mask_animation?.cancel();
        },
      );
    },
    [write],
  );

  const follow = useCallback(
    (offset: number): void => {
      animation_ref.current?.cancel();
      animation_ref.current = null;
      write(offset);
    },
    [write],
  );

  const settle = useCallback(
    (should_open: boolean, offset: number, velocity: number): void => {
      write(offset);
      animateTo(should_open ? width_ref.current : 0, velocity);
      // 状态立刻提交：遮罩的点击热区与返回键登记不必等动画结束。
      // 动画中途被打断时由 follow/animateTo 重头接手，不会留下半开状态。
      if (should_open) {
        useAppStore.getState().openSessionDrawer();
      } else {
        useAppStore.getState().closeSessionDrawer();
      }
    },
    [animateTo, write],
  );

  // 权威状态变化（顶栏按钮、返回键、遮罩、换页）：把画面补到对应位置。
  useEffect(() => {
    animateTo(is_open ? width : 0, 0);
  }, [is_open, width, animateTo]);

  // 宽度变化（窗口缩放、旋转）后把面板对齐到当前状态。
  useEffect(() => {
    write(is_open_ref.current ? width : 0);
  }, [width, write]);

  // 组件卸载时别把动画留在后台。
  useEffect(
    () => () => {
      animation_ref.current?.cancel();
    },
    [],
  );

  return { panel_ref, mask_ref, follow, settle };
}

import { useCallback, useEffect, useRef, useState } from "react";
import { useAppStore } from "@/stores/app_store";
import { prefersReducedMotion } from "@/ui/motion/reduced_motion";
import {
  GLIDE_CLOSE_MS,
  GLIDE_EASING,
  GLIDE_OPEN_MS,
  MIN_FLING_VELOCITY,
  OPEN_THRESHOLD_RATIO,
  SETTLE_SPRING,
  sampleSpring,
} from "@/ui/motion/spring";

/**
 * 面板在完全收起时还要往左退出的额外像素。
 *
 * 对齐 DSH Go 的 `(progress - 1) * (width + 24)`：多出的 24px 是「初始松弛」，
 * 让面板从屏幕外一点点开始进，指头动的前几像素就能看到边缘，手感更跟。
 */
const EDGE_SLACK_PX = 24;

/** 遮罩最深的不透明度；与 DSH Go 浅色主题的 `scrim @ 0.32` 一致。 */
const SCRIM_MAX_OPACITY = 0.32;

/** 下层内容跟随抽屉右移的比例；对齐 DSH Go `_SideParallax` 的 0.14。 */
const PARALLAX_SHARE = 0.14;

/**
 * 侧边抽屉的开合控制器。
 *
 * 布局参考 DSH Go（Flutter）的 `home_shell.dart` + `drawer_drag.dart`：
 *
 * - **单一归一化进度** `progress ∈ [0,1]`：面板位移、遮罩不透明度、跟手增量
 *   全部只认这一个量，彼此永不脱节。
 * - **双向跟手**：抽屉开着时左滑能推回，关着时右滑能拉开。旧实现「已开就放弃
 *   跟手」会让用户觉得这只手突然不管用了。
 * - **松手先看速度**：超过最小甩动速度就按方向直接去终点，中间用**弹簧**收尾
 *   （带落点过冲，这是「丝滑」的关键）；速度不够才按「拉过一半没有」判定。
 * - **全程只写样式**：拖动期间零 React 渲染，动画走 WAAPI 采样关键帧。
 * - **内容惰性挂载**：首次打开前不渲染会话列表（每行都订阅 store，
 *   提前挂上会把「点按钮」变成一次长渲染）。
 */
export interface SessionDrawerController {
  /** 面板元素：位移写在它身上。 */
  panel_ref: React.RefObject<HTMLDivElement | null>;
  /** 遮罩元素：不透明度写在它身上。 */
  mask_ref: React.RefObject<HTMLDivElement | null>;
  /** 下层内容：抽屉拉开时右移一点，产生纵深感。 */
  content_ref: React.RefObject<HTMLDivElement | null>;
  /** 当前进度 0–1；拖动跟手时读写它。 */
  progress_ref: React.MutableRefObject<number>;
  /** 面板内容是否该真正渲染（首次打开后置真并保持）。 */
  is_content_mounted: boolean;
  /** 手势开始：停掉在跑的动画，并从当前进度继续。 */
  begin: () => void;
  /** 手势跟手：传入相对起点的像素位移，内部换算成进度。 */
  follow: (delta_px: number) => void;
  /** 手势结束：带速度（px/ms，向右为正）决定去留。 */
  end: (velocity: number) => void;
  /**
   * 按钮/遮罩开合：**当场启动动画**，不等 React 走一遍渲染。
   *
   * 走 store 的话链路是「点击 → setState → 渲染 → effect → 动画启动」，
   * 实测要 70ms 才动起来，用户感知就是「点了没反应，过一下才滑」。
   */
  open: () => void;
  close: () => void;
}

export function useSessionDrawer(width: number): SessionDrawerController {
  const panel_ref = useRef<HTMLDivElement | null>(null);
  const mask_ref = useRef<HTMLDivElement | null>(null);
  const content_ref = useRef<HTMLDivElement | null>(null);
  const is_open = useAppStore((state) => state.is_session_drawer_open);
  const [is_content_mounted, setContentMounted] = useState(false);

  /** 归一化进度：0 完全收起，1 完全打开。 */
  const progress_ref = useRef(0);
  const width_ref = useRef(width);
  width_ref.current = width;
  const animation_ref = useRef<Animation | null>(null);
  /** 手势起手时的进度，用于把像素位移换算成进度增量。 */
  const gesture_start_ref = useRef(0);
  const is_open_ref = useRef(is_open);
  is_open_ref.current = is_open;
  /** 上一次提交给 store 的开合结论，避免每帧都写 store。 */
  const committed_ref = useRef(is_open);

  /** 把进度写成样式。这是唯一的绘制入口。 */
  const paint = useCallback((progress: number): void => {
    progress_ref.current = progress;
    const panel = panel_ref.current;
    if (panel) {
      panel.style.transform = `translate3d(${(progress - 1) * (width_ref.current + EDGE_SLACK_PX)}px, 0, 0)`;
      // 完全收起时不可见也不拦截指针，避免屏外面板挡到页面点击。
      panel.style.visibility = progress <= 0 ? "hidden" : "visible";
    }
    const mask = mask_ref.current;
    if (mask) {
      mask.style.opacity = String(progress * SCRIM_MAX_OPACITY);
      mask.style.visibility = progress <= 0 ? "hidden" : "visible";
    }
    const content = content_ref.current;
    if (content) {
      const shift = progress * PARALLAX_SHARE * width_ref.current;
      content.style.transform = shift === 0 ? "" : `translate3d(${shift}px, 0, 0)`;
    }
  }, []);

  /**
   * 播到目标进度。
   *
   * `velocity` 是像素/毫秒（向右为正）：
   * - 有速度（甩动松手）→ 弹簧收尾，带落点过冲；
   * - 没速度（点按钮/点遮罩）→ DSH Go 的 glide 补间，开 340ms、关 240ms。
   */
  const animateTo = useCallback(
    (target: number, velocity: number): void => {
      const panel = panel_ref.current;
      if (!panel) {
        return;
      }
      animation_ref.current?.cancel();
      animation_ref.current = null;

      const from = progress_ref.current;
      const distance = target - from;
      if (Math.abs(distance) < 0.001) {
        paint(target);
        return;
      }
      if (prefersReducedMotion()) {
        paint(target);
        return;
      }

      const width_px = width_ref.current || 1;
      const travel_px = width_px + EDGE_SLACK_PX;
      const has_velocity = Math.abs(velocity) >= MIN_FLING_VELOCITY;

      let duration: number;
      let frames: { offset: number; value: number }[];
      let easing: string;

      if (has_velocity) {
        // 甩动：速度换算成「进度/秒」再交给弹簧。
        const progress_velocity = (velocity * 1000) / width_px;
        const sampled = sampleSpring(distance, {
          ...SETTLE_SPRING,
          velocity: progress_velocity * Math.sign(distance),
        });
        duration = sampled.duration;
        frames = sampled.frames;
        easing = "linear";
      } else {
        // 点击开合：走 glide 补间，与 DSH Go 的时长/曲线一致。
        duration = target > from ? GLIDE_OPEN_MS : GLIDE_CLOSE_MS;
        easing = GLIDE_EASING;
        frames = [
          { offset: 0, value: 0 },
          { offset: 1, value: 1 },
        ];
      }

      // 关键帧只驱动进度本身；面板位移与遮罩透明度在每一帧里由它算出来。
      const animation = panel.animate(
        frames.map((frame) => ({
          offset: frame.offset,
          transform: `translate3d(${(from + distance * frame.value - 1) * travel_px}px, 0, 0)`,
        })),
        { duration, easing, fill: "both" },
      );

      const mask = mask_ref.current;
      const content = content_ref.current;
      const content_animation = content
        ? content.animate(
            frames.map((frame) => ({
              offset: frame.offset,
              transform: `translate3d(${
                Math.max(0, Math.min(1, from + distance * frame.value)) *
                PARALLAX_SHARE *
                width_px
              }px, 0, 0)`,
            })),
            { duration, easing, fill: "both" },
          )
        : null;

      const mask_animation = mask
        ? mask.animate(
            frames.map((frame) => ({
              offset: frame.offset,
              opacity: String(
                Math.max(0, Math.min(1, from + distance * frame.value)) * SCRIM_MAX_OPACITY,
              ),
            })),
            { duration, easing, fill: "both" },
          )
        : null;

      animation_ref.current = animation;
      void animation.finished.then(
        () => {
          if (animation_ref.current !== animation) {
            return;
          }
          animation_ref.current = null;
          mask_animation?.cancel();
          content_animation?.cancel();
          paint(target);
          // 面板已停稳再挂列表：滑动过程完全不付渲染成本，
          // 首次打开也不会在起步那一帧卡一下。
          if (target >= 1) {
            setContentMounted(true);
          }
        },
        () => {
          mask_animation?.cancel();
          content_animation?.cancel();
        },
      );
    },
    [paint],
  );

  const begin = useCallback((): void => {
    animation_ref.current?.cancel();
    animation_ref.current = null;
    gesture_start_ref.current = progress_ref.current;
    // 起手就挂列表：拖到一半要能看到内容（DSH Go 是始终挂载的）。
    // 这一步发生在方向判定刚通过时，样式还没开始连续写，
    // 渲染与后续跟手并行，不会拖慢起手那一帧。
    setContentMounted(true);
  }, []);

  const follow = useCallback(
    (delta_px: number): void => {
      const width_px = width_ref.current || 1;
      const next = Math.max(
        0,
        Math.min(1, gesture_start_ref.current + delta_px / width_px),
      );
      paint(next);
    },
    [paint],
  );

  const end = useCallback(
    (velocity: number): void => {
      const current = progress_ref.current;
      const width_px = width_ref.current || 1;
      // 速度按宽度归一化后与进度同量纲，方便和阈值比较。
      const progress_velocity = velocity / width_px;

      let should_open: boolean;
      if (Math.abs(progress_velocity) >= MIN_FLING_VELOCITY) {
        // 甩得够快：方向说了算，不看当前拉到哪。
        should_open = progress_velocity > 0;
      } else {
        // 慢慢拖到位再松手：按过没过一半判定（对齐 DSH Go 的 0.5）。
        should_open = current >= OPEN_THRESHOLD_RATIO;
      }

      animateTo(should_open ? 1 : 0, velocity);
      // 状态提交给 store：遮罩热区、返回键登记、无障碍都要知道。
      if (committed_ref.current !== should_open) {
        committed_ref.current = should_open;
        if (should_open) {
          useAppStore.getState().openSessionDrawer();
        } else {
          useAppStore.getState().closeSessionDrawer();
        }
      }
    },
    [animateTo],
  );

  /**
   * 立即开合：先起动画，再把状态同步给 store。
   *
   * `committed_ref` 先写上，随后 effect 会发现「目标一致」而跳过重复动画。
   */
  const open = useCallback((): void => {
    committed_ref.current = true;
    setContentMounted(true);
    animateTo(1, 0);
    // 只写状态、不回写 actions：store 的 openSessionDrawer 已经会调到 actions.open，
    // 在这里再调一次就成死循环（open → openSessionDrawer → actions.open → …）。
    if (!useAppStore.getState().is_session_drawer_open) {
      useAppStore.setState({ is_session_drawer_open: true });
    }
  }, [animateTo]);

  const close = useCallback((): void => {
    committed_ref.current = false;
    animateTo(0, 0);
    if (useAppStore.getState().is_session_drawer_open) {
      useAppStore.setState({ is_session_drawer_open: false });
    }
  }, [animateTo]);

  // 权威状态变化（返回键、换页、断点切换）：把画面补到对应位置。
  // 按钮与遮罩走 open()/close() 直接起动画，走到这里时目标已一致，effect 不重复播。
  useEffect(() => {
    committed_ref.current = is_open;
    if (is_open) {
      // 列表要和面板一起出现：等动画结束再挂会看到滑到一半的空白面板。
      setContentMounted(true);
    }
    // 按钮/遮罩已经用 open()/close() 直接起过动画，这里只处理「被其他来源改了状态」
    // （返回键、换页、断点切换）。目标与当前进度一致时 animateTo 内部会直接返回。
    animateTo(is_open ? 1 : 0, 0);
  }, [is_open, animateTo]);

  // 宽度变化（窗口缩放、旋转）后重新按当前进度对齐。
  useEffect(() => {
    paint(progress_ref.current);
  }, [width, paint]);

  // 组件卸载时别把动画留在后台。
  useEffect(
    () => () => {
      animation_ref.current?.cancel();
    },
    [],
  );

  return {
    panel_ref,
    mask_ref,
    content_ref,
    progress_ref,
    is_content_mounted,
    begin,
    follow,
    end,
    open,
    close,
  };
}

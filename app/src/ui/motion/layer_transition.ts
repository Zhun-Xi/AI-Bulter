/**
 * 上一层 / 下一层（全部历史 ↔ 主动服务）切层动画的纯函数规划。
 *
 * 设计原则（同轴视差 + 错峰交叉淡化）：
 * - 历史在上方、主动服务在下方，两层永远朝同一个垂直方向运动；
 * - 退场层从当前位置继续同向多走一段并淡出，不原地消失、不整块飞出屏幕；
 * - 入场层从同方向很近的位置（64px）落位并淡入，绝不从 ±100% 整屏外飞入造成首帧空屏；
 * - 入场透明度延迟 40ms 起步，避免两页文字同位置重叠出双影；退场透明度用强 ease-out
 *   快速收掉，任何一帧画面里都有足够的内容密度，不露空壁纸闪白；
 * - 手势快甩时把松手速度换算成起步斜率，第一帧速度接上手速，无「先愣一下再动」的折点。
 */

import {
  DURATION_INSTANT,
  DURATION_QUICK,
  DURATION_SMOOTH,
  EASE_OUT,
  settleDuration,
  velocityMatchedEasing,
} from "./curves.ts";

export type LayerTransitionDirection = "to_history" | "to_home";
export type LayerTransitionTrigger = "gesture" | "wheel" | "button";

export const LAYER_TRANSITION = {
  /** 入场层同向起步偏移（px）：方向感足够，又不会从远处飞冲进来。 */
  enter_offset_px: 64,
  /** 退场层在现有位移之外额外同向漂移的距离（px）：大于入场位移，两层间距越拉越开不交叉。 */
  exit_travel_px: 96,
  /** 入场透明度延迟（ms）：0 延迟让松手第一帧就开始响应。 */
  enter_opacity_delay_ms: 0,
  /** 入场透明度时长（ms）：取 DURATION_QUICK。 */
  enter_opacity_ms: DURATION_QUICK,
  /**
   * 退场透明度时长（ms）。
   * 与入场同用 EASE_OUT 且零延迟：经数值校验，露底率 (1-ex)(1-en) 峰值约 23%，
   * 重影率 ex*en 峰值约 27%，不会出现「退场掉太快、入场还没起」的空屏闪白低谷。
   */
  exit_opacity_ms: 200,
  /** 视为「快甩」的最低释放速度（px/ms）：低于此值按静止起步处理，避免慢松手突然加速。 */
  flick_min_velocity_px_ms: 0.3,
  /** 快甩位移时长下限 / 上限（ms）。 */
  flick_min_ms: 200,
  flick_max_ms: 280,
  /** 减少动态效果：纯透明度淡入淡出，不做任何位移。 */
  reduced_opacity_ms: DURATION_INSTANT,
  reduced_enter_delay_ms: 20,
} as const;

export interface LayerTransitionInput {
  direction: LayerTransitionDirection;
  trigger: LayerTransitionTrigger;
  /** 提交瞬间当前层已被拉出的位移大小（非负 px）。 */
  offset_px: number;
  /** 朝切层运动方向的释放速度（非负 px/ms）。 */
  velocity_px_ms: number;
  reduced_motion: boolean;
  /** 从当前会话视图「向上推」进入历史：退场层继续向上漂移，而非向下回缩。 */
  push_up_to_history?: boolean;
}

export interface LayerMotionTrack {
  from_y_px: number;
  to_y_px: number;
  from_opacity: number;
  to_opacity: number;
  /** 0 表示不做位移动画（仅透明度过渡）。 */
  transform_duration_ms: number;
  transform_easing: string;
  opacity_duration_ms: number;
  opacity_delay_ms: number;
  opacity_easing: string;
}

export interface LayerTransitionPlan {
  direction: LayerTransitionDirection;
  /** 整体运动方向符号：进历史向下（+1），回首页向上（-1）。 */
  sign: 1 | -1;
  enter: LayerMotionTrack;
  exit: LayerMotionTrack;
  /** 退场层可安全卸载、入场层可 cancel 掉 WAAPI fill 的总时长（ms）。 */
  total_duration_ms: number;
}

function clamp(value: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, value));
}

function non_negative(value: number): number {
  return Number.isFinite(value) && value > 0 ? value : 0;
}

export function plan_layer_transition(input: LayerTransitionInput): LayerTransitionPlan {
  const sign: 1 | -1 = input.direction === "to_history" ? 1 : -1;

  if (input.reduced_motion) {
    const total =
      LAYER_TRANSITION.reduced_enter_delay_ms + LAYER_TRANSITION.reduced_opacity_ms;
    return {
      direction: input.direction,
      sign,
      enter: {
        from_y_px: 0,
        to_y_px: 0,
        from_opacity: 0,
        to_opacity: 1,
        transform_duration_ms: 0,
        transform_easing: EASE_OUT,
        opacity_duration_ms: LAYER_TRANSITION.reduced_opacity_ms,
        opacity_delay_ms: LAYER_TRANSITION.reduced_enter_delay_ms,
        opacity_easing: EASE_OUT,
      },
      exit: {
        from_y_px: 0,
        to_y_px: 0,
        from_opacity: 1,
        to_opacity: 0,
        transform_duration_ms: 0,
        transform_easing: EASE_OUT,
        opacity_duration_ms: LAYER_TRANSITION.reduced_opacity_ms,
        opacity_delay_ms: 0,
        opacity_easing: EASE_OUT,
      },
      total_duration_ms: total,
    };
  }

  const offset_px = non_negative(input.offset_px);
  const velocity_px_ms = non_negative(input.velocity_px_ms);
  const is_flick =
    input.trigger === "gesture" &&
    velocity_px_ms >= LAYER_TRANSITION.flick_min_velocity_px_ms;

  let transform_duration_ms: number = DURATION_SMOOTH;
  let transform_easing: string = EASE_OUT;

  if (is_flick) {
    const duration = settleDuration(
      LAYER_TRANSITION.enter_offset_px + offset_px * 0.5,
      velocity_px_ms,
    );
    transform_duration_ms = clamp(
      duration,
      LAYER_TRANSITION.flick_min_ms,
      LAYER_TRANSITION.flick_max_ms,
    );
    const slope =
      (velocity_px_ms * transform_duration_ms) / LAYER_TRANSITION.enter_offset_px;
    transform_easing = velocityMatchedEasing(slope);
  }

  const total_duration_ms = Math.max(
    transform_duration_ms,
    LAYER_TRANSITION.enter_opacity_delay_ms + LAYER_TRANSITION.enter_opacity_ms,
    LAYER_TRANSITION.exit_opacity_ms,
  );

  return {
    direction: input.direction,
    sign,
    enter: {
      // 进历史（sign=+1）从上方的 -64px 向下落；回首页（sign=-1）从下方 +64px 向上升。
      from_y_px:
        input.push_up_to_history && input.direction === "to_history"
          ? LAYER_TRANSITION.enter_offset_px
          : -sign * LAYER_TRANSITION.enter_offset_px,
      to_y_px: 0,
      from_opacity: 0,
      to_opacity: 1,
      transform_duration_ms,
      transform_easing,
      opacity_duration_ms: LAYER_TRANSITION.enter_opacity_ms,
      opacity_delay_ms: LAYER_TRANSITION.enter_opacity_delay_ms,
      opacity_easing: EASE_OUT,
    },
    exit: {
      // 外层只提供增量位移（0 → ±96px）：提交时手指拉出的 offset_px 已由内层冻结保持，
      // 因此无论路由哪一帧提交，外层从 0 起步都不会让内容回缩。
      from_y_px: 0,
      to_y_px:
        input.push_up_to_history && input.direction === "to_history"
          ? -LAYER_TRANSITION.exit_travel_px
          : sign * LAYER_TRANSITION.exit_travel_px,
      from_opacity: 1,
      to_opacity: 0,
      transform_duration_ms,
      transform_easing,
      opacity_duration_ms: LAYER_TRANSITION.exit_opacity_ms,
      opacity_delay_ms: 0,
      opacity_easing: EASE_OUT,
    },
    total_duration_ms,
  };
}

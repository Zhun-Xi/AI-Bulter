/**
 * 全局弹性滚动（overscroll）的纯物理与状态机。
 *
 * 与 DOM / React 解耦：
 * - 橡皮筋位移、速度采样、回弹规划、层提交判定全部是纯函数，可独立单测；
 * - `ElasticScrollView` 只负责把指针 / 触摸 / 滚轮事件喂进这里，写字由 rAF 合并；
 * - 所有阈值集中在本文件常量，禁止在页面里内联覆盖。
 */

import { velocityMatchedEasing } from "./curves.ts";

export type OverscrollEdge = "top" | "bottom";

export type OverscrollPhase = "idle" | "drag" | "wheel" | "settling" | "locked";

/** 橡皮筋参数：位移越大，增速越慢（Apple HIG Rubber-band 形式）。 */
export const OVERSCROLL_RUBBERBAND = {
  constant: 220,
  resistance: 0.55,
} as const;

/** 速度采样窗口（px/ms）：取最近约 100ms 采样斜率。 */
export const OVERSCROLL_VELOCITY_WINDOW_MS = 100;
/** 回弹时长下限 / 上限（ms）：按当前位移 ÷ 手速估算后夹紧。 */
export const OVERSCROLL_REBOUND_MIN_MS = 120;
export const OVERSCROLL_REBOUND_MAX_MS = 300;
/** 手势方向判定最小位移（px）：略小于系统 touch slop，便于在边缘抢先接管。 */
export const OVERSCROLL_GESTURE_SLOP_PX = 6;
/** 滚轮 deltaMode=LINE 时一行换算成像素的基准高度。 */
export const OVERSCROLL_WHEEL_LINE_PX = 16;

/**
 * 层切换判定参数（集中常量，真机调参只改这里）。
 *
 * 阈值均基于阻尼后的渲染位移；触摸速度判定同时要求原始越界 ≥ min_flick_distance_px；
 * 滚轮跨过阈值立即触发，不需要松手，并用 lock_ms 防止连续触发。
 */
export const LAYER_PULL = {
  commit_distance_px: 72,
  commit_velocity_px_ms: 0.45,
  min_flick_distance_px: 24,
  wheel_accumulate_window_ms: 200,
  lock_ms: 380,
} as const;

export interface OverscrollEdgeAvailability {
  top: boolean;
  bottom: boolean;
}

export const NO_LAYER_AVAILABILITY: OverscrollEdgeAvailability = {
  top: false,
  bottom: false,
};

export function clamp(value: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, value));
}

/**
 * 橡皮筋阻尼曲线：`(distance * constant) / (constant + resistance * distance)`。
 *
 * 输入非负越界位移，输出阻尼后的渲染位移；传入负数时按对称方向处理，
 * 方便只写一条公式。`distance <= 0` 返回 0。
 */
export function rubberband(
  distance: number,
  constant: number = OVERSCROLL_RUBBERBAND.constant,
  resistance: number = OVERSCROLL_RUBBERBAND.resistance,
): number {
  if (!Number.isFinite(distance) || distance === 0) {
    return 0;
  }
  const magnitude = Math.abs(distance);
  const damped = (magnitude * constant) / (constant + resistance * magnitude);
  return distance < 0 ? -damped : damped;
}

/**
 * 橡皮筋反函数：把当前渲染位移还原成等效原始越界位移。
 *
 * 用于回弹动画中途被新手势接管时，保持位移连续、不瞬移。
 */
export function inverse_rubberband(
  offset: number,
  constant: number = OVERSCROLL_RUBBERBAND.constant,
  resistance: number = OVERSCROLL_RUBBERBAND.resistance,
): number {
  if (!Number.isFinite(offset) || offset === 0) {
    return 0;
  }
  const magnitude = Math.abs(offset);
  const asymptote = constant / Math.max(1e-6, resistance);
  // 渲染位移理论上不会到渐近线；夹一下避免除零。
  const safe = Math.min(magnitude, asymptote * 0.999);
  const raw = (safe * constant) / (constant - safe * resistance);
  return offset < 0 ? -raw : raw;
}

export interface VelocitySample {
  time_ms: number;
  position_px: number;
}

export interface VelocityTracker {
  reset(): void;
  /** 记录一次位置采样（time_ms 使用 performance.now() 同一时间基准）。 */
  record(position_px: number, time_ms: number): void;
  /** 最近窗口内的平均速度（px/ms）；采样不足返回 0。 */
  velocity(): number;
}

/**
 * 时间窗口速度追踪器。
 *
 * 保留最近 `window_ms` 内的采样（外加窗口前一个样本用于跨窗口斜率），
 * 用首尾差分得到释放速度；比单帧差分更稳，也不会被单次抖动带偏。
 */
export function create_velocity_tracker(
  window_ms: number = OVERSCROLL_VELOCITY_WINDOW_MS,
): VelocityTracker {
  let samples: VelocitySample[] = [];

  return {
    reset(): void {
      samples = [];
    },
    record(position_px: number, time_ms: number): void {
      if (!Number.isFinite(position_px) || !Number.isFinite(time_ms)) {
        return;
      }
      const last = samples[samples.length - 1];
      if (last && time_ms < last.time_ms) {
        // 时间回退（时钟异常 / 新会话误用旧样本）：从头开始。
        samples = [];
      }
      const tail = samples[samples.length - 1];
      if (tail && time_ms === tail.time_ms) {
        tail.position_px = position_px;
      } else {
        samples.push({ time_ms, position_px });
      }

      const cutoff = time_ms - Math.max(1, window_ms);
      while (samples.length > 2 && samples[0].time_ms < cutoff) {
        samples.shift();
      }
      if (samples.length > 64) {
        samples = samples.slice(-64);
      }
    },
    velocity(): number {
      if (samples.length < 2) {
        return 0;
      }
      const first = samples[0];
      const last = samples[samples.length - 1];
      const elapsed = last.time_ms - first.time_ms;
      if (elapsed <= 0) {
        return 0;
      }
      return (last.position_px - first.position_px) / elapsed;
    },
  };
}

export interface WheelDeltaOptions {
  line_px?: number;
  page_px?: number;
}

/**
 * 把轮事件的 `deltaY` 统一换算成像素。
 *
 * `deltaMode`: 0 = 像素，1 = 行，2 = 页（按容器可视高度估算）。
 */
export function normalize_wheel_delta(
  delta_y: number,
  delta_mode: number,
  options: WheelDeltaOptions = {},
): number {
  if (!Number.isFinite(delta_y) || delta_y === 0) {
    return 0;
  }
  if (delta_mode === 1) {
    return delta_y * (options.line_px ?? OVERSCROLL_WHEEL_LINE_PX);
  }
  if (delta_mode === 2) {
    return delta_y * (options.page_px ?? 800);
  }
  return delta_y;
}

export function is_edge_available(
  edge: OverscrollEdge,
  availability: OverscrollEdgeAvailability,
): boolean {
  return edge === "top" ? availability.top : availability.bottom;
}

/**
 * 把屏幕坐标速度（向下为正）换算成「朝向越界方向」的速度大小。
 *
 * 顶部越界是下拉（手指向下 = 正速度）；底部越界是上拉（手指向上 = 负速度）。
 * 返回正值表示继续朝越界方向甩。
 */
export function edge_outward_velocity(
  edge: OverscrollEdge,
  velocity_screen_y_px_ms: number,
  top_edge_push_up = false,
): number {
  if (edge === "top") {
    return top_edge_push_up ? -velocity_screen_y_px_ms : velocity_screen_y_px_ms;
  }
  return -velocity_screen_y_px_ms;
}

/** 越界达到阈值且该方向声明了可用层时，进入 armed（显示提示文案）。 */
export function is_layer_armed(
  offset_px: number,
  edge: OverscrollEdge,
  availability: OverscrollEdgeAvailability,
  locked = false,
  commit_distance_px: number = LAYER_PULL.commit_distance_px,
): boolean {
  if (locked) {
    return false;
  }
  return (
    offset_px >= commit_distance_px &&
    is_edge_available(edge, availability)
  );
}

export interface LayerReleaseInput {
  edge: OverscrollEdge;
  /** 阻尼后的渲染位移（px）。 */
  offset_px: number;
  /** 原始越界位移（px）。 */
  raw_distance_px: number;
  /** 屏幕坐标速度（px/ms，向下为正）。 */
  velocity_px_ms: number;
  availability: OverscrollEdgeAvailability;
  locked: boolean;
  /** 自定义提交距离阈值（渲染位移 px），缺省为 LAYER_PULL.commit_distance_px。 */
  commit_distance_px?: number;
  /** 禁用速度甩动捷径：必须达到距离阈值才提交。 */
  disable_flick_commit?: boolean;
  /** 顶部边缘是否为「向上推」语义（用于换算屏幕坐标速度方向）。 */
  top_edge_push_up?: boolean;
}

/**
 * 松手是否提交层切换。
 *
 * - 已越过距离阈值（armed）→ 提交；
 * - 未禁用甩动捷径时，或原始越界达到最小甩动距离、且朝越界方向的释放速度达到速度阈值 → 提交；
 * - 锁定中 / 该方向没有可用层 → 回弹。
 */
export function should_commit_layer(input: LayerReleaseInput): boolean {
  if (input.locked) {
    return false;
  }
  if (!is_edge_available(input.edge, input.availability)) {
    return false;
  }
  const commit_distance = input.commit_distance_px ?? LAYER_PULL.commit_distance_px;
  if (input.offset_px >= commit_distance) {
    return true;
  }
  if (input.disable_flick_commit) {
    return false;
  }
  if (input.raw_distance_px < LAYER_PULL.min_flick_distance_px) {
    return false;
  }
  return (
    edge_outward_velocity(
      input.edge,
      input.velocity_px_ms,
      input.top_edge_push_up ?? false,
    ) >= LAYER_PULL.commit_velocity_px_ms
  );
}

/** 回弹时长：位移 ÷ 手速，夹在 [120, 300] ms（手停住时给速度一个下限）。 */
export function rebound_duration_ms(
  offset_px: number,
  velocity_px_ms: number,
): number {
  const distance = Math.abs(offset_px);
  const speed = Math.max(Math.abs(velocity_px_ms), 0.55);
  return clamp(
    distance / speed,
    OVERSCROLL_REBOUND_MIN_MS,
    OVERSCROLL_REBOUND_MAX_MS,
  );
}

export interface ReboundPlan {
  duration_ms: number;
  easing: string;
}

/**
 * 规划一次速度匹配回弹（WAAPI 关键帧由调用方按当前方向拼接）。
 *
 * 使用单调的 cubic-bezier 缓动（y1 ≤ 0.92），保证位移只向 0 收敛，
 * 不会越过内容边界产生反向过冲。`reduced_motion` 时直接返回 0ms。
 */
export function plan_rebound(
  offset_px: number,
  velocity_px_ms: number,
  reduced_motion = false,
): ReboundPlan {
  if (reduced_motion || Math.abs(offset_px) < 0.01) {
    return { duration_ms: 0, easing: "linear" };
  }
  const duration = rebound_duration_ms(offset_px, velocity_px_ms);
  const speed = Math.abs(velocity_px_ms);
  const slope = (speed * duration) / Math.max(1, Math.abs(offset_px));
  return {
    duration_ms: duration,
    easing: velocityMatchedEasing(slope),
  };
}

/** 越界状态快照（不可变对象；每次转换返回新对象）。 */
export interface OverscrollState {
  phase: OverscrollPhase;
  edge: OverscrollEdge | null;
  raw_distance_px: number;
  /** 阻尼后的渲染位移大小（非负；方向由 edge 决定）。 */
  offset_px: number;
  armed: boolean;
  /** 层切换锁定的绝对时间点（performance.now 基准，ms）。 */
  locked_until_ms: number;
  /** 最近一次滚轮累计事件的时间点（ms）。 */
  wheel_last_time_ms: number;
}

export function create_overscroll_state(): OverscrollState {
  return {
    phase: "idle",
    edge: null,
    raw_distance_px: 0,
    offset_px: 0,
    armed: false,
    locked_until_ms: 0,
    wheel_last_time_ms: 0,
  };
}

export function is_overscroll_locked(
  state: OverscrollState,
  now_ms: number,
): boolean {
  return now_ms < state.locked_until_ms;
}

function make_offset(raw_distance_px: number): number {
  return rubberband(Math.max(0, raw_distance_px));
}

function make_armed(
  edge: OverscrollEdge | null,
  offset_px: number,
  availability: OverscrollEdgeAvailability,
  locked: boolean,
  commit_distance_px?: number,
): boolean {
  if (!edge) {
    return false;
  }
  return is_layer_armed(offset_px, edge, availability, locked, commit_distance_px);
}

export interface BeginOverscrollDragOptions {
  edge: OverscrollEdge;
  /** 打断回弹时的当前渲染位移（px）；从静止开始时为 0。 */
  initial_offset_px?: number;
  availability: OverscrollEdgeAvailability;
  now_ms: number;
  commit_distance_px?: number;
}

/**
 * 开始拖拽（或在回弹途中接管拖拽）。
 *
 * 传入 `initial_offset_px` 时用橡皮筋反函数换算原始位移，后续位移从该点续算，
 * 保证打断回弹不跳变。
 */
export function begin_overscroll_drag(
  state: OverscrollState,
  options: BeginOverscrollDragOptions,
): OverscrollState {
  const locked = is_overscroll_locked(state, options.now_ms);
  const initial_offset = Math.max(0, options.initial_offset_px ?? 0);
  const raw_distance =
    initial_offset > 0 ? Math.abs(inverse_rubberband(initial_offset)) : 0;
  const offset = initial_offset > 0 ? initial_offset : 0;
  return {
    ...state,
    phase: "drag",
    edge: options.edge,
    raw_distance_px: raw_distance,
    offset_px: offset,
    armed: make_armed(
      options.edge,
      offset,
      options.availability,
      locked,
      options.commit_distance_px,
    ),
    wheel_last_time_ms: 0,
  };
}

export interface MoveOverscrollDragOptions {
  raw_distance_px: number;
  availability: OverscrollEdgeAvailability;
  now_ms: number;
  commit_distance_px?: number;
}

/** 拖拽跟手更新：只重算位移与 armed，不产生副作用。 */
export function move_overscroll_drag(
  state: OverscrollState,
  options: MoveOverscrollDragOptions,
): OverscrollState {
  if (state.phase !== "drag" || !state.edge) {
    return state;
  }
  const raw_distance = Math.max(0, options.raw_distance_px);
  const offset = make_offset(raw_distance);
  const locked = is_overscroll_locked(state, options.now_ms);
  return {
    ...state,
    raw_distance_px: raw_distance,
    offset_px: offset,
    armed: make_armed(
      state.edge,
      offset,
      options.availability,
      locked,
      options.commit_distance_px,
    ),
  };
}

export interface ReleaseOverscrollDragOptions {
  velocity_px_ms: number;
  availability: OverscrollEdgeAvailability;
  now_ms: number;
  commit_distance_px?: number;
  disable_flick_commit?: boolean;
  top_edge_push_up?: boolean;
}

export interface ReleaseOverscrollDragResult {
  state: OverscrollState;
  decision: "commit" | "rebound";
  edge: OverscrollEdge | null;
}

/**
 * 松手判定：提交层切换则进入 lock；否则进入回弹（phase=settling）或直接 idle。
 */
export function release_overscroll_drag(
  state: OverscrollState,
  options: ReleaseOverscrollDragOptions,
): ReleaseOverscrollDragResult {
  if (state.phase !== "drag" || !state.edge) {
    return { state, decision: "rebound", edge: null };
  }
  const edge = state.edge;
  const locked = is_overscroll_locked(state, options.now_ms);
  const commit = should_commit_layer({
    edge,
    offset_px: state.offset_px,
    raw_distance_px: state.raw_distance_px,
    velocity_px_ms: options.velocity_px_ms,
    availability: options.availability,
    locked,
    commit_distance_px: options.commit_distance_px,
    disable_flick_commit: options.disable_flick_commit,
    top_edge_push_up: options.top_edge_push_up,
  });
  if (commit) {
    return {
      state: {
        ...state,
        phase: "locked",
        armed: false,
        locked_until_ms: options.now_ms + LAYER_PULL.lock_ms,
      },
      decision: "commit",
      edge,
    };
  }
  if (state.offset_px <= 0.01) {
    return {
      state: {
        ...state,
        phase: "idle",
        edge: null,
        raw_distance_px: 0,
        offset_px: 0,
        armed: false,
      },
      decision: "rebound",
      edge,
    };
  }
  return {
    state: {
      ...state,
      phase: "settling",
      armed: false,
    },
    decision: "rebound",
    edge,
  };
}

export interface WheelOverscrollOptions {
  edge: OverscrollEdge;
  /** 归一化后的越界增量（px，正数）。 */
  delta_px: number;
  availability: OverscrollEdgeAvailability;
  /** 从回弹动画中途接管时，当前渲染位移（px）。 */
  initial_offset_px?: number;
  now_ms: number;
  commit_distance_px?: number;
}

export interface WheelOverscrollResult {
  state: OverscrollState;
  committed: boolean;
}

/**
 * 滚轮越界累计（纯函数）。
 *
 * - 同方向且在 `wheel_accumulate_window_ms` 内：累加到原位移；
 * - 换方向 / 超窗：从本次增量重新开始（反向清空）；
 * - 达到阈值且该方向有可用层：立即进入锁定并返回 `committed=true`；
 * - 锁定中忽略累计。
 */
export function accumulate_overscroll_wheel(
  state: OverscrollState,
  options: WheelOverscrollOptions,
): WheelOverscrollResult {
  if (
    !Number.isFinite(options.delta_px) ||
    options.delta_px <= 0 ||
    is_overscroll_locked(state, options.now_ms)
  ) {
    return { state, committed: false };
  }

  const continuing =
    state.phase === "wheel" &&
    state.edge === options.edge &&
    options.now_ms - state.wheel_last_time_ms <=
      LAYER_PULL.wheel_accumulate_window_ms;

  const base_raw = continuing
    ? state.raw_distance_px
    : Math.abs(inverse_rubberband(Math.max(0, options.initial_offset_px ?? 0)));
  const raw_distance = Math.max(0, base_raw + options.delta_px);
  const offset = rubberband(raw_distance);
  const armed = make_armed(
    options.edge,
    offset,
    options.availability,
    false,
    options.commit_distance_px,
  );

  if (armed) {
    // 滚轮无「松手」事件：跨过阈值即提交，并立刻进入锁定防连跳。
    return {
      state: {
        ...state,
        phase: "locked",
        edge: options.edge,
        raw_distance_px: raw_distance,
        offset_px: offset,
        armed: false,
        locked_until_ms: options.now_ms + LAYER_PULL.lock_ms,
        wheel_last_time_ms: options.now_ms,
      },
      committed: true,
    };
  }

  return {
    state: {
      ...state,
      phase: "wheel",
      edge: options.edge,
      raw_distance_px: raw_distance,
      offset_px: offset,
      armed: false,
      wheel_last_time_ms: options.now_ms,
    },
    committed: false,
  };
}

/** 进入回弹状态（保留当前位移/方向供视图播放 WAAPI 回落）。 */
export function settle_overscroll(state: OverscrollState): OverscrollState {
  if (state.offset_px <= 0.01) {
    return {
      ...state,
      phase: "idle",
      edge: null,
      raw_distance_px: 0,
      offset_px: 0,
      armed: false,
      wheel_last_time_ms: 0,
    };
  }
  return {
    ...state,
    phase: "settling",
    armed: false,
    wheel_last_time_ms: 0,
  };
}

/** 回弹结束 / 强制清理：回到静止并清空偏移（保留锁定截止时间）。 */
export function finish_overscroll_settle(
  state: OverscrollState,
): OverscrollState {
  return {
    ...state,
    phase: "idle",
    edge: null,
    raw_distance_px: 0,
    offset_px: 0,
    armed: false,
    wheel_last_time_ms: 0,
  };
}

export interface OverscrollNotifySignature {
  edge: OverscrollEdge | null;
  armed: boolean;
}

/**
 * 对外通知签名：只在拖拽/滚轮有效越界且位移 > 0 时报告当前边；
 * armed 仅在达到阈值且该边有可用层时为 true。回弹/锁定期间恢复为空。
 */
export function overscroll_notify_signature(
  state: OverscrollState,
): OverscrollNotifySignature {
  const active =
    (state.phase === "drag" || state.phase === "wheel") &&
    state.edge !== null &&
    state.offset_px > 0.01;
  return {
    edge: active ? state.edge : null,
    armed: active && state.armed,
  };
}

/**
 * 底栏选中胶囊（pill）的纯物理与几何状态机。
 *
 * 与 DOM 解耦，便于单帧步进并保证所有生命周期切换（静止 → 按住 → 拖动 →
 * 急停 → 反向 → 甩手吸附 → 途中打断）共享同一份连续状态与速度。
 */

export const PILL_FOLLOW_DURATION_S = 0.1;
export const PILL_HEIGHT_EXPAND_PX = 2.5;
export const PILL_HEIGHT_SLIM_PX = 2.5;

const MIN_PILL_WIDTH_PX = 24;
const MIN_PILL_HEIGHT_PX = 20;
const MAX_FRAME_DT_S = 0.05;
const MAX_HANDOFF_VELOCITY_PX_S = 1800;

/** 拖动中手指速度 → 高度形态插值区间（px/s）。 */
const SPEED_STATIONARY_PX_S = 20;
const SPEED_DRAG_SLIM_PX_S = 120;
/** 手指停止发送移动事件后，速度开始衰减的宽限与时间常数（秒）。 */
const SPEED_DECAY_GRACE_S = 0.025;
const SPEED_DECAY_TAU_S = 0.045;

/** 吸附弹簧：领先边更快更干脆，尾随边略慢略弹，形成 Q 弹拉伸回弹。 */
const SNAP_LEAD_OMEGA = 24;
const SNAP_LEAD_ZETA = 0.64;
const SNAP_TRAIL_OMEGA = 18;
const SNAP_TRAIL_ZETA = 0.62;
const SNAP_CENTER_OMEGA = 20;
const SNAP_CENTER_ZETA = 0.64;

/** 高度弹簧：按下/拖动时临界阻尼不抖；松手归位时轻微欠阻尼呼应 Q 弹。 */
const HEIGHT_ACTIVE_OMEGA = 22;
const HEIGHT_ACTIVE_ZETA = 1.0;
const HEIGHT_RELEASE_OMEGA = 20;
const HEIGHT_RELEASE_ZETA = 0.72;

const SETTLE_POS_EPS_PX = 0.08;
const SETTLE_VEL_EPS_PX_S = 0.6;
const SETTLE_HEIGHT_EPS_PX = 0.04;
const SETTLE_HEIGHT_VEL_EPS_PX_S = 0.4;
const TARGET_CHANGE_EPS_PX = 0.01;
const MIN_ACTIVE_SPEED_PX_S = 1;

/** 超出静止宽度的拉伸量直接走橡皮筋曲线（无线性段）：上限为 itemWidth × 0.40。 */
export const PILL_MAX_STRETCH_RATIO = 0.4;
export const PILL_STRETCH_RUBBERBAND_CONSTANT = 0.55;

/** Apple 滚动动量衰减系数：短拖按当前位置吸附，快甩可顺势落到邻近页签。 */
export const PILL_MOMENTUM_DECELERATION = 0.992;

export type PillOrientation = "horizontal" | "vertical";

export interface TrackMetrics {
  /**
   * 主轴长度（横向轨道为宽度，纵向轨道为高度）。
   * 物理状态里的 left/right 都在这条主轴上计。
   */
  barWidth: number;
  /**
   * 交叉轴长度（横向轨道为高度，纵向轨道为宽度）。
   * 物理状态里的 height 是胶囊在交叉轴上的厚度。
   */
  barHeight: number;
  /** 胶囊活动槽起点（主轴坐标，大于外容器起点 0）。 */
  trackLeft: number;
  /** 胶囊活动槽终点（主轴坐标，小于外容器总长 barWidth）。 */
  trackRight: number;
  /** 胶囊静止时的交叉轴厚度（已扣除轨道内边距）。 */
  baseHeight: number;
  /** 单个项目在主轴上的实际长度（用于拖动锚点与拉伸上限）。 */
  itemWidth: number;
  /** 相邻项目中心在主轴上的间距（含项目间隙，用于索引换算）。 */
  itemPitch: number;
  /** 主轴方向；缺省按横向处理。 */
  orientation: PillOrientation;
}

export interface LinearRamp {
  from: number;
  to: number;
  startTimeS: number;
  endTimeS: number;
}

export type PillPhase = "idle" | "pressed" | "dragging" | "snapping";

export interface PillPhysicsState {
  phase: PillPhase;
  /** 胶囊整体左缘坐标（相对 bar 左缘）。 */
  left: number;
  /** 胶囊整体右缘坐标（相对 bar 左缘）。 */
  right: number;
  vLeft: number;
  vRight: number;
  /** 胶囊当前高度（px），始终围绕 bar 垂直中心对称。 */
  height: number;
  vHeight: number;
  /** 吸附目标左右坐标（phase === "snapping" 时有效）。 */
  snapTargetLeft: number;
  snapTargetRight: number;
  /** 吸附期间各边独立角频率与阻尼比，保证领先/尾随在途中打断时仍连贯。 */
  leftOmega: number;
  leftZeta: number;
  rightOmega: number;
  rightZeta: number;
  /** 拖动期间对应的静止锚点左缘（宽度固定为 itemWidth）。 */
  dragAnchorLeft: number;
  /** 拖动期间未压缩的虚拟左右边：追赶轨迹仍按 0.1s 走，输出前再用橡皮筋压住伸长量。 */
  rawLeft: number;
  rawRight: number;
  leftRamp: LinearRamp | null;
  rightRamp: LinearRamp | null;
  /** 拖动时瞬时平滑的手指有符号速度（px/s），供松手速度交接与动量预测。 */
  fingerVelocityX: number;
  /** 拖动时平滑的手指速率（px/s），驱动高度在「放大」与「长条」间连续过渡。 */
  fingerSpeed: number;
  lastMoveTimeS: number;
  /** 当前高度弹簧目标（相对 baseHeight 的偏移值）。 */
  heightTargetOffset: number;
}

export function clamp(value: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, value));
}

function clampVelocity(value: number): number {
  return clamp(value, -MAX_HANDOFF_VELOCITY_PX_S, MAX_HANDOFF_VELOCITY_PX_S);
}

/** 强制维持 `0 < trackLeft <= left < right <= trackRight < barWidth`。 */
export function enforceHorizontalBounds(
  left: number,
  right: number,
  trackLeft: number,
  trackRight: number,
): [number, number] {
  const span = Math.max(0, trackRight - trackLeft);
  const minWidth = Math.min(MIN_PILL_WIDTH_PX, span);
  let nextLeft = clamp(left, trackLeft, trackRight);
  let nextRight = clamp(right, trackLeft, trackRight);

  if (nextRight - nextLeft < minWidth) {
    const center = clamp((nextLeft + nextRight) * 0.5, trackLeft + minWidth * 0.5, trackRight - minWidth * 0.5);
    nextLeft = center - minWidth * 0.5;
    nextRight = center + minWidth * 0.5;
  }

  return [nextLeft, nextRight];
}

export function clampHeight(height: number, barHeight: number): number {
  const maxHeight = Math.max(MIN_PILL_HEIGHT_PX, barHeight - 2);
  return clamp(height, Math.min(MIN_PILL_HEIGHT_PX, maxHeight), maxHeight);
}

/** 计算经过空闲衰减后的通用标量（速率或有符号速度，均按相同静默窗口衰减）。 */
export function computeDecayedMotion(
  value: number,
  lastMoveTimeS: number,
  nowS: number,
): number {
  const silentS = Math.max(0, nowS - lastMoveTimeS);
  const decayS = Math.max(0, silentS - SPEED_DECAY_GRACE_S);
  if (decayS <= 0) {
    return value;
  }
  return value * Math.exp(-decayS / SPEED_DECAY_TAU_S);
}

/** 计算手指在 `nowS` 时刻经过空闲衰减后的有效速率（px/s）。 */
export function computeEffectiveFingerSpeed(
  fingerSpeed: number,
  lastMoveTimeS: number,
  nowS: number,
): number {
  return computeDecayedMotion(fingerSpeed, lastMoveTimeS, nowS);
}

/**
 * 交互中高度目标偏移（相对 baseHeight）：
 * - 手指趋近静止（≤ 20 px/s）：+2.5px（轻微放大）
 * - 手指持续拖动（≥ 120 px/s）：-2.5px（更细长条）
 * - 中间区间线性插值，避免速度噪声引起突变。
 */
export function computeInteractiveHeightOffset(effectiveSpeedPxS: number): number {
  const moveFactor = clamp(
    (effectiveSpeedPxS - SPEED_STATIONARY_PX_S) /
      (SPEED_DRAG_SLIM_PX_S - SPEED_STATIONARY_PX_S),
    0,
    1,
  );
  return PILL_HEIGHT_EXPAND_PX * (1 - moveFactor) - PILL_HEIGHT_SLIM_PX * moveFactor;
}

/** Apple Designing Fluid Interfaces 指数衰减动量投影。 */
export function projectMomentum(
  velocityPxPerSec: number,
  decelerationRate = PILL_MOMENTUM_DECELERATION,
): number {
  return ((velocityPxPerSec / 1000) * decelerationRate) / (1 - decelerationRate);
}

/** Apple 橡皮筋压缩函数：从第 1px 超出量起即渐进压住，无线性段，严格小于 `dimension`。 */
export function rubberbandStretch(
  excessPx: number,
  maxStretchPx: number,
  constant = PILL_STRETCH_RUBBERBAND_CONSTANT,
): number {
  if (excessPx <= 0 || maxStretchPx <= 0) {
    return 0;
  }
  return (excessPx * maxStretchPx * constant) / (maxStretchPx + constant * excessPx);
}

/** 按左右滞后占比分配橡皮筋压缩量，保证单向拖动领先边 1:1 跟手且反向切换无跳变。 */
function projectDraggedEdges(state: PillPhysicsState, metrics: TrackMetrics): [number, number] {
  const targetLeft = state.dragAnchorLeft;
  const targetRight = Math.min(metrics.trackRight, targetLeft + metrics.itemWidth);
  const excess = state.rawRight - state.rawLeft - metrics.itemWidth;

  let nextLeft = state.rawLeft;
  let nextRight = state.rawRight;

  if (excess > 0) {
    const maxStretch = metrics.itemWidth * PILL_MAX_STRETCH_RATIO;
    const compressed = rubberbandStretch(excess, maxStretch);
    const trim = excess - compressed;
    const leftLag = Math.max(0, targetLeft - state.rawLeft);
    const rightLag = Math.max(0, state.rawRight - targetRight);
    const totalLag = leftLag + rightLag;
    const leftShare = totalLag > 1e-6 ? leftLag / totalLag : 0.5;
    nextLeft = state.rawLeft + trim * leftShare;
    nextRight = state.rawRight - trim * (1 - leftShare);
  }

  return enforceHorizontalBounds(nextLeft, nextRight, metrics.trackLeft, metrics.trackRight);
}

export function createPillState(
  left: number,
  right: number,
  baseHeight: number,
  nowS: number,
): PillPhysicsState {
  return {
    phase: "idle",
    left,
    right,
    vLeft: 0,
    vRight: 0,
    height: baseHeight,
    vHeight: 0,
    snapTargetLeft: left,
    snapTargetRight: right,
    leftOmega: SNAP_CENTER_OMEGA,
    leftZeta: SNAP_CENTER_ZETA,
    rightOmega: SNAP_CENTER_OMEGA,
    rightZeta: SNAP_CENTER_ZETA,
    dragAnchorLeft: left,
    rawLeft: left,
    rawRight: right,
    leftRamp: null,
    rightRamp: null,
    fingerVelocityX: 0,
    fingerSpeed: 0,
    lastMoveTimeS: nowS,
    heightTargetOffset: 0,
  };
}

function updateRamp(
  existing: LinearRamp | null,
  currentValue: number,
  targetValue: number,
  nowS: number,
): LinearRamp | null {
  if (Math.abs(targetValue - currentValue) < TARGET_CHANGE_EPS_PX) {
    return null;
  }
  // 目标未变（例如拖到边界被夹住后仍有微小指针事件）时保留原终点，防止 0.1s 被无限延期。
  if (existing && Math.abs(targetValue - existing.to) <= TARGET_CHANGE_EPS_PX) {
    return existing;
  }
  return {
    from: currentValue,
    to: targetValue,
    startTimeS: nowS,
    endTimeS: nowS + PILL_FOLLOW_DURATION_S,
  };
}

function sampleRamp(
  ramp: LinearRamp | null,
  currentValue: number,
  nowS: number,
): { value: number; velocity: number; ramp: LinearRamp | null } {
  if (!ramp) {
    return { value: currentValue, velocity: 0, ramp: null };
  }
  const duration = Math.max(1e-4, ramp.endTimeS - ramp.startTimeS);
  const progress = clamp((nowS - ramp.startTimeS) / duration, 0, 1);
  if (progress >= 1) {
    return { value: ramp.to, velocity: 0, ramp: null };
  }
  const value = ramp.from + (ramp.to - ramp.from) * progress;
  const velocity = (ramp.to - ramp.from) / duration;
  return { value, velocity, ramp };
}

/**
 * 阻尼谐振子闭式解析解（同时覆盖 ζ < 1 欠阻尼过冲与 ζ = 1 临界阻尼）：
 * 任意帧率下无数值发散，且目标频繁切换时严格保持位置与速度连续。
 */
export function stepSpring(
  current: number,
  velocity: number,
  target: number,
  omega: number,
  zeta: number,
  dt: number,
  posEps = SETTLE_POS_EPS_PX,
  velEps = SETTLE_VEL_EPS_PX_S,
): [number, number] {
  const x0 = current - target;
  if (Math.abs(x0) < posEps && Math.abs(velocity) < velEps) {
    return [target, 0];
  }

  let nextX: number;
  let nextV: number;

  if (zeta < 1 - 1e-4) {
    const omegaD = omega * Math.sqrt(1 - zeta * zeta);
    const decay = Math.exp(-zeta * omega * dt);
    const a = x0;
    const b = (velocity + zeta * omega * x0) / omegaD;
    const cos = Math.cos(omegaD * dt);
    const sin = Math.sin(omegaD * dt);
    nextX = decay * (a * cos + b * sin);
    nextV =
      decay *
      ((b * omegaD - zeta * omega * a) * cos - (a * omegaD + zeta * omega * b) * sin);
  } else {
    const decay = Math.exp(-omega * dt);
    const coeff = velocity + omega * x0;
    nextX = (x0 + coeff * dt) * decay;
    nextV = (velocity - coeff * omega * dt) * decay;
  }

  if (Math.abs(nextX) < posEps && Math.abs(nextV) < velEps) {
    return [target, 0];
  }
  return [target + nextX, nextV];
}

/** 手指按下：保持当前横向运动与速度不断裂，仅开始向「静止轻微放大」高度过渡。 */
export function beginPress(state: PillPhysicsState, nowS: number): void {
  state.fingerVelocityX = 0;
  state.fingerSpeed = 0;
  state.lastMoveTimeS = nowS;
  state.heightTargetOffset = PILL_HEIGHT_EXPAND_PX;
  if (state.phase === "idle") {
    state.phase = "pressed";
  }
}

/**
 * 进入拖动：从当前真实可见坐标无缝衔接，不发生任何跳变。
 * 即使是从飞行中的吸附动画半路一把抓住，也从当前中心展开拖动锚点。
 */
export function beginDrag(
  state: PillPhysicsState,
  metrics: TrackMetrics,
  nowS: number,
): void {
  const maxAnchor = Math.max(metrics.trackLeft, metrics.trackRight - metrics.itemWidth);
  const currentCenter = (state.left + state.right) * 0.5;
  state.phase = "dragging";
  state.dragAnchorLeft = clamp(currentCenter - metrics.itemWidth * 0.5, metrics.trackLeft, maxAnchor);
  state.rawLeft = state.left;
  state.rawRight = state.right;
  state.leftRamp = null;
  state.rightRamp = null;
  state.lastMoveTimeS = nowS;
}

/**
 * 处理一次拖动增量：
 * - 往右推且 targetRight 越过当前 rawRight：right 即刻跟上，rawLeft 按 0.1s 线性追上；
 * - 往左推且 targetLeft 越过当前 rawLeft：left 即刻跟上，rawRight 按 0.1s 线性追上；
 * - 所有超出 itemWidth 的伸长像素直接经过橡皮筋函数压缩（无线性段），防止高频/快甩拉得过长。
 */
export function applyDragDelta(
  state: PillPhysicsState,
  deltaX: number,
  metrics: TrackMetrics,
  nowS: number,
): void {
  const dt = Math.max(0.004, nowS - state.lastMoveTimeS);
  const instantVelX = deltaX / dt;
  state.fingerVelocityX = state.fingerVelocityX * 0.4 + instantVelX * 0.6;
  state.fingerSpeed = state.fingerSpeed * 0.4 + Math.abs(instantVelX) * 0.6;
  state.lastMoveTimeS = nowS;

  const maxAnchor = Math.max(metrics.trackLeft, metrics.trackRight - metrics.itemWidth);
  const nextAnchorLeft = clamp(state.dragAnchorLeft + deltaX, metrics.trackLeft, maxAnchor);
  const targetLeft = nextAnchorLeft;
  const targetRight = Math.min(metrics.trackRight, targetLeft + metrics.itemWidth);
  state.dragAnchorLeft = nextAnchorLeft;

  if (targetRight > state.rawRight) {
    state.rawRight = targetRight;
    state.vRight = clampVelocity(state.fingerVelocityX);
    state.rightRamp = null;
    state.leftRamp = updateRamp(state.leftRamp, state.rawLeft, targetLeft, nowS);
  } else if (targetLeft < state.rawLeft) {
    state.rawLeft = targetLeft;
    state.vLeft = clampVelocity(state.fingerVelocityX);
    state.leftRamp = null;
    state.rightRamp = updateRamp(state.rightRamp, state.rawRight, targetRight, nowS);
  } else {
    // 目标仍在当前拉伸区间内（例如刚反向但尚未越过另一端）：双向收敛避免跳变。
    state.leftRamp = updateRamp(state.leftRamp, state.rawLeft, targetLeft, nowS);
    state.rightRamp = updateRamp(state.rightRamp, state.rawRight, targetRight, nowS);
  }

  [state.rawLeft, state.rawRight] = enforceHorizontalBounds(
    state.rawLeft,
    state.rawRight,
    metrics.trackLeft,
    metrics.trackRight,
  );
  [state.left, state.right] = projectDraggedEdges(state, metrics);
  state.heightTargetOffset = computeInteractiveHeightOffset(state.fingerSpeed);
}

/**
 * 发起带轻微超伸回弹（Q 弹）的吸附动画，保留当前位置与速度。
 * 若为拖动结束，传入 `nowS` 交接经空闲衰减后的真实松手速度。
 */
export function startSnap(
  state: PillPhysicsState,
  targetLeft: number,
  targetRight: number,
  metrics: TrackMetrics,
  handoffDragVelocity = false,
  nowS?: number,
): void {
  const [safeLeft, safeRight] = enforceHorizontalBounds(
    targetLeft,
    targetRight,
    metrics.trackLeft,
    metrics.trackRight,
  );

  if (handoffDragVelocity) {
    const decayedFingerVel =
      nowS !== undefined
        ? computeDecayedMotion(state.fingerVelocityX, state.lastMoveTimeS, nowS)
        : state.fingerVelocityX;
    const fallbackV = clampVelocity(decayedFingerVel);
    if (!state.leftRamp && Math.abs(state.vLeft) < 1) {
      state.vLeft = fallbackV;
    }
    if (!state.rightRamp && Math.abs(state.vRight) < 1) {
      state.vRight = fallbackV;
    }
  }

  state.leftRamp = null;
  state.rightRamp = null;
  state.phase = "snapping";
  state.snapTargetLeft = safeLeft;
  state.snapTargetRight = safeRight;
  state.fingerVelocityX = 0;
  state.fingerSpeed = 0;
  state.heightTargetOffset = 0;

  const currentCenter = (state.left + state.right) * 0.5;
  const targetCenter = (safeLeft + safeRight) * 0.5;
  const deltaCenter = targetCenter - currentCenter;

  if (deltaCenter > 0.5) {
    state.rightOmega = SNAP_LEAD_OMEGA;
    state.rightZeta = SNAP_LEAD_ZETA;
    state.leftOmega = SNAP_TRAIL_OMEGA;
    state.leftZeta = SNAP_TRAIL_ZETA;
  } else if (deltaCenter < -0.5) {
    state.leftOmega = SNAP_LEAD_OMEGA;
    state.leftZeta = SNAP_LEAD_ZETA;
    state.rightOmega = SNAP_TRAIL_OMEGA;
    state.rightZeta = SNAP_TRAIL_ZETA;
  } else {
    state.leftOmega = SNAP_CENTER_OMEGA;
    state.leftZeta = SNAP_CENTER_ZETA;
    state.rightOmega = SNAP_CENTER_OMEGA;
    state.rightZeta = SNAP_CENTER_ZETA;
  }
}

/** 取消按下且未进入拖动（例如短点击结束或 pointercancel），高度平滑回落。 */
export function endPressWithoutDrag(state: PillPhysicsState): void {
  state.fingerVelocityX = 0;
  state.fingerSpeed = 0;
  state.heightTargetOffset = 0;
  if (state.phase === "pressed") {
    state.phase = "idle";
  }
}

/** 无动画立即归位（首帧挂载、视口尺寸变化或 prefers-reduced-motion）。 */
export function jumpToRest(
  state: PillPhysicsState,
  targetLeft: number,
  targetRight: number,
  metrics: TrackMetrics,
): void {
  const [safeLeft, safeRight] = enforceHorizontalBounds(
    targetLeft,
    targetRight,
    metrics.trackLeft,
    metrics.trackRight,
  );
  state.phase = "idle";
  state.left = safeLeft;
  state.right = safeRight;
  state.vLeft = 0;
  state.vRight = 0;
  state.height = metrics.baseHeight;
  state.vHeight = 0;
  state.snapTargetLeft = safeLeft;
  state.snapTargetRight = safeRight;
  state.dragAnchorLeft = safeLeft;
  state.rawLeft = safeLeft;
  state.rawRight = safeRight;
  state.leftRamp = null;
  state.rightRamp = null;
  state.fingerVelocityX = 0;
  state.fingerSpeed = 0;
  state.heightTargetOffset = 0;
}

/** 根据当前可见位置与（经过空闲衰减的）松手速度计算目标页签索引。 */
export function pickSnapIndex(
  state: PillPhysicsState,
  metrics: TrackMetrics,
  entryCount: number,
  cancelled: boolean,
  fallbackIndex: number,
  nowS?: number,
): number {
  const maxIndex = Math.max(0, entryCount - 1);
  if (cancelled || entryCount <= 0) {
    return clamp(fallbackIndex, 0, maxIndex);
  }
  const releaseVelocity =
    nowS !== undefined
      ? computeDecayedMotion(state.fingerVelocityX, state.lastMoveTimeS, nowS)
      : state.fingerVelocityX;
  const currentCenter = (state.left + state.right) * 0.5;
  const projectedCenter = currentCenter + projectMomentum(releaseVelocity);
  const rawIdx = Math.floor(
    (projectedCenter - metrics.trackLeft) / Math.max(1, metrics.itemPitch),
  );
  return clamp(rawIdx, 0, maxIndex);
}

/**
 * 推进物理状态一帧。
 * 返回 `true` 表示仍有活跃动画或速度衰减，下一帧需继续调度。
 */
export function stepPillPhysics(
  state: PillPhysicsState,
  metrics: TrackMetrics,
  isPointerDown: boolean,
  dtRawS: number,
  nowS: number,
): boolean {
  const dt = clamp(dtRawS, 0.001, MAX_FRAME_DT_S);
  let horizontalActive = false;

  if (state.phase === "dragging") {
    const prevLeft = state.left;
    const prevRight = state.right;
    const leftSample = sampleRamp(state.leftRamp, state.rawLeft, nowS);
    const rightSample = sampleRamp(state.rightRamp, state.rawRight, nowS);
    state.rawLeft = leftSample.value;
    state.leftRamp = leftSample.ramp;
    state.rawRight = rightSample.value;
    state.rightRamp = rightSample.ramp;
    [state.rawLeft, state.rawRight] = enforceHorizontalBounds(
      state.rawLeft,
      state.rawRight,
      metrics.trackLeft,
      metrics.trackRight,
    );
    [state.left, state.right] = projectDraggedEdges(state, metrics);
    state.vLeft = clampVelocity((state.left - prevLeft) / dt);
    state.vRight = clampVelocity((state.right - prevRight) / dt);

    const effectiveSpeed = computeEffectiveFingerSpeed(
      state.fingerSpeed,
      state.lastMoveTimeS,
      nowS,
    );
    if (isPointerDown) {
      state.heightTargetOffset = computeInteractiveHeightOffset(effectiveSpeed);
    }
    horizontalActive =
      state.leftRamp !== null ||
      state.rightRamp !== null ||
      effectiveSpeed > MIN_ACTIVE_SPEED_PX_S;
  } else if (state.phase === "snapping") {
    const [nextLeft, nextVLeft] = stepSpring(
      state.left,
      state.vLeft,
      state.snapTargetLeft,
      state.leftOmega,
      state.leftZeta,
      dt,
    );
    const [nextRight, nextVRight] = stepSpring(
      state.right,
      state.vRight,
      state.snapTargetRight,
      state.rightOmega,
      state.rightZeta,
      dt,
    );

    state.left = nextLeft;
    state.vLeft = nextVLeft;
    state.right = nextRight;
    state.vRight = nextVRight;

    // 边界贴墙时清零向外冲的速度分量，避免卡墙等待速度反转。
    if (state.left <= metrics.trackLeft) {
      state.left = metrics.trackLeft;
      if (state.vLeft < 0) {
        state.vLeft = 0;
      }
    }
    if (state.right >= metrics.trackRight) {
      state.right = metrics.trackRight;
      if (state.vRight > 0) {
        state.vRight = 0;
      }
    }

    const settled =
      state.left === state.snapTargetLeft &&
      state.right === state.snapTargetRight &&
      state.vLeft === 0 &&
      state.vRight === 0;
    if (settled) {
      state.phase = isPointerDown ? "pressed" : "idle";
    } else {
      horizontalActive = true;
    }
  }

  [state.left, state.right] = enforceHorizontalBounds(
    state.left,
    state.right,
    metrics.trackLeft,
    metrics.trackRight,
  );

  // 按住期间临界阻尼不晃眼；松手归位时轻微欠阻尼呼应 Q 弹感。
  const targetHeight = clampHeight(metrics.baseHeight + state.heightTargetOffset, metrics.barHeight);
  const heightOmega = isPointerDown ? HEIGHT_ACTIVE_OMEGA : HEIGHT_RELEASE_OMEGA;
  const heightZeta = isPointerDown ? HEIGHT_ACTIVE_ZETA : HEIGHT_RELEASE_ZETA;
  const [nextHeight, nextVHeight] = stepSpring(
    state.height,
    state.vHeight,
    targetHeight,
    heightOmega,
    heightZeta,
    dt,
    SETTLE_HEIGHT_EPS_PX,
    SETTLE_HEIGHT_VEL_EPS_PX_S,
  );
  state.height = clampHeight(nextHeight, metrics.barHeight);
  state.vHeight = nextVHeight;

  const heightActive = state.height !== targetHeight || state.vHeight !== 0;
  return horizontalActive || heightActive;
}

/** 转为 GPU 合成友好的圆角裁剪矩形：横向拉伸与高度缩放时两端圆角始终为正半圆。 */
export function formatPillClipPath(
  state: PillPhysicsState,
  metrics: TrackMetrics,
): string {
  const [safeLeft, safeRight] = enforceHorizontalBounds(
    state.left,
    state.right,
    metrics.trackLeft,
    metrics.trackRight,
  );
  const safeHeight = clampHeight(state.height, metrics.barHeight);
  const crossInset = Math.max(0, (metrics.barHeight - safeHeight) * 0.5);
  if (metrics.orientation === "vertical") {
    // 纵向轨道：主轴坐标映射到物理上下，交叉轴厚度映射到物理左右。
    const topInset = safeLeft;
    const bottomInset = Math.max(0, metrics.barWidth - safeRight);
    return `inset(${topInset.toFixed(2)}px ${crossInset.toFixed(2)}px ${bottomInset.toFixed(2)}px ${crossInset.toFixed(2)}px round 999px)`;
  }
  const topInset = crossInset;
  const rightInset = Math.max(0, metrics.barWidth - safeRight);
  return `inset(${topInset.toFixed(2)}px ${rightInset.toFixed(2)}px ${topInset.toFixed(2)}px ${safeLeft.toFixed(2)}px round 999px)`;
}

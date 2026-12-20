/**
 * 弹簧采样：把「阻尼谐振子」解析解采样成 WAAPI 关键帧。
 *
 * 为什么不用 CSS 的 `linear()`：老 WebView 不支持；而 Web Animations API 的
 * `easing` 只接受 cubic-bezier，做不出过冲（cubic-bezier 的 y 可以超过 1，
 * 但只有一段，无法表达「冲过头再回来」的复合曲线）。采样成几十帧是关键帧动画，
 * 兼容性最好，也最接近 Flutter 那边 `AnimationController.animateWith(spring)` 的手感。
 */

export interface SpringOptions {
  /** 刚度：越大越快。 */
  stiffness: number;
  /** 阻尼：越小越「弹」。 */
  damping: number;
  /** 质量：越大越沉。 */
  mass: number;
  /** 初速度（单位/秒）。 */
  velocity: number;
}

/** 采样帧数：60fps 下约 20 帧就够，多了只是浪费。 */
const SAMPLE_COUNT = 24;

/**
 * 按阻尼谐振子解析解生成从 0 到 1 的进度采样（含过冲）。
 *
 * 返回 `[offset, value]` 序列，offset 是 0–1 的时间归一化，value 可能 >1
 * （超调）或略 <0（回弹），由调用方用 `cubic-bezier` 之外的线性关键帧表达。
 */
export function sampleSpring(
  distance: number,
  options: SpringOptions,
): { duration: number; frames: { offset: number; value: number }[] } {
  const { stiffness, damping, mass } = options;
  const omega0 = Math.sqrt(stiffness / mass);
  // 阻尼比 <1 才会过冲；>=1 是临界/过阻尼，没有弹跳。
  const zeta = damping / (2 * Math.sqrt(stiffness * mass));
  const omega_d = omega0 * Math.sqrt(Math.max(0, 1 - zeta * zeta));

  // 初速度归一化到「进度单位/秒」。
  const v0 = distance !== 0 ? options.velocity / Math.abs(distance) : 0;

  /** 位移响应（相对终点），初位移为 -1（从起点走向终点）。 */
  function displacement(t: number): number {
    if (zeta < 1) {
      const decay = Math.exp(-zeta * omega0 * t);
      const a = -1;
      const b = (v0 + zeta * omega0 * -1) / (omega_d || 1e-6);
      return decay * (a * Math.cos(omega_d * t) + b * Math.sin(omega_d * t));
    }
    // 临界/过阻尼：无振荡，单纯衰减。
    const critical = 1 + omega0 * t;
    return -Math.exp(-omega0 * t) * critical;
  }

  // 找到「已经稳定在终点附近」的时刻，作为动画时长。
  const epsilon = 0.002;
  let settle_time = 0.6;
  for (let t = 0.02; t <= 2; t += 0.02) {
    if (Math.abs(displacement(t)) < epsilon) {
      settle_time = t;
      break;
    }
  }
  // 夹到合理区间：太短看不出弹性，太长会拖沓。
  const duration = Math.min(620, Math.max(220, settle_time * 1000));

  const frames: { offset: number; value: number }[] = [];
  for (let index = 0; index <= SAMPLE_COUNT; index += 1) {
    const offset = index / SAMPLE_COUNT;
    const t = (offset * duration) / 1000;
    // 进度 = 1 + 位移响应（位移 -1 表示还在起点）。
    frames.push({ offset, value: 1 + displacement(t) });
  }
  // 末帧钉死在 1，避免采样误差留下零点几个像素的偏移。
  frames[frames.length - 1] = { offset: 1, value: 1 };
  return { duration, frames };
}

/**
 * 松手时用的弹簧：对齐 DSH Go 的 `flingSpring`
 * （`SpringDescription.withDurationAndBounce(500ms, bounce: 0.15)`）。
 *
 * 由「自然周期 500ms」与「回弹比例 0.15」反推刚度与阻尼：
 * ω0 = 2π/0.5 ≈ 12.57，ζ = 1 - bounce ≈ 0.85。
 */
const NATURAL_OMEGA = (2 * Math.PI) / 0.5;
const FLING_ZETA = 0.85;
export const SETTLE_SPRING: Omit<SpringOptions, "velocity"> = {
  stiffness: NATURAL_OMEGA * NATURAL_OMEGA,
  damping: 2 * FLING_ZETA * NATURAL_OMEGA,
  mass: 1,
};

/**
 * 「点按钮/点遮罩」开合的补间：对齐 DSH Go 的 `AppMotion.glide`
 * = `Cubic(0.32, 0.72, 0.0, 1.0)`，开 340ms、关 240ms（不对称：
 * 拉开从容一点，收起干脆一点）。
 */
export const GLIDE_EASING = "cubic-bezier(0.32, 0.72, 0, 1)";
export const GLIDE_OPEN_MS = 340;
export const GLIDE_CLOSE_MS = 240;

/**
 * 松手判定的最小甩动速度（px/ms）。
 *
 * 对齐 Flutter 的 `kMinFlingVelocity`（50 px/s → 0.05 px/ms）。
 * 低于这个值就按「拉过一半没有」决定——用户是「拖到位再松手」而不是「甩」。
 */
export const MIN_FLING_VELOCITY = 0.05;

/** 拖动位移占宽度的比例达到这个值就认为「想打开」。 */
export const OPEN_THRESHOLD_RATIO = 0.5;

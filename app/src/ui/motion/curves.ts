/**
 * JS 侧的缓动与时长常量，与 `tokens.css` 里的 CSS 变量保持同一套数值。
 *
 * WAAPI 的 `easing` 只接受字符串，写死在这里比读 CSS 变量可靠：
 * 动效系统是自研的，不该在运行时依赖样式表是否已加载。
 */

/** 出场：起步快、尾巴长，落点轻。 */
export const EASE_OUT = "cubic-bezier(0.16, 1, 0.3, 1)";
/** 收场：起步慢、越走越快，消失得干脆。 */
export const EASE_IN = "cubic-bezier(0.7, 0, 0.84, 0)";
/** 位移起止都可见时用：两头软、中间快。 */
export const EASE_IN_OUT = "cubic-bezier(0.65, 0, 0.35, 1)";

export const DURATION_INSTANT = 120;
export const DURATION_QUICK = 180;
export const DURATION_SMOOTH = 280;

/**
 * 按初速度匹配起步斜率的收尾缓动。
 *
 * 松手时用户的手还带着速度；如果收尾动画固定从「静止起步」的缓动开始，
 * 画面会有一下顿挫。`cubic-bezier` 的起步斜率是 `y1 / x1`，这里按
 * `速度 × 时长 ÷ 距离` 反推出 `y1`，让动画的第一帧速度接上手的速度。
 *
 * @param slope 归一化初速度（已乘时长、除距离）；很大时表示甩得很快。
 */
export function velocityMatchedEasing(slope: number): string {
  const x1 = 0.22;
  const y1 = Math.min(0.92, Math.max(0.12, slope * x1));
  return `cubic-bezier(${x1}, ${y1.toFixed(3)}, 0.32, 1)`;
}

/**
 * 收尾时长：按「剩余距离 ÷ 当前速度」估算，再夹到合理区间。
 *
 * 慢松手 → 走满上限（从容）；快甩 → 走下限（干脆）。不夹的话慢松手会
 * 拖出近一秒的尾巴，那比不跟手更难受。
 */
export function settleDuration(distance: number, velocity_px_per_ms: number): number {
  const speed = Math.max(Math.abs(velocity_px_per_ms), 0.55);
  const raw = Math.abs(distance) / speed;
  return Math.min(300, Math.max(140, raw));
}

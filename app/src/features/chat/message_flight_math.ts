/**
 * 消息飞行过渡的纯函数：缓动、时长、矩形比较与附件匹配。
 *
 * 不依赖 React / DOM / 全局状态，方便像 layer_transition.test.ts 一样直接单测。
 */

export interface FlightPoint {
  x: number;
  y: number;
}

export interface FlightRect {
  left: number;
  top: number;
  width: number;
  height: number;
}

export interface FlightAttachment {
  name: string;
  /** 图片卡与文件卡在飞行中保持各自的媒体类型，落地后 DOM 结构一致。 */
  kind: "image" | "file";
  image_count: number;
  /** 图片预览地址（asset URL / data URL）；用于飞行克隆体立即显示缩略图。 */
  preview_url?: string | null;
}

/** 与 tokens.css 的 --ease-out 一致：起步快、尾巴长，落点轻。 */
export const FLIGHT_EASE_OUT = [0.16, 1, 0.3, 1] as const;

/** 整段飞行时长（ms）：固定 0.7s，不随距离变化。 */
export const FLIGHT_DURATION_MS = 700;

function sample_curve(t: number, p1: number, p2: number): number {
  const inv = 1 - t;
  return 3 * inv * inv * t * p1 + 3 * inv * t * t * p2 + t * t * t;
}

function sample_derivative(t: number, p1: number, p2: number): number {
  const inv = 1 - t;
  return 3 * inv * inv * p1 + 6 * inv * t * (p2 - p1) + 3 * t * t * (1 - p2);
}

/**
 * 三次贝塞尔缓动求值：给定时间进度 x，解出曲线参数 t 再取 y。
 * 先牛顿迭代，导数过小时退回二分，保证任意输入都收敛。
 */
export function cubic_bezier_ease(
  progress: number,
  x1: number,
  y1: number,
  x2: number,
  y2: number,
): number {
  if (progress <= 0) {
    return 0;
  }
  if (progress >= 1) {
    return 1;
  }

  let t = progress;
  for (let index = 0; index < 8; index += 1) {
    const error = sample_curve(t, x1, x2) - progress;
    if (Math.abs(error) < 1e-6) {
      return sample_curve(t, y1, y2);
    }
    const slope = sample_derivative(t, x1, x2);
    if (Math.abs(slope) < 1e-6) {
      break;
    }
    t -= error / slope;
    if (t < 0 || t > 1) {
      break;
    }
  }

  let low = 0;
  let high = 1;
  t = progress;
  for (let index = 0; index < 24; index += 1) {
    const x = sample_curve(t, x1, x2);
    if (Math.abs(x - progress) < 1e-6) {
      break;
    }
    if (x < progress) {
      low = t;
    } else {
      high = t;
    }
    t = (low + high) / 2;
  }
  return sample_curve(t, y1, y2);
}

export function lerp(from: number, to: number, progress: number): number {
  return from + (to - from) * progress;
}

/**
 * 水平方向：ease-out cubic（起步快、收尾慢），让水平位移领先。
 * 与垂直方向共用同一个线性进度，同时起步、同时结束。
 */
export const FLIGHT_X_EASE = [0.33, 1, 0.68, 1] as const;

/**
 * 垂直方向：ease-in-out cubic（两头慢、中段快），上升整体比水平慢。
 * 与水平方向同时起步、同时到达，但同一时刻的进度始终落后于水平。
 */
export const FLIGHT_Y_EASE = [0.65, 0, 0.35, 1] as const;

/**
 * 消息飞行轨迹：先向右、再向上且上升更慢。
 *
 * x / y 用同一个线性进度 p 分别过两条贝塞尔曲线：
 * - x 走 ease-out，前段就完成大部分水平位移；
 * - y 走 ease-in-out，起步与收尾都更缓，中段才明显抬升；
 * - 起止点严格等于 from / to，落地与真实气泡对齐。
 */
export function flight_position(
  from: FlightPoint,
  to: FlightPoint,
  progress: number,
): FlightPoint {
  const p = Math.min(1, Math.max(0, progress));
  const x_progress = cubic_bezier_ease(p, ...FLIGHT_X_EASE);
  const y_progress = cubic_bezier_ease(p, ...FLIGHT_Y_EASE);
  return {
    x: lerp(from.x, to.x, x_progress),
    y: lerp(from.y, to.y, y_progress),
  };
}

export function attachments_match(
  a: readonly FlightAttachment[],
  b: readonly FlightAttachment[],
): boolean {
  if (a.length !== b.length) {
    return false;
  }
  return a.every(
    (item, index) =>
      item.name === b[index].name &&
      item.kind === b[index].kind &&
      item.image_count === b[index].image_count,
  );
}

export function rects_close(
  a: FlightRect | null,
  b: FlightRect | null,
  tolerance_px = 0.5,
): boolean {
  if (a === null || b === null) {
    return a === b;
  }
  return (
    Math.abs(a.left - b.left) <= tolerance_px &&
    Math.abs(a.top - b.top) <= tolerance_px &&
    Math.abs(a.width - b.width) <= tolerance_px &&
    Math.abs(a.height - b.height) <= tolerance_px
  );
}

export function is_rect_in_viewport(
  rect: FlightRect,
  viewport_width: number,
  viewport_height: number,
): boolean {
  return (
    rect.width > 0 &&
    rect.height > 0 &&
    rect.left < viewport_width &&
    rect.left + rect.width > 0 &&
    rect.top < viewport_height &&
    rect.top + rect.height > 0
  );
}

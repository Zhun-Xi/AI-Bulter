/**
 * 消息飞行过渡纯函数自检脚本（不依赖第三方测试库）。
 *
 * 运行方式：
 *   node app/src/features/chat/message_flight_math.test.ts
 */

import {
  FLIGHT_DURATION_MS,
  FLIGHT_EASE_OUT,
  FLIGHT_X_EASE,
  FLIGHT_Y_EASE,
  attachments_match,
  cubic_bezier_ease,
  flight_position,
  is_rect_in_viewport,
  lerp,
  rects_close,
} from "./message_flight_math.ts";

function assert(condition: unknown, message: string): asserts condition {
  if (!condition) {
    throw new Error(`断言失败：${message}`);
  }
}

function assertClose(actual: number, expected: number, message: string): void {
  if (Math.abs(actual - expected) > 1e-6) {
    throw new Error(`${message}：期望 ${expected}，实际 ${actual}`);
  }
}

// 1. 缓动边界与单调性：0 → 0、1 → 1，且全程单调递增。
{
  const ease = (progress: number): number =>
    cubic_bezier_ease(progress, ...FLIGHT_EASE_OUT);
  assertClose(ease(0), 0, "进度 0 应返回 0");
  assertClose(ease(1), 1, "进度 1 应返回 1");
  assertClose(ease(-0.5), 0, "负进度应夹到 0");
  assertClose(ease(1.5), 1, "超界进度应夹到 1");

  let previous = 0;
  for (let step = 1; step <= 100; step += 1) {
    const value = ease(step / 100);
    assert(value >= previous - 1e-9, `缓动应单调递增（step=${step}）`);
    previous = value;
  }
  // expo-out 起步快：中点进度应明显超过 0.5。
  assert(ease(0.5) > 0.8, "EASE_OUT 中点应明显超过 0.5");
}

// 2. 线性贝塞尔退化为恒等映射。
{
  for (const progress of [0.1, 0.25, 0.5, 0.75, 0.9]) {
    assertClose(
      cubic_bezier_ease(progress, 0, 0, 1, 1),
      progress,
      `线性缓动 ${progress} 应等于自身`,
    );
  }
}

// 3. 飞行时长：整段固定 0.7s。
{
  assert(FLIGHT_DURATION_MS === 700, `飞行时长应为 700ms，实际 ${FLIGHT_DURATION_MS}`);
}

// 4. 飞行轨迹：x 走 ease-out、y 走 ease-in-out，同时起步同时结束，但水平始终领先。
{
  const from = { x: 140, y: 764 };
  const to = { x: 720, y: 620 };

  const start = flight_position(from, to, 0);
  assertClose(start.x, from.x, "进度 0 应停在起点 x");
  assertClose(start.y, from.y, "进度 0 应停在起点 y");
  const end = flight_position(from, to, 1);
  assertClose(end.x, to.x, "进度 1 应落在终点 x");
  assertClose(end.y, to.y, "进度 1 应落在终点 y");

  // 两条曲线自身：0 → 0、1 → 1，且单调递增。
  const curves: Array<{ name: string; curve: readonly [number, number, number, number] }> = [
    { name: "x", curve: FLIGHT_X_EASE },
    { name: "y", curve: FLIGHT_Y_EASE },
  ];
  for (const { name, curve } of curves) {
    const [x1, y1, x2, y2] = curve;
    assertClose(cubic_bezier_ease(0, x1, y1, x2, y2), 0, `${name} 曲线起点`);
    assertClose(cubic_bezier_ease(1, x1, y1, x2, y2), 1, `${name} 曲线终点`);
    let previous = 0;
    for (let step = 1; step <= 100; step += 1) {
      const value = cubic_bezier_ease(step / 100, x1, y1, x2, y2);
      assert(value >= previous - 1e-9, `${name} 曲线应单调递增（step=${step}）`);
      previous = value;
    }
  }

  // 同时起步：很小的进度下 x、y 都已离开起点（y 走 ease-in-out 起步更缓，但非零）。
  const early = flight_position(from, to, 0.05);
  assert(early.x > from.x, "起步阶段 x 应已开始向右");
  assert(early.y < from.y, "起步阶段 y 应已开始向上");

  // 同一时刻水平进度始终领先垂直进度：先向右、再向上。
  for (const progress of [0.1, 0.25, 0.5, 0.75, 0.9]) {
    const point = flight_position(from, to, progress);
    const x_progress = (point.x - from.x) / (to.x - from.x);
    const y_progress = (point.y - from.y) / (to.y - from.y);
    assert(
      x_progress > y_progress,
      `进度 ${progress} 时水平进度应领先垂直进度（x=${x_progress}, y=${y_progress}）`,
    );
  }
  const mid = flight_position(from, to, 0.5);
  const mid_x = (mid.x - from.x) / (to.x - from.x);
  const mid_y = (mid.y - from.y) / (to.y - from.y);
  assert(mid_x > 0.85, `中点水平进度应超过 85%，实际 ${mid_x}`);
  assertClose(mid_y, 0.5, "中点垂直进度应为 50%");

  // 全程单调：x 不回退、y 不回退（y 向终点方向单调）。
  let previous = flight_position(from, to, 0);
  for (let step = 1; step <= 100; step += 1) {
    const next = flight_position(from, to, step / 100);
    assert(next.x >= previous.x - 1e-9, `x 应单调向右（step=${step}）`);
    assert(next.y <= previous.y + 1e-9, `y 应单调向上（step=${step}）`);
    previous = next;
  }
}

// 5. 插值与附件匹配。
{
  assertClose(lerp(10, 30, 0.25), 15, "lerp 线性插值");
  assert(
    attachments_match(
      [{ name: "a.png", kind: "image", image_count: 0 }],
      [{ name: "a.png", kind: "image", image_count: 0 }],
    ),
    "同名同图片数应匹配",
  );
  assert(
    !attachments_match(
      [{ name: "a.png", kind: "image", image_count: 0 }],
      [{ name: "a.png", kind: "image", image_count: 2 }],
    ),
    "图片数不同不应匹配",
  );
  assert(
    !attachments_match([{ name: "a.png", kind: "image", image_count: 0 }], []),
    "数量不同不应匹配",
  );
  assert(
    !attachments_match(
      [{ name: "a.png", kind: "image", image_count: 0 }],
      [{ name: "a.png", kind: "file", image_count: 0 }],
    ),
    "同名但图片/文件类型不同不应匹配",
  );
}

// 6. 矩形比较与视口可见性。
{
  const base = { left: 10, top: 20, width: 100, height: 40 };
  assert(rects_close(base, { ...base }), "相同矩形应判定接近");
  assert(
    rects_close(base, { ...base, left: 10.4 }),
    "容差内的偏移应判定接近",
  );
  assert(
    !rects_close(base, { ...base, left: 12 }),
    "超出容差的偏移不应判定接近",
  );
  assert(rects_close(null, null), "两个 null 应判定接近");
  assert(!rects_close(base, null), "矩形与 null 不应判定接近");

  assert(is_rect_in_viewport(base, 1280, 800), "视口内矩形应可见");
  assert(
    !is_rect_in_viewport({ ...base, left: 1280 }, 1280, 800),
    "完全在右侧视口外应不可见",
  );
  assert(
    !is_rect_in_viewport({ ...base, width: 0 }, 1280, 800),
    "零宽矩形应不可见",
  );
  assert(
    is_rect_in_viewport({ ...base, left: -50 }, 1280, 800),
    "部分露出视口的矩形应可见",
  );
}

console.log("message_flight_math.test.ts: 全部断言通过");

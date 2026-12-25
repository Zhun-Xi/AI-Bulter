/**
 * 切层过渡规划纯函数自检脚本（不依赖第三方测试库）。
 *
 * 运行方式：
 *   node app/src/ui/motion/layer_transition.test.ts
 */

import { DURATION_SMOOTH, EASE_OUT } from "./curves.ts";
import {
  LAYER_TRANSITION,
  plan_layer_transition,
} from "./layer_transition.ts";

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

// 1. 下拉进历史（手势，带当前拉动位移 90px）：两层同向下行，退场多走、间距拉大、绝不交叉。
{
  const plan = plan_layer_transition({
    direction: "to_history",
    trigger: "gesture",
    offset_px: 90,
    velocity_px_ms: 0.05,
    reduced_motion: false,
  });
  assert(plan.sign === 1, "进历史方向符号为向下 +1");
  // 外层只做增量位移：手指拉出的 90px 由内层冻结保持，外层 0 → +96px，总位移 90 → 186px。
  assertClose(plan.exit.from_y_px, 0, "退场外层从 0 增量起步（内层保留 90px）");
  assertClose(
    plan.exit.to_y_px,
    LAYER_TRANSITION.exit_travel_px,
    "退场外层终点为 +96px（总位移 186px）",
  );
  assertClose(plan.enter.from_y_px, -64, "入场从上方 -64px 起步而非 -100%");
  assertClose(plan.enter.to_y_px, 0, "入场落点为 0");
  assert(
    plan.enter.from_y_px < plan.exit.from_y_px,
    "入场层起点位于退场层上方（退场总位移 90px > 入场起点 -64px）",
  );
  assert(plan.exit.to_y_px > plan.exit.from_y_px, "退场继续向下");
  assert(
    plan.exit.to_y_px - plan.enter.to_y_px >
      plan.exit.from_y_px - plan.enter.from_y_px,
    "退场层比入场层多走距离，两者间距随时间单调拉大",
  );
  assertClose(plan.enter.from_opacity, 0, "入场首帧透明");
  assertClose(plan.exit.from_opacity, 1, "退场首帧不透明");
  assert(
    plan.enter.opacity_delay_ms === 0,
    "入场透明度零延迟：松手第一帧就开始响应，不出现空屏低谷",
  );
  assert(
    plan.exit.opacity_duration_ms >= plan.enter.opacity_duration_ms,
    "退场透明度时长不短于入场，避免退场先消失造成闪白",
  );
  assert(
    plan.total_duration_ms >=
      plan.enter.opacity_delay_ms + plan.enter.opacity_duration_ms,
    "退场层卸载时间晚于入场透明度结束时间",
  );
}

// 2. 上拉回首页（手势）：方向完全镜像向上，从下方 +64px 升起。
{
  const plan = plan_layer_transition({
    direction: "to_home",
    trigger: "gesture",
    offset_px: 80,
    velocity_px_ms: 0,
    reduced_motion: false,
  });
  assert(plan.sign === -1, "回首页方向符号为向上 -1");
  assertClose(plan.exit.from_y_px, 0, "退场外层从 0 增量起步（内层保留 -80px）");
  assertClose(plan.exit.to_y_px, -96, "退场外层向上到 -96px（总位移 -176px）");
  assertClose(plan.enter.from_y_px, 64, "首页从下方 +64px 升起");
  assertClose(plan.enter.to_y_px, 0, "首页落点为 0");
  assertClose(plan.enter.transform_duration_ms, DURATION_SMOOTH, "慢松手用标准时长");
  assert(plan.enter.transform_easing === EASE_OUT, "慢松手用标准 EASE_OUT");
}

// 3. 快甩手势：时长缩短到 [200, 280] 区间，缓动使用初速度匹配曲线而非固定 EASE_OUT。
{
  const fast = plan_layer_transition({
    direction: "to_history",
    trigger: "gesture",
    offset_px: 72,
    velocity_px_ms: 2.4,
    reduced_motion: false,
  });
  assert(fast.enter.transform_duration_ms >= 200, "快甩时长不低于下限 200ms");
  assert(fast.enter.transform_duration_ms <= DURATION_SMOOTH, "快甩时长不超过 280ms");
  assert(
    fast.enter.transform_easing !== EASE_OUT &&
      fast.enter.transform_easing.startsWith("cubic-bezier(0.22,"),
    "快甩使用 velocityMatchedEasing 曲线",
  );

  const slow = plan_layer_transition({
    direction: "to_history",
    trigger: "gesture",
    offset_px: 72,
    velocity_px_ms: LAYER_TRANSITION.flick_min_velocity_px_ms - 0.01,
    reduced_motion: false,
  });
  assert(slow.enter.transform_easing === EASE_OUT, "低于快甩阈值时不强行加速度");

  const wheel = plan_layer_transition({
    direction: "to_history",
    trigger: "wheel",
    offset_px: 72,
    velocity_px_ms: 5, // 即使外部误传了速度，滚轮也不走甩动分支
    reduced_motion: false,
  });
  assert(wheel.enter.transform_easing === EASE_OUT, "滚轮提交固定使用平滑 EASE_OUT");
}

// 4. 非手势按钮切换：offset=0 也能产生柔和的同向短位移，不从整屏外飞入。
{
  const button = plan_layer_transition({
    direction: "to_home",
    trigger: "button",
    offset_px: 0,
    velocity_px_ms: 0,
    reduced_motion: false,
  });
  assertClose(button.exit.from_y_px, 0, "按钮切换退场起点为 0");
  assertClose(button.exit.to_y_px, -96, "按钮切换退场向上短漂移");
  assertClose(button.enter.from_y_px, 64, "按钮切换入场从 +64px 淡入");
  assertClose(button.exit.from_opacity, 1, "按钮切换退场首帧不透明");
  assertClose(button.enter.from_opacity, 0, "按钮切换入场首帧透明");
}

// 5. 减少动态效果：零位移、纯透明度渐变、总时长短。
{
  const reduced = plan_layer_transition({
    direction: "to_history",
    trigger: "gesture",
    offset_px: 120,
    velocity_px_ms: 3,
    reduced_motion: true,
  });
  assertClose(reduced.enter.from_y_px, 0, "reduced-motion 入场无位移");
  assertClose(reduced.exit.to_y_px, 0, "reduced-motion 退场无位移");
  assert(reduced.enter.transform_duration_ms === 0, "reduced-motion 不生成 transform 动画");
  assert(reduced.exit.transform_duration_ms === 0, "reduced-motion 退场不生成 transform 动画");
  assert(reduced.total_duration_ms <= 160, "reduced-motion 快速完成纯淡入淡出");
}

// 6. 异常输入兜底（负数 / NaN）：夹紧为非负安全值，不产生反向位移或 NaN。
{
  const dirty = plan_layer_transition({
    direction: "to_home",
    trigger: "gesture",
    offset_px: Number.NaN,
    velocity_px_ms: -3,
    reduced_motion: false,
  });
  assert(Number.isFinite(dirty.exit.from_y_px), "NaN 位移被清洗为有限数值");
  assertClose(dirty.exit.from_y_px, 0, "NaN 位移回落为 0");
  assert(dirty.enter.transform_easing === EASE_OUT, "负速度不触发快甩");
}

console.log("layer_transition.test.ts: 全部断言通过");

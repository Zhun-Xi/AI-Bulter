/**
 * 弹性滚动层提交判定自检脚本（不依赖第三方测试库）。
 *
 * 运行方式：
 *   node app/src/ui/motion/overscroll.test.ts
 */

import {
  accumulate_overscroll_wheel,
  create_overscroll_state,
  is_layer_armed,
  move_overscroll_drag,
  release_overscroll_drag,
  should_commit_layer,
} from "./overscroll.ts";

function assert(condition: unknown, message: string): asserts condition {
  if (!condition) {
    throw new Error(`断言失败：${message}`);
  }
}

const AVAIL = { top: true, bottom: true };

// 1. 默认阈值保持 72px：向后兼容原首页/历史页手势。
assert(
  should_commit_layer({
    edge: "top",
    offset_px: 72,
    raw_distance_px: 150,
    velocity_px_ms: 0,
    availability: AVAIL,
    locked: false,
  }) === true,
  "默认 72px 达到阈值应提交",
);

// 2. 自定义 90px 阈值：89.9px 不 armed、不提交；90px 才 armed、才提交。
assert(
  is_layer_armed(89.9, "top", AVAIL, false, 90) === false,
  "90px 阈值下 89.9px 不应 armed",
);
assert(
  is_layer_armed(90, "top", AVAIL, false, 90) === true,
  "达到 90px 渲染位移应 armed",
);
assert(
  should_commit_layer({
    edge: "top",
    offset_px: 89.9,
    raw_distance_px: 400,
    velocity_px_ms: -2.5,
    availability: AVAIL,
    locked: false,
    commit_distance_px: 90,
    disable_flick_commit: true,
  }) === false,
  "禁用甩动后 89.9px 即使高速甩动也不提交",
);

// 3. release_overscroll_drag：高速甩动但渲染位移 < 90px 回弹，>= 90px 提交。
{
  const started = {
    ...create_overscroll_state(),
    phase: "drag" as const,
    edge: "top" as const,
    raw_distance_px: 180,
    offset_px: 80,
  };
  const released = release_overscroll_drag(started, {
    velocity_px_ms: -3.0,
    availability: AVAIL,
    now_ms: 1000,
    commit_distance_px: 90,
    disable_flick_commit: true,
    top_edge_push_up: true,
  });
  assert(released.decision === "rebound", "位移 < 90px 应回弹（禁用甩动捷径）");
}

// 4. move_overscroll_drag 透传自定义阈值。
{
  const started = {
    ...create_overscroll_state(),
    phase: "drag" as const,
    edge: "top" as const,
  };
  const moved = move_overscroll_drag(started, {
    // rubberband(110) = 24200 / 280.5 ≈ 86.27px，未达 90；raw=120 时 offset ≈ 92.3px 达标。
    raw_distance_px: 110,
    availability: AVAIL,
    now_ms: 1000,
    commit_distance_px: 90,
  });
  assert(moved.armed === false, "渲染位移 < 90px 时拖拽不 armed");
}

// 5. 滚轮累计也必须按自定义 90px 阈值提交，不得沿用 72px。
{
  let state = create_overscroll_state();
  let now = 1000;
  const feed = (delta: number) => {
    now += 20;
    const res = accumulate_overscroll_wheel(state, {
      edge: "top",
      delta_px: delta,
      availability: AVAIL,
      now_ms: now,
      commit_distance_px: 90,
    });
    state = res.state;
    return res.committed;
  };
  // raw=100 → offset=80px（已超过旧默认阈值 72px，但未达自定义 90px），必须先不触发。
  assert(feed(100) === false, "滚轮累计超过 72px 但未达 90px 不应提交");
  assert(feed(10) === false, "继续小幅滚动累计 86px 仍未达 90px 不应提交");
  assert(feed(20) === true, "滚轮累计跨过 90px 渲染位移应立即提交");
}

console.log("overscroll.test.ts: 全部断言通过");

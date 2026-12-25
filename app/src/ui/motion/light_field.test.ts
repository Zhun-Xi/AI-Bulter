/**
 * 光场纯数学与生命周期自检脚本。
 *
 * 仓库当前没有前端测试运行器，因此本文件不依赖任何第三方测试库：
 * 可直接用 Node 原生 TypeScript 支持运行：
 *   node app/src/ui/motion/light_field.test.ts
 * 同时也会被 `tsc` 纳入类型检查。
 */

import {
  LIGHT_FIELD_CONFIG,
  LightFieldEngine,
  computeDistanceAttenuation,
  distancePointToRect,
  evaluatePulseEnvelope,
  evaluateReleaseEnvelope,
  selectTopLightsForRect,
  type ActiveLightView,
  type LightFieldRuntime,
  type LightRect,
  type LightReceiverElement,
} from "./light_field.ts";

function assert(condition: unknown, message: string): asserts condition {
  if (!condition) {
    throw new Error(`断言失败：${message}`);
  }
}

function assertClose(actual: number, expected: number, tolerance: number, message: string): void {
  assert(
    Math.abs(actual - expected) <= tolerance,
    `${message}（期望 ${expected}，实际 ${actual}）`,
  );
}

function createActiveLight(overrides: Partial<ActiveLightView> = {}): ActiveLightView {
  return {
    id: "light",
    group: "global",
    kind: "pulse",
    x: 50,
    y: 40,
    rgb: null,
    intensity: 1,
    rim_radius: LIGHT_FIELD_CONFIG.default_rim_radius_px,
    bleed_radius: LIGHT_FIELD_CONFIG.default_bleed_radius_px,
    source_el: null,
    ...overrides,
  };
}

function testPulseEnvelope(): void {
  const { pulse_attack_ms: attack, pulse_decay_ms: decay } = LIGHT_FIELD_CONFIG;
  assert(evaluatePulseEnvelope(-1) === 0, "负时间应返回 0");
  assert(evaluatePulseEnvelope(0) === 0, "t=0 应返回 0");
  assertClose(evaluatePulseEnvelope(attack), 1, 1e-9, "attack 结束应精确达峰 1.0");
  assertClose(evaluatePulseEnvelope(attack * 0.5), 0.5, 1e-9, "起辉中点为 0.5，应平滑渐变而非瞬间亮起");
  assert(evaluatePulseEnvelope(attack * 0.1) < 0.05, "起辉起点应极软");
  assert(evaluatePulseEnvelope(attack + decay) === 0, "总时长结束应严格归零");
  assert(evaluatePulseEnvelope(attack + decay + 50) === 0, "超时后持续为 0");

  const a = evaluatePulseEnvelope(attack + 20);
  const b = evaluatePulseEnvelope(attack + 120);
  const c = evaluatePulseEnvelope(attack + 300);
  assert(a > b && b > c && c > 0, "衰减段应严格单调递减");
  assert(evaluatePulseEnvelope(30) > 0, "起辉段应大于 0");
  assertClose(evaluateReleaseEnvelope(0), 1, 1e-9, "连续光源松手瞬间应保持峰值");
  assert(evaluateReleaseEnvelope(LIGHT_FIELD_CONFIG.continuous_release_ms) === 0, "连续光源消退结束应为 0");
}

function testDistanceMath(): void {
  const rect: LightRect = { left: 10, top: 20, right: 110, bottom: 70 };
  assertClose(distancePointToRect(50, 40, rect), 0, 1e-9, "矩形内距离应为 0");
  assertClose(distancePointToRect(-10, 35, rect), 20, 1e-9, "左侧正对方向应为垂直距离");
  assertClose(distancePointToRect(50, -5, rect), 25, 1e-9, "上方正对方向应为垂直距离");
  assertClose(
    distancePointToRect(-10, -10, rect),
    Math.hypot(20, 30),
    1e-9,
    "左上角外应为到最近顶点的欧氏距离",
  );

  assertClose(computeDistanceAttenuation(0, 200), 1, 1e-9, "距离为 0 时衰减应为 1");
  assert(computeDistanceAttenuation(200, 200) === 0, "到达半径边界应归零");
  const mid = computeDistanceAttenuation(100, 200);
  assert(mid > 0 && mid < 1, "半径中点应处于 0 与 1 之间");
  assert(computeDistanceAttenuation(100, 200) > computeDistanceAttenuation(150, 200), "距离越远衰减越低");
}

function testSlotSelection(): void {
  const rect: LightRect = { left: 0, top: 0, right: 100, bottom: 60 };
  const epsilon = LIGHT_FIELD_CONFIG.intensity_epsilon;

  const far = createActiveLight({ id: "far", x: 500, y: 30, intensity: 1 });
  assert(
    selectTopLightsForRect([far], rect, 2).length === 0,
    "超出最大照射半径的光源应被裁剪",
  );

  const lights = [
    createActiveLight({ id: "low", x: 20, y: 20, intensity: 0.5 }),
    createActiveLight({ id: "high", x: 30, y: 30, intensity: 0.9 }),
    createActiveLight({ id: "mid", x: 40, y: 40, intensity: 0.7 }),
  ];
  const slots = selectTopLightsForRect(lights, rect, 2);
  assert(slots.length === 2, "3 个并发光源只保留 2 个槽位");
  assert(slots[0]?.light_id === "high", "槽位 0 应为有效能量最高者");
  assert(slots[1]?.light_id === "mid", "槽位 1 应为有效能量次高者");
  assertClose(slots[0]?.x ?? 0, 30, 1e-9, "槽位局部 x 应为光源视口坐标减 rect.left");
  assertClose(slots[1]?.y ?? 0, 40, 1e-9, "槽位局部 y 应为光源视口坐标减 rect.top");

  const too_weak = createActiveLight({ id: "weak", x: 50, y: 30, intensity: epsilon * 0.5 });
  assert(selectTopLightsForRect([too_weak], rect, 2).length === 0, "低于阈值的槽位应清零");

  const modal = createActiveLight({ id: "modal", group: "modal", x: 50, y: 30, intensity: 1 });
  assert(
    selectTopLightsForRect([modal], rect, 2, "global").length === 0,
    "不同 group 的光源不应互相串光",
  );
}

interface FakeReceiver extends LightReceiverElement {
  style_map: Map<string, string>;
  attrs: Map<string, string>;
}

function createFakeReceiver(rect: LightRect): FakeReceiver {
  const style_map = new Map<string, string>();
  const attrs = new Map<string, string>();
  return {
    style_map,
    attrs,
    style: {
      setProperty(property, value) {
        style_map.set(property, value);
      },
      removeProperty(property) {
        style_map.delete(property);
      },
    },
    setAttribute(name, value) {
      attrs.set(name, value);
    },
    removeAttribute(name) {
      attrs.delete(name);
    },
    getBoundingClientRect() {
      return { ...rect };
    },
  };
}

function createFakeRuntime() {
  const state = {
    now: 0,
    scheduled: null as (() => void) | null,
    schedule_count: 0,
  };
  const runtime: LightFieldRuntime = {
    now: () => state.now,
    schedule_frame(callback) {
      state.schedule_count += 1;
      state.scheduled = callback;
      return state.schedule_count;
    },
    cancel_frame() {
      // 测试中 tick 从内部自然收尾，不需要取消。
    },
    subscribe_layout_change() {
      return () => {};
    },
  };
  return {
    runtime,
    set_now(value: number): void {
      state.now = value;
    },
    get_schedule_count(): number {
      return state.schedule_count;
    },
    has_scheduled(): boolean {
      return state.scheduled !== null;
    },
    run_next_frame(): void {
      const callback = state.scheduled;
      state.scheduled = null;
      if (callback) {
        callback();
      }
    },
  };
}

function testEngineLifecycle(): void {
  const fake = createFakeRuntime();
  const engine = new LightFieldEngine(fake.runtime);
  const receiver = createFakeReceiver({ left: 100, top: 100, right: 200, bottom: 160 });
  const unsubscribe = engine.registerReceiver(receiver, "global");
  assert(fake.get_schedule_count() === 0, "无光源时注册接收者不应启动 rAF");

  engine.emitPulse({ kind: "pulse", x: 80, y: 130, intensity: 1 });
  assert(fake.get_schedule_count() === 1, "激发脉冲后应调度一帧");
  assert(fake.has_scheduled(), "应存在待执行帧");

  fake.set_now(LIGHT_FIELD_CONFIG.pulse_attack_ms);
  fake.run_next_frame();
  assert(receiver.attrs.get("data-lf-active") === "1", "达峰帧应点亮 data-lf-active");
  assert(receiver.style_map.has("--lf-0-x"), "应写入槽位局部坐标变量");
  assert(receiver.style_map.has("--lf-0-i"), "应写入槽位强度变量");
  assert(fake.get_schedule_count() === 2, "脉冲未结束时应继续调度下一帧");

  fake.set_now(
    LIGHT_FIELD_CONFIG.pulse_attack_ms + LIGHT_FIELD_CONFIG.pulse_decay_ms + 1,
  );
  fake.run_next_frame();
  assert(receiver.attrs.has("data-lf-active") === false, "脉冲结束后应移除 data-lf-active");
  assert(receiver.style_map.size === 0, "脉冲结束后应清除全部残余变量");
  assert(fake.has_scheduled() === false, "所有脉冲结束后引擎应自动停止调度");
  assert(fake.get_schedule_count() === 2, "自动休眠后不应再新增 rAF");

  // 连续光源：起辉同样渐变，松手后按连续消退时长归零并自动休眠。
  fake.set_now(1000);
  engine.updateContinuous("tab-pill", { x: 150, y: 130 });
  assert(fake.get_schedule_count() === 3, "连续光源激活应调度帧");
  fake.set_now(1000 + LIGHT_FIELD_CONFIG.pulse_attack_ms);
  fake.run_next_frame();
  assert(receiver.attrs.get("data-lf-active") === "1", "连续光源起辉完成后应点亮接收者");
  engine.releaseContinuous("tab-pill");
  fake.set_now(
    1000 + LIGHT_FIELD_CONFIG.pulse_attack_ms + LIGHT_FIELD_CONFIG.continuous_release_ms + 1,
  );
  fake.run_next_frame();
  assert(receiver.attrs.has("data-lf-active") === false, "连续光源消退后应移除受光属性");
  assert(receiver.style_map.size === 0, "连续光源消退后应清除残余变量");
  assert(fake.has_scheduled() === false, "连续光源消退后应自动停止调度");

  unsubscribe();
}

export function run_light_field_tests(): void {
  testPulseEnvelope();
  testDistanceMath();
  testSlotSelection();
  testEngineLifecycle();
  console.log("light_field tests passed");
}

run_light_field_tests();

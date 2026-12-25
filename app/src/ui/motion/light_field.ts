/**
 * 全局 2.5D UI 点光源联动系统（Light Field）核心引擎。
 *
 * 分层约定：
 * - 本文件属于 L2（ui/motion），只包含纯数学与光场调度，不写视觉样式；
 * - 光源由壳层 / 特性层通过 `useLightEmitter` 触发，受光层由 `LiquidGlassSurface`
 *   通过 `useLightReceiver` 注册；业务页面不得自起 rAF 或手写径向渐变光照；
 * - 视觉颜色、混合模式与衰减曲线全部走 `styles.css` 中的光场语义令牌。
 */

export const LIGHT_FIELD_CONFIG = {
  /** 单受光组件最大并发光源槽位数 */
  max_slots: 2,
  /** 瞬态脉冲起辉时长（ms）：平滑渐变升亮，避免瞬间闪出 */
  pulse_attack_ms: 200,
  /** 瞬态脉冲余晖衰减时长（ms）：柔和指数回落 */
  pulse_decay_ms: 380,
  /** 脉冲衰减指数（越大收尾越干脆） */
  pulse_decay_power: 2.2,
  /** 连续移动光源（如拖动滑块）松手后的消退时长（ms） */
  continuous_release_ms: 220,
  /** 默认边缘高光照射半径（px） */
  default_rim_radius_px: 220,
  /** 默认内部漫反射照射半径（px） */
  default_bleed_radius_px: 260,
  /** 超过此强度阈值才点亮，低于则视为归零 */
  intensity_epsilon: 0.005,
  /** 空间裁剪外扩余量（px） */
  cull_padding_px: 24,
  /** 接收者 rect 缓存有效期（ms），避免每帧强刷布局 */
  rect_cache_ttl_ms: 120,
} as const;

export type LightSourceKind = "pulse" | "continuous";

export interface LightSourceInput {
  /** 唯一标识；连续光源用固定 id 以便更新坐标 */
  id?: string;
  /** 光场作用域，默认 "global"（浮层 Sheet/Alert 可使用独立作用域避免穿透遮罩） */
  group?: string;
  kind: LightSourceKind;
  /** 视口坐标（px，与 getBoundingClientRect 对齐） */
  x: number;
  y: number;
  /** 可选自定义 RGB（空格分隔，如 "255 138 36"）；不传则走主题令牌 */
  rgb?: string;
  /** 峰值强度倍率（默认 1.0，范围 0..1.5） */
  intensity?: number;
  /** 边缘高光半径（px），默认 220 */
  rim_radius?: number;
  /** 内部漫反射半径（px），默认 260 */
  bleed_radius?: number;
  /** 发射者自身的 DOM 元素（可选：用于区分自发光与受光，避免自身描边过曝） */
  source_el?: HTMLElement | null;
}

export interface LightRect {
  left: number;
  top: number;
  right: number;
  bottom: number;
}

/** 当前帧内某个活跃光源的快照（强度已乘上时间包络）。 */
export interface ActiveLightView {
  id: string;
  group: string;
  kind: LightSourceKind;
  x: number;
  y: number;
  rgb: string | null;
  /** 当前强度（峰值 × 包络） */
  intensity: number;
  rim_radius: number;
  bleed_radius: number;
  source_el: HTMLElement | null;
}

export interface LightSlot {
  light_id: string;
  /** 接收者局部坐标（视口坐标减去 rect.left / rect.top） */
  x: number;
  y: number;
  /** 有效强度（当前强度 × 距离衰减） */
  intensity: number;
  rgb: string | null;
  rim_radius: number;
  bleed_radius: number;
}

/** 受光节点所需的最小 DOM 能力集合，便于引擎脱离真实 DOM 做单测。 */
export interface LightReceiverElement {
  style: {
    setProperty(property: string, value: string): void;
    removeProperty(property: string): void;
  };
  setAttribute(name: string, value: string): void;
  removeAttribute(name: string): void;
  getBoundingClientRect(): LightRect;
}

export interface LightFieldRuntime {
  now(): number;
  schedule_frame(callback: () => void): number;
  cancel_frame(id: number): void;
  subscribe_layout_change(on_change: () => void): () => void;
}

function clamp(value: number, min: number, max: number): number {
  if (!Number.isFinite(value)) {
    return min;
  }
  return Math.min(max, Math.max(min, value));
}

/** 平滑起辉包络：对称 smoothstep，0 → 1 渐变升亮。 */
export function evaluateRampEnvelope(
  elapsed_ms: number,
  ramp_ms: number,
): number {
  if (!Number.isFinite(elapsed_ms) || elapsed_ms <= 0) {
    return 0;
  }
  if (!Number.isFinite(ramp_ms) || ramp_ms <= 0) {
    return 1;
  }
  const t = clamp(elapsed_ms / ramp_ms, 0, 1);
  return t * t * (3 - 2 * t);
}

/**
 * 瞬态脉冲包络：
 * - elapsed < 0 → 0
 * - 起辉段对称 smoothstep 平滑渐变亮起
 * - 余晖段按幂次柔和衰减到 0
 */
export function evaluatePulseEnvelope(
  elapsed_ms: number,
  attack_ms: number = LIGHT_FIELD_CONFIG.pulse_attack_ms,
  decay_ms: number = LIGHT_FIELD_CONFIG.pulse_decay_ms,
  power: number = LIGHT_FIELD_CONFIG.pulse_decay_power,
): number {
  if (!Number.isFinite(elapsed_ms) || elapsed_ms <= 0) {
    return 0;
  }
  const safe_attack = Math.max(0, attack_ms);
  const safe_decay = Math.max(0, decay_ms);
  if (safe_attack > 0 && elapsed_ms < safe_attack) {
    // 起辉段使用对称 smoothstep：起点极软、中段平滑加速、到达峰值时斜率归零，
    // 形成「渐变亮起」而不是一帧内跳亮。
    return evaluateRampEnvelope(elapsed_ms, safe_attack);
  }
  const decay_elapsed = elapsed_ms - safe_attack;
  if (decay_elapsed >= safe_decay) {
    return 0;
  }
  if (safe_decay <= 0) {
    return 0;
  }
  const remaining = 1 - decay_elapsed / safe_decay;
  return Math.pow(remaining, power);
}

/** 连续移动光源松手后的柔和消退包络。 */
export function evaluateReleaseEnvelope(
  elapsed_ms: number,
  release_ms: number = LIGHT_FIELD_CONFIG.continuous_release_ms,
): number {
  if (!Number.isFinite(elapsed_ms) || elapsed_ms <= 0) {
    return 1;
  }
  if (!Number.isFinite(release_ms) || release_ms <= 0) {
    return 0;
  }
  const t = clamp(elapsed_ms / release_ms, 0, 1);
  const remaining = 1 - t;
  return remaining * remaining;
}

/** 点 (px, py) 到矩形包围盒的最短欧氏距离；点在矩形内返回 0。 */
export function distancePointToRect(px: number, py: number, rect: LightRect): number {
  const dx = Math.max(rect.left - px, 0, px - rect.right);
  const dy = Math.max(rect.top - py, 0, py - rect.bottom);
  return Math.hypot(dx, dy);
}

/** 反向 Hermite smoothstep 衰减：近邻极亮、次邻柔和、到达半径边界严格归零。 */
export function computeDistanceAttenuation(d_min: number, max_radius: number): number {
  if (!Number.isFinite(max_radius) || max_radius <= 0) {
    return d_min <= 0 ? 1 : 0;
  }
  if (!Number.isFinite(d_min) || d_min <= 0) {
    return 1;
  }
  const t = clamp(d_min / max_radius, 0, 1);
  const remaining = 1 - t;
  return remaining * remaining * (1 + 2 * t);
}

/**
 * 为单个接收者挑选最多 `max_slots` 个有效光源并映射为局部坐标槽位。
 *
 * - 超出最大照射半径的光源自动裁剪；
 * - 过滤有效能量低于 `intensity_epsilon` 的光源；
 * - 按有效能量降序取前 N 个，保证快速连点时高能光源优先占槽。
 */
export function selectTopLightsForRect(
  lights: readonly ActiveLightView[],
  rect: LightRect,
  max_slots: number = LIGHT_FIELD_CONFIG.max_slots,
  group?: string,
): LightSlot[] {
  if (max_slots <= 0 || lights.length === 0) {
    return [];
  }
  const candidates: Array<LightSlot & { effective: number }> = [];
  for (const light of lights) {
    if (group !== undefined && light.group !== group) {
      continue;
    }
    if (!Number.isFinite(light.intensity) || light.intensity <= 0) {
      continue;
    }
    const max_radius = Math.max(light.rim_radius, light.bleed_radius);
    const d_min = distancePointToRect(light.x, light.y, rect);
    if (d_min > max_radius + LIGHT_FIELD_CONFIG.cull_padding_px) {
      continue;
    }
    const attenuation = computeDistanceAttenuation(d_min, max_radius);
    const effective = light.intensity * attenuation;
    if (effective < LIGHT_FIELD_CONFIG.intensity_epsilon) {
      continue;
    }
    candidates.push({
      light_id: light.id,
      x: light.x - rect.left,
      y: light.y - rect.top,
      intensity: effective,
      rgb: light.rgb,
      rim_radius: light.rim_radius,
      bleed_radius: light.bleed_radius,
      effective,
    });
  }
  candidates.sort((a, b) => b.effective - a.effective);
  return candidates.slice(0, max_slots).map(({ effective: _effective, ...slot }) => slot);
}

interface PulseLightRecord {
  id: string;
  group: string;
  kind: "pulse";
  x: number;
  y: number;
  rgb: string | null;
  peak: number;
  rim_radius: number;
  bleed_radius: number;
  source_el: HTMLElement | null;
  started_at: number;
}

interface ContinuousLightRecord {
  id: string;
  group: string;
  kind: "continuous";
  x: number;
  y: number;
  rgb: string | null;
  peak: number;
  rim_radius: number;
  bleed_radius: number;
  source_el: HTMLElement | null;
  /** 开始激活时刻；起辉段按 smoothstep 从 0 渐变到峰值 */
  activated_at: number;
  /** 松手时刻与松手瞬间的当前强度，用于柔和消退 */
  released_at: number | null;
  release_from: number;
}

type LightRecord = PulseLightRecord | ContinuousLightRecord;

interface ReceiverRecord {
  id: number;
  el: LightReceiverElement;
  group: string;
  rect: LightRect | null;
  measured_at: number;
  rect_epoch: number;
  active: boolean;
  slot_count: number;
  emit_active: boolean;
}

function normalizeRgb(value: string | undefined | null): string | null {
  if (value === undefined || value === null) {
    return null;
  }
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : null;
}

function normalizePeak(value: number | undefined): number {
  if (value === undefined) {
    return 1;
  }
  return clamp(value, 0, 1.5);
}

function normalizeRadius(value: number | undefined, fallback: number): number {
  if (value === undefined || !Number.isFinite(value)) {
    return fallback;
  }
  return Math.max(1, value);
}

function normalizeCoordinate(value: number): number {
  return Number.isFinite(value) ? value : 0;
}

function sourceContains(source_el: HTMLElement, receiver_el: LightReceiverElement): boolean {
  const candidate = source_el as unknown as { contains?: (node: unknown) => boolean };
  if (typeof candidate.contains !== "function") {
    return false;
  }
  return candidate.contains(receiver_el as unknown as Node);
}

function writeSlotVariables(el: LightReceiverElement, slot_index: number, slot: LightSlot): void {
  const prefix = `--lf-${slot_index}-`;
  el.style.setProperty(`${prefix}x`, `${slot.x.toFixed(1)}px`);
  el.style.setProperty(`${prefix}y`, `${slot.y.toFixed(1)}px`);
  el.style.setProperty(`${prefix}i`, slot.intensity.toFixed(3));
  el.style.setProperty(`${prefix}rim-r`, `${slot.rim_radius.toFixed(1)}px`);
  el.style.setProperty(`${prefix}bleed-r`, `${slot.bleed_radius.toFixed(1)}px`);
  if (slot.rgb) {
    el.style.setProperty(`${prefix}rgb`, slot.rgb);
  } else {
    el.style.removeProperty(`${prefix}rgb`);
  }
}

const SLOT_VARIABLE_SUFFIXES = ["x", "y", "i", "rim-r", "bleed-r", "rgb"] as const;

function clearSlotVariables(el: LightReceiverElement, slot_index: number): void {
  const prefix = `--lf-${slot_index}-`;
  for (const suffix of SLOT_VARIABLE_SUFFIXES) {
    el.style.removeProperty(`${prefix}${suffix}`);
  }
}

function writeEmitterVariables(
  el: LightReceiverElement,
  x: number,
  y: number,
  intensity: number,
  rgb: string | null,
): void {
  el.style.setProperty("--lf-emit-x", `${x.toFixed(1)}px`);
  el.style.setProperty("--lf-emit-y", `${y.toFixed(1)}px`);
  el.style.setProperty("--lf-emit-i", intensity.toFixed(3));
  if (rgb) {
    el.style.setProperty("--lf-emit-rgb", rgb);
  } else {
    el.style.removeProperty("--lf-emit-rgb");
  }
}

function clearEmitterVariables(el: LightReceiverElement): void {
  el.style.removeProperty("--lf-emit-x");
  el.style.removeProperty("--lf-emit-y");
  el.style.removeProperty("--lf-emit-i");
  el.style.removeProperty("--lf-emit-rgb");
}

function createDefaultRuntime(): LightFieldRuntime {
  return {
    now() {
      return typeof performance !== "undefined" ? performance.now() : Date.now();
    },
    schedule_frame(callback) {
      if (typeof requestAnimationFrame === "function") {
        return requestAnimationFrame(() => callback());
      }
      return 0;
    },
    cancel_frame(id) {
      if (typeof cancelAnimationFrame === "function") {
        cancelAnimationFrame(id);
      }
    },
    subscribe_layout_change(on_change) {
      if (typeof window === "undefined") {
        return () => {};
      }
      const notify = (): void => on_change();
      window.addEventListener("scroll", notify, { capture: true, passive: true });
      window.addEventListener("resize", notify, { passive: true });
      return () => {
        window.removeEventListener("scroll", notify, true);
        window.removeEventListener("resize", notify);
      };
    },
  };
}

/**
 * 光场引擎：管理接收者注册表、光源生命周期、读写分离渲染与自动休眠。
 *
 * 静置时不会持有任何 rAF；所有光源自然衰减归零后清除最后一批受光节点属性并停止调度。
 */
export class LightFieldEngine {
  private readonly runtime: LightFieldRuntime;
  private readonly lights = new Map<string, LightRecord>();
  private readonly receivers = new Map<number, ReceiverRecord>();
  private next_receiver_id = 1;
  private next_light_id = 1;
  private raf_id: number | null = null;
  private layout_epoch = 0;
  private layout_unsubscribe: (() => void) | null = null;

  constructor(runtime: Partial<LightFieldRuntime> = {}) {
    const base = createDefaultRuntime();
    this.runtime = {
      now: runtime.now ?? base.now,
      schedule_frame: runtime.schedule_frame ?? base.schedule_frame,
      cancel_frame: runtime.cancel_frame ?? base.cancel_frame,
      subscribe_layout_change:
        runtime.subscribe_layout_change ?? base.subscribe_layout_change,
    };
  }

  /** 注册一个受光玻璃节点，返回注销函数。 */
  registerReceiver(el: LightReceiverElement, group = "global"): () => void {
    const id = this.next_receiver_id++;
    const record: ReceiverRecord = {
      id,
      el,
      group,
      rect: null,
      measured_at: 0,
      rect_epoch: -1,
      active: false,
      slot_count: 0,
      emit_active: false,
    };
    this.receivers.set(id, record);
    if (!this.layout_unsubscribe) {
      this.layout_unsubscribe = this.runtime.subscribe_layout_change(() => {
        this.layout_epoch += 1;
      });
    }
    if (this.lights.size > 0) {
      this.ensureLoop();
    }
    return () => {
      const current = this.receivers.get(id);
      if (!current) {
        return;
      }
      this.resetReceiver(current);
      this.receivers.delete(id);
      if (this.receivers.size === 0 && this.layout_unsubscribe) {
        this.layout_unsubscribe();
        this.layout_unsubscribe = null;
      }
    };
  }

  /** 激发一次瞬态脉冲点光源，返回光源 id。 */
  emitPulse(input: LightSourceInput): string {
    const id = input.id ?? `lf-pulse-${this.next_light_id++}`;
    const peak = normalizePeak(input.intensity);
    if (peak <= 0) {
      return id;
    }
    this.lights.delete(id);
    const record: PulseLightRecord = {
      id,
      group: input.group ?? "global",
      kind: "pulse",
      x: normalizeCoordinate(input.x),
      y: normalizeCoordinate(input.y),
      rgb: normalizeRgb(input.rgb),
      peak,
      rim_radius: normalizeRadius(
        input.rim_radius,
        LIGHT_FIELD_CONFIG.default_rim_radius_px,
      ),
      bleed_radius: normalizeRadius(
        input.bleed_radius,
        LIGHT_FIELD_CONFIG.default_bleed_radius_px,
      ),
      source_el: input.source_el ?? null,
      started_at: this.runtime.now(),
    };
    this.lights.set(id, record);
    this.ensureLoop();
    return id;
  }

  /** 创建或移动一个连续光源；重复使用同一 id 可逐帧更新坐标。 */
  updateContinuous(id: string, input: Omit<LightSourceInput, "id" | "kind">): void {
    const existing = this.lights.get(id);
    const now = this.runtime.now();
    if (existing && existing.kind === "continuous") {
      existing.x = normalizeCoordinate(input.x);
      existing.y = normalizeCoordinate(input.y);
      if (input.group !== undefined) {
        existing.group = input.group;
      }
      if (input.rgb !== undefined) {
        existing.rgb = normalizeRgb(input.rgb);
      }
      if (input.intensity !== undefined) {
        existing.peak = normalizePeak(input.intensity);
      }
      if (input.rim_radius !== undefined) {
        existing.rim_radius = normalizeRadius(
          input.rim_radius,
          LIGHT_FIELD_CONFIG.default_rim_radius_px,
        );
      }
      if (input.bleed_radius !== undefined) {
        existing.bleed_radius = normalizeRadius(
          input.bleed_radius,
          LIGHT_FIELD_CONFIG.default_bleed_radius_px,
        );
      }
      if (input.source_el !== undefined) {
        existing.source_el = input.source_el;
      }
      // 若从上一次松手消退中重新激活，重新走一遍渐变起辉。
      if (existing.released_at !== null) {
        existing.activated_at = now;
        existing.release_from = 0;
      }
      existing.released_at = null;
      this.ensureLoop();
      return;
    }

    const peak = normalizePeak(input.intensity);
    if (peak <= 0) {
      return;
    }
    if (existing) {
      this.lights.delete(id);
    }
    const record: ContinuousLightRecord = {
      id,
      group: input.group ?? "global",
      kind: "continuous",
      x: normalizeCoordinate(input.x),
      y: normalizeCoordinate(input.y),
      rgb: normalizeRgb(input.rgb),
      peak,
      rim_radius: normalizeRadius(
        input.rim_radius,
        LIGHT_FIELD_CONFIG.default_rim_radius_px,
      ),
      bleed_radius: normalizeRadius(
        input.bleed_radius,
        LIGHT_FIELD_CONFIG.default_bleed_radius_px,
      ),
      source_el: input.source_el ?? null,
      activated_at: now,
      released_at: null,
      release_from: 0,
    };
    this.lights.set(id, record);
    this.ensureLoop();
  }

  /** 连续光源松手：从当前强度开始柔和消退并在持续时长结束后自动回收。 */
  releaseContinuous(id: string): void {
    const existing = this.lights.get(id);
    if (!existing || existing.kind !== "continuous" || existing.released_at !== null) {
      return;
    }
    const now = this.runtime.now();
    const ramp = evaluateRampEnvelope(now - existing.activated_at, LIGHT_FIELD_CONFIG.pulse_attack_ms);
    existing.release_from = existing.peak * ramp;
    existing.released_at = now;
    this.ensureLoop();
  }

  private ensureLoop(): void {
    if (this.raf_id !== null) {
      return;
    }
    this.raf_id = this.runtime.schedule_frame(() => {
      this.raf_id = null;
      this.tick();
    });
  }

  private reconcileLights(now: number): ActiveLightView[] {
    const views: ActiveLightView[] = [];
    for (const [id, light] of this.lights) {
      if (light.kind === "pulse") {
        const elapsed = now - light.started_at;
        const total = LIGHT_FIELD_CONFIG.pulse_attack_ms + LIGHT_FIELD_CONFIG.pulse_decay_ms;
        if (elapsed >= total) {
          this.lights.delete(id);
          continue;
        }
        const intensity =
          light.peak * evaluatePulseEnvelope(
            elapsed,
            LIGHT_FIELD_CONFIG.pulse_attack_ms,
            LIGHT_FIELD_CONFIG.pulse_decay_ms,
            LIGHT_FIELD_CONFIG.pulse_decay_power,
          );
        if (intensity <= 0) {
          continue;
        }
        views.push({
          id,
          group: light.group,
          kind: "pulse",
          x: light.x,
          y: light.y,
          rgb: light.rgb,
          intensity,
          rim_radius: light.rim_radius,
          bleed_radius: light.bleed_radius,
          source_el: light.source_el,
        });
        continue;
      }

      if (light.released_at !== null) {
        const elapsed = now - light.released_at;
        if (elapsed >= LIGHT_FIELD_CONFIG.continuous_release_ms) {
          this.lights.delete(id);
          continue;
        }
        const intensity = light.release_from * evaluateReleaseEnvelope(elapsed);
        if (intensity <= 0) {
          continue;
        }
        views.push({
          id,
          group: light.group,
          kind: "continuous",
          x: light.x,
          y: light.y,
          rgb: light.rgb,
          intensity,
          rim_radius: light.rim_radius,
          bleed_radius: light.bleed_radius,
          source_el: light.source_el,
        });
        continue;
      }

      if (light.peak <= 0) {
        continue;
      }
      const ramp_elapsed = now - light.activated_at;
      const ramp = evaluateRampEnvelope(ramp_elapsed, LIGHT_FIELD_CONFIG.pulse_attack_ms);
      const intensity = light.peak * ramp;
      if (intensity <= 0) {
        continue;
      }
      views.push({
        id,
        group: light.group,
        kind: "continuous",
        x: light.x,
        y: light.y,
        rgb: light.rgb,
        intensity,
        rim_radius: light.rim_radius,
        bleed_radius: light.bleed_radius,
        source_el: light.source_el,
      });
    }
    return views;
  }

  private tick(): void {
    const now = this.runtime.now();
    const views = this.reconcileLights(now);

    if (this.lights.size === 0) {
      this.resetActiveReceivers();
      return;
    }
    if (views.length === 0) {
      this.resetActiveReceivers();
      this.ensureLoop();
      return;
    }

    const groups = new Map<string, ActiveLightView[]>();
    for (const view of views) {
      const list = groups.get(view.group);
      if (list) {
        list.push(view);
      } else {
        groups.set(view.group, [view]);
      }
    }

    // 读阶段：批量测量过期或布局已变化的接收者，期间不做任何样式写入。
    const epoch = this.layout_epoch;
    for (const receiver of this.receivers.values()) {
      if (!groups.has(receiver.group)) {
        continue;
      }
      const needs_measure =
        receiver.rect === null ||
        receiver.rect_epoch !== epoch ||
        now - receiver.measured_at >= LIGHT_FIELD_CONFIG.rect_cache_ttl_ms;
      if (!needs_measure) {
        continue;
      }
      const box = receiver.el.getBoundingClientRect();
      receiver.rect = {
        left: box.left,
        top: box.top,
        right: box.right,
        bottom: box.bottom,
      };
      receiver.measured_at = now;
      receiver.rect_epoch = epoch;
    }

    // 写阶段：统一写入 CSS 变量与状态属性，样式写入不会触发新的布局读取。
    for (const receiver of this.receivers.values()) {
      const group_lights = groups.get(receiver.group);
      const rect = receiver.rect;
      if (!group_lights || !rect) {
        if (receiver.active || receiver.emit_active) {
          this.resetReceiver(receiver);
        }
        continue;
      }

      const regular_lights: ActiveLightView[] = [];
      let self_light: ActiveLightView | null = null;
      for (const light of group_lights) {
        if (light.source_el && sourceContains(light.source_el, receiver.el)) {
          if (!self_light || light.intensity > self_light.intensity) {
            self_light = light;
          }
          continue;
        }
        regular_lights.push(light);
      }

      const slots = selectTopLightsForRect(
        regular_lights,
        rect,
        LIGHT_FIELD_CONFIG.max_slots,
        receiver.group,
      );

      if (slots.length > 0) {
        for (let i = 0; i < slots.length; i += 1) {
          const slot = slots[i];
          if (slot) {
            writeSlotVariables(receiver.el, i, slot);
          }
        }
        if (receiver.slot_count > slots.length) {
          for (let i = slots.length; i < receiver.slot_count; i += 1) {
            clearSlotVariables(receiver.el, i);
          }
        }
        receiver.slot_count = slots.length;
        if (!receiver.active) {
          receiver.el.setAttribute("data-lf-active", "1");
          receiver.active = true;
        }
      } else if (receiver.active) {
        for (let i = 0; i < receiver.slot_count; i += 1) {
          clearSlotVariables(receiver.el, i);
        }
        receiver.slot_count = 0;
        receiver.el.removeAttribute("data-lf-active");
        receiver.active = false;
      }

      if (self_light && self_light.intensity >= LIGHT_FIELD_CONFIG.intensity_epsilon) {
        writeEmitterVariables(
          receiver.el,
          self_light.x - rect.left,
          self_light.y - rect.top,
          self_light.intensity,
          self_light.rgb,
        );
        if (!receiver.emit_active) {
          receiver.el.setAttribute("data-lf-emit", "1");
          receiver.emit_active = true;
        }
      } else if (receiver.emit_active) {
        clearEmitterVariables(receiver.el);
        receiver.el.removeAttribute("data-lf-emit");
        receiver.emit_active = false;
      }
    }

    this.ensureLoop();
  }

  private resetReceiver(receiver: ReceiverRecord): void {
    if (receiver.active) {
      for (let i = 0; i < receiver.slot_count; i += 1) {
        clearSlotVariables(receiver.el, i);
      }
      receiver.slot_count = 0;
      receiver.el.removeAttribute("data-lf-active");
      receiver.active = false;
    }
    if (receiver.emit_active) {
      clearEmitterVariables(receiver.el);
      receiver.el.removeAttribute("data-lf-emit");
      receiver.emit_active = false;
    }
  }

  private resetActiveReceivers(): void {
    for (const receiver of this.receivers.values()) {
      if (receiver.active || receiver.emit_active) {
        this.resetReceiver(receiver);
      }
    }
  }
}

/** 全局唯一光场引擎实例（所有壳层 / 原语共用）。 */
export const light_field_engine = new LightFieldEngine();

import {
  useEffect,
  useId,
  useMemo,
  useRef,
  type RefObject,
  type PointerEvent as ReactPointerEvent,
} from "react";
import { prefersReducedMotion } from "./reduced_motion";
import { trackDocumentPointer } from "./pointer_tracker";
import {
  light_field_engine,
  type LightSourceInput,
} from "./light_field";

export interface UseLightReceiverOptions {
  /** 光场作用域，默认 "global" */
  group?: string;
  /** 是否接入光场（fallback / reduced-transparency / reduced-motion 下传 false） */
  enabled?: boolean;
}

/**
 * 把任意玻璃容器节点注册为点光源受光面。
 *
 * 仅在 enabled 为 true 时注册，卸载或降级时立即注销并清除残余变量；
 * 所有样式写入由 L2 光场引擎按帧直写 DOM，不触发 React 重渲染。
 */
export function useLightReceiver(
  root_ref: RefObject<HTMLElement | null>,
  options: UseLightReceiverOptions = {},
): void {
  const { group = "global", enabled = true } = options;

  useEffect(() => {
    if (!enabled) {
      return;
    }
    const element = root_ref.current;
    if (!element) {
      return;
    }
    return light_field_engine.registerReceiver(element, group);
  }, [root_ref, group, enabled]);
}

export interface LightEmitterOptions {
  group?: string;
  rgb?: string;
  rim_radius?: number;
  bleed_radius?: number;
  intensity?: number;
}

export interface LightEmitterController {
  /** 从事件或元素中心激发一次瞬态脉冲点光源 */
  pulse_from_element: (
    el: HTMLElement | null,
    override?: Partial<LightSourceInput>,
  ) => void;
  pulse_at_point: (
    x: number,
    y: number,
    override?: Partial<LightSourceInput>,
  ) => void;
  /** 连续移动光源控制（用于滑块搓选、拖拽图标） */
  update_continuous: (
    id: string,
    x: number,
    y: number,
    override?: Partial<LightSourceInput>,
  ) => void;
  release_continuous: (id: string) => void;
}

function base_input(options: LightEmitterOptions): {
  group: string;
  rgb: string | undefined;
  intensity: number | undefined;
  rim_radius: number | undefined;
  bleed_radius: number | undefined;
} {
  return {
    group: options.group ?? "global",
    rgb: options.rgb,
    intensity: options.intensity,
    rim_radius: options.rim_radius,
    bleed_radius: options.bleed_radius,
  };
}

/**
 * React 光源发射桥接：壳层与特性层只通过这里声明式触发点光源。
 * 返回的控制器保持引用稳定，可安全放入事件回调或 rAF 步进。
 */
export function useLightEmitter(options: LightEmitterOptions = {}): LightEmitterController {
  const options_ref = useRef(options);
  options_ref.current = options;

  return useMemo<LightEmitterController>(
    () => ({
      pulse_from_element(el, override) {
        if (!el || prefersReducedMotion()) {
          return;
        }
        const rect = el.getBoundingClientRect();
        const base = base_input(options_ref.current);
        light_field_engine.emitPulse({
          kind: "pulse",
          group: base.group,
          rgb: base.rgb,
          intensity: base.intensity,
          rim_radius: base.rim_radius,
          bleed_radius: base.bleed_radius,
          x: rect.left + rect.width * 0.5,
          y: rect.top + rect.height * 0.5,
          source_el: el,
          ...override,
        });
      },
      pulse_at_point(x, y, override) {
        if (prefersReducedMotion()) {
          return;
        }
        const base = base_input(options_ref.current);
        light_field_engine.emitPulse({
          kind: "pulse",
          group: base.group,
          rgb: base.rgb,
          intensity: base.intensity,
          rim_radius: base.rim_radius,
          bleed_radius: base.bleed_radius,
          x,
          y,
          ...override,
        });
      },
      update_continuous(id, x, y, override) {
        if (prefersReducedMotion()) {
          return;
        }
        const base = base_input(options_ref.current);
        light_field_engine.updateContinuous(id, {
          group: base.group,
          rgb: base.rgb,
          intensity: base.intensity,
          rim_radius: base.rim_radius,
          bleed_radius: base.bleed_radius,
          x,
          y,
          ...override,
        });
      },
      release_continuous(id) {
        light_field_engine.releaseContinuous(id);
      },
    }),
    [],
  );
}

export interface PointerLightOptions extends LightEmitterOptions {
  /** 松手时是否在最终指针位置补一次瞬态脉冲（默认 true） */
  pulse_on_release?: boolean;
}

export interface PointerLightController {
  /** 只挂在触发元素上的 pointerdown；后续移动 / 离开统一走 document 级监听。 */
  on_pointer_down: (event: ReactPointerEvent<HTMLElement>) => void;
  /** 键盘触发的 click 在元素中心补一次脉冲 */
  pulse_from_keyboard_click: (el: HTMLElement | null) => void;
}

interface PointerLightSession {
  source_el: HTMLElement;
  detach: () => void;
}

/**
 * 跟随手指 / 指针的点光源控制器。
 *
 * - `pointerdown` 仅注册在触发元素上，在指针真实坐标处启动连续光源并平滑起辉；
 * - 激活期间把 `pointermove / pointerleave / pointerup / pointercancel` 挂到 document，
 *   指针移出触发元素后仍在整个文档内跟随，移出整个窗口会自动 onleave 并释放光源；
 * - 松手在最终落点补一次脉冲余晖；全程不调用元素级 pointer capture，也不触发 React 重渲染。
 */
export function usePointerLight(options: PointerLightOptions = {}): PointerLightController {
  const light = useLightEmitter(options);
  const react_id = useId();
  const light_id = useMemo(
    () => `lf-pointer-${react_id.replace(/[^a-zA-Z0-9_-]/g, "")}`,
    [react_id],
  );
  const session_ref = useRef<PointerLightSession | null>(null);
  const options_ref = useRef(options);
  options_ref.current = options;

  useEffect(
    () => () => {
      const session = session_ref.current;
      if (session) {
        session_ref.current = null;
        session.detach();
        light.release_continuous(light_id);
      }
    },
    [light, light_id],
  );

  return useMemo<PointerLightController>(
    () => ({
      on_pointer_down(event) {
        if (
          prefersReducedMotion() ||
          event.button !== 0 ||
          session_ref.current !== null
        ) {
          return;
        }
        const source_el = event.currentTarget;
        const session: PointerLightSession = {
          source_el,
          detach: () => {},
        };
        session_ref.current = session;
        light.update_continuous(light_id, event.clientX, event.clientY, {
          source_el,
        });

        const end_session = (x: number, y: number, inside_window: boolean): void => {
          if (session_ref.current !== session) {
            return;
          }
          session_ref.current = null;
          session.detach();
          light.release_continuous(light_id);
          if (
            inside_window &&
            (options_ref.current.pulse_on_release ?? true)
          ) {
            light.pulse_at_point(x, y, { source_el });
          }
        };

        const tracking = trackDocumentPointer(
          event.pointerId,
          event.clientX,
          event.clientY,
          {
            on_move(x, y) {
              if (session_ref.current !== session) {
                return;
              }
              light.update_continuous(light_id, x, y, { source_el });
            },
            on_end(x, y, inside_window) {
              end_session(x, y, inside_window);
            },
          },
        );
        session.detach = tracking.detach;
      },
      pulse_from_keyboard_click(el) {
        light.pulse_from_element(el);
      },
    }),
    [light, light_id],
  );
}

/** 无 hook 场景的便捷方法：在指定视口坐标激发一次瞬态脉冲。 */
export function emitPointLight(input: LightSourceInput): string {
  if (prefersReducedMotion()) {
    return input.id ?? "";
  }
  return light_field_engine.emitPulse({ ...input, kind: "pulse" });
}

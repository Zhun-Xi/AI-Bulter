import {
  useCallback,
  useEffect,
  useRef,
  type HTMLAttributes,
  type ReactNode,
  type Ref,
} from "react";
import { cn } from "@/shared/lib/cn";
import { prefersReducedMotion } from "@/ui/motion/reduced_motion";
import {
  LAYER_PULL,
  OVERSCROLL_GESTURE_SLOP_PX,
  OVERSCROLL_WHEEL_LINE_PX,
  accumulate_overscroll_wheel,
  begin_overscroll_drag,
  create_overscroll_state,
  create_velocity_tracker,
  edge_outward_velocity,
  finish_overscroll_settle,
  is_overscroll_locked,
  move_overscroll_drag,
  normalize_wheel_delta,
  overscroll_notify_signature,
  plan_rebound,
  release_overscroll_drag,
  settle_overscroll,
  type OverscrollEdge,
  type OverscrollEdgeAvailability,
  type OverscrollNotifySignature,
  type OverscrollState,
} from "@/ui/motion/overscroll";

export { LAYER_PULL, OVERSCROLL_RUBBERBAND } from "@/ui/motion/overscroll";

/** 层切换提交详情：把手指/滚轮停下的位置与速度交给外层切层过渡做连续衔接。 */
export interface LayerCommitDetail {
  edge: OverscrollEdge;
  /** 提交瞬间阻尼后的渲染位移大小（非负 px）。 */
  offset_px: number;
  /** 朝越界方向的速度（非负 px/ms）；滚轮触发为 0。 */
  velocity_px_ms: number;
  /** 触发来源：手势松手或滚轮越界。 */
  trigger: "gesture" | "wheel";
}

export interface LayerEdgeConfig {
  /** 目标层标识，如 "history" / "home"。 */
  id: string;
  /** 越过阈值后的顶栏 / 提示文案，如 "松手查看历史会话"。 */
  hint: string;
  /** 松手 / 滚轮越过阈值后触发切换。 */
  on_commit: (detail: LayerCommitDetail) => void;
  disabled?: boolean;
  /** 自定义提交距离阈值（阻尼后的渲染位移 px），缺省用 LAYER_PULL.commit_distance_px。 */
  commit_distance_px?: number;
  /** 禁用速度甩动捷径：必须拉到距离阈值才提交，轻轻一甩不触发。 */
  disable_flick_commit?: boolean;
}

export interface ElasticScrollViewProps extends HTMLAttributes<HTMLDivElement> {
  /** 指向负一层（顶部边缘继续下拉或上推时触发，由 top_edge_gesture 决定）。 */
  previous_layer?: LayerEdgeConfig;
  /** 指向正一层（底部边缘继续上拉时触发）。 */
  next_layer?: LayerEdgeConfig;
  /**
   * 顶部边缘的越界手势方向：默认 pull-down（下拉）；push-up 表示到达顶部后继续向上推查看更早内容。
   */
  top_edge_gesture?: "pull-down" | "push-up";
  /** 输出当前越界边 / 是否 armed，供宿主顶栏标题联动。 */
  on_overscroll?: (edge: "top" | "bottom" | null, armed: boolean) => void;
  /** 暴露滚动元素给现有逻辑（如贴底、scrollTop 控制）。 */
  scroll_ref?: Ref<HTMLDivElement>;
  /** 作用于被位移的内容包装层，用于承接原页面内层布局类名。 */
  content_class_name?: string;
  /** 减少动态效果：默认读系统媒体查询。 */
  reduced_motion?: boolean;
  children: ReactNode;
}

type GestureKind = "touch" | "pointer";

interface GestureSession {
  kind: GestureKind;
  /** touch identifier 或 pointerId。 */
  id: number;
  start_x: number;
  start_y: number;
  last_y: number;
  /** 首次在边缘接管时的 y 锚点：支持同一手势从内容中段滚到边缘后再越界。 */
  edge_anchor_y: number | null;
  accepted: boolean;
  rejected: boolean;
  edge: OverscrollEdge | null;
  /** 接管回弹时已有的原始位移，跟手位移在此之上累加。 */
  base_raw_px: number;
  start_time_ms: number;
}

function assign_ref<T>(ref: Ref<T> | undefined, value: T | null): void {
  if (typeof ref === "function") {
    ref(value);
  } else if (ref) {
    (ref as { current: T | null }).current = value;
  }
}

function is_outer_overflow_hidden(outer: HTMLElement): boolean {
  const overflow_y = window.getComputedStyle(outer).overflowY;
  return overflow_y === "hidden" || overflow_y === "clip";
}

function is_at_top_edge(element: HTMLElement): boolean {
  return element.scrollTop <= 0.5;
}

function is_at_bottom_edge(element: HTMLElement): boolean {
  return element.scrollTop + element.clientHeight >= element.scrollHeight - 0.5;
}

const INPUT_CONTROL_SELECTOR =
  "input, textarea, select, [contenteditable]:not([contenteditable='false'])";

/**
 * 跨层滚轮提交冷却锁：滚轮越界切换层后（例如从主动服务上滚进入全历史），
 * 旧容器会立即卸载，用模块级短窗吸收同一方向残留的触控板惯性/滚轮余波，
 * 防止新进入的目标层一进来就被滚离边缘（反向滚动立即解除）。
 */
let shared_wheel_commit_lock: { until_ms: number; edge: OverscrollEdge } | null = null;

/**
 * 忽略嵌套滚动区域、输入控件与显式 `data-scroll-exempt` 标记内的手势。
 *
 * 代码块 / 横向表格 / 横向列表等带 overflow auto|scroll 的祖先都会命中，
 * 避免外层弹性滚动抢走它们自己的滚动或拖拽。
 */
function is_ignored_overscroll_target(
  target: EventTarget | null,
  outer: HTMLElement,
): boolean {
  if (!(target instanceof Element)) {
    return false;
  }
  if (target.closest(INPUT_CONTROL_SELECTOR)) {
    return true;
  }
  const exempt = target.closest("[data-scroll-exempt]");
  if (exempt && (exempt === outer || outer.contains(exempt))) {
    return true;
  }
  let node: Element | null = target;
  while (node && node !== outer) {
    if (node.hasAttribute("data-scroll-exempt")) {
      return true;
    }
    if (node instanceof HTMLElement) {
      const style = window.getComputedStyle(node);
      if (
        style.overflowX === "auto" ||
        style.overflowX === "scroll" ||
        style.overflowY === "auto" ||
        style.overflowY === "scroll"
      ) {
        return true;
      }
    }
    node = node.parentElement;
  }
  return false;
}

function read_translate_y(element: HTMLElement): number {
  const transform = window.getComputedStyle(element).transform;
  if (!transform || transform === "none") {
    return 0;
  }
  try {
    return new DOMMatrixReadOnly(transform).m42;
  } catch {
    const matrix3d = /matrix3d\(([^)]+)\)/.exec(transform);
    if (matrix3d) {
      const parts = matrix3d[1].split(",");
      const value = Number.parseFloat(parts[13] ?? "0");
      return Number.isFinite(value) ? value : 0;
    }
    const matrix = /matrix\(([^)]+)\)/.exec(transform);
    if (matrix) {
      const parts = matrix[1].split(",");
      const value = Number.parseFloat(parts[5] ?? "0");
      return Number.isFinite(value) ? value : 0;
    }
    return 0;
  }
}

/**
 * 全局弹性滚动容器原语。
 *
 * - 外层是真正的原生滚动元素（保留 scrollTop / scrollHeight / onScroll 语义）；
 * - 内部内容包装层只在越界时写 `transform`（rAF 合并），拖拽每帧不触发 React state；
 * - 仅在已处于边缘且继续朝外拖拽 / 滚轮越界时接管，中段滚动保持原生体验；
 * - 仅当声明了对应方向的层且达到阈值时触发 `on_commit`，否则只做阻尼回弹；
 * - 浮层通过 portal 脱离本容器；内部嵌套滚动区域按 `data-scroll-exempt`、
 *   输入控件、overflow auto/scroll 祖先自动豁免。
 */
export function ElasticScrollView({
  previous_layer,
  next_layer,
  top_edge_gesture = "pull-down",
  on_overscroll,
  scroll_ref,
  content_class_name,
  reduced_motion,
  className,
  style,
  children,
  ...rest
}: ElasticScrollViewProps) {
  const outer_ref = useRef<HTMLDivElement | null>(null);
  const content_ref = useRef<HTMLDivElement | null>(null);
  const resolved_reduced_motion = reduced_motion ?? prefersReducedMotion();
  const latest_ref = useRef({
    previous_layer,
    next_layer,
    top_edge_gesture,
    on_overscroll,
    reduced_motion: resolved_reduced_motion,
  });
  latest_ref.current = {
    previous_layer,
    next_layer,
    top_edge_gesture,
    on_overscroll,
    reduced_motion: resolved_reduced_motion,
  };

  const set_outer_ref = useCallback(
    (node: HTMLDivElement | null) => {
      outer_ref.current = node;
      assign_ref(scroll_ref, node);
    },
    [scroll_ref],
  );

  useEffect(() => {
    const outer_node = outer_ref.current;
    const content_node = content_ref.current;
    if (!outer_node || !content_node) {
      return;
    }
    const outer: HTMLDivElement = outer_node;
    const content: HTMLDivElement = content_node;

    let disposed = false;
    let state: OverscrollState = create_overscroll_state();
    let last_notify: OverscrollNotifySignature = { edge: null, armed: false };
    let gesture: GestureSession | null = null;
    const tracker = create_velocity_tracker();

    let paint_frame = 0;
    let pending_paint: { edge: OverscrollEdge; offset: number } | null = null;
    let animation: Animation | null = null;
    let wheel_timer = 0;

    function current_availability(): OverscrollEdgeAvailability {
      const { previous_layer: previous, next_layer: next } = latest_ref.current;
      return {
        top: Boolean(previous && !previous.disabled),
        bottom: Boolean(next && !next.disabled),
      };
    }

    function layer_config_for(edge: OverscrollEdge): LayerEdgeConfig | undefined {
      const { previous_layer: previous, next_layer: next } = latest_ref.current;
      const config = edge === "top" ? previous : next;
      return config && !config.disabled ? config : undefined;
    }

    function is_top_push_up(): boolean {
      return latest_ref.current.top_edge_gesture === "push-up";
    }

    function signed_offset_for(edge: OverscrollEdge, offset: number): number {
      if (edge === "top") {
        return is_top_push_up() ? -offset : offset;
      }
      return -offset;
    }

    /** 从锚点 clientY 出发，朝指定边缘越界方向的非负位移量。 */
    function outward_raw_distance(
      edge: OverscrollEdge,
      client_y: number,
      anchor_y: number,
    ): number {
      if (edge === "top") {
        return is_top_push_up() ? anchor_y - client_y : client_y - anchor_y;
      }
      return -(client_y - anchor_y);
    }

    function emit_if_changed(next_state: OverscrollState): void {
      const signature = overscroll_notify_signature(next_state);
      if (signature.edge === last_notify.edge && signature.armed === last_notify.armed) {
        return;
      }
      last_notify = signature;
      latest_ref.current.on_overscroll?.(signature.edge, signature.armed);
    }

    function set_state(next_state: OverscrollState): void {
      state = next_state;
      emit_if_changed(next_state);
    }

    function reset_visual(): void {
      content.style.transform = "";
      content.style.willChange = "";
    }

    function apply_transform(edge: OverscrollEdge, offset: number): void {
      if (latest_ref.current.reduced_motion || offset <= 0.01) {
        reset_visual();
        return;
      }
      const signed = signed_offset_for(edge, offset);
      content.style.transform = `translate3d(0, ${signed.toFixed(2)}px, 0)`;
      content.style.willChange = "transform";
    }

    function cancel_pending_paint(): void {
      if (paint_frame !== 0) {
        window.cancelAnimationFrame(paint_frame);
        paint_frame = 0;
      }
      pending_paint = null;
    }

    function schedule_paint(edge: OverscrollEdge, offset: number): void {
      if (latest_ref.current.reduced_motion) {
        cancel_pending_paint();
        reset_visual();
        return;
      }
      pending_paint = { edge, offset };
      if (paint_frame !== 0) {
        return;
      }
      paint_frame = window.requestAnimationFrame(() => {
        paint_frame = 0;
        const pending = pending_paint;
        pending_paint = null;
        if (!disposed && pending) {
          apply_transform(pending.edge, pending.offset);
        }
      });
    }

    function flush_paint(): void {
      if (paint_frame !== 0) {
        window.cancelAnimationFrame(paint_frame);
        paint_frame = 0;
      }
      const pending = pending_paint;
      pending_paint = null;
      if (pending) {
        apply_transform(pending.edge, pending.offset);
      }
    }

    function clear_wheel_timer(): void {
      if (wheel_timer !== 0) {
        window.clearTimeout(wheel_timer);
        wheel_timer = 0;
      }
    }

    function stop_animation(): void {
      if (animation) {
        const running = animation;
        animation = null;
        running.cancel();
      }
    }

    function read_visual_offset_magnitude(): number {
      return Math.abs(read_translate_y(content));
    }

    /**
     * 打断正在回弹的动画：把当前动画中间帧落到内联 transform，取消动画，
     * 返回当前渲染位移大小供新拖拽/滚轮从该点继续。
     */
    function interrupt_settling_to_inline(edge: OverscrollEdge): number {
      const magnitude = read_visual_offset_magnitude();
      stop_animation();
      cancel_pending_paint();
      if (latest_ref.current.reduced_motion || magnitude <= 0.01) {
        reset_visual();
        return 0;
      }
      const signed = signed_offset_for(edge, magnitude);
      content.style.transform = `translate3d(0, ${signed.toFixed(2)}px, 0)`;
      content.style.willChange = "transform";
      return magnitude;
    }

    function discard_settling(): void {
      stop_animation();
      cancel_pending_paint();
      reset_visual();
      set_state(finish_overscroll_settle(state));
    }

    /**
     * 从 `next_state.offset_px` 回弹到 0（WAAPI，速度匹配缓动）。
     * reduced-motion 时无动画直接归零。
     */
    function enter_rebound(next_state: OverscrollState, velocity_px_ms: number): void {
      stop_animation();
      cancel_pending_paint();
      set_state(next_state);
      if (!next_state.edge || next_state.offset_px <= 0.01) {
        reset_visual();
        set_state(finish_overscroll_settle(state));
        return;
      }
      if (latest_ref.current.reduced_motion) {
        reset_visual();
        set_state(finish_overscroll_settle(state));
        return;
      }
      const plan = plan_rebound(next_state.offset_px, velocity_px_ms, false);
      if (plan.duration_ms <= 0 || typeof content.animate !== "function") {
        reset_visual();
        set_state(finish_overscroll_settle(state));
        return;
      }
      const signed_from = signed_offset_for(next_state.edge, next_state.offset_px);
      content.style.transform = `translate3d(0, ${signed_from.toFixed(2)}px, 0)`;
      content.style.willChange = "transform";
      let running: Animation;
      try {
        running = content.animate(
          [
            { transform: content.style.transform },
            { transform: "translate3d(0, 0px, 0)" },
          ],
          {
            duration: plan.duration_ms,
            easing: plan.easing,
            fill: "both",
          },
        );
      } catch {
        reset_visual();
        set_state(finish_overscroll_settle(state));
        return;
      }
      animation = running;
      running.finished.then(
        () => {
          if (animation !== running) {
            return;
          }
          animation = null;
          reset_visual();
          running.cancel();
          set_state(finish_overscroll_settle(state));
        },
        () => {
          // 被新触摸 / 清理取消时无需处理。
        },
      );
    }

    /**
     * 提交层切换：冻结内层当前位移，把位移与初速度通过 detail 交给外层切层过渡。
     *
     * 内层保持现有位移 d（不归零），外层退场容器只做增量位移 0 → ±96px：
     * 无论 React 同步还是延后一帧提交路由，总视觉位移始终为 d + 增量，绝无回缩跳变。
     * `locked_until_ms` 由状态机保留，lock_ms 内忽略新的越界输入以防连跳。
     */
    function handle_commit(edge: OverscrollEdge, detail: LayerCommitDetail): void {
      clear_wheel_timer();
      cancel_pending_paint();
      stop_animation();
      if (state.edge && !latest_ref.current.reduced_motion) {
        apply_transform(state.edge, state.offset_px);
        content.style.willChange = "";
      } else {
        reset_visual();
      }
      set_state(finish_overscroll_settle(state));

      const config = layer_config_for(edge);
      config?.on_commit(detail);
    }

    function finish_gesture(now_ms: number): void {
      const session = gesture;
      gesture = null;
      if (!session || !session.accepted) {
        return;
      }
      if (state.phase !== "drag" || !state.edge) {
        return;
      }
      tracker.record(session.last_y, now_ms);
      const velocity = tracker.velocity();
      const config = layer_config_for(state.edge);
      const push_up = state.edge === "top" && is_top_push_up();
      const result = release_overscroll_drag(state, {
        velocity_px_ms: velocity,
        availability: current_availability(),
        now_ms,
        commit_distance_px: config?.commit_distance_px,
        disable_flick_commit: config?.disable_flick_commit,
        top_edge_push_up: push_up,
      });
      if (result.decision === "commit" && result.edge) {
        set_state(result.state);
        handle_commit(result.edge, {
          edge: result.edge,
          offset_px: result.state.offset_px,
          velocity_px_ms: Math.max(
            0,
            edge_outward_velocity(result.edge, velocity, push_up),
          ),
          trigger: "gesture",
        });
        return;
      }
      if (result.state.offset_px <= 0.01 || result.state.phase === "idle") {
        cancel_pending_paint();
        reset_visual();
        set_state(finish_overscroll_settle(result.state));
        return;
      }
      enter_rebound(result.state, velocity);
    }

    function try_start_gesture(
      kind: GestureKind,
      id: number,
      start_x: number,
      start_y: number,
      target: EventTarget | null,
      now_ms: number,
    ): void {
      if (gesture) {
        return;
      }
      if (state.phase === "locked" || is_overscroll_locked(state, now_ms)) {
        return;
      }
      if (is_outer_overflow_hidden(outer)) {
        return;
      }
      if (is_ignored_overscroll_target(target, outer)) {
        return;
      }
      gesture = {
        kind,
        id,
        start_x,
        start_y,
        last_y: start_y,
        edge_anchor_y: null,
        accepted: false,
        rejected: false,
        edge: null,
        base_raw_px: 0,
        start_time_ms: now_ms,
      };
      tracker.reset();
      tracker.record(start_y, now_ms);
    }

    function move_gesture(
      client_x: number,
      client_y: number,
      now_ms: number,
      cancelable: boolean,
      prevent_default: () => void,
      require_cancelable: boolean,
    ): void {
      const session = gesture;
      if (!session || session.rejected) {
        return;
      }
      const previous_y = session.last_y;
      session.last_y = client_y;
      const dx = client_x - session.start_x;
      const dy = client_y - session.start_y;

      if (!session.accepted) {
        if (
          Math.abs(dx) > Math.abs(dy) &&
          Math.abs(dx) >= OVERSCROLL_GESTURE_SLOP_PX
        ) {
          session.rejected = true;
          return;
        }
        if (Math.abs(dy) < OVERSCROLL_GESTURE_SLOP_PX) {
          return;
        }
        if (Math.abs(dx) > Math.abs(dy)) {
          return;
        }
        // 以当前滚动位置判断边缘，而不是只认 touchstart 时的位置：
        // 同一手势从内容中段滚到边缘后继续朝外拖，也能接管橡皮筋。
        const edge: OverscrollEdge | null =
          dy > 0
            ? !is_top_push_up() && is_at_top_edge(outer)
              ? "top"
              : null
            : is_top_push_up() && is_at_top_edge(outer)
              ? "top"
              : is_at_bottom_edge(outer)
                ? "bottom"
                : null;
        if (!edge) {
          // 还没到边缘：继续交给原生滚动，不拒绝本次手势。
          return;
        }
        if (require_cancelable && !cancelable) {
          session.rejected = true;
          return;
        }
        if (state.phase === "locked") {
          session.rejected = true;
          return;
        }

        // 先在事件内阻断浏览器默认滚动 / 选择，避免原生滚动先动一帧。
        prevent_default();

        let initial_offset = 0;
        clear_wheel_timer();
        if (state.phase === "settling") {
          if (state.edge === edge) {
            initial_offset = interrupt_settling_to_inline(edge);
          } else {
            discard_settling();
          }
        } else if (state.phase === "wheel") {
          if (state.edge === edge) {
            flush_paint();
            initial_offset = state.offset_px;
            stop_animation();
            cancel_pending_paint();
          } else {
            stop_animation();
            cancel_pending_paint();
            reset_visual();
            set_state(finish_overscroll_settle(state));
          }
        }

        const began = begin_overscroll_drag(state, {
          edge,
          initial_offset_px: initial_offset,
          availability: current_availability(),
          now_ms,
          commit_distance_px: layer_config_for(edge)?.commit_distance_px,
        });
        state = began;
        session.accepted = true;
        session.edge = edge;
        session.edge_anchor_y = previous_y;
        session.base_raw_px = began.raw_distance_px;
        tracker.reset();
        tracker.record(previous_y, Math.max(session.start_time_ms, now_ms - 16));
        tracker.record(client_y, now_ms);
      } else {
        prevent_default();
        tracker.record(client_y, now_ms);
      }

      const active = gesture;
      if (!active || !active.accepted || !active.edge) {
        return;
      }
      const anchor_y = active.edge_anchor_y ?? active.start_y;
      const outward = outward_raw_distance(active.edge, client_y, anchor_y);
      const raw = Math.max(0, active.base_raw_px + outward);
      const moved = move_overscroll_drag(state, {
        raw_distance_px: raw,
        availability: current_availability(),
        now_ms,
        commit_distance_px: layer_config_for(active.edge)?.commit_distance_px,
      });
      set_state(moved);
      active.last_y = client_y;
      schedule_paint(active.edge, moved.offset_px);
    }

    function cancel_active_gesture(): void {
      gesture = null;
      tracker.reset();
      if (state.phase === "drag") {
        stop_animation();
        cancel_pending_paint();
        reset_visual();
        set_state(finish_overscroll_settle(state));
      }
    }

    function handle_wheel_idle_timeout(): void {
      if (disposed || state.phase !== "wheel") {
        return;
      }
      const next = settle_overscroll(state);
      if (next.phase === "settling") {
        enter_rebound(next, 0);
      } else {
        reset_visual();
        set_state(finish_overscroll_settle(next));
      }
    }

    function handle_touch_start(event: TouchEvent): void {
      if (event.touches.length !== 1) {
        // 多指缩放 / 第二根手指：不接管，并取消已有未完成拖拽。
        cancel_active_gesture();
        return;
      }
      if (gesture) {
        return;
      }
      const touch = event.touches[0];
      try_start_gesture(
        "touch",
        touch.identifier,
        touch.clientX,
        touch.clientY,
        event.target,
        performance.now(),
      );
    }

    function handle_touch_move(event: TouchEvent): void {
      const session = gesture;
      if (!session || session.kind !== "touch") {
        return;
      }
      let touch: Touch | null = null;
      for (let index = 0; index < event.touches.length; index += 1) {
        const candidate = event.touches[index];
        if (candidate.identifier === session.id) {
          touch = candidate;
          break;
        }
      }
      if (!touch) {
        return;
      }
      move_gesture(
        touch.clientX,
        touch.clientY,
        performance.now(),
        event.cancelable,
        () => {
          if (event.cancelable) {
            event.preventDefault();
          }
        },
        true,
      );
    }

    function handle_touch_end(event: TouchEvent): void {
      const session = gesture;
      if (!session || session.kind !== "touch") {
        return;
      }
      let matched: Touch | null = null;
      for (let index = 0; index < event.changedTouches.length; index += 1) {
        const candidate = event.changedTouches[index];
        if (candidate.identifier === session.id) {
          matched = candidate;
          break;
        }
      }
      if (!matched) {
        return;
      }
      session.last_y = matched.clientY;
      finish_gesture(performance.now());
    }

    function handle_pointer_down(event: PointerEvent): void {
      // 触摸统一走 touch 事件，避免同一手势被处理两次。
      if (event.pointerType === "touch") {
        return;
      }
      if (!event.isPrimary || event.button !== 0) {
        return;
      }
      try_start_gesture(
        "pointer",
        event.pointerId,
        event.clientX,
        event.clientY,
        event.target,
        performance.now(),
      );
    }

    function handle_pointer_move(event: PointerEvent): void {
      const session = gesture;
      if (!session || session.kind !== "pointer" || session.id !== event.pointerId) {
        return;
      }
      if (session.accepted && event.pointerType === "mouse" && (event.buttons & 1) === 0) {
        finish_gesture(performance.now());
        return;
      }
      move_gesture(
        event.clientX,
        event.clientY,
        performance.now(),
        event.cancelable,
        () => {
          if (event.cancelable) {
            event.preventDefault();
          }
        },
        false,
      );
    }

    function handle_pointer_up(event: PointerEvent): void {
      const session = gesture;
      if (!session || session.kind !== "pointer" || session.id !== event.pointerId) {
        return;
      }
      if (Number.isFinite(event.clientY)) {
        session.last_y = event.clientY;
      }
      finish_gesture(performance.now());
    }

    function handle_pointer_cancel(event: PointerEvent): void {
      const session = gesture;
      if (!session || session.kind !== "pointer" || session.id !== event.pointerId) {
        return;
      }
      finish_gesture(performance.now());
    }

    function handle_wheel(event: WheelEvent): void {
      if (event.ctrlKey || gesture) {
        return;
      }
      const now_ms = performance.now();
      if (state.phase === "locked" || is_overscroll_locked(state, now_ms)) {
        return;
      }
      if (is_outer_overflow_hidden(outer)) {
        return;
      }
      if (Math.abs(event.deltaX) > Math.abs(event.deltaY)) {
        return;
      }
      const normalized = normalize_wheel_delta(event.deltaY, event.deltaMode, {
        line_px: OVERSCROLL_WHEEL_LINE_PX,
        page_px: outer.clientHeight || 800,
      });
      if (normalized === 0) {
        return;
      }
      if (is_ignored_overscroll_target(event.target, outer)) {
        return;
      }
      const edge: OverscrollEdge = normalized < 0 ? "top" : "bottom";
      if (shared_wheel_commit_lock) {
        if (now_ms >= shared_wheel_commit_lock.until_ms) {
          shared_wheel_commit_lock = null;
        } else if (shared_wheel_commit_lock.edge === edge) {
          if (event.cancelable) {
            event.preventDefault();
          }
          return;
        } else {
          shared_wheel_commit_lock = null;
        }
      }
      const at_edge =
        edge === "top" ? is_at_top_edge(outer) : is_at_bottom_edge(outer);
      if (!at_edge) {
        if (state.phase === "wheel") {
          // 已经越过边缘后反向滚回内容区：清空滚轮越界，交还原生滚动。
          clear_wheel_timer();
          cancel_pending_paint();
          stop_animation();
          reset_visual();
          set_state(finish_overscroll_settle(state));
        }
        return;
      }

      let initial_offset = 0;
      if (state.phase === "settling") {
        if (state.edge === edge) {
          initial_offset = interrupt_settling_to_inline(edge);
        } else {
          discard_settling();
        }
      } else if (state.phase === "wheel") {
        const continuing_same =
          state.edge === edge &&
          now_ms - state.wheel_last_time_ms <=
            LAYER_PULL.wheel_accumulate_window_ms;
        if (!continuing_same) {
          cancel_pending_paint();
          reset_visual();
          state = finish_overscroll_settle(state);
        }
      }

      const result = accumulate_overscroll_wheel(state, {
        edge,
        delta_px: Math.abs(normalized),
        availability: current_availability(),
        initial_offset_px: initial_offset,
        now_ms,
        commit_distance_px: layer_config_for(edge)?.commit_distance_px,
      });
      if (result.state === state) {
        return;
      }
      if (event.cancelable) {
        event.preventDefault();
      }
      clear_wheel_timer();
      if (result.committed) {
        shared_wheel_commit_lock = {
          until_ms: now_ms + LAYER_PULL.lock_ms,
          edge,
        };
        set_state(result.state);
        handle_commit(edge, {
          edge,
          offset_px: result.state.offset_px,
          velocity_px_ms: 0,
          trigger: "wheel",
        });
        return;
      }
      set_state(result.state);
      schedule_paint(edge, result.state.offset_px);
      wheel_timer = window.setTimeout(() => {
        wheel_timer = 0;
        handle_wheel_idle_timeout();
      }, LAYER_PULL.wheel_accumulate_window_ms);
    }

    function reset_all_to_idle(): void {
      gesture = null;
      tracker.reset();
      clear_wheel_timer();
      cancel_pending_paint();
      stop_animation();
      reset_visual();
      set_state(finish_overscroll_settle(state));
    }

    function handle_window_blur(): void {
      reset_all_to_idle();
    }

    function handle_visibility_change(): void {
      if (document.visibilityState === "hidden") {
        reset_all_to_idle();
      }
    }

    function handle_select_start(event: Event): void {
      if (gesture?.accepted) {
        event.preventDefault();
      }
    }

    outer.addEventListener("touchstart", handle_touch_start, { passive: true });
    outer.addEventListener("touchmove", handle_touch_move, { passive: false });
    outer.addEventListener("touchend", handle_touch_end, { passive: true });
    outer.addEventListener("touchcancel", handle_touch_end, { passive: true });
    outer.addEventListener("pointerdown", handle_pointer_down, { passive: true });
    outer.addEventListener("wheel", handle_wheel, { passive: false });
    window.addEventListener("pointermove", handle_pointer_move, { passive: false });
    window.addEventListener("pointerup", handle_pointer_up, { passive: true });
    window.addEventListener("pointercancel", handle_pointer_cancel, { passive: true });
    window.addEventListener("blur", handle_window_blur);
    document.addEventListener("visibilitychange", handle_visibility_change);
    document.addEventListener("selectstart", handle_select_start);

    return () => {
      disposed = true;
      outer.removeEventListener("touchstart", handle_touch_start);
      outer.removeEventListener("touchmove", handle_touch_move);
      outer.removeEventListener("touchend", handle_touch_end);
      outer.removeEventListener("touchcancel", handle_touch_end);
      outer.removeEventListener("pointerdown", handle_pointer_down);
      outer.removeEventListener("wheel", handle_wheel);
      window.removeEventListener("pointermove", handle_pointer_move);
      window.removeEventListener("pointerup", handle_pointer_up);
      window.removeEventListener("pointercancel", handle_pointer_cancel);
      window.removeEventListener("blur", handle_window_blur);
      document.removeEventListener("visibilitychange", handle_visibility_change);
      document.removeEventListener("selectstart", handle_select_start);

      gesture = null;
      tracker.reset();
      clear_wheel_timer();
      cancel_pending_paint();
      stop_animation();
      reset_visual();
      state = finish_overscroll_settle(state);
      const was_active = last_notify.edge !== null || last_notify.armed;
      last_notify = { edge: null, armed: false };
      if (was_active) {
        latest_ref.current.on_overscroll?.(null, false);
      }
    };
  }, []);

  return (
    <div
      {...rest}
      ref={set_outer_ref}
      className={cn("overflow-y-auto", className)}
      style={{ overscrollBehavior: "none", ...style }}
    >
      <div
        ref={content_ref}
        className={cn("min-h-full w-full", content_class_name)}
      >
        {children}
      </div>
    </div>
  );
}

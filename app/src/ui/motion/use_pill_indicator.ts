import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  type PointerEvent as ReactPointerEvent,
} from "react";
import { prefersReducedMotion } from "./reduced_motion";
import {
  applyDragDelta,
  beginDrag,
  beginPress,
  clamp,
  createPillState,
  endPressWithoutDrag,
  formatPillClipPath,
  jumpToRest,
  pickSnapIndex,
  startSnap,
  stepPillPhysics,
  type PillPhysicsState,
  type TrackMetrics,
} from "./pill_physics";

/** 触发横向拖选胶囊的最小位移阈值（px），避免轻点被误判成拖动。 */
const SCRUB_THRESHOLD_PX = 8;
/** 无法读取内边距时的兜底槽位内缩（与 Tailwind `p-1` 一致）。 */
const FALLBACK_INNER_PAD_PX = 4;

export type PillIndicatorVariant = "glass" | "surface";

export interface UsePillIndicatorOptions {
  item_count: number;
  /** 当前选中项；-1 表示不显示胶囊。 */
  active_index: number;
  variant: PillIndicatorVariant;
  /** 变化时立即同步胶囊位置（路由、选项值等）。 */
  sync_key: string;
  /** 拖动搓选经过新项时实时回调（选择型用于实时切换）。 */
  on_scrub_preview?: (index: number) => void;
  /** 松手吸附目标确定后的回调（导航型在此时跳转）。 */
  on_scrub_commit?: (index: number) => void;
}

interface DragSession {
  pointerId: number;
  startX: number;
  lastX: number;
  lastTimeS: number;
  isScrubbing: boolean;
}

function measureTrackMetrics(bar: HTMLElement, itemCount: number): TrackMetrics | null {
  const barWidth = bar.clientWidth;
  const barHeight = bar.clientHeight;
  if (barWidth <= 0 || barHeight <= 0 || itemCount <= 0) {
    return null;
  }
  const styles = getComputedStyle(bar);
  const padLeft = Number.parseFloat(styles.paddingLeft);
  const padRight = Number.parseFloat(styles.paddingRight);
  const padTop = Number.parseFloat(styles.paddingTop);
  const padBottom = Number.parseFloat(styles.paddingBottom);

  const safePadLeft = Number.isFinite(padLeft) ? padLeft : FALLBACK_INNER_PAD_PX;
  const safePadRight = Number.isFinite(padRight) ? padRight : FALLBACK_INNER_PAD_PX;
  const safePadTop = Number.isFinite(padTop) ? padTop : FALLBACK_INNER_PAD_PX;
  const safePadBottom = Number.isFinite(padBottom) ? padBottom : FALLBACK_INNER_PAD_PX;

  const trackLeft = safePadLeft;
  const trackRight = Math.max(trackLeft + 1, barWidth - safePadRight);
  const baseHeight = Math.max(1, barHeight - safePadTop - safePadBottom);
  const itemWidth = (trackRight - trackLeft) / itemCount;

  return {
    barWidth,
    barHeight,
    trackLeft,
    trackRight,
    baseHeight,
    itemWidth,
  };
}

function resolveItemSpan(
  metrics: TrackMetrics,
  index: number,
  element?: HTMLElement | null,
): [number, number] {
  if (element && element.offsetWidth > 0) {
    return [element.offsetLeft, element.offsetLeft + element.offsetWidth];
  }
  const left = metrics.trackLeft + index * metrics.itemWidth;
  return [left, left + metrics.itemWidth];
}

function queryItems(bar: HTMLElement): HTMLElement[] {
  return Array.from(bar.querySelectorAll<HTMLElement>("[data-pill-item]"));
}

/**
 * 选中胶囊指示器的唯一行为引擎。
 *
 * 物理状态机位于 `pill_physics.ts`；这里只负责 React 生命周期、rAF 步进、
 * 指针按住 / 拖动搓选 / 松手速度交接、ResizeObserver 以及把结果直接写进 DOM
 * （不经过 React 重渲染）。底栏、页面分段选择器等所有互斥单选控件共用它。
 */
export function usePillIndicator(options: UsePillIndicatorOptions) {
  const { item_count, active_index, variant, sync_key } = options;

  const bar_ref = useRef<HTMLDivElement | null>(null);
  const pill_ref = useRef<HTMLSpanElement | null>(null);
  const physics_ref = useRef<PillPhysicsState | null>(null);
  const metrics_ref = useRef<TrackMetrics | null>(null);
  const drag_ref = useRef<DragSession | null>(null);
  const raf_ref = useRef<number | null>(null);
  const last_frame_s_ref = useRef(0);
  const is_visible_ref = useRef(false);
  const suppress_click_ref = useRef(false);
  const last_preview_index_ref = useRef(-1);

  const latest_ref = useRef(options);
  latest_ref.current = options;

  const [scrub_index, setScrubIndex] = useState<number | null>(null);

  const paintPill = useCallback((state: PillPhysicsState, metrics: TrackMetrics) => {
    const pill = pill_ref.current;
    if (!pill) {
      return;
    }
    pill.style.opacity = is_visible_ref.current ? "1" : "0";
    if (latest_ref.current.variant === "glass") {
      pill.style.clipPath = formatPillClipPath(state, metrics);
      return;
    }
    const height = Math.max(0, Math.min(state.height, metrics.barHeight));
    const top = Math.max(0, (metrics.barHeight - height) * 0.5);
    const width = Math.max(0, state.right - state.left);
    pill.style.transform = `translate3d(${state.left.toFixed(2)}px, ${top.toFixed(2)}px, 0)`;
    pill.style.width = `${width.toFixed(2)}px`;
    pill.style.height = `${height.toFixed(2)}px`;
  }, []);

  const stopLoop = useCallback(() => {
    if (raf_ref.current !== null) {
      cancelAnimationFrame(raf_ref.current);
      raf_ref.current = null;
    }
    if (pill_ref.current) {
      pill_ref.current.style.willChange = "";
    }
  }, []);

  const tick = useCallback(
    (frameTimeMs: number) => {
      raf_ref.current = null;
      const state = physics_ref.current;
      const metrics = metrics_ref.current;
      if (!state || !metrics) {
        if (pill_ref.current) {
          pill_ref.current.style.willChange = "";
        }
        return;
      }

      const nowS = frameTimeMs / 1000;
      const prevS = last_frame_s_ref.current || nowS - 1 / 60;
      const dtS = Math.max(0.001, nowS - prevS);
      last_frame_s_ref.current = nowS;

      const keepRunning = stepPillPhysics(state, metrics, drag_ref.current !== null, dtS, nowS);
      paintPill(state, metrics);

      if (keepRunning) {
        raf_ref.current = requestAnimationFrame(tick);
      } else if (pill_ref.current) {
        pill_ref.current.style.willChange = "";
      }
    },
    [paintPill],
  );

  const ensureLoop = useCallback(() => {
    if (raf_ref.current !== null) {
      return;
    }
    if (pill_ref.current) {
      pill_ref.current.style.willChange =
        latest_ref.current.variant === "glass"
          ? "clip-path"
          : "transform, width, height";
    }
    last_frame_s_ref.current = performance.now() / 1000;
    raf_ref.current = requestAnimationFrame(tick);
  }, [tick]);

  const syncPillToActive = useCallback(
    (immediate = false) => {
      const bar = bar_ref.current;
      const pill = pill_ref.current;
      if (!bar || !pill || drag_ref.current?.isScrubbing) {
        return;
      }

      const { active_index: current_active, item_count: current_count } = latest_ref.current;
      const metrics = measureTrackMetrics(bar, current_count);
      if (!metrics) {
        return;
      }
      metrics_ref.current = metrics;

      const items = queryItems(bar);
      const active = current_active >= 0 ? items[current_active] : undefined;
      if (!active || current_active < 0) {
        is_visible_ref.current = false;
        stopLoop();
        pill.style.opacity = "0";
        return;
      }

      const [targetLeft, targetRight] = resolveItemSpan(metrics, current_active, active);
      const nowS = performance.now() / 1000;
      const wasVisible = is_visible_ref.current;
      is_visible_ref.current = true;

      if (!physics_ref.current) {
        physics_ref.current = createPillState(targetLeft, targetRight, metrics.baseHeight, nowS);
        paintPill(physics_ref.current, metrics);
        return;
      }

      const state = physics_ref.current;
      if (immediate || !wasVisible || prefersReducedMotion()) {
        stopLoop();
        jumpToRest(state, targetLeft, targetRight, metrics);
        paintPill(state, metrics);
        return;
      }

      // 松手吸附已经带着真实速度奔向同一目标时，不重设参数以免破坏速度交接。
      const alreadySnappingSameTarget =
        state.phase === "snapping" &&
        Math.abs(state.snapTargetLeft - targetLeft) < 0.5 &&
        Math.abs(state.snapTargetRight - targetRight) < 0.5;
      if (alreadySnappingSameTarget) {
        ensureLoop();
        return;
      }

      const alreadyRestingAtTarget =
        state.phase !== "snapping" &&
        Math.abs(state.left - targetLeft) < 0.5 &&
        Math.abs(state.right - targetRight) < 0.5 &&
        Math.abs(state.height - (metrics.baseHeight + state.heightTargetOffset)) < 0.1;
      if (alreadyRestingAtTarget) {
        paintPill(state, metrics);
        return;
      }

      startSnap(state, targetLeft, targetRight, metrics, false);
      paintPill(state, metrics);
      ensureLoop();
    },
    [ensureLoop, paintPill, stopLoop],
  );

  useLayoutEffect(() => {
    syncPillToActive(false);
  }, [active_index, item_count, variant, sync_key, syncPillToActive]);

  useLayoutEffect(() => {
    const bar = bar_ref.current;
    if (!bar || typeof ResizeObserver === "undefined") {
      return;
    }
    let lastWidth = bar.clientWidth;
    let lastHeight = bar.clientHeight;
    const observer = new ResizeObserver(() => {
      const nextWidth = bar.clientWidth;
      const nextHeight = bar.clientHeight;
      if (nextWidth === lastWidth && nextHeight === lastHeight && metrics_ref.current) {
        return;
      }
      lastWidth = nextWidth;
      lastHeight = nextHeight;
      syncPillToActive(true);
    });
    observer.observe(bar);
    return () => observer.disconnect();
  }, [syncPillToActive]);

  useEffect(() => stopLoop, [stopLoop]);

  const handlePointerDown = useCallback(
    (event: ReactPointerEvent<HTMLDivElement>) => {
      if (event.button !== 0 || drag_ref.current !== null || prefersReducedMotion()) {
        return;
      }
      const bar = bar_ref.current;
      const pill = pill_ref.current;
      const current_active = latest_ref.current.active_index;
      if (!bar || !pill || current_active < 0) {
        return;
      }
      const metrics = measureTrackMetrics(bar, latest_ref.current.item_count);
      if (!metrics) {
        return;
      }
      metrics_ref.current = metrics;

      const nowS = performance.now() / 1000;
      if (!physics_ref.current) {
        const active = queryItems(bar)[current_active];
        const [left, right] = resolveItemSpan(metrics, current_active, active);
        physics_ref.current = createPillState(left, right, metrics.baseHeight, nowS);
        is_visible_ref.current = true;
      }

      drag_ref.current = {
        pointerId: event.pointerId,
        startX: event.clientX,
        lastX: event.clientX,
        lastTimeS: nowS,
        isScrubbing: false,
      };
      last_preview_index_ref.current = -1;

      beginPress(physics_ref.current, nowS);
      ensureLoop();
    },
    [ensureLoop],
  );

  const handlePointerMove = useCallback(
    (event: ReactPointerEvent<HTMLDivElement>) => {
      const drag = drag_ref.current;
      const bar = bar_ref.current;
      const state = physics_ref.current;
      const metrics = metrics_ref.current;
      if (!drag || drag.pointerId !== event.pointerId || !bar || !state || !metrics) {
        return;
      }

      const nowS = performance.now() / 1000;
      let deltaX = event.clientX - drag.lastX;

      if (!drag.isScrubbing) {
        const totalDx = event.clientX - drag.startX;
        if (Math.abs(totalDx) < SCRUB_THRESHOLD_PX) {
          drag.lastX = event.clientX;
          drag.lastTimeS = nowS;
          return;
        }
        drag.isScrubbing = true;
        suppress_click_ref.current = true;
        beginDrag(state, metrics, drag.lastTimeS);
        deltaX = totalDx;
        try {
          bar.setPointerCapture(event.pointerId);
        } catch {
          // 忽略不支持捕获的环境。
        }
      }

      drag.lastX = event.clientX;
      drag.lastTimeS = nowS;

      applyDragDelta(state, deltaX, metrics, nowS);
      paintPill(state, metrics);
      ensureLoop();

      const count = latest_ref.current.item_count;
      const centerX = (state.left + state.right) * 0.5 - metrics.trackLeft;
      const nextIdx = clamp(Math.floor(centerX / Math.max(1, metrics.itemWidth)), 0, count - 1);
      setScrubIndex((prev) => (prev === nextIdx ? prev : nextIdx));
      if (last_preview_index_ref.current !== nextIdx) {
        last_preview_index_ref.current = nextIdx;
        latest_ref.current.on_scrub_preview?.(nextIdx);
      }
    },
    [ensureLoop, paintPill],
  );

  const finishScrub = useCallback(
    (event: ReactPointerEvent<HTMLDivElement>, cancelled: boolean) => {
      const drag = drag_ref.current;
      const bar = bar_ref.current;
      const state = physics_ref.current;
      const metrics = metrics_ref.current;
      if (!drag || drag.pointerId !== event.pointerId) {
        return;
      }
      const wasScrubbing = drag.isScrubbing;
      drag_ref.current = null;

      if (bar && bar.hasPointerCapture(event.pointerId)) {
        try {
          bar.releasePointerCapture(event.pointerId);
        } catch {
          // 忽略释放失败。
        }
      }

      if (!state || !metrics) {
        return;
      }

      if (!wasScrubbing) {
        endPressWithoutDrag(state);
        ensureLoop();
        return;
      }

      const { item_count: count, active_index: current_active } = latest_ref.current;
      const nowS = performance.now() / 1000;
      const targetIdx = pickSnapIndex(
        state,
        metrics,
        count,
        cancelled,
        current_active,
        nowS,
      );
      setScrubIndex(null);

      const targetElement = queryItems(bar ?? document.documentElement)[targetIdx];
      const [targetLeft, targetRight] = resolveItemSpan(metrics, targetIdx, targetElement);
      startSnap(state, targetLeft, targetRight, metrics, true, nowS);
      ensureLoop();

      if (!cancelled) {
        latest_ref.current.on_scrub_commit?.(targetIdx);
      }

      // 下一事件循环恢复点击，避免抬手瞬间的合成 click 误触。
      window.setTimeout(() => {
        suppress_click_ref.current = false;
      }, 0);
    },
    [ensureLoop],
  );

  const handlePointerUp = useCallback(
    (event: ReactPointerEvent<HTMLDivElement>) => finishScrub(event, false),
    [finishScrub],
  );

  const handlePointerCancel = useCallback(
    (event: ReactPointerEvent<HTMLDivElement>) => finishScrub(event, true),
    [finishScrub],
  );

  const is_click_suppressed = useCallback(() => suppress_click_ref.current, []);

  return {
    bar_ref,
    pill_ref,
    scrub_index,
    handle_pointer_down: handlePointerDown,
    handle_pointer_move: handlePointerMove,
    handle_pointer_up: handlePointerUp,
    handle_pointer_cancel: handlePointerCancel,
    is_click_suppressed,
  };
}

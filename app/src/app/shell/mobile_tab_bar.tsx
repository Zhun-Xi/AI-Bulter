import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import { useLocation, useNavigate } from "react-router-dom";
import { cn } from "@/shared/lib/cn";
import { prefersReducedMotion } from "@/ui/motion/reduced_motion";
import { LiquidGlassSurface } from "@/ui/primitives/liquid_glass";
import { isNavEntryActive, SETTINGS_ENTRY, TAB_ENTRIES, type NavEntry } from "./nav_entries";
import { usePageChromeStore } from "./page_chrome";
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
} from "./tab_pill_physics";

export interface MobileTabBarProps {
  /** 主胶囊页签项；默认使用 `TAB_ENTRIES`（聊天 / 记忆 / 日程）。 */
  entries?: NavEntry[];
  /** 右侧独立圆形按钮；默认使用 `SETTINGS_ENTRY`（设置），传 `null` 时隐藏。 */
  trailingEntry?: NavEntry | null;
  /** 是否在底栏与主内容区之间显示对比度增强渐变（默认 true）。 */
  scrim?: boolean;
  /** 页签切换是否替换当前历史条目（默认 false）。见 `PageTabBarConfig.replaceHistory`。 */
  replaceHistory?: boolean;
}

/** 触发横向拖选胶囊的最小位移阈值（px），避免轻点被误判成拖动。 */
const SCRUB_THRESHOLD_PX = 8;
/** 无法读取内边距时的兜底槽位内缩（与 Tailwind `p-1` 一致）。 */
const FALLBACK_INNER_PAD_PX = 4;

interface DragSession {
  pointerId: number;
  startX: number;
  lastX: number;
  lastTimeS: number;
  isScrubbing: boolean;
}

function measureTrackMetrics(bar: HTMLElement, entryCount: number): TrackMetrics | null {
  const barWidth = bar.clientWidth;
  const barHeight = bar.clientHeight;
  if (barWidth <= 0 || barHeight <= 0 || entryCount <= 0) {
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
  const itemWidth = (trackRight - trackLeft) / entryCount;

  return {
    barWidth,
    barHeight,
    trackLeft,
    trackRight,
    baseHeight,
    itemWidth,
  };
}

function resolveTabSpan(
  metrics: TrackMetrics,
  index: number,
  activeElement?: HTMLElement | null,
): [number, number] {
  if (activeElement && activeElement.offsetWidth > 0) {
    return [activeElement.offsetLeft, activeElement.offsetLeft + activeElement.offsetWidth];
  }
  const left = metrics.trackLeft + index * metrics.itemWidth;
  return [left, left + metrics.itemWidth];
}

/**
 * 移动端 Apple HIG 液态玻璃标签页栏：
 *
 * - 悬浮于内容之上（内容从玻璃底部滑过产生真实折射与模糊）；
 * - 左侧主胶囊承载三个核心页签（聊天 / 记忆 / 日程），右侧独立圆形玻璃钮承载「设置」；
 * - 选中态胶囊支持点击弹簧过渡（可打断）与横向 1:1 滑动搓选（边缘橡皮筋阻力）；
 * - 颜色、尺寸、圆角与间距全部绑定 `styles.css` 设计令牌。
 */
export function MobileTabBar({
  entries = TAB_ENTRIES,
  trailingEntry = SETTINGS_ENTRY,
  scrim = true,
  replaceHistory = false,
}: MobileTabBarProps = {}) {
  const { pathname } = useLocation();
  const navigate = useNavigate();

  const bar_ref = useRef<HTMLDivElement | null>(null);
  const pill_ref = useRef<HTMLSpanElement | null>(null);
  const physics_ref = useRef<PillPhysicsState | null>(null);
  const metrics_ref = useRef<TrackMetrics | null>(null);
  const drag_ref = useRef<DragSession | null>(null);
  const raf_ref = useRef<number | null>(null);
  const last_frame_s_ref = useRef<number>(0);
  const is_visible_ref = useRef(false);
  const suppress_click_ref = useRef(false);

  const [scrub_index, setScrubIndex] = useState<number | null>(null);

  const active_index = entries.findIndex((entry) => isNavEntryActive(entry, pathname));
  const is_trailing_active = trailingEntry ? trailingEntry.matchPath(pathname) : false;

  const paintPill = useCallback((state: PillPhysicsState, metrics: TrackMetrics) => {
    const pill = pill_ref.current;
    if (!pill) {
      return;
    }
    pill.style.clipPath = formatPillClipPath(state, metrics);
    pill.style.opacity = is_visible_ref.current ? "1" : "0";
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
      pill_ref.current.style.willChange = "clip-path";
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

      const metrics = measureTrackMetrics(bar, entries.length);
      if (!metrics) {
        return;
      }
      metrics_ref.current = metrics;

      const active = bar.querySelector<HTMLElement>("[data-active='true']");
      if (!active || active_index < 0) {
        is_visible_ref.current = false;
        stopLoop();
        pill.style.opacity = "0";
        return;
      }

      const [targetLeft, targetRight] = resolveTabSpan(metrics, active_index, active);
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
    [active_index, ensureLoop, entries.length, paintPill, stopLoop],
  );

  useLayoutEffect(() => {
    syncPillToActive(false);
  }, [pathname, entries, syncPillToActive]);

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

  function go(to: string, is_active: boolean, event: React.MouseEvent): void {
    if (suppress_click_ref.current) {
      event.preventDefault();
      suppress_click_ref.current = false;
      return;
    }
    if (is_active || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) {
      return;
    }
    event.preventDefault();
    void navigate(to, replaceHistory ? { replace: true } : undefined);
  }

  function handlePointerDown(event: React.PointerEvent<HTMLDivElement>): void {
    if (event.button !== 0 || drag_ref.current !== null || prefersReducedMotion()) {
      return;
    }
    const bar = bar_ref.current;
    const pill = pill_ref.current;
    if (!bar || !pill || active_index < 0) {
      return;
    }
    const metrics = measureTrackMetrics(bar, entries.length);
    if (!metrics) {
      return;
    }
    metrics_ref.current = metrics;

    const nowS = performance.now() / 1000;
    if (!physics_ref.current) {
      const active = bar.querySelector<HTMLElement>("[data-active='true']");
      const [left, right] = resolveTabSpan(metrics, active_index, active);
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

    beginPress(physics_ref.current, nowS);
    ensureLoop();
  }

  function handlePointerMove(event: React.PointerEvent<HTMLDivElement>): void {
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

    const centerX = (state.left + state.right) * 0.5 - metrics.trackLeft;
    const nextIdx = clamp(Math.floor(centerX / Math.max(1, metrics.itemWidth)), 0, entries.length - 1);
    setScrubIndex((prev) => (prev === nextIdx ? prev : nextIdx));
  }

  function finishScrub(event: React.PointerEvent<HTMLDivElement>, cancelled: boolean): void {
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

    const nowS = performance.now() / 1000;
    const targetIdx = pickSnapIndex(state, metrics, entries.length, cancelled, active_index, nowS);
    setScrubIndex(null);

    const tabLinks = bar?.querySelectorAll<HTMLElement>("[role='tab']");
    const targetElement = tabLinks?.[targetIdx] ?? null;
    const [targetLeft, targetRight] = resolveTabSpan(metrics, targetIdx, targetElement);
    startSnap(state, targetLeft, targetRight, metrics, true, nowS);
    ensureLoop();

    const targetEntry = entries[targetIdx];
    if (!cancelled && targetEntry && !isNavEntryActive(targetEntry, pathname)) {
      void navigate(targetEntry.to, replaceHistory ? { replace: true } : undefined);
    }

    // 下一事件循环恢复点击，避免抬手瞬间的合成 click 误触。
    window.setTimeout(() => {
      suppress_click_ref.current = false;
    }, 0);
  }

  const visual_active_index = scrub_index ?? active_index;

  return (
    <div className="pointer-events-none absolute inset-x-0 bottom-0 z-30">
      {/* 底部对比度增强渐变：在底栏与主内容区之间铺一层薄渐变，避免硬切割。 */}
      {scrim ? (
        <div
          aria-hidden="true"
          className="pointer-events-none absolute inset-x-0 bottom-0 h-[calc(var(--mobile-tab-bar-clearance)+20px)]"
          style={{
            background:
              "linear-gradient(to top, rgba(0, 0, 0, 0.08) 0%, rgba(0, 0, 0, 0) 100%)",
          }}
        />
      ) : null}

      <nav
        aria-label="主导航"
        className="relative mx-auto flex w-full items-center gap-[var(--mobile-tab-bar-gap)] px-[var(--mobile-tab-bar-inset-x)] pb-[var(--mobile-tab-bar-bottom)] pt-1 md:max-w-[440px]"
      >
        {/* 主悬浮液态玻璃胶囊（聊天 / 记忆 / 日程） */}
        <div
          ref={bar_ref}
          role="tablist"
          data-swipe-exempt=""
          onPointerDown={handlePointerDown}
          onPointerMove={handlePointerMove}
          onPointerUp={(event) => finishScrub(event, false)}
          onPointerCancel={(event) => finishScrub(event, true)}
          className={cn(
            "pointer-events-auto relative flex h-[var(--mobile-tab-bar-height)] flex-1 select-none items-center rounded-pill p-1",
            "shadow-[var(--shadow-tab-bar)]",
          )}
        >
          <LiquidGlassSurface
            asBackground
            variant="capsule"
            requireRefractionInLight={false}
            tintMode="subtle"
            tintAlpha={0.44}
          />

          {/* 内部选中态胶囊：仅保留单层背景色（无阴影/无二次模糊），通过 clip-path 驱动左右坐标与高度 */}
          <span
            ref={pill_ref}
            aria-hidden="true"
            className="pointer-events-none absolute inset-0 z-[1] bg-[var(--color-tab-pill-bg)]"
            style={{ opacity: 0 }}
          />

          {entries.map((entry, index) => {
            const is_route_active = isNavEntryActive(entry, pathname);
            const is_highlighted = visual_active_index === index;
            return (
              <a
                key={entry.to}
                href={`#${entry.to}`}
                role="tab"
                aria-selected={is_route_active}
                data-active={is_route_active}
                aria-current={is_route_active ? "page" : undefined}
                draggable={false}
                onClick={(event) => go(entry.to, is_route_active, event)}
                className={cn(
                  "relative z-10 flex min-h-11 min-w-0 flex-1 flex-col items-center justify-center gap-[3px] rounded-pill",
                  "text-[10.5px] leading-none tracking-[0.01em]",
                  "transition-[color,transform] duration-[var(--duration-instant)] ease-[var(--ease-out)]",
                  "active:scale-[0.94] motion-reduce:transition-none motion-reduce:active:scale-100",
                  is_highlighted
                    ? "font-semibold text-[var(--color-tab-active-fg)]"
                    : "font-medium text-[var(--color-tab-inactive-fg)]",
                )}
              >
                <entry.icon
                  size={21}
                  strokeWidth={is_highlighted ? 2.15 : 1.75}
                  aria-hidden="true"
                />
                <span>{entry.label}</span>
              </a>
            );
          })}
        </div>

        {/* 右侧独立悬浮圆形玻璃钮（默认：设置，对应 Apple HIG 独立角色圆钮） */}
        {trailingEntry ? (
          <button
            type="button"
            aria-label={trailingEntry.label}
            aria-current={is_trailing_active ? "page" : undefined}
            onClick={(event) => go(trailingEntry.to, is_trailing_active, event)}
            className={cn(
              "pointer-events-auto relative flex size-[var(--mobile-tab-bar-height)] shrink-0 flex-col items-center justify-center gap-[3px] rounded-full",
              "text-[10.5px] font-medium leading-none tracking-[0.01em] shadow-[var(--shadow-tab-bar)]",
              "transition-[color,transform] duration-[var(--duration-instant)] ease-[var(--ease-out)]",
              "active:scale-[0.93] motion-reduce:transition-none motion-reduce:active:scale-100",
              is_trailing_active
                ? "bg-accent font-semibold text-accent-fg"
                : "text-[var(--color-tab-inactive-fg)]",
            )}
          >
            {is_trailing_active ? null : (
              <LiquidGlassSurface
                asBackground
                variant="capsule"
                requireRefractionInLight={false}
                tintMode="subtle"
                tintAlpha={0.44}
              />
            )}
            <trailingEntry.icon
              size={21}
              strokeWidth={is_trailing_active ? 2.15 : 1.75}
              className="relative z-10"
              aria-hidden="true"
            />
            <span className="relative z-10">{trailingEntry.label}</span>
          </button>
        ) : null}
      </nav>
    </div>
  );
}

/**
 * 壳层底栏宿主：订阅页面注册的 `tab_bar` 配置并渲染已实现的 `MobileTabBar`。
 */
export function PageTabBarHost() {
  const tab_bar = usePageChromeStore((state) => state.tab_bar);
  if (!tab_bar.visible) {
    return null;
  }
  return (
    <MobileTabBar
      entries={tab_bar.entries}
      trailingEntry={tab_bar.trailingEntry}
      scrim={tab_bar.scrim}
      replaceHistory={tab_bar.replaceHistory}
    />
  );
}

import { useEffect, useRef, useState } from "react";
import { cn } from "@/shared/lib/cn";
import { EASE_IN } from "@/ui/motion/curves";
import { prefersReducedMotion } from "@/ui/motion/reduced_motion";

const HINT_TEXT = "下拉查看历史会话";
const ARMED_TEXT = "松手查看历史会话";
const SWEEP_ITERATION_MS = 1800;
const SWEEP_ITERATIONS = 3;
const SWEEP_TOTAL_MS = SWEEP_ITERATION_MS * SWEEP_ITERATIONS;
const FADE_MS = 280;
const REDUCED_STATIC_MS = 1800;
const REDUCED_FADE_MS = 180;

/** 进程内标记：冷启动首次进入首页播放完整扫光；同进程从历史返回只显示静态提示。 */
let session_hint_played = false;

type HintPhase = "sweep" | "static" | "hidden";

/**
 * 首页顶栏提示：「下拉查看历史会话」。
 *
 * - 冷启动首次进入：扫光 3 次 × 1.8s（共 5.4s），随后模糊 + 淡出 280ms ease-in，留空；
 * - 同进程从历史返回：静态显示，不重播、不自动淡出；
 * - 下拉越过阈值（armed）：立即显示「松手查看历史会话」，取消后恢复当前基础状态；
 * - reduced-motion：不扫光、不模糊，静态 1.8s 后 180ms 淡出。
 */
export function HintTitle({ armed }: { armed: boolean }) {
  const reduced = prefersReducedMotion();
  const [phase, setPhase] = useState<HintPhase>(() =>
    session_hint_played ? "static" : "sweep",
  );
  const text_ref = useRef<HTMLSpanElement | null>(null);
  const animation_ref = useRef<Animation | null>(null);

  useEffect(() => {
    if (phase !== "sweep") {
      if (phase === "static") {
        // 从历史返回的静态提示：确认进程标记，避免异常情况下后续重播。
        session_hint_played = true;
      }
      return;
    }
    let cancelled = false;
    const timers: number[] = [];
    timers.push(
      window.setTimeout(() => {
        session_hint_played = true;
      }, 0),
    );
    const sweep_total_ms = reduced ? REDUCED_STATIC_MS : SWEEP_TOTAL_MS;
    const fade_ms = reduced ? REDUCED_FADE_MS : FADE_MS;
    timers.push(
      window.setTimeout(() => {
        if (cancelled) {
          return;
        }
        const element = text_ref.current;
        if (!element || typeof element.animate !== "function") {
          setPhase("hidden");
          return;
        }
        const frames = reduced
          ? [{ opacity: 1 }, { opacity: 0 }]
          : [
              { opacity: 1, filter: "blur(0px)" },
              { opacity: 0, filter: "blur(6px)" },
            ];
        let animation: Animation;
        try {
          animation = element.animate(frames, {
            duration: fade_ms,
            easing: EASE_IN,
            fill: "both",
          });
        } catch {
          setPhase("hidden");
          return;
        }
        animation_ref.current = animation;
        animation.finished.then(
          () => {
            if (cancelled) {
              return;
            }
            // 先切到 hidden 让 opacity-0 类落到 DOM，再由 effect cleanup 在提交后 cancel；
            // 若先 cancel 会恢复自然 opacity:1，在状态提交前闪回一帧。
            setPhase("hidden");
          },
          () => {
            // 卸载 / 重挂载取消时无需处理。
          },
        );
      }, sweep_total_ms),
    );

    return () => {
      cancelled = true;
      for (const timer of timers) {
        window.clearTimeout(timer);
      }
      const running = animation_ref.current;
      animation_ref.current = null;
      running?.cancel();
    };
  }, [phase, reduced]);

  const is_hidden = phase === "hidden";

  return (
    <span className="relative inline-flex min-w-0 max-w-full items-center text-[16px] font-semibold leading-[1.35] tracking-[-0.01em] text-fg md:text-[15px]">
      <span
        ref={text_ref}
        aria-hidden={armed || is_hidden || undefined}
        className={cn(
          "relative inline-flex min-w-0 max-w-full items-center transition-opacity duration-[var(--duration-quick)] ease-[var(--ease-out)]",
          (is_hidden || armed) && "opacity-0",
        )}
      >
        {phase === "sweep" && !reduced ? (
          <span className="home-hint-glow" aria-hidden="true">
            {HINT_TEXT}
          </span>
        ) : null}
        <span className="relative truncate">{HINT_TEXT}</span>
      </span>
      <span
        aria-hidden={!armed || undefined}
        aria-live={armed ? "polite" : undefined}
        className={cn(
          "pointer-events-none absolute inset-0 z-20 flex items-center justify-center truncate transition-opacity duration-[var(--duration-quick)] ease-[var(--ease-out)]",
          armed ? "opacity-100" : "opacity-0",
        )}
      >
        {ARMED_TEXT}
      </span>
    </span>
  );
}

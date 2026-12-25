import { useEffect, useRef, useState } from "react";
import { cn } from "@/shared/lib/cn";
import { prefersReducedMotion } from "@/ui/motion/reduced_motion";

/** 轮播提示短语：每次仅显示一项。 */
export const IDLE_HINT_OPTIONS = ["粘贴截图", "拖进窗口", "跟我讲讲"] as const;

/** 每项驻留时长（毫秒）。 */
const IDLE_HINT_DWELL_MS = 2400;
/** 与思考摘要一致的切换动画时长（毫秒）。 */
const IDLE_HINT_SWAP_MS = 300;

interface ExitingHint {
  index: number;
  key: number;
}

/**
 * 首页 idle 文案中的轮播短语槽位（外层方括号与「，我帮你排上」保持静态）。
 *
 * 每次仅显示一个短语，按顺序首尾相接循环；
 * 旧文本模糊 + 变透明 + 上移，新文本由模糊渐清晰 + 渐显 + 上移，
 * 新旧使用同一 translateY 幅度与 ease-in-out 曲线，与思考摘要切换风格一致。
 */
export function IdleHintPhrase() {
  const reduced_motion = prefersReducedMotion();
  const [active_index, setActiveIndex] = useState(0);
  const [transition_key, setTransitionKey] = useState(0);
  const [exiting, setExiting] = useState<ExitingHint | null>(null);
  const active_index_ref = useRef(0);
  const transition_key_ref = useRef(0);

  useEffect(() => {
    const timer = window.setInterval(() => {
      const previous_index = active_index_ref.current;
      const next_index = (previous_index + 1) % IDLE_HINT_OPTIONS.length;
      active_index_ref.current = next_index;
      transition_key_ref.current += 1;
      const next_key = transition_key_ref.current;
      setActiveIndex(next_index);
      setTransitionKey(next_key);
      if (reduced_motion) {
        setExiting(null);
        return;
      }
      setExiting({ index: previous_index, key: next_key });
    }, IDLE_HINT_DWELL_MS);
    return () => window.clearInterval(timer);
  }, [reduced_motion]);

  // 过渡结束后卸载旧文本。
  useEffect(() => {
    if (!exiting) {
      return;
    }
    const timer = window.setTimeout(() => {
      setExiting((active) => (active?.key === exiting.key ? null : active));
    }, IDLE_HINT_SWAP_MS + 30);
    return () => window.clearTimeout(timer);
  }, [exiting]);

  return (
    <span className="idle-phrase-slot relative inline-block h-[1.25em] w-[4em] shrink-0">
      <span className="idle-phrase-viewport">
        {exiting && !reduced_motion ? (
          <span
            key={`exit-${exiting.key}`}
            aria-hidden="true"
            className="idle-phrase-line idle-phrase-line-exit"
          >
            {IDLE_HINT_OPTIONS[exiting.index]}
          </span>
        ) : null}
        <span
          key={`active-${transition_key}`}
          className={cn(
            "idle-phrase-line",
            transition_key > 0 && !reduced_motion && "idle-phrase-line-enter",
          )}
        >
          {IDLE_HINT_OPTIONS[active_index]}
        </span>
      </span>
    </span>
  );
}

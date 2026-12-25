import { useCallback, useEffect, useRef, useState, type RefObject } from "react";
import { ArrowDown } from "lucide-react";
import { cn } from "@/shared/lib/cn";
import { CircleButton } from "@/ui/primitives/button";
import { DURATION_INSTANT, DURATION_QUICK, EASE_IN, EASE_OUT } from "@/ui/motion/curves";
import { Presence, type PresenceMotion } from "@/ui/motion/presence";
import { prefersReducedMotion } from "@/ui/motion/reduced_motion";

/** 向上离开底部超过该距离后显示悬浮按钮。 */
const SHOW_SCROLL_BUTTON_THRESHOLD_PX = 120;
/** 回到底部附近该距离内时隐藏悬浮按钮（带滞回避免临界闪烁）。 */
const HIDE_SCROLL_BUTTON_THRESHOLD_PX = 64;
/** 自动回底平滑滚动的兜底收尾时长，防止极端情况下未触发 scrollend。 */
const AUTO_SCROLL_SETTLE_TIMEOUT_MS = 900;

const SCROLL_BUTTON_MOTION: PresenceMotion = {
  enter: {
    from: { opacity: "0", transform: "translate3d(0, 8px, 0) scale(0.88)" },
    to: { opacity: "1", transform: "translate3d(0, 0, 0) scale(1)" },
    duration: DURATION_QUICK,
    easing: EASE_OUT,
  },
  exit: {
    from: { opacity: "1", transform: "translate3d(0, 0, 0) scale(1)" },
    to: { opacity: "0", transform: "translate3d(0, 8px, 0) scale(0.88)" },
    duration: DURATION_INSTANT,
    easing: EASE_IN,
  },
};

export interface UseScrollToBottomOptions {
  /** 滚动容器 ref（如 `ElasticScrollView` 的 `scroll_ref`）。 */
  scroll_ref: RefObject<HTMLDivElement | null>;
  /** 可选内容节点 ref：内容增高但未触发 scroll 事件时同步检测距底距离。 */
  content_ref?: RefObject<HTMLElement | null>;
  /** 是否允许展示（加载中或空态传 false）。 */
  enabled?: boolean;
  /** 外部平滑滚动进行中：隐藏按钮并跳过内部贴底状态机，避免和外部 rAF 滚动抢时序。 */
  is_suppressed_ref?: RefObject<boolean>;
  /** 点击回到底部并启动滚动时回调（可用于提前恢复自动贴底标记）。 */
  on_scroll_start?: () => void;
  /** 平滑滚动到达底部或降级跳转完成时回调（可用于虚拟列表最终对齐）。 */
  on_reach_bottom?: () => void;
}

export interface UseScrollToBottomResult {
  is_visible: boolean;
  is_auto_scrolling_ref: RefObject<boolean>;
  scroll_to_bottom: () => void;
  sync: () => void;
}

/**
 * 监听聊天滚动容器距底距离，控制「滚动到底部」悬浮按钮显隐与可打断回底。
 */
export function useScrollToBottom({
  scroll_ref,
  content_ref,
  enabled = true,
  is_suppressed_ref,
  on_scroll_start,
  on_reach_bottom,
}: UseScrollToBottomOptions): UseScrollToBottomResult {
  const [is_visible, setVisible] = useState(false);
  const visible_ref = useRef(false);
  const is_auto_scrolling_ref = useRef(false);
  const auto_scroll_retries_ref = useRef(0);
  const last_scroll_top_ref = useRef(0);
  const settle_timer_ref = useRef(0);
  const callbacks_ref = useRef({ on_scroll_start, on_reach_bottom });
  callbacks_ref.current = { on_scroll_start, on_reach_bottom };

  const set_visible_if_changed = useCallback((next: boolean) => {
    if (visible_ref.current === next) {
      return;
    }
    visible_ref.current = next;
    setVisible(next);
  }, []);

  const clear_settle_timer = useCallback(() => {
    if (settle_timer_ref.current !== 0) {
      window.clearTimeout(settle_timer_ref.current);
      settle_timer_ref.current = 0;
    }
  }, []);

  const stop_auto_scroll = useCallback(
    (reached: boolean) => {
      if (!is_auto_scrolling_ref.current) {
        return;
      }
      is_auto_scrolling_ref.current = false;
      auto_scroll_retries_ref.current = 0;
      clear_settle_timer();
      if (reached) {
        callbacks_ref.current.on_reach_bottom?.();
      }
    },
    [clear_settle_timer],
  );

  const sync = useCallback(() => {
    const container = scroll_ref.current;
    if (!enabled || !container) {
      stop_auto_scroll(false);
      set_visible_if_changed(false);
      return;
    }
    if (is_suppressed_ref?.current) {
      set_visible_if_changed(false);
      return;
    }

    const scroll_top = container.scrollTop;
    const distance = container.scrollHeight - scroll_top - container.clientHeight;
    const max_scroll = container.scrollHeight - container.clientHeight;

    if (is_auto_scrolling_ref.current) {
      // 用户在回底途中向上反滚：立即打断自动回底，交还手动控制。
      if (scroll_top < last_scroll_top_ref.current - 4) {
        stop_auto_scroll(false);
      } else {
        last_scroll_top_ref.current = scroll_top;
        if (distance <= 4) {
          stop_auto_scroll(true);
          set_visible_if_changed(false);
        }
        return;
      }
    }

    last_scroll_top_ref.current = scroll_top;

    if (max_scroll <= SHOW_SCROLL_BUTTON_THRESHOLD_PX) {
      set_visible_if_changed(false);
      return;
    }

    if (visible_ref.current) {
      if (distance <= HIDE_SCROLL_BUTTON_THRESHOLD_PX) {
        set_visible_if_changed(false);
      }
    } else if (distance >= SHOW_SCROLL_BUTTON_THRESHOLD_PX) {
      set_visible_if_changed(true);
    }
  }, [enabled, is_suppressed_ref, scroll_ref, set_visible_if_changed, stop_auto_scroll]);

  const scroll_to_bottom = useCallback(() => {
    const container = scroll_ref.current;
    if (!container) {
      return;
    }
    const reduced = prefersReducedMotion();
    callbacks_ref.current.on_scroll_start?.();
    set_visible_if_changed(false);
    clear_settle_timer();

    if (reduced || typeof container.scrollTo !== "function") {
      is_auto_scrolling_ref.current = false;
      container.scrollTop = container.scrollHeight;
      last_scroll_top_ref.current = container.scrollTop;
      callbacks_ref.current.on_reach_bottom?.();
      return;
    }

    is_auto_scrolling_ref.current = true;
    auto_scroll_retries_ref.current = 0;
    last_scroll_top_ref.current = container.scrollTop;
    container.scrollTo({
      top: container.scrollHeight,
      behavior: "smooth",
    });
    settle_timer_ref.current = window.setTimeout(() => {
      settle_timer_ref.current = 0;
      const el = scroll_ref.current;
      if (el && is_auto_scrolling_ref.current) {
        const distance = el.scrollHeight - el.scrollTop - el.clientHeight;
        if (distance > 4) {
          el.scrollTop = el.scrollHeight;
        }
        stop_auto_scroll(true);
      }
      sync();
    }, AUTO_SCROLL_SETTLE_TIMEOUT_MS);
  }, [clear_settle_timer, scroll_ref, set_visible_if_changed, stop_auto_scroll, sync]);

  useEffect(() => {
    const container = scroll_ref.current;
    if (!container) {
      return;
    }
    sync();

    const handle_scroll = (): void => {
      sync();
    };
    const handle_scroll_end = (): void => {
      if (!is_auto_scrolling_ref.current) {
        return;
      }
      const distance =
        container.scrollHeight - container.scrollTop - container.clientHeight;
      // 平滑回底期间流式消息或虚拟列表测量可能拉长了 scrollHeight：未被用户打断则补齐到真正末尾。
      if (distance > 4) {
        if (auto_scroll_retries_ref.current < 1) {
          auto_scroll_retries_ref.current += 1;
          last_scroll_top_ref.current = container.scrollTop;
          container.scrollTo({
            top: container.scrollHeight,
            behavior: "smooth",
          });
          return;
        }
        container.scrollTop = container.scrollHeight;
      }
      stop_auto_scroll(true);
      sync();
    };
    const handle_wheel = (event: WheelEvent): void => {
      if (is_auto_scrolling_ref.current && event.deltaY < 0) {
        stop_auto_scroll(false);
        sync();
      }
    };
    const handle_touch_start = (): void => {
      if (is_auto_scrolling_ref.current) {
        stop_auto_scroll(false);
      }
    };

    container.addEventListener("scroll", handle_scroll, { passive: true });
    container.addEventListener("scrollend", handle_scroll_end, { passive: true });
    container.addEventListener("wheel", handle_wheel, { passive: true });
    container.addEventListener("touchstart", handle_touch_start, { passive: true });

    let observer: ResizeObserver | null = null;
    if (typeof ResizeObserver !== "undefined") {
      observer = new ResizeObserver(() => sync());
      observer.observe(container);
      const observed_content =
        content_ref?.current ??
        (container.firstElementChild instanceof HTMLElement
          ? container.firstElementChild
          : null);
      if (observed_content && observed_content !== container) {
        observer.observe(observed_content);
      }
    }

    return () => {
      container.removeEventListener("scroll", handle_scroll);
      container.removeEventListener("scrollend", handle_scroll_end);
      container.removeEventListener("wheel", handle_wheel);
      container.removeEventListener("touchstart", handle_touch_start);
      observer?.disconnect();
      clear_settle_timer();
    };
  }, [clear_settle_timer, content_ref, scroll_ref, stop_auto_scroll, sync]);

  return {
    is_visible: enabled && is_visible,
    is_auto_scrolling_ref,
    scroll_to_bottom,
    sync,
  };
}

export interface ScrollToBottomButtonProps {
  visible: boolean;
  on_click: () => void;
  label?: string;
  className?: string;
}

/**
 * 聊天界面悬浮液态玻璃「滚动到底部」按钮。
 *
 * 复用全站唯一圆形液态玻璃原语 `CircleButton` 与 `Presence` 进出场编排，
 * 悬浮在聊天输入栏正上方，跟随 `--chat-composer-clearance` 自动避让。
 */
export function ScrollToBottomButton({
  visible,
  on_click,
  label = "滚动到底部",
  className,
}: ScrollToBottomButtonProps) {
  return (
    <div
      className={cn(
        "pointer-events-none absolute inset-x-0 bottom-[calc(var(--chat-composer-clearance,84px)+12px)] z-10 flex justify-center",
        className,
      )}
    >
      <Presence
        open={visible}
        motion={SCROLL_BUTTON_MOTION}
        className={visible ? "pointer-events-auto" : "pointer-events-none"}
      >
        <CircleButton label={label} onClick={on_click}>
          <ArrowDown size={18} strokeWidth={2} aria-hidden="true" />
        </CircleButton>
      </Presence>
    </div>
  );
}

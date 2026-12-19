import {
  useLayoutEffect,
  useRef,
  useState,
  type CSSProperties,
  type MouseEvent as ReactMouseEvent,
  type ReactNode,
} from "react";
import { prefersReducedMotion } from "./reduced_motion";

/**
 * 一段进出场动画的描述。
 *
 * `to` 同时也是元素的静止样式：入场结束时停在 `to`，退场从当前实际样式出发
 * 走到 `exit.to`。这样「中途打断」不需要特殊分支——任何时刻都从真实样式续播。
 */
export interface MotionSpec {
  from: Keyframe;
  to: Keyframe;
  duration: number;
  easing: string;
}

export interface PresenceMotion {
  enter: MotionSpec;
  exit: MotionSpec;
}

export interface PresenceProps {
  open: boolean;
  motion: PresenceMotion;
  className?: string;
  style?: CSSProperties;
  /** 纯装饰层（遮罩）不传；内容层必传。 */
  children?: ReactNode;
  /** 退场动画真正播完、DOM 卸载之后调用（用于还原焦点等收尾）。 */
  on_exit_complete?: () => void;
  role?: string;
  "aria-modal"?: boolean;
  "aria-label"?: string;
  "aria-hidden"?: boolean;
  id?: string;
  onClick?: (event: ReactMouseEvent<HTMLDivElement>) => void;
}

/** 读出元素此刻的真实样式，作为续播的起点。 */
function readCurrentFrame(element: HTMLElement, keys: string[]): Keyframe {
  const computed = window.getComputedStyle(element);
  const frame: Keyframe = {};
  for (const key of keys) {
    frame[key] = computed.getPropertyValue(key);
  }
  return frame;
}

function collectKeys(motion: PresenceMotion): string[] {
  return Array.from(
    new Set([
      ...Object.keys(motion.enter.from),
      ...Object.keys(motion.enter.to),
      ...Object.keys(motion.exit.to),
    ]),
  );
}

/**
 * 进出场编排：打开即挂载并播入场，关闭先播退场、播完才卸载。
 *
 * 与 Radix Presence 的关键差别是**打断处理**：退场播到一半又打开时，
 * 取消退场并从当前那一帧的样式反向续播，不会跳回起点也不会闪一下。
 * 动画走 Web Animations API，结束信号是 `finished`（取消时 reject），
 * 不依赖 `animationend`，所以这里可以放心用 transform 之外的关键帧。
 */
export function Presence({
  open,
  motion,
  className,
  style,
  children,
  on_exit_complete,
  ...rest
}: PresenceProps) {
  const [is_rendered, setRendered] = useState(open);
  const element_ref = useRef<HTMLDivElement | null>(null);
  const animation_ref = useRef<Animation | null>(null);
  /** 每次开合换一个令牌：旧动画的收尾回调凭它作废。 */
  const token_ref = useRef(0);
  /** 这次挂载还没播过入场；入场从声明的起点出发，续播从真实样式出发。 */
  const is_fresh_ref = useRef(true);
  /** 上一轮编排是否已落定；同一目标下不重复播。 */
  const settled_target_ref = useRef<"open" | "closed" | null>(open ? "open" : null);
  const on_exit_ref = useRef(on_exit_complete);
  on_exit_ref.current = on_exit_complete;

  // 打开时在同一次渲染里挂载，避免「先空一帧再出现」。
  if (open && !is_rendered) {
    is_fresh_ref.current = true;
    setRendered(true);
  }

  useLayoutEffect(() => {
    const element = element_ref.current;
    if (!element) {
      return;
    }
    const target = open ? "open" : "closed";
    if (settled_target_ref.current === target) {
      return;
    }

    const token = (token_ref.current += 1);
    animation_ref.current?.cancel();
    animation_ref.current = null;
    settled_target_ref.current = null;
    element.dataset.state = target;

    const spec = target === "open" ? motion.enter : motion.exit;
    const keys = collectKeys(motion);
    const from =
      target === "open" && is_fresh_ref.current
        ? spec.from
        : readCurrentFrame(element, keys);
    is_fresh_ref.current = false;

    const finish = (): void => {
      if (token_ref.current !== token) {
        return;
      }
      animation_ref.current = null;
      settled_target_ref.current = target;
      if (target === "closed") {
        setRendered(false);
        on_exit_ref.current?.();
      }
    };

    if (prefersReducedMotion()) {
      // 减少动态效果：直接落到终点，但仍走微任务，保证退场后一定卸载。
      Object.assign(element.style, target === "open" ? motion.enter.to : motion.exit.to);
      queueMicrotask(finish);
      return;
    }

    const animation = element.animate([from, spec.to], {
      duration: spec.duration,
      easing: spec.easing,
      fill: "both",
    });
    animation_ref.current = animation;
    void animation.finished
      .then(() => {
        // fill: both 会把终点样式钉住；动画结束后交还给样式表。
        animation.cancel();
        finish();
      })
      .catch(() => {
        // 被取消（中途重开或重关）：新一轮编排已经接手，这里什么都不做。
      });
  }, [open, motion]);

  if (!is_rendered) {
    return null;
  }

  return (
    <div ref={element_ref} className={className} style={style} {...rest}>
      {children}
    </div>
  );
}

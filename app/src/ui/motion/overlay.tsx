import {
  useEffect,
  useRef,
  type ReactNode,
  type RefObject,
} from "react";
import { createPortal } from "react-dom";

/** 焦点陷阱里「可聚焦」的判定；`tabindex="-1"` 不参与 Tab 循环但可被脚本聚焦。 */
const FOCUSABLE_SELECTOR = [
  "a[href]",
  "button:not([disabled])",
  "input:not([disabled]):not([type='hidden'])",
  "select:not([disabled])",
  "textarea:not([disabled])",
  "[tabindex]:not([tabindex='-1'])",
].join(",");

function listFocusable(container: HTMLElement): HTMLElement[] {
  return Array.from(container.querySelectorAll<HTMLElement>(FOCUSABLE_SELECTOR)).filter(
    (element) => element.offsetParent !== null || element === document.activeElement,
  );
}

/**
 * 焦点陷阱：浮层打开期间 Tab 只在浮层内循环，关闭后焦点回到触发处。
 *
 * `auto_focus=false` 用于手机形态：打开弹窗就聚焦第一个输入框会直接弹软键盘，
 * 把刚打开的内容挤掉半屏。
 */
export function useFocusTrap(
  container_ref: RefObject<HTMLElement | null>,
  is_open: boolean,
  auto_focus: boolean,
): void {
  const return_focus_ref = useRef<HTMLElement | null>(null);

  useEffect(() => {
    if (!is_open) {
      return;
    }
    const container = container_ref.current;
    if (!container) {
      return;
    }
    return_focus_ref.current = document.activeElement instanceof HTMLElement
      ? document.activeElement
      : null;

    if (auto_focus) {
      const focusable = listFocusable(container);
      (focusable[0] ?? container).focus({ preventScroll: true });
    }

    function handleKeyDown(event: KeyboardEvent): void {
      if (event.key !== "Tab" || !container) {
        return;
      }
      const focusable = listFocusable(container);
      if (focusable.length === 0) {
        event.preventDefault();
        return;
      }
      const first = focusable[0];
      const last = focusable[focusable.length - 1];
      const active = document.activeElement;
      if (event.shiftKey && (active === first || !container.contains(active))) {
        event.preventDefault();
        last.focus();
        return;
      }
      if (!event.shiftKey && active === last) {
        event.preventDefault();
        first.focus();
      }
    }

    document.addEventListener("keydown", handleKeyDown, true);
    return () => {
      document.removeEventListener("keydown", handleKeyDown, true);
      return_focus_ref.current?.focus({ preventScroll: true });
      return_focus_ref.current = null;
    };
  }, [container_ref, is_open, auto_focus]);
}

/** 浮层打开期间锁住页面滚动，避免背景跟着一起滚。 */
export function useScrollLock(is_open: boolean): void {
  useEffect(() => {
    if (!is_open) {
      return;
    }
    const previous = document.body.style.overflow;
    document.body.style.overflow = "hidden";
    return () => {
      document.body.style.overflow = previous;
    };
  }, [is_open]);
}

/**
 * 把浮层渲染到 body 下。
 *
 * 浮层需要脱离父级的 `overflow: hidden` 与层叠上下文，所以统一走 portal。
 * React 的事件仍按组件树冒泡，所以父级行上的 `onClick` 依然收得到菜单里的点击，
 * 调用方需要自行判断事件来源（见会话行的 `handleClick`）。
 */
export function OverlayPortal({ children }: { children: ReactNode }) {
  return createPortal(children, document.body);
}

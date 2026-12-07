import { useEffect, useRef } from "react";

interface OverlayEntry {
  dismiss: () => void;
}

/** 当前打开的浮层栈，栈尾是最上层。全应用唯一，登记顺序即叠放顺序。 */
const overlayStack: OverlayEntry[] = [];

/**
 * 关掉最上层浮层。没有浮层可关时返回 false，
 * 调用方（原生壳）据此回落到默认行为：网页历史后退，否则退出。
 */
function dismissTopOverlay(): boolean {
  const top = overlayStack[overlayStack.length - 1];
  if (!top) {
    return false;
  }
  top.dismiss();
  return true;
}

/** 当前打开的浮层数量（0 表示没有浮层）。供手势层判断「此刻该不该接管横滑」。 */
export function count_open_overlays(): number {
  return overlayStack.length;
}

/**
 * 把一个浮层登记进返回手势：打开期间按返回键只关它，不动路由。
 *
 * 弹窗、下拉、侧栏抽屉都用这一个钩子，谁最后打开谁先关。
 */
export function useBackDismiss(is_open: boolean, dismiss: () => void): void {
  // 回调放进 ref：登记只跟开合状态走，不随每次渲染重新入栈。
  const dismiss_ref = useRef(dismiss);
  dismiss_ref.current = dismiss;

  useEffect(() => {
    if (!is_open) {
      return;
    }
    const entry: OverlayEntry = { dismiss: () => dismiss_ref.current() };
    overlayStack.push(entry);
    return () => {
      const index = overlayStack.indexOf(entry);
      if (index >= 0) {
        overlayStack.splice(index, 1);
      }
    };
  }, [is_open]);
}

declare global {
  interface Window {
    /**
     * Android 原生返回键的入口：返回 true 表示网页已消费（关掉了一个浮层）。
     * 由 MainActivity 在收到返回键时调用。
     */
    __aiBulterBack?: () => boolean;
  }
}

let is_bridge_installed = false;

/** 把返回入口挂到 window 上供原生壳调用；重复调用无副作用。 */
export function installBackDismissBridge(): void {
  if (is_bridge_installed) {
    return;
  }
  is_bridge_installed = true;
  window.__aiBulterBack = dismissTopOverlay;
}

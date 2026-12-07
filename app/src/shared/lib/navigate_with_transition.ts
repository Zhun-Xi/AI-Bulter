import { flushSync } from "react-dom";
import type { NavigateFunction, NavigateOptions, To } from "react-router-dom";

/** 浏览器/WebView 是否支持 View Transitions（Android WebView 需 Chromium 111+）。 */
function supportsViewTransition(): boolean {
  return typeof document.startViewTransition === "function";
}

/** 系统是否要求减少动态效果。 */
function prefersReducedMotion(): boolean {
  return typeof matchMedia === "function"
    ? matchMedia("(prefers-reduced-motion: reduce)").matches
    : false;
}

/**
 * 带 View Transition 的跳转。
 *
 * 相比 React Router 的 `viewTransition` 选项，这里不依赖 Data Router：
 * 项目用的是声明式 `<HashRouter>`，`navigate(to, { viewTransition: true })`
 * 在该模式下不生效，所以直接调浏览器 API 包一层同步提交。
 *
 * 不支持或用户要求减少动效时，退化为普通跳转，无副作用。
 */
export function navigateWithTransition(
  navigate: NavigateFunction,
  to: To,
  options?: NavigateOptions,
): void {
  if (!supportsViewTransition() || prefersReducedMotion()) {
    void navigate(to, options);
    return;
  }
  document.startViewTransition(() => {
    // View Transition 要求回调里完成 DOM 变更；同步提交才能被截到快照。
    flushSync(() => {
      void navigate(to, options);
    });
  });
}

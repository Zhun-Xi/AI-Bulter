import { useEffect } from "react";
import { useAppStore } from "@/stores/app_store";

/** 布局视口比可视视口高出这么多，就认定软键盘弹出来了。 */
const KEYBOARD_MIN_HEIGHT_PX = 120;

/**
 * 把当前「真正可见」的高度写进 --app-height，并派生「键盘是否弹出」。
 *
 * 软键盘弹出时 WebView 只缩小可视视口（visualViewport），100vh 纹丝不动；
 * 应用根节点与所有铺满视口的浮层都引用这个变量，键盘一出来整体就让位。
 * 桌面端两个高度始终相等，等于什么都没发生。
 */
function syncAppViewport(): void {
  const viewport = window.visualViewport;
  const layout_height = window.innerHeight;
  // 双指缩放也会缩小可视视口：乘回缩放比例，避免放大页面时应用跟着重排。
  const visible_height = Math.round(
    Math.min((viewport?.height ?? layout_height) * (viewport?.scale ?? 1), layout_height),
  );
  document.documentElement.style.setProperty("--app-height", `${visible_height}px`);
  useAppStore
    .getState()
    .setKeyboardOpen(layout_height - visible_height > KEYBOARD_MIN_HEIGHT_PX);
}

/** 应用壳挂载时调用一次；全应用只有这里读 visualViewport。 */
export function useAppViewport(): void {
  useEffect(() => {
    const viewport = window.visualViewport;
    syncAppViewport();
    window.addEventListener("resize", syncAppViewport);
    viewport?.addEventListener("resize", syncAppViewport);
    viewport?.addEventListener("scroll", syncAppViewport);
    return () => {
      window.removeEventListener("resize", syncAppViewport);
      viewport?.removeEventListener("resize", syncAppViewport);
      viewport?.removeEventListener("scroll", syncAppViewport);
    };
  }, []);
}

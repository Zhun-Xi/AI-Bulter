import { useEffect } from "react";
import { useAppStore } from "@/stores/app_store";

/** 布局视口比可视视口高出这么多，就认定软键盘弹出来了。 */
const KEYBOARD_MIN_HEIGHT_PX = 120;

/** Android 原生注入的安全区接口（系统栏 + 刘海，CSS 像素）；桌面与浏览器没有，回落到 CSS 的 env()。 */
interface SafeAreaBridge {
  getCssInsets(): string;
  /**
   * 右滑手势可用的纵向范围（CSS 像素）；top < 0 表示没有排除带。
   * 手势导航下只有排除带内的横滑不会被 SystemUI 抢走。
   */
  getSwipeBand?(): string;
}

declare global {
  interface Window {
    aiBulterSafeArea?: SafeAreaBridge;
  }
}

type SafeAreaSide = "top" | "right" | "bottom" | "left";
const SAFE_AREA_SIDES: SafeAreaSide[] = ["top", "right", "bottom", "left"];

/**
 * 向原生取安全区并写进 --safe-*。
 * WebView 的 env(safe-area-inset-*) 在 Android 上只报顶部刘海，底部手势条与横屏左右靠这里补齐。
 */
function syncSafeArea(): void {
  const bridge = window.aiBulterSafeArea;
  if (!bridge) {
    return;
  }
  let insets: Record<SafeAreaSide, number>;
  try {
    insets = JSON.parse(bridge.getCssInsets());
  } catch {
    // 接口不可用时保持 CSS 默认值。
    return;
  }
  for (const side of SAFE_AREA_SIDES) {
    document.documentElement.style.setProperty(`--safe-${side}`, `${insets[side]}px`);
  }
}

let was_keyboard_open = false;

/**
 * 把当前「真正可见」的高度写进 --app-height，并派生「键盘是否弹出」。
 *
 * 软键盘弹出时 WebView 只缩小可视视口（visualViewport），100vh 纹丝不动；
 * 应用根节点与所有铺满视口的浮层都引用这个变量，键盘一出来整体就让位。
 * 桌面端两个高度始终相等，等于什么都没发生。
 *
 * 同时写 --app-top 与 --keyboard-inset：position: fixed 锚在布局视口上，
 * 底部抽屉只有按键盘高度抬起，才不会整块落到键盘下面。
 */
function syncAppViewport(): void {
  const viewport = window.visualViewport;
  const layout_height = window.innerHeight;
  // 双指缩放也会缩小可视视口：乘回缩放比例，避免放大页面时应用跟着重排。
  const visible_height = Math.round(
    Math.min((viewport?.height ?? layout_height) * (viewport?.scale ?? 1), layout_height),
  );
  const app_top = Math.round(viewport?.offsetTop ?? 0);
  const keyboard_inset = Math.max(0, layout_height - app_top - visible_height);
  const root_style = document.documentElement.style;
  root_style.setProperty("--app-height", `${visible_height}px`);
  root_style.setProperty("--app-top", `${app_top}px`);
  root_style.setProperty("--keyboard-inset", `${keyboard_inset}px`);
  const is_keyboard_open = layout_height - visible_height > KEYBOARD_MIN_HEIGHT_PX;
  useAppStore.getState().setKeyboardOpen(is_keyboard_open);
  // 键盘开合时底部安全区跟着变：键盘弹出后键盘本身就是底边，不再给手势条留白。
  if (is_keyboard_open !== was_keyboard_open) {
    was_keyboard_open = is_keyboard_open;
    syncSafeArea();
  }
}

/** 应用壳挂载时调用一次；全应用只有这里读 visualViewport、只有这里向原生取安全区。 */
export function useAppViewport(): void {
  useEffect(() => {
    const viewport = window.visualViewport;
    syncSafeArea();
    syncAppViewport();
    // 横竖屏切换走窗口尺寸变化：安全区（刘海换了边）要重新取。
    const handleWindowResize = (): void => {
      syncSafeArea();
      syncAppViewport();
    };
    window.addEventListener("resize", handleWindowResize);
    viewport?.addEventListener("resize", syncAppViewport);
    viewport?.addEventListener("scroll", syncAppViewport);
    return () => {
      window.removeEventListener("resize", handleWindowResize);
      viewport?.removeEventListener("resize", syncAppViewport);
      viewport?.removeEventListener("scroll", syncAppViewport);
    };
  }, []);
}

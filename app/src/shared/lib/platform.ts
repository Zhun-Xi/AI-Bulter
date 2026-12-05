import { isTauriEnv } from "@/api/transport";

/**
 * 是否移动端（Android / iOS）。
 *
 * 判定分两层：
 * 1. Tauri 运行时从 userAgent 识别，Tauri 会在 UA 里带上平台标识；
 * 2. 纯浏览器预览时退回 UA 关键字。
 *
 * 不用窗口宽度判断：桌面上把窗口拖窄不等于移动端，两者交互模型不同。
 */
export function isMobilePlatform(): boolean {
  if (typeof navigator === "undefined") {
    return false;
  }
  const ua = navigator.userAgent.toLowerCase();
  // Tauri 的 Android/iOS WebView UA 含 android / iphone / ipad。
  if (ua.includes("android") || ua.includes("iphone") || ua.includes("ipad")) {
    return true;
  }
  // 桌面端明确不是移动端；纯浏览器预览时 UA 也不含上面关键字。
  return false;
}

/** 桌面端（Tauri 且非移动平台）。仅桌面才需要自绘标题栏、拖拽调宽等能力。 */
export function isDesktopRuntime(): boolean {
  return isTauriEnv() && !isMobilePlatform();
}

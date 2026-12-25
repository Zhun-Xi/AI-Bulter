import { createContext, useContext } from "react";

/**
 * 桌面端设置弹层上下文：为 true 时设置页不再向壳层注册页面标题栏，
 * 而是把标题栏画在弹层右栏内部，避免覆盖背景会话的标题区。
 */
export const SettingsEmbeddedContext = createContext(false);

export function useSettingsEmbedded(): boolean {
  return useContext(SettingsEmbeddedContext);
}

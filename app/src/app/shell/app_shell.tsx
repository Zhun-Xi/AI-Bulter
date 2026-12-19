import { useEffect } from "react";
import { useBreakpoint } from "@/shared/lib/use_breakpoint";
import { installBackDismissBridge } from "@/shared/lib/use_back_dismiss";
import { useAppViewport } from "@/shared/lib/use_app_viewport";
import { ThemeBackground } from "@/theme/background";
import { useAppStore } from "@/stores/app_store";
import { useChatStore } from "@/stores/chat_store";
import { useSessionStore } from "@/stores/session_store";
import { DesktopShell } from "./desktop_shell";
import { MobileShell } from "./mobile_shell";

/**
 * 应用壳：只做三件事。
 *
 * - 环境轴：可用视口高度（软键盘）、系统安全区、返回手势入口统一接入；
 * - 形态轴：按视口宽度在窄屏与桌面两种形态之间切换；
 * - 数据面：应用元信息、会话列表、生成状态轮询。
 *
 * 背景渐变铺在两种形态之下，翻页时它不动。
 */
export function AppShell() {
  const breakpoint = useBreakpoint();
  const loadAppMeta = useAppStore((state) => state.loadAppMeta);
  const refreshSessions = useSessionStore((state) => state.refresh);
  const syncActiveGenerations = useChatStore((state) => state.syncActiveGenerations);
  const has_generating = useChatStore(
    (state) => state.active_generation_ids.length > 0 || state.is_generating,
  );

  useAppViewport();

  useEffect(() => {
    installBackDismissBridge();
  }, []);

  useEffect(() => {
    void loadAppMeta();
    void refreshSessions();
    // 刷新后一次性恢复所有会话的生成脉冲与停止入口。
    void syncActiveGenerations();
  }, [loadAppMeta, refreshSessions, syncActiveGenerations]);

  // 全局校准：存在脉冲时单个请求覆盖所有会话，任务结束即收口；
  // 不为每个会话单独轮询。
  useEffect(() => {
    if (!has_generating) {
      return;
    }
    const timer = window.setInterval(() => {
      void useChatStore.getState().syncActiveGenerations();
    }, 3000);
    return () => window.clearInterval(timer);
  }, [has_generating]);

  return (
    <div
      // 高度引用 --app-height：软键盘弹出时整体让位，输入框不会被键盘盖住。
      className="relative flex h-[var(--app-height)] w-full flex-col overflow-hidden text-fg"
      style={{
        // 避开刘海/状态栏与手势条：内容不铺到系统栏下面。
        // 桌面端这些变量全是 0，不影响布局。
        paddingTop: "var(--safe-top)",
        paddingBottom: "var(--safe-bottom)",
        paddingLeft: "var(--safe-left)",
        paddingRight: "var(--safe-right)",
      }}
    >
      <ThemeBackground />
      {breakpoint === "narrow" ? <MobileShell /> : <DesktopShell />}
    </div>
  );
}

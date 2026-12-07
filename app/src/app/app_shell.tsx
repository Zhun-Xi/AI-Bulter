import { useEffect } from "react";
import { Outlet, useLocation } from "react-router-dom";
import { useBreakpoint } from "@/shared/lib/use_breakpoint";
import { installBackDismissBridge } from "@/shared/lib/use_back_dismiss";import { useAppViewport } from "@/shared/lib/use_app_viewport";
import { useAppStore } from "@/stores/app_store";
import { useChatStore } from "@/stores/chat_store";
import { useSessionStore } from "@/stores/session_store";
import { EvidenceCleanupDialog } from "@/features/memory/evidence_cleanup_dialog";
import {
  EmbeddingDownloadPrompt,
  EmbeddingEnablePrompt,
} from "@/features/memory/embedding_download_prompt";
import { EmbeddingStatusBadge } from "@/features/memory/embedding_status_badge";
import { useEmbeddingDownloadPrompt } from "@/features/memory/use_embedding_download_prompt";
import { BottomTabBar } from "./bottom_tab_bar";
import { SidebarRegion, resolveSidebarOverlayWidth } from "./sidebar_region";
import { TitleBar } from "./title_bar";
import { useSidebarDrawer } from "./use_sidebar_drawer";
import { useSwipeDrawer } from "./use_swipe_drawer";

/**
 * 应用壳：只做编排。
 *
 * - 布局轴：宽屏常驻侧栏、中屏图标条、窄屏底部标签栏 + 抽屉，具体形态交给 SidebarRegion；
 * - 环境轴：可用视口高度（软键盘）、系统安全区、返回手势入口都从这里统一接入；
 * - 数据面：应用元信息、会话列表、生成状态轮询。
 */
export function AppShell() {
  const breakpoint = useBreakpoint();
  const location = useLocation();
  // 设置路由下侧栏只显示设置导航，不再露出会话列表。
  const sidebar_variant = location.pathname.startsWith("/settings")
    ? "settings"
    : "chat";
  // 向量模型的询问式下载：对话路径不再静默下载，改由这里统一询问与跟踪。
  const embedding_prompt = useEmbeddingDownloadPrompt();
  const is_sidebar_overlay_open = useAppStore((state) => state.is_sidebar_overlay_open);
  const openSidebarOverlay = useAppStore((state) => state.openSidebarOverlay);
  const closeSidebarOverlay = useAppStore((state) => state.closeSidebarOverlay);
  const sidebar_width = useAppStore((state) => state.sidebar_width);
  const is_keyboard_open = useAppStore((state) => state.is_keyboard_open);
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

  // 断点变化即关闭覆盖层：中屏展开层与窄屏抽屉不会跨形态残留。
  useEffect(() => {
    closeSidebarOverlay();
  }, [breakpoint, closeSidebarOverlay]);

  // 窄屏抽屉：所有开合入口（手势、汉堡按钮、遮罩、返回键）统一走这个控制器，
  // 位移与遮罩透明度由同一个 progress 派生，不会出现两者不同步。
  const drawer_width = resolveSidebarOverlayWidth(sidebar_width);
  const drawer = useSidebarDrawer({
    width: drawer_width,
    is_open: is_sidebar_overlay_open,
    open: openSidebarOverlay,
    close: closeSidebarOverlay,
  });

  // 任意处右滑拉出抽屉：只在窄屏对话页启用；浮层开启时由 hook 自己让路。
  useSwipeDrawer({
    enabled: breakpoint === "narrow" && sidebar_variant === "chat",
    is_open: is_sidebar_overlay_open,
    drawer_width,
    on_progress: drawer.follow,
    on_settle: drawer.settle,
  });

  useEffect(() => {
    if (!is_sidebar_overlay_open) {
      return;
    }
    function handleKeyDown(event: KeyboardEvent): void {
      if (event.key === "Escape") {
        closeSidebarOverlay();
      }
    }
    window.addEventListener("keydown", handleKeyDown);
    return () => window.removeEventListener("keydown", handleKeyDown);
  }, [is_sidebar_overlay_open, closeSidebarOverlay]);

  return (
    <div
      // 高度引用 --app-height：软键盘弹出时整体让位，输入框不会被键盘盖住。
      className="flex h-[var(--app-height)] w-full flex-col overflow-hidden bg-canvas text-fg"
      style={{
        // 避开刘海/状态栏与手势条：内容不铺到系统栏下面。
        // 桌面端这些变量全是 0，不影响布局。
        paddingTop: "var(--safe-top)",
        paddingBottom: "var(--safe-bottom)",
        paddingLeft: "var(--safe-left)",
        paddingRight: "var(--safe-right)",
      }}
    >
      {/* 系统标题栏已关闭（decorations: false），由这里自绘。 */}
      <TitleBar />

      <div className="flex min-h-0 w-full flex-1 overflow-hidden">
        <SidebarRegion
          breakpoint={breakpoint}
          variant={sidebar_variant}
          drawer={drawer}
        />

        <div className="flex min-w-0 flex-1 flex-col bg-bg">
          <Outlet />
          <EmbeddingStatusBadge
            embedding={embedding_prompt.embedding}
            is_state_loaded={embedding_prompt.embedding !== null}
            is_memory_enabled={embedding_prompt.is_memory_enabled}
            is_enabling={embedding_prompt.is_enabling}
            is_dismissed={embedding_prompt.is_badge_dismissed}
            on_enable={() => void embedding_prompt.enableMemoryServer()}
            on_retry={embedding_prompt.startDownload}
            on_dismiss={embedding_prompt.dismissBadge}
          />
          {breakpoint === "narrow" && !is_keyboard_open ? <BottomTabBar /> : null}
        </div>
      </div>

      <EvidenceCleanupDialog />

      <EmbeddingDownloadPrompt
        open={embedding_prompt.is_prompt_open}
        on_download={embedding_prompt.handleDownload}
        on_skip={embedding_prompt.handleSkip}
        on_imported={embedding_prompt.handleImported}
      />

      <EmbeddingEnablePrompt
        open={embedding_prompt.is_enable_prompt_open}
        is_already_enabled={embedding_prompt.is_memory_enabled}
        is_enabling={embedding_prompt.is_enabling}
        on_enable={() => {
          void embedding_prompt.enableMemoryServer().then(() => {
            embedding_prompt.closeEnablePrompt();
          });
        }}
        on_later={embedding_prompt.closeEnablePrompt}
      />
    </div>
  );
}

import { useEffect } from "react";
import { Outlet, useLocation } from "react-router-dom";
import { cn } from "@/shared/lib/cn";
import { useBreakpoint } from "@/shared/lib/use_breakpoint";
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
import { Sidebar } from "./sidebar";

/**
 * 应用壳：三档响应式。
 * - wide（≥1024）：236px 常驻侧边栏，可折叠为 64px 图标条；
 * - medium（768–1023）：64px 图标条，展开为 236px 覆盖层 + 遮罩；
 * - narrow（<768）：无侧边栏，顶部汉堡按钮唤出 280px 抽屉。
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
  const is_sidebar_collapsed = useAppStore((state) => state.is_sidebar_collapsed);
  const toggleSidebarCollapsed = useAppStore((state) => state.toggleSidebarCollapsed);
  const is_medium_overlay_open = useAppStore((state) => state.is_medium_overlay_open);
  const openMediumOverlay = useAppStore((state) => state.openMediumOverlay);
  const closeMediumOverlay = useAppStore((state) => state.closeMediumOverlay);
  const is_mobile_drawer_open = useAppStore((state) => state.is_mobile_drawer_open);
  const closeMobileDrawer = useAppStore((state) => state.closeMobileDrawer);
  const loadAppMeta = useAppStore((state) => state.loadAppMeta);
  const refreshSessions = useSessionStore((state) => state.refresh);
  const syncActiveGenerations = useChatStore((state) => state.syncActiveGenerations);
  const has_generating = useChatStore(
    (state) => state.active_generation_ids.length > 0 || state.is_generating,
  );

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

  useEffect(() => {
    closeMediumOverlay();
    closeMobileDrawer();
  }, [breakpoint, closeMediumOverlay, closeMobileDrawer]);

  // 设置页在小屏已有顶部横向导航，不再叠抽屉：同一组导航出现两遍只会让人迷糊。
  const is_settings_route = sidebar_variant === "settings";
  const is_overlay_open =
    (breakpoint === "medium" && is_medium_overlay_open) ||
    (breakpoint === "narrow" && is_mobile_drawer_open && !is_settings_route);
  const closeOverlay =
    breakpoint === "medium" ? closeMediumOverlay : closeMobileDrawer;

  useEffect(() => {
    if (!is_overlay_open) {
      return;
    }
    function handleKeyDown(event: KeyboardEvent): void {
      if (event.key === "Escape") {
        closeOverlay();
      }
    }
    window.addEventListener("keydown", handleKeyDown);
    return () => window.removeEventListener("keydown", handleKeyDown);
  }, [is_overlay_open, closeOverlay]);

  return (
    <div className="flex h-screen w-full overflow-hidden bg-canvas text-fg">
      {breakpoint !== "narrow" ? (
        <aside
          className={cn(
            "h-full shrink-0 overflow-hidden border-r border-line bg-sidebar transition-[width] duration-200",
            breakpoint === "wide" && (is_sidebar_collapsed ? "w-16" : "w-[236px]"),
            breakpoint === "medium" && "w-16",
          )}
        >
          <Sidebar
            collapsed={breakpoint === "medium" ? true : is_sidebar_collapsed}
            variant={sidebar_variant}
            onToggleCollapse={breakpoint === "wide" ? toggleSidebarCollapsed : undefined}
            onExpand={breakpoint === "medium" ? openMediumOverlay : undefined}
            onNavigate={breakpoint === "medium" ? closeMediumOverlay : undefined}
          />
        </aside>
      ) : null}

      <div className="flex min-w-0 flex-1 flex-col bg-bg">
        <Outlet />
      </div>

      <EvidenceCleanupDialog />

      <EmbeddingDownloadPrompt
        open={embedding_prompt.is_prompt_open}
        on_download={embedding_prompt.handleDownload}
        on_skip={embedding_prompt.handleSkip}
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

      {embedding_prompt.is_badge_dismissed ? null : (
        <EmbeddingStatusBadge
          embedding={embedding_prompt.embedding}
          is_state_loaded={embedding_prompt.embedding !== null}
          is_memory_enabled={embedding_prompt.is_memory_enabled}
          is_enabling={embedding_prompt.is_enabling}
          on_enable={() => void embedding_prompt.enableMemoryServer()}
          on_retry={embedding_prompt.startDownload}
          on_dismiss={embedding_prompt.dismissBadge}
        />
      )}

      {is_overlay_open ? (
        <div className="fixed inset-0 z-40">
          <div
            className="absolute inset-0 bg-[#101828]/20"
            onClick={closeOverlay}
            aria-hidden="true"
          />
          <div
            className={cn(
              "drawer-slide absolute left-0 top-0 h-full border-r border-line bg-sidebar shadow-float",
              breakpoint === "narrow" ? "w-[280px]" : "w-[236px]",
            )}
          >
            <Sidebar
              collapsed={false}
              variant={sidebar_variant}
              onToggleCollapse={closeOverlay}
              onNavigate={closeOverlay}
            />
          </div>
        </div>
      ) : null}
    </div>
  );
}

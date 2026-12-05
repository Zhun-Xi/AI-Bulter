import { useEffect, useState } from "react";
import { Outlet, useLocation } from "react-router-dom";
import { cn } from "@/shared/lib/cn";
import { useBreakpoint } from "@/shared/lib/use_breakpoint";
import { installBackDismissBridge } from "@/shared/lib/use_back_dismiss";
import { useAppViewport } from "@/shared/lib/use_app_viewport";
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
import { SidebarResizeHandle } from "./sidebar_resize_handle";
import { TITLEBAR_HEIGHT, TitleBar } from "./title_bar";
import { useEdgeSwipeDrawer } from "./use_edge_swipe_drawer";

/**
 * 应用壳：三档响应式。
 * - wide（≥1024）：常驻侧边栏（用户可拖拽调宽，默认 300px），可折叠为 64px 图标条；
 * - medium（768–1023）：64px 图标条，展开为同宽覆盖层 + 遮罩；
 * - narrow（<768）：无侧边栏，顶部汉堡按钮唤出同宽抽屉。
 *
 * 常驻侧栏与抽屉共用一个持久化宽度（app_store.sidebar_width），
 * 消除旧版「窄窗抽屉 280px、最大化常驻 236px」的断点差。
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
  const sidebar_width = useAppStore((state) => state.sidebar_width);
  const setSidebarWidth = useAppStore((state) => state.setSidebarWidth);
  const commitSidebarWidth = useAppStore((state) => state.commitSidebarWidth);
  // 拖拽调宽时关闭宽度过渡，把手才会跟手而不是慢半拍。
  const [is_resizing_sidebar, setResizingSidebar] = useState(false);
  const is_medium_overlay_open = useAppStore((state) => state.is_medium_overlay_open);
  const openMediumOverlay = useAppStore((state) => state.openMediumOverlay);
  const closeMediumOverlay = useAppStore((state) => state.closeMediumOverlay);
  const is_mobile_drawer_open = useAppStore((state) => state.is_mobile_drawer_open);
  const openMobileDrawer = useAppStore((state) => state.openMobileDrawer);
  const closeMobileDrawer = useAppStore((state) => state.closeMobileDrawer);
  const loadAppMeta = useAppStore((state) => state.loadAppMeta);
  const refreshSessions = useSessionStore((state) => state.refresh);
  const syncActiveGenerations = useChatStore((state) => state.syncActiveGenerations);
  const has_generating = useChatStore(
    (state) => state.active_generation_ids.length > 0 || state.is_generating,
  );

  // 环境轴由应用壳统一负责：可用视口高度（软键盘）与返回手势入口。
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

  // 左缘右滑拉出抽屉（仅窄屏、未打开、非设置页）。
  // swipe_offset 是拖拽过程中的实时伸出量；松手后由真正的 open 状态接管。
  const [swipe_offset, setSwipeOffset] = useState<number | null>(null);
  useEdgeSwipeDrawer({
    enabled: breakpoint === "narrow" && !is_overlay_open && !is_settings_route,
    drawer_width: sidebar_width,
    on_progress: setSwipeOffset,
    on_settle: (should_open) => {
      setSwipeOffset(null);
      if (should_open) {
        openMobileDrawer();
      }
    },
  });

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
        {breakpoint !== "narrow" ? (
          <aside
            className={cn(
              "relative h-full shrink-0 overflow-hidden border-r border-line bg-sidebar transition-[width] duration-200",
              breakpoint === "wide" && (is_sidebar_collapsed ? "w-16" : null),
              breakpoint === "medium" && "w-16",
            )}
            style={
              breakpoint === "wide" && !is_sidebar_collapsed
                ? {
                    width: sidebar_width,
                    transitionDuration: is_resizing_sidebar ? "0s" : undefined,
                  }
                : undefined
            }
          >
            <Sidebar
              collapsed={breakpoint === "medium" ? true : is_sidebar_collapsed}
              variant={sidebar_variant}
              onToggleCollapse={breakpoint === "wide" ? toggleSidebarCollapsed : undefined}
              onExpand={breakpoint === "medium" ? openMediumOverlay : undefined}
              onNavigate={breakpoint === "medium" ? closeMediumOverlay : undefined}
            />
            {breakpoint === "wide" && !is_sidebar_collapsed ? (
              <SidebarResizeHandle
                width={sidebar_width}
                on_resize={setSidebarWidth}
                on_commit={commitSidebarWidth}
                on_drag_start={() => setResizingSidebar(true)}
                on_drag_end={() => setResizingSidebar(false)}
              />
            ) : null}
          </aside>
        ) : null}

        <div className="flex min-w-0 flex-1 flex-col bg-bg">
          <Outlet />
        </div>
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

      {/* 边缘右滑的预览层：跟手显示抽屉与遮罩，松手后交给正式的 open 状态。 */}
      {swipe_offset !== null ? (
        <div
          className="fixed inset-x-0 bottom-0 z-40"
          style={{ top: TITLEBAR_HEIGHT }}
          aria-hidden="true"
        >
          <div
            className="absolute inset-0 bg-[#101828]/20"
            style={{ opacity: Math.min(swipe_offset / sidebar_width, 1) }}
          />
          <div
            className="absolute left-0 top-0 h-full border-r border-line bg-sidebar shadow-float"
            style={{ width: sidebar_width, transform: `translateX(${swipe_offset - sidebar_width}px)` }}
          >
            <Sidebar
              collapsed={false}
              variant={sidebar_variant}
              onToggleCollapse={() => setSwipeOffset(null)}
              onNavigate={() => setSwipeOffset(null)}
            />
          </div>
        </div>
      ) : null}

      {is_overlay_open ? (
        // 抽屉从标题栏下沿开始，避免盖住窗口控制按钮。
        <div className="fixed inset-x-0 bottom-0 z-40" style={{ top: TITLEBAR_HEIGHT }}>
          <div
            className="absolute inset-0 bg-[#101828]/20"
            onClick={closeOverlay}
            aria-hidden="true"
          />
          <div
            className="drawer-slide absolute left-0 top-0 h-full border-r border-line bg-sidebar shadow-float"
            style={{ width: sidebar_width }}
          >
            <Sidebar
              collapsed={false}
              variant={sidebar_variant}
              onToggleCollapse={closeOverlay}
              onNavigate={closeOverlay}
            />
            <SidebarResizeHandle
              width={sidebar_width}
              on_resize={setSidebarWidth}
              on_commit={commitSidebarWidth}
            />
          </div>
        </div>
      ) : null}
    </div>
  );
}

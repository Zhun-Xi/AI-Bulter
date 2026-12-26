import { memo, useCallback, useEffect, useMemo, useRef } from "react";
import {
  NavigationType,
  UNSAFE_LocationContext,
  useLocation,
  useNavigate,
  useRoutes,
  type Location,
} from "react-router-dom";
import { useBreakpoint } from "@/shared/lib/use_breakpoint";
import { installBackDismissBridge } from "@/shared/lib/use_back_dismiss";
import { useAppViewport } from "@/shared/lib/use_app_viewport";
import { ThemeBackground } from "@/theme/background";
import { useAppStore } from "@/stores/app_store";
import { useChatStore } from "@/stores/chat_store";
import { useModelConfigStore } from "@/stores/model_config_store";
import { useSessionStore } from "@/stores/session_store";
import { EvidenceCleanupDialog } from "@/features/memory/evidence_cleanup_dialog";
import {
  EmbeddingDownloadPrompt,
  EmbeddingEnablePrompt,
  useEmbeddingDownloadPrompt,
} from "@/features/memory/embedding_prompt";
import { EmbeddingStatusBadge } from "@/features/memory/embedding_status_badge";
import { SettingsOverlay } from "@/features/settings/settings_overlay";
import { SettingsRouteContent } from "@/features/settings/settings_route_content";
import { DesktopShell } from "./desktop_shell";
import { MobileShell } from "./mobile_shell";
import { usePageContentEnter } from "./use_page_content_enter";
import { MAIN_ROUTE_OBJECTS } from "@/app/route_config";

function isSettingsPath(pathname: string): boolean {
  return pathname === "/settings" || pathname.startsWith("/settings/");
}

function readHistoryIndex(): number | null {
  if (typeof window === "undefined") {
    return null;
  }
  const state: unknown = window.history.state;
  if (typeof state !== "object" || state === null) {
    return null;
  }
  const index = (state as { idx?: unknown }).idx;
  return typeof index === "number" ? index : null;
}

interface ShellLocationContextValue {
  location: Location;
  navigationType: NavigationType;
}

interface AppShellContentProps {
  is_narrow: boolean;
  is_settings: boolean;
  is_desktop_settings: boolean;
  background_location: Location;
  shell_location_context: ShellLocationContextValue;
  on_close_settings: () => void;
}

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
  const location = useLocation();
  const navigate = useNavigate();
  const is_narrow = breakpoint === "narrow";
  const is_settings = isSettingsPath(location.pathname);
  const is_desktop_settings = is_settings && !is_narrow;

  // 记住最近一次主页面位置：桌面端设置浮层打开期间，背景继续按该位置渲染当前会话。
  const last_main_location_ref = useRef<Location>(location);
  if (!is_settings) {
    last_main_location_ref.current = location;
  }
  const fallback_background_ref = useRef<Location>({
    pathname: "/chat",
    search: "",
    hash: "",
    state: null,
    key: "settings-background",
  });
  const background_location = is_settings
    ? isSettingsPath(last_main_location_ref.current.pathname)
      ? fallback_background_ref.current
      : last_main_location_ref.current
    : location;

  // 桌面端设置浮层打开时，整个壳层（侧栏、标题栏宿主等）仍按当前会话位置渲染，
  // 保证背景内容与打开设置前完全一致；设置页面自身在弹层内读取真实位置。
  // 窄屏设置是整页路由（没有浮层），壳层与设置页必须读取真实的 /settings 位置，
  // 否则设置页的路由匹配与子路径状态都会落在背景会话上。
  const shell_location = is_desktop_settings ? background_location : location;
  const shell_location_context = useMemo<ShellLocationContextValue>(
    () => ({ location: shell_location, navigationType: NavigationType.Pop }),
    [shell_location],
  );

  // 记录进入设置前的主页面历史位置：关闭浮层时一次退回到当前会话，不残留在设置子页。
  const settings_base_idx_ref = useRef<number | null>(null);
  const history_idx = readHistoryIndex();
  if (is_desktop_settings) {
    if (settings_base_idx_ref.current === null && history_idx !== null) {
      settings_base_idx_ref.current = Math.max(0, history_idx - 1);
    }
  } else {
    settings_base_idx_ref.current = null;
  }

  const handleCloseSettings = useCallback(() => {
    const current_idx = readHistoryIndex();
    const base_idx = settings_base_idx_ref.current;
    if (current_idx !== null && base_idx !== null && current_idx > base_idx) {
      void navigate(-(current_idx - base_idx));
      return;
    }
    const target = isSettingsPath(background_location.pathname)
      ? "/chat"
      : `${background_location.pathname}${background_location.search}${background_location.hash}`;
    void navigate(target, { replace: true });
  }, [navigate, background_location]);

  useAppViewport();
  // 换页只让主内容区换场：标题区与底部输入区原地不动。
  // 桌面端设置浮层打开/切换子页时，背景仍是当前会话，不能触发背景内容入场动画。
  usePageContentEnter({
    should_skip: (from_path, to_path) =>
      !is_narrow && (isSettingsPath(from_path) || isSettingsPath(to_path)),
  });

  useEffect(() => {
    installBackDismissBridge();
  }, []);

  return (
    <AppShellContent
      is_narrow={is_narrow}
      is_settings={is_settings}
      is_desktop_settings={is_desktop_settings}
      background_location={background_location}
      shell_location_context={shell_location_context}
      on_close_settings={handleCloseSettings}
    />
  );
}

/**
 * 壳层主体：与路由位置解耦并 memo。
 * 设置子页切换只让 `SettingsRouteContent` 重绘，不再带动整个壳层、背景会话和设置面板外壳。
 */
const AppShellContent = memo(function AppShellContent({
  is_narrow,
  is_settings,
  is_desktop_settings,
  background_location,
  shell_location_context,
  on_close_settings,
}: AppShellContentProps) {
  const loadAppMeta = useAppStore((state) => state.loadAppMeta);
  const refreshSessions = useSessionStore((state) => state.refresh);
  const syncActiveGenerations = useChatStore((state) => state.syncActiveGenerations);
  const refreshModelConfigs = useModelConfigStore((state) => state.refresh);
  const has_generating = useChatStore(
    (state) => state.active_generation_ids.length > 0 || state.is_generating,
  );
  // 向量模型的询问式下载：对话路径不再静默下载，改由这里统一询问与跟踪。
  const embedding_prompt = useEmbeddingDownloadPrompt();

  useEffect(() => {
    void loadAppMeta();
    void refreshSessions();
    // 刷新后一次性恢复所有会话的生成脉冲与停止入口。
    void syncActiveGenerations();
    // 模型配置在启动时就拉：已有模型的话，首句发言不必再等一次配置读取。
    // 放在壳层而不是聊天页，是因为用户可能先进记忆或日程页。
    void refreshModelConfigs();
  }, [
    loadAppMeta,
    refreshSessions,
    syncActiveGenerations,
    refreshModelConfigs,
  ]);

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

  const main_element = useRoutes(MAIN_ROUTE_OBJECTS, background_location);
  const page = is_settings && is_narrow ? <SettingsRouteContent /> : main_element;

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
      <UNSAFE_LocationContext.Provider value={shell_location_context}>
        {is_narrow ? <MobileShell page={page} /> : <DesktopShell page={page} />}
      </UNSAFE_LocationContext.Provider>

      {!is_narrow ? (
        <SettingsOverlay open={is_desktop_settings} on_close={on_close_settings} />
      ) : null}

      <EmbeddingStatusBadge
        embedding={embedding_prompt.embedding}
        is_state_loaded={embedding_prompt.is_state_loaded}
        is_memory_enabled={embedding_prompt.is_memory_enabled}
        is_enabling={embedding_prompt.is_enabling}
        is_dismissed={embedding_prompt.is_badge_dismissed}
        on_enable={() => void embedding_prompt.enableMemory()}
        on_retry={() => void embedding_prompt.startDownload()}
        on_dismiss={embedding_prompt.dismissBadge}
      />

      <EvidenceCleanupDialog />

      <EmbeddingDownloadPrompt
        open={embedding_prompt.is_prompt_open}
        on_download={() => void embedding_prompt.handleDownload()}
        on_skip={(remember) => void embedding_prompt.handleSkip(remember)}
        on_imported={embedding_prompt.handleImported}
        on_close={embedding_prompt.closePrompt}
      />

      <EmbeddingEnablePrompt
        open={embedding_prompt.is_enable_prompt_open}
        is_already_enabled={embedding_prompt.is_memory_enabled}
        is_enabling={embedding_prompt.is_enabling}
        on_enable={() => {
          void embedding_prompt.enableMemory().then(() => {
            embedding_prompt.closeEnablePrompt();
          });
        }}
        on_later={embedding_prompt.closeEnablePrompt}
      />
    </div>
  );
});

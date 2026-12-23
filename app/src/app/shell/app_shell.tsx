import { useEffect } from "react";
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
import { DesktopShell } from "./desktop_shell";
import { MobileShell } from "./mobile_shell";
import { usePageContentEnter } from "./use_page_content_enter";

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
  const refreshModelConfigs = useModelConfigStore((state) => state.refresh);
  const has_generating = useChatStore(
    (state) => state.active_generation_ids.length > 0 || state.is_generating,
  );
  // 向量模型的询问式下载：对话路径不再静默下载，改由这里统一询问与跟踪。
  const embedding_prompt = useEmbeddingDownloadPrompt();

  useAppViewport();
  // 换页只让主内容区换场：标题区与底部输入区原地不动。
  usePageContentEnter();

  useEffect(() => {
    installBackDismissBridge();
  }, []);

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
}

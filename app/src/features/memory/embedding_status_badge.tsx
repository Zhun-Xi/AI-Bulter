import { Loader2, Brain, X } from "lucide-react";
import { cn } from "@/shared/lib/cn";
import { progressPercent, describeEmbeddingProgress } from "@/shared/lib/embedding_progress";
import type { MemoryEmbeddingStatus } from "@/types/domain";

export interface EmbeddingStatusBadgeProps {
  embedding: MemoryEmbeddingStatus | null;
  /** 是否已从后端读到过真实状态；未读到时不要渲染，避免误判「待启用」。 */
  is_state_loaded: boolean;
  /** 记忆 MCP 当前是否启用；就绪但未启用时标识可点击开启。 */
  is_memory_enabled: boolean;
  is_enabling: boolean;
  on_enable: () => void;
  /** 下载失败时允许手动重试。 */
  on_retry: () => void;
  /** 用户主动关掉这个角标（本次会话有效）。 */
  on_dismiss: () => void;
}

/**
 * 右下角的小状态标识：只在「下载中」「下载失败」或「就绪待启用」时出现。
 *
 * 不做常驻：平时不显示，避免干扰阅读；对话页可正常输入不受影响。
 */
export function EmbeddingStatusBadge({
  embedding,
  is_state_loaded,
  is_memory_enabled,
  is_enabling,
  on_enable,
  on_retry,
  on_dismiss,
}: EmbeddingStatusBadgeProps) {
  // 状态还没读到：不显示，避免把「已启用」短暂误判成「待启用」。
  if (!embedding || !is_state_loaded) {
    return null;
  }

  const is_downloading = embedding.state === "loading";
  const is_failed = embedding.state === "failed";
  // 就绪 + 记忆已启用 = 无事可做，不显示。
  const is_ready_pending_enable =
    embedding.state === "ready" && !is_memory_enabled;

  if (!is_downloading && !is_failed && !is_ready_pending_enable) {
    return null;
  }

  const percent = Math.round(progressPercent(embedding));

  return (
    <div className="fixed bottom-4 right-4 z-30 flex max-w-[300px] items-center gap-2 rounded-panel border border-line bg-bg px-3 py-2 shadow-float">
      {is_downloading ? (
        <>
          <Loader2 size={14} className="shrink-0 animate-spin text-muted" />
          <div className="min-w-0">
            <p className="truncate text-[12px] text-fg">记忆模型 {percent}%</p>
            <p className="truncate text-[10.5px] text-muted">
              {describeEmbeddingProgress(embedding) ?? "正在准备"}
            </p>
          </div>
        </>
      ) : is_failed ? (
        <>
          <Brain size={14} className="shrink-0 text-danger" />
          <div className="min-w-0">
            <p className="truncate text-[12px] text-danger">记忆模型下载失败</p>
            <button
              type="button"
              onClick={on_retry}
              className="text-[10.5px] text-muted underline hover:text-fg"
            >
              重试
            </button>
          </div>
        </>
      ) : (
        <>
          <Brain size={14} className="shrink-0 text-muted" />
          <p className="min-w-0 truncate text-[12px] text-fg">记忆模型已就绪</p>
          <button
            type="button"
            disabled={is_enabling}
            onClick={on_enable}
            className={cn(
              "shrink-0 rounded-control border border-line px-2 py-0.5 text-[11.5px] text-fg transition-colors",
              "hover:border-line-strong hover:bg-canvas disabled:opacity-50",
            )}
          >
            {is_enabling ? "启用中…" : "启用记忆"}
          </button>
        </>
      )}
      <button
        type="button"
        aria-label="关闭提示"
        onClick={on_dismiss}
        className="shrink-0 rounded-full p-0.5 text-muted transition-colors hover:text-fg"
      >
        <X size={12} />
      </button>
    </div>
  );
}

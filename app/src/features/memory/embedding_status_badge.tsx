import { useNavigate } from "react-router-dom";
import { Brain, Loader2, X } from "lucide-react";
import type { MemoryEmbeddingStatus } from "@/types/domain";
import { describeEmbeddingProgress, progressPercent } from "@/shared/lib/embedding_progress";
import { useIsNarrow } from "@/shared/lib/use_breakpoint";
import { cn } from "@/shared/lib/cn";
import { Button } from "@/ui/primitives/button";

export interface EmbeddingStatusBadgeProps {
  embedding: MemoryEmbeddingStatus | null;
  is_state_loaded: boolean;
  is_memory_enabled: boolean;
  is_enabling: boolean;
  is_dismissed: boolean;
  on_enable: () => void;
  on_retry: () => void;
  on_dismiss: () => void;
}

/**
 * 记忆模型的状态提示。
 *
 * 只在「本地下载中 / 异常 / 已就绪但记忆未启用」三种情况下出现；
 * 窄屏是一条贴在内容区底部的横条，宽屏浮在右下角。
 */
export function EmbeddingStatusBadge({
  embedding,
  is_state_loaded,
  is_memory_enabled,
  is_enabling,
  is_dismissed,
  on_enable,
  on_retry,
  on_dismiss,
}: EmbeddingStatusBadgeProps) {
  const is_narrow = useIsNarrow();
  const navigate = useNavigate();
  if (is_dismissed || !is_state_loaded || !embedding) {
    return null;
  }

  // 只有「真在下载文件」才算下载中：启动预热的加载（phase=loading/idle）
  // 不该在每次开应用时弹一条进度条——那只是把模型读进内存，不需要用户操心。
  const is_downloading =
    embedding.localState === "loading" && embedding.phase === "downloading";
  const is_failed = embedding.state === "failed";
  const is_remote_failed = is_failed && embedding.source === "remote";
  const is_ready_but_disabled = embedding.state === "ready" && !is_memory_enabled;
  if (!is_downloading && !is_failed && !is_ready_but_disabled) {
    return null;
  }

  const percent = progressPercent(embedding);
  const description = describeEmbeddingProgress(embedding) ?? "正在准备";

  return (
    <div
      className={cn(
        "flex shrink-0 items-center gap-2 rounded-card bg-surface px-3 py-2 text-[13px] shadow-float",
        is_narrow
          ? "mx-3 mb-2 flex-wrap"
          : "fixed bottom-4 right-4 z-30 w-[300px] items-start",
      )}
    >
      {is_downloading ? (
        <>
          <Loader2 size={15} className="mt-0.5 shrink-0 animate-spin text-accent" />
          <span className="min-w-0 flex-1 break-words text-fg">
            记忆模型 {percent}%
            <span className="block text-[11.5px] text-muted">{description}</span>
          </span>
        </>
      ) : is_remote_failed ? (
        <>
          <Brain size={15} className="mt-0.5 shrink-0 text-danger" />
          <span className="min-w-0 flex-1 break-words text-fg">
            在线记忆模型异常
            <button
              type="button"
              onClick={() => navigate("/settings/model/selection")}
              className="touch-target ml-2 text-accent transition-opacity hover:opacity-80"
            >
              前往配置
            </button>
          </span>
        </>
      ) : is_failed ? (
        <>
          <Brain size={15} className="mt-0.5 shrink-0 text-danger" />
          <span className="min-w-0 flex-1 break-words text-fg">
            记忆模型下载失败
            <button
              type="button"
              onClick={on_retry}
              className="touch-target ml-2 text-accent transition-opacity hover:opacity-80"
            >
              重试
            </button>
          </span>
        </>
      ) : (
        <>
          <Brain size={15} className="mt-0.5 shrink-0 text-accent" />
          <span className="min-w-0 flex-1 break-words text-fg">记忆模型已就绪</span>
          <Button
            size="sm"
            variant="primary"
            disabled={is_enabling}
            onClick={on_enable}
            className="shrink-0"
          >
            {is_enabling ? "启用中…" : "启用记忆"}
          </Button>
        </>
      )}
      <button
        type="button"
        aria-label="关闭提示"
        onClick={on_dismiss}
        className="touch-target -m-2 shrink-0 p-2 text-muted transition-colors hover:text-fg"
      >
        <X size={14} />
      </button>
    </div>
  );
}

import { useCallback, useEffect, useRef, useState } from "react";
import { getMemoryEmbeddingStatus, loadMemoryEmbedding } from "@/api/memory_api";
import type { MemoryEmbeddingStatus } from "@/types/domain";
import { setMcpServerEnabled } from "@/api/mcp_api";
import { useAppStore } from "@/stores/app_store";
import { Button } from "@/ui/primitives/button";
import { Alert } from "@/ui/primitives/alert";
import {
  Dialog,
  DialogBody,
  DialogContent,
  DialogFooter,
  DialogHeader,
} from "@/ui/primitives/dialog";
import {
  BUILTIN_MEMORY_SERVER_ID,
  enableMemoryServer,
  importMemoryModelFromFile,
  readMemoryServerEnabled,
} from "./import_memory_model";

const DISMISSED_STORAGE_KEY = "ai-bulter:embedding-prompt-dismissed";
const POLL_INTERVAL_MS = 1500;

function isPromptDismissed(): boolean {
  try {
    return window.localStorage.getItem(DISMISSED_STORAGE_KEY) === "1";
  } catch {
    return false;
  }
}

function markPromptDismissed(): void {
  try {
    window.localStorage.setItem(DISMISSED_STORAGE_KEY, "1");
  } catch {
    // 隐私模式下写不进去：下次还会再问一次。
  }
}

export interface EmbeddingPromptState {
  embedding: MemoryEmbeddingStatus | null;
  is_state_loaded: boolean;
  is_memory_enabled: boolean;
  is_enabling: boolean;
  is_prompt_open: boolean;
  is_enable_prompt_open: boolean;
  is_badge_dismissed: boolean;
  openPrompt: () => void;
  closePrompt: () => void;
  closeEnablePrompt: () => void;
  handleDownload: () => Promise<void>;
  handleSkip: (remember: boolean) => Promise<void>;
  handleImported: () => void;
  enableMemory: () => Promise<void>;
  startDownload: () => Promise<void>;
  dismissBadge: () => void;
}

/**
 * 向量模型的询问式下载。
 *
 * 对话路径不再静默下载 465MB 的模型：首次需要记忆能力时先问用户，
 * 同意后才开始下载；就绪后再问一次是否启用内置记忆服务器。
 */
export function useEmbeddingDownloadPrompt(): EmbeddingPromptState {
  const pushToast = useAppStore((state) => state.pushToast);
  const [embedding, setEmbedding] = useState<MemoryEmbeddingStatus | null>(null);
  const [is_memory_enabled, setMemoryEnabled] = useState(false);
  const [is_enabling, setEnabling] = useState(false);
  const [is_prompt_open, setPromptOpen] = useState(false);
  const [is_enable_prompt_open, setEnablePromptOpen] = useState(false);
  const [is_badge_dismissed, setBadgeDismissed] = useState(false);
  /** 已经询问过下载，避免轮询反复弹同一个窗。 */
  const has_asked_ref = useRef(false);
  const has_asked_enable_ref = useRef(false);

  const refreshStatus = useCallback(async (): Promise<MemoryEmbeddingStatus | null> => {
    try {
      const status = await getMemoryEmbeddingStatus();
      setEmbedding(status);
      return status;
    } catch {
      return null;
    }
  }, []);

  // 首次挂载：未下载且记忆功能开着且用户没说过「不再询问」时，询问是否下载。
  useEffect(() => {
    let is_cancelled = false;
    void (async () => {
      const [status, enabled] = await Promise.all([
        refreshStatus(),
        readMemoryServerEnabled(),
      ]);
      if (is_cancelled) {
        return;
      }
      setMemoryEnabled(enabled);
      if (
        status &&
        status.state === "notLoaded" &&
        !status.cacheReady &&
        enabled &&
        !isPromptDismissed() &&
        !has_asked_ref.current
      ) {
        has_asked_ref.current = true;
        setPromptOpen(true);
      }
    })();
    return () => {
      is_cancelled = true;
    };
  }, [refreshStatus]);

  // 下载期间轮询；就绪后询问是否启用记忆功能。
  //
  // 只在 `phase === "downloading"` 时轮询：启动预热也会把 state 置成 loading，
  // 那是后端自己读盘，前端没必要每秒问一次。
  useEffect(() => {
    if (embedding?.state !== "loading" || embedding.phase !== "downloading") {
      return;
    }
    const timer = window.setInterval(() => {
      void refreshStatus();
    }, POLL_INTERVAL_MS);
    return () => window.clearInterval(timer);
  }, [embedding?.state, embedding?.phase, refreshStatus]);

  useEffect(() => {
    if (
      embedding?.state !== "ready" ||
      is_memory_enabled ||
      has_asked_enable_ref.current
    ) {
      return;
    }
    has_asked_enable_ref.current = true;
    setEnablePromptOpen(true);
  }, [embedding?.state, is_memory_enabled]);

  const startDownload = useCallback(async (): Promise<void> => {
    try {
      setEmbedding(await loadMemoryEmbedding());
    } catch (error) {
      pushToast(error instanceof Error ? error.message : "开始下载失败", "error");
    }
  }, [pushToast]);

  const handleDownload = useCallback(async (): Promise<void> => {
    setPromptOpen(false);
    await startDownload();
  }, [startDownload]);

  const handleSkip = useCallback(
    async (remember: boolean): Promise<void> => {
      setPromptOpen(false);
      if (remember) {
        markPromptDismissed();
      }
      try {
        await setMcpServerEnabled(BUILTIN_MEMORY_SERVER_ID, false);
        setMemoryEnabled(false);
        pushToast("已关闭记忆功能；可在「设置 → MCP」重新启用");
      } catch (error) {
        pushToast(error instanceof Error ? error.message : "关闭记忆功能失败", "error");
      }
    },
    [pushToast],
  );

  const enableMemory = useCallback(async (): Promise<void> => {
    setEnabling(true);
    try {
      await enableMemoryServer();
      setMemoryEnabled(true);
      pushToast("记忆功能已启用");
    } catch (error) {
      pushToast(error instanceof Error ? error.message : "启用记忆功能失败", "error");
    } finally {
      setEnabling(false);
    }
  }, [pushToast]);

  return {
    embedding,
    is_state_loaded: embedding !== null,
    is_memory_enabled,
    is_enabling,
    is_prompt_open,
    is_enable_prompt_open,
    is_badge_dismissed,
    openPrompt: () => setPromptOpen(true),
    closePrompt: () => setPromptOpen(false),
    closeEnablePrompt: () => setEnablePromptOpen(false),
    handleDownload,
    handleSkip,
    handleImported: () => void refreshStatus(),
    enableMemory,
    startDownload,
    dismissBadge: () => setBadgeDismissed(true),
  };
}

export interface EmbeddingDownloadPromptProps {
  open: boolean;
  on_download: () => void;
  on_skip: (remember: boolean) => void;
  on_imported: () => void;
}

/** 询问是否下载本地向量模型；已有模型文件时可以直接导入。 */
export function EmbeddingDownloadPrompt({
  open,
  on_download,
  on_skip,
  on_imported,
}: EmbeddingDownloadPromptProps) {
  const pushToast = useAppStore((state) => state.pushToast);
  const [is_importing, setImporting] = useState(false);

  async function handleImport(kind: "zip" | "folder"): Promise<void> {
    if (is_importing) {
      return;
    }
    setImporting(true);
    try {
      await importMemoryModelFromFile(kind);
      on_imported();
    } catch (error) {
      pushToast(error instanceof Error ? error.message : "导入失败", "error");
    } finally {
      setImporting(false);
    }
  }

  return (
    <Dialog open={open} onOpenChange={(next) => !next && on_skip(false)}>
      <DialogContent size="sm">
        <DialogHeader
          title="是否下载本地向量模型？"
          description="记忆检索需要它把文字转成向量。约 465MB，下载后完全离线可用。"
        />
        <DialogBody>
          <div className="rounded-control bg-hover px-3 py-2.5">
            <p className="text-[13px] text-fg-soft">
              已经有模型文件？可直接导入，无需下载：
            </p>
            <div className="mt-2 flex flex-wrap gap-2">
              <Button
                size="sm"
                variant="secondary"
                disabled={is_importing}
                onClick={() => void handleImport("zip")}
              >
                {is_importing ? "导入中…" : "从 zip 导入"}
              </Button>
              <Button
                size="sm"
                variant="secondary"
                disabled={is_importing}
                onClick={() => void handleImport("folder")}
              >
                从文件夹导入
              </Button>
            </div>
          </div>
        </DialogBody>
        <DialogFooter>
          <button
            type="button"
            onClick={() => on_skip(true)}
            className="mr-auto text-[13px] text-muted transition-colors hover:text-fg"
          >
            不再询问
          </button>
          <Button variant="ghost" onClick={() => on_skip(false)}>
            暂不
          </Button>
          <Button variant="primary" onClick={on_download}>
            下载
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

export interface EmbeddingEnablePromptProps {
  open: boolean;
  is_already_enabled: boolean;
  is_enabling: boolean;
  on_enable: () => void;
  on_later: () => void;
}

/** 模型就绪后询问是否启用记忆功能。 */
export function EmbeddingEnablePrompt({
  open,
  is_already_enabled,
  is_enabling,
  on_enable,
  on_later,
}: EmbeddingEnablePromptProps) {
  return (
    <Alert
      open={open}
      onOpenChange={(next) => !next && on_later()}
      title="向量模型已就绪"
      description={
        is_already_enabled
          ? "记忆功能当前已开启，接下来 AI 就能在对话中检索、新增、更新记忆。"
          : "启用后 AI 可以在对话中检索、新增、更新记忆。不启用也不影响正常对话，随时可在「设置 → MCP」或底部提示里开启。"
      }
      actions={
        is_already_enabled
          ? [
              { label: "稍后", variant: "cancel", onClick: on_later },
              { label: "知道了", variant: "default", onClick: on_later },
            ]
          : [
              { label: "稍后", variant: "cancel", disabled: is_enabling, onClick: on_later },
              {
                label: is_enabling ? "启用中…" : "启用记忆",
                variant: "default",
                disabled: is_enabling,
                onClick: on_enable,
              },
            ]
      }
    />
  );
}

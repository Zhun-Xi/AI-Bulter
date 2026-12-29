import { useCallback, useEffect, useRef, useState } from "react";
import { useNavigate } from "react-router-dom";
import {
  Brain,
  ChevronRight,
  Cpu,
  Download,
  FolderArchive,
  FolderOpen,
} from "lucide-react";
import type { MemoryEmbeddingStatus } from "@/types/domain";
import { setPluginEnabled } from "@/api/plugin_api";
import { useAppStore } from "@/stores/app_store";
import { useMemoryEmbeddingStore } from "@/stores/memory_embedding_store";
import { Button } from "@/ui/primitives/button";
import { Alert } from "@/ui/primitives/alert";
import { Sheet } from "@/ui/primitives/sheet";
import {
  BUILTIN_MEMORY_SERVER_ID,
  enableMemoryServer,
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
 * 记忆模型的首次引导与状态跟踪。
 *
 * 对话路径不静默下载 465MB 的本地模型：首次需要记忆能力且使用本地模型尚未就绪时，
 * 弹出引导工作表，用户可选择下载本地离线模型、导入已有文件，或前往「模型配置」改用在线词嵌入模型。
 */
export function useEmbeddingDownloadPrompt(): EmbeddingPromptState {
  const pushToast = useAppStore((state) => state.pushToast);
  const embedding = useMemoryEmbeddingStore((state) => state.status);
  const refreshStatus = useMemoryEmbeddingStore((state) => state.refresh);
  const loadLocal = useMemoryEmbeddingStore((state) => state.loadLocal);

  const [is_memory_enabled, setMemoryEnabled] = useState(false);
  const [is_enabling, setEnabling] = useState(false);
  const [is_prompt_open, setPromptOpen] = useState(false);
  const [is_enable_prompt_open, setEnablePromptOpen] = useState(false);
  const [is_badge_dismissed, setBadgeDismissed] = useState(false);
  /** 已经询问过一次，避免轮询反复弹同一个窗。 */
  const has_asked_ref = useRef(false);
  const has_asked_enable_ref = useRef(false);

  // 首次挂载：当前是本地模型且未下载、记忆功能开着、未勾选「不再询问」时弹出引导。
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
        status.source === "local" &&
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

  // 仅在本地模型下载期间轮询；启动预热读盘不需要轮询。
  useEffect(() => {
    if (embedding?.localState !== "loading" || embedding.phase !== "downloading") {
      return;
    }
    const timer = window.setInterval(() => {
      void refreshStatus();
    }, POLL_INTERVAL_MS);
    return () => window.clearInterval(timer);
  }, [embedding?.localState, embedding?.phase, refreshStatus]);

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
    await loadLocal();
  }, [loadLocal]);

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
        await setPluginEnabled(BUILTIN_MEMORY_SERVER_ID, false);
        setMemoryEnabled(false);
        pushToast("已暂闭记忆功能；可随时在「设置 → 模型配置」配置记忆模型");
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
    handleImported: () => {
      setPromptOpen(false);
      void refreshStatus();
    },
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
  on_close?: () => void;
}

/**
 * 新用户记忆模型引导工作表（Sheet）：
 * 与模型配置页保持一致的 Apple HIG 卡片层次，同时提供本地离线下载、离线导入，
 * 以及跳转「模型配置」选用在线服务商词嵌入模型的入口。
 */
export function EmbeddingDownloadPrompt({
  open,
  on_download,
  on_skip,
  on_imported,
  on_close,
}: EmbeddingDownloadPromptProps) {
  const navigate = useNavigate();
  const importLocal = useMemoryEmbeddingStore((state) => state.importLocal);
  const is_importing = useMemoryEmbeddingStore((state) => state.is_importing_local);

  async function handleImport(kind: "zip" | "folder"): Promise<void> {
    if (is_importing) {
      return;
    }
    const status = await importLocal(kind);
    if (status?.localState === "ready") {
      on_imported();
    }
  }

  function handleOpenModelConfig(): void {
    on_close?.();
    navigate("/settings/model/selection");
  }

  return (
    <Sheet
      open={open}
      onOpenChange={(next) => !next && on_skip(false)}
      title="配置记忆模型"
      desktop_width_class="max-w-[448px]"
      auto_focus={false}
    >
      <div className="flex min-h-0 flex-1 flex-col gap-3.5 overflow-y-auto overscroll-contain px-4 pb-[calc(var(--safe-bottom)+18px)] pt-1">
        <p className="px-0.5 text-[13px] leading-relaxed text-fg-soft">
          记忆检索需要词嵌入模型把文字转为向量。推荐下载轻量本地离线模型，也可使用在线服务商。
        </p>

        {/* 方案一：本地离线模型（推荐） */}
        <div className="flex flex-col gap-3 rounded-[14px] bg-fg/[0.04] p-3.5">
          <div className="flex items-start gap-2.5">
            <span className="inline-flex size-9 shrink-0 items-center justify-center rounded-[10px] bg-accent-soft text-accent">
              <Brain size={18} />
            </span>
            <div className="min-w-0 flex-1">
              <div className="flex items-center gap-1.5">
                <span className="truncate text-[14.5px] font-medium text-fg">
                  本地离线模型
                </span>
                <span className="shrink-0 rounded-pill bg-accent-soft px-1.5 py-0.5 text-[10.5px] font-medium leading-none text-accent">
                  推荐
                </span>
              </div>
              <p className="mt-0.5 text-[12px] leading-relaxed text-fg-soft">
                multilingual-e5-small · 384 维 · 约 465MB，下载后完全离线可用
              </p>
            </div>
          </div>

          <Button
            variant="primary"
            className="w-full"
            disabled={is_importing}
            onClick={on_download}
          >
            <Download size={14} />
            下载并启用本地模型
          </Button>

          <div className="flex flex-wrap items-center justify-between gap-2 border-t border-line pt-2.5">
            <span className="text-[12px] text-muted">已有模型文件？</span>
            <div className="flex items-center gap-1.5">
              <Button
                size="sm"
                variant="secondary"
                disabled={is_importing}
                className="h-8 border-0 bg-surface px-2.5 text-[12px] hover:bg-hover"
                onClick={() => void handleImport("zip")}
              >
                <FolderArchive size={13} />
                {is_importing ? "导入中…" : "zip 导入"}
              </Button>
              <Button
                size="sm"
                variant="secondary"
                disabled={is_importing}
                className="h-8 border-0 bg-surface px-2.5 text-[12px] hover:bg-hover"
                onClick={() => void handleImport("folder")}
              >
                <FolderOpen size={13} />
                文件夹导入
              </Button>
            </div>
          </div>
        </div>

        {/* 方案二：在线服务商词嵌入 */}
        <button
          type="button"
          onClick={handleOpenModelConfig}
          className="flex w-full items-center gap-3 rounded-[14px] bg-fg/[0.04] px-3.5 py-3 text-left transition-colors duration-[var(--duration-quick)] hover:bg-fg/[0.075] active:bg-fg/[0.11]"
        >
          <span className="inline-flex size-9 shrink-0 items-center justify-center rounded-[10px] bg-surface text-fg-soft">
            <Cpu size={17} />
          </span>
          <span className="min-w-0 flex-1">
            <span className="block text-[14px] font-medium text-fg">
              使用在线服务商词嵌入
            </span>
            <span className="mt-0.5 block text-[12px] text-fg-soft">
              前往「模型配置」选用已接入服务商的 Embedding 模型
            </span>
          </span>
          <ChevronRight size={16} className="shrink-0 text-muted" aria-hidden="true" />
        </button>

        {/* 底部跳过项 */}
        <div className="flex items-center justify-between gap-2 pt-0.5">
          <button
            type="button"
            onClick={() => on_skip(true)}
            className="touch-target px-1 text-[12.5px] text-muted transition-colors hover:text-fg"
          >
            不再询问
          </button>
          <Button size="sm" variant="ghost" onClick={() => on_skip(false)}>
            暂不使用记忆
          </Button>
        </div>
      </div>
    </Sheet>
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
      title="记忆模型已就绪"
      description={
        is_already_enabled
          ? "记忆功能当前已开启，接下来 AI 就能在对话中检索、新增、更新记忆。"
          : "启用后 AI 可以在对话中检索、新增、更新记忆。随时可在「设置 → 插件」或模型配置中调整。"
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

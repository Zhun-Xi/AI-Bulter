import { useCallback, useEffect, useState } from "react";
import { loadMemoryEmbedding, getMemoryEmbeddingStatus } from "@/api/memory_api";
import { listMcpServers, setMcpServerEnabled } from "@/api/mcp_api";
import { readErrorMessage, useAppStore } from "@/stores/app_store";
import {
  isEmbeddingPromptDismissed,
  markEmbeddingPromptDismissed,
} from "@/features/memory/embedding_download_prompt";
import type { MemoryEmbeddingStatus } from "@/types/domain";

/** 内置记忆库的 MCP 服务器 id；后端迁移里预置的固定值。 */
const BUILTIN_MEMORY_SERVER_ID = "builtin-memory";
/** 下载中轮询间隔：既要进度连续，又不能过于频繁打后端。 */
const POLL_INTERVAL_MS = 1500;

/**
 * 向量模型的「询问式下载」状态机。
 *
 * 设计要点：
 * - 对话路径的 `embed()` 已改为不下载，所以这里必须主动检查并询问；
 * - 下载在后台进行，用户可正常发消息；
 * - 选「暂不」会禁用内置记忆库 MCP，避免模型调用必然失败的工具。
 */
export function useEmbeddingDownloadPrompt() {
  const pushToast = useAppStore((state) => state.pushToast);
  const [embedding, setEmbedding] = useState<MemoryEmbeddingStatus | null>(null);
  const [is_memory_enabled, setMemoryEnabled] = useState(false);
  /** 是否已经检查过一次，避免重复触发询问。 */
  const [has_checked, setChecked] = useState(false);
  const [is_prompt_open, setPromptOpen] = useState(false);
  /** 下载完成后主动询问「是否启用记忆」。 */
  const [is_enable_prompt_open, setEnablePromptOpen] = useState(false);
  const [is_badge_dismissed, setBadgeDismissed] = useState(false);
  const [is_enabling, setEnabling] = useState(false);
  const [is_downloading_in_flight, setDownloadingInFlight] = useState(false);

  /** 读取一次 embedding 与记忆 MCP 的当前状态。 */
  const refreshState = useCallback(async () => {
    try {
      const [status, servers] = await Promise.all([
        getMemoryEmbeddingStatus(),
        listMcpServers(),
      ]);
      setEmbedding(status);
      const memory_server = servers.find(
        (server) => server.id === BUILTIN_MEMORY_SERVER_ID,
      );
      setMemoryEnabled(memory_server?.enabled ?? false);
      return { status, memory_enabled: memory_server?.enabled ?? false };
    } catch {
      // 读取失败时不打扰用户；下一轮再试。
      return null;
    }
  }, []);

  /** 禁用记忆 MCP（用户选了「暂不」）。 */
  const disableMemoryServer = useCallback(async () => {
    try {
      await setMcpServerEnabled(BUILTIN_MEMORY_SERVER_ID, false);
      setMemoryEnabled(false);
      pushToast("已关闭记忆功能；可在「设置 → MCP」重新启用", "info");
    } catch {
      pushToast("关闭记忆功能失败，请到「设置 → MCP」手动关闭", "error");
    }
  }, [pushToast]);

  /** 启用记忆 MCP（下载完成后用户点了「启用记忆」）。 */
  const enableMemoryServer = useCallback(async () => {
    setEnabling(true);
    try {
      await setMcpServerEnabled(BUILTIN_MEMORY_SERVER_ID, true);
      setMemoryEnabled(true);
      pushToast("记忆功能已启用", "info");
    } catch {
      pushToast("启用记忆功能失败，请到「设置 → MCP」手动开启", "error");
    } finally {
      setEnabling(false);
    }
  }, [pushToast]);

  /** 后台下载：不 await 阻塞界面，结束后刷新状态并询问是否启用。 */
  const startDownload = useCallback(() => {
    setDownloadingInFlight(true);
    setBadgeDismissed(false);
    void loadMemoryEmbedding()
      .then(async (status) => {
        setEmbedding(status);
        // 后端把失败写进 status.error 而不是返回 Err，所以必须看 state。
        if (status.state === "failed") {
          pushToast(
            status.error ?? "下载向量模型失败，可在右下角重试",
            "error",
          );
          return;
        }
        if (status.state === "ready") {
          // 下载完成：刷新状态后总是询问一次「是否启用记忆」。
          //
          // 不做 `!memory_enabled` 判断的原因：弹窗的触发前提就是「记忆已启用」，
          // 若下载后仍按这个条件判断，询问永远不会出现 —— 而用户明确要求
          // 「下完后询问是否开」。这里当成一次显式确认。
          await refreshState();
          setEnablePromptOpen(true);
        }
      })
      .catch((error: unknown) => {
        pushToast(readErrorMessage(error, "下载向量模型失败"), "error");
      })
      .finally(() => {
        setDownloadingInFlight(false);
      });
  }, [pushToast, refreshState]);

  /**
   * 首次进入对话页时检查：未下载 + 记忆已启用 + 用户没说过「不再询问」→ 弹询问窗。
   *
   * 只自动触发一次；用户明确关掉后不再骚扰。
   */
  useEffect(() => {
    if (has_checked) {
      return;
    }
    void refreshState().then((result) => {
      setChecked(true);
      if (!result) {
        return;
      }
      const { status, memory_enabled } = result;
      const needs_download = status.state === "notLoaded" && !status.cacheReady;
      if (needs_download && memory_enabled && !isEmbeddingPromptDismissed()) {
        setPromptOpen(true);
      }
    });
  }, [has_checked, refreshState]);

  // 下载中轮询进度，驱动角落标识。
  useEffect(() => {
    const is_busy =
      is_downloading_in_flight ||
      embedding?.state === "loading";
    if (!is_busy) {
      return;
    }
    const timer = window.setInterval(() => {
      void getMemoryEmbeddingStatus()
        .then((status) => {
          setEmbedding(status);
          // 从「下载中」翻到「就绪」时询问是否启用。
          //
          // 轮询是唯一的完成信号来源：真实后端 `load_memory_embedding` 会等到
          // 下载结束后才 resolve，而浏览器 mock 立即返回 loading 态，
          // 只在 `.then` 里判断会漏掉这种情况。
          if (status.state === "ready") {
            setEnablePromptOpen((was_open) => {
              if (was_open) {
                return was_open;
              }
              void refreshState();
              return true;
            });
          }
        })
        .catch(() => {
          // 轮询失败忽略，下一轮再试。
        });
    }, POLL_INTERVAL_MS);
    return () => window.clearInterval(timer);
  }, [is_downloading_in_flight, embedding?.state, refreshState]);

  function handleDownload(never_ask_again: boolean): void {
    if (never_ask_again) {
      markEmbeddingPromptDismissed();
    }
    setPromptOpen(false);
    startDownload();
  }

  /**
   * 问询窗里直接导入了模型：关闭询问窗并刷新状态。
   * 导入函数自身已负责「就绪后自动开启记忆库」，这里只同步界面。
   */
  function handleImported(): void {
    setPromptOpen(false);
    void refreshState();
  }

  function handleSkip(never_ask_again: boolean): void {
    if (never_ask_again) {
      markEmbeddingPromptDismissed();
    }
    setPromptOpen(false);
    void disableMemoryServer();
  }

  return {
    embedding,
    is_memory_enabled,
    is_prompt_open,
    is_enable_prompt_open,
    closeEnablePrompt: () => setEnablePromptOpen(false),
    is_badge_dismissed,
    is_enabling,
    handleDownload,
    handleSkip,
    handleImported,
    enableMemoryServer,
    startDownload,
    dismissBadge: () => setBadgeDismissed(true),
  };
}

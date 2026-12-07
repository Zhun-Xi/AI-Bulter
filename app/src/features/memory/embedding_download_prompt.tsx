import { useState } from "react";
import { Button } from "@/shared/ui/button";
import { importMemoryModelFromFile } from "./import_memory_model";
import { Dialog, DialogContent, DialogFooter, DialogHeader } from "@/shared/ui/dialog";

/** 「不再询问」写入 localStorage 的键；永久记住，重启应用也不弹。 */
export const EMBEDDING_PROMPT_DISMISSED_KEY = "ai-bulter:embedding-prompt-dismissed";

/** 读取用户是否已经选择「不再询问」。 */
export function isEmbeddingPromptDismissed(): boolean {
  try {
    return window.localStorage.getItem(EMBEDDING_PROMPT_DISMISSED_KEY) === "1";
  } catch {
    return false;
  }
}

/** 记录「不再询问」。localStorage 不可用时静默失败（下次还会问）。 */
export function markEmbeddingPromptDismissed(): void {
  try {
    window.localStorage.setItem(EMBEDDING_PROMPT_DISMISSED_KEY, "1");
  } catch {
    // 隐私模式下写入失败：不阻塞当前选择。
  }
}

export interface EmbeddingDownloadPromptProps {
  open: boolean;
  /** 用户选择「下载」；调用方不 await 加载，避免阻塞界面。 */
  on_download: (never_ask_again: boolean) => void;
  /** 用户选择「暂不」，或直接关闭弹窗。 */
  on_skip: (never_ask_again: boolean) => void;
  /** 从文件导入成功后回调（模型已就绪并自动开启记忆）。 */
  on_imported?: () => void;
}

/**
 * 询问是否下载本地向量模型。
 *
 * 下载约 465MB，完成后记忆检索完全离线可用。选「暂不」会让调用方禁用内置记忆库；
 * 「不再询问」（左下角）同时写入永久标记，之后不再弹这个窗。
 */
export function EmbeddingDownloadPrompt({
  open,
  on_download,
  on_skip,
  on_imported,
}: EmbeddingDownloadPromptProps) {
  const [is_importing, setImporting] = useState(false);

  /** 从 zip / 文件夹导入模型：就地完成，不需要再下载 465MB。 */
  async function handleImport(kind: "zip" | "folder"): Promise<void> {
    if (is_importing) {
      return;
    }
    setImporting(true);
    try {
      const status = await importMemoryModelFromFile(kind);
      if (status?.state === "ready") {
        on_imported?.();
      }
    } finally {
      setImporting(false);
    }
  }

  return (
    <Dialog
      open={open}
      onOpenChange={(next) => {
        // 关闭等同「暂不」：不下载，也不写「不再询问」。
        if (!next) {
          on_skip(false);
        }
      }}
    >
      <DialogContent>
        <DialogHeader
          title="是否下载本地向量模型？"
          description="记忆检索需要它把文字转成向量。约 465MB，下载后完全离线可用。"
        />

        {/*
          已经用电脑下好模型的人不该再等一次 465MB 下载：
          这里直接给离线导入入口，导入成功与下载完成走同一条「已就绪」路径。
        */}
        <div className="flex flex-col gap-2 rounded-control border border-line bg-canvas p-3">
          <p className="text-[12px] text-muted">
            已经有模型文件？可直接导入，无需下载：
          </p>
          <div className="flex flex-wrap gap-2">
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

        <DialogFooter>
          {/* 「不再询问」放左下角，作为一次性的放弃声明，不与主操作并列。 */}
          <button
            type="button"
            onClick={() => on_skip(true)}
            className="mr-auto text-[12px] text-muted underline underline-offset-2 transition-colors hover:text-fg"
          >
            不再询问
          </button>
          <Button variant="secondary" disabled={is_importing} onClick={() => on_skip(false)}>
            暂不
          </Button>
          <Button variant="primary" disabled={is_importing} onClick={() => on_download(false)}>
            下载
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

export interface EmbeddingEnablePromptProps {
  open: boolean;
  /** 记忆 MCP 当前是否已启用；已启用时只需用户确认，无需再次写库。 */
  is_already_enabled: boolean;
  is_enabling: boolean;
  on_enable: () => void;
  on_later: () => void;
}

/**
 * 下载完成后询问是否启用记忆功能。
 *
 * 与下载弹窗分开：这个只在「已就绪但记忆被关着」时出现，
 * 用户点「稍后」就保持关闭，之后可从右下角角标随时开启。
 */
export function EmbeddingEnablePrompt({
  open,
  is_already_enabled,
  is_enabling,
  on_enable,
  on_later,
}: EmbeddingEnablePromptProps) {
  return (
    <Dialog
      open={open}
      onOpenChange={(next) => {
        if (!next) {
          on_later();
        }
      }}
    >
      <DialogContent>
        <DialogHeader
          title="向量模型已就绪"
          description={
            is_already_enabled
              ? "本地模型已下载完成，记忆功能可以开始使用了。"
              : "本地模型已下载完成，现在可以启用记忆功能了。"
          }
        />
        <div className="rounded-control border border-line bg-canvas p-3 text-[12.5px] leading-relaxed text-fg">
          {is_already_enabled
            ? "记忆功能当前已开启，接下来 AI 就能在对话中检索、新增、更新记忆。"
            : "启用后 AI 可以在对话中检索、新增、更新记忆。不启用也不影响正常对话，随时可在「设置 → MCP」或右下角提示里开启。"}
        </div>
        <DialogFooter>
          <Button variant="secondary" disabled={is_enabling} onClick={on_later}>
            稍后
          </Button>
          <Button variant="primary" disabled={is_enabling} onClick={on_enable}>
            {is_already_enabled ? "知道了" : is_enabling ? "启用中…" : "启用记忆"}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}


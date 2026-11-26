import { useCallback, useEffect, useRef, useState } from "react";
import { FileText, Info } from "lucide-react";
import {
  listPendingEvidenceCleanups,
  resolveEvidenceCleanup,
} from "@/api/memory_api";
import type { EvidenceCleanupAction } from "@/api/memory_api";
import type { EvidenceCleanupItem } from "@/types/domain";
import { readErrorMessage, useAppStore } from "@/stores/app_store";
import { Button } from "@/shared/ui/button";
import {
  Dialog,
  DialogBody,
  DialogContent,
  DialogFooter,
  DialogHeader,
} from "@/shared/ui/dialog";

export const EVIDENCE_CLEANUP_REFRESH_EVENT = "ai-bulter:evidence-cleanup-refresh";
export const EVIDENCE_CLEANUP_CHANGED_EVENT = "ai-bulter:evidence-cleanup-changed";

/** 请求全局证据清理弹窗立即刷新；也用于记忆页「处理」按钮重新唤起。 */
export function requestEvidenceCleanupRefresh(): void {
  window.dispatchEvent(new Event(EVIDENCE_CLEANUP_REFRESH_EVENT));
}

/** 清理项已处理完毕，通知其他页面刷新数量（不重新唤起弹窗）。 */
export function notifyEvidenceCleanupChanged(): void {
  window.dispatchEvent(new Event(EVIDENCE_CLEANUP_CHANGED_EVENT));
}

const POLL_INTERVAL_MS = 15_000;

/** 全局原始依据清理确认框：挂载在应用壳内，轮询待处理项并逐项询问。 */
export function EvidenceCleanupDialog() {
  const pushToast = useAppStore((state) => state.pushToast);
  const [pending, setPending] = useState<EvidenceCleanupItem[]>([]);
  const [is_open, setOpen] = useState(false);
  const [current, setCurrent] = useState<EvidenceCleanupItem | null>(null);
  const [is_resolving, setResolving] = useState(false);
  /** 用户主动关闭的清理项 id；同一轮轮询内不再自动弹出这些项。 */
  const dismissed_ids_ref = useRef<Set<string>>(new Set());

  const refreshPending = useCallback(async (): Promise<void> => {
    try {
      setPending(await listPendingEvidenceCleanups());
    } catch {
      // 轮询失败不打断用户操作，保留上一轮结果。
    }
  }, []);

  useEffect(() => {
    void refreshPending();
    const timer = window.setInterval(() => {
      void refreshPending();
    }, POLL_INTERVAL_MS);
    const handleRefresh = (): void => {
      // 外部显式请求（页面横幅、删除记忆）时，允许重新弹出已关闭的项。
      dismissed_ids_ref.current.clear();
      void refreshPending();
    };
    window.addEventListener(EVIDENCE_CLEANUP_REFRESH_EVENT, handleRefresh);
    return () => {
      window.clearInterval(timer);
      window.removeEventListener(EVIDENCE_CLEANUP_REFRESH_EVENT, handleRefresh);
    };
  }, [refreshPending]);

  // 自动弹出：跳过已关闭项；出现不同 id 的新项时继续询问。
  useEffect(() => {
    if (is_open || pending.length === 0) {
      return;
    }
    const candidate = pending.find(
      (item) => !dismissed_ids_ref.current.has(item.id),
    );
    if (!candidate) {
      return;
    }
    setCurrent(candidate);
    setOpen(true);
  }, [pending, is_open]);

  function handleOpenChange(open: boolean): void {
    if (open || is_resolving) {
      return;
    }
    if (current) {
      dismissed_ids_ref.current.add(current.id);
    }
    setOpen(false);
    setCurrent(null);
  }

  async function handleResolve(action: EvidenceCleanupAction): Promise<void> {
    if (!current || is_resolving) {
      return;
    }
    const target = current;
    setResolving(true);
    try {
      await resolveEvidenceCleanup(target.id, action);
      pushToast(
        action === "delete" ? "原始依据已删除" : "原始依据已归档保留",
      );
      setPending((previous) => previous.filter((item) => item.id !== target.id));
      setCurrent(null);
      setOpen(false);
      // 通知记忆页等页面刷新待处理数量；不触发「重新唤起」逻辑。
      notifyEvidenceCleanupChanged();
      await refreshPending();
    } catch (error) {
      pushToast(readErrorMessage(error, "处理原始依据失败"), "error");
    } finally {
      setResolving(false);
    }
  }

  return (
    <Dialog open={is_open && current !== null} onOpenChange={handleOpenChange}>
      <DialogContent>
        <DialogHeader
          title="原始依据待处理"
          description="这份原始依据已没有关联记忆，是否删除？"
        />
        <DialogBody>
          {current ? (
            <>
              <blockquote className="whitespace-pre-wrap break-words rounded-card bg-canvas p-3 font-mono text-[11.5px] leading-relaxed text-fg">
                {current.promptExcerpt}
              </blockquote>
              <div className="flex flex-wrap items-center gap-2 text-[12px] text-muted">
                <span className="inline-flex items-center gap-1">
                  <Info size={13} className="shrink-0" />
                  文件 {current.fileNames.length} 个
                </span>
                <span className="rounded-full bg-canvas px-2 text-[10.5px] leading-5">
                  关联记忆 {current.memoryCount}
                </span>
              </div>
              {current.fileNames.length > 0 ? (
                <div className="flex flex-wrap gap-1.5">
                  {current.fileNames.map((file_name, index) => (
                    <span
                      key={`${current.id}-${file_name}-${index}`}
                      className="inline-flex max-w-full items-center gap-1.5 rounded-full border border-line bg-bg px-2.5 py-1 text-[11px] text-muted"
                    >
                      <FileText size={11} className="shrink-0" />
                      <span className="min-w-0 truncate">{file_name}</span>
                    </span>
                  ))}
                </div>
              ) : (
                <p className="text-[11.5px] text-muted">未引用附件</p>
              )}
              <p className="text-[11.5px] text-muted">
                关闭后保留待处理状态，可在记忆页顶部横幅再次处理。
              </p>
            </>
          ) : null}
        </DialogBody>
        <DialogFooter>
          <Button
            variant="secondary"
            className="max-md:h-11"
            disabled={is_resolving}
            onClick={() => void handleResolve("archive")}
          >
            归档保留
          </Button>
          <Button
            variant="danger"
            className="max-md:h-11"
            disabled={is_resolving}
            onClick={() => void handleResolve("delete")}
          >
            {is_resolving ? "处理中…" : "删除原始依据"}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

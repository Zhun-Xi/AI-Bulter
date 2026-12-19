import { useCallback, useEffect, useRef, useState } from "react";
import { FileText } from "lucide-react";
import type { EvidenceCleanupItem } from "@/types/domain";
import { listPendingEvidenceCleanups, resolveEvidenceCleanup } from "@/api/memory_api";
import { formatDateTime } from "@/shared/lib/format_datetime";
import { useAppStore } from "@/stores/app_store";
import { Button } from "@/ui/primitives/button";
import {
  Dialog,
  DialogBody,
  DialogContent,
  DialogFooter,
  DialogHeader,
} from "@/ui/primitives/dialog";

export const EVIDENCE_CLEANUP_REFRESH_EVENT = "ai-bulter:evidence-cleanup-refresh";
export const EVIDENCE_CLEANUP_CHANGED_EVENT = "ai-bulter:evidence-cleanup-changed";

/** 请求重新扫描待处理的原始依据（记忆页横幅与删除成功后调用）。 */
export function requestEvidenceCleanupRefresh(): void {
  window.dispatchEvent(new Event(EVIDENCE_CLEANUP_REFRESH_EVENT));
}

/** 一份依据处理完成后通知记忆页刷新占用与列表。 */
export function notifyEvidenceCleanupChanged(): void {
  window.dispatchEvent(new Event(EVIDENCE_CLEANUP_CHANGED_EVENT));
}

const POLL_INTERVAL_MS = 15_000;

/**
 * 原始依据待处理：依据已经没有关联记忆时，询问是否删除。
 *
 * 挂载在应用壳里全局轮询；第一份未处理过的条目会自动弹出，
 * 关闭后保留待处理状态，可在记忆页顶部横幅再次处理。
 */
export function EvidenceCleanupDialog() {
  const pushToast = useAppStore((state) => state.pushToast);
  const [items, setItems] = useState<EvidenceCleanupItem[]>([]);
  const [is_resolving, setResolving] = useState(false);
  const dismissed_ids_ref = useRef(new Set<string>());

  const refresh = useCallback(async () => {
    try {
      setItems(await listPendingEvidenceCleanups());
    } catch {
      // 轮询失败不打扰用户，下次再试。
    }
  }, []);

  useEffect(() => {
    void refresh();
    const timer = window.setInterval(() => void refresh(), POLL_INTERVAL_MS);
    function handleRefresh(): void {
      dismissed_ids_ref.current.clear();
      void refresh();
    }
    window.addEventListener(EVIDENCE_CLEANUP_REFRESH_EVENT, handleRefresh);
    return () => {
      window.clearInterval(timer);
      window.removeEventListener(EVIDENCE_CLEANUP_REFRESH_EVENT, handleRefresh);
    };
  }, [refresh]);

  const current = items.find((item) => !dismissed_ids_ref.current.has(item.id)) ?? null;

  async function handleResolve(action: "delete" | "archive"): Promise<void> {
    if (!current || is_resolving) {
      return;
    }
    setResolving(true);
    try {
      await resolveEvidenceCleanup(current.id, action);
      pushToast(action === "delete" ? "已删除原始依据" : "已归档保留");
      notifyEvidenceCleanupChanged();
      await refresh();
    } catch (error) {
      pushToast(error instanceof Error ? error.message : "处理失败", "error");
    } finally {
      setResolving(false);
    }
  }

  function handleDismiss(): void {
    if (current) {
      dismissed_ids_ref.current.add(current.id);
      // 强制重渲染以弹出下一份。
      setItems((previous) => [...previous]);
    }
  }

  return (
    <Dialog open={current !== null} onOpenChange={(open) => !open && handleDismiss()}>
      <DialogContent size="sm">
        {current ? (
          <>
            <DialogHeader
              title="原始依据待处理"
              description="这份原始依据已没有关联记忆，是否删除？"
            />
            <DialogBody>
              <blockquote className="rounded-control bg-hover px-3 py-2 text-[13px] leading-relaxed text-fg-soft">
                {current.promptExcerpt}
              </blockquote>
              <div className="mt-3 flex flex-wrap items-center gap-2 text-[12.5px] text-muted">
                <span>文件 {current.fileNames.length} 个</span>
                <span className="rounded-pill bg-accent-soft px-2 py-0.5 text-accent">
                  关联记忆 {current.memoryCount}
                </span>
              </div>
              <div className="mt-2 flex flex-wrap gap-1.5">
                {current.fileNames.length > 0 ? (
                  current.fileNames.map((name) => (
                    <span
                      key={name}
                      className="inline-flex max-w-[200px] items-center gap-1.5 rounded-pill bg-surface px-2.5 py-1 text-[11.5px] text-fg-soft"
                    >
                      <FileText size={12} className="shrink-0" />
                      <span className="truncate">{name}</span>
                    </span>
                  ))
                ) : (
                  <span className="text-[12px] text-muted">未引用附件</span>
                )}
              </div>
              <p className="mt-3 text-[12px] leading-relaxed text-muted">
                关闭后保留待处理状态，可在记忆页顶部横幅再次处理。
              </p>
              <p className="mt-1 text-[11.5px] text-muted">
                {formatDateTime(current.createdAt)}
              </p>
            </DialogBody>
            <DialogFooter>
              <Button
                variant="secondary"
                disabled={is_resolving}
                onClick={() => void handleResolve("archive")}
              >
                归档保留
              </Button>
              <Button
                variant="danger"
                disabled={is_resolving}
                onClick={() => void handleResolve("delete")}
              >
                {is_resolving ? "处理中…" : "删除原始依据"}
              </Button>
            </DialogFooter>
          </>
        ) : null}
      </DialogContent>
    </Dialog>
  );
}

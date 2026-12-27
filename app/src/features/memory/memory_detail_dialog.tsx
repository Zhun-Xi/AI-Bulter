import { useEffect, useState } from "react";
import { Archive, ArchiveRestore, FileText, FolderOpen, Pencil, Trash2 } from "lucide-react";
import type { MemoryDetail, MemoryHistoryEvent } from "@/types/domain";
import { getMemory, openEvidenceFolder } from "@/api/memory_api";
import { formatDateTime } from "@/shared/lib/format_datetime";
import { useAppStore } from "@/stores/app_store";
import { Badge } from "@/ui/primitives/badge";
import { Button, IconButton } from "@/ui/primitives/button";
import { Sheet } from "@/ui/primitives/sheet";
import { CATEGORY_LABELS, SOURCE_LABELS, STATUS_LABELS } from "./memory_filters";

const HISTORY_EVENT_LABEL: Record<MemoryHistoryEvent, string> = {
  ADD: "新增",
  UPDATE: "更新",
  DELETE: "删除",
  ARCHIVE: "归档",
  RESTORE: "恢复",
};

export interface MemoryDetailDialogProps {
  memory_id: string;
  on_close: () => void;
  on_edit: (memory_id: string) => void;
  on_toggle_status: (memory_id: string, archived: boolean) => void;
  on_delete: (memory_id: string) => void;
  is_status_saving: boolean;
}

/** 记忆详情（Sheet）：内容、元信息、变更历史与原始依据。 */
export function MemoryDetailDialog({
  memory_id,
  on_close,
  on_edit,
  on_toggle_status,
  on_delete,
  is_status_saving,
}: MemoryDetailDialogProps) {
  const pushToast = useAppStore((state) => state.pushToast);
  const [detail, setDetail] = useState<MemoryDetail | null>(null);
  const [is_loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [prompt_to_view, setPromptToView] = useState<{
    excerpt: string;
    created_at: number;
  } | null>(null);

  async function load(): Promise<void> {
    setLoading(true);
    setError(null);
    try {
      setDetail(await getMemory(memory_id));
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "读取记忆详情失败");
    } finally {
      setLoading(false);
    }
  }

  useEffect(() => {
    void load();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [memory_id]);

  const memory = detail?.memory;
  const is_archived = memory?.status === "archived";

  return (
    <>
      <Sheet
        open
        onOpenChange={(open) => !open && on_close()}
        title="记忆详情"
        desktop_width_class="max-w-[540px]"
        header_actions={
          <div className="flex shrink-0 items-center gap-0.5">
            <IconButton label="编辑" size="sm" onClick={() => on_edit(memory_id)}>
              <Pencil size={15} />
            </IconButton>
            <IconButton
              label={is_archived ? "恢复为活跃" : "归档"}
              size="sm"
              disabled={is_status_saving || !memory}
              onClick={() => on_toggle_status(memory_id, !is_archived)}
            >
              {is_archived ? <ArchiveRestore size={15} /> : <Archive size={15} />}
            </IconButton>
            <IconButton
              label="删除"
              size="sm"
              className="text-danger hover:bg-danger-soft hover:text-danger"
              onClick={() => on_delete(memory_id)}
            >
              <Trash2 size={15} />
            </IconButton>
          </div>
        }
      >
        <div className="flex flex-col gap-4 px-5 pb-5 pt-1">
          {is_loading ? (
            <p className="py-8 text-center text-[13px] text-muted">加载中…</p>
          ) : error || !memory ? (
            <div className="flex flex-col items-start gap-2 py-2">
              <p className="text-[13px] text-danger">{error ?? "未找到该记忆，可能已被删除。"}</p>
              <Button size="sm" variant="secondary" onClick={() => void load()}>
                重试
              </Button>
            </div>
          ) : (
            <>
              <p className="whitespace-pre-wrap break-words rounded-control bg-fg/[0.045] px-3.5 py-3 text-[14.5px] leading-relaxed text-fg">
                {memory.content}
              </p>

              <dl className="grid grid-cols-[auto_minmax(0,1fr)] gap-x-4 gap-y-1.5 text-[13px]">
                <dt className="text-muted">状态</dt>
                <dd>
                  <Badge tone={memory.status === "active" ? "accent" : "neutral"}>
                    {STATUS_LABELS[memory.status]}
                  </Badge>
                </dd>
                <dt className="text-muted">分类</dt>
                <dd className="text-fg">{CATEGORY_LABELS[memory.category]}</dd>
                <dt className="text-muted">来源</dt>
                <dd className="text-fg">{SOURCE_LABELS[memory.source]}</dd>
                {memory.sourceConversationTitle ? (
                  <>
                    <dt className="text-muted">来自会话</dt>
                    <dd className="min-w-0 truncate text-fg" title={memory.sourceConversationTitle}>
                      {memory.sourceConversationTitle}
                    </dd>
                  </>
                ) : null}
                <dt className="text-muted">创建时间</dt>
                <dd className="tabular-nums text-fg">{formatDateTime(memory.createdAt)}</dd>
                <dt className="text-muted">更新时间</dt>
                <dd className="tabular-nums text-fg">{formatDateTime(memory.updatedAt)}</dd>
              </dl>

              {/* 变更历史 */}
              <div className="border-t border-line pt-3.5">
                <h3 className="text-[13.5px] font-medium text-fg">变更历史</h3>
                {detail.history.length === 0 ? (
                  <p className="mt-1.5 text-[12.5px] text-muted">暂无变更记录。</p>
                ) : (
                  <ol className="mt-2 flex flex-col gap-2">
                    {[...detail.history]
                      .sort((left, right) => left.createdAt - right.createdAt)
                      .map((entry) => (
                        <li
                          key={entry.id}
                          className="rounded-control bg-fg/[0.045] px-3 py-2 text-[13px]"
                        >
                          <div className="flex items-center gap-2">
                            <Badge tone={entry.event === "DELETE" ? "danger" : "neutral"}>
                              {HISTORY_EVENT_LABEL[entry.event]}
                            </Badge>
                            <span className="tabular-nums text-[12px] text-muted">
                              {formatDateTime(entry.createdAt)}
                            </span>
                          </div>
                          {entry.event === "UPDATE" ? (
                            <p className="mt-1 whitespace-pre-wrap break-words text-fg-soft">
                              旧值：{entry.oldContent ?? "（空）"}
                              <br />→ 新值：{entry.newContent ?? "（空）"}
                            </p>
                          ) : entry.event === "ARCHIVE" ? (
                            <p className="mt-1 text-fg-soft">
                              已归档：不再参与自动召回，可由 AI 主动检索。
                            </p>
                          ) : entry.event === "RESTORE" ? (
                            <p className="mt-1 text-fg-soft">
                              已恢复为活跃：重新参与自动召回。
                            </p>
                          ) : (
                            <p className="mt-1 whitespace-pre-wrap break-words text-fg-soft">
                              {entry.event === "DELETE" ? entry.oldContent : entry.newContent}
                            </p>
                          )}
                        </li>
                      ))}
                  </ol>
                )}
              </div>

              {/* 原始依据 */}
              <div className="border-t border-line pt-3.5">
                <h3 className="text-[13.5px] font-medium text-fg">原始依据</h3>
                {detail.evidence.length === 0 ? (
                  <p className="mt-1.5 text-[12.5px] text-muted">
                    {memory.source === "manual" ? "手动创建，无原始依据" : "本次未保存原始依据"}
                  </p>
                ) : (
                  <div className="mt-2 flex flex-col gap-2">
                    {detail.evidence.map((evidence) => (
                      <div
                        key={evidence.evidenceId}
                        className="rounded-control bg-fg/[0.045] px-3 py-2.5"
                      >
                        <p className="whitespace-pre-wrap break-words text-[13px] leading-relaxed text-fg-soft">
                          {evidence.promptExcerpt}
                        </p>
                        <div className="mt-2 flex flex-wrap items-center gap-1.5">
                          <Badge tone="neutral">{evidence.status}</Badge>
                          {evidence.files.length > 0 ? (
                            evidence.files.map((name) => (
                              <span
                                key={name}
                                className="inline-flex max-w-[200px] items-center gap-1.5 rounded-pill bg-fg/[0.06] px-2 py-0.5 text-[11.5px] text-fg-soft"
                              >
                                <FileText size={11} className="shrink-0" aria-hidden="true" />
                                <span className="truncate">{name}</span>
                              </span>
                            ))
                          ) : (
                            <span className="text-[11.5px] text-muted">未引用附件</span>
                          )}
                        </div>
                        <div className="mt-2 flex flex-wrap items-center gap-3">
                          <span className="tabular-nums text-[11.5px] text-muted">
                            {formatDateTime(evidence.createdAt)}
                          </span>
                          <button
                            type="button"
                            onClick={() =>
                              setPromptToView({
                                excerpt: evidence.userPrompt,
                                created_at: evidence.createdAt,
                              })
                            }
                            className="touch-target text-[12.5px] text-accent transition-opacity hover:opacity-80"
                          >
                            查看提示词全文
                          </button>
                          <button
                            type="button"
                            onClick={() => {
                              void openEvidenceFolder(evidence.evidenceId).catch((cause) => {
                                pushToast(
                                  cause instanceof Error ? cause.message : "打开证据文件夹失败",
                                  "error",
                                );
                              });
                            }}
                            className="inline-flex touch:min-h-11 items-center gap-1 text-[12.5px] text-accent transition-opacity hover:opacity-80"
                          >
                            <FolderOpen size={12} aria-hidden="true" />
                            打开证据文件夹
                          </button>
                        </div>
                      </div>
                    ))}
                  </div>
                )}
              </div>
            </>
          )}
        </div>
      </Sheet>

      <Sheet
        open={prompt_to_view !== null}
        onOpenChange={(open) => !open && setPromptToView(null)}
        title="用户提示词全文"
        desktop_width_class="max-w-[500px]"
      >
        {prompt_to_view ? (
          <div className="flex flex-col gap-3 px-5 pb-5 pt-1">
            <p className="tabular-nums text-[12px] text-muted">
              原始依据 · {formatDateTime(prompt_to_view.created_at)}
            </p>
            <pre className="max-h-[58vh] overflow-y-auto whitespace-pre-wrap break-words rounded-control bg-fg/[0.045] p-3.5 font-sans text-[13.5px] leading-relaxed text-fg">
              {prompt_to_view.excerpt || "（提示词内容为空）"}
            </pre>
            <div className="flex justify-end">
              <Button variant="secondary" size="sm" onClick={() => setPromptToView(null)}>
                关闭
              </Button>
            </div>
          </div>
        ) : null}
      </Sheet>
    </>
  );
}

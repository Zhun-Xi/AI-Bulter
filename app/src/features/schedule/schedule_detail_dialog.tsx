import { useState } from "react";
import { Bell, Check, ExternalLink, Paperclip, Trash2 } from "lucide-react";
import type { ScheduleOccurrence, ScheduleRecord } from "@/types/domain";
import { openScheduleAttachment, pick_schedule_file } from "@/api/schedule_api";
import { cn } from "@/shared/lib/cn";
import { useAppStore } from "@/stores/app_store";
import { useScheduleStore } from "@/stores/schedule_store";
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
  describeExtraReminder,
  describeRepeat,
  describeTimeOfSpan,
  describeTrigger,
  REMINDER_METHOD_LABELS,
  SCHEDULE_KIND_LABELS,
  SCHEDULE_KIND_STYLES,
} from "./schedule_format";

function InfoRow({ label, children }: { label: string; children: React.ReactNode }) {
  return (
    <div className="flex gap-3 text-[13px]">
      <span className="w-16 shrink-0 text-muted">{label}</span>
      <span className="min-w-0 flex-1 break-words text-fg">{children}</span>
    </div>
  );
}

export interface ScheduleDetailDialogProps {
  open: boolean;
  occurrence: ScheduleOccurrence | null;
  record: ScheduleRecord | null;
  on_close: () => void;
  on_edit: (record: ScheduleRecord) => void;
}

/** 日程详情：元信息、完成状态、子任务与附件。 */
export function ScheduleDetailDialog({
  open,
  occurrence,
  record,
  on_close,
  on_edit,
}: ScheduleDetailDialogProps) {
  const pushToast = useAppStore((state) => state.pushToast);
  const toggleStatus = useScheduleStore((state) => state.toggleStatus);
  const toggleSubtask = useScheduleStore((state) => state.toggleSubtask);
  const remove = useScheduleStore((state) => state.remove);
  const attach = useScheduleStore((state) => state.attach);
  const detach = useScheduleStore((state) => state.detach);
  const [attachment_error, setAttachmentError] = useState<string | null>(null);
  const [is_attaching, setAttaching] = useState(false);

  if (!open) {
    return null;
  }

  if (!record) {
    return (
      <Alert
        open
        onOpenChange={(next) => !next && on_close()}
        title="日程不存在"
        description="这条日程可能已被删除。"
        actions={[{ label: "知道了", variant: "default", onClick: on_close }]}
      />
    );
  }

  const is_recurring = record.repeatRule !== null;
  const occurrence_start_at = occurrence?.isRecurring ? occurrence.startAt : null;
  const is_done = occurrence ? occurrence.status === "done" : record.status === "done";
  const subtasks_done = record.subtasks.filter((subtask) => subtask.done).length;

  async function handleAttach(): Promise<void> {
    if (is_attaching) {
      return;
    }
    setAttaching(true);
    setAttachmentError(null);
    try {
      const picked = await pick_schedule_file();
      if (!picked?.path) {
        return;
      }
      const result = await attach(record!.id, picked.path, picked.name);
      if (!result) {
        setAttachmentError("添加附件失败");
      }
    } catch (error) {
      setAttachmentError(error instanceof Error ? error.message : "添加附件失败");
    } finally {
      setAttaching(false);
    }
  }

  return (
    <Dialog open onOpenChange={(next) => !next && on_close()}>
      <DialogContent size="md">
        <DialogHeader
          title={record.title}
          description={[
            SCHEDULE_KIND_LABELS[record.kind],
            describeRepeat(record.repeatRule),
          ]
            .filter(Boolean)
            .join(" · ")}
        />
        <DialogBody>
          <div className="flex flex-col gap-3">
            <div className="flex flex-wrap items-center gap-2">
              <span
                className={cn(
                  "rounded-pill px-2 py-0.5 text-[11.5px]",
                  SCHEDULE_KIND_STYLES[record.kind].tag_class,
                )}
              >
                {SCHEDULE_KIND_LABELS[record.kind]}
              </span>
              {record.kind === "todo" ? (
                <span
                  className={cn(
                    "rounded-pill px-2 py-0.5 text-[11.5px]",
                    occurrence?.status === "overdue"
                      ? "bg-danger-soft text-danger"
                      : is_done
                        ? "bg-accent-soft text-accent"
                        : "bg-hover text-fg-soft",
                  )}
                >
                  {occurrence?.status === "overdue" ? "已逾期" : is_done ? "已完成" : "未完成"}
                </span>
              ) : null}
              {occurrence ? (
                <span className="text-[12.5px] text-muted">
                  {describeTimeOfSpan(occurrence.startAt, occurrence.endAt)}
                </span>
              ) : record.startAt !== null ? (
                <span className="text-[12.5px] text-muted">
                  {describeTimeOfSpan(record.startAt, record.endAt)}
                </span>
              ) : null}
            </div>

            {record.trigger ? <InfoRow label="触发时间">{describeTrigger(record.trigger)}</InfoRow> : null}
            {record.repeatRule ? (
              <InfoRow label="重复">{describeRepeat(record.repeatRule)}</InfoRow>
            ) : null}
            {record.reminderMethods.length > 0 ? (
              <InfoRow label="提醒方式">
                {record.reminderMethods.map((method) => REMINDER_METHOD_LABELS[method]).join("、")}
              </InfoRow>
            ) : null}
            {record.extraReminder ? (
              <InfoRow label="附加提醒">
                <span className="inline-flex items-center gap-1 text-[#a86a1c]">
                  <Bell size={12} />
                  {describeExtraReminder(record.extraReminder)}
                </span>
              </InfoRow>
            ) : null}
            {record.detail ? (
              <InfoRow label="详情">
                <span className="whitespace-pre-wrap">{record.detail}</span>
              </InfoRow>
            ) : null}

            {record.kind === "todo" ? (
              <div className="flex items-center gap-3 text-[13px]">
                <span className="w-16 shrink-0 text-muted">状态</span>
                <Button
                  size="sm"
                  variant={is_done ? "secondary" : "primary"}
                  onClick={() =>
                    void toggleStatus(
                      record.id,
                      is_done ? "open" : "done",
                      occurrence_start_at,
                    )
                  }
                >
                  {is_recurring
                    ? is_done
                      ? "取消本次完成"
                      : "完成本次"
                    : is_done
                      ? "标记未完成"
                      : "标记完成"}
                </Button>
              </div>
            ) : null}

            {record.subtasks.length > 0 ? (
              <div className="rounded-control bg-hover p-3">
                <p className="text-[13px] font-medium text-fg-soft">
                  子任务 {subtasks_done}/{record.subtasks.length}
                </p>
                <div className="mt-1.5 flex flex-col gap-0.5">
                  {record.subtasks.map((subtask) => (
                    <label
                      key={subtask.id}
                      className={cn(
                        "group flex cursor-pointer items-start gap-2.5 rounded-control px-2 py-2",
                        "transition-colors duration-[var(--duration-instant)] hover:bg-surface/70",
                        "touch:min-h-11 fine:active:bg-surface/80",
                      )}
                    >
                      {/* 原生 input 负责语义/键盘操作，视觉框跟随主题强调色 */}
                      <input
                        type="checkbox"
                        checked={subtask.done}
                        onChange={(event) =>
                          void toggleSubtask(record.id, subtask.id, event.target.checked)
                        }
                        className="peer sr-only"
                      />
                      <span
                        className={cn(
                          "mt-0.5 flex size-5 shrink-0 items-center justify-center rounded-[6px] border-[1.5px]",
                          "transition-[background-color,border-color,color] duration-[var(--duration-instant)]",
                          "peer-focus-visible:ring-2 peer-focus-visible:ring-accent/35 peer-focus-visible:ring-offset-2",
                          subtask.done
                            ? "border-accent bg-accent text-accent-fg"
                            : "border-line-strong bg-surface text-transparent group-hover:border-accent/60",
                        )}
                      >
                        {subtask.done ? <Check size={13} strokeWidth={2.75} /> : null}
                      </span>
                      <span className="min-w-0 flex-1">
                        <span
                          className={cn(
                            "block break-words text-[13.5px] leading-5",
                            subtask.done ? "text-muted line-through" : "text-fg",
                          )}
                        >
                          {subtask.title}
                        </span>
                        {subtask.note ? (
                          <span className="mt-0.5 block break-words text-[12px] leading-4 text-muted">
                            {subtask.note}
                          </span>
                        ) : null}
                      </span>
                    </label>
                  ))}
                </div>
              </div>
            ) : null}

            <div className="rounded-control bg-hover p-3">
              <div className="flex items-center gap-2">
                <p className="min-w-0 flex-1 text-[13px] text-fg-soft">
                  附件（{record.attachments.length}）
                </p>
                <Button
                  size="sm"
                  variant="ghost"
                  disabled={is_attaching}
                  onClick={() => void handleAttach()}
                >
                  <Paperclip size={13} />
                  添加附件
                </Button>
              </div>
              {record.attachments.length > 0 ? (
                <div className="mt-2 flex flex-col gap-1">
                  {record.attachments.map((attachment) => (
                    <div key={attachment.id} className="flex items-center gap-2">
                      <button
                        type="button"
                        onClick={() => {
                          void openScheduleAttachment(record.id, attachment.id).catch((error) => {
                            pushToast(
                              error instanceof Error ? error.message : "打开附件失败",
                              "error",
                            );
                          });
                        }}
                        className="inline-flex min-w-0 flex-1 touch:min-h-11 items-center gap-1.5 text-left text-[13px] text-accent"
                      >
                        <ExternalLink size={12} className="shrink-0" />
                        <span className="truncate">{attachment.name}</span>
                      </button>
                      <span className="shrink-0 text-[11.5px] text-muted">
                        {Math.max(1, Math.round(attachment.size / 1024))} KB
                      </span>
                      <Button
                        size="sm"
                        variant="ghost"
                        aria-label={`删除附件 ${attachment.name}`}
                        onClick={() => void detach(record.id, attachment.id)}
                      >
                        <Trash2 size={13} />
                      </Button>
                    </div>
                  ))}
                </div>
              ) : (
                <p className="mt-1 flex items-start gap-1.5 text-[12px] leading-relaxed text-muted">
                  <ExternalLink size={12} className="mt-0.5 shrink-0" />
                  附件副本保存在应用数据目录，随日程删除一并清理。
                </p>
              )}
              {attachment_error ? (
                <p className="mt-1 text-[12px] text-danger">{attachment_error}</p>
              ) : null}
            </div>
          </div>
        </DialogBody>
        <DialogFooter>
          <Button
            variant="danger"
            className="mr-auto"
            onClick={() => {
              void remove(record.id).then((succeeded) => {
                if (succeeded) {
                  on_close();
                }
              });
            }}
          >
            删除
          </Button>
          <Button
            variant="secondary"
            onClick={() => {
              on_close();
              on_edit(record);
            }}
          >
            编辑
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

import { useMemo, useState } from "react";
import { Bell, ExternalLink, Pencil, Trash2 } from "lucide-react";
import { cn } from "@/shared/lib/cn";
import { Button } from "@/shared/ui/button";
import { Dialog, DialogBody, DialogContent, DialogFooter, DialogHeader } from "@/shared/ui/dialog";
import type { ScheduleOccurrence, ScheduleRecord } from "@/types/domain";
import { useScheduleStore } from "@/stores/schedule_store";
import { openScheduleAttachment, pick_schedule_file } from "@/api/schedule_api";
import {
  SCHEDULE_KIND_STYLES,
  describe_repeat,
  describe_time_of_span,
  describe_trigger,
  format_clock,
} from "./schedule_format";

export interface ScheduleDetailDialogProps {
  open: boolean;
  /** 打开详情的 occurrence；用于按次状态展示与切换。 */
  occurrence: ScheduleOccurrence | null;
  /** occurrence 对应的权威记录；找不到时弹窗提示已删除。 */
  record: ScheduleRecord | null;
  on_close: () => void;
  on_edit: (record: ScheduleRecord) => void;
}

export function ScheduleDetailDialog({
  open,
  occurrence,
  record,
  on_close,
  on_edit,
}: ScheduleDetailDialogProps) {
  const toggleStatus = useScheduleStore((state) => state.toggleStatus);
  const toggleSubtask = useScheduleStore((state) => state.toggleSubtask);
  const remove = useScheduleStore((state) => state.remove);
  const [attachment_error, setAttachmentError] = useState<string | null>(null);

  const style = useMemo(
    () => (record ? SCHEDULE_KIND_STYLES[record.kind] : null),
    [record],
  );

  if (open && !record) {
    return (
      <Dialog open={open} onOpenChange={(next) => (!next ? on_close() : undefined)}>
        <DialogContent size="sm">
          <DialogHeader title="日程不存在" description="这条日程可能已被删除。" />
          <DialogFooter>
            <Button variant="primary" onClick={on_close}>
              知道了
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    );
  }
  if (!record || !occurrence || !style) {
    return null;
  }

  const is_todo = record.kind === "todo";
  const is_done = occurrence.status === "done";
  const is_overdue = occurrence.status === "overdue";

  const handle_toggle_status = (): void => {
    if (!is_todo) {
      return;
    }
    if (occurrence.isRecurring) {
      void toggleStatus(record.id, is_done ? "open" : "done", occurrence.startAt);
      return;
    }
    void toggleStatus(record.id, is_done ? "open" : "done");
  };

  const handle_add_attachment = async (): Promise<void> => {
    const picked = await pick_schedule_file();
    if (!picked) {
      return;
    }
    setAttachmentError(null);
    try {
      await openScheduleAttachmentCall(record.id, picked);
    } catch {
      setAttachmentError("添加附件失败");
    }
  };

  return (
    <Dialog open={open} onOpenChange={(next) => (!next ? on_close() : undefined)}>
      <DialogContent size="md">
        <DialogHeader
          title={record.title}
          description={
            `${style.label}${occurrence.isRecurring ? " · " + describe_repeat(record.repeatRule) : ""}`
          }
        />
        <DialogBody>
          <div className="flex flex-wrap items-center gap-2">
            <span
              className={cn(
                "rounded-full border px-2.5 text-[11px] leading-5",
                style.tag_class,
              )}
            >
              {style.label}
            </span>
            {is_todo ? (
              <span
                className={cn(
                  "rounded-full border px-2.5 text-[11px] leading-5",
                  is_done
                    ? "border-line-strong bg-canvas text-fg"
                    : is_overdue
                      ? "border-danger/40 bg-bg text-danger"
                      : "border-line bg-canvas text-muted",
                )}
              >
                {is_done ? "已完成" : is_overdue ? "已逾期" : "未完成"}
              </span>
            ) : null}
            <span className="text-[12px] text-muted">
              {describe_time_of_span(occurrence)}
            </span>
          </div>

          {record.trigger ? (
            <InfoRow label="触发时间" value={describe_trigger(record.trigger)} />
          ) : null}
          {record.repeatRule ? (
            <InfoRow label="重复" value={describe_repeat(record.repeatRule)} />
          ) : null}
          {record.kind === "reminder" && record.reminderMethods.length > 0 ? (
            <InfoRow
              label="提醒方式"
              value={record.reminderMethods
                .map((method) => (method === "alarm" ? "闹钟" : "弹窗"))
                .join("、")}
            />
          ) : null}
          {occurrence.extraReminderTimes.length > 0 ? (
            <InfoRow
              label="附加提醒"
              value={occurrence.extraReminderTimes.map(format_clock).join("、")}
              icon={<Bell size={12} className="text-[#8a6a2f]" />}
            />
          ) : null}

          {is_todo ? (
            <div>
              <div className="mb-1.5 flex items-center justify-between">
                <span className="text-[12px] text-muted">
                  子任务 {occurrence.subtasksDone}/{occurrence.subtasksTotal}
                </span>
                <Button
                  variant={is_done ? "secondary" : "primary"}
                  size="sm"
                  onClick={handle_toggle_status}
                >
                  {is_done
                    ? occurrence.isRecurring
                      ? "取消本次完成"
                      : "标记未完成"
                    : occurrence.isRecurring
                      ? "完成本次"
                      : "标记完成"}
                </Button>
              </div>
              {record.subtasks.length > 0 ? (
                <div className="flex flex-col gap-1">
                  {record.subtasks.map((subtask) => (
                    <label
                      key={subtask.id}
                      // 触控环境整行都是热区，高度补到 44px。
                      className="flex cursor-pointer items-start gap-2 rounded-control px-1.5 py-1 text-[12.5px] hover:bg-hover touch:min-h-11 touch:items-center"
                    >
                      <input
                        type="checkbox"
                        className="mt-0.5"
                        checked={subtask.done}
                        onChange={(event) =>
                          toggleSubtask(record.id, subtask.id, event.target.checked)
                        }
                      />
                      <span className="min-w-0">
                        <span
                          className={cn(
                            "block truncate",
                            subtask.done ? "text-muted line-through" : "text-fg",
                          )}
                        >
                          {subtask.title}
                        </span>
                        {subtask.note ? (
                          <span className="block truncate text-[11px] text-muted">
                            {subtask.note}
                          </span>
                        ) : null}
                      </span>
                    </label>
                  ))}
                </div>
              ) : null}
            </div>
          ) : null}

          {record.detail ? (
            <InfoRow label="详情" value={record.detail} multiline />
          ) : null}

          <div>
            <div className="mb-1.5 flex items-center justify-between">
              <span className="text-[12px] text-muted">
                附件 {record.attachments.length > 0 ? `(${record.attachments.length})` : ""}
              </span>
              <Button variant="ghost" size="sm" onClick={() => void handle_add_attachment()}>
                添加附件
              </Button>
            </div>
            {record.attachments.length > 0 ? (
              <div className="flex flex-col gap-1">
                {record.attachments.map((attachment) => (
                  <div
                    key={attachment.id}
                    className="flex items-center gap-2 rounded-control px-1.5 py-1 text-[12.5px] hover:bg-hover"
                  >
                    <button
                      type="button"
                      className="min-w-0 flex-1 truncate text-left text-fg hover:underline"
                      onClick={() => {
                        void openScheduleAttachment(record.id, attachment.id);
                      }}
                    >
                      {attachment.name}
                    </button>
                    <span className="shrink-0 text-[10.5px] text-muted">
                      {(attachment.size / 1024).toFixed(0)} KB
                    </span>
                    <Button
                      variant="ghost"
                      size="sm"
                      aria-label={`删除附件 ${attachment.name}`}
                      onClick={() => {
                        void removeAttachmentCall(record.id, attachment.id);
                      }}
                    >
                      <Trash2 size={13} />
                    </Button>
                  </div>
                ))}
              </div>
            ) : (
              <p className="px-1.5 text-[11px] text-muted/80">
                <ExternalLink size={10} className="mr-1 inline" />
                附件副本保存在应用数据目录，随日程删除一并清理。
              </p>
            )}
            {attachment_error ? (
              <p className="px-1.5 text-[11px] text-danger">{attachment_error}</p>
            ) : null}
          </div>
        </DialogBody>
        <DialogFooter>
          <Button
            variant="ghost"
            onClick={() => {
              void removeAndClose(record.id);
            }}
            className="text-danger hover:text-danger"
          >
            <Trash2 size={14} />
            删除
          </Button>
          <Button
            variant="secondary"
            onClick={() => {
              on_close();
              on_edit(record);
            }}
          >
            <Pencil size={14} />
            编辑
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );

  async function removeAndClose(schedule_id: string): Promise<void> {
    const removed = await remove(schedule_id);
    if (removed) {
      on_close();
    }
  }

  async function removeAttachmentCall(
    schedule_id: string,
    attachment_id: string,
  ): Promise<void> {
    // store.detach 内部已刷新并弹错误提示。
    await useScheduleStore.getState().detach(schedule_id, attachment_id);
  }

  async function openScheduleAttachmentCall(
    schedule_id: string,
    picked: { name: string; path: string | null },
  ): Promise<void> {
    await useScheduleStore.getState().attach(schedule_id, picked.path ?? "", picked.name);
  }
}

function InfoRow({
  label,
  value,
  icon,
  multiline = false,
}: {
  label: string;
  value: string;
  icon?: React.ReactNode;
  multiline?: boolean;
}) {
  return (
    <div className="flex items-start gap-2 px-1.5">
      <span className="w-16 shrink-0 pt-0.5 text-[12px] text-muted">{label}</span>
      <span
        className={cn(
          "min-w-0 flex-1 text-[12.5px] text-fg",
          multiline ? "whitespace-pre-wrap break-words" : "break-words",
        )}
      >
        {icon}
        {value}
      </span>
    </div>
  );
}

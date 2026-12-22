import { useEffect, useState } from "react";
import {
  Brain,
  CalendarPlus,
  Check,
  ExternalLink,
  Pencil,
  Plus,
  Trash2,
} from "lucide-react";
import type {
  ConversationNode,
  MemoryCategory,
  MemoryRecord,
  ScheduleKind,
  ScheduleRecord,
  ToolCallView,
} from "@/types/domain";
import { cn } from "@/shared/lib/cn";
import { deleteMemory, getMemory, setMemoryStatus, updateMemory } from "@/api/memory_api";
import {
  deleteSchedule,
  getSchedule,
  setScheduleStatus,
  updateSchedule,
} from "@/api/schedule_api";
import { useAppStore } from "@/stores/app_store";
import { Button } from "@/ui/primitives/button";
import { TextArea } from "@/ui/primitives/input";
import { Alert } from "@/ui/primitives/alert";
import {
  Dialog,
  DialogBody,
  DialogContent,
  DialogFooter,
  DialogHeader,
} from "@/ui/primitives/dialog";

/** 「也加进日程 / 也记进长期记忆」把预设提示词填进输入框时用的窗口事件。 */
export const COMPOSE_DRAFT_EVENT = "ai-bulter:compose-draft";

const COMPOSE_SCHEDULE_PROMPT =
  "把刚才聊到的安排也加进我的日程表，时间按我们说的来";
const COMPOSE_MEMORY_PROMPT = "把刚才聊到的这些也记进长期记忆，重要的才记";

const CATEGORY_LABEL: Record<MemoryCategory, string> = {
  profile: "个人资料",
  preference: "偏好",
  plan: "计划",
  procedure: "流程",
  fact: "事实",
  other: "其他",
};

const KIND_LABEL: Record<ScheduleKind, string> = {
  todo: "待办",
  reminder: "提醒",
  event: "事件",
};

interface SavedItem {
  id: string;
  kind: "memory" | "schedule";
  title: string;
  meta: string;
}

/**
 * 从本轮工具结果里找出新增的记忆与日程。
 *
 * 只认成功且结果里带 `event = ADD | RESTORE` 与 `id` 的调用；
 * 流式过程中工具结果还在变，由调用方在定稿后才算，避免卡片闪烁。
 */
export function collectSavedItems(tool_calls: ToolCallView[]): SavedItem[] {
  const items: SavedItem[] = [];
  const seen = new Set<string>();
  for (const tool_call of tool_calls) {
    if (tool_call.status !== "success" || !tool_call.resultPreview) {
      continue;
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(tool_call.resultPreview);
    } catch {
      continue;
    }
    if (!parsed || typeof parsed !== "object") {
      continue;
    }
    const record = parsed as Record<string, unknown>;
    const event = record.event;
    const id = record.id;
    if ((event !== "ADD" && event !== "RESTORE") || typeof id !== "string" || seen.has(id)) {
      continue;
    }
    if (tool_call.toolName === "add_memory") {
      seen.add(id);
      const content = typeof record.content === "string" ? record.content : "";
      const category = typeof record.category === "string" ? record.category : null;
      items.push({
        id,
        kind: "memory",
        title: content || "一条新记忆",
        meta: category ? `记忆 · ${CATEGORY_LABEL[category as MemoryCategory] ?? category}` : "记忆",
      });
      continue;
    }
    if (tool_call.toolName === "add_schedule") {
      seen.add(id);
      const title = typeof record.title === "string" ? record.title : "";
      const kind = typeof record.kind === "string" ? record.kind : null;
      const start_at = typeof record.startAt === "number" ? record.startAt : null;
      const kind_label = kind ? (KIND_LABEL[kind as ScheduleKind] ?? kind) : "";
      const time_label = start_at ? formatShortTime(start_at) : "";
      items.push({
        id,
        kind: "schedule",
        title: title || "未命名日程",
        meta: [kind_label, time_label].filter(Boolean).join(" · ") || "日程",
      });
    }
  }
  return items;
}

function formatShortTime(timestamp: number): string {
  const date = new Date(timestamp);
  const month = date.getMonth() + 1;
  const day = date.getDate();
  const hours = String(date.getHours()).padStart(2, "0");
  const minutes = String(date.getMinutes()).padStart(2, "0");
  return `${month}月${day}日 ${hours}:${minutes}`;
}

function requestComposeDraft(text: string): void {
  window.dispatchEvent(new CustomEvent<string>(COMPOSE_DRAFT_EVENT, { detail: text }));
}

export function SavedItemsCards({ items }: { items: SavedItem[] }) {
  const [open_item, setOpenItem] = useState<SavedItem | null>(null);
  const has_schedule = items.some((item) => item.kind === "schedule");
  const has_memory = items.some((item) => item.kind === "memory");

  return (
    <div className="flex w-full flex-col gap-1.5">
      {items.map((item) => (
        <button
          key={item.id}
          type="button"
          onClick={() => setOpenItem(item)}
          className={cn(
            "flex w-full min-w-0 touch:min-h-11 items-center gap-2 rounded-control bg-surface/80 px-3 py-2 text-left",
            "transition-colors hover:bg-surface",
          )}
        >
          {item.kind === "memory" ? (
            <Brain size={15} className="shrink-0 text-accent" />
          ) : (
            <CalendarPlus size={15} className="shrink-0 text-accent" />
          )}
          <span className="flex min-w-0 flex-1 flex-col">
            <span className="truncate text-[13.5px] text-fg">{item.title}</span>
            <span className="truncate text-[11.5px] text-muted">{item.meta}</span>
          </span>
          <ExternalLink size={13} className="shrink-0 text-muted" />
        </button>
      ))}

      {has_schedule ? null : (
        <button
          type="button"
          onClick={() => requestComposeDraft(COMPOSE_SCHEDULE_PROMPT)}
          className={cn(
            "flex w-full touch:min-h-11 items-center gap-2 rounded-control border border-dashed border-line-strong px-3 py-2 text-left",
            "transition-colors hover:border-accent hover:text-accent",
          )}
        >
          <Plus size={15} className="shrink-0" />
          <span className="flex min-w-0 flex-1 flex-col">
            <span className="text-[13.5px]">也加进日程</span>
            <span className="text-[11.5px] text-muted">把刚才的安排建成日程</span>
          </span>
        </button>
      )}
      {has_memory ? null : (
        <button
          type="button"
          onClick={() => requestComposeDraft(COMPOSE_MEMORY_PROMPT)}
          className={cn(
            "flex w-full touch:min-h-11 items-center gap-2 rounded-control border border-dashed border-line-strong px-3 py-2 text-left",
            "transition-colors hover:border-accent hover:text-accent",
          )}
        >
          <Plus size={15} className="shrink-0" />
          <span className="flex min-w-0 flex-1 flex-col">
            <span className="text-[13.5px]">也记进长期记忆</span>
            <span className="text-[11.5px] text-muted">把刚才的关键信息记下来</span>
          </span>
        </button>
      )}

      {open_item ? (
        <SavedItemDialog item={open_item} on_close={() => setOpenItem(null)} />
      ) : null}
    </div>
  );
}

function SavedItemDialog({ item, on_close }: { item: SavedItem; on_close: () => void }) {
  const pushToast = useAppStore((state) => state.pushToast);
  const [is_loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [memory, setMemory] = useState<MemoryRecord | null>(null);
  const [schedule, setSchedule] = useState<ScheduleRecord | null>(null);
  const [is_editing, setEditing] = useState(false);
  const [draft, setDraft] = useState("");
  const [is_saving, setSaving] = useState(false);
  const [is_delete_open, setDeleteOpen] = useState(false);
  const [is_deleting, setDeleting] = useState(false);

  useEffect(() => {
    let is_cancelled = false;
    void (async () => {
      try {
        if (item.kind === "memory") {
          const detail = await getMemory(item.id);
          if (!is_cancelled) {
            setMemory(detail.memory);
            setDraft(detail.memory.content);
          }
        } else {
          const record = await getSchedule(item.id);
          if (!is_cancelled) {
            setSchedule(record);
            setDraft(record.title);
          }
        }
      } catch (cause) {
        if (!is_cancelled) {
          setError(cause instanceof Error ? cause.message : "读取失败");
        }
      } finally {
        if (!is_cancelled) {
          setLoading(false);
        }
      }
    })();
    return () => {
      is_cancelled = true;
    };
  }, [item.id, item.kind]);

  async function handleSave(): Promise<void> {
    const content = draft.trim();
    if (!content || is_saving) {
      return;
    }
    setSaving(true);
    try {
      if (item.kind === "memory") {
        const updated = await updateMemory({ memoryId: item.id, content });
        setMemory(updated);
      } else {
        const current = schedule;
        if (!current) {
          return;
        }
        const updated = await updateSchedule(item.id, {
          kind: current.kind,
          title: content,
          detail: current.detail,
          startAt: current.startAt,
          endAt: current.endAt,
          trigger: current.trigger,
          repeatRule: current.repeatRule,
          reminderMethods: current.reminderMethods,
          subtasks: current.subtasks.map((subtask) => ({
            id: subtask.id,
            title: subtask.title,
            note: subtask.note,
            done: subtask.done,
          })),
          extraReminder: current.extraReminder,
        });
        setSchedule(updated);
      }
      setEditing(false);
      pushToast("已保存");
    } catch (cause) {
      pushToast(cause instanceof Error ? cause.message : "保存失败", "error");
    } finally {
      setSaving(false);
    }
  }

  async function handleToggleStatus(): Promise<void> {
    try {
      if (item.kind === "memory" && memory) {
        const next = memory.status === "active" ? "archived" : "active";
        setMemory(await setMemoryStatus(item.id, next));
        pushToast(next === "archived" ? "已归档" : "已恢复");
      } else if (schedule) {
        const next = schedule.status === "done" ? "open" : "done";
        setSchedule(
          await setScheduleStatus(
            item.id,
            next,
            schedule.repeatRule ? schedule.startAt : null,
          ),
        );
        pushToast(next === "done" ? "已标记完成" : "已恢复未完成");
      }
    } catch (cause) {
      pushToast(cause instanceof Error ? cause.message : "操作失败", "error");
    }
  }

  async function handleDelete(): Promise<void> {
    if (is_deleting) {
      return;
    }
    setDeleting(true);
    try {
      if (item.kind === "memory") {
        await deleteMemory(item.id);
      } else {
        await deleteSchedule(item.id);
      }
      setDeleteOpen(false);
      pushToast("已删除");
      on_close();
    } catch (cause) {
      pushToast(cause instanceof Error ? cause.message : "删除失败", "error");
    } finally {
      setDeleting(false);
    }
  }

  const title = item.kind === "memory" ? "记忆" : "日程";
  const description =
    item.kind === "memory" ? "AI 在本次对话中写入的记忆" : "AI 在本次对话中创建的日程";

  return (
    <>
    <Dialog open onOpenChange={(open) => !open && on_close()}>
      <DialogContent size="md">
        <DialogHeader title={title} description={description} />
        <DialogBody>
          {is_loading ? (
            <p className="py-4 text-center text-[13px] text-muted">读取中…</p>
          ) : error ? (
            <div className="flex flex-col gap-1.5">
              <p className="text-[13px] text-danger">{error}</p>
              <p className="text-[12.5px] text-muted">
                这条可能已经在记忆页或日程页被删除。
              </p>
            </div>
          ) : is_editing ? (
            <label className="flex flex-col gap-1.5">
              <span className="text-[13px] font-medium text-fg-soft">
                {item.kind === "memory" ? "内容" : "标题"}
              </span>
              <TextArea
                value={draft}
                rows={4}
                maxLength={item.kind === "memory" ? 2000 : 200}
                onChange={(event) => setDraft(event.target.value)}
              />
            </label>
          ) : memory ? (
            <div className="flex flex-col gap-3">
              <p className="whitespace-pre-wrap break-words rounded-control bg-hover px-3 py-2.5 text-[14px] leading-relaxed text-fg">
                {memory.content}
              </p>
              <dl className="grid grid-cols-[auto_minmax(0,1fr)] gap-x-3 gap-y-1 text-[13px]">
                <dt className="text-muted">分类</dt>
                <dd className="text-fg">{CATEGORY_LABEL[memory.category] ?? memory.category}</dd>
                <dt className="text-muted">状态</dt>
                <dd className="text-fg">{memory.status === "active" ? "活跃" : "归档"}</dd>
              </dl>
            </div>
          ) : schedule ? (
            <div className="flex flex-col gap-3">
              <p className="whitespace-pre-wrap break-words rounded-control bg-hover px-3 py-2.5 text-[14px] leading-relaxed text-fg">
                {schedule.title}
              </p>
              <dl className="grid grid-cols-[auto_minmax(0,1fr)] gap-x-3 gap-y-1 text-[13px]">
                <dt className="text-muted">类型</dt>
                <dd className="text-fg">{KIND_LABEL[schedule.kind] ?? schedule.kind}</dd>
                <dt className="text-muted">时间</dt>
                <dd className="text-fg">
                  {schedule.startAt
                    ? `${formatShortTime(schedule.startAt)}${
                        schedule.endAt ? ` ~ ${formatShortTime(schedule.endAt)}` : " 起"
                      }`
                    : "未设置"}
                </dd>
                <dt className="text-muted">状态</dt>
                <dd className="text-fg">{schedule.status === "done" ? "已完成" : "未完成"}</dd>
                {schedule.detail ? (
                  <>
                    <dt className="text-muted">备注</dt>
                    <dd className="whitespace-pre-wrap break-words text-fg">{schedule.detail}</dd>
                  </>
                ) : null}
              </dl>
            </div>
          ) : null}
        </DialogBody>
        <DialogFooter>
          {error ? (
            <Button variant="ghost" onClick={on_close}>
              关闭
            </Button>
          ) : is_editing ? (
            <>
              <Button variant="ghost" onClick={() => setEditing(false)}>
                取消
              </Button>
              <Button variant="primary" disabled={!draft.trim() || is_saving} onClick={() => void handleSave()}>
                {is_saving ? "保存中…" : "保存"}
              </Button>
            </>
          ) : (
            <>
              <Button variant="danger" className="mr-auto" onClick={() => setDeleteOpen(true)}>
                <Trash2 size={14} />
                删除
              </Button>
              <Button variant="secondary" onClick={() => void handleToggleStatus()}>
                {item.kind === "memory" ? (
                  memory?.status === "archived" ? (
                    "恢复"
                  ) : (
                    "归档"
                  )
                ) : schedule?.status === "done" ? (
                  "恢复未完成"
                ) : (
                  <>
                    <Check size={14} />
                    标记完成
                  </>
                )}
              </Button>
              <Button variant="primary" onClick={() => setEditing(true)}>
                <Pencil size={14} />
                编辑
              </Button>
            </>
          )}
        </DialogFooter>
      </DialogContent>
    </Dialog>
    <Alert
      open={is_delete_open}
      onOpenChange={(open) => !open && !is_deleting && setDeleteOpen(false)}
      title={`删除${item.kind === "memory" ? "记忆" : "日程"}`}
      description={`永久删除这条${item.kind === "memory" ? "记忆" : "日程"}？此操作不可恢复。`}
      actions={[
        {
          label: "取消",
          variant: "cancel",
          disabled: is_deleting,
          onClick: () => setDeleteOpen(false),
        },
        {
          label: is_deleting ? "删除中…" : "删除",
          variant: "destructive",
          disabled: is_deleting,
          onClick: () => void handleDelete(),
        },
      ]}
    />
    </>
  );
}

/** 节点是否已经定稿：只有定稿后才把本轮新增的记忆/日程渲染成卡片。 */
export function isNodeSettled(node: ConversationNode): boolean {
  return node.status !== "streaming";
}

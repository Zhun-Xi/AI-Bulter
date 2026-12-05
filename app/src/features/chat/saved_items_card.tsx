/**
 * 对话内「本次新增的记忆 / 日程」卡片。
 *
 * 数据来源：助手节点的 `toolCalls` 里 `add_memory` / `add_schedule` 的 `resultPreview`
 * （JSON 字符串，含 id、内容摘要、分类/时间标签）。前端解析出 id 后按需拉详情。
 *
 * 交互：
 * - 点卡片 → 弹窗展示完整内容，可直接编辑、删除（复用记忆/日程的既有命令与二次确认）。
 * - 本轮只写了记忆没写日程（或反之）→ 多渲染一张快捷卡片，点一下把预设提示词填进输入框。
 */

import { useEffect, useState } from "react";
import { Brain, CalendarPlus, Check, ExternalLink, Pencil, Plus, Trash2 } from "lucide-react";
import { getMemory, updateMemory, deleteMemory, setMemoryStatus } from "@/api/memory_api";
import { getSchedule, updateSchedule, deleteSchedule, setScheduleStatus } from "@/api/schedule_api";
import type { MemoryCategory, MemoryDetail, MemoryStatus, ScheduleKind, ScheduleRecord } from "@/types/domain";
import { readErrorMessage, useAppStore } from "@/stores/app_store";
import { cn } from "@/shared/lib/cn";
import { Button } from "@/shared/ui/button";
import { TextArea } from "@/shared/ui/text_area";
import {
  Dialog,
  DialogBody,
  DialogContent,
  DialogFooter,
  DialogHeader,
} from "@/shared/ui/dialog";

/** 快捷卡片点击后填入输入框的提示词。 */
export const COMPOSE_SCHEDULE_PROMPT =
  "把刚才聊到的安排也加进我的日程表，时间按我们说的来";
export const COMPOSE_MEMORY_PROMPT =
  "把刚才聊到的这些也记进长期记忆，重要的才记";

/** 由前端派发，chat_composer 监听后把文本填进输入框。 */
export const COMPOSE_DRAFT_EVENT = "ai-bulter:compose-draft";

export interface SavedItem {
  id: string;
  kind: "memory" | "schedule";
  /** 卡片主文案（记忆内容 / 日程标题）。 */
  title: string;
  /** 次要信息（分类 / 时间）。 */
  meta: string;
}

const MEMORY_CATEGORY_LABELS: Record<MemoryCategory, string> = {
  profile: "个人资料",
  preference: "偏好",
  plan: "计划",
  procedure: "流程",
  fact: "事实",
  other: "其他",
};

const SCHEDULE_KIND_LABELS: Record<ScheduleKind, string> = {
  todo: "待办",
  reminder: "提醒",
  event: "事件",
};

function parseJsonObject(raw: string | null | undefined): Record<string, unknown> | null {
  if (!raw) {
    return null;
  }
  try {
    const value = JSON.parse(raw);
    return value && typeof value === "object" && !Array.isArray(value)
      ? (value as Record<string, unknown>)
      : null;
  } catch {
    return null;
  }
}

function readString(record: Record<string, unknown> | null, key: string): string | null {
  const value = record?.[key];
  return typeof value === "string" && value.trim() ? value : null;
}

/**
 * 从一次工具调用里识别「新增」结果。
 *
 * 只认 `add_memory` / `add_schedule` 且 `event` 为 `ADD` 或 `RESTORE`；
 * `NONE`（内容已存在）与失败/拒绝都不生成卡片。
 */
export function extractSavedItem(tool_call: {
  toolName: string;
  status: string;
  resultPreview: string | null;
}): SavedItem | null {
  if (tool_call.status !== "success") {
    return null;
  }
  const result = parseJsonObject(tool_call.resultPreview);
  if (!result) {
    return null;
  }
  const event = readString(result, "event");
  if (event !== "ADD" && event !== "RESTORE") {
    return null;
  }
  const id = readString(result, "id");
  if (!id) {
    return null;
  }

  if (tool_call.toolName === "add_memory") {
    const content = readString(result, "content");
    if (!content) {
      return null;
    }
    const category = readString(result, "categoryLabel");
    return {
      id,
      kind: "memory",
      title: content,
      meta: category ? `记忆 · ${category}` : "记忆",
    };
  }

  if (tool_call.toolName === "add_schedule") {
    const title = readString(result, "title");
    const kind_label = readString(result, "kindLabel") ?? "日程";
    const time_label = readString(result, "timeLabel");
    return {
      id,
      kind: "schedule",
      title: title ?? "未命名日程",
      meta: time_label ? `${kind_label} · ${time_label}` : kind_label,
    };
  }

  return null;
}

/** 汇总一个节点里所有新增项，保序去重。 */
export function collectSavedItems(
  tool_calls: { toolName: string; status: string; resultPreview: string | null }[],
): SavedItem[] {
  const seen = new Set<string>();
  const items: SavedItem[] = [];
  for (const call of tool_calls) {
    const item = extractSavedItem(call);
    if (!item || seen.has(item.id)) {
      continue;
    }
    seen.add(item.id);
    items.push(item);
  }
  return items;
}

/** 点击快捷卡片：把提示词填进输入框并聚焦。 */
function composeDraft(text: string): void {
  window.dispatchEvent(new CustomEvent(COMPOSE_DRAFT_EVENT, { detail: text }));
}

/** 本轮新增项卡片组。 */
export function SavedItemsCards({ items }: { items: SavedItem[] }) {
  const [detail, setDetail] = useState<SavedItem | null>(null);
  if (items.length === 0) {
    return null;
  }
  const has_memory = items.some((item) => item.kind === "memory");
  const has_schedule = items.some((item) => item.kind === "schedule");

  return (
    <div className="flex flex-col gap-1.5">
      {items.map((item) => (
        <button
          key={item.id}
          type="button"
          onClick={() => setDetail(item)}
          className={cn(
            "flex w-full min-w-0 items-start gap-2 rounded-control border border-line bg-bg px-2.5 py-2 text-left",
            "transition-colors hover:border-line-strong hover:bg-canvas",
          )}
        >
          <span className="mt-0.5 shrink-0 text-accent">
            {item.kind === "memory" ? <Brain size={13} /> : <CalendarPlus size={13} />}
          </span>
          <span className="min-w-0 flex-1">
            <span className="block truncate text-[12.5px] text-fg">{item.title}</span>
            <span className="mt-0.5 block truncate text-[11px] text-muted">{item.meta}</span>
          </span>
          <ExternalLink size={12} className="mt-0.5 shrink-0 text-muted" />
        </button>
      ))}

      {!has_schedule ? (
        <QuickCard
          icon={<CalendarPlus size={13} />}
          label="也加进日程"
          hint="把刚才的安排建成日程"
          onClick={() => composeDraft(COMPOSE_SCHEDULE_PROMPT)}
        />
      ) : null}
      {!has_memory ? (
        <QuickCard
          icon={<Brain size={13} />}
          label="也记进长期记忆"
          hint="把刚才的关键信息记下来"
          onClick={() => composeDraft(COMPOSE_MEMORY_PROMPT)}
        />
      ) : null}

      {detail ? (
        <SavedItemDialog item={detail} onClose={() => setDetail(null)} />
      ) : null}
    </div>
  );
}

function QuickCard({
  icon,
  label,
  hint,
  onClick,
}: {
  icon: React.ReactNode;
  label: string;
  hint: string;
  onClick: () => void;
}) {
  return (
    <button
      type="button"
      onClick={onClick}
      className={cn(
        "flex w-full min-w-0 items-center gap-2 rounded-control border border-dashed border-line px-2.5 py-2 text-left",
        "text-[12px] text-muted transition-colors hover:border-accent/40 hover:text-accent-fg",
      )}
    >
      <span className="shrink-0">{icon}</span>
      <span className="min-w-0 flex-1 truncate">
        {label}
        <span className="ml-1.5 text-[11px] text-muted">{hint}</span>
      </span>
      <Plus size={12} className="shrink-0" />
    </button>
  );
}

/** 详情弹窗：查看完整内容，可直接编辑 / 归档 / 删除。 */
function SavedItemDialog({ item, onClose }: { item: SavedItem; onClose: () => void }) {
  const pushToast = useAppStore((state) => state.pushToast);
  const [memory, setMemory] = useState<MemoryDetail | null>(null);
  const [schedule, setSchedule] = useState<ScheduleRecord | null>(null);
  const [is_loading, setLoading] = useState(true);
  const [load_error, setLoadError] = useState<string | null>(null);
  const [is_editing, setEditing] = useState(false);
  const [edit_text, setEditText] = useState("");
  const [is_saving, setSaving] = useState(false);
  const [missing, setMissing] = useState(false);

  useEffect(() => {
    let cancelled = false;
    async function load(): Promise<void> {
      setLoading(true);
      setLoadError(null);
      try {
        if (item.kind === "memory") {
          const detail = await getMemory(item.id);
          if (!cancelled) {
            setMemory(detail);
            setEditText(detail.memory.content);
          }
        } else {
          const record = await getSchedule(item.id);
          if (!cancelled) {
            setSchedule(record);
            setEditText(record.title);
          }
        }
      } catch (error) {
        if (!cancelled) {
          // 条目已被删除是最常见的失败原因；显式告知，避免用户以为页面坏了。
          setMissing(true);
          setLoadError(readErrorMessage(error, "读取详情失败"));
        }
      } finally {
        if (!cancelled) {
          setLoading(false);
        }
      }
    }
    void load();
    return () => {
      cancelled = true;
    };
  }, [item.id, item.kind]);

  async function handleSave(): Promise<void> {
    const text = edit_text.trim();
    if (!text || is_saving) {
      return;
    }
    setSaving(true);
    try {
      if (item.kind === "memory" && memory) {
        const updated = await updateMemory({ memoryId: item.id, content: text });
        setMemory({ ...memory, memory: updated });
      } else if (item.kind === "schedule" && schedule) {
        const updated = await updateSchedule(item.id, {
          kind: schedule.kind,
          title: text,
          detail: schedule.detail,
          startAt: schedule.startAt,
          endAt: schedule.endAt,
          trigger: schedule.trigger,
          repeatRule: schedule.repeatRule,
          reminderMethods: schedule.reminderMethods,
          subtasks: schedule.subtasks,
          extraReminder: schedule.extraReminder,
        });
        setSchedule(updated);
      }
      setEditing(false);
      pushToast("已保存");
    } catch (error) {
      pushToast(readErrorMessage(error, "保存失败"), "error");
    } finally {
      setSaving(false);
    }
  }

  async function handleToggleArchive(): Promise<void> {
    if (item.kind !== "memory" || !memory || is_saving) {
      return;
    }
    const next: MemoryStatus = memory.memory.status === "active" ? "archived" : "active";
    setSaving(true);
    try {
      const updated = await setMemoryStatus(item.id, next);
      setMemory({ ...memory, memory: updated });
      pushToast(next === "archived" ? "已归档" : "已恢复");
    } catch (error) {
      pushToast(readErrorMessage(error, "更新状态失败"), "error");
    } finally {
      setSaving(false);
    }
  }

  async function handleToggleDone(): Promise<void> {
    if (item.kind !== "schedule" || !schedule || is_saving) {
      return;
    }
    const next = schedule.status === "done" ? "open" : "done";
    setSaving(true);
    try {
      await setScheduleStatus(item.id, next);
      setSchedule({ ...schedule, status: next });
      pushToast(next === "done" ? "已标记完成" : "已恢复未完成");
    } catch (error) {
      pushToast(readErrorMessage(error, "更新状态失败"), "error");
    } finally {
      setSaving(false);
    }
  }

  async function handleDelete(): Promise<void> {
    if (is_saving) {
      return;
    }
    const label = item.kind === "memory" ? "记忆" : "日程";
    if (!window.confirm(`永久删除这条${label}？此操作不可恢复。`)) {
      return;
    }
    setSaving(true);
    try {
      if (item.kind === "memory") {
        await deleteMemory(item.id);
      } else {
        await deleteSchedule(item.id);
      }
      pushToast(`已删除`);
      onClose();
    } catch (error) {
      pushToast(readErrorMessage(error, "删除失败"), "error");
    } finally {
      setSaving(false);
    }
  }

  return (
    <Dialog open onOpenChange={(open) => !open && onClose()}>
      <DialogContent>
        <DialogHeader
          title={item.kind === "memory" ? "记忆" : "日程"}
          description={
            item.kind === "memory"
              ? "AI 在本次对话中写入的记忆"
              : "AI 在本次对话中创建的日程"
          }
        />
        <DialogBody>
          {is_loading ? (
            <p className="text-[12.5px] text-muted">读取中…</p>
          ) : load_error ? (
            <div className="flex flex-col gap-2">
              <p className="break-words text-[12.5px] text-danger">{load_error}</p>
              {missing ? (
                <p className="text-[12px] text-muted">
                  这条可能已经在记忆页或日程页被删除。
                </p>
              ) : null}
            </div>
          ) : (
            <div className="flex flex-col gap-3">
              {is_editing ? (
                <div className="flex flex-col gap-1.5">
                  <label className="text-[12px] text-muted">
                    {item.kind === "memory" ? "内容" : "标题"}
                  </label>
                  <TextArea
                    value={edit_text}
                    aria-label={item.kind === "memory" ? "记忆内容" : "日程标题"}
                    maxLength={item.kind === "memory" ? 2000 : 200}
                    onChange={(event) => setEditText(event.target.value)}
                    disabled={is_saving}
                  />
                </div>
              ) : (
                <div className="rounded-card bg-canvas p-3">
                  <p className="whitespace-pre-wrap break-words text-[12.5px] leading-relaxed text-fg">
                    {item.kind === "memory"
                      ? memory?.memory.content
                      : schedule?.title}
                  </p>
                </div>
              )}

              {item.kind === "memory" && memory ? (
                <dl className="flex flex-col gap-1.5 text-[12px]">
                  <Row label="分类" value={MEMORY_CATEGORY_LABELS[memory.memory.category]} />
                  <Row label="状态" value={memory.memory.status === "active" ? "活跃" : "归档"} />
                </dl>
              ) : null}

              {item.kind === "schedule" && schedule ? (
                <dl className="flex flex-col gap-1.5 text-[12px]">
                  <Row label="类型" value={SCHEDULE_KIND_LABELS[schedule.kind]} />
                  <Row
                    label="时间"
                    value={
                      schedule.startAt
                        ? `${formatMs(schedule.startAt)}${
                            schedule.endAt ? ` ~ ${formatMs(schedule.endAt)}` : " 起"
                          }`
                        : "未设置"
                    }
                  />
                  <Row label="状态" value={schedule.status === "done" ? "已完成" : "未完成"} />
                  {schedule.detail ? <Row label="备注" value={schedule.detail} /> : null}
                </dl>
              ) : null}
            </div>
          )}
        </DialogBody>
        <DialogFooter>
          {load_error ? (
            <Button variant="secondary" className="max-md:min-h-11" onClick={onClose}>
              关闭
            </Button>
          ) : is_editing ? (
            <>
              <Button
                variant="secondary"
                className="max-md:min-h-11"
                disabled={is_saving}
                onClick={() => {
                  setEditing(false);
                  setEditText(
                    item.kind === "memory"
                      ? memory?.memory.content ?? ""
                      : schedule?.title ?? "",
                  );
                }}
              >
                取消
              </Button>
              <Button
                variant="primary"
                className="max-md:min-h-11"
                disabled={is_saving || !edit_text.trim()}
                onClick={() => void handleSave()}
              >
                {is_saving ? "保存中…" : "保存"}
              </Button>
            </>
          ) : (
            <>
              <Button
                variant="danger"
                className="max-md:min-h-11"
                disabled={is_saving}
                onClick={() => void handleDelete()}
              >
                <Trash2 size={13} />
                删除
              </Button>
              <Button
                variant="secondary"
                className="max-md:min-h-11"
                disabled={is_saving}
                onClick={() =>
                  item.kind === "memory"
                    ? void handleToggleArchive()
                    : void handleToggleDone()
                }
              >
                <Check size={13} />
                {item.kind === "memory"
                  ? memory?.memory.status === "active"
                    ? "归档"
                    : "恢复"
                  : schedule?.status === "done"
                    ? "恢复未完成"
                    : "标记完成"}
              </Button>
              <Button
                variant="primary"
                className="max-md:min-h-11"
                disabled={is_saving}
                onClick={() => setEditing(true)}
              >
                <Pencil size={13} />
                编辑
              </Button>
            </>
          )}
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

function Row({ label, value }: { label: string; value: string }) {
  return (
    <div className="flex min-w-0 items-start justify-between gap-3">
      <dt className="shrink-0 text-muted">{label}</dt>
      <dd className="min-w-0 break-words text-right text-fg">{value}</dd>
    </div>
  );
}

function formatMs(ms: number): string {
  const date = new Date(ms);
  const pad = (value: number): string => String(value).padStart(2, "0");
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(
    date.getHours(),
  )}:${pad(date.getMinutes())}`;
}

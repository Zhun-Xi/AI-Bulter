import { useEffect, useState } from "react";
import { Brain, CalendarDays, Check, Circle, ExternalLink } from "lucide-react";
import type { MemoryCategory, MemoryRecord, ScheduleRecord } from "@/types/domain";
import { getMemory } from "@/api/memory_api";
import { getSchedule, setScheduleStatus } from "@/api/schedule_api";
import { cn } from "@/shared/lib/cn";
import {
  describeTimeOfSpan,
  describeTrigger,
  SCHEDULE_KIND_LABELS,
  SCHEDULE_KIND_STYLES,
} from "@/features/schedule/schedule_format";
import { useAppStore } from "@/stores/app_store";
import { Skeleton } from "@/ui/primitives/feedback";
import {
  Dialog,
  DialogBody,
  DialogContent,
  DialogFooter,
  DialogHeader,
} from "@/ui/primitives/dialog";
import { Button } from "@/ui/primitives/button";
import { AnimatedBubble } from "./animated_bubble";
import { MESSAGE_CARD_RECIPES, MESSAGE_CARD_ROW_CLASS } from "./message_card_style";

const MEMORY_CATEGORY_LABEL: Record<MemoryCategory, string> = {
  profile: "个人资料",
  preference: "偏好",
  plan: "计划",
  procedure: "流程",
  fact: "事实",
  other: "其他",
};

export interface FeatureCardBlockProps {
  card_type: string;
  title?: string | null;
  item_ids: string[];
}

/**
 * AI 定义的功能卡片消息块：根据 AI 传入的 `itemIds` 加载对应待办/日程或记忆并独立渲染。
 */
export function FeatureCardBlock({ card_type, title, item_ids }: FeatureCardBlockProps) {
  if (card_type === "memory") {
    return <MemoryFeatureCard title={title} item_ids={item_ids} />;
  }
  return <ScheduleFeatureCard title={title} item_ids={item_ids} />;
}

function ScheduleFeatureCard({
  title,
  item_ids,
}: {
  title?: string | null;
  item_ids: string[];
}) {
  const pushToast = useAppStore((state) => state.pushToast);
  const [records, setRecords] = useState<ScheduleRecord[]>([]);
  const [is_loading, setLoading] = useState(true);
  const [toggling_id, setTogglingId] = useState<string | null>(null);
  const [detail_record, setDetailRecord] = useState<ScheduleRecord | null>(null);

  const ids_key = item_ids.join(",");

  useEffect(() => {
    let cancelled = false;
    setLoading(true);
    void (async () => {
      const loaded = await Promise.all(
        item_ids.map(async (id) => {
          try {
            return await getSchedule(id);
          } catch {
            return null;
          }
        }),
      );
      if (!cancelled) {
        setRecords(loaded.filter((item): item is ScheduleRecord => item !== null));
        setLoading(false);
      }
    })();
    return () => {
      cancelled = true;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [ids_key]);

  async function handleToggleTodo(record: ScheduleRecord): Promise<void> {
    if (record.kind !== "todo" || toggling_id) {
      return;
    }
    const next_status = record.status === "done" ? "open" : "done";
    setTogglingId(record.id);
    try {
      const updated = await setScheduleStatus(
        record.id,
        next_status,
        record.repeatRule ? record.startAt : null,
      );
      setRecords((prev) => prev.map((item) => (item.id === updated.id ? updated : item)));
      pushToast(next_status === "done" ? "已标记完成" : "已恢复未完成");
    } catch (error) {
      pushToast(error instanceof Error ? error.message : "更新待办状态失败", "error");
    } finally {
      setTogglingId(null);
    }
  }

  return (
    <AnimatedBubble
      full_width
      align="start"
      animate={is_loading}
      clip_radius={MESSAGE_CARD_RECIPES.feature.clip_radius}
      className={MESSAGE_CARD_RECIPES.feature.shell_class}
      inner_class_name={MESSAGE_CARD_RECIPES.feature.inner_class}
    >
      <div className="mb-2 flex items-center gap-1.5 text-[12.5px] font-medium text-fg-soft">
        <CalendarDays size={14} className="shrink-0 text-accent" />
        <span className="truncate">{title || "待办与日程"}</span>
        {!is_loading ? (
          <span className="ml-auto shrink-0 text-[11.5px] text-muted">{records.length} 项</span>
        ) : null}
      </div>

      {is_loading ? (
        <div className="flex flex-col gap-2 py-1">
          <Skeleton className="h-9 w-full rounded-control" />
          <Skeleton className="h-9 w-5/6 rounded-control" delay_ms={80} />
        </div>
      ) : records.length === 0 ? (
        <p className="py-1.5 text-[13px] text-muted">相关日程已不存在或已被删除。</p>
      ) : (
        <ul className="flex flex-col gap-1.5">
          {records.map((record) => {
            const is_done = record.status === "done";
            const style = SCHEDULE_KIND_STYLES[record.kind];
            const time_text =
              record.kind === "reminder"
                ? describeTrigger(record.trigger)
                : record.startAt
                  ? describeTimeOfSpan(record.startAt, record.endAt)
                  : "未设置时间";
            const subtasks_done = record.subtasks.filter((s) => s.done).length;

            return (
              <li
                key={record.id}
                className={cn(
                  MESSAGE_CARD_ROW_CLASS,
                  "flex min-w-0 items-center gap-2 transition-colors hover:bg-hover",
                )}
              >
                {record.kind === "todo" ? (
                  <button
                    type="button"
                    disabled={toggling_id === record.id}
                    aria-label={is_done ? `将「${record.title}」标记为未完成` : `完成「${record.title}」`}
                    onClick={() => void handleToggleTodo(record)}
                    className={cn(
                      "inline-flex size-6 shrink-0 items-center justify-center rounded-full transition-colors",
                      is_done
                        ? "bg-accent text-accent-fg"
                        : "text-muted hover:text-accent",
                    )}
                  >
                    {is_done ? <Check size={13} /> : <Circle size={16} />}
                  </button>
                ) : (
                  <span className={cn("h-5 w-1 shrink-0 rounded-pill", style.bar_class)} />
                )}

                <button
                  type="button"
                  onClick={() => setDetailRecord(record)}
                  className="flex min-w-0 flex-1 flex-col text-left"
                >
                  <span
                    className={cn(
                      "truncate text-[14px] text-fg",
                      is_done && "text-muted line-through",
                    )}
                  >
                    {record.title}
                  </span>
                  <span className="mt-0.5 flex flex-wrap items-center gap-1.5 text-[11.5px] text-muted">
                    <span className={cn("rounded-pill px-1.5 leading-4", style.tag_class)}>
                      {SCHEDULE_KIND_LABELS[record.kind]}
                    </span>
                    <span className="truncate">{time_text}</span>
                    {record.subtasks.length > 0 ? (
                      <span className="shrink-0">
                        · 子任务 {subtasks_done}/{record.subtasks.length}
                      </span>
                    ) : null}
                  </span>
                </button>

                <button
                  type="button"
                  aria-label="查看详情"
                  onClick={() => setDetailRecord(record)}
                  className="inline-flex size-7 shrink-0 items-center justify-center rounded-full text-muted hover:text-fg"
                >
                  <ExternalLink size={13} />
                </button>
              </li>
            );
          })}
        </ul>
      )}

      <Dialog open={Boolean(detail_record)} onOpenChange={(open) => !open && setDetailRecord(null)}>
        {detail_record ? (
          <DialogContent size="sm">
            <DialogHeader
              title={detail_record.title}
              description={SCHEDULE_KIND_LABELS[detail_record.kind]}
            />
            <DialogBody>
              <dl className="grid grid-cols-[auto_minmax(0,1fr)] gap-x-3 gap-y-1.5 text-[13px]">
                <dt className="text-muted">时间</dt>
                <dd className="text-fg">
                  {detail_record.kind === "reminder"
                    ? describeTrigger(detail_record.trigger)
                    : detail_record.startAt
                      ? describeTimeOfSpan(detail_record.startAt, detail_record.endAt)
                      : "未设置"}
                </dd>
                <dt className="text-muted">状态</dt>
                <dd className="text-fg">{detail_record.status === "done" ? "已完成" : "未完成"}</dd>
                {detail_record.detail ? (
                  <>
                    <dt className="text-muted">备注</dt>
                    <dd className="whitespace-pre-wrap break-words text-fg">
                      {detail_record.detail}
                    </dd>
                  </>
                ) : null}
              </dl>
            </DialogBody>
            <DialogFooter>
              <Button variant="ghost" onClick={() => setDetailRecord(null)}>
                关闭
              </Button>
            </DialogFooter>
          </DialogContent>
        ) : null}
      </Dialog>
    </AnimatedBubble>
  );
}

function MemoryFeatureCard({
  title,
  item_ids,
}: {
  title?: string | null;
  item_ids: string[];
}) {
  const [records, setRecords] = useState<MemoryRecord[]>([]);
  const [is_loading, setLoading] = useState(true);
  const ids_key = item_ids.join(",");

  useEffect(() => {
    let cancelled = false;
    setLoading(true);
    void (async () => {
      const loaded = await Promise.all(
        item_ids.map(async (id) => {
          try {
            const detail = await getMemory(id);
            return detail.memory;
          } catch {
            return null;
          }
        }),
      );
      if (!cancelled) {
        setRecords(loaded.filter((item): item is MemoryRecord => item !== null));
        setLoading(false);
      }
    })();
    return () => {
      cancelled = true;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [ids_key]);

  return (
    <AnimatedBubble
      full_width
      align="start"
      animate={is_loading}
      clip_radius={MESSAGE_CARD_RECIPES.feature.clip_radius}
      className={MESSAGE_CARD_RECIPES.feature.shell_class}
      inner_class_name={MESSAGE_CARD_RECIPES.feature.inner_class}
    >
      <div className="mb-2 flex items-center gap-1.5 text-[12.5px] font-medium text-fg-soft">
        <Brain size={14} className="shrink-0 text-accent" />
        <span className="truncate">{title || "相关记忆"}</span>
        {!is_loading ? (
          <span className="ml-auto shrink-0 text-[11.5px] text-muted">{records.length} 条</span>
        ) : null}
      </div>

      {is_loading ? (
        <div className="flex flex-col gap-2 py-1">
          <Skeleton className="h-8 w-full rounded-control" />
        </div>
      ) : records.length === 0 ? (
        <p className="py-1.5 text-[13px] text-muted">相关记忆已不存在或已被删除。</p>
      ) : (
        <ul className="flex flex-col gap-1.5">
          {records.map((memory) => (
            <li
              key={memory.id}
              className={cn(MESSAGE_CARD_ROW_CLASS, "text-[13.5px] leading-relaxed text-fg")}
            >
              <p className="whitespace-pre-wrap break-words">{memory.content}</p>
              <p className="mt-1 text-[11.5px] text-muted">
                {MEMORY_CATEGORY_LABEL[memory.category] ?? memory.category}
                {memory.status === "archived" ? " · 已归档" : ""}
              </p>
            </li>
          ))}
        </ul>
      )}
    </AnimatedBubble>
  );
}

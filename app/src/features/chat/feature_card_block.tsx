import { useEffect, useState, type ReactNode } from "react";
import { Brain, CalendarDays, Check, ChevronRight, Circle, CircleAlert, RefreshCw } from "lucide-react";
import type { MemoryCategory, MemoryRecord, ScheduleRecord } from "@/types/domain";
import { getMemory } from "@/api/memory_api";
import { getSchedule, setScheduleStatus } from "@/api/schedule_api";
import { ApiError } from "@/api/transport";
import { cn } from "@/shared/lib/cn";
import { formatMonthDay, getWeekdayLabel } from "@/shared/lib/format_datetime";
import {
  compactEventDetail,
  describeTimeOfSpan,
  describeTrigger,
  formatChineseRange,
  formatClock,
  SCHEDULE_KIND_LABELS,
} from "@/features/schedule/schedule_format";
import { ScheduleEventRow } from "@/features/schedule/schedule_event_block";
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
import {
  MESSAGE_CARD_ICON_TILE_CLASS,
  MESSAGE_CARD_RECIPES,
  MESSAGE_CARD_ROW_CLASS,
  MESSAGE_CARD_TAG_CLASS,
} from "./message_card_style";

const MEMORY_CATEGORY_LABEL: Record<MemoryCategory, string> = {
  profile: "个人资料",
  preference: "偏好",
  plan: "计划",
  procedure: "流程",
  fact: "事实",
  other: "其他",
};

const DAY_MS = 86_400_000;
const ONE_HOUR_MS = 60 * 60 * 1000;

export interface FeatureCardBlockProps {
  card_type: string;
  title?: string | null;
  item_ids: string[];
}

interface RecordsLoadResult<T> {
  records: T[];
  missing_count: number;
  failed_count: number;
}

async function load_records<T>(
  ids: string[],
  loader: (id: string) => Promise<T>,
): Promise<RecordsLoadResult<T>> {
  const settled = await Promise.all(
    ids.map(async (id) => {
      try {
        return { record: await loader(id), error: null as unknown };
      } catch (error) {
        return { record: null, error };
      }
    }),
  );
  const records: T[] = [];
  let missing_count = 0;
  let failed_count = 0;
  for (const item of settled) {
    if (item.record !== null) {
      records.push(item.record);
    } else if (item.error instanceof ApiError && item.error.code === "notFound") {
      missing_count += 1;
    } else {
      failed_count += 1;
    }
  }
  return { records, missing_count, failed_count };
}

function day_start_of(ms: number): number {
  const date = new Date(ms);
  return new Date(date.getFullYear(), date.getMonth(), date.getDate()).getTime();
}

function resolve_day_anchor(ms: number, now_ms: number): { main: string; sub: string } {
  const diff_days = Math.round((day_start_of(ms) - day_start_of(now_ms)) / DAY_MS);
  const weekday = `周${getWeekdayLabel(ms)}`;
  const main =
    diff_days === 0
      ? "今天"
      : diff_days === 1
        ? "明天"
        : diff_days === 2
          ? "后天"
          : formatMonthDay(ms);
  const sub =
    diff_days >= 0 && diff_days <= 2 ? `${formatMonthDay(ms)} · ${weekday}` : weekday;
  return { main, sub };
}

interface EventDayGroup {
  key: string;
  anchor: { main: string; sub: string };
  items: ScheduleRecord[];
}

function build_event_groups(records: ScheduleRecord[], now_ms: number): EventDayGroup[] {
  const events = records
    .filter((record) => record.kind === "event" && record.startAt !== null)
    .sort((left, right) => (left.startAt ?? 0) - (right.startAt ?? 0));
  const groups: EventDayGroup[] = [];
  for (const record of events) {
    const start_at = record.startAt as number;
    const key = String(day_start_of(start_at));
    const last = groups[groups.length - 1];
    if (last && last.key === key) {
      last.items.push(record);
    } else {
      groups.push({
        key,
        anchor: resolve_day_anchor(start_at, now_ms),
        items: [record],
      });
    }
  }
  return groups;
}

function format_todo_time(record: ScheduleRecord): string {
  if (record.startAt === null) {
    return "未设置时间";
  }
  return describeTimeOfSpan(record.startAt, record.endAt);
}

function FeatureCardReadFailure({ on_retry }: { on_retry: () => void }) {
  return (
    <div className="flex items-center justify-between gap-2 py-1.5 text-[13px] text-muted">
      <span className="min-w-0">读取失败，请稍后重试。</span>
      <Button size="sm" variant="ghost" onClick={on_retry}>
        <RefreshCw size={13} />
        重试
      </Button>
    </div>
  );
}

function FeatureCardHeader({
  icon,
  title,
  count_label,
}: {
  icon: ReactNode;
  title: string;
  count_label?: string;
}) {
  return (
    <header className="flex items-center justify-between gap-2">
      <span className="flex min-w-0 items-center gap-2">
        <span className={MESSAGE_CARD_ICON_TILE_CLASS}>{icon}</span>
        <span className="truncate text-[14.5px] font-semibold leading-[1.4] tracking-[-0.01em] text-fg">
          {title}
        </span>
      </span>
      {count_label ? (
        <span className="shrink-0 text-[12px] tabular-nums text-muted">{count_label}</span>
      ) : null}
    </header>
  );
}

function PartialLoadNote({
  failed_count,
  missing_count,
}: {
  failed_count: number;
  missing_count: number;
}) {
  if (failed_count === 0 && missing_count === 0) {
    return null;
  }
  return (
    <p className="text-[11.5px] leading-[1.5] text-muted">
      {failed_count > 0 ? `${failed_count} 条读取失败` : ""}
      {failed_count > 0 && missing_count > 0 ? " · " : ""}
      {missing_count > 0 ? `${missing_count} 条已不存在` : ""}
    </p>
  );
}

/**
 * AI 定义的功能卡片消息块：按 card_type 分发到语义化内视图。
 * 日程 / 待办 → 主动服务卡同款虚线事件块 + 待办 checklist；
 * 记忆 → 截断摘录 + 分类/状态标签 + 详情弹窗。
 */
export function FeatureCardBlock({ card_type, title, item_ids }: FeatureCardBlockProps) {
  if (card_type === "memory") {
    return <MemoryFeatureCard title={title} item_ids={item_ids} />;
  }
  if (card_type === "schedule" || card_type === "todo") {
    return <ScheduleFeatureCard title={title} item_ids={item_ids} />;
  }
  return <UnknownFeatureCard card_type={card_type} item_ids={item_ids} />;
}

function UnknownFeatureCard({
  card_type,
  item_ids,
}: {
  card_type: string;
  item_ids: string[];
}) {
  return (
    <AnimatedBubble
      full_width
      align="start"
      clip_radius={MESSAGE_CARD_RECIPES.feature.clip_radius}
      className={MESSAGE_CARD_RECIPES.feature.shell_class}
      inner_class_name={MESSAGE_CARD_RECIPES.feature.inner_class}
    >
      <div className="flex flex-col gap-2">
        <FeatureCardHeader
          icon={<CircleAlert size={15} />}
          title="暂不支持的卡片"
        />
        <p className="text-[13px] leading-relaxed text-muted">
          卡片类型「{card_type}」暂不可用，已略过 {item_ids.length} 项。
        </p>
      </div>
    </AnimatedBubble>
  );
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
  const [missing_count, setMissingCount] = useState(0);
  const [failed_count, setFailedCount] = useState(0);
  const [is_loading, setLoading] = useState(true);
  const [reload_key, setReloadKey] = useState(0);
  const [toggling_id, setTogglingId] = useState<string | null>(null);
  const [detail_record, setDetailRecord] = useState<ScheduleRecord | null>(null);

  const ids_key = item_ids.join(",");

  useEffect(() => {
    let cancelled = false;
    setLoading(true);
    void (async () => {
      const result = await load_records(item_ids, getSchedule);
      if (!cancelled) {
        setRecords(result.records);
        setMissingCount(result.missing_count);
        setFailedCount(result.failed_count);
        setLoading(false);
      }
    })();
    return () => {
      cancelled = true;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [ids_key, reload_key]);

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

  const now_ms = Date.now();
  const event_groups = build_event_groups(records, now_ms);
  const compact_records = records.filter(
    (record) => record.kind === "reminder" || (record.kind === "event" && record.startAt === null),
  );
  const todos = records.filter((record) => record.kind === "todo");
  const compact_title =
    compact_records.length > 0 && compact_records.every((record) => record.kind === "reminder")
      ? "提醒"
      : "其他日程";

  return (
    <AnimatedBubble
      full_width
      align="start"
      animate={is_loading}
      clip_radius={MESSAGE_CARD_RECIPES.feature.clip_radius}
      className={MESSAGE_CARD_RECIPES.feature.shell_class}
      inner_class_name={MESSAGE_CARD_RECIPES.feature.inner_class}
    >
      <div className="flex flex-col gap-2.5">
        <FeatureCardHeader
          icon={<CalendarDays size={15} />}
          title={title || "待办与日程"}
          count_label={!is_loading ? `${records.length} 项` : undefined}
        />

        {is_loading ? (
          <div className="flex flex-col gap-2 py-1">
            <Skeleton className="h-9 w-full rounded-control" />
            <Skeleton className="h-9 w-5/6 rounded-control" delay_ms={80} />
          </div>
        ) : records.length === 0 ? (
          failed_count > 0 ? (
            <FeatureCardReadFailure on_retry={() => setReloadKey((value) => value + 1)} />
          ) : (
            <p className="py-1.5 text-[13px] text-muted">相关日程已不存在或已被删除。</p>
          )
        ) : (
          <div className="flex flex-col gap-2.5">
            {event_groups.map((group, index) => (
              <section key={group.key} className="flex flex-col">
                {index > 0 ? <div className="mb-2.5 h-px bg-line" /> : null}
                <div className="flex items-baseline justify-between gap-2">
                  <span className="text-[14.5px] font-semibold leading-tight tracking-[-0.01em] text-fg">
                    {group.anchor.main}
                  </span>
                  <span className="shrink-0 text-[12px] tabular-nums text-muted">
                    {group.anchor.sub}
                  </span>
                </div>
                <div className="mt-1 flex flex-col gap-2">
                  {group.items.map((record) => {
                    const start_at = record.startAt as number;
                    const end_ms =
                      record.endAt !== null && record.endAt > start_at
                        ? record.endAt
                        : start_at + ONE_HOUR_MS;
                    const time_label = formatChineseRange(start_at, record.endAt);
                    const detail = compactEventDetail(record.detail, record.title);
                    const full_label = `${record.title} · ${time_label}${
                      detail ? ` · ${detail}` : ""
                    }`;
                    return (
                      <ScheduleEventRow
                        key={record.id}
                        title={record.title}
                        time_label={time_label}
                        detail={detail}
                        start_label={formatClock(start_at)}
                        end_label={formatClock(end_ms)}
                        show_time
                        show_detail={Boolean(detail)}
                        large
                        on_click={() => setDetailRecord(record)}
                        aria_label={`查看「${record.title}」详情`}
                        title_attr={full_label}
                        className="my-1 h-[104px]"
                      />
                    );
                  })}
                </div>
              </section>
            ))}

            {compact_records.length > 0 ? (
              <section className="flex flex-col gap-1.5">
                {event_groups.length > 0 ? <div className="h-px bg-line" /> : null}
                <div className="flex items-center justify-between text-[12px] font-medium text-fg-soft">
                  <span>{compact_title}</span>
                  <span className="font-normal tabular-nums text-muted">
                    {compact_records.length} 项
                  </span>
                </div>
                <ul className="flex flex-col gap-1.5">
                  {compact_records.map((record) => {
                    const time_text =
                      record.kind === "reminder"
                        ? describeTrigger(record.trigger)
                        : "未设置时间";
                    return (
                      <li key={record.id}>
                        <button
                          type="button"
                          onClick={() => setDetailRecord(record)}
                          className={cn(
                            MESSAGE_CARD_ROW_CLASS,
                            "flex w-full min-w-0 items-center gap-2 text-left transition-colors hover:bg-hover",
                          )}
                        >
                          <span
                            aria-hidden="true"
                            className={cn(
                              "size-1.5 shrink-0 rounded-full",
                              record.kind === "reminder" ? "bg-accent" : "bg-fg-soft",
                            )}
                          />
                          <span className="min-w-0 flex-1 truncate text-[13.5px] text-fg">
                            {record.title}
                          </span>
                          <span className="max-w-[45%] shrink-0 truncate tabular-nums text-[11.5px] text-muted">
                            {time_text}
                          </span>
                          <ChevronRight size={15} className="shrink-0 text-muted" />
                        </button>
                      </li>
                    );
                  })}
                </ul>
              </section>
            ) : null}

            {todos.length > 0 ? (
              <section className="flex flex-col gap-1.5">
                {event_groups.length > 0 || compact_records.length > 0 ? (
                  <div className="h-px bg-line" />
                ) : null}
                <div className="flex items-center justify-between text-[12px] font-medium text-fg-soft">
                  <span>待办</span>
                  <span className="font-normal tabular-nums text-muted">
                    {todos.length} 项
                  </span>
                </div>
                <ul className="flex flex-col gap-1.5">
                  {todos.map((record) => {
                    const is_done = record.status === "done";
                    const subtasks_done = record.subtasks.filter((subtask) => subtask.done).length;
                    const progress =
                      record.subtasks.length > 0
                        ? Math.round((subtasks_done / record.subtasks.length) * 100)
                        : 0;
                    return (
                      <li
                        key={record.id}
                        className={cn(
                          MESSAGE_CARD_ROW_CLASS,
                          "flex min-w-0 items-center gap-2 transition-colors hover:bg-hover",
                        )}
                      >
                        <button
                          type="button"
                          disabled={toggling_id === record.id}
                          aria-label={
                            is_done
                              ? `将「${record.title}」标记为未完成`
                              : `完成「${record.title}」`
                          }
                          onClick={() => void handleToggleTodo(record)}
                          className={cn(
                            "touch-target inline-flex size-6 shrink-0 items-center justify-center rounded-full transition-colors",
                            is_done
                              ? "bg-accent text-accent-fg"
                              : "text-muted hover:text-accent",
                          )}
                        >
                          {is_done ? <Check size={13} /> : <Circle size={16} />}
                        </button>

                        <button
                          type="button"
                          onClick={() => setDetailRecord(record)}
                          className="flex min-w-0 flex-1 flex-col items-start gap-0.5 text-left"
                        >
                          <span
                            className={cn(
                              "max-w-full truncate text-[13.5px] font-medium leading-[1.45] text-fg",
                              is_done && "text-muted line-through",
                            )}
                          >
                            {record.title}
                          </span>
                          <span className="flex min-w-0 flex-wrap items-center gap-x-1.5 gap-y-0.5 text-[11.5px] leading-[1.45] tabular-nums text-muted">
                            {record.subtasks.length > 0 ? (
                              <>
                                <span
                                  aria-hidden="true"
                                  className="inline-flex h-1 w-10 shrink-0 overflow-hidden rounded-pill bg-fg/[0.08]"
                                >
                                  <span
                                    className="block h-full rounded-pill bg-accent"
                                    style={{ width: `${progress}%` }}
                                  />
                                </span>
                                <span className="shrink-0">
                                  子任务 {subtasks_done}/{record.subtasks.length}
                                </span>
                                <span aria-hidden="true">·</span>
                              </>
                            ) : null}
                            <span className="truncate">{format_todo_time(record)}</span>
                          </span>
                        </button>

                        <ChevronRight size={15} className="shrink-0 text-muted" />
                      </li>
                    );
                  })}
                </ul>
              </section>
            ) : null}

            <PartialLoadNote failed_count={failed_count} missing_count={missing_count} />
          </div>
        )}
      </div>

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
                <dd className="text-fg">
                  {detail_record.status === "done" ? "已完成" : "未完成"}
                </dd>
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
  const [missing_count, setMissingCount] = useState(0);
  const [failed_count, setFailedCount] = useState(0);
  const [is_loading, setLoading] = useState(true);
  const [reload_key, setReloadKey] = useState(0);
  const [detail_memory, setDetailMemory] = useState<MemoryRecord | null>(null);
  const ids_key = item_ids.join(",");

  useEffect(() => {
    let cancelled = false;
    setLoading(true);
    void (async () => {
      const result = await load_records(
        item_ids,
        async (id) => (await getMemory(id)).memory,
      );
      if (!cancelled) {
        setRecords(result.records);
        setMissingCount(result.missing_count);
        setFailedCount(result.failed_count);
        setLoading(false);
      }
    })();
    return () => {
      cancelled = true;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [ids_key, reload_key]);

  return (
    <AnimatedBubble
      full_width
      align="start"
      animate={is_loading}
      clip_radius={MESSAGE_CARD_RECIPES.feature.clip_radius}
      className={MESSAGE_CARD_RECIPES.feature.shell_class}
      inner_class_name={MESSAGE_CARD_RECIPES.feature.inner_class}
    >
      <div className="flex flex-col gap-2.5">
        <FeatureCardHeader
          icon={<Brain size={15} />}
          title={title || "相关记忆"}
          count_label={!is_loading ? `${records.length} 条` : undefined}
        />

        {is_loading ? (
          <div className="flex flex-col gap-2 py-1">
            <Skeleton className="h-12 w-full rounded-control" />
            <Skeleton className="h-12 w-5/6 rounded-control" delay_ms={80} />
          </div>
        ) : records.length === 0 ? (
          failed_count > 0 ? (
            <FeatureCardReadFailure on_retry={() => setReloadKey((value) => value + 1)} />
          ) : (
            <p className="py-1.5 text-[13px] text-muted">相关记忆已不存在或已被删除。</p>
          )
        ) : (
          <div className="flex flex-col gap-2.5">
            <ul className="flex flex-col gap-1.5">
              {records.map((memory) => (
                <li key={memory.id}>
                  <button
                    type="button"
                    onClick={() => setDetailMemory(memory)}
                    className={cn(
                      MESSAGE_CARD_ROW_CLASS,
                      "group/memory flex w-full min-w-0 items-start gap-2.5 text-left transition-colors hover:bg-hover",
                    )}
                  >
                    <span className="flex min-w-0 flex-1 flex-col gap-1">
                      <span className="line-clamp-2 whitespace-pre-wrap break-words text-[13.5px] leading-relaxed text-fg">
                        {memory.content}
                      </span>
                      <span className="flex flex-wrap items-center gap-1.5">
                        <span
                          className={cn(
                            MESSAGE_CARD_TAG_CLASS,
                            "bg-accent-soft text-accent",
                          )}
                        >
                          {MEMORY_CATEGORY_LABEL[memory.category] ?? memory.category}
                        </span>
                        <span
                          className={cn(
                            MESSAGE_CARD_TAG_CLASS,
                            memory.status === "active"
                              ? "bg-hover text-fg-soft"
                              : "bg-hover text-muted",
                          )}
                        >
                          {memory.status === "active" ? "活跃" : "已归档"}
                        </span>
                      </span>
                    </span>
                    <ChevronRight
                      size={15}
                      className="mt-0.5 shrink-0 text-muted transition-colors group-hover/memory:text-accent"
                    />
                  </button>
                </li>
              ))}
            </ul>
            <PartialLoadNote failed_count={failed_count} missing_count={missing_count} />
          </div>
        )}
      </div>

      <Dialog
        open={Boolean(detail_memory)}
        onOpenChange={(open) => !open && setDetailMemory(null)}
      >
        {detail_memory ? (
          <DialogContent size="sm">
            <DialogHeader
              title="记忆详情"
              description={MEMORY_CATEGORY_LABEL[detail_memory.category] ?? detail_memory.category}
            />
            <DialogBody>
              <div className="flex flex-col gap-3">
                <p className="whitespace-pre-wrap break-words rounded-control bg-hover px-3 py-2.5 text-[14px] leading-relaxed text-fg">
                  {detail_memory.content}
                </p>
                <dl className="grid grid-cols-[auto_minmax(0,1fr)] gap-x-3 gap-y-1 text-[13px]">
                  <dt className="text-muted">分类</dt>
                  <dd className="text-fg">
                    {MEMORY_CATEGORY_LABEL[detail_memory.category] ?? detail_memory.category}
                  </dd>
                  <dt className="text-muted">状态</dt>
                  <dd className="text-fg">
                    {detail_memory.status === "active" ? "活跃" : "已归档"}
                  </dd>
                </dl>
              </div>
            </DialogBody>
            <DialogFooter>
              <Button variant="ghost" onClick={() => setDetailMemory(null)}>
                关闭
              </Button>
            </DialogFooter>
          </DialogContent>
        ) : null}
      </Dialog>
    </AnimatedBubble>
  );
}

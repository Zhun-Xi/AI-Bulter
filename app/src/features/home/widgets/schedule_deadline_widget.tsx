import { useState } from "react";
import { Check, Loader2 } from "lucide-react";
import type { ProactiveScheduleItem, WidgetSize } from "@/types/domain";
import { cn } from "@/shared/lib/cn";
import { useAppStore } from "@/stores/app_store";
import { useScheduleStore } from "@/stores/schedule_store";
import {
  formatDeadlineCountdown,
  formatDeadlineDueLabel,
  isDeadlineUrgent,
} from "./schedule_widget_format";

export interface ScheduleDeadlineWidgetProps {
  size: WidgetSize;
  props: unknown;
}

function isTodoItem(value: unknown): value is ProactiveScheduleItem {
  if (!value || typeof value !== "object") {
    return false;
  }
  const item = value as Record<string, unknown>;
  return (
    typeof item.title === "string" &&
    typeof item.scheduleId === "string" &&
    typeof item.startAt === "number" &&
    typeof item.endAt === "number" &&
    item.kind === "todo"
  );
}

/**
 * 待办截止卡（1x1）：未完成待办距截止 ≤ 2 小时时展示。
 * 信息密度与提醒卡一致：待办标签 + 倒计时 + 标题 + 截止时间 + 进度/完成按钮。
 */
export function ScheduleDeadlineWidget({ props }: ScheduleDeadlineWidgetProps) {
  const record = props && typeof props === "object" ? (props as Record<string, unknown>) : {};
  const todo = isTodoItem(record.todo) ? record.todo : null;
  const now = typeof record.now === "number" ? record.now : Date.now();
  const [is_completing, setCompleting] = useState(false);

  if (!todo || todo.endAt === null) {
    return (
      <section
        aria-label="待办截止"
        className="flex h-full w-full items-center justify-center overflow-hidden rounded-card bg-surface p-3.5 text-[12.5px] text-muted shadow-card"
      >
        待办截止暂不可用
      </section>
    );
  }

  const due_at = todo.endAt;
  const urgent = isDeadlineUrgent(due_at, now);
  const countdown = formatDeadlineCountdown(due_at, now);
  const due_label = formatDeadlineDueLabel(due_at, now);
  const subtasks_total = Math.max(0, todo.subtasksTotal ?? 0);
  const subtasks_done = Math.min(subtasks_total, Math.max(0, todo.subtasksDone ?? 0));
  const progress = subtasks_total > 0 ? Math.round((subtasks_done / subtasks_total) * 100) : 0;

  async function handleComplete(): Promise<void> {
    if (!todo || is_completing) {
      return;
    }
    setCompleting(true);
    const ok = await useScheduleStore
      .getState()
      .toggleStatus(todo.scheduleId, "done", todo.isRecurring ? todo.startAt : null);
    if (ok) {
      useAppStore.getState().pushToast("已标记完成");
    }
    setCompleting(false);
  }

  return (
    <section
      aria-label={`待办：${todo.title}，${countdown}截止，${due_label} 截止${
        subtasks_total > 0 ? `，子任务 ${subtasks_done}/${subtasks_total} 已完成` : ""
      }`}
      className="flex h-full w-full flex-col overflow-hidden rounded-card bg-surface p-3.5 text-fg shadow-card"
    >
      <header className="flex shrink-0 items-center justify-between gap-2">
        <span
          className={cn(
            "min-w-0 truncate text-[15px] font-semibold leading-tight tracking-[-0.01em] transition-colors",
            urgent ? "text-accent" : "text-fg-soft",
          )}
        >
          待办
        </span>
        <span
          className={cn(
            "shrink-0 whitespace-nowrap text-[13px] tabular-nums text-accent",
            urgent ? "font-semibold" : "font-medium",
          )}
        >
          {countdown}
        </span>
      </header>

      <div className="flex min-h-0 flex-1 flex-col justify-center gap-0.5 py-1">
        <h3 className="line-clamp-2 text-[17px] font-semibold leading-[1.3] tracking-[-0.015em] text-fg">
          {todo.title}
        </h3>
        <p className="truncate text-[12px] leading-[1.35] text-muted">
          <span className="tabular-nums">{due_label}</span> 截止
        </p>
      </div>

      <footer className="flex shrink-0 items-center justify-between gap-2">
        {subtasks_total > 0 ? (
          <div className="flex min-w-0 flex-1 flex-col gap-1.5">
            <div className="flex justify-between gap-2 whitespace-nowrap text-[11.5px] leading-tight text-muted">
              <span>
                子任务 {subtasks_done}/{subtasks_total}
              </span>
            </div>
            <div
              role="progressbar"
              aria-label="子任务完成进度"
              aria-valuemin={0}
              aria-valuemax={subtasks_total}
              aria-valuenow={subtasks_done}
              className="h-1 overflow-hidden rounded-pill bg-hover"
            >
              <span
                className="block h-full rounded-pill bg-accent transition-[width] duration-[var(--duration-quick)] ease-[var(--ease-out)]"
                style={{ width: `${progress}%` }}
              />
            </div>
          </div>
        ) : null}
        <button
          type="button"
          disabled={is_completing}
          onClick={() => void handleComplete()}
          aria-label={`完成「${todo.title}」`}
          className={cn(
            "inline-flex h-11 min-w-16 shrink-0 items-center justify-center gap-1 rounded-pill bg-accent-soft px-2.5 text-[12.5px] font-semibold text-accent transition-colors duration-[var(--duration-instant)] hover:bg-accent/[0.18] disabled:opacity-65",
            subtasks_total === 0 && "ml-auto",
          )}
        >
          {is_completing ? (
            <Loader2 size={15} className="animate-spin" aria-hidden="true" />
          ) : (
            <Check size={15} aria-hidden="true" />
          )}
          <span>{is_completing ? "完成中" : "完成"}</span>
        </button>
      </footer>
    </section>
  );
}

import { useState } from "react";
import { useNavigate } from "react-router-dom";
import { Check, ChevronRight, Loader2 } from "lucide-react";
import type { ProactiveScheduleItem, WidgetSize } from "@/types/domain";
import { cn } from "@/shared/lib/cn";
import { useAppStore } from "@/stores/app_store";
import { useScheduleStore } from "@/stores/schedule_store";
import { formatOverdueDueLabel } from "./schedule_widget_format";

export interface ScheduleOverdueWidgetProps {
  size: WidgetSize;
  props: unknown;
}

function isOverdueItem(value: unknown): value is ProactiveScheduleItem {
  if (!value || typeof value !== "object") {
    return false;
  }
  const item = value as Record<string, unknown>;
  return (
    typeof item.occurrenceId === "string" &&
    typeof item.scheduleId === "string" &&
    typeof item.title === "string" &&
    typeof item.startAt === "number" &&
    item.kind === "todo"
  );
}

/**
 * 逾期待办卡（2x1 / 2x2）：非重复、未完成且已过截止的一次性待办。
 * 每行 44px 可勾选；2x1 显示 2 行、2x2 显示 4 行，超出走「还有 N 项 / 查看全部」。
 */
export function ScheduleOverdueWidget({ size, props }: ScheduleOverdueWidgetProps) {
  const navigate = useNavigate();
  const record = props && typeof props === "object" ? (props as Record<string, unknown>) : {};
  const now = typeof record.now === "number" ? record.now : Date.now();
  const items = Array.isArray(record.items) ? record.items.filter(isOverdueItem) : [];
  const total =
    typeof record.total === "number" && Number.isFinite(record.total)
      ? Math.max(0, Math.floor(record.total))
      : items.length;
  const [done_ids, setDoneIds] = useState<Set<string>>(() => new Set());
  const [busy_id, setBusyId] = useState<string | null>(null);

  const completed_present = items.filter((item) => done_ids.has(item.occurrenceId)).length;
  const remaining_total = Math.max(0, total - completed_present);
  const visible_limit = size === "2x2" ? 4 : 2;
  const active_items = items.filter((item) => !done_ids.has(item.occurrenceId));
  const visible_items = active_items.slice(0, visible_limit);
  const hidden_count = Math.max(0, remaining_total - visible_items.length);

  if (remaining_total === 0) {
    return (
      <section
        aria-label="逾期待办已清空"
        className="flex h-full w-full items-center justify-center overflow-hidden rounded-card bg-surface p-3.5 text-[12.5px] text-muted shadow-card"
      >
        逾期待办已清空
      </section>
    );
  }

  async function handleComplete(item: ProactiveScheduleItem): Promise<void> {
    if (busy_id) {
      return;
    }
    setBusyId(item.occurrenceId);
    const ok = await useScheduleStore.getState().toggleStatus(item.scheduleId, "done");
    if (ok) {
      setDoneIds((previous) => {
        const next = new Set(previous);
        next.add(item.occurrenceId);
        return next;
      });
      useAppStore.getState().pushToast("已标记完成");
    }
    setBusyId(null);
  }

  return (
    <section
      aria-label={`逾期待办，${remaining_total} 项`}
      className="flex h-full w-full flex-col overflow-hidden rounded-card bg-surface p-3.5 text-fg shadow-card"
    >
      <header className="flex shrink-0 items-center justify-between gap-2">
        <span className="min-w-0 truncate text-[17px] font-semibold leading-tight tracking-[-0.015em] text-fg">
          逾期待办
        </span>
        <span className="shrink-0 whitespace-nowrap text-[13px] font-medium tabular-nums text-danger">
          {remaining_total} 项
        </span>
      </header>

      <ul
        aria-label="逾期待办列表"
        className="mt-1 flex min-h-0 flex-1 flex-col justify-center gap-0.5 overflow-hidden"
      >
        {visible_items.map((item) => {
          const checking = busy_id === item.occurrenceId;
          const due_label = item.endAt !== null ? formatOverdueDueLabel(item.endAt, now) : null;
          return (
            <li
              key={item.occurrenceId}
              className="flex h-11 min-h-11 items-center gap-2 -ml-[11px] pr-0.5"
            >
              <button
                type="button"
                disabled={busy_id !== null}
                onClick={() => void handleComplete(item)}
                aria-label={`完成「${item.title}」`}
                className="group inline-flex size-11 shrink-0 items-center justify-center rounded-full disabled:opacity-70"
              >
                <span
                  className={cn(
                    "inline-flex size-[22px] items-center justify-center rounded-full border-[1.5px] transition-colors duration-[var(--duration-instant)]",
                    checking
                      ? "border-accent bg-accent text-accent-fg"
                      : "border-line-strong bg-surface text-transparent group-hover:border-accent group-hover:bg-accent-soft",
                  )}
                >
                  {checking ? (
                    <Loader2 size={13} className="animate-spin" aria-hidden="true" />
                  ) : (
                    <Check size={13} strokeWidth={2.4} aria-hidden="true" />
                  )}
                </span>
              </button>
              <span className="min-w-0 flex-1 truncate text-[13.5px] leading-[1.35] text-fg">
                {item.title}
              </span>
              {due_label ? (
                <span className="shrink-0 whitespace-nowrap text-[11.5px] leading-tight tabular-nums text-danger">
                  {due_label}
                </span>
              ) : null}
            </li>
          );
        })}
      </ul>

      {hidden_count > 0 ? (
        <footer className="flex shrink-0 items-center justify-between gap-2 pt-0.5">
          <span className="text-[11.5px] leading-tight text-muted">还有 {hidden_count} 项</span>
          <button
            type="button"
            onClick={() => navigate("/schedule")}
            aria-label="查看全部逾期待办"
            className="touch-target relative inline-flex items-center gap-0.5 p-0 text-[11.5px] font-medium leading-[22px] text-fg-soft transition-colors hover:text-accent"
          >
            <span>查看全部</span>
            <ChevronRight size={12} aria-hidden="true" />
          </button>
        </footer>
      ) : null}
    </section>
  );
}

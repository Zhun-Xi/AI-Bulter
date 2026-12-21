import { useCallback, useEffect, useMemo, useState } from "react";
import { CalendarDays, ChevronLeft, ChevronRight, List, Plus } from "lucide-react";
import { cn } from "@/shared/lib/cn";
import { useIsNarrow } from "@/shared/lib/use_breakpoint";
import type { ScheduleKind, ScheduleOccurrence, ScheduleRecord } from "@/types/domain";
import { OCCURRENCE_WINDOW_DAYS, useScheduleStore } from "@/stores/schedule_store";
import { Button, CircleButton } from "@/ui/primitives/button";
import { SelectDropdown } from "@/ui/primitives/select";
import { MobileTopBar } from "@/app/shell/mobile_shell";
import { ScheduleDetailDialog } from "./schedule_detail_dialog";
import { ScheduleEditorDialog } from "./schedule_editor_dialog";
import { ScheduleListView } from "./schedule_list_view";
import { ScheduleTimelineView } from "./schedule_timeline_view";
import { dayStartOf } from "./schedule_format";

type ScheduleView = "timeline" | "list";
type KindFilter = ScheduleKind | "all";

const KIND_FILTER_OPTIONS: { value: KindFilter; label: string }[] = [
  { value: "all", label: "全部类型" },
  { value: "todo", label: "待办" },
  { value: "reminder", label: "提醒" },
  { value: "event", label: "事件" },
];

const VIEW_OPTIONS: { value: ScheduleView; label: string; icon: typeof List }[] = [
  { value: "timeline", label: "时间线", icon: List },
  { value: "list", label: "列表", icon: CalendarDays },
];

const DAY_MS = 86_400_000;

/**
 * 日程页：视图切换、日期导航、类型筛选。
 *
 * 窄屏由底栏右侧的日程圆钮进入，底栏保持可见。
 */
export function SchedulePage() {
  const is_narrow = useIsNarrow();
  const records = useScheduleStore((state) => state.records);
  const occurrences = useScheduleStore((state) => state.occurrences);
  const is_loading = useScheduleStore((state) => state.is_loading);
  const refresh = useScheduleStore((state) => state.refresh);
  const refreshOccurrences = useScheduleStore((state) => state.refreshOccurrences);

  const [view, setView] = useState<ScheduleView>("timeline");
  const [kind_filter, setKindFilter] = useState<KindFilter>("all");
  const [timeline_date, setTimelineDate] = useState(() => {
    const now = new Date();
    return new Date(now.getFullYear(), now.getMonth(), now.getDate());
  });
  const [editor_open, setEditorOpen] = useState(false);
  const [editing_record, setEditingRecord] = useState<ScheduleRecord | null>(null);
  const [detail_occurrence, setDetailOccurrence] = useState<ScheduleOccurrence | null>(null);

  useEffect(() => {
    void refresh();
  }, [refresh]);

  // 列表视图固定「今天起 7 天」窗口；时间线按当天。
  useEffect(() => {
    const from =
      view === "list" ? dayStartOf(new Date()) : dayStartOf(timeline_date);
    const span = view === "list" ? OCCURRENCE_WINDOW_DAYS * DAY_MS : DAY_MS;
    void refreshOccurrences(from, from + span);
  }, [view, timeline_date, refreshOccurrences]);

  const filtered_occurrences = useMemo(
    () =>
      occurrences.filter(
        (occurrence) => kind_filter === "all" || occurrence.kind === kind_filter,
      ),
    [occurrences, kind_filter],
  );

  const detail_record = useMemo(() => {
    if (!detail_occurrence) {
      return null;
    }
    return records.find((item) => item.id === detail_occurrence.scheduleId) ?? null;
  }, [detail_occurrence, records]);

  const open_new = useCallback(() => {
    setEditingRecord(null);
    setEditorOpen(true);
  }, []);

  const open_edit = useCallback((record: ScheduleRecord) => {
    setEditingRecord(record);
    setEditorOpen(true);
  }, []);

  /** 时间轴/列表的完成切换：重复待办按次，普通待办整条。 */
  const toggle_occurrence = useCallback((occurrence: ScheduleOccurrence) => {
    const status = occurrence.status === "done" ? "open" : "done";
    const occurrence_start_at = occurrence.isRecurring ? occurrence.startAt : null;
    void useScheduleStore
      .getState()
      .toggleStatus(occurrence.scheduleId, status, occurrence_start_at);
  }, []);

  const step_day = (days: number): void => {
    setTimelineDate((previous) => {
      const next = new Date(previous);
      next.setDate(next.getDate() + days);
      return next;
    });
  };

  const new_button = is_narrow ? (
    <CircleButton label="新建日程" onClick={open_new}>
      <Plus size={19} />
    </CircleButton>
  ) : (
    <Button variant="primary" size="sm" onClick={open_new}>
      <Plus size={14} />
      新建日程
    </Button>
  );

  return (
    <div className="flex h-full min-h-0 flex-col">
      {is_narrow ? (
        <MobileTopBar
          title={
            <h1 className="truncate text-[16px] font-semibold tracking-[-0.01em] text-fg">
              日程
            </h1>
          }
          right={new_button}
        />
      ) : (
        <header className="flex h-14 shrink-0 items-center gap-2 px-6">
          <div className="min-w-0 flex-1">
            <h1 className="truncate text-[15px] font-semibold tracking-[-0.01em] text-fg">
              日程
            </h1>
            <p className="truncate text-[12px] text-muted">待办 · 提醒 · 事件</p>
          </div>
          {new_button}
        </header>
      )}

      {/*
       * 时间线视图在手机上由时间线自己滚动（工具栏与日期留在上方），
       * 页面不再整体滚动；列表视图与桌面端仍由页面整体滚动。
       */}
      <div
        // 换页动效只作用于这一块：标题区原地不动。
        data-page-content=""
        className={cn(
          "flex min-h-0 flex-1 flex-col px-3 pb-3 md:px-6 md:pb-8",
          view === "timeline" ? "max-md:overflow-hidden md:overflow-y-auto" : "overflow-y-auto",
        )}
      >
        <div
          className={cn(
            "mx-auto flex w-full max-w-[880px] flex-col gap-3",
            view === "timeline" && "max-md:min-h-0 max-md:flex-1",
          )}
        >
          {/*
           * 手机上拆成两行：视图切换 + 类型筛选一行，日期导航独占一行（箭头贴两侧，拇指够得着）。
           */}
          <div className="flex shrink-0 flex-wrap items-center gap-2">
            {VIEW_OPTIONS.map((option) => {
              const is_current = view === option.value;
              return (
                <Button
                  key={option.value}
                  size="sm"
                  variant={is_current ? "primary" : "secondary"}
                  aria-pressed={is_current}
                  onClick={() => setView(option.value)}
                >
                  <option.icon size={14} />
                  {option.label}
                </Button>
              );
            })}

            <div className="ml-auto w-28">
              <SelectDropdown
                aria_label="日程类型筛选"
                value={kind_filter}
                options={KIND_FILTER_OPTIONS}
                onChange={(next) => setKindFilter(next as KindFilter)}
              />
            </div>

            {view === "timeline" ? (
              <div className="flex items-center gap-1 max-md:w-full max-md:justify-between">
                <Button
                  size="sm"
                  variant="ghost"
                  aria-label="前一天"
                  onClick={() => step_day(-1)}
                >
                  <ChevronLeft size={15} />
                </Button>
                <Button
                  size="sm"
                  variant="secondary"
                  onClick={() => {
                    const now = new Date();
                    setTimelineDate(
                      new Date(now.getFullYear(), now.getMonth(), now.getDate()),
                    );
                  }}
                >
                  今天
                </Button>
                <Button
                  size="sm"
                  variant="ghost"
                  aria-label="后一天"
                  onClick={() => step_day(1)}
                >
                  <ChevronRight size={15} />
                </Button>
              </div>
            ) : (
              <span className="text-[12px] text-muted max-md:w-full">
                未来 {OCCURRENCE_WINDOW_DAYS} 天
              </span>
            )}
          </div>

          {is_loading && occurrences.length === 0 ? (
            <div className="rounded-card bg-surface px-4 py-16 text-center text-[13px] text-muted shadow-card">
              正在加载日程…
            </div>
          ) : view === "timeline" ? (
            <ScheduleTimelineView
              date={timeline_date}
              occurrences={filtered_occurrences}
              on_open={setDetailOccurrence}
              on_toggle={toggle_occurrence}
            />
          ) : (
            <ScheduleListView
              occurrences={filtered_occurrences}
              on_open={setDetailOccurrence}
              on_toggle={toggle_occurrence}
            />
          )}
        </div>
      </div>

      <ScheduleEditorDialog
        open={editor_open}
        initial={editing_record}
        default_kind={kind_filter === "all" ? "todo" : kind_filter}
        on_close={() => {
          setEditorOpen(false);
          setEditingRecord(null);
        }}
      />
      <ScheduleDetailDialog
        open={detail_occurrence !== null}
        occurrence={detail_occurrence}
        record={detail_record}
        on_close={() => setDetailOccurrence(null)}
        on_edit={open_edit}
      />
    </div>
  );
}

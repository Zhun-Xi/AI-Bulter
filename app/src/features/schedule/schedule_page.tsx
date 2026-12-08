import { useCallback, useEffect, useMemo, useState } from "react";
import { CalendarDays, ChartBar, ChevronLeft, ChevronRight, List, Plus } from "lucide-react";
import type { LucideIcon } from "lucide-react";
import { PageHeader } from "@/app/page_header";
import { cn } from "@/shared/lib/cn";
import { Button } from "@/shared/ui/button";
import { SelectDropdown } from "@/shared/ui/select_dropdown";
import type { ScheduleKind, ScheduleOccurrence, ScheduleRecord } from "@/types/domain";
import { OCCURRENCE_WINDOW_DAYS, useScheduleStore } from "@/stores/schedule_store";
import { ScheduleDetailDialog } from "./schedule_detail_dialog";
import { ScheduleEditorDialog } from "./schedule_editor_dialog";
import { ScheduleListView } from "./schedule_list_view";
import { ScheduleTimelineView } from "./schedule_timeline_view";

type ScheduleView = "timeline" | "list";
type KindFilter = ScheduleKind | "all";

const KIND_FILTER_OPTIONS: { value: KindFilter; label: string }[] = [
  { value: "all", label: "全部类型" },
  { value: "todo", label: "待办" },
  { value: "reminder", label: "提醒" },
  { value: "event", label: "事件" },
];

const VIEW_OPTIONS: { value: ScheduleView; label: string; icon: LucideIcon }[] = [
  { value: "timeline", label: "时间线", icon: List },
  { value: "list", label: "列表", icon: CalendarDays },
];

const DAY_MS = 86_400_000;

function day_start_of(date: Date): number {
  return new Date(date.getFullYear(), date.getMonth(), date.getDate()).getTime();
}

export function SchedulePage() {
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

  // 首次进入与数据变化后刷新；列表视图固定「今天起 7 天」窗口。
  useEffect(() => {
    void refresh();
  }, [refresh]);

  useEffect(() => {
    if (view === "list") {
      const from = day_start_of(new Date());
      void refreshOccurrences(from, from + OCCURRENCE_WINDOW_DAYS * DAY_MS);
    } else {
      const from = day_start_of(timeline_date);
      void refreshOccurrences(from, from + DAY_MS);
    }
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

  return (
    <div className="flex h-full min-h-0 flex-col bg-canvas">
      <PageHeader
        title="日程"
        subtitle="待办 · 提醒 · 事件"
        actions={
          <Button variant="primary" size="sm" onClick={open_new}>
            <Plus size={14} />
            新建日程
          </Button>
        }
      />

      {/*
       * 时间线视图在手机上由时间线自己滚动（工具栏与日期留在上方），
       * 页面不再整体滚动；列表视图与桌面端仍由页面整体滚动。
       */}
      <div
        className={cn(
          "flex min-h-0 flex-1 flex-col p-4 md:p-8",
          view === "timeline" ? "max-md:overflow-hidden md:overflow-y-auto" : "overflow-y-auto",
        )}
      >
        <div
          className={cn(
            "flex w-full flex-col gap-4",
            view === "timeline" && "max-md:min-h-0 max-md:flex-1",
          )}
        >
          {/*
           * 手机上拆成两行：视图切换 + 类型筛选一行，日期导航独占一行（箭头贴两侧，拇指够得着）。
           * 「即将上线」的占位按钮在手机上没有功能，不值得占一整行。
           */}
          <div className="flex shrink-0 flex-wrap items-center gap-2">
            <span className="text-[12px] text-muted max-md:hidden">视图</span>
            {VIEW_OPTIONS.map((option) => {
              const is_current = view === option.value;
              return (
                <Button
                  key={option.value}
                  size="sm"
                  // primary/secondary 视觉一致，光靠变体区分不出当前视图，
                  // 这里显式给非当前项压暗：当前项深边框 + 深字，另一项灰字灰边。
                  className={cn(
                    is_current
                      ? "border-fg/40 bg-bg font-medium text-fg"
                      : "border-line bg-transparent text-muted hover:border-line-strong hover:text-fg",
                  )}
                  aria-pressed={is_current}
                  onClick={() => setView(option.value)}
                >
                  <option.icon size={14} />
                  {option.label}
                </Button>
              );
            })}
            <div className="flex items-center gap-2 max-md:hidden">
              {(
                [
                  { label: "日历", icon: CalendarDays },
                  { label: "甘特", icon: ChartBar },
                ] as { label: string; icon: LucideIcon }[]
              ).map((option) => (
                // disabled 按钮在多数浏览器不触发原生 tooltip，
                // 用外层 span 承载 title，并给按钮补 aria-label。
                <span key={option.label} title={`${option.label}视图即将上线`}>
                  <Button
                    size="sm"
                    variant="secondary"
                    disabled
                    aria-label={`${option.label}视图即将上线`}
                  >
                    <option.icon size={14} />
                    {option.label}
                  </Button>
                </span>
              ))}
              <span className="text-[11.5px] text-muted">即将上线</span>
            </div>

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
              <span className="text-[11.5px] text-muted max-md:w-full">
                未来 {OCCURRENCE_WINDOW_DAYS} 天
              </span>
            )}
          </div>

          {is_loading && occurrences.length === 0 ? (
            <div className="rounded-panel border border-line bg-bg px-4 py-16 text-center text-[12.5px] text-muted">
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

import { useState } from "react";
import { CalendarDays, ChartBar, Info, List } from "lucide-react";
import type { LucideIcon } from "lucide-react";
import { PageHeader } from "@/app/page_header";
import { useBreakpoint } from "@/shared/lib/use_breakpoint";
import { cn } from "@/shared/lib/cn";
import { Button } from "@/shared/ui/button";

type ScheduleSource = "local" | "calendar" | "alarm" | "memo";

interface DemoScheduleItem {
  id: string;
  title: string;
  /** 距当天 00:00 的分钟数。 */
  start_minute: number;
  duration_minute: number;
  source: ScheduleSource;
  note: string;
}

interface SourceStyle {
  label: string;
  tag_class: string;
  bar_class: string;
}

const SOURCE_STYLES: Record<ScheduleSource, SourceStyle> = {
  local: {
    label: "本地日程",
    tag_class: "border-accent/20 bg-accent-soft text-accent-fg",
    bar_class: "bg-accent",
  },
  calendar: {
    label: "系统日历",
    tag_class: "border-line bg-canvas text-fg",
    bar_class: "bg-line-strong",
  },
  alarm: {
    label: "闹钟",
    tag_class: "border-[#ecdcc0] bg-[#faf4e8] text-[#8a6a2f]",
    bar_class: "bg-[#dcc08a]",
  },
  memo: {
    label: "备忘录",
    tag_class: "border-dashed border-line bg-bg text-muted",
    bar_class: "bg-line",
  },
};

/** 示例条目：阶段一只做静态布局，不读取真实日程。 */
const DEMO_SCHEDULE_ITEMS: DemoScheduleItem[] = [
  {
    id: "demo-schedule-01",
    title: "项目周会 · 原型进度同步",
    start_minute: 9 * 60,
    duration_minute: 40,
    source: "local",
    note: "会议室 A",
  },
  {
    id: "demo-schedule-02",
    title: "与产品对齐记忆筛选范围",
    start_minute: 10 * 60 + 30,
    duration_minute: 30,
    source: "local",
    note: "线上",
  },
  {
    id: "demo-schedule-03",
    title: "午餐 · 与家人",
    start_minute: 12 * 60,
    duration_minute: 60,
    source: "calendar",
    note: "家中",
  },
  {
    id: "demo-schedule-04",
    title: "提醒：提交周报",
    start_minute: 15 * 60,
    duration_minute: 15,
    source: "alarm",
    note: "每周重复",
  },
  {
    id: "demo-schedule-05",
    title: "健身 · 记得带水杯",
    start_minute: 18 * 60 + 30,
    duration_minute: 60,
    source: "memo",
    note: "附近健身房",
  },
];

const START_HOUR = 8;
const END_HOUR = 20;
const HOUR_HEIGHT_PX = 64;
const TIMELINE_HEIGHT_PX = (END_HOUR - START_HOUR) * HOUR_HEIGHT_PX;
const HOURS = Array.from({ length: END_HOUR - START_HOUR + 1 }, (_, index) => START_HOUR + index);

const VIEW_OPTIONS: { label: string; icon: LucideIcon }[] = [
  { label: "日历", icon: CalendarDays },
  { label: "时间线", icon: List },
  { label: "甘特", icon: ChartBar },
];

const WEEKDAY_LABELS = ["日", "一", "二", "三", "四", "五", "六"];

function padTwo(value: number): string {
  return value < 10 ? `0${value}` : String(value);
}

function formatMinuteOfDay(minutes: number): string {
  return `${padTwo(Math.floor(minutes / 60))}:${padTwo(minutes % 60)}`;
}

export function SchedulePage() {
  const breakpoint = useBreakpoint();
  const [now] = useState(() => new Date());

  const now_minutes = now.getHours() * 60 + now.getMinutes();
  const clamped_now_minutes = Math.min(
    Math.max(now_minutes, START_HOUR * 60),
    END_HOUR * 60,
  );
  const now_top = ((clamped_now_minutes - START_HOUR * 60) / 60) * HOUR_HEIGHT_PX;
  const now_row_hour = Math.min(
    Math.max(Math.floor(clamped_now_minutes / 60), START_HOUR),
    END_HOUR - 1,
  );
  const is_narrow = breakpoint === "narrow";

  return (
    <div className="flex h-full min-h-0 flex-col bg-canvas">
      <PageHeader title="日程" subtitle="时间轴与待办视图" />

      <div className="min-h-0 flex-1 overflow-y-auto p-4 md:p-8">
        <div className="flex w-full flex-col gap-4">
          <div className="flex items-center gap-2.5 rounded-panel border border-accent/20 bg-accent-soft/50 p-4 text-[12.5px] text-accent-fg">
            <Info size={15} className="shrink-0" />
            <p className="min-w-0">
              日程与时间轴将在第三阶段接入（含外部日历、闹钟、备忘录汇总）。当前展示为静态示例布局。
            </p>
          </div>

          <div className="flex flex-wrap items-center gap-2">
            <span className="text-[12px] text-muted">视图</span>
            {VIEW_OPTIONS.map((option) => (
              <Button
                key={option.label}
                size="sm"
                variant="secondary"
                disabled
                className="rounded-full opacity-60"
              >
                <option.icon size={14} />
                {option.label}
              </Button>
            ))}
            <span className="text-[11.5px] text-muted">未开放（第三阶段）</span>
          </div>

          <section className="rounded-panel border border-line bg-bg shadow-card">
            <div className="flex flex-wrap items-center justify-between gap-2 border-b border-line/70 px-4 py-3">
              <div>
                <h2 className="text-[15px] font-medium tracking-[-0.01em] text-fg">
                  今天 · {now.getMonth() + 1}月{now.getDate()}日 周
                  {WEEKDAY_LABELS[now.getDay()]}
                </h2>
                <p className="text-[11.5px] text-muted">08:00–20:00 · 以下条目为示例</p>
              </div>
              <span className="rounded-full bg-canvas px-2 text-[10.5px] leading-5 text-muted">
                示例
              </span>
            </div>

            <div className="p-3 md:p-4">
              {is_narrow ? (
                <div className="flex flex-col">
                  {HOURS.map((hour) => {
                    const hour_items = DEMO_SCHEDULE_ITEMS.filter(
                      (item) => Math.floor(item.start_minute / 60) === hour,
                    );
                    const is_now_row = now_row_hour === hour;
                    return (
                      <div
                        key={hour}
                        className="flex min-h-8 gap-3 border-b border-line/60 py-1.5 last:border-b-0"
                      >
                        <span className="w-12 shrink-0 pt-0.5">
                          <span className="inline-flex rounded-full bg-accent-soft/60 px-1.5 text-[10.5px] leading-5 text-accent-fg">
                            {padTwo(hour)}:00
                          </span>
                        </span>
                        <div className="flex min-w-0 flex-1 flex-col gap-1.5">
                          {is_now_row ? (
                            <div className="flex items-center gap-2">
                              <span className="shrink-0 rounded-full bg-accent-soft px-2 text-[10px] leading-4 text-accent-fg">
                                现在 {formatMinuteOfDay(now_minutes)}
                              </span>
                              <span className="h-px flex-1 bg-accent" />
                            </div>
                          ) : null}
                          {hour_items.map((item) => (
                            <ScheduleEntryCard key={item.id} item={item} />
                          ))}
                        </div>
                      </div>
                    );
                  })}
                </div>
              ) : (
                <div className="flex">
                  <div className="relative w-14 shrink-0" style={{ height: TIMELINE_HEIGHT_PX }}>
                    {HOURS.map((hour) => (
                      <span
                        key={hour}
                        className="absolute right-2 -translate-y-1/2"
                        style={{ top: (hour - START_HOUR) * HOUR_HEIGHT_PX }}
                      >
                        <span className="inline-flex rounded-full bg-accent-soft/60 px-1.5 text-[10.5px] leading-5 text-accent-fg">
                          {padTwo(hour)}:00
                        </span>
                      </span>
                    ))}
                  </div>
                  <div
                    className="relative flex-1 border-l border-line"
                    style={{ height: TIMELINE_HEIGHT_PX }}
                  >
                    {HOURS.map((hour) => (
                      <div
                        key={hour}
                        className="absolute inset-x-0 border-t border-line/70"
                        style={{ top: (hour - START_HOUR) * HOUR_HEIGHT_PX }}
                      />
                    ))}

                    {DEMO_SCHEDULE_ITEMS.map((item) => {
                      const top =
                        ((item.start_minute - START_HOUR * 60) / 60) * HOUR_HEIGHT_PX;
                      const height = Math.max(
                        (item.duration_minute / 60) * HOUR_HEIGHT_PX,
                        44,
                      );
                      return (
                        <div
                          key={item.id}
                          className="absolute left-2 right-2"
                          style={{ top, height }}
                        >
                          <ScheduleEntryCard item={item} />
                        </div>
                      );
                    })}

                    <div
                      className="pointer-events-none absolute inset-x-0 z-10"
                      style={{ top: now_top }}
                    >
                      <div className="relative h-px bg-accent">
                        <span className="absolute -top-2 right-0 rounded-full bg-accent-soft px-2 text-[10px] leading-4 text-accent-fg">
                          现在 {formatMinuteOfDay(now_minutes)}
                        </span>
                      </div>
                    </div>
                  </div>
                </div>
              )}
            </div>
          </section>
        </div>
      </div>
    </div>
  );
}

function ScheduleEntryCard({ item }: { item: DemoScheduleItem }) {
  const style = SOURCE_STYLES[item.source];
  return (
    <div className="relative h-full overflow-hidden rounded-card border border-line bg-canvas/60 py-1.5 pl-3.5 pr-2.5">
      <span className={cn("absolute inset-y-0 left-0 w-[3px]", style.bar_class)} />
      <div className="flex min-w-0 items-center gap-1.5">
        <span
          className={cn(
            "shrink-0 rounded-full border px-2 text-[10.5px] leading-5",
            style.tag_class,
          )}
        >
          {style.label}
        </span>
        <span className="truncate text-[12px] font-medium text-fg">{item.title}</span>
      </div>
      <p className="truncate text-[11px] text-muted">
        {formatMinuteOfDay(item.start_minute)}–
        {formatMinuteOfDay(item.start_minute + item.duration_minute)} · {item.note}
      </p>
    </div>
  );
}

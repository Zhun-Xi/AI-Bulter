import { useMemo, useState } from "react";
import { Brain, Info, RotateCcw, Search, Trash2, X } from "lucide-react";
import { PageHeader } from "@/app/page_header";
import { formatRelativeTime } from "@/shared/lib/format_time";
import { useBreakpoint } from "@/shared/lib/use_breakpoint";
import { useAppStore } from "@/stores/app_store";
import { cn } from "@/shared/lib/cn";
import { Button } from "@/shared/ui/button";
import { EmptyState } from "@/shared/ui/empty_state";
import { IconButton } from "@/shared/ui/icon_button";
import { TextInput } from "@/shared/ui/text_input";
import {
  Dialog,
  DialogContent,
  DialogFooter,
  DialogHeader,
} from "@/shared/ui/dialog";
import {
  COGNITION_TYPE_LABELS,
  MOCK_MEMORY_RECORDS,
  SOURCE_LABELS,
} from "@/features/memory/mock_memory_records";
import type {
  MockCognitionType,
  MockMemoryRecord,
  MockMemorySource,
} from "@/features/memory/mock_memory_records";

const DAY_MS = 24 * 60 * 60 * 1000;

const TIME_RANGE_OPTIONS = [
  { value: "all", label: "全部时间" },
  { value: "last7", label: "近 7 天" },
  { value: "last30", label: "近 30 天" },
  { value: "older", label: "更早" },
] as const;

type TimeRange = (typeof TIME_RANGE_OPTIONS)[number]["value"];

const COGNITION_OPTIONS = Object.entries(COGNITION_TYPE_LABELS) as [
  MockCognitionType,
  string,
][];

const SOURCE_OPTIONS = Object.entries(SOURCE_LABELS) as [MockMemorySource, string][];

const PEOPLE_OPTIONS = Array.from(new Set(MOCK_MEMORY_RECORDS.map((record) => record.person)));

const SELECT_CLASS =
  "h-9 rounded-control border border-line bg-bg px-2 text-[13px] text-fg transition-[border-color,box-shadow] focus:border-accent/60 focus:outline-none focus:ring-3 focus:ring-accent/10";

function padTwo(value: number): string {
  return value < 10 ? `0${value}` : String(value);
}

function formatDateTime(timestamp: number): string {
  const date = new Date(timestamp);
  return `${date.getFullYear()}-${padTwo(date.getMonth() + 1)}-${padTwo(date.getDate())} ${padTwo(
    date.getHours(),
  )}:${padTwo(date.getMinutes())}`;
}

export function MemoryPage() {
  const breakpoint = useBreakpoint();
  const pushToast = useAppStore((state) => state.pushToast);

  const [records, setRecords] = useState<MockMemoryRecord[]>(MOCK_MEMORY_RECORDS);
  const [keyword, setKeyword] = useState("");
  const [cognition_type, setCognitionType] = useState<"all" | MockCognitionType>("all");
  const [person, setPerson] = useState<string>("all");
  const [source, setSource] = useState<"all" | MockMemorySource>("all");
  const [time_range, setTimeRange] = useState<TimeRange>("all");
  const [selected_id, setSelectedId] = useState<string | null>(null);
  const [delete_target, setDeleteTarget] = useState<MockMemoryRecord | null>(null);

  const has_active_filter =
    keyword.trim().length > 0 ||
    cognition_type !== "all" ||
    person !== "all" ||
    source !== "all" ||
    time_range !== "all";

  const filtered_records = useMemo(() => {
    const normalized_keyword = keyword.trim().toLowerCase();
    const now = Date.now();
    return records.filter((record) => {
      if (cognition_type !== "all" && record.cognitionType !== cognition_type) {
        return false;
      }
      if (person !== "all" && record.person !== person) {
        return false;
      }
      if (source !== "all" && record.source !== source) {
        return false;
      }
      if (time_range !== "all") {
        const age = now - record.occurredAt;
        if (time_range === "last7" && age > 7 * DAY_MS) {
          return false;
        }
        if (time_range === "last30" && age > 30 * DAY_MS) {
          return false;
        }
        if (time_range === "older" && age <= 30 * DAY_MS) {
          return false;
        }
      }
      if (normalized_keyword) {
        const haystack = [
          record.content,
          record.rawExcerpt,
          record.person,
          record.place ?? "",
          COGNITION_TYPE_LABELS[record.cognitionType],
        ]
          .join(" ")
          .toLowerCase();
        if (!haystack.includes(normalized_keyword)) {
          return false;
        }
      }
      return true;
    });
  }, [records, keyword, cognition_type, person, source, time_range]);

  const selected_record = records.find((record) => record.id === selected_id) ?? null;
  const selected_replaced_record = selected_record?.replacedBy
    ? records.find((record) => record.id === selected_record.replacedBy) ?? null
    : null;

  function resetFilters(): void {
    setKeyword("");
    setCognitionType("all");
    setPerson("all");
    setSource("all");
    setTimeRange("all");
  }

  function handleConfirmDelete(): void {
    if (!delete_target) {
      return;
    }
    setRecords((previous) => previous.filter((record) => record.id !== delete_target.id));
    if (selected_id === delete_target.id) {
      setSelectedId(null);
    }
    setDeleteTarget(null);
    pushToast("示例数据已删除（仅本地）");
  }

  function openRecord(record_id: string): void {
    setSelectedId(record_id);
  }

  return (
    <div className="flex h-full min-h-0 flex-col bg-canvas">
      <PageHeader title="记忆" subtitle="按认知类型、人物、时间段与来源查看记忆" />

      <div className="flex min-h-0 flex-1 flex-col gap-3 px-4 py-4 md:px-8 md:py-6">
        <div className="flex items-center gap-2.5 rounded-panel border border-accent/20 bg-accent-soft/50 p-3 text-[12.5px] text-accent-fg">
          <Info size={15} className="shrink-0" />
          <p className="min-w-0">示例数据 · 真实记忆库将在第二阶段接入</p>
        </div>

        <div className="rounded-panel border border-line bg-bg p-4 shadow-card">
          <div className="flex flex-wrap items-center gap-2">
            <div className="relative min-w-[180px] flex-1">
              <Search
                size={14}
                className="pointer-events-none absolute left-2.5 top-1/2 -translate-y-1/2 text-muted"
              />
              <TextInput
                value={keyword}
                placeholder="搜索内容、人物或原始出处"
                aria-label="搜索记忆"
                className="pl-8 text-[13px]"
                onChange={(event) => setKeyword(event.target.value)}
              />
            </div>
            <label className="flex items-center gap-1.5 text-[12px] text-muted">
              类型
              <select
                value={cognition_type}
                aria-label="按认知类型筛选"
                className={SELECT_CLASS}
                onChange={(event) =>
                  setCognitionType(event.target.value as "all" | MockCognitionType)
                }
              >
                <option value="all">全部</option>
                {COGNITION_OPTIONS.map(([value, label]) => (
                  <option key={value} value={value}>
                    {label}
                  </option>
                ))}
              </select>
            </label>
            <label className="flex items-center gap-1.5 text-[12px] text-muted">
              人物
              <select
                value={person}
                aria-label="按人物筛选"
                className={SELECT_CLASS}
                onChange={(event) => setPerson(event.target.value)}
              >
                <option value="all">全部</option>
                {PEOPLE_OPTIONS.map((option) => (
                  <option key={option} value={option}>
                    {option}
                  </option>
                ))}
              </select>
            </label>
            <label className="flex items-center gap-1.5 text-[12px] text-muted">
              来源
              <select
                value={source}
                aria-label="按来源筛选"
                className={SELECT_CLASS}
                onChange={(event) => setSource(event.target.value as "all" | MockMemorySource)}
              >
                <option value="all">全部</option>
                {SOURCE_OPTIONS.map(([value, label]) => (
                  <option key={value} value={value}>
                    {label}
                  </option>
                ))}
              </select>
            </label>
            <label className="flex items-center gap-1.5 text-[12px] text-muted">
              时间段
              <select
                value={time_range}
                aria-label="按时间段筛选"
                className={SELECT_CLASS}
                onChange={(event) => setTimeRange(event.target.value as TimeRange)}
              >
                {TIME_RANGE_OPTIONS.map((option) => (
                  <option key={option.value} value={option.value}>
                    {option.label}
                  </option>
                ))}
              </select>
            </label>
            <Button
              size="sm"
              variant="ghost"
              className="max-md:h-11"
              disabled={!has_active_filter}
              onClick={resetFilters}
            >
              <RotateCcw size={14} />
              重置
            </Button>
            <span className="ml-auto text-[11.5px] text-muted">
              共 {filtered_records.length} 条示例记忆
            </span>
          </div>
        </div>

        <div className="grid min-h-0 flex-1 gap-3 pb-1 md:grid-cols-[minmax(0,1fr)_320px]">
          <div className="min-h-0 overflow-y-auto rounded-panel border border-line bg-bg shadow-card">
            {filtered_records.length === 0 ? (
              <EmptyState
                icon={<Brain size={22} />}
                title="没有符合条件的记忆"
                description="试试更换关键词，或重置全部筛选条件。"
                action={
                  has_active_filter ? (
                    <Button size="sm" className="max-md:h-11" onClick={resetFilters}>
                      重置筛选
                    </Button>
                  ) : null
                }
              />
            ) : (
              <div className="flex flex-col divide-y divide-line/70">
                {filtered_records.map((record) => (
                  <button
                    key={record.id}
                    type="button"
                    onClick={() => setSelectedId(record.id)}
                    className={cn(
                      "w-full p-3.5 text-left transition-colors hover:bg-canvas",
                      selected_id === record.id &&
                        breakpoint !== "narrow" &&
                        "bg-canvas",
                    )}
                  >
                    <div className="flex items-start justify-between gap-2">
                      <p
                        className={cn(
                          "line-clamp-2 min-w-0 flex-1 text-[13px] leading-snug",
                          record.isActive ? "text-fg" : "text-muted",
                        )}
                      >
                        {record.content}
                      </p>
                      <span
                        className={cn(
                          "shrink-0 rounded-full px-2 text-[10.5px] leading-5",
                          record.isActive
                            ? "bg-accent-soft text-accent-fg"
                            : "bg-canvas text-muted",
                        )}
                      >
                        {record.isActive ? "有效" : "已失效"}
                      </span>
                    </div>
                    <div className="mt-2 flex flex-wrap items-center gap-x-3 gap-y-1 text-[11.5px] text-muted">
                      <span className="rounded-full bg-canvas px-2 text-[10.5px] leading-5">
                        {COGNITION_TYPE_LABELS[record.cognitionType]}
                      </span>
                      <span>{record.person}</span>
                      {record.place ? <span>{record.place}</span> : null}
                      <span>{SOURCE_LABELS[record.source]}</span>
                      <span>{formatRelativeTime(record.occurredAt)}</span>
                    </div>
                  </button>
                ))}
              </div>
            )}
          </div>

          {breakpoint !== "narrow" ? (
            <aside className="hidden min-h-0 overflow-y-auto md:block">
              {selected_record ? (
                <MemoryDetailPanel
                  record={selected_record}
                  replaced_record={selected_replaced_record}
                  on_close={() => setSelectedId(null)}
                  on_delete={setDeleteTarget}
                  on_open_record={openRecord}
                />
              ) : (
                <div className="flex h-full min-h-[200px] flex-col items-center justify-center gap-2 rounded-panel border border-line bg-bg p-4 text-center shadow-card">
                  <Brain size={20} className="text-muted" />
                  <p className="text-[12.5px] text-muted">从左侧选择一条记忆查看详情</p>
                </div>
              )}
            </aside>
          ) : null}
        </div>
      </div>

      {breakpoint === "narrow" ? (
        <Dialog
          open={selected_record !== null}
          onOpenChange={(open) => {
            if (!open) {
              setSelectedId(null);
            }
          }}
        >
          <DialogContent className="inset-0 h-full w-full max-w-none translate-x-0 translate-y-0 overflow-y-auto rounded-none border-0 p-4">
            {selected_record ? (
              <>
                <DialogHeader title="记忆详情" />
                <MemoryDetailPanel
                  record={selected_record}
                  replaced_record={selected_replaced_record}
                  on_delete={setDeleteTarget}
                  on_open_record={openRecord}
                  show_header={false}
                />
              </>
            ) : null}
          </DialogContent>
        </Dialog>
      ) : null}

      <Dialog
        open={delete_target !== null}
        onOpenChange={(open) => {
          if (!open) {
            setDeleteTarget(null);
          }
        }}
      >
        <DialogContent>
          <DialogHeader
            title="删除记忆"
            description="该操作仅影响当前页面的示例数据，不会改动真实记忆库，刷新页面后示例会恢复。"
          />
          <DialogFooter>
            <Button
              variant="secondary"
              className="max-md:h-11"
              onClick={() => setDeleteTarget(null)}
            >
              取消
            </Button>
            <Button variant="danger" className="max-md:h-11" onClick={handleConfirmDelete}>
              删除
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </div>
  );
}

interface MemoryDetailPanelProps {
  record: MockMemoryRecord;
  replaced_record: MockMemoryRecord | null;
  on_delete: (record: MockMemoryRecord) => void;
  on_open_record: (record_id: string) => void;
  on_close?: () => void;
  show_header?: boolean;
}

function MemoryDetailPanel({
  record,
  replaced_record,
  on_delete,
  on_open_record,
  on_close,
  show_header = true,
}: MemoryDetailPanelProps) {
  return (
    <section className="rounded-panel border border-line bg-bg p-4 shadow-card">
      {show_header ? (
        <div className="flex items-start justify-between gap-2">
          <h2 className="text-[15px] font-medium tracking-[-0.01em] text-fg">记忆详情</h2>
          {on_close ? (
            <IconButton label="关闭详情" size="sm" onClick={on_close}>
              <X size={15} />
            </IconButton>
          ) : null}
        </div>
      ) : null}

      <dl className="mt-3 divide-y divide-line/70 text-[13px]">
        <DetailRow label="认知类型" value={COGNITION_TYPE_LABELS[record.cognitionType]} />
        <DetailRow label="人物" value={record.person} />
        <DetailRow label="地点" value={record.place ?? "未记录"} />
        <DetailRow label="来源" value={SOURCE_LABELS[record.source]} />
        <DetailRow label="发生时间" value={formatDateTime(record.occurredAt)} />
        <DetailRow label="记录时间" value={formatDateTime(record.createdAt)} />
        <div className="flex items-start justify-between gap-4 py-2">
          <dt className="shrink-0 text-muted">状态</dt>
          <dd
            className={
              record.isActive
                ? "rounded-full bg-accent-soft px-2 text-[10.5px] leading-5 text-accent-fg"
                : "text-muted"
            }
          >
            {record.isActive ? "有效" : "已失效"}
          </dd>
        </div>
      </dl>

      <div className="mt-4">
        <h3 className="text-[12px] font-medium text-muted">内容</h3>
        <p className="mt-1 text-[13px] leading-relaxed text-fg">{record.content}</p>
      </div>

      {record.replacedBy ? (
        <div className="mt-4 rounded-card border border-line bg-canvas p-3">
          <p className="text-[12px] text-muted">已被一条更晚的新记忆替代</p>
          {replaced_record ? (
            <button
              type="button"
              onClick={() => on_open_record(replaced_record.id)}
              className="mt-1 line-clamp-2 block text-left text-[13px] text-accent hover:underline"
            >
              {replaced_record.content}
            </button>
          ) : (
            <p className="mt-1 text-[13px] text-muted">替代记录已不在当前示例数据中。</p>
          )}
        </div>
      ) : null}

      <div className="mt-4">
        <h3 className="text-[12px] font-medium text-muted">原始出处</h3>
        <blockquote className="mt-1.5 whitespace-pre-wrap rounded-card bg-canvas p-3 font-mono text-[11.5px] leading-relaxed text-muted">
          {record.rawExcerpt}
        </blockquote>
        <p className="mt-1.5 text-[11.5px] text-muted">
          来源：{SOURCE_LABELS[record.source]} · {formatDateTime(record.occurredAt)}
        </p>
      </div>

      <div className="mt-4 flex justify-end">
        <Button
          variant="danger"
          size="sm"
          className="max-md:h-11"
          onClick={() => on_delete(record)}
        >
          <Trash2 size={14} />
          删除
        </Button>
      </div>
    </section>
  );
}

function DetailRow({ label, value }: { label: string; value: string }) {
  return (
    <div className="flex items-start justify-between gap-4 py-2">
      <dt className="shrink-0 text-muted">{label}</dt>
      <dd className="min-w-0 text-right text-fg">{value}</dd>
    </div>
  );
}

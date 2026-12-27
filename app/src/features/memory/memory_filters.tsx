import { useState } from "react";
import { RotateCcw, SlidersHorizontal } from "lucide-react";
import type { MemoryCategory, MemorySource, MemoryStatus } from "@/types/domain";
import type { MemoryTimeRange } from "@/api/memory_api";
import { cn } from "@/shared/lib/cn";
import { Collapse } from "@/ui/primitives/collapse";
import { PillTrack, type PillItem } from "@/ui/primitives/pill_track";
import { SearchField } from "@/ui/primitives/search_field";
import { SelectDropdown } from "@/ui/primitives/select";

export const CATEGORY_LABELS: Record<MemoryCategory, string> = {
  profile: "个人资料",
  preference: "偏好",
  plan: "计划",
  procedure: "流程",
  fact: "事实",
  other: "其他",
};

export const SOURCE_LABELS: Record<MemorySource, string> = {
  dialog: "对话",
  document: "文档",
  manual: "手动",
  agent: "AI",
};

export const STATUS_LABELS: Record<MemoryStatus, string> = {
  active: "活跃",
  archived: "归档",
};

export const TIME_RANGE_LABELS: Record<MemoryTimeRange, string> = {
  all: "全部时间",
  last7: "近 7 天",
  last30: "近 30 天",
  older: "更早",
};

const CATEGORY_CHIPS: { value: MemoryCategory | "all"; label: string }[] = [
  { value: "all", label: "全部" },
  { value: "fact", label: CATEGORY_LABELS.fact },
  { value: "preference", label: CATEGORY_LABELS.preference },
  { value: "plan", label: CATEGORY_LABELS.plan },
  { value: "profile", label: CATEGORY_LABELS.profile },
  { value: "procedure", label: CATEGORY_LABELS.procedure },
  { value: "other", label: CATEGORY_LABELS.other },
];

const STATUS_PILL_ITEMS: PillItem<MemoryStatus | "all">[] = [
  { value: "all", label: "全部" },
  { value: "active", label: "活跃" },
  { value: "archived", label: "归档" },
];

export interface MemoryFilters {
  query: string;
  category: MemoryCategory | "all";
  source: MemorySource | "all";
  status: MemoryStatus | "all";
  time_range: MemoryTimeRange;
}

export const DEFAULT_MEMORY_FILTERS: MemoryFilters = {
  query: "",
  category: "all",
  source: "all",
  status: "all",
  time_range: "all",
};

export function hasActiveMemoryFilter(filters: MemoryFilters): boolean {
  return (
    filters.query.trim() !== "" ||
    filters.category !== "all" ||
    filters.source !== "all" ||
    filters.status !== "all" ||
    filters.time_range !== "all"
  );
}

function toOptions<T extends string>(labels: Record<T, string>): { value: string; label: string }[] {
  return (Object.keys(labels) as T[]).map((value) => ({ value, label: labels[value] }));
}

export interface MemoryFilterBarProps {
  filters: MemoryFilters;
  on_change: (filters: MemoryFilters) => void;
  on_reset: () => void;
  count_label: string;
  is_searching: boolean;
}

/**
 * 记忆列表筛选栏：
 * - 主行：搜索框 + 状态分段（PillTrack）+ 更多筛选切换钮；
 * - 次行：分类胶囊条 + 计数与按需出现的重置钮；
 * - 折叠行：低频的「来源」与「时间段」筛选。
 */
export function MemoryFilterBar({
  filters,
  on_change,
  on_reset,
  count_label,
  is_searching,
}: MemoryFilterBarProps) {
  const [is_advanced_open, setAdvancedOpen] = useState(false);
  const has_filter = hasActiveMemoryFilter(filters);
  const advanced_active_count =
    (filters.source !== "all" ? 1 : 0) + (filters.time_range !== "all" ? 1 : 0);

  return (
    <div className="flex flex-col gap-2.5 rounded-card bg-surface p-3 shadow-card">
      {/* 主行：搜索 + 状态分段 + 更多筛选 */}
      <div className="flex flex-wrap items-center gap-2">
        <SearchField
          value={filters.query}
          onChange={(query) => on_change({ ...filters, query })}
          aria_label="搜索记忆"
          placeholder="搜索记忆内容或原始出处"
          className="min-w-[180px] flex-1"
        />

        <div className="flex shrink-0 items-center gap-1.5 max-sm:w-full">
          <PillTrack
            aria_label="记忆状态筛选"
            value={filters.status}
            items={STATUS_PILL_ITEMS}
            onChange={(status) => on_change({ ...filters, status })}
            size="sm"
            className="w-[156px] max-sm:flex-1"
          />

          <button
            type="button"
            aria-expanded={is_advanced_open}
            aria-label="更多筛选条件"
            title="来源与时间段筛选"
            onClick={() => setAdvancedOpen((prev) => !prev)}
            className={cn(
              "relative inline-flex h-10 shrink-0 items-center justify-center gap-1.5 rounded-control px-3 text-[13px] transition-[background-color,color,transform] duration-[var(--duration-instant)] touch:min-h-11 fine:active:scale-[0.97]",
              is_advanced_open || advanced_active_count > 0
                ? "bg-accent-soft font-medium text-accent"
                : "bg-fg/[0.045] text-fg-soft hover:bg-fg/[0.075] hover:text-fg",
            )}
          >
            <SlidersHorizontal size={14} aria-hidden="true" />
            <span className="hidden sm:inline">筛选</span>
            {advanced_active_count > 0 ? (
              <span className="inline-flex size-4 items-center justify-center rounded-pill bg-accent text-[10.5px] font-medium tabular-nums text-accent-fg">
                {advanced_active_count}
              </span>
            ) : null}
          </button>
        </div>
      </div>

      {/* 次行：分类胶囊 + 统计与按需重置 */}
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div
          role="radiogroup"
          aria-label="记忆分类筛选"
          className="flex flex-wrap items-center gap-1.5"
        >
          {CATEGORY_CHIPS.map((chip) => {
            const selected = filters.category === chip.value;
            return (
              <button
                key={chip.value}
                type="button"
                role="radio"
                aria-checked={selected}
                onClick={() => on_change({ ...filters, category: chip.value })}
                className={cn(
                  "inline-flex h-7 items-center rounded-pill px-2.5 text-[12.5px] transition-[background-color,color,transform] duration-[var(--duration-instant)] touch:min-h-11 fine:active:scale-[0.97]",
                  selected
                    ? "bg-accent-soft font-medium text-accent"
                    : "bg-fg/[0.045] text-fg-soft hover:bg-fg/[0.075] hover:text-fg",
                )}
              >
                {chip.label}
              </button>
            );
          })}
        </div>

        <div className="ml-auto flex shrink-0 items-center gap-2">
          {has_filter ? (
            <button
              type="button"
              onClick={on_reset}
              className="inline-flex h-7 items-center gap-1 rounded-pill px-2 text-[12px] text-accent transition-colors duration-[var(--duration-instant)] hover:bg-accent-soft touch:min-h-11"
            >
              <RotateCcw size={12} aria-hidden="true" />
              重置
            </button>
          ) : null}
          <span className="tabular-nums text-[12px] text-muted">{count_label}</span>
        </div>
      </div>

      {/* 折叠区：来源与时间段 */}
      <Collapse open={is_advanced_open}>
        <div className="grid grid-cols-2 gap-2 border-t border-line pt-2.5">
          <SelectDropdown
            aria_label="来源"
            value={filters.source}
            options={[{ value: "all", label: "全部来源" }, ...toOptions(SOURCE_LABELS)]}
            onChange={(value) =>
              on_change({ ...filters, source: value as MemoryFilters["source"] })
            }
          />
          <SelectDropdown
            aria_label="时间段"
            value={filters.time_range}
            options={toOptions(TIME_RANGE_LABELS)}
            onChange={(value) =>
              on_change({ ...filters, time_range: value as MemoryTimeRange })
            }
          />
        </div>
      </Collapse>

      {is_searching ? (
        <p className="text-[12px] text-muted">语义搜索不可用，已降级为关键词搜索</p>
      ) : null}
    </div>
  );
}

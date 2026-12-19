import { RotateCcw, Search } from "lucide-react";
import type { MemoryCategory, MemorySource, MemoryStatus } from "@/types/domain";
import type { MemoryTimeRange } from "@/api/memory_api";
import { cn } from "@/shared/lib/cn";
import { Button } from "@/ui/primitives/button";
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

/** 记忆列表的筛选栏：关键词 + 分类 / 来源 / 状态 / 时间段。 */
export function MemoryFilterBar({
  filters,
  on_change,
  on_reset,
  count_label,
  is_searching,
}: MemoryFilterBarProps) {
  const has_filter = hasActiveMemoryFilter(filters);

  return (
    <div className="flex flex-col gap-2 rounded-card bg-surface p-3 shadow-card">
      <div className="relative">
        <Search
          size={15}
          className="pointer-events-none absolute left-3 top-1/2 -translate-y-1/2 text-muted"
        />
        <input
          type="search"
          value={filters.query}
          aria-label="搜索记忆"
          placeholder="搜索记忆内容或原始出处"
          onChange={(event) => on_change({ ...filters, query: event.target.value })}
          className={cn(
            "h-10 w-full touch:min-h-11 touch:text-[16px] rounded-control bg-hover pl-9 pr-3 text-[14px] text-fg",
            "placeholder:text-muted focus:outline-none focus:ring-2 focus:ring-accent-soft",
          )}
        />
      </div>

      <div className="grid grid-cols-2 gap-2 md:flex md:flex-wrap">
        <SelectDropdown
          aria_label="分类"
          className="max-md:flex-1"
          value={filters.category}
          options={[{ value: "all", label: "全部分类" }, ...toOptions(CATEGORY_LABELS)]}
          onChange={(value) =>
            on_change({ ...filters, category: value as MemoryFilters["category"] })
          }
        />
        <SelectDropdown
          aria_label="来源"
          className="max-md:flex-1"
          value={filters.source}
          options={[{ value: "all", label: "全部来源" }, ...toOptions(SOURCE_LABELS)]}
          onChange={(value) =>
            on_change({ ...filters, source: value as MemoryFilters["source"] })
          }
        />
        <SelectDropdown
          aria_label="状态"
          className="max-md:flex-1"
          value={filters.status}
          options={[{ value: "all", label: "全部状态" }, ...toOptions(STATUS_LABELS)]}
          onChange={(value) =>
            on_change({ ...filters, status: value as MemoryFilters["status"] })
          }
        />
        <SelectDropdown
          aria_label="时间段"
          className="max-md:flex-1"
          value={filters.time_range}
          options={toOptions(TIME_RANGE_LABELS)}
          onChange={(value) =>
            on_change({ ...filters, time_range: value as MemoryTimeRange })
          }
        />
      </div>

      <div className="flex items-center gap-2">
        <Button
          size="sm"
          variant="ghost"
          disabled={!has_filter}
          onClick={on_reset}
          className="shrink-0"
        >
          <RotateCcw size={13} />
          重置
        </Button>
        <span className="min-w-0 flex-1 truncate text-right text-[12px] text-muted">
          {count_label}
        </span>
      </div>

      {is_searching ? (
        <p className="text-[12px] text-muted">语义搜索不可用，已降级为关键词搜索</p>
      ) : null}
    </div>
  );
}

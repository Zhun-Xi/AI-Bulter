import { useState } from "react";
import { ChevronDown, ChevronRight, Wrench } from "lucide-react";
import type { ToolCallPreview } from "@/types/domain";
import { cn } from "@/shared/lib/cn";

export interface ToolCallCardProps {
  tool_call: ToolCallPreview;
}

/** mock 工具调用卡片：展示名称、参数与结果预览，不发起真实执行。 */
export function ToolCallCard({ tool_call }: ToolCallCardProps) {
  const [is_expanded, setExpanded] = useState(false);

  return (
    <div className="mt-1 w-full max-w-full rounded-card border border-line bg-canvas/60 px-3 py-2">
      <div className="flex items-center gap-1.5">
        <Wrench size={12} className="shrink-0 text-muted" />
        <span className="min-w-0 flex-1 truncate font-mono text-[11.5px] text-fg">
          {tool_call.name}
        </span>
        <span className="shrink-0 rounded-full bg-bg px-1.5 text-[10px] leading-4 text-muted">
          示例
        </span>
      </div>

      <button
        type="button"
        aria-expanded={is_expanded}
        aria-label={is_expanded ? "收起工具参数" : "展开工具参数"}
        onClick={() => setExpanded((value) => !value)}
        className="mt-1 flex w-full items-start gap-1 rounded-control text-left hover:bg-bg"
      >
        {is_expanded ? (
          <ChevronDown size={13} className="mt-0.5 shrink-0 text-muted" />
        ) : (
          <ChevronRight size={13} className="mt-0.5 shrink-0 text-muted" />
        )}
        <code
          className={cn(
            "min-w-0 flex-1 font-mono text-[11px] text-muted",
            is_expanded ? "whitespace-pre-wrap break-all" : "truncate",
          )}
        >
          {tool_call.argumentsJson}
        </code>
      </button>

      <p className="mt-1 text-[11px] text-muted">
        结果预览：{tool_call.resultPreview ?? "（无）"}
      </p>
    </div>
  );
}

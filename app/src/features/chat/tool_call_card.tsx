import { useState } from "react";
import { ChevronDown, ChevronRight, Wrench } from "lucide-react";
import type {
  ToolApprovalDecision,
  ToolCallStatus,
  ToolCallView,
} from "@/types/domain";
import { cn } from "@/shared/lib/cn";
import { Button } from "@/shared/ui/button";

const STATUS_LABEL: Record<ToolCallStatus, string> = {
  running: "执行中",
  awaiting_approval: "等待确认",
  success: "成功",
  error: "失败",
  denied: "已拒绝",
  cancelled: "已取消",
};

const STATUS_TONE: Record<ToolCallStatus, string> = {
  running: "bg-bg text-muted",
  awaiting_approval: "bg-accent-soft text-accent-fg",
  success: "bg-accent-soft text-accent-fg",
  error: "bg-danger/10 text-danger",
  denied: "bg-bg text-muted",
  cancelled: "bg-bg text-muted",
};

export interface ToolCallCardProps {
  tool_call: ToolCallView;
  /** 仅当该调用是当前待审批项时由上层注入；卡片不直接访问 store。 */
  on_resolve_approval?: (decision: ToolApprovalDecision) => Promise<boolean>;
}

/** 助手消息内的工具轨迹卡片：状态、参数、结果与审批操作。 */
export function ToolCallCard({ tool_call, on_resolve_approval }: ToolCallCardProps) {
  const [is_expanded, setExpanded] = useState(false);
  const [is_submitting, setSubmitting] = useState(false);
  const is_awaiting_approval = tool_call.status === "awaiting_approval";
  const duration_text = formatDuration(tool_call.startedAt, tool_call.finishedAt);
  const arguments_text = tool_call.argumentsJson.trim() || "（等待参数）";

  async function handleDecision(decision: ToolApprovalDecision): Promise<void> {
    if (!on_resolve_approval || is_submitting) {
      return;
    }
    setSubmitting(true);
    const succeeded = await on_resolve_approval(decision);
    // 失败时恢复按钮，用户可重试；成功后等待状态事件刷新卡片。
    if (!succeeded) {
      setSubmitting(false);
    }
  }

  return (
    <div className="mt-1 w-full max-w-full rounded-card border border-line bg-canvas/60 px-3 py-2">
      <div className="flex items-center gap-1.5">
        <Wrench size={12} className="shrink-0 text-muted" />
        <span className="min-w-0 flex-1 truncate font-mono text-[11.5px] text-fg">
          {tool_call.toolName || "工具调用"}
        </span>
        {tool_call.serverId ? (
          <span
            className="max-w-[45%] shrink-0 truncate font-mono text-[10.5px] text-muted"
            title={tool_call.serverId}
          >
            {tool_call.serverId}
          </span>
        ) : null}
        {duration_text ? (
          <span className="shrink-0 text-[10.5px] text-muted">{duration_text}</span>
        ) : null}
        <span
          className={cn(
            "shrink-0 rounded-full px-1.5 text-[10px] leading-4",
            STATUS_TONE[tool_call.status],
          )}
        >
          {STATUS_LABEL[tool_call.status]}
        </span>
      </div>

      <button
        type="button"
        aria-expanded={is_expanded}
        aria-label={is_expanded ? "收起工具参数与结果" : "展开工具参数与结果"}
        onClick={() => setExpanded((value) => !value)}
        className="mt-1 flex min-h-11 w-full items-start gap-1 rounded-control py-1 text-left hover:bg-bg"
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
          {arguments_text}
        </code>
      </button>

      {is_expanded && tool_call.resultPreview !== null ? (
        <div className="mt-1 rounded-control bg-bg px-2 py-1.5">
          <p className="text-[10.5px] text-muted">结果预览</p>
          <pre className="mt-0.5 whitespace-pre-wrap break-all font-mono text-[11px] text-fg">
            {tool_call.resultPreview || "（空）"}
          </pre>
        </div>
      ) : null}

      {tool_call.errorMessage ? (
        <p className="mt-1 whitespace-pre-wrap break-words text-[11px] text-danger">
          {tool_call.errorMessage}
        </p>
      ) : null}

      {is_awaiting_approval ? (
        <div className="mt-2 flex flex-wrap items-center gap-1.5 border-t border-line/70 pt-2">
          <Button
            variant="primary"
            className="min-h-11 px-3"
            disabled={is_submitting || !on_resolve_approval}
            onClick={() => void handleDecision("allow_once")}
          >
            允许本次
          </Button>
          <Button
            variant="secondary"
            className="min-h-11 px-3"
            disabled={is_submitting || !on_resolve_approval}
            onClick={() => void handleDecision("always_allow")}
          >
            始终允许
          </Button>
          <Button
            variant="danger"
            className="min-h-11 px-3"
            disabled={is_submitting || !on_resolve_approval}
            onClick={() => void handleDecision("deny")}
          >
            拒绝
          </Button>
          {is_submitting ? (
            <span className="text-[11px] text-muted">提交中…</span>
          ) : null}
        </div>
      ) : null}
    </div>
  );
}

function formatDuration(started_at: number, finished_at: number | null): string | null {
  if (!started_at || finished_at === null || finished_at < started_at) {
    return null;
  }
  const elapsed_ms = finished_at - started_at;
  if (elapsed_ms < 1000) {
    return `${elapsed_ms}ms`;
  }
  return `${(elapsed_ms / 1000).toFixed(1)}s`;
}

import { useState } from "react";
import { ChevronRight, Wrench } from "lucide-react";
import type {
  ToolApprovalDecision,
  ToolCallStatus,
  ToolCallView,
} from "@/types/domain";
import { cn } from "@/shared/lib/cn";
import { Button } from "@/shared/ui/button";
import { Collapse } from "@/shared/ui/collapse";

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
  awaiting_approval: "bg-canvas text-muted",
  success: "bg-canvas text-muted",
  error: "bg-danger/10 text-danger",
  denied: "bg-bg text-muted",
  cancelled: "bg-bg text-muted",
};

/** 内置记忆工具的友好名称，避免把开发者工具名直接抛给用户。 */
const BUILTIN_MEMORY_TOOL_LABEL: Record<string, string> = {
  search_memory: "查找记忆",
  list_memories: "浏览记忆",
  search_evidence: "查找原始依据",
  add_memory: "记住一条信息",
  update_memory: "更新记忆",
  delete_memory: "删除记忆",
};

const SUMMARY_MAX_CHARS = 80;

export interface ToolCallCardProps {
  tool_call: ToolCallView;
  /** 仅当该调用是当前待审批项时由上层注入；卡片不直接访问 store。 */
  on_resolve_approval?: (decision: ToolApprovalDecision) => Promise<boolean>;
  /** 待审批时展示的内容摘要；删除记忆等敏感操作会带上。 */
  approval_summary?: string | null;
}

/** 助手消息内的工具轨迹卡片：状态、人类可读摘要、技术详情与审批操作。 */
export function ToolCallCard({
  tool_call,
  on_resolve_approval,
  approval_summary,
}: ToolCallCardProps) {
  const [is_expanded, setExpanded] = useState(false);
  const [is_submitting, setSubmitting] = useState(false);
  const is_awaiting_approval = tool_call.status === "awaiting_approval";
  const is_builtin_memory = tool_call.serverId === "builtin-memory";
  // 删除记忆强制逐次审批：不提供「始终允许」，避免长期放行敏感操作。
  const is_memory_delete = is_builtin_memory && tool_call.toolName === "delete_memory";
  const argument_record = parseToolArguments(tool_call.argumentsJson);
  const arguments_text = tool_call.argumentsJson.trim() || "（等待参数）";
  const display_name = resolveToolDisplayName(tool_call, is_builtin_memory);
  const summary_text = buildToolSummary(
    tool_call,
    argument_record,
    is_builtin_memory,
    approval_summary ?? tool_call.approvalSummary ?? null,
  );
  const duration_text = formatExecutionDuration(tool_call);
  const approval_wait_text = formatApprovalWait(tool_call);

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
    <div className="mt-1 w-full max-w-full scroll-mt-4 rounded-card border border-line bg-canvas/60 px-3 py-2">
      <div className="flex min-w-0 items-center gap-1.5">
        <Wrench size={12} className="shrink-0 text-muted" />
        <span className="min-w-0 flex-1 truncate text-[12px] text-fg">
          {display_name}
        </span>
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
        aria-label={is_expanded ? "收起工具详情" : "展开工具详情"}
        onClick={() => setExpanded((value) => !value)}
        className="mt-1 flex min-h-11 w-full min-w-0 items-start gap-1 rounded-control py-1 text-left hover:bg-bg"
      >
        <ChevronRight
          size={13}
          className={cn(
            "mt-0.5 shrink-0 text-muted transition-transform duration-200",
            is_expanded && "rotate-90",
          )}
        />
        <span
          className={cn(
            "min-w-0 flex-1 text-[12px] leading-relaxed text-muted",
            is_expanded ? "break-words" : "truncate",
          )}
        >
          {summary_text}
        </span>
      </button>

      <Collapse open={is_expanded}>
        <div className="mt-1 min-w-0 rounded-control bg-bg px-2 py-1.5">
          <p className="text-[10.5px] text-muted">技术详情</p>
          <dl className="mt-1 grid grid-cols-[auto_minmax(0,1fr)] gap-x-2 gap-y-0.5 text-[11px]">
            <dt className="text-muted">模型可见名</dt>
            <dd className="min-w-0 break-all text-fg">{tool_call.modelName || "—"}</dd>
            <dt className="text-muted">服务器</dt>
            <dd className="min-w-0 break-all text-fg">{tool_call.serverId || "—"}</dd>
            <dt className="text-muted">执行耗时</dt>
            <dd className="text-fg">{duration_text}</dd>
            {approval_wait_text ? (
              <>
                <dt className="text-muted">审批等待</dt>
                <dd className="text-fg">{approval_wait_text}</dd>
              </>
            ) : null}
          </dl>
          <div className="mt-1.5">
            <p className="text-[10.5px] text-muted">原始参数</p>
            <pre className="mt-0.5 whitespace-pre-wrap break-all font-mono text-[11px] text-fg">
              {arguments_text}
            </pre>
          </div>
          {tool_call.resultPreview !== null ? (
            <div className="mt-1.5">
              <p className="text-[10.5px] text-muted">结果预览</p>
              <pre className="mt-0.5 whitespace-pre-wrap break-all font-mono text-[11px] text-fg">
                {tool_call.resultPreview || "（空）"}
              </pre>
            </div>
          ) : null}
        </div>
      </Collapse>

      {tool_call.errorMessage ? (
        <p className="mt-1 whitespace-pre-wrap break-words text-[11px] text-danger">
          {tool_call.errorMessage}
        </p>
      ) : null}

      {is_awaiting_approval ? (
        <div className="mt-2 border-t border-line/70 pt-2">
          {approval_summary ?? tool_call.approvalSummary ? (
            <div className="rounded-control border border-line bg-bg px-2.5 py-2 text-[12px] leading-relaxed break-words text-fg">
              {approval_summary ?? tool_call.approvalSummary}
            </div>
          ) : null}
          {/*
            手机上按钮等分铺满一行（两个各半、三个各三分之一），比挤在左下角好按；
            「提交中…」放不下时自动换到下一行。桌面保持内容宽度。
          */}
          <div
            className={cn(
              "flex flex-wrap items-center gap-1.5",
              approval_summary && "mt-2",
            )}
          >
            <Button
              variant="primary"
              className="min-h-11 px-3 whitespace-nowrap max-md:min-w-[30%] max-md:flex-1 max-md:basis-0 max-md:px-2"
              disabled={is_submitting || !on_resolve_approval}
              onClick={() => void handleDecision("allow_once")}
            >
              允许本次
            </Button>
            {is_memory_delete ? null : (
              <Button
                variant="secondary"
                className="min-h-11 px-3 whitespace-nowrap max-md:min-w-[30%] max-md:flex-1 max-md:basis-0 max-md:px-2"
                disabled={is_submitting || !on_resolve_approval}
                onClick={() => void handleDecision("always_allow")}
              >
                始终允许
              </Button>
            )}
            <Button
              variant="danger"
              className="min-h-11 px-3 whitespace-nowrap max-md:min-w-[30%] max-md:flex-1 max-md:basis-0 max-md:px-2"
              disabled={is_submitting || !on_resolve_approval}
              onClick={() => void handleDecision("deny")}
            >
              拒绝
            </Button>
            {is_submitting ? (
              <span className="text-[11px] text-muted">提交中…</span>
            ) : null}
          </div>
        </div>
      ) : null}
    </div>
  );
}

function resolveToolDisplayName(
  tool_call: ToolCallView,
  is_builtin_memory: boolean,
): string {
  if (is_builtin_memory) {
    const label = BUILTIN_MEMORY_TOOL_LABEL[tool_call.toolName];
    if (label) {
      return label;
    }
  }
  return formatToolName(tool_call.toolName);
}

/** 未知工具把下划线转空格并首字母大写，不暴露 serverId / modelName。 */
function formatToolName(tool_name: string): string {
  const spaced = tool_name.replace(/_/g, " ").trim();
  if (!spaced) {
    return "工具调用";
  }
  return spaced.charAt(0).toUpperCase() + spaced.slice(1);
}

function parseToolArguments(
  arguments_json: string,
): Record<string, unknown> | null {
  const trimmed = arguments_json.trim();
  if (!trimmed) {
    return null;
  }
  try {
    const parsed: unknown = JSON.parse(trimmed);
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
      return parsed as Record<string, unknown>;
    }
    return null;
  } catch {
    return null;
  }
}

function readToolArgumentText(
  argument_record: Record<string, unknown> | null,
  key: string,
): string {
  const value = argument_record?.[key];
  return typeof value === "string" ? value.trim() : "";
}

/**
 * 从工具结果 JSON 里读人类可读摘要。
 *
 * 后端 `delete_memory` 返回 `{ summary: "已删除：<内容>" }`，历史回放时
 * 审批摘要字段可能缺失，这里作为第二来源，避免界面退化成裸 UUID。
 */
function readResultSummary(result_preview: string | null): string | null {
  if (!result_preview) {
    return null;
  }
  const parsed = parseToolArguments(result_preview);
  const summary = parsed?.summary;
  if (typeof summary !== "string") {
    return null;
  }
  const trimmed = summary.trim();
  return trimmed ? trimmed : null;
}

/**
 * 执行耗时：把审批等待从工具耗时里剔除。
 *
 * `startedAt` 在审批前就写入，直接相减会把用户思考的时间算进去（实测有 36.7s）。
 * 有审批时以 `approvalResolvedAt` 为执行起点；等待时长单独返回，供技术详情展示。
 */
function formatExecutionDuration(tool_call: ToolCallView): string {
  const finished_at = tool_call.finishedAt;
  if (!finished_at) {
    return "—";
  }
  const execution_start =
    tool_call.approvalResolvedAt ?? tool_call.startedAt;
  return formatDuration(execution_start, finished_at) ?? "—";
}

/** 审批等待时长；无审批时返回 null。 */
function formatApprovalWait(tool_call: ToolCallView): string | null {
  const requested = tool_call.approvalRequestedAt;
  const resolved = tool_call.approvalResolvedAt;
  if (!requested || !resolved) {
    return null;
  }
  return formatDuration(requested, resolved);
}

function findFirstStringArgument(
  argument_record: Record<string, unknown> | null,
): string {
  if (!argument_record) {
    return "";
  }
  for (const value of Object.values(argument_record)) {
    if (typeof value === "string" && value.trim()) {
      return value.trim();
    }
  }
  return "";
}

function buildToolSummary(
  tool_call: ToolCallView,
  argument_record: Record<string, unknown> | null,
  is_builtin_memory: boolean,
  approval_summary: string | null | undefined,
): string {
  if (!is_builtin_memory) {
    return buildGenericToolSummary(tool_call, argument_record);
  }
  switch (tool_call.toolName) {
    case "search_memory":
    case "search_evidence": {
      const query = readToolArgumentText(argument_record, "query");
      return query ? `查询「${truncateText(query, SUMMARY_MAX_CHARS)}」` : "查询记忆";
    }
    case "add_memory": {
      const content = readToolArgumentText(argument_record, "content");
      return content
        ? `内容「${truncateText(content, SUMMARY_MAX_CHARS)}」`
        : "新增一条记忆";
    }
    case "update_memory": {
      const content = readToolArgumentText(argument_record, "content");
      if (content) {
        return `更新为「${truncateText(content, SUMMARY_MAX_CHARS)}」`;
      }
      if (approval_summary) {
        return approval_summary;
      }
      // 不暴露内部 id；回放时摘要来自持久化字段或结果 JSON。
      const result_summary = readResultSummary(tool_call.resultPreview);
      return result_summary
        ? `已更新：${truncateText(result_summary, SUMMARY_MAX_CHARS)}`
        : "更新一条记忆";
    }
    case "delete_memory": {
      // 优先级：审批摘要 → 结果里的摘要 → 兜底文案，永不拼接内部 id。
      return (
        approval_summary ??
        readResultSummary(tool_call.resultPreview) ??
        "删除一条记忆"
      );
    }
    case "list_memories":
      return "浏览记忆列表";
    default:
      return buildGenericToolSummary(tool_call, argument_record);
  }
}

function buildGenericToolSummary(
  tool_call: ToolCallView,
  argument_record: Record<string, unknown> | null,
): string {
  const first_value = findFirstStringArgument(argument_record);
  if (!first_value) {
    return "查看参数";
  }
  const tool_name = tool_call.toolName || "工具调用";
  return `${tool_name}：${truncateText(first_value, SUMMARY_MAX_CHARS)}`;
}

function truncateText(text: string, max_chars: number): string {
  const chars = Array.from(text);
  if (chars.length <= max_chars) {
    return text;
  }
  return `${chars.slice(0, max_chars).join("")}…`;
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

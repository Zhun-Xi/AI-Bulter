import { useEffect, useState } from "react";
import { ChevronRight, Trash2, Wrench } from "lucide-react";
import type {
  MemoryRecord,
  ScheduleRecord,
  ToolApprovalDecision,
  ToolCallStatus,
  ToolCallView,
} from "@/types/domain";
import { getMemory } from "@/api/memory_api";
import { getSchedule } from "@/api/schedule_api";
import { cn } from "@/shared/lib/cn";
import { CATEGORY_LABELS, STATUS_LABELS } from "@/features/memory/memory_filters";
import { SCHEDULE_KIND_LABELS } from "@/features/schedule/schedule_format";
import { Button } from "@/ui/primitives/button";
import { Collapse } from "@/ui/primitives/collapse";
import {
  MESSAGE_CARD_ICON_TILE_CLASS,
  MESSAGE_CARD_ROW_CLASS,
  MESSAGE_CARD_TAG_CLASS,
  messageCardClass,
} from "./message_card_style";

const STATUS_LABEL: Record<ToolCallStatus, string> = {
  running: "执行中",
  awaiting_approval: "等待确认",
  success: "成功",
  error: "失败",
  denied: "已拒绝",
  cancelled: "已取消",
};

const STATUS_TONE: Record<ToolCallStatus, string> = {
  running: "bg-accent-soft text-accent",
  awaiting_approval: "bg-accent-soft text-accent",
  success: "bg-hover text-fg-soft",
  error: "bg-danger-soft text-danger",
  denied: "bg-hover text-fg-soft",
  cancelled: "bg-hover text-fg-soft",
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
  const [target_memory, setTargetMemory] = useState<MemoryRecord | null>(null);
  const [target_schedule, setTargetSchedule] = useState<ScheduleRecord | null>(null);
  const is_awaiting_approval = tool_call.status === "awaiting_approval";
  const is_builtin_memory = tool_call.serverId === "builtin-memory";
  // 内置工具特判必须同时校验 serverId，避免外部 MCP / 脚本同名工具串台查本地库。
  const is_delete_memory =
    tool_call.serverId === "builtin-memory" && tool_call.toolName === "delete_memory";
  const is_delete_schedule =
    tool_call.serverId === "builtin-schedule" && tool_call.toolName === "delete_schedule";
  // 是否提供「始终允许」由后端审批声明决定：优先用实时下发的 canAllowAlways，
  // 旧持久化数据缺该字段时回退用 alwaysAsk 判断。
  const can_always_allow =
    tool_call.canAllowAlways ?? (tool_call.alwaysAsk !== true);
  const argument_record = parseToolArguments(tool_call.argumentsJson);
  const arguments_text = tool_call.argumentsJson.trim() || "（等待参数）";
  const display_name = resolveToolDisplayName(tool_call, is_builtin_memory);
  const full_approval_summary = approval_summary ?? tool_call.approvalSummary ?? null;
  const summary_text = buildToolSummary(
    tool_call,
    argument_record,
    is_builtin_memory,
    full_approval_summary,
  );
  const duration_text = formatExecutionDuration(tool_call);
  const approval_wait_text = formatApprovalWait(tool_call);
  const has_target_preview = is_awaiting_approval && Boolean(full_approval_summary);

  // 审批卡优先展示真实目标对象（记忆内容 / 日程标题）而非一段 summary 文字。
  useEffect(() => {
    if (!is_awaiting_approval || (!is_delete_memory && !is_delete_schedule)) {
      return;
    }
    const id = typeof argument_record?.id === "string" ? argument_record.id.trim() : "";
    if (!id) {
      return;
    }
    setTargetMemory(null);
    setTargetSchedule(null);
    let cancelled = false;
    if (is_delete_memory) {
      void getMemory(id)
        .then((detail) => {
          if (!cancelled) {
            setTargetMemory(detail.memory);
          }
        })
        .catch(() => {});
    } else {
      void getSchedule(id)
        .then((record) => {
          if (!cancelled) {
            setTargetSchedule(record);
          }
        })
        .catch(() => {});
    }
    return () => {
      cancelled = true;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [is_awaiting_approval, is_delete_memory, is_delete_schedule, tool_call.argumentsJson]);

  const target_label = is_delete_memory
    ? "将被删除的记忆"
    : is_delete_schedule
      ? "将被删除的日程"
      : "操作内容";
  const target_content =
    target_memory?.content ??
    target_schedule?.title ??
    strip_approval_prefix(full_approval_summary ?? "");
  const target_tags: Array<{ label: string; tone: "danger" | "neutral" }> = [];
  if (target_memory) {
    target_tags.push({ label: CATEGORY_LABELS[target_memory.category], tone: "danger" });
    target_tags.push({ label: STATUS_LABELS[target_memory.status], tone: "neutral" });
  } else if (target_schedule) {
    target_tags.push({ label: SCHEDULE_KIND_LABELS[target_schedule.kind], tone: "danger" });
    target_tags.push({
      label: target_schedule.status === "done" ? "已完成" : "未完成",
      tone: "neutral",
    });
  } else if (is_delete_memory) {
    target_tags.push({ label: "记忆", tone: "danger" });
  } else if (is_delete_schedule) {
    target_tags.push({ label: "日程", tone: "danger" });
  }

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
    <div className={cn(messageCardClass("approval"), "w-full max-w-full scroll-mt-4")}>
      <header className="flex min-w-0 items-center justify-between gap-2">
        <span className="flex min-w-0 items-center gap-2">
          <span className={cn(MESSAGE_CARD_ICON_TILE_CLASS, "bg-hover text-fg-soft")}>
            <Wrench size={15} />
          </span>
          <span className="min-w-0 truncate text-[14px] font-semibold leading-[1.4] text-fg">
            {display_name}
          </span>
        </span>
        <span
          className={cn(
            "shrink-0 rounded-pill px-2 py-0.5 text-[10.5px] font-medium leading-4",
            STATUS_TONE[tool_call.status],
          )}
        >
          {STATUS_LABEL[tool_call.status]}
        </span>
      </header>

      {has_target_preview ? (
        <div className="mt-2.5 flex flex-col gap-1.5 rounded-control bg-danger-soft px-3 py-2">
          <span className="inline-flex items-center gap-1.5 text-[11px] font-medium leading-4 text-danger">
            <Trash2 size={12} />
            {target_label}
          </span>
          <span className="whitespace-pre-wrap break-words text-[13.5px] leading-relaxed text-fg">
            {target_content}
          </span>
          {target_tags.length > 0 ? (
            <span className="flex flex-wrap items-center gap-1.5">
              {target_tags.map((tag) => (
                <span
                  key={tag.label}
                  className={cn(
                    MESSAGE_CARD_TAG_CLASS,
                    "bg-surface/75",
                    tag.tone === "danger" ? "text-danger" : "text-fg-soft",
                  )}
                >
                  {tag.label}
                </span>
              ))}
            </span>
          ) : null}
        </div>
      ) : null}

      {tool_call.errorMessage ? (
        <p className="mt-2 whitespace-pre-wrap break-words text-[11.5px] text-danger">
          {tool_call.errorMessage}
        </p>
      ) : null}

      {is_awaiting_approval ? (
        <div className={cn("mt-2.5", !has_target_preview && "rounded-control bg-hover/65 px-3 py-2")}>
          {/*
            手机上按钮等分铺满一行（两个各半、三个各三分之一），比挤在左下角好按；
            「提交中…」放不下时自动换到下一行。桌面保持内容宽度。
          */}
          <div className="flex flex-wrap items-center gap-1.5">
            <Button
              variant="primary"
              className="min-h-11 px-3 whitespace-nowrap max-md:min-w-[30%] max-md:flex-1 max-md:basis-0 max-md:px-2"
              disabled={is_submitting || !on_resolve_approval}
              onClick={() => void handleDecision("allow_once")}
            >
              允许本次
            </Button>
            {can_always_allow ? (
              <Button
                variant="secondary"
                className="min-h-11 px-3 whitespace-nowrap max-md:min-w-[30%] max-md:flex-1 max-md:basis-0 max-md:px-2"
                disabled={is_submitting || !on_resolve_approval}
                onClick={() => void handleDecision("always_allow")}
              >
                始终允许
              </Button>
            ) : null}
            <Button
              variant="danger"
              className="min-h-11 px-3 whitespace-nowrap max-md:min-w-[30%] max-md:flex-1 max-md:basis-0 max-md:px-2"
              disabled={is_submitting || !on_resolve_approval}
              onClick={() => void handleDecision("deny")}
            >
              拒绝
            </Button>
            {is_submitting ? <span className="text-[11.5px] text-muted">提交中…</span> : null}
          </div>
        </div>
      ) : null}

      <button
        type="button"
        aria-expanded={is_expanded}
        aria-label={is_expanded ? "收起工具详情" : "展开工具详情"}
        onClick={() => setExpanded((value) => !value)}
        className="mt-2 flex min-h-11 w-full min-w-0 items-start gap-1 rounded-control py-1 text-left"
      >
        <ChevronRight
          size={13}
          className={cn(
            "mt-0.5 shrink-0 text-muted transition-transform duration-[var(--duration-quick)]",
            is_expanded && "rotate-90",
          )}
        />
        <span
          className={cn(
            "min-w-0 flex-1 text-[12.5px] leading-relaxed text-fg-soft",
            is_expanded ? "break-words" : "truncate",
          )}
        >
          {has_target_preview ? "查看技术详情" : summary_text}
        </span>
      </button>

      <Collapse open={is_expanded}>
        <div className={cn(MESSAGE_CARD_ROW_CLASS, "mt-1 min-w-0")}>
          <p className="text-[11px] text-muted">技术详情</p>
          <dl className="mt-1 grid grid-cols-[auto_minmax(0,1fr)] gap-x-2 gap-y-0.5 text-[11.5px]">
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
            <p className="text-[11px] text-muted">原始参数</p>
            <pre className="mt-0.5 whitespace-pre-wrap break-all font-mono text-[11.5px] text-fg">
              {arguments_text}
            </pre>
          </div>
          {tool_call.resultPreview !== null ? (
            <div className="mt-1.5">
              <p className="text-[11px] text-muted">结果预览</p>
              <pre className="mt-0.5 whitespace-pre-wrap break-all font-mono text-[11.5px] text-fg">
                {tool_call.resultPreview || "（空）"}
              </pre>
            </div>
          ) : null}
        </div>
      </Collapse>
    </div>
  );
}

function strip_approval_prefix(summary: string): string {
  return summary.replace(/^(删除记忆|删除日程)：/, "").trim();
}

function resolveToolDisplayName(tool_call: ToolCallView, is_builtin_memory: boolean): string {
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

function parseToolArguments(arguments_json: string): Record<string, unknown> | null {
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
  const execution_start = tool_call.approvalResolvedAt ?? tool_call.startedAt;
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

function findFirstStringArgument(argument_record: Record<string, unknown> | null): string {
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
        approval_summary ?? readResultSummary(tool_call.resultPreview) ?? "删除一条记忆"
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

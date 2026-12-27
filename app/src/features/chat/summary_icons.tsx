import {
  Brain,
  Calendar,
  Clock,
  Database,
  FilePenLine,
  LayoutGrid,
  MessageCircle,
  Plug,
  Search,
  Sparkles,
  Wrench,
  type LucideIcon,
} from "lucide-react";
import type {
  BehaviorType,
  ConversationNode,
  ProcessToolStatus,
  SummaryItem,
  ToolCallStatus,
} from "@/types/domain";

const CUSTOM_ICON_MAP: Record<string, LucideIcon> = {
  brain: Brain,
  "file-edit": FilePenLine,
  wrench: Wrench,
  plug: Plug,
  "message-circle": MessageCircle,
  bubble: MessageCircle,
  calendar: Calendar,
  clock: Clock,
  search: Search,
  database: Database,
  sparkles: Sparkles,
  "layout-grid": LayoutGrid,
};

const BEHAVIOR_DEFAULT_ICON_MAP: Record<BehaviorType, LucideIcon> = {
  思考: Brain,
  读与写: FilePenLine,
  用其他工具: Wrench,
  使用连接器: Plug,
  输出文本: MessageCircle,
};

/** 图标解析规则：存在自定义图标时优先使用；否则按 behavior 映射默认图标。 */
export function resolveSummaryIcon(
  behavior: BehaviorType,
  custom_icon?: string | null,
): LucideIcon {
  if (custom_icon) {
    const icon = CUSTOM_ICON_MAP[custom_icon];
    if (icon) {
      return icon;
    }
  }
  return BEHAVIOR_DEFAULT_ICON_MAP[behavior] ?? Sparkles;
}

export function SummaryBehaviorIcon({
  behavior,
  icon,
  size = 14,
  className,
}: {
  behavior: BehaviorType;
  icon?: string | null;
  size?: number;
  className?: string;
}) {
  const IconComponent = resolveSummaryIcon(behavior, icon);
  return <IconComponent size={size} className={className} aria-hidden="true" />;
}

function mapToolStatus(status: ToolCallStatus): ProcessToolStatus {
  switch (status) {
    case "running":
      return "running";
    case "awaiting_approval":
      return "awaiting_approval";
    case "success":
      return "success";
    case "error":
      return "failed";
    case "denied":
    case "cancelled":
      return "canceled";
  }
}

function safeJsonParse(raw: string | null | undefined): unknown {
  if (!raw || !raw.trim()) {
    return undefined;
  }
  try {
    return JSON.parse(raw);
  } catch {
    return raw;
  }
}

/**
 * 历史兼容：为早期尚未落盘 `processItems` 的助手节点即时推导过程摘要列表，
 * 确保“查看过程”抽屉对旧会话同样保持折叠摘要结构。
 */
export function resolveNodeProcessItems(node: ConversationNode): SummaryItem[] {
  if (node.processItems && node.processItems.length > 0) {
    return node.processItems;
  }
  const items: SummaryItem[] = [];
  if (node.reasoningContent.trim()) {
    const first_line = node.reasoningContent
      .split(/[。；\n！？]/)
      .map((part) => part.trim())
      .find(Boolean);
    items.push({
      id: `legacy_think_${node.id}`,
      roundId: node.id,
      text: first_line ? first_line.slice(0, 24) : "思考过程",
      behavior: "思考",
      icon: "brain",
      source: "thinking_summary",
      detail: { thinking: node.reasoningContent },
      createdAt: node.createdAt,
    });
  }
  for (const call of node.toolCalls) {
    const behavior: BehaviorType =
      call.serverId === "builtin-memory" || call.serverId === "builtin-schedule"
        ? "读与写"
        : call.serverId.startsWith("builtin-")
          ? "用其他工具"
          : "使用连接器";
    const intent = call.intent?.trim() || call.approvalSummary?.trim() || null;
    items.push({
      id: `legacy_tool_${call.id}`,
      roundId: node.id,
      text: intent ?? `调用工具 ${call.toolName || call.modelName}`,
      behavior,
      intent,
      icon:
        call.serverId === "builtin-schedule"
          ? "calendar"
          : call.serverId === "builtin-memory"
            ? "database"
            : null,
      source: "toolCalling",
      detail: {
        toolCalling: {
          toolCallId: call.id,
          name: call.toolName || call.modelName,
          serverId: call.serverId,
          intent,
          args: safeJsonParse(call.argumentsJson),
          result: safeJsonParse(call.resultPreview),
          status: mapToolStatus(call.status),
          errorMessage: call.errorMessage,
        },
      },
      createdAt: call.startedAt || node.createdAt,
    });
  }
  if (node.content.trim()) {
    items.push({
      id: `legacy_text_${node.id}`,
      roundId: node.id,
      text: "已向你发送回复消息",
      behavior: "输出文本",
      intent: "已向你发送回复消息",
      icon: "message-circle",
      source: "assistant_text",
      detail: {
        mainContent: node.content,
        toolCalling: {
          name: "assistant_text",
          intent: "已向你发送回复消息",
          status: node.status === "error" ? "failed" : "success",
        },
      },
      createdAt: node.updatedAt || node.createdAt,
    });
  }
  return items;
}

import { invokeCommand, invokeStreamingCommand } from "@/api/transport";
import type {
  ChatStreamEvent,
  ConversationAttachment,
  ToolApprovalDecision,
} from "@/types/domain";

export interface SendMessageParams {
  /** 为空时由后端创建会话并回传真实 id。 */
  conversationId?: string | null;
  content: string;
  requestId: string;
  /** 首条消息是否创建临时会话；仅在 conversationId 为空时生效。 */
  isTemp?: boolean;
  /** 本次请求使用的模型配置；为空时后端使用默认配置。 */
  modelConfigId?: string | null;
  /** 随消息发送的文件提取文本。 */
  attachments?: ConversationAttachment[];
  onEvent: (event: ChatStreamEvent) => void;
}

export interface RegenerateMessageParams {
  conversationId: string;
  assistantNodeId: string;
  requestId: string;
  /** 本次请求使用的模型配置；为空时后端使用默认配置。 */
  modelConfigId?: string | null;
  onEvent: (event: ChatStreamEvent) => void;
}

export interface ResolveToolApprovalParams {
  requestId: string;
  toolCallId: string;
  decision: ToolApprovalDecision;
}

export function sendMessage(params: SendMessageParams): Promise<void> {
  const { onEvent, modelConfigId, isTemp, attachments, ...rest } = params;
  return invokeStreamingCommand(
    "send_message",
    {
      ...rest,
      conversationId: rest.conversationId ?? null,
      isTemp: Boolean(isTemp),
      modelConfigId: modelConfigId ?? null,
      attachments: attachments ?? null,
    },
    onEvent,
  );
}

export function regenerateMessage(params: RegenerateMessageParams): Promise<void> {
  const { onEvent, modelConfigId, ...rest } = params;
  return invokeStreamingCommand(
    "regenerate_message",
    {
      ...rest,
      modelConfigId: modelConfigId ?? null,
    },
    onEvent,
  );
}

export function stopGeneration(request_id: string): Promise<void> {
  return invokeCommand<void>("stop_generation", { requestId: request_id });
}

/** 提交工具审批决策；成功与否由后端校验。 */
export function resolveToolApproval(params: ResolveToolApprovalParams): Promise<void> {
  return invokeCommand<void>("resolve_tool_approval", {
    requestId: params.requestId,
    toolCallId: params.toolCallId,
    decision: params.decision,
  });
}

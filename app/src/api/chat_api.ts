import { invokeCommand, invokeStreamingCommand } from "@/api/transport";
import type {
  ChatStreamEvent,
  ConversationAttachment,
  ModelReasoningEffort,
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
  /** 本次请求的具体模型；为空时后端使用配置的主模型。 */
  model?: string | null;
  /** 本次请求的思考强度临时覆盖；为空时走模型/厂商默认。 */
  reasoningEffort?: ModelReasoningEffort | null;
  /** 随消息发送的文件提取文本。 */
  attachments?: ConversationAttachment[];
  /** 「待发送」批量转正时跟在首条之后的用户消息；整批合并为同一轮回复。 */
  extraUserMessages?: Array<{
    content: string;
    attachments?: ConversationAttachment[];
  }>;
  onEvent: (event: ChatStreamEvent) => void;
}

export interface RegenerateMessageParams {
  conversationId: string;
  assistantNodeId: string;
  requestId: string;
  /** 本次请求使用的模型配置；为空时后端使用默认配置。 */
  modelConfigId?: string | null;
  /** 本次请求的具体模型；为空时后端使用配置的主模型。 */
  model?: string | null;
  /** 本次请求的思考强度临时覆盖；为空时走模型/厂商默认。 */
  reasoningEffort?: ModelReasoningEffort | null;
  onEvent: (event: ChatStreamEvent) => void;
}

export interface ResolveToolApprovalParams {
  requestId: string;
  toolCallId: string;
  decision: ToolApprovalDecision;
}

export function sendMessage(params: SendMessageParams): Promise<void> {
  const {
    onEvent,
    modelConfigId,
    model,
    reasoningEffort,
    isTemp,
    attachments,
    extraUserMessages,
    ...rest
  } = params;
  return invokeStreamingCommand(
    "send_message",
    {
      ...rest,
      conversationId: rest.conversationId ?? null,
      isTemp: Boolean(isTemp),
      modelConfigId: modelConfigId ?? null,
      model: model ?? null,
      reasoningEffort: reasoningEffort ?? null,
      attachments: attachments ?? null,
      extraUserMessages: extraUserMessages ?? null,
    },
    onEvent,
  );
}

export function regenerateMessage(params: RegenerateMessageParams): Promise<void> {
  const { onEvent, modelConfigId, model, reasoningEffort, ...rest } = params;
  return invokeStreamingCommand(
    "regenerate_message",
    {
      ...rest,
      modelConfigId: modelConfigId ?? null,
      model: model ?? null,
      reasoningEffort: reasoningEffort ?? null,
    },
    onEvent,
  );
}

export function stopGeneration(request_id: string): Promise<void> {
  return invokeCommand<void>("stop_generation", { requestId: request_id });
}

/** 通知后端在当前 step（工具结果补齐）结束后让位给排队消息，不取消正在执行的工具。 */
export function steerGeneration(request_id: string): Promise<void> {
  return invokeCommand<void>("steer_generation", { requestId: request_id });
}

/** 提交工具审批决策；成功与否由后端校验。 */
export function resolveToolApproval(params: ResolveToolApprovalParams): Promise<void> {
  return invokeCommand<void>("resolve_tool_approval", {
    requestId: params.requestId,
    toolCallId: params.toolCallId,
    decision: params.decision,
  });
}

import { invokeCommand, invokeStreamingCommand } from "@/api/transport";
import type { ChatStreamEvent, ToolCallPreview } from "@/types/domain";

export interface SendMessageParams {
  conversationId: string;
  content: string;
  requestId: string;
  demoToolCall?: ToolCallPreview | null;
  /** 本次请求使用的模型配置；为空时后端使用默认配置。 */
  modelConfigId?: string | null;
  onEvent: (event: ChatStreamEvent) => void;
}

export interface RegenerateMessageParams {
  conversationId: string;
  assistantNodeId: string;
  requestId: string;
  demoToolCall?: ToolCallPreview | null;
  /** 本次请求使用的模型配置；为空时后端使用默认配置。 */
  modelConfigId?: string | null;
  onEvent: (event: ChatStreamEvent) => void;
}

export function sendMessage(params: SendMessageParams): Promise<void> {
  const { onEvent, demoToolCall, modelConfigId, ...rest } = params;
  return invokeStreamingCommand(
    "send_message",
    {
      ...rest,
      demoToolCall: demoToolCall ?? null,
      modelConfigId: modelConfigId ?? null,
    },
    onEvent,
  );
}

export function regenerateMessage(params: RegenerateMessageParams): Promise<void> {
  const { onEvent, demoToolCall, modelConfigId, ...rest } = params;
  return invokeStreamingCommand(
    "regenerate_message",
    {
      ...rest,
      demoToolCall: demoToolCall ?? null,
      modelConfigId: modelConfigId ?? null,
    },
    onEvent,
  );
}

export function stopGeneration(request_id: string): Promise<void> {
  return invokeCommand<void>("stop_generation", { requestId: request_id });
}

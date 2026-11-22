import { invokeCommand } from "@/api/transport";
import type {
  ActiveGeneration,
  ConversationSnapshot,
  ConversationSummary,
} from "@/types/domain";

export function listConversations(query?: string): Promise<ConversationSummary[]> {
  return invokeCommand<ConversationSummary[]>(
    "list_conversations",
    query ? { query } : {},
  );
}

/** 一次取回全部在跑的生成，用于刷新后恢复所有会话的脉冲。 */
export function listActiveGenerations(): Promise<ActiveGeneration[]> {
  return invokeCommand<ActiveGeneration[]>("list_active_generations");
}

export function renameConversation(
  conversation_id: string,
  title: string,
): Promise<ConversationSummary> {
  return invokeCommand<ConversationSummary>("rename_conversation", {
    conversationId: conversation_id,
    title,
  });
}

export function deleteConversation(conversation_id: string): Promise<void> {
  return invokeCommand<void>("delete_conversation", { conversationId: conversation_id });
}

/** 置顶状态由后端取反，前端只提交会话 id。 */
export function toggleConversationPinned(
  conversation_id: string,
): Promise<ConversationSummary> {
  return invokeCommand<ConversationSummary>("toggle_conversation_pinned", {
    conversationId: conversation_id,
  });
}

export function getConversation(conversation_id: string): Promise<ConversationSnapshot> {
  return invokeCommand<ConversationSnapshot>("get_conversation", {
    conversationId: conversation_id,
  });
}

export function activateNode(
  conversation_id: string,
  node_id: string,
): Promise<ConversationSnapshot> {
  return invokeCommand<ConversationSnapshot>("activate_node", {
    conversationId: conversation_id,
    nodeId: node_id,
  });
}

export function editNode(
  conversation_id: string,
  node_id: string,
  content: string,
): Promise<ConversationSnapshot> {
  return invokeCommand<ConversationSnapshot>("edit_node", {
    conversationId: conversation_id,
    nodeId: node_id,
    content,
  });
}

export function deleteNode(
  conversation_id: string,
  node_id: string,
): Promise<ConversationSnapshot> {
  return invokeCommand<ConversationSnapshot>("delete_node", {
    conversationId: conversation_id,
    nodeId: node_id,
  });
}

export function convertTempSession(
  temp_id: string,
  title?: string,
): Promise<ConversationSnapshot> {
  return invokeCommand<ConversationSnapshot>("convert_temp_session", {
    tempConversationId: temp_id,
    ...(title ? { title } : {}),
  });
}

export function discardTempSession(temp_id: string): Promise<void> {
  return invokeCommand<void>("discard_temp_session", { tempConversationId: temp_id });
}

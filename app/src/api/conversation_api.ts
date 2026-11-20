import { invokeCommand } from "@/api/transport";
import type { ConversationSnapshot, ConversationSummary } from "@/types/domain";

export function listConversations(query?: string): Promise<ConversationSummary[]> {
  return invokeCommand<ConversationSummary[]>(
    "list_conversations",
    query ? { query } : {},
  );
}

export function createConversation(title?: string): Promise<ConversationSummary> {
  return invokeCommand<ConversationSummary>(
    "create_conversation",
    title ? { title } : {},
  );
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

export function setConversationPinned(
  conversation_id: string,
  pinned: boolean,
): Promise<ConversationSummary> {
  return invokeCommand<ConversationSummary>("set_conversation_pinned", {
    conversationId: conversation_id,
    pinned,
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

export function createTempSession(title?: string): Promise<ConversationSnapshot> {
  return invokeCommand<ConversationSnapshot>(
    "create_temp_session",
    title ? { title } : {},
  );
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

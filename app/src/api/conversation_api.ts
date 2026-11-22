import { invokeCommand } from "@/api/transport";
import type {
  ActiveGeneration,
  ConversationFolder,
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

export function listConversationFolders(): Promise<ConversationFolder[]> {
  return invokeCommand<ConversationFolder[]>("list_conversation_folders");
}

export function createConversationFolder(name: string): Promise<ConversationFolder> {
  return invokeCommand<ConversationFolder>("create_conversation_folder", { name });
}

export function renameConversationFolder(
  folder_id: string,
  name: string,
): Promise<ConversationFolder> {
  return invokeCommand<ConversationFolder>("rename_conversation_folder", {
    folderId: folder_id,
    name,
  });
}

export function deleteConversationFolder(folder_id: string): Promise<void> {
  return invokeCommand<void>("delete_conversation_folder", { folderId: folder_id });
}

export function moveConversationToFolder(
  conversation_id: string,
  folder_id: string | null,
): Promise<ConversationSummary> {
  return invokeCommand<ConversationSummary>("move_conversation_to_folder", {
    conversationId: conversation_id,
    folderId: folder_id,
  });
}

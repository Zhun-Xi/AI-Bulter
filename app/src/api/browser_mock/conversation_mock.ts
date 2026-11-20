import { generateId } from "@/shared/lib/id";
import { findLatestLeaf } from "@/shared/lib/branch";
import type {
  ConversationNode,
  ConversationSnapshot,
  ConversationSummary,
  NodeStatus,
  ChatRole,
} from "@/types/domain";
import {
  createMockError,
  DEFAULT_CONVERSATION_TITLE,
  deletePersistentConversation,
  findConversationRecord,
  findTempSession,
  listAllSummaries,
  persistConversationRecord,
  readOptionalString,
  refreshConversationSummary,
  registerTempSession,
  removeTempSession,
  saveMockDatabaseNow,
  TEMP_ID_PREFIX,
} from "./mock_state";
import type { MockConversationRecord, MockHandler } from "./mock_state";

export function findNodeInRecord(
  record: MockConversationRecord,
  node_id: string,
): ConversationNode {
  const node = record.nodes.find((item) => item.id === node_id);
  if (!node) {
    throw createMockError("notFound", `节点 ${node_id} 不存在`);
  }
  return node;
}

export function ensureNotStreaming(record: MockConversationRecord): void {
  if (record.nodes.some((node) => node.status === "streaming")) {
    throw createMockError("generationInProgress", "当前会话正在生成回复，无法执行该操作");
  }
}

function siblingMaxSeq(nodes: ConversationNode[], parent_id: string | null): number {
  return nodes
    .filter((node) => node.parentId === parent_id)
    .reduce((max, node) => Math.max(max, node.seq), 0);
}

/** 在活跃节点下追加消息；活跃节点为空时作为根节点。 */
export function appendMessageRecord(
  record: MockConversationRecord,
  role: ChatRole,
  content: string,
  status: NodeStatus,
): ConversationNode {
  const now = Date.now();
  const node: ConversationNode = {
    id: generateId(),
    conversationId: record.summary.id,
    parentId: record.activeNodeId,
    role,
    content,
    status,
    errorMessage: null,
    origin: "generated",
    copiedFromNodeId: null,
    toolCalls: [],
    createdAt: now,
    updatedAt: now,
    seq: siblingMaxSeq(record.nodes, record.activeNodeId) + 1,
  };
  record.nodes = [...record.nodes, node];
  record.activeNodeId = node.id;
  return node;
}

/** 为指定助手节点在同一父节点下新建兄弟节点（重新生成）。 */
export function createAssistantSibling(
  record: MockConversationRecord,
  original: ConversationNode,
): ConversationNode {
  const now = Date.now();
  const node: ConversationNode = {
    id: generateId(),
    conversationId: record.summary.id,
    parentId: original.parentId,
    role: "assistant",
    content: "",
    status: "streaming",
    errorMessage: null,
    origin: "regenerated",
    copiedFromNodeId: null,
    toolCalls: [],
    createdAt: now,
    updatedAt: now,
    seq: siblingMaxSeq(record.nodes, original.parentId) + 1,
  };
  record.nodes = [...record.nodes, node];
  record.activeNodeId = node.id;
  return node;
}

/** 首条用户消息到达且标题仍为默认值时，取前 20 个字符作为标题。 */
export function renameDefaultTitle(record: MockConversationRecord, content: string): void {
  if (record.summary.title !== DEFAULT_CONVERSATION_TITLE) {
    return;
  }
  const title = Array.from(content.trim()).slice(0, 20).join("");
  if (!title) {
    return;
  }
  record.summary = { ...record.summary, title };
}

function copyDescendants(
  nodes: ConversationNode[],
  original_parent_id: string,
  new_parent_id: string,
  conversation_id: string,
  created: ConversationNode[],
  now: number,
): void {
  for (const child of nodes.filter((node) => node.parentId === original_parent_id)) {
    const new_id = generateId();
    created.push({
      ...child,
      id: new_id,
      conversationId: conversation_id,
      parentId: new_parent_id,
      origin: "copied",
      copiedFromNodeId: child.id,
      toolCalls: child.toolCalls.map((call) => ({ ...call })),
      createdAt: now,
      updatedAt: now,
    });
    copyDescendants(nodes, child.id, new_id, conversation_id, created, now);
  }
}

function collectSubtreeIds(nodes: ConversationNode[], root_id: string): string[] {
  const collected = [root_id];
  let index = 0;
  while (index < collected.length) {
    const current_id = collected[index];
    index += 1;
    for (const node of nodes) {
      if (node.parentId === current_id) {
        collected.push(node.id);
      }
    }
  }
  return collected;
}

export function createSnapshot(record: MockConversationRecord): ConversationSnapshot {
  return {
    conversation: { ...record.summary },
    nodes: record.nodes,
    activeNodeId: record.activeNodeId,
  };
}

function listSummaries(query?: string): ConversationSummary[] {
  return listAllSummaries(query);
}

function createConversation(title?: string): ConversationSummary {
  const now = Date.now();
  const resolved_title = title?.trim() || DEFAULT_CONVERSATION_TITLE;
  const summary: ConversationSummary = {
    id: generateId(),
    title: resolved_title,
    isPinned: false,
    isTemp: false,
    preview: "",
    lastMessageAt: now,
    createdAt: now,
    updatedAt: now,
  };
  persistConversationRecord({ summary, nodes: [], activeNodeId: null });
  return summary;
}

function renameConversation(conversation_id: string, title: string): ConversationSummary {
  const record = findConversationRecord(conversation_id);
  const resolved_title = title.trim();
  if (!resolved_title) {
    throw createMockError("invalidInput", "会话标题不能为空");
  }
  record.summary = { ...record.summary, title: resolved_title, updatedAt: Date.now() };
  persistConversationRecord(record);
  return record.summary;
}

function deleteConversation(conversation_id: string): void {
  const record = findConversationRecord(conversation_id);
  ensureNotStreaming(record);
  if (record.summary.isTemp) {
    removeTempSession(conversation_id);
    return;
  }
  deletePersistentConversation(conversation_id);
}

function setConversationPinned(conversation_id: string, pinned: boolean): ConversationSummary {
  const record = findConversationRecord(conversation_id);
  record.summary = { ...record.summary, isPinned: pinned, updatedAt: Date.now() };
  persistConversationRecord(record);
  return record.summary;
}

function getConversation(conversation_id: string): ConversationSnapshot {
  return createSnapshot(findConversationRecord(conversation_id));
}

function activateNode(conversation_id: string, node_id: string): ConversationSnapshot {
  const record = findConversationRecord(conversation_id);
  findNodeInRecord(record, node_id);
  const leaf = findLatestLeaf(record.nodes, node_id);
  if (!leaf) {
    throw createMockError("internalError", "会话树中没有叶子节点");
  }
  record.activeNodeId = leaf.id;
  persistConversationRecord(record);
  return createSnapshot(record);
}

function editNode(
  conversation_id: string,
  node_id: string,
  content: string,
): ConversationSnapshot {
  const record = findConversationRecord(conversation_id);
  ensureNotStreaming(record);
  if (!content.trim()) {
    throw createMockError("invalidInput", "节点内容不能为空");
  }
  const original = findNodeInRecord(record, node_id);
  const now = Date.now();
  const new_root: ConversationNode = {
    id: generateId(),
    conversationId: conversation_id,
    parentId: original.parentId,
    role: original.role,
    content,
    status: "complete",
    errorMessage: null,
    origin: "edited_copy",
    copiedFromNodeId: original.id,
    toolCalls: [],
    createdAt: now,
    updatedAt: now,
    seq: siblingMaxSeq(record.nodes, original.parentId) + 1,
  };
  const created: ConversationNode[] = [new_root];
  copyDescendants(record.nodes, original.id, new_root.id, conversation_id, created, now);
  record.nodes = [...record.nodes, ...created];
  record.activeNodeId = new_root.id;
  refreshConversationSummary(record);
  persistConversationRecord(record);
  return createSnapshot(record);
}

function deleteNode(conversation_id: string, node_id: string): ConversationSnapshot {
  const record = findConversationRecord(conversation_id);
  ensureNotStreaming(record);
  const target = findNodeInRecord(record, node_id);
  const removed_ids = collectSubtreeIds(record.nodes, node_id);
  const active_node_id = record.activeNodeId;
  if (active_node_id && removed_ids.includes(active_node_id)) {
    record.activeNodeId = target.parentId;
  }
  record.nodes = record.nodes.filter((node) => !removed_ids.includes(node.id));
  refreshConversationSummary(record);
  persistConversationRecord(record);
  return createSnapshot(record);
}

function createTempSession(title?: string): ConversationSnapshot {
  const now = Date.now();
  const summary: ConversationSummary = {
    id: `${TEMP_ID_PREFIX}${generateId()}`,
    title: title?.trim() || DEFAULT_CONVERSATION_TITLE,
    isPinned: false,
    isTemp: true,
    preview: "",
    lastMessageAt: now,
    createdAt: now,
    updatedAt: now,
  };
  const record: MockConversationRecord = { summary, nodes: [], activeNodeId: null };
  registerTempSession(record);
  return createSnapshot(record);
}

function convertTempSession(
  temp_conversation_id: string,
  title?: string,
): ConversationSnapshot {
  const temp = findTempSession(temp_conversation_id);
  if (!temp) {
    throw createMockError("notFound", `临时会话 ${temp_conversation_id} 不存在`);
  }
  // 与桌面端一致：生成中或没有任何消息的临时会话不允许转正。
  ensureNotStreaming(temp);
  if (temp.nodes.length === 0) {
    throw createMockError("invalidInput", "临时会话还没有消息，无需转为正式会话");
  }
  const now = Date.now();
  const new_id = generateId();
  const resolved_title = title?.trim() || temp.summary.title;
  const record: MockConversationRecord = {
    summary: {
      ...temp.summary,
      id: new_id,
      title: resolved_title,
      isTemp: false,
      createdAt: temp.summary.createdAt,
      updatedAt: now,
    },
    nodes: temp.nodes.map((node) => ({ ...node, conversationId: new_id })),
    activeNodeId: temp.activeNodeId,
  };
  refreshConversationSummary(record);
  removeTempSession(temp_conversation_id);
  persistConversationRecord(record);
  saveMockDatabaseNow();
  return createSnapshot(record);
}

function discardTempSession(temp_conversation_id: string): void {
  if (!removeTempSession(temp_conversation_id)) {
    throw createMockError("notFound", `临时会话 ${temp_conversation_id} 不存在`);
  }
}

export const conversation_command_handlers: Record<string, MockHandler> = {
  list_conversations: (args) => listSummaries(readOptionalString(args, "query")),
  create_conversation: (args) => createConversation(readOptionalString(args, "title")),
  rename_conversation: (args) =>
    renameConversation(String(args.conversationId), String(args.title)),
  delete_conversation: (args) => {
    deleteConversation(String(args.conversationId));
    return undefined;
  },
  set_conversation_pinned: (args) =>
    setConversationPinned(String(args.conversationId), Boolean(args.pinned)),
  get_conversation: (args) => getConversation(String(args.conversationId)),
  activate_node: (args) => activateNode(String(args.conversationId), String(args.nodeId)),
  edit_node: (args) =>
    editNode(String(args.conversationId), String(args.nodeId), String(args.content)),
  delete_node: (args) => deleteNode(String(args.conversationId), String(args.nodeId)),
  create_temp_session: (args) => createTempSession(readOptionalString(args, "title")),
  convert_temp_session: (args) =>
    convertTempSession(
      String(args.tempConversationId),
      readOptionalString(args, "title"),
    ),
  discard_temp_session: (args) => {
    discardTempSession(String(args.tempConversationId));
    return undefined;
  },
};

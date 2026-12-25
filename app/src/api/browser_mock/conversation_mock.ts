import { generateId } from "@/shared/lib/id";
import { findLatestLeaf } from "@/shared/lib/branch";
import type {
  ConversationFolder,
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
  findMockPendingApproval,
  findTempSession,
  isMockConversationGenerating,
  listAllSummaries,
  listMockActiveGenerations,
  loadMockDatabase,
  persistConversationRecord,
  readOptionalString,
  refreshConversationSummary,
  removeTempSession,
  saveMockDatabaseNow,
} from "./mock_state";
import {
  reconcileHistoryConversation,
  removeHistoryConversationLinks,
} from "./history_mock";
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
    reasoningContent: "",
    status,
    errorMessage: null,
    origin: "generated",
    copiedFromNodeId: null,
    toolCalls: [],
    blocks: [],
    processItems: [],
    attachments: [],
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
    reasoningContent: "",
    status: "streaming",
    errorMessage: null,
    origin: "regenerated",
    copiedFromNodeId: null,
    toolCalls: [],
    blocks: [],
    processItems: [],
    attachments: [],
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
  if (record.titleSource === "manual" || record.titleSource === "generated") {
    return;
  }
  if (record.summary.title !== DEFAULT_CONVERSATION_TITLE) {
    return;
  }
  const title = Array.from(content.trim()).slice(0, 20).join("");
  if (!title) {
    return;
  }
  record.summary = { ...record.summary, title };
  record.titleSource = "derived";
}

/** 浏览器 mock 的自动话题命名：回答结束后把派生标题替换为一次简化后的“话题标题”。 */
export function generateMockTopicTitle(
  record: MockConversationRecord,
  prompt: string,
): string | null {
  const source =
    record.titleSource ??
    (record.summary.title === DEFAULT_CONVERSATION_TITLE ? "derived" : "manual");
  if (source !== "derived") {
    return null;
  }
  const cleaned = prompt
    .replace(/^(话说|请问|你好|hi|hello)[，,、!！\s]*/i, "")
    .replace(/[。！？!?，,;；:：\s]+/g, " ")
    .trim();
  const title = Array.from(cleaned).slice(0, 16).join("").trim();
  if (!title) {
    return null;
  }
  record.summary = { ...record.summary, title, updatedAt: Date.now() };
  record.titleSource = "generated";
  persistConversationRecord(record);
  return title;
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
      blocks: (child.blocks ?? []).map((block) => ({ ...block })),
      processItems: (child.processItems ?? []).map((item) => ({ ...item })),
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
    pendingApproval: findMockPendingApproval(record.summary.id),
    // 浏览器 mock 的生成循环随页面刷新销毁，没有可恢复的后台任务。
    activeRequestId: null,
  };
}

function listSummaries(query?: string): ConversationSummary[] {
  return listAllSummaries(query);
}

function renameConversation(conversation_id: string, title: string): ConversationSummary {
  const record = findConversationRecord(conversation_id);
  const resolved_title = title.trim();
  if (!resolved_title) {
    throw createMockError("invalidInput", "会话标题不能为空");
  }
  record.summary = { ...record.summary, title: resolved_title, updatedAt: Date.now() };
  record.titleSource = "manual";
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
  removeHistoryConversationLinks(conversation_id);
}

function setConversationPinned(conversation_id: string, pinned: boolean): ConversationSummary {
  const record = findConversationRecord(conversation_id);
  record.summary = { ...record.summary, isPinned: pinned, updatedAt: Date.now() };
  persistConversationRecord(record);
  return record.summary;
}

function toggleConversationPinned(conversation_id: string): ConversationSummary {
  const record = findConversationRecord(conversation_id);
  record.summary = {
    ...record.summary,
    isPinned: !record.summary.isPinned,
    updatedAt: Date.now(),
  };
  persistConversationRecord(record);
  return record.summary;
}

function getConversation(conversation_id: string): ConversationSnapshot {
  const record = findConversationRecord(conversation_id);
  // 与桌面端一致：已没有进行中的生成时，残留流式节点标记为中断。
  if (
    !isMockConversationGenerating(conversation_id) &&
    record.nodes.some((node) => node.status === "streaming")
  ) {
    record.nodes = record.nodes.map((node) =>
      node.status === "streaming" ? { ...node, status: "interrupted" } : node,
    );
    refreshConversationSummary(record);
    persistConversationRecord(record);
  }
  return createSnapshot(record);
}

function activateNode(conversation_id: string, node_id: string): ConversationSnapshot {
  const record = findConversationRecord(conversation_id);
  ensureNotStreaming(record);
  findNodeInRecord(record, node_id);
  const leaf = findLatestLeaf(record.nodes, node_id);
  if (!leaf) {
    throw createMockError("internalError", "会话树中没有叶子节点");
  }
  record.activeNodeId = leaf.id;
  persistConversationRecord(record);
  reconcileHistoryConversation(conversation_id);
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
    reasoningContent: "",
    status: "complete",
    errorMessage: null,
    origin: "edited_copy",
    copiedFromNodeId: original.id,
    toolCalls: [],
    blocks: [],
    processItems: [],
    attachments: original.attachments ?? [],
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
  reconcileHistoryConversation(conversation_id);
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
  reconcileHistoryConversation(conversation_id);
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
  const custom_title = title?.trim();
  const resolved_title = custom_title || temp.summary.title;
  const record: MockConversationRecord = {
    titleSource: custom_title ? "manual" : (temp.titleSource ?? "derived"),
    summary: {
      ...temp.summary,
      id: new_id,
      title: resolved_title,
      isTemp: false,
      createdAt: temp.summary.createdAt,
      updatedAt: now,
      folderId: null,
    },
    nodes: temp.nodes.map((node) => ({ ...node, conversationId: new_id })),
    activeNodeId: temp.activeNodeId,
  };
  refreshConversationSummary(record);
  removeTempSession(temp_conversation_id);
  persistConversationRecord(record);
  reconcileHistoryConversation(new_id);
  saveMockDatabaseNow();
  return createSnapshot(record);
}

function discardTempSession(temp_conversation_id: string): void {
  if (!removeTempSession(temp_conversation_id)) {
    throw createMockError("notFound", `临时会话 ${temp_conversation_id} 不存在`);
  }
}

function listConversationFolders(): ConversationFolder[] {
  return loadMockDatabase().folders.map((folder) => ({ ...folder }));
}

function ensureFolderName(name: string, exclude_id?: string): string {
  const resolved = name.trim();
  if (!resolved) {
    throw createMockError("invalidInput", "文件夹名称不能为空");
  }
  const taken = loadMockDatabase().folders.some(
    (folder) =>
      folder.id !== exclude_id &&
      folder.name.toLocaleLowerCase() === resolved.toLocaleLowerCase(),
  );
  if (taken) {
    throw createMockError("invalidInput", "文件夹名称已存在");
  }
  return resolved;
}

function createConversationFolder(name: string): ConversationFolder {
  const database = loadMockDatabase();
  const resolved = ensureFolderName(name);
  const now = Date.now();
  const folder: ConversationFolder = {
    id: generateId(),
    name: resolved,
    createdAt: now,
    updatedAt: now,
  };
  database.folders = [...database.folders, folder];
  saveMockDatabaseNow();
  return { ...folder };
}

function renameConversationFolder(
  folder_id: string,
  name: string,
): ConversationFolder {
  const database = loadMockDatabase();
  const folder = database.folders.find((item) => item.id === folder_id);
  if (!folder) {
    throw createMockError("notFound", `文件夹 ${folder_id} 不存在`);
  }
  const resolved = ensureFolderName(name, folder_id);
  const updated: ConversationFolder = {
    ...folder,
    name: resolved,
    updatedAt: Date.now(),
  };
  database.folders = database.folders.map((item) =>
    item.id === folder_id ? updated : item,
  );
  saveMockDatabaseNow();
  return { ...updated };
}

function deleteConversationFolder(folder_id: string): void {
  const database = loadMockDatabase();
  if (!database.folders.some((folder) => folder.id === folder_id)) {
    throw createMockError("notFound", `文件夹 ${folder_id} 不存在`);
  }
  database.folders = database.folders.filter((folder) => folder.id !== folder_id);
  database.conversations = database.conversations.map((record) =>
    record.summary.folderId === folder_id
      ? { ...record, summary: { ...record.summary, folderId: null } }
      : record,
  );
  saveMockDatabaseNow();
}

function moveConversationToFolder(
  conversation_id: string,
  folder_id: string | null,
): ConversationSummary {
  if (conversation_id.startsWith("tmp_")) {
    throw createMockError("invalidInput", "临时会话不能归类");
  }
  const database = loadMockDatabase();
  if (
    folder_id !== null &&
    !database.folders.some((folder) => folder.id === folder_id)
  ) {
    throw createMockError("notFound", `文件夹 ${folder_id} 不存在`);
  }
  const record = findConversationRecord(conversation_id);
  record.summary = { ...record.summary, folderId: folder_id };
  persistConversationRecord(record);
  return { ...record.summary };
}

export const conversation_command_handlers: Record<string, MockHandler> = {
  list_conversations: (args) => listSummaries(readOptionalString(args, "query")),
  list_active_generations: () => listMockActiveGenerations(),
  list_conversation_folders: () => listConversationFolders(),
  create_conversation_folder: (args) =>
    createConversationFolder(String(args.name)),
  rename_conversation_folder: (args) =>
    renameConversationFolder(String(args.folderId), String(args.name)),
  delete_conversation_folder: (args) => {
    deleteConversationFolder(String(args.folderId));
    return undefined;
  },
  move_conversation_to_folder: (args) =>
    moveConversationToFolder(
      String(args.conversationId),
      typeof args.folderId === "string" ? args.folderId : null,
    ),
  rename_conversation: (args) =>
    renameConversation(String(args.conversationId), String(args.title)),
  delete_conversation: (args) => {
    deleteConversation(String(args.conversationId));
    return undefined;
  },
  set_conversation_pinned: (args) =>
    setConversationPinned(String(args.conversationId), Boolean(args.pinned)),
  toggle_conversation_pinned: (args) =>
    toggleConversationPinned(String(args.conversationId)),
  get_conversation: (args) => getConversation(String(args.conversationId)),
  activate_node: (args) => activateNode(String(args.conversationId), String(args.nodeId)),
  edit_node: (args) =>
    editNode(String(args.conversationId), String(args.nodeId), String(args.content)),
  delete_node: (args) => deleteNode(String(args.conversationId), String(args.nodeId)),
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

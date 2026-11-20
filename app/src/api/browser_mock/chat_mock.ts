import { generateId } from "@/shared/lib/id";
import type { NodeStatus, ToolCallPreview } from "@/types/domain";
import {
  appendMessageRecord,
  createAssistantSibling,
  ensureNotStreaming,
  findNodeInRecord,
  renameDefaultTitle,
} from "./conversation_mock";
import {
  DEFAULT_CONVERSATION_TITLE,
  createMockError,
  emitEvent,
  findConversationRecord,
  generateTempId,
  loadMockDatabase,
  persistConversationRecord,
  readEventChannel,
  readOptionalString,
  readString,
  refreshConversationSummary,
  registerMockGeneration,
  registerTempSession,
  removeMockGeneration,
  requestStopMockGeneration,
} from "./mock_state";
import type {
  MockArgs,
  MockConversationRecord,
  MockEventChannel,
  MockGenerationHandle,
  MockHandler,
} from "./mock_state";

const CHUNK_SIZE_CYCLE = [24, 32, 28, 36, 22];

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => {
    window.setTimeout(resolve, ms);
  });
}

function ensureActiveModelConfigured(args: MockArgs): void {
  const config_id = readOptionalString(args, "modelConfigId");
  const configs = loadMockDatabase().model_configs;
  // 与桌面端 `resolve_active_model` 保持一致：指定配置必须存在，且必须已配置 API Key。
  const config = config_id
    ? configs.find((item) => item.id === config_id)
    : configs.find((item) => item.isDefault);
  if (!config) {
    if (config_id) {
      throw createMockError("notFound", `模型配置 ${config_id} 不存在`);
    }
    throw createMockError("notConfigured", "尚未配置可用的模型，请先在设置中完成模型配置");
  }
  if (!config.hasApiKey) {
    throw createMockError("notConfigured", "尚未配置可用的模型，请先在设置中完成模型配置");
  }
}

function readDemoToolCall(args: MockArgs): ToolCallPreview | null {
  const value = args.demoToolCall;
  if (!value || typeof value !== "object") {
    return null;
  }
  const candidate = value as Partial<ToolCallPreview>;
  if (
    typeof candidate.id !== "string" ||
    typeof candidate.name !== "string" ||
    typeof candidate.argumentsJson !== "string"
  ) {
    return null;
  }
  return {
    id: candidate.id,
    name: candidate.name,
    argumentsJson: candidate.argumentsJson,
    resultPreview: typeof candidate.resultPreview === "string" ? candidate.resultPreview : null,
  };
}

function buildMockReply(prompt: string): string {
  const flattened = prompt.replace(/\s+/g, " ").trim();
  const excerpt = Array.from(flattened).slice(0, 60).join("");
  return `这是浏览器预览模式下的模拟回复。你刚才说的是「${excerpt}」。当前数据保存在浏览器本地存储中，用于验证流式输出、分支切换与停止生成等交互。配置好可用模型后，桌面应用会改用真实模型响应。`;
}

function patchNode(
  record: MockConversationRecord,
  node_id: string,
  patch: {
    content?: string;
    status?: NodeStatus;
    updatedAt?: number;
    toolCalls?: ToolCallPreview[];
  },
): void {
  record.nodes = record.nodes.map((node) =>
    node.id === node_id ? { ...node, ...patch } : node,
  );
}

async function streamReply(
  record: MockConversationRecord,
  assistant_node_id: string,
  reply: string,
  generation: MockGenerationHandle,
  channel: MockEventChannel,
): Promise<{ status: NodeStatus; content: string }> {
  const chars = Array.from(reply);
  let cursor = 0;
  let turn = 0;
  let content = "";

  while (cursor < chars.length) {
    if (generation.isStopped) {
      break;
    }
    const size = CHUNK_SIZE_CYCLE[turn % CHUNK_SIZE_CYCLE.length];
    const chunk = chars.slice(cursor, cursor + size).join("");
    cursor += size;
    if (chunk) {
      content += chunk;
      emitEvent(channel, { type: "delta", text: chunk });
    }
    if (cursor < chars.length) {
      await delay(80 + (turn % 3) * 20);
    }
    turn += 1;
  }

  const status: NodeStatus = generation.isStopped ? "interrupted" : "complete";
  patchNode(record, assistant_node_id, { content, status, updatedAt: Date.now() });
  refreshConversationSummary(record);
  return { status, content };
}

function finishGeneration(
  record: MockConversationRecord,
  assistant_node_id: string,
  status: NodeStatus,
  content: string,
  demo_tool_call: ToolCallPreview | null,
  channel: MockEventChannel,
): void {
  if (demo_tool_call) {
    patchNode(record, assistant_node_id, {
      toolCalls: [demo_tool_call],
    });
  }
  persistConversationRecord(record);
  emitEvent(channel, { type: "done", status, content });
}

function createEmptyRecord(conversation_id: string, is_temp: boolean): MockConversationRecord {
  const now = Date.now();
  return {
    summary: {
      id: conversation_id,
      title: DEFAULT_CONVERSATION_TITLE,
      isPinned: false,
      isTemp: is_temp,
      preview: "",
      hasMessages: false,
      lastMessageAt: now,
      createdAt: now,
      updatedAt: now,
    },
    nodes: [],
    activeNodeId: null,
  };
}

async function handleSendMessage(args: MockArgs): Promise<void> {
  const existing_id = readOptionalString(args, "conversationId");
  const content = readString(args, "content").trim();
  const request_id = readString(args, "requestId");
  const is_temp = Boolean(args.isTemp);
  const channel = readEventChannel(args);
  const demo_tool_call = readDemoToolCall(args);

  // 校验顺序与桌面端一致：内容 → 会话存在 → 模型可用 → 非生成中。
  const target_id = existing_id ?? (is_temp ? generateTempId() : generateId());
  const record = existing_id
    ? findConversationRecord(existing_id)
    : createEmptyRecord(target_id, is_temp);
  ensureActiveModelConfigured(args);

  const generation = registerMockGeneration(request_id, target_id);
  try {
    ensureNotStreaming(record);
    const user_node = appendMessageRecord(record, "user", content, "complete");
    const assistant_node = appendMessageRecord(record, "assistant", "", "streaming");
    renameDefaultTitle(record, content);
    refreshConversationSummary(record);
    if (existing_id) {
      persistConversationRecord(record);
    } else if (is_temp) {
      registerTempSession(record);
    } else {
      persistConversationRecord(record);
    }

    emitEvent(channel, {
      type: "started",
      requestId: request_id,
      conversationId: target_id,
      userNodeId: user_node.id,
      assistantNodeId: assistant_node.id,
    });

    const result = await streamReply(
      record,
      assistant_node.id,
      buildMockReply(content),
      generation,
      channel,
    );
    finishGeneration(record, assistant_node.id, result.status, result.content, demo_tool_call, channel);
  } finally {
    removeMockGeneration(request_id);
  }
}

async function handleRegenerateMessage(args: MockArgs): Promise<void> {
  const conversation_id = readString(args, "conversationId");
  const assistant_node_id = readString(args, "assistantNodeId");
  const request_id = readString(args, "requestId");
  const channel = readEventChannel(args);
  const demo_tool_call = readDemoToolCall(args);

  const record = findConversationRecord(conversation_id);
  ensureActiveModelConfigured(args);

  const generation = registerMockGeneration(request_id, conversation_id);
  try {
    ensureNotStreaming(record);
    const original = findNodeInRecord(record, assistant_node_id);
    if (original.role !== "assistant") {
      throw createMockError("invalidInput", "只有助手消息可以重新生成");
    }
    const parent_content = original.parentId
      ? findNodeInRecord(record, original.parentId).content
      : "";

    const sibling = createAssistantSibling(record, original);
    refreshConversationSummary(record);
    persistConversationRecord(record);

    emitEvent(channel, {
      type: "started",
      requestId: request_id,
      conversationId: conversation_id,
      userNodeId: original.parentId ?? "",
      assistantNodeId: sibling.id,
    });

    const result = await streamReply(
      record,
      sibling.id,
      buildMockReply(parent_content),
      generation,
      channel,
    );
    finishGeneration(record, sibling.id, result.status, result.content, demo_tool_call, channel);
  } finally {
    removeMockGeneration(request_id);
  }
}

function handleStopGeneration(args: MockArgs): void {
  const request_id = readString(args, "requestId");
  requestStopMockGeneration(request_id);
}

export const chat_command_handlers: Record<string, MockHandler> = {
  send_message: (args) => handleSendMessage(args),
  regenerate_message: (args) => handleRegenerateMessage(args),
  stop_generation: (args) => {
    handleStopGeneration(args);
    return undefined;
  },
};

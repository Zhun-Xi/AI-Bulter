import { generateId } from "@/shared/lib/id";
import type {
  ConversationAttachment,
  NodeStatus,
  ToolApprovalDecision,
  ToolApprovalRequest,
  ToolCallView,
} from "@/types/domain";
import {
  appendMessageRecord,
  createAssistantSibling,
  ensureNotStreaming,
  findNodeInRecord,
  renameDefaultTitle,
} from "./conversation_mock";
import {
  BUILTIN_ECHO_SERVER_ID,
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
  registerMockApproval,
  registerMockGeneration,
  registerTempSession,
  removeMockApproval,
  removeMockGeneration,
  requestStopMockGeneration,
  resolveMockApproval,
  saveMockDatabaseNow,
} from "./mock_state";
import type {
  MockArgs,
  MockConversationRecord,
  MockEventChannel,
  MockGenerationHandle,
  MockHandler,
} from "./mock_state";

const CHUNK_SIZE_CYCLE = [24, 32, 28, 36, 22];
const ECHO_TOOL_NAME = "echo";
/** 与后端工具名规范化结果一致：`sanitize(server_id)__sanitize(tool_name)`。 */
const ECHO_MODEL_NAME = "builtin-echo__echo";
const TOOL_STEP_DELAY_MS = 120;
const APPROVAL_POLL_INTERVAL_MS = 50;

type EchoToolStatus = "success" | "denied" | "cancelled";

interface EchoToolOutcome {
  tool_call: ToolCallView;
  status: EchoToolStatus;
  text: string;
}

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

function buildMockReply(prompt: string): string {
  const flattened = prompt.replace(/\s+/g, " ").trim();
  const excerpt = Array.from(flattened).slice(0, 60).join("");
  return `这是浏览器预览模式下的模拟回复。你刚才说的是「${excerpt}」。当前数据保存在浏览器本地存储中，用于验证流式输出、分支切换与停止生成等交互。配置好可用模型后，桌面应用会改用真实模型响应。`;
}

function buildEchoReply(text: string): string {
  return `已执行内置 Echo 工具，工具原样返回了你传入的内容：「${text}」。这说明工具调用、审批与结果回填链路在浏览器预览中均可用；配置真实模型后，助手也会按同样的流程调用工具。`;
}

function buildDeniedReply(): string {
  return "本次工具调用已被拒绝，内置 Echo 没有执行。模型仍可继续作答；如需验证工具链路，可以再次发送包含「echo」的消息，并选择「允许本次」或「始终允许」。";
}

function patchNode(
  record: MockConversationRecord,
  node_id: string,
  patch: {
    content?: string;
    reasoningContent?: string;
    status?: NodeStatus;
    updatedAt?: number;
    toolCalls?: ToolCallView[];
  },
): void {
  record.nodes = record.nodes.map((node) =>
    node.id === node_id ? { ...node, ...patch } : node,
  );
}

function replaceToolCall(
  tool_calls: ToolCallView[],
  tool_call_id: string,
  patch: Partial<ToolCallView>,
): ToolCallView[] {
  return tool_calls.map((call) =>
    call.id === tool_call_id ? { ...call, ...patch } : call,
  );
}

/** 先流式输出一小段思考内容，再输出正文；两者走独立事件、独立落库。 */
async function streamReasoning(
  record: MockConversationRecord,
  assistant_node_id: string,
  reasoning: string,
  generation: MockGenerationHandle,
  channel: MockEventChannel,
): Promise<string> {
  const chars = Array.from(reasoning);
  let cursor = 0;
  let accumulated = "";
  while (cursor < chars.length && !generation.isStopped) {
    const chunk = chars.slice(cursor, cursor + 12).join("");
    cursor += 12;
    if (chunk) {
      accumulated += chunk;
      emitEvent(channel, { type: "reasoningDelta", text: chunk });
    }
    await delay(40);
  }
  patchNode(record, assistant_node_id, {
    reasoningContent: accumulated,
    updatedAt: Date.now(),
  });
  return accumulated;
}

async function streamReply(
  record: MockConversationRecord,
  assistant_node_id: string,
  reply: string,
  generation: MockGenerationHandle,
  channel: MockEventChannel,
  tool_calls: ToolCallView[],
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
  patchNode(record, assistant_node_id, {
    content,
    status,
    updatedAt: Date.now(),
    toolCalls: tool_calls,
  });
  refreshConversationSummary(record);
  return { status, content };
}

function finishGeneration(
  record: MockConversationRecord,
  status: NodeStatus,
  content: string,
  reasoning_content: string,
  channel: MockEventChannel,
  tool_calls: ToolCallView[],
): void {
  persistConversationRecord(record);
  emitEvent(channel, {
    type: "done",
    status,
    content,
    reasoningContent: reasoning_content,
    toolCalls: tool_calls,
  });
}

/** 触发条件只有两条：内置 Echo 已启用，且消息包含 echo（不区分大小写）。 */
function shouldRunEchoTool(message: string): boolean {
  if (!/echo/i.test(message)) {
    return false;
  }
  return loadMockDatabase().mcp_servers.some(
    (server) => server.id === BUILTIN_ECHO_SERVER_ID && server.isBuiltin && server.enabled,
  );
}

/** 审批等待期间每 50ms 检查一次停止标记；停止时按取消处理。 */
async function waitForApprovalDecision(
  request: ToolApprovalRequest,
  generation: MockGenerationHandle,
): Promise<ToolApprovalDecision | "cancelled"> {
  const holder: { decision: ToolApprovalDecision | null } = { decision: null };
  registerMockApproval(request, (decision) => {
    holder.decision = decision;
  });
  try {
    while (!holder.decision) {
      if (generation.isStopped) {
        return "cancelled";
      }
      await delay(APPROVAL_POLL_INTERVAL_MS);
    }
    return holder.decision;
  } finally {
    removeMockApproval(request.requestId, request.toolCallId);
  }
}

/**
 * 模拟一次内置 Echo 调用：started → ready → 审批 → finished。
 * 事件字段与后端 `ChatStreamEvent` 完全一致。
 */
async function runEchoTool(
  record: MockConversationRecord,
  assistant_node_id: string,
  prompt: string,
  request_id: string,
  generation: MockGenerationHandle,
  channel: MockEventChannel,
): Promise<EchoToolOutcome> {
  const text = Array.from(prompt.replace(/\s+/g, " ").trim()).slice(0, 60).join("");
  const arguments_json = JSON.stringify({ text });
  const tool_call_id = generateId();
  const started_at = Date.now();
  let tool_calls: ToolCallView[] = [
    {
      id: tool_call_id,
      serverId: BUILTIN_ECHO_SERVER_ID,
      toolName: ECHO_TOOL_NAME,
      modelName: ECHO_MODEL_NAME,
      argumentsJson: arguments_json,
      status: "running",
      resultPreview: null,
      errorMessage: null,
      startedAt: started_at,
      finishedAt: null,
    },
  ];

  function commitToolCalls(): void {
    patchNode(record, assistant_node_id, { toolCalls: tool_calls });
    persistConversationRecord(record);
  }

  commitToolCalls();
  emitEvent(channel, {
    type: "toolCallStarted",
    toolCallId: tool_call_id,
    serverId: BUILTIN_ECHO_SERVER_ID,
    toolName: ECHO_TOOL_NAME,
  });
  await delay(TOOL_STEP_DELAY_MS);
  emitEvent(channel, { type: "toolCallReady", toolCallId: tool_call_id, argumentsJson: arguments_json });

  let decision: ToolApprovalDecision | "cancelled";
  const policy = loadMockDatabase().tool_approval_rules[ECHO_MODEL_NAME];
  if (policy === "allow") {
    decision = "allow_once";
  } else {
    tool_calls = replaceToolCall(tool_calls, tool_call_id, {
      status: "awaiting_approval",
    });
    commitToolCalls();
    const request: ToolApprovalRequest = {
      requestId: request_id,
      toolCallId: tool_call_id,
      conversationId: record.summary.id,
      serverId: BUILTIN_ECHO_SERVER_ID,
      toolName: ECHO_TOOL_NAME,
      argumentsJson: arguments_json,
    };
    emitEvent(channel, {
      type: "toolApprovalRequired",
      toolCallId: tool_call_id,
      serverId: BUILTIN_ECHO_SERVER_ID,
      toolName: ECHO_TOOL_NAME,
      argumentsJson: arguments_json,
    });
    decision = await waitForApprovalDecision(request, generation);
  }

  if (decision === "cancelled") {
    const finished_at = Date.now();
    tool_calls = replaceToolCall(tool_calls, tool_call_id, {
      status: "cancelled",
      finishedAt: finished_at,
    });
    commitToolCalls();
    emitEvent(channel, {
      type: "toolCallFinished",
      toolCallId: tool_call_id,
      status: "cancelled",
      resultPreview: null,
      errorMessage: null,
    });
    return { tool_call: tool_calls[0], status: "cancelled", text };
  }

  if (decision === "deny") {
    const finished_at = Date.now();
    tool_calls = replaceToolCall(tool_calls, tool_call_id, {
      status: "denied",
      finishedAt: finished_at,
    });
    commitToolCalls();
    emitEvent(channel, {
      type: "toolCallFinished",
      toolCallId: tool_call_id,
      status: "denied",
      resultPreview: null,
      errorMessage: null,
    });
    return { tool_call: tool_calls[0], status: "denied", text };
  }

  tool_calls = replaceToolCall(tool_calls, tool_call_id, { status: "running" });
  commitToolCalls();
  await delay(TOOL_STEP_DELAY_MS);
  if (generation.isStopped) {
    tool_calls = replaceToolCall(tool_calls, tool_call_id, {
      status: "cancelled",
      finishedAt: Date.now(),
    });
    commitToolCalls();
    emitEvent(channel, {
      type: "toolCallFinished",
      toolCallId: tool_call_id,
      status: "cancelled",
      resultPreview: null,
      errorMessage: null,
    });
    return { tool_call: tool_calls[0], status: "cancelled", text };
  }

  tool_calls = replaceToolCall(tool_calls, tool_call_id, {
    status: "success",
    resultPreview: text,
    finishedAt: Date.now(),
  });
  commitToolCalls();
  emitEvent(channel, {
    type: "toolCallFinished",
    toolCallId: tool_call_id,
    status: "success",
    resultPreview: text,
    errorMessage: null,
  });
  return { tool_call: tool_calls[0], status: "success", text };
}

interface AssistantTurnParams {
  record: MockConversationRecord;
  assistant_node_id: string;
  prompt: string;
  request_id: string;
  generation: MockGenerationHandle;
  channel: MockEventChannel;
}

async function runAssistantTurn(params: AssistantTurnParams): Promise<void> {
  const { record, assistant_node_id, prompt, request_id, generation, channel } = params;
  const tool_calls: ToolCallView[] = [];
  let reply = buildMockReply(prompt);
  // 浏览器预览没有真实模型，用固定文本演示「思考与正文分开」的流式链路。
  const reasoning = await streamReasoning(
    record,
    assistant_node_id,
    "先理解用户的问题，再组织一个简洁准确的回答；如果涉及工具，需要先取得结果。",
    generation,
    channel,
  );

  if (shouldRunEchoTool(prompt) && !generation.isStopped) {
    const outcome = await runEchoTool(
      record,
      assistant_node_id,
      prompt,
      request_id,
      generation,
      channel,
    );
    tool_calls.push(outcome.tool_call);
    if (outcome.status === "cancelled") {
      patchNode(record, assistant_node_id, {
        content: "",
        status: "interrupted",
        updatedAt: Date.now(),
        toolCalls: tool_calls,
      });
      refreshConversationSummary(record);
      persistConversationRecord(record);
      emitEvent(channel, {
        type: "done",
        status: "interrupted",
        content: "",
        reasoningContent: reasoning,
        toolCalls: tool_calls,
      });
      return;
    }
    reply = outcome.status === "success" ? buildEchoReply(outcome.text) : buildDeniedReply();
  }

  const result = await streamReply(
    record,
    assistant_node_id,
    reply,
    generation,
    channel,
    tool_calls,
  );
  finishGeneration(record, result.status, result.content, reasoning, channel, tool_calls);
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
      folderId: null,
    },
    nodes: [],
    activeNodeId: null,
  };
}

async function handleSendMessage(args: MockArgs): Promise<void> {
  const existing_id = readOptionalString(args, "conversationId");
  const request_id = readString(args, "requestId");
  const is_temp = Boolean(args.isTemp);
  const channel = readEventChannel(args);
  const attachments = Array.isArray(args.attachments)
    ? (args.attachments as ConversationAttachment[])
    : [];
  let content = (readOptionalString(args, "content") ?? "").trim();
  if (!content && attachments.length === 0) {
    throw createMockError("invalidInput", "消息内容不能为空");
  }
  if (!content) {
    content = "请阅读以下附件内容。";
  }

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
    user_node.attachments = attachments.map(({ name, text, sourcePath, kind, mimeType }) => ({
      name,
      text,
      sourcePath: sourcePath ?? null,
      kind: kind ?? "text",
      mimeType: mimeType ?? null,
    }));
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

    await runAssistantTurn({
      record,
      assistant_node_id: assistant_node.id,
      prompt: content,
      request_id,
      generation,
      channel,
    });
  } finally {
    removeMockGeneration(request_id);
  }
}

async function handleRegenerateMessage(args: MockArgs): Promise<void> {
  const conversation_id = readString(args, "conversationId");
  const assistant_node_id = readString(args, "assistantNodeId");
  const request_id = readString(args, "requestId");
  const channel = readEventChannel(args);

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

    await runAssistantTurn({
      record,
      assistant_node_id: sibling.id,
      prompt: parent_content,
      request_id,
      generation,
      channel,
    });
  } finally {
    removeMockGeneration(request_id);
  }
}

function handleStopGeneration(args: MockArgs): void {
  const request_id = readString(args, "requestId");
  requestStopMockGeneration(request_id);
}

function handleResolveToolApproval(args: MockArgs): void {
  const request_id = readString(args, "requestId");
  const tool_call_id = readString(args, "toolCallId");
  const raw_decision = readString(args, "decision");
  if (
    raw_decision !== "allow_once" &&
    raw_decision !== "always_allow" &&
    raw_decision !== "deny"
  ) {
    throw createMockError("invalidInput", `未知的审批决策 ${raw_decision}`);
  }
  const decision = raw_decision as ToolApprovalDecision;
  const request = resolveMockApproval(request_id, tool_call_id, decision);
  if (decision === "always_allow") {
    const database = loadMockDatabase();
    database.tool_approval_rules[`${request.serverId}__${request.toolName}`] = "allow";
    saveMockDatabaseNow();
  }
}

export const chat_command_handlers: Record<string, MockHandler> = {
  send_message: (args) => handleSendMessage(args),
  regenerate_message: (args) => handleRegenerateMessage(args),
  stop_generation: (args) => {
    handleStopGeneration(args);
    return undefined;
  },
  resolve_tool_approval: (args) => {
    handleResolveToolApproval(args);
    return undefined;
  },
};

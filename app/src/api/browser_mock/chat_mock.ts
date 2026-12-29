import { generateId } from "@/shared/lib/id";
import type {
  ConversationAttachment,
  MessageBlock,
  NodeStatus,
  SummaryItem,
  ToolApprovalDecision,
  ToolApprovalRequest,
  ToolCallView,
} from "@/types/domain";
import {
  appendMessageRecord,
  createAssistantSibling,
  ensureNotStreaming,
  findNodeInRecord,
  generateMockTopicTitle,
  renameDefaultTitle,
} from "./conversation_mock";
import { reconcileHistoryConversation } from "./history_mock";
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
  requestSteerMockGeneration,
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
    blocks?: MessageBlock[];
    processItems?: SummaryItem[];
    steered?: boolean;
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

async function streamTextBubble(
  record: MockConversationRecord,
  assistant_node_id: string,
  reply: string,
  generation: MockGenerationHandle,
  channel: MockEventChannel,
  blocks: MessageBlock[],
  process_items: SummaryItem[],
  intent = "正在向你写入发送消息",
): Promise<{ status: NodeStatus; content: string }> {
  const block_id = generateId();
  const created_at = Date.now();
  const summary_id = generateId();
  const summary_item: SummaryItem = {
    id: summary_id,
    roundId: assistant_node_id,
    text: intent,
    behavior: "输出文本",
    intent,
    icon: "message-circle",
    source: "assistant_text",
    detail: {
      mainContent: "",
      toolCalling: {
        name: "assistant_text",
        serverId: "builtin-ui",
        intent,
        status: "running",
      },
    },
    createdAt: created_at,
  };
  process_items.push(summary_item);
  emitEvent(channel, { type: "summaryItemAdded", item: summary_item });
  emitEvent(channel, { type: "blockStarted", blockId: block_id, createdAt: created_at });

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
      emitEvent(channel, { type: "blockDelta", blockId: block_id, text: chunk });
      emitEvent(channel, { type: "delta", text: chunk });
    }
    if (cursor < chars.length) {
      await delay(80 + (turn % 3) * 20);
    }
    turn += 1;
  }

  if (content.trim()) {
    blocks.push({ kind: "text", id: block_id, content, createdAt: created_at });
  }
  const finalized_summary: SummaryItem = {
    ...summary_item,
    detail: {
      mainContent: content,
      toolCalling: {
        name: "assistant_text",
        serverId: "builtin-ui",
        intent,
        status: generation.isStopped ? "canceled" : "success",
      },
    },
  };
  const idx = process_items.findIndex((item) => item.id === summary_id);
  if (idx >= 0) {
    process_items[idx] = finalized_summary;
  }
  emitEvent(channel, { type: "summaryItemUpdated", item: finalized_summary });

  const status: NodeStatus = generation.isStopped ? "interrupted" : "complete";
  patchNode(record, assistant_node_id, {
    content,
    status,
    updatedAt: Date.now(),
    blocks: [...blocks],
    processItems: [...process_items],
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
  blocks: MessageBlock[],
  process_items: SummaryItem[],
): void {
  persistConversationRecord(record);
  emitEvent(channel, {
    type: "done",
    status,
    content,
    reasoningContent: reasoning_content,
    toolCalls: tool_calls,
    blocks,
    processItems: process_items,
  });
}

/** 触发条件只有两条：内置 Echo 已启用，且消息包含 echo（不区分大小写）。 */
function shouldRunEchoTool(message: string): boolean {
  if (!/echo/i.test(message)) {
    return false;
  }
  return loadMockDatabase().plugins.some(
    (plugin) =>
      plugin.id === BUILTIN_ECHO_SERVER_ID &&
      plugin.source === "builtin" &&
      plugin.enabled,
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
      // echo 是普通工具：可以记住「始终允许」。
      alwaysAsk: false,
      canAllowAlways: true,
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
      canAllowAlways: true,
    };
    emitEvent(channel, {
      type: "toolApprovalRequired",
      toolCallId: tool_call_id,
      serverId: BUILTIN_ECHO_SERVER_ID,
      toolName: ECHO_TOOL_NAME,
      argumentsJson: arguments_json,
      canAllowAlways: true,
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
  const blocks: MessageBlock[] = [];
  const process_items: SummaryItem[] = [];
  let reply = buildMockReply(prompt);

  const reasoning_text =
    "先理解用户的问题，再判断是否需要查询待办、日程或记忆；拆分成更轻松的短气泡与卡片来展示。";
  const reasoning = await streamReasoning(
    record,
    assistant_node_id,
    reasoning_text,
    generation,
    channel,
  );

  function finishSteeredTurn(): void {
    const content = blocks
      .filter((block): block is Extract<MessageBlock, { kind: "text" }> => block.kind === "text")
      .map((block) => block.content.trim())
      .filter(Boolean)
      .join("\n\n");
    patchNode(record, assistant_node_id, {
      content,
      status: "interrupted",
      updatedAt: Date.now(),
      toolCalls: tool_calls,
      blocks: [...blocks],
      processItems: process_items,
      steered: true,
    });
    refreshConversationSummary(record);
    finishGeneration(
      record,
      "interrupted",
      content,
      reasoning,
      channel,
      tool_calls,
      blocks,
      process_items,
    );
  }

  if (reasoning.trim()) {
    const thinking_item: SummaryItem = {
      id: generateId(),
      roundId: assistant_node_id,
      text: "正在理解你的需求并规划回复步骤",
      behavior: "思考",
      icon: "brain",
      source: "thinking_summary",
      detail: { thinking: reasoning },
      createdAt: Date.now(),
    };
    process_items.push(thinking_item);
    emitEvent(channel, { type: "summaryItemAdded", item: thinking_item });
    await delay(1200);
  }

  let final_intent = "正在为你整理回复内容";
  const wants_schedule_demo = /待办|日程|有啥活|安排/.test(prompt);
  if (wants_schedule_demo && !generation.isStopped) {
    await streamTextBubble(
      record,
      assistant_node_id,
      "稍等噢，我看看。",
      generation,
      channel,
      blocks,
      process_items,
      "正在先给你回个招呼",
    );
    if (!generation.isStopped) {
      const db = loadMockDatabase();
      const schedule_ids = db.schedules.slice(0, 3).map((item) => item.id);
      const query_summary: SummaryItem = {
        id: generateId(),
        roundId: assistant_node_id,
        text: "正在查看你今天的待办与日程",
        behavior: "读与写",
        intent: "正在查看你今天的待办与日程",
        icon: "calendar",
        source: "toolCalling",
        detail: {
          toolCalling: {
            name: "list_schedule_occurrences",
            serverId: "builtin-schedule",
            intent: "正在查看你今天的待办与日程",
            args: { kind: "todo" },
            result: { count: schedule_ids.length },
            status: "success",
          },
        },
        createdAt: Date.now(),
      };
      process_items.push(query_summary);
      emitEvent(channel, { type: "summaryItemAdded", item: query_summary });
      await delay(1400);

      if (generation.steerRequested && !generation.isStopped) {
        finishSteeredTurn();
        return;
      }

      if (schedule_ids.length > 0 && !generation.isStopped) {
        const card_block: MessageBlock = {
          kind: "feature_card",
          id: generateId(),
          cardType: "schedule",
          title: "今天的待办安排",
          itemIds: schedule_ids,
          createdAt: Date.now(),
        };
        blocks.push(card_block);
        emitEvent(channel, { type: "blockAdded", block: card_block });
        const card_summary: SummaryItem = {
          id: generateId(),
          roundId: assistant_node_id,
          text: "正在为你整理待办事项卡片",
          behavior: "用其他工具",
          intent: "正在为你整理待办事项卡片",
          icon: "layout-grid",
          source: "toolCalling",
          detail: {
            toolCalling: {
              name: "show_cards",
              serverId: "builtin-ui",
              intent: "正在为你整理待办事项卡片",
              args: { cardType: "schedule", itemIds: schedule_ids },
              result: { ok: true, renderedCount: schedule_ids.length },
              status: "success",
            },
          },
          createdAt: Date.now(),
        };
        process_items.push(card_summary);
        emitEvent(channel, { type: "summaryItemAdded", item: card_summary });
        await delay(900);
        reply = "我看你还挺忙的，要不先从上面这个简单的入手？";
        final_intent = "正在为你整理待办建议";
      } else {
        reply = "我帮你翻了一圈日程表，今天暂时还没有待办安排，可以轻松一点，或者告诉我帮你新建一条。";
        final_intent = "正在向你说明今日日程情况";
      }
    }
  } else if (/多步|排查|multi-step/i.test(prompt) && !generation.isStopped) {
    // 多步工具轮演示：每步 = 一段过程文本 + 一个工具摘要，step 结束后检查「待发送」让位标记。
    for (let step = 1; step <= 3 && !generation.isStopped; step += 1) {
      const step_text = `第 ${step} 步：正在核对相关线索与工具结果。`;
      await streamTextBubble(
        record,
        assistant_node_id,
        step_text,
        generation,
        channel,
        blocks,
        process_items,
        `正在执行第 ${step} 步排查`,
      );
      if (generation.isStopped) {
        break;
      }
      patchNode(record, assistant_node_id, { status: "streaming" });
      const step_summary: SummaryItem = {
        id: generateId(),
        roundId: assistant_node_id,
        text: `正在执行第 ${step} 步工具检查`,
        behavior: "用其他工具",
        intent: `正在执行第 ${step} 步工具检查`,
        icon: "wrench",
        source: "toolCalling",
        detail: {
          toolCalling: {
            name: ECHO_TOOL_NAME,
            serverId: BUILTIN_ECHO_SERVER_ID,
            intent: `第 ${step} 步检查`,
            args: { step },
            result: `step-${step}-ok`,
            status: "success",
          },
        },
        createdAt: Date.now(),
      };
      process_items.push(step_summary);
      emitEvent(channel, { type: "summaryItemAdded", item: step_summary });
      await delay(2400);
      if (generation.steerRequested) {
        finishSteeredTurn();
        return;
      }
    }
    if (generation.isStopped) {
      patchNode(record, assistant_node_id, {
        status: "interrupted",
        updatedAt: Date.now(),
      });
      refreshConversationSummary(record);
      finishGeneration(
        record,
        "interrupted",
        blocks
          .filter(
            (block): block is Extract<MessageBlock, { kind: "text" }> =>
              block.kind === "text",
          )
          .map((block) => block.content)
          .join("\n\n"),
        reasoning,
        channel,
        tool_calls,
        blocks,
        process_items,
      );
      return;
    }
    reply = "多步排查已经跑完，以上是每一步的中间结论。";
  } else if (shouldRunEchoTool(prompt) && !generation.isStopped) {
    const echo_summary_id = generateId();
    const echo_summary: SummaryItem = {
      id: echo_summary_id,
      roundId: assistant_node_id,
      text: "正在执行回显测试工具",
      behavior: "用其他工具",
      intent: "正在执行回显测试工具",
      icon: "wrench",
      source: "toolCalling",
      detail: {
        toolCalling: {
          name: ECHO_TOOL_NAME,
          serverId: BUILTIN_ECHO_SERVER_ID,
          intent: "正在执行回显测试工具",
          args: { text: prompt },
          status: "running",
        },
      },
      createdAt: Date.now(),
    };
    process_items.push(echo_summary);
    emitEvent(channel, { type: "summaryItemAdded", item: echo_summary });

    const outcome = await runEchoTool(
      record,
      assistant_node_id,
      prompt,
      request_id,
      generation,
      channel,
    );
    tool_calls.push(outcome.tool_call);
    const updated_echo_summary: SummaryItem = {
      ...echo_summary,
      detail: {
        toolCalling: {
          toolCallId: outcome.tool_call.id,
          name: ECHO_TOOL_NAME,
          serverId: BUILTIN_ECHO_SERVER_ID,
          intent: "正在执行回显测试工具",
          args: { text: outcome.text },
          result: outcome.status === "success" ? outcome.text : null,
          status: outcome.status === "success" ? "success" : "canceled",
        },
      },
    };
    const idx = process_items.findIndex((item) => item.id === echo_summary_id);
    if (idx >= 0) {
      process_items[idx] = updated_echo_summary;
    }
    emitEvent(channel, { type: "summaryItemUpdated", item: updated_echo_summary });

    if (outcome.status === "cancelled") {
      patchNode(record, assistant_node_id, {
        content: "",
        status: "interrupted",
        updatedAt: Date.now(),
        toolCalls: tool_calls,
        blocks,
        processItems: process_items,
      });
      refreshConversationSummary(record);
      persistConversationRecord(record);
      emitEvent(channel, {
        type: "done",
        status: "interrupted",
        content: "",
        reasoningContent: reasoning,
        toolCalls: tool_calls,
        blocks,
        processItems: process_items,
      });
      return;
    }
    if (generation.steerRequested) {
      finishSteeredTurn();
      return;
    }
    reply = outcome.status === "success" ? buildEchoReply(outcome.text) : buildDeniedReply();
    final_intent =
      outcome.status === "success"
        ? "正在向你说明工具执行结果"
        : "正在告知你工具调用已拒绝";
  }

  const result = await streamTextBubble(
    record,
    assistant_node_id,
    reply,
    generation,
    channel,
    blocks,
    process_items,
    final_intent,
  );
  if (result.status === "complete") {
    const overall_intent =
      process_items
        .slice()
        .reverse()
        .find((item) => item.source === "assistant_text" && item.intent?.trim())
        ?.intent?.trim() || "已完成回复";
    const last_item = process_items[process_items.length - 1];
    if (!(last_item && last_item.source === "assistant_text" && last_item.text.trim() === overall_intent)) {
      const final_item: SummaryItem = {
        id: `sum_final_${assistant_node_id}`,
        roundId: assistant_node_id,
        text: overall_intent,
        behavior: "输出文本",
        intent: overall_intent,
        icon: "message-circle",
        source: "assistant_text",
        detail: {
          mainContent: result.content || undefined,
          toolCalling: {
            name: "assistant_text",
            serverId: "builtin-ui",
            intent: overall_intent,
            status: "success",
          },
        },
        createdAt: Date.now(),
      };
      process_items.push(final_item);
      emitEvent(channel, { type: "summaryItemAdded", item: final_item });
    }
  }
  patchNode(record, assistant_node_id, {
    content: result.content,
    status: result.status,
    updatedAt: Date.now(),
    toolCalls: tool_calls,
    blocks,
    processItems: process_items,
  });
  finishGeneration(
    record,
    result.status,
    result.content,
    reasoning,
    channel,
    tool_calls,
    blocks,
    process_items,
  );
  if (result.status === "complete") {
    generateMockTopicTitle(record, prompt);
  }
}

function createEmptyRecord(conversation_id: string, is_temp: boolean): MockConversationRecord {
  const now = Date.now();
  return {
    titleSource: "derived",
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

function normalizeMockAttachments(input: unknown): ConversationAttachment[] {
  const raw = Array.isArray(input) ? (input as ConversationAttachment[]) : [];
  return raw.map(({ name, text, sourcePath, kind, mimeType }) => ({
    name,
    text,
    sourcePath: sourcePath ?? null,
    kind: kind ?? "text",
    mimeType: mimeType ?? null,
  }));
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
  const batch_items: Array<{ content: string; attachments: ConversationAttachment[] }> = [
    { content, attachments },
  ];
  if (Array.isArray(args.extraUserMessages)) {
    for (const entry of args.extraUserMessages) {
      if (!entry || typeof entry !== "object") {
        continue;
      }
      const extra = entry as { content?: unknown; attachments?: unknown };
      const extra_text = typeof extra.content === "string" ? extra.content.trim() : "";
      const extra_attachments = normalizeMockAttachments(extra.attachments);
      if (!extra_text && extra_attachments.length === 0) {
        continue;
      }
      batch_items.push({
        content: extra_text || "请阅读以下附件内容。",
        attachments: extra_attachments,
      });
    }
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
    const user_nodes = batch_items.map((item) => {
      const user_node = appendMessageRecord(record, "user", item.content, "complete");
      user_node.attachments = item.attachments.map(
        ({ name, text, sourcePath, kind, mimeType }) => ({
          name,
          text,
          sourcePath: sourcePath ?? null,
          kind: kind ?? "text",
          mimeType: mimeType ?? null,
        }),
      );
      return user_node;
    });
    const first_user = user_nodes[0];
    const assistant_node = appendMessageRecord(record, "assistant", "", "streaming");
    renameDefaultTitle(record, content);
    refreshConversationSummary(record);
    if (record.summary.isTemp) {
      if (!existing_id) {
        registerTempSession(record);
      }
    } else {
      persistConversationRecord(record);
      reconcileHistoryConversation(target_id);
    }

    emitEvent(channel, {
      type: "started",
      requestId: request_id,
      conversationId: target_id,
      userNodeId: first_user.id,
      assistantNodeId: assistant_node.id,
      userNodeIds: user_nodes.map((node) => node.id),
    });

    await runAssistantTurn({
      record,
      assistant_node_id: assistant_node.id,
      prompt: batch_items.map((item) => item.content).join("\n"),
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
    reconcileHistoryConversation(conversation_id);

    emitEvent(channel, {
      type: "started",
      requestId: request_id,
      conversationId: conversation_id,
      userNodeId: original.parentId ?? "",
      assistantNodeId: sibling.id,
      userNodeIds: original.parentId ? [original.parentId] : [],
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
  if (decision === "always_allow" && request.canAllowAlways !== false) {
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
  steer_generation: (args) => {
    requestSteerMockGeneration(readString(args, "requestId"));
    return undefined;
  },
  resolve_tool_approval: (args) => {
    handleResolveToolApproval(args);
    return undefined;
  },
};

/**
 * 与 Rust DTO 一一对应的领域类型。
 * Rust 侧统一使用 `#[serde(rename_all = "camelCase")]`（枚举 origin / tool status 为 snake_case）。
 */

export type ChatRole = "user" | "assistant" | "tool" | "system";

export type NodeStatus = "complete" | "streaming" | "interrupted" | "error";

export type NodeOrigin = "generated" | "edited_copy" | "copied" | "regenerated";

/** 工具调用在助手节点内的执行状态，与后端 `ToolCallStatus` 一致。 */
export type ToolCallStatus =
  | "running"
  | "awaiting_approval"
  | "success"
  | "error"
  | "denied"
  | "cancelled";

/** 助手节点内嵌的一次工具调用轨迹。 */
export interface ToolCallView {
  id: string;
  serverId: string;
  /** 服务器上报的原始工具名。 */
  toolName: string;
  /** 发给模型的规范化工具名。 */
  modelName: string;
  argumentsJson: string;
  status: ToolCallStatus;
  resultPreview: string | null;
  errorMessage: string | null;
  startedAt: number;
  finishedAt: number | null;
}

/** 待审批的工具调用；后端凭 `requestId + toolCallId` 唤醒 Agent 循环。 */
export interface ToolApprovalRequest {
  requestId: string;
  toolCallId: string;
  conversationId: string;
  serverId: string;
  toolName: string;
  argumentsJson: string;
}

export type ToolApprovalDecision = "allow_once" | "always_allow" | "deny";

/** 用户消息携带的文件提取文本。 */
export interface ConversationAttachment {
  name: string;
  text: string;
}

/** 本地文件提取结果，供发送前暂存。 */
export interface UploadedDocument {
  name: string;
  text: string;
  warnings: string[];
}

/** 一次文件选择/拖拽的结果；单个文件失败不影响其他文件。 */
export interface DocumentPickResult {
  documents: UploadedDocument[];
  failures: { name: string; message: string }[];
}

export interface ConversationNode {
  id: string;
  conversationId: string;
  parentId: string | null;
  role: ChatRole;
  content: string;
  /** 思考/推理内容，与正文分开保存与展示；旧数据为空串。 */
  reasoningContent: string;
  status: NodeStatus;
  /** 生成失败时的可读错误原因；其余状态为 null。 */
  errorMessage: string | null;
  origin: NodeOrigin;
  copiedFromNodeId: string | null;
  toolCalls: ToolCallView[];
  /** 用户消息携带的附件；其他角色为空。 */
  attachments: ConversationAttachment[];
  createdAt: number;
  updatedAt: number;
  seq: number;
}

export interface ConversationSummary {
  id: string;
  title: string;
  isPinned: boolean;
  isTemp: boolean;
  preview: string;
  /** 是否已有消息，由后端统一计算。 */
  hasMessages: boolean;
  lastMessageAt: number;
  createdAt: number;
  updatedAt: number;
  /** 所属文件夹；null 表示未归类。 */
  folderId: string | null;
}

/** 单层会话文件夹。 */
export interface ConversationFolder {
  id: string;
  name: string;
  createdAt: number;
  updatedAt: number;
}

export interface ConversationSnapshot {
  conversation: ConversationSummary;
  nodes: ConversationNode[];
  activeNodeId: string | null;
  /** 刷新页面后据此恢复待审批卡片；非生成中的会话恒为 null。 */
  pendingApproval: ToolApprovalRequest | null;
  /** 后台仍在生成时的 request id；刷新后前端据此恢复停止按钮。 */
  activeRequestId: string | null;
}

/** 一条仍在后台运行的生成任务；用于刷新后恢复全部会话的侧栏脉冲。 */
export interface ActiveGeneration {
  conversationId: string;
  requestId: string;
}

/** 推理参数方言：决定写哪个厂商字段。 */
export type ModelReasoningDialect = "none" | "openai" | "deepseek" | "anthropic" | "gemini";
/** 思考强度；off 表示不发送任何推理字段。 */
export type ModelReasoningEffort = "off" | "minimal" | "low" | "medium" | "high" | "max";
export type ModelExtraParamType = "string" | "number" | "boolean" | "json";

/** 用户追加的请求参数；value 统一以文本保存，按 valueType 转换。 */
export interface ModelConfigExtraParam {
  key: string;
  valueType: ModelExtraParamType;
  value: string;
}

/** 单个模型的差异化设置；缺省继承厂商层默认。 */
export interface ModelSetting {
  supportsReasoning: boolean;
  /** 该模型默认强度；null 表示跟随厂商层。 */
  reasoningEffort: ModelReasoningEffort | null;
}

export interface ModelConfigView {
  id: string;
  name: string;
  baseUrl: string;
  model: string;
  models: string[];
  temperature: number;
  maxTokens: number | null;
  contextWindow: number;
  reasoningDialect: ModelReasoningDialect;
  reasoningEffort: ModelReasoningEffort;
  /** 模型级覆盖；key 为模型名，缺省条目表示继承厂商设置并支持思考。 */
  modelSettings: Record<string, ModelSetting>;
  extraParams: ModelConfigExtraParam[];
  isDefault: boolean;
  hasApiKey: boolean;
  createdAt: number;
  updatedAt: number;
}

export interface ModelConfigInput {
  id?: string | null;
  name: string;
  baseUrl: string;
  /// 兼容字段；传了 models 时以 models 为准，可省略。
  model?: string | null;
  models?: string[] | null;
  apiKey?: string | null;
  temperature?: number | null;
  maxTokens?: number | null;
  contextWindow?: number | null;
  reasoningDialect?: ModelReasoningDialect | null;
  reasoningEffort?: ModelReasoningEffort | null;
  /** 未传时保留已有值；只会保存当前 models 内的条目。 */
  modelSettings?: Record<string, ModelSetting> | null;
  extraParams?: ModelConfigExtraParam[] | null;
  isDefault?: boolean | null;
}

export interface TestModelResult {
  ok: boolean;
  message: string;
  latencyMs: number;
}

export interface AppMeta {
  version: string;
  dataDir: string;
  platform: string;
}

/** MCP 传输配置；`kind` 与外层字段一起序列化。 */
export interface McpKeyValue {
  name: string;
  value: string;
}

export type McpTransport =
  | { kind: "stdio"; command: string; args: string[]; env: McpKeyValue[] }
  | { kind: "http"; url: string; headers: McpKeyValue[] }
  | { kind: "builtin"; provider: string };

export interface McpServerView {
  id: string;
  name: string;
  transport: McpTransport;
  enabled: boolean;
  isBuiltin: boolean;
  createdAt: number;
  updatedAt: number;
}

export interface McpServerInput {
  id?: string | null;
  name: string;
  transport: McpTransport;
  enabled?: boolean | null;
}

export interface McpToolInfo {
  name: string;
  description: string;
}

export interface McpServerTestResult {
  ok: boolean;
  message: string;
  latencyMs: number;
  tools: McpToolInfo[];
}

export type ContextCompactionKind = "micro" | "summary";

/** 流式事件：字段名与后端 `ChatStreamEvent` 的 camelCase 序列化一致。 */
export type ChatStreamEvent =
  | {
      type: "started";
      requestId: string;
      conversationId: string;
      userNodeId: string;
      assistantNodeId: string;
    }
  | { type: "delta"; text: string }
  | { type: "reasoningDelta"; text: string }
  | {
      type: "toolCallStarted";
      toolCallId: string;
      serverId: string;
      toolName: string;
    }
  | { type: "toolCallReady"; toolCallId: string; argumentsJson: string }
  | {
      type: "toolApprovalRequired";
      toolCallId: string;
      serverId: string;
      toolName: string;
      argumentsJson: string;
    }
  | {
      type: "toolCallFinished";
      toolCallId: string;
      status: ToolCallStatus;
      resultPreview: string | null;
      errorMessage: string | null;
    }
  | { type: "contextCompacted"; kind: ContextCompactionKind; savedTokens: number }
  | {
      type: "done";
      status: NodeStatus;
      content: string;
      reasoningContent: string;
      toolCalls: ToolCallView[];
    }
  | { type: "error"; message: string };

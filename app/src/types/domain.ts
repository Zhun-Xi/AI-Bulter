/**
 * 与 Rust DTO 一一对应的领域类型。
 * Rust 侧统一使用 `#[serde(rename_all = "camelCase")]`（枚举 origin 为 snake_case）。
 */

export type ChatRole = "user" | "assistant" | "tool" | "system";

export type NodeStatus = "complete" | "streaming" | "interrupted" | "error";

export type NodeOrigin = "generated" | "edited_copy" | "copied" | "regenerated";

export interface ToolCallPreview {
  id: string;
  name: string;
  argumentsJson: string;
  resultPreview: string | null;
}

export interface ConversationNode {
  id: string;
  conversationId: string;
  parentId: string | null;
  role: ChatRole;
  content: string;
  status: NodeStatus;
  /** 生成失败时的可读错误原因；其余状态为 null。 */
  errorMessage: string | null;
  origin: NodeOrigin;
  copiedFromNodeId: string | null;
  toolCalls: ToolCallPreview[];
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
}

export interface ConversationSnapshot {
  conversation: ConversationSummary;
  nodes: ConversationNode[];
  activeNodeId: string | null;
}

export interface ModelConfigView {
  id: string;
  name: string;
  baseUrl: string;
  model: string;
  temperature: number;
  maxTokens: number | null;
  isDefault: boolean;
  hasApiKey: boolean;
  createdAt: number;
  updatedAt: number;
}

export interface ModelConfigInput {
  id?: string | null;
  name: string;
  baseUrl: string;
  model: string;
  apiKey?: string | null;
  temperature?: number | null;
  maxTokens?: number | null;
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

export type ChatStreamEvent =
  | {
      type: "started";
      requestId: string;
      conversationId: string;
      userNodeId: string;
      assistantNodeId: string;
    }
  | { type: "delta"; text: string }
  | { type: "done"; status: NodeStatus; content: string }
  | { type: "error"; message: string };

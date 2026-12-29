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
  /** AI 填写的本次工具调用意图说明，用于摘要行与过程抽屉。 */
  intent?: string | null;
  status: ToolCallStatus;
  resultPreview: string | null;
  errorMessage: string | null;
  /** 审批卡与历史回放共用的内容摘要；随节点持久化，回放时仍可见。 */
  approvalSummary?: string | null;
  /** 发起审批的时刻；无审批为 null。 */
  approvalRequestedAt?: number | null;
  /** 审批决策时刻；用于把审批等待从执行耗时中剔除。 */
  approvalResolvedAt?: number | null;
  /** 该工具强制逐次审批：审批卡不提供「始终允许」。随节点持久化。 */
  alwaysAsk?: boolean;
  /** 后端按 can_persist_allow 计算的「始终允许」显隐结论；缺省时回退用 alwaysAsk 判断。 */
  canAllowAlways?: boolean;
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
  /** 审批卡展示用的内容摘要（如「删除记忆：用户不吃香菜」）；无摘要时为 null。 */
  summary?: string | null;
  /** 是否允许提供「始终允许」，实时审批期间由后端随请求下发。 */
  canAllowAlways?: boolean;
}

export type ToolApprovalDecision = "allow_once" | "always_allow" | "deny";

/** 文档内嵌图片的元信息；载体已由后端按内容寻址落盘。 */
export interface ConversationAttachmentImage {
  name: string;
  mimeType: string;
  /** 所属 section：PPT 为幻灯片序号、PDF 为页码；无法归属时为 null。 */
  sectionIndex?: number | null;
  /** 所属 section 的展示标签（「第 2 页」「幻灯片 2」）。 */
  sectionLabel?: string | null;
  storedPath: string;
  sizeBytes: number;
}

/** 用户消息携带的文件提取文本。 */
export interface ConversationAttachment {
  name: string;
  text: string;
  /** 上传时的本地绝对路径；仅用于复制原始依据，不进入请求正文。 */
  sourcePath?: string | null;
  /** 附件类别：text（文档）/ image / video；旧数据缺省为 text。 */
  kind?: AttachmentKind;
  /** 图片/视频的 MIME；文档为 null。 */
  mimeType?: string | null;
  /** 浏览器预览的图片 data URL；桌面端由 sourcePath 经 asset protocol 解析。 */
  previewUrl?: string | null;
  /** 文档内嵌图片；纯文本与媒体附件为空。 */
  images?: ConversationAttachmentImage[];
}

/** 附件类别。 */
export type AttachmentKind = "text" | "image" | "video";

/** 本地文件提取结果，供发送前暂存。 */
export interface UploadedDocument {
  name: string;
  text: string;
  warnings: string[];
  /** 桌面端返回的源文件绝对路径；浏览器预览为 null。 */
  sourcePath?: string | null;
  /** 附件类别；旧数据缺省为 text。 */
  kind?: AttachmentKind;
  /** 图片/视频的 MIME；文档为 null。 */
  mimeType?: string | null;
  /** 图片/视频的 base64 载荷；不落库，仅随本次请求发送。 */
  dataBase64?: string | null;
  /** 浏览器预览时直接可用的图片 data URL。 */
  previewUrl?: string | null;
  /** 文档内嵌图片；纯文本与媒体附件为空。 */
  images?: ConversationAttachmentImage[];
}

/** 一次文件选择/拖拽的结果；单个文件失败不影响其他文件。 */
export interface DocumentPickResult {
  documents: UploadedDocument[];
  failures: { name: string; message: string }[];
}

/** 过程摘要行为分类，用于默认图标映射与抽屉分类。 */
export type BehaviorType = "思考" | "读与写" | "用其他工具" | "使用连接器" | "输出文本";

/** 过程摘要条目来源。 */
export type SummarySource = "toolCalling" | "assistant_text" | "thinking_summary";

/** 过程抽屉内工具调用详情状态。 */
export type ProcessToolStatus =
  | "running"
  | "awaiting_approval"
  | "success"
  | "failed"
  | "canceled"
  | "killed";

/** 过程抽屉内展开的工具调用详情。 */
export interface ProcessToolCallDetail {
  toolCallId?: string | null;
  name: string;
  serverId?: string | null;
  intent?: string | null;
  args?: unknown;
  result?: unknown;
  status?: ProcessToolStatus;
  errorMessage?: string | null;
}

/** 连续思考段内的过程摘要导航锚点（不改动原思考文本，仅用于跳转定位）。 */
export interface ThinkingNavPoint {
  id: string;
  text: string;
  charOffset: number;
  createdAt: number;
}

/** 过程摘要条目的可展开详情。 */
export interface SummaryItemDetail {
  thinking?: string | null;
  thinkingNav?: ThinkingNavPoint[];
  mainContent?: string | null;
  toolCalling?: ProcessToolCallDetail | null;
}

/** 单条行为摘要项：同时用于主对话区动态摘要行与“查看过程”抽屉折叠项。 */
export interface SummaryItem {
  id: string;
  roundId: string;
  text: string;
  behavior: BehaviorType;
  intent?: string | null;
  /** 自定义图标标识；缺省按 behavior 取默认图标。 */
  icon?: string | null;
  source: SummarySource;
  detail?: SummaryItemDetail | null;
  createdAt: number;
}

/** 助手单轮输出的结构化消息块：支持单轮多正文气泡与 AI 指定 item id 的功能卡片。 */
export type MessageBlock =
  | {
      kind: "text";
      id: string;
      content: string;
      createdAt: number;
    }
  | {
      kind: "feature_card";
      id: string;
      cardType: "schedule" | "memory" | (string & {});
      title?: string | null;
      itemIds: string[];
      createdAt: number;
    };

/** 思考摘要策略：不摘要 / 仅结束时完整摘要 / 实时摘要过长思考。 */
export type ThinkingSummaryStrategy = "none" | "end_only" | "realtime";

/** 聊天过程展示与思考摘要配置。 */
export interface ChatProcessSettings {
  summaryModelConfigId: string | null;
  summaryModel: string | null;
  thinkingSummaryStrategy: ThinkingSummaryStrategy;
  thinkingSummaryIntervalMs: number;
  thinkingSummaryWindowMs: number;
  minSummaryShowMs: number;
  hideSummaryImmediatelyOnRoundEnd: boolean;
  keepSummaryBarAfterRoundEnd: boolean;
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
  /** 是否因「待发送」队列在 step 边界让位而中断（区别于用户手动停止）。 */
  steered?: boolean;
  origin: NodeOrigin;
  copiedFromNodeId: string | null;
  toolCalls: ToolCallView[];
  /** 助手单轮输出的结构化消息块（多正文气泡 + 功能卡片）；旧数据为空数组。 */
  blocks?: MessageBlock[];
  /** 本轮过程摘要项归档；旧数据为空数组。 */
  processItems?: SummaryItem[];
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
/**
 * 思考强度档位；用户在模型设置里勾选的自由字符串（内置档位之外可加自定义档位），
 * 发送时按方言原样透传。`off`/`none` 与空值都表示不发送。
 */
export type ModelReasoningEffort = ModelReasoningLevel | (string & {});
export type ModelExtraParamType = "string" | "number" | "boolean" | "json";

/** HTTP 协议格式：chat = chat/completions，responses = /responses。 */
export type ModelApiFormat = "chat" | "responses";
/** 模型输入类型。 */
export type ModelInputType = "text" | "image" | "video" | "audio" | "pdf";
/** 模型能力。 */
export type ModelCapability = "structuredOutput" | "nativeSearch" | "systemMessage";
/** 推理档位（含 xhigh 与 none，与 Rust `ALL_REASONING_LEVELS` 对齐）。 */
export type ModelReasoningLevel = "none" | "low" | "medium" | "high" | "xhigh" | "max";

/** 用户追加的请求参数；value 统一以文本保存，按 valueType 转换。 */
export interface ModelConfigExtraParam {
  key: string;
  valueType: ModelExtraParamType;
  value: string;
}

/** 单个模型的差异化设置；推理参数（方言/强度/档位/映射）全部落在模型层，厂商层不再持有。 */
export interface ModelSetting {
  supportsReasoning: boolean;
  /** 推理参数方言：决定写哪个厂商字段；缺省 'none' 表示不发任何推理字段。 */
  reasoningDialect: ModelReasoningDialect;
  /** 该模型默认强度；null 表示不覆盖，按方言默认处理。 */
  reasoningEffort: ModelReasoningEffort | null;
  /** 模型是否在对话页可选；缺省 true。 */
  enabled: boolean;
  /** 该模型的上下文窗口；null 表示沿用厂商层。 */
  contextWindow: number | null;
  /** 该模型的最大输出 token；null 表示沿用厂商层。 */
  maxOutputTokens: number | null;
  /** 输入类型；空数组表示只支持文本。 */
  inputTypes: ModelInputType[];
  /** 模型能力。 */
  capabilities: ModelCapability[];
  /** 可选推理档位（原样透传给模型的档位名）；空数组表示使用全局档位表。 */
  reasoningLevels: string[];
  /** 该模型专属推理参数映射；null 表示使用内置方言映射。 */
  reasoningMapping: Record<string, unknown> | null;
  /** 该模型的采样温度；null 表示沿用厂商层。 */
  temperature: number | null;
  /** 该模型的最大输出 token；null 表示沿用厂商层。 */
  maxTokens: number | null;
  /** 思考强度的请求体字段名（如 reasoning_effort）；null 表示走内置方言映射。 */
  reasoningParamName: string | null;
}

/** 用户自定义的 HTTP 请求头条目。 */
export interface ModelConfigHeader {
  enabled: boolean;
  key: string;
  value: string;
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
  /** HTTP 协议格式；旧数据缺省为 chat。 */
  apiFormat: ModelApiFormat;
  /** 模型级覆盖；key 为模型名，缺省条目表示继承厂商设置并支持思考。 */
  modelSettings: Record<string, ModelSetting>;
  /** 供应商预设 id（如 openai / deepseek / custom）；旧数据为 null/undefined。 */
  presetId?: string | null;
  /** 自定义 HTTP 请求头列表；旧数据默认为空数组。 */
  customHeaders?: ModelConfigHeader[];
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
  /** 未传时保留已有值，新建配置默认 chat。 */
  apiFormat?: ModelApiFormat | null;
  /** 未传时保留已有值；只会保存当前 models 内的条目。 */
  modelSettings?: Record<string, ModelSetting> | null;
  /** 未传时保留已有值。 */
  presetId?: string | null;
  /** 未传时保留已有值。 */
  customHeaders?: ModelConfigHeader[] | null;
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
  | {
      kind: "stdio";
      command: string;
      args: string[];
      env: McpKeyValue[];
      /** 子进程工作目录；null/缺省表示继承宿主进程当前目录。 */
      cwd?: string | null;
    }
  | { kind: "http"; url: string; headers: McpKeyValue[] };

/** 工具加载策略：eager 直接进 tools 段，on-demand 由 tool_search 按需加载。 */
export type McpToolLoading = "eager" | "on-demand";

export interface McpToolInfo {
  name: string;
  description: string;
  /** 服务器上报的 JSON Schema 参数定义（旧后端数据可能缺省）。 */
  parameters?: Record<string, unknown>;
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
      /** 本批插入的全部用户节点 id（按顺序）；旧事件源缺省时回退为 [userNodeId]。 */
      userNodeIds?: string[];
    }
  | { type: "delta"; text: string }
  | { type: "reasoningDelta"; text: string }
  | { type: "blockStarted"; blockId: string; createdAt: number }
  | { type: "blockDelta"; blockId: string; text: string }
  | { type: "blockAdded"; block: MessageBlock }
  | { type: "summaryItemAdded"; item: SummaryItem }
  | { type: "summaryItemUpdated"; item: SummaryItem }
  | {
      type: "toolCallStarted";
      toolCallId: string;
      serverId: string;
      toolName: string;
    }
  | {
      type: "toolCallReady";
      toolCallId: string;
      argumentsJson: string;
      intent?: string | null;
    }
  | {
      type: "toolApprovalRequired";
      toolCallId: string;
      serverId: string;
      toolName: string;
      argumentsJson: string;
      /** 审批卡展示用的内容摘要；无摘要时为 null 或缺省。 */
      summary?: string | null;
      /** 是否允许提供「始终允许」。 */
      canAllowAlways?: boolean;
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
      blocks?: MessageBlock[];
      processItems?: SummaryItem[];
    }
  | { type: "error"; message: string };

/** 记忆分类，与后端 `MemoryCategory` 一致。 */
export type MemoryCategory =
  | "profile"
  | "preference"
  | "plan"
  | "procedure"
  | "fact"
  | "other";

/** 记忆来源，与后端 `MemorySource` 一致。 */
export type MemorySource = "dialog" | "document" | "manual" | "agent";

export type MemoryStatus = "active" | "archived";

export type MemoryHistoryEvent = "ADD" | "UPDATE" | "DELETE" | "ARCHIVE" | "RESTORE";

/** 向量模型状态，与后端 `MemoryEmbeddingState` 一致。 */
export type MemoryEmbeddingState = "notLoaded" | "loading" | "ready" | "failed";

/** 记忆词嵌入模型来源：本地内置或在线服务商。 */
export type MemoryEmbeddingSource = "local" | "remote";

export type MemoryEmbeddingRebuildState = "idle" | "running" | "completed" | "failed";

export interface MemoryEmbeddingRebuildStatus {
  state: MemoryEmbeddingRebuildState;
  processed: number;
  total: number;
  error: string | null;
}

export interface TestMemoryEmbeddingResult {
  ok: boolean;
  message: string;
  latencyMs: number;
  dim: number | null;
}

/** 记忆摘要中的证据引用。 */
export interface MemoryEvidenceRef {
  evidenceId: string;
  dir: string;
  promptExcerpt: string;
  files: string[];
  status: MemoryStatus;
  createdAt: number;
}

/** 证据详情：在摘要基础上补充 `用户提示词.md` 全文。 */
export interface MemoryEvidenceDetail extends MemoryEvidenceRef {
  userPrompt: string;
}

export interface MemoryRecord {
  id: string;
  content: string;
  category: MemoryCategory;
  source: MemorySource;
  sourceConversationId: string | null;
  sourceConversationTitle: string | null;
  sourceNodeId: string | null;
  sourceExcerpt: string | null;
  status: MemoryStatus;
  evidence: MemoryEvidenceRef[];
  createdAt: number;
  updatedAt: number;
}

export interface MemorySearchHit {
  memory: MemoryRecord;
  score: number;
}

export interface MemoryHistoryEntry {
  id: string;
  memoryId: string;
  event: MemoryHistoryEvent;
  oldContent: string | null;
  newContent: string | null;
  source: string | null;
  createdAt: number;
}

export interface MemoryDetail {
  memory: MemoryRecord;
  history: MemoryHistoryEntry[];
  evidence: MemoryEvidenceDetail[];
}

/** 原始依据目录占用快照。 */
export interface MemoryEvidenceUsage {
  bytes: number;
  files: number;
  records: number;
}

export interface MemoryStats {
  total: number;
  active: number;
  archived: number;
  addedThisWeek: number;
  lastUpdatedAt: number | null;
}

/** 原始依据保存策略：全存 / 全不存 / 交给 AI 判断。 */
export type MemoryEvidencePolicy = "all" | "none" | "ai";

export interface MemorySettings {
  autoRecallEnabled: boolean;
  evidencePolicy: MemoryEvidencePolicy;
}

/** 向量模型阶段：与 state 正交，loading 里还要区分下载与构建会话。 */
export type MemoryEmbeddingPhase = "idle" | "downloading" | "loading";

export interface MemoryEmbeddingStatus {
  state: MemoryEmbeddingState;
  model: string;
  dim: number;
  cacheDir: string;
  error: string | null;
  /** 模型文件是否已全部缓存到本地。 */
  cacheReady: boolean;
  phase: MemoryEmbeddingPhase;
  /** 已完成下载的文件数。 */
  filesDone: number;
  /** 模型文件总数。 */
  filesTotal: number;
  /** 当前文件已下载字节数；未开始下载时为 0。 */
  downloadedBytes: number;
  /** 当前文件总字节数；未知时为 0。 */
  totalBytes: number;
  /** 当前正在下载的文件名；未下载时为 null。 */
  currentFile: string | null;
  /** 当前文件进度百分比 0–100；跨文件会从 100 跳回 0，UI 不应直接使用。 */
  percent: number;
  /** 本次下载会话累计已下载字节（跨文件单调递增）。 */
  overallDownloadedBytes: number;
  /** 本次下载会话需要下载的总字节。 */
  overallTotalBytes: number;
  /** 总进度百分比 0–100；UI 应使用它而不是 `percent`。 */
  overallPercent: number;
  /** 当前生效的记忆模型来源：本地内置或在线服务商。 */
  source: MemoryEmbeddingSource;
  /** 在线来源时绑定的服务商配置 id。 */
  providerConfigId: string | null;
  /** 在线来源时绑定的服务商显示名。 */
  providerName: string | null;
  /** 本地内置模型自身状态（切到在线模型时仍保留可见）。 */
  localState: MemoryEmbeddingState;
  localModel: string;
  localDim: number;
  localError: string | null;
  /** 与当前生效模型不匹配的既有记忆条数。 */
  mismatchedMemoryCount: number;
  /** 记忆总条数。 */
  totalMemoryCount: number;
  /** 历史记忆向量重建进度。 */
  rebuild: MemoryEmbeddingRebuildStatus;
}

/** 无关联记忆的证据记录清理待办项。 */
export interface EvidenceCleanupItem {
  id: string;
  evidenceId: string;
  promptExcerpt: string;
  fileNames: string[];
  memoryCount: number;
  createdAt: number;
}

export interface MemoryListResult {
  items: MemoryRecord[];
  total: number;
}

export interface MemorySearchResult {
  items: MemorySearchHit[];
  /** 过门控后的真实命中数；`items` 已按 limit 截断。 */
  total: number;
}

// ---------------------------------------------------------------------------
// 日程：待办(todo) / 提醒(reminder) / 事件(event)，与后端 schedule DTO 一一对应。
// ---------------------------------------------------------------------------

export type ScheduleKind = "todo" | "reminder" | "event";

/** 基础状态；「已逾期」由后端派生为 occurrence 状态，不在此列。 */
export type TodoStatus = "open" | "done";

/** 展开后的单次状态：逾期按「该次已结束且未完成」派生。 */
export type OccurrenceStatus = "open" | "done" | "overdue";

export type TriggerDateKind =
  | "absolute"
  | "every_day"
  | "weekday"
  | "day_of_month"
  | "month_day";

export type ReminderMethod = "alarm" | "popup";

export type RepeatKind = "daily" | "weekly" | "monthly" | "custom";

export type RepeatUnit = "day" | "week" | "month";

/** 重复的结束条件。 */
export type RepeatEnd =
  | { kind: "never" }
  | { kind: "count"; count: number }
  | { kind: "until"; date: string };

/** 重复规则：库里只存一条，查询时动态展开。 */
export interface RepeatRule {
  kind: RepeatKind;
  /** 仅 kind=custom 时使用。 */
  unit?: RepeatUnit;
  /** 仅 kind=custom 时使用，>=1。 */
  interval?: number;
  end: RepeatEnd;
}

/** 提醒触发时间：日期段 + 时刻两段保存。 */
export interface TriggerSpec {
  dateKind: TriggerDateKind;
  /** absolute: 'YYYY-MM-DD'；weekday: '1'-'7'（周一~周日）；day_of_month: '1'-'31'；month_day: 'MM-DD'；every_day: 空串。 */
  dateValue: string;
  /** 'HH:MM:SS'。 */
  timeOfDay: string;
}

export interface SubTask {
  id: string;
  title: string;
  note: string;
  done: boolean;
}

/** 新建/更新时提交的子任务；id 缺省时由服务端生成。 */
export interface SubTaskInput {
  id?: string | null;
  title: string;
  note?: string | null;
  /**
   * 完成状态。不传表示「保持原样」——更新时后端按 id 继承原值，
   * 新建或新增子任务默认为未完成。只有需要显式改写时才传。
   */
  done?: boolean | null;
}

/** 附加提醒：内联在待办/事件上，字段同提醒但无标题；以父日程边界硬截止。 */
export interface ExtraReminder {
  trigger: TriggerSpec;
  methods: ReminderMethod[];
  repeatRule?: RepeatRule | null;
}

export interface ScheduleAttachment {
  id: string;
  name: string;
  size: number;
  /** 数据目录 raw/schedules/<日程id>/ 下的文件名。 */
  storedName: string;
  addedAt: number;
}

/** 一条日程的权威记录。 */
export interface ScheduleRecord {
  id: string;
  kind: ScheduleKind;
  title: string;
  detail: string;
  startAt: number | null;
  endAt: number | null;
  trigger: TriggerSpec | null;
  repeatRule: RepeatRule | null;
  reminderMethods: ReminderMethod[];
  status: TodoStatus;
  subtasks: SubTask[];
  /** key 为该次开始的毫秒字符串；仅重复待办使用。 */
  occurrenceOverrides: Record<string, boolean>;
  extraReminder: ExtraReminder | null;
  attachments: ScheduleAttachment[];
  createdAt: number;
  updatedAt: number;
}

/** 展开后的单次日程，供时间轴/列表渲染。 */
export interface ScheduleOccurrence {
  /** '<日程id>:<该次开始毫秒>'。 */
  occurrenceId: string;
  scheduleId: string;
  kind: ScheduleKind;
  title: string;
  startAt: number;
  endAt: number | null;
  status: OccurrenceStatus;
  subtasksTotal: number;
  subtasksDone: number;
  reminderMethods: ReminderMethod[];
  /** 附加提醒在本次日程窗口内的触发时刻。 */
  extraReminderTimes: number[];
  isRecurring: boolean;
}

/** 新建/更新日程的统一入参；更新为整体替换（附件与按次状态不受影响）。 */
export interface ScheduleInput {
  kind: ScheduleKind;
  title: string;
  detail?: string | null;
  startAt?: number | null;
  endAt?: number | null;
  trigger?: TriggerSpec | null;
  repeatRule?: RepeatRule | null;
  reminderMethods?: ReminderMethod[] | null;
  subtasks?: SubTaskInput[] | null;
  extraReminder?: ExtraReminder | null;
}

export interface DeleteScheduleResult {
  id: string;
  title: string;
}

// ---------------------------------------------------------------------------
// 插件层：统一插件目录（内置插件 + 外部 MCP 服务器），与后端 plugin DTO 一一对应。
// ---------------------------------------------------------------------------

export type PluginSource = "builtin" | "mcp" | "script";

export type PluginCapabilityTag =
  | "mcpServer"
  | "tools"
  | "dataProviders"
  | "proactiveServices";

export interface PluginView {
  id: string;
  name: string;
  description: string;
  version: string;
  source: PluginSource;
  enabled: boolean;
  isSystem: boolean;
  capabilities: PluginCapabilityTag[];
  builtinProvider: string | null;
  mcpTransport: McpTransport | null;
  toolCount: number;
  proactiveServiceCount: number;
  dataProviders: string[];
  /** 外部 MCP 的稳定工具命名空间；内置插件为 null。 */
  serverName: string | null;
  toolLoading: McpToolLoading;
  toolTimeoutMs: number | null;
  startupTimeoutMs: number | null;
  createdAt: number;
  updatedAt: number;
}

export interface McpPluginInput {
  id?: string | null;
  name: string;
  /** 仅允许 stdio / http。 */
  transport: McpTransport;
  enabled?: boolean | null;
  toolLoading?: McpToolLoading | null;
  toolTimeoutMs?: number | null;
  startupTimeoutMs?: number | null;
}

export interface PluginTestResult {
  ok: boolean;
  message: string;
  latencyMs: number;
  tools: McpToolInfo[];
}

// ---------------------------------------------------------------------------
// 主动服务：注册契约、数据提供者、求值结果与三态 DTO。
// ---------------------------------------------------------------------------

export type WidgetSize = "1x1" | "2x1" | "2x2";

export type ProactiveTrigger = "home_open" | "foreground" | "data_change" | "clock";

export interface ProactiveServiceRegistration {
  /** 全局唯一，如 "builtin-schedule.home"。 */
  id: string;
  pluginId: string;
  name: string;
  description: string;
  data: DataRequirement[];
  rules: ProactiveRule[];
}

export interface DataRequirement {
  /** 注册内引用名，如 "today" / "tomorrow" / "next"。 */
  key: string;
  /** 如 "schedule.occurrences" / "schedule.next"。 */
  provider: string;
  params: Record<string, unknown>;
}

export interface ProactiveRule {
  id: string;
  when: ProactiveCondition;
  widgets: WidgetActivation[];
}

export type ProactiveCondition =
  | {
      kind: "app_open_day_has_items";
      dataKey: string;
      /** "HH:MM" 本地时间，[from, to)。 */
      dayPart?: { from: string; to: string };
      firstOpenOnly?: boolean;
    }
  | {
      kind: "gap_before_next";
      dataKey: string;
      nextKind: "event";
      maxLeadMinutes: number;
    }
  | {
      kind: "ongoing_or_upcoming_event";
      dataKey: string;
      nextKind: "event";
      maxLeadMinutes: number;
    }
  | {
      kind: "count_at_least";
      dataKey: string;
      /** 缺省读取 dataKey 结果本身；支持点路径，如 "total"。 */
      path?: string;
      min: number;
      dayPart?: { from: string; to: string };
      firstOpenOnly?: boolean;
    }
  | {
      kind: "item_within_window";
      dataKey: string;
      itemField: string;
      timeField: "startAt" | "endAt";
      beforeMinutes: number;
      afterMinutes?: number;
      dayPart?: { from: string; to: string };
      firstOpenOnly?: boolean;
    }
  | {
      kind: "elapsed_between";
      dataKey: string;
      field: string;
      minMinutes: number;
      maxMinutes?: number;
      dayPart?: { from: string; to: string };
      firstOpenOnly?: boolean;
    };

export interface WidgetActivation {
  /** 服务内小组件去重键，如 "today_day" / "next_event"。 */
  key: string;
  /** 小组件类型，内置：schedule_day / schedule_event。 */
  type: string;
  size: WidgetSize;
  /** 默认 0；越大越靠前。 */
  priority?: number;
  /** 可含 {"$ref": "dataKey.path"} 数据引用，宿主解析后下发。 */
  props: Record<string, unknown>;
}

export interface ProactiveScheduleItem {
  occurrenceId: string;
  scheduleId: string;
  kind: ScheduleKind;
  title: string;
  detail: string;
  startAt: number;
  endAt: number | null;
  status: OccurrenceStatus;
  subtasksTotal: number;
  subtasksDone: number;
  /** 是否由重复规则展开；重复待办勾选完成时需携带本次 startAt。 */
  isRecurring: boolean;
}

export type ProactiveHomeState =
  | {
      state: "welcome";
      reason: "new_user" | "no_services";
      generatedAt: number;
      nextEvaluationAt: number | null;
    }
  | {
      state: "idle";
      serviceCount: number;
      generatedAt: number;
      nextEvaluationAt: number | null;
    }
  | {
      state: "matched";
      serviceCount: number;
      widgets: MatchedWidget[];
      generatedAt: number;
      nextEvaluationAt: number | null;
    };

export interface MatchedWidget {
  instanceId: string;
  serviceId: string;
  serviceName: string;
  pluginId: string;
  ruleId: string;
  type: string;
  size: WidgetSize;
  priority: number;
  props: Record<string, unknown>;
}

export interface ProactiveServiceView {
  id: string;
  pluginId: string;
  name: string;
  description: string;
  enabled: boolean;
  dataKeys: string[];
  dataProviders: string[];
  ruleCount: number;
}

// ---------------------------------------------------------------------------
// 全历史列表：排序索引链接与键集分页 DTO。
// ---------------------------------------------------------------------------

export interface HistoryCursor {
  sortAt: number;
  userNodeId: string;
}

export interface HistoryRound {
  userNodeId: string;
  conversationId: string;
  /** 查询时取会话当前标题。 */
  title: string;
  sortAt: number;
  /** 实际正文/结构化数据全部来自 conversation_nodes。 */
  nodes: ConversationNode[];
}

export interface HistoryPage {
  rounds: HistoryRound[];
  hasMoreOlder: boolean;
  hasMoreNewer: boolean;
  olderCursor: HistoryCursor | null;
  newerCursor: HistoryCursor | null;
}

export interface ListHistoryRoundsParams {
  cursor?: HistoryCursor | null;
  direction: "older" | "newer";
  /** 默认 30，最大 100。 */
  limit?: number;
}

/** 更新源偏好：自动择优 / 指定渠道。 */
export type UpdateChannelSetting = "auto" | "github" | "gitee";

export interface UpdateSettings {
  channel: UpdateChannelSetting;
  autoFallback: boolean;
  autoCheck: boolean;
  githubRepo: string;
  giteeRepo: string;
}

export interface SourceCandidate {
  channel: string;
  version: string;
  tagName: string;
  title: string;
  notes: string;
  pubDate: string | null;
  releaseUrl: string;
  assetName: string;
  signatureName: string;
  sizeBytes: number | null;
  downloadUrl: string;
  signatureUrl: string;
  latencyMs: number;
}

export interface ChannelStatus {
  channel: string;
  ok: boolean;
  version: string | null;
  latencyMs: number | null;
  message: string | null;
}

export interface UpdateCheckResult {
  currentVersion: string;
  checkedAtMs: number;
  fromCache: boolean;
  hasUpdate: boolean;
  bestVersion: string | null;
  preferredChannel: string | null;
  candidates: SourceCandidate[];
  channelStatuses: ChannelStatus[];
}

export type AppUpdateEvent =
  | { type: "started"; version: string; channel: string; totalBytes: number | null }
  | {
      type: "progress";
      version: string;
      channel: string;
      downloadedBytes: number;
      totalBytes: number | null;
      percent: number;
      bytesPerSec: number;
    }
  | { type: "verifying"; version: string; channel: string }
  | { type: "fallback"; fromChannel: string; toChannel: string; reason: string }
  | { type: "completed"; version: string; channel: string; filePath: string; sizeBytes: number }
  | { type: "cancelled" };

export interface InstallPreparation {
  mode: "desktopInstaller" | "androidPackage";
  version: string;
  filePath: string;
}

export type AndroidInstallResult =
  | { ok: true }
  | { ok: false; code: string; message: string };

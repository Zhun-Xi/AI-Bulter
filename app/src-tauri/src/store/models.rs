//! 对外 DTO。所有类型走 `serde(rename_all = "camelCase")`，与前端 TypeScript 类型一一对应。

use std::collections::BTreeMap;

use serde::{Deserialize, Serialize};

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum ChatRole {
    User,
    Assistant,
    Tool,
    System,
}

impl ChatRole {
    pub const fn as_str(self) -> &'static str {
        match self {
            ChatRole::User => "user",
            ChatRole::Assistant => "assistant",
            ChatRole::Tool => "tool",
            ChatRole::System => "system",
        }
    }

    pub fn from_db(value: &str) -> Option<Self> {
        match value {
            "user" => Some(ChatRole::User),
            "assistant" => Some(ChatRole::Assistant),
            "tool" => Some(ChatRole::Tool),
            "system" => Some(ChatRole::System),
            _ => None,
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum NodeStatus {
    Complete,
    Streaming,
    Interrupted,
    Error,
}

impl NodeStatus {
    pub const fn as_str(self) -> &'static str {
        match self {
            NodeStatus::Complete => "complete",
            NodeStatus::Streaming => "streaming",
            NodeStatus::Interrupted => "interrupted",
            NodeStatus::Error => "error",
        }
    }

    pub fn from_db(value: &str) -> Option<Self> {
        match value {
            "complete" => Some(NodeStatus::Complete),
            "streaming" => Some(NodeStatus::Streaming),
            "interrupted" => Some(NodeStatus::Interrupted),
            "error" => Some(NodeStatus::Error),
            _ => None,
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum NodeOrigin {
    Generated,
    EditedCopy,
    Copied,
    Regenerated,
}

impl NodeOrigin {
    pub const fn as_str(self) -> &'static str {
        match self {
            NodeOrigin::Generated => "generated",
            NodeOrigin::EditedCopy => "edited_copy",
            NodeOrigin::Copied => "copied",
            NodeOrigin::Regenerated => "regenerated",
        }
    }

    pub fn from_db(value: &str) -> Option<Self> {
        match value {
            "generated" => Some(NodeOrigin::Generated),
            "edited_copy" => Some(NodeOrigin::EditedCopy),
            "copied" => Some(NodeOrigin::Copied),
            "regenerated" => Some(NodeOrigin::Regenerated),
            _ => None,
        }
    }
}

/// 工具调用在助手节点内的执行状态。
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum ToolCallStatus {
    #[default]
    Running,
    AwaitingApproval,
    Success,
    Error,
    Denied,
    Cancelled,
}

/// 助手节点内嵌的一次工具调用轨迹。
///
/// 阶段一的演示数据只有 `id` / `name` / `arguments_json` / `result_preview`，
/// 其余字段一律 `#[serde(default)]`，保证旧节点 JSON 仍可读取。
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ToolCallView {
    pub id: String,
    #[serde(default)]
    pub server_id: String,
    /// 服务器上报的原始工具名。
    #[serde(default)]
    pub tool_name: String,
    /// 发给模型的规范化工具名。
    #[serde(default)]
    pub model_name: String,
    #[serde(default)]
    pub arguments_json: String,
    /// 工具调用意图（AI 填写的一句话说明，用于摘要行与过程抽屉）。
    #[serde(default)]
    pub intent: Option<String>,
    #[serde(default)]
    pub status: ToolCallStatus,
    #[serde(default)]
    pub result_preview: Option<String>,
    #[serde(default)]
    pub error_message: Option<String>,
    /// 审批卡与历史回放共用的内容摘要（如「删除记忆：用户不吃香菜」）。
    ///
    /// 审批发起时写入并随节点持久化，因此重新打开会话也能显示人类可读文案，
    /// 不会退化成裸 UUID。
    #[serde(default)]
    pub approval_summary: Option<String>,
    /// 发起审批的时刻；无审批的工具为 `None`。
    #[serde(default)]
    pub approval_requested_at: Option<i64>,
    /// 审批得到决策的时刻（允许或拒绝）；用于把审批等待从执行耗时里剔除。
    #[serde(default)]
    pub approval_resolved_at: Option<i64>,
    /// 该工具是否强制逐次审批（忽略一切长期放行规则）。
    ///
    /// 由工具的审批声明在调用时写入并随节点持久化：前端据此决定审批卡是否提供
    /// 「始终允许」，不再按 serverId 猜测。
    #[serde(default)]
    pub always_ask: bool,
    /// 是否允许持久化「始终允许」规则（与后端 `can_persist_allow` 同源）。
    /// 旧节点 JSON 缺省为 false 时，前端回退用 `always_ask` 判断。
    #[serde(default)]
    pub can_allow_always: bool,
    #[serde(default)]
    pub started_at: i64,
    #[serde(default)]
    pub finished_at: Option<i64>,
}

/// 待审批的工具调用。后端凭 `(request_id, tool_call_id)` 唤醒等待中的 Agent 循环，
/// 前端凭它渲染审批卡片。
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ToolApprovalRequest {
    pub request_id: String,
    pub tool_call_id: String,
    pub conversation_id: String,
    pub server_id: String,
    pub tool_name: String,
    pub arguments_json: String,
    /// 审批卡展示用摘要（如删除记忆的内容），不参与执行。
    #[serde(default)]
    pub summary: Option<String>,
    /// 是否允许提供「始终允许」（由 `can_persist_allow(approval_spec)` 计算并随实时请求下发，
    /// 避免实时审批期间读不到节点持久化轨迹里的 `always_ask`）。
    #[serde(default)]
    pub can_allow_always: bool,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct ConversationAttachment {
    /// 原始文件名，仅用于展示与提示词标题。
    pub name: String,
    /// 提取后的纯文本；权威副本随用户节点持久化。图片/视频为空串。
    pub text: String,
    /// 上传时的本地绝对路径；仅用于复制原始依据，不进入请求正文。
    #[serde(default)]
    pub source_path: Option<String>,
    /// 附件类别：`text`（文档/纯文本）/ `image` / `video`；旧数据缺省为 `text`。
    #[serde(default = "default_attachment_kind")]
    pub kind: String,
    /// 图片/视频的 MIME；文档为 `None`。
    #[serde(default)]
    pub mime_type: Option<String>,
    /// 文档内嵌图片；仅在文档附件上非空，图片/视频附件与旧数据均为空。
    #[serde(default)]
    pub images: Vec<ConversationAttachmentImage>,
}

/// 从文档里提取出来的一张内嵌图片。
///
/// 这类图片没有独立的用户文件，必须由后端按内容寻址落盘后再引用；
/// `stored_path` 指向的是派生副本，删除后可由原文档重新提取。
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ConversationAttachmentImage {
    /// 展示名，如 `page-2.png` / `image3.png`（取自压缩包内路径末段）。
    pub name: String,
    pub mime_type: String,
    /// 所属 section 序号：PPT 为幻灯片序号、PDF 为页码；Word/Excel 无法归属时为 `None`。
    #[serde(default)]
    pub section_index: Option<usize>,
    /// 所属 section 的展示标签（如「第 2 页」「幻灯片 2」）。
    ///
    /// 落盘时就记录下来：附件只持久化拼接后的整段正文，装配阶段已拿不到分段标题，
    /// 缺了它就无法在提示词里说明图片属于哪一页。
    #[serde(default)]
    pub section_label: Option<String>,
    /// 落盘后的绝对路径（`<数据目录>/raw/attachments/<sha256>.<ext>`）。
    pub stored_path: String,
    pub size_bytes: u64,
}

/// 旧数据没有 `kind` 字段，一律按文本附件处理。
fn default_attachment_kind() -> String {
    "text".to_string()
}

/// 过程摘要行为分类；用于默认图标映射与抽屉分类。
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
pub enum BehaviorType {
    #[serde(rename = "思考")]
    Thinking,
    #[serde(rename = "读与写")]
    ReadWrite,
    #[serde(rename = "用其他工具")]
    OtherTool,
    #[serde(rename = "使用连接器")]
    Connector,
    #[serde(rename = "输出文本")]
    OutputText,
}

/// 过程摘要条目来源。
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
pub enum SummarySource {
    #[serde(rename = "toolCalling")]
    ToolCalling,
    #[serde(rename = "assistant_text")]
    AssistantText,
    #[serde(rename = "thinking_summary")]
    ThinkingSummary,
}

/// 过程抽屉内工具调用详情状态。
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum ProcessToolStatus {
    Running,
    AwaitingApproval,
    Success,
    Failed,
    Canceled,
    Killed,
}

impl From<ToolCallStatus> for ProcessToolStatus {
    fn from(status: ToolCallStatus) -> Self {
        match status {
            ToolCallStatus::Running => ProcessToolStatus::Running,
            ToolCallStatus::AwaitingApproval => ProcessToolStatus::AwaitingApproval,
            ToolCallStatus::Success => ProcessToolStatus::Success,
            ToolCallStatus::Error => ProcessToolStatus::Failed,
            ToolCallStatus::Denied | ToolCallStatus::Cancelled => ProcessToolStatus::Canceled,
        }
    }
}

/// 过程抽屉内展开的工具调用详情。
#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ProcessToolCallDetail {
    #[serde(default)]
    pub tool_call_id: Option<String>,
    pub name: String,
    #[serde(default)]
    pub server_id: Option<String>,
    #[serde(default)]
    pub intent: Option<String>,
    #[serde(default)]
    pub args: Option<serde_json::Value>,
    #[serde(default)]
    pub result: Option<serde_json::Value>,
    #[serde(default)]
    pub status: Option<ProcessToolStatus>,
    #[serde(default)]
    pub error_message: Option<String>,
}

/// 连续思考段内的过程摘要导航锚点（不改动原思考文本，仅用于抽屉内跳转定位）。
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ThinkingNavPoint {
    pub id: String,
    pub text: String,
    /// 对应 `detail.thinking` 原文中的字符偏移（Unicode scalar 计数）。
    #[serde(default)]
    pub char_offset: usize,
    pub created_at: i64,
}

/// 过程摘要条目的可展开详情（thinking 原文 / 导航锚点 / 正文输出 / 工具参数结果）。
#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SummaryItemDetail {
    #[serde(default)]
    pub thinking: Option<String>,
    #[serde(default)]
    pub thinking_nav: Vec<ThinkingNavPoint>,
    #[serde(default)]
    pub main_content: Option<String>,
    #[serde(default)]
    pub tool_calling: Option<ProcessToolCallDetail>,
}

/// 单条行为摘要项：同时用于主对话区动态摘要行与“查看过程”抽屉折叠项。
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SummaryItem {
    pub id: String,
    pub round_id: String,
    pub text: String,
    pub behavior: BehaviorType,
    #[serde(default)]
    pub intent: Option<String>,
    /// 自定义图标标识；为空时由前端按 `behavior` 取默认图标。
    #[serde(default)]
    pub icon: Option<String>,
    pub source: SummarySource,
    #[serde(default)]
    pub detail: Option<SummaryItemDetail>,
    pub created_at: i64,
}

/// 助手单轮输出的结构化消息块：支持单轮多正文气泡与 AI 指定 item id 的功能卡片。
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "kind", rename_all = "snake_case")]
pub enum MessageBlock {
    #[serde(rename_all = "camelCase")]
    Text {
        id: String,
        content: String,
        created_at: i64,
    },
    #[serde(rename_all = "camelCase")]
    FeatureCard {
        id: String,
        /// 卡片类型：`schedule`（待办/日程）或 `memory`（记忆）。
        card_type: String,
        #[serde(default)]
        title: Option<String>,
        item_ids: Vec<String>,
        created_at: i64,
    },
}

/// 思考摘要策略：不摘要 / 仅思考段结束时完整摘要 / 实时采样摘要过长思考。
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum ThinkingSummaryStrategy {
    None,
    EndOnly,
    #[default]
    Realtime,
}

/// 聊天过程展示与 thinking 摘要 side_task 的持久化配置。
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ChatProcessSettings {
    /// 思考摘要使用的模型配置 id；为空时沿用当前对话模型配置。
    #[serde(default)]
    pub summary_model_config_id: Option<String>,
    /// 思考摘要使用的具体模型名；为空时沿用当前对话模型。
    #[serde(default)]
    pub summary_model: Option<String>,
    /// 思考摘要策略；旧数据缺省为实时摘要（与既有行为一致）。
    #[serde(default)]
    pub thinking_summary_strategy: ThinkingSummaryStrategy,
    /// thinking 摘要触发间隔（毫秒），默认 10000ms（10s）。
    #[serde(default = "default_thinking_summary_interval_ms")]
    pub thinking_summary_interval_ms: u64,
    /// thinking 摘要采样窗口（毫秒），默认 6000ms（6s）。
    #[serde(default = "default_thinking_summary_window_ms")]
    pub thinking_summary_window_ms: u64,
    /// 动态摘要行切换动画最大生命周期（毫秒），默认且上限 300ms。
    #[serde(default = "default_min_summary_show_ms")]
    pub min_summary_show_ms: u64,
    /// 本轮结束时若当前摘要仍在切换周期内，是否立即隐藏并归档（默认 true）。
    #[serde(default = "default_true")]
    pub hide_summary_immediately_on_round_end: bool,
    /// 本轮结束后是否常驻显示摘要行最终状态（默认 false）。
    #[serde(default)]
    pub keep_summary_bar_after_round_end: bool,
}

fn default_thinking_summary_interval_ms() -> u64 {
    10_000
}

fn default_thinking_summary_window_ms() -> u64 {
    6_000
}

fn default_min_summary_show_ms() -> u64 {
    300
}

impl Default for ChatProcessSettings {
    fn default() -> Self {
        Self {
            summary_model_config_id: None,
            summary_model: None,
            thinking_summary_strategy: ThinkingSummaryStrategy::default(),
            thinking_summary_interval_ms: default_thinking_summary_interval_ms(),
            thinking_summary_window_ms: default_thinking_summary_window_ms(),
            min_summary_show_ms: default_min_summary_show_ms(),
            hide_summary_immediately_on_round_end: true,
            keep_summary_bar_after_round_end: false,
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ConversationNode {
    pub id: String,
    pub conversation_id: String,
    pub parent_id: Option<String>,
    pub role: ChatRole,
    pub content: String,
    /// 思考/推理内容，与正文分开持久化与展示；旧数据为空串。
    #[serde(default)]
    pub reasoning_content: String,
    pub status: NodeStatus,
    pub origin: NodeOrigin,
    pub copied_from_node_id: Option<String>,
    pub tool_calls: Vec<ToolCallView>,
    /// 助手单轮输出的结构化消息块（多正文气泡 + 功能卡片）；旧数据为空数组。
    #[serde(default)]
    pub blocks: Vec<MessageBlock>,
    /// 本轮过程摘要项归档（思考摘要、工具调用、输出文本），供“查看过程”抽屉展示。
    #[serde(default)]
    pub process_items: Vec<SummaryItem>,
    /// 用户消息携带的文件提取文本；其他角色恒为空。
    #[serde(default)]
    pub attachments: Vec<ConversationAttachment>,
    /// 生成失败时的可读错误，持久化后重启仍可展示（由 `generation_meta.error` 派生）。
    pub error_message: Option<String>,
    /// 内部生成元数据；IPC 只暴露 `steered` 布尔标记，不外泄完整 meta。
    #[serde(
        rename = "steered",
        default,
        skip_deserializing,
        serialize_with = "serialize_steered_meta"
    )]
    pub generation_meta: serde_json::Value,
    pub created_at: i64,
    pub updated_at: i64,
    pub seq: i64,
}

fn serialize_steered_meta<S: serde::Serializer>(
    value: &serde_json::Value,
    serializer: S,
) -> Result<S::Ok, S::Error> {
    serializer.serialize_bool(value.get("steered").and_then(|v| v.as_bool()).unwrap_or(false))
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ConversationSummary {
    pub id: String,
    pub title: String,
    pub is_pinned: bool,
    pub is_temp: bool,
    pub preview: String,
    /// 会话是否已有消息，由后端统一判定，前端不再自行推导。
    pub has_messages: bool,
    pub last_message_at: i64,
    pub created_at: i64,
    pub updated_at: i64,
    /// 所属文件夹；`None` 表示未归类。
    #[serde(default)]
    pub folder_id: Option<String>,
}

/// 单层会话文件夹。
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ConversationFolder {
    pub id: String,
    pub name: String,
    pub created_at: i64,
    pub updated_at: i64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ConversationSnapshot {
    pub conversation: ConversationSummary,
    pub nodes: Vec<ConversationNode>,
    pub active_node_id: Option<String>,
    /// 刷新页面后据此恢复待审批卡片；非生成中的会话恒为 `None`。
    #[serde(default)]
    pub pending_approval: Option<ToolApprovalRequest>,
    /// 该会话仍在后台生成时的请求 id；刷新页面后前端据此恢复停止按钮。
    #[serde(default)]
    pub active_request_id: Option<String>,
}

/// 一条仍在后台运行的生成任务；刷新页面后前端据此恢复全部侧栏脉冲与停止入口。
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ActiveGeneration {
    pub conversation_id: String,
    pub request_id: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ModelConfigExtraParam {
    pub key: String,
    /// `string` / `number` / `boolean` / `json`。
    pub value_type: String,
    /// 统一以文本保存，写请求时按 `value_type` 转换。
    pub value: String,
}

/// 单个模型的差异化设置；厂商层继续持有 API Key、Base URL 与协议格式。
///
/// 上下文窗口与输出上限从厂商层下放到模型层：`None` 表示沿用厂商层默认值，
/// 这样旧数据零迁移即可继续工作。含 `f64`（temperature），故只实现 `PartialEq`。
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ModelSetting {
    /// 缺省为 `true`；为 `false` 时不发送思考参数，对话页快捷强度也会隐藏。
    #[serde(default = "default_true")]
    pub supports_reasoning: bool,
    /// 该模型推理参数的方言：`none` / `openai` / `deepseek` / `anthropic` / `gemini`。
    #[serde(default = "default_reasoning_dialect")]
    pub reasoning_dialect: String,
    /// 该模型的默认强度；`None` 表示继承厂商层 `reasoning_effort`。
    #[serde(default)]
    pub reasoning_effort: Option<String>,
    /// 缺省为 `true`；为 `false` 时对话页模型选择器不再列出该模型。
    #[serde(default = "default_true")]
    pub enabled: bool,
    /// 该模型的上下文窗口；`None` 表示沿用厂商层 `context_window`。
    #[serde(default)]
    pub context_window: Option<i64>,
    /// 该模型的最大输出 token；`None` 表示沿用厂商层 `max_tokens`。
    #[serde(default)]
    pub max_output_tokens: Option<i64>,
    /// 输入类型：`text` / `image` / `video` / `audio` / `pdf`。空列表表示只支持文本。
    #[serde(default)]
    pub input_types: Vec<String>,
    /// 模型能力：`structuredOutput` / `nativeSearch` / `systemMessage`。
    #[serde(default)]
    pub capabilities: Vec<String>,
    /// 该模型可选的推理档位；空列表表示使用全局档位表。
    #[serde(default)]
    pub reasoning_levels: Vec<String>,
    /// 推理参数的厂商专属映射；`None` 表示使用内置方言映射。
    #[serde(default)]
    pub reasoning_mapping: Option<serde_json::Value>,
    /// 该模型的采样温度；`None` 表示沿用厂商层 `temperature`。
    #[serde(default)]
    pub temperature: Option<f64>,
    /// 该模型的最大输出 token（与 `max_output_tokens` 同义，按模型层口径取用）。
    #[serde(default)]
    pub max_tokens: Option<i64>,
    /// 思考强度的请求体字段名（如 `reasoning_effort` / `reasoning`）；
    /// `None` 表示走内置方言映射。值仍取选中的推理等级。
    #[serde(default)]
    pub reasoning_param_name: Option<String>,
}

fn default_true() -> bool {
    true
}

/// 旧数据没有模型级方言，一律按不发送推理参数处理。
fn default_reasoning_dialect() -> String {
    "none".to_string()
}

/// 缺省协议格式：`chat/completions`，与迁移 0011 的列默认值一致。
pub fn default_api_format() -> String {
    "chat".to_string()
}

impl Default for ModelSetting {
    fn default() -> Self {
        Self {
            supports_reasoning: true,
            reasoning_dialect: default_reasoning_dialect(),
            reasoning_effort: None,
            enabled: true,
            context_window: None,
            max_output_tokens: None,
            input_types: Vec::new(),
            capabilities: Vec::new(),
            reasoning_levels: Vec::new(),
            reasoning_mapping: None,
            temperature: None,
            max_tokens: None,
            reasoning_param_name: None,
        }
    }
}

/// 用户自定义的 HTTP 请求头条目。
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ModelConfigHeader {
    #[serde(default = "default_true")]
    pub enabled: bool,
    pub key: String,
    pub value: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ModelConfigView {
    pub id: String,
    pub name: String,
    pub base_url: String,
    /// 对话与连通性测试使用的主模型，恒为 `models` 的第一项。
    pub model: String,
    /// 该配置下可用的全部模型，`model` 是其中的主模型。
    pub models: Vec<String>,
    pub temperature: f64,
    pub max_tokens: Option<i64>,
    /// 模型上下文窗口，供请求前预算与压缩使用。
    pub context_window: i64,
    /// HTTP 协议格式：`chat`（chat/completions）或 `responses`（/responses）。
    #[serde(default = "default_api_format")]
    pub api_format: String,
    /// 模型级覆盖：key 为模型名；缺省条目表示继承厂商设置并支持思考。
    #[serde(default)]
    pub model_settings: BTreeMap<String, ModelSetting>,
    /// 供应商预设 id（如 `openai` / `deepseek` / `custom`）；旧数据为 None。
    #[serde(default)]
    pub preset_id: Option<String>,
    /// 自定义 HTTP 请求头列表。
    #[serde(default)]
    pub custom_headers: Vec<ModelConfigHeader>,
    /// 用户追加的请求参数，保存为条目数组以保留类型与顺序。
    pub extra_params: Vec<ModelConfigExtraParam>,
    pub is_default: bool,
    pub has_api_key: bool,
    pub created_at: i64,
    pub updated_at: i64,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ModelConfigInput {
    pub id: Option<String>,
    pub name: String,
    pub base_url: String,
    /// 兼容旧调用方；传了 `models` 时以 `models` 为准，可省略或传空。
    #[serde(default)]
    pub model: String,
    /// 可保存多个模型；未传时回退为 `[model]`，保存后 `model` 取第一项。
    #[serde(default)]
    pub models: Option<Vec<String>>,
    /// `None` 表示不改动已有 Key；新建配置时可为空，但测试与对话会报未配置。
    pub api_key: Option<String>,
    pub temperature: Option<f64>,
    pub max_tokens: Option<i64>,
    /// 未传时保留已有值，新建配置使用默认 65536。
    #[serde(default)]
    pub context_window: Option<i64>,
    /// 未传时保留已有值，新建配置默认 `chat`。
    #[serde(default)]
    pub api_format: Option<String>,
    /// 未传时保留已有值；只会保存当前 `models` 内的条目。
    #[serde(default)]
    pub model_settings: Option<BTreeMap<String, ModelSetting>>,
    /// 未传时保留已有值。
    #[serde(default)]
    pub preset_id: Option<String>,
    /// 未传时保留已有值，新建配置默认空列表。
    #[serde(default)]
    pub custom_headers: Option<Vec<ModelConfigHeader>>,
    /// 未传时保留已有值，新建配置默认空列表。
    #[serde(default)]
    pub extra_params: Option<Vec<ModelConfigExtraParam>>,
    pub is_default: Option<bool>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TestModelResult {
    pub ok: bool,
    pub message: String,
    pub latency_ms: u64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AppMeta {
    pub version: String,
    pub data_dir: String,
    pub platform: String,
}

/// 全历史列表键集游标：按 `(sort_at, user_node_id)` 升序稳定定位。
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct HistoryCursor {
    pub sort_at: i64,
    pub user_node_id: String,
}

/// 全历史列表中的一个轮次：活跃分支上的用户节点及其后到下一个用户节点前的节点。
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct HistoryRound {
    pub user_node_id: String,
    pub conversation_id: String,
    /// 查询时取会话当前标题。
    pub title: String,
    pub sort_at: i64,
    /// 实际正文/结构化数据全部来自 `conversation_nodes`。
    pub nodes: Vec<ConversationNode>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct HistoryPage {
    pub rounds: Vec<HistoryRound>,
    pub has_more_older: bool,
    pub has_more_newer: bool,
    pub older_cursor: Option<HistoryCursor>,
    pub newer_cursor: Option<HistoryCursor>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ListHistoryRoundsParams {
    #[serde(default)]
    pub cursor: Option<HistoryCursor>,
    /// `older` 或 `newer`；由查询层校验并转为 `InvalidInput`。
    pub direction: String,
    /// 默认 30，最大 100；非正整数报 `InvalidInput`。
    #[serde(default)]
    pub limit: Option<i64>,
}

/// 会话列表预览文本：压平换行并按字符截断，避免截断到半个 UTF-8 字符。
pub fn shorten_preview(text: &str) -> String {
    let flattened = text.split_whitespace().collect::<Vec<_>>().join(" ");
    flatten_and_truncate(&flattened, 80)
}

fn flatten_and_truncate(text: &str, max_chars: usize) -> String {
    if text.chars().count() <= max_chars {
        return text.to_string();
    }
    text.chars().take(max_chars).collect::<String>() + "…"
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn node_dto_serializes_with_camel_case_and_snake_origin() {
        let node = ConversationNode {
            id: "n1".into(),
            conversation_id: "c1".into(),
            parent_id: None,
            role: ChatRole::Assistant,
            content: "hi".into(),
            reasoning_content: "想过".into(),
            status: NodeStatus::Complete,
            origin: NodeOrigin::EditedCopy,
            copied_from_node_id: Some("n0".into()),
            tool_calls: vec![],
            blocks: vec![],
            process_items: vec![],
            attachments: vec![],
            error_message: None,
            generation_meta: serde_json::json!({}),
            created_at: 1,
            updated_at: 2,
            seq: 1,
        };
        let value = serde_json::to_value(&node).expect("序列化失败");
        assert_eq!(value["conversationId"], "c1");
        assert_eq!(value["copiedFromNodeId"], "n0");
        assert_eq!(value["origin"], "edited_copy");
        assert_eq!(value["role"], "assistant");
        assert!(value.get("generationMeta").is_none());
    }

    #[test]
    fn attachment_without_images_field_still_deserializes() {
        // 旧节点 JSON 没有 images 字段：必须能按空列表读取，否则历史会话打不开。
        let raw = r#"{"name":"a.docx","text":"正文","sourcePath":null,"kind":"text","mimeType":null}"#;
        let attachment: ConversationAttachment =
            serde_json::from_str(raw).expect("旧附件应可反序列化");
        assert!(attachment.images.is_empty());
        assert_eq!(attachment.name, "a.docx");
        assert_eq!(attachment.kind, "text");
    }

    #[test]
    fn attachment_with_images_round_trips() {
        let attachment = ConversationAttachment {
            name: "报告.pdf".into(),
            text: "正文".into(),
            source_path: None,
            kind: "text".into(),
            mime_type: None,
            images: vec![ConversationAttachmentImage {
                name: "page-1.png".into(),
                mime_type: "image/png".into(),
                section_index: Some(0),
                section_label: Some("第 1 页".into()),
                stored_path: "/data/raw/attachments/abc.png".into(),
                size_bytes: 1024,
            }],
        };
        let value = serde_json::to_value(&attachment).expect("序列化失败");
        // 前端按 camelCase 读取，字段名必须对齐。
        assert_eq!(value["images"][0]["mimeType"], "image/png");
        assert_eq!(value["images"][0]["sectionIndex"], 0);
        assert_eq!(value["images"][0]["sectionLabel"], "第 1 页");
        assert_eq!(value["images"][0]["storedPath"], "/data/raw/attachments/abc.png");
        assert_eq!(value["images"][0]["sizeBytes"], 1024);

        let restored: ConversationAttachment =
            serde_json::from_value(value).expect("反序列化失败");
        assert_eq!(restored, attachment);
    }

    #[test]
    fn shorten_preview_flattens_and_truncates() {
        let text = "第一行\n第二行\t第三行";
        assert_eq!(shorten_preview(text), "第一行 第二行 第三行");
        let long = "字".repeat(100);
        let shortened = shorten_preview(&long);
        assert_eq!(shortened.chars().count(), 81);
        assert!(shortened.ends_with('…'));
    }

    #[test]
    fn legacy_tool_call_preview_json_uses_defaults() {
        let view: ToolCallView = serde_json::from_str(
            r#"{"id":"call_1","name":"echo","argumentsJson":"{\"text\":\"hi\"}","resultPreview":"hi"}"#,
        )
        .expect("旧格式应可读取");
        assert_eq!(view.id, "call_1");
        assert_eq!(view.arguments_json, "{\"text\":\"hi\"}");
        assert_eq!(view.status, ToolCallStatus::Running);
        assert_eq!(view.started_at, 0);
        assert_eq!(view.finished_at, None);
        assert!(view.server_id.is_empty());
    }

    #[test]
    fn tool_call_view_serializes_camel_case_and_snake_status() {
        let view = ToolCallView {
            id: "call_1".into(),
            server_id: "builtin-echo".into(),
            tool_name: "echo".into(),
            model_name: "builtin-echo__echo".into(),
            arguments_json: "{}".into(),
            intent: Some("测试回显".into()),
            status: ToolCallStatus::AwaitingApproval,
            result_preview: None,
            error_message: None,
            approval_summary: Some("删除记忆：用户不吃香菜".into()),
            approval_requested_at: Some(12),
            approval_resolved_at: Some(15),
            always_ask: true,
            can_allow_always: false,
            started_at: 10,
            finished_at: Some(20),
        };
        let value = serde_json::to_value(&view).expect("序列化失败");
        assert_eq!(value["serverId"], "builtin-echo");
        assert_eq!(value["toolName"], "echo");
        assert_eq!(value["modelName"], "builtin-echo__echo");
        assert_eq!(value["argumentsJson"], "{}");
        assert_eq!(value["status"], "awaiting_approval");
        assert_eq!(value["startedAt"], 10);
        assert_eq!(value["finishedAt"], 20);
        assert_eq!(value["approvalSummary"], "删除记忆：用户不吃香菜");
        assert_eq!(value["approvalRequestedAt"], 12);
        assert_eq!(value["approvalResolvedAt"], 15);
    }

    #[test]
    fn old_tool_call_view_without_approval_fields_still_deserializes() {
        // 旧节点 JSON 没有审批相关字段，必须能按默认值读取，否则历史会话打不开。
        let raw = r#"{"id":"call_1","serverId":"builtin-echo","toolName":"echo",
            "modelName":"builtin-echo__echo","argumentsJson":"{}","status":"success",
            "resultPreview":null,"errorMessage":null,"startedAt":1,"finishedAt":2}"#;
        let view: ToolCallView = serde_json::from_str(raw).expect("旧节点应可反序列化");
        assert_eq!(view.approval_summary, None);
        assert_eq!(view.approval_requested_at, None);
        assert_eq!(view.approval_resolved_at, None);
    }

    #[test]
    fn snapshot_exposes_pending_approval_in_camel_case() {
        let snapshot = ConversationSnapshot {
            conversation: ConversationSummary {
                id: "c1".into(),
                title: "会话".into(),
                is_pinned: false,
                is_temp: false,
                preview: String::new(),
                has_messages: false,
                last_message_at: 0,
                created_at: 0,
                updated_at: 0,
                folder_id: None,
            },
            nodes: Vec::new(),
            active_node_id: None,
            pending_approval: Some(ToolApprovalRequest {
                request_id: "r1".into(),
                tool_call_id: "call_1".into(),
                conversation_id: "c1".into(),
                server_id: "builtin-echo".into(),
                tool_name: "echo".into(),
                arguments_json: "{}".into(),
                summary: None,
                can_allow_always: true,
            }),
            active_request_id: Some("r1".into()),
        };
        let value = serde_json::to_value(&snapshot).expect("序列化失败");
        assert_eq!(value["pendingApproval"]["requestId"], "r1");
        assert_eq!(value["pendingApproval"]["toolCallId"], "call_1");
        assert_eq!(value["pendingApproval"]["toolName"], "echo");
        assert_eq!(value["activeRequestId"], "r1");
    }
}

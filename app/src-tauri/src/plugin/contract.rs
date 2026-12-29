//! 插件契约：清单、数据提供者、主动服务贡献与对外 DTO。
//!
//! 插件是能力打包单元；外部 MCP / 脚本插件贡献工具，工具定义与执行统一由
//! `tools::builtin` / `tools::dispatch` 负责。应用内可信内置插件在此契约中只贡献
//! 元信息、数据提供者与主动服务注册。

use futures_util::future::BoxFuture;
use serde::{Deserialize, Serialize};
use serde_json::Value;

use crate::error::{AppError, AppResult};
use crate::mcp::config::{McpToolInfo, McpTransport, ToolLoading};

// ---------------------------------------------------------------------------
// 插件来源与清单
// ---------------------------------------------------------------------------

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum PluginSource {
    Builtin,
    Mcp,
    Script,
}

impl PluginSource {
    pub const fn as_str(self) -> &'static str {
        match self {
            PluginSource::Builtin => "builtin",
            PluginSource::Mcp => "mcp",
            PluginSource::Script => "script",
        }
    }

    pub fn from_db(value: &str) -> Option<Self> {
        match value {
            "builtin" => Some(PluginSource::Builtin),
            "mcp" => Some(PluginSource::Mcp),
            "script" => Some(PluginSource::Script),
            _ => None,
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PluginManifest {
    pub id: String,
    pub name: String,
    pub description: String,
    pub version: String,
    pub source: PluginSource,
    /// 内置能力标识（echo/memory/schedule）；仅用于展示，不代表 MCP 服务器。
    pub builtin_provider: Option<String>,
}

// ---------------------------------------------------------------------------
// 主动服务贡献契约（WP-B1 填充求值器；WP-A1 先固化结构）
// ---------------------------------------------------------------------------

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
pub enum WidgetSize {
    #[serde(rename = "1x1")]
    OneByOne,
    #[serde(rename = "2x1")]
    TwoByOne,
    #[serde(rename = "2x2")]
    TwoByTwo,
}

impl WidgetSize {
    pub const fn as_str(self) -> &'static str {
        match self {
            WidgetSize::OneByOne => "1x1",
            WidgetSize::TwoByOne => "2x1",
            WidgetSize::TwoByTwo => "2x2",
        }
    }
}

fn default_json_object() -> Value {
    serde_json::json!({})
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DataRequirement {
    /// 注册内引用名，如 `today` / `tomorrow` / `next`。
    pub key: String,
    /// 数据提供者 key，如 `schedule.occurrences`。
    pub provider: String,
    #[serde(default = "default_json_object")]
    pub params: Value,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DayPart {
    /// 本地时间 `HH:MM`，闭区间起点。
    pub from: String,
    /// 本地时间 `HH:MM`，开区间终点（允许 `24:00`）。
    pub to: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "kind", rename_all = "snake_case")]
pub enum ProactiveCondition {
    #[serde(rename_all = "camelCase")]
    AppOpenDayHasItems {
        data_key: String,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        day_part: Option<DayPart>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        first_open_only: Option<bool>,
    },
    #[serde(rename_all = "camelCase")]
    GapBeforeNext {
        data_key: String,
        next_kind: String,
        max_lead_minutes: u32,
    },
    /// 当前有事件进行中，或下一场事件在提前量内即将开始；数据需提供 `currentEvent`/`nextEvent`。
    #[serde(rename_all = "camelCase")]
    OngoingOrUpcomingEvent {
        data_key: String,
        next_kind: String,
        max_lead_minutes: u32,
    },
    /// 数据中的计数值达到下限；`path` 缺省时读取数据根对象本身。
    #[serde(rename_all = "camelCase")]
    CountAtLeast {
        data_key: String,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        path: Option<String>,
        min: i64,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        day_part: Option<DayPart>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        first_open_only: Option<bool>,
    },
    /// 数据中某个条目对象的时间字段落在 `[at - beforeMinutes, at + afterMinutes]` 窗口内。
    #[serde(rename_all = "camelCase")]
    ItemWithinWindow {
        data_key: String,
        item_field: String,
        /// `startAt` 或 `endAt`。
        time_field: String,
        before_minutes: u32,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        after_minutes: Option<u32>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        day_part: Option<DayPart>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        first_open_only: Option<bool>,
    },
    /// 数据中某个时间字段距今位于 `[minMinutes, maxMinutes]` 之间。
    #[serde(rename_all = "camelCase")]
    ElapsedBetween {
        data_key: String,
        /// 支持点路径，例如 `conversation.lastMessageAt`。
        field: String,
        min_minutes: u32,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        max_minutes: Option<u32>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        day_part: Option<DayPart>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        first_open_only: Option<bool>,
    },
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WidgetActivation {
    /// 服务内小组件去重键。
    pub key: String,
    /// 小组件类型，如 `schedule_day` / `schedule_event`。
    #[serde(rename = "type")]
    pub widget_type: String,
    pub size: WidgetSize,
    #[serde(default)]
    pub priority: i32,
    #[serde(default = "default_json_object")]
    pub props: Value,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ProactiveRule {
    pub id: String,
    pub when: ProactiveCondition,
    #[serde(default)]
    pub widgets: Vec<WidgetActivation>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ProactiveServiceRegistration {
    /// 全局唯一，如 `builtin-schedule.home`。
    pub id: String,
    pub plugin_id: String,
    pub name: String,
    pub description: String,
    #[serde(default)]
    pub data: Vec<DataRequirement>,
    #[serde(default)]
    pub rules: Vec<ProactiveRule>,
}

// ---------------------------------------------------------------------------
// 插件调用上下文与内置插件 trait
// ---------------------------------------------------------------------------

/// 数据提供者执行上下文：包装应用状态与统一时间种子。
/// 插件契约不依赖 `agent` 模块，避免依赖成环。
pub struct PluginInvokeContext<'a> {
    pub state: &'a crate::AppState,
    /// 统一时间种子：内置数据提供者（如 `schedule.*`）据此计算本地日界与事件窗口，
    /// 生产默认当前时刻，测试/主动服务求值可注入固定 `now_ms`。
    pub now_ms: i64,
}

impl<'a> PluginInvokeContext<'a> {
    pub fn new(state: &'a crate::AppState) -> Self {
        Self {
            state,
            now_ms: crate::session::now_millis(),
        }
    }

    pub fn with_now_ms(mut self, now_ms: i64) -> Self {
        self.now_ms = now_ms;
        self
    }
}

/// 应用内可信插件契约。工具定义与执行统一由 `tools::builtin` / `tools::dispatch` 负责，
/// 本契约只声明数据提供者与主动服务注册。
pub trait BuiltinPlugin: Send + Sync {
    fn manifest(&self) -> PluginManifest;

    /// 声明的数据提供者 key 列表（如 `schedule.occurrences` / `schedule.next`）。
    fn data_providers(&self) -> Vec<&'static str> {
        Vec::new()
    }

    /// 解析数据提供者请求；默认不支持。
    fn resolve_data<'a>(
        &'a self,
        _ctx: &'a PluginInvokeContext<'a>,
        provider: &'a str,
        _params: &'a Value,
    ) -> BoxFuture<'a, AppResult<Value>> {
        let provider = provider.to_string();
        Box::pin(async move {
            Err(AppError::NotFound(format!(
                "数据提供者 {provider} 未注册或未实现"
            )))
        })
    }

    /// 主动服务注册（WP-B1 填充；WP-A1 默认空）。
    fn proactive_services(&self) -> Vec<ProactiveServiceRegistration> {
        Vec::new()
    }

    /// 是否为不可禁用/删除的系统插件。
    fn is_system(&self) -> bool {
        false
    }

    /// 首次出现在空库时的默认启用状态（保留旧迁移内置条目默认值）。
    fn default_enabled(&self) -> bool {
        true
    }
}

// ---------------------------------------------------------------------------
// 插件管理 DTO（IPC camelCase）
// ---------------------------------------------------------------------------

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum PluginCapabilityTag {
    McpServer,
    Tools,
    DataProviders,
    ProactiveServices,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PluginView {
    pub id: String,
    pub name: String,
    pub description: String,
    pub version: String,
    pub source: PluginSource,
    pub enabled: bool,
    pub is_system: bool,
    pub capabilities: Vec<PluginCapabilityTag>,
    pub builtin_provider: Option<String>,
    pub mcp_transport: Option<McpTransport>,
    pub tool_count: usize,
    pub proactive_service_count: usize,
    pub data_providers: Vec<String>,
    /// 外部 MCP 的稳定工具命名空间；内置插件为 None。
    pub server_name: Option<String>,
    pub tool_loading: ToolLoading,
    pub tool_timeout_ms: Option<i64>,
    pub startup_timeout_ms: Option<i64>,
    pub created_at: i64,
    pub updated_at: i64,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct McpPluginInput {
    #[serde(default)]
    pub id: Option<String>,
    pub name: String,
    pub transport: McpTransport,
    #[serde(default)]
    pub enabled: Option<bool>,
    #[serde(default)]
    pub tool_loading: Option<ToolLoading>,
    /// 工具调用超时（毫秒）；编辑时 `None` 表示清空并恢复默认，不做部分合并。
    #[serde(default)]
    pub tool_timeout_ms: Option<i64>,
    /// 启动握手超时（毫秒）；编辑时 `None` 表示清空并恢复默认。
    #[serde(default)]
    pub startup_timeout_ms: Option<i64>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PluginTestResult {
    pub ok: bool,
    pub message: String,
    pub latency_ms: u64,
    #[serde(default)]
    pub tools: Vec<McpToolInfo>,
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn plugin_source_and_capability_serialize_camel_case() {
        assert_eq!(
            serde_json::to_value(PluginSource::Builtin).unwrap(),
            json!("builtin")
        );
        assert_eq!(
            serde_json::to_value(PluginSource::Mcp).unwrap(),
            json!("mcp")
        );
        assert_eq!(
            serde_json::to_value(PluginCapabilityTag::McpServer).unwrap(),
            json!("mcpServer")
        );
        assert_eq!(
            serde_json::to_value(PluginCapabilityTag::Tools).unwrap(),
            json!("tools")
        );
    }

    #[test]
    fn proactive_contract_round_trips_through_json() {
        let registration = ProactiveServiceRegistration {
            id: "builtin-schedule.home".into(),
            plugin_id: "builtin-schedule".into(),
            name: "日程主动服务".into(),
            description: "整理今日与明日安排".into(),
            data: vec![DataRequirement {
                key: "today".into(),
                provider: "schedule.occurrences".into(),
                params: json!({ "day": "today" }),
            }],
            rules: vec![ProactiveRule {
                id: "today_first_open".into(),
                when: ProactiveCondition::AppOpenDayHasItems {
                    data_key: "today".into(),
                    day_part: None,
                    first_open_only: Some(true),
                },
                widgets: vec![WidgetActivation {
                    key: "today_day".into(),
                    widget_type: "schedule_day".into(),
                    size: WidgetSize::TwoByOne,
                    priority: 30,
                    props: json!({ "dayLabel": "今天" }),
                }],
            }],
        };
        let value = serde_json::to_value(&registration).unwrap();
        assert_eq!(value["pluginId"], "builtin-schedule");
        assert_eq!(
            value["rules"][0]["when"]["kind"],
            "app_open_day_has_items"
        );
        assert_eq!(value["rules"][0]["when"]["dataKey"], "today");
        assert_eq!(value["rules"][0]["when"]["firstOpenOnly"], true);
        assert_eq!(value["rules"][0]["widgets"][0]["type"], "schedule_day");
        assert_eq!(value["rules"][0]["widgets"][0]["size"], "2x1");
        assert_eq!(value["rules"][0]["widgets"][0]["priority"], 30);
        let parsed: ProactiveServiceRegistration = serde_json::from_value(value).unwrap();
        assert_eq!(parsed, registration);
    }

    #[test]
    fn proactive_gap_condition_round_trips() {
        let condition = ProactiveCondition::GapBeforeNext {
            data_key: "next".into(),
            next_kind: "event".into(),
            max_lead_minutes: 60,
        };
        let value = serde_json::to_value(&condition).unwrap();
        assert_eq!(value, json!({
            "kind": "gap_before_next",
            "dataKey": "next",
            "nextKind": "event",
            "maxLeadMinutes": 60
        }));
    }

    #[test]
    fn proactive_ongoing_or_upcoming_event_condition_round_trips() {
        let condition = ProactiveCondition::OngoingOrUpcomingEvent {
            data_key: "next".into(),
            next_kind: "event".into(),
            max_lead_minutes: 60,
        };
        let value = serde_json::to_value(&condition).unwrap();
        assert_eq!(value, json!({
            "kind": "ongoing_or_upcoming_event",
            "dataKey": "next",
            "nextKind": "event",
            "maxLeadMinutes": 60
        }));
        let parsed: ProactiveCondition = serde_json::from_value(value).unwrap();
        assert_eq!(parsed, condition);
    }

    #[test]
    fn proactive_generic_conditions_round_trip() {
        let conditions = vec![
            (
                ProactiveCondition::CountAtLeast {
                    data_key: "overdue".into(),
                    path: Some("total".into()),
                    min: 1,
                    day_part: None,
                    first_open_only: None,
                },
                json!({
                    "kind": "count_at_least",
                    "dataKey": "overdue",
                    "path": "total",
                    "min": 1
                }),
            ),
            (
                ProactiveCondition::ItemWithinWindow {
                    data_key: "next".into(),
                    item_field: "focusReminder".into(),
                    time_field: "startAt".into(),
                    before_minutes: 30,
                    after_minutes: Some(15),
                    day_part: None,
                    first_open_only: None,
                },
                json!({
                    "kind": "item_within_window",
                    "dataKey": "next",
                    "itemField": "focusReminder",
                    "timeField": "startAt",
                    "beforeMinutes": 30,
                    "afterMinutes": 15
                }),
            ),
            (
                ProactiveCondition::ElapsedBetween {
                    data_key: "recent".into(),
                    field: "conversation.lastMessageAt".into(),
                    min_minutes: 240,
                    max_minutes: Some(10080),
                    day_part: None,
                    first_open_only: None,
                },
                json!({
                    "kind": "elapsed_between",
                    "dataKey": "recent",
                    "field": "conversation.lastMessageAt",
                    "minMinutes": 240,
                    "maxMinutes": 10080
                }),
            ),
        ];
        for (condition, expected) in conditions {
            let value = serde_json::to_value(&condition).unwrap();
            assert_eq!(value, expected);
            let parsed: ProactiveCondition = serde_json::from_value(value).unwrap();
            assert_eq!(parsed, condition);
        }
    }

    #[test]
    fn plugin_view_serializes_camel_case_and_null_fields() {
        let view = PluginView {
            id: "builtin-ui".into(),
            name: "内置交互工具".into(),
            description: String::new(),
            version: "1.0.0".into(),
            source: PluginSource::Builtin,
            enabled: true,
            is_system: true,
            capabilities: vec![PluginCapabilityTag::Tools],
            builtin_provider: None,
            mcp_transport: None,
            tool_count: 2,
            proactive_service_count: 0,
            data_providers: Vec::new(),
            server_name: None,
            tool_loading: ToolLoading::Eager,
            tool_timeout_ms: None,
            startup_timeout_ms: None,
            created_at: 1,
            updated_at: 2,
        };
        let value = serde_json::to_value(view).unwrap();
        assert_eq!(value["isSystem"], true);
        assert!(value["builtinProvider"].is_null());
        assert!(value["mcpTransport"].is_null());
        assert_eq!(value["toolCount"], 2);
        assert_eq!(value["proactiveServiceCount"], 0);
        assert_eq!(value["dataProviders"], json!([]));
        assert_eq!(value["capabilities"], json!(["tools"]));
    }
}

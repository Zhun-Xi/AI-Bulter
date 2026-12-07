//! 日程模块：待办(todo) / 提醒(reminder) / 事件(event) 三类日程的统一模型与校验。
//!
//! 数据只有一条权威记录（`schedules` 表）；重复日程不落多行，查询时由
//! `repeat.rs` 按规则动态展开。「已逾期」不落库，读取时按当前时间派生。

pub mod builtin_mcp;
pub mod repeat;
pub mod service;
pub mod store;

use std::collections::HashMap;

use serde::{Deserialize, Serialize};

use crate::error::{AppError, AppResult};

/// 内置日程 MCP 的服务器 id，与迁移预置条目保持一致。
pub const BUILTIN_SCHEDULE_SERVER_ID: &str = "builtin-schedule";

pub const MINUTE_MS: i64 = 60_000;
pub const HOUR_MS: i64 = 60 * MINUTE_MS;
pub const DAY_MS: i64 = 24 * HOUR_MS;
/// 「每月」重复按最短月长（28 天）判定「间隔 ≥ 时长」约束。
pub const MIN_MONTH_MS: i64 = 28 * DAY_MS;

pub const MAX_TITLE_CHARS: usize = 200;
pub const MAX_DETAIL_CHARS: usize = 20_000;
pub const MAX_SUBTASKS: usize = 50;

// ---------------------------------------------------------------------------
// 工具分类：供 Agent 循环复用内置记忆库的旁路 / 检索 / 强制审批模式。
// ---------------------------------------------------------------------------

/// 旁路工具：执行完即可结束本轮，不需要把结果再交给模型。
pub fn is_side_effect_tool(server_id: &str, tool_name: &str) -> bool {
    server_id == BUILTIN_SCHEDULE_SERVER_ID
        && matches!(
            tool_name,
            "add_schedule" | "update_schedule" | "set_schedule_status" | "delete_schedule"
        )
}

/// 检索工具：模型需要结果才能继续回答，走正常工具循环。
pub fn is_retrieval_tool(server_id: &str, tool_name: &str) -> bool {
    server_id == BUILTIN_SCHEDULE_SERVER_ID
        && matches!(tool_name, "search_schedules" | "list_schedule_occurrences")
}

/// 强制逐次审批：忽略长期 `allow` 规则。
pub fn is_force_approval_tool(server_id: &str, tool_name: &str) -> bool {
    server_id == BUILTIN_SCHEDULE_SERVER_ID && tool_name == "delete_schedule"
}

/// 模型可见名是否指向删除日程工具（命令层据此跳过长期规则写入）。
pub fn is_delete_schedule_model_name(model_name: &str) -> bool {
    model_name == crate::tools::naming::build_model_name(BUILTIN_SCHEDULE_SERVER_ID, "delete_schedule")
}

// ---------------------------------------------------------------------------
// 枚举
// ---------------------------------------------------------------------------

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum ScheduleKind {
    Todo,
    Reminder,
    Event,
}

impl ScheduleKind {
    pub const fn as_str(self) -> &'static str {
        match self {
            ScheduleKind::Todo => "todo",
            ScheduleKind::Reminder => "reminder",
            ScheduleKind::Event => "event",
        }
    }

    pub fn from_db(value: &str) -> Option<Self> {
        match value {
            "todo" => Some(ScheduleKind::Todo),
            "reminder" => Some(ScheduleKind::Reminder),
            "event" => Some(ScheduleKind::Event),
            _ => None,
        }
    }
}

/// 基础状态，只覆盖「未完成 / 已完成」；「已逾期」读取时派生。
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum TodoStatus {
    Open,
    Done,
}

impl TodoStatus {
    pub const fn as_str(self) -> &'static str {
        match self {
            TodoStatus::Open => "open",
            TodoStatus::Done => "done",
        }
    }

    pub fn from_db(value: &str) -> Option<Self> {
        match value {
            "open" => Some(TodoStatus::Open),
            "done" => Some(TodoStatus::Done),
            _ => None,
        }
    }
}

/// 展开结果的单次状态：逾期按「该次已结束且未完成」派生。
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum OccurrenceStatus {
    Open,
    Done,
    Overdue,
}

impl OccurrenceStatus {
    pub const fn as_str(self) -> &'static str {
        match self {
            OccurrenceStatus::Open => "open",
            OccurrenceStatus::Done => "done",
            OccurrenceStatus::Overdue => "overdue",
        }
    }
}

/// 提醒触发时间的日期段类别。
///
/// 协议值是蛇形（`every_day` / `day_of_month` / `month_day`），前端 TS 类型、
/// Agent JSON Schema 与数据库 CHECK 约束都按这一组值。字段名仍由 `TriggerSpec`
/// 的 `rename_all = "camelCase"` 负责，所以这里只改 variant 取值，不影响 `dateKind` 字段名。
///
/// `alias` 是存量兼容：早期版本错误地按 camelCase 序列化过 `extra_reminder_json`，
/// 库里可能存着 `everyDay` 这类值，不认就会让整条附加提醒解析失败（store 侧会静默丢弃）。
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum TriggerDateKind {
    /// 绝对日期，只经历一次。
    Absolute,
    /// 无日期约束，每天循环。
    #[serde(rename = "every_day", alias = "everyDay")]
    EveryDay,
    /// 周几，每周循环。
    Weekday,
    /// 几号，每月循环（当月无该日则跳过）。
    #[serde(rename = "day_of_month", alias = "dayOfMonth")]
    DayOfMonth,
    /// 几月几号，每年循环。
    #[serde(rename = "month_day", alias = "monthDay")]
    MonthDay,
}

impl TriggerDateKind {
    pub const fn as_str(self) -> &'static str {
        match self {
            TriggerDateKind::Absolute => "absolute",
            TriggerDateKind::EveryDay => "every_day",
            TriggerDateKind::Weekday => "weekday",
            TriggerDateKind::DayOfMonth => "day_of_month",
            TriggerDateKind::MonthDay => "month_day",
        }
    }

    pub fn from_db(value: &str) -> Option<Self> {
        match value {
            "absolute" => Some(TriggerDateKind::Absolute),
            "every_day" => Some(TriggerDateKind::EveryDay),
            "weekday" => Some(TriggerDateKind::Weekday),
            "day_of_month" => Some(TriggerDateKind::DayOfMonth),
            "month_day" => Some(TriggerDateKind::MonthDay),
            _ => None,
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum ReminderMethod {
    Alarm,
    Popup,
}

impl ReminderMethod {
    pub const fn as_str(self) -> &'static str {
        match self {
            ReminderMethod::Alarm => "alarm",
            ReminderMethod::Popup => "popup",
        }
    }

    pub fn from_db(value: &str) -> Option<Self> {
        match value {
            "alarm" => Some(ReminderMethod::Alarm),
            "popup" => Some(ReminderMethod::Popup),
            _ => None,
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum RepeatKind {
    /// 每天一次。
    Daily,
    /// 每周一次。
    Weekly,
    /// 每月一次。
    Monthly,
    /// 自定义间隔：每 `interval` 个 `unit` 一次。
    Custom,
}

impl RepeatKind {
    pub const fn as_str(self) -> &'static str {
        match self {
            RepeatKind::Daily => "daily",
            RepeatKind::Weekly => "weekly",
            RepeatKind::Monthly => "monthly",
            RepeatKind::Custom => "custom",
        }
    }

    pub fn from_db(value: &str) -> Option<Self> {
        match value {
            "daily" => Some(RepeatKind::Daily),
            "weekly" => Some(RepeatKind::Weekly),
            "monthly" => Some(RepeatKind::Monthly),
            "custom" => Some(RepeatKind::Custom),
            _ => None,
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum RepeatUnit {
    Day,
    Week,
    Month,
}

impl RepeatUnit {
    pub const fn as_str(self) -> &'static str {
        match self {
            RepeatUnit::Day => "day",
            RepeatUnit::Week => "week",
            RepeatUnit::Month => "month",
        }
    }

    pub fn from_db(value: &str) -> Option<Self> {
        match value {
            "day" => Some(RepeatUnit::Day),
            "week" => Some(RepeatUnit::Week),
            "month" => Some(RepeatUnit::Month),
            _ => None,
        }
    }
}

/// 重复的结束条件。
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "kind", rename_all = "camelCase")]
pub enum RepeatEnd {
    Never,
    Count { count: u32 },
    /// 截止日期（含当天），'YYYY-MM-DD'。
    Until { date: String },
}

/// 重复规则：库里只存一条，查询时动态展开。
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RepeatRule {
    pub kind: RepeatKind,
    /// 仅 `kind = Custom` 时使用。
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub unit: Option<RepeatUnit>,
    /// 仅 `kind = Custom` 时使用，`>= 1`。
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub interval: Option<u32>,
    pub end: RepeatEnd,
}

/// 提醒触发时间：日期段 + 时刻两段保存。
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TriggerSpec {
    pub date_kind: TriggerDateKind,
    /// absolute: 'YYYY-MM-DD'；weekday: '1'-'7'（周一~周日）；day_of_month: '1'-'31'；
    /// month_day: 'MM-DD'；every_day: 空串。
    pub date_value: String,
    /// 'HH:MM:SS'。
    pub time_of_day: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SubTask {
    pub id: String,
    pub title: String,
    #[serde(default)]
    pub note: String,
    #[serde(default)]
    pub done: bool,
}

/// 新建/更新时提交的子任务；id 缺省时由服务端生成，更新时可带上原有 id 保持稳定。
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SubTaskInput {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub id: Option<String>,
    pub title: String,
    #[serde(default)]
    pub note: String,
    /// 完成状态。`None` 表示调用方没表达意图——更新时按 id 继承原值，
    /// 新建或新增子任务时为 false。显式传 `Some` 则以入参为准。
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub done: Option<bool>,
}

/// 附加提醒：内联在待办/事件上，字段同提醒但无标题；展开时以父日程边界硬截止。
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ExtraReminder {
    pub trigger: TriggerSpec,
    #[serde(default)]
    pub methods: Vec<ReminderMethod>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub repeat_rule: Option<RepeatRule>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ScheduleAttachment {
    pub id: String,
    pub name: String,
    pub size: i64,
    /// 数据目录 `raw/schedules/<日程id>/` 下的文件名。
    pub stored_name: String,
    pub added_at: i64,
}

/// 一条日程的权威记录。
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ScheduleRecord {
    pub id: String,
    pub kind: ScheduleKind,
    pub title: String,
    pub detail: String,
    pub start_at: Option<i64>,
    pub end_at: Option<i64>,
    pub trigger: Option<TriggerSpec>,
    pub repeat_rule: Option<RepeatRule>,
    pub reminder_methods: Vec<ReminderMethod>,
    pub status: TodoStatus,
    pub subtasks: Vec<SubTask>,
    /// key 为该次开始的毫秒字符串；仅重复待办使用。
    pub occurrence_overrides: HashMap<String, bool>,
    pub extra_reminder: Option<ExtraReminder>,
    pub attachments: Vec<ScheduleAttachment>,
    pub created_at: i64,
    pub updated_at: i64,
}

/// 展开后的单次日程，供时间轴/列表渲染与 MCP 查询。
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ScheduleOccurrence {
    /// `<日程id>:<该次开始毫秒>`，跨查询稳定可引用。
    pub occurrence_id: String,
    pub schedule_id: String,
    pub kind: ScheduleKind,
    pub title: String,
    pub start_at: i64,
    /// 提醒与无截止待办为 None。
    pub end_at: Option<i64>,
    pub status: OccurrenceStatus,
    pub subtasks_total: usize,
    pub subtasks_done: usize,
    /// 提醒的提醒方式；非提醒为空。
    pub reminder_methods: Vec<ReminderMethod>,
    /// 附加提醒在本次日程窗口内的触发时刻。
    pub extra_reminder_times: Vec<i64>,
    /// 是否为重复日程展开出的某一次。
    pub is_recurring: bool,
}

/// 新建/更新日程的统一入参；更新为整体替换（附件保留，按次完成状态在起点/规则/类型变化时清空）。
#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ScheduleInput {
    pub kind: ScheduleKind,
    pub title: String,
    /// 详情可为空；显式传 `null` 也按空串处理（旧前端会传 null）。
    #[serde(default, deserialize_with = "deserialize_optional_text")]
    pub detail: String,
    #[serde(default)]
    pub start_at: Option<i64>,
    #[serde(default)]
    pub end_at: Option<i64>,
    #[serde(default)]
    pub trigger: Option<TriggerSpec>,
    #[serde(default)]
    pub repeat_rule: Option<RepeatRule>,
    #[serde(default)]
    pub reminder_methods: Vec<ReminderMethod>,
    #[serde(default)]
    pub subtasks: Vec<SubTaskInput>,
    #[serde(default)]
    pub extra_reminder: Option<ExtraReminder>,
}

/// 可选文本字段的反序列化：`null` 按空串处理，缺失走 `#[serde(default)]`。
fn deserialize_optional_text<'de, D>(deserializer: D) -> Result<String, D::Error>
where
    D: serde::Deserializer<'de>,
{
    let value = Option::<String>::deserialize(deserializer)?;
    Ok(value.unwrap_or_default())
}

/// 删除日程的结果；`title` 用于审批卡与工具卡摘要。
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DeleteScheduleResult {
    pub id: String,
    pub title: String,
}

// ---------------------------------------------------------------------------
// 校验
// ---------------------------------------------------------------------------

/// 校验并归一化新建/更新入参；通过后由服务层落库。
pub fn validate_schedule_input(input: &ScheduleInput, now: i64) -> AppResult<()> {
    let title = input.title.trim();
    if title.is_empty() {
        return Err(AppError::InvalidInput("日程标题不能为空".into()));
    }
    if title.chars().count() > MAX_TITLE_CHARS {
        return Err(AppError::InvalidInput(format!(
            "日程标题不能超过 {MAX_TITLE_CHARS} 字"
        )));
    }
    if input.detail.chars().count() > MAX_DETAIL_CHARS {
        return Err(AppError::InvalidInput(format!(
            "日程详情不能超过 {MAX_DETAIL_CHARS} 字"
        )));
    }
    if input.subtasks.len() > MAX_SUBTASKS {
        return Err(AppError::InvalidInput(format!(
            "子任务不能超过 {MAX_SUBTASKS} 个"
        )));
    }
    for subtask in &input.subtasks {
        if subtask.title.trim().is_empty() {
            return Err(AppError::InvalidInput("子任务标题不能为空".into()));
        }
    }

    match input.kind {
        ScheduleKind::Event => {
            if input.trigger.is_some() {
                return Err(AppError::InvalidInput("事件不使用触发时间字段".into()));
            }
            let (Some(start_at), Some(end_at)) = (input.start_at, input.end_at) else {
                return Err(AppError::InvalidInput(
                    "事件必须同时提供开始与结束时间".into(),
                ));
            };
            if end_at <= start_at {
                return Err(AppError::InvalidInput("事件的结束时间必须晚于开始时间".into()));
            }
        }
        ScheduleKind::Todo => {
            if input.trigger.is_some() {
                return Err(AppError::InvalidInput("待办不使用触发时间字段".into()));
            }
            if let (Some(start_at), Some(end_at)) = (input.start_at, input.end_at) {
                if end_at <= start_at {
                    return Err(AppError::InvalidInput(
                        "待办的结束时间必须晚于开始时间".into(),
                    ));
                }
            }
        }
        ScheduleKind::Reminder => {
            if input.start_at.is_some() || input.end_at.is_some() {
                return Err(AppError::InvalidInput(
                    "提醒不使用起止时间字段，请通过触发时间表达".into(),
                ));
            }
            let Some(trigger) = &input.trigger else {
                return Err(AppError::InvalidInput("提醒必须提供触发时间".into()));
            };
            validate_trigger_spec(trigger)?;
        }
    }

    if let Some(rule) = &input.repeat_rule {
        validate_repeat_rule(input, rule, now)?;
    }
    if let Some(extra) = &input.extra_reminder {
        validate_extra_reminder(input, extra, now)?;
    }
    // 提醒方式只属于提醒本体；其余类型静默忽略，避免无意义的报错。
    let _ = now;
    Ok(())
}

/// 解析周几列表："3" / "1,3,5" / "1 3 5" 都接受；去重并升序。
///
/// 多值语义：同一条提醒在这些星期几各触发一次。`trigger_value` 本就是 TEXT，
/// 因此多值不需要改表结构，旧单值数据也照常解析。
pub fn parse_weekday_list(value: &str) -> AppResult<Vec<u32>> {
    let mut weekdays: Vec<u32> = Vec::new();
    for part in value.split([',', ' ', '，', '、']) {
        let part = part.trim();
        if part.is_empty() {
            continue;
        }
        let Ok(weekday) = part.parse::<u32>() else {
            return Err(AppError::InvalidInput(format!(
                "周几取值必须是 1-7（1 表示周一）：{part}"
            )));
        };
        if !(1..=7).contains(&weekday) {
            return Err(AppError::InvalidInput(
                "周几取值必须是 1-7（1 表示周一）".into(),
            ));
        }
        if !weekdays.contains(&weekday) {
            weekdays.push(weekday);
        }
    }
    weekdays.sort_unstable();
    Ok(weekdays)
}

/// 校验触发时间两段值的格式与取值范围。
pub fn validate_trigger_spec(trigger: &TriggerSpec) -> AppResult<()> {
    parse_time_of_day(&trigger.time_of_day)?;
    match trigger.date_kind {
        TriggerDateKind::Absolute => {
            parse_date(&trigger.date_value)?;
        }
        TriggerDateKind::EveryDay => {
            // 每天循环不使用日期值。
        }
        TriggerDateKind::Weekday => {
            // 支持多值「1,3,5」：一次指定多个星期几，仍存同一条规则。
            let weekdays = parse_weekday_list(&trigger.date_value)?;
            if weekdays.is_empty() {
                return Err(AppError::InvalidInput(
                    "周几取值必须是 1-7（1 表示周一）".into(),
                ));
            }
        }
        TriggerDateKind::DayOfMonth => {
            let value = trigger.date_value.trim();
            let Ok(day) = value.parse::<u32>() else {
                return Err(AppError::InvalidInput("几号取值必须是 1-31".into()));
            };
            if !(1..=31).contains(&day) {
                return Err(AppError::InvalidInput("几号取值必须是 1-31".into()));
            }
        }
        TriggerDateKind::MonthDay => {
            let parts: Vec<&str> = trigger.date_value.trim().split('-').collect();
            if parts.len() != 2 {
                return Err(AppError::InvalidInput(
                    "几月几号格式必须是 'MM-DD'".into(),
                ));
            }
            let Ok(month) = parts[0].parse::<u32>() else {
                return Err(AppError::InvalidInput("几月几号的月份非法".into()));
            };
            let Ok(day) = parts[1].parse::<u32>() else {
                return Err(AppError::InvalidInput("几月几号的日期非法".into()));
            };
            // 必须是真实存在的日期（如 02-30 非法）。
            if chrono::NaiveDate::from_ymd_opt(2000, month, day).is_none() {
                return Err(AppError::InvalidInput("几月几号取值不是有效日期".into()));
            }
        }
    }
    Ok(())
}

/// 校验重复规则：提醒按触发日期段限定可用类型；待办/事件按「间隔 ≥ 时长」约束。
///
/// `now` 用于待办缺省开始时间的时长计算（落库时会回填为创建时刻）。
pub fn validate_repeat_rule(
    input: &ScheduleInput,
    rule: &RepeatRule,
    now: i64,
) -> AppResult<()> {
    // 结束条件合法性。
    match &rule.end {
        RepeatEnd::Never => {}
        RepeatEnd::Count { count } => {
            if *count == 0 {
                return Err(AppError::InvalidInput("重复次数至少为 1".into()));
            }
        }
        RepeatEnd::Until { date } => {
            parse_date(date)?;
        }
    }

    // 自定义间隔必须带单位与数值；其余类型忽略这两个字段。
    let interval = match rule.kind {
        RepeatKind::Daily | RepeatKind::Weekly | RepeatKind::Monthly => 1,
        RepeatKind::Custom => {
            let Some(unit) = rule.unit else {
                return Err(AppError::InvalidInput(
                    "自定义间隔必须提供单位（天/周/月）".into(),
                ));
            };
            let Some(interval) = rule.interval else {
                return Err(AppError::InvalidInput(
                    "自定义间隔必须提供间隔数值".into(),
                ));
            };
            if interval == 0 {
                return Err(AppError::InvalidInput("重复间隔至少为 1".into()));
            }
            let _ = unit;
            interval
        }
    };

    match input.kind {
        ScheduleKind::Reminder => {
            let Some(trigger) = &input.trigger else {
                return Err(AppError::InvalidInput("提醒缺少触发时间".into()));
            };
            validate_repeat_for_trigger(trigger.date_kind, rule)?;
        }
        ScheduleKind::Todo => {
            // 待办只有设置了截止时间才允许重复。
            let Some(end_at) = input.end_at else {
                return Err(AppError::InvalidInput(
                    "待办只有设置了截止时间才支持重复".into(),
                ));
            };
            // 未设置开始时间按回填后的创建时刻计算时长。
            let start_at = input.start_at.unwrap_or(now);
            check_interval_covers_duration(rule, interval, end_at.saturating_sub(start_at))?;
        }
        ScheduleKind::Event => {
            let (Some(start_at), Some(end_at)) = (input.start_at, input.end_at) else {
                return Err(AppError::InvalidInput(
                    "事件必须同时提供开始与结束时间".into(),
                ));
            };
            check_interval_covers_duration(rule, interval, end_at.saturating_sub(start_at))?;
        }
    }
    Ok(())
}

/// 提醒重复规则与触发日期段的匹配表。
fn validate_repeat_for_trigger(
    date_kind: TriggerDateKind,
    rule: &RepeatRule,
) -> AppResult<()> {
    let allowed = match date_kind {
        // 绝对时间点只经历一次，不允许重复。
        TriggerDateKind::Absolute => {
            return Err(AppError::InvalidInput(
                "触发时间为绝对时间点时不支持重复规则".into(),
            ));
        }
        TriggerDateKind::EveryDay => {
            matches!(rule.kind, RepeatKind::Daily | RepeatKind::Custom)
                && rule.unit.is_none_or(|unit| unit == RepeatUnit::Day)
        }
        TriggerDateKind::Weekday => match rule.kind {
            RepeatKind::Weekly => true,
            RepeatKind::Custom => match rule.unit {
                // 每隔 7 的倍数天，或每 N 周（同为 7 的倍数天）。
                Some(RepeatUnit::Day) => rule.interval.is_some_and(|n| n % 7 == 0),
                Some(RepeatUnit::Week) => true,
                _ => false,
            },
            _ => false,
        },
        // 几号：不支持每周类重复，仅按月。
        TriggerDateKind::DayOfMonth => {
            matches!(rule.kind, RepeatKind::Monthly)
                || matches!(rule.kind, RepeatKind::Custom if rule.unit == Some(RepeatUnit::Month))
        }
        // 几月几号：仅每年循环（12 的倍数月）。
        TriggerDateKind::MonthDay => {
            matches!(rule.kind, RepeatKind::Custom if rule.unit == Some(RepeatUnit::Month))
                && rule.interval.is_some_and(|n| n % 12 == 0)
        }
    };
    if !allowed {
        return Err(AppError::InvalidInput(match date_kind {
            TriggerDateKind::EveryDay => "每天触发仅支持每天或每隔 N 天重复".into(),
            TriggerDateKind::Weekday => {
                "周几触发仅支持每周重复，或每隔 7 的倍数天重复".into()
            }
            TriggerDateKind::DayOfMonth => {
                "几号触发不支持每周重复，仅支持每月或每隔 N 月重复".into()
            }
            TriggerDateKind::MonthDay => {
                "几月几号触发仅支持按年重复（每隔 12 的倍数月）".into()
            }
            TriggerDateKind::Absolute => unreachable!("绝对触发已在上方返回"),
        }));
    }
    Ok(())
}

/// 「某次结束时间 - 开始时间 ≤ 重复间隔」：超出即拒绝。
fn check_interval_covers_duration(
    rule: &RepeatRule,
    interval: u32,
    duration_ms: i64,
) -> AppResult<()> {
    let interval_ms: i64 = match rule.kind {
        RepeatKind::Daily => DAY_MS,
        RepeatKind::Weekly => 7 * DAY_MS,
        RepeatKind::Monthly => MIN_MONTH_MS,
        RepeatKind::Custom => match rule.unit {
            Some(RepeatUnit::Day) => interval as i64 * DAY_MS,
            Some(RepeatUnit::Week) => interval as i64 * 7 * DAY_MS,
            Some(RepeatUnit::Month) => interval as i64 * MIN_MONTH_MS,
            None => return Err(AppError::InvalidInput("自定义间隔必须提供单位".into())),
        },
    };
    if duration_ms > interval_ms {
        return Err(AppError::InvalidInput(format!(
            "日程持续时间（{} 天）不能超过重复间隔（{} 天）",
            duration_ms / DAY_MS,
            interval_ms / DAY_MS
        )));
    }
    Ok(())
}

/// 校验附加提醒：以父日程边界硬截止，绝对触发要求父日程单次。
pub fn validate_extra_reminder(
    input: &ScheduleInput,
    extra: &ExtraReminder,
    now: i64,
) -> AppResult<()> {
    if input.kind == ScheduleKind::Reminder {
        return Err(AppError::InvalidInput("提醒不需要附加提醒".into()));
    }
    validate_trigger_spec(&extra.trigger)?;

    // 待办无截止时间时无法判定「结束之前」，不允许附加提醒。
    let boundary: i64 = match input.kind {
        ScheduleKind::Todo => {
            let Some(end_at) = input.end_at else {
                return Err(AppError::InvalidInput(
                    "无截止时间的待办不能设置附加提醒".into(),
                ));
            };
            end_at
        }
        ScheduleKind::Event => {
            input
                .start_at
                .expect("事件开始时间已在前面校验过必填")
        }
        ScheduleKind::Reminder => unreachable!("提醒已在上方返回"),
    };

    if extra.trigger.date_kind == TriggerDateKind::Absolute {
        // 绝对触发时刻必须落在父边界之前；重复父日程无法唯一定位该时刻，直接拒绝。
        if input.repeat_rule.is_some() {
            return Err(AppError::InvalidInput(
                "重复日程的附加提醒不支持绝对触发时间，请使用周几等相对触发".into(),
            ));
        }
        let trigger_at = trigger_instant(&extra.trigger, input.start_at.unwrap_or(0))?;
        if trigger_at >= boundary {
            return Err(AppError::InvalidInput(
                "附加提醒的触发时间不能晚于日程边界（待办截止 / 事件开始）".into(),
            ));
        }
    }
    if let Some(rule) = &extra.repeat_rule {
        // 附加提醒的重复约束与提醒一致（按触发日期段限定类型）。
        let reminder_like = ScheduleInput {
            kind: ScheduleKind::Reminder,
            title: String::new(),
            detail: String::new(),
            start_at: None,
            end_at: None,
            trigger: Some(extra.trigger.clone()),
            repeat_rule: Some(rule.clone()),
            reminder_methods: Vec::new(),
            subtasks: Vec::new(),
            extra_reminder: None,
        };
        validate_repeat_rule(&reminder_like, rule, now)?;
    }
    Ok(())
}

/// 把绝对触发时间换算成毫秒时刻；相对触发返回 Err。
pub fn trigger_instant(trigger: &TriggerSpec, _fallback: i64) -> AppResult<i64> {
    if trigger.date_kind != TriggerDateKind::Absolute {
        return Err(AppError::InvalidInput(
            "相对触发时间没有唯一时刻，请在展开窗口内查询".into(),
        ));
    }
    let date = parse_date(&trigger.date_value)?;
    let time = parse_time_of_day(&trigger.time_of_day)?;
    Ok(crate::schedule::repeat::local_naive_to_millis(
        date.and_time(time),
    ))
}

// ---------------------------------------------------------------------------
// 时间解析工具
// ---------------------------------------------------------------------------

/// 解析 'YYYY-MM-DD'。
pub fn parse_date(value: &str) -> AppResult<chrono::NaiveDate> {
    chrono::NaiveDate::parse_from_str(value.trim(), "%Y-%m-%d").map_err(|_| {
        AppError::InvalidInput(format!("日期格式非法：{value}，应为 'YYYY-MM-DD'"))
    })
}

/// 解析 'HH:MM:SS'（兼容省略秒的 'HH:MM'）。
pub fn parse_time_of_day(value: &str) -> AppResult<chrono::NaiveTime> {
    let value = value.trim();
    if let Ok(time) = chrono::NaiveTime::parse_from_str(value, "%H:%M:%S") {
        return Ok(time);
    }
    chrono::NaiveTime::parse_from_str(value, "%H:%M").map_err(|_| {
        AppError::InvalidInput(format!("时刻格式非法：{value}，应为 'HH:MM:SS'"))
    })
}

// ---------------------------------------------------------------------------
// 工具接口（MCP）用的人类可读时间字符串
//
// 工具参数与返回值不使用毫秒时间戳：大数字容易被模型算错。统一为本地时间
// 字符串，**最多精确到分**（秒一律不允许出现），由后端换算成内部毫秒。
// ---------------------------------------------------------------------------

/// 工具接口时间格式说明，供错误消息与 Schema 描述复用。
pub const TOOL_TIME_FORMAT_HINT: &str = "'YYYY-MM-DD HH:MM'（本地时间，精确到分）";

/// 解析工具接口的 'YYYY-MM-DD HH:MM' / 'YYYY-MM-DD' / 'HH:MM' 本地时间。
///
/// - 完整日期时间：按本地时区换算成毫秒；
/// - 只给日期：取当天 00:00；
/// - 只给时刻：取 `today` 那一天（由调用方按「当前本地日期」传入）。
///
/// 显式拒绝带秒的输入（'HH:MM:SS'），避免调用方把「精确到分」当建议而非约束。
pub fn parse_local_datetime_string(value: &str, today: chrono::NaiveDate) -> AppResult<i64> {
    let raw = value.trim();
    if raw.is_empty() {
        return Err(AppError::InvalidInput(format!(
            "时间不能为空，应为 {TOOL_TIME_FORMAT_HINT}"
        )));
    }

    // 日期 + 时刻（用空格或 T 分隔都接受）。
    let normalized = raw.replace('T', " ");
    let parts: Vec<&str> = normalized.split_whitespace().collect();
    let (date, time) = match parts.len() {
        2 => (Some(parts[0]), Some(parts[1])),
        1 if parts[0].contains(':') => (None, Some(parts[0])),
        1 => (Some(parts[0]), None),
        _ => (None, None),
    };

    let parsed_date = match date {
        Some(text) => parse_date(text)?,
        None => today,
    };
    let parsed_time = match time {
        Some(text) => {
            if text.matches(':').count() > 1 {
                return Err(AppError::InvalidInput(format!(
                    "时间不要精确到秒：{raw}，应为 {TOOL_TIME_FORMAT_HINT}"
                )));
            }
            chrono::NaiveTime::parse_from_str(text, "%H:%M").map_err(|_| {
                AppError::InvalidInput(format!(
                    "时刻格式非法：{raw}，应为 {TOOL_TIME_FORMAT_HINT}"
                ))
            })?
        }
        None => chrono::NaiveTime::from_hms_opt(0, 0, 0).expect("零点必然合法"),
    };

    Ok(repeat::local_naive_to_millis(
        parsed_date.and_time(parsed_time),
    ))
}

/// 毫秒 → 工具接口的 'YYYY-MM-DD HH:MM'（本地时间，精确到分）。
pub fn format_local_datetime_string(millis: i64) -> String {
    use chrono::TimeZone;
    match chrono::Local.timestamp_millis_opt(millis).earliest() {
        Some(value) => value.format("%Y-%m-%d %H:%M").to_string(),
        None => String::new(),
    }
}

/// 当前本地日期，供「只给时刻」的参数补日期。
pub fn today_local_date() -> chrono::NaiveDate {
    use chrono::TimeZone;
    chrono::Local
        .timestamp_millis_opt(crate::session::now_millis())
        .earliest()
        .map(|value| value.date_naive())
        .unwrap_or_else(|| chrono::NaiveDate::from_ymd_opt(1970, 1, 1).expect("纪元日期必然存在"))
}

#[cfg(test)]
mod tests {
    use super::*;

    const DAY: i64 = DAY_MS;

    fn input(kind: ScheduleKind) -> ScheduleInput {
        ScheduleInput {
            kind,
            title: "测试日程".to_string(),
            detail: String::new(),
            start_at: None,
            end_at: None,
            trigger: None,
            repeat_rule: None,
            reminder_methods: Vec::new(),
            subtasks: Vec::new(),
            extra_reminder: None,
        }
    }

    fn rule(kind: RepeatKind, end: RepeatEnd) -> RepeatRule {
        RepeatRule {
            kind,
            unit: None,
            interval: None,
            end,
        }
    }

    fn custom(unit: RepeatUnit, interval: u32) -> RepeatRule {
        RepeatRule {
            kind: RepeatKind::Custom,
            unit: Some(unit),
            interval: Some(interval),
            end: RepeatEnd::Count { count: 3 },
        }
    }

    #[test]
    fn event_duration_must_not_exceed_interval() {
        let start = 1_760_000_000_000i64;
        // 持续 3 天 + 每天重复 → 拒绝。
        let mut value = input(ScheduleKind::Event);
        value.start_at = Some(start);
        value.end_at = Some(start + 3 * DAY);
        value.repeat_rule = Some(rule(RepeatKind::Daily, RepeatEnd::Never));
        assert!(validate_schedule_input(&value, start).is_err());

        // 持续 3 天 + 每周重复 → 合法。
        value.repeat_rule = Some(rule(RepeatKind::Weekly, RepeatEnd::Never));
        assert!(validate_schedule_input(&value, start).is_ok());

        // 持续 8 天 + 每周重复 → 拒绝。
        value.end_at = Some(start + 8 * DAY);
        assert!(validate_schedule_input(&value, start).is_err());

        // 持续 8 天 + 每 14 天 → 合法。
        value.repeat_rule = Some(custom(RepeatUnit::Day, 14));
        assert!(validate_schedule_input(&value, start).is_ok());
    }

    #[test]
    fn todo_repeat_requires_end_time() {
        let start = 1_760_000_000_000i64;
        let mut value = input(ScheduleKind::Todo);
        value.start_at = Some(start);
        value.repeat_rule = Some(rule(RepeatKind::Daily, RepeatEnd::Never));
        assert!(validate_schedule_input(&value, start).is_err(), "无截止时间的待办不能重复");

        value.end_at = Some(start + DAY);
        assert!(validate_schedule_input(&value, start).is_ok());
    }

    #[test]
    fn todo_without_start_can_repeat_until_end() {
        // 不设置开始时间的待办按创建时刻回填：截止时间在当天内即可每天重复。
        let now = 1_760_000_000_000i64;
        let mut value = input(ScheduleKind::Todo);
        value.end_at = Some(now + DAY);
        value.repeat_rule = Some(rule(RepeatKind::Daily, RepeatEnd::Never));
        assert!(validate_schedule_input(&value, now).is_ok());

        // 截止时间超过一天则每天重复非法。
        value.end_at = Some(now + 2 * DAY);
        assert!(validate_schedule_input(&value, now).is_err());
    }

    #[test]
    fn reminder_repeat_matches_trigger_kind() {
        let mut value = input(ScheduleKind::Reminder);
        value.trigger = Some(TriggerSpec {
            date_kind: TriggerDateKind::Absolute,
            date_value: "2026-03-05".to_string(),
            time_of_day: "09:00:00".to_string(),
        });
        value.repeat_rule = Some(rule(RepeatKind::Weekly, RepeatEnd::Never));
        assert!(
            validate_schedule_input(&value, 0).is_err(),
            "绝对触发时间不支持重复"
        );
        value.repeat_rule = None;
        assert!(validate_schedule_input(&value, 0).is_ok());

        // 周几：仅每周或 7 的倍数天。
        value.trigger.as_mut().expect("trigger 已设置").date_kind = TriggerDateKind::Weekday;
        value.trigger.as_mut().expect("trigger 已设置").date_value = "3".to_string();
        value.repeat_rule = Some(rule(RepeatKind::Daily, RepeatEnd::Never));
        assert!(validate_schedule_input(&value, 0).is_err(), "每天不保持周几");
        value.repeat_rule = Some(rule(RepeatKind::Weekly, RepeatEnd::Never));
        assert!(validate_schedule_input(&value, 0).is_ok());
        value.repeat_rule = Some(custom(RepeatUnit::Day, 7));
        assert!(validate_schedule_input(&value, 0).is_ok());
        value.repeat_rule = Some(custom(RepeatUnit::Day, 3));
        assert!(validate_schedule_input(&value, 0).is_err(), "非 7 的倍数天非法");
        value.repeat_rule = Some(custom(RepeatUnit::Week, 2));
        assert!(validate_schedule_input(&value, 0).is_ok());

        // 几号：不支持每周类重复。
        value.trigger.as_mut().expect("trigger 已设置").date_kind = TriggerDateKind::DayOfMonth;
        value.trigger.as_mut().expect("trigger 已设置").date_value = "31".to_string();
        value.repeat_rule = Some(rule(RepeatKind::Weekly, RepeatEnd::Never));
        assert!(validate_schedule_input(&value, 0).is_err());
        value.repeat_rule = Some(rule(RepeatKind::Monthly, RepeatEnd::Never));
        assert!(validate_schedule_input(&value, 0).is_ok());

        // 几月几号：仅按年（12 的倍数月）。
        value.trigger.as_mut().expect("trigger 已设置").date_kind = TriggerDateKind::MonthDay;
        value.trigger.as_mut().expect("trigger 已设置").date_value = "02-30".to_string();
        value.repeat_rule = None;
        assert!(
            validate_schedule_input(&value, 0).is_err(),
            "02-30 不是有效日期"
        );
        value.trigger.as_mut().expect("trigger 已设置").date_value = "03-05".to_string();
        value.repeat_rule = Some(rule(RepeatKind::Monthly, RepeatEnd::Never));
        assert!(validate_schedule_input(&value, 0).is_err());
        value.repeat_rule = Some(custom(RepeatUnit::Month, 12));
        assert!(validate_schedule_input(&value, 0).is_ok());
        value.repeat_rule = Some(custom(RepeatUnit::Month, 1));
        assert!(validate_schedule_input(&value, 0).is_err());
    }

    #[test]
    fn extra_reminder_is_bounded_by_parent() {
        let start = 1_760_000_000_000i64;
        let mut value = input(ScheduleKind::Todo);
        value.start_at = Some(start);
        value.end_at = Some(start + DAY);
        // 附加提醒在截止之后 → 拒绝。绝对时刻换算依赖本地时区：
        // 用远未来日期确保在任何时区下都越过边界。
        value.extra_reminder = Some(ExtraReminder {
            trigger: TriggerSpec {
                date_kind: TriggerDateKind::Absolute,
                date_value: "2100-01-01".to_string(),
                time_of_day: "09:00:00".to_string(),
            },
            methods: Vec::new(),
            repeat_rule: None,
        });
        assert!(
            validate_schedule_input(&value, start).is_err(),
            "附加提醒不能晚于待办截止"
        );

        // 绝对触发 + 重复父日程 → 拒绝。
        value.repeat_rule = Some(rule(RepeatKind::Daily, RepeatEnd::Never));
        value.extra_reminder.as_mut().expect("已设置").trigger.date_value = "2025-10-09".to_string();
        assert!(validate_schedule_input(&value, start).is_err());
        value.repeat_rule = None;

        // 截止之前的绝对触发 + 单次父日程 → 合法（start+1 天窗口内含 2025-10-09 08:00）。
        assert!(validate_schedule_input(&value, start).is_ok());

        // 无截止时间的待办 → 拒绝。
        value.end_at = None;
        assert!(
            validate_schedule_input(&value, start).is_err(),
            "无截止时间的待办不能设置附加提醒"
        );

        // 重复父日程 + 相对触发 → 合法。
        value.end_at = Some(start + DAY);
        value.repeat_rule = Some(rule(RepeatKind::Daily, RepeatEnd::Never));
        value.extra_reminder.as_mut().expect("已设置").trigger = TriggerSpec {
            date_kind: TriggerDateKind::EveryDay,
            date_value: String::new(),
            time_of_day: "08:00:00".to_string(),
        };
        value.extra_reminder.as_mut().expect("已设置").repeat_rule =
            Some(rule(RepeatKind::Daily, RepeatEnd::Never));
        assert!(validate_schedule_input(&value, start).is_ok());
    }

    #[test]
    fn schedule_input_accepts_null_detail() {
        // 旧前端会把空的详情序列化成 null；后端应宽容处理为空串。
        let value = serde_json::json!({
            "kind": "event",
            "title": "只填标题",
            "detail": null,
            "startAt": null,
            "endAt": null,
            "trigger": null,
            "repeatRule": null,
            "reminderMethods": [],
            "subtasks": [],
            "extraReminder": null
        });
        let input: ScheduleInput =
            serde_json::from_value(value).expect("detail=null 应能反序列化");
        assert_eq!(input.detail, "");
    }

    /// 协议值是蛇形：前端 TS 类型、Agent Schema、数据库 CHECK 三处都用这一组。
    /// 曾经因为枚举跟着 `rename_all = "camelCase"` 走，IPC 收到 `every_day` 会直接反序列化失败。
    #[test]
    fn trigger_date_kind_uses_snake_case_on_the_wire() {
        for (kind, expected) in [
            (TriggerDateKind::Absolute, "absolute"),
            (TriggerDateKind::EveryDay, "every_day"),
            (TriggerDateKind::Weekday, "weekday"),
            (TriggerDateKind::DayOfMonth, "day_of_month"),
            (TriggerDateKind::MonthDay, "month_day"),
        ] {
            let serialized = serde_json::to_string(&kind).expect("序列化失败");
            assert_eq!(serialized, format!("\"{expected}\""), "序列化值必须是蛇形");
            let parsed: TriggerDateKind =
                serde_json::from_str(&format!("\"{expected}\"")).expect("蛇形值应能反序列化");
            assert_eq!(parsed, kind);
            // as_str/from_db 与协议值一致，数据库往返不受影响。
            assert_eq!(kind.as_str(), expected);
            assert_eq!(TriggerDateKind::from_db(expected), Some(kind));
        }
    }

    /// 存量兼容：早期版本按 camelCase 写进 `extra_reminder_json`，必须仍能读出来，
    /// 否则 store 侧 `.ok()` 会静默把整条附加提醒丢掉。
    #[test]
    fn trigger_date_kind_still_accepts_legacy_camel_case() {
        for (legacy, expected) in [
            ("everyDay", TriggerDateKind::EveryDay),
            ("dayOfMonth", TriggerDateKind::DayOfMonth),
            ("monthDay", TriggerDateKind::MonthDay),
            ("absolute", TriggerDateKind::Absolute),
            ("weekday", TriggerDateKind::Weekday),
        ] {
            let parsed: TriggerDateKind =
                serde_json::from_str(&format!("\"{legacy}\"")).expect("旧驼峰值应能反序列化");
            assert_eq!(parsed, expected, "旧值 {legacy} 应映射到 {expected:?}");
        }
    }

    /// 端到端契约：含附加提醒的输入按前端实际发送的形状（蛇形）能进业务层。
    #[test]
    fn schedule_input_accepts_snake_case_date_kind() {
        let value = serde_json::json!({
            "kind": "reminder",
            "title": "每天提醒",
            "detail": "",
            "startAt": null,
            "endAt": null,
            "trigger": { "dateKind": "every_day", "dateValue": "", "timeOfDay": "09:00:00" },
            "repeatRule": { "kind": "daily", "end": { "kind": "never" } },
            "reminderMethods": ["popup"],
            "subtasks": [],
            "extraReminder": null
        });
        let input: ScheduleInput =
            serde_json::from_value(value).expect("蛇形 dateKind 必须能反序列化");
        assert_eq!(
            input.trigger.expect("trigger 应存在").date_kind,
            TriggerDateKind::EveryDay
        );
    }

    /// 存量附加提醒：库里存的是驼峰 dateKind，读出来必须还在。
    #[test]
    fn extra_reminder_json_with_legacy_camel_case_is_readable() {
        let raw = r#"{
            "trigger": { "dateKind": "dayOfMonth", "dateValue": "15", "timeOfDay": "08:00:00" },
            "methods": ["popup"],
            "repeatRule": { "kind": "monthly", "end": { "kind": "never" } }
        }"#;
        let extra: ExtraReminder =
            serde_json::from_str(raw).expect("旧驼峰附加提醒应能反序列化");
        assert_eq!(extra.trigger.date_kind, TriggerDateKind::DayOfMonth);
        assert_eq!(extra.trigger.date_value, "15");
    }

    #[test]
    fn trigger_value_ranges_are_validated() {
        let mut value = input(ScheduleKind::Reminder);
        value.trigger = Some(TriggerSpec {
            date_kind: TriggerDateKind::Weekday,
            date_value: "8".to_string(),
            time_of_day: "09:00".to_string(),
        });
        assert!(validate_schedule_input(&value, 0).is_err(), "周几超出 1-7");

        value.trigger.as_mut().expect("已设置").date_value = "7".to_string();
        assert!(validate_schedule_input(&value, 0).is_ok(), "省略秒的时刻合法");

        value.trigger.as_mut().expect("已设置").date_kind = TriggerDateKind::Absolute;
        value.trigger.as_mut().expect("已设置").date_value = "2026/03/05".to_string();
        assert!(validate_schedule_input(&value, 0).is_err(), "日期格式非法");
    }

    #[test]
    fn tool_time_string_parses_to_local_millis() {        let today = chrono::NaiveDate::from_ymd_opt(2026, 11, 30).expect("日期必然合法");

        let full = parse_local_datetime_string("2026-12-01 15:30", today).expect("完整时间应合法");
        assert_eq!(
            format_local_datetime_string(full),
            "2026-12-01 15:30",
            "往返格式化应保持一致"
        );

        // 'T' 分隔同样接受。
        let with_t = parse_local_datetime_string("2026-12-01T09:05", today).expect("T 分隔应合法");
        assert_eq!(format_local_datetime_string(with_t), "2026-12-01 09:05");

        // 只给日期 → 当天 00:00。
        let date_only = parse_local_datetime_string("2026-12-01", today).expect("纯日期应合法");
        assert_eq!(format_local_datetime_string(date_only), "2026-12-01 00:00");

        // 只给时刻 → 补今天。
        let time_only = parse_local_datetime_string("08:15", today).expect("纯时刻应合法");
        assert_eq!(format_local_datetime_string(time_only), "2026-11-30 08:15");
    }

    #[test]
    fn tool_time_string_rejects_seconds_and_bad_input() {
        let today = chrono::NaiveDate::from_ymd_opt(2026, 11, 30).expect("日期必然合法");

        let with_seconds =
            parse_local_datetime_string("2026-12-01 15:30:00", today).expect_err("带秒应拒绝");
        assert!(with_seconds.to_string().contains("不要精确到秒"));

        assert!(parse_local_datetime_string("", today).is_err(), "空值应拒绝");
        assert!(
            parse_local_datetime_string("2026/12/01 15:30", today).is_err(),
            "斜杠日期应拒绝"
        );
        assert!(
            parse_local_datetime_string("2026-12-01 25:00", today).is_err(),
            "非法时刻应拒绝"
        );
    }
}

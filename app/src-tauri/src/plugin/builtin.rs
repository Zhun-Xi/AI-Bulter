//! 内置插件薄适配层：把 `schedule` / `memory` / `echo` / `ui` 的现有业务能力
//! 包装为统一插件契约。业务逻辑仍留在各自模块，本文件只做装配与转发。

use std::collections::HashMap;

use futures_util::future::BoxFuture;
use serde_json::{Value, json};

use crate::error::{AppError, AppResult};
use crate::tools::builtin::{echo as echo_tool, ui as ui_tool};
use crate::plugin::contract::{
    BuiltinPlugin, DataRequirement, DayPart, InternalToolOutput, InternalToolSpec,
    PluginInvokeContext, PluginManifest, PluginSource, ProactiveCondition, ProactiveRule,
    ProactiveServiceRegistration, WidgetActivation, WidgetSize,
};
use crate::proactive::contract::ProactiveScheduleItem;
use crate::proactive::state::{
    format_local_date, local_date_of_millis, local_day_start_millis, next_local_date,
};
use crate::schedule::service;
use crate::schedule::{OccurrenceStatus, ScheduleKind, ScheduleOccurrence, TodoStatus};
use crate::store::db::Database;

// ---------------------------------------------------------------------------
// builtin-echo
// ---------------------------------------------------------------------------

pub const BUILTIN_ECHO_PLUGIN_ID: &str = "builtin-echo";

pub struct EchoPlugin;

impl BuiltinPlugin for EchoPlugin {
    fn manifest(&self) -> PluginManifest {
        PluginManifest {
            id: BUILTIN_ECHO_PLUGIN_ID.to_string(),
            name: "内置 Echo（联调）".to_string(),
            description: "原样回显输入文本，用于联调工具调用链路。".to_string(),
            version: "1.0.0".to_string(),
            source: PluginSource::Builtin,
            builtin_provider: Some("echo".to_string()),
        }
    }

    fn mcp_provider(&self) -> Option<&'static str> {
        Some("echo")
    }

    fn internal_tools(&self) -> Vec<InternalToolSpec> {
        echo_tool::tool_definitions()
            .into_iter()
            .map(|definition| InternalToolSpec {
                tool_name: definition.tool_name,
                description: definition.description,
                parameters: definition.parameters,
            })
            .collect()
    }

    fn call_internal_tool<'a>(
        &'a self,
        _ctx: &'a PluginInvokeContext<'a>,
        tool_name: &'a str,
        arguments: &'a Value,
    ) -> BoxFuture<'a, AppResult<InternalToolOutput>> {
        let tool_name = tool_name.to_string();
        let arguments = arguments.clone();
        Box::pin(async move {
            let content =
                echo_tool::execute(&tool_name, &arguments).map_err(AppError::InvalidInput)?;
            Ok(InternalToolOutput::text(content))
        })
    }

    fn default_enabled(&self) -> bool {
        // 保留旧迁移语义：内置 Echo 随库预置但默认停用。
        false
    }
}

// ---------------------------------------------------------------------------
// builtin-memory
// ---------------------------------------------------------------------------

pub const BUILTIN_MEMORY_PLUGIN_ID: &str = "builtin-memory";

pub struct MemoryPlugin;

impl BuiltinPlugin for MemoryPlugin {
    fn manifest(&self) -> PluginManifest {
        PluginManifest {
            id: BUILTIN_MEMORY_PLUGIN_ID.to_string(),
            name: "内置记忆库".to_string(),
            description: "检索、新增、更新与删除长期记忆，并追溯原始依据。".to_string(),
            version: "1.0.0".to_string(),
            source: PluginSource::Builtin,
            builtin_provider: Some("memory".to_string()),
        }
    }

    fn mcp_provider(&self) -> Option<&'static str> {
        Some("memory")
    }

    fn internal_tools(&self) -> Vec<InternalToolSpec> {
        crate::memory::builtin_mcp::tool_infos()
            .into_iter()
            .map(InternalToolSpec::from)
            .collect()
    }

    fn call_internal_tool<'a>(
        &'a self,
        ctx: &'a PluginInvokeContext<'a>,
        tool_name: &'a str,
        arguments: &'a Value,
    ) -> BoxFuture<'a, AppResult<InternalToolOutput>> {
        Box::pin(async move {
            let memory_context = ctx.require_memory_context()?;
            let content = crate::memory::builtin_mcp::execute(
                &ctx.state.memory,
                &ctx.state.db,
                memory_context,
                tool_name,
                arguments,
            )
            .await
            .map_err(AppError::InvalidInput)?;
            Ok(InternalToolOutput::text(content))
        })
    }
}

// ---------------------------------------------------------------------------
// builtin-schedule
// ---------------------------------------------------------------------------

pub const BUILTIN_SCHEDULE_PLUGIN_ID: &str = "builtin-schedule";

pub struct SchedulePlugin;

impl BuiltinPlugin for SchedulePlugin {
    fn manifest(&self) -> PluginManifest {
        PluginManifest {
            id: BUILTIN_SCHEDULE_PLUGIN_ID.to_string(),
            name: "内置日程".to_string(),
            description: "管理待办、提醒与事件，并为首页主动服务提供日程数据。".to_string(),
            version: "1.0.0".to_string(),
            source: PluginSource::Builtin,
            builtin_provider: Some("schedule".to_string()),
        }
    }

    fn mcp_provider(&self) -> Option<&'static str> {
        Some("schedule")
    }

    fn internal_tools(&self) -> Vec<InternalToolSpec> {
        crate::schedule::builtin_mcp::tool_infos()
            .into_iter()
            .map(InternalToolSpec::from)
            .collect()
    }

    fn call_internal_tool<'a>(
        &'a self,
        ctx: &'a PluginInvokeContext<'a>,
        tool_name: &'a str,
        arguments: &'a Value,
    ) -> BoxFuture<'a, AppResult<InternalToolOutput>> {
        Box::pin(async move {
            let content = crate::schedule::builtin_mcp::execute(
                &ctx.state.db,
                &ctx.state.data_dir,
                tool_name,
                arguments,
            )
            .map_err(AppError::InvalidInput)?;
            Ok(InternalToolOutput::text(content))
        })
    }

    // WP-B1 扩展点：在内置日程插件上暴露数据提供者与主动服务注册。
    fn data_providers(&self) -> Vec<&'static str> {
        vec![
            PROVIDER_SCHEDULE_OCCURRENCES,
            PROVIDER_SCHEDULE_NEXT,
            PROVIDER_SCHEDULE_OVERDUE,
        ]
    }

    fn resolve_data<'a>(
        &'a self,
        ctx: &'a PluginInvokeContext<'a>,
        provider: &'a str,
        params: &'a Value,
    ) -> BoxFuture<'a, AppResult<Value>> {
        Box::pin(async move {
            match provider {
                PROVIDER_SCHEDULE_OCCURRENCES => {
                    schedule_occurrences_payload(&ctx.state.db, params, ctx.now_ms)
                }
                PROVIDER_SCHEDULE_NEXT => schedule_next_payload(&ctx.state.db, ctx.now_ms),
                PROVIDER_SCHEDULE_OVERDUE => {
                    schedule_overdue_payload(&ctx.state.db, params, ctx.now_ms)
                }
                other => Err(AppError::NotFound(format!(
                    "日程数据提供者 {other} 未注册或未实现"
                ))),
            }
        })
    }

    fn proactive_services(&self) -> Vec<ProactiveServiceRegistration> {
        vec![schedule_home_service()]
    }
}

// ---------------------------------------------------------------------------
// builtin-schedule 数据提供者与主动服务注册（WP-B1）
// ---------------------------------------------------------------------------

const PROVIDER_SCHEDULE_OCCURRENCES: &str = "schedule.occurrences";
const PROVIDER_SCHEDULE_NEXT: &str = "schedule.next";
const PROVIDER_SCHEDULE_OVERDUE: &str = "schedule.overdue";
const SCHEDULE_PROACTIVE_SERVICE_ID: &str = "builtin-schedule.home";
const REMINDER_RECENT_GRACE_MS: i64 = 15 * 60_000;
const FOCUS_LOOKAHEAD_MS: i64 = 24 * 60 * 60 * 1000;
const OVERDUE_DEFAULT_LIMIT: usize = 5;
const OVERDUE_MAX_LIMIT: usize = 20;

fn schedule_occurrences_payload(
    db: &Database,
    params: &Value,
    now_ms: i64,
) -> AppResult<Value> {
    let day = params
        .as_object()
        .and_then(|object| object.get("day"))
        .and_then(Value::as_str)
        .ok_or_else(|| {
            AppError::InvalidInput("schedule.occurrences 参数 day 必须是 today 或 tomorrow".into())
        })?;
    let today = local_date_of_millis(now_ms);
    let target_date = match day {
        "today" => today,
        "tomorrow" => next_local_date(today),
        other => {
            return Err(AppError::InvalidInput(format!(
                "schedule.occurrences 的 day 参数非法: {other}"
            )));
        }
    };
    let range_start = local_day_start_millis(target_date);
    let next_day_start = local_day_start_millis(next_local_date(target_date));
    // 本地日范围 [00:00, 次日 00:00)：展开引擎窗口终点含端点，这里退 1ms 保证半开。
    let range_end = next_day_start.saturating_sub(1).max(range_start);
    let occurrences = service::list_occurrences_at(db, range_start, range_end, None, now_ms)?;
    let details = schedule_detail_map(db, None)?;
    let items: Vec<ProactiveScheduleItem> = occurrences
        .into_iter()
        .filter(|occurrence| {
            // 严格半开 [range_start, next_day_start)：排除恰好在日界结束的上一日条目。
            occurrence
                .end_at
                .is_none_or(|end_at| end_at > range_start)
                && occurrence.start_at < next_day_start
        })
        .filter(|occurrence| {
            !(occurrence.kind == ScheduleKind::Todo
                && occurrence.status == OccurrenceStatus::Done)
        })
        .map(|occurrence| {
            let detail = details
                .get(&occurrence.schedule_id)
                .cloned()
                .unwrap_or_default();
            proactive_schedule_item(&occurrence, detail)
        })
        .collect();
    let occurrences_value = serde_json::to_value(&items).map_err(|err| {
        AppError::Internal(format!("序列化主动服务日程条目失败: {err}"))
    })?;
    Ok(json!({
        "date": format_local_date(target_date),
        "occurrences": occurrences_value,
    }))
}

fn schedule_next_payload(db: &Database, now_ms: i64) -> AppResult<Value> {
    let span = service::MAX_RANGE_SPAN_MS;
    let past_start = now_ms.saturating_sub(span.saturating_sub(1));
    let past_events = service::list_occurrences_at(
        db,
        past_start,
        now_ms,
        Some(ScheduleKind::Event),
        now_ms,
    )?;
    // 多个事件重叠时取最近开始的一场作为「正在进行」的当前事件。
    let current_event = past_events
        .iter()
        .filter(|occurrence| {
            occurrence.start_at <= now_ms
                && occurrence
                    .end_at
                    .is_some_and(|end_at| now_ms < end_at)
        })
        .max_by_key(|occurrence| occurrence.start_at);
    let inside_event = current_event.is_some();

    let future_end = now_ms.saturating_add(span.saturating_sub(1));
    let future_events = service::list_occurrences_at(
        db,
        now_ms,
        future_end,
        Some(ScheduleKind::Event),
        now_ms,
    )?;
    let next_event = future_events
        .iter()
        .filter(|occurrence| occurrence.start_at > now_ms)
        .min_by_key(|occurrence| occurrence.start_at);

    // 提醒：过去 15 分钟内的最近一条优先，否则取未来 24 小时内最近一条。
    let reminder_past_start = now_ms.saturating_sub(REMINDER_RECENT_GRACE_MS);
    let recent_reminders = service::list_occurrences_at(
        db,
        reminder_past_start,
        now_ms,
        Some(ScheduleKind::Reminder),
        now_ms,
    )?;
    let recent_reminder = recent_reminders
        .iter()
        .filter(|occurrence| {
            occurrence.start_at >= reminder_past_start && occurrence.start_at <= now_ms
        })
        .max_by_key(|occurrence| occurrence.start_at);
    let focus_future_end = now_ms.saturating_add(FOCUS_LOOKAHEAD_MS);
    let future_reminders = service::list_occurrences_at(
        db,
        now_ms,
        focus_future_end,
        Some(ScheduleKind::Reminder),
        now_ms,
    )?;
    let next_reminder = future_reminders
        .iter()
        .filter(|occurrence| occurrence.start_at > now_ms)
        .min_by_key(|occurrence| occurrence.start_at);
    let focus_reminder = recent_reminder.or(next_reminder);

    // 待办截止：未完成、有截止时间且 endAt > now 的最近一条（含重复待办本次实例）。
    let future_todos = service::list_occurrences_at(
        db,
        now_ms,
        focus_future_end,
        Some(ScheduleKind::Todo),
        now_ms,
    )?;
    let focus_due_todo = future_todos
        .iter()
        .filter(|occurrence| {
            occurrence.status != OccurrenceStatus::Done
                && occurrence.end_at.is_some_and(|end_at| end_at > now_ms)
        })
        .min_by_key(|occurrence| occurrence.end_at.unwrap_or(i64::MAX));

    let details = schedule_detail_map(db, Some(ScheduleKind::Event))?;
    let event_value = |occurrence: &ScheduleOccurrence| -> AppResult<Value> {
        let detail = details
            .get(&occurrence.schedule_id)
            .cloned()
            .unwrap_or_default();
        serde_json::to_value(proactive_schedule_item(occurrence, detail)).map_err(|err| {
            AppError::Internal(format!("序列化主动服务日程条目失败: {err}"))
        })
    };
    let current_event_value = match current_event {
        Some(occurrence) => event_value(occurrence)?,
        None => Value::Null,
    };
    let next_event_value = match next_event {
        Some(occurrence) => event_value(occurrence)?,
        None => Value::Null,
    };
    // focusEvent：进行中优先，否则为下一场事件；供规则 props 直接绑定展示对象。
    let focus_event_value = if current_event_value.is_null() {
        next_event_value.clone()
    } else {
        current_event_value.clone()
    };

    let reminder_details = schedule_detail_map(db, Some(ScheduleKind::Reminder))?;
    let focus_reminder_value = match focus_reminder {
        Some(occurrence) => serde_json::to_value(proactive_schedule_item(
            occurrence,
            reminder_details
                .get(&occurrence.schedule_id)
                .cloned()
                .unwrap_or_default(),
        ))
        .map_err(|err| AppError::Internal(format!("序列化主动服务提醒条目失败: {err}")))?,
        None => Value::Null,
    };

    let todo_details = schedule_detail_map(db, Some(ScheduleKind::Todo))?;
    let focus_due_todo_value = match focus_due_todo {
        Some(occurrence) => serde_json::to_value(proactive_schedule_item(
            occurrence,
            todo_details
                .get(&occurrence.schedule_id)
                .cloned()
                .unwrap_or_default(),
        ))
        .map_err(|err| AppError::Internal(format!("序列化主动服务待办条目失败: {err}")))?,
        None => Value::Null,
    };

    Ok(json!({
        "now": now_ms,
        "insideEvent": inside_event,
        "currentEvent": current_event_value,
        "nextEvent": next_event_value,
        "focusEvent": focus_event_value,
        "focusReminder": focus_reminder_value,
        "focusDueTodo": focus_due_todo_value,
    }))
}

fn schedule_overdue_payload(
    db: &Database,
    params: &Value,
    now_ms: i64,
) -> AppResult<Value> {
    let limit = params
        .as_object()
        .and_then(|object| object.get("limit"))
        .and_then(Value::as_u64)
        .map(|value| (value as usize).clamp(1, OVERDUE_MAX_LIMIT))
        .unwrap_or(OVERDUE_DEFAULT_LIMIT);

    let records = service::list_schedules(db, Some(ScheduleKind::Todo), None)?;
    let mut overdue_records: Vec<_> = records
        .into_iter()
        .filter(|record| record.repeat_rule.is_none())
        .filter(|record| record.status == TodoStatus::Open)
        .filter(|record| record.end_at.is_some_and(|end_at| end_at < now_ms))
        .collect();
    // 最近逾期在前，更早的通过「还有 N 项」提示。
    overdue_records.sort_by(|left, right| {
        right
            .end_at
            .unwrap_or(i64::MIN)
            .cmp(&left.end_at.unwrap_or(i64::MIN))
            .then(right.id.cmp(&left.id))
    });

    let total = overdue_records.len();
    let items: Vec<ProactiveScheduleItem> = overdue_records
        .into_iter()
        .take(limit)
        .map(|record| {
            let start_at = record.start_at.unwrap_or(record.created_at);
            ProactiveScheduleItem {
                occurrence_id: format!("{}:{start_at}", record.id),
                schedule_id: record.id,
                kind: ScheduleKind::Todo.as_str().to_string(),
                title: record.title,
                detail: record.detail,
                start_at,
                end_at: record.end_at,
                status: OccurrenceStatus::Overdue.as_str().to_string(),
                subtasks_total: record.subtasks.len(),
                subtasks_done: record.subtasks.iter().filter(|subtask| subtask.done).count(),
                is_recurring: false,
            }
        })
        .collect();
    let items_value = serde_json::to_value(&items)
        .map_err(|err| AppError::Internal(format!("序列化逾期待办失败: {err}")))?;
    Ok(json!({
        "now": now_ms,
        "total": total,
        "items": items_value,
    }))
}

fn schedule_detail_map(
    db: &Database,
    kind: Option<ScheduleKind>,
) -> AppResult<HashMap<String, String>> {
    let records = service::list_schedules(db, kind, None)?;
    Ok(records
        .into_iter()
        .map(|record| (record.id, record.detail))
        .collect())
}

fn proactive_schedule_item(
    occurrence: &ScheduleOccurrence,
    detail: String,
) -> ProactiveScheduleItem {
    ProactiveScheduleItem {
        occurrence_id: occurrence.occurrence_id.clone(),
        schedule_id: occurrence.schedule_id.clone(),
        kind: occurrence.kind.as_str().to_string(),
        title: occurrence.title.clone(),
        detail,
        start_at: occurrence.start_at,
        end_at: occurrence.end_at,
        status: occurrence.status.as_str().to_string(),
        subtasks_total: occurrence.subtasks_total,
        subtasks_done: occurrence.subtasks_done,
        is_recurring: occurrence.is_recurring,
    }
}

fn schedule_home_service() -> ProactiveServiceRegistration {
    ProactiveServiceRegistration {
        id: SCHEDULE_PROACTIVE_SERVICE_ID.to_string(),
        plugin_id: BUILTIN_SCHEDULE_PLUGIN_ID.to_string(),
        name: "日程主动服务".to_string(),
        description: "在合适的时机把今天、明天和即将开始的事件整理到首页。".to_string(),
        data: vec![
            DataRequirement {
                key: "today".to_string(),
                provider: PROVIDER_SCHEDULE_OCCURRENCES.to_string(),
                params: json!({ "day": "today" }),
            },
            DataRequirement {
                key: "tomorrow".to_string(),
                provider: PROVIDER_SCHEDULE_OCCURRENCES.to_string(),
                params: json!({ "day": "tomorrow" }),
            },
            DataRequirement {
                key: "next".to_string(),
                provider: PROVIDER_SCHEDULE_NEXT.to_string(),
                params: json!({}),
            },
            DataRequirement {
                key: "overdue".to_string(),
                provider: PROVIDER_SCHEDULE_OVERDUE.to_string(),
                params: json!({ "limit": 5 }),
            },
        ],
        rules: vec![
            ProactiveRule {
                id: "today_first_open".to_string(),
                when: ProactiveCondition::AppOpenDayHasItems {
                    data_key: "today".to_string(),
                    day_part: None,
                    first_open_only: Some(true),
                },
                widgets: vec![WidgetActivation {
                    key: "today_day".to_string(),
                    widget_type: "schedule_day".to_string(),
                    size: WidgetSize::TwoByOne,
                    priority: 30,
                    props: json!({
                        "dayLabel": "今天",
                        "date": { "$ref": "today.date" },
                        "occurrences": { "$ref": "today.occurrences" },
                    }),
                }],
            },
            ProactiveRule {
                id: "tomorrow_evening_open".to_string(),
                when: ProactiveCondition::AppOpenDayHasItems {
                    data_key: "tomorrow".to_string(),
                    day_part: Some(DayPart {
                        from: "18:00".to_string(),
                        to: "24:00".to_string(),
                    }),
                    first_open_only: None,
                },
                widgets: vec![WidgetActivation {
                    key: "tomorrow_day".to_string(),
                    widget_type: "schedule_day".to_string(),
                    size: WidgetSize::TwoByOne,
                    priority: 20,
                    props: json!({
                        "dayLabel": "明天",
                        "date": { "$ref": "tomorrow.date" },
                        "occurrences": { "$ref": "tomorrow.occurrences" },
                    }),
                }],
            },
            ProactiveRule {
                id: "upcoming_event_in_gap".to_string(),
                when: ProactiveCondition::OngoingOrUpcomingEvent {
                    data_key: "next".to_string(),
                    next_kind: "event".to_string(),
                    max_lead_minutes: 60,
                },
                widgets: vec![WidgetActivation {
                    key: "next_event".to_string(),
                    widget_type: "schedule_event".to_string(),
                    size: WidgetSize::OneByOne,
                    priority: 40,
                    props: json!({
                        "event": { "$ref": "next.focusEvent" },
                        "now": { "$ref": "next.now" },
                    }),
                }],
            },
            ProactiveRule {
                id: "reminder_due_soon".to_string(),
                when: ProactiveCondition::ItemWithinWindow {
                    data_key: "next".to_string(),
                    item_field: "focusReminder".to_string(),
                    time_field: "startAt".to_string(),
                    before_minutes: 30,
                    after_minutes: Some(15),
                    day_part: None,
                    first_open_only: None,
                },
                widgets: vec![WidgetActivation {
                    key: "reminder_due".to_string(),
                    widget_type: "schedule_reminder".to_string(),
                    size: WidgetSize::OneByOne,
                    priority: 45,
                    props: json!({
                        "now": { "$ref": "next.now" },
                        "reminder": { "$ref": "next.focusReminder" },
                    }),
                }],
            },
            ProactiveRule {
                id: "todo_due_soon".to_string(),
                when: ProactiveCondition::ItemWithinWindow {
                    data_key: "next".to_string(),
                    item_field: "focusDueTodo".to_string(),
                    time_field: "endAt".to_string(),
                    before_minutes: 120,
                    after_minutes: None,
                    day_part: None,
                    first_open_only: None,
                },
                widgets: vec![WidgetActivation {
                    key: "deadline_soon".to_string(),
                    widget_type: "schedule_deadline".to_string(),
                    size: WidgetSize::OneByOne,
                    priority: 38,
                    props: json!({
                        "now": { "$ref": "next.now" },
                        "todo": { "$ref": "next.focusDueTodo" },
                    }),
                }],
            },
            ProactiveRule {
                id: "overdue_todos_present".to_string(),
                when: ProactiveCondition::CountAtLeast {
                    data_key: "overdue".to_string(),
                    path: Some("total".to_string()),
                    min: 1,
                    day_part: None,
                    first_open_only: None,
                },
                widgets: vec![WidgetActivation {
                    key: "overdue_todos".to_string(),
                    widget_type: "schedule_overdue".to_string(),
                    size: WidgetSize::TwoByOne,
                    priority: 35,
                    props: json!({
                        "now": { "$ref": "overdue.now" },
                        "total": { "$ref": "overdue.total" },
                        "items": { "$ref": "overdue.items" },
                    }),
                }],
            },
        ],
    }
}

// ---------------------------------------------------------------------------
// builtin-ui（系统插件，常开）
// ---------------------------------------------------------------------------

pub const BUILTIN_UI_PLUGIN_ID: &str = "builtin-ui";

pub struct UiPlugin;

impl BuiltinPlugin for UiPlugin {
    fn manifest(&self) -> PluginManifest {
        PluginManifest {
            id: BUILTIN_UI_PLUGIN_ID.to_string(),
            name: "内置交互工具".to_string(),
            description: "向对话流发送正文气泡与功能卡片，是聊天流程必需的系统插件。".to_string(),
            version: "1.0.0".to_string(),
            source: PluginSource::Builtin,
            builtin_provider: None,
        }
    }

    fn internal_tools(&self) -> Vec<InternalToolSpec> {
        ui_tool::tool_definitions()
            .into_iter()
            .map(|definition| InternalToolSpec {
                tool_name: definition.tool_name,
                description: definition.description,
                parameters: definition.parameters,
            })
            .collect()
    }

    fn call_internal_tool<'a>(
        &'a self,
        _ctx: &'a PluginInvokeContext<'a>,
        tool_name: &'a str,
        arguments: &'a Value,
    ) -> BoxFuture<'a, AppResult<InternalToolOutput>> {
        let tool_name = tool_name.to_string();
        let arguments = arguments.clone();
        Box::pin(async move {
            let (content, block) =
                ui_tool::execute(&tool_name, &arguments, crate::session::now_millis())
                    .map_err(AppError::InvalidInput)?;
            Ok(InternalToolOutput {
                content,
                blocks: vec![block],
            })
        })
    }

    fn is_system(&self) -> bool {
        true
    }

    fn auto_approve_internal_tools(&self, _tool_name: &str) -> bool {
        true
    }
}


pub struct TimePlugin;

impl BuiltinPlugin for TimePlugin {
    fn manifest(&self) -> PluginManifest {
        PluginManifest {
            id: "builtin-time".to_string(),
            name: "当前时间".to_string(),
            description: "查询当前本地日期与时间，属于聊天流程常开的内置工具。".to_string(),
            version: "1.0.0".to_string(),
            source: PluginSource::Builtin,
            builtin_provider: None,
        }
    }

    fn internal_tools(&self) -> Vec<InternalToolSpec> {
        crate::tools::builtin::time::tool_definitions()
            .into_iter()
            .map(|definition| InternalToolSpec {
                tool_name: definition.tool_name,
                description: definition.description,
                parameters: definition.parameters,
            })
            .collect()
    }

    fn call_internal_tool<'a>(
        &'a self,
        ctx: &'a PluginInvokeContext<'a>,
        tool_name: &'a str,
        arguments: &'a Value,
    ) -> BoxFuture<'a, AppResult<InternalToolOutput>> {
        let result = crate::tools::builtin::time::execute(tool_name, arguments, ctx.now_ms);
        Box::pin(async move {
            let content = result.map_err(AppError::InvalidInput)?;
            Ok(InternalToolOutput::text(content))
        })
    }

    fn is_system(&self) -> bool {
        true
    }

    fn auto_approve_internal_tools(&self, _tool_name: &str) -> bool {
        true
    }
}

pub struct ToolSearchPlugin;

impl BuiltinPlugin for ToolSearchPlugin {
    fn manifest(&self) -> PluginManifest {
        PluginManifest {
            id: "builtin-tool_search".to_string(),
            name: "按需工具检索".to_string(),
            description: "在存在按需工具时检索并加载其完整参数定义。".to_string(),
            version: "1.0.0".to_string(),
            source: PluginSource::Builtin,
            builtin_provider: None,
        }
    }

    fn internal_tools(&self) -> Vec<InternalToolSpec> {
        crate::tools::builtin::tool_search::tool_definitions()
            .into_iter()
            .map(|definition| InternalToolSpec {
                tool_name: definition.tool_name,
                description: definition.description,
                parameters: definition.parameters,
            })
            .collect()
    }

    fn call_internal_tool<'a>(
        &'a self,
        ctx: &'a PluginInvokeContext<'a>,
        _tool_name: &'a str,
        arguments: &'a Value,
    ) -> BoxFuture<'a, AppResult<InternalToolOutput>> {
        Box::pin(async move {
            // 工具检索会修改工具表，常规聊天由 dispatch 负责；宿主接口保留显式报错以避免歧义。
            let _ = ctx;
            let _ = arguments;
            Err(AppError::InvalidInput("工具检索请通过聊天工具分派调用".into()))
        })
    }

    fn is_system(&self) -> bool {
        true
    }

    fn auto_approve_internal_tools(&self, _tool_name: &str) -> bool {
        true
    }
}

/// 启动装配的内置插件全集（6 个内置工具集，与 `plugins` 总表内置条目一一对应）。
pub fn builtin_plugins() -> Vec<Box<dyn BuiltinPlugin>> {
    vec![
        Box::new(EchoPlugin),
        Box::new(MemoryPlugin),
        Box::new(SchedulePlugin),
        Box::new(UiPlugin),
        Box::new(TimePlugin),
        Box::new(ToolSearchPlugin),
    ]
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::schedule::TodoStatus;

    #[test]
    fn builtin_manifests_match_legacy_identities() {
        let plugins = builtin_plugins();
        let manifests: Vec<PluginManifest> = plugins.iter().map(|plugin| plugin.manifest()).collect();
        let ids: Vec<&str> = manifests.iter().map(|m| m.id.as_str()).collect();
        assert_eq!(
            ids,
            [
                "builtin-echo",
                "builtin-memory",
                "builtin-schedule",
                "builtin-ui",
                "builtin-time",
                "builtin-tool_search"
            ]
        );
        let providers: Vec<Option<&str>> = manifests
            .iter()
            .map(|m| m.builtin_provider.as_deref())
            .collect();
        assert_eq!(
            providers,
            [Some("echo"), Some("memory"), Some("schedule"), None, None, None]
        );
        let echo = &plugins[0];
        assert!(!echo.default_enabled());
        assert!(plugins[1].default_enabled());
        assert!(plugins[2].default_enabled());
        let ui = plugins
            .iter()
            .find(|plugin| plugin.manifest().id == "builtin-ui")
            .expect("应包含 builtin-ui");
        assert!(ui.is_system());
        assert!(ui.auto_approve_internal_tools("show_cards"));
        assert!(ui.auto_approve_internal_tools("send_message_to_user"));
    }

    #[test]
    fn builtin_tool_counts_match_legacy_catalog() {
        let plugins = builtin_plugins();
        let count = |id: &str| {
            plugins
                .iter()
                .find(|plugin| plugin.manifest().id == id)
                .map(|plugin| plugin.internal_tools().len())
                .unwrap_or(0)
        };
        assert_eq!(count("builtin-echo"), 1);
        assert_eq!(count("builtin-memory"), 6);
        assert_eq!(count("builtin-schedule"), 6);
        assert_eq!(count("builtin-ui"), 2);
    }

    #[test]
    fn ui_tool_specs_keep_exact_legacy_names_and_parameters() {
        let ui = UiPlugin;
        let specs = ui.internal_tools();
        let legacy = ui_tool::tool_definitions();
        assert_eq!(specs.len(), legacy.len());
        for (spec, old) in specs.iter().zip(legacy.iter()) {
            assert_eq!(spec.tool_name, old.tool_name);
            assert_eq!(spec.description, old.description);
            assert_eq!(spec.parameters, old.parameters);
        }
    }

    fn fixture() -> Database {
        let db = Database::open_in_memory().expect("内存库打开失败");
        db.with_conn(|conn| crate::store::migration::run_migrations(conn))
            .expect("迁移失败");
        db
    }

    fn local_ms(year: i32, month: u32, day: u32, hour: u32, minute: u32) -> i64 {
        let date = chrono::NaiveDate::from_ymd_opt(year, month, day).expect("日期合法");
        let time = chrono::NaiveTime::from_hms_opt(hour, minute, 0).expect("时刻合法");
        crate::schedule::repeat::local_naive_to_millis(date.and_time(time))
    }

    fn add_event(db: &Database, title: &str, start_at: i64, end_at: i64, detail: &str) -> String {
        let record = service::create_schedule(
            db,
            &crate::schedule::ScheduleInput {
                kind: crate::schedule::ScheduleKind::Event,
                title: title.to_string(),
                detail: detail.to_string(),
                start_at: Some(start_at),
                end_at: Some(end_at),
                trigger: None,
                repeat_rule: None,
                reminder_methods: Vec::new(),
                subtasks: Vec::new(),
                extra_reminder: None,
            },
        )
        .expect("新增事件应成功");
        record.id
    }

    fn add_todo(db: &Database, title: &str, start_at: i64, end_at: Option<i64>) -> String {
        let record = service::create_schedule(
            db,
            &crate::schedule::ScheduleInput {
                kind: crate::schedule::ScheduleKind::Todo,
                title: title.to_string(),
                detail: "todo detail".to_string(),
                start_at: Some(start_at),
                end_at,
                trigger: None,
                repeat_rule: None,
                reminder_methods: Vec::new(),
                subtasks: Vec::new(),
                extra_reminder: None,
            },
        )
        .expect("新增待办应成功");
        record.id
    }

    fn add_reminder(db: &Database, title: &str, date: &str, time: &str) -> String {
        let record = service::create_schedule(
            db,
            &crate::schedule::ScheduleInput {
                kind: crate::schedule::ScheduleKind::Reminder,
                title: title.to_string(),
                detail: "reminder detail".to_string(),
                start_at: None,
                end_at: None,
                trigger: Some(crate::schedule::TriggerSpec {
                    date_kind: crate::schedule::TriggerDateKind::Absolute,
                    date_value: date.to_string(),
                    time_of_day: time.to_string(),
                }),
                repeat_rule: None,
                reminder_methods: Vec::new(),
                subtasks: Vec::new(),
                extra_reminder: None,
            },
        )
        .expect("新增提醒应成功");
        record.id
    }

    #[test]
    fn schedule_plugin_declares_providers_and_proactive_service() {
        let plugin = SchedulePlugin;
        assert_eq!(
            plugin.data_providers(),
            vec!["schedule.occurrences", "schedule.next", "schedule.overdue"]
        );
        let services = plugin.proactive_services();
        assert_eq!(services.len(), 1);
        assert_eq!(services[0].id, "builtin-schedule.home");
        assert_eq!(services[0].plugin_id, "builtin-schedule");
        assert_eq!(services[0].data.len(), 4);
        assert_eq!(services[0].rules.len(), 6);
    }

    #[test]
    fn occurrences_provider_filters_done_todos_and_uses_local_day_bounds() {
        let db = fixture();
        let now = local_ms(2027, 5, 10, 10, 0);
        // 昨日 23:00 至今日 00:00 的事件：恰好在日界结束，不属于今天。
        add_event(
            &db,
            "昨日结束事件",
            local_ms(2027, 5, 9, 23, 0),
            local_ms(2027, 5, 10, 0, 0),
            "prev day",
        );
        // 今日事件（带详情）。
        add_event(
            &db,
            "今日会议",
            local_ms(2027, 5, 10, 9, 0),
            local_ms(2027, 5, 10, 10, 30),
            "会议室 A",
        );
        // 今天提醒。
        add_reminder(&db, "吃药", "2027-05-10", "15:00:00");
        // 今天未完成待办与已完成待办。
        let open_todo = add_todo(&db, "未完成待办", local_ms(2027, 5, 10, 0, 0), Some(local_ms(2027, 5, 10, 18, 0)));
        let done_todo = add_todo(&db, "已完成待办", local_ms(2027, 5, 10, 0, 0), Some(local_ms(2027, 5, 10, 18, 0)));
        service::set_schedule_status(&db, &done_todo, TodoStatus::Done, None).expect("标记完成失败");
        // 明日 00:00 事件：严格半开日界下不属于今天。
        add_event(
            &db,
            "明日零点事件",
            local_ms(2027, 5, 11, 0, 0),
            local_ms(2027, 5, 11, 1, 0),
            "boundary",
        );
        // 明天也有一个事件验证切换日期。
        add_event(
            &db,
            "明日会议",
            local_ms(2027, 5, 11, 14, 0),
            local_ms(2027, 5, 11, 15, 0),
            "tomorrow detail",
        );

        let today = schedule_occurrences_payload(&db, &json!({"day": "today"}), now)
            .expect("今日数据应成功");
        assert_eq!(today["date"], "2027-05-10");
        let today_items = today["occurrences"].as_array().expect("应有 occurrences");
        let titles: Vec<&str> = today_items
            .iter()
            .map(|item| item["title"].as_str().unwrap())
            .collect();
        assert!(titles.contains(&"今日会议"));
        assert!(titles.contains(&"吃药"));
        assert!(titles.contains(&"未完成待办"));
        assert!(!titles.contains(&"已完成待办"), "已完成待办应被过滤");
        assert!(!titles.contains(&"昨日结束事件"), "昨日 00:00 前结束的事件不属于今天");
        assert!(!titles.contains(&"明日零点事件"), "明日 00:00 不属于今天");
        assert!(today_items.iter().all(|item| {
            !(item["kind"] == "todo" && item["status"] == "done")
        }));
        let meeting = today_items
            .iter()
            .find(|item| item["title"] == "今日会议")
            .expect("应有今日会议");
        assert_eq!(meeting["detail"], "会议室 A");
        assert!(
            !meeting["scheduleId"].as_str().expect("scheduleId 应为字符串").is_empty()
        );
        assert!(
            meeting["occurrenceId"]
                .as_str()
                .expect("occurrenceId 应为字符串")
                .contains(':')
        );
        let open = today_items
            .iter()
            .find(|item| item["title"] == "未完成待办")
            .expect("应有未完成待办");
        assert_eq!(open["status"], "open");
        assert_eq!(open["detail"], "todo detail");
        assert!(!open_todo.is_empty());

        let tomorrow = schedule_occurrences_payload(&db, &json!({"day": "tomorrow"}), now)
            .expect("明日数据应成功");
        assert_eq!(tomorrow["date"], "2027-05-11");
        let tomorrow_titles: Vec<&str> = tomorrow["occurrences"]
            .as_array()
            .unwrap()
            .iter()
            .map(|item| item["title"].as_str().unwrap())
            .collect();
        assert_eq!(tomorrow_titles, vec!["明日零点事件", "明日会议"]);
        let boundary = &tomorrow["occurrences"].as_array().unwrap()[0];
        assert_eq!(boundary["detail"], "boundary");

        // 非法参数返回 InvalidInput。
        assert!(matches!(
            schedule_occurrences_payload(&db, &json!({}), now),
            Err(AppError::InvalidInput(_))
        ));
        assert!(matches!(
            schedule_occurrences_payload(&db, &json!({"day": "yesterday"}), now),
            Err(AppError::InvalidInput(_))
        ));
    }

    #[test]
    fn occurrences_provider_reuses_recurring_expansion() {
        let db = fixture();
        let now = local_ms(2027, 5, 10, 10, 0);
        let start = local_ms(2027, 5, 9, 9, 0);
        let end = local_ms(2027, 5, 9, 10, 0);
        service::create_schedule(
            &db,
            &crate::schedule::ScheduleInput {
                kind: crate::schedule::ScheduleKind::Event,
                title: "每日站会".to_string(),
                detail: String::new(),
                start_at: Some(start),
                end_at: Some(end),
                trigger: None,
                repeat_rule: Some(crate::schedule::RepeatRule {
                    kind: crate::schedule::RepeatKind::Daily,
                    unit: None,
                    interval: None,
                    end: crate::schedule::RepeatEnd::Count { count: 4 },
                }),
                reminder_methods: Vec::new(),
                subtasks: Vec::new(),
                extra_reminder: None,
            },
        )
        .expect("新增重复事件失败");

        let today = schedule_occurrences_payload(&db, &json!({"day": "today"}), now).unwrap();
        let today_titles: Vec<&str> = today["occurrences"]
            .as_array()
            .unwrap()
            .iter()
            .map(|item| item["title"].as_str().unwrap())
            .collect();
        assert_eq!(today_titles, vec!["每日站会"]);
        let tomorrow = schedule_occurrences_payload(&db, &json!({"day": "tomorrow"}), now).unwrap();
        assert_eq!(tomorrow["occurrences"].as_array().unwrap().len(), 1);
    }

    #[test]
    fn next_provider_only_considers_events_and_distinguishes_inside_and_next() {
        let db = fixture();
        let now = local_ms(2027, 5, 10, 10, 0);
        // 待办/提醒不参与 next 判定。
        add_todo(&db, "近期待办", now + 5 * 60_000, Some(now + 30 * 60_000));
        add_reminder(&db, "近期提醒", "2027-05-10", "10:05:00");

        let none = schedule_next_payload(&db, now).expect("无事件时应成功");
        assert_eq!(none["now"], now);
        assert_eq!(none["insideEvent"], false);
        assert!(none["nextEvent"].is_null());
        assert_eq!(none["focusReminder"]["title"], "近期提醒");
        assert_eq!(none["focusReminder"]["isRecurring"], false);
        assert_eq!(none["focusDueTodo"]["title"], "近期待办");
        assert_eq!(none["focusDueTodo"]["endAt"], now + 30 * 60_000);
        assert_eq!(none["focusDueTodo"]["isRecurring"], false);

        // 进行中事件 + 下一个更晚事件。
        add_event(
            &db,
            "进行中会议",
            local_ms(2027, 5, 10, 9, 0),
            local_ms(2027, 5, 10, 10, 30),
            "inside detail",
        );
        add_event(
            &db,
            "下一场会议",
            local_ms(2027, 5, 10, 11, 0),
            local_ms(2027, 5, 10, 12, 0),
            "next detail",
        );
        let inside = schedule_next_payload(&db, now).expect("进行中应成功");
        assert_eq!(inside["insideEvent"], true);
        assert_eq!(inside["currentEvent"]["title"], "进行中会议");
        assert_eq!(inside["currentEvent"]["detail"], "inside detail");
        assert_eq!(inside["nextEvent"]["title"], "下一场会议");
        assert_eq!(inside["nextEvent"]["kind"], "event");
        assert_eq!(inside["nextEvent"]["detail"], "next detail");
        assert_eq!(inside["focusEvent"]["title"], "进行中会议");

        // 事件开始时刻即进入 insideEvent（start <= now < end），focusEvent 切到刚开始的事件。
        let at_start = local_ms(2027, 5, 10, 11, 0);
        let at_start_payload = schedule_next_payload(&db, at_start).expect("开始时刻应成功");
        assert_eq!(at_start_payload["insideEvent"], true);
        assert_eq!(at_start_payload["currentEvent"]["title"], "下一场会议");
        assert_eq!(at_start_payload["focusEvent"]["title"], "下一场会议");
        assert!(at_start_payload["nextEvent"].is_null());

        // 事件结束后：inside=false，currentEvent/focusEvent/nextEvent 均为 null（该窗口无后续事件）。
        let after = local_ms(2027, 5, 10, 12, 0);
        let after_payload = schedule_next_payload(&db, after).expect("结束后应成功");
        assert_eq!(after_payload["insideEvent"], false);
        assert!(after_payload["currentEvent"].is_null());
        assert!(after_payload["nextEvent"].is_null());
        assert!(after_payload["focusEvent"].is_null());

        // 不在事件中且存在下一场事件：focusEvent 回落到 nextEvent。
        let gap_time = local_ms(2027, 5, 10, 10, 45);
        let gap_payload = schedule_next_payload(&db, gap_time).expect("空档时刻应成功");
        assert_eq!(gap_payload["insideEvent"], false);
        assert!(gap_payload["currentEvent"].is_null());
        assert_eq!(gap_payload["nextEvent"]["title"], "下一场会议");
        assert_eq!(gap_payload["focusEvent"]["title"], "下一场会议");
    }

    #[test]
    fn next_provider_prefers_recent_reminder_within_grace_then_falls_back_to_future() {
        let db = fixture();
        let now = local_ms(2027, 5, 10, 10, 0);
        add_reminder(&db, "刚过提醒", "2027-05-10", "09:50:00");
        add_reminder(&db, "稍后提醒", "2027-05-10", "10:20:00");

        let recent = schedule_next_payload(&db, now).expect("应成功");
        assert_eq!(recent["focusReminder"]["title"], "刚过提醒");

        // 距离过去提醒超过 15 分钟宽限：回落到未来最近一条。
        let at = local_ms(2027, 5, 10, 10, 6);
        let fallback = schedule_next_payload(&db, at).expect("应成功");
        assert_eq!(fallback["focusReminder"]["title"], "稍后提醒");

        // 未来提醒进入 15 分钟宽限后，即使已过点仍作为 focusReminder。
        let after = local_ms(2027, 5, 10, 10, 25);
        let overdue_grace = schedule_next_payload(&db, after).expect("应成功");
        assert_eq!(overdue_grace["focusReminder"]["title"], "稍后提醒");
    }

    #[test]
    fn next_provider_focus_due_todo_chooses_earliest_open_deadline() {
        let db = fixture();
        let now = local_ms(2027, 5, 10, 10, 0);
        add_todo(&db, "一小时后", now, Some(now + 60 * 60_000));
        add_todo(&db, "半小时后", now, Some(now + 30 * 60_000));
        let done_id = add_todo(&db, "已完成", now, Some(now + 10 * 60_000));
        service::set_schedule_status(&db, &done_id, TodoStatus::Done, None).expect("完成失败");
        add_todo(&db, "无截止", now, None);

        let payload = schedule_next_payload(&db, now).expect("应成功");
        assert_eq!(payload["focusDueTodo"]["title"], "半小时后");
        assert_eq!(payload["focusDueTodo"]["endAt"], now + 30 * 60_000);
    }

    #[test]
    fn overdue_provider_only_returns_non_recurring_open_todos_sorted_recent_first() {
        let db = fixture();
        let now = local_ms(2027, 5, 10, 10, 0);
        add_todo(&db, "较早逾期", now - 3 * 60 * 60_000, Some(now - 2 * 60 * 60_000));
        add_todo(&db, "最近逾期", now - 60 * 60_000, Some(now - 30 * 60_000));
        add_todo(&db, "未来待办", now, Some(now + 30 * 60_000));
        let done_id = add_todo(&db, "已完成逾期", now - 60 * 60_000, Some(now - 30 * 60_000));
        service::set_schedule_status(&db, &done_id, TodoStatus::Done, None).expect("完成失败");
        // 重复待办即使逾期也不进入逾期待办卡。
        service::create_schedule(
            &db,
            &crate::schedule::ScheduleInput {
                kind: crate::schedule::ScheduleKind::Todo,
                title: "每日重复逾期".to_string(),
                detail: String::new(),
                start_at: Some(now - 2 * 86_400_000),
                end_at: Some(now - 2 * 86_400_000 + 60 * 60_000),
                trigger: None,
                repeat_rule: Some(crate::schedule::RepeatRule {
                    kind: crate::schedule::RepeatKind::Daily,
                    unit: None,
                    interval: None,
                    end: crate::schedule::RepeatEnd::Never,
                }),
                reminder_methods: Vec::new(),
                subtasks: Vec::new(),
                extra_reminder: None,
            },
        )
        .expect("新增重复待办失败");

        let payload = schedule_overdue_payload(&db, &json!({ "limit": 5 }), now).expect("应成功");
        assert_eq!(payload["total"], 2);
        let items = payload["items"].as_array().expect("items 应为数组");
        let titles: Vec<&str> = items.iter().map(|item| item["title"].as_str().unwrap()).collect();
        assert_eq!(titles, vec!["最近逾期", "较早逾期"]);
        assert_eq!(items[0]["status"], "overdue");
        assert_eq!(items[0]["isRecurring"], false);
        assert_eq!(items[0]["endAt"], now - 30 * 60_000);
        assert_eq!(items[0]["detail"], "todo detail");

        // limit 截断不改变 total。
        let limited = schedule_overdue_payload(&db, &json!({ "limit": 1 }), now).expect("应成功");
        assert_eq!(limited["total"], 2);
        assert_eq!(limited["items"].as_array().unwrap().len(), 1);
        assert_eq!(limited["items"][0]["title"], "最近逾期");
    }
}

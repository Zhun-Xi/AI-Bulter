//! 内置日程 MCP 工具：进程内执行，复用 `schedule::service` 的业务逻辑。
//!
//! 工具目录与参数 Schema 由本模块提供，供工具注册表与 MCP 管理器读取；
//! 实际执行入口是 Agent 工具执行器，不建立真实 MCP 连接。

use serde_json::{Map, Value, json};

use crate::error::AppError;
use crate::mcp::config::McpToolInfo;
use crate::schedule::service;
use crate::schedule::{
    format_local_datetime_string, parse_local_datetime_string, today_local_date, ScheduleInput,
    ScheduleKind, TodoStatus,
};
use crate::store::db::Database;


pub const TOOL_SEARCH_SCHEDULES: &str = "search_schedules";
pub const TOOL_LIST_SCHEDULE_OCCURRENCES: &str = "list_schedule_occurrences";
pub const TOOL_ADD_SCHEDULE: &str = "add_schedule";
pub const TOOL_UPDATE_SCHEDULE: &str = "update_schedule";
pub const TOOL_SET_SCHEDULE_STATUS: &str = "set_schedule_status";
pub const TOOL_DELETE_SCHEDULE: &str = "delete_schedule";

const DEFAULT_SEARCH_LIMIT: usize = 5;
const MAX_SEARCH_LIMIT: usize = 20;
const DEFAULT_OCCURRENCE_LIMIT: usize = 100;
const MAX_OCCURRENCE_LIMIT: usize = 500;

/// 六个日程工具的目录信息：顺序稳定，供注册表与设置页展示。
pub fn tool_infos() -> Vec<McpToolInfo> {
    vec![
        McpToolInfo {
            name: TOOL_SEARCH_SCHEDULES.to_string(),
            description: "按关键词模糊检索日程（标题/详情），用于回答「有没有安排某事」\
或在建日程前查重。返回结果可能为空。"
                .to_string(),
            parameters: json!({
                "type": "object",
                "properties": {
                    "query": {
                        "type": "string",
                        "description": "检索关键词，匹配标题或详情"
                    },
                    "limit": {
                        "type": "integer",
                        "minimum": 1,
                        "maximum": 20,
                        "default": 5,
                        "description": "返回条数，默认 5"
                    }
                },
                "required": ["query"],
                "additionalProperties": false
            }),
        },
        McpToolInfo {
            name: TOOL_LIST_SCHEDULE_OCCURRENCES.to_string(),
            description: "展开某时间段内的日程 occurrences：重复日程按规则动态展开为一次次具体安排。\
回答「这周有什么安排」「明天要做什么」时调用。\
from/to 用本地时间字符串，格式 'YYYY-MM-DD HH:MM'（精确到分，不要带秒），如 '2026-12-01 00:00'；\
只写日期 'YYYY-MM-DD' 表示当天 00:00。"
                .to_string(),
            parameters: json!({
                "type": "object",
                "properties": {
                    "from": {
                        "type": "string",
                        "description": "窗口起点，本地时间 'YYYY-MM-DD HH:MM'（含），如 '2026-12-01 00:00'"
                    },
                    "to": {
                        "type": "string",
                        "description": "窗口终点，本地时间 'YYYY-MM-DD HH:MM'（含），如 '2026-12-07 23:59'；窗口最长 366 天"
                    },
                    "kind": {
                        "type": "string",
                        "enum": ["todo", "reminder", "event"],
                        "description": "限定日程类型：todo=待办 reminder=提醒 event=事件"
                    },
                    "limit": {
                        "type": "integer",
                        "minimum": 1,
                        "maximum": 500,
                        "default": 100,
                        "description": "返回条数上限，默认 100"
                    }
                },
                "required": ["from", "to"],
                "additionalProperties": false
            }),
        },
        McpInfo::add(),
        McpInfo::update(),
        McpInfo::set_status(),
        McpInfo::delete(),
    ]
}

/// 各写工具的参数 Schema 组装，避免 tool_infos 过长难以阅读。
struct McpInfo;

impl McpInfo {
    fn add() -> McpToolInfo {
        McpToolInfo {
            name: TOOL_ADD_SCHEDULE.to_string(),
            description: "新建一条日程。三类日程字段不同：\
todo=待办（时间窗口，startAt 缺省为创建时刻，endAt 缺省为无限截止；只有设置 endAt 才支持 repeatRule）；\
reminder=提醒（必须传 trigger 触发时间；startAt/endAt 不用）；\
event=事件（startAt/endAt 必填，可跨天）。\
startAt/endAt 一律用本地时间字符串 'YYYY-MM-DD HH:MM'（精确到分，不要带秒），如 '2026-12-01 15:30'；\
禁止使用毫秒时间戳。相对表达请先按系统提示里的当前本地日期换算出具体日期。\
重复规则受约束：待办/事件的持续时间不能超过重复间隔（如每天重复则时长≤1天）；\
提醒的绝对触发时间不支持重复；周几触发仅支持每周或 7 的倍数天；几号触发仅按月；几月几号触发仅按年。\
subtasks 可带子任务；extraReminder 可为待办/事件内联一个附加提醒（待办在其截止前、事件在其开始前触发）。判别「要做某件事的时刻」属于哪种：- 用户说的是「到点提醒我」（如「上午十点提醒我交材料」）→ 用 reminder（trigger 指定日期段+时刻）；- 用户说的是「这件事最晚什么时候做完」（如「下午五点前提交报告」）→ 用 todo，把该时刻放 endAt（截止），startAt 留空或放合理起点；- 用户说的是「这个时间段我在做某事」（如「九点到十一点开会」）→ 用 event，startAt/endAt 都给。不要把「只在某个时刻发生一次的事」写成 startAt=创建时刻 + endAt=该时刻的待办——那会渲染成一条超长时间条。"
                .to_string(),
            parameters: schedule_input_schema(true),
        }
    }

    fn update() -> McpToolInfo {
        McpToolInfo {
            name: TOOL_UPDATE_SCHEDULE.to_string(),
            description: "整体更新一条日程（全量替换，不是局部 patch）：先用 search_schedules \
查到当前值，再同时提交 id、kind、title 以及所有要保留的可选字段——\
未提交的可选字段（startAt/endAt/trigger/repeatRule/detail/subtasks/reminderMethods/extraReminder）\
会被清空或重置为缺省值；附件保留；\
修改起点、重复规则或类型会清空重复待办的按次完成状态，改这些前先提醒用户。\
改日程前先告诉用户准备改什么。"
                .to_string(),
            parameters: schedule_input_schema(false),
        }
    }

    fn set_status() -> McpToolInfo {
        McpToolInfo {
            name: TOOL_SET_SCHEDULE_STATUS.to_string(),
            description: "切换待办完成状态。重复待办必须同时传 occurrenceStartAt \
（某一次展开结果的 startAt，本地时间字符串 'YYYY-MM-DD HH:MM'）来标记那一次完成；\
普通待办直接传 id 与 status。"
                .to_string(),
            parameters: json!({
                "type": "object",
                "properties": {
                    "id": { "type": "string", "description": "日程 id" },
                    "status": {
                        "type": "string",
                        "enum": ["open", "done"],
                        "description": "open=未完成 done=已完成"
                    },
                    "occurrenceStartAt": {
                        "type": "string",
                        "description": "重复待办的某一次开始时间，本地 'YYYY-MM-DD HH:MM'（原样复制展开结果里的 startAt）；普通待办不传"
                    }
                },
                "required": ["id", "status"],
                "additionalProperties": false
            }),
        }
    }

    fn delete() -> McpToolInfo {
        McpToolInfo {
            name: TOOL_DELETE_SCHEDULE.to_string(),
            description: "删除一条日程（删除会触发审批）；调用前先用自然语言告诉用户准备删除哪条日程。"
                .to_string(),
            parameters: json!({
                "type": "object",
                "properties": {
                    "id": { "type": "string", "description": "日程 id" }
                },
                "required": ["id"],
                "additionalProperties": false
            }),
        }
    }
}

/// 新建/更新共用的日程字段 Schema；无论新建还是更新，kind/title 都是必填，
/// 更新额外必填 id（整体更新语义，未提交字段会被清空）。
fn schedule_input_schema(for_create: bool) -> Value {
    let required = if for_create {
        vec![json!("kind"), json!("title")]
    } else {
        vec![json!("id"), json!("kind"), json!("title")]
    };
    json!({
        "type": "object",
        "properties": {
            "id": { "type": "string", "description": "日程 id（更新必填）" },
            "kind": {
                "type": "string",
                "enum": ["todo", "reminder", "event"],
                "description": "日程类型：todo=待办 reminder=提醒 event=事件"
            },
            "title": { "type": "string", "description": "标题" },
            "detail": { "type": "string", "description": "详情备注" },
            "startAt": {
                "type": "string",
                "description": "开始时间，本地 'YYYY-MM-DD HH:MM'（精确到分，禁带秒）；待办可缺省（=创建时刻），事件必填，提醒不传"
            },
            "endAt": {
                "type": "string",
                "description": "结束时间，本地 'YYYY-MM-DD HH:MM'（精确到分，禁带秒）；待办缺省=无截止，事件必填，提醒不传"
            },
            "trigger": {
                "type": "object",
                "description": "提醒触发时间（提醒必填）：日期段+时刻两段",
                "properties": {
                    "dateKind": {
                        "type": "string",
                        "enum": ["absolute", "every_day", "weekday", "day_of_month", "month_day"],
                        "description": "absolute=绝对日期 every_day=每天 weekday=周几 day_of_month=几号 month_day=几月几号"
                    },
                    "dateValue": {
                        "type": "string",
                        "description": "absolute: 'YYYY-MM-DD'；weekday: '1'-'7'（周一~周日），可逗号分隔多个如 '1,3,5' 表示每周一三五；day_of_month: '1'-'31'；month_day: 'MM-DD'；every_day: 留空"
                    },
                    "timeOfDay": { "type": "string", "description": "'HH:MM:SS'" }
                },
                "required": ["dateKind", "dateValue", "timeOfDay"],
                "additionalProperties": false
            },
            "repeatRule": {
                "type": "object",
                "description": "重复规则；不传表示单次",
                "properties": {
                    "kind": {
                        "type": "string",
                        "enum": ["daily", "weekly", "monthly", "custom"],
                        "description": "每天/每周/每月/自定义间隔"
                    },
                    "unit": {
                        "type": "string",
                        "enum": ["day", "week", "month"],
                        "description": "自定义间隔单位"
                    },
                    "interval": {
                        "type": "integer",
                        "minimum": 1,
                        "description": "自定义间隔数值，如每隔 7 天填 7"
                    },
                    "end": {
                        "type": "object",
                        "description": "结束条件",
                        "properties": {
                            "kind": {
                                "type": "string",
                                "enum": ["never", "count", "until"],
                                "description": "永不/重复次数/截止日期"
                            },
                            "count": { "type": "integer", "minimum": 1, "description": "kind=count 时必填" },
                            "date": { "type": "string", "description": "kind=until 时必填，'YYYY-MM-DD'" }
                        },
                        "required": ["kind"],
                        "additionalProperties": false
                    }
                },
                "required": ["kind", "end"],
                "additionalProperties": false
            },
            "reminderMethods": {
                "type": "array",
                "items": { "type": "string", "enum": ["alarm", "popup"] },
                "description": "提醒方式，可多选或不选；仅提醒类型使用"
            },
            "subtasks": {
                "type": "array",
                "description": "子任务列表（仅待办常用）",
                "items": {
                    "type": "object",
                    "properties": {
                        "id": { "type": "string", "description": "更新时可带上原有 id 保持稳定" },
                        "title": { "type": "string", "description": "子任务标题" },
                        "note": { "type": "string", "description": "子任务备注" },
                        "done": { "type": "boolean", "description": "是否已完成；不传时更新按 id 继承原值，新建默认 false" }
                    },
                    "required": ["title"],
                    "additionalProperties": false
                }
            },
            "extraReminder": {
                "type": "object",
                "description": "附加提醒（待办/事件内联）：待办在截止前触发、事件在开始前触发；\
重复日程的附加提醒只能用相对触发（周几等）",
                "properties": {
                    "trigger": {
                        "type": "object",
                        "description": "触发时间，结构同提醒 trigger",
                        "properties": {
                            "dateKind": {
                                "type": "string",
                                "enum": ["absolute", "every_day", "weekday", "day_of_month", "month_day"]
                            },
                            "dateValue": { "type": "string" },
                            "timeOfDay": { "type": "string" }
                        },
                        "required": ["dateKind", "dateValue", "timeOfDay"],
                        "additionalProperties": false
                    },
                    "methods": {
                        "type": "array",
                        "items": { "type": "string", "enum": ["alarm", "popup"] }
                    },
                    "repeatRule": {
                        "type": "object",
                        "description": "附加提醒自身的重复规则；不传表示单次",
                        "properties": {
                            "kind": { "type": "string", "enum": ["daily", "weekly", "monthly", "custom"] },
                            "unit": { "type": "string", "enum": ["day", "week", "month"] },
                            "interval": { "type": "integer", "minimum": 1 },
                            "end": {
                                "type": "object",
                                "properties": {
                                    "kind": { "type": "string", "enum": ["never", "count", "until"] },
                                    "count": { "type": "integer", "minimum": 1 },
                                    "date": { "type": "string" }
                                },
                                "required": ["kind"],
                                "additionalProperties": false
                            }
                        },
                        "required": ["kind", "end"],
                        "additionalProperties": false
                    }
                },
                "required": ["trigger"],
                "additionalProperties": false
            }
        },
        "required": required,
        "additionalProperties": false
    })
}

/// 执行日程工具。参数与业务错误都转成可读字符串，不 panic。
/// `data_dir` 用于删除日程时级联清理附件目录。
pub fn execute(
    db: &Database,
    data_dir: &std::path::Path,
    tool_name: &str,
    arguments: &Value,
) -> Result<String, String> {
    let object = arguments
        .as_object()
        .ok_or_else(|| "参数必须是 JSON 对象".to_string())?;

    let outcome = match tool_name {
        TOOL_SEARCH_SCHEDULES => execute_search_schedules(db, object),
        TOOL_LIST_SCHEDULE_OCCURRENCES => execute_list_occurrences(db, object),
        TOOL_ADD_SCHEDULE => execute_add_schedule(db, object),
        TOOL_UPDATE_SCHEDULE => execute_update_schedule(db, object),
        TOOL_SET_SCHEDULE_STATUS => execute_set_status(db, object),
        TOOL_DELETE_SCHEDULE => execute_delete_schedule(db, data_dir, object),
        other => Err(format!("未知的日程工具: {other}")),
    };
    outcome.and_then(to_json)
}

fn execute_search_schedules(db: &Database, object: &Map<String, Value>) -> Result<Value, String> {
    let query = required_string(object, "query")?;
    let limit = optional_limit(object, "limit", DEFAULT_SEARCH_LIMIT, 1, MAX_SEARCH_LIMIT)?;
    let records = service::search_schedules(db, &query, limit).map_err(err_to_string)?;

    let results: Vec<Value> = records
        .iter()
        .map(|record| {
            json!({
                "id": record.id,
                "kind": record.kind.as_str(),
                "title": record.title,
                "startAt": record.start_at.map(format_local_datetime_string),
                "endAt": record.end_at.map(format_local_datetime_string),
                "status": record.status.as_str(),
                "isRecurring": record.repeat_rule.is_some(),
                "updatedAt": format_local_datetime_string(record.updated_at),
            })
        })
        .collect();
    Ok(json!({ "results": results }))
}

fn execute_list_occurrences(db: &Database, object: &Map<String, Value>) -> Result<Value, String> {
    let today = today_local_date();
    let from_raw = required_string(object, "from")?;
    let to_raw = required_string(object, "to")?;
    let from = parse_local_datetime_string(&from_raw, today).map_err(err_to_string)?;
    let to = parse_local_datetime_string(&to_raw, today).map_err(err_to_string)?;
    let kind = match optional_string(object, "kind")? {
        Some(raw) => Some(ScheduleKind::from_db(&raw)
            .ok_or_else(|| format!("参数 kind 取值非法: {raw}"))?),
        None => None,
    };
    let limit = optional_limit(
        object,
        "limit",
        DEFAULT_OCCURRENCE_LIMIT,
        1,
        MAX_OCCURRENCE_LIMIT,
    )?;
    let mut occurrences = service::list_occurrences(db, from, to, kind).map_err(err_to_string)?;
    let total = occurrences.len();
    occurrences.truncate(limit);

    // 返回给模型的时间同样是本地字符串：模型可直接原样复用到后续调用。
    let items: Vec<Value> = occurrences
        .iter()
        .map(|occurrence| {
            json!({
                "occurrenceId": occurrence.occurrence_id,
                "scheduleId": occurrence.schedule_id,
                "kind": occurrence.kind.as_str(),
                "title": occurrence.title,
                "startAt": format_local_datetime_string(occurrence.start_at),
                "endAt": occurrence.end_at.map(format_local_datetime_string),
                "status": occurrence.status.as_str(),
                "subtasksTotal": occurrence.subtasks_total,
                "subtasksDone": occurrence.subtasks_done,
                "reminderMethods": occurrence.reminder_methods,
                "extraReminderTimes": occurrence
                    .extra_reminder_times
                    .iter()
                    .map(|millis| format_local_datetime_string(*millis))
                    .collect::<Vec<_>>(),
                "isRecurring": occurrence.is_recurring,
            })
        })
        .collect();
    Ok(json!({ "occurrences": items, "total": total }))
}

fn execute_add_schedule(db: &Database, object: &Map<String, Value>) -> Result<Value, String> {
    let input = parse_schedule_input(object)?;
    let record = service::create_schedule(db, &input).map_err(err_to_string)?;
    Ok(json!({
        "id": record.id,
        "event": "ADD",
        "summary": summarize_record(&record),
        // 供前端在对话里渲染「已新增日程」卡片：标题与时间直接给出，避免再查一次。
        "title": record.title,
        "kind": record.kind,
        "kindLabel": schedule_kind_label(record.kind),
        "startAt": record.start_at,
        "endAt": record.end_at,
        "timeLabel": schedule_time_label(&record),
    }))
}

/// 日程类型的中文标签，供卡片展示。
fn schedule_kind_label(kind: ScheduleKind) -> &'static str {
    match kind {
        ScheduleKind::Todo => "待办",
        ScheduleKind::Reminder => "提醒",
        ScheduleKind::Event => "事件",
    }
}

/// 人类可读的时间描述：事件/待办给出起止，提醒给出触发时间。
fn schedule_time_label(record: &crate::schedule::ScheduleRecord) -> String {
    fn fmt(ms: Option<i64>) -> Option<String> {
        ms.filter(|value| *value != 0)
            .map(crate::schedule::format_local_datetime_string)
    }
    match record.kind {
        ScheduleKind::Reminder => {
            let trigger = record
                .trigger
                .as_ref()
                .map(|t| format!("{} {}", t.date_value, t.time_of_day))
                .unwrap_or_else(|| "未设置".to_string());
            format!("触发：{trigger}")
        }
        _ => match (fmt(record.start_at), fmt(record.end_at)) {
            (Some(start), Some(end)) => format!("{start} ~ {end}"),
            (Some(start), None) => format!("{start} 起"),
            (None, Some(end)) => format!("截止 {end}"),
            (None, None) => "未设置时间".to_string(),
        },
    }
}

fn execute_update_schedule(db: &Database, object: &Map<String, Value>) -> Result<Value, String> {
    let id = required_string(object, "id")?;
    let input = parse_schedule_input(object)?;
    let record = service::update_schedule(db, &id, &input).map_err(err_to_string)?;
    Ok(json!({
        "id": record.id,
        "event": "UPDATE",
        "summary": summarize_record(&record),
    }))
}

fn execute_set_status(db: &Database, object: &Map<String, Value>) -> Result<Value, String> {
    let id = required_string(object, "id")?;
    let status_raw = required_string(object, "status")?;
    let status = TodoStatus::from_db(&status_raw)
        .ok_or_else(|| format!("参数 status 取值非法: {status_raw}"))?;
    let occurrence_start_at = match optional_string(object, "occurrenceStartAt")? {
        Some(raw) => Some(
            parse_local_datetime_string(&raw, today_local_date()).map_err(err_to_string)?,
        ),
        None => None,
    };
    let record = service::set_schedule_status(db, &id, status, occurrence_start_at)
        .map_err(err_to_string)?;
    // 重复待办按次覆盖时，基础 status 不变；响应里返回被操作那次的实际状态。
    let response_status = if record.repeat_rule.is_some() {
        status
    } else {
        record.status
    };
    Ok(json!({
        "id": record.id,
        "event": "UPDATE",
        "status": response_status.as_str(),
    }))
}

fn execute_delete_schedule(
    db: &Database,
    data_dir: &std::path::Path,
    object: &Map<String, Value>,
) -> Result<Value, String> {
    let id = required_string(object, "id")?;
    let result = service::delete_schedule(db, data_dir, &id).map_err(err_to_string)?;
    // 摘要让工具卡在历史回放时也能显示删了什么，而不是裸 id。
    Ok(json!({
        "id": result.id,
        "event": "DELETE",
        "summary": format!("已删除：{}", result.title),
    }))
}

// ---------------------------------------------------------------------------
// 参数解析辅助
// ---------------------------------------------------------------------------

/// 从参数对象反序列化日程输入。
///
/// 工具接口的 `startAt` / `endAt` 是本地时间字符串（'YYYY-MM-DD HH:MM'），
/// 内部 DTO 是毫秒整数：这里先取出字符串换算成毫秒再交给 serde。
/// 传数字（毫秒时间戳）直接拒绝，避免模型继续猜大数字。
fn parse_schedule_input(object: &Map<String, Value>) -> Result<ScheduleInput, String> {
    let today = today_local_date();
    let mut normalized = object.clone();
    // kind/title 是后端 DTO 的必填字段；提前给出中文提示，避免暴露 serde 的 missing field。
    let missing_kind = normalized
        .get("kind")
        .is_none_or(|value| value.is_null() || value.as_str().is_some_and(|text| text.trim().is_empty()));
    if missing_kind {
        return Err(
            "缺少必需参数 kind（日程类型：todo=待办 reminder=提醒 event=事件）".into(),
        );
    }
    let missing_title = normalized
        .get("title")
        .is_none_or(|value| value.is_null() || value.as_str().is_some_and(|text| text.trim().is_empty()));
    if missing_title {
        return Err("缺少必需参数 title（日程标题不能为空）".into());
    }
    for key in ["startAt", "endAt"] {
        match normalized.get(key) {
            None | Some(Value::Null) => {
                normalized.remove(key);
            }
            Some(Value::String(raw)) => {
                let millis = parse_local_datetime_string(raw, today).map_err(err_to_string)?;
                normalized.insert(key.to_string(), json!(millis));
            }
            Some(Value::Number(_)) => {
                return Err(format!(
                    "参数 {key} 不要用毫秒时间戳，请用本地时间字符串 'YYYY-MM-DD HH:MM'"
                ));
            }
            Some(_) => {
                return Err(format!(
                    "参数 {key} 必须是本地时间字符串 'YYYY-MM-DD HH:MM'"
                ));
            }
        }
    }
    serde_json::from_value(Value::Object(normalized))
        .map_err(|err| format!("日程字段解析失败: {err}"))
}

/// 工具卡摘要：类型 + 标题 + 时间要点。
fn summarize_record(record: &crate::schedule::ScheduleRecord) -> String {
    let kind_label = match record.kind {
        ScheduleKind::Todo => "待办",
        ScheduleKind::Reminder => "提醒",
        ScheduleKind::Event => "事件",
    };
    format!("{kind_label}「{}」", record.title)
}

fn err_to_string(error: AppError) -> String {
    error.to_string()
}

fn required_string(object: &Map<String, Value>, key: &str) -> Result<String, String> {
    let value = object
        .get(key)
        .ok_or_else(|| format!("缺少必需参数 {key}"))?;
    let text = value
        .as_str()
        .ok_or_else(|| format!("参数 {key} 必须是字符串"))?
        .trim();
    if text.is_empty() {
        return Err(format!("参数 {key} 不能为空"));
    }
    Ok(text.to_string())
}

fn optional_limit(
    object: &Map<String, Value>,
    key: &str,
    default: usize,
    min: usize,
    max: usize,
) -> Result<usize, String> {
    let Some(value) = object.get(key) else {
        return Ok(default);
    };
    if value.is_null() {
        return Ok(default);
    }
    let raw = value
        .as_i64()
        .ok_or_else(|| format!("参数 {key} 必须是整数"))?;
    if raw < min as i64 || raw > max as i64 {
        return Err(format!("参数 {key} 必须在 {min}-{max} 之间"));
    }
    Ok(raw as usize)
}

fn optional_string(
    object: &Map<String, Value>,
    key: &str,
) -> Result<Option<String>, String> {
    match object.get(key) {
        None | Some(Value::Null) => Ok(None),
        Some(value) => value
            .as_str()
            .map(|text| Some(text.trim().to_string()))
            .ok_or_else(|| format!("参数 {key} 必须是字符串")),
    }
}

fn to_json(value: Value) -> Result<String, String> {
    serde_json::to_string(&value).map_err(|err| format!("序列化工具结果失败: {err}"))
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::store::migration;

    fn fixture() -> Database {
        let db = Database::open_in_memory().expect("内存库打开失败");
        db.with_conn(|conn| migration::run_migrations(conn))
            .expect("迁移失败");
        db
    }

    fn parse_result(text: &str) -> Value {
        serde_json::from_str(text).expect("工具结果应为合法 JSON")
    }

    /// 测试用执行入口：附件目录传空路径（测试不落附件）。
    fn run(db: &Database, tool_name: &str, arguments: &Value) -> Result<String, String> {
        execute(db, std::path::Path::new(""), tool_name, arguments)
    }

    #[test]
    fn tool_infos_and_definitions_expose_six_tools() {
        let infos = tool_infos();
        assert_eq!(
            infos
                .iter()
                .map(|info| info.name.as_str())
                .collect::<Vec<_>>(),
            vec![
                TOOL_SEARCH_SCHEDULES,
                TOOL_LIST_SCHEDULE_OCCURRENCES,
                TOOL_ADD_SCHEDULE,
                TOOL_UPDATE_SCHEDULE,
                TOOL_SET_SCHEDULE_STATUS,
                TOOL_DELETE_SCHEDULE,
            ]
        );
        let definitions = crate::tools::builtin::schedule::tool_definitions();
        assert_eq!(definitions.len(), 6);
        assert!(definitions
            .iter()
            .any(|definition| definition.model_name == "builtin-schedule__delete_schedule"));
        assert!(definitions
            .iter()
            .all(|definition| definition.parameters["additionalProperties"] == false));
    }

    #[test]
    fn add_update_delete_round_trip() {
        let db = fixture();

        let added = run(
            &db,
            TOOL_ADD_SCHEDULE,
            &json!({
                "kind": "event",
                "title": "项目周会",
                "startAt": "2026-12-01 09:00",
                "endAt": "2026-12-01 10:00",
                "detail": "会议室 A"
            }),
        )
        .expect("新增应成功");
        let added = parse_result(&added);
        assert_eq!(added["event"], "ADD");
        let id = added["id"].as_str().expect("应返回 id").to_string();

        let updated = run(
            &db,
            TOOL_UPDATE_SCHEDULE,
            &json!({
                "id": id,
                "kind": "event",
                "title": "项目周会（改期）",
                "startAt": "2026-12-01 09:00",
                "endAt": "2026-12-01 11:00"
            }),
        )
        .expect("更新应成功");
        let updated = parse_result(&updated);
        assert_eq!(updated["event"], "UPDATE");

        // 检索返回的时间也是字符串，可直接复用。
        let found = parse_result(
            &run(&db, TOOL_SEARCH_SCHEDULES, &json!({ "query": "改期" }))
                .expect("检索应成功"),
        );
        let results = found["results"].as_array().expect("应有 results");
        assert_eq!(results[0]["startAt"], "2026-12-01 09:00");
        assert_eq!(results[0]["endAt"], "2026-12-01 11:00");

        let deleted = parse_result(
            &run(&db, TOOL_DELETE_SCHEDULE, &json!({ "id": id }))
                .expect("删除应成功"),
        );
        assert_eq!(deleted["event"], "DELETE");
        assert!(
            deleted["summary"]
                .as_str()
                .expect("应返回摘要")
                .contains("改期")
        );
    }

    #[test]
    fn millisecond_timestamps_are_rejected() {
        let db = fixture();
        let rejected = run(
            &db,
            TOOL_ADD_SCHEDULE,
            &json!({
                "kind": "event",
                "title": "时间戳事件",
                "startAt": 1_760_000_000_000i64,
                "endAt": 1_760_003_600_000i64
            }),
        )
        .expect_err("毫秒时间戳应被拒绝");
        assert!(rejected.contains("不要用毫秒时间戳"), "{rejected}");
    }

    #[test]
    fn todo_repeat_occurrences_and_per_occurrence_status() {
        let db = fixture();
        // 无截止时间的待办带重复 → 校验拒绝。
        let rejected = run(
            &db,
            TOOL_ADD_SCHEDULE,
            &json!({
                "kind": "todo",
                "title": "无截止的重复待办",
                "repeatRule": { "kind": "daily", "end": { "kind": "never" } }
            }),
        );
        assert!(rejected.is_err());

        // 合法：有截止时间的每日待办。
        let added = run(
            &db,
            TOOL_ADD_SCHEDULE,
            &json!({
                "kind": "todo",
                "title": "每天写日志",
                "startAt": "2026-12-01 09:00",
                "endAt": "2026-12-01 10:00",
                "repeatRule": { "kind": "daily", "end": { "kind": "count", "count": 5 } },
                "subtasks": [{ "title": "整理要点" }]
            }),
        )
        .expect("新增应成功");
        let id = parse_result(&added)["id"]
            .as_str()
            .expect("应返回 id")
            .to_string();

        // 展开查询应返回多次 occurrence。
        let listed = run(
            &db,
            TOOL_LIST_SCHEDULE_OCCURRENCES,
            &json!({ "from": "2026-12-01 00:00", "to": "2026-12-31 23:59" }),
        )
        .expect("展开应成功");
        let listed = parse_result(&listed);
        let occurrences = listed["occurrences"].as_array().expect("应有 occurrences");
        assert_eq!(occurrences.len(), 5, "次数结束条件应限制展开为 5 次");
        assert_eq!(occurrences[0]["startAt"], "2026-12-01 09:00");
        assert_eq!(occurrences[1]["startAt"], "2026-12-02 09:00");

        // 按次标记完成：原样复用返回的字符串时间。
        let first_start = occurrences[0]["startAt"]
            .as_str()
            .expect("应返回字符串开始时间")
            .to_string();
        let set = run(
            &db,
            TOOL_SET_SCHEDULE_STATUS,
            &json!({ "id": id, "status": "done", "occurrenceStartAt": first_start }),
        )
        .expect("按次标记应成功");
        assert_eq!(parse_result(&set)["status"], "done");

        // 非待办不允许切换完成状态。
        let event = parse_result(
            &run(
                &db,
                TOOL_ADD_SCHEDULE,
                &json!({
                    "kind": "event",
                    "title": "会议",
                    "startAt": "2026-12-02 09:00",
                    "endAt": "2026-12-02 10:00"
                }),
            )
            .expect("新增事件应成功"),
        );
        let event_id = event["id"].as_str().expect("应返回 id").to_string();
        let rejected = run(
            &db,
            TOOL_SET_SCHEDULE_STATUS,
            &json!({ "id": event_id, "status": "done" }),
        );
        assert!(rejected.is_err(), "事件不应支持完成状态");
    }

    #[test]
    fn invalid_arguments_return_readable_errors() {
        let db = fixture();

        let not_object = run(&db, TOOL_SEARCH_SCHEDULES, &json!("文本"));
        assert!(not_object.unwrap_err().contains("JSON 对象"));

        let missing_query = run(&db, TOOL_SEARCH_SCHEDULES, &json!({}));
        assert!(missing_query.unwrap_err().contains("query"));

        let bad_limit = run(
            &db,
            TOOL_SEARCH_SCHEDULES,
            &json!({ "query": "x", "limit": 21 }),
        );
        assert!(bad_limit.unwrap_err().contains("1-20"));

        let missing_kind = run(&db, TOOL_ADD_SCHEDULE, &json!({ "title": "x" }));
        let missing_kind_error = missing_kind.unwrap_err();
        assert!(missing_kind_error.contains("kind"), "{missing_kind_error}");
        assert!(missing_kind_error.contains("日程类型"), "{missing_kind_error}");

        // 更新同样是全量提交：缺 kind/title 时明确报中文必填错误，而不是 serde 英文提示。
        let missing_update_title = run(
            &db,
            TOOL_UPDATE_SCHEDULE,
            &json!({ "id": "s1", "kind": "event" }),
        );
        let missing_update_title_error = missing_update_title.unwrap_err();
        assert!(
            missing_update_title_error.contains("title"),
            "{missing_update_title_error}"
        );

        // Schema 必须暴露子任务 done 字段，否则 additionalProperties=false 会让模型无法回写勾选状态。
        let schema = crate::tools::builtin::schedule::tool_definitions()
            .into_iter()
            .find(|definition| definition.tool_name == TOOL_ADD_SCHEDULE)
            .expect("应存在 add_schedule 定义")
            .parameters;
        assert_eq!(
            schema["properties"]["subtasks"]["items"]["properties"]["done"]["type"],
            "boolean"
        );
        let update_schema = crate::tools::builtin::schedule::tool_definitions()
            .into_iter()
            .find(|definition| definition.tool_name == TOOL_UPDATE_SCHEDULE)
            .expect("应存在 update_schedule 定义")
            .parameters;
        assert_eq!(
            update_schema["required"],
            json!(["id", "kind", "title"])
        );

        let unknown = run(&db, TOOL_DELETE_SCHEDULE, &json!({ "id": "missing" }));
        assert!(unknown.unwrap_err().contains("不存在"));
    }

    #[test]
    fn search_schedules_finds_created_record() {
        let db = fixture();
        run(
            &db,
            TOOL_ADD_SCHEDULE,
            &json!({
                "kind": "reminder",
                "title": "提交周报",
                "trigger": {
                    "dateKind": "weekday",
                    "dateValue": "5",
                    "timeOfDay": "18:00:00"
                },
                "reminderMethods": ["popup"]
            }),
        )
        .expect("新增提醒应成功");

        let found = run(&db, TOOL_SEARCH_SCHEDULES, &json!({ "query": "周报" }))
            .expect("检索应成功");
        let results = parse_result(&found)["results"]
            .as_array()
            .expect("应有 results")
            .clone();
        assert_eq!(results.len(), 1);
        assert_eq!(results[0]["kind"], "reminder");
        assert_eq!(results[0]["title"], "提交周报");
    }
}

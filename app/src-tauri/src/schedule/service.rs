//! 日程业务层：参数归一化、校验、落库与附件落盘。
//!
//! 「已逾期」不落库；重复日程按次完成状态存 `occurrence_overrides_json`，
//! 非重复待办直接用基础 `status` 列。附件副本统一放在
//! `<数据目录>/raw/schedules/<日程id>/` 下，删除日程时级联清理。

use std::collections::HashMap;
use std::path::{Path, PathBuf};

use rusqlite::Connection;
use uuid::Uuid;

use crate::error::{AppError, AppResult};
use crate::schedule::repeat;
use crate::schedule::store::{self, ScheduleRow};
use crate::schedule::{
    DeleteScheduleResult, RepeatEnd, RepeatKind, RepeatRule, RepeatUnit, ScheduleAttachment,
    ScheduleInput, ScheduleKind, ScheduleOccurrence, ScheduleRecord, SubTask, TodoStatus,
    TriggerDateKind,
};
use crate::session::now_millis;
use crate::store::db::Database;

/// 单条日程最多 10 个附件，合计不超过 200MB（与记忆原始依据口径一致）。
const MAX_ATTACHMENTS: usize = 10;
const MAX_ATTACHMENT_TOTAL_BYTES: i64 = 200 * 1024 * 1024;

/// 查询时间窗口的上限：一次最多展开 366 天，避免无界窗口。
pub const MAX_RANGE_SPAN_MS: i64 = 366 * 24 * 60 * 60 * 1000;

// ---------------------------------------------------------------------------
// 查询
// ---------------------------------------------------------------------------

/// 管理列表：按类型过滤 + 标题/详情模糊匹配。
pub fn list_schedules(
    db: &Database,
    kind: Option<ScheduleKind>,
    query: Option<&str>,
) -> AppResult<Vec<ScheduleRecord>> {
    db.with_conn(|conn| list_schedules_conn(conn, kind, query))
}

fn list_schedules_conn(
    conn: &Connection,
    kind: Option<ScheduleKind>,
    query: Option<&str>,
) -> AppResult<Vec<ScheduleRecord>> {
    let rows = store::list_schedule_rows(
        conn,
        kind.map(|value| value.as_str()),
        query.and_then(store::like_pattern).as_deref(),
    )?;
    rows.into_iter().map(ScheduleRow::into_record).collect()
}

/// 模糊检索（标题/详情），供 MCP 工具使用；按更新时间倒序。
pub fn search_schedules(
    db: &Database,
    query: &str,
    limit: usize,
) -> AppResult<Vec<ScheduleRecord>> {
    let mut records = list_schedules(db, None, Some(query))?;
    records.sort_by(|left, right| right.updated_at.cmp(&left.updated_at));
    records.truncate(limit);
    Ok(records)
}

pub fn get_schedule(db: &Database, id: &str) -> AppResult<ScheduleRecord> {
    db.with_conn(|conn| {
        store::find_schedule_row(conn, id)?
            .ok_or_else(|| AppError::NotFound(format!("日程 {id} 不存在")))?
            .into_record()
    })
}

/// 展开窗口内的全部 occurrence，按开始时间升序。
pub fn list_occurrences(
    db: &Database,
    range_start: i64,
    range_end: i64,
    kind: Option<ScheduleKind>,
) -> AppResult<Vec<ScheduleOccurrence>> {
    list_occurrences_at(db, range_start, range_end, kind, now_millis())
}

/// 同 `list_occurrences`，但由调用方注入统一 `now`（用于主动服务数据提供者与固定时间测试，
/// 保证「已逾期」派生与事件窗口使用同一个时间种子）。
pub fn list_occurrences_at(
    db: &Database,
    range_start: i64,
    range_end: i64,
    kind: Option<ScheduleKind>,
    now: i64,
) -> AppResult<Vec<ScheduleOccurrence>> {
    if range_end < range_start {
        return Err(AppError::InvalidInput("查询窗口结束必须不早于起点".into()));
    }
    if range_end - range_start > MAX_RANGE_SPAN_MS {
        return Err(AppError::InvalidInput("查询窗口不能超过 366 天".into()));
    }
    let records = list_schedules(db, kind, None)?;
    let mut occurrences = Vec::new();
    for record in &records {
        occurrences.extend(repeat::expand_record(record, range_start, range_end, now));
    }
    occurrences.sort_by_key(|item| item.start_at);
    Ok(occurrences)
}

// ---------------------------------------------------------------------------
// 增改删
// ---------------------------------------------------------------------------

pub fn create_schedule(db: &Database, input: &ScheduleInput) -> AppResult<ScheduleRecord> {
    let now = now_millis();
    let mut input = input.clone();
    let subtasks = normalize_input(&mut input, None)?;
    crate::schedule::validate_schedule_input(&input, now)?;

    let id = Uuid::new_v4().to_string();
    let mut record = input_to_record(&input, &id, now, now);
    // 待办未设置开始时间 → 回填创建时刻。
    if record.kind == ScheduleKind::Todo && record.start_at.is_none() {
        record.start_at = Some(now);
    }
    record.subtasks = subtasks;
    db.with_conn(|conn| store::insert_schedule_row(conn, &record_to_row(&record)?))?;
    Ok(record)
}

/// 整体更新：附件与按次状态保留，其余字段以入参为准；重复规则变化时清空按次状态。
pub fn update_schedule(
    db: &Database,
    id: &str,
    input: &ScheduleInput,
) -> AppResult<ScheduleRecord> {
    let now = now_millis();
    let existing = get_schedule(db, id)?;
    let mut input = input.clone();
    let subtasks = normalize_input(&mut input, Some(&existing))?;
    crate::schedule::validate_schedule_input(&input, now)?;

    let mut record = input_to_record(&input, &existing.id, existing.created_at, now);
    // 待办未设置开始时间 → 沿用原值（保持最初回填的创建时刻语义）。
    if record.kind == ScheduleKind::Todo && record.start_at.is_none() {
        record.start_at = existing.start_at.or(Some(existing.created_at));
    }
    record.subtasks = subtasks;
    // 完成状态跨编辑保留；类型变化时回到未完成。
    record.status = if existing.kind == record.kind {
        existing.status
    } else {
        TodoStatus::Open
    };
    // 附件不受整体更新影响。
    record.attachments = existing.attachments.clone();
    //
    // 按次完成状态以「该次的绝对开始毫秒」为 key，实例身份由「起点 + 重复规则」共同决定。
    // 所以起点变化与规则/类型变化一样，都会让旧 key 无法命中：
    // 若原样保留，轻则进度静默失效，重则起点平移量恰为周期整数倍时
    // 旧 key 会命中另一个序号的实例、把完成状态错标到别的一天。
    // 这里按产品语义直接清空，避免留下不可达的孤儿数据。
    if existing.repeat_rule != record.repeat_rule
        || existing.kind != record.kind
        || existing.start_at != record.start_at
    {
        record.occurrence_overrides = HashMap::new();
    } else {
        record.occurrence_overrides = existing.occurrence_overrides.clone();
    }

    db.with_conn(|conn| store::update_schedule_row(conn, &record_to_row(&record)?))?;
    Ok(record)
}

pub fn delete_schedule(
    db: &Database,
    data_dir: &Path,
    id: &str,
) -> AppResult<DeleteScheduleResult> {
    let result = db.with_conn(|conn| store::delete_schedule_row(conn, id))?;
    // 附件目录级联清理；目录缺失只记日志，不阻塞删除。
    let dir = schedule_attachment_dir(data_dir, &result.id);
    if dir.exists() {
        if let Err(err) = std::fs::remove_dir_all(&dir) {
            tracing::warn!(schedule_id = %result.id, error = %err, "清理日程附件目录失败");
        }
    }
    Ok(result)
}

/// 切换状态：非重复待办改基础状态；重复待办必须带该次开始时间，改按次覆盖。
pub fn set_schedule_status(
    db: &Database,
    id: &str,
    status: TodoStatus,
    occurrence_start_at: Option<i64>,
) -> AppResult<ScheduleRecord> {
    let now = now_millis();
    db.with_conn(|conn| {
        let mut record = store::find_schedule_row(conn, id)?
            .ok_or_else(|| AppError::NotFound(format!("日程 {id} 不存在")))?
            .into_record()?;
        if record.kind != ScheduleKind::Todo {
            return Err(AppError::InvalidInput("只有待办支持完成状态".into()));
        }
        if record.repeat_rule.is_some() {
            let Some(occurrence_start_at) = occurrence_start_at else {
                return Err(AppError::InvalidInput(
                    "重复日程需要指定某一次的开始时间（occurrenceStartAt）".into(),
                ));
            };
            // occurrenceStartAt 必须是该重复规则真实展开出的某一次开始，避免脏 key 落库。
            let is_valid_occurrence = repeat::expand_record(
                &record,
                occurrence_start_at,
                occurrence_start_at,
                now,
            )
            .iter()
            .any(|occurrence| occurrence.start_at == occurrence_start_at);
            if !is_valid_occurrence {
                return Err(AppError::InvalidInput(
                    "occurrenceStartAt 不是该重复待办的有效实例开始时间".into(),
                ));
            }
            if status == TodoStatus::Done {
                record
                    .occurrence_overrides
                    .insert(occurrence_start_at.to_string(), true);
            } else {
                record
                    .occurrence_overrides
                    .remove(&occurrence_start_at.to_string());
            }
            let overrides_json = store::to_json_column(&record.occurrence_overrides)?;
            store::update_schedule_occurrence_overrides_row(conn, id, &overrides_json, now)?;
        } else {
            record.status = status;
            store::update_schedule_status_row(conn, id, status.as_str(), now)?;
        }
        record.updated_at = now;
        Ok(record)
    })
}

/// 勾选/取消子任务。
pub fn set_subtask_status(
    db: &Database,
    id: &str,
    subtask_id: &str,
    done: bool,
) -> AppResult<ScheduleRecord> {
    let now = now_millis();
    db.with_conn(|conn| {
        let mut record = store::find_schedule_row(conn, id)?
            .ok_or_else(|| AppError::NotFound(format!("日程 {id} 不存在")))?
            .into_record()?;
        let subtask = record
            .subtasks
            .iter_mut()
            .find(|subtask| subtask.id == subtask_id)
            .ok_or_else(|| AppError::NotFound(format!("子任务 {subtask_id} 不存在")))?;
        subtask.done = done;
        let subtasks_json = store::to_json_column(&record.subtasks)?;
        store::update_schedule_subtasks_row(conn, id, &subtasks_json, now)?;
        record.updated_at = now;
        Ok(record)
    })
}

// ---------------------------------------------------------------------------
// 附件
// ---------------------------------------------------------------------------

fn schedule_attachment_dir(data_dir: &Path, schedule_id: &str) -> PathBuf {
    data_dir.join("raw").join("schedules").join(schedule_id)
}

/// 复制文件到数据目录并登记附件元数据。
pub fn add_attachment(
    db: &Database,
    data_dir: &Path,
    schedule_id: &str,
    source_path: &str,
    display_name: Option<&str>,
) -> AppResult<ScheduleRecord> {
    let mut record = get_schedule(db, schedule_id)?;
    let now = now_millis();

    if record.attachments.len() >= MAX_ATTACHMENTS {
        return Err(AppError::InvalidInput(format!(
            "单条日程最多 {MAX_ATTACHMENTS} 个附件"
        )));
    }
    // Android 系统选择器给的是 content:// URI：原生桥会先复制成真实路径，
    // 这里兜底拦住漏网的 URI，避免报无法理解的 "No such file or directory"。
    if source_path.trim_start().starts_with("content://") {
        return Err(AppError::InvalidInput(
            "Android 文件选择器返回的是 content:// 地址，无法作为本地路径读取；请重新选择文件"
                .into(),
        ));
    }
    let source = PathBuf::from(source_path.trim());
    if !source.is_file() {
        return Err(AppError::InvalidInput(format!(
            "附件源文件不存在: {}",
            source.display()
        )));
    }
    let size = std::fs::metadata(&source)?.len() as i64;
    let total: i64 = record.attachments.iter().map(|item| item.size).sum();
    if total + size > MAX_ATTACHMENT_TOTAL_BYTES {
        return Err(AppError::InvalidInput("日程附件合计超过 200MB 上限".into()));
    }

    let file_name = source
        .file_name()
        .map(|value| value.to_string_lossy().into_owned())
        .unwrap_or_else(|| "attachment".to_string());
    let name = display_name
        .map(str::trim)
        .filter(|value| !value.is_empty())
        .map(str::to_string)
        .unwrap_or_else(|| file_name.clone());
    let stored_name = format!("{}_{}", Uuid::new_v4(), file_name);

    let dir = schedule_attachment_dir(data_dir, schedule_id);
    std::fs::create_dir_all(&dir)?;
    std::fs::copy(&source, dir.join(&stored_name))?;

    record.attachments.push(ScheduleAttachment {
        id: Uuid::new_v4().to_string(),
        name,
        size,
        stored_name,
        added_at: now,
    });
    persist_attachments(db, &mut record)?;
    Ok(record)
}

/// 删除附件：清理文件副本与元数据；文件缺失时只清元数据。
pub fn remove_attachment(
    db: &Database,
    data_dir: &Path,
    schedule_id: &str,
    attachment_id: &str,
) -> AppResult<ScheduleRecord> {
    let mut record = get_schedule(db, schedule_id)?;
    let index = record
        .attachments
        .iter()
        .position(|item| item.id == attachment_id)
        .ok_or_else(|| AppError::NotFound(format!("附件 {attachment_id} 不存在")))?;
    let removed = record.attachments.remove(index);

    let path = schedule_attachment_dir(data_dir, schedule_id).join(&removed.stored_name);
    if path.exists() {
        if let Err(err) = std::fs::remove_file(&path) {
            tracing::warn!(attachment = %removed.stored_name, error = %err, "删除附件文件失败");
        }
    }
    persist_attachments(db, &mut record)?;
    Ok(record)
}

/// 附件在磁盘上的绝对路径；不存在时返回 NotFound。
pub fn attachment_abs_path(
    data_dir: &Path,
    record: &ScheduleRecord,
    attachment_id: &str,
) -> AppResult<PathBuf> {
    let attachment = record
        .attachments
        .iter()
        .find(|item| item.id == attachment_id)
        .ok_or_else(|| AppError::NotFound(format!("附件 {attachment_id} 不存在")))?;
    let path = schedule_attachment_dir(data_dir, &record.id).join(&attachment.stored_name);
    if !path.is_file() {
        return Err(AppError::NotFound("附件文件不存在，可能已被移动或删除".into()));
    }
    Ok(path)
}

fn persist_attachments(db: &Database, record: &mut ScheduleRecord) -> AppResult<()> {
    let now = now_millis();
    let attachments_json = store::to_json_column(&record.attachments)?;
    db.with_conn(|conn| {
        store::update_schedule_attachments_row(conn, &record.id, &attachments_json, now)
    })?;
    record.updated_at = now;
    Ok(())
}

// ---------------------------------------------------------------------------
// 归一化与转换
// ---------------------------------------------------------------------------

/// 归一化入参：去空白、按类型清掉不属于该类型的字段、生成子任务 id。
/// 返回归一化后的子任务列表（`SubTaskInput` → `SubTask`）。
fn normalize_input(
    input: &mut ScheduleInput,
    existing: Option<&ScheduleRecord>,
) -> AppResult<Vec<SubTask>> {
    input.title = input.title.trim().to_string();
    input.detail = input.detail.trim().to_string();

    match input.kind {
        ScheduleKind::Reminder => {
            input.start_at = None;
            input.end_at = None;
            if let Some(trigger) = &mut input.trigger {
                trigger.date_value = trigger.date_value.trim().to_string();
                trigger.time_of_day = trigger.time_of_day.trim().to_string();
                if trigger.date_kind == TriggerDateKind::EveryDay {
                    trigger.date_value = String::new();
                }
            }
        }
        ScheduleKind::Todo => {
            input.trigger = None;
            input.reminder_methods = Vec::new();
            if input.start_at.is_none() {
                // 更新时沿用原开始时间；新建由 create 回填创建时刻。
                if let Some(existing) = existing {
                    input.start_at = existing.start_at;
                }
            }
        }
        ScheduleKind::Event => {
            input.trigger = None;
            input.reminder_methods = Vec::new();
            // 事件不展示子任务，整体更新时清掉可能从未经界面带进来的旧数据。
            input.subtasks = Vec::new();
        }
    }

    // 附加提醒的触发时间同样归一化。
    if let Some(extra) = &mut input.extra_reminder {
        extra.trigger.date_value = extra.trigger.date_value.trim().to_string();
        extra.trigger.time_of_day = extra.trigger.time_of_day.trim().to_string();
        if extra.trigger.date_kind == TriggerDateKind::EveryDay {
            extra.trigger.date_value = String::new();
        }
    }

    // 子任务 id 服务端生成；调用方可带上原有 id 以保持勾选状态稳定。
    //
    // 整体更新会覆盖整列 subtasks，所以这里必须按 id 把旧的完成状态继承回来：
    // 前端编辑器只提交 id/title/note（不提交勾选），若一律置 false，
    // 用户只要保存一次编辑，所有勾选进度就会被静默清空。
    let subtasks = input
        .subtasks
        .iter()
        .map(|subtask| {
            let id = subtask
                .id
                .clone()
                .filter(|value| !value.trim().is_empty())
                .unwrap_or_else(|| Uuid::new_v4().to_string());
            // 调用方显式给了 done 就采用；没给则按 id 从原记录继承，新增子任务默认未完成。
            let done = subtask.done.unwrap_or_else(|| {
                existing
                    .and_then(|record| record.subtasks.iter().find(|item| item.id == id))
                    .is_some_and(|item| item.done)
            });
            SubTask {
                id,
                title: subtask.title.trim().to_string(),
                note: subtask.note.trim().to_string(),
                done,
            }
        })
        .collect();
    Ok(subtasks)
}

/// 入参 → 完整记录（status 初始 open；更新时的 status/attachments 由调用方回填）。
fn input_to_record(
    input: &ScheduleInput,
    id: &str,
    created_at: i64,
    updated_at: i64,
) -> ScheduleRecord {
    ScheduleRecord {
        id: id.to_string(),
        kind: input.kind,
        title: input.title.clone(),
        detail: input.detail.clone(),
        start_at: input.start_at,
        end_at: input.end_at,
        trigger: input.trigger.clone(),
        repeat_rule: normalize_repeat_rule(input.repeat_rule.clone()),
        reminder_methods: match input.kind {
            ScheduleKind::Reminder => input.reminder_methods.clone(),
            _ => Vec::new(),
        },
        status: TodoStatus::Open,
        subtasks: Vec::new(),
        occurrence_overrides: HashMap::new(),
        extra_reminder: input.extra_reminder.clone(),
        attachments: Vec::new(),
        created_at,
        updated_at,
    }
}

/// 自定义间隔补齐缺省单位/数值；非自定义清掉这两个字段。
fn normalize_repeat_rule(mut rule: Option<RepeatRule>) -> Option<RepeatRule> {
    if let Some(value) = &mut rule {
        match value.kind {
            RepeatKind::Custom => {
                let unit = value.unit.take().unwrap_or(RepeatUnit::Day);
                value.unit = Some(unit);
                value.interval = Some(value.interval.unwrap_or(1).max(1));
            }
            _ => {
                value.unit = None;
                value.interval = None;
            }
        }
        if let RepeatEnd::Until { date } = &mut value.end {
            *date = date.trim().to_string();
        }
    }
    rule
}

/// 记录 → 表行；JSON 列在此序列化。
fn record_to_row(record: &ScheduleRecord) -> AppResult<ScheduleRow> {
    let (trigger_kind, trigger_value, trigger_time) = match &record.trigger {
        Some(trigger) => (
            Some(trigger.date_kind.as_str().to_string()),
            if trigger.date_value.is_empty() {
                None
            } else {
                Some(trigger.date_value.clone())
            },
            Some(trigger.time_of_day.clone()),
        ),
        None => (None, None, None),
    };
    Ok(ScheduleRow {
        id: record.id.clone(),
        kind: record.kind.as_str().to_string(),
        title: record.title.clone(),
        detail: record.detail.clone(),
        start_at: record.start_at,
        end_at: record.end_at,
        trigger_kind,
        trigger_value,
        trigger_time,
        repeat_rule_json: match &record.repeat_rule {
            Some(rule) => Some(store::to_json_column(rule)?),
            None => None,
        },
        reminder_methods_json: store::to_json_column(&record.reminder_methods)?,
        status: record.status.as_str().to_string(),
        subtasks_json: store::to_json_column(&record.subtasks)?,
        occurrence_overrides_json: store::to_json_column(&record.occurrence_overrides)?,
        extra_reminder_json: match &record.extra_reminder {
            Some(extra) => Some(store::to_json_column(extra)?),
            None => None,
        },
        attachments_json: store::to_json_column(&record.attachments)?,
        created_at: record.created_at,
        updated_at: record.updated_at,
    })
}

// ---------------------------------------------------------------------------
// 审批摘要
// ---------------------------------------------------------------------------

/// 供审批卡展示「删除日程：<标题>」；其他工具返回 None。
pub fn approval_summary(
    db: &Database,
    tool_name: &str,
    arguments_json: &str,
) -> Option<String> {
    if tool_name != "delete_schedule" {
        return None;
    }
    let arguments: serde_json::Value = serde_json::from_str(arguments_json).ok()?;
    let id = arguments.get("id")?.as_str()?;
    let record = get_schedule(db, id).ok()?;
    Some(format!("删除日程：{}", record.title))
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::schedule::{SubTask, SubTaskInput};

    fn subtask(id: &str, title: &str, done: bool) -> SubTask {
        SubTask {
            id: id.to_string(),
            title: title.to_string(),
            note: String::new(),
            done,
        }
    }

    fn subtask_input(id: Option<&str>, title: &str, done: Option<bool>) -> SubTaskInput {
        SubTaskInput {
            id: id.map(str::to_string),
            title: title.to_string(),
            note: String::new(),
            done,
        }
    }

    fn record_with(subtasks: Vec<SubTask>) -> ScheduleRecord {
        ScheduleRecord {
            id: "todo-1".to_string(),
            kind: ScheduleKind::Todo,
            title: "待办".to_string(),
            detail: String::new(),
            start_at: Some(0),
            end_at: Some(86_400_000),
            trigger: None,
            repeat_rule: None,
            reminder_methods: Vec::new(),
            status: TodoStatus::Open,
            subtasks,
            occurrence_overrides: HashMap::new(),
            extra_reminder: None,
            attachments: Vec::new(),
            created_at: 0,
            updated_at: 0,
        }
    }

    fn input_with(subtasks: Vec<SubTaskInput>) -> ScheduleInput {
        ScheduleInput {
            kind: ScheduleKind::Todo,
            title: "待办".to_string(),
            detail: String::new(),
            start_at: Some(0),
            end_at: Some(86_400_000),
            trigger: None,
            repeat_rule: None,
            reminder_methods: Vec::new(),
            subtasks,
            extra_reminder: None,
        }
    }

    #[test]
    fn update_inherits_subtask_done_by_id() {
        // A 已完成、B 未完成；只改标题，不传 done。
        let existing = record_with(vec![
            subtask("a", "A", true),
            subtask("b", "B", false),
        ]);
        let mut input = input_with(vec![
            subtask_input(Some("a"), "A 改名", None),
            subtask_input(Some("b"), "B", None),
        ]);
        input.title = "新标题".to_string();

        let subtasks = normalize_input(&mut input, Some(&existing)).expect("归一化失败");
        assert_eq!(subtasks.len(), 2);
        assert!(subtasks[0].done, "A 的完成状态必须保留");
        assert!(!subtasks[1].done, "B 本来就是未完成");
        assert_eq!(subtasks[0].title, "A 改名", "标题仍按入参更新");
    }

    #[test]
    fn new_subtask_defaults_to_undone() {
        let existing = record_with(vec![subtask("a", "A", true)]);
        let mut input = input_with(vec![
            subtask_input(Some("a"), "A", None),
            subtask_input(None, "C 新增", None),
        ]);

        let subtasks = normalize_input(&mut input, Some(&existing)).expect("归一化失败");
        assert!(subtasks[0].done);
        assert!(!subtasks[1].done, "新增子任务应默认未完成");
        assert!(!subtasks[1].id.is_empty(), "新增子任务应有服务端生成的 id");
    }

    #[test]
    fn explicit_done_overrides_inheritance() {
        let existing = record_with(vec![subtask("a", "A", true)]);
        let mut input = input_with(vec![subtask_input(Some("a"), "A", Some(false))]);

        let subtasks = normalize_input(&mut input, Some(&existing)).expect("归一化失败");
        assert!(!subtasks[0].done, "显式传 done 应以入参为准");
    }

    #[test]
    fn deleted_subtask_state_is_dropped() {
        let existing = record_with(vec![
            subtask("a", "A", true),
            subtask("b", "B", true),
        ]);
        // 只保留 A，删掉 B。
        let mut input = input_with(vec![subtask_input(Some("a"), "A", None)]);

        let subtasks = normalize_input(&mut input, Some(&existing)).expect("归一化失败");
        assert_eq!(subtasks.len(), 1);
        assert!(subtasks[0].done);
    }

    #[test]
    fn create_path_starts_all_subtasks_undone() {
        // 新建时没有 existing，任何 done 缺省都应为 false。
        let mut input = input_with(vec![
            subtask_input(None, "A", None),
            subtask_input(Some("legacy-id"), "B", None),
        ]);

        let subtasks = normalize_input(&mut input, None).expect("归一化失败");
        assert!(subtasks.iter().all(|item| !item.done));
        assert_eq!(subtasks[1].id, "legacy-id", "调用方给的 id 应保留");
    }
}

#[cfg(test)]
mod occurrence_override_tests {
    use super::*;
    use crate::store::migration;

    fn fixture() -> Database {
        let db = Database::open_in_memory().expect("内存库打开失败");
        db.with_conn(|conn| migration::run_migrations(conn))
            .expect("迁移失败");
        db
    }

    /// 建一条每日重复待办：起点 now，截止 now + 1 天，重复每天。
    fn create_daily_todo(db: &Database, start_at: i64) -> ScheduleRecord {
        let input = ScheduleInput {
            kind: ScheduleKind::Todo,
            title: "每日待办".to_string(),
            detail: String::new(),
            start_at: Some(start_at),
            end_at: Some(start_at + 86_400_000),
            trigger: None,
            repeat_rule: Some(RepeatRule {
                kind: RepeatKind::Daily,
                unit: None,
                interval: None,
                end: RepeatEnd::Never,
            }),
            reminder_methods: Vec::new(),
            subtasks: Vec::new(),
            extra_reminder: None,
        };
        create_schedule(db, &input).expect("创建失败")
    }

    fn update_todo(db: &Database, id: &str, start_at: i64) -> ScheduleRecord {
        let input = ScheduleInput {
            kind: ScheduleKind::Todo,
            title: "每日待办".to_string(),
            detail: String::new(),
            start_at: Some(start_at),
            end_at: Some(start_at + 86_400_000),
            trigger: None,
            repeat_rule: Some(RepeatRule {
                kind: RepeatKind::Daily,
                unit: None,
                interval: None,
                end: RepeatEnd::Never,
            }),
            reminder_methods: Vec::new(),
            subtasks: Vec::new(),
            extra_reminder: None,
        };
        update_schedule(db, id, &input).expect("更新失败")
    }

    #[test]
    fn changing_start_at_clears_occurrence_overrides() {
        let db = fixture();
        let start = 1_700_000_000_000;
        let record = create_daily_todo(&db, start);
        // 标第 2 次为已完成。
        let second = start + 86_400_000;
        let marked = set_schedule_status(&db, &record.id, TodoStatus::Done, Some(second))
            .expect("标记完成失败");
        assert_eq!(marked.occurrence_overrides.len(), 1);

        // 只把起点整体平移一天，规则不变。
        let updated = update_todo(&db, &record.id, start + 86_400_000);
        assert!(
            updated.occurrence_overrides.is_empty(),
            "起点变化必须清空按次状态，否则旧 key 会错标到别的实例：{:?}",
            updated.occurrence_overrides
        );
    }

    #[test]
    fn invalid_occurrence_start_at_is_rejected() {
        let db = fixture();
        let start = 1_700_000_000_000;
        let record = create_daily_todo(&db, start);
        let err = set_schedule_status(&db, &record.id, TodoStatus::Done, Some(start + 12_345))
            .expect_err("非实例开始时间必须被拒绝");
        assert!(matches!(err, AppError::InvalidInput(_)));
        assert!(err.to_string().contains("occurrenceStartAt"), "{err}");

        // 合法实例仍然可以标记。
        let second = start + 86_400_000;
        let marked = set_schedule_status(&db, &record.id, TodoStatus::Done, Some(second))
            .expect("有效实例应可标记");
        assert_eq!(
            marked.occurrence_overrides.get(&second.to_string()),
            Some(&true)
        );
    }

    #[test]
    fn event_ignores_subtasks_during_normalize() {
        let db = fixture();
        let record = create_schedule(
            &db,
            &ScheduleInput {
                kind: ScheduleKind::Event,
                title: "会议".to_string(),
                detail: String::new(),
                start_at: Some(1_700_000_000_000),
                end_at: Some(1_700_003_600_000),
                trigger: None,
                repeat_rule: None,
                reminder_methods: Vec::new(),
                subtasks: vec![crate::schedule::SubTaskInput {
                    id: None,
                    title: "不应保留".to_string(),
                    note: String::new(),
                    done: None,
                }],
                extra_reminder: None,
            },
        )
        .expect("创建事件失败");
        assert!(record.subtasks.is_empty(), "事件不应保存子任务");
    }

    #[test]
    fn keeping_start_at_preserves_occurrence_overrides() {
        let db = fixture();
        let start = 1_700_000_000_000;
        let record = create_daily_todo(&db, start);
        let second = start + 86_400_000;
        set_schedule_status(&db, &record.id, TodoStatus::Done, Some(second))
            .expect("标记完成失败");

        // 起点不变：按次状态必须保留。
        let updated = update_todo(&db, &record.id , start);
        assert_eq!(
            updated.occurrence_overrides.len(),
            1,
            "起点与规则都没变时应保留按次状态"
        );
        assert_eq!(
            updated.occurrence_overrides.get(&second.to_string()),
            Some(&true)
        );
    }
}

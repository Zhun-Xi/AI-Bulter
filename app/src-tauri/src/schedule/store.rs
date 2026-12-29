//! 日程仓储：只做 SQL 与行映射，不写业务规则；JSON 列的解析在行转换处完成。

use std::collections::HashMap;

use rusqlite::{Connection, OptionalExtension, Row, params};
use serde::{Deserialize, Serialize};

use crate::error::{AppError, AppResult};
use crate::schedule::{
    DeleteScheduleResult, ExtraReminder, ReminderMethod, RepeatRule, ScheduleAttachment,
    ScheduleKind, ScheduleRecord, SubTask, TodoStatus, TriggerDateKind, TriggerSpec,
};

/// `schedules` 表的原始行。
#[derive(Debug, Clone)]
pub struct ScheduleRow {
    pub id: String,
    pub kind: String,
    pub title: String,
    pub detail: String,
    pub start_at: Option<i64>,
    pub end_at: Option<i64>,
    pub trigger_kind: Option<String>,
    pub trigger_value: Option<String>,
    pub trigger_time: Option<String>,
    pub repeat_rule_json: Option<String>,
    pub reminder_methods_json: String,
    pub status: String,
    pub subtasks_json: String,
    pub occurrence_overrides_json: String,
    pub extra_reminder_json: Option<String>,
    pub attachments_json: String,
    pub created_at: i64,
    pub updated_at: i64,
}

const SCHEDULE_SELECT: &str = "\
SELECT id, kind, title, detail, start_at, end_at, trigger_kind, trigger_value, trigger_time, \
       repeat_rule_json, reminder_methods_json, status, subtasks_json, \
       occurrence_overrides_json, extra_reminder_json, attachments_json, created_at, updated_at \
FROM schedules";

const SCHEDULE_FILTER: &str = " WHERE (?1 IS NULL OR kind = ?1) \
   AND (?2 IS NULL OR title LIKE ?2 ESCAPE '\\' OR detail LIKE ?2 ESCAPE '\\')";

const SCHEDULE_ORDER: &str = " ORDER BY created_at DESC";

/// 把模糊查询词转成 LIKE 模式；空串与纯空白按未传处理。
pub fn like_pattern(query: &str) -> Option<String> {
    let trimmed = query.trim();
    if trimmed.is_empty() {
        return None;
    }
    // LIKE 通配符转义，保持与记忆仓储一致的语义。
    let escaped = trimmed
        .chars()
        .flat_map(|character| {
            if matches!(character, '\\' | '%' | '_') {
                vec!['\\', character]
            } else {
                vec![character]
            }
        })
        .collect::<String>();
    Some(format!("%{escaped}%"))
}

fn row_to_schedule_row(row: &Row<'_>) -> rusqlite::Result<ScheduleRow> {
    Ok(ScheduleRow {
        id: row.get(0)?,
        kind: row.get(1)?,
        title: row.get(2)?,
        detail: row.get(3)?,
        start_at: row.get(4)?,
        end_at: row.get(5)?,
        trigger_kind: row.get(6)?,
        trigger_value: row.get(7)?,
        trigger_time: row.get(8)?,
        repeat_rule_json: row.get(9)?,
        reminder_methods_json: row.get(10)?,
        status: row.get(11)?,
        subtasks_json: row.get(12)?,
        occurrence_overrides_json: row.get(13)?,
        extra_reminder_json: row.get(14)?,
        attachments_json: row.get(15)?,
        created_at: row.get(16)?,
        updated_at: row.get(17)?,
    })
}

// ---------------------------------------------------------------------------
// 行 ↔ 记录转换
// ---------------------------------------------------------------------------

/// 解析 JSON 列；坏数据降级为空值并保留其余字段，不阻塞整页展示。
fn parse_json_column<T: for<'de> Deserialize<'de>>(raw: &str, fallback: T) -> T {
    serde_json::from_str(raw).unwrap_or(fallback)
}

impl ScheduleRow {
    /// 行 → 权威记录；枚举列非法时返回错误（脏数据应显式暴露）。
    pub fn into_record(self) -> AppResult<ScheduleRecord> {
        let kind = ScheduleKind::from_db(&self.kind).ok_or_else(|| {
            AppError::Internal(format!("日程 {} 的类型非法: {}", self.id, self.kind))
        })?;
        let status = TodoStatus::from_db(&self.status).ok_or_else(|| {
            AppError::Internal(format!("日程 {} 的状态非法: {}", self.id, self.status))
        })?;
        let trigger = match (&self.trigger_kind, &self.trigger_time) {
            (Some(kind_raw), Some(time_raw)) => {
                let date_kind = TriggerDateKind::from_db(kind_raw).ok_or_else(|| {
                    AppError::Internal(format!("日程 {} 的触发日期段非法: {kind_raw}", self.id))
                })?;
                Some(TriggerSpec {
                    date_kind,
                    date_value: self.trigger_value.clone().unwrap_or_default(),
                    time_of_day: time_raw.clone(),
                })
            }
            _ => None,
        };
        let repeat_rule: Option<RepeatRule> = self
            .repeat_rule_json
            .as_deref()
            .map(|raw| {
                serde_json::from_str(raw).map_err(|err| {
                    tracing::error!(
                        schedule_id = %self.id,
                        error = %err,
                        "解析日程重复规则失败"
                    );
                    AppError::Internal(format!(
                        "日程 {} 的重复规则数据损坏，无法解析: {err}",
                        self.id
                    ))
                })
            })
            .transpose()?;
        let extra_reminder: Option<ExtraReminder> = self
            .extra_reminder_json
            .as_deref()
            .map(|raw| {
                serde_json::from_str(raw).map_err(|err| {
                    tracing::error!(
                        schedule_id = %self.id,
                        error = %err,
                        "解析日程附加提醒失败"
                    );
                    AppError::Internal(format!(
                        "日程 {} 的附加提醒数据损坏，无法解析: {err}",
                        self.id
                    ))
                })
            })
            .transpose()?;

        Ok(ScheduleRecord {
            id: self.id,
            kind,
            title: self.title,
            detail: self.detail,
            start_at: self.start_at,
            end_at: self.end_at,
            trigger,
            repeat_rule,
            reminder_methods: parse_json_column::<Vec<ReminderMethod>>(
                &self.reminder_methods_json,
                Vec::new(),
            ),
            status,
            subtasks: parse_json_column::<Vec<SubTask>>(&self.subtasks_json, Vec::new()),
            occurrence_overrides: parse_json_column::<HashMap<String, bool>>(
                &self.occurrence_overrides_json,
                HashMap::new(),
            ),
            extra_reminder,
            attachments: parse_json_column::<Vec<ScheduleAttachment>>(
                &self.attachments_json,
                Vec::new(),
            ),
            created_at: self.created_at,
            updated_at: self.updated_at,
        })
    }
}

/// 序列化 JSON 列；失败视为内部错误（本地结构不应序列化失败）。
pub fn to_json_column<T: Serialize>(value: &T) -> AppResult<String> {
    serde_json::to_string(value)
        .map_err(|err| AppError::Internal(format!("序列化日程字段失败: {err}")))
}

// ---------------------------------------------------------------------------
// CRUD
// ---------------------------------------------------------------------------

pub fn insert_schedule_row(conn: &Connection, row: &ScheduleRow) -> AppResult<()> {
    conn.execute(
        "INSERT INTO schedules (\
         id, kind, title, detail, start_at, end_at, trigger_kind, trigger_value, trigger_time, \
         repeat_rule_json, reminder_methods_json, status, subtasks_json, \
         occurrence_overrides_json, extra_reminder_json, attachments_json, created_at, updated_at\
         ) VALUES (\
         ?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13, ?14, ?15, ?16, ?17, ?18)",
        params![
            row.id,
            row.kind,
            row.title,
            row.detail,
            row.start_at,
            row.end_at,
            row.trigger_kind,
            row.trigger_value,
            row.trigger_time,
            row.repeat_rule_json,
            row.reminder_methods_json,
            row.status,
            row.subtasks_json,
            row.occurrence_overrides_json,
            row.extra_reminder_json,
            row.attachments_json,
            row.created_at,
            row.updated_at,
        ],
    )?;
    Ok(())
}

/// 整体更新（按 id 覆盖业务字段；id 与 created_at 不变）。
pub fn update_schedule_row(conn: &Connection, row: &ScheduleRow) -> AppResult<()> {
    let changed = conn.execute(
        "UPDATE schedules SET \
         kind = ?2, title = ?3, detail = ?4, start_at = ?5, end_at = ?6, \
         trigger_kind = ?7, trigger_value = ?8, trigger_time = ?9, \
         repeat_rule_json = ?10, reminder_methods_json = ?11, status = ?12, \
         subtasks_json = ?13, occurrence_overrides_json = ?14, extra_reminder_json = ?15, \
         attachments_json = ?16, updated_at = ?17 \
         WHERE id = ?1",
        params![
            row.id,
            row.kind,
            row.title,
            row.detail,
            row.start_at,
            row.end_at,
            row.trigger_kind,
            row.trigger_value,
            row.trigger_time,
            row.repeat_rule_json,
            row.reminder_methods_json,
            row.status,
            row.subtasks_json,
            row.occurrence_overrides_json,
            row.extra_reminder_json,
            row.attachments_json,
            row.updated_at,
        ],
    )?;
    if changed == 0 {
        return Err(AppError::NotFound(format!("日程 {} 不存在", row.id)));
    }
    Ok(())
}

/// 只更新状态列（非重复待办的完成切换）。
pub fn update_schedule_status_row(
    conn: &Connection,
    id: &str,
    status: &str,
    updated_at: i64,
) -> AppResult<()> {
    let changed = conn.execute(
        "UPDATE schedules SET status = ?2, updated_at = ?3 WHERE id = ?1",
        params![id, status, updated_at],
    )?;
    if changed == 0 {
        return Err(AppError::NotFound(format!("日程 {id} 不存在")));
    }
    Ok(())
}

/// 只更新按次状态列（重复待办勾选某一次）。
pub fn update_schedule_occurrence_overrides_row(
    conn: &Connection,
    id: &str,
    overrides_json: &str,
    updated_at: i64,
) -> AppResult<()> {
    let changed = conn.execute(
        "UPDATE schedules SET occurrence_overrides_json = ?2, updated_at = ?3 WHERE id = ?1",
        params![id, overrides_json, updated_at],
    )?;
    if changed == 0 {
        return Err(AppError::NotFound(format!("日程 {id} 不存在")));
    }
    Ok(())
}

/// 只更新子任务列（勾选/编辑子任务）。
pub fn update_schedule_subtasks_row(
    conn: &Connection,
    id: &str,
    subtasks_json: &str,
    updated_at: i64,
) -> AppResult<()> {
    let changed = conn.execute(
        "UPDATE schedules SET subtasks_json = ?2, updated_at = ?3 WHERE id = ?1",
        params![id, subtasks_json, updated_at],
    )?;
    if changed == 0 {
        return Err(AppError::NotFound(format!("日程 {id} 不存在")));
    }
    Ok(())
}

/// 只更新附件列（增删附件）。
pub fn update_schedule_attachments_row(
    conn: &Connection,
    id: &str,
    attachments_json: &str,
    updated_at: i64,
) -> AppResult<()> {
    let changed = conn.execute(
        "UPDATE schedules SET attachments_json = ?2, updated_at = ?3 WHERE id = ?1",
        params![id, attachments_json, updated_at],
    )?;
    if changed == 0 {
        return Err(AppError::NotFound(format!("日程 {id} 不存在")));
    }
    Ok(())
}

pub fn find_schedule_row(conn: &Connection, id: &str) -> AppResult<Option<ScheduleRow>> {
    conn.query_row(
        &format!("{SCHEDULE_SELECT} WHERE id = ?1"),
        params![id],
        row_to_schedule_row,
    )
    .optional()
    .map_err(AppError::from)
}

/// 按类型与模糊关键词列出；`kind` / `query` 传 None 表示不过滤。
pub fn list_schedule_rows(
    conn: &Connection,
    kind: Option<&str>,
    query_pattern: Option<&str>,
) -> AppResult<Vec<ScheduleRow>> {
    let mut statement = conn.prepare(&format!(
        "{SCHEDULE_SELECT}{SCHEDULE_FILTER}{SCHEDULE_ORDER}"
    ))?;
    let rows = statement
        .query_map(params![kind, query_pattern], row_to_schedule_row)?
        .collect::<Result<Vec<_>, _>>()?;
    Ok(rows)
}

pub fn delete_schedule_row(conn: &Connection, id: &str) -> AppResult<DeleteScheduleResult> {
    let row = find_schedule_row(conn, id)?.ok_or_else(|| AppError::NotFound(format!("日程 {id} 不存在")))?;
    conn.execute("DELETE FROM schedules WHERE id = ?1", params![id])?;
    Ok(DeleteScheduleResult {
        id: row.id,
        title: row.title,
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn like_pattern_escapes_wildcards() {
        assert_eq!(like_pattern("  "), None);
        assert_eq!(like_pattern("周会"), Some("%周会%".to_string()));
        assert_eq!(like_pattern("50%"), Some("%50\\%%".to_string()));
        assert_eq!(like_pattern("a_b"), Some("%a\\_b%".to_string()));
    }

    fn sample_row(repeat_rule_json: Option<&str>, extra_reminder_json: Option<&str>) -> ScheduleRow {
        ScheduleRow {
            id: "sched-broken".to_string(),
            kind: "todo".to_string(),
            title: "损坏数据".to_string(),
            detail: String::new(),
            start_at: Some(0),
            end_at: Some(60_000),
            trigger_kind: None,
            trigger_value: None,
            trigger_time: None,
            repeat_rule_json: repeat_rule_json.map(str::to_string),
            reminder_methods_json: "[]".to_string(),
            status: "open".to_string(),
            subtasks_json: "[]".to_string(),
            occurrence_overrides_json: "{}".to_string(),
            extra_reminder_json: extra_reminder_json.map(str::to_string),
            attachments_json: "[]".to_string(),
            created_at: 0,
            updated_at: 0,
        }
    }

    #[test]
    fn corrupted_repeat_rule_json_returns_error_with_schedule_id() {
        let err = sample_row(Some("{not json"), None)
            .into_record()
            .expect_err("损坏的重复规则不应静默降级为单次");
        let message = err.to_string();
        assert!(message.contains("sched-broken"), "{message}");
        assert!(message.contains("重复规则"), "{message}");
    }

    #[test]
    fn corrupted_extra_reminder_json_returns_error_with_schedule_id() {
        let err = sample_row(None, Some("{\"trigger\":123}"))
            .into_record()
            .expect_err("损坏的附加提醒不应静默丢弃");
        let message = err.to_string();
        assert!(message.contains("sched-broken"), "{message}");
        assert!(message.contains("附加提醒"), "{message}");
    }
}

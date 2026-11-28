//! 日程命令：列表、详情、增改删、状态与子任务切换、occurrence 展开、附件管理。
//!
//! 命令层只做参数归一化与枚举校验，业务规则全部由 `schedule::service` 承担。

use tauri::State;

use crate::AppState;
use crate::error::{AppError, AppResult};
use crate::schedule::service;
use crate::schedule::{
    DeleteScheduleResult, ScheduleInput, ScheduleKind, ScheduleOccurrence, ScheduleRecord,
    TodoStatus,
};

/// 解析类型参数；空串与纯空白按未传处理。
fn parse_kind(kind: Option<String>) -> AppResult<Option<ScheduleKind>> {
    match kind {
        None => Ok(None),
        Some(raw) => {
            let raw = raw.trim().to_string();
            if raw.is_empty() {
                return Ok(None);
            }
            ScheduleKind::from_db(&raw)
                .map(Some)
                .ok_or_else(|| AppError::InvalidInput(format!("参数 kind 取值非法: {raw}")))
        }
    }
}

fn parse_status(status: String) -> AppResult<TodoStatus> {
    TodoStatus::from_db(status.trim())
        .ok_or_else(|| AppError::InvalidInput(format!("参数 status 取值非法: {}", status.trim())))
}

#[tauri::command]
pub fn list_schedules(
    state: State<'_, AppState>,
    kind: Option<String>,
    query: Option<String>,
) -> AppResult<Vec<ScheduleRecord>> {
    let kind = parse_kind(kind)?;
    let query = query
        .map(|value| value.trim().to_string())
        .filter(|value| !value.is_empty());
    service::list_schedules(&state.db, kind, query.as_deref())
}

#[tauri::command]
pub fn search_schedules(
    state: State<'_, AppState>,
    query: String,
    limit: Option<u32>,
) -> AppResult<Vec<ScheduleRecord>> {
    let query = query.trim().to_string();
    if query.is_empty() {
        return Ok(Vec::new());
    }
    service::search_schedules(&state.db, &query, limit.unwrap_or(20) as usize)
}

#[tauri::command]
pub fn get_schedule(
    state: State<'_, AppState>,
    schedule_id: String,
) -> AppResult<ScheduleRecord> {
    service::get_schedule(&state.db, schedule_id.trim())
}

#[tauri::command]
pub fn create_schedule(
    state: State<'_, AppState>,
    input: ScheduleInput,
) -> AppResult<ScheduleRecord> {
    service::create_schedule(&state.db, &input)
}

#[tauri::command]
pub fn update_schedule(
    state: State<'_, AppState>,
    schedule_id: String,
    input: ScheduleInput,
) -> AppResult<ScheduleRecord> {
    service::update_schedule(&state.db, schedule_id.trim(), &input)
}

#[tauri::command]
pub fn delete_schedule(
    state: State<'_, AppState>,
    schedule_id: String,
) -> AppResult<DeleteScheduleResult> {
    service::delete_schedule(&state.db, &state.data_dir, schedule_id.trim())
}

#[tauri::command]
pub fn set_schedule_status(
    state: State<'_, AppState>,
    schedule_id: String,
    status: String,
    occurrence_start_at: Option<i64>,
) -> AppResult<ScheduleRecord> {
    let status = parse_status(status)?;
    service::set_schedule_status(
        &state.db,
        schedule_id.trim(),
        status,
        occurrence_start_at,
    )
}

#[tauri::command]
pub fn set_subtask_status(
    state: State<'_, AppState>,
    schedule_id: String,
    subtask_id: String,
    done: bool,
) -> AppResult<ScheduleRecord> {
    service::set_subtask_status(&state.db, schedule_id.trim(), subtask_id.trim(), done)
}

/// 展开某时间窗口内的全部 occurrence（含重复日程的动态展开）。
#[tauri::command]
pub fn list_schedule_occurrences(
    state: State<'_, AppState>,
    from: i64,
    to: i64,
    kind: Option<String>,
) -> AppResult<Vec<ScheduleOccurrence>> {
    let kind = parse_kind(kind)?;
    service::list_occurrences(&state.db, from, to, kind)
}

#[tauri::command]
pub fn add_schedule_attachment(
    state: State<'_, AppState>,
    schedule_id: String,
    file_path: String,
    name: Option<String>,
) -> AppResult<ScheduleRecord> {
    service::add_attachment(
        &state.db,
        &state.data_dir,
        schedule_id.trim(),
        file_path.trim(),
        name.as_deref(),
    )
}

#[tauri::command]
pub fn remove_schedule_attachment(
    state: State<'_, AppState>,
    schedule_id: String,
    attachment_id: String,
) -> AppResult<ScheduleRecord> {
    service::remove_attachment(
        &state.db,
        &state.data_dir,
        schedule_id.trim(),
        attachment_id.trim(),
    )
}

/// 用系统默认程序打开附件副本；目录不存在或文件缺失时报可读错误。
#[tauri::command]
pub fn open_schedule_attachment(
    state: State<'_, AppState>,
    schedule_id: String,
    attachment_id: String,
) -> AppResult<()> {
    let record = service::get_schedule(&state.db, schedule_id.trim())?;
    let path =
        service::attachment_abs_path(&state.data_dir, &record, attachment_id.trim())?;
    tauri_plugin_opener::open_path(path.to_string_lossy().into_owned(), None::<&str>)
        .map_err(|error| AppError::Internal(format!("打开附件失败: {error}")))
}

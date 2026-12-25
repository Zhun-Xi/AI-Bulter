//! 全历史列表命令：键集分页查询。

use tauri::State;

use crate::AppState;
use crate::error::AppResult;
use crate::history::query;
use crate::store::models::{HistoryPage, ListHistoryRoundsParams};

#[tauri::command]
pub fn list_history_rounds(
    state: State<'_, AppState>,
    params: ListHistoryRoundsParams,
) -> AppResult<HistoryPage> {
    state
        .db
        .with_conn(|conn| query::list_history_rounds(conn, &params))
}

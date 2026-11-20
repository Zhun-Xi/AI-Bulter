//! 应用元信息命令。

use tauri::State;

use crate::error::AppResult;
use crate::store::models::AppMeta;
use crate::AppState;

#[tauri::command]
pub fn get_app_meta(state: State<'_, AppState>) -> AppResult<AppMeta> {
    Ok(AppMeta {
        version: env!("CARGO_PKG_VERSION").to_string(),
        data_dir: state.data_dir.display().to_string(),
        platform: std::env::consts::OS.to_string(),
    })
}

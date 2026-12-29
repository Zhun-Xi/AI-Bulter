//! 应用内更新命令。下载 URL 与本地文件路径均由后端根据版本号解析，前端只传版本与开关。

use tauri::ipc::Channel;
use tauri::{AppHandle, State};

use crate::AppState;
use crate::error::{AppError, AppResult};
use crate::update::{
    InstallPreparation, UpdateCheckResult, UpdateEvent, UpdateManager, UpdateSettings,
};

#[tauri::command]
pub fn get_update_settings(
    state: State<'_, AppState>,
    updates: State<'_, UpdateManager>,
) -> UpdateSettings {
    updates.load_settings(&state.db)
}

#[tauri::command]
pub fn save_update_settings(
    state: State<'_, AppState>,
    updates: State<'_, UpdateManager>,
    settings: UpdateSettings,
) -> AppResult<UpdateSettings> {
    updates.save_settings(&state.db, settings)
}

#[tauri::command]
pub async fn check_app_update(
    app: AppHandle,
    state: State<'_, AppState>,
    updates: State<'_, UpdateManager>,
    force: Option<bool>,
) -> AppResult<UpdateCheckResult> {
    let current = app.package_info().version.to_string();
    updates.check(&state.db, &current, force.unwrap_or(true)).await
}

#[tauri::command]
pub async fn start_app_update_download(
    state: State<'_, AppState>,
    updates: State<'_, UpdateManager>,
    version: Option<String>,
    on_event: Channel<UpdateEvent>,
) -> AppResult<String> {
    updates
        .download(&state.db, version.as_deref(), on_event)
        .await
}

#[tauri::command]
pub fn cancel_app_update_download(updates: State<'_, UpdateManager>) {
    updates.cancel_download();
}

#[tauri::command]
pub async fn install_app_update(
    app: AppHandle,
    state: State<'_, AppState>,
    updates: State<'_, UpdateManager>,
    version: Option<String>,
) -> AppResult<InstallPreparation> {
    updates
        .prepare_install(&app, &state.db, version.as_deref())
        .await
}

/// 用系统默认浏览器打开 Release 详情页（限制域名，避免被当作任意协议跳转器）。
#[tauri::command]
pub fn open_app_update_release(url: String) -> AppResult<()> {
    let parsed = reqwest::Url::parse(&url)
        .map_err(|err| AppError::InvalidInput(format!("链接格式无效: {err}")))?;
    let host = parsed.host_str().unwrap_or_default().to_ascii_lowercase();
    if parsed.scheme() != "https" || (host != "github.com" && host != "gitee.com") {
        return Err(AppError::InvalidInput(
            "只允许打开 GitHub / Gitee 的 HTTPS Release 页面".to_string(),
        ));
    }
    tauri_plugin_opener::open_url(&url, None::<&str>)
        .map_err(|err| AppError::Internal(format!("无法打开浏览器: {err}")))
}

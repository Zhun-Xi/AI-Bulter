//! 插件管理命令：统一插件目录、启停、外部 MCP 增删改与测试。

use tauri::State;

use crate::AppState;
use crate::error::AppResult;
use crate::plugin::contract::{McpPluginInput, PluginTestResult, PluginView};

#[tauri::command]
pub async fn list_plugins(state: State<'_, AppState>) -> AppResult<Vec<PluginView>> {
    state.plugins.list_plugin_views(state.inner()).await
}

#[tauri::command]
pub async fn set_plugin_enabled(
    state: State<'_, AppState>,
    plugin_id: String,
    enabled: bool,
) -> AppResult<PluginView> {
    state
        .plugins
        .set_enabled(state.inner(), &plugin_id, enabled)
        .await
}

#[tauri::command]
pub async fn save_mcp_plugin(
    state: State<'_, AppState>,
    input: McpPluginInput,
) -> AppResult<PluginView> {
    state
        .plugins
        .save_mcp_plugin(state.inner(), input)
        .await
}

#[tauri::command]
pub fn delete_plugin(state: State<'_, AppState>, plugin_id: String) -> AppResult<()> {
    state.plugins.delete_plugin(state.inner(), &plugin_id)
}

#[tauri::command]
pub async fn test_plugin(
    state: State<'_, AppState>,
    plugin_id: String,
) -> AppResult<PluginTestResult> {
    state.plugins.test_plugin(state.inner(), &plugin_id).await
}

//! 插件管理命令：统一插件目录、启停、外部 MCP 增删改与测试。

use tauri::State;

use crate::AppState;
use crate::error::AppResult;
use crate::mcp::config::ToolLoading;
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

/// 修改外部工具集（MCP / 脚本）的工具加载策略（eager / on-demand）。
#[tauri::command]
pub async fn update_toolset_loading(
    state: State<'_, AppState>,
    plugin_id: String,
    tool_loading: ToolLoading,
) -> AppResult<PluginView> {
    state
        .plugins
        .update_toolset_loading(state.inner(), &plugin_id, tool_loading)
        .await
}

#[tauri::command]
pub async fn test_plugin(
    state: State<'_, AppState>,
    plugin_id: String,
) -> AppResult<PluginTestResult> {
    state.plugins.test_plugin(state.inner(), &plugin_id).await
}

/// 导入外部脚本文件为脚本插件（仅移动端开放）；同名脚本覆盖更新。
#[tauri::command]
pub async fn import_script_plugin(
    state: State<'_, AppState>,
    source_path: String,
    display_name: Option<String>,
) -> AppResult<PluginView> {
    let (row, _) = state
        .scripts
        .import_script(&state.db, &source_path, display_name.as_deref())?;
    state.plugins.bump_revision();
    state.plugins.plugin_view(state.inner(), &row.id).await
}

/// 删除脚本插件（同时清理常驻实例、受管文件与总表条目）。
#[tauri::command]
pub fn delete_script_plugin(
    state: State<'_, AppState>,
    script_id: String,
) -> AppResult<()> {
    state.scripts.delete_script(&state.db, &script_id)?;
    state.plugins.bump_revision();
    Ok(())
}

/// 查询脚本插件列表（面向前端的脚本管理接口，只返回 `source = "script"` 条目）。
#[tauri::command]
pub async fn list_script_plugins(state: State<'_, AppState>) -> AppResult<Vec<PluginView>> {
    if !state.scripts.platform().script_plugins_supported() {
        return Ok(Vec::new());
    }
    let views = state.plugins.list_plugin_views(state.inner()).await?;
    Ok(views
        .into_iter()
        .filter(|view| view.source == crate::plugin::contract::PluginSource::Script)
        .collect())
}

//! MCP 服务器配置命令：列表、保存、删除、启停与连通性测试。

use tauri::State;

use crate::AppState;
use crate::error::{AppError, AppResult};
use crate::mcp::config::{
    McpServerInput, McpServerTestResult, McpServerView, ToolLoading, derive_server_name,
    transport_to_json, validate_server_input,
};
use crate::session::now_millis;
use crate::store::mcp_store::{self, McpServerRow};

#[tauri::command]
pub fn list_mcp_servers(state: State<'_, AppState>) -> AppResult<Vec<McpServerView>> {
    let rows = state
        .db
        .with_conn(|conn| mcp_store::list_mcp_server_rows(conn))?;
    rows.iter().map(McpServerRow::to_view).collect()
}

/// 新增或更新服务器。内置条目只允许启停：名称与传输必须与库中一致。
#[tauri::command]
pub fn save_mcp_server(
    state: State<'_, AppState>,
    input: McpServerInput,
) -> AppResult<McpServerView> {
    let requested_id = input
        .id
        .as_deref()
        .map(str::trim)
        .filter(|value| !value.is_empty())
        .map(str::to_string);
    let (existing, all_rows) = state.db.with_conn(|conn| {
        let existing = match &requested_id {
            Some(server_id) => Some(
                mcp_store::find_mcp_server_row(conn, server_id)?
                    .ok_or_else(|| AppError::NotFound(format!("MCP 服务器 {server_id} 不存在")))?,
            ),
            None => None,
        };
        let all_rows = mcp_store::list_mcp_server_rows(conn)?;
        Ok((existing, all_rows))
    })?;

    validate_server_input(&input, existing.as_ref(), &all_rows)?;

    let now = now_millis();
    let is_builtin = existing.as_ref().map(|row| row.is_builtin).unwrap_or(false);
    let server_id = existing
        .as_ref()
        .map(|row| row.id.clone())
        .unwrap_or_else(|| uuid::Uuid::new_v4().to_string());
    let server_name = if is_builtin {
        // 内置条目的命名空间由 server_id 固定给出，不写短名。
        None
    } else if let Some(existing) = existing.as_ref() {
        // 编辑时保留已落库的短名（含旧数据的 None，继续按 id 回退），
        // 改名不影响模型可见工具名与审批规则键。
        existing.server_name.clone()
    } else {
        Some(derive_server_name(
            input.name.trim(),
            &server_id,
            &all_rows,
            None,
        ))
    };
    let row = McpServerRow {
        id: server_id,
        name: input.name.trim().to_string(),
        transport_json: transport_to_json(&input.transport)?,
        enabled: input
            .enabled
            .unwrap_or_else(|| existing.as_ref().map(|row| row.enabled).unwrap_or(false)),
        is_builtin,
        created_at: existing.as_ref().map(|row| row.created_at).unwrap_or(now),
        updated_at: now,
        server_name,
        tool_loading: if is_builtin {
            "eager".to_string()
        } else {
            input
                .tool_loading
                .unwrap_or_else(|| {
                    existing
                        .as_ref()
                        .map(|row| row.tool_loading_value())
                        .unwrap_or(ToolLoading::Eager)
                })
                .as_str()
                .to_string()
        },
        tool_timeout_ms: if is_builtin {
            None
        } else {
            input
                .tool_timeout_ms
                .or_else(|| existing.as_ref().and_then(|row| row.tool_timeout_ms))
        },
        startup_timeout_ms: if is_builtin {
            None
        } else {
            input
                .startup_timeout_ms
                .or_else(|| existing.as_ref().and_then(|row| row.startup_timeout_ms))
        },
    };
    let server_id = row.id.clone();
    if existing.is_some() {
        state
            .db
            .with_conn(|conn| mcp_store::update_mcp_server_row(conn, &row))?;
    } else {
        state
            .db
            .with_conn(|conn| mcp_store::insert_mcp_server_row(conn, &row))?;
    }
    state.mcp.invalidate(&server_id);

    read_server_view(&state, &server_id)
}

#[tauri::command]
pub fn delete_mcp_server(state: State<'_, AppState>, server_id: String) -> AppResult<()> {
    let row = state
        .db
        .with_conn(|conn| mcp_store::find_mcp_server_row(conn, &server_id))?
        .ok_or_else(|| AppError::NotFound(format!("MCP 服务器 {server_id} 不存在")))?;
    if row.is_builtin {
        return Err(AppError::InvalidInput("内置 MCP 服务器不允许删除".into()));
    }
    state
        .db
        .with_conn(|conn| mcp_store::delete_mcp_server_row(conn, &server_id))?;
    state.mcp.invalidate(&server_id);
    Ok(())
}

#[tauri::command]
pub fn set_mcp_server_enabled(
    state: State<'_, AppState>,
    server_id: String,
    enabled: bool,
) -> AppResult<McpServerView> {
    state
        .db
        .with_conn(|conn| mcp_store::set_mcp_server_enabled(conn, &server_id, enabled))?;
    state.mcp.invalidate(&server_id);
    read_server_view(&state, &server_id)
}

/// 连通性测试不修改配置；内置 Echo 直接返回工具信息，不建立真实连接。
#[tauri::command]
pub async fn test_mcp_server(
    state: State<'_, AppState>,
    server_id: String,
) -> AppResult<McpServerTestResult> {
    let row = state
        .db
        .with_conn(|conn| mcp_store::find_mcp_server_row(conn, &server_id))?
        .ok_or_else(|| AppError::NotFound(format!("MCP 服务器 {server_id} 不存在")))?;
    Ok(state.mcp.test_server(&row).await)
}

fn read_server_view(state: &AppState, server_id: &str) -> AppResult<McpServerView> {
    state
        .db
        .with_conn(|conn| mcp_store::find_mcp_server_row(conn, server_id))?
        .map(|row| row.to_view())
        .transpose()?
        .ok_or_else(|| AppError::Internal("保存后未能读回 MCP 服务器".into()))
}

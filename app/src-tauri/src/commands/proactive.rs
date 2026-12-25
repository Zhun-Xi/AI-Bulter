//! 主动服务命令：首页三态求值与诊断服务清单。

use tauri::State;

use crate::AppState;
use crate::error::{AppError, AppResult};
use crate::proactive::contract::{ProactiveHomeState, ProactiveServiceView, ProactiveTrigger};
use crate::proactive::matcher;

fn parse_trigger(trigger: &str) -> AppResult<ProactiveTrigger> {
    ProactiveTrigger::parse(trigger).ok_or_else(|| {
        AppError::InvalidInput(format!("未知的主动服务触发类型: {}", trigger.trim()))
    })
}

/// 纯查询 + 仅 `home_open` 可能写首开日期；provider 失败在匹配器内跳过规则，不抛整体错误。
#[tauri::command]
pub async fn resolve_proactive_home(
    state: State<'_, AppState>,
    trigger: String,
) -> AppResult<ProactiveHomeState> {
    let trigger = parse_trigger(&trigger)?;
    matcher::resolve_home_now(state.inner(), trigger).await
}

/// 管理/诊断：注册摘要（id / pluginId / name / description / enabled / dataKeys /
/// dataProviders / ruleCount）。
#[tauri::command]
pub fn list_proactive_services(state: State<'_, AppState>) -> AppResult<Vec<ProactiveServiceView>> {
    matcher::list_service_views(state.inner())
}

//! 流式对话命令：发送、重新生成、停止。
//!
//! 约束：绝不在 `.await` 期间持有数据库锁。树操作是同步短事务，
//! 网络流式结束后再次取锁一次性落库。

use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Arc;

use futures_util::StreamExt;
use tauri::ipc::Channel;
use tauri::State;

use crate::error::{AppError, AppResult};
use crate::llm::openai_compatible::OpenAiCompatibleProvider;
use crate::llm::prompt_builder;
use crate::llm::provider::{ChatProvider, ChatRequest};
use crate::llm::stream_event::ChatStreamEvent;
use crate::session::conversation_tree;
use crate::session::generation_registry::GenerationRegistry;
use crate::session::now_millis;
use crate::store::model_config_store;
use crate::store::models::{ConversationNode, NodeStatus, ToolCallPreview};
use crate::AppState;

use super::conversation::rename_default_conversation_title;
use super::with_conversation_repo;

struct ActiveModel {
    base_url: String,
    model: String,
    api_key: String,
    temperature: f64,
    max_tokens: Option<i64>,
}

fn resolve_active_model(
    state: &AppState,
    model_config_id: Option<&str>,
) -> AppResult<ActiveModel> {
    let config = match model_config_id {
        Some(config_id) => state
            .db
            .with_conn(|conn| model_config_store::find_model_config_row(conn, config_id))?
            .ok_or_else(|| AppError::NotFound(format!("模型配置 {config_id} 不存在")))?,
        None => state
            .db
            .with_conn(|conn| model_config_store::find_default_model_config_row(conn))?
            .ok_or(AppError::NotConfigured)?,
    };
    let api_key = state
        .secrets
        .get_api_key(&config.id)?
        .ok_or(AppError::NotConfigured)?;
    Ok(ActiveModel {
        base_url: config.base_url,
        model: config.model,
        api_key,
        temperature: config.temperature,
        max_tokens: config.max_tokens,
    })
}

struct StreamingTask<'a> {
    state: &'a AppState,
    provider: &'a OpenAiCompatibleProvider,
    conversation_id: &'a str,
    request_id: &'a str,
    request: ChatRequest,
    node: ConversationNode,
    stop_flag: Arc<AtomicBool>,
    on_event: &'a Channel<ChatStreamEvent>,
    demo_tool_call: Option<ToolCallPreview>,
}

#[tauri::command]
pub async fn send_message(
    state: State<'_, AppState>,
    conversation_id: Option<String>,
    content: String,
    request_id: String,
    is_temp: Option<bool>,
    demo_tool_call: Option<ToolCallPreview>,
    on_event: Channel<ChatStreamEvent>,
    model_config_id: Option<String>,
) -> AppResult<()> {
    let content = content.trim().to_string();
    if content.is_empty() {
        return Err(AppError::InvalidInput("消息内容不能为空".into()));
    }
    let app_state = state.inner();
    let is_temp = is_temp.unwrap_or(false);
    let existing_id = conversation_id.clone();

    // 用户可见校验顺序：会话存在 → 模型可用；之后才注册与落库。
    if let Some(existing_id) = existing_id.as_deref() {
        with_conversation_repo(app_state, existing_id, |repo| {
            repo.load_summary(existing_id).map(|_| ())
        })?;
    }
    let model = resolve_active_model(app_state, model_config_id.as_deref())?;
    let provider = OpenAiCompatibleProvider::new(model.base_url.clone(), model.api_key.clone())?;

    let target_id = conversation_id.clone().unwrap_or_else(|| {
        if is_temp {
            crate::session::new_temp_conversation_id()
        } else {
            uuid::Uuid::new_v4().to_string()
        }
    });
    // 按会话互斥：同一会话的校验、注册与首个节点写入串行化。
    let stop_flag = app_state.generation.register(&request_id, &target_id)?;

    let prepared = prepare_send_exchange(
        app_state,
        existing_id.as_deref(),
        &target_id,
        is_temp,
        &content,
    );
    let (conversation_id, user_node, assistant_node, context) = match prepared {
        Ok(value) => value,
        Err(err) => {
            app_state.generation.remove(&request_id);
            return Err(err);
        }
    };
    if existing_id.is_some()
        && let Err(err) = rename_default_conversation_title(app_state, &conversation_id, &content)
    {
        tracing::warn!(conversation_id = %conversation_id, error = %err, "更新会话标题失败");
    }

    let _ = on_event.send(ChatStreamEvent::Started {
        request_id: request_id.clone(),
        conversation_id: conversation_id.clone(),
        user_node_id: user_node.id.clone(),
        assistant_node_id: assistant_node.id.clone(),
    });

    let task = StreamingTask {
        state: app_state,
        provider: &provider,
        conversation_id: &conversation_id,
        request_id: &request_id,
        request: ChatRequest {
            model: model.model,
            messages: prompt_builder::build_chat_messages(&context),
            temperature: model.temperature,
            max_tokens: model.max_tokens,
            stream: true,
        },
        node: assistant_node,
        stop_flag,
        on_event: &on_event,
        demo_tool_call,
    };
    let result = run_streaming(task).await;
    // 终态事件发送前已释放占用；这里兜底落库失败等提前返回的路径。
    app_state.generation.remove(&request_id);
    result
}

/// 会话不存在时由后端创建：持久化会话与临时会话都只在此处落库。
fn prepare_send_exchange(
    state: &AppState,
    existing_id: Option<&str>,
    target_id: &str,
    is_temp: bool,
    content: &str,
) -> AppResult<(String, ConversationNode, ConversationNode, Vec<ConversationNode>)> {
    if let Some(conversation_id) = existing_id {
        return with_conversation_repo(state, conversation_id, |repo| {
            let (user, assistant, context) =
                conversation_tree::append_exchange(repo, conversation_id, content)?;
            Ok((conversation_id.to_string(), user, assistant, context))
        });
    }

    let (user, assistant) = conversation_tree::prepare_exchange(target_id, content);
    let nodes = vec![user.clone(), assistant.clone()];
    let derived_title = crate::session::derive_title_from_content(content);
    let title = if derived_title.is_empty() {
        crate::session::DEFAULT_CONVERSATION_TITLE.to_string()
    } else {
        derived_title
    };
    if is_temp {
        state.temp_sessions.create_session_with_nodes(
            target_id,
            &title,
            &nodes,
            Some(&assistant.id),
        )?;
        return Ok((target_id.to_string(), user, assistant, nodes));
    }
    state.db.with_conn(|conn| {
        crate::store::conversation_store::create_conversation_with_nodes_in_db(
            conn,
            target_id,
            &title,
            &nodes,
            Some(&assistant.id),
        )
    })?;
    Ok((target_id.to_string(), user, assistant, nodes))
}

#[tauri::command]
pub async fn regenerate_message(
    state: State<'_, AppState>,
    conversation_id: String,
    assistant_node_id: String,
    request_id: String,
    demo_tool_call: Option<ToolCallPreview>,
    on_event: Channel<ChatStreamEvent>,
    model_config_id: Option<String>,
) -> AppResult<()> {
    let app_state = state.inner();
    let model = resolve_active_model(app_state, model_config_id.as_deref())?;
    let provider = OpenAiCompatibleProvider::new(model.base_url.clone(), model.api_key.clone())?;

    let stop_flag = app_state.generation.register(&request_id, &conversation_id)?;
    let prepared = with_conversation_repo(app_state, &conversation_id, |repo| {
        let node =
            conversation_tree::regenerate_sibling(repo, &conversation_id, &assistant_node_id)?;
        let context = conversation_tree::load_context_path(repo, &conversation_id)?;
        Ok((node, context))
    });
    let (assistant_node, context) = match prepared {
        Ok(value) => value,
        Err(err) => {
            app_state.generation.remove(&request_id);
            return Err(err);
        }
    };

    let _ = on_event.send(ChatStreamEvent::Started {
        request_id: request_id.clone(),
        conversation_id: conversation_id.clone(),
        user_node_id: assistant_node.parent_id.clone().unwrap_or_default(),
        assistant_node_id: assistant_node.id.clone(),
    });

    let task = StreamingTask {
        state: app_state,
        provider: &provider,
        conversation_id: &conversation_id,
        request_id: &request_id,
        request: ChatRequest {
            model: model.model,
            messages: prompt_builder::build_chat_messages(&context),
            temperature: model.temperature,
            max_tokens: model.max_tokens,
            stream: true,
        },
        node: assistant_node,
        stop_flag,
        on_event: &on_event,
        demo_tool_call,
    };
    let result = run_streaming(task).await;
    // 终态事件发送前已释放占用；这里兜底落库失败等提前返回的路径。
    app_state.generation.remove(&request_id);
    result
}

#[tauri::command]
pub fn stop_generation(state: State<'_, AppState>, request_id: String) -> AppResult<()> {
    if !state.generation.request_stop(&request_id) {
        tracing::debug!(request_id = %request_id, "停止请求对应的生成任务不存在");
    }
    Ok(())
}

async fn run_streaming(mut task: StreamingTask<'_>) -> AppResult<()> {
    let mut content = String::new();
    let mut failure: Option<String> = None;
    let mut stopped = false;

    match task.provider.send_stream(task.request.clone()).await {
        Ok(mut stream) => loop {
            if task.stop_flag.load(Ordering::SeqCst) {
                stopped = true;
                break;
            }
            match stream.next().await {
                Some(Ok(text)) => {
                    if text.is_empty() {
                        continue;
                    }
                    content.push_str(&text);
                    let _ = task.on_event.send(ChatStreamEvent::Delta { text });
                }
                Some(Err(err)) => {
                    failure = Some(err.to_string());
                    break;
                }
                None => break,
            }
        },
        Err(err) => failure = Some(err.to_string()),
    }

    let status = if failure.is_some() {
        NodeStatus::Error
    } else if stopped {
        NodeStatus::Interrupted
    } else {
        NodeStatus::Complete
    };
    task.node.content = content.clone();
    task.node.status = status;
    task.node.updated_at = now_millis();
    task.node.generation_meta = match &failure {
        Some(message) => serde_json::json!({ "error": message }),
        None if stopped => serde_json::json!({ "interrupted": true }),
        None => serde_json::json!({}),
    };
    task.node.error_message = failure.clone();
    if let Some(tool_call) = task.demo_tool_call.take() {
        task.node.tool_calls.push(tool_call);
    }

    let conversation_id = task.conversation_id.to_string();
    let node = task.node.clone();
    let state = task.state;
    with_conversation_repo(state, &conversation_id, |repo| {
        repo.save_node(&conversation_id, &node)
    })?;

    tracing::info!(
        conversation_id = %conversation_id,
        assistant_node_id = %node.id,
        status = status.as_str(),
        "生成结束"
    );

    emit_terminal_event(
        &task.state.generation,
        task.request_id,
        status,
        content,
        failure,
        |event| {
            let _ = task.on_event.send(event);
        },
    );
    Ok(())
}

/// 先释放会话占用，再发终态事件：保证「收到 Done/Error 后即可发起新请求」。
fn emit_terminal_event(
    generation: &GenerationRegistry,
    request_id: &str,
    status: NodeStatus,
    content: String,
    failure: Option<String>,
    send_event: impl FnOnce(ChatStreamEvent),
) {
    generation.remove(request_id);
    match status {
        NodeStatus::Error => {
            let message = failure.unwrap_or_else(|| "生成失败".to_string());
            send_event(ChatStreamEvent::Error { message });
        }
        _ => send_event(ChatStreamEvent::Done { status, content }),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::llm::secret_store::SecretStore;
    use crate::session::generation_registry::GenerationRegistry;
    use crate::session::temp_session_store::TempSessionStore;
    use crate::store::db::Database;
    use crate::store::migration;

    fn test_state() -> AppState {
        let database = Database::open_in_memory().expect("内存库打开失败");
        database
            .with_conn(|conn| -> AppResult<()> {
                migration::run_migrations(conn)?;
                Ok(())
            })
            .expect("迁移失败");
        AppState {
            db: database,
            temp_sessions: TempSessionStore::new(),
            generation: GenerationRegistry::new(),
            secrets: SecretStore::new(),
            data_dir: std::path::PathBuf::from("."),
        }
    }

    #[test]
    fn resolve_active_model_without_default_reports_not_configured() {
        let state = test_state();
        assert!(matches!(
            resolve_active_model(&state, None),
            Err(AppError::NotConfigured)
        ));
    }

    #[test]
    fn resolve_active_model_with_unknown_id_reports_not_found() {
        let state = test_state();
        assert!(matches!(
            resolve_active_model(&state, Some("missing-config")),
            Err(AppError::NotFound(_))
        ));
    }

    #[test]
    fn terminal_event_is_sent_after_generation_slot_released() {
        let registry = GenerationRegistry::new();
        registry.register("req-1", "conv-1").expect("注册失败");

        let slot_free_when_done = std::cell::Cell::new(false);
        let new_request_accepted = std::cell::Cell::new(false);
        emit_terminal_event(
            &registry,
            "req-1",
            NodeStatus::Complete,
            "回复".to_string(),
            None,
            |event| {
                slot_free_when_done.set(!registry.is_running("req-1"));
                new_request_accepted.set(
                    matches!(event, ChatStreamEvent::Done { .. })
                        && registry.register("req-2", "conv-1").is_ok(),
                );
            },
        );
        assert!(slot_free_when_done.get(), "Done 发出时应已释放会话占用");
        assert!(
            new_request_accepted.get(),
            "Done 之后应能立即接受同一会话的新请求"
        );

        // 错误终态同样先释放占用，再发 Error。
        registry.register("req-3", "conv-2").expect("注册失败");
        let released_on_error = std::cell::Cell::new(false);
        emit_terminal_event(
            &registry,
            "req-3",
            NodeStatus::Error,
            String::new(),
            Some("生成失败".to_string()),
            |event| {
                released_on_error.set(
                    matches!(event, ChatStreamEvent::Error { .. }) && !registry.is_running("req-3"),
                );
            },
        );
        assert!(released_on_error.get(), "Error 发出时应已释放会话占用");
    }
}

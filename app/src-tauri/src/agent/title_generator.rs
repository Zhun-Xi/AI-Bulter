//! 会话自动话题命名：首轮回答结束后在后台静默生成话题标题。
//!
//! 约束：
//! - 只在标题来源仍为 [`TitleSource::Derived`] 时生效；用户手动改名（`Manual`）或
//!   已生成（`Generated`）的标题绝不覆盖；
//! - 独立异步任务调用摘要/主模型，不阻塞对话命令收尾；
//! - 失败只记 debug 日志并保留派生标题，不向界面弹任何提示；
//! - 成功后发出 [`CONVERSATION_TITLE_UPDATED_EVENT`]，前端只刷新会话列表。

use std::time::Duration;

use serde::Serialize;
use tauri::{AppHandle, Emitter, Manager};

use crate::llm::provider::{ChatMessage, ChatRequest};
use crate::session::session_registry::SessionRegistry;
use crate::session::{TITLE_MAX_CHARS, TitleSource};
use crate::store::models::ChatRole;
use crate::store::{conversation_store, node_store};

use super::agent_loop::SummaryModelTarget;
use super::thinking_summary::extract_once_response_text;

pub const CONVERSATION_TITLE_UPDATED_EVENT: &str = "conversation-title-updated";
/// 后台话题命名是低优先级任务：超时即放弃，不影响本轮对话已经完成的状态。
const TITLE_CALL_TIMEOUT: Duration = Duration::from_secs(20);
const USER_EXCERPT_MAX_CHARS: usize = 1500;
const ASSISTANT_EXCERPT_MAX_CHARS: usize = 2500;

const TITLE_SYSTEM_PROMPT: &str = "你是会话标题生成器。请根据用户的问题和助手的回答，概括这段对话的话题。\
要求：\n\
1. 只输出一个简洁的中文标题，6 到 16 个字；不要加引号、句号、「标题：」前缀或 Markdown。\n\
2. 标题要具体体现用户真正想做的事或讨论的对象，不要用「关于……的问题」这类空泛表达。\n\
3. 不要回答对话里的问题，不要输出任何解释，只输出标题本身。";

/// 自动话题命名完成后发给前端的轻量事件；前端据此刷新会话列表/页头。
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ConversationTitleUpdated {
    pub conversation_id: String,
    pub title: String,
}

/// 在后台启动自动话题命名。调用方只在助手回答正常完成后调用；是否真正执行由任务内
/// 读取到的标题来源决定（用户已手动改名或已生成过则直接跳过）。
pub fn spawn_auto_title(
    app: AppHandle,
    target: SummaryModelTarget,
    conversation_id: String,
    assistant_node_id: String,
) {
    tauri::async_runtime::spawn(async move {
        if let Err(err) = run_auto_title(app, target, conversation_id, assistant_node_id).await {
            tracing::debug!(error = %err, "自动话题命名任务提前结束");
        }
    });
}

async fn run_auto_title(
    app: AppHandle,
    target: SummaryModelTarget,
    conversation_id: String,
    assistant_node_id: String,
) -> crate::error::AppResult<()> {
    let state = app.state::<crate::AppState>();
    let app_state = state.inner();
    if !title_pending(app_state, &conversation_id)? {
        return Ok(());
    }
    let Some((user_prompt, assistant_reply)) =
        load_round_text(app_state, &conversation_id, &assistant_node_id)?
    else {
        return Ok(());
    };
    if user_prompt.trim().is_empty() || assistant_reply.trim().is_empty() {
        return Ok(());
    }
    let Some(title) = generate_title(&target, &user_prompt, &assistant_reply).await else {
        return Ok(());
    };
    if let Some(applied) = apply_generated_title(app_state, &conversation_id, &title)? {
        let _ = app.emit(
            CONVERSATION_TITLE_UPDATED_EVENT,
            ConversationTitleUpdated {
                conversation_id,
                title: applied,
            },
        );
    }
    Ok(())
}

/// 标题是否仍处于「等待自动命名」状态。
fn title_pending(
    state: &crate::AppState,
    conversation_id: &str,
) -> crate::error::AppResult<bool> {
    if SessionRegistry::is_temp_id(conversation_id) {
        return Ok(
            state.temp_sessions.title_source(conversation_id)? == Some(TitleSource::Derived)
        );
    }
    let source = state
        .db
        .with_conn(|conn| conversation_store::find_title_source(conn, conversation_id))?;
    Ok(source == Some(TitleSource::Derived))
}

/// 读取本轮的用户 prompt 与助手回答（来自已落库的节点，避免依赖命令层变量所有权）。
fn load_round_text(
    state: &crate::AppState,
    conversation_id: &str,
    assistant_node_id: &str,
) -> crate::error::AppResult<Option<(String, String)>> {
    if SessionRegistry::is_temp_id(conversation_id) {
        let Ok(session) = state.temp_sessions.find_session(conversation_id) else {
            return Ok(None);
        };
        let Some(assistant) = session
            .nodes
            .iter()
            .find(|node| node.id == assistant_node_id)
        else {
            return Ok(None);
        };
        let prompt = assistant
            .parent_id
            .as_deref()
            .and_then(|parent_id| session.nodes.iter().find(|node| node.id == parent_id))
            .map(|node| node.content.clone())
            .unwrap_or_default();
        return Ok(Some((prompt, assistant.content.clone())));
    }

    state.db.with_conn(|conn| {
        let Some(assistant) =
            node_store::find_node_by_id(conn, conversation_id, assistant_node_id)?
        else {
            return Ok(None);
        };
        let prompt = match assistant.parent_id.as_deref() {
            Some(parent_id) => node_store::find_node_by_id(conn, conversation_id, parent_id)?
                .map(|node| node.content)
                .unwrap_or_default(),
            None => String::new(),
        };
        Ok(Some((prompt, assistant.content)))
    })
}

/// 仅当标题来源仍为 `derived` 时落库并标记 `generated`；返回实际写入的标题。
fn apply_generated_title(
    state: &crate::AppState,
    conversation_id: &str,
    title: &str,
) -> crate::error::AppResult<Option<String>> {
    let applied = if SessionRegistry::is_temp_id(conversation_id) {
        state
            .temp_sessions
            .apply_generated_title(conversation_id, title)?
    } else {
        state.db.with_conn(|conn| {
            conversation_store::apply_generated_title_in_db(conn, conversation_id, title)
        })?
    };
    Ok(applied.then(|| title.to_string()))
}

/// 调用侧任务模型生成话题标题；失败、超时或清洗后为空都返回 `None`。
pub async fn generate_title(
    target: &SummaryModelTarget,
    user_prompt: &str,
    assistant_reply: &str,
) -> Option<String> {
    let user_excerpt = take_chars(user_prompt.trim(), USER_EXCERPT_MAX_CHARS);
    let reply_excerpt = take_chars(assistant_reply.trim(), ASSISTANT_EXCERPT_MAX_CHARS);
    let request = ChatRequest {
        model: target.model.clone(),
        messages: vec![
            ChatMessage {
                role: ChatRole::System,
                content: Some(TITLE_SYSTEM_PROMPT.to_string()),
                media: Vec::new(),
                tool_calls: None,
                tool_call_id: None,
            },
            ChatMessage {
                role: ChatRole::User,
                content: Some(format!(
                    "用户：{user_excerpt}\n\n助手：{reply_excerpt}"
                )),
                media: Vec::new(),
                tool_calls: None,
                tool_call_id: None,
            },
        ],
        temperature: 0.3,
        max_tokens: Some(64),
        stream: false,
        tools: None,
        tool_choice: Some("none".to_string()),
        reasoning: None,
        extra_params: target.extra_params.clone(),
    };

    let result = tokio::time::timeout(TITLE_CALL_TIMEOUT, target.provider.send_once(request)).await;
    let raw = match result {
        Ok(Ok(raw)) => raw,
        Ok(Err(err)) => {
            tracing::debug!(error = %err, "自动话题命名模型调用失败，保留派生标题");
            return None;
        }
        Err(_) => {
            tracing::debug!("自动话题命名模型调用超时，保留派生标题");
            return None;
        }
    };
    extract_once_response_text(&raw).and_then(|text| clean_generated_title(&text))
}

fn take_chars(text: &str, max_chars: usize) -> String {
    if text.chars().count() <= max_chars {
        return text.to_string();
    }
    text.chars().take(max_chars).collect()
}

/// 清洗模型输出：取第一行、去掉标题前缀/包裹符号/句末标点，并限制在既有标题长度上限内。
fn clean_generated_title(raw: &str) -> Option<String> {
    let line = raw
        .lines()
        .map(|line| line.trim().trim_start_matches(['#', '*', ' ', '\t']).trim_end_matches(['*', '#', ' ']))
        .find(|line| !line.is_empty())?;
    let mut title = line;
    for prefix in ["标题：", "标题:", "话题：", "话题:", "Title:", "title:"] {
        if let Some(rest) = title.strip_prefix(prefix) {
            title = rest.trim();
            break;
        }
    }
    let title = title
        .trim_matches(['"', '\'', '“', '”', '‘', '’', '「', '」', '『', '』', '《', '》', '*', '#', ' '])
        .trim_end_matches(['。', '.', '！', '!', '？', '?', '；', ';', '，', ','])
        .trim();
    if title.is_empty() {
        return None;
    }
    let collapsed = title.split_whitespace().collect::<Vec<_>>().join(" ");
    let title: String = collapsed.chars().take(TITLE_MAX_CHARS).collect();
    if title.is_empty() { None } else { Some(title) }
}

#[cfg(test)]
mod tests {
    use std::future::Future;
    use std::pin::Pin;
    use std::sync::Arc;

    use super::*;
    use crate::error::{AppError, AppResult};
    use crate::llm::provider::{ChatEventStream, ChatProvider};
    use crate::store::db::Database;
    use crate::store::migration;
    use crate::session::temp_session_store::TempSessionStore;

    struct FakeTitleProvider {
        reply: Result<String, String>,
    }

    impl ChatProvider for FakeTitleProvider {
        fn provider_id(&self) -> &'static str {
            "fake-title"
        }

        fn send_stream(
            &self,
            _request: ChatRequest,
        ) -> Pin<Box<dyn Future<Output = AppResult<ChatEventStream>> + Send + '_>> {
            Box::pin(async { Err(AppError::Internal("not used".into())) })
        }

        fn send_once(
            &self,
            _request: ChatRequest,
        ) -> Pin<Box<dyn Future<Output = AppResult<String>> + Send + '_>> {
            let reply = self.reply.clone();
            Box::pin(async move {
                match reply {
                    Ok(raw) => Ok(raw),
                    Err(message) => Err(AppError::Llm(message)),
                }
            })
        }
    }

    fn fake_target(reply: Result<String, String>) -> SummaryModelTarget {
        SummaryModelTarget {
            provider: Arc::new(FakeTitleProvider { reply }),
            model: "title-model".into(),
            extra_params: Default::default(),
        }
    }

    #[test]
    fn cleans_generated_title_wrappers_prefix_and_punctuation() {
        assert_eq!(
            clean_generated_title("「文件夹授权指引。」"),
            Some("文件夹授权指引".to_string())
        );
        assert_eq!(
            clean_generated_title("**标题：英语学习通测试安排**"),
            Some("英语学习通测试安排".to_string())
        );
        assert_eq!(
            clean_generated_title("  第一行是标题  \n第二行是解释"),
            Some("第一行是标题".to_string())
        );
        assert_eq!(clean_generated_title("   \n  "), None);
        let long = "一".repeat(40);
        assert_eq!(
            clean_generated_title(&long).map(|title| title.chars().count()),
            Some(TITLE_MAX_CHARS)
        );
    }

    #[tokio::test]
    async fn generate_title_parses_chat_completion_response() {
        let target = fake_target(Ok(
            r#"{"choices":[{"message":{"content":"\"英语学习通测试安排。\""}}]}"#.to_string(),
        ));
        let title = generate_title(&target, "我今天要完成英语学习通测试", "我查了一下日程")
            .await;
        assert_eq!(title.as_deref(), Some("英语学习通测试安排"));
    }

    #[tokio::test]
    async fn generate_title_returns_none_when_model_fails_or_output_invalid() {
        let failing = fake_target(Err("timeout".into()));
        assert_eq!(generate_title(&failing, "你好", "你好").await, None);
        let empty = fake_target(Ok("{\"choices\":[]}".to_string()));
        assert_eq!(generate_title(&empty, "你好", "你好").await, None);
    }

    #[test]
    fn generated_title_only_overwrites_derived_source() {
        let database = Database::open_in_memory().expect("内存库打开失败");
        database
            .with_conn(|conn| migration::run_migrations(conn))
            .expect("迁移失败");
        let summary = database
            .with_conn(|conn| conversation_store::create_conversation_in_db(conn, "初始派生标题"))
            .expect("创建会话失败");
        let id = summary.id;

        assert!(database
            .with_conn(|conn| conversation_store::apply_generated_title_in_db(conn, &id, "自动话题"))
            .unwrap());
        let stored = database
            .with_conn(|conn| conversation_store::find_conversation_summary(conn, &id))
            .unwrap()
            .unwrap();
        assert_eq!(stored.title, "自动话题");
        assert_eq!(
            database
                .with_conn(|conn| conversation_store::find_title_source(conn, &id))
                .unwrap(),
            Some(TitleSource::Generated)
        );
        // 已生成过的标题不会被后续自动任务再次覆盖。
        assert!(!database
            .with_conn(|conn| conversation_store::apply_generated_title_in_db(conn, &id, "新话题"))
            .unwrap());

        // 用户手动改名后来源变为 manual，后续自动任务不得覆盖。
        database
            .with_conn(|conn| conversation_store::rename_conversation_in_db(conn, &id, "我的标题"))
            .unwrap();
        assert_eq!(
            database
                .with_conn(|conn| conversation_store::find_title_source(conn, &id))
                .unwrap(),
            Some(TitleSource::Manual)
        );
        assert!(!database
            .with_conn(|conn| conversation_store::apply_generated_title_in_db(conn, &id, "自动话题"))
            .unwrap());
        let stored = database
            .with_conn(|conn| conversation_store::find_conversation_summary(conn, &id))
            .unwrap()
            .unwrap();
        assert_eq!(stored.title, "我的标题");
    }

    #[test]
    fn temp_session_title_source_guards_manual_rename() {
        let store = TempSessionStore::new();
        store
            .create_session_with_nodes("tmp_1", "初始派生标题", &[], None)
            .unwrap();
        assert_eq!(
            store.title_source("tmp_1").unwrap(),
            Some(TitleSource::Derived)
        );
        assert!(store.apply_generated_title("tmp_1", "自动话题").unwrap());
        assert_eq!(
            store.find_session("tmp_1").unwrap().summary.title,
            "自动话题"
        );
        assert_eq!(
            store.title_source("tmp_1").unwrap(),
            Some(TitleSource::Generated)
        );

        store.rename_session("tmp_1", "我的标题").unwrap();
        assert!(!store.apply_generated_title("tmp_1", "自动话题").unwrap());
        assert_eq!(
            store.find_session("tmp_1").unwrap().summary.title,
            "我的标题"
        );
    }
}

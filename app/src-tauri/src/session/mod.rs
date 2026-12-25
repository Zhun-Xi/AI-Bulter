//! 会话域：会话树内核、临时会话、会话路由与生成任务注册表。

pub mod conversation_tree;
pub mod conversion;
pub mod generation_registry;
pub mod node_status;
pub mod repository;
pub mod session_registry;
pub mod temp_session_store;

pub const DEFAULT_CONVERSATION_TITLE: &str = "新会话";
pub const TEMP_ID_PREFIX: &str = "tmp_";
pub const TITLE_MAX_CHARS: usize = 20;

/// 会话标题来源：决定后台自动话题命名任务能否覆盖当前标题。
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum TitleSource {
    /// 首条消息前 20 字派生（或默认标题）；等待后台生成正式话题标题。
    Derived,
    /// 后台模型自动生成的话题标题；不再重复覆盖。
    Generated,
    /// 用户手动重命名；后台任务绝不覆盖。
    Manual,
}

impl TitleSource {
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::Derived => "derived",
            Self::Generated => "generated",
            Self::Manual => "manual",
        }
    }

    pub fn from_db(value: &str) -> Self {
        match value {
            "derived" => Self::Derived,
            "generated" => Self::Generated,
            _ => Self::Manual,
        }
    }
}

/// 首条用户消息生成标题：取前 20 个字符。
pub fn derive_title_from_content(content: &str) -> String {
    content.trim().chars().take(TITLE_MAX_CHARS).collect()
}

pub fn now_millis() -> i64 {
    chrono::Utc::now().timestamp_millis()
}

pub fn new_node_id() -> String {
    uuid::Uuid::new_v4().to_string()
}

/// 临时会话 id 由后端统一生成，保证注册表与实际会话 id 一致。
pub fn new_temp_conversation_id() -> String {
    format!("{TEMP_ID_PREFIX}{}", uuid::Uuid::new_v4())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn derive_title_takes_first_twenty_chars() {
        assert_eq!(derive_title_from_content("  你好  "), "你好");
        let long = "一".repeat(30);
        let title = derive_title_from_content(&long);
        assert_eq!(title.chars().count(), TITLE_MAX_CHARS);
        assert_eq!(derive_title_from_content(""), "");
    }
}

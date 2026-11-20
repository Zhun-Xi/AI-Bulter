//! 会话路由：统一按 id 前缀判断会话存放位置。

use super::TEMP_ID_PREFIX;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ConversationKind {
    Persistent,
    Temporary,
}

pub struct SessionRegistry;

impl SessionRegistry {
    pub fn is_temp_id(conversation_id: &str) -> bool {
        conversation_id.starts_with(TEMP_ID_PREFIX)
    }

    pub fn resolve_kind(conversation_id: &str) -> ConversationKind {
        if Self::is_temp_id(conversation_id) {
            ConversationKind::Temporary
        } else {
            ConversationKind::Persistent
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn resolves_conversation_kind_by_prefix() {
        assert!(SessionRegistry::is_temp_id("tmp_123"));
        assert!(!SessionRegistry::is_temp_id(
            "2b6f8c1e-0000-0000-0000-000000000000"
        ));
        assert_eq!(
            SessionRegistry::resolve_kind("tmp_abc"),
            ConversationKind::Temporary
        );
        assert_eq!(
            SessionRegistry::resolve_kind("abc"),
            ConversationKind::Persistent
        );
    }
}

//! 上下文预算：粗略 token 估算与压缩阈值。
//!
//! 估算不追求与具体分词器一致，只用于判断「是否值得压缩」。
//! 经验系数：CJK 字符约 1 token/字，其余字符约 0.3 token/字符；
//! 每条消息还有固定的角色与分隔开销。

use crate::llm::provider::ChatMessage;

/// `max_tokens` 未配置时的默认输出预留。
pub const DEFAULT_OUTPUT_RESERVE_TOKENS: i64 = 4096;
/// 可用预算下限，避免极小上下文窗口算出 0 或负数。
pub const MIN_USABLE_TOKENS: usize = 1024;
/// 微压缩阈值占可用预算的比例（百分比）。
const MICRO_THRESHOLD_PERCENT: usize = 70;
/// 摘要压缩阈值占可用预算的比例（百分比）。
const AUTO_THRESHOLD_PERCENT: usize = 85;
/// 每条消息的固定开销（角色标记、分隔符等）。
const MESSAGE_OVERHEAD_TOKENS: usize = 4;
/// 单张图片的保守 token 估算。
///
/// 主流视觉模型按图块计费，一张 1024×1024 量级的图通常在 800–1600 token 之间，
/// 取 1000 作为中间值。只用于判断「是否值得压缩」，不需要与厂商精确对齐。
const IMAGE_TOKENS: usize = 1000;
/// 视频按等效图片帧数折算：短视频采样几帧就够，长视频再高也没有意义。
const VIDEO_EQUIVALENT_IMAGES: usize = 8;

/// 估算文本 token 数：CJK 字符按 1、其他字符按 0.3，向上取整；空串为 0。
pub fn estimate_text_tokens(text: &str) -> usize {
    let mut total = 0.0_f64;
    for ch in text.chars() {
        total += if is_cjk(ch) { 1.0 } else { 0.3 };
    }
    total.ceil() as usize
}

/// 估算单条消息的 token 数：文本、工具调用参数与媒体 + 固定开销。
pub fn estimate_message_tokens(message: &ChatMessage) -> usize {
    let mut total = MESSAGE_OVERHEAD_TOKENS;
    if let Some(content) = message.content.as_deref() {
        total += estimate_text_tokens(content);
    }
    if let Some(tool_calls) = message.tool_calls.as_ref() {
        for call in tool_calls {
            total += estimate_text_tokens(&call.name);
            total += estimate_text_tokens(&call.arguments);
        }
    }
    if let Some(tool_call_id) = message.tool_call_id.as_deref() {
        total += estimate_text_tokens(tool_call_id);
    }
    // 媒体不占字符数，但确实吃上下文：漏算会让多图请求直接撞上厂商上限，
    // 而且压缩机制完全不触发（估算为 0）。
    for media in &message.media {
        total += if media.kind == "video" {
            IMAGE_TOKENS * VIDEO_EQUIVALENT_IMAGES
        } else {
            IMAGE_TOKENS
        };
    }
    total
}

/// 估算整组消息的 token 数。
pub fn estimate_messages_tokens(messages: &[ChatMessage]) -> usize {
    messages
        .iter()
        .map(estimate_message_tokens)
        .fold(0usize, usize::saturating_add)
}

/// 压缩阈值：可用预算是「上下文窗口 − 输出预留」，微压缩 70%、摘要 85%。
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct BudgetThresholds {
    pub usable_tokens: usize,
    pub micro_threshold: usize,
    pub auto_threshold: usize,
}

impl BudgetThresholds {
    /// `max_tokens` 为输出预留；未配置或非正数时使用默认 4096。
    pub fn from_model(context_window: i64, max_tokens: Option<i64>) -> Self {
        let reserve = match max_tokens {
            Some(value) if value > 0 => value,
            _ => DEFAULT_OUTPUT_RESERVE_TOKENS,
        };
        let usable = (context_window - reserve).max(MIN_USABLE_TOKENS as i64) as usize;
        Self {
            usable_tokens: usable,
            micro_threshold: usable * MICRO_THRESHOLD_PERCENT / 100,
            auto_threshold: usable * AUTO_THRESHOLD_PERCENT / 100,
        }
    }
}

/// CJK 汉字、CJK 标点与全角字符按一个字一个 token 估算。
fn is_cjk(ch: char) -> bool {
    matches!(ch as u32,
        0x3000..=0x303F
        | 0x3400..=0x4DBF
        | 0x4E00..=0x9FFF
        | 0xF900..=0xFAFF
        | 0xFF00..=0xFFEF
    )
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::store::models::ChatRole;

    fn message(role: ChatRole, content: Option<&str>) -> ChatMessage {
        ChatMessage {
            role,
            content: content.map(str::to_string),
            media: Vec::new(),
            tool_calls: None,
            tool_call_id: None,
        }
    }

    #[test]
    fn empty_text_costs_nothing() {
        assert_eq!(estimate_text_tokens(""), 0);
        assert_eq!(estimate_text_tokens("  "), 1);
    }

    #[test]
    fn cjk_counts_one_and_ascii_counts_point_three() {
        assert_eq!(estimate_text_tokens("你好"), 2);
        assert_eq!(estimate_text_tokens("abc"), 1);
        assert_eq!(estimate_text_tokens("abcd"), 2);
    }

    #[test]
    fn message_tokens_include_fixed_overhead_and_tool_arguments() {
        let plain = message(ChatRole::User, Some("你好"));
        assert_eq!(estimate_message_tokens(&plain), 4 + 2);

        let with_tool = ChatMessage {
            role: ChatRole::Assistant,
            content: None,
            media: Vec::new(),
            tool_calls: Some(vec![crate::llm::provider::ProviderToolCall {
                id: "call_1".into(),
                name: "echo".into(),
                arguments: "{\"text\":\"hi\"}".into(),
            }]),
            tool_call_id: None,
        };
        assert!(estimate_message_tokens(&with_tool) > 4);
        assert_eq!(
            estimate_messages_tokens(&[plain, with_tool.clone()]),
            estimate_message_tokens(&with_tool) + 6
        );
    }

    #[test]
    fn thresholds_follow_seventy_and_eighty_five_percent() {
        let thresholds = BudgetThresholds::from_model(65536, None);
        assert_eq!(thresholds.usable_tokens, 65536 - 4096);
        assert_eq!(thresholds.micro_threshold, thresholds.usable_tokens * 70 / 100);
        assert_eq!(thresholds.auto_threshold, thresholds.usable_tokens * 85 / 100);
    }

    #[test]
    fn tiny_context_window_clamps_usable_budget() {
        let thresholds = BudgetThresholds::from_model(100, Some(4096));
        assert_eq!(thresholds.usable_tokens, MIN_USABLE_TOKENS);

        let thresholds = BudgetThresholds::from_model(0, Some(0));
        assert_eq!(thresholds.usable_tokens, MIN_USABLE_TOKENS);
        assert!(thresholds.micro_threshold <= thresholds.auto_threshold);
    }

    #[test]
    fn explicit_max_tokens_is_used_as_reserve() {
        let thresholds = BudgetThresholds::from_model(20000, Some(2000));
        assert_eq!(thresholds.usable_tokens, 18000);
    }
}

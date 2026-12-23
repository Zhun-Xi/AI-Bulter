//! 流式防御性剥离直接回复正文开头意外出现的 `<intent>...</intent>` 或 `<意图>...</意图>` 标签。
//!
//! 系统提示词已改为通过结构化工具 `send_message_to_user` 传递意图；此解析器仅作兜底清洗，
//! 防止历史上下文诱导或模型幻觉将意图标签泄漏进正文气泡。
//!
//! 这个解析器属于**流式层**：它跨 chunk 保持状态，与工具定义无关，
//! 因此从 `agent/ui_tools.rs` 拆出来单独成文件。

const INTENT_TAG_PAIRS: [(&str, &str); 2] = [("<intent>", "</intent>"), ("<意图>", "</意图>")];
const MAX_INTENT_TAG_BYTES: usize = 256;
const MAX_INTENT_CHARS: usize = 48;

#[derive(Debug, Default, PartialEq, Eq)]
pub struct IntentParseOutput {
    pub intent: Option<String>,
    pub text: String,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum IntentParseState {
    Detecting,
    BufferingBody,
    TrimmingAfterClose,
    Done,
}

/// 流式解析并剥离直接回复正文开头意外出现的意图标签。
///
/// - 正常不以标签开头的文本会在首个分歧字符到达时立刻原样透传（零额外延迟）；
/// - 标签被拆分到多个 chunk 时自动缓冲直至闭合；
/// - 未闭合或超长异常标签在收口时原样吐出，避免吞掉正文。
pub struct IntentPrefixParser {
    state: IntentParseState,
    buffer: String,
    active_tags: Option<(&'static str, &'static str)>,
}

impl Default for IntentPrefixParser {
    fn default() -> Self {
        Self::new()
    }
}

impl IntentPrefixParser {
    pub fn new() -> Self {
        Self {
            state: IntentParseState::Detecting,
            buffer: String::new(),
            active_tags: None,
        }
    }

    pub fn push(&mut self, chunk: &str) -> IntentParseOutput {
        if chunk.is_empty() {
            return IntentParseOutput::default();
        }
        if self.state == IntentParseState::Done {
            return IntentParseOutput {
                intent: None,
                text: chunk.to_string(),
            };
        }
        self.buffer.push_str(chunk);
        let mut out = IntentParseOutput::default();

        loop {
            match self.state {
                IntentParseState::Detecting => {
                    let trimmed = self.buffer.trim_start();
                    if trimmed.is_empty() {
                        if self.buffer.len() > MAX_INTENT_TAG_BYTES {
                            out.text.push_str(&self.buffer);
                            self.buffer.clear();
                            self.state = IntentParseState::Done;
                        }
                        break;
                    }
                    if let Some((open_tag, close_tag)) = INTENT_TAG_PAIRS
                        .iter()
                        .copied()
                        .find(|(open, _)| trimmed.starts_with(open))
                    {
                        let rest = trimmed[open_tag.len()..].to_string();
                        self.buffer = rest;
                        self.active_tags = Some((open_tag, close_tag));
                        self.state = IntentParseState::BufferingBody;
                        continue;
                    }
                    if INTENT_TAG_PAIRS
                        .iter()
                        .any(|(open, _)| open.starts_with(trimmed))
                    {
                        break;
                    }
                    out.text.push_str(&self.buffer);
                    self.buffer.clear();
                    self.state = IntentParseState::Done;
                    break;
                }
                IntentParseState::BufferingBody => {
                    let (open_tag, close_tag) = self.active_tags.unwrap_or(INTENT_TAG_PAIRS[0]);
                    if let Some(close_idx) = self.buffer.find(close_tag) {
                        let raw_intent = self.buffer[..close_idx].trim();
                        if !raw_intent.is_empty() {
                            out.intent = Some(raw_intent.chars().take(MAX_INTENT_CHARS).collect());
                        }
                        let after = &self.buffer[close_idx + close_tag.len()..];
                        self.buffer = after.to_string();
                        self.state = IntentParseState::TrimmingAfterClose;
                        continue;
                    }
                    if self.buffer.len() > MAX_INTENT_TAG_BYTES {
                        out.text.push_str(open_tag);
                        out.text.push_str(&self.buffer);
                        self.buffer.clear();
                        self.active_tags = None;
                        self.state = IntentParseState::Done;
                    }
                    break;
                }
                IntentParseState::TrimmingAfterClose => {
                    let after = self.buffer.trim_start();
                    if after.is_empty() {
                        self.buffer.clear();
                        break;
                    }
                    out.text.push_str(after);
                    self.buffer.clear();
                    self.active_tags = None;
                    self.state = IntentParseState::Done;
                    break;
                }
                IntentParseState::Done => break,
            }
        }
        out
    }

    /// 流结束时冲刷仍停留在探测/未闭合缓冲区的原始文本，避免内容丢失。
    pub fn finish(&mut self) -> String {
        let flushed = match self.state {
            IntentParseState::Detecting => std::mem::take(&mut self.buffer),
            IntentParseState::BufferingBody => {
                let open_tag = self
                    .active_tags
                    .map(|(open, _)| open)
                    .unwrap_or(INTENT_TAG_PAIRS[0].0);
                format!("{open_tag}{}", std::mem::take(&mut self.buffer))
            }
            IntentParseState::TrimmingAfterClose | IntentParseState::Done => {
                self.buffer.clear();
                String::new()
            }
        };
        self.active_tags = None;
        self.state = IntentParseState::Done;
        flushed
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn handles_split_tags_and_plain_text() {
        // 普通文本第一片就透传。
        let mut parser = IntentPrefixParser::new();
        let output = parser.push("你好");
        assert_eq!(output.text, "你好");
        assert!(output.intent.is_none());

        // 标签跨 chunk。
        let mut parser = IntentPrefixParser::new();
        assert_eq!(parser.push("<int").text, "");
        let output = parser.push("ent>正在整理</int");
        assert!(output.text.is_empty());
        let output2_tail = parser.push("ent>正文");
        assert_eq!(output.intent.as_deref().or(output2_tail.intent.as_deref()), Some("正在整理"));
        assert_eq!(output.text, "");
        assert_eq!(output2_tail.text, "正文");
    }

    #[test]
    fn unclosed_tag_is_flushed_verbatim() {
        let mut parser = IntentPrefixParser::new();
        let output = parser.push("<intent>没闭合");
        assert!(output.text.is_empty());
        let flushed = parser.finish();
        assert_eq!(flushed, "<intent>没闭合");
    }

    #[test]
    fn chinese_intent_tag_is_stripped_defensively() {
        let mut parser = IntentPrefixParser::new();
        assert_eq!(parser.push("<意"), IntentParseOutput::default());
        assert_eq!(parser.push("图>正在询问你接下来").text, "");
        let output = parser.push("想聊什么</意图>\n今天想聊点什么？");
        assert_eq!(output.intent.as_deref(), Some("正在询问你接下来想聊什么"));
        assert_eq!(output.text, "今天想聊点什么？");
        assert_eq!(parser.finish(), "");
    }
}

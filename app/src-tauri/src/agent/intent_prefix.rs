//! 流式解析并剥离直接回复正文开头的可选 `<intent>...</intent>` 标签。
//!
//! 这个解析器属于**流式层**：它跨 chunk 保持状态，与工具定义无关，
//! 因此从 `agent/ui_tools.rs` 拆出来单独成文件。

const INTENT_OPEN_TAG: &str = "<intent>";
const INTENT_CLOSE_TAG: &str = "</intent>";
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

/// 流式解析并剥离直接回复正文开头的可选 `<intent>...</intent>` 发送意图标签。
///
/// - 正常不以 `<intent>` 开头的文本会在首个分歧字符到达时立刻原样透传（零额外延迟）；
/// - 标签被拆分到多个 chunk 时自动缓冲直至闭合；
/// - 未闭合或超长异常标签在收口时原样吐出，避免吞掉正文。
pub struct IntentPrefixParser {
    state: IntentParseState,
    buffer: String,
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
                    if let Some(rest) = trimmed.strip_prefix(INTENT_OPEN_TAG) {
                        self.buffer = rest.to_string();
                        self.state = IntentParseState::BufferingBody;
                        continue;
                    }
                    if INTENT_OPEN_TAG.starts_with(trimmed) {
                        break;
                    }
                    out.text.push_str(&self.buffer);
                    self.buffer.clear();
                    self.state = IntentParseState::Done;
                    break;
                }
                IntentParseState::BufferingBody => {
                    if let Some(close_idx) = self.buffer.find(INTENT_CLOSE_TAG) {
                        let raw_intent = self.buffer[..close_idx].trim();
                        if !raw_intent.is_empty() {
                            out.intent = Some(raw_intent.chars().take(MAX_INTENT_CHARS).collect());
                        }
                        let after = &self.buffer[close_idx + INTENT_CLOSE_TAG.len()..];
                        self.buffer = after.to_string();
                        self.state = IntentParseState::TrimmingAfterClose;
                        continue;
                    }
                    if self.buffer.len() > MAX_INTENT_TAG_BYTES {
                        out.text.push_str(INTENT_OPEN_TAG);
                        out.text.push_str(&self.buffer);
                        self.buffer.clear();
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
                format!("{INTENT_OPEN_TAG}{}", std::mem::take(&mut self.buffer))
            }
            IntentParseState::TrimmingAfterClose | IntentParseState::Done => {
                self.buffer.clear();
                String::new()
            }
        };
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
}

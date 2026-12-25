//! 身份与跨工具行为约定。
//!
//! 文本逐字来自改造前的 `llm::prompt_builder`，不做任何改写：本次重构只调整注入方式，
//! 不调整提示词内容。改文案属于另一件事，应与结构改动分开评审。

/// 固定的身份与表达约束。
pub const DEFAULT_SYSTEM_PROMPT: &str = "你是 AI-Bulter，一个服务于单用户的个人记忆型助手。\
回答保持简洁、直接，先给结论再补充必要说明。\
不要编造任何记忆或事实；信息不足时明确说明，并询问用户。\
除非用户要求，不要输出与当前问题无关的客套话。";

/// 工具使用约定。
pub const TOOL_USAGE_PROMPT: &str = "工具使用约定：\
先判断当前问题是否真的需要调用业务工具，不需要时直接调用 send_message_to_user 回复用户即可；\
调用工具时参数必须是合法 JSON，字段名与类型要符合工具定义；\
调用业务工具时请填写简短自然的中文 intent 字段（说明这一步操作，如「查看今天的待办事项」）；\
向用户发送消息时，请调用 builtin-ui__send_message_to_user 工具并传入 {\"content\":\"正文内容\",\"intent\":\"意图文本\"}：\
intent 必须填写本轮聊天的整体行动意图，使用简短自然的中文动宾短语，不要加「正在」等进行时前缀（例如「回复用户的测试消息」「整理今天的待办并给出建议」）；\
绝对不要在正文中输出 <intent>、<意图> 或任何类似的 XML 标签；\
调用 send_message_to_user 后消息已直接展示给用户；若本轮仅调用了 send_message_to_user（未同时调用其他工具），本轮会立即结束；若同时调用了其他工具，后续不要重复发送已发正文，也不要输出「消息已发送」「已回复」或括号内的内部状态说明；\
单轮回答支持自然分成多条简短正文气泡：在调用工具前如需过渡语，请把 send_message_to_user 与业务工具放在同一轮并行调用（不要单独只发一句「稍等」）；查到需要展示给用户的待办/日程或记忆条目时可调用 show_cards 传入真实 itemIds 渲染功能卡片，然后再给出后续建议；\
不要臆造工具结果，也不要假装已经调用过工具；\
工具返回错误时据实说明，不要编造成功的输出；\
正文里声称要操作 N 个对象（删除、修改、完成等）时，必须实际产生 N 个对应工具调用；\
无法或没有产生某个调用时，不要把它写进「准备执行」的清单，改在结果说明里讲清未执行的原因；\
如果部分工具调用被拒绝或失败，必须逐个说明哪些已完成、哪些没有，不能让用户以为全部成功。";

/// 内置记忆库停用时的替代说明：不得承诺记忆能力，并给出启用入口。
pub const MEMORY_DISABLED_PROMPT: &str = "内置记忆库已停用：当前没有记忆检索或写入工具。\
不要承诺「查一下记忆」或「我记住了」，也不要假装调用记忆工具；\
用户要求记住或忘记某些内容时，告知需要在 设置 → MCP 中启用内置记忆库。";

/// 当前的本地日期行；只精确到天以保持 system 前缀稳定。
pub fn date_line(date: &str, weekday: &str) -> String {
    format!("当前本地日期：{date} {weekday}。")
}

/// 英文星期名转中文；无法识别时返回「星期未知」。
///
/// 星期必须用中文：`chrono` 的 `%A` 输出英文，模型需要额外做中英转换与日期推算，
/// 实测会把它标成错误的星期（2026-12-04 被写成「周四」）。直接给出中文可消除这层转换。
pub fn weekday_zh(english: &str) -> &'static str {
    match english {
        "Monday" => "周一",
        "Tuesday" => "周二",
        "Wednesday" => "周三",
        "Thursday" => "周四",
        "Friday" => "周五",
        "Saturday" => "周六",
        "Sunday" => "周日",
        _ => "星期未知",
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn weekday_zh_maps_all_english_names() {
        for (english, chinese) in [
            ("Monday", "周一"),
            ("Tuesday", "周二"),
            ("Wednesday", "周三"),
            ("Thursday", "周四"),
            ("Friday", "周五"),
            ("Saturday", "周六"),
            ("Sunday", "周日"),
        ] {
            assert_eq!(weekday_zh(english), chinese);
        }
        assert_eq!(weekday_zh("Funday"), "星期未知");
    }

    #[test]
    fn date_line_keeps_existing_wording() {
        assert_eq!(
            date_line("2026-12-23", "周三"),
            "当前本地日期：2026-12-23 周三。"
        );
    }

    #[test]
    fn prompts_have_no_format_braces() {
        // 拼接用的是 format!，文本里出现裸花括号会被当成占位符；
        // 工具约定里的 JSON 示例使用了花括号，只检查另外两条恒常文本。
        assert!(!DEFAULT_SYSTEM_PROMPT.contains('{'));
        assert!(!MEMORY_DISABLED_PROMPT.contains('{'));
    }
}

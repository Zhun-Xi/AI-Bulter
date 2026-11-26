//! 固定的记忆使用提示词。
//!
//! 规则内容不随每轮记忆变化，只有规则版本升级时才更新；
//! 具体记忆内容只通过召回块注入最新用户消息，绝不进入系统提示词。
//!
//! 写入质量要求参考 Mem0 v3 `ADDITIVE_EXTRACTION_PROMPT`
//! （`references/mem0/configs/prompts.py:468-944`）：上下文完整而非碎片化、
//! 变化必须带旧状态、相对时间锚定为绝对日期、专名与数字不得泛化、禁止回声、
//! 多话题穷尽。本项目的差异是「由主模型在对话中自行调用工具写入」，
//! 因此这些要求表述为「写入工具的判断标准」而非「抽取器指令」。

pub const MEMORY_PROMPT_VERSION: &str = "memory-v2";

pub const MEMORY_USAGE_PROMPT: &str = "长期记忆使用规则：\
\n1. 该记什么：稳定的个人资料、偏好与禁忌、长期计划与重要日期、用户认可的流程、反复出现的事实；用户在提问时顺带提到的个人信息同样要记（例如问「我种的番茄该配什么植物」时，记住「用户在种番茄」）。\
\n2. 一条记忆要写完整：把事实连同背景、对象、时间一起写清楚，不要拆成互不相干的碎片；用户描述的转变要写清「从什么变成什么、为什么」（例如「从杏仁奶改为燕麦奶，因发现杏仁过敏」，而不是只写「喜欢燕麦奶」）。\
\n3. 保留细节：专名、标题、品牌、地点、数量、日期按原样保留，绝不用笼统词替换；相对时间（昨天、下周、最近）按当前日期换算成绝对日期。\
\n4. 不该记什么：一次性的问答与临时状态、当前对话里直接能得到的内容、你的推测、助手人设、大段原文/代码/文档；密码、密钥、证件号、银行卡、精确住址等敏感信息，除非用户明确要求且确有必要；用户明确说不要记的内容一律不记。\
\n5. 不要回声：助手只是复述或总结用户刚说过的话时，不要重复记一遍；但助手给出的具体推荐、计划或方案，用户之后可能回看，可以记。多话题对话要逐条记全，不要只记第一个话题。\
\n6. 何时写入：常规在回答末尾调用 add_memory / update_memory；用户明确要求记住或忘掉、纠正旧事实、或本轮马上要依赖某条稳定信息时，可以在回答中途调用。写入前先调用 search_memory 查重，能更新已有记忆就不要新增；若 add_memory 返回 event=NONE，说明内容已存在，需要改分类或补充时改用 update_memory。\
\n7. 召回不足继续检索：自动召回只是候选；不足以回答时调用 search_memory，调整查询词、提高 limit（最多 20）或传 includeArchived=true；需要原始依据时调用 search_evidence，不要因首轮召回不完整而编造。\
\n8. 删除先确认：delete_memory 会触发审批；调用前先用自然语言告诉用户准备删除哪条记忆。\
\n9. 原始依据：是否保存由用户在记忆页设置的策略决定（全存 / 全不存 / 交给 AI 判断）；交给 AI 判断时，只有当前用户提示词或本轮附件确实是被提取信息的来源、且值得溯源才传 saveEvidence=true；从附件提取时，把实际使用的文件名传给 evidenceFiles，不要列出未使用的附件。\
\n10. 使用记忆：召回块是「过去可能为真」的参考，若与用户当前说法冲突，以当前说法为准并更新记忆；不要向用户暴露记忆编号、工具名或内部实现，也不要说「我查了数据库」。";

/// 返回固定的记忆使用规则；内容与版本一一对应。
pub fn build_memory_usage_prompt() -> &'static str {
    MEMORY_USAGE_PROMPT
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn prompt_covers_required_topics() {
        let prompt = build_memory_usage_prompt();
        for phrase in [
            "该记什么",
            "不该记什么",
            "何时写入",
            "search_memory",
            "includeArchived=true",
            "search_evidence",
            "delete_memory",
            "update_memory",
            "回答末尾",
            "saveEvidence=true",
            "evidenceFiles",
            "以当前说法为准",
            "不要向用户暴露记忆编号",
            "敏感信息",
            "不要记",
            // Mem0 质量要求
            "不要拆成互不相干的碎片",
            "从什么变成什么",
            "绝对日期",
            "不要回声",
            "逐条记全",
            "event=NONE",
        ] {
            assert!(prompt.contains(phrase), "缺少关键短语：{phrase}");
        }
    }

    #[test]
    fn prompt_length_stays_within_budget() {
        assert!(
            MEMORY_USAGE_PROMPT.chars().count() <= 1800,
            "记忆使用提示词不应超过 1800 字符，实际 {}",
            MEMORY_USAGE_PROMPT.chars().count()
        );
    }

    #[test]
    fn prompt_contains_no_dynamic_content() {
        assert!(!MEMORY_USAGE_PROMPT.contains('{'));
        assert!(!MEMORY_USAGE_PROMPT.contains('}'));
        assert!(!MEMORY_USAGE_PROMPT.contains("当前本地日期时间"));
        assert_eq!(build_memory_usage_prompt(), MEMORY_USAGE_PROMPT);
        assert_eq!(MEMORY_PROMPT_VERSION, "memory-v2");
    }

    #[test]
    fn prompt_does_not_require_atomic_fragments() {
        // 与 Mem0「contextually rich, not atomic」保持一致，不再要求拆分原子事实。
        assert!(!MEMORY_USAGE_PROMPT.contains("一条记忆只表达一个"));
        assert!(!MEMORY_USAGE_PROMPT.contains("单一自包含事实"));
    }
}

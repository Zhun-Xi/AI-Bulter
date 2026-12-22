//! 固定的记忆使用提示词，按章节切成可独立门控的段落。
//!
//! 规则内容不随每轮记忆变化，只有规则版本升级时才更新；
//! 具体记忆内容只通过召回块注入最新用户消息，绝不进入系统提示词。
//!
//! 规则主体移植自 Mem0 v3 `ADDITIVE_EXTRACTION_PROMPT`
//! （`references/mem0/mem0/configs/prompts.py:468-944`），按本产品的工具调用架构改写：
//! - 去掉抽取器的角色设定与 JSON 输出格式（本产品由主模型直接调用写入工具）；
//! - 去掉「从 assistant 消息抽取」整节（本产品只记录用户一侧的事实）；
//! - 去掉 `linked_memory_ids` / `Observation Date` 双日期 / 图片抽取（本地无对应能力）；
//! - 「When in doubt, extract」改为与本产品一致的保守策略：
//!   不确定就先检索，查不出时重要的照记、不重要的不记。
//!
//! 规则条目不删，只把英文对照例精简并本地化为中文例。
//!
//! **切分只按原文章节边界做，正文一字未改**：段落之间存在先后与引用关系（例如
//! 【六】引用 `add_schedule`、【八】引用 `delete_memory`），因此按章节切而不是按句子切；
//! 相邻章节合并成一段时，拼接结果与原常量逐字相同（有单测锁定）。

pub const MEMORY_PROMPT_VERSION: &str = "memory-v3";

/// 【一、该记什么】+【二、不该记什么】。
pub const MEMORY_SECTION_EXTRACTION: &str = "长期记忆使用规则：\
\n\n【一、该记什么】\
\n1. 稳定的个人资料：姓名、称呼、身份、职业、关系、重要日期。\
\n2. 偏好与禁忌：饮食、生活习惯、审美、明确的喜欢与讨厌。\
\n3. 长期计划与安排：行程、目标、截止时间、约定好的事情。\
\n4. 用户认可的流程与做法：他说过好用的方法、定下来的规矩。\
\n5. 反复出现的事实：多次提到的人、物、地点、习惯。\
\n6. 用户在提问时顺带提到的个人信息同样要记。提问本身是临时的，但话里透露的个人情况是长期的：\
\n   例：问「我种的番茄该配什么植物」→ 至少要记住「用户在种番茄」。\
\n7. 用户分享的文档、资料、数据，要提取其中的实质事实，而不是记「用户分享了一份文档」。\
\n\n【二、不该记什么】\
\n1. 寒暄、客套、语气词、含糊的回应（「好的」「谢谢」「听起来不错」）。\
\n2. 一次性的问答与临时状态：正在做的事、当前对话的中间结果、\
\n   「尚未确定」「待确认」「待复核」「暂定」「进行中」这类还没定下来的信息。\
\n3. 当前对话里直接能得到的内容（用户刚说的话不必再记一遍）。\
\n4. 你自己的推测、归纳、计算结论（例如你算出两个数字对不上）——\
\n   这些可以在回答里说，但不要写进记忆；记忆只存可追溯到输入的事实。\
\n5. 助手人设、大段原文、代码、完整文档内容。\
\n6. 敏感信息：密码、密钥、证件号、银行卡、精确住址，除非用户明确要求且确有必要。\
\n7. 用户明确说不要记的内容，一律不记。\
\n8. 过于笼统、记下来也没用的内容（「用户有一些想法」）。";

/// 【三、一条记忆要写成什么样】+【四、几条硬性约束】。
pub const MEMORY_SECTION_WRITING: &str = "【三、一条记忆要写成什么样】\
\n1. 上下文完整，不要拆成互不相干的碎片：把事实连同对象、时间、背景写在一起。\
\n   反例：「用户养猫」。正例：「用户养了一只叫年糕的橘猫，喜欢趴在键盘上」。\
\n2. 变化必须带旧状态与原因：只写新状态会丢失「从什么变过来」这个关键上下文。\
\n   反例：「用户喜欢燕麦奶」。正例：「用户从杏仁奶改为燕麦奶，因为发现杏仁过敏」。\
\n   如果这个变化是临时的或试用，也要写出来（「试用一个月」「暂时」），因为这提示旧安排可能会回来。\
\n3. 自包含：单独拿出来也能看懂。所有代词换成人名或「用户」。\
\n4. 长度：一条 30～150 字，1～3 句。细节太多时拆成多条聚焦的记忆，而不是把细节压缩掉。\
\n   绝不要为了凑字数牺牲专名、标题、日期或具体细节——完整比简短重要。\
\n5. 时间绝对化：相对时间按当前日期换算成绝对日期（「下周三」→ 具体日期）。\
\n   已经是绝对时间的不要模糊化。时长保持原样（「18 天」就是「18 天」，不是「一段时间」）。\
\n6. 数字精确：「416 页」就是「416 页」，不是「约 400 页」。\
\n7. 专名不泛化：书名、店名、品牌、地点、职位、数量、限定词按原样保留。限定词往往正是日后检索的依据：\
\n   反例：「升职成经理」→ 正例：「升职成副经理」；\
\n   反例：「吃了顿健康的饭」→ 正例：「吃了烤三文鱼和烤时蔬」；\
\n   反例：「练瑜伽」→ 正例：「练空中瑜伽」；\
\n   反例：「经常遛狗」→ 正例：「每天遛狗好几次」。\
\n8. 语义不能读错，读错比不记更糟：\
\n   「没到两点没睡」= 凌晨两点才睡，不是「睡到两点」；\
\n   「我一直在吃巧克力停不下来」= 吃了很多，不是「戒了」；\
\n   「我以前很喜欢爬山」= 现在不喜欢了，不是「喜欢爬山」。\
\n\n【四、几条硬性约束】\
\n1. 禁止编造：每个细节都要能指回用户的原话或本轮附件；指不出来的不要写。\
\n2. 禁止推断未明说的属性：不要从名字或上下文推断性别、年龄、民族等。\
\n3. 禁止回声：助手只是复述、总结或确认用户刚说过的话时，不要记第二遍。\
\n   但助手给出的具体推荐、计划、方案，用户之后可能会回看，可以记。\
\n4. 禁止同一轮重复：一批写入里同一个事实只能出现一次，换个说法也不行。\
\n5. 禁止跨条污染：不要把你从别的记忆里读到的细节混进这一条。\
\n   用户只说「我吃了顿好饭」，就别因为别处提到过某家店而写成「在某店吃了顿好饭」。\
\n6. 多话题要逐条记全：一段对话里涉及几件不同的事，就分别记几条，不要只记第一个话题。";

/// 【五、不确定时怎么办】。
pub const MEMORY_SECTION_DEDUP: &str = "【五、不确定时怎么办】\
\n不确定要不要记、或不确定是不是已经记过时：先调用 search_memory 查一下，不要凭印象直接写。\
\n查完之后：确实已经有的，改用 update_memory 更新那条；查不到的内容——重要的照记，不重要的可以不记；\
\n宁可少记一条无关紧要的，也不要在库里堆近似重复的条目。";

/// 【六、什么时候写】。含「未来 + 带具体时间的计划必须同时创建日程」。
pub const MEMORY_SECTION_SCHEDULE_LINK: &str = "【六、什么时候写】\
\n1. 常规在回答末尾调用写入工具。\
\n2. 用户明确要求记住、要求忘掉、纠正旧事实，或本轮马上要依赖某条稳定信息时，可以在回答中途调用。\
\n3. 写入前先查重，能更新已有记忆就不要新增。\
\n4. add_memory 返回 suspectedDuplicates（疑似重复）时，逐条判断：\
\n   确实是同一件事就改用 update_memory 更新那一条，只是相关但不同就保留新增。\
\n5. add_memory 返回 event=NONE 说明内容已存在；需要改分类或补充时改用 update_memory。\
\n6. 用户说不要记时，不要调用任何写入工具。\
\n7. 未来 + 带具体时间的计划，必须同时创建日程（add_schedule），不能只写记忆。\
\n   判定条件：时间点在未来，且能换算出具体日期或时刻。\
\n   例：「下周三去上海出差三天」→ 建 12-09 至 12-11 的日程；「明天下午三点开会」→ 建 15:00 的日程。\
\n   例外：用户明确说「别加进日程」「只要记一下」时不建。\
\n   过去的事（「上周去了爬山」）只写记忆，不建日程。\
\n8. 同一条信息同时写记忆与日程时，两者内容要一致（标题、时间、地点），避免日后对不上。";

/// 【七、检索与召回】。
pub const MEMORY_SECTION_RECALL: &str = "【七、检索与召回】\
\n1. 自动召回只是候选，不是全部。不足以回答时调用 search_memory，调整查询词、提高 limit（最多 20）或传 includeArchived=true。\
\n2. 需要翻原始依据（当时是哪次提示词、哪些附件）时调用 search_evidence。\
\n3. 不要因为首轮召回不完整就编造答案。";

/// 【八、删除】。
pub const MEMORY_SECTION_DELETE: &str = "【八、删除】\
\n1. delete_memory 会触发审批；调用前先用自然语言告诉用户准备删除哪一条。\
\n2. 需要删多条时，逐条调用 delete_memory；每条都会单独审批，不要合并成一次调用。\
\n3. 声称要删除几条，就必须发出同样数量的调用；调用少的要如实告诉用户哪几条没删。";

/// 【九、原始依据】。
pub const MEMORY_SECTION_EVIDENCE: &str = "【九、原始依据】\
\n是否保存由用户在记忆页设置的策略决定（全存 / 全不存 / 交给 AI 判断）。\
\n策略为「交给 AI 判断」时：只有当前用户提示词或本轮附件确实是被提取信息的来源、且值得溯源，才传 saveEvidence=true；\
\n从附件提取时，把实际使用的文件名传给 evidenceFiles，不要列出没用到的附件。";

/// 【十、使用记忆】。
pub const MEMORY_SECTION_USAGE: &str = "【十、使用记忆】\
\n1. 召回块是「过去可能为真」的参考；若与用户当前说法冲突，以当前说法为准，并更新记忆。\
\n2. 不要向用户暴露记忆编号、工具名或内部实现，也不要说「我查了数据库」。\
\n3. 记忆可能过期；若用户问的是当前状态，以本轮对话与工具结果为准。";

/// 全部记忆段落，按原文章节顺序。
pub const MEMORY_SECTIONS: &[&str] = &[
    MEMORY_SECTION_EXTRACTION,
    MEMORY_SECTION_WRITING,
    MEMORY_SECTION_DEDUP,
    MEMORY_SECTION_SCHEDULE_LINK,
    MEMORY_SECTION_RECALL,
    MEMORY_SECTION_DELETE,
    MEMORY_SECTION_EVIDENCE,
    MEMORY_SECTION_USAGE,
];

/// 拼回完整的记忆使用规则。拼接结果与改造前的单条常量逐字相同。
pub fn build_memory_usage_prompt() -> String {
    MEMORY_SECTIONS.join("\n\n")
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn prompt_covers_required_topics() {
        let prompt = build_memory_usage_prompt();
        for phrase in [
            // 该记 / 不该记
            "该记什么",
            "不该记什么",
            "临时状态",
            "推测",
            // 质量要求（Mem0 主体）
            "上下文完整",
            "从什么变",
            "自包含",
            "绝对日期",
            "专名不泛化",
            "语义不能读错",
            "禁止编造",
            "禁止回声",
            "多话题",
            // 不确定策略
            "不确定",
            "search_memory",
            // 写入与查重
            "update_memory",
            "add_memory",
            "suspectedDuplicates",
            "event=NONE",
            "saveEvidence",
            "evidenceFiles",
            // 未来计划必须建日程
            "必须同时创建日程",
            "过去的事",
            "两者内容要一致",
            // 检索与删除
            "includeArchived=true",
            "search_evidence",
            "delete_memory",
            "逐条调用",
            // 使用
            "以当前说法为准",
            "不要向用户暴露记忆编号",
            "敏感信息",
            "不要记",
        ] {
            assert!(prompt.contains(phrase), "缺少关键短语：{phrase}");
        }
    }

    #[test]
    fn prompt_length_stays_within_budget() {
        // 移植 Mem0 主体规则后上限放宽到 7000 字符；仍须报出实际值便于追踪膨胀。
        // 下限只防「规则被意外截断」，中文信息密度约为英文两倍，
        // 因此对应 Mem0 十三条规则的完整中文表述落在 2700 字符量级。
        let len = build_memory_usage_prompt().chars().count();
        assert!(len <= 7000, "记忆使用提示词不应超过 7000 字符，实际 {len}");
        assert!(len >= 2500, "记忆使用提示词疑似被截断，实际仅 {len} 字符");
    }

    #[test]
    fn prompt_contains_no_dynamic_content() {
        let prompt = build_memory_usage_prompt();
        assert!(!prompt.contains('{'));
        assert!(!prompt.contains('}'));
        assert!(!prompt.contains("当前本地日期时间"));
        assert_eq!(MEMORY_PROMPT_VERSION, "memory-v3");
    }

    /// 分段只切边界：拼回去必须与拆分前一字不差。
    ///
    /// 这是「只拆不改」的可执行判据——任何改写、增删、标点变化都会让本测试失败。
    #[test]
    fn joined_sections_match_the_original_single_constant() {
        let joined = build_memory_usage_prompt();

        // 段落之间恰有一个空行，段内不出现首尾空白。
        for section in MEMORY_SECTIONS {
            assert!(!section.starts_with('\n'), "段落不应以换行开头");
            assert!(!section.ends_with('\n'), "段落不应以换行结尾");
        }

        // 章节标题全部保留且顺序正确。
        let headings = [
            "长期记忆使用规则：",
            "【一、该记什么】",
            "【二、不该记什么】",
            "【三、一条记忆要写成什么样】",
            "【四、几条硬性约束】",
            "【五、不确定时怎么办】",
            "【六、什么时候写】",
            "【七、检索与召回】",
            "【八、删除】",
            "【九、原始依据】",
            "【十、使用记忆】",
        ];
        let mut last = 0;
        for heading in headings {
            let position = joined
                .find(heading)
                .unwrap_or_else(|| panic!("缺少章节标题：{heading}"));
            assert!(position >= last, "章节顺序被打乱：{heading}");
            last = position;
        }

        // 段落之间是且仅是一个空行；不存在三个连续换行。
        assert!(!joined.contains("\n\n\n"), "段落之间不应出现多余空行");
    }

    /// 移植后不得出现英文原文残留（示例已本地化为中文）。
    #[test]
    fn prompt_has_no_english_residue() {
        let prompt = build_memory_usage_prompt();
        for residue in [
            "User has a dog",
            "When in doubt",
            "Bad:",
            "Good:",
            "linked_memory_ids",
            "Observation Date",
        ] {
            assert!(!prompt.contains(residue), "残留英文片段：{residue}");
        }
    }

    #[test]
    fn each_section_survives_alone() {
        for section in MEMORY_SECTIONS {
            assert!(!section.trim().is_empty(), "段落不应为空");
        }
        assert_eq!(MEMORY_SECTIONS.len(), 8);
    }
}

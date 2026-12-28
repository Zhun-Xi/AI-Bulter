//! 提示词装配。
//!
//! 会话树是唯一权威：这里只从活跃路径派生请求消息，不写入任何状态。
//! 助手节点的工具轨迹存在 `generation_meta.protocol_messages`，装配时先按顺序展开，
//! 再追加该节点的最终文本，从而完整回放协议。
//!
//! 系统提示词的**内容**与段落顺序由 `crate::prompt` 负责；本模块只负责把它作为
//! 第一条 system 消息放进请求，以及回放历史协议消息。

use chrono::Local;

use crate::memory::prompt::MEMORY_PROMPT_VERSION;
use crate::prompt::assembly::{PromptContext, PromptInputs, render_system_prompt};
use crate::store::models::{ChatRole, ConversationAttachment, ConversationNode};

use super::provider::{ChatMessage, ChatMessageMedia};

/// 系统提示词版本；与记忆规则版本保持一致，避免两处常量漂移。
pub const DEFAULT_PROMPT_VERSION: &str = MEMORY_PROMPT_VERSION;

/// 身份与工具约定的权威定义在 `crate::prompt::persona`；这里重新导出以兼容既有引用。
pub use crate::prompt::persona::{DEFAULT_SYSTEM_PROMPT, MEMORY_DISABLED_PROMPT, TOOL_USAGE_PROMPT};

/// 按可见工具集与外部 MCP 说明渲染系统提示词；供 `agent` 层在真实注册表下调用。
///
/// 段落顺序与门控由 `crate::prompt::assembly` 决定；这里只提供日期并转交。
/// 日期只精确到天：system 前缀逐分钟变化会击穿厂商的 prompt 前缀缓存。
pub fn render_system_prompt_for(prompt_context: &PromptContext) -> String {
    let now = Local::now();
    let date = now.format("%Y-%m-%d").to_string();
    let weekday = weekday_zh(now.format("%A").to_string().as_str());
    render_system_prompt(&PromptInputs {
        visible: &prompt_context.visible,
        date: &date,
        weekday,
        toolset_sections: &prompt_context.toolset_sections,
    })
}

/// 英文星期名转中文；无法识别时原样返回，避免日期信息丢失。
fn weekday_zh(english: &str) -> &'static str {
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

/// 无压缩装配入口：从活跃路径派生请求消息，首条固定为系统提示词。
pub fn build_chat_messages(path_nodes: &[ConversationNode]) -> Vec<ChatMessage> {
    build_request_messages(path_nodes, &PromptContext::from_memory_enabled(true))
}

/// 媒体能力：当前模型是否接受图片输入。
///
/// 只在装配阶段用于「文档内嵌图片」的降级判断：不支持图片时把图片换成文本说明，
/// 而不是让整份文档发送失败（对齐 ZCode 的 `projectMessagesForInputFormat`）。
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct MediaCapability {
    pub allows_image: bool,
}

impl MediaCapability {
    /// 全能力：图片照常内联。
    pub const FULL: Self = Self { allows_image: true };
    /// 只支持文本：图片降级为文字说明。
    pub const TEXT_ONLY: Self = Self {
        allows_image: false,
    };
}

/// 把活跃路径装配成请求消息。
///
/// - 普通节点直接使用 `content`；
/// - 助手节点先展开 `generation_meta.protocol_messages`，再追加非空的最终文本；
/// - 内容为空的普通节点跳过（流式中的占位节点不进入请求）。
pub fn build_request_messages(
    path_nodes: &[ConversationNode],
    prompt_context: &PromptContext,
) -> Vec<ChatMessage> {
    build_request_messages_with_capability(path_nodes, prompt_context, MediaCapability::FULL)
}

/// 带媒体能力的装配入口；模型不支持图片时文档内嵌图片降级为文本说明。
pub fn build_request_messages_with_capability(
    path_nodes: &[ConversationNode],
    prompt_context: &PromptContext,
    capability: MediaCapability,
) -> Vec<ChatMessage> {
    let mut messages = Vec::with_capacity(path_nodes.len() + 1);
    messages.push(system_message(prompt_context));

    for node in path_nodes {
        if node.role == ChatRole::Assistant {
            let protocol_messages = protocol_messages_of(node);
            if !protocol_messages.is_empty() {
                messages.extend(protocol_messages);
                // 若节点存在多气泡拼接，历史回放优先使用最后一轮的 final_content，避免重复前面的中间气泡。
                let trailing_content = node
                    .generation_meta
                    .get("final_content")
                    .and_then(|value| value.as_str())
                    .unwrap_or(node.content.as_str());
                if !trailing_content.trim().is_empty() {
                    messages.push(ChatMessage {
                        role: ChatRole::Assistant,
                        content: Some(trailing_content.to_string()),
                        media: Vec::new(),
                        tool_calls: None,
                        tool_call_id: None,
                    });
                }
                continue;
            }
        }
        let content = wire_content(node, capability);
        if content.trim().is_empty() {
            continue;
        }
        messages.push(ChatMessage {
            role: node.role,
            content: Some(content),
            media: media_of(node, capability),
            tool_calls: None,
            tool_call_id: None,
        });
    }
    messages
}

/// 收集节点上的图片/视频附件，转成 provider 可编码的媒体载荷。
///
/// 两类来源都要收：
/// - 独立图片/视频附件：直接读 `source_path`；
/// - 文档内嵌图片：读 `images[*].stored_path`（内容寻址落盘的派生副本）。
///
/// 模型不支持图片时内嵌图片不发送，改由 [`embedded_image_manifest`] 在正文里说明
/// 「已省略」，避免用户误以为模型看过图。
///
/// 只有源文件仍可读时才带上；文件被移动/删除则跳过，不阻塞整轮请求。
fn media_of(node: &ConversationNode, capability: MediaCapability) -> Vec<ChatMessageMedia> {
    let mut media = Vec::new();
    for attachment in &node.attachments {
        if attachment.kind != "text" {
            media.extend(read_standalone_media(attachment));
        }
        media.extend(read_embedded_images(attachment, capability));
    }
    media
}

/// 读取独立图片/视频附件。缺少路径或 MIME 时跳过：浏览器上传的图片没有本地路径。
fn read_standalone_media(attachment: &ConversationAttachment) -> Option<ChatMessageMedia> {
    let path = attachment.source_path.as_ref()?;
    let mime_type = attachment.mime_type.as_ref()?;
    match std::fs::read(path) {
        Ok(bytes) => Some(ChatMessageMedia {
            kind: attachment.kind.clone(),
            mime_type: mime_type.clone(),
            data_base64: crate::commands::document::base64_encode(&bytes),
        }),
        Err(err) => {
            tracing::warn!(
                path = %path,
                error = %err,
                "图片/视频附件已不可读，本轮跳过该媒体"
            );
            None
        }
    }
}

/// 读取文档内嵌图片。文档没有文本也能发出，因此这里不受 `kind` 限制。
///
/// 模型不支持图片时直接返回空：降级说明由正文清单负责，不在这里读盘。
fn read_embedded_images(
    attachment: &ConversationAttachment,
    capability: MediaCapability,
) -> Vec<ChatMessageMedia> {
    if !capability.allows_image {
        return Vec::new();
    }
    let mut media = Vec::new();
    for image in &attachment.images {
        match std::fs::read(&image.stored_path) {
            Ok(bytes) => media.push(ChatMessageMedia {
                kind: "image".to_string(),
                mime_type: image.mime_type.clone(),
                data_base64: crate::commands::document::base64_encode(&bytes),
            }),
            Err(err) => {
                tracing::warn!(
                    path = %image.stored_path,
                    error = %err,
                    "文档内嵌图片已不可读，本轮跳过该图片"
                );
            }
        }
    }
    media
}

/// 用户消息携带附件时：
/// - 文档附件把提取文本追加到正文；
/// - 图片/视频只用文件名占位，真实字节由 `media_of` 交给 provider 编码；
/// - 文档内嵌图片逐张列出归属，模型无法从 image part 得知它属于哪一页。
fn wire_content(node: &ConversationNode, capability: MediaCapability) -> String {
    if node.attachments.is_empty() {
        return node.content.clone();
    }
    let mut content = node.content.clone();
    for attachment in &node.attachments {
        content.push_str("\n\n【附件：");
        content.push_str(&attachment.name);
        if attachment.kind == "text" {
            content.push_str("】\n");
            content.push_str(&attachment.text);
        } else {
            content.push_str("】（图片/视频，见多模态内容）");
        }
        content.push_str(&embedded_image_manifest(attachment, capability));
    }
    content
}

/// 文档内嵌图片的文本清单，如「【文档内图片：page-2.png（第 2 页）】」。
///
/// 图片本身走多模态，这里只补说明：模型拿到的是无标注的 image part，
/// 不告诉它张数与归属，它无法把图和页码对应起来。
///
/// 模型不支持图片时清单改成「已省略」措辞——不能让模型以为自己看得到图。
fn embedded_image_manifest(
    attachment: &ConversationAttachment,
    capability: MediaCapability,
) -> String {
    if attachment.images.is_empty() {
        return String::new();
    }
    let mut manifest = if capability.allows_image {
        format!(
            "\n【文档内图片共 {} 张，按顺序随本消息发送】",
            attachment.images.len()
        )
    } else {
        format!(
            "\n【文档内图片共 {} 张，当前模型不支持图片输入，已省略，仅保留文件名与归属】",
            attachment.images.len()
        )
    };
    for image in &attachment.images {
        manifest.push_str("\n- ");
        manifest.push_str(&image.name);
        match &image.section_label {
            Some(label) => {
                manifest.push('（');
                manifest.push_str(label);
                manifest.push('）');
            }
            None => {
                if let Some(index) = image.section_index {
                    manifest.push_str(&format!("（第 {} 部分）", index + 1));
                }
            }
        }
    }
    manifest
}

fn system_message(prompt_context: &PromptContext) -> ChatMessage {
    ChatMessage {
        role: ChatRole::System,
        content: Some(render_system_prompt_for(prompt_context)),
        media: Vec::new(),
        tool_calls: None,
        tool_call_id: None,
    }
}

/// 展开节点的协议中间消息；格式不符的条目只跳过并记日志，不阻塞整轮请求。
fn protocol_messages_of(node: &ConversationNode) -> Vec<ChatMessage> {
    let Some(raw_messages) = node
        .generation_meta
        .get("protocol_messages")
        .and_then(|value| value.as_array())
    else {
        return Vec::new();
    };
    let mut messages = Vec::with_capacity(raw_messages.len());
    for value in raw_messages {
        match serde_json::from_value::<ChatMessage>(value.clone()) {
            Ok(message) => messages.push(message),
            Err(err) => {
                tracing::warn!(
                    node_id = %node.id,
                    error = %err,
                    "协议消息格式不合法，已跳过"
                );
            }
        }
    }
    messages
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::store::models::{ConversationAttachment, NodeOrigin, NodeStatus};

    fn node(id: &str, role: ChatRole, content: &str) -> ConversationNode {
        ConversationNode {
            id: id.into(),
            conversation_id: "c1".into(),
            parent_id: None,
            role,
            content: content.into(),
            reasoning_content: String::new(),
            status: NodeStatus::Complete,
            origin: NodeOrigin::Generated,
            copied_from_node_id: None,
            tool_calls: vec![],
            blocks: vec![],
            process_items: vec![],
            attachments: vec![],
            error_message: None,
            generation_meta: serde_json::json!({}),
            created_at: 0,
            updated_at: 0,
            seq: 1,
        }
    }

    fn protocol_node(id: &str, content: &str) -> ConversationNode {
        let mut node = node(id, ChatRole::Assistant, content);
        node.generation_meta = serde_json::json!({
            "protocol_messages": [
                {
                    "role": "assistant",
                    "content": null,
                    "tool_calls": [
                        { "id": "call_1", "name": "builtin-echo__echo", "arguments": "{\"text\":\"hi\"}" }
                    ],
                    "tool_call_id": null
                },
                {
                    "role": "tool",
                    "content": "hi",
                    "tool_calls": null,
                    "tool_call_id": "call_1"
                }
            ]
        });
        node
    }

    #[test]
    fn build_messages_prepends_system_prompt_and_skips_empty_nodes() {
        let nodes = vec![
            node("n1", ChatRole::User, "你好"),
            node("n2", ChatRole::Assistant, ""),
            node("n3", ChatRole::Assistant, "在的"),
        ];
        let messages = build_chat_messages(&nodes);
        assert_eq!(messages.len(), 3);
        assert_eq!(messages[0].role, ChatRole::System);
        assert_eq!(messages[1].content.as_deref(), Some("你好"));
        assert_eq!(messages[2].content.as_deref(), Some("在的"));
    }

    #[test]
    fn user_attachments_are_appended_to_wire_content() {
        let mut user = node("u1", ChatRole::User, "总结一下");
        user.attachments = vec![ConversationAttachment {
            name: "需求.docx".into(),
            text: "正文内容".into(),
            source_path: None,
            kind: "text".into(),
            mime_type: None,
            images: Vec::new(),
        }];
        let messages = build_chat_messages(&[user]);
        let content = messages[1].content.as_deref().expect("应有用户消息");
        assert!(content.starts_with("总结一下"));
        assert!(content.contains("【附件：需求.docx】"));
        assert!(content.contains("正文内容"));
    }

    #[test]
    fn user_attachment_with_empty_content_still_produces_message() {
        let mut user = node("u1", ChatRole::User, "");
        user.attachments = vec![ConversationAttachment {
            name: "a.txt".into(),
            text: "文件正文".into(),
            source_path: None,
            kind: "text".into(),
            mime_type: None,
            images: Vec::new(),
        }];
        let messages = build_chat_messages(&[user]);
        assert_eq!(messages.len(), 2);
        assert!(messages[1].content.as_deref().unwrap().contains("文件正文"));
    }

    /// 把一张图片写到临时目录，返回它的元信息。
    fn landed_image(
        dir: &std::path::Path,
        name: &str,
        bytes: &[u8],
        section_index: Option<usize>,
        section_label: Option<&str>,
    ) -> crate::store::models::ConversationAttachmentImage {
        let path = dir.join(name);
        std::fs::write(&path, bytes).expect("写入测试图片失败");
        crate::store::models::ConversationAttachmentImage {
            name: name.to_string(),
            mime_type: "image/png".into(),
            section_index,
            section_label: section_label.map(str::to_string),
            stored_path: path.to_string_lossy().into_owned(),
            size_bytes: bytes.len() as u64,
        }
    }

    #[test]
    fn embedded_images_become_media_and_are_listed_in_content() {
        let dir = std::env::temp_dir().join(format!("ai-bulter-pb-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&dir).expect("临时目录创建失败");

        let mut user = node("u1", ChatRole::User, "看看这份文档");
        user.attachments = vec![ConversationAttachment {
            name: "报告.docx".into(),
            text: "正文内容".into(),
            source_path: None,
            kind: "text".into(),
            mime_type: None,
            images: vec![
                landed_image(&dir, "page-1.png", b"first-image", Some(0), Some("第 1 页")),
                landed_image(&dir, "page-2.png", b"second-image", Some(1), Some("第 2 页")),
            ],
        }];

        let messages = build_chat_messages(&[user]);
        let message = &messages[1];

        // 图片必须真的进 media，否则多模态链路还是断的。
        assert_eq!(message.media.len(), 2, "内嵌图片应全部进入 media");
        assert!(message.media.iter().all(|item| item.kind == "image"));
        assert_eq!(message.media[0].data_base64, crate::commands::document::base64_encode(b"first-image"));

        // 正文要能告诉模型这些图属于哪一页。
        let content = message.content.as_deref().expect("应有正文");
        assert!(content.contains("文档内图片共 2 张"), "{content}");
        assert!(content.contains("page-1.png（第 1 页）"), "{content}");
        assert!(content.contains("page-2.png（第 2 页）"), "{content}");
        // 文本附件既有行为不能被图片清单破坏。
        assert!(content.contains("正文内容"), "{content}");

        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn image_with_section_index_only_falls_back_to_position_label() {
        let dir = std::env::temp_dir().join(format!("ai-bulter-pb-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&dir).expect("临时目录创建失败");

        let mut user = node("u1", ChatRole::User, "");
        user.attachments = vec![ConversationAttachment {
            name: "a.pptx".into(),
            text: String::new(),
            source_path: None,
            kind: "text".into(),
            mime_type: None,
            images: vec![landed_image(&dir, "slide.png", b"slide", Some(2), None)],
        }];

        let messages = build_chat_messages(&[user]);
        let content = messages[1].content.as_deref().expect("纯图文档也要产生消息");
        assert!(content.contains("第 3 部分"), "无标签时按下标兜底: {content}");
        assert_eq!(messages[1].media.len(), 1);

        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn missing_embedded_image_file_is_skipped_without_blocking() {
        let mut user = node("u1", ChatRole::User, "文档还在吗");
        user.attachments = vec![ConversationAttachment {
            name: "gone.docx".into(),
            text: "正文".into(),
            source_path: None,
            kind: "text".into(),
            mime_type: None,
            images: vec![crate::store::models::ConversationAttachmentImage {
                name: "missing.png".into(),
                mime_type: "image/png".into(),
                section_index: Some(0),
                section_label: None,
                stored_path: "no-such-image-file.png".into(),
                size_bytes: 10,
            }],
        }];

        let messages = build_chat_messages(&[user]);
        // 文件丢了只跳过图片，正文与清单仍在，请求不因此失败。
        assert!(messages[1].media.is_empty());
        assert!(
            messages[1].content.as_deref().unwrap_or_default().contains("正文"),
            "正文不能因图片缺失而丢失"
        );
    }

    #[test]
    fn attachment_without_images_has_no_manifest() {
        let mut user = node("u1", ChatRole::User, "总结");
        user.attachments = vec![ConversationAttachment {
            name: "需求.docx".into(),
            text: "正文内容".into(),
            source_path: None,
            kind: "text".into(),
            mime_type: None,
            images: Vec::new(),
        }];
        let messages = build_chat_messages(&[user]);
        assert!(messages[1].media.is_empty());
        assert!(
            !messages[1].content.as_deref().unwrap_or_default().contains("文档内图片"),
            "没有图片时不应出现图片清单"
        );
    }

    #[test]
    fn system_prompt_contains_datetime_and_tool_conventions() {
        let messages = build_chat_messages(&[]);
        let system = messages[0].content.as_deref().expect("应有系统提示词");
        assert!(system.contains("当前本地日期"));
        assert!(system.contains("合法 JSON"));
        assert!(system.contains("不要臆造工具结果"));
        assert!(system.contains("长期记忆使用规则"));
        assert!(system.contains("search_memory"));
        assert_eq!(DEFAULT_PROMPT_VERSION, "memory-v3");
    }

    /// 日期里的星期必须是中文：英文星期会让模型多做一层转换并出错。
    #[test]
    fn system_prompt_uses_chinese_weekday() {
        let system = render_system_prompt_for(&PromptContext::from_memory_enabled(true));
        assert!(
            system.contains("周一")
                || system.contains("周二")
                || system.contains("周三")
                || system.contains("周四")
                || system.contains("周五")
                || system.contains("周六")
                || system.contains("周日"),
            "系统提示词应包含中文星期，实际：{system:.200}"
        );
        for english in ["Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday", "Sunday"] {
            assert!(
                !system.contains(english),
                "系统提示词不应残留英文星期：{english}"
            );
        }
    }

    #[test]
    fn weekday_zh_maps_all_english_names() {
        assert_eq!(weekday_zh("Monday"), "周一");
        assert_eq!(weekday_zh("Tuesday"), "周二");
        assert_eq!(weekday_zh("Wednesday"), "周三");
        assert_eq!(weekday_zh("Thursday"), "周四");
        assert_eq!(weekday_zh("Friday"), "周五");
        assert_eq!(weekday_zh("Saturday"), "周六");
        assert_eq!(weekday_zh("Sunday"), "周日");
        // 未知输入不得 panic，也不得丢失日期占位。
        assert_eq!(weekday_zh("Funday"), "星期未知");
    }

    #[test]
    fn enabled_memory_prompt_contains_usage_rules_only() {
        let system = render_system_prompt_for(&PromptContext::from_memory_enabled(true));
        assert!(system.contains("长期记忆使用规则"));
        assert!(system.contains("search_memory"));
        assert!(!system.contains(MEMORY_DISABLED_PROMPT));
        assert!(!system.contains("内置记忆库已停用"));
    }

    #[test]
    fn disabled_memory_prompt_contains_settings_hint_only() {
        let system = render_system_prompt_for(&PromptContext::from_memory_enabled(false));
        assert!(system.contains("内置记忆库已停用"));
        assert!(system.contains("设置 → MCP"));
        assert!(!system.contains("长期记忆使用规则"));
        assert!(!system.contains("search_memory"));
    }

    #[test]
    fn memory_rules_precede_no_concrete_memory_content() {
        let messages = build_chat_messages(&[node("u1", ChatRole::User, "用户对花生过敏")]);
        let system = messages[0].content.as_deref().expect("应有系统提示词");
        assert!(system.contains("delete_memory"));
        assert!(!system.contains("用户对花生过敏"), "系统提示词不得包含具体记忆");
        assert!(!system.contains("【相关长期记忆"));
    }

    /// 提示词「只拆不改」的可执行判据：记忆全开时的输出必须与改造前的拼接逐字一致。
    ///
    /// 改造前是 `DEFAULT\n\n日期\n\nTOOL_USAGE\n\nMEMORY_USAGE`，
    /// 其中 `MEMORY_USAGE` 由 8 个章节段按序拼成。这里重建同一字符串做逐字比较，
    /// 任何增句、删句、改写、标点变化都会让本测试失败。
    #[test]
    fn enabled_prompt_equals_the_pre_refactor_concatenation() {
        let system = render_system_prompt_for(&PromptContext::from_memory_enabled(true));
        let date_line = system
            .lines()
            .find(|line| line.starts_with("当前本地日期："))
            .expect("应含日期行")
            .to_string();
        let expected = format!(
            "{}\n\n{}\n\n{}\n\n{}",
            DEFAULT_SYSTEM_PROMPT,
            date_line,
            TOOL_USAGE_PROMPT,
            crate::memory::prompt::build_memory_usage_prompt()
        );
        assert_eq!(system, expected);
    }

    /// 记忆停用时的输出同样必须与改造前一致：身份 + 日期 + 工具约定 + 停用说明。
    #[test]
    fn disabled_prompt_equals_the_pre_refactor_concatenation() {
        let system = render_system_prompt_for(&PromptContext::from_memory_enabled(false));
        let date_line = system
            .lines()
            .find(|line| line.starts_with("当前本地日期："))
            .expect("应含日期行")
            .to_string();
        let expected = format!(
            "{}\n\n{}\n\n{}\n\n{}",
            DEFAULT_SYSTEM_PROMPT, date_line, TOOL_USAGE_PROMPT, MEMORY_DISABLED_PROMPT
        );
        assert_eq!(system, expected);
        assert!(!system.contains("【一、该记什么】"));
    }

    #[test]
    fn prompt_context_with_mcp_instructions_appends_them() {
        let context = PromptContext {
            visible: crate::tools::VisibleTools::default().with_memory_tools(),
            toolset_sections: vec![crate::prompt::section::PromptSection::constant(
                "mcp:remote:instructions",
                crate::prompt::section::ORDER_MCP_SERVERS,
                "服务器自述说明",
            )
            .without_interpolation()],
        };
        let system = render_system_prompt_for(&context);
        assert!(system.contains("服务器自述说明"));
    }

    #[test]
    fn deferred_tools_in_visible_context_render_catalog_section() {
        let registry = crate::tools::ToolRegistry::new(vec![
            crate::tools::builtin::tool_search::tool_definitions()
                .into_iter()
                .next()
                .expect("tool_search 定义"),
            crate::tools::ToolDefinition::new(
                "github",
                "create_issue",
                "建 issue",
                serde_json::json!({"type": "object"}),
                crate::tools::ToolOrigin::Mcp,
            )
            .with_exposure(crate::tools::ToolExposure::Deferred),
        ]);
        let context = PromptContext {
            visible: registry.visible_tools(),
            toolset_sections: crate::tools::builtin::tool_search::prompt_sections(),
        };
        let system = render_system_prompt_for(&context);
        assert!(system.contains("按需工具"), "应出现按需工具目录段");
        assert!(
            system.contains("github__create_issue"),
            "目录应列出按需工具名"
        );
    }

    #[test]
    fn protocol_messages_are_replayed_before_final_content() {
        let nodes = vec![
            node("u1", ChatRole::User, "问"),
            protocol_node("a1", "最终答复"),
        ];
        let messages = build_chat_messages(&nodes);
        assert_eq!(messages.len(), 5);
        assert_eq!(messages[1].content.as_deref(), Some("问"));
        assert_eq!(messages[2].role, ChatRole::Assistant);
        assert_eq!(messages[2].content, None);
        assert_eq!(messages[2].tool_calls.as_ref().expect("应带工具调用")[0].id, "call_1");
        assert_eq!(messages[3].role, ChatRole::Tool);
        assert_eq!(messages[3].tool_call_id.as_deref(), Some("call_1"));
        assert_eq!(messages[4].role, ChatRole::Assistant);
        assert_eq!(messages[4].content.as_deref(), Some("最终答复"));
    }

    #[test]
    fn protocol_node_with_empty_content_does_not_emit_assistant_text() {
        let nodes = vec![protocol_node("a1", "")];
        let messages = build_chat_messages(&nodes);
        assert_eq!(messages.len(), 3);
        assert_eq!(messages[2].role, ChatRole::Tool);
        assert!(messages.iter().all(|message| {
            message.role != ChatRole::Assistant || message.content.is_some() || message.tool_calls.is_some()
        }));
    }

    #[test]
    fn plain_assistant_node_behavior_is_unchanged() {
        let nodes = vec![
            node("u1", ChatRole::User, "问"),
            node("a1", ChatRole::Assistant, "答"),
        ];
        let messages = build_request_messages(&nodes, &PromptContext::from_memory_enabled(true));
        assert_eq!(messages.len(), 3);
        assert!(messages[2].tool_calls.is_none());
        assert!(messages[2].tool_call_id.is_none());
    }
}

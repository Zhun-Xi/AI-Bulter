//! 提示词段落：段落结构、段序常量与渲染顺序。
//!
//! 结构抄 deepseek-harness `core/system-prompt`：
//! - `PromptSection{name, order, text}`，`text` 是「对当前可见工具集求值后返回字符串」
//!   的闭包，返回空串即表示本段不渲染（`renderPrompt` 的 `filter(text => text.length > 0)`）。
//! - 段序用命名常量集中分配（`SECTION_ORDERS`），留出间隔便于插入，不允许各处写魔法数。
//!
//! 段落**自检工具是否在场**（抄 `tool-schedule` 的写法），因此提示词永不承诺一个
//! 模型调不到的工具；这也是「记忆关闭时日程规则仍生效」的实现方式：同一段里的
//! 规则按可见工具集决定是否输出。

use crate::tools::VisibleTools;

/// 身份与表达约束；恒在。
pub const ORDER_IDENTITY: i32 = -1000;
/// 当前本地日期；恒在，但只精确到天以保持前缀稳定。
pub const ORDER_DATE: i32 = -900;
/// 跨工具行为约定；有任一工具时出现。
pub const ORDER_TOOL_CONVENTIONS: i32 = 100;
/// 按需加载工具目录；存在 Deferred 工具时出现。
pub const ORDER_TOOL_DEFERRED_CATALOG: i32 = 200;
/// 记忆库停用说明；无任何记忆工具时出现。
pub const ORDER_TOOL_MEMORY_DISABLED: i32 = 1050;
/// 记忆：该记 / 不该记什么（原【一】【二】）。
pub const ORDER_TOOL_MEMORY_EXTRACTION: i32 = 1100;
/// 记忆：一条记忆要写成什么样 + 硬性约束（原【三】【四】）。
pub const ORDER_TOOL_MEMORY_WRITING: i32 = 1110;
/// 记忆：不确定时怎么办（原【五】）。
pub const ORDER_TOOL_MEMORY_DEDUP: i32 = 1120;
/// 记忆：什么时候写（原【六】），含「未来计划必须同时建日程」。
pub const ORDER_TOOL_MEMORY_SCHEDULE_LINK: i32 = 1130;
/// 记忆：检索与召回（原【七】）。
pub const ORDER_TOOL_MEMORY_RECALL: i32 = 1140;
/// 记忆：删除（原【八】）。
pub const ORDER_TOOL_MEMORY_DELETE: i32 = 1150;
/// 记忆：原始依据（原【九】）。
pub const ORDER_TOOL_MEMORY_EVIDENCE: i32 = 1160;
/// 记忆：使用记忆（原【十】）。
pub const ORDER_TOOL_MEMORY_USAGE: i32 = 1170;
/// 脚本插件工具集提示词段落。
pub const ORDER_SCRIPT_SECTIONS: i32 = 2500;
/// 外部 MCP 服务器自述的 instructions。
pub const ORDER_MCP_SERVERS: i32 = 3000;

/// 段落正文：由当前可见工具集求值，返回空串表示本段不渲染。
pub type SectionText = Box<dyn Fn(&VisibleTools) -> String + Send + Sync>;

/// 一段系统提示词。
pub struct PromptSection {
    /// 段名；同名重复视为编程错误，渲染时按 `(order, name)` 稳定排序。
    pub name: String,
    pub order: i32,
    /// 是否需要插值。第三方文本（MCP instructions）必须关闭，避免服务器文本里的
    /// `{...}` 被当成模板变量展开。
    pub interpolate: bool,
    pub text: SectionText,
}

impl PromptSection {
    /// 静态文本段落。
    pub fn constant(name: impl Into<String>, order: i32, text: impl Into<String>) -> Self {
        let text = text.into();
        Self {
            name: name.into(),
            order,
            interpolate: true,
            text: Box::new(move |_visible| text.clone()),
        }
    }

    /// 条件段落：`enabled` 为真时输出 `text`，否则空串。
    pub fn when(
        name: impl Into<String>,
        order: i32,
        text: impl Into<String>,
        enabled: fn(&VisibleTools) -> bool,
    ) -> Self {
        let text = text.into();
        Self {
            name: name.into(),
            order,
            interpolate: true,
            text: Box::new(move |visible| {
                if enabled(visible) {
                    text.clone()
                } else {
                    String::new()
                }
            }),
        }
    }

    /// 委托段落：正文完全由 `build` 决定（用于「同一段按组合给不同文本」）。
    pub fn dynamic(
        name: impl Into<String>,
        order: i32,
        build: fn(&VisibleTools) -> String,
    ) -> Self {
        Self {
            name: name.into(),
            order,
            interpolate: true,
            text: Box::new(build),
        }
    }

    /// 关闭插值：用于第三方文本。
    pub fn without_interpolation(mut self) -> Self {
        self.interpolate = false;
        self
    }

    /// 渲染本段；返回 `None` 表示不输出。
    pub fn render(&self, visible: &VisibleTools) -> Option<String> {
        let text = (self.text)(visible);
        if text.trim().is_empty() {
            None
        } else {
            Some(text)
        }
    }
}

/// 按 `(order, name)` 排序后逐段求值、剔除空串、以空行连接。
///
/// 抄 deepseek-harness `renderPrompt`：顺序只由 `order`/`name` 决定，与注册顺序无关，
/// 因此同一组可见工具永远产出同一段字节，不击穿厂商 prompt 前缀缓存。
pub fn render_sections(sections: &[&PromptSection], visible: &VisibleTools) -> String {
    let mut ordered: Vec<&PromptSection> = sections.to_vec();
    ordered.sort_by(|left, right| {
        left.order
            .cmp(&right.order)
            .then_with(|| left.name.cmp(&right.name))
    });
    ordered
        .into_iter()
        .filter_map(|section| section.render(visible))
        .collect::<Vec<String>>()
        .join("\n\n")
}

#[cfg(test)]
mod tests {
    use super::*;

    fn visible_empty() -> VisibleTools {
        VisibleTools::default()
    }

    #[test]
    fn ordering_is_by_order_then_name() {
        let later = PromptSection::constant("zzz", 10, "后");
        let earlier = PromptSection::constant("aaa", -10, "前");
        let same_order_a = PromptSection::constant("aaa", 0, "同序A");
        let same_order_b = PromptSection::constant("bbb", 0, "同序B");

        let text = render_sections(
            &[&later, &same_order_b, &earlier, &same_order_a],
            &visible_empty(),
        );
        assert_eq!(text, "前\n\n同序A\n\n同序B\n\n后");
    }

    #[test]
    fn empty_sections_are_dropped() {
        let always = PromptSection::constant("always", 0, "恒在");
        let never = PromptSection::when("never", 1, "不该出现", |_| false);
        let blank = PromptSection::constant("blank", 2, "   ");
        let text = render_sections(&[&always, &never, &blank], &visible_empty());
        assert_eq!(text, "恒在");
    }

    #[test]
    fn conditional_section_reads_visible_tools() {
        let section = PromptSection::when("mem", 0, "记忆规则", |visible| {
            visible.has_provider(crate::tools::BuiltinProvider::Memory)
        });
        assert_eq!(section.render(&visible_empty()), None);

        let registry = crate::tools::ToolRegistry::new(vec![crate::tools::ToolDefinition::new(
            "builtin-memory",
            "search_memory",
            "检索",
            serde_json::json!({"type": "object"}),
            crate::tools::ToolOrigin::Builtin,
        )]);
        assert_eq!(
            section.render(&registry.visible_tools()).as_deref(),
            Some("记忆规则")
        );
    }

    #[test]
    fn dynamic_section_can_switch_text_by_tool_set() {
        let section = PromptSection::dynamic("cross", 0, |visible| {
            if visible.has_memory_writes() {
                "同时写两者".to_string()
            } else {
                "只写日程".to_string()
            }
        });
        assert_eq!(
            section.render(&visible_empty()).as_deref(),
            Some("只写日程")
        );
    }
}

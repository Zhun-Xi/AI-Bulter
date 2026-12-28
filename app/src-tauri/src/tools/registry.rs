//! 工具注册表：一张表持有全部已注册工具，负责稳定排序、可见性投影与按名反查。
//!
//! 结构抄 Codex `ToolRegistry{tools: IndexMap<ToolName, RegisteredTool>}`：
//! 单表是唯一权威，内置 provider 与外部 MCP 工具不进两张表。
//! 与 Codex 一致，注册表**不含** `enabled` 字段——是否出现在本轮请求里由
//! `ToolExposure`（投影层）决定，是否可被调用由注册表查表决定。

use std::cmp::Ordering;

use indexmap::IndexMap;

use crate::error::{AppError, AppResult};
use crate::llm::provider::ToolSpec;
use crate::tools::definition::{BuiltinProvider, ToolDefinition, ToolExposure, ToolOrigin};
use crate::tools::{naming, projection};

#[derive(Debug, Clone, Default)]
pub struct ToolRegistry {
    /// 键是 `model_name`：注册表内唯一，也是模型回传工具名时的反查键。
    tools: IndexMap<String, ToolDefinition>,
}

impl ToolRegistry {
    /// 组装注册表：先消解命名冲突，再按稳定顺序落表。
    ///
    /// 稳定排序抄 ZCode `orderProviderVisibleToolContracts` 的意图（内置在前、外部在后、
    /// 各自按名排序），理由同样是「tools 段字节稳定才不击穿厂商 prompt 前缀缓存」。
    /// ZCode 还要固定 `en-US` locale，因为它用 `localeCompare`；这里用纯 ASCII 字节比较，
    /// 结果与语言环境无关，无需 locale 参数。
    pub fn new(mut definitions: Vec<ToolDefinition>) -> Self {
        naming::assign_unique_model_names(&mut definitions);
        definitions.sort_by(compare_for_tools_segment);
        let mut tools = IndexMap::with_capacity(definitions.len());
        for definition in definitions {
            tools.insert(definition.model_name.clone(), definition);
        }
        Self { tools }
    }

    pub fn all_definitions(&self) -> Vec<&ToolDefinition> {
        self.tools.values().collect()
    }

    pub fn is_empty(&self) -> bool {
        self.tools.is_empty()
    }

    pub fn len(&self) -> usize {
        self.tools.len()
    }

    pub fn find(&self, model_name: &str) -> Option<&ToolDefinition> {
        self.tools.get(model_name)
    }

    /// 按模型可见名反查；未命中返回 `None`，调用方据此判定「未知工具」。
    pub fn resolve(&self, model_name: &str) -> Option<&ToolDefinition> {
        self.tools.get(model_name)
    }

    /// 本轮应声明给模型的工具：`Direct` 的全部，加上 `promote` 已提升的那些。
    pub fn visible(&self) -> Vec<&ToolDefinition> {
        self.tools
            .values()
            .filter(|definition| definition.exposure.is_direct())
            .collect()
    }

    /// 本轮可见工具的 `VisibleTools` 快照，供提示词段落门控求值。
    pub fn visible_tools(&self) -> VisibleTools {
        prompt_visible_tools(self.tools.values())
    }

    /// 是否存在可按需加载的工具：决定 `tool_search` 是否注入、目录段落是否渲染。
    pub fn has_deferred(&self) -> bool {
        self.tools
            .values()
            .any(|definition| definition.exposure.is_deferred())
    }

    /// 把 `tool_search` 命中的工具从 `Deferred` 提升为本轮 `Direct`。
    ///
    /// 语义抄 deepseek-harness `McpToolLoader.load()`：命中即真正注册进当前作用域，
    /// 后续请求可正常调用。这里只改本轮内存态，不落库，也不影响历史回放。
    /// 返回实际被提升的工具名，供工具结果告知模型。
    pub fn promote(&mut self, model_names: &[String]) -> Vec<String> {
        let mut promoted = Vec::new();
        for model_name in model_names {
            let Some(definition) = self.tools.get_mut(model_name) else {
                continue;
            };
            if !definition.exposure.is_deferred() {
                continue;
            }
            definition.exposure = ToolExposure::Direct;
            promoted.push(model_name.clone());
        }
        promoted
    }

    /// 每轮新建的注册表里，外部服务器的工具按 `tool_loading` 决定 `Direct` 或 `Deferred`。
    pub fn set_exposure_of_origin(
        &mut self,
        origin: ToolOrigin,
        exposure: ToolExposure,
    ) -> usize {
        let mut changed = 0;
        for definition in self.tools.values_mut() {
            if definition.origin == origin {
                definition.exposure = exposure;
                changed += 1;
            }
        }
        changed
    }

    /// 转成发给模型的工具声明：`Direct` 工具、白名单字段、可选注入 `intent`。
    /// 按工具集条目 id（如内置 `builtin-tool_search`）设置暴露策略。
    pub fn set_exposure_by_server_id(&mut self, server_id: &str, exposure: ToolExposure) -> usize {
        let mut changed = 0;
        for definition in self.tools.values_mut() {
            if definition.server_id == server_id {
                definition.exposure = exposure;
                changed += 1;
            }
        }
        changed
    }

    pub fn specs(&self) -> Vec<ToolSpec> {
        self.visible()
            .into_iter()
            .map(projection::to_spec)
            .collect()
    }

    pub fn specs_with_intent(&self) -> Vec<ToolSpec> {
        self.visible()
            .into_iter()
            .map(projection::to_spec_with_intent)
            .collect()
    }

    pub fn find_by_model_name(&self, model_name: &str) -> Option<&ToolDefinition> {
        self.tools.get(model_name)
    }
}

/// 本轮可见工具集：提示词段落门控的求值对象。
///
/// 只回答「模型此刻能不能看到某类工具」，不查数据库、不看服务器开关。
/// 抄 deepseek-harness 的做法——段落用 `ctx.tools.get(name, scope) !== undefined` 自检，
/// 保证提示词永不承诺一个模型调不到的工具。
#[derive(Debug, Clone, Default)]
pub struct VisibleTools {
    model_names: Vec<String>,
    providers: Vec<BuiltinProvider>,
    deferred_names: Vec<String>,
}

impl VisibleTools {
    pub fn has(&self, model_name: &str) -> bool {
        self.model_names.iter().any(|name| name == model_name)
    }

    /// 只在缺少完整注册表时使用的便捷构造：假定记忆检索与写入工具都在场。
    ///
    /// `prompt_builder::build_system_prompt(memory_enabled)` 保留了这个二元入口，
    /// 本方法让它能落到同一套段落门控上，而不必伪造整张注册表。
    pub fn with_memory_tools(mut self) -> Self {
        self.providers.push(BuiltinProvider::Memory);
        for name in [
            "builtin-memory__search_memory",
            "builtin-memory__list_memories",
            "builtin-memory__search_evidence",
            "builtin-memory__add_memory",
            "builtin-memory__update_memory",
            "builtin-memory__delete_memory",
        ] {
            self.model_names.push(name.to_string());
        }
        self
    }

    pub fn has_any(&self, model_names: &[&str]) -> bool {
        model_names.iter().any(|name| self.has(name))
    }

    pub fn has_provider(&self, provider: BuiltinProvider) -> bool {
        self.providers.contains(&provider)
    }

    pub fn is_empty(&self) -> bool {
        self.model_names.is_empty()
    }

    /// 记忆写工具：`add_memory` / `update_memory`。
    pub fn has_memory_writes(&self) -> bool {
        self.has_any(&["builtin-memory__add_memory", "builtin-memory__update_memory"])
    }

    /// 记忆检索类工具：`search_memory` / `list_memories`。
    pub fn has_recall_tools(&self) -> bool {
        self.has_any(&[
            "builtin-memory__search_memory",
            "builtin-memory__list_memories",
        ])
    }

    /// 任一记忆工具可见。
    pub fn has_memory(&self) -> bool {
        self.has_provider(BuiltinProvider::Memory)
    }

    pub fn has_schedule(&self) -> bool {
        self.has_provider(BuiltinProvider::Schedule)
    }

    /// 是否存在按需加载的工具（决定 `tool_search` 与目录段落是否出场）。
    pub fn has_deferred(&self) -> bool {
        !self.deferred_names.is_empty()
    }

    /// 按需工具的名字列表，供目录段落逐条列出。
    pub fn deferred_names(&self) -> &[String] {
        &self.deferred_names
    }
}

fn prompt_visible_tools<'a>(
    definitions: impl Iterator<Item = &'a ToolDefinition>,
) -> VisibleTools {
    let mut visible = VisibleTools::default();
    for definition in definitions {
        if definition.exposure.is_deferred() {
            visible.deferred_names.push(definition.model_name.clone());
            continue;
        }
        if !definition.exposure.is_direct() {
            continue;
        }
        visible.model_names.push(definition.model_name.clone());
        if definition.origin == ToolOrigin::Builtin {
            for provider in BuiltinProvider::ALL {
                if definition.server_id == provider.server_id()
                    && !visible.providers.contains(provider)
                {
                    visible.providers.push(*provider);
                }
            }
        }
    }
    visible
}

/// tools 段的排序规则：内置在前、外部 MCP 在后，各自按模型可见名升序。
///
/// 只看来源与名字，不看注册顺序或创建时间——这是字节稳定的前提。
fn compare_for_tools_segment(left: &ToolDefinition, right: &ToolDefinition) -> Ordering {
    let left_rank = origin_rank(left.origin);
    let right_rank = origin_rank(right.origin);
    left_rank
        .cmp(&right_rank)
        .then_with(|| left.model_name.as_bytes().cmp(right.model_name.as_bytes()))
}

fn origin_rank(origin: ToolOrigin) -> u8 {
    match origin {
        ToolOrigin::Builtin => 0,
        ToolOrigin::Mcp => 1,
        ToolOrigin::Script => 2,
    }
}

/// 注册表只接受内置 provider 的定义；外部工具必须带 `Mcp` 来源。
pub fn ensure_origin_matches(definition: &ToolDefinition, expected: ToolOrigin) -> AppResult<()> {
    if definition.origin == expected {
        Ok(())
    } else {
        Err(AppError::Internal(format!(
            "工具 {} 的来源与注册入口不一致",
            definition.model_name
        )))
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::tools::definition::{AllowAlways, ToolApprovalSpec};

    fn builtin(tool_name: &str, provider: BuiltinProvider) -> ToolDefinition {
        ToolDefinition::new(
            provider.server_id(),
            tool_name,
            "描述",
            serde_json::json!({"type": "object"}),
            ToolOrigin::Builtin,
        )
    }

    fn external(server_name: &str, tool_name: &str) -> ToolDefinition {
        ToolDefinition::new(
            server_name,
            tool_name,
            "描述",
            serde_json::json!({"type": "object"}),
            ToolOrigin::Mcp,
        )
    }

    #[test]
    fn empty_registry_has_no_specs_and_no_lookup() {
        let registry = ToolRegistry::new(Vec::new());
        assert!(registry.is_empty());
        assert!(registry.all_definitions().is_empty());
        assert!(registry.specs().is_empty());
        assert!(registry.resolve("builtin-echo__echo").is_none());
        assert!(!registry.has_deferred());
    }

    #[test]
    fn tools_segment_orders_builtin_first_then_mcp_by_name() {
        let registry = ToolRegistry::new(vec![
            external("zeta", "search"),
            builtin("echo", BuiltinProvider::Echo),
            external("alpha", "fetch"),
            builtin("add_memory", BuiltinProvider::Memory),
        ]);
        let names: Vec<&str> = registry
            .visible()
            .into_iter()
            .map(|definition| definition.model_name.as_str())
            .collect();
        assert_eq!(
            names,
            vec![
                "builtin-echo__echo",
                "builtin-memory__add_memory",
                "alpha__fetch",
                "zeta__search",
            ]
        );
    }

    #[test]
    fn ordering_is_independent_of_registration_order() {
        let forward = ToolRegistry::new(vec![
            external("a", "one"),
            builtin("echo", BuiltinProvider::Echo),
        ]);
        let backward = ToolRegistry::new(vec![
            builtin("echo", BuiltinProvider::Echo),
            external("a", "one"),
        ]);
        let names_of = |registry: &ToolRegistry| -> Vec<String> {
            registry
                .visible()
                .into_iter()
                .map(|definition| definition.model_name.clone())
                .collect()
        };
        assert_eq!(names_of(&forward), names_of(&backward));
    }

    #[test]
    fn deferred_tools_are_not_visible_until_promoted() {
        let mut registry = ToolRegistry::new(vec![
            external("remote", "search"),
            builtin("echo", BuiltinProvider::Echo),
        ]);
        registry.set_exposure_of_origin(ToolOrigin::Mcp, ToolExposure::Deferred);

        assert!(registry.has_deferred());
        let visible: Vec<&str> = registry
            .visible()
            .into_iter()
            .map(|definition| definition.model_name.as_str())
            .collect();
        assert_eq!(visible, vec!["builtin-echo__echo"]);
        assert!(
            registry
                .resolve("remote__search")
                .is_some_and(|definition| definition.exposure.is_deferred())
        );

        let promoted = registry.promote(&["remote__search".to_string()]);
        assert_eq!(promoted, vec!["remote__search".to_string()]);
        assert!(!registry.has_deferred());
        assert_eq!(registry.specs().len(), 2);
    }

    #[test]
    fn promote_ignores_unknown_names() {
        let mut registry = ToolRegistry::new(vec![builtin("echo", BuiltinProvider::Echo)]);
        let promoted = registry.promote(&["missing__tool".to_string()]);
        assert!(promoted.is_empty());
    }

    #[test]
    fn hidden_tools_are_registered_but_not_exposed() {
        let mut registry = ToolRegistry::new(vec![builtin("echo", BuiltinProvider::Echo)]);
        registry.set_exposure_by_server_id("builtin-echo", ToolExposure::Hidden);
        assert!(registry.visible().is_empty());
        assert!(registry.specs().is_empty());
        assert!(registry.resolve("builtin-echo__echo").is_some());
    }

    #[test]
    fn visible_tools_reports_providers_and_memory_writes() {
        let registry = ToolRegistry::new(vec![
            builtin("add_memory", BuiltinProvider::Memory),
            builtin("search_memory", BuiltinProvider::Memory),
            builtin("search_schedules", BuiltinProvider::Schedule),
        ]);
        let visible = registry.visible_tools();
        assert!(visible.has_provider(BuiltinProvider::Memory));
        assert!(visible.has_provider(BuiltinProvider::Schedule));
        assert!(visible.has_memory_writes());
        assert!(visible.has("builtin-memory__search_memory"));
        assert!(!visible.has("builtin-memory__delete_memory"));
    }

    #[test]
    fn visible_tools_ignores_deferred_tools() {
        let mut registry = ToolRegistry::new(vec![builtin(
            "search_memory",
            BuiltinProvider::Memory,
        )]);
        registry.set_exposure_by_server_id("builtin-memory", ToolExposure::Deferred);
        let visible = registry.visible_tools();
        assert!(!visible.has_provider(BuiltinProvider::Memory));
        assert!(!visible.has_memory_writes());
    }

    #[test]
    fn duplicate_names_are_disambiguated() {
        let registry = ToolRegistry::new(vec![
            builtin("echo", BuiltinProvider::Echo),
            builtin("echo", BuiltinProvider::Echo),
        ]);
        assert_eq!(registry.len(), 2);
        let names: Vec<String> = registry
            .visible()
            .into_iter()
            .map(|definition| definition.model_name.clone())
            .collect();
        assert_ne!(names[0], names[1]);
    }

    #[test]
    fn approval_specs_travel_with_definitions() {
        let mut definition = builtin("delete_memory", BuiltinProvider::Memory);
        definition.approval = ToolApprovalSpec {
            needs_approval: true,
            always_ask: true,
            allow_always: AllowAlways::Never,
        };
        definition.stop_turn_on_success = true;
        let registry = ToolRegistry::new(vec![definition]);
        let stored = registry.resolve("builtin-memory__delete_memory").expect("应可反查");
        assert!(stored.approval.always_ask);
        assert_eq!(stored.approval.allow_always, AllowAlways::Never);
        assert!(stored.stop_turn_on_success);
    }
}

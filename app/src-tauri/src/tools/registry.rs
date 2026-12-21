//! 工具注册表：只持有已组装好的工具定义，负责暴露给模型与按模型名反查。
//!
//! 注册表不连接 MCP 服务器，也不执行工具；连接与失败跳过由上层负责。

use crate::llm::provider::ToolSpec;
use crate::tools::definitions::ToolDefinition;
use crate::tools::naming;

#[derive(Debug, Clone, Default)]
pub struct ToolRegistry {
    definitions: Vec<ToolDefinition>,
}

impl ToolRegistry {
    pub fn new(definitions: Vec<ToolDefinition>) -> Self {
        Self { definitions }
    }

    pub fn all_definitions(&self) -> &[ToolDefinition] {
        &self.definitions
    }

    /// 转成发给模型的工具声明，名字统一使用规范化后的模型可见名。
    pub fn specs(&self) -> Vec<ToolSpec> {
        self.definitions
            .iter()
            .map(|definition| ToolSpec {
                name: definition.model_name.clone(),
                description: definition.description.clone(),
                parameters: definition.parameters.clone(),
            })
            .collect()
    }

    /// 转成发给模型的工具声明，并为每个工具自动注入可选 `intent` 字段。
    pub fn specs_with_intent(&self) -> Vec<ToolSpec> {
        self.definitions
            .iter()
            .map(|definition| ToolSpec {
                name: definition.model_name.clone(),
                description: definition.description.clone(),
                parameters: crate::agent::ui_tools::inject_intent_property(&definition.parameters),
            })
            .collect()
    }

    pub fn find_by_model_name(&self, model_name: &str) -> Option<&ToolDefinition> {
        naming::find_by_model_name(&self.definitions, model_name)
    }

    pub fn is_empty(&self) -> bool {
        self.definitions.is_empty()
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::tools::definitions::build_builtin_echo_definition;

    #[test]
    fn empty_registry_has_no_specs_and_no_lookup() {
        let registry = ToolRegistry::new(Vec::new());
        assert!(registry.is_empty());
        assert!(registry.all_definitions().is_empty());
        assert!(registry.specs().is_empty());
        assert!(registry.find_by_model_name("builtin-echo__echo").is_none());
    }

    #[test]
    fn registry_exposes_echo_spec_and_reverse_lookup() {
        let registry = ToolRegistry::new(vec![build_builtin_echo_definition()]);
        assert!(!registry.is_empty());

        let specs = registry.specs();
        assert_eq!(specs.len(), 1);
        assert_eq!(specs[0].name, "builtin-echo__echo");
        assert_eq!(specs[0].parameters["type"], "object");

        let found = registry
            .find_by_model_name("builtin-echo__echo")
            .expect("应能反查到内置 Echo");
        assert_eq!(found.server_id, "builtin-echo");
        assert_eq!(found.tool_name, "echo");
    }
}

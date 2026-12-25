//! tools 段投影：把内部的 `ToolDefinition` 压成发给模型的 `ToolSpec`。
//!
//! 抄 deepseek-harness `ToolsService.schemas()` 的白名单约定：执行函数、审批声明、
//! 加载策略、检索提示这些宿主字段**绝不**出现在模型请求里，只投影
//! `name` / `description` / `parameters`。
//!
//! `intent` 字段注入原本长在 `agent/ui_tools.rs`，导致 `tools` 反向依赖 `agent`；
//! 它本质上是参数 Schema 的投影规则，因此搬到这里，`agent` 只负责解析模型回传的意图。

use serde_json::{Map, Value};

use crate::llm::provider::ToolSpec;
use crate::tools::definition::ToolDefinition;

/// 模型可见的基础投影：只有三个白名单字段。
pub fn to_spec(definition: &ToolDefinition) -> ToolSpec {
    ToolSpec {
        name: definition.model_name.clone(),
        description: definition.description.clone(),
        parameters: definition.parameters.clone(),
    }
}

/// 在基础投影之上注入可选 `intent` 参数。
///
/// 所有工具（含外部 MCP）都会被注入，由执行前统一剥离，因此不会污染服务器的真实 Schema。
/// 工具若已自行声明 `intent`（`show_cards` / `send_message_to_user`），保持原声明不动。
pub fn to_spec_with_intent(definition: &ToolDefinition) -> ToolSpec {
    ToolSpec {
        name: definition.model_name.clone(),
        description: definition.description.clone(),
        parameters: inject_intent_property(&definition.parameters),
    }
}

/// 向参数 Schema 追加可选 `intent` 字符串属性。
pub fn inject_intent_property(parameters: &Value) -> Value {
    let mut schema = parameters.clone();
    let Some(object) = schema.as_object_mut() else {
        return schema;
    };
    if object.get("type").and_then(Value::as_str) != Some("object") {
        return schema;
    }
    let properties = object
        .entry("properties")
        .or_insert_with(|| Value::Object(Map::new()));
    let Some(properties) = properties.as_object_mut() else {
        return schema;
    };
    if properties.contains_key(INTENT_PROPERTY) {
        return schema;
    }
    properties.insert(
        INTENT_PROPERTY.to_string(),
        serde_json::json!({
            "type": "string",
            "description": "用简短自然的中文一句话说明当前操作，如「正在查看今天的待办事项」"
        }),
    );
    schema
}

/// 意图参数的属性名；执行前会被剥离，不进外部服务器。
pub const INTENT_PROPERTY: &str = "intent";

#[cfg(test)]
mod tests {
    use super::*;
    use crate::tools::definition::{BuiltinProvider, ToolOrigin};

    fn definition(parameters: Value) -> ToolDefinition {
        ToolDefinition::new(
            "builtin-echo",
            "echo",
            "回显",
            parameters,
            ToolOrigin::Builtin(BuiltinProvider::Echo),
        )
    }

    #[test]
    fn spec_projects_only_whitelisted_fields() {
        let mut tool = definition(serde_json::json!({"type": "object"}));
        tool.approval = crate::tools::definition::ToolApprovalSpec::ALWAYS_ASK;
        tool.stop_turn_on_success = true;
        tool.search_hint = Some("回显文本".into());
        tool.exposure = crate::tools::definition::ToolExposure::Deferred;

        let spec = to_spec(&tool);
        assert_eq!(spec.name, "builtin-echo__echo");
        assert_eq!(spec.description, "回显");
        assert_eq!(spec.parameters, serde_json::json!({"type": "object"}));
        // ToolSpec 只有三个字段，构造上就无法泄漏宿主元数据。
    }

    #[test]
    fn intent_is_injected_once() {
        let tool = definition(serde_json::json!({
            "type": "object",
            "properties": {"text": {"type": "string"}},
            "required": ["text"]
        }));
        let spec = to_spec_with_intent(&tool);
        let properties = spec.parameters["properties"].as_object().expect("properties");
        assert!(properties.contains_key("text"));
        assert!(properties.contains_key("intent"));
        assert_eq!(spec.parameters["required"], serde_json::json!(["text"]));

        let again = inject_intent_property(&spec.parameters);
        assert_eq!(again, spec.parameters);
    }

    #[test]
    fn existing_intent_declaration_is_preserved() {
        let declared = serde_json::json!({
            "type": "object",
            "properties": {"intent": {"type": "string", "description": "工具自带说明"}}
        });
        let injected = inject_intent_property(&declared);
        assert_eq!(
            injected["properties"]["intent"]["description"],
            "工具自带说明"
        );
    }

    #[test]
    fn non_object_schema_is_returned_unchanged() {
        let schema = serde_json::json!({"type": "string"});
        assert_eq!(inject_intent_property(&schema), schema);
        let loose = serde_json::json!({"type": "object", "additionalProperties": true});
        let injected = inject_intent_property(&loose);
        assert_eq!(injected["additionalProperties"], true);
        assert!(injected["properties"]["intent"].is_object());
    }
}

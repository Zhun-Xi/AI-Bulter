//! 内置工具检索 provider：把按需加载（Deferred）的工具提升为本轮可调用。
//!
//! 设计抄三家共识：
//! - 参数 `{query, limit}` 抄 Codex `create_tool_search_tool`；
//! - 检索算法（`select:` 精确 / 工具名精确 / `mcp__` 前缀 / 关键词分词）抄 ZCode `searchTools`；
//! - 「加载即真正提升为可调用」抄 deepseek-harness `McpToolLoader.load()`。
//!
//! 不做 ZCode 的 `DeferredToolCall` 包装工具：那会多一层参数校验，且审批键不再是
//! 真实 `model_name`。Codex 与 DSH 都走「提升」路径，更简单也更不容易失配。

use serde_json::{Value, json};

use crate::prompt::section::{
    ORDER_TOOL_DEFERRED_CATALOG, PromptSection,
};
use crate::tools::builtin::{BuiltinExecuteContext, BuiltinExecuteFuture};
use crate::tools::definition::{
    BuiltinProvider, ToolApprovalSpec, ToolCallResult, ToolDefinition, ToolOrigin,
};
use crate::tools::registry::ToolRegistry;
use crate::tools::VisibleTools;

pub const TOOL_NAME: &str = "tool_search";
/// 默认返回条数。
pub const DEFAULT_LIMIT: usize = 5;
const MAX_LIMIT: usize = 20;

/// 工具定义。恒 `Skip` 审批：只读本地目录，无副作用。
pub fn tool_definitions() -> Vec<ToolDefinition> {
    vec![
        ToolDefinition::new(
            crate::tools::definition::BuiltinProvider::ToolSearch.server_id(),
            TOOL_NAME,
            "加载按需工具的完整定义。按需工具默认只按名字出现在系统提示词里，\
拿不到参数定义就无法调用；用本工具按关键词检索，命中后会给出完整 JSON Schema，\
并在本轮后续调用中可直接使用。不支持正则：用空格分隔的关键词做宽泛检索，\
或用 select:<name>[,<name>...] 精确点名。",
            json!({
                "type": "object",
                "properties": {
                    "query": {
                        "type": "string",
                        "description": "检索词。用空格分隔关键词，或 select:<name>[,<name>...] 精确点名。"
                    },
                    "limit": {
                        "type": "integer",
                        "minimum": 1,
                        "maximum": 20,
                        "description": "最多返回多少个工具，默认 5"
                    }
                },
                "required": ["query"],
                "additionalProperties": false
            }),
            ToolOrigin::Builtin(BuiltinProvider::ToolSearch),
        )
        .with_approval(ToolApprovalSpec::SKIP)
        .with_search_hint("检索并加载按需工具的完整参数定义"),
    ]
}

/// 目录段落：存在按需工具时才出现。文案结构抄 deepseek-harness `catalog()`。
pub fn prompt_sections() -> Vec<PromptSection> {
    vec![PromptSection::dynamic(
        "tool:deferred-catalog",
        ORDER_TOOL_DEFERRED_CATALOG,
        |visible| {
            if !visible.has_deferred() {
                return String::new();
            }
            let mut lines = vec![
                "### 按需工具".to_string(),
                format!(
                    "以下工具此刻不在你的工具列表里。调用前先用 {} 加载它们的完整定义：",
                    TOOL_NAME
                ),
            ];
            for name in visible.deferred_names() {
                lines.push(format!("- {name}"));
            }
            lines.join("\n")
        },
    )]
}

/// 检索结果。
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct SearchHit {
    pub model_name: String,
    pub description: String,
    pub parameters: Value,
}

/// 在注册表里检索按需工具，返回命中项（不修改注册表）。
pub fn search(registry: &ToolRegistry, query: &str, limit: Option<usize>) -> Vec<SearchHit> {
    let limit = limit.unwrap_or(DEFAULT_LIMIT).clamp(1, MAX_LIMIT);
    let deferred: Vec<&ToolDefinition> = registry
        .all_definitions()
        .into_iter()
        .filter(|definition| definition.exposure.is_deferred())
        .collect();
    if deferred.is_empty() {
        return Vec::new();
    }

    let query = query.trim();
    if query.is_empty() {
        return Vec::new();
    }

    // 1) select:<name>[,<name>...] 精确点名。
    if let Some(rest) = query.strip_prefix("select:").or_else(|| {
        query
            .strip_prefix("SELECT:")
    }) {
        let mut hits = Vec::new();
        for name in rest.split(',').map(str::trim).filter(|name| !name.is_empty()) {
            for definition in &deferred {
                if definition.model_name == name
                    || definition.tool_name == name
                    || definition
                        .model_name
                        .ends_with(&format!("__{name}"))
                {
                    push_hit(&mut hits, definition);
                }
            }
        }
        hits.truncate(limit);
        return hits;
    }

    let lowered = query.to_lowercase();

    // 2) 工具名精确匹配。
    let mut hits = Vec::new();
    for definition in &deferred {
        if definition.model_name.eq_ignore_ascii_case(query) {
            push_hit(&mut hits, definition);
        }
    }
    if !hits.is_empty() {
        hits.truncate(limit);
        return hits;
    }

    // 3) mcp__ 前缀匹配。
    if lowered.starts_with("mcp__") {
        for definition in &deferred {
            if definition.model_name.to_lowercase().starts_with(&lowered) {
                push_hit(&mut hits, definition);
            }
        }
        if !hits.is_empty() {
            hits.truncate(limit);
            return hits;
        }
    }

    // 4) 关键词分词匹配：名字片段优先，其次描述与检索提示。
    let tokens: Vec<String> = lowered
        .split(|character: char| character.is_whitespace() || character == ',')
        .filter(|token| !token.is_empty())
        .map(str::to_string)
        .collect();
    let mut scored: Vec<(usize, &ToolDefinition)> = Vec::new();
    for definition in &deferred {
        let names = tokenize_name(&definition.model_name);
        let haystack = format!(
            "{} {} {}",
            definition.model_name,
            definition.description,
            definition.search_hint.as_deref().unwrap_or_default()
        )
        .to_lowercase();
        let mut score = 0;
        for token in &tokens {
            if names.iter().any(|part| part == token) {
                score += 3;
            } else if names.iter().any(|part| part.contains(token.as_str())) {
                score += 2;
            } else if haystack.contains(token.as_str()) {
                score += 1;
            }
        }
        if score > 0 {
            scored.push((score, definition));
        }
    }
    scored.sort_by(|left, right| {
        right
            .0
            .cmp(&left.0)
            .then_with(|| left.1.model_name.cmp(&right.1.model_name))
    });
    for (_, definition) in scored {
        push_hit(&mut hits, definition);
    }
    hits.truncate(limit);
    hits
}

fn push_hit(hits: &mut Vec<SearchHit>, definition: &ToolDefinition) {
    if hits
        .iter()
        .any(|hit| hit.model_name == definition.model_name)
    {
        return;
    }
    hits.push(SearchHit {
        model_name: definition.model_name.clone(),
        description: definition.description.clone(),
        parameters: definition.parameters.clone(),
    });
}

/// 把模型可见名拆成可比较的词片段：`mcp__github__create_issue` →
/// `["mcp", "github", "create", "issue", "createissue"]`。
fn tokenize_name(model_name: &str) -> Vec<String> {
    let mut parts: Vec<String> = model_name
        .split(['_', '-', '.'])
        .filter(|part| !part.is_empty())
        .map(str::to_lowercase)
        .collect();
    // `mcp__server__tool` 形状额外给一个合并形式，便于 `createissue` 这类查询命中。
    if let Some((server, tool)) = model_name
        .strip_prefix("mcp__")
        .and_then(|rest| rest.split_once("__"))
    {
        parts.push(format!(
            "{}{}",
            server.to_lowercase(),
            tool.replace('_', "").to_lowercase()
        ));
    }
    parts
}

/// 执行：检索并把命中项提升为本轮 `Direct`，返回给模型的结果里带完整 schema。
pub fn execute(
    registry: &mut ToolRegistry,
    arguments: &Value,
) -> Result<String, String> {
    let object = arguments
        .as_object()
        .ok_or_else(|| "参数必须是 JSON 对象".to_string())?;
    let query = object
        .get("query")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|value| !value.is_empty())
        .ok_or_else(|| "缺少必需参数 query".to_string())?;
    let limit = match object.get("limit") {
        Some(value) => value
            .as_u64()
            .map(|value| value as usize)
            .ok_or_else(|| "参数 limit 必须是整数".to_string())?
            .into(),
        None => None,
    };

    let hits = search(registry, query, limit);
    if hits.is_empty() {
        return Ok(json!({
            "query": query,
            "matches": [],
            "totalDeferred": registry
                .all_definitions()
                .into_iter()
                .filter(|definition| definition.exposure.is_deferred())
                .count(),
        })
        .to_string());
    }

    let names: Vec<String> = hits.iter().map(|hit| hit.model_name.clone()).collect();
    let promoted = registry.promote(&names);
    let matches: Vec<Value> = hits
        .iter()
        .map(|hit| {
            json!({
                "name": hit.model_name,
                "description": hit.description,
                "parameters": hit.parameters,
                "loaded": promoted.iter().any(|name| name == &hit.model_name),
            })
        })
        .collect();
    Ok(json!({ "query": query, "matches": matches }).to_string())
}

/// 按需工具是否存在：决定 `tool_search` 自身要不要注入。
pub fn should_expose(visible: &VisibleTools) -> bool {
    visible.has_deferred()
}

/// 统一执行入口：按参数检索并把命中项提升为本轮直接可见。
pub fn execute_tool<'a>(
    context: &'a mut BuiltinExecuteContext<'_>,
    _tool_name: &str,
    arguments: Value,
) -> BuiltinExecuteFuture<'a> {
    let result = execute(context.registry, &arguments);
    Box::pin(async move {
        let text = result?;
        Ok(ToolCallResult::success(text))
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::tools::ToolDefinition;
    use crate::tools::definition::ToolExposure;

    fn deferred(server: &str, tool: &str, description: &str) -> ToolDefinition {
        ToolDefinition::new(
            server,
            tool,
            description,
            json!({"type": "object", "properties": {}}),
            ToolOrigin::Mcp,
        )
        .with_exposure(ToolExposure::Deferred)
    }

    fn registry_with_deferred() -> ToolRegistry {
        ToolRegistry::new(vec![
            deferred("github", "create_issue", "Create an issue in a repository"),
            deferred("github", "list_pulls", "List pull requests"),
            deferred("weather", "get_forecast", "Get the weather forecast"),
        ])
    }

    #[test]
    fn definitions_are_skip_and_direct() {
        let definitions = tool_definitions();
        assert_eq!(definitions.len(), 1);
        assert_eq!(definitions[0].model_name, "builtin-tool_search__tool_search");
        assert_eq!(definitions[0].approval, ToolApprovalSpec::SKIP);
    }

    #[test]
    fn select_query_returns_exact_tools() {
        let registry = registry_with_deferred();
        let hits = search(&registry, "select:github__create_issue", None);
        assert_eq!(hits.len(), 1);
        assert_eq!(hits[0].model_name, "github__create_issue");
    }

    #[test]
    fn exact_name_query_wins_over_keywords() {
        let registry = registry_with_deferred();
        let hits = search(&registry, "weather__get_forecast", None);
        assert_eq!(hits.len(), 1);
    }

    #[test]
    fn keyword_query_ranks_name_matches_first() {
        let registry = registry_with_deferred();
        let hits = search(&registry, "pull", None);
        assert_eq!(hits[0].model_name, "github__list_pulls");
    }

    #[test]
    fn description_match_is_also_found() {
        let registry = registry_with_deferred();
        let hits = search(&registry, "forecast", None);
        assert!(hits.iter().any(|hit| hit.model_name == "weather__get_forecast"));
    }

    #[test]
    fn execute_promotes_hits_and_reports_schema() {
        let mut registry = registry_with_deferred();
        let arguments = json!({"query": "select:github__create_issue"});
        let reply = execute(&mut registry, &arguments).expect("应成功");
        let parsed: Value = serde_json::from_str(&reply).expect("结果应为 JSON");
        assert_eq!(parsed["matches"][0]["name"], "github__create_issue");
        assert_eq!(parsed["matches"][0]["loaded"], true);
        assert_eq!(
            registry
                .find("github__create_issue")
                .expect("应存在")
                .exposure,
            ToolExposure::Direct
        );
        // 其余按需工具保持未加载。
        assert!(registry
            .find("weather__get_forecast")
            .expect("应存在")
            .exposure
            .is_deferred());
    }

    #[test]
    fn execute_without_match_reports_empty_and_keeps_deferred() {
        let mut registry = registry_with_deferred();
        let reply = execute(&mut registry, &json!({"query": "nonexistent-topic"}))
            .expect("应成功");
        let parsed: Value = serde_json::from_str(&reply).expect("结果应为 JSON");
        assert_eq!(parsed["matches"], json!([]));
        assert_eq!(parsed["totalDeferred"], 3);
    }

    #[test]
    fn execute_rejects_bad_arguments() {
        let mut registry = registry_with_deferred();
        assert!(execute(&mut registry, &json!({})).is_err());
        assert!(execute(&mut registry, &json!({"query": "x", "limit": "many"})).is_err());
        assert!(execute(&mut registry, &json!("text")).is_err());
    }

    #[test]
    fn catalog_section_lists_deferred_names() {
        let registry = registry_with_deferred();
        let visible = registry.visible_tools();
        assert!(visible.has_deferred());
        let sections = prompt_sections();
        let text = sections[0].render(&visible).expect("应渲染");
        assert!(text.contains("github__create_issue"));
        assert!(text.contains("tool_search"));
    }

    #[test]
    fn catalog_section_absent_without_deferred_tools() {
        let registry = ToolRegistry::new(vec![ToolDefinition::new(
            "builtin-echo",
            "echo",
            "回显",
            json!({"type": "object"}),
            ToolOrigin::Builtin(BuiltinProvider::Echo),
        )]);
        let visible = registry.visible_tools();
        assert!(!visible.has_deferred());
        assert!(prompt_sections()[0].render(&visible).is_none());
    }

    #[test]
    fn limit_is_clamped() {
        let registry = registry_with_deferred();
        let hits = search(&registry, "github", Some(999));
        assert!(hits.len() <= MAX_LIMIT);
        let hits = search(&registry, "github", Some(0));
        assert_eq!(hits.len(), 1, "0 应被夹到 1");
    }
}

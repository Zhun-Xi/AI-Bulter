//! 模型可见工具名规范化：字符清洗、长度限制、冲突消解与反查。
//!
//! 移植自 Codex 的 `sanitize_responses_api_tool_name` 与
//! `normalize_tools_for_model_with_prefix`，简化为「服务器加工具」两级命名。

use std::collections::HashSet;

use crate::tools::definitions::ToolDefinition;

const MAX_MODEL_NAME_LENGTH: usize = 64;
const MODEL_NAME_DELIMITER: &str = "__";
const HASH_LENGTH: usize = 8;
const FNV1A_OFFSET_BASIS: u32 = 0x811c_9dc5;
const FNV1A_PRIME: u32 = 0x0100_0193;

/// 只保留 ASCII 字母、数字、下划线与连字符，其余字符替换为 `_`；空结果回退为 `_`。
pub fn sanitize_tool_name(name: &str) -> String {
    let mut sanitized = String::with_capacity(name.len());
    for character in name.chars() {
        if character.is_ascii_alphanumeric() || character == '_' || character == '-' {
            sanitized.push(character);
        } else {
            sanitized.push('_');
        }
    }

    if sanitized.is_empty() {
        "_".to_string()
    } else {
        sanitized
    }
}

/// 拼接模型可见名：`sanitize(server_id)__sanitize(tool_name)`，超长时截断并追加短哈希。
pub fn build_model_name(server_id: &str, tool_name: &str) -> String {
    let base_name = format!(
        "{}{}{}",
        sanitize_tool_name(server_id),
        MODEL_NAME_DELIMITER,
        sanitize_tool_name(tool_name)
    );
    if base_name.chars().count() <= MAX_MODEL_NAME_LENGTH {
        return base_name;
    }

    fit_model_name_with_suffix(&base_name, &format!("_{}", fnv1a_hash_hex(&base_name)))
}

/// 为整批定义重新分配唯一的模型可见名，冲突时追加短哈希，仍冲突则追加递增序号。
pub fn assign_unique_model_names(definitions: &mut [ToolDefinition]) {
    let mut used_names: HashSet<String> = HashSet::new();

    for definition in definitions.iter_mut() {
        let base_name = build_model_name(&definition.server_id, &definition.tool_name);
        let raw_identity = format!("{}\0{}", definition.server_id, definition.tool_name);
        let mut candidate_name = base_name.clone();

        if used_names.contains(&candidate_name) {
            candidate_name = fit_model_name_with_suffix(
                &candidate_name,
                &format!("_{}", fnv1a_hash_hex(&raw_identity)),
            );
        }

        let mut collision_index = 2;
        while used_names.contains(&candidate_name) {
            candidate_name = fit_model_name_with_suffix(&base_name, &format!("_{collision_index}"));
            collision_index += 1;
        }

        definition.model_name = candidate_name.clone();
        used_names.insert(candidate_name);
    }
}

/// 按模型可见名反查工具定义；名字在注册表中唯一，因此结果要么唯一要么为空。
pub fn find_by_model_name<'a>(
    definitions: &'a [ToolDefinition],
    model_name: &str,
) -> Option<&'a ToolDefinition> {
    definitions
        .iter()
        .find(|definition| definition.model_name == model_name)
}

/// 把后缀拼到名字末尾，必要时从前面截断，保证总长不超过上限。
fn fit_model_name_with_suffix(name: &str, suffix: &str) -> String {
    let max_prefix_length = MAX_MODEL_NAME_LENGTH.saturating_sub(suffix.len());
    let prefix: String = name.chars().take(max_prefix_length).collect();
    format!("{prefix}{suffix}")
}

/// 项目内自实现的 FNV-1a 32 位哈希，输出固定 8 位小写十六进制。
fn fnv1a_hash_hex(input: &str) -> String {
    let mut hash = FNV1A_OFFSET_BASIS;
    for byte in input.as_bytes() {
        hash ^= u32::from(*byte);
        hash = hash.wrapping_mul(FNV1A_PRIME);
    }
    format!("{hash:0width$x}", width = HASH_LENGTH)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::tools::definitions::ToolSource;

    fn build_test_definition(server_id: &str, tool_name: &str) -> ToolDefinition {
        ToolDefinition {
            server_id: server_id.to_string(),
            tool_name: tool_name.to_string(),
            model_name: String::new(),
            description: String::new(),
            parameters: serde_json::json!({"type": "object"}),
            source: ToolSource::Mcp,
        }
    }

    fn is_allowed_name(name: &str) -> bool {
        name.chars().all(|character| {
            character.is_ascii_alphanumeric() || character == '_' || character == '-'
        })
    }

    #[test]
    fn sanitize_replaces_illegal_characters() {
        assert_eq!(
            sanitize_tool_name("my server.tool/中文"),
            "my_server_tool___"
        );
        assert_eq!(sanitize_tool_name("keep-DEF_123"), "keep-DEF_123");
        assert_eq!(sanitize_tool_name(""), "_");
        assert_eq!(sanitize_tool_name("中"), "_");
    }

    #[test]
    fn build_model_name_joins_with_double_underscore() {
        assert_eq!(build_model_name("server 1", "do.it"), "server_1__do_it");
        assert_eq!(
            build_model_name("builtin-echo", "echo"),
            "builtin-echo__echo"
        );
    }

    #[test]
    fn build_model_name_truncates_long_name_to_64_with_hash() {
        let long_server_id = "s".repeat(80);
        let model_name = build_model_name(&long_server_id, "a_tool");

        assert_eq!(model_name.chars().count(), MAX_MODEL_NAME_LENGTH);
        assert!(is_allowed_name(&model_name));
        let suffix = &model_name[model_name.len() - (HASH_LENGTH + 1)..];
        assert!(suffix.starts_with('_'));
        assert!(
            suffix[1..]
                .chars()
                .all(|character| character.is_ascii_hexdigit())
        );
        assert_eq!(model_name, build_model_name(&long_server_id, "a_tool"));
    }

    #[test]
    fn assign_unique_model_names_resolves_duplicates() {
        let mut definitions = vec![
            build_test_definition("server", "tool"),
            build_test_definition("server", "tool"),
            build_test_definition("server", "tool"),
        ];

        assign_unique_model_names(&mut definitions);

        let names: HashSet<&String> = definitions
            .iter()
            .map(|definition| &definition.model_name)
            .collect();
        assert_eq!(names.len(), 3);
        assert!(
            definitions
                .iter()
                .all(|definition| definition.model_name.chars().count() <= MAX_MODEL_NAME_LENGTH)
        );
        assert_eq!(definitions[0].model_name, "server__tool");
        assert!(definitions[1].model_name.starts_with("server__tool_"));
        assert_eq!(definitions[2].model_name, "server__tool_2");
    }

    #[test]
    fn assign_unique_model_names_keeps_long_names_within_limit() {
        let long_server_id = "s".repeat(60);
        let mut definitions = vec![
            build_test_definition(&long_server_id, "first"),
            build_test_definition(&long_server_id, "second"),
            build_test_definition(&long_server_id, "first"),
        ];

        assign_unique_model_names(&mut definitions);

        let names: HashSet<&String> = definitions
            .iter()
            .map(|definition| &definition.model_name)
            .collect();
        assert_eq!(names.len(), 3);
        for definition in &definitions {
            assert!(definition.model_name.chars().count() <= MAX_MODEL_NAME_LENGTH);
            assert!(is_allowed_name(&definition.model_name));
        }
    }

    #[test]
    fn find_by_model_name_returns_unique_definition() {
        let mut definitions = vec![
            build_test_definition("server-a", "tool"),
            build_test_definition("server-a", "tool"),
        ];
        assign_unique_model_names(&mut definitions);

        for definition in &definitions {
            let found = find_by_model_name(&definitions, &definition.model_name)
                .expect("已分配的名字必须能反查到");
            assert_eq!(found.server_id, "server-a");
            assert_eq!(found.tool_name, "tool");
        }
        assert!(find_by_model_name(&definitions, "missing__tool").is_none());
    }
}

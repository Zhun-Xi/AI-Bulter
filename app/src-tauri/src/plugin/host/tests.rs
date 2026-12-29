use super::*;

use crate::error::AppResult;
use crate::llm::secret_store::SecretStore;
use crate::session::generation_registry::GenerationRegistry;
use crate::session::temp_session_store::TempSessionStore;
use crate::store::db::Database;
use crate::store::migration;
use serde_json::json;

fn test_state() -> crate::AppState {
    let database = Database::open_in_memory().expect("内存库打开失败");
    database
        .with_conn(|conn| -> AppResult<()> {
            migration::run_migrations(conn)?;
            Ok(())
        })
        .expect("迁移失败");
    let plugins = PluginHost::new(&database).expect("插件宿主初始化失败");
    crate::AppState {
        db: database,
        temp_sessions: TempSessionStore::new(),
        generation: GenerationRegistry::new(),
        secrets: SecretStore::new(&std::env::temp_dir()),
        approvals: crate::agent::approval_registry::ApprovalRegistry::new(),
        mcp: crate::mcp::McpManager::new(),
        scripts: crate::script::ScriptManager::new(std::env::temp_dir()),
        plugins,
        compaction_cache: crate::llm::compaction::CompactionCache::new(),
        memory: crate::memory::MemoryService::new(std::env::temp_dir()),
        data_dir: std::path::PathBuf::from("."),
    }
}

#[tokio::test]
async fn default_plugin_views_expose_tool_counts_and_approval_rules_stay_mapped() {
    let state = test_state();
    let views = state
        .plugins
        .list_plugin_views(&state)
        .await
        .expect("列表失败");
    let count = |id: &str| {
        views
            .iter()
            .find(|view| view.id == id)
            .map(|view| view.tool_count)
            .unwrap_or(0)
    };
    // 默认启用：记忆 6 + 日程 6 + 交互 2；Echo 默认停用。
    assert_eq!(count("builtin-memory"), 6);
    assert_eq!(count("builtin-schedule"), 6);
    assert_eq!(count("builtin-ui"), 2);
    assert_eq!(count("builtin-echo"), 0);

    // 既有审批规则中的模型工具名均属于内置工具命名空间。
    let rule_names: Vec<String> = state
        .db
        .with_conn(|conn| {
            let mut stmt =
                conn.prepare("SELECT model_name FROM tool_approval_rules ORDER BY model_name")?;
            let rows = stmt.query_map([], |row| row.get::<_, String>(0))?;
            let mut names = Vec::new();
            for row in rows {
                names.push(row?);
            }
            Ok(names)
        })
        .expect("读取审批规则失败");
    assert_eq!(rule_names.len(), 10);
    for model_name in &rule_names {
        assert!(
            model_name.starts_with("builtin-"),
            "审批规则 {model_name} 应指向内置工具"
        );
    }

    let echo_view = state
        .plugins
        .set_enabled(&state, "builtin-echo", true)
        .await
        .expect("启用 Echo 失败");
    assert!(echo_view.enabled);
    assert_eq!(echo_view.tool_count, 1);
}

#[tokio::test]
async fn toggling_builtin_plugins_changes_views_immediately_and_bumps_revision() {
    let state = test_state();
    let rev = state.plugins.revision();
    let disabled_view = state
        .plugins
        .set_enabled(&state, "builtin-schedule", false)
        .await
        .expect("停用日程失败");
    assert!(state.plugins.revision() > rev, "启停必须递增 revision");
    assert!(!disabled_view.enabled);
    assert_eq!(disabled_view.tool_count, 0, "停用插件不贡献工具");
    assert!(disabled_view
        .capabilities
        .contains(&PluginCapabilityTag::Tools));
    assert!(!disabled_view
        .capabilities
        .contains(&PluginCapabilityTag::McpServer));

    // 工具注册表由远端工具层每轮重新组装，停用后对应内置工具不再出现。
    let registry = crate::agent::tool_assembly::build_tool_registry(&state).await;
    assert_eq!(registry.all_definitions().len(), 10);
    assert!(registry
        .resolve("builtin-schedule__search_schedules")
        .is_none());
    assert!(registry
        .resolve("builtin-memory__search_memory")
        .is_some());
}

#[tokio::test]
async fn system_builtin_ui_cannot_be_disabled_or_deleted() {
    let state = test_state();
    let err = state
        .plugins
        .set_enabled(&state, "builtin-ui", false)
        .await
        .expect_err("系统插件不允许禁用");
    assert!(matches!(err, AppError::InvalidInput(_)));
    assert!(err.to_string().contains("系统插件"));

    let view = state
        .plugins
        .plugin_view(&state, "builtin-ui")
        .await
        .expect("应能查询系统插件");
    assert!(view.enabled);
    assert!(view.is_system);
    assert_eq!(view.tool_count, 2);
    assert_eq!(view.builtin_provider, None);
    assert!(view.mcp_transport.is_none());

    assert!(matches!(
        state.plugins.delete_plugin(&state, "builtin-ui"),
        Err(AppError::InvalidInput(_))
    ));
    let registry = crate::agent::tool_assembly::build_tool_registry(&state).await;
    assert!(registry
        .resolve("builtin-ui__send_message_to_user")
        .is_some());

    // 系统插件显式启用为幂等成功。
    let view = state
        .plugins
        .set_enabled(&state, "builtin-ui", true)
        .await
        .expect("启用系统插件应成功");
    assert!(view.enabled);

    // 未知插件统一 NotFound。
    assert!(matches!(
        state.plugins.set_enabled(&state, "missing", true).await,
        Err(AppError::NotFound(_))
    ));
    assert!(matches!(
        state.plugins.delete_plugin(&state, "missing"),
        Err(AppError::NotFound(_))
    ));
    assert!(matches!(
        state.plugins.test_plugin(&state, "missing").await,
        Err(AppError::NotFound(_))
    ));
}

#[tokio::test]
async fn external_mcp_crud_validation_and_failure_are_isolated() {
    let state = test_state();
    assert_eq!(
        state
            .plugins
            .list_plugin_views(&state)
            .await
            .expect("列表失败")
            .len(),
        6
    );

    assert!(matches!(
        state
            .plugins
            .save_mcp_plugin(
                &state,
                McpPluginInput {
                    id: None,
                    name: "   ".into(),
                    transport: McpTransport::Http {
                        url: "https://example.com/mcp".into(),
                        headers: vec![],
                    },
                    enabled: None,
                    tool_loading: None,
                    tool_timeout_ms: None,
                    startup_timeout_ms: None,
                },
            )
            .await,
        Err(AppError::InvalidInput(_))
    ));

    // 与内置插件 manifest 名称冲突（表中名称可能不是最新，权威以 manifest 为准）。
    assert!(matches!(
        state
            .plugins
            .save_mcp_plugin(
                &state,
                McpPluginInput {
                    id: None,
                    name: "内置记忆库".into(),
                    transport: McpTransport::Http {
                        url: "https://example.com/mcp".into(),
                        headers: vec![],
                    },
                    enabled: None,
                    tool_loading: None,
                    tool_timeout_ms: None,
                    startup_timeout_ms: None,
                },
            )
            .await,
        Err(AppError::InvalidInput(_))
    ));

    // 不可用的外部 stdio 插件：保存成功但工具枚举失败只告警跳过，不阻断其它插件。
    let broken_view = state
        .plugins
        .save_mcp_plugin(
            &state,
            McpPluginInput {
                id: None,
                name: "不可用外部服务器".into(),
                transport: McpTransport::Stdio {
                    command: "ai-bulter-missing-command-xyz".into(),
                    args: vec![],
                    env: vec![],
                    cwd: None,
                },
                enabled: Some(true),
                tool_loading: None,
                tool_timeout_ms: None,
                startup_timeout_ms: None,
            },
        )
        .await
        .expect("保存外部插件不应因连接失败而报错");
    let external_id = broken_view.id.clone();
    assert_eq!(broken_view.source, PluginSource::Mcp);
    assert!(broken_view.enabled);
    assert_eq!(broken_view.tool_count, 0);
    assert!(broken_view
        .capabilities
        .contains(&PluginCapabilityTag::McpServer));
    assert!(broken_view.capabilities.contains(&PluginCapabilityTag::Tools));
    assert!(matches!(
        broken_view.mcp_transport,
        Some(McpTransport::Stdio { .. })
    ));

    let views = state
        .plugins
        .list_plugin_views(&state)
        .await
        .expect("列表失败");
    assert_eq!(views.len(), 7);
    let registry = crate::agent::tool_assembly::build_tool_registry(&state).await;
    assert_eq!(registry.all_definitions().len(), 16);
    assert!(registry
        .all_definitions()
        .iter()
        .all(|definition| definition.server_id != external_id));

    // 名称唯一（含内置与外部）。
    assert!(matches!(
        state
            .plugins
            .save_mcp_plugin(
                &state,
                McpPluginInput {
                    id: None,
                    name: "不可用外部服务器".into(),
                    transport: McpTransport::Http {
                        url: "https://example.com/mcp".into(),
                        headers: vec![],
                    },
                    enabled: None,
                    tool_loading: None,
                    tool_timeout_ms: None,
                    startup_timeout_ms: None,
                },
            )
            .await,
        Err(AppError::InvalidInput(_))
    ));

    // 内置插件不能通过外部 MCP 保存接口修改。
    assert!(matches!(
        state
            .plugins
            .save_mcp_plugin(
                &state,
                McpPluginInput {
                    id: Some("builtin-memory".into()),
                    name: "内置记忆库".into(),
                    transport: McpTransport::Http {
                        url: "https://example.com/mcp".into(),
                        headers: vec![],
                    },
                    enabled: Some(false),
                    tool_loading: None,
                    tool_timeout_ms: None,
                    startup_timeout_ms: None,
                },
            )
            .await,
        Err(AppError::InvalidInput(_))
    ));

    // 测试外部不可用插件：返回 ok=false 的可读结果而不是抛错。
    let test_result = state
        .plugins
        .test_plugin(&state, &external_id)
        .await
        .expect("测试外部插件应返回结果");
    assert!(!test_result.ok);
    assert!(!test_result.message.is_empty());
    assert!(test_result.tools.is_empty());

    // 更新保留 id/created_at，并允许停用。
    let updated = state
        .plugins
        .save_mcp_plugin(
            &state,
            McpPluginInput {
                id: Some(external_id.clone()),
                name: "改名外部服务器".into(),
                transport: McpTransport::Http {
                    url: "http://127.0.0.1:9/mcp".into(),
                    headers: vec![],
                },
                enabled: Some(false),
                tool_loading: None,
                tool_timeout_ms: None,
                startup_timeout_ms: None,
            },
        )
        .await
        .expect("更新外部插件失败");
    assert_eq!(updated.id, external_id);
    assert_eq!(updated.name, "改名外部服务器");
    assert!(!updated.enabled);
    assert_eq!(updated.created_at, broken_view.created_at);
    assert!(matches!(
        updated.mcp_transport,
        Some(McpTransport::Http { .. })
    ));

    state
        .plugins
        .delete_plugin(&state, &external_id)
        .expect("删除外部插件失败");
    assert_eq!(
        state
            .plugins
            .list_plugin_views(&state)
            .await
            .expect("列表失败")
            .len(),
        6
    );
    assert!(matches!(
        state.plugins.delete_plugin(&state, &external_id),
        Err(AppError::NotFound(_))
    ));

    // 内置插件不可删除。
    assert!(matches!(
        state.plugins.delete_plugin(&state, "builtin-memory"),
        Err(AppError::InvalidInput(_))
    ));
}

#[tokio::test]
async fn mcp_timeout_snapshot_clearing_and_toolset_loading_updates() {
    let state = test_state();
    let work_dir = std::env::temp_dir().to_string_lossy().to_string();
    let created = state
        .plugins
        .save_mcp_plugin(
            &state,
            McpPluginInput {
                id: None,
                name: "按需加载配置测试".into(),
                transport: McpTransport::Stdio {
                    command: "ai-bulter-missing-command-xyz".into(),
                    args: vec![],
                    env: vec![],
                    cwd: Some(work_dir.clone()),
                },
                enabled: Some(false),
                tool_loading: Some(ToolLoading::OnDemand),
                tool_timeout_ms: Some(120_000),
                startup_timeout_ms: Some(5_000),
            },
        )
        .await
        .expect("创建外部插件失败");
    assert_eq!(created.tool_loading, ToolLoading::OnDemand);
    assert_eq!(created.tool_timeout_ms, Some(120_000));
    assert_eq!(created.startup_timeout_ms, Some(5_000));

    // 编辑时传 None 清空超时恢复默认，省略 tool_loading 保持原策略，cwd 随 transport 保留。
    let updated = state
        .plugins
        .save_mcp_plugin(
            &state,
            McpPluginInput {
                id: Some(created.id.clone()),
                name: "按需加载配置测试".into(),
                transport: McpTransport::Stdio {
                    command: "ai-bulter-missing-command-xyz".into(),
                    args: vec![],
                    env: vec![],
                    cwd: Some(work_dir.clone()),
                },
                enabled: Some(false),
                tool_loading: None,
                tool_timeout_ms: None,
                startup_timeout_ms: None,
            },
        )
        .await
        .expect("更新外部插件失败");
    assert_eq!(updated.tool_loading, ToolLoading::OnDemand);
    assert_eq!(updated.tool_timeout_ms, None);
    assert_eq!(updated.startup_timeout_ms, None);
    assert!(matches!(
        &updated.mcp_transport,
        Some(McpTransport::Stdio { cwd: Some(dir), .. }) if dir == &work_dir
    ));

    let switched = state
        .plugins
        .update_toolset_loading(&state, &created.id, ToolLoading::Eager)
        .await
        .expect("MCP 修改加载策略失败");
    assert_eq!(switched.tool_loading, ToolLoading::Eager);

    // 脚本来源同样允许修改加载策略。
    let now = crate::session::now_millis();
    state
        .db
        .with_conn(|conn| {
            plugin_store::insert_plugin_row(
                conn,
                &PluginRow {
                    id: "script-test-1".into(),
                    name: "脚本加载策略测试".into(),
                    description: String::new(),
                    version: "1.0.0".into(),
                    source: "script".into(),
                    enabled: true,
                    is_system: false,
                    created_at: now,
                    updated_at: now,
                    server_name: Some("script_test_1".into()),
                    tool_loading: "eager".into(),
                    tool_timeout_ms: None,
                    startup_timeout_ms: None,
                },
            )
        })
        .expect("插入脚本行失败");
    let script_view = state
        .plugins
        .update_toolset_loading(&state, "script-test-1", ToolLoading::OnDemand)
        .await
        .expect("脚本修改加载策略失败");
    assert_eq!(script_view.tool_loading, ToolLoading::OnDemand);

    // 内置系统工具集不允许通过该接口修改。
    assert!(matches!(
        state
            .plugins
            .update_toolset_loading(&state, "builtin-tool_search", ToolLoading::Eager)
            .await,
        Err(AppError::InvalidInput(_))
    ));
}

#[tokio::test]
async fn builtin_plugin_testing_returns_internal_tool_catalog() {
    let state = test_state();
    let memory = state
        .plugins
        .test_plugin(&state, "builtin-memory")
        .await
        .expect("测试内置记忆库失败");
    assert!(memory.ok);
    assert_eq!(memory.latency_ms, 0);
    assert_eq!(memory.tools.len(), 6);
    let names: Vec<&str> = memory.tools.iter().map(|tool| tool.name.as_str()).collect();
    assert_eq!(
        names,
        vec![
            "search_memory",
            "list_memories",
            "search_evidence",
            "add_memory",
            "update_memory",
            "delete_memory"
        ]
    );

    let ui = state
        .plugins
        .test_plugin(&state, "builtin-ui")
        .await
        .expect("测试内置交互插件失败");
    assert!(ui.ok);
    assert_eq!(ui.latency_ms, 0);
    let names: Vec<&str> = ui.tools.iter().map(|tool| tool.name.as_str()).collect();
    assert_eq!(names, vec!["show_cards", "send_message_to_user"]);

    let echo = state
        .plugins
        .test_plugin(&state, "builtin-echo")
        .await
        .expect("测试内置 Echo 失败");
    assert!(echo.ok);
    assert_eq!(echo.tools.len(), 1);
    assert_eq!(echo.tools[0].name, "echo");
}

#[tokio::test]
async fn proactive_and_data_provider_extension_points_are_wired() {
    let state = test_state();
    let services = state
        .plugins
        .enabled_proactive_services(&state)
        .expect("读取主动服务失败");
    assert_eq!(services.len(), 1);
    assert_eq!(services[0].id, "builtin-schedule.home");
    assert_eq!(services[0].plugin_id, "builtin-schedule");

    let providers = state
        .plugins
        .enabled_data_provider_keys(&state)
        .expect("读取数据提供者失败");
    assert_eq!(
        providers,
        vec![
            "schedule.occurrences".to_string(),
            "schedule.next".to_string(),
            "schedule.overdue".to_string()
        ]
    );
    let err = state
        .plugins
        .resolve_provider(&state, "unknown.provider", &json!({}))
        .await
        .expect_err("未注册 provider 应失败");
    assert!(matches!(err, AppError::NotFound(_)));
    assert!(err.to_string().contains("未注册"));

    // 数据提供者真实可用：无日程时 schedule.next 返回基础结构。
    let next = state
        .plugins
        .resolve_provider(&state, "schedule.next", &json!({}))
        .await
        .expect("schedule.next 应可解析");
    assert_eq!(next["insideEvent"], false);
    assert!(next["nextEvent"].is_null());

    // 内置日程视图正确反映主动服务数与数据提供者。
    let view = state
        .plugins
        .plugin_view(&state, "builtin-schedule")
        .await
        .expect("日程视图应存在");
    assert_eq!(view.proactive_service_count, 1);
    assert_eq!(
        view.data_providers,
        vec![
            "schedule.occurrences".to_string(),
            "schedule.next".to_string(),
            "schedule.overdue".to_string()
        ]
    );
    let overdue = state
        .plugins
        .resolve_provider(&state, "schedule.overdue", &json!({ "limit": 3 }))
        .await
        .expect("schedule.overdue 应可解析");
    assert_eq!(overdue["total"], 0);
    assert_eq!(overdue["items"].as_array().unwrap().len(), 0);
    assert!(view
        .capabilities
        .contains(&PluginCapabilityTag::DataProviders));
    assert!(view
        .capabilities
        .contains(&PluginCapabilityTag::ProactiveServices));

    // 禁用内置日程后：启用服务/数据提供者清零，重新启用恢复。
    let disabled = state
        .plugins
        .set_enabled(&state, "builtin-schedule", false)
        .await
        .expect("禁用日程失败");
    assert_eq!(disabled.proactive_service_count, 0);
    assert!(disabled.data_providers.is_empty());
    assert!(
        state
            .plugins
            .enabled_proactive_services(&state)
            .expect("读取主动服务失败")
            .is_empty()
    );
    assert!(
        state
            .plugins
            .enabled_data_provider_keys(&state)
            .expect("读取数据提供者失败")
            .is_empty()
    );
    assert!(matches!(
        state
            .plugins
            .resolve_provider(&state, "schedule.next", &json!({}))
            .await,
        Err(AppError::NotFound(_))
    ));

    let enabled = state
        .plugins
        .set_enabled(&state, "builtin-schedule", true)
        .await
        .expect("重新启用日程失败");
    assert_eq!(enabled.proactive_service_count, 1);
    assert_eq!(enabled.data_providers.len(), 3);
    assert_eq!(
        state
            .plugins
            .enabled_proactive_services(&state)
            .expect("读取主动服务失败")
            .len(),
        1
    );
}

#[tokio::test]
async fn builtin_manifest_metadata_is_authoritative_and_unknown_builtin_is_diagnostic() {
    let state = test_state();
    // 直接改写表内内置行的名称/描述/版本，视图仍应回落到代码 manifest。
    state
        .db
        .with_conn(|conn| {
            conn.execute(
                "UPDATE plugins SET name = '旧名称', description = '旧描述', version = '0.0.1' \
                 WHERE id = 'builtin-memory'",
                [],
            )?;
            conn.execute(
                "INSERT INTO plugins \
                 (id, name, description, version, source, enabled, is_system, \
                  created_at, updated_at) \
                 VALUES ('builtin-removed', '已移除插件', '', '1.0.0', 'builtin', 1, 0, \
                         1, 1)",
                [],
            )?;
            Ok(())
        })
        .expect("写入测试数据失败");
    state.plugins.bump_revision();

    let views = state
        .plugins
        .list_plugin_views(&state)
        .await
        .expect("列表失败");
    let memory = views
        .iter()
        .find(|view| view.id == "builtin-memory")
        .expect("应包含内置记忆");
    assert_eq!(memory.name, "内置记忆库");
    assert!(memory.description.contains("长期记忆"));
    assert_eq!(memory.version, "1.0.0");

    let unknown = views
        .iter()
        .find(|view| view.id == "builtin-removed")
        .expect("不在代码中的内置行应保留为诊断视图");
    assert!(unknown.capabilities.is_empty());
    assert_eq!(unknown.tool_count, 0);
    assert!(matches!(
        state.plugins.set_enabled(&state, "builtin-removed", false).await,
        Err(AppError::InvalidInput(_))
    ));
    let views = state
        .plugins
        .list_plugin_views(&state)
        .await
        .expect("列表失败");
    let memory = views
        .iter()
        .find(|view| view.id == "builtin-memory")
        .expect("应包含内置记忆");
    assert_eq!(memory.tool_count, 6);
}

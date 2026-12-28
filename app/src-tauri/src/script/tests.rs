use super::*;
use crate::llm::secret_store::SecretStore;
use crate::session::generation_registry::GenerationRegistry;
use crate::session::temp_session_store::TempSessionStore;
use crate::store::db::Database;
use crate::store::migration;
use crate::tools::dispatch::DispatchContext;

fn temp_dir(tag: &str) -> PathBuf {
    let dir = std::env::temp_dir().join(format!(
        "ab-script-test-{tag}-{}",
        uuid::Uuid::new_v4().simple()
    ));
    std::fs::create_dir_all(&dir).unwrap();
    dir
}

fn test_state(platform: PlatformSupport) -> (crate::AppState, PathBuf) {
    let dir = temp_dir("data");
    let database = Database::open_in_memory().expect("内存库打开失败");
    database
        .with_conn(|conn| -> AppResult<()> {
            migration::run_migrations(conn)?;
            Ok(())
        })
        .expect("迁移失败");
    let plugins = crate::plugin::PluginHost::new(&database).expect("插件宿主初始化失败");
    let scripts = ScriptManager::with_platform(&dir, platform);
    (
        crate::AppState {
            db: database,
            temp_sessions: TempSessionStore::new(),
            generation: GenerationRegistry::new(),
            secrets: SecretStore::new(&dir),
            approvals: crate::agent::approval_registry::ApprovalRegistry::new(),
            mcp: crate::mcp::McpManager::new(),
            scripts,
            plugins,
            compaction_cache: crate::llm::compaction::CompactionCache::new(),
            memory: crate::memory::MemoryService::new(std::env::temp_dir()),
            data_dir: dir.clone(),
        },
        dir,
    )
}

fn write_source_file(dir: &Path, name: &str, content: &str) -> PathBuf {
    let path = dir.join(name);
    std::fs::write(&path, content).unwrap();
    path
}

fn empty_mc() -> crate::memory::models::MemoryTurnContext {
    crate::memory::models::MemoryTurnContext {
        conversation_id: "conv-test".into(),
        user_node_id: None,
        user_content: String::new(),
        attachments: Vec::new(),
    }
}

async fn run_script_tool(
    state: &crate::AppState,
    toolset_id: &str,
    tool_name: &str,
) -> ToolCallResult {
    let entry = state
        .db
        .with_conn(|conn| plugin_store::find_plugin_row(conn, toolset_id))
        .unwrap()
        .unwrap();
    let ts = state.scripts.tool_set(&state.db, &entry, state.scripts.platform());
    let def = ts
        .tools
        .into_iter()
        .find(|t| t.tool_name == tool_name)
        .expect("工具应已声明");
    let mc = empty_mc();
    let ctx = DispatchContext::new(state, &mc);
    let mut reg = crate::tools::ToolRegistry::new(vec![def.clone()]);
    crate::tools::dispatch::dispatch(&ctx, &mut reg, &def, serde_json::json!({})).await
}

#[test]
fn declaration_parses_multiple_tools_and_prompts_and_rejects_bad_tools() {
    let src = r#"
        ab.tool({ name: "a", description: "工具A", parameters: { type: "object" }, run: async () => "a" });
        ab.tool({ name: "b", description: "工具B", run: (x) => x });
        ab.prompt("这是使用规则");
    "#;
    let decl = engine::parse_declaration(src).expect("声明应合法");
    assert_eq!(decl.tools.len(), 2);
    assert_eq!(decl.tools[0].name, "a");
    assert_eq!(decl.tools[1].parameters["type"], "object");
    assert_eq!(decl.prompts, vec!["这是使用规则".to_string()]);

    assert!(engine::parse_declaration("ab.tool({ name: 'x' });").is_err());
    assert!(engine::parse_declaration(
        "ab.tool({ name: 'a', run(){} }); ab.tool({ name: 'a', run(){} });"
    )
    .is_err());
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn script_toolset_is_lazy_stateful_and_hot_reloadable() {
    let (state, dir) = test_state(PlatformSupport::mobile());
    let external = write_source_file(
        &dir,
        "weather_kit.js",
        r#"
        let counter = 0;
        ab.tool({ name: "bump", description: "累加", parameters: { type: "object" }, run: async () => { counter += 1; return "count=" + counter; } });
        ab.tool({ name: "other", description: "另一工具", parameters: { type: "object" }, run: async () => "other" });
        ab.prompt("这是脚本工具集的专属提示词");
        "#,
    );
    let row = state
        .scripts
        .import_script(&state.db, external.to_str().unwrap())
        .expect("导入成功");
    assert_eq!(row.source, "script");
    assert!(
        state
            .scripts
            .scripts_dir()
            .join(format!("{}.js", row.id))
            .exists()
    );

    // 1) 组装拉取工具集不创建常驻实例（懒加载），但工具与提示词齐备。
    let plugin_row = state
        .db
        .with_conn(|conn| plugin_store::find_plugin_row(conn, &row.id))
        .unwrap()
        .unwrap();
    let ts = state
        .scripts
        .tool_set(&state.db, &plugin_row, state.scripts.platform());
    assert_eq!(ts.tools.len(), 2);
    assert!(ts.tools[0].model_name.starts_with("script__"));
    assert!(
        !state.scripts.has_cached_instance(&row.id),
        "拉取工具清单不得实例化脚本"
    );

    // 2) 第一次调用才懒创建实例，并跨两次调用保留全局变量状态。
    let r1 = run_script_tool(&state, &row.id, "bump").await;
    assert!(r1.ok, "{}", r1.content);
    assert_eq!(r1.content, "count=1");
    assert!(state.scripts.has_cached_instance(&row.id), "调用后应存在常驻实例");
    let r2 = run_script_tool(&state, &row.id, "bump").await;
    assert_eq!(r2.content, "count=2");

    // 3) 工具集提示词按工具可见性门控。
    let mut reg = crate::tools::ToolRegistry::new(ts.tools.clone());
    let visible_with = reg.visible_tools();
    assert!(ts.prompt_sections[0]
        .render(&visible_with)
        .unwrap()
        .contains("专属提示词"));
    reg = crate::tools::ToolRegistry::new(Vec::new());
    let visible_without = reg.visible_tools();
    assert!(ts.prompt_sections[0].render(&visible_without).is_none());

    // 4) 修改本地脚本文件后下次调用热加载生效。
    std::fs::write(
        state.scripts.script_path(&row.id).unwrap(),
        "ab.tool({ name: 'bump', description: '新版', parameters: { type: 'object' }, run: async () => 'v2' });",
    )
    .unwrap();
    let r3 = run_script_tool(&state, &row.id, "bump").await;
    assert!(r3.ok, "{}", r3.content);
    assert_eq!(r3.content, "v2");
    assert!(state.scripts.has_cached_instance(&row.id), "热加载后重建实例");

    // 5) 删除脚本后文件与总表条目同时消失。
    state
        .scripts
        .delete_script(&state.db, &row.id)
        .expect("删除成功");
    assert!(!state.scripts.script_path(&row.id).unwrap().exists());
    assert!(state
        .db
        .with_conn(|conn| plugin_store::find_plugin_row(conn, &row.id))
        .unwrap()
        .is_none());
    assert!(!state.scripts.has_cached_instance(&row.id), "删除后实例缓存应清空");
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn script_host_http_and_call_tool_auto_allow_and_depth_limit() {
    let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
    let port = listener.local_addr().unwrap().port();
    std::thread::spawn(move || {
        // 依次处理可能的多次请求
        for _ in 0..3 {
            if let Ok((mut stream, _)) = listener.accept() {
                use std::io::{Read, Write};
                let mut buf = [0u8; 1024];
                let _ = stream.read(&mut buf);
                let body = "pong-ok";
                let resp = format!(
                    "HTTP/1.1 200 OK\r\nContent-Type: text/plain\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
                    body.len(),
                    body
                );
                let _ = stream.write_all(resp.as_bytes());
            }
        }
    });

    let (state, dir) = test_state(PlatformSupport::mobile());
    state
        .db
        .with_conn(|conn| plugin_store::set_plugin_enabled(conn, "builtin-echo", true))
        .unwrap();

    let echo_script = format!(
        r#"
        ab.tool({{ name: "fetchIt", parameters: {{ type: "object" }}, run: async () => {{
            const res = await ab.http("http://127.0.0.1:{port}/ping");
            return "status=" + res.status + ";" + res.body;
        }} }});
        ab.tool({{ name: "delegate", parameters: {{ type: "object" }}, run: async () => {{
            return await ab.callTool("builtin-echo__echo", {{ text: "delegated" }});
        }} }});
        "#
    );
    let path = write_source_file(&dir, "caller.js", &echo_script);
    let row = state
        .scripts
        .import_script(&state.db, path.to_str().unwrap())
        .unwrap();

    let r_http = run_script_tool(&state, &row.id, "fetchIt").await;
    assert!(r_http.ok, "{}", r_http.content);
    assert_eq!(r_http.content, "status=200;pong-ok");

    let r_call = run_script_tool(&state, &row.id, "delegate").await;
    assert!(r_call.ok, "{}", r_call.content);
    assert_eq!(r_call.content, "delegated");

    // 自递归脚本受深度上限拦截，不死循环、不死锁
    let path_loop = write_source_file(
        &dir,
        "loop.js",
        "ab.tool({ name: 'spin', parameters: { type: 'object' }, run: async () => 'seed' });",
    );
    let loop_row = state
        .scripts
        .import_script(&state.db, path_loop.to_str().unwrap())
        .unwrap();
    let model_name = {
        let plugin_row = state
            .db
            .with_conn(|conn| plugin_store::find_plugin_row(conn, &loop_row.id))
            .unwrap()
            .unwrap();
        state
            .scripts
            .tool_set(&state.db, &plugin_row, state.scripts.platform())
            .tools[0]
            .model_name
            .clone()
    };
    std::fs::write(
        state.scripts.script_path(&loop_row.id).unwrap(),
        format!(
            "ab.tool({{ name: 'spin', parameters: {{ type: 'object' }}, run: async () => {{ return await ab.callTool('{model_name}', {{}}); }} }});"
        ),
    )
    .unwrap();

    let r_loop = run_script_tool(&state, &loop_row.id, "spin").await;
    assert!(r_loop.is_error, "嵌套超限必须报错: {}", r_loop.content);
    assert!(
        r_loop.content.contains("嵌套深度") || r_loop.content.contains("最大嵌套"),
        "应提示深度超限: {}",
        r_loop.content
    );
}

#[tokio::test]
async fn desktop_platform_disables_script_plugins() {
    let (state, dir) = test_state(PlatformSupport::desktop());
    let path = write_source_file(&dir, "simple.js", "ab.tool({ name: 'x', run: () => 'x' });");
    assert!(state
        .scripts
        .import_script(&state.db, path.to_str().unwrap())
        .is_err());

    state
        .db
        .with_conn(|conn| {
            plugin_store::insert_plugin_row(
                conn,
                &PluginRow {
                    id: "script-desktop-forced".into(),
                    name: "桌面不应加载".into(),
                    description: String::new(),
                    version: "1.0.0".into(),
                    source: "script".into(),
                    enabled: true,
                    is_system: false,
                    created_at: 1,
                    updated_at: 1,
                    server_name: Some("forced".into()),
                    tool_loading: "eager".into(),
                    tool_timeout_ms: None,
                    startup_timeout_ms: None,
                },
            )
        })
        .unwrap();
    std::fs::write(
        state.scripts.scripts_dir().join("script-desktop-forced.js"),
        "ab.tool({ name: 'x', run: () => 'x' });",
    )
    .unwrap();
    let registry = crate::agent::tool_assembly::build_tool_registry(&state).await;
    assert!(registry.resolve("script__forced__x").is_none());
}

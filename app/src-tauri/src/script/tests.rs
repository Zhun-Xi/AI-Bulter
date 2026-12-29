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
        .import_script(&state.db, external.to_str().unwrap(), None)
        .expect("导入成功")
        .0;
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
        .import_script(&state.db, path.to_str().unwrap(), None)
        .unwrap()
        .0;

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
        .import_script(&state.db, path_loop.to_str().unwrap(), None)
        .unwrap()
        .0;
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
        .import_script(&state.db, path.to_str().unwrap(), None)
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

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn same_name_script_import_overwrites_and_cleans_duplicates() {
    let (state, dir) = test_state(PlatformSupport::mobile());

    // 模拟 Android 私有目录副本文件名：<uuid>-weather_kit.js，不传 display_name 也能剥出原名。
    let p1 = write_source_file(
        &dir,
        "11111111-2222-3333-4444-555555555555-weather_kit.js",
        "ab.tool({ name: 'v1_tool', parameters: { type: 'object' }, run: () => 'v1' });",
    );
    let (row1, overwritten1) = state
        .scripts
        .import_script(&state.db, p1.to_str().unwrap(), None)
        .expect("首次导入成功");
    assert!(!overwritten1);
    assert_eq!(row1.name, "weather_kit", "Android UUID 前缀应被剥掉");

    // 运行一次以创建常驻实例，再把工具加载策略改为 on-demand，验证覆盖时保留设置。
    let r1 = run_script_tool(&state, &row1.id, "v1_tool").await;
    assert_eq!(r1.content, "v1");
    assert!(state.scripts.has_cached_instance(&row1.id));
    state
        .db
        .with_conn(|conn| {
            conn.execute(
                "UPDATE plugins SET tool_loading = 'on-demand' WHERE id = ?1",
                rusqlite::params![row1.id],
            )?;
            Ok(())
        })
        .unwrap();

    // 同名覆盖：带原始展示名 weather_kit.js，路径前缀是另一个新 UUID。
    let p2 = write_source_file(
        &dir,
        "aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee-weather_kit.js",
        "ab.tool({ name: 'v2_tool', parameters: { type: 'object' }, run: () => 'v2' });",
    );
    let (row2, overwritten2) = state
        .scripts
        .import_script(&state.db, p2.to_str().unwrap(), Some("weather_kit.js"))
        .expect("同名覆盖成功");
    assert!(overwritten2);
    assert_eq!(row2.id, row1.id, "覆盖应复用原工具集 id");
    assert_eq!(row2.server_name, row1.server_name, "覆盖应保留工具命名空间");
    assert_eq!(row2.tool_loading, "on-demand", "覆盖应保留用户的加载方式设置");
    assert!(!state.scripts.has_cached_instance(&row1.id), "覆盖后旧常驻实例应被销毁");

    let ts = state.scripts.tool_set(&state.db, &row2, PlatformSupport::mobile());
    assert_eq!(ts.tools.len(), 1);
    assert_eq!(ts.tools[0].tool_name, "v2_tool", "覆盖后应加载新工具声明");
    let r2 = run_script_tool(&state, &row2.id, "v2_tool").await;
    assert_eq!(r2.content, "v2");

    // 手工插入一条历史重复同名 script 卡片，再次导入时应合并清理为一张。
    let dup_id = "script-duplicate-legacy".to_string();
    state
        .db
        .with_conn(|conn| {
            plugin_store::insert_plugin_row(
                conn,
                &PluginRow {
                    id: dup_id.clone(),
                    name: "weather_kit".into(),
                    description: String::new(),
                    version: "1.0.0".into(),
                    source: "script".into(),
                    enabled: true,
                    is_system: false,
                    created_at: row1.created_at + 100,
                    updated_at: row1.created_at + 100,
                    server_name: Some("weather_kit_dup".into()),
                    tool_loading: "eager".into(),
                    tool_timeout_ms: None,
                    startup_timeout_ms: None,
                },
            )?;
            Ok(())
        })
        .unwrap();
    std::fs::write(
        state.scripts.script_path(&dup_id).unwrap(),
        "ab.tool({ name: 'dup', run: () => 1 });",
    )
    .unwrap();

    let (row3, overwritten3) = state
        .scripts
        .import_script(&state.db, p2.to_str().unwrap(), Some("weather_kit.js"))
        .expect("再次导入成功");
    assert!(overwritten3);
    assert_eq!(row3.id, row1.id);

    let remaining: Vec<String> = state
        .db
        .with_conn(|conn| {
            let mut stmt = conn.prepare(
                "SELECT id FROM plugins WHERE source = 'script' AND name = 'weather_kit'",
            )?;
            let ids = stmt
                .query_map([], |r| r.get::<_, String>(0))?
                .collect::<Result<Vec<_>, _>>()?;
            Ok(ids)
        })
        .unwrap();
    assert_eq!(remaining, vec![row1.id.clone()], "同名重复卡片应被收敛为一张");
    assert!(!state.scripts.script_path(&dup_id).unwrap().exists());
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn invalid_or_non_js_overwrite_preserves_existing_script_and_mcp() {
    let (state, dir) = test_state(PlatformSupport::mobile());
    let p1 = write_source_file(
        &dir,
        "demo.js",
        "ab.tool({ name: 'ping', parameters: { type: 'object' }, run: () => 'v1' });",
    );
    let (row1, _) = state
        .scripts
        .import_script(&state.db, p1.to_str().unwrap(), Some("demo.js"))
        .expect("导入合法脚本成功");
    assert_eq!(run_script_tool(&state, &row1.id, "ping").await.content, "v1");
    assert!(state.scripts.has_cached_instance(&row1.id));

    // 同名但来源是 MCP 的插件不应被覆盖或误删。
    state
        .db
        .with_conn(|conn| {
            plugin_store::insert_plugin_row(
                conn,
                &PluginRow {
                    id: "mcp-same-name".into(),
                    name: "demo".into(),
                    description: String::new(),
                    version: "1.0.0".into(),
                    source: "mcp".into(),
                    enabled: true,
                    is_system: false,
                    created_at: 1,
                    updated_at: 1,
                    server_name: Some("demo_mcp".into()),
                    tool_loading: "eager".into(),
                    tool_timeout_ms: None,
                    startup_timeout_ms: None,
                },
            )?;
            Ok(())
        })
        .unwrap();

    // 1. 声明非法的新脚本覆盖应失败，旧脚本、旧实例保持不动。
    let bad = write_source_file(&dir, "demo_bad.js", "ab.tool({ name: '' });");
    assert!(state
        .scripts
        .import_script(&state.db, bad.to_str().unwrap(), Some("demo.js"))
        .is_err());
    assert!(state.scripts.has_cached_instance(&row1.id), "覆盖失败不应销毁旧实例");
    assert_eq!(run_script_tool(&state, &row1.id, "ping").await.content, "v1");

    // 2. 非 .js 文件拒绝导入。
    let txt = write_source_file(&dir, "notes.txt", "hello");
    assert!(state
        .scripts
        .import_script(&state.db, txt.to_str().unwrap(), Some("notes.txt"))
        .is_err());

    // 3. MCP 同名条目未被改动，脚本也仍是同一张卡片。
    let rows = state
        .db
        .with_conn(|conn| plugin_store::list_plugin_rows(conn))
        .unwrap();
    assert!(rows.iter().any(|r| r.id == "mcp-same-name" && r.source == "mcp"));
    assert_eq!(
        rows.iter().filter(|r| r.source == "script" && r.name == "demo").count(),
        1
    );
}

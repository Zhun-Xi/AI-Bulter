//! AI-Bulter 后端入口：应用状态、启动初始化与命令注册。

pub mod agent;
pub mod commands;
pub mod error;
pub mod history;
pub mod ingest;
pub mod llm;
pub mod mcp;
pub mod memory;
pub mod paths;
pub mod platform;
pub mod plugin;
pub mod proactive;
pub mod prompt;
pub mod schedule;
pub mod script;
pub mod session;
pub mod store;
pub mod tools;
pub mod update;

use std::path::PathBuf;

use tauri::Manager;

use crate::agent::approval_registry::ApprovalRegistry;
use crate::llm::compaction::CompactionCache;
use crate::llm::secret_store::SecretStore;
use crate::mcp::McpManager;
use crate::plugin::PluginHost;
use crate::session::generation_registry::GenerationRegistry;
use crate::session::temp_session_store::TempSessionStore;
use crate::store::db::Database;

pub struct AppState {
    pub db: Database,
    pub temp_sessions: TempSessionStore,
    pub generation: GenerationRegistry,
    pub secrets: SecretStore,
    pub approvals: ApprovalRegistry,
    pub mcp: McpManager,
    pub scripts: crate::script::ScriptManager,
    /// 插件宿主：统一插件目录、工具注册表组装与数据提供者/主动服务解析。
    pub plugins: PluginHost,
    /// 摘要压缩缓存：只存内存，进程重启自然丢失。
    pub compaction_cache: CompactionCache,
    /// 记忆库业务服务；向量模型按需懒加载。
    pub memory: crate::memory::MemoryService,
    pub data_dir: PathBuf,
}

fn init_tracing() {
    use tracing_subscriber::EnvFilter;

    let filter = EnvFilter::try_from_default_env().unwrap_or_else(|_| EnvFilter::new("info"));
    let _ = tracing_subscriber::fmt().with_env_filter(filter).try_init();
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    init_tracing();

    let tauri_builder = tauri::Builder::default().plugin(tauri_plugin_dialog::init());
    // 桌面安装（NSIS 参数、退出与重启）复用官方 updater；Android 不注册该插件。
    #[cfg(desktop)]
    let tauri_builder = tauri_builder.plugin(tauri_plugin_updater::Builder::new().build());

    tauri_builder
        .setup(|app| {
            // 显式给窗口设置图标：dev 模式直接跑 exe 时，Windows 任务栏按窗口图标显示，
            // 不设置会落到系统默认占位（空白方块）。`default_window_icon` 取自
            // `bundle.icon` 配置，因此与打包后的图标同源。
            //
            // 仅桌面平台：`set_icon` 在 Android/iOS 上不存在（图标由系统从 manifest 读）。
            #[cfg(desktop)]
            if let Some(window) = app.get_webview_window("main") {
                if let Some(icon) = app.default_window_icon() {
                    if let Err(error) = window.set_icon(icon.clone()) {
                        tracing::warn!(error = %error, "设置窗口图标失败，任务栏可能显示默认图标");
                    }
                }
            }

            let data_dir = paths::resolve_app_data_dir(app.handle());
            paths::ensure_data_dir(&data_dir)?;
            paths::ensure_raw_dir(&data_dir)?;

            let db = Database::open(&paths::db_path(&data_dir))?;
            db.with_conn(|conn| {
                store::migration::run_migrations(conn)?;
                let repair_report = store::conversation_maintenance::repair_conversations(conn)?;
                tracing::info!(
                    active_node_repairs = repair_report.active_node_repairs,
                    orphan_parent_repairs = repair_report.orphan_parent_repairs,
                    "会话树一致性检查完成"
                );
                let repaired =
                    store::conversation_store::reset_streaming_nodes_to_interrupted(conn)?;
                if repaired > 0 {
                    tracing::info!(count = repaired, "已把残留的流式节点标记为中断");
                }
                let removed = store::conversation_store::delete_empty_conversations(conn)?;
                if removed > 0 {
                    tracing::info!(count = removed, "已清理没有消息的空会话");
                }
                // 历史索引回填必须在会话树修复/流式复位/空会话清理之后，
                // 保证回填基于修复后的活跃路径。
                if history::index::ensure_bootstrapped(conn)? {
                    tracing::info!("已回填全历史列表索引");
                }
                Ok(())
            })?;

            let memory = crate::memory::MemoryService::new(data_dir.clone());
            memory.sync_embedding_config_from_db(&db);
            let plugins = PluginHost::new(&db)?;
            let updates_data_dir = data_dir.clone();

            app.manage(update::UpdateManager::new(updates_data_dir));
            app.manage(AppState {
                db,
                temp_sessions: TempSessionStore::new(),
                generation: GenerationRegistry::new(),
                // Key 统一存应用私有目录的加密文件（桌面与移动端同一套实现）：
                // Key 统一存应用私有目录的加密文件（桌面与移动端同一套实现）。
                secrets: SecretStore::new(&data_dir),
                approvals: ApprovalRegistry::new(),
                mcp: McpManager::new(),
                scripts: crate::script::ScriptManager::new(&data_dir),
                plugins,
                compaction_cache: CompactionCache::new(),
                memory,
                data_dir,
            });

            // 启动自动检查更新：只有用户在设置里显式开启 `autoCheck` 才会联网，
            // 且结果 6 小时内走缓存；发现新版本时广播给前端弹提示。
            let update_handle = app.handle().clone();
            tauri::async_runtime::spawn(async move {
                tokio::time::sleep(std::time::Duration::from_secs(8)).await;
                let updates = update_handle.state::<update::UpdateManager>();
                let state = update_handle.state::<AppState>();
                let current_version = update_handle.package_info().version.to_string();
                match updates.check(&state.db, &current_version, false).await {
                    Ok(res) if res.has_update && !res.from_cache => {
                        use tauri::Emitter as _;
                        let _ = update_handle.emit("ai-bulter://update-available", &res);
                    }
                    _ => {}
                }
            });

            // 启动即预热向量模型：模型文件已在本地时把它读进内存，
            // 用户发第一句话时就不用再等 ONNX 会话构建（冷启动要几百毫秒到数秒）。
            // 两道闸：只加载缓存、绝不下载；记忆库没启用就不占那几百 MB 内存。
            // 延后一点再起：让首帧绘制与首批数据请求先拿到 CPU 与磁盘。
            let warmup_handle = app.handle().clone();
            tauri::async_runtime::spawn(async move {
                tokio::time::sleep(std::time::Duration::from_millis(1200)).await;
                let state = warmup_handle.state::<AppState>();
                if !state.memory.is_builtin_server_enabled(&state.db) {
                    return;
                }
                state.memory.warm_up_embedding().await;
            });
            Ok(())
        })
        .invoke_handler(tauri::generate_handler![
            commands::app::get_app_meta,
            commands::app::get_chat_process_settings,
            commands::app::save_chat_process_settings,
            commands::document::extract_document_for_upload,
            commands::document::store_pasted_attachment,
            commands::conversation::list_conversations,
            commands::conversation::list_active_generations,
            commands::conversation::list_conversation_folders,
            commands::conversation::create_conversation_folder,
            commands::conversation::rename_conversation_folder,
            commands::conversation::delete_conversation_folder,
            commands::conversation::move_conversation_to_folder,
            commands::conversation::rename_conversation,
            commands::conversation::delete_conversation,
            commands::conversation::set_conversation_pinned,
            commands::conversation::toggle_conversation_pinned,
            commands::conversation::get_conversation,
            commands::conversation::activate_node,
            commands::conversation::edit_node,
            commands::conversation::delete_node,
            commands::conversation::convert_temp_session,
            commands::conversation::discard_temp_session,
            commands::history::list_history_rounds,
            commands::streaming::send_message,
            commands::streaming::regenerate_message,
            commands::streaming::stop_generation,
            commands::streaming::steer_generation,
            commands::streaming::resolve_tool_approval,
            commands::plugin::list_plugins,
            commands::plugin::set_plugin_enabled,
            commands::plugin::save_mcp_plugin,
            commands::plugin::delete_plugin,
            commands::plugin::update_toolset_loading,
            commands::plugin::test_plugin,
            commands::plugin::import_script_plugin,
            commands::plugin::delete_script_plugin,
            commands::plugin::list_script_plugins,
            commands::proactive::resolve_proactive_home,
            commands::proactive::list_proactive_services,
            commands::model_config::list_model_configs,
            commands::model_config::list_available_models,
            commands::model_config::list_model_infos,
            commands::model_config::resolve_model_metadata,
            commands::model_config::save_model_config,
            commands::model_config::delete_model_config,
            commands::model_config::set_default_model_config,
            commands::model_config::get_effective_model_config,
            commands::model_config::test_model_config,
            commands::model_config::reveal_model_api_key,
            commands::memory::list_memories,
            commands::memory::search_memories,
            commands::memory::get_memory,
            commands::memory::create_memory,
            commands::memory::update_memory,
            commands::memory::set_memory_status,
            commands::memory::delete_memory,
            commands::memory::get_memory_stats,
            commands::memory::get_memory_evidence_usage,
            commands::memory::get_memory_settings,
            commands::memory::save_memory_settings,
            commands::memory::get_memory_embedding_status,
            commands::memory::load_memory_embedding,
            commands::memory::import_memory_embedding,
            commands::memory::save_memory_embedding_config,
            commands::memory::test_memory_embedding,
            commands::memory::rebuild_memory_embeddings,
            commands::memory::open_evidence_folder,
            commands::memory::list_pending_evidence_cleanups,
            commands::memory::resolve_evidence_cleanup,
            commands::schedule::list_schedules,
            commands::schedule::search_schedules,
            commands::schedule::get_schedule,
            commands::schedule::create_schedule,
            commands::schedule::update_schedule,
            commands::schedule::delete_schedule,
            commands::schedule::set_schedule_status,
            commands::schedule::set_subtask_status,
            commands::schedule::list_schedule_occurrences,
            commands::schedule::add_schedule_attachment,
            commands::schedule::remove_schedule_attachment,
            commands::schedule::open_schedule_attachment,
            commands::update::get_update_settings,
            commands::update::save_update_settings,
            commands::update::check_app_update,
            commands::update::start_app_update_download,
            commands::update::cancel_app_update_download,
            commands::update::install_app_update,
            commands::update::open_app_update_release,
        ])
        .build(tauri::generate_context!())
        .expect("error while building tauri application")
        .run(|app_handle, event| {
            // 退出时关闭 MCP 连接与 stdio 子进程；失败只记日志，不阻塞退出。
            if let tauri::RunEvent::Exit = event {
                let state = app_handle.state::<AppState>();
                tauri::async_runtime::block_on(state.mcp.shutdown_all());
            }
        });
}

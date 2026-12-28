//! 插件宿主：统一目录视图、能力聚合与插件管理快照缓存。
//!
//! - 目录视图与能力摘要按 `revision` 缓存；配置/启停变化递增 revision 并失效缓存。
//! - 单个外部 MCP 插件失败只记日志并跳过，不阻断其他插件与聊天。
//! - 工具定义、注册与分派由远端工具层（`tools::*`、`agent::tool_assembly`）统一负责；
//!   本宿主只保留插件目录管理、主动服务/数据提供者聚合与调用。

use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex};

use serde_json::Value;

use crate::error::{AppError, AppResult};
use crate::mcp::config::{
    McpServerRow, McpToolInfo, McpTransport, ToolLoading, validate_transport,
};
use crate::plugin::builtin::builtin_plugins;
use crate::plugin::contract::{
    BuiltinPlugin, McpPluginInput, PluginCapabilityTag, PluginInvokeContext, PluginSource,
    PluginTestResult, PluginView, ProactiveServiceRegistration, ToolExecution,
};
use crate::store::db::Database;
use crate::store::plugin_store::{self, PluginRow};

struct PluginSnapshot {
    revision: u64,
    views: Vec<PluginView>,
}

pub struct PluginHost {
    builtins: Vec<Arc<dyn BuiltinPlugin>>,
    revision: AtomicU64,
    snapshot: Mutex<Option<Arc<PluginSnapshot>>>,
}

impl PluginHost {
    /// 初始化插件宿主：按编译内置插件集合补齐 `plugins` 表中的内置行（不覆盖既有启停状态）。
    pub fn new(db: &Database) -> AppResult<Self> {
        let builtins: Vec<Arc<dyn BuiltinPlugin>> = builtin_plugins()
            .into_iter()
            .map(Arc::from)
            .collect();
        let host = Self {
            builtins,
            revision: AtomicU64::new(0),
            snapshot: Mutex::new(None),
        };
        host.ensure_builtin_rows(db)?;
        Ok(host)
    }

    fn ensure_builtin_rows(&self, db: &Database) -> AppResult<()> {
        db.with_conn(|conn| {
            let now = crate::session::now_millis();
            for plugin in &self.builtins {
                let manifest = plugin.manifest();
                let is_system = plugin.is_system();
                match plugin_store::find_plugin_row(conn, &manifest.id)? {
                    None => {
                        let row = PluginRow {
                            id: manifest.id,
                            name: manifest.name,
                            description: manifest.description,
                            version: manifest.version,
                            source: PluginSource::Builtin.as_str().to_string(),
                            enabled: plugin.default_enabled() || is_system,
                            is_system,
                            created_at: now,
                            updated_at: now,
                            server_name: None,
                            tool_loading: ToolLoading::Eager.as_str().to_string(),
                            tool_timeout_ms: None,
                            startup_timeout_ms: None,
                        };
                        plugin_store::insert_plugin_row(conn, &row)?;
                    }
                    Some(row) if is_system => {
                        plugin_store::ensure_plugin_system_enabled(conn, &row.id, now)?;
                    }
                    Some(_) => {}
                }
            }
            Ok(())
        })
    }

    pub fn revision(&self) -> u64 {
        self.revision.load(Ordering::SeqCst)
    }

    /// 递增 revision 并清空缓存；供本宿主及测试侧显式失效。
    pub fn bump_revision(&self) -> u64 {
        let next = self.revision.fetch_add(1, Ordering::SeqCst) + 1;
        if let Ok(mut guard) = self.snapshot.lock() {
            *guard = None;
        }
        next
    }

    fn cached_snapshot(&self, revision: u64) -> Option<Arc<PluginSnapshot>> {
        let guard = self.snapshot.lock().ok()?;
        guard
            .as_ref()
            .filter(|snapshot| snapshot.revision == revision)
            .cloned()
    }

    fn find_builtin(&self, plugin_id: &str) -> Option<&Arc<dyn BuiltinPlugin>> {
        self.builtins
            .iter()
            .find(|plugin| plugin.manifest().id == plugin_id)
    }

    async fn ensure_snapshot(&self, state: &crate::AppState) -> AppResult<Arc<PluginSnapshot>> {
        let revision = self.revision();
        if let Some(snapshot) = self.cached_snapshot(revision) {
            return Ok(snapshot);
        }
        let snapshot = Arc::new(self.build_snapshot(state, revision).await?);
        if let Ok(mut guard) = self.snapshot.lock()
            && self.revision() == revision
        {
            *guard = Some(snapshot.clone());
        }
        Ok(snapshot)
    }

    async fn build_snapshot(
        &self,
        state: &crate::AppState,
        revision: u64,
    ) -> AppResult<PluginSnapshot> {
        let rows = state
            .db
            .with_conn(|conn| plugin_store::list_plugin_rows(conn))?;
        let mut views = Vec::with_capacity(rows.len());

        for row in rows {
            match row.source.as_str() {
                "builtin" => {
                    if let Some(plugin) = self.find_builtin(&row.id) {
                        let manifest = plugin.manifest();
                        let specs = plugin.internal_tools();
                        let declared_providers: Vec<String> = plugin
                            .data_providers()
                            .into_iter()
                            .map(str::to_string)
                            .collect();
                        let proactive = plugin.proactive_services();
                        let is_system = plugin.is_system() || row.is_system;
                        let enabled = row.enabled || is_system;
                        let provider = manifest.builtin_provider.clone();

                        let mut capabilities = Vec::new();
                        if provider.is_some() {
                            capabilities.push(PluginCapabilityTag::McpServer);
                        }
                        if !specs.is_empty() || provider.is_some() {
                            capabilities.push(PluginCapabilityTag::Tools);
                        }
                        if provider.is_none() && !specs.is_empty() {
                            capabilities.push(PluginCapabilityTag::InternalTools);
                        }
                        if !declared_providers.is_empty() {
                            capabilities.push(PluginCapabilityTag::DataProviders);
                        }
                        if !proactive.is_empty() {
                            capabilities.push(PluginCapabilityTag::ProactiveServices);
                        }

                        views.push(PluginView {
                            id: row.id.clone(),
                            name: manifest.name,
                            description: manifest.description,
                            version: manifest.version,
                            source: PluginSource::Builtin,
                            enabled,
                            is_system,
                            capabilities,
                            builtin_provider: provider.clone(),
                            mcp_transport: provider
                                .map(|provider| McpTransport::Builtin { provider }),
                            tool_count: if enabled { specs.len() } else { 0 },
                            proactive_service_count: if enabled { proactive.len() } else { 0 },
                            data_providers: if enabled {
                                declared_providers
                            } else {
                                Vec::new()
                            },
                            server_name: row.server_name.clone(),
                            tool_loading: ToolLoading::from_db(&row.tool_loading),
                            tool_timeout_ms: row.tool_timeout_ms,
                            startup_timeout_ms: row.startup_timeout_ms,
                            created_at: row.created_at,
                            updated_at: row.updated_at,
                        });
                    } else {
                        views.push(PluginView {
                            id: row.id.clone(),
                            name: row.name.clone(),
                            description: row.description.clone(),
                            version: row.version.clone(),
                            source: PluginSource::Builtin,
                            enabled: row.enabled,
                            is_system: row.is_system,
                            capabilities: Vec::new(),
                            builtin_provider: None,
                            mcp_transport: None,
                            tool_count: 0,
                            proactive_service_count: 0,
                            data_providers: Vec::new(),
                            server_name: row.server_name.clone(),
                            tool_loading: ToolLoading::from_db(&row.tool_loading),
                            tool_timeout_ms: row.tool_timeout_ms,
                            startup_timeout_ms: row.startup_timeout_ms,
                            created_at: row.created_at,
                            updated_at: row.updated_at,
                        });
                    }
                }
                "mcp" => {
                    let transport = state.mcp.transport_config(&state.db, &row.id).ok().flatten();
                    let mut tool_count = 0usize;
                    if row.enabled && let Some(transport) = transport.as_ref() {
                        if !transport.is_builtin() {
                            let server_row = server_row_for(&row, transport);
                            match state.mcp.list_tools(&server_row).await {
                                Ok(tools) => tool_count = tools.len(),
                                Err(err) => {
                                    tracing::warn!(
                                        server_id = %row.id,
                                        error = %err,
                                        "MCP 服务器不可用，视图工具数置为 0"
                                    );
                                }
                            }
                        }
                    }
                    views.push(PluginView {
                        id: row.id,
                        name: row.name,
                        description: row.description,
                        version: row.version,
                        source: PluginSource::Mcp,
                        enabled: row.enabled,
                        is_system: row.is_system,
                        capabilities: vec![
                            PluginCapabilityTag::McpServer,
                            PluginCapabilityTag::Tools,
                        ],
                        builtin_provider: None,
                        mcp_transport: transport,
                        tool_count: if row.enabled { tool_count } else { 0 },
                        proactive_service_count: 0,
                        data_providers: Vec::new(),
                        server_name: row.server_name.clone(),
                        tool_loading: ToolLoading::from_db(&row.tool_loading),
                        tool_timeout_ms: row.tool_timeout_ms,
                        startup_timeout_ms: row.startup_timeout_ms,
                        created_at: row.created_at,
                        updated_at: row.updated_at,
                    });
                }
                "script" => {
                    let ts = state.scripts.tool_set(
                        &state.db,
                        &row,
                        crate::platform::PlatformSupport::current(),
                    );
                    views.push(PluginView {
                        id: row.id,
                        name: row.name,
                        description: row.description,
                        version: row.version,
                        source: PluginSource::Script,
                        enabled: row.enabled,
                        is_system: row.is_system,
                        capabilities: vec![PluginCapabilityTag::Tools],
                        builtin_provider: None,
                        mcp_transport: None,
                        tool_count: if row.enabled { ts.tools.len() } else { 0 },
                        proactive_service_count: 0,
                        data_providers: Vec::new(),
                        server_name: row.server_name.clone(),
                        tool_loading: ToolLoading::from_db(&row.tool_loading),
                        tool_timeout_ms: row.tool_timeout_ms,
                        startup_timeout_ms: row.startup_timeout_ms,
                        created_at: row.created_at,
                        updated_at: row.updated_at,
                    });
                }
                other => {
                    tracing::warn!(plugin_id = %row.id, source = %other, "插件来源未知，跳过该条目");
                }
            }
        }

        Ok(PluginSnapshot { revision, views })
    }

    /// 列出全部插件的中性视图（内置 + 外部，只读实时贡献摘要）。
    pub async fn list_plugin_views(
        &self,
        state: &crate::AppState,
    ) -> AppResult<Vec<PluginView>> {
        let snapshot = self.ensure_snapshot(state).await?;
        Ok(snapshot.views.clone())
    }

    pub async fn plugin_view(
        &self,
        state: &crate::AppState,
        plugin_id: &str,
    ) -> AppResult<PluginView> {
        let snapshot = self.ensure_snapshot(state).await?;
        snapshot
            .views
            .iter()
            .find(|view| view.id == plugin_id)
            .cloned()
            .ok_or_else(|| AppError::NotFound(format!("插件 {plugin_id} 不存在")))
    }

    /// 内部工具是否自动放行（不触发审批）。用于界面交互类系统插件工具。
    pub fn is_tool_auto_approved(&self, server_id: &str, tool_name: &str) -> bool {
        self.find_builtin(server_id)
            .map(|plugin| plugin.auto_approve_internal_tools(tool_name))
            .unwrap_or(false)
    }

    /// 启用某插件；系统插件禁止禁用。
    pub async fn set_enabled(
        &self,
        state: &crate::AppState,
        plugin_id: &str,
        enabled: bool,
    ) -> AppResult<PluginView> {
        let row = state
            .db
            .with_conn(|conn| plugin_store::find_plugin_row(conn, plugin_id))?
            .ok_or_else(|| AppError::NotFound(format!("插件 {plugin_id} 不存在")))?;
        let builtin = self.find_builtin(plugin_id);
        if row.source == "builtin" && builtin.is_none() {
            return Err(AppError::InvalidInput(format!(
                "内置插件 {plugin_id} 在当前版本中不可用"
            )));
        }
        if row.source != "builtin" && builtin.is_some() {
            return Err(AppError::InvalidInput(format!(
                "插件 {plugin_id} 的内置来源状态异常"
            )));
        }
        if !enabled
            && (row.is_system || builtin.map(|plugin| plugin.is_system()).unwrap_or(false))
        {
            return Err(AppError::InvalidInput(
                "系统插件不允许禁用（聊天流程必需）".into(),
            ));
        }
        state
            .db
            .with_conn(|conn| plugin_store::set_plugin_enabled(conn, plugin_id, enabled))?;
        if row.source == "mcp" {
            state.mcp.invalidate(plugin_id);
        } else if row.source == "script" && !enabled {
            state.scripts.evict_instance(plugin_id);
        }
        self.bump_revision();
        self.plugin_view(state, plugin_id).await
    }

    /// 新增或编辑外部 MCP 插件；名称全局唯一，传输仅支持 stdio/http。
    pub async fn save_mcp_plugin(
        &self,
        state: &crate::AppState,
        input: McpPluginInput,
    ) -> AppResult<PluginView> {
        let name = input.name.trim();
        if name.is_empty() {
            return Err(AppError::InvalidInput("插件名称不能为空".into()));
        }
        if input.transport.is_builtin() {
            return Err(AppError::InvalidInput(
                "外部 MCP 插件仅支持 stdio 或 http 传输".into(),
            ));
        }
        validate_transport(&input.transport)?;
        for (label, value) in [
            ("工具调用超时", input.tool_timeout_ms),
            ("启动超时", input.startup_timeout_ms),
        ] {
            if let Some(ms) = value
                && ms <= 0
            {
                return Err(AppError::InvalidInput(format!("{label}必须为正整数毫秒")));
            }
        }

        let requested_id = input
            .id
            .as_deref()
            .map(str::trim)
            .filter(|value| !value.is_empty())
            .map(str::to_string);
        let existing = match &requested_id {
            Some(plugin_id) => Some(
                state
                    .db
                    .with_conn(|conn| plugin_store::find_plugin_row(conn, plugin_id))?
                    .ok_or_else(|| AppError::NotFound(format!("插件 {plugin_id} 不存在")))?,
            ),
            None => None,
        };
        if let Some(row) = existing.as_ref()
            && (row.source != "mcp" || self.find_builtin(&row.id).is_some())
        {
            return Err(AppError::InvalidInput("内置插件不允许通过 MCP 接口修改".into()));
        }

        let rows = state
            .db
            .with_conn(|conn| plugin_store::list_plugin_rows(conn))?;
        let duplicated = rows.iter().any(|row| {
            Some(row.id.as_str()) != existing.as_ref().map(|existing| existing.id.as_str())
                && effective_plugin_name(self, row).trim() == name
        });
        if duplicated {
            return Err(AppError::InvalidInput(format!("插件名称「{name}」已存在")));
        }

        let now = crate::session::now_millis();
        let plugin_id = match existing {
            Some(mut row) => {
                row.name = name.to_string();
                row.enabled = input.enabled.unwrap_or(row.enabled);
                row.tool_loading = input
                    .tool_loading
                    .unwrap_or_else(|| ToolLoading::from_db(&row.tool_loading))
                    .as_str()
                    .to_string();
                row.tool_timeout_ms = input.tool_timeout_ms.or(row.tool_timeout_ms);
                row.startup_timeout_ms = input.startup_timeout_ms.or(row.startup_timeout_ms);
                row.updated_at = now;
                let id = row.id.clone();
                state
                    .db
                    .with_conn(|conn| plugin_store::update_plugin_row(conn, &row))?;
                id
            }
            None => {
                let id = uuid::Uuid::new_v4().to_string();
                let all_rows = state
                    .db
                    .with_conn(|conn| plugin_store::list_plugin_rows(conn))?;
                let taken: std::collections::HashSet<String> = all_rows
                    .iter()
                    .filter_map(|row| row.server_name.clone())
                    .collect();
                let server_name =
                    crate::mcp::config::derive_server_name_from_taken(name, &id, &taken);
                let row = PluginRow {
                    id: id.clone(),
                    name: name.to_string(),
                    description: String::new(),
                    version: "1.0.0".to_string(),
                    source: PluginSource::Mcp.as_str().to_string(),
                    enabled: input.enabled.unwrap_or(false),
                    is_system: false,
                    created_at: now,
                    updated_at: now,
                    server_name: Some(server_name),
                    tool_loading: input
                        .tool_loading
                        .unwrap_or(ToolLoading::Eager)
                        .as_str()
                        .to_string(),
                    tool_timeout_ms: input.tool_timeout_ms,
                    startup_timeout_ms: input.startup_timeout_ms,
                };
                state
                    .db
                    .with_conn(|conn| plugin_store::insert_plugin_row(conn, &row))?;
                id
            }
        };
        state
            .mcp
            .save_transport_config(&state.db, &plugin_id, &input.transport)?;
        self.bump_revision();
        self.plugin_view(state, &plugin_id).await
    }

    /// 删除插件：仅允许外部 MCP 插件；内置插件拒绝删除。
    pub fn delete_plugin(&self, state: &crate::AppState, plugin_id: &str) -> AppResult<()> {
        let row = state
            .db
            .with_conn(|conn| plugin_store::find_plugin_row(conn, plugin_id))?
            .ok_or_else(|| AppError::NotFound(format!("插件 {plugin_id} 不存在")))?;
        if row.source == "script" {
            state.scripts.delete_script(&state.db, plugin_id)?;
            self.bump_revision();
            return Ok(());
        }
        if row.source != "mcp" || row.is_system || self.find_builtin(plugin_id).is_some() {
            return Err(AppError::InvalidInput("内置插件不允许删除".into()));
        }
        state.db.with_conn(|conn| crate::mcp::store::delete_mcp_server_row(conn, plugin_id))?;
        state
            .db
            .with_conn(|conn| plugin_store::delete_plugin_row(conn, plugin_id))?;
        state.mcp.invalidate(plugin_id);
        self.bump_revision();
        Ok(())
    }

    /// 测试插件：内置插件直接返回工具目录与 0ms；外部 MCP 走真实连通性测试。
    pub async fn test_plugin(
        &self,
        state: &crate::AppState,
        plugin_id: &str,
    ) -> AppResult<PluginTestResult> {
        let row = state
            .db
            .with_conn(|conn| plugin_store::find_plugin_row(conn, plugin_id))?
            .ok_or_else(|| AppError::NotFound(format!("插件 {plugin_id} 不存在")))?;
        if row.source == "builtin" || self.find_builtin(plugin_id).is_some() {
            let Some(plugin) = self.find_builtin(plugin_id) else {
                return Err(AppError::InvalidInput(format!(
                    "内置插件 {plugin_id} 在当前版本中不可用"
                )));
            };
            let tools: Vec<McpToolInfo> = plugin
                .internal_tools()
                .into_iter()
                .map(|spec| spec.to_mcp_tool_info())
                .collect();
            return Ok(PluginTestResult {
                ok: true,
                message: format!("插件可用，共 {} 个工具", tools.len()),
                latency_ms: 0,
                tools,
            });
        }
        if row.source == "script" {
            let ts = state.scripts.tool_set(&state.db, &row, crate::platform::PlatformSupport::current());
            if !row.enabled {
                return Ok(PluginTestResult {
                    ok: false,
                    message: "脚本插件已停用".into(),
                    latency_ms: 0,
                    tools: Vec::new(),
                });
            }
            let tools: Vec<McpToolInfo> = ts
                .tools
                .iter()
                .map(|t| McpToolInfo {
                    name: t.tool_name.clone(),
                    description: t.description.clone(),
                    parameters: t.parameters.clone(),
                })
                .collect();
            return Ok(PluginTestResult {
                ok: true,
                message: format!("脚本插件可用，共 {} 个工具", tools.len()),
                latency_ms: 0,
                tools,
            });
        }
        let transport = state
            .mcp
            .transport_config(&state.db, &row.id)?
            .ok_or_else(|| AppError::InvalidInput("外部 MCP 插件缺少连接配置".into()))?;
        let server_row = server_row_for(&row, &transport);
        let result = state.mcp.test_server(&server_row).await;
        Ok(PluginTestResult {
            ok: result.ok,
            message: result.message,
            latency_ms: result.latency_ms,
            tools: result.tools,
        })
    }

    /// 统一工具执行入口：
    /// - 内置插件：查找启用的内部适配器进程内执行；
    /// - 外部 MCP 插件：委托 `McpManager::call_tool`，结果只包含文本。
    pub async fn invoke_tool(
        &self,
        state: &crate::AppState,
        memory_context: Option<&crate::memory::models::MemoryTurnContext>,
        server_id: &str,
        tool_name: &str,
        arguments: Value,
    ) -> AppResult<ToolExecution> {
        let row = state
            .db
            .with_conn(|conn| plugin_store::find_plugin_row(conn, server_id))?
            .ok_or_else(|| AppError::NotFound(format!("插件 {server_id} 不存在")))?;
        let builtin = self.find_builtin(server_id);
        // 系统插件始终视为启用（启动校正与启停接口也禁止禁用）。
        let enabled = row.enabled || builtin.map(|plugin| plugin.is_system()).unwrap_or(false);
        if !enabled {
            return Err(AppError::InvalidInput(format!("插件 {server_id} 已停用")));
        }
        if row.source == "builtin" || builtin.is_some() {
            let Some(plugin) = builtin else {
                return Err(AppError::NotFound(format!(
                    "内置插件 {server_id} 在当前版本中不可用"
                )));
            };
            let ctx = PluginInvokeContext {
                state,
                memory_context,
                now_ms: crate::session::now_millis(),
            };
            let output = plugin
                .call_internal_tool(&ctx, tool_name, &arguments)
                .await?;
            return Ok(ToolExecution::from(output));
        }
        if row.source == "script" {
            let fallback_mem;
            let mem_ref = match memory_context {
                Some(mc) => mc,
                None => {
                    fallback_mem = crate::memory::models::MemoryTurnContext {
                        conversation_id: String::new(),
                        user_node_id: None,
                        user_content: String::new(),
                        attachments: Vec::new(),
                    };
                    &fallback_mem
                }
            };
            let result = state
                .scripts
                .call_tool(
                    &crate::tools::dispatch::DispatchContext::new(state, mem_ref),
                    &row.id,
                    tool_name,
                    arguments,
                )
                .await;
            if result.is_error {
                return Err(AppError::Internal(result.content));
            }
            return Ok(ToolExecution {
                content: result.content,
                blocks: result.block.map(|b| vec![b]).unwrap_or_default(),
            });
        }
        let content = state
            .mcp
            .call_tool_by_id(&state.db, &row.id, tool_name, arguments)
            .await?;
        Ok(ToolExecution {
            content,
            blocks: Vec::new(),
        })
    }

    /// 数据提供者分发（WP-B1 主动服务调用）：遍历启用插件声明的 provider 并返回首个命中结果。
    pub async fn resolve_provider(
        &self,
        state: &crate::AppState,
        provider: &str,
        params: &Value,
    ) -> AppResult<Value> {
        self.resolve_provider_at(state, provider, params, crate::session::now_millis())
            .await
    }

    /// 注入统一 `now_ms` 的数据提供者分发：同一次主动服务求值内的所有 provider 共享时间种子。
    pub async fn resolve_provider_at(
        &self,
        state: &crate::AppState,
        provider: &str,
        params: &Value,
        now_ms: i64,
    ) -> AppResult<Value> {
        let rows = state
            .db
            .with_conn(|conn| plugin_store::list_plugin_rows(conn))?;
        let ctx = PluginInvokeContext::new(state).with_now_ms(now_ms);
        for row in rows.iter().filter(|row| row.enabled && row.source == "builtin") {
            let Some(plugin) = self.find_builtin(&row.id) else {
                continue;
            };
            if !plugin.data_providers().iter().any(|key| *key == provider) {
                continue;
            }
            match plugin.resolve_data(&ctx, provider, params).await {
                Ok(value) => return Ok(value),
                Err(err) => {
                    tracing::warn!(
                        plugin_id = %row.id,
                        provider = %provider,
                        error = %err,
                        "数据提供者解析失败"
                    );
                    return Err(err);
                }
            }
        }
        Err(AppError::NotFound(format!("数据提供者 {provider} 未注册")))
    }

    /// 汇总启用插件的主动服务注册（WP-B1 匹配器入口）。
    pub fn enabled_proactive_services(
        &self,
        state: &crate::AppState,
    ) -> AppResult<Vec<ProactiveServiceRegistration>> {
        let rows = state
            .db
            .with_conn(|conn| plugin_store::list_plugin_rows(conn))?;
        let mut services = Vec::new();
        for row in rows.iter().filter(|row| row.enabled && row.source == "builtin") {
            if let Some(plugin) = self.find_builtin(&row.id) {
                services.extend(plugin.proactive_services());
            }
        }
        Ok(services)
    }

    /// 全部内置插件声明的主动服务注册（含被禁用插件），附带当前启用状态标记。
    /// 供 `list_proactive_services` 诊断视图使用；求值请用 `enabled_proactive_services`。
    pub fn all_proactive_services(
        &self,
        state: &crate::AppState,
    ) -> AppResult<Vec<(bool, ProactiveServiceRegistration)>> {
        let rows = state
            .db
            .with_conn(|conn| plugin_store::list_plugin_rows(conn))?;
        let mut services = Vec::new();
        for row in rows.iter().filter(|row| row.source == "builtin") {
            let Some(plugin) = self.find_builtin(&row.id) else {
                continue;
            };
            let enabled = row.enabled || plugin.is_system();
            for registration in plugin.proactive_services() {
                services.push((enabled, registration));
            }
        }
        Ok(services)
    }

    /// 当前启用的数据提供者清单（诊断/视图辅助，WP-B1 可复用）。
    pub fn enabled_data_provider_keys(&self, state: &crate::AppState) -> AppResult<Vec<String>> {
        let rows = state
            .db
            .with_conn(|conn| plugin_store::list_plugin_rows(conn))?;
        let mut keys = Vec::new();
        for row in rows.iter().filter(|row| row.enabled && row.source == "builtin") {
            if let Some(plugin) = self.find_builtin(&row.id) {
                keys.extend(plugin.data_providers().into_iter().map(str::to_string));
            }
        }
        Ok(keys)
    }
}

fn effective_plugin_name(host: &PluginHost, row: &PluginRow) -> String {
    if row.source == "builtin"
        && let Some(plugin) = host.find_builtin(&row.id)
    {
        return plugin.manifest().name;
    }
    row.name.clone()
}

/// 把插件行投影成工具层使用的 MCP 服务器行（`McpManager` 只认 `McpServerRow`）。
fn server_row_for(row: &PluginRow, transport: &McpTransport) -> McpServerRow {
    McpServerRow {
        id: row.id.clone(),
        name: row.name.clone(),
        transport_json: crate::mcp::config::transport_to_json(transport).unwrap_or_default(),
        enabled: row.enabled,
        is_builtin: false,
        created_at: row.created_at,
        updated_at: row.updated_at,
        server_name: row.server_name.clone(),
        tool_loading: row.tool_loading.clone(),
        tool_timeout_ms: row.tool_timeout_ms,
        startup_timeout_ms: row.startup_timeout_ms,
    }
}

#[cfg(test)]
mod tests;


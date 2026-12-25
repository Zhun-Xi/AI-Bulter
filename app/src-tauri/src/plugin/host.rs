//! 插件宿主：统一目录视图、能力聚合、工具注册表快照缓存与统一执行分发。
//!
//! - 所有贡献（工具定义、视图摘要）按 `revision` 缓存；配置/启停变化递增 revision 并失效缓存。
//! - 单个外部 MCP 插件失败只记日志并跳过，不阻断其他插件与聊天。
//! - 内置插件执行走进程内适配器，不经过 `McpManager`；`McpManager` 只处理外部 stdio/http。

use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex};

use serde_json::Value;

use crate::error::{AppError, AppResult};
use crate::mcp::config::{
    McpServerConfig, McpToolInfo, McpTransport, loose_tool_parameters_schema,
    parse_transport_json, transport_to_json, validate_transport,
};
use crate::plugin::builtin::builtin_plugins;
use crate::plugin::contract::{
    BuiltinPlugin, McpPluginInput, PluginCapabilityTag, PluginInvokeContext, PluginSource,
    PluginTestResult, PluginView, ProactiveServiceRegistration, ToolExecution,
};
use crate::store::db::Database;
use crate::store::plugin_store::{self, PluginRow};
use crate::tools::definitions::{ToolDefinition, ToolSource};
use crate::tools::naming;
use crate::tools::registry::ToolRegistry;

struct PluginSnapshot {
    revision: u64,
    views: Vec<PluginView>,
    tool_registry: ToolRegistry,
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
                let provider = manifest
                    .builtin_provider
                    .clone()
                    .or_else(|| plugin.mcp_provider().map(str::to_string));
                let transport_json = match provider.as_deref() {
                    Some(provider) => Some(transport_to_json(&McpTransport::Builtin {
                        provider: provider.to_string(),
                    })?),
                    None => None,
                };
                match plugin_store::find_plugin_row(conn, &manifest.id)? {
                    None => {
                        let row = PluginRow {
                            id: manifest.id,
                            name: manifest.name,
                            description: manifest.description,
                            version: manifest.version,
                            source: PluginSource::Builtin.as_str().to_string(),
                            enabled: plugin.default_enabled() || plugin.is_system(),
                            is_system: plugin.is_system(),
                            mcp_transport_json: transport_json,
                            created_at: now,
                            updated_at: now,
                        };
                        plugin_store::insert_plugin_row(conn, &row)?;
                    }
                    Some(existing) if plugin.is_system() => {
                        // 系统插件必须常开；迁移/历史脏数据在启动时校正。
                        if existing.source != "builtin"
                            || !existing.enabled
                            || !existing.is_system
                        {
                            plugin_store::ensure_plugin_system_enabled(conn, &manifest.id, now)?;
                        }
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
        let mut definitions: Vec<ToolDefinition> = Vec::new();

        for row in rows {
            match row.source.as_str() {
                "builtin" => {
                    if let Some(plugin) = self.find_builtin(&row.id) {
                        let manifest = plugin.manifest();
                        let provider = manifest
                            .builtin_provider
                            .clone()
                            .or_else(|| plugin.mcp_provider().map(str::to_string));
                        let specs = plugin.internal_tools();
                        let declared_providers: Vec<String> = plugin
                            .data_providers()
                            .into_iter()
                            .map(str::to_string)
                            .collect();
                        let proactive = plugin.proactive_services();
                        let is_system = plugin.is_system() || row.is_system;
                        let enabled = row.enabled || plugin.is_system();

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

                        let tool_count = specs.len();
                        if enabled {
                            definitions.extend(specs.iter().map(|spec| ToolDefinition {
                                server_id: row.id.clone(),
                                tool_name: spec.tool_name.clone(),
                                model_name: naming::build_model_name(&row.id, &spec.tool_name),
                                description: spec.description.clone(),
                                parameters: spec.parameters.clone(),
                                source: ToolSource::Builtin,
                            }));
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
                            tool_count: if enabled { tool_count } else { 0 },
                            proactive_service_count: if enabled { proactive.len() } else { 0 },
                            data_providers: if enabled {
                                declared_providers
                            } else {
                                Vec::new()
                            },
                            created_at: row.created_at,
                            updated_at: row.updated_at,
                        });
                    } else {
                        tracing::warn!(
                            plugin_id = %row.id,
                            "内置插件在代码 manifest 中不存在，标记为不可用"
                        );
                        let transport = row
                            .mcp_transport_json
                            .as_deref()
                            .and_then(|json| parse_transport_json(json).ok());
                        let provider = match &transport {
                            Some(McpTransport::Builtin { provider }) => Some(provider.clone()),
                            _ => None,
                        };
                        views.push(PluginView {
                            id: row.id,
                            name: row.name,
                            description: row.description,
                            version: row.version,
                            source: PluginSource::Builtin,
                            enabled: row.enabled,
                            is_system: row.is_system,
                            capabilities: Vec::new(),
                            builtin_provider: provider,
                            mcp_transport: transport,
                            tool_count: 0,
                            proactive_service_count: 0,
                            data_providers: Vec::new(),
                            created_at: row.created_at,
                            updated_at: row.updated_at,
                        });
                    }
                }
                "mcp" => {
                    let transport = match row.mcp_transport_json.as_deref() {
                        Some(json) => match parse_transport_json(json) {
                            Ok(transport) => Some(transport),
                            Err(err) => {
                                tracing::warn!(
                                    plugin_id = %row.id,
                                    error = %err,
                                    "外部 MCP 插件传输配置无法解析，跳过其工具"
                                );
                                None
                            }
                        },
                        None => None,
                    };
                    let mut tool_count = 0usize;
                    if row.enabled {
                        if let Some(transport) = transport.as_ref() {
                            if transport.is_builtin() {
                                tracing::warn!(
                                    plugin_id = %row.id,
                                    "外部 MCP 插件配置了历史 builtin 传输，已忽略"
                                );
                            } else {
                                let config = McpServerConfig {
                                    id: row.id.clone(),
                                    name: row.name.clone(),
                                    transport_json: row
                                        .mcp_transport_json
                                        .clone()
                                        .unwrap_or_default(),
                                };
                                match state.mcp.list_tools(&config).await {
                                    Ok(tools) => {
                                        tool_count = tools.len();
                                        definitions.extend(tools.iter().map(|tool| {
                                            ToolDefinition {
                                                server_id: row.id.clone(),
                                                tool_name: tool.name.clone(),
                                                model_name: naming::build_model_name(
                                                    &row.id, &tool.name,
                                                ),
                                                description: tool.description.clone(),
                                                parameters: tool_parameters(tool),
                                                source: ToolSource::Mcp,
                                            }
                                        }));
                                    }
                                    Err(err) => {
                                        tracing::warn!(
                                            server_id = %row.id,
                                            error = %err,
                                            "MCP 服务器不可用，本轮跳过其工具"
                                        );
                                    }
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
                        created_at: row.created_at,
                        updated_at: row.updated_at,
                    });
                }
                other => {
                    tracing::warn!(
                        plugin_id = %row.id,
                        source = %other,
                        "插件来源未知，跳过该条目"
                    );
                }
            }
        }

        naming::assign_unique_model_names(&mut definitions);
        Ok(PluginSnapshot {
            revision,
            views,
            tool_registry: ToolRegistry::new(definitions),
        })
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

    /// 统一工具注册表组装：遍历启用插件聚合工具定义，再由 `naming` 统一分配模型可见名。
    /// 数据库读取失败时降级为空注册表，不阻塞聊天。
    pub async fn build_tool_registry(&self, state: &crate::AppState) -> ToolRegistry {
        match self.ensure_snapshot(state).await {
            Ok(snapshot) => snapshot.tool_registry.clone(),
            Err(err) => {
                tracing::warn!(error = %err, "读取插件目录失败，本轮不提供工具");
                ToolRegistry::default()
            }
        }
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
        state.mcp.invalidate(plugin_id);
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

        let transport_json = transport_to_json(&input.transport)?;
        let now = crate::session::now_millis();
        let plugin_id = match existing {
            Some(mut row) => {
                row.name = name.to_string();
                row.mcp_transport_json = Some(transport_json);
                row.enabled = input.enabled.unwrap_or(row.enabled);
                row.updated_at = now;
                let id = row.id.clone();
                state
                    .db
                    .with_conn(|conn| plugin_store::update_plugin_row(conn, &row))?;
                id
            }
            None => {
                let id = uuid::Uuid::new_v4().to_string();
                let row = PluginRow {
                    id: id.clone(),
                    name: name.to_string(),
                    description: String::new(),
                    version: "1.0.0".to_string(),
                    source: PluginSource::Mcp.as_str().to_string(),
                    enabled: input.enabled.unwrap_or(false),
                    is_system: false,
                    mcp_transport_json: Some(transport_json),
                    created_at: now,
                    updated_at: now,
                };
                state
                    .db
                    .with_conn(|conn| plugin_store::insert_plugin_row(conn, &row))?;
                id
            }
        };
        state.mcp.invalidate(&plugin_id);
        self.bump_revision();
        self.plugin_view(state, &plugin_id).await
    }

    /// 删除插件：仅允许外部 MCP 插件；内置插件拒绝删除。
    pub fn delete_plugin(&self, state: &crate::AppState, plugin_id: &str) -> AppResult<()> {
        let row = state
            .db
            .with_conn(|conn| plugin_store::find_plugin_row(conn, plugin_id))?
            .ok_or_else(|| AppError::NotFound(format!("插件 {plugin_id} 不存在")))?;
        if row.source != "mcp" || row.is_system || self.find_builtin(plugin_id).is_some() {
            return Err(AppError::InvalidInput("内置插件不允许删除".into()));
        }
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
        let config = McpServerConfig {
            id: row.id.clone(),
            name: row.name.clone(),
            transport_json: row.mcp_transport_json.clone().unwrap_or_default(),
        };
        let result = state.mcp.test_server(&config).await;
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
        let transport_json = row.mcp_transport_json.clone().ok_or_else(|| {
            AppError::InvalidInput(format!("外部 MCP 插件 {server_id} 缺少传输配置"))
        })?;
        let transport = parse_transport_json(&transport_json)?;
        if transport.is_builtin() {
            return Err(AppError::InvalidInput(format!(
                "插件 {server_id} 的 builtin 传输不再由 MCP 管理器执行"
            )));
        }
        let config = McpServerConfig {
            id: row.id,
            name: row.name,
            transport_json,
        };
        let content = state.mcp.call_tool(&config, tool_name, arguments).await?;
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

fn tool_parameters(tool: &McpToolInfo) -> serde_json::Value {
    match tool.parameters.as_object() {
        Some(map) if !map.is_empty() => tool.parameters.clone(),
        _ => loose_tool_parameters_schema(),
    }
}

#[cfg(test)]
mod tests;


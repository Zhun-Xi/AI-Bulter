//! 脚本插件管理器：对上层只暴露「一个脚本 = 一个工具集」的抽象。
//!
//! - 脚本代码只存本地受管目录 `<data_dir>/scripts/<toolset_id>.js`；`plugins` 表不存代码也不存路径；
//! - 声明（工具列表 + 提示词）按内容哈希缓存，组装时实时拉取、不建常驻实例（懒加载）；
//! - 常驻实例只在第一次真正调用工具时创建，跨调用保留全局状态；文件内容变化自动热加载重建；
//! - 只对移动端开放（由 `PlatformSupport` 统一判定）。

pub mod engine;

use std::collections::{HashMap, HashSet};
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};

use engine::{HostRequestKind, ScriptDeclaration, ScriptInstance};
use serde_json::Value;
use tokio::sync::mpsc;

use crate::error::{AppError, AppResult};
use crate::platform::PlatformSupport;
use crate::prompt::section::{ORDER_SCRIPT_SECTIONS, PromptSection};
use crate::store::plugin_store::{self, PluginRow};
use crate::tools::definition::{
    ToolApprovalSpec, ToolCallResult, ToolDefinition, ToolExposure, ToolOrigin,
};
use crate::tools::{ToolSet, naming};

pub const SCRIPT_TOOL_PREFIX: &str = "script__";
const MAX_HTTP_BODY_BYTES: usize = 2 * 1024 * 1024;
const HTTP_TIMEOUT_SECS: u64 = 30;

struct CachedDeclaration {
    hash: String,
    declaration: ScriptDeclaration,
}

struct CachedInstance {
    hash: String,
    instance: Arc<ScriptInstance>,
}

struct ScriptManagerInner {
    scripts_dir: PathBuf,
    platform: PlatformSupport,
    http_client: reqwest::Client,
    declarations: Mutex<HashMap<String, CachedDeclaration>>,
    instances: Mutex<HashMap<String, CachedInstance>>,
}

#[derive(Clone)]
pub struct ScriptManager {
    inner: Arc<ScriptManagerInner>,
}

impl ScriptManager {
    pub fn new(data_dir: impl AsRef<Path>) -> Self {
        Self::with_platform(data_dir, PlatformSupport::current())
    }

    pub fn with_platform(data_dir: impl AsRef<Path>, platform: PlatformSupport) -> Self {
        let scripts_dir = data_dir.as_ref().join("scripts");
        if let Err(err) = std::fs::create_dir_all(&scripts_dir) {
            tracing::warn!(error = %err, dir = %scripts_dir.display(), "创建脚本插件目录失败");
        }
        Self {
            inner: Arc::new(ScriptManagerInner {
                scripts_dir,
                platform,
                http_client: reqwest::Client::new(),
                declarations: Mutex::new(HashMap::new()),
                instances: Mutex::new(HashMap::new()),
            }),
        }
    }

    pub fn scripts_dir(&self) -> &Path {
        &self.inner.scripts_dir
    }

    pub fn platform(&self) -> PlatformSupport {
        self.inner.platform
    }

    fn script_path(&self, toolset_id: &str) -> AppResult<PathBuf> {
        if !is_safe_script_id(toolset_id) {
            return Err(AppError::InvalidInput(format!("非法的脚本插件 id: {toolset_id}")));
        }
        Ok(self.inner.scripts_dir.join(format!("{toolset_id}.js")))
    }

    fn read_source(&self, toolset_id: &str) -> AppResult<String> {
        let path = self.script_path(toolset_id)?;
        std::fs::read_to_string(&path).map_err(|err| {
            AppError::NotFound(format!("脚本插件文件读取失败（{toolset_id}）: {err}"))
        })
    }

    /// 拉取声明（按文件内容哈希缓存，不创建常驻实例）。
    fn declaration_for(&self, toolset_id: &str) -> AppResult<(String, ScriptDeclaration)> {
        let source = self.read_source(toolset_id)?;
        let hash = content_hash(&source);
        {
            let cache = self.inner.declarations.lock().unwrap_or_else(|e| e.into_inner());
            if let Some(entry) = cache.get(toolset_id)
                && entry.hash == hash
            {
                return Ok((hash, entry.declaration.clone()));
            }
        }
        let declaration = engine::parse_declaration(&source)?;
        let mut cache = self.inner.declarations.lock().unwrap_or_else(|e| e.into_inner());
        cache.insert(
            toolset_id.to_string(),
            CachedDeclaration {
                hash: hash.clone(),
                declaration: declaration.clone(),
            },
        );
        Ok((hash, declaration))
    }

    /// 统一工具集接口：返回脚本声明的工具列表与工具集级提示词段落。
    ///
    /// 平台不支持或条目未启用时返回空工具集；脚本声明有误只记日志跳过，不阻断聊天。
    pub fn tool_set(
        &self,
        _db: &crate::store::db::Database,
        entry: &PluginRow,
        platform: PlatformSupport,
    ) -> ToolSet {
        let empty = || ToolSet {
            id: entry.id.clone(),
            origin: ToolOrigin::Script,
            tools: Vec::new(),
            prompt_sections: Vec::new(),
        };
        if !platform.script_plugins_supported() || !entry.enabled || entry.source != "script" {
            return empty();
        }
        let (_, declaration) = match self.declaration_for(&entry.id) {
            Ok(pair) => pair,
            Err(err) => {
                tracing::warn!(toolset_id = %entry.id, error = %err, "脚本插件声明解析失败，跳过其工具集");
                return empty();
            }
        };
        let exposure = match crate::mcp::config::ToolLoading::from_db(&entry.tool_loading) {
            crate::mcp::config::ToolLoading::Eager => ToolExposure::Direct,
            crate::mcp::config::ToolLoading::OnDemand => ToolExposure::Deferred,
        };
        let namespace = entry.server_name.as_deref().unwrap_or(&entry.id);
        let tools: Vec<ToolDefinition> = declaration
            .tools
            .iter()
            .map(|spec| {
                let model_name = naming::build_script_model_name(namespace, &spec.name);
                let desc = if spec.description.trim().is_empty() {
                    spec.name.clone()
                } else {
                    spec.description.clone()
                };
                ToolDefinition {
                    server_id: entry.id.clone(),
                    tool_name: spec.name.clone(),
                    model_name,
                    description: desc.clone(),
                    parameters: spec.parameters.clone(),
                    origin: ToolOrigin::Script,
                    exposure,
                    approval: ToolApprovalSpec::ASK,
                    stop_turn_on_success: false,
                    search_hint: Some(desc),
                }
            })
            .collect();

        let visible_names: Vec<String> = tools.iter().map(|t| t.model_name.clone()).collect();
        let prompt_sections: Vec<PromptSection> = declaration
            .prompts
            .iter()
            .enumerate()
            .map(|(index, text)| {
                let gated_names = visible_names.clone();
                let body = text.clone();
                PromptSection {
                    name: format!("script:{}:{}", entry.id, index),
                    order: ORDER_SCRIPT_SECTIONS,
                    interpolate: true,
                    text: Box::new(move |visible| {
                        if gated_names.iter().any(|name| visible.has(name)) {
                            body.clone()
                        } else {
                            String::new()
                        }
                    }),
                }
            })
            .collect();

        ToolSet {
            id: entry.id.clone(),
            origin: ToolOrigin::Script,
            tools,
            prompt_sections,
        }
    }

    /// 当前缓存的指定脚本常驻实例是否存在（供测试验证懒加载，不受并发测试影响）。
    pub fn has_cached_instance(&self, toolset_id: &str) -> bool {
        self.inner
            .instances
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .contains_key(toolset_id)
    }

    /// 取某个脚本工具定义（供脚本内部 `callTool` 定向调用其他脚本工具时使用）。
    pub async fn find_tool_definition(
        &self,
        db: &crate::store::db::Database,
        entry: &PluginRow,
        model_name: &str,
    ) -> Option<ToolDefinition> {
        self.tool_set(db, entry, self.inner.platform)
            .tools
            .into_iter()
            .find(|definition| definition.model_name == model_name)
    }

    fn get_or_create_instance(&self, toolset_id: &str) -> AppResult<Arc<ScriptInstance>> {
        let source = self.read_source(toolset_id)?;
        let hash = content_hash(&source);
        {
            let mut instances = self.inner.instances.lock().unwrap_or_else(|e| e.into_inner());
            if let Some(entry) = instances.get(toolset_id)
                && entry.hash == hash
                && !entry.instance.is_closed()
            {
                return Ok(Arc::clone(&entry.instance));
            }
            // 内容已变或实例已关闭：停掉旧实例，稍后建新实例。
            if let Some(old) = instances.remove(toolset_id) {
                old.instance.shutdown();
            }
        }
        let instance = ScriptInstance::spawn(source)?;
        let mut instances = self.inner.instances.lock().unwrap_or_else(|e| e.into_inner());
        instances.insert(
            toolset_id.to_string(),
            CachedInstance {
                hash,
                instance: Arc::clone(&instance),
            },
        );
        Ok(instance)
    }

    /// 调用脚本里的某个工具；同时在本调用任务里驱动脚本发出的 `http` / `callTool` 请求。
    pub async fn call_tool(
        &self,
        context: &crate::tools::dispatch::DispatchContext<'_>,
        toolset_id: &str,
        tool_name: &str,
        arguments: Value,
    ) -> ToolCallResult {
        if !self.inner.platform.script_plugins_supported() {
            return ToolCallResult::failure("脚本插件仅对移动端开放".to_string());
        }
        let enabled = context
            .state
            .db
            .with_conn(|conn| plugin_store::find_plugin_row(conn, toolset_id));
        match enabled {
            Ok(Some(row)) if row.enabled && row.source == "script" => {}
            Ok(Some(_)) => {
                return ToolCallResult::failure("脚本插件已停用或来源不匹配".to_string())
            }
            Ok(None) => return ToolCallResult::failure("脚本插件不存在".to_string()),
            Err(err) => return ToolCallResult::failure(format!("读取脚本插件状态失败: {err}")),
        }

        let reentrant = context.script_stack.iter().any(|id| id == toolset_id);
        let mut ephemeral: Option<Arc<ScriptInstance>> = None;
        let instance = if reentrant {
            // 调用链中再次进入同一脚本：不能用正在等结果的常驻实例（会排队死锁），
            // 改用一次性临时实例执行；状态不跨嵌套层共享，并受最大深度上限约束。
            let source = match self.read_source(toolset_id) {
                Ok(source) => source,
                Err(err) => return ToolCallResult::failure(format!("读取脚本失败: {err}")),
            };
            match ScriptInstance::spawn(source) {
                Ok(instance) => {
                    ephemeral = Some(Arc::clone(&instance));
                    instance
                }
                Err(err) => return ToolCallResult::failure(format!("加载临时脚本实例失败: {err}")),
            }
        } else {
            match self.get_or_create_instance(toolset_id) {
                Ok(instance) => instance,
                Err(err) => return ToolCallResult::failure(format!("加载脚本失败: {err}")),
            }
        };

        let mut stack_with_self = context.script_stack.clone();
        if !stack_with_self.contains(&toolset_id.to_string()) {
            stack_with_self.push(toolset_id.to_string());
        }

        let arguments_json = arguments.to_string();
        let (host_tx, mut host_rx) = mpsc::unbounded_channel();
        let mut reply_rx = match instance.invoke(tool_name, &arguments_json, host_tx).await {
            Ok(receiver) => receiver,
            Err(err) => {
                if ephemeral.is_none() {
                    self.remove_cached_instance(toolset_id);
                }
                if let Some(ep) = &ephemeral {
                    ep.shutdown();
                }
                return ToolCallResult::failure(format!("调用脚本失败: {err}"));
            }
        };

        loop {
            tokio::select! {
                result = &mut reply_rx => {
                    if let Some(ep) = &ephemeral {
                        ep.shutdown();
                    }
                    return match result {
                        Ok(Ok(content)) => ToolCallResult::success(
                            crate::tools::dispatch::truncate_tool_result(content),
                        ),
                        Ok(Err(message)) => {
                            self.remove_cached_instance_if_failed(toolset_id);
                            ToolCallResult::failure(format!("脚本执行失败: {message}"))
                        }
                        Err(_) => ToolCallResult::failure("脚本实例意外退出".to_string()),
                    };
                }
                maybe_request = host_rx.recv() => {
                    let Some(request) = maybe_request else {
                        continue;
                    };
                    let response = match request.kind {
                        HostRequestKind::Http(req_json) => self.perform_http(&req_json).await,
                        HostRequestKind::CallTool { model_name, arguments_json } => {
                            self.perform_call_tool(
                                context.state,
                                context.memory_context,
                                context.call_depth,
                                &stack_with_self,
                                &model_name,
                                &arguments_json,
                            ).await
                        }
                    };
                    let _ = request.reply.send(response);
                }
            }
        }
    }

    fn remove_cached_instance(&self, toolset_id: &str) {
        if let Some(old) = self.inner
            .instances
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .remove(toolset_id)
        {
            old.instance.shutdown();
        }
    }

    fn remove_cached_instance_if_failed(&self, toolset_id: &str) {
        // 运行时错误保留实例状态（便于重试登录等场景）；实例彻底死掉时才移除。
        let should_remove = self.inner
            .instances
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .get(toolset_id)
            .map(|entry| entry.instance.is_closed())
            .unwrap_or(false);
        if should_remove {
            self.remove_cached_instance(toolset_id);
        }
    }

    async fn perform_http(&self, req_json: &str) -> String {
        let parsed: Value = match serde_json::from_str(req_json) {
            Ok(value) => value,
            Err(err) => return engine::host_error(format!("http 参数 JSON 解析失败: {err}")),
        };
        let method_str = parsed
            .get("method")
            .and_then(Value::as_str)
            .unwrap_or("GET")
            .to_uppercase();
        let url = parsed.get("url").and_then(Value::as_str).unwrap_or("");
        if url.trim().is_empty() {
            return engine::host_error("http.url 不能为空");
        }
        let method = match method_str.as_str() {
            "GET" => reqwest::Method::GET,
            "POST" => reqwest::Method::POST,
            "PUT" => reqwest::Method::PUT,
            "DELETE" => reqwest::Method::DELETE,
            "PATCH" => reqwest::Method::PATCH,
            "HEAD" => reqwest::Method::HEAD,
            _ => return engine::host_error(format!("不支持的 HTTP 方法: {method_str}")),
        };

        let mut builder = self.inner.http_client.request(method, url);
        if let Some(headers) = parsed.get("headers").and_then(Value::as_object) {
            for (key, value) in headers {
                if let Some(text) = value.as_str() {
                    builder = builder.header(key.as_str(), text);
                }
            }
        }
        if let Some(body) = parsed.get("body").and_then(Value::as_str)
            && !body.is_empty()
        {
            builder = builder.body(body.to_string());
        }

        let response = tokio::time::timeout(
            std::time::Duration::from_secs(HTTP_TIMEOUT_SECS),
            builder.send(),
        )
        .await;
        let response = match response {
            Ok(Ok(resp)) => resp,
            Ok(Err(err)) => return engine::host_error(format!("网络请求失败: {err}")),
            Err(_) => return engine::host_error("网络请求超时（30 秒）"),
        };
        let status = response.status().as_u16();
        let text = match response.text().await {
            Ok(text) => text,
            Err(err) => return engine::host_error(format!("读取响应失败: {err}")),
        };
        let truncated = if text.len() > MAX_HTTP_BODY_BYTES {
            text.chars().take(MAX_HTTP_BODY_BYTES / 2).collect::<String>() + "\n…（响应过长已截断）"
        } else {
            text
        };
        engine::host_ok(serde_json::json!({ "status": status, "body": truncated }))
    }

    async fn perform_call_tool(
        &self,
        state: &crate::AppState,
        memory_context: &crate::memory::models::MemoryTurnContext,
        parent_depth: u32,
        parent_stack: &[String],
        model_name: &str,
        arguments_json: &str,
    ) -> String {
        let next_depth = parent_depth + 1;
        if next_depth > crate::tools::dispatch::MAX_SCRIPT_CALL_DEPTH {
            return engine::host_error(format!(
                "脚本内部调用工具超过最大嵌套深度（{} 层）",
                crate::tools::dispatch::MAX_SCRIPT_CALL_DEPTH
            ));
        }
        let arguments: Value = match serde_json::from_str(arguments_json) {
            Ok(value) => value,
            Err(err) => return engine::host_error(format!("callTool 参数解析失败: {err}")),
        };
        let definition = match crate::tools::dispatch::resolve_tool_by_model_name(
            state,
            model_name,
        )
        .await
        {
            Some(definition) => definition,
            None => return engine::host_error(format!("未知工具: {model_name}")),
        };

        let next_ctx = crate::tools::dispatch::DispatchContext {
            state,
            memory_context,
            call_depth: next_depth,
            script_stack: parent_stack.to_vec(),
        };
        let mut temp_registry = crate::tools::ToolRegistry::new(vec![definition.clone()]);
        let result = Box::pin(crate::tools::dispatch::dispatch(
            &next_ctx,
            &mut temp_registry,
            &definition,
            arguments,
        ))
        .await;

        if result.is_error {
            engine::host_error(result.content)
        } else {
            engine::host_ok(Value::String(result.content))
        }
    }

    // ------------------------------------------------------------------
    // 面向前端的脚本管理接口（不向工具组装模块开放）
    // ------------------------------------------------------------------

    /// 从外部脚本文件导入：复制进受管目录并注册或覆盖一个 `script` 类型的工具集条目。
    ///
    /// - 只接受 `.js` 脚本；传入原始展示文件名 `display_name` 时优先用它判定后缀与显示名，
    ///   避免 Android 私有目录副本 `<uuid>-原名.js` 的 UUID 前缀污染名称和同名匹配。
    /// - 同名脚本（同 `source = "script"`）覆盖时复用原 `id` 与 `server_name`，保留启停与加载策略；
    ///   多余的历史同名重复条目会被一并清理。
    /// - 导入前先校验声明格式，坏脚本直接拒绝，旧文件与旧实例不受影响。
    /// - 返回 `(条目, 是否覆盖更新)`。
    pub fn import_script(
        &self,
        db: &crate::store::db::Database,
        source_path: &str,
        display_name: Option<&str>,
    ) -> AppResult<(PluginRow, bool)> {
        if !self.inner.platform.script_plugins_supported() {
            return Err(AppError::InvalidInput("脚本插件仅对移动端开放".into()));
        }
        let trimmed_path = source_path.trim();
        if trimmed_path.starts_with("content://") {
            return Err(AppError::InvalidInput(
                "未解析的 content:// 地址，请通过文件选择器选择脚本".into(),
            ));
        }

        let original_name = display_name.map(str::trim).filter(|name| !name.is_empty());
        let has_js_ext = match original_name {
            Some(name) => name.to_ascii_lowercase().ends_with(".js"),
            None => Path::new(trimmed_path)
                .extension()
                .and_then(|ext| ext.to_str())
                .map(|ext| ext.eq_ignore_ascii_case("js"))
                .unwrap_or(false),
        };
        if !has_js_ext {
            return Err(AppError::InvalidInput("请选择 .js 脚本文件".into()));
        }

        let source = std::fs::read_to_string(trimmed_path).map_err(|err| {
            AppError::InvalidInput(format!("读取脚本文件失败: {err}"))
        })?;
        // 导入前先校验声明格式，坏脚本直接拒绝入库（同名覆盖时也不破坏旧脚本）。
        engine::parse_declaration(&source)?;

        let raw_stem = match original_name {
            Some(name) => name[..name.len() - 3].to_string(),
            None => {
                let stem = Path::new(trimmed_path)
                    .file_stem()
                    .and_then(|s| s.to_str())
                    .unwrap_or("脚本插件");
                strip_copy_uuid_prefix(stem).to_string()
            }
        };
        let display_name = {
            let trimmed = raw_stem.trim();
            if trimmed.is_empty() {
                "脚本插件".to_string()
            } else {
                trimmed.to_string()
            }
        };

        let all_rows = db.with_conn(|conn| plugin_store::list_plugin_rows(conn))?;
        let mut same_name: Vec<PluginRow> = all_rows
            .iter()
            .filter(|row| row.source == "script" && row.name.trim() == display_name)
            .cloned()
            .collect();
        same_name.sort_by_key(|row| row.created_at);

        if let Some(primary) = same_name.first().cloned() {
            let target = self.script_path(&primary.id)?;
            // 先写临时文件再原子替换，避免写入中断损坏原脚本文件。
            let tmp_target = target.with_extension("js.tmp");
            if let Err(err) = std::fs::write(&tmp_target, &source)
                .and_then(|()| std::fs::rename(&tmp_target, &target))
            {
                let _ = std::fs::remove_file(&tmp_target);
                return Err(AppError::Internal(format!("保存脚本文件失败: {err}")));
            }

            let mut updated = primary;
            updated.name = display_name.clone();
            updated.updated_at = crate::session::now_millis();
            db.with_conn(|conn| plugin_store::update_plugin_row(conn, &updated))?;

            self.inner
                .declarations
                .lock()
                .unwrap_or_else(|e| e.into_inner())
                .remove(&updated.id);
            self.evict_instance(&updated.id);

            // 清理此前重复导入产生的多余同名脚本卡片。
            for dup in same_name.into_iter().skip(1) {
                self.evict_instance(&dup.id);
                self.inner
                    .declarations
                    .lock()
                    .unwrap_or_else(|e| e.into_inner())
                    .remove(&dup.id);
                if let Ok(dup_path) = self.script_path(&dup.id)
                    && dup_path.exists()
                {
                    let _ = std::fs::remove_file(dup_path);
                }
                if let Err(err) =
                    db.with_conn(|conn| plugin_store::delete_plugin_row(conn, &dup.id))
                {
                    tracing::warn!(script_id = %dup.id, error = %err, "清理重复同名脚本条目失败");
                }
            }
            return Ok((updated, true));
        }

        let taken: HashSet<String> = all_rows
            .iter()
            .filter_map(|row| row.server_name.clone())
            .collect();

        let id = loop {
            let candidate = format!("script-{}", uuid::Uuid::new_v4().simple());
            if !all_rows.iter().any(|row| row.id == candidate) {
                break candidate;
            }
        };
        let server_name = crate::mcp::config::derive_server_name_from_taken(
            &display_name,
            &id,
            &taken,
        );

        let target = self.script_path(&id)?;
        std::fs::write(&target, &source)
            .map_err(|err| AppError::Internal(format!("保存脚本文件失败: {err}")))?;

        let now = crate::session::now_millis();
        let row = PluginRow {
            id: id.clone(),
            name: display_name,
            description: String::new(),
            version: "1.0.0".into(),
            source: "script".into(),
            enabled: true,
            is_system: false,
            created_at: now,
            updated_at: now,
            server_name: Some(server_name),
            tool_loading: "eager".into(),
            tool_timeout_ms: None,
            startup_timeout_ms: None,
        };
        if let Err(err) = db.with_conn(|conn| plugin_store::insert_plugin_row(conn, &row)) {
            let _ = std::fs::remove_file(&target);
            return Err(err);
        }
        Ok((row, false))
    }

    /// 删除脚本插件：销毁常驻实例、删除受管文件与总表条目（仅限 `source='script'`）。
    pub fn delete_script(&self, db: &crate::store::db::Database, script_id: &str) -> AppResult<()> {
        let row = db
            .with_conn(|conn| plugin_store::find_plugin_row(conn, script_id))?
            .ok_or_else(|| AppError::NotFound(format!("脚本插件 {script_id} 不存在")))?;
        if row.source != "script" {
            return Err(AppError::InvalidInput("只能删除脚本插件类型的条目".into()));
        }
        self.remove_cached_instance(script_id);
        if let Ok(path) = self.script_path(script_id)
            && path.exists()
            && let Err(err) = std::fs::remove_file(&path)
        {
            tracing::warn!(script_id = %script_id, error = %err, "删除脚本文件失败");
        }
        db.with_conn(|conn| plugin_store::delete_plugin_row(conn, script_id))
    }

    /// 停用或删除脚本插件时销毁常驻实例（下次启用再懒加载）。
    pub fn evict_instance(&self, script_id: &str) {
        self.remove_cached_instance(script_id);
    }
}

fn is_safe_script_id(id: &str) -> bool {
    !id.is_empty()
        && id.chars().all(|c| c.is_ascii_alphanumeric() || c == '-' || c == '_')
}

/// 去掉 Android 私有目录附件副本文件名里的 `<uuid>-` 前缀（与 MainActivity 命名规则一致）。
fn strip_copy_uuid_prefix(stem: &str) -> &str {
    if stem.len() > 37 && stem.as_bytes().get(36) == Some(&b'-') {
        let uuid_part = &stem[..36];
        let groups: Vec<&str> = uuid_part.split('-').collect();
        let expected = [8_usize, 4, 4, 4, 12];
        if groups.len() == 5
            && groups.iter().zip(expected).all(|(group, len)| {
                group.len() == len && group.bytes().all(|b| b.is_ascii_hexdigit())
            })
        {
            return &stem[37..];
        }
    }
    stem
}

fn content_hash(content: &str) -> String {
    use sha2::{Digest, Sha256};
    hex::encode(Sha256::digest(content.as_bytes()))
}

#[cfg(test)]
mod tests;

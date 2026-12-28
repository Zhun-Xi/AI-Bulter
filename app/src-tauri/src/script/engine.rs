//! QuickJS 引擎封装：声明解析与有状态常驻实例。
//!
//! - 声明解析（只跑顶层声明，不触发 `onInit`）：同步在短生命周期上下文里做，供组装拉取工具清单；
//! - 常驻实例：懒创建的专用线程，内部持有长期 `AsyncContext`，脚本闭包/全局状态跨调用保持；
//! - 宿主能力（`http` / `callTool`）：JS 线程只把请求发回外层 `ScriptManager` 的调用任务，
//!   由外层在拥有 `&AppState` 的 tokio 任务里执行后回传，不跨线程持有 `&AppState`。

use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use rquickjs::promise::MaybePromise;
use rquickjs::{AsyncContext, AsyncRuntime, CatchResultExt, Function, Ctx};
use tokio::sync::{mpsc, oneshot};

use crate::error::{AppError, AppResult};

/// 每个脚本实例的内存上限（64 MiB）。
const MAX_MEMORY_BYTES: usize = 64 * 1024 * 1024;
/// JS 栈上限（512 KiB）。
const MAX_STACK_BYTES: usize = 512 * 1024;
/// 单次工具调用里 JS 字节码执行的最大 CPU/墙钟预算（只计 JS 执行，不计等待宿主网络期间）。
const JS_CALL_BUDGET: Duration = Duration::from_secs(30);

/// 脚本对外声明的一个工具规格。
#[derive(Debug, Clone, PartialEq)]
pub struct ScriptToolSpec {
    pub name: String,
    pub description: String,
    pub parameters: serde_json::Value,
}

/// 顶层声明提取结果：工具清单 + 工具集提示词文本。
#[derive(Debug, Clone, PartialEq)]
pub struct ScriptDeclaration {
    pub tools: Vec<ScriptToolSpec>,
    pub prompts: Vec<String>,
}

/// 外层调用任务代为执行的宿主请求。
pub enum HostRequestKind {
    Http(String),
    CallTool { model_name: String, arguments_json: String },
}

pub struct HostRequest {
    pub kind: HostRequestKind,
    pub reply: oneshot::Sender<String>,
}

/// JS 包装层：定义 `ab` 对象并把脚本声明的工具/提示词收集到内部数组。
const PRELUDE_JS: &str = r#"
(function () {
  const state = { tools: [], prompts: [], init: null, initialized: false };
  globalThis.__abState = state;

  function unwrap(resJson) {
    const parsed = JSON.parse(resJson);
    if (!parsed.ok) throw new Error(parsed.error || "宿主调用失败");
    return parsed.value;
  }

  globalThis.ab = {
    tool(spec) {
      if (!spec || typeof spec.name !== "string" || !spec.name.trim()) {
        throw new Error("ab.tool 必须提供非空 name");
      }
      if (typeof spec.run !== "function") {
        throw new Error("ab.tool(" + spec.name + ") 必须提供 run 函数");
      }
      state.tools.push({
        name: spec.name.trim(),
        description: String(spec.description || ""),
        parameters: (spec.parameters && typeof spec.parameters === "object")
          ? spec.parameters
          : { type: "object", properties: {} },
        run: spec.run,
      });
    },
    prompt(text) {
      if (typeof text === "string" && text.trim()) state.prompts.push(text.trim());
    },
    onInit(fn) {
      if (typeof fn !== "function") throw new Error("ab.onInit 必须传入函数");
      state.init = fn;
    },
    async http(request) {
      const raw = (typeof request === "string")
        ? { method: "GET", url: request }
        : (request || {});
      const res = await __nativeHttp(JSON.stringify({
        method: String(raw.method || "GET").toUpperCase(),
        url: String(raw.url || ""),
        headers: raw.headers || {},
        body: raw.body === undefined || raw.body === null
          ? null
          : (typeof raw.body === "string" ? raw.body : JSON.stringify(raw.body)),
      }));
      return unwrap(res);
    },
    async callTool(modelName, args) {
      const res = await __nativeCallTool(
        String(modelName),
        JSON.stringify(args === undefined ? {} : args),
      );
      return unwrap(res);
    },
  };

  globalThis.fetch = (url, init) => ab.http({
    method: (init && init.method) || "GET",
    url,
    headers: (init && init.headers) || {},
    body: init && init.body,
  });

  globalThis.__abInvoke = async (toolName, argsJson) => {
    if (!state.initialized) {
      state.initialized = true;
      if (state.init) await state.init();
    }
    const entry = state.tools.find((t) => t.name === toolName);
    if (!entry) throw new Error("脚本插件未声明工具: " + toolName);
    const out = await entry.run(JSON.parse(argsJson));
    if (typeof out === "string") return out;
    return JSON.stringify(out === undefined ? null : out);
  };
})();
"#;

/// 同步解析脚本顶层声明（不执行 `onInit`，因此可任意频繁调用拉取工具集）。
pub fn parse_declaration(source: &str) -> AppResult<ScriptDeclaration> {
    let runtime = rquickjs::Runtime::new()
        .map_err(|err| AppError::Internal(format!("创建 JS 运行时失败: {err}")))?;
    runtime.set_memory_limit(MAX_MEMORY_BYTES);
    runtime.set_max_stack_size(MAX_STACK_BYTES);

    let ctx = rquickjs::Context::full(&runtime)
        .map_err(|err| AppError::Internal(format!("创建 JS 上下文失败: {err}")))?;
    ctx.with(|ctx| {
        let _: () = ctx.eval(PRELUDE_JS).map_err(|err| {
            AppError::InvalidInput(format!("脚本初始化环境失败: {}", format_caught(ctx.clone(), err)))
        })?;
        // 声明期不提供网络与工具调用宿主能力（避免顶层副作用），意外调用时明确报错。
        let stub_http = Function::new(ctx.clone(), |_: String| {
            "{\"ok\":false,\"error\":\"顶层声明阶段不能执行网络请求，请放进工具函数里\"}".to_string()
        })
        .map_err(|err| AppError::Internal(err.to_string()))?;
        let stub_tool = Function::new(ctx.clone(), |_: String, _: String| {
            "{\"ok\":false,\"error\":\"顶层声明阶段不能调用工具，请放进工具函数里\"}".to_string()
        })
        .map_err(|err| AppError::Internal(err.to_string()))?;
        ctx.globals()
            .set("__nativeHttp", stub_http)
            .and_then(|_| ctx.globals().set("__nativeCallTool", stub_tool))
            .map_err(|err| AppError::Internal(err.to_string()))?;

        ctx.eval::<(), _>(source).map_err(|err| {
            AppError::InvalidInput(format!("脚本语法或声明错误: {}", format_caught(ctx.clone(), err)))
        })?;

        let summary: String = ctx
            .eval::<String, _>(
                r#"JSON.stringify({
                    tools: globalThis.__abState.tools.map(t => ({ name: t.name, description: t.description, parameters: t.parameters })),
                    prompts: globalThis.__abState.prompts,
                })"#,
            )
            .map_err(|err| AppError::InvalidInput(format!("读取脚本声明失败: {}", format_caught(ctx.clone(), err))))?;
        parse_summary(&summary)
    })
}

fn parse_summary(summary: &str) -> AppResult<ScriptDeclaration> {
    let value: serde_json::Value = serde_json::from_str(summary)
        .map_err(|err| AppError::Internal(format!("脚本声明格式错误: {err}")))?;
    let mut tools = Vec::new();
    if let Some(items) = value.get("tools").and_then(|v| v.as_array()) {
        for item in items {
            let name = item.get("name").and_then(|v| v.as_str()).unwrap_or_default().to_string();
            if name.is_empty() {
                continue;
            }
            if tools.iter().any(|existing: &ScriptToolSpec| existing.name == name) {
                return Err(AppError::InvalidInput(format!(
                    "脚本重复声明同名工具: {name}"
                )));
            }
            tools.push(ScriptToolSpec {
                name,
                description: item
                    .get("description")
                    .and_then(|v| v.as_str())
                    .unwrap_or_default()
                    .to_string(),
                parameters: item.get("parameters").cloned().unwrap_or_else(|| {
                    serde_json::json!({ "type": "object", "properties": {} })
                }),
            });
        }
    }
    let prompts = value
        .get("prompts")
        .and_then(|v| v.as_array())
        .map(|arr| {
            arr.iter()
                .filter_map(|v| v.as_str())
                .map(str::to_string)
                .collect()
        })
        .unwrap_or_default();
    Ok(ScriptDeclaration { tools, prompts })
}

fn format_caught(ctx: Ctx<'_>, error: rquickjs::Error) -> String {
    CtxErrorDisplay::format(ctx, error)
}

struct CtxErrorDisplay;
impl CtxErrorDisplay {
    fn format(ctx: Ctx<'_>, error: rquickjs::Error) -> String {
        let caught = rquickjs::CaughtError::from_error(&ctx, error);
        caught.to_string()
    }
}

static LIVE_INSTANCES: std::sync::atomic::AtomicUsize = std::sync::atomic::AtomicUsize::new(0);

/// 当前存活的脚本常驻实例总数（供诊断与测试断言懒加载）。
pub fn live_instance_count() -> usize {
    LIVE_INSTANCES.load(Ordering::SeqCst)
}

/// 有状态常驻脚本实例句柄：通过 channel 向专用线程投递调用请求。
pub struct ScriptInstance {
    command_tx: std::sync::mpsc::Sender<InstanceCommand>,
    closed: Arc<AtomicBool>,
}

enum InstanceCommand {
    Call {
        tool_name: String,
        arguments_json: String,
        host_tx: mpsc::UnboundedSender<HostRequest>,
        reply: oneshot::Sender<Result<String, String>>,
    },
    Shutdown,
}

impl ScriptInstance {
    /// 启动一个新的常驻实例（在专用线程内加载脚本定义，并在首次调用前执行 `onInit`）。
    pub fn spawn(source: String) -> AppResult<Arc<Self>> {
        let (command_tx, command_rx) = std::sync::mpsc::channel::<InstanceCommand>();
        let (ready_tx, ready_rx) = std::sync::mpsc::channel::<Result<(), String>>();
        let closed = Arc::new(AtomicBool::new(false));
        let closed_for_thread = Arc::clone(&closed);
        LIVE_INSTANCES.fetch_add(1, Ordering::SeqCst);

        std::thread::Builder::new()
            .name("ai-bulter-script-instance".into())
            .spawn(move || {
                let _guard = LiveInstanceGuard;
                run_instance_thread(source, command_rx, ready_tx, closed_for_thread);
            })
            .map_err(|err| AppError::Internal(format!("启动脚本线程失败: {err}")))?;

        match ready_rx.recv() {
            Ok(Ok(())) => Ok(Arc::new(Self {
                command_tx,
                closed,
            })),
            Ok(Err(message)) => Err(AppError::InvalidInput(message)),
            Err(_) => Err(AppError::Internal("脚本线程启动失败".into())),
        }
    }

    /// 在常驻实例里调用某个工具；等待期间由调用方处理 `host_rx` 里的宿主请求。
    pub async fn invoke(
        &self,
        tool_name: &str,
        arguments_json: &str,
        host_tx: mpsc::UnboundedSender<HostRequest>,
    ) -> Result<oneshot::Receiver<Result<String, String>>, String> {
        let (reply_tx, reply_rx) = oneshot::channel();
        self.command_tx
            .send(InstanceCommand::Call {
                tool_name: tool_name.to_string(),
                arguments_json: arguments_json.to_string(),
                host_tx,
                reply: reply_tx,
            })
            .map_err(|_| "脚本实例已停止".to_string())?;
        Ok(reply_rx)
    }

    pub fn is_closed(&self) -> bool {
        self.closed.load(Ordering::SeqCst)
    }

    pub fn shutdown(&self) {
        self.closed.store(true, Ordering::SeqCst);
        let _ = self.command_tx.send(InstanceCommand::Shutdown);
    }
}

struct LiveInstanceGuard;
impl Drop for LiveInstanceGuard {
    fn drop(&mut self) {
        LIVE_INSTANCES.fetch_sub(1, std::sync::atomic::Ordering::SeqCst);
    }
}

fn run_instance_thread(
    source: String,
    command_rx: std::sync::mpsc::Receiver<InstanceCommand>,
    ready_tx: std::sync::mpsc::Sender<Result<(), String>>,
    closed: Arc<AtomicBool>,
) {
    let tokio_rt = match tokio::runtime::Builder::new_current_thread().build() {
        Ok(rt) => rt,
        Err(err) => {
            let _ = ready_tx.send(Err(format!("初始化脚本运行环境失败: {err}")));
            return;
        }
    };

    let deadline: Arc<Mutex<Option<Instant>>> = Arc::new(Mutex::new(None));
    let pair = tokio_rt.block_on(setup_async_context(source, deadline.clone()));
    let (runtime, context) = match pair {
        Ok(pair) => pair,
        Err(message) => {
            let _ = ready_tx.send(Err(message));
            return;
        }
    };
    let _ = ready_tx.send(Ok(()));
    drop(ready_tx);

    while let Ok(command) = command_rx.recv() {
        match command {
            InstanceCommand::Shutdown => break,
            InstanceCommand::Call {
                tool_name,
                arguments_json,
                host_tx,
                reply,
            } => {
                if closed.load(Ordering::SeqCst) {
                    let _ = reply.send(Err("脚本实例已停止".into()));
                    break;
                }
                let result = tokio_rt.block_on(execute_in_context(
                    &context,
                    &deadline,
                    &tool_name,
                    &arguments_json,
                    host_tx,
                ));
                let _ = reply.send(result);
            }
        }
    }
    drop((context, runtime));
}

async fn setup_async_context(
    source: String,
    deadline: Arc<Mutex<Option<Instant>>>,
) -> Result<(AsyncRuntime, AsyncContext), String> {
    let runtime = AsyncRuntime::new().map_err(|err| format!("创建 JS 运行时失败: {err}"))?;
    runtime.set_memory_limit(MAX_MEMORY_BYTES).await;
    runtime.set_max_stack_size(MAX_STACK_BYTES).await;
    runtime
        .set_interrupt_handler(Some(Box::new(move || {
            let guard = deadline.lock().unwrap_or_else(|e| e.into_inner());
            guard.map_or(false, |until| Instant::now() > until)
        })))
        .await;

    let context = AsyncContext::full(&runtime)
        .await
        .map_err(|err| format!("创建 JS 上下文失败: {err}"))?;
    let (tx, _rx) = mpsc::unbounded_channel::<HostRequest>();

    context
        .async_with(async move |ctx| {
            install_host_functions(&ctx, tx).map_err(|err| err.to_string())?;
            ctx.eval::<(), _>(PRELUDE_JS)
                .catch(&ctx)
                .map_err(|err| format!("脚本环境初始化失败: {err}"))?;
            ctx.eval::<(), _>(source)
                .catch(&ctx)
                .map_err(|err| format!("脚本加载失败: {err}"))?;
            Ok::<(), String>(())
        })
        .await
        .map_err(|err| format!("脚本加载任务异常: {err}"))??;

    Ok((runtime, context))
}

async fn execute_in_context(
    context: &AsyncContext,
    deadline: &Arc<Mutex<Option<Instant>>>,
    tool_name: &str,
    arguments_json: &str,
    host_tx: mpsc::UnboundedSender<HostRequest>,
) -> Result<String, String> {
    // 每次调用重置 JS 执行预算截止时间。
    *deadline.lock().unwrap_or_else(|e| e.into_inner()) =
        Some(Instant::now() + JS_CALL_BUDGET);

    let tool_name = tool_name.to_string();
    let arguments_json = arguments_json.to_string();
    let result = context
        .async_with(async move |ctx| {
            // 宿主请求通道绑定到本次调用，避免串用上一次调用的通道。
            install_host_functions(&ctx, host_tx)
                .map_err(|err| format!("更新宿主函数失败: {err}"))?;
            let invoke: Function = ctx
                .globals()
                .get("__abInvoke")
                .map_err(|err| format!("读取 __abInvoke 失败: {err}"))?;
            let promise: MaybePromise = invoke
                .call((tool_name.as_str(), arguments_json.as_str()))
                .map_err(|err| format!("调用脚本函数失败: {}", CtxErrorDisplay::format(ctx.clone(), err)))?;
            let out: String = promise
                .into_future::<String>()
                .await
                .catch(&ctx)
                .map_err(|err| err.to_string())?;
            Ok::<String, String>(out)
        })
        .await
        .map_err(|err| format!("脚本执行中断（可能死循环或超时）: {err}"))?;

    // 恢复无限等待宿主请求状态（本函数已 await 完）。
    *deadline.lock().unwrap_or_else(|e| e.into_inner()) = None;
    result
}

fn install_host_functions<'js>(
    ctx: &Ctx<'js>,
    host_tx: mpsc::UnboundedSender<HostRequest>,
) -> rquickjs::Result<()> {
    let http_tx = host_tx.clone();
    let http_fn = Function::new(
        ctx.clone(),
        rquickjs::prelude::Async(move |req_json: String| {
            let http_tx = http_tx.clone();
            async move {
                post_host_request(&http_tx, HostRequestKind::Http(req_json)).await
            }
        }),
    )?;
    ctx.globals().set("__nativeHttp", http_fn)?;

    let call_fn = Function::new(
        ctx.clone(),
        rquickjs::prelude::Async(move |model_name: String, args_json: String| {
            let host_tx = host_tx.clone();
            async move {
                post_host_request(
                    &host_tx,
                    HostRequestKind::CallTool {
                        model_name,
                        arguments_json: args_json,
                    },
                )
                .await
            }
        }),
    )?;
    ctx.globals().set("__nativeCallTool", call_fn)?;
    Ok(())
}

async fn post_host_request(
    host_tx: &mpsc::UnboundedSender<HostRequest>,
    kind: HostRequestKind,
) -> String {
    let (reply_tx, reply_rx) = oneshot::channel();
    let request = HostRequest {
        kind,
        reply: reply_tx,
    };
    if host_tx.send(request).is_err() {
        return host_error("宿主调用通道已关闭");
    }
    match reply_rx.await {
        Ok(payload) => payload,
        Err(_) => host_error("宿主调用未返回结果"),
    }
}

pub fn host_ok(value: serde_json::Value) -> String {
    serde_json::json!({ "ok": true, "value": value }).to_string()
}

pub fn host_error(message: impl Into<String>) -> String {
    serde_json::json!({ "ok": false, "error": message.into() }).to_string()
}

import { generateId } from "@/shared/lib/id";
import { isMobilePlatform } from "@/shared/lib/platform";
import type {
  McpPluginInput,
  McpToolInfo,
  McpTransport,
  PluginCapabilityTag,
  PluginTestResult,
  PluginView,
} from "@/types/domain";
import {
  BUILTIN_ECHO_SERVER_ID,
  BUILTIN_MEMORY_SERVER_ID,
  BUILTIN_SCHEDULE_SERVER_ID,
  BUILTIN_UI_PLUGIN_ID,
  createMockError,
  findBuiltinPluginManifest,
  loadMockDatabase,
  readOptionalString,
  readString,
  saveMockDatabaseNow,
} from "./mock_state";
import type { MockArgs, MockHandler, MockPluginRecord } from "./mock_state";

const PREVIEW_TEST_MESSAGE = "浏览器预览：模拟连接成功";

const BUILTIN_TOOLS: Record<string, McpToolInfo[]> = {
  [BUILTIN_SCHEDULE_SERVER_ID]: [
    { name: "search_schedules", description: "按关键词检索日程" },
    { name: "list_schedule_occurrences", description: "展开指定时间窗口内的日程" },
    { name: "add_schedule", description: "新增待办、提醒或事件" },
    { name: "update_schedule", description: "更新日程" },
    { name: "delete_schedule", description: "删除日程（需逐次审批）" },
    { name: "set_schedule_status", description: "切换待办完成状态" },
  ],
  [BUILTIN_MEMORY_SERVER_ID]: [
    { name: "search_memory", description: "检索长期记忆" },
    { name: "list_memories", description: "列出记忆条目" },
    { name: "search_evidence", description: "检索记忆原始依据" },
    { name: "add_memory", description: "新增记忆" },
    { name: "update_memory", description: "更新记忆" },
    { name: "delete_memory", description: "删除记忆（需逐次审批）" },
  ],
  [BUILTIN_ECHO_SERVER_ID]: [
    { name: "echo", description: "原样返回 text，用于联调工具调用链路" },
  ],
  [BUILTIN_UI_PLUGIN_ID]: [
    { name: "show_cards", description: "在对话中展示功能卡片" },
    { name: "send_message_to_user", description: "向用户发送一条主动消息" },
  ],
  "builtin-time": [
    {
      name: "get_current_time",
      description: "查询当前的本地日期与时间（精确到秒，含星期与时区偏移）",
    },
  ],
  "builtin-tool_search": [
    {
      name: "tool_search",
      description: "检索按需工具并加载其完整参数定义",
    },
  ],
};

export function toPluginView(record: MockPluginRecord): PluginView {
  const manifest =
    record.source === "builtin" ? findBuiltinPluginManifest(record.id) : undefined;
  const is_script = record.source === "script";
  const capabilities: PluginCapabilityTag[] = manifest
    ? [...manifest.capabilities]
    : is_script
      ? ["tools"]
      : ["mcpServer", "tools"];
  const tool_count = record.enabled ? (manifest ? manifest.toolCount : is_script ? 2 : 1) : 0;
  const proactive_service_count = record.enabled
    ? (manifest?.proactiveServiceCount ?? 0)
    : 0;
  const data_providers = record.enabled ? [...(manifest?.dataProviders ?? [])] : [];
  const builtin_provider = manifest?.builtinProvider ?? null;
  const mcp_transport: McpTransport | null =
    record.source === "mcp" ? record.mcpTransport : null;
  return {
    id: record.id,
    name: manifest ? manifest.name : record.name,
    description: manifest ? manifest.description : record.description,
    version: manifest ? manifest.version : record.version,
    source: record.source,
    enabled: record.enabled,
    isSystem: record.isSystem,
    capabilities,
    builtinProvider: builtin_provider,
    mcpTransport: mcp_transport,
    toolCount: tool_count,
    proactiveServiceCount: proactive_service_count,
    dataProviders: data_providers,
    serverName: record.serverName,
    toolLoading: record.toolLoading,
    toolTimeoutMs: record.toolTimeoutMs,
    startupTimeoutMs: record.startupTimeoutMs,
    createdAt: record.createdAt,
    updatedAt: record.updatedAt,
  };
}

/** 与后端 `derive_server_name` 一致：外部 MCP 的稳定工具命名空间。 */
function deriveServerName(
  display_name: string,
  server_id: string,
  plugins: MockPluginRecord[],
  existing_id: string | undefined,
): string {
  const sanitized = display_name.trim().toLowerCase().replace(/[^a-z0-9_-]/g, "_");
  const fallback_id = server_id.replace(/-/g, "").slice(0, 8);
  const base =
    /^[_-]*$/.test(sanitized) || sanitized === ""
      ? `server-${fallback_id}`
      : sanitized;
  const trimmed = base.slice(0, 32);
  const taken = new Set(
    plugins
      .filter((plugin) => plugin.id !== existing_id && plugin.mcpTransport !== null)
      .map((plugin) => plugin.serverName ?? plugin.id),
  );
  if (!taken.has(trimmed)) {
    return trimmed;
  }
  let index = 2;
  while (true) {
    const suffix = `-${index}`;
    const candidate = `${trimmed.slice(0, 32 - suffix.length)}${suffix}`;
    if (!taken.has(candidate)) {
      return candidate;
    }
    index += 1;
  }
}

function listPlugins(): PluginView[] {
  return loadMockDatabase().plugins.map(toPluginView);
}

function findPluginRecord(plugin_id: string): MockPluginRecord {
  const record = loadMockDatabase().plugins.find((plugin) => plugin.id === plugin_id);
  if (!record) {
    throw createMockError("notFound", `插件 ${plugin_id} 不存在`);
  }
  return record;
}

function parseInput(args: MockArgs): McpPluginInput {
  const value = args.input;
  if (!value || typeof value !== "object") {
    throw createMockError("invalidInput", "缺少 MCP 插件参数");
  }
  return value as McpPluginInput;
}

/** 与后端 `validate_transport` 一致：外部 MCP 仅支持 stdio / http。 */
function validateExternalTransport(transport: McpTransport | null | undefined): McpTransport {
  if (!transport || typeof transport !== "object") {
    throw createMockError("invalidInput", "缺少传输配置");
  }
  if (transport.kind === "stdio") {
    if (isMobilePlatform()) {
      throw createMockError(
        "invalidInput",
        "移动端不支持 stdio 本地 MCP（无法启动通用子进程），请改用 HTTP MCP 服务器",
      );
    }
    if (!transport.command.trim()) {
      throw createMockError("invalidInput", "stdio 传输的启动命令不能为空");
    }
    const cwd = transport.cwd?.trim() || null;
    return {
      kind: "stdio",
      command: transport.command.trim(),
      args: Array.isArray(transport.args) ? transport.args : [],
      env: Array.isArray(transport.env) ? transport.env : [],
      cwd,
    };
  }
  if (transport.kind === "http") {
    const url = transport.url.trim();
    if (!url.startsWith("http://") && !url.startsWith("https://")) {
      throw createMockError("invalidInput", "HTTP 传输的地址必须以 http:// 或 https:// 开头");
    }
    return {
      kind: "http",
      url,
      headers: Array.isArray(transport.headers) ? transport.headers : [],
    };
  }
  throw createMockError("invalidInput", "外部 MCP 插件仅支持 stdio 或 http 传输");
}

export function saveMcpPlugin(input: McpPluginInput): PluginView {
  const database = loadMockDatabase();
  const requested_id = input.id?.trim() || null;
  const existing = requested_id
    ? database.plugins.find((plugin) => plugin.id === requested_id)
    : undefined;
  if (requested_id && !existing) {
    throw createMockError("notFound", `插件 ${requested_id} 不存在`);
  }
  if (existing?.source === "builtin") {
    throw createMockError("invalidInput", "内置插件不允许通过 MCP 接口修改");
  }

  const name = (input.name ?? "").trim();
  if (!name) {
    throw createMockError("invalidInput", "插件名称不能为空");
  }
  const transport = validateExternalTransport(input.transport);
  if (
    input.toolLoading !== undefined &&
    input.toolLoading !== null &&
    input.toolLoading !== "eager" &&
    input.toolLoading !== "on-demand"
  ) {
    throw createMockError("invalidInput", "工具加载策略必须为 eager 或 on-demand");
  }
  for (const [label, value] of [
    ["工具调用超时", input.toolTimeoutMs],
    ["启动超时", input.startupTimeoutMs],
  ] as const) {
    if (typeof value === "number" && value <= 0) {
      throw createMockError("invalidInput", `${label}必须为正整数毫秒`);
    }
  }
  const duplicated = database.plugins.some(
    (plugin) => plugin.id !== existing?.id && plugin.name.trim() === name,
  );
  if (duplicated) {
    throw createMockError("invalidInput", `插件名称「${name}」已存在`);
  }

  const now = Date.now();
  const id = existing?.id ?? generateId();
  const record: MockPluginRecord = {
    id,
    name,
    description: existing?.description ?? "",
    version: existing?.version ?? "1.0.0",
    source: "mcp",
    enabled: input.enabled ?? existing?.enabled ?? false,
    isSystem: false,
    mcpTransport: transport,
    serverName: existing
      ? existing.serverName
      : deriveServerName(name, id, database.plugins, undefined),
    toolLoading: input.toolLoading ?? existing?.toolLoading ?? "eager",
    // 与后端 save_mcp_plugin 一致：超时按全量快照保存，null 表示清空恢复默认。
    toolTimeoutMs: input.toolTimeoutMs ?? null,
    startupTimeoutMs: input.startupTimeoutMs ?? null,
    createdAt: existing?.createdAt ?? now,
    updatedAt: now,
  };
  const index = database.plugins.findIndex((plugin) => plugin.id === record.id);
  if (index >= 0) {
    database.plugins[index] = record;
  } else {
    database.plugins.push(record);
  }
  saveMockDatabaseNow();
  return toPluginView(record);
}

export function deleteScriptPlugin(script_id: string): void {
  const database = loadMockDatabase();
  const plugin = database.plugins.find((item) => item.id === script_id);
  if (!plugin) {
    throw createMockError("notFound", `脚本插件 ${script_id} 不存在`);
  }
  if (plugin.source !== "script") {
    throw createMockError("invalidInput", "只能删除脚本插件");
  }
  database.plugins = database.plugins.filter((item) => item.id !== script_id);
  saveMockDatabaseNow();
}

function importScriptPlugin(source_path: string, display_name?: string): PluginView {
  if (!source_path.trim()) {
    throw createMockError("invalidInput", "缺少脚本文件路径");
  }
  const database = loadMockDatabase();
  const raw_name = (display_name ?? "").trim() || (source_path.split(/[\\/]/).pop() || "script.js");
  if (!raw_name.toLowerCase().endsWith(".js")) {
    throw createMockError("invalidInput", "请选择 .js 脚本文件");
  }
  const name = raw_name.slice(0, -3);
  const existing_scripts = database.plugins
    .filter((item) => item.source === "script" && item.name.trim() === name)
    .sort((left, right) => left.createdAt - right.createdAt);
  const now = Date.now();

  if (existing_scripts.length > 0) {
    const [primary, ...duplicates] = existing_scripts;
    const updated: MockPluginRecord = { ...primary, name, updatedAt: now };
    const dup_ids = new Set(duplicates.map((item) => item.id));
    database.plugins = database.plugins
      .filter((item) => !dup_ids.has(item.id))
      .map((item) => (item.id === primary.id ? updated : item));
    saveMockDatabaseNow();
    return toPluginView(updated);
  }

  const id = `script-${generateId()}`;
  const record: MockPluginRecord = {
    id,
    name,
    description: "脚本插件（浏览器预览模拟）",
    version: "1.0.0",
    source: "script",
    enabled: true,
    isSystem: false,
    mcpTransport: null,
    serverName: deriveServerName(name, id, database.plugins, undefined),
    toolLoading: "eager",
    toolTimeoutMs: null,
    startupTimeoutMs: null,
    createdAt: now,
    updatedAt: now,
  };
  database.plugins.push(record);
  saveMockDatabaseNow();
  return toPluginView(record);
}

export function deletePlugin(plugin_id: string): void {
  const database = loadMockDatabase();
  const plugin = database.plugins.find((item) => item.id === plugin_id);
  if (!plugin) {
    throw createMockError("notFound", `插件 ${plugin_id} 不存在`);
  }
  if (plugin.source === "script") {
    deleteScriptPlugin(plugin_id);
    return;
  }
  if (plugin.source === "builtin") {
    throw createMockError("invalidInput", "内置插件不允许删除");
  }
  database.plugins = database.plugins.filter((item) => item.id !== plugin_id);
  saveMockDatabaseNow();
}

export function setPluginEnabled(plugin_id: string, enabled: boolean): PluginView {
  const database = loadMockDatabase();
  const plugin = database.plugins.find((item) => item.id === plugin_id);
  if (!plugin) {
    throw createMockError("notFound", `插件 ${plugin_id} 不存在`);
  }
  if (plugin.isSystem && !enabled) {
    throw createMockError("invalidInput", "系统插件不允许禁用（聊天流程必需）");
  }
  const updated: MockPluginRecord = {
    ...plugin,
    enabled: plugin.isSystem ? true : enabled,
    updatedAt: Date.now(),
  };
  database.plugins = database.plugins.map((item) =>
    item.id === plugin_id ? updated : item,
  );
  saveMockDatabaseNow();
  return toPluginView(updated);
}

export function updateToolsetLoading(
  plugin_id: string,
  tool_loading: unknown,
): PluginView {
  if (tool_loading !== "eager" && tool_loading !== "on-demand") {
    throw createMockError("invalidInput", "工具加载策略必须为 eager 或 on-demand");
  }
  const database = loadMockDatabase();
  const plugin = database.plugins.find((item) => item.id === plugin_id);
  if (!plugin) {
    throw createMockError("notFound", `插件 ${plugin_id} 不存在`);
  }
  if ((plugin.source !== "mcp" && plugin.source !== "script") || plugin.isSystem) {
    throw createMockError(
      "invalidInput",
      "仅外部 MCP 或脚本工具集支持修改加载策略",
    );
  }
  const updated: MockPluginRecord = {
    ...plugin,
    toolLoading: tool_loading,
    updatedAt: Date.now(),
  };
  database.plugins = database.plugins.map((item) =>
    item.id === plugin_id ? updated : item,
  );
  saveMockDatabaseNow();
  return toPluginView(updated);
}

export async function testPlugin(plugin_id: string): Promise<PluginTestResult> {
  const plugin = findPluginRecord(plugin_id);
  const started_at = Date.now();
  if (plugin.source === "mcp") {
    await new Promise((resolve) => {
      window.setTimeout(resolve, 150);
    });
  }
  const tools: McpToolInfo[] =
    plugin.source === "builtin"
      ? (BUILTIN_TOOLS[plugin.id] ?? [])
      : plugin.source === "script"
      ? [
          { name: "script_demo_a", description: "脚本插件模拟工具 A" },
          { name: "script_demo_b", description: "脚本插件模拟工具 B" },
        ]
      : [
          {
            name: "echo",
            description: "浏览器预览为模拟连接，真实工具列表需在桌面端获取。",
          },
        ];
  const latency_ms = plugin.source === "builtin" ? 0 : Date.now() - started_at;
  const message =
    plugin.source === "builtin"
      ? `插件可用，共 ${tools.length} 个工具`
      : `${PREVIEW_TEST_MESSAGE}，共 ${tools.length} 个工具`;
  return {
    ok: true,
    message,
    latencyMs: latency_ms,
    tools,
  };
}

export const plugin_command_handlers: Record<string, MockHandler> = {
  list_plugins: () => listPlugins(),
  set_plugin_enabled: (args) =>
    setPluginEnabled(readString(args, "pluginId"), Boolean(args.enabled)),
  save_mcp_plugin: (args) => saveMcpPlugin(parseInput(args)),
  delete_plugin: (args) => {
    deletePlugin(readString(args, "pluginId"));
    return undefined;
  },
  update_toolset_loading: (args) =>
    updateToolsetLoading(readString(args, "pluginId"), args.toolLoading),
  test_plugin: (args) => testPlugin(readString(args, "pluginId")),
  import_script_plugin: (args) =>
    importScriptPlugin(
      readString(args, "sourcePath"),
      readOptionalString(args, "displayName"),
    ),
  delete_script_plugin: (args) => {
    deleteScriptPlugin(readString(args, "scriptId"));
    return undefined;
  },
  list_script_plugins: () =>
    listPlugins().filter((plugin) => plugin.source === "script"),
};

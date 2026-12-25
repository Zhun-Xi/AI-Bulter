import type {
  McpServerInput,
  McpServerTestResult,
  McpServerView,
  McpTransport,
  PluginView,
} from "@/types/domain";
import {
  createMockError,
  findBuiltinPluginManifest,
  loadMockDatabase,
  readString,
} from "./mock_state";
import type { MockArgs, MockHandler, MockPluginRecord } from "./mock_state";
import {
  deletePlugin,
  saveMcpPlugin,
  setPluginEnabled,
  testPlugin,
  toPluginView,
} from "./plugin_mock";

/**
 * 旧 MCP 命令的薄兼容层：底层统一读写 plugins 状态，
 * 不再维护第二套 mcp_servers 存储。
 */
function legacyToolFields(view: PluginView): Pick<
  McpServerView,
  "serverName" | "toolLoading" | "toolTimeoutMs" | "startupTimeoutMs"
> {
  // 兼容层：插件状态不保存加载策略与超时，按默认值回填；外部插件短名回退到 id。
  return {
    serverName: view.source === "mcp" ? view.id : null,
    toolLoading: "eager",
    toolTimeoutMs: null,
    startupTimeoutMs: null,
  };
}

function toMcpServerView(record: MockPluginRecord): McpServerView {
  const view: PluginView = toPluginView(record);
  const transport: McpTransport =
    view.source === "builtin"
      ? { kind: "builtin", provider: view.builtinProvider ?? "" }
      : (view.mcpTransport ?? { kind: "stdio", command: "", args: [], env: [] });
  return {
    id: view.id,
    name: view.name,
    transport,
    enabled: view.enabled,
    isBuiltin: view.source === "builtin",
    createdAt: view.createdAt,
    updatedAt: view.updatedAt,
    ...legacyToolFields(view),
  };
}

function listMcpServers(): McpServerView[] {
  return loadMockDatabase()
    .plugins.filter(
      (plugin) =>
        plugin.source === "mcp" ||
        Boolean(findBuiltinPluginManifest(plugin.id)?.builtinProvider),
    )
    .map(toMcpServerView);
}

function parseInput(args: MockArgs): McpServerInput {
  const value = args.input;
  if (!value || typeof value !== "object") {
    throw createMockError("invalidInput", "缺少 MCP 服务器参数");
  }
  return value as McpServerInput;
}

function isSameTransport(left: McpTransport, right: McpTransport): boolean {
  if (left.kind !== right.kind) {
    return false;
  }
  if (left.kind === "builtin" && right.kind === "builtin") {
    return left.provider === right.provider;
  }
  if (left.kind === "stdio" && right.kind === "stdio") {
    return (
      left.command === right.command &&
      left.args.length === right.args.length &&
      left.args.every((value, index) => value === right.args[index]) &&
      left.env.length === right.env.length &&
      left.env.every(
        (entry, index) =>
          entry.name === right.env[index].name && entry.value === right.env[index].value,
      )
    );
  }
  if (left.kind === "http" && right.kind === "http") {
    return (
      left.url === right.url &&
      left.headers.length === right.headers.length &&
      left.headers.every(
        (entry, index) =>
          entry.name === right.headers[index].name &&
          entry.value === right.headers[index].value,
      )
    );
  }
  return false;
}

function saveMcpServer(input: McpServerInput): McpServerView {
  const database = loadMockDatabase();
  const requested_id = input.id?.trim() || null;
  const existing = requested_id
    ? database.plugins.find((plugin) => plugin.id === requested_id)
    : undefined;
  if (requested_id && !existing) {
    throw createMockError("notFound", `MCP 服务器 ${requested_id} 不存在`);
  }
  if (existing?.source === "builtin") {
    const manifest = findBuiltinPluginManifest(existing.id);
    const name = (input.name ?? "").trim();
    if (name !== existing.name) {
      throw createMockError("invalidInput", "内置 MCP 服务器不允许修改名称");
    }
    const expected_transport: McpTransport = {
      kind: "builtin",
      provider: manifest?.builtinProvider ?? "",
    };
    if (!isSameTransport(expected_transport, input.transport)) {
      throw createMockError("invalidInput", "内置 MCP 服务器不允许修改传输方式");
    }
    const updated =
      typeof input.enabled === "boolean"
        ? setPluginEnabled(existing.id, input.enabled)
        : toPluginView(existing);
    return {
      id: updated.id,
      name: updated.name,
      transport: expected_transport,
      enabled: updated.enabled,
      isBuiltin: true,
      createdAt: updated.createdAt,
      updatedAt: updated.updatedAt,
      ...legacyToolFields(updated),
    };
  }
  if (input.transport.kind === "builtin") {
    throw createMockError("invalidInput", "内置 MCP 服务器不允许新增");
  }
  const view = saveMcpPlugin({
    id: input.id ?? null,
    name: input.name,
    transport: input.transport,
    enabled: input.enabled ?? null,
  });
  return {
    id: view.id,
    name: view.name,
    transport: view.mcpTransport ?? input.transport,
    enabled: view.enabled,
    isBuiltin: false,
    createdAt: view.createdAt,
    updatedAt: view.updatedAt,
    serverName: view.id,
    toolLoading: input.toolLoading ?? "eager",
    toolTimeoutMs: input.toolTimeoutMs ?? null,
    startupTimeoutMs: input.startupTimeoutMs ?? null,
  };
}

function setMcpServerEnabled(server_id: string, enabled: boolean): McpServerView {
  const view = setPluginEnabled(server_id, enabled);
  return {
    id: view.id,
    name: view.name,
    transport:
      view.source === "builtin"
        ? { kind: "builtin", provider: view.builtinProvider ?? "" }
        : (view.mcpTransport ?? { kind: "stdio", command: "", args: [], env: [] }),
    enabled: view.enabled,
    isBuiltin: view.source === "builtin",
    createdAt: view.createdAt,
    updatedAt: view.updatedAt,
    ...legacyToolFields(view),
  };
}

async function testMcpServer(server_id: string): Promise<McpServerTestResult> {
  return testPlugin(server_id);
}

export const mcp_command_handlers: Record<string, MockHandler> = {
  list_mcp_servers: () => listMcpServers(),
  save_mcp_server: (args) => saveMcpServer(parseInput(args)),
  delete_mcp_server: (args) => {
    const server_id = readString(args, "serverId");
    const plugin = loadMockDatabase().plugins.find((item) => item.id === server_id);
    if (!plugin) {
      throw createMockError("notFound", `MCP 服务器 ${server_id} 不存在`);
    }
    if (plugin.source === "builtin") {
      throw createMockError("invalidInput", "内置 MCP 服务器不允许删除");
    }
    deletePlugin(server_id);
    return undefined;
  },
  set_mcp_server_enabled: (args) =>
    setMcpServerEnabled(readString(args, "serverId"), Boolean(args.enabled)),
  test_mcp_server: (args) => testMcpServer(readString(args, "serverId")),
};

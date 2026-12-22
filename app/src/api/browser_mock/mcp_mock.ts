import { generateId } from "@/shared/lib/id";
import type {
  McpServerInput,
  McpServerTestResult,
  McpServerView,
  McpToolInfo,
  McpTransport,
} from "@/types/domain";
import {
  createMockError,
  loadMockDatabase,
  readString,
  saveMockDatabaseNow,
} from "./mock_state";
import type { MockArgs, MockHandler } from "./mock_state";

const PREVIEW_TEST_MESSAGE = "浏览器预览：模拟连接成功";

function parseInput(args: MockArgs): McpServerInput {
  const value = args.input;
  if (!value || typeof value !== "object") {
    throw createMockError("invalidInput", "缺少 MCP 服务器参数");
  }
  return value as McpServerInput;
}

function listMcpServers(): McpServerView[] {
  return loadMockDatabase().mcp_servers.map((server) => ({ ...server }));
}

function findMcpServer(server_id: string): McpServerView | undefined {
  return loadMockDatabase().mcp_servers.find((server) => server.id === server_id);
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

/** 与后端 `validate_transport` 一致：只检查传输自身是否合法。 */
function validateTransport(transport: McpTransport): void {
  if (transport.kind === "stdio") {
    if (!transport.command.trim()) {
      throw createMockError("invalidInput", "stdio 传输的启动命令不能为空");
    }
    return;
  }
  if (transport.kind === "http") {
    const url = transport.url.trim();
    if (!url.startsWith("http://") && !url.startsWith("https://")) {
      throw createMockError("invalidInput", "HTTP 传输的地址必须以 http:// 或 https:// 开头");
    }
    return;
  }
  if (!transport.provider.trim()) {
    throw createMockError("invalidInput", "内置 MCP 提供者不能为空");
  }
}

function saveMcpServer(input: McpServerInput): McpServerView {
  const database = loadMockDatabase();
  const requested_id = input.id?.trim() || null;
  const existing = requested_id
    ? database.mcp_servers.find((server) => server.id === requested_id)
    : undefined;
  if (requested_id && !existing) {
    throw createMockError("notFound", `MCP 服务器 ${requested_id} 不存在`);
  }

  const name = (input.name ?? "").trim();
  if (!name) {
    throw createMockError("invalidInput", "MCP 服务器名称不能为空");
  }
  validateTransport(input.transport);

  const is_builtin = existing?.isBuiltin ?? false;
  // 短名就是模型看到的工具名前缀，外部服务器必填且唯一。
  const server_name = is_builtin ? null : (input.serverName ?? "").trim();
  if (!is_builtin) {
    if (!server_name) {
      throw createMockError("invalidInput", "MCP 服务器短名不能为空");
    }
    if (!/^[A-Za-z0-9_-]{1,32}$/.test(server_name)) {
      throw createMockError(
        "invalidInput",
        "MCP 服务器短名只能包含字母、数字、下划线与连字符，且不超过 32 个字符",
      );
    }
    const duplicated_name = database.mcp_servers.some(
      (server) => server.id !== existing?.id && server.serverName === server_name,
    );
    if (duplicated_name) {
      throw createMockError("invalidInput", `MCP 服务器短名「${server_name}」已存在`);
    }
  }

  const duplicated = database.mcp_servers.some(
    (server) => server.id !== existing?.id && server.name.trim() === name,
  );
  if (duplicated) {
    throw createMockError("invalidInput", `MCP 服务器名称「${name}」已存在`);
  }

  if (existing?.isBuiltin) {
    if (existing.name.trim() !== name) {
      throw createMockError("invalidInput", "内置 MCP 服务器不允许修改名称");
    }
    if (!isSameTransport(existing.transport, input.transport)) {
      throw createMockError("invalidInput", "内置 MCP 服务器不允许修改传输方式");
    }
  }

  const now = Date.now();
  const view: McpServerView = {
    id: existing?.id ?? generateId(),
    name,
    transport: input.transport,
    enabled: input.enabled ?? existing?.enabled ?? false,
    isBuiltin: is_builtin,
    createdAt: existing?.createdAt ?? now,
    updatedAt: now,
    serverName: server_name,
    toolLoading: is_builtin ? "eager" : (input.toolLoading ?? existing?.toolLoading ?? "eager"),
    toolTimeoutMs: is_builtin ? null : (input.toolTimeoutMs ?? existing?.toolTimeoutMs ?? null),
    startupTimeoutMs: is_builtin
      ? null
      : (input.startupTimeoutMs ?? existing?.startupTimeoutMs ?? null),
  };

  const index = database.mcp_servers.findIndex((server) => server.id === view.id);
  if (index >= 0) {
    database.mcp_servers[index] = view;
  } else {
    database.mcp_servers.push(view);
  }
  saveMockDatabaseNow();
  return { ...view };
}

function deleteMcpServer(server_id: string): void {
  const database = loadMockDatabase();
  const server = database.mcp_servers.find((item) => item.id === server_id);
  if (!server) {
    throw createMockError("notFound", `MCP 服务器 ${server_id} 不存在`);
  }
  if (server.isBuiltin) {
    throw createMockError("invalidInput", "内置 MCP 服务器不允许删除");
  }
  database.mcp_servers = database.mcp_servers.filter((item) => item.id !== server_id);
  saveMockDatabaseNow();
}

function setMcpServerEnabled(server_id: string, enabled: boolean): McpServerView {
  const database = loadMockDatabase();
  const server = database.mcp_servers.find((item) => item.id === server_id);
  if (!server) {
    throw createMockError("notFound", `MCP 服务器 ${server_id} 不存在`);
  }
  const updated: McpServerView = { ...server, enabled, updatedAt: Date.now() };
  database.mcp_servers = database.mcp_servers.map((item) =>
    item.id === server_id ? updated : item,
  );
  saveMockDatabaseNow();
  return { ...updated };
}

async function testMcpServer(server_id: string): Promise<McpServerTestResult> {
  const server = findMcpServer(server_id);
  if (!server) {
    throw createMockError("notFound", `MCP 服务器 ${server_id} 不存在`);
  }
  const started_at = Date.now();
  await new Promise((resolve) => {
    window.setTimeout(resolve, 150);
  });

  const tools: McpToolInfo[] =
    server.transport.kind === "builtin"
      ? [{ name: "echo", description: "原样返回 text，用于联调工具调用链路" }]
      : [
          {
            name: "echo",
            description: "浏览器预览为模拟连接，真实工具列表需在桌面端获取。",
          },
        ];

  return {
    ok: true,
    message: `${PREVIEW_TEST_MESSAGE}，共 ${tools.length} 个工具`,
    latencyMs: Date.now() - started_at,
    tools,
  };
}

export const mcp_command_handlers: Record<string, MockHandler> = {
  list_mcp_servers: () => listMcpServers(),
  save_mcp_server: (args) => saveMcpServer(parseInput(args)),
  delete_mcp_server: (args) => {
    deleteMcpServer(readString(args, "serverId"));
    return undefined;
  },
  set_mcp_server_enabled: (args) =>
    setMcpServerEnabled(readString(args, "serverId"), Boolean(args.enabled)),
  test_mcp_server: (args) => testMcpServer(readString(args, "serverId")),
};

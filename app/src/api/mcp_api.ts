import {
  deletePlugin,
  listPlugins,
  saveMcpPlugin,
  setPluginEnabled,
  testPlugin,
} from "@/api/plugin_api";
import type {
  McpServerInput,
  McpServerTestResult,
  McpServerView,
  McpTransport,
  PluginView,
} from "@/types/domain";

/**
 * 兼容层：旧 MCP 页面与记忆模块仍通过这里调用；
 * 底层统一走插件命令与 plugins 状态，不再维护第二套存储。
 */
function toMcpServerView(view: PluginView): McpServerView {
  const transport: McpTransport =
    view.source === "builtin"
      ? { kind: "builtin", provider: view.builtinProvider ?? "" }
      : view.source === "script"
        ? { kind: "http", url: "", headers: [] }
        : (view.mcpTransport ?? { kind: "stdio", command: "", args: [], env: [] });
  return {
    id: view.id,
    name: view.name,
    transport,
    enabled: view.enabled,
    isBuiltin: view.source === "builtin",
    createdAt: view.createdAt,
    updatedAt: view.updatedAt,
    serverName: view.serverName,
    toolLoading: view.toolLoading,
    toolTimeoutMs: view.toolTimeoutMs,
    startupTimeoutMs: view.startupTimeoutMs,
  };
}

export async function listMcpServers(): Promise<McpServerView[]> {
  const plugins = await listPlugins();
  return plugins
    .filter((view) => view.source === "mcp" || view.builtinProvider !== null)
    .map(toMcpServerView);
}

export async function saveMcpServer(input: McpServerInput): Promise<McpServerView> {
  const view = await saveMcpPlugin({
    id: input.id ?? null,
    name: input.name,
    transport: input.transport,
    enabled: input.enabled ?? null,
    toolLoading: input.toolLoading ?? null,
    toolTimeoutMs: input.toolTimeoutMs ?? null,
    startupTimeoutMs: input.startupTimeoutMs ?? null,
  });
  return toMcpServerView(view);
}

export async function deleteMcpServer(server_id: string): Promise<void> {
  return deletePlugin(server_id);
}

export async function setMcpServerEnabled(
  server_id: string,
  enabled: boolean,
): Promise<McpServerView> {
  const view = await setPluginEnabled(server_id, enabled);
  return toMcpServerView(view);
}

export async function testMcpServer(server_id: string): Promise<McpServerTestResult> {
  return testPlugin(server_id);
}

import { invokeCommand } from "@/api/transport";
import type {
  McpServerInput,
  McpServerTestResult,
  McpServerView,
} from "@/types/domain";

export function listMcpServers(): Promise<McpServerView[]> {
  return invokeCommand<McpServerView[]>("list_mcp_servers");
}

export function saveMcpServer(input: McpServerInput): Promise<McpServerView> {
  return invokeCommand<McpServerView>("save_mcp_server", { input });
}

export function deleteMcpServer(server_id: string): Promise<void> {
  return invokeCommand<void>("delete_mcp_server", { serverId: server_id });
}

export function setMcpServerEnabled(
  server_id: string,
  enabled: boolean,
): Promise<McpServerView> {
  return invokeCommand<McpServerView>("set_mcp_server_enabled", {
    serverId: server_id,
    enabled,
  });
}

export function testMcpServer(server_id: string): Promise<McpServerTestResult> {
  return invokeCommand<McpServerTestResult>("test_mcp_server", {
    serverId: server_id,
  });
}

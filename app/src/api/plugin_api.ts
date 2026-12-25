import { invokeCommand } from "@/api/transport";
import type {
  McpPluginInput,
  PluginTestResult,
  PluginView,
} from "@/types/domain";

/** 插件目录：内置插件 + 外部 MCP 插件。 */
export function listPlugins(): Promise<PluginView[]> {
  return invokeCommand<PluginView[]>("list_plugins");
}

/** 启用/停用插件；系统插件（builtin-ui）不可禁用。 */
export function setPluginEnabled(plugin_id: string, enabled: boolean): Promise<PluginView> {
  return invokeCommand<PluginView>("set_plugin_enabled", {
    pluginId: plugin_id,
    enabled,
  });
}

/** 新增/编辑外部 MCP 插件；transport 仅支持 stdio / http。 */
export function saveMcpPlugin(input: McpPluginInput): Promise<PluginView> {
  return invokeCommand<PluginView>("save_mcp_plugin", { input });
}

/** 删除外部 MCP 插件；内置插件不可删除。 */
export function deletePlugin(plugin_id: string): Promise<void> {
  return invokeCommand<void>("delete_plugin", { pluginId: plugin_id });
}

/** 测试插件：内置插件返回工具清单，外部 MCP 走连接测试。 */
export function testPlugin(plugin_id: string): Promise<PluginTestResult> {
  return invokeCommand<PluginTestResult>("test_plugin", { pluginId: plugin_id });
}

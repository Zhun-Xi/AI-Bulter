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

/** 导入本地 .js 脚本文件为脚本插件（仅移动端开放）；同名脚本覆盖更新。 */
export function importScriptPlugin(
  source_path: string,
  display_name?: string,
): Promise<PluginView> {
  return invokeCommand<PluginView>("import_script_plugin", {
    sourcePath: source_path,
    ...(display_name ? { displayName: display_name } : {}),
  });
}

/** 列出全部脚本插件（仅移动端返回内容，桌面端恒为空列表）。 */
export function listScriptPlugins(): Promise<PluginView[]> {
  return invokeCommand<PluginView[]>("list_script_plugins");
}

/** 删除脚本插件（同时清理脚本文件与运行时实例）。 */
export function deleteScriptPlugin(script_id: string): Promise<void> {
  return invokeCommand<void>("delete_script_plugin", { scriptId: script_id });
}

/** 修改外部工具集（MCP / 脚本）的工具加载策略（eager / on-demand）。 */
export function updateToolsetLoading(
  plugin_id: string,
  tool_loading: "eager" | "on-demand",
): Promise<PluginView> {
  return invokeCommand<PluginView>("update_toolset_loading", {
    pluginId: plugin_id,
    toolLoading: tool_loading,
  });
}

/** 测试插件：内置插件返回工具清单，外部 MCP 走连接测试。 */
export function testPlugin(plugin_id: string): Promise<PluginTestResult> {
  return invokeCommand<PluginTestResult>("test_plugin", { pluginId: plugin_id });
}

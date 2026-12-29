import { app_command_handlers } from "./app_mock";
import { chat_command_handlers } from "./chat_mock";
import { conversation_command_handlers } from "./conversation_mock";
import { history_command_handlers } from "./history_mock";
import { memory_command_handlers } from "./memory_mock";
import { createMockError } from "./mock_state";
import { model_config_command_handlers } from "./model_config_mock";
import { plugin_command_handlers } from "./plugin_mock";
import { proactive_command_handlers } from "./proactive_mock";
import { schedule_command_handlers } from "./schedule_mock";
import { update_command_handlers } from "./update_mock";
import type { MockArgs, MockHandler } from "./mock_state";

/**
 * 浏览器预览后端：命令名、参数、返回语义与 Tauri 命令一致。
 * 会话/节点/模型配置/记忆库/日程/插件/主动服务/历史索引持久化到 localStorage（`ai-bulter:mock:v1`），临时会话只在内存。
 */
const COMMAND_HANDLERS: Record<string, MockHandler> = {
  ...conversation_command_handlers,
  ...chat_command_handlers,
  ...model_config_command_handlers,
  ...plugin_command_handlers,
  ...memory_command_handlers,
  ...schedule_command_handlers,
  ...proactive_command_handlers,
  ...history_command_handlers,
  ...app_command_handlers,
  ...update_command_handlers,
};

export async function mockInvokeCommand(
  command: string,
  args: MockArgs = {},
): Promise<unknown> {
  const handler = COMMAND_HANDLERS[command];
  if (!handler) {
    throw createMockError("notFound", `浏览器预览未实现命令 ${command}`);
  }
  return await handler(args);
}

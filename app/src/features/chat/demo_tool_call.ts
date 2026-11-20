import { generateId } from "@/shared/lib/id";
import type { ToolCallPreview } from "@/types/domain";

/** 工具调用演示内容：只用于渲染卡片，不发起真实工具执行。 */
export function createDemoToolCall(): ToolCallPreview {
  return {
    id: generateId(),
    name: "memory.search",
    argumentsJson: JSON.stringify({ query: "上次开的会" }),
    resultPreview: "命中 2 条示例记忆",
  };
}

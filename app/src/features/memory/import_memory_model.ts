import {
  importMemoryEmbedding,
  pickMemoryModelSource,
  type MemoryModelSourceKind,
} from "@/api/memory_api";
import { listMcpServers, setMcpServerEnabled } from "@/api/mcp_api";
import { readErrorMessage, useAppStore } from "@/stores/app_store";
import type { MemoryEmbeddingStatus } from "@/types/domain";

/** 内置记忆库的 MCP 服务器 id；后端迁移里预置的固定值。 */
const BUILTIN_MEMORY_SERVER_ID = "builtin-memory";

/** 导入成功后自动启用内置记忆库；失败只提示，不回滚已导入的模型。 */
async function enableBuiltinMemoryServer(): Promise<void> {
  try {
    const servers = await listMcpServers();
    const memory_server = servers.find((server) => server.id === BUILTIN_MEMORY_SERVER_ID);
    if (memory_server?.enabled) {
      return;
    }
    await setMcpServerEnabled(BUILTIN_MEMORY_SERVER_ID, true);
  } catch (error) {
    useAppStore
      .getState()
      .pushToast(
        readErrorMessage(error, "记忆功能自动开启失败，请到「设置 → MCP」手动开启"),
        "error",
      );
  }
}

/**
 * 打开系统选择器并导入向量模型（离线场景替代 465MB 下载）。
 *
 * 记忆页与首启下载询问窗共用这一条路径：选择器 → 导入 → 就绪后自动开启记忆库。
 * 用户取消选择时返回 null；导入失败会提示并返回 null。
 */
export async function importMemoryModelFromFile(
  kind: MemoryModelSourceKind,
): Promise<MemoryEmbeddingStatus | null> {
  const pushToast = useAppStore.getState().pushToast;
  let source: string | null = null;
  try {
    source = await pickMemoryModelSource(kind);
  } catch (error) {
    pushToast(readErrorMessage(error, "打开文件选择器失败"), "error");
    return null;
  }
  if (!source) {
    return null;
  }
  try {
    const status = await importMemoryEmbedding(source);
    if (status.state === "ready") {
      // 导入的目的就是离线用上语义记忆：模型已就绪时顺手把内置记忆库打开，
      // 否则用户以为「导入成功」却查不到任何记忆。
      await enableBuiltinMemoryServer();
      pushToast("向量模型已导入并加载完成，记忆功能已开启");
    } else if (status.state === "failed") {
      pushToast(status.error ?? "模型文件已导入，但加载失败", "error");
    } else {
      pushToast("模型文件已导入");
    }
    return status;
  } catch (error) {
    pushToast(readErrorMessage(error, "导入向量模型失败"), "error");
    return null;
  }
}

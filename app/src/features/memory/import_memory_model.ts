import { getMemoryEmbeddingStatus, importMemoryEmbedding } from "@/api/memory_api";
import type { MemoryModelSourceKind } from "@/api/memory_api";
import { pickMemoryModelSource } from "@/api/memory_api";
import { listMcpServers, setMcpServerEnabled } from "@/api/mcp_api";
import { useAppStore } from "@/stores/app_store";

/** 内置记忆 MCP 服务器 id；记忆页、导入流程与下载询问共用这一个。 */
export const BUILTIN_MEMORY_SERVER_ID = "builtin-memory";

/** 读取内置记忆服务器是否启用；读取失败按未启用处理。 */
export async function readMemoryServerEnabled(): Promise<boolean> {
  try {
    const servers = await listMcpServers();
    return servers.find((server) => server.id === BUILTIN_MEMORY_SERVER_ID)?.enabled ?? false;
  } catch {
    return false;
  }
}

/** 启用内置记忆服务器；失败时把原因交给调用方。 */
export async function enableMemoryServer(): Promise<void> {
  await setMcpServerEnabled(BUILTIN_MEMORY_SERVER_ID, true);
}

/**
 * 从 zip 或文件夹导入向量模型。
 *
 * 导入并加载成功后顺手启用内置记忆服务器：用户特地把模型拷进来，
 * 就是想用记忆，不需要再去 MCP 页里开一次。
 */
export async function importMemoryModelFromFile(
  kind: MemoryModelSourceKind,
): Promise<void> {
  const pushToast = useAppStore.getState().pushToast;
  const source_path = await pickMemoryModelSource(kind);
  if (!source_path) {
    return;
  }
  const status = await importMemoryEmbedding(source_path);
  if (status.state === "ready") {
    try {
      await enableMemoryServer();
      pushToast("向量模型已导入并加载完成，记忆功能已开启");
    } catch {
      pushToast("向量模型已导入并加载完成，但记忆功能未能自动开启，可在 MCP 页启用");
    }
    return;
  }
  if (status.state === "failed") {
    pushToast(status.error ?? "模型文件已导入，但加载失败", "error");
    return;
  }
  pushToast("模型文件已导入");
}

/** 轮询向量模型状态，直到就绪或失败；返回最终状态。 */
export function pollEmbeddingUntilSettled(
  on_status: (status: Awaited<ReturnType<typeof getMemoryEmbeddingStatus>>) => void,
  interval_ms = 1500,
): () => void {
  let is_cancelled = false;
  const tick = async (): Promise<void> => {
    try {
      const status = await getMemoryEmbeddingStatus();
      if (is_cancelled) {
        return;
      }
      on_status(status);
    } catch {
      // 查询失败不打断当前流程。
    }
  };
  void tick();
  const timer = window.setInterval(() => void tick(), interval_ms);
  return () => {
    is_cancelled = true;
    window.clearInterval(timer);
  };
}

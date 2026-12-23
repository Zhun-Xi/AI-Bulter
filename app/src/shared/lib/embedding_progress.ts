import type { MemoryEmbeddingStatus } from "@/types/domain";

const BYTES_PER_MB = 1024 * 1024;

/** 百分数裁剪到 0–100，防止后端算出越界值把进度条撑破。 */
export function clampPercent(percent: number): number {
  if (!Number.isFinite(percent) || percent <= 0) {
    return 0;
  }
  return Math.min(100, Math.round(percent));
}

/** 字节转 MB；大数取整、小数保留一位，避免「465.0MB」这类噪声。 */
export function formatMegabytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) {
    return "0";
  }
  const megabytes = bytes / BYTES_PER_MB;
  return megabytes >= 100
    ? String(Math.round(megabytes))
    : megabytes.toFixed(1).replace(/\.0$/, "");
}

/**
 * 统一用「总进度」而不是「当前文件进度」。
 *
 * 后端 `percent` 是单文件百分比，跨文件会从 100 跳回 0；`overallPercent` 才是
 * 单调递增的会话进度。旧数据没有该字段时回退到单文件百分比。
 */
export function progressPercent(status: MemoryEmbeddingStatus): number {
  const overall = status.overallPercent;
  if (typeof overall === "number" && Number.isFinite(overall) && overall > 0) {
    return clampPercent(overall);
  }
  return clampPercent(status.percent);
}

/** 总进度对应的字节数：优先用会话累计值，旧数据回退到单文件值。 */
function progressBytes(status: MemoryEmbeddingStatus): { done: number; total: number } {
  if (status.overallTotalBytes > 0) {
    return {
      done: status.overallDownloadedBytes,
      total: status.overallTotalBytes,
    };
  }
  return { done: status.downloadedBytes, total: status.totalBytes };
}

/**
 * 展开态进度详情文案。
 *
 * 三个阶段各有明确措辞，不再出现「正在下载 模型文件 · 已下载 0MB」：
 * - `loading`：文件已就绪，正在构建 ONNX 会话；
 * - `downloading`：第 i/N 个文件 + 总进度；
 * - 其他：不渲染。
 */
export function describeEmbeddingProgress(status: MemoryEmbeddingStatus): string | null {
  if (status.state !== "loading" && status.phase !== "downloading") {
    return null;
  }
  if (status.phase === "loading") {
    return "正在加载模型到内存…";
  }
  return `${fileIndexLabel(status)}${byteProgressLabel(status, " · 总进度 ")}`;
}

/**
 * 折叠态副标题：一行、信息密度更高，供「记忆设置」标题栏使用。
 *
 * 返回 `null` 表示无需特殊提示（已就绪）。
 */
export function describeCollapsedStatus(status: MemoryEmbeddingStatus | null): {
  text: string;
  tone: "normal" | "danger";
} | null {
  if (!status) {
    return null;
  }
  if (status.source === "remote") {
    if (status.state === "failed") {
      return { text: "在线记忆模型异常，前往模型配置检查", tone: "danger" };
    }
    if (status.rebuild.state === "running") {
      return {
        text: `记忆向量重建中（${status.rebuild.processed}/${status.rebuild.total}）`,
        tone: "normal",
      };
    }
    if (status.mismatchedMemoryCount > 0) {
      return {
        text: `记忆模型已切换，${status.mismatchedMemoryCount} 条记忆待重建向量`,
        tone: "normal",
      };
    }
    if (status.state === "ready" && status.model) {
      return {
        text: `记忆模型 · ${status.providerName ? `${status.providerName} · ` : ""}${status.model}`,
        tone: "normal",
      };
    }
    return { text: "在线记忆模型未配置，前往模型配置选择", tone: "normal" };
  }
  if (status.state === "failed") {
    return { text: "记忆模型加载失败，展开查看", tone: "danger" };
  }
  if (status.state === "loading") {
    if (status.phase === "loading") {
      return { text: "记忆模型加载中…", tone: "normal" };
    }
    const { done, total } = progressBytes(status);
    const percent = progressPercent(status);
    const detail =
      total > 0
        ? `${formatMegabytes(done)}MB / ${formatMegabytes(total)}MB（${percent}%）`
        : "正在获取模型信息…";
    return { text: `记忆模型下载中 ${detail}`, tone: "normal" };
  }
  if (status.mismatchedMemoryCount > 0) {
    return {
      text: `${status.mismatchedMemoryCount} 条记忆待重建向量`,
      tone: "normal",
    };
  }
  if (status.state === "notLoaded" && status.cacheReady) {
    return { text: "本地记忆模型已缓存（未加载）", tone: "normal" };
  }
  if (status.state === "notLoaded") {
    return { text: "本地记忆模型尚未下载", tone: "normal" };
  }
  if (status.state === "ready") {
    return { text: "本地记忆模型已就绪", tone: "normal" };
  }
  return null;
}

function fileIndexLabel(status: MemoryEmbeddingStatus): string {
  const prefix = status.currentFile
    ? `正在下载 ${status.currentFile}`
    : "正在准备模型文件";
  if (status.filesTotal <= 0) {
    return prefix;
  }
  const current = Math.min(status.filesDone + 1, status.filesTotal);
  return `${prefix}（第 ${current}/${status.filesTotal} 个文件）`;
}

function byteProgressLabel(
  status: MemoryEmbeddingStatus,
  separator: string,
): string {
  const { done, total } = progressBytes(status);
  if (total > 0) {
    return `${separator}${formatMegabytes(done)}MB / ${formatMegabytes(
      total,
    )}MB（${progressPercent(status)}%）`;
  }
  if (done > 0) {
    return `${separator}已下载 ${formatMegabytes(done)}MB`;
  }
  return `${separator}正在获取模型信息…`;
}

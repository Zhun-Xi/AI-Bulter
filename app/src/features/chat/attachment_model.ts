import { convertFileSrc } from "@tauri-apps/api/core";
import { isTauriEnv } from "@/api/transport";

/** 展示与排序所需的附件最小形状（输入框草稿、已发送消息、飞行克隆共用）。 */
export interface AttachmentDisplayLike {
  name: string;
  kind?: string | null;
  mimeType?: string | null;
  sourcePath?: string | null;
  previewUrl?: string | null;
}

/** 只有独立图片附件进入「图片」组；视频与文档都按文件展示。 */
export function is_image_attachment(attachment: Pick<AttachmentDisplayLike, "kind">): boolean {
  return attachment.kind === "image";
}

/**
 * 规范展示/发送顺序：图片在前、文件在后，组内保持原顺序（稳定排序）。
 * 输入框、发送 payload、消息气泡和飞行目标都走这里，保证四处的第 N 个附件指向同一项。
 */
export function sort_attachments<T>(
  items: readonly T[],
  kind_of: (item: T) => string | null | undefined = (item) =>
    (item as { kind?: string | null }).kind,
): T[] {
  return items
    .map((item, index) => ({ item, index, rank: kind_of(item) === "image" ? 0 : 1 }))
    .sort((left, right) => left.rank - right.rank || left.index - right.index)
    .map(({ item }) => item);
}

/** 同名附件自动追加 ` (2)`、` (3)`，扩展名保持在最后。 */
export function unique_attachment_name(desired: string, existing: readonly string[]): string {
  const trimmed = desired.trim() || "未命名附件";
  if (!existing.includes(trimmed)) {
    return trimmed;
  }
  const dot = trimmed.lastIndexOf(".");
  const has_extension = dot > 0 && dot < trimmed.length - 1;
  const stem = has_extension ? trimmed.slice(0, dot) : trimmed;
  const extension = has_extension ? trimmed.slice(dot) : "";
  let counter = 2;
  while (existing.includes(`${stem} (${counter})${extension}`)) {
    counter += 1;
  }
  return `${stem} (${counter})${extension}`;
}

/**
 * 图片卡片的实际预览地址：
 * - 浏览器预览直接使用随附件携带的 data URL；
 * - 桌面端使用受管附件目录的 asset URL（由 tauri.conf.json 的 assetProtocol scope 放行）。
 * 文件或旧数据拿不到地址时返回 null，卡片回退为文件图标。
 */
/** 浏览器预览的运行时缩略图缓存：不落库，刷新后回到文件图标，避免把大图写进 localStorage。 */
const runtime_previews = new Map<string, string>();

export function remember_attachment_preview(name: string, url: string | null | undefined): void {
  if (url) {
    runtime_previews.set(name, url);
  }
}

export function resolve_attachment_preview_url(
  attachment: AttachmentDisplayLike,
): string | null {
  if (!is_image_attachment(attachment)) {
    return null;
  }
  if (attachment.previewUrl) {
    return attachment.previewUrl;
  }
  if (attachment.sourcePath && isTauriEnv()) {
    return convertFileSrc(attachment.sourcePath);
  }
  return runtime_previews.get(attachment.name) ?? null;
}

/** 发送/认领飞行时使用的归一化类型。 */
export function flight_attachment_kind(
  attachment: Pick<AttachmentDisplayLike, "kind">,
): "image" | "file" {
  return is_image_attachment(attachment) ? "image" : "file";
}

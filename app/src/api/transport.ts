import { Channel, invoke, isTauri } from "@tauri-apps/api/core";
import type { ChatStreamEvent } from "@/types/domain";

/** 统一的前端错误形态，与后端 `AppError` 序列化结果一致。 */
export class ApiError extends Error {
  readonly code: string;

  constructor(code: string, message: string) {
    super(message);
    this.name = "ApiError";
    this.code = code;
  }
}

export function isTauriEnv(): boolean {
  return isTauri();
}

function isErrorShape(value: unknown): value is { code: string; message: string } {
  if (!value || typeof value !== "object") {
    return false;
  }
  const candidate = value as { code?: unknown; message?: unknown };
  return typeof candidate.code === "string" && typeof candidate.message === "string";
}

function parseErrorJson(text: string): { code: string; message: string } | null {
  try {
    const parsed: unknown = JSON.parse(text);
    return isErrorShape(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

export function toApiError(error: unknown): ApiError {
  if (error instanceof ApiError) {
    return error;
  }
  if (isErrorShape(error)) {
    return new ApiError(error.code, error.message);
  }
  if (error instanceof Error) {
    return new ApiError("unknownError", error.message);
  }
  if (typeof error === "string") {
    const parsed = parseErrorJson(error);
    if (parsed) {
      return new ApiError(parsed.code, parsed.message);
    }
    return new ApiError("unknownError", error);
  }
  return new ApiError("unknownError", "未知错误");
}

async function loadBrowserMock() {
  return import("@/api/browser_mock");
}

/** Tauri 环境走真实命令，浏览器环境走同名内存 mock。 */
export async function invokeCommand<T>(
  command: string,
  args: Record<string, unknown> = {},
): Promise<T> {
  try {
    if (isTauriEnv()) {
      return await invoke<T>(command, args);
    }
    const mock = await loadBrowserMock();
    return (await mock.mockInvokeCommand(command, args)) as T;
  } catch (error) {
    throw toApiError(error);
  }
}

/** 流式命令：Tauri 用 `Channel`，浏览器用 mock 事件通道。 */
export async function invokeStreamingCommand(
  command: string,
  args: Record<string, unknown>,
  on_event: (event: ChatStreamEvent) => void,
): Promise<void> {
  try {
    if (isTauriEnv()) {
      const channel = new Channel<ChatStreamEvent>();
      channel.onmessage = on_event;
      try {
        await invoke<void>(command, { ...args, onEvent: channel });
      } finally {
        (channel as unknown as { close?: () => void }).close?.();
      }
      return;
    }
    const mock = await loadBrowserMock();
    await mock.mockInvokeCommand(command, {
      ...args,
      onEvent: { onmessage: on_event },
    });
  } catch (error) {
    throw toApiError(error);
  }
}

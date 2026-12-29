import { Channel, invoke } from "@tauri-apps/api/core";
import type {
  AndroidInstallResult,
  AppUpdateEvent,
  InstallPreparation,
  UpdateCheckResult,
  UpdateSettings,
} from "@/types/domain";
import { invokeCommand, isTauriEnv, toApiError } from "@/api/transport";

export function getUpdateSettings(): Promise<UpdateSettings> {
  return invokeCommand<UpdateSettings>("get_update_settings");
}

export function saveUpdateSettings(settings: UpdateSettings): Promise<UpdateSettings> {
  return invokeCommand<UpdateSettings>("save_update_settings", { settings });
}

export function checkAppUpdate(force = true): Promise<UpdateCheckResult> {
  return invokeCommand<UpdateCheckResult>("check_app_update", { force });
}

export function cancelAppUpdateDownload(): Promise<void> {
  return invokeCommand<void>("cancel_app_update_download");
}

export function installAppUpdate(version?: string | null): Promise<InstallPreparation> {
  return invokeCommand<InstallPreparation>("install_app_update", {
    version: version ?? null,
  });
}

export function openAppUpdateRelease(url: string): Promise<void> {
  return invokeCommand<void>("open_app_update_release", { url });
}

/**
 * 流式下载更新包：后端返回最终本地文件路径，期间通过 `on_event` 推送进度/回退/验签事件。
 */
export async function startAppUpdateDownload(
  version: string | null,
  on_event: (event: AppUpdateEvent) => void,
): Promise<string> {
  try {
    if (isTauriEnv()) {
      const channel = new Channel<AppUpdateEvent>();
      channel.onmessage = on_event;
      try {
        return await invoke<string>("start_app_update_download", {
          version,
          onEvent: channel,
        });
      } finally {
        (channel as unknown as { close?: () => void }).close?.();
      }
    }
    const mock = await import("@/api/browser_mock");
    return (await mock.mockInvokeCommand("start_app_update_download", {
      version,
      onEvent: { onmessage: on_event },
    })) as string;
  } catch (error) {
    throw toApiError(error);
  }
}

interface AppInstallerBridge {
  install(path: string): string;
}

declare global {
  interface Window {
    aiBulterAppInstaller?: AppInstallerBridge;
  }
}

export function hasAndroidInstallerBridge(): boolean {
  return (
    typeof window !== "undefined" &&
    typeof window.aiBulterAppInstaller?.install === "function"
  );
}

/**
 * 调起 Android 系统安装器安装已验签的 APK。
 * 返回 `{ ok: true }` 表示系统安装界面已拉起；未授权安装未知来源应用时会先打开系统设置页。
 */
export function installAndroidApkViaBridge(filePath: string): AndroidInstallResult {
  if (!hasAndroidInstallerBridge() || !window.aiBulterAppInstaller) {
    return { ok: false, code: "noBridge", message: "当前环境不支持应用内安装 APK" };
  }
  try {
    const raw = window.aiBulterAppInstaller.install(filePath);
    const parsed: unknown = JSON.parse(raw);
    if (parsed && typeof parsed === "object" && "ok" in parsed) {
      const candidate = parsed as { ok: boolean; code?: unknown; message?: unknown };
      if (candidate.ok) {
        return { ok: true };
      }
      return {
        ok: false,
        code: typeof candidate.code === "string" ? candidate.code : "unknown",
        message:
          typeof candidate.message === "string" ? candidate.message : "调起安装器失败",
      };
    }
    return { ok: false, code: "badResponse", message: "安装桥返回格式异常" };
  } catch (cause) {
    return {
      ok: false,
      code: "bridgeException",
      message: cause instanceof Error ? cause.message : "调起安装器异常",
    };
  }
}

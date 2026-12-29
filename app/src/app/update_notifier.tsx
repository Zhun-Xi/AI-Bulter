import { useEffect } from "react";
import { listen } from "@tauri-apps/api/event";
import { checkAppUpdate } from "@/api/update_api";
import { isTauriEnv } from "@/api/transport";
import type { UpdateCheckResult } from "@/types/domain";
import { useAppStore } from "@/stores/app_store";

/**
 * 启动自动更新提示（仅当用户在「设置 → 软件更新」里开启「启动时自动检查更新」后，
 * 后端才会真正联网并发出 `ai-bulter://update-available` 事件）。
 */
export function AppUpdateNotifier() {
  const pushToast = useAppStore((state) => state.pushToast);

  useEffect(() => {
    if (!isTauriEnv()) return;
    // 首屏先从缓存探一次：如果上次检查已经知道有新版，轻提示一次。
    void checkAppUpdate(false)
      .then((cached) => {
        if (cached.hasUpdate && cached.bestVersion) {
          pushToast(`发现新版本 v${cached.bestVersion}，可到「设置 → 软件更新」升级`);
        }
      })
      .catch(() => undefined);

    const unlistenPromise = listen<UpdateCheckResult>(
      "ai-bulter://update-available",
      (event) => {
        const version = event.payload?.bestVersion;
        if (!version) return;
        pushToast(`发现新版本 v${version}，可在「设置 → 软件更新」中下载安装`);
      },
    );

    return () => {
      void unlistenPromise.then((unlisten) => unlisten()).catch(() => undefined);
    };
  }, [pushToast]);

  return null;
}

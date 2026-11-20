import type { AppMeta } from "@/types/domain";
import type { MockHandler } from "./mock_state";

function getAppMeta(): AppMeta {
  return {
    version: "0.1.0",
    dataDir: "浏览器预览（localStorage）",
    platform: typeof navigator === "undefined" ? "browser" : navigator.platform || "browser",
  };
}

export const app_command_handlers: Record<string, MockHandler> = {
  get_app_meta: () => getAppMeta(),
};

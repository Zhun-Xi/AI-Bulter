import { invokeCommand } from "@/api/transport";
import type { AppMeta } from "@/types/domain";

export function getAppMeta(): Promise<AppMeta> {
  return invokeCommand<AppMeta>("get_app_meta");
}

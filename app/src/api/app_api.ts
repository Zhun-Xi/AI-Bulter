import { invokeCommand } from "@/api/transport";
import type { AppMeta, ChatProcessSettings } from "@/types/domain";

export const DEFAULT_CHAT_PROCESS_SETTINGS: ChatProcessSettings = {
  summaryModelConfigId: null,
  summaryModel: null,
  thinkingSummaryStrategy: "realtime",
  thinkingSummaryIntervalMs: 10_000,
  thinkingSummaryWindowMs: 6_000,
  minSummaryShowMs: 300,
  hideSummaryImmediatelyOnRoundEnd: true,
  keepSummaryBarAfterRoundEnd: false,
};

export function getAppMeta(): Promise<AppMeta> {
  return invokeCommand<AppMeta>("get_app_meta");
}

export function getChatProcessSettings(): Promise<ChatProcessSettings> {
  return invokeCommand<ChatProcessSettings>("get_chat_process_settings");
}

export function saveChatProcessSettings(
  settings: ChatProcessSettings,
): Promise<ChatProcessSettings> {
  return invokeCommand<ChatProcessSettings>("save_chat_process_settings", { settings });
}

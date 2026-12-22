import type { AppMeta, ChatProcessSettings, ThinkingSummaryStrategy } from "@/types/domain";
import type { MockHandler } from "./mock_state";

const STORAGE_KEY = "ai_bulter_mock_chat_process_settings_v1";

const DEFAULT_SETTINGS: ChatProcessSettings = {
  summaryModelConfigId: null,
  summaryModel: null,
  thinkingSummaryStrategy: "realtime",
  thinkingSummaryIntervalMs: 10_000,
  thinkingSummaryWindowMs: 6_000,
  minSummaryShowMs: 300,
  hideSummaryImmediatelyOnRoundEnd: true,
  keepSummaryBarAfterRoundEnd: false,
};

function normalizeStrategy(value: unknown): ThinkingSummaryStrategy {
  if (value === "none" || value === "end_only" || value === "realtime") {
    return value;
  }
  return "realtime";
}

function clamp(value: unknown, fallback: number, min: number, max: number): number {
  const num = typeof value === "number" && Number.isFinite(value) ? value : fallback;
  return Math.min(max, Math.max(min, Math.round(num)));
}

function normalizeSettings(input: Partial<ChatProcessSettings> | null | undefined): ChatProcessSettings {
  return {
    summaryModelConfigId:
      typeof input?.summaryModelConfigId === "string" && input.summaryModelConfigId.trim()
        ? input.summaryModelConfigId.trim()
        : null,
    summaryModel:
      typeof input?.summaryModel === "string" && input.summaryModel.trim()
        ? input.summaryModel.trim()
        : null,
    thinkingSummaryStrategy: normalizeStrategy(input?.thinkingSummaryStrategy),
    thinkingSummaryIntervalMs: clamp(input?.thinkingSummaryIntervalMs, 10_000, 2_000, 60_000),
    thinkingSummaryWindowMs: clamp(input?.thinkingSummaryWindowMs, 6_000, 1_000, 60_000),
    minSummaryShowMs: clamp(input?.minSummaryShowMs, 300, 0, 300),
    hideSummaryImmediatelyOnRoundEnd:
      typeof input?.hideSummaryImmediatelyOnRoundEnd === "boolean"
        ? input.hideSummaryImmediatelyOnRoundEnd
        : true,
    keepSummaryBarAfterRoundEnd:
      typeof input?.keepSummaryBarAfterRoundEnd === "boolean"
        ? input.keepSummaryBarAfterRoundEnd
        : false,
  };
}

function getAppMeta(): AppMeta {
  return {
    version: "0.1.0",
    dataDir: "浏览器预览（localStorage）",
    platform: typeof navigator === "undefined" ? "browser" : navigator.platform || "browser",
  };
}

function getChatProcessSettings(): ChatProcessSettings {
  try {
    const raw = window.localStorage.getItem(STORAGE_KEY);
    if (!raw) {
      return { ...DEFAULT_SETTINGS };
    }
    return normalizeSettings(JSON.parse(raw) as Partial<ChatProcessSettings>);
  } catch {
    return { ...DEFAULT_SETTINGS };
  }
}

function saveChatProcessSettings(input: unknown): ChatProcessSettings {
  const normalized = normalizeSettings(
    (input && typeof input === "object" ? input : {}) as Partial<ChatProcessSettings>,
  );
  try {
    window.localStorage.setItem(STORAGE_KEY, JSON.stringify(normalized));
  } catch {
    // 忽略隐私模式写入异常。
  }
  return normalized;
}

export const app_command_handlers: Record<string, MockHandler> = {
  get_app_meta: () => getAppMeta(),
  get_chat_process_settings: () => getChatProcessSettings(),
  save_chat_process_settings: (args) => saveChatProcessSettings(args.settings),
};

import type {
  AppUpdateEvent,
  InstallPreparation,
  SourceCandidate,
  UpdateCheckResult,
  UpdateSettings,
} from "@/types/domain";
import { createMockError, type MockHandler } from "./mock_state";

const SETTINGS_STORAGE_KEY = "ai_bulter_mock_update_settings_v1";

const DEFAULT_SETTINGS: UpdateSettings = {
  channel: "auto",
  autoFallback: true,
  autoCheck: false,
  githubRepo: "Zhun-Xi/AI-Bulter",
  giteeRepo: "zhun-xi/ai-bulter",
};

let cachedResult: UpdateCheckResult | null = null;
let cancelRequested = false;
let lastDownloadedVersion: string | null = null;

function readSettings(): UpdateSettings {
  try {
    const raw = localStorage.getItem(SETTINGS_STORAGE_KEY);
    if (!raw) return { ...DEFAULT_SETTINGS };
    return { ...DEFAULT_SETTINGS, ...(JSON.parse(raw) as Partial<UpdateSettings>) };
  } catch {
    return { ...DEFAULT_SETTINGS };
  }
}

function mockNotes(): string {
  return [
    "## AI-Bulter v0.2.0",
    "",
    "- 新增应用内检查更新与多镜像自动择优（GitHub / Gitee）。",
    "- 安装包下载后强制进行 Minisign 签名校验与版本绑定校验。",
    "- 优化移动端设置页与后台任务稳定性。",
    "",
    "> 当前为浏览器预览模拟数据，不会真实下载或安装。",
  ].join("\n");
}

function makeCandidate(channel: "github" | "gitee", latencyMs: number): SourceCandidate {
  const isGithub = channel === "github";
  const base = isGithub
    ? "https://github.com/Zhun-Xi/AI-Bulter/releases"
    : "https://gitee.com/zhun-xi/ai-bulter/releases";
  const name = "AI-Bulter_0.2.0_x64-setup.exe";
  return {
    channel,
    version: "0.2.0",
    tagName: "v0.2.0",
    title: "AI-Bulter v0.2.0 — 应用内更新上线",
    notes: mockNotes(),
    pubDate: "2026-01-20T08:30:00Z",
    releaseUrl: `${base}/tag/v0.2.0`,
    assetName: name,
    signatureName: `${name}.sig`,
    sizeBytes: 16_420_000,
    downloadUrl: `${base}/download/v0.2.0/${name}`,
    signatureUrl: `${base}/download/v0.2.0/${name}.sig`,
    latencyMs,
  };
}

function validateRepo(value: unknown, label: string): string {
  if (typeof value !== "string") {
    throw createMockError("invalidInput", `${label}格式不正确`);
  }
  let clean = value.trim();
  for (const prefix of ["https://github.com/", "https://gitee.com/"]) {
    if (clean.startsWith(prefix)) clean = clean.slice(prefix.length);
  }
  clean = clean.replace(/\.git$/, "").replace(/^\/+|\/+$/g, "");
  if (!/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(clean)) {
    throw createMockError("invalidInput", `${label}应为 owner/repo 格式`);
  }
  return clean;
}

function emit(channel: unknown, event: AppUpdateEvent): void {
  const target = channel as { onmessage?: (payload: AppUpdateEvent) => void } | undefined;
  target?.onmessage?.(event);
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export const update_command_handlers: Record<string, MockHandler> = {
  get_update_settings: () => readSettings(),

  save_update_settings: (args) => {
    const input = (args.settings ?? {}) as Partial<UpdateSettings>;
    const current = readSettings();
    const next: UpdateSettings = {
      channel:
        input.channel === "github" || input.channel === "gitee" || input.channel === "auto"
          ? input.channel
          : current.channel,
      autoFallback: input.autoFallback ?? current.autoFallback,
      autoCheck: input.autoCheck ?? current.autoCheck,
      githubRepo: validateRepo(input.githubRepo ?? current.githubRepo, "GitHub 仓库"),
      giteeRepo: validateRepo(input.giteeRepo ?? current.giteeRepo, "Gitee 仓库"),
    };
    try {
      localStorage.setItem(SETTINGS_STORAGE_KEY, JSON.stringify(next));
    } catch {
      // 忽略本地存储写入失败
    }
    return next;
  },

  check_app_update: async () => {
    const settings = readSettings();
    await sleep(420);
    const candidates: SourceCandidate[] = [];
    const statuses: UpdateCheckResult["channelStatuses"] = [];

    if (settings.channel === "auto" || settings.channel === "github") {
      candidates.push(makeCandidate("github", 820));
      statuses.push({
        channel: "github",
        ok: true,
        version: "0.2.0",
        latencyMs: 820,
        message: null,
      });
    }
    if (settings.channel === "auto" || settings.channel === "gitee") {
      candidates.push(makeCandidate("gitee", 190));
      statuses.push({
        channel: "gitee",
        ok: true,
        version: "0.2.0",
        latencyMs: 190,
        message: null,
      });
    }

    cachedResult = {
      currentVersion: "0.1.0",
      checkedAtMs: Date.now(),
      fromCache: false,
      hasUpdate: true,
      bestVersion: "0.2.0",
      preferredChannel: candidates[0]?.channel ?? null,
      candidates,
      channelStatuses: statuses,
    };
    return cachedResult;
  },

  start_app_update_download: async (args) => {
    cancelRequested = false;
    const candidate =
      cachedResult?.candidates.find((item) => item.channel === cachedResult?.preferredChannel) ??
      makeCandidate("gitee", 190);
    const total = candidate.sizeBytes ?? 16_420_000;
    emit(args.onEvent, {
      type: "started",
      version: candidate.version,
      channel: candidate.channel,
      totalBytes: total,
    });

    let downloaded = 0;
    const step = Math.round(total / 10);
    while (downloaded < total) {
      if (cancelRequested) {
        emit(args.onEvent, { type: "cancelled" });
        throw createMockError("updateError", "下载已取消");
      }
      await sleep(140);
      downloaded = Math.min(total, downloaded + step);
      emit(args.onEvent, {
        type: "progress",
        version: candidate.version,
        channel: candidate.channel,
        downloadedBytes: downloaded,
        totalBytes: total,
        percent: Math.round((downloaded / total) * 100),
        bytesPerSec: step * 7,
      });
    }
    emit(args.onEvent, { type: "verifying", version: candidate.version, channel: candidate.channel });
    await sleep(250);
    lastDownloadedVersion = candidate.version;
    const filePath = `C:/mock-data/updates/${candidate.version}/${candidate.assetName}`;
    emit(args.onEvent, {
      type: "completed",
      version: candidate.version,
      channel: candidate.channel,
      filePath,
      sizeBytes: total,
    });
    return filePath;
  },

  cancel_app_update_download: () => {
    cancelRequested = true;
  },

  install_app_update: (args): InstallPreparation => {
    const version =
      (typeof args.version === "string" && args.version) ||
      lastDownloadedVersion ||
      cachedResult?.bestVersion ||
      "0.2.0";
    return {
      mode: "desktopInstaller",
      version,
      filePath: `C:/mock-data/updates/${version}/AI-Bulter_${version}_x64-setup.exe`,
    };
  },

  open_app_update_release: () => undefined,
};

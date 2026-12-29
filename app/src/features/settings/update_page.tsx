import { useCallback, useEffect, useRef, useState } from "react";
import { useNavigate } from "react-router-dom";
import {
  CheckCircle2,
  Download,
  ExternalLink,
  GitBranch,
  Loader2,
  RefreshCw,
  ShieldCheck,
  Sparkles,
} from "lucide-react";
import { getAppMeta } from "@/api/app_api";
import {
  cancelAppUpdateDownload,
  checkAppUpdate,
  getUpdateSettings,
  hasAndroidInstallerBridge,
  installAndroidApkViaBridge,
  installAppUpdate,
  openAppUpdateRelease,
  saveUpdateSettings,
  startAppUpdateDownload,
} from "@/api/update_api";
import { toApiError } from "@/api/transport";
import type {
  AppMeta,
  AppUpdateEvent,
  UpdateCheckResult,
  UpdateChannelSetting,
  UpdateSettings,
} from "@/types/domain";
import { useAppStore } from "@/stores/app_store";
import { Button } from "@/ui/primitives/button";
import { TextInput } from "@/ui/primitives/input";
import { MarkdownContent } from "@/ui/primitives/markdown_content";
import { SelectDropdown } from "@/ui/primitives/select";
import { GroupCard, GroupLabel, SettingRow } from "@/ui/primitives/surface";
import { Switch } from "@/ui/primitives/switch";
import { SettingsDetailLayout } from "./settings_page";

type DownloadPhase = "idle" | "downloading" | "verifying" | "done";

interface DownloadState {
  phase: DownloadPhase;
  version: string;
  channel: string;
  percent: number;
  downloadedBytes: number;
  totalBytes: number | null;
  bytesPerSec: number;
  notice: string | null;
  filePath: string | null;
}

const IDLE_DOWNLOAD: DownloadState = {
  phase: "idle",
  version: "",
  channel: "",
  percent: 0,
  downloadedBytes: 0,
  totalBytes: null,
  bytesPerSec: 0,
  notice: null,
  filePath: null,
};

function channelLabel(channel: string): string {
  if (channel === "github") return "GitHub";
  if (channel === "gitee") return "Gitee";
  return channel;
}

function formatBytes(bytes: number | null | undefined): string {
  if (!bytes || bytes <= 0) return "—";
  if (bytes >= 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
  return `${(bytes / 1024).toFixed(0)} KB`;
}

function formatSpeed(bps: number): string {
  if (!Number.isFinite(bps) || bps <= 0) return "";
  if (bps >= 1024 * 1024) return `${(bps / (1024 * 1024)).toFixed(1)} MB/s`;
  return `${Math.max(1, Math.round(bps / 1024))} KB/s`;
}

function formatTime(ms: number): string {
  const date = new Date(ms);
  if (Number.isNaN(date.getTime())) return "";
  return date.toLocaleString("zh-CN", {
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
  });
}

export function UpdatePage() {
  const navigate = useNavigate();
  const pushToast = useAppStore((state) => state.pushToast);
  const [appMeta, setAppMeta] = useState<AppMeta | null>(null);
  const [settings, setSettings] = useState<UpdateSettings | null>(null);
  const [repoInputs, setRepoInputs] = useState({ githubRepo: "", giteeRepo: "" });
  const [result, setResult] = useState<UpdateCheckResult | null>(null);
  const [isChecking, setIsChecking] = useState(false);
  const [download, setDownload] = useState<DownloadState>(IDLE_DOWNLOAD);
  const [isInstalling, setIsInstalling] = useState(false);
  const mountedRef = useRef(true);

  const applySettings = useCallback((next: UpdateSettings) => {
    setSettings(next);
    setRepoInputs({
      githubRepo: next.githubRepo,
      giteeRepo: next.giteeRepo,
    });
  }, []);

  useEffect(() => {
    mountedRef.current = true;
    let cancelled = false;
    void (async () => {
      try {
        const [meta, loadedSettings] = await Promise.all([
          getAppMeta(),
          getUpdateSettings(),
        ]);
        if (cancelled) return;
        setAppMeta(meta);
        applySettings(loadedSettings);
        // force=false：未开启自动检查时只回读本地缓存，不发起任何网络请求。
        const cachedOrAuto = await checkAppUpdate(false);
        if (!cancelled) setResult(cachedOrAuto);
      } catch {
        // 初次读取失败时保持页面可用，手动点击「检查更新」会给出明确错误提示。
      }
    })();
    return () => {
      cancelled = true;
      mountedRef.current = false;
    };
  }, [applySettings]);

  const persistSettings = async (next: UpdateSettings, silent = true) => {
    applySettings(next);
    try {
      const saved = await saveUpdateSettings(next);
      if (mountedRef.current) applySettings(saved);
      if (!silent) pushToast("更新设置已保存");
      return saved;
    } catch (cause) {
      const apiError = toApiError(cause);
      pushToast(apiError.message, "error");
      throw apiError;
    }
  };

  const handleChannelChange = (value: string) => {
    if (!settings) return;
    const channel: UpdateChannelSetting =
      value === "github" || value === "gitee" ? value : "auto";
    void persistSettings({ ...settings, channel });
  };

  const handleRepoBlur = (field: "githubRepo" | "giteeRepo") => {
    if (!settings) return;
    const value = repoInputs[field].trim();
    if (value === settings[field]) return;
    void persistSettings({ ...settings, [field]: value });
  };

  const handleCheck = async () => {
    if (isChecking) return;
    setIsChecking(true);
    try {
      const res = await checkAppUpdate(true);
      setResult(res);
      if (res.hasUpdate) {
        pushToast(`发现新版本 v${res.bestVersion}`);
      } else if (res.candidates.length === 0) {
        pushToast("暂未查询到可安装的正式版本（仓库可能尚未发布 Release）");
      } else {
        pushToast("当前已是最新版本");
      }
    } catch (cause) {
      pushToast(toApiError(cause).message, "error");
    } finally {
      if (mountedRef.current) setIsChecking(false);
    }
  };

  const handleStartDownload = async () => {
    if (!result?.bestVersion) return;
    setDownload({
      ...IDLE_DOWNLOAD,
      phase: "downloading",
      version: result.bestVersion,
      channel: result.preferredChannel ?? "",
    });
    try {
      const filePath = await startAppUpdateDownload(
        result.bestVersion,
        (event: AppUpdateEvent) => {
          if (!mountedRef.current) return;
          switch (event.type) {
            case "started":
              setDownload((prev) => ({
                ...prev,
                phase: "downloading",
                version: event.version,
                channel: event.channel,
                percent: 0,
              }));
              break;
            case "progress":
              setDownload((prev) => ({
                ...prev,
                phase: "downloading",
                channel: event.channel,
                downloadedBytes: event.downloadedBytes,
                totalBytes: event.totalBytes,
                percent: event.percent,
                bytesPerSec: event.bytesPerSec,
              }));
              break;
            case "verifying":
              setDownload((prev) => ({ ...prev, phase: "verifying", percent: 100 }));
              break;
            case "fallback":
              setDownload((prev) => ({
                ...prev,
                phase: "downloading",
                channel: event.toChannel,
                notice: `首选源下载失败，已自动切换到 ${channelLabel(event.toChannel)} 镜像`,
              }));
              pushToast(`已切换下载源：${channelLabel(event.toChannel)}`);
              break;
            case "completed":
              setDownload((prev) => ({
                ...prev,
                phase: "done",
                channel: event.channel,
                filePath: event.filePath,
                percent: 100,
              }));
              break;
            case "cancelled":
              setDownload(IDLE_DOWNLOAD);
              break;
          }
        },
      );
      setDownload((prev) =>
        prev.phase === "done" ? { ...prev, filePath } : prev,
      );
    } catch (cause) {
      if (mountedRef.current) {
        const err = toApiError(cause);
        if (err.message.includes("下载已取消")) {
          setDownload(IDLE_DOWNLOAD);
        } else {
          setDownload(IDLE_DOWNLOAD);
          pushToast(err.message, "error");
        }
      }
    }
  };

  const handleCancelDownload = () => {
    void cancelAppUpdateDownload().catch(() => undefined);
  };

  const handleInstall = async () => {
    if (isInstalling) return;
    setIsInstalling(true);
    try {
      const prep = await installAppUpdate(download.version || result?.bestVersion || null);
      if (prep.mode === "androidPackage") {
        if (!hasAndroidInstallerBridge()) {
          // 兜底走系统浏览器打开 Release 页，方便手动下载新版 APK 覆盖安装。
          const fallbackUrl =
            result?.candidates.find((item) => item.version === prep.version)?.releaseUrl ??
            result?.candidates[0]?.releaseUrl;
          pushToast("正在通过系统浏览器打开发布页供手动下载");
          if (fallbackUrl) {
            await openAppUpdateRelease(fallbackUrl);
          }
          return;
        }
        const bridgeResult = installAndroidApkViaBridge(prep.filePath);
        if (bridgeResult.ok) {
          pushToast("已打开系统安装器，请确认安装");
        } else {
          pushToast(bridgeResult.message, bridgeResult.code === "permissionRequired" ? "info" : "error");
        }
      } else {
        pushToast("安装器已启动，应用即将退出以完成更新");
      }
    } catch (cause) {
      pushToast(toApiError(cause).message, "error");
    } finally {
      if (mountedRef.current) setIsInstalling(false);
    }
  };

  const isAndroid = appMeta?.platform === "android";
  const bestCandidate = result?.bestVersion
    ? result.candidates.find((item) => item.version === result.bestVersion) ?? null
    : null;
  const bestMirrors = result?.bestVersion
    ? result.candidates.filter((item) => item.version === result.bestVersion)
    : [];
  const bestReleaseUrl = bestCandidate?.releaseUrl;
  const canInstall =
    download.phase === "done" && download.version === (result?.bestVersion ?? "");

  return (
    <SettingsDetailLayout
      title="软件更新"
      description="从 GitHub / Gitee Release 获取正式安装包，验签后再安装。"
    >
      <section className="flex flex-col gap-2">
        <GroupLabel>当前版本</GroupLabel>
        <GroupCard>
          <SettingRow
            icon={<Sparkles size={17} />}
            label={`v${result?.currentVersion ?? appMeta?.version ?? "—"}`}
            description={
              result?.checkedAtMs
                ? `上次检查：${formatTime(result.checkedAtMs)}${result.fromCache ? "（本地缓存）" : ""}`
                : appMeta
                  ? `运行平台：${appMeta.platform}`
                  : "正在读取版本信息…"
            }
            trailing={
              <Button
                size="sm"
                variant="secondary"
                disabled={isChecking || download.phase === "downloading"}
                onClick={() => void handleCheck()}
              >
                {isChecking ? <Loader2 size={14} className="animate-spin" /> : <RefreshCw size={14} />}
                检查更新
              </Button>
            }
          />
        </GroupCard>
      </section>

      {settings ? (
        <section className="flex flex-col gap-2">
          <GroupLabel>更新源策略</GroupLabel>
          <GroupCard className="divide-y-0">
            <div className="px-4 pt-3.5 pb-1">
              <p className="text-[14px] font-medium text-fg">首选更新源</p>
              <p className="mt-0.5 text-[12px] text-muted">
                自动择优会同时查询两个源，选择拥有最新版本且响应最快的镜像下载。
              </p>
              <div className="mt-2.5">
                <SelectDropdown
                  value={settings.channel}
                  aria_label="首选更新源"
                  options={[
                    { value: "auto", label: "自动择优（GitHub + Gitee）" },
                    { value: "gitee", label: "Gitee 镜像（国内通常更快）" },
                    { value: "github", label: "GitHub Release（官方源）" },
                  ]}
                  onChange={handleChannelChange}
                />
              </div>
            </div>
            <SettingRow
              label="失败自动回退"
              description="首选镜像下载失败时，自动切换到拥有同一版本和签名的其它镜像。"
              trailing={
                <Switch
                  checked={settings.autoFallback}
                  aria_label="失败自动回退"
                  onCheckedChange={(checked) =>
                    void persistSettings({ ...settings, autoFallback: checked })
                  }
                />
              }
            />
            <SettingRow
              label="启动时自动检查更新"
              description="默认关闭以保持本地优先；开启后仅在缓存超过 6 小时时请求一次更新源。"
              trailing={
                <Switch
                  checked={settings.autoCheck}
                  aria_label="启动时自动检查更新"
                  onCheckedChange={(checked) =>
                    void persistSettings({ ...settings, autoCheck: checked })
                  }
                />
              }
            />
          </GroupCard>

          <div className="mt-2">
            <GroupLabel>仓库配置（owner/repo）</GroupLabel>
            <GroupCard className="flex flex-col gap-3 px-4 py-3.5">
              <div>
                <p className="mb-1.5 text-[12.5px] font-medium text-fg-soft">GitHub 仓库</p>
                <TextInput
                  value={repoInputs.githubRepo}
                  placeholder="Zhun-Xi/AI-Bulter"
                  onChange={(event) =>
                    setRepoInputs((prev) => ({ ...prev, githubRepo: event.target.value }))
                  }
                  onBlur={() => handleRepoBlur("githubRepo")}
                />
              </div>
              <div>
                <p className="mb-1.5 text-[12.5px] font-medium text-fg-soft">Gitee 仓库</p>
                <TextInput
                  value={repoInputs.giteeRepo}
                  placeholder="zhun-xi/ai-bulter"
                  onChange={(event) =>
                    setRepoInputs((prev) => ({ ...prev, giteeRepo: event.target.value }))
                  }
                  onBlur={() => handleRepoBlur("giteeRepo")}
                />
              </div>
              <p className="text-[12px] leading-relaxed text-muted">
                只读取 Release 中上传的安装包与同名 <code>.sig</code> 签名，不下载仓库源码压缩包。修改仓库名后请重新点击「检查更新」。
              </p>
            </GroupCard>
          </div>
        </section>
      ) : null}

      <section className="flex flex-col gap-2">
        <GroupLabel>更新状态</GroupLabel>
        <div className="rounded-card bg-surface px-4 py-4 shadow-card">
          {isChecking && !result ? (
            <div className="flex items-center gap-2.5 py-4 text-[13px] text-fg-soft">
              <Loader2 size={16} className="animate-spin text-accent" />
              正在查询 GitHub / Gitee 最新正式版本…
            </div>
          ) : result?.hasUpdate && bestCandidate ? (
            <div className="flex flex-col gap-3">
              <div className="flex items-start justify-between gap-3">
                <div>
                  <p className="text-[15px] font-semibold text-fg">
                    发现新版本 v{result.bestVersion}
                  </p>
                  <p className="mt-1 text-[12.5px] text-fg-soft">
                    {bestCandidate.title} · 安装包 {formatBytes(bestCandidate.sizeBytes)}
                  </p>
                </div>
                <span className="shrink-0 rounded-full bg-accent-soft px-2.5 py-1 text-[11.5px] font-medium text-accent">
                  新版本
                </span>
              </div>

              <div className="flex flex-wrap gap-1.5">
                {bestMirrors.map((mirror) => (
                  <span
                    key={mirror.channel}
                    className="inline-flex items-center gap-1 rounded-full bg-hover px-2.5 py-1 text-[11.5px] text-fg-soft"
                  >
                    <GitBranch size={11} />
                    {channelLabel(mirror.channel)} · {mirror.latencyMs} ms
                    {mirror.channel === result.preferredChannel ? " · 首选" : ""}
                  </span>
                ))}
              </div>

              {download.phase !== "idle" ? (
                <div className="rounded-control bg-fg/[0.04] px-3.5 py-3">
                  <div className="flex items-center justify-between text-[12.5px]">
                    <span className="font-medium text-fg">
                      {download.phase === "done"
                        ? "安装包已下载并通过签名校验"
                        : download.phase === "verifying"
                          ? "正在校验 Minisign 签名…"
                          : `正在从 ${channelLabel(download.channel)} 下载…`}
                    </span>
                    {download.phase === "downloading" ? (
                      <span className="tabular-nums text-fg-soft">
                        {download.percent.toFixed(0)}%
                        {download.bytesPerSec > 0 ? ` · ${formatSpeed(download.bytesPerSec)}` : ""}
                      </span>
                    ) : download.phase === "done" ? (
                      <CheckCircle2 size={16} className="text-accent" />
                    ) : null}
                  </div>
                  {download.phase !== "done" ? (
                    <div className="mt-2 h-1.5 overflow-hidden rounded-full bg-line">
                      <div
                        className="h-full rounded-full bg-accent transition-[width] duration-200"
                        style={{
                          width: `${download.phase === "verifying" ? 100 : Math.max(3, download.percent)}%`,
                        }}
                      />
                    </div>
                  ) : null}
                  {download.notice ? (
                    <p className="mt-2 text-[12px] text-fg-soft">{download.notice}</p>
                  ) : null}
                  {download.phase === "downloading" || download.phase === "verifying" ? (
                    <div className="mt-2.5 flex justify-end">
                      <Button size="sm" variant="ghost" onClick={handleCancelDownload}>
                        取消下载
                      </Button>
                    </div>
                  ) : null}
                </div>
              ) : null}

              <div className="flex flex-wrap items-center gap-2">
                {canInstall ? (
                  <Button
                    size="sm"
                    variant="primary"
                    disabled={isInstalling}
                    onClick={() => void handleInstall()}
                  >
                    {isInstalling ? <Loader2 size={14} className="animate-spin" /> : <Download size={14} />}
                    {isAndroid ? "安装 APK" : "安装并重启"}
                  </Button>
                ) : (
                  <Button
                    size="sm"
                    variant="primary"
                    disabled={download.phase !== "idle"}
                    onClick={() => void handleStartDownload()}
                  >
                    {download.phase !== "idle" ? (
                      <Loader2 size={14} className="animate-spin" />
                    ) : (
                      <Download size={14} />
                    )}
                    下载更新
                  </Button>
                )}
                {canInstall && download.phase === "done" ? (
                  <Button size="sm" variant="secondary" onClick={() => void handleStartDownload()}>
                    重新下载
                  </Button>
                ) : null}
                {bestReleaseUrl ? (
                  <Button
                    size="sm"
                    variant="ghost"
                    onClick={() => void openAppUpdateRelease(bestReleaseUrl)}
                  >
                    <ExternalLink size={14} />
                    发布页
                  </Button>
                ) : null}
              </div>

              <p className="flex items-start gap-1.5 text-[12px] leading-relaxed text-muted">
                <ShieldCheck size={13} className="mt-0.5 shrink-0" />
                {isAndroid
                  ? "APK 下载后将先验证官方签名与版本绑定，再调起系统安装器（需允许「安装未知来源应用」）。"
                  : "安装前会再次验证签名，安装过程由官方安装器接管并自动重启应用。"}
              </p>
            </div>
          ) : result && result.candidates.length === 0 ? (
            <div className="flex flex-col gap-2.5 py-1">
              <p className="text-[14px] font-medium text-fg">
                暂时无法获取正式版本信息
              </p>
              <p className="text-[12.5px] leading-relaxed text-fg-soft">
                如果仓库尚未公开或还没发布第一个 Release，这是正常的。你也可以稍后再检查，或直接前往发布页查看。
              </p>
              <div className="flex flex-wrap gap-2 pt-1">
                <Button
                  size="sm"
                  variant="secondary"
                  onClick={() => void openAppUpdateRelease("https://github.com/Zhun-Xi/AI-Bulter/releases")}
                >
                  <ExternalLink size={13} />
                  GitHub Releases
                </Button>
              </div>
            </div>
          ) : result ? (
            <div className="py-1 text-[13.5px] text-fg-soft">
              当前已是最新版本（v{result.currentVersion}）。
            </div>
          ) : (
            <p className="py-2 text-[13px] text-muted">
              点击「检查更新」查询最新正式版。未开启自动检查时不会主动联网。
            </p>
          )}
        </div>
      </section>

      {result && result.channelStatuses.length > 0 ? (
        <section className="flex flex-col gap-2">
          <GroupLabel>更新源状态</GroupLabel>
          <GroupCard>
            {result.channelStatuses.map((status) => (
              <SettingRow
                key={status.channel}
                icon={<GitBranch size={16} />}
                label={channelLabel(status.channel)}
                description={
                  status.ok
                    ? `最新正式版 ${status.version ?? "—"}`
                    : status.message ?? "查询失败"
                }
                trailing={
                  status.ok ? (
                    <span className="text-[12.5px] text-fg-soft">
                      {status.latencyMs ?? 0} ms
                    </span>
                  ) : (
                    <span className="text-[12px] text-danger">不可用</span>
                  )
                }
              />
            ))}
          </GroupCard>
        </section>
      ) : null}

      {bestCandidate?.notes?.trim() ? (
        <section className="flex flex-col gap-2">
          <GroupLabel>更新日志</GroupLabel>
          <div className="rounded-card bg-surface px-4 py-3.5 text-[13.5px] leading-relaxed shadow-card">
            <MarkdownContent content={bestCandidate.notes} />
          </div>
        </section>
      ) : null}

      {result?.bestVersion && !result.hasUpdate ? (
        <button
          type="button"
          onClick={() => navigate("/settings/about")}
          className="px-1 text-left text-[12px] text-muted hover:text-fg"
        >
          查看「关于」页了解版本详情
        </button>
      ) : null}
    </SettingsDetailLayout>
  );
}

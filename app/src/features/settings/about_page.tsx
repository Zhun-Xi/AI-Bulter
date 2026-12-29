import { useEffect, useState } from "react";
import { Link } from "react-router-dom";
import { Copy, Download } from "lucide-react";
import { getAppMeta } from "@/api/app_api";
import type { AppMeta } from "@/types/domain";
import { useAppStore } from "@/stores/app_store";
import { Button } from "@/ui/primitives/button";
import { GroupCard, GroupLabel, SettingRow } from "@/ui/primitives/surface";
import { SettingsDetailLayout } from "./settings_page";

function formatPlatform(platform: string): string {
  if (platform.startsWith("win")) {
    return "Windows";
  }
  if (platform.startsWith("mac") || platform === "darwin") {
    return "macOS";
  }
  if (platform.startsWith("linux")) {
    return "Linux";
  }
  return platform;
}

/** 关于：版本、数据目录（只读可复制）与平台。 */
export function AboutPage() {
  const pushToast = useAppStore((state) => state.pushToast);
  const [app_meta, setAppMeta] = useState<AppMeta | null>(null);
  const [is_loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  async function load(): Promise<void> {
    setLoading(true);
    setError(null);
    try {
      setAppMeta(await getAppMeta());
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "读取应用信息失败");
    } finally {
      setLoading(false);
    }
  }

  useEffect(() => {
    void load();
  }, []);

  async function handleCopy(): Promise<void> {
    if (!app_meta) {
      return;
    }
    try {
      await navigator.clipboard.writeText(app_meta.dataDir);
      pushToast("已复制数据目录路径");
    } catch {
      pushToast("复制失败，请手动选中路径复制", "error");
    }
  }

  return (
    <SettingsDetailLayout title="关于" description="本地优先的个人 AI 助手。">
      {is_loading ? (
        <p className="py-8 text-center text-[13px] text-muted">正在读取应用信息…</p>
      ) : error ? (
        <div className="flex flex-col items-start gap-2 rounded-card bg-danger-soft px-4 py-3">
          <p className="text-[13px] text-danger">{error}</p>
          <Button size="sm" variant="secondary" onClick={() => void load()}>
            重试
          </Button>
        </div>
      ) : app_meta ? (
        <>
          <section className="flex flex-col gap-2">
            <GroupLabel>应用信息</GroupLabel>
            <GroupCard>
              <SettingRow label="版本" trailing={<span className="text-[14px] text-fg-soft">{app_meta.version}</span>} />
              <SettingRow
                label="平台"
                trailing={
                  <span className="text-[14px] text-fg-soft">{formatPlatform(app_meta.platform)}</span>
                }
              />
              <SettingRow
                label="软件更新"
                icon={<Download size={17} />}
                trailing={
                  <Link
                    to="/settings/update"
                    className="text-[13.5px] font-medium text-accent hover:underline"
                  >
                    检查更新
                  </Link>
                }
              />
            </GroupCard>
          </section>

          <section className="flex flex-col gap-2">
            <GroupLabel>数据</GroupLabel>
            <GroupCard className="px-4 py-3">
              <p className="text-[13px] text-muted">数据目录</p>
              <p className="mt-1 select-all break-all font-mono text-[12.5px] text-fg">
                {app_meta.dataDir}
              </p>
              <Button size="sm" variant="secondary" className="mt-2.5" onClick={() => void handleCopy()}>
                <Copy size={13} />
                复制
              </Button>
            </GroupCard>
          </section>

          <p className="px-1 text-[12.5px] leading-relaxed text-muted">
            AI-Bulter 是本地优先的个人 AI 助手：会话、记忆与日程都留在你自己的设备上。
          </p>
        </>
      ) : null}
    </SettingsDetailLayout>
  );
}

import { useEffect, useState } from "react";
import { Copy } from "lucide-react";
import type { AppMeta } from "@/types/domain";
import { getAppMeta } from "@/api/app_api";
import { readErrorMessage, useAppStore } from "@/stores/app_store";
import { Button } from "@/shared/ui/button";

/** 平台名称按用户熟悉的规范大小写展示。 */
function formatPlatform(platform: string): string {
  const value = platform.trim();
  const known: Record<string, string> = {
    windows: "Windows",
    macos: "macOS",
    darwin: "macOS",
    linux: "Linux",
  };
  return known[value.toLowerCase()] ?? value;
}

export function AboutPage() {
  const pushToast = useAppStore((state) => state.pushToast);
  const [app_meta, setAppMeta] = useState<AppMeta | null>(null);
  const [is_loading, setLoading] = useState(true);
  const [error_message, setErrorMessage] = useState<string | null>(null);

  async function loadMeta(): Promise<void> {
    setLoading(true);
    setErrorMessage(null);
    try {
      const meta = await getAppMeta();
      setAppMeta(meta);
    } catch (error) {
      setErrorMessage(readErrorMessage(error, "读取应用信息失败"));
    } finally {
      setLoading(false);
    }
  }

  useEffect(() => {
    void loadMeta();
  }, []);

  async function handleCopyPath(): Promise<void> {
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
    <div className="mx-auto w-full max-w-[880px]">
      <section className="rounded-panel border border-line bg-bg p-5 shadow-card md:p-6">
        <div className="flex flex-col gap-1">
          <h2 className="text-[15px] font-medium tracking-[-0.01em] text-fg">关于</h2>
          <p className="text-[12px] text-muted">本地优先的个人 AI 助手。</p>
        </div>

        {is_loading ? (
          <p className="mt-4 text-[13px] text-muted">正在读取应用信息…</p>
        ) : null}

        {!is_loading && error_message ? (
          <div className="mt-4 flex flex-col items-start gap-3 rounded-card border border-line bg-canvas p-4">
            <p className="text-[13px] text-danger">{error_message}</p>
            <Button size="sm" className="max-md:h-11" onClick={() => void loadMeta()}>
              重试
            </Button>
          </div>
        ) : null}

        {!is_loading && !error_message && app_meta ? (
          <dl className="mt-4 text-[13px]">
            <div className="flex items-center justify-between gap-4 border-b border-line/70 py-2.5">
              <dt className="shrink-0 text-[12px] text-muted">版本</dt>
              <dd className="font-medium text-fg">{app_meta.version}</dd>
            </div>
            <div className="flex items-start justify-between gap-4 border-b border-line/70 py-2.5">
              <dt className="shrink-0 text-[12px] text-muted">数据目录</dt>
              <dd className="flex min-w-0 items-start justify-end gap-2">
                <span className="min-w-0 select-all break-all text-right font-mono text-[11.5px] leading-relaxed text-fg">
                  {app_meta.dataDir}
                </span>
                <Button
                  size="sm"
                  variant="secondary"
                  className="max-md:h-11"
                  onClick={() => void handleCopyPath()}
                >
                  <Copy size={14} />
                  复制
                </Button>
              </dd>
            </div>
            <div className="flex items-center justify-between gap-4 py-2.5 last:border-0">
              <dt className="shrink-0 text-[12px] text-muted">平台</dt>
              <dd className="font-medium text-fg">{formatPlatform(app_meta.platform)}</dd>
            </div>
          </dl>
        ) : null}

        <p className="mt-4 text-[12.5px] leading-relaxed text-muted">
          AI-Bulter 是本地优先的个人 AI 助手：会话、记忆与日程都留在你自己的设备上。
        </p>
      </section>
    </div>
  );
}

import { useNavigate } from "react-router-dom";
import { ChevronDown, Loader2, Plug } from "lucide-react";
import type {
  MemoryEmbeddingStatus,
  MemoryEvidencePolicy,
  MemoryEvidenceUsage,
  MemorySettings,
  MemoryStats,
} from "@/types/domain";
import { cn } from "@/shared/lib/cn";
import {
  describeCollapsedStatus,
  describeEmbeddingProgress,
  formatMegabytes,
  progressPercent,
} from "@/shared/lib/embedding_progress";
import { Button } from "@/ui/primitives/button";
import { Collapse } from "@/ui/primitives/collapse";
import { Switch } from "@/ui/primitives/switch";

const EVIDENCE_POLICY_OPTIONS: { value: MemoryEvidencePolicy; label: string }[] = [
  { value: "all", label: "全部保存" },
  { value: "none", label: "全部不保存" },
  { value: "ai", label: "交给 AI 判断" },
];

const EVIDENCE_POLICY_HINTS: Record<MemoryEvidencePolicy, string> = {
  all: "每条记忆都保存当时的用户提示词与附件副本，占用空间最大。",
  none: "不再保存任何原始依据；已有的不会自动删除。",
  ai: "由 AI 判断哪些内容值得留作依据，通常只保存关键对话。",
};

const EMBEDDING_STATE_LABEL: Record<MemoryEmbeddingStatus["state"], string> = {
  notLoaded: "未加载",
  loading: "加载中",
  ready: "已就绪",
  failed: "加载失败",
};

export interface MemorySettingsPanelProps {
  is_expanded: boolean;
  on_toggle: () => void;
  stats: MemoryStats | null;
  embedding: MemoryEmbeddingStatus | null;
  settings: MemorySettings | null;
  evidence_usage: MemoryEvidenceUsage | null;
  is_memory_enabled: boolean;
  is_loading_embedding: boolean;
  on_load_embedding: () => void;
  on_import: (kind: "zip" | "folder") => void;
  on_toggle_auto_recall: (enabled: boolean) => void;
  on_change_evidence_policy: (policy: MemoryEvidencePolicy) => void;
}

/**
 * 记忆设置：统计、向量模型、自动召回与原始依据策略。
 *
 * 手机上默认折叠——列表才是主内容；下载中/失败会自动展开，
 * 折叠态的标题行也能看到状态。
 */
export function MemorySettingsPanel({
  is_expanded,
  on_toggle,
  stats,
  embedding,
  settings,
  evidence_usage,
  is_memory_enabled,
  is_loading_embedding,
  on_load_embedding,
  on_import,
  on_toggle_auto_recall,
  on_change_evidence_policy,
}: MemorySettingsPanelProps) {
  const navigate = useNavigate();
  const collapsed_status = describeCollapsedStatus(embedding);
  const percent = embedding ? progressPercent(embedding) : 0;
  const description = embedding ? describeEmbeddingProgress(embedding) : null;
  const is_loading = embedding?.state === "loading";

  return (
    <div className="flex flex-col gap-2">
      <button
        type="button"
        aria-expanded={is_expanded}
        onClick={on_toggle}
        className={cn(
          "flex w-full touch:min-h-12 items-center gap-2 rounded-card bg-surface px-4 py-3 text-left shadow-card",
          "transition-colors hover:bg-surface/90",
          collapsed_status?.tone === "danger" && "text-danger",
        )}
      >
        <span className="min-w-0 flex-1">
          <span className="block text-[15px] font-medium text-fg">记忆设置</span>
          <span
            className={cn(
              "block truncate text-[12.5px]",
              collapsed_status?.tone === "danger" ? "text-danger" : "text-muted",
            )}
          >
            {collapsed_status?.text ?? "统计 · 向量模型 · 自动召回 · 原始依据"}
          </span>
        </span>
        {is_loading ? (
          <span className="shrink-0 rounded-pill bg-accent-soft px-2 py-0.5 text-[11.5px] text-accent">
            {percent}%
          </span>
        ) : null}
        <ChevronDown
          size={16}
          className={cn(
            "shrink-0 text-muted transition-transform duration-[var(--duration-quick)]",
            is_expanded && "rotate-180",
          )}
        />
      </button>

      {/* 失败卡片放在折叠区之外：折叠态也要看得到「加载失败」。 */}
      {embedding?.state === "failed" ? (
        <div className="flex flex-col gap-2 rounded-card bg-danger-soft px-4 py-3">
          <p className="text-[13.5px] font-medium text-danger">向量模型加载失败</p>
          <p className="break-words text-[12.5px] text-danger/90">{embedding.error}</p>
          <Button
            size="sm"
            variant="secondary"
            className="max-md:w-full sm:self-start"
            onClick={on_load_embedding}
          >
            重试加载
          </Button>
        </div>
      ) : null}

      <Collapse open={is_expanded}>
        <div className="flex flex-col gap-3">
          <StatsStrip stats={stats} />

          {/* 向量模型 */}
          <div className="flex flex-col gap-2 rounded-card bg-surface p-4 shadow-card">
            <div className="flex flex-wrap items-center gap-2">
              <h3 className="text-[14px] font-medium text-fg">向量模型</h3>
              {embedding ? (
                <span
                  className={cn(
                    "rounded-pill px-2 py-0.5 text-[11.5px]",
                    embedding.state === "ready"
                      ? "bg-accent-soft text-accent"
                      : embedding.state === "failed"
                        ? "bg-danger-soft text-danger"
                        : "bg-hover text-fg-soft",
                  )}
                >
                  {EMBEDDING_STATE_LABEL[embedding.state]}
                </span>
              ) : (
                <span className="rounded-pill bg-hover px-2 py-0.5 text-[11.5px] text-fg-soft">
                  读取中
                </span>
              )}
            </div>

            <dl className="grid grid-cols-[auto_minmax(0,1fr)] gap-x-3 gap-y-1 text-[12.5px]">
              <dt className="text-muted">模型</dt>
              <dd className="min-w-0 break-all text-fg">{embedding?.model ?? "未知模型"}</dd>
              <dt className="text-muted">维度</dt>
              <dd className="text-fg">{embedding?.dim ?? "—"}</dd>
              {embedding?.cacheDir ? (
                <>
                  <dt className="text-muted">缓存目录</dt>
                  <dd className="min-w-0 break-all text-fg-soft">{embedding.cacheDir}</dd>
                </>
              ) : null}
              {embedding?.error ? (
                <>
                  <dt className="text-muted">失败原因</dt>
                  <dd className="min-w-0 break-all text-danger">{embedding.error}</dd>
                </>
              ) : null}
            </dl>

            {embedding?.state === "notLoaded" && !is_loading ? (
              <p className="text-[12.5px] leading-relaxed text-fg-soft">
                {embedding.cacheReady
                  ? `本地向量模型 ${embedding.model} 已缓存，点一下加载即可，无需重新下载。`
                  : "首次使用记忆需要下载约 465MB 的向量模型。下载不会自动触发：对话首次遇到记忆能力未就绪时，会先询问你是否下载。"}
              </p>
            ) : null}

            {is_loading ? (
              <div className="flex flex-col gap-1.5">
                <p className="text-[12.5px] text-fg">
                  {embedding?.phase === "loading"
                    ? "正在加载模型到内存…"
                    : `正在准备模型文件 · ${percent}%`}
                </p>
                {embedding?.phase === "loading" ? null : (
                  <div className="h-1.5 w-full overflow-hidden rounded-pill bg-hover">
                    <div
                      key={embedding?.currentFile ?? "idle"}
                      className={cn(
                        "h-full rounded-pill bg-accent",
                        percent > 0 ? "transition-[width] duration-200" : "transition-none",
                      )}
                      style={{ width: `${percent}%` }}
                    />
                  </div>
                )}
                <p className="min-w-0 truncate text-[11.5px] text-muted">
                  {description ?? "正在准备模型文件"}
                </p>
              </div>
            ) : null}

            <div className="flex flex-wrap gap-2">
              <Button
                size="sm"
                variant="secondary"
                disabled={is_loading || is_loading_embedding}
                className="max-md:w-full"
                onClick={on_load_embedding}
              >
                {is_loading || is_loading_embedding ? (
                  <>
                    <Loader2 size={13} className="animate-spin" />
                    加载中…
                  </>
                ) : embedding?.state === "ready" ? (
                  "重新加载"
                ) : embedding?.state === "failed" ? (
                  "重试加载"
                ) : embedding?.cacheReady ? (
                  "加载向量模型"
                ) : (
                  "下载并加载向量模型"
                )}
              </Button>
              <Button
                size="sm"
                variant="secondary"
                title="从 zip 压缩包导入模型文件，无需联网下载"
                className="max-md:w-full"
                onClick={() => on_import("zip")}
              >
                从 zip 导入
              </Button>
              <Button
                size="sm"
                variant="secondary"
                title="从包含模型文件的文件夹导入（需含 model.onnx 等 5 个文件）"
                className="max-md:w-full"
                onClick={() => on_import("folder")}
              >
                从文件夹导入
              </Button>
            </div>
          </div>

          {/* 自动召回与原始依据 */}
          <div className="flex flex-col gap-3 rounded-card bg-surface p-4 shadow-card">
            <div className="flex items-start gap-3">
              <div className="min-w-0 flex-1">
                <p className="text-[14px] text-fg">自动召回</p>
                <p className="mt-0.5 text-[12.5px] leading-relaxed text-muted">
                  每次请求前按当前消息检索相关记忆并注入对话。自动召回与内置记忆库开关相互独立。
                </p>
              </div>
              <Switch
                aria_label="自动召回"
                checked={settings?.autoRecallEnabled ?? false}
                onCheckedChange={on_toggle_auto_recall}
              />
            </div>

            <div className="border-t border-line pt-3">
              <p className="text-[14px] text-fg">原始依据保存策略</p>
              <div
                role="radiogroup"
                aria-label="原始依据保存策略"
                className="mt-2 flex flex-col gap-1.5 sm:flex-row sm:flex-wrap"
              >
                {EVIDENCE_POLICY_OPTIONS.map((option) => (
                  <button
                    key={option.value}
                    type="button"
                    role="radio"
                    aria-checked={settings?.evidencePolicy === option.value}
                    onClick={() => on_change_evidence_policy(option.value)}
                    className={cn(
                      "flex min-h-11 flex-1 items-center justify-center rounded-control px-3 py-2 text-[13px]",
                      "transition-colors duration-[var(--duration-instant)]",
                      settings?.evidencePolicy === option.value
                        ? "bg-accent text-accent-fg"
                        : "bg-hover text-fg-soft hover:text-fg",
                    )}
                  >
                    {option.label}
                  </button>
                ))}
              </div>
              <p className="mt-2 text-[12px] leading-relaxed text-muted">
                {EVIDENCE_POLICY_HINTS[settings?.evidencePolicy ?? "ai"]}
              </p>
              {evidence_usage ? (
                <p className="mt-2 text-[12px] text-muted">
                  已占用 {formatMegabytes(evidence_usage.bytes)} MB · {evidence_usage.records}{" "}
                  份原始依据 · {evidence_usage.files} 个文件
                  {settings?.evidencePolicy === "none" ? "（当前策略不会继续增长）" : ""}
                </p>
              ) : null}
            </div>

            <div className="border-t border-line pt-3">
              <div className="flex flex-wrap items-center gap-2">
                <p className="text-[14px] text-fg">AI 记忆写入</p>
                <span
                  className={cn(
                    "rounded-pill px-2 py-0.5 text-[11.5px]",
                    is_memory_enabled
                      ? "bg-accent-soft text-accent"
                      : "bg-hover text-fg-soft",
                  )}
                >
                  {is_memory_enabled ? "已启用" : "已停用"}
                </span>
              </div>
              <p className="mt-1 text-[12.5px] leading-relaxed text-muted">
                {is_memory_enabled
                  ? "AI 可以在对话中检索、新增、更新和删除记忆；删除需要逐次确认。"
                  : "内置记忆服务器已停用，AI 不会写入或检索记忆。可在 MCP 页重新启用。"}
              </p>
              <Button
                size="sm"
                variant="secondary"
                className="mt-2 max-sm:min-h-11 max-sm:w-full"
                onClick={() => navigate("/settings/mcp")}
              >
                <Plug size={13} />
                管理 MCP
              </Button>
            </div>
          </div>
        </div>
      </Collapse>
    </div>
  );
}

function StatsStrip({ stats }: { stats: MemoryStats | null }) {
  const cells = [
    { label: "总数", value: stats ? String(stats.total) : "—" },
    { label: "活跃", value: stats ? String(stats.active) : "—" },
    { label: "归档", value: stats ? String(stats.archived) : "—" },
    { label: "本周新增", value: stats ? String(stats.addedThisWeek) : "—" },
    { label: "最近更新", value: stats?.lastUpdatedAt ? formatShortDate(stats.lastUpdatedAt) : "暂无" },
  ];
  return (
    <div className="grid grid-cols-2 gap-2 sm:grid-cols-3 lg:grid-cols-5">
      {cells.map((cell) => (
        <div key={cell.label} className="rounded-card bg-surface px-3 py-2.5 shadow-card">
          <p className="text-[11.5px] text-muted">{cell.label}</p>
          <p className="mt-0.5 truncate text-[16px] font-medium text-fg">{cell.value}</p>
        </div>
      ))}
    </div>
  );
}

function formatShortDate(timestamp: number): string {
  const date = new Date(timestamp);
  return `${date.getMonth() + 1}月${date.getDate()}日`;
}

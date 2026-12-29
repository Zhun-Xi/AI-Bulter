import { useNavigate } from "react-router-dom";
import { AlertCircle, Brain, ChevronRight, Download, Plug } from "lucide-react";
import type {
  MemoryEmbeddingStatus,
  MemoryEvidencePolicy,
  MemoryEvidenceUsage,
  MemorySettings,
  MemoryStats,
} from "@/types/domain";
import { cn } from "@/shared/lib/cn";
import {
  describeEmbeddingProgress,
  formatMegabytes,
  progressPercent,
} from "@/shared/lib/embedding_progress";
import { Badge } from "@/ui/primitives/badge";
import { Button } from "@/ui/primitives/button";
import { PillTrack, type PillItem } from "@/ui/primitives/pill_track";
import { Sheet } from "@/ui/primitives/sheet";
import { Switch } from "@/ui/primitives/switch";

const EVIDENCE_POLICY_OPTIONS: PillItem<MemoryEvidencePolicy>[] = [
  { value: "all", label: "全部保存" },
  { value: "ai", label: "交给 AI 判断" },
  { value: "none", label: "全部不保存" },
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

export interface MemoryStatusBannerProps {
  embedding: MemoryEmbeddingStatus | null;
  pending_count: number;
  on_open_cleanup: () => void;
}

/**
 * 仅在需要用户注意时展示的紧凑状态条：模型失败 / 下载中 / 向量待重建 / 原始依据待清理。
 * 一切正常时返回 null，不占据主列表首屏空间。
 */
export function MemoryStatusBanner({
  embedding,
  pending_count,
  on_open_cleanup,
}: MemoryStatusBannerProps) {
  const navigate = useNavigate();
  const is_loading = embedding?.state === "loading";
  const is_downloading = is_loading && embedding?.phase === "downloading";
  const percent = embedding ? progressPercent(embedding) : 0;
  const description = embedding ? describeEmbeddingProgress(embedding) : null;
  const has_mismatch = Boolean(embedding && embedding.mismatchedMemoryCount > 0);
  const is_failed = embedding?.state === "failed";

  if (!is_failed && !is_downloading && !has_mismatch && pending_count === 0) {
    return null;
  }

  return (
    <div className="flex flex-col gap-2">
      {is_failed ? (
        <div className="flex flex-wrap items-center gap-3 rounded-card bg-danger-soft px-4 py-3">
          <AlertCircle size={16} className="shrink-0 text-danger" aria-hidden="true" />
          <div className="min-w-0 flex-1">
            <p className="text-[13.5px] font-medium text-danger">
              {embedding?.source === "remote" ? "在线记忆模型异常" : "记忆模型加载失败"}
            </p>
            {embedding?.error ? (
              <p className="mt-0.5 truncate text-[12px] text-danger/90" title={embedding.error}>
                {embedding.error}
              </p>
            ) : null}
          </div>
          <Button
            size="sm"
            variant="secondary"
            className="shrink-0"
            onClick={() => navigate("/settings/model/selection")}
          >
            前往配置
          </Button>
        </div>
      ) : null}

      {is_downloading ? (
        <div className="flex flex-col gap-2 rounded-card bg-surface px-4 py-3 shadow-card">
          <div className="flex items-center gap-2">
            <Download size={15} className="shrink-0 text-accent" aria-hidden="true" />
            <span className="min-w-0 flex-1 truncate text-[13px] font-medium text-fg">
              {description ?? "正在下载本地记忆模型…"}
            </span>
            <span className="shrink-0 tabular-nums text-[12px] font-medium text-accent">
              {percent}%
            </span>
          </div>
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
        </div>
      ) : null}

      {has_mismatch && !is_failed && !is_downloading ? (
        <div className="flex items-center gap-3 rounded-card bg-surface px-4 py-2.5 shadow-card">
          <span className="min-w-0 flex-1 text-[13px] text-fg-soft">
            有 <strong className="font-medium tabular-nums text-fg">{embedding?.mismatchedMemoryCount}</strong>{" "}
            条记忆待重建向量，以启用语义搜索
          </span>
          <Button
            size="sm"
            variant="secondary"
            className="shrink-0"
            onClick={() => navigate("/settings/model/selection")}
          >
            前往处理
          </Button>
        </div>
      ) : null}

      {pending_count > 0 ? (
        <div className="flex items-center gap-3 rounded-card bg-surface px-4 py-2.5 shadow-card">
          <span className="min-w-0 flex-1 text-[13px] text-fg">
            有 <strong className="font-medium tabular-nums">{pending_count}</strong> 份原始依据待处理
          </span>
          <Button size="sm" variant="secondary" className="shrink-0" onClick={on_open_cleanup}>
            处理
          </Button>
        </div>
      ) : null}
    </div>
  );
}

export interface MemorySettingsSheetProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  stats: MemoryStats | null;
  embedding: MemoryEmbeddingStatus | null;
  settings: MemorySettings | null;
  evidence_usage: MemoryEvidenceUsage | null;
  is_memory_enabled: boolean;
  on_toggle_auto_recall: (enabled: boolean) => void;
  on_change_evidence_policy: (policy: MemoryEvidencePolicy) => void;
}

/**
 * 记忆设置工作表（Sheet）：统计概览、记忆模型状态入口、自动召回与原始依据策略。
 */
export function MemorySettingsSheet({
  open,
  onOpenChange,
  stats,
  embedding,
  settings,
  evidence_usage,
  is_memory_enabled,
  on_toggle_auto_recall,
  on_change_evidence_policy,
}: MemorySettingsSheetProps) {
  const navigate = useNavigate();
  const percent = embedding ? progressPercent(embedding) : 0;
  const description = embedding ? describeEmbeddingProgress(embedding) : null;
  const is_loading = embedding?.state === "loading";
  const is_downloading = is_loading && embedding?.phase === "downloading";

  const model_subtitle = !embedding
    ? "正在读取记忆模型状态…"
    : embedding.source === "remote"
      ? embedding.model
        ? `${embedding.providerName ? `${embedding.providerName} · ` : ""}${embedding.model}${embedding.dim > 0 ? `（${embedding.dim} 维）` : ""}`
        : "未选择在线词嵌入模型"
      : is_downloading && description
        ? description
        : `本地内置 · ${embedding.model}（${embedding.dim} 维）`;

  return (
    <Sheet
      open={open}
      onOpenChange={onOpenChange}
      title="记忆设置"
      desktop_width_class="max-w-[500px]"
    >
      <div className="flex flex-col gap-4 px-5 pb-5 pt-2">
        <StatsStrip stats={stats} />

        {/* 记忆模型状态入口 */}
        <button
          type="button"
          onClick={() => {
            onOpenChange(false);
            navigate("/settings/model/selection");
          }}
          className="flex w-full flex-col gap-2 rounded-control bg-fg/[0.045] px-3.5 py-3 text-left transition-colors duration-[var(--duration-instant)] hover:bg-fg/[0.075]"
        >
          <div className="flex w-full items-center gap-3">
            <span className="inline-flex size-8 shrink-0 items-center justify-center rounded-[9px] bg-accent-soft text-accent">
              <Brain size={16} />
            </span>
            <span className="min-w-0 flex-1">
              <span className="flex items-center gap-1.5">
                <span className="text-[14px] font-medium text-fg">记忆模型</span>
                {embedding ? (
                  <Badge
                    tone={
                      embedding.state === "ready"
                        ? "accent"
                        : embedding.state === "failed"
                          ? "danger"
                          : "neutral"
                    }
                  >
                    {is_downloading
                      ? `下载中 ${percent}%`
                      : EMBEDDING_STATE_LABEL[embedding.state]}
                  </Badge>
                ) : null}
              </span>
              <span className="mt-0.5 block truncate text-[12px] text-fg-soft">
                {model_subtitle}
              </span>
              {embedding && embedding.mismatchedMemoryCount > 0 ? (
                <span className="mt-0.5 block text-[11.5px] text-accent">
                  有 {embedding.mismatchedMemoryCount} 条记忆待重建向量，前往模型配置处理
                </span>
              ) : null}
            </span>
            <span className="shrink-0 text-[12px] text-muted">管理</span>
            <ChevronRight size={16} className="shrink-0 text-muted" aria-hidden="true" />
          </div>

          {is_downloading ? (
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
          ) : null}
        </button>

        {/* 自动召回 */}
        <div className="flex items-start gap-3 border-t border-line pt-4">
          <div className="min-w-0 flex-1">
            <p className="text-[14px] font-medium text-fg">自动召回</p>
            <p className="mt-0.5 text-[12.5px] leading-relaxed text-muted">
              每次请求前按当前消息检索相关记忆并注入对话。与内置记忆库开关相互独立。
            </p>
          </div>
          <Switch
            aria_label="自动召回"
            checked={settings?.autoRecallEnabled ?? false}
            onCheckedChange={on_toggle_auto_recall}
          />
        </div>

        {/* 原始依据保存策略（使用 PillTrack） */}
        <div className="border-t border-line pt-4">
          <p className="text-[14px] font-medium text-fg">原始依据保存策略</p>
          <PillTrack
            aria_label="原始依据保存策略"
            value={settings?.evidencePolicy ?? "ai"}
            items={EVIDENCE_POLICY_OPTIONS}
            onChange={on_change_evidence_policy}
            size="sm"
            multiline
            className="mt-2.5 w-full"
          />
          <p className="mt-2 text-[12px] leading-relaxed text-muted">
            {EVIDENCE_POLICY_HINTS[settings?.evidencePolicy ?? "ai"]}
          </p>
          {evidence_usage ? (
            <p className="mt-1.5 tabular-nums text-[12px] text-muted">
              已占用 {formatMegabytes(evidence_usage.bytes)} MB · {evidence_usage.records}{" "}
              份原始依据 · {evidence_usage.files} 个文件
              {settings?.evidencePolicy === "none" ? "（当前策略不会继续增长）" : ""}
            </p>
          ) : null}
        </div>

        {/* AI 记忆写入 */}
        <div className="border-t border-line pt-4">
          <div className="flex items-center justify-between gap-2">
            <div className="flex items-center gap-2">
              <p className="text-[14px] font-medium text-fg">AI 记忆写入</p>
              <Badge tone={is_memory_enabled ? "accent" : "neutral"}>
                {is_memory_enabled ? "已启用" : "已停用"}
              </Badge>
            </div>
            <Button
              size="sm"
              variant="secondary"
              onClick={() => {
                onOpenChange(false);
                navigate("/settings/plugins");
              }}
            >
              <Plug size={13} />
              管理插件
            </Button>
          </div>
          <p className="mt-1.5 text-[12.5px] leading-relaxed text-muted">
            {is_memory_enabled
              ? "AI 可以在对话中检索、新增、更新和删除记忆；删除需要逐次确认。"
              : "内置记忆服务器已停用，AI 不会写入或检索记忆。可在插件页重新启用。"}
          </p>
        </div>
      </div>
    </Sheet>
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
    <div className="grid grid-cols-3 gap-2 sm:grid-cols-5">
      {cells.map((cell) => (
        <div key={cell.label} className="rounded-control bg-fg/[0.045] px-3 py-2">
          <p className="text-[11px] text-muted">{cell.label}</p>
          <p className="mt-0.5 truncate text-[15px] font-medium tabular-nums text-fg">
            {cell.value}
          </p>
        </div>
      ))}
    </div>
  );
}

function formatShortDate(timestamp: number): string {
  const date = new Date(timestamp);
  return `${date.getMonth() + 1}月${date.getDate()}日`;
}

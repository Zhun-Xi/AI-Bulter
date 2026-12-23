import { useEffect, useMemo, useState } from "react";
import { useNavigate } from "react-router-dom";
import {
  Brain,
  Check,
  ChevronRight,
  Download,
  FolderOpen,
  FolderArchive,
  Loader2,
  Plug,
  PlusCircle,
  RefreshCw,
} from "lucide-react";
import type {
  MemoryEmbeddingStatus,
  ModelConfigView,
  TestMemoryEmbeddingResult,
} from "@/types/domain";
import { cn } from "@/shared/lib/cn";
import {
  describeEmbeddingProgress,
  progressPercent,
} from "@/shared/lib/embedding_progress";
import { useAppStore } from "@/stores/app_store";
import { useMemoryEmbeddingStore } from "@/stores/memory_embedding_store";
import { ModelBrandIcon, ProviderBrandIcon } from "@/features/chat/model_brand_icons";
import { Button } from "@/ui/primitives/button";
import { Field, TextInput } from "@/ui/primitives/input";
import { MarqueeText } from "@/ui/primitives/marquee_text";
import { Sheet } from "@/ui/primitives/sheet";

const EMBEDDING_NAME_PATTERN =
  /embed|bge|e5|gte|jina|m3e|nomic|snowflake|voyage|text-embedding/i;

export function isLikelyEmbeddingModel(model_id: string): boolean {
  return EMBEDDING_NAME_PATTERN.test(model_id);
}

/** 根据本地模型真实状态生成统一的状态标签与色阶。 */
export function describeLocalEmbeddingBadge(status: MemoryEmbeddingStatus | null): {
  label: string;
  tone: "accent" | "success" | "danger" | "neutral";
} {
  if (!status) {
    return { label: "读取中", tone: "neutral" };
  }
  const local_state = status.localState ?? status.state;
  if (local_state === "ready") {
    return { label: "已就绪", tone: "success" };
  }
  if (local_state === "loading") {
    if (status.phase === "downloading") {
      return { label: `下载中 ${progressPercent(status)}%`, tone: "accent" };
    }
    return { label: "加载中…", tone: "accent" };
  }
  if (local_state === "failed") {
    return { label: "加载失败", tone: "danger" };
  }
  if (status.cacheReady) {
    return { label: "已缓存", tone: "neutral" };
  }
  return { label: "未下载", tone: "neutral" };
}

export interface LocalEmbeddingSheetProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  status: MemoryEmbeddingStatus | null;
}

/**
 * 本地记忆模型管理工作表：
 * 展示内置 `multilingual-e5-small` 状态、缓存路径与下载进度，
 * 提供下载/加载/重载与 zip/文件夹离线导入。
 */
export function LocalEmbeddingSheet({
  open,
  onOpenChange,
  status,
}: LocalEmbeddingSheetProps) {
  const pushToast = useAppStore((state) => state.pushToast);
  const loadLocal = useMemoryEmbeddingStore((state) => state.loadLocal);
  const importLocal = useMemoryEmbeddingStore((state) => state.importLocal);
  const saveConfig = useMemoryEmbeddingStore((state) => state.saveConfig);
  const is_triggering = useMemoryEmbeddingStore((state) => state.is_triggering_local);
  const is_importing = useMemoryEmbeddingStore((state) => state.is_importing_local);
  const is_saving_config = useMemoryEmbeddingStore((state) => state.is_saving_config);

  const local_state = status?.localState ?? status?.state ?? "notLoaded";
  const local_model = status?.localModel || status?.model || "multilingual-e5-small";
  const local_dim = status?.localDim || status?.dim || 384;
  const local_error = status?.localError ?? (status?.source === "local" ? status.error : null);
  const is_loading = local_state === "loading";
  const is_downloading = is_loading && status?.phase === "downloading";
  const percent = status ? progressPercent(status) : 0;
  const progress_desc = status ? describeEmbeddingProgress(status) : null;
  const badge = describeLocalEmbeddingBadge(status);

  const primary_label = is_loading || is_triggering
    ? is_downloading
      ? `下载中 ${percent}%`
      : "加载中…"
    : local_state === "ready"
      ? "重新加载"
      : local_state === "failed"
        ? "重试加载"
        : status?.cacheReady
          ? "加载模型"
          : "下载并加载模型";

  async function handleSwitchToLocal(): Promise<void> {
    const updated = await saveConfig({ source: "local" });
    if (updated) {
      pushToast("已切换为本地内置记忆模型");
    }
  }

  return (
    <Sheet
      open={open}
      onOpenChange={onOpenChange}
      title="本地记忆模型"
      desktop_width_class="max-w-[500px]"
    >
      <div className="min-h-0 flex-1 overflow-y-auto overscroll-contain px-4 pb-[calc(var(--safe-bottom)+18px)] pt-1">
        <div className="flex flex-col gap-4">
          {/* 模型概览卡片 */}
          <div className="flex flex-col gap-3 rounded-[14px] bg-fg/[0.035] p-3.5">
            <div className="flex items-center gap-2.5">
              <span className="inline-flex size-9 shrink-0 items-center justify-center rounded-[10px] bg-accent-soft text-accent">
                <Brain size={18} />
              </span>
              <div className="min-w-0 flex-1">
                <div className="flex items-center gap-1.5">
                  <MarqueeText
                    text={local_model}
                    className="text-[14.5px] font-medium text-fg"
                  />
                  <span
                    className={cn(
                      "shrink-0 rounded-pill px-2 py-0.5 text-[11px] font-medium leading-none",
                      badge.tone === "success" && "bg-accent-soft text-accent",
                      badge.tone === "accent" && "bg-accent-soft text-accent",
                      badge.tone === "danger" && "bg-danger-soft text-danger",
                      badge.tone === "neutral" && "bg-fg/[0.07] text-fg-soft",
                    )}
                  >
                    {badge.label}
                  </span>
                </div>
                <div className="mt-1 flex flex-wrap items-center gap-1.5 text-[11.5px] text-fg-soft">
                  <span className="tabular-nums">{local_dim} 维</span>
                  <span className="text-muted">·</span>
                  <span>约 465MB</span>
                  <span className="text-muted">·</span>
                  <span>本地离线</span>
                </div>
              </div>
            </div>

            {status?.cacheDir ? (
              <div className="border-t border-line pt-2.5 text-[12px]">
                <span className="text-muted">缓存目录</span>
                <p className="mt-0.5 break-all font-mono text-[11.5px] leading-relaxed text-fg-soft">
                  {status.cacheDir}
                </p>
              </div>
            ) : null}

            {is_loading ? (
              <div className="flex flex-col gap-1.5 border-t border-line pt-2.5">
                <div className="flex items-center justify-between gap-2 text-[12.5px] text-fg">
                  <span>
                    {is_downloading ? "正在下载模型文件" : "正在加载模型到内存…"}
                  </span>
                  {is_downloading ? (
                    <span className="tabular-nums text-accent">{percent}%</span>
                  ) : null}
                </div>
                {is_downloading ? (
                  <div className="h-1.5 w-full overflow-hidden rounded-pill bg-fg/[0.08]">
                    <div
                      key={status?.currentFile ?? "idle"}
                      className={cn(
                        "h-full rounded-pill bg-accent",
                        percent > 0 ? "transition-[width] duration-200" : "transition-none",
                      )}
                      style={{ width: `${percent}%` }}
                    />
                  </div>
                ) : null}
                {progress_desc ? (
                  <p className="truncate text-[11.5px] text-muted">{progress_desc}</p>
                ) : null}
              </div>
            ) : null}

            {local_state === "failed" && local_error ? (
              <p className="rounded-[10px] bg-danger-soft px-3 py-2 text-[12.5px] leading-relaxed text-danger">
                {local_error}
              </p>
            ) : null}

            <Button
              variant={local_state === "ready" ? "secondary" : "primary"}
              disabled={is_loading || is_triggering || is_importing}
              className="w-full"
              onClick={() => void loadLocal()}
            >
              {is_loading || is_triggering ? (
                <Loader2 size={14} className="animate-spin" />
              ) : local_state === "ready" ? (
                <RefreshCw size={14} />
              ) : (
                <Download size={14} />
              )}
              {primary_label}
            </Button>
          </div>

          {/* 离线导入 */}
          <div className="flex flex-col gap-2.5 rounded-[14px] bg-fg/[0.035] p-3.5">
            <div>
              <p className="text-[13.5px] font-medium text-fg">离线导入</p>
              <p className="mt-0.5 text-[12px] leading-relaxed text-fg-soft">
                已有模型压缩包或文件夹时可直接导入，无需联网下载。
              </p>
            </div>
            <div className="grid grid-cols-2 gap-2">
              <Button
                variant="secondary"
                size="sm"
                disabled={is_loading || is_importing}
                className="border-0 bg-surface hover:bg-hover"
                onClick={() => void importLocal("zip")}
              >
                <FolderArchive size={14} />
                {is_importing ? "导入中…" : "从 zip 导入"}
              </Button>
              <Button
                variant="secondary"
                size="sm"
                disabled={is_loading || is_importing}
                className="border-0 bg-surface hover:bg-hover"
                onClick={() => void importLocal("folder")}
              >
                <FolderOpen size={14} />
                从文件夹导入
              </Button>
            </div>
          </div>

          {status?.source === "remote" ? (
            <div className="flex items-center justify-between gap-3 rounded-[12px] bg-fg/[0.035] px-3.5 py-2.5">
              <span className="text-[12.5px] text-fg-soft">
                当前使用在线模型，可随时切回本地离线模型
              </span>
              <Button
                size="sm"
                variant="secondary"
                disabled={is_saving_config}
                onClick={() => void handleSwitchToLocal()}
              >
                切换使用
              </Button>
            </div>
          ) : null}
        </div>
      </div>
    </Sheet>
  );
}

export interface RemoteEmbeddingPickerSheetProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  configs: ModelConfigView[];
  current_config_id: string | null;
  current_model: string | null;
  on_saved?: (status: MemoryEmbeddingStatus) => void;
}

/**
 * 在线词嵌入模型选择器（两级堆叠 Sheet，交互与主模型选择器一致）：
 * 一级选择服务商与词嵌入模型（支持列表点选或手动输入模型 ID，并可即时测试连通性与维度）；
 * 二级堆叠 Sheet 切换服务商。
 */
export function RemoteEmbeddingPickerSheet({
  open,
  onOpenChange,
  configs,
  current_config_id,
  current_model,
  on_saved,
}: RemoteEmbeddingPickerSheetProps) {
  const navigate = useNavigate();
  const pushToast = useAppStore((state) => state.pushToast);
  const saveConfig = useMemoryEmbeddingStore((state) => state.saveConfig);
  const testEmbedding = useMemoryEmbeddingStore((state) => state.testEmbedding);
  const is_saving = useMemoryEmbeddingStore((state) => state.is_saving_config);
  const is_testing = useMemoryEmbeddingStore((state) => state.is_testing);

  const [is_provider_sheet_open, setProviderSheetOpen] = useState(false);
  const [selected_config_id, setSelectedConfigId] = useState<string | null>(null);
  const [model_input, setModelInput] = useState("");
  const [test_result, setTestResult] = useState<TestMemoryEmbeddingResult | null>(null);

  useEffect(() => {
    if (!open) {
      setProviderSheetOpen(false);
      return;
    }
    const matched =
      (current_config_id ? configs.find((item) => item.id === current_config_id) : null) ??
      configs.find((item) => item.isDefault) ??
      configs[0] ??
      null;
    setSelectedConfigId(matched?.id ?? null);
    if (current_model) {
      setModelInput(current_model);
    } else if (matched) {
      const candidate = matched.models.find(isLikelyEmbeddingModel) ?? "";
      setModelInput(candidate);
    } else {
      setModelInput("");
    }
    setTestResult(null);
  }, [open, configs, current_config_id, current_model]);

  const browsing_config = useMemo(
    () => configs.find((item) => item.id === selected_config_id) ?? configs[0] ?? null,
    [configs, selected_config_id],
  );

  // 词嵌入模型排在前面，其余模型排后，方便直接点选。
  const sorted_models = useMemo(() => {
    if (!browsing_config) {
      return [];
    }
    const embedding_first: string[] = [];
    const others: string[] = [];
    for (const model_id of browsing_config.models) {
      if (isLikelyEmbeddingModel(model_id)) {
        embedding_first.push(model_id);
      } else {
        others.push(model_id);
      }
    }
    return [...embedding_first, ...others];
  }, [browsing_config]);

  const trimmed_model = model_input.trim();
  const can_submit = Boolean(browsing_config && trimmed_model);

  async function handleTest(): Promise<void> {
    if (!browsing_config || !trimmed_model || is_testing) {
      return;
    }
    setTestResult(null);
    const result = await testEmbedding({
      source: "remote",
      modelConfigId: browsing_config.id,
      model: trimmed_model,
    });
    if (result) {
      setTestResult(result);
    }
  }

  async function handleSave(): Promise<void> {
    if (!browsing_config || !trimmed_model || is_saving) {
      return;
    }
    const updated = await saveConfig({
      source: "remote",
      modelConfigId: browsing_config.id,
      model: trimmed_model,
    });
    if (updated) {
      pushToast(`已选用 ${browsing_config.name} · ${trimmed_model}`);
      on_saved?.(updated);
      onOpenChange(false);
    }
  }

  return (
    <>
      <Sheet
        open={open}
        onOpenChange={onOpenChange}
        title="选择记忆模型"
        desktop_width_class="max-w-[520px]"
        header_actions={
          <Button
            size="sm"
            variant="primary"
            disabled={!can_submit || is_saving}
            onClick={() => void handleSave()}
          >
            {is_saving ? "保存中…" : "保存"}
          </Button>
        }
      >
        <div className="flex min-h-0 flex-1 flex-col gap-4 overflow-y-auto overscroll-contain px-4 pb-[calc(var(--safe-bottom)+18px)] pt-1">
          {configs.length === 0 ? (
            <div className="flex flex-col items-center justify-center gap-3 py-8 text-center">
              <p className="text-[14px] text-fg-soft">还没有可用的服务商配置</p>
              <p className="text-[12.5px] text-muted">
                请先添加支持 /embeddings 接口的服务商
              </p>
              <Button
                size="sm"
                variant="primary"
                onClick={() => {
                  onOpenChange(false);
                  navigate("/settings/model/add");
                }}
              >
                <PlusCircle size={14} />
                新增来源
              </Button>
            </div>
          ) : (
            <>
              {/* 1. 供应商 */}
              <section className="shrink-0">
                <div className="mb-1.5 text-[12px] font-medium text-muted">供应商</div>
                <button
                  type="button"
                  onClick={() => setProviderSheetOpen(true)}
                  className={cn(
                    "flex min-h-[46px] w-full items-center gap-2.5 rounded-[11px] bg-fg/[0.045] px-3.5 py-2.5 text-left",
                    "transition-colors duration-[var(--duration-instant)] hover:bg-fg/[0.075] active:bg-fg/[0.11]",
                  )}
                >
                  <ProviderBrandIcon
                    config={browsing_config}
                    size={20}
                    className="inline-flex shrink-0 items-center justify-center"
                  />
                  <span className="min-w-0 flex-1 truncate text-[14.5px] font-medium text-fg">
                    {browsing_config?.name ?? "选择供应商"}
                  </span>
                  <ChevronRight size={16} className="shrink-0 text-muted" />
                </button>
              </section>

              {/* 2. 词嵌入模型 ID 输入 */}
              <Field
                label="词嵌入模型 ID"
                hint="可直接填写服务商支持的 Embedding 模型名，或从下方列表点选。"
              >
                <div className="flex items-center gap-2">
                  <TextInput
                    variant="filled"
                    className="font-mono"
                    value={model_input}
                    placeholder="例如 text-embedding-3-small、BAAI/bge-m3"
                    onChange={(event) => {
                      setModelInput(event.target.value);
                      if (test_result) setTestResult(null);
                    }}
                  />
                  <Button
                    size="sm"
                    variant="secondary"
                    disabled={!can_submit || is_testing}
                    className="h-10 shrink-0"
                    onClick={() => void handleTest()}
                  >
                    {is_testing ? (
                      <Loader2 size={14} className="animate-spin" />
                    ) : (
                      <Plug size={14} />
                    )}
                    测试
                  </Button>
                </div>
              </Field>

              {test_result ? (
                <div
                  className={cn(
                    "rounded-[11px] px-3 py-2 text-[12.5px] leading-relaxed",
                    test_result.ok
                      ? "bg-accent-soft text-accent"
                      : "bg-danger-soft text-danger",
                  )}
                >
                  {test_result.message}
                  {test_result.ok ? `（${test_result.latencyMs}ms）` : ""}
                </div>
              ) : null}

              {/* 3. 从当前供应商已添加模型中快选 */}
              {sorted_models.length > 0 ? (
                <section className="flex min-h-0 flex-col">
                  <div className="mb-1.5 flex items-center justify-between">
                    <span className="text-[12px] font-medium text-muted">
                      供应商已有模型
                    </span>
                    <span className="text-[11.5px] tabular-nums text-muted">
                      {sorted_models.length} 个
                    </span>
                  </div>
                  <div className="max-h-[min(32vh,220px)] overflow-y-auto overscroll-contain pr-0.5">
                    <div className="grid grid-cols-1 gap-1.5 sm:grid-cols-2">
                      {sorted_models.map((model_id) => {
                        const is_selected = trimmed_model === model_id;
                        const is_embed = isLikelyEmbeddingModel(model_id);
                        return (
                          <button
                            key={model_id}
                            type="button"
                            onClick={() => {
                              setModelInput(model_id);
                              setTestResult(null);
                            }}
                            className={cn(
                              "flex min-w-0 items-center gap-2 rounded-[11px] px-3 py-2.5 text-left",
                              "transition-[background-color,color,transform] duration-[var(--duration-quick)] active:scale-[0.99]",
                              is_selected
                                ? "bg-accent text-accent-fg shadow-[0_2px_10px_-3px_color-mix(in_srgb,var(--color-accent)_55%,transparent)]"
                                : "bg-fg/[0.045] text-fg hover:bg-fg/[0.075]",
                            )}
                          >
                            <ModelBrandIcon
                              model={model_id}
                              size={16}
                              mono={is_selected}
                              className="inline-flex shrink-0 items-center justify-center"
                            />
                            <MarqueeText
                              text={model_id}
                              className="text-[13px] font-medium"
                            />
                            {is_embed ? (
                              <span
                                className={cn(
                                  "shrink-0 rounded-pill px-1.5 py-0.5 text-[10px] font-medium leading-none",
                                  is_selected
                                    ? "bg-white/25 text-accent-fg"
                                    : "bg-accent-soft text-accent",
                                )}
                              >
                                推荐
                              </span>
                            ) : null}
                          </button>
                        );
                      })}
                    </div>
                  </div>
                </section>
              ) : null}
            </>
          )}
        </div>
      </Sheet>

      {/* 二级堆叠 Sheet：供应商列表 */}
      <Sheet
        open={is_provider_sheet_open}
        onOpenChange={setProviderSheetOpen}
        title="选择供应商"
        desktop_width_class="max-w-[440px]"
      >
        <div className="flex min-h-0 flex-1 flex-col gap-2 overflow-y-auto overscroll-contain px-4 pb-[calc(var(--safe-bottom)+18px)] pt-1">
          {configs.map((config) => {
            const is_active = config.id === browsing_config?.id;
            return (
              <button
                key={config.id}
                type="button"
                role="radio"
                aria-checked={is_active}
                onClick={() => {
                  setSelectedConfigId(config.id);
                  setTestResult(null);
                  setProviderSheetOpen(false);
                }}
                className={cn(
                  "flex min-h-[52px] w-full items-center gap-3 rounded-[11px] px-3.5 py-2.5 text-left",
                  "transition-[background-color,color,transform] duration-[var(--duration-quick)] active:scale-[0.99]",
                  is_active
                    ? "bg-accent text-accent-fg shadow-[0_2px_10px_-3px_color-mix(in_srgb,var(--color-accent)_55%,transparent)]"
                    : "bg-fg/[0.045] text-fg hover:bg-fg/[0.075]",
                )}
              >
                <ProviderBrandIcon
                  config={config}
                  size={20}
                  mono={is_active}
                  className="inline-flex shrink-0 items-center justify-center"
                />
                <span className="flex min-w-0 flex-1 flex-col">
                  <span className="truncate text-[14px] font-medium">{config.name}</span>
                  <span
                    className={cn(
                      "truncate text-[11.5px]",
                      is_active ? "text-accent-fg/80" : "text-fg-soft",
                    )}
                  >
                    {config.models.length} 个模型
                  </span>
                </span>
                {is_active ? (
                  <span
                    aria-hidden="true"
                    className="inline-flex size-5 shrink-0 items-center justify-center rounded-full bg-white/25 text-accent-fg"
                  >
                    <Check size={12} strokeWidth={3} />
                  </span>
                ) : null}
              </button>
            );
          })}
        </div>
      </Sheet>
    </>
  );
}

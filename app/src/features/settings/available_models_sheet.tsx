import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { AudioLines, Brain, Check, Eye, Loader2, Search, Video } from "lucide-react";
import type { ModelConfigHeader, ModelInputType } from "@/types/domain";
import {
  listModelInfos,
  resolveModelMetadata,
  toGatewayMetadata,
  type ModelInfo,
  type ResolvedModelMetadata,
} from "@/api/model_config_api";
import { cn } from "@/shared/lib/cn";
import { formatContextWindowLabel } from "@/shared/lib/model_setting";
import { ModelBrandIcon } from "@/features/chat/model_brand_icons";
import { formatContextTierPill } from "@/features/chat/model_selector";
import { Button } from "@/ui/primitives/button";
import { TextInput } from "@/ui/primitives/input";
import { Sheet } from "@/ui/primitives/sheet";

const RESOLVE_CONCURRENCY = 6;

export interface AvailableModelsSheetProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  base_url: string;
  api_key?: string | null;
  config_id?: string | null;
  custom_headers: ModelConfigHeader[];
  existing_models: string[];
  on_save: (
    fetched_ids: string[],
    selected_ids: string[],
    resolved_map: Record<string, ResolvedModelMetadata>,
  ) => void;
}

function normalizeModalities(values: string[]): ModelInputType[] {
  const known: ModelInputType[] = ["text", "image", "video", "audio", "pdf"];
  const filtered = values.filter((item): item is ModelInputType =>
    known.includes(item as ModelInputType),
  );
  return filtered.includes("text") ? filtered : ["text", ...filtered];
}

/**
 * 「可用模型」抽屉：向 `{baseUrl}/models` 拉取候选模型，
 * 并通过本地/缓存/内置能力命中机制展示图标与能力徽章；左侧复选框复用选择器样式。
 */
export function AvailableModelsSheet({
  open,
  onOpenChange,
  base_url,
  api_key,
  config_id,
  custom_headers,
  existing_models,
  on_save,
}: AvailableModelsSheetProps) {
  const [infos, setInfos] = useState<ModelInfo[]>([]);
  const [resolved_map, setResolvedMap] = useState<Record<string, ResolvedModelMetadata>>({});
  const [selected, setSelected] = useState<Set<string>>(() => new Set());
  const [query, setQuery] = useState("");
  const [is_loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const params_ref = useRef({ base_url, api_key, config_id, custom_headers, existing_models });
  params_ref.current = { base_url, api_key, config_id, custom_headers, existing_models };

  const loadModels = useCallback(async (is_cancelled: () => boolean) => {
    const current = params_ref.current;
    const trimmed_url = current.base_url.trim();
    if (!trimmed_url) {
      setError("请先填写 Base URL");
      setInfos([]);
      return;
    }
    setLoading(true);
    setError(null);
    try {
      const fetched = await listModelInfos({
        baseUrl: trimmed_url,
        apiKey: current.api_key?.trim() || null,
        configId: current.config_id ?? null,
        customHeaders: current.custom_headers,
      });
      if (is_cancelled()) {
        return;
      }
      setInfos(fetched);
      setSelected(
        new Set(
          fetched
            .filter((info) => current.existing_models.includes(info.id))
            .map((info) => info.id),
        ),
      );
      setLoading(false);

      // 受控并发解析元信息，不阻塞首屏列表显示。
      //
      // 这里必须允许云端探测：网关 `/models` 普遍不声明模态与思考能力，
      // 关掉这一层会让所有开放权重模型退化成「纯文本 + 65536」。
      // 重复打开不会重复联网——解析器在缓存完整时会跳过探测。
      let cursor = 0;
      const workers = Array.from(
        { length: Math.min(RESOLVE_CONCURRENCY, fetched.length) },
        async () => {
          while (cursor < fetched.length && !is_cancelled()) {
            const info = fetched[cursor];
            cursor += 1;
            try {
              const resolved = await resolveModelMetadata({
                modelId: info.id,
                gateway: toGatewayMetadata(info),
                allowRemote: true,
              });
              if (!is_cancelled()) {
                setResolvedMap((prev) => ({ ...prev, [info.id]: resolved }));
              }
            } catch {
              // 单条元信息解析失败保留网关声明字段，不阻断整份列表。
            }
          }
        },
      );
      await Promise.all(workers);
    } catch (err) {
      if (!is_cancelled()) {
        setError(err instanceof Error ? err.message : "拉取可用模型失败");
        setLoading(false);
      }
    }
  }, []);

  useEffect(() => {
    if (!open) {
      return;
    }
    let cancelled = false;
    setQuery("");
    setResolvedMap({});
    void loadModels(() => cancelled);
    return () => {
      cancelled = true;
    };
  }, [open, loadModels]);

  const filtered_infos = useMemo(() => {
    const keyword = query.trim().toLowerCase();
    if (!keyword) {
      return infos;
    }
    return infos.filter((info) => info.id.toLowerCase().includes(keyword));
  }, [infos, query]);

  function toggleModel(model_id: string): void {
    setSelected((prev) => {
      const next = new Set(prev);
      if (next.has(model_id)) {
        next.delete(model_id);
      } else {
        next.add(model_id);
      }
      return next;
    });
  }

  function handleSave(): void {
    on_save(
      infos.map((info) => info.id),
      Array.from(selected),
      resolved_map,
    );
    onOpenChange(false);
  }

  return (
    <Sheet
      open={open}
      onOpenChange={onOpenChange}
      title="可用模型"
      desktop_width_class="max-w-[540px]"
    >
      <div className="flex min-h-0 flex-1 flex-col gap-3 px-4 pb-[calc(var(--safe-bottom)+16px)] pt-1">
        <div className="flex shrink-0 items-center gap-2">
          <div className="relative min-w-0 flex-1">
            <Search
              size={15}
              className="pointer-events-none absolute left-3 top-1/2 -translate-y-1/2 text-fg-soft"
              aria-hidden="true"
            />
            <TextInput
              variant="filled"
              value={query}
              placeholder="搜索模型名称"
              aria-label="搜索可用模型"
              className="h-10 pl-9"
              onChange={(event) => setQuery(event.target.value)}
            />
          </div>
          <Button
            variant="primary"
            disabled={is_loading || Boolean(error)}
            onClick={handleSave}
          >
            保存
          </Button>
        </div>

        <div className="max-h-[min(56vh,460px)] min-h-[180px] flex-1 overflow-y-auto overscroll-contain pr-0.5">
          {is_loading ? (
            <div className="flex flex-col items-center justify-center gap-2 py-12 text-fg-soft">
              <Loader2 size={20} className="animate-spin" />
              <span className="text-[13px]">正在拉取模型列表…</span>
            </div>
          ) : error ? (
            <div className="flex flex-col items-start gap-2.5 rounded-[12px] bg-danger-soft px-4 py-3.5">
              <p className="text-[13px] leading-relaxed text-danger">{error}</p>
              <Button
                size="sm"
                variant="secondary"
                onClick={() => void loadModels(() => false)}
              >
                重试
              </Button>
            </div>
          ) : filtered_infos.length === 0 ? (
            <p className="py-10 text-center text-[13px] text-fg-soft">
              {infos.length === 0 ? "服务端未返回可用模型" : "未找到匹配的模型"}
            </p>
          ) : (
            <div className="flex flex-col gap-2">
              {filtered_infos.map((info) => {
                const is_checked = selected.has(info.id);
                const resolved = resolved_map[info.id];
                const context_window = resolved?.contextWindow ?? info.contextWindow;
                const context_pill = formatContextTierPill(context_window);
                const modalities = normalizeModalities(
                  resolved
                    ? Array.from(new Set([...resolved.inputTypes, ...resolved.detectedModalities]))
                    : info.inputModalities,
                );
                const has_vision = modalities.includes("image");
                const has_video = modalities.includes("video");
                const has_audio = modalities.includes("audio");
                const has_reasoning = Boolean(resolved?.supportsReasoning);

                return (
                  <button
                    key={info.id}
                    type="button"
                    role="checkbox"
                    aria-checked={is_checked}
                    onClick={() => toggleModel(info.id)}
                    className={cn(
                      "flex w-full min-w-0 items-center gap-3 rounded-[12px] p-3 text-left",
                      "transition-[background-color,color,transform] duration-[var(--duration-quick)] ease-[var(--ease-out)]",
                      "active:scale-[0.99] motion-reduce:transition-none",
                      is_checked
                        ? "bg-accent text-accent-fg shadow-[0_2px_10px_-3px_color-mix(in_srgb,var(--color-accent)_55%,transparent)]"
                        : "bg-fg/[0.045] text-fg hover:bg-fg/[0.075]",
                    )}
                  >
                    <span
                      aria-hidden="true"
                      className={cn(
                        "inline-flex size-[18px] shrink-0 items-center justify-center rounded-[5px] transition-colors",
                        is_checked
                          ? "bg-white/25 text-accent-fg"
                          : "border border-fg/20 bg-transparent",
                      )}
                    >
                      {is_checked ? <Check size={11} strokeWidth={3} /> : null}
                    </span>

                    <div className="flex min-w-0 flex-1 flex-col gap-2">
                      <div className="flex min-w-0 items-center gap-2">
                        <ModelBrandIcon
                          model={info.id}
                          size={17}
                          mono={is_checked}
                          className="inline-flex shrink-0 items-center justify-center"
                        />
                        <span className="min-w-0 flex-1 truncate text-[13.5px] font-medium leading-tight">
                          {info.id}
                        </span>
                      </div>
                      <div className="flex min-h-[20px] flex-wrap items-center gap-1.5">
                        {has_vision ? (
                          <span
                            title="支持视觉输入"
                            className={cn(
                              "inline-flex size-5 items-center justify-center rounded-full",
                              is_checked ? "bg-white/20 text-accent-fg" : "bg-fg/[0.07] text-fg-soft",
                            )}
                          >
                            <Eye size={12.5} strokeWidth={2.1} />
                          </span>
                        ) : null}
                        {has_video ? (
                          <span
                            title="支持视频输入"
                            className={cn(
                              "inline-flex size-5 items-center justify-center rounded-full",
                              is_checked ? "bg-white/20 text-accent-fg" : "bg-fg/[0.07] text-fg-soft",
                            )}
                          >
                            <Video size={12.5} strokeWidth={2.1} />
                          </span>
                        ) : null}
                        {has_audio ? (
                          <span
                            title="支持语音输入"
                            className={cn(
                              "inline-flex size-5 items-center justify-center rounded-full",
                              is_checked ? "bg-white/20 text-accent-fg" : "bg-fg/[0.07] text-fg-soft",
                            )}
                          >
                            <AudioLines size={12.5} strokeWidth={2.1} />
                          </span>
                        ) : null}
                        {has_reasoning ? (
                          <span
                            title="支持深度思考"
                            className={cn(
                              "inline-flex size-5 items-center justify-center rounded-full",
                              is_checked ? "bg-white/20 text-accent-fg" : "bg-fg/[0.07] text-fg-soft",
                            )}
                          >
                            <Brain size={12.5} strokeWidth={2.1} />
                          </span>
                        ) : null}
                        {context_pill ? (
                          <span
                            title={`上下文窗口 ${formatContextWindowLabel(context_window)}`}
                            className={cn(
                              "inline-flex h-5 items-center justify-center rounded-full px-1.5 text-[10.5px] font-medium leading-none tabular-nums",
                              is_checked ? "bg-white/20 text-accent-fg" : "bg-fg/[0.07] text-fg-soft",
                            )}
                          >
                            {context_pill}
                          </span>
                        ) : null}
                      </div>
                    </div>
                  </button>
                );
              })}
            </div>
          )}
        </div>
      </div>
    </Sheet>
  );
}

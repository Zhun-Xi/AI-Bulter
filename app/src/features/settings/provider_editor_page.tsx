import { useEffect, useMemo, useState } from "react";
import { useNavigate, useParams } from "react-router-dom";
import {
  Check,
  ChevronLeft,
  ChevronRight,
  Download,
  Eye,
  EyeOff,
  ListChecks,
  Plus,
  Search,
  SlidersHorizontal,
  Trash2,
} from "lucide-react";
import type {
  ModelApiFormat,
  ModelConfigHeader,
  ModelConfigView,
  ModelInputType,
  ModelReasoningDialect,
  ModelSetting,
} from "@/types/domain";
import { revealModelApiKey, type ResolvedModelMetadata } from "@/api/model_config_api";
import { cn } from "@/shared/lib/cn";
import { generateId } from "@/shared/lib/id";
import { isMobilePlatform } from "@/shared/lib/platform";
import {
  CUSTOM_PROVIDER_ID,
  find_provider_preset,
  find_provider_preset_by_base_url,
  type ModelProviderPreset,
} from "@/shared/lib/model_provider_presets";
import {
  createDefaultModelSetting,
  DEFAULT_CONTEXT_WINDOW,
  MODEL_API_FORMAT_OPTIONS,
  normalizeModelSetting,
  normalizeReasoningDialect,
} from "@/shared/lib/model_setting";
import { MODEL_SETTINGS_TAB_BAR_CONFIG } from "@/app/shell/nav_entries";
import { useIsNarrow } from "@/shared/lib/use_breakpoint";
import { usePageChrome } from "@/app/shell/page_chrome";
import { useRouteBack } from "@/app/navigation";
import { useAppStore } from "@/stores/app_store";
import { useModelConfigStore } from "@/stores/model_config_store";
import { ModelCardContent } from "@/features/chat/model_selector";
import { ProviderBrandIcon } from "@/features/chat/model_brand_icons";
import { Button, IconButton } from "@/ui/primitives/button";
import { ElasticScrollView } from "@/ui/primitives/elastic_scroll";
import { Collapse } from "@/ui/primitives/collapse";
import { Field, TextInput } from "@/ui/primitives/input";
import { SelectDropdown } from "@/ui/primitives/select";
import { GroupLabel, Surface } from "@/ui/primitives/surface";
import { AvailableModelsSheet } from "./available_models_sheet";
import { ModelConfigDrawer } from "./model_config_drawer";
import { ProviderPresetSheet } from "./provider_preset_sheet";
import { useSettingsEmbedded } from "./settings_embedded";

interface HeaderDraftRow extends ModelConfigHeader {
  row_id: string;
}

export function resolveConfigPreset(config: Pick<ModelConfigView, "presetId" | "baseUrl">): ModelProviderPreset {
  if (config.presetId) {
    const by_id = find_provider_preset(config.presetId);
    if (by_id) {
      return by_id;
    }
  }
  return (
    find_provider_preset_by_base_url(config.baseUrl) ??
    find_provider_preset(CUSTOM_PROVIDER_ID)!
  );
}

export function isPresetProviderConfig(
  config: Pick<ModelConfigView, "presetId" | "baseUrl">,
): boolean {
  return resolveConfigPreset(config).id !== CUSTOM_PROVIDER_ID;
}

function toHeaderRows(headers: ModelConfigHeader[] | undefined): HeaderDraftRow[] {
  return (headers ?? []).map((entry) => ({
    row_id: generateId(),
    enabled: entry.enabled !== false,
    key: entry.key,
    value: entry.value,
  }));
}

/**
 * 收敛输入类型。
 *
 * `audio` 不在 `ModelInputType` 里（应用只支持 text/image/video/pdf），
 * 探测结果里的 audio 只用于在列表里显示语音徽标，不能写进设置——
 * 写进去会被后端归一化时静默丢掉，反而看不出差别。
 */
function normalizeResolvedInputTypes(values: string[]): ModelInputType[] {
  const known: ModelInputType[] = ["text", "image", "video", "pdf"];
  const filtered = values.filter((item): item is ModelInputType =>
    known.includes(item as ModelInputType),
  );
  return filtered.includes("text") ? filtered : ["text", ...filtered];
}

/**
 * 把探测结果合并进已有模型设置。
 *
 * 只补「还停在默认值」的字段：默认值不算用户自定义，可以被探测结果覆盖；
 * 用户改过的值一律保留（5 层决策的第 1 层）。
 */
function mergeResolvedIntoSetting(
  existing: ModelSetting,
  resolved: ResolvedModelMetadata | undefined,
  preset_dialect: ModelReasoningDialect,
): ModelSetting {
  const next: ModelSetting = { ...normalizeModelSetting(existing) };
  if (!resolved) {
    return next;
  }
  if (next.contextWindow === null) {
    next.contextWindow = resolved.contextWindow;
  }
  if (next.maxOutputTokens === null) {
    next.maxOutputTokens = resolved.maxOutputTokens;
  }
  if (next.inputTypes.every((item) => item === "text")) {
    next.inputTypes = normalizeResolvedInputTypes([
      ...resolved.inputTypes,
      ...resolved.detectedModalities,
    ]);
  }
  if (!next.supportsReasoning) {
    next.supportsReasoning = resolved.supportsReasoning;
  }
  if (next.reasoningDialect === "none") {
    next.reasoningDialect = normalizeReasoningDialect(resolved.reasoningDialect, preset_dialect);
  }
  return next;
}

export interface ProviderEditorPageProps {
  /** 自定义页面标题；未传时默认显示「编辑供应商」。 */
  title?: string;
  /** edit = 编辑已有配置；create = 新增来源（保留三项底栏）。 */
  mode?: "edit" | "create";
}

/** 供应商编辑/新增页：选择预设、别名、地址、协议、Key、自定义请求头与模型列表管理。 */
export function ProviderEditorPage({
  title,
  mode = "edit",
}: ProviderEditorPageProps = {}) {
  const { configId } = useParams<{ configId: string }>();
  const navigate = useNavigate();
  const goBack = useRouteBack();
  const is_narrow = useIsNarrow();
  const is_embedded = useSettingsEmbedded();
  const pushToast = useAppStore((state) => state.pushToast);

  const configs = useModelConfigStore((state) => state.configs);
  const is_loading = useModelConfigStore((state) => state.is_loading);
  const is_saving = useModelConfigStore((state) => state.is_saving);
  const refresh = useModelConfigStore((state) => state.refresh);
  const save = useModelConfigStore((state) => state.save);

  const is_create = mode === "create";
  const existing =
    !is_create && configId ? (configs.find((item) => item.id === configId) ?? null) : null;
  const page_title = title?.trim() ? title.trim() : is_create ? "新增来源" : "编辑供应商";

  const [initialized_id, setInitializedId] = useState<string | null>(null);
  const [preset_id, setPresetId] = useState<string>(CUSTOM_PROVIDER_ID);
  const [alias, setAlias] = useState("");
  const [base_url, setBaseUrl] = useState("");
  const [api_format, setApiFormat] = useState<ModelApiFormat>("chat");
  const [api_key_input, setApiKeyInput] = useState("");
  const [revealed_key, setRevealedKey] = useState<string | null>(null);
  const [is_revealing, setRevealing] = useState(false);
  const [headers, setHeaders] = useState<HeaderDraftRow[]>([]);
  const [models, setModels] = useState<string[]>([]);
  const [model_settings, setModelSettings] = useState<Record<string, ModelSetting>>({});

  const [is_preset_sheet_open, setPresetSheetOpen] = useState(false);
  const [is_pull_sheet_open, setPullSheetOpen] = useState(false);
  const [editing_model_id, setEditingModelId] = useState<string | null>(null);

  const [model_query, setModelQuery] = useState("");
  const [is_batch_mode, setBatchMode] = useState(false);
  const [batch_selected, setBatchSelected] = useState<Set<string>>(() => new Set());

  useEffect(() => {
    if (!is_create && configs.length === 0) {
      void refresh();
    }
  }, [is_create, configs.length, refresh]);

  useEffect(() => {
    if (is_create) {
      if (initialized_id === "__create__") {
        return;
      }
      setPresetId(CUSTOM_PROVIDER_ID);
      setAlias("");
      setBaseUrl("");
      setApiFormat("chat");
      setApiKeyInput("");
      setRevealedKey(null);
      setHeaders([]);
      setModels([]);
      setModelSettings({});
      setModelQuery("");
      setBatchMode(false);
      setBatchSelected(new Set());
      setInitializedId("__create__");
      return;
    }
    if (!existing || initialized_id === existing.id) {
      return;
    }
    const preset = resolveConfigPreset(existing);
    setPresetId(preset.id);
    // 名称与预设默认标签一致时视作继承供应商类型，别名输入框留空。
    setAlias(
      preset.id !== CUSTOM_PROVIDER_ID && existing.name === preset.label ? "" : existing.name,
    );
    setBaseUrl(existing.baseUrl);
    setApiFormat(existing.apiFormat);
    setApiKeyInput("");
    setRevealedKey(null);
    setHeaders(toHeaderRows(existing.customHeaders));
    setModels([...existing.models]);
    setModelSettings({ ...existing.modelSettings });
    setModelQuery("");
    setBatchMode(false);
    setBatchSelected(new Set());
    setInitializedId(existing.id);
  }, [is_create, existing, initialized_id]);

  const selected_preset =
    find_provider_preset(preset_id) ?? find_provider_preset(CUSTOM_PROVIDER_ID)!;

  async function handleSave(): Promise<void> {
    if ((!is_create && !existing) || is_saving) {
      return;
    }
    const inherited_name =
      selected_preset.id === CUSTOM_PROVIDER_ID ? "自定义供应商" : selected_preset.label;
    const final_name = alias.trim() || inherited_name;
    const saved = await save({
      id: existing?.id ?? null,
      name: final_name,
      presetId: selected_preset.id,
      baseUrl: base_url.trim(),
      apiFormat: api_format,
      apiKey: api_key_input.trim() || undefined,
      model: models[0] ?? "",
      models,
      modelSettings: model_settings,
      customHeaders: headers.map(({ enabled, key, value }) => ({ enabled, key, value })),
      temperature: existing?.temperature ?? 0.7,
      maxTokens: existing?.maxTokens ?? null,
      contextWindow: existing?.contextWindow ?? DEFAULT_CONTEXT_WINDOW,
      extraParams: existing?.extraParams ?? [],
      isDefault: existing?.isDefault,
    });
    if (saved) {
      pushToast(is_create ? `已创建「${saved.name}」` : `已保存「${saved.name}」`);
      // 保存后固定进入「管理服务商」首页，不 navigate(-1)：
      // 底栏切页使用 replaceHistory，栈里上一页往往还是设置导航页，退栈会跳错地方。
      navigate("/settings/model", { replace: true });
    }
  }

  usePageChrome(
    {
      header: {
        title: page_title,
        titleAlign: is_narrow ? "center" : "left",
        leftActions: is_create
          ? is_narrow
            ? [
                {
                  id: "back",
                  label: "返回",
                  icon: <ChevronLeft size={20} />,
                  variant: "circle",
                  onClick: goBack,
                },
              ]
            : []
          : [
              {
                id: "back",
                label: "返回",
                icon: <ChevronLeft size={20} />,
                variant: is_narrow ? "circle" : "icon",
                onClick: goBack,
              },
            ],
        rightActions: [
          {
            id: "save-provider",
            label: is_saving ? "保存中…" : "保存",
            variant: "primary",
            showLabel: true,
            disabled: is_saving || (!is_create && !existing),
            onClick: () => void handleSave(),
          },
        ],
      },
      tabBar: is_create ? MODEL_SETTINGS_TAB_BAR_CONFIG : false,
    },
    !is_embedded,
  );

  async function handleRevealKey(): Promise<void> {
    if (!existing) {
      return;
    }
    if (revealed_key !== null) {
      setRevealedKey(null);
      return;
    }
    if (is_revealing) {
      return;
    }
    setRevealing(true);
    try {
      const key = await revealModelApiKey(existing.id);
      if (!key) {
        pushToast("这个配置里没有可显示的 Key，重新填写一次即可", "error");
        return;
      }
      setRevealedKey(key);
    } catch {
      pushToast("这个配置里没有可显示的 Key，重新填写一次即可", "error");
    } finally {
      setRevealing(false);
    }
  }

  function handlePresetSelect(preset: ModelProviderPreset): void {
    setPresetId(preset.id);
    if (preset.id !== CUSTOM_PROVIDER_ID) {
      setBaseUrl(preset.base_url);
    }
  }

  function addHeaderRow(): void {
    setHeaders((prev) => [...prev, { row_id: generateId(), enabled: true, key: "", value: "" }]);
  }

  function updateHeaderRow(row_id: string, patch: Partial<ModelConfigHeader>): void {
    setHeaders((prev) =>
      prev.map((row) => (row.row_id === row_id ? { ...row, ...patch } : row)),
    );
  }

  function removeHeaderRow(row_id: string): void {
    setHeaders((prev) => prev.filter((row) => row.row_id !== row_id));
  }

  function toggleModelEnabled(model_id: string): void {
    setModelSettings((prev) => {
      const current = normalizeModelSetting(prev[model_id]);
      return {
        ...prev,
        [model_id]: { ...current, enabled: !current.enabled },
      };
    });
  }

  function handleModelDrawerSave(
    previous_id: string,
    next_id: string,
    next_setting: ModelSetting,
  ): void {
    if (!previous_id) {
      setModels((prev) => (prev.includes(next_id) ? prev : [...prev, next_id]));
      setModelSettings((prev) => ({ ...prev, [next_id]: next_setting }));
      return;
    }
    setModels((prev) => prev.map((item) => (item === previous_id ? next_id : item)));
    setModelSettings((prev) => {
      const next = { ...prev };
      if (previous_id !== next_id) {
        delete next[previous_id];
      }
      next[next_id] = next_setting;
      return next;
    });
  }

  function handleRemoveModel(model_id: string): void {
    setModels((prev) => prev.filter((item) => item !== model_id));
    setModelSettings((prev) => {
      const next = { ...prev };
      delete next[model_id];
      return next;
    });
    setBatchSelected((prev) => {
      if (!prev.has(model_id)) {
        return prev;
      }
      const next = new Set(prev);
      next.delete(model_id);
      return next;
    });
  }

  function handlePullSave(
    fetched_ids: string[],
    selected_ids: string[],
    resolved_map: Record<string, ResolvedModelMetadata>,
  ): void {
    const fetched_set = new Set(fetched_ids);
    const selected_set = new Set(selected_ids);
    // 未出现在 /models 返回中的自定义模型一律保留；出现在 /models 中的按勾选同步。
    const kept_custom = models.filter((id) => !fetched_set.has(id));
    const kept_fetched = models.filter((id) => fetched_set.has(id) && selected_set.has(id));
    const newly_added = selected_ids.filter((id) => !models.includes(id));
    const next_models = Array.from(new Set([...kept_fetched, ...newly_added, ...kept_custom]));

    setModels(next_models);
    setModelSettings((prev) => {
      const next: Record<string, ModelSetting> = {};
      for (const id of next_models) {
        const resolved = resolved_map[id];
        // 已有条目只补默认值，不覆盖用户改过的字段。
        if (prev[id]) {
          next[id] = mergeResolvedIntoSetting(
            prev[id],
            resolved,
            selected_preset.reasoning_dialect,
          );
          continue;
        }
        const base = createDefaultModelSetting();
        next[id] = resolved
          ? {
              ...base,
              contextWindow: resolved.contextWindow,
              maxOutputTokens: resolved.maxOutputTokens,
              inputTypes: normalizeResolvedInputTypes(
                Array.from(new Set([...resolved.inputTypes, ...resolved.detectedModalities])),
              ),
              // 「能思考」与「用哪个字段表达强度」缺一不可，方言一并写入。
              supportsReasoning: resolved.supportsReasoning,
              reasoningDialect: normalizeReasoningDialect(
                resolved.reasoningDialect,
                selected_preset.reasoning_dialect,
              ),
            }
          : {
              ...base,
              reasoningDialect: selected_preset.reasoning_dialect,
            };
      }
      return next;
    });
  }

  function toggleBatchSelect(model_id: string): void {
    setBatchSelected((prev) => {
      const next = new Set(prev);
      if (next.has(model_id)) {
        next.delete(model_id);
      } else {
        next.add(model_id);
      }
      return next;
    });
  }

  function applyBatchEnabled(enabled: boolean): void {
    if (batch_selected.size === 0) {
      return;
    }
    setModelSettings((prev) => {
      const next = { ...prev };
      for (const id of batch_selected) {
        next[id] = { ...normalizeModelSetting(next[id]), enabled };
      }
      return next;
    });
  }

  function applyBatchDelete(): void {
    if (batch_selected.size === 0) {
      return;
    }
    setModels((prev) => prev.filter((id) => !batch_selected.has(id)));
    setModelSettings((prev) => {
      const next = { ...prev };
      for (const id of batch_selected) {
        delete next[id];
      }
      return next;
    });
    setBatchSelected(new Set());
  }

  const filtered_models = useMemo(() => {
    const keyword = model_query.trim().toLowerCase();
    if (!keyword) {
      return models;
    }
    return models.filter((id) => id.toLowerCase().includes(keyword));
  }, [models, model_query]);

  // 构造一份草稿视图对象供 ModelCardContent 渲染能力图标与上下文胶囊。
  const draft_view: ModelConfigView = {
    id: existing?.id ?? "__draft__",
    name:
      alias.trim() ||
      (selected_preset.id === CUSTOM_PROVIDER_ID ? "自定义供应商" : selected_preset.label),
    baseUrl: base_url,
    model: models[0] ?? "",
    models,
    temperature: existing?.temperature ?? 0.7,
    maxTokens: existing?.maxTokens ?? null,
    contextWindow: existing?.contextWindow ?? DEFAULT_CONTEXT_WINDOW,
    apiFormat: api_format,
    modelSettings: model_settings,
    presetId: selected_preset.id,
    customHeaders: headers.map(({ enabled, key, value }) => ({ enabled, key, value })),
    extraParams: existing?.extraParams ?? [],
    isDefault: existing?.isDefault ?? false,
    hasApiKey: existing?.hasApiKey ?? Boolean(api_key_input.trim()),
    createdAt: existing?.createdAt ?? 0,
    updatedAt: existing?.updatedAt ?? 0,
  };

  if (!is_create && !existing && is_loading) {
    return (
      <div className="flex h-full items-center justify-center pt-[var(--page-header-offset)]">
        <p className="text-[13px] text-fg-soft">正在加载供应商配置…</p>
      </div>
    );
  }

  if (!is_create && !existing) {
    return (
      <div className="flex h-full flex-col items-center justify-center gap-3 px-4 pt-[var(--page-header-offset)]">
        <p className="text-[14px] text-fg-soft">未找到该供应商配置</p>
        <Button
          variant="secondary"
          onClick={() => navigate("/settings/model", { replace: true })}
        >
          返回管理服务商
        </Button>
      </div>
    );
  }

  const is_custom_preset = selected_preset.id === CUSTOM_PROVIDER_ID;

  return (
    <div className="flex h-full min-h-0 flex-col">
      {is_embedded ? (
        <div className="flex shrink-0 items-center gap-2 px-6 pb-1 pt-5">
          {!is_create ? (
            <button
              type="button"
              aria-label="返回"
              onClick={goBack}
              className="inline-flex size-8 shrink-0 items-center justify-center rounded-full bg-fg/[0.06] text-fg-soft transition-colors hover:bg-fg/10 hover:text-fg active:bg-fg/15"
            >
              <ChevronLeft size={18} />
            </button>
          ) : null}
          <h1 className="min-w-0 flex-1 truncate text-[17px] font-semibold tracking-[-0.01em] text-fg">
            {page_title}
          </h1>
          <Button
            variant="primary"
            size="sm"
            disabled={is_saving || (!is_create && !existing)}
            onClick={() => void handleSave()}
          >
            {is_saving ? "保存中…" : "保存"}
          </Button>
        </div>
      ) : null}
      <ElasticScrollView
        data-page-content=""
        className={cn(
          "min-h-0 flex-1 px-4 md:px-6",
          is_embedded
            ? cn("pt-3", is_create ? "pb-6" : "pb-8")
            : cn(
                "pt-[calc(8px+var(--page-header-offset))] md:pt-[calc(12px+var(--page-header-offset))]",
                is_create
                  ? "pb-[calc(16px+var(--mobile-tab-bar-offset))]"
                  : "pb-8",
              ),
        )}
      >
        <div className="mx-auto flex w-full max-w-[680px] flex-col gap-5">
          {/* 供应商信息卡片 */}
          <Surface className="flex flex-col gap-4 p-4">
            <div className="flex flex-col gap-1.5">
              <span className="text-[12.5px] font-medium text-fg-soft">供应商</span>
              <button
                type="button"
                onClick={() => setPresetSheetOpen(true)}
                className={cn(
                  "flex min-h-[46px] w-full items-center gap-2.5 rounded-[11px] bg-fg/[0.045] px-3.5 py-2.5 text-left",
                  "transition-colors duration-[var(--duration-instant)] hover:bg-fg/[0.075] active:bg-fg/[0.11]",
                )}
              >
                {is_custom_preset ? (
                  <span className="inline-flex size-5 shrink-0 items-center justify-center text-fg-soft">
                    <SlidersHorizontal size={18} />
                  </span>
                ) : (
                  <ProviderBrandIcon
                    config={{ name: selected_preset.label, baseUrl: selected_preset.base_url }}
                    size={20}
                    className="inline-flex shrink-0 items-center justify-center"
                  />
                )}
                <span className="min-w-0 flex-1 truncate text-[14.5px] font-medium text-fg">
                  {is_custom_preset ? "自定义供应商" : selected_preset.label}
                </span>
                <ChevronRight size={16} className="shrink-0 text-muted" aria-hidden="true" />
              </button>
            </div>

            <Field label="服务商别名（选填）">
              <TextInput
                variant="filled"
                value={alias}
                placeholder="不填则默认继承供应商类型"
                onChange={(event) => setAlias(event.target.value)}
              />
            </Field>

            <Field label="Base URL">
              <TextInput
                variant="filled"
                className="font-mono"
                value={base_url}
                placeholder="https://api.openai.com/v1"
                onChange={(event) => setBaseUrl(event.target.value)}
              />
            </Field>

            <Field label="API 格式">
              <SelectDropdown
                variant="filled"
                aria_label="API 格式"
                value={api_format}
                options={MODEL_API_FORMAT_OPTIONS}
                onChange={(value) => setApiFormat(value as ModelApiFormat)}
              />
            </Field>

            <Field
              label="API Key（选填）"
              hint={existing?.hasApiKey && !api_key_input ? "已保存 Key；留空则保持不变。" : undefined}
            >
              <div className="flex items-center gap-1.5">
                <TextInput
                  variant="filled"
                  className="font-mono"
                  type={isMobilePlatform() || revealed_key !== null ? "text" : "password"}
                  value={revealed_key !== null && !api_key_input ? revealed_key : api_key_input}
                  placeholder={existing?.hasApiKey ? "••••••••••••" : "sk-…"}
                  autoComplete="off"
                  autoCorrect="off"
                  autoCapitalize="off"
                  spellCheck={false}
                  onChange={(event) => {
                    if (revealed_key !== null) {
                      setRevealedKey(null);
                    }
                    setApiKeyInput(event.target.value);
                  }}
                />
                {existing?.hasApiKey ? (
                  <IconButton
                    label={revealed_key !== null ? "隐藏 API Key" : "显示 API Key"}
                    disabled={is_revealing}
                    onClick={() => void handleRevealKey()}
                  >
                    {revealed_key !== null ? <EyeOff size={16} /> : <Eye size={16} />}
                  </IconButton>
                ) : null}
              </div>
            </Field>

            {/* 自定义请求头 */}
            <div className="flex flex-col gap-2 border-t border-line pt-3.5">
              <span className="text-[12.5px] font-medium text-fg-soft">自定义请求头</span>
              {headers.length > 0 ? (
                <div className="flex flex-col gap-2">
                  {headers.map((row) => (
                    <div
                      key={row.row_id}
                      className="flex items-center gap-1.5"
                    >
                      <button
                        type="button"
                        role="checkbox"
                        aria-checked={row.enabled}
                        aria-label={row.enabled ? "停用请求头" : "启用请求头"}
                        onClick={() => updateHeaderRow(row.row_id, { enabled: !row.enabled })}
                        className={cn(
                          "inline-flex size-5 shrink-0 items-center justify-center rounded-[5px] transition-colors",
                          row.enabled
                            ? "bg-accent text-accent-fg"
                            : "border border-fg/20 bg-transparent",
                        )}
                      >
                        {row.enabled ? <Check size={12} strokeWidth={3} /> : null}
                      </button>
                      <TextInput
                        variant="filled"
                        value={row.key}
                        placeholder="键"
                        aria-label="请求头键名"
                        className="h-10 min-w-0 flex-1 px-3 font-mono text-[13px]"
                        onChange={(event) =>
                          updateHeaderRow(row.row_id, { key: event.target.value })
                        }
                      />
                      <TextInput
                        variant="filled"
                        value={row.value}
                        placeholder="值"
                        aria-label="请求头值"
                        className="h-10 min-w-0 flex-[1.2] px-3 font-mono text-[13px]"
                        onChange={(event) =>
                          updateHeaderRow(row.row_id, { value: event.target.value })
                        }
                      />
                      <IconButton
                        label="删除请求头"
                        size="sm"
                        className="text-fg-soft hover:text-danger"
                        onClick={() => removeHeaderRow(row.row_id)}
                      >
                        <Trash2 size={15} />
                      </IconButton>
                    </div>
                  ))}
                </div>
              ) : null}
              <Button
                variant="secondary"
                size="sm"
                className="self-start border-0 bg-fg/[0.045] hover:bg-fg/[0.08]"
                onClick={addHeaderRow}
              >
                <Plus size={14} />
                增加更多请求头
              </Button>
            </div>
          </Surface>

          {/* 添加模型与模型列表 */}
          <section className="flex flex-col gap-2">
            <div className="flex items-center justify-between gap-2">
              <GroupLabel>添加模型</GroupLabel>
              <Button
                size="sm"
                variant="secondary"
                onClick={() => setPullSheetOpen(true)}
              >
                <Download size={14} />
                拉取模型
              </Button>
            </div>

            <Surface className="flex flex-col gap-3 p-3.5">
              <div className="flex items-center gap-2">
                <div className="relative min-w-0 flex-1">
                  <Search
                    size={15}
                    className="pointer-events-none absolute left-3 top-1/2 -translate-y-1/2 text-fg-soft"
                    aria-hidden="true"
                  />
                  <TextInput
                    variant="filled"
                    value={model_query}
                    placeholder="搜索模型"
                    aria-label="搜索已添加模型"
                    className="h-10 pl-9"
                    onChange={(event) => setModelQuery(event.target.value)}
                  />
                </div>
                <IconButton
                  label={is_batch_mode ? "退出多选" : "多选批量操作"}
                  variant={is_batch_mode ? "primary" : "secondary"}
                  className={cn(
                    !is_batch_mode && "border-0 bg-fg/[0.045] hover:bg-fg/[0.08]",
                  )}
                  onClick={() => {
                    setBatchMode((prev) => !prev);
                    setBatchSelected(new Set());
                  }}
                >
                  <ListChecks size={17} />
                </IconButton>
              </div>

              <Collapse open={is_batch_mode}>
                <div className="flex flex-wrap items-center gap-1.5 rounded-[11px] bg-fg/[0.04] px-2.5 py-2">
                  <span className="mr-auto text-[12.5px] font-medium tabular-nums text-fg-soft">
                    已选 {batch_selected.size} 项
                  </span>
                  <Button
                    size="sm"
                    variant="ghost"
                    onClick={() => {
                      const all_visible = filtered_models.every((id) => batch_selected.has(id));
                      setBatchSelected(all_visible ? new Set() : new Set(filtered_models));
                    }}
                  >
                    全选
                  </Button>
                  <Button
                    size="sm"
                    variant="secondary"
                    disabled={batch_selected.size === 0}
                    onClick={() => applyBatchEnabled(true)}
                  >
                    启用
                  </Button>
                  <Button
                    size="sm"
                    variant="secondary"
                    disabled={batch_selected.size === 0}
                    onClick={() => applyBatchEnabled(false)}
                  >
                    停用
                  </Button>
                  <Button
                    size="sm"
                    variant="danger"
                    disabled={batch_selected.size === 0}
                    onClick={applyBatchDelete}
                  >
                    删除
                  </Button>
                </div>
              </Collapse>

              {filtered_models.length === 0 ? (
                <p className="rounded-[12px] bg-fg/[0.03] px-3 py-6 text-center text-[13px] text-fg-soft">
                  {models.length === 0
                    ? "还没有模型，可点击「拉取模型」或「新增自定义模型」"
                    : "未找到匹配的模型"}
                </p>
              ) : (
                <div className="flex flex-col gap-2">
                  {filtered_models.map((model_id) => {
                    const setting = normalizeModelSetting(model_settings[model_id]);
                    const is_checked = is_batch_mode
                      ? batch_selected.has(model_id)
                      : setting.enabled;

                    return (
                      <div
                        key={model_id}
                        className={cn(
                          "flex w-full min-w-0 items-center gap-2.5 rounded-[12px] bg-fg/[0.045] p-3",
                          "transition-colors duration-[var(--duration-quick)] hover:bg-fg/[0.075]",
                          !is_batch_mode && !setting.enabled && "opacity-60",
                        )}
                      >
                        <button
                          type="button"
                          role="checkbox"
                          aria-checked={is_checked}
                          aria-label={
                            is_batch_mode
                              ? `选中 ${model_id}`
                              : setting.enabled
                                ? `停用 ${model_id}`
                                : `启用 ${model_id}`
                          }
                          onClick={(event) => {
                            event.stopPropagation();
                            if (is_batch_mode) {
                              toggleBatchSelect(model_id);
                            } else {
                              toggleModelEnabled(model_id);
                            }
                          }}
                          className={cn(
                            "touch-target inline-flex size-[18px] shrink-0 items-center justify-center rounded-[5px] transition-colors",
                            is_checked
                              ? "bg-accent text-accent-fg"
                              : "border border-fg/20 bg-transparent",
                          )}
                        >
                          {is_checked ? <Check size={11} strokeWidth={3} /> : null}
                        </button>

                        <button
                          type="button"
                          onClick={() => {
                            if (is_batch_mode) {
                              toggleBatchSelect(model_id);
                            } else {
                              setEditingModelId(model_id);
                            }
                          }}
                          className="flex min-w-0 flex-1 flex-col justify-between gap-2 text-left"
                        >
                          <ModelCardContent
                            config={draft_view}
                            model={model_id}
                            title_class_name="text-[14px]"
                            trailing={
                              is_batch_mode ? null : (
                                <ChevronRight
                                  size={16}
                                  className="shrink-0 text-muted"
                                  aria-hidden="true"
                                />
                              )
                            }
                          />
                        </button>
                      </div>
                    );
                  })}
                </div>
              )}

              <Button
                variant="secondary"
                className="w-full border-0 bg-fg/[0.045] hover:bg-fg/[0.08]"
                onClick={() => setEditingModelId("")}
              >
                <Plus size={15} />
                新增自定义模型
              </Button>
            </Surface>
          </section>
        </div>
      </ElasticScrollView>

      <ProviderPresetSheet
        open={is_preset_sheet_open}
        onOpenChange={setPresetSheetOpen}
        selected_preset_id={preset_id}
        on_select={handlePresetSelect}
      />

      <ModelConfigDrawer
        open={editing_model_id !== null}
        onOpenChange={(open) => {
          if (!open) {
            setEditingModelId(null);
          }
        }}
        model_id={editing_model_id ?? ""}
        existing_setting={
          editing_model_id ? model_settings[editing_model_id] : undefined
        }
        existing_models={models}
        on_save={handleModelDrawerSave}
        on_remove={handleRemoveModel}
      />

      <AvailableModelsSheet
        open={is_pull_sheet_open}
        onOpenChange={setPullSheetOpen}
        base_url={base_url}
        api_key={api_key_input}
        config_id={existing?.id ?? null}
        custom_headers={headers.map(({ enabled, key, value }) => ({ enabled, key, value }))}
        existing_models={models}
        on_save={handlePullSave}
      />
    </div>
  );
}

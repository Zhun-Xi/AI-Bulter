import { useEffect, useRef, useState } from "react";
import type { ReactNode } from "react";
import {
  Check,
  ChevronRight,
  Eye,
  EyeOff,
  Info,
  Loader2,
  Pencil,
  Plug,
  Plus,
  Trash2,
} from "lucide-react";
import type {
  ModelApiFormat,
  ModelCapability,
  ModelConfigInput,
  ModelConfigView,
  ModelInputType,
  ModelReasoningDialect,
  ModelSetting,
  TestModelResult,
} from "@/types/domain";
import { inferModelDefaults, listModelInfos, revealModelApiKey } from "@/api/model_config_api";
import { REASONING_DIALECT_OPTIONS } from "@/shared/lib/model_reasoning_options";
import type { ModelInfo } from "@/api/model_config_api";
import type { InferredModelDefaults } from "@/api/model_config_api";
import { useModelConfigStore } from "@/stores/model_config_store";
import { readErrorMessage, useAppStore } from "@/stores/app_store";
import { cn } from "@/shared/lib/cn";
import {
  DEFAULT_CONTEXT_WINDOW,
  MIN_CONTEXT_WINDOW,
  MODEL_API_FORMAT_OPTIONS,
  MODEL_CAPABILITY_OPTIONS,
  MODEL_INPUT_TYPE_OPTIONS,
  MODEL_REASONING_LEVEL_OPTIONS,
  createDefaultModelSetting,
  findHighestLevel,
  findModelSetting,
  formatContextWindowLabel,
} from "@/shared/lib/model_setting";
import {
  MODEL_PROVIDER_PRESETS,
} from "@/shared/lib/model_provider_presets";
import type { ModelProviderPreset } from "@/shared/lib/model_provider_presets";
import { SelectDropdown } from "@/shared/ui/select_dropdown";
import { Button } from "@/shared/ui/button";
import { Collapse } from "@/shared/ui/collapse";
import { IconButton } from "@/shared/ui/icon_button";
import { TextInput } from "@/shared/ui/text_input";
import { Switch } from "@/shared/ui/switch";
import { EmptyState } from "@/shared/ui/empty_state";
import { SectionHeader } from "@/shared/ui/section_header";
import { isMobilePlatform } from "@/shared/lib/platform";
import {
  Dialog,
  DialogBody,
  DialogContent,
  DialogFooter,
  DialogHeader,
} from "@/shared/ui/dialog";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from "@/shared/ui/dropdown_menu";

/** 单个模型的编辑草稿。 */
interface ModelDraft {
  model_id: string;
  enabled: boolean;
  supports_reasoning: boolean;
  /** 推理参数方言；勾选了档位但方言还是 none 时，保存时自动升级为 openai。 */
  reasoning_dialect: ModelReasoningDialect;
  context_window: string;
  max_output_tokens: string;
  input_types: ModelInputType[];
  capabilities: ModelCapability[];
  reasoning_levels: string[];
  /** 模型级采样温度；空串表示沿用厂商层。 */
  temperature: string;
  /** 模型级最大输出 token；空串表示沿用厂商层。 */
  max_tokens: string;
  /** 自定义推理参数字段名；空串表示走内置方言映射。 */
  reasoning_param_name: string;
}


function createModelDraft(setting: ModelSetting, model_id: string): ModelDraft {
  // 存量自洽修正：旧版勾了档位但方言还是「不发送」，档位永远发不出去；
  // 打开弹窗时就显示为 openai，用户保存即落库。显式改回 none 会被尊重。
  const dialect =
    setting.reasoningLevels.length > 0 && setting.reasoningDialect === "none"
      ? "openai"
      : setting.reasoningDialect;
  return {
    model_id,
    enabled: setting.enabled,
    supports_reasoning: setting.supportsReasoning,
    reasoning_dialect: dialect,
    context_window: setting.contextWindow != null ? String(setting.contextWindow) : "",
    max_output_tokens:
      setting.maxOutputTokens != null ? String(setting.maxOutputTokens) : "",
    input_types: [...setting.inputTypes],
    capabilities: [...setting.capabilities],
    reasoning_levels: [...setting.reasoningLevels],
    temperature: setting.temperature != null ? String(setting.temperature) : "",
    max_tokens: setting.maxTokens != null ? String(setting.maxTokens) : "",
    reasoning_param_name: setting.reasoningParamName ?? "",
  };
}

function toggleInList<T>(list: T[], value: T): T[] {
  return list.includes(value) ? list.filter((item) => item !== value) : [...list, value];
}

/** 高级配置里的可选按钮：中性选中态，选中时显示勾选标记。 */
function ToggleChip({
  selected,
  disabled,
  mono,
  aria_label,
  onClick,
  children,
}: {
  selected: boolean;
  disabled?: boolean;
  mono?: boolean;
  aria_label?: string;
  onClick: () => void;
  children: ReactNode;
}) {
  return (
    <button
      type="button"
      aria-pressed={selected}
      aria-label={aria_label}
      disabled={disabled}
      onClick={onClick}
      className={cn(
        "flex h-8 items-center gap-1.5 rounded-control border px-2.5 text-[12px] transition-colors",
        "touch:min-h-11",
        selected
          ? "border-fg/30 bg-canvas text-fg"
          : "border-line bg-bg text-muted hover:bg-canvas",
        mono && "font-mono",
        disabled && "cursor-default",
      )}
    >
      <span aria-hidden="true" className="inline-flex size-3 shrink-0 items-center justify-center">
        {selected ? <Check size={12} /> : null}
      </span>
      {children}
    </button>
  );
}

export function ModelConfigPage() {
  const configs = useModelConfigStore((state) => state.configs);
  const is_loading = useModelConfigStore((state) => state.is_loading);
  const is_saving = useModelConfigStore((state) => state.is_saving);
  const last_error = useModelConfigStore((state) => state.last_error);
  const test_results = useModelConfigStore((state) => state.test_results);
  const refresh = useModelConfigStore((state) => state.refresh);
  const remove = useModelConfigStore((state) => state.remove);
  const testModel = useModelConfigStore((state) => state.testModel);
  const save = useModelConfigStore((state) => state.save);
  const pushToast = useAppStore((state) => state.pushToast);

  const [is_first_load, setFirstLoad] = useState(true);
  // 正在按预设创建配置的厂商 id；用于禁用重复点击。
  const [creating_provider_id, setCreatingProviderId] = useState<string | null>(null);
  // 新建厂商弹窗的目标预设；弹窗里所有字段都可改、可留空。
  const [new_provider_preset, setNewProviderPreset] = useState<ModelProviderPreset | null>(null);
  const [deleting_config, setDeletingConfig] = useState<ModelConfigView | null>(null);
  const [is_deleting, setDeleting] = useState(false);
  // 逐模型测试的进行中标记，key 为 `config_id:model_id`。
  const [testing_model_keys, setTestingModelKeys] = useState<string[]>([]);
  // 模型编辑弹窗目标；`model_id` 为空串表示「新增模型」。
  const [model_target, setModelTarget] = useState<{
    config_id: string;
    model_id: string;
  } | null>(null);

  useEffect(() => {
    void refresh().finally(() => setFirstLoad(false));
  }, [refresh]);

  const is_initial_loading = is_first_load || (is_loading && configs.length === 0);

  /**
   * 内联保存：把整份配置原样回传，只覆盖 `overrides` 里的字段。
   *
   * `save_model_config` 是整配置覆盖语义——漏传 `models` 会把模型列表截断，
   * 漏传 `temperature` 会重置默认值。因此这里始终带回全部字段。
   */
  async function saveConfigWith(
    config: ModelConfigView,
    overrides: Partial<ModelConfigInput>,
  ): Promise<boolean> {
    const saved = await save({
      id: config.id,
      name: config.name,
      baseUrl: config.baseUrl,
      model: config.models[0] ?? config.model,
      models: config.models,
      temperature: config.temperature,
      maxTokens: config.maxTokens,
      contextWindow: config.contextWindow,
      apiFormat: config.apiFormat,
      modelSettings: config.modelSettings,
      extraParams: config.extraParams,
      isDefault: config.isDefault,
      ...overrides,
    });
    return saved !== null;
  }

  /**
   * 拉取该厂商的模型列表并写回配置（前 8 个全部启用）。
   *
   * 失败（网络、无 Key 401 等）直接抛错给调用方——新建厂商时 Key 还没填，
   * 多数网关的 `/models` 都会 401，这必须让用户知道而不是静默只剩占位模型。
   * 方言按 Base URL 匹配厂商预设带入（如 DeepSeek → thinking 字段），
   * 匹配不上时留空，由模型弹窗勾选档位时自动升级。
   */
  async function fetchAndApplyModels(config: ModelConfigView): Promise<number> {
    const preset = MODEL_PROVIDER_PRESETS.find(
      (candidate) => candidate.base_url !== "" && candidate.base_url === config.baseUrl,
    );
    const dialect = preset?.reasoning_dialect ?? "none";
    const infos = await listModelInfos({
      baseUrl: config.baseUrl,
      apiKey: null,
      configId: config.id,
    });
    const picked = infos.slice(0, MAX_AUTO_MODELS);
    if (picked.length === 0) {
      return 0;
    }
    const next_settings: Record<string, ModelSetting> = {};
    // 预设自带默认档位（多为 off）：方言 + 档位一起带入，
    // 否则新拉的模型默认不发思考参数，用户会以为「模型不会思考」。
    const preset_effort = preset?.reasoning_effort ?? null;
    const preset_levels =
      preset_effort && preset_effort !== "off" ? [preset_effort] : [];
    for (const info of picked) {
      next_settings[info.id] = {
        ...createDefaultModelSetting(),
        enabled: true,
        reasoningDialect: dialect,
        reasoningEffort: preset_effort === "off" ? null : preset_effort,
        reasoningLevels: preset_levels,
        contextWindow: info.contextWindow,
        maxOutputTokens: info.maxOutputTokens,
        inputTypes:
          info.inputModalities.length > 0
            ? (info.inputModalities.filter((item) =>
                ["text", "image", "video", "pdf"].includes(item),
              ) as ModelSetting["inputTypes"])
            : ["text"],
      };
    }
    const models = picked.map((info) => info.id);
    const saved = await save({
      id: config.id,
      name: config.name,
      baseUrl: config.baseUrl,
      // 拉到的列表可能不含占位主模型，此时主模型跟着列表走。
      model: models.includes(config.model) ? config.model : models[0],
      models,
      temperature: config.temperature,
      maxTokens: config.maxTokens,
      contextWindow: config.contextWindow,
      apiFormat: config.apiFormat,
      modelSettings: next_settings,
      extraParams: config.extraParams,
      isDefault: config.isDefault,
    });
    return saved ? models.length : 0;
  }

  /**
   * 按弹窗草稿新建厂商配置：模型列表一律从空开始，绝不放占位模型。
   *
   * 创建后按 Key 情况拉取模型：
   * - 填了 Key：拉取成功写回列表；失败弹具体错误（有 Key 还失败是真问题）。
   * - Key 留空：同样尝试拉取（部分网关 `/models` 无需鉴权），拉不到就留空，不打扰。
   */
  async function handleCreateProvider(
    preset: ModelProviderPreset,
    draft: NewProviderDraft,
  ): Promise<void> {
    if (creating_provider_id) {
      return;
    }
    const api_key = draft.api_key.trim();
    setCreatingProviderId(preset.id);
    try {
      const created = await save({
        id: null,
        name: draft.name,
        baseUrl: draft.base_url,
        model: "",
        models: [],
        apiKey: api_key || null,
        temperature: 0.7,
        maxTokens: null,
        contextWindow: preset.context_window ?? DEFAULT_CONTEXT_WINDOW,
        apiFormat: draft.api_format,
        isDefault: configs.length === 0,
      });
      if (!created) {
        return;
      }
      setNewProviderPreset(null);
      pushToast(`已创建「${created.name}」`);
      if (!created.baseUrl) {
        // 没有 Base URL 无从拉取，模型列表按约定留空。
        return;
      }
      try {
        const count = await fetchAndApplyModels(created);
        if (count > 0) {
          pushToast(`已自动添加 ${count} 个模型`);
        }
        // 拉到 0 个：列表留空；Key 已填时由下方 catch 分支报错，这里不重复打扰。
      } catch (error) {
        if (api_key) {
          pushToast(readErrorMessage(error, "自动拉取模型失败"), "error");
        }
        // Key 留空时多数网关会 401/校验失败——按约定留空，不弹错误。
      }
    } finally {
      setCreatingProviderId(null);
    }
  }

  /**
   * 卡片内联保存入口：Key 首次保存成功且该配置模型列表为空时，自动补拉模型列表。
   *
   * 空列表判定：创建流程可能留下空列表（拉取失败/没填 Key），填上 Key 后应自动补拉；
   * 已有模型的配置不自动重拉，避免覆盖手工整理的列表。
   */
  async function handleSaveField(
    config: ModelConfigView,
    overrides: Partial<ModelConfigInput>,
  ): Promise<void> {
    const ok = await saveConfigWith(config, overrides);
    if (!ok || !overrides.apiKey || config.models.length > 0) {
      return;
    }
    try {
      const count = await fetchAndApplyModels(config);
      if (count > 0) {
        pushToast(`已自动添加 ${count} 个模型`);
      }
    } catch (error) {
      pushToast(readErrorMessage(error, "自动拉取模型失败"), "error");
    }
  }

  /** 列表行开关：直接把该模型 `enabled` 取反并落库，不再打开编辑弹窗。 */
  async function handleToggleModel(config: ModelConfigView, model_id: string): Promise<void> {
    // 保留每条设置的原始字段（含表单不再编辑的映射），只改目标模型的 enabled。
    const next_settings: Record<string, ModelSetting> = {};
    for (const [key, value] of Object.entries(config.modelSettings)) {
      next_settings[key] = { ...createDefaultModelSetting(), ...value };
    }
    const current_setting = next_settings[model_id] ?? createDefaultModelSetting();
    const next_enabled = current_setting.enabled === false;
    next_settings[model_id] = { ...current_setting, enabled: next_enabled };
    const saved = await save({
      id: config.id,
      name: config.name,
      baseUrl: config.baseUrl,
      model: config.models[0],
      models: config.models,
      temperature: config.temperature,
      maxTokens: config.maxTokens,
      contextWindow: config.contextWindow,
      apiFormat: config.apiFormat,
      modelSettings: next_settings,
      extraParams: config.extraParams,
      isDefault: config.isDefault,
    });
    if (saved) {
      pushToast(`${next_enabled ? "已启用" : "已停用"}模型 ${model_id}`);
    }
  }

  async function handleTestModel(config: ModelConfigView, model_id: string): Promise<void> {
    if (testing_model_keys.includes(`${config.id}:${model_id}`)) {
      return;
    }
    setTestingModelKeys((previous) => [...previous, `${config.id}:${model_id}`]);
    try {
      await testModel(config.id, model_id);
    } finally {
      setTestingModelKeys((previous) =>
        previous.filter((key) => key !== `${config.id}:${model_id}`),
      );
    }
  }

  async function handleDelete(): Promise<void> {
    if (!deleting_config) {
      return;
    }
    setDeleting(true);
    try {
      const target_name = deleting_config.name;
      const target_id = deleting_config.id;
      await remove(target_id);
      const still_exists = useModelConfigStore
        .getState()
        .configs.some((item) => item.id === target_id);
      if (!still_exists) {
        pushToast(`已删除模型配置「${target_name}」`);
      }
      setDeletingConfig(null);
    } finally {
      setDeleting(false);
    }
  }

  return (
    <div className="mx-auto flex w-full max-w-[880px] flex-col gap-4">
      <SectionHeader
        title="模型"
        description="可保存多套 OpenAI 兼容配置；每个模型可单独设置上下文窗口、输入类型与推理档位。"
        action={
          <DropdownMenu>
            <DropdownMenuTrigger asChild>
              <Button
                variant="secondary"
                size="sm"
                disabled={creating_provider_id !== null}
              >
                <Plus size={15} />
                {creating_provider_id !== null ? "创建中…" : "新增配置"}
              </Button>
            </DropdownMenuTrigger>
            <DropdownMenuContent align="end" className="max-h-80 overflow-y-auto">
              {/* 选预设只是预填弹窗；字段都可改、可留空。 */}
              {MODEL_PROVIDER_PRESETS.map((preset) => (
                <DropdownMenuItem
                  key={preset.id}
                  onSelect={() => setNewProviderPreset(preset)}
                >
                  {preset.label}
                </DropdownMenuItem>
              ))}
            </DropdownMenuContent>
          </DropdownMenu>
        }
      />

      {new_provider_preset ? (
        <NewProviderDialog
          preset={new_provider_preset}
          is_creating={creating_provider_id !== null}
          on_cancel={() => setNewProviderPreset(null)}
          on_create={(draft) => void handleCreateProvider(new_provider_preset, draft)}
        />
      ) : null}

      {is_initial_loading ? (
        <Card>
          <p className="text-[13px] text-muted">正在加载模型配置…</p>
        </Card>
      ) : null}

      {!is_initial_loading && last_error && configs.length === 0 ? (
        <Card>
          <p className="break-words text-[12.5px] text-danger">{last_error}</p>
          <Button size="sm" className="mt-3" onClick={() => void refresh()}>
            重试
          </Button>
        </Card>
      ) : null}

      {!is_initial_loading && !last_error && configs.length === 0 ? (
        <div className="rounded-panel border border-line bg-bg shadow-card">
          <EmptyState
            title="还没有模型配置"
            description="添加一套 OpenAI 兼容服务后即可开始对话，API Key 会安全存入系统钥匙串。"
            action={
              <DropdownMenu>
                <DropdownMenuTrigger asChild>
                  <Button
                    variant="secondary"
                    disabled={creating_provider_id !== null}
                  >
                    <Plus size={15} />
                    {creating_provider_id !== null ? "创建中…" : "新增配置"}
                  </Button>
                </DropdownMenuTrigger>
                <DropdownMenuContent align="end" className="max-h-80 overflow-y-auto">
                  {MODEL_PROVIDER_PRESETS.map((preset) => (
                    <DropdownMenuItem
                      key={preset.id}
                      onSelect={() => setNewProviderPreset(preset)}
                    >
                      {preset.label}
                    </DropdownMenuItem>
                  ))}
                </DropdownMenuContent>
              </DropdownMenu>
            }
          />
        </div>
      ) : null}

      <div className="flex flex-col gap-4">
        {configs.map((config) => (
          <ProviderCard
            key={config.id}
            config={config}
            model_test_results={test_results}
            testing_model_keys={testing_model_keys}
            is_saving={is_saving}
            on_test_model={(model_id) => void handleTestModel(config, model_id)}
            on_toggle_model={(model_id) => void handleToggleModel(config, model_id)}
            on_delete={() => setDeletingConfig(config)}
            on_save_field={(overrides) => void handleSaveField(config, overrides)}
            on_edit_model={(model_id) => setModelTarget({ config_id: config.id, model_id })}
          />
        ))}
      </div>

      <ModelSettingsDialog
        target={model_target}
        configs={configs}
        is_saving={is_saving}
        onClose={() => setModelTarget(null)}
      />

      <Dialog
        open={deleting_config !== null}
        onOpenChange={(open) => {
          if (!open && !is_deleting) {
            setDeletingConfig(null);
          }
        }}
      >
        <DialogContent>
          <DialogHeader
            title="删除模型配置"
            description={
              deleting_config
                ? `「${deleting_config.name}」的 API Key 会同时从系统钥匙串中删除。`
                : ""
            }
          />
          <DialogFooter>
            <Button variant="secondary" onClick={() => setDeletingConfig(null)}>
              取消
            </Button>
            <Button
              variant="danger"
              disabled={is_deleting}
              onClick={() => void handleDelete()}
            >
              {is_deleting ? "删除中…" : "删除"}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </div>
  );
}

function Card({ children }: { children: ReactNode }) {
  return (
    <div className="rounded-panel border border-line bg-bg p-5 shadow-card md:p-6">
      {children}
    </div>
  );
}

/** 一张厂商配置卡片：Base URL / API 格式 / API Key / 模型列表全部常显。 */
function ProviderCard({
  config,
  model_test_results,
  testing_model_keys,
  is_saving,
  on_test_model,
  on_toggle_model,
  on_delete,
  on_save_field,
  on_edit_model,
}: {
  config: ModelConfigView;
  model_test_results: Record<string, TestModelResult>;
  testing_model_keys: string[];
  is_saving: boolean;
  on_test_model: (model_id: string) => void;
  on_toggle_model: (model_id: string) => void;
  on_delete: () => void;
  on_save_field: (overrides: Partial<ModelConfigInput>) => void;
  on_edit_model: (model_id: string) => void;
}) {
  // 默认收起：配置多了以后一屏能看到的厂商更多。
  const [is_expanded, setExpanded] = useState(false);
  // 内联编辑的本地草稿；失焦时才提交。
  const [name_draft, setNameDraft] = useState(config.name);
  const [base_url_draft, setBaseUrlDraft] = useState(config.baseUrl);
  const [key_draft, setKeyDraft] = useState("");
  const [revealed_key, setRevealedKey] = useState<string | null>(null);
  const [is_revealing, setRevealing] = useState(false);
  // 读不到明文时只提示一次，避免反复点击把提示刷屏。
  const [has_warned_missing_key, setWarnedMissingKey] = useState(false);
  const pushToast = useAppStore((state) => state.pushToast);

  // 配置从后端刷新后同步草稿，避免显示过期值。
  useEffect(() => {
    setNameDraft(config.name);
    setBaseUrlDraft(config.baseUrl);
  }, [config.name, config.baseUrl]);

  async function toggleKeyVisible(): Promise<void> {
    if (revealed_key !== null) {
      setRevealedKey(null);
      return;
    }
    if (!config.hasApiKey) {
      return;
    }
    setRevealing(true);
    try {
      const plain = await revealModelApiKey(config.id);
      if (!plain) {
        // 钥匙串里没有可读的 Key（例如导入的旧数据）。只提示一次：
        // 反复点击不应该堆出一列相同的 toast。
        if (!has_warned_missing_key) {
          pushToast("这个配置里没有可显示的 Key，重新填写一次即可", "info");
          setWarnedMissingKey(true);
        }
        return;
      }
      setRevealedKey(plain);
    } catch {
      // 钥匙串不可用时保持掩码显示。
    } finally {
      setRevealing(false);
    }
  }

  const api_format_label =
    MODEL_API_FORMAT_OPTIONS.find((option) => option.value === config.apiFormat)?.label ??
    config.apiFormat;
  // 已保存时显示真实 Key（点开眼睛后）或掩码；未保存时显示用户正在输入的草稿。
  const key_value = revealed_key ?? (config.hasApiKey ? "••••••••••••••••" : key_draft);

  return (
    <article className="rounded-panel border border-line bg-bg shadow-card">
      {/*
        手机上 Key 徽标独占第二行：与厂商名、操作按钮挤在同一行时厂商名会被截到只剩几个字。
      */}
      <div className="flex flex-wrap items-center gap-3 px-4 py-3">
        <div className="flex min-w-0 flex-1 items-center gap-2">
          <IconButton
            label={is_expanded ? "收起配置" : "展开配置"}
            size="sm"
            onClick={() => setExpanded((value) => !value)}
          >
            <ChevronRight
              size={15}
              className={cn("transition-transform duration-200", is_expanded && "rotate-90")}
            />
          </IconButton>
          {is_expanded ? (
            <TextInput
              value={name_draft}
              aria-label="配置名称"
              className="h-8 max-w-[260px] font-medium"
              onChange={(event) => setNameDraft(event.target.value)}
              onBlur={(event) => {
                const next = event.target.value.trim();
                if (!next || next === config.name) {
                  setNameDraft(config.name);
                  return;
                }
                on_save_field({ name: next });
              }}
            />
          ) : (
            <h3 className="truncate text-[14px] font-semibold tracking-[-0.01em] text-fg">
              {config.name}
            </h3>
          )}
          <span className="shrink-0 rounded-full bg-canvas px-2 text-[10.5px] leading-5 text-muted">
            {config.models.length} 个模型
          </span>
        </div>
        <div className="max-md:order-last max-md:basis-full">
          <span
            className={cn(
              "inline-block rounded-full px-2 text-[10.5px] leading-5",
              config.hasApiKey ? "bg-canvas text-muted" : "bg-danger/10 text-danger",
            )}
          >
            {config.hasApiKey ? "已保存 Key" : "未配置 Key"}
          </span>
        </div>
        <DropdownMenu>
          <DropdownMenuTrigger asChild>
            {/* 桌面上与 Key 徽标保持原先 4px 的间距（外层间距 12px 抵掉 8px）。 */}
            <IconButton label="配置操作" size="sm" className="md:-ml-2">
              <span className="text-[15px] leading-none">⋯</span>
            </IconButton>
          </DropdownMenuTrigger>
          <DropdownMenuContent align="end">
            <DropdownMenuItem tone="danger" onSelect={on_delete}>
              <Trash2 size={14} />
              删除
            </DropdownMenuItem>
          </DropdownMenuContent>
        </DropdownMenu>
      </div>

      <Collapse open={is_expanded}>
        <div className="flex flex-col gap-3 border-t border-line/70 px-4 py-3">
          <FieldRow label="Base URL">
            <TextInput
              value={base_url_draft}
              aria-label="Base URL"
              className="font-mono"
              placeholder="https://api.openai.com/v1"
              onChange={(event) => setBaseUrlDraft(event.target.value)}
              onBlur={(event) => {
                const next = event.target.value.trim();
                // 允许清空（自定义厂商的占位态）；发送前有兜底校验。
                if (next === config.baseUrl) {
                  setBaseUrlDraft(config.baseUrl);
                  return;
                }
                on_save_field({ baseUrl: next });
              }}
            />
          </FieldRow>

          <FieldRow label="API 格式">
            <SelectDropdown
              value={config.apiFormat}
              aria_label="API 格式"
              options={MODEL_API_FORMAT_OPTIONS.map((option) => ({
                value: option.value,
                label: option.label,
              }))}
              onChange={(next) => on_save_field({ apiFormat: next as ModelConfigView["apiFormat"] })}
            />
            <span className="mt-1 block text-[11.5px] text-muted">{api_format_label}</span>
          </FieldRow>

          <FieldRow label="API Key">
            <div className="relative min-w-0">
              <TextInput
                // 移动端固定 text：password 会触发系统安全键盘，那个键盘常无粘贴按钮。
                type={isMobilePlatform() || revealed_key !== null ? "text" : "password"}
                value={key_value}
                aria-label="API Key"
                autoComplete="off"
                autoCorrect="off"
                autoCapitalize="off"
                spellCheck={false}
                readOnly={config.hasApiKey}
                placeholder={config.hasApiKey ? "" : "sk-…"}
                className="pr-9 font-mono"
                onChange={(event) => {
                  // 只有未保存过 Key 时才允许直接输入。
                  if (!config.hasApiKey) {
                    setKeyDraft(event.target.value);
                  }
                }}
                onBlur={(event) => {
                  // 用事件里的当前值：`key_draft` 在「输入后立即失焦」时还是旧值。
                  const next = event.target.value.trim();
                  if (config.hasApiKey || !next) {
                    return;
                  }
                  on_save_field({ apiKey: next });
                  setKeyDraft("");
                }}
              />
              <IconButton
                label={
                  revealed_key !== null
                    ? "隐藏 API Key"
                    : has_warned_missing_key
                      ? "Key 无法读取"
                      : "显示 API Key"
                }
                size="sm"
                disabled={!config.hasApiKey || is_revealing}
                title={
                  !config.hasApiKey
                    ? "尚未保存 Key"
                    : has_warned_missing_key
                      ? "这个配置里没有可显示的 Key，重新填写一次即可"
                      : undefined
                }
                className="absolute right-0.5 top-0.5 text-muted"
                onClick={() => void toggleKeyVisible()}
              >
                {revealed_key !== null ? <EyeOff size={14} /> : <Eye size={14} />}
              </IconButton>
            </div>
          </FieldRow>

          <div className="mt-1 flex flex-wrap items-center justify-between gap-2">
            <span className="text-[13px] font-medium text-fg">模型列表</span>
            <Button
              size="sm"
              variant="secondary"
              onClick={() => on_edit_model("")}
            >
              <Plus size={14} />
              添加模型
            </Button>
          </div>

          {config.models.length === 0 ? (
            <div className="flex h-12 items-center gap-2 rounded-control border border-dashed border-line-strong px-3 text-[12.5px] text-muted">
              <Info size={14} className="shrink-0" />
              还没有模型，点「添加模型」开始配置。
            </div>
          ) : (
            <div className="overflow-hidden rounded-control border border-line">
              {config.models.map((model_id, index) => (
                <ModelRow
                  key={model_id}
                  config={config}
                  model_id={model_id}
                  is_last={index === config.models.length - 1}
                  is_saving={is_saving}
                  test_result={model_test_results[`${config.id}:${model_id}`]}
                  is_testing={testing_model_keys.includes(`${config.id}:${model_id}`)}
                  has_api_key={config.hasApiKey}
                  on_test={() => on_test_model(model_id)}
                  on_toggle={() => on_toggle_model(model_id)}
                  on_edit={() => on_edit_model(model_id)}
                />
              ))}
            </div>
          )}

          {!config.hasApiKey ? (
            <span className="text-[11.5px] text-muted">未保存 API Key，模型测试不可用。</span>
          ) : null}
        </div>
      </Collapse>
    </article>
  );
}

/** 模型行：名称 + 上下文徽标 + 能力标签 + 测试/编辑/开关。 */
function ModelRow({
  config,
  model_id,
  is_last,
  is_saving,
  test_result,
  is_testing,
  has_api_key,
  on_test,
  on_toggle,
  on_edit,
}: {
  config: ModelConfigView;
  model_id: string;
  is_last: boolean;
  is_saving: boolean;
  test_result: TestModelResult | undefined;
  is_testing: boolean;
  has_api_key: boolean;
  on_test: () => void;
  on_toggle: () => void;
  on_edit: () => void;
}) {
  const setting = findModelSetting(config.modelSettings, model_id);
  const context_window = setting.contextWindow ?? config.contextWindow;

  return (
    <div
      className={cn(
        "flex flex-wrap items-center gap-2 px-3 py-2",
        !is_last && "border-b border-line",
        !setting.enabled && "opacity-60",
      )}
    >
      <div className="flex min-w-0 flex-1 flex-wrap items-center gap-2">
        <span className="min-w-0 truncate font-mono text-[13px] text-fg">{model_id}</span>
        {context_window > 0 ? (
          <span className="shrink-0 rounded-md border border-line bg-canvas px-1.5 font-mono text-[11px] text-muted">
            {formatContextWindowLabel(context_window)}
          </span>
        ) : null}
        {setting.inputTypes.includes("image") ? (
          <span className="shrink-0 rounded-full border border-line bg-canvas px-2 text-[10.5px] leading-5 text-muted">
            视觉
          </span>
        ) : null}
        {setting.inputTypes.includes("video") ? (
          <span className="shrink-0 rounded-full border border-line bg-canvas px-2 text-[10.5px] leading-5 text-muted">
            视频
          </span>
        ) : null}
        {setting.capabilities.map((capability) => (
          <span
            key={capability}
            className="shrink-0 rounded-full border border-line bg-canvas px-2 text-[10.5px] leading-5 text-muted"
          >
            {MODEL_CAPABILITY_OPTIONS.find((option) => option.value === capability)?.label ??
              capability}
          </span>
        ))}
        {test_result ? (
          <span
            className={cn(
              "min-w-0 break-words text-[11px]",
              // 成功提示保留绿色：全站唯一的语义色，用于一眼区分成功与失败。
              test_result.ok ? "text-accent" : "text-danger",
            )}
          >
            {test_result.ok
              ? `连接成功 · ${test_result.latencyMs}ms`
              : `连接失败 · ${test_result.message}`}
          </span>
        ) : null}
      </div>
      <IconButton
        label={`测试模型 ${model_id}`}
        size="sm"
        disabled={is_testing || !has_api_key}
        title={!has_api_key ? "请先保存 API Key 后再测试" : `测试模型 ${model_id}`}
        onClick={on_test}
      >
        {is_testing ? (
          <Loader2 size={13} className="animate-spin" />
        ) : (
          <Plug size={13} />
        )}
      </IconButton>
      <IconButton label={`编辑模型 ${model_id}`} size="sm" onClick={on_edit}>
        <Pencil size={13} />
      </IconButton>
      <Switch
        checked={setting.enabled}
        disabled={is_saving}
        aria-label={setting.enabled ? `停用模型 ${model_id}` : `启用模型 ${model_id}`}
        onCheckedChange={on_toggle}
      />
    </div>
  );
}

function FieldRow({ label, children }: { label: string; children: ReactNode }) {
  return (
    <div className="flex flex-col gap-1 sm:flex-row sm:items-center sm:gap-3">
      <span className="shrink-0 text-[12.5px] text-muted sm:w-20">{label}</span>
      <div className="min-w-0 flex-1">{children}</div>
    </div>
  );
}

/** 模型设置弹窗：模型 ID、上下文窗口、最大输出、高级配置（输入类型/能力/推理）。 */
function ModelSettingsDialog({
  target,
  configs,
  is_saving,
  onClose,
}: {
  target: { config_id: string; model_id: string } | null;
  configs: ModelConfigView[];
  is_saving: boolean;
  onClose: () => void;
}) {
  const save = useModelConfigStore((state) => state.save);
  const pushToast = useAppStore((state) => state.pushToast);
  const config = configs.find((item) => item.id === target?.config_id) ?? null;
  const is_new = Boolean(target && target.model_id === "");
  const [draft, setDraft] = useState<ModelDraft>(() =>
    createModelDraft(createDefaultModelSetting(), ""),
  );
  const [is_advanced_open, setAdvancedOpen] = useState(false);
  const [candidates, setCandidates] = useState<string[]>([]);
  const [is_candidate_panel_open, setCandidatePanelOpen] = useState(false);
  const [new_level, setNewLevel] = useState("");
  const [is_adding_level, setAddingLevel] = useState(false);
  // 候选模型（含服务端元信息）按配置缓存，避免每次聚焦都重新请求。
  const candidates_cache = useRef<{ config_id: string; infos: ModelInfo[] } | null>(null);
  const [model_infos, setModelInfos] = useState<ModelInfo[]>([]);
  // 记住用户手动改过的字段：自动填入只覆盖未手动编辑的值。
  const touched_ref = useRef<{
    context_window: boolean;
    max_output_tokens: boolean;
    input_types: boolean;
  }>({
    context_window: false,
    max_output_tokens: false,
    input_types: false,
  });
  // 弹窗打开时的落库初始值；服务端元信息与初始值不同且用户没动过时，自动更新输入框。
  const initial_values_ref = useRef<{ context_window: string; max_output_tokens: string }>({
    context_window: "",
    max_output_tokens: "",
  });

  useEffect(() => {
    if (!target || !config) {
      return;
    }
    setAddingLevel(false);
    setNewLevel("");
    // 新一次编辑/新增，重新允许自动填入。
    touched_ref.current = {
      context_window: false,
      max_output_tokens: false,
      input_types: false,
    };
    // 换配置时先清空候选与元信息，避免短暂显示上一个厂商的数据。
    setCandidates([]);
    setModelInfos([]);
    const next_draft =
      target.model_id === ""
        ? createModelDraft(createDefaultModelSetting(), "")
        : createModelDraft(
            findModelSetting(config.modelSettings, target.model_id),
            target.model_id,
          );
    initial_values_ref.current = {
      context_window: next_draft.context_window.trim(),
      max_output_tokens: next_draft.max_output_tokens.trim(),
    };
    setDraft(next_draft);
    setAdvancedOpen(false);
  }, [target, config]);

  /**
   * 上下文窗口 / 最大输出 Token 的参考值。
   *
   * 优先用 `/models` 返回里服务端声明的元信息（`list_model_infos`）；
   * 没有元信息时退到按模型名的本地推断。两者都拿不到就保持留空。
   * 结果既用于 hint，也会在字段为空且未被手动编辑时自动填入 draft。
   */
  const remote_info: ModelInfo | null =
    model_infos.find((info) => info.id === draft.model_id.trim()) ?? null;
  const inferred: InferredModelDefaults | null = draft.model_id.trim()
    ? inferModelDefaults(draft.model_id)
    : null;
  const defaults: InferredModelDefaults | null = remote_info
    ? {
        contextWindow: remote_info.contextWindow ?? inferred?.contextWindow ?? null,
        maxOutputTokens: remote_info.maxOutputTokens,
        inputTypes:
          remote_info.inputModalities.length > 0
            ? (remote_info.inputModalities.filter((item) =>
                ["text", "image", "video", "pdf"].includes(item),
              ) as InferredModelDefaults["inputTypes"])
            : (inferred?.inputTypes ?? ["text"]),
        hints: remote_info.contextWindow
          ? ["来自服务端 /models 元信息"]
          : (inferred?.hints ?? []),
      }
    : inferred;

  // 元信息到位后立即对当前模型应用一次：编辑已有模型时服务端的新值
  // 能自动更新输入框，不依赖用户手动重输模型 ID。之后切换模型由
  // 输入框 onChange / 候选点击即时调用 applyModelInfo。
  useEffect(() => {
    if (model_infos.length === 0 || !draft.model_id.trim()) {
      return;
    }
    applyModelInfo(draft.model_id);
    // 故意只依赖元信息：draft 变化由调用点负责，这里不重复应用。
  }, [model_infos]);

  // 弹窗打开即按 Base URL 拉取候选模型与元信息；失败静默降级为纯手填。
  // 不依赖候选面板的开关状态：面板只控制下拉是否可见，数据该提前就位。
  useEffect(() => {
    if (!config) {
      return;
    }
    if (candidates_cache.current?.config_id === config.id) {
      const cached = candidates_cache.current.infos;
      setModelInfos(cached);
      setCandidates(cached.map((info) => info.id));
      return;
    }
    let is_cancelled = false;
    void listModelInfos({
      baseUrl: config.baseUrl,
      apiKey: null,
      configId: config.id,
    })
      .then((infos) => {
        if (is_cancelled) {
          return;
        }
        const sliced = infos.slice(0, 100);
        candidates_cache.current = { config_id: config.id, infos: sliced };
        setModelInfos(sliced);
        setCandidates(sliced.map((info) => info.id));
      })
      .catch(() => {
        if (!is_cancelled) {
          // 拉取失败只降级为纯手填，不弹错误。
          setModelInfos([]);
          setCandidates([]);
        }
      });
    return () => {
      is_cancelled = true;
    };
    // 依赖稳定标量：父组件每次渲染都传新的 config 对象引用，
    // 若直接用对象做依赖，effect 会反复 cleanup 把请求取消掉。
  }, [config?.id, config?.baseUrl]);

  /**
   * 按模型 id 就地应用服务端元信息。
   *
   * 直接在输入/选择模型的时机调用，而不是靠 effect 链：
   * 链路依赖 `model_infos` 更新 → `defaults` 重算 → 再写 draft，
   * 中间任何一步的引用变化都会让填入落空。
   * 服务端没给出元信息时退回 `inferModelDefaults` 的按名推断——
   * 弹窗 hint 显示的值必须与自动填入的值同源，否则会出现
   * 「hint 说 1M、保存后徽标还是 66K」的两张皮。
   *
   * 覆盖条件：用户没手动改过，且输入框为空、或还停留在弹窗打开时的落库初始值
   * ——后者是旧版落库的自动值（如预设兜底），服务端报了新值就应该跟上；
   * 用户一旦手动编辑（touched）则以输入框为准。
   */
  function applyModelInfo(model_id: string): void {
    const info = model_infos.find((item) => item.id === model_id.trim());
    const inferred = inferModelDefaults(model_id.trim());
    const context_window = info?.contextWindow ?? inferred.contextWindow;
    const max_output_tokens = info?.maxOutputTokens ?? inferred.maxOutputTokens;
    setDraft((previous) => {
      let next = previous;
      const is_context_still_initial =
        !previous.context_window.trim() ||
        previous.context_window.trim() === initial_values_ref.current.context_window;
      if (
        !touched_ref.current.context_window &&
        context_window != null &&
        is_context_still_initial &&
        previous.context_window.trim() !== String(context_window)
      ) {
        next = { ...next, context_window: String(context_window) };
      }
      const is_output_still_initial =
        !previous.max_output_tokens.trim() ||
        previous.max_output_tokens.trim() === initial_values_ref.current.max_output_tokens;
      if (
        !touched_ref.current.max_output_tokens &&
        max_output_tokens != null &&
        is_output_still_initial &&
        previous.max_output_tokens.trim() !== String(max_output_tokens)
      ) {
        next = { ...next, max_output_tokens: String(max_output_tokens) };
      }
      const only_text =
        previous.input_types.length === 1 && previous.input_types[0] === "text";
      if (!touched_ref.current.input_types && only_text) {
        const inferred_types = (info?.inputModalities ?? inferred.inputTypes).filter((item) =>
          ["text", "image", "video", "pdf"].includes(item),
        ) as ModelDraft["input_types"];
        if (inferred_types.length > 1) {
          next = { ...next, input_types: inferred_types };
        }
      }
      return next;
    });
  }

  function patch<K extends keyof ModelDraft>(key: K, value: ModelDraft[K]): void {
    // 用户一旦手动改动这两个字段，后续自动填入就不再覆盖它。
    if (key === "context_window") {
      touched_ref.current.context_window = true;
    }
    if (key === "max_output_tokens") {
      touched_ref.current.max_output_tokens = true;
    }
    if (key === "input_types") {
      touched_ref.current.input_types = true;
    }
    setDraft((previous) => ({ ...previous, [key]: value }));
  }

  function buildModelSettings(model_id: string): Record<string, ModelSetting> | null {
    if (!config) {
      return null;
    }
    const previous_id = is_new ? null : (target?.model_id ?? null);
    const next_settings: Record<string, ModelSetting> = {};
    for (const [key, value] of Object.entries(config.modelSettings)) {
      // 重命名时把旧 key 迁移到新名字，避免设置丢失。
      const next_key = key === previous_id ? model_id : key;
      // 原样保留表单里已不再编辑的字段，避免保存时被静默清空。
      next_settings[next_key] = { ...createDefaultModelSetting(), ...value };
    }
    const base_setting = next_settings[model_id] ?? createDefaultModelSetting();
    const next_levels = draft.reasoning_levels.map((level) => level.trim()).filter(Boolean);
    // 没有手动指定默认档位的入口：会话里选「默认」时发送勾选档位中的最高档，
    // 用户在对话页随时可以改选其它档位。一个都没勾则不发送。
    const next_effort = findHighestLevel(next_levels);
    next_settings[model_id] = {
      ...base_setting,
      supportsReasoning: draft.supports_reasoning,
      // 方言的自动修正发生在打开弹窗与勾选档位的交互时刻（createModelDraft / 勾档位），
      // 保存时不再代做决定，避免覆盖用户显式选择的「不发送」。
      reasoningDialect: draft.reasoning_dialect,
      reasoningEffort: draft.supports_reasoning ? next_effort : null,
      enabled: draft.enabled,
      contextWindow: draft.context_window.trim() ? Number(draft.context_window) : null,
      maxOutputTokens: draft.max_output_tokens.trim()
        ? Number(draft.max_output_tokens)
        : null,
      inputTypes: draft.input_types.length > 0 ? draft.input_types : ["text"],
      capabilities: draft.capabilities,
      // 推理等级按用户填写的原样保存，不按预设白名单过滤。
      reasoningLevels: next_levels,
      temperature: draft.temperature.trim() ? Number(draft.temperature) : null,
      maxTokens: draft.max_tokens.trim() ? Number(draft.max_tokens) : null,
      reasoningParamName: draft.reasoning_param_name.trim() || null,
    };
    return next_settings;
  }

  async function handleSave(): Promise<void> {
    if (!config) {
      return;
    }
    const model_id = draft.model_id.trim();
    if (!model_id) {
      pushToast("请填写模型 ID", "error");
      return;
    }
    if (is_new && config.models.includes(model_id)) {
      pushToast(`模型 ${model_id} 已存在`, "error");
      return;
    }
    const context_window = draft.context_window.trim() ? Number(draft.context_window) : null;
    if (
      context_window !== null &&
      (!Number.isInteger(context_window) || context_window < MIN_CONTEXT_WINDOW)
    ) {
      pushToast(`上下文窗口需为不小于 ${MIN_CONTEXT_WINDOW} 的整数，或留空继承`, "error");
      return;
    }
    const max_output = draft.max_output_tokens.trim() ? Number(draft.max_output_tokens) : null;
    if (max_output !== null && (!Number.isInteger(max_output) || max_output <= 0)) {
      pushToast("最大输出 Token 需为正整数，或留空继承", "error");
      return;
    }

    const previous_id = is_new ? null : (target?.model_id ?? null);
    const next_models = is_new
      ? [...config.models, model_id]
      : config.models.map((item) => (item === previous_id ? model_id : item));
    const next_settings = buildModelSettings(model_id);
    if (!next_settings) {
      return;
    }

    const saved = await save({
      id: config.id,
      name: config.name,
      baseUrl: config.baseUrl,
      model: next_models[0],
      models: next_models,
      temperature: config.temperature,
      maxTokens: config.maxTokens,
      contextWindow: config.contextWindow,
      apiFormat: config.apiFormat,
      modelSettings: next_settings,
      extraParams: config.extraParams,
      isDefault: config.isDefault,
    });
    if (saved) {
      pushToast(is_new ? `已添加模型 ${model_id}` : `已保存模型 ${model_id}`);
      onClose();
    }
  }

  async function handleDeleteModel(): Promise<void> {
    if (!config || !target || is_new) {
      return;
    }
    const model_id = target.model_id;
    const next_models = config.models.filter((item) => item !== model_id);
    if (next_models.length === 0) {
      pushToast("至少要保留一个模型；如需彻底移除请删除整个配置", "error");
      return;
    }
    const next_settings = { ...config.modelSettings };
    delete next_settings[model_id];
    const saved = await save({
      id: config.id,
      name: config.name,
      baseUrl: config.baseUrl,
      model: next_models[0],
      models: next_models,
      temperature: config.temperature,
      maxTokens: config.maxTokens,
      contextWindow: config.contextWindow,
      apiFormat: config.apiFormat,
      modelSettings: next_settings,
      extraParams: config.extraParams,
      isDefault: config.isDefault,
    });
    if (saved) {
      pushToast(`已移除模型 ${model_id}`);
      onClose();
    }
  }

  /** 追加自定义推理等级；用户填什么就存什么，不限于全局预设。 */
  function handleAddLevel(): void {
    const level = new_level.trim();
    if (!level) {
      setAddingLevel(false);
      setNewLevel("");
      return;
    }
    setDraft((previous) => ({
      ...previous,
      reasoning_levels: previous.reasoning_levels.includes(level)
        ? previous.reasoning_levels
        : [...previous.reasoning_levels, level],
      // 勾档位但方言还是「不发送」时切到 openai：档位得有字段可写才生效。
      reasoning_dialect:
        previous.reasoning_dialect === "none" ? "openai" : previous.reasoning_dialect,
    }));
    setNewLevel("");
    setAddingLevel(false);
  }

  /** 勾选/取消一个预设思考档位；勾选时同上把「不发送」方言升级为 openai。 */
  function handleToggleLevel(level: string): void {
    const is_selected = draft.reasoning_levels.includes(level);
    if (is_selected) {
      handleRemoveLevel(level);
      return;
    }
    setDraft((previous) => ({
      ...previous,
      reasoning_levels: [...previous.reasoning_levels, level],
      reasoning_dialect:
        previous.reasoning_dialect === "none" ? "openai" : previous.reasoning_dialect,
    }));
  }

  /** 取消勾选某个思考档位。允许清空（空 = 对话页不显示强度区）。 */
  function handleRemoveLevel(level: string): void {
    setDraft((previous) => ({
      ...previous,
      reasoning_levels: previous.reasoning_levels.filter((item) => item !== level),
    }));
  }

  /** 高级配置里展示的档位：预设 ∪ 已填写的自定义档位，顺序按数组顺序。 */
  const level_options = Array.from(
    new Set([...MODEL_REASONING_LEVEL_OPTIONS, ...draft.reasoning_levels]),
  );

  return (
    <Dialog
      open={target !== null}
      onOpenChange={(next) => {
        if (!next) {
          onClose();
        }
      }}
    >
      <DialogContent
        size="lg"
        // 阻止 Radix 打开时自动聚焦第一个元素（模型 ID）：聚焦会展开候选下拉，糊脸。
        // 用户点击/键入模型 ID 时候选照常弹出。
        onOpenAutoFocus={(event) => event.preventDefault()}
        onEscapeKeyDown={(event) => {
          // 自定义等级输入框优先吃掉 Esc：只收起行内输入，不连弹窗一起关掉。
          if (is_adding_level) {
            event.preventDefault();
            setAddingLevel(false);
            setNewLevel("");
          }
        }}
      >
        <DialogHeader title={is_new ? "添加模型" : "编辑模型配置"} />
        <DialogBody>
          <div className="flex items-center justify-between gap-2 rounded-control border border-line bg-canvas px-3 py-2">
            <div className="min-w-0">
              <p className="text-[12.5px] text-fg">智能配置</p>
              <p className="text-[11.5px] text-muted">关闭后不向该模型发送任何思考字段。</p>
            </div>
            <Switch
              checked={draft.supports_reasoning}
              aria-label="是否发送思考参数"
              onCheckedChange={(checked) => patch("supports_reasoning", checked === true)}
            />
          </div>

          <FormField
            label="模型 ID"
            hint="填厂商接口里真实存在的模型名，例如 gpt-4o-mini；也可以直接手填任意名字。"
          >
            <div className="relative">
              <TextInput
                value={draft.model_id}
                className="font-mono"
                placeholder="gpt-4o-mini"
                // 聚焦/键入都展开候选；「打开弹窗就被糊脸」由阻止初始自动聚焦解决。
                onFocus={() => setCandidatePanelOpen(true)}
                onBlur={() => window.setTimeout(() => setCandidatePanelOpen(false), 120)}
                onChange={(event) => {
                  patch("model_id", event.target.value);
                  applyModelInfo(event.target.value);
                  // 输入时展开候选，但输入框本身不限制任何名字。
                  setCandidatePanelOpen(true);
                }}
              />
              {is_candidate_panel_open && candidates.length > 0 ? (
                // mousedown 一律不落实默认行为（包括滚动条拖拽取焦点）：输入框不失焦，面板才不会被误关。
                <div
                  onMouseDown={(event) => event.preventDefault()}
                  className="absolute left-0 right-0 top-full z-50 mt-1 max-h-48 overflow-y-auto rounded-control border border-line bg-bg p-1 shadow-float"
                >
                  {candidates.slice(0, 100).map((item) => {
                    const is_current = item === draft.model_id;
                    return (
                      <button
                        key={item}
                        type="button"
                        // mousedown 先于 blur，避免面板先关掉导致点击落空。
                        onMouseDown={(event) => {
                          event.preventDefault();
                          patch("model_id", item);
                          applyModelInfo(item);
                          setCandidatePanelOpen(false);
                        }}
                        className={cn(
                          "flex w-full items-center gap-1.5 truncate rounded px-2 py-1 text-left font-mono text-[12.5px] hover:bg-canvas",
                          is_current ? "text-fg" : "text-muted",
                        )}
                      >
                        <span className="inline-flex size-3 shrink-0 items-center justify-center">
                          {is_current ? <Check size={12} /> : null}
                        </span>
                        <span className="min-w-0 flex-1 truncate">{item}</span>
                      </button>
                    );
                  })}
                </div>
              ) : null}
            </div>
          </FormField>

          <div className="grid gap-3 sm:grid-cols-2">
            <FormField label="上下文窗口">
              <TextInput
                inputMode="numeric"
                value={draft.context_window}
                placeholder={
                  defaults?.contextWindow != null
                    ? String(defaults.contextWindow)
                    : String(config?.contextWindow ?? DEFAULT_CONTEXT_WINDOW)
                }
                onChange={(event) => patch("context_window", event.target.value)}
              />
            </FormField>
            <FormField label="最大输出 Token">
              <TextInput
                inputMode="numeric"
                value={draft.max_output_tokens}
                placeholder={
                  defaults?.maxOutputTokens != null
                    ? String(defaults.maxOutputTokens)
                    : "留空"
                }
                onChange={(event) => patch("max_output_tokens", event.target.value)}
              />
            </FormField>
          </div>

          <div className="flex flex-col">
            <button
              type="button"
              aria-expanded={is_advanced_open}
              onClick={() => setAdvancedOpen((value) => !value)}
              className="flex items-center gap-1.5 self-start text-[12.5px] font-medium text-fg touch:min-h-11"
            >
              <ChevronRight
                size={14}
                className={cn("transition-transform duration-200", is_advanced_open && "rotate-90")}
              />
              高级配置
            </button>

            <Collapse open={is_advanced_open}>
              {/* mt-2 复用原来的间距；折叠时随内容一起被裁掉。 */}
              <div className="mt-2 flex flex-col gap-4 rounded-control border border-line bg-bg p-3">
              <div className="flex flex-col gap-1.5">
                <span className="text-[12.5px] text-muted">输入类型</span>
                <div className="flex flex-wrap gap-2">
                  {MODEL_INPUT_TYPE_OPTIONS.map((option) => {
                    const is_text = option.value === "text";
                    const selected = draft.input_types.includes(option.value);
                    return (
                      <ToggleChip
                        key={option.value}
                        selected={selected}
                        disabled={is_text}
                        onClick={() =>
                          patch(
                            "input_types",
                            is_text
                              ? draft.input_types
                              : toggleInList(draft.input_types, option.value),
                          )
                        }
                      >
                        {option.label}
                        {is_text ? (
                          <span className="text-[10.5px] text-muted">锁定</span>
                        ) : null}
                      </ToggleChip>
                    );
                  })}
                </div>
              </div>

              <div className="flex flex-col gap-1.5">
                <span className="text-[12.5px] text-muted">模型能力</span>
                <div className="flex flex-wrap gap-2">
                  {MODEL_CAPABILITY_OPTIONS.map((option) => {
                    const selected = draft.capabilities.includes(option.value);
                    return (
                      <ToggleChip
                        key={option.value}
                        selected={selected}
                        onClick={() =>
                          patch("capabilities", toggleInList(draft.capabilities, option.value))
                        }
                      >
                        {option.label}
                      </ToggleChip>
                    );
                  })}
                </div>
              </div>

              {draft.supports_reasoning && (
                <>
                  <div className="flex flex-col gap-1.5">
                    <span className="text-[12.5px] text-muted">思考档位（从低到高）</span>
                    <div className="flex flex-wrap items-center gap-1.5">
                      {level_options.map((level) => {
                        const selected = draft.reasoning_levels.includes(level);
                        return (
                          // 点已选中的 chip 本身就是取消，不再另挂 × 按钮。
                          // 档位显示原始英文名（数据原型即英文），不翻译。
                          <ToggleChip
                            key={level}
                            mono
                            selected={selected}
                            aria_label={`思考档位 ${level}`}
                            onClick={() => handleToggleLevel(level)}
                          >
                            {level}
                          </ToggleChip>
                        );
                      })}

                      {is_adding_level ? (
                        <span className="inline-flex items-center gap-1">
                          <TextInput
                            autoFocus
                            value={new_level}
                            aria-label="自定义思考档位"
                            placeholder="例如 minimal"
                            className="h-8 w-32 px-2 font-mono text-[12px]"
                            onChange={(event) => setNewLevel(event.target.value)}
                            onKeyDown={(event) => {
                              if (event.key === "Enter") {
                                event.preventDefault();
                                event.stopPropagation();
                                handleAddLevel();
                              } else if (event.key === "Escape") {
                                // 只收起这行输入框，别让 Radix 把整个弹窗一起关掉。
                                event.preventDefault();
                                event.stopPropagation();
                                setAddingLevel(false);
                                setNewLevel("");
                              }
                            }}
                          />
                          <span className="text-[10.5px] text-muted">回车确认 · Esc 取消</span>
                        </span>
                      ) : (
                        <button
                          type="button"
                          aria-label="添加自定义思考档位"
                          title="添加自定义思考档位"
                          onClick={() => setAddingLevel(true)}
                          className="inline-flex size-8 touch:min-h-11 touch:min-w-11 items-center justify-center rounded-control border border-dashed border-line text-muted transition-colors hover:bg-canvas hover:text-fg"
                        >
                          <Plus size={13} />
                        </button>
                      )}
                    </div>
                    <span className="text-[11.5px] text-muted">
                      对话页只显示这里勾选的档位；一个都不选则对话页不显示思考强度区。
                      点 + 可填任意档位名，再点已选中的档位即可取消。
                    </span>
                  </div>

                  <div className="flex flex-col gap-1.5">
                    <span className="text-[12.5px] text-muted">推理参数格式</span>
                    <SelectDropdown
                      value={draft.reasoning_dialect}
                      aria_label="推理参数格式"
                      options={REASONING_DIALECT_OPTIONS.map((option) => ({
                        value: option.value,
                        label: option.label,
                      }))}
                      onChange={(next) => patch("reasoning_dialect", next as ModelReasoningDialect)}
                    />
                    <span className="text-[11.5px] text-muted">
                      {REASONING_DIALECT_OPTIONS.find(
                        (option) => option.value === draft.reasoning_dialect,
                      )?.hint ?? "决定思考档位写到请求体的哪个字段。"}
                    </span>
                  </div>

                  <div className="flex flex-col gap-1.5">
                    <span className="text-[12.5px] text-muted">推理参数名</span>
                    <TextInput
                      value={draft.reasoning_param_name}
                      aria-label="推理参数名"
                      className="font-mono"
                      placeholder="reasoning_effort"
                      onChange={(event) => patch("reasoning_param_name", event.target.value)}
                    />
                    <span className="text-[11.5px] text-muted">
                      填请求体里的字段名，值用上面选中的思考档位。留空则按内置方言映射
                      （OpenAI 写 reasoning_effort，DeepSeek 写 thinking 等）。
                    </span>
                  </div>
                </>
              )}

              <div className="grid gap-3 sm:grid-cols-2">
                <div className="flex flex-col gap-1.5">
                  <span className="text-[12.5px] text-muted">temperature</span>
                  <TextInput
                    inputMode="decimal"
                    value={draft.temperature}
                    aria-label="temperature"
                    placeholder="留空用厂商默认"
                    onChange={(event) => patch("temperature", event.target.value)}
                  />
                </div>
                <div className="flex flex-col gap-1.5">
                  <span className="text-[12.5px] text-muted">max_tokens</span>
                  <TextInput
                    inputMode="numeric"
                    value={draft.max_tokens}
                    aria-label="max_tokens"
                    placeholder="留空用服务端默认"
                    onChange={(event) => patch("max_tokens", event.target.value)}
                  />
                </div>
              </div>
              </div>
            </Collapse>
          </div>
        </DialogBody>
        <DialogFooter>
          {!is_new ? (
            <Button
              variant="ghost"
              className="mr-auto text-danger hover:bg-danger/5"
              disabled={is_saving}
              onClick={() => void handleDeleteModel()}
            >
              <Trash2 size={14} />
              移除模型
            </Button>
          ) : null}
          <Button variant="secondary" onClick={onClose}>
            取消
          </Button>
          <Button
            variant="primary"
            disabled={is_saving}
            onClick={() => void handleSave()}
          >
            {is_saving ? "保存中…" : "保存"}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

/** 自动拉取模型时的上限：太多会把对话页选择器刷爆。 */
const MAX_AUTO_MODELS = 8;

/**
 * 从厂商预设推断协议格式。
 *
 * 现有预设都没有 `api_format` 字段；这里按 Base URL 的已知差异兜底，
 * 其余一律走兼容性最好的 chat/completions。
 */
function infer_api_format(preset: ModelProviderPreset): "chat" | "responses" {
  if (preset.base_url.includes("opencode.ai")) {
    return "responses";
  }
  return "chat";
}

/**
 * 勾选档位中的最高档；会话里没选档位时按它发送。
 * 共享实现见 `model_setting.ts`（对话页选择器也用它显示 deepseek 的生效档位）。
 */

/** 新建厂商弹窗的草稿；所有字段都允许留空，创建后再补。 */
export interface NewProviderDraft {
  name: string;
  base_url: string;
  api_format: ModelApiFormat;
  api_key: string;
}

/**
 * 新建厂商弹窗：预设只做预填，字段全部可改、可留空。
 *
 * 与编辑弹窗（ModelSettingsDialog）分开：这里只有厂商级四项，
 * 模型在创建后由自动拉取或卡片里的「添加模型」补充。
 */
function NewProviderDialog({
  preset,
  is_creating,
  on_cancel,
  on_create,
}: {
  preset: ModelProviderPreset;
  is_creating: boolean;
  on_cancel: () => void;
  on_create: (draft: NewProviderDraft) => void;
}) {
  const [name, setName] = useState(preset.label);
  const [base_url, setBaseUrl] = useState(preset.base_url);
  const [api_format, setApiFormat] = useState<ModelApiFormat>(infer_api_format(preset));
  const [api_key, setApiKey] = useState("");

  return (
    <Dialog open onOpenChange={(next) => { if (!next) on_cancel(); }}>
      <DialogContent size="sm">
        <DialogHeader
          title={`新建厂商 · ${preset.label}`}
          description="所有字段都可以留空，创建后再修改；填了 API Key 会自动拉取模型列表。"
        />
        <DialogBody>
          <FieldRow label="厂商名">
            <TextInput
              value={name}
              aria-label="厂商名"
              placeholder="例如 DeepSeek"
              onChange={(event) => setName(event.target.value)}
            />
          </FieldRow>
          <FieldRow label="Base URL">
            <TextInput
              value={base_url}
              aria-label="Base URL"
              placeholder="https://api.openai.com/v1"
              className="font-mono"
              onChange={(event) => setBaseUrl(event.target.value)}
            />
          </FieldRow>
          <FieldRow label="API 格式">
            <SelectDropdown
              value={api_format}
              aria_label="API 格式"
              options={MODEL_API_FORMAT_OPTIONS.map((option) => ({
                value: option.value,
                label: option.label,
              }))}
              onChange={(next) => setApiFormat(next as ModelApiFormat)}
            />
          </FieldRow>
          <FieldRow label="API Key">
            {/*
             * 移动端用 text 而非 password：系统会给 password 输入框弹「安全键盘」，
             * 那个键盘常常没有粘贴按钮——而 API Key 是长串随机字符，必须能粘贴。
             * 桌面端仍用 password + 眼睛按钮切换明文。
             */}
            <TextInput
              type={isMobilePlatform() ? "text" : "password"}
              value={api_key}
              aria-label="API Key"
              autoComplete="off"
              autoCorrect="off"
              autoCapitalize="off"
              spellCheck={false}
              placeholder="sk-…（可留空）"
              className="font-mono"
              onChange={(event) => setApiKey(event.target.value)}
            />
          </FieldRow>
        </DialogBody>
        <DialogFooter>
          <Button variant="secondary" onClick={on_cancel}>
            取消
          </Button>
          <Button
            variant="primary"
            disabled={is_creating}
            onClick={() =>
              on_create({
                name: name.trim(),
                base_url: base_url.trim(),
                api_format,
                api_key: api_key.trim(),
              })
            }
          >
            {is_creating ? "创建中…" : "创建"}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

function FormField({
  label,
  hint,
  children,
}: {
  label: string;
  hint?: string;
  children: ReactNode;
}) {
  return (
    <div className="flex flex-col gap-1.5">
      <span className="text-[13px] font-medium text-fg">{label}</span>
      {children}
      {hint ? <span className="text-[12px] text-muted">{hint}</span> : null}
    </div>
  );
}

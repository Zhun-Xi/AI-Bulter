import { useEffect, useRef, useState } from "react";
import type { ReactNode } from "react";
import type { KeyboardEvent as ReactKeyboardEvent } from "react";
import { Check, Info, Pencil, Plus, Star, Trash2 } from "lucide-react";
import type {
  ModelConfigExtraParam,
  ModelConfigInput,
  ModelConfigView,
  ModelExtraParamType,
  ModelReasoningDialect,
  ModelReasoningEffort,
} from "@/types/domain";
import { listAvailableModels } from "@/api/model_config_api";
import { useModelConfigStore } from "@/stores/model_config_store";
import { useAppStore } from "@/stores/app_store";
import {
  CUSTOM_PROVIDER_ID,
  MODEL_PROVIDER_PRESETS,
  find_provider_preset,
  find_provider_preset_by_base_url,
} from "@/shared/lib/model_provider_presets";
import {
  MAX_MODEL_EXTRA_PARAMS,
  MODEL_EXTRA_PARAM_TYPES,
  validateModelExtraParams,
} from "@/shared/lib/model_extra_params";
import { SectionHeader } from "@/shared/ui/section_header";
import { EmptyState } from "@/shared/ui/empty_state";
import { Button } from "@/shared/ui/button";
import { TextInput } from "@/shared/ui/text_input";
import { Switch } from "@/shared/ui/switch";
import { cn } from "@/shared/lib/cn";
import {
  Dialog,
  DialogBody,
  DialogContent,
  DialogFooter,
  DialogHeader,
} from "@/shared/ui/dialog";

const DEFAULT_TEMPERATURE = 0.7;
const DEFAULT_CONTEXT_WINDOW = 65536;
const MIN_CONTEXT_WINDOW = 1024;

const REASONING_DIALECT_OPTIONS: {
  value: ModelReasoningDialect;
  label: string;
  hint: string;
}[] = [
  { value: "none", label: "不发送", hint: "不追加任何思考字段，兼容大多数网关。" },
  { value: "openai", label: "OpenAI", hint: "发送 reasoning_effort。" },
  { value: "deepseek", label: "DeepSeek", hint: "发送 thinking.type = enabled。" },
  { value: "anthropic", label: "Anthropic", hint: "发送 thinking.budget_tokens。" },
  { value: "gemini", label: "Gemini", hint: "发送 thinkingConfig.thinkingBudget。" },
];

const REASONING_EFFORT_OPTIONS: { value: ModelReasoningEffort; label: string }[] = [
  { value: "off", label: "关闭（不发送）" },
  { value: "minimal", label: "最低" },
  { value: "low", label: "低" },
  { value: "medium", label: "中" },
  { value: "high", label: "高" },
  { value: "max", label: "最高" },
];

function findDialectLabel(dialect: ModelReasoningDialect): string {
  return REASONING_DIALECT_OPTIONS.find((option) => option.value === dialect)?.label ?? dialect;
}

function findEffortLabel(effort: ModelReasoningEffort): string {
  return REASONING_EFFORT_OPTIONS.find((option) => option.value === effort)?.label ?? effort;
}

function extraParamValuePlaceholder(value_type: ModelExtraParamType): string {
  switch (value_type) {
    case "number":
      return "例如：0.5";
    case "boolean":
      return "true 或 false";
    case "json":
      return '例如：{"mode":"fast"}';
    default:
      return "参数值";
  }
}

/** 会被厂商预设自动填充的字段。 */
const AUTO_FILL_FIELDS = [
  "name",
  "base_url",
  "model",
  "context_window",
  "reasoning_dialect",
  "reasoning_effort",
] as const;

type AutoFillField = (typeof AUTO_FILL_FIELDS)[number];

/** 记录用户是否亲自编辑过字段；不用值比对判断「自动值」。 */
type FieldEditedState = Record<AutoFillField, boolean>;

function isAutoFillField(key: string): key is AutoFillField {
  return (AUTO_FILL_FIELDS as readonly string[]).includes(key);
}

/**
 * 编辑已有配置时，已保存的值视为用户数据（脏标记为真）；
 * 新建时全部视为未编辑，可由预设填充。
 */
function createFieldEditedState(config: ModelConfigView | null): FieldEditedState {
  const is_existing = config !== null;
  return {
    name: is_existing,
    base_url: is_existing,
    model: is_existing,
    context_window: is_existing,
    reasoning_dialect: is_existing,
    reasoning_effort: is_existing,
  };
}

interface ModelConfigFormState {
  provider_id: string;
  name: string;
  base_url: string;
  model: string;
  api_key: string;
  temperature: string;
  max_tokens: string;
  context_window: string;
  reasoning_dialect: ModelReasoningDialect;
  reasoning_effort: ModelReasoningEffort;
  extra_params: ModelConfigExtraParam[];
  is_default: boolean;
}

type ModelConfigField =
  | "name"
  | "base_url"
  | "model"
  | "api_key"
  | "temperature"
  | "max_tokens"
  | "context_window"
  | "extra_params";

type ModelConfigFieldErrors = Partial<Record<ModelConfigField, string>>;

function createFormState(
  config: ModelConfigView | null,
  has_existing_configs = true,
): ModelConfigFormState {
  if (!config) {
    return {
      provider_id: CUSTOM_PROVIDER_ID,
      name: "",
      base_url: "",
      model: "",
      api_key: "",
      temperature: String(DEFAULT_TEMPERATURE),
      max_tokens: "",
      context_window: String(DEFAULT_CONTEXT_WINDOW),
      reasoning_dialect: "none",
      reasoning_effort: "off",
      extra_params: [],
      is_default: !has_existing_configs,
    };
  }
  return {
    provider_id: find_provider_preset_by_base_url(config.baseUrl)?.id ?? CUSTOM_PROVIDER_ID,
    name: config.name,
    base_url: config.baseUrl,
    model: config.model,
    api_key: "",
    temperature: String(config.temperature),
    max_tokens: config.maxTokens != null ? String(config.maxTokens) : "",
    context_window: String(
      Number.isFinite(config.contextWindow) ? config.contextWindow : DEFAULT_CONTEXT_WINDOW,
    ),
    reasoning_dialect: config.reasoningDialect ?? "none",
    reasoning_effort: config.reasoningEffort ?? "off",
    extra_params: config.extraParams.map((entry) => ({ ...entry })),
    is_default: config.isDefault,
  };
}

function buildFormInput(
  form: ModelConfigFormState,
  config: ModelConfigView | null,
): { errors: ModelConfigFieldErrors; input: ModelConfigInput | null } {
  const errors: ModelConfigFieldErrors = {};
  const name = form.name.trim();
  const base_url = form.base_url.trim();
  const model = form.model.trim();
  const api_key = form.api_key.trim();

  if (!name) {
    errors.name = "请填写配置名称";
  }
  if (!base_url) {
    errors.base_url = "请填写 Base URL";
  } else if (!/^https?:\/\//i.test(base_url)) {
    errors.base_url = "Base URL 需以 http:// 或 https:// 开头";
  } else if (base_url.slice(base_url.indexOf("://") + 3).startsWith("/")) {
    // `http:///path` 会被 URL 解析器误当成主机名，这里按原始输入即时拦截。
    errors.base_url = "Base URL 缺少主机名";
  }
  if (!model) {
    errors.model = "请填写模型名";
  }
  if (!config && !api_key) {
    errors.api_key = "请填写 API Key";
  }

  let temperature = DEFAULT_TEMPERATURE;
  if (form.temperature.trim()) {
    temperature = Number(form.temperature);
    if (!Number.isFinite(temperature) || temperature < 0 || temperature > 2) {
      errors.temperature = "temperature 需在 0 到 2 之间";
    }
  }

  let max_tokens: number | null = null;
  if (form.max_tokens.trim()) {
    max_tokens = Number(form.max_tokens);
    if (!Number.isInteger(max_tokens) || max_tokens <= 0) {
      errors.max_tokens = "max_tokens 需为正整数，或留空";
    }
  }

  let context_window = DEFAULT_CONTEXT_WINDOW;
  if (form.context_window.trim()) {
    context_window = Number(form.context_window);
    if (!Number.isInteger(context_window) || context_window < MIN_CONTEXT_WINDOW) {
      errors.context_window = `上下文窗口需为不小于 ${MIN_CONTEXT_WINDOW} 的整数`;
    }
  }

  // 未填写的空行直接忽略，避免「点了添加但没填」阻塞保存。
  const filled_extra_params = form.extra_params.filter(
    (entry) => entry.key.trim() !== "" || entry.value.trim() !== "",
  );
  const { errors: extra_param_errors, normalized: extra_params } =
    validateModelExtraParams(filled_extra_params);
  if (extra_param_errors.length > 0) {
    errors.extra_params = extra_param_errors[0];
  }

  if (Object.keys(errors).length > 0) {
    return { errors, input: null };
  }

  return {
    errors,
    input: {
      id: config?.id ?? null,
      name,
      baseUrl: base_url,
      model,
      apiKey: api_key || null,
      temperature,
      maxTokens: max_tokens,
      contextWindow: context_window,
      reasoningDialect: form.reasoning_dialect,
      reasoningEffort: form.reasoning_effort,
      extraParams: extra_params,
      isDefault: form.is_default,
    },
  };
}

function sortConfigs(configs: ModelConfigView[]): ModelConfigView[] {
  return [...configs].sort((left, right) => {
    if (left.isDefault !== right.isDefault) {
      return left.isDefault ? -1 : 1;
    }
    return left.createdAt - right.createdAt;
  });
}

export function ModelConfigPage() {
  const configs = useModelConfigStore((state) => state.configs);
  const is_loading = useModelConfigStore((state) => state.is_loading);
  const is_saving = useModelConfigStore((state) => state.is_saving);
  const last_error = useModelConfigStore((state) => state.last_error);
  const test_results = useModelConfigStore((state) => state.test_results);
  const refresh = useModelConfigStore((state) => state.refresh);
  const save = useModelConfigStore((state) => state.save);
  const remove = useModelConfigStore((state) => state.remove);
  const setDefault = useModelConfigStore((state) => state.setDefault);
  const test = useModelConfigStore((state) => state.test);
  const pushToast = useAppStore((state) => state.pushToast);

  const [is_form_open, setFormOpen] = useState(false);
  const [editing_config, setEditingConfig] = useState<ModelConfigView | null>(null);
  const [deleting_config, setDeletingConfig] = useState<ModelConfigView | null>(null);
  const [is_deleting, setDeleting] = useState(false);
  const [is_first_load, setFirstLoad] = useState(true);
  const [testing_ids, setTestingIds] = useState<string[]>([]);

  useEffect(() => {
    void refresh().finally(() => setFirstLoad(false));
  }, [refresh]);

  const sorted_configs = sortConfigs(configs);
  const is_initial_loading = is_first_load || (is_loading && sorted_configs.length === 0);

  function openCreateForm(): void {
    setEditingConfig(null);
    setFormOpen(true);
  }

  function openEditForm(config: ModelConfigView): void {
    setEditingConfig(config);
    setFormOpen(true);
  }

  async function handleSubmit(input: ModelConfigInput): Promise<boolean> {
    const saved = await save(input);
    if (!saved) {
      return false;
    }
    pushToast(`已保存模型配置「${saved.name}」`);
    return true;
  }

  async function handleTest(config: ModelConfigView): Promise<void> {
    if (!config.hasApiKey || testing_ids.includes(config.id)) {
      return;
    }
    setTestingIds((previous) => [...previous, config.id]);
    await test(config.id);
    setTestingIds((previous) => previous.filter((id) => id !== config.id));
  }

  async function handleSetDefault(config: ModelConfigView): Promise<void> {
    const succeeded = await setDefault(config.id);
    if (!succeeded) {
      return;
    }
    pushToast(`已将「${config.name}」设为默认配置`);
  }

  async function handleDelete(): Promise<void> {
    if (!deleting_config) {
      return;
    }
    const target = deleting_config;
    setDeleting(true);
    await remove(target.id);
    setDeleting(false);
    setDeletingConfig(null);
    const still_exists = useModelConfigStore
      .getState()
      .configs.some((config) => config.id === target.id);
    if (!still_exists) {
      pushToast(`已删除模型配置「${target.name}」`);
    }
  }

  return (
    <div className="mx-auto flex w-full max-w-[880px] flex-col gap-4">
      <SectionHeader
        title="模型"
        description="可保存多套 OpenAI 兼容配置，并指定对话默认使用的一套。"
        action={
          <Button
            variant="primary"
            size="sm"
            className="max-md:h-11"
            onClick={openCreateForm}
          >
            <Plus size={15} />
            新增配置
          </Button>
        }
      />

      <div className="flex items-center gap-2.5 rounded-panel border border-accent/20 bg-accent-soft/50 p-4 text-[12.5px] text-accent-fg">
        <Info size={15} className="shrink-0" />
        <p className="min-w-0">
          API Key 保存在系统钥匙串，不会写入数据库或界面。
        </p>
      </div>

      {is_initial_loading ? (
        <div className="rounded-panel border border-line bg-bg p-5 shadow-card md:p-6">
          <p className="text-[13px] text-muted">正在加载模型配置…</p>
        </div>
      ) : null}

      {!is_initial_loading && last_error && sorted_configs.length === 0 ? (
        <div className="flex flex-col items-start gap-3 rounded-panel border border-line bg-bg p-5 shadow-card md:p-6">
          <p className="text-[13px] text-danger">{last_error}</p>
          <Button size="sm" className="max-md:h-11" onClick={() => void refresh()}>
            重试
          </Button>
        </div>
      ) : null}

      {!is_initial_loading && !last_error && sorted_configs.length === 0 ? (
        <div className="rounded-panel border border-line bg-bg shadow-card">
          <EmptyState
            title="还没有模型配置"
            description="添加一套 OpenAI 兼容服务后即可开始对话，API Key 会安全存入系统钥匙串。"
            action={
              <Button variant="primary" className="max-md:h-11" onClick={openCreateForm}>
                <Plus size={15} />
                新增配置
              </Button>
            }
          />
        </div>
      ) : null}

      <div className="flex flex-col gap-3">
        {sorted_configs.map((config) => {
          const test_result = test_results[config.id];
          const is_testing = testing_ids.includes(config.id);
          return (
            <article
              key={config.id}
              className="rounded-panel border border-line bg-bg p-4 shadow-card"
            >
              <div className="flex flex-wrap items-start justify-between gap-2">
                <div className="min-w-0 flex-1">
                  <div className="flex min-w-0 items-center gap-2">
                    <h3 className="truncate text-[14px] font-medium text-fg">
                      {config.name}
                    </h3>
                    {config.isDefault ? (
                      <span className="shrink-0 rounded-full bg-accent-soft px-2 text-[10.5px] leading-5 text-accent-fg">
                        默认
                      </span>
                    ) : null}
                  </div>
                  <p className="mt-0.5 truncate text-[12px] text-muted" title={config.baseUrl}>
                    {config.model} · {config.baseUrl}
                  </p>
                </div>
                <span
                  className={
                    config.hasApiKey
                      ? "shrink-0 rounded-full bg-canvas px-2 text-[10.5px] leading-5 text-muted"
                      : "shrink-0 rounded-full bg-canvas px-2 text-[10.5px] leading-5 text-danger"
                  }
                >
                  {config.hasApiKey ? "已保存 Key" : "未配置 Key"}
                </span>
              </div>

              <dl className="mt-3 flex flex-wrap gap-x-6 gap-y-1 text-[12px]">
                <div className="flex items-center gap-1.5">
                  <dt className="text-muted">temperature</dt>
                  <dd className="text-fg">{config.temperature}</dd>
                </div>
                <div className="flex items-center gap-1.5">
                  <dt className="text-muted">max_tokens</dt>
                  <dd className="text-fg">
                    {config.maxTokens != null ? config.maxTokens : "默认"}
                  </dd>
                </div>
                <div className="flex items-center gap-1.5">
                  <dt className="text-muted">上下文窗口</dt>
                  <dd className="text-fg">
                    {Number.isFinite(config.contextWindow)
                      ? config.contextWindow
                      : DEFAULT_CONTEXT_WINDOW}
                  </dd>
                </div>
                {config.reasoningDialect !== "none" && config.reasoningEffort !== "off" ? (
                  <div className="flex items-center gap-1.5">
                    <dt className="text-muted">思考强度</dt>
                    <dd className="text-fg">
                      {findDialectLabel(config.reasoningDialect)} ·{" "}
                      {findEffortLabel(config.reasoningEffort)}
                    </dd>
                  </div>
                ) : null}
                {config.extraParams.length > 0 ? (
                  <div className="flex items-center gap-1.5">
                    <dt className="text-muted">额外参数</dt>
                    <dd className="text-fg">{config.extraParams.length} 项</dd>
                  </div>
                ) : null}
                <div className="flex items-center gap-1.5">
                  <dt className="text-muted">创建于</dt>
                  <dd className="text-fg">
                    {new Date(config.createdAt).toLocaleDateString("zh-CN")}
                  </dd>
                </div>
              </dl>

              <div className="mt-3 flex flex-wrap items-center gap-1.5 border-t border-line/70 pt-3">
                <Button
                  size="sm"
                  variant="secondary"
                  className="max-md:h-11"
                  disabled={!config.hasApiKey || is_testing}
                  title={!config.hasApiKey ? "请先保存 API Key 后再测试" : undefined}
                  onClick={() => void handleTest(config)}
                >
                  {is_testing ? "测试中…" : "测试连接"}
                </Button>
                <Button
                  size="sm"
                  variant="ghost"
                  className="max-md:h-11"
                  disabled={config.isDefault}
                  onClick={() => void handleSetDefault(config)}
                >
                  <Star size={14} />
                  {config.isDefault ? "当前默认" : "设为默认"}
                </Button>
                <Button
                  size="sm"
                  variant="ghost"
                  className="max-md:h-11"
                  onClick={() => openEditForm(config)}
                >
                  <Pencil size={14} />
                  编辑
                </Button>
                <Button
                  size="sm"
                  variant="ghost"
                  className="text-danger hover:bg-danger/5 max-md:h-11"
                  onClick={() => setDeletingConfig(config)}
                >
                  <Trash2 size={14} />
                  删除
                </Button>
              </div>

              {!config.hasApiKey ? (
                <p className="mt-1.5 text-[11.5px] text-muted">
                  未保存 API Key，测试连接不可用。
                </p>
              ) : null}

              {test_result ? (
                <p
                  className={
                    test_result.ok
                      ? "mt-2 text-[12px] text-accent"
                      : "mt-2 text-[12px] text-danger"
                  }
                >
                  {test_result.ok
                    ? `连接成功 · ${test_result.latencyMs}ms`
                    : `连接失败 · ${test_result.message}`}
                </p>
              ) : null}
            </article>
          );
        })}
      </div>

      <ModelConfigDialog
        open={is_form_open}
        config={editing_config}
        has_existing_configs={configs.length > 0}
        is_saving={is_saving}
        onClose={() => setFormOpen(false)}
        onSubmit={handleSubmit}
      />

      <Dialog
        open={deleting_config !== null}
        onOpenChange={(open) => {
          if (!open) {
            setDeletingConfig(null);
          }
        }}
      >
        <DialogContent>
          <DialogHeader
            title="删除模型配置"
            description={
              deleting_config
                ? `「${deleting_config.name}」的 API Key 会同时从系统钥匙串中删除。` +
                  (deleting_config.isDefault
                    ? "该配置当前为默认项，删除后会自动改选其他配置。"
                    : "")
                : ""
            }
          />
          <DialogFooter>
            <Button
              variant="secondary"
              className="max-md:h-11"
              onClick={() => setDeletingConfig(null)}
            >
              取消
            </Button>
            <Button
              variant="danger"
              className="max-md:h-11"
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

interface ModelConfigDialogProps {
  open: boolean;
  config: ModelConfigView | null;
  has_existing_configs: boolean;
  is_saving: boolean;
  onClose: () => void;
  onSubmit: (input: ModelConfigInput) => Promise<boolean>;
}

function ModelConfigDialog({
  open,
  config,
  has_existing_configs,
  is_saving,
  onClose,
  onSubmit,
}: ModelConfigDialogProps) {
  const [form, setForm] = useState<ModelConfigFormState>(() =>
    createFormState(config, has_existing_configs),
  );
  const [field_edited, setFieldEdited] = useState<FieldEditedState>(() =>
    createFieldEditedState(config),
  );
  const [errors, setErrors] = useState<ModelConfigFieldErrors>({});
  const [model_options, setModelOptions] = useState<string[]>([]);
  const [model_fetch_state, setModelFetchState] = useState<
    "idle" | "loading" | "error" | "empty"
  >("idle");

  useEffect(() => {
    if (open) {
      setForm(createFormState(config, has_existing_configs));
      setFieldEdited(createFieldEditedState(config));
      setErrors({});
      setModelOptions([]);
      setModelFetchState("idle");
    }
  }, [open, config, has_existing_configs]);

  // Base URL 稳定 800ms 后尝试拉取候选模型；失败只提示可手填，不打断保存。
  useEffect(() => {
    if (!open) {
      return;
    }
    const base_url = form.base_url.trim();
    if (!/^https?:\/\/[^/]/i.test(base_url)) {
      setModelOptions([]);
      setModelFetchState("idle");
      return;
    }
    let cancelled = false;
    setModelOptions([]);
    setModelFetchState("loading");
    const timer = window.setTimeout(() => {
      listAvailableModels({
        baseUrl: base_url,
        apiKey: form.api_key.trim() || null,
        configId: config?.id ?? null,
      })
        .then((models) => {
          if (cancelled) {
            return;
          }
          setModelOptions(models.slice(0, 100));
          // 成功返回空数组时明确提示，避免下拉框静默为空。
          setModelFetchState(models.length === 0 ? "empty" : "idle");
        })
        .catch(() => {
          if (cancelled) {
            return;
          }
          setModelOptions([]);
          setModelFetchState("error");
        });
    }, 800);
    return () => {
      cancelled = true;
      window.clearTimeout(timer);
    };
  }, [open, form.base_url, form.api_key, config?.id]);

  function handleProviderChange(provider_id: string): void {
    const preset = find_provider_preset(provider_id);
    if (!preset) {
      setForm((previous) => ({ ...previous, provider_id }));
      return;
    }
    const previous_preset = find_provider_preset(form.provider_id);
    const previous_name = previous_preset?.label ?? null;
    // 切到自定义时，名称若仍是上一厂商预设名（或从未编辑）就一并清掉。
    const should_clear_name =
      preset.id === CUSTOM_PROVIDER_ID &&
      (!field_edited.name ||
        (previous_name !== null && form.name.trim() === previous_name.trim()));

    setForm((previous) => {
      if (preset.id === CUSTOM_PROVIDER_ID) {
        return {
          ...previous,
          provider_id,
          name: should_clear_name ? "" : previous.name,
          base_url: field_edited.base_url ? previous.base_url : "",
          model: field_edited.model ? previous.model : "",
          reasoning_dialect: field_edited.reasoning_dialect
            ? previous.reasoning_dialect
            : "none",
          reasoning_effort: field_edited.reasoning_effort
            ? previous.reasoning_effort
            : "off",
        };
      }

      return {
        ...previous,
        provider_id,
        // 脏标记是唯一判据：用户编辑过的字段一律保留，哪怕值恰好等于预设值。
        name: field_edited.name ? previous.name : preset.label,
        base_url: field_edited.base_url ? previous.base_url : preset.base_url,
        model: field_edited.model ? previous.model : preset.model,
        context_window:
          field_edited.context_window || preset.context_window === null
            ? previous.context_window
            : String(preset.context_window),
        reasoning_dialect: field_edited.reasoning_dialect
          ? previous.reasoning_dialect
          : preset.reasoning_dialect,
        reasoning_effort: field_edited.reasoning_effort
          ? previous.reasoning_effort
          : preset.reasoning_effort,
      };
    });

    if (should_clear_name) {
      // 名称已被清空，恢复为「未编辑」，后续切厂商可重新自动填充。
      setFieldEdited((previous) => ({ ...previous, name: false }));
    }
    setErrors((previous) => {
      const next_errors = { ...previous };
      delete next_errors.name;
      delete next_errors.base_url;
      delete next_errors.model;
      delete next_errors.context_window;
      return next_errors;
    });
  }

  function updateField<Key extends keyof ModelConfigFormState>(
    key: Key,
    value: ModelConfigFormState[Key],
  ): void {
    setForm((previous) => ({ ...previous, [key]: value }));
    if (typeof key === "string" && isAutoFillField(key)) {
      // 用户亲手改过该字段，后续切换厂商不得再覆盖。
      setFieldEdited((previous) => ({ ...previous, [key]: true }));
    }
    setErrors((previous) => {
      const next_errors = { ...previous };
      delete next_errors[key as ModelConfigField];
      return next_errors;
    });
  }

  function updateExtraParam(index: number, patch: Partial<ModelConfigExtraParam>): void {
    setForm((previous) => ({
      ...previous,
      extra_params: previous.extra_params.map((entry, entry_index) =>
        entry_index === index ? { ...entry, ...patch } : entry,
      ),
    }));
    setErrors((previous) => {
      const next_errors = { ...previous };
      delete next_errors.extra_params;
      return next_errors;
    });
  }

  function addExtraParam(): void {
    setForm((previous) => ({
      ...previous,
      extra_params: [
        ...previous.extra_params,
        { key: "", valueType: "string", value: "" },
      ],
    }));
  }

  function removeExtraParam(index: number): void {
    setForm((previous) => ({
      ...previous,
      extra_params: previous.extra_params.filter((_, entry_index) => entry_index !== index),
    }));
    setErrors((previous) => {
      const next_errors = { ...previous };
      delete next_errors.extra_params;
      return next_errors;
    });
  }

  async function handleSave(): Promise<void> {
    const { errors: next_errors, input } = buildFormInput(form, config);
    setErrors(next_errors);
    if (!input) {
      return;
    }
    const is_saved = await onSubmit(input);
    if (is_saved) {
      onClose();
    }
  }

  return (
    <Dialog
      open={open}
      onOpenChange={(next_open) => {
        if (!next_open) {
          onClose();
        }
      }}
    >
      <DialogContent className="max-h-[calc(100vh-32px)] overflow-y-auto">
        <DialogHeader
          title={config ? "编辑模型配置" : "新增模型配置"}
          description="API Key 仅写入系统钥匙串，保存后界面只显示是否已配置。"
        />
        <DialogBody>
          <FormField
            label="厂商"
            hint="选择厂商会自动填入推荐参数，仍可修改；自定义则全部手动填写。"
          >
            <select
              value={form.provider_id}
              onChange={(event) => handleProviderChange(event.target.value)}
              className="h-9 w-full rounded-control border border-line bg-bg px-3 text-[13px] text-fg transition-[border-color,box-shadow] focus:border-accent/60 focus:outline-none focus:ring-3 focus:ring-accent/10"
            >
              {MODEL_PROVIDER_PRESETS.map((preset) => (
                <option key={preset.id} value={preset.id}>
                  {preset.label}
                </option>
              ))}
            </select>
          </FormField>

          <FormField label="名称" error={errors.name}>
            <TextInput
              value={form.name}
              autoFocus
              placeholder="例如：主力模型"
              onChange={(event) => updateField("name", event.target.value)}
            />
          </FormField>

          <FormField
            label="Base URL"
            hint="需以 http:// 或 https:// 开头，通常以 /v1 结尾。"
            error={errors.base_url}
          >
            <TextInput
              value={form.base_url}
              placeholder="https://api.openai.com/v1"
              onChange={(event) => updateField("base_url", event.target.value)}
            />
          </FormField>

          <FormField
            label="模型名"
            error={errors.model}
            hint={
              model_fetch_state === "loading"
                ? "正在获取模型列表…"
                : model_fetch_state === "error"
                  ? "无法自动获取模型列表，可手动填写"
                  : model_fetch_state === "empty"
                    ? "接口未返回任何模型，可手动填写模型名"
                    : model_options.length > 0
                      ? `已获取 ${model_options.length} 个候选，仍可手动填写`
                      : undefined
            }
          >
            <ModelNameCombobox
              value={form.model}
              options={model_options}
              placeholder="例如：gpt-4o-mini"
              onChange={(value) => updateField("model", value)}
            />
          </FormField>

          <FormField
            label="API Key"
            hint={
              config?.hasApiKey
                ? "已保存，留空不修改。"
                : "保存后仅可在钥匙串中更新，界面不会回显明文。"
            }
            error={errors.api_key}
          >
            <TextInput
              type="password"
              value={form.api_key}
              autoComplete="off"
              placeholder={config?.hasApiKey ? "留空表示不修改" : "sk-…"}
              onChange={(event) => updateField("api_key", event.target.value)}
            />
          </FormField>

          <div className="grid gap-3 sm:grid-cols-2">
            <FormField label="temperature" hint="0–2，留空使用默认值 0.7。" error={errors.temperature}>
              <TextInput
                inputMode="decimal"
                value={form.temperature}
                placeholder="0.7"
                onChange={(event) => updateField("temperature", event.target.value)}
              />
            </FormField>
            <FormField label="max_tokens" hint="留空使用服务端默认值。" error={errors.max_tokens}>
              <TextInput
                inputMode="numeric"
                value={form.max_tokens}
                placeholder="留空"
                onChange={(event) => updateField("max_tokens", event.target.value)}
              />
            </FormField>
          </div>

          <FormField
            label="上下文窗口"
            hint={`用于估算上下文预算，默认 ${DEFAULT_CONTEXT_WINDOW}，最小 ${MIN_CONTEXT_WINDOW}。`}
            error={errors.context_window}
          >
            <TextInput
              inputMode="numeric"
              value={form.context_window}
              placeholder={String(DEFAULT_CONTEXT_WINDOW)}
              onChange={(event) => updateField("context_window", event.target.value)}
            />
          </FormField>

          <div className="grid gap-3 sm:grid-cols-2">
            <FormField
              label="推理参数格式"
              hint={
                REASONING_DIALECT_OPTIONS.find(
                  (option) => option.value === form.reasoning_dialect,
                )?.hint
              }
            >
              <select
                value={form.reasoning_dialect}
                onChange={(event) =>
                  updateField(
                    "reasoning_dialect",
                    event.target.value as ModelReasoningDialect,
                  )
                }
                className="h-9 w-full rounded-control border border-line bg-bg px-3 text-[13px] text-fg transition-[border-color,box-shadow] focus:border-accent/60 focus:outline-none focus:ring-3 focus:ring-accent/10"
              >
                {REASONING_DIALECT_OPTIONS.map((option) => (
                  <option key={option.value} value={option.value}>
                    {option.label}
                  </option>
                ))}
              </select>
            </FormField>
            <FormField
              label="思考强度"
              hint="关闭时不发送任何思考字段；其余按所选格式换算。"
            >
              <select
                value={form.reasoning_effort}
                onChange={(event) =>
                  updateField(
                    "reasoning_effort",
                    event.target.value as ModelReasoningEffort,
                  )
                }
                className="h-9 w-full rounded-control border border-line bg-bg px-3 text-[13px] text-fg transition-[border-color,box-shadow] focus:border-accent/60 focus:outline-none focus:ring-3 focus:ring-accent/10"
              >
                {REASONING_EFFORT_OPTIONS.map((option) => (
                  <option key={option.value} value={option.value}>
                    {option.label}
                  </option>
                ))}
              </select>
            </FormField>
          </div>

          <FormField
            label="额外参数"
            hint={`随请求体一起发送；model、messages、stream 等内置字段不可覆盖，最多 ${MAX_MODEL_EXTRA_PARAMS} 项。`}
            error={errors.extra_params}
          >
            <div className="flex flex-col gap-2">
              {form.extra_params.length === 0 ? (
                <p className="text-[12px] text-muted">
                  暂无；可添加网关要求的专有字段。
                </p>
              ) : null}
              {form.extra_params.map((entry, index) => (
                <div
                  key={index}
                  className="flex flex-col gap-2 sm:grid sm:grid-cols-[minmax(0,1fr)_92px_minmax(0,1fr)_32px] sm:items-center"
                >
                  <TextInput
                    value={entry.key}
                    placeholder="参数键"
                    onChange={(event) =>
                      updateExtraParam(index, { key: event.target.value })
                    }
                  />
                  <select
                    value={entry.valueType}
                    onChange={(event) =>
                      updateExtraParam(index, {
                        valueType: event.target.value as ModelExtraParamType,
                      })
                    }
                    className="h-9 w-full rounded-control border border-line bg-bg px-2 text-[13px] text-fg transition-[border-color,box-shadow] focus:border-accent/60 focus:outline-none focus:ring-3 focus:ring-accent/10"
                  >
                    {MODEL_EXTRA_PARAM_TYPES.map((option) => (
                      <option key={option.value} value={option.value}>
                        {option.label}
                      </option>
                    ))}
                  </select>
                  <TextInput
                    value={entry.value}
                    placeholder={extraParamValuePlaceholder(entry.valueType)}
                    onChange={(event) =>
                      updateExtraParam(index, { value: event.target.value })
                    }
                  />
                  <Button
                    size="sm"
                    variant="ghost"
                    className="justify-self-start text-danger hover:bg-danger/5"
                    aria-label={`删除第 ${index + 1} 个额外参数`}
                    onClick={() => removeExtraParam(index)}
                  >
                    <Trash2 size={14} />
                  </Button>
                </div>
              ))}
              <div>
                <Button
                  size="sm"
                  variant="secondary"
                  disabled={form.extra_params.length >= MAX_MODEL_EXTRA_PARAMS}
                  onClick={addExtraParam}
                >
                  <Plus size={14} />
                  添加参数
                </Button>
              </div>
            </div>
          </FormField>

          <div className="flex items-center justify-between gap-3 rounded-control border border-line px-3 py-2.5">
            <div className="min-w-0">
              <p className="text-[13px] font-medium text-fg">设为默认</p>
              <p className="text-[12px] text-muted">对话默认使用该配置，默认项全局唯一。</p>
            </div>
            <Switch
              checked={form.is_default}
              onCheckedChange={(checked) => updateField("is_default", checked)}
            />
          </div>
        </DialogBody>
        <DialogFooter>
          <Button variant="secondary" className="max-md:h-11" onClick={onClose}>
            取消
          </Button>
          <Button
            variant="primary"
            className="max-md:h-11"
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

function FormField({
  label,
  hint,
  error,
  children,
}: {
  label: string;
  hint?: string;
  error?: string;
  children: ReactNode;
}) {
  return (
    <div className="flex flex-col gap-1.5">
      <span className="text-[13px] font-medium text-fg">{label}</span>
      {children}
      {hint ? <span className="text-[12px] text-muted">{hint}</span> : null}
      {error ? <span className="text-[12px] text-danger">{error}</span> : null}
    </div>
  );
}

/**
 * 可自由输入的模型名下拉。
 *
 * 不使用原生 `datalist`：Chromium 在输入值命中某个候选时会把其余候选一并过滤掉，
 * 导致「已获取 2 个候选」却只显示当前这一项。这里始终展示全部候选，
 * 当前值只做选中高亮，输入框仍可任意编辑。
 */
function ModelNameCombobox({
  value,
  options,
  placeholder,
  onChange,
}: {
  value: string;
  options: string[];
  placeholder?: string;
  onChange: (value: string) => void;
}) {
  const [is_open, setOpen] = useState(false);
  const [active_index, setActiveIndex] = useState(-1);
  const container_ref = useRef<HTMLDivElement>(null);
  const has_options = options.length > 0;

  useEffect(() => {
    if (!is_open) {
      return;
    }
    function handle_pointer_down(event: PointerEvent): void {
      if (!container_ref.current?.contains(event.target as Node)) {
        setOpen(false);
        setActiveIndex(-1);
      }
    }
    document.addEventListener("pointerdown", handle_pointer_down);
    return () => document.removeEventListener("pointerdown", handle_pointer_down);
  }, [is_open]);

  function selectOption(option: string): void {
    onChange(option);
    setOpen(false);
    setActiveIndex(-1);
  }

  function handleKeyDown(event: ReactKeyboardEvent<HTMLInputElement>): void {
    if (!has_options) {
      return;
    }
    if (event.key === "ArrowDown") {
      event.preventDefault();
      setOpen(true);
      setActiveIndex((previous) => (previous + 1) % options.length);
    } else if (event.key === "ArrowUp") {
      event.preventDefault();
      setOpen(true);
      setActiveIndex((previous) =>
        previous <= 0 ? options.length - 1 : previous - 1,
      );
    } else if (event.key === "Enter" && is_open && active_index >= 0) {
      event.preventDefault();
      selectOption(options[active_index]);
    } else if (event.key === "Escape") {
      setOpen(false);
      setActiveIndex(-1);
    }
  }

  return (
    <div
      ref={container_ref}
      className="relative"
      onBlur={(event) => {
        if (!container_ref.current?.contains(event.relatedTarget as Node | null)) {
          setOpen(false);
          setActiveIndex(-1);
        }
      }}
    >
      <TextInput
        role="combobox"
        aria-autocomplete="list"
        aria-expanded={is_open && has_options}
        value={value}
        placeholder={placeholder}
        onChange={(event) => {
          onChange(event.target.value);
          setOpen(true);
          setActiveIndex(-1);
        }}
        onFocus={() => {
          if (has_options) {
            setOpen(true);
          }
        }}
        onClick={() => {
          if (has_options) {
            setOpen(true);
          }
        }}
        onKeyDown={handleKeyDown}
      />
      {is_open && has_options ? (
        <ul
          role="listbox"
          className="absolute z-50 mt-1 max-h-56 w-full overflow-y-auto rounded-control border border-line bg-bg py-1 shadow-lg"
        >
          {options.map((option, index) => {
            const is_selected = option === value;
            const is_active = index === active_index;
            return (
              <li key={option} role="option" aria-selected={is_selected}>
                <button
                  type="button"
                  // 防止点击候选项时输入框先失焦导致面板关闭。
                  onMouseDown={(event) => event.preventDefault()}
                  onClick={() => selectOption(option)}
                  onMouseEnter={() => setActiveIndex(index)}
                  className={cn(
                    "flex w-full items-center justify-between gap-2 px-3 py-1.5 text-left text-[13px] text-fg",
                    is_active ? "bg-canvas" : "hover:bg-canvas",
                    is_selected && "font-medium",
                  )}
                >
                  <span className="truncate">{option}</span>
                  {is_selected ? (
                    <Check size={13} className="shrink-0 text-accent-fg" />
                  ) : null}
                </button>
              </li>
            );
          })}
        </ul>
      ) : null}
    </div>
  );
}

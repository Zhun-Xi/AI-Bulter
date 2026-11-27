import { useState } from "react";
import { ArrowLeft, Check, ChevronDown, Cpu, Settings } from "lucide-react";
import type { ModelConfigView, ModelReasoningEffort, ModelSetting } from "@/types/domain";
import { cn } from "@/shared/lib/cn";
import { createDefaultModelSetting } from "@/shared/lib/model_setting";
import {
  EFFORT_SHORT_LABELS,
  REASONING_EFFORT_OPTIONS,
} from "@/shared/lib/model_reasoning_options";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@/shared/ui/dropdown_menu";

const DEFAULT_MODEL_SETTING: ModelSetting = createDefaultModelSetting();

/** 对话页当前的模型选择；按会话记在内存里，不写回配置。 */
export interface ChatModelSelection {
  config_id: string | null;
  model: string | null;
  /** 本会话内的临时强度覆盖；null 表示跟随模型/厂商已保存的默认值。 */
  reasoning_effort: ModelReasoningEffort | null;
}

export interface ModelSelectorProps {
  configs: ModelConfigView[];
  selection: ChatModelSelection;
  on_selection_change: (selection: ChatModelSelection) => void;
  /** 打开模型配置页；未配置模型时也能从这里直达。 */
  on_manage_configs: () => void;
}

function findModelSetting(config: ModelConfigView, model: string): ModelSetting {
  return config.modelSettings?.[model] ?? DEFAULT_MODEL_SETTING;
}

/** 该模型实际会发送的强度；返回 null 表示不发送（跟随默认且默认关闭）。 */
function findEffectiveEffort(
  config: ModelConfigView | null,
  model: string | null,
  override_effort: ModelReasoningEffort | null,
): ModelReasoningEffort | null {
  if (!config || !model) {
    return null;
  }
  const setting = findModelSetting(config, model);
  // 方言已下放到模型层：模型自己声明不发送时不产生任何思考字段。
  if (!setting.supportsReasoning || setting.reasoningDialect === "none") {
    return null;
  }
  const effort = override_effort ?? setting.reasoningEffort;
  return effort === null || effort === "off" ? null : effort;
}

/** 输入卡片内的模型选择器：厂商 → 模型两级，并可快捷调整当前模型强度。 */
export function ModelSelector({
  configs,
  selection,
  on_selection_change,
  on_manage_configs,
}: ModelSelectorProps) {
  const [open, setOpen] = useState(false);
  const [stage, setStage] = useState<"provider" | "model">("provider");
  const [draft_config_id, setDraftConfigId] = useState<string | null>(null);

  const selected_config =
    configs.find((config) => config.id === selection.config_id) ??
    configs.find((config) => config.isDefault) ??
    configs[0] ??
    null;
  const selected_model =
    selected_config && selection.model && selected_config.models.includes(selection.model)
      ? selection.model
      : (selected_config?.model ?? null);
  const draft_config = configs.find((config) => config.id === draft_config_id) ?? null;
  const effective_effort = findEffectiveEffort(
    selected_config,
    selected_model,
    selection.reasoning_effort,
  );
  const selected_setting =
    selected_config && selected_model
      ? findModelSetting(selected_config, selected_model)
      : null;
  const is_effort_supported =
    Boolean(selected_config) &&
    selected_setting?.supportsReasoning !== false &&
    selected_setting?.reasoningDialect !== "none";
  // 正在浏览其他厂商的模型列表时，强度胶囊仍指向已提交的旧模型，容易误操作。
  const is_browsing_other_provider =
    stage === "model" &&
    draft_config !== null &&
    draft_config.id !== selected_config?.id;

  function handleOpenChange(next_open: boolean): void {
    setOpen(next_open);
    if (next_open) {
      setStage("provider");
      setDraftConfigId(null);
    }
  }

  function handlePickProvider(config_id: string): void {
    const config = configs.find((candidate) => candidate.id === config_id);
    if (!config) {
      return;
    }
    if (config.models.length <= 1) {
      // 只有一个模型时仍走统一出口，避免两条选择路径产生不同规则。
      handlePickModel(config, config.model);
      return;
    }
    setDraftConfigId(config_id);
    setStage("model");
  }

  function handlePickModel(config: ModelConfigView, model: string): void {
    const setting = findModelSetting(config, model);
    // 同厂商内切换模型时保留临时强度，新模型不支持则回落默认；跨厂商一律重置。
    const keep_override =
      config.id === selected_config?.id &&
      setting.supportsReasoning &&
      setting.reasoningDialect !== "none";
    on_selection_change({
      config_id: config.id,
      model,
      reasoning_effort: keep_override ? selection.reasoning_effort : null,
    });
    setOpen(false);
  }

  function handlePickEffort(effort: ModelReasoningEffort | null): void {
    if (!selected_config || !selected_model) {
      return;
    }
    on_selection_change({
      config_id: selected_config.id,
      model: selected_model,
      reasoning_effort: effort,
    });
  }

  const trigger_label = selected_config
    ? `${selected_config.name} · ${selected_model ?? selected_config.model}`
    : configs.length === 0
      ? "未配置模型"
      : "选择模型";
  const trigger_title = effective_effort
    ? `${trigger_label} · ${EFFORT_SHORT_LABELS[effective_effort]}`
    : trigger_label;

  return (
    <DropdownMenu open={open} onOpenChange={handleOpenChange}>
      <DropdownMenuTrigger asChild>
        <button
          type="button"
          title={trigger_title}
          aria-label="选择本次对话使用的厂商与模型"
          className={cn(
            "relative inline-flex h-8 max-w-[280px] items-center gap-1.5 rounded-full px-2.5 text-[11.5px]",
            "max-md:max-w-[168px]",
            // 窄屏视觉高度保持 32px，用伪元素把触控热区补到 44px。
            "max-md:after:absolute max-md:after:-inset-y-1.5 max-md:after:inset-x-0 max-md:after:content-['']",
            "text-fg hover:bg-canvas",
          )}
        >
          <Cpu size={13} className="shrink-0 text-muted max-md:hidden" />
          {selected_config ? (
            // 窄屏空间不足时拆成两行，保留厂商与完整可读的模型名。
            <span className="flex min-w-0 flex-1 items-center max-md:flex-col max-md:items-start max-md:justify-center max-md:gap-0 max-md:leading-[1.15]">
              <span className="max-w-[96px] truncate max-md:w-full max-md:max-w-full max-md:text-[10px] max-md:text-muted">
                {selected_config.name}
              </span>
              <span className="shrink-0 max-md:hidden"> · </span>
              <span className="min-w-0 flex-1 truncate max-md:w-full">
                {selected_model ?? selected_config.model}
              </span>
            </span>
          ) : (
            <span className="truncate">
              {configs.length === 0 ? "未配置模型" : "选择模型"}
            </span>
          )}
          {effective_effort ? (
            <span className="shrink-0 rounded-full bg-canvas px-1.5 py-px text-[10px] text-muted">
              {EFFORT_SHORT_LABELS[effective_effort]}
            </span>
          ) : null}
          <ChevronDown size={12} className="shrink-0 text-muted" />
        </button>
      </DropdownMenuTrigger>

      <DropdownMenuContent align="end" className="w-[248px]">
        {configs.length === 0 ? (
          <>
            <DropdownMenuLabel>本次对话使用</DropdownMenuLabel>
            <p className="px-2 py-1.5 text-[12px] text-muted">暂无模型配置</p>
          </>
        ) : (
          <>
            <DropdownMenuLabel>
              <span className="block truncate">
                {selected_model
                  ? `本会话模型强度 · ${selected_model}`
                  : "本会话模型强度"}
              </span>
            </DropdownMenuLabel>
            {is_browsing_other_provider ? (
              <p className="px-2 pb-1.5 text-[11.5px] text-muted">
                先选择「{draft_config?.name}」下的模型，再调整思考强度。
              </p>
            ) : selected_config && selected_model && is_effort_supported ? (
              <div className="flex flex-wrap gap-1 px-2 pb-1.5">
                <EffortPill
                  label="跟随默认"
                  is_selected={selection.reasoning_effort === null}
                  on_pick={() => handlePickEffort(null)}
                />
                {REASONING_EFFORT_OPTIONS.map((option) => (
                  <EffortPill
                    key={option.value}
                    label={EFFORT_SHORT_LABELS[option.value]}
                    is_selected={selection.reasoning_effort === option.value}
                    on_pick={() => handlePickEffort(option.value)}
                  />
                ))}
              </div>
            ) : selected_config && selected_model ? (
              <p className="px-2 pb-1.5 text-[11.5px] text-muted">
                {selected_setting?.reasoningDialect === "none"
                  ? "该模型未启用推理参数格式，不会发送思考字段"
                  : "该模型不支持思考强度"}
              </p>
            ) : null}

            <DropdownMenuSeparator className="my-1 h-px bg-line" />

            {stage === "provider" ? (
              <>
                <DropdownMenuLabel>选择厂商</DropdownMenuLabel>
                {configs.map((config) => (
                  <DropdownMenuItem
                    key={config.id}
                    onSelect={(event) => {
                      event.preventDefault();
                      handlePickProvider(config.id);
                    }}
                  >
                    <span className="min-w-0 flex-1 truncate">{config.name}</span>
                    {config.id === selected_config?.id ? (
                      <Check size={14} className="shrink-0 text-fg" />
                    ) : null}
                    {config.isDefault ? (
                      <span className="shrink-0 text-[11px] text-muted">默认</span>
                    ) : null}
                    <span className="shrink-0 text-[11px] text-muted">
                      {config.models.length} 个模型
                    </span>
                  </DropdownMenuItem>
                ))}
              </>
            ) : (
              <>
                <DropdownMenuItem
                  className="text-muted"
                  onSelect={(event) => {
                    event.preventDefault();
                    setStage("provider");
                    setDraftConfigId(null);
                  }}
                >
                  <ArrowLeft size={13} />
                  <span className="min-w-0 flex-1 truncate">
                    {draft_config?.name ?? "返回厂商"}
                  </span>
                </DropdownMenuItem>
                <DropdownMenuLabel>选择模型</DropdownMenuLabel>
                {(draft_config?.models ?? []).map((model) => (
                  <DropdownMenuItem
                    key={model}
                    onSelect={() => {
                      if (draft_config) {
                        handlePickModel(draft_config, model);
                      }
                    }}
                  >
                    <span className="min-w-0 flex-1 truncate">{model}</span>
                    {draft_config?.id === selected_config?.id &&
                    model === selected_model ? (
                      <Check size={14} className="shrink-0 text-fg" />
                    ) : null}
                  </DropdownMenuItem>
                ))}
              </>
            )}
          </>
        )}

        <DropdownMenuSeparator className="my-1 h-px bg-line" />
        <DropdownMenuItem onSelect={on_manage_configs}>
          <Settings size={14} />
          {configs.length === 0 ? "添加模型配置" : "管理模型配置"}
        </DropdownMenuItem>
      </DropdownMenuContent>
    </DropdownMenu>
  );
}

function EffortPill({
  label,
  is_selected,
  on_pick,
}: {
  label: string;
  is_selected: boolean;
  on_pick: () => void;
}) {
  return (
    <DropdownMenuItem
      onSelect={(event) => {
        event.preventDefault();
        on_pick();
      }}
      className={cn(
        "min-w-0 justify-center rounded-full border px-2 py-0.5 text-[11px]",
        is_selected
          ? "border-fg/30 bg-canvas text-fg"
          : "border-line text-muted",
      )}
    >
      {label}
    </DropdownMenuItem>
  );
}

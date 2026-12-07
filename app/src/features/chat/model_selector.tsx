import { useState } from "react";
import { Check, ChevronDown, Cpu, Settings } from "lucide-react";
import type { ModelConfigView, ModelReasoningEffort, ModelSetting } from "@/types/domain";
import { cn } from "@/shared/lib/cn";
import { readModelEffort } from "@/shared/lib/model_effort_preference";
import {
  createDefaultModelSetting,
  findHighestLevel,
  findReasoningLevelLabel,
  formatContextWindowLabel,
} from "@/shared/lib/model_setting";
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
  /** 本会话内的临时档位覆盖；null 表示跟随模型已保存的默认档位。 */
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

/** 模型是否参与思考档位：开关打开且方言不是「不发送」。 */
function isReasoningEnabled(setting: ModelSetting): boolean {
  return setting.supportsReasoning && setting.reasoningDialect !== "none";
}

/** 「不发送」类档位写法；会话覆盖里的 off/none 一律视作跟随默认。 */
function isOffLevel(level: ModelReasoningEffort | null): boolean {
  return level === null || level === "off" || level === "none" || level.trim() === "";
}

/** 该模型实际会发送的档位；返回 null 表示不发送（覆盖与默认档位都为空）。 */
function findEffectiveEffort(
  config: ModelConfigView | null,
  model: string | null,
  override_effort: ModelReasoningEffort | null,
): ModelReasoningEffort | null {
  if (!config || !model) {
    return null;
  }
  const setting = findModelSetting(config, model);
  if (!isReasoningEnabled(setting)) {
    return null;
  }
  const effort = override_effort ?? setting.reasoningEffort;
  if (!isOffLevel(effort)) {
    return effort;
  }
  // deepseek 是开关型方言：没选档位也照样发 thinking 开关，显示上取最高勾选档位。
  if (setting.reasoningDialect === "deepseek") {
    return findHighestLevel(setting.reasoningLevels);
  }
  return null;
}

/** 输入卡片内的模型选择器：单面板三段式——顶部厂商、中间模型、底部思考档位。 */
export function ModelSelector({
  configs,
  selection,
  on_selection_change,
  on_manage_configs,
}: ModelSelectorProps) {
  const [open, setOpen] = useState(false);
  /** 正在浏览的厂商；档位区跟随这个厂商里已提交选中的模型。 */
  const [browsing_config_id, setBrowsingConfigId] = useState<string | null>(null);

  const selected_config =
    configs.find((config) => config.id === selection.config_id) ??
    configs.find((config) => config.isDefault) ??
    configs[0] ??
    null;
  const selected_model =
    selected_config && selection.model && selected_config.models.includes(selection.model)
      ? selection.model
      : // 主模型列为空的配置（新建后还没拉到模型）视作未选择。
        (selected_config?.model || null);
  const browsing_config =
    configs.find((config) => config.id === browsing_config_id) ?? selected_config;
  // 浏览厂商内已提交选中的模型；浏览到未提交过选择的厂商时为 null，档位区给出引导。
  const browsing_model =
    browsing_config != null &&
    selection.config_id === browsing_config.id &&
    selection.model != null &&
    browsing_config.models.includes(selection.model)
      ? selection.model
      : null;
  const effective_effort = findEffectiveEffort(
    selected_config,
    selected_model,
    selection.reasoning_effort,
  );

  function handleOpenChange(next_open: boolean): void {
    setOpen(next_open);
    if (next_open) {
      setBrowsingConfigId(selected_config?.id ?? null);
    }
  }

  function handlePickModel(config: ModelConfigView, model: string): void {
    const setting = findModelSetting(config, model);
    // 每个模型各记各的档位：换模型时只读「这个模型自己的上次选择」，
    // 绝不沿用上一个模型的档位——否则给 A 选的「高」会被带到 B 上。
    const own_effort = readModelEffort(config.id, model);
    const own_level_allowed =
      own_effort !== null &&
      isReasoningEnabled(setting) &&
      setting.reasoningLevels.includes(own_effort);
    on_selection_change({
      config_id: config.id,
      model,
      reasoning_effort: own_level_allowed
        ? (own_effort as ModelReasoningEffort)
        : null,
    });
    // 面板保持打开：三段式的第三段（思考档位）要紧接着操作。
  }

  function handlePickEffort(effort: ModelReasoningEffort | null): void {
    if (!browsing_config || !browsing_model) {
      return;
    }
    on_selection_change({
      config_id: browsing_config.id,
      model: browsing_model,
      reasoning_effort: effort,
    });
  }

  const browsing_setting =
    browsing_config && browsing_model
      ? findModelSetting(browsing_config, browsing_model)
      : null;
  // 浏览厂商内已提交的会话档位；浏览到其他厂商时不把已提交值显示过去。
  const browsing_effort =
    selection.config_id === browsing_config?.id ? selection.reasoning_effort : null;
  const show_level_pills = browsing_setting != null && isReasoningEnabled(browsing_setting);

  const trigger_label = selected_config
    ? selected_model
      ? `${selected_config.name} · ${selected_model}`
      : // 主模型列为空（还没拉到模型）时只显示厂商名。
        selected_config.name
    : configs.length === 0
      ? "未配置模型"
      : "选择模型";
  const trigger_title = effective_effort
    ? `${trigger_label} · ${findReasoningLevelLabel(effective_effort)}`
    : trigger_label;

  return (
    <DropdownMenu open={open} onOpenChange={handleOpenChange}>
      <DropdownMenuTrigger asChild>
        <button
          type="button"
          title={trigger_title}
          aria-label="选择本次对话使用的厂商与模型"
          className={cn(
            "relative inline-flex h-8 touch:min-h-11 max-w-[280px] items-center gap-1.5 rounded-full px-2.5 text-[11.5px]",
            "max-md:max-w-[168px]",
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
              {selected_model ? (
                <>
                  <span className="shrink-0 max-md:hidden"> · </span>
                  <span className="min-w-0 flex-1 truncate max-md:w-full">{selected_model}</span>
                </>
              ) : null}
            </span>
          ) : (
            <span className="truncate">
              {configs.length === 0 ? "未配置模型" : "选择模型"}
            </span>
          )}
          {effective_effort ? (
            <span className="shrink-0 rounded-full bg-canvas px-1.5 py-px text-[10px] text-muted">
              {findReasoningLevelLabel(effective_effort)}
            </span>
          ) : null}
          <ChevronDown size={12} className="shrink-0 text-muted" />
        </button>
      </DropdownMenuTrigger>

      <DropdownMenuContent align="end" className="w-[min(320px,calc(100vw-24px))]">
        {configs.length === 0 ? (
          <p className="px-2 py-1.5 text-[12px] text-muted">暂无模型配置</p>
        ) : (
          <>
            {/* 第一段：厂商。横向一排 chips，点选切换下面的模型列表。 */}
            <div className="flex gap-1 overflow-x-auto px-2 py-1.5" data-swipe-exempt>
              {configs.map((config) => {
                const is_browsing = config.id === browsing_config?.id;
                return (
                  <button
                    key={config.id}
                    type="button"
                    title={config.name}
                    aria-label={`切换到厂商 ${config.name}`}
                    onClick={() => setBrowsingConfigId(config.id)}
                    className={cn(
                      "max-w-[104px] shrink-0 truncate rounded-full border px-2 py-0.5 text-[11px] transition-colors",
                      "touch:min-h-11 touch:px-3",
                      is_browsing
                        ? "border-fg/30 bg-canvas text-fg"
                        : "border-line text-muted hover:border-line-strong hover:text-fg",
                    )}
                  >
                    {config.name}
                  </button>
                );
              })}
            </div>

            <DropdownMenuSeparator className="my-1 h-px bg-line" />

            {/* 第二段：该厂商的模型列表；点击即提交，面板不关。 */}
            <div className="max-h-[224px] overflow-y-auto">
              {(browsing_config?.models ?? []).length === 0 ? (
                <p className="px-2 py-1.5 text-[11.5px] text-muted">
                  「{browsing_config?.name}」还没有模型，可在设置 → 模型配置中添加
                </p>
              ) : (
                (browsing_config?.models ?? []).map((model) => {
                  const setting = findModelSetting(browsing_config!, model);
                  const context_window =
                    setting.contextWindow ?? browsing_config?.contextWindow ?? null;
                  const is_active = browsing_model === model;
                  return (
                    <DropdownMenuItem
                      key={model}
                      onSelect={(event) => {
                        event.preventDefault();
                        handlePickModel(browsing_config!, model);
                      }}
                    >
                      <span className="min-w-0 flex-1 truncate">{model}</span>
                      {context_window != null && context_window > 0 ? (
                        <span className="shrink-0 text-[10.5px] text-muted">
                          {formatContextWindowLabel(context_window)}
                        </span>
                      ) : null}
                      {is_active ? <Check size={14} className="shrink-0 text-fg" /> : null}
                    </DropdownMenuItem>
                  );
                })
              )}
            </div>

            <DropdownMenuSeparator className="my-1 h-px bg-line" />

            {/* 第三段：思考档位，只显示模型设置里勾选的档位。 */}
            {(browsing_config?.models ?? []).length === 0 ? null : (
              <>
                <DropdownMenuLabel>思考强度</DropdownMenuLabel>
                {show_level_pills ? (
                  <div className="flex flex-wrap gap-1 px-2 pb-1.5">
                    <EffortPill
                      label="默认"
                      is_selected={browsing_effort === null}
                      on_pick={() => handlePickEffort(null)}
                    />
                    {browsing_setting!.reasoningLevels
                      .filter((level) => level.trim() !== "")
                      .map((level) => (
                        <EffortPill
                          key={level}
                          label={findReasoningLevelLabel(level)}
                          is_selected={browsing_effort === level}
                          on_pick={() => handlePickEffort(level)}
                        />
                      ))}
                  </div>
                ) : browsing_model ? (
                  <p className="px-2 pb-1.5 text-[11.5px] text-muted">
                    未配置思考档位，可在设置 → 模型配置中勾选
                  </p>
                ) : (
                  <p className="px-2 pb-1.5 text-[11.5px] text-muted">
                    先在上方选择「{browsing_config?.name}」的模型
                  </p>
                )}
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
        "touch:min-w-11",
        is_selected
          ? "border-fg/30 bg-canvas text-fg"
          : "border-line text-muted",
      )}
    >
      {label}
    </DropdownMenuItem>
  );
}

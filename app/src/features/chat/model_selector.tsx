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
import { Menu, MenuContent, MenuItem, MenuLabel, MenuSeparator, MenuTrigger } from "@/ui/primitives/menu";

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
  /**
   * 紧凑形态：常驻输入胶囊内，未聚焦时只留一个图标。
   *
   * 手机上胶囊宽度就是屏幕宽度，完整文字会吃掉文本域的空间；
   * 收成图标后，用户想换模型时点一下输入框就展开，不需要先腾出地方。
   */
  compact?: boolean;
  /** 紧凑形态下是否已展开文字；非紧凑形态忽略。 */
  is_expanded?: boolean;
  /** 追加到触发按钮上的类名；用于让调用方决定它在父级布局里的位置。 */
  className?: string;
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

/** 输入条上的模型选择器：单面板三段式——顶部厂商、中间模型、底部思考档位。 */
export function ModelSelector({
  configs,
  selection,
  on_selection_change,
  on_manage_configs,
  compact = false,
  is_expanded = true,
  className,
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

  const label = !selected_config
    ? configs.length === 0
      ? "未配置模型"
      : "选择模型"
    : selected_model
      ? `${selected_config.name} · ${selected_model}`
      : selected_config.name;

  // 紧凑形态收起时只剩图标：做一次无障碍名称兜底，读屏用户仍能听到当前模型。
  const is_icon_only = compact && !is_expanded;
  const accessible_label = is_icon_only
    ? `选择本次对话使用的厂商与模型，当前：${label}`
    : "选择本次对话使用的厂商与模型";

  return (
    <Menu open={open} onOpenChange={handleOpenChange}>
      <MenuTrigger
        aria-label={accessible_label}
        title={effective_effort ? `${label} · ${findReasoningLevelLabel(effective_effort)}` : label}
        className={cn(
          // 非紧凑形态（桌面）保持原样：胶囊底 + 完整文字。
          !compact &&
            "inline-flex max-w-[260px] touch:min-h-11 items-center gap-1.5 rounded-pill bg-surface/80 px-2.5 py-1 text-[12.5px] text-fg-soft",
          "transition-colors hover:bg-surface hover:text-fg",
          compact &&
            cn(
              // 紧凑形态：高度锁 44px（与「＋」等高、满足触控下限），
              // 宽度随内容走——收起时是 44px 正圆，展开时随文字变宽。
              "inline-flex h-11 max-w-[220px] shrink-0 items-center gap-1 rounded-full text-[12.5px] text-fg-soft",
              "transition-[max-width,padding,background-color] duration-[var(--duration-quick)]",
              is_expanded ? "justify-start px-1.5" : "w-11 justify-center hover:bg-hover",
            ),
          className,
        )}
      >
        {/* 桌面端保留原来的小图标；手机上图标不再是装饰，而是唯一的收起态外观。 */}
        <Cpu size={compact ? 17 : 13} className={cn("shrink-0", !compact && "max-md:hidden")} />
        {is_icon_only ? null : (
          <>
            <span className="min-w-0 truncate">{label}</span>
            {effective_effort ? (
              <span className="shrink-0 rounded-pill bg-accent-soft px-1.5 text-[10.5px] text-accent">
                {findReasoningLevelLabel(effective_effort)}
              </span>
            ) : null}
            <ChevronDown size={13} className="shrink-0 text-muted" />
          </>
        )}
      </MenuTrigger>
      <MenuContent align="end" min_width={280} className="max-w-[calc(100vw-24px)]">
        {configs.length === 0 ? (
          <div className="px-2.5 py-3 text-center text-[13px] text-muted">
            还没有模型配置
          </div>
        ) : (
          <>
            <MenuLabel>厂商</MenuLabel>
            <div
              className="flex gap-1.5 overflow-x-auto px-1 pb-1.5 [scrollbar-width:none]"
              // 横向滚动容器：声明后横滑归它，不触发「任意处右滑开抽屉」。
              data-swipe-exempt
            >
              {configs.map((config) => (
                <button
                  key={config.id}
                  type="button"
                  aria-label={`切换到厂商 ${config.name}`}
                  aria-pressed={browsing_config?.id === config.id}
                  onClick={() => setBrowsingConfigId(config.id)}
                  className={cn(
                    "inline-flex max-w-[112px] shrink-0 touch:min-h-11 items-center rounded-pill px-3 py-1 text-[13px]",
                    "transition-colors duration-[var(--duration-instant)]",
                    browsing_config?.id === config.id
                      ? "bg-accent text-accent-fg"
                      : "bg-hover text-fg-soft hover:text-fg",
                  )}
                >
                  <span className="truncate">{config.name}</span>
                </button>
              ))}
            </div>

            <MenuLabel>模型</MenuLabel>
            <div className="max-h-[224px] overflow-y-auto">
              {browsing_config && browsing_config.models.length > 0 ? (
                browsing_config.models.map((model) => {
                  const is_committed =
                    selection.config_id === browsing_config.id && selection.model === model;
                  const setting = findModelSetting(browsing_config, model);
                  return (
                    <button
                      key={model}
                      type="button"
                      role="menuitemradio"
                      aria-checked={is_committed}
                      onClick={() => {
                        // 换模型时读「那个模型自己的」上次档位，不把上一个模型的档位带过来。
                        const remembered = readModelEffort(browsing_config.id, model);
                        const keeps =
                          isReasoningEnabled(setting) &&
                          remembered !== null &&
                          setting.reasoningLevels.includes(remembered);
                        on_selection_change({
                          config_id: browsing_config.id,
                          model,
                          reasoning_effort: keeps ? remembered : null,
                        });
                      }}
                      className={cn(
                        "flex w-full touch:min-h-11 items-center gap-2 rounded-control px-2.5 py-1.5 text-left",
                        "transition-colors hover:bg-hover",
                        !setting.enabled && "opacity-50",
                      )}
                    >
                      <span className="inline-flex size-4 shrink-0 items-center justify-center">
                        {is_committed ? <Check size={13} className="text-accent" /> : null}
                      </span>
                      <span className="min-w-0 flex-1 truncate text-[13.5px] text-fg">{model}</span>
                      {formatContextWindowLabel(setting.contextWindow) ? (
                        <span className="shrink-0 text-[11px] text-muted">
                          {formatContextWindowLabel(setting.contextWindow)}
                        </span>
                      ) : null}
                    </button>
                  );
                })
              ) : (
                <p className="px-2.5 py-2 text-[12.5px] text-muted">
                  「{browsing_config?.name ?? ""}」还没有模型，可在设置 → 模型配置中添加
                </p>
              )}
            </div>

            {browsing_config && browsing_model ? (
              <ReasoningSection
                setting={findModelSetting(browsing_config, browsing_model)}
                current={selection.reasoning_effort}
                on_select={(level) =>
                  on_selection_change({
                    config_id: browsing_config.id,
                    model: browsing_model,
                    reasoning_effort: level,
                  })
                }
              />
            ) : (
              <p className="px-2.5 py-2 text-[12px] text-muted">
                先在上方选择「{browsing_config?.name ?? ""}」的模型
              </p>
            )}
          </>
        )}
        <MenuSeparator />
        <MenuItem onSelect={on_manage_configs}>
          <Settings size={15} />
          {configs.length === 0 ? "添加模型配置" : "管理模型配置"}
        </MenuItem>
      </MenuContent>
    </Menu>
  );
}

function ReasoningSection({
  setting,
  current,
  on_select,
}: {
  setting: ModelSetting;
  current: ModelReasoningEffort | null;
  on_select: (level: ModelReasoningEffort | null) => void;
}) {
  if (!isReasoningEnabled(setting)) {
    return null;
  }
  if (setting.reasoningLevels.length === 0) {
    return (
      <p className="px-2.5 py-2 text-[12px] text-muted">
        未配置思考档位，可在设置 → 模型配置中勾选
      </p>
    );
  }
  return (
    <>
      <MenuLabel>思考强度</MenuLabel>
      <div className="flex flex-wrap gap-1.5 px-1.5 pb-1.5">
        <button
          type="button"
          aria-pressed={isOffLevel(current)}
          onClick={() => on_select(null)}
          className={cn(
            "inline-flex touch:min-h-11 items-center rounded-pill px-3 py-1 text-[12.5px] transition-colors",
            isOffLevel(current)
              ? "bg-accent text-accent-fg"
              : "bg-hover text-fg-soft hover:text-fg",
          )}
        >
          默认
        </button>
        {setting.reasoningLevels.map((level) => (
          <button
            key={level}
            type="button"
            aria-pressed={current === level}
            onClick={() => on_select(level)}
            className={cn(
              "inline-flex touch:min-h-11 items-center rounded-pill px-3 py-1 text-[12.5px] transition-colors",
              current === level
                ? "bg-accent text-accent-fg"
                : "bg-hover text-fg-soft hover:text-fg",
            )}
          >
            {findReasoningLevelLabel(level)}
          </button>
        ))}
      </div>
    </>
  );
}

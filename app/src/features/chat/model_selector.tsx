import { useEffect, useLayoutEffect, useRef, useState, type ReactNode } from "react";
import {
  AudioLines,
  Brain,
  Check,
  ChevronRight,
  Eye,
  Settings,
  Video,
} from "lucide-react";
import type { ModelConfigView, ModelReasoningEffort, ModelSetting } from "@/types/domain";
import { inferModelDefaults } from "@/api/model_config_api";
import { cn } from "@/shared/lib/cn";
import { readModelEffort } from "@/shared/lib/model_effort_preference";
import { useLongPress } from "@/shared/lib/use_long_press";
import {
  findHighestLevel,
  findReasoningLevelLabel,
  formatContextWindowLabel,
  normalizeModelSetting,
} from "@/shared/lib/model_setting";
import { useAppStore } from "@/stores/app_store";
import { useModelConfigStore } from "@/stores/model_config_store";
import { ModelConfigDrawer } from "@/features/settings/model_config_drawer";
import { toInput } from "@/features/settings/new_provider_dialog";
import { MarqueeText } from "@/ui/primitives/marquee_text";
import { SegmentedControl } from "@/ui/primitives/segmented_control";
import { Sheet } from "@/ui/primitives/sheet";
import { ModelBrandIcon, ProviderBrandIcon } from "./model_brand_icons";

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
  on_manage_configs?: () => void;
  /** 是否显示底部「管理模型配置」与二级「管理供应商」入口（默认 true）。 */
  show_manage_configs?: boolean;
  /** 是否显示面板底部的思考深度分段按钮（默认 true）。 */
  show_reasoning?: boolean;
  /** 自定义触发器；传入时替换输入条默认触发按钮，仍复用同一套选择器弹层。 */
  render_trigger?: (props: {
    open: boolean;
    on_click: () => void;
    on_long_press: () => void;
  }) => ReactNode;
  /** 紧凑形态（手机输入胶囊内）。 */
  compact?: boolean;
  /** 紧凑形态下是否已展开文字；非紧凑形态忽略。 */
  is_expanded?: boolean;
  /** 面板开合变化通知；供父容器在浮层挂载于 Portal 时保持展开态。 */
  on_open_change?: (open: boolean) => void;
  /** 追加到触发按钮外层容器的类名。 */
  className?: string;
}

/** 触发按钮文本自适应层级：1 = 全量（厂商+模型+思考），2 = 中等（模型+思考），3 = 紧凑（模型省略）。 */
type TriggerDisplayTier = 1 | 2 | 3;

function findModelSetting(config: ModelConfigView, model: string): ModelSetting {
  return normalizeModelSetting(config.modelSettings?.[model]);
}

/** 模型是否参与思考档位：开关打开，且配置了方言或思考档位。 */
function isReasoningEnabled(setting: ModelSetting): boolean {
  return (
    setting.supportsReasoning &&
    (setting.reasoningDialect !== "none" || setting.reasoningLevels.length > 0)
  );
}

/** 模型是否支持视觉输入：优先读已保存的 inputTypes，未显式配置时按模型名推断。 */
function hasVisionSupport(config: ModelConfigView, model: string, setting: ModelSetting): boolean {
  if (setting.inputTypes.includes("image") || setting.inputTypes.includes("video")) {
    return true;
  }
  if (!config.modelSettings?.[model]) {
    return inferModelDefaults(model).inputTypes.includes("image");
  }
  return false;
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

/** 把上下文窗口长度映射成胶囊档位标签：支持 `≥2M` / `≥1M` / `≥512K` / `≥256K` / `≥128K`。 */
export function formatContextTierPill(context_window: number | null): string {
  if (context_window === null || !Number.isFinite(context_window) || context_window <= 0) {
    return "";
  }
  if (context_window >= 2_000_000) return "≥2M";
  if (context_window >= 1_000_000) return "≥1M";
  if (context_window >= 512_000) return "≥512K";
  if (context_window >= 256_000) return "≥256K";
  if (context_window >= 128_000) return "≥128K";
  return formatContextWindowLabel(context_window);
}

/** 单张模型卡片的内部排版（图 4 样式），供选择器网格与设置页选择卡片共用。 */
export function ModelCardContent({
  config,
  model,
  is_committed = false,
  trailing,
  provider_label,
  title_class_name,
}: {
  config: ModelConfigView;
  model: string;
  is_committed?: boolean;
  trailing: ReactNode;
  provider_label?: string;
  title_class_name?: string;
}) {
  const setting = findModelSetting(config, model);
  const has_vision = hasVisionSupport(config, model, setting);
  const has_video = setting.inputTypes.includes("video");
  const has_audio = setting.inputTypes.includes("audio");
  const has_reasoning = setting.supportsReasoning;
  const context_window = setting.contextWindow ?? config.contextWindow;
  const context_pill = formatContextTierPill(context_window);

  return (
    <>
      <div className="flex w-full min-w-0 items-center gap-1.5">
        <ModelBrandIcon
          model={model}
          size={16}
          mono={is_committed}
          className="inline-flex shrink-0 items-center justify-center"
        />
        <MarqueeText
          text={model}
          className={cn(
            "text-[13px] font-medium leading-tight",
            is_committed ? "text-accent-fg" : "text-fg",
            title_class_name,
          )}
        />
        {trailing}
      </div>

      <div className="flex min-h-[20px] w-full flex-wrap items-center gap-1.5">
        {has_vision ? (
          <span
            title="支持视觉输入"
            className={cn(
              "inline-flex size-5 items-center justify-center rounded-full",
              is_committed ? "bg-white/20 text-accent-fg" : "bg-fg/[0.07] text-fg-soft",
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
              is_committed ? "bg-white/20 text-accent-fg" : "bg-fg/[0.07] text-fg-soft",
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
              is_committed ? "bg-white/20 text-accent-fg" : "bg-fg/[0.07] text-fg-soft",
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
              is_committed ? "bg-white/20 text-accent-fg" : "bg-fg/[0.07] text-fg-soft",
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
              is_committed ? "bg-white/20 text-accent-fg" : "bg-fg/[0.07] text-fg-soft",
            )}
          >
            {context_pill}
          </span>
        ) : null}
        {provider_label ? (
          <span className="ml-auto min-w-0 truncate text-[11.5px] text-fg-soft">
            {provider_label}
          </span>
        ) : null}
      </div>
    </>
  );
}

export interface ModelPickerCardProps {
  config: ModelConfigView | null;
  model: string | null;
  on_click: () => void;
  on_long_press?: () => void;
  aria_expanded?: boolean;
  aria_label?: string;
  empty_title?: string;
  empty_hint?: string;
  is_loading?: boolean;
  className?: string;
}

/** 全宽已选模型卡片（图 4 样式，无分栏，右侧为 `>` 箭头；支持长按唤起模型编辑抽屉）。 */
export function ModelPickerCard({
  config,
  model,
  on_click,
  on_long_press,
  aria_expanded,
  aria_label,
  empty_title = "未选择模型",
  empty_hint = "点此选择模型",
  is_loading = false,
  className,
}: ModelPickerCardProps) {
  const can_long_press = Boolean(config && model && on_long_press && !is_loading);
  const long_press = useLongPress({
    disabled: !can_long_press,
    on_long_press: () => on_long_press?.(),
  });

  return (
    <button
      type="button"
      aria-haspopup="dialog"
      aria-expanded={aria_expanded}
      aria-label={
        aria_label ?? (config && model ? `选择模型，当前：${config.name} ${model}` : empty_title)
      }
      onPointerDown={long_press.onPointerDown}
      onPointerMove={long_press.onPointerMove}
      onPointerUp={long_press.onPointerUp}
      onPointerCancel={long_press.onPointerCancel}
      onPointerLeave={long_press.onPointerLeave}
      onContextMenu={long_press.onContextMenu}
      onClick={() => {
        if (long_press.consumeLongPressClick()) {
          return;
        }
        on_click();
      }}
      className={cn(
        "flex w-full min-w-0 select-none flex-col justify-between gap-2.5 rounded-[12px] bg-fg/[0.045] p-3 text-left",
        "transition-[background-color,transform] duration-[var(--duration-quick)] ease-[var(--ease-out)]",
        "hover:bg-fg/[0.075] active:bg-fg/[0.11] fine:active:scale-[0.99] motion-reduce:transition-none",
        className,
      )}
    >
      {is_loading ? (
        <div className="flex w-full items-center justify-between gap-2 py-2">
          <span className="text-[13px] text-muted">正在加载模型…</span>
          <ChevronRight size={16} className="shrink-0 text-muted" aria-hidden="true" />
        </div>
      ) : config && model ? (
        <ModelCardContent
          config={config}
          model={model}
          provider_label={config.name}
          title_class_name="text-[14px]"
          trailing={<ChevronRight size={16} className="shrink-0 text-muted" aria-hidden="true" />}
        />
      ) : (
        <div className="flex w-full items-center justify-between gap-2 py-1">
          <span className="flex min-w-0 flex-col gap-0.5">
            <span className="truncate text-[14px] font-medium text-fg">{empty_title}</span>
            <span className="truncate text-[12px] text-muted">{empty_hint}</span>
          </span>
          <ChevronRight size={16} className="shrink-0 text-muted" aria-hidden="true" />
        </div>
      )}
    </button>
  );
}

/** 输入条上的模型选择器：无默认底色触发钮 + Apple HIG 底部工作表（含堆叠二级供应商列表）。 */
export function ModelSelector({
  configs,
  selection,
  on_selection_change,
  on_manage_configs,
  show_manage_configs = true,
  show_reasoning = true,
  render_trigger,
  compact = false,
  is_expanded = true,
  on_open_change,
  className,
}: ModelSelectorProps) {
  const [open, setOpen] = useState(false);
  const [is_provider_sheet_open, setProviderSheetOpen] = useState(false);
  /** 正在浏览的厂商；模型列表与思考深度区跟随这个厂商。 */
  const [browsing_config_id, setBrowsingConfigId] = useState<string | null>(null);
  /** 长按模型卡片唤起的编辑抽屉目标。 */
  const [editing_target, setEditingTarget] = useState<{
    config_id: string;
    model_id: string;
  } | null>(null);

  const is_saving_config = useModelConfigStore((state) => state.is_saving);
  const save_config = useModelConfigStore((state) => state.save);
  const pushToast = useAppStore((state) => state.pushToast);

  const editing_config = editing_target
    ? (configs.find((config) => config.id === editing_target.config_id) ?? null)
    : null;

  const selected_config =
    configs.find((config) => config.id === selection.config_id) ??
    configs.find((config) => config.isDefault) ??
    configs[0] ??
    null;
  const selected_model =
    selected_config && selection.model && selected_config.models.includes(selection.model)
      ? selection.model
      : (selected_config?.model || null);
  const browsing_config =
    configs.find((config) => config.id === browsing_config_id) ?? selected_config;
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
  const effort_label = effective_effort ? findReasoningLevelLabel(effective_effort) : null;

  const provider_name = selected_config?.name ?? "";
  const model_display_name = !selected_config
    ? configs.length === 0
      ? "未配置模型"
      : "选择模型"
    : selected_model ?? selected_config.name;
  const full_label = selected_config && selected_model
    ? `${selected_config.name} · ${selected_model}`
    : model_display_name;

  // ── 触发按钮三级自适应宽度测量 ─────────────────────────────────────────
  const slot_ref = useRef<HTMLDivElement | null>(null);
  const tier1_measure_ref = useRef<HTMLSpanElement | null>(null);
  const tier2_measure_ref = useRef<HTMLSpanElement | null>(null);
  const [display_tier, setDisplayTier] = useState<TriggerDisplayTier>(1);

  const is_icon_only = compact && !is_expanded;

  useLayoutEffect(() => {
    if (is_icon_only) {
      return;
    }
    const slot = slot_ref.current;
    if (!slot) {
      return;
    }

    const measure = (): void => {
      const available = slot.clientWidth;
      if (available <= 0) {
        return;
      }
      const tier1_width = tier1_measure_ref.current?.offsetWidth ?? 0;
      const tier2_width = tier2_measure_ref.current?.offsetWidth ?? 0;
      if (tier1_width > 0 && available >= tier1_width) {
        setDisplayTier(1);
      } else if (tier2_width > 0 && available >= tier2_width) {
        setDisplayTier(2);
      } else {
        setDisplayTier(3);
      }
    };

    measure();
    if (typeof ResizeObserver === "undefined") {
      return;
    }
    const observer = new ResizeObserver(measure);
    observer.observe(slot);
    return () => observer.disconnect();
  }, [is_icon_only, provider_name, model_display_name, effort_label, compact]);

  // ── 列表滚动定位到当前选中模型 ───────────────────────────────────────────
  const model_card_refs = useRef<Record<string, HTMLButtonElement | null>>({});

  useEffect(() => {
    if (!open || !browsing_model) {
      return;
    }
    const frame = requestAnimationFrame(() => {
      const card = model_card_refs.current[browsing_model];
      card?.scrollIntoView({ block: "nearest", behavior: "instant" });
    });
    return () => cancelAnimationFrame(frame);
  }, [open, browsing_config?.id, browsing_model]);

  function handleOpenChange(next_open: boolean): void {
    setOpen(next_open);
    if (!next_open) {
      setProviderSheetOpen(false);
    } else {
      setBrowsingConfigId(selected_config?.id ?? null);
    }
    on_open_change?.(next_open);
  }

  function handleSelectModel(config: ModelConfigView, model: string): void {
    const setting = findModelSetting(config, model);
    const remembered = readModelEffort(config.id, model);
    const keeps =
      isReasoningEnabled(setting) &&
      remembered !== null &&
      setting.reasoningLevels.includes(remembered);
    on_selection_change({
      config_id: config.id,
      model,
      reasoning_effort: keeps ? remembered : null,
    });
    requestAnimationFrame(() => {
      model_card_refs.current[model]?.scrollIntoView({
        block: "nearest",
        behavior: "smooth",
      });
    });
  }

  function handleSelectProvider(config_id: string): void {
    setBrowsingConfigId(config_id);
    setProviderSheetOpen(false);
  }

  const should_show_manage = show_manage_configs && Boolean(on_manage_configs);

  function handleManageConfigs(): void {
    if (!on_manage_configs) {
      return;
    }
    setProviderSheetOpen(false);
    handleOpenChange(false);
    on_manage_configs();
  }

  const accessible_label = is_icon_only
    ? `选择本次对话使用的厂商与模型，当前：${full_label}`
    : "选择本次对话使用的厂商与模型";

  const trigger_icon_size = compact ? 17 : 15;
  const trigger_icon = selected_model ? (
    <ModelBrandIcon
      model={selected_model}
      size={trigger_icon_size}
      className="inline-flex shrink-0 items-center justify-center"
    />
  ) : (
    <ProviderBrandIcon
      config={selected_config}
      size={trigger_icon_size}
      className="inline-flex shrink-0 items-center justify-center"
    />
  );

  const show_provider_in_trigger =
    display_tier === 1 && Boolean(selected_config && selected_model);
  const show_effort_in_trigger = display_tier <= 2 && Boolean(effort_label);

  async function handleSaveEditedModel(
    config: ModelConfigView,
    previous_id: string,
    next_id: string,
    next_setting: ModelSetting,
  ): Promise<boolean> {
    const models = config.models.map((item) => (item === previous_id ? next_id : item));
    const model_settings = { ...config.modelSettings };
    if (previous_id !== next_id) {
      delete model_settings[previous_id];
    }
    model_settings[next_id] = next_setting;
    const saved = await save_config({
      ...toInput(config),
      id: config.id,
      models,
      model: models[0] ?? "",
      modelSettings: model_settings,
    });
    if (!saved) {
      return false;
    }
    if (selection.config_id === config.id && selection.model === previous_id && previous_id !== next_id) {
      on_selection_change({ ...selection, model: next_id });
    }
    pushToast(`已保存模型 ${next_id}`);
    return true;
  }

  async function handleRemoveEditedModel(
    config: ModelConfigView,
    model_id: string,
  ): Promise<boolean> {
    const models = config.models.filter((item) => item !== model_id);
    const model_settings = { ...config.modelSettings };
    delete model_settings[model_id];
    const saved = await save_config({
      ...toInput(config),
      id: config.id,
      models,
      model: config.model === model_id ? (models[0] ?? "") : config.model,
      modelSettings: model_settings,
    });
    if (!saved) {
      return false;
    }
    if (selection.config_id === config.id && selection.model === model_id) {
      on_selection_change({
        config_id: models.length > 0 ? config.id : null,
        model: models[0] ?? null,
        reasoning_effort: null,
      });
    }
    pushToast(`已移除模型 ${model_id}`);
    return true;
  }

  return (
    <div
      ref={slot_ref}
      className={cn(
        render_trigger ? "relative flex w-full min-w-0" : "relative flex min-w-0 max-w-full items-center",
        className,
      )}
    >
      {render_trigger ? (
        render_trigger({
          open,
          on_click: () => handleOpenChange(!open),
          on_long_press: () => {
            if (selected_config && selected_model) {
              setEditingTarget({ config_id: selected_config.id, model_id: selected_model });
            }
          },
        })
      ) : (
        <>
          {/* 隐藏测量层：精确测量第 1 档与第 2 档的自然宽度，决定当前展示层级。 */}
          {!is_icon_only ? (
            <div
              aria-hidden="true"
              className="pointer-events-none invisible absolute left-0 top-0 -z-10 flex whitespace-nowrap"
            >
              <span
                ref={tier1_measure_ref}
                className={cn(
                  "inline-flex items-center gap-1.5 text-[13px] font-medium",
                  compact ? "px-3" : "px-2.5",
                )}
              >
                <span style={{ width: trigger_icon_size, height: trigger_icon_size }} />
                {selected_config && selected_model ? (
                  <span>{selected_config.name} · {selected_model}</span>
                ) : (
                  <span>{model_display_name}</span>
                )}
                {effort_label ? (
                  <span className="rounded-pill px-1.5 text-[10.5px]">{effort_label}</span>
                ) : null}
              </span>
              <span
                ref={tier2_measure_ref}
                className={cn(
                  "inline-flex items-center gap-1.5 text-[13px] font-medium",
                  compact ? "px-3" : "px-2.5",
                )}
              >
                <span style={{ width: trigger_icon_size, height: trigger_icon_size }} />
                <span>{model_display_name}</span>
                {effort_label ? (
                  <span className="rounded-pill px-1.5 text-[10.5px]">{effort_label}</span>
                ) : null}
              </span>
            </div>
          ) : null}

          {/*
           * 触发按钮：默认无背景色，减少输入框视觉负担；
           * hover / active 交互与左侧「＋」附件按钮保持一致（hover:bg-fg/10 active:bg-fg/15）。
           */}
          <button
            type="button"
            aria-haspopup="dialog"
            aria-expanded={open}
            aria-label={accessible_label}
            title={effort_label ? `${full_label} · ${effort_label}` : full_label}
            onClick={() => handleOpenChange(!open)}
            className={cn(
              "inline-flex max-w-full shrink items-center gap-1.5 rounded-full text-[13px] font-medium text-fg-soft",
              "bg-transparent transition-colors duration-[var(--duration-instant)]",
              "hover:bg-fg/10 hover:text-fg active:bg-fg/15",
              open && "bg-fg/10 text-fg",
              compact
                ? is_icon_only
                  ? "size-11 justify-center"
                  : "h-11 justify-start px-3"
                : "h-9 touch:min-h-11 justify-start px-2.5",
            )}
          >
            {trigger_icon}
            {is_icon_only ? null : (
              <>
                {show_provider_in_trigger ? (
                  <span className="shrink-0 whitespace-nowrap text-fg-soft">
                    {provider_name}
                    <span className="mx-1 text-muted">·</span>
                  </span>
                ) : null}
                <span className="min-w-0 truncate text-fg">{model_display_name}</span>
                {show_effort_in_trigger ? (
                  <span className="shrink-0 rounded-pill bg-accent-soft px-1.5 py-0.5 text-[10.5px] font-medium leading-none text-accent">
                    {effort_label}
                  </span>
                ) : null}
              </>
            )}
          </button>
        </>
      )}

      {/* 一级 Sheet：模型选择器主面板 */}
      <Sheet
        open={open}
        onOpenChange={handleOpenChange}
        title="选择模型"
        desktop_width_class="max-w-[520px]"
      >
        <div className="flex min-h-0 flex-1 flex-col gap-4 px-4 pb-[calc(var(--safe-bottom)+14px)] pt-1">
          {configs.length === 0 ? (
            <div className="flex flex-col items-center justify-center gap-2 py-8 text-center">
              <p className="text-[14px] text-fg-soft">还没有可用的模型配置</p>
              <p className="text-[12.5px] text-muted">请先添加供应商与 API Key</p>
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

              {/* 2. 模型 Grid（限高可滚动，不把底部思考深度挤出去） */}
              <section className="flex min-h-0 flex-col">
                <div className="mb-1.5 flex items-center justify-between">
                  <span className="text-[12px] font-medium text-muted">模型</span>
                  {browsing_config && browsing_config.models.length > 0 ? (
                    <span className="text-[11.5px] tabular-nums text-muted">
                      {browsing_config.models.length} 个
                    </span>
                  ) : null}
                </div>

                {browsing_config && browsing_config.models.length > 0 ? (
                  <div className="max-h-[min(36vh,268px)] overflow-y-auto overscroll-contain pr-0.5">
                    <div className="grid grid-cols-2 gap-2 sm:grid-cols-3">
                      {browsing_config.models.map((model) => {
                        const is_committed =
                          selection.config_id === browsing_config.id &&
                          selection.model === model;
                        const setting = findModelSetting(browsing_config, model);

                        return (
                          <SelectableModelGridCard
                            key={model}
                            card_ref={(el) => {
                              model_card_refs.current[model] = el;
                            }}
                            config={browsing_config}
                            model={model}
                            is_committed={is_committed}
                            enabled={setting.enabled}
                            on_select={() => handleSelectModel(browsing_config, model)}
                            on_long_press={() =>
                              setEditingTarget({ config_id: browsing_config.id, model_id: model })
                            }
                          />
                        );
                      })}
                    </div>
                  </div>
                ) : (
                  <p className="rounded-[11px] bg-fg/[0.035] px-3 py-3 text-[12.5px] text-muted">
                    「{browsing_config?.name ?? ""}」还没有模型，可在设置 → 模型配置中添加
                  </p>
                )}
              </section>

              {/* 3. 思考深度（分段按钮） */}
              {show_reasoning ? (
                <section className="shrink-0">
                  <div className="mb-1.5 text-[12px] font-medium text-muted">思考深度</div>
                  {browsing_config && browsing_model ? (
                    <ReasoningSegmentedControl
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
                    <p className="rounded-[11px] bg-fg/[0.035] px-3 py-2 text-[12.5px] text-muted">
                      先在上方选择「{browsing_config?.name ?? ""}」的模型
                    </p>
                  )}
                </section>
              ) : null}
            </>
          )}

          {/* 4. 底部居中 active 色操作按钮 */}
          {should_show_manage ? (
            <div className="flex shrink-0 justify-center pt-0.5">
              <button
                type="button"
                onClick={handleManageConfigs}
                className="inline-flex min-h-10 items-center justify-center gap-1.5 rounded-full px-3.5 text-[13.5px] font-medium text-accent transition-opacity hover:opacity-80 active:opacity-65"
              >
                <Settings size={15} />
                <span>{configs.length === 0 ? "添加模型配置" : "管理模型配置"}</span>
                <ChevronRight size={15} />
              </button>
            </div>
          ) : null}
        </div>
      </Sheet>

      {/* 二级堆叠 Sheet：供应商列表 */}
      <Sheet
        open={is_provider_sheet_open}
        onOpenChange={setProviderSheetOpen}
        title="选择供应商"
        desktop_width_class="max-w-[440px]"
      >
        <div className="flex min-h-0 flex-1 flex-col px-4 pb-[calc(var(--safe-bottom)+14px)] pt-1">
          <div className="min-h-0 flex-1 overflow-y-auto overscroll-contain">
            <div className="flex flex-col gap-2">
              {configs.map((config) => {
                const is_active = browsing_config?.id === config.id;
                return (
                  <button
                    key={config.id}
                    type="button"
                    role="radio"
                    aria-checked={is_active}
                    onClick={() => handleSelectProvider(config.id)}
                    className={cn(
                      "flex min-h-[50px] w-full items-center gap-3 rounded-[11px] px-3.5 py-2.5 text-left",
                      "transition-[background-color,color,scale,box-shadow] duration-[var(--duration-quick)] ease-[var(--ease-out)] active:scale-[0.98]",
                      is_active
                        ? "bg-accent text-accent-fg shadow-[0_2px_10px_-3px_color-mix(in_srgb,var(--color-accent)_55%,transparent)]"
                        : "bg-fg/[0.045] text-fg hover:bg-fg/[0.075] active:bg-fg/[0.11]",
                    )}
                  >
                    <ProviderBrandIcon
                      config={config}
                      size={20}
                      mono={is_active}
                      className="inline-flex shrink-0 items-center justify-center"
                    />
                    <span className="flex min-w-0 flex-1 flex-col">
                      <span className="flex items-center gap-1.5">
                        <span className="truncate text-[14.5px] font-medium">{config.name}</span>
                        {config.isDefault ? (
                          <span
                            className={cn(
                              "shrink-0 rounded-pill px-1.5 py-0.5 text-[10px] font-medium leading-none",
                              is_active
                                ? "bg-white/20 text-accent-fg"
                                : "bg-accent-soft text-accent",
                            )}
                          >
                            默认
                          </span>
                        ) : null}
                      </span>
                      <span
                        className={cn(
                          "truncate text-[12px]",
                          is_active ? "text-accent-fg/80" : "text-muted",
                        )}
                      >
                        {config.models.length > 0
                          ? `${config.models.length} 个模型`
                          : "尚未添加模型"}
                      </span>
                    </span>
                    <span
                      aria-hidden="true"
                      className={cn(
                        "inline-flex size-5 shrink-0 items-center justify-center rounded-full",
                        is_active ? "bg-white/25 text-accent-fg" : "text-transparent",
                      )}
                    >
                      <Check size={12} strokeWidth={3} />
                    </span>
                  </button>
                );
              })}
            </div>
          </div>

          {/* 底部驻留：管理供应商 > */}
          {should_show_manage ? (
            <div className="mt-3 flex shrink-0 justify-center pt-1">
              <button
                type="button"
                onClick={handleManageConfigs}
                className="inline-flex min-h-10 items-center justify-center gap-1.5 rounded-full px-3.5 text-[13.5px] font-medium text-accent transition-opacity hover:opacity-80 active:opacity-65"
              >
                <Settings size={15} />
                <span>管理供应商</span>
                <ChevronRight size={15} />
              </button>
            </div>
          ) : null}
        </div>
      </Sheet>
      {/* 三级堆叠 Sheet：长按模型卡片直接编辑该模型 */}
      <ModelConfigDrawer
        open={editing_config !== null && editing_target !== null}
        onOpenChange={(next_open) => {
          if (!next_open) {
            setEditingTarget(null);
          }
        }}
        model_id={editing_target?.model_id ?? ""}
        existing_setting={
          editing_config && editing_target
            ? editing_config.modelSettings[editing_target.model_id]
            : undefined
        }
        existing_models={editing_config?.models ?? []}
        is_saving={is_saving_config}
        on_save={(previous_id, next_id, next_setting) => {
          if (!editing_config) {
            return false;
          }
          return handleSaveEditedModel(editing_config, previous_id, next_id, next_setting);
        }}
        on_remove={(model_id) => {
          if (!editing_config) {
            return false;
          }
          return handleRemoveEditedModel(editing_config, model_id);
        }}
      />
    </div>
  );
}

function SelectableModelGridCard({
  card_ref,
  config,
  model,
  is_committed,
  enabled,
  on_select,
  on_long_press,
}: {
  card_ref: (el: HTMLButtonElement | null) => void;
  config: ModelConfigView;
  model: string;
  is_committed: boolean;
  enabled: boolean;
  on_select: () => void;
  on_long_press: () => void;
}) {
  const long_press = useLongPress({ on_long_press });

  return (
    <button
      ref={card_ref}
      type="button"
      role="radio"
      aria-checked={is_committed}
      onPointerDown={long_press.onPointerDown}
      onPointerMove={long_press.onPointerMove}
      onPointerUp={long_press.onPointerUp}
      onPointerCancel={long_press.onPointerCancel}
      onPointerLeave={long_press.onPointerLeave}
      onContextMenu={long_press.onContextMenu}
      onClick={() => {
        if (long_press.consumeLongPressClick()) {
          return;
        }
        on_select();
      }}
      className={cn(
        "group flex min-w-0 select-none flex-col justify-between gap-2.5 rounded-[12px] p-2.5 text-left",
        "transition-[background-color,color,scale,box-shadow] duration-[var(--duration-quick)] ease-[var(--ease-out)]",
        "active:scale-[0.97] motion-reduce:transition-none",
        is_committed
          ? "bg-accent text-accent-fg shadow-[0_2px_10px_-3px_color-mix(in_srgb,var(--color-accent)_55%,transparent)]"
          : "bg-fg/[0.045] text-fg hover:bg-fg/[0.075] active:bg-fg/[0.11]",
        !enabled && !is_committed && "opacity-55",
      )}
    >
      <ModelCardContent
        config={config}
        model={model}
        is_committed={is_committed}
        trailing={
          <span
            aria-hidden="true"
            className={cn(
              "inline-flex size-[17px] shrink-0 items-center justify-center rounded-[5px] transition-colors",
              is_committed
                ? "bg-white/25 text-accent-fg"
                : "border border-fg/18 bg-transparent",
            )}
          >
            {is_committed ? <Check size={11} strokeWidth={3} /> : null}
          </span>
        }
      />
    </button>
  );
}

/** 思考深度分段按钮（复用通用胶囊式 SegmentedControl）。 */
function ReasoningSegmentedControl({
  setting,
  current,
  on_select,
}: {
  setting: ModelSetting;
  current: ModelReasoningEffort | null;
  on_select: (level: ModelReasoningEffort | null) => void;
}) {
  if (!isReasoningEnabled(setting)) {
    return (
      <p className="rounded-[11px] bg-fg/[0.035] px-3 py-2 text-[12.5px] text-muted">
        当前模型未开启思考深度调节
      </p>
    );
  }
  if (setting.reasoningLevels.length === 0) {
    return (
      <p className="rounded-[11px] bg-fg/[0.035] px-3 py-2 text-[12.5px] text-muted">
        未配置思考档位，可在设置 → 模型配置中勾选
      </p>
    );
  }

  const DEFAULT_KEY = "__default__";
  const options = [
    { value: DEFAULT_KEY, label: "默认" },
    ...setting.reasoningLevels.map((level) => ({
      value: level,
      label: findReasoningLevelLabel(level),
    })),
  ];
  const selected_value =
    isOffLevel(current) || !setting.reasoningLevels.includes(current ?? "")
      ? DEFAULT_KEY
      : (current as string);

  return (
    <SegmentedControl
      aria_label="思考深度"
      size="sm"
      scrollable={options.length > 4}
      options={options}
      value={selected_value}
      onChange={(next) => on_select(next === DEFAULT_KEY ? null : next)}
    />
  );
}

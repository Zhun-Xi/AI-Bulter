import { useEffect, useRef, useState, type ReactNode } from "react";
import { useLocation, useNavigate } from "react-router-dom";
import {
  Brain,
  ChevronLeft,
  ChevronRight,
  Cpu,
  Download,
  Ellipsis,
  FolderArchive,
  FolderOpen,
  HelpCircle,
  Loader2,
  Pencil,
  Plug,
  PlusCircle,
  RefreshCw,
  SlidersHorizontal,
  Star,
  Trash2,
} from "lucide-react";
import type {
  MemoryEmbeddingSource,
  ModelConfigView,
  ThinkingSummaryStrategy,
} from "@/types/domain";
import { cn } from "@/shared/lib/cn";
import { progressPercent } from "@/shared/lib/embedding_progress";
import {
  readNewSessionModelPreference,
  writeFixedDefaultModel,
  writeLastUsedModel,
  writeNewSessionModelMode,
  type NewSessionModelMode,
  type NewSessionModelPreference,
} from "@/shared/lib/new_session_model_preference";
import { useIsNarrow } from "@/shared/lib/use_breakpoint";
import { MODEL_SETTINGS_TAB_BAR_CONFIG, MODEL_SETTINGS_TAB_ENTRIES } from "@/app/shell/nav_entries";
import { usePageChrome } from "@/app/shell/page_chrome";
import { useRouteBack } from "@/app/navigation";
import { useAppStore } from "@/stores/app_store";
import { useChatStore } from "@/stores/chat_store";
import { useMemoryEmbeddingStore } from "@/stores/memory_embedding_store";
import { useModelConfigStore } from "@/stores/model_config_store";
import {
  ModelPickerCard,
  ModelSelector,
  type ChatModelSelection,
} from "@/features/chat/model_selector";
import { ModelBrandIcon, ProviderBrandIcon } from "@/features/chat/model_brand_icons";
import { Alert } from "@/ui/primitives/alert";
import { Button } from "@/ui/primitives/button";
import { Collapse } from "@/ui/primitives/collapse";
import { EmptyState } from "@/ui/primitives/feedback";
import { MarqueeText } from "@/ui/primitives/marquee_text";
import { Menu, MenuContent, MenuItem, MenuTrigger } from "@/ui/primitives/menu";
import { SegmentedControl } from "@/ui/primitives/segmented_control";
import { PillTrack } from "@/ui/primitives/pill_track";
import { ElasticScrollView } from "@/ui/primitives/elastic_scroll";
import { GroupLabel, Surface } from "@/ui/primitives/surface";
import { Switch } from "@/ui/primitives/switch";
import {
  describeLocalEmbeddingBadge,
  LocalEmbeddingSheet,
  RemoteEmbeddingPickerSheet,
} from "./memory_embedding_sheets";
import { isPresetProviderConfig } from "./provider_editor_page";
import { useSettingsEmbedded } from "./settings_embedded";

type SummaryModelMode = "follow" | "fixed";

const NEW_SESSION_MODE_OPTIONS: { value: NewSessionModelMode; label: string }[] = [
  { value: "last", label: "沿用上次" },
  { value: "fixed", label: "固定默认" },
];

const SUMMARY_STRATEGY_OPTIONS: { value: ThinkingSummaryStrategy; label: string }[] = [
  { value: "none", label: "不摘要，仅显示正在思考" },
  { value: "end_only", label: "仅结束时完整摘要" },
  { value: "realtime", label: "实时摘要过长思考" },
];

const SUMMARY_MODEL_MODE_OPTIONS: { value: SummaryModelMode; label: string }[] = [
  { value: "follow", label: "跟随聊天模型" },
  { value: "fixed", label: "固定默认" },
];

const MEMORY_EMBEDDING_SOURCE_OPTIONS: { value: MemoryEmbeddingSource; label: string }[] = [
  { value: "local", label: "本地内置" },
  { value: "remote", label: "在线服务商" },
];

const SUMMARY_HELP_TEXT = "使用思考摘要，可以提升模型思考过程的等待体验";

/** 模型配置区三页共用的壳层：统一注册标题栏（返回设置页）与三项底栏。 */
function ModelSettingsLayout({
  title,
  description,
  children,
}: {
  title: string;
  description?: string;
  children: ReactNode;
}) {
  const is_narrow = useIsNarrow();
  const is_embedded = useSettingsEmbedded();
  const location = useLocation();
  const navigate = useNavigate();
  const goBack = useRouteBack();
  const active_tab =
    MODEL_SETTINGS_TAB_ENTRIES.find((entry) => entry.matchPath(location.pathname))?.to ??
    MODEL_SETTINGS_TAB_ENTRIES[0].to;

  usePageChrome(
    {
      header: {
        title,
        subtitle: is_narrow ? undefined : description,
        titleAlign: is_narrow ? "center" : "left",
        leftActions: is_narrow
          ? [
              {
                id: "back",
                label: "返回",
                icon: <ChevronLeft size={20} />,
                variant: "circle",
                // 退站内历史；从对话页的「去配置」进来时直接回到对话。
                onClick: goBack,
              },
            ]
          : [],
      },
      tabBar: MODEL_SETTINGS_TAB_BAR_CONFIG,
    },
    !is_embedded,
  );

  return (
    <div className="flex h-full min-h-0 flex-col">
      {is_embedded ? (
        <div className="shrink-0 px-6 pb-1 pt-5">
          <h1 className="text-[17px] font-semibold tracking-[-0.01em] text-fg">{title}</h1>
          {description ? (
            <p className="mt-1 text-[12.5px] leading-relaxed text-fg-soft">{description}</p>
          ) : null}
          <PillTrack
            className="mt-3 max-w-[330px]"
            aria_label="模型配置"
            size="sm"
            value={active_tab}
            items={MODEL_SETTINGS_TAB_ENTRIES.map((entry) => ({
              value: entry.to,
              label: entry.label,
              href: `#${entry.to}`,
            }))}
            onChange={(value) => void navigate(value, { replace: true })}
            on_navigate={(value) => void navigate(value, { replace: true })}
          />
        </div>
      ) : null}
      <ElasticScrollView
        data-page-content=""
        className={cn(
          "min-h-0 flex-1",
          is_embedded
            ? "px-6 pb-6 pt-3"
            : "px-4 pb-[calc(16px+var(--mobile-tab-bar-offset))] pt-[calc(8px+var(--page-header-offset))] md:px-6 md:pt-[calc(12px+var(--page-header-offset))]",
        )}
      >
        <div className="mx-auto flex w-full max-w-[680px] flex-col gap-5">
          {!is_embedded && is_narrow && description ? (
            <p className="text-[12.5px] leading-relaxed text-fg-soft">{description}</p>
          ) : null}
          {children}
        </div>
      </ElasticScrollView>
    </div>
  );
}

function resolveModelEntry(
  configs: ModelConfigView[],
  config_id: string | null | undefined,
  model: string | null | undefined,
  fallback_config_id: string | null,
): { config: ModelConfigView | null; model: string | null } {
  const exact_config = config_id ? (configs.find((item) => item.id === config_id) ?? null) : null;
  if (exact_config && model && exact_config.models.includes(model)) {
    return { config: exact_config, model };
  }
  const fallback_config =
    configs.find((item) => item.id === fallback_config_id) ?? configs[0] ?? null;
  if (!fallback_config) {
    return { config: null, model: null };
  }
  const fallback_model = fallback_config.model || fallback_config.models[0] || null;
  return { config: fallback_config, model: fallback_model };
}

/** 摘要策略旁的 (?) 提示钮：点击/触控弹出，点击外部或按 Esc 关闭。 */
function StrategyHelpButton() {
  const [open, setOpen] = useState(false);
  const root_ref = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    if (!open) {
      return;
    }
    const handlePointerDown = (event: PointerEvent): void => {
      if (root_ref.current && !root_ref.current.contains(event.target as Node)) {
        setOpen(false);
      }
    };
    const handleKeyDown = (event: KeyboardEvent): void => {
      if (event.key === "Escape") {
        setOpen(false);
      }
    };
    document.addEventListener("pointerdown", handlePointerDown, true);
    document.addEventListener("keydown", handleKeyDown);
    return () => {
      document.removeEventListener("pointerdown", handlePointerDown, true);
      document.removeEventListener("keydown", handleKeyDown);
    };
  }, [open]);

  return (
    <div ref={root_ref} className="relative flex items-center">
      <button
        type="button"
        aria-label="摘要策略说明"
        aria-expanded={open}
        onClick={() => setOpen((value) => !value)}
        className="touch-target inline-flex size-6 items-center justify-center rounded-full text-fg-soft transition-colors hover:bg-hover hover:text-fg"
      >
        <HelpCircle size={15} />
      </button>
      {open ? (
        <div
          role="tooltip"
          className="fade-rise absolute right-0 top-full z-20 mt-1.5 w-[min(260px,calc(100vw-48px))] rounded-[12px] bg-surface px-3 py-2 text-[12.5px] leading-relaxed text-fg-soft shadow-float"
        >
          {SUMMARY_HELP_TEXT}
        </div>
      ) : null}
    </div>
  );
}

/** 页签 1：选用模型（新会话默认模型 + 思考摘要模型配置 + 记忆模型）。 */
export function ModelConfigPage() {
  const pushToast = useAppStore((state) => state.pushToast);
  const configs = useModelConfigStore((state) => state.configs);
  const effective_config_id = useModelConfigStore((state) => state.effective_config_id);
  const is_configs_loading = useModelConfigStore((state) => state.is_loading);
  const refreshConfigs = useModelConfigStore((state) => state.refresh);

  const process_settings = useChatStore((state) => state.process_settings);
  const refreshProcessSettings = useChatStore((state) => state.refreshProcessSettings);
  const updateProcessSettings = useChatStore((state) => state.updateProcessSettings);

  const embedding_status = useMemoryEmbeddingStore((state) => state.status);
  const is_rebuilding_embeddings = useMemoryEmbeddingStore((state) => state.is_rebuilding);
  const refreshEmbedding = useMemoryEmbeddingStore((state) => state.refresh);
  const saveEmbeddingConfig = useMemoryEmbeddingStore((state) => state.saveConfig);
  const rebuildEmbeddings = useMemoryEmbeddingStore((state) => state.rebuildEmbeddings);

  const [session_pref, setSessionPref] = useState<NewSessionModelPreference>(() =>
    readNewSessionModelPreference(),
  );
  const [draft_settings, setDraftSettings] = useState(process_settings);
  const [wants_fixed_summary, setWantsFixedSummary] = useState(false);
  const [wants_remote_memory, setWantsRemoteMemory] = useState(false);
  const [is_local_sheet_open, setLocalSheetOpen] = useState(false);
  const [is_remote_sheet_open, setRemoteSheetOpen] = useState(false);

  useEffect(() => {
    void refreshConfigs();
    void refreshProcessSettings();
    void refreshEmbedding();
  }, [refreshConfigs, refreshProcessSettings, refreshEmbedding]);

  useEffect(() => {
    if (
      embedding_status?.localState !== "loading" ||
      embedding_status.phase !== "downloading"
    ) {
      return;
    }
    const timer = window.setInterval(() => void refreshEmbedding(), 1200);
    return () => window.clearInterval(timer);
  }, [embedding_status?.localState, embedding_status?.phase, refreshEmbedding]);

  useEffect(() => {
    setDraftSettings(process_settings);
  }, [process_settings]);

  const active_session_ref =
    session_pref.mode === "last" ? session_pref.last : session_pref.fixed;
  const session_resolved = resolveModelEntry(
    configs,
    active_session_ref?.config_id,
    active_session_ref?.model,
    effective_config_id,
  );
  const session_selection: ChatModelSelection = {
    config_id: session_resolved.config?.id ?? null,
    model: session_resolved.model,
    reasoning_effort:
      active_session_ref &&
      active_session_ref.config_id === session_resolved.config?.id &&
      active_session_ref.model === session_resolved.model
        ? active_session_ref.reasoning_effort
        : null,
  };

  const has_saved_summary_model = Boolean(
    draft_settings.summaryModelConfigId && draft_settings.summaryModel,
  );
  const summary_model_mode: SummaryModelMode =
    has_saved_summary_model || wants_fixed_summary ? "fixed" : "follow";
  const summary_resolved = resolveModelEntry(
    configs,
    draft_settings.summaryModelConfigId,
    draft_settings.summaryModel,
    effective_config_id,
  );
  const summary_selection: ChatModelSelection = {
    config_id: summary_resolved.config?.id ?? null,
    model: summary_resolved.model,
    reasoning_effort: null,
  };

  async function persistProcessSettings(next: typeof draft_settings): Promise<void> {
    const previous = draft_settings;
    setDraftSettings(next);
    const ok = await updateProcessSettings(next);
    if (!ok) {
      setDraftSettings(previous);
    }
  }

  function handleSessionModeChange(mode: NewSessionModelMode): void {
    setSessionPref(writeNewSessionModelMode(mode));
  }

  function handleSessionModelChange(selection: ChatModelSelection): void {
    if (!selection.config_id || !selection.model) {
      return;
    }
    const stored = {
      config_id: selection.config_id,
      model: selection.model,
      reasoning_effort: selection.reasoning_effort,
    };
    setSessionPref(
      session_pref.mode === "last"
        ? writeLastUsedModel(stored)
        : writeFixedDefaultModel(stored),
    );
  }

  function handleStrategyChange(strategy: ThinkingSummaryStrategy): void {
    void persistProcessSettings({ ...draft_settings, thinkingSummaryStrategy: strategy });
  }

  function handleKeepSummaryBarChange(checked: boolean): void {
    void persistProcessSettings({ ...draft_settings, keepSummaryBarAfterRoundEnd: checked });
  }

  function handleSummaryModeChange(mode: SummaryModelMode): void {
    if (mode === "follow") {
      setWantsFixedSummary(false);
      void persistProcessSettings({
        ...draft_settings,
        summaryModelConfigId: null,
        summaryModel: null,
      });
      return;
    }
    if (summary_resolved.config && summary_resolved.model) {
      setWantsFixedSummary(false);
      void persistProcessSettings({
        ...draft_settings,
        summaryModelConfigId: summary_resolved.config.id,
        summaryModel: summary_resolved.model,
      });
      return;
    }
    setWantsFixedSummary(true);
  }

  function handleSummaryModelChange(selection: ChatModelSelection): void {
    if (!selection.config_id || !selection.model) {
      return;
    }
    setWantsFixedSummary(false);
    void persistProcessSettings({
      ...draft_settings,
      summaryModelConfigId: selection.config_id,
      summaryModel: selection.model,
    });
  }

  const saved_memory_source: MemoryEmbeddingSource = embedding_status?.source ?? "local";
  const memory_mode: MemoryEmbeddingSource =
    saved_memory_source === "remote" || wants_remote_memory ? "remote" : "local";

  function handleMemoryModeChange(mode: MemoryEmbeddingSource): void {
    if (mode === "local") {
      setWantsRemoteMemory(false);
      if (saved_memory_source !== "local") {
        void saveEmbeddingConfig({ source: "local" }).then((updated) => {
          if (updated) {
            pushToast("已切换为本地内置记忆模型");
          }
        });
      }
      return;
    }
    setWantsRemoteMemory(true);
    // 首次切到在线来源且尚未选定模型时，直接打开选择工作表减少一次点击。
    if (saved_memory_source !== "remote") {
      setRemoteSheetOpen(true);
    }
  }

  const local_badge = describeLocalEmbeddingBadge(embedding_status);
  const local_is_downloading =
    embedding_status?.localState === "loading" && embedding_status.phase === "downloading";
  const local_percent = embedding_status ? progressPercent(embedding_status) : 0;
  const local_model_name = embedding_status?.localModel || "multilingual-e5-small";
  const local_dim = embedding_status?.localDim || 384;

  const remote_provider =
    embedding_status?.source === "remote" && embedding_status.providerConfigId
      ? (configs.find((item) => item.id === embedding_status.providerConfigId) ?? null)
      : null;
  const remote_model_name =
    embedding_status?.source === "remote" && embedding_status.model
      ? embedding_status.model
      : null;
  const remote_dim =
    embedding_status?.source === "remote" && embedding_status.dim > 0
      ? embedding_status.dim
      : null;
  const remote_is_failed =
    embedding_status?.source === "remote" && embedding_status.state === "failed";

  const rebuild_info = embedding_status?.rebuild;
  const is_rebuild_running =
    is_rebuilding_embeddings || rebuild_info?.state === "running";
  const mismatched_count = embedding_status?.mismatchedMemoryCount ?? 0;
  const show_rebuild_bar =
    is_rebuild_running ||
    rebuild_info?.state === "failed" ||
    mismatched_count > 0;
  const rebuild_percent =
    rebuild_info && rebuild_info.total > 0
      ? Math.min(100, Math.round((rebuild_info.processed / rebuild_info.total) * 100))
      : 0;

  const is_waiting_models = is_configs_loading && configs.length === 0;

  return (
    <ModelSettingsLayout title="模型">
      <section className="flex flex-col gap-2">
        <GroupLabel>新会话默认模型</GroupLabel>
        <Surface className="flex flex-col gap-3 p-3.5">
          <SegmentedControl
            aria_label="新会话默认模型模式"
            options={NEW_SESSION_MODE_OPTIONS}
            value={session_pref.mode}
            onChange={handleSessionModeChange}
          />
          <ModelSelector
            configs={configs}
            selection={session_selection}
            on_selection_change={handleSessionModelChange}
            show_manage_configs={false}
            render_trigger={({ open, on_click, on_long_press }) => (
              <ModelPickerCard
                config={session_resolved.config}
                model={session_resolved.model}
                is_loading={is_waiting_models}
                aria_expanded={open}
                empty_title="尚未配置模型"
                empty_hint="可前往底部「新增来源」添加服务商"
                on_click={on_click}
                on_long_press={on_long_press}
              />
            )}
          />
        </Surface>
      </section>

      <section className="flex flex-col gap-2">
        <GroupLabel>思考摘要模型配置</GroupLabel>
        <Surface className="flex flex-col p-3.5">
          <div className="flex flex-col gap-2.5">
            <div className="flex items-center justify-between gap-2 px-0.5">
              <span className="text-[12.5px] font-medium text-fg-soft">摘要策略</span>
              <StrategyHelpButton />
            </div>
            <SegmentedControl
              aria_label="思考摘要策略"
              multiline
              options={SUMMARY_STRATEGY_OPTIONS}
              value={draft_settings.thinkingSummaryStrategy}
              onChange={handleStrategyChange}
            />
          </div>

          <Collapse open={draft_settings.thinkingSummaryStrategy !== "none"}>
            <div className="mt-3.5 flex flex-col border-t border-line pt-3.5">
              <span className="mb-2.5 px-0.5 text-[12.5px] font-medium text-fg-soft">
                摘要模型
              </span>
              <SegmentedControl
                aria_label="摘要模型来源"
                options={SUMMARY_MODEL_MODE_OPTIONS}
                value={summary_model_mode}
                onChange={handleSummaryModeChange}
              />
              <p className="mt-2 px-0.5 text-[12px] leading-relaxed text-fg-soft">
                建议使用价格实惠的模型，以减少成本开销。
              </p>
              <Collapse open={summary_model_mode === "fixed"}>
                <div className="pt-2.5">
                  <ModelSelector
                    configs={configs}
                    selection={summary_selection}
                    on_selection_change={handleSummaryModelChange}
                    show_manage_configs={false}
                    show_reasoning={false}
                    render_trigger={({ open, on_click, on_long_press }) => (
                      <ModelPickerCard
                        config={summary_resolved.config}
                        model={summary_resolved.model}
                        is_loading={is_waiting_models}
                        aria_expanded={open}
                        empty_title="尚未配置模型"
                        empty_hint="可前往底部「新增来源」添加服务商"
                        on_click={on_click}
                        on_long_press={on_long_press}
                      />
                    )}
                  />
                </div>
              </Collapse>
            </div>
          </Collapse>

          <div className="mt-3.5 flex items-center justify-between gap-3 border-t border-line pt-3.5">
            <div className="min-w-0 flex-1 px-0.5">
              <p className="text-[12.5px] font-medium text-fg">结束后常驻显示摘要行</p>
              <p className="mt-0.5 text-[12px] leading-relaxed text-fg-soft">
                开启后，回复结束仍保留本轮整体行动意图，点击可查看过程。
              </p>
            </div>
            <Switch
              checked={draft_settings.keepSummaryBarAfterRoundEnd}
              onCheckedChange={handleKeepSummaryBarChange}
              aria_label="结束后常驻显示摘要行"
            />
          </div>
        </Surface>
      </section>

      <section className="flex flex-col gap-2">
        <GroupLabel>记忆模型</GroupLabel>
        <Surface className="flex flex-col gap-3 p-3.5">
          <SegmentedControl
            aria_label="记忆模型来源"
            options={MEMORY_EMBEDDING_SOURCE_OPTIONS}
            value={memory_mode}
            onChange={handleMemoryModeChange}
          />

          {memory_mode === "local" ? (
            <button
              type="button"
              aria-haspopup="dialog"
              aria-expanded={is_local_sheet_open}
              onClick={() => setLocalSheetOpen(true)}
              className={cn(
                "flex w-full min-w-0 select-none flex-col justify-between gap-2.5 rounded-[12px] bg-fg/[0.045] p-3 text-left",
                "transition-[background-color,transform] duration-[var(--duration-quick)] ease-[var(--ease-out)]",
                "hover:bg-fg/[0.075] active:bg-fg/[0.11] fine:active:scale-[0.99] motion-reduce:transition-none",
              )}
            >
              <div className="flex w-full min-w-0 items-center gap-1.5">
                <Brain size={16} className="shrink-0 text-accent" aria-hidden="true" />
                <MarqueeText
                  text={local_model_name}
                  className="text-[14px] font-medium leading-tight text-fg"
                />
                <ChevronRight size={16} className="shrink-0 text-muted" aria-hidden="true" />
              </div>

              <div className="flex min-h-[20px] w-full flex-wrap items-center gap-1.5">
                <span className="inline-flex h-5 items-center justify-center rounded-full bg-fg/[0.07] px-1.5 text-[10.5px] font-medium leading-none tabular-nums text-fg-soft">
                  {local_dim} 维
                </span>
                <span
                  className={cn(
                    "inline-flex h-5 items-center justify-center rounded-full px-1.5 text-[10.5px] font-medium leading-none",
                    local_badge.tone === "success" && "bg-accent-soft text-accent",
                    local_badge.tone === "accent" && "bg-accent-soft text-accent",
                    local_badge.tone === "danger" && "bg-danger-soft text-danger",
                    local_badge.tone === "neutral" && "bg-fg/[0.07] text-fg-soft",
                  )}
                >
                  {local_badge.label}
                </span>
                <span className="ml-auto min-w-0 truncate text-[11.5px] text-fg-soft">
                  本地离线
                </span>
              </div>

              {local_is_downloading ? (
                <div className="h-1 w-full overflow-hidden rounded-pill bg-fg/[0.08]">
                  <div
                    className={cn(
                      "h-full rounded-pill bg-accent",
                      local_percent > 0 ? "transition-[width] duration-200" : "transition-none",
                    )}
                    style={{ width: `${local_percent}%` }}
                  />
                </div>
              ) : null}
            </button>
          ) : (
            <button
              type="button"
              aria-haspopup="dialog"
              aria-expanded={is_remote_sheet_open}
              onClick={() => setRemoteSheetOpen(true)}
              className={cn(
                "flex w-full min-w-0 select-none flex-col justify-between gap-2.5 rounded-[12px] bg-fg/[0.045] p-3 text-left",
                "transition-[background-color,transform] duration-[var(--duration-quick)] ease-[var(--ease-out)]",
                "hover:bg-fg/[0.075] active:bg-fg/[0.11] fine:active:scale-[0.99] motion-reduce:transition-none",
              )}
            >
              {remote_model_name ? (
                <>
                  <div className="flex w-full min-w-0 items-center gap-1.5">
                    <ModelBrandIcon
                      model={remote_model_name}
                      size={16}
                      className="inline-flex shrink-0 items-center justify-center"
                    />
                    <MarqueeText
                      text={remote_model_name}
                      className="text-[14px] font-medium leading-tight text-fg"
                    />
                    <ChevronRight size={16} className="shrink-0 text-muted" aria-hidden="true" />
                  </div>
                  <div className="flex min-h-[20px] w-full flex-wrap items-center gap-1.5">
                    {remote_dim ? (
                      <span className="inline-flex h-5 items-center justify-center rounded-full bg-fg/[0.07] px-1.5 text-[10.5px] font-medium leading-none tabular-nums text-fg-soft">
                        {remote_dim} 维
                      </span>
                    ) : (
                      <span className="inline-flex h-5 items-center justify-center rounded-full bg-fg/[0.07] px-1.5 text-[10.5px] font-medium leading-none text-fg-soft">
                        词嵌入
                      </span>
                    )}
                    <span
                      className={cn(
                        "inline-flex h-5 items-center justify-center rounded-full px-1.5 text-[10.5px] font-medium leading-none",
                        remote_is_failed
                          ? "bg-danger-soft text-danger"
                          : "bg-accent-soft text-accent",
                      )}
                    >
                      {remote_is_failed ? "配置异常" : "已选用"}
                    </span>
                    <span className="ml-auto min-w-0 truncate text-[11.5px] text-fg-soft">
                      {remote_provider?.name ?? embedding_status?.providerName ?? "在线服务商"}
                    </span>
                  </div>
                  {remote_is_failed && embedding_status?.error ? (
                    <p className="text-[12px] leading-relaxed text-danger">
                      {embedding_status.error}
                    </p>
                  ) : null}
                </>
              ) : (
                <div className="flex w-full items-center justify-between gap-2 py-1">
                  <span className="flex min-w-0 flex-col gap-0.5">
                    <span className="truncate text-[14px] font-medium text-fg">
                      选择在线词嵌入模型
                    </span>
                    <span className="truncate text-[12px] text-muted">
                      {configs.length === 0
                        ? "请先前往底部「新增来源」添加服务商"
                        : "从已配置服务商中选择 /embeddings 模型"}
                    </span>
                  </span>
                  <ChevronRight size={16} className="shrink-0 text-muted" aria-hidden="true" />
                </div>
              )}
            </button>
          )}

          <Collapse open={show_rebuild_bar}>
            <div className="flex flex-col gap-2 border-t border-line pt-3">
              {is_rebuild_running ? (
                <>
                  <div className="flex items-center justify-between gap-2 text-[12.5px] text-fg">
                    <span className="inline-flex items-center gap-1.5">
                      <Loader2 size={13} className="animate-spin text-accent" />
                      正在重建记忆向量
                    </span>
                    <span className="tabular-nums text-fg-soft">
                      {rebuild_info?.processed ?? 0}/{rebuild_info?.total ?? mismatched_count}
                    </span>
                  </div>
                  <div className="h-1.5 w-full overflow-hidden rounded-pill bg-fg/[0.08]">
                    <div
                      className="h-full rounded-pill bg-accent transition-[width] duration-200"
                      style={{ width: `${rebuild_percent}%` }}
                    />
                  </div>
                </>
              ) : rebuild_info?.state === "failed" ? (
                <div className="flex items-center justify-between gap-3">
                  <p className="min-w-0 flex-1 text-[12px] leading-relaxed text-danger">
                    {rebuild_info.error ?? "重建记忆向量失败"}
                  </p>
                  <Button
                    size="sm"
                    variant="secondary"
                    onClick={() => void rebuildEmbeddings(false)}
                  >
                    重试重建
                  </Button>
                </div>
              ) : (
                <div className="flex items-center justify-between gap-3">
                  <p className="min-w-0 flex-1 text-[12px] leading-relaxed text-fg-soft">
                    有 <span className="font-medium tabular-nums text-fg">{mismatched_count}</span> 条既有记忆由其他模型生成，重建向量后可参与当前模型的语义检索。
                  </p>
                  <Button
                    size="sm"
                    variant="secondary"
                    className="shrink-0"
                    onClick={() => void rebuildEmbeddings(false)}
                  >
                    <RefreshCw size={13} />
                    重建向量
                  </Button>
                </div>
              )}
            </div>
          </Collapse>
        </Surface>
      </section>

      <LocalEmbeddingSheet
        open={is_local_sheet_open}
        onOpenChange={setLocalSheetOpen}
        status={embedding_status}
      />

      <RemoteEmbeddingPickerSheet
        open={is_remote_sheet_open}
        onOpenChange={(next_open) => {
          setRemoteSheetOpen(next_open);
          if (!next_open && saved_memory_source !== "remote") {
            setWantsRemoteMemory(false);
          }
        }}
        configs={configs}
        current_config_id={embedding_status?.providerConfigId ?? null}
        current_model={embedding_status?.source === "remote" ? embedding_status.model : null}
        on_saved={() => setWantsRemoteMemory(false)}
      />
    </ModelSettingsLayout>
  );
}

/** 页签 2：来源渠道（按预设服务商、自定义与本地内置分组，点击卡片进入编辑或管理）。 */
export function ModelProvidersPage() {
  const navigate = useNavigate();
  const pushToast = useAppStore((state) => state.pushToast);
  const configs = useModelConfigStore((state) => state.configs);
  const is_loading = useModelConfigStore((state) => state.is_loading);
  const last_error = useModelConfigStore((state) => state.last_error);
  const test_results = useModelConfigStore((state) => state.test_results);
  const refresh = useModelConfigStore((state) => state.refresh);
  const remove = useModelConfigStore((state) => state.remove);
  const setDefault = useModelConfigStore((state) => state.setDefault);
  const test = useModelConfigStore((state) => state.test);

  const embedding_status = useMemoryEmbeddingStore((state) => state.status);
  const refreshEmbedding = useMemoryEmbeddingStore((state) => state.refresh);
  const loadLocalEmbedding = useMemoryEmbeddingStore((state) => state.loadLocal);
  const importLocalEmbedding = useMemoryEmbeddingStore((state) => state.importLocal);
  const is_triggering_local = useMemoryEmbeddingStore((state) => state.is_triggering_local);
  const is_importing_local = useMemoryEmbeddingStore((state) => state.is_importing_local);

  const [deleting, setDeleting] = useState<ModelConfigView | null>(null);
  const [is_deleting, setIsDeleting] = useState(false);
  const [testing_config_id, setTestingConfigId] = useState<string | null>(null);
  const [is_local_sheet_open, setLocalSheetOpen] = useState(false);

  useEffect(() => {
    void refresh();
    void refreshEmbedding();
  }, [refresh, refreshEmbedding]);

  useEffect(() => {
    if (
      embedding_status?.localState !== "loading" ||
      embedding_status.phase !== "downloading"
    ) {
      return;
    }
    const timer = window.setInterval(() => void refreshEmbedding(), 1200);
    return () => window.clearInterval(timer);
  }, [embedding_status?.localState, embedding_status?.phase, refreshEmbedding]);

  async function handleDeleteConfig(): Promise<void> {
    if (!deleting || is_deleting) {
      return;
    }
    setIsDeleting(true);
    try {
      await remove(deleting.id);
      pushToast(`已删除来源「${deleting.name}」`);
      setDeleting(null);
    } finally {
      setIsDeleting(false);
    }
  }

  async function handleTestConfig(config: ModelConfigView): Promise<void> {
    if (testing_config_id) {
      return;
    }
    setTestingConfigId(config.id);
    try {
      const result = await test(config.id);
      if (result) {
        pushToast(
          result.ok
            ? `「${config.name}」可连通（${result.latencyMs}ms）`
            : `「${config.name}」不可连通：${result.message}`,
          result.ok ? "info" : "error",
        );
      }
    } finally {
      setTestingConfigId(null);
    }
  }

  async function handleSetDefault(config: ModelConfigView): Promise<void> {
    if (await setDefault(config.id)) {
      pushToast(`已将「${config.name}」设为默认`);
    }
  }

  const preset_configs = configs.filter((config) => isPresetProviderConfig(config));
  const custom_configs = configs.filter((config) => !isPresetProviderConfig(config));
  const local_badge = describeLocalEmbeddingBadge(embedding_status);
  const local_is_busy =
    embedding_status?.localState === "loading" || is_triggering_local || is_importing_local;
  const local_status_class =
    local_badge.tone === "success"
      ? "text-success"
      : local_badge.tone === "danger"
        ? "text-danger"
        : local_badge.tone === "accent"
          ? "text-accent"
          : "text-fg-soft";
  const local_action_label =
    embedding_status?.localState === "ready"
      ? "重新加载"
      : embedding_status?.localState === "failed"
        ? "重试加载"
        : embedding_status?.cacheReady
          ? "加载模型"
          : "下载并加载";

  function renderLocalEmbeddingSourceCard() {
    return (
      <section className="flex flex-col gap-2">
        <GroupLabel>本地内置</GroupLabel>
        <Surface className="flex items-center gap-1 overflow-hidden pr-1.5">
          <button
            type="button"
            onClick={() => setLocalSheetOpen(true)}
            className="flex min-w-0 flex-1 items-center gap-3 px-4 py-3 text-left transition-colors hover:bg-hover"
          >
            <span className="inline-flex size-6 shrink-0 items-center justify-center rounded-[7px] bg-accent-soft text-accent">
              <Brain size={15} />
            </span>
            <span className="flex min-w-0 flex-1 flex-col gap-0.5">
              <span className="flex min-w-0 items-center gap-1.5">
                <span className="truncate text-[15px] font-medium text-fg">本地向量引擎</span>
                <span className="shrink-0 rounded-pill bg-fg/[0.06] px-1.5 py-0.5 text-[10.5px] font-medium leading-none text-fg-soft">
                  词嵌入
                </span>
                {embedding_status?.source === "local" ? (
                  <span className="shrink-0 rounded-pill bg-accent-soft px-1.5 py-0.5 text-[10.5px] font-medium leading-none text-accent">
                    当前使用
                  </span>
                ) : null}
              </span>
              <span className="flex flex-wrap items-center gap-x-2.5 gap-y-0.5 text-[12px] text-fg-soft">
                <span className="tabular-nums">1 个模型</span>
                <span className={cn("font-medium", local_status_class)}>{local_badge.label}</span>
              </span>
            </span>
          </button>

          <Menu>
            <MenuTrigger
              aria-label="本地向量引擎 更多操作"
              className="inline-flex size-9 touch:size-11 shrink-0 items-center justify-center rounded-full text-fg-soft transition-colors hover:bg-hover hover:text-fg"
            >
              <Ellipsis size={17} />
            </MenuTrigger>
            <MenuContent align="end">
              <MenuItem onSelect={() => setLocalSheetOpen(true)}>
                <SlidersHorizontal size={15} />
                管理模型
              </MenuItem>
              <MenuItem
                disabled={local_is_busy}
                onSelect={() => void loadLocalEmbedding()}
              >
                <Download size={15} />
                {local_action_label}
              </MenuItem>
              <MenuItem
                disabled={local_is_busy}
                onSelect={() => void importLocalEmbedding("zip")}
              >
                <FolderArchive size={15} />
                从 zip 导入
              </MenuItem>
              <MenuItem
                disabled={local_is_busy}
                onSelect={() => void importLocalEmbedding("folder")}
              >
                <FolderOpen size={15} />
                从文件夹导入
              </MenuItem>
            </MenuContent>
          </Menu>
        </Surface>
      </section>
    );
  }

  function renderProviderCard(config: ModelConfigView) {
    const result = test_results[config.id];
    const is_testing = testing_config_id === config.id;
    let status_text = "未检测";
    let status_class = "text-fg-soft";
    if (is_testing) {
      status_text = "检测中…";
      status_class = "text-fg-soft";
    } else if (!config.hasApiKey) {
      status_text = "不可连通";
      status_class = "text-danger";
    } else if (result) {
      status_text = result.ok ? "可连通" : "不可连通";
      status_class = result.ok ? "text-success" : "text-danger";
    }

    return (
      <Surface key={config.id} className="flex items-center gap-1 overflow-hidden pr-1.5">
        <button
          type="button"
          onClick={() => navigate(`/settings/model/providers/${config.id}`)}
          className="flex min-w-0 flex-1 items-center gap-3 px-4 py-3 text-left transition-colors hover:bg-hover"
        >
          <ProviderBrandIcon
            config={config}
            size={24}
            className="inline-flex shrink-0 items-center justify-center"
          />
          <span className="flex min-w-0 flex-1 flex-col gap-0.5">
            <span className="flex min-w-0 items-center gap-1.5">
              <span className="truncate text-[15px] font-medium text-fg">{config.name}</span>
              {config.isDefault ? (
                <span className="shrink-0 rounded-pill bg-accent-soft px-1.5 py-0.5 text-[10.5px] font-medium leading-none text-accent">
                  默认
                </span>
              ) : null}
            </span>
            <span className="flex flex-wrap items-center gap-x-2.5 gap-y-0.5 text-[12px] text-fg-soft">
              <span className="tabular-nums">{config.models.length} 个模型</span>
              <span className={cn("font-medium", status_class)}>{status_text}</span>
            </span>
          </span>
        </button>

        <Menu>
          <MenuTrigger
            aria-label={`${config.name} 更多操作`}
            className="inline-flex size-9 touch:size-11 shrink-0 items-center justify-center rounded-full text-fg-soft transition-colors hover:bg-hover hover:text-fg"
          >
            <Ellipsis size={17} />
          </MenuTrigger>
          <MenuContent align="end">
            <MenuItem onSelect={() => navigate(`/settings/model/providers/${config.id}`)}>
              <Pencil size={15} />
              编辑
            </MenuItem>
            <MenuItem
              disabled={is_testing}
              onSelect={() => void handleTestConfig(config)}
            >
              <Plug size={15} />
              测试连通性
            </MenuItem>
            {!config.isDefault ? (
              <MenuItem onSelect={() => void handleSetDefault(config)}>
                <Star size={15} />
                设为默认
              </MenuItem>
            ) : null}
            <MenuItem tone="danger" onSelect={() => setDeleting(config)}>
              <Trash2 size={15} />
              删除
            </MenuItem>
          </MenuContent>
        </Menu>
      </Surface>
    );
  }

  return (
    <ModelSettingsLayout title="来源渠道">
      {is_loading && configs.length === 0 ? (
        <p className="py-10 text-center text-[13px] text-fg-soft">正在加载来源渠道…</p>
      ) : last_error && configs.length === 0 ? (
        <div className="flex flex-col items-start gap-2 rounded-card bg-danger-soft px-4 py-3">
          <p className="text-[13px] text-danger">{last_error}</p>
          <Button size="sm" variant="secondary" onClick={() => void refresh()}>
            重试
          </Button>
        </div>
      ) : configs.length === 0 ? (
        <EmptyState
          icon={<Cpu size={22} />}
          title="还没有服务商配置"
          description="添加一套 OpenAI 兼容服务后即可开始对话，API Key 会安全存入系统钥匙串。"
          action={
            <Button variant="primary" onClick={() => navigate("/settings/model/add")}>
              <PlusCircle size={15} />
              新增来源
            </Button>
          }
        />
      ) : (
        <>
          {preset_configs.length > 0 ? (
            <section className="flex flex-col gap-2">
              <GroupLabel>预设服务商</GroupLabel>
              <div className="flex flex-col gap-2">
                {preset_configs.map((config) => renderProviderCard(config))}
              </div>
            </section>
          ) : null}

          {custom_configs.length > 0 ? (
            <section className="flex flex-col gap-2">
              <GroupLabel>自定义</GroupLabel>
              <div className="flex flex-col gap-2">
                {custom_configs.map((config) => renderProviderCard(config))}
              </div>
            </section>
          ) : null}
        </>
      )}

      {renderLocalEmbeddingSourceCard()}

      <LocalEmbeddingSheet
        open={is_local_sheet_open}
        onOpenChange={setLocalSheetOpen}
        status={embedding_status}
      />

      <Alert
        open={deleting !== null}
        onOpenChange={(open) => !open && !is_deleting && setDeleting(null)}
        title="删除模型配置"
        description={`「${deleting?.name ?? ""}」的 API Key 会同时从系统钥匙串中删除。`}
        actions={[
          {
            label: "取消",
            variant: "cancel",
            disabled: is_deleting,
            onClick: () => setDeleting(null),
          },
          {
            label: is_deleting ? "删除中…" : "删除",
            variant: "destructive",
            disabled: is_deleting,
            onClick: () => void handleDeleteConfig(),
          },
        ]}
      />
    </ModelSettingsLayout>
  );
}

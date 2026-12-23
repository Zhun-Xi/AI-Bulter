import { useEffect, useState } from "react";
import { Check } from "lucide-react";
import type { ChatProcessSettings } from "@/types/domain";
import { cn } from "@/shared/lib/cn";
import { useTheme } from "@/theme/theme_provider";
import { THEMES, type ThemeId } from "@/theme/themes";
import { useAppStore } from "@/stores/app_store";
import { useChatStore } from "@/stores/chat_store";
import { useModelConfigStore } from "@/stores/model_config_store";
import { Button } from "@/ui/primitives/button";
import { TextInput } from "@/ui/primitives/input";
import { SelectDropdown } from "@/ui/primitives/select";
import { GroupCard, GroupLabel } from "@/ui/primitives/surface";
import { Switch } from "@/ui/primitives/switch";
import { SettingsDetailLayout } from "./settings_page";

const FOLLOW_CHAT_MODEL = "__follow__";

/** 外观与聊天过程展示设置。 */
export function AppearancePage() {
  const { theme, setTheme } = useTheme();
  const pushToast = useAppStore((state) => state.pushToast);
  const process_settings = useChatStore((state) => state.process_settings);
  const refreshProcessSettings = useChatStore((state) => state.refreshProcessSettings);
  const updateProcessSettings = useChatStore((state) => state.updateProcessSettings);
  const configs = useModelConfigStore((state) => state.configs);
  const refreshConfigs = useModelConfigStore((state) => state.refresh);

  const [draft, setDraft] = useState<ChatProcessSettings>(process_settings);
  const [is_saving, setSaving] = useState(false);

  useEffect(() => {
    void refreshProcessSettings();
    if (configs.length === 0) {
      void refreshConfigs();
    }
  }, [refreshProcessSettings, configs.length, refreshConfigs]);

  useEffect(() => {
    setDraft(process_settings);
  }, [process_settings]);

  const model_options = [
    { value: FOLLOW_CHAT_MODEL, label: "跟随当前对话模型" },
    ...configs.flatMap((config) =>
      config.models.map((model_id) => ({
        value: `${config.id}::${model_id}`,
        label: `${config.name} · ${model_id}`,
      })),
    ),
  ];

  const selected_summary_model =
    draft.summaryModelConfigId && draft.summaryModel
      ? `${draft.summaryModelConfigId}::${draft.summaryModel}`
      : FOLLOW_CHAT_MODEL;

  async function handleSaveProcessSettings(): Promise<void> {
    if (is_saving) {
      return;
    }
    setSaving(true);
    const ok = await updateProcessSettings(draft);
    setSaving(false);
    if (ok) {
      pushToast("已保存过程展示与摘要配置");
    }
  }

  return (
    <SettingsDetailLayout title="外观" description="切换主题配色，并配置聊天过程摘要与思考摘要参数。">
      <section className="flex flex-col gap-2">
        <GroupLabel>主题</GroupLabel>
        <GroupCard className="p-3">
          <div className="grid grid-cols-3 gap-2">
            {THEMES.map((item) => (
              <ThemeCard
                key={item.id}
                id={item.id}
                label={item.label}
                description={item.description}
                preview={item.preview}
                is_selected={theme === item.id}
                on_select={() => setTheme(item.id)}
              />
            ))}
          </div>
        </GroupCard>
      </section>

      <section className="flex flex-col gap-2">
        <GroupLabel>过程展示与思考摘要</GroupLabel>
        <GroupCard className="flex flex-col gap-4 px-4 py-3.5">
          <div className="flex flex-col gap-1.5">
            <label className="text-[13px] font-medium text-fg">思考摘要模型</label>
            <SelectDropdown
              aria_label="思考摘要模型"
              value={selected_summary_model}
              options={model_options}
              onChange={(value: string) => {
                if (value === FOLLOW_CHAT_MODEL) {
                  setDraft((prev) => ({
                    ...prev,
                    summaryModelConfigId: null,
                    summaryModel: null,
                  }));
                  return;
                }
                const sep = value.indexOf("::");
                if (sep > 0) {
                  setDraft((prev) => ({
                    ...prev,
                    summaryModelConfigId: value.slice(0, sep),
                    summaryModel: value.slice(sep + 2),
                  }));
                }
              }}
            />
            <p className="text-[12px] text-muted">
              用于异步提炼 AI 思考过程的一句话进度摘要；未单独指定时沿用当前对话模型。
            </p>
          </div>

          <div className="grid grid-cols-1 gap-3 sm:grid-cols-3">
            <label className="flex flex-col gap-1">
              <span className="text-[12.5px] font-medium text-fg">思考摘要间隔（秒）</span>
              <TextInput
                type="number"
                min={2}
                max={60}
                value={String(Math.round(draft.thinkingSummaryIntervalMs / 1000))}
                onChange={(event) => {
                  const sec = Number(event.target.value);
                  if (Number.isFinite(sec)) {
                    setDraft((prev) => ({
                      ...prev,
                      thinkingSummaryIntervalMs: Math.round(sec * 1000),
                    }));
                  }
                }}
              />
            </label>
            <label className="flex flex-col gap-1">
              <span className="text-[12.5px] font-medium text-fg">思考采样窗口（秒）</span>
              <TextInput
                type="number"
                min={1}
                max={60}
                value={String(Math.round(draft.thinkingSummaryWindowMs / 1000))}
                onChange={(event) => {
                  const sec = Number(event.target.value);
                  if (Number.isFinite(sec)) {
                    setDraft((prev) => ({
                      ...prev,
                      thinkingSummaryWindowMs: Math.round(sec * 1000),
                    }));
                  }
                }}
              />
            </label>
            <label className="flex flex-col gap-1">
              <span className="text-[12.5px] font-medium text-fg">切换动画最长周期（毫秒）</span>
              <TextInput
                type="number"
                min={0}
                max={300}
                step={50}
                value={String(draft.minSummaryShowMs)}
                onChange={(event) => {
                  const ms = Number(event.target.value);
                  if (Number.isFinite(ms)) {
                    setDraft((prev) => ({
                      ...prev,
                      minSummaryShowMs: Math.min(300, Math.max(0, Math.round(ms))),
                    }));
                  }
                }}
              />
            </label>
          </div>

          <div className="flex items-center justify-between gap-3 pt-1">
            <div className="min-w-0 flex-1">
              <p className="text-[13.5px] font-medium text-fg">结束后常驻显示摘要行</p>
              <p className="text-[12px] text-muted">
                开启后，回复结束仍保留本轮整体行动意图，点击可查看过程。
              </p>
            </div>
            <Switch
              checked={draft.keepSummaryBarAfterRoundEnd}
              onCheckedChange={(checked) =>
                setDraft((prev) => ({ ...prev, keepSummaryBarAfterRoundEnd: checked }))
              }
              aria_label="结束后常驻显示摘要行"
            />
          </div>

          <div
            className={cn(
              "flex items-center justify-between gap-3 pt-1",
              draft.keepSummaryBarAfterRoundEnd && "opacity-50",
            )}
          >
            <div className="min-w-0 flex-1">
              <p className="text-[13.5px] font-medium text-fg">
                未常驻时立即隐藏摘要行
              </p>
              <p className="text-[12px] text-muted">
                仅在未开启「结束后常驻显示摘要行」时生效；关闭后若最后一条仍在切换周期内，会先播完动画再隐藏并归档。
              </p>
            </div>
            <Switch
              checked={draft.hideSummaryImmediatelyOnRoundEnd}
              disabled={draft.keepSummaryBarAfterRoundEnd}
              onCheckedChange={(checked) =>
                setDraft((prev) => ({ ...prev, hideSummaryImmediatelyOnRoundEnd: checked }))
              }
              aria_label="未常驻时立即隐藏摘要行"
            />
          </div>

          <div className="flex justify-end border-t border-line pt-3">
            <Button
              variant="primary"
              size="sm"
              disabled={is_saving}
              onClick={() => void handleSaveProcessSettings()}
            >
              {is_saving ? "保存中…" : "保存配置"}
            </Button>
          </div>
        </GroupCard>
      </section>

      <section className="flex flex-col gap-2">
        <GroupLabel>说明</GroupLabel>
        <GroupCard className="px-4 py-3">
          <p className="text-[13px] leading-relaxed text-fg-soft">
            切换主题与动态行为摘要均支持系统的「减少动态效果」设置：开启后自动关闭高光扫过与位移模糊过渡。
          </p>
        </GroupCard>
      </section>
    </SettingsDetailLayout>
  );
}

function ThemeCard({
  id,
  label,
  description,
  preview,
  is_selected,
  on_select,
}: {
  id: ThemeId;
  label: string;
  description: string;
  preview: [string, string, string];
  is_selected: boolean;
  on_select: () => void;
}) {
  return (
    <button
      type="button"
      role="radio"
      aria-checked={is_selected}
      aria-label={label}
      onClick={on_select}
      className={cn(
        "flex flex-col gap-2 rounded-control p-1.5 text-left transition-colors",
        is_selected ? "bg-accent-soft" : "hover:bg-hover",
      )}
    >
      <span
        className={cn(
          "relative block aspect-[9/16] w-full overflow-hidden rounded-[10px]",
          is_selected && "ring-2 ring-accent",
        )}
        style={{
          background: `linear-gradient(180deg, ${preview[0]} 0%, ${preview[1]} 46%, ${preview[2]} 100%)`,
        }}
      >
        {/* 缩略图里画两条白卡片，暗示真实界面的观感。 */}
        <span className="absolute inset-x-2 top-3 h-3 rounded-pill bg-white/85" />
        <span className="absolute inset-x-2 top-8 h-8 rounded-[8px] bg-white/85" />
        <span className="absolute inset-x-2 bottom-2 h-4 rounded-pill bg-white/90" />
        {is_selected ? (
          <span className="absolute right-1.5 top-1.5 flex size-4 items-center justify-center rounded-full bg-accent text-accent-fg">
            <Check size={11} />
          </span>
        ) : null}
      </span>
      <span className="px-0.5">
        <span className="block truncate text-[13.5px] font-medium text-fg">{label}</span>
        <span className="block truncate text-[11.5px] text-muted">{description}</span>
      </span>
      <span className="sr-only">{id}</span>
    </button>
  );
}

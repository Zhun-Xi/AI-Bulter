import { useEffect, useState } from "react";
import { AudioLines, Eye, FileText, Plus, Trash2, Video } from "lucide-react";
import type {
  ModelInputType,
  ModelReasoningDialect,
  ModelSetting,
} from "@/types/domain";
import { cn } from "@/shared/lib/cn";
import {
  findReasoningLevelLabel,
  MIN_CONTEXT_WINDOW,
  MODEL_REASONING_LEVEL_OPTIONS,
  normalizeModelSetting,
} from "@/shared/lib/model_setting";
import { REASONING_DIALECT_OPTIONS } from "@/shared/lib/model_reasoning_options";
import { Button } from "@/ui/primitives/button";
import { Collapse } from "@/ui/primitives/collapse";
import { Field, TextInput } from "@/ui/primitives/input";
import { SelectDropdown } from "@/ui/primitives/select";
import { Sheet } from "@/ui/primitives/sheet";
import { Switch } from "@/ui/primitives/switch";

const MODALITY_TOGGLES: {
  value: Exclude<ModelInputType, "text">;
  label: string;
  icon: typeof Eye;
}[] = [
  { value: "image", label: "视觉", icon: Eye },
  { value: "video", label: "视频", icon: Video },
  { value: "audio", label: "语音", icon: AudioLines },
  { value: "pdf", label: "PDF", icon: FileText },
];

export interface ModelConfigDrawerProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  /** 编辑时为原模型 ID；新增自定义模型时为空串。 */
  model_id: string;
  existing_setting: ModelSetting | undefined;
  existing_models: string[];
  on_save: (
    previous_id: string,
    next_id: string,
    setting: ModelSetting,
  ) => void | boolean | Promise<void | boolean>;
  on_remove?: (model_id: string) => void | boolean | Promise<void | boolean>;
  is_saving?: boolean;
}

/**
 * 供应商编辑页的模型配置抽屉：
 * 右上角保留「保存」按钮；支持编辑 model id、上下文窗口、最大输出 Token、
 * 视觉/视频/语音支持、思考开关及推理字段/档位配置。
 */
export function ModelConfigDrawer({
  open,
  onOpenChange,
  model_id,
  existing_setting,
  existing_models,
  on_save,
  on_remove,
  is_saving = false,
}: ModelConfigDrawerProps) {
  const is_edit = model_id !== "";
  const [draft_id, setDraftId] = useState(model_id);
  const [setting, setSetting] = useState<ModelSetting>(() =>
    normalizeModelSetting(existing_setting),
  );
  const [custom_level, setCustomLevel] = useState("");
  const [is_custom_level_open, setCustomLevelOpen] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (!open) {
      return;
    }
    setDraftId(model_id);
    setSetting(normalizeModelSetting(existing_setting));
    setCustomLevel("");
    setCustomLevelOpen(false);
    setError(null);
  }, [open, model_id, existing_setting]);

  function toggleInputType(value: Exclude<ModelInputType, "text">): void {
    setSetting((previous) => {
      const base = previous.inputTypes.includes("text")
        ? previous.inputTypes
        : (["text", ...previous.inputTypes] as ModelInputType[]);
      const has = base.includes(value);
      return {
        ...previous,
        inputTypes: has ? base.filter((item) => item !== value) : [...base, value],
      };
    });
  }

  function toggleLevel(level: string): void {
    setSetting((previous) => {
      const has = previous.reasoningLevels.includes(level);
      return {
        ...previous,
        reasoningLevels: has
          ? previous.reasoningLevels.filter((item) => item !== level)
          : [...previous.reasoningLevels, level],
      };
    });
  }

  function commitCustomLevel(): void {
    const level = custom_level.trim();
    if (!level) {
      setCustomLevelOpen(false);
      return;
    }
    setSetting((previous) =>
      previous.reasoningLevels.includes(level)
        ? previous
        : { ...previous, reasoningLevels: [...previous.reasoningLevels, level] },
    );
    setCustomLevel("");
    setCustomLevelOpen(false);
  }

  async function handleSave(): Promise<void> {
    if (is_saving) {
      return;
    }
    const trimmed_id = draft_id.trim();
    if (!trimmed_id) {
      setError("请填写模型 ID");
      return;
    }
    const renamed = is_edit && trimmed_id !== model_id;
    if ((!is_edit || renamed) && existing_models.includes(trimmed_id)) {
      setError(`模型 ${trimmed_id} 已存在`);
      return;
    }
    if (
      setting.contextWindow !== null &&
      (!Number.isInteger(setting.contextWindow) || setting.contextWindow < MIN_CONTEXT_WINDOW)
    ) {
      setError(`max_token（上下文窗口）需为不小于 ${MIN_CONTEXT_WINDOW} 的整数`);
      return;
    }
    if (
      setting.maxOutputTokens !== null &&
      (!Number.isInteger(setting.maxOutputTokens) || setting.maxOutputTokens <= 0)
    ) {
      setError("max_output_token 需为正整数");
      return;
    }
    const next_setting: ModelSetting = {
      ...setting,
      inputTypes: setting.inputTypes.includes("text")
        ? setting.inputTypes
        : (["text", ...setting.inputTypes] as ModelInputType[]),
      reasoningEffort: setting.supportsReasoning ? setting.reasoningEffort : null,
    };
    setError(null);
    const result = await on_save(model_id, trimmed_id, next_setting);
    if (result !== false) {
      onOpenChange(false);
    }
  }

  const all_levels = Array.from(
    new Set([...MODEL_REASONING_LEVEL_OPTIONS, ...setting.reasoningLevels]),
  );
  const dialect_hint =
    REASONING_DIALECT_OPTIONS.find((option) => option.value === setting.reasoningDialect)?.hint ??
    "";

  return (
    <Sheet
      open={open}
      onOpenChange={onOpenChange}
      title={is_edit ? "配置模型" : "新增模型"}
      desktop_width_class="max-w-[520px]"
      header_actions={
        <Button size="sm" variant="primary" disabled={is_saving} onClick={() => void handleSave()}>
          {is_saving ? "保存中…" : "保存"}
        </Button>
      }
    >
      <div className="min-h-0 flex-1 overflow-y-auto overscroll-contain px-4 pb-[calc(var(--safe-bottom)+18px)] pt-2">
        <div className="flex flex-col gap-4">
          {error ? (
            <p className="rounded-[11px] bg-danger-soft px-3 py-2 text-[12.5px] text-danger">
              {error}
            </p>
          ) : null}

          <Field label="Model ID">
            <TextInput
              variant="filled"
              value={draft_id}
              className="font-mono"
              placeholder="例如 gpt-4o-mini"
              onChange={(event) => {
                setDraftId(event.target.value);
                if (error) setError(null);
              }}
            />
          </Field>

          <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
            <Field label="max_token（上下文窗口）">
              <TextInput
                variant="filled"
                inputMode="numeric"
                value={setting.contextWindow ?? ""}
                placeholder="留空继承供应商默认"
                onChange={(event) => {
                  const raw = event.target.value.trim();
                  setSetting((previous) => ({
                    ...previous,
                    contextWindow: raw === "" ? null : Number(raw),
                  }));
                }}
              />
            </Field>
            <Field label="max_output_token">
              <TextInput
                variant="filled"
                inputMode="numeric"
                value={setting.maxOutputTokens ?? ""}
                placeholder="留空用服务端默认"
                onChange={(event) => {
                  const raw = event.target.value.trim();
                  setSetting((previous) => ({
                    ...previous,
                    maxOutputTokens: raw === "" ? null : Number(raw),
                  }));
                }}
              />
            </Field>
          </div>

          <Field label="多模态支持">
            <div className="flex flex-wrap gap-2">
              {MODALITY_TOGGLES.map((item) => {
                const is_selected = setting.inputTypes.includes(item.value);
                const Icon = item.icon;
                return (
                  <button
                    key={item.value}
                    type="button"
                    aria-pressed={is_selected}
                    onClick={() => toggleInputType(item.value)}
                    className={cn(
                      "inline-flex min-h-9 touch:min-h-11 items-center gap-1.5 rounded-full px-3.5 py-1.5 text-[13px] font-medium",
                      "transition-colors duration-[var(--duration-quick)]",
                      is_selected
                        ? "bg-accent text-accent-fg"
                        : "bg-fg/[0.05] text-fg-soft hover:bg-fg/[0.085] hover:text-fg",
                    )}
                  >
                    <Icon size={14} aria-hidden="true" />
                    <span>{item.label}</span>
                  </button>
                );
              })}
            </div>
          </Field>

          <div className="flex flex-col gap-3 rounded-[14px] bg-fg/[0.035] p-3.5">
            <div className="flex items-center justify-between gap-3">
              <div className="min-w-0 flex-1">
                <p className="text-[14px] font-medium text-fg">支持思考</p>
                <p className="mt-0.5 text-[12px] text-fg-soft">
                  开启后可配置推理参数格式、字段名与支持档位。
                </p>
              </div>
              <Switch
                aria_label="支持思考"
                checked={setting.supportsReasoning}
                onCheckedChange={(checked) =>
                  setSetting((previous) => ({
                    ...previous,
                    supportsReasoning: checked,
                    reasoningEffort: checked ? previous.reasoningEffort : null,
                  }))
                }
              />
            </div>

            <Collapse open={setting.supportsReasoning}>
              <div className="flex flex-col gap-3.5 border-t border-line pt-3.5">
                <Field label="推理参数格式" hint={dialect_hint}>
                  <SelectDropdown
                    variant="filled"
                    aria_label="推理参数格式"
                    value={setting.reasoningDialect}
                    options={REASONING_DIALECT_OPTIONS}
                    onChange={(value) =>
                      setSetting((previous) => ({
                        ...previous,
                        reasoningDialect: value as ModelReasoningDialect,
                      }))
                    }
                  />
                </Field>

                <Field label="推理字段名" hint="留空时按上面的参数格式自动映射。">
                  <TextInput
                    variant="filled"
                    className="font-mono"
                    value={setting.reasoningParamName ?? ""}
                    placeholder="reasoning_effort"
                    onChange={(event) =>
                      setSetting((previous) => ({
                        ...previous,
                        reasoningParamName: event.target.value.trim() || null,
                      }))
                    }
                  />
                </Field>

                <Field label="思考支持档位">
                  <div className="flex flex-wrap items-center gap-1.5">
                    {all_levels.map((level) => {
                      const is_selected = setting.reasoningLevels.includes(level);
                      const is_builtin = MODEL_REASONING_LEVEL_OPTIONS.includes(level);
                      return (
                        <button
                          key={level}
                          type="button"
                          aria-pressed={is_selected}
                          onClick={() => toggleLevel(level)}
                          className={cn(
                            "inline-flex min-h-8 touch:min-h-10 items-center rounded-full px-3 py-1 text-[12.5px] font-medium transition-colors",
                            is_selected
                              ? "bg-accent text-accent-fg"
                              : "bg-surface text-fg-soft hover:text-fg",
                            !is_builtin && "font-mono",
                          )}
                        >
                          {findReasoningLevelLabel(level)}
                        </button>
                      );
                    })}
                    {is_custom_level_open ? (
                      <input
                        type="text"
                        aria-label="自定义思考档位"
                        placeholder="如 minimal"
                        value={custom_level}
                        autoFocus
                        onChange={(event) => setCustomLevel(event.target.value)}
                        onKeyDown={(event) => {
                          if (event.key === "Enter") {
                            event.preventDefault();
                            commitCustomLevel();
                          } else if (event.key === "Escape") {
                            event.preventDefault();
                            event.stopPropagation();
                            setCustomLevelOpen(false);
                          }
                        }}
                        onBlur={commitCustomLevel}
                        className="h-8 w-28 rounded-full border border-line-strong bg-surface px-3 font-mono text-[12.5px] text-fg focus:border-accent focus:outline-none"
                      />
                    ) : (
                      <button
                        type="button"
                        aria-label="添加自定义思考档位"
                        onClick={() => setCustomLevelOpen(true)}
                        className="inline-flex size-8 touch:size-10 items-center justify-center rounded-full border border-dashed border-line-strong text-fg-soft transition-colors hover:border-accent hover:text-accent"
                      >
                        <Plus size={14} />
                      </button>
                    )}
                  </div>
                </Field>
              </div>
            </Collapse>
          </div>

          {is_edit && on_remove ? (
            <Button
              variant="danger"
              disabled={is_saving}
              className="mt-1 self-start"
              onClick={() => {
                void (async () => {
                  const result = await on_remove(model_id);
                  if (result !== false) {
                    onOpenChange(false);
                  }
                })();
              }}
            >
              <Trash2 size={14} />
              移除模型
            </Button>
          ) : null}
        </div>
      </div>
    </Sheet>
  );
}

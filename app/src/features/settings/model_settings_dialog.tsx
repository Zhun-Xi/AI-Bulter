import { useEffect, useRef, useState } from "react";
import { Check, ChevronDown, Plus, Trash2 } from "lucide-react";
import type {
  ModelCapability,
  ModelConfigView,
  ModelInputType,
  ModelReasoningDialect,
  ModelSetting,
} from "@/types/domain";
import {
  listModelInfos,
  resolveModelMetadata,
  toGatewayMetadata,
  type ModelInfo,
  type ModelMetadataSource,
  type ResolvedModelMetadata,
} from "@/api/model_config_api";
import { inferModelDefaults } from "@/api/model_config_api";
import { cn } from "@/shared/lib/cn";
import {
  createDefaultModelSetting,
  findReasoningLevelLabel,
  MIN_CONTEXT_WINDOW,
  MODEL_CAPABILITY_OPTIONS,
  MODEL_INPUT_TYPE_OPTIONS,
  MODEL_REASONING_LEVEL_OPTIONS,
  normalizeModelSetting,
  normalizeReasoningDialect,
} from "@/shared/lib/model_setting";
import { REASONING_DIALECT_OPTIONS } from "@/shared/lib/model_reasoning_options";
import { Button } from "@/ui/primitives/button";
import { Collapse } from "@/ui/primitives/collapse";
import { Field, TextInput } from "@/ui/primitives/input";
import { ChipGroup, SelectDropdown } from "@/ui/primitives/select";
import { Switch } from "@/ui/primitives/switch";
import {
  Dialog,
  DialogBody,
  DialogContent,
  DialogFooter,
  DialogHeader,
} from "@/ui/primitives/dialog";

const MAX_CANDIDATES = 100;

export interface ModelSettingsDialogProps {
  config: ModelConfigView;
  /** 编辑时传模型名；新建模型传空串。 */
  model_id: string;
  existing_setting: ModelSetting | undefined;
  on_close: () => void;
  on_save: (model_id: string, setting: ModelSetting) => Promise<boolean>;
  on_remove: (model_id: string) => Promise<boolean>;
  is_saving: boolean;
}

/**
 * 单个模型的设置：思考开关、模型 ID、上下文窗口与高级配置。
 *
 * 「智能配置」是这块 UI 的历史叫法，指的只是「是否向该模型发送思考参数」的开关，
 * 与自动识别厂商/协议无关。
 */
export function ModelSettingsDialog({
  config,
  model_id,
  existing_setting,
  on_close,
  on_save,
  on_remove,
  is_saving,
}: ModelSettingsDialogProps) {
  const is_edit = model_id !== "";
  const initial = normalizeModelSetting(existing_setting);
  const [draft_id, setDraftId] = useState(model_id);
  const [setting, setSetting] = useState<ModelSetting>(initial);
  const [is_advanced_open, setAdvancedOpen] = useState(false);
  const [is_candidates_open, setCandidatesOpen] = useState(false);
  const [candidates, setCandidates] = useState<ModelInfo[]>([]);
  /** 正在按 5 层决策解析元信息。 */
  const [is_resolving, setResolving] = useState(false);
  /** 最近一次解析结果，用于在界面标注每个数字的出处。 */
  const [resolved_metadata, setResolvedMetadata] = useState<ResolvedModelMetadata | null>(null);
  const [is_custom_level_open, setCustomLevelOpen] = useState(false);
  const [custom_level, setCustomLevel] = useState("");
  const [error, setError] = useState<string | null>(null);
  /** 用户手动改过的字段不再被自动解析结果覆盖（5 层决策的第 1 层）。 */
  const touched_ref = useRef({
    // 编辑模式下已保存的设置本身就是「用户自定义」，一律不覆盖；新建模式从 false 起步。
    context: is_edit,
    output: is_edit,
    input: is_edit,
    reasoning: is_edit,
  });
  const custom_level_input_ref = useRef<HTMLInputElement | null>(null);

  // 打开时拉一次候选模型；失败就静默（手填模型名同样可用）。
  useEffect(() => {
    let is_cancelled = false;
    void (async () => {
      try {
        const infos = await listModelInfos({
          baseUrl: config.baseUrl,
          configId: config.id,
        });
        if (!is_cancelled) {
          setCandidates(infos.slice(0, MAX_CANDIDATES));
        }
      } catch {
        // 拉不到候选列表不影响手填。
      }
    })();
    return () => {
      is_cancelled = true;
    };
  }, [config.baseUrl, config.id]);

  /**
   * 第 1 层「用户自定义」：只填用户没碰过的字段。
   *
   * 编辑模式下 `touched_ref` 全部从 true 起步，已保存的设置不会被自动结果覆盖。
   */
  function applyFields(fields: {
    contextWindow: number | null;
    maxOutputTokens: number | null;
    inputTypes: ModelInputType[];
    supportsReasoning?: boolean;
    /** 探测到的推理方言；未知值时保留当前值。 */
    reasoningDialect?: string | null;
    metadata: ResolvedModelMetadata | null;
  }): void {
    const touched = touched_ref.current;
    setSetting((previous) => ({
      ...previous,
      contextWindow: touched.context ? previous.contextWindow : fields.contextWindow,
      maxOutputTokens: touched.output ? previous.maxOutputTokens : fields.maxOutputTokens,
      inputTypes: touched.input ? previous.inputTypes : fields.inputTypes,
      // 「能思考」和「用哪个字段表达强度」缺一不可：没有方言时勾了档位也发不出参数。
      reasoningDialect: touched.reasoning
        ? previous.reasoningDialect
        : normalizeReasoningDialect(fields.reasoningDialect, previous.reasoningDialect),
      supportsReasoning: touched.reasoning
        ? previous.supportsReasoning
        : (fields.supportsReasoning ?? previous.supportsReasoning),
    }));
    setResolvedMetadata(fields.metadata);
  }

  /**
   * 选中候选模型后走后端 5 层决策：网关声明 → HuggingFace → 缓存 → 内置表 → 安全值。
   *
   * 后端解析不可用（离线、旧版本）时退回内置表，仍然只填没碰过的字段。
   */
  async function applyCandidate(info: ModelInfo): Promise<void> {
    setDraftId(info.id);
    setCandidatesOpen(false);
    setResolving(true);
    try {
      const resolved = await resolveModelMetadata({
        modelId: info.id,
        gateway: toGatewayMetadata(info),
      });
      applyFields({
        contextWindow: resolved.contextWindow,
        maxOutputTokens: resolved.maxOutputTokens,
        inputTypes: normalizeInputTypes(resolved.inputTypes),
        supportsReasoning: resolved.supportsReasoning,
        reasoningDialect: resolved.reasoningDialect,
        metadata: resolved,
      });
    } catch {
      const inferred = inferModelDefaults(info.id);
      applyFields({
        contextWindow: info.contextWindow ?? inferred.contextWindow,
        maxOutputTokens: info.maxOutputTokens ?? inferred.maxOutputTokens,
        inputTypes: normalizeInputTypes(
          info.inputModalities.length > 0 ? info.inputModalities : inferred.inputTypes,
        ),
        metadata: null,
      });
    } finally {
      setResolving(false);
    }
  }

  function toggleInputType(value: ModelInputType): void {
    // 用户点过之后归第 1 层，后续解析不再覆盖。
    touched_ref.current.input = true;
    if (value === "text") {
      return; // 文本是基线，锁定不可取消。
    }
    setSetting((previous) => {
      const has = previous.inputTypes.includes(value);
      return {
        ...previous,
        inputTypes: has
          ? previous.inputTypes.filter((item) => item !== value)
          : [...previous.inputTypes, value],
      };
    });
  }

  function toggleCapability(value: ModelCapability): void {
    setSetting((previous) => {
      const has = previous.capabilities.includes(value);
      return {
        ...previous,
        capabilities: has
          ? previous.capabilities.filter((item) => item !== value)
          : [...previous.capabilities, value],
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

  function addCustomLevel(): void {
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
    const id = draft_id.trim();
    if (!id) {
      setError("请填写模型 ID");
      return;
    }
    if (!is_edit && config.models.includes(id)) {
      setError(`模型 ${id} 已存在`);
      return;
    }
    if (
      setting.contextWindow !== null &&
      (!Number.isInteger(setting.contextWindow) || setting.contextWindow < MIN_CONTEXT_WINDOW)
    ) {
      setError(`上下文窗口需为不小于 ${MIN_CONTEXT_WINDOW} 的整数，或留空继承`);
      return;
    }
    if (
      setting.maxOutputTokens !== null &&
      (!Number.isInteger(setting.maxOutputTokens) || setting.maxOutputTokens <= 0)
    ) {
      setError("最大输出 Token 需为正整数，或留空继承");
      return;
    }
    setError(null);
    if (await on_save(id, setting)) {
      on_close();
    }
  }

  /** 编辑既有模型时改 ID 等同于「移除旧的 + 新增新的」。 */
  async function handleRemove(): Promise<void> {
    if (config.models.length <= 1) {
      setError("至少要保留一个模型；如需彻底移除请删除整个配置");
      return;
    }
    if (await on_remove(model_id)) {
      on_close();
    }
  }

  const metadata_hint = is_resolving
    ? "正在解析元信息：网关 → HuggingFace → 缓存 → 内置表…"
    : resolved_metadata
      ? describeMetadataSources(resolved_metadata)
      : undefined;

  const all_levels = Array.from(
    new Set([...MODEL_REASONING_LEVEL_OPTIONS, ...setting.reasoningLevels]),
  );
  const dialect_hint =
    REASONING_DIALECT_OPTIONS.find((option) => option.value === setting.reasoningDialect)?.hint ??
    "";

  return (
    <Dialog open onOpenChange={(open) => !open && on_close()}>
      <DialogContent
        size="lg"
        onKeyDown={(event) => {
          // 自定义档位输入框开着时，Esc 只关输入框，不连弹窗一起关。
          if (event.key === "Escape" && is_custom_level_open) {
            event.stopPropagation();
            setCustomLevelOpen(false);
          }
        }}
      >
        <DialogHeader
          title={is_edit ? "编辑模型配置" : "添加模型"}
          description="对话页只显示这里勾选的思考档位；一个都不选则不显示思考强度区。"
        />
        <DialogBody>
          <div className="flex flex-col gap-4">
            <div className="flex items-start gap-3">
              <div className="min-w-0 flex-1">
                <p className="text-[14px] text-fg">智能配置</p>
                <p className="mt-0.5 text-[12.5px] leading-relaxed text-muted">
                  关闭后不向该模型发送任何思考字段。
                </p>
              </div>
              <Switch
                aria_label="是否发送思考参数"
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

            <Field
              label="模型 ID"
              error={error}
              hint="填厂商接口里真实存在的模型名，例如 gpt-4o-mini；也可以直接手填任意名字。"
            >
              <div className="relative">
                <TextInput
                  value={draft_id}
                  className="font-mono"
                  placeholder="gpt-4o-mini"
                  onFocus={() => setCandidatesOpen(true)}
                  onChange={(event) => {
                    setDraftId(event.target.value);
                    setCandidatesOpen(true);
                  }}
                />
                {is_candidates_open && candidates.length > 0 ? (
                  <div className="absolute left-0 right-0 top-full z-10 mt-1 max-h-56 overflow-y-auto rounded-card bg-surface p-1.5 shadow-float">
                    {candidates
                      .filter((info) =>
                        info.id.toLowerCase().includes(draft_id.trim().toLowerCase()),
                      )
                      .map((info) => (
                        <button
                          key={info.id}
                          type="button"
                          // mousedown 阻止默认行为：点候选不会让输入框失焦。
                          onMouseDown={(event) => event.preventDefault()}
                          onClick={() => applyCandidate(info)}
                          className="flex w-full touch:min-h-11 items-center gap-2 rounded-control px-2.5 py-1.5 text-left transition-colors hover:bg-hover"
                        >
                          <span className="inline-flex size-4 shrink-0 items-center justify-center">
                            {info.id === draft_id ? <Check size={13} className="text-accent" /> : null}
                          </span>
                          <span className="min-w-0 flex-1 truncate font-mono text-[13px] text-fg">
                            {info.id}
                          </span>
                        </button>
                      ))}
                  </div>
                ) : null}
              </div>
            </Field>

            <div className="grid grid-cols-1 gap-3 md:grid-cols-2">
              <Field label="上下文窗口">
                <TextInput
                  inputMode="numeric"
                  value={setting.contextWindow ?? ""}
                  placeholder={String(createDefaultModelSetting().contextWindow ?? "继承配置默认")}
                  onChange={(event) => {
                    touched_ref.current.context = true;
                    const raw = event.target.value.trim();
                    setSetting((previous) => ({
                      ...previous,
                      contextWindow: raw === "" ? null : Number(raw),
                    }));
                  }}
                />
              </Field>
              <Field label="最大输出 Token" hint={metadata_hint}>
                <TextInput
                  inputMode="numeric"
                  value={setting.maxOutputTokens ?? ""}
                  placeholder="留空用服务端默认"
                  onChange={(event) => {
                    touched_ref.current.output = true;
                    const raw = event.target.value.trim();
                    setSetting((previous) => ({
                      ...previous,
                      maxOutputTokens: raw === "" ? null : Number(raw),
                    }));
                  }}
                />
              </Field>
            </div>

            <div>
              <button
                type="button"
                aria-expanded={is_advanced_open}
                onClick={() => setAdvancedOpen((value) => !value)}
                className="flex touch:min-h-11 w-full items-center gap-1.5 text-left text-[14px] text-fg-soft transition-colors hover:text-fg"
              >
                <ChevronDown
                  size={15}
                  className={cn(
                    "shrink-0 transition-transform duration-[var(--duration-quick)]",
                    is_advanced_open && "rotate-180",
                  )}
                />
                高级配置
              </button>
              <Collapse open={is_advanced_open}>
                <div className="flex flex-col gap-4 pt-2">
                  <Field label="输入类型">
                    <ChipGroup
                      options={MODEL_INPUT_TYPE_OPTIONS.map((option) => ({
                        value: option.value,
                        label: option.label,
                        locked: option.value === "text",
                      }))}
                      selected={setting.inputTypes}
                      onToggle={(value) => toggleInputType(value as ModelInputType)}
                    />
                  </Field>

                  <Field label="模型能力">
                    <ChipGroup
                      options={MODEL_CAPABILITY_OPTIONS}
                      selected={setting.capabilities}
                      onToggle={(value) => toggleCapability(value as ModelCapability)}
                    />
                  </Field>

                  {setting.supportsReasoning ? (
                    <>
                      <Field
                        label="思考档位（从低到高）"
                        hint="点 + 可填任意档位名，再点已选中的档位即可取消。"
                      >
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
                                  "inline-flex touch:min-h-11 items-center rounded-pill px-3 py-1.5 text-[13px] transition-colors",
                                  is_selected
                                    ? "bg-accent text-accent-fg"
                                    : "border border-line-strong bg-surface text-fg hover:bg-hover",
                                  !is_builtin && "font-mono",
                                )}
                              >
                                {findReasoningLevelLabel(level)}
                              </button>
                            );
                          })}
                          {is_custom_level_open ? (
                            <input
                              ref={custom_level_input_ref}
                              type="text"
                              aria-label="自定义思考档位"
                              placeholder="例如 minimal"
                              value={custom_level}
                              autoFocus
                              onChange={(event) => setCustomLevel(event.target.value)}
                              onKeyDown={(event) => {
                                if (event.key === "Enter") {
                                  event.preventDefault();
                                  addCustomLevel();
                                } else if (event.key === "Escape") {
                                  event.preventDefault();
                                  event.stopPropagation();
                                  setCustomLevelOpen(false);
                                }
                              }}
                              onBlur={addCustomLevel}
                              className="h-9 w-32 rounded-control border border-line-strong bg-surface px-2.5 font-mono text-[13px] text-fg focus:border-accent focus:outline-none"
                            />
                          ) : (
                            <button
                              type="button"
                              aria-label="添加自定义档位"
                              onClick={() => setCustomLevelOpen(true)}
                              className="inline-flex size-11 items-center justify-center rounded-full border border-dashed border-line-strong text-fg-soft transition-colors hover:border-accent hover:text-accent"
                            >
                              <Plus size={15} />
                            </button>
                          )}
                        </div>
                      </Field>

                      <Field label="推理参数格式" hint={dialect_hint}>
                        <SelectDropdown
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

                      <Field label="推理参数名" hint="留空时按上面的格式自动映射。">
                        <TextInput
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
                    </>
                  ) : null}

                  <div className="grid grid-cols-1 gap-3 md:grid-cols-2">
                    <Field label="temperature">
                      <TextInput
                        inputMode="decimal"
                        value={setting.temperature ?? ""}
                        placeholder="留空用厂商默认"
                        onChange={(event) => {
                          const raw = event.target.value.trim();
                          setSetting((previous) => ({
                            ...previous,
                            temperature: raw === "" ? null : Number(raw),
                          }));
                        }}
                      />
                    </Field>
                    <Field label="max_tokens">
                      <TextInput
                        inputMode="numeric"
                        value={setting.maxTokens ?? ""}
                        placeholder="留空用服务端默认"
                        onChange={(event) => {
                          const raw = event.target.value.trim();
                          setSetting((previous) => ({
                            ...previous,
                            maxTokens: raw === "" ? null : Number(raw),
                          }));
                        }}
                      />
                    </Field>
                  </div>
                </div>
              </Collapse>
            </div>
          </div>
        </DialogBody>
        <DialogFooter>
          {is_edit ? (
            <Button variant="danger" className="mr-auto" onClick={() => void handleRemove()}>
              <Trash2 size={14} />
              移除模型
            </Button>
          ) : null}
          <Button variant="ghost" onClick={on_close}>
            取消
          </Button>
          <Button variant="primary" disabled={is_saving} onClick={() => void handleSave()}>
            {is_saving ? "保存中…" : "保存"}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

/** 元信息来源的中文标签，与后端 `SOURCE_*` 常量对应。 */
const SOURCE_LABELS: Record<ModelMetadataSource, string> = {
  gateway: "网关声明",
  huggingFace: "HuggingFace",
  cache: "本地缓存",
  builtin: "内置表",
  safetyDefault: "安全值",
};

/** 把解析结果拼成一行来源说明，让用户知道每个数字是哪来的。 */
function describeMetadataSources(metadata: ResolvedModelMetadata): string {
  const parts = [
    `上下文 ${SOURCE_LABELS[metadata.contextWindowSource]}`,
    metadata.maxOutputTokensSource
      ? `输出上限 ${SOURCE_LABELS[metadata.maxOutputTokensSource]}`
      : "输出上限未探测到，留空由你填写",
    `输入类型 ${SOURCE_LABELS[metadata.inputTypesSource]}`,
    metadata.supportsReasoning
      ? metadata.reasoningDialect
        ? `支持思考（${metadata.reasoningDialect}）`
        : "支持思考，但未识别参数格式"
      : metadata.supportsReasoningSource === "safetyDefault"
        ? "未探测到思考能力，已按不支持处理"
        : `思考 ${SOURCE_LABELS[metadata.supportsReasoningSource]}`,
  ];
  const repo = metadata.huggingfaceRepo ? ` · ${metadata.huggingfaceRepo}` : "";
  return `来源：${parts.join(" · ")}${repo}`;
}

function normalizeInputTypes(modalities: string[]): ModelInputType[] {
  const known: ModelInputType[] = ["text", "image", "video", "pdf"];
  const result = modalities.filter((item): item is ModelInputType =>
    known.includes(item as ModelInputType),
  );
  return result.includes("text") ? result : ["text", ...result];
}

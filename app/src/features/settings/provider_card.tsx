import { useState } from "react";
import {
  ChevronRight,
  Ellipsis,
  Eye,
  EyeOff,
  Loader2,
  Pencil,
  Plug,
  Plus,
  Trash2,
} from "lucide-react";
import type {
  ModelApiFormat,
  ModelConfigInput,
  ModelConfigView,
  ModelSetting,
  TestModelResult,
} from "@/types/domain";
import { revealModelApiKey } from "@/api/model_config_api";
import { cn } from "@/shared/lib/cn";
import { isMobilePlatform } from "@/shared/lib/platform";
import {
  findModelSetting,
  formatContextWindowLabel,
  MODEL_API_FORMAT_OPTIONS,
} from "@/shared/lib/model_setting";
import { useAppStore } from "@/stores/app_store";
import { Button, IconButton } from "@/ui/primitives/button";
import { Collapse } from "@/ui/primitives/collapse";
import { Field, TextInput } from "@/ui/primitives/input";
import { SelectDropdown } from "@/ui/primitives/select";
import { Switch } from "@/ui/primitives/switch";
import { Menu, MenuContent, MenuItem, MenuTrigger } from "@/ui/primitives/menu";
import { toInput } from "./new_provider_dialog";

export interface ProviderCardProps {
  config: ModelConfigView;
  test_results: Record<string, TestModelResult>;
  is_testing_model: string | null;
  on_save: (input: ModelConfigInput) => Promise<boolean>;
  on_delete: () => void;
  on_test_model: (model_id: string) => void;
  on_add_model: () => void;
  on_edit_model: (model_id: string) => void;
  on_toggle_model: (model_id: string, enabled: boolean) => Promise<void>;
}

/** 一套厂商配置：基本信息、模型列表与逐模型操作。 */
export function ProviderCard({
  config,
  test_results,
  is_testing_model,
  on_save,
  on_delete,
  on_test_model,
  on_add_model,
  on_edit_model,
  on_toggle_model,
}: ProviderCardProps) {
  const pushToast = useAppStore((state) => state.pushToast);
  const [is_expanded, setExpanded] = useState(false);
  const [name, setName] = useState(config.name);
  const [base_url, setBaseUrl] = useState(config.baseUrl);
  const [api_key, setApiKey] = useState("");
  const [revealed_key, setRevealedKey] = useState<string | null>(null);
  const [is_revealing, setRevealing] = useState(false);

  async function commitName(): Promise<void> {
    const next = name.trim();
    if (!next || next === config.name) {
      setName(config.name);
      return;
    }
    if (!(await on_save({ ...toInput(config), id: config.id, name: next }))) {
      setName(config.name);
    }
  }

  async function commitBaseUrl(): Promise<void> {
    const next = base_url.trim();
    if (next === config.baseUrl) {
      return;
    }
    if (!(await on_save({ ...toInput(config), id: config.id, baseUrl: next }))) {
      setBaseUrl(config.baseUrl);
    }
  }

  async function commitApiKey(): Promise<void> {
    const next = api_key.trim();
    if (!next) {
      return;
    }
    const succeeded = await on_save({ ...toInput(config), id: config.id, apiKey: next });
    if (succeeded) {
      setApiKey("");
    }
  }

  async function handleReveal(): Promise<void> {
    if (revealed_key !== null) {
      setRevealedKey(null);
      return;
    }
    if (is_revealing) {
      return;
    }
    setRevealing(true);
    try {
      const key = await revealModelApiKey(config.id);
      if (!key) {
        pushToast("这个配置里没有可显示的 Key，重新填写一次即可", "error");
        return;
      }
      setRevealedKey(key);
    } catch {
      pushToast("这个配置里没有可显示的 Key，重新填写一次即可", "error");
    } finally {
      setRevealing(false);
    }
  }

  const key_display =
    revealed_key ?? (config.hasApiKey ? "••••••••••••" : "");

  return (
    <div className="overflow-hidden rounded-card bg-surface shadow-card">
      <div className="flex flex-wrap items-center gap-2 px-3 py-2.5">
        <IconButton
          label={is_expanded ? "收起配置" : "展开配置"}
          size="sm"
          onClick={() => setExpanded((value) => !value)}
        >
          <ChevronRight
            size={16}
            className={cn(
              "transition-transform duration-[var(--duration-quick)]",
              is_expanded && "rotate-90",
            )}
          />
        </IconButton>

        {is_expanded ? (
          <TextInput
            aria-label="配置名称"
            className="max-w-[260px]"
            value={name}
            onChange={(event) => setName(event.target.value)}
            onBlur={() => void commitName()}
            onKeyDown={(event) => {
              if (event.key === "Enter") {
                event.currentTarget.blur();
              }
            }}
          />
        ) : (
          <h3 className="min-w-0 flex-1 truncate text-[15px] font-medium text-fg">
            {config.name}
          </h3>
        )}

        <span className="shrink-0 rounded-pill bg-hover px-2 py-0.5 text-[11.5px] text-fg-soft">
          {config.models.length} 个模型
        </span>
        <span
          className={cn(
            "shrink-0 rounded-pill px-2 py-0.5 text-[11.5px]",
            config.hasApiKey
              ? "bg-accent-soft text-accent"
              : "bg-danger-soft text-danger",
          )}
        >
          {config.hasApiKey ? "已保存 Key" : "未配置 Key"}
        </span>
        {config.isDefault ? (
          <span className="shrink-0 rounded-pill bg-accent px-2 py-0.5 text-[11.5px] text-accent-fg">
            默认
          </span>
        ) : null}

        <Menu>
          <MenuTrigger
            aria-label="配置操作"
            className="inline-flex size-9 items-center justify-center rounded-full text-muted transition-colors hover:bg-hover hover:text-fg"
          >
            <Ellipsis size={16} />
          </MenuTrigger>
          <MenuContent align="end">
            <MenuItem tone="danger" onSelect={on_delete}>
              <Trash2 size={15} />
              删除
            </MenuItem>
          </MenuContent>
        </Menu>
      </div>

      <Collapse open={is_expanded}>
        <div className="flex flex-col gap-4 border-t border-line px-4 py-4">
          <Field label="Base URL">
            <TextInput
              aria-label="Base URL"
              className="font-mono"
              value={base_url}
              placeholder="https://api.openai.com/v1"
              onChange={(event) => setBaseUrl(event.target.value)}
              onBlur={() => void commitBaseUrl()}
            />
          </Field>

          <Field
            label="API 格式"
            hint={MODEL_API_FORMAT_OPTIONS.find((option) => option.value === config.apiFormat)?.hint}
          >
            <SelectDropdown
              aria_label="API 格式"
              value={config.apiFormat}
              options={MODEL_API_FORMAT_OPTIONS}
              onChange={(value) =>
                void on_save({
                  ...toInput(config),
                  id: config.id,
                  apiFormat: value as ModelApiFormat,
                })
              }
            />
          </Field>

          <Field label="API Key" hint={config.hasApiKey ? undefined : "未保存 API Key，模型测试不可用。"}>
            <div className="flex items-center gap-1.5">
              <TextInput
                aria-label="API Key"
                className="font-mono"
                // 手机上的安全键盘没有粘贴，密码框反而没法用。
                type={isMobilePlatform() || revealed_key !== null ? "text" : "password"}
                value={config.hasApiKey ? key_display : api_key}
                readOnly={config.hasApiKey}
                placeholder="sk-…"
                autoComplete="off"
                autoCorrect="off"
                autoCapitalize="off"
                spellCheck={false}
                onChange={(event) => setApiKey(event.target.value)}
                onBlur={() => void commitApiKey()}
              />
              <IconButton
                label={
                  revealed_key !== null
                    ? "隐藏 API Key"
                    : config.hasApiKey
                      ? "显示 API Key"
                      : "Key 无法读取"
                }
                title={config.hasApiKey ? undefined : "尚未保存 Key"}
                disabled={!config.hasApiKey || is_revealing}
                onClick={() => void handleReveal()}
              >
                {revealed_key !== null ? <EyeOff size={16} /> : <Eye size={16} />}
              </IconButton>
            </div>
          </Field>

          <div className="flex flex-col gap-2">
            <div className="flex items-center gap-2">
              <p className="min-w-0 flex-1 text-[14px] text-fg">模型列表</p>
              <Button size="sm" variant="secondary" onClick={on_add_model}>
                <Plus size={13} />
                添加模型
              </Button>
            </div>

            {config.models.length === 0 ? (
              <p className="rounded-control border border-dashed border-line-strong px-3 py-4 text-center text-[13px] text-muted">
                还没有模型，点「添加模型」开始配置。
              </p>
            ) : (
              <div className="divide-y divide-line overflow-hidden rounded-control bg-hover/60">
                {config.models.map((model_id) => (
                  <ModelRow
                    key={model_id}
                    model_id={model_id}
                    setting={findModelSetting(config.modelSettings, model_id)}
                    test_result={test_results[`${config.id}:${model_id}`] ?? null}
                    is_testing={is_testing_model === model_id}
                    has_api_key={config.hasApiKey}
                    on_test={() => on_test_model(model_id)}
                    on_edit={() => on_edit_model(model_id)}
                    on_toggle={(enabled) => void on_toggle_model(model_id, enabled)}
                  />
                ))}
              </div>
            )}
          </div>
        </div>
      </Collapse>
    </div>
  );
}

function ModelRow({
  model_id,
  setting,
  test_result,
  is_testing,
  has_api_key,
  on_test,
  on_edit,
  on_toggle,
}: {
  model_id: string;
  setting: ModelSetting;
  test_result: TestModelResult | null;
  is_testing: boolean;
  has_api_key: boolean;
  on_test: () => void;
  on_edit: () => void;
  on_toggle: (enabled: boolean) => void;
}) {
  const context_label = formatContextWindowLabel(setting.contextWindow);
  return (
    <div
      className={cn(
        "flex flex-wrap items-center gap-2 px-3 py-2",
        !setting.enabled && "opacity-60",
      )}
    >
      <span className="min-w-0 flex-1 truncate font-mono text-[13px] text-fg">{model_id}</span>
      {context_label ? (
        <span className="shrink-0 rounded-pill bg-surface px-1.5 text-[11px] text-fg-soft">
          {context_label}
        </span>
      ) : null}
      {setting.inputTypes.includes("image") ? (
        <span className="shrink-0 rounded-pill bg-surface px-1.5 text-[11px] text-fg-soft">视觉</span>
      ) : null}
      {setting.inputTypes.includes("video") ? (
        <span className="shrink-0 rounded-pill bg-surface px-1.5 text-[11px] text-fg-soft">视频</span>
      ) : null}
      {setting.capabilities.includes("structuredOutput") ? (
        <span className="shrink-0 rounded-pill bg-surface px-1.5 text-[11px] text-fg-soft">
          结构化输出
        </span>
      ) : null}
      {setting.capabilities.includes("nativeSearch") ? (
        <span className="shrink-0 rounded-pill bg-surface px-1.5 text-[11px] text-fg-soft">
          原生联网搜索
        </span>
      ) : null}
      {setting.capabilities.includes("systemMessage") ? (
        <span className="shrink-0 rounded-pill bg-surface px-1.5 text-[11px] text-fg-soft">
          对话中系统消息
        </span>
      ) : null}

      {test_result ? (
        <span
          className={cn(
            "w-full text-[12px]",
            test_result.ok ? "text-success" : "text-danger",
          )}
        >
          {test_result.ok
            ? `连接成功 · ${test_result.latencyMs}ms`
            : `连接失败 · ${test_result.message}`}
        </span>
      ) : null}

      <div className="flex w-full items-center justify-end gap-1">
        <IconButton
          label={`测试模型 ${model_id}`}
          size="sm"
          disabled={!has_api_key || is_testing}
          title={has_api_key ? undefined : "请先保存 API Key 后再测试"}
          onClick={on_test}
        >
          {is_testing ? <Loader2 size={15} className="animate-spin" /> : <Plug size={15} />}
        </IconButton>
        <IconButton label={`编辑模型 ${model_id}`} size="sm" onClick={on_edit}>
          <Pencil size={15} />
        </IconButton>
        <Switch
          aria_label={setting.enabled ? `停用模型 ${model_id}` : `启用模型 ${model_id}`}
          checked={setting.enabled}
          onCheckedChange={on_toggle}
        />
      </div>
    </div>
  );
}

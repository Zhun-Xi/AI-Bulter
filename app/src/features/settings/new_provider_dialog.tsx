import { useState } from "react";
import type { ModelApiFormat, ModelConfigInput } from "@/types/domain";
import { listModelInfos, saveModelConfig } from "@/api/model_config_api";
import { isMobilePlatform } from "@/shared/lib/platform";
import { useIsNarrow } from "@/shared/lib/use_breakpoint";
import {
  createDefaultModelSetting,
  MODEL_API_FORMAT_OPTIONS,
} from "@/shared/lib/model_setting";
import {
  find_provider_preset,
  type ModelProviderPreset,
} from "@/shared/lib/model_provider_presets";
import { useAppStore } from "@/stores/app_store";
import { Button } from "@/ui/primitives/button";
import { Field, TextInput } from "@/ui/primitives/input";
import { SelectDropdown } from "@/ui/primitives/select";
import {
  Dialog,
  DialogBody,
  DialogContent,
  DialogFooter,
  DialogHeader,
} from "@/ui/primitives/dialog";

/** 新建后自动添加的模型上限：太多会让用户在一长串里找不到要用的。 */
const MAX_AUTO_MODELS = 8;

export interface NewProviderDialogProps {
  preset: ModelProviderPreset;
  on_close: () => void;
  on_created: () => Promise<void>;
}

/**
 * 新建厂商。
 *
 * 填了 API Key 会自动拉一次模型列表并把前几个加进来；拉取失败只在
 * 「确实填了 Key」时提示，避免空配置被无意义的错误打扰。
 */
export function NewProviderDialog({ preset, on_close, on_created }: NewProviderDialogProps) {
  const is_narrow = useIsNarrow();
  const pushToast = useAppStore((state) => state.pushToast);
  const [name, setName] = useState(preset.label === "自定义" ? "" : preset.label);
  const [base_url, setBaseUrl] = useState(preset.base_url);
  const [api_format, setApiFormat] = useState<ModelApiFormat>("chat");
  const [api_key, setApiKey] = useState("");
  const [is_creating, setCreating] = useState(false);

  async function handleCreate(): Promise<void> {
    if (is_creating) {
      return;
    }
    const trimmed_key = api_key.trim();
    const input: ModelConfigInput = {
      name: name.trim() || "未命名厂商",
      baseUrl: base_url.trim(),
      apiFormat: api_format,
      presetId: preset.id,
      apiKey: trimmed_key || undefined,
      model: preset.model || undefined,
      models: preset.model ? [preset.model] : [],
      contextWindow: preset.context_window ?? undefined,
    };
    setCreating(true);
    try {
      const config = await saveModelConfig(input);
      pushToast(`已创建「${config.name}」`);
      on_close();
      await on_created();

      if (!trimmed_key) {
        return;
      }
      try {
        const infos = await listModelInfos({ baseUrl: config.baseUrl, configId: config.id });
        const picked = infos.slice(0, MAX_AUTO_MODELS).map((info) => info.id);
        if (picked.length === 0) {
          return;
        }
        const model_settings = { ...config.modelSettings };
        for (const id of picked) {
          if (!model_settings[id]) {
            const default_setting = createDefaultModelSetting();
            model_settings[id] = {
              ...default_setting,
              reasoningDialect: preset.reasoning_dialect,
            };
          }
        }
        await saveModelConfig({
          ...toInput(config),
          id: config.id,
          models: picked,
          model: picked[0],
          modelSettings: model_settings,
        });
        pushToast(`已自动添加 ${picked.length} 个模型`);
        await on_created();
      } catch (error) {
        pushToast(
          error instanceof Error ? error.message : "自动拉取模型列表失败，可手动添加模型",
          "error",
        );
      }
    } catch (error) {
      pushToast(error instanceof Error ? error.message : "创建失败", "error");
    } finally {
      setCreating(false);
    }
  }

  return (
    <Dialog open onOpenChange={(open) => !open && on_close()}>
      <DialogContent size="sm">
        <DialogHeader
          title={`新建厂商 · ${preset.label}`}
          description="所有字段都可以留空，创建后再修改；填了 API Key 会自动拉取模型列表。"
        />
        <DialogBody>
          <div className="flex flex-col gap-3">
            <Field label="厂商名">
              <TextInput
                value={name}
                autoFocus={!is_narrow}
                placeholder="例如 DeepSeek"
                onChange={(event) => setName(event.target.value)}
              />
            </Field>
            <Field label="Base URL">
              <TextInput
                className="font-mono"
                value={base_url}
                placeholder="https://api.openai.com/v1"
                onChange={(event) => setBaseUrl(event.target.value)}
              />
            </Field>
            <Field
              label="API 格式"
              hint={
                MODEL_API_FORMAT_OPTIONS.find((option) => option.value === api_format)?.hint
              }
            >
              <SelectDropdown
                aria_label="API 格式"
                value={api_format}
                options={MODEL_API_FORMAT_OPTIONS}
                onChange={(value) => setApiFormat(value as ModelApiFormat)}
              />
            </Field>
            <Field label="API Key">
              <TextInput
                className="font-mono"
                // 手机上的安全键盘没有粘贴，密码框反而没法用。
                type={isMobilePlatform() ? "text" : "password"}
                value={api_key}
                placeholder="sk-…（可留空）"
                autoComplete="off"
                autoCorrect="off"
                autoCapitalize="off"
                spellCheck={false}
                onChange={(event) => setApiKey(event.target.value)}
              />
            </Field>
          </div>
        </DialogBody>
        <DialogFooter>
          <Button variant="ghost" onClick={on_close}>
            取消
          </Button>
          <Button variant="primary" disabled={is_creating} onClick={() => void handleCreate()}>
            {is_creating ? "创建中…" : "创建"}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

/** 把已保存的配置视图转回保存接口的输入形态（不含 API Key）。 */
export function toInput(config: {
  name: string;
  baseUrl: string;
  model: string;
  models: string[];
  temperature: number;
  maxTokens: number | null;
  contextWindow: number;
  apiFormat: ModelApiFormat;
  modelSettings: ModelConfigInput["modelSettings"];
  presetId?: string | null;
  customHeaders?: ModelConfigInput["customHeaders"];
  extraParams: ModelConfigInput["extraParams"];
  isDefault: boolean;
}): ModelConfigInput {
  return {
    name: config.name,
    baseUrl: config.baseUrl,
    model: config.model,
    models: config.models,
    temperature: config.temperature,
    maxTokens: config.maxTokens,
    contextWindow: config.contextWindow,
    apiFormat: config.apiFormat,
    modelSettings: config.modelSettings,
    presetId: config.presetId ?? null,
    customHeaders: config.customHeaders ?? [],
    extraParams: config.extraParams,
    isDefault: config.isDefault,
  };
}

export { find_provider_preset };

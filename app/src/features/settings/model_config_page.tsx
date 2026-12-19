import { useEffect, useState } from "react";
import { Cpu, Plus } from "lucide-react";
import type { ModelConfigInput, ModelConfigView, ModelSetting } from "@/types/domain";
import { cn } from "@/shared/lib/cn";
import {
  CUSTOM_PROVIDER_ID,
  MODEL_PROVIDER_PRESETS,
  type ModelProviderPreset,
} from "@/shared/lib/model_provider_presets";
import { useAppStore } from "@/stores/app_store";
import { useModelConfigStore } from "@/stores/model_config_store";
import { Button } from "@/ui/primitives/button";
import { EmptyState } from "@/ui/primitives/feedback";
import { Menu, MenuContent, MenuItem, MenuTrigger } from "@/ui/primitives/menu";
import {
  Dialog,
  DialogContent,
  DialogFooter,
  DialogHeader,
} from "@/ui/primitives/dialog";
import { SettingsDetailLayout } from "./settings_page";
import { ProviderCard } from "./provider_card";
import { ModelSettingsDialog } from "./model_settings_dialog";
import { NewProviderDialog, toInput } from "./new_provider_dialog";

interface EditingModel {
  config_id: string;
  model_id: string;
}

/** 模型配置：厂商列表、逐模型设置与新建/删除。 */
export function ModelConfigPage() {
  const pushToast = useAppStore((state) => state.pushToast);
  const configs = useModelConfigStore((state) => state.configs);
  const is_loading = useModelConfigStore((state) => state.is_loading);
  const is_saving = useModelConfigStore((state) => state.is_saving);
  const last_error = useModelConfigStore((state) => state.last_error);
  const test_results = useModelConfigStore((state) => state.test_results);
  const refresh = useModelConfigStore((state) => state.refresh);
  const save = useModelConfigStore((state) => state.save);
  const remove = useModelConfigStore((state) => state.remove);
  const testModel = useModelConfigStore((state) => state.testModel);

  const [is_preset_menu_open, setPresetMenuOpen] = useState(false);
  const [new_preset, setNewPreset] = useState<ModelProviderPreset | null>(null);
  const [editing_model, setEditingModel] = useState<EditingModel | null>(null);
  const [deleting, setDeleting] = useState<ModelConfigView | null>(null);
  const [is_deleting, setIsDeleting] = useState(false);
  const [testing_key, setTestingKey] = useState<string | null>(null);

  useEffect(() => {
    void refresh();
  }, [refresh]);

  async function handleSave(input: ModelConfigInput): Promise<boolean> {
    const saved = await save(input);
    return saved !== null;
  }

  async function handleToggleModel(
    config: ModelConfigView,
    model_id: string,
    enabled: boolean,
  ): Promise<void> {
    const model_settings = { ...config.modelSettings };
    model_settings[model_id] = { ...model_settings[model_id], enabled };
    const succeeded = await handleSave({
      ...toInput(config),
      id: config.id,
      modelSettings: model_settings,
    });
    pushToast(
      succeeded ? `已${enabled ? "启用" : "停用"}模型 ${model_id}` : "更新模型状态失败",
      succeeded ? "info" : "error",
    );
  }

  async function handleSaveModel(
    config: ModelConfigView,
    model_id: string,
    setting: ModelSetting,
  ): Promise<boolean> {
    const model_settings = { ...config.modelSettings, [model_id]: setting };
    const is_new = !config.models.includes(model_id);
    const models = is_new ? [...config.models, model_id] : config.models;
    const succeeded = await handleSave({
      ...toInput(config),
      id: config.id,
      models,
      model: config.model || (models[0] ?? ""),
      modelSettings: model_settings,
    });
    if (succeeded) {
      pushToast(is_new ? `已添加模型 ${model_id}` : `已保存模型 ${model_id}`);
    }
    return succeeded;
  }

  async function handleRemoveModel(
    config: ModelConfigView,
    model_id: string,
  ): Promise<boolean> {
    const models = config.models.filter((item) => item !== model_id);
    const model_settings = { ...config.modelSettings };
    delete model_settings[model_id];
    const succeeded = await handleSave({
      ...toInput(config),
      id: config.id,
      models,
      model: config.model === model_id ? (models[0] ?? "") : config.model,
      modelSettings: model_settings,
    });
    if (succeeded) {
      pushToast(`已移除模型 ${model_id}`);
    }
    return succeeded;
  }

  async function handleDeleteConfig(): Promise<void> {
    if (!deleting || is_deleting) {
      return;
    }
    setIsDeleting(true);
    try {
      await remove(deleting.id);
      pushToast(`已删除模型配置「${deleting.name}」`);
      setDeleting(null);
    } finally {
      setIsDeleting(false);
    }
  }

  async function handleTestModel(config: ModelConfigView, model_id: string): Promise<void> {
    if (testing_key) {
      return;
    }
    setTestingKey(model_id);
    try {
      await testModel(config.id, model_id);
    } finally {
      setTestingKey(null);
    }
  }

  const editing_config = editing_model
    ? (configs.find((config) => config.id === editing_model.config_id) ?? null)
    : null;

  const preset_menu = (
    <Menu open={is_preset_menu_open} onOpenChange={setPresetMenuOpen}>
      <MenuTrigger
        className={cn(
          "inline-flex h-9 touch:min-h-11 items-center gap-1.5 rounded-control bg-accent px-4 text-[14px] font-medium text-accent-fg",
          "transition-opacity hover:opacity-92",
        )}
      >
        <Plus size={15} />
        {is_saving ? "创建中…" : "新增配置"}
      </MenuTrigger>
      <MenuContent align="end" className="max-h-80">
        {MODEL_PROVIDER_PRESETS.map((preset) => (
          <MenuItem
            key={preset.id}
            onSelect={() =>
              setNewPreset(
                preset.id === CUSTOM_PROVIDER_ID
                  ? { ...preset, label: "自定义" }
                  : preset,
              )
            }
          >
            {preset.label}
          </MenuItem>
        ))}
      </MenuContent>
    </Menu>
  );

  return (
    <SettingsDetailLayout
      title="模型配置"
      description="可保存多套 OpenAI 兼容配置；每个模型可单独设置上下文窗口、输入类型与推理档位。"
    >
      <div className="self-start">{preset_menu}</div>

      {is_loading && configs.length === 0 ? (
        <p className="py-10 text-center text-[13px] text-muted">正在加载模型配置…</p>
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
          title="还没有模型配置"
          description="添加一套 OpenAI 兼容服务后即可开始对话，API Key 会安全存入系统钥匙串。"
          action={preset_menu}
        />
      ) : (
        <div className="flex flex-col gap-2">
          {configs.map((config) => (
            <ProviderCard
              key={config.id}
              config={config}
              test_results={test_results}
              is_testing_model={testing_key}
              on_save={handleSave}
              on_delete={() => setDeleting(config)}
              on_test_model={(model_id) => void handleTestModel(config, model_id)}
              on_add_model={() => setEditingModel({ config_id: config.id, model_id: "" })}
              on_edit_model={(model_id) => setEditingModel({ config_id: config.id, model_id })}
              on_toggle_model={(model_id, enabled) =>
                handleToggleModel(config, model_id, enabled)
              }
            />
          ))}
        </div>
      )}

      {new_preset ? (
        <NewProviderDialog
          preset={new_preset}
          on_close={() => setNewPreset(null)}
          on_created={refresh}
        />
      ) : null}

      {editing_config && editing_model ? (
        <ModelSettingsDialog
          config={editing_config}
          model_id={editing_model.model_id}
          existing_setting={editing_config.modelSettings[editing_model.model_id]}
          on_close={() => setEditingModel(null)}
          on_save={(model_id, setting) =>
            handleSaveModel(editing_config, model_id, setting)
          }
          on_remove={(model_id) => handleRemoveModel(editing_config, model_id)}
          is_saving={is_saving}
        />
      ) : null}

      {deleting ? (
        <Dialog open onOpenChange={(open) => !open && !is_deleting && setDeleting(null)}>
          <DialogContent size="sm">
            <DialogHeader
              title="删除模型配置"
              description={`「${deleting.name}」的 API Key 会同时从系统钥匙串中删除。`}
            />
            <DialogFooter>
              <Button variant="ghost" disabled={is_deleting} onClick={() => setDeleting(null)}>
                取消
              </Button>
              <Button variant="danger" disabled={is_deleting} onClick={() => void handleDeleteConfig()}>
                {is_deleting ? "删除中…" : "删除"}
              </Button>
            </DialogFooter>
          </DialogContent>
        </Dialog>
      ) : null}
    </SettingsDetailLayout>
  );
}

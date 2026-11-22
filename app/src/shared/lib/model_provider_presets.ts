/** 模型厂商的推荐参数；仅用于表单快速填充，不写入数据库。 */
export interface ModelProviderPreset {
  id: string;
  label: string;
  base_url: string;
  model: string;
  context_window: number | null;
}

export const CUSTOM_PROVIDER_ID = "custom";

export const MODEL_PROVIDER_PRESETS: ModelProviderPreset[] = [
  {
    id: "openai",
    label: "OpenAI",
    base_url: "https://api.openai.com/v1",
    model: "gpt-4o-mini",
    context_window: 128000,
  },
  {
    id: "deepseek",
    label: "DeepSeek",
    base_url: "https://api.deepseek.com/v1",
    model: "deepseek-chat",
    context_window: 65536,
  },
  {
    id: "moonshot",
    label: "月之暗面 Kimi",
    base_url: "https://api.moonshot.cn/v1",
    model: "moonshot-v1-8k",
    context_window: 8192,
  },
  {
    id: "zhipu",
    label: "智谱 GLM",
    base_url: "https://open.bigmodel.cn/api/paas/v4",
    model: "glm-4-plus",
    context_window: 131072,
  },
  {
    id: "dashscope",
    label: "阿里云百炼",
    base_url: "https://dashscope.aliyuncs.com/compatible-mode/v1",
    model: "qwen-plus",
    context_window: 131072,
  },
  {
    id: "siliconflow",
    label: "硅基流动",
    base_url: "https://api.siliconflow.cn/v1",
    model: "deepseek-ai/DeepSeek-V3",
    context_window: 65536,
  },
  {
    id: CUSTOM_PROVIDER_ID,
    label: "自定义",
    base_url: "",
    model: "",
    context_window: null,
  },
];

export function find_provider_preset(provider_id: string): ModelProviderPreset | null {
  return MODEL_PROVIDER_PRESETS.find((preset) => preset.id === provider_id) ?? null;
}

/** 编辑时按 Base URL 反推厂商；忽略末尾斜杠与大小写。 */
export function find_provider_preset_by_base_url(
  base_url: string,
): ModelProviderPreset | null {
  const normalized = base_url.trim().replace(/\/+$/, "").toLowerCase();
  if (!normalized) {
    return null;
  }
  return (
    MODEL_PROVIDER_PRESETS.find(
      (preset) =>
        preset.id !== CUSTOM_PROVIDER_ID &&
        preset.base_url.replace(/\/+$/, "").toLowerCase() === normalized,
    ) ?? null
  );
}

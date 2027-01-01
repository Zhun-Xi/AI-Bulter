import type { ModelReasoningDialect, ModelReasoningEffort } from "@/types/domain";

/** 模型厂商的推荐参数；仅用于表单快速填充，不写入数据库。 */
export interface ModelProviderPreset {
  id: string;
  label: string;
  base_url: string;
  model: string;
  context_window: number | null;
  /** 该厂商默认的推理参数方言；不支持的网关保持 none。 */
  reasoning_dialect: ModelReasoningDialect;
  /** 默认强度；off 表示不发送，避免非推理模型被塞字段导致 400。 */
  reasoning_effort: ModelReasoningEffort;
}

export const CUSTOM_PROVIDER_ID = "custom";

export const MODEL_PROVIDER_PRESETS: ModelProviderPreset[] = [
  {
    id: "openai",
    label: "OpenAI",
    base_url: "https://api.openai.com/v1",
    model: "gpt-4o-mini",
    context_window: 128000,
    reasoning_dialect: "openai",
    reasoning_effort: "off",
  },
  {
    id: "deepseek",
    label: "DeepSeek",
    base_url: "https://api.deepseek.com/v1",
    model: "deepseek-chat",
    context_window: 131072,
    reasoning_dialect: "deepseek",
    reasoning_effort: "off",
  },
  {
    id: "moonshot",
    label: "月之暗面 Kimi",
    base_url: "https://api.moonshot.cn/v1",
    model: "moonshot-v1-8k",
    context_window: 8192,
    reasoning_dialect: "none",
    reasoning_effort: "off",
  },
  {
    id: "zhipu",
    label: "智谱 GLM",
    base_url: "https://open.bigmodel.cn/api/paas/v4",
    model: "glm-4-plus",
    context_window: 131072,
    reasoning_dialect: "none",
    reasoning_effort: "off",
  },
  {
    id: "dashscope",
    label: "阿里云百炼",
    base_url: "https://dashscope.aliyuncs.com/compatible-mode/v1",
    model: "qwen-plus",
    context_window: 131072,
    reasoning_dialect: "none",
    reasoning_effort: "off",
  },
  {
    id: "siliconflow",
    label: "硅基流动",
    base_url: "https://api.siliconflow.cn/v1",
    model: "deepseek-ai/DeepSeek-V3",
    context_window: 65536,
    reasoning_dialect: "none",
    reasoning_effort: "off",
  },
  {
    id: "opencode_go",
    label: "OpenCode Go",
    base_url: "https://opencode.ai/zen/go/v1",
    model: "glm-5.3",
    context_window: 1000000,
    reasoning_dialect: "none",
    reasoning_effort: "off",
  },
  {
    id: "amr_link",
    label: "AMR Link",
    base_url: "https://amr-link.open-design.ai/v1",
    model: "kimi-k3.2-flash-eco",
    context_window: 1048000,
    reasoning_dialect: "none",
    reasoning_effort: "off",
  },
  {
    id: CUSTOM_PROVIDER_ID,
    label: "自定义",
    base_url: "",
    model: "",
    context_window: null,
    reasoning_dialect: "none",
    reasoning_effort: "off",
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

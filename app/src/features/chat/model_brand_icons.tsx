import { ModelIcon, ProviderIcon } from "@lobehub/icons";
import type { ModelConfigView } from "@/types/domain";
import { find_provider_preset_by_base_url } from "@/shared/lib/model_provider_presets";

/**
 * 把本应用的供应商配置（preset id / Base URL / 名称）映射到 `@lobehub/icons` 的 `ProviderIcon` key。
 *
 * 优先级：已知 preset → Base URL 域名特征 → 名称关键词 → 归一化名称兜底（未命中时由 LobeHub 渲染默认图标）。
 */
export function resolveLobeProviderKey(
  config: Pick<ModelConfigView, "name" | "baseUrl"> | null | undefined,
): string {
  if (!config) {
    return "";
  }
  const preset = find_provider_preset_by_base_url(config.baseUrl ?? "");
  if (preset) {
    switch (preset.id) {
      case "opencode_go":
        return "opencodego";
      case "dashscope":
        return "bailian";
      case "siliconflow":
        return "siliconcloud";
      case "amr_link":
        return "newapi";
      default:
        return preset.id;
    }
  }

  const url = (config.baseUrl ?? "").toLowerCase();
  const name = (config.name ?? "").toLowerCase();
  const combined = `${url} ${name}`;

  if (combined.includes("opencode") && combined.includes("go")) return "opencodego";
  if (combined.includes("opencode")) return "opencode";
  if (combined.includes("openai")) return "openai";
  if (combined.includes("anthropic") || combined.includes("claude")) return "anthropic";
  if (combined.includes("deepseek")) return "deepseek";
  if (combined.includes("moonshot") || combined.includes("kimi") || combined.includes("月之暗面")) {
    return "moonshot";
  }
  if (combined.includes("bigmodel") || combined.includes("zhipu") || combined.includes("智谱")) {
    return "zhipu";
  }
  if (
    combined.includes("dashscope") ||
    combined.includes("bailian") ||
    combined.includes("百炼") ||
    combined.includes("阿里云")
  ) {
    return "bailian";
  }
  if (combined.includes("siliconflow") || combined.includes("siliconcloud") || combined.includes("硅基")) {
    return "siliconcloud";
  }
  if (combined.includes("amr-link") || combined.includes("open-design.ai")) {
    return "newapi";
  }
  if (combined.includes("openrouter")) return "openrouter";
  if (combined.includes("generativelanguage.googleapis") || combined.includes("gemini")) {
    return "gemini";
  }
  if (combined.includes("google") || combined.includes("vertex")) return "google";
  if (combined.includes("x.ai") || combined.includes("xai") || combined.includes("grok")) {
    return "xai";
  }
  if (combined.includes("volces") || combined.includes("volcengine") || combined.includes("火山") || combined.includes("豆包")) {
    return "volcengine";
  }
  if (combined.includes("minimax")) return "minimax";
  if (combined.includes("stepfun") || combined.includes("阶跃")) return "stepfun";
  if (combined.includes("ollama") || url.includes(":11434")) return "ollama";
  if (combined.includes("groq")) return "groq";
  if (combined.includes("together")) return "togetherai";
  if (combined.includes("mistral")) return "mistral";
  if (combined.includes("azure")) return "azure";
  if (combined.includes("hunyuan") || combined.includes("腾讯")) return "tencentcloud";
  if (combined.includes("qwen") || combined.includes("通义")) return "qwen";

  return name.replace(/[^a-z0-9]/g, "");
}

export function ProviderBrandIcon({
  config,
  size = 18,
  mono = false,
  className,
}: {
  config: Pick<ModelConfigView, "name" | "baseUrl"> | null | undefined;
  size?: number;
  mono?: boolean;
  className?: string;
}) {
  const provider = resolveLobeProviderKey(config);
  return (
    <span
      className={className}
      style={{ width: size, height: size }}
      aria-hidden="true"
    >
      <ProviderIcon
        provider={provider}
        size={size}
        type={mono ? "mono" : "color"}
        forceMono={mono}
      />
    </span>
  );
}

export function ModelBrandIcon({
  model,
  size = 16,
  mono = false,
  className,
}: {
  model: string | null | undefined;
  size?: number;
  mono?: boolean;
  className?: string;
}) {
  return (
    <span
      className={className}
      style={{ width: size, height: size }}
      aria-hidden="true"
    >
      <ModelIcon
        model={model ?? ""}
        size={size}
        type={mono ? "mono" : "color"}
      />
    </span>
  );
}

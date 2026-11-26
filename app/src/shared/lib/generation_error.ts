const GENERIC_ERROR_MESSAGE = "模型服务请求失败，请稍后重试。";
const NETWORK_ERROR_MESSAGE =
  "无法连接模型服务，请检查网络或模型服务是否可用后重试。";

const ERROR_PREFIXES = [
  "模型请求失败: ",
  "模型请求失败：",
  "流式请求失败: ",
  "流式请求失败：",
];

const CJK_PATTERN = /[\u4e00-\u9fff]/;

/** 把后端透传的模型错误归一成面向用户的中文提示。 */
export function formatGenerationError(message: string | null | undefined): string {
  const raw = (message ?? "").trim();
  if (!raw) {
    return GENERIC_ERROR_MESSAGE;
  }

  const lowered = raw.toLowerCase();
  if (
    lowered.includes("error sending request") ||
    lowered.includes("timed out") ||
    lowered.includes("timeout") ||
    lowered.includes("dns") ||
    lowered.includes("connect") ||
    raw.includes("连接")
  ) {
    return NETWORK_ERROR_MESSAGE;
  }
  if (raw.includes("401") || lowered.includes("unauthorized")) {
    return "模型服务鉴权失败，请检查 API Key 是否正确。";
  }
  if (raw.includes("403")) {
    return "模型服务拒绝了请求，请检查 API Key 权限。";
  }
  if (raw.includes("404")) {
    return "模型接口地址不存在，请检查 Base URL 是否正确。";
  }
  if (raw.includes("429")) {
    return "模型服务请求过于频繁，请稍后重试。";
  }
  // 后端或网络层已经给出可执行的中文建议时，不再二次翻译。
  if (raw.includes("请检查") || raw.includes("请稍后")) {
    return raw;
  }

  const stripped = stripErrorPrefix(raw);
  if (is_english_url_error(stripped)) {
    return GENERIC_ERROR_MESSAGE;
  }
  return stripped || GENERIC_ERROR_MESSAGE;
}

function stripErrorPrefix(text: string): string {
  for (const prefix of ERROR_PREFIXES) {
    if (text.startsWith(prefix)) {
      return text.slice(prefix.length).trim();
    }
  }
  return text;
}

/** 纯英文且带 URL/请求关键词时，原文对用户没有可读价值。 */
function is_english_url_error(text: string): boolean {
  if (!text || CJK_PATTERN.test(text)) {
    return false;
  }
  const lowered = text.toLowerCase();
  return ["http", "url", "request", "error", "failed"].some((keyword) =>
    lowered.includes(keyword),
  );
}

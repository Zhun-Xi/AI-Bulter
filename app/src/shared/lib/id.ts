/** 生成 uuid；非安全上下文下退回时间戳 + 随机片段。 */
export function generateId(): string {
  const crypto_api = globalThis.crypto;
  if (crypto_api && typeof crypto_api.randomUUID === "function") {
    return crypto_api.randomUUID();
  }
  return `id-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
}

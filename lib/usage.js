function isRecord(value) {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
function count(value) {
  return typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : 0;
}
function usageFromProvider(raw) {
  if (!isRecord(raw)) return null;
  const fields = ["inputTokens", "outputTokens", "totalTokens", "cacheReadTokens", "cacheWriteTokens", "reasoningTokens"];
  if (!fields.some((field) => typeof raw[field] === "number" && Number.isFinite(raw[field]) && raw[field] >= 0)) return null;
  const inputTokens = count(raw.inputTokens);
  const cacheReadTokens = count(raw.cacheReadTokens);
  const cacheWriteTokens = count(raw.cacheWriteTokens);
  const outputTokens = count(raw.outputTokens);
  const reasoningTokens = count(raw.reasoningTokens);
  const computed = inputTokens + cacheReadTokens + cacheWriteTokens + outputTokens;
  const totalTokens = typeof raw.totalTokens === "number" && Number.isFinite(raw.totalTokens) && raw.totalTokens >= 0 ? raw.totalTokens : computed;
  return { calls: 1, inputTokens, cacheReadTokens, cacheWriteTokens, outputTokens, reasoningTokens, totalTokens };
}
function sumUsage(parts) {
  if (parts.length === 0) return null;
  let calls = 0;
  let inputTokens = 0;
  let cacheReadTokens = 0;
  let cacheWriteTokens = 0;
  let outputTokens = 0;
  let reasoningTokens = 0;
  let totalTokens = 0;
  for (const part of parts) {
    calls += part.calls;
    inputTokens += part.inputTokens;
    cacheReadTokens += part.cacheReadTokens;
    cacheWriteTokens += part.cacheWriteTokens;
    outputTokens += part.outputTokens;
    reasoningTokens += part.reasoningTokens;
    totalTokens += part.totalTokens;
  }
  return { calls, inputTokens, cacheReadTokens, cacheWriteTokens, outputTokens, reasoningTokens, totalTokens };
}
function parseStoredUsage(raw) {
  if (!isRecord(raw)) return null;
  const required = ["calls", "inputTokens", "outputTokens", "totalTokens"];
  if (required.some((field) => typeof raw[field] !== "number" || !Number.isFinite(raw[field]) || raw[field] < 0)) {
    return null;
  }
  const optional = ["cacheReadTokens", "cacheWriteTokens", "reasoningTokens"];
  for (const field of optional) {
    if (raw[field] !== void 0 && (typeof raw[field] !== "number" || !Number.isFinite(raw[field]) || raw[field] < 0)) {
      return null;
    }
  }
  return {
    calls: raw.calls,
    inputTokens: raw.inputTokens,
    cacheReadTokens: count(raw.cacheReadTokens),
    cacheWriteTokens: count(raw.cacheWriteTokens),
    outputTokens: raw.outputTokens,
    reasoningTokens: count(raw.reasoningTokens),
    totalTokens: raw.totalTokens
  };
}
export {
  parseStoredUsage,
  sumUsage,
  usageFromProvider
};

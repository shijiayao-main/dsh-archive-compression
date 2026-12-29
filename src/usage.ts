// DSH TokenUsage 的归一化、聚合与持久化校验。
// 只做数值处理，不依赖 llm/compressor，便于单独测试。
import type { AiUsage } from "./contracts.js";

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function count(value: unknown): number {
  return typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : 0;
}

/**
 * 把适配器上报的 DSH TokenUsage 归一为一条调用的用量。
 * usage 缺失或没有任何可识别计数时返回 null；上游缺省的可选字段按 0 处理。
 * 该函数不凭空补 token；totalTokens 仅在上游缺失时由各项相加得到。
 */
export function usageFromProvider(raw: unknown): AiUsage | null {
  if (!isRecord(raw)) return null;
  const fields = ["inputTokens", "outputTokens", "totalTokens", "cacheReadTokens", "cacheWriteTokens", "reasoningTokens"] as const;
  if (!fields.some((field) => typeof raw[field] === "number" && Number.isFinite(raw[field] as number) && (raw[field] as number) >= 0)) return null;
  const inputTokens = count(raw.inputTokens);
  const cacheReadTokens = count(raw.cacheReadTokens);
  const cacheWriteTokens = count(raw.cacheWriteTokens);
  const outputTokens = count(raw.outputTokens);
  const reasoningTokens = count(raw.reasoningTokens);
  const computed = inputTokens + cacheReadTokens + cacheWriteTokens + outputTokens;
  const totalTokens = typeof raw.totalTokens === "number" && Number.isFinite(raw.totalTokens) && raw.totalTokens >= 0
    ? raw.totalTokens
    : computed;
  return { calls: 1, inputTokens, cacheReadTokens, cacheWriteTokens, outputTokens, reasoningTokens, totalTokens };
}

/** 汇总多次调用的用量；空数组返回 null。 */
export function sumUsage(parts: readonly AiUsage[]): AiUsage | null {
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

/**
 * 读取持久化记录中的 AiUsage。
 * 旧记录没有该字段时不调用本函数；损坏或缺少核心计数的值返回 null，由调用方决定报错还是忽略。
 */
export function parseStoredUsage(raw: unknown): AiUsage | null {
  if (!isRecord(raw)) return null;
  const required = ["calls", "inputTokens", "outputTokens", "totalTokens"] as const;
  if (required.some((field) => typeof raw[field] !== "number" || !Number.isFinite(raw[field] as number) || (raw[field] as number) < 0)) {
    return null;
  }
  const optional = ["cacheReadTokens", "cacheWriteTokens", "reasoningTokens"] as const;
  for (const field of optional) {
    if (raw[field] !== undefined && (typeof raw[field] !== "number" || !Number.isFinite(raw[field] as number) || (raw[field] as number) < 0)) {
      return null;
    }
  }
  return {
    calls: raw.calls as number,
    inputTokens: raw.inputTokens as number,
    cacheReadTokens: count(raw.cacheReadTokens),
    cacheWriteTokens: count(raw.cacheWriteTokens),
    outputTokens: raw.outputTokens as number,
    reasoningTokens: count(raw.reasoningTokens),
    totalTokens: raw.totalTokens as number,
  };
}

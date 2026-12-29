// 证据预算选择：纯排序/裁剪，不知道 DSH 事件结构，也不调用模型。
// 抽取层只负责给候选打分；这里决定在字符预算内保留哪些候选。

export interface EvidenceCandidate {
  /** 原始顺序（通常为事件 seq），选中后按它还原时间线。 */
  readonly order: number;
  /** 价值分；越高越先进入预算。 */
  readonly priority: number;
  readonly text: string;
}

export interface EvidenceSelection {
  readonly text: string;
  /** 预算选择前的候选总字符数（含候选间换行）。 */
  readonly extractedChars: number;
  /** 预算选择后的字符数。 */
  readonly sentChars: number;
  readonly truncated: boolean;
}

function lengthOf(text: string): number {
  return Array.from(text).length;
}

/**
 * 在 maxChars 内按 priority 降序选候选，再按 order 还原时间线。
 * - 单个候选放不下时跳过它，继续尝试更小的候选，不截断候选内容。
 * - 保留候选之间的 1 个换行字符；预算按 code point 计。
 */
export function selectEvidence(candidates: readonly EvidenceCandidate[], maxChars: number): EvidenceSelection {
  const items = candidates.filter((candidate) => candidate.text.length > 0);
  if (items.length === 0) return { text: "", extractedChars: 0, sentChars: 0, truncated: false };
  const budget = Number.isFinite(maxChars) ? Math.max(0, Math.floor(maxChars)) : 0;
  let extractedChars = 0;
  for (const item of items) extractedChars += lengthOf(item.text);
  extractedChars += items.length - 1;

  const ranked = items
    .map((candidate, index) => ({ candidate, index }))
    .sort((left, right) => right.candidate.priority - left.candidate.priority
      || left.candidate.order - right.candidate.order
      || left.index - right.index);
  const chosen: Array<{ candidate: EvidenceCandidate; index: number }> = [];
  let used = 0;
  for (const entry of ranked) {
    const length = lengthOf(entry.candidate.text);
    const next = used + (chosen.length > 0 ? 1 : 0) + length;
    if (next > budget) continue;
    chosen.push(entry);
    used = next;
  }
  if (chosen.length === 0) {
    return { text: "", extractedChars, sentChars: 0, truncated: true };
  }
  chosen.sort((left, right) => left.candidate.order - right.candidate.order || left.index - right.index);
  const text = chosen.map((entry) => entry.candidate.text).join("\n");
  return {
    text,
    extractedChars,
    sentChars: lengthOf(text),
    truncated: chosen.length < items.length,
  };
}

function lengthOf(text) {
  return Array.from(text).length;
}
function selectEvidence(candidates, maxChars) {
  const items = candidates.filter((candidate) => candidate.text.length > 0);
  if (items.length === 0) return { text: "", extractedChars: 0, sentChars: 0, truncated: false };
  const budget = Number.isFinite(maxChars) ? Math.max(0, Math.floor(maxChars)) : 0;
  let extractedChars = 0;
  for (const item of items) extractedChars += lengthOf(item.text);
  extractedChars += items.length - 1;
  const ranked = items.map((candidate, index) => ({ candidate, index })).sort((left, right) => right.candidate.priority - left.candidate.priority || left.candidate.order - right.candidate.order || left.index - right.index);
  const chosen = [];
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
    truncated: chosen.length < items.length
  };
}
export {
  selectEvidence
};

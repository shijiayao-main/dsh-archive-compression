function truncateCodePoints(text, max, marker = "") {
  const cps = Array.from(text);
  if (cps.length <= max) return text;
  return cps.slice(0, Math.max(0, max)).join("") + marker;
}
function normalizeText(text) {
  return text.replace(/\s+/gu, " ").trim();
}
function textBlocks(content, separator = " ") {
  if (!Array.isArray(content)) return "";
  const pieces = [];
  for (const block of content) {
    if (!block || typeof block !== "object") continue;
    const candidate = block;
    if (candidate.type === "text" && typeof candidate.text === "string") pieces.push(candidate.text);
  }
  return pieces.join(separator);
}
function eventContent(data) {
  if (!data || typeof data !== "object") return void 0;
  if (Array.isArray(data.content)) return data.content;
  if (data.message && typeof data.message === "object" && Array.isArray(data.message.content)) return data.message.content;
  return void 0;
}
export {
  eventContent,
  normalizeText,
  textBlocks,
  truncateCodePoints
};

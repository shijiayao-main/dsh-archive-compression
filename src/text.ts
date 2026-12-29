// 纯文本工具：未触及会话日志语义，供抽取、提示词与标题派生共用，避免模块循环依赖。

export function truncateCodePoints(text: string, max: number, marker = ""): string {
  const cps = Array.from(text);
  if (cps.length <= max) return text;
  return cps.slice(0, Math.max(0, max)).join("") + marker;
}

export function normalizeText(text: string): string {
  return text.replace(/\s+/gu, " ").trim();
}

/** 拼接文本 block；默认用空格，工具结果可传 "\n" 保留行结构。 */
export function textBlocks(content: unknown, separator = " "): string {
  if (!Array.isArray(content)) return "";
  const pieces: string[] = [];
  for (const block of content) {
    if (!block || typeof block !== "object") continue;
    const candidate = block as { type?: unknown; text?: unknown };
    if (candidate.type === "text" && typeof candidate.text === "string") pieces.push(candidate.text);
  }
  return pieces.join(separator);
}

export function eventContent(data: any): unknown {
  if (!data || typeof data !== "object") return undefined;
  if (Array.isArray(data.content)) return data.content;
  if (data.message && typeof data.message === "object" && Array.isArray(data.message.content)) return data.message.content;
  return undefined;
}

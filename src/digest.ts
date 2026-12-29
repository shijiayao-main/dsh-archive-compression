// 确定性抽取、分块、提示词分层与摘要输出解析/规范化（不触网、不调用模型）。
import { createHash } from "node:crypto";
import {
  CHUNK_CHARS,
  MAP_MAX_TOKENS,
  MAX_CHUNKS,
  MAX_DIGEST_ITEM_CHARS,
  TOTAL_INPUT_CHARS,
  type Digest,
  type Level,
} from "./contracts.js";
import { eventContent, normalizeText, textBlocks, truncateCodePoints } from "./text.js";

export { CHUNK_CHARS, MAP_MAX_TOKENS, MAX_CHUNKS, MAX_DIGEST_ITEM_CHARS, TOTAL_INPUT_CHARS };
// 抽取已拆到 session-evidence.ts；继续 re-export，旧调用方与测试无需改 import 路径。
export {
  CAP_ASSISTANT_MESSAGE,
  CAP_TOOL_CALL,
  CAP_TOOL_RESULT,
  CAP_USER_MESSAGE,
  TOOL_RESULT_HEAD,
  TOOL_RESULT_TAIL,
  TRUNCATED_MARKER,
  extractSessionInput,
  extractSessionInputDetailed,
} from "./session-evidence.js";
export type { ExtractedInput } from "./session-evidence.js";
export { normalizeText, truncateCodePoints } from "./text.js";

export const DIGEST_MESSAGE_PREFIX = "【归档压缩摘要】";
/** 旧版 96k 头尾截断标记；当前按价值预算选择，不再写入该标记。保留常量兼容旧调用方。 */
export const TOTAL_TRUNCATED_MARKER = "\n…[中间部分已截断]…\n";
export const UNNAMED_SESSION_TITLE = "未命名会话";
export const TITLE_MAX_CHARS = 200;
export const FIRST_USER_TITLE_CHARS = 50;

export const JSON_SYSTEM = [
  "你是 DSH 会话归档压缩器。你的任务是把归档会话内容压缩为可长期保留的摘要。",
  "规则：",
  "1. 只输出一个 JSON 对象；不要 Markdown 代码围栏，不要额外解释。",
  "2. 不得编造输入中不存在的事实、文件路径、决定或偏好。",
  "3. 必须保留：关键决策、处理过程要点、涉及文件路径、用户偏好、未完成事项。",
  "4. 必须丢弃：寒暄、重复内容、工具原始输出、长日志正文。",
  "5. JSON 键固定为 summary, facts, decisions, files, preferences, openItems；summary 是字符串，其余是字符串数组。所有键都必须出现；没有内容时输出空数组 []，不能省略键或输出 null。",
  "6. 使用会话的主要语言（通常是中文）。",
].join("\n");

export const MAP_SYSTEM = [
  "你是 DSH 会话归档压缩器。你的任务是把一段归档会话片段压缩为可合并的要点列表。",
  "规则：",
  "1. 只输出纯文本要点列表，每行一条以 \"- \" 开头；不要 JSON，不要 Markdown 代码围栏，不要额外解释。",
  "2. 不得编造输入中不存在的事实、文件路径、决定或偏好。",
  "3. 必须保留：关键决策、处理过程要点、涉及文件路径、用户偏好、未完成事项。",
  "4. 必须丢弃：寒暄、重复内容、工具原始输出、长日志正文。",
  "5. 总长度不超过 400 token；使用会话的主要语言（通常是中文）。",
].join("\n");

export interface LevelSpec {
  readonly level: 2 | 3 | 4 | 5;
  readonly granularity: "week" | "month" | "quarter" | "year";
  readonly maxTokens: number;
  readonly summaryMax: number;
  readonly limits: { readonly facts: number; readonly decisions: number; readonly files: number; readonly preferences: number; readonly openItems: number };
  readonly instruction: string;
}

export const LEVEL_INSTRUCTIONS: Record<2 | 3 | 4 | 5, string> = {
  2: "级别 L2（周桶·轻摘要）：summary 约 200–400 字，facts ≤ 10 条，decisions ≤ 5 条，files ≤ 8 条，preferences ≤ 5 条，openItems ≤ 5 条。",
  3: "级别 L3（月桶·中摘要）：summary 约 100–200 字，facts ≤ 6 条，decisions ≤ 4 条，files ≤ 6 条，preferences ≤ 4 条，openItems ≤ 4 条。",
  4: "级别 L4（季桶·重摘要）：summary 约 50–100 字，facts ≤ 4 条，decisions ≤ 2 条，files ≤ 3 条，preferences ≤ 2 条，openItems ≤ 2 条。",
  5: "级别 L5（年桶·极简）：summary 约 30–60 字，facts ≤ 2 条，decisions ≤ 1 条，files ≤ 2 条，preferences ≤ 1 条，openItems ≤ 2 条。",
};

export const LEVEL_SPECS: Record<2 | 3 | 4 | 5, LevelSpec> = {
  // 输出预算也是推理 token 与正文 token 的总上限；实测模型在最低档也会偶发推理，
  // 因此预留足够 headroom，避免正文写到一半被 maxTokens 截断。
  2: { level: 2, granularity: "week", maxTokens: 8192, summaryMax: 2000, limits: { facts: 10, decisions: 5, files: 8, preferences: 5, openItems: 5 }, instruction: LEVEL_INSTRUCTIONS[2] },
  3: { level: 3, granularity: "month", maxTokens: 6144, summaryMax: 1200, limits: { facts: 6, decisions: 4, files: 6, preferences: 4, openItems: 4 }, instruction: LEVEL_INSTRUCTIONS[3] },
  4: { level: 4, granularity: "quarter", maxTokens: 4096, summaryMax: 600, limits: { facts: 4, decisions: 2, files: 3, preferences: 2, openItems: 2 }, instruction: LEVEL_INSTRUCTIONS[4] },
  5: { level: 5, granularity: "year", maxTokens: 3072, summaryMax: 300, limits: { facts: 2, decisions: 1, files: 2, preferences: 1, openItems: 2 }, instruction: LEVEL_INSTRUCTIONS[5] },
};

export function levelSpec(level: Level): LevelSpec | null {
  if (level === 2 || level === 3 || level === 4 || level === 5) return LEVEL_SPECS[level];
  return null;
}

export function granularityForLevel(level: Level): "none" | "day" | "week" | "month" | "quarter" | "year" {
  switch (level) {
    case 1: return "day";
    case 2: return "week";
    case 3: return "month";
    case 4: return "quarter";
    case 5: return "year";
    default: return "none";
  }
}

export function sha256Hex(input: string | Buffer | Uint8Array): string {
  return createHash("sha256").update(input).digest("hex");
}

function hardSplit(text: string, chunkChars: number): string[] {
  const cps = Array.from(text);
  const pieces: string[] = [];
  for (let index = 0; index < cps.length; index += chunkChars) {
    pieces.push(cps.slice(index, index + chunkChars).join(""));
  }
  return pieces;
}

export function splitIntoChunks(text: string, chunkChars = CHUNK_CHARS): string[] {
  if (typeof text !== "string" || text.trim() === "") return [];
  const segments = text.split("\n");
  const chunks: string[] = [];
  let current = "";
  let currentLen = 0;
  const flush = () => {
    if (current !== "") chunks.push(current);
    current = "";
    currentLen = 0;
  };
  for (const segment of segments) {
    const segLen = Array.from(segment).length;
    if (segLen > chunkChars) {
      flush();
      const pieces = hardSplit(segment, chunkChars);
      for (let index = 0; index < pieces.length - 1; index += 1) chunks.push(pieces[index]!);
      current = pieces[pieces.length - 1] ?? "";
      currentLen = Array.from(current).length;
      continue;
    }
    const nextLen = current === "" ? segLen : currentLen + 1 + segLen;
    if (current !== "" && nextLen > chunkChars) flush();
    if (current === "") {
      current = segment;
      currentLen = segLen;
    } else {
      current += `\n${segment}`;
      currentLen = nextLen;
    }
  }
  flush();
  if (chunks.length > MAX_CHUNKS) {
    // 设计保证总输入 ≤ 96k 时块数 ≤ 8；若行边界导致碎片化，尾部合并以保持 map 调用上界。
    const head = chunks.slice(0, MAX_CHUNKS - 1);
    const tail = chunks.slice(MAX_CHUNKS - 1).join("\n");
    return [...head, tail];
  }
  return chunks;
}

// 大上下文路由的一次性摘要策略。字符数按码点计；这里用每个字符 1.5 token 的保守上限
// 估算输入 token，再为系统指令/元数据留出固定余量，只使用上下文窗口的 75%。
export const SINGLE_CALL_TOKENS_PER_CHAR = 1.5;
export const SINGLE_CALL_PROMPT_OVERHEAD_TOKENS = 4096;
export const SINGLE_CALL_CONTEXT_RATIO = 0.75;

export interface SingleCallDecision {
  readonly extractedChars: number;
  readonly contextWindow?: number | null;
  readonly maxOutputTokens: number;
}

/** 抽取文本能否在保留输出预算与安全余量后，一次性放进模型上下文。 */
export function canUseSingleCall(input: SingleCallDecision): boolean {
  const { extractedChars, contextWindow, maxOutputTokens } = input;
  if (!Number.isFinite(extractedChars) || extractedChars <= 0) return false;
  if (!Number.isFinite(maxOutputTokens) || maxOutputTokens <= 0) return false;
  if (typeof contextWindow !== "number" || !Number.isFinite(contextWindow) || contextWindow <= 0) return false;
  const estimatedInputTokens = Math.ceil(extractedChars * SINGLE_CALL_TOKENS_PER_CHAR);
  const requiredTokens = estimatedInputTokens + maxOutputTokens + SINGLE_CALL_PROMPT_OVERHEAD_TOKENS;
  return requiredTokens <= Math.floor(contextWindow * SINGLE_CALL_CONTEXT_RATIO);
}

export function buildMetadataBlock(input: { projectTitle: string; title: string; activityAt: number; level: Level }): string {
  return [
    "【会话元数据】",
    `项目：${input.projectTitle}`,
    `会话标题：${input.title}`,
    `归档时间：${new Date(input.activityAt).toISOString()}`,
    `当前级别：L${input.level}（${granularityForLevel(input.level)}）`,
  ].join("\n");
}

export interface ReduceInputParts {
  readonly level: Level;
  readonly projectTitle: string;
  readonly title: string;
  readonly activityAt: number;
  readonly digestInput?: string | null;
  readonly chunk?: string;
  readonly mapSummaries?: string | null;
}

export function buildReduceInput(parts: ReduceInputParts): string {
  const spec = levelSpec(parts.level);
  const sections: string[] = [];
  sections.push(spec?.instruction ?? LEVEL_INSTRUCTIONS[2]);
  sections.push(buildMetadataBlock({ projectTitle: parts.projectTitle, title: parts.title, activityAt: parts.activityAt, level: parts.level }));
  if (typeof parts.digestInput === "string" && parts.digestInput.length > 0) {
    sections.push("【上一级摘要】");
    sections.push(parts.digestInput);
    sections.push("请在此基础上按当前级别进一步压缩，不要编造新信息");
  }
  sections.push("【会话内容】");
  sections.push(parts.mapSummaries ?? parts.chunk ?? "");
  return sections.join("\n");
}

export function buildMapInstruction(index: number, count: number): string {
  return `下面是同一会话的第 ${index}/${count} 段内容。请按系统指令压缩为不超过 400 token 的纯文本要点列表，保留决策、过程、文件路径、用户偏好、未完成事项；丢弃寒暄、重复与工具原始输出；不要编造。`;
}

export function buildMapInput(parts: {
  readonly level: Level;
  readonly projectTitle: string;
  readonly title: string;
  readonly activityAt: number;
  readonly chunk: string;
  readonly index: number;
  readonly count: number;
}): string {
  return [
    buildMapInstruction(parts.index, parts.count),
    buildMetadataBlock({ projectTitle: parts.projectTitle, title: parts.title, activityAt: parts.activityAt, level: parts.level }),
    `【会话片段】（第 ${parts.index}/${parts.count} 段）`,
    parts.chunk,
  ].join("\n");
}

export function systemForCall(callKind: "json" | "map"): string {
  return callKind === "map" ? MAP_SYSTEM : JSON_SYSTEM;
}

export const DIGEST_LIST_KEYS = ["facts", "decisions", "files", "preferences", "openItems"] as const;
export type DigestListKey = (typeof DIGEST_LIST_KEYS)[number];

export class DigestOutputError extends Error {
  readonly code = "INVALID_OUTPUT";
  constructor(message: string) {
    super(message);
    this.name = "DigestOutputError";
  }
}

export function parseDigestJson(text: string): unknown {
  let body = String(text ?? "").trim();
  if (body.startsWith("```")) {
    const lines = body.split("\n");
    lines.shift();
    if (lines.length > 0 && lines[lines.length - 1]!.trim().startsWith("```")) lines.pop();
    body = lines.join("\n").trim();
  }
  const start = body.indexOf("{");
  const end = body.lastIndexOf("}");
  if (start < 0 || end < start) throw new DigestOutputError("模型输出中未找到 JSON 对象");
  const slice = body.slice(start, end + 1);
  let parsed: unknown;
  try {
    parsed = JSON.parse(slice);
  } catch {
    throw new DigestOutputError("模型输出不是合法 JSON");
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    throw new DigestOutputError("模型输出不是 JSON 对象");
  }
  return parsed;
}

export function normalizeDigest(raw: unknown, level: Level, title = ""): Digest {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) throw new DigestOutputError("摘要不是对象");
  const record = raw as Record<string, unknown>;
  if (typeof record.summary !== "string" || record.summary.trim() === "") {
    throw new DigestOutputError("summary 必须为非空字符串");
  }
  const spec = levelSpec(level);
  const summaryMax = spec?.summaryMax ?? 1200;
  const limits = spec?.limits ?? { facts: 6, decisions: 4, files: 6, preferences: 4, openItems: 4 };
  const summary = truncateCodePoints(record.summary.trim(), summaryMax);
  const lists: Record<DigestListKey, string[]> = { facts: [], decisions: [], files: [], preferences: [], openItems: [] };
  for (const key of DIGEST_LIST_KEYS) {
    const value = record[key];
    // 必需字段必须显式输出；缺失/类型错误都 fail-closed，绝不能用空数组静默丢内容。
    if (value === undefined || value === null) throw new DigestOutputError(`${key} 缺失，必须为字符串数组`);
    if (!Array.isArray(value)) throw new DigestOutputError(`${key} 必须为字符串数组`);
    const cleaned: string[] = [];
    for (const item of value) {
      if (typeof item !== "string") throw new DigestOutputError(`${key} 只能包含字符串`);
      const trimmed = item.trim();
      if (trimmed === "") continue;
      cleaned.push(truncateCodePoints(trimmed, MAX_DIGEST_ITEM_CHARS - 1, "…"));
    }
    lists[key] = cleaned.slice(0, limits[key]);
  }
  return {
    title,
    summary,
    facts: lists.facts,
    decisions: lists.decisions,
    files: lists.files,
    preferences: lists.preferences,
    openItems: lists.openItems,
  };
}

export function parseDigestOutput(text: string, level: Level, title = ""): Digest {
  return normalizeDigest(parseDigestJson(text), level, title);
}

export function canonicalDigestJson(digest: Digest): string {
  return JSON.stringify({
    title: digest.title,
    summary: digest.summary,
    facts: digest.facts,
    decisions: digest.decisions,
    files: digest.files,
    preferences: digest.preferences,
    openItems: digest.openItems,
  });
}

export function digestHashOf(digest: Digest): string {
  return sha256Hex(canonicalDigestJson(digest));
}

export function renderDigestText(digest: Digest, level: Level): string {
  const list = (title: string, items: readonly string[]): string[] => {
    const header = `${title}：`;
    if (!items || items.length === 0) return [header, "（无）"];
    return [header, ...items.map((item) => `- ${item}`)];
  };
  return [
    DIGEST_MESSAGE_PREFIX,
    `级别：L${level}`,
    `标题：${digest.title}`,
    `摘要：${digest.summary}`,
    ...list("要点", digest.facts),
    ...list("决策", digest.decisions),
    ...list("涉及文件", digest.files),
    ...list("偏好", digest.preferences),
    ...list("未完成", digest.openItems),
  ].join("\n");
}

export interface DeriveTitleInput {
  readonly events?: readonly any[];
  readonly latestTitleEvent?: any;
  readonly firstHumanUserText?: string | null;
}

function titleText(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  return trimmed === "" ? null : trimmed;
}

export function deriveTitle(input: DeriveTitleInput | readonly any[]): string {
  const params: DeriveTitleInput = Array.isArray(input) ? { events: input } : (input as DeriveTitleInput);
  const events = Array.isArray(params.events) ? params.events : [];
  let titleEvent = params.latestTitleEvent;
  if (!titleEvent) {
    for (let index = events.length - 1; index >= 0; index -= 1) {
      const event = events[index];
      if (event && event.type === "session/title" && titleText(event.data?.title)) {
        titleEvent = event;
        break;
      }
    }
  }
  const fromEvent = titleText(titleEvent?.data?.title);
  if (fromEvent) return truncateCodePoints(fromEvent, TITLE_MAX_CHARS);
  let humanText = titleText(params.firstHumanUserText);
  if (!humanText) {
    for (const event of events) {
      if (!event || event.type !== "user/message") continue;
      if (event.data?.source?.kind !== "user") continue;
      const text = normalizeText(textBlocks(eventContent(event.data)));
      if (text) {
        humanText = text;
        break;
      }
    }
  }
  if (humanText) return truncateCodePoints(normalizeText(humanText), FIRST_USER_TITLE_CHARS);
  return UNNAMED_SESSION_TITLE;
}

// DSH 会话事件 → 结构化证据候选 → 预算内输入文本。
// 这里懂 DSH 事件与工具参数形状；预算选择在 evidence.ts；提示词/解析仍在 digest.ts。
import { TOTAL_INPUT_CHARS } from "./contracts.js";
import { selectEvidence, type EvidenceCandidate } from "./evidence.js";
import { eventContent, normalizeText, textBlocks, truncateCodePoints } from "./text.js";

export const CAP_USER_MESSAGE = 4000;
export const CAP_ASSISTANT_MESSAGE = 2000;
export const CAP_FINAL_ASSISTANT_MESSAGE = 4000;
export const CAP_TOOL_CALL = 200;
export const CAP_TOOL_RESULT = 300;
export const TOOL_RESULT_HEAD = 120;
export const TOOL_RESULT_TAIL = 120;
export const TRUNCATED_MARKER = "…[截断]";

export const CAP_TOOL_DESCRIPTION = 120;
export const CAP_TOOL_COMMAND = 180;
export const CAP_TOOL_PATH = 220;
export const CAP_READ_EXCERPT = 180;
/** 默认输入预算（按 code point 计；不是 token）。真实 token 由 usage.ts 记录。 */
export const DEFAULT_EVIDENCE_BUDGET_CHARS = 40_000;

export interface ExtractedInput {
  readonly text: string;
  readonly extractedChars: number;
  readonly sentChars: number;
  readonly truncated: boolean;
}

export interface ExtractSessionInputOptions {
  /** 发送给模型的字符预算；默认 DEFAULT_EVIDENCE_BUDGET_CHARS，硬上限 TOTAL_INPUT_CHARS。 */
  readonly maxChars?: number;
}

const SKIP_EXACT = new Set([
  "system/message",
  "command/run",
  "session/end-seed",
  "subagent/catalog",
  "session/title",
]);
const SKIP_PREFIXES = [
  "request/",
  "job/",
  "turn/",
  "step/",
  "permission/",
  "sandbox/",
  "approval/",
  "compaction/",
  "plugin:",
];

const ERROR_LINE_PATTERN = /(?:^|\b)(?:ERROR|FATAL|FAILED|FAILURE|Exception|Traceback|AssertionError|TypeError|ReferenceError|SyntaxError)(?:\b|:)|No such file or directory|cannot access|command not found|permission denied|exit code [1-9]|^E\d+\b|^not ok\b/i;
const TEST_LINE_PATTERN = /\bTests?\s*:\s*\d+|Test Files?\s*:\s*\d+|\b\d+\s+(?:passed|failed|failing)\b|passing.*failing|测试.*(?:通过|失败)/i;

type ToolKind = "bash" | "read" | "write" | "edit" | "skill" | "generic";

interface ResultSummary {
  readonly text: string;
  readonly error: boolean;
  readonly errorSignal: boolean;
  readonly testSignal: boolean;
}

interface ToolResultFacts {
  readonly raw: string;
  readonly normalizedLines: string[];
  readonly meta: Record<string, unknown> | null;
  readonly isError: boolean;
  readonly errorSignal: boolean;
  readonly testSignal: boolean;
}

function eventSeq(event: any): number {
  return typeof event?.seq === "number" ? event.seq : 0;
}

function capText(text: string, max: number): string {
  return truncateCodePoints(text, max, TRUNCATED_MARKER);
}

function capField(text: string, max: number): string {
  return truncateCodePoints(normalizeText(text), max, TRUNCATED_MARKER);
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return typeof value === "object" && value !== null && !Array.isArray(value) ? value as Record<string, unknown> : null;
}

function parseToolArgs(raw: unknown): unknown {
  if (typeof raw !== "string") return raw;
  const trimmed = raw.trim();
  if (!trimmed) return undefined;
  try {
    return JSON.parse(trimmed);
  } catch {
    return raw;
  }
}

function stringField(record: Record<string, unknown> | null, ...keys: readonly string[]): string | null {
  if (!record) return null;
  for (const key of keys) {
    const value = record[key];
    if (typeof value === "string" && value.length > 0) return value;
  }
  return null;
}

function numberField(record: Record<string, unknown> | null, ...keys: readonly string[]): number | null {
  if (!record) return null;
  for (const key of keys) {
    const value = record[key];
    if (typeof value === "number" && Number.isFinite(value)) return value;
  }
  return null;
}

function lengthOfText(value: unknown): number | null {
  if (typeof value !== "string") return null;
  return Array.from(value).length;
}

function pathFromArgs(record: Record<string, unknown> | null): string | null {
  return stringField(record, "file_path", "filePath", "path", "target_file", "filename");
}

function toolKind(name: string): ToolKind {
  switch (name) {
    case "bash": return "bash";
    case "read": return "read";
    case "write": return "write";
    case "edit": return "edit";
    case "skill": return "skill";
    default: return "generic";
  }
}

/** 从 bash 命令中移除 here-doc 正文，保留命令行本身。 */
export function stripHeredocBodies(command: string): string {
  const lines = command.split(/\r?\n/);
  const kept: string[] = [];
  let delimiter: string | null = null;
  for (const line of lines) {
    if (delimiter !== null) {
      if (line.trim() === delimiter) delimiter = null;
      continue;
    }
    kept.push(line);
    const match = line.match(/<<-?\s*['"]?([A-Za-z_][A-Za-z0-9_]*)['"]?\s*$/);
    if (match) delimiter = match[1]!;
  }
  return kept.join("\n");
}

function genericCall(name: string, args: unknown): string {
  let argsText: string;
  try {
    argsText = JSON.stringify(args ?? null) ?? "null";
  } catch {
    argsText = "null";
  }
  return capText(`${name}(${argsText})`, CAP_TOOL_CALL);
}

function summarizeToolCall(name: string, parsedArgs: unknown): string {
  const kind = toolKind(name);
  const args = asRecord(parsedArgs);
  if (kind === "bash") {
    if (!args && typeof parsedArgs === "string") {
      return `bash · cmd: ${capField(parsedArgs, CAP_TOOL_COMMAND)}`;
    }
    if (!args) return "bash";
    const description = stringField(args, "description", "title");
    const command = stringField(args, "command", "cmd");
    const parts: string[] = [];
    if (description) parts.push(`desc: ${capField(description, CAP_TOOL_DESCRIPTION)}`);
    if (command) {
      const cleaned = normalizeText(stripHeredocBodies(command));
      if (cleaned) parts.push(`cmd: ${capField(cleaned, CAP_TOOL_COMMAND)}`);
    }
    return parts.length > 0 ? `bash · ${parts.join(" · ")}` : "bash";
  }
  if (kind === "read") {
    if (!args) return "read";
    const path = pathFromArgs(args);
    const offset = numberField(args, "offset", "start");
    const limit = numberField(args, "limit", "lines");
    const parts: string[] = [];
    if (path) parts.push(`path: ${capField(path, CAP_TOOL_PATH)}`);
    if (offset !== null) parts.push(`offset: ${offset}`);
    if (limit !== null) parts.push(`limit: ${limit}`);
    return parts.length > 0 ? `read · ${parts.join(" · ")}` : "read";
  }
  if (kind === "write") {
    if (!args) return "write";
    const path = pathFromArgs(args);
    const contentChars = lengthOfText(args.content);
    const parts: string[] = [];
    if (path) parts.push(`path: ${capField(path, CAP_TOOL_PATH)}`);
    if (contentChars !== null) parts.push(`contentChars: ${contentChars}`);
    return parts.length > 0 ? `write · ${parts.join(" · ")}` : "write";
  }
  if (kind === "edit") {
    if (!args) return "edit";
    const path = pathFromArgs(args);
    const oldChars = lengthOfText(args.old_string ?? args.oldText);
    const newChars = lengthOfText(args.new_string ?? args.newText);
    const parts: string[] = [];
    if (path) parts.push(`path: ${capField(path, CAP_TOOL_PATH)}`);
    if (oldChars !== null) parts.push(`oldChars: ${oldChars}`);
    if (newChars !== null) parts.push(`newChars: ${newChars}`);
    return parts.length > 0 ? `edit · ${parts.join(" · ")}` : "edit";
  }
  if (kind === "skill") {
    const skillName = args ? stringField(args, "name", "skill") : null;
    return skillName ? `skill · name: ${capField(skillName, 80)}` : "skill";
  }
  return genericCall(name, parsedArgs);
}

function isSignalLine(line: string): boolean {
  return ERROR_LINE_PATTERN.test(line) || TEST_LINE_PATTERN.test(line);
}

function isErrorSignalLine(line: string): boolean {
  return ERROR_LINE_PATTERN.test(line);
}

function isTestSignalLine(line: string): boolean {
  return TEST_LINE_PATTERN.test(line);
}

function excerptResult(raw: string): string {
  if (!raw) return "";
  const flat = normalizeText(raw);
  if (!flat) return "";
  if (Array.from(flat).length <= CAP_TOOL_RESULT) return flat;
  const lines = raw.split(/\r?\n/).map((line) => normalizeText(line)).filter((line) => line.length > 0);
  if (lines.length === 0) return capText(flat, CAP_TOOL_RESULT);
  const picked: string[] = [];
  const add = (line: string): void => {
    const clipped = truncateCodePoints(line, Math.max(80, Math.floor(CAP_TOOL_RESULT / 2)), TRUNCATED_MARKER);
    if (clipped && !picked.includes(clipped)) picked.push(clipped);
  };
  for (const line of lines.slice(0, 2)) add(line);
  for (const line of lines.filter(isSignalLine).slice(0, 2)) add(line);
  for (const line of lines.slice(-2)) add(line);
  return capText(picked.join(" … "), CAP_TOOL_RESULT);
}

function resultFactsOf(result: any): ToolResultFacts {
  const data = result?.data ?? {};
  const raw = textBlocks(eventContent(data), "\n");
  const normalizedLines = raw.split(/\r?\n/).map((line) => normalizeText(line)).filter((line) => line.length > 0);
  const meta = asRecord(data.meta);
  const isError = data?.message?.isError === true;
  return {
    raw,
    normalizedLines,
    meta,
    isError,
    errorSignal: normalizedLines.some(isErrorSignalLine),
    testSignal: normalizedLines.some(isTestSignalLine),
  };
}

function readMetaSummary(facts: ToolResultFacts): string | null {
  const meta = facts.meta;
  if (!meta) return null;
  const offset = numberField(meta, "offset");
  const total = numberField(meta, "totalLines");
  const linesValue = meta.lines;
  let lineCount: number | null = null;
  if (Array.isArray(linesValue)) lineCount = linesValue.length;
  else if (typeof linesValue === "number" && Number.isFinite(linesValue)) lineCount = linesValue;
  const lang = stringField(meta, "lang", "language");
  const parts: string[] = [];
  if (lineCount !== null && lineCount > 0) {
    if (offset !== null) parts.push(`lines: ${offset}-${offset + lineCount - 1}${total !== null ? `/${total}` : ""}`);
    else parts.push(`lines: ${lineCount}${total !== null ? `/${total}` : ""}`);
  } else if (total !== null) {
    parts.push(`totalLines: ${total}`);
  }
  if (lang) parts.push(`lang: ${lang}`);
  return parts.length > 0 ? parts.join(" · ") : null;
}

function editMetaSummary(facts: ToolResultFacts): string | null {
  const meta = facts.meta;
  if (!meta) return null;
  const parts: string[] = [];
  const operation = stringField(meta, "operation");
  if (operation) parts.push(`operation: ${operation}`);
  if (Array.isArray(meta.diffs)) parts.push(`diffs: ${meta.diffs.length}`);
  else if (typeof meta.diffs === "number" && Number.isFinite(meta.diffs)) parts.push(`diffs: ${meta.diffs}`);
  return parts.length > 0 ? parts.join(" · ") : null;
}

function summarizeToolResult(name: string, facts: ToolResultFacts): ResultSummary {
  const kind = toolKind(name);
  const errorText = facts.isError ? excerptResult(facts.raw) || "(error)" : "";
  if (kind === "read") {
    if (facts.isError) return { text: `error: ${errorText}`, error: true, errorSignal: true, testSignal: false };
    const metaSummary = readMetaSummary(facts);
    const excerpt = excerptResult(facts.raw);
    const parts: string[] = [];
    if (metaSummary) parts.push(metaSummary);
    if (excerpt) parts.push(`excerpt: ${truncateCodePoints(excerpt, CAP_READ_EXCERPT, TRUNCATED_MARKER)}`);
    if (parts.length > 0) return { text: parts.join(" · "), error: false, errorSignal: false, testSignal: false };
    return { text: excerpt ? `output: ${excerpt}` : "", error: false, errorSignal: false, testSignal: false };
  }
  if (kind === "write" || kind === "edit") {
    if (facts.isError) return { text: `error: ${errorText}`, error: true, errorSignal: true, testSignal: false };
    const metaSummary = editMetaSummary(facts);
    if (metaSummary) return { text: metaSummary, error: false, errorSignal: false, testSignal: false };
    const excerpt = excerptResult(facts.raw);
    return { text: excerpt ? `output: ${excerpt}` : "", error: false, errorSignal: false, testSignal: false };
  }
  if (kind === "bash") {
    if (facts.isError) return { text: `error: ${errorText}`, error: true, errorSignal: true, testSignal: facts.testSignal };
    const excerpt = excerptResult(facts.raw);
    return { text: excerpt ? `output: ${excerpt}` : "", error: false, errorSignal: facts.errorSignal, testSignal: facts.testSignal };
  }
  if (kind === "skill") {
    // skill 的结果通常是技能说明正文，不是会话结论；只保留调用事实，避免把整段说明送入摘要。
    if (facts.isError) return { text: `error: ${errorText}`, error: true, errorSignal: true, testSignal: false };
    return { text: "", error: false, errorSignal: false, testSignal: false };
  }
  if (facts.isError) return { text: `error: ${errorText}`, error: true, errorSignal: true, testSignal: facts.testSignal };
  const excerpt = excerptResult(facts.raw);
  return { text: excerpt ? `output: ${excerpt}` : "", error: false, errorSignal: facts.errorSignal, testSignal: facts.testSignal };
}

function toolPriority(name: string, result: ResultSummary | null): number {
  if (result?.error || result?.errorSignal) return 90;
  if (result?.testSignal) return 80;
  if (name === "write" || name === "edit") return 75;
  if (name === "read") return 62;
  if (name === "bash") return 55;
  if (name === "skill") return 35;
  return 45;
}

function buildToolCallCandidate(call: any, result: any | undefined): EvidenceCandidate | null {
  const data = call?.data ?? {};
  const rawName = typeof data.name === "string" && data.name.length > 0 ? data.name : "tool";
  const name = rawName.slice(0, 80);
  const parsedArgs = parseToolArgs(data.arguments);
  const resultSummary = result ? summarizeToolResult(name, resultFactsOf(result)) : null;
  const callSummary = summarizeToolCall(name, parsedArgs);
  if (!callSummary && !resultSummary?.text) return null;
  const seq = eventSeq(call);
  const prefix = result ? `[#${seq}→${eventSeq(result)} tool]` : `[#${seq} tool/call]`;
  const body = resultSummary?.text ? `${callSummary} → ${resultSummary.text}` : callSummary;
  return {
    order: seq,
    priority: toolPriority(name, resultSummary),
    text: `${prefix} ${body}`,
  };
}

function unpairedResultText(result: any): string {
  const facts = resultFactsOf(result);
  if (facts.isError) {
    const excerpt = excerptResult(facts.raw);
    return `[#${eventSeq(result)} tool/result] error: ${excerpt || "(error)"}`;
  }
  const text = normalizeText(textBlocks(eventContent(result?.data), " "));
  if (!text) return "";
  const cps = Array.from(text);
  const body = cps.length > TOOL_RESULT_HEAD + TOOL_RESULT_TAIL
    ? `${cps.slice(0, TOOL_RESULT_HEAD).join("")}…${cps.slice(-TOOL_RESULT_TAIL).join("")}`
    : text;
  return `[#${eventSeq(result)} tool/result] ${capText(body, CAP_TOOL_RESULT)}`;
}

function pairedResultCallId(data: any): string | null {
  const id = data?.message?.toolCallId ?? data?.message?.tool_call_id ?? data?.toolCallId ?? data?.callId;
  return typeof id === "string" && id.length > 0 ? id : null;
}

function toolCallIdOf(data: any): string | null {
  return typeof data?.callId === "string" && data.callId.length > 0 ? data.callId : null;
}

function assistantTurnKey(data: any): string | null {
  const turn = data?.turn;
  if (typeof turn === "number" && Number.isFinite(turn)) return `n:${turn}`;
  if (typeof turn === "string" && turn.length > 0) return `s:${turn}`;
  return null;
}

function finalAssistantEvents(ordered: readonly any[]): Set<object> {
  const lastByTurn = new Map<string, object>();
  for (const event of ordered) {
    if (event?.type !== "assistant/message") continue;
    const text = normalizeText(textBlocks(eventContent(event.data ?? {})));
    if (!text) continue;
    const key = assistantTurnKey(event.data ?? {});
    if (key) lastByTurn.set(key, event);
  }
  return new Set(lastByTurn.values());
}

export function extractSessionInputDetailed(events: readonly any[], _header?: unknown, options: ExtractSessionInputOptions = {}): ExtractedInput {
  if (!Array.isArray(events) || events.length === 0) return { text: "", extractedChars: 0, sentChars: 0, truncated: false };
  const ordered = events.filter((event) => event && typeof event === "object");
  ordered.sort((left, right) => eventSeq(left) - eventSeq(right));
  const finalAssistant = finalAssistantEvents(ordered);

  const callsById = new Map<string, any>();
  const resultsByCallId = new Map<string, any>();
  for (const event of ordered) {
    if (event.type !== "tool/call") continue;
    const id = toolCallIdOf(event.data ?? {});
    if (id && !callsById.has(id)) callsById.set(id, event);
  }
  for (const event of ordered) {
    if (event.type !== "tool/result") continue;
    const id = pairedResultCallId(event.data ?? {});
    if (id && callsById.has(id) && !resultsByCallId.has(id)) resultsByCallId.set(id, event);
  }
  const pairedResultEvents = new Set<object>(resultsByCallId.values());

  const candidates: EvidenceCandidate[] = [];
  for (const event of ordered) {
    const type = typeof event.type === "string" ? event.type : "";
    if (SKIP_EXACT.has(type) || SKIP_PREFIXES.some((prefix) => type.startsWith(prefix))) continue;
    const seq = eventSeq(event);
    const data = event.data ?? {};
    if (type === "user/message") {
      if (data?.source?.kind !== "user") continue;
      const text = normalizeText(textBlocks(eventContent(data)));
      if (!text) continue;
      candidates.push({ order: seq, priority: 100, text: `[#${seq} user/message] ${capText(text, CAP_USER_MESSAGE)}` });
    } else if (type === "assistant/message") {
      const text = normalizeText(textBlocks(eventContent(data)));
      if (!text) continue;
      const isFinal = finalAssistant.has(event);
      candidates.push({
        order: seq,
        priority: isFinal ? 98 : 88,
        text: `[#${seq} assistant/message] ${capText(text, isFinal ? CAP_FINAL_ASSISTANT_MESSAGE : CAP_ASSISTANT_MESSAGE)}`,
      });
    } else if (type === "tool/call") {
      const id = toolCallIdOf(data);
      const candidate = buildToolCallCandidate(event, id ? resultsByCallId.get(id) : undefined);
      if (candidate) candidates.push(candidate);
    } else if (type === "tool/result") {
      if (pairedResultEvents.has(event)) continue;
      const text = unpairedResultText(event);
      if (!text) continue;
      const facts = resultFactsOf(event);
      candidates.push({ order: seq, priority: facts.isError ? 85 : 40, text });
    }
  }

  const defaultBudget = DEFAULT_EVIDENCE_BUDGET_CHARS;
  const requested = typeof options.maxChars === "number" && Number.isFinite(options.maxChars) ? options.maxChars : defaultBudget;
  const budget = Math.min(TOTAL_INPUT_CHARS, Math.max(0, Math.floor(requested)));
  const selected = selectEvidence(candidates, budget);
  return { text: selected.text, extractedChars: selected.extractedChars, sentChars: selected.sentChars, truncated: selected.truncated };
}

export function extractSessionInput(events: readonly any[], header?: unknown, options: ExtractSessionInputOptions = {}): string {
  return extractSessionInputDetailed(events, header, options).text;
}

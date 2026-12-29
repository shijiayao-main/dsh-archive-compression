import { TOTAL_INPUT_CHARS } from "./contracts.js";
import { selectEvidence } from "./evidence.js";
import { eventContent, normalizeText, textBlocks, truncateCodePoints } from "./text.js";
const CAP_USER_MESSAGE = 4e3;
const CAP_ASSISTANT_MESSAGE = 2e3;
const CAP_FINAL_ASSISTANT_MESSAGE = 4e3;
const CAP_TOOL_CALL = 200;
const CAP_TOOL_RESULT = 300;
const TOOL_RESULT_HEAD = 120;
const TOOL_RESULT_TAIL = 120;
const TRUNCATED_MARKER = "\u2026[\u622A\u65AD]";
const CAP_TOOL_DESCRIPTION = 120;
const CAP_TOOL_COMMAND = 180;
const CAP_TOOL_PATH = 220;
const CAP_READ_EXCERPT = 180;
const DEFAULT_EVIDENCE_BUDGET_CHARS = 4e4;
const SKIP_EXACT = /* @__PURE__ */ new Set([
  "system/message",
  "command/run",
  "session/end-seed",
  "subagent/catalog",
  "session/title"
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
  "plugin:"
];
const ERROR_LINE_PATTERN = /(?:^|\b)(?:ERROR|FATAL|FAILED|FAILURE|Exception|Traceback|AssertionError|TypeError|ReferenceError|SyntaxError)(?:\b|:)|No such file or directory|cannot access|command not found|permission denied|exit code [1-9]|^E\d+\b|^not ok\b/i;
const TEST_LINE_PATTERN = /\bTests?\s*:\s*\d+|Test Files?\s*:\s*\d+|\b\d+\s+(?:passed|failed|failing)\b|passing.*failing|测试.*(?:通过|失败)/i;
function eventSeq(event) {
  return typeof event?.seq === "number" ? event.seq : 0;
}
function capText(text, max) {
  return truncateCodePoints(text, max, TRUNCATED_MARKER);
}
function capField(text, max) {
  return truncateCodePoints(normalizeText(text), max, TRUNCATED_MARKER);
}
function asRecord(value) {
  return typeof value === "object" && value !== null && !Array.isArray(value) ? value : null;
}
function parseToolArgs(raw) {
  if (typeof raw !== "string") return raw;
  const trimmed = raw.trim();
  if (!trimmed) return void 0;
  try {
    return JSON.parse(trimmed);
  } catch {
    return raw;
  }
}
function stringField(record, ...keys) {
  if (!record) return null;
  for (const key of keys) {
    const value = record[key];
    if (typeof value === "string" && value.length > 0) return value;
  }
  return null;
}
function numberField(record, ...keys) {
  if (!record) return null;
  for (const key of keys) {
    const value = record[key];
    if (typeof value === "number" && Number.isFinite(value)) return value;
  }
  return null;
}
function lengthOfText(value) {
  if (typeof value !== "string") return null;
  return Array.from(value).length;
}
function pathFromArgs(record) {
  return stringField(record, "file_path", "filePath", "path", "target_file", "filename");
}
function toolKind(name) {
  switch (name) {
    case "bash":
      return "bash";
    case "read":
      return "read";
    case "write":
      return "write";
    case "edit":
      return "edit";
    case "skill":
      return "skill";
    default:
      return "generic";
  }
}
function stripHeredocBodies(command) {
  const lines = command.split(/\r?\n/);
  const kept = [];
  let delimiter = null;
  for (const line of lines) {
    if (delimiter !== null) {
      if (line.trim() === delimiter) delimiter = null;
      continue;
    }
    kept.push(line);
    const match = line.match(/<<-?\s*['"]?([A-Za-z_][A-Za-z0-9_]*)['"]?\s*$/);
    if (match) delimiter = match[1];
  }
  return kept.join("\n");
}
function genericCall(name, args) {
  let argsText;
  try {
    argsText = JSON.stringify(args ?? null) ?? "null";
  } catch {
    argsText = "null";
  }
  return capText(`${name}(${argsText})`, CAP_TOOL_CALL);
}
function summarizeToolCall(name, parsedArgs) {
  const kind = toolKind(name);
  const args = asRecord(parsedArgs);
  if (kind === "bash") {
    if (!args && typeof parsedArgs === "string") {
      return `bash \xB7 cmd: ${capField(parsedArgs, CAP_TOOL_COMMAND)}`;
    }
    if (!args) return "bash";
    const description = stringField(args, "description", "title");
    const command = stringField(args, "command", "cmd");
    const parts = [];
    if (description) parts.push(`desc: ${capField(description, CAP_TOOL_DESCRIPTION)}`);
    if (command) {
      const cleaned = normalizeText(stripHeredocBodies(command));
      if (cleaned) parts.push(`cmd: ${capField(cleaned, CAP_TOOL_COMMAND)}`);
    }
    return parts.length > 0 ? `bash \xB7 ${parts.join(" \xB7 ")}` : "bash";
  }
  if (kind === "read") {
    if (!args) return "read";
    const path = pathFromArgs(args);
    const offset = numberField(args, "offset", "start");
    const limit = numberField(args, "limit", "lines");
    const parts = [];
    if (path) parts.push(`path: ${capField(path, CAP_TOOL_PATH)}`);
    if (offset !== null) parts.push(`offset: ${offset}`);
    if (limit !== null) parts.push(`limit: ${limit}`);
    return parts.length > 0 ? `read \xB7 ${parts.join(" \xB7 ")}` : "read";
  }
  if (kind === "write") {
    if (!args) return "write";
    const path = pathFromArgs(args);
    const contentChars = lengthOfText(args.content);
    const parts = [];
    if (path) parts.push(`path: ${capField(path, CAP_TOOL_PATH)}`);
    if (contentChars !== null) parts.push(`contentChars: ${contentChars}`);
    return parts.length > 0 ? `write \xB7 ${parts.join(" \xB7 ")}` : "write";
  }
  if (kind === "edit") {
    if (!args) return "edit";
    const path = pathFromArgs(args);
    const oldChars = lengthOfText(args.old_string ?? args.oldText);
    const newChars = lengthOfText(args.new_string ?? args.newText);
    const parts = [];
    if (path) parts.push(`path: ${capField(path, CAP_TOOL_PATH)}`);
    if (oldChars !== null) parts.push(`oldChars: ${oldChars}`);
    if (newChars !== null) parts.push(`newChars: ${newChars}`);
    return parts.length > 0 ? `edit \xB7 ${parts.join(" \xB7 ")}` : "edit";
  }
  if (kind === "skill") {
    const skillName = args ? stringField(args, "name", "skill") : null;
    return skillName ? `skill \xB7 name: ${capField(skillName, 80)}` : "skill";
  }
  return genericCall(name, parsedArgs);
}
function isSignalLine(line) {
  return ERROR_LINE_PATTERN.test(line) || TEST_LINE_PATTERN.test(line);
}
function isErrorSignalLine(line) {
  return ERROR_LINE_PATTERN.test(line);
}
function isTestSignalLine(line) {
  return TEST_LINE_PATTERN.test(line);
}
function excerptResult(raw) {
  if (!raw) return "";
  const flat = normalizeText(raw);
  if (!flat) return "";
  if (Array.from(flat).length <= CAP_TOOL_RESULT) return flat;
  const lines = raw.split(/\r?\n/).map((line) => normalizeText(line)).filter((line) => line.length > 0);
  if (lines.length === 0) return capText(flat, CAP_TOOL_RESULT);
  const picked = [];
  const add = (line) => {
    const clipped = truncateCodePoints(line, Math.max(80, Math.floor(CAP_TOOL_RESULT / 2)), TRUNCATED_MARKER);
    if (clipped && !picked.includes(clipped)) picked.push(clipped);
  };
  for (const line of lines.slice(0, 2)) add(line);
  for (const line of lines.filter(isSignalLine).slice(0, 2)) add(line);
  for (const line of lines.slice(-2)) add(line);
  return capText(picked.join(" \u2026 "), CAP_TOOL_RESULT);
}
function resultFactsOf(result) {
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
    testSignal: normalizedLines.some(isTestSignalLine)
  };
}
function readMetaSummary(facts) {
  const meta = facts.meta;
  if (!meta) return null;
  const offset = numberField(meta, "offset");
  const total = numberField(meta, "totalLines");
  const linesValue = meta.lines;
  let lineCount = null;
  if (Array.isArray(linesValue)) lineCount = linesValue.length;
  else if (typeof linesValue === "number" && Number.isFinite(linesValue)) lineCount = linesValue;
  const lang = stringField(meta, "lang", "language");
  const parts = [];
  if (lineCount !== null && lineCount > 0) {
    if (offset !== null) parts.push(`lines: ${offset}-${offset + lineCount - 1}${total !== null ? `/${total}` : ""}`);
    else parts.push(`lines: ${lineCount}${total !== null ? `/${total}` : ""}`);
  } else if (total !== null) {
    parts.push(`totalLines: ${total}`);
  }
  if (lang) parts.push(`lang: ${lang}`);
  return parts.length > 0 ? parts.join(" \xB7 ") : null;
}
function editMetaSummary(facts) {
  const meta = facts.meta;
  if (!meta) return null;
  const parts = [];
  const operation = stringField(meta, "operation");
  if (operation) parts.push(`operation: ${operation}`);
  if (Array.isArray(meta.diffs)) parts.push(`diffs: ${meta.diffs.length}`);
  else if (typeof meta.diffs === "number" && Number.isFinite(meta.diffs)) parts.push(`diffs: ${meta.diffs}`);
  return parts.length > 0 ? parts.join(" \xB7 ") : null;
}
function summarizeToolResult(name, facts) {
  const kind = toolKind(name);
  const errorText = facts.isError ? excerptResult(facts.raw) || "(error)" : "";
  if (kind === "read") {
    if (facts.isError) return { text: `error: ${errorText}`, error: true, errorSignal: true, testSignal: false };
    const metaSummary = readMetaSummary(facts);
    const excerpt2 = excerptResult(facts.raw);
    const parts = [];
    if (metaSummary) parts.push(metaSummary);
    if (excerpt2) parts.push(`excerpt: ${truncateCodePoints(excerpt2, CAP_READ_EXCERPT, TRUNCATED_MARKER)}`);
    if (parts.length > 0) return { text: parts.join(" \xB7 "), error: false, errorSignal: false, testSignal: false };
    return { text: excerpt2 ? `output: ${excerpt2}` : "", error: false, errorSignal: false, testSignal: false };
  }
  if (kind === "write" || kind === "edit") {
    if (facts.isError) return { text: `error: ${errorText}`, error: true, errorSignal: true, testSignal: false };
    const metaSummary = editMetaSummary(facts);
    if (metaSummary) return { text: metaSummary, error: false, errorSignal: false, testSignal: false };
    const excerpt2 = excerptResult(facts.raw);
    return { text: excerpt2 ? `output: ${excerpt2}` : "", error: false, errorSignal: false, testSignal: false };
  }
  if (kind === "bash") {
    if (facts.isError) return { text: `error: ${errorText}`, error: true, errorSignal: true, testSignal: facts.testSignal };
    const excerpt2 = excerptResult(facts.raw);
    return { text: excerpt2 ? `output: ${excerpt2}` : "", error: false, errorSignal: facts.errorSignal, testSignal: facts.testSignal };
  }
  if (kind === "skill") {
    if (facts.isError) return { text: `error: ${errorText}`, error: true, errorSignal: true, testSignal: false };
    return { text: "", error: false, errorSignal: false, testSignal: false };
  }
  if (facts.isError) return { text: `error: ${errorText}`, error: true, errorSignal: true, testSignal: facts.testSignal };
  const excerpt = excerptResult(facts.raw);
  return { text: excerpt ? `output: ${excerpt}` : "", error: false, errorSignal: facts.errorSignal, testSignal: facts.testSignal };
}
function toolPriority(name, result) {
  if (result?.error || result?.errorSignal) return 90;
  if (result?.testSignal) return 80;
  if (name === "write" || name === "edit") return 75;
  if (name === "read") return 62;
  if (name === "bash") return 55;
  if (name === "skill") return 35;
  return 45;
}
function buildToolCallCandidate(call, result) {
  const data = call?.data ?? {};
  const rawName = typeof data.name === "string" && data.name.length > 0 ? data.name : "tool";
  const name = rawName.slice(0, 80);
  const parsedArgs = parseToolArgs(data.arguments);
  const resultSummary = result ? summarizeToolResult(name, resultFactsOf(result)) : null;
  const callSummary = summarizeToolCall(name, parsedArgs);
  if (!callSummary && !resultSummary?.text) return null;
  const seq = eventSeq(call);
  const prefix = result ? `[#${seq}\u2192${eventSeq(result)} tool]` : `[#${seq} tool/call]`;
  const body = resultSummary?.text ? `${callSummary} \u2192 ${resultSummary.text}` : callSummary;
  return {
    order: seq,
    priority: toolPriority(name, resultSummary),
    text: `${prefix} ${body}`
  };
}
function unpairedResultText(result) {
  const facts = resultFactsOf(result);
  if (facts.isError) {
    const excerpt = excerptResult(facts.raw);
    return `[#${eventSeq(result)} tool/result] error: ${excerpt || "(error)"}`;
  }
  const text = normalizeText(textBlocks(eventContent(result?.data), " "));
  if (!text) return "";
  const cps = Array.from(text);
  const body = cps.length > TOOL_RESULT_HEAD + TOOL_RESULT_TAIL ? `${cps.slice(0, TOOL_RESULT_HEAD).join("")}\u2026${cps.slice(-TOOL_RESULT_TAIL).join("")}` : text;
  return `[#${eventSeq(result)} tool/result] ${capText(body, CAP_TOOL_RESULT)}`;
}
function pairedResultCallId(data) {
  const id = data?.message?.toolCallId ?? data?.message?.tool_call_id ?? data?.toolCallId ?? data?.callId;
  return typeof id === "string" && id.length > 0 ? id : null;
}
function toolCallIdOf(data) {
  return typeof data?.callId === "string" && data.callId.length > 0 ? data.callId : null;
}
function assistantTurnKey(data) {
  const turn = data?.turn;
  if (typeof turn === "number" && Number.isFinite(turn)) return `n:${turn}`;
  if (typeof turn === "string" && turn.length > 0) return `s:${turn}`;
  return null;
}
function finalAssistantEvents(ordered) {
  const lastByTurn = /* @__PURE__ */ new Map();
  for (const event of ordered) {
    if (event?.type !== "assistant/message") continue;
    const text = normalizeText(textBlocks(eventContent(event.data ?? {})));
    if (!text) continue;
    const key = assistantTurnKey(event.data ?? {});
    if (key) lastByTurn.set(key, event);
  }
  return new Set(lastByTurn.values());
}
function extractSessionInputDetailed(events, _header, options = {}) {
  if (!Array.isArray(events) || events.length === 0) return { text: "", extractedChars: 0, sentChars: 0, truncated: false };
  const ordered = events.filter((event) => event && typeof event === "object");
  ordered.sort((left, right) => eventSeq(left) - eventSeq(right));
  const finalAssistant = finalAssistantEvents(ordered);
  const callsById = /* @__PURE__ */ new Map();
  const resultsByCallId = /* @__PURE__ */ new Map();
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
  const pairedResultEvents = new Set(resultsByCallId.values());
  const candidates = [];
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
        text: `[#${seq} assistant/message] ${capText(text, isFinal ? CAP_FINAL_ASSISTANT_MESSAGE : CAP_ASSISTANT_MESSAGE)}`
      });
    } else if (type === "tool/call") {
      const id = toolCallIdOf(data);
      const candidate = buildToolCallCandidate(event, id ? resultsByCallId.get(id) : void 0);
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
function extractSessionInput(events, header, options = {}) {
  return extractSessionInputDetailed(events, header, options).text;
}
export {
  CAP_ASSISTANT_MESSAGE,
  CAP_FINAL_ASSISTANT_MESSAGE,
  CAP_READ_EXCERPT,
  CAP_TOOL_CALL,
  CAP_TOOL_COMMAND,
  CAP_TOOL_DESCRIPTION,
  CAP_TOOL_PATH,
  CAP_TOOL_RESULT,
  CAP_USER_MESSAGE,
  DEFAULT_EVIDENCE_BUDGET_CHARS,
  TOOL_RESULT_HEAD,
  TOOL_RESULT_TAIL,
  TRUNCATED_MARKER,
  extractSessionInput,
  extractSessionInputDetailed,
  stripHeredocBodies
};

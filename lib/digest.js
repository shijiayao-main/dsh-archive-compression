import { createHash } from "node:crypto";
import {
  CHUNK_CHARS,
  MAP_MAX_TOKENS,
  MAX_CHUNKS,
  MAX_DIGEST_ITEM_CHARS,
  TOTAL_INPUT_CHARS
} from "./contracts.js";
import { eventContent, normalizeText, textBlocks, truncateCodePoints } from "./text.js";
import {
  CAP_ASSISTANT_MESSAGE,
  CAP_TOOL_CALL,
  CAP_TOOL_RESULT,
  CAP_USER_MESSAGE,
  TOOL_RESULT_HEAD,
  TOOL_RESULT_TAIL,
  TRUNCATED_MARKER,
  extractSessionInput,
  extractSessionInputDetailed
} from "./session-evidence.js";
import { normalizeText as normalizeText2, truncateCodePoints as truncateCodePoints2 } from "./text.js";
const DIGEST_MESSAGE_PREFIX = "\u3010\u5F52\u6863\u538B\u7F29\u6458\u8981\u3011";
const TOTAL_TRUNCATED_MARKER = "\n\u2026[\u4E2D\u95F4\u90E8\u5206\u5DF2\u622A\u65AD]\u2026\n";
const UNNAMED_SESSION_TITLE = "\u672A\u547D\u540D\u4F1A\u8BDD";
const TITLE_MAX_CHARS = 200;
const FIRST_USER_TITLE_CHARS = 50;
const JSON_SYSTEM = [
  "\u4F60\u662F DSH \u4F1A\u8BDD\u5F52\u6863\u538B\u7F29\u5668\u3002\u4F60\u7684\u4EFB\u52A1\u662F\u628A\u5F52\u6863\u4F1A\u8BDD\u5185\u5BB9\u538B\u7F29\u4E3A\u53EF\u957F\u671F\u4FDD\u7559\u7684\u6458\u8981\u3002",
  "\u89C4\u5219\uFF1A",
  "1. \u53EA\u8F93\u51FA\u4E00\u4E2A JSON \u5BF9\u8C61\uFF1B\u4E0D\u8981 Markdown \u4EE3\u7801\u56F4\u680F\uFF0C\u4E0D\u8981\u989D\u5916\u89E3\u91CA\u3002",
  "2. \u4E0D\u5F97\u7F16\u9020\u8F93\u5165\u4E2D\u4E0D\u5B58\u5728\u7684\u4E8B\u5B9E\u3001\u6587\u4EF6\u8DEF\u5F84\u3001\u51B3\u5B9A\u6216\u504F\u597D\u3002",
  "3. \u5FC5\u987B\u4FDD\u7559\uFF1A\u5173\u952E\u51B3\u7B56\u3001\u5904\u7406\u8FC7\u7A0B\u8981\u70B9\u3001\u6D89\u53CA\u6587\u4EF6\u8DEF\u5F84\u3001\u7528\u6237\u504F\u597D\u3001\u672A\u5B8C\u6210\u4E8B\u9879\u3002",
  "4. \u5FC5\u987B\u4E22\u5F03\uFF1A\u5BD2\u6684\u3001\u91CD\u590D\u5185\u5BB9\u3001\u5DE5\u5177\u539F\u59CB\u8F93\u51FA\u3001\u957F\u65E5\u5FD7\u6B63\u6587\u3002",
  "5. JSON \u952E\u56FA\u5B9A\u4E3A summary, facts, decisions, files, preferences, openItems\uFF1Bsummary \u662F\u5B57\u7B26\u4E32\uFF0C\u5176\u4F59\u662F\u5B57\u7B26\u4E32\u6570\u7EC4\u3002\u6240\u6709\u952E\u90FD\u5FC5\u987B\u51FA\u73B0\uFF1B\u6CA1\u6709\u5185\u5BB9\u65F6\u8F93\u51FA\u7A7A\u6570\u7EC4 []\uFF0C\u4E0D\u80FD\u7701\u7565\u952E\u6216\u8F93\u51FA null\u3002",
  "6. \u4F7F\u7528\u4F1A\u8BDD\u7684\u4E3B\u8981\u8BED\u8A00\uFF08\u901A\u5E38\u662F\u4E2D\u6587\uFF09\u3002"
].join("\n");
const MAP_SYSTEM = [
  "\u4F60\u662F DSH \u4F1A\u8BDD\u5F52\u6863\u538B\u7F29\u5668\u3002\u4F60\u7684\u4EFB\u52A1\u662F\u628A\u4E00\u6BB5\u5F52\u6863\u4F1A\u8BDD\u7247\u6BB5\u538B\u7F29\u4E3A\u53EF\u5408\u5E76\u7684\u8981\u70B9\u5217\u8868\u3002",
  "\u89C4\u5219\uFF1A",
  '1. \u53EA\u8F93\u51FA\u7EAF\u6587\u672C\u8981\u70B9\u5217\u8868\uFF0C\u6BCF\u884C\u4E00\u6761\u4EE5 "- " \u5F00\u5934\uFF1B\u4E0D\u8981 JSON\uFF0C\u4E0D\u8981 Markdown \u4EE3\u7801\u56F4\u680F\uFF0C\u4E0D\u8981\u989D\u5916\u89E3\u91CA\u3002',
  "2. \u4E0D\u5F97\u7F16\u9020\u8F93\u5165\u4E2D\u4E0D\u5B58\u5728\u7684\u4E8B\u5B9E\u3001\u6587\u4EF6\u8DEF\u5F84\u3001\u51B3\u5B9A\u6216\u504F\u597D\u3002",
  "3. \u5FC5\u987B\u4FDD\u7559\uFF1A\u5173\u952E\u51B3\u7B56\u3001\u5904\u7406\u8FC7\u7A0B\u8981\u70B9\u3001\u6D89\u53CA\u6587\u4EF6\u8DEF\u5F84\u3001\u7528\u6237\u504F\u597D\u3001\u672A\u5B8C\u6210\u4E8B\u9879\u3002",
  "4. \u5FC5\u987B\u4E22\u5F03\uFF1A\u5BD2\u6684\u3001\u91CD\u590D\u5185\u5BB9\u3001\u5DE5\u5177\u539F\u59CB\u8F93\u51FA\u3001\u957F\u65E5\u5FD7\u6B63\u6587\u3002",
  "5. \u603B\u957F\u5EA6\u4E0D\u8D85\u8FC7 400 token\uFF1B\u4F7F\u7528\u4F1A\u8BDD\u7684\u4E3B\u8981\u8BED\u8A00\uFF08\u901A\u5E38\u662F\u4E2D\u6587\uFF09\u3002"
].join("\n");
const LEVEL_INSTRUCTIONS = {
  2: "\u7EA7\u522B L2\uFF08\u5468\u6876\xB7\u8F7B\u6458\u8981\uFF09\uFF1Asummary \u7EA6 200\u2013400 \u5B57\uFF0Cfacts \u2264 10 \u6761\uFF0Cdecisions \u2264 5 \u6761\uFF0Cfiles \u2264 8 \u6761\uFF0Cpreferences \u2264 5 \u6761\uFF0CopenItems \u2264 5 \u6761\u3002",
  3: "\u7EA7\u522B L3\uFF08\u6708\u6876\xB7\u4E2D\u6458\u8981\uFF09\uFF1Asummary \u7EA6 100\u2013200 \u5B57\uFF0Cfacts \u2264 6 \u6761\uFF0Cdecisions \u2264 4 \u6761\uFF0Cfiles \u2264 6 \u6761\uFF0Cpreferences \u2264 4 \u6761\uFF0CopenItems \u2264 4 \u6761\u3002",
  4: "\u7EA7\u522B L4\uFF08\u5B63\u6876\xB7\u91CD\u6458\u8981\uFF09\uFF1Asummary \u7EA6 50\u2013100 \u5B57\uFF0Cfacts \u2264 4 \u6761\uFF0Cdecisions \u2264 2 \u6761\uFF0Cfiles \u2264 3 \u6761\uFF0Cpreferences \u2264 2 \u6761\uFF0CopenItems \u2264 2 \u6761\u3002",
  5: "\u7EA7\u522B L5\uFF08\u5E74\u6876\xB7\u6781\u7B80\uFF09\uFF1Asummary \u7EA6 30\u201360 \u5B57\uFF0Cfacts \u2264 2 \u6761\uFF0Cdecisions \u2264 1 \u6761\uFF0Cfiles \u2264 2 \u6761\uFF0Cpreferences \u2264 1 \u6761\uFF0CopenItems \u2264 2 \u6761\u3002"
};
const LEVEL_SPECS = {
  // 输出预算也是推理 token 与正文 token 的总上限；实测模型在最低档也会偶发推理，
  // 因此预留足够 headroom，避免正文写到一半被 maxTokens 截断。
  2: { level: 2, granularity: "week", maxTokens: 8192, summaryMax: 2e3, limits: { facts: 10, decisions: 5, files: 8, preferences: 5, openItems: 5 }, instruction: LEVEL_INSTRUCTIONS[2] },
  3: { level: 3, granularity: "month", maxTokens: 6144, summaryMax: 1200, limits: { facts: 6, decisions: 4, files: 6, preferences: 4, openItems: 4 }, instruction: LEVEL_INSTRUCTIONS[3] },
  4: { level: 4, granularity: "quarter", maxTokens: 4096, summaryMax: 600, limits: { facts: 4, decisions: 2, files: 3, preferences: 2, openItems: 2 }, instruction: LEVEL_INSTRUCTIONS[4] },
  5: { level: 5, granularity: "year", maxTokens: 3072, summaryMax: 300, limits: { facts: 2, decisions: 1, files: 2, preferences: 1, openItems: 2 }, instruction: LEVEL_INSTRUCTIONS[5] }
};
function levelSpec(level) {
  if (level === 2 || level === 3 || level === 4 || level === 5) return LEVEL_SPECS[level];
  return null;
}
function granularityForLevel(level) {
  switch (level) {
    case 1:
      return "day";
    case 2:
      return "week";
    case 3:
      return "month";
    case 4:
      return "quarter";
    case 5:
      return "year";
    default:
      return "none";
  }
}
function sha256Hex(input) {
  return createHash("sha256").update(input).digest("hex");
}
function hardSplit(text, chunkChars) {
  const cps = Array.from(text);
  const pieces = [];
  for (let index = 0; index < cps.length; index += chunkChars) {
    pieces.push(cps.slice(index, index + chunkChars).join(""));
  }
  return pieces;
}
function splitIntoChunks(text, chunkChars = CHUNK_CHARS) {
  if (typeof text !== "string" || text.trim() === "") return [];
  const segments = text.split("\n");
  const chunks = [];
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
      for (let index = 0; index < pieces.length - 1; index += 1) chunks.push(pieces[index]);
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
      current += `
${segment}`;
      currentLen = nextLen;
    }
  }
  flush();
  if (chunks.length > MAX_CHUNKS) {
    const head = chunks.slice(0, MAX_CHUNKS - 1);
    const tail = chunks.slice(MAX_CHUNKS - 1).join("\n");
    return [...head, tail];
  }
  return chunks;
}
const SINGLE_CALL_TOKENS_PER_CHAR = 1.5;
const SINGLE_CALL_PROMPT_OVERHEAD_TOKENS = 4096;
const SINGLE_CALL_CONTEXT_RATIO = 0.75;
function canUseSingleCall(input) {
  const { extractedChars, contextWindow, maxOutputTokens } = input;
  if (!Number.isFinite(extractedChars) || extractedChars <= 0) return false;
  if (!Number.isFinite(maxOutputTokens) || maxOutputTokens <= 0) return false;
  if (typeof contextWindow !== "number" || !Number.isFinite(contextWindow) || contextWindow <= 0) return false;
  const estimatedInputTokens = Math.ceil(extractedChars * SINGLE_CALL_TOKENS_PER_CHAR);
  const requiredTokens = estimatedInputTokens + maxOutputTokens + SINGLE_CALL_PROMPT_OVERHEAD_TOKENS;
  return requiredTokens <= Math.floor(contextWindow * SINGLE_CALL_CONTEXT_RATIO);
}
function buildMetadataBlock(input) {
  return [
    "\u3010\u4F1A\u8BDD\u5143\u6570\u636E\u3011",
    `\u9879\u76EE\uFF1A${input.projectTitle}`,
    `\u4F1A\u8BDD\u6807\u9898\uFF1A${input.title}`,
    `\u5F52\u6863\u65F6\u95F4\uFF1A${new Date(input.activityAt).toISOString()}`,
    `\u5F53\u524D\u7EA7\u522B\uFF1AL${input.level}\uFF08${granularityForLevel(input.level)}\uFF09`
  ].join("\n");
}
function buildReduceInput(parts) {
  const spec = levelSpec(parts.level);
  const sections = [];
  sections.push(spec?.instruction ?? LEVEL_INSTRUCTIONS[2]);
  sections.push(buildMetadataBlock({ projectTitle: parts.projectTitle, title: parts.title, activityAt: parts.activityAt, level: parts.level }));
  if (typeof parts.digestInput === "string" && parts.digestInput.length > 0) {
    sections.push("\u3010\u4E0A\u4E00\u7EA7\u6458\u8981\u3011");
    sections.push(parts.digestInput);
    sections.push("\u8BF7\u5728\u6B64\u57FA\u7840\u4E0A\u6309\u5F53\u524D\u7EA7\u522B\u8FDB\u4E00\u6B65\u538B\u7F29\uFF0C\u4E0D\u8981\u7F16\u9020\u65B0\u4FE1\u606F");
  }
  sections.push("\u3010\u4F1A\u8BDD\u5185\u5BB9\u3011");
  sections.push(parts.mapSummaries ?? parts.chunk ?? "");
  return sections.join("\n");
}
function buildMapInstruction(index, count) {
  return `\u4E0B\u9762\u662F\u540C\u4E00\u4F1A\u8BDD\u7684\u7B2C ${index}/${count} \u6BB5\u5185\u5BB9\u3002\u8BF7\u6309\u7CFB\u7EDF\u6307\u4EE4\u538B\u7F29\u4E3A\u4E0D\u8D85\u8FC7 400 token \u7684\u7EAF\u6587\u672C\u8981\u70B9\u5217\u8868\uFF0C\u4FDD\u7559\u51B3\u7B56\u3001\u8FC7\u7A0B\u3001\u6587\u4EF6\u8DEF\u5F84\u3001\u7528\u6237\u504F\u597D\u3001\u672A\u5B8C\u6210\u4E8B\u9879\uFF1B\u4E22\u5F03\u5BD2\u6684\u3001\u91CD\u590D\u4E0E\u5DE5\u5177\u539F\u59CB\u8F93\u51FA\uFF1B\u4E0D\u8981\u7F16\u9020\u3002`;
}
function buildMapInput(parts) {
  return [
    buildMapInstruction(parts.index, parts.count),
    buildMetadataBlock({ projectTitle: parts.projectTitle, title: parts.title, activityAt: parts.activityAt, level: parts.level }),
    `\u3010\u4F1A\u8BDD\u7247\u6BB5\u3011\uFF08\u7B2C ${parts.index}/${parts.count} \u6BB5\uFF09`,
    parts.chunk
  ].join("\n");
}
function systemForCall(callKind) {
  return callKind === "map" ? MAP_SYSTEM : JSON_SYSTEM;
}
const DIGEST_LIST_KEYS = ["facts", "decisions", "files", "preferences", "openItems"];
class DigestOutputError extends Error {
  code = "INVALID_OUTPUT";
  constructor(message) {
    super(message);
    this.name = "DigestOutputError";
  }
}
function parseDigestJson(text) {
  let body = String(text ?? "").trim();
  if (body.startsWith("```")) {
    const lines = body.split("\n");
    lines.shift();
    if (lines.length > 0 && lines[lines.length - 1].trim().startsWith("```")) lines.pop();
    body = lines.join("\n").trim();
  }
  const start = body.indexOf("{");
  const end = body.lastIndexOf("}");
  if (start < 0 || end < start) throw new DigestOutputError("\u6A21\u578B\u8F93\u51FA\u4E2D\u672A\u627E\u5230 JSON \u5BF9\u8C61");
  const slice = body.slice(start, end + 1);
  let parsed;
  try {
    parsed = JSON.parse(slice);
  } catch {
    throw new DigestOutputError("\u6A21\u578B\u8F93\u51FA\u4E0D\u662F\u5408\u6CD5 JSON");
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    throw new DigestOutputError("\u6A21\u578B\u8F93\u51FA\u4E0D\u662F JSON \u5BF9\u8C61");
  }
  return parsed;
}
function normalizeDigest(raw, level, title = "") {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) throw new DigestOutputError("\u6458\u8981\u4E0D\u662F\u5BF9\u8C61");
  const record = raw;
  if (typeof record.summary !== "string" || record.summary.trim() === "") {
    throw new DigestOutputError("summary \u5FC5\u987B\u4E3A\u975E\u7A7A\u5B57\u7B26\u4E32");
  }
  const spec = levelSpec(level);
  const summaryMax = spec?.summaryMax ?? 1200;
  const limits = spec?.limits ?? { facts: 6, decisions: 4, files: 6, preferences: 4, openItems: 4 };
  const summary = truncateCodePoints(record.summary.trim(), summaryMax);
  const lists = { facts: [], decisions: [], files: [], preferences: [], openItems: [] };
  for (const key of DIGEST_LIST_KEYS) {
    const value = record[key];
    if (value === void 0 || value === null) throw new DigestOutputError(`${key} \u7F3A\u5931\uFF0C\u5FC5\u987B\u4E3A\u5B57\u7B26\u4E32\u6570\u7EC4`);
    if (!Array.isArray(value)) throw new DigestOutputError(`${key} \u5FC5\u987B\u4E3A\u5B57\u7B26\u4E32\u6570\u7EC4`);
    const cleaned = [];
    for (const item of value) {
      if (typeof item !== "string") throw new DigestOutputError(`${key} \u53EA\u80FD\u5305\u542B\u5B57\u7B26\u4E32`);
      const trimmed = item.trim();
      if (trimmed === "") continue;
      cleaned.push(truncateCodePoints(trimmed, MAX_DIGEST_ITEM_CHARS - 1, "\u2026"));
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
    openItems: lists.openItems
  };
}
function parseDigestOutput(text, level, title = "") {
  return normalizeDigest(parseDigestJson(text), level, title);
}
function canonicalDigestJson(digest) {
  return JSON.stringify({
    title: digest.title,
    summary: digest.summary,
    facts: digest.facts,
    decisions: digest.decisions,
    files: digest.files,
    preferences: digest.preferences,
    openItems: digest.openItems
  });
}
function digestHashOf(digest) {
  return sha256Hex(canonicalDigestJson(digest));
}
function renderDigestText(digest, level) {
  const list = (title, items) => {
    const header = `${title}\uFF1A`;
    if (!items || items.length === 0) return [header, "\uFF08\u65E0\uFF09"];
    return [header, ...items.map((item) => `- ${item}`)];
  };
  return [
    DIGEST_MESSAGE_PREFIX,
    `\u7EA7\u522B\uFF1AL${level}`,
    `\u6807\u9898\uFF1A${digest.title}`,
    `\u6458\u8981\uFF1A${digest.summary}`,
    ...list("\u8981\u70B9", digest.facts),
    ...list("\u51B3\u7B56", digest.decisions),
    ...list("\u6D89\u53CA\u6587\u4EF6", digest.files),
    ...list("\u504F\u597D", digest.preferences),
    ...list("\u672A\u5B8C\u6210", digest.openItems)
  ].join("\n");
}
function titleText(value) {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  return trimmed === "" ? null : trimmed;
}
function deriveTitle(input) {
  const params = Array.isArray(input) ? { events: input } : input;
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
export {
  CAP_ASSISTANT_MESSAGE,
  CAP_TOOL_CALL,
  CAP_TOOL_RESULT,
  CAP_USER_MESSAGE,
  CHUNK_CHARS,
  DIGEST_LIST_KEYS,
  DIGEST_MESSAGE_PREFIX,
  DigestOutputError,
  FIRST_USER_TITLE_CHARS,
  JSON_SYSTEM,
  LEVEL_INSTRUCTIONS,
  LEVEL_SPECS,
  MAP_MAX_TOKENS,
  MAP_SYSTEM,
  MAX_CHUNKS,
  MAX_DIGEST_ITEM_CHARS,
  SINGLE_CALL_CONTEXT_RATIO,
  SINGLE_CALL_PROMPT_OVERHEAD_TOKENS,
  SINGLE_CALL_TOKENS_PER_CHAR,
  TITLE_MAX_CHARS,
  TOOL_RESULT_HEAD,
  TOOL_RESULT_TAIL,
  TOTAL_INPUT_CHARS,
  TOTAL_TRUNCATED_MARKER,
  TRUNCATED_MARKER,
  UNNAMED_SESSION_TITLE,
  buildMapInput,
  buildMapInstruction,
  buildMetadataBlock,
  buildReduceInput,
  canUseSingleCall,
  canonicalDigestJson,
  deriveTitle,
  digestHashOf,
  extractSessionInput,
  extractSessionInputDetailed,
  granularityForLevel,
  levelSpec,
  normalizeDigest,
  normalizeText2 as normalizeText,
  parseDigestJson,
  parseDigestOutput,
  renderDigestText,
  sha256Hex,
  splitIntoChunks,
  systemForCall,
  truncateCodePoints2 as truncateCodePoints
};

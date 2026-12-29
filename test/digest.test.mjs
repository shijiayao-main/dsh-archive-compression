// test/digest.test.mjs — deterministic extraction caps, chunking, prompt
// layering literals, JSON parse/normalize, canonicalDigestJson, renderDigestText.
import test from "node:test";
import assert from "node:assert/strict";
import { DEFAULT_EVIDENCE_BUDGET_CHARS } from "../src/session-evidence.ts";
import {
  JSON_SYSTEM, MAP_SYSTEM, LEVEL_INSTRUCTIONS, LEVEL_SPECS, MAP_MAX_TOKENS,
  CHUNK_CHARS, MAX_CHUNKS, TOTAL_INPUT_CHARS, MAX_DIGEST_ITEM_CHARS,
  CAP_USER_MESSAGE, CAP_ASSISTANT_MESSAGE, CAP_TOOL_CALL, CAP_TOOL_RESULT,
  TRUNCATED_MARKER, TOTAL_TRUNCATED_MARKER, DIGEST_MESSAGE_PREFIX,
  extractSessionInput, extractSessionInputDetailed, splitIntoChunks, buildMetadataBlock, buildReduceInput,
  buildMapInput, buildMapInstruction, systemForCall, parseDigestJson,
  parseDigestOutput, normalizeDigest, canonicalDigestJson, digestHashOf,
  renderDigestText, DigestOutputError, sha256Hex,
  canUseSingleCall, SINGLE_CALL_TOKENS_PER_CHAR, SINGLE_CALL_PROMPT_OVERHEAD_TOKENS, SINGLE_CALL_CONTEXT_RATIO,
} from "../src/digest.ts";

const userEvent = (seq, text, sourceKind = "user") => ({
  type: "user/message", seq, time: 1000 + seq,
  data: { content: [{ type: "text", text }], source: { kind: sourceKind }, role: "user", id: `m${seq}` },
});
const assistantEvent = (seq, text) => ({
  type: "assistant/message", seq, time: 1000 + seq,
  data: { content: [{ type: "text", text }], role: "assistant", id: `a${seq}` },
});
const toolCallEvent = (seq, name, args) => ({ type: "tool/call", seq, time: 1000 + seq, data: { name, arguments: args } });
const toolResultEvent = (seq, text) => ({
  type: "tool/result", seq, time: 1000 + seq,
  data: { content: [{ type: "text", text }] },
});

test("constants match the frozen literal table (§13)", () => {
  assert.equal(CAP_USER_MESSAGE, 4000);
  assert.equal(CAP_ASSISTANT_MESSAGE, 2000);
  assert.equal(CAP_TOOL_CALL, 200);
  assert.equal(CAP_TOOL_RESULT, 300);
  assert.equal(CHUNK_CHARS, 12_000);
  assert.equal(MAX_CHUNKS, 8);
  assert.equal(TOTAL_INPUT_CHARS, 96_000);
  assert.equal(MAP_MAX_TOKENS, 4096);
  assert.equal(MAX_DIGEST_ITEM_CHARS, 180);
  assert.equal(TRUNCATED_MARKER, "…[截断]");
  assert.equal(TOTAL_TRUNCATED_MARKER, "\n…[中间部分已截断]…\n");
  assert.equal(DIGEST_MESSAGE_PREFIX, "【归档压缩摘要】");
});

test("canUseSingleCall: only collapses when the estimated input + output + overhead fits 75% of the context window", () => {
  assert.equal(SINGLE_CALL_TOKENS_PER_CHAR, 1.5);
  assert.equal(SINGLE_CALL_PROMPT_OVERHEAD_TOKENS, 4096);
  assert.equal(SINGLE_CALL_CONTEXT_RATIO, 0.75);
  assert.equal(canUseSingleCall({ extractedChars: 64_936, contextWindow: 500_000, maxOutputTokens: 6144 }), true);
  assert.equal(canUseSingleCall({ extractedChars: 96_000, contextWindow: 500_000, maxOutputTokens: 8192 }), true);
  assert.equal(canUseSingleCall({ extractedChars: 96_000, contextWindow: 128_000, maxOutputTokens: 6144 }), false);
  assert.equal(canUseSingleCall({ extractedChars: 44_538, contextWindow: 100_000, maxOutputTokens: 4096 }), true);
  assert.equal(canUseSingleCall({ extractedChars: 44_539, contextWindow: 100_000, maxOutputTokens: 4096 }), false);
  assert.equal(canUseSingleCall({ extractedChars: 12_001, contextWindow: undefined, maxOutputTokens: 6144 }), false);
  assert.equal(canUseSingleCall({ extractedChars: 12_001, contextWindow: null, maxOutputTokens: 6144 }), false);
  assert.equal(canUseSingleCall({ extractedChars: 0, contextWindow: 500_000, maxOutputTokens: 6144 }), false);
  assert.equal(canUseSingleCall({ extractedChars: 30_000, contextWindow: 500_000, maxOutputTokens: 0 }), false);
  assert.equal(canUseSingleCall({ extractedChars: Number.NaN, contextWindow: 500_000, maxOutputTokens: 6144 }), false);
});

test("JSON_SYSTEM / MAP_SYSTEM are the exact frozen prompt texts and mutually exclusive", () => {
  assert.equal(
    JSON_SYSTEM,
    [
      "你是 DSH 会话归档压缩器。你的任务是把归档会话内容压缩为可长期保留的摘要。",
      "规则：",
      "1. 只输出一个 JSON 对象；不要 Markdown 代码围栏，不要额外解释。",
      "2. 不得编造输入中不存在的事实、文件路径、决定或偏好。",
      "3. 必须保留：关键决策、处理过程要点、涉及文件路径、用户偏好、未完成事项。",
      "4. 必须丢弃：寒暄、重复内容、工具原始输出、长日志正文。",
      "5. JSON 键固定为 summary, facts, decisions, files, preferences, openItems；summary 是字符串，其余是字符串数组。所有键都必须出现；没有内容时输出空数组 []，不能省略键或输出 null。",
      "6. 使用会话的主要语言（通常是中文）。",
    ].join("\n"),
  );
  assert.equal(
    MAP_SYSTEM,
    [
      "你是 DSH 会话归档压缩器。你的任务是把一段归档会话片段压缩为可合并的要点列表。",
      "规则：",
      "1. 只输出纯文本要点列表，每行一条以 \"- \" 开头；不要 JSON，不要 Markdown 代码围栏，不要额外解释。",
      "2. 不得编造输入中不存在的事实、文件路径、决定或偏好。",
      "3. 必须保留：关键决策、处理过程要点、涉及文件路径、用户偏好、未完成事项。",
      "4. 必须丢弃：寒暄、重复内容、工具原始输出、长日志正文。",
      "5. 总长度不超过 400 token；使用会话的主要语言（通常是中文）。",
    ].join("\n"),
  );
  assert.notEqual(JSON_SYSTEM, MAP_SYSTEM);
  assert.ok(!MAP_SYSTEM.includes("只输出一个 JSON 对象"));
  assert.equal(systemForCall("map"), MAP_SYSTEM);
  assert.equal(systemForCall("json"), JSON_SYSTEM);
});

test("level instructions and token/summary/list budgets match §5.3 table", () => {
  assert.equal(LEVEL_INSTRUCTIONS[2], "级别 L2（周桶·轻摘要）：summary 约 200–400 字，facts ≤ 10 条，decisions ≤ 5 条，files ≤ 8 条，preferences ≤ 5 条，openItems ≤ 5 条。");
  assert.equal(LEVEL_INSTRUCTIONS[3], "级别 L3（月桶·中摘要）：summary 约 100–200 字，facts ≤ 6 条，decisions ≤ 4 条，files ≤ 6 条，preferences ≤ 4 条，openItems ≤ 4 条。");
  assert.equal(LEVEL_INSTRUCTIONS[4], "级别 L4（季桶·重摘要）：summary 约 50–100 字，facts ≤ 4 条，decisions ≤ 2 条，files ≤ 3 条，preferences ≤ 2 条，openItems ≤ 2 条。");
  assert.equal(LEVEL_INSTRUCTIONS[5], "级别 L5（年桶·极简）：summary 约 30–60 字，facts ≤ 2 条，decisions ≤ 1 条，files ≤ 2 条，preferences ≤ 1 条，openItems ≤ 2 条。");
  const table = [
    [2, 8192, 2000, { facts: 10, decisions: 5, files: 8, preferences: 5, openItems: 5 }],
    [3, 6144, 1200, { facts: 6, decisions: 4, files: 6, preferences: 4, openItems: 4 }],
    [4, 4096, 600, { facts: 4, decisions: 2, files: 3, preferences: 2, openItems: 2 }],
    [5, 3072, 300, { facts: 2, decisions: 1, files: 2, preferences: 1, openItems: 2 }],
  ];
  for (const [level, maxTokens, summaryMax, limits] of table) {
    assert.equal(LEVEL_SPECS[level].maxTokens, maxTokens);
    assert.equal(LEVEL_SPECS[level].summaryMax, summaryMax);
    assert.deepEqual(LEVEL_SPECS[level].limits, limits);
  }
});

test("extractSessionInput: sorts by seq, formats each included event type, skips the rest", () => {
  const events = [
    toolResultEvent(4, "result text"),
    userEvent(0, "  hello   world  "),
    assistantEvent(1, "reply text"),
    toolCallEvent(2, "readFile", { path: "a.ts" }),
    { type: "system/message", seq: 5, data: { content: [{ type: "text", text: "system" }] } },
    { type: "request/header", seq: 6, data: {} },
    { type: "job/start", seq: 7, data: {} },
    { type: "turn/start", seq: 8, data: {} },
    { type: "step/start", seq: 9, data: {} },
    { type: "permission/request", seq: 10, data: {} },
    { type: "sandbox/event", seq: 11, data: {} },
    { type: "approval/request", seq: 12, data: {} },
    { type: "command/run", seq: 13, data: {} },
    { type: "session/end-seed", seq: 14, data: {} },
    { type: "subagent/catalog", seq: 15, data: {} },
    { type: "compaction/summary", seq: 16, data: {} },
    { type: "plugin:archive-compression/digest", seq: 17, ignorable: true, data: {} },
    { type: "session/title", seq: 18, data: { title: "标题" } },
    userEvent(19, "not human", "plugin:other"),
    { type: "assistant/message", seq: 20, data: { content: [{ type: "reasoning", text: "hidden" }], role: "assistant" } },
  ];
  const extracted = extractSessionInput(events);
  assert.equal(
    extracted,
    [
      "[#0 user/message] hello world",
      "[#1 assistant/message] reply text",
      "[#2 tool/call] readFile({\"path\":\"a.ts\"})",
      "[#4 tool/result] result text",
    ].join("\n"),
  );
});

test("extractSessionInput: per-item caps append …[截断]; tool/result keeps head 120 + … + tail 120", () => {
  const longUser = "用".repeat(4500);
  const longAssistant = "助".repeat(2300);
  const longArgs = "x".repeat(400);
  const longResult = `${"头".repeat(130)}${"尾".repeat(140)}`;
  const events = [
    userEvent(0, longUser),
    assistantEvent(1, longAssistant),
    toolCallEvent(2, "tool", { data: longArgs }),
    toolResultEvent(3, longResult),
  ];
  const lines = extractSessionInput(events).split("\n");
  const userCap = lines[0].slice("[#0 user/message] ".length);
  assert.equal(Array.from(userCap).length, 4000 + Array.from(TRUNCATED_MARKER).length);
  assert.ok(userCap.endsWith(TRUNCATED_MARKER));
  const assistantCap = lines[1].slice("[#1 assistant/message] ".length);
  assert.equal(Array.from(assistantCap).length, 2000 + Array.from(TRUNCATED_MARKER).length);
  assert.ok(assistantCap.endsWith(TRUNCATED_MARKER));
  const toolCallLine = lines[2].slice("[#2 tool/call] ".length);
  assert.equal(Array.from(toolCallLine).length, 200 + Array.from(TRUNCATED_MARKER).length);
  assert.ok(toolCallLine.endsWith(TRUNCATED_MARKER));
  const toolResultLine = lines[3].slice("[#3 tool/result] ".length);
  assert.equal(toolResultLine, `${"头".repeat(120)}…${"尾".repeat(120)}`);
  // Short tool result passes through untouched.
  assert.equal(extractSessionInput([toolResultEvent(0, "short")]), "[#0 tool/result] short");
});

test("extractSessionInput: default value budget keeps high-priority candidates in seq order without a head/tail marker", () => {
  const events = [];
  for (let i = 0; i < 30; i += 1) events.push(userEvent(i, `${i}:`.padEnd(4000, String(i % 10))));
  const detailed = extractSessionInputDetailed(events);
  assert.equal(detailed.truncated, true);
  assert.ok(detailed.extractedChars > detailed.sentChars);
  assert.ok(detailed.sentChars <= DEFAULT_EVIDENCE_BUDGET_CHARS);
  assert.ok(!detailed.text.includes(TOTAL_TRUNCATED_MARKER));
  const lines = detailed.text.split("\n");
  assert.ok(lines.length > 0 && lines.length < 30);
  assert.ok(lines.every((line) => line.includes(" user/message] ")));
  const seqs = lines.map((line) => Number(line.match(/^\[#(\d+)/)?.[1]));
  assert.deepEqual(seqs, [...seqs].sort((a, b) => a - b), "selected evidence stays chronological");
  assert.ok(seqs[0] === 0, "equal-priority candidates keep the earliest first when the budget is limited");
  // Empty input -> empty string.
  assert.equal(extractSessionInput([]), "");
  assert.equal(extractSessionInput([{ type: "turn/start", seq: 0 }]), "");
});

test("splitIntoChunks: greedy newline packing <= 12,000 cp per chunk, max 8 chunks, empty -> []", () => {
  assert.deepEqual(splitIntoChunks("   "), []);
  assert.deepEqual(splitIntoChunks("single line"), ["single line"]);
  const line = "a".repeat(100);
  const lines = Array.from({ length: 500 }, (_, i) => `${i}:${line}`);
  const text = lines.join("\n");
  const chunks = splitIntoChunks(text, 12_000);
  assert.ok(chunks.length >= 2 && chunks.length <= MAX_CHUNKS);
  for (const chunk of chunks) assert.ok(Array.from(chunk).length <= 12_000);
  assert.equal(chunks.join("\n"), text);
  // A single oversized segment is hard-split at the cap.
  const big = "b".repeat(25_000);
  const hard = splitIntoChunks(big, 12_000);
  assert.equal(hard.length, 3);
  assert.equal(Array.from(hard[0]).length, 12_000);
  assert.equal(Array.from(hard[1]).length, 12_000);
  assert.equal(Array.from(hard[2]).length, 1000);
  assert.equal(hard.join(""), big);
  // Total 96,000 characters of line-packed input never exceeds MAX_CHUNKS.
  const maxText = Array.from({ length: 240 }, () => "c".repeat(400)).join("\n");
  assert.ok(splitIntoChunks(maxText, 12_000).length <= MAX_CHUNKS);
});

test("buildMetadataBlock literal", () => {
  const activityAt = Date.parse("2026-12-29T12:00:00.000Z");
  assert.equal(
    buildMetadataBlock({ projectTitle: "example-project", title: "修复归档", activityAt, level: 3 }),
    [
      "【会话元数据】",
      "项目：example-project",
      "会话标题：修复归档",
      "归档时间：2026-12-29T12:00:00.000Z",
      "当前级别：L3（month）",
    ].join("\n"),
  );
});

test("buildReduceInput: level instruction first, metadata, optional previous digest section, 【会话内容】", () => {
  const activityAt = Date.parse("2026-12-29T12:00:00.000Z");
  const base = { level: 3, projectTitle: "proj", title: "标题", activityAt, chunk: "会话正文" };
  const withoutPrev = buildReduceInput(base);
  assert.ok(withoutPrev.startsWith(LEVEL_INSTRUCTIONS[3]));
  assert.ok(withoutPrev.includes("【会话元数据】"));
  assert.ok(!withoutPrev.includes("【上一级摘要】"));
  assert.ok(withoutPrev.includes("【会话内容】\n会话正文"));
  const prev = canonicalDigestJson({
    title: "标题", summary: "旧摘要", facts: ["f"], decisions: [], files: [], preferences: [], openItems: [],
  });
  const withPrev = buildReduceInput({ ...base, digestInput: prev });
  assert.ok(withPrev.includes("【上一级摘要】"));
  assert.ok(withPrev.includes(prev));
  assert.ok(withPrev.includes("请在此基础上按当前级别进一步压缩，不要编造新信息"));
  const mapReduce = buildReduceInput({ ...base, mapSummaries: "- 要点A\n---\n- 要点B" });
  assert.ok(mapReduce.endsWith("- 要点A\n---\n- 要点B"));
});

test("buildMapInput / buildMapInstruction literal", () => {
  const activityAt = Date.parse("2026-12-29T12:00:00.000Z");
  assert.equal(
    buildMapInstruction(2, 5),
    "下面是同一会话的第 2/5 段内容。请按系统指令压缩为不超过 400 token 的纯文本要点列表，保留决策、过程、文件路径、用户偏好、未完成事项；丢弃寒暄、重复与工具原始输出；不要编造。",
  );
  const input = buildMapInput({ level: 3, projectTitle: "proj", title: "标题", activityAt, chunk: "片段正文", index: 1, count: 3 });
  assert.ok(input.startsWith(buildMapInstruction(1, 3)));
  assert.ok(input.includes("【会话元数据】"));
  assert.ok(input.includes("【会话片段】（第 1/3 段）"));
  assert.ok(input.endsWith("\n片段正文"));
});

test("parseDigestJson: fences stripped, first { to last }, invalid -> DigestOutputError(INVALID_OUTPUT)", () => {
  assert.deepEqual(parseDigestJson('{"summary":"x"}'), { summary: "x" });
  assert.deepEqual(parseDigestJson("```json\n{\"summary\":\"x\"}\n```"), { summary: "x" });
  assert.deepEqual(parseDigestJson("前言 {\"summary\":\"x\"} 后记"), { summary: "x" });
  assert.throws(() => parseDigestJson("no json here"), (error) => error instanceof DigestOutputError && error.code === "INVALID_OUTPUT");
  assert.throws(() => parseDigestJson("{not valid}"), (error) => error instanceof DigestOutputError && error.code === "INVALID_OUTPUT");
  assert.throws(() => parseDigestJson("[1,2,3]"), (error) => error instanceof DigestOutputError && error.code === "INVALID_OUTPUT");
});

test("normalizeDigest: summary cap, list limits, 180-cp item truncation, all keys required, strict rejection", () => {
  const raw = {
    summary: "摘".repeat(2500),
    facts: Array.from({ length: 15 }, (_, i) => ` fact-${i} `),
    decisions: ["决策"],
    files: ["a.ts"],
    preferences: ["p", "  "],
    openItems: ["o1", "o2", "o3", "o4", "o5", "o6"],
    unknown: "ignored",
  };
  const digest = normalizeDigest(raw, 2, "标题");
  assert.equal(digest.title, "标题");
  assert.equal(Array.from(digest.summary).length, 2000);
  assert.equal(digest.facts.length, 10);
  assert.equal(digest.facts[0], "fact-0");
  assert.ok(digest.facts.every((item) => item.startsWith("fact-")));
  assert.deepEqual(digest.preferences, ["p"]);
  assert.equal(digest.openItems.length, 5);
  const longItem = "长".repeat(300);
  const truncated = normalizeDigest({ summary: "s", facts: [longItem], decisions: [], files: [], preferences: [], openItems: [] }, 2);
  assert.equal(Array.from(truncated.facts[0]).length, MAX_DIGEST_ITEM_CHARS);
  assert.ok(truncated.facts[0].endsWith("…"));
  // L5 tighter budgets.
  const l5 = normalizeDigest({ summary: "字".repeat(500), facts: ["1", "2", "3"], decisions: ["a", "b"], files: ["a", "b", "c"], preferences: ["a", "b"], openItems: ["a", "b", "c"] }, 5);
  assert.equal(Array.from(l5.summary).length, 300);
  assert.equal(l5.facts.length, 2);
  assert.equal(l5.decisions.length, 1);
  assert.equal(l5.files.length, 2);
  assert.equal(l5.preferences.length, 1);
  assert.equal(l5.openItems.length, 2);
  // Every list key must be explicit; empty arrays are allowed, missing/null keys are not.
  const explicitEmpty = normalizeDigest({ summary: "ok", facts: [], decisions: [], files: [], preferences: [], openItems: [] }, 3);
  assert.deepEqual([explicitEmpty.facts, explicitEmpty.decisions, explicitEmpty.files, explicitEmpty.preferences, explicitEmpty.openItems], [[], [], [], [], []]);
  assert.throws(() => normalizeDigest({ summary: "ok" }, 3), (error) => error.code === "INVALID_OUTPUT");
  assert.throws(() => normalizeDigest({ summary: "ok", facts: [], decisions: [], files: [], preferences: [], openItems: null }, 3), (error) => error.code === "INVALID_OUTPUT");
  // Rejections: non-array and non-string elements are never silently dropped.
  assert.throws(() => normalizeDigest({ summary: "   ", facts: [], decisions: [], files: [], preferences: [], openItems: [] }, 2), (error) => error.code === "INVALID_OUTPUT");
  assert.throws(() => normalizeDigest({ summary: "x", facts: "not-array", decisions: [], files: [], preferences: [], openItems: [] }, 2), (error) => error.code === "INVALID_OUTPUT");
  assert.throws(() => normalizeDigest({ summary: "x", facts: [], decisions: [7], files: [], preferences: [], openItems: [] }, 2), (error) => error.code === "INVALID_OUTPUT");
  assert.throws(() => normalizeDigest("nope", 2), (error) => error.code === "INVALID_OUTPUT");
  // parseDigestOutput composes parse + normalize.
  const parsed = parseDigestOutput(JSON.stringify({ summary: "s", facts: ["f"], decisions: [], files: [], preferences: [], openItems: [] }), 4, "t");
  assert.equal(parsed.title, "t");
  assert.deepEqual(parsed.facts, ["f"]);
});

test("canonicalDigestJson key order + digestHashOf = sha256 of canonical JSON", () => {
  const digest = {
    title: "T", summary: "S", facts: ["f1"], decisions: ["d1"], files: ["a.ts"],
    preferences: ["p1"], openItems: ["o1"],
  };
  const canonical = canonicalDigestJson(digest);
  assert.equal(canonical, '{"title":"T","summary":"S","facts":["f1"],"decisions":["d1"],"files":["a.ts"],"preferences":["p1"],"openItems":["o1"]}');
  const hash = digestHashOf(digest);
  assert.equal(hash, sha256Hex(canonical));
  assert.match(hash, /^[0-9a-f]{64}$/);
});

test("renderDigestText literal: prefix, level line, section headers, bullet lines, （无） for empty lists", () => {
  const digest = {
    title: "标题A", summary: "摘要A", facts: ["事实1", "事实2"], decisions: ["决策1"],
    files: ["a.ts"], preferences: ["偏好1"], openItems: [],
  };
  const text = renderDigestText(digest, 3);
  assert.equal(
    text,
    [
      "【归档压缩摘要】",
      "级别：L3",
      "标题：标题A",
      "摘要：摘要A",
      "要点：",
      "- 事实1",
      "- 事实2",
      "决策：",
      "- 决策1",
      "涉及文件：",
      "- a.ts",
      "偏好：",
      "- 偏好1",
      "未完成：",
      "（无）",
    ].join("\n"),
  );
  assert.ok(text.startsWith("【归档压缩摘要】\n级别：L3\n"));
  const empty = renderDigestText({ title: "T", summary: "S", facts: [], decisions: [], files: [], preferences: [], openItems: [] }, 5);
  assert.equal((empty.match(/（无）/g) ?? []).length, 5);
  assert.ok(empty.includes("级别：L5"));
});

test("extractSessionInputDetailed reports candidate vs sent chars under the default value budget", () => {
  const events = Array.from({ length: 30 }, (_, i) => userEvent(i, "X".repeat(4000)));
  const detailed = extractSessionInputDetailed(events);
  assert.equal(detailed.truncated, true);
  assert.ok(detailed.extractedChars > detailed.sentChars);
  assert.ok(detailed.sentChars <= DEFAULT_EVIDENCE_BUDGET_CHARS);
  assert.ok(!detailed.text.includes(TOTAL_TRUNCATED_MARKER));
  const small = extractSessionInputDetailed([userEvent(0, "hello")]);
  assert.equal(small.truncated, false);
  assert.equal(small.extractedChars, small.sentChars);
  assert.equal(small.text, "[#0 user/message] hello");
});

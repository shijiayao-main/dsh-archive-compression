// test/session-evidence.test.mjs — structured DSH extraction: tool call/result pairing,
// typed summaries, here-doc trimming, final-answer caps, priority budgeting.
import test from "node:test";
import assert from "node:assert/strict";
import {
  extractSessionInputDetailed,
  TRUNCATED_MARKER,
  CAP_ASSISTANT_MESSAGE,
  CAP_FINAL_ASSISTANT_MESSAGE,
} from "../src/session-evidence.ts";

const userEvent = (seq, text) => ({
  type: "user/message", seq, time: 1000 + seq,
  data: { content: [{ type: "text", text }], source: { kind: "user" }, role: "user", id: `u${seq}` },
});
const assistantEvent = (seq, text, turn = 1) => ({
  type: "assistant/message", seq, time: 1000 + seq,
  data: { turn, step: 1, message: { role: "assistant", content: [{ type: "text", text }], id: `a${seq}` } },
});
const toolCall = (seq, callId, name, args) => ({
  type: "tool/call", seq, time: 1000 + seq,
  data: { callId, name, arguments: JSON.stringify(args) },
});
const toolResult = (seq, callId, text, { isError = false, meta } = {}) => ({
  type: "tool/result", seq, time: 1000 + seq,
  data: {
    message: { role: "tool", toolCallId: callId, isError, content: [{ type: "text", text }] },
    ...(meta === undefined ? {} : { meta }),
  },
});

test("paired tools become one structured evidence line; read bodies are summarized, not dumped", () => {
  const readBody = `${"L".repeat(1000)}\nsecond line`;
  const events = [
    userEvent(0, "Fix the bug"),
    assistantEvent(1, "Checking the file."),
    toolCall(2, "read-1", "read", { file_path: "/repo/src/a.ts", offset: 1, limit: 20 }),
    toolResult(3, "read-1", readBody, {
      meta: {
        path: "/repo/src/a.ts", offset: 1, totalLines: 100, lang: "ts",
        lines: [{ number: 1, text: "L".repeat(1000) }, { number: 2, text: "second line" }],
      },
    }),
    toolCall(4, "bash-1", "bash", { description: "Run tests", command: "cat <<'EOF'\nsecret body\nEOF\npnpm test" }),
    toolResult(5, "bash-1", "FAIL src/a.test.ts\nTests: 1 failed", { meta: { cwd: "/repo" } }),
    toolCall(6, "edit-1", "edit", { file_path: "/repo/src/a.ts", old_string: "old", new_string: "newer" }),
    toolResult(7, "edit-1", "ok", { meta: { path: "/repo/src/a.ts", diffs: [{ path: "/repo/src/a.ts" }] } }),
    toolCall(8, "skill-1", "skill", { name: "demo-skill" }),
    toolResult(9, "skill-1", "<skill_content name=\"demo-skill\">very long instructions</skill_content>"),
    assistantEvent(10, "Fixed the bug."),
  ];
  const detailed = extractSessionInputDetailed(events);
  assert.equal(detailed.truncated, false);
  assert.equal(detailed.sentChars, detailed.extractedChars);
  const lines = detailed.text.split("\n");
  assert.equal(lines.length, 7);
  assert.equal(lines[0], "[#0 user/message] Fix the bug");
  assert.equal(lines[1], "[#1 assistant/message] Checking the file.");
  assert.ok(lines[2].startsWith("[#2→3 tool] read · path: /repo/src/a.ts · offset: 1 · limit: 20 → lines: 1-2/100 · lang: ts · excerpt: "));
  assert.ok(lines[2].includes("…[截断]"));
  assert.ok(lines[2].includes("second line"));
  assert.ok(!lines[2].includes("L".repeat(151)), "read excerpt is capped below the whole file");
  assert.equal(lines[3], "[#4→5 tool] bash · desc: Run tests · cmd: cat <<'EOF' pnpm test → output: FAIL src/a.test.ts Tests: 1 failed");
  assert.equal(lines[4], "[#6→7 tool] edit · path: /repo/src/a.ts · oldChars: 3 · newChars: 5 → diffs: 1");
  assert.equal(lines[5], "[#8→9 tool] skill · name: demo-skill");
  assert.equal(lines[6], "[#10 assistant/message] Fixed the bug.");
  assert.ok(!detailed.text.includes("secret body"), "here-doc body is not evidence");
  assert.ok(!detailed.text.includes("very long instructions"), "successful skill instructions are dropped");
  assert.ok(lines[2].length < readBody.length, "read line must be shorter than its raw body");
});

test("isError tool results are kept as an explicit error summary", () => {
  const events = [
    toolCall(0, "c1", "bash", { command: "cat /secret" }),
    toolResult(1, "c1", "permission denied", { isError: true }),
  ];
  const detailed = extractSessionInputDetailed(events);
  assert.equal(
    detailed.text,
    "[#0→1 tool] bash · cmd: cat /secret → error: permission denied",
  );
});

test("turn-final assistant messages get a larger cap than intermediate messages", () => {
  const events = [
    assistantEvent(0, "I".repeat(2300), 1),
    assistantEvent(1, "F".repeat(4500), 1),
  ];
  const lines = extractSessionInputDetailed(events).text.split("\n");
  assert.equal(lines.length, 2);
  const intermediate = lines[0].slice(lines[0].indexOf("] ") + 2);
  const final = lines[1].slice(lines[1].indexOf("] ") + 2);
  assert.equal(Array.from(intermediate).length, CAP_ASSISTANT_MESSAGE + Array.from(TRUNCATED_MARKER).length);
  assert.equal(Array.from(final).length, CAP_FINAL_ASSISTANT_MESSAGE + Array.from(TRUNCATED_MARKER).length);
  assert.ok(intermediate.endsWith(TRUNCATED_MARKER));
  assert.ok(final.endsWith(TRUNCATED_MARKER));
});

test("budget selection keeps user goals and final answers ahead of routine tool detail", () => {
  const events = [
    userEvent(0, "U".repeat(80)),
    toolCall(1, "c1", "bash", { description: "routine" }),
    toolResult(2, "c1", "O".repeat(600)),
    assistantEvent(3, "A".repeat(80), 1),
  ];
  const detailed = extractSessionInputDetailed(events, undefined, { maxChars: 250 });
  assert.equal(detailed.truncated, true);
  assert.ok(detailed.sentChars <= 250);
  assert.ok(detailed.text.includes("[#0 user/message]"));
  assert.ok(detailed.text.includes("[#3 assistant/message]"));
  assert.ok(!detailed.text.includes(" tool]"), "routine tool pair does not fit the 250-char budget");
  const seqs = detailed.text.split("\n").map((line) => Number(line.match(/^\[#(\d+)/)?.[1]));
  assert.deepEqual(seqs, [0, 3], "selected evidence stays chronological");
});

test("a tight budget prioritizes an error/test signal over an equal-name routine tool result", () => {
  const events = [
    toolCall(0, "ok-1", "bash", {}),
    toolResult(1, "ok-1", "ok"),
    toolCall(2, "bad-1", "bash", {}),
    toolResult(3, "bad-1", "Tests: 1 failed"),
  ];
  const full = extractSessionInputDetailed(events, undefined, { maxChars: 100_000 }).text.split("\n");
  assert.equal(full.length, 2);
  const errorLine = full.find((line) => line.includes("Tests: 1 failed"));
  const routineLine = full.find((line) => line.includes("output: ok"));
  assert.ok(errorLine && routineLine);
  const detailed = extractSessionInputDetailed(events, undefined, { maxChars: Array.from(errorLine).length });
  assert.equal(detailed.text, errorLine);
  assert.equal(detailed.truncated, true);
  assert.ok(detailed.sentChars <= Array.from(errorLine).length);
  assert.ok(!detailed.text.includes("output: ok"));
});

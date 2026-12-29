// test/evidence.test.mjs — pure priority budgeting: highest priority first, chronological output,
// no partial items, exact character accounting.
import test from "node:test";
import assert from "node:assert/strict";
import { selectEvidence } from "../src/evidence.ts";

test("selectEvidence keeps priority order then restores chronology, and counts candidate text plus newlines", () => {
  const candidates = [
    { order: 10, priority: 10, text: "low" },
    { order: 3, priority: 90, text: "high-early" },
    { order: 5, priority: 90, text: "high-late" },
    { order: 1, priority: 50, text: "mid" },
  ];
  const selected = selectEvidence(candidates, 100);
  assert.equal(selected.truncated, false);
  assert.equal(selected.text, "mid\nhigh-early\nhigh-late\nlow");
  assert.equal(selected.sentChars, Array.from(selected.text).length);
  assert.equal(selected.extractedChars, selected.sentChars);
});

test("selectEvidence skips an oversized candidate instead of truncating it, then fills with a smaller one", () => {
  const selected = selectEvidence([
    { order: 1, priority: 100, text: "x".repeat(50) },
    { order: 2, priority: 50, text: "small" },
    { order: 3, priority: 1, text: "tail" },
  ], 14);
  assert.equal(selected.text, "small\ntail");
  assert.equal(selected.truncated, true);
  assert.equal(selected.sentChars, 10);
  assert.ok(selected.extractedChars > selected.sentChars);
});

test("selectEvidence returns empty for empty/no-fit input and normalizes invalid budgets", () => {
  assert.deepEqual(selectEvidence([], 100), { text: "", extractedChars: 0, sentChars: 0, truncated: false });
  assert.deepEqual(selectEvidence([{ order: 1, priority: 1, text: "abc" }], 2), {
    text: "", extractedChars: 3, sentChars: 0, truncated: true,
  });
  assert.equal(selectEvidence([{ order: 1, priority: 1, text: "abc" }], Number.NaN).sentChars, 0);
  assert.equal(selectEvidence([{ order: 1, priority: 1, text: "abc" }], Number.POSITIVE_INFINITY).sentChars, 0);
});

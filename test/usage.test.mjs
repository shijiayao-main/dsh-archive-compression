// test/usage.test.mjs — DSH TokenUsage normalization, aggregation and persisted-shape validation.
import test from "node:test";
import assert from "node:assert/strict";
import { usageFromProvider, sumUsage, parseStoredUsage } from "../src/usage.ts";

test("usageFromProvider normalizes disjoint input/cache/output counters and derives total only when absent", () => {
  assert.deepEqual(usageFromProvider({
    inputTokens: 100,
    cacheReadTokens: 20,
    cacheWriteTokens: 5,
    outputTokens: 50,
    reasoningTokens: 10,
  }), {
    calls: 1,
    inputTokens: 100,
    cacheReadTokens: 20,
    cacheWriteTokens: 5,
    outputTokens: 50,
    reasoningTokens: 10,
    totalTokens: 175,
  });
  assert.equal(usageFromProvider({ inputTokens: 1, outputTokens: 2, totalTokens: 999, cacheReadTokens: 3 }).totalTokens, 999);
  assert.deepEqual(usageFromProvider({ totalTokens: 42 }), {
    calls: 1,
    inputTokens: 0,
    cacheReadTokens: 0,
    cacheWriteTokens: 0,
    outputTokens: 0,
    reasoningTokens: 0,
    totalTokens: 42,
  });
});

test("usageFromProvider treats missing, negative-only, non-finite and non-object payloads as no usage", () => {
  for (const value of [undefined, null, {}, { inputTokens: "x" }, { inputTokens: -1 }, { inputTokens: Number.NaN }, [], 5]) {
    assert.equal(usageFromProvider(value), null, `value=${JSON.stringify(value)}`);
  }
  assert.equal(usageFromProvider({ inputTokens: 10, cacheReadTokens: -3 }).cacheReadTokens, 0, "negative optional counter is not trusted");
});

test("sumUsage aggregates multiple provider calls (map + reduce) and returns null when empty", () => {
  const first = usageFromProvider({ inputTokens: 10, cacheReadTokens: 2, outputTokens: 3, reasoningTokens: 1, totalTokens: 15 });
  const second = usageFromProvider({ inputTokens: 20, cacheWriteTokens: 4, outputTokens: 5, totalTokens: 29 });
  assert.deepEqual(sumUsage([first, second]), {
    calls: 2,
    inputTokens: 30,
    cacheReadTokens: 2,
    cacheWriteTokens: 4,
    outputTokens: 8,
    reasoningTokens: 1,
    totalTokens: 44,
  });
  assert.equal(sumUsage([]), null);
});

test("parseStoredUsage validates core counters, defaults optional legacy fields, and rejects corrupt shapes", () => {
  assert.deepEqual(parseStoredUsage({
    calls: 2, inputTokens: 10, cacheReadTokens: 2, cacheWriteTokens: 3, outputTokens: 4, reasoningTokens: 1, totalTokens: 19,
  }), {
    calls: 2, inputTokens: 10, cacheReadTokens: 2, cacheWriteTokens: 3, outputTokens: 4, reasoningTokens: 1, totalTokens: 19,
  });
  assert.deepEqual(parseStoredUsage({ calls: 1, inputTokens: 1, outputTokens: 2, totalTokens: 3 }), {
    calls: 1, inputTokens: 1, cacheReadTokens: 0, cacheWriteTokens: 0, outputTokens: 2, reasoningTokens: 0, totalTokens: 3,
  });
  for (const value of [
    null,
    [],
    { calls: 1, inputTokens: 1, outputTokens: 2 },
    { calls: -1, inputTokens: 1, outputTokens: 2, totalTokens: 3 },
    { calls: 1, inputTokens: "1", outputTokens: 2, totalTokens: 3 },
    { calls: 1, inputTokens: 1, outputTokens: 2, totalTokens: 3, cacheReadTokens: -1 },
  ]) {
    assert.equal(parseStoredUsage(value), null, `value=${JSON.stringify(value)}`);
  }
});

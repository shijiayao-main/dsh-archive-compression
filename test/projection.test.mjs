// test/projection.test.mjs — projection cache delete+write call shapes, capability
// degradation warnings, and validateRewrittenLog official-read checks.
import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  invalidateProjectionCache, rebuildProjectionCache, refreshProjectionCache,
  validateRewrittenLog, expectedDigestTextOf,
} from "../src/projection.ts";
import { buildDigestLog, buildLosslessLog } from "../src/session-log.ts";
import { renderDigestText, digestHashOf } from "../src/digest.ts";
import { decodeZstdFrames, encodeZstdFrames, sha256Hex } from "./helpers/fake-host.mjs";
import { WARNING_CODES } from "../src/contracts.ts";

const NOW = Date.parse("2026-12-29T12:00:00.000Z");
const HEADER = { type: "session", version: 4, id: "s1", createdAt: NOW - 1000, cwd: "/p", isSeeded: false, delegationDepth: 0, agentPreset: "standard" };
const DIGEST = { title: "标题", summary: "摘要", facts: ["f"], decisions: [], files: [], preferences: [], openItems: [] };
const ACTIVITY_AT = NOW - 5000;

function makeCtx(services) {
  const warnings = [];
  return {
    warnings,
    get(name) { return services[name]; },
    logger: { warn: (...args) => warnings.push(args.map(String).join(" ")) },
  };
}

function cacheFixture() {
  const calls = { deletes: [], writes: [] };
  return {
    calls,
    cache: {
      requireTable() {
        return { async delete(id) { calls.deletes.push(id); } };
      },
      async write(session) { calls.writes.push(session); },
    },
  };
}

test("invalidateProjectionCache: requireTable().delete(sessionId); missing capability degrades silently; throw warns", async () => {
  const { cache, calls } = cacheFixture();
  const ok = await invalidateProjectionCache(makeCtx({ sessionProjectionCache: cache }), "s1");
  assert.deepEqual(calls.deletes, ["s1"]);
  assert.equal(ok.invalidated, true);
  assert.deepEqual(ok.warnings, []);
  const missing = await invalidateProjectionCache(makeCtx({}), "s1");
  assert.equal(missing.invalidated, false);
  assert.deepEqual(missing.warnings, []);
  const ctx = makeCtx({ sessionProjectionCache: { requireTable: () => ({ async delete() { throw new Error("locked"); } }) } });
  const failed = await invalidateProjectionCache(ctx, "s1");
  assert.equal(failed.invalidated, false);
  assert.deepEqual(failed.warnings, [WARNING_CODES.projectionCacheInvalidateFailed]);
  assert.ok(ctx.warnings.some((line) => line.includes("PROJECTION_CACHE_INVALIDATE_FAILED")));
});

test("rebuildProjectionCache: sessionData.open(id,{mode:'read'}) -> cache.write({id, header, inheritedEventCount, readonlyView})", async () => {
  const { cache, calls } = cacheFixture();
  const data = { header: HEADER, inheritedEventCount: 0, events: [] };
  const opened = [];
  const sessionData = {
    async open(id, options) {
      opened.push({ id, options });
      return data;
    },
  };
  const result = await rebuildProjectionCache(makeCtx({ sessionProjectionCache: cache, sessionData }), "s1");
  assert.equal(result.rebuilt, true);
  assert.deepEqual(result.warnings, []);
  assert.deepEqual(opened, [{ id: "s1", options: { mode: "read" } }]);
  assert.equal(calls.writes.length, 1);
  const written = calls.writes[0];
  assert.equal(written.id, "s1");
  assert.equal(written.header, HEADER);
  assert.equal(written.inheritedEventCount, 0);
  assert.equal(typeof written.readonlyView, "function");
  assert.equal(written.readonlyView(), data);
  // Missing capability -> warning PROJECTION_CACHE_UNAVAILABLE, no throw.
  const unavailable = await rebuildProjectionCache(makeCtx({}), "s1");
  assert.equal(unavailable.rebuilt, false);
  assert.deepEqual(unavailable.warnings, [WARNING_CODES.projectionCacheUnavailable]);
  const noData = await rebuildProjectionCache(makeCtx({ sessionProjectionCache: cache }), "s1");
  assert.equal(noData.rebuilt, false);
  assert.deepEqual(noData.warnings, [WARNING_CODES.projectionCacheUnavailable]);
  // open/write failure -> warning PROJECTION_CACHE_REBUILD_FAILED.
  const failingCtx = makeCtx({ sessionProjectionCache: cache, sessionData: { async open() { throw new Error("missing"); } } });
  const failed = await rebuildProjectionCache(failingCtx, "s1");
  assert.equal(failed.rebuilt, false);
  assert.deepEqual(failed.warnings, [WARNING_CODES.projectionCacheRebuildFailed]);
  assert.ok(failingCtx.warnings.some((line) => line.includes("PROJECTION_CACHE_REBUILD_FAILED")));
});

test("refreshProjectionCache: delete before rebuild write", async () => {
  const sequence = [];
  const cache = {
    requireTable: () => ({ async delete(id) { sequence.push(`delete:${id}`); } }),
    async write(session) { sequence.push(`write:${session.id}`); },
  };
  const sessionData = { async open(id) { return { header: { ...HEADER, id }, inheritedEventCount: 0 }; } };
  const result = await refreshProjectionCache(makeCtx({ sessionProjectionCache: cache, sessionData }), "s1");
  assert.deepEqual(sequence, ["delete:s1", "write:s1"]);
  assert.equal(result.invalidated, true);
  assert.equal(result.rebuilt, true);
  assert.deepEqual(result.warnings, []);
});

function digestLogFixture() {
  const built = buildDigestLog({
    header: HEADER, projectKey: "ws-1", bucketKey: "2026-11", level: 3, digest: DIGEST,
    originalHash: "a".repeat(64), inputHash: "b".repeat(64),
    chain: [{ level: 3, bucketKey: "2026-11", digestHash: digestHashOf(DIGEST), inputHash: "b".repeat(64), fileBytes: 100, plainBytes: 200, at: NOW, reason: "initial", model: null }],
    activityAt: ACTIVITY_AT, model: null, processedAt: NOW, originalFile: 500, originalPlain: 1000,
    idFactory: () => "fixed-id",
  });
  const dir = mkdtempSync(join(tmpdir(), "dsh-ac-proj-"));
  const targetPath = join(dir, "session.v4.jsonl.zstd");
  writeFileSync(targetPath, built.targetBytes);
  return { built, targetPath, cleanup: () => rmSync(dir, { recursive: true, force: true }) };
}

function sessionDataFor(events, headerOverrides = {}) {
  return {
    sessionData: {
      async open() {
        return { header: { ...HEADER, ...headerOverrides }, inheritedEventCount: 0, events };
      },
    },
  };
}

test("validateRewrittenLog digest: official-read checks pass for the 3-event structure", async () => {
  const { built, targetPath, cleanup } = digestLogFixture();
  try {
    const ctx = makeCtx(sessionDataFor(built.events));
    const result = await validateRewrittenLog(ctx, {
      sessionId: "s1", kind: "digest", targetPlainHash: built.targetPlainHash, targetPath,
      expectedTitle: "标题", expectedDigestText: renderDigestText(DIGEST, 3), expectedActivityAt: ACTIVITY_AT,
    });
    assert.deepEqual(result, { ok: true });
  } finally {
    cleanup();
  }
});

test("validateRewrittenLog digest: each structural mismatch returns ok:false with an error", async () => {
  const { built, targetPath, cleanup } = digestLogFixture();
  try {
    const [message, titleEvent, recordEvent] = built.events.map((event) => structuredClone(event));
    const base = {
      sessionId: "s1", kind: "digest", targetPlainHash: built.targetPlainHash, targetPath,
      expectedTitle: "标题", expectedDigestText: renderDigestText(DIGEST, 3), expectedActivityAt: ACTIVITY_AT,
    };
    const negatives = [];
    const mutate = (fn, inputOverride = {}) => {
      const events = built.events.map((event) => structuredClone(event));
      fn(events);
      negatives.push({ label: fn.toString(), events, input: { ...base, ...inputOverride } });
    };
    mutate((events) => events.pop());
    mutate((events) => { events[0].type = "assistant/message"; });
    mutate((events) => { events[0].data.source = { kind: "plugin:other" }; });
    mutate((events) => { events[0].data.content[0].text = "no prefix"; });
    mutate((events) => { events[0].time = ACTIVITY_AT + 1; });
    mutate((events) => { events[1].type = "user/message"; });
    mutate((events) => { events[1].data.messageSeqs = [0]; });
    mutate((events) => { events[1].data.source = { kind: "plugin:other" }; });
    mutate((events) => { events[1].data.title = "别的标题"; });
    mutate((events) => { events[2].ignorable = false; });
    mutate((events) => { events[2].type = "plugin:other/record"; });
    mutate((events) => { events[2].data.sessionId = "other"; });
    mutate((events) => { delete events[2].data.digest; });
    negatives.push({
      label: "header id",
      events: built.events,
      input: base,
      header: { id: "other" },
    });
    for (const { label, events, input, header } of negatives) {
      const result = await validateRewrittenLog(makeCtx(sessionDataFor(events, header ?? {})), input);
      assert.equal(result.ok, false, `must reject: ${label}`);
      assert.equal(typeof result.error, "string");
      assert.ok(result.error.length > 0);
    }
    // Header/version/isSeeded/inheritedEventCount mismatches.
    for (const [headerOverrides, dataOverrides] of [
      [{ version: 3 }, {}],
      [{ isSeeded: true }, {}],
      [{}, { inheritedEventCount: 2 }],
    ]) {
      const ctx = makeCtx({
        sessionData: {
          async open() {
            return { header: { ...HEADER, ...headerOverrides }, inheritedEventCount: 0, ...dataOverrides, events: built.events };
          },
        },
      });
      const result = await validateRewrittenLog(ctx, base);
      assert.equal(result.ok, false);
    }
    // targetPlainHash mismatch with the target file bytes.
    const hashMismatch = await validateRewrittenLog(makeCtx(sessionDataFor(built.events)), { ...base, targetPlainHash: "0".repeat(64) });
    assert.equal(hashMismatch.ok, false);
    assert.ok(hashMismatch.error.includes("哈希"));
    void message; void titleEvent; void recordEvent;
  } finally {
    cleanup();
  }
});

test("validateRewrittenLog lossless: event count check + target plain hash; target plaintext sha256 matches", async () => {
  const dir = mkdtempSync(join(tmpdir(), "dsh-ac-proj-lossless-"));
  try {
    const plain = Buffer.from(`${JSON.stringify(HEADER)}\n${JSON.stringify({ type: "user/message", seq: 0, time: 1, data: { source: { kind: "user" }, content: [] } })}\n`, "utf8");
    const bytes = buildLosslessLog(plain); // plaintext -> re-framed lossless (2 checksummed frames)
    const targetPath = join(dir, "session.v4.jsonl.zstd");
    writeFileSync(targetPath, bytes);
    const targetPlainHash = sha256Hex(plain);
    const events = [{ type: "user/message", seq: 0, time: 1, data: { source: { kind: "user" }, content: [] } }];
    const ctx = makeCtx(sessionDataFor(events));
    const ok = await validateRewrittenLog(ctx, { sessionId: "s1", kind: "lossless", targetPlainHash, targetPath, expectedEventCount: 1 });
    assert.deepEqual(ok, { ok: true });
    const badCount = await validateRewrittenLog(ctx, { sessionId: "s1", kind: "lossless", targetPlainHash, targetPath, expectedEventCount: 2 });
    assert.equal(badCount.ok, false);
    assert.ok(badCount.error.includes("L1"));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("validateRewrittenLog: falls back to sessionPersistence when sessionData is absent; missing readers fail closed", async () => {
  const { built, targetPath, cleanup } = digestLogFixture();
  try {
    const persisted = {
      async open(id, access) {
        assert.equal(id, "s1");
        assert.equal(access, "read");
        return {
          header: HEADER,
          inheritedEventCount: 0,
          async read(from) { return { events: built.events.slice(from) }; },
          async close() {},
        };
      },
    };
    const base = {
      sessionId: "s1", kind: "digest", targetPlainHash: built.targetPlainHash, targetPath,
      expectedTitle: "标题", expectedDigestText: renderDigestText(DIGEST, 3), expectedActivityAt: ACTIVITY_AT,
    };
    const viaPersistence = await validateRewrittenLog(makeCtx({ sessionPersistence: persisted }), base);
    assert.deepEqual(viaPersistence, { ok: true });
    const nothing = await validateRewrittenLog(makeCtx({}), base);
    assert.equal(nothing.ok, false);
    const throwing = makeCtx({ sessionData: { async open() { throw new Error("broken reader"); } } });
    const failed = await validateRewrittenLog(throwing, base);
    assert.equal(failed.ok, false);
    assert.ok(failed.error.includes("sessionData"));
  } finally {
    cleanup();
  }
});

test("expectedDigestTextOf equals renderDigestText", () => {
  assert.equal(expectedDigestTextOf(DIGEST, 3), renderDigestText(DIGEST, 3));
  assert.ok(expectedDigestTextOf(DIGEST, 5).includes("【归档压缩摘要】"));
});

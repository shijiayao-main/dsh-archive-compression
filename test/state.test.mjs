// test/state.test.mjs — state domain schema/initial, corrupt-state rejection,
// openState lifecycle + serialized writes, job restart INTERRUPTED, cooldown pruning,
// pendingRewrite single-flight shape.
import test from "node:test";
import assert from "node:assert/strict";
import {
  stateSchema, archiveCompressionDomainSpec, openState, parsePluginState, INITIAL_STATE,
} from "../src/state.ts";
import { STATE_DOMAIN_NAME, STATE_SCHEMA_VERSION, COOLDOWN_MS } from "../src/contracts.ts";
import { createJob } from "../src/compressor.ts";
import { buildArchiveHost, deepClone, waitUntil, withIsolatedDshHome } from "./helpers/fake-host.mjs";
import { ENABLED, makeSpec, pseudoRandomText } from "./helpers/archive-fixtures.mjs";
import { digestResponse } from "./helpers/fake-llm.mjs";

const NOW = Date.parse("2026-12-29T12:00:00.000Z");

function validRecord(overrides = {}) {
  return {
    schema: 1,
    sessionId: "s1",
    project: { key: "ws-1", workspaceId: "ws-1", cwd: "/p", title: "T" },
    header: { createdAt: 1000, isSeeded: false, delegationDepth: 0, agentPreset: "standard" },
    title: "T",
    activityAt: 1000,
    originalHash: "a".repeat(64),
    currentHash: "b".repeat(64),
    bucketKey: null,
    level: 0,
    mode: "original",
    digest: null,
    digestHash: null,
    chain: [],
    state: "failed",
    skipReason: null,
    error: { code: "X", message: "m", at: 1 },
    bytes: { originalFile: 10, originalPlain: 20, currentFile: 10, currentPlain: 20, savedFile: 0, savedPlain: 0 },
    model: null,
    orphan: false,
    orphanAt: null,
    lastAttempt: { bucketKey: "2026-11", level: 3, action: "digest", outcome: "failed", code: "X", at: 1 },
    createdAt: 1,
    updatedAt: 1,
    ...overrides,
  };
}

function pendingRewriteFor(record = validRecord()) {
  return {
    sessionId: "s1",
    targetPath: "/home/u/harness/sessions/slug/s1/session.v4.jsonl.zstd",
    stagePath: "/home/u/harness/sessions/slug/s1/session.v4.jsonl.zstd.stage-abc",
    rollbackPath: "/home/u/harness/sessions/slug/s1/session.v4.jsonl.zstd.orig-123",
    corruptPath: null,
    backupPath: null,
    originalFileBytes: 10,
    originalPlainBytes: 20,
    originalPlainHash: "a".repeat(64),
    targetPlainHash: "b".repeat(64),
    targetFileBytes: 10,
    targetPlainBytes: 20,
    newRecord: record,
    startedAt: 1,
  };
}

const RUNNING_JOB = {
  id: "job-1",
  trigger: "manual",
  state: "running",
  startedAt: NOW - 1000,
  finishedAt: null,
  items: [
    { sessionId: "s1", projectKey: "ws-1", bucketKey: "2026-11", level: 3, action: "digest", state: "running" },
    { sessionId: "s2", projectKey: "ws-1", bucketKey: "2026-11", level: 3, action: "digest", state: "pending" },
  ],
  totals: { total: 2, completed: 0, failed: 0, skipped: 0 },
};

test("INITIAL_STATE and domain spec literal (archive_compression_v1, version 1, global-only)", () => {
  assert.deepEqual(INITIAL_STATE, {
    schemaVersion: 1,
    records: {},
    cooldowns: {},
    job: null,
    pendingRewrite: null,
    pendingRestore: null,
    lastSweepAt: null,
    lastAutoArchiveAt: null,
    lastSweepSummary: null,
  });
  assert.equal(STATE_DOMAIN_NAME, "archive_compression_v1");
  assert.equal(STATE_SCHEMA_VERSION, 1);
  assert.equal(archiveCompressionDomainSpec.name, "archive_compression_v1");
  assert.equal(archiveCompressionDomainSpec.version, 1);
  assert.deepEqual(archiveCompressionDomainSpec.tables ?? {}, {});
  assert.deepEqual(archiveCompressionDomainSpec.global.initial, INITIAL_STATE);
});

test("stateSchema parses valid state and rejects corrupt shapes", () => {
  const parsed = stateSchema.parse(INITIAL_STATE);
  assert.deepEqual(parsed, INITIAL_STATE);
  const valid = {
    ...INITIAL_STATE,
    records: { s1: validRecord() },
    cooldowns: { s1: NOW + 1000 },
    job: { ...RUNNING_JOB, state: "completed", finishedAt: NOW },
    lastSweepAt: NOW,
  };
  assert.equal(stateSchema.safeParse(valid).success, true);
  assert.deepEqual(stateSchema.parse(valid), valid);

  const corrupt = [
    { ...INITIAL_STATE, schemaVersion: 2 },
    { ...INITIAL_STATE, records: [] },
    { ...INITIAL_STATE, records: { s1: { ...validRecord(), mode: "bogus" } } },
    { ...INITIAL_STATE, records: { s1: { ...validRecord(), level: 9 } } },
    { ...INITIAL_STATE, records: { s1: { ...validRecord(), state: "weird" } } },
    { ...INITIAL_STATE, records: { s1: { ...validRecord(), skipReason: "OTHER" } } },
    { ...INITIAL_STATE, records: { s1: { ...validRecord(), chain: [{ reason: "bogus" }] } } },
    { ...INITIAL_STATE, records: { s1: { ...validRecord(), bytes: { originalFile: 1 } } } },
    { ...INITIAL_STATE, cooldowns: { s1: "later" } },
    { ...INITIAL_STATE, job: { ...RUNNING_JOB, state: "paused" } },
    { ...INITIAL_STATE, pendingRewrite: [] },
    { ...INITIAL_STATE, pendingRewrite: { ...pendingRewriteFor(), newRecord: null } },
    { ...INITIAL_STATE, lastSweepAt: "today" },
  ];
  for (const value of corrupt) {
    assert.throws(() => stateSchema.parse(value), TypeError, `must reject ${JSON.stringify(value).slice(0, 120)}`);
    assert.equal(stateSchema.safeParse(value).success, false);
  }
  assert.throws(() => parsePluginState(null), TypeError);
});

test("stateSchema persists optional AI usage and rejects malformed usage counters", () => {
  const usage = { calls: 2, inputTokens: 10, cacheReadTokens: 2, cacheWriteTokens: 3, outputTokens: 4, reasoningTokens: 1, totalTokens: 19 };
  const valid = stateSchema.parse({ ...INITIAL_STATE, records: { s1: validRecord({ usage }) } });
  assert.deepEqual(valid.records.s1.usage, usage);
  assert.equal(stateSchema.parse({ ...INITIAL_STATE, records: { s1: validRecord() } }).records.s1.usage, undefined, "old records without usage remain valid");
  for (const bad of [{ calls: 1 }, { calls: 1, inputTokens: 1, outputTokens: 2 }, { calls: 1, inputTokens: -1, outputTokens: 2, totalTokens: 3 }]) {
    assert.throws(() => stateSchema.parse({ ...INITIAL_STATE, records: { s1: validRecord({ usage: bad }) } }), TypeError);
  }
});

test("pendingRewrite accepts exactly one pending rewrite object; null means none", () => {
  const state = { ...INITIAL_STATE, pendingRewrite: pendingRewriteFor() };
  const parsed = stateSchema.parse(state);
  assert.equal(parsed.pendingRewrite.sessionId, "s1");
  assert.equal(parsed.pendingRewrite.newRecord.schema, 1);
  assert.equal(stateSchema.parse({ ...INITIAL_STATE, pendingRewrite: null }).pendingRewrite, null);
});

test("openState: returns StateStore over the domain global, validates writes, serializes, closes", async () => {
  let stored = deepClone(INITIAL_STATE);
  const setCalls = [];
  let closeCalls = 0;
  let openSpec = null;
  const ctx = {
    get(name) {
      if (name !== "storageDomain") return undefined;
      return {
        async open(spec) {
          openSpec = spec;
          return {
            global: {
              get: () => stored,
              async set(next) {
                await new Promise((resolveSet) => setTimeout(resolveSet, 5));
                setCalls.push(deepClone(next));
                stored = deepClone(next);
              },
            },
            async close() {
              closeCalls += 1;
            },
          };
        },
      };
    },
  };
  const store = await openState(ctx);
  assert.equal(openSpec.name, "archive_compression_v1");
  assert.deepEqual(store.get(), INITIAL_STATE);
  const next = { ...deepClone(INITIAL_STATE), cooldowns: { s1: 123 } };
  await store.set(next);
  assert.equal(setCalls.length, 1);
  assert.deepEqual(store.get().cooldowns, { s1: 123 });
  // Invalid state is rejected before touching the domain.
  await assert.rejects(() => store.set({ ...next, schemaVersion: 2 }), TypeError);
  assert.equal(setCalls.length, 1);
  // Serial queue: concurrent writes land in call order.
  const a = { ...next, lastSweepAt: 1 };
  const b = { ...next, lastSweepAt: 2 };
  await Promise.all([store.set(a), store.set(b)]);
  assert.equal(setCalls.length, 3);
  assert.equal(setCalls[1].lastSweepAt, 1);
  assert.equal(setCalls[2].lastSweepAt, 2);
  assert.equal(store.get().lastSweepAt, 2);
  await store.close();
  assert.equal(closeCalls, 1);
  await assert.rejects(() => openState({ get: () => undefined }), /storageDomain/);
});

test("startup reconciliation: running job -> failed with INTERRUPTED items; expired cooldowns pruned", async () => {
  await withIsolatedDshHome(async ({ root, dshHome }) => {
    const host = await buildArchiveHost({
      root,
      dshHome,
      now: NOW,
      sessions: [],
      state: {
        job: deepClone(RUNNING_JOB),
        cooldowns: { expired: NOW - 1, active: NOW + 60_000 },
      },
      config: {},
    });
    try {
      const state = host.state;
      assert.equal(state.job.state, "failed");
      assert.equal(typeof state.job.finishedAt, "number");
      for (const item of state.job.items) {
        assert.equal(item.state, "failed");
        assert.equal(item.error.code, "INTERRUPTED");
      }
      assert.equal(state.cooldowns.expired, undefined);
      assert.equal(state.cooldowns.active, NOW + 60_000);
      assert.ok(host.calls.stateWrites >= 1, "startup reconciliation must persist the state change");
    } finally {
      await host.dispose();
    }
  });
});

test("F-05 StateStore.update: concurrent read-modify-write updates are serialized; all mutations survive (no lost update)", async () => {
  await withIsolatedDshHome(async ({ root, dshHome }) => {
    const host = await buildArchiveHost({ root, dshHome, autoApply: false, now: NOW, sessions: [], config: {} });
    try {
      const store = await openState(host.ctx);
      const job = createJob({ trigger: "manual", sessionIds: ["s1"], now: NOW });
      await Promise.all([
        store.update((draft) => { draft.cooldowns.a = NOW + 1000; }),
        store.update((draft) => { draft.job = job; }),
        store.update((draft) => { draft.cooldowns.b = NOW + 2000; }),
        store.update((draft) => { draft.lastSweepAt = NOW; }),
      ]);
      const state = store.get();
      assert.equal(state.cooldowns.a, NOW + 1000, "first concurrent cooldown retained");
      assert.equal(state.cooldowns.b, NOW + 2000, "second concurrent cooldown retained");
      assert.deepEqual(state.job, job, "concurrent job write retained");
      assert.equal(state.lastSweepAt, NOW, "concurrent sweep marker retained");
      assert.ok(host.calls.stateWrites >= 4, "each update persisted through the serialized queue");
    } finally {
      await host.dispose();
    }
  });
});

test("F-05 workspace/session-unarchiving cooldown write does not clobber an in-progress job/record write (real apply instance)", async () => {
  await withIsolatedDshHome(async ({ root, dshHome }) => {
    const host = await buildArchiveHost({
      root,
      dshHome,
      autoApply: true,
      now: NOW,
      sessions: [makeSpec("s1", 40, { text: "F05-CONCURRENT " + pseudoRandomText(53, 8000) })],
      archivedSessionIds: ["s1"],
      config: ENABLED,
      fakeLlm: { responses: [{ delayMs: 60, ...digestResponse() }] },
    });
    try {
      const run = await host.run(["s1"]);
      assert.equal(run.status, 202);
      const jobId = run.body.job.id;
      assert.equal(host.state.job.id, jobId);
      assert.equal(host.state.job.state, "running");
      // Event listener writes the cooldown through StateStore.update while the job is still
      // persisting job items / the session record through the same queue.
      host.ctx.emit("workspace/session-unarchiving", { sessionId: "s-other" });
      host.archivedSet.delete("s-other");
      await waitUntil(() => host.state?.job?.id === jobId && host.state.job.state !== "running", { label: "job with concurrent cooldown write" });
      assert.equal(host.state.job.id, jobId);
      assert.equal(host.state.job.state, "completed");
      assert.equal(host.state.job.items[0].state, "completed");
      assert.equal(host.state.records.s1.state, "completed", "record write not clobbered by the cooldown update");
      assert.equal(host.state.records.s1.mode, "digest");
      await waitUntil(() => typeof host.state.cooldowns["s-other"] === "number", { label: "unarchive cooldown persisted" });
      assert.equal(host.state.cooldowns["s-other"], NOW + COOLDOWN_MS, "cooldown write not clobbered by job/record writes");
      assert.equal(host.state.pendingRewrite, null);
    } finally {
      await host.dispose();
    }
  });
});

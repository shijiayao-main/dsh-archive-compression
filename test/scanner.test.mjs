// test/scanner.test.mjs — status aggregation formula (§8.5), read-only scan,
// candidate/skip classification, sorting, blocked, disabled states, service
// availability (sessions/agents missing -> 500 via ServiceUnavailableError), empty archive.
import test from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, readFileSync, readdirSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import zlib from "node:zlib";
import {
  scanArchive, buildStatus, buildSessionDetail, inspectSession, upToDateOf, resolveTargetProject,
  isScanInProgress, readSessionTitle,
  ServiceUnavailableError, UntrustedLiveError, protectionServices, round2,
} from "../src/scanner.ts";
import { bucketAndLevel } from "../src/policy.ts";
import { sha256Hex } from "../src/digest.ts";
import { processSession } from "../src/compressor.ts";
import { openState } from "../src/state.ts";
import { buildArchiveHost, snapshotTree, withIsolatedDshHome, sha256Hex as helperSha, DAY_MS } from "./helpers/fake-host.mjs";
import { KEEP_BACKUP, pseudoRandomText } from "./helpers/archive-fixtures.mjs";

const NOW = Date.parse("2026-12-29T12:00:00.000Z");
const TZ = "Asia/Shanghai";
const ENABLED = { autoArchiveDays: 0, compressionEnabled: true, autoCompress: false, backupMode: "none" };

function spec(id, ageDays, overrides = {}) {
  const at = NOW - ageDays * DAY_MS;
  return {
    id,
    createdAt: at,
    lastPromptAt: at,
    workspaceId: "ws-a",
    title: `T-${id}`,
    text: `hello ${id}`,
    archived: true,
    ...overrides,
  };
}

function validRecord(overrides = {}) {
  return {
    schema: 1,
    sessionId: "s1",
    project: { key: "ws-a", workspaceId: "ws-a", cwd: "/tmp/projects/ws-a", title: "Project A" },
    header: { createdAt: NOW - 40 * DAY_MS, isSeeded: false, delegationDepth: 0, agentPreset: "standard" },
    title: "T-s1",
    activityAt: NOW - 40 * DAY_MS,
    originalHash: "a".repeat(64),
    currentHash: "b".repeat(64),
    bucketKey: "2026-11",
    level: 3,
    mode: "digest",
    digest: { title: "T-s1", summary: "s", facts: [], decisions: [], files: [], preferences: [], openItems: [] },
    digestHash: "c".repeat(64),
    chain: [],
    state: "completed",
    skipReason: null,
    error: null,
    bytes: { originalFile: 1000, originalPlain: 2000, currentFile: 1000, currentPlain: 2000, savedFile: 0, savedPlain: 0 },
    model: { provider: "test", model: "fake" },
    orphan: false,
    orphanAt: null,
    lastAttempt: { bucketKey: "2026-11", level: 3, action: "digest", outcome: "completed", code: null, at: NOW - 1000 },
    createdAt: NOW - 10_000,
    updatedAt: NOW - 1000,
    ...overrides,
  };
}

function ctxState() {
  return { records: {}, pendingRewrite: null };
}

test("scanArchive: candidate/skip classification for every guard, sorted by sessionId, zero writes/AI", async () => {
  const sessions = [
    spec("s-candidate-l3", 40, { workspaceId: "ws-a" }),
    spec("s-candidate-l1", 2, { workspaceId: "ws-a" }),
    spec("s-live", 40, { live: true }),
    spec("s-missing", 40, { missingLog: true }),
    spec("s-format", 40, { formatStatus: "migration-required" }),
    spec("s-version", 40, { version: 3 }),
    spec("s-seeded", 40, { isSeeded: true }),
    spec("s-origin", 40, { origin: "subagent" }),
    spec("s-delegation", 40, { delegationDepth: 2 }),
    spec("s-nometa", 40, { meta: null }),
    spec("s-blank", 40, { blank: true }),
    spec("s-noproject", 40, { workspaceId: undefined, cwd: "" }),
    spec("s-recent", 0.5),
    spec("s-empty", 40, { events: [] }),
  ];
  const ids = sessions.map((item) => item.id).reverse(); // shuffled archived order
  const host = await buildArchiveHost({
    autoApply: false,
    sessions,
    workspaces: [{ id: "ws-a", title: "Project A", sessionIds: ["s-candidate-l3", "s-candidate-l1", "s-live", "s-format", "s-version", "s-seeded", "s-origin", "s-delegation", "s-nometa", "s-blank", "s-recent", "s-empty"] }],
    archivedSessionIds: ids,
    liveSessionIds: ["s-live"],
    config: ENABLED,
  });
  try {
    const before = snapshotTree(host.dshHome);
    const state = ctxState();
    const scan = await scanArchive(host.ctx, { state, now: NOW, timeZone: TZ, config: ENABLED });
    const after = snapshotTree(host.dshHome);
    assert.deepEqual(after, before, "scan must be read-only (no file/state writes)");
    assert.equal(host.calls.stateWrites, 0);
    assert.equal(host.fakeLlm.streamCallCount, 0);
    assert.equal(scan.ok, true);
    assert.equal(scan.disabled, false);
    assert.equal(scan.disabledReason, null);
    assert.equal(scan.timeZone, TZ);
    assert.deepEqual(scan.settings, ENABLED);
    // Candidates sorted ascending; month bucket for 40d at Asia/Shanghai = 2026-11 (activity 2026-11-19).
    const byId = Object.fromEntries(scan.candidates.map((item) => [item.sessionId, item]));
    assert.deepEqual(Object.keys(byId), ["s-candidate-l1", "s-candidate-l3"]);
    assert.equal(byId["s-candidate-l3"].level, 3);
    assert.equal(byId["s-candidate-l3"].bucketKey, "2026-11");
    assert.equal(byId["s-candidate-l3"].action, "digest");
    assert.equal(byId["s-candidate-l3"].reason, "initial");
    assert.equal(byId["s-candidate-l3"].blocked, null);
    assert.equal(byId["s-candidate-l3"].projectKey, "ws-a");
    assert.equal(byId["s-candidate-l3"].title, "T-s-candidate-l3");
    assert.equal(byId["s-candidate-l3"].ageDays, round2(40));
    assert.equal(byId["s-candidate-l1"].level, 1);
    assert.equal(byId["s-candidate-l1"].action, "lossless");
    assert.equal(byId["s-candidate-l1"].blocked, null);
    assert.equal(byId["s-candidate-l1"].reason, "initial");
    // §D5: digest/lossless candidates expose numeric beforeBytes = current session file bytes.
    const l3FileBytes = readFileSync(host.fileFor("s-candidate-l3")).length;
    const l1FileBytes = readFileSync(host.fileFor("s-candidate-l1")).length;
    assert.equal(typeof byId["s-candidate-l3"].beforeBytes, "number");
    assert.ok(Number.isFinite(byId["s-candidate-l3"].beforeBytes));
    assert.equal(byId["s-candidate-l3"].beforeBytes, l3FileBytes, "digest candidate beforeBytes = current file bytes");
    assert.equal(typeof byId["s-candidate-l1"].beforeBytes, "number");
    assert.ok(Number.isFinite(byId["s-candidate-l1"].beforeBytes));
    assert.equal(byId["s-candidate-l1"].beforeBytes, l1FileBytes, "lossless candidate beforeBytes = current file bytes");
    assert.deepEqual(snapshotTree(host.dshHome), before, "beforeBytes assertions do not require or cause writes");

    const skipped = Object.fromEntries(scan.skipped.map((item) => [item.sessionId, item.reason]));
    assert.equal(skipped["s-live"], "LIVE");
    assert.equal(skipped["s-missing"], "MISSING_LOG");
    assert.equal(skipped["s-format"], "FORMAT_UNSUPPORTED");
    assert.equal(skipped["s-version"], "VERSION_UNSUPPORTED");
    assert.equal(skipped["s-seeded"], "SEEDED");
    assert.equal(skipped["s-origin"], "ORIGIN_UNSUPPORTED");
    assert.equal(skipped["s-delegation"], "DELEGATION_UNSUPPORTED");
    assert.equal(skipped["s-nometa"], "NO_METADATA");
    assert.equal(skipped["s-blank"], "BLANK");
    assert.equal(skipped["s-noproject"], "NO_PROJECT");
    assert.equal(skipped["s-recent"], "TOO_RECENT");
    assert.equal(skipped["s-empty"], "EMPTY_CONTENT");
    // skipped sorted ascending by sessionId
    const skippedIds = scan.skipped.map((item) => item.sessionId);
    assert.deepEqual(skippedIds, [...skippedIds].sort());
    assert.equal(scan.totals.candidates, 2);
    assert.equal(scan.totals.lossless, 1);
    assert.equal(scan.totals.digest, 1);
    assert.equal(scan.totals.record, 0);
    assert.equal(scan.totals.skipped, scan.skipped.length);
    assert.equal(scan.totals.upToDate, 0);
  } finally {
    await host.dispose();
  }
});

test("scanArchive: no model route -> L2+ candidates fall back to L1 lossless (not blocked); no LLM service", async () => {
  const host = await buildArchiveHost({
    autoApply: false,
    llm: "omit",
    sessions: [spec("a-l3", 40), spec("b-l2", 8), spec("c-l1", 2)],
    workspaces: [{ id: "ws-a", title: "Project A", sessionIds: ["a-l3", "b-l2", "c-l1"] }],
    archivedSessionIds: ["a-l3", "b-l2", "c-l1"],
    config: ENABLED,
  });
  try {
    const scan = await scanArchive(host.ctx, { state: ctxState(), now: NOW, timeZone: TZ, config: ENABLED });
    assert.deepEqual(scan.llm, { available: false, reason: "NO_LLM_SERVICE", routeResolved: false, callVerified: false });
    const byId = Object.fromEntries(scan.candidates.map((item) => [item.sessionId, item]));
    assert.equal(byId["a-l3"].blocked, null);
    assert.equal(byId["a-l3"].fallback, "NO_MODEL");
    assert.equal(byId["a-l3"].action, "lossless");
    assert.equal(byId["b-l2"].blocked, null);
    assert.equal(byId["b-l2"].fallback, "NO_MODEL");
    assert.equal(byId["b-l2"].level, 2);
    assert.equal(byId["b-l2"].action, "lossless");
    assert.equal(byId["c-l1"].blocked, null);
    assert.equal(byId["c-l1"].fallback, null);
    assert.equal(byId["c-l1"].action, "lossless");
  } finally {
    await host.dispose();
  }
});

test("scanArchive: compressionEnabled=false -> disabled COMPRESSION_DISABLED with empty arrays and zero stat calls", async () => {
  const host = await buildArchiveHost({
    autoApply: false,
    sessions: [spec("s1", 40)],
    archivedSessionIds: ["s1"],
    config: { ...ENABLED, compressionEnabled: false },
  });
  try {
    const scan = await scanArchive(host.ctx, { state: ctxState(), now: NOW, timeZone: TZ, config: { ...ENABLED, compressionEnabled: false } });
    assert.equal(scan.disabled, true);
    assert.equal(scan.disabledReason, "COMPRESSION_DISABLED");
    assert.deepEqual(scan.candidates, []);
    assert.deepEqual(scan.skipped, []);
    assert.deepEqual(scan.totals, { candidates: 0, lossless: 0, digest: 0, record: 0, skipped: 0, upToDate: 0 });
    assert.equal(scan.settings.compressionEnabled, false);
    assert.equal(host.calls.statCalls.length, 0);
  } finally {
    await host.dispose();
  }
});

test("scanArchive: missing zlib zstd -> disabled RUNTIME_UNSUPPORTED", async () => {
  const host = await buildArchiveHost({ autoApply: false, sessions: [spec("s1", 40)], archivedSessionIds: ["s1"], config: ENABLED });
  const original = zlib.zstdCompressSync;
  try {
    zlib.zstdCompressSync = undefined;
    const scan = await scanArchive(host.ctx, { state: ctxState(), now: NOW, timeZone: TZ, config: ENABLED });
    assert.equal(scan.disabled, true);
    assert.equal(scan.disabledReason, "RUNTIME_UNSUPPORTED");
    assert.deepEqual(scan.candidates, []);
    assert.deepEqual(scan.skipped, []);
  } finally {
    zlib.zstdCompressSync = original;
    await host.dispose();
  }
});

test("scanArchive: sessions/agents missing or get non-function -> ServiceUnavailableError (routes map to 500); only one usable -> normal", async () => {
  const make = (extra) => buildArchiveHost({
    autoApply: false,
    sessions: [spec("s1", 40)],
    workspaces: [{ id: "ws-a", title: "Project A", sessionIds: ["s1"] }],
    archivedSessionIds: ["s1"],
    config: ENABLED,
    ...extra,
  });
  for (const extra of [
    { sessionsService: "omit", agentsService: "omit" },
    { sessionsService: "nonfunction", agentsService: "omit" },
    { sessionsService: "omit", agentsService: "nonfunction" },
  ]) {
    const host = await make(extra);
    try {
      assert.equal(protectionServices(host.ctx).trusted, false);
      await assert.rejects(
        () => scanArchive(host.ctx, { state: ctxState(), now: NOW, timeZone: TZ, config: ENABLED }),
        (error) => error instanceof ServiceUnavailableError && error.code === "INTERNAL",
      );
    } finally {
      await host.dispose();
    }
  }
  for (const extra of [
    { sessionsService: "normal", agentsService: "omit" },
    { sessionsService: "omit", agentsService: "normal" },
  ]) {
    const host = await make(extra);
    try {
      assert.equal(protectionServices(host.ctx).trusted, true);
      const scan = await scanArchive(host.ctx, { state: ctxState(), now: NOW, timeZone: TZ, config: ENABLED });
      assert.equal(scan.candidates.length, 1);
    } finally {
      await host.dispose();
    }
  }
  // F-01 (rev4 §4.3 step 4/§6.1): a .get(id) throw makes live protection untrusted -> fail-closed
  // with UntrustedLiveError (a ServiceUnavailableError), never a skipped LIVE row.
  for (const extra of [
    { sessionsService: "throw", agentsService: "normal" },
    { sessionsService: "normal", agentsService: "throw" },
  ]) {
    const host = await make(extra);
    try {
      assert.equal(protectionServices(host.ctx).trusted, true, "services exist (non-function not the gap here)");
      await assert.rejects(
        () => scanArchive(host.ctx, { state: ctxState(), now: NOW, timeZone: TZ, config: ENABLED }),
        (error) => error instanceof UntrustedLiveError && error instanceof ServiceUnavailableError && error.code === "INTERNAL",
        JSON.stringify(extra),
      );
    } finally {
      await host.dispose();
    }
  }
});

test("scanArchive: workspaceRegistry/sessionPersistence missing -> ServiceUnavailableError; empty archive -> zero totals", async () => {
  for (const extra of [{ workspaceRegistry: "omit" }, { sessionPersistence: "omit" }]) {
    const host = await buildArchiveHost({ autoApply: false, sessions: [spec("s1", 40)], archivedSessionIds: ["s1"], config: ENABLED, ...extra });
    try {
      await assert.rejects(
        () => scanArchive(host.ctx, { state: ctxState(), now: NOW, timeZone: TZ, config: ENABLED }),
        (error) => error instanceof ServiceUnavailableError,
      );
      await assert.rejects(
        () => buildStatus(host.ctx, { state: { records: {} }, now: NOW, config: ENABLED }),
        (error) => error instanceof ServiceUnavailableError,
      );
    } finally {
      await host.dispose();
    }
  }
  const emptyHost = await buildArchiveHost({ autoApply: false, sessions: [], archivedSessionIds: [], config: ENABLED });
  try {
    const scan = await scanArchive(emptyHost.ctx, { state: ctxState(), now: NOW, timeZone: TZ, config: ENABLED });
    assert.deepEqual(scan.candidates, []);
    assert.deepEqual(scan.skipped, []);
    assert.equal(scan.totals.candidates, 0);
    const status = await buildStatus(emptyHost.ctx, { state: { records: {}, job: null, pendingRewrite: null }, now: NOW, config: ENABLED });
    assert.equal(status.totals.archivedSessions, 0);
    assert.equal(status.totals.currentFileBytes, 0);
    assert.equal(status.totals.savedPct, 0);
    assert.deepEqual(status.sessions, []);
    assert.deepEqual(status.projects, []);
    assert.equal(status.runtime.zstd, true);
  } finally {
    await emptyHost.dispose();
  }
});

test("buildStatus: unprocessed archived rows use the cached title projection and never decode the log when it is absent", async () => {
  const userEvent = {
    type: "user/message",
    seq: 0,
    time: NOW - 40 * DAY_MS,
    surfaceOp: "append",
    data: { content: [{ type: "text", text: "日志里的第一条消息" }], source: { kind: "user" }, role: "user", id: "m-title-1" },
  };
  const build = (extra = {}) => buildArchiveHost({
    autoApply: false,
    sessions: [spec("s-title", 40, { title: "缓存标题", events: [userEvent] })],
    archivedSessionIds: ["s-title"],
    config: ENABLED,
    ...extra,
  });
  const cachedHost = await build();
  try {
    const status = await buildStatus(cachedHost.ctx, { state: { records: {}, job: null, pendingRewrite: null }, now: NOW, config: ENABLED });
    const row = status.sessions.find((entry) => entry.sessionId === "s-title");
    assert.equal(row?.title, "缓存标题", "title comes from the registration cache, not the log");
  } finally {
    await cachedHost.dispose();
  }
  const fallbackHost = await build({ sessionProjections: "omit" });
  try {
    const status = await buildStatus(fallbackHost.ctx, { state: { records: {}, job: null, pendingRewrite: null }, now: NOW, config: ENABLED });
    const row = status.sessions.find((entry) => entry.sessionId === "s-title");
    assert.equal(row?.title, "未命名会话", "status must not block on decoding the log just for a title");
    // 会话明细是显式单会话请求，仍可回退读取日志标题。
    const detail = await buildSessionDetail(fallbackHost.ctx, { state: { records: {} }, config: ENABLED }, "s-title");
    assert.equal(detail?.title, "日志里的第一条消息", "session detail may derive its title from the log");
  } finally {
    await fallbackHost.dispose();
  }
});

test("readSessionTitle: zero-I/O projection-cache fallback validates lifecycle identity", () => {
  const header = { id: "s1", version: 4, createdAt: 100, cwd: "/p", isSeeded: false };
  const ctx = {
    get(name) {
      if (name !== "sessionProjectionCache") return undefined;
      return {
        requireTable() {
          return {
            get(id) {
              return id === "s1"
                ? {
                    identity: { formatVersion: 4, createdAt: 100, cwd: "/p", isSeeded: false },
                    rows: { title: { ver: 1, seq: 1, val: "缓存标题" } },
                  }
                : undefined;
            },
          };
        },
      };
    },
  };
  assert.equal(readSessionTitle(ctx, header), "缓存标题");
  assert.equal(readSessionTitle(ctx, { ...header, createdAt: 101 }), undefined, "identity mismatch rejects cached rows");
  assert.equal(readSessionTitle(ctx, { ...header, version: 3 }), undefined, "higher stored format version is rejected");
});

test("scanArchive exposes isScanInProgress while a scan is awaiting the model probe", async () => {
  let release;
  const gate = new Promise((resolve) => { release = resolve; });
  const host = await buildArchiveHost({
    autoApply: false,
    sessions: [spec("s1", 40)],
    archivedSessionIds: ["s1"],
    config: ENABLED,
    fakeLlm: {
      resolveModelInfo: async () => {
        await gate;
        return { reasoning: { efforts: [{ id: "low", name: "low" }] } };
      },
    },
  });
  try {
    assert.equal(isScanInProgress(), false);
    const promise = scanArchive(host.ctx, { state: ctxState(), now: NOW, timeZone: TZ, config: ENABLED });
    assert.equal(isScanInProgress(), true, "an auto cycle can see the manual scan is in progress");
    release();
    const scan = await promise;
    assert.equal(scan.candidates.length, 1);
    assert.equal(isScanInProgress(), false);
  } finally {
    await host.dispose();
  }
});

test("buildStatus: returns before the LLM route probe and never decodes logs in the status path", async () => {
  const host = await buildArchiveHost({
    autoApply: false,
    sessions: [spec("s-fast", 40, { title: "缓存标题" })],
    archivedSessionIds: ["s-fast"],
    sessionProjections: "omit",
    // 永不 resolve 的路由探测：若 status 等待它，测试会在超时后失败。
    fakeLlm: { resolveModelInfo: () => new Promise(() => {}) },
    config: ENABLED,
  });
  try {
    let timer;
    const started = performance.now();
    const status = await Promise.race([
      buildStatus(host.ctx, { state: { records: {}, job: null, pendingRewrite: null }, now: NOW, config: ENABLED }),
      new Promise((_, reject) => {
        timer = setTimeout(() => reject(new Error("status waited for LLM/log work")), 1000);
      }),
    ]);
    clearTimeout(timer);
    assert.ok(performance.now() - started < 1000, "status returns without waiting for route resolution or log decode");
    assert.equal(status.llm.available, true, "configured route is visible immediately");
    assert.equal(status.llm.routeResolved, false, "route resolution happens in the background");
    assert.equal(status.sessions[0].title, "未命名会话", "missing title projection is not filled by decoding the log");
  } finally {
    await host.dispose();
  }
});

test("buildStatus: aggregation formula (current/original/saved/savedPct, lossless & digest saved split, backup counted separately)", async () => {
  const host = await buildArchiveHost({
    autoApply: false,
    sessions: [spec("s1", 40), spec("s2", 40, { workspaceId: "ws-a", title: "T-s2" })],
    workspaces: [{ id: "ws-a", title: "Project A", sessionIds: ["s1", "s2"] }],
    archivedSessionIds: ["s1", "s2"],
    config: ENABLED,
  });
  try {
    const bytes1 = host.readLogFor("s1").bytes;
    const statBytes = bytes1.length;
    const plain1 = host.readLogFor("s1").plain;
    const currentHash = helperSha(plain1);
    const usage = { calls: 2, inputTokens: 100, cacheReadTokens: 20, cacheWriteTokens: 3, outputTokens: 40, reasoningTokens: 7, totalTokens: 163 };
    const record = validRecord({
      currentHash,
      chain: [{ level: 1, bucketKey: "2026-11", digestHash: null, inputHash: "i".repeat(64), fileBytes: statBytes + 200, plainBytes: 900, at: NOW - 2000, reason: "initial", model: null }],
      bytes: { originalFile: statBytes + 500, originalPlain: plain1.length + 100, currentFile: statBytes, currentPlain: plain1.length, savedFile: 500, savedPlain: 100 },
      lastAttempt: { bucketKey: "2026-11", level: 3, action: "digest", outcome: "completed", code: null, at: NOW - 1000 },
      usage,
    });
    // backup file: counted separately, never in archive occupancy
    const backupDir = join(host.dshHome, "archive-compression", "backups", "s1");
    mkdirSync(backupDir, { recursive: true });
    writeFileSync(join(backupDir, "1700000000000-aaaa1111.jsonl.zstd"), Buffer.alloc(100, 1));
    const status = await buildStatus(host.ctx, {
      state: { records: { s1: record }, job: null, pendingRewrite: null, lastSweepAt: 1234 },
      now: NOW,
      config: ENABLED,
    });
    const statBytes2 = host.readLogFor("s2").bytes.length;
    assert.equal(status.totals.archivedSessions, 2);
    assert.equal(status.totals.originalFileBytes, statBytes + 500 + statBytes2);
    assert.equal(status.totals.currentFileBytes, statBytes + statBytes2);
    assert.equal(status.totals.savedFileBytes, 500);
    assert.equal(status.totals.savedPct, Math.round((500 / (statBytes + 500 + statBytes2)) * 1000) / 10);
    assert.equal(status.totals.losslessSavedBytes, 300);
    assert.equal(status.totals.digestSavedBytes, 200);
    assert.equal(status.totals.backupBytes, 100);
    assert.equal(status.totals.backupFiles, 1);
    assert.equal(status.lastSweepAt, 1234);
    assert.equal(status.job, null);
    // Per-session rows: s1 valid record; s2 unprocessed baseline.
    const rows = Object.fromEntries(status.sessions.map((row) => [row.sessionId, row]));
    assert.equal(rows.s1.mode, "digest");
    assert.equal(rows.s1.state, "completed");
    assert.equal(rows.s1.level, 3);
    assert.equal(rows.s1.bucketKey, "2026-11");
    assert.equal(rows.s1.originalFileBytes, statBytes + 500);
    assert.equal(rows.s1.currentFileBytes, statBytes);
    assert.equal(rows.s1.savedFileBytes, 500);
    assert.equal(rows.s1.title, "T-s1");
    assert.equal(rows.s1.lastProcessedAt, NOW - 1000);
    assert.deepEqual(rows.s1.usage, usage, "status rows expose the recorded AI usage");
    assert.equal(rows.s2.mode, "original");
    assert.equal(rows.s2.state, "unprocessed");
    assert.equal(rows.s2.level, 0);
    assert.equal(rows.s2.title, "T-s2", "unprocessed archived rows keep their real session title");
    assert.equal(rows.s2.originalFileBytes, statBytes2);
    assert.equal(rows.s2.savedFileBytes, 0);
    // Projects & buckets
    assert.equal(status.projects.length, 1);
    const project = status.projects[0];
    assert.equal(project.projectKey, "ws-a");
    assert.equal(project.title, "Project A");
    assert.equal(project.workspaceId, "ws-a");
    assert.equal(project.totals.sessions, 2);
    assert.equal(project.totals.originalFileBytes, status.totals.originalFileBytes);
    assert.equal(project.totals.currentFileBytes, status.totals.currentFileBytes);
    assert.equal(project.buckets.length, 2);
    const bucket3 = project.buckets.find((bucket) => bucket.level === 3);
    assert.equal(bucket3.bucketKey, "2026-11");
    assert.equal(bucket3.sessions, 1);
    assert.equal(bucket3.lastProcessedAt, NOW - 1000);
    // Status fast path checks recorded file bytes instead of decoding logs:
    // a record whose currentFile no longer matches the stat falls back to the unprocessed baseline.
    const stale = await buildStatus(host.ctx, {
      state: {
        records: { s1: { ...record, bytes: { ...record.bytes, currentFile: statBytes - 1 } } },
        job: null,
        pendingRewrite: null,
      },
      now: NOW,
      config: ENABLED,
    });
    const staleRow = stale.sessions.find((row) => row.sessionId === "s1");
    assert.equal(staleRow.state, "unprocessed");
    assert.equal(staleRow.originalFileBytes, statBytes);
    assert.equal(stale.totals.originalFileBytes, statBytes + statBytes2);
    assert.equal(stale.totals.savedFileBytes, 0);
  } finally {
    await host.dispose();
  }
});

test("F-06 DSH_HOME unset: status derives dshHome from the archived log path and counts real backups (backupFiles/backupBytes)", async () => {
  await withIsolatedDshHome(async ({ root, dshHome }) => {
    const host = await buildArchiveHost({
      root,
      dshHome,
      autoApply: false,
      now: NOW,
      config: KEEP_BACKUP,
      sessions: [spec("s1", 40, { text: "F06-BACKUP " + pseudoRandomText(31, 8000) })],
      workspaces: [{ id: "ws-a", title: "Project A", sessionIds: ["s1"] }],
      archivedSessionIds: ["s1"],
    });
    try {
      const store = await openState(host.ctx);
      const result = await processSession(host.ctx, store, "s1", { config: KEEP_BACKUP, now: () => NOW, timeZone: TZ });
      assert.equal(result.state, "completed");
      assert.equal(result.action, "digest");
      const backupDir = join(dshHome, "archive-compression", "backups", "s1");
      const backupNames = readdirSync(backupDir).filter((name) => name.endsWith(".jsonl.zstd"));
      assert.equal(backupNames.length, 1, "backupMode=keep wrote one backup");
      const backupSize = statSync(join(backupDir, backupNames[0])).size;
      assert.ok(backupSize > 0);
      delete process.env.DSH_HOME;
      assert.equal(process.env.DSH_HOME, undefined, "DSH_HOME is unset for this assertion");
      const status = await buildStatus(host.ctx, { state: store.get(), now: NOW, config: KEEP_BACKUP });
      assert.equal(status.totals.backupFiles, 1, "backupFiles counts the real backup even without DSH_HOME");
      assert.equal(status.totals.backupBytes, backupSize, "backupBytes equals the actual backup file size");
      assert.ok(status.totals.backupBytes > 0);
      assert.equal(status.totals.archivedSessions, 1);
    } finally {
      await host.dispose();
    }
  }, { unset: true });
});

test("upToDateOf: freshness key (currentHash, project key, lastAttempt level/bucket) + not-failed", () => {
  const plan = bucketAndLevel(NOW, NOW - 40 * DAY_MS, TZ);
  const base = validRecord({ lastAttempt: { bucketKey: plan.bucketKey, level: plan.level, action: "digest", outcome: "completed", code: null, at: NOW } });
  const check = (record, currentHash = base.currentHash, projectKey = "ws-a", planOverride = plan) =>
    upToDateOf({ record, currentHash, targetProjectKey: projectKey, plan: planOverride });
  assert.equal(check(base), true);
  assert.equal(check(base, "other-hash"), false);
  assert.equal(check(base, base.currentHash, "other-project"), false);
  assert.equal(check({ ...base, state: "failed" }), false);
  assert.equal(check({ ...base, lastAttempt: null }), false);
  assert.equal(check({ ...base, lastAttempt: { ...base.lastAttempt, level: 2 } }), false);
  assert.equal(check({ ...base, lastAttempt: { ...base.lastAttempt, bucketKey: "2026-10" } }), false);
  assert.equal(check({ ...base, lastAttempt: { ...base.lastAttempt, outcome: "failed" } }), false);
  assert.equal(check({ ...base, state: "skipped", skipReason: "NO_GAIN", lastAttempt: { ...base.lastAttempt, outcome: "skipped", code: "NO_GAIN" } }), true);
  assert.equal(check(null), false);
  // originalHash never participates.
  assert.equal(check({ ...base, originalHash: "z".repeat(64) }), true);
  // L1 fallback stays idempotent while model is unavailable, and becomes a candidate once model returns.
  const fallback = { ...base, fallback: "NO_MODEL", lastAttempt: { ...base.lastAttempt, action: "lossless" } };
  assert.equal(upToDateOf({ record: fallback, currentHash: base.currentHash, targetProjectKey: "ws-a", plan, llmAvailable: false }), true);
  assert.equal(upToDateOf({ record: fallback, currentHash: base.currentHash, targetProjectKey: "ws-a", plan, llmAvailable: true }), false);
});

test("resolveTargetProject: sticky workspace, orphan transition to cwd key, unique owner, cwd fallback, NO_PROJECT", () => {
  const workspaces = [{ id: "ws-a", title: "Project A", sessionIds: ["s1"] }, { id: "ws-b", title: "Project B", sessionIds: ["s2", "s3"] }];
  const header = { type: "session", version: 4, id: "s1", createdAt: 1, cwd: "/home/u/proj", delegationDepth: 0 };
  // sticky: record workspace still exists even though s1 is no longer in sessionIds
  const sticky = resolveTargetProject({ ...validRecord(), project: { key: "ws-a", workspaceId: "ws-a", cwd: "/home/u/proj" } }, [workspaces[0]], header, "s1");
  assert.equal(sticky.project.key, "ws-a");
  assert.equal(sticky.project.title, "Project A");
  assert.equal(sticky.orphanTransition, false);
  // orphan: record workspace gone, cwd available -> cwd: key + orphanTransition
  const orphan = resolveTargetProject(validRecord(), [{ id: "ws-b", title: "Project B", sessionIds: [] }], header, "s1");
  assert.equal(orphan.orphanTransition, true);
  assert.equal(orphan.project.key, "cwd:/home/u/proj");
  assert.equal(orphan.project.title, "proj");
  // orphan + no cwd -> null project
  const noProject = resolveTargetProject(validRecord(), [], { ...header, cwd: undefined }, "s1");
  assert.equal(noProject.orphanTransition, true);
  assert.equal(noProject.project, null);
  // record workspace still exists but session moved to ws-b -> current unique owner wins and marks transition.
  const moved = resolveTargetProject(
    { ...validRecord(), project: { key: "ws-a", workspaceId: "ws-a", cwd: "/home/u/proj" } },
    [{ id: "ws-a", title: "Project A", sessionIds: [] }, { id: "ws-b", title: "Project B", sessionIds: ["s1"] }],
    header,
    "s1",
  );
  assert.equal(moved.project.key, "ws-b");
  assert.equal(moved.project.title, "Project B");
  assert.equal(moved.orphanTransition, true);
  // no record: unique workspace; multiple owners -> cwd key
  const unique = resolveTargetProject(null, workspaces, { ...header, id: "s1" }, "s1");
  assert.equal(unique.project.key, "ws-a");
  assert.equal(unique.orphanTransition, false);
  const multi = resolveTargetProject(
    null,
    [{ id: "ws-a", title: "Project A", sessionIds: ["s2"] }, { id: "ws-b", title: "Project B", sessionIds: ["s2"] }],
    { ...header, id: "s2" },
    "s2",
  );
  assert.equal(multi.project.key, "cwd:/home/u/proj");
  const none = resolveTargetProject(null, [], { ...header, cwd: undefined }, "s9");
  assert.equal(none.project, null);
});

test("inspectSession: new_content takes priority over orphan transition (same round migrates project)", async () => {
  const host = await buildArchiveHost({
    autoApply: false,
    sessions: [spec("s1", 40)],
    workspaces: [{ id: "ws-b", title: "Project B", sessionIds: [] }],
    archivedSessionIds: ["s1"],
    config: ENABLED,
  });
  try {
    const log = host.readLogFor("s1");
    const record = validRecord({ currentHash: "0".repeat(64), bucketKey: "2026-11", level: 3, lastAttempt: { bucketKey: "2026-11", level: 3, action: "digest", outcome: "completed", code: null, at: NOW - 1000 } });
    const result = await inspectSession(host.ctx, "s1", { state: { records: { s1: record }, pendingRewrite: null }, now: NOW, timeZone: TZ, workspaces: host.registry.list(), archivedIds: host.registry.archivedSessionIds });
    assert.equal(result.ok, true);
    assert.equal(result.session.classification.reason, "new_content");
    assert.equal(result.session.orphanTransition, true);
    assert.equal(result.session.targetProject.key, `cwd:${log.header.cwd}`);
    assert.equal(result.session.plan.level, 3);
  } finally {
    await host.dispose();
  }
});

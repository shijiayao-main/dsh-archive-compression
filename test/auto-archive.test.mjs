// test/auto-archive.test.mjs — O6 matrix (§7.3) 21 items: autoArchiveDays enum &
// 0-disable, protection list, favorites shape, cooldown event, timers/startup,
// auto-compress linkage, 50/25 limits, protectionTrusted (synthetic + fake timers).
import test from "node:test";
import assert from "node:assert/strict";
import { runSweep, runCycle, registerAutoArchive } from "../src/auto-archive.ts";
import { openState } from "../src/state.ts";
import { createJobRunner } from "../src/compressor.ts";
import { COOLDOWN_MS, MAX_ARCHIVE_PER_SWEEP, MAX_AUTO_BATCH, MAX_BATCH, STARTUP_DELAY_MS, SWEEP_INTERVAL_MS, WARNING_CODES } from "../src/contracts.ts";
import {
  buildArchiveHost, waitUntil, withIsolatedDshHome, sleep,
} from "./helpers/fake-host.mjs";
import { NOW, TZ, DAY, ENABLED, makeSpec, pseudoRandomText } from "./helpers/archive-fixtures.mjs";
import { digestResponse } from "./helpers/fake-llm.mjs";

const OWN_WS = "ws-a";

function oldSpec(id, overrides = {}) {
  return makeSpec(id, 100, { workspaceId: OWN_WS, archived: false, ...overrides });
}

async function sweepHost(options, fn) {
  return withIsolatedDshHome(async ({ root, dshHome }) => {
    const host = await buildArchiveHost({ root, dshHome, autoApply: false, config: ENABLED, ...options });
    try {
      const store = await openState(host.ctx);
      return await fn(host, store);
    } finally {
      await host.dispose();
    }
  });
}

function sweep(host, store, config, now = NOW) {
  return runSweep(host.ctx, store, { now, config, warnings: [] });
}

function reasonsOf(result) {
  return Object.fromEntries(result.skipped.map((item) => [item.sessionId, item.reason]));
}

test("#1 autoArchiveDays=0: no archiveSession call even with a 10000-day-old session", async () => {
  await sweepHost({
    sessions: [oldSpec("s1", { createdAt: NOW - 10000 * DAY, lastPromptAt: NOW - 10000 * DAY })],
    archivedSessionIds: [],
  }, async (host, store) => {
    const config = { ...ENABLED, autoArchiveDays: 0 };
    const result = await sweep(host, store, config);
    assert.deepEqual(result.archived, []);
    assert.equal(result.aborted, "DISABLED");
    assert.equal(host.calls.archived.length, 0);
    assert.equal(host.calls.stateWrites, 0, "disabled automatic sweep writes no state");
  });
});

test("#2 autoArchiveDays 3/5/7/15/30: activityAt === now - days*DAY archived, +1ms RECENT; archiveSession single-arg (no options)", async () => {
  for (const days of [3, 5, 7, 15, 30]) {
    const boundaryAt = NOW - days * DAY;
    await sweepHost({
      sessions: [
        { id: "s-boundary", createdAt: boundaryAt, lastPromptAt: boundaryAt, workspaceId: OWN_WS, archived: false, title: "B", text: "boundary" },
        { id: "s-recent", createdAt: boundaryAt + 1, lastPromptAt: boundaryAt + 1, workspaceId: OWN_WS, archived: false, title: "R", text: "recent" },
      ],
      archivedSessionIds: [],
    }, async (host, store) => {
      const config = { ...ENABLED, autoArchiveDays: days };
      const result = await sweep(host, store, config);
      assert.deepEqual(result.archived, ["s-boundary"], `days=${days}`);
      assert.equal(reasonsOf(result)["s-recent"], "RECENT");
      assert.equal(host.calls.archived.length, 1);
      assert.equal(host.calls.archived[0].id, "s-boundary");
      assert.equal(host.calls.archived[0].argCount, 1, "archiveSession called without options");
      assert.equal(host.calls.archived[0].options, undefined);
    });
  }
});

test("#3 invalid autoArchiveDays enum: readSettings falls back to 0 (no archive); Config schema rejects (config.test)", async () => {
  await sweepHost({ sessions: [oldSpec("s1")], archivedSessionIds: [] }, async (host, store) => {
    const result = await sweep(host, store, { ...ENABLED, autoArchiveDays: 4 });
    assert.deepEqual(result.archived, []);
    assert.equal(host.calls.archived.length, 0);
  });
});

test("#4 ARCHIVED / PINNED / FAVORITE / OPEN / COOLDOWN skip; only eligible archived", async () => {
  await sweepHost({
    sessions: [oldSpec("s-archived", { archived: true }), oldSpec("s-pinned"), oldSpec("s-fav"), oldSpec("s-open"), oldSpec("s-cool"), oldSpec("s-ok")],
    archivedSessionIds: ["s-archived"],
    pinnedSessionIds: ["s-pinned"],
    liveSessionIds: ["s-open"],
    favoriteSessionsReadOnly: async () => ({ favoriteSessionIds: ["s-fav"] }),
    state: { cooldowns: { "s-cool": NOW + 1000 } },
  }, async (host, store) => {
    const config = { ...ENABLED, autoArchiveDays: 7 };
    const result = await sweep(host, store, config);
    const reasons = reasonsOf(result);
    assert.equal(reasons["s-archived"], "ARCHIVED");
    assert.equal(reasons["s-pinned"], "PINNED");
    assert.equal(reasons["s-fav"], "FAVORITE");
    assert.equal(reasons["s-open"], "OPEN");
    assert.equal(reasons["s-cool"], "COOLDOWN");
    assert.deepEqual(result.archived, ["s-ok"]);
    assert.deepEqual(host.calls.archived.map((call) => call.id), ["s-ok"]);
    assert.ok(host.calls.archived.every((call) => call.argCount === 1 && call.options === undefined));
  });
});

test("#5 NO_OWNER / MULTIPLE_OWNERS skip", async () => {
  await sweepHost({
    sessions: [oldSpec("s-none", { workspaceId: undefined }), oldSpec("s-multi"), oldSpec("s-ok")],
    workspaces: [
      { id: OWN_WS, title: "A", sessionIds: ["s-multi", "s-ok"] },
      { id: "ws-b", title: "B", sessionIds: ["s-multi"] },
    ],
    archivedSessionIds: [],
  }, async (host, store) => {
    const result = await sweep(host, store, { ...ENABLED, autoArchiveDays: 7 });
    const reasons = reasonsOf(result);
    assert.equal(reasons["s-none"], "NO_OWNER");
    assert.equal(reasons["s-multi"], "MULTIPLE_OWNERS");
    assert.deepEqual(result.archived, ["s-ok"]);
  });
});

test("#6 FORMAT / SEEDED / ORIGIN / DELEGATION / AUTOMATION_OR_IM skip; origin rewind/empty allowed", async () => {
  await sweepHost({
    sessions: [
      oldSpec("s-format", { formatStatus: "migration-required" }),
      oldSpec("s-seeded", { isSeeded: true }),
      oldSpec("s-origin", { origin: "subagent" }),
      oldSpec("s-deleg", { delegationDepth: 1 }),
      oldSpec("dsh-automation-session-x"),
      oldSpec("im:x"),
      oldSpec("dsh-im-session-x"),
      oldSpec("s-rewind", { origin: "rewind" }),
      oldSpec("s-empty-origin", { origin: "" }),
      oldSpec("s-ok"),
    ],
    archivedSessionIds: [],
  }, async (host, store) => {
    const result = await sweep(host, store, { ...ENABLED, autoArchiveDays: 7 });
    const reasons = reasonsOf(result);
    assert.equal(reasons["s-format"], "FORMAT");
    assert.equal(reasons["s-seeded"], "SEEDED");
    assert.equal(reasons["s-origin"], "ORIGIN");
    assert.equal(reasons["s-deleg"], "DELEGATION");
    assert.equal(reasons["dsh-automation-session-x"], "AUTOMATION_OR_IM");
    assert.equal(reasons["im:x"], "AUTOMATION_OR_IM");
    assert.equal(reasons["dsh-im-session-x"], "AUTOMATION_OR_IM");
    assert.equal(reasons["s-rewind"], undefined, "origin rewind is allowed");
    assert.equal(reasons["s-empty-origin"], undefined, "origin empty string is allowed");
    assert.deepEqual([...result.archived].sort(), ["s-empty-origin", "s-ok", "s-rewind"]);
  });
});

test("#7 NO_METADATA / BLANK skip", async () => {
  await sweepHost({
    sessions: [oldSpec("s-nometa", { meta: null }), oldSpec("s-blank", { blank: true }), oldSpec("s-ok")],
    archivedSessionIds: [],
  }, async (host, store) => {
    const result = await sweep(host, store, { ...ENABLED, autoArchiveDays: 7 });
    assert.equal(reasonsOf(result)["s-nometa"], "NO_METADATA");
    assert.equal(reasonsOf(result)["s-blank"], "BLANK");
    assert.deepEqual(result.archived, ["s-ok"]);
  });
});

test("#8 WorkspaceActiveSessionError -> ACTIVE skip and continue with the next candidate", async () => {
  await sweepHost({
    sessions: [oldSpec("a-active"), oldSpec("b-ok")],
    archivedSessionIds: [],
    archiveSessionImpl: async (id) => {
      if (id === "a-active") {
        const error = new Error("active session");
        error.name = "WorkspaceActiveSessionError";
        throw error;
      }
    },
  }, async (host, store) => {
    const result = await sweep(host, store, { ...ENABLED, autoArchiveDays: 7 });
    assert.equal(reasonsOf(result)["a-active"], "ACTIVE");
    assert.deepEqual(result.archived, ["b-ok"]);
    assert.equal(result.aborted, null);
  });
});

test("#9 unknown archive error aborts the round (later candidates untouched, already archived kept)", async () => {
  await sweepHost({
    sessions: [oldSpec("a-ok"), oldSpec("b-fail"), oldSpec("c-next")],
    archivedSessionIds: [],
    archiveSessionImpl: async (id) => {
      if (id === "b-fail") throw new Error("unexpected failure");
    },
  }, async (host, store) => {
    const result = await sweep(host, store, { ...ENABLED, autoArchiveDays: 7 });
    assert.equal(result.aborted, "ERROR");
    assert.deepEqual(result.archived, ["a-ok"]);
    assert.deepEqual(host.calls.archived.map((call) => call.id), ["a-ok", "b-fail"]);
    assert.equal(reasonsOf(result)["c-next"], undefined, "c-next is not visited after the abort");
  });
});

test("#10 repeated sweep does not archive the same session twice", async () => {
  await sweepHost({
    sessions: [oldSpec("s1")],
    archivedSessionIds: [],
  }, async (host, store) => {
    const config = { ...ENABLED, autoArchiveDays: 7 };
    const first = await sweep(host, store, config);
    assert.deepEqual(first.archived, ["s1"]);
    assert.equal(host.calls.archived.length, 1);
    const second = await sweep(host, store, config);
    assert.deepEqual(second.archived, []);
    assert.equal(reasonsOf(second)["s1"], "ARCHIVED");
    assert.equal(host.calls.archived.length, 1, "archiveSession not called again");
  });
});

test("#11 workspace/session-unarchiving sets a 24h cooldown; skipped COOLDOWN until now+24h, then archivable", async () => {
  await sweepHost({
    sessions: [oldSpec("s1")],
    archivedSessionIds: [],
    fakeTimers: true,
  }, async (host, store) => {
    const config = { ...ENABLED, autoArchiveDays: 7 };
    registerAutoArchive(host.ctx, store, {
      isRunning: () => false,
      recoverBeforeRun: async () => {},
      start: async () => ({ job: null, done: Promise.resolve(null) }),
    }, { now: () => NOW, config });
    host.ctx.emit("workspace/session-unarchiving", { sessionId: "s1" });
    await waitUntil(() => store.get().cooldowns.s1 === NOW + COOLDOWN_MS, { label: "unarchive cooldown write" });
    assert.equal(store.get().cooldowns.s1, NOW + COOLDOWN_MS);
    const during = await sweep(host, store, config, NOW + 1000);
    assert.equal(reasonsOf(during)["s1"], "COOLDOWN");
    assert.deepEqual(during.archived, []);
    assert.equal(host.calls.archived.length, 0);
    const after = await sweep(host, store, config, NOW + COOLDOWN_MS);
    assert.deepEqual(after.archived, ["s1"], "cooldown boundary === now is archivable");
  });
});

test("#12/#13 apply registers 60s timeout + 3600s interval, startup sweep runs once, unmount clears timers; running job marked INTERRUPTED", async () => {
  assert.equal(STARTUP_DELAY_MS, 60_000);
  assert.equal(SWEEP_INTERVAL_MS, 3_600_000);
  await withIsolatedDshHome(async ({ root, dshHome }) => {
    const runningJob = {
      id: "j1", trigger: "manual", state: "running", startedAt: NOW - 1000, finishedAt: null,
      items: [{ sessionId: "s1", projectKey: "ws-a", bucketKey: "2026-11", level: 3, action: "digest", state: "running" }],
      totals: { total: 1, completed: 0, failed: 0, skipped: 0 },
    };
    const host = await buildArchiveHost({
      root, dshHome, fakeTimers: true, now: NOW,
      config: { autoArchiveDays: 3, compressionEnabled: true, autoCompress: false, backupMode: "none" },
      sessions: [oldSpec("s1")],
      archivedSessionIds: [],
      state: { job: runningJob },
    });
    try {
      // startup reconciliation of a leftover running job happens during apply
      assert.equal(host.state.job.state, "failed");
      assert.equal(host.state.job.items[0].state, "failed");
      assert.equal(host.state.job.items[0].error.code, "INTERRUPTED");
      // timers registered via ctx.effect
      assert.equal(host.timers.timeouts().length, 1);
      assert.equal(host.timers.timeouts()[0].ms, 60_000);
      assert.equal(host.timers.intervals().length, 1);
      assert.equal(host.timers.intervals()[0].ms, 3_600_000);
      // firing the startup timeout runs one cycle -> sweep archives the idle session
      await host.timers.fireStartupTimeouts();
      await waitUntil(() => host.calls.archived.length === 1, { label: "startup sweep archive" });
      assert.equal(host.calls.archived[0].id, "s1");
      assert.equal(host.calls.archived[0].argCount, 1);
      // unmount clears both timers and disposes the 4 routes
      await host.unmount();
      assert.equal(host.timers.timeouts().length, 0);
      assert.equal(host.timers.intervals().length, 0);
      assert.equal(host.removedRoutes.length, 6);
    } finally {
      await host.dispose();
    }
  });
});

test("#14 auto-compress linkage: autoCompress=true creates trigger:'auto' job ≤25 items; compressionEnabled=false -> none; no model -> L1 fallback", async () => {
  // (a) autoCompress=true: startup cycle compresses the archived candidate.
  await withIsolatedDshHome(async ({ root, dshHome }) => {
    const host = await buildArchiveHost({
      root, dshHome, fakeTimers: true, now: NOW,
      config: { autoArchiveDays: 0, compressionEnabled: true, autoCompress: true, backupMode: "none" },
      sessions: [makeSpec("s1", 40, { text: "ALPHA " + pseudoRandomText(5, 6000) })],
      archivedSessionIds: ["s1"],
    });
    try {
      await host.timers.fireStartupTimeouts();
      await waitUntil(() => host.state?.job?.state === "completed", { label: "auto job completed" });
      assert.equal(host.state.job.trigger, "auto");
      assert.equal(host.state.job.items.length, 1);
      assert.equal(host.state.job.items[0].sessionId, "s1");
      assert.equal(host.state.job.items[0].state, "completed");
      assert.equal(host.fakeLlm.streamCallCount, 1);
      assert.equal(host.state.records.s1.state, "completed");
    } finally {
      await host.dispose();
    }
  });
  // (b) compressionEnabled=false -> no job, no AI.
  await withIsolatedDshHome(async ({ root, dshHome }) => {
    const host = await buildArchiveHost({
      root, dshHome, fakeTimers: true, now: NOW,
      config: { autoArchiveDays: 0, compressionEnabled: false, autoCompress: true, backupMode: "none" },
      sessions: [makeSpec("s1", 40)],
      archivedSessionIds: ["s1"],
    });
    try {
      await host.timers.fireStartupTimeouts();
      await sleep(30);
      assert.equal(host.state?.job ?? null, null);
      assert.equal(host.fakeLlm.streamCallCount, 0);
      assert.deepEqual(host.state.records, {});
    } finally {
      await host.dispose();
    }
  });
  // (c) L2+ candidate with no model route -> automatic L1 lossless fallback attempt, zero AI.
  await withIsolatedDshHome(async ({ root, dshHome }) => {
    const host = await buildArchiveHost({
      root, dshHome, fakeTimers: true, now: NOW,
      llm: "omit",
      config: { autoArchiveDays: 0, compressionEnabled: true, autoCompress: true, backupMode: "none" },
      sessions: [makeSpec("s1", 40)],
      archivedSessionIds: ["s1"],
    });
    try {
      await host.timers.fireStartupTimeouts();
      await waitUntil(() => host.state?.job?.state === "completed", { label: "fallback job" });
      assert.equal(host.state.job.trigger, "auto");
      assert.equal(host.state.job.items[0].action, "lossless");
      assert.equal(host.state.job.items[0].level, 3);
      assert.ok(["completed", "skipped"].includes(host.state.job.items[0].state));
      assert.equal(host.fakeLlm.streamCallCount, 0);
    } finally {
      await host.dispose();
    }
  });
  // (d) batch limit = 25 auto items even with more candidates (L1 lossless, no AI).
  await withIsolatedDshHome(async ({ root, dshHome }) => {
    const sessions = Array.from({ length: 26 }, (_, i) => makeSpec(`s${String(i).padStart(2, "0")}`, 2));
    const host = await buildArchiveHost({
      root, dshHome, fakeTimers: true, now: NOW,
      config: { autoArchiveDays: 0, compressionEnabled: true, autoCompress: true, backupMode: "none" },
      sessions,
      archivedSessionIds: sessions.map((s) => s.id),
    });
    try {
      assert.equal(MAX_AUTO_BATCH, 25);
      await host.timers.fireStartupTimeouts();
      await waitUntil(() => host.state?.job?.state === "completed", { label: "batch auto job" });
      assert.equal(host.state.job.trigger, "auto");
      assert.equal(host.state.job.items.length, 25);
      assert.equal(host.fakeLlm.streamCallCount, 0, "all L1 candidates, no AI");
      assert.equal(host.state.job.items.every((item) => item.level === 1 && item.action === "lossless"), true);
    } finally {
      await host.dispose();
    }
  });
  // (e) C3: a session auto-archived this sweep enters the compression scan in the same cycle.
  await withIsolatedDshHome(async ({ root, dshHome }) => {
    const host = await buildArchiveHost({
      root, dshHome, fakeTimers: true, now: NOW,
      config: { autoArchiveDays: 3, compressionEnabled: true, autoCompress: true, backupMode: "none" },
      sessions: [oldSpec("s1", { text: "GAMMA " + pseudoRandomText(9, 6000) })],
      archivedSessionIds: [],
    });
    try {
      await host.timers.fireStartupTimeouts();
      await waitUntil(() => host.state?.job?.state === "completed", { label: "sweep+compress job" });
      assert.deepEqual(host.calls.archived.map((call) => call.id), ["s1"]);
      assert.equal(host.state.job.trigger, "auto");
      assert.equal(host.state.job.items.length, 1);
      assert.equal(host.state.job.items[0].sessionId, "s1");
      assert.equal(host.state.job.items[0].state, "completed");
      assert.equal(host.state.records.s1.state, "completed");
      assert.equal(host.fakeLlm.streamCallCount, 1);
    } finally {
      await host.dispose();
    }
  });
});

test("#15 auto-compress never includes unarchived or live sessions", async () => {
  await withIsolatedDshHome(async ({ root, dshHome }) => {
    const host = await buildArchiveHost({
      root, dshHome, fakeTimers: true, now: NOW,
      config: { autoArchiveDays: 0, compressionEnabled: true, autoCompress: true, backupMode: "none" },
      sessions: [makeSpec("s-unarchived", 40, { archived: false }), makeSpec("s-live", 40, { archived: true })],
      archivedSessionIds: ["s-live"],
      liveSessionIds: ["s-live"],
    });
    try {
      await host.timers.fireStartupTimeouts();
      await sleep(30);
      assert.equal(host.state?.job ?? null, null);
      assert.equal(host.fakeLlm.streamCallCount, 0);
      assert.deepEqual(host.state.records, {});
    } finally {
      await host.dispose();
    }
  });
});

test("#16 one sweep archives at most 50 sessions", async () => {
  const sessions = Array.from({ length: 60 }, (_, i) => oldSpec(`s${String(i).padStart(2, "0")}`));
  await sweepHost({ sessions, archivedSessionIds: [] }, async (host, store) => {
    const result = await sweep(host, store, { ...ENABLED, autoArchiveDays: 7 });
    assert.equal(MAX_ARCHIVE_PER_SWEEP, 50);
    assert.equal(result.archived.length, 50);
    assert.equal(host.calls.archived.length, 50);
    assert.deepEqual(result.archived.slice(0, 2), ["s00", "s01"]);
    assert.equal(result.archived.includes("s50"), false);
    assert.equal(result.aborted, null);
  });
});

test("#17 favorites throws -> abort the round fail-closed, zero archiveSession calls", async () => {
  await sweepHost({
    sessions: [oldSpec("s1"), oldSpec("s2")],
    archivedSessionIds: [],
    favoriteSessionsReadOnly: async () => {
      throw new Error("favorites read failed");
    },
  }, async (host, store) => {
    const result = await sweep(host, store, { ...ENABLED, autoArchiveDays: 7 });
    assert.equal(result.aborted, "FAVORITES_UNAVAILABLE");
    assert.deepEqual(result.archived, []);
    assert.equal(host.calls.archived.length, 0);
    assert.ok(host.calls.warnings.some((line) => line.includes(WARNING_CODES.favoritesUnavailable)));
  });
});

test("#19 favorites real shape {favoriteSessionIds:[...]} skips the favorite and archives the rest", async () => {
  await sweepHost({
    sessions: [oldSpec("s1"), oldSpec("s2")],
    archivedSessionIds: [],
    favoriteSessionsReadOnly: async () => ({ favoriteSessionIds: ["s1"] }),
  }, async (host, store) => {
    const result = await sweep(host, store, { ...ENABLED, autoArchiveDays: 7 });
    assert.equal(reasonsOf(result)["s1"], "FAVORITE");
    assert.deepEqual(result.archived, ["s2"]);
    assert.equal(result.aborted, null);
  });
});

test("#20 favorites invalid shapes (array / {} / wrong field type / null) and non-string elements abort the round with FAVORITES_UNAVAILABLE", async () => {
  for (const shape of [
    ["s1"], {}, { favoriteSessionIds: "s1" }, null,
    // F-10 (rev4 §7.2): every element must be a string.
    { favoriteSessionIds: [42, "s1"] },
    { favoriteSessionIds: [null] },
    { favoriteSessionIds: [{}] },
  ]) {
    await sweepHost({
      sessions: [oldSpec("s1"), oldSpec("s2")],
      archivedSessionIds: [],
      favoriteSessionsReadOnly: async () => shape,
    }, async (host, store) => {
      const result = await sweep(host, store, { ...ENABLED, autoArchiveDays: 7 });
      assert.equal(result.aborted, "FAVORITES_UNAVAILABLE", `shape=${JSON.stringify(shape)}`);
      assert.equal(host.calls.archived.length, 0);
      assert.deepEqual(result.archived, []);
      assert.ok(host.calls.warnings.some((line) => line.includes(WARNING_CODES.favoritesUnavailable)));
    });
  }
});

test("#21 protectionTrusted: no sessions/agents (or get non-function) -> abort, zero archiveSession, persisted failure summary; one usable service -> continue with OPEN check", async () => {
  for (const extra of [
    { sessionsService: "omit", agentsService: "omit" },
    { sessionsService: "nonfunction", agentsService: "omit" },
    { sessionsService: "omit", agentsService: "nonfunction" },
    { sessionsService: "nonfunction", agentsService: "nonfunction" },
    // F-01: any .get(id) throw makes live protection untrusted -> abort with zero archiveSession.
    { sessionsService: "throw", agentsService: "normal" },
    { sessionsService: "normal", agentsService: "throw" },
  ]) {
    await sweepHost({
      sessions: [oldSpec("s1")],
      archivedSessionIds: [],
      ...extra,
    }, async (host, store) => {
      const result = await sweep(host, store, { ...ENABLED, autoArchiveDays: 7 });
      assert.equal(result.aborted, "PROTECTION_UNTRUSTED", JSON.stringify(extra));
      assert.equal(host.calls.archived.length, 0);
      assert.equal(host.calls.stateWrites, 1, "untrusted round persists only the failure summary");
      assert.equal(host.state.lastSweepSummary.aborted, "PROTECTION_UNTRUSTED");
      assert.ok(host.calls.warnings.some((line) => line.includes(WARNING_CODES.protectionUntrusted)));
    });
  }
  for (const extra of [
    { sessionsService: "normal", agentsService: "omit" },
    { sessionsService: "omit", agentsService: "normal" },
  ]) {
    await sweepHost({
      sessions: [oldSpec("s-live"), oldSpec("s-ok")],
      archivedSessionIds: [],
      liveSessionIds: ["s-live"],
      ...extra,
    }, async (host, store) => {
      const result = await sweep(host, store, { ...ENABLED, autoArchiveDays: 7 });
      assert.equal(result.aborted, null);
      assert.equal(reasonsOf(result)["s-live"], "OPEN");
      assert.deepEqual(result.archived, ["s-ok"]);
    });
  }
});

test("sweep persists lastSweepSummary with archived/skipped counts and skip reasons", async () => {
  await sweepHost({
    sessions: [oldSpec("s1"), oldSpec("s2")],
    archivedSessionIds: ["s2"],
  }, async (host, store) => {
    const result = await sweep(host, store, { ...ENABLED, autoArchiveDays: 7 });
    assert.deepEqual(result.archived, ["s1"]);
    const summary = store.get().lastSweepSummary;
    assert.equal(summary.archived, 1);
    assert.equal(summary.skipped, 1);
    assert.equal(summary.skippedByReason.ARCHIVED, 1);
    assert.equal(store.get().lastSweepAt, NOW);
    assert.equal(summary.source, "auto");
  });
});

test("auto cycle does not retry failed candidate records (no repeated billed calls)", async () => {
  await withIsolatedDshHome(async ({ root, dshHome }) => {
    const host = await buildArchiveHost({
      root, dshHome, autoApply: false, now: NOW,
      config: ENABLED,
      sessions: [makeSpec("s1", 40, { text: "FAILING " + pseudoRandomText(55, 5000) })],
      archivedSessionIds: ["s1"],
      fakeLlm: { defaultResponse: { finish: { kind: "error", failure: { code: "AUTH", message: "bad credential" } } } },
    });
    try {
      const store = await openState(host.ctx);
      const unarchiving = new Set();
      const runner = createJobRunner(host.ctx, store, { config: ENABLED, now: () => NOW, unarchiving });
      const started = await runner.start({ trigger: "manual", sessionIds: ["s1"] });
      const job = await started.done;
      assert.equal(job.items[0].state, "failed");
      assert.equal(job.items[0].error.code, "AUTH");
      const beforeJobId = store.get().job.id;
      const beforeCalls = host.fakeLlm.streamCallCount;
      await runCycle(host.ctx, store, runner, {
        source: "startup",
        config: { ...ENABLED, autoCompress: true },
        now: () => NOW,
        unarchiving,
      });
      assert.equal(store.get().job.id, beforeJobId, "failed retry candidate must not start an automatic job");
      assert.equal(host.fakeLlm.streamCallCount, beforeCalls, "failed retry candidate must not call AI again");
    } finally {
      await host.dispose();
    }
  });
});

test("F-04 auto cycle overlapping a manual run does not start a second job or touch the active job", async () => {
  const config = { ...ENABLED, autoCompress: true, autoArchiveDays: 0 };
  await sweepHost({
    sessions: [makeSpec("s1", 40, { text: "CYCLE-OVERLAP " + pseudoRandomText(54, 8000), archived: true })],
    archivedSessionIds: ["s1"],
    config,
    fakeLlm: { responses: [{ delayMs: 100, ...digestResponse() }] },
  }, async (host, store) => {
    // Mirror the production apply instance: one instance-level unarchiving Set shared by
    // the runner (not the module-global fallback polluted by other tests' event listeners).
    const unarchiving = new Set();
    const runner = createJobRunner(host.ctx, store, { config, now: () => NOW, timeZone: () => TZ, unarchiving });
    const started = await runner.start({ trigger: "manual", sessionIds: ["s1"] });
    assert.equal(runner.isRunning(), true);
    assert.equal(host.state.job.id, started.job.id);
    await runCycle(host.ctx, store, runner, {
      source: "interval", config, now: () => NOW, timeZone: TZ, unarchiving,
    });
    assert.equal(host.state.job.id, started.job.id, "auto cycle did not replace the manually started job");
    assert.equal(host.state.job.items.length, 1, "auto cycle did not start a second job");
    assert.equal(runner.isRunning(), true);
    await waitUntil(() => host.state?.job?.id === started.job.id && host.state.job.state !== "running", { label: "manual job after overlapping cycle" });
    assert.equal(host.state.job.id, started.job.id);
    assert.equal(host.state.job.state, "completed");
    assert.equal(host.state.job.items[0].state, "completed");
    assert.equal(host.fakeLlm.streamCallCount, 1, "only the manual job called AI");
    assert.deepEqual(Object.keys(host.state.records), ["s1"]);
  });
});

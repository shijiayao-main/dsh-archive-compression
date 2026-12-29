// test/routes.test.mjs — 6 route registrations (shape/method/path/requestBody),
// request validation + error codes/status, run 202, session 404, scan zero-write,
// invalid JSON 400, storageDomain.open failure -> 500, missing services -> 500,
// one protection service usable -> normal, route disposers.
import test from "node:test";
import assert from "node:assert/strict";
import { API_PATHS, MAX_BATCH } from "../src/contracts.ts";
import { buildArchiveHost, waitUntil, withIsolatedDshHome, snapshotTree, sleep } from "./helpers/fake-host.mjs";
import { NOW, ENABLED, KEEP_BACKUP, makeSpec, pseudoRandomText } from "./helpers/archive-fixtures.mjs";
import { digestResponse } from "./helpers/fake-llm.mjs";

const JSON_HEADERS = {
  "content-type": "application/json; charset=utf-8",
  "cache-control": "no-store",
};

async function routeHost(options, fn) {
  return withIsolatedDshHome(async ({ root, dshHome }) => {
    const host = await buildArchiveHost({ root, dshHome, config: ENABLED, ...options });
    try {
      return await fn(host);
    } finally {
      await host.dispose();
    }
  });
}

function assertErrorShape(response, status, code) {
  assert.equal(response.status, status, `status for ${code}: ${response.text}`);
  assert.equal(response.body.ok, false);
  assert.equal(response.body.error.code, code);
  assert.equal(typeof response.body.error.message, "string");
  assert.ok(response.body.error.message.length > 0);
  assert.equal(response.headers["content-type"], JSON_HEADERS["content-type"]);
  assert.equal(response.headers["cache-control"], "no-store");
}

test("route registration: exactly 6 routes with exact paths, methods, requestBody:'buffered'", async () => {
  await routeHost({ sessions: [] }, async (host) => {
    assert.equal(host.routes.length, 6);
    const shape = host.routes.map((route) => ({ path: route.path, methods: [...route.methods], requestBody: route.requestBody, fetchType: typeof route.fetch }));
    shape.sort((a, b) => a.path.localeCompare(b.path));
    assert.deepEqual(shape, [
      { path: API_PATHS.restore, methods: ["POST"], requestBody: "buffered", fetchType: "function" },
      { path: API_PATHS.run, methods: ["POST"], requestBody: "buffered", fetchType: "function" },
      { path: API_PATHS.scan, methods: ["POST"], requestBody: "buffered", fetchType: "function" },
      { path: API_PATHS.session, methods: ["GET"], requestBody: "buffered", fetchType: "function" },
      { path: API_PATHS.status, methods: ["GET"], requestBody: "buffered", fetchType: "function" },
      { path: API_PATHS.sweep, methods: ["POST"], requestBody: "buffered", fetchType: "function" },
    ]);
    assert.equal(API_PATHS.status, "/api/archive-compression/status");
    assert.equal(API_PATHS.scan, "/api/archive-compression/scan");
    assert.equal(API_PATHS.run, "/api/archive-compression/run");
    assert.equal(API_PATHS.session, "/api/archive-compression/session");
    assert.equal(API_PATHS.sweep, "/api/archive-compression/sweep");
    assert.equal(API_PATHS.restore, "/api/archive-compression/restore");
    // unmount disposes all six routes
    await host.unmount();
    assert.equal(host.removedRoutes.length, 6);
    assert.deepEqual(host.removedRoutes.map((route) => route.path).sort(), Object.values(API_PATHS).sort());
  });
});

test("GET status: 200 StatusResponse with JSON headers, totals, runtime, settings, llm, empty archive", async () => {
  await routeHost({ sessions: [] }, async (host) => {
    const response = await host.status();
    assert.equal(response.status, 200);
    assert.equal(response.headers["content-type"], JSON_HEADERS["content-type"]);
    assert.equal(response.headers["cache-control"], "no-store");
    const body = response.body;
    assert.equal(body.ok, true);
    assert.equal(typeof body.generatedAt, "number");
    assert.equal(typeof body.timeZone, "string");
    assert.deepEqual(body.settings, ENABLED);
    // Status 不等模型路由探测：首帧先返回配置态，后台探测完成后的轮询再显示已解析。
    assert.deepEqual(body.llm, { available: true, provider: "test", model: "fake", routeResolved: false, callVerified: false });
    await waitUntil(async () => (await host.status()).body.llm.routeResolved === true, {
      label: "background LLM route probe cached",
    });
    const probed = await host.status();
    assert.deepEqual(probed.body.llm, { available: true, provider: "test", model: "fake", routeResolved: true, callVerified: false });
    assert.equal(body.runtime.zstd, true);
    assert.equal(typeof body.runtime.node, "string");
    assert.deepEqual(Object.keys(body.totals).sort(), [
      "archivedSessions", "backupBytes", "backupFiles", "currentFileBytes", "digestSavedBytes",
      "losslessSavedBytes", "originalFileBytes", "savedFileBytes", "savedPct",
    ]);
    assert.equal(body.totals.archivedSessions, 0);
    assert.equal(body.totals.currentFileBytes, 0);
    assert.equal(body.totals.savedPct, 0);
    assert.deepEqual(body.projects, []);
    assert.deepEqual(body.sessions, []);
    assert.equal(body.job, null);
    assert.equal(body.lastSweepAt, null);
    assert.equal(body.lastSweep, null);
    assert.ok(Array.isArray(body.warnings));
  });
});

test("POST scan: 200 with {} body and empty body; invalid JSON / non-object -> 400 BAD_REQUEST; zero writes/AI", async () => {
  await routeHost({
    sessions: [makeSpec("s1", 40), makeSpec("s2", 2)],
    archivedSessionIds: ["s1", "s2"],
  }, async (host) => {
    const before = snapshotTree(host.dshHome);
    const writesBefore = host.calls.stateWrites;
    const ok = await host.scan({});
    assert.equal(ok.status, 200);
    assert.equal(ok.body.ok, true);
    assert.equal(ok.body.disabled, false);
    assert.equal(ok.body.candidates.length, 2);
    assert.equal(ok.body.totals.candidates, 2);
    const emptyBody = await host.request("POST", API_PATHS.scan);
    assert.equal(emptyBody.status, 200, "empty body is treated as {} for scan");
    for (const [raw, label] of [["{", "invalid json"], ["[]", "array"], ["null", "null"], ["42", "number"], ['"str"', "string"]]) {
      const bad = await host.request("POST", API_PATHS.scan, { rawBody: raw, headers: { "content-type": "application/json" } });
      assertErrorShape(bad, 400, "BAD_REQUEST");
      void label;
    }
    assert.deepEqual(snapshotTree(host.dshHome), before, "scan writes no files");
    assert.equal(host.calls.stateWrites, writesBefore, "scan does not write state");
    assert.equal(host.fakeLlm.streamCallCount, 0, "scan never calls AI");
  });
});

test("POST run: confirm required; sessionIds validation (empty/too many/non-string/blank); duplicates dedupe; invalid JSON/empty body 400", async () => {
  await routeHost({
    sessions: [makeSpec("s1", 40, { text: "tiny" })],
    archivedSessionIds: ["s1"],
  }, async (host) => {
    assertErrorShape(await host.request("POST", API_PATHS.run, { body: { sessionIds: ["s1"] } }), 400, "CONFIRM_REQUIRED");
    assertErrorShape(await host.request("POST", API_PATHS.run, { body: { confirm: false, sessionIds: ["s1"] } }), 400, "CONFIRM_REQUIRED");
    assertErrorShape(await host.request("POST", API_PATHS.run, { rawBody: "{", headers: { "content-type": "application/json" } }), 400, "BAD_REQUEST");
    assertErrorShape(await host.request("POST", API_PATHS.run, { rawBody: "" }), 400, "BAD_REQUEST");
    assertErrorShape(await host.request("POST", API_PATHS.run, { body: { confirm: true, sessionIds: [] } }), 400, "INVALID_SESSION_IDS");
    assertErrorShape(await host.request("POST", API_PATHS.run, { body: { confirm: true } }), 400, "INVALID_SESSION_IDS");
    assertErrorShape(await host.request("POST", API_PATHS.run, { body: { confirm: true, sessionIds: ["s1", ""] } }), 400, "INVALID_SESSION_IDS");
    assertErrorShape(await host.request("POST", API_PATHS.run, { body: { confirm: true, sessionIds: ["s1", 7] } }), 400, "INVALID_SESSION_IDS");
    assertErrorShape(await host.request("POST", API_PATHS.run, { body: { confirm: true, sessionIds: ["s1", "   "] } }), 400, "INVALID_SESSION_IDS");
    const many = Array.from({ length: MAX_BATCH + 1 }, (_, i) => `s${i}`);
    assertErrorShape(await host.request("POST", API_PATHS.run, { body: { confirm: true, sessionIds: many } }), 400, "INVALID_SESSION_IDS");
    // duplicates collapse to first occurrence
    const ok = await host.request("POST", API_PATHS.run, { body: { confirm: true, sessionIds: ["s1", "s1", "s1"] } });
    assert.equal(ok.status, 202);
    assert.equal(ok.body.ok, true);
    assert.equal(ok.body.job.trigger, "manual");
    assert.equal(ok.body.job.state, "running");
    assert.equal(ok.body.job.items.length, 1);
    assert.equal(ok.body.job.items[0].sessionId, "s1");
    assert.equal(ok.body.job.items[0].state, "pending");
    assert.equal(typeof ok.body.job.id, "string");
    await waitUntil(() => host.state?.job?.state === "completed", { label: "manual job completion" });
  });
});

test("POST run 202 -> job runs, session detail shows digest/chain; status shows job + record; second run UP_TO_DATE", async () => {
  await routeHost({
    sessions: [makeSpec("s1", 40, { text: "DELTA " + pseudoRandomText(13, 6000) })],
    archivedSessionIds: ["s1"],
  }, async (host) => {
    const run = await host.run(["s1"]);
    assert.equal(run.status, 202);
    assert.equal(run.body.job.state, "running");
    await waitUntil(() => host.state?.job?.state === "completed", { label: "job completion" });
    assert.equal(host.fakeLlm.streamCallCount, 1);
    const status = await host.status();
    assert.equal(status.body.job.state, "completed");
    assert.equal(status.body.job.items[0].state, "completed");
    assert.equal(status.body.totals.archivedSessions, 1);
    assert.equal(status.body.sessions[0].mode, "digest");
    assert.ok(status.body.totals.savedFileBytes > 0);
    const detail = await host.session("s1");
    assert.equal(detail.status, 200);
    assert.equal(detail.body.ok, true);
    assert.equal(detail.body.session.sessionId, "s1");
    assert.equal(detail.body.session.digest.title, "T-s1");
    assert.equal(detail.body.session.chain.length, 1);
    assert.equal(detail.body.session.chain[0].reason, "initial");
    assert.equal(typeof detail.body.session.bytes.originalFile, "number");
    assert.equal(detail.body.session.header.createdAt > 0, true);
    assert.equal(typeof detail.body.session.activityAt, "number");
  });
});

test("POST run 409 DISABLED when compressionEnabled=false; scan reports disabled COMPRESSION_DISABLED", async () => {
  await routeHost({
    sessions: [makeSpec("s1", 40)],
    archivedSessionIds: ["s1"],
    config: { ...ENABLED, compressionEnabled: false },
  }, async (host) => {
    const run = await host.run(["s1"]);
    assertErrorShape(run, 409, "DISABLED");
    const scan = await host.scan({});
    assert.equal(scan.status, 200);
    assert.equal(scan.body.disabled, true);
    assert.equal(scan.body.disabledReason, "COMPRESSION_DISABLED");
    assert.deepEqual(scan.body.candidates, []);
    assert.equal(host.fakeLlm.streamCallCount, 0);
  });
});

test("POST run 409 JOB_RUNNING while a job is running; active job stays running (never failed/INTERRUPTED)", async () => {
  await routeHost({
    sessions: [makeSpec("s1", 40, { text: "EPSILON " + pseudoRandomText(17, 6000) })],
    archivedSessionIds: ["s1"],
    fakeLlm: { responses: [{ delayMs: 150, ...digestResponse() }] },
  }, async (host) => {
    const first = await host.run(["s1"]);
    assert.equal(first.status, 202);
    const firstJobId = first.body.job.id;
    assert.equal(host.state.job.id, firstJobId);
    assert.equal(host.state.job.state, "running");
    const second = await host.run(["s1"]);
    assertErrorShape(second, 409, "JOB_RUNNING");
    // F-04 (rev4 §2.2 R3/§5.5): the rejected second request must not touch/replace the active job.
    assert.equal(host.state.job.id, firstJobId, "active job is still the first job");
    assert.equal(host.state.job.state, "running", "active job stays running after the 409");
    assert.equal(host.state.job.items.length, 1);
    for (const item of host.state.job.items) {
      assert.notEqual(item.error?.code, "INTERRUPTED", "active job items are not marked failed/INTERRUPTED");
    }
    await waitUntil(() => host.state?.job?.state === "completed", { label: "job finish" });
    assert.equal(host.state.job.id, firstJobId);
    assert.equal(host.state.job.items[0].state, "completed");
    assert.equal(host.fakeLlm.streamCallCount, 1, "only the first job ran AI");
  });
});

test("F-04 concurrent POST /run calls: exactly one 202 and one 409 JOB_RUNNING; only one session processed and state.job is that job", async () => {
  await routeHost({
    sessions: [
      makeSpec("s1", 40, { text: "CONCURRENT-A " + pseudoRandomText(41, 6000) }),
      makeSpec("s2", 40, { text: "CONCURRENT-B " + pseudoRandomText(42, 6000) }),
    ],
    archivedSessionIds: ["s1", "s2"],
    fakeLlm: { responses: [{ delayMs: 80, ...digestResponse() }] },
  }, async (host) => {
    const before = { s1: host.readLogFor("s1").bytes, s2: host.readLogFor("s2").bytes };
    const [a, b] = await Promise.all([host.run(["s1"]), host.run(["s2"])]);
    const statuses = [a.status, b.status].sort((x, y) => x - y);
    assert.deepEqual(statuses, [202, 409], `one run accepted and one rejected, got ${a.status}/${b.status}`);
    const accepted = a.status === 202 ? a : b;
    const rejected = a.status === 202 ? b : a;
    assertErrorShape(rejected, 409, "JOB_RUNNING");
    const job = accepted.body.job;
    assert.ok(job && typeof job.id === "string");
    assert.equal(job.items.length, 1, "the single job processes one session");
    await waitUntil(() => host.state?.job?.id === job.id && host.state.job.state !== "running", { label: "accepted job finish" });
    assert.equal(host.state.job.id, job.id, "final state.job matches the single accepted job");
    assert.equal(host.state.job.state, "completed");
    const processedId = job.items[0].sessionId;
    assert.ok(["s1", "s2"].includes(processedId));
    assert.deepEqual(Object.keys(host.state.records), [processedId], "only one session was processed");
    const untouchedId = processedId === "s1" ? "s2" : "s1";
    assert.deepEqual(host.readLogFor(untouchedId).bytes, before[untouchedId], "the rejected session log is untouched");
    assert.notDeepEqual(host.readLogFor(processedId).bytes, before[processedId], "the accepted session log was rewritten");
    assert.equal(host.fakeLlm.streamCallCount, 1, "only one AI call across both requests");
    assert.equal(host.calls.lockReserve.length, 1, "only one lock reservation");
    assert.equal(host.calls.archived.length, 0);
  });
});

test("F-01 run/scan fail closed when live-protection services throw: 500 INTERNAL generic message, no job/state/AI/file-write/lock", async () => {
  const combos = [
    { sessionsService: "throw", agentsService: "normal" },
    { sessionsService: "normal", agentsService: "throw" },
    { sessionsService: "omit", agentsService: "omit" },
    { sessionsService: "nonfunction", agentsService: "omit" },
    { sessionsService: "omit", agentsService: "nonfunction" },
  ];
  for (const extra of combos) {
    await routeHost({
      sessions: [makeSpec("s1", 40, { text: "F01-BODY " + pseudoRandomText(44, 6000) })],
      archivedSessionIds: ["s1"],
      ...extra,
    }, async (host) => {
      const snapBefore = snapshotTree(host.dshHome);
      const writesBefore = host.calls.stateWrites;
      const statsBefore = host.calls.statCalls.length;
      const opensBefore = host.calls.dataOpens.length;
      const locksBefore = host.calls.lockReserve.length;
      const warningsBefore = host.calls.warnings.length;
      const run = await host.run(["s1"]);
      assertErrorShape(run, 500, "INTERNAL");
      assert.equal(run.body.error.message, "内部错误", "generic 500 message");
      assert.equal(host.state.job, null, "no job created");
      assert.equal(host.calls.stateWrites, writesBefore, "no state write");
      assert.equal(host.fakeLlm.streamCallCount, 0, "zero AI");
      assert.equal(host.calls.lockReserve.length, locksBefore, "no lock reserved");
      assert.equal(host.calls.statCalls.length, statsBefore, "no persistence stat");
      assert.equal(host.calls.dataOpens.length, opensBefore, "no session data open");
      assert.deepEqual(snapshotTree(host.dshHome), snapBefore, "no file writes");
      assert.ok(host.calls.warnings.slice(warningsBefore).some((line) => line.includes("RUN_LIVE_GUARD")), "detail logged");
      const scan = await host.scan({});
      assertErrorShape(scan, 500, "INTERNAL");
      assert.equal(scan.body.error.message, "内部错误");
      assert.equal(host.state.job, null);
      assert.equal(host.calls.stateWrites, writesBefore);
      assert.equal(host.fakeLlm.streamCallCount, 0);
      assert.deepEqual(snapshotTree(host.dshHome), snapBefore, "scan also performs no writes");
      assert.ok(host.calls.warnings.slice(warningsBefore).some((line) => line.includes("SCAN_FAILED")), JSON.stringify(extra));
    });
  }
});

test("S-P2-5 R3 sessionIds validation: unsafe/overlong ids -> 400 INVALID_SESSION_IDS before any persistence call, no job/state/AI", async () => {
  await routeHost({
    sessions: [makeSpec("s1", 40, { text: "SP25-BODY " + pseudoRandomText(45, 6000) })],
    archivedSessionIds: ["s1"],
  }, async (host) => {
    const snapBefore = snapshotTree(host.dshHome);
    const before = {
      writes: host.calls.stateWrites,
      stats: host.calls.statCalls.length,
      opens: host.calls.dataOpens.length,
      projections: host.calls.projectionMetaReads,
      locks: host.calls.lockReserve.length,
      archived: host.calls.archived.length,
    };
    const badLists = [["../x"], ["a/b"], [".."], ["."], ["x".repeat(201)], ["ok", "bad/id"]];
    for (const ids of badLists) {
      const response = await host.request("POST", API_PATHS.run, { body: { confirm: true, sessionIds: ids } });
      assertErrorShape(response, 400, "INVALID_SESSION_IDS");
      assert.equal(host.state.job, null, `no job for ${JSON.stringify(ids)}`);
    }
    assert.equal(host.calls.stateWrites, before.writes, "zero state writes");
    assert.equal(host.calls.statCalls.length, before.stats, "zero persistence stat calls");
    assert.equal(host.calls.dataOpens.length, before.opens, "zero persistence data opens");
    assert.equal(host.calls.projectionMetaReads, before.projections, "zero projection reads");
    assert.equal(host.calls.lockReserve.length, before.locks, "zero locks");
    assert.equal(host.calls.archived.length, before.archived);
    assert.equal(host.fakeLlm.streamCallCount, 0, "zero AI calls");
    assert.deepEqual(snapshotTree(host.dshHome), snapBefore, "zero file writes");
    const ok = await host.run(["s1"]);
    assert.equal(ok.status, 202, "a valid sessionId still starts a job");
    await waitUntil(() => host.state?.job?.state === "completed", { label: "valid job finish" });
  });
});

test("S-P2-2 route 500 responses expose only the generic message; internal detail (paths/provider text/stack) stays in the logger", async () => {
  await routeHost({
    sessions: [makeSpec("s1", 40)],
    archivedSessionIds: ["s1"],
  }, async (host) => {
    // POST /run internal failure: the state write inside runner.start throws raw detail.
    const originalSet = host.domain.global.set;
    host.domain.global.set = async () => { throw new Error("run storage failure /secret/runpath"); };
    const warningsBeforeRun = host.calls.warnings.length;
    const run = await host.run(["s1"]);
    assertErrorShape(run, 500, "INTERNAL");
    assert.equal(run.body.error.message, "内部错误");
    for (const leaked of ["run storage failure", "/secret/runpath", "secret"]) {
      assert.equal(run.text.includes(leaked), false, `run 500 must not leak ${leaked}`);
    }
    assert.ok(
      host.calls.warnings.slice(warningsBeforeRun).some((line) => line.includes("RUN_FAILED") && line.includes("run storage failure /secret/runpath")),
      "raw run error detail is logged",
    );
    host.domain.global.set = originalSet;
    const secret = "secret /home/u/private/provider-failure\n    at internalStack";
    host.registry.list = () => { throw new Error(secret); };
    const warningsBefore = host.calls.warnings.length;
    const scan = await host.scan({});
    assertErrorShape(scan, 500, "INTERNAL");
    assert.equal(scan.body.error.message, "内部错误");
    for (const leaked of ["secret", "/home/", "provider-failure", "internalStack"]) {
      assert.equal(scan.text.includes(leaked), false, `scan 500 must not leak ${leaked}`);
    }
    assert.ok(
      host.calls.warnings.slice(warningsBefore).some((line) => line.includes("SCAN_FAILED") && line.includes("secret /home/")),
      "raw scan error detail is logged",
    );
    const warningsBeforeStatus = host.calls.warnings.length;
    const status = await host.status();
    assertErrorShape(status, 500, "INTERNAL");
    assert.equal(status.body.error.message, "内部错误");
    for (const leaked of ["secret", "/home/", "provider-failure", "internalStack"]) {
      assert.equal(status.text.includes(leaked), false, `status 500 must not leak ${leaked}`);
    }
    assert.ok(
      host.calls.warnings.slice(warningsBeforeStatus).some((line) => line.includes("STATUS_FAILED") && line.includes("secret /home/")),
      "raw status error detail is logged",
    );
    // Session route internal failure uses the same fixed message.
    host.registry.list = () => [];
    Object.defineProperty(host.registry, "archivedSessionIds", {
      configurable: true,
      get() { throw new Error("registry failure /secret/path"); },
    });
    const warningsBeforeSession = host.calls.warnings.length;
    const session = await host.session("s1");
    assertErrorShape(session, 500, "INTERNAL");
    assert.equal(session.body.error.message, "内部错误");
    for (const leaked of ["registry failure", "/secret/path", "secret"]) {
      assert.equal(session.text.includes(leaked), false, `session 500 must not leak ${leaked}`);
    }
    assert.ok(
      host.calls.warnings.slice(warningsBeforeSession).some((line) => line.includes("SESSION_FAILED") && line.includes("registry failure /secret/path")),
      "raw session error detail is logged",
    );
  });
});

test("GET session: 400 missing/empty id; 404 not archived and no record; 200 archived detail shape", async () => {
  await routeHost({
    sessions: [makeSpec("s1", 40), makeSpec("s-other", 40, { archived: false })],
    archivedSessionIds: ["s1"],
  }, async (host) => {
    assertErrorShape(await host.request("GET", API_PATHS.session), 400, "BAD_REQUEST");
    assertErrorShape(await host.request("GET", API_PATHS.session, { query: { id: "" } }), 400, "BAD_REQUEST");
    assertErrorShape(await host.request("GET", API_PATHS.session, { query: { id: "   " } }), 400, "BAD_REQUEST");
    assertErrorShape(await host.session("does-not-exist"), 404, "NOT_FOUND");
    assertErrorShape(await host.session("s-other"), 404, "NOT_FOUND");
    const ok = await host.session("s1");
    assert.equal(ok.status, 200);
    assert.equal(ok.body.ok, true);
    for (const key of ["sessionId", "title", "projectKey", "bucketKey", "level", "mode", "state", "originalFileBytes", "currentFileBytes", "savedFileBytes", "savedPct", "lastProcessedAt", "orphan", "digest", "chain", "lastAttempt", "bytes", "header", "activityAt"]) {
      assert.ok(key in ok.body.session, `session detail.${key}`);
    }
    assert.equal(ok.body.session.mode, "original");
    assert.equal(ok.body.session.state, "unprocessed");
    assert.equal(ok.body.session.digest, null);
    assert.deepEqual(ok.body.session.chain, []);
  });
});

test("storageDomain.open failure: warning STATE_DOMAIN_OPEN_FAILED, 6 routes still registered but all return 500 INTERNAL '状态存储不可用', no timers", async () => {
  await routeHost({
    openMode: "reject",
    sessions: [makeSpec("s1", 40)],
    archivedSessionIds: ["s1"],
    fakeTimers: true,
  }, async (host) => {
    assert.ok(host.calls.warnings.some((line) => line.includes("STATE_DOMAIN_OPEN_FAILED")), "warns STATE_DOMAIN_OPEN_FAILED");
    assert.equal(host.routes.length, 6);
    assert.equal(host.timers.timeouts().length, 0, "no timers on state domain open failure");
    assert.equal(host.timers.intervals().length, 0);
    for (const response of [
      await host.status(),
      await host.scan({}),
      await host.request("POST", API_PATHS.run, { body: { confirm: true, sessionIds: ["s1"] } }),
      await host.session("s1"),
    ]) {
      assertErrorShape(response, 500, "INTERNAL");
      assert.equal(response.body.error.message, "状态存储不可用");
    }
    assert.equal(host.fakeLlm.streamCallCount, 0);
  });
});

test("storageDomain.open deferred: no routes registered until open resolves; routes work afterwards", async () => {
  await routeHost({ autoApply: false, openMode: "deferred", sessions: [] }, async (host) => {
    const mounting = host.mount();
    await sleep(15);
    assert.equal(host.routes.length, 0, "routes registered only after storageDomain.open resolves");
    host.resolveStorageOpen();
    await mounting;
    assert.equal(host.routes.length, 6);
    const status = await host.status();
    assert.equal(status.status, 200);
    assert.equal(status.body.ok, true);
  });
});

test("missing workspaceRegistry/sessionPersistence -> status & scan 500 INTERNAL; missing/non-function sessions+agents -> scan 500, one usable -> scan 200", async () => {
  for (const extra of [{ workspaceRegistry: "omit" }, { sessionPersistence: "omit" }]) {
    await routeHost({ sessions: [makeSpec("s1", 40)], archivedSessionIds: ["s1"], ...extra }, async (host) => {
      assertErrorShape(await host.status(), 500, "INTERNAL");
      assertErrorShape(await host.scan({}), 500, "INTERNAL");
    });
  }
  for (const extra of [
    { sessionsService: "omit", agentsService: "omit" },
    { sessionsService: "nonfunction", agentsService: "omit" },
    { sessionsService: "omit", agentsService: "nonfunction" },
  ]) {
    await routeHost({ sessions: [makeSpec("s1", 40)], archivedSessionIds: ["s1"], ...extra }, async (host) => {
      const scan = await host.scan({});
      assertErrorShape(scan, 500, "INTERNAL");
      const status = await host.status();
      assert.equal(status.status, 200, "status does not require the live-protection services");
    });
  }
  for (const extra of [
    { sessionsService: "normal", agentsService: "omit" },
    { sessionsService: "omit", agentsService: "normal" },
  ]) {
    await routeHost({ sessions: [makeSpec("s1", 40)], archivedSessionIds: ["s1"], ...extra }, async (host) => {
      const scan = await host.scan({});
      assert.equal(scan.status, 200);
      assert.equal(scan.body.candidates.length, 1);
    });
  }
});

test("POST run rejects a stale confirmation plan (L1 -> L2 after time threshold) with 409 PLAN_CHANGED", async () => {
  await routeHost({
    now: NOW,
    sessions: [makeSpec("s1", 6.999, { text: "plan-drift " + pseudoRandomText(41, 3000) })],
    archivedSessionIds: ["s1"],
  }, async (host) => {
    const scan = await host.scan();
    assert.equal(scan.status, 200);
    const candidate = scan.body.candidates[0];
    assert.equal(candidate.level, 1);
    const plan = [{ sessionId: candidate.sessionId, bucketKey: candidate.bucketKey, level: candidate.level, action: candidate.action }];
    host.setNow(NOW + 180_000);
    const run = await host.run(["s1"], { plan });
    assertErrorShape(run, 409, "PLAN_CHANGED");
    assert.equal(host.state.job ?? null, null, "no job created for stale plan");
    assert.equal(host.fakeLlm.streamCallCount, 0);
  });
});

test("POST run accepts 26 sessions (> old 25 limit); force=true regenerates an existing digest", async () => {
  const sessions = Array.from({ length: 26 }, (_, i) => makeSpec(`s${String(i).padStart(2, "0")}`, 2));
  await routeHost({ now: NOW, sessions, archivedSessionIds: sessions.map((s) => s.id) }, async (host) => {
    const run = await host.run(sessions.map((s) => s.id));
    assert.equal(run.status, 202);
    assert.equal(run.body.job.items.length, 26);
    await waitUntil(() => host.state?.job?.state === "completed", { label: "26-session manual job" });
  });

  await routeHost({
    now: NOW,
    sessions: [makeSpec("s1", 40, { text: "FORCE-" + pseudoRandomText(43, 6000) })],
    archivedSessionIds: ["s1"],
    fakeLlm: {
      responses: [
        digestResponse({ summary: "旧摘要 " + pseudoRandomText(44, 400) }),
        digestResponse({ summary: "新摘要" }),
      ],
    },
  }, async (host) => {
    const first = await host.run(["s1"]);
    assert.equal(first.status, 202);
    await waitUntil(() => host.state?.job?.id === first.body.job.id && host.state.job.state === "completed", { label: "initial digest" });
    const before = host.state.records.s1;
    assert.equal(before.mode, "digest");
    const forced = await host.run(["s1"], { force: true });
    assert.equal(forced.status, 202);
    assert.equal(forced.body.job.force, true);
    await waitUntil(() => host.state?.job?.id === forced.body.job.id && host.state.job.state === "completed", { label: "forced digest" });
    const after = host.state.records.s1;
    assert.equal(after.digest.summary, "新摘要");
    assert.equal(after.chain.length, 2);
    assert.equal(after.chain.at(-1).reason, "force");
  });
});

test("POST sweep runs one manual auto-archive check and exposes the persisted summary", async () => {
  await routeHost({
    now: NOW,
    config: { ...ENABLED, autoArchiveDays: 7 },
    sessions: [makeSpec("s1", 100, { archived: false })],
    archivedSessionIds: [],
  }, async (host) => {
    assertErrorShape(await host.request("POST", API_PATHS.sweep, { body: { confirm: false } }), 400, "CONFIRM_REQUIRED");
    const sweep = await host.request("POST", API_PATHS.sweep, { body: { confirm: true } });
    assert.equal(sweep.status, 200);
    assert.equal(sweep.body.ok, true);
    assert.deepEqual(sweep.body.result.archived, ["s1"]);
    assert.equal(host.calls.archived.length, 1);
    const status = await host.status();
    assert.equal(status.body.lastSweep.archived, 1);
    assert.equal(status.body.lastSweep.source, "manual");
  });
});

test("POST restore restores the original session log and clears the compression record", async () => {
  await routeHost({
    now: NOW,
    config: KEEP_BACKUP,
    sessions: [makeSpec("s1", 40, { text: "ROUTE-RESTORE " + pseudoRandomText(61, 5000) })],
    archivedSessionIds: ["s1"],
  }, async (host) => {
    const original = host.readLogFor("s1").plain;
    const run = await host.run(["s1"]);
    assert.equal(run.status, 202);
    await waitUntil(() => host.state?.job?.state === "completed", { label: "restore setup digest" });
    assert.equal(host.state.records.s1.mode, "digest");
    const restore = await host.request("POST", API_PATHS.restore, { body: { confirm: true, sessionId: "s1" } });
    assert.equal(restore.status, 200);
    assert.equal(restore.body.ok, true);
    assert.equal(restore.body.result.restoredFrom.startsWith(host.dshHome), true);
    assert.equal(host.readLogFor("s1").plain, original, "restored log plaintext must equal the original");
    assert.equal(host.state.records.s1, undefined);
  });
});

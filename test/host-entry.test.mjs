// test/host-entry.test.mjs — lib/index.js import smoke without a DSH runtime;
// fake ctx apply registers state domain open, 4 routes, 60s/3600s timers, the
// workspace/session-unarchiving listener and effect disposers; open failure
// degrades to warning + routes 500 (no timers/listeners).
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { createFakeTimers, sleep } from "./helpers/fake-host.mjs";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const libIndex = await import("../lib/index.js");
const { INITIAL_STATE } = await import("../lib/contracts.js");

function makeFakeCtx({ openMode = "resolve" } = {}) {
  const calls = {
    open: [], routes: [], effects: [], listeners: [], warnings: [],
    stateWrites: 0, closes: 0, routeDisposers: [],
  };
  let current = structuredClone(INITIAL_STATE);
  const storageDomain = {
    async open(spec) {
      calls.open.push({
        name: spec.name,
        version: spec.version,
        hasTables: spec.tables !== undefined,
        hasSchemaParse: typeof spec.global?.schema?.parse === "function",
        hasInitial: spec.global?.initial !== undefined,
      });
      if (openMode === "reject") throw Object.assign(new Error("invalid-record"), { code: "invalid-record" });
      return {
        global: {
          get() { return current; },
          async set(next) { calls.stateWrites += 1; current = structuredClone(next); },
        },
        async close() { calls.closes += 1; },
        table() { throw new Error("archive_compression_v1 has no tables"); },
      };
    },
  };
  const connection = {
    fetch: {
      register(route) {
        calls.routes.push({ path: route.path, methods: [...route.methods], requestBody: route.requestBody, hasFetch: typeof route.fetch === "function" });
        return () => { calls.routeDisposers.push(route.path); };
      },
    },
  };
  const services = { storageDomain, connection };
  const disposers = [];
  const ctx = {
    effect(fn, label) {
      calls.effects.push(label);
      const disposer = fn();
      if (typeof disposer === "function") disposers.push(disposer);
      return async () => { if (typeof disposer === "function") await disposer(); };
    },
    get(name) { return services[name]; },
    on(event, handler) { calls.listeners.push({ event, handler }); return () => {}; },
    logger: { warn: (...args) => calls.warnings.push(args.map(String).join(" ")), info() {}, debug() {}, error() {} },
  };
  return { ctx, calls, disposers, get state() { return current; } };
}

async function withFakeTimers(fn) {
  const timers = createFakeTimers();
  try {
    return await fn(timers);
  } finally {
    timers.restore();
  }
}

test("lib/index.js: named exports name/Config/inject/apply (no default) and imports no DSH client runtime at top level", () => {
  assert.equal(libIndex.name, "archive-compression");
  assert.deepEqual([...libIndex.inject], ["storageDomain", "connection"]);
  assert.equal(typeof libIndex.apply, "function");
  // Cordis unwrapExports uses `default` when present and then loses inject/Config/name.
  assert.equal("default" in libIndex, false, "plugin entry must not export default");
  assert.ok(libIndex.Config !== undefined);
  const source = readFileSync(join(ROOT, "lib/index.js"), "utf8");
  assert.ok(!source.includes("@deepseek-ai/cordis"));
  assert.ok(!source.includes("@deepseek-ai/dsh-client-"));
  // injecting 4 resolved defaults works (volatile fields resolve to { get() } wrappers)
  const raw = libIndex.Config({});
  const read = (value) => (value !== null && typeof value === "object" && typeof value.get === "function" ? value.get() : value);
  assert.equal(read(raw.autoArchiveDays), 0);
  assert.equal(read(raw.compressionEnabled), true);
  assert.equal(read(raw.autoCompress), false);
  assert.equal(read(raw.backupMode), "none");
});

test("apply(ctx) with fake ctx: opens state domain, registers 6 routes + timers + unarchiving listener; disposers clean up", async () => {
  await withFakeTimers(async (timers) => {
    const fake = makeFakeCtx();
    await libIndex.apply(fake.ctx, {});
    // state domain open
    assert.equal(fake.calls.open.length, 1);
    assert.deepEqual(fake.calls.open[0], {
      name: "archive_compression_v1", version: 1, hasTables: true, hasSchemaParse: true, hasInitial: true,
    });
    // 4 routes
    assert.deepEqual(fake.calls.routes.map((route) => `${route.methods.join(",")} ${route.path}`).sort(), [
      "GET /api/archive-compression/session",
      "GET /api/archive-compression/status",
      "POST /api/archive-compression/restore",
      "POST /api/archive-compression/run",
      "POST /api/archive-compression/scan",
      "POST /api/archive-compression/sweep",
    ]);
    assert.ok(fake.calls.routes.every((route) => route.requestBody === "buffered" && route.hasFetch));
    // timers: 60s startup timeout + 3600s interval
    assert.equal(timers.timeouts().length, 1);
    assert.equal(timers.timeouts()[0].ms, 60_000);
    assert.equal(timers.intervals().length, 1);
    assert.equal(timers.intervals()[0].ms, 3_600_000);
    // event listener
    assert.deepEqual(fake.calls.listeners.map((item) => item.event), ["workspace/session-unarchiving"]);
    assert.equal(typeof fake.calls.listeners[0].handler, "function");
    // effects include state domain, auto-archive timer and 6 route disposers
    assert.ok(fake.calls.effects.includes("archive-compression: state domain"));
    assert.ok(fake.calls.effects.includes("archive-compression: auto-archive timer"));
    assert.equal(fake.calls.effects.filter((label) => label.startsWith("archive-compression: route ")).length, 6);
    assert.deepEqual(fake.calls.warnings, []);
    // dispose every effect: timers cleared, domain closed, routes disposed
    for (const disposer of fake.disposers) disposer();
    await sleep(5);
    assert.equal(timers.timeouts().length, 0);
    assert.equal(timers.intervals().length, 0);
    assert.equal(fake.calls.closes, 1, "state domain closed via effect disposer");
    assert.equal(fake.calls.routeDisposers.length, 6, "route disposers called");
  });
});

test("apply(ctx): storageDomain.open failure -> warn STATE_DOMAIN_OPEN_FAILED, routes still registered, no timers/listeners", async () => {
  await withFakeTimers(async (timers) => {
    const fake = makeFakeCtx({ openMode: "reject" });
    await libIndex.apply(fake.ctx, {});
    assert.ok(fake.calls.warnings.some((line) => line.includes("STATE_DOMAIN_OPEN_FAILED")), `warnings: ${fake.calls.warnings.join(" | ")}`);
    assert.equal(fake.calls.routes.length, 6, "routes still registered");
    assert.equal(timers.timeouts().length, 0, "no startup timer");
    assert.equal(timers.intervals().length, 0, "no sweep interval");
    assert.equal(fake.calls.listeners.length, 0, "no unarchiving listener");
    assert.equal(fake.calls.closes, 0);
  });
});

test("apply(ctx) startup: a leftover running job is reconciled to failed/INTERRUPTED before timers run", async () => {
  await withFakeTimers(async () => {
    const fake = makeFakeCtx();
    // Seed a running job via INITIAL_STATE-shaped state by mutating after open: use a deferred
    // approach — craft the state inside storageDomain by re-opening through a new context.
    const body = {
      ...structuredClone(INITIAL_STATE),
      job: {
        id: "j1", trigger: "manual", state: "running", startedAt: 1, finishedAt: null,
        items: [{ sessionId: "s1", projectKey: "p", bucketKey: "2026-11", level: 3, action: "digest", state: "pending" }],
        totals: { total: 1, completed: 0, failed: 0, skipped: 0 },
      },
    };
    // Rebuild the fake ctx so its storageDomain starts from `body`.
    const calls = { open: [], routes: [], effects: [], listeners: [], warnings: [], stateWrites: 0, closes: 0, routeDisposers: [] };
    let current = structuredClone(body);
    const services = {
      storageDomain: {
        async open() {
          return {
            global: { get: () => current, async set(next) { calls.stateWrites += 1; current = structuredClone(next); } },
            async close() { calls.closes += 1; },
            table() { throw new Error("none"); },
          };
        },
      },
      connection: { fetch: { register() { return () => {}; } } },
    };
    const ctx = {
      effect(fn) { const d = fn(); return async () => { if (typeof d === "function") await d(); }; },
      get(name) { return services[name]; },
      on() { return () => {}; },
      logger: { warn: (...args) => calls.warnings.push(args.map(String).join(" ")) },
    };
    await libIndex.apply(ctx, {});
    assert.equal(current.job.state, "failed");
    assert.equal(current.job.items[0].state, "failed");
    assert.equal(current.job.items[0].error.code, "INTERRUPTED");
    assert.ok(calls.stateWrites >= 1);
    void fake;
  });
});

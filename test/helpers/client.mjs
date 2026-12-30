// Client test helpers: ModuleLoader stub to materialize lib/client.js without a
// browser, fake config form, fake fetchJson, and fake clock (design §8.6).
// No jsdom/happy-dom; no new dependencies (react + react-dom/server only).
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const require = createRequire(import.meta.url);

export const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "../..");
export const LIB_DIR = join(REPO_ROOT, "lib");

/**
 * Read lib/client.js, run it with a stubbed window.__ModuleLoader__, and call
 * the captured factory with a static require table
 * (react, react/jsx-runtime, react-dom/server). Any other require throws.
 */
export async function loadClientBundle(clientPath = join(LIB_DIR, "client.js")) {
  const source = readFileSync(clientPath, "utf8");
  const react = await import("react");
  const jsxRuntime = await import("react/jsx-runtime");
  const reactDomServer = await import("react-dom/server");
  const reactDom = require("react-dom");
  const requireMap = {
    react,
    "react/jsx-runtime": jsxRuntime,
    "react-dom": reactDom,
    "react-dom/server": reactDomServer,
  };
  let definition = null;
  const windowStub = {
    __ModuleLoader__: {
      load(def) {
        definition = def;
      },
    },
  };
  // The bundle is plain script code referencing only `window`.
  new Function("window", "globalThis", source)(windowStub, globalThis);
  if (!definition) throw new Error("lib/client.js did not call window.__ModuleLoader__.load(...)");
  const requested = [];
  const requireStub = (specifier) => {
    requested.push(specifier);
    if (Object.hasOwn(requireMap, specifier)) return requireMap[specifier];
    throw new Error(`unexpected client require("${specifier}") — client must not require DSH client runtime packages`);
  };
  const moduleStub = { exports: {} };
  const exports = definition.factory(requireStub, moduleStub, moduleStub.exports);
  return {
    definition,
    exports: exports ?? moduleStub.exports,
    source,
    requested,
    react,
    reactDomServer,
    jsxRuntime,
  };
}

/** Fake ConfigForm: getSnapshot()/set()/unset()/subscribe(). */
export function createFakeForm(initial = {}, opts = {}) {
  const value = { autoArchiveDays: 0, compressionEnabled: true, autoCompress: false, backupMode: "none", ...initial };
  const calls = [];
  const listeners = [];
  const state = { ...value };
  return {
    calls,
    state,
    getSnapshot() {
      return { status: "ready", ready: true, value: { ...state }, values: { ...state }, revision: calls.length };
    },
    async set(field, next) {
      calls.push({ op: "set", field, value: next });
      if (typeof opts.set === "function") {
        const result = await opts.set(field, next);
        if (result !== true) return result;
      }
      if (opts.failFields?.has(field)) return false;
      if (opts.throwFields?.has(field)) throw new Error(`form.set failed for ${field}`);
      state[field] = next;
      for (const listener of listeners) listener();
      return true;
    },
    async unset(field) {
      calls.push({ op: "unset", field });
      delete state[field];
      return true;
    },
    subscribe(listener) {
      listeners.push(listener);
      return () => {
        const index = listeners.indexOf(listener);
        if (index >= 0) listeners.splice(index, 1);
      };
    },
  };
}

/** Fake fetchJson injected into createArchivePageController / createFetchJson tests. */
export function createFakeFetchJson(defaultHandler) {
  const calls = [];
  let handler = defaultHandler ?? (async () => ({ ok: true }));
  const fetchJson = async (path, init) => {
    const record = { path, init, body: init?.body };
    calls.push(record);
    return handler(path, init, calls.length - 1);
  };
  return {
    fetchJson,
    calls,
    setHandler(next) {
      handler = next;
    },
    reset() {
      calls.length = 0;
    },
  };
}

/** Fake clock patching globalThis setTimeout/clearTimeout/setInterval/clearInterval. */
export function createFakeClock() {
  const real = {
    setTimeout: globalThis.setTimeout,
    clearTimeout: globalThis.clearTimeout,
    setInterval: globalThis.setInterval,
    clearInterval: globalThis.clearInterval,
  };
  if (globalThis.__dshRealSetTimeout === undefined) globalThis.__dshRealSetTimeout = real.setTimeout;
  const scheduled = [];
  let nextId = 1;
  const make = (kind, fn, ms) => {
    const entry = { id: nextId, kind, fn, ms: Number(ms) || 0, cleared: false, fired: 0 };
    nextId += 1;
    scheduled.push(entry);
    return entry.id;
  };
  globalThis.setTimeout = (fn, ms) => make("timeout", fn, ms);
  globalThis.setInterval = (fn, ms) => make("interval", fn, ms);
  globalThis.clearTimeout = (id) => {
    const entry = scheduled.find((item) => item.id === id || item === id);
    if (entry) entry.cleared = true;
  };
  globalThis.clearInterval = (id) => {
    const entry = scheduled.find((item) => item.id === id || item === id);
    if (entry) entry.cleared = true;
  };
  const clock = {
    scheduled,
    active: () => scheduled.filter((entry) => !entry.cleared),
    pendingTimeouts: () => scheduled.filter((entry) => entry.kind === "timeout" && !entry.cleared),
    intervals: () => scheduled.filter((entry) => entry.kind === "interval" && !entry.cleared),
    async tick(entry) {
      entry.fired += 1;
      const value = entry.fn();
      if (value && typeof value.then === "function") await value;
      await new Promise((r) => real.setTimeout(r, 0));
    },
    /** Fire the currently pending timeouts once each (in scheduling order). */
    async firePendingTimeouts() {
      for (const entry of clock.pendingTimeouts().slice()) {
        if (!entry.cleared) await clock.tick(entry);
      }
    },
    restore() {
      globalThis.setTimeout = real.setTimeout;
      globalThis.clearTimeout = real.clearTimeout;
      globalThis.setInterval = real.setInterval;
      globalThis.clearInterval = real.clearInterval;
    },
  };
  return clock;
}

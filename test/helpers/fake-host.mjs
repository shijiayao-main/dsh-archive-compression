// Test harness for dsh-archive-compression.
//
// Real Cordis `Context` + `ctx.provide(...)` fake services (precedent: reference
// repo test/host.test.mjs; preflight P23/P43). Provides:
//   - withIsolatedDshHome(fn, opts?) : save/set/restore process.env.DSH_HOME to
//     a mkdtemp sandbox and verify the REAL DSH_HOME plugin-writable paths did
//     not change (design §4.6 #10, §9.4; gate-3 P2-1 scoping).
//   - buildArchiveHost(options)      : mounts src/index.ts through a real Cordis
//     Context with fake storageDomain/connection/persistence/registry/llm and
//     returns route-call + counter + filesystem-snapshot helpers.
//   - zstd frame helpers (structural scanner mirroring the official JSONL
//     backend algorithm) used to synthesize real v4 session logs.
import { Context } from "@deepseek-ai/cordis";
import { createHash, randomUUID } from "node:crypto";
import {
  existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, relative, resolve } from "node:path";
import { constants as zlibConstants, zstdCompressSync, zstdDecompressSync } from "node:zlib";

export const DAY_MS = 86_400_000;
export const ZSTD_MAGIC = 0xfd2fb528;
export const ZSTD_OPTIONS = { params: { [zlibConstants.ZSTD_c_checksumFlag]: 1 } };

export function sha256Hex(value) {
  return createHash("sha256").update(value).digest("hex");
}

export function deepClone(value) {
  return value === undefined ? undefined : structuredClone(value);
}

export function sleep(ms) {
  return new Promise((resolveSleep) => {
    const real = globalThis.__dshRealSetTimeout ?? setTimeout;
    real(resolveSleep, ms);
  });
}

export async function waitUntil(predicate, { timeout = 1500, interval = 5, label = "condition" } = {}) {
  const realSetTimeout = globalThis.__dshRealSetTimeout ?? setTimeout;
  // performance.now() is monotonic and unaffected by the fake Date.now pinning
  // used by buildArchiveHost / withFixedNow.
  const started = performance.now();
  for (;;) {
    const value = await predicate();
    if (value) return value;
    if (performance.now() - started > timeout) throw new Error(`waitUntil timeout waiting for ${label}`);
    await new Promise((r) => realSetTimeout(r, interval));
  }
}

// ---------------------------------------------------------------------------
// zstd frames (structural scan mirrors dsh-session-persistence-jsonl/src/zstd.ts)
// ---------------------------------------------------------------------------

export function scanZstdFrames(buffer, maxFrames = Number.POSITIVE_INFINITY) {
  const frames = [];
  let offset = 0;
  while (offset < buffer.length && frames.length < maxFrames) {
    const start = offset;
    if (buffer.length - offset < 4) return { frames, tornStart: start };
    if (buffer.readUInt32LE(offset) !== ZSTD_MAGIC) throw new Error(`invalid zstd magic at ${offset}`);
    offset += 4;
    const descriptor = buffer.readUInt8(offset);
    offset += 1;
    const contentSizeFlag = descriptor >>> 6;
    const singleSegment = (descriptor & 0x20) !== 0;
    const checksum = (descriptor & 0x04) !== 0;
    const dictionaryFlag = descriptor & 0x03;
    const dictionaryBytes = dictionaryFlag === 3 ? 4 : dictionaryFlag;
    const contentSizeBytes = contentSizeFlag === 0 ? (singleSegment ? 1 : 0) : 1 << contentSizeFlag;
    offset += (singleSegment ? 0 : 1) + dictionaryBytes + contentSizeBytes;
    for (;;) {
      if (offset + 3 > buffer.length) return { frames, tornStart: start };
      const blockHeader = buffer.readUIntLE(offset, 3);
      offset += 3;
      const lastBlock = (blockHeader & 1) !== 0;
      const blockType = (blockHeader >>> 1) & 0x03;
      const payloadBytes = blockType === 0x01 ? 1 : blockHeader >>> 3;
      offset += payloadBytes;
      if (lastBlock) break;
    }
    if (checksum) offset += 4;
    if (offset > buffer.length) return { frames, tornStart: start };
    frames.push({ start, end: offset, checksum });
  }
  return { frames };
}

export function decodeZstdFrames(buffer) {
  const scan = scanZstdFrames(buffer);
  if (scan.tornStart !== undefined) throw new Error(`torn zstd frame at ${scan.tornStart}`);
  const plain = Buffer.concat(
    scan.frames.map((frame) => zstdDecompressSync(buffer.subarray(frame.start, frame.end))),
  );
  return { frames: scan.frames, plain };
}

export function encodeZstdFrames(plainBuffers) {
  return Buffer.concat(plainBuffers.map((part) => zstdCompressSync(part, ZSTD_OPTIONS)));
}

/** Build a v4 session log: frame 0 = exactly the header line, frame 1 = event lines. */
export function encodeSessionLog(header, events) {
  const headerLine = Buffer.from(`${JSON.stringify(header)}\n`, "utf8");
  const body = events.length > 0
    ? Buffer.from(`${events.map((event) => JSON.stringify(event)).join("\n")}\n`, "utf8")
    : Buffer.alloc(0);
  const parts = [zstdCompressSync(headerLine, ZSTD_OPTIONS)];
  if (body.length > 0) parts.push(zstdCompressSync(body, ZSTD_OPTIONS));
  return Buffer.concat(parts);
}

export function decodeSessionLog(buffer) {
  const { frames, plain } = decodeZstdFrames(buffer);
  const text = plain.toString("utf8");
  const nl = text.indexOf("\n");
  const headerLine = nl === -1 ? text : text.slice(0, nl);
  const header = JSON.parse(headerLine);
  const rest = nl === -1 ? "" : text.slice(nl + 1);
  const events = rest.split("\n").filter((line) => line.length > 0).map((line) => JSON.parse(line));
  return { header, headerLine, events, plain: text, plainBytes: plain, frames };
}

// ---------------------------------------------------------------------------
// DSH_HOME isolation + real-home fingerprint
// ---------------------------------------------------------------------------

function fingerprintTree(target) {
  if (!existsSync(target)) return [];
  const out = [];
  const walk = (current) => {
    const stat = statSync(current);
    if (stat.isDirectory()) {
      out.push({ path: relative(target, current) || ".", type: "dir" });
      for (const entry of readdirSync(current, { withFileTypes: true })) {
        walk(join(current, entry.name));
      }
    } else {
      out.push({
        path: relative(target, current),
        type: "file",
        size: stat.size,
        mtimeMs: stat.mtimeMs,
        sha256: sha256Hex(readFileSync(current)),
      });
    }
  };
  walk(target);
  out.sort((a, b) => a.path.localeCompare(b.path));
  return out;
}

/**
 * Read-only fingerprint of the plugin-writable paths inside a real DSH_HOME:
 *   <home>/storages/archive_compression_v1.json and <home>/archive-compression/**
 * Active session dirs (sessions/**) are intentionally excluded (gate-3 P2-1)
 * so the live DSH host writing its own sessions never produces a false alarm.
 */
export function realPluginWritableFingerprint(realHome = process.env.DSH_HOME) {
  const home = typeof realHome === "string" && realHome.trim() !== "" ? resolve(realHome) : null;
  if (home === null) return { configured: false, home: null, entries: [] };
  const entries = [];
  const stateFile = join(home, "storages", "archive_compression_v1.json");
  if (existsSync(stateFile)) {
    const stat = statSync(stateFile);
    entries.push({ path: "storages/archive_compression_v1.json", type: "file", size: stat.size, mtimeMs: stat.mtimeMs, sha256: sha256Hex(readFileSync(stateFile)) });
  }
  entries.push(...fingerprintTree(join(home, "archive-compression")));
  entries.sort((a, b) => a.path.localeCompare(b.path));
  return { configured: true, home, entries };
}

/**
 * Save process.env.DSH_HOME, point it at <mkdtemp>/dsh-home (or unset with
 * {unset:true} for the §4.6 #10 ① fallback case), run fn, restore, and assert
 * the real DSH_HOME plugin-writable paths were unchanged.
 */
export async function withIsolatedDshHome(fn, opts = {}) {
  const original = process.env.DSH_HOME;
  const realHome = typeof original === "string" && original.trim() !== "" ? resolve(original) : null;
  const root = mkdtempSync(join(tmpdir(), "dsh-ac-home-"));
  const dshHome = join(root, "dsh-home");
  mkdirSync(join(dshHome, "sessions"), { recursive: true });
  mkdirSync(join(dshHome, "storages"), { recursive: true });
  const before = realPluginWritableFingerprint(realHome);
  if (opts.unset === true) delete process.env.DSH_HOME;
  else process.env.DSH_HOME = dshHome;
  let result;
  let failure = null;
  try {
    result = await fn({ root, dshHome, realHome, before });
  } catch (error) {
    failure = error;
  }
  const after = realPluginWritableFingerprint(realHome);
  if (original === undefined) delete process.env.DSH_HOME;
  else process.env.DSH_HOME = original;
  const unchanged = JSON.stringify(before.entries) === JSON.stringify(after.entries);
  try {
    rmSync(root, { recursive: true, force: true });
  } catch {
    /* best effort */
  }
  if (!unchanged) {
    throw new Error(
      `withIsolatedDshHome: real DSH_HOME plugin-writable paths changed during test: ${JSON.stringify({ before: before.entries, after: after.entries }, null, 2)}`,
    );
  }
  if (failure !== null) throw failure;
  return result;
}

/** Run fn with Date.now() pinned to a fixed epoch ms. */
export async function withFixedNow(now, fn) {
  const realNow = Date.now;
  Date.now = () => now;
  try {
    return await fn();
  } finally {
    Date.now = realNow;
  }
}

// ---------------------------------------------------------------------------
// Fake timers (for auto-archive / host-entry timer tests)
// ---------------------------------------------------------------------------

export function createFakeTimers() {
  const real = {
    setTimeout: globalThis.setTimeout,
    setInterval: globalThis.setInterval,
    clearTimeout: globalThis.clearTimeout,
    clearInterval: globalThis.clearInterval,
  };
  if (globalThis.__dshRealSetTimeout === undefined) globalThis.__dshRealSetTimeout = real.setTimeout;
  const scheduled = [];
  let nextId = 1;
  const make = (kind, fn, ms) => {
    const entry = {
      id: nextId, kind, fn, ms: Number(ms) || 0, cleared: false, fired: 0,
      unref() { return entry; },
      ref() { return entry; },
    };
    nextId += 1;
    scheduled.push(entry);
    return entry;
  };
  globalThis.setTimeout = (fn, ms) => make("timeout", fn, ms);
  globalThis.setInterval = (fn, ms) => make("interval", fn, ms);
  globalThis.clearTimeout = (id) => {
    const entry = scheduled.find((item) => item === id || item.id === id);
    if (entry) entry.cleared = true;
  };
  globalThis.clearInterval = (id) => {
    const entry = scheduled.find((item) => item === id || item.id === id);
    if (entry) entry.cleared = true;
  };
  const timers = {
    scheduled,
    timeouts: () => scheduled.filter((entry) => entry.kind === "timeout" && !entry.cleared),
    intervals: () => scheduled.filter((entry) => entry.kind === "interval" && !entry.cleared),
    async fire(entry) {
      entry.fired += 1;
      const value = entry.fn();
      if (value && typeof value.then === "function") await value;
      await sleep(0);
    },
    async fireStartupTimeouts() {
      for (const entry of scheduled.filter((item) => item.kind === "timeout" && !item.cleared && !item.fired)) {
        await timers.fire(entry);
      }
    },
    restore() {
      globalThis.setTimeout = real.setTimeout;
      globalThis.setInterval = real.setInterval;
      globalThis.clearTimeout = real.clearTimeout;
      globalThis.clearInterval = real.clearInterval;
    },
  };
  return timers;
}

// ---------------------------------------------------------------------------
// Filesystem snapshot helpers (zero-write assertions)
// ---------------------------------------------------------------------------

export function snapshotTree(root) {
  if (!existsSync(root)) return [];
  const out = [];
  const walk = (current) => {
    for (const entry of readdirSync(current, { withFileTypes: true })) {
      const full = join(current, entry.name);
      if (entry.isDirectory()) {
        out.push({ path: relative(root, full), type: "dir" });
        walk(full);
      } else {
        const stat = statSync(full);
        out.push({
          path: relative(root, full),
          type: "file",
          size: stat.size,
          mtimeMs: stat.mtimeMs,
          sha256: sha256Hex(readFileSync(full)),
        });
      }
    }
  };
  walk(root);
  out.sort((a, b) => a.path.localeCompare(b.path));
  return out;
}

export function diffSnapshots(before, after) {
  const key = (entry) => `${entry.type}:${entry.path}:${entry.size ?? ""}:${entry.sha256 ?? ""}`;
  const beforeKeys = new Set(before.map(key));
  const afterKeys = new Set(after.map(key));
  return {
    added: after.filter((entry) => !beforeKeys.has(key(entry))),
    removed: before.filter((entry) => !afterKeys.has(key(entry))),
    changed: after.filter((entry) => {
      const prior = before.find((item) => item.path === entry.path && item.type === entry.type);
      return prior !== undefined && key(prior) !== key(entry);
    }),
  };
}

// ---------------------------------------------------------------------------
// Source module import helpers
// ---------------------------------------------------------------------------

export async function importSrc(name) {
  return import(`../../src/${name}.ts`);
}

export function pickExport(mod, names, label) {
  for (const name of names) {
    if (mod[name] !== undefined) return mod[name];
  }
  throw new Error(`${label}: none of exports [${names.join(", ")}] found. Module exports: ${Object.keys(mod).join(", ")}`);
}

// ---------------------------------------------------------------------------
// Synthetic session specs
// ---------------------------------------------------------------------------

function toMs(value) {
  if (typeof value === "number") return value;
  if (value instanceof Date) return value.getTime();
  return Date.parse(value);
}

export function slugFromCwd(cwd) {
  return `--${String(cwd).replace(/[^A-Za-z0-9]+/g, "-").replace(/^-+|-+$/g, "")}--`;
}

function defaultEvents(spec, createdAt, lastPromptAt) {
  const text = spec.text ?? `hello from ${spec.id}`;
  const events = [
    {
      type: "user/message",
      seq: 0,
      time: lastPromptAt,
      surfaceOp: "append",
      data: {
        content: [{ type: "text", text }],
        source: { kind: "user" },
        role: "user",
        id: randomUUID(),
      },
    },
  ];
  let seq = 1;
  if (spec.title !== undefined) {
    events.push({
      type: "session/title",
      seq: seq++,
      time: lastPromptAt,
      data: { title: spec.title, messageSeqs: [], source: { kind: "user" } },
    });
  }
  if (spec.withAssistant !== false) {
    events.push({
      type: "assistant/message",
      seq: seq++,
      time: lastPromptAt,
      data: {
        content: [{ type: "text", text: `assistant reply for ${spec.id}` }],
        role: "assistant",
        id: randomUUID(),
      },
    });
  }
  return events;
}

export function normalizeSessionSpec(spec) {
  const id = spec.id;
  const createdAt = toMs(spec.createdAt ?? "2026-12-01T00:00:00.000Z");
  const lastPromptAt = toMs(spec.lastPromptAt ?? createdAt);
  const cwd = spec.cwd ?? `/tmp/projects/${spec.workspaceId ?? spec.projectSlug ?? "default"}`;
  const header = {
    type: "session",
    version: spec.version ?? 4,
    id,
    createdAt,
    cwd,
    isSeeded: spec.isSeeded ?? false,
    delegationDepth: spec.delegationDepth ?? 0,
    agentPreset: "standard",
    ...(spec.origin !== undefined ? { origin: spec.origin } : {}),
    ...(spec.header ?? {}),
  };
  const events = spec.events ?? defaultEvents(spec, createdAt, lastPromptAt);
  return { ...spec, id, createdAt, lastPromptAt, cwd, header, events };
}

function deriveWorkspaces(specs) {
  const byId = new Map();
  for (const spec of specs.values()) {
    if (!spec.workspaceId) continue;
    if (!byId.has(spec.workspaceId)) {
      byId.set(spec.workspaceId, {
        id: spec.workspaceId,
        title: spec.workspaceTitle ?? spec.workspaceId,
        sessionIds: [],
      });
    }
    byId.get(spec.workspaceId).sessionIds.push(spec.id);
  }
  return [...byId.values()];
}

// ---------------------------------------------------------------------------
// buildArchiveHost
// ---------------------------------------------------------------------------

export async function buildArchiveHost(options = {}) {
  const ownsRoot = options.root === undefined;
  const root = options.root ?? mkdtempSync(join(tmpdir(), "dsh-ac-host-"));
  const dshHome = options.dshHome ?? join(root, "dsh-home");
  mkdirSync(join(dshHome, "sessions"), { recursive: true });
  mkdirSync(join(dshHome, "storages"), { recursive: true });
  const savedEnv = process.env.DSH_HOME;
  process.env.DSH_HOME = dshHome;

  const calls = {
    llmStreams: 0,
    stateWrites: 0,
    lockReserve: [],
    lockRelease: [],
    lockDelete: [],
    archived: [],
    unarchived: [],
    cacheDeletes: [],
    cacheWrites: [],
    dataOpens: [],
    openCalls: [],
    statCalls: [],
    projectionMetaReads: 0,
    warnings: [],
  };
  const ctx = new Context();
  try {
    ctx.logger.exporter({
      export(message) {
        if (message.type === "warn" || message.type === "error") {
          calls.warnings.push(message.args.map((arg) => (typeof arg === "string" ? arg : String(arg))).join(" "));
        }
      },
    });
  } catch {
    /* exporter is best-effort */
  }

  // ---- session store -------------------------------------------------------
  const specs = new Map();
  const paths = new Map();
  for (const raw of options.sessions ?? []) {
    const spec = normalizeSessionSpec(raw);
    specs.set(spec.id, spec);
    const slug = spec.projectSlug ?? slugFromCwd(spec.cwd);
    const dir = join(dshHome, "sessions", slug, spec.id);
    mkdirSync(dir, { recursive: true });
    const filePath = join(dir, "session.v4.jsonl.zstd");
    paths.set(spec.id, filePath);
    spec.path = filePath;
    spec.projectSlug = slug;
    if (spec.missingLog !== true) {
      writeFileSync(filePath, spec.bytes ?? encodeSessionLog(spec.header, spec.events));
    }
  }

  function readLog(id) {
    const filePath = paths.get(id);
    if (!filePath || !existsSync(filePath)) return null;
    const bytes = readFileSync(filePath);
    const decoded = decodeSessionLog(bytes);
    return { bytes, path: filePath, ...decoded };
  }

  function metaFor(id) {
    const spec = specs.get(id);
    if (!spec) return undefined;
    if (spec.meta === null) return undefined;
    if (spec.meta && typeof spec.meta === "object") return spec.meta;
    let events = spec.events;
    try {
      const log = readLog(id);
      if (log) events = log.events;
    } catch {
      /* fall back to spec events */
    }
    let lastPromptAt = undefined;
    for (const event of events) {
      if (event.type === "user/message" && event.data?.source?.kind === "user" && Number.isFinite(event.time)) {
        lastPromptAt = event.time;
      }
    }
    if (spec.metaLastPromptAt !== undefined) lastPromptAt = spec.metaLastPromptAt;
    if (lastPromptAt === undefined) lastPromptAt = spec.lastPromptAt;
    return { blank: spec.blank === true, lastPromptAt };
  }

  // ---- sessionPersistence --------------------------------------------------
  const locks = new Set(options.preLocked ?? []);
  const persistenceCalls = { stat: calls.statCalls, opens: [] };
  const persistence = {
    async stat(id) {
      calls.statCalls.push(id);
      const spec = specs.get(id);
      if (!spec || spec.missingLog === true) return undefined;
      const filePath = paths.get(id);
      if (!existsSync(filePath)) return undefined;
      let sizeBytes = statSync(filePath).size;
      let header = spec.header;
      try {
        const log = readLog(id);
        if (!log) return undefined;
        header = log.header;
        sizeBytes = log.bytes.length;
      } catch {
        /* leave header/size from spec (corrupt log -> host must fail-closed) */
      }
      return {
        id,
        header,
        sizeBytes,
        formatStatus: spec.formatStatus ?? "current",
        location: { kind: "jsonl", path: filePath },
      };
    },
    async list() {
      const out = [];
      for (const id of specs.keys()) {
        const snapshot = await persistence.stat(id);
        if (snapshot) out.push(snapshot);
      }
      return out;
    },
    async open(id, access) {
      persistenceCalls.opens.push({ id, access });
      const filePath = paths.get(id);
      if (!filePath || !existsSync(filePath)) {
        const error = new Error(`session not found: ${id}`);
        error.name = "SessionPersistenceNotFoundError";
        throw error;
      }
      const log = readLog(id);
      return {
        id,
        header: log.header,
        inheritedEventCount: 0,
        async read(from = 0) {
          return { eventState: { nextSeq: log.events.length }, events: log.events.slice(from) };
        },
        async close() {},
      };
    },
    async reserveDeletion(id) {
      calls.lockReserve.push({ id, argCount: arguments.length });
      if (locks.has(id)) {
        const error = new Error(`session already owned: ${id}`);
        error.name = "SessionAlreadyOwnedError";
        throw error;
      }
      locks.add(id);
      return {
        async release() {
          locks.delete(id);
          calls.lockRelease.push(id);
        },
        async delete() {
          calls.lockDelete.push(id);
          throw new Error("reservation.delete() must never be called");
        },
        async [Symbol.asyncDispose]() {
          locks.delete(id);
          calls.lockRelease.push(id);
        },
      };
    },
  };

  // ---- sessionData (validation path, §6.3 step 9) -------------------------
  const sessionData = options.sessionData === "omit"
    ? undefined
    : {
        async open(id, accessOptions) {
          calls.dataOpens.push({ id, accessOptions });
          if (!paths.has(id) || !existsSync(paths.get(id))) throw new Error(`sessionData: no session ${id}`);
          const log = readLog(id);
          return {
            id,
            header: log.header,
            inheritedEventCount: 0,
            events: log.events,
            snapshotEvents: () => log.events,
            async readEvents() {
              return log.events;
            },
            async read(from = 0) {
              return { eventState: { nextSeq: log.events.length }, events: log.events.slice(from) };
            },
            async close() {},
          };
        },
      };

  // ---- project metadata + projection cache --------------------------------
  const sessionProjections = {
    getProjectionsFromCache(header, keys) {
      calls.projectionMetaReads += 1;
      const requested = Array.isArray(keys) ? new Set(keys) : undefined;
      const wants = (key) => requested === undefined || requested.has(key);
      const values = {};
      if (wants("title")) {
        const spec = specs.get(header?.id);
        if (spec?.title !== undefined) values.title = spec.title;
      }
      if (options.metadata && Object.prototype.hasOwnProperty.call(options.metadata, header?.id)) {
        const meta = options.metadata[header.id];
        if (meta !== null && wants("sessionListMetadata")) values.sessionListMetadata = meta;
        return Object.keys(values).length === 0 ? undefined : { values };
      }
      if (wants("sessionListMetadata")) {
        const meta = metaFor(header?.id);
        if (meta !== undefined) values.sessionListMetadata = meta;
      }
      return Object.keys(values).length === 0 ? undefined : { values };
    },
  };

  const cacheMode = options.cache ?? "normal";
  const projectionCache = cacheMode === "omit"
    ? undefined
    : {
        requireTable() {
          return {
            async delete(id) {
              calls.cacheDeletes.push(id);
              if (options.cacheDeleteThrows === true) throw new Error("projection cache delete failed");
            },
          };
        },
        async write(session) {
          calls.cacheWrites.push(session);
          if (options.cacheWriteThrows === true) throw new Error("projection cache write failed");
        },
      };
  if (projectionCache && cacheMode === "no-requireTable") delete projectionCache.requireTable;

  // ---- workspace registry --------------------------------------------------
  const workspaces = (options.workspaces ?? deriveWorkspaces(specs)).map((workspace) => ({
    ...workspace,
    sessionIds: [...(workspace.sessionIds ?? [])],
  }));
  const archivedSet = new Set(
    options.archivedSessionIds ?? [...specs.values()].filter((spec) => spec.archived === true).map((spec) => spec.id),
  );
  const pinnedSet = new Set(options.pinnedSessionIds ?? []);
  const registry = {
    get archivedSessionIds() {
      return [...archivedSet];
    },
    get pinnedSessionIds() {
      return [...pinnedSet];
    },
    list() {
      return workspaces;
    },
    async archiveSession(id) {
      const args = [...arguments];
      calls.archived.push({ id, argCount: args.length, options: args[1] });
      if (typeof options.archiveSessionImpl === "function") {
        await options.archiveSessionImpl(id, registry);
      }
      archivedSet.add(id);
    },
    async unarchiveSession(id) {
      calls.unarchived.push(id);
      archivedSet.delete(id);
    },
  };
  if (options.favoriteSessionsReadOnly !== undefined) {
    registry.favoriteSessionsReadOnly = options.favoriteSessionsReadOnly;
  }
  if (options.onRegistry) options.onRegistry(registry, { archivedSet, workspaces });

  // ---- sessions / agents (live protection) --------------------------------
  const liveIds = new Set(options.liveSessionIds ?? []);
  const sessionServiceMode = options.sessionsService ?? "normal";
  const agentServiceMode = options.agentsService ?? "normal";
  const sessionsService = sessionServiceMode === "omit"
    ? undefined
    : sessionServiceMode === "nonfunction"
      ? { get: 42 }
      : sessionServiceMode === "throw"
        ? { get() { throw new Error("sessions.get failed"); } }
        : { get: (id) => (liveIds.has(id) ? { id } : undefined) };
  const agentsService = agentServiceMode === "omit"
    ? undefined
    : agentServiceMode === "nonfunction"
      ? { get: "not-a-function" }
      : agentServiceMode === "throw"
        ? { get() { throw new Error("agents.get failed"); } }
        : { get: (id) => (liveIds.has(id) ? { id } : undefined) };

  // ---- fake LLM + default model --------------------------------------------
  const { createFakeLlm } = await import("./fake-llm.mjs");
  const fake = createFakeLlm(options.fakeLlm ?? {});
  const llmMode = options.llm ?? "fake";
  const llmService = llmMode === "omit" ? undefined : fake.llm;
  const selection = options.selection === undefined ? fake.selection : options.selection;
  const agentDefaultModel = options.agentDefaultModel === false
    ? undefined
    : { currentSelection: () => selection };

  // ---- storage domain ------------------------------------------------------
  let domainSpec = null;
  let currentState = null;
  let closeCalls = 0;
  const domain = {
    name: "archive_compression_v1",
    global: {
      get() {
        return currentState;
      },
      async set(next) {
        calls.stateWrites += 1;
        currentState = deepClone(next);
      },
    },
    async close() {
      closeCalls += 1;
    },
    table() {
      throw new Error("archive_compression_v1 declares no tables");
    },
  };
  let seededState = null;
  let finalizeState = (spec) => {
    const initial = spec?.global?.initial ?? {};
    currentState = { ...deepClone(initial), ...deepClone(options.state ?? {}), ...deepClone(seededState ?? {}) };
  };
  const storageDomain = {
    async open(spec) {
      domainSpec = spec;
      calls.openCalls.push({ name: spec.name, version: spec.version, hasGlobal: Boolean(spec.global) });
      if (options.openMode === "reject") {
        throw options.openError ?? Object.assign(new Error("invalid-record"), { code: "invalid-record" });
      }
      if (options.openMode === "deferred") {
        return new Promise((resolveOpen, rejectOpen) => {
          host.resolveStorageOpen = () => {
            finalizeState(spec);
            resolveOpen(domain);
          };
          host.rejectStorageOpen = (error) => rejectOpen(error ?? new Error("invalid-record"));
        });
      }
      finalizeState(spec);
      return domain;
    },
  };

  // ---- connection (route capture) ------------------------------------------
  const routes = [];
  const removedRoutes = [];
  const connection = {
    fetch: {
      register(route) {
        routes.push(route);
        return async () => {
          removedRoutes.push(route);
        };
      },
    },
  };

  // ---- ctx.provide ---------------------------------------------------------
  ctx.provide("storageDomain", storageDomain);
  ctx.provide("connection", connection);
  if (options.workspaceRegistry !== "omit") ctx.provide("workspaceRegistry", registry);
  if (options.sessionPersistence !== "omit") ctx.provide("sessionPersistence", options.persistenceOverride ?? persistence);
  if (options.sessionProjections !== "omit") ctx.provide("sessionProjections", sessionProjections);
  if (projectionCache) ctx.provide("sessionProjectionCache", projectionCache);
  if (sessionData) ctx.provide("sessionData", sessionData);
  if (sessionsService) ctx.provide("sessions", sessionsService);
  if (agentsService) ctx.provide("agents", agentsService);
  if (llmService) ctx.provide("llm", llmService);
  if (agentDefaultModel) ctx.provide("agentDefaultModel", agentDefaultModel);

  // ---- timers + clock ------------------------------------------------------
  const timers = options.fakeTimers === true ? createFakeTimers() : undefined;
  const realNow = Date.now;
  let nowValue = options.now ?? realNow();
  Date.now = () => nowValue;

  const host = {
    ctx,
    root,
    dshHome,
    routes,
    removedRoutes,
    calls,
    specs,
    paths,
    registry,
    persistence,
    sessionData,
    projectionCache,
    storageDomain,
    domain,
    fakeLlm: fake,
    llmService,
    timers,
    get now() {
      return nowValue;
    },
    setNow(value) {
      nowValue = value;
    },
    get state() {
      return currentState;
    },
    setState(next) {
      seededState = deepClone(next);
      if (currentState !== null) currentState = deepClone(next);
    },
    get domainSpec() {
      return domainSpec;
    },
    get closeCalls() {
      return closeCalls;
    },
    get routesRemoved() {
      return removedRoutes;
    },
    get lockHeld() {
      return [...locks];
    },
    liveIds,
    archivedSet,
    pinnedSet,
    live(id) {
      liveIds.add(id);
    },
    unlive(id) {
      liveIds.delete(id);
    },
    async mount() {
      const mod = await import("../../src/index.ts");
      host.indexModule = mod;
      if (options.applyDirect === true) {
        await mod.apply(ctx, options.config ?? {});
        host.fiber = null;
      } else {
        host.fiber = await ctx.plugin(mod, options.config ?? {});
      }
      return host;
    },
    async unmount() {
      if (host.fiber) {
        await host.fiber.dispose();
        host.fiber = null;
      }
    },
    async dispose() {
      try {
        await host.unmount();
      } catch {
        /* ignore */
      }
      Date.now = realNow;
      if (timers) timers.restore();
      if (savedEnv === undefined) delete process.env.DSH_HOME;
      else process.env.DSH_HOME = savedEnv;
      if (ownsRoot) {
        try {
          rmSync(root, { recursive: true, force: true });
        } catch {
          /* best effort */
        }
      }
    },
    route(method, pathname) {
      return routes.find((route) => route.path === pathname && (route.methods ?? []).includes(method));
    },
    async request(method, pathname, { body, rawBody, query, headers } = {}) {
      const route = host.route(method, pathname);
      if (!route) {
        throw new Error(
          `no route registered for ${method} ${pathname}; routes: ${routes.map((item) => `${(item.methods ?? []).join("/")} ${item.path}`).join("; ")}`,
        );
      }
      let url = `http://localhost${pathname}`;
      if (query) url += `?${new URLSearchParams(query).toString()}`;
      const init = { method, headers: { ...(headers ?? {}) } };
      if (method !== "GET" && method !== "HEAD") {
        if (rawBody !== undefined) init.body = rawBody;
        else if (body !== undefined) {
          init.body = typeof body === "string" ? body : JSON.stringify(body);
          init.headers["content-type"] = "application/json";
        } else {
          init.body = "";
        }
      }
      const response = await route.fetch(new Request(url, init));
      const text = await response.text();
      let json = null;
      try {
        json = text ? JSON.parse(text) : null;
      } catch {
        json = null;
      }
      return {
        status: response.status,
        headers: Object.fromEntries(response.headers.entries()),
        text,
        body: json,
      };
    },
    async status() {
      return host.request("GET", "/api/archive-compression/status");
    },
    async scan(body = {}) {
      return host.request("POST", "/api/archive-compression/scan", { body });
    },
    async run(sessionIds, extra = {}) {
      return host.request("POST", "/api/archive-compression/run", {
        body: { confirm: true, sessionIds, ...extra },
      });
    },
    async session(id) {
      return host.request("GET", "/api/archive-compression/session", { query: { id } });
    },
    snapshotSessions() {
      return snapshotTree(join(dshHome, "sessions"));
    },
    snapshotBackups() {
      return snapshotTree(join(dshHome, "archive-compression"));
    },
    snapshotStorages() {
      return snapshotTree(join(dshHome, "storages"));
    },
    snapshotWorkspace() {
      return snapshotTree(dshHome);
    },
    fileFor(id) {
      return paths.get(id);
    },
    readLogFor(id) {
      return readLog(id);
    },
    writeLogFor(id, header, events) {
      const filePath = paths.get(id);
      writeFileSync(filePath, encodeSessionLog(header, events));
    },
  };

  if (options.autoApply !== false) await host.mount();
  return host;
}

/** Convenience: build a host with one or more sessions and default archived set. */
export async function buildHostWith(options) {
  return buildArchiveHost(options);
}

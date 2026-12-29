// Self-contained synthetic acceptance corpus for clean clones without the
// private .swarm/corpus. Every byte below is generated deterministically from
// this file: session headers, event payloads, message text, workspace registry
// and synthetic session ids contain NO real user session content. Only the
// archived sample ids/timestamps mirror the fixed P46 anchors so the replay
// bucket assertions keep the same meaning as with the real corpus.
import { createHash } from "node:crypto";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { zstdCompressSync } from "node:zlib";
import { ZSTD_OPTIONS } from "./fake-host.mjs";

const HOUR_MS = 3_600_000;
const DAY_MS = 86_400_000;
const LIVE_CREATED_AT = Date.parse("2026-12-28T00:00:00.000Z");
const SYNTHETIC_PROVIDER = "synthetic-fixture";
const SYNTHETIC_MODEL = "synthetic-model";

function sha256Hex(value) {
  return createHash("sha256").update(value).digest("hex");
}

function fixedUuid(namespace, n) {
  return `${namespace}-0000-4000-8000-${String(n).padStart(12, "0")}`;
}

/** Deterministic pseudo-random text (poorly compressible, synthetic). */
function syntheticText(seed, length) {
  let state = (seed >>> 0) || 1;
  const alphabet = "abcdefghijklmnopqrstuvwxyz0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZ-_";
  let out = "";
  for (let index = 0; index < length; index += 1) {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
    out += alphabet[(state >>> 12) % alphabet.length];
  }
  return out;
}

/** Mirrors the JSONL persistence provider's project directory encoding. */
function providerProjectKey(cwd) {
  let readable = "";
  let separatorRun = false;
  for (let index = 0; index < cwd.length; index += 1) {
    const code = cwd.charCodeAt(index);
    const ch = String.fromCharCode(code);
    if (ch === "/" || ch === "\\" || ch === ":") {
      if (!separatorRun) readable += "-";
      separatorRun = true;
    } else if (ch !== "~" && /^[A-Za-z0-9._-]$/.test(ch)) {
      readable += ch;
      separatorRun = false;
    } else {
      readable += "~" + code.toString(16).toUpperCase().padStart(4, "0");
      separatorRun = false;
    }
  }
  return `--${(readable.replace(/^-+/, "") || "root").slice(0, 251)}--`;
}

function multiFrameBytes(header, events) {
  const parts = [zstdCompressSync(Buffer.from(`${JSON.stringify(header)}\n`, "utf8"), ZSTD_OPTIONS)];
  for (const event of events) {
    parts.push(zstdCompressSync(Buffer.from(`${JSON.stringify(event)}\n`, "utf8"), ZSTD_OPTIONS));
  }
  return Buffer.concat(parts);
}

function plainBytesOf(header, events) {
  const lines = [`${JSON.stringify(header)}\n`, ...events.map((event) => `${JSON.stringify(event)}\n`)];
  return Buffer.from(lines.join(""), "utf8");
}

function pushEvent(events, type, time, data, extra = {}) {
  events.push({ type, seq: events.length, time, data, ...extra });
}

function buildHeader({ sessionId, cwd, createdAt, parentSession }) {
  return {
    type: "session",
    version: 4,
    id: sessionId,
    createdAt,
    cwd,
    ...(parentSession ? { parentSession } : {}),
    isSeeded: false,
    ...(parentSession ? { origin: "subagent", delegationDepth: 1 } : { delegationDepth: 0 }),
    agentPreset: "standard",
  };
}

function addUserMessage(events, time, label, text) {
  const seq = events.length;
  pushEvent(events, "user/message", time, {
    content: [{ type: "text", text }],
    source: { kind: "user" },
    role: "user",
    id: fixedUuid("7f1e0100", seq + 1),
  }, { surfaceOp: "append" });
  return seq;
}

function addAssistantMessage(events, time, turn, step, text) {
  const seq = events.length;
  pushEvent(events, "assistant/message", time, {
    turn,
    step,
    message: {
      role: "assistant",
      source: { kind: "model", provider: SYNTHETIC_PROVIDER, model: SYNTHETIC_MODEL },
      content: [{ type: "text", text }],
      id: fixedUuid("7f1e0200", seq + 1),
    },
    stream: [],
  }, { surfaceOp: "append" });
}

function livePreamble(events, time) {
  pushEvent(events, "permission/preset", time, { preset: "workspace-write" });
  pushEvent(events, "sandbox/mode", time, { mode: "workspace-write" });
  pushEvent(events, "approval/policy", time, { policy: "ask" });
}

function eventClock(createdAt) {
  let tick = 0;
  return () => createdAt + 1000 + (tick += 1) * 1000;
}

function buildShortConversation(label, createdAt, { turns = 0, stepsPerTurn = 0, textLength = 0 } = {}) {
  const events = [];
  const nextTime = eventClock(createdAt);
  livePreamble(events, nextTime());
  addUserMessage(events, nextTime(), label, `Synthetic fixture request for ${label}. Prefer lossless archive compression.`);
  for (let turn = 1; turn <= turns; turn += 1) {
    pushEvent(events, "turn/start", nextTime(), { turn });
    for (let step = 1; step <= stepsPerTurn; step += 1) {
      pushEvent(events, "step/start", nextTime(), { turn, step });
      if (step > 1 || turn > 1) {
        addUserMessage(events, nextTime(), label, `Synthetic follow-up for ${label} turn ${turn} step ${step}: check archive invariants.`);
      }
      addAssistantMessage(events, nextTime(), turn, step, syntheticText(0x51a70000 + turn * 100 + step, textLength));
      pushEvent(events, "step/end", nextTime(), { turn, step });
    }
    pushEvent(events, "turn/end", nextTime(), { turn, reason: { kind: "completed" } });
  }
  pushEvent(events, "session/title", nextTime(), { title: `Synthetic fixture ${label}`, messageSeqs: [], source: { kind: "user" } });
  pushEvent(events, "session/end-seed", nextTime(), {});
  return events;
}

function buildArchivedEvents(label, createdAt) {
  const events = [];
  const turns = 3;
  const stepsPerTurn = 8;
  const nextTime = eventClock(createdAt);
  livePreamble(events, nextTime());
  addUserMessage(events, nextTime(), label, `Synthetic fixture ${label} task prompt: exercise v4 session blocks.`);
  for (let turn = 1; turn <= turns; turn += 1) {
    pushEvent(events, "turn/start", nextTime(), { turn });
    for (let step = 1; step <= stepsPerTurn; step += 1) {
      pushEvent(events, "step/start", nextTime(), { turn, step });
      if (step === 1) {
        addUserMessage(events, nextTime(), label, `Synthetic fixture ${label} turn ${turn}: continue the archive exercise.`);
      }
      addAssistantMessage(events, nextTime(), turn, step, syntheticText(0x51a71000 + turn * 100 + step, 320));
      pushEvent(events, "step/end", nextTime(), { turn, step });
    }
    pushEvent(events, "turn/end", nextTime(), { turn, reason: { kind: "completed" } });
  }
  pushEvent(events, "session/title", nextTime(), { title: `Synthetic fixture ${label}`, messageSeqs: [], source: { kind: "user" } });
  pushEvent(events, "session/end-seed", nextTime(), {});
  return events;
}

function buildConversationEvents(label, kind, createdAt) {
  if (kind === "empty") return [];
  if (kind === "six") {
    const events = [];
    const nextTime = eventClock(createdAt);
    livePreamble(events, nextTime());
    addUserMessage(events, nextTime(), label, `Synthetic fixture request for ${label}.`);
    pushEvent(events, "session/title", nextTime(), { title: `Synthetic fixture ${label}`, messageSeqs: [], source: { kind: "user" } });
    pushEvent(events, "session/end-seed", nextTime(), {});
    return events;
  }
  if (kind === "short" || kind === "subagent") {
    return buildShortConversation(label, createdAt, { turns: 1, stepsPerTurn: 2, textLength: 96 });
  }
  if (kind === "archived") return buildArchivedEvents(label, createdAt);
  throw new Error(`unknown synthetic fixture conversation kind: ${kind}`);
}

const SAMPLE_SPECS = [
  { sample_id: "S01", session_id: fixedUuid("7f1e0000", 1), kind: "six", archive_state: "live" },
  { sample_id: "S02", session_id: fixedUuid("7f1e0000", 2), kind: "empty", archive_state: "live" },
  { sample_id: "S03", session_id: fixedUuid("7f1e0000", 3), kind: "short", archive_state: "live" },
  { sample_id: "S04", session_id: fixedUuid("7f1e0000", 4), kind: "short", archive_state: "live" },
  { sample_id: "S05", session_id: fixedUuid("7f1e0000", 5), kind: "empty", archive_state: "live" },
  { sample_id: "S06", session_id: fixedUuid("7f1e0000", 6), kind: "empty", archive_state: "live" },
  { sample_id: "S07", session_id: fixedUuid("7f1e0000", 7), kind: "subagent", archive_state: "live", parentSample: "S01" },
  { sample_id: "S08", session_id: fixedUuid("7f1e0000", 8), kind: "subagent", archive_state: "live", parentSample: "S01" },
  { sample_id: "S09", session_id: fixedUuid("7f1e0000", 9), kind: "subagent", archive_state: "live", parentSample: "S04" },
  { sample_id: "S10", kind: "archived", archive_state: "archived" },
  { sample_id: "S11", kind: "archived", archive_state: "archived" },
  { sample_id: "S12", kind: "archived", archive_state: "archived" },
  { sample_id: "S13", session_id: fixedUuid("7f1e0000", 13), kind: "subagent", archive_state: "live", parentSample: "S02" },
];

const WORKSPACE_ID_A = fixedUuid("7f1e0002", 1);
const WORKSPACE_ID_B = fixedUuid("7f1e0002", 2);
const WORKSPACE_ID_LIVE = fixedUuid("7f1e0002", 3);

/**
 * Materialize the deterministic synthetic corpus under `destDir`:
 *   manifest.json, storages/workspace.json, sessions/<slug>/<session>/session.v4.jsonl.zstd
 * `archivedActivity` supplies the P46 anchor session ids/timestamps for S10-S12.
 */
export function writeSyntheticCorpus(destDir, { archivedActivity }) {
  const archivedBySample = new Map(
    Object.entries(archivedActivity)
      .map(([sessionId, value]) => ({ sample_id: value.sample, session_id: sessionId, activityAt: value.activityAt }))
      .map((entry) => [entry.sample_id, entry]),
  );
  for (const sampleId of ["S10", "S11", "S12"]) {
    if (!archivedBySample.has(sampleId)) throw new Error(`synthetic corpus requires ARCHIVED_ACTIVITY entry for ${sampleId}`);
  }
  const sessionIdBySample = new Map(SAMPLE_SPECS.map((spec) => [
    spec.sample_id,
    spec.session_id ?? archivedBySample.get(spec.sample_id).session_id,
  ]));
  const samples = [];
  for (const spec of SAMPLE_SPECS) {
    const sessionId = sessionIdBySample.get(spec.sample_id);
    const label = spec.sample_id;
    const cwd = `/synthetic/dsh-archive-fixture/${label.toLowerCase()}`;
    const projectSlug = providerProjectKey(cwd);
    const anchor = archivedBySample.get(spec.sample_id);
    const createdAt = anchor ? anchor.activityAt - 2 * HOUR_MS : LIVE_CREATED_AT + Number(spec.sample_id.slice(1)) * 1000;
    const header = buildHeader({
      sessionId,
      cwd,
      createdAt,
      ...(spec.parentSample ? { parentSession: sessionIdBySample.get(spec.parentSample) } : {}),
    });
    const events = buildConversationEvents(label, spec.kind, createdAt);
    const bytes = multiFrameBytes(header, events);
    const plain = plainBytesOf(header, events);
    const copiedPath = join("sessions", projectSlug, sessionId, "session.v4.jsonl.zstd");
    const targetPath = join(destDir, copiedPath);
    mkdirSync(join(targetPath, ".."), { recursive: true });
    writeFileSync(targetPath, bytes);
    samples.push({
      sample_id: label,
      size_class: spec.kind === "archived" ? "large" : "tiny",
      project_slug: projectSlug,
      workspace_title: null,
      workspace_id: null,
      session_id: sessionId,
      in_workspace_registry_session_ids: false,
      origin_path: null,
      copied_path: copiedPath,
      sha256: sha256Hex(bytes),
      size_bytes: bytes.length,
      uncompressed_bytes: plain.length,
      uncompressed_sha256: sha256Hex(plain),
      line_count: events.length + 1,
      json_parse_errors: 0,
      header_type: "session",
      header_version: 4,
      header_created_at: new Date(createdAt).toISOString(),
      header_cwd: cwd,
      origin: spec.parentSample ? "subagent" : "main",
      delegation_depth: spec.parentSample ? 1 : 0,
      parent_session: header.parentSession ?? null,
      mtime: new Date(createdAt).toISOString(),
      age_days_approx: Math.round(((createdAt - LIVE_CREATED_AT) / DAY_MS) * 10) / 10,
      archive_state: spec.archive_state,
      trust_level: "synthetic fixture; no real user session content",
      redaction_notes: "generated deterministically by test/helpers/synthetic-corpus.mjs",
    });
  }

  const archivedIds = ["S10", "S11", "S12"].map((sampleId) => sessionIdBySample.get(sampleId));
  const missingArchivedIds = Array.from({ length: 6 }, (_, index) => fixedUuid("7f1e0003", index + 1));
  const s10 = sessionIdBySample.get("S10");
  const s11 = sessionIdBySample.get("S11");
  const s12 = sessionIdBySample.get("S12");
  const workspaceDefinitions = [
    { id: WORKSPACE_ID_A, title: "Synthetic Fixture Archive A", sessionIds: [s10, s11] },
    { id: WORKSPACE_ID_B, title: "Synthetic Fixture Archive B", sessionIds: [s12] },
    {
      id: WORKSPACE_ID_LIVE,
      title: "Synthetic Fixture Live",
      sessionIds: ["S01", "S02", "S03", "S04", "S05", "S06"].map((sampleId) => sessionIdBySample.get(sampleId)),
    },
  ];
  const workspaces = {};
  for (const workspace of workspaceDefinitions) {
    workspaces[workspace.id] = {
      title: workspace.title,
      defaultEnvironmentId: fixedUuid("7f1e0004", 1),
      sessionIds: workspace.sessionIds,
      createdAt: new Date(LIVE_CREATED_AT).toISOString(),
      updatedAt: new Date(LIVE_CREATED_AT).toISOString(),
    };
  }
  for (const sample of samples) {
    const owner = workspaceDefinitions.find((workspace) => workspace.sessionIds.includes(sample.session_id));
    sample.workspace_id = owner?.id ?? null;
    sample.workspace_title = owner?.title ?? null;
    sample.in_workspace_registry_session_ids = owner !== undefined;
  }
  const workspaceJson = {
    unit: { name: "workspace", version: 3 },
    global: {
      initialized: true,
      defaultWorkspaceId: WORKSPACE_ID_LIVE,
      workspaceIds: workspaceDefinitions.map((workspace) => workspace.id),
      archivedSessionIds: [...archivedIds, ...missingArchivedIds],
      pinnedSessionIds: [],
    },
    tables: { workspaces },
  };
  mkdirSync(join(destDir, "storages"), { recursive: true });
  writeFileSync(join(destDir, "storages", "workspace.json"), `${JSON.stringify(workspaceJson, null, 2)}\n`);

  const manifest = {
    schema: "dsh-archive-corpus/v1",
    synthetic: true,
    purpose: "Self-contained synthetic v4 session fixture used when the private .swarm/corpus is absent.",
    generated_by: "test/helpers/synthetic-corpus.mjs",
    frozen: true,
    frozen_note: "Generated deterministically at test time in a temporary sandbox; never written into the repository.",
    source: { note: "All headers, event payloads, message text, workspace registry entries and non-archived session ids are synthetic; no real user session content is copied." },
    samples,
    totals: {
      sample_count: samples.length,
      archived_sample_count: samples.filter((sample) => sample.archive_state === "archived").length,
      live_sample_count: samples.filter((sample) => sample.archive_state === "live").length,
      stored_bytes: samples.reduce((sum, sample) => sum + sample.size_bytes, 0),
      uncompressed_bytes: samples.reduce((sum, sample) => sum + sample.uncompressed_bytes, 0),
      line_count: samples.reduce((sum, sample) => sum + sample.line_count, 0),
    },
  };
  writeFileSync(join(destDir, "manifest.json"), `${JSON.stringify(manifest, null, 2)}\n`);
  return manifest;
}

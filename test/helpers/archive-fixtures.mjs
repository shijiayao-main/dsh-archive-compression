// Shared fixtures for compressor/stability/corpus-replay tests.
import { zstdCompressSync } from "node:zlib";
import { openState } from "../../src/state.ts";
import { buildLosslessLog } from "../../src/session-log.ts";
import { sha256Hex, ZSTD_OPTIONS } from "./fake-host.mjs";

export const NOW = Date.parse("2026-12-29T12:00:00.000Z");
export const TZ = "Asia/Shanghai";
export const DAY = 86_400_000;
export const ENABLED = { autoArchiveDays: 0, compressionEnabled: true, autoCompress: false, backupMode: "none" };
export const KEEP_BACKUP = { ...ENABLED, backupMode: "keep" };

export function makeSpec(id, ageDays, overrides = {}) {
  const at = NOW - ageDays * DAY;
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

export function validRecord(overrides = {}) {
  return {
    schema: 1,
    sessionId: "s1",
    project: { key: "ws-a", workspaceId: "ws-a", cwd: "/tmp/projects/ws-a", title: "Project A" },
    header: { createdAt: NOW - 40 * DAY, isSeeded: false, delegationDepth: 0, agentPreset: "standard" },
    title: "T-s1",
    activityAt: NOW - 40 * DAY,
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

/** Deterministic pseudo-random text (poorly compressible) so L2+ always shrinks it. */
export function pseudoRandomText(seed, length) {
  let state = (seed >>> 0) || 1;
  const alphabet = "abcdefghijklmnopqrstuvwxyz0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZ-_";
  let out = "";
  for (let i = 0; i < length; i += 1) {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
    out += alphabet[(state >>> 12) % alphabet.length];
    if (i > 0 && i % 80 === 0) out += "\n";
  }
  return out;
}

/**
 * Build a realistic "many small append frames" v4 session log (like a real
 * append-only session): frame 0 = header line, then one zstd frame per event
 * line. L1 lossless repackaging then merges the body into ONE frame and the
 * stored bytes drop measurably.
 */
export function multiFrameLogBytes(header, events) {
  const parts = [zstdCompressSync(Buffer.from(`${JSON.stringify(header)}\n`, "utf8"), ZSTD_OPTIONS)];
  for (const event of events) {
    parts.push(zstdCompressSync(Buffer.from(`${JSON.stringify(event)}\n`, "utf8"), ZSTD_OPTIONS));
  }
  return Buffer.concat(parts);
}

export async function openStateStore(host) {
  return openState(host.ctx);
}

/** Build a valid PendingRewrite for the swap-crash recovery branch tests. */
export function makePending(host, sessionId, originalPlain, options = {}) {
  const targetPath = host.fileFor(sessionId);
  const header = host.readLogFor(sessionId).header;
  const targetPlain = options.targetPlain ?? originalPlain;
  const targetBytes = options.targetBytes ?? buildLosslessLog(targetPlain);
  const originalPlainHash = sha256Hex(originalPlain);
  const targetPlainHash = sha256Hex(targetPlain);
  const bucketKey = options.bucketKey ?? "2026-12-27";
  const newRecord = {
    schema: 1,
    sessionId,
    project: { key: "ws-a", workspaceId: "ws-a", ...(header.cwd ? { cwd: header.cwd } : {}), title: "Project A" },
    header: { createdAt: header.createdAt, isSeeded: false, delegationDepth: 0, agentPreset: "standard" },
    title: options.title ?? `T-${sessionId}`,
    activityAt: options.activityAt ?? NOW - 2 * DAY,
    originalHash: originalPlainHash,
    currentHash: targetPlainHash,
    bucketKey: null,
    level: 1,
    mode: "lossless",
    digest: null,
    digestHash: null,
    chain: [{
      level: 1, bucketKey, digestHash: null, inputHash: originalPlainHash,
      fileBytes: targetBytes.length, plainBytes: targetPlain.length, at: NOW - 1, reason: "initial", model: null,
    }],
    state: "completed",
    skipReason: null,
    error: null,
    bytes: {
      originalFile: originalPlain.length, originalPlain: originalPlain.length,
      currentFile: targetBytes.length, currentPlain: targetPlain.length,
      savedFile: Math.max(0, originalPlain.length - targetBytes.length), savedPlain: 0,
    },
    model: null,
    orphan: false,
    orphanAt: null,
    lastAttempt: { bucketKey, level: 1, action: "lossless", outcome: "completed", code: null, at: NOW - 1 },
    createdAt: NOW - 2,
    updatedAt: NOW - 1,
    ...(options.newRecord ?? {}),
  };
  return {
    sessionId,
    targetPath,
    stagePath: `${targetPath}.stage-${options.stageUuid ?? "11111111-1111-4111-8111-111111111111"}`,
    rollbackPath: `${targetPath}.orig-${options.rollbackAt ?? 1000}`,
    corruptPath: options.corruptPath ?? null,
    backupPath: options.backupPath ?? null,
    originalFileBytes: originalPlain.length,
    originalPlainBytes: originalPlain.length,
    originalPlainHash,
    targetPlainHash,
    targetFileBytes: targetBytes.length,
    targetPlainBytes: targetPlain.length,
    newRecord,
    startedAt: NOW - 100,
    ...(options.pending ?? {}),
  };
}

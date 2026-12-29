// test/compressor.test.mjs — guards/skip reasons, lock acquire/release order,
// stage/rename/backup, NO_GAIN, validation rollback, lastPromptAt invariant,
// title preservation/derivation, cache calls, unarchiving abort, pendingRewrite
// A–D recovery (incl. swap + unarchived rollback), first failure / first NO_GAIN
// record, backupMode both values, path guards, dshHome isolation.
import test from "node:test";
import assert from "node:assert/strict";
import {
  readFileSync, readdirSync, writeFileSync, mkdirSync, existsSync, statSync, chmodSync,
} from "node:fs";
import { dirname, join } from "node:path";
import {
  processSession, recoverPendingRewrite, createJob, computeTotals, recoverInterruptedJob,
  createJobRunner, restoreSessionFromBackup,
} from "../src/compressor.ts";
import { openState, INITIAL_STATE } from "../src/state.ts";
import { inspectSession, readSessionListMetadata } from "../src/scanner.ts";
import { sha256Hex, digestHashOf, canonicalDigestJson } from "../src/digest.ts";
import { buildOriginalRecord } from "../src/compressor.ts";
import { archiveDigestRecordOf, buildLosslessLog, decodeSessionLog } from "../src/session-log.ts";
import {
  buildArchiveHost, withIsolatedDshHome, snapshotTree, diffSnapshots, sha256Hex as helperSha,
  realPluginWritableFingerprint, waitUntil,
} from "./helpers/fake-host.mjs";
import { digestResponse } from "./helpers/fake-llm.mjs";
import {
  NOW, TZ, DAY, ENABLED, KEEP_BACKUP, makeSpec, makePending, pseudoRandomText, multiFrameLogBytes,
} from "./helpers/archive-fixtures.mjs";

async function withHost(options, fn) {
  return withIsolatedDshHome(async ({ root, dshHome }) => {
    const host = await buildArchiveHost({
      root, dshHome, autoApply: false, config: ENABLED, ...options,
    });
    try {
      return await fn(host);
    } finally {
      await host.dispose();
    }
  });
}

function inflateSession(host, id, extraEvents = 8) {
  const log = host.readLogFor(id);
  const events = [...log.events];
  for (let i = 0; i < extraEvents; i += 1) {
    events.push({
      type: "assistant/message",
      seq: events.length,
      time: log.events[log.events.length - 1].time + i,
      data: { content: [{ type: "text", text: pseudoRandomText(100 + i, 80) }], role: "assistant", id: `extra-${i}` },
    });
  }
  writeFileSync(host.fileFor(id), multiFrameLogBytes(log.header, events));
  return { header: log.header, events };
}

function logDirFiles(host, id) {
  return readdirSync(dirname(host.fileFor(id)));
}

const BIG_TEXT = pseudoRandomText(7, 8000);

test("L1 lossless (age 2d): completed, plaintext sha256 unchanged, stored bytes decrease, 2-frame log, chain/bytes", async () => {
  await withHost({ sessions: [makeSpec("s1", 2)], archivedSessionIds: ["s1"] }, async (host) => {
    const { header, events } = inflateSession(host, "s1");
    const before = host.readLogFor("s1");
    const beforeBytes = before.bytes.length;
    const plainHash = helperSha(before.plain);
    const store = await openState(host.ctx);
    const result = await processSession(host.ctx, store, "s1", { config: ENABLED, now: () => NOW, timeZone: TZ });
    assert.equal(result.state, "completed");
    assert.equal(result.code, null);
    assert.equal(result.action, "lossless");
    assert.equal(result.level, 1);
    assert.equal(host.fakeLlm.streamCallCount, 0, "L1 must not call AI");
    const after = host.readLogFor("s1");
    assert.equal(helperSha(after.plain), plainHash, "L1 plaintext byte-identical");
    assert.equal(after.plain, before.plain);
    assert.equal(after.frames.length, 2, "L1 re-frames into header + body");
    assert.ok(after.bytes.length < beforeBytes, `stored bytes must decrease (${after.bytes.length} < ${beforeBytes})`);
    const record = store.get().records.s1;
    assert.equal(record.mode, "lossless");
    assert.equal(record.level, 1);
    assert.equal(record.state, "completed");
    assert.equal(record.bucketKey, "2026-12-27");
    assert.equal(record.chain.length, 1);
    assert.equal(record.chain[0].level, 1);
    assert.equal(record.chain[0].reason, "initial");
    assert.equal(record.chain[0].digestHash, null);
    assert.equal(record.chain[0].model, null);
    assert.equal(record.originalHash, plainHash);
    assert.equal(record.currentHash, plainHash);
    assert.equal(record.bytes.originalFile, beforeBytes);
    assert.equal(record.bytes.originalPlain, Buffer.byteLength(before.plain, "utf8"));
    assert.equal(record.bytes.currentFile, after.bytes.length);
    assert.equal(record.bytes.savedPlain, 0);
    assert.equal(record.bytes.savedFile, beforeBytes - after.bytes.length);
    assert.equal(record.lastAttempt.outcome, "completed");
    assert.equal(record.lastAttempt.action, "lossless");
    assert.deepEqual(host.calls.lockReserve.map((item) => item.id), ["s1"]);
    assert.deepEqual(host.calls.lockRelease, ["s1"]);
    assert.deepEqual(host.calls.lockDelete, [], "reservation.delete() must never be called");
    assert.deepEqual(host.lockHeld, []);
    assert.equal(host.state.pendingRewrite, null);
    // Second run: UP_TO_DATE, zero AI, zero file writes.
    const snap = snapshotTree(host.dshHome);
    const result2 = await processSession(host.ctx, store, "s1", { config: ENABLED, now: () => NOW, timeZone: TZ });
    assert.equal(result2.state, "skipped");
    assert.equal(result2.code, "UP_TO_DATE");
    assert.equal(host.fakeLlm.streamCallCount, 0);
    assert.deepEqual(snapshotTree(host.dshHome), snap, "UP_TO_DATE performs no writes");
    void header; void events;
  });
});

test("L2–L5 digest: completed, 3-event log, source.kind user + time=activityAt, digestHash, cache calls, title preserved", async () => {
  await withHost({
    sessions: [makeSpec("s1", 40, { text: BIG_TEXT, title: "原始标题" })],
    archivedSessionIds: ["s1"],
  }, async (host) => {
    const before = host.readLogFor("s1");
    const activityAt = NOW - 40 * DAY;
    const store = await openState(host.ctx);
    const result = await processSession(host.ctx, store, "s1", { config: ENABLED, now: () => NOW, timeZone: TZ });
    assert.equal(result.state, "completed");
    assert.equal(result.action, "digest");
    assert.equal(result.level, 3);
    assert.equal(result.bucketKey, "2026-11");
    assert.equal(host.fakeLlm.streamCallCount, 1);
    const after = host.readLogFor("s1");
    assert.equal(after.events.length, 3);
    assert.deepEqual(after.events.map((e) => e.seq), [0, 1, 2]);
    assert.equal(after.events[0].type, "user/message");
    assert.equal(after.events[0].data.source.kind, "user");
    assert.equal(after.events[0].time, activityAt, "digest message time must equal activityAt");
    assert.ok(after.events[0].data.content[0].text.startsWith("【归档压缩摘要】"));
    assert.equal(after.events[1].type, "session/title");
    assert.equal(after.events[1].data.title, "原始标题");
    assert.equal(after.events[2].type, "plugin:archive-compression/digest");
    assert.equal(after.events[2].ignorable, true);
    assert.ok(after.bytes.length < before.bytes.length);
    const record = store.get().records.s1;
    assert.equal(record.mode, "digest");
    assert.equal(record.level, 3);
    assert.equal(record.bucketKey, "2026-11");
    assert.equal(record.title, "原始标题");
    assert.equal(record.digest.title, "原始标题");
    assert.equal(record.digest.summary, digestResponse().json.summary);
    assert.equal(record.digestHash, digestHashOf(record.digest));
    assert.deepEqual(record.model, { provider: "test", model: "fake", effort: "low" });
    assert.equal(record.chain.length, 1);
    assert.equal(record.chain[0].reason, "initial");
    assert.equal(record.chain[0].level, 3);
    assert.equal(record.chain[0].digestHash, digestHashOf(record.digest));
    // §D3: the digest plugin record embeds the complete chain including this run's new entry.
    const digestPluginRecord = archiveDigestRecordOf(after.events[2]);
    assert.ok(digestPluginRecord, "plugin:archive-compression/digest record is readable");
    assert.equal(digestPluginRecord.data.chain.length, 1, "plugin record chain contains the new entry");
    assert.equal(digestPluginRecord.data.chain[0].level, 3);
    assert.equal(digestPluginRecord.data.chain[0].reason, "initial");
    assert.equal(digestPluginRecord.data.chain[0].digestHash, record.digestHash);
    assert.equal(digestPluginRecord.data.chain[0].inputHash, record.chain[0].inputHash);
    assert.equal(digestPluginRecord.data.chain[0].fileBytes, after.bytes.length);
    assert.equal(digestPluginRecord.data.chain[0].plainBytes, Buffer.byteLength(after.plain, "utf8"));
    assert.deepEqual(digestPluginRecord.data.chain, record.chain, "plugin record data.chain deepEquals record.chain (§D3)");
    const promptText = host.fakeLlm.streamOptions[0].messages[0].content[0].text;
    const marker = "【会话内容】\n";
    const payload = promptText.slice(promptText.indexOf(marker) + marker.length);
    assert.equal(record.chain[0].inputHash, sha256Hex(payload), "initial inputHash = sha256(extracted text)");
    assert.equal(record.originalHash, helperSha(before.plain));
    assert.equal(record.currentHash, helperSha(after.plain));
    assert.equal(record.state, "completed");
    assert.equal(record.error, null);
    // lastPromptAt projection invariant after rewrite
    const meta = readSessionListMetadata(host.ctx, after.header);
    assert.equal(meta.lastPromptAt, activityAt);
    assert.equal(meta.blank, false);
    // projection cache delete + rebuild calls
    assert.deepEqual(host.calls.cacheDeletes, ["s1"]);
    assert.equal(host.calls.cacheWrites.length, 1);
    const written = host.calls.cacheWrites[0];
    assert.equal(written.id, "s1");
    assert.equal(written.header.id, "s1");
    assert.equal(written.inheritedEventCount, 0);
    assert.equal(typeof written.readonlyView, "function");
    assert.ok(host.calls.dataOpens.some((item) => item.id === "s1" && item.accessOptions?.mode === "read"));
    assert.equal(host.state.pendingRewrite, null);
  });
});

test("NO_GAIN (L2 on tiny session): no session file write, no repeated AI, record mode original baseline; second run UP_TO_DATE", async () => {
  await withHost({ sessions: [makeSpec("s1", 40)], archivedSessionIds: ["s1"] }, async (host) => {
    const beforeSnap = snapshotTree(join(host.dshHome, "sessions"));
    const beforeBytes = host.readLogFor("s1").bytes;
    const store = await openState(host.ctx);
    const result = await processSession(host.ctx, store, "s1", { config: ENABLED, now: () => NOW, timeZone: TZ });
    assert.equal(result.state, "skipped");
    assert.equal(result.code, "NO_GAIN");
    assert.equal(host.fakeLlm.streamCallCount, 1, "AI was called once before NO_GAIN");
    assert.deepEqual(host.readLogFor("s1").bytes, beforeBytes, "session log untouched on NO_GAIN");
    const record = store.get().records.s1;
    assert.equal(record.mode, "original");
    assert.equal(record.level, 0);
    assert.equal(record.bucketKey, null);
    assert.equal(record.digest, null);
    assert.equal(record.digestHash, null);
    assert.deepEqual(record.chain, []);
    assert.equal(record.state, "skipped");
    assert.equal(record.skipReason, "NO_GAIN");
    assert.equal(record.error, null);
    assert.equal(record.bytes.originalFile, beforeBytes.length);
    assert.equal(record.bytes.currentFile, beforeBytes.length);
    assert.equal(record.bytes.savedFile, 0);
    assert.deepEqual(record.lastAttempt, {
      bucketKey: "2026-11", level: 3, action: "digest", outcome: "skipped", code: "NO_GAIN", at: NOW,
    });
    assert.deepEqual(host.lockHeld, []);
    assert.deepEqual(snapshotTree(join(host.dshHome, "sessions")), beforeSnap, "NO_GAIN writes no session files");
    const snapAfterNoGain = snapshotTree(host.dshHome);
    const result2 = await processSession(host.ctx, store, "s1", { config: ENABLED, now: () => NOW, timeZone: TZ });
    assert.equal(result2.state, "skipped");
    assert.equal(result2.code, "UP_TO_DATE");
    assert.equal(host.fakeLlm.streamCallCount, 1, "NO_GAIN record is not retried for the same plan");
    assert.deepEqual(snapshotTree(host.dshHome), snapAfterNoGain);
  });
});

test("NO_GAIN (L1 on canonical 2-frame log): zero AI calls, mode original skipped record, no writes", async () => {
  await withHost({ sessions: [makeSpec("s1", 2)], archivedSessionIds: ["s1"] }, async (host) => {
    const beforeBytes = host.readLogFor("s1").bytes;
    const beforeSnap = snapshotTree(join(host.dshHome, "sessions"));
    const store = await openState(host.ctx);
    const result = await processSession(host.ctx, store, "s1", { config: ENABLED, now: () => NOW, timeZone: TZ });
    assert.equal(result.state, "skipped");
    assert.equal(result.code, "NO_GAIN");
    assert.equal(host.fakeLlm.streamCallCount, 0);
    assert.deepEqual(host.readLogFor("s1").bytes, beforeBytes);
    assert.deepEqual(snapshotTree(join(host.dshHome, "sessions")), beforeSnap);
    const record = store.get().records.s1;
    assert.equal(record.mode, "original");
    assert.equal(record.level, 0);
    assert.equal(record.bucketKey, null);
    assert.equal(record.state, "skipped");
    assert.equal(record.skipReason, "NO_GAIN");
    assert.deepEqual(record.chain, []);
    assert.deepEqual(record.lastAttempt, {
      bucketKey: "2026-12-27", level: 1, action: "lossless", outcome: "skipped", code: "NO_GAIN", at: NOW,
    });
  });
});

test("AI failure: no session write, failed record (first failure mode original); next run retries and succeeds", async () => {
  let call = 0;
  await withHost({
    sessions: [makeSpec("s1", 40, { text: BIG_TEXT })],
    archivedSessionIds: ["s1"],
    fakeLlm: {
      responses: () => {
        call += 1;
        if (call === 1) return { finish: { kind: "error", failure: { code: "RATE_LIMIT", message: "slow down" } } };
        return digestResponse();
      },
    },
  }, async (host) => {
    const beforeBytes = host.readLogFor("s1").bytes;
    const store = await openState(host.ctx);
    const failed = await processSession(host.ctx, store, "s1", { config: ENABLED, now: () => NOW, timeZone: TZ });
    assert.equal(failed.state, "failed");
    assert.equal(failed.code, "RATE_LIMIT");
    assert.deepEqual(host.readLogFor("s1").bytes, beforeBytes, "AI failure must not touch the session log");
    const record = store.get().records.s1;
    assert.equal(record.state, "failed");
    assert.equal(record.mode, "original");
    assert.equal(record.level, 0);
    assert.equal(record.bucketKey, null);
    assert.equal(record.digest, null);
    assert.deepEqual(record.chain, []);
    assert.equal(record.error.code, "RATE_LIMIT");
    assert.equal(record.error.at, NOW);
    assert.deepEqual(record.lastAttempt, {
      bucketKey: "2026-11", level: 3, action: "digest", outcome: "failed", code: "RATE_LIMIT", at: NOW,
    });
    assert.equal(record.bytes.originalFile, beforeBytes.length);
    assert.equal(record.bytes.currentFile, beforeBytes.length);
    assert.equal(host.fakeLlm.streamCallCount, 1);
    // retry
    const ok = await processSession(host.ctx, store, "s1", { config: ENABLED, now: () => NOW, timeZone: TZ });
    assert.equal(ok.state, "completed");
    assert.equal(ok.action, "digest");
    assert.equal(host.fakeLlm.streamCallCount, 2);
    const next = store.get().records.s1;
    assert.equal(next.state, "completed");
    assert.equal(next.mode, "digest");
    assert.equal(next.level, 3);
    assert.equal(next.error, null);
    assert.equal(next.chain.length, 1);
    assert.equal(next.chain[0].reason, "retry");
    assert.equal(next.chain[0].level, 3);
    assert.equal(next.createdAt, record.createdAt, "original createdAt baseline preserved");
    assert.ok(host.readLogFor("s1").bytes.length < beforeBytes.length);
  });
});

test("LOCKED: lock conflict -> skipped LOCKED; no write, no AI, lock not released", async () => {
  await withHost({
    sessions: [makeSpec("s1", 40, { text: BIG_TEXT })],
    archivedSessionIds: ["s1"],
    preLocked: ["s1"],
  }, async (host) => {
    const before = host.readLogFor("s1").bytes;
    const store = await openState(host.ctx);
    const result = await processSession(host.ctx, store, "s1", { config: ENABLED, now: () => NOW, timeZone: TZ });
    assert.equal(result.state, "skipped");
    assert.equal(result.code, "LOCKED");
    assert.equal(host.fakeLlm.streamCallCount, 0);
    assert.deepEqual(host.readLogFor("s1").bytes, before);
    assert.deepEqual(host.calls.lockReserve.map((item) => item.id), ["s1"]);
    assert.deepEqual(host.calls.lockRelease, []);
    assert.deepEqual(host.lockHeld, ["s1"]);
    assert.deepEqual(store.get().records, {});
  });
});

test("guards: unarchived / live / pendingRewrite skip before taking the lock", async () => {
  await withHost({
    sessions: [makeSpec("s1", 40), makeSpec("s2", 40)],
    archivedSessionIds: ["s2"],
    liveSessionIds: ["s2"],
  }, async (host) => {
    const store = await openState(host.ctx);
    const notArchived = await processSession(host.ctx, store, "s1", { config: ENABLED, now: () => NOW, timeZone: TZ });
    assert.equal(notArchived.state, "skipped");
    assert.equal(notArchived.code, "UNARCHIVED");
    const live = await processSession(host.ctx, store, "s2", { config: ENABLED, now: () => NOW, timeZone: TZ });
    assert.equal(live.state, "skipped");
    assert.equal(live.code, "LIVE");
    assert.deepEqual(host.calls.lockReserve, [], "no lock for skipped sessions");
    assert.equal(host.fakeLlm.streamCallCount, 0);
  });
});

test("guards: pendingRewrite for the session -> RECOVERY_REQUIRED without touching the file", async () => {
  await withHost({
    sessions: [makeSpec("s1", 40, { text: BIG_TEXT })],
    archivedSessionIds: ["s1"],
  }, async (host) => {
    const plain = Buffer.from(host.readLogFor("s1").plain, "utf8");
    const pending = makePending(host, "s1", plain);
    host.setState({ ...INITIAL_STATE, pendingRewrite: pending });
    const store = await openState(host.ctx);
    const before = host.readLogFor("s1").bytes;
    const result = await processSession(host.ctx, store, "s1", { config: ENABLED, now: () => NOW, timeZone: TZ });
    assert.equal(result.state, "skipped");
    assert.equal(result.code, "RECOVERY_REQUIRED");
    assert.deepEqual(host.readLogFor("s1").bytes, before);
    assert.deepEqual(host.calls.lockReserve, []);
    assert.equal(host.fakeLlm.streamCallCount, 0);
  });
});

test("title derivation for sessions without session/title (first human user text, 50 code points)", async () => {
  const text = "  请  帮忙   做\n一项 很长很长的任务 " + "字".repeat(120);
  const expected = Array.from("请 帮忙 做 一项 很长很长的任务 " + "字".repeat(120)).slice(0, 50).join("");
  await withHost({ sessions: [makeSpec("s1", 2, { text, title: undefined })], archivedSessionIds: ["s1"] }, async (host) => {
    inflateSession(host, "s1");
    const store = await openState(host.ctx);
    const result = await processSession(host.ctx, store, "s1", { config: ENABLED, now: () => NOW, timeZone: TZ });
    assert.equal(result.state, "completed");
    assert.equal(store.get().records.s1.title, expected);
    assert.equal(Array.from(store.get().records.s1.title).length, 50);
  });
});

test("backupMode='keep': backup written under the sandbox DSH_HOME with exact name/bytes; backupMode='none' writes none; real DSH_HOME untouched", async () => {
  const realBefore = realPluginWritableFingerprint();
  await withHost({
    sessions: [makeSpec("s1", 40, { text: BIG_TEXT })],
    archivedSessionIds: ["s1"],
    config: KEEP_BACKUP,
  }, async (host) => {
    const sourceBytes = host.readLogFor("s1").bytes;
    const store = await openState(host.ctx);
    const result = await processSession(host.ctx, store, "s1", { config: KEEP_BACKUP, now: () => NOW, timeZone: TZ });
    assert.equal(result.state, "completed");
    const backupDir = join(host.dshHome, "archive-compression", "backups", "s1");
    assert.ok(existsSync(backupDir), "backup dir under sandbox DSH_HOME");
    const files = readdirSync(backupDir);
    assert.equal(files.length, 1);
    assert.match(files[0], new RegExp(`^${NOW}-[0-9a-f]{8}\\.jsonl\\.zstd$`));
    assert.deepEqual(readFileSync(join(backupDir, files[0])), sourceBytes, "backup holds the original stored bytes");
    assert.ok(join(backupDir, files[0]).startsWith(host.dshHome));
    assert.deepEqual(host.calls.lockDelete, []);
    if (process.platform !== "win32") {
      const backupRoot = join(host.dshHome, "archive-compression", "backups");
      assert.equal(statSync(backupRoot).mode & 0o777, 0o700, "fresh backupRoot is 0700");
      assert.equal(statSync(backupDir).mode & 0o777, 0o700, "fresh session backup dir is 0700");
      assert.equal(statSync(join(backupDir, files[0])).mode & 0o777, 0o600, "backup file is 0600");
    }
  });
  assert.deepEqual(realPluginWritableFingerprint().entries, realBefore.entries, "real DSH_HOME plugin-writable paths unchanged");
  await withHost({
    sessions: [makeSpec("s1", 40, { text: BIG_TEXT })],
    archivedSessionIds: ["s1"],
  }, async (host) => {
    const store = await openState(host.ctx);
    const result = await processSession(host.ctx, store, "s1", { config: ENABLED, now: () => NOW, timeZone: TZ });
    assert.equal(result.state, "completed");
    assert.equal(existsSync(join(host.dshHome, "archive-compression")), false, "backupMode none creates no backup dir");
    assert.deepEqual(host.snapshotBackups(), []);
  });
});

test("S-P1-1 backup permissions: pre-existing 0777 backupRoot/sessionDir are tightened to 0700 and the backup file is 0600 (POSIX)", async () => {
  await withHost({
    sessions: [makeSpec("s1", 40, { text: BIG_TEXT })],
    archivedSessionIds: ["s1"],
    config: KEEP_BACKUP,
  }, async (host) => {
    const backupRoot = join(host.dshHome, "archive-compression", "backups");
    const sessionDir = join(backupRoot, "s1");
    mkdirSync(sessionDir, { recursive: true });
    if (process.platform !== "win32") {
      chmodSync(backupRoot, 0o777);
      chmodSync(sessionDir, 0o777);
      assert.equal(statSync(backupRoot).mode & 0o777, 0o777);
      assert.equal(statSync(sessionDir).mode & 0o777, 0o777);
    }
    const store = await openState(host.ctx);
    const result = await processSession(host.ctx, store, "s1", { config: KEEP_BACKUP, now: () => NOW, timeZone: TZ });
    assert.equal(result.state, "completed");
    const backupNames = readdirSync(sessionDir).filter((name) => name.endsWith(".jsonl.zstd"));
    assert.equal(backupNames.length, 1);
    assert.match(backupNames[0], /^\d+-[0-9a-f]{8}\.jsonl\.zstd$/);
    if (process.platform !== "win32") {
      assert.equal(statSync(backupRoot).mode & 0o777, 0o700, "pre-existing wide backupRoot tightened to 0700");
      assert.equal(statSync(sessionDir).mode & 0o777, 0o700, "pre-existing wide sessionDir tightened to 0700");
      assert.equal(statSync(join(sessionDir, backupNames[0])).mode & 0o777, 0o600, "backup file is 0600");
    }
  });
});

test("backup failure: BACKUP_FAILED, no rename, stage cleaned, no pendingRewrite, log untouched", async () => {
  await withHost({
    sessions: [makeSpec("s1", 40, { text: BIG_TEXT })],
    archivedSessionIds: ["s1"],
    config: KEEP_BACKUP,
  }, async (host) => {
    // Occupy the backups path with a regular file so mkdir({recursive:true}) fails.
    mkdirSync(join(host.dshHome, "archive-compression"), { recursive: true });
    writeFileSync(join(host.dshHome, "archive-compression", "backups"), "not a directory");
    const before = host.readLogFor("s1").bytes;
    const store = await openState(host.ctx);
    const result = await processSession(host.ctx, store, "s1", { config: KEEP_BACKUP, now: () => NOW, timeZone: TZ });
    assert.equal(result.state, "failed");
    assert.equal(result.code, "BACKUP_FAILED");
    assert.deepEqual(host.readLogFor("s1").bytes, before);
    assert.deepEqual(logDirFiles(host, "s1").sort(), ["session.v4.jsonl.zstd"]);
    assert.equal(store.get().pendingRewrite, null);
    assert.deepEqual(store.get().records, {});
    assert.deepEqual(host.lockHeld, []);
  });
});

test("validation failure: rollback to original (sha256 identical), VALIDATION_FAILED record, no leftovers, pendingRewrite cleared", async () => {
  await withHost({
    sessions: [makeSpec("s1", 40, { text: BIG_TEXT })],
    archivedSessionIds: ["s1"],
  }, async (host) => {
    const before = host.readLogFor("s1").bytes;
    const beforeHash = helperSha(before);
    // Break the official-read validation path: header id mismatch.
    host.sessionData.open = async () => ({
      header: { id: "wrong-id", version: 4, isSeeded: false },
      inheritedEventCount: 0,
      events: [],
    });
    const store = await openState(host.ctx);
    const result = await processSession(host.ctx, store, "s1", { config: ENABLED, now: () => NOW, timeZone: TZ });
    assert.equal(result.state, "failed");
    assert.equal(result.code, "VALIDATION_FAILED");
    const after = host.readLogFor("s1").bytes;
    assert.equal(helperSha(after), beforeHash, "original session bytes restored byte-identically");
    assert.deepEqual(logDirFiles(host, "s1").sort(), ["session.v4.jsonl.zstd"], "no stage/orig/corrupt leftovers");
    const record = store.get().records.s1;
    assert.equal(record.state, "failed");
    assert.equal(record.error.code, "VALIDATION_FAILED");
    assert.equal(record.mode, "original");
    assert.equal(record.level, 0);
    assert.deepEqual(record.chain, []);
    assert.equal(store.get().pendingRewrite, null);
    assert.deepEqual(host.lockHeld, []);
    assert.ok(host.calls.warnings.some((line) => line.includes("VALIDATION_FAILED")));
  });
});

test("F-03 unarchiving during processing (production event): abort after swap, rollback original file, job item skipped UNARCHIVED, no record committed", async () => {
  let emitUnarchive = () => {};
  await withHost({
    sessions: [makeSpec("s1", 40, { text: BIG_TEXT })],
    archivedSessionIds: ["s1"],
    autoApply: true,
    fakeLlm: {
      responses: () => {
        emitUnarchive();
        return digestResponse();
      },
    },
  }, async (host) => {
    emitUnarchive = () => {
      host.ctx.emit("workspace/session-unarchiving", { sessionId: "s1" });
      host.archivedSet.delete("s1");
    };
    const before = host.readLogFor("s1").bytes;
    const beforeHash = helperSha(before);
    const run = await host.run(["s1"]);
    assert.equal(run.status, 202);
    const jobId = run.body.job.id;
    await waitUntil(() => host.state?.job?.id === jobId && host.state.job.state !== "running", { label: "unarchiving abort job" });
    const job = host.state.job;
    assert.equal(job.items.length, 1);
    assert.equal(job.items[0].state, "skipped");
    assert.equal(job.items[0].error?.code, "UNARCHIVED");
    assert.equal(helperSha(host.readLogFor("s1").bytes), beforeHash, "original log restored");
    assert.deepEqual(logDirFiles(host, "s1").sort(), ["session.v4.jsonl.zstd"]);
    assert.equal(host.state.pendingRewrite, null);
    assert.equal(host.state.records.s1, undefined, "no record committed for an unarchived session");
    assert.deepEqual(host.lockHeld, []);
  });
});

test("F-03 unarchiving lifecycle (real apply instance, no manual Set clear): event -> unarchive -> rearchive -> POST /run completes normally", async () => {
  await withHost({
    sessions: [makeSpec("s1", 40, { text: BIG_TEXT })],
    archivedSessionIds: ["s1"],
    autoApply: true,
  }, async (host) => {
    const beforeBytes = host.readLogFor("s1").bytes;
    host.ctx.emit("workspace/session-unarchiving", { sessionId: "s1" });
    await host.registry.unarchiveSession("s1");
    assert.equal(host.archivedSet.has("s1"), false);
    await host.registry.archiveSession("s1");
    assert.equal(host.archivedSet.has("s1"), true);
    // No manual clearUnarchiving: starting a new job must clear the instance unarchiving set.
    const run = await host.run(["s1"]);
    assert.equal(run.status, 202);
    const jobId = run.body.job.id;
    await waitUntil(() => host.state?.job?.id === jobId && host.state.job.state !== "running", { label: "post-rearchive job finish" });
    const job = host.state.job;
    assert.equal(job.state, "completed");
    assert.equal(job.items.length, 1);
    assert.equal(job.items[0].state, "completed", "re-archived session is not skipped as UNARCHIVED");
    assert.equal(job.items[0].error, undefined);
    assert.equal(host.fakeLlm.streamCallCount > 0, true, "aiCalls > 0");
    assert.notDeepEqual(host.readLogFor("s1").bytes, beforeBytes, "session log was rewritten");
    assert.equal(host.state.records.s1.state, "completed");
    assert.equal(host.state.records.s1.mode, "digest");
    assert.equal(host.state.pendingRewrite, null);
    await waitUntil(() => typeof host.state.cooldowns.s1 === "number" && host.state.cooldowns.s1 > 0, { label: "unarchive cooldown written" });
  });
});

test("F-01 processSession and job item fail closed when live protection throws: UNTRUSTED_LIVE_CHECK, zero AI, zero lock, zero session/stage writes", async () => {
  for (const extra of [
    { sessionsService: "throw", agentsService: "normal" },
    { sessionsService: "normal", agentsService: "throw" },
  ]) {
    await withHost({
      sessions: [makeSpec("s1", 40, { text: BIG_TEXT })],
      archivedSessionIds: ["s1"],
      ...extra,
    }, async (host) => {
      const before = host.readLogFor("s1").bytes;
      const beforeSnap = snapshotTree(join(host.dshHome, "sessions"));
      const store = await openState(host.ctx);
      const result = await processSession(host.ctx, store, "s1", { config: ENABLED, now: () => NOW, timeZone: TZ });
      assert.equal(result.state, "failed", JSON.stringify(extra));
      assert.equal(result.code, "UNTRUSTED_LIVE_CHECK");
      assert.equal(host.fakeLlm.streamCallCount, 0, "zero AI");
      assert.deepEqual(host.calls.lockReserve, [], "no lock reserved");
      assert.deepEqual(host.calls.lockRelease, []);
      assert.deepEqual(snapshotTree(join(host.dshHome, "sessions")), beforeSnap, "zero session/stage writes");
      assert.deepEqual(host.readLogFor("s1").bytes, before);
      assert.equal(store.get().records.s1, undefined, "no record committed");
      assert.equal(store.get().pendingRewrite, null, "no pendingRewrite written");
      assert.equal(host.calls.stateWrites, 0, "processSession writes no state on the early untrusted rejection");
      // Job path: the item records the same code, still zero AI/lock/session writes.
      const runner = createJobRunner(host.ctx, store, { config: ENABLED, now: () => NOW, timeZone: () => TZ });
      const started = await runner.start({ trigger: "manual", sessionIds: ["s1"] });
      const job = await started.done;
      assert.equal(job.state, "completed");
      assert.equal(job.items.length, 1);
      assert.equal(job.items[0].state, "failed");
      assert.equal(job.items[0].error?.code, "UNTRUSTED_LIVE_CHECK");
      assert.equal(host.fakeLlm.streamCallCount, 0);
      assert.deepEqual(host.calls.lockReserve, [], "job never reserved the session lock");
      assert.deepEqual(snapshotTree(join(host.dshHome, "sessions")), beforeSnap, "job wrote no session/stage files");
      assert.equal(store.get().records.s1, undefined, "job committed no record");
      assert.deepEqual(host.lockHeld, []);
    });
  }
});

test("F-09 route resolution failure (AbortError): L1 lossless fallback, zero AI calls, lock released", async () => {
  await withHost({
    sessions: [makeSpec("s1", 40, { text: BIG_TEXT })],
    archivedSessionIds: ["s1"],
    fakeLlm: {
      resolveModelInfo: async () => {
        const error = new Error("route resolution aborted");
        error.name = "AbortError";
        throw error;
      },
    },
  }, async (host) => {
    const store = await openState(host.ctx);
    const result = await processSession(host.ctx, store, "s1", { config: ENABLED, now: () => NOW, timeZone: TZ });
    assert.ok(["completed", "skipped"].includes(result.state), `fallback result state: ${result.state}`);
    assert.equal(result.action, "lossless");
    assert.equal(host.fakeLlm.streamCallCount, 0, "stream not called when route resolution fails");
    assert.equal(host.fakeLlm.prepareCallCount, 0, "prepareCall not called when route resolution fails");
    assert.equal(store.get().pendingRewrite, null);
    const record = store.get().records.s1;
    assert.ok(record, "fallback attempt left a record");
    assert.equal(record.lastAttempt?.action, "lossless");
    assert.equal(record.lastAttempt?.level, 3);
    assert.equal(record.lastAttempt?.code, result.state === "skipped" ? "NO_GAIN" : null);
    assert.ok(host.lockHeld.length === 0, "lock released");
    assert.deepEqual(host.calls.lockReserve.map((item) => item.id), ["s1"]);
    assert.deepEqual(host.calls.lockRelease, ["s1"]);
    assert.equal(host.lockHeld.length, 0);
  });
});

test("projection cache degradation: missing cache / no requireTable / delete throws / write throws still commits", async () => {
  for (const cacheOptions of [
    { cache: "omit" },
    { cache: "no-requireTable" },
    { cacheDeleteThrows: true },
    { cacheWriteThrows: true },
  ]) {
    await withHost({
      sessions: [makeSpec("s1", 40, { text: BIG_TEXT })],
      archivedSessionIds: ["s1"],
      ...cacheOptions,
    }, async (host) => {
      const store = await openState(host.ctx);
      const result = await processSession(host.ctx, store, "s1", { config: ENABLED, now: () => NOW, timeZone: TZ });
      assert.equal(result.state, "completed", `cache options ${JSON.stringify(cacheOptions)} must not block commit`);
      assert.equal(store.get().records.s1.state, "completed");
    });
  }
});

// ---------------------------------------------------------------------------
// pendingRewrite recovery A–D (§6.4)
// ---------------------------------------------------------------------------

async function recoveryHost(options, fn) {
  return withHost({ sessions: [makeSpec("s1", 2)], archivedSessionIds: ["s1"], ...options }, fn);
}

// rev4 §6.4 whitelist: <dshHome>/archive-compression/backups/<sessionId>/<epochMs>-<uuid8>.jsonl.zstd
function validBackupPath(host, sessionId = "s1", epochMs = NOW) {
  return join(host.dshHome, "archive-compression", "backups", sessionId, `${epochMs}-${"a".repeat(8)}.jsonl.zstd`);
}

test("recovery branch A: target is the new log + still archived -> validate, cache refresh, commit newRecord, drop rollback", async () => {
  await recoveryHost({}, async (host) => {
    const plain = Buffer.from(host.readLogFor("s1").plain, "utf8");
    const pending = makePending(host, "s1", plain);
    const targetPlain = buildLosslessLog(plain);
    writeFileSync(pending.targetPath, targetPlain);
    writeFileSync(pending.rollbackPath, host.readLogFor("s1").bytes);
    host.setState({ ...INITIAL_STATE, pendingRewrite: pending });
    const store = await openState(host.ctx);
    const result = await recoverPendingRewrite(host.ctx, store, { now: NOW });
    assert.equal(result.branch, "A");
    assert.equal(result.recovered, true);
    const state = store.get();
    assert.equal(state.pendingRewrite, null);
    assert.deepEqual(state.records.s1, pending.newRecord);
    assert.equal(existsSync(pending.rollbackPath), false, "rollback file removed after commit");
    assert.ok(existsSync(pending.targetPath));
    assert.deepEqual(host.calls.cacheDeletes, ["s1"]);
    assert.equal(host.calls.cacheWrites.length, 1);
    assert.deepEqual(host.lockHeld, []);
  });
});

test("recovery branch A + unarchived during crash: do NOT commit; roll back to the original file (B) and mark failed", async () => {
  await recoveryHost({}, async (host) => {
    const originalBytes = host.readLogFor("s1").bytes;
    const plain = Buffer.from(host.readLogFor("s1").plain, "utf8");
    const pending = makePending(host, "s1", plain);
    writeFileSync(pending.targetPath, buildLosslessLog(plain));
    writeFileSync(pending.rollbackPath, originalBytes);
    host.archivedSet.delete("s1"); // user unarchived while crashed
    host.setState({ ...INITIAL_STATE, pendingRewrite: pending });
    const store = await openState(host.ctx);
    const result = await recoverPendingRewrite(host.ctx, store, { now: NOW });
    assert.equal(result.branch, "B");
    assert.equal(result.recovered, true);
    const afterBytes = host.readLogFor("s1").bytes;
    assert.equal(helperSha(afterBytes), helperSha(originalBytes), "original bytes restored");
    assert.deepEqual(logDirFiles(host, "s1").sort(), ["session.v4.jsonl.zstd"]);
    const state = store.get();
    assert.equal(state.pendingRewrite, null);
    const record = state.records.s1;
    assert.equal(record.mode, "original", "compressed record must not be committed");
    assert.equal(record.state, "failed");
    assert.equal(record.error.code, "VALIDATION_FAILED");
    assert.equal(existsSync(pending.rollbackPath), false);
  });
});

test("recovery branch B: target corrupted/missing with rollback present -> restore original, clean stage/corrupt/backup, failed record", async () => {
  await recoveryHost({}, async (host) => {
    const originalBytes = host.readLogFor("s1").bytes;
    const plain = Buffer.from(host.readLogFor("s1").plain, "utf8");
    const stagePath = host.fileFor("s1") + ".stage-abc";
    const backupPath = validBackupPath(host);
    mkdirSync(dirname(backupPath), { recursive: true });
    const pending = makePending(host, "s1", plain, {
      pending: { stagePath, backupPath },
    });
    // target corrupted, rollback holds the original
    writeFileSync(pending.targetPath, Buffer.from("corrupted-target"));
    writeFileSync(pending.rollbackPath, originalBytes);
    writeFileSync(stagePath, Buffer.from("stage"));
    writeFileSync(backupPath, Buffer.from("backup"));
    host.setState({ ...INITIAL_STATE, pendingRewrite: pending });
    const store = await openState(host.ctx);
    const result = await recoverPendingRewrite(host.ctx, store, { now: NOW });
    assert.equal(result.branch, "B");
    assert.equal(helperSha(host.readLogFor("s1").bytes), helperSha(originalBytes));
    assert.deepEqual(logDirFiles(host, "s1").sort(), ["session.v4.jsonl.zstd"]);
    assert.equal(existsSync(stagePath), false);
    assert.equal(existsSync(backupPath), false);
    assert.equal(store.get().pendingRewrite, null);
    assert.equal(store.get().records.s1.state, "failed");
  });
});

test("recovery branch C: target still original and no rollback -> clear pendingRewrite, clean stage/backup, no record written", async () => {
  await recoveryHost({}, async (host) => {
    const originalBytes = host.readLogFor("s1").bytes;
    const plain = Buffer.from(host.readLogFor("s1").plain, "utf8");
    const stagePath = host.fileFor("s1") + ".stage-abc";
    const backupPath = validBackupPath(host);
    mkdirSync(dirname(backupPath), { recursive: true });
    // Digest-mode pending so targetPlainHash (new plaintext) differs from originalPlainHash.
    const newPlain = Buffer.from('{"type":"session","version":4,"id":"s1","createdAt":1}\n', "utf8");
    const pending = makePending(host, "s1", plain, {
      pending: { stagePath, backupPath },
      targetPlain: newPlain,
      targetBytes: Buffer.from("irrelevant-target-bytes"),
      newRecord: {
        mode: "digest",
        level: 3,
        bucketKey: "2026-11",
        digest: { title: "T", summary: "s", facts: [], decisions: [], files: [], preferences: [], openItems: [] },
        digestHash: "d".repeat(64),
        chain: [{ level: 3, bucketKey: "2026-11", digestHash: "d".repeat(64), inputHash: "i".repeat(64), fileBytes: 10, plainBytes: 10, at: NOW - 1, reason: "initial", model: null }],
        lastAttempt: { bucketKey: "2026-11", level: 3, action: "digest", outcome: "completed", code: null, at: NOW - 1 },
      },
    });
    writeFileSync(stagePath, Buffer.from("stage"));
    writeFileSync(backupPath, Buffer.from("backup"));
    host.setState({ ...INITIAL_STATE, pendingRewrite: pending });
    const store = await openState(host.ctx);
    const result = await recoverPendingRewrite(host.ctx, store, { now: NOW });
    assert.equal(result.branch, "C");
    assert.equal(result.recovered, true);
    assert.equal(store.get().pendingRewrite, null);
    assert.deepEqual(store.get().records, {});
    assert.equal(existsSync(stagePath), false);
    assert.equal(existsSync(backupPath), false);
    assert.equal(helperSha(host.readLogFor("s1").bytes), helperSha(originalBytes));
  });
});

test("recovery branch D: unknown scene -> touch nothing, keep pendingRewrite, warn RECOVERY_REQUIRED; scan skips RECOVERY_REQUIRED", async () => {
  await recoveryHost({}, async (host) => {
    const plain = Buffer.from(host.readLogFor("s1").plain, "utf8");
    const pending = makePending(host, "s1", plain);
    writeFileSync(pending.targetPath, Buffer.from("totally unknown target bytes"));
    host.setState({ ...INITIAL_STATE, pendingRewrite: pending });
    const store = await openState(host.ctx);
    const beforeSnap = snapshotTree(join(host.dshHome, "sessions"));
    const result = await recoverPendingRewrite(host.ctx, store, { now: NOW });
    assert.equal(result.branch, "D");
    assert.equal(result.recovered, false);
    assert.equal(store.get().pendingRewrite?.sessionId, "s1");
    assert.deepEqual(snapshotTree(join(host.dshHome, "sessions")), beforeSnap, "branch D touches no files");
    assert.ok(host.calls.warnings.some((line) => line.includes("RECOVERY_REQUIRED")));
    const inspected = await inspectSession(host.ctx, "s1", {
      state: store.get(), now: NOW, timeZone: TZ, workspaces: host.registry.list(), archivedIds: host.registry.archivedSessionIds,
    });
    assert.equal(inspected.ok, false);
    assert.equal(inspected.reason, "RECOVERY_REQUIRED");
  });
});

test("recovery path guard: rollback outside target dir / bad prefix / unsafe session id -> branch D, no file touched", async () => {
  for (const mutate of [
    (pending) => { pending.rollbackPath = "/tmp/evil.orig-1"; },
    (pending) => { pending.rollbackPath = `${pending.targetPath}.bad-1`; },
    (pending) => { pending.stagePath = `${pending.targetPath}.bad-1`; },
    (pending) => { pending.sessionId = "../escape"; },
  ]) {
    await recoveryHost({}, async (host) => {
      const plain = Buffer.from(host.readLogFor("s1").plain, "utf8");
      const pending = makePending(host, "s1", plain);
      mutate(pending);
      host.setState({ ...INITIAL_STATE, pendingRewrite: pending });
      const store = await openState(host.ctx);
      const beforeSnap = snapshotTree(join(host.dshHome, "sessions"));
      const result = await recoverPendingRewrite(host.ctx, store, { now: NOW });
      assert.equal(result.branch, "D");
      assert.equal(store.get().pendingRewrite !== null, true);
      assert.deepEqual(snapshotTree(join(host.dshHome, "sessions")), beforeSnap);
      assert.ok(host.calls.warnings.some((line) => line.includes("RECOVERY_REQUIRED")));
    });
  }
});

test("F-08/S-P2-1 recovery whitelist negatives: backupPath outside backups/<sessionId>/<epoch>-<uuid8>, wrong session dir, bad filename, target parent != sessionId -> branch D, victim untouched, pending kept", async () => {
  const cases = [
    {
      name: "backupPath outside the sandbox backups root",
      setup(host, pending) {
        const victim = join(host.root, "victim.jsonl.zstd");
        writeFileSync(victim, Buffer.from("victim-backup-outside"));
        pending.backupPath = victim;
        return { victim, content: "victim-backup-outside" };
      },
    },
    {
      name: "backupPath in another session's directory",
      setup(host, pending) {
        const victim = join(host.dshHome, "archive-compression", "backups", "s2", `${NOW}-aaaaaaaa.jsonl.zstd`);
        mkdirSync(dirname(victim), { recursive: true });
        writeFileSync(victim, Buffer.from("victim-backup-other-session"));
        pending.backupPath = victim;
        return { victim, content: "victim-backup-other-session" };
      },
    },
    {
      name: "backupPath with a bad basename (not <epoch>-<uuid8>.jsonl.zstd)",
      setup(host, pending) {
        const victim = join(host.dshHome, "archive-compression", "backups", "s1", "backup.bin");
        mkdirSync(dirname(victim), { recursive: true });
        writeFileSync(victim, Buffer.from("victim-backup-bad-name"));
        pending.backupPath = victim;
        return { victim, content: "victim-backup-bad-name" };
      },
    },
    {
      name: "backupPath with uppercase hex / wrong pattern",
      setup(host, pending) {
        const victim = join(host.dshHome, "archive-compression", "backups", "s1", `${NOW}-ABCDEF12.jsonl.zstd`);
        mkdirSync(dirname(victim), { recursive: true });
        writeFileSync(victim, Buffer.from("victim-backup-uppercase"));
        pending.backupPath = victim;
        return { victim, content: "victim-backup-uppercase" };
      },
    },
    {
      name: "targetPath parent directory basename != pending.sessionId",
      setup(host, pending) {
        const victim = join(host.dshHome, "sessions", "slug-x", "other", "session.v4.jsonl.zstd");
        mkdirSync(dirname(victim), { recursive: true });
        writeFileSync(victim, Buffer.from("victim-target-other-dir"));
        pending.targetPath = victim;
        return { victim, content: "victim-target-other-dir" };
      },
    },
  ];
  for (const testCase of cases) {
    await recoveryHost({}, async (host) => {
      const plain = Buffer.from(host.readLogFor("s1").plain, "utf8");
      const pending = makePending(host, "s1", plain);
      const { victim, content } = testCase.setup(host, pending);
      host.setState({ ...INITIAL_STATE, pendingRewrite: pending });
      const store = await openState(host.ctx);
      const beforeSnap = snapshotTree(join(host.dshHome, "sessions"));
      const warningsBefore = host.calls.warnings.length;
      const result = await recoverPendingRewrite(host.ctx, store, { now: NOW });
      assert.equal(result.branch, "D", testCase.name);
      assert.equal(result.recovered, false, testCase.name);
      assert.equal(existsSync(victim), true, `${testCase.name}: victim file is not unlinked`);
      assert.deepEqual(readFileSync(victim), Buffer.from(content), `${testCase.name}: victim file bytes untouched`);
      assert.equal(store.get().pendingRewrite?.sessionId, "s1", `${testCase.name}: pendingRewrite kept`);
      assert.deepEqual(snapshotTree(join(host.dshHome, "sessions")), beforeSnap, `${testCase.name}: sessions tree untouched`);
      assert.ok(host.calls.warnings.slice(warningsBefore).some((line) => line.includes("RECOVERY_REQUIRED")), `${testCase.name}: RECOVERY_REQUIRED warning`);
      assert.deepEqual(host.lockHeld, [], `${testCase.name}: no lock held`);
    });
  }
});

test("recovery skips while the session lock is held (branch none, pending kept); job restart marks INTERRUPTED", async () => {
  await recoveryHost({ preLocked: ["s1"] }, async (host) => {
    const plain = Buffer.from(host.readLogFor("s1").plain, "utf8");
    const pending = makePending(host, "s1", plain);
    host.setState({ ...INITIAL_STATE, pendingRewrite: pending });
    const store = await openState(host.ctx);
    const result = await recoverPendingRewrite(host.ctx, store, { now: NOW });
    assert.equal(result.branch, "none");
    assert.equal(store.get().pendingRewrite?.sessionId, "s1");
  });
  const store = {
    state: {
      ...INITIAL_STATE,
      job: {
        id: "j1", trigger: "manual", state: "running", startedAt: NOW - 1000, finishedAt: null,
        items: [
          { sessionId: "s1", projectKey: "p", bucketKey: "2026-11", level: 3, action: "digest", state: "running" },
          { sessionId: "s2", projectKey: "p", bucketKey: "2026-11", level: 3, action: "digest", state: "pending" },
          { sessionId: "s3", projectKey: "p", bucketKey: "2026-11", level: 3, action: "digest", state: "completed" },
        ],
        totals: { total: 3, completed: 1, failed: 0, skipped: 0 },
      },
    },
    get() { return structuredClone(this.state); },
    async set(next) { this.state = structuredClone(next); },
  };
  const changed = await recoverInterruptedJob(store, NOW);
  assert.equal(changed, true);
  assert.equal(store.state.job.state, "failed");
  assert.equal(store.state.job.finishedAt, NOW);
  assert.equal(store.state.job.items[0].state, "failed");
  assert.equal(store.state.job.items[0].error.code, "INTERRUPTED");
  assert.equal(store.state.job.items[1].error.code, "INTERRUPTED");
  assert.equal(store.state.job.items[2].state, "completed");
  assert.deepEqual(store.state.job.totals, { total: 3, completed: 1, failed: 2, skipped: 0 });
  assert.equal(await recoverInterruptedJob(store, NOW), false);
});

test("buildOriginalRecord: first-failure record shape exactly matches §4.2/§5.5", () => {
  const record = buildOriginalRecord({
    sessionId: "s1",
    project: { key: "ws-a", workspaceId: "ws-a", cwd: "/p", title: "Project A" },
    header: { id: "s1", version: 4, createdAt: 123, cwd: "/p", isSeeded: false, delegationDepth: 0, agentPreset: "standard" },
    title: "T",
    activityAt: 456,
    currentHash: "h".repeat(64),
    currentFile: 100,
    currentPlain: 200,
    model: null,
    now: NOW,
    outcome: "failed",
    error: { code: "NETWORK", message: "m", at: NOW },
    lastAttempt: { bucketKey: "2026-11", level: 3, action: "digest", outcome: "failed", code: "NETWORK", at: NOW },
  });
  assert.equal(record.schema, 1);
  assert.equal(record.sessionId, "s1");
  assert.equal(record.mode, "original");
  assert.equal(record.level, 0);
  assert.equal(record.bucketKey, null);
  assert.equal(record.digest, null);
  assert.equal(record.digestHash, null);
  assert.deepEqual(record.chain, []);
  assert.equal(record.state, "failed");
  assert.equal(record.skipReason, null);
  assert.equal(record.error.code, "NETWORK");
  assert.equal(record.originalHash, "h".repeat(64));
  assert.equal(record.currentHash, "h".repeat(64));
  assert.deepEqual(record.bytes, { originalFile: 100, originalPlain: 200, currentFile: 100, currentPlain: 200, savedFile: 0, savedPlain: 0 });
  assert.equal(record.orphan, false);
  assert.equal(record.orphanAt, null);
  assert.equal(record.model, null);
  assert.equal(record.createdAt, NOW);
  assert.equal(record.updatedAt, NOW);
  assert.equal(record.header.createdAt, 123);
  const skippedRecord = buildOriginalRecord({
    sessionId: "s1", project: { key: "k", title: "T" }, header: { createdAt: 1, isSeeded: false, delegationDepth: 0 },
    title: "T", activityAt: 2, currentHash: "h".repeat(64), currentFile: 1, currentPlain: 2, model: null, now: NOW,
    outcome: "skipped", error: null,
    lastAttempt: { bucketKey: "2026-11", level: 3, action: "digest", outcome: "skipped", code: "NO_GAIN", at: NOW },
  });
  assert.equal(skippedRecord.state, "skipped");
  assert.equal(skippedRecord.skipReason, "NO_GAIN");
  assert.equal(skippedRecord.error, null);
});

test("createJob/computeTotals: running job, pending items, totals", () => {
  const job = createJob({ trigger: "manual", sessionIds: ["s1", "s2"], now: NOW });
  assert.equal(job.state, "running");
  assert.equal(job.trigger, "manual");
  assert.equal(job.startedAt, NOW);
  assert.equal(job.finishedAt, null);
  assert.equal(job.items.length, 2);
  assert.ok(job.items.every((item) => item.state === "pending" && item.action === "digest" && item.level === 0));
  assert.deepEqual(job.totals, { total: 2, completed: 0, failed: 0, skipped: 0 });
  const totals = computeTotals([
    { sessionId: "a", state: "completed" }, { sessionId: "b", state: "failed" }, { sessionId: "c", state: "skipped" }, { sessionId: "d", state: "running" },
  ]);
  assert.deepEqual(totals, { total: 4, completed: 1, failed: 1, skipped: 1 });
});

test("P0 strict digest schema: missing list keys -> INVALID_OUTPUT and zero session write", async () => {
  await withHost({
    sessions: [makeSpec("s1", 40, { text: BIG_TEXT })],
    archivedSessionIds: ["s1"],
    fakeLlm: { defaultResponse: { json: { summary: "only summary, no arrays" } } },
  }, async (host) => {
    const before = snapshotTree(join(host.dshHome, "sessions"));
    const store = await openState(host.ctx);
    const result = await processSession(host.ctx, store, "s1", { config: ENABLED, now: () => NOW, timeZone: TZ });
    assert.equal(result.state, "failed");
    assert.equal(result.code, "INVALID_OUTPUT");
    assert.deepEqual(snapshotTree(join(host.dshHome, "sessions")), before, "invalid AI output must not rewrite the log");
    assert.equal(store.get().pendingRewrite, null);
    assert.equal(store.get().records.s1.state, "failed");
    assert.equal(store.get().records.s1.error?.code, "INVALID_OUTPUT");
    assert.equal(host.fakeLlm.streamCallCount, 1);
  });
});

test("no model route: level>=2 archive gets successful L1 fallback and fallback flag", async () => {
  await withHost({
    llm: "omit",
    sessions: [makeSpec("s1", 40)],
    archivedSessionIds: ["s1"],
  }, async (host) => {
    const { events } = inflateSession(host, "s1");
    assert.ok(events.length > 8);
    const store = await openState(host.ctx);
    const result = await processSession(host.ctx, store, "s1", { config: ENABLED, now: () => NOW, timeZone: TZ });
    assert.equal(result.state, "completed");
    assert.equal(result.action, "lossless");
    assert.equal(result.level, 3);
    assert.equal(host.fakeLlm.streamCallCount, 0);
    const record = store.get().records.s1;
    assert.equal(record.mode, "lossless");
    assert.equal(record.level, 3);
    assert.equal(record.fallback, "NO_MODEL");
    assert.equal(record.digest, null);
    assert.equal(record.lastAttempt.action, "lossless");
  });
});

test("force re-digest: regenerates AI digest, increments chain, keeps generatorVersion; backup restores original", async () => {
  await withHost({
    config: KEEP_BACKUP,
    sessions: [makeSpec("s1", 40, { text: "RESTORE-ME " + pseudoRandomText(73, 6000) })],
    archivedSessionIds: ["s1"],
    fakeLlm: {
      responses: [
        digestResponse({ summary: "第一版摘要 " + pseudoRandomText(71, 500) }),
        digestResponse({ summary: "第二版短摘要" }),
      ],
    },
  }, async (host) => {
    const originalBytes = readFileSync(host.fileFor("s1"));
    const store = await openState(host.ctx);
    const first = await processSession(host.ctx, store, "s1", { config: KEEP_BACKUP, now: () => NOW, timeZone: TZ });
    assert.equal(first.state, "completed");
    const afterFirst = store.get().records.s1;
    assert.equal(afterFirst.mode, "digest");
    assert.ok(afterFirst.generatorVersion, "digest record records generator version");
    assert.equal(afterFirst.chain.length, 1);
    assert.ok(afterFirst.backupPath && existsSync(afterFirst.backupPath));
    const backupPath = afterFirst.backupPath;

    const upToDate = await processSession(host.ctx, store, "s1", { config: KEEP_BACKUP, now: () => NOW, timeZone: TZ });
    assert.equal(upToDate.state, "skipped");
    assert.equal(upToDate.code, "UP_TO_DATE");

    const forced = await processSession(host.ctx, store, "s1", { config: KEEP_BACKUP, now: () => NOW + 1000, timeZone: TZ, force: true });
    assert.equal(forced.state, "completed");
    const afterForce = store.get().records.s1;
    assert.equal(afterForce.digest?.summary, "第二版短摘要");
    assert.equal(afterForce.chain.length, 2);
    assert.equal(afterForce.chain.at(-1).reason, "force");
    assert.equal(afterForce.backupPath, backupPath, "force re-digest preserves earliest backup");
    assert.equal(host.fakeLlm.streamCallCount, 2);

    const restored = await restoreSessionFromBackup(host.ctx, store, "s1", { now: NOW + 2000 });
    assert.equal(restored.ok, true);
    assert.equal(readFileSync(host.fileFor("s1")).compare(originalBytes), 0, "restored log bytes equal original backup");
    assert.equal(store.get().records.s1, undefined, "restore removes compression record");
    assert.equal(store.get().pendingRestore, null);
    assert.ok(existsSync(backupPath), "restore keeps backup for later recovery");
  });
});

test("backup restore with no backup -> NO_BACKUP; live session -> LIVE", async () => {
  await withHost({
    sessions: [makeSpec("s1", 40, { text: BIG_TEXT }), makeSpec("s2", 40, { text: BIG_TEXT })],
    archivedSessionIds: ["s1", "s2"],
    liveSessionIds: ["s2"],
  }, async (host) => {
    const store = await openState(host.ctx);
    const none = await restoreSessionFromBackup(host.ctx, store, "s1", { now: NOW });
    assert.equal(none.ok, false);
    assert.equal(none.code, "NO_BACKUP");
    const live = await restoreSessionFromBackup(host.ctx, store, "s2", { now: NOW });
    assert.equal(live.ok, false);
    assert.equal(live.code, "LIVE");
  });
});


test("digest records persist reported AI usage in state and the plugin log", async () => {
  const usage = { inputTokens: 100, cacheReadTokens: 20, cacheWriteTokens: 3, outputTokens: 40, reasoningTokens: 7, totalTokens: 163 };
  await withHost({
    sessions: [makeSpec("s1", 40, { text: BIG_TEXT, title: "原始标题" })],
    archivedSessionIds: ["s1"],
    fakeLlm: { responses: [{ ...digestResponse(), usage }] },
  }, async (host) => {
    const store = await openState(host.ctx);
    const result = await processSession(host.ctx, store, "s1", { config: ENABLED, now: () => NOW, timeZone: TZ });
    assert.equal(result.state, "completed");
    const expected = { calls: 1, inputTokens: 100, cacheReadTokens: 20, cacheWriteTokens: 3, outputTokens: 40, reasoningTokens: 7, totalTokens: 163 };
    assert.deepEqual(store.get().records.s1.usage, expected);
    const plugin = archiveDigestRecordOf(host.readLogFor("s1").events[2]);
    assert.deepEqual(plugin.data.usage, expected);
  });
});

test("a failed AI attempt still persists its reported usage", async () => {
  const usage = { inputTokens: 12, cacheReadTokens: 3, outputTokens: 7, reasoningTokens: 2, totalTokens: 22 };
  await withHost({
    sessions: [makeSpec("s1", 40, { text: BIG_TEXT, title: "原始标题" })],
    archivedSessionIds: ["s1"],
    fakeLlm: { responses: [{ ...digestResponse(), usage, finish: { kind: "max-tokens" } }] },
  }, async (host) => {
    const store = await openState(host.ctx);
    const result = await processSession(host.ctx, store, "s1", { config: ENABLED, now: () => NOW, timeZone: TZ });
    assert.equal(result.state, "failed");
    assert.equal(result.code, "TRUNCATED");
    assert.deepEqual(store.get().records.s1.usage, {
      calls: 1, inputTokens: 12, cacheReadTokens: 3, cacheWriteTokens: 0, outputTokens: 7, reasoningTokens: 2, totalTokens: 22,
    });
  });
});

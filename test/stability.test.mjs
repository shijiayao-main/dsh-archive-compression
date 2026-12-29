// test/stability.test.mjs — design §4.6 #1–#10: second run zero AI / zero session
// writes / zero record writes, rebucket chain from previous digest canonical JSON,
// state-loss best-effort recovery from plugin record, never-cross-project prompts,
// orphan, orphan+new_content priority, first failure/NO_GAIN, dshHome fallback.
import test from "node:test";
import assert from "node:assert/strict";
import { readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { processSession, createJobRunner } from "../src/compressor.ts";
import { openState } from "../src/state.ts";
import { inspectSession, scanArchive } from "../src/scanner.ts";
import { canonicalDigestJson, digestHashOf, sha256Hex } from "../src/digest.ts";
import { archiveDigestRecordOf } from "../src/session-log.ts";
import { canonicalCwd } from "../src/policy.ts";
import { encodeSessionLog as encodeLog, decodeSessionLog as decodeLog } from "./helpers/fake-host.mjs";
import { buildArchiveHost, withIsolatedDshHome, snapshotTree, sha256Hex as helperSha } from "./helpers/fake-host.mjs";
import { digestResponse } from "./helpers/fake-llm.mjs";
import {
  NOW, TZ, DAY, ENABLED, KEEP_BACKUP, makeSpec, pseudoRandomText,
} from "./helpers/archive-fixtures.mjs";

const BIG_A = "ALPHA-ONLY-MARKER " + pseudoRandomText(11, 8000);
const BIG_B = "BETA-ONLY-MARKER " + pseudoRandomText(23, 8000);

async function withHost(options, fn) {
  return withIsolatedDshHome(async ({ root, dshHome }) => {
    const host = await buildArchiveHost({ root, dshHome, autoApply: false, config: ENABLED, ...options });
    try {
      return await fn(host);
    } finally {
      await host.dispose();
    }
  });
}

async function mount(host, config = ENABLED) {
  const store = await openState(host.ctx);
  const runner = createJobRunner(host.ctx, store, { config, now: () => host.now, timeZone: () => TZ });
  return { store, runner };
}

async function runJob(runner, sessionIds) {
  const started = await runner.start({ trigger: "manual", sessionIds });
  return started.done;
}

function scanAt(host, store, now = host.now) {
  return scanArchive(host.ctx, { state: store.get(), now, timeZone: TZ, config: ENABLED });
}

test("#1-#3 initial run then zero AI / zero session writes / zero record writes; explicit run on UP_TO_DATE is skipped", async () => {
  await withHost({
    sessions: [makeSpec("s1", 40, { text: BIG_A })],
    archivedSessionIds: ["s1"],
  }, async (host) => {
    const { store, runner } = await mount(host);
    const sessionSnapshot0 = snapshotTree(join(host.dshHome, "sessions"));
    const job1 = await runJob(runner, ["s1"]);
    assert.equal(job1.state, "completed");
    assert.equal(job1.items[0].state, "completed");
    assert.equal(host.fakeLlm.streamCallCount, 1, "aiCalls1 > 0");
    assert.notDeepEqual(snapshotTree(join(host.dshHome, "sessions")), sessionSnapshot0, "sessionFileWrites1 > 0");
    const record1 = store.get().records.s1;
    assert.equal(record1.state, "completed");
    assert.equal(record1.mode, "digest");
    // ---- reset counters ----
    host.fakeLlm.reset();
    const stateBefore = structuredClone(store.get());
    const recordsBefore = structuredClone(stateBefore.records);
    const snapBefore = snapshotTree(join(host.dshHome, "sessions"));
    const writesBefore = host.calls.stateWrites;
    // #2 scan -> no candidates, all skipped UP_TO_DATE, state unchanged, zero AI/writes
    const scan = await scanAt(host, store);
    assert.deepEqual(scan.candidates, []);
    assert.equal(scan.skipped.length, 1);
    assert.equal(scan.skipped[0].reason, "UP_TO_DATE");
    assert.equal(scan.totals.upToDate, 1);
    assert.equal(host.fakeLlm.streamCallCount, 0, "scan aiCalls === 0");
    assert.deepEqual(snapshotTree(join(host.dshHome, "sessions")), snapBefore, "scan fileWrites === 0");
    assert.equal(host.calls.stateWrites, writesBefore, "scan stateWrites === 0");
    assert.deepEqual(store.get(), stateBefore, "state unchanged by scan");
    // #3 explicit run on the already compressed session -> skipped UP_TO_DATE, zero AI, zero session writes, zero record writes
    const job2 = await runJob(runner, ["s1"]);
    assert.equal(job2.items.length, 1);
    assert.equal(job2.items[0].state, "skipped");
    assert.equal(job2.items[0].error.code, "UP_TO_DATE");
    assert.equal(host.fakeLlm.streamCallCount, 0, "run aiCalls === 0");
    assert.deepEqual(snapshotTree(join(host.dshHome, "sessions")), snapBefore, "run sessionFileWrites === 0");
    assert.deepEqual(store.get().records, recordsBefore, "recordWrites === 0");
  });
});

test("#4 rebucket 7d→30d: candidate reason rebucket; one AI call chained from previous digest canonical JSON (no raw text)", async () => {
  const activityAt = NOW - 40 * DAY;
  const now1 = activityAt + 8 * DAY; // level 2 (week)
  const now2 = NOW; // level 3 (month)
  const rawMarker = BIG_A.slice(0, 40);
  let call = 0;
  await withHost({
    sessions: [makeSpec("s1", 40, { text: BIG_A })],
    archivedSessionIds: ["s1"],
    now: now1,
    fakeLlm: {
      responses: () => {
        call += 1;
        if (call === 1) {
          return digestResponse({
            summary: "第一版摘要 " + pseudoRandomText(41, 1100),
            facts: Array.from({ length: 8 }, (_, i) => `事实${i} ` + pseudoRandomText(50 + i, 200)),
          });
        }
        return digestResponse({ summary: "第二版摘要", facts: [] });
      },
    },
  }, async (host) => {
    const { store, runner } = await mount(host);
    const storeNow = store;
    // Run 1 at now1 (level 2) via processSession directly to control now.
    const first = await processSession(host.ctx, storeNow, "s1", { config: ENABLED, now: () => now1, timeZone: TZ });
    assert.equal(first.state, "completed");
    assert.equal(first.level, 2);
    const record1 = storeNow.get().records.s1;
    assert.equal(record1.level, 2);
    assert.equal(record1.mode, "digest");
    assert.ok(record1.digest.summary.startsWith("第一版摘要"));
    assert.equal(record1.chain.length, 1);
    assert.equal(record1.chain[0].level, 2);
    assert.equal(record1.chain[0].reason, "initial");
    host.setNow(now2);
    host.fakeLlm.reset();
    // scan at now2 -> exactly one candidate: rebucket from L2 to L3
    const scan = await scanAt(host, storeNow, now2);
    assert.equal(scan.candidates.length, 1);
    const cand = scan.candidates[0];
    assert.equal(cand.sessionId, "s1");
    assert.equal(cand.reason, "rebucket");
    assert.equal(cand.level, 3);
    assert.equal(cand.action, "digest");
    assert.equal(cand.bucketKey, "2026-11");
    assert.equal(cand.blocked, null);
    // run -> exactly 1 LLM call with the old digest canonical JSON as previous digest
    const job = await runJob(runner, ["s1"]);
    assert.equal(job.state, "completed");
    assert.equal(job.items[0].state, "completed");
    assert.equal(host.fakeLlm.streamCallCount, 1, "exactly 1 LLM call for rebucket");
    const prompt = host.fakeLlm.streamOptions[0].messages[0].content[0].text;
    assert.ok(prompt.includes("【上一级摘要】"));
    assert.ok(prompt.includes(canonicalDigestJson(record1.digest)), "prompt carries previous digest canonical JSON");
    assert.ok(prompt.includes("请在此基础上按当前级别进一步压缩，不要编造新信息"));
    assert.ok(!prompt.includes(rawMarker), "raw extracted text must not be re-sent after chaining");
    const record2 = storeNow.get().records.s1;
    assert.equal(record2.level, 3);
    assert.equal(record2.bucketKey, "2026-11");
    assert.equal(record2.chain.length, 2);
    assert.equal(record2.chain[1].level, 3);
    assert.equal(record2.chain[1].reason, "rebucket");
    assert.equal(record2.chain[1].digestHash, digestHashOf(record2.digest));
    assert.equal(record2.digest.summary, "第二版摘要");
    // §D3: the rebucket plugin record embeds the complete 2-entry chain, equal to record.chain.
    const log2 = host.readLogFor("s1");
    const pluginRecord2 = archiveDigestRecordOf(log2.events[2]);
    assert.ok(pluginRecord2);
    assert.equal(pluginRecord2.data.chain.length, 2);
    assert.deepEqual(pluginRecord2.data.chain, record2.chain, "rebucket plugin record chain === record.chain (§D3)");
    // back to zero AI / zero writes
    host.fakeLlm.reset();
    const snap = snapshotTree(join(host.dshHome, "sessions"));
    const writesBefore = host.calls.stateWrites;
    const scan2 = await scanAt(host, storeNow, now2);
    assert.deepEqual(scan2.candidates, []);
    assert.equal(scan2.skipped[0].reason, "UP_TO_DATE");
    assert.equal(host.fakeLlm.streamCallCount, 0);
    assert.deepEqual(snapshotTree(join(host.dshHome, "sessions")), snap);
    assert.equal(host.calls.stateWrites, writesBefore);
  });
});

test("#5 state record deleted -> scan recovers from plugin record (UP_TO_DATE, zero AI/write); plugin record also deleted -> initial candidate", async () => {
  await withHost({
    sessions: [makeSpec("s1", 40, { text: BIG_A })],
    archivedSessionIds: ["s1"],
  }, async (host) => {
    const { store } = await mount(host);
    const result = await processSession(host.ctx, store, "s1", { config: ENABLED, now: () => NOW, timeZone: TZ });
    assert.equal(result.state, "completed");
    const recordBeforeLoss = store.get().records.s1;
    const logBeforeLoss = host.readLogFor("s1");
    const pluginBeforeLoss = archiveDigestRecordOf(logBeforeLoss.events[2]);
    assert.ok(pluginBeforeLoss);
    assert.equal(pluginBeforeLoss.data.chain.length, 1);
    assert.deepEqual(pluginBeforeLoss.data.chain, recordBeforeLoss.chain, "fresh digest plugin chain === record.chain (§D3)");
    // delete the state record
    const state = store.get();
    delete state.records.s1;
    await store.set(state);
    assert.deepEqual(store.get().records, {});
    host.fakeLlm.reset();
    const snap = snapshotTree(join(host.dshHome, "sessions"));
    const writesBefore = host.calls.stateWrites;
    // §D3: state-loss recovery from the plugin record keeps the complete chain (same as after compression).
    // Use a later now so the recovered record is not up-to-date (inspectSession returns UP_TO_DATE
    // skips without exposing the recovered record); this also proves recovery drives the next rebucket.
    const recovered = await inspectSession(host.ctx, "s1", {
      state: store.get(), now: NOW + 60 * DAY, timeZone: TZ,
      workspaces: host.registry.list(), archivedIds: host.registry.archivedSessionIds,
    });
    assert.equal(recovered.ok, true);
    assert.equal(recovered.session.recovered, true);
    assert.equal(recovered.session.classification.reason, "rebucket");
    assert.equal(recovered.session.classification.level, 4);
    assert.deepEqual(recovered.session.record.chain, recordBeforeLoss.chain, "recovered record chain preserves the complete chain (§D3)");
    assert.deepEqual(recovered.session.record.chain, pluginBeforeLoss.data.chain, "recovered chain equals the plugin record chain");
    const scan = await scanAt(host, store);
    assert.deepEqual(scan.candidates, [], "recovered record makes the session up to date");
    assert.equal(scan.skipped.length, 1);
    assert.equal(scan.skipped[0].reason, "UP_TO_DATE");
    assert.equal(host.fakeLlm.streamCallCount, 0);
    assert.deepEqual(snapshotTree(join(host.dshHome, "sessions")), snap);
    assert.equal(host.calls.stateWrites, writesBefore, "recovery is read-only");
    assert.deepEqual(store.get().records, {}, "scan does not write recovered records into state");
    // Simulate a format migration dropping the plugin record: remove seq2 from the log.
    const log = host.readLogFor("s1");
    const events = log.events.filter((event) => event.type !== "plugin:archive-compression/digest");
    assert.equal(events.length, 2);
    writeFileSync(host.fileFor("s1"), encodeLog(log.header, events));
    const scan2 = await scanAt(host, store);
    assert.equal(scan2.skipped.length, 0);
    assert.equal(scan2.candidates.length, 1);
    assert.equal(scan2.candidates[0].sessionId, "s1");
    assert.equal(scan2.candidates[0].reason, "initial");
    assert.equal(scan2.candidates[0].level, 3);
    assert.equal(host.fakeLlm.streamCallCount, 0, "scan never calls AI");
  });
});

test("#6 never cross project: same bucket+level in two projects -> independent prompts with only their own project/content", async () => {
  await withHost({
    sessions: [
      makeSpec("s1", 40, { text: BIG_A, workspaceId: "ws-a", title: "A 会话" }),
      makeSpec("s2", 40, { text: BIG_B, workspaceId: "ws-b", title: "B 会话" }),
    ],
    workspaces: [
      { id: "ws-a", title: "Project Alpha", sessionIds: ["s1"] },
      { id: "ws-b", title: "Project Beta", sessionIds: ["s2"] },
    ],
    archivedSessionIds: ["s1", "s2"],
  }, async (host) => {
    const { store, runner } = await mount(host);
    const job = await runJob(runner, ["s1", "s2"]);
    assert.equal(job.state, "completed");
    assert.equal(host.fakeLlm.streamCallCount, 2, "one AI call per session (separate units)");
    const promptA = host.fakeLlm.streamOptions[0].messages[0].content[0].text;
    const promptB = host.fakeLlm.streamOptions[1].messages[0].content[0].text;
    assert.ok(promptA.includes("项目：Project Alpha"));
    assert.ok(promptA.includes("ALPHA-ONLY-MARKER"));
    assert.ok(!promptA.includes("BETA-ONLY-MARKER"));
    assert.ok(!promptA.includes("Project Beta"));
    assert.ok(promptB.includes("项目：Project Beta"));
    assert.ok(promptB.includes("BETA-ONLY-MARKER"));
    assert.ok(!promptB.includes("ALPHA-ONLY-MARKER"));
    assert.ok(!promptB.includes("Project Alpha"));
    const records = store.get().records;
    assert.equal(records.s1.project.key, "ws-a");
    assert.equal(records.s2.project.key, "ws-b");
    assert.equal(records.s1.bucketKey, "2026-11");
    assert.equal(records.s2.bucketKey, "2026-11");
    assert.notEqual(records.s1.project.key, records.s2.project.key);
  });
});

test("#7 orphan-only: workspace removed -> candidate orphan; run migrates to cwd key, orphan=true, chain reason orphan; then UP_TO_DATE", async () => {
  let call = 0;
  await withHost({
    sessions: [makeSpec("s1", 40, { text: BIG_A, workspaceId: "ws-a" })],
    workspaces: [{ id: "ws-a", title: "Project Alpha", sessionIds: ["s1"] }],
    archivedSessionIds: ["s1"],
    fakeLlm: {
      responses: () => {
        call += 1;
        if (call === 1) {
          return digestResponse({
            summary: "旧摘要 " + pseudoRandomText(61, 1100),
            facts: Array.from({ length: 8 }, (_, i) => `事实${i} ` + pseudoRandomText(70 + i, 200)),
          });
        }
        return digestResponse({ summary: "孤儿重摘要", facts: [] });
      },
    },
  }, async (host) => {
    const { store } = await mount(host);
    const first = await processSession(host.ctx, store, "s1", { config: ENABLED, now: () => NOW, timeZone: TZ });
    assert.equal(first.state, "completed");
    const record1 = store.get().records.s1;
    assert.equal(record1.project.key, "ws-a");
    // workspace disappears from the registry (content unchanged)
    host.registry.list().length = 0;
    const scan = await scanAt(host, store);
    assert.equal(scan.candidates.length, 1);
    assert.equal(scan.candidates[0].reason, "orphan");
    assert.equal(scan.candidates[0].action, "digest");
    assert.equal(scan.candidates[0].level, 3);
    host.fakeLlm.reset();
    const orphanRun = await processSession(host.ctx, store, "s1", { config: ENABLED, now: () => NOW, timeZone: TZ });
    assert.equal(orphanRun.state, "completed");
    assert.equal(orphanRun.action, "digest");
    assert.equal(host.fakeLlm.streamCallCount, 1);
    const prompt = host.fakeLlm.streamOptions[0].messages[0].content[0].text;
    assert.ok(prompt.includes("【上一级摘要】"));
    assert.ok(prompt.includes(canonicalDigestJson(record1.digest)));
    const header = host.readLogFor("s1").header;
    const record2 = store.get().records.s1;
    assert.equal(record2.project.key, `cwd:${canonicalCwd(header.cwd)}`);
    assert.equal(record2.project.workspaceId, undefined);
    assert.equal(record2.orphan, true);
    assert.equal(typeof record2.orphanAt, "number");
    assert.equal(record2.chain.length, 2);
    assert.equal(record2.chain[1].reason, "orphan");
    const scan2 = await scanAt(host, store);
    assert.equal(scan2.candidates.length, 0);
    assert.equal(scan2.skipped[0].reason, "UP_TO_DATE");
    assert.equal(host.fakeLlm.streamCallCount, 1, "no repeated orphan AI");
  });
});

test("#8 orphan + new_content: new_content wins; prompt carries new content, project migrates, chain reason new_content, currentHash=new hash", async () => {
  await withHost({
    sessions: [makeSpec("s1", 40, { text: BIG_A, workspaceId: "ws-a" })],
    workspaces: [{ id: "ws-a", title: "Project Alpha", sessionIds: ["s1"] }],
    archivedSessionIds: ["s1"],
  }, async (host) => {
    const { store } = await mount(host);
    const first = await processSession(host.ctx, store, "s1", { config: ENABLED, now: () => NOW, timeZone: TZ });
    assert.equal(first.state, "completed");
    const header = host.readLogFor("s1").header;
    const activityAt = NOW - 40 * DAY;
    // unarchive + continue the conversation: new plaintext content with a unique marker
    const newEvents = [
      {
        type: "user/message", seq: 0, time: activityAt, surfaceOp: "append",
        data: { content: [{ type: "text", text: "NEW-CONTENT-MARKER " + BIG_A }], source: { kind: "user" }, role: "user", id: "new-msg" },
      },
      {
        type: "assistant/message", seq: 1, time: activityAt,
        data: { content: [{ type: "text", text: "reply " + pseudoRandomText(31, 3000) }], role: "assistant", id: "new-reply" },
      },
    ];
    const newBytes = encodeLog(header, newEvents);
    writeFileSync(host.fileFor("s1"), newBytes);
    const newPlainHash = helperSha(decodeLog(newBytes).plain);
    // workspace disappears at the same time
    host.registry.list().length = 0;
    const scan = await scanAt(host, store);
    assert.equal(scan.candidates.length, 1);
    assert.equal(scan.candidates[0].reason, "new_content", "new_content takes priority over orphan-only");
    host.fakeLlm.reset();
    const run = await processSession(host.ctx, store, "s1", { config: ENABLED, now: () => NOW, timeZone: TZ });
    assert.equal(run.state, "completed");
    assert.equal(host.fakeLlm.streamCallCount, 1);
    const prompt = host.fakeLlm.streamOptions[0].messages[0].content[0].text;
    assert.ok(prompt.includes("NEW-CONTENT-MARKER"), "prompt contains the new conversation content");
    assert.ok(!prompt.includes("【上一级摘要】"), "must not take the orphan-only previous-digest path");
    const record = store.get().records.s1;
    assert.equal(record.project.key, `cwd:${canonicalCwd(header.cwd)}`);
    assert.equal(record.orphan, true);
    // §4.5/rev4 F-07: successful new_content resets the chain to only this run's entry.
    assert.equal(record.chain.length, 1, "new_content success resets chain to [this entry]");
    assert.equal(record.chain[0].reason, "new_content");
    assert.equal(record.chain[0].level, 3);
    assert.equal(record.originalHash, newPlainHash, "new_content resets originalHash to the current plaintext hash");
    assert.equal(record.currentHash, helperSha(host.readLogFor("s1").plain));
    assert.equal(record.currentHash, helperSha(decodeLog(host.readLogFor("s1").bytes).plain));
    const pluginRecord = archiveDigestRecordOf(host.readLogFor("s1").events[2]);
    assert.ok(pluginRecord);
    assert.equal(pluginRecord.data.chain.length, 1);
    assert.deepEqual(pluginRecord.data.chain, record.chain, "plugin record chain matches the reset chain");
    const scan2 = await scanAt(host, store);
    assert.equal(scan2.candidates.length, 0);
    assert.equal(scan2.skipped[0].reason, "UP_TO_DATE");
  });
});

test("#9 first failure -> scan marks retry (no repeated AI on scan), next run succeeds and enters mode digest; first NO_GAIN -> next scan UP_TO_DATE with no repeated AI", async () => {
  let failFirst = true;
  await withHost({
    sessions: [makeSpec("s1", 40, { text: BIG_A }), makeSpec("s2", 40)],
    archivedSessionIds: ["s1", "s2"],
    fakeLlm: {
      responses: () => {
        if (failFirst) {
          failFirst = false;
          return { finish: { kind: "error", failure: { code: "AUTH", message: "no credential" } } };
        }
        return digestResponse();
      },
    },
  }, async (host) => {
    const { store } = await mount(host);
    // s1's first AI call fails with AUTH; s2 (tiny) then gets a valid digest and hits NO_GAIN.
    const r1 = await processSession(host.ctx, store, "s1", { config: ENABLED, now: () => NOW, timeZone: TZ });
    assert.equal(r1.state, "failed");
    assert.equal(r1.code, "AUTH");
    const r2 = await processSession(host.ctx, store, "s2", { config: ENABLED, now: () => NOW, timeZone: TZ });
    assert.equal(r2.state, "skipped");
    assert.equal(r2.code, "NO_GAIN");
    assert.equal(host.fakeLlm.streamCallCount, 2, "one NO_GAIN AI call + one failed AI call");
    const records = store.get().records;
    assert.equal(records.s1.mode, "original");
    assert.equal(records.s1.state, "failed");
    assert.equal(records.s1.level, 0);
    assert.equal(records.s1.bucketKey, null);
    assert.equal(records.s1.digest, null);
    assert.deepEqual(records.s1.chain, []);
    assert.equal(records.s2.mode, "original");
    assert.equal(records.s2.state, "skipped");
    assert.equal(records.s2.skipReason, "NO_GAIN");
    assert.equal(records.s2.level, 0);
    assert.deepEqual(records.s2.chain, []);
    // scan does not call AI: s1 -> retry, s2 -> UP_TO_DATE
    host.fakeLlm.reset();
    const scan = await scanAt(host, store);
    assert.equal(host.fakeLlm.streamCallCount, 0);
    assert.equal(scan.candidates.length, 1);
    assert.equal(scan.candidates[0].sessionId, "s1");
    assert.equal(scan.candidates[0].reason, "retry");
    assert.equal(scan.candidates[0].level, 3);
    assert.equal(scan.candidates[0].action, "digest");
    assert.equal(scan.skipped.length, 1);
    assert.equal(scan.skipped[0].sessionId, "s2");
    assert.equal(scan.skipped[0].reason, "UP_TO_DATE");
    // retry succeeds -> mode digest
    const retry = await processSession(host.ctx, store, "s1", { config: ENABLED, now: () => NOW, timeZone: TZ });
    assert.equal(retry.state, "completed");
    assert.equal(host.fakeLlm.streamCallCount, 1);
    assert.equal(store.get().records.s1.mode, "digest");
    assert.equal(store.get().records.s1.state, "completed");
    assert.equal(store.get().records.s1.chain[0].reason, "retry");
    // zero further AI/writes
    host.fakeLlm.reset();
    const scan2 = await scanAt(host, store);
    assert.equal(scan2.candidates.length, 0);
    assert.equal(host.fakeLlm.streamCallCount, 0);
    assert.ok(scan2.skipped.every((item) => item.reason === "UP_TO_DATE"));
  });
});

test("F-02a NO_GAIN with existing digest record + new_content: resets to original baseline, scan UP_TO_DATE, zero AI repeat, older-level rebucket prompt uses current log (no old digest)", async () => {
  let calls = 0;
  await withHost({
    sessions: [makeSpec("s1", 40, { text: BIG_A, workspaceId: "ws-a" })],
    workspaces: [{ id: "ws-a", title: "Project Alpha", sessionIds: ["s1"] }],
    archivedSessionIds: ["s1"],
    fakeLlm: {
      responses: () => {
        calls += 1;
        return calls === 1
          ? digestResponse({ summary: "OLD-DIGEST-MARKER-UNIQUE " + pseudoRandomText(81, 200) })
          : digestResponse();
      },
    },
  }, async (host) => {
    const { store } = await mount(host);
    const first = await processSession(host.ctx, store, "s1", { config: ENABLED, now: () => NOW, timeZone: TZ });
    assert.equal(first.state, "completed");
    assert.equal(first.action, "digest");
    const record1 = store.get().records.s1;
    assert.equal(record1.mode, "digest");
    const header = host.readLogFor("s1").header;
    const activityAt = NOW - 40 * DAY;
    // Content changed: tiny new conversation content (digest target will be larger -> NO_GAIN).
    host.writeLogFor("s1", header, [
      {
        type: "user/message", seq: 0, time: activityAt, surfaceOp: "append",
        data: { content: [{ type: "text", text: "NEW-TINY-MARKER" }], source: { kind: "user" }, role: "user", id: "new-tiny" },
      },
    ]);
    const newPlain = host.readLogFor("s1").plain;
    const newBytes = host.readLogFor("s1").bytes;
    const newPlainHash = helperSha(newPlain);
    host.fakeLlm.reset();
    const noGain = await processSession(host.ctx, store, "s1", { config: ENABLED, now: () => NOW, timeZone: TZ });
    assert.equal(noGain.state, "skipped");
    assert.equal(noGain.code, "NO_GAIN");
    assert.equal(host.fakeLlm.streamCallCount, 1, "AI target computed once before NO_GAIN");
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
    assert.equal(record.originalHash, newPlainHash, "originalHash = new plaintext hash");
    assert.equal(record.currentHash, newPlainHash, "currentHash = new plaintext hash");
    assert.equal(record.bytes.originalFile, newBytes.length, "bytes baseline = current file bytes");
    assert.equal(record.bytes.currentFile, newBytes.length);
    assert.equal(record.bytes.originalPlain, Buffer.byteLength(newPlain, "utf8"), "bytes baseline = current plain bytes");
    assert.equal(record.bytes.currentPlain, Buffer.byteLength(newPlain, "utf8"));
    assert.equal(record.bytes.savedFile, 0);
    assert.equal(record.bytes.savedPlain, 0);
    assert.equal(record.createdAt, record1.createdAt, "createdAt is preserved");
    assert.equal(record.project.key, "ws-a");
    assert.deepEqual(record.lastAttempt, { bucketKey: "2026-11", level: 3, action: "digest", outcome: "skipped", code: "NO_GAIN", at: NOW });
    // scan -> UP_TO_DATE (NO_GAIN lastAttempt is for this plan), explicit run -> zero AI/zero write.
    let scan = await scanAt(host, store);
    assert.equal(scan.candidates.length, 0);
    assert.equal(scan.skipped[0].reason, "UP_TO_DATE");
    host.fakeLlm.reset();
    const stateBeforeRepeat = structuredClone(store.get());
    const snapBeforeRepeat = snapshotTree(join(host.dshHome, "sessions"));
    const repeat = await processSession(host.ctx, store, "s1", { config: ENABLED, now: () => NOW, timeZone: TZ });
    assert.equal(repeat.state, "skipped");
    assert.equal(repeat.code, "UP_TO_DATE");
    assert.equal(host.fakeLlm.streamCallCount, 0, "no repeated AI");
    assert.deepEqual(store.get(), stateBeforeRepeat, "no record write on UP_TO_DATE");
    assert.deepEqual(snapshotTree(join(host.dshHome, "sessions")), snapBeforeRepeat, "no session file write on UP_TO_DATE");
    // Older level: candidate rebucket; prompt feeds the CURRENT log extraction, never the old digest.
    const now2 = activityAt + 100 * DAY;
    scan = await scanAt(host, store, now2);
    assert.equal(scan.candidates.length, 1);
    assert.equal(scan.candidates[0].reason, "rebucket");
    assert.equal(scan.candidates[0].level, 4);
    assert.equal(scan.candidates[0].action, "digest");
    host.fakeLlm.reset();
    const rebucketRun = await processSession(host.ctx, store, "s1", { config: ENABLED, now: () => now2, timeZone: TZ });
    assert.equal(host.fakeLlm.streamCallCount, 1);
    const prompt = host.fakeLlm.streamOptions[0].messages[0].content[0].text;
    assert.ok(prompt.includes("NEW-TINY-MARKER"), "prompt carries the current extracted content");
    assert.ok(!prompt.includes("OLD-DIGEST-MARKER-UNIQUE"), "old digest text is not reused");
    assert.ok(!prompt.includes(canonicalDigestJson(record1.digest)), "old digest canonical JSON is not reused");
    assert.ok(!prompt.includes("【上一级摘要】"), "no previous-digest input block");
    assert.equal(rebucketRun.state, "skipped");
    assert.equal(rebucketRun.code, "NO_GAIN");
    assert.equal(rebucketRun.level, 4);
    assert.equal(store.get().records.s1.lastAttempt.bucketKey, scan.candidates[0].bucketKey);
    const scanAfter = await scanAt(host, store, now2);
    assert.equal(scanAfter.candidates.length, 0);
    assert.equal(scanAfter.skipped[0].reason, "UP_TO_DATE");
  });
});

test("F-02b NO_GAIN with existing digest record + orphan-only: project migrates to cwd, effective digest/level/bucket/chain/bytes preserved, lastAttempt=plan, then UP_TO_DATE", async () => {
  let calls = 0;
  await withHost({
    sessions: [makeSpec("s1", 40, { text: BIG_A, workspaceId: "ws-a" })],
    workspaces: [{ id: "ws-a", title: "Project Alpha", sessionIds: ["s1"] }],
    archivedSessionIds: ["s1"],
    fakeLlm: {
      responses: () => {
        calls += 1;
        if (calls === 1) return digestResponse();
        return digestResponse({
          summary: "孤儿重试 " + pseudoRandomText(88, 1200),
          facts: Array.from({ length: 8 }, (_, i) => `事实${i} ` + pseudoRandomText(90 + i, 200)),
        });
      },
    },
  }, async (host) => {
    const { store } = await mount(host);
    const first = await processSession(host.ctx, store, "s1", { config: ENABLED, now: () => NOW, timeZone: TZ });
    assert.equal(first.state, "completed");
    const record1 = store.get().records.s1;
    assert.equal(record1.mode, "digest");
    const header = host.readLogFor("s1").header;
    // Workspace disappears; content is unchanged (orphan-only).
    host.registry.list().length = 0;
    let scan = await scanAt(host, store);
    assert.equal(scan.candidates.length, 1);
    assert.equal(scan.candidates[0].reason, "orphan");
    assert.equal(scan.candidates[0].action, "digest");
    assert.equal(scan.candidates[0].level, 3);
    host.fakeLlm.reset();
    const noGain = await processSession(host.ctx, store, "s1", { config: ENABLED, now: () => NOW, timeZone: TZ });
    assert.equal(noGain.state, "skipped");
    assert.equal(noGain.code, "NO_GAIN");
    assert.equal(host.fakeLlm.streamCallCount, 1, "orphan retry computed an AI target and hit NO_GAIN");
    const record2 = store.get().records.s1;
    assert.equal(record2.project.key, `cwd:${canonicalCwd(header.cwd)}`);
    assert.equal(record2.project.workspaceId, undefined);
    assert.equal(record2.orphan, true);
    assert.equal(record2.orphanAt, NOW);
    assert.equal(record2.level, record1.level, "effective level preserved");
    assert.equal(record2.bucketKey, record1.bucketKey, "effective bucketKey preserved");
    assert.equal(record2.mode, "digest", "effective mode preserved");
    assert.deepEqual(record2.digest, record1.digest, "effective digest preserved");
    assert.equal(record2.digestHash, record1.digestHash);
    assert.deepEqual(record2.chain, record1.chain, "chain preserved");
    assert.equal(record2.currentHash, record1.currentHash, "currentHash unchanged");
    assert.equal(record2.originalHash, record1.originalHash, "originalHash unchanged");
    assert.deepEqual(record2.bytes, record1.bytes, "bytes unchanged");
    assert.equal(record2.createdAt, record1.createdAt);
    assert.equal(record2.state, "skipped");
    assert.equal(record2.skipReason, "NO_GAIN");
    assert.equal(record2.error, null);
    assert.deepEqual(record2.lastAttempt, { bucketKey: record1.bucketKey, level: record1.level, action: "digest", outcome: "skipped", code: "NO_GAIN", at: NOW });
    scan = await scanAt(host, store);
    assert.equal(scan.candidates.length, 0);
    assert.equal(scan.skipped[0].reason, "UP_TO_DATE");
    host.fakeLlm.reset();
    const stateBefore = structuredClone(store.get());
    const snapBefore = snapshotTree(join(host.dshHome, "sessions"));
    const repeat = await processSession(host.ctx, store, "s1", { config: ENABLED, now: () => NOW, timeZone: TZ });
    assert.equal(repeat.state, "skipped");
    assert.equal(repeat.code, "UP_TO_DATE");
    assert.equal(host.fakeLlm.streamCallCount, 0, "no repeated AI");
    assert.deepEqual(store.get(), stateBefore);
    assert.deepEqual(snapshotTree(join(host.dshHome, "sessions")), snapBefore);
  });
});

test("F-02c NO_GAIN with existing digest record + new_content + orphan: both converge (reset baseline AND cwd project/orphan), lastAttempt=plan, then UP_TO_DATE", async () => {
  await withHost({
    sessions: [makeSpec("s1", 40, { text: BIG_A, workspaceId: "ws-a" })],
    workspaces: [{ id: "ws-a", title: "Project Alpha", sessionIds: ["s1"] }],
    archivedSessionIds: ["s1"],
  }, async (host) => {
    const { store } = await mount(host);
    const first = await processSession(host.ctx, store, "s1", { config: ENABLED, now: () => NOW, timeZone: TZ });
    assert.equal(first.state, "completed");
    const record1 = store.get().records.s1;
    assert.equal(record1.mode, "digest");
    const header = host.readLogFor("s1").header;
    const activityAt = NOW - 40 * DAY;
    host.writeLogFor("s1", header, [
      {
        type: "user/message", seq: 0, time: activityAt, surfaceOp: "append",
        data: { content: [{ type: "text", text: "NEW-TINY-MARKER" }], source: { kind: "user" }, role: "user", id: "new-tiny" },
      },
    ]);
    const newPlain = host.readLogFor("s1").plain;
    const newBytes = host.readLogFor("s1").bytes;
    const newPlainHash = helperSha(newPlain);
    host.registry.list().length = 0;
    host.fakeLlm.reset();
    const noGain = await processSession(host.ctx, store, "s1", { config: ENABLED, now: () => NOW, timeZone: TZ });
    assert.equal(noGain.state, "skipped");
    assert.equal(noGain.code, "NO_GAIN");
    const record = store.get().records.s1;
    // Reset baseline.
    assert.equal(record.mode, "original");
    assert.equal(record.level, 0);
    assert.equal(record.bucketKey, null);
    assert.equal(record.digest, null);
    assert.equal(record.digestHash, null);
    assert.deepEqual(record.chain, []);
    assert.equal(record.originalHash, newPlainHash);
    assert.equal(record.currentHash, newPlainHash);
    assert.equal(record.bytes.originalFile, newBytes.length);
    assert.equal(record.bytes.currentFile, newBytes.length);
    assert.equal(record.bytes.originalPlain, Buffer.byteLength(newPlain, "utf8"));
    assert.equal(record.bytes.currentPlain, Buffer.byteLength(newPlain, "utf8"));
    // Project migrated to cwd + orphan flags in the same convergence.
    assert.equal(record.project.key, `cwd:${canonicalCwd(header.cwd)}`);
    assert.equal(record.project.workspaceId, undefined);
    assert.equal(record.orphan, true);
    assert.equal(record.orphanAt, NOW);
    assert.equal(record.createdAt, record1.createdAt);
    assert.equal(record.state, "skipped");
    assert.equal(record.skipReason, "NO_GAIN");
    assert.equal(record.error, null);
    assert.deepEqual(record.lastAttempt, { bucketKey: "2026-11", level: 3, action: "digest", outcome: "skipped", code: "NO_GAIN", at: NOW });
    const scan = await scanAt(host, store);
    assert.equal(scan.candidates.length, 0);
    assert.equal(scan.skipped[0].reason, "UP_TO_DATE");
    host.fakeLlm.reset();
    const stateBefore = structuredClone(store.get());
    const snapBefore = snapshotTree(join(host.dshHome, "sessions"));
    const repeat = await processSession(host.ctx, store, "s1", { config: ENABLED, now: () => NOW, timeZone: TZ });
    assert.equal(repeat.state, "skipped");
    assert.equal(repeat.code, "UP_TO_DATE");
    assert.equal(host.fakeLlm.streamCallCount, 0);
    assert.deepEqual(store.get(), stateBefore);
    assert.deepEqual(snapshotTree(join(host.dshHome, "sessions")), snapBefore);
  });
});

test("#10 dshHome fallback and isolation: DSH_HOME unset falls back to ../../.. (sandbox home); env set uses env; backup/state paths inside sandbox", async () => {
  // ① DSH_HOME unset: resolveDshHome falls back ../../.. from the log path -> sandbox home
  await withHost({
    sessions: [makeSpec("s1", 40, { text: BIG_A })],
    archivedSessionIds: ["s1"],
    config: KEEP_BACKUP,
  }, async (host) => {
    const saved = process.env.DSH_HOME;
    delete process.env.DSH_HOME;
    try {
      const store = await openState(host.ctx);
      const scan = await scanAt(host, store);
      assert.equal(scan.candidates.length, 1);
      assert.equal(scan.candidates[0].reason, "initial");
      assert.equal(scan.skipped.length, 0);
      const result = await processSession(host.ctx, store, "s1", { config: KEEP_BACKUP, now: () => NOW, timeZone: TZ });
      assert.equal(result.state, "completed");
      const backupDir = join(host.dshHome, "archive-compression", "backups", "s1");
      assert.equal(readdirSync(backupDir).length, 1);
      assert.ok(backupDir.startsWith(host.dshHome));
      assert.equal(host.state.pendingRewrite, null);
    } finally {
      process.env.DSH_HOME = saved;
    }
  });
  // ② DSH_HOME set to the sandbox home: same behavior, every path stays inside the sandbox
  await withHost({
    sessions: [makeSpec("s1", 40, { text: BIG_A })],
    archivedSessionIds: ["s1"],
    config: KEEP_BACKUP,
  }, async (host) => {
    assert.equal(process.env.DSH_HOME, host.dshHome);
    const store = await openState(host.ctx);
    const scan = await scanAt(host, store);
    assert.equal(scan.candidates.length, 1);
    assert.equal(scan.candidates[0].reason, "initial");
    const result = await processSession(host.ctx, store, "s1", { config: KEEP_BACKUP, now: () => NOW, timeZone: TZ });
    assert.equal(result.state, "completed");
    const backupDir = join(host.dshHome, "archive-compression", "backups", "s1");
    assert.equal(readdirSync(backupDir).length, 1);
    assert.ok(host.fileFor("s1").startsWith(host.dshHome));
  });
});

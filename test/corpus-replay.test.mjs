// test/corpus-replay.test.mjs — W3-A spike ① / design §9.4 acceptance run on
// READ-ONLY corpus copies in an isolated DSH_HOME, using the real official
// JSONL persistence provider for stat/open/read/reserveDeletion and the real
// format catalog for validation:
//   Stage 1: each archived sample (S10/S11/S12) at now_i = activityAt + 2d
//            -> L1 lossless (no AI), official validation, real byte gain.
//   Stage 2: now = 2026-12-29T12:00:00Z -> all three rebucket to L3 AI digest
//            (fake LLM; aiSizeEffectUnverified), official validation.
//   Second run: all UP_TO_DATE, zero AI, zero session/record writes.
//   Independent initial subcase: fresh corpus copy at now -> reason "initial".
//   Isolation: real DSH_HOME fingerprint unchanged, .swarm/corpus hash unchanged,
//   result table printed as CORPUS_REPLAY_RESULT (NOT written under verify dir).
//   Clean clones without .swarm/corpus replay the same assertions against the
//   self-contained synthetic v4 corpus from helpers/synthetic-corpus.mjs.
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import {
  buildArchiveHost, deepClone, realPluginWritableFingerprint, sha256Hex, snapshotTree, waitUntil,
  withIsolatedDshHome,
} from "./helpers/fake-host.mjs";
import { mountOfficialJsonl, validateOfficialLog } from "./helpers/official-reader.mjs";
import {
  ARCHIVED_ACTIVITY, CORPUS_ROOT, DAY_MS, archivedSamples, copyCorpusTo, corpusAvailable, hashCorpus,
  installCorpusHome, readManifest,
} from "./helpers/corpus.mjs";
import { ENABLED } from "./helpers/archive-fixtures.mjs";
import { scanArchive } from "../src/scanner.ts";
import {
  archiveDigestRecordOf, decodeSessionLog, resolveDshHome, scanZstdFrames,
} from "../src/session-log.ts";

// Deterministic bucket math: the suite host runs Asia/Shanghai; pin it so the
// replay does not depend on the machine locale.
const TZ = "Asia/Shanghai";
process.env.TZ = TZ;

const NOW2 = Date.parse("2026-12-29T12:00:00.000Z");
const ARCHIVED_IDS = ["S10", "S11", "S12"];
// Local (Asia/Shanghai) day buckets at now_i = activityAt + 2 days.
const STAGE1_BUCKET = { S10: "2026-11-20", S11: "2026-11-26", S12: "2026-11-24" };
const STAGE2_BUCKET = "2026-11";

function round2(value) {
  return Math.round(value * 100) / 100;
}

function sampleById(manifest, sampleId) {
  const sample = manifest.samples.find((item) => item.sample_id === sampleId);
  assert.ok(sample, `corpus manifest is missing ${sampleId}`);
  return sample;
}

function workspaceListOf(workspace) {
  return Object.entries(workspace.tables?.workspaces ?? {}).map(([id, value]) => ({
    id,
    ...(typeof value.title === "string" ? { title: value.title } : {}),
    ...(Array.isArray(value.sessionIds) ? { sessionIds: [...value.sessionIds] } : {}),
  }));
}

function metadataFor(manifest) {
  const metadata = {};
  for (const sample of archivedSamples(manifest)) {
    const activity = ARCHIVED_ACTIVITY[sample.session_id];
    assert.ok(activity, `${sample.sample_id}: ARCHIVED_ACTIVITY entry`);
    metadata[sample.session_id] = { blank: false, lastPromptAt: activity.activityAt };
  }
  return metadata;
}

async function runJob(host, sessionIds, label) {
  const response = await host.run(sessionIds);
  assert.equal(response.status, 202, `${label}: run accepted (${response.text})`);
  assert.equal(response.body.ok, true);
  const jobId = response.body.job.id;
  const job = await waitUntil(() => {
    const stateJob = host.state?.job;
    if (!stateJob || stateJob.id !== jobId) return null;
    if (stateJob.state === "running") return null;
    return stateJob;
  }, { timeout: 30000, interval: 10, label: `${label}: job ${jobId}` });
  assert.equal(job.state, "completed", `${label}: job completed`);
  return job;
}

async function buildReplayHost({ root, dshHome, corpusDir }) {
  const manifest = readManifest(corpusDir);
  const installed = installCorpusHome(corpusDir, dshHome);
  const { service } = await mountOfficialJsonl(join(dshHome, "sessions"));
  const host = await buildArchiveHost({
    root,
    dshHome,
    config: ENABLED,
    sessions: [],
    workspaces: workspaceListOf(installed.workspace),
    archivedSessionIds: installed.archivedSessionIds,
    metadata: metadataFor(manifest),
    persistenceOverride: service,
    sessionData: "omit",
    autoApply: true,
    now: NOW2,
  });
  return { host, manifest, archivedSessionIds: installed.archivedSessionIds };
}

test("corpus replay S10/S11/S12: L1 at now_i, L3 fake-AI digest at now, second run UP_TO_DATE, official validation", async (t) => {
  const realCorpusPresent = corpusAvailable(CORPUS_ROOT);
  const realCorpusBefore = realCorpusPresent ? hashCorpus(CORPUS_ROOT) : null;
  await withIsolatedDshHome(async ({ root, dshHome, realHome, before }) => {
    const { dir: corpusDir, hashes: copyHashBefore, source: corpusSource } = copyCorpusTo(root);
    t.diagnostic(`corpus source: ${corpusSource}${corpusSource === "synthetic" ? " (private .swarm/corpus absent; self-contained synthetic v4 fixture)" : ""}`);
    const { host, manifest } = await buildReplayHost({ root, dshHome, corpusDir });
    const rows = [];
    try {
      // --- Stage 1: L1 lossless for each sample at now_i = activityAt + 2d ----
      for (const sampleId of ARCHIVED_IDS) {
        const sample = sampleById(manifest, sampleId);
        const activity = ARCHIVED_ACTIVITY[sample.session_id];
        const now_i = activity.activityAt + 2 * DAY_MS;
        host.setNow(now_i);
        const targetPath = join(dshHome, sample.copied_path);
        assert.equal(resolveDshHome(targetPath), resolve(dshHome), `${sampleId}: log resolves inside sandbox DSH_HOME`);

        const scan = await scanArchive(host.ctx, { state: host.state, now: now_i, config: ENABLED, timeZone: TZ });
        const candidate = scan.candidates.find((item) => item.sessionId === sample.session_id);
        assert.ok(candidate, `${sampleId}: level-1 candidate at now_i (candidates=${scan.candidates.length})`);
        assert.equal(candidate.reason, "initial", `${sampleId}: L1 reason`);
        assert.equal(candidate.level, 1, `${sampleId}: L1 level`);
        assert.equal(candidate.action, "lossless", `${sampleId}: L1 action`);
        assert.equal(candidate.bucketKey, STAGE1_BUCKET[sampleId], `${sampleId}: L1 day bucket`);
        assert.equal(candidate.blocked, null, `${sampleId}: L1 not blocked`);
        assert.equal(candidate.activityAt, activity.activityAt, `${sampleId}: activityAt matches P46`);

        const originalBytes = readFileSync(targetPath);
        assert.equal(originalBytes.length, sample.size_bytes, `${sampleId}: sandbox log starts as corpus copy`);
        assert.equal(typeof candidate.beforeBytes, "number", `${sampleId}: L1 candidate beforeBytes is numeric (§D5)`);
        assert.equal(candidate.beforeBytes, originalBytes.length, `${sampleId}: L1 candidate beforeBytes = current file bytes (§D5)`);
        const originalDecoded = decodeSessionLog(originalBytes);
        assert.equal(sha256Hex(originalDecoded.plain), sample.uncompressed_sha256);
        const originalPlainBytes = originalDecoded.plain.length;
        const aiBefore = host.fakeLlm.streamCallCount;

        const l1Job = await runJob(host, [sample.session_id], `${sampleId} L1`);
        const l1Item = l1Job.items.find((item) => item.sessionId === sample.session_id);
        assert.equal(l1Item.state, "completed", `${sampleId}: L1 job item completed`);
        assert.equal(l1Item.action, "lossless");
        assert.equal(l1Item.level, 1);
        assert.equal(l1Item.error, undefined);
        assert.equal(l1Item.beforeBytes, originalBytes.length);
        assert.equal(host.fakeLlm.streamCallCount, aiBefore, `${sampleId}: L1 makes zero AI calls`);

        const l1Record = host.state.records[sample.session_id];
        assert.ok(l1Record, `${sampleId}: L1 record committed`);
        assert.equal(l1Record.state, "completed");
        assert.equal(l1Record.level, 1);
        assert.equal(l1Record.mode, "lossless");
        assert.equal(l1Record.bucketKey, STAGE1_BUCKET[sampleId]);
        assert.equal(l1Record.originalHash, sample.uncompressed_sha256);
        assert.equal(l1Record.currentHash, sample.uncompressed_sha256);
        assert.equal(l1Record.bytes.originalFile, originalBytes.length);
        assert.equal(l1Record.bytes.originalPlain, originalPlainBytes);
        assert.equal(l1Record.chain.length, 1);
        assert.equal(l1Record.chain[0].level, 1);
        assert.equal(l1Record.chain[0].reason, "initial");
        assert.equal(l1Record.chain[0].bucketKey, STAGE1_BUCKET[sampleId]);
        assert.equal(l1Record.chain[0].digestHash, null);

        const l1Bytes = readFileSync(targetPath);
        assert.ok(l1Bytes.length < originalBytes.length, `${sampleId}: L1 shrinks real log (${originalBytes.length} -> ${l1Bytes.length})`);
        assert.equal(l1Item.afterBytes, l1Bytes.length);
        assert.equal(l1Record.bytes.currentFile, l1Bytes.length);
        assert.equal(l1Record.bytes.savedFile, originalBytes.length - l1Bytes.length);
        assert.equal(l1Record.bytes.currentPlain, originalPlainBytes, `${sampleId}: L1 plaintext byte count unchanged`);
        const l1Decoded = decodeSessionLog(l1Bytes);
        assert.equal(l1Decoded.events.length, sample.line_count - 1);
        assert.equal(sha256Hex(l1Decoded.plain), sample.uncompressed_sha256);
        assert.equal(scanZstdFrames(l1Bytes).frames.length, 2, `${sampleId}: L1 rebuild has 2 frames`);
        assert.equal(scanZstdFrames(originalBytes).frames.length > 2, true, `${sampleId}: original corpus log had many frames`);

        const l1Official = await validateOfficialLog(join(dshHome, "sessions"), sample.project_slug, sample.session_id);
        assert.equal(l1Official.catalog.read.status, "current", `${sampleId}: L1 official catalog status`);
        assert.equal(l1Official.stat.formatStatus, "current");
        assert.equal(l1Official.stat.header.version, 4);
        assert.equal(l1Official.stat.sizeBytes, l1Bytes.length);
        assert.equal(l1Official.events.length, sample.line_count - 1);
        assert.equal(l1Official.inheritedEventCount, 0);

        rows.push({
          sample: sampleId,
          sessionId: sample.session_id,
          sessionIdShort: sample.session_id.slice(0, 8),
          projectSlug: sample.project_slug,
          level: 1,
          bucketKey: STAGE1_BUCKET[sampleId],
          action: "lossless",
          reason: "initial",
          originalBytes: originalBytes.length,
          currentBytes: l1Bytes.length,
          savedBytes: originalBytes.length - l1Bytes.length,
          savedPct: round2(((originalBytes.length - l1Bytes.length) / originalBytes.length) * 100),
          aiCalls: 0,
          llmMode: "fake",
          aiSizeEffectUnverified: false,
          chain: l1Record.chain,
          officialValidation: {
            catalog: l1Official.catalog.read.status,
            providerFormatStatus: l1Official.stat.formatStatus,
            eventCount: l1Official.events.length,
          },
          l1: {
            level: 1,
            bucketKey: STAGE1_BUCKET[sampleId],
            bytes: l1Bytes.length,
            savedBytes: originalBytes.length - l1Bytes.length,
            savedPct: round2(((originalBytes.length - l1Bytes.length) / originalBytes.length) * 100),
            aiCalls: 0,
          },
        });
      }
      assert.equal(host.fakeLlm.streamCallCount, 0, "stage 1 (L1 only) used zero AI calls");

      // --- Stage 2: fixed now 2026-12-29T12:00:00Z -> rebucket L3 digest ------
      host.setNow(NOW2);
      const scan2 = await scanArchive(host.ctx, { state: host.state, now: NOW2, config: ENABLED, timeZone: TZ });
      assert.equal(scan2.disabled, false);
      assert.equal(scan2.llm.available, true, "fake LLM route available");
      const expectedIds = ARCHIVED_IDS.map((id) => sampleById(manifest, id).session_id).sort();
      assert.deepEqual(scan2.candidates.map((item) => item.sessionId), expectedIds, "stage 2 candidates are exactly S10/S11/S12");
      assert.equal(scan2.totals.candidates, 3);
      assert.equal(scan2.totals.digest, 3);
      assert.equal(scan2.totals.lossless, 0);
      assert.equal(scan2.totals.record, 0);
      assert.equal(scan2.totals.skipped, 6, "6 archived ids missing from the corpus -> MISSING_LOG");
      assert.equal(scan2.totals.upToDate, 0);
      assert.equal(scan2.skipped.length, 6);
      for (const skip of scan2.skipped) assert.equal(skip.reason, "MISSING_LOG");
      assert.ok(scan2.skipped.every((item) => !expectedIds.includes(item.sessionId)));

      for (const sampleId of ARCHIVED_IDS) {
        const sample = sampleById(manifest, sampleId);
        const candidate = scan2.candidates.find((item) => item.sessionId === sample.session_id);
        assert.ok(candidate, `${sampleId}: stage 2 candidate`);
        assert.equal(candidate.reason, "rebucket", `${sampleId}: stage 2 reason (not initial)`);
        assert.equal(candidate.level, 3, `${sampleId}: month bucket -> L3`);
        assert.equal(candidate.action, "digest", `${sampleId}: stage 2 action`);
        assert.equal(candidate.bucketKey, STAGE2_BUCKET, `${sampleId}: stage 2 month bucket`);
        assert.equal(candidate.blocked, null, `${sampleId}: fake LLM available -> not blocked`);

        const candidateBeforeRun = scan2.candidates.find((item) => item.sessionId === sample.session_id);
        const targetPath = join(dshHome, sample.copied_path);
        const beforeBytes = readFileSync(targetPath).length;
        assert.equal(typeof candidateBeforeRun.beforeBytes, "number", `${sampleId}: L3 candidate beforeBytes is numeric (§D5)`);
        assert.equal(candidateBeforeRun.beforeBytes, beforeBytes, `${sampleId}: L3 candidate beforeBytes = current (L1) file bytes (§D5)`);
        const aiBefore = host.fakeLlm.streamCallCount;
        const job = await runJob(host, [sample.session_id], `${sampleId} L3`);
        const item = job.items.find((entry) => entry.sessionId === sample.session_id);
        assert.equal(item.state, "completed", `${sampleId}: L3 job item completed`);
        assert.equal(item.action, "digest");
        assert.equal(item.level, 3);
        assert.equal(item.error, undefined);
        const aiCalls = host.fakeLlm.streamCallCount - aiBefore;
        assert.ok(aiCalls >= 1, `${sampleId}: digest made at least one fake AI call`);

        const record = host.state.records[sample.session_id];
        assert.equal(record.state, "completed");
        assert.equal(record.level, 3);
        assert.equal(record.mode, "digest");
        assert.equal(record.bucketKey, STAGE2_BUCKET);
        assert.equal(record.originalHash, sample.uncompressed_sha256, `${sampleId}: originalHash still the corpus plaintext hash`);
        assert.equal(record.bytes.originalFile, sample.size_bytes, `${sampleId}: originalFile baseline preserved from L1`);
        assert.ok(record.digest, `${sampleId}: digest committed`);
        assert.equal(record.chain.length, 2, `${sampleId}: chain has L1 + L3 entries`);
        assert.equal(record.chain[0].level, 1);
        assert.equal(record.chain[0].reason, "initial");
        assert.equal(record.chain[1].level, 3);
        assert.equal(record.chain[1].reason, "rebucket");
        assert.equal(record.chain[1].digestHash, record.digestHash);
        assert.equal(record.chain[1].bucketKey, STAGE2_BUCKET);
        assert.equal(record.chain[1].inputHash.length, 64);

        const afterBytes = readFileSync(targetPath);
        assert.ok(afterBytes.length < beforeBytes, `${sampleId}: digest shrinks the L1 log (${beforeBytes} -> ${afterBytes.length})`);
        assert.equal(record.bytes.currentFile, afterBytes.length);
        assert.equal(record.bytes.savedFile, sample.size_bytes - afterBytes.length);
        const afterDecoded = decodeSessionLog(afterBytes);
        assert.equal(afterDecoded.events.length, 3);
        assert.deepEqual(
          afterDecoded.events.map((event) => `${event.type}:${event.seq}`),
          ["user/message:0", "session/title:1", "plugin:archive-compression/digest:2"],
        );

        const official = await validateOfficialLog(join(dshHome, "sessions"), sample.project_slug, sample.session_id);
        assert.equal(official.catalog.read.status, "current", `${sampleId}: digest log passes strict catalog`);
        assert.equal(official.stat.formatStatus, "current");
        assert.equal(official.stat.header.version, 4);
        assert.equal(official.stat.header.id, sample.session_id);
        assert.equal(official.stat.sizeBytes, afterBytes.length);
        assert.equal(official.events.length, 3);
        assert.equal(official.inheritedEventCount, 0);
        const pluginRecord = archiveDigestRecordOf(official.events[2]);
        assert.ok(pluginRecord, `${sampleId}: digest plugin record readable from official read`);
        assert.equal(pluginRecord.data.sessionId, sample.session_id);
        assert.equal(pluginRecord.data.originalHash, sample.uncompressed_sha256);
        assert.equal(pluginRecord.data.level, 3);
        assert.equal(pluginRecord.data.bucketKey, STAGE2_BUCKET);
        assert.equal(pluginRecord.data.digestHash, record.digestHash);
        // §D3: plugin record embeds the full chain including the new L3 entry, equal to record.chain.
        assert.equal(pluginRecord.data.chain.length, 2, `${sampleId}: plugin record chain includes L1 + L3 entries`);
        assert.deepEqual(pluginRecord.data.chain, record.chain, `${sampleId}: plugin record data.chain deepEquals record.chain (§D3)`);

        const row = rows.find((entry) => entry.sample === sampleId);
        assert.ok(row, `${sampleId}: stage-1 row exists`);
        row.level = 3;
        row.bucketKey = STAGE2_BUCKET;
        row.action = "digest";
        row.reason = "rebucket";
        row.currentBytes = afterBytes.length;
        row.savedBytes = sample.size_bytes - afterBytes.length;
        row.savedPct = round2(((sample.size_bytes - afterBytes.length) / sample.size_bytes) * 100);
        row.aiCalls = aiCalls;
        row.llmMode = "fake";
        row.aiSizeEffectUnverified = true;
        row.chain = record.chain;
        row.officialValidation = {
          catalog: official.catalog.read.status,
          providerFormatStatus: official.stat.formatStatus,
          eventCount: official.events.length,
          eventTypes: official.events.map((event) => event.type),
        };
      }

      // --- Second run at the same fixed now: everything UP_TO_DATE ------------
      const sessionsBefore = snapshotTree(join(dshHome, "sessions"));
      const recordsBefore = deepClone(host.state.records);
      const aiBeforeSecond = host.fakeLlm.streamCallCount;
      const stateWritesBefore = host.calls.stateWrites;
      const scan3 = await scanArchive(host.ctx, { state: host.state, now: NOW2, config: ENABLED, timeZone: TZ });
      assert.equal(scan3.candidates.length, 0, "second scan has no candidates");
      assert.equal(scan3.totals.candidates, 0);
      assert.equal(scan3.totals.skipped, 9, "3 UP_TO_DATE + 6 MISSING_LOG");
      assert.equal(scan3.totals.upToDate, 3);
      for (const sampleId of ARCHIVED_IDS) {
        const id = sampleById(manifest, sampleId).session_id;
        assert.equal(scan3.skipped.find((entry) => entry.sessionId === id)?.reason, "UP_TO_DATE", `${sampleId}: second scan UP_TO_DATE`);
      }
      const secondJob = await runJob(host, expectedIds, "second run");
      for (const item of secondJob.items) {
        assert.equal(item.state, "skipped", `${item.sessionId}: second run skipped`);
        assert.equal(item.error?.code, "UP_TO_DATE", `${item.sessionId}: second run UP_TO_DATE`);
      }
      assert.equal(host.fakeLlm.streamCallCount, aiBeforeSecond, "second run makes zero AI calls");
      assert.deepEqual(snapshotTree(join(dshHome, "sessions")), sessionsBefore, "second run writes zero session files");
      assert.deepEqual(host.state.records, recordsBefore, "second run writes zero records");
      assert.ok(host.calls.stateWrites > stateWritesBefore, "only job bookkeeping writes happen");

      // --- Live subagent samples (not archived) are never scanned --------------
      const liveSubagents = manifest.samples
        .filter((sample) => sample.archive_state === "live")
        .map((sample) => ({ sample, decoded: decodeSessionLog(readFileSync(join(corpusDir, sample.copied_path))) }))
        .filter(({ decoded }) => decoded.header.origin === "subagent" || (decoded.header.delegationDepth ?? 0) > 0);
      assert.equal(liveSubagents.length, 4, "4 subagent live samples in the corpus");
      for (const { sample } of liveSubagents) {
        assert.ok(!host.archivedSet.has(sample.session_id), `${sample.sample_id}: subagent sample is not archived`);
        assert.ok(!scan3.candidates.some((entry) => entry.sessionId === sample.session_id));
        assert.ok(!scan3.skipped.some((entry) => entry.sessionId === sample.session_id));
      }
      // Temporarily put one subagent session into the archived set -> ORIGIN_UNSUPPORTED skip.
      const probe = liveSubagents[0].sample;
      host.archivedSet.add(probe.session_id);
      const probeScan = await scanArchive(host.ctx, { state: host.state, now: NOW2, config: ENABLED, timeZone: TZ });
      host.archivedSet.delete(probe.session_id);
      assert.equal(probeScan.skipped.find((entry) => entry.sessionId === probe.session_id)?.reason, "ORIGIN_UNSUPPORTED");

      // --- Isolation / corpus integrity evidence -------------------------------
      assert.deepEqual(hashCorpus(corpusDir), copyHashBefore, "sandbox corpus copy is byte-identical after replay");
      const copyDigest = sha256Hex(JSON.stringify(copyHashBefore));
      if (corpusSource === "real") {
        assert.deepEqual(hashCorpus(CORPUS_ROOT), realCorpusBefore, "real .swarm/corpus is unchanged");
      } else {
        assert.equal(realCorpusPresent, false, "synthetic fallback only runs when the corpus root is absent");
        assert.equal(corpusAvailable(CORPUS_ROOT), false, "synthetic fallback does not materialize a corpus at CORPUS_ROOT");
      }
      const realDigest = realCorpusBefore === null ? null : sha256Hex(JSON.stringify(realCorpusBefore));
      const realAfter = realPluginWritableFingerprint(realHome);
      assert.deepEqual(realAfter.entries, before.entries, "real DSH_HOME plugin-writable paths unchanged");

      const result = {
        generatedAt: NOW2,
        timeZone: TZ,
        corpus: {
          source: corpusSource,
          syntheticFixture: corpusSource === "synthetic",
          root: CORPUS_ROOT,
          copy: corpusDir,
          sampleCount: manifest.samples.length,
          archivedSamples: ARCHIVED_IDS,
          copyHashUnchanged: true,
          copyHashDigest: copyDigest,
          realCorpusPresent,
          realCorpusHashUnchanged: corpusSource === "real" ? true : null,
          realCorpusHashDigest: realDigest,
        },
        envIsolation: {
          dshHome,
          realHome: realHome ?? null,
          realHomeFingerprintBefore: before.entries,
          realHomeFingerprintAfter: realAfter.entries,
          unchanged: JSON.stringify(before.entries) === JSON.stringify(realAfter.entries),
        },
        llm: { mode: "fake", aiSizeEffectUnverified: true },
        rows,
      };
      // Result table is printed for capture and kept inside the sandbox (not under .expert-team).
      writeFileSync(join(root, "corpus-replay-result.json"), JSON.stringify(result, null, 2));
      console.log("CORPUS_REPLAY_RESULT " + JSON.stringify(result));
    } finally {
      await host.dispose();
    }
  });
});

test("independent initial subcase: fresh corpus copy at now=2026-12-29T12:00Z reports reason=initial (no disjunction)", async () => {
  await withIsolatedDshHome(async ({ root, dshHome }) => {
    const { dir: corpusDir } = copyCorpusTo(root);
    const { host, manifest } = await buildReplayHost({ root, dshHome, corpusDir });
    try {
      host.setNow(NOW2);
      const scan = await scanArchive(host.ctx, { state: host.state, now: NOW2, config: ENABLED, timeZone: TZ });
      assert.equal(scan.disabled, false);
      assert.equal(scan.candidates.length, 3, "fresh copy at fixed now -> exactly 3 candidates");
      for (const sampleId of ARCHIVED_IDS) {
        const sample = sampleById(manifest, sampleId);
        const candidate = scan.candidates.find((item) => item.sessionId === sample.session_id);
        assert.ok(candidate, `${sampleId}: initial candidate`);
        assert.equal(candidate.reason, "initial", `${sampleId}: fresh copy reason is initial`);
        assert.equal(candidate.level, 3, `${sampleId}: level 3`);
        assert.equal(candidate.action, "digest", `${sampleId}: digest action`);
        assert.equal(candidate.bucketKey, STAGE2_BUCKET, `${sampleId}: month bucket`);
        assert.equal(candidate.blocked, null);
      }
      assert.equal(scan.totals.skipped, 6);
      assert.ok(scan.skipped.every((entry) => entry.reason === "MISSING_LOG"));
    } finally {
      await host.dispose();
    }
  });
});

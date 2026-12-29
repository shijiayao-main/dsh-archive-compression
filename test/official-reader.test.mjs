// test/official-reader.test.mjs — W3-A spike ①: official JSONL persistence provider
// + official session format catalog (validation "current", recovery "strict")
// validate real corpus logs, L1-rebuilt logs and digest logs; negative fixtures
// prove the official reader rejects malformed logs.
import test from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import zlib from "node:zlib";
import { withIsolatedDshHome, sha256Hex } from "./helpers/fake-host.mjs";
import {
  mountOfficialJsonl, catalogValidate, validateOfficialLog, providerRead,
} from "./helpers/official-reader.mjs";
import {
  CORPUS_ROOT, ARCHIVED_ACTIVITY, copyCorpusTo, corpusAvailable, hashCorpus, readManifest, readCorpusSample,
} from "./helpers/corpus.mjs";
import {
  buildLosslessLog, buildDigestLog, decodeSessionLog, scanZstdFrames, archiveDigestRecordOf,
} from "../src/session-log.ts";
import { digestHashOf, canonicalDigestJson, renderDigestText } from "../src/digest.ts";

const NOW = Date.parse("2026-12-29T12:00:00.000Z");
const ARCHIVED_IDS = ["S10", "S11", "S12"];
const LIVE_IDS = ["S01", "S02"];
const DIGEST = {
  title: "归档压缩验证",
  summary: "完成了归档压缩的验证。",
  facts: ["事实一", "事实二"],
  decisions: ["决定一"],
  files: ["src/session-log.ts"],
  preferences: [],
  openItems: ["遗留项"],
};
const PROJECT_KEY = "ws-test";
const BUCKET_KEY = "2026-11";

function sampleById(manifest, sampleId) {
  const sample = manifest.samples.find((item) => item.sample_id === sampleId);
  assert.ok(sample, `corpus manifest is missing ${sampleId}`);
  return sample;
}

function decodedOfCorpusSample(corpusDir, sample) {
  const bytes = readCorpusSample(sample, corpusDir).bytes;
  return { bytes, decoded: decodeSessionLog(bytes) };
}

test("corpus samples S01/S02/S10/S11/S12 validate with the official format catalog + JSONL provider", async (t) => {
  await withIsolatedDshHome(async ({ root }) => {
    const { dir, source } = copyCorpusTo(root);
    t.diagnostic(`corpus source: ${source}${source === "synthetic" ? " (private .swarm/corpus absent; self-contained synthetic v4 fixture)" : ""}`);
    const manifest = readManifest(dir);
    const sessionsRoot = join(dir, "sessions");
    const before = hashCorpus(dir);

    const { service } = await mountOfficialJsonl(sessionsRoot);
    for (const name of ["stat", "open", "list", "reserveDeletion"]) {
      assert.equal(typeof service[name], "function", `official provider exposes ${name}()`);
    }

    for (const sampleId of [...LIVE_IDS, ...ARCHIVED_IDS]) {
      const sample = sampleById(manifest, sampleId);
      const result = await validateOfficialLog(sessionsRoot, sample.project_slug, sample.session_id);
      assert.equal(result.catalog.read.status, "current", `${sampleId}: catalog readHeader status`);
      assert.equal(result.stat.formatStatus, "current", `${sampleId}: provider stat formatStatus`);
      assert.equal(result.stat.header.version, 4, `${sampleId}: header version`);
      assert.equal(result.stat.header.id, sample.session_id, `${sampleId}: header id`);
      assert.equal(result.stat.sizeBytes, sample.size_bytes, `${sampleId}: stat.sizeBytes matches manifest`);
      assert.equal(result.stat.location.kind, "jsonl");
      assert.ok(result.stat.location.path.endsWith(join(sample.project_slug, sample.session_id, "session.v4.jsonl.zstd")));
      assert.equal(result.events.length, sample.line_count - 1, `${sampleId}: event count = line_count - 1`);
      assert.equal(result.inheritedEventCount, 0, `${sampleId}: inheritedEventCount`);
      assert.equal(sha256Hex(result.decoded.plain), sample.uncompressed_sha256, `${sampleId}: plaintext sha256 matches manifest`);
      assert.ok(result.decoded.plain.length > 0, `${sampleId}: plaintext decoded`);
      for (let index = 0; index < result.events.length; index += 1) {
        assert.equal(result.events[index].seq, index, `${sampleId}: dense seq at ${index}`);
      }
      assert.equal(result.eventTypes.length, result.events.length);
    }

    // read-only validation must not alter the corpus copy.
    assert.deepEqual(hashCorpus(dir), before, "official validation leaves the corpus copy byte-identical");
    if (source === "real") {
      assert.deepEqual(hashCorpus(CORPUS_ROOT), before, "the real .swarm/corpus is untouched");
    } else {
      assert.equal(corpusAvailable(CORPUS_ROOT), false, "synthetic fallback leaves the real corpus root absent/untouched");
    }
  });
});

test("L1 rebuild of real archived logs shrinks bytes, preserves plaintext sha256/header/events, and validates officially", async () => {
  await withIsolatedDshHome(async ({ root }) => {
    const { dir } = copyCorpusTo(root);
    const manifest = readManifest(dir);
    const outputRoot = join(root, "l1-sessions");
    const gains = {};
    for (const sampleId of ARCHIVED_IDS) {
      const sample = sampleById(manifest, sampleId);
      const { bytes, decoded } = decodedOfCorpusSample(dir, sample);
      const rebuilt = buildLosslessLog(decoded.plain);
      assert.ok(rebuilt.length < bytes.length, `${sampleId}: L1 must shrink (${bytes.length} -> ${rebuilt.length})`);
      const reDecoded = decodeSessionLog(rebuilt);
      assert.equal(reDecoded.headerLine, decoded.headerLine, `${sampleId}: header line preserved`);
      assert.equal(reDecoded.events.length, decoded.events.length, `${sampleId}: event count preserved`);
      assert.equal(sha256Hex(reDecoded.plain), sample.uncompressed_sha256, `${sampleId}: plaintext sha256 preserved`);
      assert.equal(sha256Hex(reDecoded.plain), sha256Hex(decoded.plain));
      // 2 checksummed zstd frames: header frame (single line) + body frame.
      assert.equal(scanZstdFrames(rebuilt).frames.length, 2, `${sampleId}: L1 rebuild is exactly 2 frames`);

      const targetDir = join(outputRoot, sample.project_slug, sample.session_id);
      mkdirSync(targetDir, { recursive: true });
      const targetPath = join(targetDir, "session.v4.jsonl.zstd");
      writeFileSync(targetPath, rebuilt);

      const official = await validateOfficialLog(outputRoot, sample.project_slug, sample.session_id);
      assert.equal(official.catalog.read.status, "current");
      assert.equal(official.stat.formatStatus, "current");
      assert.equal(official.stat.sizeBytes, rebuilt.length);
      assert.equal(official.events.length, sample.line_count - 1, `${sampleId}: official read sees the same event count`);
      assert.equal(official.header.id, sample.session_id);
      assert.equal(official.inheritedEventCount, 0);
      assert.equal(sha256Hex(official.decoded.plain), sample.uncompressed_sha256);
      assert.equal(scanZstdFrames(readFileSync(targetPath)).frames.length, 2);

      gains[sampleId] = {
        originalBytes: bytes.length,
        l1Bytes: rebuilt.length,
        savedBytes: bytes.length - rebuilt.length,
        savedPct: Number((((bytes.length - rebuilt.length) / bytes.length) * 100).toFixed(2)),
      };
    }
    for (const sampleId of ARCHIVED_IDS) {
      assert.ok(gains[sampleId].savedBytes > 0, `${sampleId}: positive L1 gain`);
    }
    console.log("OFFICIAL_L1_GAINS " + JSON.stringify(gains));
  });
});

test("buildDigestLog output validates with official catalog + provider and exposes the digest plugin record", async () => {
  await withIsolatedDshHome(async ({ root }) => {
    const { dir } = copyCorpusTo(root);
    const manifest = readManifest(dir);
    const outputRoot = join(root, "digest-sessions");
    const digestRows = {};
    let idCounter = 0;
    for (const sampleId of ARCHIVED_IDS) {
      const sample = sampleById(manifest, sampleId);
      const activity = ARCHIVED_ACTIVITY[sample.session_id];
      assert.ok(activity, `${sampleId}: ARCHIVED_ACTIVITY entry`);
      const { bytes, decoded } = decodedOfCorpusSample(dir, sample);
      const originalPlainHash = sha256Hex(decoded.plain);
      const inputHash = "i".repeat(64);
      const built = buildDigestLog({
        header: decoded.header,
        headerLine: decoded.headerLineBuffer,
        sessionId: sample.session_id,
        projectKey: PROJECT_KEY,
        bucketKey: BUCKET_KEY,
        level: 3,
        digest: DIGEST,
        originalHash: originalPlainHash,
        inputHash,
        chain: [],
        activityAt: activity.activityAt,
        model: { provider: "test", model: "fake" },
        processedAt: NOW,
        originalFile: bytes.length,
        originalPlain: decoded.plain.length,
        idFactory: () => {
          idCounter += 1;
          return `00000000-0000-4000-8000-${String(idCounter).padStart(12, "0")}`;
        },
      });
      assert.ok(built.targetBytes.length < bytes.length, `${sampleId}: digest log smaller than original`);
      const builtDecoded = decodeSessionLog(built.targetBytes);
      assert.equal(builtDecoded.headerLine, decoded.headerLine, `${sampleId}: header line preserved`);
      assert.deepEqual(
        builtDecoded.events.map((event) => `${event.type}:${event.seq}`),
        ["user/message:0", "session/title:1", "plugin:archive-compression/digest:2"],
      );

      const targetDir = join(outputRoot, sample.project_slug, sample.session_id);
      mkdirSync(targetDir, { recursive: true });
      const targetPath = join(targetDir, "session.v4.jsonl.zstd");
      writeFileSync(targetPath, built.targetBytes);
      assert.deepEqual(readFileSync(targetPath), built.targetBytes);

      const official = await validateOfficialLog(outputRoot, sample.project_slug, sample.session_id);
      assert.equal(official.catalog.read.status, "current", `${sampleId}: catalog accepts digest log`);
      assert.equal(official.stat.formatStatus, "current");
      assert.equal(official.stat.header.version, 4);
      assert.equal(official.stat.header.id, sample.session_id);
      assert.equal(official.stat.sizeBytes, built.targetBytes.length);
      assert.equal(official.events.length, 3);
      assert.deepEqual(official.events.map((event) => event.seq), [0, 1, 2]);
      assert.deepEqual(official.eventTypes, ["user/message:0", "session/title:1", "plugin:archive-compression/digest:2"]);
      assert.equal(official.inheritedEventCount, 0);

      const message = official.events[0];
      assert.equal(message.data.source.kind, "user");
      assert.equal(message.time, activity.activityAt);
      assert.equal(message.data.content[0].type, "text");
      assert.equal(message.data.content[0].text, renderDigestText(DIGEST, 3));
      assert.ok(message.data.content[0].text.includes("【归档压缩摘要】"));
      const title = official.events[1];
      assert.equal(title.data.title, DIGEST.title);
      assert.equal(title.time, activity.activityAt);

      const pluginRecord = archiveDigestRecordOf(official.events[2]);
      assert.ok(pluginRecord, `${sampleId}: digest plugin record is readable via archiveDigestRecordOf`);
      assert.equal(pluginRecord.data.sessionId, sample.session_id);
      assert.equal(pluginRecord.data.originalHash, originalPlainHash);
      assert.equal(pluginRecord.data.originalHash, sample.uncompressed_sha256);
      assert.equal(pluginRecord.data.inputHash, inputHash);
      assert.equal(pluginRecord.data.projectKey, PROJECT_KEY);
      assert.equal(pluginRecord.data.bucketKey, BUCKET_KEY);
      assert.equal(pluginRecord.data.level, 3);
      assert.equal(pluginRecord.data.digestHash, digestHashOf(DIGEST));
      assert.deepEqual(pluginRecord.data.digest, DIGEST);
      assert.equal(pluginRecord.data.bytes.originalFile, bytes.length);
      assert.equal(pluginRecord.data.bytes.originalPlain, decoded.plain.length);
      assert.equal(pluginRecord.data.processedAt, NOW);

      digestRows[sampleId] = {
        originalBytes: bytes.length,
        digestBytes: built.targetBytes.length,
        savedBytes: bytes.length - built.targetBytes.length,
        savedPct: Number((((bytes.length - built.targetBytes.length) / bytes.length) * 100).toFixed(2)),
        originalPlainBytes: decoded.plain.length,
        digestPlainBytes: builtDecoded.plain.length,
        events: official.eventTypes,
        digestHash: pluginRecord.data.digestHash,
        canonicalDigestJson: canonicalDigestJson(DIGEST),
      };
    }
    console.log("OFFICIAL_DIGEST_ROWS " + JSON.stringify(digestRows));
  });
});

test("negative: header frame carrying header + event is rejected by the official provider", async () => {
  await withIsolatedDshHome(async ({ root }) => {
    const { dir } = copyCorpusTo(root);
    const manifest = readManifest(dir);
    const sample = sampleById(manifest, "S01");
    const { decoded } = decodedOfCorpusSample(dir, sample);
    const bodyLine = Buffer.from(`${JSON.stringify(decoded.events[0])}\n`, "utf8");
    const bytes = zlib.zstdCompressSync(Buffer.concat([decoded.headerLineBuffer, bodyLine]));
    const negRoot = join(root, "neg-header-frame");
    const targetDir = join(negRoot, sample.project_slug, sample.session_id);
    mkdirSync(targetDir, { recursive: true });
    writeFileSync(join(targetDir, "session.v4.jsonl.zstd"), bytes);

    await assert.rejects(
      () => providerRead(negRoot, sample.project_slug, sample.session_id),
      /first frame|header frame|corrupt Zstandard/i,
    );
    assert.throws(() => decodeSessionLog(bytes), /首帧必须是恰好一行 header/);
  });
});

test("negative: seq gap is rejected by the strict catalog and the official provider", async () => {
  await withIsolatedDshHome(async ({ root }) => {
    const { dir } = copyCorpusTo(root);
    const manifest = readManifest(dir);
    const sample = sampleById(manifest, "S01");
    const { decoded } = decodedOfCorpusSample(dir, sample);
    const gapEvents = [
      decoded.events[0],
      {
        type: "session/title",
        seq: 5,
        time: decoded.events[0].time,
        data: { title: "gap", messageSeqs: [], source: { kind: "user" } },
      },
    ];
    await assert.rejects(() => catalogValidate(decoded.header, gapEvents), /seq gap/i);
    const zlibOptions = { params: { [zlib.constants.ZSTD_c_checksumFlag]: 1 } };
    const body = Buffer.from(gapEvents.map((event) => JSON.stringify(event)).join("\n") + "\n", "utf8");
    const bytes = Buffer.concat([
      zlib.zstdCompressSync(decoded.headerLineBuffer, zlibOptions),
      zlib.zstdCompressSync(body, zlibOptions),
    ]);
    const negRoot = join(root, "neg-seq-gap");
    const targetDir = join(negRoot, sample.project_slug, sample.session_id);
    mkdirSync(targetDir, { recursive: true });
    writeFileSync(join(targetDir, "session.v4.jsonl.zstd"), bytes);
    await assert.rejects(() => providerRead(negRoot, sample.project_slug, sample.session_id), /seq gap|torn JSONL|corrupt/i);
  });
});

test("negative: unknown non-ignorable event type is rejected by the strict catalog and provider", async () => {
  await withIsolatedDshHome(async ({ root }) => {
    const { dir } = copyCorpusTo(root);
    const manifest = readManifest(dir);
    const sample = sampleById(manifest, "S01");
    const { decoded } = decodedOfCorpusSample(dir, sample);
    const unknownEvents = [
      decoded.events[0],
      { type: "unknown/event", seq: 1, time: decoded.events[0].time, data: {} },
    ];
    await assert.rejects(() => catalogValidate(decoded.header, unknownEvents), /unknown event type/i);
    const zlibOptions = { params: { [zlib.constants.ZSTD_c_checksumFlag]: 1 } };
    const body = Buffer.from(unknownEvents.map((event) => JSON.stringify(event)).join("\n") + "\n", "utf8");
    const bytes = Buffer.concat([
      zlib.zstdCompressSync(decoded.headerLineBuffer, zlibOptions),
      zlib.zstdCompressSync(body, zlibOptions),
    ]);
    const negRoot = join(root, "neg-unknown-event");
    const targetDir = join(negRoot, sample.project_slug, sample.session_id);
    mkdirSync(targetDir, { recursive: true });
    writeFileSync(join(targetDir, "session.v4.jsonl.zstd"), bytes);
    await assert.rejects(() => providerRead(negRoot, sample.project_slug, sample.session_id), /unknown.*event type|unknown to this harness/i);
  });
});

test("negative: truncated zstd log is rejected by the official provider and local decoder", async () => {
  await withIsolatedDshHome(async ({ root }) => {
    const { dir } = copyCorpusTo(root);
    const manifest = readManifest(dir);
    const sample = sampleById(manifest, "S10");
    const { bytes } = decodedOfCorpusSample(dir, sample);
    const truncated = bytes.subarray(0, 100);
    assert.throws(() => decodeSessionLog(truncated), /截断|zstd/i);
    const negRoot = join(root, "neg-truncated");
    const targetDir = join(negRoot, sample.project_slug, sample.session_id);
    mkdirSync(targetDir, { recursive: true });
    writeFileSync(join(targetDir, "session.v4.jsonl.zstd"), truncated);
    const { service } = await mountOfficialJsonl(negRoot);
    const stat = await service.stat(sample.session_id).catch(() => undefined);
    assert.equal(stat, undefined, "official provider cannot stat a truncated log");
    await assert.rejects(
      async () => {
        const handle = await service.open(sample.session_id, "read");
        await handle.read(0);
      },
      /corrupt|Zstandard/i,
    );
  });
});

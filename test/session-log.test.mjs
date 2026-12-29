// test/session-log.test.mjs — zstd frame scan/checksum, L1 lossless repackaging,
// L2–L5 three-event digest log, plugin record, single-line header frame, negatives,
// path guards (POSIX + path.win32) and resolveDshHome.
import test from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import path from "node:path";
import { zstdCompressSync, zstdDecompressSync } from "node:zlib";
import {
  scanZstdFrames, decodeSessionLog, buildLosslessLog, buildDigestLog,
  isSessionLogPath, resolveDshHome, isSafeSessionId,
  backupPathFor, pluginRecordOf, archiveDigestRecordOf, recoverRecordFromLog, ZSTD_CHECKSUM_OPTIONS,
} from "../src/session-log.ts";
import { PLUGIN_RECORD_TYPE, PLUGIN_RECORD_TYPE_PATTERN } from "../src/contracts.ts";
import { canonicalDigestJson, digestHashOf, renderDigestText } from "../src/digest.ts";
import { encodeSessionLog as enc, decodeSessionLog as dec, sha256Hex, ZSTD_OPTIONS } from "./helpers/fake-host.mjs";
import { withIsolatedDshHome } from "./helpers/fake-host.mjs";

const HEADER = {
  type: "session", version: 4, id: "sess-1", createdAt: 1795000000000,
  cwd: "/home/u/proj", isSeeded: false, delegationDepth: 0, agentPreset: "standard",
};
const EVENTS = [
  {
    type: "user/message", seq: 0, time: 1795000001000, surfaceOp: "append",
    data: { content: [{ type: "text", text: "hello world" }], source: { kind: "user" }, role: "user", id: "m0" },
  },
  {
    type: "assistant/message", seq: 1, time: 1795000002000,
    data: { content: [{ type: "text", text: "reply" }], role: "assistant", id: "a1" },
  },
];
const DIGEST = {
  title: "标题", summary: "摘要", facts: ["事实"], decisions: ["决策"], files: ["a.ts"], preferences: ["偏好"], openItems: [],
};
const CHAIN = [{
  level: 3, bucketKey: "2026-11", digestHash: digestHashOf(DIGEST), inputHash: "a".repeat(64),
  fileBytes: 100, plainBytes: 200, at: 1795000000000, reason: "initial",
  model: { provider: "test", model: "fake", effort: "low" },
}];
const ACTIVITY_AT = 1795000005000;

function digestInput() {
  return {
    header: HEADER, projectKey: "ws-1", bucketKey: "2026-11", level: 3, digest: DIGEST,
    originalHash: "b".repeat(64), inputHash: "c".repeat(64), chain: CHAIN,
    activityAt: ACTIVITY_AT, model: { provider: "test", model: "fake", effort: "low" },
    processedAt: ACTIVITY_AT + 10, originalFile: 500, originalPlain: 1200,
    idFactory: () => "11111111-1111-4111-8111-111111111111",
  };
}

test("zstd frame scan: 2 independently decodable checksummed frames; frame 0 is exactly one header line", () => {
  const bytes = enc(HEADER, EVENTS);
  const scan = scanZstdFrames(bytes);
  assert.equal(scan.tornStart, undefined);
  assert.equal(scan.frames.length, 2);
  const frame0Plain = zstdDecompressSync(bytes.subarray(scan.frames[0].start, scan.frames[0].end));
  const frame1Plain = zstdDecompressSync(bytes.subarray(scan.frames[1].start, scan.frames[1].end));
  assert.equal(frame0Plain.indexOf(10), frame0Plain.length - 1, "frame 0 is exactly one line");
  assert.equal(frame0Plain.toString("utf8").trim(), JSON.stringify(HEADER));
  assert.equal(frame1Plain.toString("utf8"), `${EVENTS.map((e) => JSON.stringify(e)).join("\n")}\n`);
  const decoded = decodeSessionLog(bytes);
  assert.equal(decoded.header.id, "sess-1");
  assert.equal(decoded.events.length, 2);
  assert.equal(decoded.events[0].seq, 0);
  assert.equal(decoded.events[1].seq, 1);
});

test("checksum corruption is detected by zstd decompression", () => {
  const bytes = enc(HEADER, EVENTS);
  const scan = scanZstdFrames(bytes);
  const corrupted = Buffer.from(bytes);
  corrupted[scan.frames[0].end - 1] ^= 0xff; // last checksum byte of frame 0
  assert.throws(() => zstdDecompressSync(corrupted.subarray(scan.frames[0].start, scan.frames[0].end)));
  assert.throws(() => decodeSessionLog(corrupted));
});

test("L1 lossless repackaging: plaintext byte-identical, sha256 unchanged, re-framed as 2 checksummed frames", () => {
  const plain = Buffer.from(`${JSON.stringify(HEADER)}\n${EVENTS.map((e) => JSON.stringify(e)).join("\n")}\n`, "utf8");
  // Original as a single zstd frame (all lines together).
  const singleFrame = zstdCompressSync(plain, ZSTD_OPTIONS);
  const originalHash = sha256Hex(plain);
  const lossless = buildLosslessLog(plain);
  const scan = scanZstdFrames(lossless);
  assert.equal(scan.frames.length, 2);
  const decoded = decodeSessionLog(lossless);
  assert.equal(sha256Hex(decoded.plain), originalHash, "L1 plaintext sha256 unchanged");
  assert.ok(decoded.plain.equals(plain), "byte-identical plaintext");
  assert.equal(decoded.headerLine, JSON.stringify(HEADER));
  assert.equal(decoded.events.length, 2);
  assert.equal(decoded.headerLineBuffer.indexOf(10), decoded.headerLineBuffer.length - 1);
  // Repackaging changes physical bytes (checksummed frames).
  assert.notEqual(sha256Hex(lossless), sha256Hex(singleFrame));
  // Empty body -> EMPTY_CONTENT.
  assert.throws(() => buildLosslessLog(Buffer.from(`${JSON.stringify(HEADER)}\n`, "utf8")), /EMPTY_CONTENT/);
});

test("decodeSessionLog negatives: mixed header frame, seq gap, empty line, bad JSON, torn frame", () => {
  // Frame 0 carrying header + an event line violates the single-line header frame rule.
  const mixed = Buffer.concat([
    zstdCompressSync(Buffer.from(`${JSON.stringify(HEADER)}\n${JSON.stringify(EVENTS[0])}\n`, "utf8"), ZSTD_CHECKSUM_OPTIONS),
  ]);
  assert.throws(() => decodeSessionLog(mixed), /首帧必须是恰好一行/);
  // seq gap.
  const gapped = enc(HEADER, [EVENTS[0], { ...EVENTS[1], seq: 5 }]);
  assert.throws(() => decodeSessionLog(gapped), /seq/);
  // Empty line in body.
  const withEmptyLine = Buffer.concat([
    zstdCompressSync(Buffer.from(`${JSON.stringify(HEADER)}\n`, "utf8"), ZSTD_CHECKSUM_OPTIONS),
    zstdCompressSync(Buffer.from(`${JSON.stringify(EVENTS[0])}\n\n`, "utf8"), ZSTD_CHECKSUM_OPTIONS),
  ]);
  assert.throws(() => decodeSessionLog(withEmptyLine), /空行/);
  // Bad event JSON.
  const badJson = Buffer.concat([
    zstdCompressSync(Buffer.from(`${JSON.stringify(HEADER)}\n`, "utf8"), ZSTD_CHECKSUM_OPTIONS),
    zstdCompressSync(Buffer.from("{not-json}\n", "utf8"), ZSTD_CHECKSUM_OPTIONS),
  ]);
  assert.throws(() => decodeSessionLog(badJson), /JSON/);
  // Torn frame (truncated last frame).
  const valid = enc(HEADER, EVENTS);
  assert.throws(() => decodeSessionLog(valid.subarray(0, valid.length - 3)));
  // Bad header JSON / type.
  const badHeader = Buffer.concat([zstdCompressSync(Buffer.from('{"type":"other","version":4,"id":"x","createdAt":1}\n', "utf8"), ZSTD_CHECKSUM_OPTIONS)]);
  assert.throws(() => decodeSessionLog(badHeader), /header/);
});

test("L2–L5 digest log: 3 events (seq 0/1/2), exact event structure, header single-line frame", () => {
  const built = buildDigestLog(digestInput());
  const scan = scanZstdFrames(built.targetBytes);
  assert.equal(scan.frames.length, 2);
  const decoded = decodeSessionLog(built.targetBytes);
  assert.equal(decoded.events.length, 3);
  assert.deepEqual(decoded.events.map((e) => e.seq), [0, 1, 2]);

  const [message, titleEvent, recordEvent] = decoded.events;
  // seq 0: digest user/message with source.kind user and time=activityAt.
  assert.equal(message.type, "user/message");
  assert.equal(message.time, ACTIVITY_AT);
  assert.equal(message.surfaceOp, "append");
  assert.equal(message.data.source.kind, "user");
  assert.equal(message.data.role, "user");
  assert.equal(message.data.content[0].type, "text");
  assert.equal(message.data.content[0].text, renderDigestText(DIGEST, 3));
  assert.equal(typeof message.data.id, "string");
  assert.equal(message.data.id, "11111111-1111-4111-8111-111111111111");
  // seq 1: session/title with empty messageSeqs + user source.
  assert.equal(titleEvent.type, "session/title");
  assert.equal(titleEvent.time, ACTIVITY_AT);
  assert.equal(titleEvent.data.title, "标题");
  assert.deepEqual(titleEvent.data.messageSeqs, []);
  assert.equal(titleEvent.data.source.kind, "user");
  // seq 2: plugin record (ignorable + type regex).
  assert.equal(recordEvent.type, "plugin:archive-compression/digest");
  assert.equal(recordEvent.type, PLUGIN_RECORD_TYPE);
  assert.equal(recordEvent.ignorable, true);
  assert.equal(recordEvent.time, ACTIVITY_AT);
  assert.ok(PLUGIN_RECORD_TYPE_PATTERN.test(recordEvent.type));
  for (const key of ["schema", "sessionId", "originalHash", "inputHash", "projectKey", "bucketKey", "level", "digestHash", "title", "digest", "chain", "bytes", "activityAt", "model", "processedAt"]) {
    assert.ok(key in recordEvent.data, `plugin record data.${key}`);
  }
  assert.equal(recordEvent.data.schema, 1);
  assert.equal(recordEvent.data.sessionId, "sess-1");
  assert.equal(recordEvent.data.originalHash, "b".repeat(64));
  assert.equal(recordEvent.data.inputHash, "c".repeat(64));
  assert.equal(recordEvent.data.projectKey, "ws-1");
  assert.equal(recordEvent.data.bucketKey, "2026-11");
  assert.equal(recordEvent.data.level, 3);
  assert.equal(recordEvent.data.digestHash, digestHashOf(DIGEST));
  assert.equal(recordEvent.data.title, "标题");
  assert.deepEqual(recordEvent.data.digest, DIGEST);
  assert.deepEqual(recordEvent.data.chain, CHAIN);
  assert.deepEqual(recordEvent.data.bytes, { originalFile: 500, originalPlain: 1200 });
  assert.equal(recordEvent.data.activityAt, ACTIVITY_AT);
  assert.deepEqual(recordEvent.data.model, { provider: "test", model: "fake", effort: "low" });
  assert.equal(recordEvent.data.processedAt, ACTIVITY_AT + 10);

  // targetPlain = header line + JSON event lines + trailing newline.
  const expectedPlain = `${JSON.stringify(HEADER)}\n${decoded.events.map((e) => JSON.stringify(e)).join("\n")}\n`;
  assert.equal(built.targetPlain.toString("utf8"), expectedPlain);
  assert.equal(built.targetPlainHash, sha256Hex(built.targetPlain));
  // pluginRecordOf / archiveDigestRecordOf helpers.
  assert.equal(pluginRecordOf(recordEvent), recordEvent);
  assert.equal(pluginRecordOf({ ...recordEvent, ignorable: false }), undefined);
  assert.equal(pluginRecordOf(message), undefined);
  const archived = archiveDigestRecordOf(recordEvent);
  assert.equal(archived?.event, recordEvent);
  assert.equal(archived?.data.digestHash, digestHashOf(DIGEST));
});

test("plugin record type regex accepts owner kinds and rejects malformed types", () => {
  assert.ok(PLUGIN_RECORD_TYPE_PATTERN.test("plugin:archive-compression/digest"));
  assert.ok(PLUGIN_RECORD_TYPE_PATTERN.test("plugin:a/b"));
  assert.ok(!PLUGIN_RECORD_TYPE_PATTERN.test("plugin:"));
  assert.ok(!PLUGIN_RECORD_TYPE_PATTERN.test("plugin:Archive/x"));
  assert.ok(!PLUGIN_RECORD_TYPE_PATTERN.test("plugin:a//b"));
  assert.ok(!PLUGIN_RECORD_TYPE_PATTERN.test("session/title"));
});

test("isSessionLogPath: POSIX containment + basename, traversal rejected", () => {
  const home = "/home/u/harness";
  assert.equal(isSessionLogPath("/home/u/harness/sessions/slug/sess-1/session.v4.jsonl.zstd", home), true);
  assert.equal(isSessionLogPath("/home/u/harness/sessions/session.v4.jsonl.zstd", home), true);
  assert.equal(isSessionLogPath("/home/u/harness/sessions/slug/sess-1/other.jsonl", home), false);
  assert.equal(isSessionLogPath("/home/u/harness/sessions/slug/sess-1/session.v4.jsonl.zstd.bak", home), false);
  assert.equal(isSessionLogPath("/home/u/other/sessions/slug/sess-1/session.v4.jsonl.zstd", home), false);
  assert.equal(isSessionLogPath("/home/u/harness/sessions/../secret/session.v4.jsonl.zstd", home), false);
  assert.equal(isSessionLogPath("/home/u/harness/sessions", home), false);
  assert.equal(isSessionLogPath("", home), false);
  assert.equal(isSessionLogPath("/home/u/harness/sessions/a/session.v4.jsonl.zstd", ""), false);
});

test("isSessionLogPath: Windows paths via path.win32 (accepts in-root, rejects traversal/outside/basename)", () => {
  const winHome = "C:\\Users\\u\\harness";
  assert.equal(isSessionLogPath("C:\\Users\\u\\harness\\sessions\\slug\\sess-1\\session.v4.jsonl.zstd", winHome, path.win32), true);
  assert.equal(isSessionLogPath("C:\\Users\\u\\harness\\sessions\\..\\..\\x\\session.v4.jsonl.zstd", winHome, path.win32), false);
  assert.equal(isSessionLogPath("C:\\Users\\u\\harness\\other\\sess-1\\session.v4.jsonl.zstd", winHome, path.win32), false);
  assert.equal(isSessionLogPath("D:\\Users\\u\\harness\\sessions\\slug\\session.v4.jsonl.zstd", winHome, path.win32), false);
  assert.equal(isSessionLogPath("C:\\Users\\u\\harness\\sessions\\slug\\session.v4.jsonl", winHome, path.win32), false);
  // A POSIX-style path is not accepted by the Windows implementation's root containment.
  assert.equal(isSessionLogPath("/home/u/harness/sessions/slug/session.v4.jsonl.zstd", "C:\\Users\\u\\harness", path.win32), false);
});

test("resolveDshHome: env wins; unset falls back to ../../.. from the log path", async () => {
  await withIsolatedDshHome(async ({ dshHome }) => {
    const logPath = path.join(dshHome, "sessions", "slug", "sess-1", "session.v4.jsonl.zstd");
    assert.equal(resolveDshHome(logPath), path.resolve(dshHome));
    assert.equal(isSessionLogPath(logPath, resolveDshHome(logPath)), true);
    const backup = backupPathFor(logPath, "sess-1", 1795000000000, "abcd1234");
    assert.ok(backup.startsWith(path.join(dshHome, "archive-compression", "backups", "sess-1")));
    assert.equal(path.basename(backup), "1795000000000-abcd1234.jsonl.zstd");
  });
  await withIsolatedDshHome(async ({ dshHome }) => {
    assert.equal(process.env.DSH_HOME, undefined, "DSH_HOME must be unset in the fallback case");
    const logPath = path.join(dshHome, "sessions", "slug", "sess-1", "session.v4.jsonl.zstd");
    assert.equal(resolveDshHome(logPath), path.resolve(dshHome));
    assert.equal(isSessionLogPath(logPath, resolveDshHome(logPath)), true);
  }, { unset: true });
});

test("isSafeSessionId: accepts safe ids, rejects traversal and separators", () => {
  assert.equal(isSafeSessionId("session-21b0fdb0-4d07-4f1c-8785-332b65aaf391"), true);
  assert.equal(isSafeSessionId("abc_DEF.123:x"), true);
  for (const bad of ["../x", "a/b", "a\\b", "..", ".", "", "a b", "x/../y", "a\u0000b"]) {
    assert.equal(isSafeSessionId(bad), false, `reject ${JSON.stringify(bad)}`);
  }
});


test("digest plugin record persists AI usage and log recovery restores it", () => {
  const usage = { calls: 2, inputTokens: 100, cacheReadTokens: 20, cacheWriteTokens: 3, outputTokens: 40, reasoningTokens: 7, totalTokens: 163 };
  const built = buildDigestLog({ ...digestInput(), usage });
  const decoded = decodeSessionLog(built.targetBytes);
  assert.deepEqual(decoded.events[2].data.usage, usage);
  const recovered = recoverRecordFromLog(
    decoded.events,
    HEADER,
    [],
    { sizeBytes: built.targetBytes.length, plain: built.targetPlain },
    ACTIVITY_AT + 10,
  );
  assert.ok(recovered);
  assert.deepEqual(recovered.usage, usage);
});

import path from "node:path";
import zlib from "node:zlib";
import {
  BACKUPS_DIRNAME,
  BACKUP_DIRNAME,
  PLUGIN_RECORD_TYPE,
  PLUGIN_RECORD_TYPE_PATTERN,
  SAFE_SESSION_ID_PATTERN,
  SESSION_LOG_BASENAME,
  SESSIONS_DIRNAME
} from "./contracts.js";
import { canonicalDigestJson, digestHashOf, renderDigestText, sha256Hex } from "./digest.js";
import { projectTitle } from "./policy.js";
import { parseStoredUsage } from "./usage.js";
const ZSTD_MAGIC = 4247762216;
const ZSTD_CHECKSUM_OPTIONS = { params: { [zlib.constants.ZSTD_c_checksumFlag]: 1 } };
function zstdAvailable() {
  const candidate = zlib;
  return typeof candidate.zstdCompressSync === "function" && typeof candidate.zstdDecompressSync === "function";
}
function compressZstdFrame(input) {
  const data = typeof input === "string" ? Buffer.from(input, "utf8") : input;
  if (!zstdAvailable()) throw new Error("RUNTIME_UNSUPPORTED");
  return zlib.zstdCompressSync(data, ZSTD_CHECKSUM_OPTIONS);
}
function decompressZstdFrame(frame) {
  if (!zstdAvailable()) throw new Error("RUNTIME_UNSUPPORTED");
  return zlib.zstdDecompressSync(frame);
}
function scanZstdFrames(buffer, maxFrames = Number.POSITIVE_INFINITY) {
  const frames = [];
  let offset = 0;
  while (offset < buffer.length) {
    const start = offset;
    if (buffer.length - offset < 4) return { frames, tornStart: start };
    if (buffer.readUInt32LE(offset) !== ZSTD_MAGIC) {
      throw new Error(`corrupt Zstandard session log: invalid frame magic at byte ${offset}`);
    }
    offset += 4;
    if (offset === buffer.length) return { frames, tornStart: start };
    const descriptor = buffer.readUInt8(offset);
    offset += 1;
    if ((descriptor & 24) !== 0) {
      throw new Error(`corrupt Zstandard session log: reserved frame-header bit at byte ${offset - 1}`);
    }
    const contentSizeFlag = descriptor >>> 6;
    const singleSegment = (descriptor & 32) !== 0;
    const checksum = (descriptor & 4) !== 0;
    const dictionaryFlag = descriptor & 3;
    const dictionaryBytes = dictionaryFlag === 3 ? 4 : dictionaryFlag;
    const contentSizeBytes = contentSizeFlag === 0 ? singleSegment ? 1 : 0 : 1 << contentSizeFlag;
    const remainingHeaderBytes = (singleSegment ? 0 : 1) + dictionaryBytes + contentSizeBytes;
    if (buffer.length - offset < remainingHeaderBytes) return { frames, tornStart: start };
    offset += remainingHeaderBytes;
    for (; ; ) {
      if (buffer.length - offset < 3) return { frames, tornStart: start };
      const blockHeader = buffer.readUIntLE(offset, 3);
      offset += 3;
      const lastBlock = (blockHeader & 1) !== 0;
      const blockType = blockHeader >>> 1 & 3;
      const blockSize = blockHeader >>> 3;
      if (blockType === 3) {
        throw new Error(`corrupt Zstandard session log: reserved block type at byte ${offset - 3}`);
      }
      const payloadBytes = blockType === 1 ? 1 : blockSize;
      if (buffer.length - offset < payloadBytes) return { frames, tornStart: start };
      offset += payloadBytes;
      if (lastBlock) break;
    }
    if (checksum) {
      if (buffer.length - offset < 4) return { frames, tornStart: start };
      offset += 4;
    }
    frames.push({ start, end: offset });
    if (frames.length === maxFrames) return { frames };
  }
  return { frames };
}
function parseHeaderLine(line) {
  let header;
  try {
    header = JSON.parse(line);
  } catch {
    throw new Error("\u4F1A\u8BDD header \u4E0D\u662F\u5408\u6CD5 JSON");
  }
  if (typeof header !== "object" || header === null || Array.isArray(header)) throw new Error("\u4F1A\u8BDD header \u65E0\u6548");
  const candidate = header;
  if (candidate.type !== "session") throw new Error("\u4F1A\u8BDD header type \u5FC5\u987B\u4E3A session");
  if (typeof candidate.version !== "number" || !Number.isFinite(candidate.version)) throw new Error("\u4F1A\u8BDD header version \u65E0\u6548");
  if (typeof candidate.id !== "string" || candidate.id.length === 0) throw new Error("\u4F1A\u8BDD header id \u65E0\u6548");
  if (typeof candidate.createdAt !== "number" || !Number.isFinite(candidate.createdAt)) throw new Error("\u4F1A\u8BDD header createdAt \u65E0\u6548");
  return header;
}
function decodeSessionLog(buffer) {
  const scan = scanZstdFrames(buffer);
  if (scan.tornStart !== void 0) throw new Error("\u4F1A\u8BDD\u65E5\u5FD7\u5B58\u5728\u622A\u65AD\u7684 zstd \u5E27");
  if (scan.frames.length === 0) throw new Error("\u4F1A\u8BDD\u65E5\u5FD7\u6CA1\u6709 zstd \u5E27");
  const decodedFrames = [];
  for (let index = 0; index < scan.frames.length; index += 1) {
    const frame = scan.frames[index];
    const plainFrame = decompressZstdFrame(buffer.subarray(frame.start, frame.end));
    if (index === 0) {
      const newline = plainFrame.indexOf(10);
      if (newline < 0 || newline !== plainFrame.length - 1) throw new Error("\u4F1A\u8BDD\u65E5\u5FD7\u9996\u5E27\u5FC5\u987B\u662F\u6070\u597D\u4E00\u884C header");
    }
    decodedFrames.push(plainFrame);
  }
  const plain = Buffer.concat(decodedFrames);
  const headerEnd = plain.indexOf(10);
  if (headerEnd < 0) throw new Error("\u4F1A\u8BDD\u65E5\u5FD7\u7F3A\u5C11 header \u884C");
  const headerLineBuffer = plain.subarray(0, headerEnd + 1);
  const headerLine = headerLineBuffer.subarray(0, headerEnd).toString("utf8");
  const header = parseHeaderLine(headerLine);
  const bodyText = plain.subarray(headerEnd + 1).toString("utf8");
  const events = [];
  if (bodyText.length > 0) {
    const lines = bodyText.split("\n");
    if (lines.length > 0 && lines[lines.length - 1] === "") lines.pop();
    for (let index = 0; index < lines.length; index += 1) {
      const line = lines[index];
      if (line === "") throw new Error("\u4F1A\u8BDD\u65E5\u5FD7\u5B58\u5728\u7A7A\u884C");
      let event;
      try {
        event = JSON.parse(line);
      } catch {
        throw new Error("\u4F1A\u8BDD\u4E8B\u4EF6\u4E0D\u662F\u5408\u6CD5 JSON");
      }
      if (typeof event !== "object" || event === null || Array.isArray(event)) throw new Error("\u4F1A\u8BDD\u4E8B\u4EF6\u65E0\u6548");
      const candidate = event;
      if (typeof candidate.type !== "string" || typeof candidate.seq !== "number" || candidate.seq !== index) {
        throw new Error("\u4F1A\u8BDD\u4E8B\u4EF6 seq \u4E0D\u7A20\u5BC6\u6216\u7C7B\u578B\u7F3A\u5931");
      }
      events.push(event);
    }
  }
  return {
    plain,
    plainText: plain.toString("utf8"),
    headerLine,
    headerLineBuffer,
    header,
    events
  };
}
function splitHeaderLine(plain) {
  const newline = plain.indexOf(10);
  if (newline < 0) throw new Error("\u4F1A\u8BDD\u65E5\u5FD7\u7F3A\u5C11 header \u884C");
  return { headerFrame: plain.subarray(0, newline + 1), body: plain.subarray(newline + 1) };
}
function encodeSessionLog(plain) {
  const { headerFrame, body } = splitHeaderLine(plain);
  const frames = [compressZstdFrame(headerFrame)];
  if (body.length > 0) frames.push(compressZstdFrame(body));
  return Buffer.concat(frames);
}
function buildLosslessLog(plain) {
  const { headerFrame, body } = splitHeaderLine(plain);
  if (body.length === 0) throw new Error("EMPTY_CONTENT");
  return Buffer.concat([compressZstdFrame(headerFrame), compressZstdFrame(body)]);
}
const encodeLosslessLog = buildLosslessLog;
function digestContent(state) {
  return {
    schema: 1,
    sessionId: state.sessionId,
    originalHash: state.originalHash,
    inputHash: state.inputHash,
    projectKey: state.projectKey,
    bucketKey: state.bucketKey,
    level: state.level,
    digestHash: digestHashOf(state.digest),
    title: state.title,
    digest: state.digest,
    chain: state.chain,
    bytes: { originalFile: state.originalFile, originalPlain: state.originalPlain },
    activityAt: state.activityAt,
    model: state.model,
    processedAt: state.processedAt,
    generatorVersion: state.generatorVersion ?? null,
    inputMeta: state.inputMeta ?? null,
    usage: state.usage ?? null
  };
}
function buildDigestEvents(input, chain = input.chain) {
  const digest = input.digest;
  const makeId = input.idFactory ?? (() => crypto.randomUUID());
  const sessionId = input.sessionId ?? input.header.id;
  const message = {
    type: "user/message",
    seq: 0,
    time: input.activityAt,
    data: {
      content: [{ type: "text", text: renderDigestText(digest, input.level) }],
      source: { kind: "user" },
      role: "user",
      id: makeId()
    },
    surfaceOp: "append"
  };
  const titleEvent = {
    type: "session/title",
    seq: 1,
    time: input.activityAt,
    data: { title: digest.title, messageSeqs: [], source: { kind: "user" } }
  };
  const recordEvent = {
    type: PLUGIN_RECORD_TYPE,
    seq: 2,
    time: input.activityAt,
    ignorable: true,
    data: digestContent({
      title: digest.title,
      digest,
      activityAt: input.activityAt,
      level: input.level,
      originalHash: input.originalHash,
      inputHash: input.inputHash,
      projectKey: input.projectKey,
      bucketKey: input.bucketKey,
      chain,
      model: input.model,
      processedAt: input.processedAt,
      originalFile: input.originalFile,
      originalPlain: input.originalPlain,
      sessionId,
      generatorVersion: input.generatorVersion ?? null,
      inputMeta: input.inputMeta ?? null,
      usage: input.usage ?? null
    })
  };
  return [message, titleEvent, recordEvent];
}
function buildDigestLog(input) {
  let headerLineBuffer;
  if (input.headerLine !== void 0) {
    headerLineBuffer = typeof input.headerLine === "string" ? Buffer.from(input.headerLine, "utf8") : Buffer.from(input.headerLine);
    if (headerLineBuffer.length === 0 || headerLineBuffer[headerLineBuffer.length - 1] !== 10) {
      headerLineBuffer = Buffer.concat([headerLineBuffer, Buffer.from("\n", "utf8")]);
    }
    if (headerLineBuffer.indexOf(10) !== headerLineBuffer.length - 1) throw new Error("header \u5E27\u5FC5\u987B\u6070\u597D\u4E00\u884C");
  } else {
    headerLineBuffer = Buffer.from(`${JSON.stringify(input.header)}
`, "utf8");
  }
  const events = buildDigestEvents(input);
  const bodyLines = events.map((event) => JSON.stringify(event)).join("\n") + "\n";
  const targetPlain = Buffer.concat([headerLineBuffer, Buffer.from(bodyLines, "utf8")]);
  const targetBytes = Buffer.concat([compressZstdFrame(headerLineBuffer), compressZstdFrame(Buffer.from(bodyLines, "utf8"))]);
  const targetPlainHash = sha256Hex(targetPlain);
  const verified = decodeSessionLog(targetBytes);
  if (!verified.headerLineBuffer.equals(headerLineBuffer)) throw new Error("\u7F16\u7801\u6821\u9A8C\u5931\u8D25\uFF1Aheader \u5E27\u4E0D\u4E00\u81F4");
  if (verified.events.length !== 3) throw new Error("\u7F16\u7801\u6821\u9A8C\u5931\u8D25\uFF1A\u4E8B\u4EF6\u6570\u4E0D\u4E3A 3");
  if (sha256Hex(verified.plain) !== targetPlainHash) throw new Error("\u7F16\u7801\u6821\u9A8C\u5931\u8D25\uFF1A\u660E\u6587\u54C8\u5E0C\u4E0D\u4E00\u81F4");
  return { targetBytes, targetPlain, targetPlainHash, events };
}
function isSessionLogPath(logPath, dshHome, pathImpl = path) {
  if (typeof logPath !== "string" || typeof dshHome !== "string" || logPath.length === 0 || dshHome.length === 0) return false;
  try {
    if (pathImpl.basename(logPath) !== SESSION_LOG_BASENAME) return false;
    const root = pathImpl.resolve(dshHome, SESSIONS_DIRNAME);
    const resolved = pathImpl.resolve(logPath);
    if (pathImpl.relative(root, resolved) === "") return false;
    const relative = pathImpl.relative(root, resolved);
    if (relative.length === 0) return false;
    if (relative === ".." || relative.startsWith(`..${pathImpl.sep}`) || relative.startsWith("../") || relative.startsWith("..\\")) return false;
    if (pathImpl.isAbsolute(relative)) return false;
    return true;
  } catch {
    return false;
  }
}
function resolveDshHome(logPath) {
  const env = typeof process.env.DSH_HOME === "string" ? process.env.DSH_HOME.trim() : "";
  if (env.length > 0) return path.resolve(env);
  return path.resolve(path.dirname(logPath), "../../..");
}
function isSafeSessionId(sessionId) {
  return typeof sessionId === "string" && SAFE_SESSION_ID_PATTERN.test(sessionId);
}
function backupPathFor(targetPath, sessionId, now, uuid8) {
  const dshHome = resolveDshHome(targetPath);
  return path.join(dshHome, BACKUP_DIRNAME, BACKUPS_DIRNAME, sessionId, `${now}-${uuid8}.jsonl.zstd`);
}
function pluginRecordOf(event) {
  if (!event || typeof event !== "object") return void 0;
  if (event.ignorable !== true) return void 0;
  if (typeof event.type !== "string" || !PLUGIN_RECORD_TYPE_PATTERN.test(event.type)) return void 0;
  return event;
}
function isDigestShape(value) {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return false;
  const digest = value;
  if (typeof digest.title !== "string" || typeof digest.summary !== "string") return false;
  for (const key of ["facts", "decisions", "files", "preferences", "openItems"]) {
    const list = digest[key];
    if (!Array.isArray(list) || list.some((item) => typeof item !== "string")) return false;
  }
  return true;
}
function archiveDigestRecordOf(event) {
  if (!event || typeof event !== "object") return void 0;
  if (event.type !== PLUGIN_RECORD_TYPE || event.ignorable !== true) return void 0;
  const data = event.data;
  if (typeof data !== "object" || data === null || Array.isArray(data)) return void 0;
  if (data.schema !== 1) return void 0;
  if (typeof data.sessionId !== "string" || typeof data.originalHash !== "string" || typeof data.inputHash !== "string") return void 0;
  if (typeof data.projectKey !== "string" || typeof data.bucketKey !== "string") return void 0;
  if (typeof data.level !== "number" || data.level < 1 || data.level > 5) return void 0;
  if (typeof data.digestHash !== "string" || typeof data.title !== "string") return void 0;
  if (!isDigestShape(data.digest)) return void 0;
  if (!Array.isArray(data.chain)) return void 0;
  if (typeof data.bytes !== "object" || data.bytes === null) return void 0;
  if (typeof data.bytes.originalFile !== "number" || typeof data.bytes.originalPlain !== "number") return void 0;
  if (typeof data.activityAt !== "number" || typeof data.processedAt !== "number") return void 0;
  return { event, data };
}
function headerSnapshotOf(header) {
  const snapshot = {
    createdAt: header.createdAt,
    isSeeded: header.isSeeded === true,
    delegationDepth: typeof header.delegationDepth === "number" ? header.delegationDepth : 0
  };
  if (typeof header.origin === "string") snapshot.origin = header.origin;
  if (typeof header.agentPreset === "string") snapshot.agentPreset = header.agentPreset;
  return snapshot;
}
function recoverRecordFromLog(events, header, workspaces, stat, now, plainInput) {
  if (!Array.isArray(events)) return null;
  let found;
  for (let index = events.length - 1; index >= 0; index -= 1) {
    const candidate = archiveDigestRecordOf(events[index]);
    if (candidate) {
      found = candidate;
      break;
    }
  }
  if (!found) return null;
  const data = found.data;
  const effectiveHeader = stat?.header ?? header;
  if (!effectiveHeader || typeof effectiveHeader.id !== "string" || typeof effectiveHeader.createdAt !== "number") return null;
  let plain;
  if (plainInput !== void 0) {
    plain = typeof plainInput === "object" && !Buffer.isBuffer(plainInput) ? plainInput.plain : plainInput;
  } else if (stat?.plain !== void 0) plain = stat.plain;
  else if (stat?.plainBytes !== void 0) plain = stat.plainBytes;
  else if (typeof stat?.plainText === "string") plain = stat.plainText;
  let plainBuffer;
  if (plain === void 0) {
    plainBuffer = Buffer.from(events.map((event) => JSON.stringify(event)).join("\n") + "\n", "utf8");
  } else {
    plainBuffer = typeof plain === "string" ? Buffer.from(plain, "utf8") : Buffer.from(plain);
  }
  const currentHash = sha256Hex(plainBuffer);
  const currentPlain = plainBuffer.length;
  const currentFile = typeof stat?.sizeBytes === "number" && Number.isFinite(stat.sizeBytes) ? stat.sizeBytes : currentPlain;
  const projectKeyValue = data.projectKey;
  const cwd = typeof effectiveHeader.cwd === "string" ? effectiveHeader.cwd : void 0;
  const workspacesList = workspaces ?? [];
  const workspaceHit = workspacesList.some((workspace) => workspace.id === projectKeyValue);
  let project;
  if (workspaceHit) {
    project = {
      key: projectKeyValue,
      workspaceId: projectKeyValue,
      ...cwd !== void 0 ? { cwd } : {},
      title: projectTitle({ key: projectKeyValue, workspaceId: projectKeyValue, cwd }, workspacesList)
    };
  } else if (projectKeyValue.startsWith("cwd:")) {
    const projectCwd = cwd ?? projectKeyValue.slice(4);
    project = {
      key: projectKeyValue,
      cwd: projectCwd,
      title: projectTitle({ key: projectKeyValue, cwd: projectCwd }, workspacesList)
    };
  } else {
    project = {
      key: projectKeyValue,
      ...cwd !== void 0 ? { cwd } : {},
      title: projectTitle({ key: projectKeyValue, cwd }, workspacesList)
    };
  }
  const processedAt = data.processedAt;
  const originalFile = data.bytes.originalFile;
  const originalPlain = data.bytes.originalPlain;
  const model = data.model && typeof data.model === "object" && typeof data.model.provider === "string" && typeof data.model.model === "string" ? { provider: data.model.provider, model: data.model.model, ...typeof data.model.effort === "string" ? { effort: data.model.effort } : {} } : null;
  const chain = data.chain.map((entry) => ({
    level: entry.level,
    bucketKey: entry.bucketKey,
    digestHash: entry.digestHash ?? null,
    inputHash: entry.inputHash,
    fileBytes: entry.fileBytes,
    plainBytes: entry.plainBytes,
    at: entry.at,
    reason: entry.reason,
    model: entry.model ?? null
  }));
  const digest = {
    title: data.digest.title,
    summary: data.digest.summary,
    facts: [...data.digest.facts],
    decisions: [...data.digest.decisions],
    files: [...data.digest.files],
    preferences: [...data.digest.preferences],
    openItems: [...data.digest.openItems]
  };
  const rawInputMeta = data.inputMeta;
  const inputMeta = rawInputMeta && typeof rawInputMeta === "object" && (rawInputMeta.source === "log" || rawInputMeta.source === "previous_digest") && typeof rawInputMeta.extractedChars === "number" && typeof rawInputMeta.sentChars === "number" && typeof rawInputMeta.truncated === "boolean" && typeof rawInputMeta.chunks === "number" ? {
    source: rawInputMeta.source,
    extractedChars: rawInputMeta.extractedChars,
    sentChars: rawInputMeta.sentChars,
    truncated: rawInputMeta.truncated,
    chunks: rawInputMeta.chunks
  } : null;
  const usage = parseStoredUsage(data.usage);
  return {
    schema: 1,
    sessionId: effectiveHeader.id,
    project,
    header: headerSnapshotOf(effectiveHeader),
    title: data.title,
    activityAt: data.activityAt,
    originalHash: data.originalHash,
    currentHash,
    bucketKey: data.bucketKey,
    level: data.level,
    mode: "digest",
    digest,
    digestHash: data.digestHash ?? digestHashOf(digest),
    chain,
    state: "completed",
    skipReason: null,
    error: null,
    bytes: {
      originalFile,
      originalPlain,
      currentFile,
      currentPlain,
      savedFile: Math.max(0, originalFile - currentFile),
      savedPlain: Math.max(0, originalPlain - currentPlain)
    },
    model,
    orphan: false,
    orphanAt: null,
    lastAttempt: {
      bucketKey: data.bucketKey,
      level: data.level,
      action: "digest",
      outcome: "completed",
      code: null,
      at: processedAt
    },
    createdAt: processedAt,
    updatedAt: processedAt,
    generatorVersion: typeof data.generatorVersion === "string" ? data.generatorVersion : null,
    inputMeta,
    usage
  };
}
export {
  ZSTD_CHECKSUM_OPTIONS,
  ZSTD_MAGIC,
  archiveDigestRecordOf,
  backupPathFor,
  buildDigestEvents,
  buildDigestLog,
  buildLosslessLog,
  canonicalDigestJson,
  compressZstdFrame,
  decodeSessionLog,
  decompressZstdFrame,
  encodeLosslessLog,
  encodeSessionLog,
  headerSnapshotOf,
  isSafeSessionId,
  isSessionLogPath,
  parseHeaderLine,
  pluginRecordOf,
  recoverRecordFromLog,
  resolveDshHome,
  scanZstdFrames,
  zstdAvailable
};

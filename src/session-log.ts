// 会话日志（v4 JSONL + 多帧 zstd）的扫描/解码/编码、最小摘要日志构建与路径 guard。
import path from "node:path";
import zlib from "node:zlib";
import {
  BACKUPS_DIRNAME,
  BACKUP_DIRNAME,
  PLUGIN_RECORD_TYPE,
  PLUGIN_RECORD_TYPE_PATTERN,
  SAFE_SESSION_ID_PATTERN,
  SESSION_LOG_BASENAME,
  SESSIONS_DIRNAME,
  type AiUsage,
  type ChainEntry,
  type CompressionRecord,
  type Digest,
  type ExtractedInputMeta,
  type Level,
  type ModelRef,
  type RecordHeaderSnapshot,
  type SessionHeaderLike,
  type WorkspaceLike,
} from "./contracts.js";
import { canonicalDigestJson, digestHashOf, renderDigestText, sha256Hex } from "./digest.js";
import { projectTitle } from "./policy.js";
import { parseStoredUsage } from "./usage.js";

export const ZSTD_MAGIC = 0xfd2fb528;
export const ZSTD_CHECKSUM_OPTIONS = { params: { [zlib.constants.ZSTD_c_checksumFlag]: 1 } };

export interface ZstdFrameRange {
  readonly start: number;
  readonly end: number;
}

export interface ZstdFrameScan {
  readonly frames: ZstdFrameRange[];
  readonly tornStart?: number;
}

export function zstdAvailable(): boolean {
  const candidate = zlib as unknown as { zstdCompressSync?: unknown; zstdDecompressSync?: unknown };
  return typeof candidate.zstdCompressSync === "function" && typeof candidate.zstdDecompressSync === "function";
}

export function compressZstdFrame(input: Buffer | string): Buffer {
  const data = typeof input === "string" ? Buffer.from(input, "utf8") : input;
  if (!zstdAvailable()) throw new Error("RUNTIME_UNSUPPORTED");
  return (zlib as any).zstdCompressSync(data, ZSTD_CHECKSUM_OPTIONS) as Buffer;
}

export function decompressZstdFrame(frame: Buffer): Buffer {
  if (!zstdAvailable()) throw new Error("RUNTIME_UNSUPPORTED");
  return (zlib as any).zstdDecompressSync(frame) as Buffer;
}

// 与官方 jsonl 持久化同构的 zstd 帧扫描（P30）。
export function scanZstdFrames(buffer: Buffer, maxFrames = Number.POSITIVE_INFINITY): ZstdFrameScan {
  const frames: ZstdFrameRange[] = [];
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
    if ((descriptor & 0x18) !== 0) {
      throw new Error(`corrupt Zstandard session log: reserved frame-header bit at byte ${offset - 1}`);
    }
    const contentSizeFlag = descriptor >>> 6;
    const singleSegment = (descriptor & 0x20) !== 0;
    const checksum = (descriptor & 0x04) !== 0;
    const dictionaryFlag = descriptor & 0x03;
    const dictionaryBytes = dictionaryFlag === 3 ? 4 : dictionaryFlag;
    const contentSizeBytes = contentSizeFlag === 0 ? (singleSegment ? 1 : 0) : 1 << contentSizeFlag;
    const remainingHeaderBytes = (singleSegment ? 0 : 1) + dictionaryBytes + contentSizeBytes;
    if (buffer.length - offset < remainingHeaderBytes) return { frames, tornStart: start };
    offset += remainingHeaderBytes;
    for (;;) {
      if (buffer.length - offset < 3) return { frames, tornStart: start };
      const blockHeader = buffer.readUIntLE(offset, 3);
      offset += 3;
      const lastBlock = (blockHeader & 1) !== 0;
      const blockType = (blockHeader >>> 1) & 0x03;
      const blockSize = blockHeader >>> 3;
      if (blockType === 0x03) {
        throw new Error(`corrupt Zstandard session log: reserved block type at byte ${offset - 3}`);
      }
      const payloadBytes = blockType === 0x01 ? 1 : blockSize;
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

export interface SessionHeaderJson {
  readonly type: "session";
  readonly version: number;
  readonly id: string;
  readonly createdAt: number;
  readonly cwd?: string;
  readonly isSeeded?: boolean;
  readonly origin?: string;
  readonly delegationDepth?: number;
  readonly agentPreset?: string;
  readonly [key: string]: unknown;
}

export interface DecodedSessionLog {
  readonly plain: Buffer;
  readonly plainText: string;
  readonly headerLine: string;
  readonly headerLineBuffer: Buffer;
  readonly header: SessionHeaderJson;
  readonly events: any[];
}

export function parseHeaderLine(line: string): SessionHeaderJson {
  let header: unknown;
  try {
    header = JSON.parse(line);
  } catch {
    throw new Error("会话 header 不是合法 JSON");
  }
  if (typeof header !== "object" || header === null || Array.isArray(header)) throw new Error("会话 header 无效");
  const candidate = header as Record<string, unknown>;
  if (candidate.type !== "session") throw new Error("会话 header type 必须为 session");
  if (typeof candidate.version !== "number" || !Number.isFinite(candidate.version)) throw new Error("会话 header version 无效");
  if (typeof candidate.id !== "string" || candidate.id.length === 0) throw new Error("会话 header id 无效");
  if (typeof candidate.createdAt !== "number" || !Number.isFinite(candidate.createdAt)) throw new Error("会话 header createdAt 无效");
  return header as SessionHeaderJson;
}

export function decodeSessionLog(buffer: Buffer): DecodedSessionLog {
  const scan = scanZstdFrames(buffer);
  if (scan.tornStart !== undefined) throw new Error("会话日志存在截断的 zstd 帧");
  if (scan.frames.length === 0) throw new Error("会话日志没有 zstd 帧");
  const decodedFrames: Buffer[] = [];
  for (let index = 0; index < scan.frames.length; index += 1) {
    const frame = scan.frames[index]!;
    const plainFrame = decompressZstdFrame(buffer.subarray(frame.start, frame.end));
    if (index === 0) {
      // 第 1 帧必须是恰好一行 header（P3/P4）。
      const newline = plainFrame.indexOf(10);
      if (newline < 0 || newline !== plainFrame.length - 1) throw new Error("会话日志首帧必须是恰好一行 header");
    }
    decodedFrames.push(plainFrame);
  }
  const plain = Buffer.concat(decodedFrames);
  const headerEnd = plain.indexOf(10);
  if (headerEnd < 0) throw new Error("会话日志缺少 header 行");
  const headerLineBuffer = plain.subarray(0, headerEnd + 1);
  const headerLine = headerLineBuffer.subarray(0, headerEnd).toString("utf8");
  const header = parseHeaderLine(headerLine);
  const bodyText = plain.subarray(headerEnd + 1).toString("utf8");
  const events: any[] = [];
  if (bodyText.length > 0) {
    const lines = bodyText.split("\n");
    if (lines.length > 0 && lines[lines.length - 1] === "") lines.pop();
    for (let index = 0; index < lines.length; index += 1) {
      const line = lines[index]!;
      if (line === "") throw new Error("会话日志存在空行");
      let event: unknown;
      try {
        event = JSON.parse(line);
      } catch {
        throw new Error("会话事件不是合法 JSON");
      }
      if (typeof event !== "object" || event === null || Array.isArray(event)) throw new Error("会话事件无效");
      const candidate = event as { type?: unknown; seq?: unknown };
      if (typeof candidate.type !== "string" || typeof candidate.seq !== "number" || candidate.seq !== index) {
        throw new Error("会话事件 seq 不稠密或类型缺失");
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
    events,
  };
}

function splitHeaderLine(plain: Buffer): { headerFrame: Buffer; body: Buffer } {
  const newline = plain.indexOf(10);
  if (newline < 0) throw new Error("会话日志缺少 header 行");
  return { headerFrame: plain.subarray(0, newline + 1), body: plain.subarray(newline + 1) };
}

export function encodeSessionLog(plain: Buffer): Buffer {
  const { headerFrame, body } = splitHeaderLine(plain);
  const frames: Buffer[] = [compressZstdFrame(headerFrame)];
  if (body.length > 0) frames.push(compressZstdFrame(body));
  return Buffer.concat(frames);
}

// L1 无损重封装：明文逐字节一致，重新封装为 2 个带 checksum 的帧。
export function buildLosslessLog(plain: Buffer): Buffer {
  const { headerFrame, body } = splitHeaderLine(plain);
  if (body.length === 0) throw new Error("EMPTY_CONTENT");
  return Buffer.concat([compressZstdFrame(headerFrame), compressZstdFrame(body)]);
}

export const encodeLosslessLog = buildLosslessLog;

export interface BuildDigestLogInput {
  readonly header: SessionHeaderJson | SessionHeaderLike;
  readonly headerLine?: Buffer | string;
  readonly sessionId?: string;
  readonly projectKey: string;
  readonly bucketKey: string;
  readonly level: Level;
  readonly digest: Digest;
  readonly originalHash: string;
  readonly inputHash: string;
  readonly chain: readonly ChainEntry[];
  readonly reason?: "initial" | "rebucket" | "orphan" | "new_content" | "retry" | "force";
  readonly activityAt: number;
  readonly model: ModelRef | null;
  readonly processedAt: number;
  readonly originalFile: number;
  readonly originalPlain: number;
  readonly generatorVersion?: string | null;
  readonly inputMeta?: ExtractedInputMeta | null;
  readonly usage?: AiUsage | null;
  readonly idFactory?: () => string;
}

export interface BuiltDigestLog {
  readonly targetBytes: Buffer;
  readonly targetPlain: Buffer;
  readonly targetPlainHash: string;
  readonly events: readonly any[];
}

function digestContent(state: { title: string; digest: Digest; activityAt: number; level: Level; originalHash: string; inputHash: string; projectKey: string; bucketKey: string; chain: readonly ChainEntry[]; model: ModelRef | null; processedAt: number; originalFile: number; originalPlain: number; sessionId: string; generatorVersion?: string | null; inputMeta?: ExtractedInputMeta | null; usage?: AiUsage | null }): any {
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
    usage: state.usage ?? null,
  };
}

export function buildDigestEvents(input: BuildDigestLogInput, chain: readonly ChainEntry[] = input.chain): any[] {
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
      id: makeId(),
    },
    surfaceOp: "append",
  };
  const titleEvent = {
    type: "session/title",
    seq: 1,
    time: input.activityAt,
    data: { title: digest.title, messageSeqs: [], source: { kind: "user" } },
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
      usage: input.usage ?? null,
    }),
  };
  return [message, titleEvent, recordEvent];
}

export function buildDigestLog(input: BuildDigestLogInput): BuiltDigestLog {
  let headerLineBuffer: Buffer;
  if (input.headerLine !== undefined) {
    headerLineBuffer = typeof input.headerLine === "string" ? Buffer.from(input.headerLine, "utf8") : Buffer.from(input.headerLine);
    if (headerLineBuffer.length === 0 || headerLineBuffer[headerLineBuffer.length - 1] !== 10) {
      headerLineBuffer = Buffer.concat([headerLineBuffer, Buffer.from("\n", "utf8")]);
    }
    if (headerLineBuffer.indexOf(10) !== headerLineBuffer.length - 1) throw new Error("header 帧必须恰好一行");
  } else {
    headerLineBuffer = Buffer.from(`${JSON.stringify(input.header)}\n`, "utf8");
  }
  const events = buildDigestEvents(input);
  const bodyLines = events.map((event) => JSON.stringify(event)).join("\n") + "\n";
  const targetPlain = Buffer.concat([headerLineBuffer, Buffer.from(bodyLines, "utf8")]);
  const targetBytes = Buffer.concat([compressZstdFrame(headerLineBuffer), compressZstdFrame(Buffer.from(bodyLines, "utf8"))]);
  const targetPlainHash = sha256Hex(targetPlain);
  // 编码后自校验（写阶段文件前）：首帧单行、checksum 可解、明文哈希一致。
  const verified = decodeSessionLog(targetBytes);
  if (!verified.headerLineBuffer.equals(headerLineBuffer)) throw new Error("编码校验失败：header 帧不一致");
  if (verified.events.length !== 3) throw new Error("编码校验失败：事件数不为 3");
  if (sha256Hex(verified.plain) !== targetPlainHash) throw new Error("编码校验失败：明文哈希不一致");
  return { targetBytes, targetPlain, targetPlainHash, events };
}

// ---------------------------------------------------------------------------
// 路径 guard（跨平台）
// ---------------------------------------------------------------------------

export function isSessionLogPath(logPath: string, dshHome: string, pathImpl: typeof path = path): boolean {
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

export function resolveDshHome(logPath: string): string {
  const env = typeof process.env.DSH_HOME === "string" ? process.env.DSH_HOME.trim() : "";
  if (env.length > 0) return path.resolve(env);
  return path.resolve(path.dirname(logPath), "../../..");
}

export function isSafeSessionId(sessionId: unknown): sessionId is string {
  return typeof sessionId === "string" && SAFE_SESSION_ID_PATTERN.test(sessionId);
}

export function backupPathFor(targetPath: string, sessionId: string, now: number, uuid8: string): string {
  const dshHome = resolveDshHome(targetPath);
  return path.join(dshHome, BACKUP_DIRNAME, BACKUPS_DIRNAME, sessionId, `${now}-${uuid8}.jsonl.zstd`);
}

// ---------------------------------------------------------------------------
// 插件记录与 best-effort 恢复
// ---------------------------------------------------------------------------

export function pluginRecordOf(event: any): any | undefined {
  if (!event || typeof event !== "object") return undefined;
  if (event.ignorable !== true) return undefined;
  if (typeof event.type !== "string" || !PLUGIN_RECORD_TYPE_PATTERN.test(event.type)) return undefined;
  return event;
}

function isDigestShape(value: unknown): value is Digest {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return false;
  const digest = value as Record<string, unknown>;
  if (typeof digest.title !== "string" || typeof digest.summary !== "string") return false;
  for (const key of ["facts", "decisions", "files", "preferences", "openItems"]) {
    const list = digest[key];
    if (!Array.isArray(list) || list.some((item) => typeof item !== "string")) return false;
  }
  return true;
}

export function archiveDigestRecordOf(event: any): { event: any; data: any } | undefined {
  if (!event || typeof event !== "object") return undefined;
  if (event.type !== PLUGIN_RECORD_TYPE || event.ignorable !== true) return undefined;
  const data = event.data;
  if (typeof data !== "object" || data === null || Array.isArray(data)) return undefined;
  if (data.schema !== 1) return undefined;
  if (typeof data.sessionId !== "string" || typeof data.originalHash !== "string" || typeof data.inputHash !== "string") return undefined;
  if (typeof data.projectKey !== "string" || typeof data.bucketKey !== "string") return undefined;
  if (typeof data.level !== "number" || data.level < 1 || data.level > 5) return undefined;
  if (typeof data.digestHash !== "string" || typeof data.title !== "string") return undefined;
  if (!isDigestShape(data.digest)) return undefined;
  if (!Array.isArray(data.chain)) return undefined;
  if (typeof data.bytes !== "object" || data.bytes === null) return undefined;
  if (typeof data.bytes.originalFile !== "number" || typeof data.bytes.originalPlain !== "number") return undefined;
  if (typeof data.activityAt !== "number" || typeof data.processedAt !== "number") return undefined;
  return { event, data };
}

function headerSnapshotOf(header: SessionHeaderLike): RecordHeaderSnapshot {
  const snapshot: { createdAt: number; isSeeded: boolean; origin?: string; delegationDepth: number; agentPreset?: string } = {
    createdAt: header.createdAt,
    isSeeded: header.isSeeded === true,
    delegationDepth: typeof header.delegationDepth === "number" ? header.delegationDepth : 0,
  };
  if (typeof header.origin === "string") snapshot.origin = header.origin;
  if (typeof header.agentPreset === "string") snapshot.agentPreset = header.agentPreset;
  return snapshot;
}

export { headerSnapshotOf };

export interface RecoverStatLike {
  readonly header?: SessionHeaderLike;
  readonly sizeBytes?: number;
  readonly plain?: Buffer | string;
  readonly plainBytes?: Buffer | string;
  readonly plainText?: string;
  readonly currentHash?: string;
  readonly [key: string]: unknown;
}

export function recoverRecordFromLog(
  events: readonly any[],
  header: SessionHeaderLike,
  workspaces: readonly WorkspaceLike[] | undefined,
  stat: RecoverStatLike | undefined,
  now: number,
  plainInput?: Buffer | string | { plain?: Buffer | string; currentHash?: string; currentFile?: number },
): CompressionRecord | null {
  if (!Array.isArray(events)) return null;
  let found: { event: any; data: any } | undefined;
  for (let index = events.length - 1; index >= 0; index -= 1) {
    const candidate = archiveDigestRecordOf(events[index]);
    if (candidate) {
      found = candidate;
      break;
    }
  }
  if (!found) return null;
  const data = found.data;
  const effectiveHeader = (stat?.header ?? header) as SessionHeaderLike;
  if (!effectiveHeader || typeof effectiveHeader.id !== "string" || typeof effectiveHeader.createdAt !== "number") return null;

  let plain: Buffer | string | undefined;
  if (plainInput !== undefined) {
    plain = typeof plainInput === "object" && !Buffer.isBuffer(plainInput) ? plainInput.plain : (plainInput as Buffer | string);
  } else if (stat?.plain !== undefined) plain = stat.plain;
  else if (stat?.plainBytes !== undefined) plain = stat.plainBytes;
  else if (typeof stat?.plainText === "string") plain = stat.plainText;
  let plainBuffer: Buffer;
  if (plain === undefined) {
    // 无原始明文可用时以事件 JSON 序列化重建（best-effort；调用方应以真实明文覆盖哈希字段）。
    plainBuffer = Buffer.from(events.map((event) => JSON.stringify(event)).join("\n") + "\n", "utf8");
  } else {
    plainBuffer = typeof plain === "string" ? Buffer.from(plain, "utf8") : Buffer.from(plain);
  }
  const currentHash = sha256Hex(plainBuffer);
  const currentPlain = plainBuffer.length;
  const currentFile = typeof stat?.sizeBytes === "number" && Number.isFinite(stat.sizeBytes) ? stat.sizeBytes : currentPlain;

  const projectKeyValue: string = data.projectKey;
  const cwd = typeof effectiveHeader.cwd === "string" ? effectiveHeader.cwd : undefined;
  const workspacesList = workspaces ?? [];
  const workspaceHit = workspacesList.some((workspace) => workspace.id === projectKeyValue);
  let project: { key: string; workspaceId?: string; cwd?: string; title: string };
  if (workspaceHit) {
    project = {
      key: projectKeyValue,
      workspaceId: projectKeyValue,
      ...(cwd !== undefined ? { cwd } : {}),
      title: projectTitle({ key: projectKeyValue, workspaceId: projectKeyValue, cwd }, workspacesList),
    };
  } else if (projectKeyValue.startsWith("cwd:")) {
    const projectCwd = cwd ?? projectKeyValue.slice(4);
    project = {
      key: projectKeyValue,
      cwd: projectCwd,
      title: projectTitle({ key: projectKeyValue, cwd: projectCwd }, workspacesList),
    };
  } else {
    project = {
      key: projectKeyValue,
      ...(cwd !== undefined ? { cwd } : {}),
      title: projectTitle({ key: projectKeyValue, cwd }, workspacesList),
    };
  }

  const processedAt = data.processedAt;
  const originalFile = data.bytes.originalFile;
  const originalPlain = data.bytes.originalPlain;
  const model: ModelRef | null = data.model && typeof data.model === "object" && typeof data.model.provider === "string" && typeof data.model.model === "string"
    ? { provider: data.model.provider, model: data.model.model, ...(typeof data.model.effort === "string" ? { effort: data.model.effort } : {}) }
    : null;
  const chain: ChainEntry[] = data.chain.map((entry: any) => ({
    level: entry.level,
    bucketKey: entry.bucketKey,
    digestHash: entry.digestHash ?? null,
    inputHash: entry.inputHash,
    fileBytes: entry.fileBytes,
    plainBytes: entry.plainBytes,
    at: entry.at,
    reason: entry.reason,
    model: entry.model ?? null,
  }));
  const digest: Digest = {
    title: data.digest.title,
    summary: data.digest.summary,
    facts: [...data.digest.facts],
    decisions: [...data.digest.decisions],
    files: [...data.digest.files],
    preferences: [...data.digest.preferences],
    openItems: [...data.digest.openItems],
  };
  const rawInputMeta = data.inputMeta;
  const inputMeta = rawInputMeta && typeof rawInputMeta === "object"
    && (rawInputMeta.source === "log" || rawInputMeta.source === "previous_digest")
    && typeof rawInputMeta.extractedChars === "number"
    && typeof rawInputMeta.sentChars === "number"
    && typeof rawInputMeta.truncated === "boolean"
    && typeof rawInputMeta.chunks === "number"
    ? {
      source: rawInputMeta.source,
      extractedChars: rawInputMeta.extractedChars,
      sentChars: rawInputMeta.sentChars,
      truncated: rawInputMeta.truncated,
      chunks: rawInputMeta.chunks,
    }
    : null;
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
    level: data.level as Level,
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
      savedPlain: Math.max(0, originalPlain - currentPlain),
    },
    model,
    orphan: false,
    orphanAt: null,
    lastAttempt: {
      bucketKey: data.bucketKey,
      level: data.level as Level,
      action: "digest",
      outcome: "completed",
      code: null,
      at: processedAt,
    },
    createdAt: processedAt,
    updatedAt: processedAt,
    generatorVersion: typeof data.generatorVersion === "string" ? data.generatorVersion : null,
    inputMeta,
    usage,
  };
}

export { canonicalDigestJson };

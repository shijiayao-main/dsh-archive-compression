// 单会话改写状态机：reserveDeletion → stage → backup → pendingRewrite → rename → validate → cache → commit（§5.5/§6）。
import { randomUUID } from "node:crypto";
import { access, chmod, mkdir, open, readFile, readdir, rename, unlink } from "node:fs/promises";
import path from "node:path";
import {
  BACKUPS_DIRNAME,
  BACKUP_DIRNAME,
  DIGEST_GENERATOR_VERSION,
  WARNING_CODES,
  type AiUsage,
  type ChainEntry,
  type CompressionRecord,
  type Digest,
  type ExtractedInputMeta,
  type Level,
  type ModelRef,
  type PendingRestore,
  type PendingRewrite,
  type PluginState,
  type RecordBytes,
  type RecordHeaderSnapshot,
  type RunJob,
  type RunJobItem,
  type SessionHeaderLike,
  type SessionPersistenceSnapshotLike,
  type WorkspaceLike,
  type WorkspaceRegistryLike,
} from "./contracts.js";
import {
  canonicalDigestJson,
  digestHashOf,
  renderDigestText,
  sha256Hex,
} from "./digest.js";
import { extractSessionInputDetailed } from "./session-evidence.js";
import { ArchiveModelError, generateDigest, probeLlmStatus, type GenerateDigestResult } from "./llm.js";
import { canonicalCwd, projectTitle, resolveTimeZone } from "./policy.js";
import { refreshProjectionCache, validateRewrittenLog } from "./projection.js";
import {
  buildLosslessLog,
  buildDigestLog,
  backupPathFor,
  decodeSessionLog,
  headerSnapshotOf,
  isSafeSessionId,
  isSessionLogPath,
  resolveDshHome,
} from "./session-log.js";
import { inspectSession, liveProtection, readSettings, service, UntrustedLiveError, type ActionKind, type InspectedSession, type InspectResult, type TargetProject } from "./scanner.js";
import type { StateStore } from "./state.js";

// ---------------------------------------------------------------------------
// 取消归档内存标记（§6.5）
// ---------------------------------------------------------------------------

const unarchivingSessions = new Set<string>();
export function markUnarchiving(sessionId: string): void {
  unarchivingSessions.add(sessionId);
}
export function isUnarchiving(sessionId: string): boolean {
  return unarchivingSessions.has(sessionId);
}
export function clearUnarchiving(sessionId: string): void {
  unarchivingSessions.delete(sessionId);
}

function logWarn(ctx: any, code: string, detail?: string): void {
  try {
    ctx?.logger?.warn?.(`archive-compression: ${code}${detail ? `: ${detail}` : ""}`);
  } catch {
    // ignore
  }
}

function isArchived(ctx: any, sessionId: string): boolean {
  const registry: WorkspaceRegistryLike | undefined = service(ctx, "workspaceRegistry");
  const ids = registry?.archivedSessionIds;
  return Array.isArray(ids) && ids.includes(sessionId);
}

async function exists(target: string): Promise<boolean> {
  try {
    await access(target);
    return true;
  } catch {
    return false;
  }
}

async function syncDirectory(directory: string): Promise<void> {
  try {
    const handle = await open(directory, "r");
    try {
      await handle.sync();
    } finally {
      await handle.close();
    }
  } catch {
    // 目录 fsync 在部分平台不支持：容忍失败（§6.3）
  }
}

async function writeDurable(filePath: string, data: Buffer, flag: "wx" | "w" = "wx", mode?: number): Promise<void> {
  const handle = mode === undefined ? await open(filePath, flag) : await open(filePath, flag, mode);
  try {
    await handle.writeFile(data);
    await handle.sync();
  } finally {
    await handle.close();
  }
}

async function tightenMode(target: string, mode: number): Promise<void> {
  try {
    await chmod(target, mode);
  } catch {
    // 目录/文件权限收紧为 best-effort（Windows/EPERM 等容忍失败，§6.3 step 6）。
  }
}

async function safeUnlink(target: string | null | undefined, ctx?: any, warning?: string): Promise<void> {
  if (!target) return;
  try {
    await unlink(target);
  } catch (error: any) {
    if (error?.code !== "ENOENT" && ctx && warning) logWarn(ctx, warning, String(error?.message ?? error));
  }
}

// ---------------------------------------------------------------------------
// 记录构造
// ---------------------------------------------------------------------------

export function headerRecordSnapshot(header: SessionHeaderLike): RecordHeaderSnapshot {
  return headerSnapshotOf(header);
}

export interface OriginalRecordInput {
  readonly sessionId: string;
  readonly project: TargetProject;
  readonly header: SessionHeaderLike;
  readonly title: string;
  readonly activityAt: number;
  readonly currentHash: string;
  readonly currentFile: number;
  readonly currentPlain: number;
  readonly model: ModelRef | null;
  readonly now: number;
  readonly outcome: "failed" | "skipped";
  readonly error: { code: string; message: string; at: number } | null;
  readonly lastAttempt: CompressionRecord["lastAttempt"];
  readonly orphan?: boolean;
  readonly orphanAt?: number | null;
  readonly usage?: AiUsage | null;
}

export function buildOriginalRecord(input: OriginalRecordInput): CompressionRecord {
  const bytes: RecordBytes = {
    originalFile: input.currentFile,
    originalPlain: input.currentPlain,
    currentFile: input.currentFile,
    currentPlain: input.currentPlain,
    savedFile: 0,
    savedPlain: 0,
  };
  return {
    schema: 1,
    sessionId: input.sessionId,
    project: { key: input.project.key, ...(input.project.workspaceId !== undefined ? { workspaceId: input.project.workspaceId } : {}), ...(input.project.cwd !== undefined ? { cwd: input.project.cwd } : {}), title: input.project.title },
    header: headerRecordSnapshot(input.header),
    title: input.title,
    activityAt: input.activityAt,
    originalHash: input.currentHash,
    currentHash: input.currentHash,
    bucketKey: null,
    level: 0,
    mode: "original",
    digest: null,
    digestHash: null,
    chain: [],
    state: input.outcome === "skipped" ? "skipped" : "failed",
    skipReason: input.outcome === "skipped" ? "NO_GAIN" : null,
    error: input.error,
    bytes,
    model: input.model,
    orphan: input.orphan ?? false,
    orphanAt: input.orphanAt ?? null,
    lastAttempt: input.lastAttempt,
    createdAt: input.now,
    updatedAt: input.now,
    usage: input.usage ?? null,
  };
}

function originalBaselines(record: CompressionRecord | null, reason: string, currentHash: string, sourceFile: number, sourcePlain: number): { originalFile: number; originalPlain: number; originalHash: string } {
  if (!record || reason === "initial" || reason === "new_content") {
    return { originalFile: sourceFile, originalPlain: sourcePlain, originalHash: currentHash };
  }
  if (record.currentHash === currentHash) {
    return { originalFile: record.bytes.originalFile, originalPlain: record.bytes.originalPlain, originalHash: record.originalHash };
  }
  return { originalFile: record.bytes.originalFile, originalPlain: record.bytes.originalPlain, originalHash: record.originalHash };
}

function toProjectRecord(project: TargetProject): CompressionRecord["project"] {
  return {
    key: project.key,
    ...(project.workspaceId !== undefined ? { workspaceId: project.workspaceId } : {}),
    ...(project.cwd !== undefined ? { cwd: project.cwd } : {}),
    title: project.title,
  };
}

// ---------------------------------------------------------------------------
// 单会话处理
// ---------------------------------------------------------------------------

export interface ProcessOptions {
  readonly config?: any;
  readonly now?: () => number;
  readonly timeZone?: string;
  readonly trigger?: "manual" | "auto";
  readonly unarchiving?: Set<string>;
  readonly force?: boolean;
}

function unarchivingMarked(options: ProcessOptions, sessionId: string): boolean {
  if (options.unarchiving) return options.unarchiving.has(sessionId);
  return isUnarchiving(sessionId);
}

export interface ProcessResult {
  readonly sessionId: string;
  readonly state: "completed" | "failed" | "skipped";
  readonly code: string | null;
  readonly message?: string;
  readonly projectKey?: string;
  readonly bucketKey?: string | null;
  readonly level?: Level;
  readonly action?: ActionKind;
  readonly beforeBytes?: number;
  readonly afterBytes?: number;
}

function skippedResult(sessionId: string, code: string, message?: string, extra?: Partial<ProcessResult>): ProcessResult {
  return { sessionId, state: "skipped", code, ...(message ? { message } : {}), ...extra };
}

function failedResult(sessionId: string, code: string, message: string, extra?: Partial<ProcessResult>): ProcessResult {
  return { sessionId, state: "failed", code, message, ...extra };
}

async function updateRecordOnly(stateStore: StateStore, mutate: (state: PluginState) => void): Promise<void> {
  if (typeof stateStore.update === "function") {
    await stateStore.update(mutate);
    return;
  }
  const state = stateStore.get();
  mutate(state);
  await stateStore.set(state);
}

export async function processSession(ctx: any, stateStore: StateStore, sessionId: string, options: ProcessOptions = {}): Promise<ProcessResult> {
  const nowFn = options.now ?? Date.now;
  const now = nowFn();
  const settings = readSettings(ctx, options.config);
  const registry: WorkspaceRegistryLike | undefined = service(ctx, "workspaceRegistry");
  const persistence: any = service(ctx, "sessionPersistence");
  if (!registry || typeof registry.list !== "function") return failedResult(sessionId, "WRITE_FAILED", "workspaceRegistry 服务不可用");
  if (!persistence || typeof persistence.stat !== "function" || typeof persistence.open !== "function" || typeof persistence.reserveDeletion !== "function") {
    return failedResult(sessionId, "WRITE_FAILED", "sessionPersistence 服务不可用");
  }
  // 非 live 可信性三态：不可信 → 不取锁/AI/stage（§4.3 step 4 / §5.5 step 1）。
  const live = liveProtection(ctx, sessionId);
  if (!live.trusted) return failedResult(sessionId, "UNTRUSTED_LIVE_CHECK", live.error ?? "无法证明会话非 live");
  if (!isArchived(ctx, sessionId) || unarchivingMarked(options, sessionId)) return skippedResult(sessionId, "UNARCHIVED");

  const state = stateStore.get();
  if (state.pendingRewrite?.sessionId === sessionId) return skippedResult(sessionId, "RECOVERY_REQUIRED");

  const workspaces = registry.list() ?? [];
  const timeZone = options.timeZone ?? resolveTimeZone();
  const llmAvailable = (await probeLlmStatus(ctx)).available;
  let inspection: InspectResult;
  try {
    inspection = await inspectSession(ctx, sessionId, {
      state,
      now,
      timeZone,
      workspaces,
      archivedIds: registry.archivedSessionIds ?? [],
      llmAvailable,
      force: options.force === true,
    });
  } catch (error) {
    if (error instanceof UntrustedLiveError) return failedResult(sessionId, "UNTRUSTED_LIVE_CHECK", error.message);
    throw error;
  }
  if (!inspection.ok) {
    if (inspection.reason === "UP_TO_DATE") return skippedResult(sessionId, "UP_TO_DATE", undefined, inspection.projectKey ? { projectKey: inspection.projectKey } : undefined);
    return skippedResult(sessionId, inspection.reason, inspection.detail, inspection.projectKey ? { projectKey: inspection.projectKey } : undefined);
  }
  const session = inspection.session;
  const classification = session.classification;

  // L1 orphan（record 模式）：仅提交 record 更新，不重写日志
  if (classification.action === "record") {
    const existing = session.record;
    if (!existing) return skippedResult(sessionId, "UP_TO_DATE");
    const chainEntry: ChainEntry = {
      level: 1,
      bucketKey: classification.bucketKey,
      digestHash: null,
      inputHash: existing.originalHash,
      fileBytes: existing.bytes.currentFile,
      plainBytes: existing.bytes.currentPlain,
      at: now,
      reason: classification.reason,
      model: null,
    };
    const nextRecord: CompressionRecord = {
      ...existing,
      project: toProjectRecord(session.targetProject),
      bucketKey: existing.bucketKey,
      level: existing.level,
      chain: [...existing.chain, chainEntry],
      state: "completed",
      skipReason: null,
      error: null,
      orphan: true,
      orphanAt: session.orphanTransition ? now : existing.orphanAt,
      lastAttempt: { bucketKey: classification.bucketKey, level: classification.level, action: "record", outcome: "completed", code: null, at: now },
      updatedAt: now,
    };
    await updateRecordOnly(stateStore, (draft) => {
      draft.records[sessionId] = nextRecord;
    });
    return { sessionId, state: "completed", code: null, projectKey: session.targetProject.key, bucketKey: classification.bucketKey, level: classification.level, action: "record", beforeBytes: session.currentFileBytes, afterBytes: session.currentFileBytes };
  }

  // 取锁（跨进程写锁）；锁冲突 → LOCKED
  let reservation: any;
  try {
    reservation = await persistence.reserveDeletion(sessionId);
  } catch (error: any) {
    if (error?.name === "SessionAlreadyOwnedError") return skippedResult(sessionId, "LOCKED");
    return failedResult(sessionId, "WRITE_FAILED", String(error?.message ?? error), { projectKey: session.targetProject.key });
  }

  let result: ProcessResult | null = null;
  try {
    // 锁内复查
    const freshState = stateStore.get();
    if (!isArchived(ctx, sessionId) || unarchivingMarked(options, sessionId)) return (result = skippedResult(sessionId, "UNARCHIVED"));
    if (freshState.pendingRewrite?.sessionId === sessionId) return (result = skippedResult(sessionId, "RECOVERY_REQUIRED"));
    const recheck = await inspectSession(ctx, sessionId, {
      state: freshState,
      now: nowFn(),
      timeZone,
      workspaces,
      archivedIds: registry.archivedSessionIds ?? [],
      llmAvailable,
      force: options.force === true,
    });
    if (!recheck.ok) {
      if (recheck.reason === "UP_TO_DATE") return (result = skippedResult(sessionId, "UP_TO_DATE"));
      if (recheck.reason === "LIVE") return (result = skippedResult(sessionId, "LIVE"));
      return (result = skippedResult(sessionId, recheck.reason, recheck.detail));
    }
    const current: InspectedSession = recheck.session;
    const plan = current.classification;
    const oldRecord = freshState.records[sessionId] ?? null;

    const targetPath = current.stat.location!.path;
    let sourceBytes: Buffer;
    try {
      sourceBytes = await readFile(targetPath);
    } catch (error: any) {
      return (result = failedResult(sessionId, "WRITE_FAILED", `读取会话日志失败：${String(error?.message ?? error)}`, { projectKey: current.targetProject.key }));
    }
    const sourceDecoded = decodeSessionLog(sourceBytes);
    if (sha256Hex(sourceDecoded.plain) !== current.currentHash) {
      return (result = failedResult(sessionId, "WRITE_FAILED", "会话内容在锁定前发生变化", { projectKey: current.targetProject.key }));
    }

    let digest: Digest | null = null;
    let model: ModelRef | null = null;
    let inputHash: string;
    let inputMeta: ExtractedInputMeta | null = null;
    // 最近一次 AI 生成尝试已回报的用量（含失败/截断）；无损/L1 路径保留已有值，不伪造成 0。
    let usage: AiUsage | null = oldRecord?.usage ?? null;
    let targetBytes: Buffer;
    let targetPlain: Buffer;
    let targetPlainHash: string;
    let mode: "lossless" | "digest";
    const baselines = originalBaselines(oldRecord, plan.reason, current.currentHash, current.currentFileBytes, current.currentPlainBytes);
    let computedChainEntry: ChainEntry | null = null;

    if (plan.action === "lossless") {
      try {
        targetBytes = buildLosslessLog(sourceDecoded.plain);
      } catch (error: any) {
        return (result = failedResult(sessionId, "WRITE_FAILED", `构建无损日志失败：${String(error?.message ?? error)}`));
      }
      targetPlain = sourceDecoded.plain;
      targetPlainHash = current.currentHash;
      inputHash = current.currentHash;
      mode = "lossless";
    } else {
      const usePreviousDigest = current.record !== null && current.record.mode === "digest" && current.record.digest !== null
        && (plan.reason === "rebucket" || plan.reason === "orphan" || plan.reason === "retry" || plan.reason === "force");
      let generated: GenerateDigestResult;
      let inputMetaBase: Omit<ExtractedInputMeta, "chunks"> | null = null;
      try {
        let extractedText: string | null = null;
        let digestInput: string | null = null;
        if (usePreviousDigest) {
          digestInput = canonicalDigestJson(current.record!.digest!);
          inputMetaBase = {
            source: "previous_digest",
            extractedChars: Array.from(digestInput).length,
            sentChars: Array.from(digestInput).length,
            truncated: false,
          };
        } else {
          const extraction = extractSessionInputDetailed(sourceDecoded.events);
          extractedText = extraction.text;
          inputMetaBase = {
            source: "log",
            extractedChars: extraction.extractedChars,
            sentChars: extraction.sentChars,
            truncated: extraction.truncated,
          };
        }
        generated = await generateDigest(ctx, {
          level: plan.level,
          projectTitle: current.targetProject.title,
          title: current.title,
          activityAt: current.activityAt,
          digestInput,
          extractedText,
        });
        inputMeta = { ...inputMetaBase!, chunks: generated.chunks };
        usage = generated.usage;
      } catch (error: any) {
        const code = error instanceof ArchiveModelError ? error.code : "NETWORK";
        const message = error instanceof Error ? error.message : String(error);
        // 失败也消耗了 token；error.usage 是失败前已回报的调用汇总。
        usage = error instanceof ArchiveModelError ? (error.usage ?? null) : null;
        const lastAttempt = { bucketKey: plan.bucketKey, level: plan.level, action: plan.action, outcome: "failed" as const, code, at: now };
        if (oldRecord) {
          const nextRecord: CompressionRecord = {
            ...oldRecord,
            state: "failed",
            skipReason: null,
            error: { code, message, at: now },
            lastAttempt,
            usage,
            updatedAt: now,
          };
          await updateRecordOnly(stateStore, (draft) => {
            draft.records[sessionId] = nextRecord;
          });
        } else {
          const nextRecord = buildOriginalRecord({
            sessionId,
            project: current.targetProject,
            header: current.header,
            title: current.title,
            activityAt: current.activityAt,
            currentHash: current.currentHash,
            currentFile: current.currentFileBytes,
            currentPlain: current.currentPlainBytes,
            model: null,
            now,
            outcome: "failed",
            error: { code, message, at: now },
            lastAttempt,
            usage,
          });
          await updateRecordOnly(stateStore, (draft) => {
            draft.records[sessionId] = nextRecord;
          });
        }
        return (result = failedResult(sessionId, code, message, { projectKey: current.targetProject.key, bucketKey: plan.bucketKey, level: plan.level, action: plan.action, beforeBytes: current.currentFileBytes }));
      }
      digest = generated.digest;
      model = generated.model;
      inputHash = generated.inputHash;
      // new_content 时历史链归零（F-07）：plugin record 与 newRecord.chain 都只含本次 entry。
      const baseChain = plan.reason === "new_content" ? [] : (oldRecord?.chain ?? []);
      // 同一轮尝试内固定 message id：不动点循环中 targetBytes 长度必须确定，
      // 否则每轮 randomUUID 会让 zstd 压缩长度 ±1 抖动（W4-fix 追加修复）。
      const buildLog = (chain: readonly ChainEntry[], messageId: string) => buildDigestLog({
        idFactory: () => messageId,
        header: current.header as any,
        headerLine: sourceDecoded.headerLineBuffer,
        sessionId,
        projectKey: current.targetProject.key,
        bucketKey: plan.bucketKey,
        level: plan.level,
        digest: digest!,
        originalHash: baselines.originalHash,
        inputHash,
        chain,
        reason: plan.reason,
        activityAt: current.activityAt,
        model,
        processedAt: now,
        originalFile: baselines.originalFile,
        originalPlain: baselines.originalPlain,
        generatorVersion: DIGEST_GENERATOR_VERSION,
        inputMeta,
        usage,
      });
      // plugin record 内嵌完整链（与 newRecord.chain 一致）；chain 条目的 fileBytes/plainBytes
      // 依赖编码结果，迭代至不动点后再定稿。
      const initialChainEntry: ChainEntry = {
        level: plan.level,
        bucketKey: plan.bucketKey,
        digestHash: digestHashOf(digest!),
        inputHash,
        fileBytes: 0,
        plainBytes: 0,
        at: now,
        reason: plan.reason,
        model,
      };
      let chainEntry: ChainEntry | null = null;
      let built: ReturnType<typeof buildLog> | null = null;
      // 极少数 message id 会使自引用的 fileBytes 长度在 L 与 L±1 之间振荡（映射无不动点）：
      // 每个 id 内部迭代固定 id，若该 id 不收敛则换 id 重试；正常 1–2 次即收敛。
      for (let attempt = 0; attempt < 20 && built === null; attempt += 1) {
        const messageId = randomUUID();
        let candidate = initialChainEntry;
        let log = buildLog([...baseChain, candidate], messageId);
        let attemptConverged = false;
        for (let pass = 0; pass < 10; pass += 1) {
          if (candidate.fileBytes === log.targetBytes.length && candidate.plainBytes === log.targetPlain.length) {
            attemptConverged = true;
            break;
          }
          candidate = { ...candidate, fileBytes: log.targetBytes.length, plainBytes: log.targetPlain.length };
          log = buildLog([...baseChain, candidate], messageId);
        }
        if (!attemptConverged) {
          attemptConverged = candidate.fileBytes === log.targetBytes.length && candidate.plainBytes === log.targetPlain.length;
        }
        if (attemptConverged) {
          chainEntry = candidate;
          built = log;
        }
      }
      if (!chainEntry || !built) {
        // 不静默写入不一致的 record/plugin record；失败路径只返回 WRITE_FAILED，不触碰会话日志。
        throw new Error("摘要日志 chain 条目字节数与编码结果不收敛");
      }
      computedChainEntry = chainEntry;
      targetBytes = built.targetBytes;
      targetPlain = built.targetPlain;
      targetPlainHash = built.targetPlainHash;
      mode = "digest";
    }

    // NO_GAIN：不写盘
    if (targetBytes.length >= sourceBytes.length) {
      const lastAttempt = { bucketKey: plan.bucketKey, level: plan.level, action: plan.action, outcome: "skipped" as const, code: "NO_GAIN", at: now };
      let nextRecord: CompressionRecord;
      if (oldRecord && plan.reason === "new_content") {
        // 内容已变，旧摘要不再对应当前内容：重置为非压缩基线，避免下一轮再次成为候选（F-02）。
        const fresh = buildOriginalRecord({
          sessionId,
          project: current.targetProject,
          header: current.header,
          title: current.title,
          activityAt: current.activityAt,
          currentHash: current.currentHash,
          currentFile: current.currentFileBytes,
          currentPlain: current.currentPlainBytes,
          model,
          now,
          outcome: "skipped",
          error: null,
          lastAttempt,
          orphan: current.orphanTransition ? true : Boolean(oldRecord.orphan),
          orphanAt: current.orphanTransition ? now : (oldRecord.orphanAt ?? null),
          usage,
        });
        nextRecord = { ...fresh, createdAt: oldRecord.createdAt };
      } else if (oldRecord) {
        // orphan-only（或 rebucket/retry）NO_GAIN：保留 effective 压缩字段，仅收敛非压缩字段。
        const migrateOrphan = plan.reason === "orphan";
        nextRecord = {
          ...oldRecord,
          ...(migrateOrphan ? { project: toProjectRecord(current.targetProject), orphan: true, orphanAt: now } : {}),
          state: "skipped",
          skipReason: "NO_GAIN",
          error: null,
          lastAttempt,
          usage,
          updatedAt: now,
        };
      } else {
        nextRecord = buildOriginalRecord({
          sessionId,
          project: current.targetProject,
          header: current.header,
          title: current.title,
          activityAt: current.activityAt,
          currentHash: current.currentHash,
          currentFile: current.currentFileBytes,
          currentPlain: current.currentPlainBytes,
          model,
          now,
          outcome: "skipped",
          error: null,
          lastAttempt,
          orphan: current.orphanTransition,
          orphanAt: current.orphanTransition ? now : null,
          usage,
        });
      }
      nextRecord.fallback = plan.fallback;
      await updateRecordOnly(stateStore, (draft) => {
        draft.records[sessionId] = nextRecord;
      });
      return (result = { sessionId, state: "skipped", code: "NO_GAIN", beforeBytes: current.currentFileBytes, afterBytes: current.currentFileBytes, projectKey: current.targetProject.key, bucketKey: plan.bucketKey, level: plan.level, action: plan.action });
    }

    // 构建新 record
    const newChainEntry: ChainEntry = computedChainEntry ?? {
      level: plan.level,
      bucketKey: plan.bucketKey,
      digestHash: digest ? digestHashOf(digest) : null,
      inputHash,
      fileBytes: targetBytes.length,
      plainBytes: targetPlain.length,
      at: now,
      reason: plan.reason,
      model: digest ? model : null,
    };
    const becameOrphan = current.orphanTransition || (plan.reason === "new_content" && current.orphanTransition);
    const newRecord: CompressionRecord = {
      schema: 1,
      sessionId,
      project: toProjectRecord(current.targetProject),
      header: headerRecordSnapshot(current.header),
      title: digest ? digest.title : current.title,
      activityAt: current.activityAt,
      originalHash: baselines.originalHash,
      currentHash: targetPlainHash,
      bucketKey: plan.bucketKey,
      level: plan.level,
      mode,
      digest,
      digestHash: digest ? digestHashOf(digest) : null,
      chain: plan.reason === "new_content" ? [newChainEntry] : [...(oldRecord?.chain ?? []), newChainEntry],
      state: "completed",
      skipReason: null,
      error: null,
      bytes: {
        originalFile: baselines.originalFile,
        originalPlain: baselines.originalPlain,
        currentFile: targetBytes.length,
        currentPlain: targetPlain.length,
        savedFile: Math.max(0, baselines.originalFile - targetBytes.length),
        savedPlain: Math.max(0, baselines.originalPlain - targetPlain.length),
      },
      model: digest ? model : null,
      orphan: Boolean(oldRecord?.orphan || becameOrphan),
      orphanAt: current.orphanTransition ? now : (oldRecord?.orphanAt ?? null),
      lastAttempt: { bucketKey: plan.bucketKey, level: plan.level, action: plan.action, outcome: "completed", code: null, at: now },
      createdAt: oldRecord?.createdAt ?? now,
      updatedAt: now,
      generatorVersion: DIGEST_GENERATOR_VERSION,
      fallback: plan.fallback,
      inputMeta,
      usage,
      backupPath: null,
    };

    // 写 stage
    const stagePath = `${targetPath}.stage-${randomUUID()}`;
    try {
      await writeDurable(stagePath, targetBytes, "wx");
      await syncDirectory(path.dirname(targetPath));
    } catch (error: any) {
      await safeUnlink(stagePath);
      return (result = failedResult(sessionId, "WRITE_FAILED", `写入阶段文件失败：${String(error?.message ?? error)}`, { beforeBytes: sourceBytes.length }));
    }

    // 备份（backupMode="keep"）：同一内容链只保留最早一份备份，避免后续压缩覆盖原文备份。
    let backupPath: string | null = null;
    let backupFileBytes: number | null = null;
    let backupPlainHash: string | null = null;
    let createdBackupPath: string | null = null;
    const existingBackupPath = typeof oldRecord?.backupPath === "string" && oldRecord.backupPath.length > 0
      ? oldRecord.backupPath
      : null;
    const preserveExistingBackup = plan.reason !== "new_content" && existingBackupPath !== null && await exists(existingBackupPath);
    if (preserveExistingBackup) {
      backupPath = existingBackupPath;
      backupFileBytes = oldRecord?.backupFileBytes ?? null;
      backupPlainHash = oldRecord?.backupPlainHash ?? null;
    } else if (settings.backupMode === "keep") {
      backupPath = backupPathFor(targetPath, sessionId, now, randomUUID().slice(0, 8));
      const backupRoot = path.dirname(path.dirname(backupPath));
      const sessionDir = path.dirname(backupPath);
      try {
        // 备份目录 0700、文件 0600（显式设置，不依赖 umask，§6.3 step 6 / S-P1-1）。
        await mkdir(backupRoot, { recursive: true, mode: 0o700 });
        await mkdir(sessionDir, { recursive: true, mode: 0o700 });
        await tightenMode(backupRoot, 0o700);
        await tightenMode(sessionDir, 0o700);
        await writeDurable(backupPath, sourceBytes, "wx", 0o600);
        createdBackupPath = backupPath;
        backupFileBytes = sourceBytes.length;
        backupPlainHash = sourceDecoded.plain ? sha256Hex(sourceDecoded.plain) : current.currentHash;
      } catch (error: any) {
        await safeUnlink(stagePath);
        await safeUnlink(backupPath);
        return (result = failedResult(sessionId, "BACKUP_FAILED", `写入备份失败：${String(error?.message ?? error)}`, { beforeBytes: sourceBytes.length }));
      }
    }
    newRecord.backupPath = backupPath;
    newRecord.backupFileBytes = backupFileBytes;
    newRecord.backupPlainHash = backupPlainHash;

    // 持久化 pendingRewrite
    let rollbackPath = `${targetPath}.orig-${now}`;
    if (await exists(rollbackPath)) rollbackPath = `${targetPath}.orig-${now}-${randomUUID().slice(0, 8)}`;
    const pending: PendingRewrite = {
      sessionId,
      targetPath,
      stagePath,
      rollbackPath,
      corruptPath: null,
      backupPath: createdBackupPath,
      originalFileBytes: sourceBytes.length,
      originalPlainBytes: sourceDecoded.plain.length,
      originalPlainHash: current.currentHash,
      targetPlainHash,
      targetFileBytes: targetBytes.length,
      targetPlainBytes: targetPlain.length,
      newRecord,
      startedAt: now,
    };
    try {
      await updateRecordOnly(stateStore, (draft) => {
        draft.pendingRewrite = pending;
      });
    } catch (error: any) {
      await safeUnlink(stagePath);
      await safeUnlink(createdBackupPath);
      return (result = failedResult(sessionId, "WRITE_FAILED", `写入 pendingRewrite 失败：${String(error?.message ?? error)}`, { beforeBytes: sourceBytes.length }));
    }

    // 原子换名：目标先移开（不覆盖式 rename）
    let renamed = false;
    try {
      await rename(targetPath, rollbackPath);
      await syncDirectory(path.dirname(targetPath));
      await rename(stagePath, targetPath);
      await syncDirectory(path.dirname(targetPath));
      renamed = true;
    } catch (error: any) {
      logWarn(ctx, "WRITE_FAILED", `换名失败：${String(error?.message ?? error)}`);
      const recovered = await recoverPendingRewrite(ctx, stateStore, { now: nowFn(), sessionId });
      if (recovered.branch === "D") {
        return (result = failedResult(sessionId, "RECOVERY_REQUIRED", "换名失败且无法回滚", { beforeBytes: sourceBytes.length }));
      }
      return (result = failedResult(sessionId, "WRITE_FAILED", `换名失败：${String(error?.message ?? error)}`, { beforeBytes: sourceBytes.length }));
    }
    void renamed;

    // 取消归档检查（换名后、校验前）
    if (!isArchived(ctx, sessionId) || unarchivingMarked(options, sessionId)) {
      // 回滚到原文件
      const recovered = await rollbackAfterSwap(ctx, stateStore, sessionId, pending, nowFn(), { skipRecordFailure: true });
      if (!recovered) return (result = failedResult(sessionId, "RECOVERY_REQUIRED", "取消归档后回滚失败"));
      return (result = skippedResult(sessionId, "UNARCHIVED", undefined, { beforeBytes: sourceBytes.length }));
    }

    // 官方读取校验
    const expectedDigestText = digest ? renderDigestText(digest, plan.level) : undefined;
    const validation = await validateRewrittenLog(ctx, {
      sessionId,
      kind: mode === "digest" ? "digest" : "lossless",
      targetPlainHash,
      expectedEventCount: sourceDecoded.events.length,
      expectedTitle: digest ? digest.title : undefined,
      expectedDigestText,
      expectedActivityAt: current.activityAt,
      targetPath,
    });
    if (!validation.ok) {
      logWarn(ctx, "VALIDATION_FAILED", validation.error);
      const rollbackOk = await rollbackAfterSwap(ctx, stateStore, sessionId, pending, nowFn(), { skipRecordFailure: false, validationMessage: validation.error ?? "校验失败" });
      if (!rollbackOk) return (result = failedResult(sessionId, "RECOVERY_REQUIRED", "校验失败且回滚失败"));
      return (result = failedResult(sessionId, "VALIDATION_FAILED", validation.error ?? "校验失败", { beforeBytes: sourceBytes.length }));
    }

    // 缓存失效/重建（失败不阻断提交）
    const refresh = await refreshProjectionCache(ctx, sessionId);
    void refresh;

    // 提交前最后一次取消归档检查
    if (!isArchived(ctx, sessionId) || unarchivingMarked(options, sessionId)) {
      const recovered = await rollbackAfterSwap(ctx, stateStore, sessionId, pending, nowFn(), { skipRecordFailure: true });
      if (!recovered) return (result = failedResult(sessionId, "RECOVERY_REQUIRED", "取消归档后回滚失败"));
      return (result = skippedResult(sessionId, "UNARCHIVED", undefined, { beforeBytes: sourceBytes.length }));
    }

    // 提交：删除 rollback、一次 state 写（records + pendingRewrite=null）
    try {
      await unlink(rollbackPath);
    } catch (error: any) {
      if (error?.code !== "ENOENT") logWarn(ctx, WARNING_CODES.rollbackCleanupFailed, String(error?.message ?? error));
    }
    try {
      await updateRecordOnly(stateStore, (draft) => {
        draft.records[sessionId] = newRecord;
        draft.pendingRewrite = null;
      });
    } catch (error: any) {
      return (result = failedResult(sessionId, "WRITE_FAILED", `提交状态失败：${String(error?.message ?? error)}`, { beforeBytes: sourceBytes.length, afterBytes: targetBytes.length }));
    }
    return (result = { sessionId, state: "completed", code: null, projectKey: current.targetProject.key, bucketKey: plan.bucketKey, level: plan.level, action: plan.action, beforeBytes: sourceBytes.length, afterBytes: targetBytes.length });
  } catch (error: any) {
    if (error instanceof UntrustedLiveError) return (result = failedResult(sessionId, "UNTRUSTED_LIVE_CHECK", error.message));
    logWarn(ctx, "WRITE_FAILED", String(error?.message ?? error));
    return (result = failedResult(sessionId, "WRITE_FAILED", String(error?.message ?? error)));
  } finally {
    try {
      await reservation?.release?.();
    } catch {
      // release 失败不改变已得出的结果
    }
    if (result) {
      // 结果已在各分支设置
    }
  }
}

// ---------------------------------------------------------------------------
// 备份恢复（用户主动找回压缩前日志）
// ---------------------------------------------------------------------------

export type RestoreResult =
  | { readonly ok: true; readonly restoredFrom: string; readonly backupFileBytes: number; readonly restoredAt: number }
  | { readonly ok: false; readonly code: "NO_BACKUP" | "LIVE" | "RECOVERY_REQUIRED" | "LOCKED" | "RESTORE_FAILED"; readonly message: string };

function backupsRootFor(targetPath: string): string {
  return path.join(resolveDshHome(targetPath), BACKUP_DIRNAME, BACKUPS_DIRNAME);
}

function isSafeBackupPath(backupPath: string, targetPath: string, sessionId: string): boolean {
  try {
    const root = backupsRootFor(targetPath);
    const sessionDir = path.join(root, sessionId);
    if (path.dirname(backupPath) !== sessionDir) return false;
    return /^\d+-[0-9a-f]{8}\.jsonl\.zstd$/.test(path.basename(backupPath));
  } catch {
    return false;
  }
}

async function earliestBackupFor(targetPath: string, sessionId: string, record: CompressionRecord | null): Promise<string | null> {
  const recorded = typeof record?.backupPath === "string" && record.backupPath.length > 0 ? record.backupPath : null;
  if (recorded && await exists(recorded) && isSafeBackupPath(recorded, targetPath, sessionId)) return recorded;
  const sessionDir = path.join(backupsRootFor(targetPath), sessionId);
  let names: string[];
  try {
    names = await readdir(sessionDir);
  } catch {
    return null;
  }
  const candidates = names
    .filter((name) => /^\d+-[0-9a-f]{8}\.jsonl\.zstd$/.test(name))
    .sort();
  for (const name of candidates) {
    const candidate = path.join(sessionDir, name);
    if (isSafeBackupPath(candidate, targetPath, sessionId) && await exists(candidate)) return candidate;
  }
  return null;
}

async function rollbackRestore(
  ctx: any,
  stateStore: StateStore,
  pending: PendingRestore,
  now: number,
): Promise<boolean> {
  try {
    if (await exists(pending.targetPath)) {
      const corrupt = `${pending.targetPath}.corrupt-${now}-${randomUUID().slice(0, 8)}`;
      await rename(pending.targetPath, corrupt);
      if (await exists(pending.rollbackPath)) await rename(pending.rollbackPath, pending.targetPath);
      await safeUnlink(corrupt);
    } else if (await exists(pending.rollbackPath)) {
      await rename(pending.rollbackPath, pending.targetPath);
    } else {
      return false;
    }
    await syncDirectory(path.dirname(pending.targetPath));
    await safeUnlink(pending.stagePath);
    await updateRecordOnly(stateStore, (draft) => {
      draft.pendingRestore = null;
    });
    return true;
  } catch (error: any) {
    logWarn(ctx, "RESTORE_ROLLBACK_FAILED", String(error?.message ?? error));
    return false;
  }
}

export async function restoreSessionFromBackup(
  ctx: any,
  stateStore: StateStore,
  sessionId: string,
  options: { readonly now?: number } = {},
): Promise<RestoreResult> {
  const now = options.now ?? Date.now();
  const persistence: any = service(ctx, "sessionPersistence");
  if (!persistence || typeof persistence.stat !== "function" || typeof persistence.reserveDeletion !== "function") {
    return { ok: false, code: "RESTORE_FAILED", message: "sessionPersistence 服务不可用" };
  }
  if (!isSafeSessionId(sessionId)) return { ok: false, code: "NO_BACKUP", message: "会话 ID 非法" };
  const live = liveProtection(ctx, sessionId);
  if (!live.trusted) return { ok: false, code: "LIVE", message: live.error ?? "无法证明会话非 live" };
  if (live.live) return { ok: false, code: "LIVE", message: "会话正在运行，不能恢复" };
  const state = stateStore.get();
  if (state.job?.state === "running") return { ok: false, code: "LOCKED", message: "压缩任务运行中，请稍后再恢复" };
  if (state.pendingRewrite || state.pendingRestore) return { ok: false, code: "RECOVERY_REQUIRED", message: "上次改写/恢复尚未完成，请先重启或等待恢复" };
  let stat: SessionPersistenceSnapshotLike | undefined;
  try {
    stat = await persistence.stat(sessionId);
  } catch {
    stat = undefined;
  }
  const targetPath = stat?.location?.kind === "jsonl" && typeof stat.location.path === "string" ? stat.location.path : null;
  if (!targetPath || !isSessionLogPath(targetPath, resolveDshHome(targetPath))) {
    return { ok: false, code: "RESTORE_FAILED", message: "找不到可恢复的会话日志" };
  }
  const record = state.records[sessionId] ?? null;
  const backupPath = await earliestBackupFor(targetPath, sessionId, record);
  if (!backupPath) return { ok: false, code: "NO_BACKUP", message: "该会话没有可用备份" };

  let backupBytes: Buffer;
  let backupPlainHash: string;
  try {
    backupBytes = await readFile(backupPath);
    const decoded = decodeSessionLog(backupBytes);
    if (decoded.header?.id !== sessionId) return { ok: false, code: "RESTORE_FAILED", message: "备份 header 与会话不匹配" };
    backupPlainHash = sha256Hex(decoded.plain);
  } catch (error: any) {
    return { ok: false, code: "RESTORE_FAILED", message: `备份不可读：${String(error?.message ?? error)}` };
  }
  if (record?.backupPlainHash && record.backupPlainHash !== backupPlainHash) {
    return { ok: false, code: "RESTORE_FAILED", message: "备份明文哈希与记录不一致" };
  }

  let reservation: any;
  try {
    reservation = await persistence.reserveDeletion(sessionId);
  } catch (error: any) {
    if (error?.name === "SessionAlreadyOwnedError") return { ok: false, code: "LOCKED", message: "会话正在被其它任务处理" };
    return { ok: false, code: "RESTORE_FAILED", message: String(error?.message ?? error) };
  }
  try {
    const fresh = stateStore.get();
    if (fresh.job?.state === "running") return { ok: false, code: "LOCKED", message: "压缩任务运行中" };
    const freshLive = liveProtection(ctx, sessionId);
    if (!freshLive.trusted || freshLive.live) return { ok: false, code: "LIVE", message: "会话正在运行，不能恢复" };
    const currentBytes = await readFile(targetPath);
    const currentPlainHash = sha256Hex(decodeSessionLog(currentBytes).plain);
    const freshRecord = fresh.records[sessionId] ?? null;
    if (freshRecord?.currentHash && freshRecord.currentHash !== currentPlainHash) {
      return { ok: false, code: "RESTORE_FAILED", message: "当前会话日志已变化，请先重新扫描" };
    }
    if (currentPlainHash === backupPlainHash) {
      return { ok: false, code: "RESTORE_FAILED", message: "备份与当前日志相同，无需恢复" };
    }
    const stagePath = `${targetPath}.restore-stage-${randomUUID()}`;
    const rollbackPath = `${targetPath}.restore-orig-${now}-${randomUUID().slice(0, 8)}`;
    const pending: PendingRestore = {
      sessionId,
      targetPath,
      stagePath,
      rollbackPath,
      backupPath,
      backupFileBytes: backupBytes.length,
      backupPlainHash,
      startedAt: now,
    };
    try {
      await writeDurable(stagePath, backupBytes, "wx");
      await syncDirectory(path.dirname(targetPath));
    } catch (error: any) {
      await safeUnlink(stagePath);
      return { ok: false, code: "RESTORE_FAILED", message: `写入恢复阶段文件失败：${String(error?.message ?? error)}` };
    }
    try {
      await updateRecordOnly(stateStore, (draft) => {
        draft.pendingRestore = pending;
      });
    } catch (error: any) {
      await safeUnlink(stagePath);
      return { ok: false, code: "RESTORE_FAILED", message: `记录恢复状态失败：${String(error?.message ?? error)}` };
    }
    try {
      await rename(targetPath, rollbackPath);
      await syncDirectory(path.dirname(targetPath));
      await rename(stagePath, targetPath);
      await syncDirectory(path.dirname(targetPath));
    } catch (error: any) {
      logWarn(ctx, "RESTORE_FAILED", `换名失败：${String(error?.message ?? error)}`);
      const rolledBack = await rollbackRestore(ctx, stateStore, pending, now);
      return { ok: false, code: "RESTORE_FAILED", message: rolledBack ? "恢复换名失败，已回到压缩日志" : "恢复换名失败且回滚失败，需要重启恢复" };
    }
    const validation = await validateRewrittenLog(ctx, {
      sessionId,
      kind: "lossless",
      targetPlainHash: backupPlainHash,
      targetPath,
    });
    if (!validation.ok) {
      const rolledBack = await rollbackRestore(ctx, stateStore, pending, now);
      return { ok: false, code: "RESTORE_FAILED", message: rolledBack ? `恢复校验失败，已回到压缩日志：${validation.error ?? "校验失败"}` : "恢复校验失败且回滚失败，需要重启恢复" };
    }
    await refreshProjectionCache(ctx, sessionId);
    await safeUnlink(rollbackPath);
    await updateRecordOnly(stateStore, (draft) => {
      delete draft.records[sessionId];
      draft.pendingRestore = null;
    });
    return { ok: true, restoredFrom: backupPath, backupFileBytes: backupBytes.length, restoredAt: now };
  } catch (error: any) {
    return { ok: false, code: "RESTORE_FAILED", message: String(error?.message ?? error) };
  } finally {
    try {
      await reservation?.release?.();
    } catch {
      // ignore
    }
  }
}

async function rollbackAfterSwap(
  ctx: any,
  stateStore: StateStore,
  sessionId: string,
  pending: PendingRewrite,
  now: number,
  options: { skipRecordFailure: boolean; validationMessage?: string },
): Promise<boolean> {
  const corruptPath = await pickCorruptPath(pending.targetPath, now);
  try {
    if (await exists(pending.targetPath)) {
      await rename(pending.targetPath, corruptPath);
    }
    if (await exists(pending.rollbackPath)) {
      await rename(pending.rollbackPath, pending.targetPath);
    } else {
      return false;
    }
    await syncDirectory(path.dirname(pending.targetPath));
    const restored = decodeSessionLog(await readFile(pending.targetPath));
    if (sha256Hex(restored.plain) !== pending.originalPlainHash) return false;
    await safeUnlink(pending.stagePath);
    await safeUnlink(corruptPath);
    await safeUnlink(pending.backupPath);
    await updateRecordOnly(stateStore, (state) => {
    if (!options.skipRecordFailure) {
      const old = state.records[sessionId];
      if (old) {
        state.records[sessionId] = {
          ...old,
          state: "failed",
          skipReason: null,
          error: { code: "VALIDATION_FAILED", message: options.validationMessage ?? "校验失败", at: now },
          lastAttempt: {
            bucketKey: old.lastAttempt?.bucketKey ?? pending.newRecord.bucketKey ?? "unknown",
            level: (old.lastAttempt?.level ?? pending.newRecord.level) as Level,
            action: old.lastAttempt?.action ?? (pending.newRecord.mode === "lossless" ? "lossless" : "digest"),
            outcome: "failed",
            code: "VALIDATION_FAILED",
            at: now,
          },
          updatedAt: now,
        };
      } else {
        state.records[sessionId] = buildOriginalRecord({
          sessionId,
          project: {
            key: pending.newRecord.project.key,
            ...(pending.newRecord.project.workspaceId !== undefined ? { workspaceId: pending.newRecord.project.workspaceId } : {}),
            ...(pending.newRecord.project.cwd !== undefined ? { cwd: pending.newRecord.project.cwd } : {}),
            title: pending.newRecord.project.title,
          },
          header: {
            id: sessionId,
            version: 4,
            createdAt: pending.newRecord.header.createdAt,
            ...(pending.newRecord.header.origin !== undefined ? { origin: pending.newRecord.header.origin } : {}),
            isSeeded: pending.newRecord.header.isSeeded,
            delegationDepth: pending.newRecord.header.delegationDepth,
            ...(pending.newRecord.header.agentPreset !== undefined ? { agentPreset: pending.newRecord.header.agentPreset } : {}),
          } as SessionHeaderLike,
          title: pending.newRecord.title,
          activityAt: pending.newRecord.activityAt,
          currentHash: pending.originalPlainHash,
          currentFile: pending.originalFileBytes,
          currentPlain: pending.originalPlainBytes,
          model: null,
          now,
          outcome: "failed",
          error: { code: "VALIDATION_FAILED", message: options.validationMessage ?? "校验失败", at: now },
          lastAttempt: {
            bucketKey: pending.newRecord.bucketKey ?? "unknown",
            level: pending.newRecord.level,
            action: pending.newRecord.mode === "lossless" ? "lossless" : "digest",
            outcome: "failed",
            code: "VALIDATION_FAILED",
            at: now,
          },
        });
      }
    }
    state.pendingRewrite = null;
    });
    return true;
  } catch {
    return false;
  }
}

async function pickCorruptPath(targetPath: string, now: number): Promise<string> {
  let corruptPath = `${targetPath}.corrupt-${now}`;
  if (await exists(corruptPath)) corruptPath = `${targetPath}.corrupt-${now}-${randomUUID().slice(0, 8)}`;
  return corruptPath;
}

// ---------------------------------------------------------------------------
// 崩溃恢复（§6.4）
// ---------------------------------------------------------------------------

export interface RecoveryOptions {
  readonly now?: number | (() => number);
  readonly sessionId?: string;
}

export interface RecoveryResult {
  readonly branch: "none" | "A" | "B" | "C" | "D";
  readonly recovered: boolean;
}

function safePendingPath(pending: PendingRewrite): boolean {
  try {
    if (!isSafeSessionId(pending.sessionId)) return false;
    const dshHome = resolveDshHome(pending.targetPath);
    if (!isSessionLogPath(pending.targetPath, dshHome)) return false;
    const dir = path.dirname(pending.targetPath);
    // targetPath 必须属于 pending.sessionId 的会话目录（F-08 / S-P2-1）。
    if (path.basename(dir) !== pending.sessionId) return false;
    if (pending.backupPath !== null) {
      const backupDir = path.dirname(pending.backupPath);
      const backupsRoot = path.join(dshHome, "archive-compression", "backups");
      if (path.dirname(backupDir) !== backupsRoot) return false;
      if (path.basename(backupDir) !== pending.sessionId) return false;
      if (!/^\d+-[0-9a-f]{8}\.jsonl\.zstd$/.test(path.basename(pending.backupPath))) return false;
    }
    if (path.dirname(pending.rollbackPath) !== dir) return false;
    if (path.dirname(pending.stagePath) !== dir) return false;
    if (pending.corruptPath !== null && path.dirname(pending.corruptPath) !== dir) return false;
    const base = path.basename(pending.targetPath);
    const rollbackBase = path.basename(pending.rollbackPath);
    const stageBase = path.basename(pending.stagePath);
    if (!rollbackBase.startsWith(`${base}.orig-`)) return false;
    if (!stageBase.startsWith(`${base}.stage-`)) return false;
    if (pending.corruptPath !== null && !path.basename(pending.corruptPath).startsWith(`${base}.corrupt-`)) return false;
    for (const name of [rollbackBase, stageBase, pending.corruptPath === null ? "" : path.basename(pending.corruptPath)]) {
      if (name.includes("/") || name.includes("\\")) return false;
    }
    return true;
  } catch {
    return false;
  }
}

function safePendingRestorePath(pending: PendingRestore): boolean {
  try {
    if (!isSafeSessionId(pending.sessionId)) return false;
    const dshHome = resolveDshHome(pending.targetPath);
    if (!isSessionLogPath(pending.targetPath, dshHome)) return false;
    const dir = path.dirname(pending.targetPath);
    if (path.basename(dir) !== pending.sessionId) return false;
    if (!isSafeBackupPath(pending.backupPath, pending.targetPath, pending.sessionId)) return false;
    if (path.dirname(pending.rollbackPath) !== dir || path.dirname(pending.stagePath) !== dir) return false;
    const base = path.basename(pending.targetPath);
    if (!path.basename(pending.rollbackPath).startsWith(`${base}.restore-orig-`)) return false;
    if (!path.basename(pending.stagePath).startsWith(`${base}.restore-stage-`)) return false;
    return true;
  } catch {
    return false;
  }
}

export async function recoverPendingRestore(ctx: any, stateStore: StateStore, options: RecoveryOptions = {}): Promise<RecoveryResult> {
  const now = typeof options.now === "function" ? options.now() : (options.now ?? Date.now());
  const state = stateStore.get();
  const pending = state.pendingRestore;
  if (!pending) return { branch: "none", recovered: false };
  if (options.sessionId && pending.sessionId !== options.sessionId) return { branch: "none", recovered: false };
  if (!safePendingRestorePath(pending)) {
    logWarn(ctx, WARNING_CODES.recoveryRequired, "pendingRestore 路径校验失败");
    return { branch: "D", recovered: false };
  }
  const persistence: any = service(ctx, "sessionPersistence");
  if (!persistence || typeof persistence.reserveDeletion !== "function") return { branch: "D", recovered: false };
  let reservation: any;
  try {
    reservation = await persistence.reserveDeletion(pending.sessionId);
  } catch (error: any) {
    if (error?.name === "SessionAlreadyOwnedError") return { branch: "none", recovered: false };
    logWarn(ctx, WARNING_CODES.recoveryRequired, String(error?.message ?? error));
    return { branch: "D", recovered: false };
  }
  try {
    const targetExists = await exists(pending.targetPath);
    let targetHash: string | null = null;
    if (targetExists) {
      try {
        targetHash = sha256Hex(decodeSessionLog(await readFile(pending.targetPath)).plain);
      } catch {
        targetHash = null;
      }
    }
    if (targetExists && targetHash === pending.backupPlainHash) {
      await safeUnlink(pending.stagePath);
      await safeUnlink(pending.rollbackPath);
      await updateRecordOnly(stateStore, (draft) => {
        delete draft.records[pending.sessionId];
        draft.pendingRestore = null;
      });
      return { branch: "A", recovered: true };
    }
    if (await exists(pending.rollbackPath)) {
      try {
        if (targetExists) {
          const corrupt = await pickCorruptPath(pending.targetPath, now);
          await rename(pending.targetPath, corrupt);
          await safeUnlink(corrupt);
        }
        await rename(pending.rollbackPath, pending.targetPath);
        await syncDirectory(path.dirname(pending.targetPath));
        await safeUnlink(pending.stagePath);
        await updateRecordOnly(stateStore, (draft) => {
          draft.pendingRestore = null;
        });
        return { branch: "B", recovered: true };
      } catch (error: any) {
        logWarn(ctx, WARNING_CODES.recoveryRequired, String(error?.message ?? error));
        return { branch: "D", recovered: false };
      }
    }
    logWarn(ctx, WARNING_CODES.recoveryRequired, "无法判定的 pendingRestore 现场");
    return { branch: "D", recovered: false };
  } finally {
    try {
      await reservation?.release?.();
    } catch {
      // ignore
    }
  }
}

export async function recoverPendingRewrite(ctx: any, stateStore: StateStore, options: RecoveryOptions = {}): Promise<RecoveryResult> {
  const now = typeof options.now === "function" ? options.now() : (options.now ?? Date.now());
  const state = stateStore.get();
  const pending = state.pendingRewrite;
  if (!pending) return { branch: "none", recovered: false };
  if (options.sessionId && pending.sessionId !== options.sessionId) return { branch: "none", recovered: false };
  if (!safePendingPath(pending)) {
    logWarn(ctx, WARNING_CODES.recoveryRequired, "pendingRewrite 路径校验失败");
    return { branch: "D", recovered: false };
  }
  const persistence: any = service(ctx, "sessionPersistence");
  if (!persistence || typeof persistence.reserveDeletion !== "function") return { branch: "D", recovered: false };
  let reservation: any;
  try {
    reservation = await persistence.reserveDeletion(pending.sessionId);
  } catch (error: any) {
    if (error?.name === "SessionAlreadyOwnedError") return { branch: "none", recovered: false };
    logWarn(ctx, WARNING_CODES.recoveryRequired, String(error?.message ?? error));
    return { branch: "D", recovered: false };
  }
  try {
    const targetExists = await exists(pending.targetPath);
    let targetHash: string | null = null;
    if (targetExists) {
      try {
        targetHash = sha256Hex(decodeSessionLog(await readFile(pending.targetPath)).plain);
      } catch {
        targetHash = null;
      }
    }
    const rollbackExists = await exists(pending.rollbackPath);

    // 分支 C 前置判定：target 仍是原内容且无 rollback（换名从未发生或已恢复）。
    // （当 targetPlainHash === originalPlainHash 时必须先命中 C，避免误判为 A。）
    if (targetExists && targetHash === pending.originalPlainHash && !rollbackExists) {
      await safeUnlink(pending.stagePath);
      await safeUnlink(pending.backupPath);
      await updateRecordOnly(stateStore, (draft) => {
        draft.pendingRewrite = null;
      });
      return { branch: "C", recovered: true };
    }

    // 分支 A：target 已是新内容
    if (targetExists && targetHash === pending.targetPlainHash) {
      const registry: WorkspaceRegistryLike | undefined = service(ctx, "workspaceRegistry");
      const archivedIds = registry?.archivedSessionIds;
      const stillArchived = Array.isArray(archivedIds) && archivedIds.includes(pending.sessionId);
      if (stillArchived) {
        const validation = await validateRewrittenLog(ctx, {
          sessionId: pending.sessionId,
          kind: pending.newRecord.mode === "digest" ? "digest" : "lossless",
          targetPlainHash: pending.targetPlainHash,
          expectedEventCount: pending.newRecord.mode === "digest" ? 3 : undefined,
          expectedTitle: pending.newRecord.mode === "digest" ? pending.newRecord.title : undefined,
          expectedDigestText: pending.newRecord.mode === "digest" && pending.newRecord.digest ? renderDigestText(pending.newRecord.digest, pending.newRecord.level) : undefined,
          targetPath: pending.targetPath,
        });
        if (validation.ok) {
          await refreshProjectionCache(ctx, pending.sessionId);
          try {
            await unlink(pending.rollbackPath);
          } catch (error: any) {
            if (error?.code !== "ENOENT") logWarn(ctx, WARNING_CODES.rollbackCleanupFailed, String(error?.message ?? error));
          }
          await updateRecordOnly(stateStore, (draft) => {
            draft.records[pending.sessionId] = pending.newRecord;
            draft.pendingRewrite = null;
          });
          return { branch: "A", recovered: true };
        }
        logWarn(ctx, WARNING_CODES.validationFailed, validation.error ?? "");
      }
      // 校验失败或已取消归档 → 走 B 回滚
      const rolledBack = await restoreFromRollback(ctx, stateStore, pending, rollbackExists, now);
      return rolledBack ? { branch: "B", recovered: true } : { branch: "D", recovered: false };
    }

    // 分支 B：target 不是新内容（含损坏/缺失）且 rollback 存在 → 恢复原文件
    if (rollbackExists && targetHash !== pending.originalPlainHash) {
      const rolledBack = await restoreFromRollback(ctx, stateStore, pending, rollbackExists, now);
      return rolledBack ? { branch: "B", recovered: true } : { branch: "D", recovered: false };
    }

    // 分支 D
    logWarn(ctx, WARNING_CODES.recoveryRequired, "无法判定的 pendingRewrite 现场");
    return { branch: "D", recovered: false };
  } finally {
    try {
      await reservation?.release?.();
    } catch {
      // ignore
    }
  }
}

async function restoreFromRollback(ctx: any, stateStore: StateStore, pending: PendingRewrite, rollbackExists: boolean, now: number): Promise<boolean> {
  if (!rollbackExists) return false;
  try {
    let corruptPath = pending.corruptPath;
    if (corruptPath === null) corruptPath = await pickCorruptPath(pending.targetPath, now);
    if (await exists(pending.targetPath)) {
      await rename(pending.targetPath, corruptPath);
    }
    await rename(pending.rollbackPath, pending.targetPath);
    await syncDirectory(path.dirname(pending.targetPath));
    const restored = decodeSessionLog(await readFile(pending.targetPath));
    if (sha256Hex(restored.plain) !== pending.originalPlainHash) return false;
    await safeUnlink(pending.stagePath);
    await safeUnlink(corruptPath);
    await safeUnlink(pending.backupPath);
    await updateRecordOnly(stateStore, (state) => {
    state.pendingRewrite = null;
    const old = state.records[pending.sessionId];
    if (old) {
      state.records[pending.sessionId] = {
        ...old,
        state: "failed",
        skipReason: null,
        error: { code: "VALIDATION_FAILED", message: "启动/运行前恢复：已回滚到原文", at: now },
        lastAttempt: {
          bucketKey: old.lastAttempt?.bucketKey ?? pending.newRecord.bucketKey ?? "unknown",
          level: (old.lastAttempt?.level ?? pending.newRecord.level) as Level,
          action: old.lastAttempt?.action ?? (pending.newRecord.mode === "lossless" ? "lossless" : "digest"),
          outcome: "failed",
          code: "VALIDATION_FAILED",
          at: now,
        },
        updatedAt: now,
      };
    } else {
      state.records[pending.sessionId] = buildOriginalRecord({
        sessionId: pending.sessionId,
        project: {
          key: pending.newRecord.project.key,
          ...(pending.newRecord.project.workspaceId !== undefined ? { workspaceId: pending.newRecord.project.workspaceId } : {}),
          ...(pending.newRecord.project.cwd !== undefined ? { cwd: pending.newRecord.project.cwd } : {}),
          title: pending.newRecord.project.title,
        },
        header: {
          id: pending.sessionId,
          version: 4,
          createdAt: pending.newRecord.header.createdAt,
          ...(pending.newRecord.header.origin !== undefined ? { origin: pending.newRecord.header.origin } : {}),
          isSeeded: pending.newRecord.header.isSeeded,
          delegationDepth: pending.newRecord.header.delegationDepth,
          ...(pending.newRecord.header.agentPreset !== undefined ? { agentPreset: pending.newRecord.header.agentPreset } : {}),
        } as SessionHeaderLike,
        title: pending.newRecord.title,
        activityAt: pending.newRecord.activityAt,
        currentHash: pending.originalPlainHash,
        currentFile: pending.originalFileBytes,
        currentPlain: pending.originalPlainBytes,
        model: null,
        now,
        outcome: "failed",
        error: { code: "VALIDATION_FAILED", message: "启动/运行前恢复：已回滚到原文", at: now },
        lastAttempt: {
          bucketKey: pending.newRecord.bucketKey ?? "unknown",
          level: pending.newRecord.level,
          action: pending.newRecord.mode === "lossless" ? "lossless" : "digest",
          outcome: "failed",
          code: "VALIDATION_FAILED",
          at: now,
        },
      });
    }
    });
    return true;
  } catch {
    return false;
  }
}

export async function recoverInterruptedJob(stateStore: StateStore, now = Date.now()): Promise<boolean> {
  const snapshot = stateStore.get();
  const hasRunningJob = Boolean(snapshot.job && snapshot.job.state === "running");
  const hasStaleCooldown = Object.entries(snapshot.cooldowns ?? {}).some(([, until]) => typeof until !== "number" || until <= now);
  if (!hasRunningJob && !hasStaleCooldown) return false;
  let changed = false;
  await updateRecordOnly(stateStore, (state) => {
    const job = state.job;
    if (job && job.state === "running") {
      const items = job.items.map((item) => (item.state === "pending" || item.state === "running")
        ? { ...item, state: "failed" as const, error: { code: "INTERRUPTED", message: "运行被中断" } }
        : item);
      const totals = computeTotals(items);
      state.job = { ...job, state: "failed", finishedAt: now, items, totals };
      changed = true;
    }
    // 修剪过期冷却项（与 job 恢复同一次 state 写）。
    for (const [key, until] of Object.entries(state.cooldowns ?? {})) {
      if (typeof until !== "number" || until <= now) {
        delete state.cooldowns[key];
        changed = true;
      }
    }
  });
  return changed;
}

export function computeTotals(items: readonly RunJobItem[]): RunJob["totals"] {
  let completed = 0;
  let failed = 0;
  let skipped = 0;
  for (const item of items) {
    if (item.state === "completed") completed += 1;
    else if (item.state === "failed") failed += 1;
    else if (item.state === "skipped") skipped += 1;
  }
  return { total: items.length, completed, failed, skipped };
}

// ---------------------------------------------------------------------------
// Job 运行
// ---------------------------------------------------------------------------

export function createJob(input: { trigger: "manual" | "auto"; sessionIds: readonly string[]; now?: number; force?: boolean }): RunJob {
  const now = input.now ?? Date.now();
  const items: RunJobItem[] = input.sessionIds.map((sessionId) => ({
    sessionId,
    projectKey: "",
    bucketKey: null,
    level: 0,
    action: "digest",
    state: "pending",
  }));
  return {
    id: randomUUID(),
    trigger: input.trigger,
    state: "running",
    startedAt: now,
    finishedAt: null,
    items,
    totals: computeTotals(items),
    ...(input.force === true ? { force: true } : {}),
  };
}

export interface JobRunnerOptions {
  readonly config?: any;
  readonly now?: () => number;
  readonly timeZone?: () => string;
  readonly warnings?: string[];
  readonly unarchiving?: Set<string>;
}

export class JobRunningError extends Error {
  readonly code = "JOB_RUNNING";
  constructor(message = "已有压缩任务在运行") {
    super(message);
    this.name = "JobRunningError";
  }
}

export interface StartedJob {
  readonly job: RunJob;
  readonly done: Promise<RunJob>;
}

export interface JobRunner {
  isRunning(): boolean;
  start(input: { trigger: "manual" | "auto"; sessionIds: readonly string[]; force?: boolean; fixedNow?: number }): Promise<StartedJob>;
  waitForIdle(): Promise<void>;
  recoverBeforeRun(): Promise<void>;
}

export function createJobRunner(ctx: any, stateStore: StateStore, options: JobRunnerOptions = {}): JobRunner {
  const nowFn = options.now ?? Date.now;
  let active: Promise<RunJob> | null = null;
  let maintenance: Promise<void> | null = null;

  const recoverBeforeRun = (): Promise<void> => {
    // 仅在无活动/无 starting job 时执行（F-04）：繁忙时不触碰 pendingRewrite/job。
    if (active || maintenance) return maintenance ?? Promise.resolve();
    const run = (async () => {
      try {
        // 启动/运行前对账：pendingRewrite A–D 与中断 job
        await recoverPendingRewrite(ctx, stateStore, { now: nowFn() });
        await recoverPendingRestore(ctx, stateStore, { now: nowFn() });
        await recoverInterruptedJob(stateStore, nowFn());
      } finally {
        maintenance = null;
      }
    })();
    maintenance = run;
    return run;
  };

  const execute = async (job: RunJob, fixedNow?: number): Promise<RunJob> => {
    let currentJob = job;
    const persistJob = async (): Promise<void> => {
      await updateRecordOnly(stateStore, (state) => {
        state.job = currentJob;
      });
    };
    for (let index = 0; index < currentJob.items.length; index += 1) {
      const item = currentJob.items[index]!;
      const runningItems = currentJob.items.map((candidate, itemIndex) => (itemIndex === index ? { ...candidate, state: "running" as const } : candidate));
      currentJob = { ...currentJob, items: runningItems, totals: computeTotals(runningItems) };
      try {
        await persistJob();
      } catch {
        // job 书签写失败不阻断处理
      }
      const result = await processSession(ctx, stateStore, item.sessionId, {
        config: options.config,
        now: fixedNow === undefined ? nowFn : () => fixedNow,
        timeZone: options.timeZone?.(),
        trigger: currentJob.trigger,
        unarchiving: options.unarchiving,
        force: currentJob.force === true,
      });
      const updatedItems = currentJob.items.map((candidate, itemIndex) => {
        if (itemIndex !== index) return candidate;
        const base: RunJobItem = {
          ...candidate,
          state: result.state,
          ...(result.projectKey !== undefined ? { projectKey: result.projectKey } : {}),
          ...(result.bucketKey !== undefined ? { bucketKey: result.bucketKey } : {}),
          ...(result.level !== undefined ? { level: result.level } : {}),
          ...(result.action !== undefined ? { action: result.action } : {}),
          ...(result.beforeBytes !== undefined ? { beforeBytes: result.beforeBytes } : {}),
          ...(result.afterBytes !== undefined ? { afterBytes: result.afterBytes } : {}),
          ...(result.code !== null ? { error: { code: result.code, message: result.message ?? result.code } } : {}),
        };
        return base;
      });
      currentJob = { ...currentJob, items: updatedItems, totals: computeTotals(updatedItems) };
      try {
        await persistJob();
      } catch {
        // ignore
      }
    }
    currentJob = { ...currentJob, state: "completed", finishedAt: nowFn(), totals: computeTotals(currentJob.items) };
    try {
      await updateRecordOnly(stateStore, (state) => {
        state.job = currentJob;
      });
    } catch {
      // ignore
    }
    return currentJob;
  };

  return {
    isRunning(): boolean {
      if (active || maintenance) return true;
      const job = stateStore.get().job;
      return job?.state === "running";
    },
    start(input): Promise<StartedJob> {
      const begin = async (): Promise<StartedJob> => {
        // 若其它调用正在恢复，先等待；恢复完成后再做原子判定与占位。
        if (maintenance) await maintenance.catch(() => undefined);
        if (active || stateStore.get().job?.state === "running") throw new JobRunningError();
        // 新 job 占位成功：此刻无处理中会话，清空 unarchiving 标记（F-03）。
        options.unarchiving?.clear?.();
        const job = createJob({ trigger: input.trigger, sessionIds: input.sessionIds, now: nowFn(), force: input.force === true });
        let settleDone!: (value: RunJob) => void;
        const done = new Promise<RunJob>((resolveDone) => {
          settleDone = resolveDone;
        });
        // 同步占位：在任何 await 之前设置 active（F-04 / S-P1-2）。
        active = done;
        try {
          await updateRecordOnly(stateStore, (state) => {
            state.job = job;
          });
        } catch (error) {
          active = null;
          settleDone(job);
          throw error;
        }
        void execute(job, input.fixedNow)
          .catch(async (error: any) => {
            logWarn(ctx, "JOB_FAILED", String(error?.message ?? error));
            let failedJob: RunJob = job;
            try {
              await updateRecordOnly(stateStore, (state) => {
                if (state.job) {
                  state.job = { ...state.job, state: "failed", finishedAt: nowFn() };
                }
              });
              failedJob = stateStore.get().job ?? failedJob;
            } catch {
              // ignore
            }
            return failedJob;
          })
          .then((result) => settleDone(result), () => settleDone(job))
          .finally(() => {
            active = null;
          });
        return { job, done };
      };
      return begin();
    },
    async waitForIdle(): Promise<void> {
      if (active) await active.catch(() => undefined);
      if (maintenance) await maintenance.catch(() => undefined);
    },
    recoverBeforeRun,
  };
}

export { canonicalDigestJson, canonicalCwd, projectTitle };

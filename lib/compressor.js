import { randomUUID } from "node:crypto";
import { access, chmod, mkdir, open, readFile, readdir, rename, unlink } from "node:fs/promises";
import path from "node:path";
import {
  BACKUPS_DIRNAME,
  BACKUP_DIRNAME,
  DIGEST_GENERATOR_VERSION,
  WARNING_CODES
} from "./contracts.js";
import {
  canonicalDigestJson,
  digestHashOf,
  renderDigestText,
  sha256Hex
} from "./digest.js";
import { extractSessionInputDetailed } from "./session-evidence.js";
import { ArchiveModelError, generateDigest, probeLlmStatus } from "./llm.js";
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
  resolveDshHome
} from "./session-log.js";
import { inspectSession, liveProtection, readSettings, service, UntrustedLiveError } from "./scanner.js";
const unarchivingSessions = /* @__PURE__ */ new Set();
function markUnarchiving(sessionId) {
  unarchivingSessions.add(sessionId);
}
function isUnarchiving(sessionId) {
  return unarchivingSessions.has(sessionId);
}
function clearUnarchiving(sessionId) {
  unarchivingSessions.delete(sessionId);
}
function logWarn(ctx, code, detail) {
  try {
    ctx?.logger?.warn?.(`archive-compression: ${code}${detail ? `: ${detail}` : ""}`);
  } catch {
  }
}
function isArchived(ctx, sessionId) {
  const registry = service(ctx, "workspaceRegistry");
  const ids = registry?.archivedSessionIds;
  return Array.isArray(ids) && ids.includes(sessionId);
}
async function exists(target) {
  try {
    await access(target);
    return true;
  } catch {
    return false;
  }
}
async function syncDirectory(directory) {
  try {
    const handle = await open(directory, "r");
    try {
      await handle.sync();
    } finally {
      await handle.close();
    }
  } catch {
  }
}
async function writeDurable(filePath, data, flag = "wx", mode) {
  const handle = mode === void 0 ? await open(filePath, flag) : await open(filePath, flag, mode);
  try {
    await handle.writeFile(data);
    await handle.sync();
  } finally {
    await handle.close();
  }
}
async function tightenMode(target, mode) {
  try {
    await chmod(target, mode);
  } catch {
  }
}
async function safeUnlink(target, ctx, warning) {
  if (!target) return;
  try {
    await unlink(target);
  } catch (error) {
    if (error?.code !== "ENOENT" && ctx && warning) logWarn(ctx, warning, String(error?.message ?? error));
  }
}
function headerRecordSnapshot(header) {
  return headerSnapshotOf(header);
}
function buildOriginalRecord(input) {
  const bytes = {
    originalFile: input.currentFile,
    originalPlain: input.currentPlain,
    currentFile: input.currentFile,
    currentPlain: input.currentPlain,
    savedFile: 0,
    savedPlain: 0
  };
  return {
    schema: 1,
    sessionId: input.sessionId,
    project: { key: input.project.key, ...input.project.workspaceId !== void 0 ? { workspaceId: input.project.workspaceId } : {}, ...input.project.cwd !== void 0 ? { cwd: input.project.cwd } : {}, title: input.project.title },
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
    usage: input.usage ?? null
  };
}
function originalBaselines(record, reason, currentHash, sourceFile, sourcePlain) {
  if (!record || reason === "initial" || reason === "new_content") {
    return { originalFile: sourceFile, originalPlain: sourcePlain, originalHash: currentHash };
  }
  if (record.currentHash === currentHash) {
    return { originalFile: record.bytes.originalFile, originalPlain: record.bytes.originalPlain, originalHash: record.originalHash };
  }
  return { originalFile: record.bytes.originalFile, originalPlain: record.bytes.originalPlain, originalHash: record.originalHash };
}
function toProjectRecord(project) {
  return {
    key: project.key,
    ...project.workspaceId !== void 0 ? { workspaceId: project.workspaceId } : {},
    ...project.cwd !== void 0 ? { cwd: project.cwd } : {},
    title: project.title
  };
}
function unarchivingMarked(options, sessionId) {
  if (options.unarchiving) return options.unarchiving.has(sessionId);
  return isUnarchiving(sessionId);
}
function skippedResult(sessionId, code, message, extra) {
  return { sessionId, state: "skipped", code, ...message ? { message } : {}, ...extra };
}
function failedResult(sessionId, code, message, extra) {
  return { sessionId, state: "failed", code, message, ...extra };
}
async function updateRecordOnly(stateStore, mutate) {
  if (typeof stateStore.update === "function") {
    await stateStore.update(mutate);
    return;
  }
  const state = stateStore.get();
  mutate(state);
  await stateStore.set(state);
}
async function processSession(ctx, stateStore, sessionId, options = {}) {
  const nowFn = options.now ?? Date.now;
  const now = nowFn();
  const settings = readSettings(ctx, options.config);
  const registry = service(ctx, "workspaceRegistry");
  const persistence = service(ctx, "sessionPersistence");
  if (!registry || typeof registry.list !== "function") return failedResult(sessionId, "WRITE_FAILED", "workspaceRegistry \u670D\u52A1\u4E0D\u53EF\u7528");
  if (!persistence || typeof persistence.stat !== "function" || typeof persistence.open !== "function" || typeof persistence.reserveDeletion !== "function") {
    return failedResult(sessionId, "WRITE_FAILED", "sessionPersistence \u670D\u52A1\u4E0D\u53EF\u7528");
  }
  const live = liveProtection(ctx, sessionId);
  if (!live.trusted) return failedResult(sessionId, "UNTRUSTED_LIVE_CHECK", live.error ?? "\u65E0\u6CD5\u8BC1\u660E\u4F1A\u8BDD\u975E live");
  if (!isArchived(ctx, sessionId) || unarchivingMarked(options, sessionId)) return skippedResult(sessionId, "UNARCHIVED");
  const state = stateStore.get();
  if (state.pendingRewrite?.sessionId === sessionId) return skippedResult(sessionId, "RECOVERY_REQUIRED");
  const workspaces = registry.list() ?? [];
  const timeZone = options.timeZone ?? resolveTimeZone();
  const llmAvailable = (await probeLlmStatus(ctx)).available;
  let inspection;
  try {
    inspection = await inspectSession(ctx, sessionId, {
      state,
      now,
      timeZone,
      workspaces,
      archivedIds: registry.archivedSessionIds ?? [],
      llmAvailable,
      force: options.force === true
    });
  } catch (error) {
    if (error instanceof UntrustedLiveError) return failedResult(sessionId, "UNTRUSTED_LIVE_CHECK", error.message);
    throw error;
  }
  if (!inspection.ok) {
    if (inspection.reason === "UP_TO_DATE") return skippedResult(sessionId, "UP_TO_DATE", void 0, inspection.projectKey ? { projectKey: inspection.projectKey } : void 0);
    return skippedResult(sessionId, inspection.reason, inspection.detail, inspection.projectKey ? { projectKey: inspection.projectKey } : void 0);
  }
  const session = inspection.session;
  const classification = session.classification;
  if (classification.action === "record") {
    const existing = session.record;
    if (!existing) return skippedResult(sessionId, "UP_TO_DATE");
    const chainEntry = {
      level: 1,
      bucketKey: classification.bucketKey,
      digestHash: null,
      inputHash: existing.originalHash,
      fileBytes: existing.bytes.currentFile,
      plainBytes: existing.bytes.currentPlain,
      at: now,
      reason: classification.reason,
      model: null
    };
    const nextRecord = {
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
      updatedAt: now
    };
    await updateRecordOnly(stateStore, (draft) => {
      draft.records[sessionId] = nextRecord;
    });
    return { sessionId, state: "completed", code: null, projectKey: session.targetProject.key, bucketKey: classification.bucketKey, level: classification.level, action: "record", beforeBytes: session.currentFileBytes, afterBytes: session.currentFileBytes };
  }
  let reservation;
  try {
    reservation = await persistence.reserveDeletion(sessionId);
  } catch (error) {
    if (error?.name === "SessionAlreadyOwnedError") return skippedResult(sessionId, "LOCKED");
    return failedResult(sessionId, "WRITE_FAILED", String(error?.message ?? error), { projectKey: session.targetProject.key });
  }
  let result = null;
  try {
    const freshState = stateStore.get();
    if (!isArchived(ctx, sessionId) || unarchivingMarked(options, sessionId)) return result = skippedResult(sessionId, "UNARCHIVED");
    if (freshState.pendingRewrite?.sessionId === sessionId) return result = skippedResult(sessionId, "RECOVERY_REQUIRED");
    const recheck = await inspectSession(ctx, sessionId, {
      state: freshState,
      now: nowFn(),
      timeZone,
      workspaces,
      archivedIds: registry.archivedSessionIds ?? [],
      llmAvailable,
      force: options.force === true
    });
    if (!recheck.ok) {
      if (recheck.reason === "UP_TO_DATE") return result = skippedResult(sessionId, "UP_TO_DATE");
      if (recheck.reason === "LIVE") return result = skippedResult(sessionId, "LIVE");
      return result = skippedResult(sessionId, recheck.reason, recheck.detail);
    }
    const current = recheck.session;
    const plan = current.classification;
    const oldRecord = freshState.records[sessionId] ?? null;
    const targetPath = current.stat.location.path;
    let sourceBytes;
    try {
      sourceBytes = await readFile(targetPath);
    } catch (error) {
      return result = failedResult(sessionId, "WRITE_FAILED", `\u8BFB\u53D6\u4F1A\u8BDD\u65E5\u5FD7\u5931\u8D25\uFF1A${String(error?.message ?? error)}`, { projectKey: current.targetProject.key });
    }
    const sourceDecoded = decodeSessionLog(sourceBytes);
    if (sha256Hex(sourceDecoded.plain) !== current.currentHash) {
      return result = failedResult(sessionId, "WRITE_FAILED", "\u4F1A\u8BDD\u5185\u5BB9\u5728\u9501\u5B9A\u524D\u53D1\u751F\u53D8\u5316", { projectKey: current.targetProject.key });
    }
    let digest = null;
    let model = null;
    let inputHash;
    let inputMeta = null;
    let usage = oldRecord?.usage ?? null;
    let targetBytes;
    let targetPlain;
    let targetPlainHash;
    let mode;
    const baselines = originalBaselines(oldRecord, plan.reason, current.currentHash, current.currentFileBytes, current.currentPlainBytes);
    let computedChainEntry = null;
    if (plan.action === "lossless") {
      try {
        targetBytes = buildLosslessLog(sourceDecoded.plain);
      } catch (error) {
        return result = failedResult(sessionId, "WRITE_FAILED", `\u6784\u5EFA\u65E0\u635F\u65E5\u5FD7\u5931\u8D25\uFF1A${String(error?.message ?? error)}`);
      }
      targetPlain = sourceDecoded.plain;
      targetPlainHash = current.currentHash;
      inputHash = current.currentHash;
      mode = "lossless";
    } else {
      const usePreviousDigest = current.record !== null && current.record.mode === "digest" && current.record.digest !== null && (plan.reason === "rebucket" || plan.reason === "orphan" || plan.reason === "retry" || plan.reason === "force");
      let generated;
      let inputMetaBase = null;
      try {
        let extractedText = null;
        let digestInput = null;
        if (usePreviousDigest) {
          digestInput = canonicalDigestJson(current.record.digest);
          inputMetaBase = {
            source: "previous_digest",
            extractedChars: Array.from(digestInput).length,
            sentChars: Array.from(digestInput).length,
            truncated: false
          };
        } else {
          const extraction = extractSessionInputDetailed(sourceDecoded.events);
          extractedText = extraction.text;
          inputMetaBase = {
            source: "log",
            extractedChars: extraction.extractedChars,
            sentChars: extraction.sentChars,
            truncated: extraction.truncated
          };
        }
        generated = await generateDigest(ctx, {
          level: plan.level,
          projectTitle: current.targetProject.title,
          title: current.title,
          activityAt: current.activityAt,
          digestInput,
          extractedText
        });
        inputMeta = { ...inputMetaBase, chunks: generated.chunks };
        usage = generated.usage;
      } catch (error) {
        const code = error instanceof ArchiveModelError ? error.code : "NETWORK";
        const message = error instanceof Error ? error.message : String(error);
        usage = error instanceof ArchiveModelError ? error.usage ?? null : null;
        const lastAttempt = { bucketKey: plan.bucketKey, level: plan.level, action: plan.action, outcome: "failed", code, at: now };
        if (oldRecord) {
          const nextRecord = {
            ...oldRecord,
            state: "failed",
            skipReason: null,
            error: { code, message, at: now },
            lastAttempt,
            usage,
            updatedAt: now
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
            usage
          });
          await updateRecordOnly(stateStore, (draft) => {
            draft.records[sessionId] = nextRecord;
          });
        }
        return result = failedResult(sessionId, code, message, { projectKey: current.targetProject.key, bucketKey: plan.bucketKey, level: plan.level, action: plan.action, beforeBytes: current.currentFileBytes });
      }
      digest = generated.digest;
      model = generated.model;
      inputHash = generated.inputHash;
      const baseChain = plan.reason === "new_content" ? [] : oldRecord?.chain ?? [];
      const buildLog = (chain, messageId) => buildDigestLog({
        idFactory: () => messageId,
        header: current.header,
        headerLine: sourceDecoded.headerLineBuffer,
        sessionId,
        projectKey: current.targetProject.key,
        bucketKey: plan.bucketKey,
        level: plan.level,
        digest,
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
        usage
      });
      const initialChainEntry = {
        level: plan.level,
        bucketKey: plan.bucketKey,
        digestHash: digestHashOf(digest),
        inputHash,
        fileBytes: 0,
        plainBytes: 0,
        at: now,
        reason: plan.reason,
        model
      };
      let chainEntry = null;
      let built = null;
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
        throw new Error("\u6458\u8981\u65E5\u5FD7 chain \u6761\u76EE\u5B57\u8282\u6570\u4E0E\u7F16\u7801\u7ED3\u679C\u4E0D\u6536\u655B");
      }
      computedChainEntry = chainEntry;
      targetBytes = built.targetBytes;
      targetPlain = built.targetPlain;
      targetPlainHash = built.targetPlainHash;
      mode = "digest";
    }
    if (targetBytes.length >= sourceBytes.length) {
      const lastAttempt = { bucketKey: plan.bucketKey, level: plan.level, action: plan.action, outcome: "skipped", code: "NO_GAIN", at: now };
      let nextRecord;
      if (oldRecord && plan.reason === "new_content") {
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
          orphanAt: current.orphanTransition ? now : oldRecord.orphanAt ?? null,
          usage
        });
        nextRecord = { ...fresh, createdAt: oldRecord.createdAt };
      } else if (oldRecord) {
        const migrateOrphan = plan.reason === "orphan";
        nextRecord = {
          ...oldRecord,
          ...migrateOrphan ? { project: toProjectRecord(current.targetProject), orphan: true, orphanAt: now } : {},
          state: "skipped",
          skipReason: "NO_GAIN",
          error: null,
          lastAttempt,
          usage,
          updatedAt: now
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
          usage
        });
      }
      nextRecord.fallback = plan.fallback;
      await updateRecordOnly(stateStore, (draft) => {
        draft.records[sessionId] = nextRecord;
      });
      return result = { sessionId, state: "skipped", code: "NO_GAIN", beforeBytes: current.currentFileBytes, afterBytes: current.currentFileBytes, projectKey: current.targetProject.key, bucketKey: plan.bucketKey, level: plan.level, action: plan.action };
    }
    const newChainEntry = computedChainEntry ?? {
      level: plan.level,
      bucketKey: plan.bucketKey,
      digestHash: digest ? digestHashOf(digest) : null,
      inputHash,
      fileBytes: targetBytes.length,
      plainBytes: targetPlain.length,
      at: now,
      reason: plan.reason,
      model: digest ? model : null
    };
    const becameOrphan = current.orphanTransition || plan.reason === "new_content" && current.orphanTransition;
    const newRecord = {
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
      chain: plan.reason === "new_content" ? [newChainEntry] : [...oldRecord?.chain ?? [], newChainEntry],
      state: "completed",
      skipReason: null,
      error: null,
      bytes: {
        originalFile: baselines.originalFile,
        originalPlain: baselines.originalPlain,
        currentFile: targetBytes.length,
        currentPlain: targetPlain.length,
        savedFile: Math.max(0, baselines.originalFile - targetBytes.length),
        savedPlain: Math.max(0, baselines.originalPlain - targetPlain.length)
      },
      model: digest ? model : null,
      orphan: Boolean(oldRecord?.orphan || becameOrphan),
      orphanAt: current.orphanTransition ? now : oldRecord?.orphanAt ?? null,
      lastAttempt: { bucketKey: plan.bucketKey, level: plan.level, action: plan.action, outcome: "completed", code: null, at: now },
      createdAt: oldRecord?.createdAt ?? now,
      updatedAt: now,
      generatorVersion: DIGEST_GENERATOR_VERSION,
      fallback: plan.fallback,
      inputMeta,
      usage,
      backupPath: null
    };
    const stagePath = `${targetPath}.stage-${randomUUID()}`;
    try {
      await writeDurable(stagePath, targetBytes, "wx");
      await syncDirectory(path.dirname(targetPath));
    } catch (error) {
      await safeUnlink(stagePath);
      return result = failedResult(sessionId, "WRITE_FAILED", `\u5199\u5165\u9636\u6BB5\u6587\u4EF6\u5931\u8D25\uFF1A${String(error?.message ?? error)}`, { beforeBytes: sourceBytes.length });
    }
    let backupPath = null;
    let backupFileBytes = null;
    let backupPlainHash = null;
    let createdBackupPath = null;
    const existingBackupPath = typeof oldRecord?.backupPath === "string" && oldRecord.backupPath.length > 0 ? oldRecord.backupPath : null;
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
        await mkdir(backupRoot, { recursive: true, mode: 448 });
        await mkdir(sessionDir, { recursive: true, mode: 448 });
        await tightenMode(backupRoot, 448);
        await tightenMode(sessionDir, 448);
        await writeDurable(backupPath, sourceBytes, "wx", 384);
        createdBackupPath = backupPath;
        backupFileBytes = sourceBytes.length;
        backupPlainHash = sourceDecoded.plain ? sha256Hex(sourceDecoded.plain) : current.currentHash;
      } catch (error) {
        await safeUnlink(stagePath);
        await safeUnlink(backupPath);
        return result = failedResult(sessionId, "BACKUP_FAILED", `\u5199\u5165\u5907\u4EFD\u5931\u8D25\uFF1A${String(error?.message ?? error)}`, { beforeBytes: sourceBytes.length });
      }
    }
    newRecord.backupPath = backupPath;
    newRecord.backupFileBytes = backupFileBytes;
    newRecord.backupPlainHash = backupPlainHash;
    let rollbackPath = `${targetPath}.orig-${now}`;
    if (await exists(rollbackPath)) rollbackPath = `${targetPath}.orig-${now}-${randomUUID().slice(0, 8)}`;
    const pending = {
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
      startedAt: now
    };
    try {
      await updateRecordOnly(stateStore, (draft) => {
        draft.pendingRewrite = pending;
      });
    } catch (error) {
      await safeUnlink(stagePath);
      await safeUnlink(createdBackupPath);
      return result = failedResult(sessionId, "WRITE_FAILED", `\u5199\u5165 pendingRewrite \u5931\u8D25\uFF1A${String(error?.message ?? error)}`, { beforeBytes: sourceBytes.length });
    }
    let renamed = false;
    try {
      await rename(targetPath, rollbackPath);
      await syncDirectory(path.dirname(targetPath));
      await rename(stagePath, targetPath);
      await syncDirectory(path.dirname(targetPath));
      renamed = true;
    } catch (error) {
      logWarn(ctx, "WRITE_FAILED", `\u6362\u540D\u5931\u8D25\uFF1A${String(error?.message ?? error)}`);
      const recovered = await recoverPendingRewrite(ctx, stateStore, { now: nowFn(), sessionId });
      if (recovered.branch === "D") {
        return result = failedResult(sessionId, "RECOVERY_REQUIRED", "\u6362\u540D\u5931\u8D25\u4E14\u65E0\u6CD5\u56DE\u6EDA", { beforeBytes: sourceBytes.length });
      }
      return result = failedResult(sessionId, "WRITE_FAILED", `\u6362\u540D\u5931\u8D25\uFF1A${String(error?.message ?? error)}`, { beforeBytes: sourceBytes.length });
    }
    void renamed;
    if (!isArchived(ctx, sessionId) || unarchivingMarked(options, sessionId)) {
      const recovered = await rollbackAfterSwap(ctx, stateStore, sessionId, pending, nowFn(), { skipRecordFailure: true });
      if (!recovered) return result = failedResult(sessionId, "RECOVERY_REQUIRED", "\u53D6\u6D88\u5F52\u6863\u540E\u56DE\u6EDA\u5931\u8D25");
      return result = skippedResult(sessionId, "UNARCHIVED", void 0, { beforeBytes: sourceBytes.length });
    }
    const expectedDigestText = digest ? renderDigestText(digest, plan.level) : void 0;
    const validation = await validateRewrittenLog(ctx, {
      sessionId,
      kind: mode === "digest" ? "digest" : "lossless",
      targetPlainHash,
      expectedEventCount: sourceDecoded.events.length,
      expectedTitle: digest ? digest.title : void 0,
      expectedDigestText,
      expectedActivityAt: current.activityAt,
      targetPath
    });
    if (!validation.ok) {
      logWarn(ctx, "VALIDATION_FAILED", validation.error);
      const rollbackOk = await rollbackAfterSwap(ctx, stateStore, sessionId, pending, nowFn(), { skipRecordFailure: false, validationMessage: validation.error ?? "\u6821\u9A8C\u5931\u8D25" });
      if (!rollbackOk) return result = failedResult(sessionId, "RECOVERY_REQUIRED", "\u6821\u9A8C\u5931\u8D25\u4E14\u56DE\u6EDA\u5931\u8D25");
      return result = failedResult(sessionId, "VALIDATION_FAILED", validation.error ?? "\u6821\u9A8C\u5931\u8D25", { beforeBytes: sourceBytes.length });
    }
    const refresh = await refreshProjectionCache(ctx, sessionId);
    void refresh;
    if (!isArchived(ctx, sessionId) || unarchivingMarked(options, sessionId)) {
      const recovered = await rollbackAfterSwap(ctx, stateStore, sessionId, pending, nowFn(), { skipRecordFailure: true });
      if (!recovered) return result = failedResult(sessionId, "RECOVERY_REQUIRED", "\u53D6\u6D88\u5F52\u6863\u540E\u56DE\u6EDA\u5931\u8D25");
      return result = skippedResult(sessionId, "UNARCHIVED", void 0, { beforeBytes: sourceBytes.length });
    }
    try {
      await unlink(rollbackPath);
    } catch (error) {
      if (error?.code !== "ENOENT") logWarn(ctx, WARNING_CODES.rollbackCleanupFailed, String(error?.message ?? error));
    }
    try {
      await updateRecordOnly(stateStore, (draft) => {
        draft.records[sessionId] = newRecord;
        draft.pendingRewrite = null;
      });
    } catch (error) {
      return result = failedResult(sessionId, "WRITE_FAILED", `\u63D0\u4EA4\u72B6\u6001\u5931\u8D25\uFF1A${String(error?.message ?? error)}`, { beforeBytes: sourceBytes.length, afterBytes: targetBytes.length });
    }
    return result = { sessionId, state: "completed", code: null, projectKey: current.targetProject.key, bucketKey: plan.bucketKey, level: plan.level, action: plan.action, beforeBytes: sourceBytes.length, afterBytes: targetBytes.length };
  } catch (error) {
    if (error instanceof UntrustedLiveError) return result = failedResult(sessionId, "UNTRUSTED_LIVE_CHECK", error.message);
    logWarn(ctx, "WRITE_FAILED", String(error?.message ?? error));
    return result = failedResult(sessionId, "WRITE_FAILED", String(error?.message ?? error));
  } finally {
    try {
      await reservation?.release?.();
    } catch {
    }
    if (result) {
    }
  }
}
function backupsRootFor(targetPath) {
  return path.join(resolveDshHome(targetPath), BACKUP_DIRNAME, BACKUPS_DIRNAME);
}
function isSafeBackupPath(backupPath, targetPath, sessionId) {
  try {
    const root = backupsRootFor(targetPath);
    const sessionDir = path.join(root, sessionId);
    if (path.dirname(backupPath) !== sessionDir) return false;
    return /^\d+-[0-9a-f]{8}\.jsonl\.zstd$/.test(path.basename(backupPath));
  } catch {
    return false;
  }
}
async function earliestBackupFor(targetPath, sessionId, record) {
  const recorded = typeof record?.backupPath === "string" && record.backupPath.length > 0 ? record.backupPath : null;
  if (recorded && await exists(recorded) && isSafeBackupPath(recorded, targetPath, sessionId)) return recorded;
  const sessionDir = path.join(backupsRootFor(targetPath), sessionId);
  let names;
  try {
    names = await readdir(sessionDir);
  } catch {
    return null;
  }
  const candidates = names.filter((name) => /^\d+-[0-9a-f]{8}\.jsonl\.zstd$/.test(name)).sort();
  for (const name of candidates) {
    const candidate = path.join(sessionDir, name);
    if (isSafeBackupPath(candidate, targetPath, sessionId) && await exists(candidate)) return candidate;
  }
  return null;
}
async function rollbackRestore(ctx, stateStore, pending, now) {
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
  } catch (error) {
    logWarn(ctx, "RESTORE_ROLLBACK_FAILED", String(error?.message ?? error));
    return false;
  }
}
async function restoreSessionFromBackup(ctx, stateStore, sessionId, options = {}) {
  const now = options.now ?? Date.now();
  const persistence = service(ctx, "sessionPersistence");
  if (!persistence || typeof persistence.stat !== "function" || typeof persistence.reserveDeletion !== "function") {
    return { ok: false, code: "RESTORE_FAILED", message: "sessionPersistence \u670D\u52A1\u4E0D\u53EF\u7528" };
  }
  if (!isSafeSessionId(sessionId)) return { ok: false, code: "NO_BACKUP", message: "\u4F1A\u8BDD ID \u975E\u6CD5" };
  const live = liveProtection(ctx, sessionId);
  if (!live.trusted) return { ok: false, code: "LIVE", message: live.error ?? "\u65E0\u6CD5\u8BC1\u660E\u4F1A\u8BDD\u975E live" };
  if (live.live) return { ok: false, code: "LIVE", message: "\u4F1A\u8BDD\u6B63\u5728\u8FD0\u884C\uFF0C\u4E0D\u80FD\u6062\u590D" };
  const state = stateStore.get();
  if (state.job?.state === "running") return { ok: false, code: "LOCKED", message: "\u538B\u7F29\u4EFB\u52A1\u8FD0\u884C\u4E2D\uFF0C\u8BF7\u7A0D\u540E\u518D\u6062\u590D" };
  if (state.pendingRewrite || state.pendingRestore) return { ok: false, code: "RECOVERY_REQUIRED", message: "\u4E0A\u6B21\u6539\u5199/\u6062\u590D\u5C1A\u672A\u5B8C\u6210\uFF0C\u8BF7\u5148\u91CD\u542F\u6216\u7B49\u5F85\u6062\u590D" };
  let stat;
  try {
    stat = await persistence.stat(sessionId);
  } catch {
    stat = void 0;
  }
  const targetPath = stat?.location?.kind === "jsonl" && typeof stat.location.path === "string" ? stat.location.path : null;
  if (!targetPath || !isSessionLogPath(targetPath, resolveDshHome(targetPath))) {
    return { ok: false, code: "RESTORE_FAILED", message: "\u627E\u4E0D\u5230\u53EF\u6062\u590D\u7684\u4F1A\u8BDD\u65E5\u5FD7" };
  }
  const record = state.records[sessionId] ?? null;
  const backupPath = await earliestBackupFor(targetPath, sessionId, record);
  if (!backupPath) return { ok: false, code: "NO_BACKUP", message: "\u8BE5\u4F1A\u8BDD\u6CA1\u6709\u53EF\u7528\u5907\u4EFD" };
  let backupBytes;
  let backupPlainHash;
  try {
    backupBytes = await readFile(backupPath);
    const decoded = decodeSessionLog(backupBytes);
    if (decoded.header?.id !== sessionId) return { ok: false, code: "RESTORE_FAILED", message: "\u5907\u4EFD header \u4E0E\u4F1A\u8BDD\u4E0D\u5339\u914D" };
    backupPlainHash = sha256Hex(decoded.plain);
  } catch (error) {
    return { ok: false, code: "RESTORE_FAILED", message: `\u5907\u4EFD\u4E0D\u53EF\u8BFB\uFF1A${String(error?.message ?? error)}` };
  }
  if (record?.backupPlainHash && record.backupPlainHash !== backupPlainHash) {
    return { ok: false, code: "RESTORE_FAILED", message: "\u5907\u4EFD\u660E\u6587\u54C8\u5E0C\u4E0E\u8BB0\u5F55\u4E0D\u4E00\u81F4" };
  }
  let reservation;
  try {
    reservation = await persistence.reserveDeletion(sessionId);
  } catch (error) {
    if (error?.name === "SessionAlreadyOwnedError") return { ok: false, code: "LOCKED", message: "\u4F1A\u8BDD\u6B63\u5728\u88AB\u5176\u5B83\u4EFB\u52A1\u5904\u7406" };
    return { ok: false, code: "RESTORE_FAILED", message: String(error?.message ?? error) };
  }
  try {
    const fresh = stateStore.get();
    if (fresh.job?.state === "running") return { ok: false, code: "LOCKED", message: "\u538B\u7F29\u4EFB\u52A1\u8FD0\u884C\u4E2D" };
    const freshLive = liveProtection(ctx, sessionId);
    if (!freshLive.trusted || freshLive.live) return { ok: false, code: "LIVE", message: "\u4F1A\u8BDD\u6B63\u5728\u8FD0\u884C\uFF0C\u4E0D\u80FD\u6062\u590D" };
    const currentBytes = await readFile(targetPath);
    const currentPlainHash = sha256Hex(decodeSessionLog(currentBytes).plain);
    const freshRecord = fresh.records[sessionId] ?? null;
    if (freshRecord?.currentHash && freshRecord.currentHash !== currentPlainHash) {
      return { ok: false, code: "RESTORE_FAILED", message: "\u5F53\u524D\u4F1A\u8BDD\u65E5\u5FD7\u5DF2\u53D8\u5316\uFF0C\u8BF7\u5148\u91CD\u65B0\u626B\u63CF" };
    }
    if (currentPlainHash === backupPlainHash) {
      return { ok: false, code: "RESTORE_FAILED", message: "\u5907\u4EFD\u4E0E\u5F53\u524D\u65E5\u5FD7\u76F8\u540C\uFF0C\u65E0\u9700\u6062\u590D" };
    }
    const stagePath = `${targetPath}.restore-stage-${randomUUID()}`;
    const rollbackPath = `${targetPath}.restore-orig-${now}-${randomUUID().slice(0, 8)}`;
    const pending = {
      sessionId,
      targetPath,
      stagePath,
      rollbackPath,
      backupPath,
      backupFileBytes: backupBytes.length,
      backupPlainHash,
      startedAt: now
    };
    try {
      await writeDurable(stagePath, backupBytes, "wx");
      await syncDirectory(path.dirname(targetPath));
    } catch (error) {
      await safeUnlink(stagePath);
      return { ok: false, code: "RESTORE_FAILED", message: `\u5199\u5165\u6062\u590D\u9636\u6BB5\u6587\u4EF6\u5931\u8D25\uFF1A${String(error?.message ?? error)}` };
    }
    try {
      await updateRecordOnly(stateStore, (draft) => {
        draft.pendingRestore = pending;
      });
    } catch (error) {
      await safeUnlink(stagePath);
      return { ok: false, code: "RESTORE_FAILED", message: `\u8BB0\u5F55\u6062\u590D\u72B6\u6001\u5931\u8D25\uFF1A${String(error?.message ?? error)}` };
    }
    try {
      await rename(targetPath, rollbackPath);
      await syncDirectory(path.dirname(targetPath));
      await rename(stagePath, targetPath);
      await syncDirectory(path.dirname(targetPath));
    } catch (error) {
      logWarn(ctx, "RESTORE_FAILED", `\u6362\u540D\u5931\u8D25\uFF1A${String(error?.message ?? error)}`);
      const rolledBack = await rollbackRestore(ctx, stateStore, pending, now);
      return { ok: false, code: "RESTORE_FAILED", message: rolledBack ? "\u6062\u590D\u6362\u540D\u5931\u8D25\uFF0C\u5DF2\u56DE\u5230\u538B\u7F29\u65E5\u5FD7" : "\u6062\u590D\u6362\u540D\u5931\u8D25\u4E14\u56DE\u6EDA\u5931\u8D25\uFF0C\u9700\u8981\u91CD\u542F\u6062\u590D" };
    }
    const validation = await validateRewrittenLog(ctx, {
      sessionId,
      kind: "lossless",
      targetPlainHash: backupPlainHash,
      targetPath
    });
    if (!validation.ok) {
      const rolledBack = await rollbackRestore(ctx, stateStore, pending, now);
      return { ok: false, code: "RESTORE_FAILED", message: rolledBack ? `\u6062\u590D\u6821\u9A8C\u5931\u8D25\uFF0C\u5DF2\u56DE\u5230\u538B\u7F29\u65E5\u5FD7\uFF1A${validation.error ?? "\u6821\u9A8C\u5931\u8D25"}` : "\u6062\u590D\u6821\u9A8C\u5931\u8D25\u4E14\u56DE\u6EDA\u5931\u8D25\uFF0C\u9700\u8981\u91CD\u542F\u6062\u590D" };
    }
    await refreshProjectionCache(ctx, sessionId);
    await safeUnlink(rollbackPath);
    await updateRecordOnly(stateStore, (draft) => {
      delete draft.records[sessionId];
      draft.pendingRestore = null;
    });
    return { ok: true, restoredFrom: backupPath, backupFileBytes: backupBytes.length, restoredAt: now };
  } catch (error) {
    return { ok: false, code: "RESTORE_FAILED", message: String(error?.message ?? error) };
  } finally {
    try {
      await reservation?.release?.();
    } catch {
    }
  }
}
async function rollbackAfterSwap(ctx, stateStore, sessionId, pending, now, options) {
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
            error: { code: "VALIDATION_FAILED", message: options.validationMessage ?? "\u6821\u9A8C\u5931\u8D25", at: now },
            lastAttempt: {
              bucketKey: old.lastAttempt?.bucketKey ?? pending.newRecord.bucketKey ?? "unknown",
              level: old.lastAttempt?.level ?? pending.newRecord.level,
              action: old.lastAttempt?.action ?? (pending.newRecord.mode === "lossless" ? "lossless" : "digest"),
              outcome: "failed",
              code: "VALIDATION_FAILED",
              at: now
            },
            updatedAt: now
          };
        } else {
          state.records[sessionId] = buildOriginalRecord({
            sessionId,
            project: {
              key: pending.newRecord.project.key,
              ...pending.newRecord.project.workspaceId !== void 0 ? { workspaceId: pending.newRecord.project.workspaceId } : {},
              ...pending.newRecord.project.cwd !== void 0 ? { cwd: pending.newRecord.project.cwd } : {},
              title: pending.newRecord.project.title
            },
            header: {
              id: sessionId,
              version: 4,
              createdAt: pending.newRecord.header.createdAt,
              ...pending.newRecord.header.origin !== void 0 ? { origin: pending.newRecord.header.origin } : {},
              isSeeded: pending.newRecord.header.isSeeded,
              delegationDepth: pending.newRecord.header.delegationDepth,
              ...pending.newRecord.header.agentPreset !== void 0 ? { agentPreset: pending.newRecord.header.agentPreset } : {}
            },
            title: pending.newRecord.title,
            activityAt: pending.newRecord.activityAt,
            currentHash: pending.originalPlainHash,
            currentFile: pending.originalFileBytes,
            currentPlain: pending.originalPlainBytes,
            model: null,
            now,
            outcome: "failed",
            error: { code: "VALIDATION_FAILED", message: options.validationMessage ?? "\u6821\u9A8C\u5931\u8D25", at: now },
            lastAttempt: {
              bucketKey: pending.newRecord.bucketKey ?? "unknown",
              level: pending.newRecord.level,
              action: pending.newRecord.mode === "lossless" ? "lossless" : "digest",
              outcome: "failed",
              code: "VALIDATION_FAILED",
              at: now
            }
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
async function pickCorruptPath(targetPath, now) {
  let corruptPath = `${targetPath}.corrupt-${now}`;
  if (await exists(corruptPath)) corruptPath = `${targetPath}.corrupt-${now}-${randomUUID().slice(0, 8)}`;
  return corruptPath;
}
function safePendingPath(pending) {
  try {
    if (!isSafeSessionId(pending.sessionId)) return false;
    const dshHome = resolveDshHome(pending.targetPath);
    if (!isSessionLogPath(pending.targetPath, dshHome)) return false;
    const dir = path.dirname(pending.targetPath);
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
function safePendingRestorePath(pending) {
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
async function recoverPendingRestore(ctx, stateStore, options = {}) {
  const now = typeof options.now === "function" ? options.now() : options.now ?? Date.now();
  const state = stateStore.get();
  const pending = state.pendingRestore;
  if (!pending) return { branch: "none", recovered: false };
  if (options.sessionId && pending.sessionId !== options.sessionId) return { branch: "none", recovered: false };
  if (!safePendingRestorePath(pending)) {
    logWarn(ctx, WARNING_CODES.recoveryRequired, "pendingRestore \u8DEF\u5F84\u6821\u9A8C\u5931\u8D25");
    return { branch: "D", recovered: false };
  }
  const persistence = service(ctx, "sessionPersistence");
  if (!persistence || typeof persistence.reserveDeletion !== "function") return { branch: "D", recovered: false };
  let reservation;
  try {
    reservation = await persistence.reserveDeletion(pending.sessionId);
  } catch (error) {
    if (error?.name === "SessionAlreadyOwnedError") return { branch: "none", recovered: false };
    logWarn(ctx, WARNING_CODES.recoveryRequired, String(error?.message ?? error));
    return { branch: "D", recovered: false };
  }
  try {
    const targetExists = await exists(pending.targetPath);
    let targetHash = null;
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
      } catch (error) {
        logWarn(ctx, WARNING_CODES.recoveryRequired, String(error?.message ?? error));
        return { branch: "D", recovered: false };
      }
    }
    logWarn(ctx, WARNING_CODES.recoveryRequired, "\u65E0\u6CD5\u5224\u5B9A\u7684 pendingRestore \u73B0\u573A");
    return { branch: "D", recovered: false };
  } finally {
    try {
      await reservation?.release?.();
    } catch {
    }
  }
}
async function recoverPendingRewrite(ctx, stateStore, options = {}) {
  const now = typeof options.now === "function" ? options.now() : options.now ?? Date.now();
  const state = stateStore.get();
  const pending = state.pendingRewrite;
  if (!pending) return { branch: "none", recovered: false };
  if (options.sessionId && pending.sessionId !== options.sessionId) return { branch: "none", recovered: false };
  if (!safePendingPath(pending)) {
    logWarn(ctx, WARNING_CODES.recoveryRequired, "pendingRewrite \u8DEF\u5F84\u6821\u9A8C\u5931\u8D25");
    return { branch: "D", recovered: false };
  }
  const persistence = service(ctx, "sessionPersistence");
  if (!persistence || typeof persistence.reserveDeletion !== "function") return { branch: "D", recovered: false };
  let reservation;
  try {
    reservation = await persistence.reserveDeletion(pending.sessionId);
  } catch (error) {
    if (error?.name === "SessionAlreadyOwnedError") return { branch: "none", recovered: false };
    logWarn(ctx, WARNING_CODES.recoveryRequired, String(error?.message ?? error));
    return { branch: "D", recovered: false };
  }
  try {
    const targetExists = await exists(pending.targetPath);
    let targetHash = null;
    if (targetExists) {
      try {
        targetHash = sha256Hex(decodeSessionLog(await readFile(pending.targetPath)).plain);
      } catch {
        targetHash = null;
      }
    }
    const rollbackExists = await exists(pending.rollbackPath);
    if (targetExists && targetHash === pending.originalPlainHash && !rollbackExists) {
      await safeUnlink(pending.stagePath);
      await safeUnlink(pending.backupPath);
      await updateRecordOnly(stateStore, (draft) => {
        draft.pendingRewrite = null;
      });
      return { branch: "C", recovered: true };
    }
    if (targetExists && targetHash === pending.targetPlainHash) {
      const registry = service(ctx, "workspaceRegistry");
      const archivedIds = registry?.archivedSessionIds;
      const stillArchived = Array.isArray(archivedIds) && archivedIds.includes(pending.sessionId);
      if (stillArchived) {
        const validation = await validateRewrittenLog(ctx, {
          sessionId: pending.sessionId,
          kind: pending.newRecord.mode === "digest" ? "digest" : "lossless",
          targetPlainHash: pending.targetPlainHash,
          expectedEventCount: pending.newRecord.mode === "digest" ? 3 : void 0,
          expectedTitle: pending.newRecord.mode === "digest" ? pending.newRecord.title : void 0,
          expectedDigestText: pending.newRecord.mode === "digest" && pending.newRecord.digest ? renderDigestText(pending.newRecord.digest, pending.newRecord.level) : void 0,
          targetPath: pending.targetPath
        });
        if (validation.ok) {
          await refreshProjectionCache(ctx, pending.sessionId);
          try {
            await unlink(pending.rollbackPath);
          } catch (error) {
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
      const rolledBack = await restoreFromRollback(ctx, stateStore, pending, rollbackExists, now);
      return rolledBack ? { branch: "B", recovered: true } : { branch: "D", recovered: false };
    }
    if (rollbackExists && targetHash !== pending.originalPlainHash) {
      const rolledBack = await restoreFromRollback(ctx, stateStore, pending, rollbackExists, now);
      return rolledBack ? { branch: "B", recovered: true } : { branch: "D", recovered: false };
    }
    logWarn(ctx, WARNING_CODES.recoveryRequired, "\u65E0\u6CD5\u5224\u5B9A\u7684 pendingRewrite \u73B0\u573A");
    return { branch: "D", recovered: false };
  } finally {
    try {
      await reservation?.release?.();
    } catch {
    }
  }
}
async function restoreFromRollback(ctx, stateStore, pending, rollbackExists, now) {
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
          error: { code: "VALIDATION_FAILED", message: "\u542F\u52A8/\u8FD0\u884C\u524D\u6062\u590D\uFF1A\u5DF2\u56DE\u6EDA\u5230\u539F\u6587", at: now },
          lastAttempt: {
            bucketKey: old.lastAttempt?.bucketKey ?? pending.newRecord.bucketKey ?? "unknown",
            level: old.lastAttempt?.level ?? pending.newRecord.level,
            action: old.lastAttempt?.action ?? (pending.newRecord.mode === "lossless" ? "lossless" : "digest"),
            outcome: "failed",
            code: "VALIDATION_FAILED",
            at: now
          },
          updatedAt: now
        };
      } else {
        state.records[pending.sessionId] = buildOriginalRecord({
          sessionId: pending.sessionId,
          project: {
            key: pending.newRecord.project.key,
            ...pending.newRecord.project.workspaceId !== void 0 ? { workspaceId: pending.newRecord.project.workspaceId } : {},
            ...pending.newRecord.project.cwd !== void 0 ? { cwd: pending.newRecord.project.cwd } : {},
            title: pending.newRecord.project.title
          },
          header: {
            id: pending.sessionId,
            version: 4,
            createdAt: pending.newRecord.header.createdAt,
            ...pending.newRecord.header.origin !== void 0 ? { origin: pending.newRecord.header.origin } : {},
            isSeeded: pending.newRecord.header.isSeeded,
            delegationDepth: pending.newRecord.header.delegationDepth,
            ...pending.newRecord.header.agentPreset !== void 0 ? { agentPreset: pending.newRecord.header.agentPreset } : {}
          },
          title: pending.newRecord.title,
          activityAt: pending.newRecord.activityAt,
          currentHash: pending.originalPlainHash,
          currentFile: pending.originalFileBytes,
          currentPlain: pending.originalPlainBytes,
          model: null,
          now,
          outcome: "failed",
          error: { code: "VALIDATION_FAILED", message: "\u542F\u52A8/\u8FD0\u884C\u524D\u6062\u590D\uFF1A\u5DF2\u56DE\u6EDA\u5230\u539F\u6587", at: now },
          lastAttempt: {
            bucketKey: pending.newRecord.bucketKey ?? "unknown",
            level: pending.newRecord.level,
            action: pending.newRecord.mode === "lossless" ? "lossless" : "digest",
            outcome: "failed",
            code: "VALIDATION_FAILED",
            at: now
          }
        });
      }
    });
    return true;
  } catch {
    return false;
  }
}
async function recoverInterruptedJob(stateStore, now = Date.now()) {
  const snapshot = stateStore.get();
  const hasRunningJob = Boolean(snapshot.job && snapshot.job.state === "running");
  const hasStaleCooldown = Object.entries(snapshot.cooldowns ?? {}).some(([, until]) => typeof until !== "number" || until <= now);
  if (!hasRunningJob && !hasStaleCooldown) return false;
  let changed = false;
  await updateRecordOnly(stateStore, (state) => {
    const job = state.job;
    if (job && job.state === "running") {
      const items = job.items.map((item) => item.state === "pending" || item.state === "running" ? { ...item, state: "failed", error: { code: "INTERRUPTED", message: "\u8FD0\u884C\u88AB\u4E2D\u65AD" } } : item);
      const totals = computeTotals(items);
      state.job = { ...job, state: "failed", finishedAt: now, items, totals };
      changed = true;
    }
    for (const [key, until] of Object.entries(state.cooldowns ?? {})) {
      if (typeof until !== "number" || until <= now) {
        delete state.cooldowns[key];
        changed = true;
      }
    }
  });
  return changed;
}
function computeTotals(items) {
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
function createJob(input) {
  const now = input.now ?? Date.now();
  const items = input.sessionIds.map((sessionId) => ({
    sessionId,
    projectKey: "",
    bucketKey: null,
    level: 0,
    action: "digest",
    state: "pending"
  }));
  return {
    id: randomUUID(),
    trigger: input.trigger,
    state: "running",
    startedAt: now,
    finishedAt: null,
    items,
    totals: computeTotals(items),
    ...input.force === true ? { force: true } : {}
  };
}
class JobRunningError extends Error {
  code = "JOB_RUNNING";
  constructor(message = "\u5DF2\u6709\u538B\u7F29\u4EFB\u52A1\u5728\u8FD0\u884C") {
    super(message);
    this.name = "JobRunningError";
  }
}
function createJobRunner(ctx, stateStore, options = {}) {
  const nowFn = options.now ?? Date.now;
  let active = null;
  let maintenance = null;
  const recoverBeforeRun = () => {
    if (active || maintenance) return maintenance ?? Promise.resolve();
    const run = (async () => {
      try {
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
  const execute = async (job, fixedNow) => {
    let currentJob = job;
    const persistJob = async () => {
      await updateRecordOnly(stateStore, (state) => {
        state.job = currentJob;
      });
    };
    for (let index = 0; index < currentJob.items.length; index += 1) {
      const item = currentJob.items[index];
      const runningItems = currentJob.items.map((candidate, itemIndex) => itemIndex === index ? { ...candidate, state: "running" } : candidate);
      currentJob = { ...currentJob, items: runningItems, totals: computeTotals(runningItems) };
      try {
        await persistJob();
      } catch {
      }
      const result = await processSession(ctx, stateStore, item.sessionId, {
        config: options.config,
        now: fixedNow === void 0 ? nowFn : () => fixedNow,
        timeZone: options.timeZone?.(),
        trigger: currentJob.trigger,
        unarchiving: options.unarchiving,
        force: currentJob.force === true
      });
      const updatedItems = currentJob.items.map((candidate, itemIndex) => {
        if (itemIndex !== index) return candidate;
        const base = {
          ...candidate,
          state: result.state,
          ...result.projectKey !== void 0 ? { projectKey: result.projectKey } : {},
          ...result.bucketKey !== void 0 ? { bucketKey: result.bucketKey } : {},
          ...result.level !== void 0 ? { level: result.level } : {},
          ...result.action !== void 0 ? { action: result.action } : {},
          ...result.beforeBytes !== void 0 ? { beforeBytes: result.beforeBytes } : {},
          ...result.afterBytes !== void 0 ? { afterBytes: result.afterBytes } : {},
          ...result.code !== null ? { error: { code: result.code, message: result.message ?? result.code } } : {}
        };
        return base;
      });
      currentJob = { ...currentJob, items: updatedItems, totals: computeTotals(updatedItems) };
      try {
        await persistJob();
      } catch {
      }
    }
    currentJob = { ...currentJob, state: "completed", finishedAt: nowFn(), totals: computeTotals(currentJob.items) };
    try {
      await updateRecordOnly(stateStore, (state) => {
        state.job = currentJob;
      });
    } catch {
    }
    return currentJob;
  };
  return {
    isRunning() {
      if (active || maintenance) return true;
      const job = stateStore.get().job;
      return job?.state === "running";
    },
    start(input) {
      const begin = async () => {
        if (maintenance) await maintenance.catch(() => void 0);
        if (active || stateStore.get().job?.state === "running") throw new JobRunningError();
        options.unarchiving?.clear?.();
        const job = createJob({ trigger: input.trigger, sessionIds: input.sessionIds, now: nowFn(), force: input.force === true });
        let settleDone;
        const done = new Promise((resolveDone) => {
          settleDone = resolveDone;
        });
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
        void execute(job, input.fixedNow).catch(async (error) => {
          logWarn(ctx, "JOB_FAILED", String(error?.message ?? error));
          let failedJob = job;
          try {
            await updateRecordOnly(stateStore, (state) => {
              if (state.job) {
                state.job = { ...state.job, state: "failed", finishedAt: nowFn() };
              }
            });
            failedJob = stateStore.get().job ?? failedJob;
          } catch {
          }
          return failedJob;
        }).then((result) => settleDone(result), () => settleDone(job)).finally(() => {
          active = null;
        });
        return { job, done };
      };
      return begin();
    },
    async waitForIdle() {
      if (active) await active.catch(() => void 0);
      if (maintenance) await maintenance.catch(() => void 0);
    },
    recoverBeforeRun
  };
}
export {
  JobRunningError,
  buildOriginalRecord,
  canonicalCwd,
  canonicalDigestJson,
  clearUnarchiving,
  computeTotals,
  createJob,
  createJobRunner,
  headerRecordSnapshot,
  isUnarchiving,
  markUnarchiving,
  processSession,
  projectTitle,
  recoverInterruptedJob,
  recoverPendingRestore,
  recoverPendingRewrite,
  restoreSessionFromBackup
};

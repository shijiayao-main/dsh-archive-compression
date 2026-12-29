import { access, readFile, readdir, lstat } from "node:fs/promises";
import path from "node:path";
import {
  AUTO_ARCHIVE_DAYS_OPTIONS,
  BACKUP_DIRNAME,
  BACKUPS_DIRNAME,
  BACKUP_MODES,
  DAY_MS,
  DEFAULT_SETTINGS,
  SESSION_LOG_BASENAME
} from "./contracts.js";
import { sha256Hex } from "./digest.js";
import { extractSessionInput } from "./session-evidence.js";
import { llmStatus, peekLlmStatus, probeLlmStatus } from "./llm.js";
import {
  activityAtOf,
  bucketAndLevel,
  canonicalCwd,
  projectKey,
  projectTitle,
  resolveTimeZone,
  resolveUniqueWorkspaceId
} from "./policy.js";
import {
  decodeSessionLog,
  headerSnapshotOf,
  isSafeSessionId,
  isSessionLogPath,
  recoverRecordFromLog,
  resolveDshHome,
  zstdAvailable
} from "./session-log.js";
class ServiceUnavailableError extends Error {
  code = "INTERNAL";
  constructor(message) {
    super(message);
    this.name = "ServiceUnavailableError";
  }
}
function service(ctx, name) {
  try {
    return typeof ctx?.get === "function" ? ctx.get(name) : ctx?.[name];
  } catch {
    return void 0;
  }
}
function readSettings(ctx, config) {
  const effective = ctx?.fiber?.effectiveConfig;
  const fallback = config ?? ctx?.fiber?.config;
  const readField = (field) => {
    let raw;
    if (effective !== null && typeof effective === "object" && field in effective) raw = effective[field];
    else if (fallback !== null && typeof fallback === "object") raw = fallback[field];
    if (raw !== null && typeof raw === "object" && typeof raw.get === "function") {
      try {
        raw = raw.get();
      } catch {
        raw = void 0;
      }
    }
    return raw;
  };
  const days = readField("autoArchiveDays");
  const compressionEnabled = readField("compressionEnabled");
  const autoCompress = readField("autoCompress");
  const backupMode = readField("backupMode");
  return {
    autoArchiveDays: AUTO_ARCHIVE_DAYS_OPTIONS.includes(days) ? days : DEFAULT_SETTINGS.autoArchiveDays,
    compressionEnabled: typeof compressionEnabled === "boolean" ? compressionEnabled : DEFAULT_SETTINGS.compressionEnabled,
    autoCompress: typeof autoCompress === "boolean" ? autoCompress : DEFAULT_SETTINGS.autoCompress,
    backupMode: BACKUP_MODES.includes(backupMode) ? backupMode : DEFAULT_SETTINGS.backupMode
  };
}
function cachedProjectionValue(ctx, header, key) {
  const cache = service(ctx, "sessionProjectionCache");
  if (!cache || typeof cache.requireTable !== "function") return void 0;
  try {
    const record = cache.requireTable()?.get?.(header.id);
    if (!record || !projectionCacheIdentityMatches(record.identity, header)) return void 0;
    return record.rows?.[key]?.val;
  } catch {
    return void 0;
  }
}
function projectionCacheIdentityMatches(identity, header) {
  if (!identity || typeof identity !== "object") return false;
  const storedFormat = identity.formatVersion;
  const headerVersion = header.version;
  if (storedFormat !== void 0) {
    if (typeof storedFormat !== "number" || typeof headerVersion !== "number" || storedFormat > headerVersion) return false;
  }
  if (identity.createdAt !== header.createdAt) return false;
  if (identity.cwd !== header.cwd) return false;
  return (identity.isSeeded ?? false) === (header.isSeeded ?? false);
}
function readSessionListMetadata(ctx, header) {
  const projections = service(ctx, "sessionProjections");
  if (projections && typeof projections.getProjectionsFromCache === "function") {
    try {
      const snapshot = projections.getProjectionsFromCache(header, ["sessionListMetadata"]);
      const meta2 = snapshot?.values?.sessionListMetadata;
      if (meta2 && typeof meta2 === "object") return meta2;
    } catch {
    }
  }
  const meta = cachedProjectionValue(ctx, header, "sessionListMetadata");
  if (meta && typeof meta === "object") return meta;
  return void 0;
}
function readSessionTitle(ctx, header) {
  if (!header || typeof header.id !== "string" || header.id.length === 0) return void 0;
  const projections = service(ctx, "sessionProjections");
  if (projections && typeof projections.getProjectionsFromCache === "function") {
    try {
      const snapshot = projections.getProjectionsFromCache(header, ["title"]) ?? projections.getProjectionsFromCache(header, ["title"], { acceptLowerFormatVersion: true });
      const title = snapshot?.values?.title;
      if (typeof title === "string" && title.trim() !== "") return title.trim();
    } catch {
    }
  }
  const titleValue = cachedProjectionValue(ctx, header, "title");
  if (typeof titleValue === "string" && titleValue.trim() !== "") return titleValue.trim();
  return void 0;
}
class UntrustedLiveError extends ServiceUnavailableError {
  constructor(message = "sessions/agents \u670D\u52A1\u4E0D\u53EF\u7528\uFF0C\u65E0\u6CD5\u8BC1\u660E\u975E live") {
    super(message);
    this.name = "UntrustedLiveError";
  }
}
function protectionServices(ctx) {
  const sessions = service(ctx, "sessions");
  const agents = service(ctx, "agents");
  const trusted = typeof sessions?.get === "function" || typeof agents?.get === "function";
  return { trusted, sessions, agents, ...trusted ? {} : { error: "sessions/agents \u670D\u52A1\u4E0D\u53EF\u7528\uFF0C\u65E0\u6CD5\u8BC1\u660E\u975E live" } };
}
function liveProtection(ctx, sessionId) {
  const { trusted, sessions, agents, error } = protectionServices(ctx);
  if (!trusted) return { trusted: false, live: false, ...error ? { error } : {} };
  const isLive = (id) => {
    const result = liveProtection(ctx, id);
    if (!result.trusted) throw new UntrustedLiveError(result.error);
    return result.live;
  };
  if (sessionId === void 0) return { trusted: true, live: false, isLive };
  try {
    if (typeof sessions?.get === "function" && sessions.get(sessionId) !== void 0) return { trusted: true, live: true, isLive };
    if (typeof agents?.get === "function" && agents.get(sessionId) !== void 0) return { trusted: true, live: true, isLive };
  } catch {
    return { trusted: false, live: false, error: "live \u4FDD\u62A4\u670D\u52A1\u68C0\u67E5\u5F02\u5E38\uFF0C\u65E0\u6CD5\u8BC1\u660E\u975E live" };
  }
  return { trusted: true, live: false, isLive };
}
function isSessionLive(ctx, sessionId) {
  const result = liveProtection(ctx, sessionId);
  return result.trusted && result.live;
}
function resolveTargetProject(record, workspaces, header, sessionId) {
  const cwd = typeof header.cwd === "string" && header.cwd.length > 0 ? header.cwd : void 0;
  const uniqueWorkspace = resolveUniqueWorkspaceId(workspaces, sessionId);
  const recordWorkspaceId = record?.project.workspaceId;
  if (uniqueWorkspace) {
    return {
      project: {
        key: uniqueWorkspace,
        workspaceId: uniqueWorkspace,
        ...cwd !== void 0 ? { cwd } : {},
        title: projectTitle({ key: uniqueWorkspace, workspaceId: uniqueWorkspace, cwd }, workspaces)
      },
      orphanTransition: Boolean(record && record.project.key !== uniqueWorkspace)
    };
  }
  if (typeof recordWorkspaceId === "string" && recordWorkspaceId.length > 0) {
    const workspace = workspaces.find((candidate) => candidate?.id === recordWorkspaceId);
    if (workspace) {
      return {
        project: {
          key: recordWorkspaceId,
          workspaceId: recordWorkspaceId,
          ...cwd !== void 0 ? { cwd } : {},
          title: projectTitle({ key: recordWorkspaceId, workspaceId: recordWorkspaceId, cwd }, workspaces)
        },
        orphanTransition: false
      };
    }
    if (cwd === void 0) return { project: null, orphanTransition: true };
    const key2 = `cwd:${canonicalCwd(cwd)}`;
    return {
      project: { key: key2, cwd, title: projectTitle({ key: key2, cwd }, workspaces) },
      orphanTransition: true
    };
  }
  const key = projectKey(void 0, cwd);
  if (key === null) return { project: null, orphanTransition: false };
  return {
    project: { key, cwd, title: projectTitle({ key, cwd }, workspaces) },
    orphanTransition: false
  };
}
function round2(value) {
  return Math.round(value * 100) / 100;
}
function upToDateOf(input) {
  const { record, currentHash, targetProjectKey, plan, llmAvailable } = input;
  if (!record) return false;
  if (record.currentHash !== currentHash) return false;
  if (targetProjectKey !== record.project.key) return false;
  if (record.state === "failed") return false;
  const lastAttempt = record.lastAttempt;
  if (!lastAttempt) return false;
  if (lastAttempt.level !== plan.level) return false;
  if (lastAttempt.bucketKey !== plan.bucketKey) return false;
  if (lastAttempt.outcome === "failed") return false;
  if (record.fallback === "NO_MODEL" && llmAvailable === true) return false;
  return true;
}
function snapshotHeader(stat) {
  return stat?.header ?? {};
}
function classificationOf(input) {
  const { record, orphanTransition, plan, now, activityAt, llmAvailable } = input;
  const level = plan.level;
  const bucketKey = plan.bucketKey ?? "unknown";
  let reason;
  let action;
  if (record === null) {
    reason = "initial";
    action = level === 1 ? "lossless" : "digest";
  } else if (record.currentHash !== record.__currentHashPlaceholder && false) {
    reason = "new_content";
    action = level === 1 ? "lossless" : "digest";
  } else if (orphanTransition) {
    reason = "orphan";
    action = record.mode === "lossless" ? "record" : record.mode === "original" ? level === 1 ? "lossless" : "digest" : "digest";
  } else if (record.state === "failed") {
    reason = "retry";
    action = level === 1 ? "lossless" : "digest";
  } else {
    reason = "rebucket";
    action = level === 1 ? "lossless" : "digest";
  }
  const fallback = level >= 2 && !llmAvailable ? "NO_MODEL" : null;
  return {
    reason,
    action: fallback && action === "digest" ? "lossless" : action,
    level,
    bucketKey,
    blocked: null,
    fallback,
    ageDays: round2((now - activityAt) / DAY_MS)
  };
}
async function inspectSession(ctx, sessionId, options) {
  const persistence = service(ctx, "sessionPersistence");
  if (!persistence || typeof persistence.stat !== "function" || typeof persistence.open !== "function") {
    throw new ServiceUnavailableError("sessionPersistence \u670D\u52A1\u4E0D\u53EF\u7528");
  }
  const registry = service(ctx, "workspaceRegistry");
  if (!registry || typeof registry.list !== "function") {
    throw new ServiceUnavailableError("workspaceRegistry \u670D\u52A1\u4E0D\u53EF\u7528");
  }
  if (!protectionServices(ctx).trusted) throw new UntrustedLiveError();
  const skip = (reason, detail, project) => ({ ok: false, sessionId, reason, ...detail ? { detail } : {}, ...project ? { projectKey: project } : {} });
  try {
    const archivedIds = options.archivedIds ?? registry.archivedSessionIds ?? [];
    if (options.checkArchived && !archivedIds.includes(sessionId)) return skip("UP_TO_DATE", "UNARCHIVED");
    const workspaces = options.workspaces ?? registry.list() ?? [];
    const timeZone = options.timeZone ?? resolveTimeZone();
    const stat = await persistence.stat(sessionId);
    if (!stat) return skip("MISSING_LOG");
    if (!stat.location || typeof stat.location.path !== "string" || stat.location.kind !== "jsonl" || stat.formatStatus === "migration-required") {
      return skip("FORMAT_UNSUPPORTED");
    }
    const logPath = stat.location.path;
    if (!isSafeSessionId(sessionId)) return skip("FORMAT_UNSUPPORTED");
    if (!isSessionLogPath(logPath, resolveDshHome(logPath))) return skip("FORMAT_UNSUPPORTED");
    const live = liveProtection(ctx, sessionId);
    if (!live.trusted) throw new UntrustedLiveError(live.error);
    if (live.live) return skip("LIVE");
    const header = snapshotHeader(stat);
    if (header.version !== 4) return skip("VERSION_UNSUPPORTED");
    if (header.isSeeded === true) return skip("SEEDED");
    if (header.origin !== void 0 && header.origin !== "rewind") return skip("ORIGIN_UNSUPPORTED");
    if ((header.delegationDepth ?? 0) > 0) return skip("DELEGATION_UNSUPPORTED");
    if (options.state.pendingRewrite && options.state.pendingRewrite.sessionId === sessionId) return skip("RECOVERY_REQUIRED");
    if (typeof header.createdAt !== "number" || !Number.isFinite(header.createdAt)) return skip("NO_METADATA");
    const metadata = readSessionListMetadata(ctx, header);
    if (!metadata) return skip("NO_METADATA");
    if (metadata.blank === true) return skip("BLANK");
    if (typeof metadata.lastPromptAt !== "number" || !Number.isFinite(metadata.lastPromptAt)) return skip("NO_METADATA");
    const activityAt = activityAtOf(header.createdAt, metadata.lastPromptAt);
    const stateRecord = options.state.records[sessionId] ?? null;
    const resolution = resolveTargetProject(stateRecord, workspaces, header, sessionId);
    if (!resolution.project) return skip("NO_PROJECT");
    const targetProject = resolution.project;
    const plan = bucketAndLevel(options.now, activityAt, timeZone);
    if (plan.level === 0) return skip("TOO_RECENT", void 0, targetProject.key);
    const handle = await persistence.open(sessionId, "read");
    let events;
    let handleHeader;
    let inheritedEventCount;
    try {
      const read = await handle.read(0);
      events = read.events;
      handleHeader = handle.header;
      inheritedEventCount = handle.inheritedEventCount;
    } finally {
      await handle.close?.();
    }
    if (handleHeader?.id !== sessionId) return skip("FORMAT_UNSUPPORTED", void 0, targetProject.key);
    if (inheritedEventCount !== void 0 && inheritedEventCount !== 0) return skip("FORMAT_UNSUPPORTED", void 0, targetProject.key);
    const fileBytes = await readFile(logPath);
    const decoded = decodeSessionLog(fileBytes);
    if (decoded.header.id !== sessionId) return skip("FORMAT_UNSUPPORTED", void 0, targetProject.key);
    if (decoded.events.length === 0 || events.length === 0) return skip("EMPTY_CONTENT", void 0, targetProject.key);
    const currentHash = sha256Hex(decoded.plain);
    const currentFileBytes = typeof stat.sizeBytes === "number" ? stat.sizeBytes : fileBytes.length;
    const currentPlainBytes = decoded.plain.length;
    let record = stateRecord;
    let recovered = false;
    if (!record) {
      const recoveredRecord = recoverRecordFromLog(decoded.events, header, workspaces, stat, options.now, decoded.plain);
      if (recoveredRecord) {
        record = {
          ...recoveredRecord,
          currentHash,
          bytes: {
            ...recoveredRecord.bytes,
            currentFile: currentFileBytes,
            currentPlain: currentPlainBytes,
            savedFile: Math.max(0, recoveredRecord.bytes.originalFile - currentFileBytes),
            savedPlain: Math.max(0, recoveredRecord.bytes.originalPlain - currentPlainBytes)
          }
        };
        recovered = true;
      }
    }
    const title = record?.title && recovered ? record.title : record?.title ?? void 0 ?? void 0;
    const derivedTitle = title ?? deriveTitleFromEvents(decoded.events);
    const llmAvailable = options.llmAvailable ?? llmStatus(ctx).available;
    if (!options.force && upToDateOf({ record, currentHash, targetProjectKey: targetProject.key, plan, llmAvailable })) {
      return skip("UP_TO_DATE", void 0, targetProject.key);
    }
    let reason;
    let action;
    const level = plan.level;
    const fallback = level >= 2 && !llmAvailable ? "NO_MODEL" : null;
    const basicAction = level === 1 || fallback ? "lossless" : "digest";
    if (options.force) {
      reason = "force";
      action = basicAction;
    } else if (record === null) {
      reason = "initial";
      action = basicAction;
    } else if (record.currentHash !== currentHash) {
      reason = "new_content";
      action = basicAction;
    } else if (resolution.orphanTransition) {
      reason = "orphan";
      action = record.mode === "lossless" ? "record" : basicAction;
    } else if (record.state === "failed") {
      reason = "retry";
      action = basicAction;
    } else {
      reason = "rebucket";
      action = basicAction;
    }
    if (action === "digest") {
      const usesCurrentLog = reason === "initial" || reason === "new_content" || record === null || record.mode !== "digest" || !record.digest;
      if (usesCurrentLog) {
        const extracted = extractSessionInput(decoded.events).trim();
        if (extracted.length === 0) return skip("EMPTY_CONTENT", void 0, targetProject.key);
      }
    }
    const classification = {
      reason,
      action,
      level,
      bucketKey: plan.bucketKey ?? "unknown",
      blocked: null,
      fallback,
      ageDays: round2((options.now - activityAt) / DAY_MS)
    };
    return {
      ok: true,
      session: {
        sessionId,
        stat,
        header,
        decoded,
        currentHash,
        currentFileBytes,
        currentPlainBytes,
        record,
        recovered,
        targetProject,
        orphanTransition: resolution.orphanTransition,
        plan,
        activityAt,
        title: derivedTitle,
        classification
      }
    };
  } catch (error) {
    if (error instanceof ServiceUnavailableError) throw error;
    return skip("FORMAT_UNSUPPORTED", error instanceof Error ? error.message : String(error));
  }
}
function deriveTitleFromEvents(events) {
  for (let index = events.length - 1; index >= 0; index -= 1) {
    const event = events[index];
    if (event?.type === "session/title" && typeof event?.data?.title === "string" && event.data.title.trim() !== "") {
      const cps = Array.from(event.data.title.trim());
      return cps.slice(0, 200).join("");
    }
  }
  for (const event of events) {
    if (event?.type !== "user/message" || event?.data?.source?.kind !== "user") continue;
    const content = event.data?.content;
    if (!Array.isArray(content)) continue;
    const text = content.filter((block) => block?.type === "text" && typeof block.text === "string").map((block) => block.text).join(" ");
    const normalized = text.replace(/\s+/gu, " ").trim();
    if (normalized) return Array.from(normalized).slice(0, 50).join("");
  }
  return "\u672A\u547D\u540D\u4F1A\u8BDD";
}
let activeScanCount = 0;
function isScanInProgress() {
  return activeScanCount > 0;
}
function yieldToEventLoop() {
  return new Promise((resolve) => setImmediate(resolve));
}
async function scanArchive(ctx, deps) {
  activeScanCount += 1;
  try {
    return await scanArchiveInternal(ctx, deps);
  } finally {
    activeScanCount -= 1;
  }
}
async function scanArchiveInternal(ctx, deps) {
  const now = deps.now ?? Date.now();
  const timeZone = deps.timeZone ?? resolveTimeZone();
  const settings = readSettings(ctx, deps.config);
  const zeroTotals = { candidates: 0, lossless: 0, digest: 0, record: 0, skipped: 0, upToDate: 0 };
  if (settings.compressionEnabled !== true) {
    return {
      ok: true,
      generatedAt: now,
      timeZone,
      settings,
      llm: peekLlmStatus(ctx),
      disabled: true,
      disabledReason: "COMPRESSION_DISABLED",
      candidates: [],
      skipped: [],
      totals: zeroTotals
    };
  }
  if (!zstdAvailable()) {
    return {
      ok: true,
      generatedAt: now,
      timeZone,
      settings,
      llm: peekLlmStatus(ctx),
      disabled: true,
      disabledReason: "RUNTIME_UNSUPPORTED",
      candidates: [],
      skipped: [],
      totals: zeroTotals
    };
  }
  const llm = await probeLlmStatus(ctx);
  const base = {
    ok: true,
    generatedAt: now,
    timeZone,
    settings,
    llm
  };
  const registry = service(ctx, "workspaceRegistry");
  if (!registry || typeof registry.list !== "function") throw new ServiceUnavailableError("workspaceRegistry \u670D\u52A1\u4E0D\u53EF\u7528");
  const persistence = service(ctx, "sessionPersistence");
  if (!persistence || typeof persistence.stat !== "function" || typeof persistence.open !== "function") {
    throw new ServiceUnavailableError("sessionPersistence \u670D\u52A1\u4E0D\u53EF\u7528");
  }
  if (!protectionServices(ctx).trusted) throw new ServiceUnavailableError("sessions/agents \u670D\u52A1\u4E0D\u53EF\u7528\uFF0C\u65E0\u6CD5\u8BC1\u660E\u975E live");
  const archivedIdsRaw = registry.archivedSessionIds;
  if (!Array.isArray(archivedIdsRaw)) throw new ServiceUnavailableError("archivedSessionIds \u4E0D\u53EF\u7528");
  const workspaces = registry.list() ?? [];
  const archivedIds = [...new Set(archivedIdsRaw.filter((id) => typeof id === "string"))].sort();
  const candidates = [];
  const skipped = [];
  let upToDate = 0;
  for (const sessionId of archivedIds) {
    await yieldToEventLoop();
    const result = await inspectSession(ctx, sessionId, {
      state: deps.state,
      now,
      timeZone,
      workspaces,
      archivedIds,
      llmAvailable: llm.available
    });
    if (!result.ok) {
      skipped.push({ sessionId, ...result.projectKey ? { projectKey: result.projectKey } : {}, reason: result.reason, ...result.detail ? { detail: result.detail } : {} });
      if (result.reason === "UP_TO_DATE") upToDate += 1;
      continue;
    }
    const session = result.session;
    const classification = session.classification;
    candidates.push({
      sessionId,
      title: session.title,
      projectKey: session.targetProject.key,
      activityAt: session.activityAt,
      ageDays: classification.ageDays,
      bucketKey: classification.bucketKey,
      level: classification.level,
      action: classification.action,
      reason: classification.reason,
      blocked: classification.blocked,
      fallback: classification.fallback,
      beforeBytes: session.currentFileBytes
    });
  }
  candidates.sort((left, right) => left.sessionId < right.sessionId ? -1 : left.sessionId > right.sessionId ? 1 : 0);
  skipped.sort((left, right) => left.sessionId < right.sessionId ? -1 : left.sessionId > right.sessionId ? 1 : 0);
  return {
    ...base,
    disabled: false,
    disabledReason: null,
    candidates,
    skipped,
    totals: {
      candidates: candidates.length,
      lossless: candidates.filter((item) => item.action === "lossless").length,
      digest: candidates.filter((item) => item.action === "digest").length,
      record: candidates.filter((item) => item.action === "record").length,
      skipped: skipped.length,
      upToDate
    }
  };
}
const hashCache = /* @__PURE__ */ new Map();
const logTitleCache = /* @__PURE__ */ new Map();
async function titleFromSessionLog(logPath) {
  try {
    const info = await lstat(logPath);
    const cached = logTitleCache.get(logPath);
    if (cached !== void 0 && cached.size === info.size && cached.mtimeMs === info.mtimeMs) return cached.title;
    const decoded = decodeSessionLog(await readFile(logPath));
    const title = deriveTitleFromEvents(decoded.events);
    logTitleCache.set(logPath, { size: info.size, mtimeMs: info.mtimeMs, title });
    return title;
  } catch {
    return void 0;
  }
}
async function currentPlainHashOfPath(logPath) {
  try {
    const info = await lstat(logPath);
    const cached = hashCache.get(logPath);
    if (cached && cached.size === info.size && cached.mtimeMs === info.mtimeMs) return cached.hash;
    const bytes = await readFile(logPath);
    const decoded = decodeSessionLog(bytes);
    const hash = sha256Hex(decoded.plain);
    hashCache.set(logPath, { size: info.size, mtimeMs: info.mtimeMs, hash });
    return hash;
  } catch {
    return null;
  }
}
function pctOf(saved, original) {
  if (!(original > 0)) return 0;
  return Math.round(saved / original * 1e3) / 10;
}
function emptyRecordBytes(statBytes) {
  return { originalFile: statBytes, originalPlain: 0, currentFile: statBytes, currentPlain: 0, savedFile: 0, savedPlain: 0 };
}
async function buildRowInfo(context, sessionId, options = {}) {
  const verifyRecordHash = options.verifyRecordHash !== false;
  const readLogTitle = options.readLogTitle !== false;
  const persistence = service(context.ctx, "sessionPersistence");
  let stat;
  try {
    stat = typeof persistence?.stat === "function" ? await persistence.stat(sessionId) : void 0;
  } catch {
    stat = void 0;
  }
  const statBytes = typeof stat?.sizeBytes === "number" && Number.isFinite(stat.sizeBytes) ? stat.sizeBytes : 0;
  const logPath = typeof stat?.location?.path === "string" ? stat.location.path : void 0;
  const header = snapshotHeader(stat ?? {});
  const record = context.state.records[sessionId] ?? null;
  let validRecord = null;
  if (record && stat?.location && typeof stat.location.path === "string") {
    if (verifyRecordHash) {
      const hash = await currentPlainHashOfPath(stat.location.path);
      if (hash !== null && hash === record.currentHash) validRecord = record;
    } else {
      const statSizeKnown = typeof stat.sizeBytes === "number" && Number.isFinite(stat.sizeBytes);
      const recordedCurrentFile = typeof record.bytes?.currentFile === "number" ? record.bytes.currentFile : null;
      if (!statSizeKnown || recordedCurrentFile !== null && recordedCurrentFile === statBytes) validRecord = record;
    }
  }
  const cwd = typeof header.cwd === "string" && header.cwd.length > 0 ? header.cwd : void 0;
  const uniqueWorkspace = resolveUniqueWorkspaceId(context.workspaces, sessionId);
  const projectKeyValue = validRecord?.project.key ?? projectKey(uniqueWorkspace, cwd) ?? "\u672A\u5206\u7EC4";
  const workspaceId = validRecord?.project.workspaceId ?? uniqueWorkspace;
  const titleValue = validRecord?.project.title ?? projectTitle({ key: projectKeyValue, workspaceId, cwd }, context.workspaces);
  const lastPromptMetadata = validRecord ? void 0 : void 0;
  void lastPromptMetadata;
  let losslessSaved = 0;
  let digestSaved = 0;
  let backupAvailable = false;
  if (validRecord) {
    if (typeof validRecord.backupPath === "string" && validRecord.backupPath.length > 0) {
      try {
        await access(validRecord.backupPath);
        backupAvailable = true;
      } catch {
        backupAvailable = false;
      }
    }
    const chain = validRecord.chain;
    if (chain.length > 0) {
      const firstIsLossless = chain[0].digestHash === null;
      losslessSaved = firstIsLossless ? Math.max(0, validRecord.bytes.originalFile - chain[0].fileBytes) : 0;
      digestSaved = Math.max(0, (firstIsLossless ? chain[0].fileBytes : validRecord.bytes.originalFile) - validRecord.bytes.currentFile);
    }
    const row2 = {
      sessionId,
      title: validRecord.title,
      projectKey: projectKeyValue,
      ...workspaceId !== void 0 ? { workspaceId } : {},
      ...cwd !== void 0 ? { cwd } : {},
      bucketKey: validRecord.bucketKey,
      level: validRecord.level,
      mode: validRecord.mode,
      state: validRecord.state,
      skipReason: validRecord.skipReason,
      originalFileBytes: validRecord.bytes.originalFile,
      currentFileBytes: statBytes,
      savedFileBytes: Math.max(0, validRecord.bytes.originalFile - statBytes),
      savedPct: pctOf(Math.max(0, validRecord.bytes.originalFile - statBytes), validRecord.bytes.originalFile),
      lastProcessedAt: validRecord.lastAttempt?.at ?? validRecord.updatedAt,
      ...validRecord.model ? { model: validRecord.model } : {},
      ...validRecord.error ? { error: validRecord.error } : {},
      orphan: validRecord.orphan,
      fallback: validRecord.fallback ?? null,
      backupAvailable,
      generatorVersion: validRecord.generatorVersion ?? null,
      inputMeta: validRecord.inputMeta ?? null,
      usage: validRecord.usage ?? null
    };
    return {
      row: row2,
      validRecord,
      statBytes,
      losslessSaved,
      digestSaved,
      bucketLevel: validRecord.level,
      projectTitleValue: titleValue,
      ...workspaceId !== void 0 ? { workspaceId } : {},
      ...cwd !== void 0 ? { cwd } : {},
      ...logPath !== void 0 ? { logPath } : {}
    };
  }
  const storedTitle = record?.title && record.title.length > 0 ? record.title : void 0;
  const rowTitle = storedTitle ?? readSessionTitle(context.ctx, header) ?? (readLogTitle && logPath !== void 0 ? await titleFromSessionLog(logPath) : void 0);
  const row = {
    sessionId,
    title: rowTitle ?? "\u672A\u547D\u540D\u4F1A\u8BDD",
    projectKey: projectKeyValue,
    ...workspaceId !== void 0 ? { workspaceId } : {},
    ...cwd !== void 0 ? { cwd } : {},
    bucketKey: null,
    level: 0,
    mode: "original",
    state: "unprocessed",
    skipReason: null,
    originalFileBytes: statBytes,
    currentFileBytes: statBytes,
    savedFileBytes: 0,
    savedPct: 0,
    lastProcessedAt: null,
    orphan: record?.orphan ?? false
  };
  return { row, validRecord: null, statBytes, losslessSaved: 0, digestSaved: 0, bucketLevel: 0, projectTitleValue: titleValue, ...workspaceId !== void 0 ? { workspaceId } : {}, ...cwd !== void 0 ? { cwd } : {}, ...logPath !== void 0 ? { logPath } : {} };
}
async function scanBackupDirectory(dshHome) {
  const resolvedHome = (() => {
    const env = typeof process.env.DSH_HOME === "string" ? process.env.DSH_HOME.trim() : "";
    if (env.length > 0) return path.resolve(env);
    return dshHome ?? null;
  })();
  if (!resolvedHome) return { bytes: 0, files: 0 };
  const root = path.join(resolvedHome, BACKUP_DIRNAME, BACKUPS_DIRNAME);
  let files = 0;
  let bytes = 0;
  const walk = async (directory) => {
    let entries;
    try {
      entries = await readdir(directory, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      const full = path.join(directory, entry.name);
      if (entry.isDirectory()) await walk(full);
      else if (entry.isFile()) {
        try {
          const info = await lstat(full);
          files += 1;
          bytes += info.size;
        } catch {
        }
      }
    }
  };
  await walk(root);
  return { bytes, files };
}
async function buildStatus(ctx, deps) {
  const now = deps.now ?? Date.now();
  const timeZone = resolveTimeZone();
  const settings = readSettings(ctx, deps.config);
  const llm = peekLlmStatus(ctx);
  const registry = service(ctx, "workspaceRegistry");
  const persistence = service(ctx, "sessionPersistence");
  if (!registry || typeof registry.list !== "function") throw new ServiceUnavailableError("workspaceRegistry \u670D\u52A1\u4E0D\u53EF\u7528");
  if (!persistence || typeof persistence.stat !== "function") throw new ServiceUnavailableError("sessionPersistence \u670D\u52A1\u4E0D\u53EF\u7528");
  const archivedIdsRaw = registry.archivedSessionIds;
  if (!Array.isArray(archivedIdsRaw)) throw new ServiceUnavailableError("archivedSessionIds \u4E0D\u53EF\u7528");
  const workspaces = registry.list() ?? [];
  const archivedIds = [...new Set(archivedIdsRaw.filter((id) => typeof id === "string"))].sort();
  const rows = [];
  const rowInfos = [];
  for (const sessionId of archivedIds) {
    const info = await buildRowInfo({ ctx, state: deps.state, workspaces }, sessionId, {
      verifyRecordHash: false,
      readLogTitle: false
    });
    rowInfos.push(info);
    rows.push(info.row);
  }
  let originalFileBytes = 0;
  let currentFileBytes = 0;
  let losslessSavedBytes = 0;
  let digestSavedBytes = 0;
  for (const info of rowInfos) {
    originalFileBytes += info.row.originalFileBytes;
    currentFileBytes += info.statBytes;
    losslessSavedBytes += info.losslessSaved;
    digestSavedBytes += info.digestSaved;
  }
  const savedFileBytes = Math.max(0, originalFileBytes - currentFileBytes);
  const savedPct = pctOf(savedFileBytes, originalFileBytes);
  let fallbackDshHome = null;
  const envHome = typeof process.env.DSH_HOME === "string" ? process.env.DSH_HOME.trim() : "";
  if (envHome.length === 0) {
    const sortedInfos = [...rowInfos].sort((left, right) => left.row.sessionId < right.row.sessionId ? -1 : left.row.sessionId > right.row.sessionId ? 1 : 0);
    for (const info of sortedInfos) {
      if (!info.logPath) continue;
      try {
        fallbackDshHome = resolveDshHome(info.logPath);
      } catch {
        fallbackDshHome = null;
      }
      if (fallbackDshHome) break;
    }
  }
  const backups = await scanBackupDirectory(fallbackDshHome);
  const projectMap = /* @__PURE__ */ new Map();
  for (const info of rowInfos) {
    const key = info.row.projectKey;
    let acc = projectMap.get(key);
    if (!acc) {
      acc = {
        projectKey: key,
        title: info.projectTitleValue,
        ...info.workspaceId !== void 0 ? { workspaceId: info.workspaceId } : {},
        ...info.cwd !== void 0 ? { cwd: info.cwd } : {},
        rows: []
      };
      projectMap.set(key, acc);
    } else {
      const workspace = info.workspaceId !== void 0 ? workspaces.find((candidate) => candidate?.id === info.workspaceId) : void 0;
      if (workspace && typeof workspace.title === "string" && workspace.title.trim() !== "") acc.title = workspace.title.trim();
      else if (!acc.title && info.projectTitleValue) acc.title = info.projectTitleValue;
    }
    acc.rows.push(info);
  }
  const totalsOf = (infos) => {
    let original = 0;
    let current = 0;
    for (const info of infos) {
      original += info.row.originalFileBytes;
      current += info.statBytes;
    }
    const saved = Math.max(0, original - current);
    return { sessions: infos.length, originalFileBytes: original, currentFileBytes: current, savedFileBytes: saved, savedPct: pctOf(saved, original) };
  };
  const projects = [...projectMap.values()].sort((left, right) => left.projectKey < right.projectKey ? -1 : left.projectKey > right.projectKey ? 1 : 0).map((project) => {
    const bucketsMap = /* @__PURE__ */ new Map();
    for (const info of project.rows) {
      const key = `${info.row.bucketKey ?? "null"}|${info.row.level}`;
      let bucket = bucketsMap.get(key);
      if (!bucket) {
        bucket = { bucketKey: info.row.bucketKey, level: info.row.level, infos: [], lastProcessedAt: null };
        bucketsMap.set(key, bucket);
      }
      bucket.infos.push(info);
      const at = info.row.lastProcessedAt;
      if (typeof at === "number" && (bucket.lastProcessedAt === null || at > bucket.lastProcessedAt)) bucket.lastProcessedAt = at;
    }
    const buckets = [...bucketsMap.values()].sort((left, right) => {
      if (left.level !== right.level) return left.level - right.level;
      const a = left.bucketKey ?? "";
      const b = right.bucketKey ?? "";
      return a < b ? -1 : a > b ? 1 : 0;
    }).map((bucket) => ({
      ...totalsOf(bucket.infos),
      bucketKey: bucket.bucketKey,
      level: bucket.level,
      lastProcessedAt: bucket.lastProcessedAt
    }));
    const workspace = project.workspaceId !== void 0 ? workspaces.find((candidate) => candidate?.id === project.workspaceId) : void 0;
    let title = project.title;
    if (workspace && typeof workspace.title === "string" && workspace.title.trim() !== "") title = workspace.title.trim();
    else if (!title) title = projectTitle({ key: project.projectKey, workspaceId: project.workspaceId, cwd: project.cwd }, workspaces);
    return {
      projectKey: project.projectKey,
      title: title || "\u672A\u547D\u540D\u9879\u76EE",
      ...project.workspaceId !== void 0 ? { workspaceId: project.workspaceId } : {},
      ...project.cwd !== void 0 ? { cwd: project.cwd } : {},
      totals: totalsOf(project.rows),
      buckets
    };
  });
  const warnings = [...deps.warnings ?? []];
  return {
    ok: true,
    generatedAt: now,
    timeZone,
    settings,
    llm,
    runtime: { node: process.version, zstd: zstdAvailable() },
    totals: {
      archivedSessions: archivedIds.length,
      originalFileBytes,
      currentFileBytes,
      savedFileBytes,
      savedPct,
      losslessSavedBytes,
      digestSavedBytes,
      backupBytes: backups.bytes,
      backupFiles: backups.files
    },
    projects,
    sessions: rows,
    job: deps.state.job ?? null,
    lastSweepAt: deps.state.lastSweepAt ?? null,
    lastSweep: deps.state.lastSweepSummary ?? null,
    warnings
  };
}
async function buildSessionDetail(ctx, deps, sessionId) {
  const registry = service(ctx, "workspaceRegistry");
  const workspaces = typeof registry?.list === "function" ? registry.list() ?? [] : [];
  const archivedIds = Array.isArray(registry?.archivedSessionIds) ? registry.archivedSessionIds : [];
  const inArchived = archivedIds.includes(sessionId);
  const stateRecord = deps.state.records[sessionId] ?? null;
  if (!inArchived && !stateRecord) return null;
  const persistence = service(ctx, "sessionPersistence");
  const info = await buildRowInfo({ ctx, state: deps.state, workspaces }, sessionId);
  const record = info.validRecord ?? stateRecord;
  if (!record) {
    const stat = typeof persistence?.stat === "function" ? await persistence.stat(sessionId).catch(() => void 0) : void 0;
    const statBytes = typeof stat?.sizeBytes === "number" ? stat.sizeBytes : 0;
    const header = snapshotHeader(stat ?? {});
    return {
      ...info.row,
      digest: null,
      chain: [],
      lastAttempt: null,
      bytes: emptyRecordBytes(statBytes),
      header: headerSnapshotOf(header),
      activityAt: null
    };
  }
  const digest = record.digest;
  return {
    ...info.row,
    bucketKey: record.bucketKey,
    level: record.level,
    mode: record.mode,
    state: record.state,
    skipReason: record.skipReason,
    digest,
    chain: [...record.chain],
    lastAttempt: record.lastAttempt,
    bytes: { ...record.bytes },
    header: record.header,
    activityAt: record.activityAt
  };
}
function __resetHashCacheForTests() {
  hashCache.clear();
}
export {
  SESSION_LOG_BASENAME,
  ServiceUnavailableError,
  UntrustedLiveError,
  __resetHashCacheForTests,
  buildRowInfo,
  buildSessionDetail,
  buildStatus,
  inspectSession,
  isScanInProgress,
  isSessionLive,
  liveProtection,
  protectionServices,
  readSessionListMetadata,
  readSessionTitle,
  readSettings,
  resolveTargetProject,
  round2,
  scanArchive,
  service,
  upToDateOf
};

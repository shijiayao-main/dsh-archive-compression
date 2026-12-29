// 扫描/状态聚合（只读；不写 state、不写盘、不调 AI）与共享的会话检查逻辑。
import { access, readFile, readdir, lstat } from "node:fs/promises";
import path from "node:path";
import {
  AUTO_ARCHIVE_DAYS_OPTIONS,
  BACKUP_DIRNAME,
  BACKUPS_DIRNAME,
  BACKUP_MODES,
  DAY_MS,
  DEFAULT_SETTINGS,
  SESSION_LOG_BASENAME,
  type BucketSummary,
  type CompressionRecord,
  type Digest,
  type Level,
  type LlmStatus,
  type ProjectSummary,
  type ProjectTotals,
  type ScanCandidate,
  type ScanResponse,
  type SessionDetail,
  type SessionHeaderLike,
  type SessionPersistenceSnapshotLike,
  type SessionRow,
  type SettingsView,
  type SkipReason,
  type SkippedSession,
  type StatusResponse,
  type WorkspaceLike,
  type WorkspaceRegistryLike,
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
  resolveUniqueWorkspaceId,
  type BucketAndLevel,
} from "./policy.js";
import {
  decodeSessionLog,
  headerSnapshotOf,
  isSafeSessionId,
  isSessionLogPath,
  recoverRecordFromLog,
  resolveDshHome,
  zstdAvailable,
  type DecodedSessionLog,
} from "./session-log.js";

export class ServiceUnavailableError extends Error {
  readonly code = "INTERNAL";
  constructor(message: string) {
    super(message);
    this.name = "ServiceUnavailableError";
  }
}

export function service(ctx: any, name: string): any {
  try {
    return typeof ctx?.get === "function" ? ctx.get(name) : ctx?.[name];
  } catch {
    return undefined;
  }
}

export function readSettings(ctx: any, config?: any): SettingsView {
  const effective = ctx?.fiber?.effectiveConfig;
  const fallback = config ?? ctx?.fiber?.config;
  const readField = (field: string): unknown => {
    let raw: unknown;
    if (effective !== null && typeof effective === "object" && field in effective) raw = (effective as Record<string, unknown>)[field];
    else if (fallback !== null && typeof fallback === "object") raw = (fallback as Record<string, unknown>)[field];
    if (raw !== null && typeof raw === "object" && typeof (raw as { get?: unknown }).get === "function") {
      try {
        raw = (raw as { get(): unknown }).get();
      } catch {
        raw = undefined;
      }
    }
    return raw;
  };
  const days = readField("autoArchiveDays");
  const compressionEnabled = readField("compressionEnabled");
  const autoCompress = readField("autoCompress");
  const backupMode = readField("backupMode");
  return {
    autoArchiveDays: (AUTO_ARCHIVE_DAYS_OPTIONS as readonly unknown[]).includes(days) ? (days as SettingsView["autoArchiveDays"]) : DEFAULT_SETTINGS.autoArchiveDays,
    compressionEnabled: typeof compressionEnabled === "boolean" ? compressionEnabled : DEFAULT_SETTINGS.compressionEnabled,
    autoCompress: typeof autoCompress === "boolean" ? autoCompress : DEFAULT_SETTINGS.autoCompress,
    backupMode: (BACKUP_MODES as readonly unknown[]).includes(backupMode) ? (backupMode as SettingsView["backupMode"]) : DEFAULT_SETTINGS.backupMode,
  };
}

/** 直接读持久化投影缓存的原始行（零 I/O，不依赖投影单元是否已注册）；先做生命周期身份校验。 */
function cachedProjectionValue(ctx: any, header: SessionHeaderLike, key: string): unknown {
  const cache = service(ctx, "sessionProjectionCache");
  if (!cache || typeof cache.requireTable !== "function") return undefined;
  try {
    const record = cache.requireTable()?.get?.(header.id);
    if (!record || !projectionCacheIdentityMatches(record.identity, header)) return undefined;
    return record.rows?.[key]?.val;
  } catch {
    return undefined;
  }
}

function projectionCacheIdentityMatches(identity: any, header: SessionHeaderLike): boolean {
  if (!identity || typeof identity !== "object") return false;
  const storedFormat = identity.formatVersion;
  const headerVersion = (header as any).version;
  if (storedFormat !== undefined) {
    if (typeof storedFormat !== "number" || typeof headerVersion !== "number" || storedFormat > headerVersion) return false;
  }
  if (identity.createdAt !== (header as any).createdAt) return false;
  if (identity.cwd !== (header as any).cwd) return false;
  return (identity.isSeeded ?? false) === ((header as any).isSeeded ?? false);
}

export function readSessionListMetadata(ctx: any, header: SessionHeaderLike): { blank?: unknown; lastPromptAt?: unknown } | undefined {
  const projections = service(ctx, "sessionProjections");
  if (projections && typeof projections.getProjectionsFromCache === "function") {
    try {
      const snapshot = projections.getProjectionsFromCache(header, ["sessionListMetadata"]);
      const meta = snapshot?.values?.sessionListMetadata;
      if (meta && typeof meta === "object") return meta;
    } catch {
      // 继续尝试缓存服务
    }
  }
  const meta = cachedProjectionValue(ctx, header, "sessionListMetadata");
  if (meta && typeof meta === "object") return meta as { blank?: unknown; lastPromptAt?: unknown };
  return undefined;
}

export function readSessionTitle(ctx: any, header: SessionHeaderLike): string | undefined {
  if (!header || typeof header.id !== "string" || header.id.length === 0) return undefined;
  const projections = service(ctx, "sessionProjections");
  if (projections && typeof projections.getProjectionsFromCache === "function") {
    try {
      // 与 DSH 会话列表一致：先按当前格式版本读；旧格式记录再以 acceptLowerFormatVersion 读取 title。
      const snapshot =
        projections.getProjectionsFromCache(header, ["title"]) ??
        projections.getProjectionsFromCache(header, ["title"], { acceptLowerFormatVersion: true });
      const title = snapshot?.values?.title;
      if (typeof title === "string" && title.trim() !== "") return title.trim();
    } catch {
      // 继续尝试缓存服务
    }
  }
  const titleValue = cachedProjectionValue(ctx, header, "title");
  if (typeof titleValue === "string" && titleValue.trim() !== "") return titleValue.trim();
  return undefined;
}

export class UntrustedLiveError extends ServiceUnavailableError {
  constructor(message = "sessions/agents 服务不可用，无法证明非 live") {
    super(message);
    this.name = "UntrustedLiveError";
  }
}

export function protectionServices(ctx: any): { trusted: boolean; sessions: any; agents: any; error?: string } {
  const sessions = service(ctx, "sessions");
  const agents = service(ctx, "agents");
  const trusted = typeof sessions?.get === "function" || typeof agents?.get === "function";
  return { trusted, sessions, agents, ...(trusted ? {} : { error: "sessions/agents 服务不可用，无法证明非 live" }) };
}

export interface LiveProtectionResult {
  readonly trusted: boolean;
  readonly live: boolean;
  readonly error?: string;
  /** 设计形状 `{trusted:true, isLive}`：按 sessionId 判定；不可信时抛 UntrustedLiveError。 */
  readonly isLive?: (sessionId: string) => boolean;
}

// live 保护三态（§4.3 step 4）：服务缺失/非函数或任一 .get 抛错 → 不可信（fail-closed）。
export function liveProtection(ctx: any, sessionId?: string): LiveProtectionResult {
  const { trusted, sessions, agents, error } = protectionServices(ctx);
  if (!trusted) return { trusted: false, live: false, ...(error ? { error } : {}) };
  const isLive = (id: string): boolean => {
    const result = liveProtection(ctx, id);
    if (!result.trusted) throw new UntrustedLiveError(result.error);
    return result.live;
  };
  if (sessionId === undefined) return { trusted: true, live: false, isLive };
  try {
    if (typeof sessions?.get === "function" && sessions.get(sessionId) !== undefined) return { trusted: true, live: true, isLive };
    if (typeof agents?.get === "function" && agents.get(sessionId) !== undefined) return { trusted: true, live: true, isLive };
  } catch {
    return { trusted: false, live: false, error: "live 保护服务检查异常，无法证明非 live" };
  }
  return { trusted: true, live: false, isLive };
}

// 兼容读取布尔值的调用方；需要 fail-closed 判定时必须使用 liveProtection()。
export function isSessionLive(ctx: any, sessionId: string): boolean {
  const result = liveProtection(ctx, sessionId);
  return result.trusted && result.live;
}

export interface TargetProject {
  readonly key: string;
  readonly workspaceId?: string;
  readonly cwd?: string;
  readonly title: string;
}

export function resolveTargetProject(
  record: CompressionRecord | null | undefined,
  workspaces: readonly WorkspaceLike[],
  header: SessionHeaderLike,
  sessionId: string,
): { project: TargetProject | null; orphanTransition: boolean } {
  const cwd = typeof header.cwd === "string" && header.cwd.length > 0 ? header.cwd : undefined;
  const uniqueWorkspace = resolveUniqueWorkspaceId(workspaces, sessionId);
  const recordWorkspaceId = record?.project.workspaceId;
  // 当前唯一宿主是权威：会话从 A 移到 B 后不能继续沿用 record 里旧的 A。
  if (uniqueWorkspace) {
    return {
      project: {
        key: uniqueWorkspace,
        workspaceId: uniqueWorkspace,
        ...(cwd !== undefined ? { cwd } : {}),
        title: projectTitle({ key: uniqueWorkspace, workspaceId: uniqueWorkspace, cwd }, workspaces),
      },
      orphanTransition: Boolean(record && record.project.key !== uniqueWorkspace),
    };
  }
  // 没有唯一当前宿主时，旧 workspace 仍存在且未提供 sessionIds 归属信息，才保留 sticky；
  // 若旧 workspace 已消失，则按 cwd 迁移（无 cwd 视为项目消失）。
  if (typeof recordWorkspaceId === "string" && recordWorkspaceId.length > 0) {
    const workspace = workspaces.find((candidate) => candidate?.id === recordWorkspaceId);
    if (workspace) {
      return {
        project: {
          key: recordWorkspaceId,
          workspaceId: recordWorkspaceId,
          ...(cwd !== undefined ? { cwd } : {}),
          title: projectTitle({ key: recordWorkspaceId, workspaceId: recordWorkspaceId, cwd }, workspaces),
        },
        orphanTransition: false,
      };
    }
    if (cwd === undefined) return { project: null, orphanTransition: true };
    const key = `cwd:${canonicalCwd(cwd)}`;
    return {
      project: { key, cwd, title: projectTitle({ key, cwd }, workspaces) },
      orphanTransition: true,
    };
  }
  const key = projectKey(undefined, cwd);
  if (key === null) return { project: null, orphanTransition: false };
  return {
    project: { key, cwd, title: projectTitle({ key, cwd }, workspaces) },
    orphanTransition: false,
  };
}

export type ActionKind = "lossless" | "digest" | "record";
export type RunReasonKind = "initial" | "rebucket" | "orphan" | "new_content" | "retry" | "force";

export interface Classification {
  readonly reason: RunReasonKind;
  readonly action: ActionKind;
  readonly level: Level;
  readonly bucketKey: string;
  readonly blocked: "NO_MODEL" | null;
  readonly fallback: "NO_MODEL" | null;
  readonly ageDays: number;
}

export function round2(value: number): number {
  return Math.round(value * 100) / 100;
}

export function upToDateOf(input: {
  record: CompressionRecord | null;
  currentHash: string;
  targetProjectKey: string;
  plan: BucketAndLevel;
  llmAvailable?: boolean;
}): boolean {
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
  // 无模型时做过 L1 兜底：模型恢复后允许自动升级为 AI 摘要，其他情况仍保持幂等。
  if (record.fallback === "NO_MODEL" && llmAvailable === true) return false;
  return true;
}

export interface InspectOptions {
  readonly state: { records: Record<string, CompressionRecord>; pendingRewrite?: { sessionId: string } | null };
  readonly now: number;
  readonly timeZone?: string;
  readonly workspaces?: readonly WorkspaceLike[];
  readonly llmAvailable?: boolean;
  readonly checkArchived?: boolean;
  readonly archivedIds?: readonly string[];
  readonly force?: boolean;
}

export interface InspectedSession {
  readonly sessionId: string;
  readonly stat: SessionPersistenceSnapshotLike;
  readonly header: SessionHeaderLike;
  readonly decoded: DecodedSessionLog;
  readonly currentHash: string;
  readonly currentFileBytes: number;
  readonly currentPlainBytes: number;
  readonly record: CompressionRecord | null;
  readonly recovered: boolean;
  readonly targetProject: TargetProject;
  readonly orphanTransition: boolean;
  readonly plan: BucketAndLevel;
  readonly activityAt: number;
  readonly title: string;
  readonly classification: Classification;
}

export type InspectResult =
  | { readonly ok: true; readonly session: InspectedSession }
  | { readonly ok: false; readonly sessionId: string; readonly reason: SkipReason; readonly detail?: string; readonly projectKey?: string };

function snapshotHeader(stat: SessionPersistenceSnapshotLike): SessionHeaderLike {
  return stat?.header ?? ({} as SessionHeaderLike);
}

function classificationOf(input: {
  record: CompressionRecord | null;
  orphanTransition: boolean;
  plan: BucketAndLevel;
  now: number;
  activityAt: number;
  llmAvailable: boolean;
}): Classification {
  const { record, orphanTransition, plan, now, activityAt, llmAvailable } = input;
  const level = plan.level;
  const bucketKey = plan.bucketKey ?? "unknown";
  let reason: RunReasonKind;
  let action: ActionKind;
  // 调用方已排除 up-to-date / skipped 情况。
  if (record === null) {
    reason = "initial";
    action = level === 1 ? "lossless" : "digest";
  } else if (record.currentHash !== (record as any).__currentHashPlaceholder && false) {
    // 占位（不会到达）；下方逻辑由调用方传入 currentHash 比较，见 classifyCandidate。
    reason = "new_content";
    action = level === 1 ? "lossless" : "digest";
  } else if (orphanTransition) {
    reason = "orphan";
    action = record.mode === "lossless" ? "record" : record.mode === "original" ? (level === 1 ? "lossless" : "digest") : "digest";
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
    ageDays: round2((now - activityAt) / DAY_MS),
  };
}

export async function inspectSession(ctx: any, sessionId: string, options: InspectOptions): Promise<InspectResult> {
  const persistence = service(ctx, "sessionPersistence");
  if (!persistence || typeof persistence.stat !== "function" || typeof persistence.open !== "function") {
    throw new ServiceUnavailableError("sessionPersistence 服务不可用");
  }
  const registry = service(ctx, "workspaceRegistry");
  if (!registry || typeof registry.list !== "function") {
    throw new ServiceUnavailableError("workspaceRegistry 服务不可用");
  }
  if (!protectionServices(ctx).trusted) throw new UntrustedLiveError();
  const skip = (reason: SkipReason, detail?: string, project?: string): InspectResult => ({ ok: false, sessionId, reason, ...(detail ? { detail } : {}), ...(project ? { projectKey: project } : {}) });
  try {
    const archivedIds: readonly string[] = options.archivedIds ?? registry.archivedSessionIds ?? [];
    if (options.checkArchived && !archivedIds.includes(sessionId)) return skip("UP_TO_DATE", "UNARCHIVED");
    const workspaces: readonly WorkspaceLike[] = options.workspaces ?? registry.list() ?? [];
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
    if (header.origin !== undefined && header.origin !== "rewind") return skip("ORIGIN_UNSUPPORTED");
    if ((header.delegationDepth ?? 0) > 0) return skip("DELEGATION_UNSUPPORTED");
    if (options.state.pendingRewrite && options.state.pendingRewrite.sessionId === sessionId) return skip("RECOVERY_REQUIRED");
    if (typeof header.createdAt !== "number" || !Number.isFinite(header.createdAt)) return skip("NO_METADATA");
    const metadata = readSessionListMetadata(ctx, header);
    if (!metadata) return skip("NO_METADATA");
    if (metadata.blank === true) return skip("BLANK");
    if (typeof metadata.lastPromptAt !== "number" || !Number.isFinite(metadata.lastPromptAt)) return skip("NO_METADATA");
    const activityAt = activityAtOf(header.createdAt, metadata.lastPromptAt as number);

    const stateRecord = options.state.records[sessionId] ?? null;
    const resolution = resolveTargetProject(stateRecord, workspaces, header, sessionId);
    if (!resolution.project) return skip("NO_PROJECT");
    const targetProject = resolution.project;

    const plan = bucketAndLevel(options.now, activityAt, timeZone);
    if (plan.level === 0) return skip("TOO_RECENT", undefined, targetProject.key);

    // 读取官方 handle（验证 seq/header）与原始文件字节（明文哈希/抽取）
    const handle = await persistence.open(sessionId, "read");
    let events: readonly any[];
    let handleHeader: any;
    let inheritedEventCount: any;
    try {
      const read = await handle.read(0);
      events = read.events;
      handleHeader = handle.header;
      inheritedEventCount = handle.inheritedEventCount;
    } finally {
      await handle.close?.();
    }
    if (handleHeader?.id !== sessionId) return skip("FORMAT_UNSUPPORTED", undefined, targetProject.key);
    if (inheritedEventCount !== undefined && inheritedEventCount !== 0) return skip("FORMAT_UNSUPPORTED", undefined, targetProject.key);
    const fileBytes = await readFile(logPath);
    const decoded = decodeSessionLog(fileBytes);
    if (decoded.header.id !== sessionId) return skip("FORMAT_UNSUPPORTED", undefined, targetProject.key);
    if (decoded.events.length === 0 || events.length === 0) return skip("EMPTY_CONTENT", undefined, targetProject.key);
    const currentHash = sha256Hex(decoded.plain);
    const currentFileBytes = typeof stat.sizeBytes === "number" ? stat.sizeBytes : fileBytes.length;
    const currentPlainBytes = decoded.plain.length;

    let record: CompressionRecord | null = stateRecord;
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
            savedPlain: Math.max(0, recoveredRecord.bytes.originalPlain - currentPlainBytes),
          },
        };
        recovered = true;
      }
    }
    const title = record?.title && recovered ? record.title : (record?.title ?? undefined) ?? undefined;
    const derivedTitle = title ?? deriveTitleFromEvents(decoded.events);
    const llmAvailable = options.llmAvailable ?? llmStatus(ctx).available;

    // up-to-date（force 显式跳过，用于重新生成摘要）
    if (!options.force && upToDateOf({ record, currentHash, targetProjectKey: targetProject.key, plan, llmAvailable })) {
      return skip("UP_TO_DATE", undefined, targetProject.key);
    }
    // 分类（new_content 优先于 orphan；无模型时所有 level≥2 降级 L1 无损兜底）
    let reason: RunReasonKind;
    let action: ActionKind;
    const level = plan.level;
    const fallback = level >= 2 && !llmAvailable ? "NO_MODEL" : null;
    const basicAction: ActionKind = level === 1 || fallback ? "lossless" : "digest";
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
    // 输入为空检查（仅当 digest 输入来自当前日志时）
    if (action === "digest") {
      const usesCurrentLog = reason === "initial" || reason === "new_content" || record === null || record.mode !== "digest" || !record.digest;
      if (usesCurrentLog) {
        const extracted = extractSessionInput(decoded.events).trim();
        if (extracted.length === 0) return skip("EMPTY_CONTENT", undefined, targetProject.key);
      }
    }
    const classification: Classification = {
      reason,
      action,
      level,
      bucketKey: plan.bucketKey ?? "unknown",
      blocked: null,
      fallback,
      ageDays: round2((options.now - activityAt) / DAY_MS),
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
        classification,
      },
    };
  } catch (error) {
    if (error instanceof ServiceUnavailableError) throw error;
    return skip("FORMAT_UNSUPPORTED", error instanceof Error ? error.message : String(error));
  }
}

function deriveTitleFromEvents(events: readonly any[]): string {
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
    const text = content.filter((block: any) => block?.type === "text" && typeof block.text === "string").map((block: any) => block.text).join(" ");
    const normalized = text.replace(/\s+/gu, " ").trim();
    if (normalized) return Array.from(normalized).slice(0, 50).join("");
  }
  return "未命名会话";
}

export interface ScanComputation {
  readonly response: ScanResponse;
}

export interface ScanDeps {
  readonly state: { records: Record<string, CompressionRecord>; pendingRewrite?: { sessionId: string } | null };
  readonly now?: number;
  readonly config?: any;
  readonly timeZone?: string;
}

let activeScanCount = 0;

/** 当前进程内是否有扫描（手动/自动/运行前校验）在执行。 */
export function isScanInProgress(): boolean {
  return activeScanCount > 0;
}

/** 让出事件循环，避免多会话扫描连续占用主线程，影响状态/页面请求。 */
function yieldToEventLoop(): Promise<void> {
  return new Promise((resolve) => setImmediate(resolve));
}

export async function scanArchive(ctx: any, deps: ScanDeps): Promise<ScanResponse> {
  activeScanCount += 1;
  try {
    return await scanArchiveInternal(ctx, deps);
  } finally {
    activeScanCount -= 1;
  }
}

async function scanArchiveInternal(ctx: any, deps: ScanDeps): Promise<ScanResponse> {
  const now = deps.now ?? Date.now();
  const timeZone = deps.timeZone ?? resolveTimeZone();
  const settings = readSettings(ctx, deps.config);
  const zeroTotals = { candidates: 0, lossless: 0, digest: 0, record: 0, skipped: 0, upToDate: 0 };
  if (settings.compressionEnabled !== true) {
    return {
      ok: true as const,
      generatedAt: now,
      timeZone,
      settings,
      llm: peekLlmStatus(ctx),
      disabled: true,
      disabledReason: "COMPRESSION_DISABLED",
      candidates: [],
      skipped: [],
      totals: zeroTotals,
    };
  }
  if (!zstdAvailable()) {
    return {
      ok: true as const,
      generatedAt: now,
      timeZone,
      settings,
      llm: peekLlmStatus(ctx),
      disabled: true,
      disabledReason: "RUNTIME_UNSUPPORTED",
      candidates: [],
      skipped: [],
      totals: zeroTotals,
    };
  }
  // 只有真正要分类候选时才等待模型路由探测；状态页与禁用态都不等待 resolveModelInfo。
  const llm = await probeLlmStatus(ctx);
  const base = {
    ok: true as const,
    generatedAt: now,
    timeZone,
    settings,
    llm,
  };
  const registry = service(ctx, "workspaceRegistry");
  if (!registry || typeof registry.list !== "function") throw new ServiceUnavailableError("workspaceRegistry 服务不可用");
  const persistence = service(ctx, "sessionPersistence");
  if (!persistence || typeof persistence.stat !== "function" || typeof persistence.open !== "function") {
    throw new ServiceUnavailableError("sessionPersistence 服务不可用");
  }
  if (!protectionServices(ctx).trusted) throw new ServiceUnavailableError("sessions/agents 服务不可用，无法证明非 live");
  const archivedIdsRaw = registry.archivedSessionIds;
  if (!Array.isArray(archivedIdsRaw)) throw new ServiceUnavailableError("archivedSessionIds 不可用");
  const workspaces = registry.list() ?? [];
  const archivedIds = [...new Set(archivedIdsRaw.filter((id: unknown): id is string => typeof id === "string"))].sort();
  const candidates: ScanCandidate[] = [];
  const skipped: SkippedSession[] = [];
  let upToDate = 0;
  for (const sessionId of archivedIds) {
    // 每个会话之间让出事件循环：自动周期/手动扫描跑长任务时，轻量的 status 请求仍能及时得到处理。
    await yieldToEventLoop();
    const result = await inspectSession(ctx, sessionId, {
      state: deps.state,
      now,
      timeZone,
      workspaces,
      archivedIds,
      llmAvailable: llm.available,
    });
    if (!result.ok) {
      skipped.push({ sessionId, ...(result.projectKey ? { projectKey: result.projectKey } : {}), reason: result.reason, ...(result.detail ? { detail: result.detail } : {}) });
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
      level: classification.level as 1 | 2 | 3 | 4 | 5,
      action: classification.action,
      reason: classification.reason,
      blocked: classification.blocked,
      fallback: classification.fallback,
      beforeBytes: session.currentFileBytes,
    });
  }
  candidates.sort((left, right) => (left.sessionId < right.sessionId ? -1 : left.sessionId > right.sessionId ? 1 : 0));
  skipped.sort((left, right) => (left.sessionId < right.sessionId ? -1 : left.sessionId > right.sessionId ? 1 : 0));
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
      upToDate,
    },
  };
}

// ---------------------------------------------------------------------------
// status 聚合（§8.5）
// ---------------------------------------------------------------------------

interface HashCacheEntry {
  readonly size: number;
  readonly mtimeMs: number;
  readonly hash: string;
}

const hashCache = new Map<string, HashCacheEntry>();

interface LogTitleCacheEntry {
  readonly size: number;
  readonly mtimeMs: number;
  readonly title: string;
}

const logTitleCache = new Map<string, LogTitleCacheEntry>();

/** 冷会话标题兜底：投影缓存缺失时只读一次日志，按文件大小与 mtime 缓存。 */
async function titleFromSessionLog(logPath: string): Promise<string | undefined> {
  try {
    const info = await lstat(logPath);
    const cached = logTitleCache.get(logPath);
    if (cached !== undefined && cached.size === info.size && cached.mtimeMs === info.mtimeMs) return cached.title;
    const decoded = decodeSessionLog(await readFile(logPath));
    const title = deriveTitleFromEvents(decoded.events);
    logTitleCache.set(logPath, { size: info.size, mtimeMs: info.mtimeMs, title });
    return title;
  } catch {
    return undefined;
  }
}

async function currentPlainHashOfPath(logPath: string): Promise<string | null> {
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

function pctOf(saved: number, original: number): number {
  if (!(original > 0)) return 0;
  return Math.round((saved / original) * 1000) / 10;
}

function emptyRecordBytes(statBytes: number): { originalFile: number; originalPlain: number; currentFile: number; currentPlain: number; savedFile: number; savedPlain: number } {
  return { originalFile: statBytes, originalPlain: 0, currentFile: statBytes, currentPlain: 0, savedFile: 0, savedPlain: 0 };
}

export interface RowBuildContext {
  readonly ctx: any;
  readonly state: { records: Record<string, CompressionRecord> };
  readonly workspaces: readonly WorkspaceLike[];
}

export interface RowInfo {
  readonly row: SessionRow;
  readonly validRecord: CompressionRecord | null;
  readonly statBytes: number;
  readonly losslessSaved: number;
  readonly digestSaved: number;
  readonly bucketLevel: Level;
  readonly projectTitleValue: string;
  readonly workspaceId?: string;
  readonly cwd?: string;
  readonly logPath?: string;
}

export interface RowInfoOptions {
  /**
   * false = status 快路径：不读日志校验 currentHash；改用记录里的当前文件字节数与 stat 大小做廉价一致性检查。
   * 省略/true 时保持完整哈希校验（会话明细、扫描/运行路径）。
   */
  readonly verifyRecordHash?: boolean;
  /** false = status 快路径：投影缓存缺失时不读/解压日志推导标题，直接显示「未命名会话」。 */
  readonly readLogTitle?: boolean;
}

export async function buildRowInfo(context: RowBuildContext, sessionId: string, options: RowInfoOptions = {}): Promise<RowInfo> {
  const verifyRecordHash = options.verifyRecordHash !== false;
  const readLogTitle = options.readLogTitle !== false;
  const persistence = service(context.ctx, "sessionPersistence");
  let stat: SessionPersistenceSnapshotLike | undefined;
  try {
    stat = typeof persistence?.stat === "function" ? await persistence.stat(sessionId) : undefined;
  } catch {
    stat = undefined;
  }
  const statBytes = typeof stat?.sizeBytes === "number" && Number.isFinite(stat.sizeBytes) ? stat.sizeBytes : 0;
  const logPath = typeof stat?.location?.path === "string" ? stat.location.path : undefined;
  const header = snapshotHeader(stat ?? ({} as SessionPersistenceSnapshotLike));
  const record = context.state.records[sessionId] ?? null;
  let validRecord: CompressionRecord | null = null;
  if (record && stat?.location && typeof stat.location.path === "string") {
    if (verifyRecordHash) {
      const hash = await currentPlainHashOfPath(stat.location.path);
      if (hash !== null && hash === record.currentHash) validRecord = record;
    } else {
      // 状态页不读日志：记录写入时的当前文件字节数与 stat 大小一致就信任该记录；
      // 真正的内容变化仍由 scan / run 前的哈希校验发现。
      const statSizeKnown = typeof stat.sizeBytes === "number" && Number.isFinite(stat.sizeBytes);
      const recordedCurrentFile = typeof record.bytes?.currentFile === "number" ? record.bytes.currentFile : null;
      if (!statSizeKnown || (recordedCurrentFile !== null && recordedCurrentFile === statBytes)) validRecord = record;
    }
  }
  const cwd = typeof header.cwd === "string" && header.cwd.length > 0 ? header.cwd : undefined;
  const uniqueWorkspace = resolveUniqueWorkspaceId(context.workspaces, sessionId);
  const projectKeyValue = validRecord?.project.key ?? projectKey(uniqueWorkspace, cwd) ?? "未分组";
  const workspaceId = validRecord?.project.workspaceId ?? uniqueWorkspace;
  const titleValue = validRecord?.project.title ?? projectTitle({ key: projectKeyValue, workspaceId, cwd }, context.workspaces);
  const lastPromptMetadata = validRecord ? undefined : undefined;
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
      // 首段没有 digestHash 表示 L1 无损重封装（含无模型降级）；有 digestHash 表示 AI 摘要。
      const firstIsLossless = chain[0]!.digestHash === null;
      losslessSaved = firstIsLossless ? Math.max(0, validRecord.bytes.originalFile - chain[0]!.fileBytes) : 0;
      digestSaved = Math.max(0, (firstIsLossless ? chain[0]!.fileBytes : validRecord.bytes.originalFile) - validRecord.bytes.currentFile);
    }
    const row: SessionRow = {
      sessionId,
      title: validRecord.title,
      projectKey: projectKeyValue,
      ...(workspaceId !== undefined ? { workspaceId } : {}),
      ...(cwd !== undefined ? { cwd } : {}),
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
      ...(validRecord.model ? { model: validRecord.model } : {}),
      ...(validRecord.error ? { error: validRecord.error } : {}),
      orphan: validRecord.orphan,
      fallback: validRecord.fallback ?? null,
      backupAvailable,
      generatorVersion: validRecord.generatorVersion ?? null,
      inputMeta: validRecord.inputMeta ?? null,
      usage: validRecord.usage ?? null,
    };
    return {
      row,
      validRecord,
      statBytes,
      losslessSaved,
      digestSaved,
      bucketLevel: validRecord.level,
      projectTitleValue: titleValue,
      ...(workspaceId !== undefined ? { workspaceId } : {}),
      ...(cwd !== undefined ? { cwd } : {}),
      ...(logPath !== undefined ? { logPath } : {}),
    };
  }
  const storedTitle = record?.title && record.title.length > 0 ? record.title : undefined;
  const rowTitle = storedTitle
    ?? readSessionTitle(context.ctx, header)
    ?? (readLogTitle && logPath !== undefined ? await titleFromSessionLog(logPath) : undefined);
  const row: SessionRow = {
    sessionId,
    title: rowTitle ?? "未命名会话",
    projectKey: projectKeyValue,
    ...(workspaceId !== undefined ? { workspaceId } : {}),
    ...(cwd !== undefined ? { cwd } : {}),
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
    orphan: record?.orphan ?? false,
  };
  return { row, validRecord: null, statBytes, losslessSaved: 0, digestSaved: 0, bucketLevel: 0, projectTitleValue: titleValue, ...(workspaceId !== undefined ? { workspaceId } : {}), ...(cwd !== undefined ? { cwd } : {}), ...(logPath !== undefined ? { logPath } : {}) };
}

async function scanBackupDirectory(dshHome?: string | null): Promise<{ bytes: number; files: number }> {
  const resolvedHome = (() => {
    const env = typeof process.env.DSH_HOME === "string" ? process.env.DSH_HOME.trim() : "";
    if (env.length > 0) return path.resolve(env);
    return dshHome ?? null;
  })();
  if (!resolvedHome) return { bytes: 0, files: 0 };
  const root = path.join(resolvedHome, BACKUP_DIRNAME, BACKUPS_DIRNAME);
  let files = 0;
  let bytes = 0;
  const walk = async (directory: string): Promise<void> => {
    let entries: any[];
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
          // ignore
        }
      }
    }
  };
  await walk(root);
  return { bytes, files };
}

export interface StatusDeps {
  readonly state: {
    records: Record<string, CompressionRecord>;
    job?: any;
    pendingRewrite?: any;
    lastSweepAt?: number | null;
    lastSweepSummary?: any;
  };
  readonly now?: number;
  readonly config?: any;
  readonly warnings?: readonly string[];
}

export async function buildStatus(ctx: any, deps: StatusDeps): Promise<StatusResponse> {
  const now = deps.now ?? Date.now();
  const timeZone = resolveTimeZone();
  const settings = readSettings(ctx, deps.config);
  // 状态页不等待模型路由探测：有缓存用缓存，没有就先用配置态，后台探测结果供后续轮询使用。
  const llm: LlmStatus = peekLlmStatus(ctx);
  const registry: WorkspaceRegistryLike | undefined = service(ctx, "workspaceRegistry");
  const persistence = service(ctx, "sessionPersistence");
  if (!registry || typeof registry.list !== "function") throw new ServiceUnavailableError("workspaceRegistry 服务不可用");
  if (!persistence || typeof persistence.stat !== "function") throw new ServiceUnavailableError("sessionPersistence 服务不可用");
  const archivedIdsRaw = registry.archivedSessionIds;
  if (!Array.isArray(archivedIdsRaw)) throw new ServiceUnavailableError("archivedSessionIds 不可用");
  const workspaces = registry.list() ?? [];
  const archivedIds = [...new Set(archivedIdsRaw.filter((id: unknown): id is string => typeof id === "string"))].sort();
  const rows: SessionRow[] = [];
  const rowInfos: RowInfo[] = [];
  for (const sessionId of archivedIds) {
    // 状态页快路径：不做全量日志哈希、不为标题解码日志；也不阻塞在模型路由探测上。
    const info = await buildRowInfo({ ctx, state: deps.state, workspaces }, sessionId, {
      verifyRecordHash: false,
      readLogTitle: false,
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
  // DSH_HOME 未设时，用排序后首个可用 archived 会话日志路径推导回退 home（§8.5/F-06）。
  let fallbackDshHome: string | null = null;
  const envHome = typeof process.env.DSH_HOME === "string" ? process.env.DSH_HOME.trim() : "";
  if (envHome.length === 0) {
    const sortedInfos = [...rowInfos].sort((left, right) => (left.row.sessionId < right.row.sessionId ? -1 : left.row.sessionId > right.row.sessionId ? 1 : 0));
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

  interface ProjectAcc {
    projectKey: string;
    title: string;
    workspaceId?: string;
    cwd?: string;
    rows: RowInfo[];
  }
  const projectMap = new Map<string, ProjectAcc>();
  for (const info of rowInfos) {
    const key = info.row.projectKey;
    let acc = projectMap.get(key);
    if (!acc) {
      acc = {
        projectKey: key,
        title: info.projectTitleValue,
        ...(info.workspaceId !== undefined ? { workspaceId: info.workspaceId } : {}),
        ...(info.cwd !== undefined ? { cwd: info.cwd } : {}),
        rows: [],
      };
      projectMap.set(key, acc);
    } else {
      // 优先当前 workspace 标题，其次 record title，最后 cwd 规则
      const workspace = info.workspaceId !== undefined ? workspaces.find((candidate) => candidate?.id === info.workspaceId) : undefined;
      if (workspace && typeof workspace.title === "string" && workspace.title.trim() !== "") acc.title = workspace.title.trim();
      else if (!acc.title && info.projectTitleValue) acc.title = info.projectTitleValue;
    }
    acc.rows.push(info);
  }
  const totalsOf = (infos: readonly RowInfo[]): ProjectTotals => {
    let original = 0;
    let current = 0;
    for (const info of infos) {
      original += info.row.originalFileBytes;
      current += info.statBytes;
    }
    const saved = Math.max(0, original - current);
    return { sessions: infos.length, originalFileBytes: original, currentFileBytes: current, savedFileBytes: saved, savedPct: pctOf(saved, original) };
  };
  const projects: ProjectSummary[] = [...projectMap.values()]
    .sort((left, right) => (left.projectKey < right.projectKey ? -1 : left.projectKey > right.projectKey ? 1 : 0))
    .map((project) => {
      const bucketsMap = new Map<string, { bucketKey: string | null; level: Level; infos: RowInfo[]; lastProcessedAt: number | null }>();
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
      const buckets: BucketSummary[] = [...bucketsMap.values()]
        .sort((left, right) => {
          if (left.level !== right.level) return left.level - right.level;
          const a = left.bucketKey ?? "";
          const b = right.bucketKey ?? "";
          return a < b ? -1 : a > b ? 1 : 0;
        })
        .map((bucket) => ({
          ...totalsOf(bucket.infos),
          bucketKey: bucket.bucketKey,
          level: bucket.level,
          lastProcessedAt: bucket.lastProcessedAt,
        }));
      const workspace = project.workspaceId !== undefined ? workspaces.find((candidate) => candidate?.id === project.workspaceId) : undefined;
      let title = project.title;
      if (workspace && typeof workspace.title === "string" && workspace.title.trim() !== "") title = workspace.title.trim();
      else if (!title) title = projectTitle({ key: project.projectKey, workspaceId: project.workspaceId, cwd: project.cwd }, workspaces);
      return {
        projectKey: project.projectKey,
        title: title || "未命名项目",
        ...(project.workspaceId !== undefined ? { workspaceId: project.workspaceId } : {}),
        ...(project.cwd !== undefined ? { cwd: project.cwd } : {}),
        totals: totalsOf(project.rows),
        buckets,
      };
    });

  const warnings = [...(deps.warnings ?? [])];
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
      backupFiles: backups.files,
    },
    projects,
    sessions: rows,
    job: deps.state.job ?? null,
    lastSweepAt: deps.state.lastSweepAt ?? null,
    lastSweep: deps.state.lastSweepSummary ?? null,
    warnings,
  };
}

export async function buildSessionDetail(ctx: any, deps: { state: { records: Record<string, CompressionRecord> }; config?: any }, sessionId: string): Promise<SessionDetail | null> {
  const registry: WorkspaceRegistryLike | undefined = service(ctx, "workspaceRegistry");
  const workspaces = typeof registry?.list === "function" ? registry.list() ?? [] : [];
  const archivedIds = Array.isArray(registry?.archivedSessionIds) ? registry.archivedSessionIds : [];
  const inArchived = archivedIds.includes(sessionId);
  const stateRecord = deps.state.records[sessionId] ?? null;
  if (!inArchived && !stateRecord) return null;
  const persistence = service(ctx, "sessionPersistence");
  const info = await buildRowInfo({ ctx, state: deps.state, workspaces }, sessionId);
  const record = info.validRecord ?? stateRecord;
  if (!record) {
    const stat = typeof persistence?.stat === "function" ? await persistence.stat(sessionId).catch(() => undefined) : undefined;
    const statBytes = typeof stat?.sizeBytes === "number" ? stat.sizeBytes : 0;
    const header = snapshotHeader(stat ?? ({} as SessionPersistenceSnapshotLike));
    return {
      ...info.row,
      digest: null,
      chain: [],
      lastAttempt: null,
      bytes: emptyRecordBytes(statBytes),
      header: headerSnapshotOf(header),
      activityAt: null,
    };
  }
  const digest: Digest | null = record.digest;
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
    activityAt: record.activityAt,
  };
}

export function __resetHashCacheForTests(): void {
  hashCache.clear();
}

export { SESSION_LOG_BASENAME };

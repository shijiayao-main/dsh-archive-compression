// 共享契约：DTO、字面量与类型唯一来源（browser-safe；Host 与 Web Client 都打包本文件）。
// LLM 类型增强：插件自有 purpose 与消息 source kind（DSH 0.4.0-rc.1 的声明合并点）。
import type {} from "@deepseek-ai/dsh-llm/types";

declare module "@deepseek-ai/dsh-llm/types" {
  interface LlmRequestPurposeMap { "archive-compression": true }
  interface MessageSourceMap { "plugin:archive-compression": { kind: "plugin:archive-compression" } }
}

// ---------------------------------------------------------------------------
// 冻结字面量
// ---------------------------------------------------------------------------

export const PACKAGE_NAME = "dsh-archive-compression";
export const PLUGIN_ID = "archive-compression";
export const STATE_DOMAIN_NAME = "archive_compression_v1";
export const STATE_SCHEMA_VERSION = 1;

export const AUTO_ARCHIVE_DAYS_OPTIONS = [0, 3, 5, 7, 15, 30] as const;
export type AutoArchiveDays = (typeof AUTO_ARCHIVE_DAYS_OPTIONS)[number];
export const BACKUP_MODES = ["none", "keep"] as const;
export type BackupMode = (typeof BACKUP_MODES)[number];

export const API_PREFIX = "/api/archive-compression";
export const API_PATHS = {
  status: `${API_PREFIX}/status`,
  scan: `${API_PREFIX}/scan`,
  run: `${API_PREFIX}/run`,
  session: `${API_PREFIX}/session`,
  sweep: `${API_PREFIX}/sweep`,
  restore: `${API_PREFIX}/restore`,
} as const;

export const DAY_MS = 86_400_000;
export const AI_TIMEOUT_MS = 120_000;
export const STARTUP_DELAY_MS = 60_000;
export const SWEEP_INTERVAL_MS = 3_600_000;
export const COOLDOWN_MS = 86_400_000;
export const MAX_ARCHIVE_PER_SWEEP = 50;
export const MAX_BATCH = 200;
export const MAX_AUTO_BATCH = 25;
export const CHUNK_CHARS = 12_000;
export const MAX_CHUNKS = 8;
export const TOTAL_INPUT_CHARS = 96_000;
export const MAP_MAX_TOKENS = 4096;
export const MAX_DIGEST_ITEM_CHARS = 180;
export const DIGEST_GENERATOR_VERSION = "2";

export const SESSION_LOG_BASENAME = "session.v4.jsonl.zstd";
export const SESSIONS_DIRNAME = "sessions";
export const BACKUP_DIRNAME = "archive-compression";
export const BACKUPS_DIRNAME = "backups";
export const PLUGIN_RECORD_TYPE = "plugin:archive-compression/digest";
export const PLUGIN_RECORD_TYPE_PATTERN = /^plugin:[a-z0-9][a-z0-9._-]*(?:\/[a-z0-9][a-z0-9._-]*)*$/u;
export const SAFE_SESSION_ID_PATTERN = /^(?!\.{1,2}$)[A-Za-z0-9._:-]+$/u;

export const DEFAULT_SETTINGS: SettingsView = {
  autoArchiveDays: 0,
  compressionEnabled: true,
  autoCompress: false,
  backupMode: "none",
};

// ---------------------------------------------------------------------------
// 基础类型
// ---------------------------------------------------------------------------

export type Level = 0 | 1 | 2 | 3 | 4 | 5;
export type Granularity = "none" | "day" | "week" | "month" | "quarter" | "year";
export type Action = "lossless" | "digest" | "record";
export type RunReason = "initial" | "rebucket" | "orphan" | "new_content" | "retry" | "force";

export type AiFailureCode =
  | "NO_LLM_SERVICE"
  | "NO_MODEL_ROUTE"
  | "AUTH"
  | "RATE_LIMIT"
  | "TIMEOUT"
  | "CONTEXT_LIMIT"
  | "TRUNCATED"
  | "EMPTY_RESPONSE"
  | "INVALID_OUTPUT"
  | "NETWORK"
  | "ABORTED";

export type InternalErrorCode =
  | "WRITE_FAILED"
  | "VALIDATION_FAILED"
  | "BACKUP_FAILED"
  | "RECOVERY_REQUIRED"
  | "LOCKED"
  | "UNARCHIVED"
  | "INTERRUPTED"
  | "NO_GAIN"
  | "UP_TO_DATE"
  | "BAD_REQUEST"
  | "CONFIRM_REQUIRED"
  | "INVALID_SESSION_IDS"
  | "PLAN_REQUIRED"
  | "PLAN_CHANGED"
  | "NO_BACKUP"
  | "RESTORE_FAILED"
  | "DISABLED"
  | "JOB_RUNNING"
  | "NOT_FOUND"
  | "INTERNAL";

export const WARNING_CODES = {
  stateDomainOpenFailed: "STATE_DOMAIN_OPEN_FAILED",
  protectionUntrusted: "PROTECTION_UNTRUSTED",
  favoritesUnavailable: "FAVORITES_UNAVAILABLE",
  recoveryRequired: "RECOVERY_REQUIRED",
  projectionCacheInvalidateFailed: "PROJECTION_CACHE_INVALIDATE_FAILED",
  projectionCacheRebuildFailed: "PROJECTION_CACHE_REBUILD_FAILED",
  projectionCacheUnavailable: "PROJECTION_CACHE_UNAVAILABLE",
  rollbackCleanupFailed: "ROLLBACK_CLEANUP_FAILED",
  validationFailed: "VALIDATION_FAILED",
} as const;

export type AutoArchiveSkipReason =
  | "ARCHIVED" | "PINNED" | "FAVORITE" | "OPEN" | "COOLDOWN" | "NO_OWNER" | "MULTIPLE_OWNERS"
  | "FORMAT" | "SEEDED" | "ORIGIN" | "DELEGATION" | "AUTOMATION_OR_IM" | "NO_METADATA" | "BLANK"
  | "RECENT" | "ACTIVE" | "UNKNOWN";

// ---------------------------------------------------------------------------
// DTO（§2.3）
// ---------------------------------------------------------------------------

export interface RunRequest {
  readonly confirm: true;
  readonly sessionIds: readonly string[];
  /** 扫描确认时的计划；服务端执行时会重新校验，计划变化则拒绝并要求重新确认。 */
  readonly plan?: readonly RunPlanEntry[];
  /** 显式强制重新生成 AI 摘要（仅手动单次操作，不计入自动压缩）。 */
  readonly force?: boolean;
}
export interface RunPlanEntry { readonly sessionId: string; readonly bucketKey: string; readonly level: Level; readonly action: Action }
export interface RunResponse { readonly ok: true; readonly job: RunJob }
export interface RunJob {
  readonly id: string;
  readonly trigger: "manual" | "auto";
  readonly state: "running" | "completed" | "failed";
  readonly startedAt: number;
  readonly finishedAt: number | null;
  readonly items: readonly RunJobItem[];
  readonly totals: { readonly total: number; readonly completed: number; readonly failed: number; readonly skipped: number };
  readonly force?: boolean;
}
export interface RunJobItem {
  readonly sessionId: string;
  readonly projectKey: string;
  readonly bucketKey: string | null;
  readonly level: Level;
  readonly action: "lossless" | "digest" | "record";
  readonly state: "pending" | "running" | "completed" | "failed" | "skipped";
  readonly error?: { readonly code: string; readonly message: string };
  readonly beforeBytes?: number;
  readonly afterBytes?: number;
}
export interface ScanResponse {
  readonly ok: true;
  readonly generatedAt: number;
  readonly timeZone: string;
  readonly disabled: boolean;
  readonly disabledReason: "RUNTIME_UNSUPPORTED" | "COMPRESSION_DISABLED" | null;
  readonly settings: SettingsView;
  readonly llm: LlmStatus;
  readonly candidates: readonly ScanCandidate[];
  readonly skipped: readonly SkippedSession[];
  readonly totals: { readonly candidates: number; readonly lossless: number; readonly digest: number; readonly record: number; readonly skipped: number; readonly upToDate: number };
}
export interface ScanCandidate {
  readonly sessionId: string;
  readonly title: string;
  readonly projectKey: string;
  readonly activityAt: number;
  readonly ageDays: number;
  readonly bucketKey: string;
  readonly level: 1 | 2 | 3 | 4 | 5;
  readonly action: "lossless" | "digest" | "record";
  readonly reason: RunReason;
  readonly blocked: "NO_MODEL" | null;
  readonly fallback?: "NO_MODEL" | null;
  readonly beforeBytes?: number;
}
export interface SkippedSession {
  readonly sessionId: string;
  readonly projectKey?: string;
  readonly reason: SkipReason;
  readonly detail?: string;
}
export type SkipReason =
  | "LIVE" | "MISSING_LOG" | "FORMAT_UNSUPPORTED" | "VERSION_UNSUPPORTED" | "SEEDED"
  | "ORIGIN_UNSUPPORTED" | "DELEGATION_UNSUPPORTED" | "RECOVERY_REQUIRED" | "NO_METADATA"
  | "BLANK" | "NO_PROJECT" | "EMPTY_CONTENT" | "TOO_RECENT" | "UP_TO_DATE";
export interface SettingsView {
  readonly autoArchiveDays: 0 | 3 | 5 | 7 | 15 | 30;
  readonly compressionEnabled: boolean;
  readonly autoCompress: boolean;
  readonly backupMode: "none" | "keep";
}
export interface LlmStatus {
  readonly available: boolean;
  readonly provider?: string;
  readonly model?: string;
  readonly reason?: "NO_LLM_SERVICE" | "NO_MODEL_ROUTE";
  /** resolveModelInfo 已验证路由存在；不等于凭证/调用已验证。 */
  readonly routeResolved?: boolean;
  /** 插件不主动试调用；实际调用在压缩时验证。 */
  readonly callVerified?: boolean;
  readonly routeError?: string;
}
export interface StatusResponse {
  readonly ok: true;
  readonly generatedAt: number;
  readonly timeZone: string;
  readonly settings: SettingsView;
  readonly llm: LlmStatus;
  readonly runtime: { readonly node: string; readonly zstd: boolean };
  readonly totals: {
    readonly archivedSessions: number;
    readonly originalFileBytes: number;
    readonly currentFileBytes: number;
    readonly savedFileBytes: number;
    readonly savedPct: number;
    readonly losslessSavedBytes: number;
    readonly digestSavedBytes: number;
    readonly backupBytes: number;
    readonly backupFiles: number;
  };
  readonly projects: readonly ProjectSummary[];
  readonly sessions: readonly SessionRow[];
  readonly job: RunJob | null;
  readonly lastSweepAt: number | null;
  readonly lastSweep: SweepSummary | null;
  readonly warnings: readonly string[];
}
export interface SweepSummary {
  readonly at: number;
  readonly archived: number;
  readonly skipped: number;
  readonly aborted: string | null;
  readonly source: "auto" | "manual";
  readonly skippedByReason: Record<string, number>;
}
export interface ProjectSummary {
  readonly projectKey: string;
  readonly title: string;
  readonly workspaceId?: string;
  readonly cwd?: string;
  readonly totals: ProjectTotals;
  readonly buckets: readonly BucketSummary[];
}
export interface ProjectTotals { readonly sessions: number; readonly originalFileBytes: number; readonly currentFileBytes: number; readonly savedFileBytes: number; readonly savedPct: number }
export interface BucketSummary extends ProjectTotals { readonly bucketKey: string | null; readonly level: Level; readonly lastProcessedAt: number | null }
export interface SessionRow {
  readonly sessionId: string;
  readonly title: string;
  readonly projectKey: string;
  readonly workspaceId?: string;
  readonly cwd?: string;
  readonly bucketKey: string | null;
  readonly level: Level;
  readonly mode: "original" | "lossless" | "digest";
  readonly state: "unprocessed" | "completed" | "failed" | "skipped";
  readonly skipReason: "NO_GAIN" | null;
  readonly originalFileBytes: number;
  readonly currentFileBytes: number;
  readonly savedFileBytes: number;
  readonly savedPct: number;
  readonly lastProcessedAt: number | null;
  readonly model?: { readonly provider: string; readonly model: string; readonly effort?: string };
  readonly error?: { readonly code: string; readonly message: string; readonly at: number };
  readonly orphan: boolean;
  readonly fallback?: "NO_MODEL" | null;
  readonly backupAvailable?: boolean;
  readonly generatorVersion?: string | null;
  readonly inputMeta?: ExtractedInputMeta | null;
  /** 最近一次 AI 生成尝试中已回报的 token 用量（含失败/截断的部分用量）；未调用或上游未回报时为 null。 */
  readonly usage?: AiUsage | null;
}
export interface SessionDetail extends SessionRow {
  readonly digest: Digest | null;
  readonly chain: readonly ChainEntry[];
  readonly lastAttempt: AttemptSummary | null;
  readonly bytes: RecordBytes;
  readonly header: RecordHeaderSnapshot;
  readonly activityAt: number | null;
}
export interface Digest { readonly title: string; readonly summary: string; readonly facts: readonly string[]; readonly decisions: readonly string[]; readonly files: readonly string[]; readonly preferences: readonly string[]; readonly openItems: readonly string[] }
export interface ChainEntry { readonly level: Level; readonly bucketKey: string; readonly digestHash: string | null; readonly inputHash: string; readonly fileBytes: number; readonly plainBytes: number; readonly at: number; readonly reason: RunReason; readonly model: ModelRef | null }
export interface ModelRef { readonly provider: string; readonly model: string; readonly effort?: string }
export interface AttemptSummary { readonly bucketKey: string; readonly level: Level; readonly action: "lossless" | "digest" | "record"; readonly outcome: "completed" | "failed" | "skipped"; readonly code: string | null; readonly at: number }
export interface RecordHeaderSnapshot { readonly createdAt: number; readonly isSeeded: boolean; readonly origin?: string; readonly delegationDepth: number; readonly agentPreset?: string }
export interface RecordBytes { readonly originalFile: number; readonly originalPlain: number; readonly currentFile: number; readonly currentPlain: number; readonly savedFile: number; readonly savedPlain: number }
export interface ExtractedInputMeta {
  readonly source: "log" | "previous_digest";
  readonly extractedChars: number;
  readonly sentChars: number;
  readonly truncated: boolean;
  readonly chunks: number;
}

/**
 * 一次生成（可包含多次 map/reduce 调用）的 token 用量汇总。
 * inputTokens 是未命中缓存的输入；提示词总量 = inputTokens + cacheReadTokens + cacheWriteTokens。
 * outputTokens 是模型生成总量（含 reasoningTokens）。totalTokens 优先采用上游返回值，否则由四项相加得到。
 */
export interface AiUsage {
  readonly calls: number;
  readonly inputTokens: number;
  readonly cacheReadTokens: number;
  readonly cacheWriteTokens: number;
  readonly outputTokens: number;
  readonly reasoningTokens: number;
  readonly totalTokens: number;
}

// ---------------------------------------------------------------------------
// 持久状态（§4.2 / §6.3）
// ---------------------------------------------------------------------------

export interface CompressionRecord {
  schema: 1;
  sessionId: string;
  project: { key: string; workspaceId?: string; cwd?: string; title: string };
  header: RecordHeaderSnapshot;
  title: string;
  activityAt: number;
  originalHash: string;
  currentHash: string;
  bucketKey: string | null;
  level: Level;
  mode: "original" | "lossless" | "digest";
  digest: Digest | null;
  digestHash: string | null;
  chain: ChainEntry[];
  state: "completed" | "failed" | "skipped";
  skipReason: "NO_GAIN" | null;
  error: { code: string; message: string; at: number } | null;
  bytes: RecordBytes;
  model: ModelRef | null;
  orphan: boolean;
  orphanAt: number | null;
  lastAttempt: AttemptSummary | null;
  createdAt: number;
  updatedAt: number;
  /** 旧状态缺少时按 null 读入；新摘要记录写入当前生成器版本。 */
  generatorVersion?: string | null;
  fallback?: "NO_MODEL" | null;
  inputMeta?: ExtractedInputMeta | null;
  usage?: AiUsage | null;
  /** 最早的保留备份（若开启 keep）；用于恢复。 */
  backupPath?: string | null;
  backupFileBytes?: number | null;
  backupPlainHash?: string | null;
}

export interface PendingRewrite {
  sessionId: string;
  targetPath: string;
  stagePath: string;
  rollbackPath: string;
  corruptPath: string | null;
  backupPath: string | null;
  originalFileBytes: number;
  originalPlainBytes: number;
  originalPlainHash: string;
  targetPlainHash: string;
  targetFileBytes: number;
  targetPlainBytes: number;
  newRecord: CompressionRecord;
  startedAt: number;
}

export interface PendingRestore {
  sessionId: string;
  targetPath: string;
  stagePath: string;
  rollbackPath: string;
  backupPath: string;
  backupFileBytes: number;
  backupPlainHash: string;
  startedAt: number;
}

export interface PluginState {
  schemaVersion: 1;
  records: Record<string, CompressionRecord>;
  cooldowns: Record<string, number>;
  job: RunJob | null;
  pendingRewrite: PendingRewrite | null;
  pendingRestore?: PendingRestore | null;
  lastSweepAt: number | null;
  lastAutoArchiveAt: number | null;
  lastSweepSummary?: SweepSummary | null;
}

export const INITIAL_STATE: PluginState = {
  schemaVersion: 1,
  records: {},
  cooldowns: {},
  job: null,
  pendingRewrite: null,
  pendingRestore: null,
  lastSweepAt: null,
  lastAutoArchiveAt: null,
  lastSweepSummary: null,
};

// ---------------------------------------------------------------------------
// 插件记录（§6.2 seq2）
// ---------------------------------------------------------------------------

export interface PluginRecordData {
  schema: 1;
  sessionId: string;
  originalHash: string;
  inputHash: string;
  projectKey: string;
  bucketKey: string;
  level: Level;
  digestHash: string;
  title: string;
  digest: Digest;
  chain: readonly ChainEntry[];
  bytes: { originalFile: number; originalPlain: number };
  activityAt: number;
  model: ModelRef | null;
  processedAt: number;
  generatorVersion?: string | null;
  inputMeta?: ExtractedInputMeta | null;
  usage?: AiUsage | null;
}

// ---------------------------------------------------------------------------
// 主机侧服务的最小结构化类型（用于 ctx.get 的鸭子类型，避免运行时 import DSH 包）
// ---------------------------------------------------------------------------

export interface WorkspaceLike {
  readonly id: string;
  readonly title?: string;
  readonly cwd?: string;
  readonly sessionIds?: readonly string[];
}

export interface WorkspaceRegistryLike {
  list(): readonly WorkspaceLike[];
  readonly archivedSessionIds: readonly string[];
  readonly pinnedSessionIds?: readonly string[];
  archiveSession?(sessionId: string, options?: unknown): Promise<void>;
  unarchiveSession?(sessionId: string): Promise<void>;
  favoriteSessionsReadOnly?(): Promise<{ favoriteSessionIds: string[] }> | { favoriteSessionIds: string[] };
}

export interface SessionPersistenceSnapshotLike {
  readonly header: SessionHeaderLike;
  readonly formatStatus?: string;
  readonly location?: { readonly kind: string; readonly path: string };
  readonly sizeBytes?: number;
}

export interface SessionHeaderLike {
  readonly id: string;
  readonly version: number;
  readonly createdAt: number;
  readonly cwd?: string;
  readonly isSeeded?: boolean;
  readonly origin?: string;
  readonly delegationDepth?: number;
  readonly agentPreset?: string;
}

export interface SessionEventLike {
  readonly type: string;
  readonly seq: number;
  readonly time?: number;
  readonly ignorable?: boolean;
  readonly data?: any;
}

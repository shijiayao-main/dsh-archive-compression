// 持久状态：storageDomain global 单文档 `archive_compression_v1`（P32）。
import { defineDomain, type DomainGlobalSpec } from "@deepseek-ai/dsh-storage-domain";
import {
  INITIAL_STATE,
  STATE_DOMAIN_NAME,
  type AttemptSummary,
  type ChainEntry,
  type CompressionRecord,
  type Digest,
  type ExtractedInputMeta,
  type ModelRef,
  type PendingRestore,
  type PendingRewrite,
  type PluginState,
  type RecordBytes,
  type RecordHeaderSnapshot,
  type RunJob,
  type RunJobItem,
  type SweepSummary,
} from "./contracts.js";
import { parseStoredUsage } from "./usage.js";

export { INITIAL_STATE };
export type { CompressionRecord, PendingRestore, PendingRewrite, PluginState };

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function bad(message: string): never {
  throw new TypeError(`归档压缩状态损坏：${message}`);
}

function requireString(value: unknown, name: string): string {
  if (typeof value !== "string") bad(`${name} 必须为字符串`);
  return value;
}

function requireFinite(value: unknown, name: string): number {
  if (typeof value !== "number" || !Number.isFinite(value)) bad(`${name} 必须为有限数字`);
  return value;
}

function requireNullableFinite(value: unknown, name: string): number | null {
  if (value === null) return null;
  return requireFinite(value, name);
}

function requireStringArray(value: unknown, name: string): string[] {
  if (!Array.isArray(value) || value.some((item) => typeof item !== "string")) bad(`${name} 必须为字符串数组`);
  return [...value];
}

function parseLevel(value: unknown, name: string): 0 | 1 | 2 | 3 | 4 | 5 {
  if (value !== 0 && value !== 1 && value !== 2 && value !== 3 && value !== 4 && value !== 5) bad(`${name} 级别非法`);
  return value;
}

function parseModelRef(value: unknown, name: string): ModelRef | null {
  if (value === null || value === undefined) return null;
  if (!isRecord(value)) bad(`${name} 模型引用无效`);
  const provider = requireString(value.provider, `${name}.provider`);
  const model = requireString(value.model, `${name}.model`);
  const result: { provider: string; model: string; effort?: string } = { provider, model };
  if (value.effort !== undefined) result.effort = requireString(value.effort, `${name}.effort`);
  return result;
}

function parseDigest(value: unknown, name: string): Digest {
  if (!isRecord(value)) bad(`${name} 摘要无效`);
  return {
    title: requireString(value.title, `${name}.title`),
    summary: requireString(value.summary, `${name}.summary`),
    facts: requireStringArray(value.facts, `${name}.facts`),
    decisions: requireStringArray(value.decisions, `${name}.decisions`),
    files: requireStringArray(value.files, `${name}.files`),
    preferences: requireStringArray(value.preferences, `${name}.preferences`),
    openItems: requireStringArray(value.openItems, `${name}.openItems`),
  };
}

function parseAttempt(value: unknown, name: string): AttemptSummary | null {
  if (value === null || value === undefined) return null;
  if (!isRecord(value)) bad(`${name} lastAttempt 无效`);
  const action = value.action;
  if (action !== "lossless" && action !== "digest" && action !== "record") bad(`${name}.action 非法`);
  const outcome = value.outcome;
  if (outcome !== "completed" && outcome !== "failed" && outcome !== "skipped") bad(`${name}.outcome 非法`);
  const level = parseLevel(value.level, `${name}.level`);
  const code = value.code === null || value.code === undefined ? null : requireString(value.code, `${name}.code`);
  return {
    bucketKey: requireString(value.bucketKey, `${name}.bucketKey`),
    level: level as 1 | 2 | 3 | 4 | 5,
    action,
    outcome,
    code,
    at: requireFinite(value.at, `${name}.at`),
  };
}

function parseChainEntry(value: unknown, name: string): ChainEntry {
  if (!isRecord(value)) bad(`${name} chain 条目无效`);
  const reason = value.reason;
  if (reason !== "initial" && reason !== "rebucket" && reason !== "orphan" && reason !== "new_content" && reason !== "retry" && reason !== "force") {
    bad(`${name}.reason 非法`);
  }
  return {
    level: parseLevel(value.level, `${name}.level`),
    bucketKey: requireString(value.bucketKey, `${name}.bucketKey`),
    digestHash: value.digestHash === null || value.digestHash === undefined ? null : requireString(value.digestHash, `${name}.digestHash`),
    inputHash: requireString(value.inputHash, `${name}.inputHash`),
    fileBytes: requireFinite(value.fileBytes, `${name}.fileBytes`),
    plainBytes: requireFinite(value.plainBytes, `${name}.plainBytes`),
    at: requireFinite(value.at, `${name}.at`),
    reason,
    model: parseModelRef(value.model ?? null, `${name}.model`),
  };
}

function parseHeaderSnapshot(value: unknown, name: string): RecordHeaderSnapshot {
  if (!isRecord(value)) bad(`${name} header 无效`);
  const snapshot: { createdAt: number; isSeeded: boolean; origin?: string; delegationDepth: number; agentPreset?: string } = {
    createdAt: requireFinite(value.createdAt, `${name}.createdAt`),
    isSeeded: value.isSeeded === true,
    delegationDepth: value.delegationDepth === undefined ? 0 : requireFinite(value.delegationDepth, `${name}.delegationDepth`),
  };
  if (value.origin !== undefined) snapshot.origin = requireString(value.origin, `${name}.origin`);
  if (value.agentPreset !== undefined) snapshot.agentPreset = requireString(value.agentPreset, `${name}.agentPreset`);
  return snapshot;
}

function parseBytes(value: unknown, name: string): RecordBytes {
  if (!isRecord(value)) bad(`${name} bytes 无效`);
  return {
    originalFile: requireFinite(value.originalFile, `${name}.originalFile`),
    originalPlain: requireFinite(value.originalPlain, `${name}.originalPlain`),
    currentFile: requireFinite(value.currentFile, `${name}.currentFile`),
    currentPlain: requireFinite(value.currentPlain, `${name}.currentPlain`),
    savedFile: requireFinite(value.savedFile, `${name}.savedFile`),
    savedPlain: requireFinite(value.savedPlain, `${name}.savedPlain`),
  };
}

function parseInputMeta(value: unknown, name: string): ExtractedInputMeta {
  if (!isRecord(value)) bad(`${name} inputMeta 无效`);
  const source = value.source;
  if (source !== "log" && source !== "previous_digest") bad(`${name}.source 非法`);
  return {
    source,
    extractedChars: requireFinite(value.extractedChars, `${name}.extractedChars`),
    sentChars: requireFinite(value.sentChars, `${name}.sentChars`),
    truncated: value.truncated === true,
    chunks: requireFinite(value.chunks, `${name}.chunks`),
  };
}

function parseSweepSummary(value: unknown, name: string): SweepSummary | null {
  if (value === null || value === undefined) return null;
  if (!isRecord(value)) bad(`${name} 无效`);
  const source = value.source;
  if (source !== "auto" && source !== "manual") bad(`${name}.source 非法`);
  const skippedByReason = value.skippedByReason;
  if (!isRecord(skippedByReason)) bad(`${name}.skippedByReason 无效`);
  const counts: Record<string, number> = {};
  for (const [key, count] of Object.entries(skippedByReason)) {
    counts[key] = requireFinite(count, `${name}.skippedByReason[${key}]`);
  }
  const aborted = value.aborted;
  if (aborted !== null && aborted !== undefined && typeof aborted !== "string") bad(`${name}.aborted 非法`);
  return {
    at: requireFinite(value.at, `${name}.at`),
    archived: requireFinite(value.archived, `${name}.archived`),
    skipped: requireFinite(value.skipped, `${name}.skipped`),
    aborted: aborted ?? null,
    source,
    skippedByReason: counts,
  };
}

function parsePendingRestore(value: unknown, name: string): PendingRestore | null {
  if (value === null || value === undefined) return null;
  if (!isRecord(value)) bad(`${name} pendingRestore 无效`);
  return {
    sessionId: requireString(value.sessionId, `${name}.sessionId`),
    targetPath: requireString(value.targetPath, `${name}.targetPath`),
    stagePath: requireString(value.stagePath, `${name}.stagePath`),
    rollbackPath: requireString(value.rollbackPath, `${name}.rollbackPath`),
    backupPath: requireString(value.backupPath, `${name}.backupPath`),
    backupFileBytes: requireFinite(value.backupFileBytes, `${name}.backupFileBytes`),
    backupPlainHash: requireString(value.backupPlainHash, `${name}.backupPlainHash`),
    startedAt: requireFinite(value.startedAt, `${name}.startedAt`),
  };
}

function parseProject(value: unknown, name: string): CompressionRecord["project"] {
  if (!isRecord(value)) bad(`${name} project 无效`);
  const project: { key: string; workspaceId?: string; cwd?: string; title: string } = {
    key: requireString(value.key, `${name}.key`),
    title: requireString(value.title, `${name}.title`),
  };
  if (value.workspaceId !== undefined) project.workspaceId = requireString(value.workspaceId, `${name}.workspaceId`);
  if (value.cwd !== undefined) project.cwd = requireString(value.cwd, `${name}.cwd`);
  return project;
}

function parseRecord(value: unknown, name: string): CompressionRecord {
  if (!isRecord(value)) bad(`${name} record 无效`);
  if (value.schema !== 1) bad(`${name}.schema 非法`);
  const mode = value.mode;
  if (mode !== "original" && mode !== "lossless" && mode !== "digest") bad(`${name}.mode 非法`);
  const state = value.state;
  if (state !== "completed" && state !== "failed" && state !== "skipped") bad(`${name}.state 非法`);
  const skipReason = value.skipReason;
  if (skipReason !== null && skipReason !== "NO_GAIN") bad(`${name}.skipReason 非法`);
  const level = parseLevel(value.level, `${name}.level`);
  const bucketKey = value.bucketKey === null ? null : requireString(value.bucketKey, `${name}.bucketKey`);
  let digest: Digest | null = null;
  if (value.digest !== null && value.digest !== undefined) digest = parseDigest(value.digest, `${name}.digest`);
  let error: CompressionRecord["error"] = null;
  if (value.error !== null && value.error !== undefined) {
    if (!isRecord(value.error)) bad(`${name}.error 无效`);
    error = {
      code: requireString(value.error.code, `${name}.error.code`),
      message: requireString(value.error.message, `${name}.error.message`),
      at: requireFinite(value.error.at, `${name}.error.at`),
    };
  }
  if (!Array.isArray(value.chain)) bad(`${name}.chain 必须为数组`);
  const chain = value.chain.map((entry, index) => parseChainEntry(entry, `${name}.chain[${index}]`));
  const record: CompressionRecord = {
    schema: 1,
    sessionId: requireString(value.sessionId, `${name}.sessionId`),
    project: parseProject(value.project, `${name}.project`),
    header: parseHeaderSnapshot(value.header, `${name}.header`),
    title: requireString(value.title, `${name}.title`),
    activityAt: requireFinite(value.activityAt, `${name}.activityAt`),
    originalHash: requireString(value.originalHash, `${name}.originalHash`),
    currentHash: requireString(value.currentHash, `${name}.currentHash`),
    bucketKey,
    level,
    mode,
    digest,
    digestHash: value.digestHash === null || value.digestHash === undefined ? null : requireString(value.digestHash, `${name}.digestHash`),
    chain,
    state,
    skipReason: skipReason ?? null,
    error,
    bytes: parseBytes(value.bytes, `${name}.bytes`),
    model: parseModelRef(value.model ?? null, `${name}.model`),
    orphan: value.orphan === true,
    orphanAt: requireNullableFinite(value.orphanAt ?? null, `${name}.orphanAt`),
    lastAttempt: parseAttempt(value.lastAttempt ?? null, `${name}.lastAttempt`),
    createdAt: requireFinite(value.createdAt, `${name}.createdAt`),
    updatedAt: requireFinite(value.updatedAt, `${name}.updatedAt`),
  };
  if (value.generatorVersion !== undefined) {
    record.generatorVersion = value.generatorVersion === null ? null : requireString(value.generatorVersion, `${name}.generatorVersion`);
  }
  if (value.fallback !== undefined) {
    if (value.fallback !== null && value.fallback !== "NO_MODEL") bad(`${name}.fallback 非法`);
    record.fallback = value.fallback;
  }
  if (value.inputMeta !== undefined) {
    record.inputMeta = value.inputMeta === null ? null : parseInputMeta(value.inputMeta, `${name}.inputMeta`);
  }
  if (value.usage !== undefined) {
    if (value.usage === null) {
      record.usage = null;
    } else {
      const usage = parseStoredUsage(value.usage);
      if (!usage) bad(`${name}.usage 无效`);
      record.usage = usage;
    }
  }
  if (value.backupPath !== undefined) {
    record.backupPath = value.backupPath === null ? null : requireString(value.backupPath, `${name}.backupPath`);
  }
  if (value.backupFileBytes !== undefined) {
    record.backupFileBytes = value.backupFileBytes === null ? null : requireFinite(value.backupFileBytes, `${name}.backupFileBytes`);
  }
  if (value.backupPlainHash !== undefined) {
    record.backupPlainHash = value.backupPlainHash === null ? null : requireString(value.backupPlainHash, `${name}.backupPlainHash`);
  }
  return record;
}

function parseJobItem(value: unknown, name: string): RunJobItem {
  if (!isRecord(value)) bad(`${name} job item 无效`);
  const action = value.action;
  if (action !== "lossless" && action !== "digest" && action !== "record") bad(`${name}.action 非法`);
  const state = value.state;
  if (state !== "pending" && state !== "running" && state !== "completed" && state !== "failed" && state !== "skipped") {
    bad(`${name}.state 非法`);
  }
  const item: Record<string, unknown> = {
    sessionId: requireString(value.sessionId, `${name}.sessionId`),
    projectKey: requireString(value.projectKey, `${name}.projectKey`),
    bucketKey: value.bucketKey === null ? null : requireString(value.bucketKey, `${name}.bucketKey`),
    level: parseLevel(value.level, `${name}.level`),
    action,
    state,
  };
  if (value.error !== undefined) {
    if (!isRecord(value.error)) bad(`${name}.error 无效`);
    item.error = {
      code: requireString(value.error.code, `${name}.error.code`),
      message: requireString(value.error.message, `${name}.error.message`),
    };
  }
  if (value.beforeBytes !== undefined) item.beforeBytes = requireFinite(value.beforeBytes, `${name}.beforeBytes`);
  if (value.afterBytes !== undefined) item.afterBytes = requireFinite(value.afterBytes, `${name}.afterBytes`);
  return item as unknown as RunJobItem;
}

function parseTotals(value: unknown, name: string): RunJob["totals"] {
  if (!isRecord(value)) bad(`${name} totals 无效`);
  return {
    total: requireFinite(value.total, `${name}.total`),
    completed: requireFinite(value.completed, `${name}.completed`),
    failed: requireFinite(value.failed, `${name}.failed`),
    skipped: requireFinite(value.skipped, `${name}.skipped`),
  };
}

function parseJob(value: unknown, name: string): RunJob | null {
  if (value === null || value === undefined) return null;
  if (!isRecord(value)) bad(`${name} job 无效`);
  const trigger = value.trigger;
  if (trigger !== "manual" && trigger !== "auto") bad(`${name}.trigger 非法`);
  const state = value.state;
  if (state !== "running" && state !== "completed" && state !== "failed") bad(`${name}.state 非法`);
  if (!Array.isArray(value.items)) bad(`${name}.items 必须为数组`);
  if (value.force !== undefined && typeof value.force !== "boolean") bad(`${name}.force 非法`);
  return {
    id: requireString(value.id, `${name}.id`),
    trigger,
    state,
    startedAt: requireFinite(value.startedAt, `${name}.startedAt`),
    finishedAt: requireNullableFinite(value.finishedAt, `${name}.finishedAt`),
    items: value.items.map((item, index) => parseJobItem(item, `${name}.items[${index}]`)),
    totals: parseTotals(value.totals, `${name}.totals`),
    ...(value.force !== undefined ? { force: value.force as boolean } : {}),
  };
}

function parsePendingRewrite(value: unknown, name: string): PendingRewrite | null {
  if (value === null || value === undefined) return null;
  if (!isRecord(value)) bad(`${name} pendingRewrite 无效`);
  return {
    sessionId: requireString(value.sessionId, `${name}.sessionId`),
    targetPath: requireString(value.targetPath, `${name}.targetPath`),
    stagePath: requireString(value.stagePath, `${name}.stagePath`),
    rollbackPath: requireString(value.rollbackPath, `${name}.rollbackPath`),
    corruptPath: value.corruptPath === null || value.corruptPath === undefined ? null : requireString(value.corruptPath, `${name}.corruptPath`),
    backupPath: value.backupPath === null || value.backupPath === undefined ? null : requireString(value.backupPath, `${name}.backupPath`),
    originalFileBytes: requireFinite(value.originalFileBytes, `${name}.originalFileBytes`),
    originalPlainBytes: requireFinite(value.originalPlainBytes, `${name}.originalPlainBytes`),
    originalPlainHash: requireString(value.originalPlainHash, `${name}.originalPlainHash`),
    targetPlainHash: requireString(value.targetPlainHash, `${name}.targetPlainHash`),
    targetFileBytes: requireFinite(value.targetFileBytes, `${name}.targetFileBytes`),
    targetPlainBytes: requireFinite(value.targetPlainBytes, `${name}.targetPlainBytes`),
    newRecord: parseRecord(value.newRecord, `${name}.newRecord`),
    startedAt: requireFinite(value.startedAt, `${name}.startedAt`),
  };
}

export function parsePluginState(input: unknown): PluginState {
  if (!isRecord(input)) bad("根对象无效");
  if (input.schemaVersion !== 1) bad(`不支持的版本：${String(input.schemaVersion)}`);
  if (!isRecord(input.records)) bad("records 集合无效");
  if (!isRecord(input.cooldowns)) bad("cooldowns 集合无效");
  const records: Record<string, CompressionRecord> = {};
  for (const [key, value] of Object.entries(input.records)) {
    records[key] = parseRecord(value, `records[${key}]`);
  }
  const cooldowns: Record<string, number> = {};
  for (const [key, value] of Object.entries(input.cooldowns)) {
    cooldowns[key] = requireFinite(value, `cooldowns[${key}]`);
  }
  const job = parseJob(input.job, "job");
  const pendingRewrite = parsePendingRewrite(input.pendingRewrite, "pendingRewrite");
  const pendingRestore = parsePendingRestore(input.pendingRestore, "pendingRestore");
  const lastSweepAt = requireNullableFinite(input.lastSweepAt ?? null, "lastSweepAt");
  const lastAutoArchiveAt = requireNullableFinite(input.lastAutoArchiveAt ?? null, "lastAutoArchiveAt");
  const lastSweepSummary = parseSweepSummary(input.lastSweepSummary, "lastSweepSummary");
  return {
    schemaVersion: 1,
    records,
    cooldowns,
    job,
    pendingRewrite,
    pendingRestore,
    lastSweepAt,
    lastAutoArchiveAt,
    lastSweepSummary,
  };
}

export const stateSchema = {
  parse(input: unknown): PluginState {
    return parsePluginState(input);
  },
  safeParse(value: unknown) {
    try {
      return { success: true as const, data: parsePluginState(value) };
    } catch (error) {
      return { success: false as const, error };
    }
  },
};

export const archiveCompressionDomainSpec = defineDomain({
  name: STATE_DOMAIN_NAME,
  version: 1,
  tables: {},
  global: {
    schema: stateSchema as unknown as DomainGlobalSpec<PluginState>["schema"],
    initial: INITIAL_STATE,
  },
});

export const stateDomainSpec = archiveCompressionDomainSpec;

export interface StateStore {
  get(): PluginState;
  set(next: PluginState): Promise<void>;
  update(mutate: (draft: PluginState) => void): Promise<void>;
  close(): Promise<void>;
}

interface DomainLike {
  global: { get(): unknown; set(next: PluginState): Promise<void> };
  close?(): Promise<void>;
}

export async function openState(ctx: { get?(name: string): unknown; storageDomain?: { open(spec: typeof archiveCompressionDomainSpec): Promise<DomainLike> } }): Promise<StateStore> {
  const storageDomain = ctx.storageDomain ?? (typeof ctx.get === "function" ? (ctx.get("storageDomain") as typeof ctx.storageDomain) : undefined);
  if (!storageDomain || typeof storageDomain.open !== "function") {
    throw new Error("storageDomain 服务不可用");
  }
  const domain = await storageDomain.open(archiveCompressionDomainSpec);
  let state = parsePluginState(domain.global.get());
  let queue: Promise<unknown> = Promise.resolve();
  let closed = false;
  const store: StateStore = {
    get(): PluginState {
      return structuredClone(state);
    },
    async set(next: PluginState): Promise<void> {
      const parsed = parsePluginState(next);
      if (closed) throw new Error("归档压缩状态存储已关闭");
      const run = queue.then(async () => {
        await domain.global.set(parsed);
        state = parsed;
      });
      queue = run.then(() => undefined, () => undefined);
      await run;
    },
    async update(mutate: (draft: PluginState) => void): Promise<void> {
      if (closed) throw new Error("归档压缩状态存储已关闭");
      const run = queue.then(async () => {
        // 在写队列内部读取最新 state → mutate → 严格校验 → 落盘（F-05）。
        const draft = structuredClone(state);
        mutate(draft);
        const parsed = parsePluginState(draft);
        await domain.global.set(parsed);
        state = parsed;
      });
      queue = run.then(() => undefined, () => undefined);
      await run;
    },
    async close(): Promise<void> {
      closed = true;
      try {
        await queue;
      } catch {
        // 写失败已在调用方呈现
      }
      await domain.close?.();
    },
  };
  return store;
}

// 自动归档：定时器 + 启动补扫 + 保护清单 + 取消归档冷却（§7）。
import {
  COOLDOWN_MS,
  MAX_ARCHIVE_PER_SWEEP,
  MAX_AUTO_BATCH,
  STARTUP_DELAY_MS,
  SWEEP_INTERVAL_MS,
  WARNING_CODES,
  type AutoArchiveSkipReason,
  type SweepSummary,
  type SessionPersistenceSnapshotLike,
  type WorkspaceLike,
  type WorkspaceRegistryLike,
} from "./contracts.js";
import { clearUnarchiving, markUnarchiving } from "./compressor.js";
import { buildWorkspaceOwnershipIndex, resolveTimeZone } from "./policy.js";
import { isScanInProgress, liveProtection, protectionServices, readSessionListMetadata, readSettings, scanArchive, service } from "./scanner.js";
import type { StateStore } from "./state.js";

function logWarn(ctx: any, code: string, detail?: string): void {
  try {
    ctx?.logger?.warn?.(`archive-compression: ${code}${detail ? `: ${detail}` : ""}`);
  } catch {
    // ignore
  }
}

export interface SweepSkip {
  readonly sessionId: string;
  readonly reason: AutoArchiveSkipReason;
}

export interface SweepResult {
  readonly archived: string[];
  readonly skipped: SweepSkip[];
  readonly aborted: null | "DISABLED" | "PROTECTION_UNTRUSTED" | "FAVORITES_UNAVAILABLE" | "SERVICE_UNAVAILABLE" | "ERROR";
}

export interface SweepOptions {
  readonly now?: number;
  readonly config?: any;
  readonly warnings?: string[];
  readonly unarchiving?: Set<string>;
  readonly source?: "auto" | "manual";
}

function addWarning(options: { readonly warnings?: string[] }, code: string): void {
  options.warnings?.push(code);
}

async function updateStateStore(stateStore: StateStore, mutate: (state: any) => void): Promise<void> {
  if (typeof stateStore.update === "function") {
    await stateStore.update(mutate);
    return;
  }
  const state = stateStore.get();
  mutate(state);
  await stateStore.set(state);
}

function sweepSummaryOf(result: SweepResult, now: number, source: "auto" | "manual"): SweepSummary {
  const skippedByReason: Record<string, number> = {};
  for (const item of result.skipped) skippedByReason[item.reason] = (skippedByReason[item.reason] ?? 0) + 1;
  return {
    at: now,
    archived: result.archived.length,
    skipped: result.skipped.length,
    aborted: result.aborted,
    source,
    skippedByReason,
  };
}

async function persistSweepResult(
  ctx: any,
  stateStore: StateStore,
  result: SweepResult,
  options: { now: number; source: "auto" | "manual"; cooldowns?: Record<string, number> },
): Promise<void> {
  try {
    await updateStateStore(stateStore, (draft) => {
      if (options.cooldowns) {
        const merged: Record<string, number> = {};
        for (const [key, until] of Object.entries(draft.cooldowns ?? {})) {
          if (typeof until === "number" && until > options.now) merged[key] = until;
        }
        for (const [key, until] of Object.entries(options.cooldowns)) {
          if (typeof until === "number" && until > options.now) merged[key] = until;
        }
        draft.cooldowns = merged;
      }
      draft.lastSweepAt = options.now;
      draft.lastAutoArchiveAt = options.now;
      draft.lastSweepSummary = sweepSummaryOf(result, options.now, options.source);
    });
  } catch (error) {
    logWarn(ctx, "SWEEP_STATE_WRITE_FAILED", String((error as any)?.message ?? error));
  }
}

export async function runSweep(ctx: any, stateStore: StateStore, options: SweepOptions = {}): Promise<SweepResult> {
  const now = options.now ?? Date.now();
  const source = options.source ?? "auto";
  const settings = readSettings(ctx, options.config);
  const skipped: SweepSkip[] = [];
  const archived: string[] = [];
  // sweep 是本轮处理起点：单飞保证此刻无处理中会话，清空上一轮 unarchiving 标记（F-03）。
  options.unarchiving?.clear?.();
  if (settings.autoArchiveDays === 0) {
    const disabled: SweepResult = { archived, skipped, aborted: "DISABLED" };
    if (source === "manual") await persistSweepResult(ctx, stateStore, disabled, { now, source });
    return disabled;
  }

  const registry: WorkspaceRegistryLike | undefined = service(ctx, "workspaceRegistry");
  const persistence: any = service(ctx, "sessionPersistence");
  if (!registry || typeof registry.list !== "function" || !registry.archiveSession || !persistence || typeof persistence.list !== "function") {
    logWarn(ctx, WARNING_CODES.protectionUntrusted, "自动归档所需服务不可用");
    const failed: SweepResult = { archived, skipped, aborted: "SERVICE_UNAVAILABLE" };
    await persistSweepResult(ctx, stateStore, failed, { now, source });
    return failed;
  }
  const protection = protectionServices(ctx);
  if (!protection.trusted) {
    logWarn(ctx, WARNING_CODES.protectionUntrusted, protection.error);
    addWarning(options, WARNING_CODES.protectionUntrusted);
    const failed: SweepResult = { archived, skipped, aborted: "PROTECTION_UNTRUSTED" };
    await persistSweepResult(ctx, stateStore, failed, { now, source });
    return failed;
  }

  const archivedSet = new Set<string>(Array.isArray(registry.archivedSessionIds) ? registry.archivedSessionIds : []);
  const pinnedSet = new Set<string>(Array.isArray(registry.pinnedSessionIds) ? registry.pinnedSessionIds : []);
  const workspaces: readonly WorkspaceLike[] = registry.list() ?? [];
  const snapshots: readonly SessionPersistenceSnapshotLike[] = await persistence.list();
  const state = stateStore.get();
  const cooldowns: Record<string, number> = {};
  for (const [key, value] of Object.entries(state.cooldowns ?? {})) {
    if (typeof value === "number" && value > now) cooldowns[key] = value;
  }

  // favorites（可选；返回形状固定 { favoriteSessionIds: string[] }）
  let favorites = new Set<string>();
  const favoriteFn = (registry as any).favoriteSessionsReadOnly;
  if (typeof favoriteFn === "function") {
    try {
      const result = await Promise.resolve(favoriteFn.call(registry));
      if (
        !result
        || !Array.isArray(result.favoriteSessionIds)
        || !result.favoriteSessionIds.every((item: unknown): item is string => typeof item === "string")
      ) {
        throw new TypeError("favoriteSessionsReadOnly: invalid shape");
      }
      favorites = new Set(result.favoriteSessionIds);
    } catch (error) {
      logWarn(ctx, WARNING_CODES.favoritesUnavailable, String((error as any)?.message ?? error));
      addWarning(options, WARNING_CODES.favoritesUnavailable);
      const failed: SweepResult = { archived, skipped, aborted: "FAVORITES_UNAVAILABLE" };
      await persistSweepResult(ctx, stateStore, failed, { now, source });
      return failed;
    }
  }

  const ownerIndex = buildWorkspaceOwnershipIndex(workspaces);
  const sortedSnapshots = [...snapshots].sort((left, right) => {
    const a = left?.header?.id ?? "";
    const b = right?.header?.id ?? "";
    return a < b ? -1 : a > b ? 1 : 0;
  });

  // 先对整轮做 live 保护三态预检：任一 .get 抛错 → 中止本轮、零 archiveSession（F-01）。
  const liveById = new Map<string, boolean>();
  for (const snapshot of sortedSnapshots) {
    const id = snapshot?.header?.id;
    if (typeof id !== "string" || id.length === 0 || liveById.has(id)) continue;
    const live = liveProtection(ctx, id);
    if (!live.trusted) {
      logWarn(ctx, WARNING_CODES.protectionUntrusted, live.error);
      addWarning(options, WARNING_CODES.protectionUntrusted);
      const failed: SweepResult = { archived, skipped, aborted: "PROTECTION_UNTRUSTED" };
      await persistSweepResult(ctx, stateStore, failed, { now, source });
      return failed;
    }
    liveById.set(id, live.live);
  }

  const skip = (sessionId: string, reason: AutoArchiveSkipReason): void => {
    skipped.push({ sessionId, reason });
  };

  let aborted: SweepResult["aborted"] = null;
  let archivedCount = 0;
  for (const snapshot of sortedSnapshots) {
    if (archivedCount >= MAX_ARCHIVE_PER_SWEEP) break;
    const header = snapshot?.header;
    const sessionId = header?.id;
    if (typeof sessionId !== "string" || sessionId.length === 0) continue;
    if (archivedSet.has(sessionId)) { skip(sessionId, "ARCHIVED"); continue; }
    if (pinnedSet.has(sessionId)) { skip(sessionId, "PINNED"); continue; }
    if (favorites.has(sessionId)) { skip(sessionId, "FAVORITE"); continue; }
    if (liveById.get(sessionId) === true) { skip(sessionId, "OPEN"); continue; }
    if ((cooldowns[sessionId] ?? 0) > now) { skip(sessionId, "COOLDOWN"); continue; }
    const owners = ownerIndex.get(sessionId) ?? [];
    if (owners.length === 0) { skip(sessionId, "NO_OWNER"); continue; }
    if (owners.length > 1) { skip(sessionId, "MULTIPLE_OWNERS"); continue; }
    if (snapshot.formatStatus === "migration-required") { skip(sessionId, "FORMAT"); continue; }
    if (header.isSeeded === true) { skip(sessionId, "SEEDED"); continue; }
    if (header.origin !== undefined && header.origin !== "" && header.origin !== "rewind") { skip(sessionId, "ORIGIN"); continue; }
    if ((header.delegationDepth ?? 0) > 0) { skip(sessionId, "DELEGATION"); continue; }
    if (sessionId.startsWith("dsh-automation-session-") || sessionId.startsWith("dsh-im-session-") || sessionId.startsWith("im:")) {
      skip(sessionId, "AUTOMATION_OR_IM");
      continue;
    }
    const metadata = readSessionListMetadata(ctx, header);
    if (!metadata) { skip(sessionId, "NO_METADATA"); continue; }
    if (metadata.blank === true) { skip(sessionId, "BLANK"); continue; }
    if (typeof metadata.lastPromptAt !== "number" || !Number.isFinite(metadata.lastPromptAt)) { skip(sessionId, "NO_METADATA"); continue; }
    if (typeof header.createdAt !== "number" || !Number.isFinite(header.createdAt)) { skip(sessionId, "NO_METADATA"); continue; }
    const activityAt = Math.max(header.createdAt, metadata.lastPromptAt as number);
    if (activityAt > now - settings.autoArchiveDays * 86_400_000) { skip(sessionId, "RECENT"); continue; }
    try {
      await registry.archiveSession!(sessionId);
      archivedSet.add(sessionId);
      archived.push(sessionId);
      archivedCount += 1;
    } catch (error: any) {
      if (error?.name === "WorkspaceActiveSessionError") { skip(sessionId, "ACTIVE"); continue; }
      if (error?.name === "WorkspaceUnknownSessionError") { skip(sessionId, "UNKNOWN"); continue; }
      logWarn(ctx, "AUTO_ARCHIVE_FAILED", String(error?.message ?? error));
      aborted = "ERROR";
      break;
    }
  }

  // 仅当 sweep 实际运行（通过信任门槛）才写心跳；在写队列内合并最新 cooldowns（F-05）。
  const result: SweepResult = { archived, skipped, aborted };
  await persistSweepResult(ctx, stateStore, result, { now, source, cooldowns });
  return result;
}

let cycleRunning = false;

export interface CycleOptions {
  readonly source: "startup" | "interval";
  readonly config?: any;
  readonly now?: () => number;
  readonly timeZone?: string;
  readonly warnings?: string[];
  readonly unarchiving?: Set<string>;
}

export interface CycleRunner {
  isRunning(): boolean;
  recoverBeforeRun(): Promise<void>;
  start(input: { trigger: "manual" | "auto"; sessionIds: readonly string[]; force?: boolean; fixedNow?: number }): Promise<{ job: any; done: Promise<any> }>;
}

export async function runCycle(ctx: any, stateStore: StateStore, runner: CycleRunner, options: CycleOptions): Promise<void> {
  if (cycleRunning) return;
  // 周期与 manual 共用单飞：有活动/starting job 时整轮跳过，不执行恢复、不触碰 unarchiving 标记。
  if (runner.isRunning()) return;
  // 用户正在手动扫描时跳过整轮自动周期（含 60 秒启动补扫），不与状态加载/手动扫描抢主线程。
  if (isScanInProgress()) return;
  cycleRunning = true;
  try {
    // 新周期起点：无处理中会话，清空 unarchiving 标记（F-03）。
    options.unarchiving?.clear?.();
    await runner.recoverBeforeRun();
    const now = options.now?.() ?? Date.now();
    const timeZone = options.timeZone ?? resolveTimeZone();
    const settings = readSettings(ctx, options.config);
    if (settings.autoArchiveDays > 0) {
      await runSweep(ctx, stateStore, { now, config: options.config, warnings: options.warnings, unarchiving: options.unarchiving, source: "auto" });
    }
    // 手动扫描正在进行时本轮不叠加自动压缩扫描；否则启动 60 秒后的自动周期会和页面扫描/状态加载抢资源。
    if (settings.compressionEnabled && settings.autoCompress && !runner.isRunning() && !isScanInProgress()) {
      const state = stateStore.get();
      const scan = await scanArchive(ctx, { state, now, config: options.config, timeZone });
      if (!scan.disabled) {
        // 自动压缩不重试失败项，避免永久错误每小时重复计费；手动重试不受影响。
        const sessionIds = scan.candidates
          .filter((candidate) => candidate.blocked === null && candidate.reason !== "retry")
          .map((candidate) => candidate.sessionId)
          .sort()
          .slice(0, MAX_AUTO_BATCH);
        if (sessionIds.length > 0) {
          const started = await runner.start({ trigger: "auto", sessionIds });
          await started.done.catch(() => undefined);
        }
      }
    }
  } catch (error: any) {
    logWarn(ctx, "AUTO_CYCLE_FAILED", String(error?.message ?? error));
  } finally {
    cycleRunning = false;
  }
}

export interface RegisterOptions {
  readonly config?: any;
  readonly now?: () => number;
  readonly warnings?: string[];
  readonly unarchiving?: Set<string>;
}

export function registerAutoArchive(ctx: any, stateStore: StateStore, runner: CycleRunner, options: RegisterOptions = {}): void {
  const run = (source: "startup" | "interval") => {
    void runCycle(ctx, stateStore, runner, {
      source,
      config: options.config,
      now: options.now,
      warnings: options.warnings,
      unarchiving: options.unarchiving,
    });
  };
  ctx.effect(() => {
    const first = setTimeout(() => run("startup"), STARTUP_DELAY_MS);
    const timer = setInterval(() => run("interval"), SWEEP_INTERVAL_MS);
    (first as any).unref?.();
    (timer as any).unref?.();
    return () => {
      clearTimeout(first);
      clearInterval(timer);
    };
  }, "archive-compression: auto-archive timer");

  const onUnarchiving = (request: { sessionId?: unknown }): void => {
    const sessionId = request?.sessionId;
    if (typeof sessionId !== "string" || sessionId.length === 0) return;
    if (options.unarchiving) options.unarchiving.add(sessionId);
    else markUnarchiving(sessionId);
    void (async () => {
      try {
        const now = options.now?.() ?? Date.now();
        await updateStateStore(stateStore, (draft) => {
          for (const [key, until] of Object.entries(draft.cooldowns ?? {})) {
            if (typeof until !== "number" || until <= now) delete draft.cooldowns[key];
          }
          draft.cooldowns[sessionId] = now + COOLDOWN_MS;
        });
      } catch (error) {
        logWarn(ctx, "UNARCHIVE_COOLDOWN_FAILED", String((error as any)?.message ?? error));
      }
    })();
  };
  if (typeof ctx.on === "function") {
    ctx.on("workspace/session-unarchiving", onUnarchiving);
  }
}

export { clearUnarchiving, markUnarchiving };

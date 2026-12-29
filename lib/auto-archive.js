import {
  COOLDOWN_MS,
  MAX_ARCHIVE_PER_SWEEP,
  MAX_AUTO_BATCH,
  STARTUP_DELAY_MS,
  SWEEP_INTERVAL_MS,
  WARNING_CODES
} from "./contracts.js";
import { clearUnarchiving, markUnarchiving } from "./compressor.js";
import { buildWorkspaceOwnershipIndex, resolveTimeZone } from "./policy.js";
import { isScanInProgress, liveProtection, protectionServices, readSessionListMetadata, readSettings, scanArchive, service } from "./scanner.js";
function logWarn(ctx, code, detail) {
  try {
    ctx?.logger?.warn?.(`archive-compression: ${code}${detail ? `: ${detail}` : ""}`);
  } catch {
  }
}
function addWarning(options, code) {
  options.warnings?.push(code);
}
async function updateStateStore(stateStore, mutate) {
  if (typeof stateStore.update === "function") {
    await stateStore.update(mutate);
    return;
  }
  const state = stateStore.get();
  mutate(state);
  await stateStore.set(state);
}
function sweepSummaryOf(result, now, source) {
  const skippedByReason = {};
  for (const item of result.skipped) skippedByReason[item.reason] = (skippedByReason[item.reason] ?? 0) + 1;
  return {
    at: now,
    archived: result.archived.length,
    skipped: result.skipped.length,
    aborted: result.aborted,
    source,
    skippedByReason
  };
}
async function persistSweepResult(ctx, stateStore, result, options) {
  try {
    await updateStateStore(stateStore, (draft) => {
      if (options.cooldowns) {
        const merged = {};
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
    logWarn(ctx, "SWEEP_STATE_WRITE_FAILED", String(error?.message ?? error));
  }
}
async function runSweep(ctx, stateStore, options = {}) {
  const now = options.now ?? Date.now();
  const source = options.source ?? "auto";
  const settings = readSettings(ctx, options.config);
  const skipped = [];
  const archived = [];
  options.unarchiving?.clear?.();
  if (settings.autoArchiveDays === 0) {
    const disabled = { archived, skipped, aborted: "DISABLED" };
    if (source === "manual") await persistSweepResult(ctx, stateStore, disabled, { now, source });
    return disabled;
  }
  const registry = service(ctx, "workspaceRegistry");
  const persistence = service(ctx, "sessionPersistence");
  if (!registry || typeof registry.list !== "function" || !registry.archiveSession || !persistence || typeof persistence.list !== "function") {
    logWarn(ctx, WARNING_CODES.protectionUntrusted, "\u81EA\u52A8\u5F52\u6863\u6240\u9700\u670D\u52A1\u4E0D\u53EF\u7528");
    const failed = { archived, skipped, aborted: "SERVICE_UNAVAILABLE" };
    await persistSweepResult(ctx, stateStore, failed, { now, source });
    return failed;
  }
  const protection = protectionServices(ctx);
  if (!protection.trusted) {
    logWarn(ctx, WARNING_CODES.protectionUntrusted, protection.error);
    addWarning(options, WARNING_CODES.protectionUntrusted);
    const failed = { archived, skipped, aborted: "PROTECTION_UNTRUSTED" };
    await persistSweepResult(ctx, stateStore, failed, { now, source });
    return failed;
  }
  const archivedSet = new Set(Array.isArray(registry.archivedSessionIds) ? registry.archivedSessionIds : []);
  const pinnedSet = new Set(Array.isArray(registry.pinnedSessionIds) ? registry.pinnedSessionIds : []);
  const workspaces = registry.list() ?? [];
  const snapshots = await persistence.list();
  const state = stateStore.get();
  const cooldowns = {};
  for (const [key, value] of Object.entries(state.cooldowns ?? {})) {
    if (typeof value === "number" && value > now) cooldowns[key] = value;
  }
  let favorites = /* @__PURE__ */ new Set();
  const favoriteFn = registry.favoriteSessionsReadOnly;
  if (typeof favoriteFn === "function") {
    try {
      const result2 = await Promise.resolve(favoriteFn.call(registry));
      if (!result2 || !Array.isArray(result2.favoriteSessionIds) || !result2.favoriteSessionIds.every((item) => typeof item === "string")) {
        throw new TypeError("favoriteSessionsReadOnly: invalid shape");
      }
      favorites = new Set(result2.favoriteSessionIds);
    } catch (error) {
      logWarn(ctx, WARNING_CODES.favoritesUnavailable, String(error?.message ?? error));
      addWarning(options, WARNING_CODES.favoritesUnavailable);
      const failed = { archived, skipped, aborted: "FAVORITES_UNAVAILABLE" };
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
  const liveById = /* @__PURE__ */ new Map();
  for (const snapshot of sortedSnapshots) {
    const id = snapshot?.header?.id;
    if (typeof id !== "string" || id.length === 0 || liveById.has(id)) continue;
    const live = liveProtection(ctx, id);
    if (!live.trusted) {
      logWarn(ctx, WARNING_CODES.protectionUntrusted, live.error);
      addWarning(options, WARNING_CODES.protectionUntrusted);
      const failed = { archived, skipped, aborted: "PROTECTION_UNTRUSTED" };
      await persistSweepResult(ctx, stateStore, failed, { now, source });
      return failed;
    }
    liveById.set(id, live.live);
  }
  const skip = (sessionId, reason) => {
    skipped.push({ sessionId, reason });
  };
  let aborted = null;
  let archivedCount = 0;
  for (const snapshot of sortedSnapshots) {
    if (archivedCount >= MAX_ARCHIVE_PER_SWEEP) break;
    const header = snapshot?.header;
    const sessionId = header?.id;
    if (typeof sessionId !== "string" || sessionId.length === 0) continue;
    if (archivedSet.has(sessionId)) {
      skip(sessionId, "ARCHIVED");
      continue;
    }
    if (pinnedSet.has(sessionId)) {
      skip(sessionId, "PINNED");
      continue;
    }
    if (favorites.has(sessionId)) {
      skip(sessionId, "FAVORITE");
      continue;
    }
    if (liveById.get(sessionId) === true) {
      skip(sessionId, "OPEN");
      continue;
    }
    if ((cooldowns[sessionId] ?? 0) > now) {
      skip(sessionId, "COOLDOWN");
      continue;
    }
    const owners = ownerIndex.get(sessionId) ?? [];
    if (owners.length === 0) {
      skip(sessionId, "NO_OWNER");
      continue;
    }
    if (owners.length > 1) {
      skip(sessionId, "MULTIPLE_OWNERS");
      continue;
    }
    if (snapshot.formatStatus === "migration-required") {
      skip(sessionId, "FORMAT");
      continue;
    }
    if (header.isSeeded === true) {
      skip(sessionId, "SEEDED");
      continue;
    }
    if (header.origin !== void 0 && header.origin !== "" && header.origin !== "rewind") {
      skip(sessionId, "ORIGIN");
      continue;
    }
    if ((header.delegationDepth ?? 0) > 0) {
      skip(sessionId, "DELEGATION");
      continue;
    }
    if (sessionId.startsWith("dsh-automation-session-") || sessionId.startsWith("dsh-im-session-") || sessionId.startsWith("im:")) {
      skip(sessionId, "AUTOMATION_OR_IM");
      continue;
    }
    const metadata = readSessionListMetadata(ctx, header);
    if (!metadata) {
      skip(sessionId, "NO_METADATA");
      continue;
    }
    if (metadata.blank === true) {
      skip(sessionId, "BLANK");
      continue;
    }
    if (typeof metadata.lastPromptAt !== "number" || !Number.isFinite(metadata.lastPromptAt)) {
      skip(sessionId, "NO_METADATA");
      continue;
    }
    if (typeof header.createdAt !== "number" || !Number.isFinite(header.createdAt)) {
      skip(sessionId, "NO_METADATA");
      continue;
    }
    const activityAt = Math.max(header.createdAt, metadata.lastPromptAt);
    if (activityAt > now - settings.autoArchiveDays * 864e5) {
      skip(sessionId, "RECENT");
      continue;
    }
    try {
      await registry.archiveSession(sessionId);
      archivedSet.add(sessionId);
      archived.push(sessionId);
      archivedCount += 1;
    } catch (error) {
      if (error?.name === "WorkspaceActiveSessionError") {
        skip(sessionId, "ACTIVE");
        continue;
      }
      if (error?.name === "WorkspaceUnknownSessionError") {
        skip(sessionId, "UNKNOWN");
        continue;
      }
      logWarn(ctx, "AUTO_ARCHIVE_FAILED", String(error?.message ?? error));
      aborted = "ERROR";
      break;
    }
  }
  const result = { archived, skipped, aborted };
  await persistSweepResult(ctx, stateStore, result, { now, source, cooldowns });
  return result;
}
let cycleRunning = false;
async function runCycle(ctx, stateStore, runner, options) {
  if (cycleRunning) return;
  if (runner.isRunning()) return;
  if (isScanInProgress()) return;
  cycleRunning = true;
  try {
    options.unarchiving?.clear?.();
    await runner.recoverBeforeRun();
    const now = options.now?.() ?? Date.now();
    const timeZone = options.timeZone ?? resolveTimeZone();
    const settings = readSettings(ctx, options.config);
    if (settings.autoArchiveDays > 0) {
      await runSweep(ctx, stateStore, { now, config: options.config, warnings: options.warnings, unarchiving: options.unarchiving, source: "auto" });
    }
    if (settings.compressionEnabled && settings.autoCompress && !runner.isRunning() && !isScanInProgress()) {
      const state = stateStore.get();
      const scan = await scanArchive(ctx, { state, now, config: options.config, timeZone });
      if (!scan.disabled) {
        const sessionIds = scan.candidates.filter((candidate) => candidate.blocked === null && candidate.reason !== "retry").map((candidate) => candidate.sessionId).sort().slice(0, MAX_AUTO_BATCH);
        if (sessionIds.length > 0) {
          const started = await runner.start({ trigger: "auto", sessionIds });
          await started.done.catch(() => void 0);
        }
      }
    }
  } catch (error) {
    logWarn(ctx, "AUTO_CYCLE_FAILED", String(error?.message ?? error));
  } finally {
    cycleRunning = false;
  }
}
function registerAutoArchive(ctx, stateStore, runner, options = {}) {
  const run = (source) => {
    void runCycle(ctx, stateStore, runner, {
      source,
      config: options.config,
      now: options.now,
      warnings: options.warnings,
      unarchiving: options.unarchiving
    });
  };
  ctx.effect(() => {
    const first = setTimeout(() => run("startup"), STARTUP_DELAY_MS);
    const timer = setInterval(() => run("interval"), SWEEP_INTERVAL_MS);
    first.unref?.();
    timer.unref?.();
    return () => {
      clearTimeout(first);
      clearInterval(timer);
    };
  }, "archive-compression: auto-archive timer");
  const onUnarchiving = (request) => {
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
        logWarn(ctx, "UNARCHIVE_COOLDOWN_FAILED", String(error?.message ?? error));
      }
    })();
  };
  if (typeof ctx.on === "function") {
    ctx.on("workspace/session-unarchiving", onUnarchiving);
  }
}
export {
  clearUnarchiving,
  markUnarchiving,
  registerAutoArchive,
  runCycle,
  runSweep
};

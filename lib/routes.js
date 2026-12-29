import { API_PATHS, MAX_BATCH, SAFE_SESSION_ID_PATTERN } from "./contracts.js";
import { zstdAvailable } from "./session-log.js";
import { buildSessionDetail, buildStatus, liveProtection, readSettings, scanArchive, ServiceUnavailableError } from "./scanner.js";
import { JobRunningError, restoreSessionFromBackup } from "./compressor.js";
import { runSweep } from "./auto-archive.js";
const JSON_HEADERS = {
  "content-type": "application/json; charset=utf-8",
  "cache-control": "no-store"
};
function jsonResponse(status, body) {
  return new Response(JSON.stringify(body), { status, headers: JSON_HEADERS });
}
function errorResponse(status, code, message) {
  return jsonResponse(status, { ok: false, error: { code, message } });
}
async function readJsonObject(request, allowEmpty) {
  let text;
  try {
    text = await request.text();
  } catch {
    return { ok: false };
  }
  if (text.trim() === "") {
    return allowEmpty ? { ok: true, value: {} } : { ok: false };
  }
  let parsed;
  try {
    parsed = JSON.parse(text);
  } catch {
    return { ok: false };
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) return { ok: false };
  return { ok: true, value: parsed };
}
function normalizeSessionIds(raw) {
  if (!Array.isArray(raw)) return null;
  if (raw.length === 0 || raw.length > MAX_BATCH) return null;
  const seen = /* @__PURE__ */ new Set();
  const result = [];
  for (const value of raw) {
    if (typeof value !== "string" || value.length === 0 || value.length > 200) return null;
    if (!SAFE_SESSION_ID_PATTERN.test(value)) return null;
    if (seen.has(value)) continue;
    seen.add(value);
    result.push(value);
  }
  return result;
}
function normalizePlan(raw, sessionIds) {
  if (!Array.isArray(raw) || raw.length !== sessionIds.length) return null;
  const expected = new Set(sessionIds);
  const seen = /* @__PURE__ */ new Set();
  const plan = [];
  for (const value of raw) {
    if (typeof value !== "object" || value === null || Array.isArray(value)) return null;
    const entry = value;
    const sessionId = entry.sessionId;
    const bucketKey = entry.bucketKey;
    const level = entry.level;
    const action = entry.action;
    if (typeof sessionId !== "string" || !expected.has(sessionId) || seen.has(sessionId)) return null;
    if (typeof bucketKey !== "string" || bucketKey.length === 0) return null;
    if (level !== 1 && level !== 2 && level !== 3 && level !== 4 && level !== 5) return null;
    if (action !== "lossless" && action !== "digest" && action !== "record") return null;
    seen.add(sessionId);
    plan.push({ sessionId, bucketKey, level, action });
  }
  return seen.size === sessionIds.length ? plan : null;
}
function logInternal(ctx, label, error) {
  try {
    const detail = error instanceof Error ? error.message : String(error);
    ctx?.logger?.warn?.(`archive-compression: ${label}: ${detail}`);
  } catch {
  }
}
function registerRoutes(ctx, runtime) {
  const connection = ctx?.connection ?? (typeof ctx?.get === "function" ? ctx.get("connection") : void 0);
  const fetchRegistry = connection?.fetch;
  if (!fetchRegistry || typeof fetchRegistry.register !== "function") {
    try {
      ctx?.logger?.warn?.("archive-compression: connection.fetch \u4E0D\u53EF\u7528\uFF0C\u8DEF\u7531\u672A\u6CE8\u518C");
    } catch {
    }
    return;
  }
  const now = runtime.now ?? Date.now;
  const guardState = () => {
    const store = runtime.getStateStore();
    if (!store) return errorResponse(500, "INTERNAL", "\u72B6\u6001\u5B58\u50A8\u4E0D\u53EF\u7528");
    const runner = runtime.getRunner();
    if (!runner) return errorResponse(500, "INTERNAL", "\u72B6\u6001\u5B58\u50A8\u4E0D\u53EF\u7528");
    return { store, runner };
  };
  const register = (path, methods, handler) => {
    const dispose = fetchRegistry.register({
      path,
      methods,
      requestBody: "buffered",
      fetch: handler
    });
    const cleanup = () => {
      try {
        void Promise.resolve(dispose?.()).catch(() => void 0);
      } catch {
      }
    };
    if (typeof ctx?.effect === "function") {
      ctx.effect(() => cleanup, `archive-compression: route ${path}`);
    }
  };
  const handleStatus = async (_request) => {
    const guard = guardState();
    if (guard instanceof Response) return guard;
    try {
      const state = guard.store.get();
      const status = await buildStatus(ctx, { state, now: now(), config: runtime.getConfig(), warnings: runtime.warnings });
      return jsonResponse(200, status);
    } catch (error) {
      logInternal(ctx, "STATUS_FAILED", error);
      return errorResponse(500, "INTERNAL", "\u5185\u90E8\u9519\u8BEF");
    }
  };
  const handleScan = async (request) => {
    const guard = guardState();
    if (guard instanceof Response) return guard;
    const body = await readJsonObject(request, true);
    if (!body.ok) return errorResponse(400, "BAD_REQUEST", "\u8BF7\u6C42\u4F53\u5FC5\u987B\u662F JSON \u5BF9\u8C61");
    try {
      const state = guard.store.get();
      const result = await scanArchive(ctx, { state, now: now(), config: runtime.getConfig() });
      return jsonResponse(200, result);
    } catch (error) {
      logInternal(ctx, "SCAN_FAILED", error);
      return errorResponse(500, "INTERNAL", "\u5185\u90E8\u9519\u8BEF");
    }
  };
  const handleRun = async (request) => {
    const guard = guardState();
    if (guard instanceof Response) return guard;
    const body = await readJsonObject(request, false);
    if (!body.ok) return errorResponse(400, "BAD_REQUEST", "\u8BF7\u6C42\u4F53\u5FC5\u987B\u662F JSON \u5BF9\u8C61");
    if (body.value.confirm !== true) return errorResponse(400, "CONFIRM_REQUIRED", "\u9700\u8981\u786E\u8BA4\u540E\u624D\u80FD\u538B\u7F29\uFF08confirm: true\uFF09");
    const sessionIds = normalizeSessionIds(body.value.sessionIds);
    if (!sessionIds) return errorResponse(400, "INVALID_SESSION_IDS", `sessionIds \u5FC5\u987B\u4E3A 1\u2013${MAX_BATCH} \u4E2A\u975E\u7A7A\u5B57\u7B26\u4E32`);
    const force = body.value.force === true;
    let plan = null;
    if (!force && body.value.plan !== void 0) {
      plan = normalizePlan(body.value.plan, sessionIds);
      if (!plan) return errorResponse(400, "PLAN_REQUIRED", "\u624B\u52A8\u538B\u7F29\u8BA1\u5212\u4E0E sessionIds \u4E0D\u4E00\u81F4\u6216\u683C\u5F0F\u975E\u6CD5\uFF1B\u8BF7\u91CD\u65B0\u626B\u63CF\u9884\u89C8\u540E\u518D\u786E\u8BA4");
    }
    for (const sessionId of sessionIds) {
      const live = liveProtection(ctx, sessionId);
      if (!live.trusted) {
        logInternal(ctx, "RUN_LIVE_GUARD", live.error ?? "\u65E0\u6CD5\u8BC1\u660E\u4F1A\u8BDD\u975E live");
        return errorResponse(500, "INTERNAL", "\u5185\u90E8\u9519\u8BEF");
      }
    }
    const settings = readSettings(ctx, runtime.getConfig());
    if (settings.compressionEnabled !== true || !zstdAvailable()) {
      return errorResponse(409, "DISABLED", settings.compressionEnabled !== true ? "\u5F52\u6863\u538B\u7F29\u5DF2\u5173\u95ED" : "\u5F53\u524D Node \u8FD0\u884C\u65F6\u4E0D\u652F\u6301 zstd");
    }
    try {
      if (guard.runner.isRunning()) return errorResponse(409, "JOB_RUNNING", "\u5DF2\u6709\u538B\u7F29\u4EFB\u52A1\u5728\u8FD0\u884C");
      await guard.runner.recoverBeforeRun();
      const startedAt = now();
      if (!force && plan) {
        const scan = await scanArchive(ctx, { state: guard.store.get(), now: startedAt, config: runtime.getConfig() });
        if (scan.disabled) return errorResponse(409, "DISABLED", scan.disabledReason === "COMPRESSION_DISABLED" ? "\u5F52\u6863\u538B\u7F29\u5DF2\u5173\u95ED" : "\u5F53\u524D Node \u8FD0\u884C\u65F6\u4E0D\u652F\u6301 zstd");
        const byId = new Map(scan.candidates.map((candidate) => [candidate.sessionId, candidate]));
        for (const planned of plan) {
          const current = byId.get(planned.sessionId);
          if (!current || current.bucketKey !== planned.bucketKey || current.level !== planned.level || current.action !== planned.action) {
            return errorResponse(409, "PLAN_CHANGED", "\u626B\u63CF\u786E\u8BA4\u540E\u8BA1\u5212\u5DF2\u53D8\u5316\uFF08\u65F6\u95F4\u5206\u6876/\u5185\u5BB9/\u6A21\u578B\u72B6\u6001\uFF09\uFF0C\u8BF7\u91CD\u65B0\u626B\u63CF\u786E\u8BA4");
          }
        }
      }
      const started = await guard.runner.start({ trigger: "manual", sessionIds, force, fixedNow: startedAt });
      const job = started.job;
      return jsonResponse(202, { ok: true, job });
    } catch (error) {
      if (error instanceof JobRunningError) return errorResponse(409, "JOB_RUNNING", "\u5DF2\u6709\u538B\u7F29\u4EFB\u52A1\u5728\u8FD0\u884C");
      logInternal(ctx, "RUN_FAILED", error);
      return errorResponse(500, "INTERNAL", "\u5185\u90E8\u9519\u8BEF");
    }
  };
  const handleSweep = async (request) => {
    const guard = guardState();
    if (guard instanceof Response) return guard;
    const body = await readJsonObject(request, false);
    if (!body.ok) return errorResponse(400, "BAD_REQUEST", "\u8BF7\u6C42\u4F53\u5FC5\u987B\u662F JSON \u5BF9\u8C61");
    if (body.value.confirm !== true) return errorResponse(400, "CONFIRM_REQUIRED", "\u9700\u8981\u786E\u8BA4\u540E\u624D\u80FD\u6267\u884C\u81EA\u52A8\u5F52\u6863\u68C0\u67E5\uFF08confirm: true\uFF09");
    try {
      if (guard.runner.isRunning()) return errorResponse(409, "JOB_RUNNING", "\u5DF2\u6709\u538B\u7F29\u4EFB\u52A1\u5728\u8FD0\u884C");
      await guard.runner.recoverBeforeRun();
      const result = await runSweep(ctx, guard.store, {
        now: now(),
        config: runtime.getConfig(),
        warnings: runtime.warnings,
        unarchiving: runtime.unarchiving,
        source: "manual"
      });
      return jsonResponse(200, { ok: true, result });
    } catch (error) {
      logInternal(ctx, "SWEEP_FAILED", error);
      return errorResponse(500, "INTERNAL", "\u5185\u90E8\u9519\u8BEF");
    }
  };
  const handleRestore = async (request) => {
    const guard = guardState();
    if (guard instanceof Response) return guard;
    const body = await readJsonObject(request, false);
    if (!body.ok) return errorResponse(400, "BAD_REQUEST", "\u8BF7\u6C42\u4F53\u5FC5\u987B\u662F JSON \u5BF9\u8C61");
    if (body.value.confirm !== true) return errorResponse(400, "CONFIRM_REQUIRED", "\u9700\u8981\u786E\u8BA4\u540E\u624D\u80FD\u6062\u590D\u5907\u4EFD\uFF08confirm: true\uFF09");
    const sessionId = body.value.sessionId;
    if (typeof sessionId !== "string" || sessionId.length === 0 || sessionId.length > 200 || !SAFE_SESSION_ID_PATTERN.test(sessionId)) {
      return errorResponse(400, "INVALID_SESSION_IDS", "sessionId \u975E\u6CD5");
    }
    try {
      if (guard.runner.isRunning()) return errorResponse(409, "JOB_RUNNING", "\u5DF2\u6709\u538B\u7F29\u4EFB\u52A1\u5728\u8FD0\u884C");
      await guard.runner.recoverBeforeRun();
      const result = await restoreSessionFromBackup(ctx, guard.store, sessionId, { now: now() });
      if (!result.ok) return errorResponse(409, result.code, result.message);
      return jsonResponse(200, { ok: true, result });
    } catch (error) {
      logInternal(ctx, "RESTORE_FAILED", error);
      return errorResponse(500, "RESTORE_FAILED", "\u6062\u590D\u5907\u4EFD\u5931\u8D25");
    }
  };
  const handleSession = async (request) => {
    const guard = guardState();
    if (guard instanceof Response) return guard;
    let id = null;
    try {
      id = new URL(request.url).searchParams.get("id");
    } catch {
      id = null;
    }
    if (typeof id !== "string" || id.trim() === "") return errorResponse(400, "BAD_REQUEST", "\u7F3A\u5C11\u4F1A\u8BDD id");
    try {
      const state = guard.store.get();
      const detail = await buildSessionDetail(ctx, { state, config: runtime.getConfig() }, id);
      if (!detail) return errorResponse(404, "NOT_FOUND", "\u4F1A\u8BDD\u4E0D\u5B58\u5728");
      return jsonResponse(200, { ok: true, session: detail });
    } catch (error) {
      logInternal(ctx, "SESSION_FAILED", error);
      return errorResponse(500, "INTERNAL", "\u5185\u90E8\u9519\u8BEF");
    }
  };
  register(API_PATHS.status, ["GET"], handleStatus);
  register(API_PATHS.scan, ["POST"], handleScan);
  register(API_PATHS.run, ["POST"], handleRun);
  register(API_PATHS.session, ["GET"], handleSession);
  register(API_PATHS.sweep, ["POST"], handleSweep);
  register(API_PATHS.restore, ["POST"], handleRestore);
}
export {
  ServiceUnavailableError,
  errorResponse,
  jsonResponse,
  registerRoutes
};

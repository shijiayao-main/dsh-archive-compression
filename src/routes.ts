// Host 路由（ctx.connection.fetch.register ×6，仅 owner；P26）。
import { API_PATHS, MAX_BATCH, SAFE_SESSION_ID_PATTERN, type RunJob, type RunPlanEntry } from "./contracts.js";
import { zstdAvailable } from "./session-log.js";
import { buildSessionDetail, buildStatus, liveProtection, readSettings, scanArchive, ServiceUnavailableError } from "./scanner.js";
import { JobRunningError, restoreSessionFromBackup, type JobRunner } from "./compressor.js";
import { runSweep } from "./auto-archive.js";
import type { StateStore } from "./state.js";

export interface RoutesRuntime {
  getStateStore(): StateStore | null;
  getConfig(): any;
  getRunner(): JobRunner | null;
  readonly warnings: string[];
  readonly unarchiving?: Set<string>;
  now?: () => number;
}

const JSON_HEADERS = {
  "content-type": "application/json; charset=utf-8",
  "cache-control": "no-store",
};

export function jsonResponse(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), { status, headers: JSON_HEADERS });
}

export function errorResponse(status: number, code: string, message: string): Response {
  return jsonResponse(status, { ok: false, error: { code, message } });
}

type BodyRead = { ok: true; value: Record<string, unknown> } | { ok: false };

async function readJsonObject(request: Request, allowEmpty: boolean): Promise<BodyRead> {
  let text: string;
  try {
    text = await request.text();
  } catch {
    return { ok: false };
  }
  if (text.trim() === "") {
    return allowEmpty ? { ok: true, value: {} } : { ok: false };
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return { ok: false };
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) return { ok: false };
  return { ok: true, value: parsed as Record<string, unknown> };
}

function normalizeSessionIds(raw: unknown): string[] | null {
  if (!Array.isArray(raw)) return null;
  if (raw.length === 0 || raw.length > MAX_BATCH) return null;
  const seen = new Set<string>();
  const result: string[] = [];
  for (const value of raw) {
    if (typeof value !== "string" || value.length === 0 || value.length > 200) return null;
    if (!SAFE_SESSION_ID_PATTERN.test(value)) return null;
    if (seen.has(value)) continue;
    seen.add(value);
    result.push(value);
  }
  return result;
}

function normalizePlan(raw: unknown, sessionIds: readonly string[]): RunPlanEntry[] | null {
  if (!Array.isArray(raw) || raw.length !== sessionIds.length) return null;
  const expected = new Set(sessionIds);
  const seen = new Set<string>();
  const plan: RunPlanEntry[] = [];
  for (const value of raw) {
    if (typeof value !== "object" || value === null || Array.isArray(value)) return null;
    const entry = value as Record<string, unknown>;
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

function logInternal(ctx: any, label: string, error: unknown): void {
  try {
    const detail = error instanceof Error ? error.message : String(error);
    ctx?.logger?.warn?.(`archive-compression: ${label}: ${detail}`);
  } catch {
    // ignore
  }
}

export function registerRoutes(ctx: any, runtime: RoutesRuntime): void {
  const connection = ctx?.connection ?? (typeof ctx?.get === "function" ? ctx.get("connection") : undefined);
  const fetchRegistry = connection?.fetch;
  if (!fetchRegistry || typeof fetchRegistry.register !== "function") {
    try {
      ctx?.logger?.warn?.("archive-compression: connection.fetch 不可用，路由未注册");
    } catch {
      // ignore
    }
    return;
  }
  const now = runtime.now ?? Date.now;
  const guardState = (): { store: StateStore; runner: JobRunner } | Response => {
    const store = runtime.getStateStore();
    if (!store) return errorResponse(500, "INTERNAL", "状态存储不可用");
    const runner = runtime.getRunner();
    if (!runner) return errorResponse(500, "INTERNAL", "状态存储不可用");
    return { store, runner };
  };

  const register = (path: string, methods: string[], handler: (request: Request) => Promise<Response>): void => {
    const dispose = fetchRegistry.register({
      path,
      methods,
      requestBody: "buffered",
      fetch: handler,
    });
    const cleanup = () => {
      try {
        void Promise.resolve(dispose?.()).catch(() => undefined);
      } catch {
        // ignore
      }
    };
    if (typeof ctx?.effect === "function") {
      ctx.effect(() => cleanup, `archive-compression: route ${path}`);
    }
  };

  const handleStatus = async (_request: Request): Promise<Response> => {
    const guard = guardState();
    if (guard instanceof Response) return guard;
    try {
      const state = guard.store.get();
      const status = await buildStatus(ctx, { state, now: now(), config: runtime.getConfig(), warnings: runtime.warnings });
      return jsonResponse(200, status);
    } catch (error) {
      logInternal(ctx, "STATUS_FAILED", error);
      return errorResponse(500, "INTERNAL", "内部错误");
    }
  };

  const handleScan = async (request: Request): Promise<Response> => {
    const guard = guardState();
    if (guard instanceof Response) return guard;
    const body = await readJsonObject(request, true);
    if (!body.ok) return errorResponse(400, "BAD_REQUEST", "请求体必须是 JSON 对象");
    try {
      const state = guard.store.get();
      const result = await scanArchive(ctx, { state, now: now(), config: runtime.getConfig() });
      return jsonResponse(200, result);
    } catch (error) {
      logInternal(ctx, "SCAN_FAILED", error);
      return errorResponse(500, "INTERNAL", "内部错误");
    }
  };

  const handleRun = async (request: Request): Promise<Response> => {
    const guard = guardState();
    if (guard instanceof Response) return guard;
    const body = await readJsonObject(request, false);
    if (!body.ok) return errorResponse(400, "BAD_REQUEST", "请求体必须是 JSON 对象");
    if (body.value.confirm !== true) return errorResponse(400, "CONFIRM_REQUIRED", "需要确认后才能压缩（confirm: true）");
    const sessionIds = normalizeSessionIds(body.value.sessionIds);
    if (!sessionIds) return errorResponse(400, "INVALID_SESSION_IDS", `sessionIds 必须为 1–${MAX_BATCH} 个非空字符串`);
    const force = body.value.force === true;
    let plan: RunPlanEntry[] | null = null;
    if (!force && body.value.plan !== undefined) {
      plan = normalizePlan(body.value.plan, sessionIds);
      if (!plan) return errorResponse(400, "PLAN_REQUIRED", "手动压缩计划与 sessionIds 不一致或格式非法；请重新扫描预览后再确认");
    }
    // 入口任何恢复/建 job 之前：live 保护三态不可信 → 500，不创建 job、不写 state（F-01）。
    for (const sessionId of sessionIds) {
      const live = liveProtection(ctx, sessionId);
      if (!live.trusted) {
        logInternal(ctx, "RUN_LIVE_GUARD", live.error ?? "无法证明会话非 live");
        return errorResponse(500, "INTERNAL", "内部错误");
      }
    }
    const settings = readSettings(ctx, runtime.getConfig());
    if (settings.compressionEnabled !== true || !zstdAvailable()) {
      return errorResponse(409, "DISABLED", settings.compressionEnabled !== true ? "归档压缩已关闭" : "当前 Node 运行时不支持 zstd");
    }
    try {
      // 先做同步单飞检查；繁忙直接 409，不执行恢复、不改活动 job（F-04）。
      if (guard.runner.isRunning()) return errorResponse(409, "JOB_RUNNING", "已有压缩任务在运行");
      await guard.runner.recoverBeforeRun();
      const startedAt = now();
      if (!force && plan) {
        // 重新扫描并与确认计划逐项比对：跨过年龄阈值/内容变化/模型可用性变化都要求重新确认。
        // 旧客户端不带 plan 时仍以固定 startedAt 执行，避免确认到执行之间跨阈值导致计划漂移；
        // 设置页始终携带 plan，走严格校验路径。
        const scan = await scanArchive(ctx, { state: guard.store.get(), now: startedAt, config: runtime.getConfig() });
        if (scan.disabled) return errorResponse(409, "DISABLED", scan.disabledReason === "COMPRESSION_DISABLED" ? "归档压缩已关闭" : "当前 Node 运行时不支持 zstd");
        const byId = new Map(scan.candidates.map((candidate) => [candidate.sessionId, candidate]));
        for (const planned of plan) {
          const current = byId.get(planned.sessionId);
          if (!current || current.bucketKey !== planned.bucketKey || current.level !== planned.level || current.action !== planned.action) {
            return errorResponse(409, "PLAN_CHANGED", "扫描确认后计划已变化（时间分桶/内容/模型状态），请重新扫描确认");
          }
        }
      }
      const started = await guard.runner.start({ trigger: "manual", sessionIds, force, fixedNow: startedAt });
      const job: RunJob = started.job;
      return jsonResponse(202, { ok: true, job });
    } catch (error) {
      if (error instanceof JobRunningError) return errorResponse(409, "JOB_RUNNING", "已有压缩任务在运行");
      logInternal(ctx, "RUN_FAILED", error);
      return errorResponse(500, "INTERNAL", "内部错误");
    }
  };

  const handleSweep = async (request: Request): Promise<Response> => {
    const guard = guardState();
    if (guard instanceof Response) return guard;
    const body = await readJsonObject(request, false);
    if (!body.ok) return errorResponse(400, "BAD_REQUEST", "请求体必须是 JSON 对象");
    if (body.value.confirm !== true) return errorResponse(400, "CONFIRM_REQUIRED", "需要确认后才能执行自动归档检查（confirm: true）");
    try {
      if (guard.runner.isRunning()) return errorResponse(409, "JOB_RUNNING", "已有压缩任务在运行");
      await guard.runner.recoverBeforeRun();
      const result = await runSweep(ctx, guard.store, {
        now: now(),
        config: runtime.getConfig(),
        warnings: runtime.warnings,
        unarchiving: runtime.unarchiving,
        source: "manual",
      });
      return jsonResponse(200, { ok: true, result });
    } catch (error) {
      logInternal(ctx, "SWEEP_FAILED", error);
      return errorResponse(500, "INTERNAL", "内部错误");
    }
  };

  const handleRestore = async (request: Request): Promise<Response> => {
    const guard = guardState();
    if (guard instanceof Response) return guard;
    const body = await readJsonObject(request, false);
    if (!body.ok) return errorResponse(400, "BAD_REQUEST", "请求体必须是 JSON 对象");
    if (body.value.confirm !== true) return errorResponse(400, "CONFIRM_REQUIRED", "需要确认后才能恢复备份（confirm: true）");
    const sessionId = body.value.sessionId;
    if (typeof sessionId !== "string" || sessionId.length === 0 || sessionId.length > 200 || !SAFE_SESSION_ID_PATTERN.test(sessionId)) {
      return errorResponse(400, "INVALID_SESSION_IDS", "sessionId 非法");
    }
    try {
      if (guard.runner.isRunning()) return errorResponse(409, "JOB_RUNNING", "已有压缩任务在运行");
      await guard.runner.recoverBeforeRun();
      const result = await restoreSessionFromBackup(ctx, guard.store, sessionId, { now: now() });
      if (!result.ok) return errorResponse(409, result.code, result.message);
      return jsonResponse(200, { ok: true, result });
    } catch (error) {
      logInternal(ctx, "RESTORE_FAILED", error);
      return errorResponse(500, "RESTORE_FAILED", "恢复备份失败");
    }
  };

  const handleSession = async (request: Request): Promise<Response> => {
    const guard = guardState();
    if (guard instanceof Response) return guard;
    let id: string | null = null;
    try {
      id = new URL(request.url).searchParams.get("id");
    } catch {
      id = null;
    }
    if (typeof id !== "string" || id.trim() === "") return errorResponse(400, "BAD_REQUEST", "缺少会话 id");
    try {
      const state = guard.store.get();
      const detail = await buildSessionDetail(ctx, { state, config: runtime.getConfig() }, id);
      if (!detail) return errorResponse(404, "NOT_FOUND", "会话不存在");
      return jsonResponse(200, { ok: true, session: detail });
    } catch (error) {
      logInternal(ctx, "SESSION_FAILED", error);
      return errorResponse(500, "INTERNAL", "内部错误");
    }
  };

  register(API_PATHS.status, ["GET"], handleStatus);
  register(API_PATHS.scan, ["POST"], handleScan);
  register(API_PATHS.run, ["POST"], handleRun);
  register(API_PATHS.session, ["GET"], handleSession);
  register(API_PATHS.sweep, ["POST"], handleSweep);
  register(API_PATHS.restore, ["POST"], handleRestore);
}

export { ServiceUnavailableError };

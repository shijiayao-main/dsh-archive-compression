// 官方读取校验 + 投影缓存失效/重建（P31）。
import { readFile } from "node:fs/promises";
import {
  PLUGIN_RECORD_TYPE,
  WARNING_CODES,
  type Digest,
  type Level,
} from "./contracts.js";
import { renderDigestText, sha256Hex } from "./digest.js";
import { archiveDigestRecordOf, decodeSessionLog } from "./session-log.js";

function service(ctx: any, name: string): any {
  try {
    return typeof ctx?.get === "function" ? ctx.get(name) : ctx?.[name];
  } catch {
    return undefined;
  }
}

function logWarn(ctx: any, code: string, detail?: string): void {
  const message = detail ? `${code}: ${detail}` : code;
  try {
    ctx?.logger?.warn?.(`archive-compression: ${message}`);
  } catch {
    // 日志失败不影响流程
  }
}

export interface ProjectionRefreshResult {
  readonly invalidated: boolean;
  readonly rebuilt: boolean;
  readonly warnings: string[];
}

export async function invalidateProjectionCache(ctx: any, sessionId: string): Promise<{ invalidated: boolean; warnings: string[] }> {
  const warnings: string[] = [];
  const cache = service(ctx, "sessionProjectionCache");
  if (cache && typeof cache.requireTable === "function") {
    try {
      await cache.requireTable().delete(sessionId);
      return { invalidated: true, warnings };
    } catch (error) {
      warnings.push(WARNING_CODES.projectionCacheInvalidateFailed);
      logWarn(ctx, WARNING_CODES.projectionCacheInvalidateFailed, errorText(error));
      return { invalidated: false, warnings };
    }
  }
  return { invalidated: false, warnings };
}

export async function rebuildProjectionCache(ctx: any, sessionId: string): Promise<{ rebuilt: boolean; warnings: string[] }> {
  const warnings: string[] = [];
  const cache = service(ctx, "sessionProjectionCache");
  const sessionData = service(ctx, "sessionData");
  if (!cache || typeof cache.write !== "function" || !sessionData || typeof sessionData.open !== "function") {
    warnings.push(WARNING_CODES.projectionCacheUnavailable);
    logWarn(ctx, WARNING_CODES.projectionCacheUnavailable);
    return { rebuilt: false, warnings };
  }
  try {
    const data = await sessionData.open(sessionId, { mode: "read" });
    await cache.write({
      id: sessionId,
      header: data.header,
      inheritedEventCount: data.inheritedEventCount,
      readonlyView: () => data,
    });
    return { rebuilt: true, warnings };
  } catch (error) {
    warnings.push(WARNING_CODES.projectionCacheRebuildFailed);
    logWarn(ctx, WARNING_CODES.projectionCacheRebuildFailed, errorText(error));
    return { rebuilt: false, warnings };
  }
}

export async function refreshProjectionCache(ctx: any, sessionId: string): Promise<ProjectionRefreshResult> {
  const invalidation = await invalidateProjectionCache(ctx, sessionId);
  const rebuild = await rebuildProjectionCache(ctx, sessionId);
  return { invalidated: invalidation.invalidated, rebuilt: rebuild.rebuilt, warnings: [...invalidation.warnings, ...rebuild.warnings] };
}

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

// ---------------------------------------------------------------------------
// 官方读取校验（§6.3-9）
// ---------------------------------------------------------------------------

export interface ValidateRewrittenInput {
  readonly sessionId: string;
  readonly kind: "lossless" | "digest";
  readonly targetPlainHash: string;
  readonly expectedEventCount?: number;
  readonly expectedTitle?: string;
  readonly expectedDigestText?: string;
  readonly expectedActivityAt?: number;
  readonly targetPath?: string;
}

export interface ValidationResult {
  readonly ok: boolean;
  readonly error?: string;
}

async function readViaSessionData(ctx: any, sessionId: string): Promise<{ header: any; events: readonly any[]; inheritedEventCount: number } | null> {
  const sessionData = service(ctx, "sessionData");
  if (!sessionData || typeof sessionData.open !== "function") return null;
  const data = await sessionData.open(sessionId, { mode: "read" });
  let events: readonly any[] = [];
  if (Array.isArray((data as any).events)) events = (data as any).events;
  else if (typeof data.snapshotEvents === "function") events = data.snapshotEvents();
  else if (typeof data.readEvents === "function") events = await data.readEvents();
  else if (typeof (data as any).read === "function") {
    const readResult = await (data as any).read(0);
    events = Array.isArray(readResult?.events) ? readResult.events : [];
  }
  return { header: data.header, events, inheritedEventCount: typeof (data as any).inheritedEventCount === "number" ? (data as any).inheritedEventCount : 0 };
}

async function readViaSessionPersistence(ctx: any, sessionId: string): Promise<{ header: any; events: readonly any[]; inheritedEventCount: number }> {
  const persistence = service(ctx, "sessionPersistence");
  if (!persistence || typeof persistence.open !== "function") throw new Error("sessionPersistence 不可用");
  const handle = await persistence.open(sessionId, "read");
  try {
    const { events } = await handle.read(0);
    return { header: handle.header, events, inheritedEventCount: handle.inheritedEventCount };
  } finally {
    await handle.close?.();
  }
}

export async function validateRewrittenLog(ctx: any, input: ValidateRewrittenInput): Promise<ValidationResult> {
  try {
    // 1) 官方读取（优先 sessionData，回退 sessionPersistence）
    let header: any;
    let events: readonly any[] = [];
    let inheritedEventCount = 0;
    let official = false;
    try {
      const viaData = await readViaSessionData(ctx, input.sessionId);
      if (viaData) {
        header = viaData.header;
        events = viaData.events;
        inheritedEventCount = viaData.inheritedEventCount;
        official = true;
      }
    } catch (error) {
      throw new Error(`sessionData 读取失败：${errorText(error)}`);
    }
    if (!official) {
      const viaPersistence = await readViaSessionPersistence(ctx, input.sessionId);
      header = viaPersistence.header;
      events = viaPersistence.events;
      inheritedEventCount = viaPersistence.inheritedEventCount;
      official = true;
    }
    if (!official) throw new Error("没有可用的官方读取器");
    if (header?.id !== input.sessionId) return { ok: false, error: "header.id 不匹配" };
    if (header?.version !== 4) return { ok: false, error: "header.version 不是 v4" };
    if (header?.isSeeded === true) return { ok: false, error: "header.isSeeded 为 true" };
    if (inheritedEventCount !== 0) return { ok: false, error: "inheritedEventCount 非 0" };

    // 2) 原始字节层面的明文哈希校验（可选：targetPath 可用时）
    let decodedPlainHash: string | null = null;
    if (typeof input.targetPath === "string" && input.targetPath.length > 0) {
      const bytes = await readFile(input.targetPath);
      const decoded = decodeSessionLog(bytes);
      decodedPlainHash = sha256Hex(decoded.plain);
      if (decodedPlainHash !== input.targetPlainHash) return { ok: false, error: "新日志明文哈希不匹配" };
    }

    if (input.kind === "lossless") {
      if (typeof input.expectedEventCount === "number" && events.length !== input.expectedEventCount) {
        return { ok: false, error: `L1 事件数不一致：${events.length} != ${input.expectedEventCount}` };
      }
      return { ok: true };
    }

    // 3) L2–L5 三事件结构
    if (events.length !== 3) return { ok: false, error: `摘要日志事件数不为 3：${events.length}` };
    const [message, titleEvent, recordEvent] = events as any[];
    if (message?.type !== "user/message" || message?.seq !== 0) return { ok: false, error: "seq0 不是 user/message" };
    if (message?.data?.source?.kind !== "user") return { ok: false, error: "摘要 user/message 的 source.kind 不是 user" };
    const text = Array.isArray(message?.data?.content)
      ? message.data.content.filter((block: any) => block?.type === "text").map((block: any) => block.text).join("")
      : "";
    if (typeof input.expectedDigestText === "string" && text !== input.expectedDigestText) {
      return { ok: false, error: "摘要正文不匹配" };
    }
    if (!text.startsWith("【归档压缩摘要】")) return { ok: false, error: "摘要正文缺少固定前缀" };
    if (typeof input.expectedActivityAt === "number" && message?.time !== input.expectedActivityAt) {
      return { ok: false, error: "摘要消息 time 不是 activityAt" };
    }
    if (titleEvent?.type !== "session/title" || titleEvent?.seq !== 1) return { ok: false, error: "seq1 不是 session/title" };
    if (Array.isArray(titleEvent?.data?.messageSeqs) && titleEvent.data.messageSeqs.length !== 0) {
      return { ok: false, error: "session/title messageSeqs 必须为空" };
    }
    if (titleEvent?.data?.source?.kind !== "user") return { ok: false, error: "session/title source.kind 不是 user" };
    if (typeof input.expectedTitle === "string" && titleEvent?.data?.title !== input.expectedTitle) {
      return { ok: false, error: "标题事件标题不匹配" };
    }
    if (recordEvent?.type !== PLUGIN_RECORD_TYPE || recordEvent?.seq !== 2 || recordEvent?.ignorable !== true) {
      return { ok: false, error: "seq2 不是 ignorable plugin 记录" };
    }
    if (!archiveDigestRecordOf(recordEvent)) return { ok: false, error: "插件记录不可读" };
    if (recordEvent.data.sessionId !== input.sessionId) return { ok: false, error: "插件记录 sessionId 不匹配" };
    return { ok: true };
  } catch (error) {
    return { ok: false, error: errorText(error) };
  }
}

export function expectedDigestTextOf(digest: Digest, level: Level): string {
  return renderDigestText(digest, level);
}

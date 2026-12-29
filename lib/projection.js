import { readFile } from "node:fs/promises";
import {
  PLUGIN_RECORD_TYPE,
  WARNING_CODES
} from "./contracts.js";
import { renderDigestText, sha256Hex } from "./digest.js";
import { archiveDigestRecordOf, decodeSessionLog } from "./session-log.js";
function service(ctx, name) {
  try {
    return typeof ctx?.get === "function" ? ctx.get(name) : ctx?.[name];
  } catch {
    return void 0;
  }
}
function logWarn(ctx, code, detail) {
  const message = detail ? `${code}: ${detail}` : code;
  try {
    ctx?.logger?.warn?.(`archive-compression: ${message}`);
  } catch {
  }
}
async function invalidateProjectionCache(ctx, sessionId) {
  const warnings = [];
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
async function rebuildProjectionCache(ctx, sessionId) {
  const warnings = [];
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
      readonlyView: () => data
    });
    return { rebuilt: true, warnings };
  } catch (error) {
    warnings.push(WARNING_CODES.projectionCacheRebuildFailed);
    logWarn(ctx, WARNING_CODES.projectionCacheRebuildFailed, errorText(error));
    return { rebuilt: false, warnings };
  }
}
async function refreshProjectionCache(ctx, sessionId) {
  const invalidation = await invalidateProjectionCache(ctx, sessionId);
  const rebuild = await rebuildProjectionCache(ctx, sessionId);
  return { invalidated: invalidation.invalidated, rebuilt: rebuild.rebuilt, warnings: [...invalidation.warnings, ...rebuild.warnings] };
}
function errorText(error) {
  return error instanceof Error ? error.message : String(error);
}
async function readViaSessionData(ctx, sessionId) {
  const sessionData = service(ctx, "sessionData");
  if (!sessionData || typeof sessionData.open !== "function") return null;
  const data = await sessionData.open(sessionId, { mode: "read" });
  let events = [];
  if (Array.isArray(data.events)) events = data.events;
  else if (typeof data.snapshotEvents === "function") events = data.snapshotEvents();
  else if (typeof data.readEvents === "function") events = await data.readEvents();
  else if (typeof data.read === "function") {
    const readResult = await data.read(0);
    events = Array.isArray(readResult?.events) ? readResult.events : [];
  }
  return { header: data.header, events, inheritedEventCount: typeof data.inheritedEventCount === "number" ? data.inheritedEventCount : 0 };
}
async function readViaSessionPersistence(ctx, sessionId) {
  const persistence = service(ctx, "sessionPersistence");
  if (!persistence || typeof persistence.open !== "function") throw new Error("sessionPersistence \u4E0D\u53EF\u7528");
  const handle = await persistence.open(sessionId, "read");
  try {
    const { events } = await handle.read(0);
    return { header: handle.header, events, inheritedEventCount: handle.inheritedEventCount };
  } finally {
    await handle.close?.();
  }
}
async function validateRewrittenLog(ctx, input) {
  try {
    let header;
    let events = [];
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
      throw new Error(`sessionData \u8BFB\u53D6\u5931\u8D25\uFF1A${errorText(error)}`);
    }
    if (!official) {
      const viaPersistence = await readViaSessionPersistence(ctx, input.sessionId);
      header = viaPersistence.header;
      events = viaPersistence.events;
      inheritedEventCount = viaPersistence.inheritedEventCount;
      official = true;
    }
    if (!official) throw new Error("\u6CA1\u6709\u53EF\u7528\u7684\u5B98\u65B9\u8BFB\u53D6\u5668");
    if (header?.id !== input.sessionId) return { ok: false, error: "header.id \u4E0D\u5339\u914D" };
    if (header?.version !== 4) return { ok: false, error: "header.version \u4E0D\u662F v4" };
    if (header?.isSeeded === true) return { ok: false, error: "header.isSeeded \u4E3A true" };
    if (inheritedEventCount !== 0) return { ok: false, error: "inheritedEventCount \u975E 0" };
    let decodedPlainHash = null;
    if (typeof input.targetPath === "string" && input.targetPath.length > 0) {
      const bytes = await readFile(input.targetPath);
      const decoded = decodeSessionLog(bytes);
      decodedPlainHash = sha256Hex(decoded.plain);
      if (decodedPlainHash !== input.targetPlainHash) return { ok: false, error: "\u65B0\u65E5\u5FD7\u660E\u6587\u54C8\u5E0C\u4E0D\u5339\u914D" };
    }
    if (input.kind === "lossless") {
      if (typeof input.expectedEventCount === "number" && events.length !== input.expectedEventCount) {
        return { ok: false, error: `L1 \u4E8B\u4EF6\u6570\u4E0D\u4E00\u81F4\uFF1A${events.length} != ${input.expectedEventCount}` };
      }
      return { ok: true };
    }
    if (events.length !== 3) return { ok: false, error: `\u6458\u8981\u65E5\u5FD7\u4E8B\u4EF6\u6570\u4E0D\u4E3A 3\uFF1A${events.length}` };
    const [message, titleEvent, recordEvent] = events;
    if (message?.type !== "user/message" || message?.seq !== 0) return { ok: false, error: "seq0 \u4E0D\u662F user/message" };
    if (message?.data?.source?.kind !== "user") return { ok: false, error: "\u6458\u8981 user/message \u7684 source.kind \u4E0D\u662F user" };
    const text = Array.isArray(message?.data?.content) ? message.data.content.filter((block) => block?.type === "text").map((block) => block.text).join("") : "";
    if (typeof input.expectedDigestText === "string" && text !== input.expectedDigestText) {
      return { ok: false, error: "\u6458\u8981\u6B63\u6587\u4E0D\u5339\u914D" };
    }
    if (!text.startsWith("\u3010\u5F52\u6863\u538B\u7F29\u6458\u8981\u3011")) return { ok: false, error: "\u6458\u8981\u6B63\u6587\u7F3A\u5C11\u56FA\u5B9A\u524D\u7F00" };
    if (typeof input.expectedActivityAt === "number" && message?.time !== input.expectedActivityAt) {
      return { ok: false, error: "\u6458\u8981\u6D88\u606F time \u4E0D\u662F activityAt" };
    }
    if (titleEvent?.type !== "session/title" || titleEvent?.seq !== 1) return { ok: false, error: "seq1 \u4E0D\u662F session/title" };
    if (Array.isArray(titleEvent?.data?.messageSeqs) && titleEvent.data.messageSeqs.length !== 0) {
      return { ok: false, error: "session/title messageSeqs \u5FC5\u987B\u4E3A\u7A7A" };
    }
    if (titleEvent?.data?.source?.kind !== "user") return { ok: false, error: "session/title source.kind \u4E0D\u662F user" };
    if (typeof input.expectedTitle === "string" && titleEvent?.data?.title !== input.expectedTitle) {
      return { ok: false, error: "\u6807\u9898\u4E8B\u4EF6\u6807\u9898\u4E0D\u5339\u914D" };
    }
    if (recordEvent?.type !== PLUGIN_RECORD_TYPE || recordEvent?.seq !== 2 || recordEvent?.ignorable !== true) {
      return { ok: false, error: "seq2 \u4E0D\u662F ignorable plugin \u8BB0\u5F55" };
    }
    if (!archiveDigestRecordOf(recordEvent)) return { ok: false, error: "\u63D2\u4EF6\u8BB0\u5F55\u4E0D\u53EF\u8BFB" };
    if (recordEvent.data.sessionId !== input.sessionId) return { ok: false, error: "\u63D2\u4EF6\u8BB0\u5F55 sessionId \u4E0D\u5339\u914D" };
    return { ok: true };
  } catch (error) {
    return { ok: false, error: errorText(error) };
  }
}
function expectedDigestTextOf(digest, level) {
  return renderDigestText(digest, level);
}
export {
  expectedDigestTextOf,
  invalidateProjectionCache,
  rebuildProjectionCache,
  refreshProjectionCache,
  validateRewrittenLog
};

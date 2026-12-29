// Official DSH reader helpers (O4): the real JSONL persistence provider mounted
// under a bare Cordis Context plus the official session format catalog with
// `validation: "current"` / `recovery: "strict"` (preflight P4/P21, Q6 F18).
import { Context } from "@deepseek-ai/cordis";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { decodeSessionLog } from "./fake-host.mjs";

export async function mountOfficialJsonl(sessionsRoot) {
  const jsonl = await import("@deepseek-ai/dsh-session-persistence-jsonl");
  const ctx = new Context();
  await ctx.plugin(jsonl, { root: sessionsRoot });
  return { ctx, service: ctx.sessionPersistence, plugin: jsonl };
}

/** Strict official format-catalog validation of a parsed header + events. */
export async function catalogValidate(header, events) {
  const { sessionFormatCatalog } = await import("@deepseek-ai/dsh-session-format-catalog");
  const read = sessionFormatCatalog.readHeader(header);
  if (read.status !== "current") {
    throw new Error(`sessionFormatCatalog.readHeader status=${read.status} (storedVersion=${read.storedVersion}, target=${read.targetVersion})`);
  }
  const restore = sessionFormatCatalog.createRestore(header, { recovery: "strict", validation: "current" });
  for (const event of events) restore.decodeRow(event);
  const artifact = restore.finish();
  return { read, artifact };
}

/** Strict catalog validation of raw .zstd session log bytes. */
export async function catalogValidateBytes(bytes) {
  const decoded = decodeSessionLog(bytes);
  const catalog = await catalogValidate(decoded.header, decoded.events);
  return { decoded, ...catalog };
}

/**
 * Full O4 validation of one session log: official catalog strict decode +
 * official JSONL provider stat/open/read/close.
 */
export async function validateOfficialLog(sessionsRoot, projectSlug, sessionId) {
  const filePath = join(sessionsRoot, projectSlug, sessionId, "session.v4.jsonl.zstd");
  if (!existsSync(filePath)) throw new Error(`official validation: log missing at ${filePath}`);
  const bytes = readFileSync(filePath);
  const decoded = decodeSessionLog(bytes);
  const catalog = await catalogValidate(decoded.header, decoded.events);
  const { service } = await mountOfficialJsonl(sessionsRoot);
  const stat = await service.stat(sessionId);
  if (!stat) throw new Error(`official provider stat returned undefined for ${sessionId}`);
  const handle = await service.open(sessionId, "read");
  const header = handle.header;
  const inheritedEventCount = handle.inheritedEventCount;
  const { events } = await handle.read(0);
  await handle.close();
  return {
    filePath,
    bytes,
    decoded,
    catalog,
    stat,
    header,
    inheritedEventCount,
    events,
    eventTypes: events.map((event) => `${event.type}:${event.seq}`),
  };
}

/** Validate only through the official provider (no catalog pass). */
export async function providerRead(sessionsRoot, projectSlug, sessionId) {
  const { service } = await mountOfficialJsonl(sessionsRoot);
  const stat = await service.stat(sessionId);
  if (!stat) return { stat: undefined };
  const handle = await service.open(sessionId, "read");
  const { events } = await handle.read(0);
  const header = handle.header;
  const inheritedEventCount = handle.inheritedEventCount;
  await handle.close();
  return { stat, header, inheritedEventCount, events };
}

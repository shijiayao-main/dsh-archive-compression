import { defineDomain } from "@deepseek-ai/dsh-storage-domain";
import {
  INITIAL_STATE,
  STATE_DOMAIN_NAME
} from "./contracts.js";
import { parseStoredUsage } from "./usage.js";
function isRecord(value) {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
function bad(message) {
  throw new TypeError(`\u5F52\u6863\u538B\u7F29\u72B6\u6001\u635F\u574F\uFF1A${message}`);
}
function requireString(value, name) {
  if (typeof value !== "string") bad(`${name} \u5FC5\u987B\u4E3A\u5B57\u7B26\u4E32`);
  return value;
}
function requireFinite(value, name) {
  if (typeof value !== "number" || !Number.isFinite(value)) bad(`${name} \u5FC5\u987B\u4E3A\u6709\u9650\u6570\u5B57`);
  return value;
}
function requireNullableFinite(value, name) {
  if (value === null) return null;
  return requireFinite(value, name);
}
function requireStringArray(value, name) {
  if (!Array.isArray(value) || value.some((item) => typeof item !== "string")) bad(`${name} \u5FC5\u987B\u4E3A\u5B57\u7B26\u4E32\u6570\u7EC4`);
  return [...value];
}
function parseLevel(value, name) {
  if (value !== 0 && value !== 1 && value !== 2 && value !== 3 && value !== 4 && value !== 5) bad(`${name} \u7EA7\u522B\u975E\u6CD5`);
  return value;
}
function parseModelRef(value, name) {
  if (value === null || value === void 0) return null;
  if (!isRecord(value)) bad(`${name} \u6A21\u578B\u5F15\u7528\u65E0\u6548`);
  const provider = requireString(value.provider, `${name}.provider`);
  const model = requireString(value.model, `${name}.model`);
  const result = { provider, model };
  if (value.effort !== void 0) result.effort = requireString(value.effort, `${name}.effort`);
  return result;
}
function parseDigest(value, name) {
  if (!isRecord(value)) bad(`${name} \u6458\u8981\u65E0\u6548`);
  return {
    title: requireString(value.title, `${name}.title`),
    summary: requireString(value.summary, `${name}.summary`),
    facts: requireStringArray(value.facts, `${name}.facts`),
    decisions: requireStringArray(value.decisions, `${name}.decisions`),
    files: requireStringArray(value.files, `${name}.files`),
    preferences: requireStringArray(value.preferences, `${name}.preferences`),
    openItems: requireStringArray(value.openItems, `${name}.openItems`)
  };
}
function parseAttempt(value, name) {
  if (value === null || value === void 0) return null;
  if (!isRecord(value)) bad(`${name} lastAttempt \u65E0\u6548`);
  const action = value.action;
  if (action !== "lossless" && action !== "digest" && action !== "record") bad(`${name}.action \u975E\u6CD5`);
  const outcome = value.outcome;
  if (outcome !== "completed" && outcome !== "failed" && outcome !== "skipped") bad(`${name}.outcome \u975E\u6CD5`);
  const level = parseLevel(value.level, `${name}.level`);
  const code = value.code === null || value.code === void 0 ? null : requireString(value.code, `${name}.code`);
  return {
    bucketKey: requireString(value.bucketKey, `${name}.bucketKey`),
    level,
    action,
    outcome,
    code,
    at: requireFinite(value.at, `${name}.at`)
  };
}
function parseChainEntry(value, name) {
  if (!isRecord(value)) bad(`${name} chain \u6761\u76EE\u65E0\u6548`);
  const reason = value.reason;
  if (reason !== "initial" && reason !== "rebucket" && reason !== "orphan" && reason !== "new_content" && reason !== "retry" && reason !== "force") {
    bad(`${name}.reason \u975E\u6CD5`);
  }
  return {
    level: parseLevel(value.level, `${name}.level`),
    bucketKey: requireString(value.bucketKey, `${name}.bucketKey`),
    digestHash: value.digestHash === null || value.digestHash === void 0 ? null : requireString(value.digestHash, `${name}.digestHash`),
    inputHash: requireString(value.inputHash, `${name}.inputHash`),
    fileBytes: requireFinite(value.fileBytes, `${name}.fileBytes`),
    plainBytes: requireFinite(value.plainBytes, `${name}.plainBytes`),
    at: requireFinite(value.at, `${name}.at`),
    reason,
    model: parseModelRef(value.model ?? null, `${name}.model`)
  };
}
function parseHeaderSnapshot(value, name) {
  if (!isRecord(value)) bad(`${name} header \u65E0\u6548`);
  const snapshot = {
    createdAt: requireFinite(value.createdAt, `${name}.createdAt`),
    isSeeded: value.isSeeded === true,
    delegationDepth: value.delegationDepth === void 0 ? 0 : requireFinite(value.delegationDepth, `${name}.delegationDepth`)
  };
  if (value.origin !== void 0) snapshot.origin = requireString(value.origin, `${name}.origin`);
  if (value.agentPreset !== void 0) snapshot.agentPreset = requireString(value.agentPreset, `${name}.agentPreset`);
  return snapshot;
}
function parseBytes(value, name) {
  if (!isRecord(value)) bad(`${name} bytes \u65E0\u6548`);
  return {
    originalFile: requireFinite(value.originalFile, `${name}.originalFile`),
    originalPlain: requireFinite(value.originalPlain, `${name}.originalPlain`),
    currentFile: requireFinite(value.currentFile, `${name}.currentFile`),
    currentPlain: requireFinite(value.currentPlain, `${name}.currentPlain`),
    savedFile: requireFinite(value.savedFile, `${name}.savedFile`),
    savedPlain: requireFinite(value.savedPlain, `${name}.savedPlain`)
  };
}
function parseInputMeta(value, name) {
  if (!isRecord(value)) bad(`${name} inputMeta \u65E0\u6548`);
  const source = value.source;
  if (source !== "log" && source !== "previous_digest") bad(`${name}.source \u975E\u6CD5`);
  return {
    source,
    extractedChars: requireFinite(value.extractedChars, `${name}.extractedChars`),
    sentChars: requireFinite(value.sentChars, `${name}.sentChars`),
    truncated: value.truncated === true,
    chunks: requireFinite(value.chunks, `${name}.chunks`)
  };
}
function parseSweepSummary(value, name) {
  if (value === null || value === void 0) return null;
  if (!isRecord(value)) bad(`${name} \u65E0\u6548`);
  const source = value.source;
  if (source !== "auto" && source !== "manual") bad(`${name}.source \u975E\u6CD5`);
  const skippedByReason = value.skippedByReason;
  if (!isRecord(skippedByReason)) bad(`${name}.skippedByReason \u65E0\u6548`);
  const counts = {};
  for (const [key, count] of Object.entries(skippedByReason)) {
    counts[key] = requireFinite(count, `${name}.skippedByReason[${key}]`);
  }
  const aborted = value.aborted;
  if (aborted !== null && aborted !== void 0 && typeof aborted !== "string") bad(`${name}.aborted \u975E\u6CD5`);
  return {
    at: requireFinite(value.at, `${name}.at`),
    archived: requireFinite(value.archived, `${name}.archived`),
    skipped: requireFinite(value.skipped, `${name}.skipped`),
    aborted: aborted ?? null,
    source,
    skippedByReason: counts
  };
}
function parsePendingRestore(value, name) {
  if (value === null || value === void 0) return null;
  if (!isRecord(value)) bad(`${name} pendingRestore \u65E0\u6548`);
  return {
    sessionId: requireString(value.sessionId, `${name}.sessionId`),
    targetPath: requireString(value.targetPath, `${name}.targetPath`),
    stagePath: requireString(value.stagePath, `${name}.stagePath`),
    rollbackPath: requireString(value.rollbackPath, `${name}.rollbackPath`),
    backupPath: requireString(value.backupPath, `${name}.backupPath`),
    backupFileBytes: requireFinite(value.backupFileBytes, `${name}.backupFileBytes`),
    backupPlainHash: requireString(value.backupPlainHash, `${name}.backupPlainHash`),
    startedAt: requireFinite(value.startedAt, `${name}.startedAt`)
  };
}
function parseProject(value, name) {
  if (!isRecord(value)) bad(`${name} project \u65E0\u6548`);
  const project = {
    key: requireString(value.key, `${name}.key`),
    title: requireString(value.title, `${name}.title`)
  };
  if (value.workspaceId !== void 0) project.workspaceId = requireString(value.workspaceId, `${name}.workspaceId`);
  if (value.cwd !== void 0) project.cwd = requireString(value.cwd, `${name}.cwd`);
  return project;
}
function parseRecord(value, name) {
  if (!isRecord(value)) bad(`${name} record \u65E0\u6548`);
  if (value.schema !== 1) bad(`${name}.schema \u975E\u6CD5`);
  const mode = value.mode;
  if (mode !== "original" && mode !== "lossless" && mode !== "digest") bad(`${name}.mode \u975E\u6CD5`);
  const state = value.state;
  if (state !== "completed" && state !== "failed" && state !== "skipped") bad(`${name}.state \u975E\u6CD5`);
  const skipReason = value.skipReason;
  if (skipReason !== null && skipReason !== "NO_GAIN") bad(`${name}.skipReason \u975E\u6CD5`);
  const level = parseLevel(value.level, `${name}.level`);
  const bucketKey = value.bucketKey === null ? null : requireString(value.bucketKey, `${name}.bucketKey`);
  let digest = null;
  if (value.digest !== null && value.digest !== void 0) digest = parseDigest(value.digest, `${name}.digest`);
  let error = null;
  if (value.error !== null && value.error !== void 0) {
    if (!isRecord(value.error)) bad(`${name}.error \u65E0\u6548`);
    error = {
      code: requireString(value.error.code, `${name}.error.code`),
      message: requireString(value.error.message, `${name}.error.message`),
      at: requireFinite(value.error.at, `${name}.error.at`)
    };
  }
  if (!Array.isArray(value.chain)) bad(`${name}.chain \u5FC5\u987B\u4E3A\u6570\u7EC4`);
  const chain = value.chain.map((entry, index) => parseChainEntry(entry, `${name}.chain[${index}]`));
  const record = {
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
    digestHash: value.digestHash === null || value.digestHash === void 0 ? null : requireString(value.digestHash, `${name}.digestHash`),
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
    updatedAt: requireFinite(value.updatedAt, `${name}.updatedAt`)
  };
  if (value.generatorVersion !== void 0) {
    record.generatorVersion = value.generatorVersion === null ? null : requireString(value.generatorVersion, `${name}.generatorVersion`);
  }
  if (value.fallback !== void 0) {
    if (value.fallback !== null && value.fallback !== "NO_MODEL") bad(`${name}.fallback \u975E\u6CD5`);
    record.fallback = value.fallback;
  }
  if (value.inputMeta !== void 0) {
    record.inputMeta = value.inputMeta === null ? null : parseInputMeta(value.inputMeta, `${name}.inputMeta`);
  }
  if (value.usage !== void 0) {
    if (value.usage === null) {
      record.usage = null;
    } else {
      const usage = parseStoredUsage(value.usage);
      if (!usage) bad(`${name}.usage \u65E0\u6548`);
      record.usage = usage;
    }
  }
  if (value.backupPath !== void 0) {
    record.backupPath = value.backupPath === null ? null : requireString(value.backupPath, `${name}.backupPath`);
  }
  if (value.backupFileBytes !== void 0) {
    record.backupFileBytes = value.backupFileBytes === null ? null : requireFinite(value.backupFileBytes, `${name}.backupFileBytes`);
  }
  if (value.backupPlainHash !== void 0) {
    record.backupPlainHash = value.backupPlainHash === null ? null : requireString(value.backupPlainHash, `${name}.backupPlainHash`);
  }
  return record;
}
function parseJobItem(value, name) {
  if (!isRecord(value)) bad(`${name} job item \u65E0\u6548`);
  const action = value.action;
  if (action !== "lossless" && action !== "digest" && action !== "record") bad(`${name}.action \u975E\u6CD5`);
  const state = value.state;
  if (state !== "pending" && state !== "running" && state !== "completed" && state !== "failed" && state !== "skipped") {
    bad(`${name}.state \u975E\u6CD5`);
  }
  const item = {
    sessionId: requireString(value.sessionId, `${name}.sessionId`),
    projectKey: requireString(value.projectKey, `${name}.projectKey`),
    bucketKey: value.bucketKey === null ? null : requireString(value.bucketKey, `${name}.bucketKey`),
    level: parseLevel(value.level, `${name}.level`),
    action,
    state
  };
  if (value.error !== void 0) {
    if (!isRecord(value.error)) bad(`${name}.error \u65E0\u6548`);
    item.error = {
      code: requireString(value.error.code, `${name}.error.code`),
      message: requireString(value.error.message, `${name}.error.message`)
    };
  }
  if (value.beforeBytes !== void 0) item.beforeBytes = requireFinite(value.beforeBytes, `${name}.beforeBytes`);
  if (value.afterBytes !== void 0) item.afterBytes = requireFinite(value.afterBytes, `${name}.afterBytes`);
  return item;
}
function parseTotals(value, name) {
  if (!isRecord(value)) bad(`${name} totals \u65E0\u6548`);
  return {
    total: requireFinite(value.total, `${name}.total`),
    completed: requireFinite(value.completed, `${name}.completed`),
    failed: requireFinite(value.failed, `${name}.failed`),
    skipped: requireFinite(value.skipped, `${name}.skipped`)
  };
}
function parseJob(value, name) {
  if (value === null || value === void 0) return null;
  if (!isRecord(value)) bad(`${name} job \u65E0\u6548`);
  const trigger = value.trigger;
  if (trigger !== "manual" && trigger !== "auto") bad(`${name}.trigger \u975E\u6CD5`);
  const state = value.state;
  if (state !== "running" && state !== "completed" && state !== "failed") bad(`${name}.state \u975E\u6CD5`);
  if (!Array.isArray(value.items)) bad(`${name}.items \u5FC5\u987B\u4E3A\u6570\u7EC4`);
  if (value.force !== void 0 && typeof value.force !== "boolean") bad(`${name}.force \u975E\u6CD5`);
  return {
    id: requireString(value.id, `${name}.id`),
    trigger,
    state,
    startedAt: requireFinite(value.startedAt, `${name}.startedAt`),
    finishedAt: requireNullableFinite(value.finishedAt, `${name}.finishedAt`),
    items: value.items.map((item, index) => parseJobItem(item, `${name}.items[${index}]`)),
    totals: parseTotals(value.totals, `${name}.totals`),
    ...value.force !== void 0 ? { force: value.force } : {}
  };
}
function parsePendingRewrite(value, name) {
  if (value === null || value === void 0) return null;
  if (!isRecord(value)) bad(`${name} pendingRewrite \u65E0\u6548`);
  return {
    sessionId: requireString(value.sessionId, `${name}.sessionId`),
    targetPath: requireString(value.targetPath, `${name}.targetPath`),
    stagePath: requireString(value.stagePath, `${name}.stagePath`),
    rollbackPath: requireString(value.rollbackPath, `${name}.rollbackPath`),
    corruptPath: value.corruptPath === null || value.corruptPath === void 0 ? null : requireString(value.corruptPath, `${name}.corruptPath`),
    backupPath: value.backupPath === null || value.backupPath === void 0 ? null : requireString(value.backupPath, `${name}.backupPath`),
    originalFileBytes: requireFinite(value.originalFileBytes, `${name}.originalFileBytes`),
    originalPlainBytes: requireFinite(value.originalPlainBytes, `${name}.originalPlainBytes`),
    originalPlainHash: requireString(value.originalPlainHash, `${name}.originalPlainHash`),
    targetPlainHash: requireString(value.targetPlainHash, `${name}.targetPlainHash`),
    targetFileBytes: requireFinite(value.targetFileBytes, `${name}.targetFileBytes`),
    targetPlainBytes: requireFinite(value.targetPlainBytes, `${name}.targetPlainBytes`),
    newRecord: parseRecord(value.newRecord, `${name}.newRecord`),
    startedAt: requireFinite(value.startedAt, `${name}.startedAt`)
  };
}
function parsePluginState(input) {
  if (!isRecord(input)) bad("\u6839\u5BF9\u8C61\u65E0\u6548");
  if (input.schemaVersion !== 1) bad(`\u4E0D\u652F\u6301\u7684\u7248\u672C\uFF1A${String(input.schemaVersion)}`);
  if (!isRecord(input.records)) bad("records \u96C6\u5408\u65E0\u6548");
  if (!isRecord(input.cooldowns)) bad("cooldowns \u96C6\u5408\u65E0\u6548");
  const records = {};
  for (const [key, value] of Object.entries(input.records)) {
    records[key] = parseRecord(value, `records[${key}]`);
  }
  const cooldowns = {};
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
    lastSweepSummary
  };
}
const stateSchema = {
  parse(input) {
    return parsePluginState(input);
  },
  safeParse(value) {
    try {
      return { success: true, data: parsePluginState(value) };
    } catch (error) {
      return { success: false, error };
    }
  }
};
const archiveCompressionDomainSpec = defineDomain({
  name: STATE_DOMAIN_NAME,
  version: 1,
  tables: {},
  global: {
    schema: stateSchema,
    initial: INITIAL_STATE
  }
});
const stateDomainSpec = archiveCompressionDomainSpec;
async function openState(ctx) {
  const storageDomain = ctx.storageDomain ?? (typeof ctx.get === "function" ? ctx.get("storageDomain") : void 0);
  if (!storageDomain || typeof storageDomain.open !== "function") {
    throw new Error("storageDomain \u670D\u52A1\u4E0D\u53EF\u7528");
  }
  const domain = await storageDomain.open(archiveCompressionDomainSpec);
  let state = parsePluginState(domain.global.get());
  let queue = Promise.resolve();
  let closed = false;
  const store = {
    get() {
      return structuredClone(state);
    },
    async set(next) {
      const parsed = parsePluginState(next);
      if (closed) throw new Error("\u5F52\u6863\u538B\u7F29\u72B6\u6001\u5B58\u50A8\u5DF2\u5173\u95ED");
      const run = queue.then(async () => {
        await domain.global.set(parsed);
        state = parsed;
      });
      queue = run.then(() => void 0, () => void 0);
      await run;
    },
    async update(mutate) {
      if (closed) throw new Error("\u5F52\u6863\u538B\u7F29\u72B6\u6001\u5B58\u50A8\u5DF2\u5173\u95ED");
      const run = queue.then(async () => {
        const draft = structuredClone(state);
        mutate(draft);
        const parsed = parsePluginState(draft);
        await domain.global.set(parsed);
        state = parsed;
      });
      queue = run.then(() => void 0, () => void 0);
      await run;
    },
    async close() {
      closed = true;
      try {
        await queue;
      } catch {
      }
      await domain.close?.();
    }
  };
  return store;
}
export {
  INITIAL_STATE,
  archiveCompressionDomainSpec,
  openState,
  parsePluginState,
  stateDomainSpec,
  stateSchema
};

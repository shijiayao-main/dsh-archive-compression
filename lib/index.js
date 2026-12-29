import Schema from "@deepseek-ai/schemastery";
import { WARNING_CODES } from "./contracts.js";
import { registerAutoArchive } from "./auto-archive.js";
import { createJobRunner } from "./compressor.js";
import { registerRoutes } from "./routes.js";
import { openState } from "./state.js";
const name = "archive-compression";
const Config = Schema.object({
  autoArchiveDays: Schema.union([0, 3, 5, 7, 15, 30]).default(0).volatile(),
  compressionEnabled: Schema.boolean().default(true).volatile(),
  autoCompress: Schema.boolean().default(false).volatile(),
  backupMode: Schema.union(["none", "keep"]).default("none").volatile()
});
const inject = ["storageDomain", "connection"];
function warn(ctx, code, detail) {
  try {
    ctx?.logger?.warn?.(`archive-compression: ${code}${detail ? `: ${detail}` : ""}`);
  } catch {
  }
}
function addEffect(ctx, factory, label) {
  if (typeof ctx?.effect === "function") {
    ctx.effect(factory, label);
    return;
  }
  try {
    factory();
  } catch {
  }
}
async function apply(ctx, config) {
  const warnings = [];
  let stateStore = null;
  try {
    stateStore = await openState(ctx);
  } catch (error) {
    warn(ctx, WARNING_CODES.stateDomainOpenFailed, error instanceof Error ? error.message : String(error));
    warnings.push(WARNING_CODES.stateDomainOpenFailed);
    stateStore = null;
  }
  let runner = null;
  const unarchiving = /* @__PURE__ */ new Set();
  if (stateStore) {
    const store = stateStore;
    addEffect(ctx, () => () => {
      void store.close().catch(() => void 0);
    }, "archive-compression: state domain");
    runner = createJobRunner(ctx, store, { config, warnings, unarchiving });
    try {
      await runner.recoverBeforeRun();
    } catch (error) {
      warn(ctx, WARNING_CODES.recoveryRequired, error instanceof Error ? error.message : String(error));
    }
    registerAutoArchive(ctx, store, runner, { config, warnings, unarchiving });
  }
  registerRoutes(ctx, {
    getStateStore: () => stateStore,
    getConfig: () => config,
    getRunner: () => runner,
    warnings,
    unarchiving
  });
}
export {
  Config,
  apply,
  inject,
  name
};

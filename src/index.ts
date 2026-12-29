// DSH Host 入口：Config（volatile）+ inject + async apply。
import Schema from "@deepseek-ai/schemastery";
import { WARNING_CODES, type AutoArchiveDays, type BackupMode } from "./contracts.js";
import { registerAutoArchive } from "./auto-archive.js";
import { createJobRunner, type JobRunner } from "./compressor.js";
import { registerRoutes } from "./routes.js";
import { openState, type StateStore } from "./state.js";

export const name = "archive-compression";

export interface PluginConfig {
  autoArchiveDays?: AutoArchiveDays;
  compressionEnabled?: boolean;
  autoCompress?: boolean;
  backupMode?: BackupMode;
}

export const Config = Schema.object({
  autoArchiveDays: Schema.union([0, 3, 5, 7, 15, 30]).default(0).volatile(),
  compressionEnabled: Schema.boolean().default(true).volatile(),
  autoCompress: Schema.boolean().default(false).volatile(),
  backupMode: Schema.union(["none", "keep"]).default("none").volatile(),
});

export const inject = ["storageDomain", "connection"];

function warn(ctx: any, code: string, detail?: string): void {
  try {
    ctx?.logger?.warn?.(`archive-compression: ${code}${detail ? `: ${detail}` : ""}`);
  } catch {
    // ignore
  }
}

function addEffect(ctx: any, factory: () => () => void, label: string): void {
  if (typeof ctx?.effect === "function") {
    ctx.effect(factory, label);
    return;
  }
  try {
    factory();
  } catch {
    // ignore
  }
}

export async function apply(ctx: any, config?: PluginConfig): Promise<void> {
  const warnings: string[] = [];
  let stateStore: StateStore | null = null;
  try {
    stateStore = await openState(ctx);
  } catch (error) {
    warn(ctx, WARNING_CODES.stateDomainOpenFailed, error instanceof Error ? error.message : String(error));
    warnings.push(WARNING_CODES.stateDomainOpenFailed);
    stateStore = null;
  }

  let runner: JobRunner | null = null;
  const unarchiving = new Set<string>();
  if (stateStore) {
    const store = stateStore;
    addEffect(ctx, () => () => {
      void store.close().catch(() => undefined);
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
    unarchiving,
  });
}

// 注意：不要导出 default。DSH 的 Cordis 加载器（unwrapExports）会在存在 default 时
// 直接使用 default 并丢弃模块上的 inject/Config/name 命名导出，导致服务注入失效。

export type { AutoArchiveDays, BackupMode };

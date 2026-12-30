// 归档压缩设置页（settings.section）：thin container + 纯 props 呈现组件。
// React 由宿主模块表提供（external react / react/jsx-runtime）；不 require 任何
// 宿主客户端运行时包；不加载外部资源；不直接发起网络请求。
import type { ReactNode } from "react";
import { useEffect, useRef, useSyncExternalStore } from "react";
import { createPortal } from "react-dom";
import {
  AUTO_ARCHIVE_DAYS_OPTIONS,
  BACKUP_MODES,
  type AiUsage,
  type ChainEntry,
  type Digest,
  type Level,
  type LlmStatus,
  type RunJob,
  type RunJobItem,
  type ScanCandidate,
  type ScanResponse,
  type SessionDetail,
  type SessionRow,
  type SettingsView,
  type SkippedSession,
  type StatusResponse,
} from "./contracts";
import {
  INVALID_SETTINGS_MESSAGE,
  POLL_INTERVAL_MS,
  SETTINGS_SAVE_ERROR,
  createArchivePageController,
  createFetchJson,
  createScanCache,
  formatBytes,
  formatPct,
  formatTime,
  groupSessions,
  levelLabel,
  normalizeSettings,
  skipReasonLabel,
  summarizeSkipped,
  type ArchivePageController,
  type ArchivePageState,
  type SessionGroupProject,
} from "./client-logic";

/** 构建时由 scripts/build.mjs 从 package.json 注入的插件版本。 */
declare const __ARCHIVE_PLUGIN_VERSION__: string;
const PLUGIN_VERSION =
  typeof __ARCHIVE_PLUGIN_VERSION__ === "string" && __ARCHIVE_PLUGIN_VERSION__.length > 0
    ? __ARCHIVE_PLUGIN_VERSION__
    : "";

// ---------------------------------------------------------------------------
// 文案（中文主；en 最小同键；呈现组件带中文 fallback，不依赖外部字典即可渲染）
// ---------------------------------------------------------------------------

export const zh = {
  nav: "归档压缩",
  title: "归档压缩",
  scan: "扫描预览",
  rescan: "重新扫描",
  scanning: "正在扫描…",
  scanningHint: "正在读取并校验归档会话日志，完成前请稍候；归档日志较大时可能需要数十秒。",
  start: "开始压缩",
  confirm: "确认压缩",
  cancel: "取消",
  viewDigest: "查看摘要",
  retry: "重试",
  close: "关闭",
  loading: "正在加载归档占用…",
  empty: "暂无归档会话。归档会话后，可在此查看占用与压缩情况。",
  noModel: "模型路由不可用：L2–L5 会自动降级 L1 无损重封装，模型恢复后可重新扫描升级",
  llmUnavailable: "LLM 服务不可用",
  runtimeUnsupported: "当前 Node 运行时不支持 zstd，归档压缩不可用。",
  compressionDisabled: "归档压缩已关闭；设置页仍可查看占用与摘要。",
  saveFailed: "保存失败，请重试",
  invalidSettings: "配置值无效，已按默认值显示",
  irreversible: "压缩后将重写归档会话日志（不可逆，建议首次使用前设置备份模式为 keep）。",
  privacy:
    "压缩时会将抽取后的会话内容发送给你在 DSH 中配置的模型路由；插件不读取或保存密钥，也不向其它第三方发送数据。",
  confirmCount: "将处理 {n} 个会话（无损重封装 {a} 个，AI 摘要 {b} 个）。",
  selectAtLeastOne: "请先在预览表中勾选至少一个会话。",
  cannotCancel: "运行期间不可取消",
  autoArchiveHint:
    "闲置时间达到所选天数后自动归档；保护运行中、打开中、置顶、待交互、冷却期（取消归档后 24 小时）会话。",
  autoCompressPrivacyHint: "开启后，自动压缩周期会把抽取后的会话内容发送给你在 DSH 中配置的模型路由。",
} as const;

export const en = {
  nav: "Archive compression",
  title: "Archive compression",
  scan: "Scan preview",
  rescan: "Rescan",
  scanning: "Scanning…",
  scanningHint: "Reading and validating archived session logs. Large archives can take tens of seconds.",
  start: "Start compression",
  confirm: "Confirm compression",
  cancel: "Cancel",
  viewDigest: "View digest",
  retry: "Retry",
  close: "Close",
  loading: "Loading archive storage usage…",
  empty: "No archived sessions yet. Archive a session to see its storage usage and compression here.",
  noModel: "Model route unavailable: L2–L5 falls back to L1 lossless repacking; rescan after the model is available",
  llmUnavailable: "LLM service unavailable",
  runtimeUnsupported: "The current Node runtime does not support zstd; archive compression is unavailable.",
  compressionDisabled: "Archive compression is off; storage usage and digests remain visible in settings.",
  saveFailed: "Failed to save, please try again",
  invalidSettings: "Invalid configuration values; showing defaults",
  irreversible: "Compression rewrites archived session logs (irreversible; set backup mode to keep before first use).",
  privacy:
    "Compression sends extracted session content to the model route configured in DSH; the plugin does not read or store keys and sends no data to other third parties.",
  confirmCount: "Will process {n} sessions ({a} lossless repack, {b} AI digest).",
  selectAtLeastOne: "Select at least one session in the preview table first.",
  cannotCancel: "Cannot be cancelled while running",
  autoArchiveHint:
    "Archives sessions automatically once idle for the selected days; protects running, open, pinned, awaiting-interaction and cooldown sessions.",
  autoCompressPrivacyHint:
    "When enabled, automatic compression sends extracted session content to the model route configured in DSH.",
} as const;

type DictionaryKey = keyof typeof zh;
type Translate = ((key: string, ...args: unknown[]) => string) | null | undefined;

function formatAiUsage(usage: AiUsage): string {
  const cacheRead = usage.cacheReadTokens > 0 ? `缓存读 ${usage.cacheReadTokens}` : "";
  const cacheWrite = usage.cacheWriteTokens > 0 ? `缓存写 ${usage.cacheWriteTokens}` : "";
  const cache = [cacheRead, cacheWrite].filter(Boolean).join(" / ");
  const reasoning = usage.reasoningTokens > 0 ? `（推理 ${usage.reasoningTokens}）` : "";
  const input = `输入 ${usage.inputTokens}${cache ? `（${cache}）` : ""}`;
  return `AI 用量（已回报 ${usage.calls} 次调用）：${input} · 输出 ${usage.outputTokens}${reasoning} · 合计 ${usage.totalTokens} tokens`;
}

function tr(t: Translate, key: DictionaryKey, fallback: string): string {
  if (typeof t === "function") {
    try {
      const value = t(key);
      if (typeof value === "string" && value && value !== key) return value;
    } catch {
      /* 字典缺失/绑定失败时回落中文 */
    }
  }
  return fallback;
}

// ---------------------------------------------------------------------------
// 展示常量
// ---------------------------------------------------------------------------

const AUTO_ARCHIVE_OPTION_LABELS: Record<number, string> = {
  0: "永久不自动归档",
  3: "3 天",
  5: "5 天",
  7: "7 天",
  15: "15 天",
  30: "30 天",
};

const ACTION_LABELS: Record<string, string> = {
  lossless: "无损重封装",
  digest: "AI 摘要",
  record: "仅记录",
};

const SESSION_STATE_LABELS: Record<string, string> = {
  unprocessed: "未处理",
  completed: "已完成",
  failed: "失败",
  skipped: "已跳过(无收益)",
};

const JOB_STATE_LABELS: Record<string, string> = {
  running: "运行中",
  completed: "已完成",
  failed: "失败",
};

const BACKUP_MODE_LABELS: Record<string, string> = {
  none: "不保留备份（none）",
  keep: "保留备份（keep）",
};

// ---------------------------------------------------------------------------
// 兼容多种 fixture 形状的小工具（呈现组件均为纯 props）
// ---------------------------------------------------------------------------

function asStatus(value: unknown): StatusResponse | null {
  return value && typeof value === "object" ? (value as StatusResponse) : null;
}

function asScan(value: unknown): ScanResponse | null {
  return value && typeof value === "object" ? (value as ScanResponse) : null;
}

function asState(value: unknown): ArchivePageState | null {
  return value && typeof value === "object" ? (value as ArchivePageState) : null;
}

function isSelectedSet(value: unknown): value is Set<string> {
  return typeof Set !== "undefined" && value instanceof Set;
}

function resolveSelected(props: {
  selected?: unknown;
  sessionIds?: unknown;
  state?: unknown;
}): Set<string> {
  const state = asState(props.state);
  const raw = props.selected ?? props.sessionIds ?? state?.selected;
  if (isSelectedSet(raw)) return raw;
  if (Array.isArray(raw)) return new Set(raw.filter((id): id is string => typeof id === "string"));
  return new Set<string>();
}

function resolveSettingsValues(formLike: unknown, status: StatusResponse | null): unknown {
  try {
    if (formLike && typeof formLike === "object" && typeof (formLike as { getSnapshot?: unknown }).getSnapshot === "function") {
      const snapshot = (formLike as { getSnapshot: () => unknown }).getSnapshot();
      if (snapshot && typeof snapshot === "object") {
        const snap = snapshot as { value?: unknown; status?: unknown };
        if (snap.value && typeof snap.value === "object") return snap.value;
        if (snap.status === "loading" || snap.status === "unavailable") return status?.settings ?? null;
      }
    }
  } catch {
    /* ignore */
  }
  if (formLike && typeof formLike === "object" && !Array.isArray(formLike)) {
    const candidate = formLike as Record<string, unknown>;
    if (
      "autoArchiveDays" in candidate ||
      "compressionEnabled" in candidate ||
      "autoCompress" in candidate ||
      "backupMode" in candidate
    ) {
      return candidate;
    }
  }
  return status?.settings ?? null;
}

interface SettingsBlockProps {
  readonly form?: unknown;
  readonly status?: unknown;
  readonly scan?: unknown;
  readonly state?: unknown;
  readonly t?: Translate;
  readonly saving?: boolean;
  readonly settingsError?: string | null;
  readonly invalidSettings?: boolean;
  readonly sweeping?: boolean;
  readonly onSetSetting?: (field: string, value: unknown) => unknown;
  readonly onRunSweep?: () => unknown;
}

// ---------------------------------------------------------------------------
// 呈现组件（纯 props，不调用 fetch / form.set / 定时器）
// ---------------------------------------------------------------------------

export function HeaderView(props: { readonly status?: unknown; readonly t?: Translate }): ReactNode {
  const status = asStatus(props.status);
  const totals = status?.totals;
  const archived = totals?.archivedSessions ?? 0;
  const currentBytes = totals?.currentFileBytes ?? 0;
  return (
    <header className="ac-header">
      <h2 className="ac-title">
        {tr(props.t, "title", "归档压缩")}
        {PLUGIN_VERSION ? (
          <span className="ac-version" data-plugin-version={PLUGIN_VERSION}>{`v${PLUGIN_VERSION}`}</span>
        ) : null}
      </h2>
      <p className="ac-subtitle">{`已归档 ${archived} 个会话 · 当前占用 ${formatBytes(currentBytes)}`}</p>
    </header>
  );
}

export function OverviewCards(props: { readonly status?: unknown; readonly t?: Translate }): ReactNode {
  const status = asStatus(props.status);
  const totals = status?.totals;
  const currentFileBytes = totals?.currentFileBytes ?? 0;
  const originalFileBytes = totals?.originalFileBytes ?? 0;
  const savedFileBytes = totals?.savedFileBytes ?? 0;
  const savedPct = totals?.savedPct ?? 0;
  const losslessSavedBytes = totals?.losslessSavedBytes ?? 0;
  const digestSavedBytes = totals?.digestSavedBytes ?? 0;
  const backupBytes = totals?.backupBytes ?? 0;
  const backupFiles = totals?.backupFiles ?? 0;
  return (
    <section className="ac-cards" aria-label="归档占用概览">
      <div className="ac-card" data-card="current">
        <div className="ac-card-label">归档占用</div>
        <div className="ac-card-value">{formatBytes(currentFileBytes)}</div>
      </div>
      <div className="ac-card" data-card="original">
        <div className="ac-card-label">压缩前占用</div>
        <div className="ac-card-value">{formatBytes(originalFileBytes)}</div>
      </div>
      <div className="ac-card" data-card="saved">
        <div className="ac-card-label">已节省</div>
        <div className="ac-card-value">
          <span>{formatBytes(savedFileBytes)}</span> <span className="ac-card-pct">{formatPct(savedPct)}</span>
        </div>
        <div className="ac-card-sub">{`无损重封装 ${formatBytes(losslessSavedBytes)} / AI 摘要 ${formatBytes(digestSavedBytes)}`}</div>
      </div>
      <div className="ac-card" data-card="backup">
        <div className="ac-card-label">备份占用</div>
        <div className="ac-card-value">{`${formatBytes(backupBytes)}（${backupFiles} 个文件）`}</div>
        <div className="ac-card-sub">不计入归档占用</div>
      </div>
    </section>
  );
}

export function SettingsBlock(props: SettingsBlockProps): ReactNode {
  const status = asStatus(props.status);
  const state = asState(props.state);
  const rawValues = resolveSettingsValues(props.form, status);
  const normalized = normalizeSettings(rawValues);
  const values = normalized as unknown as SettingsView;
  const invalid = props.invalidSettings === true || normalized.invalid;
  const saving = props.saving === true || state?.saving === true;
  const settingsError = props.settingsError ?? state?.settingsError ?? null;
  const sweeping = props.sweeping === true || state?.sweeping === true;
  const llm: LlmStatus | undefined = status?.llm ?? asScan(props.scan)?.llm;
  const lastSweep = (status?.lastSweep ?? null) as
    | {
      at?: number;
      archived?: number;
      skipped?: number;
      aborted?: string | null;
      source?: string;
      skippedByReason?: Record<string, number>;
    }
    | null;
  const onSetSetting = props.onSetSetting;
  const set = (field: string, value: unknown) => {
    if (typeof onSetSetting === "function") onSetSetting(field, value);
  };
  const autoArchiveDays = values.autoArchiveDays ?? 0;

  return (
    <section className="ac-settings" aria-label="归档压缩设置">
      <h3 className="ac-section-title">设置</h3>

      <div className="ac-field">
        <label className="ac-field-label" htmlFor="ac-auto-archive-days">
          自动归档
        </label>
        <select
          id="ac-auto-archive-days"
          className="ac-select"
          name="autoArchiveDays"
          data-field="autoArchiveDays"
          value={String(autoArchiveDays)}
          onChange={(event) => set("autoArchiveDays", Number(event.target.value))}
        >
          {AUTO_ARCHIVE_DAYS_OPTIONS.map((days) => (
            <option key={days} value={String(days)}>
              {AUTO_ARCHIVE_OPTION_LABELS[days] ?? String(days)}
            </option>
          ))}
        </select>
        <p className="ac-hint">
          {tr(
            props.t,
            "autoArchiveHint",
            "闲置时间达到所选天数后自动归档；保护运行中、打开中、置顶、待交互、冷却期（取消归档后 24 小时）会话。",
          )}
        </p>
        <div className="ac-action-row">
          <button
            type="button"
            className="ac-button ac-button-small"
            data-action="run-sweep"
            disabled={sweeping}
            aria-busy={sweeping ? "true" : undefined}
            onClick={() => {
              if (typeof props.onRunSweep === "function") props.onRunSweep();
            }}
          >
            {sweeping ? (
              <>
                <Spinner />
                正在检查……
              </>
            ) : (
              "立即执行一轮自动归档"
            )}
          </button>
          <span className="ac-muted" data-last-sweep={lastSweep ? "present" : "none"}>
            {!lastSweep
              ? "尚未运行自动归档检查"
              : lastSweep.aborted === "DISABLED"
                ? "自动归档当前未开启（0 天）"
                : `上次检查：${formatTime(lastSweep.at)} · 新归档 ${lastSweep.archived ?? 0} 个 · 跳过 ${lastSweep.skipped ?? 0} 个${
                    lastSweep.skippedByReason && Object.keys(lastSweep.skippedByReason).length > 0
                      ? `（${Object.entries(lastSweep.skippedByReason).map(([reason, count]) => `${skipReasonLabel(reason)} ${count}`).join("、")}）`
                      : ""
                  }${lastSweep.aborted ? ` · 中止：${lastSweep.aborted}` : ""}`}
          </span>
        </div>
      </div>

      <div className="ac-field">
        <label className="ac-checkbox">
          <input
            type="checkbox"
            name="compressionEnabled"
            data-field="compressionEnabled"
            checked={values.compressionEnabled === true}
            onChange={(event) => set("compressionEnabled", event.target.checked)}
          />
          <span>启用归档压缩</span>
        </label>
        <label className="ac-checkbox">
          <input
            type="checkbox"
            name="autoCompress"
            data-field="autoCompress"
            checked={values.autoCompress === true}
            onChange={(event) => set("autoCompress", event.target.checked)}
          />
          <span>自动压缩已归档会话</span>
        </label>
        <p className="ac-hint ac-privacy-hint" data-hint="auto-compress-privacy">
          {tr(
            props.t,
            "autoCompressPrivacyHint",
            "开启后，自动压缩周期会把抽取后的会话内容发送给你在 DSH 中配置的模型路由。",
          )}
        </p>
      </div>

      <fieldset className="ac-field ac-fieldset">
        <legend className="ac-field-label">备份模式</legend>
        {BACKUP_MODES.map((mode) => (
          <label key={mode} className="ac-radio">
            <input
              type="radio"
              name="backupMode"
              data-field="backupMode"
              value={mode}
              checked={values.backupMode === mode}
              onChange={() => set("backupMode", mode)}
            />
            <span>{BACKUP_MODE_LABELS[mode] ?? mode}</span>
          </label>
        ))}
      </fieldset>

      <div className="ac-llm" data-llm-available={llm ? String(llm.available) : "unknown"}>
        {llm && llm.available ? (
          <span>
            {`模型路由：${llm.provider ?? ""}/${llm.model ?? ""}${llm.routeResolved ? "（路由已解析，实际调用在压缩时验证）" : "（仅已配置，尚未验证路由/凭证）"}`}
          </span>
        ) : llm && llm.reason === "NO_LLM_SERVICE" ? (
          <span>{tr(props.t, "llmUnavailable", "LLM 服务不可用")}</span>
        ) : (
          <span>
            {tr(
              props.t,
              "noModel",
              "模型路由不可用：L2–L5 会自动降级 L1 无损重封装，模型恢复后可重新扫描升级",
            )}
            {llm?.routeError ? `（${llm.routeError}）` : ""}
          </span>
        )}
      </div>

      {invalid ? (
        <div className="ac-inline-error" data-error="invalid-settings">
          {tr(props.t, "invalidSettings", INVALID_SETTINGS_MESSAGE)}
        </div>
      ) : null}
      {saving ? (
        <div className="ac-saving" role="status" data-saving="true">
          <Spinner />
          保存中…
        </div>
      ) : null}
      {settingsError ? (
        <div className="ac-inline-error" data-error="settings">
          {settingsError || tr(props.t, "saveFailed", SETTINGS_SAVE_ERROR)}
        </div>
      ) : null}
    </section>
  );
}

function resolveJob(status: StatusResponse | null, scan: ScanResponse | null, state: ArchivePageState | null, job: unknown): RunJob | null {
  if (job && typeof job === "object") return job as RunJob;
  const fromState = state as unknown as { job?: unknown } | null;
  if (fromState && fromState.job && typeof fromState.job === "object") return fromState.job as RunJob;
  if (status?.job) return status.job;
  void scan;
  return null;
}

function isJobRunning(job: RunJob | null): boolean {
  return !!job && job.state === "running";
}

/** 按钮内联 loading 指示（纯 CSS；结构简单，不依赖外部图标）。 */
function Spinner(): ReactNode {
  return <span className="ac-spinner" aria-hidden="true" data-spinner="true" />;
}

interface ActionsBlockProps {
  readonly status?: unknown;
  readonly scan?: unknown;
  readonly state?: unknown;
  readonly selected?: unknown;
  readonly sessionIds?: unknown;
  readonly job?: unknown;
  readonly t?: Translate;
  readonly onScan?: () => unknown;
  readonly onOpenConfirm?: () => unknown;
  readonly onConfirm?: () => unknown;
  readonly onRun?: () => unknown;
  readonly onCancel?: () => unknown;
  readonly onCloseConfirm?: () => unknown;
  readonly onRefresh?: () => unknown;
  readonly onOpenDigest?: (sessionId: string) => unknown;
  readonly onToggleSession?: (sessionId: string) => unknown;
}

export function ActionsBlock(props: ActionsBlockProps): ReactNode {
  const status = asStatus(props.status);
  const scan = asScan(props.scan);
  const state = asState(props.state);
  const job = resolveJob(status, scan, state, props.job);
  const selected = resolveSelected({ selected: props.selected, sessionIds: props.sessionIds, state });
  const running = isJobRunning(job);
  const runtimeUnsupported = status?.runtime?.zstd === false || scan?.disabledReason === "RUNTIME_UNSUPPORTED";
  const compressionDisabled =
    status?.settings?.compressionEnabled === false || scan?.disabledReason === "COMPRESSION_DISABLED";
  const disabled = runtimeUnsupported || compressionDisabled || scan?.disabled === true;
  const loading = state?.phase === "loading" || (!state && !status);
  const scanning = state?.scanning === true;
  const refreshing = state?.refreshing === true;
  const starting = state?.starting === true;
  const scanDisabled = loading || running || disabled || scanning || starting;
  const startDisabled = running || disabled || scanning || selected.size === 0 || !scan;
  const confirmOpen = state?.confirmOpen === true;
  const confirmVisible = confirmOpen && !running && !disabled;
  const candidates = scan?.candidates ?? [];
  const scanTotals = scan?.totals;
  void POLL_INTERVAL_MS;

  return (
    <section className="ac-actions" aria-label="压缩操作">
      <div className="ac-action-row">
        <button
          type="button"
          className={`ac-button${scan ? "" : " ac-button-primary"}`}
          data-action="scan"
          disabled={scanDisabled}
          aria-busy={scanning ? "true" : undefined}
          onClick={() => {
            if (typeof props.onScan === "function") props.onScan();
          }}
        >
          {scanning ? (
            <>
              <Spinner />
              {tr(props.t, "scanning", "正在扫描…")}
            </>
          ) : scan ? (
            tr(props.t, "rescan", "重新扫描")
          ) : (
            tr(props.t, "scan", "扫描预览")
          )}
        </button>
        {confirmVisible ? null : (
          <button
            type="button"
            className={`ac-button${scan ? " ac-button-primary" : ""}`}
            data-action="start"
            disabled={startDisabled || starting}
            onClick={() => {
              if (typeof props.onOpenConfirm === "function") props.onOpenConfirm();
            }}
          >
            {tr(props.t, "start", "开始压缩")}
          </button>
        )}
        <button
          type="button"
          className="ac-button"
          data-action="refresh"
          disabled={loading || running || refreshing}
          aria-busy={refreshing ? "true" : undefined}
          onClick={() => {
            if (typeof props.onRefresh === "function") props.onRefresh();
          }}
        >
          {refreshing ? (
            <>
              <Spinner />
              刷新中…
            </>
          ) : (
            "刷新"
          )}
        </button>
        {scan ? (
          <span className="ac-scan-summary">
            {`候选 ${scanTotals?.candidates ?? candidates.length} 个 · 已选 ${selected.size} 个 · 扫描于 ${formatTime(scan.generatedAt)}`}
          </span>
        ) : null}
      </div>

      {scanning ? (
        <p className="ac-scan-progress" role="status" data-scanning="true">
          {tr(
            props.t,
            "scanningHint",
            "正在读取并校验归档会话日志，完成前请稍候；归档日志较大时可能需要数十秒。",
          )}
        </p>
      ) : null}

      {state?.phase === "ready" && state.error ? (
        <div className="ac-inline-error" role="alert" data-error="action">
          {state.error}
        </div>
      ) : null}

      {confirmVisible ? (
        <ConfirmPanel
          scan={scan}
          state={state}
          selected={selected}
          t={props.t}
          onConfirm={props.onConfirm ?? props.onRun}
          onCancel={props.onCancel ?? props.onCloseConfirm}
        />
      ) : null}

      {scan ? (
        <CandidateTable
          scan={scan}
          state={state}
          selected={selected}
          t={props.t}
          onToggleSession={props.onToggleSession}
        />
      ) : null}

      {job ? <JobProgress job={job} status={status} t={props.t} /> : null}
    </section>
  );
}

export function CandidateTable(props: {
  readonly scan?: unknown;
  readonly state?: unknown;
  readonly selected?: unknown;
  readonly sessionIds?: unknown;
  readonly t?: Translate;
  readonly onToggleSession?: (sessionId: string) => unknown;
}): ReactNode {
  const scan = asScan(props.scan);
  const candidates = (scan?.candidates ?? []) as readonly ScanCandidate[];
  const selected = resolveSelected({ selected: props.selected, sessionIds: props.sessionIds, state: props.state });
  return (
    <div className="ac-candidates">
      <h3 className="ac-section-title">压缩预览</h3>
      <div className="ac-table-scroll">
        <table className="ac-table ac-candidate-table">
          <thead>
            <tr>
              <th>选择</th>
              <th>会话</th>
              <th>项目</th>
              <th>级别/桶</th>
              <th>动作</th>
              <th>字节</th>
              <th>阻塞原因</th>
            </tr>
          </thead>
          <tbody>
            {candidates.map((candidate) => {
              const blocked = candidate.blocked !== null && candidate.blocked !== undefined;
              const checked = selected.has(candidate.sessionId);
              const beforeBytes = candidate.beforeBytes;
              return (
                <tr key={candidate.sessionId} data-session-id={candidate.sessionId} data-blocked={candidate.blocked ?? ""}>
                  <td className="ac-cell-check" data-label="选择">
                    <input
                      type="checkbox"
                      aria-label={`选择 ${candidate.title || candidate.sessionId}`}
                      data-session-id={candidate.sessionId}
                      checked={checked}
                      disabled={blocked}
                      onChange={() => {
                        if (typeof props.onToggleSession === "function") props.onToggleSession(candidate.sessionId);
                      }}
                    />
                  </td>
                  <td className="ac-cell-session" data-label="会话">
                    <span className="ac-session-title">{candidate.title || candidate.sessionId}</span>
                    <span className="ac-muted ac-session-id">{` #${candidate.sessionId.slice(0, 8)}`}</span>
                  </td>
                  <td data-label="项目">{candidate.projectKey}</td>
                  <td className="ac-cell-nowrap" data-label="级别/桶">
                    <span>{levelLabel(candidate.level)}</span>
                    <span className="ac-muted">{` ${candidate.bucketKey ?? ""}`}</span>
                  </td>
                  <td className="ac-cell-nowrap" data-label="动作" data-action={candidate.action}>{ACTION_LABELS[candidate.action] ?? candidate.action}</td>
                  <td className="ac-cell-nowrap" data-label="字节">{typeof beforeBytes === "number" ? formatBytes(beforeBytes) : "—"}</td>
                  <td data-label="阻塞原因" data-blocked={candidate.blocked ?? ""} data-fallback={candidate.fallback ?? ""}>
                    {blocked
                      ? skipReasonLabel(candidate.blocked ?? "NO_MODEL")
                      : candidate.fallback === "NO_MODEL"
                        ? "模型不可用，自动降级 L1 无损重封装"
                        : "—"}
                  </td>
                </tr>
              );
            })}
          </tbody>
        </table>
      </div>
      {candidates.length === 0 ? <div className="ac-muted">没有可压缩的候选会话。</div> : null}
    </div>
  );
}

function toCount(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

export function ConfirmPanel(props: {
  readonly scan?: unknown;
  readonly state?: unknown;
  readonly selected?: unknown;
  readonly sessionIds?: unknown;
  readonly candidates?: unknown;
  readonly counts?: { n?: unknown; a?: unknown; b?: unknown; total?: unknown; lossless?: unknown; digest?: unknown };
  readonly count?: unknown;
  readonly total?: unknown;
  readonly n?: unknown;
  readonly lossless?: unknown;
  readonly l1?: unknown;
  readonly losslessCount?: unknown;
  readonly a?: unknown;
  readonly digest?: unknown;
  readonly ai?: unknown;
  readonly digestCount?: unknown;
  readonly b?: unknown;
  readonly t?: Translate;
  readonly onConfirm?: () => unknown;
  readonly onRun?: () => unknown;
  readonly onCancel?: () => unknown;
  readonly onCloseConfirm?: () => unknown;
}): ReactNode {
  const scan = asScan(props.scan);
  const state = asState(props.state);
  const starting = state?.starting === true;
  const selected = resolveSelected({ selected: props.selected, sessionIds: props.sessionIds, state: props.state });
  const candidates = ((props.candidates as readonly ScanCandidate[] | undefined) ?? scan?.candidates ?? []) as readonly ScanCandidate[];
  const chosen = candidates.filter((candidate) => selected.has(candidate.sessionId));
  const counts = props.counts ?? {};
  const explicitN =
    toCount(props.n) ??
    toCount(props.count) ??
    toCount(props.total) ??
    toCount(props.counts?.n) ??
    toCount(props.counts?.total);
  const explicitA =
    toCount(props.a) ??
    toCount(props.lossless) ??
    toCount(props.l1) ??
    toCount(props.losslessCount) ??
    toCount(props.counts?.a) ??
    toCount(props.counts?.lossless);
  const explicitB =
    toCount(props.b) ??
    toCount(props.digest) ??
    toCount(props.ai) ??
    toCount(props.digestCount) ??
    toCount(props.counts?.b) ??
    toCount(props.counts?.digest);
  void counts;
  const n = explicitN ?? (chosen.length > 0 ? chosen.length : selected.size);
  const a = explicitA ?? chosen.filter((candidate) => candidate.action === "lossless").length;
  const b = explicitB ?? chosen.filter((candidate) => candidate.action === "digest").length;
  const template = tr(
    props.t,
    "confirmCount",
    "将处理 {n} 个会话（无损重封装 {a} 个，AI 摘要 {b} 个）。",
  );
  const countText = template
    .replace(/\{n\}/g, String(n))
    .replace(/\{a\}/g, String(a))
    .replace(/\{b\}/g, String(b));
  const emptySelection = n <= 0;

  return (
    <section className="ac-confirm" role="dialog" aria-label="确认压缩" data-confirm="open">
      <h3 className="ac-section-title">确认压缩</h3>
      <p className="ac-warning" data-confirm-text="irreversible">
        {tr(props.t, "irreversible", "压缩后将重写归档会话日志（不可逆，建议首次使用前设置备份模式为 keep）。")}
      </p>
      <p className="ac-privacy" data-confirm-text="privacy">
        {tr(
          props.t,
          "privacy",
          "压缩时会将抽取后的会话内容发送给你在 DSH 中配置的模型路由；插件不读取或保存密钥，也不向其它第三方发送数据。",
        )}
      </p>
      <p className="ac-muted" data-confirm-text="input-coverage">
        摘要只发送本会话的结构化抽取内容，并在 40,000 字符输入预算内按信息价值选择；不会发送完整会话日志。处理记录会显示抽取字符数、实际发送字符数与是否裁剪。
      </p>
      <p className="ac-confirm-count" data-confirm-text="count">
        {countText}
      </p>
      {emptySelection ? (
        <p className="ac-muted" data-confirm-hint="empty">
          {tr(props.t, "selectAtLeastOne", "请先在预览表中勾选至少一个会话。")}
        </p>
      ) : null}
      <div className="ac-action-row">
        <button
          type="button"
          className="ac-button ac-button-primary"
          data-action="confirm"
          disabled={starting || emptySelection}
          aria-busy={starting ? "true" : undefined}
          onClick={() => {
            if (typeof props.onConfirm === "function") props.onConfirm();
            else if (typeof props.onRun === "function") props.onRun();
          }}
        >
          {starting ? (
            <>
              <Spinner />
              正在启动…
            </>
          ) : (
            tr(props.t, "confirm", "确认压缩")
          )}
        </button>
        <button
          type="button"
          className="ac-button"
          data-action="cancel"
          disabled={starting}
          onClick={() => {
            if (typeof props.onCancel === "function") props.onCancel();
            else if (typeof props.onCloseConfirm === "function") props.onCloseConfirm();
          }}
        >
          {tr(props.t, "cancel", "取消")}
        </button>
      </div>
    </section>
  );
}

export function JobProgress(props: {
  readonly job?: unknown;
  readonly status?: unknown;
  readonly state?: unknown;
  readonly t?: Translate;
}): ReactNode {
  const status = asStatus(props.status);
  const state = asState(props.state);
  const job = resolveJob(status, null, state, props.job);
  if (!job) return null;
  const stateLabel = JOB_STATE_LABELS[job.state] ?? job.state;
  const totals = job.totals ?? { total: 0, completed: 0, failed: 0, skipped: 0 };
  const items = (job.items ?? []) as readonly RunJobItem[];
  return (
    <section className="ac-job" data-job-state={job.state}>
      <h3 className="ac-section-title">压缩进度</h3>
      <div className="ac-job-state">{`状态：${stateLabel}（${job.state}）`}</div>
      <div className="ac-job-totals">{`进度：${totals.completed}/${totals.total}（失败 ${totals.failed}，跳过 ${totals.skipped}）`}</div>
      {job.state === "running" ? (
        <div className="ac-warning" data-job-cancel="disabled">
          {tr(props.t, "cannotCancel", "运行期间不可取消")}
        </div>
      ) : null}
      {items.length > 0 ? (
        <ul className="ac-job-items">
          {items.map((item) => (
            <li key={item.sessionId} data-job-item={item.sessionId} data-item-state={item.state}>
              <span>{`#${item.sessionId.slice(0, 8)}`}</span>
              <span>{` ${levelLabel(item.level)}`}</span>
              <span>{` ${ACTION_LABELS[item.action] ?? item.action}`}</span>
              <span>{` ${item.state}`}</span>
              {item.error ? <span className="ac-error-text">{` ${item.error.code}: ${item.error.message}`}</span> : null}
              {typeof item.beforeBytes === "number" ? (
                <span className="ac-muted">
                  {typeof item.afterBytes === "number"
                    ? ` ${formatBytes(item.beforeBytes)} → ${formatBytes(item.afterBytes)}`
                    : ` 原始 ${formatBytes(item.beforeBytes)}`}
                </span>
              ) : typeof item.afterBytes === "number" ? (
                <span className="ac-muted">{` 当前 ${formatBytes(item.afterBytes)}`}</span>
              ) : null}
            </li>
          ))}
        </ul>
      ) : null}
      {job.state === "failed" ? <div className="ac-error-text">任务失败</div> : null}
    </section>
  );
}

export function SkippedSummary(props: {
  readonly scan?: unknown;
  readonly skipped?: unknown;
  readonly state?: unknown;
  readonly t?: Translate;
}): ReactNode {
  const scan = asScan(props.scan);
  const state = asState(props.state);
  const skipped = ((props.skipped as readonly SkippedSession[] | undefined) ??
    scan?.skipped ??
    state?.scan?.skipped ??
    []) as readonly SkippedSession[];
  if (!skipped || skipped.length === 0) return null;
  const summary = summarizeSkipped(skipped);
  return (
    <section className="ac-skipped" aria-label="跳过原因">
      <h3 className="ac-section-title">跳过会话</h3>
      <ul className="ac-skip-summary">
        {summary.map((entry) => (
          <li key={entry.reason} data-reason={entry.reason}>
            {`${skipReasonLabel(entry.reason)}（${entry.count}）`}
          </li>
        ))}
      </ul>
      <details className="ac-skip-details">
        <summary>展开列表</summary>
        <ul>
          {skipped.map((item, index) => (
            <li key={`${item.sessionId}-${index}`} data-reason={item.reason} data-session-id={item.sessionId}>
              {`${item.sessionId}：${skipReasonLabel(item.reason)}${item.detail ? ` — ${item.detail}` : ""}`}
            </li>
          ))}
        </ul>
      </details>
    </section>
  );
}

function SessionTable(props: {
  readonly sessions: readonly SessionRow[];
  readonly t?: Translate;
  readonly digestLoading?: string | null;
  readonly restoring?: string | null;
  readonly onOpenDigest?: (sessionId: string) => unknown;
  readonly onRestore?: (sessionId: string) => unknown;
}): ReactNode {
  const sessions = props.sessions ?? [];
  const digestLoading = props.digestLoading ?? null;
  const restoring = props.restoring ?? null;
  return (
    <div className="ac-table-scroll">
      <table className="ac-table ac-session-table">
        <thead>
          <tr>
            <th>会话</th>
            <th>状态</th>
            <th>级别</th>
            <th>原始大小</th>
            <th>当前大小</th>
            <th>节省</th>
            <th>最近处理</th>
            <th>操作</th>
          </tr>
        </thead>
        <tbody>
          {sessions.map((session) => {
            const hasRecord = session.lastProcessedAt !== null && session.lastProcessedAt !== undefined;
            const stateLabel = SESSION_STATE_LABELS[session.state] ?? session.state;
            return (
              <tr key={session.sessionId} data-session-id={session.sessionId} data-state={session.state}>
                <td className="ac-cell-session" data-label="会话">
                  <span className="ac-session-title">{session.title || session.sessionId}</span>
                  <span className="ac-muted ac-session-id">{` #${session.sessionId.slice(0, 8)}`}</span>
                </td>
                <td className="ac-cell-nowrap" data-label="状态">
                  <span>{stateLabel}</span>
                  {session.fallback === "NO_MODEL" ? <span className="ac-muted">（L1 兜底）</span> : null}
                  {session.error ? <span className="ac-error-text">{` ${session.error.code}`}</span> : null}
                </td>
                <td className="ac-cell-nowrap" data-label="级别">{levelLabel(session.level)}</td>
                <td className="ac-cell-nowrap" data-label="原始大小">{formatBytes(session.originalFileBytes)}</td>
                <td className="ac-cell-nowrap" data-label="当前大小">{formatBytes(session.currentFileBytes)}</td>
                <td className="ac-cell-nowrap" data-label="节省">{`${formatBytes(session.savedFileBytes)}（${formatPct(session.savedPct)}）`}</td>
                <td className="ac-cell-nowrap" data-label="最近处理">{session.lastProcessedAt !== null && session.lastProcessedAt !== undefined ? formatTime(session.lastProcessedAt) : "—"}</td>
                <td className="ac-cell-actions" data-label="操作">
                  <div className="ac-row-actions">
                    <button
                      type="button"
                      className="ac-button ac-button-small"
                      data-action="open-digest"
                      data-session-id={session.sessionId}
                      disabled={!hasRecord || digestLoading !== null}
                      aria-busy={digestLoading === session.sessionId ? "true" : undefined}
                      onClick={() => {
                        if (typeof props.onOpenDigest === "function") props.onOpenDigest(session.sessionId);
                      }}
                    >
                      {digestLoading === session.sessionId ? (
                        <>
                          <Spinner />
                          读取中…
                        </>
                      ) : (
                        tr(props.t, "viewDigest", "查看摘要")
                      )}
                    </button>
                    {session.backupAvailable ? (
                      <button
                        type="button"
                        className="ac-button ac-button-small"
                        data-action="restore-backup"
                        data-session-id={session.sessionId}
                        disabled={restoring !== null}
                        aria-busy={restoring === session.sessionId ? "true" : undefined}
                        onClick={() => {
                          if (typeof props.onRestore === "function") props.onRestore(session.sessionId);
                        }}
                      >
                        {restoring === session.sessionId ? (
                          <>
                            <Spinner />
                            恢复中…
                          </>
                        ) : (
                          "恢复备份"
                        )}
                      </button>
                    ) : null}
                  </div>
                </td>
              </tr>
            );
          })}
        </tbody>
      </table>
    </div>
  );
}

export function DetailsBlock(props: {
  readonly status?: unknown;
  readonly state?: unknown;
  readonly groups?: unknown;
  readonly t?: Translate;
  readonly onOpenDigest?: (sessionId: string) => unknown;
  readonly onRestore?: (sessionId: string) => unknown;
}): ReactNode {
  const status = asStatus(props.status);
  const state = asState(props.state);
  const digestLoading = state?.digestLoading ?? null;
  const restoring = state?.restoring ?? null;
  const sessions = status?.sessions ?? [];
  const groups: readonly SessionGroupProject[] = Array.isArray(props.groups)
    ? (props.groups as SessionGroupProject[])
    : groupSessions(sessions);
  const projectSummaries = status?.projects ?? [];
  const projectByKey = new Map(projectSummaries.map((project) => [project.projectKey, project]));
  const order: string[] = [];
  const seen = new Set<string>();
  for (const project of projectSummaries) {
    if (!seen.has(project.projectKey)) {
      seen.add(project.projectKey);
      order.push(project.projectKey);
    }
  }
  for (const group of groups) {
    if (!seen.has(group.projectKey)) {
      seen.add(group.projectKey);
      order.push(group.projectKey);
    }
  }
  const groupByKey = new Map(groups.map((group) => [group.projectKey, group]));

  return (
    <section className="ac-details" aria-label="归档会话明细">
      <h3 className="ac-section-title">会话明细</h3>
      {order.length === 0 ? <div className="ac-muted">暂无归档会话明细。</div> : null}
      {order.map((projectKey) => {
        const summary = projectByKey.get(projectKey);
        const group = groupByKey.get(projectKey);
        const buckets = group?.buckets ?? [];
        const projectSessions = group?.sessions ?? [];
        const totals = summary?.totals;
        const bucketKeyOf = (level: number, bucketKey: string | null) => `${level}:${bucketKey ?? ""}`;
        const bucketViews: { bucketKey: string | null; level: Level; sessions: SessionRow[] }[] = [];
        const seenBuckets = new Set<string>();
        for (const bucket of summary?.buckets ?? []) {
          const viewKey = bucketKeyOf(bucket.level, bucket.bucketKey ?? null);
          if (seenBuckets.has(viewKey)) continue;
          seenBuckets.add(viewKey);
          const grouped = buckets.find((item) => bucketKeyOf(item.level, item.bucketKey) === viewKey);
          bucketViews.push({
            bucketKey: bucket.bucketKey ?? null,
            level: bucket.level,
            sessions:
              grouped?.sessions ??
              projectSessions.filter(
                (session) => session.level === bucket.level && (session.bucketKey ?? null) === (bucket.bucketKey ?? null),
              ),
          });
        }
        for (const grouped of buckets) {
          const viewKey = bucketKeyOf(grouped.level, grouped.bucketKey);
          if (seenBuckets.has(viewKey)) continue;
          seenBuckets.add(viewKey);
          bucketViews.push({ bucketKey: grouped.bucketKey, level: grouped.level, sessions: grouped.sessions });
        }
        return (
          <div key={projectKey} className="ac-project" data-project-key={projectKey}>
            <h4 className="ac-project-title">{summary?.title || projectKey}</h4>
            <div className="ac-muted ac-project-key">{`项目：${projectKey}`}</div>
            {totals ? (
              <div className="ac-project-totals">
                {`小计：${totals.sessions} 个会话 · 压缩前 ${formatBytes(totals.originalFileBytes)} · 当前 ${formatBytes(totals.currentFileBytes)} · 节省 ${formatBytes(
                  totals.savedFileBytes,
                )}（${formatPct(totals.savedPct)}）`}
              </div>
            ) : projectSessions.length > 0 ? (
              <div className="ac-project-totals">{`小计：${projectSessions.length} 个会话`}</div>
            ) : null}
            {bucketViews.map((bucket) => {
              const bucketSummary = summary?.buckets.find(
                (item) => item.level === bucket.level && (item.bucketKey ?? null) === bucket.bucketKey,
              );
              return (
                <div
                  key={`${projectKey}:${bucket.level}:${bucket.bucketKey ?? ""}`}
                  className="ac-bucket"
                  data-bucket-key={bucket.bucketKey ?? ""}
                  data-level={bucket.level}
                >
                  <div className="ac-bucket-title">
                    <span>{`桶：${bucket.bucketKey ?? "—"}`}</span>
                    <span className="ac-muted">{` · ${levelLabel(bucket.level)}`}</span>
                  </div>
                  {bucketSummary ? (
                    <div className="ac-project-totals">
                      {`桶小计：${bucketSummary.sessions} 个会话 · 压缩前 ${formatBytes(bucketSummary.originalFileBytes)} · 当前 ${formatBytes(bucketSummary.currentFileBytes)} · 节省 ${formatBytes(bucketSummary.savedFileBytes)}（${formatPct(bucketSummary.savedPct)}）`}
                    </div>
                  ) : null}
                  <SessionTable
                    sessions={bucket.sessions}
                    t={props.t}
                    digestLoading={digestLoading}
                    restoring={restoring}
                    onOpenDigest={props.onOpenDigest}
                    onRestore={props.onRestore}
                  />
                </div>
              );
            })}
            {bucketViews.length === 0 && projectSessions.length > 0 ? (
              <SessionTable
                sessions={projectSessions}
                t={props.t}
                digestLoading={digestLoading}
                restoring={restoring}
                onOpenDigest={props.onOpenDigest}
                onRestore={props.onRestore}
              />
            ) : null}
          </div>
        );
      })}
    </section>
  );
}

function asStrings(value: unknown): string[] {
  return Array.isArray(value) ? value.filter((item): item is string => typeof item === "string") : [];
}

function DigestList(props: { readonly label: string; readonly items: unknown; readonly tone?: "todo" }): ReactNode {
  const items = asStrings(props.items);
  return (
    <section
      className={`ac-digest-card${props.tone === "todo" ? " ac-digest-card-todo" : ""}`}
      data-digest-section={props.label}
    >
      <div className="ac-digest-label">{props.label}</div>
      {items.length === 0 ? (
        <div className="ac-muted ac-digest-empty">（无）</div>
      ) : (
        <ul className="ac-digest-list">
          {items.map((item, index) => (
            <li key={`${props.label}-${index}`}>{item}</li>
          ))}
        </ul>
      )}
    </section>
  );
}

function resolveDigestProps(props: {
  readonly state?: unknown;
  readonly digest?: unknown;
  readonly detail?: unknown;
  readonly digestError?: unknown;
}): { detail: SessionDetail | null; digest: Digest | null; sessionId: string; error: string | null } {
  const state = asState(props.state);
  let detail: SessionDetail | null = (props.detail as SessionDetail | undefined) ?? null;
  let digest: Digest | null = null;
  let sessionId = "";
  let error: string | null =
    typeof props.digestError === "string" && props.digestError ? props.digestError : state?.digestError ?? null;

  const stateDigest = state?.digest ?? null;
  if (stateDigest && typeof stateDigest === "object") {
    if (!detail && (stateDigest as { detail?: SessionDetail }).detail) {
      detail = (stateDigest as { detail: SessionDetail }).detail;
    }
    if ((stateDigest as { sessionId?: string }).sessionId) sessionId = (stateDigest as { sessionId: string }).sessionId;
  }

  const raw = props.digest as Record<string, unknown> | null | undefined;
  if (raw && typeof raw === "object") {
    if ("detail" in raw) {
      if (!detail) detail = raw.detail as SessionDetail;
      if (typeof raw.sessionId === "string") sessionId = raw.sessionId;
    } else if ("chain" in raw || "bytes" in raw || "header" in raw || "lastAttempt" in raw) {
      if (!detail) detail = raw as unknown as SessionDetail;
    } else if ("summary" in raw || "facts" in raw || "openItems" in raw) {
      digest = raw as unknown as Digest;
    } else if (raw.digest && typeof raw.digest === "object") {
      if (!detail) detail = raw as unknown as SessionDetail;
    }
  }
  if (!detail && state?.digest?.detail) detail = state.digest.detail;
  if (detail) {
    sessionId = sessionId || detail.sessionId || "";
    if (!digest) digest = detail.digest ?? null;
  }
  return { detail, digest, sessionId, error };
}

export function DigestModal(props: {
  readonly state?: unknown;
  readonly digest?: unknown;
  readonly detail?: unknown;
  readonly digestError?: unknown;
  readonly t?: Translate;
  readonly onClose?: () => unknown;
  readonly onForceRedigest?: (sessionId: string) => unknown;
  readonly onRestore?: (sessionId: string) => unknown;
}): ReactNode {
  const resolved = resolveDigestProps(props);
  const { detail, digest, error } = resolved;
  if (!detail && !error) return null;
  const sessionId = resolved.sessionId || detail?.sessionId || "";
  const state = asState(props.state);
  const restoring = state?.restoring ?? null;
  const redigesting = state?.redigesting ?? null;
  const chain = (detail?.chain ?? []) as readonly ChainEntry[];
  const chainModel = [...chain].reverse().find((entry) => !!entry.model)?.model ?? null;
  const model = detail?.model ?? chainModel;
  const title = digest?.title || detail?.title || sessionId;
  return (
    <section className="ac-modal ac-digest" role="dialog" aria-modal="true" aria-label="会话摘要" tabIndex={-1}>
      <header className="ac-digest-header">
        <div className="ac-digest-heading">
          <h3 className="ac-digest-eyebrow">会话摘要</h3>
          {title ? (
            <div className="ac-digest-title">
              <span>{title}</span>
              {sessionId ? <span className="ac-muted ac-digest-id">{` #${sessionId.slice(0, 8)}`}</span> : null}
            </div>
          ) : null}
        </div>
      </header>
      <div className="ac-digest-body">
        {error ? (
          <div className="ac-alert ac-alert-error" role="alert" data-error="digest">
            {`无法读取会话摘要：${error}`}
          </div>
        ) : null}
        {detail ? (
          <>
            <div className="ac-digest-meta">
              <div className="ac-meta-pill">{`级别/桶：${levelLabel(detail.level)} · ${detail.bucketKey ?? "—"}`}</div>
              <div className="ac-meta-pill">{`模型：${model ? `${model.provider}/${model.model}` : "—"}`}</div>
              {detail.fallback === "NO_MODEL" ? (
                <div className="ac-meta-pill ac-meta-warn">当前为模型不可用时的 L1 无损兜底。</div>
              ) : null}
              {detail.inputMeta ? (
                <div className="ac-meta-pill ac-meta-wide">
                  {`摘要输入：${detail.inputMeta.source === "previous_digest" ? "上一级摘要" : "当前会话日志"} · 抽取 ${detail.inputMeta.extractedChars} 字符 · 实际发送 ${detail.inputMeta.sentChars} 字符 · ${detail.inputMeta.truncated ? "已裁剪" : "未裁剪"} · ${detail.inputMeta.chunks} 块`}
                </div>
              ) : null}
              {detail.usage ? (
                <div className="ac-meta-pill ac-meta-wide" data-usage="ai">{formatAiUsage(detail.usage)}</div>
              ) : null}
            </div>
            {detail.error ? (
              <div className="ac-alert ac-alert-error" role="alert" data-error="session">
                {`失败错误：${detail.error.code}：${detail.error.message}`}
              </div>
            ) : null}
            <section className="ac-digest-block" data-digest-section="summary">
              <div className="ac-digest-label">摘要</div>
              <p className="ac-digest-summary">{digest?.summary ? digest.summary : "（无）"}</p>
            </section>
            <div className="ac-digest-grid">
              <DigestList label="要点" items={digest?.facts} />
              <DigestList label="决策" items={digest?.decisions} />
              <DigestList label="涉及文件" items={digest?.files} />
              <DigestList label="偏好" items={digest?.preferences} />
              <DigestList label="未完成" items={digest?.openItems} tone="todo" />
            </div>
            {detail.lastAttempt ? (
              <div className="ac-digest-note" data-digest-section="last-attempt">
                <div className="ac-digest-label">上次尝试</div>
                <div>{`${detail.lastAttempt.action} · ${detail.lastAttempt.outcome} · 错误码：${detail.lastAttempt.code ?? "（无）"}`}</div>
              </div>
            ) : null}
            <section className="ac-digest-block" data-digest-section="chain">
              <div className="ac-digest-label">{`处理链（chain）`}</div>
              {chain.length === 0 ? (
                <div className="ac-muted">（无）</div>
              ) : (
                <ul className="ac-chain-list">
                  {chain.map((entry, index) => (
                    <li key={`${entry.bucketKey}-${entry.at}-${index}`} data-reason={entry.reason} data-level={entry.level}>
                      {`${levelLabel(entry.level)} · ${entry.bucketKey} · ${formatTime(entry.at)} · ${entry.reason}${
                        entry.model ? ` · ${entry.model.provider}/${entry.model.model}` : ""
                      }`}
                    </li>
                  ))}
                </ul>
              )}
            </section>
          </>
        ) : null}
      </div>
      <footer className="ac-digest-footer">
        {detail && detail.level >= 2 ? (
          <button
            type="button"
            className="ac-button"
            data-action="force-redigest"
            data-session-id={detail.sessionId}
            disabled={redigesting !== null || restoring !== null}
            aria-busy={redigesting === detail.sessionId ? "true" : undefined}
            onClick={() => {
              if (typeof props.onForceRedigest === "function") props.onForceRedigest(detail.sessionId);
            }}
          >
            {redigesting === detail.sessionId ? (
              <>
                <Spinner />
                正在重新生成…
              </>
            ) : (
              "强制重新生成 AI 摘要"
            )}
          </button>
        ) : null}
        {detail && detail.backupAvailable ? (
          <button
            type="button"
            className="ac-button"
            data-action="restore-backup"
            data-session-id={detail.sessionId}
            disabled={restoring !== null || redigesting !== null}
            aria-busy={restoring === detail.sessionId ? "true" : undefined}
            onClick={() => {
              if (typeof props.onRestore === "function") props.onRestore(detail.sessionId);
            }}
          >
            {restoring === detail.sessionId ? (
              <>
                <Spinner />
                恢复中…
              </>
            ) : (
              "恢复备份"
            )}
          </button>
        ) : null}
        <button
          type="button"
          className="ac-button"
          data-action="close-digest"
          onClick={() => {
            if (typeof props.onClose === "function") props.onClose();
          }}
        >
          {tr(props.t, "close", "关闭")}
        </button>
      </footer>
    </section>
  );
}

/**
 * 摘要弹窗的遮罩层：把 DigestModal 作为全屏浮层挂到 document.body，
 * 避免它落在长页面的最底部、被滚动容器裁在可视区之外。
 * 关闭路径：遮罩点击与 Escape（监听只在挂载期间存在）。
 */
export function DigestOverlay(props: { readonly onClose?: () => unknown; readonly children?: ReactNode }): ReactNode {
  const { onClose } = props;
  useEffect(() => {
    if (typeof document === "undefined" || typeof onClose !== "function") return undefined;
    const onKeyDown = (event: KeyboardEvent): void => {
      if (event.key !== "Escape") return;
      event.preventDefault();
      event.stopPropagation();
      onClose();
    };
    document.addEventListener("keydown", onKeyDown, true);
    return () => {
      document.removeEventListener("keydown", onKeyDown, true);
    };
  }, [onClose]);
  const overlay = (
    <div className="ac-modal-overlay" data-component="DigestOverlay">
      <div
        className="ac-modal-mask"
        data-modal-mask="true"
        aria-hidden="true"
        onClick={() => {
          if (typeof onClose === "function") onClose();
        }}
      />
      <div className="ac-modal-frame">{props.children}</div>
    </div>
  );
  if (typeof document !== "undefined" && document.body && typeof createPortal === "function") {
    return createPortal(overlay, document.body);
  }
  return overlay;
}

export function EmptyState(props: { readonly status?: unknown; readonly t?: Translate }): ReactNode {
  return (
    <div className="ac-empty" data-empty="true">
      {tr(props.t, "empty", "暂无归档会话。归档会话后，可在此查看占用与压缩情况。")}
    </div>
  );
}

export function ErrorState(props: {
  readonly state?: unknown;
  readonly error?: unknown;
  readonly message?: unknown;
  readonly t?: Translate;
  readonly onRetry?: () => unknown;
}): ReactNode {
  const state = asState(props.state);
  const raw = props.error ?? props.message ?? state?.error ?? "";
  const message = typeof raw === "string" ? raw : String(raw ?? "");
  return (
    <section className="ac-error-state" role="alert" data-error="status">
      <div className="ac-error-text">{`无法读取归档压缩状态：${message}`}</div>
      <button
        type="button"
        className="ac-button"
        data-action="retry"
        onClick={() => {
          if (typeof props.onRetry === "function") props.onRetry();
        }}
      >
        {tr(props.t, "retry", "重试")}
      </button>
    </section>
  );
}

export function Banners(props: {
  readonly status?: unknown;
  readonly scan?: unknown;
  readonly state?: unknown;
  readonly form?: unknown;
  readonly t?: Translate;
  readonly settingsInvalid?: boolean;
}): ReactNode {
  const status = asStatus(props.status);
  const scan = asScan(props.scan);
  const state = asState(props.state);
  const llm: LlmStatus | undefined = status?.llm ?? scan?.llm;
  const notice = state?.notice ?? null;
  const runtimeUnsupported = status?.runtime?.zstd === false || scan?.disabledReason === "RUNTIME_UNSUPPORTED";
  const compressionDisabled =
    status?.settings?.compressionEnabled === false ||
    scan?.disabledReason === "COMPRESSION_DISABLED" ||
    scan?.disabled === true;
  const rawValues = resolveSettingsValues(props.form, status);
  const invalid = props.settingsInvalid === true || (rawValues !== null && normalizeSettings(rawValues).invalid);

  return (
    <div className="ac-banners">
      {notice ? <div className="ac-banner" data-banner="notice">{notice}</div> : null}
      {status?.warnings && status.warnings.length > 0 ? (
        <div className="ac-banner ac-banner-warning" data-banner="warnings">
          {`运行警告：${status.warnings.join(", ")}`}
        </div>
      ) : null}
      {llm && !llm.available ? (
        <div className="ac-banner ac-banner-warning" data-banner="llm">
          {llm.reason === "NO_LLM_SERVICE"
            ? tr(props.t, "llmUnavailable", "LLM 服务不可用")
            : tr(
                props.t,
                "noModel",
                "模型路由不可用：L2–L5 会自动降级 L1 无损重封装，模型恢复后可重新扫描升级",
              )}
        </div>
      ) : null}
      {runtimeUnsupported ? (
        <div className="ac-banner ac-banner-error" data-banner="runtime">
          {tr(
            props.t,
            "runtimeUnsupported",
            "当前 Node 运行时不支持 zstd，归档压缩不可用。",
          )}
        </div>
      ) : null}
      {compressionDisabled ? (
        <div className="ac-banner ac-banner-warning" data-banner="disabled">
          {tr(
            props.t,
            "compressionDisabled",
            "归档压缩已关闭；设置页仍可查看占用与摘要。",
          )}
        </div>
      ) : null}
      {invalid ? (
        <div className="ac-banner ac-banner-warning" data-banner="invalid-settings">
          {tr(props.t, "invalidSettings", INVALID_SETTINGS_MESSAGE)}
        </div>
      ) : null}
    </div>
  );
}

export const __components = {
  HeaderView,
  OverviewCards,
  SettingsBlock,
  ActionsBlock,
  CandidateTable,
  ConfirmPanel,
  JobProgress,
  SkippedSummary,
  DetailsBlock,
  DigestModal,
  DigestOverlay,
  ArchiveCompressionView,
  EmptyState,
  ErrorState,
  Banners,
};

// ---------------------------------------------------------------------------
// 图标
// ---------------------------------------------------------------------------

export function ArchiveCompressionIcon(props: { readonly size?: number; readonly active?: boolean }): ReactNode {
  const size = typeof props.size === "number" && props.size > 0 ? props.size : 16;
  return (
    <svg
      xmlns="http://www.w3.org/2000/svg"
      viewBox="0 0 16 16"
      width={size}
      height={size}
      fill="none"
      stroke="currentColor"
      strokeWidth={1.3}
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden={props.active ? "false" : "true"}
      data-icon="archive-compression"
    >
      <path d="M2 2.5h12v3H2z" />
      <path d="M3 5.5v7.5a.5.5 0 0 0 .5.5h9a.5.5 0 0 0 .5-.5V5.5" />
      <path d="M6 8h4" />
      <path d="M6 10.5h4" />
    </svg>
  );
}

// ---------------------------------------------------------------------------
// 样式（仅 --dsw-alias-* 主题 token；内联 <style>；无外部资源）
// ---------------------------------------------------------------------------

/** 当前页面会话内复用上次扫描预览与勾选；切换页面后不必每次重新扫描。 */
const pageScanCache = createScanCache();

const PAGE_CSS = `
.ac-panel { box-sizing: border-box; display: flex; flex-direction: column; flex: 1 1 auto; min-height: 0; height: 100%; overflow-y: auto; padding: calc(28px + var(--dsh-frame-top-clearance, 0px)) clamp(24px, 4vw, 48px) 48px; }
.ac-panel-inner { flex: none; width: 100%; max-width: 960px; margin: 0 auto; }
@media (max-width: 767px) { .ac-panel { padding-left: 20px; padding-right: 20px; } }
.ac-page { display: flex; flex-direction: column; gap: 16px; color: var(--dsw-alias-label-primary); font-size: 13px; line-height: 1.5; }
.ac-header .ac-title { margin: 0; font-size: 18px; font-weight: 600; color: var(--dsw-alias-label-primary); }
.ac-version { margin-left: 8px; font-size: 12px; font-weight: 400; color: var(--dsw-alias-label-secondary); }
.ac-subtitle { margin: 4px 0 0; color: var(--dsw-alias-label-secondary); }
.ac-cards { display: grid; grid-template-columns: repeat(auto-fit, minmax(160px, 1fr)); gap: 12px; }
.ac-card { min-width: 0; background: var(--dsw-alias-bg-layer-2); border: 1px solid var(--dsw-alias-border-l2); border-radius: 8px; padding: 12px; }
.ac-card-label { color: var(--dsw-alias-label-secondary); font-size: 12px; }
.ac-card-value { margin-top: 4px; font-size: 18px; font-weight: 600; color: var(--dsw-alias-label-primary); overflow-wrap: anywhere; }
.ac-card-pct { color: var(--dsw-alias-brand-primary); }
.ac-card-sub { margin-top: 4px; color: var(--dsw-alias-label-secondary); font-size: 12px; overflow-wrap: anywhere; }
.ac-section-title { margin: 0 0 8px; font-size: 14px; font-weight: 600; color: var(--dsw-alias-label-primary); }
.ac-settings, .ac-actions, .ac-skipped, .ac-details, .ac-job, .ac-confirm { border: 1px solid var(--dsw-alias-border-l2); border-radius: 8px; padding: 12px; background: var(--dsw-alias-bg-layer-2); }
.ac-details, .ac-candidates { container-type: inline-size; container-name: ac-table; }
.ac-field { margin-bottom: 12px; display: flex; flex-direction: column; gap: 6px; }
.ac-fieldset { border: 1px solid var(--dsw-alias-border-l2); border-radius: 6px; padding: 8px 12px; min-width: 0; }
.ac-field-label { font-weight: 600; color: var(--dsw-alias-label-primary); }
.ac-select { max-width: 240px; padding: 4px 8px; border: 1px solid var(--dsw-alias-border-l2); border-radius: 6px; background: var(--dsw-alias-bg-layer-2); color: var(--dsw-alias-label-primary); }
.ac-hint, .ac-muted { color: var(--dsw-alias-label-secondary); font-size: 12px; }
.ac-privacy-hint { margin: 4px 0 0; flex-basis: 100%; }
.ac-checkbox, .ac-radio { display: inline-flex; align-items: center; gap: 6px; margin-right: 16px; }
.ac-llm { margin-top: 8px; color: var(--dsw-alias-label-secondary); }
.ac-action-row { display: flex; flex-wrap: wrap; align-items: center; gap: 8px; margin: 8px 0; }
.ac-scan-progress { margin: 0 0 8px; color: var(--dsw-alias-label-secondary); font-size: 12px; }
.ac-scan-summary { color: var(--dsw-alias-label-secondary); font-size: 12px; }
.ac-confirm { margin: 8px 0 12px; }
.ac-button { padding: 5px 12px; border: 1px solid var(--dsw-alias-border-l2); border-radius: 6px; background: var(--dsw-alias-bg-layer-2); color: var(--dsw-alias-label-primary); cursor: pointer; white-space: nowrap; }
.ac-button:disabled { opacity: 0.5; cursor: not-allowed; }
.ac-spinner { display: inline-block; box-sizing: border-box; width: 12px; height: 12px; margin-right: 6px; border: 2px solid currentColor; border-right-color: transparent; border-radius: 50%; vertical-align: -2px; opacity: 0.75; animation: ac-spin 0.8s linear infinite; }
@keyframes ac-spin { from { transform: rotate(0deg); } to { transform: rotate(360deg); } }
@media (prefers-reduced-motion: reduce) { .ac-spinner { animation-duration: 2.4s; } }
.ac-button-primary { border-color: var(--dsw-alias-brand-primary); color: var(--dsw-alias-brand-primary); }
.ac-button-small { padding: 2px 8px; font-size: 12px; }
.ac-table-scroll { width: 100%; max-width: 100%; overflow-x: auto; }
.ac-table { width: 100%; border-collapse: collapse; font-size: 12px; }
.ac-session-table, .ac-candidate-table { min-width: 780px; }
.ac-table th, .ac-table td { text-align: left; padding: 5px 8px; border-bottom: 1px solid var(--dsw-alias-border-l2); vertical-align: top; }
.ac-table th { color: var(--dsw-alias-label-secondary); font-weight: 600; white-space: nowrap; }
.ac-table td { overflow-wrap: anywhere; }
.ac-table tbody tr:last-child td { border-bottom: none; }
.ac-cell-nowrap { white-space: nowrap; }
.ac-cell-actions { white-space: nowrap; }
.ac-row-actions { display: inline-flex; flex-wrap: nowrap; align-items: center; gap: 6px; }
.ac-session-title { overflow-wrap: anywhere; }
.ac-session-id { overflow-wrap: anywhere; }
.ac-warning { color: var(--dsw-alias-state-error-primary); }
.ac-privacy { color: var(--dsw-alias-label-secondary); }
.ac-confirm-count { color: var(--dsw-alias-label-primary); font-weight: 600; }
.ac-banner { padding: 8px 12px; border-radius: 6px; border: 1px solid var(--dsw-alias-border-l2); margin-bottom: 6px; overflow-wrap: anywhere; }
.ac-banner-error { color: var(--dsw-alias-state-error-primary); border-color: var(--dsw-alias-state-error-primary); }
.ac-banner-warning { color: var(--dsw-alias-label-primary); border-color: var(--dsw-alias-brand-primary); }
.ac-inline-error, .ac-error-text { color: var(--dsw-alias-state-error-primary); overflow-wrap: anywhere; }
.ac-empty { padding: 16px; text-align: center; color: var(--dsw-alias-label-secondary); border: 1px dashed var(--dsw-alias-border-l2); border-radius: 8px; }
.ac-project { margin-top: 12px; }
.ac-project-title { margin: 0; font-size: 13px; font-weight: 600; color: var(--dsw-alias-label-primary); overflow-wrap: anywhere; }
.ac-project-totals { color: var(--dsw-alias-label-secondary); font-size: 12px; margin: 2px 0 6px; overflow-wrap: anywhere; }
.ac-project-key { overflow-wrap: anywhere; }
.ac-bucket { margin: 8px 0 8px 8px; min-width: 0; }
.ac-bucket-title { font-weight: 600; color: var(--dsw-alias-label-primary); margin-bottom: 4px; overflow-wrap: anywhere; }
.ac-job-items, .ac-skip-summary { margin: 6px 0; padding-left: 18px; overflow-wrap: anywhere; }
.ac-job-items li, .ac-skip-summary li, .ac-skip-details li { overflow-wrap: anywhere; }
.ac-job-totals, .ac-job-state { overflow-wrap: anywhere; }
.ac-skip-summary { list-style: disc; }
.ac-skip-details { margin-top: 6px; }
.ac-digest-label { font-size: 12px; font-weight: 600; color: var(--dsw-alias-label-secondary); margin-bottom: 4px; }
.ac-digest-empty { font-size: 12px; }
.ac-digest-grid { display: grid; grid-template-columns: repeat(auto-fit, minmax(220px, 1fr)); gap: 10px; align-items: start; }
.ac-digest-card { min-width: 0; border: 1px solid var(--dsw-alias-border-l2); border-radius: 8px; padding: 10px 12px; background: var(--dsw-alias-bg-layer-1); }
.ac-digest-card-todo { border-color: var(--dsw-alias-border-l3); }
.ac-digest-list { margin: 0; padding-left: 16px; display: flex; flex-direction: column; gap: 4px; }
.ac-digest-list li { line-height: 1.55; overflow-wrap: anywhere; }
.ac-digest-block { min-width: 0; }
.ac-digest-summary { margin: 0; padding: 10px 12px; border-left: 3px solid var(--dsw-alias-brand-primary); border-radius: 6px; background: var(--dsw-alias-bg-module-platform); color: var(--dsw-alias-label-primary); line-height: 1.7; white-space: pre-wrap; overflow-wrap: anywhere; }
.ac-digest-note { border: 1px dashed var(--dsw-alias-border-l3); border-radius: 8px; padding: 8px 12px; font-size: 12px; color: var(--dsw-alias-label-secondary); overflow-wrap: anywhere; }
.ac-chain-list { margin: 0; padding: 0; list-style: none; display: flex; flex-direction: column; gap: 6px; }
.ac-chain-list li { padding: 6px 10px; border-radius: 6px; background: var(--dsw-alias-bg-module-platform); color: var(--dsw-alias-label-secondary); font-size: 12px; line-height: 1.55; overflow-wrap: anywhere; }
.ac-alert { padding: 8px 12px; border-radius: 8px; font-size: 12px; line-height: 1.55; overflow-wrap: anywhere; }
.ac-alert-error { color: var(--dsw-alias-state-error-primary); background: var(--dsw-alias-interactive-bg-hover-danger); border: 1px solid var(--dsw-alias-border-l3); }
.ac-modal { width: 100%; max-height: 100%; box-sizing: border-box; display: flex; flex-direction: column; overflow: hidden; margin: 0; padding: 0; border: 1px solid var(--dsw-alias-border-l3); border-radius: 12px; background: var(--dsw-alias-bg-layer-2); color: var(--dsw-alias-label-primary); box-shadow: var(--dsw-elevation-prominent, 0 12px 40px rgba(0, 0, 0, 0.18)); }
.ac-modal:focus { outline: none; }
.ac-modal-overlay { position: fixed; inset: 0; z-index: 1100; display: flex; align-items: center; justify-content: center; padding: 24px; box-sizing: border-box; }
.ac-modal-mask { position: absolute; inset: 0; background: var(--dsw-alias-bg-mask-1, rgba(0, 0, 0, 0.24)); backdrop-filter: var(--dsw-mask-blur, none); }
.ac-modal-frame { position: relative; z-index: 1; display: flex; flex-direction: column; width: min(760px, 100%); max-height: min(86vh, 880px); min-height: 0; }
.ac-digest-header { flex: none; display: flex; align-items: flex-start; justify-content: space-between; gap: 12px; padding: 18px 22px 12px; border-bottom: 1px solid var(--dsw-alias-border-l1); }
.ac-digest-heading { min-width: 0; }
.ac-digest-eyebrow { margin: 0; font-size: 12px; font-weight: 600; letter-spacing: 0.02em; color: var(--dsw-alias-label-secondary); }
.ac-digest-title { margin-top: 4px; font-size: 17px; font-weight: 600; line-height: 1.4; color: var(--dsw-alias-label-primary); overflow-wrap: anywhere; }
.ac-digest-id { font-weight: 400; font-size: 12px; }
.ac-digest-body { flex: 1 1 auto; min-height: 0; overflow-y: auto; padding: 16px 22px 18px; display: flex; flex-direction: column; gap: 14px; overflow-wrap: anywhere; overscroll-behavior: contain; }
.ac-digest-meta { display: flex; flex-wrap: wrap; gap: 6px; }
.ac-meta-pill { max-width: 100%; padding: 4px 9px; border-radius: 6px; background: var(--dsw-alias-bg-module-platform); color: var(--dsw-alias-label-secondary); font-size: 12px; line-height: 1.55; overflow-wrap: anywhere; }
.ac-meta-wide { flex: 1 1 100%; }
.ac-meta-warn { color: var(--dsw-alias-state-warn-label); }
.ac-digest-footer { flex: none; display: flex; flex-wrap: wrap; justify-content: flex-end; align-items: center; gap: 8px; padding: 12px 22px; border-top: 1px solid var(--dsw-alias-border-l1); background: var(--dsw-alias-bg-layer-2); border-radius: 0 0 12px 12px; }

@container ac-table (max-width: 799px) {
  .ac-table { min-width: 0; }
  .ac-table-scroll { overflow-x: visible; }
  .ac-table, .ac-table tbody, .ac-table tr, .ac-table td { display: block; width: auto; }
  .ac-table thead { display: none; }
  .ac-table tr { border: 1px solid var(--dsw-alias-border-l2); border-radius: 8px; padding: 8px 10px; margin: 8px 0; background: var(--dsw-alias-bg-layer-2); }
  .ac-table td { border: none; padding: 3px 0; display: flex; gap: 8px; align-items: baseline; white-space: normal; text-align: left; }
  .ac-table td::before { content: attr(data-label); flex: 0 0 76px; color: var(--dsw-alias-label-secondary); font-size: 12px; font-weight: 400; }
  .ac-table td.ac-cell-session { display: block; padding-bottom: 4px; }
  .ac-table td.ac-cell-session::before { content: none; }
  .ac-table td.ac-cell-session .ac-session-title { font-weight: 600; }
  .ac-table td.ac-cell-session .ac-session-id { display: block; margin-left: 0; }
  .ac-table td.ac-cell-actions::before { content: none; }
  .ac-table td.ac-cell-actions { padding-top: 6px; white-space: normal; }
  .ac-table td.ac-cell-nowrap { white-space: normal; }
}
@media (max-width: 767px) {
  .ac-modal-overlay { padding: 12px; }
  .ac-modal-frame { max-height: calc(100vh - 24px); }
}
`;

// ---------------------------------------------------------------------------
// Thin container（订阅控制器、挂载时 loadStatus、running 时轮询、卸载 dispose）
// ---------------------------------------------------------------------------

interface ArchiveCompressionPageProps {
  readonly form?: unknown;
  readonly t?: Translate;
  readonly close?: () => void;
}

/** 呈现层默认状态：无控制器状态时（静态渲染/fixture）按“加载中”空页面展示。 */
const EMPTY_PAGE_STATE: ArchivePageState = {
  phase: "loading",
  error: null,
  status: null,
  scan: null,
  selected: new Set<string>(),
  scanning: false,
  refreshing: false,
  starting: false,
  digestLoading: null,
  restoring: null,
  redigesting: null,
  confirmOpen: false,
  digest: null,
  digestError: null,
  polling: false,
  saving: false,
  settingsError: null,
  notice: null,
  sweeping: false,
};

export interface ArchiveCompressionViewProps {
  readonly state?: unknown;
  readonly form?: unknown;
  readonly t?: Translate;
  readonly onRetry?: () => unknown;
  readonly onRefresh?: () => unknown;
  readonly onScan?: () => unknown;
  readonly onOpenConfirm?: () => unknown;
  readonly onConfirm?: () => unknown;
  readonly onCancelConfirm?: () => unknown;
  readonly onToggleSession?: (sessionId: string) => unknown;
  readonly onOpenDigest?: (sessionId: string) => unknown;
  readonly onRestore?: (sessionId: string) => unknown;
  readonly onForceRedigest?: (sessionId: string) => unknown;
  readonly onCloseDigest?: () => unknown;
  readonly onSetSetting?: (field: string, value: unknown) => unknown;
  readonly onRunSweep?: () => unknown;
}

/**
 * 页面呈现层（纯 props）：状态全部来自 state，操作全部走回调。
 * 控制器只负责把 state 和回调接进来；测试可直接渲染该组件校验状态传递
 * （例如会话明细的读取中状态与摘要浮层）。
 */
export function ArchiveCompressionView(props: ArchiveCompressionViewProps): ReactNode {
  const state = asState(props.state) ?? EMPTY_PAGE_STATE;
  const form = props.form ?? null;
  const t = props.t;
  const status = state.status;
  const loading = state.phase === "loading" && !status;
  const empty = !!status && status.totals.archivedSessions === 0;
  const openDigest = (sessionId: string): void => {
    if (typeof props.onOpenDigest === "function") props.onOpenDigest(sessionId);
  };
  const restoreBackup = (sessionId: string): void => {
    if (typeof props.onRestore === "function") props.onRestore(sessionId);
  };
  const refresh = (): void => {
    if (typeof props.onRefresh === "function") props.onRefresh();
  };
  return (
    <section className="ac-page" data-component="ArchiveCompressionPage">
      <style>{PAGE_CSS}</style>
      <HeaderView status={status} t={t} />
      <Banners status={status} scan={state.scan} state={state} form={form} t={t} />
      {state.phase === "error" ? (
        <ErrorState
          state={state}
          error={state.error}
          t={t}
          onRetry={() => {
            if (typeof props.onRetry === "function") props.onRetry();
            else refresh();
          }}
        />
      ) : null}
      {loading ? (
        <div className="ac-loading" data-loading="true">
          {tr(t, "loading", "正在加载归档占用…")}
        </div>
      ) : null}
      {status ? <OverviewCards status={status} t={t} /> : null}
      <SettingsBlock
        form={form}
        status={status}
        scan={state.scan}
        state={state}
        t={t}
        saving={state.saving}
        settingsError={state.settingsError}
        sweeping={state.sweeping}
        onSetSetting={(field, value) => {
          if (typeof props.onSetSetting === "function") props.onSetSetting(field, value);
        }}
        onRunSweep={() => {
          if (typeof props.onRunSweep === "function") props.onRunSweep();
        }}
      />
      {empty ? <EmptyState status={status} t={t} /> : null}
      <ActionsBlock
        status={status}
        scan={state.scan}
        state={state}
        t={t}
        onRefresh={refresh}
        onScan={() => {
          if (typeof props.onScan === "function") props.onScan();
        }}
        onOpenConfirm={() => {
          if (typeof props.onOpenConfirm === "function") props.onOpenConfirm();
        }}
        onConfirm={() => {
          if (typeof props.onConfirm === "function") props.onConfirm();
        }}
        onCancel={() => {
          if (typeof props.onCancelConfirm === "function") props.onCancelConfirm();
        }}
        onToggleSession={(sessionId) => {
          if (typeof props.onToggleSession === "function") props.onToggleSession(sessionId);
        }}
        onOpenDigest={openDigest}
      />
      <SkippedSummary scan={state.scan} t={t} />
      {status && !empty ? (
        <DetailsBlock
          status={status}
          state={state}
          t={t}
          onOpenDigest={openDigest}
          onRestore={restoreBackup}
        />
      ) : null}
      {state.digest || state.digestError ? (
        <DigestOverlay onClose={props.onCloseDigest}>
          <DigestModal
            state={state}
            t={t}
            onClose={props.onCloseDigest}
            onForceRedigest={(sessionId) => {
              if (typeof props.onForceRedigest === "function") props.onForceRedigest(sessionId);
            }}
            onRestore={restoreBackup}
          />
        </DigestOverlay>
      ) : null}
    </section>
  );
}

export function ArchiveCompressionPage(props: ArchiveCompressionPageProps): ReactNode {
  const form = props.form ?? null;
  const t = props.t;
  const controllerRef = useRef<ArchivePageController | null>(null);
  if (controllerRef.current === null) {
    controllerRef.current = createArchivePageController({
      fetchJson: createFetchJson(),
      form: form as never,
      now: () => Date.now(),
      scanCache: pageScanCache,
    });
  }
  const controller = controllerRef.current;
  const state = useSyncExternalStore(controller.subscribe, controller.getState, controller.getState);

  useEffect(() => {
    void controller.loadStatus();
    const refreshTimer = setInterval(() => {
      void controller.loadStatus();
    }, 10_000);
    return () => {
      clearInterval(refreshTimer);
      controller.dispose();
    };
  }, [controller]);

  const jobState = state.status?.job?.state ?? null;
  useEffect(() => {
    if (jobState === "running") controller.startPolling();
    else controller.stopPolling();
  }, [controller, jobState]);

  return (
    <ArchiveCompressionView
      state={state}
      form={form}
      t={t}
      onRetry={() => { void controller.refresh(); }}
      onRefresh={() => { void controller.refresh(); }}
      onScan={() => { void controller.scan(); }}
      onOpenConfirm={() => controller.openConfirm()}
      onConfirm={() => { void controller.confirmRun(); }}
      onCancelConfirm={() => controller.closeConfirm()}
      onToggleSession={(sessionId) => controller.toggleSession(sessionId)}
      onOpenDigest={(sessionId) => { void controller.openDigest(sessionId); }}
      onRestore={(sessionId) => { void controller.restoreBackup(sessionId); }}
      onForceRedigest={(sessionId) => { void controller.forceRedigest(sessionId); }}
      onCloseDigest={() => controller.closeDigest()}
      onSetSetting={(field, value) => { void controller.setSetting(field, value); }}
      onRunSweep={() => { void controller.runSweepNow(); }}
    />
  );
}

/** 顶部面板入口：把同一张归档压缩页面放进 main 槽位，由 sidebar.panellist 按 id 选中。 */
export function ArchiveCompressionPanel(props: ArchiveCompressionPageProps): ReactNode {
  return (
    <div className="ac-panel" data-component="ArchiveCompressionPanel">
      <style>{PAGE_CSS}</style>
      <div className="ac-panel-inner">
        <ArchiveCompressionPage form={props.form} t={props.t} />
      </div>
    </div>
  );
}

// ---------------------------------------------------------------------------
// 插件注册（settings.section / main / sidebar.panellist + locale + configForms）
// ---------------------------------------------------------------------------

interface ClientLocaleService {
  register(namespace: string, dictionaries: Record<string, Record<string, string>>): () => void;
  bind(namespace: string): (key: string, ...args: unknown[]) => string;
}

interface ClientSlotRegistration {
  name: string;
  id?: string;
  key?: string;
  order?: number;
  label?: () => string;
  locale: string;
  inject?: () => unknown;
}

interface ClientSlotsService {
  inject(name: string, effect: () => (() => void) | void): unknown;
  register(spec: ClientSlotRegistration, component: unknown): (() => void) | void;
}

interface ClientConfigFormsService {
  get(rowId: string): unknown;
}

interface ClientContextLike {
  effect?(effect: () => (() => void) | void, label: string): unknown;
  locale: ClientLocaleService;
  slots: ClientSlotsService;
  configForms: ClientConfigFormsService;
}

export const inject = ["slots", "locale", "configForms"];

export function apply(ctx: ClientContextLike): void {
  const registerLocale = () => ctx.locale.register("archiveCompression", { zh, en });
  if (typeof ctx.effect === "function") {
    ctx.effect(registerLocale, "archive-compression: locale");
  } else {
    registerLocale();
  }

  const form = ctx.configForms.get("archive-compression");

  const registerSection = () =>
    ctx.slots.register(
      {
        name: "settings.section",
        id: "archive-compression",
        order: 60,
        label: () => ctx.locale.bind("archiveCompression")("nav"),
        locale: "archiveCompression",
        inject: () => ({ form }),
      },
      ArchiveCompressionPage,
    );

  const registerIcon = () =>
    ctx.slots.register(
      {
        name: "settings.section.icon",
        id: "archive-compression",
        locale: "archiveCompression",
      },
      ArchiveCompressionIcon,
    );

  const registerMainPanel = () =>
    ctx.slots.register(
      {
        name: "main",
        key: "archive-compression",
        locale: "archiveCompression",
        inject: () => ({ form }),
      },
      ArchiveCompressionPanel,
    );

  const registerNavIcon = () =>
    ctx.slots.register(
      {
        name: "sidebar.panellist",
        id: "archive-compression",
        order: 5,
        label: () => ctx.locale.bind("archiveCompression")("nav"),
        locale: "archiveCompression",
      },
      ArchiveCompressionIcon,
    );

  if (typeof ctx.slots.inject === "function") {
    ctx.slots.inject("settings.section", registerSection);
    ctx.slots.inject("settings.section.icon", registerIcon);
    ctx.slots.inject("main", registerMainPanel);
    ctx.slots.inject("sidebar.panellist", registerNavIcon);
  } else {
    registerSection();
    registerIcon();
    registerMainPanel();
    registerNavIcon();
  }
}

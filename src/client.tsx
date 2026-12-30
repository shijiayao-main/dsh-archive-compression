// 归档压缩设置页（settings.section）：thin container + 纯 props 呈现组件。
// React 由宿主模块表提供（external react / react/jsx-runtime）；不 require 任何
// 宿主客户端运行时包；不加载外部资源；不直接发起网络请求。
import type { ReactNode } from "react";
import { useEffect, useRef, useState, useSyncExternalStore } from "react";
import { createPortal } from "react-dom";
import {
  AUTO_ARCHIVE_DAYS_OPTIONS,
  BACKUP_MODES,
  type ChainEntry,
  type Digest,
  type Level,
  type LlmStatus,
  type ProjectSummary,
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
import {
  DICTIONARIES,
  en,
  formatAiUsage,
  hasKey,
  ja,
  tr,
  zh,
  type Translate,
} from "./client-i18n";

export { en, ja, zh };

/** 构建时由 scripts/build.mjs 从 package.json 注入的插件版本。 */
declare const __ARCHIVE_PLUGIN_VERSION__: string;
const PLUGIN_VERSION =
  typeof __ARCHIVE_PLUGIN_VERSION__ === "string" && __ARCHIVE_PLUGIN_VERSION__.length > 0
    ? __ARCHIVE_PLUGIN_VERSION__
    : "";

// ---------------------------------------------------------------------------
// 本地化 label 辅助：未知枚举值原样显示，不因缺 key 变成 key 本身
// ---------------------------------------------------------------------------

function actionLabel(t: Translate, action: string): string {
  const key = `action.${action}`;
  return hasKey(key) ? tr(t, key as "action.lossless") : action;
}

function sessionStateLabel(t: Translate, state: string): string {
  const key = `state.${state}`;
  return hasKey(key) ? tr(t, key as "state.unprocessed") : state;
}

function jobStateLabel(t: Translate, state: string): string {
  const key = `state.${state}`;
  return hasKey(key) ? tr(t, key as "state.running") : state;
}

function backupModeLabel(t: Translate, mode: string): string {
  if (mode === "keep") return tr(t, "settings.backupKeep");
  if (mode === "none") return tr(t, "settings.backupNone");
  return mode;
}

function autoArchiveDaysLabel(t: Translate, days: number): string {
  return days === 0
    ? tr(t, "settings.autoArchiveNever")
    : tr(t, "settings.autoArchiveDaysOption", { days });
}

/**
 * 控制器消息优先按 key 本地化；Host 返回的原始 message 保持原文。
 * 无 key 时返回源语言字符串。
 */
function localizedMessage(t: Translate, key: string | null | undefined, params: Record<string, unknown> | null | undefined, fallback: string | null | undefined): string | null {
  if (key && hasKey(key)) return tr(t, key as "error.selectFirst", params ?? undefined);
  return fallback ?? null;
}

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
        {tr(props.t, "title")}
        {PLUGIN_VERSION ? (
          <span className="ac-version" data-plugin-version={PLUGIN_VERSION}>{`v${PLUGIN_VERSION}`}</span>
        ) : null}
      </h2>
      <p className="ac-subtitle">{tr(props.t, "header.summary", { archived, bytes: formatBytes(currentBytes) })}</p>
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
    <section className="ac-cards" aria-label={tr(props.t, "cards.aria")}>
      <div className="ac-card" data-card="current">
        <div className="ac-card-label">{tr(props.t, "card.current")}</div>
        <div className="ac-card-value">{formatBytes(currentFileBytes)}</div>
      </div>
      <div className="ac-card" data-card="original">
        <div className="ac-card-label">{tr(props.t, "card.original")}</div>
        <div className="ac-card-value">{formatBytes(originalFileBytes)}</div>
      </div>
      <div className="ac-card" data-card="saved">
        <div className="ac-card-label">{tr(props.t, "card.saved")}</div>
        <div className="ac-card-value">
          <span>{formatBytes(savedFileBytes)}</span> <span className="ac-card-pct">{formatPct(savedPct)}</span>
        </div>
        <div className="ac-card-sub">
          {tr(props.t, "card.savedBreakdown", {
            lossless: formatBytes(losslessSavedBytes),
            digest: formatBytes(digestSavedBytes),
          })}
        </div>
      </div>
      <div className="ac-card" data-card="backup">
        <div className="ac-card-label">{tr(props.t, "card.backup")}</div>
        <div className="ac-card-value">
          {tr(props.t, "card.backupFiles", { bytes: formatBytes(backupBytes), files: backupFiles })}
        </div>
        <div className="ac-card-sub">{tr(props.t, "card.notCounted")}</div>
      </div>
    </section>
  );
}

interface SweepLike {
  readonly at?: number;
  readonly archived?: number;
  readonly skipped?: number;
  readonly aborted?: string | null;
  readonly skippedByReason?: Record<string, number>;
}

/** 最近一次自动归档检查结果（设置页与概览共用）。 */
function SweepStatus(props: { readonly status?: unknown; readonly t?: Translate }): ReactNode {
  const status = asStatus(props.status);
  const lastSweep = (status?.lastSweep ?? null) as SweepLike | null;
  if (!lastSweep) {
    return (
      <span className="ac-muted" data-last-sweep="none">
        {tr(props.t, "settings.lastSweepNever")}
      </span>
    );
  }
  if (lastSweep.aborted === "DISABLED") {
    return (
      <span className="ac-muted" data-last-sweep="disabled">
        {tr(props.t, "settings.lastSweepDisabled")}
      </span>
    );
  }
  const reasonEntries = Object.entries(lastSweep.skippedByReason ?? {});
  const reasons = reasonEntries.map(([reason, count]) => `${skipReasonLabel(reason, props.t)} ${count}`).join(tr(props.t, "common.listSep"));
  const summary = tr(props.t, "settings.sweepSummary", {
    time: formatTime(lastSweep.at),
    archived: lastSweep.archived ?? 0,
    skipped: lastSweep.skipped ?? 0,
  });
  const reasonText = reasons ? tr(props.t, "settings.sweepReasons", { reasons }) : "";
  const abortedText =
    lastSweep.aborted && lastSweep.aborted !== "DISABLED"
      ? tr(props.t, "settings.sweepAborted", { reason: lastSweep.aborted })
      : "";
  return (
    <span className="ac-muted" data-last-sweep="present">
      {`${summary}${reasonText}${abortedText}`}
    </span>
  );
}

/** 模型路由状态行（设置页使用；带「模型路由：」前缀）。 */
function llmRouteText(llm: LlmStatus | undefined, t: Translate): string {
  if (llm && llm.available) {
    const note = llm.routeResolved ? tr(t, "settings.modelRouteResolved") : tr(t, "settings.modelRouteUnverified");
    return tr(t, "settings.modelRoute", {
      provider: llm.provider ?? "",
      model: llm.model ?? "",
      note,
    });
  }
  if (llm && llm.reason === "NO_LLM_SERVICE") return tr(t, "llmUnavailable");
  const base = tr(t, "noModel");
  return llm?.routeError ? `${base}（${llm.routeError}）` : base;
}

/** 概览状态行的值（已有「模型路由」标签，不再重复前缀）。 */
function llmRouteInline(llm: LlmStatus | undefined, t: Translate): string {
  if (llm && llm.available) {
    const note = llm.routeResolved ? tr(t, "settings.modelRouteResolved") : tr(t, "settings.modelRouteUnverified");
    return tr(t, "settings.modelRouteInline", {
      provider: llm.provider ?? "",
      model: llm.model ?? "",
      note,
    });
  }
  return llmRouteText(llm, t);
}

function settingsErrorTextOf(t: Translate, state: ArchivePageState | null, settingsError: string | null): string | null {
  if (state?.settingsErrorKey && hasKey(state.settingsErrorKey)) {
    return tr(t, state.settingsErrorKey as "saveFailed");
  }
  if (settingsError === SETTINGS_SAVE_ERROR) return tr(t, "saveFailed");
  return settingsError;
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
  const settingsErrorText = settingsErrorTextOf(props.t, state, settingsError);
  const sweeping = props.sweeping === true || state?.sweeping === true;
  const llm: LlmStatus | undefined = status?.llm ?? asScan(props.scan)?.llm;
  const onSetSetting = props.onSetSetting;
  const set = (field: string, value: unknown) => {
    if (typeof onSetSetting === "function") onSetSetting(field, value);
  };
  const autoArchiveDays = values.autoArchiveDays ?? 0;

  return (
    <section className="ac-settings" aria-label={tr(props.t, "settings.aria")}>
      <h3 className="ac-section-title">{tr(props.t, "settings.title")}</h3>
      <div className="ac-settings-grid">
        <section className="ac-settings-group" data-settings-group="auto-archive">
          <h4 className="ac-group-title">{tr(props.t, "settings.group.autoArchive")}</h4>
          <div className="ac-field">
            <label className="ac-field-label" htmlFor="ac-auto-archive-days">
              {tr(props.t, "settings.autoArchiveDays")}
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
                  {autoArchiveDaysLabel(props.t, days)}
                </option>
              ))}
            </select>
            <p className="ac-hint">{tr(props.t, "autoArchiveHint")}</p>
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
                    {tr(props.t, "settings.sweeping")}
                  </>
                ) : (
                  tr(props.t, "settings.runSweep")
                )}
              </button>
              <SweepStatus status={status} t={props.t} />
            </div>
          </div>
        </section>

        <section className="ac-settings-group" data-settings-group="compression">
          <h4 className="ac-group-title">{tr(props.t, "settings.group.compression")}</h4>
          <p className="ac-hint">{tr(props.t, "settings.group.compressionHint")}</p>
          <div className="ac-switch-list">
            <label className="ac-switch">
              <input
                type="checkbox"
                name="compressionEnabled"
                data-field="compressionEnabled"
                checked={values.compressionEnabled === true}
                onChange={(event) => set("compressionEnabled", event.target.checked)}
              />
              <span className="ac-switch-track" aria-hidden="true" />
              <span className="ac-switch-label">{tr(props.t, "settings.enable")}</span>
            </label>
            <label className="ac-switch">
              <input
                type="checkbox"
                name="autoCompress"
                data-field="autoCompress"
                checked={values.autoCompress === true}
                onChange={(event) => set("autoCompress", event.target.checked)}
              />
              <span className="ac-switch-track" aria-hidden="true" />
              <span className="ac-switch-label">{tr(props.t, "settings.autoCompress")}</span>
            </label>
          </div>
          <p className="ac-hint ac-privacy-hint" data-hint="auto-compress-privacy">
            {tr(props.t, "autoCompressPrivacyHint")}
          </p>
        </section>

        <section className="ac-settings-group" data-settings-group="backup">
          <h4 className="ac-group-title">{tr(props.t, "settings.group.backup")}</h4>
          <p className="ac-hint">{tr(props.t, "settings.group.backupHint")}</p>
          <fieldset className="ac-field ac-fieldset">
            <legend className="ac-field-label">{tr(props.t, "settings.backupMode")}</legend>
            <div className="ac-radio-cards">
              {BACKUP_MODES.map((mode) => (
                <label key={mode} className={`ac-radio-card${values.backupMode === mode ? " is-selected" : ""}`}>
                  <input
                    type="radio"
                    name="backupMode"
                    data-field="backupMode"
                    value={mode}
                    checked={values.backupMode === mode}
                    onChange={() => set("backupMode", mode)}
                  />
                  <span className="ac-radio-body">
                    <span className="ac-radio-title">{backupModeLabel(props.t, mode)}</span>
                    <span className="ac-hint">
                      {mode === "keep"
                        ? tr(props.t, "settings.backupKeepHint")
                        : tr(props.t, "settings.backupNoneHint")}
                    </span>
                  </span>
                </label>
              ))}
            </div>
          </fieldset>
        </section>

        <section className="ac-settings-group" data-settings-group="model">
          <h4 className="ac-group-title">{tr(props.t, "settings.group.model")}</h4>
          <p className="ac-hint">{tr(props.t, "settings.group.modelHint")}</p>
          <div className="ac-llm" data-llm-available={llm ? String(llm.available) : "unknown"}>
            <span>{llmRouteText(llm, props.t)}</span>
          </div>
        </section>
      </div>

      {invalid ? (
        <div className="ac-inline-error" data-error="invalid-settings">
          {tr(props.t, "invalidSettings")}
        </div>
      ) : null}
      {saving ? (
        <div className="ac-saving" role="status" data-saving="true">
          <Spinner />
          {tr(props.t, "settings.saving")}
        </div>
      ) : null}
      {settingsErrorText ? (
        <div className="ac-inline-error" data-error="settings">
          {settingsErrorText}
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
  const actionError = localizedMessage(props.t, state?.errorKey, state?.errorParams, state?.error);
  void POLL_INTERVAL_MS;

  return (
    <section className="ac-actions" aria-label={tr(props.t, "actions.aria")}>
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
              {tr(props.t, "scanning")}
            </>
          ) : scan ? (
            tr(props.t, "rescan")
          ) : (
            tr(props.t, "scan")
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
            {tr(props.t, "start")}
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
              {tr(props.t, "actions.refreshing")}
            </>
          ) : (
            tr(props.t, "actions.refresh")
          )}
        </button>
        {scan ? (
          <span className="ac-scan-summary">
            {tr(props.t, "actions.summary", {
              candidates: scanTotals?.candidates ?? candidates.length,
              selected: selected.size,
              time: formatTime(scan.generatedAt),
            })}
          </span>
        ) : null}
      </div>

      {scanning ? (
        <p className="ac-scan-progress" role="status" data-scanning="true">
          {tr(props.t, "scanningHint")}
        </p>
      ) : null}

      {state?.phase === "ready" && actionError ? (
        <div className="ac-inline-error" role="alert" data-error="action">
          {actionError}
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
    <div className="ac-candidates" aria-label={tr(props.t, "candidate.aria")}>
      <h3 className="ac-section-title">{tr(props.t, "candidate.title")}</h3>
      <div className="ac-table-scroll">
        <table className="ac-table ac-candidate-table">
          <thead>
            <tr>
              <th>{tr(props.t, "candidate.col.select")}</th>
              <th>{tr(props.t, "candidate.col.session")}</th>
              <th>{tr(props.t, "candidate.col.project")}</th>
              <th>{tr(props.t, "candidate.col.levelBucket")}</th>
              <th>{tr(props.t, "candidate.col.action")}</th>
              <th>{tr(props.t, "candidate.col.bytes")}</th>
              <th>{tr(props.t, "candidate.col.blocked")}</th>
            </tr>
          </thead>
          <tbody>
            {candidates.map((candidate) => {
              const blocked = candidate.blocked !== null && candidate.blocked !== undefined;
              const checked = selected.has(candidate.sessionId);
              const beforeBytes = candidate.beforeBytes;
              return (
                <tr key={candidate.sessionId} data-session-id={candidate.sessionId} data-blocked={candidate.blocked ?? ""}>
                  <td className="ac-cell-check" data-label={tr(props.t, "candidate.col.select")}>
                    <input
                      type="checkbox"
                      aria-label={tr(props.t, "candidate.selectAria", { title: candidate.title || candidate.sessionId })}
                      data-session-id={candidate.sessionId}
                      checked={checked}
                      disabled={blocked}
                      onChange={() => {
                        if (typeof props.onToggleSession === "function") props.onToggleSession(candidate.sessionId);
                      }}
                    />
                  </td>
                  <td className="ac-cell-session" data-label={tr(props.t, "candidate.col.session")}>
                    <span className="ac-session-title">{candidate.title || candidate.sessionId}</span>
                    <span className="ac-muted ac-session-id">{` #${candidate.sessionId.slice(0, 8)}`}</span>
                  </td>
                  <td data-label={tr(props.t, "candidate.col.project")}>{candidate.projectKey}</td>
                  <td className="ac-cell-nowrap" data-label={tr(props.t, "candidate.col.levelBucket")}>
                    <span>{levelLabel(candidate.level, props.t)}</span>
                    <span className="ac-muted">{` ${candidate.bucketKey ?? ""}`}</span>
                  </td>
                  <td className="ac-cell-nowrap" data-label={tr(props.t, "candidate.col.action")} data-action={candidate.action}>
                    {actionLabel(props.t, candidate.action)}
                  </td>
                  <td className="ac-cell-nowrap" data-label={tr(props.t, "candidate.col.bytes")}>
                    {typeof beforeBytes === "number" ? formatBytes(beforeBytes) : "—"}
                  </td>
                  <td
                    data-label={tr(props.t, "candidate.col.blocked")}
                    data-blocked={candidate.blocked ?? ""}
                    data-fallback={candidate.fallback ?? ""}
                  >
                    {blocked
                      ? skipReasonLabel(candidate.blocked ?? "NO_MODEL", props.t)
                      : candidate.fallback === "NO_MODEL"
                        ? tr(props.t, "candidate.fallbackNoModel")
                        : "—"}
                  </td>
                </tr>
              );
            })}
          </tbody>
        </table>
      </div>
      {candidates.length === 0 ? <div className="ac-muted">{tr(props.t, "candidate.noCandidates")}</div> : null}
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
  const countText = tr(props.t, "confirmCount", { n, a, b });
  const emptySelection = n <= 0;

  return (
    <section className="ac-confirm" role="dialog" aria-label={tr(props.t, "confirm.title")} data-confirm="open">
      <h3 className="ac-section-title">{tr(props.t, "confirm.title")}</h3>
      <p className="ac-warning" data-confirm-text="irreversible">
        {tr(props.t, "irreversible")}
      </p>
      <p className="ac-privacy" data-confirm-text="privacy">
        {tr(props.t, "privacy")}
      </p>
      <p className="ac-muted" data-confirm-text="input-coverage">
        {tr(props.t, "confirm.inputCoverage")}
      </p>
      <p className="ac-confirm-count" data-confirm-text="count">
        {countText}
      </p>
      {emptySelection ? (
        <p className="ac-muted" data-confirm-hint="empty">
          {tr(props.t, "selectAtLeastOne")}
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
              {tr(props.t, "confirm.starting")}
            </>
          ) : (
            tr(props.t, "confirm")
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
          {tr(props.t, "cancel")}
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
  const stateLabel = jobStateLabel(props.t, job.state);
  const totals = job.totals ?? { total: 0, completed: 0, failed: 0, skipped: 0 };
  const items = (job.items ?? []) as readonly RunJobItem[];
  return (
    <section className="ac-job" data-job-state={job.state}>
      <h3 className="ac-section-title">{tr(props.t, "job.title")}</h3>
      <div className="ac-job-state">{tr(props.t, "job.state", { label: stateLabel, state: job.state })}</div>
      <div className="ac-job-totals">
        {tr(props.t, "job.progress", {
          completed: totals.completed,
          total: totals.total,
          failed: totals.failed,
          skipped: totals.skipped,
        })}
      </div>
      {job.state === "running" ? (
        <div className="ac-warning" data-job-cancel="disabled">
          {tr(props.t, "cannotCancel")}
        </div>
      ) : null}
      {items.length > 0 ? (
        <ul className="ac-job-items">
          {items.map((item) => (
            <li key={item.sessionId} data-job-item={item.sessionId} data-item-state={item.state}>
              <span>{`#${item.sessionId.slice(0, 8)}`}</span>
              <span>{` ${levelLabel(item.level, props.t)}`}</span>
              <span>{` ${actionLabel(props.t, item.action)}`}</span>
              <span>{` ${sessionStateLabel(props.t, item.state)}`}</span>
              {item.error ? <span className="ac-error-text">{` ${item.error.code}: ${item.error.message}`}</span> : null}
              {typeof item.beforeBytes === "number" ? (
                <span className="ac-muted">
                  {typeof item.afterBytes === "number"
                    ? ` ${tr(props.t, "job.beforeAfter", {
                        before: formatBytes(item.beforeBytes),
                        after: formatBytes(item.afterBytes),
                      })}`
                    : ` ${tr(props.t, "job.itemOriginal", { bytes: formatBytes(item.beforeBytes) })}`}
                </span>
              ) : typeof item.afterBytes === "number" ? (
                <span className="ac-muted">{` ${tr(props.t, "job.itemCurrent", { bytes: formatBytes(item.afterBytes) })}`}</span>
              ) : null}
            </li>
          ))}
        </ul>
      ) : null}
      {job.state === "failed" ? <div className="ac-error-text">{tr(props.t, "job.failed")}</div> : null}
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
    <section className="ac-skipped" aria-label={tr(props.t, "skipped.aria")}>
      <h3 className="ac-section-title">{tr(props.t, "skipped.title")}</h3>
      <ul className="ac-skip-summary">
        {summary.map((entry) => (
          <li key={entry.reason} data-reason={entry.reason}>
            {tr(props.t, "skipped.reasonCount", {
              reason: skipReasonLabel(entry.reason, props.t),
              count: entry.count,
            })}
          </li>
        ))}
      </ul>
      <details className="ac-skip-details">
        <summary>{tr(props.t, "skipped.expand")}</summary>
        <ul>
          {skipped.map((item, index) => (
            <li key={`${item.sessionId}-${index}`} data-reason={item.reason} data-session-id={item.sessionId}>
              {tr(props.t, "skipped.item", {
                id: item.sessionId,
                reason: skipReasonLabel(item.reason, props.t),
                detail: item.detail ? ` — ${item.detail}` : "",
              })}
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
            <th>{tr(props.t, "session.col.session")}</th>
            <th>{tr(props.t, "session.col.state")}</th>
            <th>{tr(props.t, "session.col.level")}</th>
            <th>{tr(props.t, "session.col.original")}</th>
            <th>{tr(props.t, "session.col.current")}</th>
            <th>{tr(props.t, "session.col.saved")}</th>
            <th>{tr(props.t, "session.col.lastProcessed")}</th>
            <th>{tr(props.t, "session.col.actions")}</th>
          </tr>
        </thead>
        <tbody>
          {sessions.map((session) => {
            const hasRecord = session.lastProcessedAt !== null && session.lastProcessedAt !== undefined;
            const stateLabel = sessionStateLabel(props.t, session.state);
            return (
              <tr key={session.sessionId} data-session-id={session.sessionId} data-state={session.state}>
                <td className="ac-cell-session" data-label={tr(props.t, "session.col.session")}>
                  <span className="ac-session-title">{session.title || session.sessionId}</span>
                  <span className="ac-muted ac-session-id">{` #${session.sessionId.slice(0, 8)}`}</span>
                </td>
                <td className="ac-cell-nowrap" data-label={tr(props.t, "session.col.state")}>
                  <span>{stateLabel}</span>
                  {session.fallback === "NO_MODEL" ? (
                    <span className="ac-muted">{tr(props.t, "session.fallbackL1")}</span>
                  ) : null}
                  {session.error ? <span className="ac-error-text">{` ${session.error.code}`}</span> : null}
                </td>
                <td className="ac-cell-nowrap" data-label={tr(props.t, "session.col.level")}>
                  {levelLabel(session.level, props.t)}
                </td>
                <td className="ac-cell-nowrap" data-label={tr(props.t, "session.col.original")}>
                  {formatBytes(session.originalFileBytes)}
                </td>
                <td className="ac-cell-nowrap" data-label={tr(props.t, "session.col.current")}>
                  {formatBytes(session.currentFileBytes)}
                </td>
                <td className="ac-cell-nowrap" data-label={tr(props.t, "session.col.saved")}>
                  {`${formatBytes(session.savedFileBytes)}（${formatPct(session.savedPct)}）`}
                </td>
                <td className="ac-cell-nowrap" data-label={tr(props.t, "session.col.lastProcessed")}>
                  {session.lastProcessedAt !== null && session.lastProcessedAt !== undefined
                    ? formatTime(session.lastProcessedAt)
                    : "—"}
                </td>
                <td className="ac-cell-actions" data-label={tr(props.t, "session.col.actions")}>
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
                          {tr(props.t, "session.digestLoading")}
                        </>
                      ) : (
                        tr(props.t, "viewDigest")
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
                            {tr(props.t, "session.restoring")}
                          </>
                        ) : (
                          tr(props.t, "session.restore")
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

const BUCKET_ROW_LIMIT = 10;

interface BucketView {
  readonly key: string;
  readonly bucketKey: string | null;
  readonly level: Level;
  readonly sessions: SessionRow[];
  readonly summary: ProjectSummary["buckets"][number] | undefined;
}

interface ProjectView {
  readonly projectKey: string;
  readonly title: string;
  readonly totals: ProjectSummary["totals"] | undefined;
  readonly buckets: BucketView[];
  readonly sessions: SessionRow[];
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

  const [query, setQuery] = useState("");
  const [stateFilter, setStateFilter] = useState("all");
  const [levelFilter, setLevelFilter] = useState("all");
  const [backupOnly, setBackupOnly] = useState(false);
  const [expandedProjects, setExpandedProjects] = useState<Set<string>>(new Set());
  const [projectsTouched, setProjectsTouched] = useState(false);
  const [collapsedBuckets, setCollapsedBuckets] = useState<Set<string>>(new Set());
  const [fullBuckets, setFullBuckets] = useState<Set<string>>(new Set());

  const keyword = query.trim().toLowerCase();
  const filtering = keyword !== "" || stateFilter !== "all" || levelFilter !== "all" || backupOnly;
  const matches = (session: SessionRow): boolean => {
    if (keyword) {
      const haystack = `${session.title ?? ""} ${session.sessionId} ${session.projectKey}`.toLowerCase();
      if (!haystack.includes(keyword)) return false;
    }
    if (stateFilter !== "all" && session.state !== stateFilter) return false;
    if (levelFilter !== "all" && String(session.level) !== levelFilter) return false;
    if (backupOnly && !session.backupAvailable) return false;
    return true;
  };
  const bucketKeyOf = (level: number, bucketKey: string | null) => `${level}:${bucketKey ?? ""}`;
  const allBucketKeys: string[] = [];
  const projectViews: ProjectView[] = order.map((projectKey) => {
    const summary = projectByKey.get(projectKey);
    const group = groupByKey.get(projectKey);
    const buckets = group?.buckets ?? [];
    const projectSessions = group?.sessions ?? [];
    const bucketViews: BucketView[] = [];
    const seenBuckets = new Set<string>();
    for (const bucket of summary?.buckets ?? []) {
      const viewKey = bucketKeyOf(bucket.level, bucket.bucketKey ?? null);
      if (seenBuckets.has(viewKey)) continue;
      seenBuckets.add(viewKey);
      const grouped = buckets.find((item) => bucketKeyOf(item.level, item.bucketKey) === viewKey);
      bucketViews.push({
        key: `${projectKey}:${viewKey}`,
        bucketKey: bucket.bucketKey ?? null,
        level: bucket.level,
        sessions:
          grouped?.sessions ??
          projectSessions.filter(
            (session) => session.level === bucket.level && (session.bucketKey ?? null) === (bucket.bucketKey ?? null),
          ),
        summary: bucket,
      });
    }
    for (const grouped of buckets) {
      const viewKey = bucketKeyOf(grouped.level, grouped.bucketKey);
      if (seenBuckets.has(viewKey)) continue;
      seenBuckets.add(viewKey);
      bucketViews.push({
        key: `${projectKey}:${viewKey}`,
        bucketKey: grouped.bucketKey,
        level: grouped.level,
        sessions: grouped.sessions,
        summary: summary?.buckets.find(
          (item) => item.level === grouped.level && (item.bucketKey ?? null) === grouped.bucketKey,
        ),
      });
    }
    for (const bucket of bucketViews) allBucketKeys.push(bucket.key);
    const visibleBuckets = filtering
      ? bucketViews
          .map((bucket) => ({ ...bucket, sessions: bucket.sessions.filter(matches) }))
          .filter((bucket) => bucket.sessions.length > 0)
      : bucketViews;
    const visibleSessions = visibleBuckets.flatMap((bucket) => bucket.sessions);
    return {
      projectKey,
      title: summary?.title || projectKey,
      totals: summary?.totals,
      buckets: visibleBuckets,
      sessions: visibleSessions,
    };
  }).filter((project) => !filtering || project.sessions.length > 0);
  const totalSessionCount = sessions.length;
  const shownSessionCount = projectViews.reduce((sum, project) => sum + project.sessions.length, 0);

  const projectOpen = (projectKey: string, index: number): boolean => {
    if (filtering) return true;
    if (expandedProjects.has(projectKey)) return true;
    return !projectsTouched && index === 0;
  };
  const toggleProject = (projectKey: string, index: number): void => {
    const next = new Set(expandedProjects);
    const wasOpen = projectOpen(projectKey, index);
    if (wasOpen) next.delete(projectKey);
    else next.add(projectKey);
    setProjectsTouched(true);
    setExpandedProjects(next);
  };
  const bucketOpen = (key: string): boolean => filtering || !collapsedBuckets.has(key);
  const toggleBucket = (key: string): void => {
    const next = new Set(collapsedBuckets);
    if (next.has(key)) next.delete(key);
    else next.add(key);
    setCollapsedBuckets(next);
  };
  const expandAll = (): void => {
    setProjectsTouched(true);
    setExpandedProjects(new Set(order));
    setCollapsedBuckets(new Set());
  };
  const collapseAll = (): void => {
    setProjectsTouched(true);
    setExpandedProjects(new Set());
    setCollapsedBuckets(new Set(allBucketKeys));
  };
  const showAllBucket = (key: string): void => {
    const next = new Set(fullBuckets);
    next.add(key);
    setFullBuckets(next);
  };

  return (
    <section className="ac-details" aria-label={tr(props.t, "details.aria")}>
      <h3 className="ac-section-title">{tr(props.t, "details.title")}</h3>
      {order.length === 0 ? (
        <div className="ac-muted">{tr(props.t, "details.empty")}</div>
      ) : (
        <>
          <div className="ac-details-toolbar">
            <input
              type="search"
              className="ac-input ac-search"
              value={query}
              placeholder={tr(props.t, "details.searchPlaceholder")}
              aria-label={tr(props.t, "details.searchAria")}
              data-filter="search"
              onChange={(event) => setQuery(event.target.value)}
            />
            <label className="ac-filter-field">
              <span className="ac-filter-label">{tr(props.t, "details.filterState")}</span>
              <select
                className="ac-select ac-select-small"
                value={stateFilter}
                data-filter="state"
                onChange={(event) => setStateFilter(event.target.value)}
              >
                <option value="all">{tr(props.t, "details.filterAll")}</option>
                {["unprocessed", "completed", "failed", "skipped"].map((value) => (
                  <option key={value} value={value}>
                    {sessionStateLabel(props.t, value)}
                  </option>
                ))}
              </select>
            </label>
            <label className="ac-filter-field">
              <span className="ac-filter-label">{tr(props.t, "details.filterLevel")}</span>
              <select
                className="ac-select ac-select-small"
                value={levelFilter}
                data-filter="level"
                onChange={(event) => setLevelFilter(event.target.value)}
              >
                <option value="all">{tr(props.t, "details.filterAll")}</option>
                {[0, 1, 2, 3, 4, 5].map((level) => (
                  <option key={level} value={String(level)}>
                    {levelLabel(level, props.t)}
                  </option>
                ))}
              </select>
            </label>
            <label className="ac-checkbox ac-filter-check">
              <input
                type="checkbox"
                checked={backupOnly}
                data-filter="backup"
                onChange={(event) => setBackupOnly(event.target.checked)}
              />
              <span>{tr(props.t, "details.filterBackupOnly")}</span>
            </label>
            <div className="ac-toolbar-actions">
              <button type="button" className="ac-button ac-button-small" data-action="expand-all" onClick={expandAll}>
                {tr(props.t, "details.expandAll")}
              </button>
              <button type="button" className="ac-button ac-button-small" data-action="collapse-all" onClick={collapseAll}>
                {tr(props.t, "details.collapseAll")}
              </button>
            </div>
            <span className="ac-muted ac-details-count" data-details-count="true">
              {tr(props.t, "details.count", { shown: shownSessionCount, total: totalSessionCount })}
            </span>
          </div>
          {projectViews.length === 0 ? <div className="ac-empty">{tr(props.t, "details.noMatch")}</div> : null}
          {projectViews.map((project, index) => {
            const open = projectOpen(project.projectKey, index);
            return (
              <div key={project.projectKey} className="ac-project" data-project-key={project.projectKey}>
                <button
                  type="button"
                  className="ac-accordion-toggle ac-project-toggle"
                  aria-expanded={open}
                  data-action="toggle-project"
                  data-project-key={project.projectKey}
                  onClick={() => toggleProject(project.projectKey, index)}
                >
                  <span className="ac-accordion-chevron" aria-hidden="true">{open ? "▾" : "▸"}</span>
                  <span className="ac-project-title">{project.title}</span>
                  <span className="ac-muted ac-count-chip">
                    {tr(props.t, "details.sessionCount", { n: project.sessions.length })}
                  </span>
                </button>
                <div className="ac-muted ac-project-key">{tr(props.t, "details.project", { key: project.projectKey })}</div>
                {project.totals ? (
                  <div className="ac-project-totals">
                    {tr(props.t, "details.projectSummary", {
                      sessions: project.totals.sessions,
                      original: formatBytes(project.totals.originalFileBytes),
                      current: formatBytes(project.totals.currentFileBytes),
                      saved: formatBytes(project.totals.savedFileBytes),
                      pct: formatPct(project.totals.savedPct),
                    })}
                  </div>
                ) : project.sessions.length > 0 ? (
                  <div className="ac-project-totals">
                    {tr(props.t, "details.projectSummaryShort", { sessions: project.sessions.length })}
                  </div>
                ) : null}
                <div className="ac-project-body" hidden={!open}>
                  {project.buckets.map((bucket) => {
                    const bucketExpanded = bucketOpen(bucket.key);
                    const limit = filtering || fullBuckets.has(bucket.key) ? Number.POSITIVE_INFINITY : BUCKET_ROW_LIMIT;
                    const visibleSessions = Number.isFinite(limit) ? bucket.sessions.slice(0, limit) : bucket.sessions;
                    const hasMore = visibleSessions.length < bucket.sessions.length;
                    return (
                      <div
                        key={bucket.key}
                        className="ac-bucket"
                        data-bucket-key={bucket.bucketKey ?? ""}
                        data-level={bucket.level}
                      >
                        <button
                          type="button"
                          className="ac-accordion-toggle ac-bucket-toggle"
                          aria-expanded={bucketExpanded}
                          data-action="toggle-bucket"
                          data-bucket-key={bucket.bucketKey ?? ""}
                          data-level={bucket.level}
                          onClick={() => toggleBucket(bucket.key)}
                        >
                          <span className="ac-accordion-chevron" aria-hidden="true">{bucketExpanded ? "▾" : "▸"}</span>
                          <span className="ac-bucket-title">
                            {tr(props.t, "details.bucket", { bucket: bucket.bucketKey ?? "—" })}
                          </span>
                          <span className="ac-muted">{` · ${levelLabel(bucket.level, props.t)}`}</span>
                          <span className="ac-muted ac-count-chip">
                            {tr(props.t, "details.sessionCount", { n: bucket.sessions.length })}
                          </span>
                        </button>
                        <div className="ac-bucket-body" hidden={!bucketExpanded}>
                          {bucket.summary ? (
                            <div className="ac-project-totals">
                              {tr(props.t, "details.bucketSummary", {
                                sessions: bucket.summary.sessions,
                                original: formatBytes(bucket.summary.originalFileBytes),
                                current: formatBytes(bucket.summary.currentFileBytes),
                                saved: formatBytes(bucket.summary.savedFileBytes),
                                pct: formatPct(bucket.summary.savedPct),
                              })}
                            </div>
                          ) : null}
                          <SessionTable
                            sessions={visibleSessions}
                            t={props.t}
                            digestLoading={digestLoading}
                            restoring={restoring}
                            onOpenDigest={props.onOpenDigest}
                            onRestore={props.onRestore}
                          />
                          {hasMore ? (
                            <button
                              type="button"
                              className="ac-button ac-button-small ac-show-all"
                              data-action="show-all-bucket"
                              data-bucket-key={bucket.bucketKey ?? ""}
                              data-level={bucket.level}
                              onClick={() => showAllBucket(bucket.key)}
                            >
                              {tr(props.t, "details.showAll", { n: bucket.sessions.length })}
                            </button>
                          ) : null}
                        </div>
                      </div>
                    );
                  })}
                  {project.buckets.length === 0 && project.sessions.length > 0 ? (
                    <SessionTable
                      sessions={project.sessions}
                      t={props.t}
                      digestLoading={digestLoading}
                      restoring={restoring}
                      onOpenDigest={props.onOpenDigest}
                      onRestore={props.onRestore}
                    />
                  ) : null}
                </div>
              </div>
            );
          })}
        </>
      )}
    </section>
  );
}

function asStrings(value: unknown): string[] {
  return Array.isArray(value) ? value.filter((item): item is string => typeof item === "string") : [];
}

function DigestList(props: {
  readonly section: string;
  readonly label: string;
  readonly items: unknown;
  readonly tone?: "todo";
  readonly t?: Translate;
}): ReactNode {
  const items = asStrings(props.items);
  return (
    <section
      className={`ac-digest-card${props.tone === "todo" ? " ac-digest-card-todo" : ""}`}
      data-digest-section={props.section}
    >
      <div className="ac-digest-label">{props.label}</div>
      {items.length === 0 ? (
        <div className="ac-muted ac-digest-empty">{tr(props.t, "digest.none")}</div>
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
  const errorForDisplay = state?.digestErrorKey
    ? localizedMessage(props.t, state.digestErrorKey, null, error)
    : error;
  return (
    <section className="ac-modal ac-digest" role="dialog" aria-modal="true" aria-label={tr(props.t, "digest.aria")} tabIndex={-1}>
      <header className="ac-digest-header">
        <div className="ac-digest-heading">
          <h3 className="ac-digest-eyebrow">{tr(props.t, "digest.eyebrow")}</h3>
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
            {tr(props.t, "digest.error", { error: errorForDisplay ?? error })}
          </div>
        ) : null}
        {detail ? (
          <>
            <div className="ac-digest-meta">
              <div className="ac-meta-pill">
                {tr(props.t, "digest.levelBucket", {
                  level: levelLabel(detail.level, props.t),
                  bucket: detail.bucketKey ?? "—",
                })}
              </div>
              <div className="ac-meta-pill">
                {tr(props.t, "digest.model", { model: model ? `${model.provider}/${model.model}` : "—" })}
              </div>
              {detail.fallback === "NO_MODEL" ? (
                <div className="ac-meta-pill ac-meta-warn">{tr(props.t, "digest.fallbackL1")}</div>
              ) : null}
              {detail.inputMeta ? (
                <div className="ac-meta-pill ac-meta-wide">
                  {tr(props.t, "digest.input", {
                    source:
                      detail.inputMeta.source === "previous_digest"
                        ? tr(props.t, "digest.inputPrevious")
                        : tr(props.t, "digest.inputLog"),
                    extracted: detail.inputMeta.extractedChars,
                    sent: detail.inputMeta.sentChars,
                    truncated: detail.inputMeta.truncated
                      ? tr(props.t, "digest.inputTruncated")
                      : tr(props.t, "digest.inputNotTruncated"),
                    chunks: detail.inputMeta.chunks,
                  })}
                </div>
              ) : null}
              {detail.usage ? (
                <div className="ac-meta-pill ac-meta-wide" data-usage="ai">
                  {formatAiUsage(props.t, detail.usage)}
                </div>
              ) : null}
            </div>
            {detail.error ? (
              <div className="ac-alert ac-alert-error" role="alert" data-error="session">
                {tr(props.t, "digest.failed", { code: detail.error.code, message: detail.error.message })}
              </div>
            ) : null}
            <section className="ac-digest-block" data-digest-section="summary">
              <div className="ac-digest-label">{tr(props.t, "digest.section.summary")}</div>
              <p className="ac-digest-summary">{digest?.summary ? digest.summary : tr(props.t, "digest.none")}</p>
            </section>
            <div className="ac-digest-grid">
              <DigestList
                section="facts"
                label={tr(props.t, "digest.section.facts")}
                items={digest?.facts}
                t={props.t}
              />
              <DigestList
                section="decisions"
                label={tr(props.t, "digest.section.decisions")}
                items={digest?.decisions}
                t={props.t}
              />
              <DigestList
                section="files"
                label={tr(props.t, "digest.section.files")}
                items={digest?.files}
                t={props.t}
              />
              <DigestList
                section="preferences"
                label={tr(props.t, "digest.section.preferences")}
                items={digest?.preferences}
                t={props.t}
              />
              <DigestList
                section="openItems"
                label={tr(props.t, "digest.section.openItems")}
                items={digest?.openItems}
                tone="todo"
                t={props.t}
              />
            </div>
            {detail.lastAttempt ? (
              <div className="ac-digest-note" data-digest-section="last-attempt">
                <div className="ac-digest-label">{tr(props.t, "digest.lastAttempt")}</div>
                <div>
                  {tr(props.t, "digest.lastAttemptLine", {
                    action: detail.lastAttempt.action,
                    outcome: detail.lastAttempt.outcome,
                    code: detail.lastAttempt.code ?? tr(props.t, "digest.none"),
                  })}
                </div>
              </div>
            ) : null}
            <section className="ac-digest-block" data-digest-section="chain">
              <div className="ac-digest-label">{tr(props.t, "digest.chain")}</div>
              {chain.length === 0 ? (
                <div className="ac-muted">{tr(props.t, "digest.none")}</div>
              ) : (
                <ul className="ac-chain-list">
                  {chain.map((entry, index) => (
                    <li key={`${entry.bucketKey}-${entry.at}-${index}`} data-reason={entry.reason} data-level={entry.level}>
                      {`${levelLabel(entry.level, props.t)} · ${entry.bucketKey} · ${formatTime(entry.at)} · ${entry.reason}${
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
                {tr(props.t, "digest.redigesting")}
              </>
            ) : (
              tr(props.t, "digest.forceRedigest")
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
                {tr(props.t, "session.restoring")}
              </>
            ) : (
              tr(props.t, "session.restore")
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
          {tr(props.t, "close")}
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
      {tr(props.t, "empty")}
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
  const keyed = state?.errorKey && hasKey(state.errorKey)
    ? localizedMessage(props.t, state.errorKey, state.errorParams, message)
    : null;
  return (
    <section className="ac-error-state" role="alert" data-error="status">
      <div className="ac-error-text">{keyed ?? tr(props.t, "error.status", { message })}</div>
      <button
        type="button"
        className="ac-button"
        data-action="retry"
        onClick={() => {
          if (typeof props.onRetry === "function") props.onRetry();
        }}
      >
        {tr(props.t, "retry")}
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
  const noticeText = localizedMessage(props.t, state?.noticeKey, state?.noticeParams, notice);
  const runtimeUnsupported = status?.runtime?.zstd === false || scan?.disabledReason === "RUNTIME_UNSUPPORTED";
  const compressionDisabled =
    status?.settings?.compressionEnabled === false ||
    scan?.disabledReason === "COMPRESSION_DISABLED" ||
    scan?.disabled === true;
  const rawValues = resolveSettingsValues(props.form, status);
  const invalid = props.settingsInvalid === true || (rawValues !== null && normalizeSettings(rawValues).invalid);

  return (
    <div className="ac-banners">
      {notice && noticeText ? <div className="ac-banner" data-banner="notice">{noticeText}</div> : null}
      {status?.warnings && status.warnings.length > 0 ? (
        <div className="ac-banner ac-banner-warning" data-banner="warnings">
          {tr(props.t, "banner.warnings", { warnings: status.warnings.join(", ") })}
        </div>
      ) : null}
      {llm && !llm.available ? (
        <div className="ac-banner ac-banner-warning" data-banner="llm">
          {llm.reason === "NO_LLM_SERVICE" ? tr(props.t, "llmUnavailable") : tr(props.t, "noModel")}
        </div>
      ) : null}
      {runtimeUnsupported ? (
        <div className="ac-banner ac-banner-error" data-banner="runtime">
          {tr(props.t, "runtimeUnsupported")}
        </div>
      ) : null}
      {compressionDisabled ? (
        <div className="ac-banner ac-banner-warning" data-banner="disabled">
          {tr(props.t, "compressionDisabled")}
        </div>
      ) : null}
      {invalid ? (
        <div className="ac-banner ac-banner-warning" data-banner="invalid-settings">
          {tr(props.t, "invalidSettings")}
        </div>
      ) : null}
    </div>
  );
}

export const __components = {
  HeaderView,
  OverviewCards,
  OverviewSummary,
  TabBar,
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

/* ---- 标签页与分组布局（v0.3） ---- */
.ac-panel-inner { max-width: 1040px; }
.ac-page { gap: 14px; }
.ac-cards { gap: 10px; }
.ac-card { border-radius: 10px; padding: 14px; }
.ac-actions, .ac-skipped, .ac-details, .ac-job, .ac-confirm { border-radius: 10px; padding: 14px; }
.ac-settings { border: none; padding: 0; background: transparent; display: flex; flex-direction: column; gap: 12px; }
.ac-tabs { display: flex; align-items: stretch; gap: 2px; border-bottom: 1px solid var(--dsw-alias-border-l2); overflow-x: auto; scrollbar-width: thin; }
.ac-tab { appearance: none; border: none; border-bottom: 2px solid transparent; margin-bottom: -1px; background: transparent; color: var(--dsw-alias-label-secondary); padding: 8px 12px; font: inherit; font-size: 13px; font-weight: 500; line-height: 20px; cursor: pointer; display: inline-flex; align-items: center; gap: 6px; white-space: nowrap; }
.ac-tab:hover { color: var(--dsw-alias-label-primary); background: var(--dsw-alias-interactive-bg-hover, transparent); border-radius: 6px 6px 0 0; }
.ac-tab.is-active { color: var(--dsw-alias-label-primary); font-weight: 600; border-bottom-color: var(--dsw-alias-brand-primary); }
.ac-tab:focus-visible, .ac-button:focus-visible, .ac-accordion-toggle:focus-visible, .ac-input:focus-visible, .ac-select:focus-visible, .ac-radio-card input:focus-visible { outline: 2px solid var(--dsw-alias-brand-primary); outline-offset: 2px; }
.ac-tab-badge { min-width: 18px; padding: 0 5px; border-radius: 999px; background: var(--dsw-alias-bg-module-platform); color: var(--dsw-alias-label-secondary); font-size: 11px; font-weight: 500; line-height: 18px; text-align: center; }
.ac-tabpanels { display: flex; flex-direction: column; gap: 14px; min-width: 0; }
.ac-tabpanel { display: flex; flex-direction: column; gap: 14px; min-width: 0; }
.ac-tabpanel[hidden], .ac-project-body[hidden], .ac-bucket-body[hidden] { display: none; }
.ac-job-strip { appearance: none; width: 100%; box-sizing: border-box; display: flex; align-items: center; gap: 8px; padding: 7px 12px; border: 1px solid var(--dsw-alias-border-l2); border-radius: 8px; background: var(--dsw-alias-bg-layer-2); color: var(--dsw-alias-label-primary); font: inherit; font-size: 12px; text-align: left; cursor: pointer; flex-wrap: wrap; }
.ac-job-strip:hover { border-color: var(--dsw-alias-border-l3); }
.ac-job-strip:focus-visible { outline: 2px solid var(--dsw-alias-brand-primary); outline-offset: 2px; }

.ac-overview { border: 1px solid var(--dsw-alias-border-l2); border-radius: 10px; padding: 14px; background: var(--dsw-alias-bg-layer-2); }
.ac-summary-list { margin: 0; display: flex; flex-direction: column; gap: 0; }
.ac-summary-row { display: grid; grid-template-columns: minmax(76px, 120px) minmax(0, 1fr); gap: 10px; align-items: baseline; padding: 7px 0; border-bottom: 1px solid var(--dsw-alias-border-l1); }
.ac-summary-row:last-child { border-bottom: none; padding-bottom: 0; }
.ac-summary-row dt { color: var(--dsw-alias-label-secondary); font-size: 12px; }
.ac-summary-row dd { margin: 0; color: var(--dsw-alias-label-primary); overflow-wrap: anywhere; }

.ac-settings-grid { display: grid; grid-template-columns: repeat(auto-fit, minmax(340px, 1fr)); gap: 12px; align-items: start; }
.ac-settings-group { min-width: 0; border: 1px solid var(--dsw-alias-border-l2); border-radius: 10px; padding: 14px; background: var(--dsw-alias-bg-layer-2); display: flex; flex-direction: column; gap: 8px; }
.ac-settings-group .ac-field { margin-bottom: 0; }
.ac-group-title { margin: 0; font-size: 13px; font-weight: 600; color: var(--dsw-alias-label-primary); }
.ac-fieldset { border: none; padding: 0; margin: 0; min-width: 0; }
.ac-fieldset > legend { padding: 0; }
.ac-switch-list { display: flex; flex-direction: column; gap: 8px; margin: 2px 0; }
.ac-switch { position: relative; display: inline-flex; align-items: center; gap: 10px; cursor: pointer; width: fit-content; max-width: 100%; }
.ac-switch input { position: absolute; opacity: 0; width: 1px; height: 1px; margin: 0; }
.ac-switch-track { position: relative; flex: none; width: 34px; height: 20px; border-radius: 999px; background: var(--dsw-alias-border-l3); transition: background 0.15s ease; }
.ac-switch-track::after { content: ""; position: absolute; top: 2px; left: 2px; width: 16px; height: 16px; border-radius: 50%; background: var(--dsw-alias-bg-layer-2); box-shadow: 0 1px 2px rgba(0, 0, 0, 0.2); transition: transform 0.15s ease; }
.ac-switch input:checked + .ac-switch-track { background: var(--dsw-alias-brand-primary); }
.ac-switch input:checked + .ac-switch-track::after { transform: translateX(14px); }
.ac-switch input:focus-visible + .ac-switch-track { outline: 2px solid var(--dsw-alias-brand-primary); outline-offset: 2px; }
.ac-switch input:disabled + .ac-switch-track { opacity: 0.5; }
.ac-switch-label { color: var(--dsw-alias-label-primary); font-size: 13px; line-height: 1.5; overflow-wrap: anywhere; }
.ac-radio-cards { display: flex; flex-direction: column; gap: 8px; }
.ac-radio-card { display: flex; align-items: flex-start; gap: 10px; border: 1px solid var(--dsw-alias-border-l2); border-radius: 8px; padding: 9px 12px; background: var(--dsw-alias-bg-layer-2); cursor: pointer; transition: border-color 0.15s ease, background 0.15s ease; }
.ac-radio-card:hover { border-color: var(--dsw-alias-border-l3); }
.ac-radio-card.is-selected { border-color: var(--dsw-alias-brand-primary); background: var(--dsw-alias-bg-module-platform); }
.ac-radio-card input { margin: 2px 0 0; flex: none; accent-color: var(--dsw-alias-brand-primary); }
.ac-radio-body { display: flex; flex-direction: column; gap: 2px; min-width: 0; }
.ac-radio-title { color: var(--dsw-alias-label-primary); font-size: 13px; font-weight: 500; }
.ac-radio-card .ac-hint { margin: 0; line-height: 1.45; }
.ac-llm { margin-top: 0; }
.ac-select { font: inherit; font-size: 12px; padding: 5px 8px; border: 1px solid var(--dsw-alias-border-l2); border-radius: 6px; background: var(--dsw-alias-bg-layer-2); color: var(--dsw-alias-label-primary); max-width: 240px; }
.ac-select-small { max-width: 150px; padding: 3px 6px; }
.ac-input { font: inherit; font-size: 12px; padding: 5px 8px; border: 1px solid var(--dsw-alias-border-l2); border-radius: 6px; background: var(--dsw-alias-bg-layer-2); color: var(--dsw-alias-label-primary); box-sizing: border-box; }
.ac-input::placeholder { color: var(--dsw-alias-label-secondary); }
.ac-search { flex: 1 1 220px; min-width: 0; max-width: 340px; }
.ac-details-toolbar { display: flex; flex-wrap: wrap; align-items: center; gap: 8px 12px; padding-bottom: 10px; margin-bottom: 4px; border-bottom: 1px solid var(--dsw-alias-border-l1); }
.ac-filter-field { display: inline-flex; align-items: center; gap: 6px; }
.ac-filter-label { color: var(--dsw-alias-label-secondary); font-size: 12px; white-space: nowrap; }
.ac-filter-check { margin-right: 0; font-size: 12px; color: var(--dsw-alias-label-secondary); }
.ac-toolbar-actions { display: inline-flex; align-items: center; gap: 6px; }
.ac-details-count { margin-left: auto; font-size: 12px; white-space: nowrap; }
.ac-accordion-toggle { appearance: none; width: 100%; box-sizing: border-box; border: none; margin: 0; padding: 4px 2px; border-radius: 6px; background: transparent; color: inherit; font: inherit; text-align: left; cursor: pointer; display: flex; align-items: center; flex-wrap: wrap; gap: 6px; }
.ac-accordion-toggle:hover { background: var(--dsw-alias-interactive-bg-hover, transparent); }
.ac-accordion-chevron { flex: none; width: 14px; text-align: center; color: var(--dsw-alias-label-secondary); font-size: 12px; line-height: 1.4; }
.ac-count-chip { margin-left: auto; padding: 1px 8px; border-radius: 999px; background: var(--dsw-alias-bg-module-platform); color: var(--dsw-alias-label-secondary); font-size: 11px; line-height: 18px; white-space: nowrap; }
.ac-project { margin-top: 10px; padding: 6px 10px 10px; border: 1px solid var(--dsw-alias-border-l1); border-radius: 10px; background: var(--dsw-alias-bg-layer-1); }
.ac-project .ac-project-key { margin: 0 0 2px 20px; }
.ac-project .ac-project-totals { margin: 0 0 4px 20px; }
.ac-project-body { margin-top: 4px; padding-top: 6px; border-top: 1px solid var(--dsw-alias-border-l1); display: flex; flex-direction: column; gap: 8px; }
.ac-bucket { margin: 0; padding: 4px 0 4px 10px; border-left: 2px solid var(--dsw-alias-border-l2); min-width: 0; }
.ac-bucket-title { font-weight: 600; color: var(--dsw-alias-label-primary); overflow-wrap: anywhere; }
.ac-bucket-body { padding: 2px 0 4px; display: flex; flex-direction: column; gap: 6px; }
.ac-bucket .ac-project-totals { margin: 0 0 2px 20px; }
.ac-show-all { align-self: flex-start; margin-top: 2px; }
@media (prefers-reduced-motion: reduce) {
  .ac-switch-track, .ac-switch-track::after, .ac-radio-card { transition: none; }
}
@media (max-width: 640px) {
  .ac-details-toolbar { align-items: stretch; }
  .ac-search { flex-basis: 100%; max-width: none; }
  .ac-details-count { margin-left: 0; }
  .ac-toolbar-actions { width: 100%; }
}
@container ac-table (max-width: 720px) {
  .ac-search { flex-basis: 100%; max-width: none; }
  .ac-details-count { margin-left: 0; }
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
  /** 初始标签页（测试/截图用）；默认概览。 */
  readonly initialTab?: PageTab;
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
export type PageTab = "overview" | "compress" | "sessions" | "settings";

const TAB_DEFS: readonly { readonly id: PageTab; readonly key: "tab.overview" | "tab.compress" | "tab.sessions" | "tab.settings" }[] = [
  { id: "overview", key: "tab.overview" },
  { id: "compress", key: "tab.compress" },
  { id: "sessions", key: "tab.sessions" },
  { id: "settings", key: "tab.settings" },
];

export function TabBar(props: {
  readonly tab: PageTab;
  readonly onChange: (tab: PageTab) => unknown;
  readonly t?: Translate;
  readonly badges?: Partial<Record<PageTab, number>>;
}): ReactNode {
  return (
    <div className="ac-tabs" role="tablist" aria-label={tr(props.t, "tabs.aria")}>
      {TAB_DEFS.map(({ id, key }) => {
        const active = props.tab === id;
        const badge = props.badges?.[id];
        return (
          <button
            key={id}
            type="button"
            role="tab"
            id={`ac-tab-${id}`}
            aria-selected={active}
            aria-controls={`ac-panel-${id}`}
            tabIndex={active ? 0 : -1}
            className={`ac-tab${active ? " is-active" : ""}`}
            data-tab={id}
            onClick={() => props.onChange(id)}
          >
            <span>{tr(props.t, key)}</span>
            {typeof badge === "number" && badge > 0 ? <span className="ac-tab-badge">{badge}</span> : null}
          </button>
        );
      })}
    </div>
  );
}

export function OverviewSummary(props: { readonly status?: unknown; readonly t?: Translate }): ReactNode {
  const status = asStatus(props.status);
  if (!status) return null;
  const days = status.settings?.autoArchiveDays ?? 0;
  return (
    <section className="ac-overview" aria-label={tr(props.t, "overview.statusTitle")}>
      <h3 className="ac-section-title">{tr(props.t, "overview.statusTitle")}</h3>
      <dl className="ac-summary-list">
        <div className="ac-summary-row">
          <dt>{tr(props.t, "overview.autoArchiveLabel")}</dt>
          <dd>
            <span>{autoArchiveDaysLabel(props.t, days)}</span>
            <span className="ac-muted"> · </span>
            <SweepStatus status={status} t={props.t} />
          </dd>
        </div>
        <div className="ac-summary-row">
          <dt>{tr(props.t, "overview.modelRouteLabel")}</dt>
          <dd>{llmRouteInline(status.llm, props.t)}</dd>
        </div>
        <div className="ac-summary-row">
          <dt>{tr(props.t, "overview.backupModeLabel")}</dt>
          <dd>{backupModeLabel(props.t, status.settings?.backupMode ?? "none")}</dd>
        </div>
      </dl>
    </section>
  );
}

export function ArchiveCompressionView(props: ArchiveCompressionViewProps): ReactNode {
  const state = asState(props.state) ?? EMPTY_PAGE_STATE;
  const form = props.form ?? null;
  const t = props.t;
  const status = state.status;
  const loading = state.phase === "loading" && !status;
  const empty = !!status && status.totals.archivedSessions === 0;
  const [tab, setTab] = useState<PageTab>(props.initialTab ?? "overview");
  const openDigest = (sessionId: string): void => {
    if (typeof props.onOpenDigest === "function") props.onOpenDigest(sessionId);
  };
  const restoreBackup = (sessionId: string): void => {
    if (typeof props.onRestore === "function") props.onRestore(sessionId);
  };
  const refresh = (): void => {
    if (typeof props.onRefresh === "function") props.onRefresh();
  };
  const badges: Partial<Record<PageTab, number>> = {};
  const candidateCount = state.scan?.candidates?.length;
  if (typeof candidateCount === "number" && candidateCount > 0) badges.compress = candidateCount;
  const sessionCount = status?.sessions?.length;
  if (typeof sessionCount === "number" && sessionCount > 0) badges.sessions = sessionCount;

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
          {tr(t, "loading")}
        </div>
      ) : null}
      <TabBar tab={tab} onChange={setTab} t={t} badges={badges} />
      {state.status?.job?.state === "running" ? (
        <button
          type="button"
          className="ac-job-strip"
          role="status"
          data-job-strip="running"
          onClick={() => setTab("compress")}
        >
          <Spinner />
          <span>{tr(t, "job.title")}</span>
          <span className="ac-muted">
            {tr(t, "job.progress", {
              completed: state.status.job.totals?.completed ?? 0,
              total: state.status.job.totals?.total ?? 0,
              failed: state.status.job.totals?.failed ?? 0,
              skipped: state.status.job.totals?.skipped ?? 0,
            })}
          </span>
        </button>
      ) : null}
      <div className="ac-tabpanels">
        <div
          className="ac-tabpanel"
          role="tabpanel"
          id="ac-panel-overview"
          aria-labelledby="ac-tab-overview"
          hidden={tab !== "overview"}
          data-panel="overview"
        >
          {status ? <OverviewCards status={status} t={t} /> : null}
          {status ? <OverviewSummary status={status} t={t} /> : null}
          {empty ? <EmptyState status={status} t={t} /> : null}
        </div>
        <div
          className="ac-tabpanel"
          role="tabpanel"
          id="ac-panel-compress"
          aria-labelledby="ac-tab-compress"
          hidden={tab !== "compress"}
          data-panel="compress"
        >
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
        </div>
        <div
          className="ac-tabpanel"
          role="tabpanel"
          id="ac-panel-sessions"
          aria-labelledby="ac-tab-sessions"
          hidden={tab !== "sessions"}
          data-panel="sessions"
        >
          {status && !empty ? (
            <DetailsBlock
              status={status}
              state={state}
              t={t}
              onOpenDigest={openDigest}
              onRestore={restoreBackup}
            />
          ) : status && empty ? (
            <EmptyState status={status} t={t} />
          ) : null}
        </div>
        <div
          className="ac-tabpanel"
          role="tabpanel"
          id="ac-panel-settings"
          aria-labelledby="ac-tab-settings"
          hidden={tab !== "settings"}
          data-panel="settings"
        >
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
        </div>
      </div>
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
  const registerLocale = () =>
    ctx.locale.register("archiveCompression", DICTIONARIES as unknown as Record<string, Record<string, string>>);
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

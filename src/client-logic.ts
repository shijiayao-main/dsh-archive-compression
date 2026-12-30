// 客户端纯逻辑（无 React 依赖）：格式化、设置规范化、分组、跳过汇总、
// API 请求封装（createFetchJson）与页面状态控制器（createArchivePageController）。
// 仅从 src/contracts.ts 引用共享契约；不触碰 DOM 直接 API（除注入的 fetch）。
import {
  API_PATHS,
  AUTO_ARCHIVE_DAYS_OPTIONS,
  BACKUP_MODES,
  DEFAULT_SETTINGS,
  MAX_BATCH,
  type AutoArchiveDays,
  type BackupMode,
  type Level,
  type ScanCandidate,
  type ScanResponse,
  type SessionDetail,
  type SessionRow,
  type SettingsView,
  type SkippedSession,
  type StatusResponse,
} from "./contracts";
import { tr, zh, type Translate } from "./client-i18n";

// ---------------------------------------------------------------------------
// 固定字面量
// ---------------------------------------------------------------------------

/** 状态轮询间隔（2s）。 */
export const POLL_INTERVAL_MS = 2000;
/** 扫描结果在页面内的复用时长（30 分钟）；超过后必须重新扫描。 */
export const SCAN_CACHE_TTL_MS = 30 * 60 * 1000;
/** 设置保存失败行内错误（逐字，见 design §8.2）。 */
export const SETTINGS_SAVE_ERROR = "保存失败，请重试";
/** 表单配置值非法提示（逐字，见 design §2.1）。 */
export const INVALID_SETTINGS_MESSAGE = "配置值无效，已按默认值显示";

/** 级别标签（zh 源语言；其余语言走字典）。 */
export const LEVEL_LABELS: Record<Level, string> = {
  0: zh["level.0"],
  1: zh["level.1"],
  2: zh["level.2"],
  3: zh["level.3"],
  4: zh["level.4"],
  5: zh["level.5"],
};

/** 跳过原因源语言标签（含候选阻塞原因 NO_MODEL 与记录提示 NO_GAIN）。 */
export const SKIP_REASON_LABELS: Record<string, string> = {
  LIVE: zh["skip.LIVE"],
  MISSING_LOG: zh["skip.MISSING_LOG"],
  FORMAT_UNSUPPORTED: zh["skip.FORMAT_UNSUPPORTED"],
  VERSION_UNSUPPORTED: zh["skip.VERSION_UNSUPPORTED"],
  SEEDED: zh["skip.SEEDED"],
  ORIGIN_UNSUPPORTED: zh["skip.ORIGIN_UNSUPPORTED"],
  DELEGATION_UNSUPPORTED: zh["skip.DELEGATION_UNSUPPORTED"],
  RECOVERY_REQUIRED: zh["skip.RECOVERY_REQUIRED"],
  NO_METADATA: zh["skip.NO_METADATA"],
  BLANK: zh["skip.BLANK"],
  NO_PROJECT: zh["skip.NO_PROJECT"],
  EMPTY_CONTENT: zh["skip.EMPTY_CONTENT"],
  TOO_RECENT: zh["skip.TOO_RECENT"],
  UP_TO_DATE: zh["skip.UP_TO_DATE"],
  NO_GAIN: zh["skip.NO_GAIN"],
  NO_MODEL: zh["skip.NO_MODEL"],
};

/** 级别 → 本地化标签；未知值退化为 `L<n>`。 */
export function levelLabel(level: number | string | null | undefined, t?: Translate): string {
  const key = typeof level === "number" ? level : Number(level);
  if (Number.isInteger(key) && key >= 0 && key <= 5) {
    return tr(t, `level.${key}` as "level.0", undefined, LEVEL_LABELS[key as Level]);
  }
  return `L${String(level ?? 0)}`;
}

/** 跳过原因 → 本地化标签；未知原因原样返回。 */
export function skipReasonLabel(reason: string | null | undefined, t?: Translate): string {
  if (reason === null || reason === undefined) return "";
  const fallback = SKIP_REASON_LABELS[reason];
  if (fallback === undefined) return String(reason);
  return tr(t, `skip.${reason}` as "skip.LIVE", undefined, fallback);
}

// ---------------------------------------------------------------------------
// 格式化
// ---------------------------------------------------------------------------

const BYTE_UNITS = ["B", "KB", "MB", "GB"] as const;

function trimTrailingZero(value: number): string {
  const rounded = Math.round(value * 10) / 10;
  return rounded % 1 === 0 ? rounded.toFixed(0) : rounded.toFixed(1);
}

/** 1024 进制字节格式化：`0 B`、`1 位小数去 .0`、单位 B/KB/MB/GB。 */
export function formatBytes(bytes: number): string {
  if (typeof bytes !== "number" || !Number.isFinite(bytes) || bytes <= 0) return "0 B";
  let value = bytes;
  let unit = 0;
  while (value >= 1024 && unit < BYTE_UNITS.length - 1) {
    value /= 1024;
    unit += 1;
  }
  if (unit === 0) return `${Math.round(value)} B`;
  return `${trimTrailingZero(value)} ${BYTE_UNITS[unit]}`;
}

/** 百分比格式化：1 位小数 + `%`，`0` → `"0%"`。 */
export function formatPct(pct: number): string {
  if (typeof pct !== "number" || !Number.isFinite(pct) || pct === 0) return "0%";
  const rounded = Math.round(pct * 10) / 10;
  if (rounded === 0) return "0%";
  return `${trimTrailingZero(rounded)}%`;
}

/** 时间戳 → 本地 `YYYY-MM-DD HH:mm`；缺失/非法返回 `—`。 */
export function formatTime(ts: number | string | null | undefined): string {
  if (ts === null || ts === undefined || ts === "") return "—";
  const date = new Date(ts as number | string);
  if (Number.isNaN(date.getTime())) return "—";
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}`;
}

// ---------------------------------------------------------------------------
// 设置规范化
// ---------------------------------------------------------------------------

export interface NormalizedSettings extends SettingsView {
  /** 与顶层字段相同的 SettingsView（非枚举，便于按 `{settings, invalid}` 消费）。 */
  readonly settings: SettingsView;
  /** 是否存在非法字段（缺失字段按默认值处理，不算非法）。 */
  readonly invalid: boolean;
}

function isAutoArchiveDays(value: unknown): value is AutoArchiveDays {
  return (AUTO_ARCHIVE_DAYS_OPTIONS as readonly unknown[]).includes(value);
}

function isBackupMode(value: unknown): value is BackupMode {
  return (BACKUP_MODES as readonly unknown[]).includes(value);
}

/**
 * 规范化原始设置：非法值回落默认值并置 `invalid=true`；
 * 缺失字段回落默认值但不视为非法。返回值顶层即 SettingsView（可深比较），
 * `settings` 与 `invalid` 以非枚举属性提供。
 */
export function normalizeSettings(raw: unknown): NormalizedSettings {
  const source: Record<string, unknown> =
    raw !== null && typeof raw === "object" && !Array.isArray(raw) ? (raw as Record<string, unknown>) : {};
  const rawPresent = raw !== null && raw !== undefined;
  let invalid = rawPresent && (typeof raw !== "object" || Array.isArray(raw));

  let autoArchiveDays: AutoArchiveDays = DEFAULT_SETTINGS.autoArchiveDays;
  if (source.autoArchiveDays !== undefined) {
    if (isAutoArchiveDays(source.autoArchiveDays)) autoArchiveDays = source.autoArchiveDays;
    else invalid = true;
  }

  let compressionEnabled: boolean = DEFAULT_SETTINGS.compressionEnabled;
  if (source.compressionEnabled !== undefined) {
    if (typeof source.compressionEnabled === "boolean") compressionEnabled = source.compressionEnabled;
    else invalid = true;
  }

  let autoCompress: boolean = DEFAULT_SETTINGS.autoCompress;
  if (source.autoCompress !== undefined) {
    if (typeof source.autoCompress === "boolean") autoCompress = source.autoCompress;
    else invalid = true;
  }

  let backupMode: BackupMode = DEFAULT_SETTINGS.backupMode;
  if (source.backupMode !== undefined) {
    if (isBackupMode(source.backupMode)) backupMode = source.backupMode;
    else invalid = true;
  }

  const settings: SettingsView = { autoArchiveDays, compressionEnabled, autoCompress, backupMode };
  const result = { ...settings } as NormalizedSettings;
  Object.defineProperties(result, {
    settings: { value: settings, enumerable: false, writable: false, configurable: true },
    invalid: { value: invalid, enumerable: false, writable: false, configurable: true },
  });
  return result;
}

// ---------------------------------------------------------------------------
// 分组与跳过汇总
// ---------------------------------------------------------------------------

export interface SessionGroupBucket {
  readonly bucketKey: string | null;
  readonly level: Level;
  readonly sessions: SessionRow[];
}

export interface SessionGroupProject {
  readonly projectKey: string;
  readonly buckets: SessionGroupBucket[];
  /** 该项目的全部会话（与 buckets 展平结果一致）。 */
  readonly sessions: SessionRow[];
}

/** 将会话行按 项目 → 桶（级别 + bucketKey）→ 会话 分组；保持输入首次出现顺序。 */
export function groupSessions(sessions: readonly SessionRow[] | null | undefined): SessionGroupProject[] {
  const projects = new Map<string, { projectKey: string; buckets: Map<string, SessionGroupBucket>; sessions: SessionRow[] }>();
  for (const session of sessions ?? []) {
    if (!session) continue;
    const projectKey = session.projectKey ?? "";
    let project = projects.get(projectKey);
    if (!project) {
      project = { projectKey, buckets: new Map(), sessions: [] };
      projects.set(projectKey, project);
    }
    project.sessions.push(session);
    const bucketKey = session.bucketKey ?? null;
    const key = `${session.level}:${bucketKey ?? ""}`;
    let bucket = project.buckets.get(key);
    if (!bucket) {
      bucket = { bucketKey, level: session.level, sessions: [] };
      project.buckets.set(key, bucket);
    }
    bucket.sessions.push(session);
  }
  return Array.from(projects.values()).map((project) => ({
    projectKey: project.projectKey,
    buckets: Array.from(project.buckets.values()),
    sessions: project.sessions,
  }));
}

export interface SkippedCount {
  readonly reason: string;
  readonly count: number;
  readonly label: string;
}

/**
 * 按 reason 汇总跳过记录，返回 `[{reason, count, label}]`（首次出现顺序）。
 * 结果数组还以非枚举属性提供各 reason 的计数（`result.LIVE`）与 `get(reason)`。
 */
export function summarizeSkipped(skipped: readonly SkippedSession[] | null | undefined): SkippedCount[] {
  const counts = new Map<string, number>();
  for (const item of skipped ?? []) {
    if (!item) continue;
    const reason = String(item.reason ?? "");
    counts.set(reason, (counts.get(reason) ?? 0) + 1);
  }
  const result: SkippedCount[] = [];
  for (const [reason, count] of counts) {
    const entry = { reason, count, label: skipReasonLabel(reason) };
    Object.defineProperty(entry, "label", { value: entry.label, enumerable: false, configurable: true });
    result.push(entry);
  }
  const asRecord: Record<string, number> = {};
  for (const [reason, count] of counts) asRecord[reason] = count;
  for (const [reason, count] of counts) {
    Object.defineProperty(result, reason, { value: count, enumerable: false, configurable: true });
  }
  Object.defineProperty(result, "get", {
    value: (reason: string) => counts.get(reason) ?? 0,
    enumerable: false,
    configurable: true,
  });
  Object.defineProperty(result, "counts", { value: asRecord, enumerable: false, configurable: true });
  Object.defineProperty(result, "total", {
    value: Array.from(counts.values()).reduce((sum, n) => sum + n, 0),
    enumerable: false,
    configurable: true,
  });
  return result;
}

// ---------------------------------------------------------------------------
// API 请求封装
// ---------------------------------------------------------------------------

export interface FetchJsonInit {
  readonly method?: string;
  readonly body?: unknown;
  readonly headers?: Record<string, string>;
  readonly signal?: AbortSignal;
}

export type FetchJson = (path: string, init?: FetchJsonInit) => Promise<unknown>;

export interface FetchJsonOptions {
  /** 页面基准地址（默认读取 document.baseURI）。 */
  readonly baseURI?: string;
  /** 注入的 fetch 实现（默认 globalThis.fetch）。 */
  readonly fetch?: (input: string, init?: Record<string, unknown>) => Promise<unknown>;
}

function documentBaseURI(): string | undefined {
  try {
    const doc = (globalThis as unknown as { document?: { baseURI?: unknown } }).document;
    if (doc && typeof doc.baseURI === "string" && doc.baseURI) return doc.baseURI;
  } catch {
    /* ignore */
  }
  return undefined;
}

/**
 * 解析 API URL：去前导 `/` 后基于页面 base 做相对解析
 * （保留反代路径前缀；`new URL(rel, base)`）。
 */
export function resolveApiUrl(path: string, baseURI?: string): string {
  if (typeof path !== "string" || !path.startsWith("/")) return path;
  const base = baseURI ?? documentBaseURI();
  if (!base) return path;
  const relative = path.replace(/^\/+/, "");
  try {
    return new URL(relative, base).href;
  } catch {
    return path;
  }
}

function serverMessage(data: unknown): string | null {
  if (!data || typeof data !== "object") return null;
  const body = data as Record<string, unknown>;
  const error = body.error;
  if (error && typeof error === "object") {
    const inner = error as Record<string, unknown>;
    if (typeof inner.message === "string" && inner.message) return inner.message;
    if (typeof inner.code === "string" && inner.code) return inner.code;
  }
  if (typeof error === "string" && error) return error;
  if (typeof body.message === "string" && body.message) return body.message;
  return null;
}

/**
 * 创建 fetchJson(path, init?)：解析 URL、附带 same-origin 凭据与 JSON 头、
 * POST/PUT body 序列化为 JSON 字符串；非 2xx 或 `{ok:false}` 抛 `Error(message)`。
 */
export function createFetchJson(options: FetchJsonOptions = {}): FetchJson {
  const baseURI = options.baseURI;
  const injectedFetch = options.fetch;
  return async function fetchJson(path: string, init: FetchJsonInit = {}): Promise<unknown> {
    const method = String(init.method ?? "GET").toUpperCase();
    const url = resolveApiUrl(path, baseURI);
    const fetchImpl =
      injectedFetch ??
      (globalThis as unknown as { fetch?: (input: string, init?: Record<string, unknown>) => Promise<unknown> }).fetch;
    if (typeof fetchImpl !== "function") throw new Error("fetch 不可用");
    const request: Record<string, unknown> = {
      method,
      credentials: "same-origin",
      headers: { "content-type": "application/json" },
    };
    if (method !== "GET" && method !== "HEAD" && init.body !== undefined && init.body !== null) {
      request.body = typeof init.body === "string" ? init.body : JSON.stringify(init.body);
    }
    if (init.signal) request.signal = init.signal;
    const response = (await fetchImpl(url, request)) as
      | { ok?: boolean; status?: number; json?: () => Promise<unknown> }
      | null
      | undefined;
    let data: unknown = null;
    let parseError: unknown = null;
    if (response && typeof response.json === "function") {
      try {
        data = await response.json();
      } catch (err) {
        parseError = err;
      }
    }
    const status = response && typeof response.status === "number" ? response.status : 0;
    const ok = response && typeof response.ok === "boolean" ? response.ok : status >= 200 && status < 300;
    const bodyFailed = !!data && typeof data === "object" && (data as { ok?: unknown }).ok === false;
    if (!ok || bodyFailed) {
      const message = serverMessage(data) ?? `HTTP ${status || "错误"}`;
      throw new Error(message);
    }
    if (parseError) throw parseError instanceof Error ? parseError : new Error(String(parseError));
    return data;
  };
}

// ---------------------------------------------------------------------------
// 页面状态控制器
// ---------------------------------------------------------------------------

export interface ArchivePageState {
  phase: "loading" | "ready" | "error";
  error: string | null;
  status: StatusResponse | null;
  scan: ScanResponse | null;
  selected: Set<string>;
  /** 扫描请求进行中：禁用扫描按钮并显示进度提示。 */
  scanning: boolean;
  /** 手动刷新状态请求进行中。 */
  refreshing: boolean;
  /** 确认压缩请求进行中（正在创建 job）。 */
  starting: boolean;
  /** 正在读取摘要的会话 ID（一次只允许一个）。 */
  digestLoading: string | null;
  /** 正在恢复备份的会话 ID（一次只允许一个）。 */
  restoring: string | null;
  /** 正在强制重新生成摘要的会话 ID（一次只允许一个）。 */
  redigesting: string | null;
  confirmOpen: boolean;
  digest: { sessionId: string; detail: SessionDetail } | null;
  digestError: string | null;
  polling: boolean;
  saving: boolean;
  settingsError: string | null;
  notice: string | null;
  sweeping: boolean;
  /** 以下为本地化 key/参数：与上面的源语言文字并存，界面优先按当前语言渲染。 */
  errorKey?: string | null;
  errorParams?: MessageParams | null;
  digestErrorKey?: string | null;
  settingsErrorKey?: string | null;
  noticeKey?: string | null;
  noticeParams?: MessageParams | null;
}

export type MessageParams = Readonly<Record<string, string | number>>;

export interface ArchivePageFormSnapshot {
  readonly status?: string;
  readonly value?: unknown;
  readonly writable?: boolean;
  [key: string]: unknown;
}

export interface ArchivePageForm {
  getSnapshot?: () => ArchivePageFormSnapshot;
  set?: (field: string, value: unknown) => boolean | Promise<boolean> | void;
  subscribe?: (listener: () => void) => (() => void) | void;
}

export interface ArchivePageControllerOptions {
  readonly fetchJson: FetchJson;
  readonly form?: ArchivePageForm | null;
  /** 可注入时钟（确定性测试用；用于扫描缓存的有效期）。 */
  readonly now?: () => number;
  /** 可选的跨挂载扫描缓存；页面切换后复用上次扫描结果，避免每次进入都重新扫描。 */
  readonly scanCache?: ScanCache;
  /** 扫描缓存有效期；默认 30 分钟。 */
  readonly scanCacheTtlMs?: number;
}

/** 一次扫描结果与用户的选择，可在同一浏览器页面会话内跨挂载复用。 */
export interface ScanCacheEntry {
  readonly scan: ScanResponse;
  readonly selected: readonly string[];
  /** 扫描时的归档状态签名；状态变化后缓存失效。 */
  readonly statusKey: string;
}

export interface ScanCache {
  read(): ScanCacheEntry | null;
  write(entry: ScanCacheEntry | null): void;
}

/** 创建仅存在于当前页面脚本生命周期内的扫描缓存（不写 localStorage / 磁盘）。 */
export function createScanCache(): ScanCache {
  let entry: ScanCacheEntry | null = null;
  return {
    read: () => entry,
    write: (next) => {
      entry = next;
    },
  };
}

export interface ArchivePageController {
  getState(): ArchivePageState;
  subscribe(listener: () => void): () => void;
  loadStatus(): Promise<StatusResponse | null>;
  /** 手动刷新：与自动轮询共用 loadStatus，但暴露 refreshing 供按钮显示进行中。 */
  refresh(): Promise<StatusResponse | null>;
  scan(): Promise<ScanResponse | null>;
  toggleSession(id: string): void;
  openConfirm(): void;
  closeConfirm(): void;
  confirmRun(): Promise<boolean>;
  forceRedigest(sessionId: string): Promise<boolean>;
  restoreBackup(sessionId: string): Promise<boolean>;
  runSweepNow(): Promise<boolean>;
  openDigest(id: string): Promise<SessionDetail | null>;
  closeDigest(): void;
  setSetting(field: string, value: unknown): Promise<boolean>;
  startPolling(): void;
  stopPolling(): void;
  dispose(): void;
}

function errorMessage(err: unknown): string {
  if (err instanceof Error) return err.message || String(err);
  if (typeof err === "string") return err;
  if (err && typeof err === "object" && typeof (err as { message?: unknown }).message === "string") {
    return (err as { message: string }).message;
  }
  return String(err ?? "未知错误");
}

/** 控制器内部错误（源语言文字）→ 字典 key；未知消息（如 Host message）保持原样。 */
const INTERNAL_ERROR_KEYS: Record<string, string> = {
  "请先选择要压缩的会话": "error.selectFirst",
  "确认计划已变化，请重新扫描后再确认": "error.planChanged",
  "缺少会话 ID": "error.missingSessionId",
  "摘要请求失败": "error.digestFailed",
  "摘要响应缺少 session": "error.digestMissing",
  "配置表单不可用": "error.formUnavailable",
  "压缩请求失败": "error.runFailed",
  "重新摘要请求失败": "error.redigestFailed",
  "恢复备份失败": "error.restoreFailed",
  "自动归档检查失败": "error.sweepFailed",
  "fetch 不可用": "error.fetchUnavailable",
  "扫描失败": "error.scanFailed",
  "无法读取归档压缩状态": "error.statusFailed",
};

export function errorKeyOf(message: string | null | undefined): string | null {
  if (!message) return null;
  return Object.prototype.hasOwnProperty.call(INTERNAL_ERROR_KEYS, message) ? INTERNAL_ERROR_KEYS[message] : null;
}

function errorPatch(message: string): Partial<ArchivePageState> {
  return { error: message, errorKey: errorKeyOf(message), errorParams: null };
}

function createInitialState(): ArchivePageState {
  return {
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
    errorKey: null,
    errorParams: null,
    digestErrorKey: null,
    settingsErrorKey: null,
    noticeKey: null,
    noticeParams: null,
  };
}

/** 仅允许重新选中扫描中未被阻塞、且仍存在的候选（上限 MAX_BATCH）。 */
function selectableIds(scan: ScanResponse, ids: readonly string[]): Set<string> {
  const wanted = new Set(Array.isArray(ids) ? ids : []);
  const selected = new Set<string>();
  for (const candidate of scan.candidates ?? []) {
    if (candidate && candidate.blocked === null && wanted.has(candidate.sessionId)) {
      selected.add(candidate.sessionId);
    }
    if (selected.size >= MAX_BATCH) break;
  }
  return selected;
}

/** 扫描缓存是否仍在有效期内（以 Host 给出的扫描时间为准）。 */
function isFreshScanCache(entry: ScanCacheEntry, now: number, ttlMs: number): boolean {
  const generatedAt = typeof entry.scan?.generatedAt === "number" ? entry.scan.generatedAt : Number.NaN;
  if (!Number.isFinite(generatedAt)) return false;
  const age = now - generatedAt;
  return age >= 0 && age <= ttlMs;
}

/** 与扫描候选相关、但保留旧扫描就不会察觉的状态字段；任一变化都应使预览失效。 */
function scanStatusKeyOf(status: StatusResponse | null): string | null {
  if (!status) return null;
  const totals = status.totals;
  const settings = status.settings;
  const runtime = status.runtime;
  const llm = status.llm;
  if (!totals || !settings || !runtime || !llm) return null;
  return JSON.stringify({
    archivedSessions: totals.archivedSessions,
    originalFileBytes: totals.originalFileBytes,
    currentFileBytes: totals.currentFileBytes,
    savedFileBytes: totals.savedFileBytes,
    backupBytes: totals.backupBytes,
    backupFiles: totals.backupFiles,
    settings,
    runtime,
    // 只有“模型是否可用”会影响候选动作；routeResolved 会因后台探测从 false 变 true，不能参与失效判断。
    llmAvailable: llm.available === true,
  });
}

/**
 * 创建归档压缩设置页控制器（纯逻辑、无 React、无直接 fetch/定时器 API 依赖）。
 * 数据请求只经注入的 `fetchJson`，轮询只经全局 `setTimeout`/`clearTimeout`（2s）。
 */
export function createArchivePageController(options: ArchivePageControllerOptions): ArchivePageController {
  const fetchJson = options.fetchJson;
  const form = options.form ?? null;
  const clock = typeof options.now === "function" ? options.now : () => Date.now();
  const scanCache = options.scanCache ?? null;
  const scanCacheTtlMs =
    typeof options.scanCacheTtlMs === "number" && options.scanCacheTtlMs > 0
      ? options.scanCacheTtlMs
      : SCAN_CACHE_TTL_MS;

  let disposed = false;
  let timer: ReturnType<typeof setTimeout> | null = null;
  /** 当前 scan 对应的归档状态签名；null 表示无法验证（不写入缓存）。 */
  let scanStatusKey: string | null = null;
  /** 从缓存恢复后，首次成功 loadStatus 时验证缓存是否仍匹配当前状态。 */
  let pendingCacheValidation = false;
  /** 正在进行的 status 请求；10 秒轮询与手动刷新共用，避免慢请求时堆积。 */
  let statusInFlight: Promise<StatusResponse | null> | null = null;
  let state: ArchivePageState = createInitialState();

  if (scanCache) {
    const cached = scanCache.read();
    if (cached && isFreshScanCache(cached, clock(), scanCacheTtlMs)) {
      state = { ...state, scan: cached.scan, selected: selectableIds(cached.scan, cached.selected) };
      scanStatusKey = cached.statusKey;
      pendingCacheValidation = true;
    } else if (cached) {
      scanCache.write(null);
    }
  }

  const listeners = new Set<() => void>();

  const emit = () => {
    if (disposed) return;
    for (const listener of Array.from(listeners)) {
      try {
        listener();
      } catch {
        /* listener 错误不影响控制器 */
      }
    }
  };

  const setState = (patch: Partial<ArchivePageState>) => {
    if (disposed) return;
    state = { ...state, ...patch };
    emit();
  };

  const getState = (): ArchivePageState => state;

  const subscribe = (listener: () => void): (() => void) => {
    if (typeof listener !== "function") return () => {};
    listeners.add(listener);
    return () => {
      listeners.delete(listener);
    };
  };

  /** 把当前扫描/勾选写回缓存；没有可验证的状态签名时不缓存。 */
  const syncScanCache = (): void => {
    if (!scanCache) return;
    if (state.scan === null || scanStatusKey === null) {
      scanCache.write(null);
      return;
    }
    scanCache.write({ scan: state.scan, selected: Array.from(state.selected), statusKey: scanStatusKey });
  };

  /** 清掉当前扫描预览、勾选与缓存，并可附带一条说明。 */
  const clearScan = (patch: Partial<ArchivePageState> = {}): void => {
    scanStatusKey = null;
    pendingCacheValidation = false;
    setState({ scan: null, selected: new Set<string>(), confirmOpen: false, ...patch });
    if (scanCache) scanCache.write(null);
  };

  const fetchStatus = async (): Promise<StatusResponse | null> => {
    if (disposed) return null;
    if (state.status === null) setState({ phase: "loading" });
    try {
      const data = await fetchJson(API_PATHS.status, { method: "GET" });
      if (disposed) return null;
      if (!data || typeof data !== "object" || (data as { ok?: unknown }).ok === false) {
        throw new Error(serverMessage(data) ?? "无法读取归档压缩状态");
      }
      const status = data as StatusResponse;
      setState({ phase: "ready", error: null, status });
      if (pendingCacheValidation) {
        pendingCacheValidation = false;
        if (state.scan !== null && (scanStatusKey === null || scanStatusKeyOf(status) !== scanStatusKey)) {
          clearScan({
            notice: "归档状态或配置已变化，上次的扫描预览已失效，请重新扫描预览。",
            noticeKey: "notice.scanInvalidated",
            noticeParams: null,
          });
        }
      }
      if (state.scan !== null && status.job?.state === "running") {
        clearScan({
          notice: "压缩任务运行中；完成后请重新扫描预览。",
          noticeKey: "notice.runInProgress",
          noticeParams: null,
        });
      }
      if (state.polling) {
        const job = status.job;
        if (!job || job.state !== "running") stopPolling();
      }
      return status;
    } catch (err) {
      if (disposed) return null;
      setState({ phase: "error", ...errorPatch(errorMessage(err)) });
      return null;
    }
  };

  /**
   * 单飞的状态加载：10 秒轮询、挂载加载与并发调用共享同一个在途请求。
   * 首个请求慢时不会每 10 秒再叠一个请求。
   */
  const loadStatus = (): Promise<StatusResponse | null> => {
    if (disposed) return Promise.resolve(null);
    if (statusInFlight !== null) return statusInFlight;
    const request = fetchStatus();
    statusInFlight = request;
    const clear = (): void => {
      if (statusInFlight === request) statusInFlight = null;
    };
    void request.then(clear, clear);
    return request;
  };

  /** 操作完成后的状态读取：若正好有旧请求在途，先等它结束，再发起一次新请求。 */
  const loadStatusFresh = async (): Promise<StatusResponse | null> => {
    if (disposed) return null;
    const pending = statusInFlight;
    if (pending !== null) {
      try {
        await pending;
      } catch {
        /* fetchStatus 已把错误写入状态 */
      }
    }
    if (disposed) return null;
    return loadStatus();
  };

  const refresh = async (): Promise<StatusResponse | null> => {
    if (disposed || state.refreshing) return null;
    setState({ refreshing: true });
    try {
      return await loadStatusFresh();
    } finally {
      if (!disposed) setState({ refreshing: false });
    }
  };

  const scan = async (): Promise<ScanResponse | null> => {
    if (disposed || state.scanning) return null;
    // 扫描会读取并解码每个归档会话日志，可能耗时数十秒；期间给按钮一个进行中状态并阻止重复提交。
    // 重新扫描期间先收起旧确认框，避免用户对着即将过期的计划点确认。
    setState({ scanning: true, error: null, errorKey: null, confirmOpen: false });
    try {
      const data = await fetchJson(API_PATHS.scan, { method: "POST", body: {} });
      if (disposed) return null;
      if (!data || typeof data !== "object" || (data as { ok?: unknown }).ok === false) {
        throw new Error(serverMessage(data) ?? "扫描失败");
      }
      const response = data as ScanResponse;
      const selected = new Set<string>();
      const eligible = (response.candidates ?? []).filter(
        (candidate): candidate is ScanCandidate => !!candidate && (candidate as ScanCandidate).blocked === null,
      );
      for (const candidate of eligible.slice(0, MAX_BATCH)) selected.add(candidate.sessionId);
      const omitted = Math.max(0, eligible.length - selected.size);
      scanStatusKey = scanStatusKeyOf(state.status);
      setState({
        scan: response,
        selected,
        scanning: false,
        error: null,
        notice: omitted > 0 ? `候选超过单次上限 ${MAX_BATCH} 个，已先选中前 ${MAX_BATCH} 个；处理完成后请重新扫描处理剩余会话。` : null,
        noticeKey: omitted > 0 ? "notice.candidateLimit" : null,
        noticeParams: omitted > 0 ? { max: MAX_BATCH } : null,
        confirmOpen: false,
        digest: null,
        digestError: null,
        digestErrorKey: null,
      });
      syncScanCache();
      return response;
    } catch (err) {
      if (disposed) return null;
      setState({ scanning: false, ...errorPatch(errorMessage(err)) });
      return null;
    }
  };

  const toggleSession = (id: string): void => {
    if (disposed || typeof id !== "string" || !id) return;
    const selected = new Set(state.selected);
    if (selected.has(id)) {
      selected.delete(id);
      // 确认框打开时取消到 0 个，顺带收起确认框，避免出现“开始压缩”禁用但确认按钮还亮着的状态。
      setState(
        selected.size === 0
          ? { selected, confirmOpen: false, notice: null, noticeKey: null, noticeParams: null }
          : { selected, notice: null, noticeKey: null, noticeParams: null },
      );
      syncScanCache();
      return;
    }
    if (selected.size >= MAX_BATCH) {
      setState({
        notice: `单次最多处理 ${MAX_BATCH} 个会话；请先处理已选会话，再重新扫描选择剩余项。`,
        noticeKey: "notice.batchLimit",
        noticeParams: { max: MAX_BATCH },
      });
      return;
    }
    selected.add(id);
    setState({ selected, notice: null, noticeKey: null, noticeParams: null });
    syncScanCache();
  };

  const openConfirm = (): void => {
    if (disposed) return;
    if (!state.scan || state.selected.size === 0) return;
    if (state.scanning || state.starting) return;
    if (state.status?.job?.state === "running") return;
    setState({ confirmOpen: true });
  };

  const closeConfirm = (): void => {
    if (disposed) return;
    setState({ confirmOpen: false });
  };

  const confirmRun = async (): Promise<boolean> => {
    if (disposed || state.starting) return false;
    const sessionIds = Array.from(state.selected);
    const byId = new Map((state.scan?.candidates ?? []).map((candidate) => [candidate.sessionId, candidate]));
    const plan = sessionIds.map((sessionId) => {
      const candidate = byId.get(sessionId);
      return candidate
        ? { sessionId, bucketKey: candidate.bucketKey, level: candidate.level, action: candidate.action }
        : null;
    });
    if (sessionIds.length === 0) {
      setState({ ...errorPatch("请先选择要压缩的会话") });
      return false;
    }
    if (plan.some((entry) => entry === null)) {
      setState({ ...errorPatch("确认计划已变化，请重新扫描后再确认") });
      return false;
    }
    setState({ starting: true, error: null, errorKey: null });
    try {
      const data = await fetchJson(API_PATHS.run, {
        method: "POST",
        body: { sessionIds, plan, confirm: true },
      });
      if (disposed) return false;
      if (!data || typeof data !== "object" || (data as { ok?: unknown }).ok === false) {
        throw new Error(serverMessage(data) ?? "压缩请求失败");
      }
      // 任务启动后旧预览已经过期；清掉扫描与勾选，完成后让用户重新扫描下一批。
      scanStatusKey = null;
      pendingCacheValidation = false;
      setState({
        starting: false,
        confirmOpen: false,
        error: null,
        notice: "压缩任务已启动，完成后请重新扫描预览。",
        noticeKey: "notice.runStarted",
        noticeParams: null,
        scan: null,
        selected: new Set<string>(),
      });
      if (scanCache) scanCache.write(null);
      await loadStatusFresh();
      return true;
    } catch (err) {
      if (disposed) return false;
      setState({ starting: false, ...errorPatch(errorMessage(err)) });
      return false;
    }
  };

  const forceRedigest = async (sessionId: string): Promise<boolean> => {
    if (disposed || typeof sessionId !== "string" || !sessionId) return false;
    if (state.redigesting !== null || state.restoring !== null || state.starting) return false;
    setState({ redigesting: sessionId, error: null, errorKey: null });
    try {
      const data = await fetchJson(API_PATHS.run, {
        method: "POST",
        body: { sessionIds: [sessionId], confirm: true, force: true },
      });
      if (disposed) return false;
      if (!data || typeof data !== "object" || (data as { ok?: unknown }).ok === false) {
        throw new Error(serverMessage(data) ?? "重新摘要请求失败");
      }
      scanStatusKey = null;
      pendingCacheValidation = false;
      setState({
        redigesting: null,
        error: null,
        notice: null,
        digest: null,
        digestError: null,
        scan: null,
        selected: new Set<string>(),
        confirmOpen: false,
      });
      if (scanCache) scanCache.write(null);
      await loadStatusFresh();
      return true;
    } catch (err) {
      if (disposed) return false;
      setState({ redigesting: null, ...errorPatch(errorMessage(err)) });
      return false;
    }
  };

  const restoreBackup = async (sessionId: string): Promise<boolean> => {
    if (disposed || typeof sessionId !== "string" || !sessionId) return false;
    if (state.restoring !== null || state.redigesting !== null || state.starting) return false;
    setState({ restoring: sessionId, error: null, errorKey: null });
    try {
      const data = await fetchJson(API_PATHS.restore, {
        method: "POST",
        body: { sessionId, confirm: true },
      });
      if (disposed) return false;
      if (!data || typeof data !== "object" || (data as { ok?: unknown }).ok === false) {
        throw new Error(serverMessage(data) ?? "恢复备份失败");
      }
      scanStatusKey = null;
      pendingCacheValidation = false;
      setState({
        restoring: null,
        error: null,
        notice: "已恢复备份；请重新扫描以刷新状态。",
        noticeKey: "notice.restored",
        noticeParams: null,
        digest: null,
        digestError: null,
        scan: null,
        selected: new Set<string>(),
        confirmOpen: false,
      });
      if (scanCache) scanCache.write(null);
      await loadStatusFresh();
      return true;
    } catch (err) {
      if (disposed) return false;
      setState({ restoring: null, ...errorPatch(errorMessage(err)) });
      return false;
    }
  };

  const runSweepNow = async (): Promise<boolean> => {
    if (disposed) return false;
    setState({ sweeping: true, notice: null, noticeKey: null, noticeParams: null });
    try {
      const data = await fetchJson(API_PATHS.sweep, {
        method: "POST",
        body: { confirm: true },
      });
      if (disposed) return false;
      if (!data || typeof data !== "object" || (data as { ok?: unknown }).ok === false) {
        throw new Error(serverMessage(data) ?? "自动归档检查失败");
      }
      const result = (data as { result?: { archived?: string[]; skipped?: unknown[]; aborted?: string | null } }).result;
      const archived = Array.isArray(result?.archived) ? result.archived.length : 0;
      const skipped = Array.isArray(result?.skipped) ? result.skipped.length : 0;
      const aborted = result?.aborted ? `，中止原因：${result.aborted}` : "";
      setState({
        error: null,
        errorKey: null,
        notice: `自动归档检查完成：新归档 ${archived} 个，跳过 ${skipped} 个${aborted}。`,
        noticeKey: result?.aborted ? "notice.sweepCompleteAborted" : "notice.sweepComplete",
        noticeParams: { archived, skipped, reason: result?.aborted ?? "" },
      });
      await loadStatusFresh();
      return true;
    } catch (err) {
      if (disposed) return false;
      setState({ ...errorPatch(errorMessage(err)) });
      return false;
    } finally {
      if (!disposed) setState({ sweeping: false });
    }
  };

  const openDigest = async (id: string): Promise<SessionDetail | null> => {
    if (disposed || state.digestLoading !== null) return null;
    if (typeof id !== "string" || !id) {
      setState({ digest: null, digestError: "缺少会话 ID", digestErrorKey: "error.missingSessionId" });
      return null;
    }
    setState({ digestLoading: id, digestError: null });
    try {
      const data = await fetchJson(`${API_PATHS.session}?id=${encodeURIComponent(id)}`, { method: "GET" });
      if (disposed) return null;
      if (!data || typeof data !== "object" || (data as { ok?: unknown }).ok === false) {
        throw new Error(serverMessage(data) ?? "摘要请求失败");
      }
      const body = data as { session?: SessionDetail; detail?: SessionDetail };
      const detail = body.session ?? body.detail;
      if (!detail) throw new Error("摘要响应缺少 session");
      setState({ digestLoading: null, digest: { sessionId: id, detail }, digestError: null, digestErrorKey: null });
      return detail;
    } catch (err) {
      if (disposed) return null;
      const message = errorMessage(err);
      setState({ digestLoading: null, digest: null, digestError: message, digestErrorKey: errorKeyOf(message) });
      return null;
    }
  };

  const closeDigest = (): void => {
    if (disposed) return;
    setState({ digest: null, digestError: null, digestErrorKey: null });
  };

  const setSetting = async (field: string, value: unknown): Promise<boolean> => {
    if (disposed) return false;
    setState({ saving: true, settingsError: null });
    try {
      if (!form || typeof form.set !== "function") throw new Error("配置表单不可用");
      const result = await form.set(field, value);
      if (disposed) return false;
      if (result === false) {
        setState({ saving: false, settingsError: SETTINGS_SAVE_ERROR, settingsErrorKey: "saveFailed" });
        return false;
      }
      setState({ saving: false, settingsError: null, settingsErrorKey: null });
      // 设置变更会改变服务端 disabled/llm 等状态；清掉旧扫描并立即刷新，避免按钮被旧状态锁死。
      await loadStatusFresh();
      if (disposed) return false;
      clearScan({ notice: null });
      return true;
    } catch {
      if (disposed) return false;
      setState({ saving: false, settingsError: SETTINGS_SAVE_ERROR, settingsErrorKey: "saveFailed" });
      return false;
    }
  };

  const scheduleTick = (): void => {
    if (disposed || !state.polling) return;
    timer = setTimeout(() => {
      const fired = timer;
      timer = null;
      // 已触发的定时器不再挂起：显式清理（真实浏览器为无害 no-op，测试假时钟据此计 pending）。
      if (fired !== null) clearTimeout(fired);
      if (disposed || !state.polling) return;
      // 先排下一拍再请求：即使 loadStatus 的 promise 尚未落定，也按 2s 节拍继续；
      // 若 loadStatus 发现 job 非 running，会调用 stopPolling 清掉下一拍。
      scheduleTick();
      void loadStatus();
    }, POLL_INTERVAL_MS);
  };

  const startPolling = (): void => {
    if (disposed || state.polling) return;
    setState({ polling: true });
    scheduleTick();
  };

  const stopPolling = (): void => {
    if (timer !== null) {
      clearTimeout(timer);
      timer = null;
    }
    if (state.polling) setState({ polling: false });
  };

  const dispose = (): void => {
    if (timer !== null) {
      clearTimeout(timer);
      timer = null;
    }
    state = { ...state, polling: false };
    disposed = true;
    listeners.clear();
  };

  return {
    getState,
    subscribe,
    loadStatus,
    refresh,
    scan,
    toggleSession,
    openConfirm,
    closeConfirm,
    confirmRun,
    forceRedigest,
    restoreBackup,
    runSweepNow,
    openDigest,
    closeDigest,
    setSetting,
    startPolling,
    stopPolling,
    dispose,
  };
}

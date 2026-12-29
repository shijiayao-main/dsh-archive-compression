const PACKAGE_NAME = "dsh-archive-compression";
const PLUGIN_ID = "archive-compression";
const STATE_DOMAIN_NAME = "archive_compression_v1";
const STATE_SCHEMA_VERSION = 1;
const AUTO_ARCHIVE_DAYS_OPTIONS = [0, 3, 5, 7, 15, 30];
const BACKUP_MODES = ["none", "keep"];
const API_PREFIX = "/api/archive-compression";
const API_PATHS = {
  status: `${API_PREFIX}/status`,
  scan: `${API_PREFIX}/scan`,
  run: `${API_PREFIX}/run`,
  session: `${API_PREFIX}/session`,
  sweep: `${API_PREFIX}/sweep`,
  restore: `${API_PREFIX}/restore`
};
const DAY_MS = 864e5;
const AI_TIMEOUT_MS = 12e4;
const STARTUP_DELAY_MS = 6e4;
const SWEEP_INTERVAL_MS = 36e5;
const COOLDOWN_MS = 864e5;
const MAX_ARCHIVE_PER_SWEEP = 50;
const MAX_BATCH = 200;
const MAX_AUTO_BATCH = 25;
const CHUNK_CHARS = 12e3;
const MAX_CHUNKS = 8;
const TOTAL_INPUT_CHARS = 96e3;
const MAP_MAX_TOKENS = 4096;
const MAX_DIGEST_ITEM_CHARS = 180;
const DIGEST_GENERATOR_VERSION = "2";
const SESSION_LOG_BASENAME = "session.v4.jsonl.zstd";
const SESSIONS_DIRNAME = "sessions";
const BACKUP_DIRNAME = "archive-compression";
const BACKUPS_DIRNAME = "backups";
const PLUGIN_RECORD_TYPE = "plugin:archive-compression/digest";
const PLUGIN_RECORD_TYPE_PATTERN = /^plugin:[a-z0-9][a-z0-9._-]*(?:\/[a-z0-9][a-z0-9._-]*)*$/u;
const SAFE_SESSION_ID_PATTERN = /^(?!\.{1,2}$)[A-Za-z0-9._:-]+$/u;
const DEFAULT_SETTINGS = {
  autoArchiveDays: 0,
  compressionEnabled: true,
  autoCompress: false,
  backupMode: "none"
};
const WARNING_CODES = {
  stateDomainOpenFailed: "STATE_DOMAIN_OPEN_FAILED",
  protectionUntrusted: "PROTECTION_UNTRUSTED",
  favoritesUnavailable: "FAVORITES_UNAVAILABLE",
  recoveryRequired: "RECOVERY_REQUIRED",
  projectionCacheInvalidateFailed: "PROJECTION_CACHE_INVALIDATE_FAILED",
  projectionCacheRebuildFailed: "PROJECTION_CACHE_REBUILD_FAILED",
  projectionCacheUnavailable: "PROJECTION_CACHE_UNAVAILABLE",
  rollbackCleanupFailed: "ROLLBACK_CLEANUP_FAILED",
  validationFailed: "VALIDATION_FAILED"
};
const INITIAL_STATE = {
  schemaVersion: 1,
  records: {},
  cooldowns: {},
  job: null,
  pendingRewrite: null,
  pendingRestore: null,
  lastSweepAt: null,
  lastAutoArchiveAt: null,
  lastSweepSummary: null
};
export {
  AI_TIMEOUT_MS,
  API_PATHS,
  API_PREFIX,
  AUTO_ARCHIVE_DAYS_OPTIONS,
  BACKUPS_DIRNAME,
  BACKUP_DIRNAME,
  BACKUP_MODES,
  CHUNK_CHARS,
  COOLDOWN_MS,
  DAY_MS,
  DEFAULT_SETTINGS,
  DIGEST_GENERATOR_VERSION,
  INITIAL_STATE,
  MAP_MAX_TOKENS,
  MAX_ARCHIVE_PER_SWEEP,
  MAX_AUTO_BATCH,
  MAX_BATCH,
  MAX_CHUNKS,
  MAX_DIGEST_ITEM_CHARS,
  PACKAGE_NAME,
  PLUGIN_ID,
  PLUGIN_RECORD_TYPE,
  PLUGIN_RECORD_TYPE_PATTERN,
  SAFE_SESSION_ID_PATTERN,
  SESSIONS_DIRNAME,
  SESSION_LOG_BASENAME,
  STARTUP_DELAY_MS,
  STATE_DOMAIN_NAME,
  STATE_SCHEMA_VERSION,
  SWEEP_INTERVAL_MS,
  TOTAL_INPUT_CHARS,
  WARNING_CODES
};

# Auto archive

> Docs: [README](../../README.md) · [English](auto-archive.md) · [简体中文](../zh-CN/auto-archive.md)

- **Setting**: `autoArchiveDays` ∈ `{0, 3, 5, 7, 15, 30}`, default **0 (never auto-archive)**. The 6 UI options: Never auto-archive, 3 days, 5 days, 7 days, 15 days, 30 days. `0` only disables the auto-archive sweep; `autoCompress` is a separate switch.
- **Trigger timing**: one catch-up scan runs 60 seconds after plugin startup, then one round every hour (`STARTUP_DELAY_MS=60_000`, `SWEEP_INTERVAL_MS=3_600_000`); at most 50 sessions are archived per round (`MAX_ARCHIVE_PER_SWEEP=50`). If a manual scan is already in progress when the trigger fires, the whole automatic cycle is skipped and does not stack on scans/status loading.
- **Idle determination**: `activityAt = max(createdAt, lastPromptAt)`; a session is archived only when `activityAt <= now - autoArchiveDays * 86_400_000` (boundary inclusive).
- **Protection list (checked in fixed order; the first match skips)**:
  1. Already archived (`ARCHIVED`);
  2. Pinned (`PINNED`);
  3. Favorite (`FAVORITE`);
  4. Running or open (`OPEN`, determined by DSH's `sessions`/`agents` services);
  5. Cooldown (`COOLDOWN`, within 24 hours after unarchiving);
  6. No owning project (`NO_OWNER`) or owned by multiple projects (`MULTIPLE_OWNERS`);
  7. Format is `migration-required` (`FORMAT`);
  8. Seeded fork (`SEEDED`);
  9. `origin` is non-empty and not `rewind` (`ORIGIN`);
  10. Delegated/subagent session (`DELEGATION`);
  11. Automation or IM session (`AUTOMATION_OR_IM`, e.g. `dsh-automation-session-*`, `dsh-im-session-*`, `im:*`);
  12. Missing trustworthy metadata (`NO_METADATA`) or empty session (`BLANK`);
  13. Has not reached the selected number of days (`RECENT`).
- **Failures and trustworthiness (fail-closed)**:
  - Both `sessions`/`agents` services missing or `get` not a function, or any `.get(id)` throwing during the OPEN check → abort the round (`PROTECTION_UNTRUSTED`) and archive no session;
  - If `workspaceRegistry.favoriteSessionsReadOnly` does not exist, treat it as no favorites; if it exists but returns something other than `{ favoriteSessionIds: string[] }` (including non-string elements) or throws → abort the round (`FAVORITES_UNAVAILABLE`) with zero archive calls;
  - `archiveSession` throwing `WorkspaceActiveSessionError` or `WorkspaceUnknownSessionError` → skip that session and continue; any other error → abort the round and retry next round.
- **Archive method**: calls DSH's official `archiveSession(id)` (without options); **does not call `stopActivity`**, **does not delete any session**, does not call `archiveAllSessions`, and does not bypass DSH archive state.
- **Cooldown**: a 24-hour cooldown is written only after an unarchive event (`workspace/session-unarchiving`); auto-archiving itself does not set a cooldown.
- **Chaining with compression**: after each sweep, if `compressionEnabled=true` and `autoCompress=true` and no job is running, one compression scan runs, taking unblocked candidates (ascending `sessionId`, at most 25, `MAX_AUTO_BATCH=25`; the manual batch limit is `MAX_BATCH=200`) to create a job with `trigger: "auto"`. Automatic selection excludes failed items with `reason === "retry"`, avoiding repeated billing after a failure.
- **Check results and manual trigger**: at the end of every sweep (including aborts due to `PROTECTION_UNTRUSTED`/`FAVORITES_UNAVAILABLE`), `lastSweepSummary` (time, archived count, skipped count, skip reason counts, abort reason and `source: "auto" | "manual"`) and `lastSweepAt` are persisted. The settings page shows the last check result and skip reasons, and provides "Run one auto-archive pass now" (`POST /api/archive-compression/sweep`). When `autoArchiveDays=0`, the automatic sweep returns `aborted:"DISABLED"` directly and does not write state; manual immediate execution is subject to the same setting (returns `aborted:"DISABLED"`, but still writes the check result).

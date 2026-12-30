# Architecture and API

> Docs: [README](../../README.md) · [English](reference.md) · [简体中文](../zh-CN/reference.md)

### Modules and directory layout

| Location | Contents |
|---|---|
| `src/` (19 files) | 16 Host modules (`index`, `contracts`, `policy`, `state`, `scanner`, `digest`, `session-evidence`, `evidence`, `text`, `usage`, `llm`, `compressor`, `projection`, `session-log`, `auto-archive`, `routes`) + 3 Client files (`client.tsx`, `client-logic.ts`, `client-i18n.ts`) |
| `lib/` (17 files, committed) | Build output: 16 Host `.js` files + `client.js` |
| `locale/` (3) | `zh.json`, `en.json`, `ja.json`: plugin metadata (`meta.title`/`description`/`detail`), with identical key sets across the three languages; `detail` points to `docs/DETAIL*.md` |
| `scripts/` (2) | `build.mjs` (esbuild build and atomic publish of `lib/`), `check-package.mjs` (46 package checks) |
| `test/` (28 tracked files) | 20 `*.test.mjs` + `test/types/contracts.ts` + 7 helpers (including `synthetic-corpus.mjs`) |
| Repository root | `package.json`, `cordis.patch.yml`, `tsconfig.json`, `pnpm-workspace.yaml`, `pnpm-lock.yaml`, `icon.svg`, `README.md` (plus `README.zh-CN.md`, `README.ja.md`), `LICENSE`, `NOTICE`; `screenshots.json` feeds the plugin market listing; `docs/` (`DETAIL*.md`, `en/`, `zh-CN/` detailed docs and `screenshots/`) ships with the package to support the plugin detail page (`meta.detail`) |

- **Host**: `src/index.ts` exports the named exports `Config` (4 volatile fields), `inject = ["storageDomain", "connection"]` and an async `apply`. The entry point **must not export `default`**: DSH's Cordis loader `unwrapExports` uses only `default` when it is present, dropping `inject`/`Config`/`name`, which makes the runtime inject missing (`cannot get property "connection" without inject`) and makes startup fail. `apply` first does `await storageDomain.open(...)` and on success registers 6 routes, event listeners and timers; if open fails it logs `STATE_DOMAIN_OPEN_FAILED`, the routes stay registered but every API returns 500 (fail-closed).
- **Client**: `src/client.tsx` registers `settings.section` (id `archive-compression`, order 60) and `settings.section.icon`, plus the global entry `sidebar.panellist` (id `archive-compression`, order 5) and the matching main panel `main` (key `archive-compression`); both entries reuse the same `ArchiveCompressionPage`. The component reads and writes settings through `configForms.get("archive-compression")`. The page body is split into four tabs (Overview / Compress / Sessions / Settings), settings are grouped cards, and session details support search, filtering, collapsing and a cap of 10 rows per bucket. `src/client-logic.ts` holds pure logic, `createFetchJson` and the page controller (loading, scanning, confirmation, polling, settings, digest, error states); `src/client-i18n.ts` holds the three dictionaries (zh / en / ja, 228 keys, with the key set enforced identical by typecheck), `tr()` and `formatAiUsage()`. `apply` registers the three-language `archiveCompression` dictionaries. At runtime the Client package only requires `react`/`react/jsx-runtime`/`react-dom` and imports no `@deepseek-ai/dsh-client-*` runtime modules.
- **Shared contracts**: `src/contracts.ts` is the single source of truth for DTOs, API paths, error codes, constants and literals (including the type augmentation for `@deepseek-ai/dsh-llm/types`).
- **Extraction/budget layering**: `text.ts` handles plain text only; `session-evidence.ts` understands DSH events and tool-parameter shapes; `evidence.ts` only does candidate priority and character-budget selection; `digest.ts` keeps only chunking, prompts and output parsing, and re-exports the old extraction API for compatibility with old callers; `usage.ts` only does token-usage normalization, aggregation and persistence validation. `scripts/build.mjs` auto-discovers Host entry points (excluding `client*`), so new modules cannot be missed.

### Storage domain and backups

- **state**: the single global `storageDomain` document, domain `archive_compression_v1` (version 1), stored at `<DSH_HOME>/storages/archive_compression_v1.json`. The document contains `records` (keyed by `sessionId`), `cooldowns`, `job`, `pendingRewrite`, `pendingRestore`, `lastSweepAt`, `lastAutoArchiveAt` and `lastSweepSummary` (archived count / skipped count / skip-reason counts / abort reason / source of the latest auto-archive pass; nullable). All records and digests share one JSON document: with many sessions (thousands), the file can reach several MB and write amplification is significant (accepted in v1; see [Known limitations and unverified items](limits.md)).
- **Backups** (only with `backupMode="keep"`): `<DSH_HOME>/archive-compression/backups/<sessionId>/<epochMs>-<uuid8>.jsonl.zstd`; directory `0700`, files `0600`. The record stores `backupPath`, `backupFileBytes` and `backupPlainHash`; later rebucketing/force re-digests on the same content chain reuse the earliest backup without overwriting it; the backup is retained after a successful restore.
- **Session logs**: `<DSH_HOME>/sessions/<project>/<sessionId>/session.v4.jsonl.zstd` (owned by DSH; the plugin only rewrites the archived v4 logs among them).

### API routes

All routes are reachable only by the **owner** principal (other principals get 403); responses carry `content-type: application/json; charset=utf-8` and `cache-control: no-store`; error bodies are always `{"ok":false,"error":{"code":"<literal>","message":"<string>"}}`.

| # | Method | Path | Success | Error codes (HTTP) |
|---|---|---|---|---|
| R1 | GET | `/api/archive-compression/status` | 200 `StatusResponse` | 500 `INTERNAL` |
| R2 | POST | `/api/archive-compression/scan` | 200 `ScanResponse` | 400 `BAD_REQUEST`; 500 `INTERNAL` |
| R3 | POST | `/api/archive-compression/run` | 202 `RunResponse` | 400 `BAD_REQUEST` / `CONFIRM_REQUIRED` / `INVALID_SESSION_IDS` / `PLAN_REQUIRED`; 409 `DISABLED` / `JOB_RUNNING` / `PLAN_CHANGED`; 500 `INTERNAL` |
| R4 | GET | `/api/archive-compression/session?id=<sessionId>` | 200 `SessionResponse` | 400 `BAD_REQUEST`; 404 `NOT_FOUND`; 500 `INTERNAL` |
| R5 | POST | `/api/archive-compression/sweep` | 200 `{ ok: true, result: SweepResult }` | 400 `BAD_REQUEST` / `CONFIRM_REQUIRED`; 409 `JOB_RUNNING`; 500 `INTERNAL` |
| R6 | POST | `/api/archive-compression/restore` | 200 `{ ok: true, result: RestoreResult }` | 400 `BAD_REQUEST` / `CONFIRM_REQUIRED` / `INVALID_SESSION_IDS`; 409 `NO_BACKUP` / `LIVE` / `LOCKED` / `RECOVERY_REQUIRED` / `RESTORE_FAILED`; 500 `RESTORE_FAILED` |

- **R3 request validation**: `{ confirm: true, sessionIds: string[], plan?: RunPlanEntry[], force?: boolean }`. `sessionIds` is 1–`MAX_BATCH` (200) non-empty strings, with duplicates deduplicated by first occurrence; each id must match `^(?!\.{1,2}$)[A-Za-z0-9._:-]+$` and be at most 200 characters; violations → 400 `INVALID_SESSION_IDS` (rejected before any persistence call). `confirm !== true` → 400 `CONFIRM_REQUIRED`.
  - The settings page sends the scan plan `plan` (each entry `{sessionId, bucketKey, level, action}`, which must correspond one-to-one with `sessionIds`). The server rescans at `startedAt` and compares entry by entry; a mismatch → 409 `PLAN_CHANGED`; a malformed `plan` → 400 `PLAN_REQUIRED`. For compatibility with old clients, omitting `plan` without `force` still executes, but creates the job with a fixed `startedAt` to avoid crossing a bucket threshold between confirmation and execution.
  - `force: true` skips `UP_TO_DATE` and regenerates the AI digest (`reason:"force"`); `plan` is not validated when `force` is set.
  - `compressionEnabled=false` or a runtime without zstd support → 409 `DISABLED`; an active job already exists → 409 `JOB_RUNNING` (the active job is left untouched).
- **R5 request validation**: `{ confirm: true }`; runs one auto-archive pass immediately (`source:"manual"`), persisting the result and `lastSweepSummary`; with `autoArchiveDays=0` it returns `aborted:"DISABLED"` (a manual call still records the check result). An active job already exists → 409 `JOB_RUNNING`.
- **R6 request validation**: `{ confirm: true, sessionId }`; restores the original log from that session's backup; no backup → `NO_BACKUP`, live → `LIVE`, job running/lock conflict → `LOCKED`, unfinished `pendingRewrite`/`pendingRestore` → `RECOVERY_REQUIRED`, other restore failures (validation/rename/rollback failure) → `RESTORE_FAILED`. A successful restore deletes that session's compression record; the backup file is kept.
- **Generic 500 text**: returns `状态存储不可用` (state storage unavailable) when the state store is unavailable; all other internal errors uniformly return `内部错误` (internal error); detailed errors are written only to the local logger.
- **State unavailable**: if `storageDomain.open` fails, every API returns 500 and no timers or listeners are started.

### Config defaults

| Field | Type / enum | Default |
|---|---|---|
| `autoArchiveDays` | `0 \| 3 \| 5 \| 7 \| 15 \| 30` | `0` (never auto-archive) |
| `compressionEnabled` | boolean | `true` |
| `autoCompress` | boolean | `false` |
| `backupMode` | `"none" \| "keep"` | `"none"` |

All fields are volatile and persisted by the DSH settings form; Host validates with `schemastery` and rejects invalid writes, while Client falls back to defaults for invalid values and displays "Invalid configuration values; showing defaults".

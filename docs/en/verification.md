# In-DSH verification steps

> Docs: [README](../../README.md) · [English](verification.md) · [简体中文](../zh-CN/verification.md)

### Real AI call verification (10 steps)

1. Install this plugin from the **Plugins** page in DSH Desktop (or install the built `.tgz` via `plugin_manager`; no profile files are modified). After enabling it, open **Settings → Archive compression** and confirm the page shows the four tabs **Overview / Compress / Sessions / Settings**.
2. In **Settings** or **Overview**, confirm **Model route** shows `provider/model` (taken from DSH's default model by default, not a hardcoded key) and `route resolved; verified on compression` / `configured only; route or credentials not verified`. When route resolution fails (for example, the model name does not exist), the page shows the failure reason and scanning downgrades L2–L5 to L1; if no default model is configured, configure one in DSH settings first and confirm the credentials are available.
3. Switch to the **Compress** tab, select an archived session aged ≥7 days, and click **Scan preview**; confirm the session is a `digest` candidate with `blocked === null` (with no model route, the L1-fallback note is shown).
4. Click **Start compression** → confirm panel (privacy, irreversibility, count and input-budget/truncation hints) → **Confirm compression**; watch the progress until it finishes; switch to the **Sessions** tab and open **View digest**, then check the title, summary, facts/decisions/files/preferences/openItems, and the input character count and AI token usage.
5. In the DSH session list/archive list, confirm the entry still exists, is correctly titled, and is readable; unarchive it and open it once to confirm only the digest message is visible (the irreversibility warning was shown in the confirm dialog).
6. On failure: check the failed item's error code in **Compress** or **Sessions** (`AUTH`/`NO_MODEL_ROUTE`/`RATE_LIMIT`/`TIMEOUT`/`CONTEXT_LIMIT`/`TRUNCATED`/`INVALID_OUTPUT`/`NETWORK`/`EMPTY_RESPONSE`), and confirm the session log is unchanged (rescanning the same session still yields a `digest` candidate or `retry`).
7. In the **Compress** tab, click **Scan preview** again: the session should show `UP_TO_DATE` without calling the model (observable in timing/logs).
8. Enable `autoCompress` in **Settings**, wait one cycle (or the 60s catch-up scan after a restart), and confirm it runs only on archived sessions that qualify and that protection rules hold; if earlier failures were recorded, confirm the automatic cycle does not start another call for `retry` candidates.
9. If no model route is configured at scan time: confirm candidates are no longer blocked and the action shows L1 lossless repack; after one run, configure the model route and rescan to confirm the same session becomes a `digest` candidate again and can be upgraded to an AI digest.
10. For a completed digest session, in **Sessions → View digest**, click **Force regenerate AI digest**: confirm the model is called again, the compression chain appends `force`, and the digest is updated; a normal rescan should return to `UP_TO_DATE`.

### Interface, language and list verification

1. Open **Settings → General → Language** and select English and 日本語 in turn; confirm the archive compression page's tabs, overview, settings groups, session filters and digest dialog text switch accordingly; switch back to 简体中文 and confirm they revert. The language selection should persist after a page refresh.
2. On the plugin detail page in **Plugins**: English, Simplified Chinese and Japanese should each show the corresponding `meta.title`, `meta.description` and `DETAIL` docs (confirm there is no fallback to README).
3. In **Sessions**, confirm: the search box filters by title/ID/project; the state/level filters and **With backup only** work; projects and buckets collapse; when a bucket has more than 10 rows, only the first 10 are shown by default and **Show all N rows** expands it; **Expand all** / **Collapse all** work; the count shows **Showing x / y sessions**.
4. While the **Compress** confirm panel is open, switch tabs and switch back, and confirm the panel and selected sessions are preserved; after starting compression the old preview and selections are cleared, and **Rescan** appears when the run completes.

### Manual auto-archive verification

1. In **Settings**, set **Auto archive** to **3 days**; keeping `autoCompress` off at first is recommended so archiving can be observed on its own.
2. Create a session for testing (do not use an important session), keep it unopened, not running, not pinned and not favorited, and let it stay idle for 3 days (or use a test session that has already been idle for ≥3 days).
3. Wait for the next automatic cycle (the catch-up scan 60 seconds after plugin start, or one pass every 1 hour thereafter) and observe the session being archived in the DSH archive list / this plugin's page; **Overview** and **Settings** should show the **Last check** time, the number of newly archived sessions, and skip reasons.
4. In **Settings**, click **Run one auto-archive pass now** and confirm one pass runs immediately and refreshes the check results; after setting **Auto archive** back to **Never auto-archive** (0), automatic cycles add no new archives (a manual immediate run returns `DISABLED` and records the check results); protection rules (running / open / pinned / favorited / cooldown sessions are not archived) can be verified at the same time.
5. If the `sessions`/`agents`/favorites services fail, confirm the pass aborts (`PROTECTION_UNTRUSTED`/`FAVORITES_UNAVAILABLE`), the page shows the abort reason, and there are no new archives.

### Backup restore verification

1. Before compression, set the backup mode to `keep` and complete one L2–L5 compression; confirm **Overview** shows backup storage and **Sessions** shows **Restore backup**.
2. Force regenerate the AI digest for that session and confirm **Restore backup** is still shown and the backup file was not overwritten by a new backup (the earliest file is still kept in the backup directory).
3. Click **Restore backup** and confirm; confirm the session log plaintext is restored to the original content, the compression record is cleared, and the backup file is still kept.
4. Call restore for a session with `backupMode="none"` or no backup and confirm it returns `NO_BACKUP`; call restore for a live session and confirm it returns `LIVE` and writes no files.

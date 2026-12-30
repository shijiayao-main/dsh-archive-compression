# Archive compression

![Overview](screenshots/overview.png)

Compress archived DeepSeek Harness sessions by project and time bucket: lossless repacking for recent archives, AI digests for older ones, plus optional automatic archiving. It never deletes sessions and never merges different projects.

## Before you start

- **Irreversible**: L2–L5 replace original messages with an AI digest. The default backup mode is `none`; set `keep` before first use to retain the earliest backup. With `none`, compressed text cannot be restored.
- **What leaves DSH**: L2–L5 send extracted single-session content to the model route configured in DSH. L1 does not call a model. The plugin does not read or store keys.
- After installing or updating, fully quit and reopen DSH Desktop; a page reload can keep old client modules.

## Use it

1. Open **Settings → Archive compression** (or the sidebar entry).
2. **Compress**: Scan preview → select candidates → Start compression → Confirm compression. Nothing runs before you confirm.
3. **Overview** shows archive storage, savings and current status. **Sessions** lists project → bucket → session with search/filter, digests and backup restore. **Settings** holds auto archive, compression switches and backup mode.
4. **View digest** shows the summary, key points, decisions, files, preferences, open items, input extraction and AI usage. When a backup exists, restore the original log from the session row or the digest.
5. Optional: enable automatic archiving after 3/5/7/15/30 idle days and/or automatic compression. Automatic compression sends extracted content to the model route and is off by default.

## Languages

The settings page and plugin metadata support 简体中文, English and 日本語. Change the language in **Settings → General → Language**. Other DSH languages show the plugin in English.

## Good to know

- Only archived, inactive sessions are rewritten; unarchived, running or open sessions are skipped.
- L1 is lossless repack (1–7 days); L2–L5 are AI digests from 7 days on, bucketed weekly/monthly/quarterly/yearly.
- If no model route is available, older sessions fall back to L1 lossless repack instead of blocking; rescan later to upgrade.
- v1 skips subagent/branch sessions, cannot cancel a running job, and has no cloud sync. Windows and Node 22 are untested.
- Detailed docs, limitations and verification steps: see the repository README and `docs/` (English and 简体中文).

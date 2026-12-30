# dsh-archive-compression

[English](README.md) | [简体中文](README.zh-CN.md) | [日本語](README.ja.md)

**Compress archived DeepSeek Harness (DSH) sessions by project and time bucket.** L1 lossless repacking for 1–7 days, L2–L5 AI digests from 7 days on, and optional auto-archiving after 3/5/7/15/30 idle days. It never deletes sessions, never merges projects, and only touches archived inactive sessions.

![Archive compression overview](docs/screenshots/overview.png)

> **Irreversible & privacy.** L2–L5 replace the original messages of an archived session with an AI digest. The default `backupMode="none"` keeps no copy, so compressed text cannot be restored; set `keep` before first use to retain the earliest backup in the content chain and restore it from the page. L2–L5 send extracted single-session content to the model route configured in DSH; L1 does not call a model. Details: [privacy](docs/en/privacy.md) · [recovery](docs/en/recovery.md).

## What it does

- **L1 lossless repack (1–7 days):** plaintext JSONL stays byte-identical; only the zstd framing is rearranged into a header frame plus an event frame, reducing disk usage.
- **L2–L5 AI digests (7 days and older, weekly/monthly/quarterly/yearly buckets):** replace messages with a structured digest (title, summary, key points, decisions, files, preferences, open items); older sessions get shorter output.
- **Auto archive (off by default):** moves idle sessions out of the active list through DSH's official archive capability after 3/5/7/15/30 days, optionally chained to auto compression.
- **Visible results:** the page shows archive storage, pre-compression size, savings split into lossless repack and AI digests, and backup storage; you can view digests, regenerate them, and restore backups.

What it does not do: delete sessions; bypass DSH archiving; merge buckets across projects; process subagent/branch sessions (v1); cancel a running job; sync to a cloud.

## Install and enable

- **Plugin market or GitHub source:** in DSH Desktop, open **Plugins → Plugin Market** and search for Archive compression (归档压缩 / 歸檔壓縮 / アーカイブ圧縮); or run `dsh plugin add github:shijiayao-main/dsh-archive-compression`. Add `--profile <name>` if your profile differs from the one DSH Desktop uses.
- **Local `.tgz`:** install the built package from the Plugins page, or via `plugin_manager`. Build with `pnpm install --store-dir ./pnpm-store && pnpm build && pnpm pack`.
- After installing or updating, **fully quit and reopen DSH Desktop**. A page reload can keep old client modules; the version next to the page title shows which build is running.
- Open **Settings → Archive compression**, or click the archive-compression entry in the sidebar.

Requirements: DSH `0.4.0-rc.1` baseline (`engines.dsh: ">=0.4.0-rc.1 <0.5.0-0"`), Node.js `^22.19.0 || >=24.0.0` (Node 24.21.0 tested; Node 22 zstd untested), Apache-2.0, plugin version 0.3.0. Setup details: [install](docs/en/install.md).

## Quick start

1. Open **Settings → Archive compression → Settings** and set **Backup mode** to **Keep backup (keep)** (recommended for first use).
2. Open **Compress → Scan preview**, select the candidates you want, then **Start compression → Confirm compression**. Nothing runs before you confirm.
3. **Overview** shows storage and savings; **Sessions** lists project → bucket → session, with search/filter, digests and backup restore; **Settings** holds auto archive, compression switches and backup mode.
4. Optional: enable **Auto archive** (3/5/7/15/30 idle days) and **Automatically compress archived sessions**. Auto compression sends extracted content to the model route and is off by default.

## How compression works

| Age since last activity | Level | Action | Calls a model |
|---|---|---|---|
| < 1 day | L0 | Skip (too recent) | No |
| 1 day – < 7 days | L1 | Lossless repack | No |
| 7 – < 30 days | L2 | Weekly AI digest (light) | Yes |
| 30 – < 90 days | L3 | Monthly AI digest (medium) | Yes |
| 90 – < 365 days | L4 | Quarterly AI digest (heavy) | Yes |
| ≥ 365 days | L5 | Yearly AI digest (minimal) | Yes |

- Each processing unit contains one session. Buckets never merge different projects. Compression is idempotent: rescanning a processed session reports `UP_TO_DATE` with no model call or write.
- If no model route is available, L2–L5 candidates fall back to L1 lossless repack instead of blocking; rescan later to upgrade them to digests.
- Only archived inactive sessions are rewritten. A new scan re-validates the plan; changed buckets or content require a fresh confirmation.
- AI input is structured evidence selected within a 40,000-character budget, not the raw log; the digest dialog reports extracted/sent characters, truncation and token usage. Failures record an error and never leave a half-written session log.

## Languages

- The plugin page, plugin metadata and this landing README support **English, 简体中文 and 日本語**. The detailed reference docs are available in English and Simplified Chinese.
- The interface follows **Settings → General → Language** in DSH. English, Simplified Chinese and Japanese are built in or supplied by DSH language packs; other DSH languages show the plugin in English.

## Screenshots

Real built client with synthetic sample data (no real conversations): [overview](docs/screenshots/overview.png) · [compression confirm](docs/screenshots/confirm.png) · [sessions](docs/screenshots/sessions.png) · [settings](docs/screenshots/settings.png) · [digest](docs/screenshots/digest.png). `screenshots.json` lists them for the plugin market.

## Known limitations

| Area | Current status | Impact |
|---|---|---|
| Irreversible | L2–L5 replace the original text; default `backupMode="none"` keeps no backup | Set `keep` before first use or back up yourself |
| New UI in real DSH Desktop | 0.3.0 has not been re-verified after installing and restarting inside the real DSH Desktop page | Verified with automated tests and headless Chrome + module-loader stub |
| Real AI call | Single-session read-only comparison completed on 0.2.0; full 0.3.0 Host chain not re-run | Digest quality is not a recall guarantee for every session |
| Auto archive | Synthetic sessions + fake timer/registry only | Real idle/protection behaviour needs manual verification |
| Windows / Node 22 | Untested | zstd self-check disables the feature; atomic rename/chmod may differ |
| Prompt injection | Digest output is model-generated | Do not treat a digest as the user's original instructions |

See [known limitations and unverified items](docs/en/limits.md) for the full list, including private-API dependencies, symlink/TOCTOU, decompression limits and state recovery gaps.

## Documentation

| Topic | English | 简体中文 |
|---|---|---|
| Install and enable | [install](docs/en/install.md) | [安装与启用](docs/zh-CN/install.md) |
| Usage, page and entries | [usage](docs/en/usage.md) | [使用指南](docs/zh-CN/usage.md) |
| Compression rules and stability | [compression](docs/en/compression.md) | [压缩规则与稳定性](docs/zh-CN/compression.md) |
| Auto archive | [auto-archive](docs/en/auto-archive.md) | [自动归档](docs/zh-CN/auto-archive.md) |
| AI digest | [ai-digest](docs/en/ai-digest.md) | [AI 摘要](docs/zh-CN/ai-digest.md) |
| Privacy and data flow | [privacy](docs/en/privacy.md) | [隐私与数据流](docs/zh-CN/privacy.md) |
| Safe writes and recovery | [recovery](docs/en/recovery.md) | [安全写入与恢复](docs/zh-CN/recovery.md) |
| Architecture, API and config | [reference](docs/en/reference.md) | [架构与接口](docs/zh-CN/reference.md) |
| Known limitations | [limits](docs/en/limits.md) | [已知限制与未验证项](docs/zh-CN/limits.md) |
| In-DSH verification | [verification](docs/en/verification.md) | [DSH 内验证步骤](docs/zh-CN/verification.md) |
| Development and release | [development](docs/en/development.md) | [开发、测试与发布](docs/zh-CN/development.md) |
| Real AI call comparison | [appendix A](docs/en/appendix-a.md) | [附录 A](docs/zh-CN/appendix-a.md) |

## Development, license and credits

```bash
pnpm install --store-dir ./pnpm-store
pnpm build          # typecheck + build + check-package
pnpm test           # build + node --import tsx --test test/*.test.mjs
pnpm pack:check     # pnpm pack --dry-run
```

- Tests: `pnpm test` currently passes **262/262** (20 test files; plus compile-time assertions in `test/types/contracts.ts`). See [development](docs/en/development.md) for corpus and isolation details.
- `lib/` is committed build output; after changing `src/`, run `pnpm build`.
- License: Apache-2.0 ([LICENSE](LICENSE), [NOTICE](NOTICE)). Design and API references are credited in [development](docs/en/development.md#credits) and `NOTICE`; no source code was copied.

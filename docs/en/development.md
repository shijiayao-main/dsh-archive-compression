# Development, testing and release

> Docs: [README](../../README.md) · [English](development.md) · [简体中文](../zh-CN/development.md)

```bash
pnpm install --store-dir ./pnpm-store
pnpm build          # typecheck + build + check-package
pnpm test           # build + node --import tsx --test test/*.test.mjs
pnpm pack:check     # pnpm pack --dry-run
```

- **Tests**: `pnpm test` currently passes **262/262** (20 test files; plus compile-time type assertions in `test/types/contracts.ts`). With `DSH_TEST_CORPUS_ROOT` pointing to a nonexistent directory (that is, no private real corpus), it likewise passes **262/262 with 0 skipped** (the deterministic synthetic corpus is used automatically). Coverage includes three-language (zh/en/ja) dictionary key alignment and rendering, tabs and filters/collapse/bucket limits, and multilingual metadata and `meta.detail` presence.
- **Isolation**: tests use `withIsolatedDshHome` to point `DSH_HOME` at a `mkdtemp` sandbox and restore it; the real `$DSH_HOME`, profile and DSH installation directory are never written.
- **Test corpus**: real archive samples are replayed only on sandbox copies and are not released with the repository (the repository contains no test corpus); replay asserts that the corpus and the real home's writable paths were not modified. Private corpus (if present locally) must provide the S10–S12 sessionId/activityAt mappings in `<CORPUS_ROOT>/archived-activity.json`; that file is not committed, and the public repository carries only the synthetic mapping. When a clean clone lacks `.swarm/corpus`, `test/helpers/corpus.mjs` generates a deterministic v4 synthetic corpus fallback with `test/helpers/synthetic-corpus.mjs`, so the `corpus-replay` and `official-reader` tests still run instead of being skipped. The fallback can also be verified with `DSH_TEST_CORPUS_ROOT=/tmp/empty pnpm test`.
- **Build constraints**: build code does not import `@deepseek-ai/dsh-client-*`; at runtime the client bundle only requires `react`/`react/jsx-runtime`/`react-dom` (built into the host module table); `lib/` is committed build output, so run `pnpm build` again after changing `src/`.
- **Package check**: `node scripts/check-package.mjs` currently outputs `check-package: OK（46 项检查）` (46 checks).
- **Typecheck**: `pnpm typecheck` (includes the compile-time assertions in `test/types/contracts.ts`).
- **Packed contents**: `pnpm pack --dry-run` includes the `files` allowlist (`lib/`, `locale/`, `icon.svg`, `cordis.patch.yml`, `README.md`, `LICENSE`, `NOTICE`, `docs/`) and `package.json`; npm/pnpm also automatically include `README.zh-CN.md` and `README.ja.md`. It excludes `src/`, `test/`, `scripts/`, `screenshots.json`, dependencies, build caches and intermediate artifacts. `docs/` ships with the package so that the DSH plugin detail page can read the per-language `DETAIL*.md` files and screenshots.

## Credits

| Reference | License | What was borrowed (no code copied; design/API usage reference only) |
|---|---|---|
| `dsh-archive-manager` (`@michengai/dsh-archive-manager` 1.12.2) | Apache-2.0 | Build pipeline precedent, settings/route/hidden-field patterns, frame-rewriting precedent, protection list and 24h cooldown precedent, test harness pattern |
| `commit-fusion` skill | No declared license (idea reference only; no code or text copied) | Time-decay bucketing day/week/month/quarter/year and the bucket-start idea |
| DeepSeek Harness documentation and source (`@deepseek-ai/dsh` 0.4.0-rc.1) | MIT | Service contracts, format rules, slots/routes/LLM API documentation |
| `dsh-context` 0.101.1 | Apache-2.0 | Research reference only (no LLM calls; no code copied) |
| `billion-context` 0.1.219 | MIT | Research reference only (context window metadata / SSE interception approach; no code copied) |
| `dsh-better-sidebar` 0.37.0 | MIT | Research reference only (`resolveModelInfo` minimum effort usage; no code copied) |
| `dshmarket` 1.89.1 | MIT | Research reference only (`currentSelection` + `stream` failure handling template; no code copied) |

No source code or text from the referenced projects was copied; they served only as design and API usage references. See `NOTICE` for details.

## License

This project is licensed under the **Apache License 2.0**: see `LICENSE` for the full text and `NOTICE` (copyright and reference notices). The `license` field in `package.json` is `"Apache-2.0"`.

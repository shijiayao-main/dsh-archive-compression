# Privacy and data flow

> Docs: [README](../../README.md) · [English](privacy.md) · [简体中文](../zh-CN/privacy.md)

This section explains the data flow involved in L2–L5 AI digests; L1 lossless repacking does not call a model and sends no content.

- **Content categories sent**: for L2–L5 digests, the plugin sends structured-extracted content of **a single session**: user message text (≤4,000 characters per message); intermediate assistant messages (≤2,000) and the final reply of each turn (≤4,000); tool evidence summarized by tool type (bash description/command and key result lines; read path, line number/language and a snippet of ≤180 characters; write/edit path, length and diff count; skill name; unknown tool name, truncated arguments and result summary). `tool/result` is not sent as its raw full text; candidates beyond the 40,000-character budget are not sent. No content from other sessions/other projects, no plugin state, and no credentials are sent; no metadata beyond the session header is sent (the minimal metadata entering the prompt contains only the project title, session title, archive time and current level). Token usage is only used for local recording and display and is not sent to the model.
- **Destination**: only the default model route `provider/model` configured by the user in DSH (`agentDefaultModel.currentSelection()`, through the official `llm` service adapter); no data is sent to other third parties, other network endpoints or telemetry services; the plugin makes no network connections of its own.
- **Keys**: the plugin does not read, store or log API keys/tokens; credentials are resolved entirely by the DSH model adapter.
- **Local writes**: digest logs are written only locally to `<DSH_HOME>/sessions/...`; backups (if enabled) only locally to `<DSH_HOME>/archive-compression/backups/`; plugin state only to `<DSH_HOME>/storages/archive_compression_v1.json`.
- **How to disable**:
  - When `compressionEnabled=false`, no model call is made: scan returns `disabled`, a manual run is rejected (409 `DISABLED`), and the auto cycle performs no compression.
  - `autoCompress=false` (default) only disables the **automatic** compression cycle; a **manual run** through **Scan preview → confirm → Start compression** still sends extracted content (ConfirmPanel has a privacy notice).
- The fixed hint text next to the auto-compress switch is: `When enabled, automatic compression sends extracted session content to the model route configured in DSH.`

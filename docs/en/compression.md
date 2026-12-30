# Compression rules and stability

> Docs: [README](../../README.md) · [English](compression.md) · [简体中文](../zh-CN/compression.md)

### Bucketing and levels

Age is computed as `now - activityAt`, where `activityAt` is the session's last activity time `max(createdAt, lastPromptAt)`; thresholds use **fixed milliseconds** `DAY_MS = 86_400_000`; `bucketKey` is truncated from `activityAt` in the **local timezone**, and boundaries enter the next level at `>=`.

| Age `now - activityAt` | Granularity | `bucketKey` | Level | Action | AI | Output budget (`maxTokens`) |
|---|---|---|---|---|---|---|
| < 1 day | none | `null` | 0 | Skip (`TOO_RECENT`) | No | — |
| 1 day – < 7 days | day | `YYYY-MM-DD` | 1 | L1 lossless repack (`lossless`) | No | — |
| 7 days – < 30 days | ISO week | `YYYY-Www` | 2 | L2 light digest (`digest`) | Yes | 8192 |
| 30 days – < 90 days | month | `YYYY-MM` | 3 | L3 medium digest (`digest`) | Yes | 6144 |
| 90 days – < 365 days | quarter | `YYYY-Qn` | 4 | L4 heavy digest (`digest`) | Yes | 4096 |
| ≥ 365 days | year | `YYYY` | 5 | L5 minimal digest (`digest`) | Yes | 3072 |

- **The higher the level, the lower the output budget**: L2 8192, L3 6144, L4 4096, L5 3072 tokens; digest length and list item limits tighten at each level (L2: summary ≤ 2000 code points, lists 10/5/8/5/5; L3: ≤ 1200, 6/4/6/4/4; L4: ≤ 600, 4/2/3/2/2; L5: ≤ 300, 2/1/2/1/2; the list order is facts/decisions/files/preferences/openItems).
- **`bucketKey` does not change within the same level**: time advancing only triggers rebucketing when crossing the 7/30/90/365-day thresholds; there is no automatic weekly recompression.
- **Local timezone and rebucketing**: day/week/month/quarter/year are truncated in the runtime's local timezone (IANA); ISO weeks use the Thursday rule. **Timezone changes** can make the same `activityAt` fall into a different bucket, allowing one rebucket (disclosed).
- **No-model fallback**: when level ≥2 but the model route is unavailable (not configured / service missing / route cannot resolve), the candidate action falls back to L1 (`action:"lossless"`, `fallback:"NO_MODEL"`), while the level and bucket stay based on age; after success the record has `mode:"lossless"` with `fallback`. After the model is available, rescanning makes the record a candidate again and upgrades it to `digest`.
- **L1 lossless repack**: plaintext JSONL stays byte-identical (`sha256` unchanged); only the zstd frames are rearranged into two frames ("header single-line frame + event frame"); no events are added and no `session/title` is added.
- **L2–L5 digest log**: 3 events—`user/message` (`source.kind:"user"`, time = `activityAt`, body prefix `【归档压缩摘要】`), `session/title`, `plugin:archive-compression/digest` (a plugin record with `ignorable:true`).

### Stability contract

- **Freshness key**: `(currentHash, project key, bucket key, level)`, requiring that neither the record nor the last attempt is in a failed state. `currentHash` is the plaintext sha256 of the current log; `originalHash` is only a statistics baseline and does not participate in the check.
- **Second run: zero AI / zero writes**: repeating "scan → run" on the same input leaves processed sessions as `UP_TO_DATE`; no model call, no session log write, no record write (only job bookmark writes are allowed). An explicit run on an `UP_TO_DATE` session only returns `skipped/UP_TO_DATE`.
- **Fallback idempotency and upgrade**: a `fallback:"NO_MODEL"` + `mode:"lossless"` record produced without a model is treated as `UP_TO_DATE` while the model is still unavailable (no repeated disk writes); once the model is available the same record is no longer `UP_TO_DATE`, and a rescan produces a `digest` candidate. `NO_GAIN` fallback attempts also keep the `fallback` marker.
- **Rebucket**: when crossing a threshold changes the level/bucket, if the current effective mode is digest and a previous-level digest exists, the **previous-level digest** (`canonicalDigestJson`) is used as input for digesting again; otherwise (`lossless`/`original` modes) text extracted from the current log is used as input. The compression chain `chain` appends an entry with `reason:"rebucket"`.
- **Project disappearance (orphan)**: when the workspace disappears from DSH and the content is unchanged, the project key migrates to the `cwd:` key (once), `reason:"orphan"`; `lossless` mode only updates the record without rewriting the session log; digest mode re-digests using the previous-level digest as input; `original` (failure/NO_GAIN records only) is processed according to the current plan using text extracted from the current log.
- **Content change (new_content)**: after an archived session is unarchived, continued, or externally modified and then archived again (`currentHash` changes), the current log becomes the new baseline (`originalHash = currentHash`). If this round is **NO_GAIN**, the record resets to `mode:"original"`, `level:0`, `bucketKey:null`, `digest:null`, `chain:[]`; if compression **succeeds**, `chain` resets to only this one entry (the historical chain is zeroed, and savings statistics reflect only the current baseline). `new_content` takes precedence over orphan; when both occur, the project migrates in the same round and `orphan=true` is set.
- **No-gain convergence (NO_GAIN)**: if the generated new log's byte count is `>=` the current file's, **the session log is not written**; the record is marked `state:"skipped"`, `skipReason:"NO_GAIN"`, and `lastAttempt` records this plan; the next round with the same plan is directly `UP_TO_DATE` and does not call AI again. With an existing old record: orphan keeps the effective compression fields and migrates the project; new_content resets the baseline; fallback attempts keep `fallback:"NO_MODEL"`.
- **Never merge buckets across projects**: each processing unit contains only one session; extraction and prompts include only this session's content and this project's title; `records` are isolated by `sessionId`; projects/buckets are only used for grouped display and statistics.
- **Failure retry**: AI or write failures are recorded as `failed`; the next scan produces a `retry` candidate and does not retry automatically; a failure never leaves a half-written file (see [Safe writes and recovery](recovery.md)).
- **State loss and recovery**: the primary recovery source is the plugin storageDomain state; the in-log plugin record is only best-effort available for the current format version. When state is lost, `status` does not infer compression state from logs and details show "Unprocessed"; the title reads DSH's `title` projection cache first, and when the cache is missing `status` shows "Unnamed session" (without reading logs), while `scan`/Sessions can still fall back to the log title. `scan` can still recover read-only and determine `UP_TO_DATE`. See [State and recovery limits](recovery.md) for details.
- **Differences between the status page and final validation**: `GET /status` does not read logs or recompute record hashes; it only checks consistency between the current file byte count saved in the record and the size from `persistence.stat`. A same-length content rewrite may temporarily still show as processed; `scan`/`run` recompute the plaintext hash and detect `new_content`/plan changes. Full log opening and validation happen only in `scan`, `run` and Sessions.

### Skip reasons

| reason | English label (UI displays the current language) |
|---|---|
| `LIVE` | Session is running or open |
| `MISSING_LOG` | Archive record exists but the log is missing |
| `FORMAT_UNSUPPORTED` | Unsupported storage format (only v4 zstd JSONL) |
| `VERSION_UNSUPPORTED` | Session format version is not v4 |
| `SEEDED` | Fork-seeded session (lineage protected) |
| `ORIGIN_UNSUPPORTED` | Non-main session such as a subagent or branch (skipped in v1) |
| `DELEGATION_UNSUPPORTED` | Subagent/delegated session |
| `RECOVERY_REQUIRED` | Previous rewrite needs recovery; blocked |
| `NO_METADATA` | No trustworthy last activity time |
| `BLANK` | Empty session |
| `NO_PROJECT` | Project cannot be determined |
| `EMPTY_CONTENT` | No compressible content |
| `TOO_RECENT` | Archived less than 1 day ago (L0) |
| `UP_TO_DATE` | Already at the latest compression level |
| `NO_GAIN` | Compression would not make it smaller; skipped |
| `NO_MODEL` | No model route configured (candidates automatically fall back to L1 instead of blocking) |

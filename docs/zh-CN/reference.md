# 架构与接口

> 文档：[README 中文](../../README.zh-CN.md) · [English](../en/reference.md) · [简体中文](reference.md)

### 模块与目录布局

| 位置 | 内容 |
|---|---|
| `src/`（19 个文件） | Host 16 个模块（`index`、`contracts`、`policy`、`state`、`scanner`、`digest`、`session-evidence`、`evidence`、`text`、`usage`、`llm`、`compressor`、`projection`、`session-log`、`auto-archive`、`routes`）+ Client 3 个文件（`client.tsx`、`client-logic.ts`、`client-i18n.ts`） |
| `lib/`（17 个文件，已提交） | 构建产物：Host 16 个 `.js` + `client.js` |
| `locale/`（3） | `zh.json`、`en.json`、`ja.json`：插件元数据（`meta.title`/`description`/`detail`），三语 key 集合一致；`detail` 指向 `docs/DETAIL*.md` |
| `scripts/`（2） | `build.mjs`（esbuild 构建并原子发布 `lib/`）、`check-package.mjs`（46 项包检查） |
| `test/`（28 个受跟踪文件） | 20 个 `*.test.mjs` + `test/types/contracts.ts` + 7 个 helper（含 `synthetic-corpus.mjs`） |
| 根目录 | `package.json`、`cordis.patch.yml`、`tsconfig.json`、`pnpm-workspace.yaml`、`pnpm-lock.yaml`、`icon.svg`、`README.md`（及 `README.zh-CN.md`、`README.ja.md`）、`LICENSE`、`NOTICE`；`screenshots.json` 供插件市场展示；`docs/`（`DETAIL*.md`、`en/`、`zh-CN/` 详细文档与 `screenshots/`）随包分发以支持插件详情页（`meta.detail`） |

- **Host**：`src/index.ts` 导出命名导出 `Config`（4 个 volatile 字段）、`inject = ["storageDomain", "connection"]` 与 async `apply`。入口**不能导出 `default`**：DSH 的 Cordis 加载器 `unwrapExports` 会在存在 `default` 时只使用 `default`，丢弃 `inject`/`Config`/`name`，导致实际运行时注入缺失（`cannot get property "connection" without inject`）并让启动失败。`apply` 先 `await storageDomain.open(...)`，成功后注册 6 条路由、事件监听与定时器；open 失败会记录 `STATE_DOMAIN_OPEN_FAILED`，路由仍注册但所有 API 返回 500（fail-closed）。
- **Client**：`src/client.tsx` 注册 `settings.section`（id `archive-compression`，order 60）与 `settings.section.icon`，并注册全局入口 `sidebar.panellist`（id `archive-compression`，order 5）和对应主面板 `main`（key `archive-compression`）；两个入口复用同一个 `ArchiveCompressionPage`。组件通过 `configForms.get("archive-compression")` 读写设置。页面主体分为四个标签页（概览 / 压缩 / 会话明细 / 设置），设置页为分组卡片，会话明细支持搜索、筛选、折叠与每桶 10 条上限。`src/client-logic.ts` 承载纯逻辑、`createFetchJson` 与页面控制器（加载、扫描、确认、轮询、设置、摘要、错误态）；`src/client-i18n.ts` 承载 zh / en / ja 三份文案字典（228 个 key，key 集合由 typecheck 强制一致）、`tr()` 与 `formatAiUsage()`。`apply` 注册 `archiveCompression` 三语字典。Client 包运行时只 require `react`/`react/jsx-runtime`/`react-dom`，不 import 任何 `@deepseek-ai/dsh-client-*` 运行时模块。
- **共享契约**：`src/contracts.ts` 是 DTO、API 路径、错误码、常量与字面量的唯一来源（含 `@deepseek-ai/dsh-llm/types` 的类型增强）。
- **抽取/预算分层**：`text.ts` 只做纯文本；`session-evidence.ts` 懂 DSH 事件与工具参数形状；`evidence.ts` 只做候选优先级与字符预算选择；`digest.ts` 只保留分块、提示词与输出解析，并 re-export 旧抽取 API 以兼容旧调用；`usage.ts` 只做 token 用量归一化、聚合与持久化校验。`scripts/build.mjs` 自动发现 Host 入口（排除 `client*`），避免新增模块漏登记。

### 存储域与备份

- **state**：`storageDomain` 的 global 单文档，域 `archive_compression_v1`（version 1），落盘于 `<DSH_HOME>/storages/archive_compression_v1.json`。文档包含 `records`（按 `sessionId`）、`cooldowns`、`job`、`pendingRewrite`、`pendingRestore`、`lastSweepAt`、`lastAutoArchiveAt`、`lastSweepSummary`（最近一轮自动归档的归档数/跳过数/跳过原因计数/中止原因/来源，可空）。所有 record 与摘要共用一个 JSON 文档：会话数很多（千级）时文件可能达到数 MB、写放大明显（v1 接受，见 [已知限制与未验证项](limits.md)）。
- **备份**（仅 `backupMode="keep"`）：`<DSH_HOME>/archive-compression/backups/<sessionId>/<epochMs>-<uuid8>.jsonl.zstd`；目录 `0700`、文件 `0600`。记录中保存 `backupPath`、`backupFileBytes` 与 `backupPlainHash`；同一内容链的后续 rebucket/强制重摘要沿用最早备份，不覆盖；恢复成功后备份保留。
- **会话日志**：`<DSH_HOME>/sessions/<project>/<sessionId>/session.v4.jsonl.zstd`（由 DSH 拥有；插件只重写其中已归档的 v4 日志）。

### API 路由

所有路由仅 **owner** 主体可达（其它主体 403）；响应带 `content-type: application/json; charset=utf-8` 与 `cache-control: no-store`；错误体统一为 `{"ok":false,"error":{"code":"<literal>","message":"<string>"}}`。

| # | Method | Path | 成功 | 错误码（HTTP） |
|---|---|---|---|---|
| R1 | GET | `/api/archive-compression/status` | 200 `StatusResponse` | 500 `INTERNAL` |
| R2 | POST | `/api/archive-compression/scan` | 200 `ScanResponse` | 400 `BAD_REQUEST`；500 `INTERNAL` |
| R3 | POST | `/api/archive-compression/run` | 202 `RunResponse` | 400 `BAD_REQUEST` / `CONFIRM_REQUIRED` / `INVALID_SESSION_IDS` / `PLAN_REQUIRED`；409 `DISABLED` / `JOB_RUNNING` / `PLAN_CHANGED`；500 `INTERNAL` |
| R4 | GET | `/api/archive-compression/session?id=<sessionId>` | 200 `SessionResponse` | 400 `BAD_REQUEST`；404 `NOT_FOUND`；500 `INTERNAL` |
| R5 | POST | `/api/archive-compression/sweep` | 200 `{ ok: true, result: SweepResult }` | 400 `BAD_REQUEST` / `CONFIRM_REQUIRED`；409 `JOB_RUNNING`；500 `INTERNAL` |
| R6 | POST | `/api/archive-compression/restore` | 200 `{ ok: true, result: RestoreResult }` | 400 `BAD_REQUEST` / `CONFIRM_REQUIRED` / `INVALID_SESSION_IDS`；409 `NO_BACKUP` / `LIVE` / `LOCKED` / `RECOVERY_REQUIRED` / `RESTORE_FAILED`；500 `RESTORE_FAILED` |

- **R3 请求校验**：`{ confirm: true, sessionIds: string[], plan?: RunPlanEntry[], force?: boolean }`。`sessionIds` 为 1–`MAX_BATCH`（200）项非空字符串，重复项按首次出现去重；每个 id 必须匹配 `^(?!\.{1,2}$)[A-Za-z0-9._:-]+$` 且长度 ≤ 200；不满足 → 400 `INVALID_SESSION_IDS`（在任何持久化调用之前拒绝）。`confirm !== true` → 400 `CONFIRM_REQUIRED`。
  - 设置页会携带扫描计划 `plan`（每项 `{sessionId, bucketKey, level, action}`，必须与 `sessionIds` 一一对应）。服务端在 `startedAt` 重新扫描并逐项比对，不一致 → 409 `PLAN_CHANGED`；`plan` 格式不合法 → 400 `PLAN_REQUIRED`。为兼容旧客户端，省略 `plan` 且未 `force` 时仍会执行，但以固定 `startedAt` 建 job，避免确认到执行之间跨阈值。
  - `force: true` 跳过 `UP_TO_DATE` 重新生成 AI 摘要（`reason:"force"`）；`force` 时不校验 `plan`。
  - `compressionEnabled=false` 或运行时不支持 zstd → 409 `DISABLED`；已有活动 job → 409 `JOB_RUNNING`（不改动活动 job）。
- **R5 请求校验**：`{ confirm: true }`，立即执行一轮自动归档（`source:"manual"`），结果与 `lastSweepSummary` 持久化；`autoArchiveDays=0` 时返回 `aborted:"DISABLED"`（手动调用仍写检查结果）。已有活动 job → 409 `JOB_RUNNING`。
- **R6 请求校验**：`{ confirm: true, sessionId }`，从该会话备份恢复原始日志；无备份 → `NO_BACKUP`，live → `LIVE`，有任务运行/锁冲突 → `LOCKED`，存在未完成 `pendingRewrite`/`pendingRestore` → `RECOVERY_REQUIRED`，其余恢复失败（校验/换名/回滚失败）→ `RESTORE_FAILED`。恢复成功后删除该会话的压缩记录，备份文件保留。
- **500 通用文案**：状态存储不可用时返回 `状态存储不可用`；其它内部错误统一返回 `内部错误`；详细错误只写本地 logger。
- **状态不可用**：`storageDomain.open` 失败时所有 API 均返回 500，且不启动定时器或监听。

### Config 默认值

| 字段 | 类型 / 枚举 | 默认值 |
|---|---|---|
| `autoArchiveDays` | `0 \| 3 \| 5 \| 7 \| 15 \| 30` | `0`（永久不自动归档） |
| `compressionEnabled` | boolean | `true` |
| `autoCompress` | boolean | `false` |
| `backupMode` | `"none" \| "keep"` | `"none"` |

字段均为 volatile，由 DSH 设置表单持久化；Host 侧用 `schemastery` 校验并拒绝非法写入，Client 侧非法值回落默认值并显示「配置值无效，已按默认值显示」。

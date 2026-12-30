# 自动归档

> 文档：[README 中文](../../README.zh-CN.md) · [English](../en/auto-archive.md) · [简体中文](auto-archive.md)

- **设置项**：`autoArchiveDays` ∈ `{0, 3, 5, 7, 15, 30}`，默认 **0（永久不自动归档）**。UI 的 6 个选项：永久不自动归档、3 天、5 天、7 天、15 天、30 天。`0` 只禁用自动归档 sweep；`autoCompress` 是独立开关。
- **触发时机**：插件启动 60 秒后执行一次补扫，之后每 1 小时执行一轮（`STARTUP_DELAY_MS=60_000`、`SWEEP_INTERVAL_MS=3_600_000`）；每轮最多归档 50 个会话（`MAX_ARCHIVE_PER_SWEEP=50`）。若触发时已有手动扫描在进行，本轮自动周期整轮跳过，不与扫描/状态加载叠加。
- **闲置判定**：`activityAt = max(createdAt, lastPromptAt)`；`activityAt <= now - autoArchiveDays * 86_400_000` 才归档（边界命中）。
- **保护清单（按固定顺序判定，命中即跳过）**：
  1. 已归档（`ARCHIVED`）；
  2. 置顶（`PINNED`）；
  3. 收藏（`FAVORITE`）；
  4. 运行中或已打开（`OPEN`，由 DSH 的 `sessions`/`agents` 服务判断）；
  5. 冷却期（`COOLDOWN`，取消归档后 24 小时内）；
  6. 无归属项目（`NO_OWNER`）或归属多个项目（`MULTIPLE_OWNERS`）；
  7. 格式为 `migration-required`（`FORMAT`）；
  8. seeded fork（`SEEDED`）；
  9. `origin` 非空且非 `rewind`（`ORIGIN`）；
  10. 委派/子代理会话（`DELEGATION`）；
  11. 自动化或 IM 会话（`AUTOMATION_OR_IM`，如 `dsh-automation-session-*`、`dsh-im-session-*`、`im:*`）；
  12. 缺少可信元数据（`NO_METADATA`）或空会话（`BLANK`）；
  13. 未达到所选天数（`RECENT`）。
- **失败与可信性（fail-closed）**：
  - `sessions`/`agents` 服务都缺失或 `get` 非函数，或 OPEN 判定中任一 `.get(id)` 抛错 → 本轮中止（`PROTECTION_UNTRUSTED`），不归档任何会话；
  - `workspaceRegistry.favoriteSessionsReadOnly` 不存在时视为无收藏；存在但返回值不是 `{ favoriteSessionIds: string[] }`（含非字符串元素）或抛错 → 本轮中止（`FAVORITES_UNAVAILABLE`），零归档调用；
  - `archiveSession` 抛 `WorkspaceActiveSessionError` 或 `WorkspaceUnknownSessionError` → 跳过该会话并继续；其它错误 → 中止本轮，下轮重试。
- **归档方式**：调用 DSH 官方 `archiveSession(id)`（不带 options）；**不调用 `stopActivity`**，**不删除任何会话**，不调用 `archiveAllSessions`，不绕过 DSH 归档状态。
- **冷却**：仅在取消归档事件（`workspace/session-unarchiving`）发生后写入 24 小时冷却；自动归档本身不设置冷却。
- **与压缩衔接**：每轮 sweep 之后，若 `compressionEnabled=true` 且 `autoCompress=true` 且没有运行中的 job，则执行一次压缩扫描，取无阻塞候选（按 `sessionId` 升序，最多 25 个，`MAX_AUTO_BATCH=25`；手动批处理上限为 `MAX_BATCH=200`）创建 `trigger: "auto"` 的 job。自动选择会排除 `reason === "retry"` 的失败项，避免失败后每轮重复计费。
- **检查结果与手动触发**：每轮 sweep 结束（包括因 `PROTECTION_UNTRUSTED`/`FAVORITES_UNAVAILABLE` 中止）都会持久化 `lastSweepSummary`（时间、归档数、跳过数、跳过原因计数、中止原因与 `source: "auto" | "manual"`）与 `lastSweepAt`。设置页显示最近检查结果与跳过原因，并提供「立即执行一轮自动归档」（`POST /api/archive-compression/sweep`）。`autoArchiveDays=0` 时自动 sweep 直接返回 `aborted:"DISABLED"` 且不写 state；手动立即执行同样受该设置约束（返回 `aborted:"DISABLED"`，但仍会写入检查结果）。

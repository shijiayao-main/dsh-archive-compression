# 安全写入与恢复

> 文档：[README 中文](../../README.zh-CN.md) · [English](../en/recovery.md) · [简体中文](recovery.md)

- **写锁**：改写前调用 `sessionPersistence.reserveDeletion(sessionId)` 取跨进程写锁（不调用 `delete()`）；锁冲突 → 跳过（`LOCKED`）；`finally` 释放。锁内再次校验归档状态、live、`pendingRewrite` 与 `unarchiving` 标记。
- **原子替换**：生成目标到 `session.v4.jsonl.zstd.stage-<uuid>`（`wx`）→ 可选备份 → 持久化 `pendingRewrite` → **先把目标移开**为 `.orig-<epochMs>`，再把 stage 更名为目标（不使用覆盖式 rename）→ 写后校验 → 清理 `.orig` → 提交 record。失败路径清理 stage/备份并回滚。
- **写后校验**：优先用 `ctx.get("sessionData")?.open(id, {mode:"read"})`，否则回退 `sessionPersistence.open(id, "read")`；断言 header id/version、事件结构、摘要/标题、`plugin:` 记录可读与明文哈希。校验失败 → 把目标移为 `.corrupt-<epochMs>`、把 `.orig` 换回、删除 corrupt、清理 stage/备份、record 置 `failed`（`VALIDATION_FAILED`）；回滚失败则保留 `pendingRewrite` 并阻断该会话（`RECOVERY_REQUIRED`）。
- **官方读取器校验**：测试用 `@deepseek-ai/dsh-session-persistence-jsonl@0.4.0-rc.1` + format catalog 对 L1 与摘要日志严格校验（当前格式版本）；真实宿主内的打开/恢复/列表/渲染未实测（见 [已知限制与未验证项](limits.md)）。
- **投影缓存失效/重建**：改写后若 `sessionProjectionCache.requireTable` 可用，调用 `requireTable().delete(id)`（私有 API）；失败只记 warning，随后优先 `cache.write(...)` 重建，再失败也只记 warning。缓存能力缺失时降级为短暂陈旧，revision 变化会自愈。
- **备份权限**：`backupMode="keep"` 时备份根目录与 `<sessionId>` 目录 `0700`（已存在的宽权限目录也会显式 chmod 收紧）、备份文件 `0600`（`open("wx", 0o600)`），不依赖 umask；Windows 的 chmod 语义可能不同（未实测）。
- **AI 失败不触碰日志**：模型调用失败只会写插件 state 的 record（`state:"failed"`）与 job item，不会 stage/rename 会话日志；下次扫描为 `retry`。
- **live 保护三态 fail-closed**：`sessions`/`agents` 服务缺失或 `get` 不是函数，或任一 `.get(id)` 抛错 → 无法证明会话非活跃 → scan/run 返回 500（不建 job、不取锁、不调 AI、不写文件）；处理中遇到同样情况，item 记 `UNTRUSTED_LIVE_CHECK`；自动归档中止本轮（`PROTECTION_UNTRUSTED`）。**不把“抛错”当作“未打开”继续处理**。
- **运行单飞**：同一时刻只允许一个 job。`JobRunner.start` 在任何 `await` 之前同步占位；并发 `POST /run` 只有一个返回 202，其余 409 `JOB_RUNNING`，且该 409 路径不执行恢复、不改动活动 job；auto 周期与手动 run 共用互斥。崩溃恢复（`pendingRewrite` 对账、陈旧 `running` job 标记 `INTERRUPTED`）只在启动或空闲时执行。
- **崩溃恢复 A–D（`pendingRewrite`）**：
  - A：目标哈希等于 `targetPlainHash` → 先检查归档状态；仍归档 → 校验后提交记录；已取消归档或状态不可用 → 走 B 回滚原文；
  - B：`.orig` 存在且目标不可信 → 把目标移为 `.corrupt-*`、恢复 `.orig`、校验原哈希、清理临时文件；旧 record 置 `failed`（`VALIDATION_FAILED`）；
  - C：目标等于原哈希且无 `.orig` → 视为换名未发生，清理 stage/备份并清除 `pendingRewrite`；
  - D：其它/无法确认/回滚校验失败 → **不覆盖、不删除**，保留 `pendingRewrite` 并记 `RECOVERY_REQUIRED`，该会话在扫描中被阻断。
  - 恢复前的路径白名单：`targetPath` 必须位于 `<DSH_HOME>/sessions/`、其父目录 basename 等于 `sessionId`；`backupPath` 为空或位于 `<DSH_HOME>/archive-compression/backups/<sessionId>/` 且文件名匹配 `^\d+-[0-9a-f]{8}\.jsonl\.zstd$`；rollback/stage/corrupt 必须与目标同目录且带约定的 `.orig-`/`.stage-`/`.corrupt-` 前缀；任一不满足 → 分支 D（不触碰、不 unlink）。
- **取消归档（unarchiving）生命周期**：监听 `workspace/session-unarchiving` 事件，把会话加入实例级共享标记，并写入 24 小时冷却；处理中命中（复查、换名前、提交前）则中止并清理/回滚，item 记 `UNARCHIVED`。标记只对当前处理有效：**新 job/周期启动时清空**，因此「取消归档 → 重新归档 → 再次运行」可正常压缩；冷却仍为 24 小时。
- **备份恢复（`backupMode="keep"`）**：`restoreSessionFromBackup` 先从 record 的 `backupPath` 取备份，否则扫描 `<DSH_HOME>/archive-compression/backups/<sessionId>/` 取最早文件；校验备份 header/sessionId/明文哈希（记录有 `backupPlainHash` 时）后，取 `sessionPersistence.reserveDeletion` 锁并复查 live/当前 job/当前日志哈希，写 `.stage-*`、把当前目标移开、stage 换名、写后校验、刷新缓存，最后删除该会话压缩记录并保留备份。成功后原日志恢复；失败会回滚到压缩日志并返回 `RESTORE_FAILED`（回滚失败则保留 `pendingRestore`，下次启动/运行前恢复）。
- **备份不可逆与原文丢失**：压缩完成后原会话内容被摘要替换，**不能通过取消归档或普通回滚恢复原文**；`backupMode="keep"` 保存的最早备份可通过设置页「恢复备份」找回；默认 `backupMode="none"` 且用户未自行备份时，原文不可恢复。
- **DSH_HOME 解析**：`DSH_HOME` 环境变量优先；未设置时从已归档会话日志路径回退推导（`<dshHome>/sessions/...` 的上三级）。备份与占用统计在 `DSH_HOME` 未设置时同样由会话日志路径推导；测试始终使用隔离的沙盒 `DSH_HOME`。
- **版本与平台**：仅支持 v4 zstd JSONL 会话；`formatStatus` 为 `migration-required` 的会话跳过；仅在 DSH 0.4.0-rc.1 / Node 24.21.0 基线上设计并验证；Windows 未实测（不使用覆盖式 rename，失败即回滚/fail-closed；杀毒软件或句柄占用可能导致失败）；DSH 版本漂移（帧规则、私有 API）需回归（见 [已知限制与未验证项](limits.md)）。
- **所有者可见**：路由仅 owner 可达；`skipped.detail` 与 job error 可能包含本机路径或 provider 原始消息，分享日志前请脱敏。

## 状态与恢复限制

- **主恢复依据**：插件 storageDomain state（`<DSH_HOME>/storages/archive_compression_v1.json`）。日志内 `plugin:archive-compression/digest` 记录仅在当前格式版本可用（官方实践：`plugin:` 记录在格式迁移时仅 best-effort 保留）；state 丢失且该记录被迁移丢弃时，会话按 `initial` 重新摘要（无数据损坏，除重新调用 AI 与重新计费外无额外损失）。
- **L1 无 plugin record**：L1 无损重封装不写插件记录。state 丢失后重新扫描会再次做 L1 无损重封装；若字节不变则 `NO_GAIN`，不会重复写盘。
- **state 丢失时的展示限制**：`status` 不依据会话日志判断压缩状态；state 丢失后，明细在重新处理/状态重建前会显示「未处理」。标题优先从 DSH `title` 投影缓存读取，缓存缺失时 `status` 显示「未命名会话」（不读日志，避免阻塞主线程）；`scan` 与会话明细仍可读取日志标题。`scan` 仍可只读恢复（当前格式版本、plugin record 存在时）并判 `UP_TO_DATE`，且不写 state。
- **恢复时机**：pendingRewrite 的启动/运行前对账（A–D 分支）与 pendingRestore 的恢复前对账均只在插件启动或无活动 job 的空闲时刻执行；繁忙或被 409 拒绝的请求不执行恢复、不改动活动 job。
- **pendingRestore**：恢复备份的换名前/提交前失败可能留下 `pendingRestore`；下次启动/运行前 `recoverPendingRestore` 按 A（目标已是备份内容，清理 stage/rollback 并删除压缩记录）/ B（回滚到压缩日志，清除 pendingRestore）/ D（无法判定，保留现场并记 `RECOVERY_REQUIRED`）处理。存在 `pendingRestore` 时新的恢复请求返回 409 `RECOVERY_REQUIRED`。
- **恢复路径白名单**：恢复前校验 target/backup/rollback/stage/corrupt 的路径与所属 sessionId（见 [安全写入与恢复](recovery.md)）；不满足时走分支 D（不触碰、不 unlink），保留 `pendingRewrite`，该会话在扫描中为 `RECOVERY_REQUIRED`，等待人工或后续修复。
- **陈旧 `running` job（F-11）**：极端情况下 state 中残留 `job.state="running"` 会使 runner 持续判忙，直到重启；见 11 节第 14 项。
- **含冒号 sessionId（S-P2-9）**：DSH 把 `:` 编码为 `~003A` 作为物理目录名，崩溃恢复白名单按 `sessionId` 比较时判为分支 D，安全但不会自动恢复；见 11 节第 15 项。
- **手动修复**：若某会话长期处于 `RECOVERY_REQUIRED`，请在保留现场（含 `.orig-*`/`.stage-*` 文件与 `pendingRewrite` 状态）的前提下提交 issue；不要手工删除 `.orig-*`/`.stage-*` 文件，除非确认原始日志已安全备份。

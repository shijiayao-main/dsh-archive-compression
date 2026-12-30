# 压缩规则与稳定性

> 文档：[README 中文](../../README.zh-CN.md) · [English](../en/compression.md) · [简体中文](compression.md)

### 分桶与级别

年龄按 `now - activityAt` 计算，其中 `activityAt` 取会话最近活动时间 `max(createdAt, lastPromptAt)`；阈值使用**固定毫秒** `DAY_MS = 86_400_000`；`bucketKey` 由 `activityAt` 在**本地时区**截断，边界以 `>=` 进入下一级。

| 年龄 `now - activityAt` | 粒度 | `bucketKey` | 级别 | 动作 | AI | 输出预算（`maxTokens`） |
|---|---|---|---|---|---|---|
| < 1 天 | none | `null` | 0 | 跳过（`TOO_RECENT`） | 否 | — |
| 1 天 – < 7 天 | 日 | `YYYY-MM-DD` | 1 | L1 无损重封装（`lossless`） | 否 | — |
| 7 天 – < 30 天 | ISO 周 | `YYYY-Www` | 2 | L2 轻摘要（`digest`） | 是 | 8192 |
| 30 天 – < 90 天 | 月 | `YYYY-MM` | 3 | L3 中摘要（`digest`） | 是 | 6144 |
| 90 天 – < 365 天 | 季 | `YYYY-Qn` | 4 | L4 重摘要（`digest`） | 是 | 4096 |
| ≥ 365 天 | 年 | `YYYY` | 5 | L5 极简摘要（`digest`） | 是 | 3072 |

- **级别越高，输出预算越低**：L2 8192、L3 6144、L4 4096、L5 3072 tokens；摘要长度与列表条数上限逐级收紧（L2：summary ≤ 2000 码点、列表 10/5/8/5/5；L3：≤ 1200、6/4/6/4/4；L4：≤ 600、4/2/3/2/2；L5：≤ 300、2/1/2/1/2，列表顺序为 facts/decisions/files/preferences/openItems）。
- **同一级别内 `bucketKey` 不变**：时间推进只在跨越 7/30/90/365 天阈值时触发重新分桶，不会每周自动重压。
- **本地时区与重新分桶**：日/周/月/季/年按运行环境的本地时区（IANA）截断；ISO 周按周四法计算。**时区变更**可能使同一 `activityAt` 落入不同桶，从而允许一次重新分桶（已披露）。
- **模型不可用兜底**：级别 ≥2 但模型路由不可用（未配置/服务缺失/路由无法解析）时，候选动作降级为 L1（`action:"lossless"`、`fallback:"NO_MODEL"`），级别与桶仍按年龄保留；处理成功后记录 `mode:"lossless"` 并带 `fallback`。模型恢复后重新扫描，该记录重新成为候选并升级为 `digest`。
- **L1 无损重封装**：明文 JSONL 逐字节不变（`sha256` 不变），只把 zstd 帧重排为「header 单行帧 + 事件帧」两帧；不新增事件、不新增 `session/title`。
- **L2–L5 摘要日志**：3 个事件——`user/message`（`source.kind:"user"`，时间 = `activityAt`，正文前缀为 `【归档压缩摘要】`）、`session/title`、`plugin:archive-compression/digest`（`ignorable:true` 的插件记录）。

### 稳定性契约

- **最新判定键（freshness key）**：`(currentHash, 项目键, 桶键, 级别)`，并要求 record 与最近尝试都不是失败状态。`currentHash` 是当前日志的明文 sha256；`originalHash` 只用于统计基线，不参与判定。
- **二次运行零 AI / 零写**：对同一输入重复「扫描 → 运行」，已处理会话为 `UP_TO_DATE`；不调用模型、不写会话日志、不写 record（只允许 job 书签写入）。对 `UP_TO_DATE` 会话显式发起 run 也只会得到 `skipped/UP_TO_DATE`。
- **兜底的幂等与升级**：无模型时产生的 `fallback:"NO_MODEL"` + `mode:"lossless"` 记录在模型仍不可用时判为 `UP_TO_DATE`（不重复写盘）；模型恢复可用后同一记录不再是 `UP_TO_DATE`，重新扫描会给出 `digest` 候选。`NO_GAIN` 的兜底尝试同样保留 `fallback` 标记。
- **重新分桶（rebucket）**：时间跨过阈值导致级别/桶变化时，若当前有效模式为摘要且存在上一级摘要，把**上一级摘要**（`canonicalDigestJson`）作为输入再次摘要；否则（`lossless`/`original` 模式）以当前日志抽取文本为输入。压缩链 `chain` 追加一条 `reason:"rebucket"`。
- **项目消失（orphan）**：工作区从 DSH 消失、内容未变时，项目键迁移到 `cwd:` 键（仅一次），`reason:"orphan"`；`lossless` 模式只更新记录、不重写会话日志；摘要模式以上一级摘要为输入重新摘要；`original`（仅失败/NO_GAIN 记录）按当前计划以当前日志抽取文本处理。
- **内容变化（new_content）**：归档会话被取消归档、继续对话或外部修改后再次归档（`currentHash` 变化），以当前日志为新基线（`originalHash = currentHash`）。本轮若 **NO_GAIN**，record 重置为 `mode:"original"`、`level:0`、`bucketKey:null`、`digest:null`、`chain:[]`；若压缩**成功**，`chain` 重置为仅本次 1 条（历史链归零，节省统计只反映当前基线）。`new_content` 优先于 orphan；两者同时发生时，同轮迁移项目并置 `orphan=true`。
- **无收益收敛（NO_GAIN）**：若生成的新日志字节数 `>=` 当前文件字节，**不写会话日志**；record 标记 `state:"skipped"`、`skipReason:"NO_GAIN"`，`lastAttempt` 记录本次计划；下一轮同一计划直接 `UP_TO_DATE`，不重复调用 AI。已有旧 record 时：orphan 保留 effective 压缩字段并迁移项目；new_content 重置基线；兜底尝试保留 `fallback:"NO_MODEL"`。
- **绝不跨项目合桶**：每个处理单元只含单个会话；抽取与 prompt 只包含本会话内容与本项目标题；`records` 按 `sessionId` 隔离；项目/桶只用于分组展示与统计。
- **失败重试**：AI 或写入失败记录为 `failed`；下次扫描产生 `retry` 候选，不自动重试；失败不会留下半写文件（见 [安全写入与恢复](recovery.md)）。
- **state 丢失与恢复**：主恢复依据是插件 storageDomain state；日志内插件记录只在当前格式版本 best-effort 可用。state 丢失时 `status` 不据日志判断压缩状态，明细显示「未处理」；标题优先读取 DSH `title` 投影缓存，缓存缺失时 `status` 显示「未命名会话」（不读日志），`scan`/会话明细仍可从日志标题兜底。`scan` 仍可只读恢复并判 `UP_TO_DATE`。详见 [状态与恢复限制](recovery.md)。
- **状态页与最终校验的差异**：`GET /status` 不读日志、不重算记录哈希；只把记录里保存的当前文件字节数与 `persistence.stat` 的大小做一致性检查。等长内容的改写可能暂时仍显示为已处理；`scan`/`run` 会重新计算明文哈希并发现 `new_content`/计划变化。完整日志打开与校验只发生在 `scan`、`run` 和会话明细。

### 跳过原因

| reason | 简体中文标签（界面按当前语言显示） |
|---|---|
| `LIVE` | 会话正在运行或已打开 |
| `MISSING_LOG` | 归档记录存在但日志缺失 |
| `FORMAT_UNSUPPORTED` | 存储格式不受支持（仅支持 v4 zstd JSONL） |
| `VERSION_UNSUPPORTED` | 会话格式版本不是 v4 |
| `SEEDED` | Fork 派生的 seeded 会话（保护血缘） |
| `ORIGIN_UNSUPPORTED` | 子代理/支线等非主会话（v1 跳过） |
| `DELEGATION_UNSUPPORTED` | 子代理/委派会话 |
| `RECOVERY_REQUIRED` | 上次改写待恢复，已阻断 |
| `NO_METADATA` | 缺少可信的最近提示时间 |
| `BLANK` | 空会话 |
| `NO_PROJECT` | 无法确定所属项目 |
| `EMPTY_CONTENT` | 无可压缩内容 |
| `TOO_RECENT` | 归档不足 1 天（L0 不处理） |
| `UP_TO_DATE` | 已是最新压缩状态 |
| `NO_GAIN` | 压缩后不会更小，已跳过 |
| `NO_MODEL` | 未配置模型路由（候选自动降级 L1，不再阻塞） |

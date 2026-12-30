# dsh-archive-compression

**把 DSH 已归档的会话压小**：按「项目 + 时间桶」处理——1–7 天只做 L1 无损重封装，7 天后逐级生成 L2–L5 AI 摘要，越旧压得越狠；可在闲置 3/5/7/15/30 天后自动归档。不删除任何会话、不跨项目合桶、只处理已归档且非活跃的会话。

> **不可逆与隐私**：L2–L5 会用 AI 摘要**替换**归档会话中的原始消息。默认 `backupMode="none"` 不保留原文，压缩后无法从该会话恢复原文；把备份模式设为 `keep` 后，同一内容链的最早备份会保留，可在设置页「恢复备份」。L2–L5 会把**抽取后的单会话内容**发送给你在 DSH 中配置的模型路由；L1 不调用模型、不发送内容。首次使用前建议设 `keep`，并阅读 [7. 隐私与数据流](#7-隐私与数据流)。

**版本与基线**：v0.2.2 · DSH 0.4.0-rc.1 · Node 24.21.0 · Apache-2.0 · `engines.dsh: ">=0.4.0-rc.1 <0.5.0-0"`。
**测试**：`pnpm test` 256/256 通过（20 个测试文件）。**未验证**：0.2.2 真实 Desktop 页面内安装/重启/界面复核、自动归档真机、Windows、Node 22 zstd——详见 [11. 已知限制与未验证项](#11-已知限制与未验证项)。

**界面截图**（真实构建的客户端 + 合成示例数据，不含真实对话；`screenshots.json` 供插件市场展示）：[概览](docs/screenshots/overview.png) · [扫描与确认](docs/screenshots/confirm.png) · [摘要弹窗](docs/screenshots/digest.png)。

**30 秒上手**：安装并启用 → 打开 **Settings → 归档压缩**（或入口栏「归档压缩」）→「扫描预览」→ 勾选候选 →「开始压缩」→「确认压缩」。第一次使用建议先把备份模式设为 `keep`。

**目录**

1. [它解决什么](#1-它解决什么)
2. [安装与启用](#2-安装与启用)
3. [使用指南](#3-使用指南)
4. [压缩规则与稳定性](#4-压缩规则与稳定性)
5. [自动归档](#5-自动归档)
6. [AI 摘要](#6-ai-摘要)
7. [隐私与数据流](#7-隐私与数据流)
8. [安全写入与恢复](#8-安全写入与恢复)
9. [状态与恢复限制](#9-状态与恢复限制)
10. [架构与接口](#10-架构与接口)
11. [已知限制与未验证项](#11-已知限制与未验证项)
12. [DSH 内验证步骤](#12-dsh-内验证步骤)
13. [开发、测试与发布](#13-开发测试与发布)
14. [参考与致谢](#14-参考与致谢)
15. [许可证](#15-许可证)
16. [附录 A：真实 AI 调用对照记录](#附录-a真实-ai-调用对照记录)

## 1. 它解决什么

DSH 的归档只把会话移出列表，不减少磁盘占用；DSH 的上下文压缩针对活跃上下文，不是已归档的会话日志。只处理已归档且非活跃的会话；未归档、运行中或打开中的会话不会被改写。本插件在归档之上再压一层：

- **L1 无损重封装**（1–7 天）：明文 JSONL 逐字节不变，只把 zstd 帧重排为「header 单行帧 + 事件帧」两帧，真实降低磁盘占用。
- **L2–L5 AI 摘要**（7 天起按周/月/季/年分桶）：用结构化摘要（标题、摘要、要点、决策、涉及文件、偏好、未完成）替换归档会话的原始消息；越久远级别越高、输出越短。摘要通过 DSH 默认模型路由生成。
- **自动归档**（默认关闭）：把闲置 3/5/7/15/30 天的会话调用 DSH 官方归档能力移出活跃列表，并可衔接自动压缩。
- **占用与成果**：设置页显示归档占用、压缩前占用、已节省（无损重封装 / AI 摘要拆分）、备份占用；可查看摘要、恢复备份、强制重新生成摘要。

不做什么：

- 不删除任何会话，不替代 DSH 的归档管理；归档/取消归档仍由 DSH 官方能力完成，本插件在此之上做压缩与自动归档。不调用 `archiveAllSessions`，不绕过 DSH 归档状态。
- 不跨项目合桶；每个处理单元只含单个会话。
- v1 跳过子代理/支线会话（`origin` 非 `rewind` 或 `delegationDepth > 0`）。
- 不提供取消运行中 job、不提供云端同步。

### English overview

`dsh-archive-compression` compresses **archived** DeepSeek Harness sessions by project and time bucket: lossless repacking at L1 and AI digests at L2–L5, with stronger compression for older buckets. It shows archive footprint and savings in the DSH settings page and can automatically archive idle sessions after 3/5/7/15/30 days. Compression is idempotent and never merges different projects. When no model route is available, older sessions fall back to L1 lossless repacking instead of being blocked. Before each AI digest, tool calls and results are paired into structured evidence and selected under a character budget; reported model token usage is recorded for each attempt. With `backupMode="keep"`, the earliest retained backup can be restored from the settings page; with `none`, compressed content is not recoverable.

## 2. 安装与启用

### 2.1 环境要求

| 项 | 要求 |
|---|---|
| DSH | 基线 `0.4.0-rc.1`；`engines.dsh: ">=0.4.0-rc.1 <0.5.0-0"` |
| Node.js | `engines.node: "^22.19.0 || >=24.0.0"`；建议 Node 24.21.0（Node 22 的 zstd 未实测，启动时会自检并在不支持时禁用） |
| 插件包 | `dsh-archive-compression` 0.2.2 |
| 配置行 row id | `archive-compression` |
| 许可证 | Apache-2.0 |

### 2.2 安装

**方式 A：插件市场或 GitHub 源码（免本地构建）**

- 插件市场：在 DSH Desktop 的 **Plugins → Plugin Market** 搜索「归档压缩」安装并启用（列表收录后可见）。
- 命令行：`dsh plugin add github:shijiayao-main/dsh-archive-compression`；如果命令使用的 profile 不是 Desktop 正在用的那个，按需加 `--profile <name>`，例如 `dsh plugin --profile web add github:shijiayao-main/dsh-archive-compression`。

**方式 B：本地 `.tgz`（开发或离线环境）**

1. 按 [2.3](#23-本地构建与发布) 在本地构建，得到 `dsh-archive-compression-0.2.2.tgz`。
2. 在 DSH Desktop 的 **Plugins 页**安装该 `.tgz`，或通过 `plugin_manager` 安装构建后的 `.tgz`。

启用插件后，在工作区入口栏点击「归档压缩」（与“插件 / 插件市场 / 专家”等入口并列），或打开 **Settings → 归档压缩**。

> 安装或更新插件后请**完全退出并重新打开 DSH Desktop**（仅按 Ctrl+R / 视图 → 重新加载页面可能仍在使用旧前端模块：页面脚本清单由 Harness 主进程启动时建立，重装插件只更新磁盘与 Profile，不会替换已经运行中的前端模块）。确认方法：在开发者工具 Console 执行 `globalThis.__DSH_BOOT__?.entries?.find(e => e.id === 'dsh-archive-compression')?.rev`，重启后应变成新构建的 rev。
>
> 不需要手工修改 profile 文件：插件通过 `cordis.patch.yml` 声明自己的 row（`id: archive-compression`、`name: dsh-archive-compression`），由 DSH 的插件与配置管理加载和保存设置。

### 2.3 本地构建与发布

```bash
pnpm install --store-dir ./pnpm-store
pnpm build        # 类型检查 + 构建 + 包检查
pnpm pack         # 生成可安装的 .tgz
pnpm pack:check   # 等价于 pnpm pack --dry-run，核对打包清单
```

- `pnpm build` 会执行 `tsc --noEmit`、`scripts/build.mjs` 与 `scripts/check-package.mjs`（当前输出 `check-package: OK（33 项检查）`）。
- 仓库已提交 `lib/` 构建产物（17 个文件）；修改 `src/` 后请重新构建再打包。
- 发布由维护者执行：可分发 `pnpm pack` 生成的 `.tgz`；如需 `npm publish`，由维护者按自己的发布流程操作，本仓库不自动发布。
- 版本号目前出现在 `package.json`、`scripts/check-package.mjs`、`test/build.test.mjs` 与 README 的包版本引用处；更新版本号时需一起修改，并重新运行 `pnpm build` 与 `pnpm test`。

## 3. 使用指南

### 3.1 入口与页面

全局入口「归档压缩」（`main` key + `sidebar.panellist` id 均为 `archive-compression`，order 5）和设置页「归档压缩」（`settings.section`，id `archive-compression`）展示同一页面。

**页面区块**

- **页头**：标题旁显示当前前端构建的插件版本（如 `v0.2.2`）；更新插件并完全退出重开 DSH Desktop 后应变为新版本号，否则页面仍在用旧前端。
- **概览卡片**：归档占用；压缩前占用；已节省（含比例，副行为「无损重封装 / AI 摘要」拆分明细）；备份占用（标注「不计入归档占用」）。
- **设置**：自动归档（6 个选项）与「立即执行一轮自动归档」；「启用归档压缩」（`compressionEnabled`，默认开）；「自动压缩已归档会话」（`autoCompress`，默认关，控件旁有固定隐私提示）；备份模式（`none`/`keep`）；模型路由状态（显示 `模型路由：provider/model`，区分「路由已解析」与「仅已配置，尚未验证路由/凭证」/路由失败原因）；最近自动归档检查结果。
- **扫描与压缩**：「扫描预览」→ 候选表（可勾选；默认最多选中前 `MAX_BATCH=200` 个，超过时给出提示）→「开始压缩」→ 确认面板（「确认压缩」/「取消」，显示在操作按钮下方、候选表上方，打开确认期间隐藏重复的「开始压缩」按钮）→ 运行进度（每 2 秒刷新；运行期间按钮禁用并显示「运行期间不可取消」）。另有「刷新」按钮，页面每 10 秒刷新状态。没有勾选任何会话时「确认压缩」禁用并提示「请先在预览表中勾选至少一个会话。」；取消到 0 个时确认面板自动收起。
  - 确认请求会携带扫描时生成的计划（level/action/bucketKey）；服务端执行前会重新校验，计划变化时返回 409 `PLAN_CHANGED`，要求重新扫描确认。
  - 扫描需要逐个读取并解码归档会话日志（校验官方 handle 与明文哈希，耗时随归档量和日志大小增长）；请求完成前按钮显示「正在扫描…」并禁用，下方有进度提示，重复点击不会重复发起。扫描/压缩失败的错误显示在操作按钮下方。
- **扫描预览复用**：扫描结果与勾选状态在当前页面会话内保留 30 分钟，切换到别的页面再回来不必重新扫描；按钮文案变为「重新扫描」，并显示「扫描于 YYYY-MM-DD HH:mm」。首次加载状态时若发现归档占用、分桶相关设置、运行时或模型状态已变化，缓存自动失效并提示重新扫描；开始压缩、强制重新摘要、恢复备份或设置保存成功后也会清空旧预览。压缩请求执行前 Host 仍会重新扫描并校验计划，缓存不会绕过最终校验。刷新整个页面或重启 DSH Desktop 后缓存不保留。
- **状态加载性能**：`GET /status` 只做 `persistence.stat`、读取已有投影缓存/直读缓存行和备份目录统计，不读或解压会话日志，不等待模型路由探测（后台探测结果供后续轮询读取）；记录级哈希与日志内标题回退只在 `scan`/`run`/会话明细进行。前端挂载加载、10 秒轮询、手动刷新与操作后的状态读取共享单飞：同一时刻只有一个 `GET /status` 在途；手动刷新/操作后会等旧请求结束再发一次新请求，不会形成请求堆积。自动周期（含启动 60 秒后的补扫）发现已有手动扫描时会整轮跳过；扫描循环在每个会话之间让出事件循环，避免长任务阻塞状态请求。
- **跳过明细**：按原因汇总并可展开，中文标签见 [4.3](#43-跳过原因中文标签)。
- **会话明细**：按项目 → 桶 → 会话展示状态、级别、原始大小、当前大小、节省、最近处理与「查看摘要」；项目与桶显示压缩前/当前/节省小计；有备份时显示「恢复备份」。
  - 摘要以挂到 `document.body` 的全屏浮层弹窗展示（固定头部与底部操作栏、中间内容区独立滚动；点击遮罩或按 Esc 关闭，不随页面长度滚出可视区）。弹窗按区块排版：概要信息为胶囊标签（级别/桶、模型、输入抽取/发送字符数/是否裁剪、最近一次 AI 调用的 token 用量）、摘要为引用块、要点/决策/涉及文件/偏好/未完成（facts/decisions/files/preferences/openItems）为卡片网格、处理链为条带列表，并显示失败错误；可「强制重新生成 AI 摘要」。
  - 列表/明细在窄宽度容器（如设置面板）下自动切换为卡片式行，宽容器下保持表格并支持横向滚动；长标题、会话 ID、路径等任意处换行，操作按钮保持单行不换行。
  - 会话标题：已有压缩记录时用记录标题；尚未压缩的归档会话读取 DSH 持久化的 `title` 投影缓存（缺失时再直读投影缓存行）。`GET /status` 的列表中缓存缺失时显示「未命名会话」，不读日志；会话明细与扫描仍会回退读取日志推导标题。
- **空状态与错误态**：无归档会话时显示「暂无归档会话。归档会话后，可在此查看占用与压缩情况。」；状态读取失败时显示 `无法读取归档压缩状态：<message>` 并提供重试；设置保存失败时显示「保存失败，请重试」；设置保存成功后立即刷新状态并清除旧扫描结果。
- **操作进行中反馈**：所有会等待 Host 的按钮在请求期间显示旋转 loading 并禁用，控制器同时拒绝重复提交——扫描预览（正在扫描…）、刷新（刷新中…）、确认压缩（正在启动…）、立即执行一轮自动归档（正在检查……）、查看摘要（读取中…）、恢复备份（恢复中…）、强制重新生成 AI 摘要（正在重新生成…）、设置保存（保存中…）；恢复/重摘要期间其余同类按钮一并禁用，避免并发操作。
- **状态横幅**：无模型路由时显示「模型路由不可用：L2–L5 会自动降级 L1 无损重封装，模型恢复后可重新扫描升级」；运行时不支持 zstd 时显示「当前 Node 运行时不支持 zstd，归档压缩不可用。」；`compressionEnabled=false` 时显示「归档压缩已关闭；设置页仍可查看占用与摘要。」；自动归档结果提示以横幅展示。

### 3.2 压缩流程

1. 在 DSH 中归档要处理的会话（或使用本插件的自动归档）。
2. 打开 **Settings → 归档压缩**。
3. 点击「扫描预览」，查看候选会话、项目、级别/桶、动作（`lossless`/`digest`/`record`）与阻塞/兜底原因。模型路由不可用时候选显示「模型不可用，自动降级 L1 无损重封装」，不再被禁止勾选；模型恢复后重新扫描会升级为 `digest` 候选。
4. 勾选候选（默认全选无阻塞候选；单次最多 200 个，超过时只选前 200 个并提示分批），点击「开始压缩」。确认面板会在按钮下方、候选表上方展开（打开时「开始压缩」隐藏，避免重复操作），显示：
   - 不可逆：`压缩后将重写归档会话日志（不可逆，建议首次使用前设置备份模式为 keep）。`
   - 隐私：`压缩时会将抽取后的会话内容发送给你在 DSH 中配置的模型路由；插件不读取或保存密钥，也不向其它第三方发送数据。`
   - 输入范围：`摘要只发送本会话的结构化抽取内容，并在 40,000 字符输入预算内按信息价值选择；不会发送完整会话日志。处理记录会显示抽取字符数、实际发送字符数与是否裁剪。`
   - 数量：`将处理 {n} 个会话（无损重封装 {a} 个，AI 摘要 {b} 个）。`（无模型时的 L2–L5 计入无损重封装）
   - 确认时会携带扫描计划（level/action/bucketKey）；执行前若时间分桶、内容或模型状态变化，服务端返回 409 `PLAN_CHANGED`，要求重新扫描确认。
5. 点击「确认压缩」运行。job 串行执行，进度每 2 秒刷新；运行期间不可取消。任务启动后旧预览会被清空（缓存同步清空），完成后点击「重新扫描」查看下一批。
6. 完成后再次扫描，该会话显示 `UP_TO_DATE`；在「会话明细」中点击「查看摘要」查看摘要、输入抽取/裁剪信息、AI 用量与压缩链。摘要弹窗提供「强制重新生成 AI 摘要」；有备份时提供「恢复备份」。

### 3.3 备份模式

- `backupMode="none"`（默认）：不写备份；压缩后原文日志被覆盖，**无法恢复**。
- `backupMode="keep"`：改写前把原始会话日志写入 `<DSH_HOME>/archive-compression/backups/<sessionId>/<epochMs>-<uuid8>.jsonl.zstd`；备份目录权限 `0700`、备份文件权限 `0600`（显式设置，不依赖 umask；Windows 的 chmod 语义可能不同，未实测）。同一内容链（同一会话、内容未变化）的后续 rebucket/强制重新摘要只更新记录，**不会覆盖最早那份备份**；只有内容变化（`new_content`）才写新备份。
- **恢复备份**：会话明细/摘要弹窗对存在备份的会话提供「恢复备份」。恢复前会重新扫描备份目录并校验备份 header、sessionId 与明文哈希，走与会话改写相同的 `reserveDeletion` 锁与原子替换、写后校验、失败回滚流程；恢复成功后删除该会话的压缩记录（备份文件保留）。`backupMode="none"` 或备份文件缺失时返回 `NO_BACKUP`，会话仍为 live 时返回 `LIVE`。
- 备份占用在概览中单列，**不计入归档占用或节省**。

### 3.4 `autoCompress` 风险

`autoCompress` 开启后，插件会在每个自动周期扫描已归档会话，并对无阻塞候选发起压缩；L2–L5 会调用模型并发送抽取后的会话内容。该开关默认关闭，开启前请确认模型路由与隐私偏好。`autoCompress` 只控制**自动**压缩周期，不是全局隐私开关；全局开关见 [7. 隐私与数据流](#7-隐私与数据流)（`compressionEnabled`）。

- 自动压缩**不会重试**上一轮已失败的候选（`reason === "retry"` 的失败项被排除），避免每次自动周期都重复调用并计费；失败项仍需用户在手动扫描/运行中处理。
- 模型路由不可用时候选自动降级为 L1 无损重封装，不调用模型；模型恢复后重新扫描会升级为 AI 摘要。
- 每轮自动检查（含手动「立即执行一轮自动归档」）的结果会持久化并在设置页显示：检查时间、新归档数、跳过数、跳过原因计数与中止原因。

## 4. 压缩规则与稳定性

### 4.1 分桶与级别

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

### 4.2 稳定性契约

- **最新判定键（freshness key）**：`(currentHash, 项目键, 桶键, 级别)`，并要求 record 与最近尝试都不是失败状态。`currentHash` 是当前日志的明文 sha256；`originalHash` 只用于统计基线，不参与判定。
- **二次运行零 AI / 零写**：对同一输入重复「扫描 → 运行」，已处理会话为 `UP_TO_DATE`；不调用模型、不写会话日志、不写 record（只允许 job 书签写入）。对 `UP_TO_DATE` 会话显式发起 run 也只会得到 `skipped/UP_TO_DATE`。
- **兜底的幂等与升级**：无模型时产生的 `fallback:"NO_MODEL"` + `mode:"lossless"` 记录在模型仍不可用时判为 `UP_TO_DATE`（不重复写盘）；模型恢复可用后同一记录不再是 `UP_TO_DATE`，重新扫描会给出 `digest` 候选。`NO_GAIN` 的兜底尝试同样保留 `fallback` 标记。
- **重新分桶（rebucket）**：时间跨过阈值导致级别/桶变化时，若当前有效模式为摘要且存在上一级摘要，把**上一级摘要**（`canonicalDigestJson`）作为输入再次摘要；否则（`lossless`/`original` 模式）以当前日志抽取文本为输入。压缩链 `chain` 追加一条 `reason:"rebucket"`。
- **项目消失（orphan）**：工作区从 DSH 消失、内容未变时，项目键迁移到 `cwd:` 键（仅一次），`reason:"orphan"`；`lossless` 模式只更新记录、不重写会话日志；摘要模式以上一级摘要为输入重新摘要；`original`（仅失败/NO_GAIN 记录）按当前计划以当前日志抽取文本处理。
- **内容变化（new_content）**：归档会话被取消归档、继续对话或外部修改后再次归档（`currentHash` 变化），以当前日志为新基线（`originalHash = currentHash`）。本轮若 **NO_GAIN**，record 重置为 `mode:"original"`、`level:0`、`bucketKey:null`、`digest:null`、`chain:[]`；若压缩**成功**，`chain` 重置为仅本次 1 条（历史链归零，节省统计只反映当前基线）。`new_content` 优先于 orphan；两者同时发生时，同轮迁移项目并置 `orphan=true`。
- **无收益收敛（NO_GAIN）**：若生成的新日志字节数 `>=` 当前文件字节，**不写会话日志**；record 标记 `state:"skipped"`、`skipReason:"NO_GAIN"`，`lastAttempt` 记录本次计划；下一轮同一计划直接 `UP_TO_DATE`，不重复调用 AI。已有旧 record 时：orphan 保留 effective 压缩字段并迁移项目；new_content 重置基线；兜底尝试保留 `fallback:"NO_MODEL"`。
- **绝不跨项目合桶**：每个处理单元只含单个会话；抽取与 prompt 只包含本会话内容与本项目标题；`records` 按 `sessionId` 隔离；项目/桶只用于分组展示与统计。
- **失败重试**：AI 或写入失败记录为 `failed`；下次扫描产生 `retry` 候选，不自动重试；失败不会留下半写文件（见 [8. 安全写入与恢复](#8-安全写入与恢复)）。
- **state 丢失与恢复**：主恢复依据是插件 storageDomain state；日志内插件记录只在当前格式版本 best-effort 可用。state 丢失时 `status` 不据日志判断压缩状态，明细显示「未处理」；标题优先读取 DSH `title` 投影缓存，缓存缺失时 `status` 显示「未命名会话」（不读日志），`scan`/会话明细仍可从日志标题兜底。`scan` 仍可只读恢复并判 `UP_TO_DATE`。详见 [9. 状态与恢复限制](#9-状态与恢复限制)。
- **状态页与最终校验的差异**：`GET /status` 不读日志、不重算记录哈希；只把记录里保存的当前文件字节数与 `persistence.stat` 的大小做一致性检查。等长内容的改写可能暂时仍显示为已处理；`scan`/`run` 会重新计算明文哈希并发现 `new_content`/计划变化。完整日志打开与校验只发生在 `scan`、`run` 和会话明细。

### 4.3 跳过原因（中文标签）

| reason | 中文标签 |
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
| `NO_MODEL` | 模型路由不可用（已自动降级 L1，不再阻塞） |

## 5. 自动归档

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

## 6. AI 摘要

- **调用入口**：L2–L5 摘要通过 DSH 官方 `llm` 服务的流式管线调用（`ctx.llm.stream()`；先 `prepareCall` 再 `stream`，用 `BlockAssembler` 收集输出），并固定：
  - 默认模型路由：`agentDefaultModel.currentSelection()` 返回的 `provider/model`；
  - 最低 reasoning effort：若模型信息提供 `reasoning.efforts`，取 `efforts[0].id`；
  - `purpose: "archive-compression"`，消息来源 `source.kind: "plugin:archive-compression"`。
- **摘要生成策略（结构化抽取 + 40,000 字符预算，不把原始日志直接塞入）**：
  - 先按事件抽取：`user/message`（仅 `source.kind="user"`）单条 ≤4,000 字符；`assistant/message` 中间消息 ≤2,000、每个 `turn` 最后一条非空助手消息（最终答复）≤4,000；`tool/call` 与按 `toolCallId` 匹配的 `tool/result` 合并为一条 `[#callSeq→resultSeq tool]` 证据。
  - 工具摘要：`bash` 去除 here-doc 正文后保留描述、命令和结果关键行（首尾与错误/测试信号）；`read` 保留路径、offset/行数/总行数/语言与 ≤180 字符片段；`write`/`edit` 保留路径、内容/替换字符数、operation 与 diff 数；`skill` 只保留调用名（成功说明正文不发送）；其它工具保留名称、截断参数（≤200 字符）与结果摘要；`tool/result.message.isError` 和行级错误/测试信号会提高证据优先级。工具结果不会整段发送。
  - **预算选择**：候选按价值排序（用户消息/最终答复优先于助手过程、错误/测试、写改、读、bash、skill 与未知工具），在默认 `DEFAULT_EVIDENCE_BUDGET_CHARS=40,000` 字符内选择，硬上限为 `TOTAL_INPUT_CHARS=96,000`；不再对超长输入做头尾 60/40 截断；选中项再按原始 `seq` 还原时间线。单个候选放不下时跳过而不是截断；`inputMeta.extractedChars` 是候选总字符数，`sentChars` 是实际发送字符数，`truncated` 表示是否有候选被预算裁掉。预算按字符计，因为 DSH 模型 API 不暴露 tokenizer；真实 token 用量在调用后按上游 usage 记录。
  - **一次性生成（优先）**：当路由返回 `context.contextWindow`，且按保守上限估算的 `抽取字符数 × 1.5 + 最终输出预算 + 4,096 token 提示词余量 ≤ 0.75 × contextWindow` 时，把选中的证据文本一次性交给最终 JSON 调用，不再逐段 map。默认预算下 40,000 字符在 `contextWindow=500,000` 时满足该条件。
  - **map-reduce 兜底**：路由没有提供 `contextWindow`，或一次性生成估算超出 75% 上下文时，选中文本 ≤12,000 字符仍是一次 JSON 调用；>12,000 字符按换行切成不超过 8 段（每段约 12,000 字符），逐段 map（输出上限 **4,096 tokens**），最后合并要点再调用一次最终 JSON。
  - 最终 JSON 的输出上限：L2 **8,192**、L3 **6,144**、L4 **4,096**、L5 **3,072 tokens**；这些是安全上限，不是实际消耗，也不是输入大小。任一调用返回 `finish.kind="max-tokens"` 即报 `TRUNCATED`，错误消息带失败阶段（`map 第 N/M 段` 或 `最终摘要`）与本次 `maxTokens`；失败不写回会话。
- **AI 用量记录**：每次 `stream` 调用从 DSH `BlockAssembler.usage` 收集 `TokenUsage`，按 DSH 定义归一化并跨调用汇总：`inputTokens` 是未命中缓存的输入，提示词总量 = `inputTokens + cacheReadTokens + cacheWriteTokens`，`outputTokens` 包含 `reasoningTokens`，`totalTokens` 优先取上游值、缺失时相加；`calls` 是回报了 usage 的调用数。截断/失败调用已回报的 usage 也会保留为部分用量，`ArchiveModelError.usage` 会带到失败记录。摘要成功时写入 record、插件日志与摘要弹窗；失败/截断时把已回报的部分用量写入 failed record（不写会话日志）；无模型调用或上游未回报时为 null。`maxTokens` 只是安全上限，不是实际消耗。
- **超时**：**每次模型调用**单独创建 `AbortSignal.timeout(120_000)`（包括 `resolveModelInfo`、每次 `prepareCall`/`stream`、每个 map 与最终 reduce），不共用总超时；超时映射为 `TIMEOUT`。
- **模型路由探测**：`probeLlmStatus` 通过 `resolveModelInfo` 解析路由（5 秒超时），同一 `ctx` 内缓存 60 秒并合并并发探测；`GET /status` 使用 `peekLlmStatus` 非阻塞读取：有缓存立即返回（过期则在后台刷新），没有缓存先返回配置态（`routeResolved:false`）并在后台探测，前台下一次 10 秒轮询会显示解析结果。`scan`/`run` 会等待缓存的探测结果（缓存缺失时最多等 5 秒），未配置路由或路由解析失败时 L2–L5 自动降级 L1；`routeResolved` 仅说明路由可解析，**不发起模型调用、不验证凭证/额度/真实输出**，`callVerified` 始终为 `false`，实际调用在压缩时验证。
- **不读取/不保存/不记录密钥**：插件不读取凭证文件或环境变量，不保存、不记录 API key/令牌；凭证由 DSH 模型适配器解析。
- **缺模型 / 缺凭证的失败状态**：
  - 未配置默认模型路由、`llm` 服务缺失或路由无法解析 → 扫描时 L2–L5 候选**不阻塞**：自动降级为 L1 无损重封装（`action:"lossless"`、`fallback:"NO_MODEL"`）。模型恢复后重新扫描，记录仍为 fallback 的候选会重新变成 `digest`，可升级为 AI 摘要。
  - 运行中模型调用失败：鉴权失败 → `AUTH`；限流 → `RATE_LIMIT`；超时 → `TIMEOUT`；上下文超限 → `CONTEXT_LIMIT`；输出被截断 → `TRUNCATED`（错误消息带失败阶段与本次 `maxTokens`）；空响应 → `EMPTY_RESPONSE`；JSON/字段非法（含摘要 JSON 六个键缺失、类型错误、列表内非字符串）→ `INVALID_OUTPUT`；网络或其它 → `NETWORK`；中止 → `ABORTED`。摘要输出的六个键必须全部存在且类型正确，缺字段/类型错误会 fail-closed，不写回会话。
  - 失败时**不触碰会话日志**：只把 record 记为 `failed`，job item 带错误码；下次扫描产生 `retry` 候选，不自动重试。
- **摘要格式版本**：`DIGEST_GENERATOR_VERSION="2"` 写入 record 与插件日志记录。稳定键不包含生成器版本，因此旧摘要不会静默自动重压；需要升级时在摘要弹窗点击「强制重新生成 AI 摘要」（`POST /run` 携带 `force:true`），记录链追加 `reason:"force"`，同一内容链的最早备份仍保留。
- **真实调用验证**：已在开发环境用当前默认模型路由完成真实模型调用的只读验证，并在隔离 DSH web Host 中对真实归档会话副本走通「扫描 → 压缩 → 写回 → 读取」；详见 [11. 已知限制与未验证项](#11-已知限制与未验证项) 与 [附录 A](#附录-a真实-ai-调用对照记录)。真实 DSH Desktop profile 的安装/重启与页面验收仍需按 [12. DSH 内验证步骤](#12-dsh-内验证步骤) 执行。

**失败码速查**：`NO_LLM_SERVICE`、`NO_MODEL_ROUTE`、`AUTH`、`RATE_LIMIT`、`TIMEOUT`、`CONTEXT_LIMIT`、`TRUNCATED`、`EMPTY_RESPONSE`、`INVALID_OUTPUT`、`NETWORK`、`ABORTED`。

## 7. 隐私与数据流

本节说明 L2–L5 AI 摘要涉及的数据流；L1 无损重封装不调用模型、不发送任何内容。

- **发送内容类别**：L2–L5 摘要时，发送结构化抽取后的**单会话**内容：用户消息文本（≤4,000 字符/条）；助手中间消息（≤2,000）与每轮最终答复（≤4,000）；工具证据按工具类型摘要（bash 描述/命令与结果关键行；read 路径、行号/语言与 ≤180 字符片段；write/edit 路径、长度与 diff 数；skill 名称；未知工具名称、截断参数与结果摘要）。`tool/result` 不以原始全文发送；超过 40,000 字符预算的候选不会发送。不发送其它会话/其它项目内容、不发送插件 state、不发送凭证；不发送会话头以外的元数据（进入提示词的最小元数据仅含项目标题、会话标题、归档时间与当前级别）。token 用量仅用于本地记录与展示，不发送给模型。
- **发送目标**：仅发送给用户在 DSH 中配置的默认模型路由 `provider/model`（`agentDefaultModel.currentSelection()`，经官方 `llm` 服务适配器）；不向其它第三方、其它网络端点或遥测服务发送任何数据；插件不建立自有网络连接。
- **密钥**：插件不读取、不保存、不记录 API key/令牌；凭证完全由 DSH 模型适配器解析。
- **本地写入**：摘要日志仅写本地 `<DSH_HOME>/sessions/...`；备份（若启用）仅写本地 `<DSH_HOME>/archive-compression/backups/`；插件 state 仅写 `<DSH_HOME>/storages/archive_compression_v1.json`。
- **关闭方式**：
  - `compressionEnabled=false` 时不发起任何模型调用：scan 返回 `disabled`、手动 run 被拒（409 `DISABLED`）、auto 周期不压缩。
  - `autoCompress=false`（默认）仅禁用**自动**压缩周期；用户经「扫描预览 → 确认 → 开始压缩」的**手动 run 仍会发送**抽取内容（ConfirmPanel 有隐私提示）。
- 自动压缩开关旁固定提示原文：`开启后，自动压缩周期会把抽取后的会话内容发送给你在 DSH 中配置的模型路由。`

## 8. 安全写入与恢复

- **写锁**：改写前调用 `sessionPersistence.reserveDeletion(sessionId)` 取跨进程写锁（不调用 `delete()`）；锁冲突 → 跳过（`LOCKED`）；`finally` 释放。锁内再次校验归档状态、live、`pendingRewrite` 与 `unarchiving` 标记。
- **原子替换**：生成目标到 `session.v4.jsonl.zstd.stage-<uuid>`（`wx`）→ 可选备份 → 持久化 `pendingRewrite` → **先把目标移开**为 `.orig-<epochMs>`，再把 stage 更名为目标（不使用覆盖式 rename）→ 写后校验 → 清理 `.orig` → 提交 record。失败路径清理 stage/备份并回滚。
- **写后校验**：优先用 `ctx.get("sessionData")?.open(id, {mode:"read"})`，否则回退 `sessionPersistence.open(id, "read")`；断言 header id/version、事件结构、摘要/标题、`plugin:` 记录可读与明文哈希。校验失败 → 把目标移为 `.corrupt-<epochMs>`、把 `.orig` 换回、删除 corrupt、清理 stage/备份、record 置 `failed`（`VALIDATION_FAILED`）；回滚失败则保留 `pendingRewrite` 并阻断该会话（`RECOVERY_REQUIRED`）。
- **官方读取器校验**：测试用 `@deepseek-ai/dsh-session-persistence-jsonl@0.4.0-rc.1` + format catalog 对 L1 与摘要日志严格校验（当前格式版本）；真实宿主内的打开/恢复/列表/渲染未实测（见 [11. 已知限制与未验证项](#11-已知限制与未验证项)）。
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
- **版本与平台**：仅支持 v4 zstd JSONL 会话；`formatStatus` 为 `migration-required` 的会话跳过；仅在 DSH 0.4.0-rc.1 / Node 24.21.0 基线上设计并验证；Windows 未实测（不使用覆盖式 rename，失败即回滚/fail-closed；杀毒软件或句柄占用可能导致失败）；DSH 版本漂移（帧规则、私有 API）需回归（见 [11. 已知限制与未验证项](#11-已知限制与未验证项)）。
- **所有者可见**：路由仅 owner 可达；`skipped.detail` 与 job error 可能包含本机路径或 provider 原始消息，分享日志前请脱敏。

## 9. 状态与恢复限制

- **主恢复依据**：插件 storageDomain state（`<DSH_HOME>/storages/archive_compression_v1.json`）。日志内 `plugin:archive-compression/digest` 记录仅在当前格式版本可用（官方实践：`plugin:` 记录在格式迁移时仅 best-effort 保留）；state 丢失且该记录被迁移丢弃时，会话按 `initial` 重新摘要（无数据损坏，除重新调用 AI 与重新计费外无额外损失）。
- **L1 无 plugin record**：L1 无损重封装不写插件记录。state 丢失后重新扫描会再次做 L1 无损重封装；若字节不变则 `NO_GAIN`，不会重复写盘。
- **state 丢失时的展示限制**：`status` 不依据会话日志判断压缩状态；state 丢失后，明细在重新处理/状态重建前会显示「未处理」。标题优先从 DSH `title` 投影缓存读取，缓存缺失时 `status` 显示「未命名会话」（不读日志，避免阻塞主线程）；`scan` 与会话明细仍可读取日志标题。`scan` 仍可只读恢复（当前格式版本、plugin record 存在时）并判 `UP_TO_DATE`，且不写 state。
- **恢复时机**：pendingRewrite 的启动/运行前对账（A–D 分支）与 pendingRestore 的恢复前对账均只在插件启动或无活动 job 的空闲时刻执行；繁忙或被 409 拒绝的请求不执行恢复、不改动活动 job。
- **pendingRestore**：恢复备份的换名前/提交前失败可能留下 `pendingRestore`；下次启动/运行前 `recoverPendingRestore` 按 A（目标已是备份内容，清理 stage/rollback 并删除压缩记录）/ B（回滚到压缩日志，清除 pendingRestore）/ D（无法判定，保留现场并记 `RECOVERY_REQUIRED`）处理。存在 `pendingRestore` 时新的恢复请求返回 409 `RECOVERY_REQUIRED`。
- **恢复路径白名单**：恢复前校验 target/backup/rollback/stage/corrupt 的路径与所属 sessionId（见 [8. 安全写入与恢复](#8-安全写入与恢复)）；不满足时走分支 D（不触碰、不 unlink），保留 `pendingRewrite`，该会话在扫描中为 `RECOVERY_REQUIRED`，等待人工或后续修复。
- **陈旧 `running` job（F-11）**：极端情况下 state 中残留 `job.state="running"` 会使 runner 持续判忙，直到重启；见 11 节第 14 项。
- **含冒号 sessionId（S-P2-9）**：DSH 把 `:` 编码为 `~003A` 作为物理目录名，崩溃恢复白名单按 `sessionId` 比较时判为分支 D，安全但不会自动恢复；见 11 节第 15 项。
- **手动修复**：若某会话长期处于 `RECOVERY_REQUIRED`，请在保留现场（含 `.orig-*`/`.stage-*` 文件与 `pendingRewrite` 状态）的前提下提交 issue；不要手工删除 `.orig-*`/`.stage-*` 文件，除非确认原始日志已安全备份。

## 10. 架构与接口

### 10.1 模块与目录布局

| 位置 | 内容 |
|---|---|
| `src/`（18 个文件） | Host 16 个模块（`index`、`contracts`、`policy`、`state`、`scanner`、`digest`、`session-evidence`、`evidence`、`text`、`usage`、`llm`、`compressor`、`projection`、`session-log`、`auto-archive`、`routes`）+ Client 2 个文件（`client.tsx`、`client-logic.ts`） |
| `lib/`（17 个文件，已提交） | 构建产物：Host 16 个 `.js` + `client.js` |
| `locale/`（2） | `zh.json`、`en.json`（中文为主，en 为最小镜像，键集合一致） |
| `scripts/`（2） | `build.mjs`（esbuild 构建并原子发布 `lib/`）、`check-package.mjs`（33 项包检查） |
| `test/`（28 个受跟踪文件） | 20 个 `*.test.mjs` + `test/types/contracts.ts` + 7 个 helper（含 `synthetic-corpus.mjs`） |
| 根目录 | `package.json`、`cordis.patch.yml`、`tsconfig.json`、`pnpm-workspace.yaml`、`pnpm-lock.yaml`、`icon.svg`、`README.md`、`LICENSE`、`NOTICE`；`screenshots.json` 与 `docs/screenshots/` 供插件市场展示（不进入 npm 包） |

- **Host**：`src/index.ts` 导出命名导出 `Config`（4 个 volatile 字段）、`inject = ["storageDomain", "connection"]` 与 async `apply`。入口**不能导出 `default`**：DSH 的 Cordis 加载器 `unwrapExports` 会在存在 `default` 时只使用 `default`，丢弃 `inject`/`Config`/`name`，导致实际运行时注入缺失（`cannot get property "connection" without inject`）并让启动失败。`apply` 先 `await storageDomain.open(...)`，成功后注册 6 条路由、事件监听与定时器；open 失败会记录 `STATE_DOMAIN_OPEN_FAILED`，路由仍注册但所有 API 返回 500（fail-closed）。
- **Client**：`src/client.tsx` 注册 `settings.section`（id `archive-compression`，order 60）与 `settings.section.icon`，并注册全局入口 `sidebar.panellist`（id `archive-compression`，order 5）和对应主面板 `main`（key `archive-compression`）；两个入口复用同一个 `ArchiveCompressionPage`。组件通过 `configForms.get("archive-compression")` 读写设置。`src/client-logic.ts` 承载纯逻辑、`createFetchJson` 与页面控制器（加载、扫描、确认、轮询、设置、摘要、错误态）。Client 包运行时只 require `react`/`react/jsx-runtime`，不 import 任何 `@deepseek-ai/dsh-client-*` 运行时模块。
- **共享契约**：`src/contracts.ts` 是 DTO、API 路径、错误码、常量与字面量的唯一来源（含 `@deepseek-ai/dsh-llm/types` 的类型增强）。
- **抽取/预算分层**：`text.ts` 只做纯文本；`session-evidence.ts` 懂 DSH 事件与工具参数形状；`evidence.ts` 只做候选优先级与字符预算选择；`digest.ts` 只保留分块、提示词与输出解析，并 re-export 旧抽取 API 以兼容旧调用；`usage.ts` 只做 token 用量归一化、聚合与持久化校验。`scripts/build.mjs` 自动发现 Host 入口（排除 `client*`），避免新增模块漏登记。

### 10.2 存储域与备份

- **state**：`storageDomain` 的 global 单文档，域 `archive_compression_v1`（version 1），落盘于 `<DSH_HOME>/storages/archive_compression_v1.json`。文档包含 `records`（按 `sessionId`）、`cooldowns`、`job`、`pendingRewrite`、`pendingRestore`、`lastSweepAt`、`lastAutoArchiveAt`、`lastSweepSummary`（最近一轮自动归档的归档数/跳过数/跳过原因计数/中止原因/来源，可空）。所有 record 与摘要共用一个 JSON 文档：会话数很多（千级）时文件可能达到数 MB、写放大明显（v1 接受，见 [11. 已知限制与未验证项](#11-已知限制与未验证项)）。
- **备份**（仅 `backupMode="keep"`）：`<DSH_HOME>/archive-compression/backups/<sessionId>/<epochMs>-<uuid8>.jsonl.zstd`；目录 `0700`、文件 `0600`。记录中保存 `backupPath`、`backupFileBytes` 与 `backupPlainHash`；同一内容链的后续 rebucket/强制重摘要沿用最早备份，不覆盖；恢复成功后备份保留。
- **会话日志**：`<DSH_HOME>/sessions/<project>/<sessionId>/session.v4.jsonl.zstd`（由 DSH 拥有；插件只重写其中已归档的 v4 日志）。

### 10.3 API 路由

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

### 10.4 Config 默认值

| 字段 | 类型 / 枚举 | 默认值 |
|---|---|---|
| `autoArchiveDays` | `0 \| 3 \| 5 \| 7 \| 15 \| 30` | `0`（永久不自动归档） |
| `compressionEnabled` | boolean | `true` |
| `autoCompress` | boolean | `false` |
| `backupMode` | `"none" \| "keep"` | `"none"` |

字段均为 volatile，由 DSH 设置表单持久化；Host 侧用 `schemastery` 校验并拒绝非法写入，Client 侧非法值回落默认值并显示「配置值无效，已按默认值显示」。

## 11. 已知限制与未验证项

先看与「能不能放心用」最相关的几条：

| 领域 | 当前状态 | 影响 |
|---|---|---|
| 不可逆 | L2–L5 用摘要替换原文；默认 `backupMode="none"` 不备份 | 首次使用前设 `keep` 或自行备份 |
| 真实 Desktop 验收 | 0.2.2 安装/重启/界面复核未完成 | 界面与恢复流程目前由 stub + 单测 + 无头 Chrome 覆盖 |
| 真实 AI 调用 | 单会话只读对照已完成；未重跑 0.2.0 完整 Host 链路 | 摘要质量不是对所有会话的召回保证 |
| 自动归档 | 仅合成会话 + fake timer/registry；未真机验证 | 真机闲置/保护行为待验证 |
| Windows / Node 22 | 未实测 | zstd 自检不支持会禁用；原子换名/chmod 语义可能有差异 |
| 私有 API | 投影缓存失效依赖 `sessionProjectionCache.requireTable().delete(id)` | DSH 升级可能失效，可自愈为短暂陈旧 |
| 安全边界 | symlink/TOCTOU、解压无上限、prompt 注入、错误详情含路径 | 依赖本机权限边界；分享日志前脱敏 |
| 供应链 | `minimumReleaseAge: 0` 与部分 `^` devDeps | 发布前建议审计/收紧 |

详细条目：

1. **真实 AI 调用：模型路径与结构化预处理已验证；0.2.0 真实 Desktop 安装后的复核仍待完成**：在开发环境用当前默认模型路由（最低 reasoning effort `off`）对一个约 848 KB / 884 事件 / 抽取输入约 6.5 万字符的真实归档会话做了只读对照，只新增一次调用。0.2.0 新抽取在 40,000 字符预算内发送 39,901 字符、1 次调用，total 17,122（0.1.4 旧抽取 total 27,815，降低约 38.4%）；`maxTokens` 仍为 6,144，实际 completion 907，说明它只是安全上限。两次摘要都保留了核心根因、关键版本标识、日志解码失败后的时间窗选择、问题归因与外部供给结论、修复方向、关键文件与未完成事项；新摘要 facts 6/decisions 4/files 6/openItems 3，preferences 从 3 条变为 1 条（部分流程约束未再以 preferences 重现，相关术语仍在最终答复和选中证据中）。这是一次会话、一次新调用的受控对照，不是对所有会话的召回保证。完整数字见 [附录 A](#附录-a真实-ai-调用对照记录)。
   - 新调用使用只读验证脚本调用生产 `generateDigest`，token 由脚本按 DSH `TokenUsage` 形状回报；**未**重新跑 0.2.0 的真实 Host 完整安装/重启/UI 链路。此前 0.1.4 的隔离 Host 完整流程（扫描→压缩→写回→读取，848,850 B → 3,392 B）仍有效。真实 Desktop profile 与真实目标会话未被改动。
   - P0 的用量归一化/聚合、失败保留、state/plugin-log 持久化、UI 展示与预算选择均有自动化测试覆盖。`probeLlmStatus` 仍只解析路由，**不验证凭证/额度/真实输出**（`callVerified` 始终为 false）；带 `llmMode:"fake"` 的合成结果不得当作真实效果。L1 无损重封装已在真实样本副本上实测文件字节下降 33.90% / 44.22% / 44.42%（`aiCalls=0`，明文 sha256 不变，官方读取器校验通过）。
2. **真实 Desktop 宿主/UI 验收**：0.1.4 已在隔离 DSH web profile 的真实 Host 走通扫描/运行/写回/读取 API；0.2.0 已安装到当前用户 Desktop profile，实测发现「查看摘要」点击后没有可见反馈：页面未把 `state` 传给会话明细（按钮无「读取中…」/禁用反馈），且摘要内容只渲染在长页面最末尾，被滚动容器挡在可视区之外。0.2.1 修复为：会话明细接入页面状态，摘要改为挂到 `document.body` 的全屏浮层弹窗（固定定位、遮罩/Esc 关闭）；0.2.2 进一步优化弹窗排版（固定头部/滚动主体/固定底部操作栏、概要胶囊、摘要引用块、列表卡片网格、处理链条带）与会话明细/压缩预览的长文本与窄容器布局（窄宽度卡片式行、宽表格横向滚动、任意处换行、按钮不换行）。构建后的客户端已在无头 Chrome + 模块加载器 stub 下验证：点击后按钮显示「读取中…」并禁用 → 弹窗以 `position: fixed` 出现在视口内、摘要正文可见 → 遮罩与 Esc 均可关闭；并在 612px/1008px 视口（约对应设置面板与主面板宽度）用超长标题与无空格长 ID 截图核对了卡片/表格布局。**0.2.2 在真实 DSH Desktop 页面内的安装/重启/界面复核仍待完成**；恢复备份、强制重摘要、自动归档检查等流程仍由 fake host/client 测试覆盖。最小摘要日志已用官方 `@deepseek-ai/dsh-session-persistence-jsonl@0.4.0-rc.1` + format catalog 离线校验。仓库内的市场截图同样是构建后的真实客户端 + 合成示例数据在无头 Chrome 中渲染（脚本不入库），不含真实对话。
3. **投影缓存私有 API**：缓存失效依赖 `sessionProjectionCache.requireTable().delete(id)`（TS-private，0.4.0-rc.1 可用）；失效失败时降级为缓存短暂陈旧并记录 warning，随后 `cache.write` 重建，revision 变化可自愈。
4. **搜索索引短期陈旧**：sqlite 搜索索引在会话日志被外部改写后按自身刷新周期对账，短期内可能返回旧内容；无公开 reconcile API，不阻断压缩。
5. **Windows 未实测**：Windows 上的原子换名/杀毒软件占用未实测；协议避免覆盖式 rename，失败即回滚/fail-closed；chmod 语义可能不同。
6. **Node 22 zstd 未实测**：本环境运行 Node 24.21.0；Node 22 的 `node:zlib` zstd 未实测。启动时自检 `zstdCompressSync`，不支持则禁用并提示（`RUNTIME_UNSUPPORTED`）；建议 DSH 运行时使用 Node 24.21.0。
7. **自动归档真机未验证**：自动归档仅以合成会话 + fake timer/registry 验证（O6，synthetic + static），未在真实闲置会话上实测；新增的「立即执行一轮自动归档」、`lastSweepSummary` 与跳过原因展示由 fake registry/route 测试覆盖，未在真机验证。请在 DSH 内按 [12. DSH 内验证步骤](#12-dsh-内验证步骤) 手工步骤验证。
8. **无真实 Desktop 页面内的视觉验收**：UI 主要由模块加载器 stub + 静态渲染与控制器单测验证；0.2.2 另用无头 Chrome 对构建产物做了真实 DOM 点击/浮层验证与 612px/1008px 视口截屏核对（stub 数据，脚本不入库），但未在真实 DSH Desktop 页面内做浅色/深色、中英文、焦点与滚动视觉验收。
9. **symlink/TOCTOU**：路径 guard 为词法校验（`isSessionLogPath`），不调用 `realpath`/`lstat` 拒绝 symlink，也不使用 `O_NOFOLLOW`；对 `<DSH_HOME>/sessions/` 有写权限的同机攻击者理论上可放置指向外部文件的 symlink。v1 依赖会话目录的本地权限边界。
10. **解压无输出/帧数上限**：`decodeSessionLog` 对整文件解压，无输出字节上限/帧数上限；超大或高压缩比日志在 `scan`/运行前校验、或会话明细的标题缓存缺失兜底时可能占用大量内存/主线程（本地 DoS 风险，需会话日志写权限或异常大的历史会话）。`GET /status` 不读/不解压会话日志，只使用投影缓存与 `persistence.stat`。
11. **prompt 注入**：会话内容中的恶意工具输出可能影响摘要字段；摘要是模型生成的，**不应被视为用户原始指令**。插件无工具执行能力，输出受 JSON shape/长度/数量限制，但摘要以 `user/message`（`source.kind:"user"`）写回，用户继续该会话时可能在“用户消息”信任层看到被注入内容。
12. **错误详情可见性**：`skipped.detail` 与 job error 可能包含本机路径或 provider 原始消息；路由仅 owner 可达，分享日志前请脱敏。500 响应已改为通用文案（`状态存储不可用`/`内部错误`），详细错误只写本地 logger。
13. **供应链**：`pnpm-workspace.yaml` 中 `minimumReleaseAge: 0` 与部分 `^` 范围 devDeps 与参考先例一致；lockfile 固定版本与完整性，无运行时依赖；发布前建议设置依赖冷静期/改为精确版本并做依赖审计。
14. **F-11 陈旧 `running` job**：若最终 job 持久化写失败被吞、或启动恢复本身失败，state 中 `job.state === "running"` 的陈旧记录会让 `isRunning()` 把进程内无活动任务的 runner 判忙，空闲的 `POST /run` 返回 409、自动周期跳过，直到重启（`apply` 时 `recoverInterruptedJob`）解除；触发条件罕见，v1 接受并披露。
15. **S-P2-9 含冒号 sessionId 的恢复边角**：DSH 把合法 sessionId 中的 `:` 编码为 `~003A` 作为物理会话目录名，恢复白名单的「父目录 basename === sessionId」校验因此不成立，使该会话的 `pendingRewrite` 在崩溃恢复中判为分支 D（不触碰、保留 pendingRewrite）——安全但不会自动恢复，需人工处理（非安全绕过）。
16. **摘要输入预算与裁剪（已披露）**：默认在 40,000 字符预算内按价值选择候选，硬上限 96,000；超预算时低优先级工具证据会被省略，单个候选放不下时跳过，不做部分截断。用户消息、最终答复、错误/测试、写改等已优先，但若这些高价值候选本身就超过预算，仍可能丢失部分内容。预算按字符而非 token（DSH 模型 API 不暴露 tokenizer），真实 token 用量另行记录。处理记录 `inputMeta` 与摘要弹窗显示抽取/发送字符数、是否裁剪与分块数；仍不能保证任何会话都完整保留所有细节。
17. **pendingRestore 故障注入覆盖有限**：恢复备份失败时写入 `pendingRestore`，并在下次启动/运行前由 `recoverPendingRestore` 按 A/B/D 分支恢复；成功与回滚路径有自动化测试，但 `pendingRestore` 的崩溃现场未做独立故障注入测试。

此外：

- **plugin record 仅 best-effort**：日志内 `plugin:archive-compression/digest` 记录只在当前格式版本可用；DSH 格式迁移可能丢弃。主恢复依据是插件 storageDomain state；state 也丢失时会重新摘要/重做 L1（无数据损坏，除重新调用 AI 外无额外损失）。详见 [9. 状态与恢复限制](#9-状态与恢复限制)。
- **跨版本**：仅在 DSH 0.4.0-rc.1 / Node 24.21.0 基线设计与验证；跨版本格式/API 漂移需要回归（`engines.dsh: ">=0.4.0-rc.1 <0.5.0-0"`）。
- **其它范围限制**：v1 不处理子代理/支线会话；不提供取消运行中 job；job 串行（手动每批最多 200 个会话，自动压缩每轮最多取 25 个候选且跳过失败重试项，自动归档每轮最多 50 个）；不提供云端同步。

## 12. DSH 内验证步骤

### 12.1 真实 AI 调用验证（10 步）

1. 在 DSH Desktop 的 Plugins 页安装本插件（或通过 `plugin_manager` 安装构建后的 `.tgz`；不修改 profile 文件）；启用后打开 **Settings → 归档压缩**。
2. 确认页面「模型路由」显示 `provider/model`（默认取自 DSH 的默认模型，不是硬编码密钥）及 `路由已解析，实际调用在压缩时验证` / `仅已配置，尚未验证路由/凭证`。路由解析失败（例如模型名不存在）时页面会显示失败原因，并在扫描中把 L2–L5 降级为 L1；若未配置默认模型，先在 DSH 设置中配置并确认凭证可用。
3. 选一个已归档且年龄 ≥7 天的会话，点击「扫描预览」，确认该会话为 `digest` 且 `blocked === null`（无模型路由时显示降级 L1 的兜底说明）。
4. 点击「开始压缩」→ 确认面板（隐私、不可逆、数量与输入预算/裁剪提示）→「确认压缩」；观察进度到完成；打开「查看摘要」核对标题、摘要、facts/decisions/files/preferences/openItems，以及输入字符数和 AI token 用量。
5. 在 DSH 会话列表/归档列表中确认条目仍存在、标题正确、可读取；取消归档并打开一次，确认只看到摘要消息（不可逆提示已在确认框展示）。
6. 若失败：查看设置页失败项错误码（`AUTH`/`NO_MODEL_ROUTE`/`RATE_LIMIT`/`TIMEOUT`/`CONTEXT_LIMIT`/`TRUNCATED`/`INVALID_OUTPUT`/`NETWORK`/`EMPTY_RESPONSE`），确认会话日志未改动（再次扫描同会话仍为 `digest` 候选或 `retry`）。
7. 重复点击「扫描预览」：该会话应显示 `UP_TO_DATE`，不调用模型（可观察耗时/日志）。
8. 开启 `autoCompress` 后等待一个周期（或重启后 60s 补扫），确认仅对已归档且符合条件的会话执行，且保护规则生效；若此前有失败记录，确认自动周期不会再次为 `retry` 候选发起调用。
9. 若扫描时未配置模型路由：确认候选不再被阻塞、动作显示为 L1 无损重封装；完成一次后配置模型路由并重新扫描，确认同一会话重新成为 `digest` 候选，可升级为 AI 摘要。
10. 对已完成的摘要会话，在「查看摘要」中点击「强制重新生成 AI 摘要」：确认重新调用模型、压缩链追加 `force`，摘要更新；再次普通扫描应回到 `UP_TO_DATE`。

### 12.2 自动归档手工验证

1. 在设置页把「自动归档」设为「3 天」；建议先保持 `autoCompress` 关闭，以便单独观察归档。
2. 创建一个用于测试的会话（不要使用重要会话），保持其不打开、不运行、不置顶、不收藏，并让它闲置达到 3 天（或使用已经闲置 ≥3 天的测试会话）。
3. 等待下一轮自动周期（插件启动 60 秒后的补扫，或之后每 1 小时一轮），观察该会话在 DSH 归档列表/设置页中被归档；设置页应显示「上次检查」时间、新归档数与跳过原因。
4. 点击「立即执行一轮自动归档」，确认立即执行一轮并刷新检查结果；把「自动归档」设回「永久不自动归档」（0）后，自动周期不再新增归档（手动立即执行会返回 `DISABLED` 并记录检查结果）；可同时验证保护项（运行中/打开中/置顶/收藏/冷却期不归档）。
5. 若 `sessions`/`agents`/收藏服务异常，确认本轮中止（`PROTECTION_UNTRUSTED`/`FAVORITES_UNAVAILABLE`），设置页显示中止原因且没有新归档。

### 12.3 备份恢复验证

1. 压缩前将备份模式设为 `keep`，完成一次 L2–L5 压缩；确认概览出现备份占用，会话明细显示「恢复备份」。
2. 对该会话强制重新生成 AI 摘要，确认仍显示「恢复备份」且备份文件未被新备份覆盖（备份目录中仍保留最早文件）。
3. 点击「恢复备份」并确认；确认会话日志明文恢复为原始内容、压缩记录被清除、备份文件仍保留。
4. 对 `backupMode="none"` 或没有备份的会话调用恢复，确认返回 `NO_BACKUP`；对 live 会话调用恢复，确认返回 `LIVE` 且不写文件。

## 13. 开发、测试与发布

```bash
pnpm install --store-dir ./pnpm-store
pnpm build          # typecheck + build + check-package
pnpm test           # build + node --import tsx --test test/*.test.mjs
pnpm pack:check     # pnpm pack --dry-run
```

- **测试**：`pnpm test` 当前 **256/256 通过**（20 个测试文件；另有编译期类型断言 `test/types/contracts.ts`）。在 `DSH_TEST_CORPUS_ROOT` 指向不存在目录（即没有私有真实语料）时同样 **256/256 通过，0 跳过**（自动使用确定性合成语料）。
- **隔离**：测试通过 `withIsolatedDshHome` 把 `DSH_HOME` 指向 `mkdtemp` 沙盒并恢复；不写入真实 `$DSH_HOME`、profile 或 DSH 安装目录。
- **测试语料**：真实归档样本只在沙盒副本上回放，不随仓库发布（仓库不含测试语料）；回放会断言语料与真实 home 的可写路径未被修改。私有语料（若本地存在）需在 `<CORPUS_ROOT>/archived-activity.json` 提供 S10–S12 的 sessionId/activityAt 映射；该文件不提交，公开仓库只带合成映射。干净克隆缺少 `.swarm/corpus` 时，`test/helpers/corpus.mjs` 会用 `test/helpers/synthetic-corpus.mjs` 生成确定性的 v4 合成语料回退，`corpus-replay` 与 `official-reader` 测试仍执行而非跳过。也可用 `DSH_TEST_CORPUS_ROOT=/tmp/empty pnpm test` 验证该回退。
- **构建约束**：构建代码不 import `@deepseek-ai/dsh-client-*`；Client bundle 运行期只 require `react`/`react/jsx-runtime`/`react-dom`（宿主模块表内置）；`lib/` 是已提交的构建产物，修改 `src/` 后请重新 `pnpm build`。
- **包检查**：`node scripts/check-package.mjs` 当前输出 `check-package: OK（33 项检查）`。
- **类型检查**：`pnpm typecheck`（包含 `test/types/contracts.ts` 的编译期断言）。
- **打包内容**：`pnpm pack --dry-run` 仅包含 `lib/`、`locale/`、`icon.svg`、`cordis.patch.yml`、`README.md`、`LICENSE`、`NOTICE` 与 `package.json`；不包含 `src/`、`test/`、`scripts/`、`docs/`、`screenshots.json`、依赖、构建缓存或过程产物。

## 14. 参考与致谢

| 参考对象 | 许可证 | 借鉴内容（无代码复制；仅设计/API 用法参考） |
|---|---|---|
| `dsh-archive-manager`（`@michengai/dsh-archive-manager` 1.12.2） | Apache-2.0 | 构建流水线先例、设置/路由/隐藏域模式、帧改写先例、保护清单与 24h cooldown 先例、测试 harness 模式 |
| `commit-fusion` skill | 未声明许可证（仅思想参考，不复制代码/文本） | 时间衰减分桶 day/week/month/quarter/year 与桶起点思想 |
| DeepSeek Harness 文档与源码（`@deepseek-ai/dsh` 0.4.0-rc.1） | MIT | 服务契约、格式规则、槽位/路由/LLM API 文档 |
| `dsh-context` 0.101.1 | Apache-2.0 | 仅调研参考（无 LLM 调用；未复制代码） |
| `billion-context` 0.1.219 | MIT | 仅调研参考（上下文窗口元数据/SSE 拦截思路；未复制代码） |
| `dsh-better-sidebar` 0.37.0 | MIT | 仅调研参考（`resolveModelInfo` 最低 effort 用法；未复制代码） |
| `dshmarket` 1.89.1 | MIT | 仅调研参考（`currentSelection` + `stream` 失败处理模板；未复制代码） |

以上参考项目**未复制任何源码或文本**；仅作设计与 API 用法参考。详情见 `NOTICE`。

## 15. 许可证

本项目以 **Apache License 2.0** 授权：见 `LICENSE` 全文与 `NOTICE`（版权与参考声明）。`package.json` 的 `license` 字段为 `"Apache-2.0"`。

## 附录 A：真实 AI 调用对照记录

**环境与样本**：开发环境，当前默认模型路由（最低 reasoning effort `off`），一个约 848 KB / 884 事件 / 抽取输入约 6.5 万字符的真实归档会话；只读对照，只新增一次调用。

| 版本 | 发送字符 | 调用次数 | prompt tokens | completion | total | 耗时 | 缓存命中 |
|---|---|---|---|---|---|---|---|
| 0.1.4 旧抽取 | 64,936 | 1 | 26,394 | 1,421（其中 reasoning 436） | 27,815 | 约 7.9 秒 | 25,600 tokens |
| 0.2.0 新抽取 | 39,901（候选 64,192，默认 40,000 预算内） | 1 | 16,215 | 907 | 17,122 | 约 4.5 秒 | 0 |

- 0.2.0 的 total 比 0.1.4 降低约 38.4%；`maxTokens` 为 6,144，实际 completion 907，说明它只是安全上限。
- 质量：两次摘要都保留了核心根因、关键版本标识、日志解码失败后的时间窗选择、问题归因与外部供给结论、修复方向、关键文件与未完成事项；新摘要 facts 6/decisions 4/files 6/openItems 3。preferences 从 3 条变为 1 条：部分流程约束未再以 preferences 重现（相关术语仍在最终答复和选中证据中）。这是一次会话、一次新调用的受控对照，不是对所有会话的召回保证。
- 新调用使用只读验证脚本调用生产 `generateDigest`，token 由脚本按 DSH `TokenUsage` 形状回报；未重新跑 0.2.0 的真实 Host 完整安装/重启/UI 链路。此前 0.1.4 的隔离 Host 完整流程（扫描→压缩→写回→读取，848,850 B → 3,392 B）仍有效。真实 Desktop profile 与真实目标会话未被改动。
- L1 无损重封装已在真实样本副本上实测文件字节下降 33.90% / 44.22% / 44.42%（`aiCalls=0`，明文 sha256 不变，官方读取器校验通过）。


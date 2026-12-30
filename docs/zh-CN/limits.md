# 已知限制与未验证项

> 文档：[README 中文](../../README.zh-CN.md) · [English](../en/limits.md) · [简体中文](limits.md)

先看与「能不能放心用」最相关的几条：

| 领域 | 当前状态 | 影响 |
|---|---|---|
| 不可逆 | L2–L5 用摘要替换原文；默认 `backupMode="none"` 不备份 | 首次使用前设 `keep` 或自行备份 |
| 真实 Desktop 验收 | 0.3.0 安装/重启/界面复核未完成 | 界面与恢复流程目前由自动化测试 + stub + 无头 Chrome 覆盖 |
| 真实 AI 调用 | 0.2.0 完成单会话只读对照；0.3.0 未重跑完整 Host 链路 | 摘要质量不是对所有会话的召回保证 |
| 自动归档 | 仅合成会话 + fake timer/registry；未真机验证 | 真机闲置/保护行为待验证 |
| Windows / Node 22 | 未实测 | zstd 自检不支持会禁用；原子换名/chmod 语义可能有差异 |
| 私有 API | 投影缓存失效依赖 `sessionProjectionCache.requireTable().delete(id)` | DSH 升级可能失效，可自愈为短暂陈旧 |
| 安全边界 | symlink/TOCTOU、解压无上限、prompt 注入、错误详情含路径 | 依赖本机权限边界；分享日志前脱敏 |
| 供应链 | `minimumReleaseAge: 0` 与部分 `^` devDeps | 发布前建议审计/收紧 |

详细条目：

1. **真实 AI 调用：模型路径与结构化预处理已验证；0.2.0 真实 Desktop 安装后的复核仍待完成**：在开发环境用当前默认模型路由（最低 reasoning effort `off`）对一个约 848 KB / 884 事件 / 抽取输入约 6.5 万字符的真实归档会话做了只读对照，只新增一次调用。0.2.0 新抽取在 40,000 字符预算内发送 39,901 字符、1 次调用，total 17,122（0.1.4 旧抽取 total 27,815，降低约 38.4%）；`maxTokens` 仍为 6,144，实际 completion 907，说明它只是安全上限。两次摘要都保留了核心根因、关键版本标识、日志解码失败后的时间窗选择、问题归因与外部供给结论、修复方向、关键文件与未完成事项；新摘要 facts 6/decisions 4/files 6/openItems 3，preferences 从 3 条变为 1 条（部分流程约束未再以 preferences 重现，相关术语仍在最终答复和选中证据中）。这是一次会话、一次新调用的受控对照，不是对所有会话的召回保证。完整数字见 [附录 A](appendix-a.md)。
   - 新调用使用只读验证脚本调用生产 `generateDigest`，token 由脚本按 DSH `TokenUsage` 形状回报；**未**重新跑 0.2.0 的真实 Host 完整安装/重启/UI 链路。此前 0.1.4 的隔离 Host 完整流程（扫描→压缩→写回→读取，848,850 B → 3,392 B）仍有效。真实 Desktop profile 与真实目标会话未被改动。
   - P0 的用量归一化/聚合、失败保留、state/plugin-log 持久化、UI 展示与预算选择均有自动化测试覆盖。`probeLlmStatus` 仍只解析路由，**不验证凭证/额度/真实输出**（`callVerified` 始终为 false）；带 `llmMode:"fake"` 的合成结果不得当作真实效果。L1 无损重封装已在真实样本副本上实测文件字节下降 33.90% / 44.22% / 44.42%（`aiCalls=0`，明文 sha256 不变，官方读取器校验通过）。
2. **真实 Desktop 宿主/UI 验收**：0.1.4 已在隔离 DSH web profile 的真实 Host 走通扫描/运行/写回/读取 API；0.2.0 已安装到当前用户 Desktop profile，实测发现「查看摘要」点击后没有可见反馈：页面未把 `state` 传给会话明细（按钮无「读取中…」/禁用反馈），且摘要内容只渲染在长页面最末尾，被滚动容器挡在可视区之外。0.2.1 修复为：会话明细接入页面状态，摘要改为挂到 `document.body` 的全屏浮层弹窗（固定定位、遮罩/Esc 关闭）；0.2.2 进一步优化弹窗排版（固定头部/滚动主体/固定底部操作栏、概要胶囊、摘要引用块、列表卡片网格、处理链条带）与会话明细/压缩预览的长文本与窄容器布局（窄宽度卡片式行、宽表格横向滚动、任意处换行、按钮不换行）。构建后的客户端已在无头 Chrome + 模块加载器 stub 下验证：点击后按钮显示「读取中…」并禁用 → 弹窗以 `position: fixed` 出现在视口内、摘要正文可见 → 遮罩与 Esc 均可关闭；并在 612px/1008px 视口（约对应设置面板与主面板宽度）用超长标题与无空格长 ID 截图核对了卡片/表格布局。0.3.0 将页面重构为「概览 / 压缩 / 会话明细 / 设置」四个标签页、设置分组卡片、会话搜索/筛选/折叠与每桶 10 条上限，并加入 zh/en/ja 三语界面与本地化插件元数据；这些改动由自动化测试与无头 Chrome（stub 数据）覆盖，**0.3.0 在真实 DSH Desktop 页面内的安装/重启/界面复核仍待完成**；恢复备份、强制重摘要、自动归档检查等流程仍由 fake host/client 测试覆盖。最小摘要日志已用官方 `@deepseek-ai/dsh-session-persistence-jsonl@0.4.0-rc.1` + format catalog 离线校验。仓库内的市场截图同样是构建后的真实客户端 + 合成示例数据在无头 Chrome 中渲染（脚本不入库），不含真实对话。
3. **投影缓存私有 API**：缓存失效依赖 `sessionProjectionCache.requireTable().delete(id)`（TS-private，0.4.0-rc.1 可用）；失效失败时降级为缓存短暂陈旧并记录 warning，随后 `cache.write` 重建，revision 变化可自愈。
4. **搜索索引短期陈旧**：sqlite 搜索索引在会话日志被外部改写后按自身刷新周期对账，短期内可能返回旧内容；无公开 reconcile API，不阻断压缩。
5. **Windows 未实测**：Windows 上的原子换名/杀毒软件占用未实测；协议避免覆盖式 rename，失败即回滚/fail-closed；chmod 语义可能不同。
6. **Node 22 zstd 未实测**：本环境运行 Node 24.21.0；Node 22 的 `node:zlib` zstd 未实测。启动时自检 `zstdCompressSync`，不支持则禁用并提示（`RUNTIME_UNSUPPORTED`）；建议 DSH 运行时使用 Node 24.21.0。
7. **自动归档真机未验证**：自动归档仅以合成会话 + fake timer/registry 验证（O6，synthetic + static），未在真实闲置会话上实测；新增的「立即执行一轮自动归档」、`lastSweepSummary` 与跳过原因展示由 fake registry/route 测试覆盖，未在真机验证。请在 DSH 内按 [DSH 内验证步骤](verification.md) 手工步骤验证。
8. **无真实 Desktop 页面内的视觉验收**：UI 主要由模块加载器 stub + 静态渲染与控制器单测验证；0.2.2 另用无头 Chrome 对构建产物做了真实 DOM 点击/浮层验证与 612px/1008px 视口截屏核对（stub 数据，脚本不入库）；0.3.0 另在无头 Chrome 中检查了标签页切换、设置两列分组、会话筛选/折叠、摘要弹窗以及英文/日文界面布局，并重拍了 `docs/screenshots/`。但未在真实 DSH Desktop 页面内做浅色/深色、焦点与滚动视觉验收。
9. **symlink/TOCTOU**：路径 guard 为词法校验（`isSessionLogPath`），不调用 `realpath`/`lstat` 拒绝 symlink，也不使用 `O_NOFOLLOW`；对 `<DSH_HOME>/sessions/` 有写权限的同机攻击者理论上可放置指向外部文件的 symlink。v1 依赖会话目录的本地权限边界。
10. **解压无输出/帧数上限**：`decodeSessionLog` 对整文件解压，无输出字节上限/帧数上限；超大或高压缩比日志在 `scan`/运行前校验、或会话明细的标题缓存缺失兜底时可能占用大量内存/主线程（本地 DoS 风险，需会话日志写权限或异常大的历史会话）。`GET /status` 不读/不解压会话日志，只使用投影缓存与 `persistence.stat`。
11. **prompt 注入**：会话内容中的恶意工具输出可能影响摘要字段；摘要是模型生成的，**不应被视为用户原始指令**。插件无工具执行能力，输出受 JSON shape/长度/数量限制，但摘要以 `user/message`（`source.kind:"user"`）写回，用户继续该会话时可能在“用户消息”信任层看到被注入内容。
12. **错误详情可见性**：`skipped.detail` 与 job error 可能包含本机路径或 provider 原始消息；路由仅 owner 可达，分享日志前请脱敏。500 响应已改为通用文案（`状态存储不可用`/`内部错误`），详细错误只写本地 logger。
13. **供应链**：`pnpm-workspace.yaml` 中 `minimumReleaseAge: 0` 与部分 `^` 范围 devDeps 与参考先例一致；lockfile 固定版本与完整性，无运行时依赖；发布前建议设置依赖冷静期/改为精确版本并做依赖审计。
14. **F-11 陈旧 `running` job**：若最终 job 持久化写失败被吞、或启动恢复本身失败，state 中 `job.state === "running"` 的陈旧记录会让 `isRunning()` 把进程内无活动任务的 runner 判忙，空闲的 `POST /run` 返回 409、自动周期跳过，直到重启（`apply` 时 `recoverInterruptedJob`）解除；触发条件罕见，v1 接受并披露。
15. **S-P2-9 含冒号 sessionId 的恢复边角**：DSH 把合法 sessionId 中的 `:` 编码为 `~003A` 作为物理会话目录名，恢复白名单的「父目录 basename === sessionId」校验因此不成立，使该会话的 `pendingRewrite` 在崩溃恢复中判为分支 D（不触碰、保留 pendingRewrite）——安全但不会自动恢复，需人工处理（非安全绕过）。
16. **摘要输入预算与裁剪（已披露）**：默认在 40,000 字符预算内按价值选择候选，硬上限 96,000；超预算时低优先级工具证据会被省略，单个候选放不下时跳过，不做部分截断。用户消息、最终答复、错误/测试、写改等已优先，但若这些高价值候选本身就超过预算，仍可能丢失部分内容。预算按字符而非 token（DSH 模型 API 不暴露 tokenizer），真实 token 用量另行记录。处理记录 `inputMeta` 与摘要弹窗显示抽取/发送字符数、是否裁剪与分块数；仍不能保证任何会话都完整保留所有细节。
17. **pendingRestore 故障注入覆盖有限**：恢复备份失败时写入 `pendingRestore`，并在下次启动/运行前由 `recoverPendingRestore` 按 A/B/D 分支恢复；成功与回滚路径有自动化测试，但 `pendingRestore` 的崩溃现场未做独立故障注入测试。

18. **多语言边界**：插件界面与元数据支持 zh/en/ja；选择其他 DSH 语言时插件界面回退英文。Host 返回的原始 `message`（例如 `PLAN_CHANGED` 的服务端文案）仍为源语言；控制器内部生成的状态提示/错误通过 key 本地化。详细参考文档目前提供 English 与简体中文；首页 README、插件元数据与 DETAIL 文档提供 English、简体中文、日本語 三语。

此外：

- **plugin record 仅 best-effort**：日志内 `plugin:archive-compression/digest` 记录只在当前格式版本可用；DSH 格式迁移可能丢弃。主恢复依据是插件 storageDomain state；state 也丢失时会重新摘要/重做 L1（无数据损坏，除重新调用 AI 外无额外损失）。详见 [状态与恢复限制](recovery.md)。
- **跨版本**：仅在 DSH 0.4.0-rc.1 / Node 24.21.0 基线设计与验证；跨版本格式/API 漂移需要回归（`engines.dsh: ">=0.4.0-rc.1 <0.5.0-0"`）。
- **其它范围限制**：v1 不处理子代理/支线会话；不提供取消运行中 job；job 串行（手动每批最多 200 个会话，自动压缩每轮最多取 25 个候选且跳过失败重试项，自动归档每轮最多 50 个）；不提供云端同步。

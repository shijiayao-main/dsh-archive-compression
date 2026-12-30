# AI 摘要

> 文档：[README 中文](../../README.zh-CN.md) · [English](../en/ai-digest.md) · [简体中文](ai-digest.md)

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
- **真实调用验证**：已在开发环境用当前默认模型路由完成真实模型调用的只读验证，并在隔离 DSH web Host 中对真实归档会话副本走通「扫描 → 压缩 → 写回 → 读取」；详见 [已知限制与未验证项](limits.md) 与 [附录 A](appendix-a.md)。真实 DSH Desktop profile 的安装/重启与页面验收仍需按 [DSH 内验证步骤](verification.md) 执行。

**失败码速查**：`NO_LLM_SERVICE`、`NO_MODEL_ROUTE`、`AUTH`、`RATE_LIMIT`、`TIMEOUT`、`CONTEXT_LIMIT`、`TRUNCATED`、`EMPTY_RESPONSE`、`INVALID_OUTPUT`、`NETWORK`、`ABORTED`。

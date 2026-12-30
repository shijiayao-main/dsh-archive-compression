# 隐私与数据流

> 文档：[README 中文](../../README.zh-CN.md) · [English](../en/privacy.md) · [简体中文](privacy.md)

本节说明 L2–L5 AI 摘要涉及的数据流；L1 无损重封装不调用模型、不发送任何内容。

- **发送内容类别**：L2–L5 摘要时，发送结构化抽取后的**单会话**内容：用户消息文本（≤4,000 字符/条）；助手中间消息（≤2,000）与每轮最终答复（≤4,000）；工具证据按工具类型摘要（bash 描述/命令与结果关键行；read 路径、行号/语言与 ≤180 字符片段；write/edit 路径、长度与 diff 数；skill 名称；未知工具名称、截断参数与结果摘要）。`tool/result` 不以原始全文发送；超过 40,000 字符预算的候选不会发送。不发送其它会话/其它项目内容、不发送插件 state、不发送凭证；不发送会话头以外的元数据（进入提示词的最小元数据仅含项目标题、会话标题、归档时间与当前级别）。token 用量仅用于本地记录与展示，不发送给模型。
- **发送目标**：仅发送给用户在 DSH 中配置的默认模型路由 `provider/model`（`agentDefaultModel.currentSelection()`，经官方 `llm` 服务适配器）；不向其它第三方、其它网络端点或遥测服务发送任何数据；插件不建立自有网络连接。
- **密钥**：插件不读取、不保存、不记录 API key/令牌；凭证完全由 DSH 模型适配器解析。
- **本地写入**：摘要日志仅写本地 `<DSH_HOME>/sessions/...`；备份（若启用）仅写本地 `<DSH_HOME>/archive-compression/backups/`；插件 state 仅写 `<DSH_HOME>/storages/archive_compression_v1.json`。
- **关闭方式**：
  - `compressionEnabled=false` 时不发起任何模型调用：scan 返回 `disabled`、手动 run 被拒（409 `DISABLED`）、auto 周期不压缩。
  - `autoCompress=false`（默认）仅禁用**自动**压缩周期；用户经「扫描预览 → 确认 → 开始压缩」的**手动 run 仍会发送**抽取内容（ConfirmPanel 有隐私提示）。
- 自动压缩开关旁固定提示原文：`开启后，自动压缩周期会把抽取后的会话内容发送给你在 DSH 中配置的模型路由。`

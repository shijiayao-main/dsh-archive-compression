# dsh-archive-compression

[English](README.md) | [简体中文](README.zh-CN.md) | [日本語](README.ja.md)

**按「项目 + 时间桶」压缩已归档的 DeepSeek Harness（DSH）会话。** 1–7 天做 L1 无损重封装，7 天起生成 L2–L5 AI 摘要，可在闲置 3/5/7/15/30 天后自动归档。不删除任何会话、不跨项目合桶，只处理已归档且非活跃的会话。

![归档压缩概览](docs/screenshots/overview.png)

> **不可逆与隐私**：L2–L5 会用 AI 摘要替换归档会话中的原始消息。默认 `backupMode="none"` 不保留备份，压缩后无法恢复；首次使用建议设为 `keep`，保留同一内容链的最早备份并在页面「恢复备份」。L2–L5 会把抽取后的单会话内容发送给你在 DSH 中配置的模型路由；L1 不调用模型。详见 [隐私与数据流](docs/zh-CN/privacy.md) · [安全写入与恢复](docs/zh-CN/recovery.md)。

## 它做什么

- **L1 无损重封装（1–7 天）**：明文 JSONL 逐字节不变，只把 zstd 帧重排为「header 单行帧 + 事件帧」两帧，降低磁盘占用。
- **L2–L5 AI 摘要（7 天起，按周/月/季/年分桶）**：用结构化摘要（标题、摘要、要点、决策、涉及文件、偏好、未完成）替换原始消息；越久远级别越高、输出越短。
- **自动归档（默认关闭）**：闲置 3/5/7/15/30 天后，通过 DSH 官方归档能力把会话移出活跃列表，可衔接自动压缩。
- **看得见的结果**：页面显示归档占用、压缩前占用、已节省（拆分为无损重封装 / AI 摘要）和备份占用；可查看摘要、强制重新生成、恢复备份。

不做什么：不删除会话；不绕过 DSH 归档；不跨项目合桶；v1 不处理子代理/支线会话；不提供取消运行中 job；不提供云端同步。

## 安装与启用

- **插件市场或 GitHub 源码**：在 DSH Desktop 打开 **Plugins → Plugin Market**，搜索「归档压缩」（Archive compression / 歸檔壓縮 / アーカイブ圧縮）；或执行 `dsh plugin add github:shijiayao-main/dsh-archive-compression`。如果 DSH Desktop 使用的 profile 不同，加 `--profile <name>`。
- **本地 `.tgz`**：在 Plugins 页安装构建后的包，或通过 `plugin_manager` 安装。构建命令：`pnpm install --store-dir ./pnpm-store && pnpm build && pnpm pack`。
- 安装或更新后请**完全退出并重新打开 DSH Desktop**；只刷新页面可能仍在用旧前端模块。页面标题旁的版本号显示当前前端构建。
- 打开 **Settings → 归档压缩**，或点击侧栏的「归档压缩」入口。

环境要求：DSH `0.4.0-rc.1` 基线（`engines.dsh: ">=0.4.0-rc.1 <0.5.0-0"`）、Node.js `^22.19.0 || >=24.0.0`（已测 Node 24.21.0；Node 22 的 zstd 未实测）、Apache-2.0、插件版本 0.3.0。更多见 [安装与启用](docs/zh-CN/install.md)。

## 30 秒上手

1. 打开 **Settings → 归档压缩 → 设置**，把 **备份模式** 设为 **保留备份（keep）**（首次建议）。
2. 切到 **压缩 → 扫描预览**，勾选候选，点击 **开始压缩 → 确认压缩**；未确认前不会执行任何处理。
3. **概览** 看占用与节省；**会话明细** 按 项目 → 桶 → 会话 展示，支持搜索/筛选、查看摘要与恢复备份；**设置** 包含自动归档、压缩开关与备份模式。
4. 可选：开启 **自动归档**（3/5/7/15/30 天）和 **自动压缩已归档会话**。自动压缩会向模型路由发送抽取后的内容，默认关闭。

## 压缩规则

| 距最近活动时间 | 级别 | 动作 | 调用模型 |
|---|---|---|---|
| < 1 天 | L0 | 跳过（过新） | 否 |
| 1 天 – < 7 天 | L1 | 无损重封装 | 否 |
| 7 – < 30 天 | L2 | 周桶 AI 摘要（轻） | 是 |
| 30 – < 90 天 | L3 | 月桶 AI 摘要（中） | 是 |
| 90 – < 365 天 | L4 | 季桶 AI 摘要（重） | 是 |
| ≥ 365 天 | L5 | 年桶 AI 摘要（极简） | 是 |

- 每个处理单元只含一个会话，不跨项目合桶。压缩是幂等的：再次扫描已处理会话返回 `UP_TO_DATE`，不调用模型、不写会话日志。
- 没有可用模型路由时，L2–L5 候选自动降级为 L1 无损重封装，不阻塞；模型恢复后重新扫描可升级。
- 只改写已归档且非活跃的会话。新扫描会重新校验计划；分桶或内容变化时需重新确认。
- AI 输入是在 40,000 字符预算内选取的结构化证据，不是原始日志；摘要弹窗显示抽取/发送字符数、是否裁剪与 token 用量。失败会记录错误，不会留下半写日志。

## 语言

- 插件页面、插件元数据和本首页 README 支持 **English、简体中文、日本語**；详细参考文档目前提供 English 与简体中文。
- 界面语言跟随 **Settings → General → Language**。English、简体中文、日本語 由 DSH 内置或语言包提供；选择其他 DSH 语言时，本插件界面回退英文。

## 界面截图

真实构建的客户端 + 合成示例数据（不含真实对话）：[概览](docs/screenshots/overview.png) · [确认压缩](docs/screenshots/confirm.png) · [会话明细](docs/screenshots/sessions.png) · [设置](docs/screenshots/settings.png) · [摘要弹窗](docs/screenshots/digest.png)。`screenshots.json` 供插件市场展示。

## 已知限制

| 领域 | 当前状态 | 影响 |
|---|---|---|
| 不可逆 | L2–L5 用摘要替换原文；默认 `backupMode="none"` 不备份 | 首次使用前设 `keep` 或自行备份 |
| 新界面在真实 Desktop 的验收 | 0.3.0 安装/重启/界面复核未完成 | 目前由自动化测试与无头 Chrome + 模块加载器 stub 覆盖 |
| 真实 AI 调用 | 0.2.0 完成单会话只读对照；0.3.0 完整 Host 链路未重跑 | 摘要质量不是对所有会话的召回保证 |
| 自动归档 | 仅合成会话 + fake timer/registry | 真机闲置/保护行为待验证 |
| Windows / Node 22 | 未实测 | zstd 自检不支持会禁用；原子换名/chmod 可能不同 |
| Prompt 注入 | 摘要由模型生成 | 不要把摘要当作原始用户指令 |

完整列表（私有 API、symlink/TOCTOU、解压上限、状态恢复限制等）见 [已知限制与未验证项](docs/zh-CN/limits.md)。

## 文档

| 主题 | English | 简体中文 |
|---|---|---|
| 安装与启用 | [install](docs/en/install.md) | [安装与启用](docs/zh-CN/install.md) |
| 使用指南与页面 | [usage](docs/en/usage.md) | [使用指南](docs/zh-CN/usage.md) |
| 压缩规则与稳定性 | [compression](docs/en/compression.md) | [压缩规则与稳定性](docs/zh-CN/compression.md) |
| 自动归档 | [auto-archive](docs/en/auto-archive.md) | [自动归档](docs/zh-CN/auto-archive.md) |
| AI 摘要 | [ai-digest](docs/en/ai-digest.md) | [AI 摘要](docs/zh-CN/ai-digest.md) |
| 隐私与数据流 | [privacy](docs/en/privacy.md) | [隐私与数据流](docs/zh-CN/privacy.md) |
| 安全写入与恢复 | [recovery](docs/en/recovery.md) | [安全写入与恢复](docs/zh-CN/recovery.md) |
| 架构、API 与配置 | [reference](docs/en/reference.md) | [架构与接口](docs/zh-CN/reference.md) |
| 已知限制 | [limits](docs/en/limits.md) | [已知限制与未验证项](docs/zh-CN/limits.md) |
| DSH 内验证步骤 | [verification](docs/en/verification.md) | [DSH 内验证步骤](docs/zh-CN/verification.md) |
| 开发、测试与发布 | [development](docs/en/development.md) | [开发、测试与发布](docs/zh-CN/development.md) |
| 真实 AI 调用对照 | [appendix A](docs/en/appendix-a.md) | [附录 A](docs/zh-CN/appendix-a.md) |

## 开发、许可证与致谢

```bash
pnpm install --store-dir ./pnpm-store
pnpm build          # typecheck + build + check-package
pnpm test           # build + node --import tsx --test test/*.test.mjs
pnpm pack:check     # pnpm pack --dry-run
```

- 测试：`pnpm test` 当前 **262/262 通过**（20 个测试文件；另有编译期断言 `test/types/contracts.ts`）。语料与隔离说明见 [开发、测试与发布](docs/zh-CN/development.md)。
- `lib/` 是已提交的构建产物；修改 `src/` 后请重新 `pnpm build`。
- 许可证：Apache-2.0（[LICENSE](LICENSE)、[NOTICE](NOTICE)）。设计与 API 参考见 [开发、测试与发布](docs/zh-CN/development.md#参考与致谢) 与 `NOTICE`；未复制任何源码。

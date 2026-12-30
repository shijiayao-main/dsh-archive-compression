# 开发、测试与发布

> 文档：[README 中文](../../README.zh-CN.md) · [English](../en/development.md) · [简体中文](development.md)

```bash
pnpm install --store-dir ./pnpm-store
pnpm build          # typecheck + build + check-package
pnpm test           # build + node --import tsx --test test/*.test.mjs
pnpm pack:check     # pnpm pack --dry-run
```

- **测试**：`pnpm test` 当前 **262/262 通过**（20 个测试文件；另有编译期类型断言 `test/types/contracts.ts`）。在 `DSH_TEST_CORPUS_ROOT` 指向不存在目录（即没有私有真实语料）时同样 **262/262 通过，0 跳过**（自动使用确定性合成语料）。测试覆盖三语（zh/en/ja）字典 key 对齐与渲染、标签页与筛选/折叠/桶限量、多语言元数据与 `meta.detail` 存在性。
- **隔离**：测试通过 `withIsolatedDshHome` 把 `DSH_HOME` 指向 `mkdtemp` 沙盒并恢复；不写入真实 `$DSH_HOME`、profile 或 DSH 安装目录。
- **测试语料**：真实归档样本只在沙盒副本上回放，不随仓库发布（仓库不含测试语料）；回放会断言语料与真实 home 的可写路径未被修改。私有语料（若本地存在）需在 `<CORPUS_ROOT>/archived-activity.json` 提供 S10–S12 的 sessionId/activityAt 映射；该文件不提交，公开仓库只带合成映射。干净克隆缺少 `.swarm/corpus` 时，`test/helpers/corpus.mjs` 会用 `test/helpers/synthetic-corpus.mjs` 生成确定性的 v4 合成语料回退，`corpus-replay` 与 `official-reader` 测试仍执行而非跳过。也可用 `DSH_TEST_CORPUS_ROOT=/tmp/empty pnpm test` 验证该回退。
- **构建约束**：构建代码不 import `@deepseek-ai/dsh-client-*`；Client bundle 运行期只 require `react`/`react/jsx-runtime`/`react-dom`（宿主模块表内置）；`lib/` 是已提交的构建产物，修改 `src/` 后请重新 `pnpm build`。
- **包检查**：`node scripts/check-package.mjs` 当前输出 `check-package: OK（46 项检查）`。
- **类型检查**：`pnpm typecheck`（包含 `test/types/contracts.ts` 的编译期断言）。
- **打包内容**：`pnpm pack --dry-run` 包含 `files` 白名单（`lib/`、`locale/`、`icon.svg`、`cordis.patch.yml`、`README.md`、`LICENSE`、`NOTICE`、`docs/`）与 `package.json`；npm/pnpm 还会自动纳入 `README.zh-CN.md`、`README.ja.md`。不包含 `src/`、`test/`、`scripts/`、`screenshots.json`、依赖、构建缓存或过程产物。`docs/` 随包分发是为了让 DSH 插件详情页读取各语言的 `DETAIL*.md` 与截图。

## 参考与致谢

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

## 许可证

本项目以 **Apache License 2.0** 授权：见 `LICENSE` 全文与 `NOTICE`（版权与参考声明）。`package.json` 的 `license` 字段为 `"Apache-2.0"`。

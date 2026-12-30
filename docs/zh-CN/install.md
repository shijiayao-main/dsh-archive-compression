# 安装与启用

> 文档：[README 中文](../../README.zh-CN.md) · [English](../en/install.md) · [简体中文](install.md)

### 环境要求

| 项 | 要求 |
|---|---|
| DSH | 基线 `0.4.0-rc.1`；`engines.dsh: ">=0.4.0-rc.1 <0.5.0-0"` |
| Node.js | `engines.node: "^22.19.0 || >=24.0.0"`；建议 Node 24.21.0（Node 22 的 zstd 未实测，启动时会自检并在不支持时禁用） |
| 插件包 | `dsh-archive-compression` 0.3.0 |
| 配置行 row id | `archive-compression` |
| 许可证 | Apache-2.0 |

### 安装

**方式 A：插件市场或 GitHub 源码（免本地构建）**

- 插件市场：在 DSH Desktop 的 **Plugins → Plugin Market** 搜索「归档压缩」安装并启用（列表收录后可见）。
- 命令行：`dsh plugin add github:shijiayao-main/dsh-archive-compression`；如果命令使用的 profile 不是 Desktop 正在用的那个，按需加 `--profile <name>`，例如 `dsh plugin --profile web add github:shijiayao-main/dsh-archive-compression`。

**方式 B：本地 `.tgz`（开发或离线环境）**

1. 按 [本地构建与发布](install.md#本地构建与发布) 在本地构建，得到 `dsh-archive-compression-0.3.0.tgz`。
2. 在 DSH Desktop 的 **Plugins 页**安装该 `.tgz`，或通过 `plugin_manager` 安装构建后的 `.tgz`。

启用插件后，在工作区入口栏点击「归档压缩」（与“插件 / 插件市场 / 专家”等入口并列），或打开 **Settings → 归档压缩**。

> 安装或更新插件后请**完全退出并重新打开 DSH Desktop**（仅按 Ctrl+R / 视图 → 重新加载页面可能仍在使用旧前端模块：页面脚本清单由 Harness 主进程启动时建立，重装插件只更新磁盘与 Profile，不会替换已经运行中的前端模块）。确认方法：在开发者工具 Console 执行 `globalThis.__DSH_BOOT__?.entries?.find(e => e.id === 'dsh-archive-compression')?.rev`，重启后应变成新构建的 rev。
>
> 不需要手工修改 profile 文件：插件通过 `cordis.patch.yml` 声明自己的 row（`id: archive-compression`、`name: dsh-archive-compression`），由 DSH 的插件与配置管理加载和保存设置。

### 本地构建与发布

```bash
pnpm install --store-dir ./pnpm-store
pnpm build        # 类型检查 + 构建 + 包检查
pnpm pack         # 生成可安装的 .tgz
pnpm pack:check   # 等价于 pnpm pack --dry-run，核对打包清单
```

- `pnpm build` 会执行 `tsc --noEmit`、`scripts/build.mjs` 与 `scripts/check-package.mjs`（当前输出 `check-package: OK（46 项检查）`）。
- 仓库已提交 `lib/` 构建产物（17 个文件）；修改 `src/` 后请重新构建再打包。
- 发布由维护者执行：可分发 `pnpm pack` 生成的 `.tgz`；如需 `npm publish`，由维护者按自己的发布流程操作，本仓库不自动发布。
- 版本号目前出现在 `package.json`、`scripts/check-package.mjs`、`test/build.test.mjs` 与各语言 README 的包版本引用处；更新版本号时需一起修改，并重新运行 `pnpm build` 与 `pnpm test`。
- 插件详情页文档由 `locale/*.json` 的 `meta.detail` 指向：`docs/DETAIL.md`（en）、`docs/DETAIL.zh.md`、`docs/DETAIL.ja.md`；这些文件随发布包分发（`package.json` 的 `files` 含 `docs`）。

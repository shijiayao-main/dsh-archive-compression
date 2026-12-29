// 从 src 生成可发布的 lib；先在 staging 目录构建，全部成功后原子替换 lib（失败保留旧 lib）。
import { randomUUID } from "node:crypto";
import { access, readdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const sourceDirectory = join(root, "src");
const outputDirectory = join(root, "lib");
const stagingDirectory = join(root, `.dsh-archive-compression-build-${randomUUID()}`);
const backupDirectory = join(root, `.dsh-archive-compression-build-backup-${randomUUID()}`);

const manifest = JSON.parse(await readFile(join(root, "package.json"), "utf8"));
const pluginVersion = typeof manifest.version === "string" && manifest.version.length > 0 ? manifest.version : "0.0.0";

async function exists(path) {
  try {
    await access(path);
    return true;
  } catch {
    return false;
  }
}

let previousOutputMoved = false;
let published = false;

try {
  // Host 模块逐个构建到 lib；客户端入口单独打成 CJS bundle（上面的 client.tsx）。
  // 自动发现 src/*.ts（排除浏览器专用的 client*），避免新增模块时漏登记入口。
  const hostEntries = (await readdir(sourceDirectory))
    .filter((name) => name.endsWith(".ts") && !name.startsWith("client"))
    .sort();
  await build({
    entryPoints: hostEntries.map((file) => join(sourceDirectory, file)),
    outdir: stagingDirectory,
    outbase: sourceDirectory,
    bundle: false,
    format: "esm",
    platform: "node",
    target: "node22",
    logLevel: "silent",
  });

  const clientEntry = join(sourceDirectory, "client.tsx");
  if (!(await exists(clientEntry))) {
    throw new Error(`缺少客户端入口 ${clientEntry}（由 coder-client 提供）`);
  }
  const clientBundle = await build({
    entryPoints: [clientEntry],
    bundle: true,
    write: false,
    format: "cjs",
    platform: "browser",
    target: "es2022",
    jsx: "automatic",
    external: ["react", "react/jsx-runtime", "react-dom"],
    minify: true,
    keepNames: true,
    legalComments: "none",
    define: {
      "process.env.NODE_ENV": "\"production\"",
      __ARCHIVE_PLUGIN_VERSION__: JSON.stringify(pluginVersion),
    },
    metafile: true,
    logLevel: "silent",
  });
  const clientSource = clientBundle.outputFiles[0].text;
  await writeFile(
    join(stagingDirectory, "client.js"),
    `window.__ModuleLoader__.load({
  id: "dsh-archive-compression",
  factory: function (require) {
    var module = { exports: {} };
    var exports = module.exports;
    ${clientSource}
    return module.exports;
  }
});
`,
  );

  if (process.env.DSH_ARCHIVE_COMPRESSION_TEST_FAIL_BEFORE_PUBLISH === "1") {
    throw new Error("测试：在发布构建产物前中断");
  }

  if (await exists(outputDirectory)) {
    await rename(outputDirectory, backupDirectory);
    previousOutputMoved = true;
  }
  try {
    await rename(stagingDirectory, outputDirectory);
    published = true;
  } catch (error) {
    if (previousOutputMoved && (await exists(backupDirectory))) {
      await rename(backupDirectory, outputDirectory);
    }
    throw error;
  }
  if (previousOutputMoved && (await exists(backupDirectory))) {
    await rm(backupDirectory, { recursive: true, force: true });
  }
  console.log("[dsh-archive-compression] 已从 src 生成 Host 与客户端发布产物");
} finally {
  await rm(stagingDirectory, { recursive: true, force: true });
  if (!published && previousOutputMoved && (await exists(backupDirectory)) && !(await exists(outputDirectory))) {
    await rename(backupDirectory, outputDirectory);
  }
}

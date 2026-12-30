// 轻量发布预检：校验 DSH 加载器与 npm 包依赖的单包结构（§10.2）。
import { access, readFile } from "node:fs/promises";
import { resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const root = resolve(fileURLToPath(new URL("..", import.meta.url)));
const failures = [];
let checks = 0;

function check(condition, message) {
  checks += 1;
  if (!condition) failures.push(message);
}

async function fileExists(relativePath) {
  try {
    await access(resolve(root, relativePath));
    return true;
  } catch {
    return false;
  }
}

const manifest = JSON.parse(await readFile(resolve(root, "package.json"), "utf8"));
check(manifest.name === "dsh-archive-compression", `package.json name 应为 dsh-archive-compression（实际 ${manifest.name}）`);
check(manifest.version === "0.3.0", `package.json version 应为 0.3.0（实际 ${manifest.version}）`);
check(manifest.license === "Apache-2.0", `license 应为 Apache-2.0（实际 ${manifest.license}）`);
check(manifest.type === "module", "type 应为 module");
check(manifest.main === "lib/index.js", "main 应为 lib/index.js");
const expectedFiles = ["lib", "locale", "icon.svg", "cordis.patch.yml", "README.md", "LICENSE", "NOTICE", "docs"];
check(Array.isArray(manifest.files) && JSON.stringify(manifest.files) === JSON.stringify(expectedFiles), `files 必须精确为 ${JSON.stringify(expectedFiles)}`);
check(manifest.engines?.dsh === ">=0.4.0-rc.1 <0.5.0-0", "engines.dsh 必须为 >=0.4.0-rc.1 <0.5.0-0");
check(manifest.engines?.node === "^22.19.0 || >=24.0.0", "engines.node 必须为 ^22.19.0 || >=24.0.0");
check(manifest.exports?.["."] === "./lib/index.js", "exports['.'] 应为 ./lib/index.js");
check(manifest.exports?.["./client"] === "./lib/client.js", "exports['./client'] 应为 ./lib/client.js");
check(manifest.dsh?.manifestVersion === 1, "dsh.manifestVersion 应为 1");
check(manifest.dsh?.bundle?.patch === "./cordis.patch.yml", "dsh.bundle.patch 应为 ./cordis.patch.yml");
check(manifest.dsh?.client?.platform === "web", "dsh.client.platform 应为 web");
check(Array.isArray(manifest.dsh?.client?.inject), "dsh.client.inject 必须存在");
for (const script of ["typecheck", "build", "test", "pack:check"]) {
  check(typeof manifest.scripts?.[script] === "string", `scripts.${script} 缺失`);
}

const requiredFiles = [
  "lib/index.js",
  "lib/client.js",
  "lib/contracts.js",
  "cordis.patch.yml",
  "locale/zh.json",
  "locale/en.json",
  "locale/ja.json",
  "icon.svg",
  "package.json",
  "docs/DETAIL.md",
  "docs/DETAIL.zh.md",
  "docs/DETAIL.ja.md",
];
for (const relativePath of requiredFiles) {
  check(await fileExists(relativePath), `缺少发布文件：${relativePath}`);
}

const localeFiles = ["locale/zh.json", "locale/en.json", "locale/ja.json"];
for (const relativePath of localeFiles) {
  if (!(await fileExists(relativePath))) continue;
  let meta = {};
  try {
    meta = JSON.parse(await readFile(resolve(root, relativePath), "utf8")).meta ?? {};
  } catch {
    meta = {};
  }
  check(typeof meta.title === "string" && meta.title.trim().length > 0, `${relativePath} 缺少 meta.title`);
  check(typeof meta.description === "string" && meta.description.trim().length > 0, `${relativePath} 缺少 meta.description`);
  check(
    typeof meta.detail === "string" && (await fileExists(meta.detail)),
    `${relativePath} 的 meta.detail 必须指向存在的 Markdown 文档（实际 ${String(meta.detail)}）`,
  );
}

if (await fileExists("lib/client.js")) {
  const client = await readFile(resolve(root, "lib/client.js"), "utf8");
  check(client.includes('id: "dsh-archive-compression"'), "lib/client.js 缺少 ModuleLoader id 字面量");
  check(!client.includes('require("@deepseek-ai/dsh-client-'), "lib/client.js 不应 require @deepseek-ai/dsh-client-*");
}

if (await fileExists("cordis.patch.yml")) {
  const patch = await readFile(resolve(root, "cordis.patch.yml"), "utf8");
  check(patch.includes("id: archive-compression"), "cordis.patch.yml 缺少 row id archive-compression");
  check(patch.includes("name: dsh-archive-compression"), "cordis.patch.yml 缺少包名");
}

if (failures.length === 0) {
  try {
    const mod = await import(pathToFileURL(resolve(root, "lib/index.js")).href);
    check(typeof mod.apply === "function", "lib/index.js 必须导出 apply");
    check(typeof mod.inject !== "undefined", "lib/index.js 必须导出 inject");
    check(typeof mod.Config !== "undefined", "lib/index.js 必须导出 Config");
  } catch (error) {
    failures.push(`import lib/index.js 失败：${String(error?.message ?? error)}`);
  }
}

if (failures.length > 0) {
  for (const failure of failures) console.error(`FAIL: ${failure}`);
  console.error(`check-package: ${failures.length} 项失败 / ${checks} 项检查`);
  process.exit(1);
}
console.log(`check-package: OK（${checks} 项检查）`);
process.exit(0);

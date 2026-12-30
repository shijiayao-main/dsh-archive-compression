// test/build.test.mjs — manifest fields, `files` whitelist (7 items), lib entries,
// client wrapper, cordis.patch.yml, no process directories, lib/src boundary,
// reproducible build, failed build preserves old lib.
import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  cpSync, existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, symlinkSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const manifest = JSON.parse(readFileSync(join(ROOT, "package.json"), "utf8"));
const LIB_FILES = [
  "auto-archive.js", "client.js", "compressor.js", "contracts.js", "digest.js", "evidence.js", "index.js",
  "llm.js", "policy.js", "projection.js", "routes.js", "scanner.js", "session-evidence.js", "session-log.js",
  "state.js", "text.js", "usage.js",
].sort();

function hashTree(dir) {
  const out = {};
  const walk = (current) => {
    for (const entry of readdirSync(current, { withFileTypes: true })) {
      const full = join(current, entry.name);
      if (entry.isDirectory()) walk(full);
      else out[full.slice(dir.length + 1)] = createHash("sha256").update(readFileSync(full)).digest("hex");
    }
  };
  walk(dir);
  return Object.fromEntries(Object.entries(out).sort(([a], [b]) => a.localeCompare(b)));
}

test("manifest: name/version/license/type/main/exports/dsh/engines/scripts/peerDependencies", () => {
  assert.equal(manifest.name, "dsh-archive-compression");
  assert.equal(manifest.version, "0.3.0");
  assert.equal(manifest.license, "Apache-2.0");
  assert.equal(manifest.type, "module");
  assert.equal(manifest.icon, "icon.svg");
  assert.equal(manifest.main, "lib/index.js");
  assert.deepEqual(manifest.exports, {
    ".": "./lib/index.js",
    "./client": "./lib/client.js",
    "./icon": "./icon.svg",
    "./package.json": "./package.json",
    "./locale/*.json": "./locale/*.json",
  });
  assert.deepEqual(manifest.files, ["lib", "locale", "icon.svg", "cordis.patch.yml", "README.md", "LICENSE", "NOTICE", "docs"]);
  assert.equal(manifest.files.length, 8);
  assert.deepEqual(manifest.engines, { node: "^22.19.0 || >=24.0.0", dsh: ">=0.4.0-rc.1 <0.5.0-0" });
  assert.deepEqual(manifest.dsh, {
    manifestVersion: 1,
    bundle: { patch: "./cordis.patch.yml" },
    client: { platform: "web", inject: ["@deepseek-ai/dsh-client-locale", "@deepseek-ai/dsh-client-ui-settings"] },
  });
  assert.equal(manifest.scripts.typecheck, "tsc --noEmit");
  assert.equal(manifest.scripts.build, "pnpm typecheck && node scripts/build.mjs && node scripts/check-package.mjs");
  assert.equal(manifest.scripts.test, "pnpm build && node --import tsx --test test/*.test.mjs");
  assert.equal(manifest.scripts["pack:check"], "pnpm pack --dry-run");
  for (const peer of ["@deepseek-ai/cordis", "@deepseek-ai/dsh-llm", "@deepseek-ai/dsh-storage-domain", "@deepseek-ai/schemastery"]) {
    assert.ok(manifest.peerDependencies?.[peer], `peerDependencies.${peer}`);
  }
  assert.equal(manifest.peerDependencies["@deepseek-ai/dsh-llm"], ">=0.4.0-rc.1 <0.5.0-0");
  for (const dev of [
    "@deepseek-ai/cordis", "@deepseek-ai/dsh-llm", "@deepseek-ai/dsh-session-persistence-jsonl",
    "@deepseek-ai/dsh-session-format-catalog", "@deepseek-ai/dsh-storage-domain", "@deepseek-ai/schemastery",
    "react", "react-dom", "tsx", "typescript", "esbuild",
  ]) {
    assert.ok(manifest.devDependencies?.[dev], `devDependencies.${dev}`);
  }
  assert.equal(manifest.devDependencies["@deepseek-ai/cordis"], "4.3.0");
  assert.equal(manifest.devDependencies["@deepseek-ai/dsh-llm"], "0.4.0-rc.1");
  assert.equal(manifest.devDependencies["@deepseek-ai/schemastery"], "3.21.0");
  assert.equal(manifest.devDependencies.typescript, "5.9.3");
  assert.equal(manifest.dependencies, undefined, "no runtime dependencies");
});

test("files whitelist excludes process dirs and never includes src/test/scripts/dotfiles", () => {
  for (const entry of manifest.files) {
    assert.ok(!entry.startsWith("."), `${entry} must not start with a dot`);
    assert.ok(!/^(src|test|scripts|node_modules|pnpm-store|\.swarm|\.expert-team|\.scratch)(\/|$)/.test(entry), `${entry} must not be a process/source dir`);
    assert.ok(!["pnpm-lock.yaml", "package.json", "tsconfig.json", "pnpm-workspace.yaml", "node_modules", "pnpm-store"].includes(entry));
  }
  assert.ok(!manifest.files.includes("src"));
  assert.ok(!manifest.files.includes("test"));
  assert.ok(!manifest.files.includes("scripts"));
  assert.ok(existsSync(join(ROOT, ".gitignore")));
  const gitignore = readFileSync(join(ROOT, ".gitignore"), "utf8");
  for (const line of ["node_modules/", "pnpm-store/", "*.tgz", ".dsh-archive-compression-build-*", ".swarm/", ".expert-team/", ".scratch/", "*.log"]) {
    assert.ok(gitignore.includes(line), `.gitignore includes ${line}`);
  }
});

test("localized metadata: three locales share keys, declare meta.detail, and named detail docs exist", () => {
  const locales = ["zh", "en", "ja"];
  const flatten = (value, prefix = "") => {
    const out = [];
    for (const [key, inner] of Object.entries(value)) {
      const next = prefix ? `${prefix}.${key}` : key;
      if (inner && typeof inner === "object" && !Array.isArray(inner)) out.push(...flatten(inner, next));
      else out.push(next);
    }
    return out.sort();
  };
  const flat = locales.map((name) => {
    const data = JSON.parse(readFileSync(join(ROOT, `locale/${name}.json`), "utf8"));
    assert.ok(data.meta && typeof data.meta.title === "string" && data.meta.title.length > 0);
    assert.ok(typeof data.meta.description === "string" && data.meta.description.length > 0);
    assert.ok(typeof data.meta.detail === "string", `${name} declares meta.detail`);
    assert.ok(existsSync(join(ROOT, data.meta.detail)), `${name} meta.detail exists: ${data.meta.detail}`);
    return flatten(data);
  });
  for (const other of flat.slice(1)) assert.deepEqual(other, flat[0]);
  assert.ok(manifest.files.includes("docs"), "docs are packaged for the plugin detail page");
  assert.ok(existsSync(join(ROOT, "docs/screenshots/overview.png")));
  for (const file of ["README.md", "README.zh-CN.md", "README.ja.md"]) {
    assert.ok(existsSync(join(ROOT, file)), `${file} exists`);
  }
  for (const name of ["install", "usage", "compression", "auto-archive", "ai-digest", "privacy", "recovery", "reference", "limits", "verification", "development", "appendix-a"]) {
    assert.ok(existsSync(join(ROOT, "docs/en", `${name}.md`)), `docs/en/${name}.md exists`);
    assert.ok(existsSync(join(ROOT, "docs/zh-CN", `${name}.md`)), `docs/zh-CN/${name}.md exists`);
  }
});

test("cordis.patch.yml: only inserts the archive-compression row", () => {
  const patch = readFileSync(join(ROOT, "cordis.patch.yml"), "utf8").trim();
  assert.equal(patch, ["- insert:", "    - id: archive-compression", "      name: dsh-archive-compression", "      config: {}", ""].join("\n").trim());
});

test("lib: 17 built entries exist, package entry exports apply/inject/Config, no src/ts leakage", async () => {
  const libDir = join(ROOT, "lib");
  assert.ok(existsSync(libDir), "lib/ exists (pnpm build runs before `pnpm test`)");
  const files = readdirSync(libDir).filter((name) => name.endsWith(".js")).sort();
  assert.deepEqual(files, LIB_FILES);
  assert.deepEqual(readdirSync(libDir).filter((name) => name.endsWith(".ts")), [], "no .ts files under lib/");
  assert.deepEqual(readdirSync(join(ROOT, "src")).filter((name) => name.endsWith(".js")), [], "no .js files under src/");
  for (const file of files) {
    const content = readFileSync(join(libDir, file), "utf8");
    assert.ok(!content.includes("../src/"), `${file} must not reference ../src/`);
  }
  const index = await import("../lib/index.js");
  assert.equal(typeof index.apply, "function");
  assert.deepEqual(index.inject, ["storageDomain", "connection"]);
  assert.ok(index.Config !== undefined, "lib/index.js exports Config");
  assert.equal("default" in index, false, "Cordis would drop inject/Config when a default export exists");
});

test("lib/client.js: ModuleLoader wrapper with id/factory, no @deepseek-ai/dsh-client-* require", () => {
  const source = readFileSync(join(ROOT, "lib/client.js"), "utf8");
  assert.ok(source.startsWith("window.__ModuleLoader__.load({"), "wrapper starts with ModuleLoader.load");
  assert.ok(source.includes('id: "dsh-archive-compression"'));
  assert.ok(source.includes("factory: function (require)"));
  assert.ok(source.includes("return module.exports;"));
  assert.ok(!source.includes("@deepseek-ai/dsh-client-"));
  assert.ok(!/require\(["']@deepseek-ai\//.test(source), "client requires no DSH runtime package");
  assert.ok(!/require\(["']react-dom\/server/.test(source), "react-dom/server is not required by the client bundle");
  assert.ok(source.includes("settings.section"));
  assert.ok(source.includes("archiveCompression"));
});

test("check-package.mjs exits 0 on the built workspace", () => {
  const result = spawnSync(process.execPath, [join(ROOT, "scripts/check-package.mjs")], { cwd: ROOT, encoding: "utf8" });
  assert.equal(result.status, 0, `check-package failed: ${result.stdout}\n${result.stderr}`);
  assert.ok(result.stdout.includes("check-package: OK"));
});

test("build reproducibility + failed build preserves old lib (temp copy with DSH_ARCHIVE_COMPRESSION_TEST_FAIL_BEFORE_PUBLISH=1)", () => {
  const temp = mkdtempSync(join(tmpdir(), "dsh-ac-build-"));
  try {
    for (const entry of ["package.json", "tsconfig.json", "cordis.patch.yml", "src", "scripts", "locale", "icon.svg"]) {
      cpSync(join(ROOT, entry), join(temp, entry), { recursive: true });
    }
    symlinkSync(join(ROOT, "node_modules"), join(temp, "node_modules"), "dir");
    const env = { ...process.env };
    delete env.DSH_ARCHIVE_COMPRESSION_TEST_FAIL_BEFORE_PUBLISH;
    const first = spawnSync(process.execPath, [join(temp, "scripts/build.mjs")], { cwd: temp, env, encoding: "utf8" });
    assert.equal(first.status, 0, `first build failed: ${first.stdout}\n${first.stderr}`);
    const hash1 = hashTree(join(temp, "lib"));
    assert.deepEqual(readdirSync(join(temp, "lib")).filter((n) => n.endsWith(".js")).sort(), LIB_FILES);
    const second = spawnSync(process.execPath, [join(temp, "scripts/build.mjs")], { cwd: temp, env, encoding: "utf8" });
    assert.equal(second.status, 0, `second build failed: ${second.stdout}\n${second.stderr}`);
    const hash2 = hashTree(join(temp, "lib"));
    assert.deepEqual(hash2, hash1, "two builds from the same src are byte-identical");
    assert.deepEqual(readdirSync(temp).filter((name) => name.startsWith(".dsh-archive-compression-build-")), [], "no staging dirs left after success");
    // Failed build (env trigger) must exit non-zero and leave the old lib untouched.
    const failing = spawnSync(process.execPath, [join(temp, "scripts/build.mjs")], {
      cwd: temp,
      env: { ...env, DSH_ARCHIVE_COMPRESSION_TEST_FAIL_BEFORE_PUBLISH: "1" },
      encoding: "utf8",
    });
    assert.notEqual(failing.status, 0, "failing build must exit non-zero");
    assert.deepEqual(hashTree(join(temp, "lib")), hash1, "old lib preserved after failed build");
    assert.deepEqual(readdirSync(temp).filter((name) => name.startsWith(".dsh-archive-compression-build-")), [], "no staging/backup dirs left after failure");
    assert.ok(statSync(join(temp, "lib/index.js")).isFile());
  } finally {
    rmSync(temp, { recursive: true, force: true });
  }
});

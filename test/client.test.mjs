// test/client.test.mjs — ModuleLoader stub materialization, registration shape,
// static render of pure presentational __components (frozen literals), controller
// interactions/fetch sequence/polling/settings/digest, zh-en key parity, no DSH
// client runtime import (design §8.6).
import test from "node:test";
import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { MAX_BATCH } from "../src/contracts.ts";
import { join } from "node:path";
import { loadClientBundle, createFakeForm, createFakeFetchJson, createFakeClock, REPO_ROOT } from "./helpers/client.mjs";
import {
  createArchivePageController, createFetchJson, createScanCache, resolveApiUrl, formatBytes, formatPct, formatTime,
  normalizeSettings, groupSessions, summarizeSkipped, LEVEL_LABELS, SKIP_REASON_LABELS,
  POLL_INTERVAL_MS, SCAN_CACHE_TTL_MS, SETTINGS_SAVE_ERROR, INVALID_SETTINGS_MESSAGE,
} from "../src/client-logic.ts";

const bundle = await loadClientBundle();
const React = bundle.react;
const renderToStaticMarkup = bundle.reactDomServer.renderToStaticMarkup;
const h = React.createElement;
const C = bundle.exports.__components;
const NOW = Date.parse("2026-12-29T12:00:00.000Z");

const render = (component, props) => renderToStaticMarkup(h(component, props ?? {}));

const SETTINGS = { autoArchiveDays: 0, compressionEnabled: true, autoCompress: false, backupMode: "none" };

function statusFixture(overrides = {}) {
  return {
    ok: true,
    generatedAt: NOW,
    timeZone: "Asia/Shanghai",
    settings: { ...SETTINGS },
    llm: { available: true, provider: "test", model: "fake" },
    runtime: { node: "v24.21.0", zstd: true },
    totals: {
      archivedSessions: 0, originalFileBytes: 0, currentFileBytes: 0, savedFileBytes: 0, savedPct: 0,
      losslessSavedBytes: 0, digestSavedBytes: 0, backupBytes: 0, backupFiles: 0,
    },
    projects: [],
    sessions: [],
    job: null,
    lastSweepAt: null,
    warnings: [],
    ...overrides,
  };
}

function candidate(overrides = {}) {
  return {
    sessionId: "s1", title: "会话一", projectKey: "proj-a", activityAt: NOW - 40 * 86400000,
    ageDays: 40, bucketKey: "2026-11", level: 3, action: "digest", reason: "initial", blocked: null,
    ...overrides,
  };
}

function scanFixture(overrides = {}) {
  return {
    ok: true,
    generatedAt: NOW,
    timeZone: "Asia/Shanghai",
    disabled: false,
    disabledReason: null,
    settings: { ...SETTINGS },
    llm: { available: true, provider: "test", model: "fake" },
    candidates: [],
    skipped: [],
    totals: { candidates: 0, lossless: 0, digest: 0, record: 0, skipped: 0, upToDate: 0 },
    ...overrides,
  };
}

function sessionRow(overrides = {}) {
  return {
    sessionId: "sess-12345678", title: "会话标题", projectKey: "proj-a", bucketKey: "2026-11", level: 3,
    mode: "digest", state: "completed", skipReason: null,
    originalFileBytes: 2048, currentFileBytes: 1024, savedFileBytes: 1024, savedPct: 50,
    lastProcessedAt: NOW, orphan: false, ...overrides,
  };
}

function detailFixture(overrides = {}) {
  const digest = {
    title: "摘要标题", summary: "摘要内容", facts: ["要点A"], decisions: [], files: ["a.ts"],
    preferences: [], openItems: ["待办A"],
  };
  return {
    ...sessionRow(),
    digest,
    chain: [
      { level: 3, bucketKey: "2026-11", digestHash: "h".repeat(64), inputHash: "i".repeat(64), fileBytes: 1024, plainBytes: 2048, at: NOW, reason: "initial", model: { provider: "test", model: "fake" } },
    ],
    lastAttempt: { bucketKey: "2026-11", level: 3, action: "digest", outcome: "completed", code: null, at: NOW },
    bytes: { originalFile: 2048, originalPlain: 4096, currentFile: 1024, currentPlain: 2048, savedFile: 1024, savedPlain: 2048 },
    header: { createdAt: NOW - 100, isSeeded: false, delegationDepth: 0, agentPreset: "standard" },
    activityAt: NOW,
    ...overrides,
  };
}

/** Page-level state fixture (the shape ArchiveCompressionView receives from the controller). */
function pageState(overrides = {}) {
  return {
    phase: "ready",
    error: null,
    status: statusFixture({
      totals: {
        archivedSessions: 1, originalFileBytes: 2048, currentFileBytes: 1024, savedFileBytes: 1024, savedPct: 50,
        losslessSavedBytes: 0, digestSavedBytes: 1024, backupBytes: 0, backupFiles: 0,
      },
      sessions: [sessionRow({ sessionId: "sess-aaaa1111", lastProcessedAt: NOW })],
    }),
    scan: null,
    selected: new Set(),
    scanning: false,
    refreshing: false,
    starting: false,
    digestLoading: null,
    restoring: null,
    redigesting: null,
    confirmOpen: false,
    digest: null,
    digestError: null,
    polling: false,
    saving: false,
    settingsError: null,
    notice: null,
    sweeping: false,
    ...overrides,
  };
}

// ---------------------------------------------------------------------------
// Bundle / registration
// ---------------------------------------------------------------------------

test("lib/client.js: ModuleLoader wrapper id, factory, only host module-table requires, no DSH client runtime import", () => {
  assert.equal(bundle.definition.id, "dsh-archive-compression");
  assert.equal(typeof bundle.definition.factory, "function");
  assert.ok(bundle.source.includes("__ModuleLoader__"));
  assert.deepEqual(bundle.requested.filter((spec) => spec.startsWith("@deepseek-ai/")), []);
  assert.deepEqual([...new Set(bundle.requested)].sort(), ["react", "react-dom", "react/jsx-runtime"]);
  assert.ok(!bundle.source.includes("@deepseek-ai/dsh-client-"));
  assert.ok(!bundle.source.includes("require(\"@deepseek-ai/"));
  assert.deepEqual(bundle.exports.inject, ["slots", "locale", "configForms"]);
});

test("apply(ctx): registers locale, configForms.get('archive-compression'), settings.section (+icon), main and sidebar.panellist with exact shape", () => {
  const calls = { locale: [], configForms: [], injected: [], registered: [], effects: [] };
  const form = createFakeForm();
  const ctx = {
    effect(fn, label) {
      calls.effects.push(label);
      fn();
    },
    locale: {
      register(namespace, dictionaries) {
        calls.locale.push({ namespace, dictionaries });
        return () => {};
      },
      bind(namespace) {
        return (key) => (key === "nav" ? "归档压缩" : key);
      },
    },
    slots: {
      inject(name, effect) {
        calls.injected.push(name);
        effect();
      },
      register(spec, component) {
        calls.registered.push({ spec, component });
        return () => {};
      },
    },
    configForms: {
      get(id) {
        calls.configForms.push(id);
        return form;
      },
    },
  };
  bundle.exports.apply(ctx);
  assert.deepEqual(calls.configForms, ["archive-compression"]);
  assert.ok(calls.effects.includes("archive-compression: locale"));
  assert.equal(calls.effects.filter((label) => label === "archive-compression: locale").length, 1);
  assert.equal(calls.locale.length, 1);
  assert.equal(calls.locale[0].namespace, "archiveCompression");
  assert.deepEqual(Object.keys(calls.locale[0].dictionaries).sort(), ["en", "ja", "zh"]);
  assert.deepEqual(calls.injected, ["settings.section", "settings.section.icon", "main", "sidebar.panellist"]);
  const section = calls.registered.find((entry) => entry.spec.name === "settings.section");
  const icon = calls.registered.find((entry) => entry.spec.name === "settings.section.icon");
  const main = calls.registered.find((entry) => entry.spec.name === "main");
  const nav = calls.registered.find((entry) => entry.spec.name === "sidebar.panellist");
  assert.ok(section, "settings.section registered");
  assert.ok(icon, "settings.section.icon registered");
  assert.ok(main, "main panel registered");
  assert.ok(nav, "sidebar.panellist entry registered");
  assert.equal(section.spec.id, "archive-compression");
  assert.equal(section.spec.order, 60);
  assert.equal(section.spec.locale, "archiveCompression");
  assert.equal(section.spec.label(), "归档压缩");
  assert.deepEqual(section.spec.inject(), { form });
  assert.equal(typeof section.component, "function");
  assert.equal(icon.spec.id, "archive-compression");
  assert.equal(icon.spec.locale, "archiveCompression");
  assert.equal(typeof icon.component, "function");
  assert.equal(main.spec.key, "archive-compression");
  assert.equal(main.spec.id, undefined);
  assert.equal(main.spec.locale, "archiveCompression");
  assert.deepEqual(main.spec.inject(), { form });
  assert.equal(main.component, bundle.exports.ArchiveCompressionPanel);
  assert.equal(nav.spec.id, "archive-compression");
  assert.equal(nav.spec.order, 5);
  assert.equal(nav.spec.locale, "archiveCompression");
  assert.equal(nav.spec.label(), "归档压缩");
  assert.equal(typeof nav.component, "function");
});

test("ArchiveCompressionPanel: top-level panel renders the archive page inside the panel frame", () => {
  const html = render(bundle.exports.ArchiveCompressionPanel, { form: createFakeForm() });
  assert.ok(html.includes('data-component="ArchiveCompressionPanel"'));
  assert.ok(html.includes('data-component="ArchiveCompressionPage"'));
  assert.ok(html.includes("归档压缩"));
});

test("locale parity: zh/en/ja dictionaries and locale/*.json metadata files", () => {
  const { zh, en, ja } = bundle.exports;
  assert.ok(zh && en && ja);
  assert.equal(bundle.exports.zhHant, undefined, "Traditional Chinese support was removed");
  const keys = Object.keys(zh).sort();
  assert.deepEqual(Object.keys(en).sort(), keys);
  assert.deepEqual(Object.keys(ja).sort(), keys);
  for (const file of ["locale/zh.json", "locale/en.json", "locale/ja.json"]) {
    assert.ok(existsSync(join(REPO_ROOT, file)), `${file} exists`);
  }
  assert.ok(!existsSync(join(REPO_ROOT, "locale/zh-hant.json")), "no zh-hant metadata file");
  assert.ok(!existsSync(join(REPO_ROOT, "docs/DETAIL.zh-hant.md")), "no zh-hant detail doc");
  assert.ok(!existsSync(join(REPO_ROOT, "README.zh-TW.md")), "no Traditional Chinese README");
  const flatten = (value, prefix = "") => {
    const out = [];
    for (const [key, inner] of Object.entries(value)) {
      const next = prefix ? `${prefix}.${key}` : key;
      if (inner && typeof inner === "object" && !Array.isArray(inner)) out.push(...flatten(inner, next));
      else out.push(next);
    }
    return out.sort();
  };
  const flat = {};
  for (const [lang, file] of [["zh", "locale/zh.json"], ["en", "locale/en.json"], ["ja", "locale/ja.json"]]) {
    flat[lang] = flatten(JSON.parse(readFileSync(join(REPO_ROOT, file), "utf8")));
    assert.ok(flat[lang].includes("meta.title"), `${file} has meta.title`);
    assert.ok(flat[lang].includes("meta.description"), `${file} has meta.description`);
  }
  assert.deepEqual(flat.en, flat.zh);
  assert.deepEqual(flat.ja, flat.zh);
  for (const [lang, dict] of [["ja", ja], ["en", en]]) {
    assert.notEqual(dict["settings.group.backup"], zh["settings.group.backup"], `${lang} translates settings`);
    assert.notEqual(dict["tab.settings"], zh["tab.settings"], `${lang} tab label is translated`);
    assert.notEqual(dict["skip.LIVE"], zh["skip.LIVE"], `${lang} translates skip reasons`);
  }
});

test("pure client-logic helpers: formatBytes/formatPct/formatTime/normalizeSettings/groupSessions/summarizeSkipped", () => {
  assert.equal(formatBytes(0), "0 B");
  assert.equal(formatBytes(1023), "1023 B");
  assert.equal(formatBytes(1024), "1 KB");
  assert.equal(formatBytes(1536), "1.5 KB");
  assert.equal(formatBytes(1024 * 1024), "1 MB");
  assert.equal(formatPct(0), "0%");
  assert.equal(formatPct(33.333), "33.3%");
  assert.equal(formatPct(50), "50%");
  assert.equal(formatTime(null), "—");
  assert.match(formatTime(NOW), /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}$/);
  assert.equal(normalizeSettings({ autoArchiveDays: 3 }).autoArchiveDays, 3);
  assert.equal(normalizeSettings({ backupMode: "x" }).invalid, true);
  const groups = groupSessions([
    sessionRow({ sessionId: "a", projectKey: "p1", bucketKey: "2026-11", level: 3 }),
    sessionRow({ sessionId: "b", projectKey: "p1", bucketKey: "2026-10", level: 4 }),
    sessionRow({ sessionId: "c", projectKey: "p2", bucketKey: "2026-11", level: 3 }),
  ]);
  assert.equal(groups.length, 2);
  assert.equal(groups[0].projectKey, "p1");
  assert.equal(groups[0].buckets.length, 2);
  assert.equal(groups[0].sessions.length, 2);
  const summary = summarizeSkipped([
    { sessionId: "a", reason: "LIVE" }, { sessionId: "b", reason: "LIVE" }, { sessionId: "c", reason: "TOO_RECENT" },
  ]);
  assert.equal(summary.length, 2);
  assert.equal(summary[0].reason, "LIVE");
  assert.equal(summary[0].count, 2);
  assert.equal(summary[1].reason, "TOO_RECENT");
  assert.equal(SKIP_REASON_LABELS.NO_MODEL, "未配置模型路由");
  assert.equal(LEVEL_LABELS[3], "L3 月桶·中摘要");
});

// ---------------------------------------------------------------------------
// Localized render / tabs / filters
// ---------------------------------------------------------------------------

const translator = (dict) => (key) => dict[key] ?? key;

test("three locales render translated tabs, cards and settings", () => {
  const { zh, en, ja } = bundle.exports;
  const enHtml = render(C.ArchiveCompressionView, { state: pageState(), t: translator(en) });
  for (const label of ["Overview", "Compress", "Sessions", "Settings", "Archive storage", "Before compression"]) {
    assert.ok(enHtml.includes(label), `en render includes ${label}`);
  }
  assert.ok(enHtml.includes("Enable archive compression"));
  assert.ok(enHtml.includes("Backup &amp; privacy"));
  const jaHtml = render(C.ArchiveCompressionView, { state: pageState(), t: translator(ja) });
  for (const label of ["概要", "圧縮", "セッション", "設定", "アーカイブ使用量", "アーカイブ圧縮を有効にする"]) {
    assert.ok(jaHtml.includes(label), `ja render includes ${label}`);
  }
  const zhHtml = render(C.ArchiveCompressionView, { state: pageState(), t: translator(zh) });
  assert.ok(zhHtml.includes("归档占用"));
  assert.ok(zhHtml.includes("启用归档压缩"));
});

test("tabs: four tabs with hidden panels; initialTab selects the requested panel", () => {
  const html = render(C.ArchiveCompressionView, { state: pageState(), initialTab: "settings" });
  assert.ok(html.includes('role="tablist"'));
  for (const id of ["overview", "compress", "sessions", "settings"]) {
    assert.ok(html.includes(`data-tab="${id}"`), `tab ${id}`);
    assert.ok(html.includes(`id="ac-panel-${id}"`), `panel ${id}`);
  }
  const panel = (id) => (html.match(new RegExp(`<div[^>]*id="ac-panel-${id}"[^>]*>`)) ?? [""])[0];
  assert.ok(!panel("settings").includes("hidden"), "selected panel is visible");
  assert.ok(panel("overview").includes("hidden"), "other panels are hidden");
  assert.ok(panel("compress").includes("hidden"));
  assert.ok(panel("sessions").includes("hidden"));
  assert.equal((html.match(/role="tab"/g) ?? []).length, 4);
  const running = render(C.ArchiveCompressionView, {
    state: pageState({
      status: statusFixture({
        job: {
          id: "j1", trigger: "manual", state: "running", startedAt: NOW, finishedAt: null, items: [],
          totals: { total: 3, completed: 1, failed: 0, skipped: 0 },
        },
      }),
    }),
    t: null,
  });
  assert.ok(running.includes('data-job-strip="running"'), "running job strip is visible across tabs");
  assert.ok(running.includes("进度：1/3（失败 0，跳过 0）"));
});

test("DetailsBlock: filters, accordions and the per-bucket row cap", () => {
  const sessions = Array.from({ length: 12 }, (_, index) =>
    sessionRow({
      sessionId: `sess-${String(index).padStart(8, "0")}`,
      title: `会话 ${index}`,
      lastProcessedAt: NOW,
    }),
  );
  const html = render(C.DetailsBlock, {
    status: statusFixture({ sessions }),
    t: null,
  });
  assert.ok(html.includes('data-filter="search"'));
  assert.ok(html.includes('data-filter="state"'));
  assert.ok(html.includes('data-filter="level"'));
  assert.ok(html.includes('data-filter="backup"'));
  assert.ok(html.includes('data-action="expand-all"'));
  assert.ok(html.includes('data-action="collapse-all"'));
  assert.ok(html.includes("显示全部 12 条"));
  assert.equal((html.match(/data-action="open-digest"/g) ?? []).length, 10, "only the first 10 rows render before Show all");
  assert.ok(html.includes("显示 12 / 12 个会话"));
  assert.ok(html.includes('data-action="toggle-project"'));
  assert.ok(html.includes('data-action="toggle-bucket"'));
  assert.ok(html.includes('data-details-count="true"'));
});

test("Banners and ErrorState localize controller keys while preserving raw Host messages", () => {
  const { en } = bundle.exports;
  const t = translator(en);
  const notice = render(C.Banners, {
    status: statusFixture(),
    state: { phase: "ready", notice: "自动归档检查完成：新归档 2 个，跳过 1 个。", noticeKey: "notice.sweepComplete", noticeParams: { archived: 2, skipped: 1 } },
    t,
  });
  assert.ok(notice.includes("Auto-archive check finished: 2 newly archived, 1 skipped."));
  const rawNotice = render(C.Banners, {
    status: statusFixture(),
    state: { phase: "ready", notice: "Host 原始消息" },
    t,
  });
  assert.ok(rawNotice.includes("Host 原始消息"), "unknown notices keep the Host text");
  const error = render(C.ErrorState, {
    state: { phase: "error", error: "无法读取归档压缩状态", errorKey: "error.statusFailed" },
    t,
  });
  assert.ok(error.includes("Failed to read archive compression status"));
});

test("DigestModal renders localized input disclosure and AI usage", () => {
  const { en } = bundle.exports;
  const html = render(C.DigestModal, {
    detail: detailFixture({
      inputMeta: { source: "log", extractedChars: 1000, sentChars: 700, truncated: true, chunks: 1 },
      usage: { calls: 2, inputTokens: 100, cacheReadTokens: 20, cacheWriteTokens: 0, outputTokens: 40, reasoningTokens: 7, totalTokens: 160 },
    }),
    t: translator(en),
  });
  assert.ok(html.includes("Digest input: current session log · 1000 characters extracted · 700 characters sent · truncated · 1 chunks"));
  assert.ok(html.includes("AI usage (2 calls reported): input 100 (cache read 20) · output 40 (reasoning 7) · total 160 tokens"));
  assert.ok(html.includes("Force regenerate AI digest"), "level 3 detail shows the localized regenerate button");
});

// ---------------------------------------------------------------------------
// Static render (pure presentational components, explicit props)
// ---------------------------------------------------------------------------

test("OverviewCards/HeaderView: zero bytes -> 0 B / 0%, header totals subtitle", () => {
  const html = render(C.OverviewCards, { status: statusFixture() });
  assert.ok(html.includes("归档占用"));
  assert.ok(html.includes("压缩前占用"));
  assert.ok(html.includes("已节省"));
  assert.ok(html.includes("0 B"));
  assert.ok(html.includes("0%"));
  assert.ok(html.includes("无损重封装 0 B / AI 摘要 0 B"));
  assert.ok(html.includes("备份占用"));
  assert.ok(html.includes("0 B（0 个文件）"));
  assert.ok(html.includes("不计入归档占用"));
  const rich = render(C.OverviewCards, {
    status: statusFixture({
      totals: {
        archivedSessions: 2, originalFileBytes: 3072, currentFileBytes: 2048, savedFileBytes: 1024, savedPct: 33.3,
        losslessSavedBytes: 512, digestSavedBytes: 512, backupBytes: 4096, backupFiles: 2,
      },
    }),
  });
  assert.ok(rich.includes("2 KB"));
  assert.ok(rich.includes("3 KB"));
  assert.ok(rich.includes("1 KB"));
  assert.ok(rich.includes("33.3%"));
  assert.ok(rich.includes("4 KB（2 个文件）"));
  const header = render(C.HeaderView, { status: statusFixture({ totals: { ...statusFixture().totals, archivedSessions: 3, currentFileBytes: 2048 } }) });
  assert.ok(header.includes("归档压缩"));
  assert.ok(header.includes("已归档 3 个会话 · 当前占用 2 KB"));
  const manifestVersion = JSON.parse(readFileSync(join(REPO_ROOT, "package.json"), "utf8")).version;
  assert.ok(header.includes(`v${manifestVersion}`), "header shows the injected plugin version");
  assert.ok(header.includes(`data-plugin-version="${manifestVersion}"`));
});

test("EmptyState / ErrorState: exact Chinese literals", () => {
  const empty = render(C.EmptyState, { status: statusFixture() });
  assert.ok(empty.includes("暂无归档会话。归档会话后，可在此查看占用与压缩情况。"));
  const error = render(C.ErrorState, { error: "boom" });
  assert.ok(error.includes("无法读取归档压缩状态：boom"));
  assert.ok(error.includes("重试"));
  const errorFromState = render(C.ErrorState, { state: { phase: "error", error: "状态存储不可用" } });
  assert.ok(errorFromState.includes("无法读取归档压缩状态：状态存储不可用"));
});

test("SettingsBlock: 6 auto-archive options, hint, toggles, backup modes, LLM route, invalid/saving/save-error states", () => {
  const form = createFakeForm();
  const html = render(C.SettingsBlock, { form, status: statusFixture() });
  for (const label of ["永久不自动归档", "3 天", "5 天", "7 天", "15 天", "30 天"]) {
    assert.ok(html.includes(label), `option ${label}`);
  }
  assert.ok(html.includes("闲置时间达到所选天数后自动归档；保护运行中、打开中、置顶、待交互、冷却期（取消归档后 24 小时）会话。"));
  assert.ok(html.includes("启用归档压缩"));
  assert.ok(html.includes("自动压缩已归档会话"));
  // S-P2-3 (rev4 §8.2): fixed zh privacy hint adjacent to the autoCompress control.
  const privacyHint = "开启后，自动压缩周期会把抽取后的会话内容发送给你在 DSH 中配置的模型路由。";
  assert.ok(html.includes(privacyHint), "autoCompress privacy hint literal is rendered");
  assert.ok(html.includes('data-hint="auto-compress-privacy"'), "privacy hint carries its stable marker");
  const autoCompressIdx = html.indexOf('name="autoCompress"');
  const privacyIdx = html.indexOf(privacyHint);
  const backupIdx = html.indexOf('name="backupMode"');
  assert.ok(autoCompressIdx >= 0 && privacyIdx > autoCompressIdx && backupIdx > privacyIdx, "privacy hint appears right after autoCompress and before backupMode");
  const { zh, en } = bundle.exports;
  assert.equal(zh.autoCompressPrivacyHint, privacyHint, "zh dictionary entry equals the fixed literal");
  assert.equal(typeof en.autoCompressPrivacyHint, "string");
  assert.ok(en.autoCompressPrivacyHint.length > 0, "en privacy hint exists");
  assert.notEqual(en.autoCompressPrivacyHint, zh.autoCompressPrivacyHint, "en privacy hint is translated");
  assert.match(en.autoCompressPrivacyHint, /[A-Za-z]/, "en privacy hint is English text");
  const enHtml = render(C.SettingsBlock, { form, status: statusFixture(), t: (key) => en[key] ?? key });
  assert.ok(enHtml.includes(en.autoCompressPrivacyHint), "en locale renders the en privacy hint");
  assert.ok(enHtml.includes('data-hint="auto-compress-privacy"'));
  assert.ok(html.includes("不保留备份（none）"));
  assert.ok(html.includes("保留备份（keep）"));
  assert.ok(html.includes("模型路由：test/fake"));
  // LLM unavailable variants
  const noModel = render(C.SettingsBlock, { form, status: statusFixture({ llm: { available: false, reason: "NO_MODEL_ROUTE" } }) });
  assert.ok(noModel.includes("模型路由不可用：L2–L5 会自动降级 L1 无损重封装，模型恢复后可重新扫描升级"));
  const noService = render(C.SettingsBlock, { form, status: statusFixture({ llm: { available: false, reason: "NO_LLM_SERVICE" } }) });
  assert.ok(noService.includes("LLM 服务不可用"));
  // invalid raw form value
  const invalidForm = createFakeForm({ autoArchiveDays: 4 });
  const invalid = render(C.SettingsBlock, { form: invalidForm, status: statusFixture() });
  assert.ok(invalid.includes(INVALID_SETTINGS_MESSAGE));
  assert.ok(invalid.includes("配置值无效，已按默认值显示"));
  // saving / settings error
  const saving = render(C.SettingsBlock, { form, status: statusFixture(), saving: true });
  assert.ok(saving.includes("保存中…"));
  const saveError = render(C.SettingsBlock, { form, status: statusFixture(), settingsError: "保存失败，请重试" });
  assert.ok(saveError.includes("保存失败，请重试"));
  assert.equal(SETTINGS_SAVE_ERROR, "保存失败，请重试");
});

test("Banners: no AI route, runtime zstd unsupported, compression disabled, invalid settings", () => {
  const noModel = render(C.Banners, { status: statusFixture({ llm: { available: false, reason: "NO_MODEL_ROUTE" } }) });
  assert.ok(noModel.includes("模型路由不可用：L2–L5 会自动降级 L1 无损重封装，模型恢复后可重新扫描升级"));
  const runtime = render(C.Banners, { status: statusFixture({ runtime: { node: "v22", zstd: false } }) });
  assert.ok(runtime.includes("当前 Node 运行时不支持 zstd，归档压缩不可用。"));
  const disabled = render(C.Banners, { status: statusFixture({ settings: { ...SETTINGS, compressionEnabled: false } }) });
  assert.ok(disabled.includes("归档压缩已关闭；设置页仍可查看占用与摘要。"));
  const invalid = render(C.Banners, { status: statusFixture(), form: { autoArchiveDays: 4 } });
  assert.ok(invalid.includes("配置值无效，已按默认值显示"));
  const clean = render(C.Banners, { status: statusFixture() });
  assert.ok(!clean.includes("未配置模型路由"));
});

test("SkippedSummary: every skip reason renders its exact Chinese label (§8.4)", () => {
  const labels = {
    LIVE: "会话正在运行或已打开",
    MISSING_LOG: "归档记录存在但日志缺失",
    FORMAT_UNSUPPORTED: "存储格式不受支持（仅支持 v4 zstd JSONL）",
    VERSION_UNSUPPORTED: "会话格式版本不是 v4",
    SEEDED: "Fork 派生的 seeded 会话（保护血缘）",
    ORIGIN_UNSUPPORTED: "子代理/支线等非主会话（v1 跳过）",
    DELEGATION_UNSUPPORTED: "子代理/委派会话",
    RECOVERY_REQUIRED: "上次改写待恢复，已阻断",
    NO_METADATA: "缺少可信的最近提示时间",
    BLANK: "空会话",
    NO_PROJECT: "无法确定所属项目",
    EMPTY_CONTENT: "无可压缩内容",
    TOO_RECENT: "归档不足 1 天（L0 不处理）",
    UP_TO_DATE: "已是最新压缩状态",
    NO_GAIN: "压缩后不会更小，已跳过",
    NO_MODEL: "未配置模型路由",
  };
  const skipped = Object.keys(labels).map((reason, index) => ({ sessionId: `s${index}`, reason }));
  const html = render(C.SkippedSummary, { skipped });
  for (const [reason, label] of Object.entries(labels)) {
    assert.ok(html.includes(label), `${reason} -> ${label}`);
  }
});

test("ActionsBlock: scan shows progress and blocks repeats; action errors render next to the controls", () => {
  const baseState = {
    phase: "ready", error: null, status: statusFixture(), scan: null, selected: new Set(),
    scanning: true, confirmOpen: false, digest: null, digestError: null,
    polling: false, saving: false, settingsError: null, notice: null, sweeping: false,
  };
  const scanningHtml = render(C.ActionsBlock, { status: statusFixture(), state: baseState });
  assert.ok(scanningHtml.includes("正在扫描…"), "scan button label switches while scanning");
  assert.ok(!scanningHtml.includes(">扫描预览<"));
  assert.match(scanningHtml, /data-action="scan"[^>]*disabled/);
  assert.match(scanningHtml, /data-scanning="true"/);
  assert.ok(scanningHtml.includes("正在读取并校验归档会话日志"));
  const errorHtml = render(C.ActionsBlock, {
    status: statusFixture(),
    state: { ...baseState, scanning: false, error: "扫描失败" },
  });
  assert.match(errorHtml, /data-error="action"[^>]*>扫描失败</);
  assert.ok(!/data-action="scan"[^>]*disabled/.test(errorHtml), "scan is available again after a failure");
});

test("ActionsBlock: refresh shows a spinner and disables while refreshing; starting disables scan/start", () => {
  const refreshingHtml = render(C.ActionsBlock, {
    status: statusFixture(),
    state: { phase: "ready", scanning: false, refreshing: true, starting: false },
  });
  assert.ok(refreshingHtml.includes("刷新中…"));
  assert.match(refreshingHtml, /data-action="refresh"[^>]*disabled/);
  assert.match(refreshingHtml, /data-action="refresh"[^>]*aria-busy="true"/);
  assert.match(refreshingHtml, /data-spinner="true"/);
  const startingHtml = render(C.ActionsBlock, {
    status: statusFixture(),
    state: { phase: "ready", scanning: false, refreshing: false, starting: true },
  });
  assert.match(startingHtml, /data-action="scan"[^>]*disabled/);
  assert.match(startingHtml, /data-action="start"[^>]*disabled/);
});

test("ActionsBlock: confirm panel replaces the start button and sits above the candidate table; rescan label and scan time", () => {
  const scan = scanFixture({
    candidates: [candidate({ sessionId: "s1", blocked: null })],
    totals: { candidates: 1, lossless: 0, digest: 1, record: 0, skipped: 0, upToDate: 0 },
  });
  const state = {
    phase: "ready", error: null, status: statusFixture(), scan, selected: new Set(["s1"]),
    scanning: false, starting: false, confirmOpen: true, refreshing: false,
    polling: false, saving: false, settingsError: null, notice: null, sweeping: false,
  };
  const html = render(C.ActionsBlock, { status: statusFixture(), scan, state });
  assert.ok(!html.includes('data-action="start"'), "start is hidden while the confirm panel is open");
  assert.ok(html.includes('data-confirm="open"'));
  assert.ok(html.includes("重新扫描"));
  assert.ok(html.includes("扫描于"));
  assert.ok(html.indexOf('data-confirm="open"') < html.indexOf('class="ac-candidates"'), "confirm panel is above the candidate table");

  const scanningHtml = render(C.ActionsBlock, { status: statusFixture(), scan, state: { ...state, scanning: true, confirmOpen: false } });
  assert.match(scanningHtml, /data-action="start"[^>]*disabled/, "start is disabled while a rescan with an old preview is in flight");
});

test("ConfirmPanel: zero selection disables confirm and explains the requirement", () => {
  const scan = scanFixture({ candidates: [candidate({ sessionId: "s1", blocked: null })] });
  const html = render(C.ConfirmPanel, { scan, selected: new Set() });
  assert.match(html, /data-action="confirm"[^>]*disabled/);
  assert.ok(html.includes("请先在预览表中勾选至少一个会话。"));
});

test("CandidateTable: rows, blocked NO_MODEL row disabled, action/level labels, default selection", () => {
  const scan = scanFixture({
    candidates: [
      candidate({ sessionId: "s1", title: "会话一", projectKey: "proj-a", level: 3, action: "digest", blocked: null }),
      candidate({ sessionId: "s2", title: "会话二", projectKey: "proj-b", level: 2, action: "digest", blocked: "NO_MODEL" }),
      candidate({ sessionId: "s3", title: "会话三", projectKey: "proj-a", level: 1, action: "lossless", blocked: null }),
    ],
  });
  const html = render(C.CandidateTable, { scan, selected: new Set(["s1"]) });
  assert.ok(html.includes("会话一"));
  assert.ok(html.includes("proj-a"));
  assert.ok(html.includes("AI 摘要"));
  assert.ok(html.includes("无损重封装"));
  assert.ok(html.includes("L3 月桶·中摘要"));
  assert.ok(html.includes("未配置模型路由"));
  assert.match(html, /data-session-id="s2"[^>]*disabled/);
  assert.match(html, /data-session-id="s1"[^>]*checked/);
  assert.ok(!/data-session-id="s1"[^>]*disabled/.test(html));
  const emptyHtml = render(C.CandidateTable, { scan: scanFixture() });
  assert.ok(emptyHtml.includes("没有可压缩的候选会话。"));
});

test("ConfirmPanel: irreversible + privacy + count texts are verbatim; buttons present", () => {
  const scan = scanFixture({
    candidates: [
      candidate({ sessionId: "s1", level: 3, action: "digest" }),
      candidate({ sessionId: "s2", level: 1, action: "lossless" }),
      candidate({ sessionId: "s3", level: 2, action: "digest" }),
    ],
  });
  const html = render(C.ConfirmPanel, { scan, selected: new Set(["s1", "s2", "s3"]) });
  assert.ok(html.includes("压缩后将重写归档会话日志（不可逆，建议首次使用前设置备份模式为 keep）。"));
  assert.ok(html.includes("压缩时会将抽取后的会话内容发送给你在 DSH 中配置的模型路由；插件不读取或保存密钥，也不向其它第三方发送数据。"));
  assert.ok(html.includes("将处理 3 个会话（无损重封装 1 个，AI 摘要 2 个）。"));
  assert.ok(html.includes("确认压缩"));
  assert.ok(html.includes("取消"));
  // Explicit counts props also honored.
  const explicit = render(C.ConfirmPanel, { scan, counts: { n: 5, a: 2, b: 3 } });
  assert.ok(explicit.includes("将处理 5 个会话（无损重封装 2 个，AI 摘要 3 个）。"));
});

test("ConfirmPanel: confirm and cancel show loading and disable while the run request is in flight", () => {
  const scan = scanFixture({ candidates: [candidate({ sessionId: "s1", blocked: null })] });
  const html = render(C.ConfirmPanel, { scan, selected: new Set(["s1"]), state: { phase: "ready", starting: true } });
  assert.ok(html.includes("正在启动…"));
  assert.match(html, /data-action="confirm"[^>]*disabled/);
  assert.match(html, /data-action="cancel"[^>]*disabled/);
  assert.match(html, /data-spinner="true"/);
});

test("JobProgress: running/completed/failed states and the cannot-cancel note", () => {
  const runningJob = {
    id: "j1", trigger: "manual", state: "running", startedAt: NOW, finishedAt: null,
    items: [{ sessionId: "abcdef123456", projectKey: "p", bucketKey: "2026-11", level: 3, action: "digest", state: "running" }],
    totals: { total: 1, completed: 0, failed: 0, skipped: 0 },
  };
  const running = render(C.JobProgress, { job: runningJob });
  assert.ok(running.includes("状态：运行中（running）"));
  assert.ok(running.includes("进度：0/1（失败 0，跳过 0）"));
  assert.ok(running.includes("运行期间不可取消"));
  assert.ok(running.includes("abcdef12"));
  const completed = render(C.JobProgress, { job: { ...runningJob, state: "completed", finishedAt: NOW, totals: { total: 1, completed: 1, failed: 0, skipped: 0 } } });
  assert.ok(completed.includes("状态：已完成（completed）"));
  assert.ok(!completed.includes("运行期间不可取消"));
  const failed = render(C.JobProgress, { job: { ...runningJob, state: "failed", items: [{ ...runningJob.items[0], state: "failed", beforeBytes: 848850, error: { code: "RATE_LIMIT", message: "限流" } }] } });
  assert.ok(failed.includes("状态：失败（failed）"));
  assert.ok(failed.includes("任务失败"));
  assert.ok(failed.includes("RATE_LIMIT: 限流"));
  assert.ok(failed.includes(`原始 ${formatBytes(848850)}`), "failed item shows its original size");
  assert.ok(!failed.includes("→ 0 B"), "missing afterBytes must not render as 0 B");
  const sized = render(C.JobProgress, { job: { ...runningJob, state: "completed", items: [{ ...runningJob.items[0], state: "completed", beforeBytes: 848850, afterBytes: 4096 }] } });
  assert.ok(sized.includes(`${formatBytes(848850)} → ${formatBytes(4096)}`), "both sizes render when present");
});

test("DigestModal: digest lists with （无）, chain, model/level, error and digest error texts, close button", () => {
  const detail = detailFixture();
  const html = render(C.DigestModal, { detail });
  assert.ok(html.includes("摘要标题"));
  assert.ok(html.includes("摘要内容"));
  assert.ok(html.includes("要点A"));
  assert.ok(html.includes("a.ts"));
  assert.ok(html.includes("待办A"));
  assert.ok(html.includes("级别/桶：L3 月桶·中摘要 · 2026-11"));
  assert.ok(html.includes("模型：test/fake"));
  assert.ok(html.includes("initial"));
  assert.equal((html.match(/（无）/g) ?? []).length >= 3, true, "empty decisions/preferences/… lists render （无）");
  assert.ok(html.includes("关闭"));
  assert.ok(html.includes('class="ac-digest-body"'), "digest content scrolls inside a fixed header/footer shell");
  assert.ok(html.includes('class="ac-digest-grid"'), "digest lists are grouped into cards");
  assert.ok(html.includes('class="ac-digest-footer"'), "action buttons stay pinned to the dialog footer");
  const failed = render(C.DigestModal, { detail: detailFixture({ error: { code: "RATE_LIMIT", message: "限流", at: NOW } }) });
  assert.ok(failed.includes("失败错误：RATE_LIMIT：限流"));
  const digestError = render(C.DigestModal, { digestError: "boom" });
  assert.ok(digestError.includes("无法读取会话摘要：boom"));
  const noChain = render(C.DigestModal, { detail: detailFixture({ chain: [], digest: { ...detail.digest, facts: [], decisions: [], files: [], preferences: [], openItems: [] } }) });
  assert.ok(noChain.includes("处理链（chain）"));
});

test("DigestModal: input disclosure and AI usage are rendered with real counters", () => {
  const html = render(C.DigestModal, { detail: detailFixture({
    inputMeta: { source: "log", extractedChars: 1000, sentChars: 700, truncated: true, chunks: 1 },
    usage: { calls: 2, inputTokens: 100, cacheReadTokens: 20, cacheWriteTokens: 0, outputTokens: 40, reasoningTokens: 7, totalTokens: 160 },
  }) });
  assert.ok(html.includes("摘要输入：当前会话日志 · 抽取 1000 字符 · 实际发送 700 字符 · 已裁剪 · 1 块"));
  assert.ok(html.includes("AI 用量（已回报 2 次调用）：输入 100（缓存读 20） · 输出 40（推理 7） · 合计 160 tokens"));
});

test("DigestModal: restore and force-redigest buttons show loading and disable while running", () => {
  const detail = detailFixture({ backupAvailable: true });
  const restoring = render(C.DigestModal, {
    detail,
    state: { phase: "ready", restoring: "sess-12345678", redigesting: null },
  });
  assert.ok(restoring.includes("恢复中…"));
  assert.match(restoring, /data-action="restore-backup"[^>]*disabled/);
  const redigesting = render(C.DigestModal, {
    detail,
    state: { phase: "ready", restoring: null, redigesting: "sess-12345678" },
  });
  assert.ok(redigesting.includes("正在重新生成…"));
  assert.match(redigesting, /data-action="force-redigest"[^>]*disabled/);
  assert.match(redigesting, /data-spinner="true"/);
});

test("DetailsBlock: project -> bucket -> session rows with state/level/bytes/view-digest, disabled without record", () => {
  const status = statusFixture({
    sessions: [
      sessionRow({ sessionId: "sess-aaaa1111", title: "已完成会话", state: "completed", level: 3, lastProcessedAt: NOW }),
      sessionRow({ sessionId: "sess-bbbb2222", title: "未处理会话", state: "unprocessed", level: 0, mode: "original", lastProcessedAt: null, bucketKey: null }),
      sessionRow({ sessionId: "sess-cccc3333", title: "失败会话", state: "failed", error: { code: "RATE_LIMIT", message: "限流", at: NOW } }),
    ],
    projects: [{ projectKey: "proj-a", title: "项目甲", totals: { sessions: 3, originalFileBytes: 6144, currentFileBytes: 3072, savedFileBytes: 3072, savedPct: 50 }, buckets: [{ bucketKey: "2026-11", level: 3, sessions: 1, originalFileBytes: 2048, currentFileBytes: 1024, savedFileBytes: 1024, savedPct: 50, lastProcessedAt: NOW }] }],
  });
  const html = render(C.DetailsBlock, { status });
  assert.ok(html.includes("项目甲"));
  assert.ok(html.includes("项目：proj-a"));
  assert.ok(html.includes("已完成会话"));
  assert.ok(html.includes("未处理会话"));
  assert.ok(html.includes("失败会话"));
  assert.ok(html.includes("已完成"));
  assert.ok(html.includes("未处理"));
  assert.ok(html.includes("失败"));
  assert.ok(html.includes("L3 月桶·中摘要"));
  assert.ok(html.includes("L0 未处理"));
  assert.ok(html.includes("RATE_LIMIT"));
  assert.ok(html.includes("查看摘要"));
  assert.match(html, /data-session-id="sess-bbbb2222"[^]*?data-action="open-digest"[^>]*disabled/);
  assert.ok(html.includes('class="ac-table-scroll"'), "session table scrolls horizontally instead of squeezing columns");
  assert.ok(html.includes('data-label="操作"'), "cells carry labels for the narrow card layout");
  assert.ok(html.includes('class="ac-row-actions"'), "action buttons stay in a nowrap row");
});

test("DetailsBlock: digest and restore actions show loading and block repeated clicks", () => {
  const status = statusFixture({
    sessions: [sessionRow({ sessionId: "sess-aaaa1111", lastProcessedAt: NOW, backupAvailable: true })],
  });
  const digestLoading = render(C.DetailsBlock, {
    status,
    state: { phase: "ready", digestLoading: "sess-aaaa1111", restoring: null },
  });
  assert.ok(digestLoading.includes("读取中…"));
  assert.match(digestLoading, /data-action="open-digest"[^>]*disabled/);
  assert.match(digestLoading, /data-action="open-digest"[^>]*aria-busy="true"/);
  const restoring = render(C.DetailsBlock, {
    status,
    state: { phase: "ready", digestLoading: null, restoring: "sess-aaaa1111" },
  });
  assert.ok(restoring.includes("恢复中…"));
  assert.match(restoring, /data-action="restore-backup"[^>]*disabled/);
  assert.match(restoring, /data-spinner="true"/);
});

test("DigestOverlay: fixed full-screen layer with mask, modal semantics and digest content", () => {
  const html = renderToStaticMarkup(h(C.DigestOverlay, { onClose: () => {} }, h(C.DigestModal, { detail: detailFixture() })));
  assert.ok(html.includes('data-component="DigestOverlay"'));
  assert.ok(html.includes('class="ac-modal-mask"'));
  assert.ok(html.includes('role="dialog"'));
  assert.ok(html.includes('aria-modal="true"'));
  assert.ok(html.includes("摘要内容"));
  assert.ok(html.includes("关闭"));
});

test("ArchiveCompressionView: page state reaches the details rows (digest/restore loading disables and shows in-flight text)", () => {
  const digestLoading = render(C.ArchiveCompressionView, {
    state: pageState({ digestLoading: "sess-aaaa1111" }),
    t: null,
  });
  assert.ok(digestLoading.includes("读取中…"));
  assert.match(digestLoading, /data-action="open-digest"[^>]*disabled/);
  assert.match(digestLoading, /data-action="open-digest"[^>]*aria-busy="true"/);
  const restoring = render(C.ArchiveCompressionView, {
    state: pageState({
      restoring: "sess-aaaa1111",
      status: statusFixture({
        totals: {
          archivedSessions: 1, originalFileBytes: 2048, currentFileBytes: 1024, savedFileBytes: 1024, savedPct: 50,
          losslessSavedBytes: 0, digestSavedBytes: 1024, backupBytes: 1024, backupFiles: 1,
        },
        sessions: [sessionRow({ sessionId: "sess-aaaa1111", lastProcessedAt: NOW, backupAvailable: true })],
      }),
    }),
    t: null,
  });
  assert.ok(restoring.includes("恢复中…"));
  assert.match(restoring, /data-action="restore-backup"[^>]*disabled/);
});

test("ArchiveCompressionView: digest opens as a fixed overlay modal, and the page ships its fixed-position CSS", () => {
  const detail = detailFixture();
  const html = render(C.ArchiveCompressionView, {
    state: pageState({ digest: { sessionId: detail.sessionId, detail } }),
    t: null,
  });
  assert.ok(html.includes('data-component="DigestOverlay"'));
  assert.ok(html.includes("摘要内容"));
  assert.ok(html.includes('aria-modal="true"'));
  assert.match(html, /\.ac-modal-overlay\s*\{[^}]*position:\s*fixed/);
  assert.match(html, /\.ac-modal-overlay\s*\{[^}]*z-index:/);
  assert.match(html, /\.ac-modal\s*\{[^}]*display:\s*flex/);
  assert.match(html, /\.ac-digest-body\s*\{[^}]*overflow-y:\s*auto/);
});

// ---------------------------------------------------------------------------
// createFetchJson
// ---------------------------------------------------------------------------

test("createFetchJson: resolves URL against baseURI, same-origin credentials, JSON headers/body, GET has no body, throws on non-2xx / ok:false", async () => {
  const requests = [];
  const fetchStub = async (url, init) => {
    requests.push({ url, init });
    if (url.includes("/fail")) return { ok: false, status: 500, json: async () => ({ ok: false, error: { code: "INTERNAL", message: "状态存储不可用" } }) };
    if (url.includes("/soft-fail")) return { ok: true, status: 200, json: async () => ({ ok: false, error: { code: "JOB_RUNNING", message: "已有任务运行中" } }) };
    return { ok: true, status: 200, json: async () => ({ ok: true, value: 1 }) };
  };
  const fetchJson = createFetchJson({ baseURI: "http://example.test/app/", fetch: fetchStub });
  assert.equal(resolveApiUrl("/api/archive-compression/status", "http://example.test/app/"), "http://example.test/app/api/archive-compression/status");
  assert.equal(resolveApiUrl("/api/archive-compression/status"), "/api/archive-compression/status");
  const result = await fetchJson("/api/archive-compression/status", { method: "GET" });
  assert.deepEqual(result, { ok: true, value: 1 });
  assert.equal(requests[0].url, "http://example.test/app/api/archive-compression/status");
  assert.equal(requests[0].init.method, "GET");
  assert.equal(requests[0].init.credentials, "same-origin");
  assert.deepEqual(requests[0].init.headers, { "content-type": "application/json" });
  assert.equal("body" in requests[0].init, false);
  await fetchJson("/api/archive-compression/scan", { method: "POST", body: {} });
  assert.equal(requests[1].init.method, "POST");
  assert.equal(requests[1].init.body, "{}");
  await fetchJson("/api/archive-compression/run", { method: "POST", body: { confirm: true, sessionIds: ["s1"] } });
  assert.equal(requests[2].init.body, '{"confirm":true,"sessionIds":["s1"]}');
  await assert.rejects(() => fetchJson("/fail"), /状态存储不可用/);
  await assert.rejects(() => fetchJson("/soft-fail"), /已有任务运行中/);
});

// ---------------------------------------------------------------------------
// Controller
// ---------------------------------------------------------------------------

function controllerFixture(handler, options = {}) {
  const fake = createFakeFetchJson(handler);
  const form = createFakeForm();
  const controller = createArchivePageController({ fetchJson: fake.fetchJson, form, now: () => NOW, ...options });
  return { fake, form, controller };
}

const statusBody = (overrides = {}) => ({ status: 200, body: statusFixture(overrides) });

test("controller status single-flight: polling shares one in-flight request; refresh waits then fetches fresh", async () => {
  let release;
  const gate = new Promise((resolve) => { release = resolve; });
  let gated = true;
  const { fake, controller } = controllerFixture(async (path) => {
    assert.equal(path, "/api/archive-compression/status");
    if (gated) {
      gated = false;
      await gate;
    }
    return statusFixture();
  });
  const first = controller.loadStatus();
  const second = controller.loadStatus();
  const third = controller.loadStatus();
  assert.equal(fake.calls.length, 1, "concurrent polls share the single in-flight status request");
  const refresh = controller.refresh();
  assert.equal(controller.getState().refreshing, true);
  release();
  await Promise.all([first, second, third, refresh]);
  assert.equal(fake.calls.length, 2, "refresh waits for the in-flight poll and then issues a fresh request");
  assert.equal(controller.getState().refreshing, false);
  controller.dispose();
});

test("controller loadStatus: loading -> ready, one GET status; failure -> error state, retry recovers", async () => {
  let fail = true;
  const { fake, controller } = controllerFixture(async (path, init) => {
    assert.equal(path, "/api/archive-compression/status");
    assert.equal(init.method, "GET");
    if (fail) throw new Error("boom");
    return statusFixture();
  });
  assert.equal(controller.getState().phase, "loading");
  await controller.loadStatus();
  assert.equal(controller.getState().phase, "error");
  assert.ok(controller.getState().error.includes("boom"));
  assert.equal(fake.calls.length, 1);
  fail = false;
  await controller.loadStatus();
  assert.equal(controller.getState().phase, "ready");
  assert.equal(controller.getState().status.totals.archivedSessions, 0);
  assert.equal(controller.getState().error, null);
  assert.equal(fake.calls.length, 2);
  controller.dispose();
});

test("controller scan: POST scan body {}, selects blocked===null candidates; toggleSession flips; confirmRun posts run then reloads status", async () => {
  const scanBody = scanFixture({
    candidates: [
      candidate({ sessionId: "s1", blocked: null }),
      candidate({ sessionId: "s2", blocked: "NO_MODEL" }),
      candidate({ sessionId: "s3", blocked: null }),
    ],
    totals: { candidates: 3, lossless: 0, digest: 2, record: 0, skipped: 0, upToDate: 0 },
  });
  const { fake, controller } = controllerFixture(async (path, init) => {
    if (init.method === "POST" && path === "/api/archive-compression/scan") return scanBody;
    if (init.method === "POST" && path === "/api/archive-compression/run") return { status: 202, body: { ok: true, job: { id: "j1", trigger: "manual", state: "running", startedAt: NOW, finishedAt: null, items: [], totals: { total: 2, completed: 0, failed: 0, skipped: 0 } } } };
    if (path === "/api/archive-compression/status") return statusFixture({ job: { id: "j1", trigger: "manual", state: "completed", startedAt: NOW, finishedAt: NOW, items: [], totals: { total: 2, completed: 2, failed: 0, skipped: 0 } } });
    throw new Error(`unexpected ${init.method} ${path}`);
  });
  await controller.scan();
  const scanCall = fake.calls[0];
  assert.equal(scanCall.path, "/api/archive-compression/scan");
  assert.equal(scanCall.init.method, "POST");
  assert.deepEqual(scanCall.init.body, {});
  assert.deepEqual([...controller.getState().selected].sort(), ["s1", "s3"]);
  controller.toggleSession("s1");
  assert.deepEqual([...controller.getState().selected], ["s3"]);
  controller.toggleSession("s2");
  assert.deepEqual([...controller.getState().selected], ["s3", "s2"]);
  controller.toggleSession("s2");
  assert.deepEqual([...controller.getState().selected], ["s3"]);
  controller.openConfirm();
  assert.equal(controller.getState().confirmOpen, true);
  controller.closeConfirm();
  assert.equal(controller.getState().confirmOpen, false);
  controller.openConfirm();
  const ok = await controller.confirmRun();
  assert.equal(ok, true);
  const runCall = fake.calls.find((call) => call.path === "/api/archive-compression/run");
  assert.deepEqual(runCall.init.body, { sessionIds: ["s3"], plan: [{ sessionId: "s3", bucketKey: "2026-11", level: 3, action: "digest" }], confirm: true });
  assert.equal(runCall.init.method, "POST");
  assert.equal(controller.getState().confirmOpen, false);
  assert.equal(controller.getState().phase, "ready");
  assert.equal(fake.calls.filter((call) => call.path === "/api/archive-compression/status").length, 1);
  controller.dispose();
});

test("controller scan: marks scanning during the request, ignores re-entrant clicks, clears scanning on failure", async () => {
  let release;
  const gate = new Promise((resolve) => { release = resolve; });
  const scanBody = scanFixture({
    candidates: [candidate({ sessionId: "s1", blocked: null })],
    totals: { candidates: 1, lossless: 0, digest: 1, record: 0, skipped: 0, upToDate: 0 },
  });
  const { fake, controller } = controllerFixture(async (path, init) => {
    if (init.method === "POST" && path === "/api/archive-compression/scan") {
      await gate;
      return scanBody;
    }
    throw new Error(`unexpected ${init.method} ${path}`);
  });
  assert.equal(controller.getState().scanning, false);
  const first = controller.scan();
  assert.equal(controller.getState().scanning, true, "state exposes the in-flight scan");
  assert.equal(await controller.scan(), null, "a second click is ignored while scanning");
  assert.equal(fake.calls.length, 1, "re-entrant scan does not issue another request");
  release();
  await first;
  assert.equal(controller.getState().scanning, false);
  assert.equal(controller.getState().error, null);
  assert.deepEqual([...controller.getState().selected], ["s1"]);
  controller.dispose();

  const failing = controllerFixture(async () => { throw new Error("扫描失败"); });
  await failing.controller.scan();
  assert.equal(failing.controller.getState().scanning, false, "scanning clears when the request fails");
  assert.equal(failing.controller.getState().error, "扫描失败");
  failing.controller.dispose();
});

test("controller action busy flags: refresh, confirmRun, openDigest, restore and redigest expose in-flight state and ignore repeats", async () => {
  let releaseStatus; const statusGate = new Promise((resolve) => { releaseStatus = resolve; });
  let releaseRun; const runGate = new Promise((resolve) => { releaseRun = resolve; });
  let releaseSession; const sessionGate = new Promise((resolve) => { releaseSession = resolve; });
  let releaseRestore; const restoreGate = new Promise((resolve) => { releaseRestore = resolve; });
  const scanBody = scanFixture({
    candidates: [candidate({ sessionId: "s1", blocked: null }), candidate({ sessionId: "s2", blocked: null })],
    totals: { candidates: 2, lossless: 0, digest: 2, record: 0, skipped: 0, upToDate: 0 },
  });
  const runBody = { status: 202, body: { ok: true, job: { id: "j1", trigger: "manual", state: "running", startedAt: NOW, finishedAt: null, items: [], totals: { total: 1, completed: 0, failed: 0, skipped: 0 } } } };
  const { fake, controller } = controllerFixture(async (path, init) => {
    if (path === "/api/archive-compression/status") { await statusGate; return statusFixture(); }
    if (path === "/api/archive-compression/scan") return scanBody;
    if (path === "/api/archive-compression/run") { await runGate; return runBody; }
    if (path.startsWith("/api/archive-compression/session?id=")) { await sessionGate; return { ok: true, session: detailFixture() }; }
    if (path === "/api/archive-compression/restore") { await restoreGate; return { ok: true, restored: true }; }
    throw new Error(`unexpected ${init.method} ${path}`);
  });

  const refreshPromise = controller.refresh();
  assert.equal(controller.getState().refreshing, true);
  assert.equal(await controller.refresh(), null, "second refresh while refreshing is ignored");
  releaseStatus();
  await refreshPromise;
  assert.equal(controller.getState().refreshing, false);
  assert.equal(fake.calls.filter((call) => call.path === "/api/archive-compression/status").length, 1);

  await controller.scan();
  controller.openConfirm();
  const runPromise = controller.confirmRun();
  assert.equal(controller.getState().starting, true);
  assert.equal(await controller.confirmRun(), false, "second confirm while starting is ignored");
  releaseRun();
  assert.equal(await runPromise, true);
  assert.equal(controller.getState().starting, false);

  const digestPromise = controller.openDigest("s1");
  assert.equal(controller.getState().digestLoading, "s1");
  assert.equal(await controller.openDigest("s2"), null, "second digest while loading is ignored");
  releaseSession();
  await digestPromise;
  assert.equal(controller.getState().digestLoading, null);
  assert.equal(controller.getState().digest.sessionId, "s1");

  const restorePromise = controller.restoreBackup("s1");
  assert.equal(controller.getState().restoring, "s1");
  assert.equal(await controller.restoreBackup("s2"), false, "second restore while restoring is ignored");
  releaseRestore();
  assert.equal(await restorePromise, true);
  assert.equal(controller.getState().restoring, null);

  const redigestPromise = controller.forceRedigest("s1");
  assert.equal(controller.getState().redigesting, "s1");
  assert.equal(await controller.forceRedigest("s2"), false, "second redigest while redigesting is ignored");
  assert.equal(await redigestPromise, true);
  assert.equal(controller.getState().redigesting, null);
  controller.dispose();
});

test("controller openDigest: GET session?id=, writes digest.detail; failure sets digestError; closeDigest clears", async () => {
  let fail = false;
  const detail = detailFixture();
  const { fake, controller } = controllerFixture(async (path, init) => {
    if (path.startsWith("/api/archive-compression/session?id=")) {
      if (fail) throw new Error("not found");
      return { ok: true, session: detail };
    }
    throw new Error(`unexpected ${path}`);
  });
  await controller.openDigest("s1");
  assert.equal(fake.calls[0].path, "/api/archive-compression/session?id=s1");
  assert.equal(fake.calls[0].init.method, "GET");
  assert.equal(controller.getState().digest.sessionId, "s1");
  assert.deepEqual(controller.getState().digest.detail, detail);
  assert.equal(controller.getState().digestError, null);
  controller.closeDigest();
  assert.equal(controller.getState().digest, null);
  assert.equal(controller.getState().digestError, null);
  fail = true;
  await controller.openDigest("s2");
  assert.equal(controller.getState().digest, null);
  assert.ok(controller.getState().digestError.includes("not found"));
  controller.dispose();
});

test("controller setSetting: form.set(field,value), saving flag, failure false/throw -> 保存失败，请重试, success clears", async () => {
  let resolveSet;
  const { form, controller } = controllerFixture(async () => statusFixture());
  form.set = async (field, value) => {
    form.calls.push({ op: "set", field, value });
    await new Promise((resolveSetFn) => { resolveSet = resolveSetFn; });
    return true;
  };
  const pending = controller.setSetting("autoArchiveDays", 7);
  assert.equal(controller.getState().saving, true);
  await new Promise((resolveTick) => setImmediate(resolveTick));
  assert.deepEqual(form.calls[0], { op: "set", field: "autoArchiveDays", value: 7 });
  resolveSet();
  assert.equal(await pending, true);
  assert.equal(controller.getState().saving, false);
  assert.equal(controller.getState().settingsError, null);
  // form.set returns false
  form.set = async (field, value) => { form.calls.push({ op: "set", field, value }); return false; };
  assert.equal(await controller.setSetting("backupMode", "keep"), false);
  assert.equal(controller.getState().settingsError, "保存失败，请重试");
  assert.equal(controller.getState().saving, false);
  // form.set throws
  form.set = async () => { throw new Error("nope"); };
  assert.equal(await controller.setSetting("compressionEnabled", false), false);
  assert.equal(controller.getState().settingsError, "保存失败，请重试");
  // Success clears the error
  form.set = async () => true;
  assert.equal(await controller.setSetting("autoCompress", true), true);
  assert.equal(controller.getState().settingsError, null);
  controller.dispose();
});

test("controller polling: 2s setTimeout ticks, 3 ticks -> 3 GET status, stop/dispose stop scheduling; non-running job auto-stops", async () => {
  let jobState = "running";
  const clock = createFakeClock();
  try {
    const fake = createFakeFetchJson(async (path) => statusFixture({
      job: { id: "j1", trigger: "manual", state: jobState, startedAt: NOW, finishedAt: jobState === "running" ? null : NOW, items: [], totals: { total: 1, completed: 1, failed: 0, skipped: 0 } },
    }));
    const controller = createArchivePageController({ fetchJson: fake.fetchJson, form: createFakeForm(), now: () => NOW });
    await controller.loadStatus();
    assert.equal(fake.calls.length, 1);
    controller.startPolling();
    assert.equal(controller.getState().polling, true);
    assert.equal(clock.pendingTimeouts().length, 1);
    assert.equal(clock.pendingTimeouts()[0].ms, POLL_INTERVAL_MS);
    assert.equal(POLL_INTERVAL_MS, 2000);
    for (let i = 0; i < 3; i += 1) {
      const pending = clock.pendingTimeouts();
      assert.equal(pending.length, 1, `one pending timeout before tick ${i}`);
      await clock.tick(pending[0]);
    }
    assert.equal(fake.calls.filter((call) => call.path === "/api/archive-compression/status").length, 4);
    controller.stopPolling();
    assert.equal(controller.getState().polling, false);
    assert.equal(clock.pendingTimeouts().length, 0);
    await clock.firePendingTimeouts();
    assert.equal(fake.calls.length, 4);
    // Restart; a non-running job stops polling automatically on the next status load.
    jobState = "completed";
    controller.startPolling();
    await clock.tick(clock.pendingTimeouts()[0]);
    assert.equal(controller.getState().polling, false);
    assert.equal(clock.pendingTimeouts().length, 0);
    controller.dispose();
  } finally {
    clock.restore();
  }
});

test("controller scan caps automatic selection at MAX_BATCH and refuses extra selection with a notice", async () => {
  const candidates = Array.from({ length: MAX_BATCH + 1 }, (_, i) => candidate({ sessionId: `s${i}` }));
  const { controller } = controllerFixture(async (path, init) => {
    if (init.method === "POST" && path === "/api/archive-compression/scan") {
      return scanFixture({ candidates, totals: { candidates: candidates.length, lossless: 0, digest: candidates.length, record: 0, skipped: 0, upToDate: 0 } });
    }
    return statusFixture();
  });
  await controller.scan();
  assert.equal(controller.getState().selected.size, MAX_BATCH);
  assert.ok(controller.getState().notice.includes(`上限 ${MAX_BATCH}`));
  controller.toggleSession(`s${MAX_BATCH}`);
  assert.equal(controller.getState().selected.size, MAX_BATCH);
  assert.equal(controller.getState().selected.has(`s${MAX_BATCH}`), false);
  assert.ok(controller.getState().notice.includes(`最多处理 ${MAX_BATCH}`));
  controller.dispose();
});

test("controller scan preview cache: restored on remount, updates with selection, invalidated by status change", async () => {
  const cache = createScanCache();
  const scanBody = scanFixture({
    candidates: [
      candidate({ sessionId: "s1", blocked: null }),
      candidate({ sessionId: "s2", blocked: "NO_MODEL" }),
      candidate({ sessionId: "s3", blocked: null }),
    ],
    totals: { candidates: 3, lossless: 0, digest: 2, record: 0, skipped: 0, upToDate: 0 },
  });
  const handler = (statusOverrides = {}) => async (path, init) => {
    if (path === "/api/archive-compression/status") return statusFixture(statusOverrides);
    if (init.method === "POST" && path === "/api/archive-compression/scan") return scanBody;
    throw new Error(`unexpected ${init.method} ${path}`);
  };
  const first = controllerFixture(handler(), { scanCache: cache });
  await first.controller.loadStatus();
  await first.controller.scan();
  assert.equal(cache.read().scan, scanBody);
  assert.deepEqual([...cache.read().selected].sort(), ["s1", "s3"]);
  first.controller.toggleSession("s1");
  assert.deepEqual([...cache.read().selected], ["s3"]);
  first.controller.dispose();

  const second = controllerFixture(handler(), { scanCache: cache });
  assert.equal(second.controller.getState().scan, scanBody, "scan is restored without a new scan request");
  assert.deepEqual([...second.controller.getState().selected], ["s3"]);
  await second.controller.loadStatus();
  assert.equal(second.controller.getState().scan, scanBody, "matching status keeps the restored scan");
  second.controller.dispose();

  const changed = controllerFixture(
    handler({ totals: { ...statusFixture().totals, archivedSessions: 3, currentFileBytes: 4096 } }),
    { scanCache: cache },
  );
  assert.equal(changed.controller.getState().scan, scanBody);
  await changed.controller.loadStatus();
  assert.equal(changed.controller.getState().scan, null, "changed status invalidates the restored preview");
  assert.equal(changed.controller.getState().selected.size, 0);
  assert.ok(changed.controller.getState().notice.includes("已失效"));
  assert.equal(cache.read(), null);
  changed.controller.dispose();
});

test("controller scan preview cache expires after SCAN_CACHE_TTL_MS", async () => {
  const cache = createScanCache();
  const scanBody = scanFixture({ candidates: [candidate({ sessionId: "s1", blocked: null })] });
  const handler = async (path, init) => {
    if (path === "/api/archive-compression/status") return statusFixture();
    if (init.method === "POST" && path === "/api/archive-compression/scan") return scanBody;
    throw new Error(`unexpected ${init.method} ${path}`);
  };
  const first = controllerFixture(handler, { scanCache: cache });
  await first.controller.loadStatus();
  await first.controller.scan();
  first.controller.dispose();
  const expired = createArchivePageController({
    fetchJson: createFakeFetchJson(handler).fetchJson,
    form: createFakeForm(),
    now: () => NOW + SCAN_CACHE_TTL_MS + 1,
    scanCache: cache,
  });
  assert.equal(expired.getState().scan, null);
  assert.equal(cache.read(), null);
  expired.dispose();
});

test("controller confirm guard: openConfirm needs a selection; clearing the last selection closes the confirm panel", async () => {
  const { controller } = controllerFixture(async (path, init) => {
    if (init.method === "POST" && path === "/api/archive-compression/scan") {
      return scanFixture({ candidates: [candidate({ sessionId: "s1", blocked: null })] });
    }
    return statusFixture();
  });
  controller.openConfirm();
  assert.equal(controller.getState().confirmOpen, false, "no scan/selection: confirm stays closed");
  await controller.scan();
  controller.openConfirm();
  assert.equal(controller.getState().confirmOpen, true);
  controller.toggleSession("s1");
  assert.equal(controller.getState().selected.size, 0);
  assert.equal(controller.getState().confirmOpen, false, "unchecking the last session closes the confirm panel");
  controller.dispose();
});

test("controller confirmRun success clears the stale preview and its cache", async () => {
  const cache = createScanCache();
  const { controller } = controllerFixture(async (path, init) => {
    if (init.method === "POST" && path === "/api/archive-compression/scan") {
      return scanFixture({ candidates: [candidate({ sessionId: "s1", blocked: null })] });
    }
    if (init.method === "POST" && path === "/api/archive-compression/run") {
      return { status: 202, body: { ok: true, job: { id: "j1", trigger: "manual", state: "running", startedAt: NOW, finishedAt: null, items: [], totals: { total: 1, completed: 0, failed: 0, skipped: 0 } } } };
    }
    return statusFixture();
  }, { scanCache: cache });
  await controller.loadStatus();
  await controller.scan();
  controller.openConfirm();
  assert.equal(await controller.confirmRun(), true);
  assert.equal(controller.getState().scan, null);
  assert.equal(controller.getState().selected.size, 0);
  assert.equal(controller.getState().confirmOpen, false);
  assert.ok(controller.getState().notice.includes("重新扫描"));
  assert.equal(cache.read(), null);
  controller.dispose();
});

test("controller setSetting reloads status and clears stale scan/selection", async () => {
  const { fake, form, controller } = controllerFixture(async (path, init) => {
    if (init.method === "POST" && path === "/api/archive-compression/scan") {
      return scanFixture({ candidates: [candidate({ sessionId: "s1" })] });
    }
    return statusFixture({ settings: { ...SETTINGS, compressionEnabled: true } });
  });
  await controller.scan();
  assert.equal(controller.getState().selected.size, 1);
  assert.ok(controller.getState().scan);
  form.set = async (field, value) => { form.calls.push({ op: "set", field, value }); return true; };
  assert.equal(await controller.setSetting("compressionEnabled", true), true);
  assert.equal(controller.getState().scan, null);
  assert.equal(controller.getState().selected.size, 0);
  const statusCalls = fake.calls.filter((call) => call.path === "/api/archive-compression/status");
  assert.ok(statusCalls.length >= 1, "setSetting performs a status reload");
  controller.dispose();
});

test("controller forceRedigest/restoreBackup/runSweepNow send correct confirm payloads", async () => {
  const { fake, controller } = controllerFixture(async (path, init) => {
    if (path === "/api/archive-compression/run") return { status: 202, body: { ok: true, job: { id: "j1", trigger: "manual", state: "running", items: [], totals: { total: 1, completed: 0, failed: 0, skipped: 0 } } } };
    if (path === "/api/archive-compression/restore") return { ok: true, result: { restoredFrom: "/x" } };
    if (path === "/api/archive-compression/sweep") return { ok: true, result: { archived: ["s1"], skipped: [], aborted: null } };
    return statusFixture();
  });
  assert.equal(await controller.forceRedigest("s1"), true);
  const runCall = fake.calls.find((call) => call.path === "/api/archive-compression/run");
  assert.deepEqual(runCall.init.body, { sessionIds: ["s1"], confirm: true, force: true });
  assert.equal(await controller.restoreBackup("s1"), true);
  const restoreCall = fake.calls.find((call) => call.path === "/api/archive-compression/restore");
  assert.deepEqual(restoreCall.init.body, { sessionId: "s1", confirm: true });
  assert.equal(await controller.runSweepNow(), true);
  const sweepCall = fake.calls.find((call) => call.path === "/api/archive-compression/sweep");
  assert.deepEqual(sweepCall.init.body, { confirm: true });
  assert.ok(controller.getState().notice.includes("自动归档检查完成"));
  controller.dispose();
});

test("controller confirmRun failure leaves confirm open and sets error; dispose stops requests", async () => {
  const { fake, controller } = controllerFixture(async (path, init) => {
    if (init.method === "POST" && path === "/api/archive-compression/scan") {
      return scanFixture({ candidates: [candidate({ sessionId: "s1" })] });
    }
    if (init.method === "POST") throw new Error("已有任务运行中");
    return statusFixture();
  });
  await controller.scan();
  controller.openConfirm();
  const ok = await controller.confirmRun();
  assert.equal(ok, false);
  assert.equal(controller.getState().confirmOpen, true);
  assert.ok(controller.getState().error.includes("已有任务运行中"));
  controller.dispose();
  const before = fake.calls.length;
  await controller.loadStatus();
  assert.equal(fake.calls.length, before, "disposed controller issues no requests");
});

// test/config.test.mjs — Config defaults/enums, volatile getter reads, client/host
// option parity, invalid-value fallbacks, invalid config schema rejection.
import test from "node:test";
import assert from "node:assert/strict";
import { Config } from "../src/index.ts";
import { AUTO_ARCHIVE_DAYS_OPTIONS, BACKUP_MODES, DEFAULT_SETTINGS } from "../src/contracts.ts";
import { normalizeSettings, INVALID_SETTINGS_MESSAGE } from "../src/client-logic.ts";
import { buildArchiveHost, withIsolatedDshHome } from "./helpers/fake-host.mjs";

function validateConfig(value) {
  if (typeof Config === "function") return Config(value);
  if (Config && typeof Config.parse === "function") return Config.parse(value);
  if (Config && typeof Config.resolve === "function") return Config.resolve(value);
  throw new Error("Config schema has no callable/parse/resolve entry");
}

// Schemastery `.volatile()` fields resolve to { get(), [Symbol]: write } wrappers
// (the host contract: readSettings reads get() on every operation, never caches).
function unwrapConfig(raw) {
  const read = (value) => (value !== null && typeof value === "object" && typeof value.get === "function" ? value.get() : value);
  return {
    autoArchiveDays: read(raw.autoArchiveDays),
    compressionEnabled: read(raw.compressionEnabled),
    autoCompress: read(raw.autoCompress),
    backupMode: read(raw.backupMode),
  };
}

test("Config defaults: autoArchiveDays=0, compressionEnabled=true, autoCompress=false, backupMode=none", () => {
  const raw = validateConfig({});
  const resolved = unwrapConfig(raw);
  // volatile wrappers expose get() and the cosmokit write symbol
  for (const field of ["autoArchiveDays", "compressionEnabled", "autoCompress", "backupMode"]) {
    assert.equal(typeof raw[field]?.get, "function", `${field} is volatile (get)`);
  }
  assert.equal(resolved.autoArchiveDays, 0);
  assert.equal(resolved.compressionEnabled, true);
  assert.equal(resolved.autoCompress, false);
  assert.equal(resolved.backupMode, "none");
  assert.deepEqual(DEFAULT_SETTINGS, { autoArchiveDays: 0, compressionEnabled: true, autoCompress: false, backupMode: "none" });
});

test("Config enum: autoArchiveDays only accepts 0/3/5/7/15/30 and backupMode only none/keep", () => {
  for (const days of [0, 3, 5, 7, 15, 30]) {
    assert.equal(unwrapConfig(validateConfig({ autoArchiveDays: days })).autoArchiveDays, days);
  }
  for (const bad of [1, 2, 4, 6, 8, 10, 14, 31, -1, "7", 3.5]) {
    assert.throws(() => validateConfig({ autoArchiveDays: bad }), `autoArchiveDays=${String(bad)} must be rejected`);
  }
  // null/absent goes through Schemastery's default, not the enum
  assert.equal(unwrapConfig(validateConfig({ autoArchiveDays: null })).autoArchiveDays, 0);
  for (const mode of ["none", "keep"]) {
    assert.equal(unwrapConfig(validateConfig({ backupMode: mode })).backupMode, mode);
  }
  for (const bad of ["keep-all", "", "NONE", true]) {
    assert.throws(() => validateConfig({ backupMode: bad }), `backupMode=${String(bad)} must be rejected`);
  }
  assert.equal(unwrapConfig(validateConfig({ backupMode: null })).backupMode, "none");
  assert.throws(() => validateConfig({ compressionEnabled: "yes" }));
  assert.throws(() => validateConfig({ autoCompress: 1 }));
});

test("client options match host enums and normalizeSettings falls back on invalid values", () => {
  assert.deepEqual([...AUTO_ARCHIVE_DAYS_OPTIONS], [0, 3, 5, 7, 15, 30]);
  assert.deepEqual([...BACKUP_MODES], ["none", "keep"]);
  assert.equal(INVALID_SETTINGS_MESSAGE, "配置值无效，已按默认值显示");
  const valid = normalizeSettings({ autoArchiveDays: 7, compressionEnabled: false, autoCompress: true, backupMode: "keep" });
  assert.deepEqual(
    { autoArchiveDays: valid.autoArchiveDays, compressionEnabled: valid.compressionEnabled, autoCompress: valid.autoCompress, backupMode: valid.backupMode },
    { autoArchiveDays: 7, compressionEnabled: false, autoCompress: true, backupMode: "keep" },
  );
  assert.equal(valid.invalid, false);
  const invalid = normalizeSettings({ autoArchiveDays: 4, compressionEnabled: "x", autoCompress: 2, backupMode: "bogus" });
  assert.equal(invalid.invalid, true);
  assert.deepEqual(
    { autoArchiveDays: invalid.autoArchiveDays, compressionEnabled: invalid.compressionEnabled, autoCompress: invalid.autoCompress, backupMode: invalid.backupMode },
    { autoArchiveDays: 0, compressionEnabled: true, autoCompress: false, backupMode: "none" },
  );
  const empty = normalizeSettings(undefined);
  assert.equal(empty.invalid, false);
  assert.equal(empty.autoArchiveDays, 0);
  const notObject = normalizeSettings("oops");
  assert.equal(notObject.invalid, true);
  assert.equal(notObject.backupMode, "none");
});

test("Host readSettings: defaults through status route", async () => {
  await withIsolatedDshHome(async ({ root, dshHome }) => {
    const host = await buildArchiveHost({ root, dshHome, config: {}, sessions: [] });
    try {
      const { status, body } = await host.status();
      assert.equal(status, 200);
      assert.deepEqual(body.settings, { autoArchiveDays: 0, compressionEnabled: true, autoCompress: false, backupMode: "none" });
    } finally {
      await host.dispose();
    }
  });
});

test("Host readSettings: volatile {get()} values are read (not cached) and effective config wins over defaults", async () => {
  await withIsolatedDshHome(async ({ root, dshHome }) => {
    let days = 7;
    const config = {
      autoArchiveDays: { get: () => days },
      compressionEnabled: { get: () => true },
      autoCompress: { get: () => false },
      backupMode: { get: () => "keep" },
    };
    const host = await buildArchiveHost({ root, dshHome, config, applyDirect: true, sessions: [] });
    try {
      let body = (await host.status()).body;
      assert.equal(body.settings.autoArchiveDays, 7);
      assert.equal(body.settings.backupMode, "keep");
      days = 15; // volatile: read again on the next operation, no cache
      body = (await host.status()).body;
      assert.equal(body.settings.autoArchiveDays, 15);
    } finally {
      await host.dispose();
    }
  });
});

test("Host readSettings: invalid raw config values fall back to defaults", async () => {
  await withIsolatedDshHome(async ({ root, dshHome }) => {
    const config = { autoArchiveDays: 4, compressionEnabled: "x", autoCompress: 1, backupMode: "nope" };
    const host = await buildArchiveHost({ root, dshHome, config, applyDirect: true, sessions: [] });
    try {
      const body = (await host.status()).body;
      assert.deepEqual(body.settings, { autoArchiveDays: 0, compressionEnabled: true, autoCompress: false, backupMode: "none" });
    } finally {
      await host.dispose();
    }
  });
});

// Acceptance corpus helpers — READ-ONLY on .swarm/corpus (design §9.4, charter §7).
// Every mutation test works on a cp -R copy in a mkdtemp sandbox. When the
// private corpus is absent (clean clone), copyCorpusTo materializes the
// deterministic synthetic v4 corpus from ./synthetic-corpus.mjs instead.
import { createHash } from "node:crypto";
import { cpSync, existsSync, mkdirSync, readFileSync, readdirSync, statSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { writeSyntheticCorpus } from "./synthetic-corpus.mjs";

// Test-only override (e.g. DSH_TEST_CORPUS_ROOT=/tmp/empty to prove the
// clean-clone fallback without moving or deleting the real corpus).
const DEFAULT_CORPUS_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "../../.swarm/corpus");
export const CORPUS_ROOT = typeof process.env.DSH_TEST_CORPUS_ROOT === "string" && process.env.DSH_TEST_CORPUS_ROOT.trim() !== ""
  ? resolve(process.env.DSH_TEST_CORPUS_ROOT)
  : DEFAULT_CORPUS_ROOT;

export const DAY_MS = 86_400_000;

/**
 * Synthetic fallback IDs used by the clean-clone corpus. A private corpus can
 * provide its own sessionId -> activity mapping at <CORPUS_ROOT>/archived-activity.json;
 * that local file must not be committed.
 */
const DEFAULT_ARCHIVED_ACTIVITY = {
  "00000000-0000-4000-8000-000000000010": { sample: "S10", activityAt: Date.parse("2026-11-20T10:10:23.608Z"), ageDaysAtNow: 39.076, level: 3, monthBucket: "2026-11" },
  "00000000-0000-4000-8000-000000000011": { sample: "S11", activityAt: Date.parse("2026-11-26T02:33:09.943Z"), ageDaysAtNow: 33.394, level: 3, monthBucket: "2026-11" },
  "00000000-0000-4000-8000-000000000012": { sample: "S12", activityAt: Date.parse("2026-11-24T11:42:30.455Z"), ageDaysAtNow: 35.012, level: 3, monthBucket: "2026-11" },
};

function loadArchivedActivity() {
  const localPath = join(CORPUS_ROOT, "archived-activity.json");
  if (existsSync(localPath)) {
    try {
      const parsed = JSON.parse(readFileSync(localPath, "utf8"));
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) return parsed;
    } catch {
      // Fall through to the synthetic IDs when the local mapping is unreadable.
    }
  }
  return DEFAULT_ARCHIVED_ACTIVITY;
}

export const ARCHIVED_ACTIVITY = loadArchivedActivity();

export function sha256Hex(value) {
  return createHash("sha256").update(value).digest("hex");
}

/** True when a real (manifest + sessions + workspace registry) corpus is present. */
export function corpusAvailable(root = CORPUS_ROOT) {
  return existsSync(join(root, "manifest.json"))
    && existsSync(join(root, "sessions"))
    && existsSync(join(root, "storages", "workspace.json"));
}

export function hashCorpus(root = CORPUS_ROOT) {
  const files = {};
  const walk = (current) => {
    for (const entry of readdirSync(current, { withFileTypes: true })) {
      const full = join(current, entry.name);
      if (entry.isDirectory()) walk(full);
      else files[relative(root, full)] = sha256Hex(readFileSync(full));
    }
  };
  walk(root);
  return Object.fromEntries(Object.entries(files).sort(([a], [b]) => a.localeCompare(b)));
}

export function readManifest(root = CORPUS_ROOT) {
  return JSON.parse(readFileSync(join(root, "manifest.json"), "utf8"));
}

export function archivedSamples(manifest) {
  return manifest.samples.filter((sample) => sample.archive_state === "archived");
}

/**
 * Copy the real .swarm/corpus into <destRoot>/corpus, or materialize the
 * self-contained synthetic corpus there when the real one is absent.
 * Returns the copy path, hashes, and which source was used ("real"|"synthetic").
 */
export function copyCorpusTo(destRoot, source = CORPUS_ROOT) {
  const dir = join(destRoot, "corpus");
  const kind = corpusAvailable(source) ? "real" : "synthetic";
  if (kind === "real") cpSync(source, dir, { recursive: true });
  else writeSyntheticCorpus(dir, { archivedActivity: ARCHIVED_ACTIVITY });
  return { dir, hashes: hashCorpus(dir), source: kind };
}

/** Install corpus home (sessions + storages/workspace.json) into a sandbox DSH_HOME. */
export function installCorpusHome(corpusDir, dshHome) {
  mkdirSync(join(dshHome, "storages"), { recursive: true });
  cpSync(join(corpusDir, "sessions"), join(dshHome, "sessions"), { recursive: true });
  cpSync(join(corpusDir, "storages", "workspace.json"), join(dshHome, "storages", "workspace.json"));
  const workspace = JSON.parse(readFileSync(join(dshHome, "storages", "workspace.json"), "utf8"));
  return {
    workspace,
    archivedSessionIds: [...workspace.global.archivedSessionIds],
    workspaces: workspace.tables?.workspaces ?? {},
  };
}

/** Read a corpus sample's decoded log (read-only). */
export function readCorpusSample(sample, root = CORPUS_ROOT) {
  const filePath = join(root, sample.copied_path);
  if (!existsSync(filePath)) throw new Error(`corpus sample missing: ${filePath}`);
  return { filePath, bytes: readFileSync(filePath), size: statSync(filePath).size };
}

export function workspaceJson(root = CORPUS_ROOT) {
  return JSON.parse(readFileSync(join(root, "storages", "workspace.json"), "utf8"));
}

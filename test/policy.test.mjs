// test/policy.test.mjs — bucketAndLevel (P39 24 rows), timezone, ISO week,
// projectKey/canonicalCwd, workspace attribution, projectTitle, deriveTitle.
import test from "node:test";
import assert from "node:assert/strict";
import {
  DAY_MS, bucketAndLevel, resolveTimeZone, canonicalCwd, projectKey,
  projectTitle, workspaceOwnerIds, resolveUniqueWorkspaceId, resolveWorkspaceForSession,
  buildWorkspaceOwnershipIndex, activityAtOf, isoWeekKey, levelForAge, localDateParts,
} from "../src/policy.ts";
import { deriveTitle } from "../src/digest.ts";

const NOW = Date.parse("2026-12-29T12:00:00.000Z");
const TZ = "Asia/Shanghai";

function row(ageMs) {
  const result = bucketAndLevel(NOW, NOW - ageMs, TZ);
  return { level: result.level, granularity: result.granularity, bucketKey: result.bucketKey };
}

// The 24 result rows listed by preflight P39 (exit=0 line excluded), verbatim.
const P39_ROWS = [
  { ageMs: 0, expected: { level: 0, granularity: "none", bucketKey: null } },
  { ageMs: 1 * DAY_MS, expected: { level: 1, granularity: "day", bucketKey: "2026-12-28" } },
  { ageMs: 1 * DAY_MS - 1, expected: { level: 0, granularity: "none", bucketKey: null } },
  { ageMs: 7 * DAY_MS, expected: { level: 2, granularity: "week", bucketKey: "2026-W52" } },
  { ageMs: 7 * DAY_MS - 1, expected: { level: 1, granularity: "day", bucketKey: "2026-12-22" } },
  { ageMs: 30 * DAY_MS, expected: { level: 3, granularity: "month", bucketKey: "2026-11" } },
  { ageMs: 30 * DAY_MS - 1, expected: { level: 2, granularity: "week", bucketKey: "2026-W48" } },
  { ageMs: 90 * DAY_MS, expected: { level: 4, granularity: "quarter", bucketKey: "2026-Q3" } },
  { ageMs: 90 * DAY_MS - 1, expected: { level: 3, granularity: "month", bucketKey: "2026-09" } },
  { ageMs: 365 * DAY_MS, expected: { level: 5, granularity: "year", bucketKey: "2025" } },
  { ageMs: 365 * DAY_MS - 1, expected: { level: 4, granularity: "quarter", bucketKey: "2025-Q4" } },
  { ageMs: 6.999 * DAY_MS, expected: { level: 1, granularity: "day", bucketKey: "2026-12-22" } },
  { ageMs: 7 * DAY_MS, expected: { level: 2, granularity: "week", bucketKey: "2026-W52" } },
  { ageMs: 29.999 * DAY_MS, expected: { level: 2, granularity: "week", bucketKey: "2026-W48" } },
  { ageMs: 30 * DAY_MS, expected: { level: 3, granularity: "month", bucketKey: "2026-11" } },
  { ageMs: 89.999 * DAY_MS, expected: { level: 3, granularity: "month", bucketKey: "2026-09" } },
  { ageMs: 90 * DAY_MS, expected: { level: 4, granularity: "quarter", bucketKey: "2026-Q3" } },
  { ageMs: 364.999 * DAY_MS, expected: { level: 4, granularity: "quarter", bucketKey: "2025-Q4" } },
  { ageMs: 365 * DAY_MS, expected: { level: 5, granularity: "year", bucketKey: "2025" } },
];

test("P39: policy rows 1–19 (P39 result rows verbatim)", () => {
  assert.equal(P39_ROWS.length, 19);
  for (const { ageMs, expected } of P39_ROWS) {
    assert.deepEqual(row(ageMs), expected, `ageMs=${ageMs}`);
  }
  // Exact literals for the first 11 printed rows.
  assert.deepEqual(row(0), { level: 0, granularity: "none", bucketKey: null });
  assert.deepEqual(row(DAY_MS), { level: 1, granularity: "day", bucketKey: "2026-12-28" });
  assert.deepEqual(row(7 * DAY_MS), { level: 2, granularity: "week", bucketKey: "2026-W52" });
  assert.deepEqual(row(30 * DAY_MS), { level: 3, granularity: "month", bucketKey: "2026-11" });
  assert.deepEqual(row(90 * DAY_MS), { level: 4, granularity: "quarter", bucketKey: "2026-Q3" });
  assert.deepEqual(row(365 * DAY_MS), { level: 5, granularity: "year", bucketKey: "2025" });
});

test("P39: ISO week rows 20–24 (2026-01-01→2026-W01, 2025-12-29→2026-W01, 2027-01-01→2026-W53, 2026-12-21→2026-W52, 2026-12-28→2026-W53)", () => {
  const rows = [
    ["2026-01-01", "2026-W01"],
    ["2025-12-29", "2026-W01"],
    ["2027-01-01", "2026-W53"],
    ["2026-12-21", "2026-W52"],
    ["2026-12-28", "2026-W53"],
  ];
  for (const [date, expectedWeek] of rows) {
    const activityAt = Date.parse(`${date}T04:00:00.000Z`); // 12:00 Asia/Shanghai on that local date
    const now = activityAt + 10 * DAY_MS; // level 2 (week)
    const result = bucketAndLevel(now, activityAt, TZ);
    assert.equal(result.level, 2, `${date} level`);
    assert.equal(result.granularity, "week", `${date} granularity`);
    assert.equal(result.bucketKey, expectedWeek, `${date} bucketKey`);
  }
  assert.equal(P39_ROWS.length + rows.length, 24, "P39 has 24 result rows total");
});

test("timezone: America/New_York crosses the local date for the same activityAt", () => {
  const activityAt = Date.parse("2026-12-29T02:00:00.000Z"); // NY 2026-12-28 21:00, Shanghai 2026-12-29 10:00
  const now = activityAt + 2 * DAY_MS;
  const ny = bucketAndLevel(now, activityAt, "America/New_York");
  const sh = bucketAndLevel(now, activityAt, "Asia/Shanghai");
  assert.equal(ny.level, 1);
  assert.equal(ny.bucketKey, "2026-12-28");
  assert.equal(sh.level, 1);
  assert.equal(sh.bucketKey, "2026-12-29");
  assert.notEqual(ny.bucketKey, sh.bucketKey);
});

test("timezone: invalid IANA zone throws RangeError (not swallowed)", () => {
  assert.throws(() => bucketAndLevel(NOW, NOW - 2 * DAY_MS, "Not/AZone"), RangeError);
  assert.throws(() => localDateParts(NOW, "Invalid/Zone"), RangeError);
});

test("resolveTimeZone returns a usable IANA time zone", () => {
  const tz = resolveTimeZone();
  assert.equal(typeof tz, "string");
  assert.ok(tz.length > 0);
  assert.doesNotThrow(() => new Intl.DateTimeFormat("en-CA", { timeZone: tz }).format(new Date(NOW)));
});

test("boundaries: negative age clamps to 0; levelForAge thresholds use >=", () => {
  const future = bucketAndLevel(NOW, NOW + 5000, TZ);
  assert.equal(future.level, 0);
  assert.equal(future.bucketKey, null);
  assert.equal(future.ageMs, 0);
  assert.deepEqual(levelForAge(DAY_MS - 1), { level: 0, granularity: "none" });
  assert.deepEqual(levelForAge(DAY_MS), { level: 1, granularity: "day" });
  assert.deepEqual(levelForAge(7 * DAY_MS), { level: 2, granularity: "week" });
  assert.deepEqual(levelForAge(30 * DAY_MS), { level: 3, granularity: "month" });
  assert.deepEqual(levelForAge(90 * DAY_MS), { level: 4, granularity: "quarter" });
  assert.deepEqual(levelForAge(365 * DAY_MS), { level: 5, granularity: "year" });
});

test("isoWeekKey: ISO 8601 Thursday rule", () => {
  assert.equal(isoWeekKey(2026, 1, 1), "2026-W01");
  assert.equal(isoWeekKey(2025, 12, 29), "2026-W01");
  assert.equal(isoWeekKey(2027, 1, 1), "2026-W53");
  assert.equal(isoWeekKey(2026, 12, 21), "2026-W52");
  assert.equal(isoWeekKey(2026, 12, 28), "2026-W53");
});

test("canonicalCwd: backslashes to slashes, trailing slashes removed, root preserved", () => {
  assert.equal(canonicalCwd("/home/u/proj/"), "/home/u/proj");
  assert.equal(canonicalCwd("/home/u/proj///"), "/home/u/proj");
  assert.equal(canonicalCwd("C:\\Users\\u\\proj\\"), "C:/Users/u/proj");
  assert.equal(canonicalCwd("/"), "/");
  assert.equal(canonicalCwd("/a/b"), "/a/b");
});

test("projectKey: workspaceId wins; cwd fallback is prefixed cwd:; none -> null", () => {
  assert.equal(projectKey("ws-1", "/home/u/proj"), "ws-1");
  assert.equal(projectKey("ws-1", undefined), "ws-1");
  assert.equal(projectKey("", "/home/u/proj/"), "cwd:/home/u/proj");
  assert.equal(projectKey(undefined, "C:\\proj\\"), "cwd:C:/proj");
  assert.equal(projectKey(undefined, undefined), null);
  assert.equal(projectKey("", ""), null);
  assert.equal(projectKey(null, null), null);
});

test("workspace attribution: unique owner, none, multiple owners -> undefined", () => {
  const workspaces = [
    { id: "ws-a", title: "A", sessionIds: ["s1", "s2"] },
    { id: "ws-b", title: "B", sessionIds: ["s2", "s3"] },
    { id: "ws-c", title: "C", sessionIds: [] },
  ];
  assert.deepEqual(workspaceOwnerIds(workspaces, "s1"), ["ws-a"]);
  assert.deepEqual(workspaceOwnerIds(workspaces, "s2"), ["ws-a", "ws-b"]);
  assert.deepEqual(workspaceOwnerIds(workspaces, "missing"), []);
  assert.equal(resolveUniqueWorkspaceId(workspaces, "s1"), "ws-a");
  assert.equal(resolveUniqueWorkspaceId(workspaces, "s2"), undefined);
  assert.equal(resolveUniqueWorkspaceId(workspaces, "missing"), undefined);
  assert.equal(resolveWorkspaceForSession(workspaces, "s3"), "ws-b");
  const index = buildWorkspaceOwnershipIndex(workspaces);
  assert.deepEqual(index.get("s2"), ["ws-a", "ws-b"]);
  assert.equal(index.get("s1")?.length, 1);
});

test("projectTitle: workspace title -> cwd last segment -> cwd: key segment -> 未命名项目", () => {
  const workspaces = [{ id: "ws-a", title: "  我的项目  ", sessionIds: [] }, { id: "ws-empty", title: "   ", sessionIds: [] }];
  assert.equal(projectTitle({ workspaceId: "ws-a", cwd: "/x/y" }, workspaces), "我的项目");
  assert.equal(projectTitle({ workspaceId: "ws-empty", cwd: "/home/u/my-repo/" }, workspaces), "my-repo");
  assert.equal(projectTitle({ cwd: "C:\\work\\repo" }, workspaces), "repo");
  assert.equal(projectTitle({ key: "cwd:/a/b/from-key" }, workspaces), "from-key");
  assert.equal(projectTitle({}, workspaces), "未命名项目");
  assert.equal(projectTitle({ key: "cwd:/" }, workspaces), "/");
});

test("activityAtOf = max(createdAt, lastPromptAt)", () => {
  assert.equal(activityAtOf(100, 200), 200);
  assert.equal(activityAtOf(300, 200), 300);
});

test("deriveTitle: session/title event (trimmed, capped 200) -> first human user text (50 cps) -> 未命名会话", () => {
  const longTitle = "题".repeat(230);
  assert.equal(deriveTitle({ events: [{ type: "session/title", seq: 1, data: { title: `  ${longTitle}  ` } }] }), "题".repeat(200));
  assert.equal(deriveTitle({ latestTitleEvent: { data: { title: "  Latest  " } } }), "Latest");
  const userText = "  请  帮我   做\n一个很长很长的任务 ".padEnd(120, "字");
  const derived = deriveTitle({ events: [{ type: "user/message", seq: 0, data: { source: { kind: "user" }, content: [{ type: "text", text: userText }] } }] });
  assert.equal(Array.from(derived).length, 50);
  assert.ok(derived.startsWith("请 帮我 做 一个很长很长的任务"));
  // non-human message source is ignored
  assert.equal(
    deriveTitle({ events: [{ type: "user/message", data: { source: { kind: "plugin:other" }, content: [{ type: "text", text: "ignored" }] } }] }),
    "未命名会话",
  );
  assert.equal(deriveTitle({ events: [] }), "未命名会话");
  assert.equal(deriveTitle({ firstHumanUserText: "直接给文本" }), "直接给文本");
  // latest session/title wins over earlier events
  assert.equal(
    deriveTitle({ events: [
      { type: "session/title", data: { title: "old" } },
      { type: "session/title", data: { title: "new" } },
    ] }),
    "new",
  );
});

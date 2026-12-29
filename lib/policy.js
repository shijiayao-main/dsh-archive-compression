import { DAY_MS } from "./contracts.js";
const DAY = DAY_MS;
function resolveTimeZone() {
  try {
    return Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC";
  } catch {
    return "UTC";
  }
}
function localDateParts(timestamp, timeZone) {
  const formatter = new Intl.DateTimeFormat("en-CA", {
    timeZone,
    year: "numeric",
    month: "2-digit",
    day: "2-digit"
  });
  const parts = formatter.formatToParts(timestamp);
  let year = NaN;
  let month = NaN;
  let day = NaN;
  for (const part of parts) {
    if (part.type === "year") year = Number(part.value);
    else if (part.type === "month") month = Number(part.value);
    else if (part.type === "day") day = Number(part.value);
  }
  if (!Number.isFinite(year) || !Number.isFinite(month) || !Number.isFinite(day)) {
    throw new RangeError(`\u65E0\u6CD5\u89E3\u6790\u672C\u5730\u65E5\u671F\uFF1A${String(timestamp)} @ ${timeZone}`);
  }
  return { year, month, day };
}
function isoWeekKey(year, month, day) {
  const date = new Date(Date.UTC(year, month - 1, day));
  const weekday = date.getUTCDay() || 7;
  date.setUTCDate(date.getUTCDate() + 4 - weekday);
  const isoYear = date.getUTCFullYear();
  const yearStart = new Date(Date.UTC(isoYear, 0, 1));
  const week = Math.ceil(((date.getTime() - yearStart.getTime()) / DAY + 1) / 7);
  return `${isoYear}-W${String(week).padStart(2, "0")}`;
}
function levelForAge(ageMs) {
  if (ageMs < DAY) return { level: 0, granularity: "none" };
  if (ageMs < 7 * DAY) return { level: 1, granularity: "day" };
  if (ageMs < 30 * DAY) return { level: 2, granularity: "week" };
  if (ageMs < 90 * DAY) return { level: 3, granularity: "month" };
  if (ageMs < 365 * DAY) return { level: 4, granularity: "quarter" };
  return { level: 5, granularity: "year" };
}
function bucketAndLevel(now, activityAt, timeZone) {
  const ageMs = Math.max(0, now - activityAt);
  const { year, month, day } = localDateParts(activityAt, timeZone);
  const { level, granularity } = levelForAge(ageMs);
  if (level === 0) return { level, granularity, bucketKey: null, ageMs };
  let bucketKey;
  switch (granularity) {
    case "day":
      bucketKey = `${String(year).padStart(4, "0")}-${String(month).padStart(2, "0")}-${String(day).padStart(2, "0")}`;
      break;
    case "week":
      bucketKey = isoWeekKey(year, month, day);
      break;
    case "month":
      bucketKey = `${String(year).padStart(4, "0")}-${String(month).padStart(2, "0")}`;
      break;
    case "quarter":
      bucketKey = `${String(year).padStart(4, "0")}-Q${Math.floor((month - 1) / 3) + 1}`;
      break;
    case "year":
      bucketKey = String(year).padStart(4, "0");
      break;
    default:
      bucketKey = null;
  }
  return { level, granularity, bucketKey, ageMs };
}
function canonicalCwd(cwd) {
  let value = String(cwd).replace(/\\/g, "/");
  while (value.length > 1 && value.endsWith("/")) value = value.slice(0, -1);
  return value;
}
function projectKey(workspaceId, cwd) {
  if (typeof workspaceId === "string" && workspaceId.length > 0) return workspaceId;
  if (typeof cwd === "string" && cwd.length > 0) return `cwd:${canonicalCwd(cwd)}`;
  return null;
}
function cwdLastSegment(cwd) {
  const parts = String(cwd).replace(/\\/g, "/").split("/").filter((part) => part.length > 0);
  if (parts.length > 0) return parts[parts.length - 1];
  return canonicalCwd(cwd);
}
function lookupWorkspace(workspaceId, workspaces) {
  if (!workspaceId || !workspaces) return void 0;
  if (Array.isArray(workspaces)) return workspaces.find((workspace) => workspace?.id === workspaceId);
  if (workspaces instanceof Map) return workspaces.get(workspaceId);
  if (typeof workspaces === "object") return workspaces[workspaceId];
  return void 0;
}
function projectTitle(project, workspaces) {
  const workspace = lookupWorkspace(project.workspaceId, workspaces);
  if (workspace && typeof workspace.title === "string" && workspace.title.trim() !== "") {
    return workspace.title.trim();
  }
  if (typeof project.cwd === "string" && project.cwd.length > 0) {
    return cwdLastSegment(project.cwd);
  }
  if (typeof project.key === "string" && project.key.startsWith("cwd:") && project.key.length > 4) {
    return cwdLastSegment(project.key.slice(4));
  }
  if (typeof project.title === "string" && project.title.trim() !== "") {
    return project.title.trim();
  }
  return "\u672A\u547D\u540D\u9879\u76EE";
}
function workspaceOwnerIds(workspaces, sessionId) {
  const owners = [];
  for (const workspace of workspaces ?? []) {
    if (!workspace || typeof workspace.id !== "string") continue;
    if (Array.isArray(workspace.sessionIds) && workspace.sessionIds.includes(sessionId)) owners.push(workspace.id);
  }
  return owners;
}
function resolveUniqueWorkspaceId(workspaces, sessionId) {
  const owners = workspaceOwnerIds(workspaces, sessionId);
  return owners.length === 1 ? owners[0] : void 0;
}
const resolveWorkspaceForSession = resolveUniqueWorkspaceId;
function buildWorkspaceOwnershipIndex(workspaces) {
  const index = /* @__PURE__ */ new Map();
  for (const workspace of workspaces ?? []) {
    if (!workspace || typeof workspace.id !== "string" || !Array.isArray(workspace.sessionIds)) continue;
    for (const sessionId of workspace.sessionIds) {
      if (typeof sessionId !== "string") continue;
      const existing = index.get(sessionId);
      if (existing) {
        if (!existing.includes(workspace.id)) existing.push(workspace.id);
      } else {
        index.set(sessionId, [workspace.id]);
      }
    }
  }
  return index;
}
function activityAtOf(createdAt, lastPromptAt) {
  return Math.max(createdAt, lastPromptAt);
}
export {
  DAY_MS,
  activityAtOf,
  bucketAndLevel,
  buildWorkspaceOwnershipIndex,
  canonicalCwd,
  isoWeekKey,
  levelForAge,
  localDateParts,
  projectKey,
  projectTitle,
  resolveTimeZone,
  resolveUniqueWorkspaceId,
  resolveWorkspaceForSession,
  workspaceOwnerIds
};

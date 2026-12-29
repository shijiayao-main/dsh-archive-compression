// 纯函数策略：时间分桶与级别、时区、项目键/标题派生、workspace 归属解析。
// 本模块不触碰 I/O、不读取时间（now 由调用方传入）。
import { DAY_MS, type Granularity, type Level, type WorkspaceLike } from "./contracts.js";

export { DAY_MS };
export type { Granularity, Level };

const DAY = DAY_MS;

export interface BucketAndLevel {
  readonly level: Level;
  readonly granularity: Granularity;
  readonly bucketKey: string | null;
  readonly ageMs: number;
}

export function resolveTimeZone(): string {
  try {
    return Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC";
  } catch {
    return "UTC";
  }
}

export function localDateParts(timestamp: number, timeZone: string): { year: number; month: number; day: number } {
  const formatter = new Intl.DateTimeFormat("en-CA", {
    timeZone,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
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
    throw new RangeError(`无法解析本地日期：${String(timestamp)} @ ${timeZone}`);
  }
  return { year, month, day };
}

export function isoWeekKey(year: number, month: number, day: number): string {
  // ISO 8601 周：周四所在年份决定周所属年。
  const date = new Date(Date.UTC(year, month - 1, day));
  const weekday = date.getUTCDay() || 7;
  date.setUTCDate(date.getUTCDate() + 4 - weekday);
  const isoYear = date.getUTCFullYear();
  const yearStart = new Date(Date.UTC(isoYear, 0, 1));
  const week = Math.ceil(((date.getTime() - yearStart.getTime()) / DAY + 1) / 7);
  return `${isoYear}-W${String(week).padStart(2, "0")}`;
}

export function levelForAge(ageMs: number): { level: Level; granularity: Granularity } {
  if (ageMs < DAY) return { level: 0, granularity: "none" };
  if (ageMs < 7 * DAY) return { level: 1, granularity: "day" };
  if (ageMs < 30 * DAY) return { level: 2, granularity: "week" };
  if (ageMs < 90 * DAY) return { level: 3, granularity: "month" };
  if (ageMs < 365 * DAY) return { level: 4, granularity: "quarter" };
  return { level: 5, granularity: "year" };
}

export function bucketAndLevel(now: number, activityAt: number, timeZone: string): BucketAndLevel {
  const ageMs = Math.max(0, now - activityAt);
  // 始终先解析本地日期：非法时区必须抛出 RangeError（不吞异常）。
  const { year, month, day } = localDateParts(activityAt, timeZone);
  const { level, granularity } = levelForAge(ageMs);
  if (level === 0) return { level, granularity, bucketKey: null, ageMs };
  let bucketKey: string;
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
      bucketKey = null as unknown as string;
  }
  return { level, granularity, bucketKey, ageMs };
}

export function canonicalCwd(cwd: string): string {
  let value = String(cwd).replace(/\\/g, "/");
  while (value.length > 1 && value.endsWith("/")) value = value.slice(0, -1);
  return value;
}

export function projectKey(workspaceId: string | undefined | null, cwd: string | undefined | null): string | null {
  if (typeof workspaceId === "string" && workspaceId.length > 0) return workspaceId;
  if (typeof cwd === "string" && cwd.length > 0) return `cwd:${canonicalCwd(cwd)}`;
  return null;
}

function cwdLastSegment(cwd: string): string {
  const parts = String(cwd).replace(/\\/g, "/").split("/").filter((part) => part.length > 0);
  if (parts.length > 0) return parts[parts.length - 1]!;
  return canonicalCwd(cwd);
}

export interface ProjectTitleInput {
  readonly key?: string;
  readonly workspaceId?: string;
  readonly cwd?: string;
  readonly title?: string;
}

function lookupWorkspace(
  workspaceId: string | undefined,
  workspaces: readonly WorkspaceLike[] | Map<string, WorkspaceLike> | Record<string, WorkspaceLike> | undefined | null,
): WorkspaceLike | undefined {
  if (!workspaceId || !workspaces) return undefined;
  if (Array.isArray(workspaces)) return workspaces.find((workspace) => workspace?.id === workspaceId);
  if (workspaces instanceof Map) return workspaces.get(workspaceId);
  if (typeof workspaces === "object") return (workspaces as Record<string, WorkspaceLike>)[workspaceId];
  return undefined;
}

export function projectTitle(
  project: ProjectTitleInput,
  workspaces?: readonly WorkspaceLike[] | Map<string, WorkspaceLike> | Record<string, WorkspaceLike>,
): string {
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
  return "未命名项目";
}

// ---------------------------------------------------------------------------
// workspace 归属（P28：sessionIds 成员关系）
// ---------------------------------------------------------------------------

export function workspaceOwnerIds(workspaces: readonly WorkspaceLike[], sessionId: string): string[] {
  const owners: string[] = [];
  for (const workspace of workspaces ?? []) {
    if (!workspace || typeof workspace.id !== "string") continue;
    if (Array.isArray(workspace.sessionIds) && workspace.sessionIds.includes(sessionId)) owners.push(workspace.id);
  }
  return owners;
}

export function resolveUniqueWorkspaceId(workspaces: readonly WorkspaceLike[], sessionId: string): string | undefined {
  const owners = workspaceOwnerIds(workspaces, sessionId);
  return owners.length === 1 ? owners[0] : undefined;
}

export const resolveWorkspaceForSession = resolveUniqueWorkspaceId;

export function buildWorkspaceOwnershipIndex(workspaces: readonly WorkspaceLike[]): Map<string, string[]> {
  const index = new Map<string, string[]>();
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

export function activityAtOf(createdAt: number, lastPromptAt: number): number {
  return Math.max(createdAt, lastPromptAt);
}

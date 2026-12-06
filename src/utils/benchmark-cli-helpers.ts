import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import type { SkippedTranscriptFile } from "../benchmark-core.js";

export const MAX_RELATIVE_TIME_VALUE = 36_500;
export const MAX_DAYS_VALUE = 3_650;
const MAX_TIME_FILTER_LENGTH = 64;

const POSITIVE_INT_RE = /^\d{1,16}$/;
const RELATIVE_TIME_RE = /^(\d{1,5})([mhdw])$/i;
const ISO_DATE_PREFIX_RE = /^(\d{4})-(\d{2})-(\d{2})(?:[T ](.+))?$/i;
const ISO_TIME_PART_RE =
  /^(\d{2}):(\d{2})(?::(\d{2})(?:\.(\d{1,9}))?)?(?: ?(?:(z)|([+-])(\d{2}):?(\d{2})))?$/i;

export interface ParseTimeFilterOptions {
  endOfDayIfDateOnly?: boolean;
  nowMs?: number;
}

export interface SurfaceBrainDirsResult {
  desktopBrain: string;
  cliBrain: string;
  fromGeminiHome: boolean;
}

export interface AnalyzeZeroSessionHintOptions {
  targets: string[];
  isLocal: boolean;
  hasTimeFilter: boolean;
}

export interface SurfacesZeroSessionHintOptions {
  desktopBrain: string;
  cliBrain: string;
  desktopSessions: number;
  cliSessions: number;
  hasTimeFilter: boolean;
  fromGeminiHome: boolean;
}

export function hasUnsafeControlChars(value: string): boolean {
  return value.includes("\0") || value.includes("\r") || value.includes("\n");
}

function getEnvValue(
  env: NodeJS.ProcessEnv,
  key: string,
  platform: NodeJS.Platform,
): string | undefined {
  const direct = env[key];
  if (direct !== undefined) return direct;
  if (platform === "win32") {
    const lower = key.toLowerCase();
    for (const [k, v] of Object.entries(env)) {
      if (k.toLowerCase() === lower) return v;
    }
  }
  return undefined;
}

function getPathApi(platform: NodeJS.Platform): typeof path {
  if (platform === process.platform) return path;
  return platform === "win32" ? path.win32 : path.posix;
}

export function parsePositiveInt(
  raw: string,
  max = Number.MAX_SAFE_INTEGER,
): number | null {
  if (!POSITIVE_INT_RE.test(raw)) return null;
  const n = Number(raw);
  if (!Number.isSafeInteger(n) || n < 1 || n > max) return null;
  return n;
}

function isLeapYear(year: number): boolean {
  return (year % 4 === 0 && year % 100 !== 0) || year % 400 === 0;
}

function daysInMonth(year: number, month: number): number {
  if (month === 2) return isLeapYear(year) ? 29 : 28;
  if (month === 4 || month === 6 || month === 9 || month === 11) return 30;
  return 31;
}

export function isValidCalendarDate(
  year: number,
  month: number,
  day: number,
): boolean {
  if (
    !Number.isInteger(year) ||
    !Number.isInteger(month) ||
    !Number.isInteger(day)
  ) {
    return false;
  }
  if (month < 1 || month > 12) return false;
  return day >= 1 && day <= daysInMonth(year, month);
}

export function parseTimeFilter(
  raw: string,
  opts: ParseTimeFilterOptions = {},
): number | null {
  if (typeof raw !== "string" || hasUnsafeControlChars(raw)) return null;
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > MAX_TIME_FILTER_LENGTH) return null;

  const nowMs = opts.nowMs ?? Date.now();
  if (!Number.isFinite(nowMs)) return null;
  const endOfDayIfDateOnly = opts.endOfDayIfDateOnly ?? false;

  const lower = trimmed.toLowerCase();
  if (lower === "now") {
    return nowMs;
  }
  if (lower === "today" || lower === "yesterday") {
    const d = new Date(nowMs);
    const year = d.getFullYear();
    const month = d.getMonth();
    const day = d.getDate() - (lower === "yesterday" ? 1 : 0);
    const boundary = endOfDayIfDateOnly
      ? new Date(year, month, day, 23, 59, 59, 999)
      : new Date(year, month, day, 0, 0, 0, 0);
    const ms = boundary.getTime();
    return Number.isFinite(ms) ? ms : null;
  }

  const relMatch = RELATIVE_TIME_RE.exec(trimmed);
  if (relMatch) {
    const amount = Number(relMatch[1]);
    if (
      !Number.isSafeInteger(amount) ||
      amount < 1 ||
      amount > MAX_RELATIVE_TIME_VALUE
    ) {
      return null;
    }
    const unit = relMatch[2]!.toLowerCase();
    const unitMs =
      unit === "m"
        ? 60_000
        : unit === "h"
          ? 3_600_000
          : unit === "d"
            ? 86_400_000
            : 7 * 86_400_000;
    const ms = nowMs - amount * unitMs;
    return Number.isFinite(ms) ? ms : null;
  }

  const isoMatch = ISO_DATE_PREFIX_RE.exec(trimmed);
  if (!isoMatch) return null;

  const yearStr = isoMatch[1]!;
  const monthStr = isoMatch[2]!;
  const dayStr = isoMatch[3]!;
  const year = Number(yearStr);
  const month = Number(monthStr);
  const day = Number(dayStr);
  if (!isValidCalendarDate(year, month, day)) return null;

  const timePart = isoMatch[4];
  if (timePart === undefined) {
    const normalized = endOfDayIfDateOnly
      ? `${yearStr}-${monthStr}-${dayStr}T23:59:59.999Z`
      : `${yearStr}-${monthStr}-${dayStr}T00:00:00.000Z`;
    const ms = Date.parse(normalized);
    return Number.isFinite(ms) ? ms : null;
  }

  const timeMatch = ISO_TIME_PART_RE.exec(timePart);
  if (!timeMatch) return null;

  const hourStr = timeMatch[1]!;
  const minStr = timeMatch[2]!;
  const secStr = timeMatch[3] ?? "00";
  const fracStr = timeMatch[4];
  const zFlag = timeMatch[5];
  const tzSign = timeMatch[6];
  const tzHourStr = timeMatch[7];
  const tzMinStr = timeMatch[8];

  const hour = Number(hourStr);
  const min = Number(minStr);
  const sec = Number(secStr);
  if (hour > 23 || min > 59 || sec > 59) return null;

  let tzPart = "";
  if (zFlag) {
    tzPart = "Z";
  } else if (tzSign && tzHourStr && tzMinStr) {
    const tzHour = Number(tzHourStr);
    const tzMin = Number(tzMinStr);
    if (tzHour > 23 || tzMin > 59) return null;
    tzPart = `${tzSign}${tzHourStr}:${tzMinStr}`;
  }

  const msPart = fracStr ? `.${fracStr.padEnd(3, "0").slice(0, 3)}` : "";
  const normalized = `${yearStr}-${monthStr}-${dayStr}T${hourStr}:${minStr}:${secStr}${msPart}${tzPart}`;
  const ms = Date.parse(normalized);
  return Number.isFinite(ms) ? ms : null;
}

export function getHomeDir(
  env: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform,
): string {
  if (platform === "win32") {
    const userProfile = getEnvValue(env, "USERPROFILE", platform)?.trim();
    if (userProfile) return userProfile;
    const drive = getEnvValue(env, "HOMEDRIVE", platform)?.trim();
    const homePath = getEnvValue(env, "HOMEPATH", platform)?.trim();
    if (drive && homePath) return `${drive}${homePath}`;
    const home = getEnvValue(env, "HOME", platform)?.trim();
    if (home) return home;
    return os.homedir();
  }
  return env.HOME?.trim() || env.USERPROFILE?.trim() || os.homedir();
}

export function expandHomePath(
  rawPath: string,
  env: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform,
): string | null {
  if (typeof rawPath !== "string" || hasUnsafeControlChars(rawPath)) {
    return null;
  }
  const trimmed = rawPath.trim();
  if (!trimmed) return null;
  if (trimmed === "~") {
    const home = getHomeDir(env, platform);
    return hasUnsafeControlChars(home) ? null : home;
  }
  if (trimmed.startsWith("~/") || trimmed.startsWith("~\\")) {
    const home = getHomeDir(env, platform);
    if (hasUnsafeControlChars(home)) return null;
    const rest = trimmed.slice(2);
    const pathApi = getPathApi(platform);
    return rest ? pathApi.join(home, rest) : home;
  }
  return trimmed;
}

export async function discoverLocalBrainDirs(
  env: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform,
): Promise<string[]> {
  const pathApi = getPathApi(platform);
  const home = getHomeDir(env, platform);
  const seen = new Set<string>();
  const dirs: string[] = [];
  const addDir = (p: string): void => {
    const resolved = pathApi.resolve(p);
    const key =
      platform === "win32" || platform === "darwin"
        ? resolved.toLowerCase()
        : resolved;
    if (seen.has(key)) return;
    seen.add(key);
    dirs.push(resolved);
  };

  if (home && !hasUnsafeControlChars(home)) {
    addDir(pathApi.join(home, ".gemini", "antigravity", "brain"));
    addDir(pathApi.join(home, ".gemini", "antigravity-acp", "brain"));
    addDir(pathApi.join(home, ".gemini", "antigravity-cli", "brain"));
    addDir(pathApi.join(home, ".gemini", "antigravity-ide", "brain"));
  }

  const addIfExistingDir = async (p: string): Promise<void> => {
    try {
      const st = await fs.stat(p);
      if (st.isDirectory()) addDir(p);
    } catch (err) {
      const code =
        err && typeof err === "object" && "code" in err && typeof err.code === "string"
          ? err.code
          : "";
      if (code === "EACCES" || code === "EPERM") {
        // Keep sandbox-blocked brain dirs so collectTranscriptFiles records
        // the permission error and warnSkippedFiles emits an actionable hint.
        addDir(p);
      }
    }
  };

  // Also discover ACP / T3 Code Antigravity provider brains under ~/.t3/userdata/providers/antigravity/*/antigravity-acp/brain
  if (home && !hasUnsafeControlChars(home)) {
    const t3ProvidersDir = pathApi.join(
      home,
      ".t3",
      "userdata",
      "providers",
      "antigravity",
    );
    try {
      const entries = await fs.readdir(t3ProvidersDir, { withFileTypes: true });
      for (const entry of entries) {
        if (!entry.isDirectory()) continue;
        await addIfExistingDir(
          pathApi.join(t3ProvidersDir, entry.name, "antigravity-acp", "brain"),
        );
      }
    } catch {
      // ~/.t3 not present
    }
  }

  // Also discover brains under an explicit isolated GEMINI_HOME or ANTIGRAVITY_APP_DATA_DIR
  const rawGeminiHome = getEnvValue(env, "GEMINI_HOME", platform);
  if (rawGeminiHome !== undefined) {
    const expandedGeminiHome = expandHomePath(rawGeminiHome, env, platform);
    if (expandedGeminiHome) {
      const resolvedGeminiHome = pathApi.resolve(expandedGeminiHome);
      await addIfExistingDir(
        pathApi.join(resolvedGeminiHome, "antigravity", "brain"),
      );
      await addIfExistingDir(
        pathApi.join(resolvedGeminiHome, "antigravity-acp", "brain"),
      );
      await addIfExistingDir(
        pathApi.join(resolvedGeminiHome, "antigravity-cli", "brain"),
      );
      await addIfExistingDir(
        pathApi.join(resolvedGeminiHome, "antigravity-ide", "brain"),
      );
    }
  }

  const rawAppDataDir = getEnvValue(env, "ANTIGRAVITY_APP_DATA_DIR", platform);
  if (rawAppDataDir !== undefined) {
    const expandedAppDataDir = expandHomePath(rawAppDataDir, env, platform);
    if (expandedAppDataDir) {
      const resolvedAppDataDir = pathApi.resolve(expandedAppDataDir);
      await addIfExistingDir(pathApi.join(resolvedAppDataDir, "brain"));
    }
  }

  return dirs;
}

export function resolveSurfaceBrainDirs(
  env: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform,
): SurfaceBrainDirsResult {
  const pathApi = getPathApi(platform);
  const rawGeminiHome = getEnvValue(env, "GEMINI_HOME", platform);
  if (rawGeminiHome !== undefined) {
    if (hasUnsafeControlChars(rawGeminiHome)) {
      throw new Error("GEMINI_HOME contains invalid control characters");
    }
    const expanded = expandHomePath(rawGeminiHome, env, platform);
    if (expanded) {
      const geminiRoot = pathApi.resolve(expanded);
      return {
        desktopBrain: pathApi.join(geminiRoot, "antigravity", "brain"),
        cliBrain: pathApi.join(geminiRoot, "antigravity-cli", "brain"),
        fromGeminiHome: true,
      };
    }
  }

  const home = getHomeDir(env, platform);
  if (hasUnsafeControlChars(home)) {
    throw new Error("Home directory path contains invalid control characters");
  }
  const geminiRoot = pathApi.join(home, ".gemini");
  return {
    desktopBrain: pathApi.join(geminiRoot, "antigravity", "brain"),
    cliBrain: pathApi.join(geminiRoot, "antigravity-cli", "brain"),
    fromGeminiHome: false,
  };
}

export function formatAnalyzeZeroSessionHint(
  opts: AnalyzeZeroSessionHintOptions,
): string {
  const { targets, isLocal, hasTimeFilter } = opts;
  const maxPaths = 3;
  let line1: string;
  if (isLocal && targets.length > 0) {
    line1 = `Hint: no matching sessions found across ${targets.length} scanned local brain dir(s).`;
  } else if (targets.length <= maxPaths) {
    line1 = `Hint: no matching sessions found in ${targets.join(", ")}.`;
  } else {
    line1 = `Hint: no matching sessions found across ${targets.length} scanned path(s) (e.g. ${targets.slice(0, maxPaths).join(", ")}).`;
  }

  const line2 = hasTimeFilter
    ? "Active time filter (--since/--until/--days) may have excluded older sessions; try a wider window or omit it."
    : isLocal
      ? "Verify transcripts exist under ~/.gemini/*/brain (or pass an explicit transcript path)."
      : "Verify the target contains Antigravity transcript.jsonl or transcript_full.jsonl files.";

  return `${line1}\n${line2}\n`;
}

export function formatSurfacesZeroSessionHint(
  opts: SurfacesZeroSessionHintOptions,
): string | null {
  const {
    desktopBrain,
    cliBrain,
    desktopSessions,
    cliSessions,
    hasTimeFilter,
    fromGeminiHome,
  } = opts;
  if (desktopSessions > 0 && cliSessions > 0) return null;

  const missing: string[] = [];
  if (desktopSessions === 0) missing.push(`Desktop 2.0 (${desktopBrain})`);
  if (cliSessions === 0) missing.push(`CLI (${cliBrain})`);

  const line1 = `Hint: 0 matching sessions found for ${missing.join(" and ")}.`;
  const details: string[] = [];
  if (hasTimeFilter) {
    details.push(
      "Active time filter (--since/--until/--days) may have excluded older sessions",
    );
  }
  if (fromGeminiHome) {
    details.push(
      "GEMINI_HOME is explicitly set (unset GEMINI_HOME to scan ~/.gemini)",
    );
  }
  if (details.length === 0) {
    return `${line1}\n`;
  }
  return `${line1}\n${details.join("; ")}.\n`;
}

export function isPermissionDeniedSkipped(item: SkippedTranscriptFile): boolean {
  if (item.code === "EACCES" || item.code === "EPERM") return true;
  return /\b(?:EACCES|EPERM)\b/.test(item.reason);
}

export function formatSkippedFilesWarning(
  skippedFiles: SkippedTranscriptFile[],
): string | null {
  if (skippedFiles.length === 0) return null;
  const maxShown = 10;
  const lines = [
    `Warning: skipped ${skippedFiles.length} unreadable/corrupted transcript file(s):`,
  ];
  for (const item of skippedFiles.slice(0, maxShown)) {
    lines.push(`  - ${item.path}: ${item.reason}`);
  }
  if (skippedFiles.length > maxShown) {
    lines.push(`  ... and ${skippedFiles.length - maxShown} more`);
  }
  const permissionDenied = skippedFiles.filter(isPermissionDeniedSkipped);
  if (permissionDenied.length > 0) {
    const codes = [
      ...new Set(
        permissionDenied.map((item) => {
          if (item.code === "EACCES" || item.code === "EPERM") return item.code;
          const match = /\b(EACCES|EPERM)\b/.exec(item.reason);
          return match ? match[1]! : "EACCES/EPERM";
        }),
      ),
    ];
    const codeLabel = codes.length === 1 ? codes[0]! : "EACCES/EPERM";
    lines.push(
      `Hint: ${permissionDenied.length} skipped path(s) blocked by permission denied (${codeLabel}) — check agent/OS sandbox read access to the brain directory or run outside sandbox.`,
    );
  }
  return `${lines.join("\n")}\n`;
}

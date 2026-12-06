import { promises as fs, type Dirent } from "node:fs";
import os from "node:os";
import path from "node:path";
import { performance } from "node:perf_hooks";
import { execBinaryAsync, withNonInteractiveGitEnv } from "./exec-utils.js";
import { DEFAULT_IGNORE_DIRS } from "./fs-utils.js";
import { sliceSafeChars, sliceUtf8Bytes, truncateWithByteNotice } from "./output-filter.js";

export const DEFAULT_SCAN_TIMEOUT_MS = 250;

/**
 * Per-file rule byte cap enforced silently by Antigravity (`rules.go:736`).
 * Verified on Antigravity Desktop v2.34-v2.36 and CLI v1.5.x.
 */
export const ANTIGRAVITY_RULE_FILE_MAX_BYTES = 24_000;

export interface OversizedRuleFile {
  relPath: string;
  bytes: number;
  truncatedBytes: number;
}

const WORKSPACE_RULE_FILES = ["AGENTS.md", "GEMINI.md", "CLAUDE.md"] as const;
const WORKSPACE_RULE_DIRS = [
  ".agent/rules",
  ".agents/rules",
  ".gemini/rules",
] as const;

export async function detectOversizedWorkspaceRuleFiles(
  workspaceDir: string,
  options: { limitBytes?: number; scanTimeoutMs?: number } = {},
): Promise<OversizedRuleFile[]> {
  const limitBytes =
    typeof options.limitBytes === "number" &&
    Number.isFinite(options.limitBytes) &&
    options.limitBytes > 0
      ? Math.trunc(options.limitBytes)
      : ANTIGRAVITY_RULE_FILE_MAX_BYTES;
  const scanTimeoutMs =
    typeof options.scanTimeoutMs === "number" && Number.isFinite(options.scanTimeoutMs)
      ? Math.max(1, Math.trunc(options.scanTimeoutMs))
      : DEFAULT_SCAN_TIMEOUT_MS;
  const deadlineMs = performance.now() + scanTimeoutMs;

  if (await isHomeOrSystemRoot(workspaceDir, deadlineMs)) {
    return [];
  }

  const candidateRelPaths: string[] = [...WORKSPACE_RULE_FILES];
  const dirResults = await Promise.all(
    WORKSPACE_RULE_DIRS.map(async (relDir) => {
      const res = await raceWithDeadline(
        fs.readdir(path.join(workspaceDir, relDir), { withFileTypes: true }),
        deadlineMs,
      );
      if (!res.ok) return [] as string[];
      return res.value
        .filter((e) => e.isFile() && /\.md$/i.test(e.name))
        .sort((a, b) => a.name.localeCompare(b.name))
        .slice(0, 16)
        .map((e) => `${relDir.replace(/\\/g, "/")}/${e.name}`);
    }),
  );
  for (const list of dirResults) {
    candidateRelPaths.push(...list);
  }

  const statResults = await Promise.all(
    candidateRelPaths.map(async (relPath): Promise<OversizedRuleFile | null> => {
      if (performance.now() >= deadlineMs) return null;
      const res = await raceWithDeadline(
        fs.stat(path.join(workspaceDir, relPath)),
        deadlineMs,
      );
      if (!res.ok || !res.value.isFile() || res.value.size <= limitBytes) {
        return null;
      }
      return {
        relPath,
        bytes: res.value.size,
        truncatedBytes: res.value.size - limitBytes,
      };
    }),
  );

  return statResults
    .filter((item): item is OversizedRuleFile => item !== null)
    .sort((a, b) => b.bytes - a.bytes || a.relPath.localeCompare(b.relPath));
}

export function formatRuleLimitNotice(
  oversized: OversizedRuleFile[],
  limitBytes = ANTIGRAVITY_RULE_FILE_MAX_BYTES,
): string | null {
  if (oversized.length === 0) return null;
  const top = oversized[0]!;
  const sizeKb = (top.bytes / 1024).toFixed(1);
  const truncKb = (top.truncatedBytes / 1024).toFixed(1);
  const extra = oversized.length > 1 ? ` (+${oversized.length - 1} more)` : "";
  return `[agy-fast rule-limit] ${top.relPath} is ${sizeKb}KB (>${limitBytes}B cap on Antigravity Desktop v2.34-v2.36 / CLI v1.5.x; tail ~${truncKb}KB silently truncated${extra} — read tail via read_file if needed & advise splitting).`;
}

export interface SnapshotOptions {
  maxChars?: number;
  maxBytes?: number;
  gitTimeoutMs?: number;
  scanTimeoutMs?: number;
  gitExec?: typeof execBinaryAsync;
}

const HARDENED_GIT_BASE_ARGS = [
  "--no-optional-locks",
  "-c",
  "core.fsmonitor=false",
  "-c",
  "core.quotePath=false",
  "-c",
  "diff.external=",
  "-c",
  "gpg.program=false",
  "-c",
  "gpg.openpgp.program=false",
  "-c",
  "gpg.ssh.program=false",
  "-c",
  "gpg.x509.program=false",
  "--no-pager",
] as const;

async function findGitEntry(workspaceDir: string): Promise<string | null> {
  let cur = path.resolve(workspaceDir);
  while (true) {
    const candidate = path.join(cur, ".git");
    try {
      await fs.lstat(candidate);
      return candidate;
    } catch {
      // keep walking up
    }
    const parent = path.dirname(cur);
    if (parent === cur) return null;
    cur = parent;
  }
}

async function readBranchFromGitEntry(gitEntry: string | null): Promise<string | null> {
  if (!gitEntry) return null;
  try {
    const st = await fs.stat(gitEntry);
    let gitDir = gitEntry;
    if (st.isFile()) {
      const ptr = await fs.readFile(gitEntry, "utf8");
      const m = /^gitdir:\s*(.+)$/im.exec(ptr.trim());
      if (!m?.[1]) return null;
      gitDir = path.resolve(path.dirname(gitEntry), m[1].trim());
    }
    const headRaw = (await fs.readFile(path.join(gitDir, "HEAD"), "utf8")).trim();
    const refMatch = /^ref:\s*refs\/heads\/(.+)$/.exec(headRaw);
    return refMatch?.[1]?.trim() || "HEAD";
  } catch {
    return null;
  }
}

export function parsePorcelainBranchHeader(headerLine: string): {
  branch: string;
  isUnborn: boolean;
} {
  const body = headerLine.slice(3).trim();
  const unbornMatch = /^(?:No commits yet|Initial commit) on (.+)$/.exec(body);
  if (unbornMatch?.[1]) {
    const branchOnly = unbornMatch[1].split("...")[0]?.trim() || "HEAD";
    return { branch: branchOnly, isUnborn: true };
  }
  if (/^HEAD\s*\(no branch\)$/i.test(body)) {
    return { branch: "HEAD", isUnborn: false };
  }
  // Strip optional upstream tracking suffix `...origin/main [ahead 1]`
  const branchOnly = body.split("...")[0]?.trim() || "HEAD";
  return { branch: branchOnly, isUnborn: false };
}

/**
 * Number of path segments between the enclosing repository root and the workspace:
 * 0 when the workspace is the repository root, 2 for `<repo>/packages/app`.
 * Counted on physical paths so 8.3 short names, letter case and symlinked segments
 * cannot drift from the root-relative prefix git itself prints.
 */
async function resolveNestedRepoInfo(
  workspaceDir: string,
  gitEntry: string,
): Promise<{ nestingDepth: number; effectiveGitEntry: string }> {
  if (path.dirname(gitEntry) === path.resolve(workspaceDir)) {
    return { nestingDepth: 0, effectiveGitEntry: gitEntry };
  }
  const realWorkspace = await fs.realpath(workspaceDir).catch(() => path.resolve(workspaceDir));
  const realEntry = await findGitEntry(realWorkspace);
  if (!realEntry) {
    return { nestingDepth: 0, effectiveGitEntry: gitEntry };
  }
  const rel = path.relative(path.dirname(realEntry), realWorkspace);
  if (!rel || rel.startsWith("..") || path.isAbsolute(rel)) {
    return { nestingDepth: 0, effectiveGitEntry: realEntry };
  }
  return {
    nestingDepth: rel.split(path.sep).filter(Boolean).length,
    effectiveGitEntry: realEntry,
  };
}

/**
 * Rewrites one `git status --porcelain=v1` line of a nested workspace so its path(s) are
 * relative to the workspace instead of the repository root (porcelain output is always
 * root-relative). Returns null for an untracked/ignored directory entry that is the workspace
 * itself or one of its ancestors, i.e. git reports the whole workspace as untracked.
 */
export function toWorkspaceRelativeStatusLine(
  line: string,
  nestingDepth: number,
): string | null {
  if (nestingDepth <= 0 || line.length < 4) return line;
  let containsWorkspace = false;
  const strip = (p: string): string => {
    const quoted = p.startsWith('"');
    const segs = (quoted ? p.slice(1) : p).split("/");
    const last = segs[segs.length - 1] ?? "";
    const isDirEntry = last === "" || last === '"';
    const nameCount = isDirEntry ? segs.length - 1 : segs.length;
    if (nameCount <= nestingDepth) {
      containsWorkspace = isDirEntry;
      return p;
    }
    return `${quoted ? '"' : ""}${segs.slice(nestingDepth).join("/")}`;
  };
  const code = line.slice(0, 2);
  const rawBody = line.slice(3);
  const isRenameOrCopy = code[0] === "R" || code[0] === "C";
  const rest = isRenameOrCopy
    ? rawBody.split(" -> ").map(strip).join(" -> ")
    : strip(rawBody);
  if (containsWorkspace && (code === "??" || code === "!!")) return null;
  return `${line.slice(0, 3)}${rest}`;
}

const GIT_STATUS_TRACKED_FALLBACK_MAX_MS = 350;

async function getGitSummary(
  workspaceDir: string,
  timeoutMs: number,
  gitExec: typeof execBinaryAsync = execBinaryAsync,
): Promise<string | null> {
  const hasExplicitGitEnv = Boolean(process.env.GIT_DIR || process.env.GIT_WORK_TREE);
  const gitEntry = hasExplicitGitEnv ? null : await findGitEntry(workspaceDir);
  if (!hasExplicitGitEnv && !gitEntry) {
    return null;
  }

  // A workspace nested inside an enclosing repository (a monorepo package, or a plain folder
  // below a repo-initialised parent/home directory) only reports its own subtree.
  const { nestingDepth, effectiveGitEntry } = gitEntry
    ? await resolveNestedRepoInfo(workspaceDir, gitEntry)
    : { nestingDepth: 0, effectiveGitEntry: null };
  const isNested = nestingDepth > 0;

  const gitEnv = withNonInteractiveGitEnv();
  const [statusRes, logRes, headTreeRes] = await Promise.all([
    gitExec(
      "git",
      [
        ...HARDENED_GIT_BASE_ARGS,
        "status",
        "--porcelain=v1",
        "--branch",
        ...(isNested ? ["--", "."] : []),
      ],
      {
        cwd: workspaceDir,
        timeoutMs,
        maxOutputBytes: 32_768,
        env: gitEnv,
      },
    ),
    gitExec("git", [...HARDENED_GIT_BASE_ARGS, "log", "-n", "3", "--format=%h %s"], {
      cwd: workspaceDir,
      timeoutMs,
      maxOutputBytes: 8192,
      env: gitEnv,
    }),
    // Nested only: does HEAD contain the workspace directory at all? (single tree lookup)
    isNested
      ? gitExec(
          "git",
          [...HARDENED_GIT_BASE_ARGS, "rev-parse", "--verify", "--quiet", "HEAD:./"],
          { cwd: workspaceDir, timeoutMs, maxOutputBytes: 256, env: gitEnv },
        )
      : null,
  ]);

  let activeStatusRes = statusRes;
  let statusOk = !statusRes.error && !statusRes.timedOut && statusRes.exitCode === 0;
  let usedTrackedOnlyFallback = false;
  const logOk = !logRes.error && !logRes.timedOut && logRes.exitCode === 0;
  const headConfirmedMissing = Boolean(
    headTreeRes && !headTreeRes.error && !headTreeRes.timedOut && headTreeRes.exitCode !== 0,
  );
  const fallbackBranch =
    !statusOk && effectiveGitEntry ? await readBranchFromGitEntry(effectiveGitEntry) : null;

  if (isNested && !statusOk && headConfirmedMissing) {
    return null;
  }

  // On large repos or trees with massive untracked files, full `git status` can time out
  // scanning untracked directories. Retry once with `-uno` (tracked files only) under a
  // tight timeout so branch + tracked modified/staged files are still surfaced cleanly.
  if (
    !statusOk &&
    statusRes.timedOut &&
    (hasExplicitGitEnv || logOk || fallbackBranch !== null)
  ) {
    const fallbackTimeoutMs = Number.isFinite(timeoutMs)
      ? Math.max(1, Math.min(GIT_STATUS_TRACKED_FALLBACK_MAX_MS, Math.trunc(timeoutMs)))
      : GIT_STATUS_TRACKED_FALLBACK_MAX_MS;
    const trackedOnlyRes = await gitExec(
      "git",
      [
        ...HARDENED_GIT_BASE_ARGS,
        "status",
        "--porcelain=v1",
        "--branch",
        "-uno",
        ...(isNested ? ["--", "."] : []),
      ],
      {
        cwd: workspaceDir,
        timeoutMs: fallbackTimeoutMs,
        maxOutputBytes: 32_768,
        env: gitEnv,
      },
    );
    if (!trackedOnlyRes.error && !trackedOnlyRes.timedOut && trackedOnlyRes.exitCode === 0) {
      activeStatusRes = trackedOnlyRes;
      statusOk = true;
      usedTrackedOnlyFallback = true;
    }
  }

  if (!statusOk && !logOk && !(statusRes.timedOut && fallbackBranch)) {
    return null;
  }

  let branch = "HEAD";
  let isUnborn = false;
  let statusLines: string[] = [];

  if (statusOk) {
    let rawLines = activeStatusRes.stdout.split(/\r?\n/);
    if (activeStatusRes.truncated && rawLines.length > 1) {
      // Drop potentially mid-path truncated trailing line
      rawLines.pop();
    }
    const headerIdx = rawLines.findIndex((l) => l.startsWith("## "));
    if (headerIdx !== -1) {
      const parsed = parsePorcelainBranchHeader(rawLines[headerIdx]!);
      branch = parsed.branch;
      isUnborn = parsed.isUnborn;
      rawLines.splice(headerIdx, 1);
    } else {
      branch = (await readBranchFromGitEntry(effectiveGitEntry)) ?? "HEAD";
    }
    if (isNested) {
      const relLines = rawLines.map((l) => toWorkspaceRelativeStatusLine(l, nestingDepth));
      const workspaceReportedUntracked = relLines.some((l) => l === null);
      const hasTrackedChange = relLines.some(
        (l) => l !== null && l.trim() !== "" && !/^(?:\?\?|!!) /.test(l),
      );
      // The enclosing repository does not track this workspace (confirmed missing from HEAD or
      // reported as an untracked/ignored directory): skip the unrelated outer repo.
      if ((headConfirmedMissing || workspaceReportedUntracked) && !hasTrackedChange) return null;
      rawLines = relLines.filter((l): l is string => l !== null);
    }
    statusLines = rawLines.filter((l) => {
      const trimmed = l.trim();
      if (!trimmed) return false;
      if (trimmed.startsWith("?? ")) {
        const rawPath = trimmed.slice(3).replace(/^"/, "");
        const topSeg = rawPath.split("/")[0]?.replace(/\/$/, "");
        if (topSeg && DEFAULT_IGNORE_DIRS.has(topSeg)) return false;
      }
      return true;
    });
  } else {
    branch = fallbackBranch ?? "HEAD";
  }

  const logLines = logOk
    ? logRes.stdout
        .split(/\r?\n/)
        .map((l) => l.trim())
        .filter(Boolean)
    : [];

  const branchNotes: string[] = [];
  if (isUnborn) branchNotes.push("unborn, no commits yet");
  if (isNested) {
    branchNotes.push(`repo root: ${Array.from({ length: nestingDepth }, () => "..").join("/")}`);
  }
  const parts: string[] = [
    `Git: branch \`${branch}\`${branchNotes.length > 0 ? ` (${branchNotes.join("; ")})` : ""}`,
  ];
  if (!statusOk) {
    parts.push(
      statusRes.timedOut
        ? "Working tree: unknown (git status timed out)"
        : "Working tree: unknown (git status failed)",
    );
  } else if (statusLines.length === 0) {
    parts.push(
      usedTrackedOnlyFallback
        ? "Working tree: clean (untracked omitted on timeout)"
        : "Working tree: clean",
    );
  } else {
    const countLabel = activeStatusRes.truncated ? `${statusLines.length}+` : `${statusLines.length}`;
    const prefix = usedTrackedOnlyFallback
      ? `Modified (${countLabel}, untracked omitted on timeout): `
      : `Modified (${countLabel}): `;
    const maxModifiedChars = 260;
    const maxItems = 8;
    const shown: string[] = [];
    let currentLen = prefix.length;
    for (let i = 0; i < Math.min(statusLines.length, maxItems); i++) {
      const raw = statusLines[i]!.trim();
      const item = raw.length > 100 ? `${sliceSafeChars(raw, 97)}...` : raw;
      const sepLen = shown.length > 0 ? 2 : 0;
      const remainingAfter = statusLines.length - (i + 1);
      const moreReserve =
        remainingAfter > 0 || activeStatusRes.truncated
          ? ` (+${remainingAfter} more)`.length
          : 0;
      if (shown.length > 0 && currentLen + sepLen + item.length + moreReserve > maxModifiedChars) {
        break;
      }
      shown.push(item);
      currentLen += sepLen + item.length;
    }
    const more =
      shown.length < statusLines.length
        ? ` (+${statusLines.length - shown.length}${activeStatusRes.truncated ? "+" : ""} more)`
        : activeStatusRes.truncated
          ? " (+more)"
          : "";
    parts.push(`${prefix}${shown.join(", ")}${more}`);
  }
  if (logLines.length > 0) {
    parts.push(
      `Recent commits:\n${logLines.map((l) => `  - ${sliceSafeChars(l, 72)}`).join("\n")}`,
    );
  }
  return parts.join("\n");
}

const SNAPSHOT_COLLAPSE_DIRS = new Set([
  "tmp",
  "temp",
  "output",
  "outputs",
  "artifacts",
  "ssl",
  "SSL",
  "playwright-report",
  "test-results",
  "coverage",
  "logs",
]);

const SNAPSHOT_PRIORITY_SUBDIRS = new Set([
  "src",
  "app",
  "lib",
  "packages",
  "server",
  "web",
  "client",
  "api",
  "tests",
  "test",
  "scripts",
]);

const SNAPSHOT_ALWAYS_SKIP_DIRS = new Set([
  "appdata",
  "application data",
  "application support",
  "local settings",
  "program files",
  "program files (x86)",
  "programdata",
  "$recycle.bin",
  "system volume information",
  "onedrive",
  "icloud drive",
  "mobile documents",
  "creative cloud files",
  "msocache",
  "perflogs",
  "system32",
  "syswow64",
  "winsxs",
]);

const SNAPSHOT_HOME_ROOT_SKIP_DIRS = new Set([
  "desktop",
  "documents",
  "downloads",
  "pictures",
  "photos",
  "movies",
  "videos",
  "music",
  "library",
  "applications",
  "public",
  "favorites",
  "contacts",
  "links",
  "saved games",
  "searches",
  "3d objects",
  "my documents",
  "my music",
  "my pictures",
  "my videos",
  "nethood",
  "printhood",
  "recent",
  "sendto",
  "start menu",
  "templates",
  "cookies",
  "documents and settings",
  "all users",
  "default user",
  "recovery",
  "windows",
  "users",
  "intel",
  "dropbox",
  "google drive",
  "parallels",
  "virtualbox vms",
  "trash",
  "proc",
  "sys",
  "dev",
  "mnt",
  "media",
  "run",
  "volumes",
  "private",
  "system",
]);

const DEFAULT_IGNORE_DIRS_LOWER = new Set(
  [...DEFAULT_IGNORE_DIRS].map((d) => d.toLowerCase()),
);

const SNAPSHOT_COLLAPSE_DIRS_LOWER = new Set(
  [...SNAPSHOT_COLLAPSE_DIRS].map((d) => d.toLowerCase()),
);

const SNAPSHOT_SKIP_FILES = new Set([
  ".ds_store",
  "thumbs.db",
  "desktop.ini",
  "ntuser.dat",
  "ntuser.ini",
]);

function isSystemUserParentPath(p: string): boolean {
  const lowerPosix = p.replace(/\\/g, "/").replace(/\/+$/, "").toLowerCase();
  return (
    lowerPosix === "/users" ||
    lowerPosix === "/home" ||
    /^[a-z]:\/users$/i.test(lowerPosix) ||
    /^[a-z]:\/documents and settings$/i.test(lowerPosix)
  );
}

function normalizePathForCompare(p: string): string {
  const resolved = path.resolve(p);
  const root = path.parse(resolved).root;
  const trimmed =
    resolved.length > root.length ? resolved.replace(/[\\/]+$/, "") : resolved;
  return process.platform === "win32" || process.platform === "darwin"
    ? trimmed.toLowerCase()
    : trimmed;
}

async function boundedRealpath(p: string, deadlineMs?: number): Promise<string> {
  if (deadlineMs === undefined) {
    return fs.realpath(p).catch(() => p);
  }
  const res = await raceWithDeadline(fs.realpath(p), deadlineMs);
  return res.ok ? res.value : p;
}

export async function isHomeOrSystemRoot(
  workspaceDir: string,
  deadlineMs?: number,
  env: NodeJS.ProcessEnv = process.env,
): Promise<boolean> {
  const resolved = path.resolve(workspaceDir);
  if (path.parse(resolved).root === resolved) return true;
  if (isSystemUserParentPath(resolved)) return true;

  const isFullAbsPath = (p: string): boolean =>
    process.platform === "win32"
      ? /^(?:[A-Za-z]:[\\/]|\\\\[^\\])/.test(p)
      : path.isAbsolute(p);
  const driveHome =
    process.platform === "win32" &&
    typeof env.HOMEDRIVE === "string" &&
    typeof env.HOMEPATH === "string" &&
    env.HOMEDRIVE.trim() &&
    env.HOMEPATH.trim()
      ? `${env.HOMEDRIVE.trim()}${env.HOMEPATH.trim()}`
      : "";
  const homeCandidates = new Set<string>();
  for (const cand of [env.HOME, env.USERPROFILE, driveHome]) {
    if (typeof cand === "string" && cand.trim() && isFullAbsPath(cand.trim())) {
      homeCandidates.add(path.resolve(cand.trim()));
    }
  }
  if (homeCandidates.size === 0 || env === process.env) {
    try {
      const osHome = os.homedir();
      if (osHome && isFullAbsPath(osHome)) {
        homeCandidates.add(path.resolve(osHome));
      }
    } catch {
      // No OS home directory available
    }
  }
  const resolvedKey = normalizePathForCompare(resolved);
  for (const cand of homeCandidates) {
    if (normalizePathForCompare(cand) === resolvedKey) return true;
  }

  const candList = [...homeCandidates];
  const [realWorkspace, ...realCands] = await Promise.all([
    boundedRealpath(resolved, deadlineMs),
    ...candList.map((cand) => boundedRealpath(cand, deadlineMs)),
  ]);
  if (path.parse(realWorkspace).root === realWorkspace) return true;
  if (isSystemUserParentPath(realWorkspace)) return true;

  const wsKeys = new Set([resolvedKey, normalizePathForCompare(realWorkspace)]);
  for (const realCand of realCands) {
    if (wsKeys.has(normalizePathForCompare(realCand))) return true;
  }
  return false;
}

function isAlwaysSkippedDirName(name: string): boolean {
  const lower = name.toLowerCase();
  return (
    SNAPSHOT_ALWAYS_SKIP_DIRS.has(lower) ||
    lower.startsWith("onedrive - ") ||
    lower.startsWith("$recycle")
  );
}

function isSkippedMetadataFile(name: string): boolean {
  const lower = name.toLowerCase();
  return SNAPSHOT_SKIP_FILES.has(lower) || lower.startsWith("ntuser.dat");
}

function shouldSkipSnapshotEntry(
  name: string,
  isDir: boolean,
  isSymlink: boolean,
  isHomeRoot: boolean,
): boolean {
  const lower = name.toLowerCase();
  if (isSkippedMetadataFile(name)) {
    return true;
  }
  if (isDir || isSymlink) {
    if (isAlwaysSkippedDirName(name)) return true;
    if (isHomeRoot && SNAPSHOT_HOME_ROOT_SKIP_DIRS.has(lower)) return true;
  }
  if (isDir) {
    if (name.startsWith(".")) return true;
    if (DEFAULT_IGNORE_DIRS_LOWER.has(lower)) return true;
  }
  return false;
}

const TIMEOUT_SENTINEL = Symbol("snapshot-timeout");

type RaceResult<T> =
  | { ok: true; value: T }
  | { ok: false; timedOut: true }
  | { ok: false; timedOut: false; errorCode?: string };

async function raceWithDeadline<T>(
  promise: Promise<T>,
  deadlineMs: number,
): Promise<RaceResult<T>> {
  const remaining = deadlineMs - performance.now();
  if (remaining <= 0) {
    void promise.catch(() => {});
    return { ok: false, timedOut: true };
  }
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeoutPromise = new Promise<typeof TIMEOUT_SENTINEL>((resolve) => {
    timer = setTimeout(() => resolve(TIMEOUT_SENTINEL), remaining);
  });
  try {
    const res = await Promise.race([promise, timeoutPromise]);
    if (res === TIMEOUT_SENTINEL) {
      void promise.catch(() => {});
      return { ok: false, timedOut: true };
    }
    return { ok: true, value: res };
  } catch (err) {
    const errorCode =
      err &&
      typeof err === "object" &&
      "code" in err &&
      typeof (err as { code?: unknown }).code === "string"
        ? (err as { code: string }).code
        : undefined;
    return { ok: false, timedOut: false, errorCode };
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

function isIgnoredSnapshotSubdir(name: string): boolean {
  const lower = name.toLowerCase();
  if (name.startsWith(".") || DEFAULT_IGNORE_DIRS_LOWER.has(lower)) return true;
  if (isAlwaysSkippedDirName(name)) return true;
  if (
    lower === "playwright-report" ||
    lower === "test-results" ||
    lower.startsWith("dist-") ||
    lower.startsWith("build-")
  ) {
    return true;
  }
  return false;
}

const MANIFEST_SKIP_SUBDIRS_LOWER = new Set(
  [
    "docs",
    "doc",
    "assets",
    "scripts",
    "test",
    "tests",
    "fixtures",
    "examples",
    ...SNAPSHOT_COLLAPSE_DIRS,
  ].map((d) => d.toLowerCase()),
);

function shortEntryName(name: string, maxLen = 28): string {
  return name.length > maxLen ? `${sliceSafeChars(name, maxLen - 3)}...` : name;
}

type ReaddirRaceResult =
  | { ok: true; value: Dirent[] }
  | { ok: false; timedOut: true; unreadable: false }
  | { ok: false; timedOut: false; unreadable: true; errorCode?: string };
type SubdirReader = (dirName: string) => Promise<ReaddirRaceResult>;

async function getTwoLevelTree(
  topRes: RaceResult<Dirent[]>,
  isHomeRoot: boolean,
  readSubdir: SubdirReader,
): Promise<string | null> {
  if (!topRes.ok) {
    return topRes.timedOut
      ? "Layout (2 levels):\n  ... (scan timed out)"
      : null;
  }
  const topEntries = topRes.value;

  const filteredTop = topEntries
    .filter(
      (e) =>
        !shouldSkipSnapshotEntry(
          e.name,
          e.isDirectory(),
          e.isSymbolicLink(),
          isHomeRoot,
        ),
    )
    .sort((a, b) => {
      if (a.isDirectory() !== b.isDirectory()) return a.isDirectory() ? -1 : 1;
      const aCollapse =
        a.isDirectory() && SNAPSHOT_COLLAPSE_DIRS_LOWER.has(a.name.toLowerCase());
      const bCollapse =
        b.isDirectory() && SNAPSHOT_COLLAPSE_DIRS_LOWER.has(b.name.toLowerCase());
      if (aCollapse !== bCollapse) return aCollapse ? 1 : -1;
      return a.name.localeCompare(b.name);
    });

  if (filteredTop.length === 0) return null;

  const lines: string[] = [];
  const maxTop = 20;
  const shownTop = filteredTop.slice(0, maxTop);

  // Never fan out depth-2 readdir calls on $HOME or filesystem roots (e.g. C:\Users\<user>);
  // a 1-level listing avoids 20+ slow OS/NTFS directory scans and scan timeouts on startup.
  if (isHomeRoot) {
    for (const entry of shownTop) {
      lines.push(
        entry.isDirectory()
          ? `  ${entry.name}/`
          : `  ${shortEntryName(entry.name)}`,
      );
    }
    if (filteredTop.length > maxTop) {
      lines.push(`  ... (+${filteredTop.length - maxTop} more top-level entries)`);
    }
    return `Layout (1 level):\n${lines.join("\n")}`;
  }

  const subResults = new Array<{
    name: string;
    isDir: boolean;
    collapsedCount: number | null;
    children: string[];
    more: number;
    timedOut: boolean;
  }>(shownTop.length);

  let nextIdx = 0;
  const workerCount = Math.min(4, shownTop.length);
  await Promise.all(
    Array.from({ length: workerCount }, async () => {
      while (true) {
        const idx = nextIdx++;
        if (idx >= shownTop.length) break;
        const entry = shownTop[idx]!;
        if (!entry.isDirectory()) {
          subResults[idx] = {
            name: shortEntryName(entry.name),
            isDir: false,
            collapsedCount: null,
            children: [],
            more: 0,
            timedOut: false,
          };
          continue;
        }
        const subRes = await readSubdir(entry.name);
        if (!subRes.ok) {
          subResults[idx] = {
            name: `${entry.name}/`,
            isDir: true,
            collapsedCount: null,
            children: [],
            more: 0,
            timedOut: subRes.timedOut,
          };
          continue;
        }
        const valid = subRes.value
          .filter(
            (s) =>
              !isSkippedMetadataFile(s.name) &&
              !(s.isDirectory() && isIgnoredSnapshotSubdir(s.name)) &&
              !(s.isSymbolicLink() && isAlwaysSkippedDirName(s.name)),
          )
          .sort((a, b) => {
            if (a.isDirectory() !== b.isDirectory()) return a.isDirectory() ? -1 : 1;
            if (a.isDirectory() && b.isDirectory()) {
              const aPrio = SNAPSHOT_PRIORITY_SUBDIRS.has(a.name);
              const bPrio = SNAPSHOT_PRIORITY_SUBDIRS.has(b.name);
              if (aPrio !== bPrio) return aPrio ? -1 : 1;
            }
            return a.name.localeCompare(b.name);
          });
        if (SNAPSHOT_COLLAPSE_DIRS_LOWER.has(entry.name.toLowerCase())) {
          subResults[idx] = {
            name: `${entry.name}/`,
            isDir: true,
            collapsedCount: valid.length,
            children: [],
            more: 0,
            timedOut: false,
          };
          continue;
        }
        const maxSub = 6;
        const children = valid.slice(0, maxSub).map((s) => {
          const base = shortEntryName(s.name);
          return s.isDirectory() ? `${base}/` : base;
        });
        subResults[idx] = {
          name: `${entry.name}/`,
          isDir: true,
          collapsedCount: null,
          children,
          more: Math.max(0, valid.length - maxSub),
          timedOut: false,
        };
      }
    }),
  );

  let timedOutDirs = 0;
  for (const item of subResults) {
    if (item.timedOut) timedOutDirs++;
    if (!item.isDir) {
      lines.push(`  ${item.name}`);
    } else if (item.collapsedCount !== null) {
      lines.push(`  ${item.name} (${item.collapsedCount} entries)`);
    } else if (item.children.length === 0) {
      lines.push(`  ${item.name}`);
    } else {
      const more = item.more > 0 ? `, +${item.more}` : "";
      lines.push(`  ${item.name} (${item.children.join(", ")}${more})`);
    }
  }

  if (filteredTop.length > maxTop) {
    lines.push(`  ... (+${filteredTop.length - maxTop} more top-level entries)`);
  }
  if (timedOutDirs > 0) {
    lines.push(
      `  ... (${timedOutDirs} dir${timedOutDirs === 1 ? "" : "s"} skipped; scan timed out)`,
    );
  }

  return `Layout (2 levels):\n${lines.join("\n")}`;
}

const MAX_ENV_ANCHOR_CHARS = 96;

const VERIFY_SCRIPT_PRIORITY = [
  "typecheck",
  "test",
  "lint",
  "build",
  "validate",
] as const;

interface RootManifestMeta {
  pkgType?: "ESM" | "CJS";
  pkgTestRunner?: string;
  pkgAllScripts?: string[];
  pkgShownScripts?: Set<string>;
  pyprojectHasPytest?: boolean;
}

function detectPkgTestRunner(pkg: {
  scripts?: unknown;
  devDependencies?: unknown;
  dependencies?: unknown;
}): string | undefined {
  const scripts =
    pkg.scripts && typeof pkg.scripts === "object" && !Array.isArray(pkg.scripts)
      ? (pkg.scripts as Record<string, unknown>)
      : null;
  const testCmd = typeof scripts?.test === "string" ? scripts.test : "";
  if (testCmd) {
    if (/\bvitest\b/i.test(testCmd)) return "vitest";
    if (/\bjest\b/i.test(testCmd)) return "jest";
    if (/\bmocha\b/i.test(testCmd)) return "mocha";
    if (/\bnode\b[^&|;\n]*--test\b|\bscripts[\\/]test\b/i.test(testCmd)) {
      return "node:test";
    }
    if (/\bpytest\b/i.test(testCmd)) return "pytest";
  }
  const hasDep = (name: string): boolean => {
    for (const bag of [pkg.devDependencies, pkg.dependencies]) {
      if (
        bag &&
        typeof bag === "object" &&
        !Array.isArray(bag) &&
        Object.prototype.hasOwnProperty.call(bag, name)
      ) {
        return true;
      }
    }
    return false;
  };
  if (hasDep("vitest")) return "vitest";
  if (hasDep("jest")) return "jest";
  if (hasDep("mocha")) return "mocha";
  return undefined;
}

function detectPackageManagers(knownFiles: Set<string> | undefined): string[] {
  const managers: string[] = [];
  if (!knownFiles) return managers;
  if (knownFiles.has("pnpm-lock.yaml")) {
    managers.push("pnpm");
  } else if (knownFiles.has("bun.lockb") || knownFiles.has("bun.lock")) {
    managers.push("bun");
  } else if (knownFiles.has("yarn.lock")) {
    managers.push("yarn");
  } else if (knownFiles.has("package-lock.json")) {
    managers.push("npm");
  }
  if (knownFiles.has("uv.lock")) {
    managers.push("uv");
  } else if (knownFiles.has("poetry.lock")) {
    managers.push("poetry");
  }
  return managers;
}

function detectTestRunnersFromFiles(
  knownFiles: Set<string> | undefined,
  meta: RootManifestMeta,
): string[] {
  const runners: string[] = [];
  const add = (r: string | undefined) => {
    if (r && !runners.includes(r)) runners.push(r);
  };
  add(meta.pkgTestRunner);
  if (knownFiles) {
    if (
      knownFiles.has("vitest.config.ts") ||
      knownFiles.has("vitest.config.mts") ||
      knownFiles.has("vitest.config.js") ||
      knownFiles.has("vitest.config.mjs")
    ) {
      add("vitest");
    }
    if (
      knownFiles.has("jest.config.ts") ||
      knownFiles.has("jest.config.js") ||
      knownFiles.has("jest.config.mjs") ||
      knownFiles.has("jest.config.cjs")
    ) {
      add("jest");
    }
    if (knownFiles.has("pytest.ini")) {
      add("pytest");
    }
  }
  if (meta.pyprojectHasPytest) {
    add("pytest");
  }
  return runners;
}

interface SubprojectEnvCue {
  name: string;
  managers: string[];
  testRunners: string[];
  pkgType?: "ESM" | "CJS";
}

function formatEnvAnchor(
  rootKnownFiles: Set<string> | undefined,
  rootMeta: RootManifestMeta,
  subCues: SubprojectEnvCue[] = [],
): string | null {
  const parts: string[] = [];

  const managers = detectPackageManagers(rootKnownFiles);
  if (managers.length > 0) {
    parts.push(managers.join(", "));
  }

  if (rootMeta.pkgType) {
    parts.push(rootMeta.pkgType);
  }

  const testRunners = detectTestRunnersFromFiles(rootKnownFiles, rootMeta);
  if (testRunners.length > 0) {
    parts.push(`test: ${testRunners.join(", ")}`);
  }

  let missingVerifyScripts: string[] = [];
  if (rootMeta.pkgAllScripts && rootMeta.pkgAllScripts.length > 0) {
    const allSet = new Set(rootMeta.pkgAllScripts);
    const shownSet = rootMeta.pkgShownScripts ?? new Set<string>();
    missingVerifyScripts = VERIFY_SCRIPT_PRIORITY.filter(
      (name) => allSet.has(name) && !shownSet.has(name),
    ).slice(0, 3);
  }

  // When root lacks package manager / test runner cues (common in monorepos like v2/, web/, desktop/),
  // surface compact 1-level subproject cues (e.g. `v2(pnpm, vitest)`).
  const subParts: string[] = [];
  if (managers.length === 0 || testRunners.length === 0) {
    for (const cue of subCues) {
      const tokens: string[] = [];
      for (const m of cue.managers) {
        if (!tokens.includes(m)) tokens.push(m);
      }
      for (const t of cue.testRunners) {
        if (!tokens.includes(t)) tokens.push(t);
      }
      if (tokens.length === 0 && cue.pkgType) {
        tokens.push(cue.pkgType);
      }
      if (tokens.length > 0) {
        subParts.push(`${cue.name}(${tokens.slice(0, 2).join(", ")})`);
      }
      if (subParts.length >= 3) break;
    }
  }

  if (parts.length === 0 && missingVerifyScripts.length === 0 && subParts.length === 0) {
    return null;
  }

  let line = "Env: ";
  let count = 0;
  const tryAppend = (segment: string): boolean => {
    const candidate = count === 0 ? `${line}${segment}` : `${line} | ${segment}`;
    if (candidate.length <= MAX_ENV_ANCHOR_CHARS) {
      line = candidate;
      count++;
      return true;
    }
    return false;
  };

  for (const part of parts) {
    tryAppend(part);
  }
  for (const subPart of subParts) {
    tryAppend(subPart);
  }
  if (missingVerifyScripts.length > 0) {
    for (let take = missingVerifyScripts.length; take >= 1; take--) {
      if (tryAppend(`scripts: ${missingVerifyScripts.slice(0, take).join(", ")}`)) {
        break;
      }
    }
  }

  return count > 0 ? sliceSafeChars(line, MAX_ENV_ANCHOR_CHARS) : null;
}

interface ManifestDetectionResult {
  hints: string[];
  meta: RootManifestMeta;
}

async function detectManifestsInDir(
  dirPath: string,
  prefix: string,
  knownFiles?: Set<string>,
): Promise<ManifestDetectionResult> {
  const hints: string[] = [];
  const meta: RootManifestMeta = {};
  const hasFile = (name: string): boolean => !knownFiles || knownFiles.has(name);

  await Promise.all([
    // package.json
    (async () => {
      if (!hasFile("package.json")) return;
      try {
        const raw = await fs.readFile(path.join(dirPath, "package.json"), "utf8");
        const pkg = JSON.parse(raw) as {
          name?: unknown;
          type?: unknown;
          scripts?: unknown;
          devDependencies?: unknown;
          dependencies?: unknown;
        };
        const pkgName = typeof pkg.name === "string" ? pkg.name.trim() : "";
        const allScriptNames =
          pkg.scripts && typeof pkg.scripts === "object" && !Array.isArray(pkg.scripts)
            ? Object.keys(pkg.scripts as Record<string, unknown>)
            : [];
        const scriptNames = allScriptNames.slice(0, 12);
        const label = pkgName
          ? `${prefix}package.json (${pkgName})`
          : `${prefix}package.json`;
        hints.push(
          scriptNames.length > 0
            ? `${label} scripts: ${scriptNames.join(", ")}`
            : label,
        );
        if (pkg.type === "module") meta.pkgType = "ESM";
        else if (pkg.type === "commonjs") meta.pkgType = "CJS";
        meta.pkgTestRunner = detectPkgTestRunner(pkg);
        meta.pkgAllScripts = allScriptNames;
        meta.pkgShownScripts = new Set(scriptNames);
      } catch {
        // not present
      }
    })(),

    // Makefile (root only to avoid noisy nested Makefiles)
    (async () => {
      if (prefix) return;
      for (const name of ["Makefile", "makefile"]) {
        if (!hasFile(name)) continue;
        try {
          const raw = await fs.readFile(path.join(dirPath, name), "utf8");
          const targets: string[] = [];
          for (const line of raw.split(/\r?\n/)) {
            const m = /^([A-Za-z0-9_.-]+)\s*:(?!=)/.exec(line);
            if (m && m[1] && !m[1].startsWith(".")) {
              if (!targets.includes(m[1])) targets.push(m[1]);
              if (targets.length >= 10) break;
            }
          }
          hints.push(
            targets.length > 0
              ? `${name} targets: ${targets.join(", ")}`
              : name,
          );
          break;
        } catch {
          // not present
        }
      }
    })(),

    // pom.xml (Maven)
    (async () => {
      if (!hasFile("pom.xml")) return;
      try {
        const raw = await fs.readFile(path.join(dirPath, "pom.xml"), "utf8");
        const stripped = raw.replace(/<parent>[\s\S]*?<\/parent>/i, "");
        const m = /<artifactId>\s*([^<\s]+)\s*<\/artifactId>/i.exec(stripped);
        hints.push(
          m?.[1] ? `${prefix}pom.xml (${m[1]}, maven)` : `${prefix}pom.xml (maven)`,
        );
      } catch {
        // not present
      }
    })(),

    // build.gradle / build.gradle.kts
    (async () => {
      for (const name of ["build.gradle.kts", "build.gradle"]) {
        if (!hasFile(name)) continue;
        try {
          await fs.access(path.join(dirPath, name));
          hints.push(`${prefix}${name} (gradle)`);
          break;
        } catch {
          // not present
        }
      }
    })(),

    // pyproject.toml
    (async () => {
      if (!hasFile("pyproject.toml")) return;
      try {
        const raw = await fs.readFile(path.join(dirPath, "pyproject.toml"), "utf8");
        const tools: string[] = [];
        if (/\[tool\.pytest/.test(raw)) tools.push("pytest");
        if (/\[tool\.ruff/.test(raw)) tools.push("ruff");
        if (/\[tool\.mypy/.test(raw)) tools.push("mypy");
        if (/\[tool\.poetry/.test(raw)) tools.push("poetry");
        if (/\[tool\.uv/.test(raw)) tools.push("uv");
        if (
          /^\s*\[tool\.pytest\b/m.test(raw) ||
          /^\s*pytest\s*=/m.test(raw) ||
          /["']pytest(?:[\s"'<>=!~;\[]|$)/m.test(raw)
        ) {
          meta.pyprojectHasPytest = true;
        }
        hints.push(
          tools.length > 0
            ? `${prefix}pyproject.toml (${tools.join(", ")})`
            : `${prefix}pyproject.toml`,
        );
      } catch {
        // not present
      }
    })(),

    // Cargo.toml
    (async () => {
      if (!hasFile("Cargo.toml")) return;
      try {
        const raw = await fs.readFile(path.join(dirPath, "Cargo.toml"), "utf8");
        const isWorkspace = /\[workspace\]/.test(raw);
        hints.push(
          isWorkspace ? `${prefix}Cargo.toml (workspace)` : `${prefix}Cargo.toml`,
        );
      } catch {
        // not present
      }
    })(),

    // go.mod
    (async () => {
      if (!hasFile("go.mod")) return;
      try {
        const raw = await fs.readFile(path.join(dirPath, "go.mod"), "utf8");
        const m = /^module\s+(\S+)/m.exec(raw);
        hints.push(m?.[1] ? `${prefix}go.mod (${m[1]})` : `${prefix}go.mod`);
      } catch {
        // not present
      }
    })(),
  ]);

  return { hints, meta };
}

async function getProjectAndEnvSummary(
  workspaceDir: string,
  topRes: RaceResult<Dirent[]>,
  rootManifestPromise: Promise<RaceResult<ManifestDetectionResult>>,
  isHomeRoot: boolean,
  deadlineMs: number,
  readSubdir: SubdirReader,
): Promise<{ projectSummary: string | null; envSummary: string | null }> {
  const rootKnownFiles = topRes.ok
    ? new Set(topRes.value.filter((e) => !e.isDirectory()).map((e) => e.name))
    : undefined;
  const rootRes = await rootManifestPromise;
  const rootHints = rootRes.ok ? [...rootRes.value.hints].sort() : [];
  const rootMeta: RootManifestMeta = rootRes.ok ? rootRes.value.meta : {};
  const subHints: string[] = [];
  const subCues: SubprojectEnvCue[] = [];

  // Also inspect 1-level child subproject directories (e.g. server/, web/, desktop/, v2/),
  // but never treat $HOME or a filesystem root as a monorepo (avoids up to 64 wasted manifest probes).
  if (!isHomeRoot && performance.now() < deadlineMs && topRes.ok) {
    const subdirs = topRes.value
      .filter(
        (e) =>
          e.isDirectory() &&
          !shouldSkipSnapshotEntry(e.name, true, false, isHomeRoot) &&
          !MANIFEST_SKIP_SUBDIRS_LOWER.has(e.name.toLowerCase()),
      )
      .sort((a, b) => a.name.localeCompare(b.name))
      .slice(0, 8);

    let nextIdx = 0;
    const workerCount = Math.min(4, subdirs.length);
    await Promise.all(
      Array.from({ length: workerCount }, async () => {
        while (true) {
          const idx = nextIdx++;
          if (idx >= subdirs.length || performance.now() >= deadlineMs) break;
          const d = subdirs[idx]!;
          const subDirRead = await readSubdir(d.name);
          if (!subDirRead.ok) {
            // Skip unreadable dirs (EACCES/EPERM/ENOENT/etc.) and timed-out dirs so we
            // never issue doomed manifest open() probes against them.
            if (subDirRead.timedOut && performance.now() >= deadlineMs) break;
            continue;
          }
          if (performance.now() >= deadlineMs) break;
          const subDirPath = path.join(workspaceDir, d.name);
          const subKnownFiles = new Set(
            subDirRead.value.filter((e) => !e.isDirectory()).map((e) => e.name),
          );
          const res = await raceWithDeadline(
            detectManifestsInDir(subDirPath, `${d.name}/`, subKnownFiles),
            deadlineMs,
          );
          const subMeta = res.ok ? res.value.meta : {};
          if (res.ok) {
            subHints.push(...res.value.hints);
          }
          const subManagers = detectPackageManagers(subKnownFiles);
          const subRunners = detectTestRunnersFromFiles(subKnownFiles, subMeta);
          if (subManagers.length > 0 || subRunners.length > 0 || subMeta.pkgType) {
            subCues.push({
              name: d.name,
              managers: subManagers,
              testRunners: subRunners,
              pkgType: subMeta.pkgType,
            });
          }
        }
      }),
    );
  }

  subHints.sort();
  subCues.sort((a, b) => a.name.localeCompare(b.name));
  const allHints = [...rootHints, ...subHints];
  const projectSummary =
    allHints.length > 0
      ? `Project:\n${allHints.slice(0, 6).map((h) => `  - ${h}`).join("\n")}`
      : null;
  const envSummary = isHomeRoot
    ? null
    : formatEnvAnchor(rootKnownFiles, rootMeta, subCues);
  return { projectSummary, envSummary };
}

function fitSectionToChars(
  section: string,
  budget: number,
  marker: string,
): string {
  if (!Number.isFinite(budget) || budget <= 0) return "";
  const limit = Math.trunc(budget);
  if (limit <= 0) return "";
  if (section.length <= limit) return section;
  if (limit <= marker.length + 1) {
    return sliceSafeChars(section, limit);
  }
  const cutoff = limit - marker.length - 1;
  let trimmed = sliceSafeChars(section, cutoff);
  const lastNl = trimmed.lastIndexOf("\n");
  if (lastNl > 0) {
    trimmed = trimmed.slice(0, lastNl);
  }
  return `${trimmed}\n${marker}`;
}

function fitSectionToBytes(
  section: string,
  budgetBytes: number,
  marker: string,
): string {
  if (!Number.isFinite(budgetBytes) || budgetBytes <= 0) return "";
  const limit = Math.trunc(budgetBytes);
  if (limit <= 0) return "";
  if (Buffer.byteLength(section, "utf8") <= limit) return section;
  const markerBytes = Buffer.byteLength(marker, "utf8");
  if (limit <= markerBytes + 1) {
    return sliceUtf8Bytes(section, limit);
  }
  const cutoffBytes = limit - markerBytes - 1;
  let trimmed = sliceUtf8Bytes(section, cutoffBytes);
  const lastNl = trimmed.lastIndexOf("\n");
  if (lastNl > 0) {
    trimmed = trimmed.slice(0, lastNl);
  }
  const result = `${trimmed}\n${marker}`;
  return Buffer.byteLength(result, "utf8") <= limit
    ? result
    : sliceUtf8Bytes(result, limit);
}

export async function buildWorkspaceSnapshot(
  workspaceDir: string,
  options: SnapshotOptions = {},
): Promise<string | null> {
  const maxChars =
    typeof options.maxChars === "number" && Number.isFinite(options.maxChars)
      ? Math.max(0, Math.trunc(options.maxChars))
      : 1500;
  const maxBytes =
    typeof options.maxBytes === "number" && Number.isFinite(options.maxBytes)
      ? Math.max(0, Math.trunc(options.maxBytes))
      : maxChars;
  const gitTimeoutMs = options.gitTimeoutMs ?? 800;
  const scanTimeoutMs =
    typeof options.scanTimeoutMs === "number" && Number.isFinite(options.scanTimeoutMs)
      ? Math.max(1, Math.trunc(options.scanTimeoutMs))
      : DEFAULT_SCAN_TIMEOUT_MS;
  const scanDeadline = performance.now() + scanTimeoutMs;

  const statRes = await raceWithDeadline(fs.stat(workspaceDir), scanDeadline);
  if (!statRes.ok || !statRes.value.isDirectory()) return null;

  // Start git summary, home-root detection, and shared root readdir in parallel.
  // Chain root manifest detection immediately off root readdir (strictly within scanDeadline)
  // so slow realpath() inside isHomeOrSystemRoot cannot starve root Project/Env discovery
  // while keeping total scan strictly bounded by scanTimeoutMs.
  const gitPromise = getGitSummary(workspaceDir, gitTimeoutMs, options.gitExec);
  const topResPromise = raceWithDeadline(
    fs.readdir(workspaceDir, { withFileTypes: true }),
    scanDeadline,
  );
  const rootManifestPromise: Promise<RaceResult<ManifestDetectionResult>> = topResPromise.then(
    (res): Promise<RaceResult<ManifestDetectionResult>> | RaceResult<ManifestDetectionResult> => {
      if (!res.ok) {
        return res.timedOut
          ? { ok: false, timedOut: true }
          : { ok: false, timedOut: false, errorCode: res.errorCode };
      }
      if (performance.now() >= scanDeadline) {
        return { ok: false, timedOut: true };
      }
      const rootKnownFiles = new Set(
        res.value.filter((e) => !e.isDirectory()).map((e) => e.name),
      );
      return raceWithDeadline(
        detectManifestsInDir(workspaceDir, "", rootKnownFiles),
        scanDeadline,
      );
    },
  );
  const [isHomeRoot, topRes] = await Promise.all([
    isHomeOrSystemRoot(workspaceDir, scanDeadline),
    topResPromise,
  ]);

  // Share 1-level subdir readdir promises between Layout and Project/Env inspection
  // so each top-level child directory is scanned at most once per snapshot.
  const subdirCache = new Map<string, Promise<ReaddirRaceResult>>();
  const unreadableSubdirs = new Set<string>();
  const readTopSubdir: SubdirReader = (dirName: string) => {
    const existing = subdirCache.get(dirName);
    if (existing) return existing;
    if (unreadableSubdirs.has(dirName)) {
      return Promise.resolve({ ok: false, timedOut: false, unreadable: true });
    }
    if (performance.now() >= scanDeadline) {
      const timedOut: Promise<ReaddirRaceResult> = Promise.resolve({
        ok: false,
        timedOut: true,
        unreadable: false,
      });
      subdirCache.set(dirName, timedOut);
      return timedOut;
    }
    const promise: Promise<ReaddirRaceResult> = raceWithDeadline(
      fs.readdir(path.join(workspaceDir, dirName), { withFileTypes: true }),
      scanDeadline,
    ).then((res): ReaddirRaceResult => {
      if (res.ok) return res;
      if (res.timedOut) return { ok: false, timedOut: true, unreadable: false };
      unreadableSubdirs.add(dirName);
      return { ok: false, timedOut: false, unreadable: true, errorCode: res.errorCode };
    });
    subdirCache.set(dirName, promise);
    return promise;
  };

  const [gitSummary, treeSummary, projectAndEnv] = await Promise.all([
    gitPromise,
    getTwoLevelTree(topRes, isHomeRoot, readTopSubdir),
    getProjectAndEnvSummary(
      workspaceDir,
      topRes,
      rootManifestPromise,
      isHomeRoot,
      scanDeadline,
      readTopSubdir,
    ),
  ]);
  const { projectSummary, envSummary } = projectAndEnv;

  const header = `[agy-fast startup snapshot] Workspace: ${workspaceDir}`;
  const sections = [header, gitSummary, projectSummary, envSummary, treeSummary].filter(
    (s): s is string => Boolean(s),
  );

  if (sections.length <= 1) return null;

  const full = sections.join("\n");
  if (full.length <= maxChars && Buffer.byteLength(full, "utf8") <= maxBytes) {
    return full;
  }

  const suffix = "... [snapshot capped]";
  const headerBytes = Buffer.byteLength(header, "utf8");
  const suffixBytes = Buffer.byteLength(suffix, "utf8");
  if (maxChars <= header.length + suffix.length + 4 || maxBytes <= headerBytes + suffixBytes + 4) {
    const charCapped = fitSectionToChars(full, maxChars, suffix);
    return Buffer.byteLength(charCapped, "utf8") <= maxBytes
      ? charCapped
      : truncateWithByteNotice(charCapped, maxBytes);
  }

  // Allocate per-section UTF-8 byte budgets so a large dirty git status or CJK paths
  // cannot erase Project, Env, or Layout while keeping total output <= maxBytes and <= maxChars.
  const remainingAfterHeader = maxBytes - headerBytes;
  const nonEmptyCount =
    (gitSummary ? 1 : 0) +
    (projectSummary ? 1 : 0) +
    (envSummary ? 1 : 0) +
    (treeSummary ? 1 : 0);
  const availableForBodies = remainingAfterHeader - nonEmptyCount; // reserve \n separators

  let projectPart = "";
  let envPart = "";
  let gitPart = "";
  let treePart = "";
  let budgetLeft = availableForBodies;

  if (envSummary && budgetLeft > 0) {
    const envBytes = Buffer.byteLength(envSummary, "utf8");
    if (envBytes <= budgetLeft) {
      envPart = envSummary;
      budgetLeft -= envBytes;
    }
  }

  if (projectSummary && budgetLeft > 0) {
    const otherPresent = Boolean(gitSummary || treeSummary);
    const projectBytes = Buffer.byteLength(projectSummary, "utf8");
    const projectCap = otherPresent
      ? Math.min(projectBytes, Math.max(80, Math.floor(availableForBodies * 0.25)))
      : budgetLeft;
    projectPart = fitSectionToBytes(
      projectSummary,
      Math.min(budgetLeft, projectCap),
      "  ... [project capped]",
    );
    budgetLeft -= Buffer.byteLength(projectPart, "utf8");
  }

  if (gitSummary && budgetLeft > 0) {
    const gitBytes = Buffer.byteLength(gitSummary, "utf8");
    const gitCap = treeSummary
      ? Math.min(gitBytes, Math.max(100, Math.floor(budgetLeft * 0.48)))
      : budgetLeft;
    gitPart = fitSectionToBytes(
      gitSummary,
      Math.min(budgetLeft, gitCap),
      "  ... [git capped]",
    );
    budgetLeft -= Buffer.byteLength(gitPart, "utf8");
  }

  if (treeSummary && budgetLeft > 0) {
    treePart = fitSectionToBytes(treeSummary, budgetLeft, suffix);
    budgetLeft -= Buffer.byteLength(treePart, "utf8");
  }

  let assembled = [header, gitPart, projectPart, envPart, treePart]
    .filter(Boolean)
    .join("\n");
  if (assembled.length > maxChars) {
    assembled = fitSectionToChars(assembled, maxChars, suffix);
  }
  if (Buffer.byteLength(assembled, "utf8") > maxBytes) {
    assembled = fitSectionToBytes(assembled, maxBytes, suffix);
  }
  return assembled;
}

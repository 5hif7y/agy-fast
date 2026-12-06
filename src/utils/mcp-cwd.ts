import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { canonicalizeDirSync } from "./session-workspace.js";
import { splitSymbolShorthandSpec } from "./symbol-shorthand.js";

function isExplicitAbsolutePath(
  trimmed: string,
  platform: NodeJS.Platform = process.platform,
): boolean {
  if (!trimmed) return false;
  if (platform === "win32") {
    return /^[A-Za-z]:[\\/]/.test(trimmed) || /^\\\\[^\\/]+\\[^\\/]+/.test(trimmed);
  }
  return path.posix.isAbsolute(trimmed);
}

export function isExplicitAbsoluteOrHomePath(
  raw: unknown,
  platform: NodeJS.Platform = process.platform,
): raw is string {
  if (typeof raw !== "string") return false;
  const trimmed = raw.trim();
  if (!trimmed) return false;
  if (trimmed === "~" || trimmed.startsWith("~/") || trimmed.startsWith("~\\")) {
    return true;
  }
  return isExplicitAbsolutePath(trimmed, platform);
}

function isSameDir(
  a: string,
  b: string,
  platform: NodeJS.Platform = process.platform,
): boolean {
  const caseInsensitive = platform === "win32" || platform === "darwin";
  return caseInsensitive ? a.toLowerCase() === b.toLowerCase() : a === b;
}

function isSameOrWithinDir(
  targetPath: string,
  containerDir: string,
  platform: NodeJS.Platform = process.platform,
): boolean {
  const pathMod = platform === "win32" ? path.win32 : path.posix;
  const caseInsensitive = platform === "win32" || platform === "darwin";
  const normTarget = caseInsensitive ? targetPath.toLowerCase() : targetPath;
  const normContainer = caseInsensitive ? containerDir.toLowerCase() : containerDir;
  const rel = pathMod.relative(normContainer, normTarget);
  return (
    rel === "" ||
    (rel !== ".." && !rel.startsWith(`..${pathMod.sep}`) && !pathMod.isAbsolute(rel))
  );
}

/**
 * A host that reports no MCP roots may start the server somewhere that is never a workspace:
 * the filesystem root, the user's home directory, or a strict ancestor of the home directory
 * (such as `/Users`, `/home`, or `C:\Users`). Resolving an omitted or relative `cwd` there
 * writes files and runs commands outside any project, so ask for `cwd` instead.
 */
export function detectNonWorkspaceCwd(
  env: NodeJS.ProcessEnv,
  currentCwd: string,
  platform: NodeJS.Platform = process.platform,
): { dir: string; place: string } | null {
  const pathMod = platform === "win32" ? path.win32 : path.posix;
  const canonCwd =
    platform === process.platform
      ? canonicalizeDirSync(currentCwd)
      : pathMod.resolve(currentCwd);
  if (pathMod.parse(canonCwd).root === canonCwd) {
    return { dir: canonCwd, place: "the filesystem root" };
  }
  const driveHome =
    platform === "win32" &&
    typeof env.HOMEDRIVE === "string" &&
    typeof env.HOMEPATH === "string" &&
    env.HOMEDRIVE.trim() &&
    env.HOMEPATH.trim()
      ? `${env.HOMEDRIVE.trim()}${env.HOMEPATH.trim()}`
      : "";
  const homes = [env.HOME, env.USERPROFILE, driveHome]
    .map((h) => (typeof h === "string" ? h.trim() : ""))
    .filter((h) => h && isExplicitAbsolutePath(h, platform));
  if (homes.length === 0 && env === process.env && platform === process.platform) {
    try {
      const osHome = os.homedir();
      if (isExplicitAbsolutePath(osHome, platform)) homes.push(osHome);
    } catch {
      // No home directory to compare against
    }
  }
  for (const home of homes) {
    const canonHome =
      platform === process.platform
        ? canonicalizeDirSync(home)
        : pathMod.resolve(home);
    if (!home || pathMod.parse(canonHome).root === canonHome) continue;
    if (isSameDir(canonCwd, canonHome, platform)) {
      return { dir: canonCwd, place: "the home directory" };
    }
    if (isSameOrWithinDir(canonHome, canonCwd, platform)) {
      return { dir: canonCwd, place: "an ancestor of the home directory" };
    }
  }
  return null;
}

function expandHomeIfNeeded(
  rawPath: string,
  env: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform,
): string | null {
  const pathMod = platform === "win32" ? path.win32 : path.posix;
  const trimmed = rawPath.trim();
  if (trimmed === "~" || trimmed.startsWith("~/") || trimmed.startsWith("~\\")) {
    const driveHome =
      platform === "win32" &&
      typeof env.HOMEDRIVE === "string" &&
      typeof env.HOMEPATH === "string" &&
      env.HOMEDRIVE.trim() &&
      env.HOMEPATH.trim()
        ? `${env.HOMEDRIVE.trim()}${env.HOMEPATH.trim()}`
        : "";
    let home =
      (platform === "win32"
        ? env.USERPROFILE?.trim() || driveHome || env.HOME?.trim()
        : env.HOME?.trim() || env.USERPROFILE?.trim()) || "";
    if (!home) {
      try {
        home = os.homedir().trim();
      } catch {
        home = "";
      }
    }
    if (!home || !isExplicitAbsolutePath(home, platform)) return null;
    return trimmed === "~"
      ? pathMod.resolve(home)
      : pathMod.resolve(pathMod.join(home, trimmed.slice(2)));
  }
  return pathMod.resolve(trimmed);
}

function extractLineRangeSpecPath(spec: unknown): string | null {
  if (typeof spec !== "string") return null;
  const trimmed = spec.trim();
  const colonIdx = trimmed.lastIndexOf(":");
  if (colonIdx <= 0) return null;
  // Preserve Windows drive prefixes (e.g. C:\file.ts:1-10) by only stripping trailing line ranges
  const suffix = trimmed.slice(colonIdx + 1);
  if (!/^\d+(?:-\d+)?(?:\s*,\s*\d+(?:-\d+)?)*$/.test(suffix)) return null;
  const prefix = trimmed.slice(0, colonIdx).trim();
  return prefix || null;
}

function parseArrayOrJsonString(
  raw: unknown,
  allowBareString = false,
): unknown[] | null {
  if (Array.isArray(raw)) return raw;
  if (typeof raw === "string") {
    const trimmed = raw.trim();
    if (!trimmed) return null;
    if (trimmed.startsWith("[")) {
      try {
        const parsed: unknown = JSON.parse(trimmed);
        return Array.isArray(parsed) ? parsed : null;
      } catch {
        return null;
      }
    }
    if (allowBareString) return [trimmed];
  }
  return null;
}

function nearestExistingDirSync(
  targetPath: string,
  platform: NodeJS.Platform = process.platform,
): string | null {
  const pathMod = platform === "win32" ? path.win32 : path.posix;
  let cur = pathMod.resolve(targetPath);
  for (let depth = 0; depth < 64; depth++) {
    try {
      const st = fs.statSync(cur);
      if (st.isDirectory()) return cur;
    } catch {
      // Walk up until an existing parent directory is found
    }
    const parent = pathMod.dirname(cur);
    if (parent === cur) return null;
    cur = parent;
  }
  return null;
}

function commonAncestorPath(
  dirs: string[],
  platform: NodeJS.Platform,
): string | null {
  if (dirs.length === 0) return null;
  const pathMod = platform === "win32" ? path.win32 : path.posix;
  const caseInsensitive = platform === "win32" || platform === "darwin";
  const splitSegments = (dir: string): { root: string; segments: string[] } => {
    const resolved = pathMod.resolve(dir);
    const root = pathMod.parse(resolved).root;
    const rest = resolved.slice(root.length);
    const segments = rest.split(/[\\/]+/).filter(Boolean);
    return { root, segments };
  };
  const first = splitSegments(dirs[0]!);
  const firstRootCmp = caseInsensitive ? first.root.toLowerCase() : first.root;
  let sharedLen = first.segments.length;

  for (let i = 1; i < dirs.length; i++) {
    const cur = splitSegments(dirs[i]!);
    const curRootCmp = caseInsensitive ? cur.root.toLowerCase() : cur.root;
    if (curRootCmp !== firstRootCmp) return null;
    const maxLen = Math.min(sharedLen, cur.segments.length);
    let j = 0;
    while (j < maxLen) {
      const a = caseInsensitive
        ? first.segments[j]!.toLowerCase()
        : first.segments[j]!;
      const b = caseInsensitive
        ? cur.segments[j]!.toLowerCase()
        : cur.segments[j]!;
      if (a !== b) break;
      j++;
    }
    sharedLen = j;
  }

  if (sharedLen === 0) {
    return first.root || null;
  }
  return pathMod.join(first.root, ...first.segments.slice(0, sharedLen));
}

const PROJECT_ROOT_MANIFESTS = [
  "package.json",
  "pyproject.toml",
  "Cargo.toml",
  "go.mod",
  "pom.xml",
  "build.gradle",
  "build.gradle.kts",
  "composer.json",
  "Gemfile",
  "Package.swift",
  "CMakeLists.txt",
  "Makefile",
  ".hg",
  ".svn",
];

function inferProjectRootSync(
  targetPath: string,
  env: NodeJS.ProcessEnv,
  platform: NodeJS.Platform,
): string | null {
  const pathMod = platform === "win32" ? path.win32 : path.posix;
  const startDir = nearestExistingDirSync(targetPath, platform);
  if (!startDir || detectNonWorkspaceCwd(env, startDir, platform) !== null) return null;

  let cur = startDir;
  let nearestManifestDir: string | null = null;
  for (let depth = 0; depth < 32; depth++) {
    if (detectNonWorkspaceCwd(env, cur, platform) !== null) break;
    try {
      if (fs.existsSync(pathMod.join(cur, ".git"))) {
        return cur;
      }
      if (!nearestManifestDir) {
        for (const manifest of PROJECT_ROOT_MANIFESTS) {
          if (fs.existsSync(pathMod.join(cur, manifest))) {
            nearestManifestDir = cur;
            break;
          }
        }
      }
    } catch {
      // Ignore inaccessible ancestor directories
    }
    const parent = pathMod.dirname(cur);
    if (parent === cur) break;
    cur = parent;
  }

  return nearestManifestDir ?? startDir;
}

/**
 * When a host omits MCP roots/list and starts the server in a non-workspace directory
 * (plugin dir / $HOME / root), allow omitting `cwd` ONLY if every target path in the call
 * is already an explicit absolute or `~` home path and no implicit workspace scan/command exists.
 */
export function inferCwdFromAllAbsoluteToolArgs(
  toolName: string,
  args: Record<string, unknown>,
  platform: NodeJS.Platform = process.platform,
  env: NodeJS.ProcessEnv = process.env,
): string | null {
  const absTargets: string[] = [];
  const relatedRootTargets: string[] = [];
  const pushTarget = (list: string[], raw: unknown): boolean => {
    if (!isExplicitAbsoluteOrHomePath(raw, platform)) return false;
    const expanded = expandHomeIfNeeded(raw, env, platform);
    if (!expanded) return false;
    list.push(expanded);
    return true;
  };

  if (toolName === "quick_outline") {
    const rawPaths =
      args.paths !== undefined
        ? args.paths
        : args.outlines !== undefined
          ? args.outlines
          : args.files;
    const list = parseArrayOrJsonString(rawPaths, true);
    if (!list || list.length === 0) return null;
    for (const item of list) {
      if (!pushTarget(absTargets, item)) return null;
    }
  } else if (toolName === "read_slices") {
    const outlines = args.outlines !== undefined ? parseArrayOrJsonString(args.outlines, true) : [];
    const slices = args.slices !== undefined ? parseArrayOrJsonString(args.slices, false) : [];
    const lineRanges = args.lineRanges !== undefined ? parseArrayOrJsonString(args.lineRanges, true) : [];
    const symbols = args.symbols !== undefined ? parseArrayOrJsonString(args.symbols, true) : [];
    if (!outlines || !slices || !lineRanges || !symbols) return null;
    if (
      outlines.length === 0 &&
      slices.length === 0 &&
      lineRanges.length === 0 &&
      symbols.length === 0
    ) {
      return null;
    }
    for (const p of outlines) {
      if (!pushTarget(absTargets, p)) return null;
    }
    for (const s of slices) {
      if (typeof s === "string") {
        const sp = extractLineRangeSpecPath(s);
        if (!sp || !pushTarget(absTargets, sp)) return null;
      } else if (s && typeof s === "object" && !Array.isArray(s)) {
        const sp = (s as { path?: unknown }).path;
        if (!pushTarget(absTargets, sp)) return null;
      } else {
        return null;
      }
    }
    for (const lr of lineRanges) {
      const sp = extractLineRangeSpecPath(lr);
      if (!sp || !pushTarget(absTargets, sp)) return null;
    }
    for (const sym of symbols) {
      if (typeof sym === "string") {
        const split = splitSymbolShorthandSpec(sym);
        if (!split || !pushTarget(absTargets, split.filePath)) return null;
        continue;
      }
      if (!sym || typeof sym !== "object" || Array.isArray(sym)) return null;
      const sp = (sym as { path?: unknown }).path;
      if (!pushTarget(absTargets, sp)) return null;
    }
  } else if (toolName === "apply_edits") {
    const hasVerify =
      args.verify !== undefined &&
      args.verify !== null &&
      (typeof args.verify !== "string" || args.verify.trim() !== "");
    if (hasVerify) {
      if (typeof args.verify === "object" && !Array.isArray(args.verify)) {
        const vCwd = (args.verify as { cwd?: unknown }).cwd;
        if (!pushTarget(absTargets, vCwd)) return null;
      } else {
        return null;
      }
    }
    const rawEdits = parseArrayOrJsonString(args.edits, false);
    if (!rawEdits || rawEdits.length === 0) return null;
    for (const item of rawEdits) {
      if (!item || typeof item !== "object" || Array.isArray(item)) return null;
      const p = (item as { path?: unknown }).path;
      if (!pushTarget(absTargets, p)) return null;
    }
  } else if (toolName === "batch_search") {
    const queries = parseArrayOrJsonString(args.queries, false);
    if (!queries || queries.length === 0) return null;
    for (const q of queries) {
      if (!q || typeof q !== "object" || Array.isArray(q)) return null;
      const qObj = q as Record<string, unknown>;
      if (qObj.path !== undefined && qObj.path !== null && typeof qObj.path !== "string") {
        return null;
      }
      const hasExplicitPath = typeof qObj.path === "string" && qObj.path.trim().length > 0;
      if (hasExplicitPath) {
        if (!pushTarget(absTargets, qObj.path)) return null;
      } else if (qObj.type === "related") {
        if (!pushTarget(relatedRootTargets, qObj.pattern)) return null;
      } else {
        return null;
      }
    }
  } else if (toolName === "run_checks") {
    const commands = parseArrayOrJsonString(args.commands, false);
    if (!commands || commands.length === 0) return null;
    for (const c of commands) {
      if (!c || typeof c !== "object" || Array.isArray(c)) return null;
      const cmdCwd = (c as { cwd?: unknown }).cwd;
      if (!pushTarget(absTargets, cmdCwd)) return null;
    }
  }

  // Fail closed when any `related` query targets a non-workspace path ($HOME / root)
  if (relatedRootTargets.length > 0) {
    let inferredRoot: string | null = null;
    for (const target of relatedRootTargets) {
      const root = inferProjectRootSync(target, env, platform);
      if (!root) return null;
      if (!inferredRoot) inferredRoot = root;
    }
    return inferredRoot;
  }

  if (absTargets.length === 0) return null;

  // For apply_edits, compute the common existing ancestor across all targets (and verify.cwd)
  // so sibling files and newly created subdirectories all sit inside the inferred workspace cwd,
  // while still refusing filesystem root `/` or `$HOME`.
  if (toolName === "apply_edits") {
    const existingDirs: string[] = [];
    for (const target of absTargets) {
      const dir = nearestExistingDirSync(target, platform);
      if (!dir || detectNonWorkspaceCwd(env, dir, platform) !== null) {
        return null;
      }
      existingDirs.push(dir);
    }
    const ancestor = commonAncestorPath(existingDirs, platform);
    if (ancestor && detectNonWorkspaceCwd(env, ancestor, platform) === null) {
      return ancestor;
    }
    return null;
  }

  // Multi-target fallback via nearestExistingDirSync, refusing filesystem root `/` or `$HOME`.
  for (const target of absTargets) {
    const dir = nearestExistingDirSync(target, platform);
    if (dir && detectNonWorkspaceCwd(env, dir, platform) === null) {
      return dir;
    }
  }
  return null;
}

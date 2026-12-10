import fs from "node:fs";
import os from "node:os";
import path from "node:path";

export type SearchBinaryPreference = "auto" | "grepper" | "rg";

export interface ResolvedSearchBinary {
  engine: "grepper" | "rg";
  bin: string;
}

export function getHomeDirSafe(
  env: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform,
): string {
  try {
    if (platform === "win32") {
      const driveHome =
        env.HOMEDRIVE && env.HOMEPATH ? `${env.HOMEDRIVE}${env.HOMEPATH}` : "";
      return env.USERPROFILE || driveHome || env.HOME || os.homedir();
    }
    return env.HOME || env.USERPROFILE || os.homedir();
  } catch {
    return "";
  }
}

export function isExecutableFileSync(
  filePath: string,
  platform: NodeJS.Platform = process.platform,
): boolean {
  try {
    const st = fs.statSync(filePath);
    if (!st.isFile()) return false;
    if (platform !== "win32") {
      fs.accessSync(filePath, fs.constants.X_OK);
    }
    return true;
  } catch {
    return false;
  }
}

export function findBinaryInPathSync(
  binName: string,
  pathValue: string,
  platform: NodeJS.Platform = process.platform,
): string | null {
  if (!pathValue) return null;
  // Restrict Windows shell:false lookups to native executables (.exe/.com) — never .cmd/.bat,
  // which throw EINVAL under Node 20.12+/22+ (CVE-2024-27980) and must not shadow native binaries.
  const exts =
    platform === "win32"
      ? /\.(?:exe|com)$/i.test(binName)
        ? [""]
        : [".exe", ".com"]
      : [""];
  const delim = platform === "win32" ? ";" : ":";
  for (const rawDir of pathValue.split(delim)) {
    const dir = rawDir.trim().replace(/^"+|"+$/g, "").trim();
    if (!dir) continue;
    const pathMod =
      platform === "win32" &&
      (process.platform === "win32" || /^[A-Za-z]:[\\/]|^\\\\/.test(dir) || dir.includes("\\"))
        ? path.win32
        : path.posix;
    for (const ext of exts) {
      const candidate = pathMod.join(dir, `${binName}${ext}`);
      if (isExecutableFileSync(candidate, platform)) {
        return candidate;
      }
    }
  }
  return null;
}

export function getBundledRipgrepCandidates(
  platform: NodeJS.Platform = process.platform,
  env: NodeJS.ProcessEnv = process.env,
  homeDir = getHomeDirSafe(env, platform),
): string[] {
  const pathMod = platform === "win32" ? path.win32 : path.posix;
  const rgName = platform === "win32" ? "rg.exe" : "rg";
  const resourceDirs =
    platform === "darwin" ? ["Resources", "resources"] : ["resources"];
  const relSuffixes = [
    pathMod.join("app", "node_modules", "@vscode", "ripgrep", "bin", rgName),
    pathMod.join(
      "app",
      "node_modules.asar.unpacked",
      "@vscode",
      "ripgrep",
      "bin",
      rgName,
    ),
  ];

  const appRoots: string[] = [];
  if (env.AGY_FAST_IDE_ROOT?.trim()) {
    appRoots.push(env.AGY_FAST_IDE_ROOT.trim());
  }
  if (platform === "darwin") {
    const roots = ["/Applications", ...(homeDir ? [pathMod.join(homeDir, "Applications")] : [])];
    for (const r of roots) {
      for (const app of [
        "Antigravity IDE.app",
        "Antigravity.app",
        "Visual Studio Code.app",
        "Cursor.app",
      ]) {
        appRoots.push(pathMod.join(r, app, "Contents"));
      }
    }
  } else if (platform === "win32") {
    for (const base of [
      env.LOCALAPPDATA ? pathMod.join(env.LOCALAPPDATA, "Programs") : "",
      env.ProgramFiles || "",
      env["ProgramFiles(x86)"] || "",
    ]) {
      if (!base) continue;
      for (const app of ["Antigravity IDE", "Antigravity", "Microsoft VS Code", "cursor"]) {
        appRoots.push(pathMod.join(base, app));
      }
    }
  } else {
    for (const dir of [
      "/opt/antigravity-ide",
      "/usr/share/antigravity-ide",
      "/opt/Antigravity",
      "/usr/share/code",
      "/opt/visual-studio-code",
      "/usr/share/cursor",
    ]) {
      appRoots.push(dir);
    }
  }

  const out: string[] = [];
  for (const root of appRoots) {
    for (const resDir of resourceDirs) {
      for (const rel of relSuffixes) {
        out.push(pathMod.join(root, resDir, rel));
      }
    }
  }
  return out;
}

export function resolveBundledRipgrepBinary(
  env: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform,
): string | null {
  const explicitRg = env.AGY_FAST_RG_PATH?.trim();
  if (explicitRg) {
    return isExecutableFileSync(explicitRg, platform) ? path.resolve(explicitRg) : null;
  }
  if (env.AGY_FAST_DISABLE_BUNDLED_RG === "1") return null;
  const homeDir = getHomeDirSafe(env, platform);
  for (const cand of getBundledRipgrepCandidates(platform, env, homeDir)) {
    if (isExecutableFileSync(cand, platform)) {
      return cand;
    }
  }
  return null;
}

export function getEnvPathKeyAndValue(
  env: NodeJS.ProcessEnv,
  platform: NodeJS.Platform = process.platform,
): { key: string; value: string } {
  // POSIX environment variable names are case-sensitive: only read/write exact "PATH"
  // so distinct user/app variables such as "Path" or "path" are never treated as PATH.
  if (platform !== "win32") {
    return { key: "PATH", value: env.PATH ?? "" };
  }
  const keys = Object.keys(env);
  let matchedKey: string | undefined;
  // Prefer the last matching PATH key so `{ ...process.env, PATH: "" }` on Windows
  // (where `"Path"` precedes `"PATH"`) honors the explicit override.
  for (let i = keys.length - 1; i >= 0; i--) {
    const k = keys[i]!;
    if (k.toUpperCase() === "PATH") {
      if (env[k] !== undefined) {
        return { key: k, value: env[k]! };
      }
      if (matchedKey === undefined) {
        matchedKey = k;
      }
    }
  }
  return { key: matchedKey ?? "PATH", value: "" };
}

let cachedEnrichedPathKey: string | null = null;
let cachedEnrichedPathValue: string | null = null;

export function resetEnrichedPathCache(): void {
  cachedEnrichedPathKey = null;
  cachedEnrichedPathValue = null;
}

export function buildEnrichedPath(
  env: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform,
): string {
  const { value: rawPath } = getEnvPathKeyAndValue(env, platform);
  // Preserve explicit empty PATH="" used by isolated fallback tests/benchmarks
  if (rawPath.trim() === "") return rawPath;

  const home = getHomeDirSafe(env, platform);
  const cacheKey = `${platform}|${rawPath}|${home}|${process.execPath}`;
  if (cachedEnrichedPathKey === cacheKey && cachedEnrichedPathValue !== null) {
    return cachedEnrichedPathValue;
  }

  const delim = platform === "win32" ? ";" : ":";
  const existing = rawPath.split(delim).filter(Boolean);
  const compareNorm = (p: string) => {
    const cleaned = p.trim().replace(/^"+|"+$/g, "").trim();
    if (!cleaned) return "";
    return platform === "win32" || platform === "darwin"
      ? path.resolve(cleaned).toLowerCase()
      : path.resolve(cleaned);
  };
  const seen = new Set(existing.map(compareNorm).filter(Boolean));
  const result = [...existing];

  const addDir = (dir: string) => {
    if (!dir) return;
    const norm = compareNorm(dir);
    if (!norm || seen.has(norm)) return;
    try {
      if (!fs.statSync(dir).isDirectory()) return;
    } catch {
      return;
    }
    seen.add(norm);
    result.push(dir);
  };

  // Ensure sibling binaries of the running Node runtime (npm, npx, corepack) are reachable
  addDir(path.dirname(process.execPath));

  if (platform !== "win32") {
    for (const stdDir of [
      home ? path.join(home, ".local", "bin") : "",
      home ? path.join(home, ".cargo", "bin") : "",
      home ? path.join(home, ".volta", "bin") : "",
      home ? path.join(home, ".bun", "bin") : "",
      "/opt/homebrew/bin",
      "/opt/homebrew/sbin",
      "/usr/local/bin",
    ]) {
      addDir(stdDir);
    }
  }

  cachedEnrichedPathKey = cacheKey;
  cachedEnrichedPathValue = result.join(delim);
  return cachedEnrichedPathValue;
}

export function buildSpawnEnv(
  env: NodeJS.ProcessEnv,
  platform: NodeJS.Platform = process.platform,
): NodeJS.ProcessEnv {
  const { key: pathKey, value: current } = getEnvPathKeyAndValue(env, platform);
  const pathKeys =
    platform === "win32"
      ? Object.keys(env).filter((k) => k.toUpperCase() === "PATH")
      : [];
  const hasDuplicatePathKeys = pathKeys.length > 1;
  const enriched =
    current.trim() === "" ? current : buildEnrichedPath(env, platform);
  if (!hasDuplicatePathKeys && enriched === current) {
    return env;
  }
  const next: NodeJS.ProcessEnv = { ...env };
  if (platform === "win32") {
    for (const k of pathKeys) {
      if (k !== pathKey) {
        delete next[k];
      }
    }
  }
  next[pathKey] = enriched;
  return next;
}

let cachedGrepperBinaryKey: string | null = null;
let cachedGrepperBinaryValue: string | null = null;
let cachedRgBinaryKey: string | null = null;
let cachedRgBinaryValue: string | null = null;

/**
 * Resolves the `grepper` executable path without mutating global child `PATH`.
 * Precedence:
 * 1. Explicit `AGY_FAST_GREPPER_PATH` (overrides any `grepper` on PATH)
 * 2. `grepper` on enriched `PATH` (respects explicit empty `PATH=""` isolation)
 */
export function resolveGrepperBinary(
  env: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform,
): string | null {
  const { value: rawPath } = getEnvPathKeyAndValue(env, platform);
  const home = getHomeDirSafe(env, platform);
  const cacheKey = [
    platform,
    rawPath,
    home,
    env.AGY_FAST_GREPPER_PATH ?? "",
  ].join("|");
  if (cachedGrepperBinaryKey === cacheKey) {
    return cachedGrepperBinaryValue;
  }

  let resolved: string | null = null;
  const explicitGrepper = env.AGY_FAST_GREPPER_PATH?.trim();
  if (explicitGrepper) {
    resolved = isExecutableFileSync(explicitGrepper, platform)
      ? path.resolve(explicitGrepper)
      : null;
  } else if (rawPath.trim() === "") {
    resolved = null;
  } else {
    const enrichedPath = buildEnrichedPath(env, platform);
    resolved = findBinaryInPathSync("grepper", enrichedPath, platform);
  }

  cachedGrepperBinaryKey = cacheKey;
  cachedGrepperBinaryValue = resolved;
  return resolved;
}

/**
 * Resolves the ripgrep executable path without mutating global child `PATH`.
 * Precedence:
 * 1. Explicit `AGY_FAST_RG_PATH` (overrides any `rg` on PATH, supports custom basenames like `rg-14`)
 * 2. `rg` on enriched `PATH` (respects explicit empty `PATH=""` isolation)
 * 3. IDE-bundled `@vscode/ripgrep` binary (unless `AGY_FAST_DISABLE_BUNDLED_RG=1`)
 */
export function resolveRipgrepBinary(
  env: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform,
): string | null {
  const { value: rawPath } = getEnvPathKeyAndValue(env, platform);
  const home = getHomeDirSafe(env, platform);
  const cacheKey = [
    platform,
    rawPath,
    home,
    env.LOCALAPPDATA ?? "",
    env.ProgramFiles ?? "",
    env["ProgramFiles(x86)"] ?? "",
    env.AGY_FAST_RG_PATH ?? "",
    env.AGY_FAST_IDE_ROOT ?? "",
    env.AGY_FAST_DISABLE_BUNDLED_RG ?? "",
  ].join("|");
  if (cachedRgBinaryKey === cacheKey) {
    return cachedRgBinaryValue;
  }

  let resolved: string | null = null;
  const explicitRg = env.AGY_FAST_RG_PATH?.trim();
  if (explicitRg) {
    resolved = isExecutableFileSync(explicitRg, platform) ? path.resolve(explicitRg) : null;
  } else if (rawPath.trim() === "") {
    // Explicit empty PATH="" disables PATH + bundled rg discovery for fallback tests/benchmarks
    resolved = null;
  } else {
    const enrichedPath = buildEnrichedPath(env, platform);
    resolved =
      findBinaryInPathSync("rg", enrichedPath, platform) ??
      resolveBundledRipgrepBinary(env, platform);
  }

  cachedRgBinaryKey = cacheKey;
  cachedRgBinaryValue = resolved;
  return resolved;
}

/**
 * Resolves the active native search binary according to `preference`:
 * - `"grepper"`: `AGY_FAST_GREPPER_PATH` -> `grepper` on PATH
 * - `"rg"`: `AGY_FAST_RG_PATH` -> `rg` on PATH -> IDE-bundled `rg`
 * - `"auto"` (default): `AGY_FAST_GREPPER_PATH` -> `AGY_FAST_RG_PATH` -> `grepper` on PATH -> `rg` on PATH -> IDE-bundled `rg`
 */
export function resolveSearchBinary(
  env: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform,
  preference: SearchBinaryPreference = "auto",
): ResolvedSearchBinary | null {
  if (preference === "grepper") {
    const bin = resolveGrepperBinary(env, platform);
    return bin ? { engine: "grepper", bin } : null;
  }
  if (preference === "rg") {
    const bin = resolveRipgrepBinary(env, platform);
    return bin ? { engine: "rg", bin } : null;
  }
  if (env.AGY_FAST_GREPPER_PATH?.trim()) {
    const bin = resolveGrepperBinary(env, platform);
    return bin ? { engine: "grepper", bin } : null;
  }
  if (env.AGY_FAST_RG_PATH?.trim()) {
    const bin = resolveRipgrepBinary(env, platform);
    return bin ? { engine: "rg", bin } : null;
  }
  const grepperBin = resolveGrepperBinary(env, platform);
  if (grepperBin) {
    return { engine: "grepper", bin: grepperBin };
  }
  const rgBin = resolveRipgrepBinary(env, platform);
  if (rgBin) {
    return { engine: "rg", bin: rgBin };
  }
  return null;
}

export function resetSearchBinaryCache(): void {
  cachedGrepperBinaryKey = null;
  cachedGrepperBinaryValue = null;
  cachedRgBinaryKey = null;
  cachedRgBinaryValue = null;
  resetEnrichedPathCache();
}

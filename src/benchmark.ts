import { promises as fs } from "node:fs";
import path from "node:path";
import {
  analyzePaths,
  analyzePathsByUsage,
  formatCompareMarkdown,
  formatMetricsMarkdown,
  formatUsageSplitMarkdown,
  type AnalyzeOptions,
  type SkippedTranscriptFile,
} from "./benchmark-core.js";
import {
  MAX_DAYS_VALUE,
  discoverLocalBrainDirs,
  formatAnalyzeZeroSessionHint,
  formatSkippedFilesWarning,
  formatSurfacesZeroSessionHint,
  hasUnsafeControlChars,
  parsePositiveInt,
  parseTimeFilter,
  resolveSurfaceBrainDirs,
} from "./utils/benchmark-cli-helpers.js";

function warnSkippedFiles(skippedFiles: SkippedTranscriptFile[]): void {
  const warning = formatSkippedFilesWarning(skippedFiles);
  if (warning) {
    process.stderr.write(warning);
  }
}

async function assertPathsExist(paths: string[]): Promise<boolean> {
  for (const p of paths) {
    try {
      await fs.stat(path.resolve(p));
    } catch (err) {
      const code =
        err && typeof err === "object" && "code" in err && typeof err.code === "string"
          ? err.code
          : "";
      if (code === "EACCES" || code === "EPERM") {
        process.stderr.write(
          `Error: permission denied (${code}) accessing path: ${p} — check agent/OS sandbox read access to the brain directory or run outside sandbox\n`,
        );
      } else {
        process.stderr.write(`Error: path does not exist: ${p}\n`);
      }
      return false;
    }
  }
  return true;
}

function warnInvalidEnvDirs(env: NodeJS.ProcessEnv = process.env): void {
  const envVars = ["GEMINI_HOME", "ANTIGRAVITY_APP_DATA_DIR"] as const;
  for (const name of envVars) {
    const val = env[name];
    if (typeof val === "string" && hasUnsafeControlChars(val)) {
      process.stderr.write(
        `Warning: ignoring ${name} because it contains invalid control characters\n`,
      );
    }
  }
}

function parseTimeOption(
  flagName: "--since" | "--until",
  raw: string | undefined,
  fromEquals: boolean,
  endOfDayIfDateOnly: boolean,
  nowMs: number,
): number | null {
  if (raw === undefined || (!fromEquals && raw.startsWith("--"))) {
    process.stderr.write(
      `Error: ${flagName} requires a value (ISO-8601 date/timestamp or relative window like 7d, 24h, today, yesterday)\n`,
    );
    return null;
  }
  const parsed = parseTimeFilter(raw, { endOfDayIfDateOnly, nowMs });
  if (parsed === null) {
    process.stderr.write(
      `Error: ${flagName} must be a valid ISO-8601 date/timestamp or relative window (e.g. 2026-11-19, 7d, 24h, 30m, 2w, today, yesterday, now)\n`,
    );
    return null;
  }
  return parsed;
}

interface SharedWindowState {
  recent?: number;
  sinceMs?: number;
  untilMs?: number;
  days?: number;
  hasSince: boolean;
  hasDays: boolean;
}

interface ResolvedWindowOptions {
  recent?: number;
  sinceMs?: number;
  untilMs?: number;
}

type ConsumeWindowFlagResult =
  | { kind: "unmatched" }
  | { kind: "consumed"; nextIndex: number }
  | { kind: "error" };

function createSharedWindowState(): SharedWindowState {
  return { hasSince: false, hasDays: false };
}

function tryConsumeSharedWindowFlag(
  args: string[],
  index: number,
  state: SharedWindowState,
  nowMs: number,
): ConsumeWindowFlagResult {
  const a = args[index]!;
  if (a === "--recent" || a.startsWith("--recent=")) {
    const fromEquals = a.startsWith("--recent=");
    const nextIndex = fromEquals ? index : index + 1;
    const raw = fromEquals ? a.slice("--recent=".length) : args[nextIndex];
    const parsed = raw !== undefined ? parsePositiveInt(raw) : null;
    if (parsed === null) {
      process.stderr.write("Error: --recent must be a positive integer\n");
      return { kind: "error" };
    }
    state.recent = parsed;
    return { kind: "consumed", nextIndex };
  }
  if (a === "--since" || a.startsWith("--since=")) {
    const fromEquals = a.startsWith("--since=");
    const nextIndex = fromEquals ? index : index + 1;
    const raw = fromEquals ? a.slice("--since=".length) : args[nextIndex];
    const parsed = parseTimeOption("--since", raw, fromEquals, false, nowMs);
    if (parsed === null) return { kind: "error" };
    state.sinceMs = parsed;
    state.hasSince = true;
    return { kind: "consumed", nextIndex };
  }
  if (a === "--until" || a.startsWith("--until=")) {
    const fromEquals = a.startsWith("--until=");
    const nextIndex = fromEquals ? index : index + 1;
    const raw = fromEquals ? a.slice("--until=".length) : args[nextIndex];
    const parsed = parseTimeOption("--until", raw, fromEquals, true, nowMs);
    if (parsed === null) return { kind: "error" };
    state.untilMs = parsed;
    return { kind: "consumed", nextIndex };
  }
  if (a === "--days" || a.startsWith("--days=")) {
    const fromEquals = a.startsWith("--days=");
    const nextIndex = fromEquals ? index : index + 1;
    const raw = fromEquals ? a.slice("--days=".length) : args[nextIndex];
    const parsed =
      raw !== undefined ? parsePositiveInt(raw, MAX_DAYS_VALUE) : null;
    if (parsed === null) {
      process.stderr.write(
        `Error: --days must be a positive integer between 1 and ${MAX_DAYS_VALUE}\n`,
      );
      return { kind: "error" };
    }
    state.days = parsed;
    state.hasDays = true;
    return { kind: "consumed", nextIndex };
  }
  return { kind: "unmatched" };
}

function finalizeTimeWindow(
  state: SharedWindowState,
  nowMs: number,
): ResolvedWindowOptions | null {
  if (state.hasDays && state.hasSince) {
    process.stderr.write("Error: --days cannot be combined with --since\n");
    return null;
  }
  const sinceMs =
    state.days !== undefined ? nowMs - state.days * 86_400_000 : state.sinceMs;
  const { recent, untilMs } = state;
  if (sinceMs !== undefined && untilMs !== undefined && sinceMs > untilMs) {
    process.stderr.write(
      state.hasDays
        ? "Error: --days window starts after --until\n"
        : "Error: --since must be earlier than or equal to --until\n",
    );
    return null;
  }
  const resolved: ResolvedWindowOptions = {};
  if (recent !== undefined) resolved.recent = recent;
  if (sinceMs !== undefined) resolved.sinceMs = sinceMs;
  if (untilMs !== undefined) resolved.untilMs = untilMs;
  return resolved;
}

function printUsage(): void {
  process.stdout.write(
    [
      "Usage:",
      "  node dist/benchmark.mjs analyze <path...> [--recent <N>] [--since <TIME>] [--until <TIME>] [--days <N>] [--split-usage] [--json]",
      "  node dist/benchmark.mjs analyze --local [--recent <N>] [--since <TIME>] [--until <TIME>] [--days <N>] [--split-usage] [--json]",
      "  node dist/benchmark.mjs compare --before <path> --after <path> [--recent <N>] [--since <TIME>] [--until <TIME>] [--days <N>] [--json]",
      "  node dist/benchmark.mjs compare --surfaces [--recent <N>] [--since <TIME>] [--until <TIME>] [--days <N>] [--json]",
      "",
      "Options:",
      "  --local         Scan local Antigravity brain dirs (Desktop 2.0, CLI, IDE, and ACP)",
      "  --surfaces      Compare local Desktop 2.0 (~/.gemini/antigravity/brain) vs. CLI (~/.gemini/antigravity-cli/brain)",
      "  --recent <N>    Analyze only the N most recently modified transcripts",
      "  --since <TIME>  Include only steps at or after an ISO-8601 date/timestamp or relative time",
      "                  (e.g. 2026-11-19T12:51:00+08:00, 2026-11-19, 7d, 24h, 30m, 2w, today, yesterday, now)",
      "  --until <TIME>  Include only steps at or before an ISO-8601 date/timestamp or relative time",
      "  --days <N>      Shorthand for --since <N>d (positive integer 1..3650; cannot combine with --since)",
      "  --split-usage   Split metrics into sessions with vs. without agy-fast tool calls",
      "  --json          Output raw JSON metrics",
    ].join("\n") + "\n",
  );
}

async function main(argv: string[]): Promise<void> {
  const args = argv.slice(2);
  if (args.length === 0 || args.includes("-h") || args.includes("--help")) {
    printUsage();
    return;
  }

  const cmd = args[0];
  const nowMs = Date.now();

  if (cmd === "analyze") {
    const explicitTargets: string[] = [];
    let useLocal = false;
    let splitUsage = false;
    let asJson = false;
    let afterDoubleDash = false;
    const windowState = createSharedWindowState();
    for (let i = 1; i < args.length; i++) {
      const a = args[i]!;
      if (!afterDoubleDash && a === "--") {
        afterDoubleDash = true;
        continue;
      }
      if (!afterDoubleDash && a === "--json") {
        asJson = true;
        continue;
      }
      if (!afterDoubleDash && a === "--split-usage") {
        splitUsage = true;
        continue;
      }
      if (!afterDoubleDash && a === "--local") {
        useLocal = true;
        continue;
      }
      if (!afterDoubleDash) {
        const winRes = tryConsumeSharedWindowFlag(args, i, windowState, nowMs);
        if (winRes.kind === "error") {
          process.exitCode = 1;
          return;
        }
        if (winRes.kind === "consumed") {
          i = winRes.nextIndex;
          continue;
        }
      }
      if (!afterDoubleDash && a.startsWith("-")) {
        process.stderr.write(`Error: unknown option: ${a}\n`);
        process.exitCode = 1;
        return;
      }
      explicitTargets.push(a);
    }
    const windowOpts = finalizeTimeWindow(windowState, nowMs);
    if (windowOpts === null) {
      process.exitCode = 1;
      return;
    }
    if (!useLocal && explicitTargets.length === 0) {
      printUsage();
      process.exitCode = 1;
      return;
    }
    if (explicitTargets.length > 0 && !(await assertPathsExist(explicitTargets))) {
      process.exitCode = 1;
      return;
    }
    const targets: string[] = [];
    if (useLocal) {
      warnInvalidEnvDirs();
      targets.push(...(await discoverLocalBrainDirs()));
    }
    targets.push(...explicitTargets);
    if (targets.length === 0) {
      printUsage();
      process.exitCode = 1;
      return;
    }
    const skippedFiles: SkippedTranscriptFile[] = [];
    const opts: AnalyzeOptions = { ...windowOpts, skippedFiles };
    const hasTimeFilter =
      windowOpts.sinceMs !== undefined || windowOpts.untilMs !== undefined;
    const isLocalOnly = useLocal && explicitTargets.length === 0;

    if (splitUsage) {
      const split = await analyzePathsByUsage(targets, opts);
      warnSkippedFiles(skippedFiles);
      if (split.overall.sessions === 0) {
        process.stderr.write(
          formatAnalyzeZeroSessionHint({
            targets,
            isLocal: isLocalOnly,
            hasTimeFilter,
          }),
        );
      }
      process.stdout.write(
        asJson
          ? `${JSON.stringify(split, null, 2)}\n`
          : `${formatUsageSplitMarkdown(split)}\n`,
      );
      return;
    }

    const metrics = await analyzePaths(targets, opts);
    warnSkippedFiles(skippedFiles);
    if (metrics.sessions === 0) {
      process.stderr.write(
        formatAnalyzeZeroSessionHint({
          targets,
          isLocal: isLocalOnly,
          hasTimeFilter,
        }),
      );
    }
    process.stdout.write(
      asJson
        ? `${JSON.stringify(metrics, null, 2)}\n`
        : `${formatMetricsMarkdown(metrics)}\n`,
    );
    return;
  }

  if (cmd === "compare") {
    let beforePath = "";
    let afterPath = "";
    let compareSurfaces = false;
    let asJson = false;
    const windowState = createSharedWindowState();
    for (let i = 1; i < args.length; i++) {
      const a = args[i]!;
      if (a === "--json") {
        asJson = true;
      } else if (a === "--surfaces") {
        compareSurfaces = true;
      } else if (a === "--before" || a.startsWith("--before=")) {
        const val = a === "--before" ? args[++i] : a.slice("--before=".length);
        if (!val || (a === "--before" && val.startsWith("-"))) {
          process.stderr.write("Error: --before requires a path\n");
          process.exitCode = 1;
          return;
        }
        beforePath = val;
      } else if (a === "--after" || a.startsWith("--after=")) {
        const val = a === "--after" ? args[++i] : a.slice("--after=".length);
        if (!val || (a === "--after" && val.startsWith("-"))) {
          process.stderr.write("Error: --after requires a path\n");
          process.exitCode = 1;
          return;
        }
        afterPath = val;
      } else {
        const winRes = tryConsumeSharedWindowFlag(args, i, windowState, nowMs);
        if (winRes.kind === "error") {
          process.exitCode = 1;
          return;
        }
        if (winRes.kind === "consumed") {
          i = winRes.nextIndex;
          continue;
        }
        process.stderr.write(`Error: unknown option: ${a}\n`);
        process.exitCode = 1;
        return;
      }
    }
    const windowOpts = finalizeTimeWindow(windowState, nowMs);
    if (windowOpts === null) {
      process.exitCode = 1;
      return;
    }
    if (compareSurfaces) {
      if (beforePath || afterPath) {
        process.stderr.write("Error: --surfaces cannot be combined with --before/--after\n");
        process.exitCode = 1;
        return;
      }
      let surfaceDirs;
      try {
        surfaceDirs = resolveSurfaceBrainDirs();
      } catch (err) {
        process.stderr.write(
          `Error: ${err instanceof Error ? err.message : String(err)}\n`,
        );
        process.exitCode = 1;
        return;
      }
      const { desktopBrain, cliBrain, fromGeminiHome } = surfaceDirs;
      const desktopSkipped: SkippedTranscriptFile[] = [];
      const cliSkipped: SkippedTranscriptFile[] = [];
      const baseOpts: AnalyzeOptions = { ...windowOpts };
      const [desktop, cli] = await Promise.all([
        analyzePaths([desktopBrain], { ...baseOpts, skippedFiles: desktopSkipped }),
        analyzePaths([cliBrain], { ...baseOpts, skippedFiles: cliSkipped }),
      ]);
      warnSkippedFiles([...desktopSkipped, ...cliSkipped]);
      const zeroHint = formatSurfacesZeroSessionHint({
        desktopBrain,
        cliBrain,
        desktopSessions: desktop.sessions,
        cliSessions: cli.sessions,
        hasTimeFilter:
          windowOpts.sinceMs !== undefined || windowOpts.untilMs !== undefined,
        fromGeminiHome,
      });
      if (zeroHint) {
        process.stderr.write(zeroHint);
      }
      process.stdout.write(
        asJson
          ? `${JSON.stringify({ desktop, cli }, null, 2)}\n`
          : `${formatCompareMarkdown(desktop, cli, {
              title: "# Antigravity Surface Comparison (Desktop 2.0 vs CLI)",
              before: "Desktop 2.0",
              after: "CLI",
            })}\n`,
      );
      return;
    }
    if (!beforePath || !afterPath) {
      printUsage();
      process.exitCode = 1;
      return;
    }
    if (!(await assertPathsExist([beforePath, afterPath]))) {
      process.exitCode = 1;
      return;
    }
    const beforeSkipped: SkippedTranscriptFile[] = [];
    const afterSkipped: SkippedTranscriptFile[] = [];
    const baseOpts: AnalyzeOptions = { ...windowOpts };
    const [before, after] = await Promise.all([
      analyzePaths([beforePath], { ...baseOpts, skippedFiles: beforeSkipped }),
      analyzePaths([afterPath], { ...baseOpts, skippedFiles: afterSkipped }),
    ]);
    warnSkippedFiles([...beforeSkipped, ...afterSkipped]);
    process.stdout.write(
      asJson
        ? `${JSON.stringify({ before, after }, null, 2)}\n`
        : `${formatCompareMarkdown(before, after)}\n`,
    );
    return;
  }

  printUsage();
  process.exitCode = 1;
}

void main(process.argv);

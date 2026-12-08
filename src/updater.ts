import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  clearSkippedVersion,
  parseUpdateChannel,
  runPluginUpdate,
  skipUpdateVersion,
  validateRepoUrl,
  type UpdateChannel,
} from "./utils/updater-core.js";

const CONTROL_CHAR_RE = /[\0\r\n]/;

function matchFlag(arg: string, flag: string): boolean {
  return arg === flag || arg.startsWith(`${flag}=`);
}

function consumeFlagValue(
  args: string[],
  idx: number,
  flag: string,
): { value: string; nextIdx: number } {
  const arg = args[idx]!;
  const isEquals = arg.startsWith(`${flag}=`);
  const value = isEquals ? arg.slice(flag.length + 1) : args[idx + 1];
  const nextIdx = isEquals ? idx : idx + 1;
  if (value === undefined || !value.trim() || (!isEquals && value.startsWith("-"))) {
    throw new Error(`Missing value after ${flag}`);
  }
  if (CONTROL_CHAR_RE.test(value)) {
    throw new Error(`Invalid control character in value for ${flag}`);
  }
  return { value, nextIdx };
}

function printUpdaterHelp(): void {
  process.stdout.write(
    [
      "Usage: node dist/updater.mjs [options]",
      "",
      "Options:",
      "  --check                    Check for available updates without installing",
      "  --force                    Bypass check interval / skipped version checks",
      "  --background               Run silently in background mode",
      "  --json                     Emit structured JSON result on stdout",
      "  --plugin-dir <dir>         Target installed plugin directory",
      "  --channel <release|main>   Override update channel for this run",
      "  --repo <url>               Override git repository URL for this run",
      "  --skip-version <semver>    Skip notifications for a specific release version",
      "  --clear-skip               Clear skipped version preference",
      "  -h, --help                 Show this help message",
      "",
    ].join("\n"),
  );
}

function parseCliArgs(argv: string[]): {
  pluginDir: string;
  background: boolean;
  checkOnly: boolean;
  force: boolean;
  json: boolean;
  help: boolean;
  skipVersion?: string;
  clearSkip: boolean;
  channel?: UpdateChannel;
  repoUrl?: string;
} {
  const args = argv.slice(2);
  const defaultPluginDir = path.resolve(
    path.dirname(fileURLToPath(import.meta.url)),
    "..",
  );
  let pluginDir = defaultPluginDir;
  let background = false;
  let checkOnly = false;
  let force = false;
  let json = false;
  let help = false;
  let skipVersion: string | undefined;
  let clearSkip = false;
  let channel: UpdateChannel | undefined;
  let repoUrl: string | undefined;

  for (let i = 0; i < args.length; i++) {
    const a = args[i]!;
    if (a === "--help" || a === "-h") {
      help = true;
    } else if (a === "--background") {
      background = true;
    } else if (a === "--check") {
      checkOnly = true;
    } else if (a === "--force") {
      force = true;
    } else if (a === "--json") {
      json = true;
    } else if (a === "--clear-skip") {
      clearSkip = true;
    } else if (matchFlag(a, "--skip-version")) {
      const { value, nextIdx } = consumeFlagValue(args, i, "--skip-version");
      const trimmed = value.trim();
      if (trimmed.startsWith("-")) {
        throw new Error("Missing value after --skip-version");
      }
      skipVersion = trimmed;
      i = nextIdx;
    } else if (matchFlag(a, "--plugin-dir")) {
      const { value, nextIdx } = consumeFlagValue(args, i, "--plugin-dir");
      pluginDir = path.resolve(value);
      i = nextIdx;
    } else if (matchFlag(a, "--channel")) {
      const { value, nextIdx } = consumeFlagValue(args, i, "--channel");
      const parsed = parseUpdateChannel(value);
      if (!parsed) throw new Error(`Invalid --channel value (expected 'release' or 'main')`);
      channel = parsed;
      i = nextIdx;
    } else if (matchFlag(a, "--repo")) {
      const { value, nextIdx } = consumeFlagValue(args, i, "--repo");
      repoUrl = validateRepoUrl(value);
      i = nextIdx;
    } else {
      throw new Error(`Unknown updater option: ${a}`);
    }
  }

  return {
    pluginDir,
    background,
    checkOnly,
    force,
    json,
    help,
    skipVersion,
    clearSkip,
    channel,
    repoUrl,
  };
}

async function main(): Promise<void> {
  const opts = parseCliArgs(process.argv);

  if (opts.help) {
    printUpdaterHelp();
    return;
  }

  if (opts.clearSkip) {
    await clearSkippedVersion(process.env, opts.pluginDir);
    const res = {
      status: "cleared-skip",
      message: "Cleared skipped agy-fast version preference.",
    };
    process.stdout.write(
      opts.json ? `${JSON.stringify(res, null, 2)}\n` : `${res.message}\n`,
    );
    return;
  }

  if (opts.skipVersion) {
    const { version } = await skipUpdateVersion(
      opts.skipVersion,
      process.env,
      opts.pluginDir,
    );
    const res = {
      status: "skipped-version",
      skippedVersion: version,
      message: `Skipped agy-fast v${version}. You will be notified again when a newer release is published.`,
    };
    process.stdout.write(
      opts.json ? `${JSON.stringify(res, null, 2)}\n` : `${res.message}\n`,
    );
    return;
  }

  const result = await runPluginUpdate({
    pluginDir: opts.pluginDir,
    background: opts.background,
    checkOnly: opts.checkOnly,
    force: opts.force,
    channel: opts.channel,
    repoUrl: opts.repoUrl,
  });

  if (opts.background) {
    return;
  }

  if (opts.json) {
    process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
  } else {
    process.stdout.write(`${result.message}\n`);
  }

  if (result.status === "error") {
    process.exitCode = 1;
  }
}

main().catch((err) => {
  if (!process.argv.includes("--background")) {
    const errMsg = err instanceof Error ? err.message : String(err);
    if (process.argv.includes("--json")) {
      process.stdout.write(
        `${JSON.stringify({ status: "error", message: errMsg, error: errMsg }, null, 2)}\n`,
      );
    } else {
      process.stderr.write(`Error: ${errMsg}\n`);
    }
    process.exitCode = 1;
  }
});

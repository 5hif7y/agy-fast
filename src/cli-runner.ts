import { promises as fs } from "node:fs";
import { runApplyEdits, type ApplyEditsInput } from "./tools/apply-edits.js";
import {
  runBatchSearch,
  type BatchSearchInput,
  type SearchQuery,
} from "./tools/batch-search.js";
import {
  runQuickOutline,
  runReadSlices,
  type QuickOutlineInput,
  type ReadSlicesInput,
} from "./tools/read-slices.js";
import { runChecks, type RunChecksInput } from "./tools/run-checks.js";
import { detectUtf16Bom, resolvePath } from "./utils/fs-utils.js";

export type CliCanonicalTool =
  | "batch_search"
  | "quick_outline"
  | "read_slices"
  | "apply_edits"
  | "run_checks";

export interface CliIo {
  stdin?: NodeJS.ReadableStream & { isTTY?: boolean };
  stdout?: NodeJS.WritableStream;
  stderr?: NodeJS.WritableStream;
  cwd?: string;
}

const MAX_CLI_STDIN_BYTES = 2 * 1024 * 1024;
const IMPLICIT_STDIN_FIRST_BYTE_TIMEOUT_MS = 500;

const TOOL_ALIASES: Record<string, CliCanonicalTool> = {
  search: "batch_search",
  batch_search: "batch_search",
  outline: "quick_outline",
  quick_outline: "quick_outline",
  slice: "read_slices",
  slices: "read_slices",
  read_slices: "read_slices",
  edit: "apply_edits",
  apply_edits: "apply_edits",
  check: "run_checks",
  checks: "run_checks",
  run_checks: "run_checks",
};

const UNKNOWN_COMMAND_HINTS: Record<string, string> = {
  grep: "Use 'search' instead (e.g. --cli search --regex \"<pattern>\" --path <dir>).",
  grepper: "Use 'search' instead (e.g. --cli search --regex \"<pattern>\" --path <dir>).",
  rg: "Use 'search' instead (e.g. --cli search --regex \"<pattern>\" --path <dir>).",
  ripgrep: "Use 'search' instead (e.g. --cli search --regex \"<pattern>\" --path <dir>).",
  find: "Use 'search' instead (e.g. --cli search --glob \"*.ts\" --path <dir>).",
};

export function resolveCliToolAlias(name: string | undefined): CliCanonicalTool | null {
  if (!name) return null;
  return TOOL_ALIASES[name.trim().toLowerCase()] ?? null;
}

export function formatCliUsage(): string {
  return [
    "agy-fast direct CLI mode (for Swarm workers, scripts, and non-MCP environments)",
    "",
    "Usage:",
    "  node <plugin>/dist/mcp-server.mjs --cli <command> [options] [args...]",
    "",
    "Commands (aliases):",
    "  outline | quick_outline <file...> [--skeleton] [--mode outline|skeleton] [--cwd <dir>] [--max-chars <N>]",
    "  slice   | read_slices   <path:start-end | path::sym1,sym2...> [--outline <file>] [--symbol <path::sym>] [--cwd <dir>] (positional path:s-e, not --lineRanges)",
    "  search  | batch_search  [--text <p>] [--regex <p>] [--symbol <id>] [--related <file>] [--glob <p>] [--fuzzy <p>] [--git <cmd>]",
    "                          [--pattern|--query <p>] [--type text|regex|symbol|related|glob|fuzzy|git]",
    "                          [--path|--paths <dir>] [--file-type <t>] [--glob-filter <g>] [--enclosing]",
    "                          [--output-mode content|files_with_matches|count] [--sort-by path|mtime]",
    "                          [--context <0..20>] [--max-results <N>] [-i|--ignore-case] [--multiline]",
    "                          (modifiers before a query scope only to that query; trailing modifiers apply to all; one --path per query scope)",
    "  check   | run_checks    <cmd...> [--compact|--full] [--output-mode compact|full] [--fail-fast] [--concurrency <N>] [--timeout <sec>] (defaults to --compact)",
    "  edit    | apply_edits   [--best-effort] [--dry-run] [--diff] [--verify <cmd>]",
    "                          [--verify-timeout <sec>] [--max-verify-chars <N>]",
    "                          --path <file> --old <target> --new <replacement> [--replace-all] [--start-line <N>] [--end-line <N>]",
    "                          | --from-file <edits.json> | --json '<json>' | --json-b64 <base64> | --stdin",
    "                          (e.g. --cli edit --path src/a.ts --old 'v1' --new 'v2')",
    "",
    "JSON input (works for every command using the exact MCP tool schema):",
    "  --json '<json>'         Pass tool arguments JSON object (or shorthand array) inline",
    "  --json-b64 <base64>     Pass Base64-encoded UTF-8 JSON payload inline (safe for Windows/PowerShell quoting)",
    "  --file|--from-file <p>  Read tool arguments JSON from a UTF-8 file",
    "  --stdin                 Read tool arguments JSON from stdin (or pipe/heredoc with no positional args)",
    "  --cwd <dir>             Override working directory (defaults to shell CWD)",
    "  --max-chars <N>         Override output character cap (hard UTF-8 ceiling <= 8800 bytes)",
  ].join("\n");
}

function parseIntFlag(flag: string, raw: string | undefined): number {
  if (raw === undefined || !/^-?\d+$/.test(raw.trim())) {
    throw new Error(`Expected integer value after ${flag}`);
  }
  const n = Number.parseInt(raw.trim(), 10);
  if (!Number.isFinite(n)) {
    throw new Error(`Invalid integer value after ${flag}: ${raw}`);
  }
  return n;
}

async function readStdinText(
  stream: NodeJS.ReadableStream & { isTTY?: boolean },
  explicitStdin: boolean,
): Promise<string> {
  if (!explicitStdin && stream.isTTY) {
    return "";
  }
  return new Promise<string>((resolve, reject) => {
    const chunks: Buffer[] = [];
    let totalBytes = 0;
    let settled = false;
    let firstByteTimer: ReturnType<typeof setTimeout> | undefined;

    const cleanup = () => {
      if (firstByteTimer !== undefined) {
        clearTimeout(firstByteTimer);
        firstByteTimer = undefined;
      }
      stream.removeListener("data", onData);
      stream.removeListener("end", onEnd);
      stream.removeListener("error", onError);
    };

    const finish = (text: string) => {
      if (settled) return;
      settled = true;
      cleanup();
      resolve(text);
    };

    const fail = (err: Error) => {
      if (settled) return;
      settled = true;
      cleanup();
      if (typeof (stream as { pause?: () => void }).pause === "function") {
        (stream as { pause: () => void }).pause();
      }
      const maybeUnref = (stream as unknown as { unref?: () => void }).unref;
      if (typeof maybeUnref === "function") {
        maybeUnref.call(stream);
      }
      reject(err);
    };

    const onData = (chunk: Buffer | string) => {
      if (firstByteTimer !== undefined) {
        clearTimeout(firstByteTimer);
        firstByteTimer = undefined;
      }
      const buf = typeof chunk === "string" ? Buffer.from(chunk, "utf8") : chunk;
      totalBytes += buf.length;
      if (totalBytes > MAX_CLI_STDIN_BYTES) {
        fail(new Error(`stdin payload exceeds ${MAX_CLI_STDIN_BYTES} bytes limit`));
        return;
      }
      chunks.push(buf);
    };

    const onEnd = () => {
      finish(Buffer.concat(chunks).toString("utf8"));
    };

    const onError = (err: Error) => {
      fail(err);
    };

    if (!explicitStdin) {
      // Keep the 500ms grace timer ref'd so non-handle streams (e.g. PassThrough) stay alive
      // until the timeout fires, then pause + unref any underlying OS stdin pipe.
      firstByteTimer = setTimeout(() => {
        if (totalBytes === 0) {
          if (typeof (stream as { pause?: () => void }).pause === "function") {
            (stream as { pause: () => void }).pause();
          }
          const maybeUnref = (stream as unknown as { unref?: () => void }).unref;
          if (typeof maybeUnref === "function") {
            maybeUnref.call(stream);
          }
          finish("");
        }
      }, IMPLICIT_STDIN_FIRST_BYTE_TIMEOUT_MS);
    }

    stream.on("data", onData);
    stream.on("end", onEnd);
    stream.on("error", onError);
    if (typeof (stream as { resume?: () => void }).resume === "function") {
      (stream as { resume: () => void }).resume();
    }
  });
}

function parseJsonPayload(
  rawText: string,
  tool: CliCanonicalTool,
): Record<string, unknown> {
  let parsed: unknown;
  try {
    parsed = JSON.parse(rawText);
  } catch (err) {
    throw new Error(
      `Invalid JSON input for '${tool}': ${err instanceof Error ? err.message : String(err)}`,
    );
  }
  if (Array.isArray(parsed)) {
    if (tool === "batch_search") return { queries: parsed };
    if (tool === "apply_edits") return { edits: parsed };
    if (tool === "quick_outline") return { paths: parsed };
    if (tool === "read_slices") {
      if (parsed.every((item) => typeof item === "string")) {
        return { lineRanges: parsed };
      }
      return { slices: parsed };
    }
    if (tool === "run_checks") {
      return {
        commands: parsed.map((item) =>
          typeof item === "string" ? { command: item } : item,
        ),
      };
    }
  }
  if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
    return { ...(parsed as Record<string, unknown>) };
  }
  throw new Error(`JSON input for '${tool}' must be an object (or shorthand array).`);
}

function decodeJsonBase64Payload(
  raw: string,
  tool: CliCanonicalTool,
): Record<string, unknown> {
  const cleaned = raw.replace(/\s+/g, "");
  if (!cleaned) {
    throw new Error("'--json-b64' payload cannot be empty.");
  }
  if (
    cleaned.length % 4 === 1 ||
    !/^[A-Za-z0-9+/_-]+={0,2}$/.test(cleaned) ||
    (cleaned.includes("=") && cleaned.length % 4 !== 0)
  ) {
    throw new Error("Invalid base64 payload in '--json-b64'.");
  }
  const padCount = cleaned.endsWith("==") ? 2 : cleaned.endsWith("=") ? 1 : 0;
  const normalized = cleaned.replace(/-/g, "+").replace(/_/g, "/");
  const padded =
    normalized.length % 4 === 0
      ? normalized
      : normalized + "=".repeat(4 - (normalized.length % 4));
  const expectedDecodedBytes = Math.floor((padded.length * 3) / 4) - padCount;
  if (expectedDecodedBytes > MAX_CLI_STDIN_BYTES) {
    throw new Error(`--json-b64 payload exceeds ${MAX_CLI_STDIN_BYTES} bytes limit`);
  }
  const buf = Buffer.from(padded, "base64");
  if (buf.length > MAX_CLI_STDIN_BYTES) {
    throw new Error(`--json-b64 payload exceeds ${MAX_CLI_STDIN_BYTES} bytes limit`);
  }
  const utf16 = detectUtf16Bom(buf);
  if (utf16) {
    throw new Error(
      `--json-b64 payload is encoded as ${utf16}; encode UTF-8 JSON instead.`,
    );
  }
  let decodedText: string;
  try {
    decodedText = new TextDecoder("utf-8", { fatal: true }).decode(buf);
  } catch {
    throw new Error("Invalid UTF-8 bytes inside '--json-b64' payload.");
  }
  const trimmed = decodedText.replace(/^\uFEFF/, "").trim();
  if (!trimmed) {
    throw new Error("'--json-b64' payload is empty.");
  }
  return parseJsonPayload(trimmed, tool);
}

interface SearchQueryModifiers {
  path?: string;
  fileType?: string;
  glob?: string;
  outputMode?: "content" | "files_with_matches" | "count";
  sortBy?: "path" | "mtime";
  contextLines?: number;
  maxResults?: number;
  caseSensitive?: boolean;
  multiline?: boolean;
  enclosing?: boolean;
}

function applySearchModifiers(
  q: SearchQuery,
  mods: SearchQueryModifiers,
): SearchQuery {
  return {
    ...q,
    ...(mods.path !== undefined && q.path === undefined ? { path: mods.path } : {}),
    ...(mods.fileType !== undefined && q.fileType === undefined
      ? { fileType: mods.fileType }
      : {}),
    ...(mods.glob !== undefined && q.glob === undefined ? { glob: mods.glob } : {}),
    ...(mods.outputMode !== undefined && q.outputMode === undefined
      ? { outputMode: mods.outputMode }
      : {}),
    ...(mods.sortBy !== undefined && q.sortBy === undefined ? { sortBy: mods.sortBy } : {}),
    ...(mods.contextLines !== undefined && q.contextLines === undefined
      ? { contextLines: mods.contextLines }
      : {}),
    ...(mods.maxResults !== undefined && q.maxResults === undefined
      ? { maxResults: mods.maxResults }
      : {}),
    ...(mods.caseSensitive !== undefined && q.caseSensitive === undefined
      ? { caseSensitive: mods.caseSensitive }
      : {}),
    ...(mods.multiline !== undefined && q.multiline === undefined
      ? { multiline: mods.multiline }
      : {}),
    ...(mods.enclosing !== undefined && q.enclosing === undefined
      ? { enclosing: mods.enclosing }
      : {}),
  };
}

const SEARCH_QUERY_TYPES = new Set<SearchQuery["type"]>([
  "text",
  "regex",
  "glob",
  "fuzzy",
  "git",
  "symbol",
  "related",
]);

const BATCH_SEARCH_VALUE_LONG_FLAGS = new Set([
  "--cwd",
  "--max-chars",
  "--json",
  "--json-b64",
  "--file",
  "--from-file",
  "--text",
  "--regex",
  "--symbol",
  "--related",
  "--glob",
  "--fuzzy",
  "--git",
  "--pattern",
  "--query",
  "--type",
  "--path",
  "--paths",
  "--file-type",
  "--glob-filter",
  "--output-mode",
  "--sort-by",
  "--context",
  "--max-results",
]);

const VALUE_LONG_FLAGS = new Set([
  ...BATCH_SEARCH_VALUE_LONG_FLAGS,
  "--outline",
  "--mode",
  "--concurrency",
  "--timeout",
  "--verify",
  "--verify-timeout",
  "--max-verify-chars",
  "--old",
  "--new",
  "--start-line",
  "--end-line",
]);

const BATCH_SEARCH_SHORT_FLAGS = new Set([
  "-h",
  "-t",
  "-r",
  "-s",
  "-g",
  "-f",
  "-q",
  "-p",
  "-C",
  "-i",
]);
const BATCH_SEARCH_BOOL_LONG_FLAGS = new Set([
  "--help",
  "--ignore-case",
  "--multiline",
  "--enclosing",
  "--stdin",
]);

function isKnownBatchSearchFlagToken(token: string): boolean {
  if (token === "--") return true;
  if (BATCH_SEARCH_SHORT_FLAGS.has(token) || BATCH_SEARCH_BOOL_LONG_FLAGS.has(token)) {
    return true;
  }
  if (BATCH_SEARCH_VALUE_LONG_FLAGS.has(token)) return true;
  if (token.startsWith("--")) {
    const eqIdx = token.indexOf("=");
    if (eqIdx > 2 && BATCH_SEARCH_VALUE_LONG_FLAGS.has(token.slice(0, eqIdx))) {
      return true;
    }
  }
  return false;
}

const MISUSED_FLAG_HINTS: Partial<Record<CliCanonicalTool, Record<string, string>>> = {
  batch_search: {
    "--queries":
      "Pass queries via --text/--regex/--glob/--fuzzy/--git flags (or --symbol/--related) or UTF-8 JSON (--from-file / --json / --stdin).",
    "--grepper": "Use --regex <pattern> (or -r) for regex search, or --text <pattern> for literal search.",
    "--rg": "Use --regex <pattern> (or -r) for regex search, or --text <pattern> for literal search.",
    "-e": "Use --regex <pattern> (or -r) instead.",
    "--regexp": "Use --regex <pattern> (or -r) instead.",
    "-n": "Line numbers are always included in search output; omit -n/--line-number.",
    "--line-number": "Line numbers are always included in search output; omit -n/--line-number.",
    "-l": "Use --output-mode files_with_matches instead.",
    "--files-with-matches": "Use --output-mode files_with_matches instead.",
    "-c": "Use --output-mode count instead.",
    "--count": "Use --output-mode count instead.",
  },
  read_slices: {
    "--lineranges": "Pass ranges as positional args instead (e.g. --cli slice src/a.ts:1-60,90-120).",
    "--line-ranges": "Pass ranges as positional args instead (e.g. --cli slice src/a.ts:1-60,90-120).",
    "--slices": "Pass ranges as positional args instead (e.g. --cli slice src/a.ts:1-60,90-120).",
    "--range": "Pass ranges as positional args instead (e.g. --cli slice src/a.ts:1-60,90-120).",
    "--ranges": "Pass ranges as positional args instead (e.g. --cli slice src/a.ts:1-60,90-120).",
    "--outlines": "Use --outline <file> (repeatable) instead of --outlines.",
  },
  quick_outline: {
    "--paths": "Pass file paths as positional args instead (e.g. --cli outline src/a.ts src/b.ts).",
    "--path": "Pass file paths as positional args instead (e.g. --cli outline src/a.ts src/b.ts).",
    "-p": "Pass file paths as positional args instead (e.g. --cli outline src/a.ts src/b.ts).",
    "--files": "Pass file paths as positional args instead (e.g. --cli outline src/a.ts src/b.ts).",
  },
  apply_edits: {
    "--edits":
      "Pass edits via UTF-8 JSON using --from-file <edits.json>, --json '<json>', --json-b64 <base64>, or --stdin (or inline --path <file> --old <target> --new <replacement>).",
    "--hunks":
      "Pass edits via UTF-8 JSON using --from-file <edits.json>, --json '<json>', --json-b64 <base64>, or --stdin (or inline --path <file> --old <target> --new <replacement>).",
    "--target":
      "Use --old <target> --new <replacement> after --path <file> (or pass JSON via --from-file / --json / --json-b64 / --stdin).",
    "--replacement":
      "Use --new <replacement> after --old <target> (or pass JSON via --from-file / --json / --json-b64 / --stdin).",
  },
  run_checks: {
    "--commands": "Pass commands as positional args instead (e.g. --cli check --compact \"cmd1\" \"cmd2\").",
    "--cmd": "Pass commands as positional args instead (e.g. --cli check --compact \"cmd1\" \"cmd2\").",
    "--cmds": "Pass commands as positional args instead (e.g. --cli check --compact \"cmd1\" \"cmd2\").",
  },
};

function getMisusedFlagHint(tool: CliCanonicalTool, flag: string): string {
  const eqIdx = flag.startsWith("--") ? flag.indexOf("=") : -1;
  const normalized = (eqIdx > 2 ? flag.slice(0, eqIdx) : flag).toLowerCase();
  const hint = MISUSED_FLAG_HINTS[tool]?.[normalized];
  return hint ? ` ${hint}` : "";
}

const VALID_FLAGS_HINT: Record<CliCanonicalTool, string> = {
  batch_search:
    "--cwd --text -t --regex -r --symbol -s --related --glob -g --fuzzy -f --git --pattern --query -q --type --path --paths -p --file-type --glob-filter --output-mode --sort-by --context -C --max-results -i --ignore-case --multiline --enclosing --max-chars --json --json-b64 --file --from-file --stdin",
  quick_outline:
    "--cwd --skeleton --mode --max-chars --json --json-b64 --file --from-file --stdin",
  read_slices:
    "--cwd --outline -o --symbol -s --max-chars --json --json-b64 --file --from-file --stdin",
  apply_edits:
    "--cwd --path --old --new --replace-all --start-line --end-line --best-effort --dry-run --diff --verify --verify-timeout --max-verify-chars --max-chars --json --json-b64 --file --from-file --stdin",
  run_checks:
    "--cwd --compact --full --output-mode --fail-fast --concurrency --timeout --max-chars --json --json-b64 --file --from-file --stdin",
};

interface InlineEditHunkSpec {
  target: string;
  replacement: string;
  replaceAll?: boolean;
  startLine?: number;
  endLine?: number;
}

interface InlineEditFileSpec {
  path: string;
  hunks: InlineEditHunkSpec[];
}

interface ParsedCliOptions {
  showHelp: boolean;
  cwd?: string;
  maxChars?: number;
  jsonRaw?: string;
  jsonB64Raw?: string;
  inputFile?: string;
  explicitStdin: boolean;
  positionals: string[];
  // search flags
  searchQueries: SearchQuery[];
  implicitTypeQueryIndices: Set<number>;
  trailingSearchType?: SearchQuery["type"];
  trailingSearchMods: SearchQueryModifiers;
  // outline flags
  outlineMode?: "outline" | "skeleton";
  // slice flags
  outlineFiles: string[];
  symbolSpecs: string[];
  // check flags
  outputMode?: "compact" | "full";
  concurrency?: number;
  timeoutSec?: number;
  failFast?: boolean;
  // edit flags
  inlineEdits: InlineEditFileSpec[];
  bestEffort?: boolean;
  dryRun?: boolean;
  diff?: boolean;
  verify?: string;
  verifyTimeoutSec?: number;
  maxVerifyChars?: number;
}

function parseToolFlags(tool: CliCanonicalTool, rawArgs: string[]): ParsedCliOptions {
  const opts: ParsedCliOptions = {
    showHelp: false,
    explicitStdin: false,
    positionals: [],
    searchQueries: [],
    implicitTypeQueryIndices: new Set<number>(),
    trailingSearchMods: {},
    outlineFiles: [],
    symbolSpecs: [],
    inlineEdits: [],
  };
  let activeEditPath: string | undefined;
  let activeEditHunks: InlineEditHunkSpec[] = [];
  let pendingHunk: {
    target: string;
    replacement?: string;
    replaceAll?: boolean;
    startLine?: number;
    endLine?: number;
  } | null = null;
  const flushPendingHunk = () => {
    if (!pendingHunk) return;
    if (pendingHunk.replacement === undefined) {
      throw new Error("'--old' requires a matching '--new <replacement>'.");
    }
    activeEditHunks.push({
      target: pendingHunk.target,
      replacement: pendingHunk.replacement,
      ...(pendingHunk.replaceAll ? { replaceAll: true } : {}),
      ...(pendingHunk.startLine !== undefined ? { startLine: pendingHunk.startLine } : {}),
      ...(pendingHunk.endLine !== undefined ? { endLine: pendingHunk.endLine } : {}),
    });
    pendingHunk = null;
  };
  const flushActiveEditFile = () => {
    flushPendingHunk();
    if (activeEditPath === undefined) return;
    if (activeEditHunks.length === 0) {
      throw new Error(
        `'--path ${activeEditPath}' requires at least one '--old <target> --new <replacement>' hunk.`,
      );
    }
    const existing = opts.inlineEdits.find((e) => e.path === activeEditPath);
    if (existing) {
      existing.hunks.push(...activeEditHunks);
    } else {
      opts.inlineEdits.push({ path: activeEditPath, hunks: activeEditHunks });
    }
    activeEditPath = undefined;
    activeEditHunks = [];
  };
  let pendingMods: SearchQueryModifiers = {};
  let pendingType: SearchQuery["type"] | undefined;
  let pendingPathFlag: string | undefined;
  let dashDashMods: SearchQueryModifiers = {};
  let dashDashType: SearchQuery["type"] | undefined;
  let dashDashPathFlag: string | undefined;
  let dashDashConsumed = false;
  const pushScopedQuery = (base: SearchQuery, explicitType: boolean) => {
    const idx = opts.searchQueries.length;
    opts.searchQueries.push(applySearchModifiers(base, pendingMods));
    if (!explicitType) {
      opts.implicitTypeQueryIndices.add(idx);
    }
    pendingMods = {};
    pendingType = undefined;
    pendingPathFlag = undefined;
  };

  let afterDoubleDash = false;
  for (let i = 0; i < rawArgs.length; i++) {
    const rawArg = rawArgs[i]!;
    if (afterDoubleDash) {
      if (tool === "batch_search") {
        dashDashConsumed = true;
        const explicit = dashDashType !== undefined;
        const idx = opts.searchQueries.length;
        opts.searchQueries.push(
          applySearchModifiers({ type: dashDashType ?? "text", pattern: rawArg }, dashDashMods),
        );
        if (!explicit) {
          opts.implicitTypeQueryIndices.add(idx);
        }
      } else {
        opts.positionals.push(rawArg);
      }
      continue;
    }
    if (rawArg === "--") {
      afterDoubleDash = true;
      dashDashType = pendingType;
      dashDashMods = pendingMods;
      dashDashPathFlag = pendingPathFlag;
      pendingType = undefined;
      pendingMods = {};
      pendingPathFlag = undefined;
      continue;
    }

    let arg = rawArg;
    let inlineValue: string | undefined;
    if (rawArg.startsWith("--")) {
      const eqIdx = rawArg.indexOf("=");
      if (eqIdx > 2) {
        const candidateFlag = rawArg.slice(0, eqIdx);
        if (VALUE_LONG_FLAGS.has(candidateFlag)) {
          arg = candidateFlag;
          inlineValue = rawArg.slice(eqIdx + 1);
        }
      }
    }

    const consumeValue = (): string => {
      if (inlineValue !== undefined) {
        return inlineValue;
      }
      const next = rawArgs[i + 1];
      if (next === undefined) {
        throw new Error(`Missing value after ${arg}`);
      }
      i += 1;
      return next;
    };

    if (arg === "--help" || arg === "-h") {
      opts.showHelp = true;
      continue;
    }
    if (arg === "--cwd") {
      opts.cwd = consumeValue();
      continue;
    }
    if (arg === "--max-chars") {
      opts.maxChars = parseIntFlag(arg, consumeValue());
      continue;
    }
    if (arg === "--json") {
      if (opts.jsonRaw !== undefined) {
        throw new Error("Cannot pass '--json' more than once.");
      }
      opts.jsonRaw = consumeValue();
      continue;
    }
    if (arg === "--json-b64") {
      if (opts.jsonB64Raw !== undefined) {
        throw new Error("Cannot pass '--json-b64' more than once.");
      }
      opts.jsonB64Raw = consumeValue();
      continue;
    }
    if (arg === "--file" || arg === "--from-file") {
      if (opts.inputFile !== undefined) {
        throw new Error("Cannot pass '--file'/'--from-file' more than once.");
      }
      const val = consumeValue();
      if (!val.trim()) {
        throw new Error(`Missing file path after ${arg}`);
      }
      opts.inputFile = val;
      continue;
    }
    if (arg === "--stdin") {
      opts.explicitStdin = true;
      continue;
    }

    if (tool === "batch_search") {
      const consumeSearchPattern = (queryType: SearchQuery["type"]): string => {
        if (inlineValue === undefined) {
          const next = rawArgs[i + 1];
          const afterNext = rawArgs[i + 2];
          const isExplicitPatternFlag =
            next === "--pattern" || next === "--query" || next === "-q";
          const isInlinePatternFlag =
            next !== undefined &&
            (next.startsWith("--pattern=") || next.startsWith("--query="));
          if (
            isInlinePatternFlag ||
            (isExplicitPatternFlag &&
              afterNext !== undefined &&
              !isKnownBatchSearchFlagToken(afterNext))
          ) {
            const dashDashEscape =
              queryType === "text" ? `-- ${next}` : `--type ${queryType} -- ${next}`;
            throw new Error(
              `'${arg}' already takes the pattern directly (e.g. ${arg} "<pattern>"); do not combine it with '${next}'. Use '${arg} "<pattern>"' or '--type ${queryType} --pattern "<pattern>"'. (To search literally for '${next}', pass '--${queryType}=${next}' or '${dashDashEscape}'.)`,
            );
          }
        }
        return consumeValue();
      };

      if (arg === "--text" || arg === "-t") {
        pushScopedQuery({ type: "text", pattern: consumeSearchPattern("text") }, true);
        continue;
      }
      if (arg === "--regex" || arg === "-r") {
        pushScopedQuery({ type: "regex", pattern: consumeSearchPattern("regex") }, true);
        continue;
      }
      if (arg === "--symbol" || arg === "-s") {
        pushScopedQuery({ type: "symbol", pattern: consumeSearchPattern("symbol") }, true);
        continue;
      }
      if (arg === "--related") {
        pushScopedQuery({ type: "related", pattern: consumeSearchPattern("related") }, true);
        continue;
      }
      if (arg === "--glob" || arg === "-g") {
        pushScopedQuery({ type: "glob", pattern: consumeSearchPattern("glob") }, true);
        continue;
      }
      if (arg === "--fuzzy" || arg === "-f") {
        pushScopedQuery({ type: "fuzzy", pattern: consumeSearchPattern("fuzzy") }, true);
        continue;
      }
      if (arg === "--git") {
        pushScopedQuery({ type: "git", pattern: consumeSearchPattern("git") }, true);
        continue;
      }
      if (arg === "--type") {
        const rawType = consumeValue().trim().toLowerCase();
        if (!SEARCH_QUERY_TYPES.has(rawType as SearchQuery["type"])) {
          throw new Error(
            `Invalid --type: ${rawType} (expected text, regex, symbol, related, glob, fuzzy, or git)`,
          );
        }
        pendingType = rawType as SearchQuery["type"];
        continue;
      }
      if (arg === "--pattern" || arg === "--query" || arg === "-q") {
        const explicit = pendingType !== undefined;
        pushScopedQuery({ type: pendingType ?? "text", pattern: consumeValue() }, explicit);
        continue;
      }
      if (arg === "--path" || arg === "--paths" || arg === "-p") {
        const val = consumeValue();
        if (pendingMods.path !== undefined) {
          throw new Error(
            `Cannot pass '${arg}' more than once in the same query scope (already set to '${pendingMods.path}', got '${val}'). Each query accepts a single path — either repeat the query with its own --path (e.g. --path src --text foo --path data --text foo) or omit --path to search the whole --cwd.`,
          );
        }
        pendingMods.path = val;
        pendingPathFlag = arg;
        continue;
      }
      if (arg === "--file-type") {
        pendingMods.fileType = consumeValue();
        continue;
      }
      if (arg === "--glob-filter") {
        pendingMods.glob = consumeValue();
        continue;
      }
      if (arg === "--output-mode") {
        const mode = consumeValue().trim().toLowerCase();
        if (mode !== "content" && mode !== "files_with_matches" && mode !== "count") {
          throw new Error(`Invalid --output-mode: ${mode}`);
        }
        pendingMods.outputMode = mode;
        continue;
      }
      if (arg === "--sort-by") {
        const sortBy = consumeValue().trim().toLowerCase();
        if (sortBy !== "path" && sortBy !== "mtime") {
          throw new Error(`Invalid --sort-by: ${sortBy}`);
        }
        pendingMods.sortBy = sortBy;
        continue;
      }
      if (arg === "--context" || arg === "-C") {
        pendingMods.contextLines = parseIntFlag(arg, consumeValue());
        continue;
      }
      if (arg === "--max-results") {
        pendingMods.maxResults = parseIntFlag(arg, consumeValue());
        continue;
      }
      if (arg === "--ignore-case" || arg === "-i") {
        pendingMods.caseSensitive = false;
        continue;
      }
      if (arg === "--multiline") {
        pendingMods.multiline = true;
        continue;
      }
      if (arg === "--enclosing") {
        pendingMods.enclosing = true;
        continue;
      }
    } else if (tool === "quick_outline") {
      if (arg === "--skeleton") {
        opts.outlineMode = "skeleton";
        continue;
      }
      if (arg === "--mode") {
        const rawMode = consumeValue().trim().toLowerCase();
        if (rawMode !== "outline" && rawMode !== "skeleton") {
          throw new Error(`Invalid --mode: ${rawMode} (expected outline or skeleton)`);
        }
        opts.outlineMode = rawMode;
        continue;
      }
    } else if (tool === "read_slices") {
      if (arg === "--outline" || arg === "-o") {
        opts.outlineFiles.push(consumeValue());
        continue;
      }
      if (arg === "--symbol" || arg === "-s") {
        opts.symbolSpecs.push(consumeValue());
        continue;
      }
    } else if (tool === "run_checks") {
      if (arg === "--compact") {
        opts.outputMode = "compact";
        continue;
      }
      if (arg === "--full") {
        opts.outputMode = "full";
        continue;
      }
      if (arg === "--output-mode") {
        const mode = consumeValue().trim().toLowerCase();
        if (mode !== "compact" && mode !== "full") {
          throw new Error(`Invalid --output-mode for check: ${mode}`);
        }
        opts.outputMode = mode;
        continue;
      }
      if (arg === "--concurrency") {
        opts.concurrency = parseIntFlag(arg, consumeValue());
        continue;
      }
      if (arg === "--timeout") {
        opts.timeoutSec = parseIntFlag(arg, consumeValue());
        continue;
      }
      if (arg === "--fail-fast" || arg === "--fail-fast=true") {
        opts.failFast = true;
        continue;
      }
      if (arg === "--fail-fast=false") {
        opts.failFast = false;
        continue;
      }
    } else if (tool === "apply_edits") {
      if (arg === "--path") {
        flushActiveEditFile();
        const filePath = consumeValue();
        if (!filePath.trim()) {
          throw new Error("Missing file path after --path");
        }
        activeEditPath = filePath;
        continue;
      }
      if (arg === "--old") {
        if (activeEditPath === undefined) {
          throw new Error("'--old' requires a preceding '--path <file>'.");
        }
        flushPendingHunk();
        pendingHunk = { target: consumeValue() };
        continue;
      }
      if (arg === "--new") {
        if (!pendingHunk || pendingHunk.replacement !== undefined) {
          throw new Error("'--new' must follow '--old <target>'.");
        }
        pendingHunk.replacement = consumeValue();
        continue;
      }
      if (arg === "--replace-all") {
        if (!pendingHunk) {
          throw new Error("'--replace-all' requires an active '--old <target>' hunk.");
        }
        pendingHunk.replaceAll = true;
        continue;
      }
      if (arg === "--start-line") {
        if (!pendingHunk) {
          throw new Error("'--start-line' requires an active '--old <target>' hunk.");
        }
        pendingHunk.startLine = parseIntFlag(arg, consumeValue());
        continue;
      }
      if (arg === "--end-line") {
        if (!pendingHunk) {
          throw new Error("'--end-line' requires an active '--old <target>' hunk.");
        }
        pendingHunk.endLine = parseIntFlag(arg, consumeValue());
        continue;
      }
      if (arg === "--best-effort") {
        opts.bestEffort = true;
        continue;
      }
      if (arg === "--dry-run") {
        opts.dryRun = true;
        continue;
      }
      if (arg === "--diff") {
        opts.diff = true;
        continue;
      }
      if (arg === "--verify") {
        opts.verify = consumeValue();
        continue;
      }
      if (arg === "--verify-timeout") {
        opts.verifyTimeoutSec = parseIntFlag(arg, consumeValue());
        continue;
      }
      if (arg === "--max-verify-chars") {
        opts.maxVerifyChars = parseIntFlag(arg, consumeValue());
        continue;
      }
    }

    if (arg.startsWith("-")) {
      throw new Error(
        `Unknown option '${rawArg}' for '${tool}'.${getMisusedFlagHint(tool, arg)} Valid flags: ${VALID_FLAGS_HINT[tool]}. Run with '--cli --help' for usage.`,
      );
    }
    if (tool === "batch_search") {
      const explicit = pendingType !== undefined;
      pushScopedQuery({ type: pendingType ?? "text", pattern: rawArg }, explicit);
    } else {
      opts.positionals.push(rawArg);
    }
  }

  if (tool === "apply_edits" && !opts.showHelp) {
    flushActiveEditFile();
  }
  opts.trailingSearchType =
    afterDoubleDash && !dashDashConsumed ? dashDashType : pendingType;
  opts.trailingSearchMods =
    afterDoubleDash && !dashDashConsumed ? dashDashMods : pendingMods;
  if (
    tool === "batch_search" &&
    opts.trailingSearchMods.path !== undefined &&
    opts.searchQueries.length > 0 &&
    opts.searchQueries.every((q) => q.path !== undefined)
  ) {
    const trailingPathFlag =
      (afterDoubleDash && !dashDashConsumed ? dashDashPathFlag : pendingPathFlag) ?? "--path";
    const existingPaths = [...new Set(opts.searchQueries.map((q) => q.path!))];
    const existingDesc = existingPaths.map((p) => `'${p}'`).join(", ");
    throw new Error(
      `Cannot pass '${trailingPathFlag}' more than once in the same query scope (already set to ${existingDesc}, got '${opts.trailingSearchMods.path}'). Each query accepts a single path — either repeat the query with its own --path (e.g. --path src --text foo --path data --text foo) or omit --path to search the whole --cwd.`,
    );
  }
  return opts;
}

export async function runAgyFastCli(
  argv: string[],
  io: CliIo = {},
): Promise<number> {
  const stdin = io.stdin ?? process.stdin;
  const stdout = io.stdout ?? process.stdout;
  const stderr = io.stderr ?? process.stderr;
  const defaultCwd = io.cwd ?? process.cwd();

  const cmdArg = argv[0];
  if (!cmdArg || cmdArg === "--help" || cmdArg === "-h" || cmdArg === "help") {
    stdout.write(`${formatCliUsage()}\n`);
    return 0;
  }

  const rest = argv.slice(1);
  const tool = resolveCliToolAlias(cmdArg);
  if (!tool) {
    const cmdHint = UNKNOWN_COMMAND_HINTS[cmdArg.trim().toLowerCase()];
    stderr.write(
      `Error: unknown --cli command '${cmdArg}'.${cmdHint ? ` ${cmdHint}` : ""} Expected one of: search, outline, slice, edit, check (or --help).\n`,
    );
    return 1;
  }

  let opts: ParsedCliOptions;
  try {
    opts = parseToolFlags(tool, rest);
  } catch (err) {
    stderr.write(`Error: ${err instanceof Error ? err.message : String(err)}\n`);
    return 1;
  }

  if (opts.showHelp) {
    stdout.write(`${formatCliUsage()}\n`);
    return 0;
  }

  if (opts.cwd !== undefined && !opts.cwd.trim()) {
    stderr.write("Error: '--cwd' must be a non-empty directory path.\n");
    return 1;
  }

  const hasShorthandArgs =
    opts.positionals.length > 0 ||
    opts.searchQueries.length > 0 ||
    opts.outlineFiles.length > 0 ||
    opts.trailingSearchType !== undefined ||
    Object.keys(opts.trailingSearchMods).length > 0 ||
    opts.symbolSpecs.length > 0 ||
    opts.inlineEdits.length > 0;

  let jsonInput: Record<string, unknown> | null = null;
  try {
    const explicitJsonSources = [
      opts.jsonRaw !== undefined,
      opts.jsonB64Raw !== undefined,
      opts.inputFile !== undefined,
      opts.explicitStdin,
    ].filter(Boolean).length;
    if (explicitJsonSources > 1) {
      throw new Error(
        "Cannot combine '--json', '--file'/'--from-file', and '--stdin' (or '--json-b64').",
      );
    }
    if (explicitJsonSources > 0 && hasShorthandArgs) {
      throw new Error(
        "Cannot combine JSON input ('--json'/'--json-b64'/'--file'/'--from-file'/'--stdin') with positional arguments or shorthand query/outline/edit flags.",
      );
    }
    if (opts.jsonRaw !== undefined) {
      jsonInput = parseJsonPayload(opts.jsonRaw.replace(/^\uFEFF/, ""), tool);
    } else if (opts.jsonB64Raw !== undefined) {
      jsonInput = decodeJsonBase64Payload(opts.jsonB64Raw, tool);
    } else if (opts.inputFile !== undefined) {
      const trimmedInputFile = opts.inputFile.trim();
      const fileBaseDir = opts.cwd?.trim()
        ? resolvePath(opts.cwd.trim(), defaultCwd)
        : defaultCwd;
      let resolvedFile = resolvePath(trimmedInputFile, fileBaseDir);
      const fallbackFile = resolvePath(trimmedInputFile, defaultCwd);
      if (fallbackFile !== resolvedFile) {
        try {
          await fs.access(resolvedFile);
        } catch (err) {
          const code = (err as NodeJS.ErrnoException)?.code;
          if (code === "ENOENT") {
            try {
              await fs.access(fallbackFile);
              resolvedFile = fallbackFile;
            } catch {
              // Keep primary resolvedFile so error path reflects requested --cwd base
            }
          }
        }
      }
      const preStat = await fs.stat(resolvedFile);
      if (!preStat.isFile()) {
        throw new Error(`--file path is not a regular file: ${opts.inputFile}`);
      }
      if (preStat.size > MAX_CLI_STDIN_BYTES) {
        throw new Error(`--file payload exceeds ${MAX_CLI_STDIN_BYTES} bytes limit`);
      }
      let fh: fs.FileHandle;
      try {
        fh = await fs.open(resolvedFile, "r");
      } catch (err) {
        if ((err as NodeJS.ErrnoException)?.code === "EISDIR") {
          throw new Error(`--file path is not a regular file: ${opts.inputFile}`);
        }
        throw err;
      }
      let rawBuf: Buffer;
      try {
        const st = await fh.stat();
        if (!st.isFile()) {
          throw new Error(`--file path is not a regular file: ${opts.inputFile}`);
        }
        if (st.size > MAX_CLI_STDIN_BYTES) {
          throw new Error(`--file payload exceeds ${MAX_CLI_STDIN_BYTES} bytes limit`);
        }
        const chunks: Buffer[] = [];
        let total = 0;
        const chunkBuf = Buffer.allocUnsafe(65_536);
        while (true) {
          const { bytesRead } = await fh.read(chunkBuf, 0, chunkBuf.length, null);
          if (bytesRead === 0) break;
          total += bytesRead;
          if (total > MAX_CLI_STDIN_BYTES) {
            throw new Error(`--file payload exceeds ${MAX_CLI_STDIN_BYTES} bytes limit`);
          }
          chunks.push(Buffer.from(chunkBuf.subarray(0, bytesRead)));
        }
        rawBuf = Buffer.concat(chunks, total);
      } finally {
        await fh.close();
      }
      const utf16 = detectUtf16Bom(rawBuf);
      if (utf16) {
        throw new Error(
          `--file payload is encoded as ${utf16}; save as UTF-8 (e.g. Set-Content -Encoding utf8 in PowerShell): ${opts.inputFile}`,
        );
      }
      const fileText = rawBuf.toString("utf8").replace(/^\uFEFF/, "").trim();
      if (!fileText) {
        throw new Error(`--file payload is empty: ${opts.inputFile}`);
      }
      jsonInput = parseJsonPayload(fileText, tool);
    } else if (opts.explicitStdin || !hasShorthandArgs) {
      const stdinText = (await readStdinText(stdin, opts.explicitStdin))
        .replace(/^\uFEFF/, "")
        .trim();
      if (stdinText) {
        jsonInput = parseJsonPayload(stdinText, tool);
      } else if (opts.explicitStdin) {
        throw new Error("'--stdin' was specified but stdin is empty.");
      }
    }
  } catch (err) {
    stderr.write(`Error: ${err instanceof Error ? err.message : String(err)}\n`);
    return 1;
  }

  if (
    jsonInput &&
    Object.prototype.hasOwnProperty.call(jsonInput, "cwd") &&
    jsonInput.cwd !== undefined &&
    typeof jsonInput.cwd !== "string"
  ) {
    stderr.write("Error: 'cwd' in JSON input must be a string.\n");
    return 1;
  }

  let result: { text: string; isError: boolean };
  const jsonCwd =
    typeof jsonInput?.cwd === "string" && jsonInput.cwd.trim().length > 0
      ? jsonInput.cwd.trim()
      : undefined;
  const rawCwd = opts.cwd?.trim() || jsonCwd;
  const effectiveCwd = rawCwd ? resolvePath(rawCwd, defaultCwd) : defaultCwd;

  if (tool === "batch_search") {
    let payload: BatchSearchInput;
    if (jsonInput) {
      payload = {
        ...(jsonInput as unknown as BatchSearchInput),
        cwd: effectiveCwd,
        ...(opts.maxChars !== undefined ? { maxChars: opts.maxChars } : {}),
      };
    } else {
      const queries: SearchQuery[] = [
        ...opts.searchQueries.map((q, idx): SearchQuery =>
          opts.trailingSearchType !== undefined && opts.implicitTypeQueryIndices.has(idx)
            ? { ...q, type: opts.trailingSearchType }
            : q,
        ),
        ...opts.positionals.map(
          (pattern): SearchQuery => ({ type: opts.trailingSearchType ?? "text", pattern }),
        ),
      ].map((q) => applySearchModifiers(q, opts.trailingSearchMods));
      if (queries.length === 0) {
        stderr.write(
          "Error: 'search' requires at least one query (--text/--regex/--symbol/--related/--glob/--fuzzy/--git/--pattern, --json, --file, or JSON on stdin).\n",
        );
        return 1;
      }
      payload = {
        cwd: effectiveCwd,
        queries,
        ...(opts.maxChars !== undefined ? { maxChars: opts.maxChars } : {}),
      };
    }
    result = await runBatchSearch(payload);
  } else if (tool === "quick_outline") {
    let payload: QuickOutlineInput;
    if (jsonInput) {
      payload = {
        ...(jsonInput as unknown as QuickOutlineInput),
        cwd: effectiveCwd,
        ...(opts.outlineMode !== undefined ? { mode: opts.outlineMode } : {}),
        ...(opts.maxChars !== undefined ? { maxChars: opts.maxChars } : {}),
      };
    } else {
      if (opts.positionals.length === 0) {
        stderr.write(
          "Error: 'outline' requires one or more file paths (e.g. --cli outline src/a.ts src/b.ts) or JSON input.\n",
        );
        return 1;
      }
      payload = {
        cwd: effectiveCwd,
        paths: opts.positionals,
        ...(opts.outlineMode !== undefined ? { mode: opts.outlineMode } : {}),
        ...(opts.maxChars !== undefined ? { maxChars: opts.maxChars } : {}),
      };
    }
    result = await runQuickOutline(payload);
  } else if (tool === "read_slices") {
    let payload: ReadSlicesInput;
    if (jsonInput) {
      payload = {
        ...(jsonInput as unknown as ReadSlicesInput),
        cwd: effectiveCwd,
        ...(opts.maxChars !== undefined ? { maxChars: opts.maxChars } : {}),
      };
    } else {
      const autoSymbols: string[] = [...opts.symbolSpecs];
      const lineRanges: string[] = [];
      for (const pos of opts.positionals) {
        const trimmedPos = pos.trim();
        if (
          trimmedPos.includes("::") ||
          (trimmedPos.includes("#") &&
            !/:\d+(?:-\d+)?(?:\s*,\s*\d+(?:-\d+)?)*$/.test(trimmedPos))
        ) {
          autoSymbols.push(pos);
        } else {
          lineRanges.push(pos);
        }
      }
      if (
        lineRanges.length === 0 &&
        opts.outlineFiles.length === 0 &&
        autoSymbols.length === 0
      ) {
        stderr.write(
          "Error: 'slice' requires lineRanges specs (e.g. src/a.ts:1-60), symbol specs (e.g. src/a.ts::fn), --outline <file>, --symbol <path::sym>, or JSON input.\n",
        );
        return 1;
      }
      payload = {
        cwd: effectiveCwd,
        ...(opts.outlineFiles.length > 0 ? { outlines: opts.outlineFiles } : {}),
        ...(autoSymbols.length > 0 ? { symbols: autoSymbols } : {}),
        ...(lineRanges.length > 0 ? { lineRanges } : {}),
        ...(opts.maxChars !== undefined ? { maxChars: opts.maxChars } : {}),
      };
    }
    result = await runReadSlices(payload);
  } else if (tool === "apply_edits") {
    if (opts.inlineEdits.length > 0 && opts.positionals.length > 0) {
      stderr.write(
        `Error: Unexpected positional argument '${opts.positionals[0]}' for 'edit'. Pass target file via '--path <file>'.\n`,
      );
      return 1;
    }
    if (!jsonInput && opts.inlineEdits.length === 0) {
      stderr.write(
        "Error: 'edit' requires inline flags (--path <file> --old <target> --new <replacement>) or JSON input via --from-file <edits.json>, --json '<json>', --json-b64 <base64>, or --stdin (e.g. {\"edits\":[...],\"bestEffort\":true}).\n",
      );
      return 1;
    }
    const effectiveMaxVerifyChars =
      opts.maxVerifyChars ??
      (opts.maxChars !== undefined
        ? Math.max(300, Math.min(7500, opts.maxChars))
        : undefined);
    const payload: ApplyEditsInput = {
      ...(jsonInput
        ? (jsonInput as unknown as ApplyEditsInput)
        : { edits: opts.inlineEdits }),
      cwd: effectiveCwd,
      ...(opts.bestEffort !== undefined ? { bestEffort: opts.bestEffort } : {}),
      ...(opts.dryRun !== undefined ? { dryRun: opts.dryRun } : {}),
      ...(opts.diff !== undefined ? { diff: opts.diff } : {}),
      ...(opts.verify !== undefined ? { verify: opts.verify } : {}),
      ...(opts.verifyTimeoutSec !== undefined
        ? { verifyTimeoutSec: opts.verifyTimeoutSec }
        : {}),
      ...(effectiveMaxVerifyChars !== undefined
        ? { maxVerifyChars: effectiveMaxVerifyChars }
        : {}),
    };
    result = await runApplyEdits(payload);
  } else {
    let payload: RunChecksInput;
    if (jsonInput) {
      payload = {
        ...(jsonInput as unknown as RunChecksInput),
        cwd: effectiveCwd,
        ...(opts.outputMode !== undefined ? { outputMode: opts.outputMode } : {}),
        ...(opts.concurrency !== undefined ? { concurrency: opts.concurrency } : {}),
        ...(opts.timeoutSec !== undefined ? { timeoutSec: opts.timeoutSec } : {}),
        ...(opts.failFast !== undefined ? { failFast: opts.failFast } : {}),
        ...(opts.maxChars !== undefined ? { maxChars: opts.maxChars } : {}),
      };
    } else {
      if (opts.positionals.length === 0) {
        stderr.write(
          "Error: 'check' requires one or more shell command strings (e.g. --cli check \"npm run typecheck\" \"npm test\") or JSON input.\n",
        );
        return 1;
      }
      payload = {
        cwd: effectiveCwd,
        commands: opts.positionals.map((command) => ({ command })),
        ...(opts.outputMode !== undefined ? { outputMode: opts.outputMode } : {}),
        ...(opts.concurrency !== undefined ? { concurrency: opts.concurrency } : {}),
        ...(opts.timeoutSec !== undefined ? { timeoutSec: opts.timeoutSec } : {}),
        ...(opts.failFast !== undefined ? { failFast: opts.failFast } : {}),
        ...(opts.maxChars !== undefined ? { maxChars: opts.maxChars } : {}),
      };
    }
    result = await runChecks(payload);
  }

  stdout.write(result.text.endsWith("\n") ? result.text : `${result.text}\n`);
  return shouldCliExitNonZero(tool, result) ? 1 : 0;
}

// Anchored prefix matcher for real batch_search [git] failures; excludes arbitrary
// "ERROR: ..." lines so healthy `git log --format=%s` subjects still exit 0.
const GIT_QUERY_ERROR_LINE_RE =
  /^## Query \d+ \[git\] [^\n]*\nERROR: (?:Path does not exist:|Query 'pattern' must be |multiline must be |enclosing must be |Invalid |Unsupported |Unterminated quote in git query|Empty git query\.|Git (?:query must start with |subcommand ')|Shell operator '|Flag '|Expected commit ref |Positional (?:branch|tag) argument|Mutating |Remote target '|git (?:query timed out|execution error:|exited with code )|fatal:|error:|usage: git |致命错误：|错误：|用法：git )/;

const SLICE_VALID_BLOCK_RE =
  /\n--- L\d+-L\d+ \((?:of \d+|out of bounds; file has \d+ lines)\) ---/;

function isOutlineOrSliceErrorSection(sec: string): boolean {
  if (/^## (?:Outline|Skeleton): [^\n]*\nERROR: /.test(sec)) {
    return true;
  }
  return /^## Slice: [^\n]*\nERROR: /.test(sec) && !SLICE_VALID_BLOCK_RE.test(sec);
}

function isBatchSearchErrorSection(sec: string): boolean {
  if (/^## Query \d+ \[git\] /.test(sec)) {
    return GIT_QUERY_ERROR_LINE_RE.test(sec);
  }
  return /^## Query \d+ \[[^\n]*\nERROR: /.test(sec);
}

export function shouldCliExitNonZero(
  tool: CliCanonicalTool,
  result: { text: string; isError: boolean },
): boolean {
  if (result.isError) return true;
  if (tool === "run_checks") {
    return /^Checks:\s+\d+\/\d+\s+passed,\s+(?:[1-9]\d*\s+(?:failed|not run|cancelled|skipped))\b/.test(
      result.text,
    );
  }
  if (tool === "apply_edits") {
    return /(?:^|\n)Verify \[(?:FAIL|TIMEOUT|ERROR)\b/.test(result.text);
  }
  if (tool === "quick_outline" || tool === "read_slices") {
    const sections = result.text
      .split(/(?=(?:^|\n)## (?:Outline|Skeleton|Slice|Symbols): )/)
      .map((s) => s.replace(/^\n+/, ""))
      .filter((s) => /^## (?:Outline|Skeleton|Slice|Symbols): /.test(s));
    if (sections.length === 0) return false;
    return sections.every(isOutlineOrSliceErrorSection);
  }
  if (tool === "batch_search") {
    const sections = result.text
      .split(/(?=(?:^|\n)## Query \d+ \[)/)
      .map((s) => s.replace(/^\n+/, ""))
      .filter((s) => /^## Query \d+ \[/.test(s));
    if (sections.length === 0) return false;
    return sections.every(isBatchSearchErrorSection);
  }
  return false;
}

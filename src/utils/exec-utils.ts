import { spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

export interface ExecResult {
  exitCode: number | null;
  signal: NodeJS.Signals | null;
  timedOut: boolean;
  aborted?: boolean;
  durationMs: number;
  stdout: string;
  stderr: string;
  truncated: boolean;
  error?: string;
}

export interface ExecOptions {
  cwd: string;
  timeoutMs: number;
  maxOutputBytes?: number;
  env?: NodeJS.ProcessEnv;
  signal?: AbortSignal;
}

const DEFAULT_MAX_OUTPUT_BYTES = 1024 * 1024; // 1 MiB

const WINDOWS_CODEPAGE_LABELS: Record<number, string> = {
  866: "ibm866",
  874: "windows-874",
  936: "gb18030",
  54936: "gb18030",
  950: "big5",
  932: "shift_jis",
  949: "euc-kr",
  1250: "windows-1250",
  1251: "windows-1251",
  1252: "windows-1252",
  1253: "windows-1253",
  1254: "windows-1254",
  1255: "windows-1255",
  1256: "windows-1256",
  1257: "windows-1257",
  1258: "windows-1258",
  65001: "utf-8",
};

const strictUtf8Decoder = new TextDecoder("utf-8", { fatal: true });
let cachedWindowsFallbackEncoding: string | null | undefined;
const fallbackDecoderCache = new Map<string, TextDecoder>();

export function parseWindowsCodePage(output: string): string | null {
  const match = /\b(\d{3,5})\b/.exec(output);
  if (!match) return null;
  const cp = Number.parseInt(match[1]!, 10);
  const mapped = WINDOWS_CODEPAGE_LABELS[cp];
  return mapped && mapped !== "utf-8" ? mapped : null;
}

function stripTrailingIncompleteUtf8(buf: Buffer): Buffer {
  if (buf.length === 0) return buf;
  let i = buf.length - 1;
  const minIdx = Math.max(0, buf.length - 4);
  while (i >= minIdx && (buf[i]! & 0xc0) === 0x80) {
    i--;
  }
  if (i < minIdx) return buf;
  const lead = buf[i]!;
  if ((lead & 0x80) === 0) return buf;
  let expectedLen = 0;
  if ((lead & 0xe0) === 0xc0) expectedLen = 2;
  else if ((lead & 0xf0) === 0xe0) expectedLen = 3;
  else if ((lead & 0xf8) === 0xf0) expectedLen = 4;
  else return buf;
  return buf.length - i < expectedLen ? buf.subarray(0, i) : buf;
}

function getWindowsSystem32Binary(name: string): { bin: string; cwd: string } {
  const systemRoot = process.env.SystemRoot || process.env.WINDIR || "";
  if (systemRoot) {
    return {
      bin: path.join(systemRoot, "System32", name),
      cwd: systemRoot,
    };
  }
  return { bin: name, cwd: process.cwd() };
}

function getWindowsFallbackEncoding(): string | null {
  if (cachedWindowsFallbackEncoding !== undefined) {
    return cachedWindowsFallbackEncoding;
  }
  try {
    const { bin: chcpBin, cwd } = getWindowsSystem32Binary("chcp.com");
    const res = spawnSync(chcpBin, [], {
      cwd,
      encoding: "latin1",
      timeout: 1500,
      windowsHide: true,
    });
    if (!res.error && res.status === 0) {
      const mapped = parseWindowsCodePage(res.stdout || "");
      if (mapped) {
        cachedWindowsFallbackEncoding = mapped;
        return cachedWindowsFallbackEncoding;
      }
    }
  } catch {
    // Ignore probe errors and fall back to UTF-8
  }
  cachedWindowsFallbackEncoding = null;
  return null;
}

/**
 * Decodes child-process stdout/stderr buffers as UTF-8 first, falling back to
 * the Windows active console codepage (e.g. `gb18030` for CP936) per line when
 * non-UTF-8 bytes are present so valid UTF-8 lines in mixed-encoding output do
 * not turn into mojibake.
 */
export function decodeProcessOutput(
  buf: Buffer,
  truncated = false,
  fallbackEncoding?: string,
): string {
  if (buf.length === 0) return "";
  const candidate = truncated ? stripTrailingIncompleteUtf8(buf) : buf;
  try {
    return strictUtf8Decoder.decode(candidate);
  } catch {
    const label =
      fallbackEncoding ??
      (process.platform === "win32" ? getWindowsFallbackEncoding() : null);
    if (!label || label === "utf-8") {
      return buf.toString("utf8");
    }
    let decoder: TextDecoder;
    try {
      const cached = fallbackDecoderCache.get(label);
      if (cached) {
        decoder = cached;
      } else {
        decoder = new TextDecoder(label);
        fallbackDecoderCache.set(label, decoder);
      }
    } catch {
      return buf.toString("utf8");
    }
    if (buf.indexOf(0x0a) === -1) {
      return decoder.decode(buf);
    }
    const parts: string[] = [];
    let offset = 0;
    while (offset < buf.length) {
      const nl = buf.indexOf(0x0a, offset);
      const end = nl === -1 ? buf.length : nl + 1;
      const line = buf.subarray(offset, end);
      const lineCandidate =
        truncated && end === buf.length ? stripTrailingIncompleteUtf8(line) : line;
      try {
        parts.push(strictUtf8Decoder.decode(lineCandidate));
      } catch {
        parts.push(decoder.decode(line));
      }
      offset = end;
    }
    return parts.join("");
  }
}

/**
 * agy aborts an MCP tool call after 180 s ("timed out after 3m0s") and drops
 * its result. All commands of one tool call share this budget; the remaining
 * 30 s cover Windows process-tree kill grace, host scheduling, and formatting.
 */
export const MCP_CALL_BUDGET_SEC = 150;

const activeChildTrees = new Map<number, boolean>();

export function terminateActiveChildren(): void {
  for (const [pid, detached] of [...activeChildTrees.entries()]) {
    activeChildTrees.delete(pid);
    if (process.platform === "win32") {
      try {
        const { bin: taskkillBin, cwd } = getWindowsSystem32Binary("taskkill.exe");
        const killer = spawn(taskkillBin, ["/PID", String(pid), "/T", "/F"], {
          cwd,
          stdio: "ignore",
          windowsHide: true,
        });
        killer.on("error", () => {
          try {
            process.kill(pid, "SIGTERM");
          } catch {
            // Already exited
          }
        });
        killer.unref();
      } catch {
        try {
          process.kill(pid, "SIGTERM");
        } catch {
          // Already exited
        }
      }
      continue;
    }
    try {
      process.kill(detached ? -pid : pid, "SIGTERM");
    } catch {
      // Process group may already have exited
    }
  }
}

function killChildTree(pid: number | undefined, detached: boolean): NodeJS.Timeout | null {
  if (!pid) return null;
  if (process.platform === "win32") {
    const fallbackKill = (): void => {
      try {
        process.kill(pid, "SIGTERM");
      } catch {
        // Already exited
      }
    };
    try {
      const { bin: taskkillBin, cwd } = getWindowsSystem32Binary("taskkill.exe");
      const killer = spawn(taskkillBin, ["/PID", String(pid), "/T", "/F"], {
        cwd,
        stdio: "ignore",
        windowsHide: true,
      });
      killer.on("error", fallbackKill);
      killer.unref();
    } catch {
      fallbackKill();
    }
    return null;
  }

  try {
    if (detached) {
      process.kill(-pid, "SIGTERM");
    } else {
      process.kill(pid, "SIGTERM");
    }
  } catch {
    // Process may already have exited
  }
  const sigkillTimer = setTimeout(() => {
    try {
      if (detached) {
        process.kill(-pid, "SIGKILL");
      } else {
        process.kill(pid, "SIGKILL");
      }
    } catch {
      // Already exited
    }
  }, 400);
  sigkillTimer.unref();
  return sigkillTimer;
}

export function execBinaryAsync(
  bin: string,
  args: string[],
  options: ExecOptions,
): Promise<ExecResult> {
  return spawnAndCollect(bin, args, false, options);
}

export type WindowsPowerShellBin = "pwsh" | "powershell.exe";
export type WindowsShellProbe = (bin: WindowsPowerShellBin) => Promise<boolean>;

const WINDOWS_PS_DOUBLE_QUOTABLE_VAR_RE =
  /(?<![\\`])(?:\$env:[A-Za-z_][A-Za-z0-9_]*|\$(?:LASTEXITCODE|PSVersionTable|PSScriptRoot|PROFILE)\b)/i;
const WINDOWS_PS_UNQUOTED_SYNTAX_RE =
  /(?<![\\`])\$(?:HOME|PWD|null|true|false|_)\b|\$\([^)]|@\(|(?:^|[;\r\n])\s*\$[A-Za-z_][A-Za-z0-9_]*\s*=/im;
const WINDOWS_PS_CMDLET_RE =
  /(?:^|[;|&({\r\n]\s*)(?:Get|Set|New|Remove|Test|Select|Where|ForEach|Sort|Group|Measure|Compare|ConvertTo|ConvertFrom|Export|Import|Invoke|Start|Stop|Restart|Wait|Read|Write|Out|Format|Resolve|Join|Split|Copy|Move|Rename|Clear|Add|Push|Pop|Enable|Disable)-[A-Z][A-Za-z0-9]*\b(?!-)/;
const WINDOWS_CMD_ENV_VAR_RE = /%[A-Za-z_][A-Za-z0-9_()]*%/;
const WINDOWS_CMD_UNQUOTED_SYNTAX_RE =
  /(?:^|[;&|(\r\n])\s*@?(?:set\s+(?:\/[ap]\s+|[A-Za-z_][A-Za-z0-9_]*=)|(?:setlocal|endlocal|rem|call|goto)\b(?!-)|::|(?:cd|chdir)\s+\/d\b|if\s+(?:\/i\s+(?:not\s+)?|(?:not\s+)?(?:errorlevel\s+\d|exist\s|defined\s|cmdextversion\s+\d|[^(\r\n;&|]*==))|for\s+(?:\/[dflr]\b|%%?[A-Za-z]\s+in\b))|(?<![\\`])(?:>>?|<)\s*nul(?=$|[\s;&|)])/i;
const WINDOWS_CMD_QUOTED_SET_AT_POS_RE =
  /^@?set[ \t]+(?:\/[ap][ \t]+)?"[A-Za-z_][A-Za-z0-9_]*=/i;
const WINDOWS_PS51_CHAIN_OPERATOR_RE = /&&|\|\|/;
const EXPLICIT_POWERSHELL_INVOCATION_RE =
  /^\s*(?:["']?)(?:pwsh|powershell)(?:\.exe)?(?:["']?)(?:\s|$)/i;
const PS_NON_INVOCATION_TAIL_RE =
  /^(?:[|;&+}=),*?]|(?:[1-6*])?>|-(?:c|i)?(?:eq|ne|gt|ge|lt|le|like|notlike|match|notmatch|replace|split|join|in|notin|contains|notcontains|is|isnot|as|and|or|xor|shl|shr|band|bor|bxor)\b|-f\b|$)/i;
const PS_UTF8_PREFIX =
  "try { [Console]::OutputEncoding = [System.Text.UTF8Encoding]::new($false) } catch {}; $OutputEncoding = [System.Text.UTF8Encoding]::new($false);";

const WINDOWS_PS_WRAPPER_BIN_RE =
  /^(?:"(?:pwsh|powershell)(?:\.exe)?"|'(?:pwsh|powershell)(?:\.exe)?'|(?:pwsh|powershell)(?:\.exe)?)(?=\s)/i;

const WINDOWS_PS_BENIGN_FLAGS = new Set([
  "-noprofile",
  "-nop",
  "-noninteractive",
  "-noni",
  "-nologo",
  "-nol",
]);

const WINDOWS_UNWRAP_SAFE_BINS = new Set([
  "git",
  "rg",
  "node",
  "npm",
  "npx",
  "pnpm",
  "yarn",
  "bun",
  "deno",
  "python",
  "python3",
  "py",
  "pip",
  "pip3",
  "pytest",
  "uv",
  "ruff",
  "mypy",
  "flake8",
  "black",
  "go",
  "cargo",
  "rustc",
  "rustup",
  "java",
  "javac",
  "mvn",
  "gradle",
  "tsc",
  "tsx",
  "eslint",
  "prettier",
  "vitest",
  "jest",
  "biome",
  "dotnet",
  "cmake",
  "make",
  "ninja",
  "gcc",
  "g++",
  "clang",
  "gh",
  "docker",
  "kubectl",
  "terraform",
  "agy",
]);

const WINDOWS_UNWRAP_FORBIDDEN_META_RE =
  /[|;&><`$(){}@%!^*\r\n'#,?\[\]~\x00-\x08\x0b\x0c\x0e-\x1f\u0085\u00a0\u2013-\u2015\u2018-\u201f\u2028\u2029\u3000]/;

function hasSafeBalancedDoubleQuotes(text: string): boolean {
  if (/\\+"/.test(text)) return false;
  let count = 0;
  for (let i = 0; i < text.length; i++) {
    if (text[i] === '"') count++;
  }
  return count % 2 === 0;
}

/**
 * Unwraps trivial `powershell -Command "..."` / `pwsh -c "..."` wrappers around
 * single allowlisted cross-platform CLI binaries (e.g. `git`, `npm`, `node`,
 * `rg`, `pytest`, `cargo`) so Windows avoids paying PowerShell startup latency.
 *
 * PowerShell cmdlets, aliases (`del`, `rm`, `ls`, `echo`, `curl`, etc.), pipes,
 * redirections, variables, quoting edge cases, or non-benign PowerShell flags
 * are NEVER unwrapped so shell semantics remain 100% faithful.
 */
export function unwrapTrivialWindowsPowerShellCommand(command: string): string {
  const trimmed = command.trim();
  const binMatch = WINDOWS_PS_WRAPPER_BIN_RE.exec(trimmed);
  if (!binMatch) return command;

  let rest = trimmed.slice(binMatch[0].length);
  let sawCommandFlag = false;
  while (true) {
    rest = rest.trimStart();
    if (!rest) return command;
    const tokMatch = /^(\S+)/.exec(rest);
    if (!tokMatch) return command;
    const tok = tokMatch[1]!;
    const lower = tok.toLowerCase();
    rest = rest.slice(tok.length);
    if (lower === "-command" || lower === "-c") {
      if (!/^\s/.test(rest)) return command;
      sawCommandFlag = true;
      break;
    }
    if (!WINDOWS_PS_BENIGN_FLAGS.has(lower)) {
      return command;
    }
  }
  if (!sawCommandFlag) return command;

  const payload = rest.trim();
  if (!payload) return command;

  let inner: string;
  if (payload[0] === '"' || payload[0] === "'") {
    const quote = payload[0];
    if (payload.length < 2 || payload.indexOf(quote, 1) !== payload.length - 1) {
      return command;
    }
    const rawInner = payload.slice(1, -1);
    if (quote === '"' && rawInner.endsWith("\\")) {
      return command;
    }
    inner = rawInner.trim();
    if (quote === "'" && inner.includes('"') && !hasSafeBalancedDoubleQuotes(inner)) {
      return command;
    }
  } else {
    if (/^[-&./\\]/.test(payload)) return command;
    if (payload.includes('"') && !hasSafeBalancedDoubleQuotes(payload)) {
      return command;
    }
    inner = payload;
  }

  if (!inner || WINDOWS_UNWRAP_FORBIDDEN_META_RE.test(inner)) {
    return command;
  }

  const firstTok = /^(\S+)/.exec(inner)?.[1];
  if (!firstTok || !/^[A-Za-z0-9_+.-]+$/.test(firstTok)) {
    return command;
  }
  const baseBin = firstTok.toLowerCase().replace(/\.(?:exe|cmd|bat)$/, "");
  if (!WINDOWS_UNWRAP_SAFE_BINS.has(baseBin)) {
    return command;
  }
  if (needsPowerShellOnWindows(inner)) {
    return command;
  }
  return inner;
}

/**
 * Detects unquoted PowerShell `; ` statement chaining while keeping legitimate
 * `cmd.exe` commands (e.g. `%VAR%`, compact `key=a;b` / `-cp a.jar;b.jar`,
 * `set FOO=...`, `if errorlevel ...`, `2>nul`) and commands mixing `;` with
 * PowerShell 5.1-incompatible chain operators (`&&`, `||`, cmd `&`) on `cmd.exe`.
 */
function hasPowerShellSemicolonChaining(
  command: string,
  withoutSingle: string,
  unquoted: string,
): boolean {
  if (
    WINDOWS_CMD_ENV_VAR_RE.test(withoutSingle) ||
    WINDOWS_CMD_UNQUOTED_SYNTAX_RE.test(unquoted) ||
    WINDOWS_PS51_CHAIN_OPERATOR_RE.test(unquoted)
  ) {
    return false;
  }

  let quote: '"' | "'" | null = null;
  let sawLeadingToken = false;
  let atStatementStart = true;
  let hasSemicolonChain = false;

  for (let i = 0; i < command.length; i++) {
    const ch = command[i]!;
    const next = command[i + 1];
    if (quote === "'") {
      if (ch === "'") {
        if (next === "'") {
          i++;
        } else {
          quote = null;
        }
      }
      continue;
    }
    if (quote === '"') {
      if ((ch === "\\" || ch === "`") && (next === ch || next === '"')) {
        i++;
        continue;
      }
      if (ch === '"') {
        if (next === '"') {
          i++;
        } else {
          quote = null;
        }
      }
      continue;
    }
    if (ch === "'") {
      quote = "'";
      sawLeadingToken = true;
      atStatementStart = false;
      continue;
    }
    if (ch === '"') {
      quote = '"';
      sawLeadingToken = true;
      atStatementStart = false;
      continue;
    }
    if (ch === ";") {
      const prev = i > 0 ? command[i - 1] : "";
      const prevPrev = i > 1 ? command[i - 2] : "";
      const isEscaped =
        prev === "^" ||
        prev === "`" ||
        (prev === "\\" && (i === 1 || /\s/.test(prevPrev!)));
      if (sawLeadingToken && !isEscaped && (next === " " || next === "\t")) {
        let j = i + 1;
        while (j < command.length && (command[j] === " " || command[j] === "\t")) {
          j++;
        }
        if (
          j < command.length &&
          command[j] !== "\r" &&
          command[j] !== "\n" &&
          command[j] !== ";"
        ) {
          hasSemicolonChain = true;
        }
      }
      atStatementStart = true;
      continue;
    }
    if (ch === "&") {
      const prev = i > 0 ? command[i - 1] : "";
      if (prev !== ">" && !atStatementStart) {
        return false;
      }
      if (atStatementStart) {
        sawLeadingToken = true;
        atStatementStart = false;
      }
      continue;
    }
    if (ch === "\r" || ch === "\n") {
      sawLeadingToken = false;
      atStatementStart = true;
      continue;
    }
    if (ch === "|" || ch === "(" || ch === "{") {
      atStatementStart = true;
      continue;
    }
    if (ch === " " || ch === "\t") {
      continue;
    }
    if (atStatementStart && WINDOWS_CMD_QUOTED_SET_AT_POS_RE.test(command.slice(i))) {
      return false;
    }
    sawLeadingToken = true;
    atStatementStart = false;
  }

  return hasSemicolonChain;
}

export interface ExplicitWindowsPowerShellInvocation {
  requestedBin: WindowsPowerShellBin;
  script: string;
}

/**
 * Extracts standalone `powershell`/`pwsh` `-Command`/`-c` invocations that could
 * not be unwrapped to `cmd.exe` (because they use cmdlets, pipelines, `;`, etc.)
 * so Windows can spawn PowerShell directly (`shell: false`) with `-NoLogo`,
 * `-NoProfile`, `-NonInteractive`, and UTF-8 OutputEncoding — avoiding an extra
 * `cmd.exe` wrapper, `$PROFILE` startup errors/latency, and legacy codepage mojibake.
 *
 * Returns `null` whenever non-benign flags (`-ExecutionPolicy`, `-File`,
 * `-EncodedCommand`, `-WorkingDirectory`, etc.), outer `cmd.exe` chains/pipes
 * after the closing quote, inner quote escapes, `%VAR%` expansions, or newlines
 * are present so specialized invocations preserve exact `cmd.exe` semantics.
 */
export function extractExplicitWindowsPowerShellInvocation(
  command: string,
): ExplicitWindowsPowerShellInvocation | null {
  const trimmed = command.trim();
  if (!trimmed || /[\r\n\x00]/.test(trimmed)) return null;
  const binMatch = WINDOWS_PS_WRAPPER_BIN_RE.exec(trimmed);
  if (!binMatch) return null;

  const rawBinToken = binMatch[0].replace(/^["']|["']$/g, "").toLowerCase();
  const requestedBin: WindowsPowerShellBin = rawBinToken.startsWith("pwsh")
    ? "pwsh"
    : "powershell.exe";

  let rest = trimmed.slice(binMatch[0].length);
  let sawCommandFlag = false;
  while (true) {
    rest = rest.trimStart();
    if (!rest) return null;
    const tokMatch = /^(\S+)/.exec(rest);
    if (!tokMatch) return null;
    const tok = tokMatch[1]!;
    const lower = tok.toLowerCase();
    rest = rest.slice(tok.length);
    if (lower === "-command" || lower === "-c") {
      if (!/^\s/.test(rest)) return null;
      sawCommandFlag = true;
      break;
    }
    if (!WINDOWS_PS_BENIGN_FLAGS.has(lower)) {
      return null;
    }
  }
  if (!sawCommandFlag) return null;

  const payload = rest.trim();
  if (!payload || WINDOWS_CMD_ENV_VAR_RE.test(payload)) {
    return null;
  }

  let script: string;
  if (payload[0] === '"' || payload[0] === "'") {
    const quote = payload[0];
    if (payload.length < 2 || payload.indexOf(quote, 1) !== payload.length - 1) {
      return null;
    }
    const rawInner = payload.slice(1, -1);
    if (quote === '"' && rawInner.endsWith("\\")) {
      return null;
    }
    script = rawInner.trim();
  } else {
    if (payload.startsWith("-") || /[&|<>^"`']/.test(payload)) {
      return null;
    }
    script = payload;
  }

  if (!script) return null;
  return { requestedBin, script };
}

function stripQuotedSpans(command: string, stripDoubleQuotes: boolean): string {
  let out = "";
  let quote: '"' | "'" | null = null;
  for (let i = 0; i < command.length; i++) {
    const ch = command[i]!;
    const next = command[i + 1];
    if (quote === "'") {
      if (ch === "'") {
        if (next === "'") {
          i++;
        } else {
          quote = null;
          out += " ";
        }
      }
      continue;
    }
    if (quote === '"') {
      if ((ch === "\\" || ch === "`") && (next === ch || next === '"')) {
        i++;
        if (!stripDoubleQuotes) out += ch + next;
        continue;
      }
      if (ch === '"') {
        if (next === '"') {
          i++;
          if (!stripDoubleQuotes) out += '""';
        } else {
          quote = null;
          out += stripDoubleQuotes ? " " : '"';
        }
        continue;
      }
      if (!stripDoubleQuotes) out += ch;
      continue;
    }
    if (ch === "'") {
      quote = "'";
      out += " ";
      continue;
    }
    if (ch === '"') {
      quote = '"';
      out += stripDoubleQuotes ? " " : '"';
      continue;
    }
    out += ch;
  }
  return out;
}

/**
 * Detects whether a Windows command uses PowerShell syntax (`$env:VAR`, automatic
 * variables, subexpressions, PascalCase `Verb-Noun` cmdlets, or unquoted `; `
 * statement chaining outside cmd.exe / PowerShell 5.1-incompatible constructs)
 * so cross-platform/cmd commands keep fast `cmd.exe` execution without altering
 * quoting behavior.
 */
export function needsPowerShellOnWindows(command: string): boolean {
  if (!command || EXPLICIT_POWERSHELL_INVOCATION_RE.test(command)) {
    return false;
  }
  const withoutSingle = stripQuotedSpans(command, false);
  if (WINDOWS_PS_DOUBLE_QUOTABLE_VAR_RE.test(withoutSingle)) {
    return true;
  }
  const unquoted = stripQuotedSpans(command, true);
  return (
    WINDOWS_PS_UNQUOTED_SYNTAX_RE.test(unquoted) ||
    WINDOWS_PS_CMDLET_RE.test(unquoted) ||
    hasPowerShellSemicolonChaining(command, withoutSingle, unquoted)
  );
}

/**
 * Prepends `&` when a PowerShell command starts with a quoted executable path
 * followed by whitespace + arguments (e.g. `"C:\Program Files\nodejs\node.exe" -v`),
 * while leaving PowerShell string expressions (`"$Env:PATH".Split(';')`,
 * `"$Env:FOO" > out.txt`, `'it''s' + $Env:FOO`, etc.) untouched.
 */
export function formatPowerShellCommand(command: string): string {
  const trimmed = command.trim();
  if (!trimmed || (trimmed[0] !== '"' && trimmed[0] !== "'")) {
    return command;
  }
  const quote = trimmed[0];
  let idx = 1;
  while (idx < trimmed.length) {
    if (quote === '"' && trimmed[idx] === "`" && idx + 1 < trimmed.length) {
      idx += 2;
      continue;
    }
    if (trimmed[idx] === quote) {
      // Both PowerShell '...' (`''`) and "..." (`""`) escape doubled quotes
      if (trimmed[idx + 1] === quote) {
        idx += 2;
        continue;
      }
      const afterQuote = trimmed.slice(idx + 1);
      const rest = afterQuote.replace(/^[ \t]+/, "");
      if (rest.length === afterQuote.length || !rest || /^[\r\n]/.test(rest)) {
        return command;
      }
      if (!PS_NON_INVOCATION_TAIL_RE.test(rest)) {
        return `& ${trimmed}`;
      }
      return command;
    }
    idx++;
  }
  return command;
}

export function buildPowerShellUtf8Command(command: string): string {
  return `${PS_UTF8_PREFIX} ${formatPowerShellCommand(command)}`;
}

let cachedWindowsPowerShell: WindowsPowerShellBin | null | undefined;
let cachedWindowsPowerShellExecPath: string | null = null;
let cachedLegacyPowerShellExecPath: string | null | undefined;
let pendingWindowsPowerShellProbe: Promise<WindowsPowerShellBin | null> | null = null;
let pendingLegacyPowerShellProbe: Promise<string | null> | null = null;

async function probeShellExecPath(bin: WindowsPowerShellBin): Promise<string | null> {
  const { bin: whereBin, cwd } = getWindowsSystem32Binary("where.exe");
  const exeQuery = bin.toLowerCase().endsWith(".exe") ? bin : `${bin}.exe`;
  const whereRes = await execBinaryAsync(whereBin, [exeQuery], {
    cwd,
    timeoutMs: 2000,
    maxOutputBytes: 4096,
  });
  if (!whereRes.error && !whereRes.timedOut) {
    if (whereRes.exitCode !== 0) return null;
    const resolved = whereRes.stdout
      .split(/\r?\n/)
      .map((line) => line.trim())
      .find((line) => /\.exe$/i.test(line));
    return resolved ?? null;
  }
  const res = await execBinaryAsync(
    exeQuery,
    ["-NoLogo", "-NoProfile", "-NonInteractive", "-Command", "exit 0"],
    {
      cwd,
      timeoutMs: 3000,
      maxOutputBytes: 4096,
    },
  );
  if (!res.error && !res.timedOut && res.exitCode === 0) {
    return exeQuery;
  }
  return null;
}

async function defaultProbeWindowsShell(bin: WindowsPowerShellBin): Promise<boolean> {
  const resolved = await probeShellExecPath(bin);
  if (bin === "powershell.exe") {
    cachedLegacyPowerShellExecPath = resolved;
  }
  if (resolved) {
    cachedWindowsPowerShellExecPath = resolved;
    return true;
  }
  return false;
}

export async function resolveExplicitWindowsPowerShellExecPath(
  requestedBin: WindowsPowerShellBin,
  probeExecPath: (bin: WindowsPowerShellBin) => Promise<string | null> = probeShellExecPath,
): Promise<string | null> {
  const preferred = await resolveWindowsPowerShell();
  if (requestedBin === "pwsh") {
    return preferred === "pwsh" ? (cachedWindowsPowerShellExecPath ?? "pwsh") : null;
  }
  if (preferred === "powershell.exe" && cachedWindowsPowerShellExecPath) {
    return cachedWindowsPowerShellExecPath;
  }
  if (cachedLegacyPowerShellExecPath !== undefined) {
    return cachedLegacyPowerShellExecPath;
  }
  if (pendingLegacyPowerShellProbe) {
    return pendingLegacyPowerShellProbe;
  }
  pendingLegacyPowerShellProbe = (async () => {
    try {
      const resolved = await probeExecPath("powershell.exe");
      cachedLegacyPowerShellExecPath = resolved;
      return resolved;
    } finally {
      pendingLegacyPowerShellProbe = null;
    }
  })();
  return pendingLegacyPowerShellProbe;
}

/**
 * Resolves the preferred PowerShell executable on Windows (`pwsh` -> `powershell.exe`
 * -> `null`), caching the probe result across calls.
 */
export async function resolveWindowsPowerShell(
  probe: WindowsShellProbe = defaultProbeWindowsShell,
): Promise<WindowsPowerShellBin | null> {
  if (cachedWindowsPowerShell !== undefined) {
    return cachedWindowsPowerShell;
  }
  if (pendingWindowsPowerShellProbe) {
    return pendingWindowsPowerShellProbe;
  }

  pendingWindowsPowerShellProbe = (async () => {
    try {
      cachedWindowsPowerShellExecPath = null;
      if (await probe("pwsh")) {
        cachedWindowsPowerShell = "pwsh";
        return cachedWindowsPowerShell;
      }
      cachedWindowsPowerShellExecPath = null;
      if (await probe("powershell.exe")) {
        cachedWindowsPowerShell = "powershell.exe";
        return cachedWindowsPowerShell;
      }
      cachedWindowsPowerShellExecPath = null;
      cachedWindowsPowerShell = null;
      return null;
    } finally {
      pendingWindowsPowerShellProbe = null;
    }
  })();

  return pendingWindowsPowerShellProbe;
}

export function resetWindowsShellCache(): void {
  cachedWindowsPowerShell = undefined;
  cachedWindowsPowerShellExecPath = null;
  cachedLegacyPowerShellExecPath = undefined;
  pendingWindowsPowerShellProbe = null;
  pendingLegacyPowerShellProbe = null;
}

function hasDefinedEnvKey(
  env: NodeJS.ProcessEnv,
  key: string,
  platform: NodeJS.Platform,
): boolean {
  if (env[key] !== undefined) return true;
  if (platform !== "win32") return false;
  const upper = key.toUpperCase();
  for (const existing of Object.keys(env)) {
    if (existing.toUpperCase() === upper && env[existing] !== undefined) {
      return true;
    }
  }
  return false;
}

export function withNonInteractiveGitEnv(
  baseEnv?: NodeJS.ProcessEnv,
  platform: NodeJS.Platform = process.platform,
): NodeJS.ProcessEnv {
  const effectiveBase =
    baseEnv === undefined || baseEnv === process.env
      ? buildSpawnEnv(process.env, platform)
      : baseEnv;
  const result: NodeJS.ProcessEnv = { ...effectiveBase };
  if (!hasDefinedEnvKey(effectiveBase, "GIT_TERMINAL_PROMPT", platform)) {
    result.GIT_TERMINAL_PROMPT = "0";
  }
  if (!hasDefinedEnvKey(effectiveBase, "GCM_INTERACTIVE", platform)) {
    result.GCM_INTERACTIVE = "never";
  }
  return result;
}

export async function runShellCommandAsync(
  command: string,
  options: ExecOptions,
): Promise<ExecResult> {
  if (options.signal?.aborted) {
    return {
      exitCode: null,
      signal: null,
      timedOut: false,
      aborted: true,
      durationMs: 0,
      stdout: "",
      stderr: "",
      truncated: false,
    };
  }
  const effectiveOptions: ExecOptions = {
    ...options,
    env: withNonInteractiveGitEnv(options.env),
  };
  if (process.platform === "win32") {
    const effectiveCommand = unwrapTrivialWindowsPowerShellCommand(command);
    const explicitPs = extractExplicitWindowsPowerShellInvocation(effectiveCommand);
    if (explicitPs) {
      const explicitExecPath = await resolveExplicitWindowsPowerShellExecPath(
        explicitPs.requestedBin,
      );
      if (explicitExecPath) {
        const utf8Command = buildPowerShellUtf8Command(explicitPs.script);
        return spawnAndCollect(
          explicitExecPath,
          ["-NoLogo", "-NoProfile", "-NonInteractive", "-Command", utf8Command],
          false,
          effectiveOptions,
        );
      }
    }
    if (needsPowerShellOnWindows(effectiveCommand)) {
      const psBin = await resolveWindowsPowerShell();
      if (psBin) {
        const utf8Command = buildPowerShellUtf8Command(effectiveCommand);
        return spawnAndCollect(
          cachedWindowsPowerShellExecPath ?? psBin,
          ["-NoLogo", "-NoProfile", "-NonInteractive", "-Command", utf8Command],
          false,
          effectiveOptions,
        );
      }
    }
    return spawnAndCollect(effectiveCommand, [], true, effectiveOptions);
  }
  return spawnAndCollect(command, [], true, effectiveOptions);
}

function getHomeDirSafe(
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

function isExecutableFileSync(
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
  // which throw EINVAL under Node 20.12+/22+ (CVE-2024-27980) and must not shadow rg.exe.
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

function getEnvPathKeyAndValue(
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

let cachedRgBinaryKey: string | null = null;
let cachedRgBinaryValue: string | null = null;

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

function spawnAndCollect(
  commandOrBin: string,
  args: string[],
  shell: boolean,
  options: ExecOptions,
): Promise<ExecResult> {
  if (options.signal?.aborted) {
    return Promise.resolve({
      exitCode: null,
      signal: null,
      timedOut: false,
      aborted: true,
      durationMs: 0,
      stdout: "",
      stderr: "",
      truncated: false,
    });
  }
  const startMs = Date.now();
  const maxOutputBytes = options.maxOutputBytes ?? DEFAULT_MAX_OUTPUT_BYTES;
  const detached = process.platform !== "win32";

  return new Promise<ExecResult>((resolve) => {
    let stdoutBytes = 0;
    let stderrBytes = 0;
    let stdoutTruncated = false;
    let stderrTruncated = false;
    let timedOut = false;
    let aborted = false;
    let settled = false;

    const stdoutChunks: Buffer[] = [];
    const stderrChunks: Buffer[] = [];

    let child;
    try {
      child = spawn(commandOrBin, args, {
        cwd: options.cwd,
        shell,
        detached,
        windowsHide: true,
        stdio: ["ignore", "pipe", "pipe"],
        env: options.env !== undefined ? options.env : buildSpawnEnv(process.env),
      });
    } catch (err) {
      resolve({
        exitCode: null,
        signal: null,
        timedOut: false,
        durationMs: Date.now() - startMs,
        stdout: "",
        stderr: "",
        truncated: false,
        error: err instanceof Error ? err.message : String(err),
      });
      return;
    }

    if (child.pid) {
      activeChildTrees.set(child.pid, detached);
    }

    let settleFallbackTimer: NodeJS.Timeout | null = null;
    let onAbort: (() => void) | null = null;
    const timer = setTimeout(() => {
      if (settled || aborted || timedOut) return;
      timedOut = true;
      killChildTree(child.pid, detached);
      settleFallbackTimer = setTimeout(() => {
        child.stdout?.destroy();
        child.stderr?.destroy();
        finish(null, "SIGKILL");
      }, 1500);
      settleFallbackTimer.unref();
    }, Math.max(100, options.timeoutMs));
    timer.unref();

    const finish = (
      exitCode: number | null,
      signal: NodeJS.Signals | null,
      error?: string,
    ) => {
      if (settled) return;
      settled = true;
      if (child.pid) {
        activeChildTrees.delete(child.pid);
      }
      clearTimeout(timer);
      if (settleFallbackTimer) clearTimeout(settleFallbackTimer);
      if (onAbort) {
        options.signal?.removeEventListener("abort", onAbort);
      }
      resolve({
        exitCode,
        signal,
        timedOut,
        ...(aborted ? { aborted: true } : {}),
        durationMs: Date.now() - startMs,
        stdout: decodeProcessOutput(Buffer.concat(stdoutChunks), stdoutTruncated),
        stderr: decodeProcessOutput(Buffer.concat(stderrChunks), stderrTruncated),
        truncated: stdoutTruncated || stderrTruncated,
        error,
      });
    };

    child.stdout?.on("data", (chunk: Buffer) => {
      if (stdoutBytes >= maxOutputBytes) {
        stdoutTruncated = true;
        return;
      }
      const remaining = maxOutputBytes - stdoutBytes;
      if (chunk.length > remaining) {
        stdoutChunks.push(chunk.subarray(0, remaining));
        stdoutBytes += remaining;
        stdoutTruncated = true;
      } else {
        stdoutChunks.push(chunk);
        stdoutBytes += chunk.length;
      }
    });

    child.stderr?.on("data", (chunk: Buffer) => {
      if (stderrBytes >= maxOutputBytes) {
        stderrTruncated = true;
        return;
      }
      const remaining = maxOutputBytes - stderrBytes;
      if (chunk.length > remaining) {
        stderrChunks.push(chunk.subarray(0, remaining));
        stderrBytes += remaining;
        stderrTruncated = true;
      } else {
        stderrChunks.push(chunk);
        stderrBytes += chunk.length;
      }
    });

    child.on("error", (err) => {
      finish(null, null, err.message);
    });

    child.on("close", (code, signal) => {
      finish(code, signal);
    });

    if (options.signal) {
      onAbort = () => {
        if (settled || timedOut || aborted) return;
        aborted = true;
        clearTimeout(timer);
        killChildTree(child.pid, detached);
        settleFallbackTimer = setTimeout(() => {
          child.stdout?.destroy();
          child.stderr?.destroy();
          finish(null, "SIGKILL");
        }, 1500);
        settleFallbackTimer.unref();
      };
      options.signal.addEventListener("abort", onAbort, { once: true });
    }
  });
}

export const WATCH_MODE_TIMEOUT_HINT =
  "Hint: command looks like a watch/dev-server process; pass --run or a non-watch command.";

interface ShellToken {
  value: string;
  wasFullyQuoted: boolean;
}

const UNQUOTED_ESCAPABLE_CHARS = new Set([
  " ",
  "\t",
  ";",
  "&",
  "|",
  "(",
  ")",
  '"',
  "'",
  "\\",
  "<",
  ">",
]);

const ENV_ASSIGNMENT_RE = /^[A-Za-z_][A-Za-z0-9_]*=/;

const NPX_VALUE_FLAGS = new Set([
  "-p",
  "--package",
  "-c",
  "--call",
  "--prefix",
  "--userconfig",
  "--cache",
]);

const NPM_EXEC_VALUE_FLAGS = new Set([
  "-p",
  "--package",
  "-w",
  "--workspace",
  "--prefix",
  "--userconfig",
  "--cache",
]);

const PNPM_VALUE_FLAGS = new Set([
  "-C",
  "--dir",
  "-F",
  "--filter",
  "--filter-prod",
  "--config",
]);

const YARN_VALUE_FLAGS = new Set(["--cwd"]);
const BUN_VALUE_FLAGS = new Set(["--cwd", "-p", "--package"]);
const ENV_VALUE_FLAGS = new Set([
  "-u",
  "--unset",
  "-C",
  "--chdir",
  "-S",
  "--split-string",
]);

const YARN_NON_BIN_SUBCOMMANDS = new Set([
  "run",
  "test",
  "install",
  "add",
  "remove",
  "up",
  "upgrade",
  "publish",
  "pack",
  "init",
  "config",
  "cache",
  "info",
  "list",
  "why",
  "audit",
  "outdated",
  "link",
  "unlink",
  "version",
  "login",
  "logout",
  "set",
  "plugin",
  "npm",
  "node",
  "workspaces",
  "help",
]);

const FALSE_FLAG_VALUES = new Set(["", "false", "0", "no", "off"]);

// Only tools where `-w` actually means `--watch` (explicitly excluding `jest` where `-w` is `--maxWorkers`,
// plus `git`, `rg`, `grep`, `diff`, `prettier`, `npm`, `pnpm`, etc.).
const SHORT_W_WATCH_TOOLS = new Set([
  "tsc",
  "webpack",
  "rollup",
  "esbuild",
  "vite",
  "swc",
  "nodemon",
  "mocha",
  "parcel",
  "sass",
  "tailwindcss",
  "babel",
]);

const ALWAYS_WATCH_TOOLS = new Set(["nodemon", "ptw", "pytest-watch"]);
const DEV_SUBCOMMAND_TOOLS = new Set(["vite", "next", "nuxt", "astro", "remix"]);
const WATCH_SUBCOMMAND_TOOLS = new Set(["tsx", "cargo", "parcel"]);

function isPnpmDirectBinTool(name: string): boolean {
  return (
    name === "vitest" ||
    name === "jest" ||
    SHORT_W_WATCH_TOOLS.has(name) ||
    ALWAYS_WATCH_TOOLS.has(name) ||
    DEV_SUBCOMMAND_TOOLS.has(name) ||
    WATCH_SUBCOMMAND_TOOLS.has(name)
  );
}

const VITEST_NON_WATCH_SUBCOMMANDS = new Set([
  "run",
  "bench",
  "typecheck",
  "list",
  "related",
]);

const VITEST_VALUE_FLAGS = new Set([
  "-c",
  "--config",
  "-r",
  "--root",
  "--dir",
  "-t",
  "--testnamepattern",
  "--reporter",
  "--environment",
  "--pool",
  "--outputfile",
  "--project",
  "--mode",
  "--bail",
  "--retry",
  "--maxworkers",
  "--minworkers",
  "--maxconcurrency",
  "--testtimeout",
  "--hooktimeout",
  "--teardowntimeout",
  "--shard",
  "--exclude",
  "--include",
  "--setupfiles",
  "--globalsetup",
  "--merge-reports",
]);

const LONG_WATCH_FLAG_RE = /^--watch(?:all|-all|-files)?(?:=(.*))?$/i;
const NO_WATCH_FLAG_RE = /^--no-watch(?:all|-all|-files)?$/i;
const SHORT_W_FLAG_RE = /^-w(?:=(.*))?$/;
const RUN_FLAG_RE = /^--run(?:=(.*))?$/i;

function splitShellSegments(command: string): ShellToken[][] {
  const segments: ShellToken[][] = [];
  let currentSegment: ShellToken[] = [];
  let buf = "";
  let inToken = false;
  let sawUnquotedChar = false;
  let sawQuotedSpan = false;

  const flushToken = (): void => {
    if (!inToken) return;
    currentSegment.push({
      value: buf,
      wasFullyQuoted: sawQuotedSpan && !sawUnquotedChar,
    });
    buf = "";
    inToken = false;
    sawUnquotedChar = false;
    sawQuotedSpan = false;
  };

  const flushSegment = (): void => {
    flushToken();
    if (currentSegment.length > 0) {
      segments.push(currentSegment);
      currentSegment = [];
    }
  };

  for (let i = 0; i < command.length; i++) {
    const ch = command[i]!;

    if (ch === "'") {
      inToken = true;
      sawQuotedSpan = true;
      i++;
      while (i < command.length && command[i] !== "'") {
        buf += command[i]!;
        i++;
      }
      continue;
    }

    if (ch === '"') {
      inToken = true;
      sawQuotedSpan = true;
      i++;
      while (i < command.length && command[i] !== '"') {
        const inner = command[i]!;
        if (inner === "\\" && i + 1 < command.length) {
          const next = command[i + 1]!;
          if (next === "\n") {
            i += 2;
            continue;
          }
          if (next === "\r" && command[i + 2] === "\n") {
            i += 3;
            continue;
          }
          if (next === '"' || next === "\\" || next === "$" || next === "`") {
            buf += next;
            i += 2;
            continue;
          }
        }
        buf += inner;
        i++;
      }
      continue;
    }

    if (ch === "\\" && i + 1 < command.length) {
      const next = command[i + 1]!;
      if (next === "\n") {
        i++;
        continue;
      }
      if (next === "\r" && command[i + 2] === "\n") {
        i += 2;
        continue;
      }
      if (UNQUOTED_ESCAPABLE_CHARS.has(next)) {
        inToken = true;
        sawUnquotedChar = true;
        buf += next;
        i++;
        continue;
      }
      inToken = true;
      sawUnquotedChar = true;
      buf += ch;
      continue;
    }

    if (ch === "\n" || ch === "\r" || ch === ";") {
      flushSegment();
      continue;
    }

    if (ch === " " || ch === "\t") {
      flushToken();
      continue;
    }

    if (ch === "&") {
      const next = command[i + 1];
      if (next === "&") {
        flushSegment();
        i++;
        continue;
      }
      const prev = i > 0 ? command[i - 1] : "";
      if (prev === ">" || prev === "<" || next === ">") {
        inToken = true;
        sawUnquotedChar = true;
        buf += ch;
        continue;
      }
      flushSegment();
      continue;
    }

    if (ch === "|") {
      flushSegment();
      const next = command[i + 1];
      if (next === "|" || next === "&") {
        i++;
      }
      continue;
    }

    if (ch === "(" || ch === ")") {
      flushSegment();
      continue;
    }

    inToken = true;
    sawUnquotedChar = true;
    buf += ch;
  }

  flushSegment();
  return segments;
}

function normalizeCommandHead(rawToken: string): string {
  const lastSep = Math.max(rawToken.lastIndexOf("/"), rawToken.lastIndexOf("\\"));
  const base = (lastSep >= 0 ? rawToken.slice(lastSep + 1) : rawToken).toLowerCase();
  return base.replace(/\.(?:exe|cmd|bat|ps1)$/, "");
}

function skipRunnerFlags(
  tokens: ShellToken[],
  startIdx: number,
  valueFlags: ReadonlySet<string>,
): number {
  let idx = startIdx;
  while (idx < tokens.length) {
    const val = tokens[idx]!.value;
    if (val === "--") {
      return idx + 1;
    }
    if (!val.startsWith("-") || val === "-") {
      break;
    }
    idx++;
    if (!val.includes("=") && valueFlags.has(val) && idx < tokens.length) {
      idx++;
    }
  }
  return idx;
}

function unwrapSegmentCommand(
  tokens: ShellToken[],
): { head: string; args: ShellToken[] } | null {
  let idx = 0;

  for (let depth = 0; depth < 8 && idx < tokens.length; depth++) {
    while (
      idx < tokens.length &&
      !tokens[idx]!.wasFullyQuoted &&
      ENV_ASSIGNMENT_RE.test(tokens[idx]!.value)
    ) {
      idx++;
    }
    if (idx >= tokens.length) return null;

    const head = normalizeCommandHead(tokens[idx]!.value);

    if (head === "env") {
      const nextIdx = skipRunnerFlags(tokens, idx + 1, ENV_VALUE_FLAGS);
      if (nextIdx > idx && nextIdx < tokens.length) {
        idx = nextIdx;
        continue;
      }
      break;
    }

    if (head === "cross-env") {
      if (idx + 1 < tokens.length) {
        idx += 1;
        continue;
      }
      break;
    }

    if (head === "npx") {
      const nextIdx = skipRunnerFlags(tokens, idx + 1, NPX_VALUE_FLAGS);
      if (nextIdx < tokens.length) {
        idx = nextIdx;
        continue;
      }
      break;
    }

    if (head === "bunx") {
      const nextIdx = skipRunnerFlags(tokens, idx + 1, BUN_VALUE_FLAGS);
      if (nextIdx < tokens.length) {
        idx = nextIdx;
        continue;
      }
      break;
    }

    if (head === "bun") {
      const subIdx = skipRunnerFlags(tokens, idx + 1, BUN_VALUE_FLAGS);
      if (subIdx < tokens.length && tokens[subIdx]!.value.toLowerCase() === "x") {
        const nextIdx = skipRunnerFlags(tokens, subIdx + 1, BUN_VALUE_FLAGS);
        if (nextIdx < tokens.length) {
          idx = nextIdx;
          continue;
        }
      }
      break;
    }

    if (head === "npm") {
      const subIdx = skipRunnerFlags(tokens, idx + 1, NPM_EXEC_VALUE_FLAGS);
      if (subIdx < tokens.length && tokens[subIdx]!.value.toLowerCase() === "exec") {
        const nextIdx = skipRunnerFlags(tokens, subIdx + 1, NPM_EXEC_VALUE_FLAGS);
        if (nextIdx < tokens.length) {
          idx = nextIdx;
          continue;
        }
      }
      break;
    }

    if (head === "pnpm") {
      const subIdx = skipRunnerFlags(tokens, idx + 1, PNPM_VALUE_FLAGS);
      if (subIdx < tokens.length) {
        const sub = tokens[subIdx]!.value.toLowerCase();
        if (sub === "exec" || sub === "dlx") {
          const nextIdx = skipRunnerFlags(tokens, subIdx + 1, PNPM_VALUE_FLAGS);
          if (nextIdx < tokens.length) {
            idx = nextIdx;
            continue;
          }
        } else if (isPnpmDirectBinTool(normalizeCommandHead(tokens[subIdx]!.value))) {
          idx = subIdx;
          continue;
        }
      }
      break;
    }

    if (head === "yarn") {
      let subIdx = skipRunnerFlags(tokens, idx + 1, YARN_VALUE_FLAGS);
      if (
        subIdx + 2 < tokens.length &&
        tokens[subIdx]!.value.toLowerCase() === "workspace"
      ) {
        subIdx += 2;
      }
      if (subIdx < tokens.length) {
        const sub = tokens[subIdx]!.value.toLowerCase();
        if (sub === "dlx" || sub === "exec") {
          const nextIdx = skipRunnerFlags(tokens, subIdx + 1, YARN_VALUE_FLAGS);
          if (nextIdx < tokens.length) {
            idx = nextIdx;
            continue;
          }
        } else if (!YARN_NON_BIN_SUBCOMMANDS.has(sub)) {
          idx = subIdx;
          continue;
        }
      }
      break;
    }

    break;
  }

  if (idx >= tokens.length) return null;
  return {
    head: normalizeCommandHead(tokens[idx]!.value),
    args: tokens.slice(idx + 1),
  };
}

function findFirstPositionalArg(
  args: ShellToken[],
  valueFlags?: ReadonlySet<string>,
  skipPlusPrefix = false,
): string | null {
  for (let i = 0; i < args.length; i++) {
    const val = args[i]!.value;
    if (val === "--") return null;
    if (skipPlusPrefix && val.startsWith("+")) continue;
    if (val.startsWith("-") && val !== "-") {
      if (
        valueFlags &&
        !val.includes("=") &&
        valueFlags.has(val.toLowerCase()) &&
        i + 1 < args.length
      ) {
        i++;
      }
      continue;
    }
    return val;
  }
  return null;
}

function isSegmentWatchMode(tokens: ShellToken[]): boolean {
  const unwrapped = unwrapSegmentCommand(tokens);
  if (!unwrapped) return false;
  const { head, args } = unwrapped;

  let watchFlagState: "none" | "on" | "off" = "none";
  let hasHelpOrVersion = false;
  let hasVitestNonWatchFlag = false;
  let sawDoubleDash = false;

  for (let i = 0; i < args.length; i++) {
    const tok = args[i]!;
    const val = tok.value;

    if (val === "--" && !tok.wasFullyQuoted) {
      sawDoubleDash = true;
      continue;
    }

    if (sawDoubleDash) {
      continue;
    }

    if (!tok.wasFullyQuoted) {
      const lower = val.toLowerCase();
      if (lower === "--help" || val === "-h" || lower === "--version") {
        hasHelpOrVersion = true;
      }
      if (val === "-v" || val === "-V") {
        hasVitestNonWatchFlag = true;
      }
      const runMatch = RUN_FLAG_RE.exec(val);
      if (runMatch) {
        const inlineVal = runMatch[1];
        if (inlineVal === undefined) {
          const next = args[i + 1];
          const nextLower = next?.value.trim().toLowerCase();
          if (nextLower !== undefined && FALSE_FLAG_VALUES.has(nextLower)) {
            i++;
          } else {
            hasVitestNonWatchFlag = true;
          }
        } else if (!FALSE_FLAG_VALUES.has(inlineVal.trim().toLowerCase())) {
          hasVitestNonWatchFlag = true;
        }
        continue;
      }
    }

    if (NO_WATCH_FLAG_RE.test(val)) {
      watchFlagState = "off";
      continue;
    }

    const longWatchMatch = LONG_WATCH_FLAG_RE.exec(val);
    if (longWatchMatch) {
      const inlineVal = longWatchMatch[1];
      if (inlineVal !== undefined) {
        if (FALSE_FLAG_VALUES.has(inlineVal.trim().toLowerCase())) {
          watchFlagState = "off";
        } else if (!tok.wasFullyQuoted) {
          watchFlagState = "on";
        }
      } else {
        const next = args[i + 1];
        const nextLower = next?.value.trim().toLowerCase();
        if (nextLower !== undefined && FALSE_FLAG_VALUES.has(nextLower)) {
          watchFlagState = "off";
          i++;
        } else if (!tok.wasFullyQuoted) {
          watchFlagState = "on";
        }
      }
      continue;
    }

    if (SHORT_W_WATCH_TOOLS.has(head) && !tok.wasFullyQuoted) {
      const shortWMatch = SHORT_W_FLAG_RE.exec(val);
      if (shortWMatch) {
        const inlineVal = shortWMatch[1];
        if (inlineVal !== undefined) {
          if (FALSE_FLAG_VALUES.has(inlineVal.trim().toLowerCase())) {
            watchFlagState = "off";
          } else {
            watchFlagState = "on";
          }
        } else {
          const next = args[i + 1];
          const nextLower = next?.value.trim().toLowerCase();
          if (nextLower !== undefined && FALSE_FLAG_VALUES.has(nextLower)) {
            watchFlagState = "off";
            i++;
          } else {
            watchFlagState = "on";
          }
        }
      }
    }
  }

  if (hasHelpOrVersion) return false;
  if (head === "vitest" && hasVitestNonWatchFlag) return false;
  if (watchFlagState === "on") return true;

  if (ALWAYS_WATCH_TOOLS.has(head)) {
    return watchFlagState !== "off";
  }

  if (head === "vitest") {
    if (watchFlagState === "off") return false;
    const subcmd = findFirstPositionalArg(args, VITEST_VALUE_FLAGS);
    if (subcmd && VITEST_NON_WATCH_SUBCOMMANDS.has(subcmd.toLowerCase())) {
      return false;
    }
    return true;
  }

  if (DEV_SUBCOMMAND_TOOLS.has(head)) {
    const subcmd = findFirstPositionalArg(args);
    return subcmd?.toLowerCase() === "dev";
  }

  if (WATCH_SUBCOMMAND_TOOLS.has(head)) {
    const subcmd = findFirstPositionalArg(args, undefined, head === "cargo");
    return subcmd?.toLowerCase() === "watch";
  }

  return false;
}

/**
 * Returns a concise hint when any command segment of a timed-out command
 * matches common watch-mode or dev-server CLI patterns that do not exit on
 * their own. Unwraps trivial Windows PowerShell wrappers before inspection.
 */
export function detectWatchModeHint(command: string): string | null {
  const trimmed = command.trim();
  if (!trimmed) return null;
  const unwrapped = unwrapTrivialWindowsPowerShellCommand(trimmed);
  const effective =
    unwrapped !== trimmed
      ? unwrapped
      : (extractExplicitWindowsPowerShellInvocation(trimmed)?.script ?? trimmed);
  for (const segment of splitShellSegments(effective)) {
    if (isSegmentWatchMode(segment)) {
      return WATCH_MODE_TIMEOUT_HINT;
    }
  }
  return null;
}

/**
 * Defaults `CI=1` when unset so non-interactive test runners (vitest, jest,
 * react-scripts, next lint, etc.) exit instead of entering watch/prompt mode,
 * while preserving any explicit caller `CI` value (including `""`, `"0"`, or `"false"`).
 * Composes with `buildSpawnEnv` when called against the live `process.env` so
 * GUI `PATH` enrichment is preserved.
 */
export function buildNonInteractiveCheckEnv(
  baseEnv?: NodeJS.ProcessEnv,
  platform: NodeJS.Platform = process.platform,
): NodeJS.ProcessEnv {
  const effectiveBase =
    baseEnv === undefined || baseEnv === process.env
      ? buildSpawnEnv(process.env, platform)
      : baseEnv;
  const result: NodeJS.ProcessEnv = { ...effectiveBase };
  if (!hasDefinedEnvKey(effectiveBase, "CI", platform)) {
    result.CI = "1";
  }
  return result;
}

let cachedRgAvailable: boolean | null = null;
let cachedRgAvailableBin: string | null = null;
let pendingRgProbe: Promise<boolean> | null = null;
let pendingRgProbeBin: string | null = null;

export async function isRipgrepAvailable(): Promise<boolean> {
  const rgBin = resolveRipgrepBinary(process.env);
  if (!rgBin) {
    cachedRgAvailable = false;
    cachedRgAvailableBin = null;
    pendingRgProbe = null;
    pendingRgProbeBin = null;
    return false;
  }
  if (cachedRgAvailable !== null && cachedRgAvailableBin === rgBin) {
    return cachedRgAvailable;
  }
  if (pendingRgProbe && pendingRgProbeBin === rgBin) {
    return pendingRgProbe;
  }

  let probe: Promise<boolean> | null = null;
  probe = (async () => {
    try {
      const res = await execBinaryAsync(rgBin, ["--version"], {
        cwd: os.tmpdir(),
        timeoutMs: 2000,
        maxOutputBytes: 4096,
      });
      const available = !res.error && !res.timedOut && res.exitCode === 0;
      if (!res.timedOut && pendingRgProbe === probe) {
        cachedRgAvailable = available;
        cachedRgAvailableBin = rgBin;
      }
      return available;
    } finally {
      if (pendingRgProbe === probe) {
        pendingRgProbe = null;
        pendingRgProbeBin = null;
      }
    }
  })();

  pendingRgProbe = probe;
  pendingRgProbeBin = rgBin;
  return probe;
}

export function resetRipgrepCache(): void {
  cachedRgAvailable = null;
  cachedRgAvailableBin = null;
  pendingRgProbe = null;
  pendingRgProbeBin = null;
  cachedRgBinaryKey = null;
  cachedRgBinaryValue = null;
  resetEnrichedPathCache();
}

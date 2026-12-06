import fs from "node:fs";
import path from "node:path";
import { detectUtf16Bom, hasUtf8Bom, toPosixPath } from "./fs-utils.js";
import { sliceSafeChars, stripAnsi } from "./output-filter.js";

export interface HydrateErrorContextOptions {
  cwd: string;
  maxExtraChars: number;
  maxExtraBytes?: number;
  maxSites?: number; // default 3
  contextRadius?: number; // default 2 (±2 lines)
}

interface CandidateSite {
  rawPath: string;
  line: number;
  severity: "error" | "warning";
}

const MAX_SOURCE_FILE_BYTES = 512 * 1024;
const MAX_SOURCE_LINE_CHARS = 160;
const MIN_HYDRATE_BUDGET = 120;
const MAX_PROBES = 30;

// TypeScript / MSBuild: path(line,col): error|warning ...  or  path(line): error|warning ...
const PAREN_DIAG_RE =
  /^\s*(?:[-*]\s+)?((?:[A-Za-z]:[\\/])?[^():\r\n]+?)\((\d+)(?:,\d+)?\)\s*:\s*(?:fatal\s+)?(error|warning)\b/i;

// Colon-delimited: path:line:col: error ... | path:line: error ... | path:line:col - error ...
// Also accepts Go compiler (`foo.go:14:2: undefined: x`) and flake8/ruff (`foo.py:10:5: E501 ...`).
const COLON_ERR_RE =
  /^\s*(?:[-*]\s+)?((?:[A-Za-z]:[\\/])?[^:\r\n]+?):(\d+)(?::(\d+))?(?::|\s+-\s+)\s*(.+)$/;

// Python traceback: File "path", line N
const PY_TRACE_RE = /^\s*File\s+"([^"\r\n]+)",\s*line\s+(\d+)\b/;
const PY_TRACE_HEADER_RE = /^\s*Traceback\s+\(most recent call last\):/i;
const OMISSION_MARKER_RE = /^\.\.\.\s+(?:\[truncated:|\()/;

function hasExistingCodeFrames(text: string): boolean {
  // Vitest / Jest / Babel / ESLint / Rust numbered pipe code frames: `  12 | code` or `> 12 | code`
  if (/^\s*(?:>\s*)?\d+\s*\|\s/m.test(text)) return true;
  // Rust `--> file:line:col` paired with ` |` gutter
  if (/^\s*-->\s+\S+:\d+:\d+/m.test(text) && /^\s*\d*\s*\|/m.test(text)) return true;
  // tsc --pretty source line + tilde underline (`12   const x = 1;\n     ~~~`)
  if (/^\s*\d+\s{2,}\S.*\r?\n\s+~{2,}\s*$/m.test(text)) return true;
  return false;
}

function isInsideDir(targetPath: string, rootDir: string): boolean {
  const rel = path.relative(rootDir, targetPath);
  if (!rel) return false;
  return rel !== ".." && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel);
}

function isSensitiveFile(filePath: string): boolean {
  const base = path.basename(filePath).toLowerCase();
  if (!base) return false;
  if (
    base === ".env" ||
    base.startsWith(".env.") ||
    base === ".npmrc" ||
    base === ".netrc" ||
    base.startsWith("id_rsa") ||
    base.startsWith("id_ed25519")
  ) {
    return true;
  }
  return (
    base.endsWith(".pem") ||
    base.endsWith(".key") ||
    base.endsWith(".p12") ||
    base.endsWith(".pfx")
  );
}

function parseValidCandidate(
  rawPath: string,
  rawLine: string,
  severity: "error" | "warning",
): CandidateSite | null {
  const cleanedPath = rawPath.trim();
  if (
    !cleanedPath ||
    cleanedPath.includes("://") ||
    cleanedPath.includes("\0") ||
    cleanedPath.startsWith("-")
  ) {
    return null;
  }
  const lineNum = Number.parseInt(rawLine, 10);
  if (!Number.isSafeInteger(lineNum) || lineNum < 1) return null;
  return { rawPath: cleanedPath, line: lineNum, severity };
}

function extractCandidateSites(failureText: string): CandidateSite[] {
  const errorCandidates: CandidateSite[] = [];
  const warningCandidates: CandidateSite[] = [];
  const pendingPyFrames: CandidateSite[] = [];
  const lines = failureText.split(/\r?\n/);

  const flushPyFrames = (): void => {
    // Emit Python traceback frames innermost-first (bottom-up) so maxSites=3
    // hydrates the failing leaf frame rather than outermost caller boilerplate.
    for (let k = pendingPyFrames.length - 1; k >= 0; k--) {
      errorCandidates.push(pendingPyFrames[k]!);
    }
    pendingPyFrames.length = 0;
  };

  for (const line of lines) {
    if (!line.trim()) continue;

    if (PY_TRACE_HEADER_RE.test(line)) {
      flushPyFrames();
      continue;
    }

    const pyMatch = PY_TRACE_RE.exec(line);
    if (pyMatch) {
      const cand = parseValidCandidate(pyMatch[1]!, pyMatch[2]!, "error");
      if (cand) pendingPyFrames.push(cand);
      continue;
    }

    const parenMatch = PAREN_DIAG_RE.exec(line);
    if (parenMatch) {
      flushPyFrames();
      const severity =
        parenMatch[3]!.toLowerCase() === "warning" ? "warning" : "error";
      const cand = parseValidCandidate(parenMatch[1]!, parenMatch[2]!, severity);
      if (cand) {
        (severity === "error" ? errorCandidates : warningCandidates).push(cand);
      }
      continue;
    }

    const colonMatch = COLON_ERR_RE.exec(line);
    if (colonMatch) {
      const candidatePath = colonMatch[1]!.trim();
      const hasCol = colonMatch[3] !== undefined;
      const msg = colonMatch[4]!.trim();
      const isErrorMsg =
        /^(?:(?:fatal|syntax|type|runtime|parse|compile|build)\s+)?error\b/i.test(msg) ||
        /^(?:TS\d{4}|[EF]\d{3,4})\b/.test(msg);
      const isWarningMsg =
        !isErrorMsg &&
        (/^warning\b/i.test(msg) || /^W\d{3,4}\b/.test(msg));
      const isGoError = !isErrorMsg && !isWarningMsg && hasCol && /\.go$/i.test(candidatePath);

      if (isErrorMsg || isWarningMsg || isGoError) {
        flushPyFrames();
        const severity: "error" | "warning" = isWarningMsg ? "warning" : "error";
        const cand = parseValidCandidate(candidatePath, colonMatch[2]!, severity);
        if (cand) {
          (severity === "error" ? errorCandidates : warningCandidates).push(cand);
        }
        continue;
      }
    }

    if (
      pendingPyFrames.length > 0 &&
      !/^\s/.test(line) &&
      !OMISSION_MARKER_RE.test(line)
    ) {
      flushPyFrames();
    }
  }

  flushPyFrames();
  // Prioritize actual errors ahead of warning diagnostics so warnings never crowd out real errors.
  return errorCandidates.concat(warningCandidates);
}

function formatSnippet(
  relPath: string,
  lines: string[],
  targetLine: number,
  radius: number,
): string {
  const start = Math.max(1, targetLine - radius);
  const end = Math.min(lines.length, targetLine + radius);
  const width = String(end).length;
  const out: string[] = [`@ ${relPath}:${start}-${end}`];
  for (let ln = start; ln <= end; ln++) {
    const marker = ln === targetLine ? "> " : "  ";
    const num = String(ln).padStart(width, " ");
    let content = lines[ln - 1] ?? "";
    if (content.length > MAX_SOURCE_LINE_CHARS) {
      content = `${sliceSafeChars(content, MAX_SOURCE_LINE_CHARS - 3)}...`;
    }
    out.push(`${marker}${num}: ${content}`);
  }
  return out.join("\n");
}

export function hydrateErrorContext(
  failureText: string,
  options: HydrateErrorContextOptions,
): string | null {
  if (!failureText || !options?.cwd) return null;
  if (!Number.isFinite(options.maxExtraChars)) return null;
  const charCap = Math.trunc(options.maxExtraChars);
  if (charCap < MIN_HYDRATE_BUDGET) return null;

  const byteCap =
    options.maxExtraBytes !== undefined && Number.isFinite(options.maxExtraBytes)
      ? Math.trunc(options.maxExtraBytes)
      : Number.POSITIVE_INFINITY;
  if (byteCap < MIN_HYDRATE_BUDGET) return null;

  const cleanText = failureText.includes("\x1b") ? stripAnsi(failureText) : failureText;
  if (hasExistingCodeFrames(cleanText)) return null;

  const maxSites = Math.max(1, Math.min(10, Math.trunc(options.maxSites ?? 3)));
  const radius = Math.max(0, Math.min(5, Math.trunc(options.contextRadius ?? 2)));

  const cwdAbs = path.resolve(options.cwd);
  let cwdReal: string;
  try {
    cwdReal = fs.realpathSync(cwdAbs);
  } catch {
    return null;
  }

  const candidates = extractCandidateSites(cleanText);
  if (candidates.length === 0) return null;

  const realPathCache = new Map<string, string | null>();
  const fileLinesCache = new Map<string, string[] | null>();
  const seenKeys = new Set<string>();
  const resolvedSites: Array<{ relPath: string; lines: string[]; line: number }> = [];
  let unmatchedProbes = 0;

  for (const cand of candidates) {
    if (resolvedSites.length >= maxSites) break;

    const candidateAbs = path.resolve(cwdAbs, cand.rawPath);
    if (!isInsideDir(candidateAbs, cwdAbs) && !isInsideDir(candidateAbs, cwdReal)) {
      continue;
    }
    if (isSensitiveFile(candidateAbs)) {
      continue;
    }

    let realPath = realPathCache.get(candidateAbs);
    let isNewRealPath = false;
    if (realPath === undefined) {
      if (unmatchedProbes >= MAX_PROBES) break;
      isNewRealPath = true;
      try {
        const resolved = fs.realpathSync(candidateAbs);
        if (!isInsideDir(resolved, cwdReal) || isSensitiveFile(resolved)) {
          realPath = null;
          unmatchedProbes++;
        } else {
          realPath = resolved;
        }
      } catch {
        realPath = null;
        unmatchedProbes++;
      }
      realPathCache.set(candidateAbs, realPath);
    }
    if (!realPath) continue;

    const dedupeKey = `${realPath}:${cand.line}`;
    if (seenKeys.has(dedupeKey)) continue;

    let fileLines = fileLinesCache.get(realPath);
    let isNewlyLoadedFile = false;
    if (fileLines === undefined) {
      if (unmatchedProbes >= MAX_PROBES) break;
      isNewlyLoadedFile = true;
      try {
        const stat = fs.statSync(realPath);
        if (!stat.isFile() || stat.size <= 0 || stat.size > MAX_SOURCE_FILE_BYTES) {
          fileLines = null;
        } else {
          const buf = fs.readFileSync(realPath);
          if (buf.includes(0) || detectUtf16Bom(buf)) {
            fileLines = null;
          } else {
            const text = (hasUtf8Bom(buf) ? buf.subarray(3) : buf)
              .toString("utf8")
              .replace(/\r\n/g, "\n");
            fileLines = (text.endsWith("\n") ? text.slice(0, -1) : text).split("\n");
          }
        }
      } catch {
        fileLines = null;
      }
      fileLinesCache.set(realPath, fileLines);
    }

    if (!fileLines || cand.line < 1 || cand.line > fileLines.length) {
      if (isNewRealPath || isNewlyLoadedFile) unmatchedProbes++;
      continue;
    }

    seenKeys.add(dedupeKey);
    resolvedSites.push({
      relPath: toPosixPath(path.relative(cwdReal, realPath)),
      lines: fileLines,
      line: cand.line,
    });
  }

  if (resolvedSites.length === 0) return null;

  const prefix = "Source context:\n";
  const accepted: string[] = [];

  for (const site of resolvedSites) {
    const radii = accepted.length === 0 ? [radius, Math.min(1, radius), 0] : [radius];
    let fitted: string | null = null;
    for (const r of radii) {
      const snippet = formatSnippet(site.relPath, site.lines, site.line, r);
      const nextText = `${prefix}${accepted.concat(snippet).join("\n")}`;
      if (
        nextText.length <= charCap &&
        Buffer.byteLength(nextText, "utf8") <= byteCap
      ) {
        fitted = snippet;
        break;
      }
    }
    if (fitted) {
      accepted.push(fitted);
    }
  }

  if (accepted.length === 0) return null;
  const output = `${prefix}${accepted.join("\n")}`;
  if (output.length > charCap || Buffer.byteLength(output, "utf8") > byteCap) {
    return null;
  }
  return output;
}

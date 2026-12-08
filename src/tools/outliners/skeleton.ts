import path from "node:path";
import { sliceSafeChars } from "../../utils/output-filter.js";
import { scanBracesOnLine } from "./brace-scanner.js";
import type { BraceLang, ScanState, SymbolEntry } from "./types.js";

export type SkeletonLang = "ts" | "py" | "go" | "rust" | "clike";

export interface SkeletonPartialSpec {
  docLines: string[];
  declLines: string[];
  memberChunks: string[];
  extraOmittedCount?: number;
  closingLine?: string;
  memberIndent: string;
  unitLabel: "members" | "lines";
}

export interface SkeletonBlock {
  text: string;
  partial?: SkeletonPartialSpec;
}

export type BuiltSkeletonSection =
  | { kind: "skeleton"; header: string; blocks: SkeletonBlock[]; fullText: string }
  | { kind: "outline"; header: string; symbols: SymbolEntry[]; fullText: string }
  | { kind: "static"; fullText: string };

const SKELETON_EXT_MAP: Record<string, SkeletonLang> = {
  ".ts": "ts",
  ".tsx": "ts",
  ".mts": "ts",
  ".cts": "ts",
  ".js": "ts",
  ".jsx": "ts",
  ".mjs": "ts",
  ".cjs": "ts",
  ".py": "py",
  ".pyi": "py",
  ".go": "go",
  ".rs": "rust",
  ".java": "clike",
  ".kt": "clike",
  ".kts": "clike",
  ".cs": "clike",
  ".swift": "clike",
  ".c": "clike",
  ".cc": "clike",
  ".cpp": "clike",
  ".cxx": "clike",
  ".h": "clike",
  ".hpp": "clike",
  ".hh": "clike",
  ".hxx": "clike",
};

const SKELETON_TYPE_KINDS = new Set([
  "interface",
  "type",
  "enum",
  "struct",
  "trait",
  "record",
  "protocol",
  "union",
]);

const SKELETON_CONTAINER_KINDS = new Set(["class", "impl", "namespace", "mod"]);

function skeletonBraceLang(lang: SkeletonLang): BraceLang {
  return lang === "ts" ? "js" : lang === "go" ? "go" : lang === "rust" ? "rust" : "c";
}

function capSkeletonLine(line: string, maxLen = 140): string {
  return line.length <= maxLen ? line : `${sliceSafeChars(line, maxLen - 3)}...`;
}

export function formatSymbolLine(s: SymbolEntry): string {
  const indent = "  ".repeat(s.depth);
  const span =
    s.endLine > s.startLine ? `L${s.startLine}-L${s.endLine}` : `L${s.startLine}`;
  const detail = s.detail ? ` ${s.detail}` : "";
  return `${indent}${span} [${s.kind}] ${s.name}${detail}`;
}

export function formatStandardOutlineSection(
  relPath: string,
  lines: string[],
  symbols: SymbolEntry[],
  headerSuffix = "",
):
  | { kind: "outline"; header: string; symbols: SymbolEntry[]; fullText: string }
  | { kind: "static"; fullText: string } {
  const header = `## Outline: ${relPath} (${lines.length} lines)${headerSuffix}`;
  if (symbols.length === 0) {
    return {
      kind: "static",
      fullText: `${header}\n(no top-level symbols detected)`,
    };
  }
  return {
    kind: "outline",
    header,
    symbols,
    fullText: `${header}\n${symbols.map(formatSymbolLine).join("\n")}`,
  };
}

function advancePythonTripleQuote(
  line: string,
  activeTriple: '"""' | "'''" | null,
): '"""' | "'''" | null {
  let active = activeTriple;
  let j = 0;
  while (j < line.length) {
    if (active) {
      if (line[j] === "\\") {
        j += 2;
        continue;
      }
      if (line.startsWith(active, j)) {
        active = null;
        j += 3;
        continue;
      }
      j++;
    } else {
      const ch = line[j]!;
      if (ch === "#") break;
      if (line.startsWith('"""', j) || line.startsWith("'''", j)) {
        active = line.startsWith('"""', j) ? '"""' : "'''";
        j += 3;
        continue;
      }
      if (ch === '"' || ch === "'") {
        j++;
        while (j < line.length && line[j] !== ch) {
          if (line[j] === "\\") j += 2;
          else j++;
        }
        if (j < line.length) j++;
        continue;
      }
      j++;
    }
  }
  return active;
}

function extractSkeletonImports(lines: string[], lang: SkeletonLang): string[] {
  const imports: string[] = [];
  const state: ScanState = {
    inBlockComment: false,
    templateExprStack: [],
    inBacktick: false,
  };
  const bLang = lang === "py" ? "c" : skeletonBraceLang(lang);
  let pyTriple: '"""' | "'''" | null = null;

  const collapseUntil = (
    start: number,
    maxSpan: number,
    done: (t: string) => boolean,
  ): number => {
    const parts = [lines[start]!.trim()];
    let j = start + 1;
    const lim = Math.min(lines.length, start + maxSpan);
    while (j < lim) {
      const t = lines[j]!.trim();
      if (t && !(lang === "py" && t.startsWith("#"))) parts.push(t);
      if (done(t)) break;
      j++;
    }
    imports.push(capSkeletonLine(parts.join(" ").replace(/\s+/g, " ")));
    return Math.min(j, lines.length - 1);
  };

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!;
    if (lang === "py") {
      const wasInTriple = pyTriple !== null;
      pyTriple = advancePythonTripleQuote(line, pyTriple);
      if (wasInTriple) continue;
    } else {
      const skip =
        state.inBlockComment || state.inBacktick || (state.rustRawHashes ?? -1) >= 0;
      scanBracesOnLine(line, state, bLang);
      if (skip) continue;
    }
    const t = line.trim();
    if (!t) continue;
    const indented = line.startsWith(" ") || line.startsWith("\t");

    if (lang === "ts" && !indented) {
      if (/^import\b(?!\s*\()/.test(t)) {
        if (t.includes("{") && !t.includes("}") && !/;\s*$/.test(t)) {
          i = collapseUntil(i, 30, (s) => /\bfrom\s+['"`]/.test(s) || s.endsWith(";"));
        } else {
          imports.push(capSkeletonLine(t));
        }
      } else if (/^(?:const|let|var)\s+[^=]+=\s*require\s*\(/.test(t)) {
        imports.push(capSkeletonLine(t));
      }
    } else if (
      lang === "py" &&
      !indented &&
      /^(?:import\s+\S|from\s+\S+\s+import\b)/.test(t)
    ) {
      if (t.includes("(") && !t.includes(")")) {
        i = collapseUntil(i, 20, (s) => s.includes(")"));
      } else {
        imports.push(capSkeletonLine(t));
      }
    } else if (lang === "go") {
      if (/^import\s*\(/.test(t)) {
        let j = i + 1;
        while (j < lines.length && !lines[j]!.trim().startsWith(")")) {
          const spec = lines[j]!.trim().replace(/\/\/.*$/, "").trim();
          if (spec.includes('"')) imports.push(capSkeletonLine(`import ${spec}`));
          j++;
        }
        i = Math.min(j, lines.length - 1);
      } else if (/^import\s+(?:[A-Za-z_.]\w*\s+)?"/.test(t)) {
        imports.push(capSkeletonLine(t));
      }
    } else if (
      lang === "rust" &&
      !indented &&
      /^(?:pub(?:\([^)]*\))?\s+)?(?:use|extern\s+crate)\s+/.test(t)
    ) {
      if (!t.endsWith(";")) i = collapseUntil(i, 20, (s) => s.endsWith(";"));
      else imports.push(capSkeletonLine(t));
    } else if (
      lang === "clike" &&
      /^(?:import\s+|using\s+(?!\()|#include\s+[<"])/.test(t)
    ) {
      imports.push(capSkeletonLine(t));
    }
  }

  if (imports.length <= 6) return imports;
  const cmt = lang === "py" ? "#" : "//";
  return [...imports.slice(0, 6), `${cmt} ... (+${imports.length - 6} more imports)`];
}

function extractPrecedingDoc(
  lines: string[],
  startIdx: number,
  minIdx: number,
  lang: SkeletonLang,
): string[] {
  const prevIdx = startIdx - 1;
  if (prevIdx < minIdx || prevIdx < 0) return [];
  const prevTrim = lines[prevIdx]!.trim();
  if (!prevTrim) return [];

  const linePrefix = lang === "py" ? "#" : "//";
  if (prevTrim.startsWith(linePrefix)) {
    const block: string[] = [];
    for (let k = prevIdx; k >= minIdx && prevIdx - k < 12; k--) {
      const t = lines[k]!.trim();
      if (!t.startsWith(linePrefix)) break;
      const body = t
        .replace(lang === "py" ? /^#+\s*/ : /^\/+\s*/, "")
        .replace(/^[-=*_]+$/, "");
      if (body.length > 0) block.unshift(lines[k]!);
    }
    return block.slice(0, 2);
  }
  if (lang !== "py" && prevTrim.endsWith("*/")) {
    let openIdx = prevIdx;
    while (
      openIdx >= minIdx &&
      prevIdx - openIdx < 20 &&
      !lines[openIdx]!.includes("/*")
    ) {
      openIdx--;
    }
    if (openIdx < minIdx) return [];
    const openTrim = lines[openIdx]!.trim();
    if (!openTrim.startsWith("/*")) return [];
    if (openIdx === prevIdx) {
      if (openTrim.indexOf("*/") !== openTrim.length - 2) return [];
    } else if (openTrim.includes("*/")) {
      return [];
    }
    if (prevIdx - openIdx + 1 <= 2) return lines.slice(openIdx, prevIdx + 1);
    const ind = /^[ \t]*/.exec(lines[startIdx]!)?.[0] ?? "";
    const summary: string[] = [];
    for (let k = openIdx; k <= prevIdx && summary.length < 2; k++) {
      const c = lines[k]!
        .trim()
        .replace(/^\/\*+\s?/, "")
        .replace(/\*+\/$/, "")
        .replace(/^\*\s?/, "")
        .trim();
      if (c && !c.startsWith("@") && !/^[-=*_]+$/.test(c)) summary.push(c);
    }
    if (summary.length === 1) return [`${ind}/** ${summary[0]} */`];
    if (summary.length === 2) {
      return [`${ind}/** ${summary[0]}`, `${ind} * ${summary[1]} */`];
    }
  }
  return [];
}

function collapseBraceCallable(
  lines: string[],
  startLine: number,
  endLine: number,
  lang: SkeletonLang,
  isContainer = false,
): { outLines: string[]; headerEndLine: number } {
  const startIdx = startLine - 1;
  const endIdx = Math.min(lines.length - 1, endLine - 1);
  const bLang = skeletonBraceLang(lang);
  const state: ScanState = {
    inBlockComment: false,
    templateExprStack: [],
    inBacktick: false,
    parenDepth: 0,
  };
  const sigLines: string[] = [];
  const maxIdx = Math.min(endIdx, startIdx + 5);

  for (let i = startIdx; i <= maxIdx; i++) {
    const line = lines[i]!;
    const scan = scanBracesOnLine(line, state, bLang, true, false);
    if (scan.open > scan.close && scan.lastTopOpenIdx >= 0) {
      const before = line.slice(0, scan.lastTopOpenIdx).trimEnd();
      const suffix = isContainer ? "{" : `{ ... } // L${startLine}-L${endLine}`;
      if (before.trim()) {
        sigLines.push(`${before} ${suffix}`);
      } else if (sigLines.length > 0) {
        sigLines[sigLines.length - 1] =
          `${sigLines[sigLines.length - 1]!.trimEnd()} ${suffix}`;
      } else {
        sigLines.push(
          isContainer
            ? line.trimEnd()
            : `${/^[ \t]*/.exec(line)?.[0] ?? ""}${suffix}`,
        );
      }
      return { outLines: sigLines, headerEndLine: i + 1 };
    }
    sigLines.push(line);
    if (
      i === endIdx ||
      (scan.endsWithSemi && (state.parenDepth ?? 0) === 0 && scan.open === scan.close)
    ) {
      return { outLines: sigLines, headerEndLine: i + 1 };
    }
  }

  if (sigLines.length > 0) {
    const last = sigLines[sigLines.length - 1]!.trimEnd();
    if (isContainer) {
      if (!last.endsWith("{")) sigLines[sigLines.length - 1] = `${last} ... {`;
    } else if (endLine > startLine) {
      sigLines[sigLines.length - 1] =
        `${last}${maxIdx < endIdx ? ` ... { ... } // L${startLine}-L${endLine}` : ` // L${startLine}-L${endLine}`}`;
    }
  }
  return { outLines: sigLines, headerEndLine: maxIdx + 1 };
}

function collapsePythonCallable(
  lines: string[],
  startLine: number,
  endLine: number,
  isClass = false,
): { outLines: string[]; headerEndLine: number } {
  const startIdx = startLine - 1;
  const endIdx = Math.min(lines.length - 1, endLine - 1);
  let defIdx = startIdx;
  for (let k = startIdx; k <= Math.min(endIdx, startIdx + 12); k++) {
    if (/^[ \t]*(?:async\s+def|def|class)\b/.test(lines[k]!)) {
      defIdx = k;
      break;
    }
  }
  const outLines: string[] = [];
  for (let k = startIdx; k < defIdx && outLines.length < 2; k++) {
    if (lines[k]!.trim().startsWith("@")) outLines.push(lines[k]!);
  }
  let bracketDepth = 0;
  let quote: string | null = null;
  const maxIdx = Math.min(endIdx, defIdx + 5);
  for (let i = defIdx; i <= maxIdx; i++) {
    const line = lines[i]!;
    let colonPos = -1;
    for (let j = 0; j < line.length; ) {
      if (quote) {
        if (line[j] === "\\") {
          j += 2;
          continue;
        }
        if (line.startsWith(quote, j)) {
          j += quote.length;
          quote = null;
          continue;
        }
        j++;
      } else {
        const ch = line[j]!;
        if (ch === "#") break;
        if (line.startsWith('"""', j) || line.startsWith("'''", j)) {
          quote = line.slice(j, j + 3);
          j += 3;
          continue;
        }
        if (ch === '"' || ch === "'") {
          quote = ch;
          j++;
          continue;
        }
        if ("([{".includes(ch)) bracketDepth++;
        else if (")]}".includes(ch)) bracketDepth = Math.max(0, bracketDepth - 1);
        else if (ch === ":" && bracketDepth === 0) {
          colonPos = j;
          break;
        }
        j++;
      }
    }
    if (quote && quote.length === 1) quote = null;
    if (colonPos >= 0) {
      const prefix = line.slice(0, colonPos + 1).trimEnd();
      outLines.push(
        isClass
          ? prefix
          : endLine === startLine && line.length <= 120
            ? line
            : `${prefix} ... # L${startLine}-L${endLine}`,
      );
      return { outLines, headerEndLine: i + 1 };
    }
    outLines.push(line);
  }
  if (outLines.length > 0) {
    outLines[outLines.length - 1] =
      `${outLines[outLines.length - 1]!.trimEnd()}${isClass ? " ...:" : ` ... # L${startLine}-L${endLine}`}`;
  }
  return { outLines, headerEndLine: maxIdx + 1 };
}

function renderTypeBlock(lines: string[], sym: SymbolEntry, lang: SkeletonLang): string[] {
  const s = sym.startLine - 1;
  const e = Math.min(lines.length - 1, sym.endLine - 1);
  if (e - s + 1 <= 15) return lines.slice(s, e + 1);
  const cmt = lang === "py" ? "#" : "//";
  const lastTrim = lines[e]!.trim();
  if (lastTrim === "}" || lastTrim === "};") {
    return [
      ...lines.slice(s, s + 13),
      `  ${cmt} ... (L${sym.startLine + 13}-L${sym.endLine - 1})`,
      lines[e]!,
    ];
  }
  return [
    ...lines.slice(s, s + 14),
    `  ${cmt} ... (L${sym.startLine + 14}-L${sym.endLine})`,
  ];
}

function buildTypeSkeletonBlock(
  docLines: string[],
  lines: string[],
  sym: SymbolEntry,
  lang: SkeletonLang,
): SkeletonBlock {
  const rendered = renderTypeBlock(lines, sym, lang);
  const fullText = [...docLines, ...rendered].join("\n");
  const s = sym.startLine - 1;
  const e = Math.min(lines.length - 1, sym.endLine - 1);
  if (e <= s) {
    return { text: fullText };
  }
  const lastTrim = lines[e]!.trim();
  const hasClosing = lastTrim === "}" || lastTrim === "};";
  const interiorEndExclusive = hasClosing ? e : e + 1;
  const totalInterior = Math.max(0, interiorEndExclusive - (s + 1));
  if (totalInterior === 0) {
    return { text: fullText };
  }
  const maxStored = hasClosing ? 12 : 13;
  const memberChunks = lines.slice(
    s + 1,
    Math.min(interiorEndExclusive, s + 1 + maxStored),
  );
  const extraOmittedCount = Math.max(0, totalInterior - memberChunks.length);
  const firstMemberIndent = /^[ \t]*/.exec(memberChunks[0] ?? "")?.[0];
  const baseIndent = /^[ \t]*/.exec(lines[s] ?? "")?.[0] ?? "";
  const memberIndent = firstMemberIndent || `${baseIndent}  `;
  const unitLabel =
    hasClosing ||
    sym.kind === "interface" ||
    sym.kind === "struct" ||
    sym.kind === "enum" ||
    sym.kind === "trait" ||
    sym.kind === "record" ||
    sym.kind === "protocol" ||
    sym.kind === "union"
      ? "members"
      : "lines";
  return {
    text: fullText,
    partial: {
      docLines,
      declLines: [lines[s]!],
      memberChunks,
      extraOmittedCount,
      closingLine: hasClosing ? lines[e]! : undefined,
      memberIndent,
      unitLabel,
    },
  };
}

const CLASS_FIELD_MODIFIERS = new Set([
  "public",
  "private",
  "protected",
  "internal",
  "static",
  "readonly",
  "final",
  "volatile",
  "const",
  "override",
  "declare",
  "abstract",
  "lateinit",
  "val",
  "var",
]);

function isPythonClassFieldLine(t: string): boolean {
  if (t.length === 0 || t.length > 300) return false;
  if (/^(?:pass|return|raise|if|for|while|with|try|except|else|elif|assert)\b/.test(t)) {
    return false;
  }
  let eqIdx = -1;
  for (let i = 0; i < t.length; i++) {
    if (
      t[i] === "=" &&
      t[i - 1] !== "=" &&
      t[i - 1] !== "!" &&
      t[i - 1] !== "<" &&
      t[i - 1] !== ">" &&
      t[i + 1] !== "="
    ) {
      eqIdx = i;
      break;
    }
  }
  const lhs = eqIdx >= 0 ? t.slice(0, eqIdx).trimEnd() : t;
  if (!lhs) return false;
  const colonIdx = lhs.indexOf(":");
  if (colonIdx >= 0 && !lhs.slice(colonIdx + 1).trim()) return false;
  const ident = colonIdx >= 0 ? lhs.slice(0, colonIdx).trimEnd() : lhs;
  return /^[A-Za-z_]\w*$/.test(ident);
}

function isClassMemberFieldLine(t: string): boolean {
  if (t.length === 0 || t.length > 300) return false;
  const core = t.endsWith(";") ? t.slice(0, -1).trimEnd() : t;
  if (!core) return false;

  // Locate first single `=` assignment (excluding ==, !=, <=, >=, =>)
  let eqIdx = -1;
  for (let i = 0; i < core.length; i++) {
    if (
      core[i] === "=" &&
      core[i - 1] !== "=" &&
      core[i - 1] !== "!" &&
      core[i - 1] !== "<" &&
      core[i - 1] !== ">" &&
      core[i + 1] !== "=" &&
      core[i + 1] !== ">"
    ) {
      eqIdx = i;
      break;
    }
  }

  let lhs = core;
  if (eqIdx >= 0) {
    if (!core.slice(eqIdx + 1).trim()) return false;
    lhs = core.slice(0, eqIdx).trimEnd();
    if (!lhs) return false;
  }

  // Split optional `: Type` annotation on first single `:` (preserving C++ `::`)
  let colonIdx = -1;
  for (let i = 0; i < lhs.length; i++) {
    if (lhs[i] === ":" && lhs[i - 1] !== ":" && lhs[i + 1] !== ":") {
      colonIdx = i;
      break;
    }
  }

  let declHead = lhs;
  if (colonIdx >= 0) {
    const typeAnn = lhs.slice(colonIdx + 1).trim();
    if (!typeAnn || typeAnn.includes("=")) return false;
    declHead = lhs.slice(0, colonIdx).trimEnd();
    if (!declHead) return false;
  }

  // Strip leading field modifiers in a single linear pass (no regex backtracking)
  let pos = 0;
  while (pos < declHead.length) {
    let wordEnd = pos;
    while (wordEnd < declHead.length && /[a-z]/.test(declHead[wordEnd]!)) {
      wordEnd++;
    }
    if (wordEnd === pos || wordEnd >= declHead.length) break;
    const sep = declHead[wordEnd]!;
    if (sep !== " " && sep !== "\t") break;
    const word = declHead.slice(pos, wordEnd);
    if (!CLASS_FIELD_MODIFIERS.has(word)) break;
    pos = wordEnd;
    while (pos < declHead.length && (declHead[pos] === " " || declHead[pos] === "\t")) {
      pos++;
    }
  }

  const rest = declHead.slice(pos);
  return /^[A-Za-z_#$][\w:<>,[\]?*& ]*$/.test(rest);
}

function scanClassMemberFields(
  lines: string[],
  headerEndLine: number,
  classEndLine: number,
  children: SymbolEntry[],
  lang: SkeletonLang,
  classIndent: number,
): Array<{ line: number; text: string }> {
  const fields: Array<{ line: number; text: string }> = [];
  const inChild = (ln: number) =>
    children.some((c) => ln >= c.startLine && ln <= c.endLine);

  if (lang === "py") {
    let memberInd = -1;
    for (let ln = headerEndLine + 1; ln <= classEndLine && fields.length < 12; ln++) {
      if (inChild(ln)) continue;
      const raw = lines[ln - 1]!;
      const t = raw.trim();
      if (!t || t.length > 300 || t.startsWith("#") || t.startsWith('"""') || t.startsWith("'''")) {
        continue;
      }
      const ind = (/^[ \t]*/.exec(raw)?.[0] ?? "").replace(/\t/g, "    ").length;
      if (ind <= classIndent) continue;
      if (memberInd === -1) memberInd = ind;
      if (ind === memberInd && isPythonClassFieldLine(t)) {
        fields.push({ line: ln, text: capSkeletonLine(raw) });
      }
    }
    return fields;
  }

  const state: ScanState = {
    inBlockComment: false,
    templateExprStack: [],
    inBacktick: false,
  };
  const bLang = skeletonBraceLang(lang);
  let depth = 0;
  for (let ln = headerEndLine + 1; ln < classEndLine && fields.length < 12; ln++) {
    const raw = lines[ln - 1]!;
    if (inChild(ln)) {
      depth = 0;
      state.inBlockComment = false;
      state.inBacktick = false;
      state.rustRawHashes = -1;
      continue;
    }
    const skip =
      state.inBlockComment ||
      state.inBacktick ||
      (state.rustRawHashes ?? -1) >= 0 ||
      depth > 0;
    const scan = scanBracesOnLine(raw, state, bLang);
    depth = Math.max(0, depth + scan.open - scan.close);
    if (skip || scan.open > scan.close) continue;
    const t = raw.trim();
    if (
      !t ||
      t.length > 300 ||
      t.startsWith("//") ||
      t.startsWith("/*") ||
      t.startsWith("*") ||
      t.includes("(")
    ) {
      continue;
    }
    if (
      /^(?:if|for|while|switch|case|default|return|throw|try|catch|finally|else|break|continue|super|this\.|\{|\})/.test(
        t,
      )
    ) {
      continue;
    }
    if (isClassMemberFieldLine(t)) {
      fields.push({ line: ln, text: capSkeletonLine(raw) });
    }
  }
  return fields;
}

/**
 * Find the end line of a top-level `export const` declaration using
 * `scanBracesOnLine` so `[`/`]`, `{`/`}`, and `(`/`)` inside strings,
 * template literals, comments, or regex literals never corrupt delimiter
 * balance or swallow subsequent symbols.
 */
function findBalancedConstEnd(lines: string[], startIdx: number): number {
  const state: ScanState = {
    inBlockComment: false,
    templateExprStack: [],
    inBacktick: false,
    parenDepth: 0,
  };
  let braceDepth = 0;
  let bracketDepth = 0;
  let parenDepth = 0;
  const maxScan = Math.min(lines.length, startIdx + 2000);

  for (let j = startIdx; j < maxScan; j++) {
    const scan = scanBracesOnLine(lines[j]!, state, "js");
    braceDepth += scan.open - scan.close;
    bracketDepth += scan.openBracket - scan.closeBracket;
    parenDepth += scan.openParen - scan.closeParen;
    if (
      braceDepth <= 0 &&
      bracketDepth <= 0 &&
      parenDepth <= 0 &&
      !state.inBacktick &&
      !state.inBlockComment &&
      state.templateExprStack.length === 0
    ) {
      if (j === startIdx && scan.lastCodeChar === "=" && j + 1 < maxScan) {
        continue;
      }
      return j + 1;
    }
  }
  // Unclosed delimiter (e.g. mid-edit syntax error): never swallow following symbols
  return startIdx + 1;
}

function scanTopLevelExportedConsts(
  lines: string[],
  existing: SymbolEntry[],
): SymbolEntry[] {
  const extras: SymbolEntry[] = [];
  const state: ScanState = {
    inBlockComment: false,
    templateExprStack: [],
    inBacktick: false,
  };
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!;
    const skip = state.inBlockComment || state.inBacktick;
    scanBracesOnLine(line, state, "js");
    if (skip || line.startsWith(" ") || line.startsWith("\t")) continue;
    const m = /^export\s+const\s+([A-Za-z_$][\w$]*)\b/.exec(line);
    if (!m?.[1] || /^export\s+const\s+enum\b/.test(line)) continue;
    const startLine = i + 1;
    if (existing.some((s) => startLine >= s.startLine && startLine <= s.endLine)) {
      continue;
    }
    const endLine = findBalancedConstEnd(lines, i);
    extras.push({ kind: "const", name: m[1], startLine, endLine, depth: 0 });
  }
  return extras;
}

/**
 * Locate the first top-level `{` or `[` on the RHS of an `export const` line
 * (after the assignment `=`, ignoring type annotations, strings, and comments).
 */
function findConstRhsDelimiter(line: string): { kind: "{" | "["; idx: number } | null {
  let angle = 0;
  let paren = 0;
  let brace = 0;
  let bracket = 0;
  let quote: "'" | '"' | "`" | null = null;
  let inBlock = false;
  let eqIdx = -1;

  for (let k = 0; k < line.length; k++) {
    const ch = line[k]!;
    const next = line[k + 1];
    if (inBlock) {
      if (ch === "*" && next === "/") {
        inBlock = false;
        k++;
      }
      continue;
    }
    if (quote) {
      if (ch === "\\") {
        k++;
        continue;
      }
      if (ch === quote) quote = null;
      continue;
    }
    if (ch === "/" && next === "/") break;
    if (ch === "/" && next === "*") {
      inBlock = true;
      k++;
      continue;
    }
    if (ch === "'" || ch === '"' || ch === "`") {
      quote = ch;
      continue;
    }
    const prev = k > 0 ? line[k - 1] : "";
    if (eqIdx < 0) {
      if (ch === "(") paren++;
      else if (ch === ")") paren = Math.max(0, paren - 1);
      else if (ch === "{") brace++;
      else if (ch === "}") brace = Math.max(0, brace - 1);
      else if (ch === "[") bracket++;
      else if (ch === "]") bracket = Math.max(0, bracket - 1);
      else if (ch === "<") angle++;
      else if (ch === ">" && prev !== "=" && angle > 0) angle--;
      else if (
        ch === "=" &&
        prev !== "=" &&
        prev !== "!" &&
        next !== "=" &&
        next !== ">" &&
        angle === 0 &&
        paren === 0 &&
        brace === 0 &&
        bracket === 0
      ) {
        eqIdx = k;
      }
    } else {
      if (ch === "(") paren++;
      else if (ch === ")") paren = Math.max(0, paren - 1);
      else if (ch === "<") angle++;
      else if (ch === ">" && prev !== "=" && angle > 0) angle--;
      else if (paren === 0 && angle === 0 && (ch === "{" || ch === "[")) {
        return { kind: ch, idx: k };
      }
    }
  }
  return null;
}

export function buildSkeletonSection(
  relPath: string,
  extPath: string,
  lines: string[],
  symbols: SymbolEntry[],
  headerSuffix = "",
): BuiltSkeletonSection {
  const lang = SKELETON_EXT_MAP[path.extname(extPath).toLowerCase()] ?? null;
  if (!lang) return formatStandardOutlineSection(relPath, lines, symbols, headerSuffix);

  const extraConsts = lang === "ts" ? scanTopLevelExportedConsts(lines, symbols) : [];
  if (symbols.length === 0 && extraConsts.length === 0) {
    return formatStandardOutlineSection(relPath, lines, symbols, headerSuffix);
  }
  const all = [...symbols, ...extraConsts].sort(
    (a, b) => a.startLine - b.startLine || a.depth - b.depth || b.endLine - a.endLine,
  );
  const tops: SymbolEntry[] = [];
  let covered = 0;
  for (const sym of all) {
    if (sym.startLine <= covered) continue;
    tops.push(sym);
    covered = Math.max(covered, sym.endLine);
  }

  const header = `## Skeleton: ${relPath} (${lines.length} lines)${headerSuffix}`;
  const blocks: SkeletonBlock[] = [];
  const imports = extractSkeletonImports(lines, lang);
  if (imports.length > 0) {
    blocks.push({
      text: imports.join("\n"),
      ...(imports.length > 1
        ? {
            partial: {
              docLines: [],
              declLines: [imports[0]!],
              memberChunks: imports.slice(1),
              memberIndent: "",
              unitLabel: "lines" as const,
            },
          }
        : {}),
    });
  }

  let prevEnd = 0;
  for (const sym of tops) {
    const docLines = extractPrecedingDoc(lines, sym.startLine - 1, prevEnd, lang);
    if (SKELETON_TYPE_KINDS.has(sym.kind)) {
      blocks.push(buildTypeSkeletonBlock(docLines, lines, sym, lang));
    } else if (SKELETON_CONTAINER_KINDS.has(sym.kind)) {
      const children: SymbolEntry[] = [];
      let cEnd = sym.startLine;
      for (const c of all) {
        if (
          c !== sym &&
          c.startLine > sym.startLine &&
          c.endLine <= sym.endLine &&
          c.startLine > cEnd
        ) {
          children.push(c);
          cEnd = Math.max(cEnd, c.endLine);
        }
      }
      const hdr =
        lang === "py"
          ? collapsePythonCallable(lines, sym.startLine, sym.endLine, true)
          : collapseBraceCallable(lines, sym.startLine, sym.endLine, lang, true);
      const ind = /^[ \t]*/.exec(lines[sym.startLine - 1]!)?.[0] ?? "";
      const fields = scanClassMemberFields(
        lines,
        hdr.headerEndLine,
        sym.endLine,
        children,
        lang,
        ind.replace(/\t/g, "    ").length,
      );
      const members = [
        ...fields.map((f) => ({
          line: f.line,
          text: f.text,
          sym: null as SymbolEntry | null,
        })),
        ...children.map((c) => ({ line: c.startLine, text: "", sym: c })),
      ].sort((a, b) => a.line - b.line);

      const hasClosing = lang !== "py" && sym.endLine > hdr.headerEndLine;
      const closingLine = hasClosing ? `${ind}}` : undefined;

      if (members.length === 0 && sym.endLine > hdr.headerEndLine) {
        const bodyLines =
          lang === "py"
            ? [`${ind}    ... # L${sym.startLine}-L${sym.endLine}`]
            : [`${ind}  // ... (L${sym.startLine}-L${sym.endLine})`, `${ind}}`];
        blocks.push({
          text: [...docLines, ...hdr.outLines, ...bodyLines].join("\n"),
        });
      } else {
        const memberChunks: string[] = [];
        let mPrev = hdr.headerEndLine;
        for (const item of members) {
          if (!item.sym) {
            memberChunks.push(item.text);
            mPrev = Math.max(mPrev, item.line);
          } else {
            const c = item.sym;
            const cDoc = extractPrecedingDoc(lines, c.startLine - 1, mPrev, lang);
            const cBody = SKELETON_TYPE_KINDS.has(c.kind)
              ? renderTypeBlock(lines, c, lang)
              : lang === "py"
                ? collapsePythonCallable(lines, c.startLine, c.endLine).outLines
                : collapseBraceCallable(lines, c.startLine, c.endLine, lang).outLines;
            memberChunks.push([...cDoc, ...cBody].join("\n"));
            mPrev = Math.max(mPrev, c.endLine);
          }
        }
        const chunkLines = [
          ...docLines,
          ...hdr.outLines,
          ...memberChunks,
          ...(closingLine ? [closingLine] : []),
        ];
        const firstMemberLine = memberChunks[0]?.split("\n")[0] ?? "";
        const detectedIndent = /^[ \t]*/.exec(firstMemberLine)?.[0];
        const memberIndent =
          detectedIndent && detectedIndent.length > ind.length
            ? detectedIndent
            : lang === "py"
              ? `${ind}    `
              : `${ind}  `;
        blocks.push({
          text: chunkLines.join("\n"),
          ...(memberChunks.length > 0
            ? {
                partial: {
                  docLines,
                  declLines: hdr.outLines,
                  memberChunks,
                  closingLine,
                  memberIndent,
                  unitLabel: "members" as const,
                },
              }
            : {}),
        });
      }
    } else if (sym.kind === "const") {
      const chunk = [...docLines];
      const first = lines[sym.startLine - 1]!;
      if (sym.endLine <= sym.startLine) {
        chunk.push(capSkeletonLine(first, 160));
      } else {
        const delim = findConstRhsDelimiter(first);
        if (delim?.kind === "{") {
          chunk.push(
            `${first.slice(0, delim.idx).trimEnd()} { ... } // L${sym.startLine}-L${sym.endLine}`,
          );
        } else if (delim?.kind === "[") {
          chunk.push(
            `${first.slice(0, delim.idx).trimEnd()} [ ... ] // L${sym.startLine}-L${sym.endLine}`,
          );
        } else {
          chunk.push(
            `${capSkeletonLine(first.trimEnd(), 120)} ... // L${sym.startLine}-L${sym.endLine}`,
          );
        }
      }
      blocks.push({ text: chunk.join("\n") });
    } else if (lang === "py") {
      blocks.push({
        text: [
          ...docLines,
          ...collapsePythonCallable(lines, sym.startLine, sym.endLine).outLines,
        ].join("\n"),
      });
    } else {
      blocks.push({
        text: [
          ...docLines,
          ...collapseBraceCallable(lines, sym.startLine, sym.endLine, lang).outLines,
        ].join("\n"),
      });
    }
    prevEnd = Math.max(prevEnd, sym.endLine);
  }

  return {
    kind: "skeleton",
    header,
    blocks,
    fullText: `${header}\n${blocks.map((b) => b.text).join("\n\n")}`,
  };
}

function pickSkeletonOuterFooter(
  omitted: number,
  availChars: number,
  availBytes: number,
): string | null {
  if (availChars < 0 || availBytes < 0) return null;
  if (omitted <= 0) return "";
  const candidates = [
    `\n... (+${omitted} more skeleton items omitted; use read_file)`,
    `\n... (+${omitted} more items omitted)`,
    `\n... (+${omitted} omitted)`,
  ];
  for (const cand of candidates) {
    if (cand.length <= availChars && Buffer.byteLength(cand, "utf8") <= availBytes) {
      return cand;
    }
  }
  return null;
}

function pickMemberOmissionLine(
  omitted: number,
  memberIndent: string,
  unitLabel: "members" | "lines",
  availChars: number,
  availBytes: number,
): string | null {
  const candidates = [
    `\n${memberIndent}... (+${omitted} more ${unitLabel} omitted)`,
    `\n... (+${omitted} ${unitLabel} omitted)`,
    `\n... (+${omitted} omitted)`,
  ];
  for (const cand of candidates) {
    if (cand.length <= availChars && Buffer.byteLength(cand, "utf8") <= availBytes) {
      return cand;
    }
  }
  return null;
}

function packPartialSkeletonBlock(
  block: SkeletonBlock,
  availChars: number,
  availBytes: number,
  requireMember: boolean,
): string | null {
  if (availChars <= 0 || availBytes <= 0) return null;

  if (block.partial) {
    const {
      docLines,
      declLines,
      memberChunks,
      extraOmittedCount = 0,
      closingLine,
      memberIndent,
      unitLabel,
    } = block.partial;
    const closeStr = closingLine ? `\n${closingLine}` : "";
    const closeChars = closeStr.length;
    const closeBytes = Buffer.byteLength(closeStr, "utf8");

    const attempt = (
      headerLines: string[],
    ): { text: string; memberCount: number } | null => {
      const hdrText = headerLines.join("\n");
      const hdrChars = hdrText.length;
      const hdrBytes = Buffer.byteLength(hdrText, "utf8");
      if (hdrChars > availChars || hdrBytes > availBytes) return null;

      let usedChars = hdrChars;
      let usedBytes = hdrBytes;
      const pickedMembers: string[] = [];
      let chosenOmit = "";
      let includeClose = closeStr.length > 0;

      for (let k = 0; k < memberChunks.length; k++) {
        const chunk = memberChunks[k]!;
        const cChars = 1 + chunk.length;
        const cBytes = 1 + Buffer.byteLength(chunk, "utf8");
        const remOmitted = memberChunks.length - (k + 1) + extraOmittedCount;
        const nextChars = usedChars + cChars;
        const nextBytes = usedBytes + cBytes;

        if (remOmitted === 0) {
          if (
            nextChars + closeChars <= availChars &&
            nextBytes + closeBytes <= availBytes
          ) {
            pickedMembers.push(chunk);
            usedChars = nextChars;
            usedBytes = nextBytes;
            chosenOmit = "";
            includeClose = closeStr.length > 0;
          }
          break;
        }

        const omitWithClose = pickMemberOmissionLine(
          remOmitted,
          memberIndent,
          unitLabel,
          availChars - nextChars - closeChars,
          availBytes - nextBytes - closeBytes,
        );
        if (omitWithClose !== null) {
          pickedMembers.push(chunk);
          usedChars = nextChars;
          usedBytes = nextBytes;
          chosenOmit = omitWithClose;
          includeClose = closeStr.length > 0;
          continue;
        }
        break;
      }

      if (pickedMembers.length > 0) {
        const tail = `${chosenOmit}${includeClose ? closeStr : ""}`;
        const text = `${hdrText}\n${pickedMembers.join("\n")}${tail}`;
        if (text.length <= availChars && Buffer.byteLength(text, "utf8") <= availBytes) {
          return { text, memberCount: pickedMembers.length };
        }
      }

      if (requireMember) return null;

      // 0 members fit, but nothing else has been emitted for this file yet:
      // emit declaration header + member omission notice + optional closing brace.
      const totalOmitted = memberChunks.length + extraOmittedCount;
      const zeroOmitWithClose = pickMemberOmissionLine(
        totalOmitted,
        memberIndent,
        unitLabel,
        availChars - hdrChars - closeChars,
        availBytes - hdrBytes - closeBytes,
      );
      if (zeroOmitWithClose !== null) {
        return {
          text: `${hdrText}${zeroOmitWithClose}${closeStr}`,
          memberCount: 0,
        };
      }
      const zeroOmitNoClose = pickMemberOmissionLine(
        totalOmitted,
        memberIndent,
        unitLabel,
        availChars - hdrChars,
        availBytes - hdrBytes,
      );
      if (zeroOmitNoClose !== null) {
        return { text: `${hdrText}${zeroOmitNoClose}`, memberCount: 0 };
      }
      return null;
    };

    if (docLines.length > 0) {
      const withDoc = attempt([...docLines, ...declLines]);
      if (withDoc && withDoc.memberCount > 0) return withDoc.text;
      const noDoc = attempt(declLines);
      if (noDoc && (noDoc.memberCount > 0 || !withDoc)) return noDoc.text;
      return withDoc?.text ?? null;
    }
    return attempt(declLines)?.text ?? null;
  }

  // Non-container multiline block fallback when nothing has been emitted yet
  if (requireMember) return null;
  const rawLines = block.text.split("\n");
  if (rawLines.length <= 1) return null;
  const suffix = "\n... (truncated)";
  const suffixChars = suffix.length;
  const suffixBytes = Buffer.byteLength(suffix, "utf8");
  const kept: string[] = [];
  let usedChars = 0;
  let usedBytes = 0;
  for (const line of rawLines) {
    const sep = kept.length === 0 ? 0 : 1;
    const nChars = usedChars + sep + line.length;
    const nBytes = usedBytes + sep + Buffer.byteLength(line, "utf8");
    if (nChars + suffixChars <= availChars && nBytes + suffixBytes <= availBytes) {
      kept.push(line);
      usedChars = nChars;
      usedBytes = nBytes;
    } else {
      break;
    }
  }
  return kept.length > 0 ? `${kept.join("\n")}${suffix}` : null;
}

export function packSkeletonToBudget(
  header: string,
  blocks: SkeletonBlock[],
  charBudget: number,
  byteBudget: number,
): { text: string; truncated: boolean } {
  const fullText =
    blocks.length > 0
      ? `${header}\n${blocks.map((b) => b.text).join("\n\n")}`
      : header;
  if (
    fullText.length <= charBudget &&
    Buffer.byteLength(fullText, "utf8") <= byteBudget
  ) {
    return { text: fullText, truncated: false };
  }

  const picked: string[] = [];
  let usedChars = header.length;
  let usedBytes = Buffer.byteLength(header, "utf8");
  let outerFooter = "";
  let emittedPartial = false;

  for (let i = 0; i < blocks.length; i++) {
    const block = blocks[i]!;
    const sep = picked.length === 0 ? 1 : 2;
    const remAfter = blocks.length - (i + 1);
    const nChars = usedChars + sep + block.text.length;
    const nBytes = usedBytes + sep + Buffer.byteLength(block.text, "utf8");
    const candFooter = pickSkeletonOuterFooter(
      remAfter,
      charBudget - nChars,
      byteBudget - nBytes,
    );
    if (candFooter !== null) {
      picked.push(block.text);
      usedChars = nChars;
      usedBytes = nBytes;
      outerFooter = candFooter;
      continue;
    }

    // Block i overflowed intact: attempt graceful partial degradation
    let chosenPartial: string | null = null;
    let chosenFooter = "";
    if (remAfter === 0) {
      chosenPartial = packPartialSkeletonBlock(
        block,
        charBudget - (usedChars + sep),
        byteBudget - (usedBytes + sep),
        picked.length > 0,
      );
      chosenFooter = "";
    } else {
      const footerCands = [
        `\n... (+${remAfter} more skeleton items omitted; use read_file)`,
        `\n... (+${remAfter} more items omitted)`,
        `\n... (+${remAfter} omitted)`,
      ];
      for (const fc of footerCands) {
        const remC = charBudget - (usedChars + sep + fc.length);
        const remB = byteBudget - (usedBytes + sep + Buffer.byteLength(fc, "utf8"));
        if (remC <= 0 || remB <= 0) continue;
        const partial = packPartialSkeletonBlock(block, remC, remB, picked.length > 0);
        if (partial !== null) {
          chosenPartial = partial;
          chosenFooter = fc;
          break;
        }
      }
    }

    if (chosenPartial !== null) {
      picked.push(chosenPartial);
      usedChars += sep + chosenPartial.length;
      usedBytes += sep + Buffer.byteLength(chosenPartial, "utf8");
      outerFooter = chosenFooter;
      emittedPartial = true;
    } else if (picked.length > 0) {
      const totalOmitted = blocks.length - i;
      const recomputed = pickSkeletonOuterFooter(
        totalOmitted,
        charBudget - usedChars,
        byteBudget - usedBytes,
      );
      if (recomputed !== null) {
        outerFooter = recomputed;
      }
    }
    break;
  }

  if (picked.length > 0) {
    return {
      text: `${header}\n${picked.join("\n\n")}${outerFooter}`,
      truncated:
        emittedPartial || outerFooter.length > 0 || picked.length < blocks.length,
    };
  }

  const fallbackFooter = pickSkeletonOuterFooter(
    blocks.length,
    charBudget - header.length,
    byteBudget - Buffer.byteLength(header, "utf8"),
  );
  return {
    text: fallbackFooter ? `${header}${fallbackFooter}` : header,
    truncated: true,
  };
}

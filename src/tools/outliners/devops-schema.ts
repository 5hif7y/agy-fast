import { sliceSafeChars } from "../../utils/output-filter.js";
import { findBraceBlockEnd, scanBracesOnLine } from "./brace-scanner.js";
import type { ScanState, SymbolEntry } from "./types.js";

interface ShellScanState {
  inSingleQuote: boolean;
  inDoubleQuote: boolean;
  heredocs: Array<{ delim: string; indented: boolean }>;
}

function scanShellLine(
  line: string,
  state: ShellScanState,
): {
  code: string;
  openBrace: number;
  closeBrace: number;
  openParen: number;
  closeParen: number;
  wasInHeredocOrQuote: boolean;
} {
  let code = "";
  let openBrace = 0;
  let closeBrace = 0;
  let openParen = 0;
  let closeParen = 0;

  if (state.heredocs.length > 0) {
    const cur = state.heredocs[0]!;
    const candidate = cur.indented ? line.trim() : line.trimEnd();
    if (candidate === cur.delim) {
      state.heredocs.shift();
    }
    return {
      code,
      openBrace,
      closeBrace,
      openParen,
      closeParen,
      wasInHeredocOrQuote: true,
    };
  }

  const wasInQuote = state.inSingleQuote || state.inDoubleQuote;
  let arithDepth = 0;
  let i = 0;

  while (i < line.length) {
    const ch = line[i]!;
    const next = line[i + 1];

    if (state.inSingleQuote) {
      if (ch === "'") state.inSingleQuote = false;
      i++;
      continue;
    }

    if (state.inDoubleQuote) {
      if (ch === "\\") {
        i += 2;
        continue;
      }
      if (ch === '"') state.inDoubleQuote = false;
      i++;
      continue;
    }

    if (ch === "\\") {
      i += 2;
      continue;
    }

    if (ch === "#" && (i === 0 || /[\s;&|()]/.test(line[i - 1]!))) {
      break;
    }

    if (ch === "'") {
      state.inSingleQuote = true;
      code += "''";
      i++;
      continue;
    }

    if (ch === '"') {
      state.inDoubleQuote = true;
      code += '""';
      i++;
      continue;
    }

    if (ch === "(" && next === "(") {
      arithDepth++;
      openParen += 2;
      code += "((";
      i += 2;
      continue;
    }
    if (ch === ")" && next === ")" && arithDepth > 0) {
      arithDepth--;
      closeParen += 2;
      code += "))";
      i += 2;
      continue;
    }

    if (arithDepth === 0 && ch === "<" && next === "<") {
      // Ignore bash here-strings (`<<<word` / `<<< "$var"`) — only true `<<` / `<<-` open heredocs.
      if (line[i + 2] === "<") {
        while (i < line.length && line[i] === "<") {
          code += "<";
          i++;
        }
        continue;
      }
      const hm = /^<<(-?)\s*(?:'([^']+)'|"([^"]+)"|\\?([A-Za-z_][\w-]*))/.exec(
        line.slice(i, i + 128),
      );
      const delim = hm?.[2] || hm?.[3] || hm?.[4];
      if (hm && delim) {
        state.heredocs.push({ delim, indented: hm[1] === "-" });
        code += "<<";
        i += hm[0].length;
        continue;
      }
    }

    code += ch;
    if (ch === "{") openBrace++;
    else if (ch === "}") closeBrace++;
    else if (ch === "(") openParen++;
    else if (ch === ")") closeParen++;
    i++;
  }

  return {
    code,
    openBrace,
    closeBrace,
    openParen,
    closeParen,
    wasInHeredocOrQuote: wasInQuote,
  };
}

function findShellFunctionEnd(
  lines: string[],
  startIdx: number,
  bodyKind: "{" | "(",
  openLineIdx: number,
): number {
  const state: ShellScanState = {
    inSingleQuote: false,
    inDoubleQuote: false,
    heredocs: [],
  };
  let depth = 0;
  let seenOpen = false;
  const maxScan = Math.min(lines.length, startIdx + 2000);

  for (let i = startIdx; i < maxScan; i++) {
    const scan = scanShellLine(lines[i]!, state);
    if (i < openLineIdx) continue;
    if (bodyKind === "{") {
      if (scan.openBrace > 0) seenOpen = true;
      depth += scan.openBrace - scan.closeBrace;
    } else {
      let openP = scan.openParen;
      let closeP = scan.closeParen;
      if (i === startIdx && openLineIdx === startIdx) {
        // Subtract `()` signature parens if present on the header line before `(` body
        const sigParens = /\(\s*\)/.test(scan.code) ? 1 : 0;
        openP = Math.max(0, openP - sigParens);
        closeP = Math.max(0, closeP - sigParens);
      }
      if (openP > 0) seenOpen = true;
      depth += openP - closeP;
    }
    if (seenOpen && depth <= 0 && state.heredocs.length === 0) {
      return i + 1;
    }
  }

  return seenOpen ? Math.min(lines.length, maxScan) : startIdx + 1;
}

export function extractShellSymbols(lines: string[]): SymbolEntry[] {
  const symbols: SymbolEntry[] = [];
  const state: ShellScanState = {
    inSingleQuote: false,
    inDoubleQuote: false,
    heredocs: [],
  };
  const sameLineFnRe =
    /^[ \t]*(?:function\s+([A-Za-z_][\w.:-]*)(?:\s*\(\s*\))?|([A-Za-z_][\w.:-]*)\s*\(\s*\))\s*([{(])/;
  const headerOnlyFnRe =
    /^[ \t]*(?:function\s+([A-Za-z_][\w.:-]*)(?:\s*\(\s*\))?|([A-Za-z_][\w.:-]*)\s*\(\s*\))\s*$/;
  const shellReserved = new Set([
    "if",
    "for",
    "while",
    "until",
    "case",
    "select",
    "function",
    "time",
    "coproc",
  ]);

  for (let i = 0; i < lines.length; i++) {
    const scan = scanShellLine(lines[i]!, state);
    if (scan.wasInHeredocOrQuote) continue;
    const code = scan.code;
    if (!code.trim()) continue;

    const mSame = sameLineFnRe.exec(code);
    if (mSame) {
      const fnName = mSame[1] || mSame[2];
      const opener = mSame[3] as "{" | "(";
      if (fnName && !shellReserved.has(fnName)) {
        symbols.push({
          kind: "function",
          name: fnName,
          startLine: i + 1,
          endLine: findShellFunctionEnd(lines, i, opener, i),
          depth: 0,
        });
        continue;
      }
    }

    const mHead = headerOnlyFnRe.exec(code);
    if (mHead) {
      const fnName = mHead[1] || mHead[2];
      if (fnName && !shellReserved.has(fnName)) {
        for (let k = i + 1; k < Math.min(lines.length, i + 5); k++) {
          const nextTrim = lines[k]!.trim();
          if (!nextTrim || nextTrim.startsWith("#")) continue;
          if (nextTrim.startsWith("{") || nextTrim.startsWith("(")) {
            const opener = nextTrim[0] as "{" | "(";
            symbols.push({
              kind: "function",
              name: fnName,
              startLine: i + 1,
              endLine: findShellFunctionEnd(lines, i, opener, k),
              depth: 0,
            });
          }
          break;
        }
      }
    }
  }

  return symbols;
}

function hasProtoOpenBraceSoon(lines: string[], lineIdx: number, restAfterName: string): boolean {
  const stripInlineComments = (s: string) =>
    s.replace(/\/\*[\s\S]*?\*\//g, " ").replace(/\/\/.*$/, "").trim();
  const tail = stripInlineComments(restAfterName);
  if (tail.startsWith("{")) return true;
  if (tail.length > 0) return false;
  for (let k = lineIdx + 1; k < Math.min(lines.length, lineIdx + 4); k++) {
    const nextTrim = stripInlineComments(lines[k] ?? "");
    if (!nextTrim) continue;
    return nextTrim.startsWith("{");
  }
  return false;
}

export function extractProtoSymbols(lines: string[]): SymbolEntry[] {
  const symbols: SymbolEntry[] = [];
  const state: ScanState = {
    inBlockComment: false,
    templateExprStack: [],
    inBacktick: false,
    parenDepth: 0,
  };
  let braceDepth = 0;

  const pkgRe = /^\s*package\s+([A-Za-z_][\w.]*)\s*;/;
  const blockDeclRe = /^\s*(message|service|enum|oneof|extend)\s+(\.?[A-Za-z_][\w.]*)(.*)$/;
  const rpcRe = /^\s*rpc\s+([A-Za-z_]\w*)\s*\(/;

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!;
    const wasInComment = state.inBlockComment;
    const depthBeforeLine = braceDepth;
    const { open, close } = scanBracesOnLine(line, state, "c");
    braceDepth = Math.max(0, braceDepth + open - close);

    if (wasInComment) continue;
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith("//") || trimmed.startsWith("/*") || trimmed.startsWith("*")) {
      continue;
    }

    if (depthBeforeLine === 0) {
      const pm = pkgRe.exec(line);
      if (pm && pm[1]) {
        symbols.push({
          kind: "package",
          name: pm[1],
          startLine: i + 1,
          endLine: i + 1,
          depth: 0,
        });
        continue;
      }
    }

    const bm = blockDeclRe.exec(line);
    if (bm && bm[1] && bm[2] && hasProtoOpenBraceSoon(lines, i, bm[3] ?? "")) {
      symbols.push({
        kind: bm[1],
        name: bm[2],
        startLine: i + 1,
        endLine: findBraceBlockEnd(lines, i, "c"),
        depth: Math.min(2, depthBeforeLine),
      });
      continue;
    }

    const rm = rpcRe.exec(line);
    if (rm && rm[1] && depthBeforeLine >= 1) {
      symbols.push({
        kind: "rpc",
        name: rm[1],
        startLine: i + 1,
        endLine: findBraceBlockEnd(lines, i, "c"),
        depth: Math.min(2, depthBeforeLine),
      });
    }
  }

  return symbols;
}


interface GraphqlScanState {
  inBlockString: boolean;
}

function scanGraphqlLine(
  line: string,
  state: GraphqlScanState,
): {
  code: string;
  openBrace: number;
  closeBrace: number;
  openParen: number;
  closeParen: number;
  lastTokenChar: string;
} {
  let code = "";
  let openBrace = 0;
  let closeBrace = 0;
  let openParen = 0;
  let closeParen = 0;
  let lastTokenChar = "";
  let inSingleLineStr = false;
  let i = 0;

  while (i < line.length) {
    if (state.inBlockString) {
      if (line[i] === "\\" && line.startsWith('"""', i + 1)) {
        i += 4;
        continue;
      }
      if (line.startsWith('"""', i)) {
        state.inBlockString = false;
        i += 3;
        continue;
      }
      i++;
      continue;
    }

    if (inSingleLineStr) {
      if (line[i] === "\\") {
        i += 2;
        continue;
      }
      if (line[i] === '"') {
        inSingleLineStr = false;
        lastTokenChar = '"';
      }
      i++;
      continue;
    }

    if (line[i] === "#") break;

    if (line.startsWith('"""', i)) {
      state.inBlockString = true;
      code += " ";
      i += 3;
      continue;
    }

    if (line[i] === '"') {
      inSingleLineStr = true;
      code += '""';
      i++;
      continue;
    }

    const ch = line[i]!;
    code += ch;
    if (ch === "{") openBrace++;
    else if (ch === "}") closeBrace++;
    else if (ch === "(") openParen++;
    else if (ch === ")") closeParen++;
    if (!/\s/.test(ch)) lastTokenChar = ch;
    i++;
  }

  return { code, openBrace, closeBrace, openParen, closeParen, lastTokenChar };
}

function findGraphqlDefinitionEnd(
  lines: string[],
  startIdx: number,
  expectsBraceBlock: boolean,
): number {
  const state: GraphqlScanState = { inBlockString: false };
  let braceDepth = 0;
  let parenDepth = 0;
  let seenBrace = false;
  let endLineIdx = startIdx;
  let prevLastChar = "";
  const maxScan = Math.min(lines.length, startIdx + 2000);

  const topDefStartRe =
    /^(?:extend\s+)?(?:type|input|interface|enum|union|scalar|directive|schema|fragment|query|mutation|subscription)\b/;

  for (let i = startIdx; i < maxScan; i++) {
    const wasInBlockStr = state.inBlockString;
    const scan = scanGraphqlLine(lines[i]!, state);
    const trimmedCode = scan.code.trim();

    if (i > startIdx && !seenBrace && parenDepth === 0 && !wasInBlockStr && !state.inBlockString) {
      if (!trimmedCode) {
        if (!expectsBraceBlock && prevLastChar !== "=" && prevLastChar !== "|") {
          return endLineIdx + 1;
        }
        continue;
      }
      if (topDefStartRe.test(trimmedCode)) {
        return endLineIdx + 1;
      }
      if (
        !expectsBraceBlock &&
        prevLastChar !== "=" &&
        prevLastChar !== "|" &&
        !trimmedCode.startsWith("|") &&
        !trimmedCode.startsWith("@") &&
        !trimmedCode.startsWith("=") &&
        !/^(?:on|repeatable)\b/.test(trimmedCode)
      ) {
        return endLineIdx + 1;
      }
    }

    if (scan.openBrace > 0) seenBrace = true;
    braceDepth += scan.openBrace - scan.closeBrace;
    parenDepth = Math.max(0, parenDepth + scan.openParen - scan.closeParen);

    if (trimmedCode || wasInBlockStr || state.inBlockString) {
      endLineIdx = i;
    }
    if (scan.lastTokenChar) {
      prevLastChar = scan.lastTokenChar;
    }

    if (seenBrace && braceDepth <= 0 && parenDepth <= 0) {
      return i + 1;
    }
  }

  return endLineIdx + 1;
}

export function extractGraphqlSymbols(lines: string[]): SymbolEntry[] {
  const symbols: SymbolEntry[] = [];
  const state: GraphqlScanState = { inBlockString: false };
  let braceDepth = 0;
  let parenDepth = 0;

  const namedTypeRe =
    /^(?:extend\s+)?(type|input|interface|enum|union|scalar)\s+([A-Za-z_]\w*)\b/;
  const directiveRe = /^directive\s+(@[A-Za-z_]\w*)\b/;
  const schemaRe = /^(?:extend\s+)?schema\b(?:\s*@|\s*\{|\s*$)/;
  const fragmentRe = /^fragment\s+([A-Za-z_]\w*)\s+on\s+[A-Za-z_]\w*/;
  const opRe = /^(query|mutation|subscription)\b(?:\s+([A-Za-z_]\w*))?\s*(?:[\({@]|$)/;

  for (let i = 0; i < lines.length; i++) {
    const wasInBlockString = state.inBlockString;
    const braceBefore = braceDepth;
    const parenBefore = parenDepth;
    const scan = scanGraphqlLine(lines[i]!, state);

    braceDepth = Math.max(0, braceDepth + scan.openBrace - scan.closeBrace);
    parenDepth = Math.max(0, parenDepth + scan.openParen - scan.closeParen);

    if (wasInBlockString || braceBefore > 0 || parenBefore > 0) continue;
    const code = scan.code.trim();
    if (!code) continue;

    const tm = namedTypeRe.exec(code);
    if (tm && tm[1] && tm[2]) {
      const kind = tm[1];
      const expectsBrace = kind !== "union" && kind !== "scalar";
      symbols.push({
        kind,
        name: tm[2],
        startLine: i + 1,
        endLine: findGraphqlDefinitionEnd(lines, i, expectsBrace),
        depth: 0,
      });
      continue;
    }

    const dm = directiveRe.exec(code);
    if (dm && dm[1]) {
      symbols.push({
        kind: "directive",
        name: dm[1],
        startLine: i + 1,
        endLine: findGraphqlDefinitionEnd(lines, i, false),
        depth: 0,
      });
      continue;
    }

    if (schemaRe.test(code)) {
      symbols.push({
        kind: "schema",
        name: "schema",
        startLine: i + 1,
        endLine: findGraphqlDefinitionEnd(lines, i, true),
        depth: 0,
      });
      continue;
    }

    const fm = fragmentRe.exec(code);
    if (fm && fm[1]) {
      symbols.push({
        kind: "fragment",
        name: fm[1],
        startLine: i + 1,
        endLine: findGraphqlDefinitionEnd(lines, i, true),
        depth: 0,
      });
      continue;
    }

    const om = opRe.exec(code);
    if (om && om[1]) {
      symbols.push({
        kind: om[1],
        name: om[2] || om[1],
        startLine: i + 1,
        endLine: findGraphqlDefinitionEnd(lines, i, true),
        depth: 0,
      });
    }
  }

  return symbols;
}

interface HclScanState {
  inBlockComment: boolean;
  inString: boolean;
  interpBraceStack: number[];
  heredoc: { delim: string; indented: boolean } | null;
}

function scanHclLine(
  line: string,
  state: HclScanState,
): {
  code: string;
  openBrace: number;
  closeBrace: number;
  openBracket: number;
  closeBracket: number;
  openParen: number;
  closeParen: number;
  lastCodeChar: string;
} {
  let code = "";
  let openBrace = 0;
  let closeBrace = 0;
  let openBracket = 0;
  let closeBracket = 0;
  let openParen = 0;
  let closeParen = 0;
  let lastCodeChar = "";

  if (state.heredoc) {
    const check = state.heredoc.indented ? line.trim() : line.trimEnd();
    if (check === state.heredoc.delim) {
      state.heredoc = null;
      lastCodeChar = check[check.length - 1] ?? "";
    }
    return {
      code,
      openBrace,
      closeBrace,
      openBracket,
      closeBracket,
      openParen,
      closeParen,
      lastCodeChar,
    };
  }

  let i = 0;
  while (i < line.length) {
    const ch = line[i]!;
    const next = line[i + 1];

    if (state.inBlockComment) {
      if (ch === "*" && next === "/") {
        state.inBlockComment = false;
        i += 2;
      } else {
        i++;
      }
      continue;
    }

    if (state.inString) {
      if (ch === "\\") {
        i += 2;
        continue;
      }
      if (ch === "$" && next === "{") {
        state.inString = false;
        state.interpBraceStack.push(0);
        i += 2;
        continue;
      }
      if (ch === '"') {
        state.inString = false;
        lastCodeChar = '"';
      }
      i++;
      continue;
    }

    if (ch === "#" || (ch === "/" && next === "/")) {
      break;
    }

    if (ch === "/" && next === "*") {
      state.inBlockComment = true;
      code += " ";
      i += 2;
      continue;
    }

    if (ch === '"') {
      state.inString = true;
      if (state.interpBraceStack.length === 0) {
        let endQ = i + 1;
        while (endQ < line.length) {
          if (line[endQ] === "\\") {
            endQ += 2;
            continue;
          }
          if (line[endQ] === "$" && line[endQ + 1] === "{") break;
          if (line[endQ] === '"') break;
          endQ++;
        }
        if (endQ < line.length && line[endQ] === '"') {
          code += line.slice(i, endQ + 1);
          state.inString = false;
          lastCodeChar = '"';
          i = endQ + 1;
          continue;
        }
      }
      code += '""';
      i++;
      continue;
    }

    if (state.interpBraceStack.length > 0) {
      if (ch === "{") {
        state.interpBraceStack[state.interpBraceStack.length - 1]! += 1;
      } else if (ch === "}") {
        const top = state.interpBraceStack[state.interpBraceStack.length - 1]!;
        if (top === 0) {
          state.interpBraceStack.pop();
          state.inString = true;
        } else {
          state.interpBraceStack[state.interpBraceStack.length - 1] = top - 1;
        }
      }
      i++;
      continue;
    }

    if (ch === "<" && next === "<") {
      // Ignore `<<<` sequences — only true `<<` / `<<-` open HCL heredocs.
      if (line[i + 2] === "<") {
        while (i < line.length && line[i] === "<") {
          code += "<";
          i++;
        }
        lastCodeChar = "<";
        continue;
      }
      const hm = /^<<(-?)([A-Za-z0-9_][A-Za-z0-9_-]*)(?=\s*(?:#|\/\/|$))/.exec(
        line.slice(i, i + 128),
      );
      if (hm && hm[2]) {
        state.heredoc = { delim: hm[2], indented: hm[1] === "-" };
        code += "<<";
        lastCodeChar = "<";
        i += hm[0].length;
        continue;
      }
    }

    code += ch;
    if (ch === "{") openBrace++;
    else if (ch === "}") closeBrace++;
    else if (ch === "[") openBracket++;
    else if (ch === "]") closeBracket++;
    else if (ch === "(") openParen++;
    else if (ch === ")") closeParen++;
    if (!/\s/.test(ch)) lastCodeChar = ch;
    i++;
  }

  return {
    code,
    openBrace,
    closeBrace,
    openBracket,
    closeBracket,
    openParen,
    closeParen,
    lastCodeChar,
  };
}

function findHclEndLine(
  lines: string[],
  startIdx: number,
  isAssignment: boolean,
): number {
  const state: HclScanState = {
    inBlockComment: false,
    inString: false,
    interpBraceStack: [],
    heredoc: null,
  };
  let braceDepth = 0;
  let bracketDepth = 0;
  let parenDepth = 0;
  let seenOpenBrace = false;
  const maxScan = Math.min(lines.length, startIdx + 2000);

  for (let i = startIdx; i < maxScan; i++) {
    const scan = scanHclLine(lines[i]!, state);
    if (scan.openBrace > 0) seenOpenBrace = true;
    braceDepth = Math.max(0, braceDepth + scan.openBrace - scan.closeBrace);
    bracketDepth = Math.max(0, bracketDepth + scan.openBracket - scan.closeBracket);
    parenDepth = Math.max(0, parenDepth + scan.openParen - scan.closeParen);

    if (isAssignment) {
      if (i === startIdx && scan.lastCodeChar === "=") {
        continue;
      }
      if (
        braceDepth === 0 &&
        bracketDepth === 0 &&
        parenDepth === 0 &&
        !state.heredoc &&
        !state.inBlockComment &&
        !state.inString &&
        state.interpBraceStack.length === 0
      ) {
        return i + 1;
      }
    } else if (
      seenOpenBrace &&
      braceDepth === 0 &&
      bracketDepth === 0 &&
      parenDepth === 0 &&
      !state.heredoc
    ) {
      return i + 1;
    }
  }

  return Math.min(lines.length, maxScan);
}

export function extractTerraformSymbols(lines: string[]): SymbolEntry[] {
  const symbols: SymbolEntry[] = [];
  const state: HclScanState = {
    inBlockComment: false,
    inString: false,
    interpBraceStack: [],
    heredoc: null,
  };
  let braceDepth = 0;
  let bracketDepth = 0;
  let parenDepth = 0;

  const twoLabelRe =
    /^(resource|data)\s+(?:"([^"]+)"|([A-Za-z_][\w-]*))\s+(?:"([^"]+)"|([A-Za-z_][\w-]*))\s*\{/;
  const oneLabelRe =
    /^(variable|output|module|provider|check)\s+(?:"([^"]+)"|([A-Za-z_][\w-]*))\s*\{/;
  const zeroLabelRe = /^(locals|terraform|moved|import)\s*\{/;
  const assignRe = /^([A-Za-z_][\w-]*)\s*=(?!=)/;

  for (let i = 0; i < lines.length; i++) {
    const wasInComment = state.inBlockComment;
    const wasInHeredoc = state.heredoc !== null;
    const wasInString = state.inString || state.interpBraceStack.length > 0;
    const atTop = braceDepth === 0 && bracketDepth === 0 && parenDepth === 0;

    const scan = scanHclLine(lines[i]!, state);
    braceDepth = Math.max(0, braceDepth + scan.openBrace - scan.closeBrace);
    bracketDepth = Math.max(0, bracketDepth + scan.openBracket - scan.closeBracket);
    parenDepth = Math.max(0, parenDepth + scan.openParen - scan.closeParen);

    if (!atTop || wasInComment || wasInHeredoc || wasInString) continue;
    const code = scan.code.trim();
    if (!code) continue;

    const m2 = twoLabelRe.exec(code);
    if (m2 && m2[1]) {
      const typeName = m2[2] || m2[3];
      const localName = m2[4] || m2[5];
      if (typeName && localName) {
        symbols.push({
          kind: m2[1],
          name: `${typeName}.${localName}`,
          startLine: i + 1,
          endLine: findHclEndLine(lines, i, false),
          depth: 0,
        });
        continue;
      }
    }

    const m1 = oneLabelRe.exec(code);
    if (m1 && m1[1]) {
      const label = m1[2] || m1[3];
      if (label) {
        symbols.push({
          kind: m1[1],
          name: label,
          startLine: i + 1,
          endLine: findHclEndLine(lines, i, false),
          depth: 0,
        });
        continue;
      }
    }

    const m0 = zeroLabelRe.exec(code);
    if (m0 && m0[1]) {
      symbols.push({
        kind: m0[1],
        name: m0[1],
        startLine: i + 1,
        endLine: findHclEndLine(lines, i, false),
        depth: 0,
      });
      continue;
    }

    const ma = assignRe.exec(code);
    if (ma && ma[1]) {
      symbols.push({
        kind: "key",
        name: ma[1],
        startLine: i + 1,
        endLine: findHclEndLine(lines, i, true),
        depth: 0,
      });
    }
  }

  return symbols;
}

function findDockerfileHeredocDelims(
  instruction: string,
): Array<{ delim: string; indented: boolean }> {
  const delims: Array<{ delim: string; indented: boolean }> = [];
  let inSingle = false;
  let inDouble = false;

  for (let c = 0; c < instruction.length; c++) {
    const ch = instruction[c]!;
    if (inSingle) {
      if (ch === "'") inSingle = false;
      continue;
    }
    if (inDouble) {
      if (ch === "\\") {
        c++;
        continue;
      }
      if (ch === '"') inDouble = false;
      continue;
    }
    if (ch === "\\") {
      c++;
      continue;
    }
    if (ch === "'") {
      inSingle = true;
      continue;
    }
    if (ch === '"') {
      inDouble = true;
      continue;
    }
    if (ch === "#" && (c === 0 || /\s/.test(instruction[c - 1]!))) {
      break;
    }
    if (ch === "<" && instruction[c + 1] === "<") {
      // Ignore bash here-strings (`<<<word`) — only true `<<` / `<<-` open heredocs.
      if (instruction[c + 2] === "<") {
        while (c < instruction.length && instruction[c] === "<") c++;
        c--;
        continue;
      }
      const hm =
        /^(-?)[ \t]*(?:'([A-Za-z0-9_][A-Za-z0-9_-]*)'|"([A-Za-z0-9_][A-Za-z0-9_-]*)"|([A-Za-z0-9_][A-Za-z0-9_-]*))(?=\s|$|;|&|\||>|<|\))/.exec(
          instruction.slice(c + 2, c + 130),
        );
      if (hm) {
        const delim = hm[2] || hm[3] || hm[4];
        if (delim) {
          delims.push({ delim, indented: hm[1] === "-" });
          c += 1 + hm[0].length;
          continue;
        }
      }
    }
  }
  return delims;
}

export function extractDockerfileSymbols(lines: string[]): SymbolEntry[] {
  const symbols: SymbolEntry[] = [];
  const stageEntries: SymbolEntry[] = [];
  let escapeChar = "\\";

  // Check optional Dockerfile parser directive `# escape=\` or `# escape=\`` at top of file
  for (let i = 0; i < Math.min(lines.length, 5); i++) {
    const trimmed = lines[i]!.trim();
    if (!trimmed) continue;
    if (!trimmed.startsWith("#")) break;
    const escMatch = /^#\s*escape\s*=\s*([\\`])\s*$/i.exec(trimmed);
    if (escMatch && escMatch[1]) {
      escapeChar = escMatch[1];
      break;
    }
  }

  let i = 0;
  let activeStage: SymbolEntry | null = null;

  while (i < lines.length) {
    const trimmed = lines[i]!.trim();
    if (!trimmed || trimmed.startsWith("#")) {
      i++;
      continue;
    }

    const startIdx = i;
    const parts: string[] = [];
    let endIdx = i;

    while (endIdx < lines.length) {
      const cur = lines[endIdx]!;
      const curTrim = cur.trim();
      if (endIdx > startIdx && curTrim.startsWith("#")) {
        endIdx++;
        continue;
      }
      const rtrimmed = cur.trimEnd();
      const hasCont =
        rtrimmed.length > 0 &&
        rtrimmed[rtrimmed.length - 1] === escapeChar &&
        (rtrimmed.length < 2 || rtrimmed[rtrimmed.length - 2] !== escapeChar);
      const cleanPart = hasCont ? rtrimmed.slice(0, -1).trim() : curTrim;
      if (cleanPart) parts.push(cleanPart);

      if (hasCont) {
        endIdx++;
        continue;
      }
      break;
    }

    const joined = parts.join(" ").replace(/\s+/g, " ").trim();
    const heredocDelims = findDockerfileHeredocDelims(joined);
    for (const hd of heredocDelims) {
      endIdx++;
      while (endIdx < lines.length) {
        const hdLine = hd.indented
          ? lines[endIdx]!.trim()
          : lines[endIdx]!.trimEnd();
        if (hdLine === hd.delim) break;
        endIdx++;
      }
    }
    const instrMatch = /^([A-Za-z]+)\s+(.*)$/.exec(joined);
    if (instrMatch && instrMatch[1]) {
      const kw = instrMatch[1].toUpperCase();
      let rest = instrMatch[2]!.trim();

      if (kw === "FROM") {
        while (rest.startsWith("--")) {
          const sp = rest.search(/\s/);
          if (sp < 0) break;
          rest = rest.slice(sp).trimStart();
        }
        const fromMatch = /^(\S+)(?:\s+AS\s+([A-Za-z0-9_.-]+))?/i.exec(rest);
        const image = fromMatch?.[1] ?? rest;
        const alias = fromMatch?.[2];
        const stageName = alias ? `${image} AS ${alias}` : image;
        const stageSym: SymbolEntry = {
          kind: "stage",
          name: sliceSafeChars(stageName, 64),
          startLine: startIdx + 1,
          endLine: Math.min(lines.length, endIdx + 1),
          depth: 0,
        };
        symbols.push(stageSym);
        stageEntries.push(stageSym);
        activeStage = stageSym;
      } else if (kw === "ARG") {
        const argNames = rest
          .split(/\s+/)
          .map((tok) => tok.split("=")[0]?.trim() ?? "")
          .filter((n) => /^[A-Za-z_]\w*$/.test(n));
        const label = argNames.length > 0 ? argNames.join(", ") : sliceSafeChars(rest, 48);
        if (label) {
          symbols.push({
            kind: "arg",
            name: label,
            startLine: startIdx + 1,
            endLine: Math.min(lines.length, endIdx + 1),
            depth: activeStage ? 1 : 0,
          });
        }
      } else if (kw === "ENTRYPOINT" || kw === "CMD") {
        symbols.push({
          kind: kw.toLowerCase(),
          name: sliceSafeChars(rest, 60),
          startLine: startIdx + 1,
          endLine: Math.min(lines.length, endIdx + 1),
          depth: activeStage ? 1 : 0,
        });
      }
    }

    i = Math.max(startIdx + 1, endIdx + 1);
  }

  for (let idx = 0; idx < stageEntries.length; idx++) {
    const stage = stageEntries[idx]!;
    let bound =
      idx + 1 < stageEntries.length
        ? stageEntries[idx + 1]!.startLine - 1
        : lines.length;
    while (
      bound > stage.startLine &&
      (!(lines[bound - 1] ?? "").trim() || (lines[bound - 1] ?? "").trim().startsWith("#"))
    ) {
      bound--;
    }
    stage.endLine = Math.max(stage.startLine, bound);
  }

  return symbols;
}

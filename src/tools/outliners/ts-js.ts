import { findBraceBlockEnd, scanBracesOnLine } from "./brace-scanner.js";
import type { ScanState, SymbolEntry } from "./types.js";

function skipBalancedTypeParams(
  lines: string[],
  startLineIdx: number,
  startCol: number,
  maxLines = 6,
): { lineIdx: number; col: number } | null {
  const firstLine = lines[startLineIdx] ?? "";
  let i = startCol;
  while (i < firstLine.length && /\s/.test(firstLine[i]!)) i++;
  if (firstLine[i] !== "<") {
    return { lineIdx: startLineIdx, col: i };
  }

  let angleDepth = 0;
  let parenDepth = 0;
  let quote: "'" | '"' | "`" | null = null;
  const limitLine = Math.min(lines.length - 1, startLineIdx + maxLines);

  for (let ln = startLineIdx; ln <= limitLine; ln++) {
    const text = lines[ln] ?? "";
    const fromCol = ln === startLineIdx ? i : 0;
    for (let c = fromCol; c < text.length; c++) {
      const ch = text[c]!;
      const prev = c > 0 ? text[c - 1] : "";
      if (quote) {
        if (ch === "\\") {
          c++;
          continue;
        }
        if (ch === quote) quote = null;
        continue;
      }
      if (ch === "'" || ch === '"' || ch === "`") {
        quote = ch;
        continue;
      }
      if (ch === "/" && text[c + 1] === "/") break;
      if (ch === "(") {
        parenDepth++;
      } else if (ch === ")") {
        parenDepth = Math.max(0, parenDepth - 1);
      } else if (ch === "<") {
        angleDepth++;
      } else if (ch === ">" && prev !== "=") {
        angleDepth--;
        if (angleDepth === 0 && parenDepth === 0) {
          return { lineIdx: ln, col: c + 1 };
        }
      }
    }
  }
  return null;
}

function findTypeAliasEqualsPos(
  lines: string[],
  startIdx: number,
): { lineIdx: number; col: number } | null {
  const firstLine = lines[startIdx] ?? "";
  const headMatch = /^(?:export\s+)?(?:declare\s+)?type\s+([A-Za-z_$][\w$]*)/.exec(
    firstLine,
  );
  if (!headMatch) return null;
  const afterGenerics = skipBalancedTypeParams(
    lines,
    startIdx,
    headMatch[0].length,
  );
  if (!afterGenerics) return null;

  const limitLine = Math.min(lines.length - 1, afterGenerics.lineIdx + 2);
  for (let ln = afterGenerics.lineIdx; ln <= limitLine; ln++) {
    const text = lines[ln] ?? "";
    let col = ln === afterGenerics.lineIdx ? afterGenerics.col : 0;
    while (col < text.length && /\s/.test(text[col]!)) col++;
    if (col < text.length) {
      if (text[col] === "=" && text[col + 1] !== ">") {
        return { lineIdx: ln, col };
      }
      return null;
    }
  }
  return null;
}

function findTypeAliasEnd(lines: string[], startIdx: number): number {
  const eqPos = findTypeAliasEqualsPos(lines, startIdx);
  const eqLineIdx = eqPos ? eqPos.lineIdx : startIdx;
  const eqLine = lines[eqLineIdx] ?? "";
  const rhs = eqPos ? eqLine.slice(eqPos.col + 1) : eqLine;
  const state: ScanState = {
    inBlockComment: false,
    templateExprStack: [],
    inBacktick: false,
    parenDepth: 0,
  };
  const firstScan = scanBracesOnLine(rhs, state, "js");
  if (firstScan.open > firstScan.close) {
    return findBraceBlockEnd(lines, eqLineIdx, "js");
  }
  if (firstScan.endsWithSemi && firstScan.openParen <= firstScan.closeParen) {
    return eqLineIdx + 1;
  }

  // Handle multiline union/intersection/mapped types without braces (including semi: false style)
  let endIdx = eqLineIdx;
  let parenBal = firstScan.openParen - firstScan.closeParen;
  let prevLast = firstScan.lastCodeChar;
  const maxScan = Math.min(lines.length - 1, startIdx + 40);
  while (endIdx < maxScan) {
    const nextLine = lines[endIdx + 1] ?? "";
    const nextTrim = nextLine.trim();
    if (!nextTrim) break;
    const isContinuation =
      parenBal > 0 ||
      prevLast === "=" ||
      prevLast === "|" ||
      prevLast === "&" ||
      prevLast === "?" ||
      prevLast === ":" ||
      /^[ \t]+(?:[|&?:]|\w+\s*\?*:)/.test(nextLine);
    if (!isContinuation) break;
    endIdx++;
    const scan = scanBracesOnLine(nextLine, state, "js");
    if (scan.open > scan.close) {
      return findBraceBlockEnd(lines, endIdx, "js");
    }
    parenBal += scan.openParen - scan.closeParen;
    prevLast = scan.lastCodeChar;
    if (scan.endsWithSemi && parenBal <= 0) break;
  }
  return endIdx + 1;
}

function findParenCallEnd(lines: string[], startIdx: number): number {
  const state: ScanState = {
    inBlockComment: false,
    templateExprStack: [],
    inBacktick: false,
    parenDepth: 0,
  };
  let seenParen = false;
  const maxScan = Math.min(lines.length, startIdx + 2000);
  for (let i = startIdx; i < maxScan; i++) {
    const { openParen } = scanBracesOnLine(lines[i]!, state, "js");
    if (openParen > 0) seenParen = true;
    if (seenParen && (state.parenDepth ?? 0) <= 0) {
      return i + 1;
    }
  }
  return startIdx + 1;
}

function findJsBalancedExprEnd(
  lines: string[],
  fromLineIdx: number,
  fromCol = 0,
): number {
  const state: ScanState = {
    inBlockComment: false,
    templateExprStack: [],
    inBacktick: false,
    parenDepth: 0,
  };
  let braceDepth = 0;
  let parenDepth = 0;
  let bracketDepth = 0;
  let seenOpen = false;
  const maxScan = Math.min(lines.length, fromLineIdx + 2000);

  for (let i = fromLineIdx; i < maxScan; i++) {
    const slice = i === fromLineIdx ? lines[i]!.slice(fromCol) : lines[i]!;
    const scan = scanBracesOnLine(slice, state, "js");
    if (scan.open > 0 || scan.openParen > 0 || scan.openBracket > 0) {
      seenOpen = true;
    }
    braceDepth += scan.open - scan.close;
    parenDepth += scan.openParen - scan.closeParen;
    bracketDepth += scan.openBracket - scan.closeBracket;
    if (seenOpen && braceDepth <= 0 && parenDepth <= 0 && bracketDepth <= 0) {
      return i + 1;
    }
  }

  return seenOpen ? Math.min(lines.length, maxScan) : fromLineIdx + 1;
}

function findConstAssignEq(line: string): { name: string; eqCol: number } | null {
  const m = /^(?:export\s+)?(?:const|let|var)\s+([A-Za-z_$][\w$]*)\b/.exec(line);
  if (!m || !m[1]) return null;
  let angle = 0;
  let paren = 0;
  let brace = 0;
  let bracket = 0;
  let quote: "'" | '"' | "`" | null = null;
  for (let k = m[0].length; k < line.length; k++) {
    const ch = line[k]!;
    const prev = k > 0 ? line[k - 1] : "";
    if (quote) {
      if (ch === "\\") {
        k++;
        continue;
      }
      if (ch === quote) quote = null;
      continue;
    }
    if (ch === "'" || ch === '"' || ch === "`") {
      quote = ch;
      continue;
    }
    if (ch === "/" && line[k + 1] === "/") break;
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
      line[k + 1] !== "=" &&
      line[k + 1] !== ">" &&
      angle === 0 &&
      paren === 0 &&
      brace === 0 &&
      bracket === 0
    ) {
      return { name: m[1], eqCol: k };
    }
  }
  return null;
}

const TS_COMPONENT_WRAPPER_RE =
  /^(?:(?:React\s*\.\s*)?(?:memo|forwardRef|lazy)|defineComponent|defineAsyncComponent|observer)\b/;
const TS_STATE_CONFIG_WRAPPER_RE =
  /^(?:(?:React\s*\.\s*)?createContext|defineStore|createStore|defineConfig|createSlice|createAsyncThunk)\b/;

function matchWrapperCallEnd(
  lines: string[],
  lineIdx: number,
  colAfterWrapper: number,
): number | null {
  const afterGen = skipBalancedTypeParams(lines, lineIdx, colAfterWrapper, 8);
  if (!afterGen) return null;
  for (let ln = afterGen.lineIdx; ln <= Math.min(lines.length - 1, afterGen.lineIdx + 2); ln++) {
    const text = lines[ln] ?? "";
    let c = ln === afterGen.lineIdx ? afterGen.col : 0;
    while (c < text.length && /\s/.test(text[c]!)) c++;
    if (c < text.length) {
      return text[c] === "(" ? findJsBalancedExprEnd(lines, ln, c) : null;
    }
  }
  return null;
}

function hasArrowOrBraceWithin(
  lines: string[],
  startIdx: number,
  maxLookahead = 12,
): { hasArrow: boolean; hasBrace: boolean } {
  const state: ScanState = { inBlockComment: false, templateExprStack: [], inBacktick: false };
  let parenDepth = 0;
  let seenParen = false;
  let hasArrow = false;
  const end = Math.min(lines.length, startIdx + maxLookahead);
  for (let i = startIdx; i < end; i++) {
    const line = lines[i]!;
    const { open, openParen, closeParen, endsWithSemi } = scanBracesOnLine(line, state, "js");
    if (openParen > 0) seenParen = true;
    parenDepth += openParen - closeParen;
    if (line.includes("=>")) hasArrow = true;
    if (open > 0 && (!seenParen || parenDepth <= 0)) {
      return { hasArrow, hasBrace: true };
    }
    if (seenParen && parenDepth <= 0 && endsWithSemi) {
      return { hasArrow, hasBrace: false };
    }
  }
  return { hasArrow, hasBrace: false };
}

export function extractTsJsSymbols(lines: string[]): SymbolEntry[] {
  const symbols: SymbolEntry[] = [];
  const patterns: Array<{ re: RegExp; kind: string; nameGroup: number }> = [
    {
      re: /^(?:export\s+(?:default\s+)?)?(?:declare\s+)?(?:abstract\s+)?class\s+([A-Za-z_$][\w$]*)/,
      kind: "class",
      nameGroup: 1,
    },
    {
      re: /^(?:export\s+)?(?:declare\s+)?interface\s+([A-Za-z_$][\w$]*)/,
      kind: "interface",
      nameGroup: 1,
    },
    {
      re: /^(?:export\s+)?(?:declare\s+)?(?:const\s+)?enum\s+([A-Za-z_$][\w$]*)/,
      kind: "enum",
      nameGroup: 1,
    },
    {
      re: /^(?:export\s+(?:default\s+)?)?(?:declare\s+)?(?:async\s+)?function\*?\s+([A-Za-z_$][\w$]*)/,
      kind: "function",
      nameGroup: 1,
    },
    {
      re: /^(?:export\s+)?(?:const|let|var)\s+([A-Za-z_$][\w$]*)\s*(?::[^=]+)?=\s*(?:async\s+)?(?:function\b|\([^)]*\)\s*(?::[^=]+)?=>|[A-Za-z_$][\w$]*\s*=>)/,
      kind: "function",
      nameGroup: 1,
    },
  ];
  const multilineArrowStartRe =
    /^(?:export\s+)?(?:const|let|var)\s+([A-Za-z_$][\w$]*)\s*(?::[^=]+)?=\s*(?:async\s+)?\(/;

  const typeHeaderRe = /^(?:export\s+)?(?:declare\s+)?type\s+([A-Za-z_$][\w$]*)/;
  const classMemberStartRe =
    /^([ \t]{1,6})(?:(?:public|private|protected|static|readonly|override|abstract|async|get|set)\s+)*(\*\s*)?(#?[A-Za-z_$][\w$]*)/;
  const controlKeywords = new Set([
    "if",
    "for",
    "while",
    "switch",
    "catch",
    "else",
    "try",
    "return",
    "new",
    "throw",
    "await",
    "super",
    "typeof",
    "delete",
  ]);

  const routeRegisterRe =
    /^[ \t]{1,6}(?:app|router|server|fastify)\.(get|post|put|patch|delete|all|route)\s*(?:<[^>]*>)?\s*\(\s*['"`]([^'"`]+)['"`]/;
  const testSuiteRe = /^(?:describe|suite)(?:\.(?:only|skip))?\s*\(\s*['"`]([^'"`]+)['"`]/;
  const testCaseRe = /^[ \t]{0,4}(?:it|test)(?:\.(?:only|skip))?\s*\(\s*['"`]([^'"`]+)['"`]/;

  let currentClassEnd = -1;
  let currentClassIndent = -1;
  let currentFnEnd = -1;
  let currentSuiteEnd = -1;
  const commentState: ScanState = {
    inBlockComment: false,
    templateExprStack: [],
    inBacktick: false,
  };

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!;
    const wasInComment = commentState.inBlockComment;
    const wasInBacktick = commentState.inBacktick;
    scanBracesOnLine(line, commentState, "js");
    if (wasInComment || wasInBacktick) continue;

    const trimmed = line.trim();
    // Skip blank lines, comments, and orphan JSDoc `* ` / `*/` lines without
    // dropping bare generator class methods like `*items() { yield 1; }` or `* items() {`.
    if (
      !trimmed ||
      trimmed.startsWith("//") ||
      trimmed.startsWith("/*") ||
      trimmed === "*" ||
      trimmed.startsWith("*/") ||
      /^\*\s+(?![#A-Za-z_$][\w$]*\s*(?:<|\())/.test(trimmed)
    ) {
      continue;
    }

    let matchedTop = false;
    if (!line.startsWith(" ") && !line.startsWith("\t")) {
      for (const p of patterns) {
        const m = p.re.exec(line);
        if (m && m[p.nameGroup]) {
          const endLine =
            p.kind === "type"
              ? findTypeAliasEnd(lines, i)
              : findBraceBlockEnd(lines, i, "js");
          symbols.push({
            kind: p.kind,
            name: m[p.nameGroup]!,
            startLine: i + 1,
            endLine,
            depth: 0,
          });
          if (p.kind === "class") {
            currentClassEnd = endLine;
            currentClassIndent = -1;
          } else if (p.kind === "function" && endLine - (i + 1) >= 40) {
            currentFnEnd = endLine;
          }
          matchedTop = true;
          break;
        }
      }

      if (!matchedTop) {
        const mtp = typeHeaderRe.exec(line);
        if (mtp && mtp[1] && findTypeAliasEqualsPos(lines, i) !== null) {
          const endLine = findTypeAliasEnd(lines, i);
          symbols.push({
            kind: "type",
            name: mtp[1],
            startLine: i + 1,
            endLine,
            depth: 0,
          });
          matchedTop = true;
        }
      }

      if (!matchedTop) {
        const ma = multilineArrowStartRe.exec(line);
        if (ma && ma[1]) {
          const { hasArrow } = hasArrowOrBraceWithin(lines, i, 12);
          if (hasArrow) {
            const endLine = findBraceBlockEnd(lines, i, "js");
            symbols.push({
              kind: "function",
              name: ma[1],
              startLine: i + 1,
              endLine,
              depth: 0,
            });
            if (endLine - (i + 1) >= 40) {
              currentFnEnd = endLine;
            }
            matchedTop = true;
          }
        }
      }

      if (!matchedTop) {
        const assign = findConstAssignEq(line);
        if (assign) {
          let rhsLineIdx = i;
          let rhsCol = assign.eqCol + 1;
          while (rhsCol < line.length && /\s/.test(line[rhsCol]!)) rhsCol++;
          if (rhsCol >= line.length && i + 1 < lines.length) {
            rhsLineIdx = i + 1;
            const nextL = lines[rhsLineIdx]!;
            rhsCol = 0;
            while (rhsCol < nextL.length && /\s/.test(nextL[rhsCol]!)) rhsCol++;
          }
          const rhsSlice = (lines[rhsLineIdx] ?? "").slice(rhsCol);
          const compMatch = TS_COMPONENT_WRAPPER_RE.exec(rhsSlice);
          const stateMatch = !compMatch ? TS_STATE_CONFIG_WRAPPER_RE.exec(rhsSlice) : null;
          const wrapperMatch = compMatch ?? stateMatch;
          if (wrapperMatch) {
            const endLine = matchWrapperCallEnd(
              lines,
              rhsLineIdx,
              rhsCol + wrapperMatch[0].length,
            );
            if (endLine !== null) {
              symbols.push({
                kind: compMatch ? "component" : "const",
                name: assign.name,
                startLine: i + 1,
                endLine,
                depth: 0,
              });
              if (endLine - (i + 1) >= 40) {
                currentFnEnd = endLine;
              }
              matchedTop = true;
            }
          }
        }
      }

      if (!matchedTop && /^export\s+default\b/.test(line)) {
        const prefixMatch = /^export\s+default\s+/.exec(line);
        if (prefixMatch) {
          const restCol = prefixMatch[0].length;
          const rest = line.slice(restCol);
          if (/^(?:async\s+)?function\*?\s*\(/.test(rest)) {
            const endLine = findBraceBlockEnd(lines, i, "js");
            symbols.push({
              kind: "function",
              name: "default",
              startLine: i + 1,
              endLine,
              depth: 0,
            });
            matchedTop = true;
          } else if (/^(?:abstract\s+)?class\b/.test(rest)) {
            const endLine = findBraceBlockEnd(lines, i, "js");
            symbols.push({
              kind: "class",
              name: "default",
              startLine: i + 1,
              endLine,
              depth: 0,
            });
            currentClassEnd = endLine;
            currentClassIndent = -1;
            matchedTop = true;
          } else if (
            /^(?:async\s+)?(?:\([^)]*\)\s*(?::[^=]+)?=>|[A-Za-z_$][\w$]*\s*=>)/.test(rest) ||
            (/^(?:async\s+)?\(/.test(rest) && hasArrowOrBraceWithin(lines, i, 12).hasArrow)
          ) {
            const endLine = findBraceBlockEnd(lines, i, "js");
            symbols.push({
              kind: "function",
              name: "default",
              startLine: i + 1,
              endLine,
              depth: 0,
            });
            matchedTop = true;
          } else if (rest.startsWith("{") || rest.startsWith("[")) {
            const endLine = findJsBalancedExprEnd(lines, i, restCol);
            symbols.push({
              kind: "export",
              name: "default",
              startLine: i + 1,
              endLine,
              depth: 0,
            });
            matchedTop = true;
          } else {
            const compWrap = TS_COMPONENT_WRAPPER_RE.exec(rest);
            const anyCallWrap = /^([A-Za-z_$][\w$.]*)/.exec(rest);
            if (compWrap) {
              const endLine = matchWrapperCallEnd(lines, i, restCol + compWrap[0].length);
              if (endLine !== null) {
                symbols.push({
                  kind: "component",
                  name: "default",
                  startLine: i + 1,
                  endLine,
                  depth: 0,
                });
                matchedTop = true;
              }
            } else if (anyCallWrap && anyCallWrap[1]) {
              const endLine = matchWrapperCallEnd(lines, i, restCol + anyCallWrap[0].length);
              if (endLine !== null) {
                symbols.push({
                  kind: "export",
                  name: "default",
                  startLine: i + 1,
                  endLine,
                  depth: 0,
                });
                matchedTop = true;
              }
            }
          }
        }
      }

      if (!matchedTop) {
        const ms = testSuiteRe.exec(line);
        if (ms && ms[1]) {
          const endLine = findParenCallEnd(lines, i);
          symbols.push({
            kind: "suite",
            name: ms[1].slice(0, 64),
            startLine: i + 1,
            endLine,
            depth: 0,
          });
          currentSuiteEnd = endLine;
          matchedTop = true;
        }
      }
    }

    if (!matchedTop && i + 1 <= currentClassEnd) {
      const mm = classMemberStartRe.exec(line);
      const indentRaw = mm?.[1];
      const memberName = mm?.[3];
      if (indentRaw && memberName && !controlKeywords.has(memberName)) {
        const indentWidth = indentRaw.replace(/\t/g, "  ").length;
        const afterGen = skipBalancedTypeParams(lines, i, mm[0].length, 4);
        const tailOnLine =
          afterGen && afterGen.lineIdx === i
            ? line.slice(afterGen.col).trimStart()
            : afterGen
              ? (lines[afterGen.lineIdx] ?? "").slice(afterGen.col).trimStart()
              : "";
        const isMethodCallSig = tailOnLine.startsWith("(");
        const restAfterName = line.slice(mm[0].length);
        const isArrowProp =
          !mm[2] &&
          /^\s*(?::[^=]+)?=\s*(?:async\s+)?(?:\(|[A-Za-z_$][\w$]*\s*=>)/.test(
            restAfterName,
          );

        if (isMethodCallSig || isArrowProp) {
          if (currentClassIndent === -1) {
            currentClassIndent = indentWidth;
          }
          if (indentWidth === currentClassIndent) {
            const probe = hasArrowOrBraceWithin(
              lines,
              afterGen ? afterGen.lineIdx : i,
              10,
            );
            if (isMethodCallSig ? probe.hasBrace : probe.hasArrow) {
              const endLine = findBraceBlockEnd(lines, i, "js");
              symbols.push({
                kind: "method",
                name: memberName,
                startLine: i + 1,
                endLine,
                depth: 1,
              });
            }
          }
        }
      }
    } else if (!matchedTop && i + 1 <= currentFnEnd) {
      const mr = routeRegisterRe.exec(line);
      if (mr && mr[1] && mr[2]) {
        const endLine = findParenCallEnd(lines, i);
        symbols.push({
          kind: "route",
          name: `${mr[1].toUpperCase()} ${mr[2]}`,
          startLine: i + 1,
          endLine,
          depth: 1,
        });
      }
    } else if (!matchedTop) {
      const mt = testCaseRe.exec(line);
      if (mt && mt[1]) {
        const endLine = findParenCallEnd(lines, i);
        symbols.push({
          kind: "test",
          name: mt[1].slice(0, 64),
          startLine: i + 1,
          endLine,
          depth: i + 1 <= currentSuiteEnd ? 1 : 0,
        });
      }
    }
  }

  return symbols;
}

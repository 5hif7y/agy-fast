import { sliceSafeChars } from "../../utils/output-filter.js";
import type { SymbolEntry } from "./types.js";

function isPythonFStringPrefix(line: string, quoteIdx: number): boolean {
  let k = quoteIdx - 1;
  while (k >= 0 && /[A-Za-z]/.test(line[k]!)) k--;
  if (k >= 0 && /[0-9_]/.test(line[k]!)) return false;
  const prefix = line.slice(k + 1, quoteIdx).toLowerCase();
  return prefix === "f" || prefix === "fr" || prefix === "rf";
}

function isPythonPep695TypeAlias(lines: string[], startIdx: number): string | null {
  const firstLine = lines[startIdx] ?? "";
  const m = /^([ \t]*)type\s+([A-Za-z_]\w*)\s*(\[|=)/.exec(firstLine);
  if (!m || !m[2] || !m[3]) return null;
  if (m[3] === "=") {
    return firstLine[m[0].length] === "=" ? null : m[2];
  }

  // Balanced `[...]` type parameters followed by `=` (not `==`)
  let bracket = 0;
  let quote: '"' | "'" | null = null;
  const maxLine = Math.min(lines.length - 1, startIdx + 8);
  for (let ln = startIdx; ln <= maxLine; ln++) {
    const text = lines[ln] ?? "";
    const fromCol = ln === startIdx ? m[0].length - 1 : 0;
    for (let c = fromCol; c < text.length; c++) {
      const ch = text[c]!;
      if (quote) {
        if (ch === "\\") {
          c++;
          continue;
        }
        if (ch === quote) quote = null;
        continue;
      }
      if (ch === "#") break;
      if (ch === '"' || ch === "'") {
        quote = ch;
        continue;
      }
      if (ch === "[") bracket++;
      else if (ch === "]") {
        bracket--;
        if (bracket === 0) {
          for (let a = ln; a <= Math.min(lines.length - 1, ln + 2); a++) {
            const tail = a === ln ? text.slice(c + 1) : (lines[a] ?? "");
            const trimmedTail = tail.replace(/#.*$/, "").trimStart();
            if (!trimmedTail) continue;
            return trimmedTail.startsWith("=") && !trimmedTail.startsWith("==")
              ? m[2]
              : null;
          }
          return null;
        }
      }
    }
  }
  return null;
}

function parsePythonMatchSubject(
  lines: string[],
  startIdx: number,
  isContinuation: boolean[],
): string | null {
  const firstLine = lines[startIdx] ?? "";
  const m = /^[ \t]*match(?:\s+|\s*(?=[(\[]))(.*)$/.exec(firstLine);
  if (!m) return null;

  const chunks: string[] = [m[1] ?? ""];
  let k = startIdx + 1;
  while (k < lines.length && isContinuation[k]) {
    chunks.push(lines[k] ?? "");
    k++;
  }

  let cleaned = "";
  let bracket = 0;
  let quote: '"' | "'" | null = null;
  for (const rawChunk of chunks) {
    for (let c = 0; c < rawChunk.length; c++) {
      const ch = rawChunk[c]!;
      if (quote) {
        cleaned += ch;
        if (ch === "\\") {
          if (c + 1 < rawChunk.length) cleaned += rawChunk[c + 1]!;
          c++;
          continue;
        }
        if (ch === quote) quote = null;
        continue;
      }
      if (ch === "#") break;
      if (ch === '"' || ch === "'") {
        quote = ch;
        cleaned += ch;
        continue;
      }
      if (ch === "(" || ch === "[" || ch === "{") bracket++;
      else if (ch === ")" || ch === "]" || ch === "}") bracket = Math.max(0, bracket - 1);
      else if (
        bracket === 0 &&
        ch === "=" &&
        rawChunk[c - 1] !== "=" &&
        rawChunk[c - 1] !== "!" &&
        rawChunk[c - 1] !== "<" &&
        rawChunk[c - 1] !== ">" &&
        rawChunk[c - 1] !== ":" &&
        rawChunk[c + 1] !== "="
      ) {
        // Assignment (`match = ...`, `match += ...`), not a `match <subject>:` statement
        return null;
      }
      cleaned += ch;
    }
    cleaned += " ";
  }

  const trimmed = cleaned.trim();
  if (!trimmed.endsWith(":") || bracket !== 0) return null;
  const subject = trimmed.slice(0, -1).replace(/\s+/g, " ").trim();
  if (!subject || /^[=:,]/.test(subject)) return null;
  return sliceSafeChars(subject, 48);
}


export function extractPythonSymbols(lines: string[]): SymbolEntry[] {
  const symbols: SymbolEntry[] = [];
  const re = /^([ \t]*)(async\s+def|def|class)\s+([A-Za-z_]\w*)/;
  const indentOf = (l: string) => (/^[ \t]*/.exec(l)?.[0] ?? "").replace(/\t/g, "    ").length;

  // Pre-compute whether each line continues the previous logical line: it starts
  // inside a triple-quoted string, inside open brackets (multi-line signatures,
  // calls, literals), inside a Python 3.12+ f-string expression, or after a
  // backslash continuation.
  const isContinuation = new Array<boolean>(lines.length).fill(false);
  const inStringContinuation = new Array<boolean>(lines.length).fill(false);
  let activeQuote: '"""' | "'''" | null = null;
  let activeTripleIsFString = false;
  let activeSingleQuote: '"' | "'" | null = null;
  let activeSingleIsFString = false;
  let bracketDepth = 0;
  let backslashContinued = false;
  const fExprStack: Array<{
    quote: '"' | "'" | '"""' | "'''";
    braceDepth: number;
    baseBracketDepth: number;
  }> = [];

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!;
    inStringContinuation[i] =
      activeQuote !== null || activeSingleQuote !== null || backslashContinued;
    // In Python, `def`/`async def`/`class` are statements and cannot appear
    // inside open brackets or an f-string expression. Recover from mid-edit
    // unclosed brackets so subsequent symbols in the file are preserved.
    if (
      !inStringContinuation[i] &&
      (bracketDepth > 0 || fExprStack.length > 0) &&
      re.test(line)
    ) {
      bracketDepth = 0;
      fExprStack.length = 0;
      const defIndent = indentOf(line);
      for (let k = i - 1; k >= 0; k--) {
        if (inStringContinuation[k]) break;
        const t = lines[k]!.trim();
        if (!t || t.startsWith("#")) {
          isContinuation[k] = false;
          continue;
        }
        if (t.startsWith("@") && indentOf(lines[k]!) === defIndent) {
          isContinuation[k] = false;
          continue;
        }
        break;
      }
    }
    isContinuation[i] =
      inStringContinuation[i]! || bracketDepth > 0 || fExprStack.length > 0;
    backslashContinued = false;
    let j = 0;
    while (j < line.length) {
      if (activeQuote) {
        if (line[j] === "\\") {
          j += 2;
          continue;
        }
        if (activeTripleIsFString) {
          if (line[j] === "{") {
            if (line[j + 1] === "{") {
              j += 2;
              continue;
            }
            fExprStack.push({
              quote: activeQuote,
              braceDepth: 1,
              baseBracketDepth: bracketDepth,
            });
            activeQuote = null;
            activeTripleIsFString = false;
            j++;
            continue;
          }
          if (line[j] === "}" && line[j + 1] === "}") {
            j += 2;
            continue;
          }
        }
        if (line.startsWith(activeQuote, j)) {
          activeQuote = null;
          activeTripleIsFString = false;
          j += 3;
          continue;
        }
        j++;
      } else if (activeSingleQuote) {
        if (line[j] === "\\") {
          if (j === line.length - 1) {
            backslashContinued = true;
            break;
          }
          j += 2;
          continue;
        }
        if (activeSingleIsFString) {
          if (line[j] === "{") {
            if (line[j + 1] === "{") {
              j += 2;
              continue;
            }
            fExprStack.push({
              quote: activeSingleQuote,
              braceDepth: 1,
              baseBracketDepth: bracketDepth,
            });
            activeSingleQuote = null;
            activeSingleIsFString = false;
            j++;
            continue;
          }
          if (line[j] === "}" && line[j + 1] === "}") {
            j += 2;
            continue;
          }
        }
        if (line[j] === activeSingleQuote) {
          activeSingleQuote = null;
          activeSingleIsFString = false;
          j++;
          continue;
        }
        j++;
      } else {
        if (line[j] === "#") break;
        if (line.startsWith('"""', j) || line.startsWith("'''", j)) {
          activeQuote = line.startsWith('"""', j) ? '"""' : "'''";
          activeTripleIsFString = isPythonFStringPrefix(line, j);
          j += 3;
          continue;
        }
        if (line[j] === '"' || line[j] === "'") {
          activeSingleQuote = line[j] === '"' ? '"' : "'";
          activeSingleIsFString = isPythonFStringPrefix(line, j);
          j++;
          continue;
        }
        if (fExprStack.length > 0) {
          const top = fExprStack[fExprStack.length - 1]!;
          if (
            top.braceDepth === 1 &&
            bracketDepth === top.baseBracketDepth &&
            line[j] === ":" &&
            line[j + 1] !== "="
          ) {
            // Format spec (e.g. f"{x:'>10}" or f"{x:{w}}"): scan to matching `}`.
            let specDepth = 1;
            j++;
            while (j < line.length && specDepth > 0) {
              if (line[j] === "\\") {
                j += 2;
                continue;
              }
              if (line[j] === "{") specDepth++;
              else if (line[j] === "}") specDepth--;
              j++;
            }
            if (specDepth === 0) {
              fExprStack.pop();
              if (top.quote === '"""' || top.quote === "'''") {
                activeQuote = top.quote;
                activeTripleIsFString = true;
              } else {
                activeSingleQuote = top.quote;
                activeSingleIsFString = true;
              }
            }
            continue;
          }
          if (line[j] === "{") {
            top.braceDepth++;
            bracketDepth++;
            j++;
            continue;
          }
          if (line[j] === "}") {
            if (top.braceDepth === 1) {
              fExprStack.pop();
              if (top.quote === '"""' || top.quote === "'''") {
                activeQuote = top.quote;
                activeTripleIsFString = true;
              } else {
                activeSingleQuote = top.quote;
                activeSingleIsFString = true;
              }
              j++;
              continue;
            }
            top.braceDepth--;
            bracketDepth = Math.max(0, bracketDepth - 1);
            j++;
            continue;
          }
        }
        if (line[j] === "(" || line[j] === "[" || line[j] === "{") bracketDepth++;
        else if (line[j] === ")" || line[j] === "]" || line[j] === "}") {
          bracketDepth = Math.max(0, bracketDepth - 1);
        } else if (line[j] === "\\" && j === line.length - 1) backslashContinued = true;
        j++;
      }
    }
    // Single-line string without trailing backslash does not span lines in Python
    if (activeSingleQuote && !backslashContinued) {
      activeSingleQuote = null;
      activeSingleIsFString = false;
    }
  }

  interface PyRawEntry {
    indent: number;
    rawKind: "class" | "callable" | "type" | "match";
    name: string;
    defIdx: number;
    isSuiteBlock: boolean;
  }

  const raw: PyRawEntry[] = [];
  for (let i = 0; i < lines.length; i++) {
    if (isContinuation[i]) continue;
    const line = lines[i]!;
    const indent = indentOf(line);

    const m = re.exec(line);
    if (m && m[3]) {
      raw.push({
        indent,
        rawKind: m[2] === "class" ? "class" : "callable",
        name: m[3],
        defIdx: i,
        isSuiteBlock: true,
      });
      continue;
    }

    const typeAliasName = isPythonPep695TypeAlias(lines, i);
    if (typeAliasName) {
      raw.push({
        indent,
        rawKind: "type",
        name: typeAliasName,
        defIdx: i,
        isSuiteBlock: false,
      });
      continue;
    }

    const matchSubj = parsePythonMatchSubject(lines, i, isContinuation);
    if (matchSubj) {
      raw.push({
        indent,
        rawKind: "match",
        name: matchSubj,
        defIdx: i,
        isSuiteBlock: true,
      });
    }
  }

  /**
   * Decode a single-line plain/raw Python string literal, returning null for
   * non-literals, concatenation expressions, triple-quoted blocks, or
   * backslash-newline continuations / control characters.
   */
  const extractPythonStringLiteral = (expr: string): string | null => {
    const s = expr.trim();
    let idx = 0;
    if (
      s.length >= 2 &&
      (s[0] === "r" || s[0] === "R" || s[0] === "u" || s[0] === "U") &&
      (s[1] === "'" || s[1] === '"')
    ) {
      idx = 1;
    }
    const q = s[idx];
    if (q !== "'" && q !== '"') return null;
    if (s.startsWith(q.repeat(3), idx)) return null;
    idx++;
    let out = "";
    while (idx < s.length) {
      const ch = s[idx]!;
      if (ch === "\\" && idx + 1 < s.length) {
        const next = s[idx + 1]!;
        if (next === "\n" || next === "\r") return null;
        out += ch + next;
        idx += 2;
        continue;
      }
      if (ch === q) {
        return idx === s.length - 1 && !/[\r\n\t\x00-\x1f]/.test(out) ? out : null;
      }
      if (ch === "\n" || ch === "\r" || ch === "\t") return null;
      out += ch;
      idx++;
    }
    return null;
  };

  type PythonLexFrame =
    | { kind: "string"; quote: "'" | '"' | "'''" | '"""'; isFString: boolean }
    | { kind: "expr"; braceDepth: number; parenDepth: number };

  const matchPythonStringStart = (
    text: string,
    pos: number,
  ): { nextIdx: number; quote: "'" | '"' | "'''" | '"""'; isFString: boolean } | null => {
    let quoteStart = -1;
    let isFString = false;
    const ch = text[pos];
    if (ch === "'" || ch === '"') {
      quoteStart = pos;
    } else if (pos === 0 || !/[A-Za-z0-9_]/.test(text[pos - 1]!)) {
      const p2 = text.slice(pos, pos + 2).toLowerCase();
      if (
        (p2 === "rf" || p2 === "fr" || p2 === "rb" || p2 === "br") &&
        (text[pos + 2] === "'" || text[pos + 2] === '"')
      ) {
        quoteStart = pos + 2;
        isFString = p2.includes("f");
      } else {
        const p1 = (ch ?? "").toLowerCase();
        if (
          (p1 === "r" || p1 === "u" || p1 === "b" || p1 === "f") &&
          (text[pos + 1] === "'" || text[pos + 1] === '"')
        ) {
          quoteStart = pos + 1;
          isFString = p1 === "f";
        }
      }
    }
    if (quoteStart < 0) return null;
    const qChar = text[quoteStart] as "'" | '"';
    const triple = qChar === "'" ? "'''" : '"""';
    if (text.startsWith(triple, quoteStart)) {
      return { nextIdx: quoteStart + 3, quote: triple, isFString };
    }
    return { nextIdx: quoteStart + 1, quote: qChar, isFString };
  };

  /**
   * Advance one lexical token inside an active Python string or PEP 701 f-string
   * interpolation frame. Always advances strictly forward (linear time).
   */
  const stepPythonLexFrame = (
    text: string,
    pos: number,
    stack: PythonLexFrame[],
  ): number => {
    const top = stack[stack.length - 1]!;
    const ch = text[pos]!;
    if (top.kind === "string") {
      if (ch === "\\" && pos + 1 < text.length) {
        return pos + 2;
      }
      if (top.isFString && ch === "{") {
        if (text[pos + 1] === "{") return pos + 2;
        stack.push({ kind: "expr", braceDepth: 1, parenDepth: 0 });
        return pos + 1;
      }
      if (top.isFString && ch === "}" && text[pos + 1] === "}") {
        return pos + 2;
      }
      if (top.quote.length === 3) {
        if (text.startsWith(top.quote, pos)) {
          stack.pop();
          return pos + 3;
        }
        return pos + 1;
      }
      if (ch === top.quote) {
        stack.pop();
        return pos + 1;
      }
      // Single-quoted Python strings cannot span raw newlines without backslash.
      if (ch === "\n" || ch === "\r") {
        stack.pop();
        return pos + 1;
      }
      return pos + 1;
    }

    // Inside f-string `{...}` interpolation expression (PEP 701 supports nested
    // same-quote strings, format specs, and comments on multiline expressions).
    if (ch === "#") {
      let next = pos + 1;
      while (next < text.length && text[next] !== "\n") next++;
      return next;
    }
    const strStart = matchPythonStringStart(text, pos);
    if (strStart) {
      stack.push({
        kind: "string",
        quote: strStart.quote,
        isFString: strStart.isFString,
      });
      return strStart.nextIdx;
    }
    if (
      top.braceDepth === 1 &&
      top.parenDepth === 0 &&
      ch === ":" &&
      text[pos + 1] !== "="
    ) {
      // Format specifier (e.g. f"{x:'>10}" or f"{x:{w}}"): scan to matching `}`.
      let specDepth = 1;
      let next = pos + 1;
      while (next < text.length && specDepth > 0) {
        if (text[next] === "\\" && next + 1 < text.length) {
          next += 2;
          continue;
        }
        if (text[next] === "{") specDepth++;
        else if (text[next] === "}") specDepth--;
        next++;
      }
      if (specDepth === 0) {
        stack.pop();
      }
      return next;
    }
    if (ch === "(" || ch === "[") {
      top.parenDepth++;
      return pos + 1;
    }
    if (ch === ")" || ch === "]") {
      top.parenDepth = Math.max(0, top.parenDepth - 1);
      return pos + 1;
    }
    if (ch === "{") {
      top.braceDepth++;
      return pos + 1;
    }
    if (ch === "}") {
      top.braceDepth--;
      if (top.braceDepth === 0) {
        stack.pop();
      }
      return pos + 1;
    }
    return pos + 1;
  };

  /**
   * Split a Python argument list on top-level commas while respecting quotes,
   * PEP 701 f-strings, backslash escapes, and nested `(...)` / `[...]` / `{...}`.
   */
  const splitTopLevelPythonArgs = (argsText: string): string[] => {
    const parts: string[] = [];
    const lexStack: PythonLexFrame[] = [];
    let depth = 0;
    let start = 0;
    let k = 0;
    while (k < argsText.length) {
      if (lexStack.length > 0) {
        k = stepPythonLexFrame(argsText, k, lexStack);
        continue;
      }
      const strStart = matchPythonStringStart(argsText, k);
      if (strStart) {
        lexStack.push({
          kind: "string",
          quote: strStart.quote,
          isFString: strStart.isFString,
        });
        k = strStart.nextIdx;
        continue;
      }
      const ch = argsText[k]!;
      if (ch === "(" || ch === "[" || ch === "{") {
        depth++;
      } else if (ch === ")" || ch === "]" || ch === "}") {
        depth = Math.max(0, depth - 1);
      } else if (ch === "," && depth === 0) {
        const seg = argsText.slice(start, k).trim();
        if (seg) parts.push(seg);
        start = k + 1;
      }
      k++;
    }
    const tail = argsText.slice(start).trim();
    if (tail) parts.push(tail);
    return parts;
  };

  /**
   * Lex line-start Python decorators cleanly: preserves newlines so inline `#`
   * comments terminate at EOL, ignores `@` tokens inside strings/comments/PEP 614
   * multiline subscript expressions, and supports PEP 701 same-quote f-strings.
   */
  const parsePythonDecorators = (
    rawBlock: string,
  ): Array<{ name: string; args?: string }> => {
    const parsed: Array<{ name: string; args?: string }> = [];
    let i = 0;
    let atLineStart = true;

    const skipToLineEnd = () => {
      while (i < rawBlock.length && rawBlock[i] !== "\n") i++;
      if (rawBlock[i] === "\n") i++;
      atLineStart = true;
    };

    // Skip the rest of a decorator expression across balanced `[]`/`()`/`{}`,
    // multiline triple-quoted strings, PEP 701 f-strings, and backslash continuations.
    const skipDecoratorExpression = () => {
      const lexStack: PythonLexFrame[] = [];
      let exprDepth = 0;
      while (i < rawBlock.length) {
        if (lexStack.length > 0) {
          i = stepPythonLexFrame(rawBlock, i, lexStack);
          continue;
        }
        const cur = rawBlock[i]!;
        if (cur === "\n") {
          i++;
          if (exprDepth === 0) {
            atLineStart = true;
            return;
          }
          continue;
        }
        if (cur === "\r") {
          i++;
          if (rawBlock[i] === "\n") i++;
          if (exprDepth === 0) {
            atLineStart = true;
            return;
          }
          continue;
        }
        if (cur === "#") {
          while (i < rawBlock.length && rawBlock[i] !== "\n") i++;
          continue;
        }
        if (cur === "\\") {
          if (rawBlock[i + 1] === "\n") {
            i += 2;
            continue;
          }
          if (rawBlock[i + 1] === "\r" && rawBlock[i + 2] === "\n") {
            i += 3;
            continue;
          }
          i++;
          continue;
        }
        const strStart = matchPythonStringStart(rawBlock, i);
        if (strStart) {
          lexStack.push({
            kind: "string",
            quote: strStart.quote,
            isFString: strStart.isFString,
          });
          i = strStart.nextIdx;
          continue;
        }
        if (cur === "(" || cur === "[" || cur === "{") {
          exprDepth++;
        } else if (cur === ")" || cur === "]" || cur === "}") {
          exprDepth = Math.max(0, exprDepth - 1);
        }
        i++;
      }
      atLineStart = true;
    };

    while (i < rawBlock.length) {
      const ch = rawBlock[i]!;
      if (ch === "\n" || ch === "\r") {
        i++;
        atLineStart = true;
        continue;
      }
      if (ch === " " || ch === "\t") {
        i++;
        continue;
      }
      if (ch === "#") {
        skipToLineEnd();
        continue;
      }
      if (!atLineStart || ch !== "@") {
        atLineStart = false;
        skipDecoratorExpression();
        continue;
      }

      i++; // skip '@'
      while (i < rawBlock.length && (rawBlock[i] === " " || rawBlock[i] === "\t")) i++;
      const nameStart = i;
      while (
        i < rawBlock.length &&
        /[A-Za-z0-9_.\s]/.test(rawBlock[i]!) &&
        rawBlock[i] !== "\n" &&
        rawBlock[i] !== "\r"
      ) {
        if (rawBlock[i] === "(" || rawBlock[i] === "#") break;
        i++;
      }
      const compactName = rawBlock.slice(nameStart, i).replace(/\s+/g, "");
      if (!/^[A-Za-z_]\w*(?:\.[A-Za-z_]\w*)*$/.test(compactName)) {
        skipDecoratorExpression();
        continue;
      }

      while (i < rawBlock.length && (rawBlock[i] === " " || rawBlock[i] === "\t")) i++;
      const nextCh = rawBlock[i];
      if (nextCh !== "(") {
        if (nextCh === undefined || nextCh === "\n" || nextCh === "\r" || nextCh === "#") {
          parsed.push({ name: compactName });
        }
        skipDecoratorExpression();
        continue;
      }

      i++; // skip '('
      let parenDepth = 1;
      const lexStack: PythonLexFrame[] = [];
      const argChunks: string[] = [];
      let segStart = i;
      let closed = false;

      while (i < rawBlock.length && parenDepth > 0) {
        if (lexStack.length > 0) {
          i = stepPythonLexFrame(rawBlock, i, lexStack);
          continue;
        }
        const cur = rawBlock[i]!;
        if (cur === "#") {
          argChunks.push(rawBlock.slice(segStart, i));
          while (i < rawBlock.length && rawBlock[i] !== "\n") i++;
          if (rawBlock[i] === "\n") {
            argChunks.push("\n");
            i++;
          }
          segStart = i;
          continue;
        }
        const strStart = matchPythonStringStart(rawBlock, i);
        if (strStart) {
          lexStack.push({
            kind: "string",
            quote: strStart.quote,
            isFString: strStart.isFString,
          });
          i = strStart.nextIdx;
          continue;
        }
        if (cur === "(") {
          parenDepth++;
        } else if (cur === ")") {
          parenDepth--;
          if (parenDepth === 0) {
            argChunks.push(rawBlock.slice(segStart, i));
            i++;
            closed = true;
            break;
          }
        }
        i++;
      }

      if (closed) {
        parsed.push({ name: compactName, args: argChunks.join("") });
      }
      skipDecoratorExpression();
    }

    return parsed;
  };

  const NON_ROUTE_RECEIVER_SEGMENTS = new Set([
    "mock",
    "mocker",
    "responses",
    "respx",
    "httpretty",
  ]);
  const MAX_ROUTE_PATH_LEN = 100;

  /**
   * Extract route metadata from Flask/FastAPI decorators or `@dataclass` /
   * `@pytest.fixture` tags on lines above a Python function or class.
   */
  const extractPythonDecoratorDetail = (fromIdx: number, toIdx: number): string | undefined => {
    if (fromIdx >= toIdx) return undefined;
    const decorators = parsePythonDecorators(lines.slice(fromIdx, toIdx).join("\n"));
    if (decorators.length === 0) return undefined;

    const tags: string[] = [];
    for (const dec of decorators) {
      const routeMatch = /^(.+)\.(route|api_route|get|post|put|delete|patch|options|head)$/.exec(
        dec.name,
      );
      if (!routeMatch || dec.args === undefined) continue;

      const receiver = routeMatch[1]!;
      const receiverSegments = receiver.split(".");
      if (
        receiver === "cache" ||
        receiverSegments.some((seg) => NON_ROUTE_RECEIVER_SEGMENTS.has(seg))
      ) {
        continue;
      }

      const topArgs = splitTopLevelPythonArgs(dec.args);
      let routePath: string | null = null;
      let kwMethodsExpr: string | null = null;

      for (const arg of topArgs) {
        const pathKw = /^(?:path|rule)\s*=\s*([\s\S]+)$/.exec(arg);
        if (pathKw && routePath === null) {
          routePath = extractPythonStringLiteral(pathKw[1]!);
        }
        const methodsKw = /^methods\s*=\s*([\[\(\{][\s\S]*[\]\)\}])$/.exec(arg);
        if (methodsKw && kwMethodsExpr === null) {
          kwMethodsExpr = methodsKw[1]!;
        }
      }
      if (routePath === null && topArgs[0] && !/^[A-Za-z_]\w*\s*=/.test(topArgs[0])) {
        routePath = extractPythonStringLiteral(topArgs[0]);
      }
      if (!routePath || !routePath.startsWith("/")) continue;

      const displayPath =
        routePath.length > MAX_ROUTE_PATH_LEN
          ? `${routePath.slice(0, MAX_ROUTE_PATH_LEN - 3)}...`
          : routePath;

      const verb = routeMatch[2]!;
      let methodLabel = verb === "route" || verb === "api_route" ? "" : verb.toUpperCase();
      if (!methodLabel && kwMethodsExpr) {
        const inner = kwMethodsExpr.slice(1, -1);
        const methods = splitTopLevelPythonArgs(inner)
          .map((item) => extractPythonStringLiteral(item))
          .filter((val): val is string => val !== null && /^[A-Za-z]+$/.test(val))
          .map((val) => val.toUpperCase());
        if (methods.length > 0) {
          methodLabel = methods.join("|");
        }
      }
      tags.push(methodLabel ? `route ${methodLabel} ${displayPath}` : `route ${displayPath}`);
      if (tags.length >= 2) break;
    }

    if (tags.length === 0) {
      for (const dec of decorators) {
        if (dec.name === "dataclass" || dec.name === "dataclasses.dataclass") {
          tags.push("@dataclass");
          break;
        }
        if (dec.name === "pytest.fixture") {
          tags.push("@pytest.fixture");
          break;
        }
      }
    }

    return tags.length > 0 ? `(${tags.join("; ")})` : undefined;
  };


  const suiteStack: Array<{ kind: string; indent: number; endLine: number }> = [];

  for (let idx = 0; idx < raw.length; idx++) {
    const item = raw[idx]!;
    while (
      suiteStack.length > 0 &&
      (item.defIdx + 1 > suiteStack[suiteStack.length - 1]!.endLine ||
        item.indent <= suiteStack[suiteStack.length - 1]!.indent)
    ) {
      suiteStack.pop();
    }

    let startIdx = item.defIdx;
    if (item.rawKind === "class" || item.rawKind === "callable") {
      // Decorators directly above the def/class belong to the symbol.
      const prevFloor = idx > 0 ? raw[idx - 1]!.defIdx : -1;
      for (let j = item.defIdx - 1; j > prevFloor; j--) {
        if (isContinuation[j] || !lines[j]!.trim()) continue;
        const trimmed = lines[j]!.trimStart();
        if (trimmed.startsWith("#")) continue;
        if (!trimmed.startsWith("@") || indentOf(lines[j]!) !== item.indent) break;
        startIdx = j;
      }
    }

    let endIdx = item.defIdx;
    if (!item.isSuiteBlock) {
      while (endIdx + 1 < lines.length && isContinuation[endIdx + 1]) {
        endIdx++;
      }
    } else {
      endIdx = lines.length - 1;
      for (let j = item.defIdx + 1; j < lines.length; j++) {
        if (isContinuation[j]) continue;
        const l = lines[j]!;
        const trimmed = l.trim();
        if (!trimmed || trimmed.startsWith("#")) continue;
        if (indentOf(l) <= item.indent) {
          endIdx = j - 1;
          break;
        }
      }
      // Trailing blank lines and comments at or left of the def indent introduce
      // what follows, not this body.
      while (endIdx > item.defIdx) {
        const trimmed = lines[endIdx]!.trim();
        if (
          trimmed &&
          !(
            !isContinuation[endIdx] &&
            trimmed.startsWith("#") &&
            indentOf(lines[endIdx]!) <= item.indent
          )
        ) {
          break;
        }
        endIdx--;
      }
    }

    const inClass = suiteStack.some((s) => s.kind === "class");
    const finalKind =
      item.rawKind === "callable"
        ? inClass
          ? "method"
          : "function"
        : item.rawKind;
    const depth =
      suiteStack.length > 0 ? Math.min(2, suiteStack.length) : item.indent > 0 ? 1 : 0;

    const detail =
      item.rawKind === "class" || item.rawKind === "callable"
        ? extractPythonDecoratorDetail(startIdx, item.defIdx)
        : undefined;
    symbols.push({
      kind: finalKind,
      name: item.name,
      startLine: startIdx + 1,
      endLine: endIdx + 1,
      depth,
      ...(detail ? { detail } : {}),
    });

    if (item.isSuiteBlock) {
      suiteStack.push({
        kind: finalKind,
        indent: item.indent,
        endLine: endIdx + 1,
      });
    }
  }

  return symbols;
}

import type { SymbolEntry } from "./types.js";

export type CLikeDialect = "c-cpp" | "csharp" | "java" | "kotlin" | "swift";

interface CLikeScanState {
  inBlockComment: boolean;
  rawStringDelim: string | null;
  inVerbatimString: boolean;
  inPreprocessorCont: boolean;
}

interface CLikeLineScan {
  code: string;
  /** Exact 0-based raw column in the source line for every character of `code`. */
  codeCols: number[];
  openBrace: number;
  closeBrace: number;
  openParen: number;
  closeParen: number;
  isPreprocessor: boolean;
}

function isSpaceCode(code: number): boolean {
  return code === 32 || code === 9 || code === 13 || code === 10 || code === 12 || code === 11;
}

function isIdentPartCode(code: number): boolean {
  return (
    (code >= 65 && code <= 90) ||
    (code >= 97 && code <= 122) ||
    (code >= 48 && code <= 57) ||
    code === 95
  );
}

function isIdentLeadCode(code: number): boolean {
  return (
    (code >= 65 && code <= 90) ||
    (code >= 97 && code <= 122) ||
    code === 95
  );
}

const CPP_OP_CHARS = "+-*/%^&|~!=<>[]";

function isCppOpCharCode(code: number): boolean {
  return CPP_OP_CHARS.includes(String.fromCharCode(code));
}

function createCLikeScanState(): CLikeScanState {
  return {
    inBlockComment: false,
    rawStringDelim: null,
    inVerbatimString: false,
    inPreprocessorCont: false,
  };
}

function scanCLikeLine(line: string, state: CLikeScanState): CLikeLineScan {
  let code = "";
  const codeCols: number[] = [];
  let openBrace = 0;
  let closeBrace = 0;
  let openParen = 0;
  let closeParen = 0;

  if (state.inPreprocessorCont) {
    const trimmedEnd = line.trimEnd();
    state.inPreprocessorCont = trimmedEnd.endsWith("\\");
    return { code, codeCols, openBrace, closeBrace, openParen, closeParen, isPreprocessor: true };
  }

  if (!state.inBlockComment && state.rawStringDelim === null && !state.inVerbatimString) {
    const trimmed = line.trimStart();
    if (trimmed.startsWith("#")) {
      state.inPreprocessorCont = line.trimEnd().endsWith("\\");
      return { code, codeCols, openBrace, closeBrace, openParen, closeParen, isPreprocessor: true };
    }
  }

  let i = 0;
  let inSingle = false;
  let inDouble = false;

  while (i < line.length) {
    const ch = line[i]!;
    const next = line[i + 1];

    if (state.inBlockComment) {
      if (ch === "*" && next === "/") {
        state.inBlockComment = false;
        code += " ";
        codeCols.push(i);
        i += 2;
      } else {
        i++;
      }
      continue;
    }

    if (state.rawStringDelim !== null) {
      const closeSeq = `)${state.rawStringDelim}"`;
      if (ch === ")" && line.startsWith(closeSeq, i)) {
        state.rawStringDelim = null;
        code += '""';
        codeCols.push(i, i);
        i += closeSeq.length;
      } else {
        i++;
      }
      continue;
    }

    if (state.inVerbatimString) {
      if (ch === '"' && next === '"') {
        i += 2;
        continue;
      }
      if (ch === '"') {
        state.inVerbatimString = false;
      }
      i++;
      continue;
    }

    if (inSingle) {
      if (ch === "\\") {
        i += 2;
        continue;
      }
      if (ch === "'") inSingle = false;
      i++;
      continue;
    }

    if (inDouble) {
      if (ch === "\\") {
        i += 2;
        continue;
      }
      if (ch === '"') inDouble = false;
      i++;
      continue;
    }

    if (ch === "/" && next === "/") break;
    if (ch === "/" && next === "*") {
      state.inBlockComment = true;
      code += " ";
      codeCols.push(i);
      i += 2;
      continue;
    }

    // C++11 raw string literal: R"delim(...)delim"
    if (ch === "R" && next === '"' && (i === 0 || !/\w/.test(line[i - 1]!))) {
      const parenPos = line.indexOf("(", i + 2);
      if (parenPos >= 0 && parenPos - (i + 2) <= 16 && /^[A-Za-z0-9_]{0,16}$/.test(line.slice(i + 2, parenPos))) {
        state.rawStringDelim = line.slice(i + 2, parenPos);
        code += '""';
        codeCols.push(i, i);
        i = parenPos + 1;
        continue;
      }
    }

    // C# verbatim string: @"..." / $@"..." / @$"..."
    if (
      (ch === "@" && next === '"') ||
      (ch === "$" && next === "@" && line[i + 2] === '"') ||
      (ch === "@" && next === "$" && line[i + 2] === '"')
    ) {
      state.inVerbatimString = true;
      code += '""';
      codeCols.push(i, i);
      i += ch === "@" && next === '"' ? 2 : 3;
      continue;
    }

    if (ch === "'") {
      inSingle = true;
      code += "''";
      codeCols.push(i, i);
      i++;
      continue;
    }

    if (ch === '"') {
      inDouble = true;
      code += '""';
      codeCols.push(i, i);
      i++;
      continue;
    }

    code += ch;
    codeCols.push(i);
    if (ch === "{") openBrace++;
    else if (ch === "}") closeBrace++;
    else if (ch === "(") openParen++;
    else if (ch === ")") closeParen++;
    i++;
  }

  return { code, codeCols, openBrace, closeBrace, openParen, closeParen, isPreprocessor: false };
}

function findCLikeBlockEnd(
  lines: string[],
  startIdx: number,
  startFromLineIdx = startIdx,
  startFromCol = 0,
): { endLine: number; hasBrace: boolean; closeLineCode: string } {
  const state = createCLikeScanState();
  let braceDepth = 0;
  let parenDepth = 0;
  let seenOpen = false;
  const maxScan = Math.min(lines.length, startIdx + 2000);

  for (let i = startFromLineIdx; i < maxScan; i++) {
    const rawLine = i === startFromLineIdx ? lines[i]!.slice(startFromCol) : lines[i]!;
    const scan = scanCLikeLine(rawLine, state);
    if (scan.isPreprocessor) continue;

    if (scan.openBrace > 0) seenOpen = true;
    braceDepth += scan.openBrace - scan.closeBrace;
    parenDepth = Math.max(0, parenDepth + scan.openParen - scan.closeParen);

    if (seenOpen && braceDepth <= 0) {
      return { endLine: i + 1, hasBrace: true, closeLineCode: scan.code };
    }
    // Hit an enclosing container's closing `}` before seeing any opening `{`
    if (!seenOpen && braceDepth < 0) {
      return { endLine: Math.max(startIdx + 1, i), hasBrace: false, closeLineCode: "" };
    }
    if (!seenOpen && parenDepth === 0 && scan.code.trimEnd().endsWith(";")) {
      return { endLine: i + 1, hasBrace: false, closeLineCode: scan.code };
    }
    if (!seenOpen && i > startIdx + 40) {
      return { endLine: startIdx + 1, hasBrace: false, closeLineCode: "" };
    }
  }

  return {
    endLine: seenOpen ? Math.min(lines.length, maxScan) : startIdx + 1,
    hasBrace: seenOpen,
    closeLineCode: "",
  };
}

function findCLikeCallableBodyEnd(
  lines: string[],
  startIdx: number,
  openParenColOnScanCode: number,
  firstLineScan: CLikeLineScan,
  allowCxxInitList: boolean,
): number | null {
  const state = createCLikeScanState();
  let parenDepth = 0;
  let closedParams = false;
  let inInitList = false;
  let initBraceDepth = 0;
  let sawFatArrow = false;
  const maxHeaderLine = Math.min(lines.length, startIdx + 16);

  for (let i = startIdx; i < maxHeaderLine; i++) {
    const scan = i === startIdx ? firstLineScan : scanCLikeLine(lines[i]!, state);
    if (i > startIdx && scan.isPreprocessor) continue;
    const code = scan.code;
    const codeCols = scan.codeCols;
    const startCol = i === startIdx ? openParenColOnScanCode : 0;

    for (let c = startCol; c < code.length; c++) {
      const ch = code[c]!;
      const next = code[c + 1];

      if (!closedParams) {
        if (ch === "(") parenDepth++;
        else if (ch === ")") {
          parenDepth--;
          if (parenDepth <= 0) {
            closedParams = true;
            parenDepth = 0;
          }
        }
        continue;
      }

      if (sawFatArrow) {
        if (ch === "{") {
          return findCLikeBlockEnd(lines, startIdx, i, codeCols[c]!).endLine;
        }
        if (ch === "(") parenDepth++;
        else if (ch === ")") parenDepth = Math.max(0, parenDepth - 1);
        else if (ch === ";" && parenDepth === 0) return i + 1;
        else if (ch === "}" && parenDepth === 0) return null;
        continue;
      }

      if (ch === "=" && next === ">") {
        sawFatArrow = true;
        c++;
        continue;
      }

      // Only C++ constructors have `: member_{init}` initializer lists; other languages
      // use `:` for return types (Kotlin) or generic constraints (`where T : class` in C#).
      if (allowCxxInitList && ch === ":" && next !== ":" && !inInitList) {
        inInitList = true;
        continue;
      }

      if (inInitList) {
        if (ch === "(") {
          parenDepth++;
          continue;
        }
        if (ch === ")") {
          parenDepth = Math.max(0, parenDepth - 1);
          continue;
        }
        if (ch === "{") {
          // Member brace-initializer `member_{0}` / `Base<T>{0}` follows an identifier or `>`,
          // whereas the constructor body `{` follows `)`, `}`, whitespace, or start of line.
          let prevIdx = c - 1;
          while (prevIdx >= startCol && isSpaceCode(code.charCodeAt(prevIdx))) prevIdx--;
          const prevCh = prevIdx >= startCol ? code[prevIdx]! : "";
          if (initBraceDepth > 0 || /[\w>]/.test(prevCh)) {
            initBraceDepth++;
            continue;
          }
          // Standalone `{` opens the constructor body at exact raw column `codeCols[c]!`
          return findCLikeBlockEnd(lines, startIdx, i, codeCols[c]!).endLine;
        }
        if (ch === "}" && initBraceDepth > 0) {
          initBraceDepth--;
          continue;
        }
        if ((ch === ";" || ch === "}") && parenDepth === 0 && initBraceDepth === 0) {
          return null;
        }
        continue;
      }

      if (ch === ";" || ch === "}") {
        return null;
      }
      if (ch === "{") {
        return findCLikeBlockEnd(lines, startIdx, i, codeCols[c]!).endLine;
      }
    }
  }

  return null;
}

const CLIKE_EXCLUDED_NAMES = new Set(
  "if for while switch catch else do try lock using fixed checked unchecked unsafe foreach when return sizeof alignof decltype typeof nameof static_assert assert new delete throw typedef case requires noexcept".split(
    " ",
  ),
);

const CLIKE_MODIFIERS = new Set(
  "public private protected internal file static final abstract sealed override virtual inline __inline __forceinline constexpr consteval constinit explicit extern async synchronized native unsafe readonly new partial friend open suspend mutating".split(
    " ",
  ),
);

/**
 * Strip leading inline attributes/annotations:
 * - C++ `[[nodiscard]]`, `[[gnu::unused]]`
 * - C# `[HttpGet("/users")]`, `[Authorize]`
 * - Java/Kotlin/Swift `@Override`, `@SuppressWarnings("unchecked")`, `@objc`
 * Returns the remaining slice and its exact offset inside `code`.
 */
function stripLeadingCLikeAttributes(code: string): { rest: string; offset: number } {
  let pos = 0;
  const len = code.length;

  while (pos < len) {
    while (pos < len && isSpaceCode(code.charCodeAt(pos))) pos++;
    if (pos >= len) break;

    const ch = code[pos]!;
    if (ch === "[") {
      let depth = 0;
      let closed = false;
      let k = pos;
      for (; k < len; k++) {
        const c = code[k]!;
        if (c === "[") depth++;
        else if (c === "]") {
          depth--;
          if (depth === 0) {
            pos = k + 1;
            closed = true;
            break;
          }
        }
      }
      if (!closed) {
        return { rest: "", offset: len };
      }
      continue;
    }

    if (ch === "@") {
      let k = pos + 1;
      if (k >= len || !isIdentLeadCode(code.charCodeAt(k))) break;
      while (
        k < len &&
        (isIdentPartCode(code.charCodeAt(k)) || code[k] === "." || code[k] === ":")
      ) {
        k++;
      }
      let nextPos = k;
      while (nextPos < len && isSpaceCode(code.charCodeAt(nextPos))) nextPos++;
      if (nextPos < len && code[nextPos] === "(") {
        let pDepth = 0;
        let closed = false;
        for (let m = nextPos; m < len; m++) {
          if (code[m] === "(") pDepth++;
          else if (code[m] === ")") {
            pDepth--;
            if (pDepth === 0) {
              k = m + 1;
              closed = true;
              break;
            }
          }
        }
        if (!closed) {
          return { rest: "", offset: len };
        }
      }
      pos = k;
      continue;
    }

    break;
  }

  return { rest: code.slice(pos), offset: pos };
}

function stripInlineTemplatePrefix(code: string): { rest: string; offset: number; stripped: boolean } {
  const m = /^\s*template\s*</.exec(code);
  if (!m) return { rest: code, offset: 0, stripped: false };
  let angle = 0;
  let paren = 0;
  for (let i = m[0].length - 1; i < code.length; i++) {
    const ch = code[i]!;
    if (ch === "(") paren++;
    else if (ch === ")") paren = Math.max(0, paren - 1);
    else if (ch === "<" && paren === 0) angle++;
    else if (ch === ">" && paren === 0) {
      angle--;
      if (angle === 0) {
        return { rest: code.slice(i + 1), offset: i + 1, stripped: true };
      }
    }
  }
  return { rest: "", offset: code.length, stripped: true };
}

/**
 * Scan backwards from `endIdx` (exclusive) over an optional balanced `<...>`
 * generic argument list (bounded to 512 chars so malformed lines stay O(1)).
 */
function skipTrailingBalancedAngleBackward(code: string, endIdx: number, maxSpan = 512): number {
  let p = endIdx - 1;
  while (p >= 0 && isSpaceCode(code.charCodeAt(p))) p--;
  if (p < 0 || code.charCodeAt(p) !== 62 /* '>' */) return p + 1;
  const minP = Math.max(0, p - maxSpan);
  let d = 0;
  for (let k = p; k >= minP; k--) {
    const cc = code.charCodeAt(k);
    if (cc === 62) d++;
    else if (cc === 60 /* '<' */) {
      d--;
      if (d === 0) {
        let q = k - 1;
        while (q >= 0 && isSpaceCode(code.charCodeAt(q))) q--;
        return q + 1;
      }
    }
  }
  return p + 1;
}

/**
 * Check backwards from `endIdx` (exclusive) for a C++ `operator...` token
 * (e.g. `operator==`, `operator[]`, `operator()`, `operator+`) in strictly O(1).
 */
function matchCppOperatorBackward(
  code: string,
  endIdx: number,
): { name: string; nameStart: number } | null {
  let p = endIdx - 1;
  while (p >= 0 && isSpaceCode(code.charCodeAt(p))) p--;
  if (p < 0) return null;

  let opEnd = p + 1;
  let opStart = -1;
  // `operator()` or `operator[]`
  if (
    (code[p] === ")" && p > 0 && code[p - 1] === "(") ||
    (code[p] === "]" && p > 0 && code[p - 1] === "[")
  ) {
    opStart = p - 1;
  } else if (isCppOpCharCode(code.charCodeAt(p))) {
    // At most 4 operator punctuation characters (e.g. `<=>`, `->*`, `>>=`)
    const minOp = Math.max(0, p - 4);
    let q = p;
    while (q >= minOp && isCppOpCharCode(code.charCodeAt(q))) q--;
    opStart = q + 1;
  } else {
    return null;
  }

  let kwEnd = opStart - 1;
  while (kwEnd >= 0 && isSpaceCode(code.charCodeAt(kwEnd))) kwEnd--;
  const kwStart = kwEnd - 7; // "operator".length === 8
  if (kwStart < 0) return null;
  if (code.slice(kwStart, kwEnd + 1) !== "operator") return null;
  if (kwStart > 0 && isIdentPartCode(code.charCodeAt(kwStart - 1))) return null;
  // Require whitespace or start before `operator`
  if (kwStart > 0 && !isSpaceCode(code.charCodeAt(kwStart - 1))) return null;

  return {
    name: `operator${code.slice(opStart, opEnd)}`,
    nameStart: kwStart,
  };
}

/**
 * Check in strictly O(1) whether position `parenIdx` (`(`) is preceded by a
 * callable name (identifier, destructor `~Name`, optional `<T>` generic list,
 * or C++ `operator...`), and NOT a bare modifier like `public (int, string)`.
 */
function isCallableNameBeforeParen(code: string, parenIdx: number): boolean {
  const afterAngleEnd = skipTrailingBalancedAngleBackward(code, parenIdx, 512);
  let p = afterAngleEnd - 1;
  while (p >= 0 && isSpaceCode(code.charCodeAt(p))) p--;
  if (p < 0) return false;

  // Check C++ `operator==(` / `operator[]()` / `operator()(`
  if (matchCppOperatorBackward(code, p + 1) !== null) {
    return true;
  }

  // Scan backwards over identifier `[A-Za-z_~]\w*`
  if (!isIdentPartCode(code.charCodeAt(p))) return false;
  const identEnd = p + 1;
  while (p >= 0 && isIdentPartCode(code.charCodeAt(p))) p--;
  if (p >= 0 && code.charCodeAt(p) === 126 /* '~' */) p--;
  const identStart = p + 1;

  const lead = code.charCodeAt(identStart);
  if (!isIdentLeadCode(lead) && lead !== 126) return false;

  const word = code.slice(identStart, identEnd);
  if (word === "operator") {
    // `operator()(int x)` has `()` right after `operator`; parameter list is the NEXT `(`
    if (code[parenIdx + 1] === ")") return false;
    return false;
  }
  return !CLIKE_MODIFIERS.has(word);
}

function matchCLikeCallableHeader(
  code: string,
  inTypeScope: boolean,
  currentTypeName: string | null,
): { name: string; openParenCol: number; isConstructor: boolean } | null {
  const trimmed = code.trimStart();
  if (
    !trimmed ||
    trimmed.startsWith("}") ||
    trimmed.startsWith(";") ||
    trimmed.startsWith(":")
  ) {
    return null;
  }

  // Locate parameter-list `(` at angleDepth === 0 && parenDepth === 0, skipping C# tuple return types like `public (int, string) Foo(`
  let angle = 0;
  let paren = 0;
  let candParenCol = -1;
  for (let i = 0; i < code.length; i++) {
    const ch = code[i]!;
    if (ch === "<" && paren === 0) angle++;
    else if (ch === ">" && paren === 0 && angle > 0) angle--;
    else if (ch === "(") {
      if (paren === 0 && angle === 0 && isCallableNameBeforeParen(code, i)) {
        candParenCol = i;
        break;
      }
      paren++;
    } else if (ch === ")") {
      paren = Math.max(0, paren - 1);
    }
  }

  if (candParenCol < 0) return null;

  // Strip optional trailing generic type parameter list (`Parse<T>` or `Get<T, U>`) backwards
  let headEnd = skipTrailingBalancedAngleBackward(code, candParenCol, 512);
  while (headEnd > 0 && isSpaceCode(code.charCodeAt(headEnd - 1))) headEnd--;
  if (headEnd <= 0) return null;

  // Extract C++ `operator...` or qualified/destructor identifier `[Ns::][~]Name` via linear backward scan
  let rawName = "";
  let nameStart = -1;

  const opBack = matchCppOperatorBackward(code, headEnd);
  if (opBack) {
    rawName = opBack.name;
    nameStart = opBack.nameStart;
  } else {
    let p = headEnd - 1;
    if (!isIdentPartCode(code.charCodeAt(p))) return null;
    while (p >= 0 && isIdentPartCode(code.charCodeAt(p))) p--;
    if (p >= 0 && code.charCodeAt(p) === 126 /* '~' */) p--;
    let segStart = p + 1;
    const firstLead = code.charCodeAt(segStart);
    if (!isIdentLeadCode(firstLead) && firstLead !== 126) return null;
    if (firstLead === 126 && (segStart + 1 >= headEnd || !isIdentLeadCode(code.charCodeAt(segStart + 1)))) {
      return null;
    }

    // Walk backwards across optional `Ns::` / `Class<T>::` qualifiers
    const qualSegments: string[] = [code.slice(segStart, headEnd)];
    while (segStart >= 2 && code[segStart - 1] === ":" && code[segStart - 2] === ":") {
      let qEnd = segStart - 2;
      qEnd = skipTrailingBalancedAngleBackward(code, qEnd, 512);
      let q = qEnd - 1;
      if (q < 0 || !isIdentPartCode(code.charCodeAt(q))) break;
      while (q >= 0 && isIdentPartCode(code.charCodeAt(q))) q--;
      const qStart = q + 1;
      if (!isIdentLeadCode(code.charCodeAt(qStart))) break;
      qualSegments.push(code.slice(qStart, qEnd));
      segStart = qStart;
    }
    qualSegments.reverse();
    rawName = qualSegments.join("::");
    nameStart = segStart;
  }

  const parts = rawName.split("::");
  const shortName = parts[parts.length - 1]!.replace(/^~/, "");
  if (CLIKE_EXCLUDED_NAMES.has(rawName) || CLIKE_EXCLUDED_NAMES.has(shortName)) {
    return null;
  }

  // Strip any inline `[[...]]` / `[Attr]` / `@Ann` and leading modifiers from prefix
  let rem = code.slice(0, nameStart).trim();
  while (rem) {
    const strippedAttr = stripLeadingCLikeAttributes(rem);
    if (strippedAttr.offset > 0) {
      rem = strippedAttr.rest.trimStart();
      continue;
    }
    const modMatch = /^([A-Za-z_]\w*)\b\s*(?:"C"\s*)?/.exec(rem);
    if (modMatch && modMatch[1] && CLIKE_MODIFIERS.has(modMatch[1])) {
      rem = rem.slice(modMatch[0].length).trimStart();
      continue;
    }
    break;
  }

  const isDestructor = rawName.startsWith("~") || rawName.includes("::~");
  const isQualifiedCtor =
    !isDestructor &&
    parts.length >= 2 &&
    parts[parts.length - 1] === parts[parts.length - 2];
  const isInClassCtor =
    !isDestructor &&
    inTypeScope &&
    currentTypeName !== null &&
    rawName === currentTypeName;

  if (rem.length === 0) {
    // Callable without return type: destructor (`~Foo` / `A::~A`) or constructor (`Foo` inside `Foo` or `Foo::Foo`)
    if (!isDestructor && !isQualifiedCtor && !isInClassCtor) {
      return null;
    }
  } else {
    if (/[=;{}]|&&|\|\|/.test(rem)) return null;
    if (!/[A-Za-z_)]/.test(rem)) return null;
    if (CLIKE_EXCLUDED_NAMES.has(rem)) return null;
  }

  return {
    name: rawName,
    openParenCol: candParenCol,
    isConstructor: rem.length === 0 && (isQualifiedCtor || isInClassCtor),
  };
}

const KW_FUNC_PREFIX_RE =
  /^\s*(?:(?:public|private|protected|internal|fileprivate|open|static|final|override|virtual|inline|noinline|crossinline|tailrec|operator|infix|external|actual|expect|abstract|async|suspend|mutating|nonmutating|nonisolated)\s+)*(?:fun|func)\s+/;

/**
 * Match Kotlin `fun` (including `fun <T> identity(...)` and extension `fun Type.name(...)`)
 * and Swift `func` (including `func swap<T>(...)`).
 */
function matchCLikeKwFuncHeader(code: string): { name: string; afterNameCol: number } | null {
  const m = KW_FUNC_PREFIX_RE.exec(code);
  if (!m) return null;
  let pos = m[0].length;
  const len = code.length;

  // Skip optional Kotlin leading generic type parameters: `fun <T : Any> identity(...)`
  if (pos < len && code[pos] === "<") {
    let angle = 0;
    const maxEnd = Math.min(len, pos + 512);
    let closed = false;
    for (let k = pos; k < maxEnd; k++) {
      if (code[k] === "<") angle++;
      else if (code[k] === ">") {
        angle--;
        if (angle === 0) {
          pos = k + 1;
          closed = true;
          break;
        }
      }
    }
    if (!closed) return null;
    while (pos < len && isSpaceCode(code.charCodeAt(pos))) pos++;
  }

  if (pos >= len || !isIdentLeadCode(code.charCodeAt(pos))) return null;
  const firstStart = pos;
  while (pos < len && isIdentPartCode(code.charCodeAt(pos))) pos++;
  let name = code.slice(firstStart, pos);

  // Handle Kotlin extension receiver `fun Receiver<T>.methodName(...)`
  let probe = pos;
  if (probe < len && code[probe] === "<") {
    let angle = 0;
    const maxEnd = Math.min(len, probe + 256);
    for (let k = probe; k < maxEnd; k++) {
      if (code[k] === "<") angle++;
      else if (code[k] === ">") {
        angle--;
        if (angle === 0) {
          probe = k + 1;
          break;
        }
      }
    }
  }
  if (probe < len && code[probe] === "?" && code[probe + 1] === ".") probe++;
  if (probe < len && code[probe] === ".") {
    const extStart = probe + 1;
    if (extStart < len && isIdentLeadCode(code.charCodeAt(extStart))) {
      let extEnd = extStart;
      while (extEnd < len && isIdentPartCode(code.charCodeAt(extEnd))) extEnd++;
      name = `${name}.${code.slice(extStart, extEnd)}`;
      pos = extEnd;
    }
  }

  return { name, afterNameCol: pos };
}

/**
 * Find the end of a Kotlin `fun` or Swift `func` declaration without overshooting
 * bodyless interface/protocol methods into subsequent types or declarations.
 */
function findCLikeKwFuncEnd(
  lines: string[],
  startIdx: number,
  afterNameColInScanCode: number,
  firstLineScan: CLikeLineScan,
  enclosingEndLine: number | null,
): { endLine: number; hasBrace: boolean } {
  const state = createCLikeScanState();
  let seenParen = false;
  let parenDepth = 0;
  let angleDepth = 0;
  let lastSigLine = startIdx + 1;
  let prevLineContinuesSig = false;
  const limit = Math.min(
    lines.length,
    enclosingEndLine ?? lines.length,
    startIdx + 20,
  );

  for (let i = startIdx; i < limit; i++) {
    const scan = i === startIdx ? firstLineScan : scanCLikeLine(lines[i]!, state);
    if (i > startIdx && scan.isPreprocessor) continue;
    const code = scan.code;
    const codeCols = scan.codeCols;
    const startCol = i === startIdx ? afterNameColInScanCode : 0;

    if (i > startIdx) {
      const trimmed = code.trim();
      if (!trimmed) continue;
      if (seenParen && parenDepth === 0) {
        if (trimmed.startsWith("}")) {
          return { endLine: lastSigLine, hasBrace: false };
        }
        const isSigContinuation =
          prevLineContinuesSig ||
          trimmed.startsWith("{") ||
          trimmed.startsWith("->") ||
          trimmed.startsWith(":") ||
          trimmed.startsWith("=") ||
          /^(?:where|throws|rethrows|async)\b/.test(trimmed);
        if (!isSigContinuation) {
          return { endLine: lastSigLine, hasBrace: false };
        }
      }
    }

    let lastNonWs = "";
    for (let c = startCol; c < code.length; c++) {
      const ch = code[c]!;
      const next = code[c + 1];

      if (!seenParen) {
        if (ch === "<") {
          angleDepth++;
          continue;
        }
        if (ch === ">" && angleDepth > 0) {
          angleDepth--;
          continue;
        }
        if (angleDepth === 0 && ch === "(") {
          seenParen = true;
          parenDepth = 1;
          lastSigLine = i + 1;
          lastNonWs = "(";
          continue;
        }
        if (angleDepth === 0 && ch === "{") {
          const blk = findCLikeBlockEnd(lines, startIdx, i, codeCols[c]!);
          return { endLine: blk.endLine, hasBrace: blk.hasBrace };
        }
        if (angleDepth === 0 && ch === "}") {
          return { endLine: lastSigLine, hasBrace: false };
        }
        if (angleDepth === 0 && ch === ";") {
          return { endLine: i + 1, hasBrace: false };
        }
        continue;
      }

      if (parenDepth > 0) {
        if (ch === "(") parenDepth++;
        else if (ch === ")") parenDepth--;
        lastSigLine = i + 1;
        if (!isSpaceCode(code.charCodeAt(c))) lastNonWs = ch;
        continue;
      }

      // seenParen && parenDepth === 0: scanning return type / where clause / body opener
      if (ch === "{") {
        const blk = findCLikeBlockEnd(lines, startIdx, i, codeCols[c]!);
        return { endLine: blk.endLine, hasBrace: blk.hasBrace };
      }
      if (ch === "}") {
        return { endLine: lastSigLine, hasBrace: false };
      }
      if (ch === ";") {
        return { endLine: i + 1, hasBrace: false };
      }
      // Kotlin single-expression function `fun add(a: Int, b: Int): Int = a + b`
      if (ch === "=" && next !== "=" && next !== ">" && (c === startCol || !/[!=<>]/.test(code[c - 1]!))) {
        return { endLine: i + 1, hasBrace: false };
      }
      if (!isSpaceCode(code.charCodeAt(c))) {
        lastSigLine = i + 1;
        lastNonWs = ch;
      }
    }

    const trimmedLine = code.slice(startCol).trimEnd();
    prevLineContinuesSig =
      lastNonWs === ":" ||
      lastNonWs === "," ||
      trimmedLine.endsWith("->") ||
      /\bwhere$/.test(trimmedLine);
  }

  return { endLine: lastSigLine, hasBrace: false };
}

export function extractCLikeSymbols(
  lines: string[],
  dialect: CLikeDialect = "c-cpp",
): SymbolEntry[] {
  const symbols: SymbolEntry[] = [];
  const state = createCLikeScanState();

  const namespaceRe =
    /^\s*(?:inline\s+)?namespace\s+([A-Za-z_][\w:.]*)\s*(\{|;|$)/;
  const typedefBlockRe =
    /^\s*typedef\s+(struct|enum|union)(?:\s+([A-Za-z_]\w*))?\s*\{/;
  const typeRe =
    /^\s*(?:(?:public|private|protected|internal|file|fileprivate|static|final|abstract|sealed|data|open|export|partial|readonly|unsafe|ref|actor)\s+)*(?:(record)\s+(?:class\s+|struct\s+)?([A-Za-z_]\w*)|(enum)\s+(?:class\s+|struct\s+)?([A-Za-z_]\w*)|(class|interface|struct|protocol)\s+([A-Za-z_]\w*))/;
  const bareForwardDeclRe = /^\s*(?:class|struct)\s+[A-Za-z_]\w*\s*;/;

  const activeContainers: Array<{
    kind: "namespace" | "type";
    name: string;
    endLine: number;
  }> = [];
  let bodyEndLine = -1;
  let pendingTemplateStartLine: number | null = null;
  let templateAngleDepth = 0;

  for (let i = 0; i < lines.length; i++) {
    const ln = i + 1;
    while (
      activeContainers.length > 0 &&
      ln > activeContainers[activeContainers.length - 1]!.endLine
    ) {
      activeContainers.pop();
    }

    const wasInSpecial =
      state.inBlockComment ||
      state.rawStringDelim !== null ||
      state.inVerbatimString ||
      state.inPreprocessorCont;
    const scan = scanCLikeLine(lines[i]!, state);

    if (wasInSpecial || scan.isPreprocessor) continue;
    const rawCode = scan.code;
    const trimmed = rawCode.trim();
    if (!trimmed) continue;

    // Multi-line `template <...>` parameter list continuation
    if (templateAngleDepth > 0) {
      for (let c = 0; c < rawCode.length; c++) {
        if (rawCode[c] === "<") templateAngleDepth++;
        else if (rawCode[c] === ">") {
          templateAngleDepth--;
          if (templateAngleDepth === 0) {
            const after = rawCode.slice(c + 1).trim();
            if (!after) break;
          }
        }
      }
      if (templateAngleDepth > 0 || trimmed.endsWith(">")) continue;
    }

    if (ln <= bodyEndLine) continue;
    if (
      activeContainers.length > 0 &&
      ln === activeContainers[activeContainers.length - 1]!.endLine &&
      trimmed.startsWith("}")
    ) {
      continue;
    }

    // Strip any combination of inline leading attributes (`[[...]]`, `[Attr]`, `@Ann`)
    // and inline `template <...>` prefixes while tracking exact offset into `scan.code`.
    let code = rawCode;
    let codeOffset = 0;
    let consumedPrefixOnly = false;
    for (let pass = 0; pass < 4; pass++) {
      const attr = stripLeadingCLikeAttributes(code);
      if (attr.offset > 0) {
        code = attr.rest;
        codeOffset += attr.offset;
        if (!code.trim()) {
          consumedPrefixOnly = true;
          break;
        }
      }
      if (/^\s*template\s*</.test(code)) {
        const tpl = stripInlineTemplatePrefix(code);
        if (pendingTemplateStartLine === null) {
          pendingTemplateStartLine = ln;
        }
        if (!tpl.rest.trim()) {
          if (tpl.rest === "" && !code.includes(">")) {
            let d = 0;
            for (const ch of code) {
              if (ch === "<") d++;
              else if (ch === ">") d = Math.max(0, d - 1);
            }
            templateAngleDepth = d;
          }
          consumedPrefixOnly = true;
          break;
        }
        code = tpl.rest;
        codeOffset += tpl.offset;
        continue;
      }
      break;
    }
    if (consumedPrefixOnly || !code.trim()) continue;

    const symStartLine = pendingTemplateStartLine ?? ln;
    const curDepth = Math.min(2, activeContainers.length);
    const inTypeScope = activeContainers.some((c) => c.kind === "type");
    const currentTypeName =
      [...activeContainers].reverse().find((c) => c.kind === "type")?.name ?? null;
    const enclosingEndLine =
      activeContainers.length > 0
        ? activeContainers[activeContainers.length - 1]!.endLine
        : null;

    // 1. C++ / C# namespace (brace-scoped or C# file-scoped `;`)
    const nm = namespaceRe.exec(code);
    if (nm && nm[1]) {
      pendingTemplateStartLine = null;
      const normalizedNs = nm[1];
      if (nm[2] === ";") {
        symbols.push({
          kind: "namespace",
          name: normalizedNs,
          startLine: symStartLine,
          endLine: ln,
          depth: curDepth,
        });
      } else {
        const blk = findCLikeBlockEnd(lines, i);
        symbols.push({
          kind: "namespace",
          name: normalizedNs,
          startLine: symStartLine,
          endLine: blk.endLine,
          depth: curDepth,
        });
        if (blk.hasBrace && blk.endLine > ln) {
          activeContainers.push({
            kind: "namespace",
            name: normalizedNs,
            endLine: blk.endLine,
          });
        }
      }
      continue;
    }

    // 2. C `typedef struct/enum/union { ... } Alias;`
    const tdm = typedefBlockRe.exec(code);
    if (tdm && tdm[1]) {
      pendingTemplateStartLine = null;
      const blk = findCLikeBlockEnd(lines, i);
      const aliasMatch = /\}\s*([A-Za-z_]\w*)\s*;/.exec(blk.closeLineCode);
      const tdName = aliasMatch?.[1] || tdm[2];
      if (tdName) {
        symbols.push({
          kind: tdm[1],
          name: tdName,
          startLine: symStartLine,
          endLine: blk.endLine,
          depth: curDepth,
        });
      }
      continue;
    }

    // 3. Skip bare C/C++ forward declarations (`class Foo;`, `struct Bar;`)
    if (bareForwardDeclRe.test(code)) {
      pendingTemplateStartLine = null;
      continue;
    }

    // 4. `class` / `struct` / `enum` / `interface` / `record` / `protocol`
    const tm = typeRe.exec(code);
    const typeKind = tm?.[1] || tm?.[3] || tm?.[5];
    const typeName = tm?.[2] || tm?.[4] || tm?.[6];
    if (typeKind && typeName) {
      pendingTemplateStartLine = null;
      const blk = findCLikeBlockEnd(lines, i);
      symbols.push({
        kind: typeKind,
        name: typeName,
        startLine: symStartLine,
        endLine: blk.endLine,
        depth: curDepth,
      });
      if (blk.hasBrace && blk.endLine > ln && typeKind !== "enum") {
        activeContainers.push({
          kind: "type",
          name: typeName,
          endLine: blk.endLine,
        });
      }
      continue;
    }

    // 5. Kotlin `fun` / Swift `func`
    const kwFunc = matchCLikeKwFuncHeader(code);
    if (kwFunc) {
      pendingTemplateStartLine = null;
      const blk = findCLikeKwFuncEnd(
        lines,
        i,
        codeOffset + kwFunc.afterNameCol,
        scan,
        enclosingEndLine,
      );
      symbols.push({
        kind: inTypeScope ? "method" : "function",
        name: kwFunc.name,
        startLine: symStartLine,
        endLine: blk.endLine,
        depth: curDepth,
      });
      if (blk.hasBrace && blk.endLine > ln) {
        bodyEndLine = blk.endLine;
      }
      continue;
    }

    // 6. C / C++ / C# / Java function, method, constructor, destructor definitions
    const cm = matchCLikeCallableHeader(code, inTypeScope, currentTypeName);
    if (cm) {
      const allowCxxInitList = dialect === "c-cpp" && cm.isConstructor;
      const endLine = findCLikeCallableBodyEnd(
        lines,
        i,
        codeOffset + cm.openParenCol,
        scan,
        allowCxxInitList,
      );
      if (endLine !== null) {
        pendingTemplateStartLine = null;
        const isMethod = inTypeScope || cm.name.includes("::");
        symbols.push({
          kind: isMethod ? "method" : "function",
          name: cm.name,
          startLine: symStartLine,
          endLine,
          depth: curDepth,
        });
        bodyEndLine = Math.max(bodyEndLine, endLine);
        continue;
      }
    }

    pendingTemplateStartLine = null;
  }

  return symbols;
}

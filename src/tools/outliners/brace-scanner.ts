import type { BraceLang, ScanState } from "./types.js";

/**
 * Per-line memoization for `findClosingRegexSlashOnLine` so adversarial lines
 * with repeated unclosed character classes (e.g. `"return /[".repeat(6600)`)
 * stay strictly O(N) instead of re-scanning to EOL on every `/`.
 */
export interface LineRegexCache {
  // Flat sorted [start0, end0, start1, end1, ...] intervals of `[...]` classes
  // visited during a prior failed scan on this line.
  failedClasses: number[];
  cursor: number;
  noCloseOutFrom: number;
}

export function createLineRegexCache(lineEnd: number): LineRegexCache {
  return {
    failedClasses: [],
    cursor: 0,
    noCloseOutFrom: lineEnd,
  };
}

function isWsCode(c: number): boolean {
  return c === 32 || c === 9 || c === 13 || c === 10 || c === 12 || c === 11 || c === 0xa0;
}

function isIdentCode(c: number): boolean {
  return (
    (c >= 65 && c <= 90) || // A-Z
    (c >= 97 && c <= 122) || // a-z
    (c >= 48 && c <= 57) || // 0-9
    c === 95 || // _
    c === 36 // $
  );
}

export function isRegexStartContext(
  line: string,
  slashIdx: number,
  lineStart = 0,
): boolean {
  let j = slashIdx - 1;
  while (j >= lineStart && isWsCode(line.charCodeAt(j))) j--;
  if (j < lineStart) return true;
  const prev = line[j]!;
  if (prev === "!") {
    // TypeScript postfix non-null assertion (`arr[0]! / 2`, `fn()! / n`, `x! / y`) is a value, not unary `!`
    let b = j - 1;
    while (b >= lineStart && isWsCode(line.charCodeAt(b))) b--;
    if (b >= lineStart) {
      const bc = line.charCodeAt(b);
      if (isIdentCode(bc) || bc === 41 || bc === 93 || bc === 39 || bc === 96 || bc === 34) {
        return false;
      }
    }
    return true;
  }
  if ((prev === "+" || prev === "-") && j > lineStart && line[j - 1] === prev) {
    // Postfix `i++ / 2` or `i-- / 2` ends an expression
    let b = j - 2;
    while (b >= lineStart && isWsCode(line.charCodeAt(b))) b--;
    if (b >= lineStart) {
      const bc = line.charCodeAt(b);
      if (isIdentCode(bc) || bc === 41 || bc === 93) return false;
    }
  }
  if ("=(,:![&|?{};~+-*%^<>".includes(prev)) return true;
  // Check preceding keyword (return, case, throw, in, of, typeof, void, delete, new)
  let k = j;
  while (k >= lineStart && isIdentCode(line.charCodeAt(k))) k--;
  const wordLen = j - k;
  if (wordLen < 2 || wordLen > 6) return false;
  const word = line.slice(k + 1, j + 1);
  return (
    word === "return" ||
    word === "case" ||
    word === "throw" ||
    word === "in" ||
    word === "of" ||
    word === "typeof" ||
    word === "void" ||
    word === "delete" ||
    word === "new"
  );
}

/**
 * Find the closing `/` of a JS/TS regex literal starting at `openSlashIdx`
 * before `lineEnd`, returning its index or `-1`.
 * When `cache` is passed across monotonic left-to-right queries on the same line,
 * total work across the entire line is guaranteed O(lineLength).
 */
export function findClosingRegexSlashOnLine(
  text: string,
  openSlashIdx: number,
  lineEnd: number,
  cache?: LineRegexCache,
): number {
  if (cache && openSlashIdx + 1 >= cache.noCloseOutFrom) {
    return -1;
  }

  let enclosingFailEnd = -1;
  if (cache && cache.failedClasses.length > 0) {
    while (
      cache.cursor < cache.failedClasses.length &&
      cache.failedClasses[cache.cursor + 1]! <= openSlashIdx
    ) {
      cache.cursor += 2;
    }
    if (
      cache.cursor < cache.failedClasses.length &&
      openSlashIdx >= cache.failedClasses[cache.cursor]! &&
      openSlashIdx < cache.failedClasses[cache.cursor + 1]!
    ) {
      enclosingFailEnd = cache.failedClasses[cache.cursor + 1]!;
    }
  }

  let escaped = false;
  let inClass = false;
  let classStart = -1;
  let localClasses: number[] | null = null;

  for (let i = openSlashIdx + 1; i < lineEnd; i++) {
    if (enclosingFailEnd >= 0 && !inClass && i >= enclosingFailEnd) {
      return -1;
    }
    const ch = text[i]!;
    if (escaped) {
      escaped = false;
      continue;
    }
    if (ch === "\\") {
      escaped = true;
      continue;
    }
    if (inClass) {
      if (ch === "]") {
        inClass = false;
        if (cache && enclosingFailEnd < 0) {
          if (!localClasses) localClasses = [];
          localClasses.push(classStart, i);
        }
      }
      continue;
    }
    if (ch === "[") {
      if (enclosingFailEnd >= 0) {
        return -1;
      }
      inClass = true;
      classStart = i;
      continue;
    }
    if (ch === "/") {
      return i;
    }
  }

  if (cache && enclosingFailEnd < 0) {
    if (inClass) {
      if (!localClasses) localClasses = [];
      localClasses.push(classStart, lineEnd);
    }
    if (localClasses && localClasses.length > 0) {
      for (let k = 0; k < localClasses.length; k++) {
        cache.failedClasses.push(localClasses[k]!);
      }
    } else if (openSlashIdx + 1 < cache.noCloseOutFrom) {
      cache.noCloseOutFrom = openSlashIdx + 1;
    }
  }

  return -1;
}

export function hasClosingRegexSlashOnLine(
  line: string,
  openSlashIdx: number,
  cache?: LineRegexCache,
): boolean {
  return findClosingRegexSlashOnLine(line, openSlashIdx, line.length, cache) >= 0;
}

export function isJsxSelfClosingSlash(
  line: string,
  slashIdx: number,
  lineStart = 0,
): boolean {
  if (line[slashIdx + 1] !== ">") return false;
  let j = slashIdx - 1;
  while (j >= lineStart && /\s/.test(line[j]!)) j--;
  // JSX self-closing `/>` only reaches regex-start context after `}` (e.g. `<Icon s={1} />`)
  // or on a continuation line (`  />`); regex literals like `/>/g` or `/>}/` follow `(`, `=`, `return`, etc.
  if (j >= lineStart && line[j] !== "}") return false;
  return line[slashIdx + 2] !== "/";
}

export function scanBracesOnLine(
  line: string,
  state: ScanState,
  lang: BraceLang,
  ignoreBracesInParensBeforeOpen = false,
  alreadySeenOpen = false,
): {
  open: number;
  close: number;
  openParen: number;
  closeParen: number;
  openBracket: number;
  closeBracket: number;
  endsWithSemi: boolean;
  lastCodeChar: string;
  lastTopOpenIdx: number;
} {
  let open = 0;
  let close = 0;
  let openParen = 0;
  let closeParen = 0;
  let openBracket = 0;
  let closeBracket = 0;
  let parenDepth = state.parenDepth ?? 0;
  let seenOpen = alreadySeenOpen;
  let inSingle = false;
  let inDouble = false;
  let escape = false;
  let lastCodeChar = "";
  let lastTopOpenIdx = -1;
  let regexCache: LineRegexCache | undefined;

  for (let i = 0; i < line.length; i++) {
    const ch = line[i]!;
    const next = line[i + 1];

    if (state.inBlockComment) {
      if (ch === "*" && next === "/") {
        state.inBlockComment = false;
        i++;
      }
      continue;
    }

    if (lang === "rust" && (state.rustRawHashes ?? -1) >= 0) {
      if (ch === '"') {
        const needed = state.rustRawHashes!;
        let matchedHashes = true;
        for (let h = 0; h < needed; h++) {
          if (line[i + 1 + h] !== "#") {
            matchedHashes = false;
            break;
          }
        }
        if (matchedHashes) {
          state.rustRawHashes = -1;
          i += needed;
          lastCodeChar = '"';
        }
      }
      continue;
    }

    if (escape) {
      escape = false;
      continue;
    }

    if (state.inBacktick) {
      if (ch === "\\" && lang !== "go") {
        escape = true;
      } else if (ch === "`") {
        state.inBacktick = false;
        lastCodeChar = "`";
      } else if (lang === "js" && ch === "$" && next === "{") {
        state.inBacktick = false;
        state.templateExprStack.push(0);
        i++;
      }
      continue;
    }

    if (inSingle) {
      if (ch === "\\") escape = true;
      else if (ch === "'") {
        inSingle = false;
        lastCodeChar = "'";
      }
      continue;
    }

    if (inDouble) {
      if (ch === "\\") escape = true;
      else if (ch === '"') {
        inDouble = false;
        lastCodeChar = '"';
      }
      continue;
    }

    // Comments
    if (
      lang === "shell" &&
      ch === "#" &&
      (i === 0 || /[\s;&|()]/.test(line[i - 1]!))
    ) {
      break;
    }
    if ((lang === "js" || lang === "c" || lang === "go" || lang === "rust") && ch === "/" && next === "/") break;
    // SCSS/Less `//` line comments only start at line start, after whitespace, or after `;`/`{`/`}`
    // so CSS `url(//cdn.example.com/a.png)` and `url(https://...)` are never truncated.
    if (lang === "css" && ch === "/" && next === "/" && (i === 0 || /[\s;{}]/.test(line[i - 1]!))) break;
    if ((lang === "js" || lang === "c" || lang === "go" || lang === "rust" || lang === "css") && ch === "/" && next === "*") {
      state.inBlockComment = true;
      i++;
      continue;
    }

    // Regex literal (JS/TS only); never treat JSX closing `</Tag>`, self-closing `/>`, or single-slash division as regex
    if (
      lang === "js" &&
      ch === "/" &&
      next !== "/" &&
      next !== "*" &&
      line[i - 1] !== "<" &&
      !isJsxSelfClosingSlash(line, i) &&
      isRegexStartContext(line, i)
    ) {
      if (!regexCache) regexCache = createLineRegexCache(line.length);
      const closeSlash = findClosingRegexSlashOnLine(line, i, line.length, regexCache);
      if (closeSlash >= 0) {
        i = closeSlash;
        lastCodeChar = "/";
        continue;
      }
    }

    // Rust raw strings: r"...", r#"..."#, br#"..."#, cr#"..."#
    if (
      lang === "rust" &&
      (ch === "r" || ((ch === "b" || ch === "c") && next === "r")) &&
      (i === 0 || !/[\w']/.test(line[i - 1]!))
    ) {
      const rIdx = ch === "r" ? i : i + 1;
      let hashEnd = rIdx + 1;
      while (hashEnd < line.length && line[hashEnd] === "#") hashEnd++;
      if (line[hashEnd] === '"') {
        state.rustRawHashes = hashEnd - (rIdx + 1);
        i = hashEnd;
        continue;
      }
    }

    if (ch === "'" && lang !== "json") {
      // In Rust, `'a` / `'static` are lifetimes, not character literals; only treat `'c'` or `'\...'` as char literals
      if (lang === "rust") {
        if (next === "\\" || line[i + 2] === "'") {
          inSingle = true;
        }
        continue;
      }
      inSingle = true;
      continue;
    }
    if (ch === '"') {
      inDouble = true;
      continue;
    }
    if (ch === "`" && (lang === "js" || lang === "c" || lang === "go")) {
      state.inBacktick = true;
      continue;
    }

    if (ch === "{") {
      if (state.templateExprStack.length > 0) {
        state.templateExprStack[state.templateExprStack.length - 1]! += 1;
      } else if (!(ignoreBracesInParensBeforeOpen && !seenOpen && parenDepth > 0)) {
        if (open === close && parenDepth === 0) lastTopOpenIdx = i;
        open++;
        seenOpen = true;
      }
      lastCodeChar = "{";
    } else if (ch === "}") {
      if (state.templateExprStack.length > 0) {
        const top = state.templateExprStack[state.templateExprStack.length - 1]!;
        if (top === 0) {
          state.templateExprStack.pop();
          state.inBacktick = true;
        } else {
          state.templateExprStack[state.templateExprStack.length - 1] = top - 1;
        }
      } else if (!(ignoreBracesInParensBeforeOpen && !seenOpen && parenDepth > 0)) {
        close++;
      }
      lastCodeChar = "}";
    } else if (ch === "(") {
      openParen++;
      parenDepth++;
      lastCodeChar = "(";
    } else if (ch === ")") {
      closeParen++;
      parenDepth = Math.max(0, parenDepth - 1);
      lastCodeChar = ")";
    } else if (ch === "[") {
      openBracket++;
      lastCodeChar = "[";
    } else if (ch === "]") {
      closeBracket++;
      lastCodeChar = "]";
    } else if (!/\s/.test(ch)) {
      lastCodeChar = ch;
    }
  }

  state.parenDepth = parenDepth;

  return {
    open,
    close,
    openParen,
    closeParen,
    openBracket,
    closeBracket,
    endsWithSemi: lastCodeChar === ";",
    lastCodeChar,
    lastTopOpenIdx,
  };
}

export function findBraceBlockEnd(
  lines: string[],
  startIdx: number,
  lang: BraceLang = "c",
): number {
  let depth = 0;
  let seenOpen = false;
  const state: ScanState = {
    inBlockComment: false,
    templateExprStack: [],
    inBacktick: false,
    parenDepth: 0,
  };
  const maxScan = Math.min(lines.length, startIdx + 2000);

  for (let i = startIdx; i < maxScan; i++) {
    const { open, close, endsWithSemi, lastCodeChar } = scanBracesOnLine(
      lines[i]!,
      state,
      lang,
      lang === "js" || lang === "go",
      seenOpen,
    );
    if (open > 0) seenOpen = true;
    depth += open - close;
    if (seenOpen && depth <= 0) {
      // Inline generic return type like `): Promise<{ ok: boolean }>\n{` closes with `>` before body `{`
      if (lang === "js" && lastCodeChar === ">" && i <= startIdx + 12) {
        seenOpen = false;
        depth = 0;
        continue;
      }
      return i + 1;
    }
    if (!seenOpen && (state.parenDepth ?? 0) <= 0 && endsWithSemi) {
      return i + 1;
    }
    // Multiline signature without opening brace after 40 lines
    if (!seenOpen && i > startIdx + 40) {
      return startIdx + 1;
    }
  }
  return seenOpen ? Math.min(lines.length, maxScan) : startIdx + 1;
}

import { sliceSafeChars } from "../../utils/output-filter.js";
import {
  createLineRegexCache,
  findBraceBlockEnd,
  findClosingRegexSlashOnLine,
  isJsxSelfClosingSlash,
  isRegexStartContext,
  scanBracesOnLine,
  type LineRegexCache,
} from "./brace-scanner.js";
import { extractTsJsSymbols } from "./ts-js.js";
import type { ScanState, SymbolEntry } from "./types.js";

export function extractCssSymbols(lines: string[], compactOnly = false): SymbolEntry[] {
  const symbols: SymbolEntry[] = [];
  const state: ScanState = {
    inBlockComment: false,
    templateExprStack: [],
    inBacktick: false,
  };
  let braceDepth = 0;

  const atRuleRe = /^@(layer|media|keyframes|supports|container|font-face|theme)\b([^{;]*)/i;
  const tokenBlockRe =
    /^(:root\b|html(?:\[[^\]]+\]|\.[A-Za-z_-][\w-]*)?(?=\s|[,{])|\[data-theme[^\]]*\]|body\b)[^{;]*\{/;
  const sectionCommentRe = /^\/\*\s*[=\-*#]*\s*([^*/=][^*/]{1,70}?)\s*[=\-*#]*\s*\*\/$/;

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!;
    const trimmed = line.trim();
    const wasInComment = state.inBlockComment;

    if (!wasInComment && braceDepth === 0 && trimmed) {
      const cm = sectionCommentRe.exec(trimmed);
      if (cm && cm[1] && /[A-Za-z0-9\u4e00-\u9fff]/.test(cm[1])) {
        symbols.push({
          kind: "section",
          name: cm[1].trim().slice(0, 64),
          startLine: i + 1,
          endLine: i + 1,
          depth: 0,
        });
      } else {
        const am = atRuleRe.exec(trimmed);
        if (am && am[1]) {
          const endLine = trimmed.includes("{")
            ? findBraceBlockEnd(lines, i, "css")
            : i + 1;
          const rest = (am[2] ?? "").trim().replace(/\s+/g, " ").slice(0, 56);
          symbols.push({
            kind: `@${am[1].toLowerCase()}`,
            name: rest || `@${am[1].toLowerCase()}`,
            startLine: i + 1,
            endLine,
            depth: 0,
          });
        } else {
          const tm = tokenBlockRe.exec(trimmed);
          if (tm && tm[1]) {
            const endLine = findBraceBlockEnd(lines, i, "css");
            const header = trimmed.slice(0, trimmed.indexOf("{")).trim().replace(/\s+/g, " ").slice(0, 60);
            symbols.push({
              kind: "tokens",
              name: header || tm[1],
              startLine: i + 1,
              endLine,
              depth: 0,
            });
          }
        }
      }
    }

    const { open, close } = scanBracesOnLine(line, state, "css");
    braceDepth = Math.max(0, braceDepth + open - close);
  }

  // If few structural blocks were found in a standalone CSS/SCSS file, sample top-level rule groups
  if (!compactOnly && symbols.length < 10) {
    const fallbackState: ScanState = {
      inBlockComment: false,
      templateExprStack: [],
      inBacktick: false,
    };
    let d = 0;
    let lastAddedLine = -999;
    const seen = new Set(symbols.map((s) => s.startLine));
    for (let i = 0; i < lines.length && symbols.length < 40; i++) {
      const line = lines[i]!;
      const trimmed = line.trim();
      const wasInComment = fallbackState.inBlockComment;
      if (
        !wasInComment &&
        d === 0 &&
        !seen.has(i + 1) &&
        i - lastAddedLine >= 10 &&
        /^[.#\[a-zA-Z*:]/.test(trimmed) &&
        trimmed.includes("{") &&
        !trimmed.startsWith("@")
      ) {
        const sel = trimmed.slice(0, trimmed.indexOf("{")).trim().replace(/\s+/g, " ").slice(0, 60);
        if (sel) {
          const endLine = findBraceBlockEnd(lines, i, "css");
          symbols.push({
            kind: "rule",
            name: sel,
            startLine: i + 1,
            endLine,
            depth: 0,
          });
          lastAddedLine = i;
        }
      }
      const { open, close } = scanBracesOnLine(line, fallbackState, "css");
      d = Math.max(0, d + open - close);
    }
    symbols.sort((a, b) => a.startLine - b.startLine);
  }

  return symbols;
}

const HTML_VOID_ELEMENTS = new Set(
  "area base br col embed hr img input link meta param source track wbr".split(" "),
);
const HTML_RAW_SKIP_TAGS = new Set("textarea title xmp noembed noframes".split(" "));
const HTML_SEMANTIC_TAGS = new Set(
  "head body header nav main aside section article footer form dialog template".split(" "),
);
const HTML_CONTAINER_TAGS = new Set("div ul ol table fieldset details".split(" "));

const COMPONENT_LANDMARK_RE =
  /^(?:[A-Z][A-Za-z0-9]*\.)?(?:[A-Z][A-Za-z0-9]*)?(?:Modal|Drawer|Dialog|Panel|Tabs?|View|Page|Form)$/;

const MAX_HTML_DEPTH = 2;
const MAX_TAG_HEADER_SCAN = 8192;

function leadingWhitespaceCols(line: string, tabWidth = 4): number {
  let cols = 0;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i]!;
    if (ch === " ") cols += 1;
    else if (ch === "\t") cols += tabWidth;
    else break;
  }
  return cols;
}

function stripLeadingCols(line: string, colsToStrip: number, tabWidth = 4): string {
  if (colsToStrip <= 0) return line;
  let cols = 0;
  let idx = 0;
  while (idx < line.length && cols < colsToStrip) {
    const ch = line[idx]!;
    if (ch === " ") {
      cols += 1;
      idx++;
    } else if (ch === "\t") {
      cols += tabWidth;
      idx++;
    } else {
      break;
    }
  }
  if (cols > colsToStrip) {
    return " ".repeat(cols - colsToStrip) + line.slice(idx);
  }
  return line.slice(idx);
}

/**
 * Dedents an inline `<script>` / `<style>` body by visual column width so mixed
 * tabs/spaces, opening-line code (`skipFirstLineForIndent`), and column-0
 * multiline template-literal lines never wipe out top-level symbols.
 */
function dedentBlockLines(
  lines: string[],
  skipFirstLineForIndent = false,
): string[] {
  const startIdx = skipFirstLineForIndent ? 1 : 0;
  let firstNonEmptyIndent = -1;
  let minPosCols = Infinity;

  for (let i = startIdx; i < lines.length; i++) {
    const line = lines[i]!;
    if (!line.trim()) continue;
    const cols = leadingWhitespaceCols(line);
    if (firstNonEmptyIndent === -1) firstNonEmptyIndent = cols;
    if (cols > 0 && cols < minPosCols) minPosCols = cols;
  }

  if (firstNonEmptyIndent <= 0 || !Number.isFinite(minPosCols) || minPosCols <= 0) {
    return lines;
  }

  return lines.map((line, idx) => {
    if (idx < startIdx || !line.trim()) return line;
    return stripLeadingCols(line, minPosCols);
  });
}

function findMatchingBrace(
  text: string,
  start: number,
  maxLookahead = 2000,
): number {
  const limit = Math.min(text.length, start + maxLookahead);
  let depth = 0;
  let quote: string | null = null;
  let escape = false;
  for (let i = start; i < limit; i++) {
    const ch = text[i]!;
    if (escape) {
      escape = false;
      continue;
    }
    if (quote) {
      if (ch === "\\") {
        escape = true;
      } else if (ch === quote) {
        quote = null;
      }
      continue;
    }
    if (ch === '"' || ch === "'" || ch === "`") {
      quote = ch;
    } else if (ch === "{") {
      depth++;
    } else if (ch === "}") {
      depth--;
      if (depth === 0) return i;
    }
  }
  return -1;
}

function findClosingMustache(
  text: string,
  start: number,
  maxLookahead = 2000,
): number {
  const limit = Math.min(text.length, start + maxLookahead);
  let quote: string | null = null;
  let escape = false;
  for (let i = start + 2; i + 1 < limit; i++) {
    const ch = text[i]!;
    if (escape) {
      escape = false;
      continue;
    }
    if (quote) {
      if (ch === "\\") {
        escape = true;
      } else if (ch === quote) {
        quote = null;
      }
      continue;
    }
    if (ch === '"' || ch === "'" || ch === "`") {
      quote = ch;
    } else if (ch === "}" && text[i + 1] === "}") {
      return i;
    }
  }
  return -1;
}

function parseHtmlAttrs(attrText: string): {
  attrs: Map<string, string>;
  vueSlot?: string;
} {
  const attrs = new Map<string, string>();
  let vueSlot: string | undefined;
  let i = 0;
  const len = attrText.length;

  while (i < len) {
    while (i < len && /[\s/]/.test(attrText[i]!)) i++;
    if (i >= len) break;

    const nameStart = i;
    while (i < len && !/[\s=/>"'`]/.test(attrText[i]!)) i++;
    const rawName = attrText.slice(nameStart, i);
    if (!rawName) {
      i++;
      continue;
    }

    const lowerName = rawName.toLowerCase();
    if (!vueSlot && rawName.startsWith("#") && rawName.length > 1) {
      vueSlot = rawName.slice(1);
    } else if (!vueSlot && lowerName.startsWith("v-slot:") && rawName.length > 7) {
      vueSlot = rawName.slice(7);
    }

    while (i < len && /\s/.test(attrText[i]!)) i++;
    let value = "";
    if (i < len && attrText[i] === "=") {
      i++;
      while (i < len && /\s/.test(attrText[i]!)) i++;
      if (i < len) {
        const ch = attrText[i]!;
        if (ch === '"' || ch === "'") {
          const quote = ch;
          i++;
          const valStart = i;
          while (i < len && attrText[i] !== quote) i++;
          value = attrText.slice(valStart, i);
          if (i < len) i++;
        } else if (ch === "{") {
          const endBrace = findMatchingBrace(attrText, i);
          if (endBrace >= 0) {
            value = attrText.slice(i, endBrace + 1);
            i = endBrace + 1;
          } else {
            const valStart = i;
            while (i < len && !/[\s/>]/.test(attrText[i]!)) i++;
            value = attrText.slice(valStart, i);
          }
        } else {
          const valStart = i;
          while (i < len && !/[\s/>]/.test(attrText[i]!)) i++;
          value = attrText.slice(valStart, i);
        }
      }
    }

    if (!attrs.has(lowerName)) {
      attrs.set(lowerName, value);
    }
  }

  return { attrs, vueSlot };
}

function normalizeInlineAttr(value: string | undefined, maxChars: number): string {
  if (!value) return "";
  const compact = value.replace(/\s+/g, " ").trim();
  return compact ? sliceSafeChars(compact, maxChars) : "";
}

function formatHtmlTagLabel(
  displayTag: string,
  lowerTag: string,
  rawAttrs: string,
  parsed: { attrs: Map<string, string>; vueSlot?: string },
): string {
  if (lowerTag === "script" || lowerTag === "style") {
    const compact = normalizeInlineAttr(rawAttrs, 40);
    return compact ? `<${lowerTag} ${compact}>` : `<${lowerTag}>`;
  }

  const idVal = normalizeInlineAttr(parsed.attrs.get("id"), 36);
  if (idVal) {
    return `<${displayTag} #${idVal}>`;
  }
  const testIdVal = normalizeInlineAttr(parsed.attrs.get("data-testid"), 36);
  if (testIdVal) {
    return `<${displayTag} data-testid="${testIdVal}">`;
  }
  const roleVal = normalizeInlineAttr(parsed.attrs.get("role"), 36);
  if (roleVal) {
    return `<${displayTag} role="${roleVal}">`;
  }
  const slotVal = normalizeInlineAttr(parsed.vueSlot, 36);
  if (lowerTag === "template" && slotVal) {
    return `<template #${slotVal}>`;
  }
  return `<${displayTag}>`;
}

function isJsScriptType(typeAttr: string | undefined): boolean {
  if (typeAttr === undefined) return true;
  const mime = typeAttr.trim().toLowerCase().split(";")[0]?.trim() ?? "";
  return (
    !mime ||
    mime === "module" ||
    mime === "text/javascript" ||
    mime === "application/javascript" ||
    mime === "text/ecmascript" ||
    mime === "application/ecmascript" ||
    mime === "text/typescript" ||
    mime === "ts" ||
    mime === "tsx" ||
    mime === "jsx"
  );
}

function isCommentDecorChar(ch: string): boolean {
  return (
    ch === "=" ||
    ch === "-" ||
    ch === "*" ||
    ch === "#" ||
    ch === "~" ||
    ch === ":" ||
    ch === " " ||
    ch === "\t" ||
    ch === "\r" ||
    ch === "\n"
  );
}

function extractCommentLandmark(inner: string): string | null {
  let start = 0;
  let end = inner.length;
  while (start < end && isCommentDecorChar(inner[start]!)) start++;
  while (end > start && isCommentDecorChar(inner[end - 1]!)) end--;
  const cleaned = inner.slice(start, end);
  if (cleaned.length < 2 || cleaned.length > 60) return null;
  if (/[<>]/.test(cleaned)) return null;
  if (/^(?:eslint|prettier|istanbul|c8|v8|@ts-)/i.test(cleaned)) return null;
  if (!/[A-Za-z0-9\u4e00-\u9fff]/.test(cleaned)) return null;
  return cleaned;
}

type TemplateMode = "html" | "vue" | "svelte" | "astro";

function findRawBlockCloseTag(
  text: string,
  contentStart: number,
  lowerTag: "script" | "style",
  allowLineComments: boolean,
): { index: number; closeEndPos: number } | null {
  const quickRe = new RegExp(`</${lowerTag}\\s*>`, "gi");
  quickRe.lastIndex = contentStart;
  if (!quickRe.exec(text)) {
    return null;
  }

  const len = text.length;
  let pos = contentStart;
  let lineStart = contentStart;
  while (lineStart > 0 && text[lineStart - 1] !== "\n") lineStart--;
  let lineEnd = -1;
  let regexCache: LineRegexCache | undefined;

  let inBlockComment = false;
  let quote: '"' | "'" | null = null;
  let inTemplate = false;
  const templateBraceStack: number[] = [];

  while (pos < len) {
    const ch = text[pos]!;
    const next = text[pos + 1];

    if (ch === "\n") {
      lineStart = pos + 1;
      lineEnd = -1;
      regexCache = undefined;
      if (quote !== null) quote = null;
      pos++;
      continue;
    }

    if (inBlockComment) {
      if (ch === "*" && next === "/") {
        inBlockComment = false;
        pos += 2;
      } else {
        pos++;
      }
      continue;
    }

    if (quote !== null) {
      if (ch === "\\") {
        pos += 2;
        continue;
      }
      if (ch === quote) quote = null;
      pos++;
      continue;
    }

    if (inTemplate) {
      if (ch === "\\") {
        pos += 2;
        continue;
      }
      if (ch === "`") {
        inTemplate = false;
        pos++;
        continue;
      }
      if (ch === "$" && next === "{") {
        inTemplate = false;
        templateBraceStack.push(0);
        pos += 2;
        continue;
      }
      pos++;
      continue;
    }

    if (ch === "<" && next === "/" && templateBraceStack.length === 0) {
      const tagEnd = pos + 2 + lowerTag.length;
      if (
        tagEnd < len &&
        text.slice(pos + 2, tagEnd).toLowerCase() === lowerTag
      ) {
        let k = tagEnd;
        while (k < len && /\s/.test(text[k]!)) k++;
        if (text[k] === ">") {
          return { index: pos, closeEndPos: k + 1 };
        }
      }
    }

    if (ch === "/" && next === "*") {
      inBlockComment = true;
      pos += 2;
      continue;
    }

    // CSS (<style>) does not have // line comments (e.g. url(//cdn.example.com/a.png));
    // only <script> and SCSS/Less/Sass/Stylus <style lang="..."> enable // line comments.
    if (
      allowLineComments &&
      ch === "/" &&
      next === "/" &&
      (lowerTag === "script" ||
        pos === contentStart ||
        pos === lineStart ||
        /[\s;{}]/.test(text[pos - 1]!))
    ) {
      const nl = text.indexOf("\n", pos + 2);
      if (nl < 0) return null;
      lineStart = nl + 1;
      lineEnd = -1;
      regexCache = undefined;
      pos = nl + 1;
      continue;
    }

    if (
      lowerTag === "script" &&
      ch === "/" &&
      next !== "/" &&
      next !== "*" &&
      text[pos - 1] !== "<" &&
      !isJsxSelfClosingSlash(text, pos, lineStart) &&
      isRegexStartContext(text, pos, lineStart)
    ) {
      if (lineEnd < 0) {
        const nl = text.indexOf("\n", pos);
        lineEnd = nl < 0 ? len : nl;
      }
      if (!regexCache) {
        regexCache = createLineRegexCache(lineEnd);
      }
      const closeSlash = findClosingRegexSlashOnLine(text, pos, lineEnd, regexCache);
      if (closeSlash >= 0) {
        pos = closeSlash + 1;
        continue;
      }
    }

    if (ch === '"' || ch === "'") {
      quote = ch;
      pos++;
      continue;
    }

    if (lowerTag === "script" && ch === "`") {
      inTemplate = true;
      pos++;
      continue;
    }

    if (templateBraceStack.length > 0) {
      if (ch === "{") {
        templateBraceStack[templateBraceStack.length - 1]! += 1;
      } else if (ch === "}") {
        const top = templateBraceStack[templateBraceStack.length - 1]!;
        if (top === 0) {
          templateBraceStack.pop();
          inTemplate = true;
        } else {
          templateBraceStack[templateBraceStack.length - 1] = top - 1;
        }
      }
    }

    pos++;
  }

  return null;
}

function extractTemplateSymbols(
  rawLines: string[],
  mode: TemplateMode = "html",
): SymbolEntry[] {
  if (rawLines.length === 0) return [];
  const lines =
    rawLines[0]!.startsWith("\uFEFF")
      ? [rawLines[0]!.slice(1), ...rawLines.slice(1)]
      : rawLines;

  const text = lines.join("\n");
  const lineStarts: number[] = new Array<number>(lines.length);
  let acc = 0;
  for (let idx = 0; idx < lines.length; idx++) {
    lineStarts[idx] = acc;
    acc += lines[idx]!.length + 1;
  }

  const offsetToLineIdx = (pos: number): number => {
    let lo = 0;
    let hi = lineStarts.length - 1;
    while (lo < hi) {
      const mid = (lo + hi + 1) >> 1;
      if (lineStarts[mid]! <= pos) lo = mid;
      else hi = mid - 1;
    }
    return lo;
  };

  interface OpenFrame {
    lowerTag: string;
    startLine: number;
    emitted: boolean;
    symbol?: SymbolEntry;
  }

  const symbols: SymbolEntry[] = [];
  const stack: OpenFrame[] = [];
  const stackTagCounts = new Map<string, number>();
  const pushFrame = (frame: OpenFrame) => {
    stack.push(frame);
    stackTagCounts.set(frame.lowerTag, (stackTagCounts.get(frame.lowerTag) ?? 0) + 1);
  };
  const popFrame = (): OpenFrame => {
    const frame = stack.pop()!;
    const prev = stackTagCounts.get(frame.lowerTag) ?? 0;
    if (prev <= 1) stackTagCounts.delete(frame.lowerTag);
    else stackTagCounts.set(frame.lowerTag, prev - 1);
    return frame;
  };

  let emittedCount = 0;
  let noCloseSingle = false;
  let noCloseDouble = false;
  let noCloseScript = false;
  let noCloseStyle = false;
  let noCloseBodyBrace = false;
  let noCloseMustache = false;
  const noCloseRawSkip = new Set<string>();
  let nextRightBrace = text.indexOf("}");
  let nextCloseMustache = mode === "vue" ? text.indexOf("}}") : -1;

  let i = 0;
  const len = text.length;

  while (i < len) {
    const lt = text.indexOf("<", i);
    if (lt < 0) break;

    // Skip template expressions in Svelte (`{...}`) and Vue (`{{...}}`) body text
    // before `<` so `{@html '</div>'}`, `{#if x<script && y>0}`, and `{{ a<section && x => y }}`
    // cannot corrupt the tag stack or trigger unclosed raw-text blocks.
    if (mode === "svelte" && !noCloseBodyBrace) {
      const bracePos = text.indexOf("{", i);
      if (bracePos >= 0 && bracePos < lt) {
        if (nextRightBrace !== -1 && nextRightBrace < bracePos) {
          nextRightBrace = text.indexOf("}", bracePos);
        }
        if (nextRightBrace === -1) {
          noCloseBodyBrace = true;
        } else if (nextRightBrace < bracePos + 2000) {
          const endBrace = findMatchingBrace(text, bracePos);
          if (endBrace >= 0) {
            i = endBrace + 1;
            continue;
          }
          i = bracePos + 1;
          continue;
        } else if (nextRightBrace < lt) {
          i = nextRightBrace + 1;
          continue;
        }
      }
    } else if (mode === "vue" && !noCloseMustache) {
      const mustachePos = text.indexOf("{{", i);
      if (mustachePos >= 0 && mustachePos < lt) {
        if (nextCloseMustache !== -1 && nextCloseMustache < mustachePos + 2) {
          nextCloseMustache = text.indexOf("}}", mustachePos + 2);
        }
        if (nextCloseMustache === -1) {
          noCloseMustache = true;
        } else if (nextCloseMustache < mustachePos + 2000) {
          const endMustache = findClosingMustache(text, mustachePos);
          if (endMustache >= 0) {
            i = endMustache + 2;
            continue;
          }
          i = mustachePos + 2;
          continue;
        } else if (nextCloseMustache < lt) {
          i = nextCloseMustache + 2;
          continue;
        }
      }
    }

    i = lt;

    // 1. HTML comments: <!-- ... --> (including HTML5 empty <!--> / <!---> and --!>)
    if (text.startsWith("<!--", i)) {
      if (text.startsWith("<!-->", i)) {
        i += 5;
        continue;
      }
      if (text.startsWith("<!--->", i)) {
        i += 6;
        continue;
      }
      const startLineIdx = offsetToLineIdx(i);
      const stdClose = text.indexOf("-->", i + 4);
      const bangClose = text.indexOf("--!>", i + 4);
      let closePos = -1;
      let closeLen = 3;
      if (stdClose >= 0 && (bangClose < 0 || stdClose <= bangClose)) {
        closePos = stdClose;
        closeLen = 3;
      } else if (bangClose >= 0) {
        closePos = bangClose;
        closeLen = 4;
      }
      if (closePos < 0) {
        break;
      }
      const endLineIdx = offsetToLineIdx(closePos + closeLen - 1);
      if (startLineIdx === endLineIdx && closeLen === 3) {
        const lineTrim = lines[startLineIdx]!.trim();
        if (
          lineTrim.startsWith("<!--") &&
          lineTrim.endsWith("-->") &&
          lineTrim.indexOf("-->", 4) === lineTrim.length - 3
        ) {
          const landmark = extractCommentLandmark(text.slice(i + 4, closePos));
          if (landmark) {
            const ln = startLineIdx + 1;
            symbols.push({
              kind: "section",
              name: landmark,
              startLine: ln,
              endLine: ln,
              depth: Math.min(MAX_HTML_DEPTH, emittedCount),
            });
          }
        }
      }
      i = closePos + closeLen;
      continue;
    }

    // 2. CDATA: <![CDATA[ ... ]]>
    if (text.startsWith("<![CDATA[", i)) {
      const closePos = text.indexOf("]]>", i + 9);
      i = closePos < 0 ? len : closePos + 3;
      continue;
    }

    // 3. Processing instruction <?...?> or Doctype/declaration <!...>
    const nextCh = text[i + 1];
    if (nextCh === "?") {
      const closePi = text.indexOf("?>", i + 2);
      if (closePi >= 0) {
        i = closePi + 2;
      } else {
        const closeGt = text.indexOf(">", i + 2);
        i = closeGt >= 0 ? closeGt + 1 : len;
      }
      continue;
    }
    if (nextCh === "!") {
      let quote: string | null = null;
      let j = i + 2;
      while (j < len) {
        const c = text[j]!;
        if (quote) {
          if (c === quote || c === "\n") quote = null;
        } else if (c === '"' || c === "'") {
          quote = c;
        } else if (c === ">") {
          j++;
          break;
        }
        j++;
      }
      i = j;
      continue;
    }

    // 4. Closing tag: </tagName>
    if (nextCh === "/") {
      const nameStart = i + 2;
      if (nameStart >= len || !/[A-Za-z]/.test(text[nameStart]!)) {
        i += 2;
        continue;
      }
      let j = nameStart + 1;
      while (j < len && /[A-Za-z0-9:._-]/.test(text[j]!)) j++;
      const closeLowerTag = text.slice(nameStart, j).toLowerCase();
      while (j < len && text[j] !== ">") j++;
      if (j < len && text[j] === ">") j++;

      const closeLine = offsetToLineIdx(Math.max(i, j - 1)) + 1;

      if ((stackTagCounts.get(closeLowerTag) ?? 0) > 0) {
        let matchIdx = -1;
        for (let s = stack.length - 1; s >= 0; s--) {
          if (stack[s]!.lowerTag === closeLowerTag) {
            matchIdx = s;
            break;
          }
        }

        if (matchIdx >= 0) {
          for (let s = stack.length - 1; s > matchIdx; s--) {
            const unclosed = popFrame();
            if (unclosed.emitted) {
              emittedCount = Math.max(0, emittedCount - 1);
              if (unclosed.symbol) {
                unclosed.symbol.endLine = Math.max(
                  unclosed.symbol.endLine,
                  closeLine > unclosed.startLine ? closeLine - 1 : unclosed.startLine,
                );
              }
            }
          }
          const matched = popFrame();
          if (matched.emitted) {
            emittedCount = Math.max(0, emittedCount - 1);
            if (matched.symbol) {
              matched.symbol.endLine = Math.max(matched.symbol.endLine, closeLine);
            }
          }
        }
      }

      i = j;
      continue;
    }

    // 5. Opening tag: <tagName ...> or <tagName ... />
    if (!nextCh || !/[A-Za-z]/.test(nextCh)) {
      i++;
      continue;
    }

    const tagStart = i;
    let nameEnd = i + 1;
    while (nameEnd < len && /[A-Za-z0-9:._-]/.test(text[nameEnd]!)) nameEnd++;
    const afterNameCh = text[nameEnd];
    if (afterNameCh !== undefined && !/[\s/>]/.test(afterNameCh)) {
      i = nameEnd;
      continue;
    }

    const rawTag = text.slice(i + 1, nameEnd);
    const lowerTag = rawTag.toLowerCase();

    // Scan tag header to unquoted closing `>` with bounded linear brace tracking
    const headerLimit = Math.min(len, nameEnd + MAX_TAG_HEADER_SCAN);
    let j = nameEnd;
    let quote: string | null = null;
    let braceDepth = 0;
    let braceQuote: string | null = null;
    let braceEscape = false;
    let lastUnquotedNonWs = "";
    let foundGt = false;
    while (j < headerLimit) {
      const c = text[j]!;
      if (braceDepth > 0) {
        if (braceEscape) {
          braceEscape = false;
        } else if (braceQuote) {
          if (c === "\\") braceEscape = true;
          else if (c === braceQuote) braceQuote = null;
        } else if (c === '"' || c === "'" || c === "`") {
          braceQuote = c;
        } else if (c === "{") {
          braceDepth++;
        } else if (c === "}") {
          braceDepth--;
          if (braceDepth === 0) lastUnquotedNonWs = "}";
        }
        j++;
        continue;
      }
      if (quote) {
        if (c === quote) quote = null;
        j++;
        continue;
      }
      if ((c === '"' || c === "'") && lastUnquotedNonWs === "=") {
        if ((c === '"' && !noCloseDouble) || (c === "'" && !noCloseSingle)) {
          quote = c;
        }
        lastUnquotedNonWs = c;
        j++;
        continue;
      }
      if (c === "{") {
        if (nextRightBrace !== -1 && nextRightBrace < j) {
          nextRightBrace = text.indexOf("}", j);
        }
        if (nextRightBrace === -1 || nextRightBrace >= headerLimit) {
          foundGt = false;
          break;
        }
        braceDepth = 1;
        braceQuote = null;
        braceEscape = false;
        j++;
        continue;
      }
      if (c === "<") {
        foundGt = false;
        break;
      }
      // Reject unquoted logical/arrow operators outside quotes & braces (e.g. `a<form && b>0`)
      if (
        (c === "&" && text[j + 1] === "&") ||
        (c === "|" && text[j + 1] === "|") ||
        (c === "=" && text[j + 1] === ">")
      ) {
        foundGt = false;
        break;
      }
      if (c === ">") {
        foundGt = true;
        break;
      }
      if (!/\s/.test(c)) {
        lastUnquotedNonWs = c;
      }
      j++;
    }

    if (!foundGt) {
      if (j === len) {
        if (quote === '"') noCloseDouble = true;
        else if (quote === "'") noCloseSingle = true;
      }
      i = tagStart + 1;
      continue;
    }

    const gtPos = j;
    const selfClosing = lastUnquotedNonWs === "/";
    const rawAttrSlice = text.slice(
      nameEnd,
      selfClosing ? text.lastIndexOf("/", gtPos) : gtPos,
    );
    const startLineIdx = offsetToLineIdx(tagStart);
    const openEndLineIdx = offsetToLineIdx(gtPos);
    const startLine = startLineIdx + 1;
    const openEndLine = openEndLineIdx + 1;

    // Raw-text / RCDATA elements whose content must NOT be parsed as markup (<textarea>, <title>, <xmp>, etc.)
    if (HTML_RAW_SKIP_TAGS.has(lowerTag)) {
      if (selfClosing || noCloseRawSkip.has(lowerTag)) {
        i = gtPos + 1;
        continue;
      }
      const closeRe = new RegExp(`</${lowerTag}\\s*>`, "gi");
      closeRe.lastIndex = gtPos + 1;
      const closeMatch = closeRe.exec(text);
      if (closeMatch) {
        i = closeMatch.index + closeMatch[0].length;
      } else {
        noCloseRawSkip.add(lowerTag);
        i = gtPos + 1;
      }
      continue;
    }

    // Raw-text blocks with recursive symbol extraction: <script> and <style>
    if (lowerTag === "script" || lowerTag === "style") {
      const parsed = parseHtmlAttrs(rawAttrSlice);
      const tagDepth = Math.min(MAX_HTML_DEPTH, emittedCount);
      const label = formatHtmlTagLabel(lowerTag, lowerTag, rawAttrSlice, parsed);

      if (selfClosing) {
        symbols.push({
          kind: lowerTag,
          name: label,
          startLine,
          endLine: openEndLine,
          depth: tagDepth,
        });
        i = gtPos + 1;
        continue;
      }

      const noCloseLatch = lowerTag === "script" ? noCloseScript : noCloseStyle;
      let closeInfo: { index: number; closeEndPos: number } | null = null;
      if (!noCloseLatch) {
        const styleLang =
          lowerTag === "style" ? parsed.attrs.get("lang")?.toLowerCase().trim() : undefined;
        const allowLineComments =
          lowerTag === "script" ||
          styleLang === "scss" ||
          styleLang === "sass" ||
          styleLang === "less" ||
          styleLang === "stylus" ||
          styleLang === "styl";
        closeInfo = findRawBlockCloseTag(text, gtPos + 1, lowerTag, allowLineComments);
        if (!closeInfo) {
          if (lowerTag === "script") noCloseScript = true;
          else noCloseStyle = true;
        }
      }

      let closeStart: number;
      let endLine: number;
      let nextPos: number;

      if (closeInfo) {
        closeStart = closeInfo.index;
        const closeEndPos = closeInfo.closeEndPos;
        endLine = Math.max(startLine, offsetToLineIdx(closeEndPos - 1) + 1);
        nextPos = closeEndPos;
      } else if (lowerTag === "script" && parsed.attrs.has("src")) {
        // Resilient recovery for unclosed external <script src="...">
        closeStart = gtPos + 1;
        endLine = openEndLine;
        nextPos = gtPos + 1;
      } else {
        closeStart = len;
        endLine = Math.max(startLine, lines.length);
        nextPos = len;
      }

      symbols.push({
        kind: lowerTag,
        name: label,
        startLine,
        endLine,
        depth: tagDepth,
      });

      const shouldRecurse =
        closeStart > gtPos + 1 &&
        (lowerTag === "style" ||
          (!parsed.attrs.has("src") && isJsScriptType(parsed.attrs.get("type"))));

      if (shouldRecurse) {
        const closeLineIdx = offsetToLineIdx(
          closeStart < len ? closeStart : Math.max(0, len - 1),
        );
        const innerLines: string[] = [];
        let innerBaseLineIdx: number;
        let hasFirstRest = false;

        if (openEndLineIdx === closeLineIdx) {
          innerBaseLineIdx = openEndLineIdx;
          const singleInner = text.slice(gtPos + 1, closeStart);
          if (singleInner.trim()) {
            innerLines.push(singleInner);
          }
        } else {
          const openLineEnd =
            openEndLineIdx + 1 < lineStarts.length
              ? lineStarts[openEndLineIdx + 1]! - 1
              : len;
          const firstRest = text.slice(gtPos + 1, openLineEnd);
          if (firstRest.trim()) {
            innerBaseLineIdx = openEndLineIdx;
            innerLines.push(firstRest.trimStart());
            hasFirstRest = true;
          } else {
            innerBaseLineIdx = openEndLineIdx + 1;
          }
          for (let li = openEndLineIdx + 1; li < closeLineIdx; li++) {
            innerLines.push(lines[li]!);
          }
          if (closeStart < len) {
            const lastPrefix = text.slice(lineStarts[closeLineIdx]!, closeStart);
            if (lastPrefix.trim()) {
              innerLines.push(lastPrefix);
            }
          } else if (closeLineIdx >= openEndLineIdx + 1) {
            innerLines.push(lines[closeLineIdx]!);
          }
        }

        if (innerLines.some((l) => l.trim().length > 0)) {
          const dedented = dedentBlockLines(innerLines, hasFirstRest);
          const innerSyms =
            lowerTag === "script"
              ? extractTsJsSymbols(dedented)
              : extractCssSymbols(dedented, true);
          for (const s of innerSyms) {
            const childStart = s.startLine + innerBaseLineIdx;
            const childEnd = Math.max(childStart, s.endLine + innerBaseLineIdx);
            symbols.push({
              kind: s.kind,
              name: s.name,
              startLine: childStart,
              endLine: childEnd,
              depth: Math.min(MAX_HTML_DEPTH, tagDepth + 1 + s.depth),
            });
          }
        }
      }

      i = nextPos;
      continue;
    }

    const isVoid = HTML_VOID_ELEMENTS.has(lowerTag);
    const isComponent = COMPONENT_LANDMARK_RE.test(rawTag);
    const isSemantic = HTML_SEMANTIC_TAGS.has(lowerTag);
    const isContainer = HTML_CONTAINER_TAGS.has(lowerTag);

    let shouldEmit = false;
    let emittedSymbol: SymbolEntry | undefined;

    if (isComponent || isSemantic || isContainer) {
      const parsed = parseHtmlAttrs(rawAttrSlice);
      const hasIdentityAttr =
        Boolean(parsed.attrs.get("id")?.trim()) ||
        Boolean(parsed.attrs.get("data-testid")?.trim()) ||
        Boolean(parsed.attrs.get("role")?.trim());
      // Skip nested Vue control-flow `<template v-if>` / `<template v-for>` wrappers
      // while keeping root `<template>`, named slots (`#header`), and identified templates.
      const keepTemplate =
        lowerTag !== "template" ||
        emittedCount === 0 ||
        Boolean(parsed.vueSlot) ||
        hasIdentityAttr;

      if (
        keepTemplate &&
        (isComponent || isSemantic || (isContainer && hasIdentityAttr))
      ) {
        shouldEmit = true;
        const displayTag = isComponent ? rawTag : lowerTag;
        const kind =
          lowerTag === "template"
            ? "template"
            : isComponent
              ? "component"
              : "block";
        emittedSymbol = {
          kind,
          name: formatHtmlTagLabel(displayTag, lowerTag, rawAttrSlice, parsed),
          startLine,
          endLine: openEndLine,
          depth: Math.min(MAX_HTML_DEPTH, emittedCount),
        };
        symbols.push(emittedSymbol);
      }
    }

    if (!selfClosing && !isVoid) {
      pushFrame({
        lowerTag,
        startLine,
        emitted: shouldEmit,
        symbol: emittedSymbol,
      });
      if (shouldEmit) emittedCount++;
    }

    i = gtPos + 1;
  }

  // Unwind any unclosed tags cleanly at EOF
  const eofLine = lines.length;
  while (stack.length > 0) {
    const frame = popFrame();
    if (frame.emitted && frame.symbol) {
      frame.symbol.endLine = Math.max(frame.symbol.endLine, eofLine);
    }
  }

  return symbols;
}

export function extractHtmlSymbols(lines: string[]): SymbolEntry[] {
  return extractTemplateSymbols(lines, "html");
}

export function extractSfcSymbols(lines: string[], mode: "vue" | "svelte"): SymbolEntry[] {
  const symbols = extractTemplateSymbols(lines, mode);
  return symbols.length > 0 ? symbols : extractTsJsSymbols(lines);
}

export function extractAstroSymbols(rawLines: string[]): SymbolEntry[] {
  if (rawLines.length === 0) return [];
  const lines =
    rawLines[0]!.startsWith("\uFEFF")
      ? [rawLines[0]!.slice(1), ...rawLines.slice(1)]
      : rawLines;

  let firstNonEmpty = -1;
  for (let i = 0; i < lines.length; i++) {
    if (lines[i]!.trim().length > 0) {
      firstNonEmpty = i;
      break;
    }
  }

  if (firstNonEmpty >= 0 && /^---\s*$/.test(lines[firstNonEmpty]!)) {
    const fmState: ScanState = {
      inBlockComment: false,
      templateExprStack: [],
      inBacktick: false,
    };
    let closeFence = -1;
    for (let k = firstNonEmpty + 1; k < lines.length; k++) {
      const wasInComment = fmState.inBlockComment;
      const wasInBacktick = fmState.inBacktick || fmState.templateExprStack.length > 0;
      scanBracesOnLine(lines[k]!, fmState, "js");
      if (!wasInComment && !wasInBacktick && /^---\s*$/.test(lines[k]!)) {
        closeFence = k;
        break;
      }
    }

    if (closeFence > firstNonEmpty) {
      const symbols: SymbolEntry[] = [
        {
          kind: "frontmatter",
          name: "---",
          startLine: firstNonEmpty + 1,
          endLine: closeFence + 1,
          depth: 0,
        },
      ];

      const fmInner = lines.slice(firstNonEmpty + 1, closeFence);
      if (fmInner.some((l) => l.trim().length > 0)) {
        const dedented = dedentBlockLines(fmInner);
        const baseOffset = firstNonEmpty + 1;
        for (const s of extractTsJsSymbols(dedented)) {
          const childStart = s.startLine + baseOffset;
          const childEnd = Math.max(childStart, s.endLine + baseOffset);
          symbols.push({
            kind: s.kind,
            name: s.name,
            startLine: childStart,
            endLine: childEnd,
            depth: Math.min(MAX_HTML_DEPTH, 1 + s.depth),
          });
        }
      }

      const bodyLines = lines.map((l, idx) => (idx <= closeFence ? "" : l));
      symbols.push(...extractTemplateSymbols(bodyLines, "astro"));
      return symbols;
    }
  }

  return extractTemplateSymbols(lines, "astro");
}

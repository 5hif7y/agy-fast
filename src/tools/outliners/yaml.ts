import type { SymbolEntry } from "./types.js";

export function extractMarkdownSymbols(lines: string[]): SymbolEntry[] {
  const headings: Array<{ level: number; text: string; line: number }> = [];
  let activeFenceChar: "`" | "~" | null = null;
  let activeFenceLen = 0;

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!;
    const trimmed = line.trim();
    if (activeFenceChar !== null) {
      const closeMatch = /^(`{3,}|~{3,})\s*$/.exec(trimmed);
      if (
        closeMatch &&
        closeMatch[1]![0] === activeFenceChar &&
        closeMatch[1]!.length >= activeFenceLen
      ) {
        activeFenceChar = null;
        activeFenceLen = 0;
      }
      continue;
    }
    const openMatch = /^(`{3,}|~{3,})(.*)$/.exec(trimmed);
    if (openMatch) {
      const marker = openMatch[1]!;
      const info = openMatch[2] ?? "";
      // CommonMark: backtick fence info strings cannot contain backticks
      if (marker[0] !== "`" || !info.includes("`")) {
        activeFenceChar = marker[0] as "`" | "~";
        activeFenceLen = marker.length;
        continue;
      }
    }
    const m = /^(#{1,6})\s+(.+?)\s*#*$/.exec(line);
    if (m) {
      headings.push({ level: m[1]!.length, text: m[2]!.trim(), line: i + 1 });
    }
  }

  return headings.map((h, idx) => {
    let endLine = lines.length;
    for (let j = idx + 1; j < headings.length; j++) {
      if (headings[j]!.level <= h.level) {
        endLine = headings[j]!.line - 1;
        break;
      }
    }
    return {
      kind: `h${h.level}`,
      name: h.text,
      startLine: h.line,
      endLine: Math.max(h.line, endLine),
      depth: Math.min(2, h.level - 1),
    };
  });
}

const YAML_SECTION_PARENTS = new Set(
  "jobs services packages paths components environments workflows stages pipelines containers volumes networks resources definitions schemas scripts tasks targets profiles spec".split(
    " ",
  ),
);

const YAML_KEY_RE =
  /^(?:"((?:[^"\\]|\\.)+)"|'((?:[^']|'')+)'|([A-Za-z0-9_./{}-]+))\s*:(?:\s*(?:#.*)?$|\s+([\s\S]*))$/;
const YAML_BLOCK_SCALAR_TAIL_RE =
  /^(?:(?:![^\s]+|&[^\s]+)\s+)*[|>](?:[+-]|\d+[+-]?|[+-]\d+)?(?:\s+#.*|\s*)$/;

export function extractJsonYamlSymbols(lines: string[], isJson: boolean): SymbolEntry[] {
  const symbols: SymbolEntry[] = [];
  if (isJson) {
    // Track structural JSON container depth (`{` vs `[`) outside strings so 0-indent,
    // 2/4-space, and tab-formatted root objects emit exact root keys while root arrays skip element duplicates.
    const stack: Array<"{" | "["> = [];
    const activeSymStack: Array<SymbolEntry | null> = [];
    let inString = false;
    let escape = false;

    for (let i = 0; i < lines.length; i++) {
      const line = lines[i]!;
      for (let c = 0; c < line.length; c++) {
        const ch = line[c]!;
        if (escape) {
          escape = false;
          continue;
        }
        if (inString) {
          if (ch === "\\") escape = true;
          else if (ch === '"') inString = false;
          continue;
        }
        // JSONC comments
        if (ch === "/" && line[c + 1] === "/") break;
        if (ch === '"') {
          if (stack.length === 1 && stack[0] === "{") {
            let endQuote = c + 1;
            let strEsc = false;
            while (endQuote < line.length) {
              const sc = line[endQuote]!;
              if (strEsc) strEsc = false;
              else if (sc === "\\") strEsc = true;
              else if (sc === '"') break;
              endQuote++;
            }
            if (endQuote < line.length) {
              const keyName = line.slice(c + 1, endQuote);
              let colonIdx = endQuote + 1;
              while (colonIdx < line.length && /\s/.test(line[colonIdx]!)) {
                colonIdx++;
              }
              if (line[colonIdx] === ":") {
                if (activeSymStack[0]) {
                  activeSymStack[0].endLine = Math.max(
                    activeSymStack[0].startLine,
                    i,
                  );
                }
                const entry: SymbolEntry = {
                  kind: "key",
                  name: keyName,
                  startLine: i + 1,
                  endLine: i + 1,
                  depth: 0,
                };
                symbols.push(entry);
                activeSymStack[0] = entry;
                c = colonIdx;
                continue;
              }
            }
          }
          inString = true;
          continue;
        }
        if (ch === "{" || ch === "[") {
          stack.push(ch);
          if (stack.length === 1) activeSymStack[0] = null;
        } else if (ch === "}" || ch === "]") {
          if (stack.length === 1 && activeSymStack[0]) {
            activeSymStack[0].endLine = Math.max(
              activeSymStack[0].startLine,
              i > activeSymStack[0].startLine - 1 ? i : i + 1,
            );
            activeSymStack[0] = null;
          }
          stack.pop();
        } else if (ch === "," && stack.length === 1 && activeSymStack[0]) {
          activeSymStack[0].endLine = i + 1;
          activeSymStack[0] = null;
        }
      }
    }
    if (activeSymStack[0]) {
      activeSymStack[0].endLine = Math.max(
        activeSymStack[0].startLine,
        lines.length,
      );
    }
    return symbols;
  }

  // YAML outlining with depth-1 section children, block-scalar skipping,
  // token-boundary quote/flow tracking (so unquoted apostrophes / `{`/`[` in prose
  // never latch across lines), and sequence-item map tracking.
  interface YamlRawEntry {
    lineNum: number;
    indent: number;
    keyName: string;
    hasInlineScalarValue: boolean;
    isDocBoundary?: boolean;
  }

  const rawEntries: YamlRawEntry[] = [];
  let blockScalarBaseIndent: number | null = null;
  let flowDepth = 0;
  let multiQuote: '"' | "'" | null = null;
  let seqItemIndent: number | null = null;

  const scanYamlFlowFrom = (text: string, startCol: number, initialCanOpen: boolean): void => {
    let lineQuote: '"' | "'" | null = null;
    let canOpen = initialCanOpen;
    for (let c = startCol; c < text.length; c++) {
      const ch = text[c]!;
      if (lineQuote !== null) {
        if (lineQuote === '"' && ch === "\\") {
          c++;
          continue;
        }
        if (lineQuote === "'" && ch === "'" && text[c + 1] === "'") {
          c++;
          continue;
        }
        if (ch === lineQuote) {
          lineQuote = null;
          canOpen = false;
        }
        continue;
      }
      if (ch === " " || ch === "\t") continue;
      if (ch === "#" && (c === 0 || /\s/.test(text[c - 1]!))) break;
      if (canOpen && (ch === '"' || ch === "'")) {
        lineQuote = ch;
        canOpen = false;
        continue;
      }
      if (canOpen && (ch === "{" || ch === "[")) {
        flowDepth++;
        canOpen = true;
        continue;
      }
      if (ch === "}" || ch === "]") {
        flowDepth = Math.max(0, flowDepth - 1);
        canOpen = false;
        if (flowDepth === 0) break;
        continue;
      }
      if (ch === ",") {
        canOpen = true;
        continue;
      }
      if (ch === ":") {
        const next = text[c + 1];
        if (next === undefined || /\s|[,}\]]/.test(next)) {
          canOpen = true;
          continue;
        }
      }
      // Inside a plain flow scalar/key (e.g. `[Don't panic, foo]`):
      // apostrophes and `{`/`[` mid-word do not start quotes or nested flow collections.
      canOpen = false;
    }
    if (lineQuote !== null) {
      multiQuote = lineQuote;
    }
  };

  /**
   * Inspect a YAML value fragment starting at a valid token boundary (after `: `,
   * `- `, or trimmed line start outside flow). Only a leading quote (`'`/`"`) or
   * flow opener (`{`/`[`), optionally preceded by `!tag` / `&anchor`, enters
   * multiline quote or flow state; plain scalars like `Don't panic` or
   * `Use { for blocks` never trigger quotes or flow depth.
   */
  const scanYamlValueBoundary = (valueText: string): void => {
    let c = 0;
    const len = valueText.length;
    while (c < len) {
      while (c < len && (valueText[c] === " " || valueText[c] === "\t")) c++;
      if (c >= len) return;
      const ch = valueText[c]!;
      // Skip leading YAML tags (`!tag`, `!!str`) or anchors (`&anchor`)
      if (ch === "!" || ch === "&") {
        while (c < len && valueText[c] !== " " && valueText[c] !== "\t") c++;
        continue;
      }
      if (ch === "#") return;
      if (ch === '"' || ch === "'") {
        const q = ch;
        c++;
        while (c < len) {
          if (q === '"' && valueText[c] === "\\") {
            c += 2;
            continue;
          }
          if (q === "'" && valueText[c] === "'" && valueText[c + 1] === "'") {
            c += 2;
            continue;
          }
          if (valueText[c] === q) {
            return;
          }
          c++;
        }
        multiQuote = q;
        return;
      }
      if (ch === "{" || ch === "[") {
        flowDepth++;
        scanYamlFlowFrom(valueText, c + 1, true);
        return;
      }
      // Plain scalar: ignore any embedded apostrophes, quotes, `{`, or `[`
      return;
    }
  };

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!;
    const trimmed = line.trim();

    let indent = 0;
    let wsChars = 0;
    for (let c = 0; c < line.length; c++) {
      if (line[c] === " ") {
        indent += 1;
        wsChars++;
      } else if (line[c] === "\t") {
        indent += 2;
        wsChars++;
      } else {
        break;
      }
    }

    if (blockScalarBaseIndent !== null) {
      if (!trimmed) continue;
      if (indent > blockScalarBaseIndent) continue;
      blockScalarBaseIndent = null;
    }

    if (multiQuote !== null) {
      let resumeCol = -1;
      for (let c = 0; c < line.length; c++) {
        if (multiQuote === '"' && line[c] === "\\") {
          c++;
          continue;
        }
        if (multiQuote === "'" && line[c] === "'" && line[c + 1] === "'") {
          c++;
          continue;
        }
        if (line[c] === multiQuote) {
          multiQuote = null;
          resumeCol = c + 1;
          break;
        }
      }
      if (multiQuote === null && resumeCol >= 0 && flowDepth > 0) {
        scanYamlFlowFrom(line, resumeCol, false);
      }
      continue;
    }

    if (!trimmed || trimmed.startsWith("#")) continue;

    if (indent === 0 && /^(?:---|\.\.\.)(?:\s+#.*|\s*)$/.test(trimmed)) {
      rawEntries.push({
        lineNum: i + 1,
        indent: 0,
        keyName: "",
        hasInlineScalarValue: false,
        isDocBoundary: true,
      });
      flowDepth = 0;
      seqItemIndent = null;
      continue;
    }

    const wasInFlow = flowDepth > 0;
    const afterIndent = line.slice(wsChars);

    if (wasInFlow) {
      scanYamlFlowFrom(line, wsChars, true);
      continue;
    }

    const isSeqItem = /^-(?:\s|$)/.test(afterIndent);
    if (isSeqItem) {
      if (seqItemIndent === null || indent < seqItemIndent) {
        seqItemIndent = indent;
      }
      const seqRest = afterIndent.slice(1).trimStart();
      if (YAML_BLOCK_SCALAR_TAIL_RE.test(seqRest)) {
        blockScalarBaseIndent = indent;
        continue;
      }
      const seqKeyMatch = YAML_KEY_RE.exec(seqRest);
      if (seqKeyMatch) {
        const seqTail = (seqKeyMatch[4] ?? "").trim();
        if (YAML_BLOCK_SCALAR_TAIL_RE.test(seqTail)) {
          blockScalarBaseIndent = indent;
          continue;
        }
        scanYamlValueBoundary(seqTail);
      } else {
        scanYamlValueBoundary(seqRest);
      }
      continue;
    }

    if (seqItemIndent !== null && indent <= seqItemIndent) {
      seqItemIndent = null;
    }
    const insideSeqItem = seqItemIndent !== null && indent > seqItemIndent;

    const km = YAML_KEY_RE.exec(afterIndent);
    const matchedKey = km?.[1] || km?.[2] || km?.[3];
    const inlineTail = (km?.[4] ?? "").trim();

    if (matchedKey && YAML_BLOCK_SCALAR_TAIL_RE.test(inlineTail)) {
      if (!insideSeqItem) {
        rawEntries.push({
          lineNum: i + 1,
          indent,
          keyName: matchedKey,
          hasInlineScalarValue: true,
        });
      }
      blockScalarBaseIndent = indent;
      continue;
    }

    if (matchedKey) {
      scanYamlValueBoundary(inlineTail);
      if (!insideSeqItem) {
        rawEntries.push({
          lineNum: i + 1,
          indent,
          keyName: matchedKey,
          hasInlineScalarValue: inlineTail.length > 0 && !inlineTail.startsWith("#"),
        });
      }
    } else {
      scanYamlValueBoundary(afterIndent);
    }
  }

  const trimTrailingBlankYamlLine = (startLine: number, rawEndLine: number): number => {
    let end = rawEndLine;
    while (end > startLine && !(lines[end - 1] ?? "").trim()) {
      end--;
    }
    return Math.max(startLine, end);
  };

  const topIndices: number[] = [];
  for (let r = 0; r < rawEntries.length; r++) {
    if (rawEntries[r]!.indent === 0) topIndices.push(r);
  }

  for (let t = 0; t < topIndices.length; t++) {
    const rawIdx = topIndices[t]!;
    const entry = rawEntries[rawIdx]!;
    if (entry.isDocBoundary) continue;

    const nextTopRawIdx = t + 1 < topIndices.length ? topIndices[t + 1]! : -1;
    const rawBound =
      nextTopRawIdx >= 0 ? rawEntries[nextTopRawIdx]!.lineNum - 1 : lines.length;
    const parentEndLine = trimTrailingBlankYamlLine(entry.lineNum, rawBound);

    symbols.push({
      kind: "key",
      name: entry.keyName,
      startLine: entry.lineNum,
      endLine: parentEndLine,
      depth: 0,
    });

    if (!entry.hasInlineScalarValue) {
      const sliceEnd = nextTopRawIdx >= 0 ? nextTopRawIdx : rawEntries.length;
      let childIndent = Infinity;
      for (let k = rawIdx + 1; k < sliceEnd; k++) {
        const cand = rawEntries[k]!;
        if (cand.indent > 0 && cand.indent < childIndent) {
          childIndent = cand.indent;
        }
      }
      if (Number.isFinite(childIndent)) {
        const children = rawEntries
          .slice(rawIdx + 1, sliceEnd)
          .filter((c) => c.indent === childIndent);
        const parentSpan = parentEndLine - entry.lineNum;
        const shouldExpandChildren =
          children.length >= 2 ||
          (children.length === 1 &&
            parentSpan >= 3 &&
            (YAML_SECTION_PARENTS.has(entry.keyName) || parentSpan >= 6));

        if (shouldExpandChildren) {
          for (let cIdx = 0; cIdx < children.length; cIdx++) {
            const child = children[cIdx]!;
            const rawChildEnd =
              cIdx + 1 < children.length
                ? children[cIdx + 1]!.lineNum - 1
                : parentEndLine;
            symbols.push({
              kind: "section",
              name: `${entry.keyName}.${child.keyName}`,
              startLine: child.lineNum,
              endLine: trimTrailingBlankYamlLine(child.lineNum, rawChildEnd),
              depth: 1,
            });
          }
        }
      }
    }
  }

  return symbols;
}

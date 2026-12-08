import path from "node:path";
import {
  formatCorruptedArrayError,
  isPlainObject,
  parseMaybeJsonArray,
  parseMaybeStringOrJsonArray,
  TOOL_VALIDATION_EXAMPLES,
  withValidationExample,
  type CorruptedItem,
} from "../utils/arg-validation.js";
import { splitSymbolShorthandSpec } from "../utils/symbol-shorthand.js";
export { splitSymbolShorthandSpec };
import {
  readTextFile,
  resolvePath,
  toPosixPath,
  type TextFileEncoding,
} from "../utils/fs-utils.js";
import {
  DEFAULT_INLINE_MAX_BYTES,
  computeWaterFillBudgets,
  fitSectionsToByteBudget,
} from "../utils/output-filter.js";
import {
  buildSkeletonSection,
  extractSkeleton,
  extractSymbols,
  extractSymbolsFromLines,
  formatStandardOutlineSection,
  formatSymbolLine,
  packSkeletonToBudget,
  type SkeletonBlock,
  type SymbolEntry,
} from "./outliners/index.js";

export { extractSkeleton, extractSymbols, type SymbolEntry };

export interface SliceRequest {
  path: string;
  ranges: Array<[number, number]>;
}

export interface SymbolSliceRequest {
  path: string;
  names: string[];
}

export interface ReadSlicesInput {
  cwd?: string;
  outlines?: string[];
  symbols?: Array<SymbolSliceRequest | string>;
  slices?: Array<SliceRequest | string>;
  lineRanges?: string[];
  maxChars?: number;
}

export interface QuickOutlineInput {
  cwd?: string;
  paths?: string[];
  mode?: "outline" | "skeleton";
  maxChars?: number;
}

const MAX_OUTLINES = 40;
const MAX_SLICE_FILES = 30;
const SLICE_TRUNCATION_TIP =
  "\n[tip: MCP responses are hard-capped <=8.8KB inline; for >150 lines across files, use parallel read_file(StartLine, EndLine) (46KB/call, 0 remote check)]";
const OUTLINE_BATCH_TIP = 'batch <=5-8 files or use mode="skeleton"';
const SKELETON_BATCH_TIP = "batch <=5-8 files or use read_file/batch_search";

function formatOutlineTruncationFooter(
  omittedFiles: number,
  totalFiles: number,
  outlineMode: "outline" | "skeleton",
  compact = false,
): string {
  if (compact) {
    return `\n[truncated: ${omittedFiles}/${totalFiles} files omitted symbols; budget reached]`;
  }
  const tip = outlineMode === "skeleton" ? SKELETON_BATCH_TIP : OUTLINE_BATCH_TIP;
  return `\n[truncated: ${omittedFiles}/${totalFiles} files omitted symbols; budget reached — ${tip}]`;
}

function formatNestedOmissionFooter(omittedNested: number, compact = false): string {
  return compact
    ? `\n... (+${omittedNested} nested)`
    : `\n... (+${omittedNested} nested symbols omitted)`;
}

function pickTopLevelOmissionFooter(
  omittedTop: number,
  minStart: number,
  maxEnd: number,
  hasOmittedNested: boolean,
  availChars: number,
  availBytes: number,
): string | null {
  const candidates = [
    hasOmittedNested
      ? `\n... (+${omittedTop} more top-level symbols in L${minStart}-L${maxEnd} omitted, plus nested; use batch_search or read_file)`
      : `\n... (+${omittedTop} more top-level symbols in L${minStart}-L${maxEnd} omitted; use batch_search or read_file)`,
    `\n... (+${omittedTop} more in L${minStart}-L${maxEnd} omitted)`,
    `\n... (+${omittedTop} L${minStart}-L${maxEnd})`,
  ];
  for (const cand of candidates) {
    if (cand.length <= availChars && Buffer.byteLength(cand, "utf8") <= availBytes) {
      return cand;
    }
  }
  return null;
}

function packOutlineToBudget(
  header: string,
  symbols: SymbolEntry[],
  charBudget: number,
  byteBudget: number,
): { text: string; truncated: boolean } {
  const items = symbols.map((sym) => {
    const line = formatSymbolLine(sym);
    return {
      line,
      chars: line.length + 1, // +1 for leading '\n'
      bytes: Buffer.byteLength(line, "utf8") + 1,
    };
  });

  const headerChars = header.length;
  const headerBytes = Buffer.byteLength(header, "utf8");
  let fullChars = headerChars;
  let fullBytes = headerBytes;
  for (const item of items) {
    fullChars += item.chars;
    fullBytes += item.bytes;
  }

  if (fullChars <= charBudget && fullBytes <= byteBudget) {
    return {
      text: `${header}\n${items.map((it) => it.line).join("\n")}`,
      truncated: false,
    };
  }

  const byDepth = new Map<number, number[]>();
  for (let idx = 0; idx < symbols.length; idx++) {
    const d = symbols[idx]!.depth;
    let list = byDepth.get(d);
    if (!list) {
      list = [];
      byDepth.set(d, list);
    }
    list.push(idx);
  }
  const depths = [...byDepth.keys()].sort((a, b) => a - b);
  const topDepth = depths[0] ?? 0;
  const topIndices = byDepth.get(topDepth) ?? [];
  const nestedTotalCount = symbols.length - topIndices.length;

  let topChars = headerChars;
  let topBytes = headerBytes;
  for (const idx of topIndices) {
    topChars += items[idx]!.chars;
    topBytes += items[idx]!.bytes;
  }

  // Branch A: All top-level (minimum-depth) symbols fit alongside a nested-omission footer -> backfill deeper levels
  if (nestedTotalCount > 0) {
    const fullNestedFooterLen = formatNestedOmissionFooter(nestedTotalCount, false).length;
    const compactNestedFooterLen = formatNestedOmissionFooter(nestedTotalCount, true).length;
    const fitsFullNested =
      topChars + fullNestedFooterLen <= charBudget &&
      topBytes + fullNestedFooterLen <= byteBudget;
    const fitsCompactNested =
      !fitsFullNested &&
      topChars + compactNestedFooterLen <= charBudget &&
      topBytes + compactNestedFooterLen <= byteBudget;

    if (fitsFullNested || fitsCompactNested) {
      const useCompact = !fitsFullNested;
      const selected = new Set<number>(topIndices);
      let usedChars = topChars;
      let usedBytes = topBytes;
      let omittedNested = nestedTotalCount;
      let stopped = false;

      for (const d of depths) {
        if (d === topDepth) continue;
        if (stopped) break;
        const indices = byDepth.get(d)!;
        for (const idx of indices) {
          const item = items[idx]!;
          const nextOmitted = omittedNested - 1;
          const nextFooterLen =
            nextOmitted > 0
              ? formatNestedOmissionFooter(nextOmitted, useCompact).length
              : 0;
          if (
            usedChars + item.chars + nextFooterLen <= charBudget &&
            usedBytes + item.bytes + nextFooterLen <= byteBudget
          ) {
            selected.add(idx);
            usedChars += item.chars;
            usedBytes += item.bytes;
            omittedNested = nextOmitted;
          } else {
            stopped = true;
            break;
          }
        }
      }

      const ordered = [...selected].sort((a, b) => a - b);
      const footer =
        omittedNested > 0 ? formatNestedOmissionFooter(omittedNested, useCompact) : "";
      if (ordered.length === 0) {
        return { text: `${header}${footer}`, truncated: omittedNested > 0 };
      }
      return {
        text: `${header}\n${ordered.map((idx) => items[idx]!.line).join("\n")}${footer}`,
        truncated: omittedNested > 0,
      };
    }
  }

  // Branch B: Even top-level symbols overflow the file's budget -> fit prefix + exact L<min>-L<max> footer
  const m = topIndices.length;
  const suffixMinStart = new Array<number>(m);
  const suffixMaxEnd = new Array<number>(m);
  for (let k = m - 1; k >= 0; k--) {
    const sym = symbols[topIndices[k]!]!;
    if (k === m - 1) {
      suffixMinStart[k] = sym.startLine;
      suffixMaxEnd[k] = sym.endLine;
    } else {
      suffixMinStart[k] = Math.min(sym.startLine, suffixMinStart[k + 1]!);
      suffixMaxEnd[k] = Math.max(sym.endLine, suffixMaxEnd[k + 1]!);
    }
  }

  const tryPackPrefixWithTier = (
    tier: "full" | "compact",
  ): { pickedCount: number; footer: string } => {
    let usedChars = headerChars;
    let usedBytes = headerBytes;
    let pickedCount = 0;
    let chosenFooter = "";

    for (let k = 0; k < m; k++) {
      const nextOmitted = m - (k + 1);
      const item = items[topIndices[k]!]!;
      if (nextOmitted === 0) {
        if (
          usedChars + item.chars <= charBudget &&
          usedBytes + item.bytes <= byteBudget
        ) {
          pickedCount = k + 1;
          chosenFooter = "";
        }
        break;
      }
      const remChars = charBudget - (usedChars + item.chars);
      const remBytes = byteBudget - (usedBytes + item.bytes);
      const candFooter =
        tier === "full"
          ? (() => {
              const full =
                nestedTotalCount > 0
                  ? `\n... (+${nextOmitted} more top-level symbols in L${suffixMinStart[k + 1]!}-L${suffixMaxEnd[k + 1]!} omitted, plus nested; use batch_search or read_file)`
                  : `\n... (+${nextOmitted} more top-level symbols in L${suffixMinStart[k + 1]!}-L${suffixMaxEnd[k + 1]!} omitted; use batch_search or read_file)`;
              return full.length <= remChars &&
                Buffer.byteLength(full, "utf8") <= remBytes
                ? full
                : null;
            })()
          : pickTopLevelOmissionFooter(
              nextOmitted,
              suffixMinStart[k + 1]!,
              suffixMaxEnd[k + 1]!,
              nestedTotalCount > 0,
              remChars,
              remBytes,
            );
      if (candFooter !== null) {
        usedChars += item.chars;
        usedBytes += item.bytes;
        pickedCount = k + 1;
        chosenFooter = candFooter;
      } else {
        break;
      }
    }
    return { pickedCount, footer: chosenFooter };
  };

  let packed = tryPackPrefixWithTier("full");
  if (packed.pickedCount === 0) {
    packed = tryPackPrefixWithTier("compact");
  }

  if (packed.pickedCount > 0) {
    const pickedLines = topIndices
      .slice(0, packed.pickedCount)
      .map((idx) => items[idx]!.line);
    return {
      text: `${header}\n${pickedLines.join("\n")}${packed.footer}`,
      truncated: packed.pickedCount < m || nestedTotalCount > 0,
    };
  }

  // Zero top-level symbols fit alongside a footer: emit the richest footer that fits the budget
  const fallbackFooter =
    m > 0
      ? pickTopLevelOmissionFooter(
          m,
          suffixMinStart[0]!,
          suffixMaxEnd[0]!,
          nestedTotalCount > 0,
          charBudget - headerChars,
          byteBudget - headerBytes,
        )
      : null;
  return {
    text: fallbackFooter ? `${header}${fallbackFooter}` : header,
    truncated: true,
  };
}

export async function runReadSlices(
  input: ReadSlicesInput,
  outlineMode: "outline" | "skeleton" = "outline",
): Promise<{ text: string; isError: boolean }> {
  const corruptedItems: CorruptedItem[] = [];
  let outlines: string[] = [];
  let sliceFormatError: string | null = null;
  if (input?.outlines !== undefined) {
    const parsedOutlines = parseMaybeStringOrJsonArray(input.outlines);
    if (!parsedOutlines.ok) {
      if (
        parsedOutlines.kind === "corrupted_literal" ||
        input.outlines === null ||
        typeof input.outlines === "boolean"
      ) {
        corruptedItems.push({
          label: "outlines",
          value: parsedOutlines.kind === "corrupted_literal" ? parsedOutlines.value : input.outlines,
          expected: "an array of file path strings",
        });
      } else {
        sliceFormatError = withValidationExample(
          `Error: 'outlines' must be an array of non-empty file path strings (${parsedOutlines.detail}).`,
          TOOL_VALIDATION_EXAMPLES.read_slices,
        );
      }
    } else {
      for (let i = 0; i < parsedOutlines.value.length; i++) {
        const item = parsedOutlines.value[i];
        if (item === null || typeof item === "boolean") {
          corruptedItems.push({
            label: `outlines[${i}]`,
            value: item,
            expected: "a non-empty file path string",
          });
        } else if (typeof item !== "string" || !item.trim()) {
          if (sliceFormatError === null) {
            sliceFormatError = withValidationExample(
              `Error: outlines[${i}] must be a non-empty file path string.`,
              TOOL_VALIDATION_EXAMPLES.read_slices,
            );
          }
        }
      }
      if (corruptedItems.length === 0 && sliceFormatError === null) {
        outlines = parsedOutlines.value as string[];
      }
    }
  }

  let slices: SliceRequest[] = [];
  const parseSliceShorthand = (
    raw: string,
    label: string,
  ): SliceRequest | null => {
    const trimmed = raw.trim();
    const match = /^(.+):(\d+(?:-\d+)?(?:\s*,\s*\d+(?:-\d+)?)*)$/.exec(trimmed);
    if (!match || !match[1]!.trim()) {
      if (sliceFormatError === null) {
        sliceFormatError = withValidationExample(
          `Error: ${label} must use 'path:start-end' or 'path:start1-end1,start2-end2' format (got ${JSON.stringify(raw)}).`,
          TOOL_VALIDATION_EXAMPLES.read_slices_line_range,
        );
      }
      return null;
    }
    const filePath = match[1]!.trim();
    const ranges: Array<[number, number]> = match[2]!
      .split(",")
      .map((part) => {
        const seg = part.trim();
        const dash = seg.indexOf("-");
        if (dash === -1) {
          const n = Number(seg);
          return [n, n] as [number, number];
        }
        return [Number(seg.slice(0, dash)), Number(seg.slice(dash + 1))] as [
          number,
          number,
        ];
      });
    return { path: filePath, ranges };
  };

  if (input?.slices !== undefined) {
    const parsedSlices = parseMaybeJsonArray(input.slices);
    if (!parsedSlices.ok) {
      if (
        parsedSlices.kind === "corrupted_literal" ||
        input.slices === null ||
        typeof input.slices === "boolean"
      ) {
        corruptedItems.push({
          label: "slices",
          value: parsedSlices.kind === "corrupted_literal" ? parsedSlices.value : input.slices,
          expected: "an array of slice objects ({ path, ranges }) or 'path:start-end' strings",
        });
      } else if (sliceFormatError === null) {
        sliceFormatError = withValidationExample(
          `Error: 'slices' must be an array of slice objects ({ path, ranges }) or 'path:start-end' strings (${parsedSlices.detail}).`,
          TOOL_VALIDATION_EXAMPLES.read_slices,
        );
      }
    } else {
      const normalizedSlices: SliceRequest[] = [];
      for (let i = 0; i < parsedSlices.value.length; i++) {
        const item = parsedSlices.value[i];
        if (typeof item === "string") {
          const parsed = parseSliceShorthand(item, `slices[${i}]`);
          if (parsed) normalizedSlices.push(parsed);
          continue;
        }
        if (item === null || typeof item === "boolean") {
          corruptedItems.push({
            label: `slices[${i}]`,
            value: item,
            expected: "a slice object ({ path, ranges }) or 'path:start-end' string",
          });
          continue;
        }
        if (!isPlainObject(item)) {
          if (sliceFormatError === null) {
            sliceFormatError = withValidationExample(
              `Error: slices[${i}] must be a slice object ({ path, ranges }) or 'path:start-end' string.`,
              TOOL_VALIDATION_EXAMPLES.read_slices,
            );
          }
          continue;
        }
        if (item.ranges === null || typeof item.ranges === "boolean") {
          corruptedItems.push({
            label: `slices[${i}].ranges`,
            value: item.ranges,
            expected: "an array of [startLine, endLine] pairs",
          });
        } else if (item.ranges !== undefined && !Array.isArray(item.ranges)) {
          if (sliceFormatError === null) {
            sliceFormatError = withValidationExample(
              `Error: slices[${i}].ranges must be an array of [startLine, endLine] pairs.`,
              TOOL_VALIDATION_EXAMPLES.read_slices,
            );
          }
        } else if (Array.isArray(item.ranges)) {
          for (let j = 0; j < item.ranges.length; j++) {
            const r = item.ranges[j];
            if (typeof r === "boolean" || r === null) {
              corruptedItems.push({
                label: `slices[${i}].ranges[${j}]`,
                value: r,
                expected: "a [startLine, endLine] pair",
              });
            }
          }
        }
        normalizedSlices.push(item as unknown as SliceRequest);
      }
      if (corruptedItems.length === 0) {
        slices.push(...normalizedSlices);
      }
    }
  }

  if (input?.lineRanges !== undefined) {
    const parsedSpecs = parseMaybeStringOrJsonArray(input.lineRanges);
    if (!parsedSpecs.ok) {
      if (
        parsedSpecs.kind === "corrupted_literal" ||
        input.lineRanges === null ||
        typeof input.lineRanges === "boolean"
      ) {
        corruptedItems.push({
          label: "lineRanges",
          value: parsedSpecs.kind === "corrupted_literal" ? parsedSpecs.value : input.lineRanges,
          expected: "an array of 'path:start-end' strings",
        });
      } else if (sliceFormatError === null) {
        sliceFormatError = withValidationExample(
          `Error: 'lineRanges' must be an array of 'path:start-end' strings (${parsedSpecs.detail}).`,
          TOOL_VALIDATION_EXAMPLES.read_slices_line_range,
        );
      }
    } else {
      const normalizedSpecs: SliceRequest[] = [];
      for (let i = 0; i < parsedSpecs.value.length; i++) {
        const item = parsedSpecs.value[i];
        if (item === null || typeof item === "boolean") {
          corruptedItems.push({
            label: `lineRanges[${i}]`,
            value: item,
            expected: "a 'path:start-end' string",
          });
        } else if (typeof item !== "string" || !item.trim()) {
          if (sliceFormatError === null) {
            sliceFormatError = withValidationExample(
              `Error: lineRanges[${i}] must be a non-empty 'path:start-end' string.`,
              TOOL_VALIDATION_EXAMPLES.read_slices_line_range,
            );
          }
        } else {
          const parsed = parseSliceShorthand(item, `lineRanges[${i}]`);
          if (parsed) normalizedSpecs.push(parsed);
        }
      }
      if (corruptedItems.length === 0) {
        slices.push(...normalizedSpecs);
      }
    }
  }

  const symbolRequests: SymbolSliceRequest[] = [];
  const parseSymbolShorthand = (
    raw: string,
    label: string,
  ): SymbolSliceRequest | null => {
    const split = splitSymbolShorthandSpec(raw);
    if (!split) {
      if (sliceFormatError === null) {
        sliceFormatError = withValidationExample(
          `Error: ${label} must use 'path::sym1,sym2' or 'path#sym' format (got ${JSON.stringify(raw)}).`,
          TOOL_VALIDATION_EXAMPLES.read_slices_symbols,
        );
      }
      return null;
    }
    const { filePath, namesPart } = split;
    const names = namesPart
      .split(",")
      .map((s) => s.trim())
      .filter(Boolean);
    if (!filePath || names.length === 0) {
      if (sliceFormatError === null) {
        sliceFormatError = withValidationExample(
          `Error: ${label} must provide both file path and symbol name(s) (got ${JSON.stringify(raw)}).`,
          TOOL_VALIDATION_EXAMPLES.read_slices_symbols,
        );
      }
      return null;
    }
    return { path: filePath, names };
  };

  if (input?.symbols !== undefined) {
    const parsedSymbols = parseMaybeStringOrJsonArray(input.symbols);
    if (!parsedSymbols.ok) {
      if (
        parsedSymbols.kind === "corrupted_literal" ||
        input.symbols === null ||
        typeof input.symbols === "boolean"
      ) {
        corruptedItems.push({
          label: "symbols",
          value: parsedSymbols.kind === "corrupted_literal" ? parsedSymbols.value : input.symbols,
          expected: "an array of 'path::sym1,sym2' strings or { path, names } objects",
        });
      } else if (sliceFormatError === null) {
        sliceFormatError = withValidationExample(
          `Error: 'symbols' must be an array of 'path::sym1,sym2' strings or { path, names } objects (${parsedSymbols.detail}).`,
          TOOL_VALIDATION_EXAMPLES.read_slices_symbols,
        );
      }
    } else {
      const normalizedSymReqs: SymbolSliceRequest[] = [];
      for (let i = 0; i < parsedSymbols.value.length; i++) {
        const item = parsedSymbols.value[i];
        if (item === null || typeof item === "boolean") {
          corruptedItems.push({
            label: `symbols[${i}]`,
            value: item,
            expected: "a 'path::sym1,sym2' string or { path, names } object",
          });
          continue;
        }
        if (typeof item === "string") {
          if (!item.trim()) {
            if (sliceFormatError === null) {
              sliceFormatError = withValidationExample(
                `Error: symbols[${i}] must be a non-empty 'path::sym1,sym2' or 'path#sym' string.`,
                TOOL_VALIDATION_EXAMPLES.read_slices_symbols,
              );
            }
            continue;
          }
          const parsed = parseSymbolShorthand(item, `symbols[${i}]`);
          if (parsed) normalizedSymReqs.push(parsed);
          continue;
        }
        if (!isPlainObject(item)) {
          if (sliceFormatError === null) {
            sliceFormatError = withValidationExample(
              `Error: symbols[${i}] must be a 'path::sym1,sym2' string or { path, names } object.`,
              TOOL_VALIDATION_EXAMPLES.read_slices_symbols,
            );
          }
          continue;
        }
        let itemValid = true;
        if (item.path === null || typeof item.path === "boolean") {
          corruptedItems.push({
            label: `symbols[${i}].path`,
            value: item.path,
            expected: "a non-empty file path string",
          });
          itemValid = false;
        } else if (typeof item.path !== "string" || !item.path.trim()) {
          if (sliceFormatError === null) {
            sliceFormatError = withValidationExample(
              `Error: symbols[${i}].path must be a non-empty file path string.`,
              TOOL_VALIDATION_EXAMPLES.read_slices_symbols,
            );
          }
          itemValid = false;
        }
        const parsedNames = parseMaybeStringOrJsonArray(item.names);
        const validNames: string[] = [];
        if (!parsedNames.ok) {
          if (
            parsedNames.kind === "corrupted_literal" ||
            item.names === null ||
            typeof item.names === "boolean"
          ) {
            corruptedItems.push({
              label: `symbols[${i}].names`,
              value: parsedNames.kind === "corrupted_literal" ? parsedNames.value : item.names,
              expected: "a non-empty array of symbol name strings",
            });
          } else if (sliceFormatError === null) {
            sliceFormatError = withValidationExample(
              `Error: symbols[${i}].names must be a non-empty array of symbol name strings (${parsedNames.detail}).`,
              TOOL_VALIDATION_EXAMPLES.read_slices_symbols,
            );
          }
          itemValid = false;
        } else {
          for (let j = 0; j < parsedNames.value.length; j++) {
            const nameItem = parsedNames.value[j];
            if (nameItem === null || typeof nameItem === "boolean") {
              corruptedItems.push({
                label: `symbols[${i}].names[${j}]`,
                value: nameItem,
                expected: "a non-empty symbol name string",
              });
              itemValid = false;
            } else if (typeof nameItem !== "string" || !nameItem.trim()) {
              if (sliceFormatError === null) {
                sliceFormatError = withValidationExample(
                  `Error: symbols[${i}].names[${j}] must be a non-empty symbol name string.`,
                  TOOL_VALIDATION_EXAMPLES.read_slices_symbols,
                );
              }
              itemValid = false;
            } else {
              validNames.push(nameItem.trim());
            }
          }
          if (itemValid && validNames.length === 0) {
            if (sliceFormatError === null) {
              sliceFormatError = withValidationExample(
                `Error: symbols[${i}].names must contain at least one symbol name.`,
                TOOL_VALIDATION_EXAMPLES.read_slices_symbols,
              );
            }
            itemValid = false;
          }
        }
        if (itemValid && typeof item.path === "string") {
          normalizedSymReqs.push({ path: item.path.trim(), names: validNames });
        }
      }
      if (corruptedItems.length === 0) {
        symbolRequests.push(...normalizedSymReqs);
      }
    }
  }

  if (corruptedItems.length > 0) {
    return {
      text: formatCorruptedArrayError({
        header: "Validation failed",
        toolName: "read_slices",
        items: corruptedItems,
        fallbackAdvice:
          "immediately fall back to parallel built-in read_file(StartLine, EndLine) calls.",
      }),
      isError: true,
    };
  }
  if (sliceFormatError !== null) {
    return { text: sliceFormatError, isError: true };
  }

  if (outlines.length === 0 && slices.length === 0 && symbolRequests.length === 0) {
    return {
      text: withValidationExample(
        "Error: provide at least one entry in 'outlines', 'slices', 'lineRanges', or 'symbols'.",
        TOOL_VALIDATION_EXAMPLES.read_slices,
      ),
      isError: true,
    };
  }
  if (
    outlines.length > MAX_OUTLINES ||
    slices.length + symbolRequests.length > MAX_SLICE_FILES
  ) {
    return {
      text: `Error: limits exceeded (max ${MAX_OUTLINES} outlines and ${MAX_SLICE_FILES} slice/symbol files per call).`,
      isError: true,
    };
  }

  const baseCwd = resolvePath(input.cwd || process.cwd());
  const rawMaxChars = Number(input.maxChars ?? 8_500);
  const maxChars = Number.isFinite(rawMaxChars)
    ? Math.max(1000, Math.min(DEFAULT_INLINE_MAX_BYTES, Math.trunc(rawMaxChars)))
    : 8_500;
  const maxBytes = DEFAULT_INLINE_MAX_BYTES;

  const fileCache = new Map<
    string,
    { lines: string[]; size: number; encoding: TextFileEncoding }
  >();
  async function loadLines(
    absPath: string,
  ): Promise<{ lines: string[]; size: number; encoding: TextFileEncoding }> {
    const cached = fileCache.get(absPath);
    if (cached) return cached;
    const data = await readTextFile(absPath, undefined, {
      decodeUtf16: true,
      allowLegacyEncoding: true,
    });
    const lines = data.content.replace(/\r\n/g, "\n").split("\n");
    const entry = { lines, size: data.size, encoding: data.encoding };
    fileCache.set(absPath, entry);
    return entry;
  }
  const formatEncodingTag = (encoding: TextFileEncoding): string =>
    encoding === "gb18030" ? " [encoding: gb18030 (read-only)]" : "";

  type RenderedSection =
    | { kind: "outline"; header: string; symbols: SymbolEntry[]; fullText: string }
    | { kind: "skeleton"; header: string; blocks: SkeletonBlock[]; fullText: string }
    | { kind: "static"; fullText: string };

  const sectionEntries: RenderedSection[] = [];

  // Process outlines concurrently (extract full symbols without static per-file pre-cut)
  if (outlines.length > 0) {
    const outlineResults = await Promise.all(
      outlines.map(async (rawPath): Promise<RenderedSection> => {
        const absPath = resolvePath(rawPath, baseCwd);
        const relPath =
          toPosixPath(path.relative(baseCwd, absPath)) || path.basename(absPath);
        try {
          const { lines, encoding } = await loadLines(absPath);
          const symbols = extractSymbolsFromLines(absPath, lines);
          const encodingTag = formatEncodingTag(encoding);
          if (outlineMode === "skeleton") {
            return buildSkeletonSection(relPath, absPath, lines, symbols, encodingTag);
          }
          return formatStandardOutlineSection(relPath, lines, symbols, encodingTag);
        } catch (err) {
          const heading = outlineMode === "skeleton" ? "Skeleton" : "Outline";
          return {
            kind: "static",
            fullText: `## ${heading}: ${relPath}\nERROR: ${err instanceof Error ? err.message : String(err)}`,
          };
        }
      }),
    );
    sectionEntries.push(...outlineResults);
  }

  // Process slices concurrently
  if (slices.length > 0) {
    const sliceResults = await Promise.all(
      slices.map(async (req): Promise<RenderedSection> => {
        if (!req || typeof req.path !== "string" || !req.path.trim()) {
          return {
            kind: "static",
            fullText: "## Slice: (invalid)\nERROR: 'path' must be a non-empty string",
          };
        }
        const absPath = resolvePath(req.path, baseCwd);
        const relPath =
          toPosixPath(path.relative(baseCwd, absPath)) || path.basename(absPath);

        if (!Array.isArray(req.ranges) || req.ranges.length === 0) {
          return {
            kind: "static",
            fullText: `## Slice: ${relPath}\nERROR: 'ranges' must be a non-empty array of [startLine, endLine] pairs`,
          };
        }

        try {
          const { lines, encoding } = await loadLines(absPath);
          const totalLines = lines.length;
          const blocks: string[] = [];

          for (const range of req.ranges) {
            if (!Array.isArray(range) || range.length < 2) {
              blocks.push("ERROR: each range must be [startLine, endLine]");
              continue;
            }
            const rawStart = Math.trunc(Number(range[0]));
            const rawEnd = Math.trunc(Number(range[1]));
            if (!Number.isFinite(rawStart) || !Number.isFinite(rawEnd)) {
              blocks.push(`ERROR: invalid range [${String(range[0])}, ${String(range[1])}]`);
              continue;
            }
            const start = Math.max(1, rawStart);
            const end = Math.min(totalLines, rawEnd);
            if (start > totalLines) {
              blocks.push(
                `--- L${rawStart}-L${rawEnd} (out of bounds; file has ${totalLines} lines) ---`,
              );
              continue;
            }
            if (end < start) {
              blocks.push(
                `ERROR: startLine (${rawStart}) > endLine (${rawEnd})`,
              );
              continue;
            }

            const width = String(end).length;
            const snippet: string[] = [`--- L${start}-L${end} (of ${totalLines}) ---`];
            for (let ln = start; ln <= end; ln++) {
              const num = String(ln).padStart(width, " ");
              snippet.push(`${num}: ${lines[ln - 1] ?? ""}`);
            }
            blocks.push(snippet.join("\n"));
          }

          return {
            kind: "static",
            fullText: `## Slice: ${relPath} (${totalLines} lines)${formatEncodingTag(encoding)}\n${blocks.join("\n")}`,
          };
        } catch (err) {
          return {
            kind: "static",
            fullText: `## Slice: ${relPath}\nERROR: ${err instanceof Error ? err.message : String(err)}`,
          };
        }
      }),
    );
    sectionEntries.push(...sliceResults);
  }

  const normalizeContainerName = (kind: string, rawName: string): string => {
    let name = rawName.trim();
    if (kind === "impl") {
      if (name.startsWith("<")) {
        let angle = 0;
        for (let k = 0; k < name.length; k++) {
          if (name[k] === "<") angle++;
          else if (name[k] === ">") {
            angle--;
            if (angle === 0) {
              name = name.slice(k + 1).trim();
              break;
            }
          }
        }
      }
      name = name.replace(/\s+where\b[\s\S]*$/, "").trim();
      const forMatch = /\s+for\s+([\s\S]+)$/.exec(name);
      if (forMatch?.[1]) {
        name = forMatch[1].trim();
      }
      name = name.replace(/^(?:&(?:\s*'[A-Za-z_]\w*)?(?:\s+mut\b)?\s*)+/, "").trim();
    }
    const ltIdx = name.indexOf("<");
    if (ltIdx > 0) {
      name = name.slice(0, ltIdx).trim();
    }
    return name;
  };
  const normalizeQualifiedSep = (name: string): string => name.replace(/::/g, ".");
  const CONTAINER_SYMBOL_KINDS = new Set([
    "class",
    "interface",
    "struct",
    "impl",
    "trait",
    "mod",
    "namespace",
    "module",
  ]);

  // Resolve and read requested symbol bodies concurrently
  if (symbolRequests.length > 0) {
    const symbolResults = await Promise.all(
      symbolRequests.map(async (req): Promise<RenderedSection> => {
        const absPath = resolvePath(req.path, baseCwd);
        const relPath =
          toPosixPath(path.relative(baseCwd, absPath)) || path.basename(absPath);
        try {
          const { lines, encoding } = await loadLines(absPath);
          const totalLines = lines.length;
          const allSymbols = extractSymbolsFromLines(absPath, lines);

          const qualified: Array<{
            sym: SymbolEntry;
            qualifiedName: string;
            immediateName: string;
            qualifiedNorm: string;
            immediateNorm: string;
            rawNorm: string;
          }> = [];
          const containerStack: Array<{ name: string; endLine: number; depth: number }> = [];
          for (const sym of allSymbols) {
            while (
              containerStack.length > 0 &&
              (containerStack[containerStack.length - 1]!.endLine < sym.startLine ||
                containerStack[containerStack.length - 1]!.depth >= sym.depth)
            ) {
              containerStack.pop();
            }
            const immediateParent =
              containerStack.length > 0
                ? containerStack[containerStack.length - 1]!.name
                : "";
            const fullChain = containerStack.map((c) => c.name).join(".");
            const alreadyPrefixed =
              immediateParent.length > 0 &&
              (sym.name.startsWith(`${immediateParent}.`) ||
                sym.name.startsWith(`${immediateParent}::`));
            const qualifiedName = alreadyPrefixed
              ? sym.name
              : fullChain
                ? `${fullChain}.${sym.name}`
                : sym.name;
            const immediateName = alreadyPrefixed
              ? sym.name
              : immediateParent
                ? `${immediateParent}.${sym.name}`
                : sym.name;
            qualified.push({
              sym,
              qualifiedName,
              immediateName,
              qualifiedNorm: normalizeQualifiedSep(qualifiedName),
              immediateNorm: normalizeQualifiedSep(immediateName),
              rawNorm: normalizeQualifiedSep(sym.name),
            });
            if (CONTAINER_SYMBOL_KINDS.has(sym.kind)) {
              const containerName = normalizeContainerName(sym.kind, sym.name);
              if (containerName) {
                containerStack.push({
                  name: containerName,
                  endLine: sym.endLine,
                  depth: sym.depth,
                });
              }
            }
          }

          const blocks: string[] = [];
          for (const rawQuery of req.names) {
            const q = rawQuery.trim();
            const qNorm = normalizeQualifiedSep(q);
            const qLower = q.toLowerCase();
            const qNormLower = qNorm.toLowerCase();
            let hits = qualified.filter(
              (item) =>
                item.qualifiedName === q ||
                item.immediateName === q ||
                item.sym.name === q ||
                item.qualifiedNorm === qNorm ||
                item.immediateNorm === qNorm ||
                item.rawNorm === qNorm,
            );
            if (hits.length === 0) {
              hits = qualified.filter(
                (item) =>
                  item.qualifiedName.toLowerCase() === qLower ||
                  item.immediateName.toLowerCase() === qLower ||
                  item.sym.name.toLowerCase() === qLower ||
                  item.qualifiedNorm.toLowerCase() === qNormLower ||
                  item.immediateNorm.toLowerCase() === qNormLower ||
                  item.rawNorm.toLowerCase() === qNormLower,
              );
            }
            if (hits.length === 0) {
              hits = qualified.filter(
                (item) =>
                  item.sym.detail && item.sym.detail.toLowerCase().includes(qLower),
              );
            }
            if (hits.length === 0) {
              const sample = qualified
                .slice(0, 12)
                .map((x) => `${x.qualifiedName}(L${x.sym.startLine})`)
                .join(", ");
              blocks.push(
                `--- Symbol '${q}' NOT FOUND ---\nAvailable symbols: ${sample || "(none)"}`,
              );
              continue;
            }
            const shownHits = hits.slice(0, 3);
            for (const hit of shownHits) {
              const start = Math.max(1, hit.sym.startLine);
              const end = Math.min(totalLines, hit.sym.endLine);
              const width = String(end).length;
              const detailTag = hit.sym.detail ? ` ${hit.sym.detail}` : "";
              const snippet: string[] = [
                `--- [${hit.sym.kind}] ${hit.qualifiedName}${detailTag} L${start}-L${end} (of ${totalLines}) ---`,
              ];
              for (let ln = start; ln <= end; ln++) {
                const num = String(ln).padStart(width, " ");
                snippet.push(`${num}: ${lines[ln - 1] ?? ""}`);
              }
              blocks.push(snippet.join("\n"));
            }
            if (hits.length > shownHits.length) {
              blocks.push(
                `... (+${hits.length - shownHits.length} more matches for '${q}')`,
              );
            }
          }

          return {
            kind: "static",
            fullText: `## Symbols: ${relPath} (${totalLines} lines)${formatEncodingTag(encoding)}\n${blocks.join("\n")}`,
          };
        } catch (err) {
          return {
            kind: "static",
            fullText: `## Symbols: ${relPath}\nERROR: ${err instanceof Error ? err.message : String(err)}`,
          };
        }
      }),
    );
    sectionEntries.push(...symbolResults);
  }

  const separator = "\n\n";
  const sepChars = separator.length * Math.max(0, sectionEntries.length - 1);
  const sepBytes =
    Buffer.byteLength(separator, "utf8") * Math.max(0, sectionEntries.length - 1);

  const charSizes = sectionEntries.map((s) => s.fullText.length);
  const byteSizes = sectionEntries.map((s) =>
    Buffer.byteLength(s.fullText, "utf8"),
  );
  const rawChars = charSizes.reduce((sum, n) => sum + n, 0) + sepChars;
  const rawBytes = byteSizes.reduce((sum, n) => sum + n, 0) + sepBytes;
  const isOverBudget = rawChars > maxChars || rawBytes > maxBytes;

  if (!isOverBudget) {
    return {
      text: sectionEntries.map((s) => s.fullText).join(separator),
      isError: false,
    };
  }

  const hasSlicesOrSymbols = slices.length > 0 || symbolRequests.length > 0;
  const isMultiFileOutline = outlines.length > 1;
  const maxPossibleFooter = hasSlicesOrSymbols
    ? isMultiFileOutline
      ? `${formatOutlineTruncationFooter(outlines.length, outlines.length, outlineMode, true)}${SLICE_TRUNCATION_TIP}`
      : SLICE_TRUNCATION_TIP
    : isMultiFileOutline
      ? formatOutlineTruncationFooter(outlines.length, outlines.length, outlineMode)
      : null;

  const canReserveFooter =
    maxPossibleFooter !== null &&
    maxChars > maxPossibleFooter.length + 200 &&
    maxBytes > Buffer.byteLength(maxPossibleFooter, "utf8") + 200;
  const reservedChars = canReserveFooter ? maxPossibleFooter.length : 0;
  const reservedBytes = canReserveFooter
    ? Buffer.byteLength(maxPossibleFooter, "utf8")
    : 0;
  const bodyMaxChars = maxChars - reservedChars;
  const bodyMaxBytes = maxBytes - reservedBytes;

  const availChars = Math.max(0, bodyMaxChars - sepChars);
  const availBytes = Math.max(0, bodyMaxBytes - sepBytes);
  const charBudgets = computeWaterFillBudgets(charSizes, availChars);
  const byteBudgets = computeWaterFillBudgets(byteSizes, availBytes);

  let truncatedOutlineCount = 0;
  const sections = sectionEntries.map((entry, idx) => {
    const isOutlineSection = idx < outlines.length;
    const exceedsBudget =
      charSizes[idx]! > charBudgets[idx]! || byteSizes[idx]! > byteBudgets[idx]!;
    if (entry.kind === "outline" && exceedsBudget) {
      const packed = packOutlineToBudget(
        entry.header,
        entry.symbols,
        charBudgets[idx]!,
        byteBudgets[idx]!,
      );
      if (
        isOutlineSection &&
        (packed.truncated ||
          packed.text.length > charBudgets[idx]! ||
          Buffer.byteLength(packed.text, "utf8") > byteBudgets[idx]!)
      ) {
        truncatedOutlineCount++;
      }
      return packed.text;
    }
    if (entry.kind === "skeleton" && exceedsBudget) {
      const packed = packSkeletonToBudget(
        entry.header,
        entry.blocks,
        charBudgets[idx]!,
        byteBudgets[idx]!,
      );
      if (
        isOutlineSection &&
        (packed.truncated ||
          packed.text.length > charBudgets[idx]! ||
          Buffer.byteLength(packed.text, "utf8") > byteBudgets[idx]!)
      ) {
        truncatedOutlineCount++;
      }
      return packed.text;
    }
    if (isOutlineSection && exceedsBudget) {
      truncatedOutlineCount++;
    }
    return entry.fullText;
  });

  const body = fitSectionsToByteBudget(
    sections,
    bodyMaxChars,
    bodyMaxBytes,
    separator,
  );

  let actualFooter = "";
  if (canReserveFooter) {
    if (hasSlicesOrSymbols) {
      actualFooter =
        isMultiFileOutline && truncatedOutlineCount > 0
          ? `${formatOutlineTruncationFooter(truncatedOutlineCount, outlines.length, outlineMode, true)}${SLICE_TRUNCATION_TIP}`
          : SLICE_TRUNCATION_TIP;
    } else if (isMultiFileOutline && truncatedOutlineCount > 0) {
      actualFooter = formatOutlineTruncationFooter(
        truncatedOutlineCount,
        outlines.length,
        outlineMode,
      );
    }
  }

  if (
    actualFooter &&
    body.length + actualFooter.length <= maxChars &&
    Buffer.byteLength(body, "utf8") + Buffer.byteLength(actualFooter, "utf8") <= maxBytes
  ) {
    return { text: `${body}${actualFooter}`, isError: false };
  }

  return { text: body, isError: false };
}

export async function runQuickOutline(
  input: QuickOutlineInput,
): Promise<{ text: string; isError: boolean }> {
  const rawInput = input as Record<string, unknown> | undefined;
  const rawPaths =
    rawInput?.paths !== undefined
      ? rawInput.paths
      : rawInput?.outlines !== undefined
        ? rawInput.outlines
        : rawInput?.files;

  if (rawPaths === undefined) {
    return {
      text: withValidationExample(
        "Error: provide at least one file path in 'paths'.",
        TOOL_VALIDATION_EXAMPLES.quick_outline,
      ),
      isError: true,
    };
  }

  const parsedPaths = parseMaybeStringOrJsonArray(rawPaths);
  const corruptedItems: CorruptedItem[] = [];
  let firstInvalidError: string | null = null;
  if (!parsedPaths.ok) {
    if (
      parsedPaths.kind === "corrupted_literal" ||
      rawPaths === null ||
      typeof rawPaths === "boolean"
    ) {
      corruptedItems.push({
        label: "paths",
        value: parsedPaths.kind === "corrupted_literal" ? parsedPaths.value : rawPaths,
        expected: "an array of file path strings",
      });
    } else {
      firstInvalidError = withValidationExample(
        `Error: 'paths' must be an array of non-empty file path strings (${parsedPaths.detail}).`,
        TOOL_VALIDATION_EXAMPLES.quick_outline,
      );
    }
  } else {
    for (let i = 0; i < parsedPaths.value.length; i++) {
      const item = parsedPaths.value[i];
      if (item === null || typeof item === "boolean") {
        corruptedItems.push({
          label: `paths[${i}]`,
          value: item,
          expected: "a non-empty file path string",
        });
      } else if (typeof item !== "string" || !item.trim()) {
        if (firstInvalidError === null) {
          firstInvalidError = withValidationExample(
            `Error: paths[${i}] must be a non-empty file path string.`,
            TOOL_VALIDATION_EXAMPLES.quick_outline,
          );
        }
      }
    }
  }

  if (corruptedItems.length > 0) {
    return {
      text: formatCorruptedArrayError({
        header: "Validation failed",
        toolName: "quick_outline",
        items: corruptedItems,
        fallbackAdvice:
          "immediately fall back to parallel built-in read_file(StartLine, EndLine) calls.",
      }),
      isError: true,
    };
  }
  if (firstInvalidError !== null) {
    return { text: firstInvalidError, isError: true };
  }

  const paths = (parsedPaths as { ok: true; value: string[] }).value;
  if (paths.length === 0) {
    return {
      text: withValidationExample(
        "Error: provide at least one file path in 'paths'.",
        TOOL_VALIDATION_EXAMPLES.quick_outline,
      ),
      isError: true,
    };
  }
  if (paths.length > MAX_OUTLINES) {
    return {
      text: `Error: limit exceeded (max ${MAX_OUTLINES} paths per call).`,
      isError: true,
    };
  }

  const rawMode = rawInput?.mode;
  let mode: "outline" | "skeleton" = "outline";
  if (rawMode !== undefined) {
    if (rawMode !== "outline" && rawMode !== "skeleton") {
      return {
        text: withValidationExample(
          `Error: 'mode' must be "outline" or "skeleton" (got ${JSON.stringify(rawMode)}).`,
          TOOL_VALIDATION_EXAMPLES.quick_outline,
        ),
        isError: true,
      };
    }
    mode = rawMode;
  }

  return runReadSlices(
    {
      cwd: input?.cwd,
      outlines: paths,
      maxChars: input?.maxChars,
    },
    mode,
  );
}

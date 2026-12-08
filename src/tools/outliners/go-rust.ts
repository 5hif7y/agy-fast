import { findBraceBlockEnd, scanBracesOnLine } from "./brace-scanner.js";
import type { ScanState, SymbolEntry } from "./types.js";

function formatGoReceiverType(rawRecv: string): string {
  const withoutGenerics = rawRecv.replace(/\[[\s\S]*\]\s*$/, "").trim();
  const parts = withoutGenerics.split(/\s+/);
  const last = parts[parts.length - 1] ?? withoutGenerics;
  return last.replace(/^\*+/, "");
}

function findGoSpecEnd(lines: string[], startIdx: number): number {
  const state: ScanState = {
    inBlockComment: false,
    templateExprStack: [],
    inBacktick: false,
    parenDepth: 0,
  };
  let braceDepth = 0;
  let parenDepth = 0;
  const maxScan = Math.min(lines.length, startIdx + 2000);
  for (let i = startIdx; i < maxScan; i++) {
    const scan = scanBracesOnLine(lines[i]!, state, "go");
    braceDepth += scan.open - scan.close;
    parenDepth += scan.openParen - scan.closeParen;
    if (braceDepth <= 0 && parenDepth <= 0 && !state.inBlockComment && !state.inBacktick) {
      return i + 1;
    }
  }
  return startIdx + 1;
}

export function extractGoSymbols(lines: string[]): SymbolEntry[] {
  const symbols: SymbolEntry[] = [];
  const funcRe = /^func\s+(?:\(([^)]+)\)\s*)?([A-Za-z_]\w*)/;
  const typeGroupOpenRe = /^type\s*\(\s*(?:\/\/.*|\/\*.*\*\/\s*)?$/;
  const singleTypeBlockRe =
    /^type\s+([A-Za-z_]\w*(?:\[[^\]]*\])?)\s+(?:=\s*)?(struct|interface)\b/;
  const singleTypeOtherRe =
    /^type\s+([A-Za-z_]\w*(?:\[[^\]]*\])?)\s+(?:=\s*)?\S/;
  const groupedTypeSpecRe =
    /^[ \t]*([A-Za-z_]\w*(?:\[[^\]]*\])?)\s+(?:=\s*)?(?:(struct|interface)\b|(\S))/;

  const commentState: ScanState = {
    inBlockComment: false,
    templateExprStack: [],
    inBacktick: false,
  };

  let inTypeGroup = false;
  let groupParenDepth = 0;
  let groupBraceDepth = 0;

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!;
    const wasInComment = commentState.inBlockComment;
    const wasInBacktick = commentState.inBacktick;
    const parenBefore = groupParenDepth;
    const braceBefore = groupBraceDepth;

    const scan = scanBracesOnLine(line, commentState, "go");
    if (inTypeGroup) {
      groupBraceDepth = Math.max(0, groupBraceDepth + scan.open - scan.close);
      groupParenDepth = Math.max(0, groupParenDepth + scan.openParen - scan.closeParen);
    }

    if (wasInComment || wasInBacktick) {
      if (inTypeGroup && groupParenDepth === 0) inTypeGroup = false;
      continue;
    }

    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith("//") || trimmed.startsWith("/*")) {
      if (inTypeGroup && groupParenDepth === 0) inTypeGroup = false;
      continue;
    }

    if (inTypeGroup) {
      if (parenBefore === 1 && braceBefore === 0 && !trimmed.startsWith(")")) {
        const gm = groupedTypeSpecRe.exec(line);
        if (gm && gm[1]) {
          const kind = gm[2] ?? "type";
          const endLine = gm[2]
            ? findBraceBlockEnd(lines, i, "go")
            : findGoSpecEnd(lines, i);
          symbols.push({
            kind,
            name: gm[1],
            startLine: i + 1,
            endLine,
            depth: 0,
          });
        }
      }
      if (groupParenDepth === 0) {
        inTypeGroup = false;
      }
      continue;
    }

    if (typeGroupOpenRe.test(trimmed)) {
      inTypeGroup = true;
      groupParenDepth = Math.max(1, scan.openParen - scan.closeParen);
      groupBraceDepth = Math.max(0, scan.open - scan.close);
      if (groupParenDepth === 0) inTypeGroup = false;
      continue;
    }

    const fm = funcRe.exec(line);
    if (fm && fm[2]) {
      const recv = fm[1]?.trim();
      const recvType = recv ? formatGoReceiverType(recv) : "";
      const name = recvType ? `${recvType}.${fm[2]}` : fm[2];
      symbols.push({
        kind: recv ? "method" : "function",
        name,
        startLine: i + 1,
        endLine: findBraceBlockEnd(lines, i, "go"),
        depth: 0,
      });
      continue;
    }

    const tm = singleTypeBlockRe.exec(line);
    if (tm && tm[1] && tm[2]) {
      symbols.push({
        kind: tm[2],
        name: tm[1],
        startLine: i + 1,
        endLine: findBraceBlockEnd(lines, i, "go"),
        depth: 0,
      });
      continue;
    }

    const to = singleTypeOtherRe.exec(line);
    if (to && to[1]) {
      symbols.push({
        kind: "type",
        name: to[1],
        startLine: i + 1,
        endLine: findGoSpecEnd(lines, i),
        depth: 0,
      });
    }
  }
  return symbols;
}

export function extractRustSymbols(lines: string[]): SymbolEntry[] {
  const symbols: SymbolEntry[] = [];
  const re =
    /^([ \t]*)(?:pub(?:\([^)]*\))?\s+)?(?:(?:async|unsafe|const|extern(?:\s+"[^"]*")?)\s+)*(fn|struct|enum|trait|impl|mod)(?:\s+|\s*(?=<))([A-Za-z_<][\w:<>,+'&\s]*?)(?:\s*[\({;]|$)/;
  const commentState: ScanState = {
    inBlockComment: false,
    templateExprStack: [],
    inBacktick: false,
  };

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!;
    const wasInComment = commentState.inBlockComment;
    const wasInRaw = (commentState.rustRawHashes ?? -1) >= 0;
    scanBracesOnLine(line, commentState, "rust");
    if (wasInComment || wasInRaw) continue;

    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith("//") || trimmed.startsWith("/*")) {
      continue;
    }
    const m = re.exec(line);
    if (!m || !m[2] || !m[3]) continue;
    const indent = m[1]!.length;
    if (indent > 4) continue;
    symbols.push({
      kind: m[2],
      name: m[3].trim(),
      startLine: i + 1,
      endLine: findBraceBlockEnd(lines, i, "rust"),
      depth: indent > 0 ? 1 : 0,
    });
  }
  return symbols;
}

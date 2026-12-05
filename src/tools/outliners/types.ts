export interface SymbolEntry {
  kind: string;
  name: string;
  startLine: number;
  endLine: number;
  depth: number;
  detail?: string;
}

export type BraceLang = "js" | "c" | "go" | "rust" | "shell" | "json" | "css";

export interface ScanState {
  inBlockComment: boolean;
  templateExprStack: number[]; // tracks open `{` depth inside `${...}` of nested template strings
  inBacktick: boolean;
  parenDepth?: number;
  rustRawHashes?: number;
}

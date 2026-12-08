import path from "node:path";
import { extractCLikeSymbols, type CLikeDialect } from "./c-like.js";
import {
  extractDockerfileSymbols,
  extractGraphqlSymbols,
  extractProtoSymbols,
  extractShellSymbols,
  extractTerraformSymbols,
} from "./devops-schema.js";
import { extractGdScriptSymbols } from "./gdscript.js";
import { extractGoSymbols, extractRustSymbols } from "./go-rust.js";
import {
  extractAstroSymbols,
  extractCssSymbols,
  extractHtmlSymbols,
  extractSfcSymbols,
} from "./markup-sfc.js";
import { extractPythonSymbols } from "./python.js";
import {
  buildSkeletonSection,
  formatStandardOutlineSection,
  formatSymbolLine,
  packSkeletonToBudget,
  type BuiltSkeletonSection,
  type SkeletonBlock,
} from "./skeleton.js";
import { extractSqlSymbols } from "./sql.js";
import { extractTsJsSymbols } from "./ts-js.js";
import type { SymbolEntry } from "./types.js";
import { extractJsonYamlSymbols, extractMarkdownSymbols } from "./yaml.js";

export type { SymbolEntry } from "./types.js";
export {
  buildSkeletonSection,
  formatStandardOutlineSection,
  formatSymbolLine,
  packSkeletonToBudget,
  type BuiltSkeletonSection,
  type SkeletonBlock,
};

function cLikeDialectForExt(ext: string): CLikeDialect {
  switch (ext) {
    case ".cs":
      return "csharp";
    case ".java":
      return "java";
    case ".kt":
    case ".kts":
      return "kotlin";
    case ".swift":
      return "swift";
    default:
      return "c-cpp";
  }
}

export function extractSymbolsFromLines(filePath: string, lines: string[]): SymbolEntry[] {
  const base = path.basename(filePath).toLowerCase();
  const ext = path.extname(filePath).toLowerCase();

  if (
    base === "dockerfile" ||
    base.startsWith("dockerfile.") ||
    base === "containerfile" ||
    base.startsWith("containerfile.") ||
    ext === ".dockerfile" ||
    ext === ".containerfile"
  ) {
    return extractDockerfileSymbols(lines);
  }

  switch (ext) {
    case ".ts":
    case ".tsx":
    case ".mts":
    case ".cts":
    case ".js":
    case ".jsx":
    case ".mjs":
    case ".cjs":
      return extractTsJsSymbols(lines);
    case ".html":
    case ".htm":
      return extractHtmlSymbols(lines);
    case ".vue":
      return extractSfcSymbols(lines, "vue");
    case ".svelte":
      return extractSfcSymbols(lines, "svelte");
    case ".astro":
      return extractAstroSymbols(lines);
    case ".css":
    case ".scss":
    case ".less":
    case ".pcss":
      return extractCssSymbols(lines);
    case ".py":
    case ".pyi":
      return extractPythonSymbols(lines);
    case ".gd":
      return extractGdScriptSymbols(lines);
    case ".go":
      return extractGoSymbols(lines);
    case ".rs":
      return extractRustSymbols(lines);
    case ".java":
    case ".kt":
    case ".kts":
    case ".cs":
    case ".swift":
    case ".c":
    case ".cc":
    case ".cpp":
    case ".cxx":
    case ".h":
    case ".hh":
    case ".hpp":
    case ".hxx":
      return extractCLikeSymbols(lines, cLikeDialectForExt(ext));
    case ".sh":
    case ".bash":
    case ".zsh":
      return extractShellSymbols(lines);
    case ".md":
    case ".mdx":
      return extractMarkdownSymbols(lines);
    case ".json":
      return extractJsonYamlSymbols(lines, true);
    case ".yaml":
    case ".yml":
      return extractJsonYamlSymbols(lines, false);
    case ".sql":
      return extractSqlSymbols(lines);
    case ".proto":
      return extractProtoSymbols(lines);
    case ".graphql":
    case ".gql":
    case ".graphqls":
      return extractGraphqlSymbols(lines);
    case ".tf":
    case ".tfvars":
    case ".hcl":
      return extractTerraformSymbols(lines);
    default:
      return extractTsJsSymbols(lines);
  }
}

export function extractSymbols(filePath: string, content: string): SymbolEntry[] {
  const normalized = content.startsWith("\uFEFF") ? content.slice(1) : content;
  const lines = normalized.replace(/\r\n/g, "\n").split("\n");
  return extractSymbolsFromLines(filePath, lines);
}

export function extractSkeleton(filePath: string, content: string): string {
  const normalized = content.startsWith("\uFEFF") ? content.slice(1) : content;
  const lines = normalized.replace(/\r\n/g, "\n").split("\n");
  const symbols = extractSymbolsFromLines(filePath, lines);
  const relPath = filePath.replace(/\\/g, "/");
  return buildSkeletonSection(relPath, filePath, lines, symbols).fullText;
}

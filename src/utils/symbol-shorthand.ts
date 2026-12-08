/**
 * Shared path/symbol split helper for `read_slices.symbols` shorthand specs
 * (`path::sym1,sym2` or `path#sym`). Kept dependency-free so `read-slices.ts`,
 * `mcp-server-core.ts`, and `benchmark-core.ts` stay 100% in sync without
 * pulling extra modules into `dist/benchmark.mjs`.
 */
export function splitSymbolShorthandSpec(
  raw: string,
): { filePath: string; namesPart: string } | null {
  const trimmed = raw.trim();
  if (!trimmed) return null;

  const sepIdx = trimmed.indexOf("::");
  let splitAt = -1;
  let sepLen = 0;

  if (sepIdx !== -1) {
    const hashBeforeSep = trimmed.lastIndexOf("#", sepIdx - 1);
    const lastSlashBeforeSep = Math.max(
      trimmed.lastIndexOf("/", sepIdx - 1),
      trimmed.lastIndexOf("\\", sepIdx - 1),
    );
    if (hashBeforeSep >= 0 && hashBeforeSep > lastSlashBeforeSep) {
      const between = trimmed.slice(hashBeforeSep + 1, sepIdx).trim();
      const baseBeforeHash = trimmed.slice(lastSlashBeforeSep + 1, hashBeforeSep);
      const betweenStartsLikeIdent = /^[A-Za-z_$]/.test(between);
      const betweenHasDot = between.includes(".");
      const baseHasDot = baseBeforeHash.includes(".");
      if (betweenStartsLikeIdent && (!betweenHasDot || baseHasDot)) {
        splitAt = hashBeforeSep;
        sepLen = 1;
      } else {
        splitAt = sepIdx;
        sepLen = 2;
      }
    } else {
      splitAt = sepIdx;
      sepLen = 2;
    }
  } else {
    const hashIdx = trimmed.lastIndexOf("#");
    if (hashIdx >= 0) {
      splitAt = hashIdx;
      sepLen = 1;
    }
  }

  if (splitAt <= 0) return null;
  const filePath = trimmed.slice(0, splitAt).trim();
  if (!filePath) return null;
  return {
    filePath,
    namesPart: trimmed.slice(splitAt + sepLen),
  };
}

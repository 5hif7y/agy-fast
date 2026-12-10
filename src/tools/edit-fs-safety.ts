import { promises as fs } from "node:fs";
import path from "node:path";
import { detectUtf16Bom, isLikelyBinary } from "../utils/fs-utils.js";
import {
  DEFAULT_INLINE_MAX_BYTES,
  fitSectionsToByteBudget,
  truncateWithByteNotice,
} from "../utils/output-filter.js";

export interface PlannedWrite {
  absPath: string;
  writeTargetPath: string;
  relPath: string;
  existed: boolean;
  originalBuffer: Buffer | null;
  originalMode: number | null;
  originalSymlinkTarget?: string | null;
  newContent: string;
  hunkCount: number;
  lineDelta: number;
  created: boolean;
  isNoOp: boolean;
  shiftedHunks?: string[];
  diffText?: string;
}

const OVERWRITE_HEADER_PEEK_BYTES = 8192;

async function readFileHeaderBytes(
  filePath: string,
  maxBytes = OVERWRITE_HEADER_PEEK_BYTES,
): Promise<Buffer> {
  const fh = await fs.open(filePath, "r");
  try {
    const buf = Buffer.allocUnsafe(maxBytes);
    const { bytesRead } = await fh.read(buf, 0, maxBytes, 0);
    return buf.subarray(0, bytesRead);
  } finally {
    await fh.close();
  }
}

function classifyNonTextOverwriteBuffer(
  buf: Buffer,
  relPath: string,
): string | null {
  const utf16Bom = detectUtf16Bom(buf);
  if (utf16Bom) {
    return `${relPath}: UTF-16 encoded file is not supported (convert to UTF-8 first) [${utf16Bom}]`;
  }
  if (isLikelyBinary(buf)) {
    return `${relPath}: Cannot overwrite binary file with text content`;
  }
  return null;
}

export async function readOverwriteOriginal(
  writeTargetPath: string,
  size: number,
  relPath: string,
): Promise<{ ok: true; buffer: Buffer } | { ok: false; error: string }> {
  if (size > OVERWRITE_HEADER_PEEK_BYTES) {
    const header = await readFileHeaderBytes(writeTargetPath, OVERWRITE_HEADER_PEEK_BYTES);
    const nonTextErr = classifyNonTextOverwriteBuffer(header, relPath);
    if (nonTextErr) {
      return { ok: false, error: nonTextErr };
    }
  }
  const buffer = await fs.readFile(writeTargetPath);
  const nonTextErr = classifyNonTextOverwriteBuffer(buffer, relPath);
  if (nonTextErr) {
    return { ok: false, error: nonTextErr };
  }
  return { ok: true, buffer };
}

/**
 * Returns true if any path segment targets Git internal metadata (`.git`).
 * Matches case-insensitively across all platforms (including WSL/case-insensitive mounts)
 * and strips Win32 NTFS ADS suffixes (`:stream`) and trailing dots/spaces on Windows,
 * while never blocking `.gitignore`, `.github`, `.gitattributes`, `.gitmodules`,
 * `.gitkeep`, or names like `repo.git`.
 */
export function isGitInternalPath(
  filePath: string,
  platform: NodeJS.Platform = process.platform,
): boolean {
  const segments = filePath.split(/[\\/]+/);
  for (const rawSeg of segments) {
    if (!rawSeg) continue;
    let seg = rawSeg.toLowerCase();
    if (platform === "win32") {
      seg = seg
        .replace(/[. ]+$/, "")
        .replace(/:.*$/, "")
        .replace(/[. ]+$/, "");
    }
    if (seg === ".git") {
      return true;
    }
  }
  return false;
}

export function isPathWithinDir(
  targetPath: string,
  baseDir: string,
  platform: NodeJS.Platform = process.platform,
): boolean {
  const pathMod = platform === "win32" ? path.win32 : path.posix;
  const normBase =
    platform === "win32"
      ? pathMod.resolve(baseDir).toLowerCase()
      : pathMod.resolve(baseDir);
  const normTarget =
    platform === "win32"
      ? pathMod.resolve(targetPath).toLowerCase()
      : pathMod.resolve(targetPath);
  const rel = pathMod.relative(normBase, normTarget);
  if (rel === "") {
    return true;
  }
  return rel !== ".." && !rel.startsWith(`..${pathMod.sep}`) && !pathMod.isAbsolute(rel);
}

export function isOutsideCwdWriteAllowed(env: NodeJS.ProcessEnv = process.env): boolean {
  let raw: string | undefined;
  if (process.platform === "win32") {
    for (const [key, value] of Object.entries(env)) {
      if (key.toUpperCase() === "AGY_FAST_ALLOW_OUTSIDE_CWD") {
        raw = value;
        break;
      }
    }
  } else {
    raw = env.AGY_FAST_ALLOW_OUTSIDE_CWD;
  }
  const norm = (raw ?? "").trim().toLowerCase();
  return norm === "1" || norm === "true" || norm === "yes" || norm === "on";
}

export async function canonicalizeTargetPath(absPath: string): Promise<string> {
  try {
    return await fs.realpath(absPath);
  } catch {
    // Walk up to the nearest existing ancestor so symlinks such as
    // `sym_dir/new_sub/file.ts` or `sym_git/new_sub/hook` deduplicate and
    // trigger path-safety checks cleanly.
    const trailingSegments: string[] = [];
    let current = absPath;
    while (true) {
      const parent = path.dirname(current);
      if (parent === current) {
        return absPath;
      }
      trailingSegments.push(path.basename(current));
      current = parent;
      try {
        const realAncestor = await fs.realpath(current);
        return path.join(realAncestor, ...trailingSegments.reverse());
      } catch {
        // Continue walking up to an existing ancestor
      }
    }
  }
}

export function formatErrorBulletsWithinBytes(
  heading: string,
  errors: string[],
  maxBytes: number,
): string {
  const full = `${heading}\n- ${errors.join("\n- ")}`;
  if (Buffer.byteLength(full, "utf8") <= maxBytes) {
    return full;
  }
  const headingPrefix = `${heading}\n`;
  const availBytes = maxBytes - Buffer.byteLength(headingPrefix, "utf8");
  if (availBytes <= 64 || errors.length <= 1) {
    return truncateWithByteNotice(full, maxBytes);
  }
  const fittedBullets = fitSectionsToByteBudget(
    errors.map((e) => `- ${e}`),
    availBytes,
    availBytes,
    "\n",
  );
  const assembled = `${headingPrefix}${fittedBullets}`;
  return Buffer.byteLength(assembled, "utf8") <= maxBytes
    ? assembled
    : truncateWithByteNotice(assembled, maxBytes);
}

async function findMissingAncestorDirs(dir: string): Promise<string[]> {
  const missing: string[] = [];
  let current = path.resolve(dir);
  while (true) {
    try {
      await fs.lstat(current);
      break;
    } catch (err) {
      if ((err as NodeJS.ErrnoException)?.code !== "ENOENT") {
        break;
      }
      missing.push(current);
      const parent = path.dirname(current);
      if (parent === current) break;
      current = parent;
    }
  }
  return missing;
}

// Serialize commits only within this Node/MCP process. Separate CLI processes
// still validate snapshots but do not share this in-memory lock.
let pendingEditCommit = Promise.resolve();

export async function commitPlannedWrites(plans: PlannedWrite[]): Promise<void> {
  const previous = pendingEditCommit;
  let release!: () => void;
  pendingEditCommit = new Promise<void>((resolve) => {
    release = resolve;
  });
  await previous;
  try {
    // Validate snapshots before writing any file. A queued edit may have been
    // planned against content that an earlier request has since changed.
    for (const plan of plans) {
      if (plan.isNoOp) continue;
      const target = plan.writeTargetPath;
      const current = await fs.lstat(target).catch((err: NodeJS.ErrnoException) => {
        if (err.code === "ENOENT") return null;
        throw err;
      });
      let matches = false;
      if (plan.originalSymlinkTarget !== null && plan.originalSymlinkTarget !== undefined) {
        matches = current?.isSymbolicLink() === true &&
          await fs.readlink(target) === plan.originalSymlinkTarget;
      } else if (!plan.existed) {
        matches = current === null;
      } else if (current?.isFile() && plan.originalBuffer !== null) {
        matches = current.size === plan.originalBuffer.length &&
          (await fs.readFile(target)).equals(plan.originalBuffer);
      }
      if (!matches) {
        throw new Error(`Edit conflict: ${plan.relPath} changed after planning; re-read and retry`);
      }
    }
    await writePlannedFiles(plans);
  } finally {
    release();
  }
}

async function writePlannedFiles(plans: PlannedWrite[]): Promise<void> {
  const written: PlannedWrite[] = [];
  const createdDirs: string[] = [];
  const createdDirSet = new Set<string>();

  try {
    for (const plan of plans) {
      if (plan.isNoOp) continue;
      const target = plan.writeTargetPath;
      const dir = path.dirname(target);
      const missingDirs = await findMissingAncestorDirs(dir);
      for (let i = missingDirs.length - 1; i >= 0; i--) {
        const d = missingDirs[i]!;
        if (!createdDirSet.has(d)) {
          createdDirSet.add(d);
          createdDirs.push(d);
        }
      }
      await fs.mkdir(dir, { recursive: true });
      const tmpPath = path.join(
        dir,
        `.agy-tmp-${process.pid}-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`,
      );
      try {
        await fs.writeFile(tmpPath, plan.newContent, "utf8");
        if (plan.originalMode !== null && process.platform !== "win32") {
          await fs.chmod(tmpPath, plan.originalMode);
        }
      } catch (tmpErr) {
        try {
          await fs.unlink(tmpPath);
        } catch {
          // ignore cleanup failure
        }
        throw tmpErr;
      }

      try {
        await fs.rename(tmpPath, target);
        written.push(plan);
      } catch (renameErr) {
        // Fallback if rename across filesystems or directory permissions fails
        try {
          await fs.unlink(tmpPath);
        } catch {
          // ignore cleanup failure
        }
        // An earlier plan may have created this target as a parent directory.
        // Do not attempt a direct file write or unlink it as a file on rollback.
        if (createdDirSet.has(target)) throw renameErr;
        written.push(plan);
        if (plan.originalSymlinkTarget) {
          // Replace dangling symlink itself instead of following it on fallback write
          try {
            await fs.unlink(target);
          } catch {
            // ignore unlink failure
          }
        }
        await fs.writeFile(target, plan.newContent, "utf8");
        if (plan.originalMode !== null && process.platform !== "win32") {
          try {
            await fs.chmod(target, plan.originalMode);
          } catch {
            // ignore chmod failure on unsupported filesystems
          }
        }
        void renameErr;
      }
    }
  } catch (err) {
    const rollbackFailures: string[] = [];
    // Rollback all previously written files
    for (let i = written.length - 1; i >= 0; i--) {
      const item = written[i]!;
      const target = item.writeTargetPath;
      try {
        if (item.originalSymlinkTarget) {
          await fs.unlink(target).catch(() => {});
          await fs.symlink(item.originalSymlinkTarget, target);
        } else if (item.existed && item.originalBuffer !== null) {
          await fs.writeFile(target, item.originalBuffer);
          if (item.originalMode !== null && process.platform !== "win32") {
            await fs.chmod(target, item.originalMode);
          }
        } else if (!item.existed) {
          await fs.unlink(target).catch((unlinkErr: NodeJS.ErrnoException) => {
            if (unlinkErr.code !== "ENOENT") throw unlinkErr;
          });
        }
      } catch (rollbackErr) {
        rollbackFailures.push(`${item.relPath}: ${rollbackErr instanceof Error ? rollbackErr.message : String(rollbackErr)}`);
      }
    }
    // Best-effort remove newly created parent directories deepest-first (rmdir never removes non-empty dirs)
    for (let i = createdDirs.length - 1; i >= 0; i--) {
      try {
        await fs.rmdir(createdDirs[i]!);
      } catch (cleanupErr) {
        if ((cleanupErr as NodeJS.ErrnoException).code !== "ENOENT") {
          rollbackFailures.push(`${createdDirs[i]}: ${cleanupErr instanceof Error ? cleanupErr.message : String(cleanupErr)}`);
        }
      }
    }
    const message = err instanceof Error ? err.message : String(err);
    if (rollbackFailures.length > 0) {
      throw new Error(formatErrorBulletsWithinBytes(
        "Write failed (rollback incomplete; inspect affected files before retrying):",
        [`Original write error: ${message}`, ...rollbackFailures],
        DEFAULT_INLINE_MAX_BYTES,
      ));
    }
    throw new Error(`Write failed (changes rolled back): ${message}`);
  }
}

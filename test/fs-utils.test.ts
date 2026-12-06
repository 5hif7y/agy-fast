import assert from "node:assert/strict";
import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import {
  NonUtf8FileError,
  decodeTextBuffer,
  readTextFile,
  walkFiles,
  type WalkDirEntry,
} from "../src/utils/fs-utils.js";

type ReaddirFn = (...args: unknown[]) => Promise<unknown>;

function instrumentReaddir(
  hook?: (dirPath: string) => number | Promise<void> | void,
): {
  getCalls: () => number;
  getVisitedPaths: () => string[];
  getInFlight: () => number;
  getMaxInFlight: () => number;
  reset: () => void;
  restore: () => void;
} {
  const origReaddir = fs.readdir as ReaddirFn;
  let calls = 0;
  let visitedPaths: string[] = [];
  let inFlight = 0;
  let maxInFlight = 0;

  (fs as unknown as { readdir: ReaddirFn }).readdir = async (...args: unknown[]) => {
    const dirPath = String(args[0]);
    calls++;
    visitedPaths.push(dirPath);
    inFlight++;
    if (inFlight > maxInFlight) maxInFlight = inFlight;
    try {
      if (hook) {
        const res = hook(dirPath);
        if (typeof res === "number" && res > 0) {
          await new Promise((r) => setTimeout(r, res));
        } else if (res && typeof (res as Promise<void>).then === "function") {
          await res;
        }
      }
      return await origReaddir(...args);
    } finally {
      inFlight--;
    }
  };

  return {
    getCalls: () => calls,
    getVisitedPaths: () => visitedPaths,
    getInFlight: () => inFlight,
    getMaxInFlight: () => maxInFlight,
    reset: () => {
      calls = 0;
      visitedPaths = [];
      maxInFlight = 0;
    },
    restore: () => {
      (fs as unknown as { readdir: ReaddirFn }).readdir = origReaddir;
    },
  };
}

describe("walkFiles budget & concurrency invariants", () => {
  it("preserves files from scanned sibling directories when maxDirs is hit in a sibling batch", async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), "agy-fast-fsutils-maxdirs-"));
    try {
      for (let i = 0; i < 8; i++) {
        const sub = path.join(root, `d${i}`);
        await fs.mkdir(sub, { recursive: true });
        await fs.writeFile(path.join(sub, "z.ts"), `export const z = ${i};\n`, "utf8");
        await fs.writeFile(path.join(sub, "a.ts"), `export const a = ${i};\n`, "utf8");
      }

      const spy = instrumentReaddir();
      try {
        // Root counts as dir #1; d0..d3 are dirs #2..#5; d4 exceeds maxDirs: 5.
        const res = await walkFiles(root, { maxDirs: 5 });
        assert.deepEqual(res.files, [
          "d0/a.ts",
          "d0/z.ts",
          "d1/a.ts",
          "d1/z.ts",
          "d2/a.ts",
          "d2/z.ts",
          "d3/a.ts",
          "d3/z.ts",
        ]);
        assert.equal(res.truncated, true);
        assert.equal(res.dirsTruncated, true);
        assert.equal(res.timedOut, undefined);
        assert.equal(spy.getCalls(), 5);
        assert.equal(spy.getInFlight(), 0);
      } finally {
        spy.restore();
      }

      // Larger flat tree where concurrent sibling prefetch (batchSize > 1) is active
      // before tapering down to the exact maxDirs boundary.
      const wideRoot = path.join(root, "wide");
      for (let i = 0; i < 90; i++) {
        const sub = path.join(wideRoot, `d${String(i).padStart(2, "0")}`);
        await fs.mkdir(sub, { recursive: true });
        await fs.writeFile(path.join(sub, "f.ts"), `export const n = ${i};\n`, "utf8");
      }

      const wideSpy = instrumentReaddir(() => 2);
      try {
        const res = await walkFiles(wideRoot, { maxDirs: 70 });
        const expected = Array.from(
          { length: 69 },
          (_, i) => `d${String(i).padStart(2, "0")}/f.ts`,
        );
        assert.deepEqual(res.files, expected);
        assert.equal(res.truncated, true);
        assert.equal(res.dirsTruncated, true);
        assert.equal(wideSpy.getCalls(), 70);
        assert.ok(
          wideSpy.getMaxInFlight() > 1 && wideSpy.getMaxInFlight() <= 16,
          `Expected concurrent prefetching in (1, 16], got ${wideSpy.getMaxInFlight()}`,
        );
        assert.equal(wideSpy.getInFlight(), 0);
      } finally {
        wideSpy.restore();
      }
    } finally {
      await fs.rm(root, { recursive: true, force: true });
    }
  });

  it("handles exact maxDirs boundaries without false truncation across flat, nested, and maxDepth trees", async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), "agy-fast-fsutils-exactdirs-"));
    try {
      await fs.writeFile(path.join(root, "root.ts"), "export const r = 0;\n", "utf8");
      for (const name of ["c", "a", "b"]) {
        const sub = path.join(root, name);
        await fs.mkdir(sub, { recursive: true });
        await fs.writeFile(path.join(sub, `${name}.ts`), `export const ${name} = 1;\n`, "utf8");
      }
      // Ignored and hidden directories must not consume maxDirs quota
      await fs.mkdir(path.join(root, "node_modules", "pkg"), { recursive: true });
      await fs.writeFile(path.join(root, "node_modules", "pkg", "x.ts"), "x\n", "utf8");
      await fs.mkdir(path.join(root, ".hidden"), { recursive: true });
      await fs.writeFile(path.join(root, ".hidden", "h.ts"), "h\n", "utf8");

      // Exact fit: root + a + b + c = 4 directories
      const exact = await walkFiles(root, { maxDirs: 4 });
      assert.deepEqual(exact.files, ["root.ts", "a/a.ts", "b/b.ts", "c/c.ts"]);
      assert.equal(exact.truncated, false);
      assert.equal(exact.dirsTruncated, undefined);

      // One fewer: root + a + b = 3 directories; c is skipped
      const under = await walkFiles(root, { maxDirs: 3 });
      assert.deepEqual(under.files, ["root.ts", "a/a.ts", "b/b.ts"]);
      assert.equal(under.truncated, true);
      assert.equal(under.dirsTruncated, true);

      // maxDirs: 1 with maxDepth: 0 -> only root is reachable -> NOT truncated
      const depthZero = await walkFiles(root, { maxDirs: 1, maxDepth: 0 });
      assert.deepEqual(depthZero.files, ["root.ts"]);
      assert.equal(depthZero.truncated, false);
      assert.equal(depthZero.dirsTruncated, undefined);

      // maxDirs: 1 with reachable subdirs -> root file preserved, dirsTruncated: true
      const rootOnlyCap = await walkFiles(root, { maxDirs: 1 });
      assert.deepEqual(rootOnlyCap.files, ["root.ts"]);
      assert.equal(rootOnlyCap.truncated, true);
      assert.equal(rootOnlyCap.dirsTruncated, true);

      // Leaf root (0 subdirs) with maxDirs: 1 -> NOT truncated
      const leafRoot = path.join(root, "a");
      const leafExact = await walkFiles(leafRoot, { maxDirs: 1 });
      assert.deepEqual(leafExact.files, ["a.ts"]);
      assert.equal(leafExact.truncated, false);
      assert.equal(leafExact.dirsTruncated, undefined);
    } finally {
      await fs.rm(root, { recursive: true, force: true });
    }
  });

  it("maintains strict deterministic lexicographical DFS order and bounded visitedDirs on nested trees with tight and large maxDirs", async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), "agy-fast-fsutils-nested-"));
    try {
      // Tree with deep first branch + 7 sibling dirs:
      // root (#1) -> d0 (#2) -> d0/sub (#3) -> d0/sub/deeper (#4) -> d1 (#5) -> d2 (#6) ...
      await fs.mkdir(path.join(root, "d0", "sub", "deeper"), { recursive: true });
      await fs.writeFile(path.join(root, "d0", "a.ts"), "1\n", "utf8");
      await fs.writeFile(path.join(root, "d0", "sub", "deep.ts"), "2\n", "utf8");
      await fs.writeFile(path.join(root, "d0", "sub", "deeper", "leaf.ts"), "3\n", "utf8");
      for (let i = 1; i < 8; i++) {
        const sub = path.join(root, `d${i}`);
        await fs.mkdir(sub, { recursive: true });
        await fs.writeFile(path.join(sub, "f.ts"), `${i}\n`, "utf8");
      }

      const spy = instrumentReaddir();
      try {
        const cap3 = await walkFiles(root, { maxDirs: 3 });
        assert.deepEqual(cap3.files, ["d0/a.ts", "d0/sub/deep.ts"]);
        assert.equal(cap3.truncated, true);
        assert.equal(cap3.dirsTruncated, true);
        assert.equal(spy.getCalls(), 3);
        assert.equal(spy.getInFlight(), 0);

        spy.reset();
        const cap5 = await walkFiles(root, { maxDirs: 5 });
        assert.deepEqual(cap5.files, [
          "d0/a.ts",
          "d0/sub/deep.ts",
          "d0/sub/deeper/leaf.ts",
          "d1/f.ts",
        ]);
        assert.equal(cap5.truncated, true);
        assert.equal(cap5.dirsTruncated, true);
        assert.equal(spy.getCalls(), 5);
        assert.equal(spy.getInFlight(), 0);
      } finally {
        spy.restore();
      }

      // Larger multi-level tree (100 dirs total) exercising concurrent sibling
      // prefetching at root while d0 has a large nested subtree.
      const bigRoot = await fs.mkdtemp(path.join(os.tmpdir(), "agy-fast-fsutils-bignested-"));
      try {
        // 1 (bigRoot) + 1 (d0) + 90 (d0/s00..s89) + 8 (d1..d8) = 100 dirs
        await fs.mkdir(path.join(bigRoot, "d0"), { recursive: true });
        await fs.writeFile(path.join(bigRoot, "d0", "top.ts"), "0\n", "utf8");
        for (let i = 0; i < 90; i++) {
          const sub = path.join(bigRoot, "d0", `s${String(i).padStart(2, "0")}`);
          await fs.mkdir(sub, { recursive: true });
          await fs.writeFile(path.join(sub, "item.ts"), `${i}\n`, "utf8");
        }
        for (let i = 1; i <= 8; i++) {
          const sub = path.join(bigRoot, `d${i}`);
          await fs.mkdir(sub, { recursive: true });
          await fs.writeFile(path.join(sub, "sib.ts"), `${i}\n`, "utf8");
        }

        const full = await walkFiles(bigRoot);
        assert.equal(full.truncated, false);
        assert.equal(full.files.length, 99);

        // Exact 100-dir boundary succeeds with zero false truncation even with prefetching
        const exact100 = await walkFiles(bigRoot, { maxDirs: 100 });
        assert.deepEqual(exact100.files, full.files);
        assert.equal(exact100.truncated, false);
        assert.equal(exact100.dirsTruncated, undefined);

        // Tight cap inside concurrent prefetch zone must stay a contiguous DFS prefix
        // with zero DFS holes (never skipping d0/s* while emitting d1..d8).
        const bigSpy = instrumentReaddir();
        try {
          const cap70 = await walkFiles(bigRoot, { maxDirs: 70 });
          assert.equal(cap70.truncated, true);
          assert.equal(cap70.dirsTruncated, true);
          assert.ok(bigSpy.getCalls() <= 70, `Expected <= 70 readdir calls, got ${bigSpy.getCalls()}`);
          assert.equal(bigSpy.getInFlight(), 0);
          assert.ok(cap70.files.length >= 60, `Expected >= 60 files preserved, got ${cap70.files.length}`);
          assert.deepEqual(
            cap70.files,
            full.files.slice(0, cap70.files.length),
            "Truncated result must remain an exact contiguous lexicographical DFS prefix",
          );
        } finally {
          bigSpy.restore();
        }
      } finally {
        await fs.rm(bigRoot, { recursive: true, force: true });
      }
    } finally {
      await fs.rm(root, { recursive: true, force: true });
    }
  });

  it("preserves already-scanned files when timeoutMs fires mid-batch without exceeding maxFiles or leaving in-flight readdirs", async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), "agy-fast-fsutils-timeout-"));
    try {
      for (let i = 0; i < 16; i++) {
        const sub = path.join(root, `d${String(i).padStart(2, "0")}`);
        await fs.mkdir(sub, { recursive: true });
        await fs.writeFile(path.join(sub, "f1.ts"), "1\n", "utf8");
        await fs.writeFile(path.join(sub, "f2.ts"), "2\n", "utf8");
      }
      const full = await walkFiles(root);
      assert.equal(full.files.length, 32);

      // Batch 1 is d00..d07: d00..d03 resolve immediately, d04..d07 take 90ms
      // so timeoutMs: 25 fires mid-batch before batch 2 (d08..d15) can start.
      const spy = instrumentReaddir((dirPath) => {
        const base = path.basename(dirPath);
        if (/^d0[4-7]$/.test(base)) return 90;
        return 0;
      });
      try {
        const res = await walkFiles(root, { timeoutMs: 25, maxFiles: 100 });
        assert.equal(res.timedOut, true);
        assert.equal(res.truncated, true);
        assert.equal(spy.getInFlight(), 0, "Must leave 0 in-flight fs.readdir calls after timeout");
        assert.ok(
          res.files.length >= 8,
          `Expected already-scanned batch-1 files preserved, got ${res.files.length}`,
        );
        assert.deepEqual(res.files, full.files.slice(0, res.files.length));
        const batch2Read = spy.getVisitedPaths().some((p) => /^d(?:0[89]|1\d)$/.test(path.basename(p)));
        assert.equal(batch2Read, false, "Batch 2 directories must not be read after timeout");
      } finally {
        spy.restore();
      }

      // Timeout firing while all batch-1 dirs are in flight must still preserve
      // already-scanned files without exceeding maxFiles and leave 0 in-flight calls.
      const slowBatchSpy = instrumentReaddir((dirPath) => {
        if (dirPath !== root) return 90;
        return 0;
      });
      try {
        const capped = await walkFiles(root, { timeoutMs: 25, maxFiles: 5 });
        assert.equal(capped.timedOut, true);
        assert.equal(capped.truncated, true);
        assert.equal(capped.files.length, 5);
        assert.deepEqual(capped.files, full.files.slice(0, 5));
        assert.equal(slowBatchSpy.getInFlight(), 0);
        const batch2Read = slowBatchSpy
          .getVisitedPaths()
          .some((p) => /^d(?:0[89]|1\d)$/.test(path.basename(p)));
        assert.equal(batch2Read, false, "Batch 2 directories must not be read after timeout");
      } finally {
        slowBatchSpy.restore();
      }

      // Timeout mid-batch on nested dirs must preserve already-scanned parent files
      // without creating DFS holes by skipping unscanned child subdirs.
      const nestedRoot = await fs.mkdtemp(path.join(os.tmpdir(), "agy-fast-fsutils-timeout-nested-"));
      try {
        await fs.mkdir(path.join(nestedRoot, "d0", "child"), { recursive: true });
        await fs.writeFile(path.join(nestedRoot, "d0", "parent.ts"), "1\n", "utf8");
        await fs.writeFile(path.join(nestedRoot, "d0", "child", "deep.ts"), "2\n", "utf8");
        for (let i = 1; i < 8; i++) {
          const sub = path.join(nestedRoot, `d${i}`);
          await fs.mkdir(sub, { recursive: true });
          await fs.writeFile(path.join(sub, "sib.ts"), `${i}\n`, "utf8");
        }

        const nestedSpy = instrumentReaddir((dirPath) => {
          if (dirPath !== nestedRoot) return 90;
          return 0;
        });
        try {
          const res = await walkFiles(nestedRoot, { timeoutMs: 25 });
          assert.equal(res.timedOut, true);
          assert.equal(res.truncated, true);
          assert.equal(nestedSpy.getInFlight(), 0);
          // d0/parent.ts was already scanned; d0/child cannot start after timeout,
          // so d1..d7 must NOT be emitted ahead of the skipped d0/child subtree.
          assert.deepEqual(res.files, ["d0/parent.ts"]);
          const childRead = nestedSpy.getVisitedPaths().some((p) => path.basename(p) === "child");
          assert.equal(childRead, false, "Unvisited child dir must not start after timeout");
        } finally {
          nestedSpy.restore();
        }
      } finally {
        await fs.rm(nestedRoot, { recursive: true, force: true });
      }
    } finally {
      await fs.rm(root, { recursive: true, force: true });
    }
  });

  it("enforces exact maxFiles boundaries, avoids false dirsTruncated when maxFiles stops first, and caps concurrent readdirs <= 16", async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), "agy-fast-fsutils-maxfiles-"));
    try {
      await fs.mkdir(path.join(root, "d00"), { recursive: true });
      await fs.writeFile(path.join(root, "d00", "f1.ts"), "1\n", "utf8");
      await fs.writeFile(path.join(root, "d00", "f2.ts"), "2\n", "utf8");
      await fs.writeFile(path.join(root, "d00", "f3.ts"), "3\n", "utf8");
      for (let i = 1; i < 24; i++) {
        const sub = path.join(root, `d${String(i).padStart(2, "0")}`, "leaf");
        await fs.mkdir(sub, { recursive: true });
        await fs.writeFile(path.join(sub, "a.ts"), "a\n", "utf8");
        await fs.writeFile(path.join(sub, "b.ts"), "b\n", "utf8");
      }

      const full = await walkFiles(root, { maxFiles: 100 });
      assert.equal(full.truncated, false);
      assert.equal(full.files.length, 49);

      // Exact maxFiles fit must NOT set truncated
      const exact = await walkFiles(root, { maxFiles: 49 });
      assert.equal(exact.truncated, false);
      assert.deepEqual(exact.files, full.files);

      // maxFiles = 48 overflows on the 49th file
      const over = await walkFiles(root, { maxFiles: 48 });
      assert.equal(over.truncated, true);
      assert.deepEqual(over.files, full.files.slice(0, 48));

      // maxFiles: 0 on non-empty vs empty directory
      const zeroNonEmpty = await walkFiles(root, { maxFiles: 0 });
      assert.equal(zeroNonEmpty.truncated, true);
      assert.deepEqual(zeroNonEmpty.files, []);

      const emptyDir = await fs.mkdtemp(path.join(os.tmpdir(), "agy-fast-fsutils-empty-"));
      try {
        const zeroEmpty = await walkFiles(emptyDir, { maxFiles: 0 });
        assert.equal(zeroEmpty.truncated, false);
        assert.deepEqual(zeroEmpty.files, []);
      } finally {
        await fs.rm(emptyDir, { recursive: true, force: true });
      }

      // maxFiles stopping inside d00 must NOT falsely report dirsTruncated
      const filesBeforeDirs = await walkFiles(root, { maxFiles: 2, maxDirs: 5 });
      assert.deepEqual(filesBeforeDirs.files, ["d00/f1.ts", "d00/f2.ts"]);
      assert.equal(filesBeforeDirs.truncated, true);
      assert.equal(filesBeforeDirs.dirsTruncated, undefined);

      // Concurrency cap <= 16 and inFlight === 0 across full, maxFiles, and maxDirs truncations
      const spy = instrumentReaddir(() => 4);
      try {
        const fullRun = await walkFiles(root, { maxFiles: 100 });
        assert.equal(fullRun.truncated, false);
        assert.equal(fullRun.files.length, 49);
        assert.ok(spy.getMaxInFlight() <= 16, `Expected <=16 concurrent readdirs, got ${spy.getMaxInFlight()}`);
        assert.equal(spy.getInFlight(), 0);

        spy.reset();
        const fileTruncRun = await walkFiles(root, { maxFiles: 3 });
        assert.equal(fileTruncRun.truncated, true);
        assert.deepEqual(fileTruncRun.files, ["d00/f1.ts", "d00/f2.ts", "d00/f3.ts"]);
        assert.ok(spy.getMaxInFlight() <= 16);
        assert.equal(spy.getInFlight(), 0);

        spy.reset();
        const dirTruncRun = await walkFiles(root, { maxDirs: 10 });
        assert.equal(dirTruncRun.truncated, true);
        assert.equal(dirTruncRun.dirsTruncated, true);
        assert.equal(spy.getCalls(), 10);
        assert.ok(spy.getMaxInFlight() <= 16);
        assert.equal(spy.getInFlight(), 0);
        assert.deepEqual(dirTruncRun.files, full.files.slice(0, dirTruncRun.files.length));
      } finally {
        spy.restore();
      }
    } finally {
      await fs.rm(root, { recursive: true, force: true });
    }
  });

  it("deduplicates fs.readdir across concurrent walks sharing dirCache while preserving includeHidden, ignoreDirs, and normalized paths", async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), "agy-fast-fsutils-dircache-"));
    try {
      await fs.mkdir(path.join(root, "a", "sub"), { recursive: true });
      await fs.mkdir(path.join(root, "b", "sub"), { recursive: true });
      await fs.mkdir(path.join(root, ".hidden"), { recursive: true });
      await fs.mkdir(path.join(root, ".agents"), { recursive: true });
      await fs.mkdir(path.join(root, "custom_skip"), { recursive: true });

      await fs.writeFile(path.join(root, "root.ts"), "r\n", "utf8");
      await fs.writeFile(path.join(root, ".env"), "SECRET=1\n", "utf8");
      await fs.writeFile(path.join(root, "a", "file2.js"), "2\n", "utf8");
      await fs.writeFile(path.join(root, "a", "sub", "file1.ts"), "1\n", "utf8");
      await fs.writeFile(path.join(root, "b", "sub", "file3.ts"), "3\n", "utf8");
      await fs.writeFile(path.join(root, ".hidden", "secret.ts"), "s\n", "utf8");
      await fs.writeFile(path.join(root, ".agents", "skill.md"), "# skill\n", "utf8");
      await fs.writeFile(path.join(root, "custom_skip", "ignored.ts"), "i\n", "utf8");

      // Capture uncached baselines first
      const baseDefault = await walkFiles(root);
      const baseHidden = await walkFiles(root, { includeHidden: true });
      const baseChild = await walkFiles(path.join(root, "a"));
      const baseSkip = await walkFiles(root, { ignoreDirs: new Set(["custom_skip"]) });
      const baseTsOnly = await walkFiles(root, { fileFilter: (p) => p.endsWith(".ts") });

      const dirCache = new Map<string, Promise<WalkDirEntry[] | null>>();
      const spy = instrumentReaddir(() => 4);
      try {
        const [rDefault, rTrailing, rHidden, rChild, rSkip, rTsOnly] = await Promise.all([
          walkFiles(root, { dirCache }),
          walkFiles(`${root}${path.sep}`, { dirCache }),
          walkFiles(root, { dirCache, includeHidden: true }),
          walkFiles(path.join(root, "a"), { dirCache }),
          walkFiles(root, { dirCache, ignoreDirs: new Set(["custom_skip"]) }),
          walkFiles(root, { dirCache, fileFilter: (p) => p.endsWith(".ts") }),
        ]);

        assert.deepEqual(rDefault, baseDefault);
        assert.deepEqual(rTrailing, baseDefault);
        assert.deepEqual(rHidden, baseHidden);
        assert.deepEqual(rChild, baseChild);
        assert.deepEqual(rSkip, baseSkip);
        assert.deepEqual(rTsOnly, baseTsOnly);

        // Hidden entries must stay isolated to includeHidden: true
        assert.ok(!rDefault.files.includes(".env"));
        assert.ok(!rDefault.files.includes(".hidden/secret.ts"));
        assert.ok(rDefault.files.includes(".agents/skill.md"));
        assert.ok(rHidden.files.includes(".env"));
        assert.ok(rHidden.files.includes(".hidden/secret.ts"));
        assert.ok(!rSkip.files.includes("custom_skip/ignored.ts"));

        // Exactly 1 fs.readdir per unique directory across all 6 concurrent walks
        const visited = spy.getVisitedPaths();
        const uniqueDirs = new Set(visited);
        assert.equal(
          visited.length,
          uniqueDirs.size,
          `Expected 0 duplicate fs.readdir calls, got ${visited.length} calls for ${uniqueDirs.size} dirs`,
        );
        assert.equal(dirCache.size, uniqueDirs.size);
        assert.equal(spy.getInFlight(), 0);
      } finally {
        spy.restore();
      }
    } finally {
      await fs.rm(root, { recursive: true, force: true });
    }
  });

  it("preserves maxDirs, timeoutMs, unreadable-dir errors, and waiter wakeup without poisoning shared dirCache", async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), "agy-fast-fsutils-cache-budget-"));
    try {
      for (let i = 0; i < 24; i++) {
        const sub = path.join(root, `d${String(i).padStart(2, "0")}`);
        await fs.mkdir(sub, { recursive: true });
        await fs.writeFile(path.join(sub, "f.ts"), `export const n = ${i};\n`, "utf8");
      }

      const failingDir = path.join(root, "d02");
      const origReaddir = fs.readdir as ReaddirFn;
      const callsByDir = new Map<string, number>();
      let inFlight = 0;

      (fs as unknown as { readdir: ReaddirFn }).readdir = async (...args: unknown[]) => {
        const dirPath = String(args[0]);
        callsByDir.set(dirPath, (callsByDir.get(dirPath) ?? 0) + 1);
        inFlight++;
        try {
          if (dirPath !== root) {
            await new Promise((r) => setTimeout(r, 6));
          }
          if (dirPath === failingDir) {
            throw Object.assign(new Error("EACCES: permission denied"), { code: "EACCES" });
          }
          return await origReaddir(...args);
        } finally {
          inFlight--;
        }
      };

      try {
        const dirCache = new Map<string, Promise<WalkDirEntry[] | null>>();
        const [shortCap, timedWalk, fullWalk] = await Promise.all([
          walkFiles(root, { dirCache, maxDirs: 3 }),
          walkFiles(root, { dirCache, timeoutMs: 10 }),
          walkFiles(root, { dirCache }),
        ]);

        assert.equal(shortCap.truncated, true);
        assert.equal(shortCap.dirsTruncated, true);
        assert.deepEqual(shortCap.files, ["d00/f.ts", "d01/f.ts"]);

        assert.equal(timedWalk.truncated, true);
        assert.equal(timedWalk.timedOut, true);

        // Neither maxDirs nor timeoutMs may poison dirCache for sibling walks
        const expectedFull = Array.from({ length: 24 }, (_, i) => i)
          .filter((i) => i !== 2)
          .map((i) => `d${String(i).padStart(2, "0")}/f.ts`);
        assert.equal(fullWalk.truncated, false);
        assert.deepEqual(fullWalk.files, expectedFull);
        assert.equal(inFlight, 0);

        // Every directory (including unreadable d02) was read at most once
        assert.equal(callsByDir.size, 25);
        for (const [dir, count] of callsByDir) {
          assert.equal(count, 1, `Expected 1 readdir for ${dir}, got ${count}`);
        }

        // Warm-cache re-runs enforce exact maxDirs and cached errors with 0 new syscalls
        callsByDir.clear();
        const [warmCap, warmFull] = await Promise.all([
          walkFiles(root, { dirCache, maxDirs: 5 }),
          walkFiles(root, { dirCache }),
        ]);
        assert.equal(callsByDir.size, 0, "Warm cache must perform 0 additional fs.readdir calls");
        assert.equal(warmCap.truncated, true);
        assert.equal(warmCap.dirsTruncated, true);
        // root (#1), d00 (#2), d01 (#3), d02 (#4, cached error), d03 (#5)
        assert.deepEqual(warmCap.files, ["d00/f.ts", "d01/f.ts", "d03/f.ts"]);
        assert.equal(warmFull.truncated, false);
        assert.deepEqual(warmFull.files, expectedFull);

        // Bounded dirCache size cap prevents unbounded retention while preserving full walk results
        callsByDir.clear();
        const cappedCache = new Map<string, Promise<WalkDirEntry[] | null>>();
        const cappedWalk = await walkFiles(root, {
          dirCache: cappedCache,
          maxDirCacheEntries: 3,
        });
        assert.equal(cappedCache.size, 3);
        assert.equal(cappedWalk.truncated, false);
        assert.deepEqual(cappedWalk.files, expectedFull);

        // True >16 concurrent fan-out (3-level tree: b0..b7 -> b0/m0..m7 -> b0/m0/l0..l7)
        // exercises waitQueue saturation (16 active + 6 queued) and waitedCached + wakeNextWaiter()
        const wideRoot = await fs.mkdtemp(path.join(os.tmpdir(), "agy-fast-fsutils-cache-wide-"));
        try {
          const gatedDirs = new Set<string>();
          const depth3Dirs: string[] = [];
          for (let i = 0; i < 8; i++) {
            const d1 = path.join(wideRoot, `b${i}`);
            await fs.mkdir(d1, { recursive: true });
            if (i > 0) {
              gatedDirs.add(d1);
              await fs.writeFile(path.join(d1, "x.ts"), `b${i}\n`, "utf8");
            }
          }
          for (let j = 0; j < 8; j++) {
            const d2 = path.join(wideRoot, "b0", `m${j}`);
            await fs.mkdir(d2, { recursive: true });
            if (j > 0) {
              gatedDirs.add(d2);
              await fs.writeFile(path.join(d2, "x.ts"), `m${j}\n`, "utf8");
            }
          }
          for (let k = 0; k < 8; k++) {
            const d3 = path.join(wideRoot, "b0", "m0", `l${k}`);
            await fs.mkdir(d3, { recursive: true });
            await fs.writeFile(path.join(d3, "x.ts"), `l${k}\n`, "utf8");
            gatedDirs.add(d3);
            depth3Dirs.push(d3);
          }

          callsByDir.clear();
          const wideCache = new Map<string, Promise<WalkDirEntry[] | null>>();
          let peakInFlight = 0;
          let injectedWaitedCache = false;
          const preCachedQueuedDirs: string[] = [];
          let releaseGate!: () => void;
          const gate = new Promise<void>((resolve) => {
            releaseGate = resolve;
          });
          let gatedCount = 0;

          (fs as unknown as { readdir: ReaddirFn }).readdir = async (...args: unknown[]) => {
            const dirPath = String(args[0]);
            callsByDir.set(dirPath, (callsByDir.get(dirPath) ?? 0) + 1);
            inFlight++;
            if (inFlight > peakInFlight) peakInFlight = inFlight;
            try {
              if (gatedDirs.has(dirPath) && !injectedWaitedCache) {
                gatedCount++;
                if (gatedCount === 16) {
                  // 7 (b1..b7) + 7 (b0/m1..m7) + 2 (b0/m0/l0..l1) occupy all 16 semaphore slots.
                  // Wait a macrotask tick so the remaining 6 depth-3 dirs are queued in waitQueue,
                  // then populate wideCache for them so waking waiters hit waitedCached + wakeNextWaiter().
                  injectedWaitedCache = true;
                  setImmediate(() => {
                    for (const candidate of depth3Dirs) {
                      if (!wideCache.has(candidate)) {
                        preCachedQueuedDirs.push(candidate);
                        wideCache.set(
                          candidate,
                          Promise.resolve([{ name: "x.ts", isDirectory: false, isFile: true }]),
                        );
                      }
                    }
                    releaseGate();
                  });
                }
                await gate;
              }
              return await origReaddir(...args);
            } finally {
              inFlight--;
            }
          };

          const w1 = await walkFiles(wideRoot, { dirCache: wideCache });
          assert.equal(
            peakInFlight,
            16,
            `Expected activeReaddirs to saturate MAX_CONCURRENT_READDIRS=16, peaked at ${peakInFlight}`,
          );
          assert.equal(injectedWaitedCache, true);
          assert.equal(
            preCachedQueuedDirs.length,
            6,
            `Expected 6 queued depth-3 dirs to hit waitedCached, got ${preCachedQueuedDirs.length}`,
          );
          for (const queuedDir of preCachedQueuedDirs) {
            assert.equal(
              callsByDir.has(queuedDir),
              false,
              `Queued dir ${queuedDir} should have been served from waitedCached without calling fs.readdir`,
            );
          }
          assert.equal(w1.truncated, false);
          assert.equal(w1.files.length, 22);
          assert.equal(inFlight, 0);

          // Concurrent warm-cache follow-up returns identical 22 files with 0 extra syscalls
          callsByDir.clear();
          const [w2, w3] = await Promise.all([
            walkFiles(wideRoot, { dirCache: wideCache }),
            walkFiles(wideRoot, { dirCache: wideCache }),
          ]);
          assert.equal(callsByDir.size, 0);
          assert.deepEqual(w2.files, w1.files);
          assert.deepEqual(w3.files, w1.files);
        } finally {
          await fs.rm(wideRoot, { recursive: true, force: true });
        }
      } finally {
        (fs as unknown as { readdir: ReaddirFn }).readdir = origReaddir;
      }
    } finally {
      await fs.rm(root, { recursive: true, force: true });
    }
  });
});

describe("readTextFile & decodeTextBuffer encoding fallback", () => {
  it("keeps strict UTF-8 fast path, supports opt-in GB18030 read-only fallback, and preserves UTF-16 & binary checks", async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), "agy-fast-fsutils-enc-"));
    try {
      // Exact GB18030 bytes: "测试" = B2 E2 CA D4, "计算" = BC C6 CB E3
      const gbkBytes = Buffer.concat([
        Buffer.from("# ", "ascii"),
        Buffer.from([0xb2, 0xe2, 0xca, 0xd4]),
        Buffer.from("\r\ndef calc():\r\n    # ", "ascii"),
        Buffer.from([0xbc, 0xc6, 0xcb, 0xe3]),
        Buffer.from("\r\n    return 1\r\n", "ascii"),
      ]);
      const gbkPath = path.join(root, "legacy.py");
      await fs.writeFile(gbkPath, gbkBytes);

      // 1. Valid UTF-8 (plain and BOM) keeps fast path with encoding: "utf-8"
      const utf8Path = path.join(root, "utf8.ts");
      await fs.writeFile(utf8Path, "export const msg = '测试';\n", "utf8");
      const utf8Data = await readTextFile(utf8Path);
      assert.equal(utf8Data.encoding, "utf-8");
      assert.equal(utf8Data.hasBom, false);
      assert.equal(utf8Data.content, "export const msg = '测试';\n");

      const utf8BomPath = path.join(root, "utf8-bom.ts");
      await fs.writeFile(
        utf8BomPath,
        Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from("const ok = 1;\n", "utf8")]),
      );
      const utf8BomData = await readTextFile(utf8BomPath);
      assert.equal(utf8BomData.encoding, "utf-8");
      assert.equal(utf8BomData.hasBom, true);
      assert.equal(utf8BomData.content, "const ok = 1;\n");

      // 2. Default readTextFile (allowLegacyEncoding: false) rejects GB18030 with NonUtf8FileError
      await assert.rejects(
        () => readTextFile(gbkPath),
        (err: unknown) => {
          assert.ok(err instanceof NonUtf8FileError);
          assert.equal(err.detectedEncoding, "gb18030");
          assert.match(err.message, /not valid UTF-8/i);
          assert.match(err.message, /gb18030/i);
          return true;
        },
      );

      // 3. Opt-in read-only fallback decodes GB18030 cleanly with encoding: "gb18030" and exact CRLF EOL
      const gbkRead = await readTextFile(gbkPath, undefined, { allowLegacyEncoding: true });
      assert.equal(gbkRead.encoding, "gb18030");
      assert.equal(gbkRead.hasBom, false);
      assert.equal(gbkRead.eol, "\r\n");
      assert.equal(gbkRead.content, "# 测试\r\ndef calc():\r\n    # 计算\r\n    return 1\r\n");

      // 4. GB18030 payload starting with EF BB BF C4 must NOT strip EF BB BF as a UTF-8 BOM
      const bomPrefixGbk = Buffer.from([0xef, 0xbb, 0xbf, 0xc4]);
      const decodedBomPrefix = decodeTextBuffer(bomPrefixGbk, { allowLegacyEncoding: true });
      assert.equal(decodedBomPrefix.encoding, "gb18030");
      assert.equal(decodedBomPrefix.hasBom, false);
      assert.equal(
        decodedBomPrefix.content,
        new TextDecoder("gb18030", { fatal: true }).decode(bomPrefixGbk),
      );

      // 5. Invalid non-UTF-8, non-GB18030 bytes without NUL throw cleanly instead of garbling silently
      const corruptPath = path.join(root, "corrupt-no-nul.dat");
      await fs.writeFile(corruptPath, Buffer.from([0x80, 0xff, 0x80, 0xff]));
      await assert.rejects(
        () => readTextFile(corruptPath, undefined, { allowLegacyEncoding: true }),
        /not valid UTF-8 or gb18030/i,
      );

      // 6. Binary NUL files (in first 8 KiB and past 8 KiB) remain rejected
      const binPath = path.join(root, "binary.bin");
      await fs.writeFile(binPath, Buffer.from([0x41, 0x00, 0x42]));
      await assert.rejects(
        () => readTextFile(binPath, undefined, { allowLegacyEncoding: true }),
        /Binary file cannot be read as text/,
      );

      const lateNulGbk = Buffer.concat([
        Buffer.alloc(9000, 0x41),
        Buffer.from([0xb2, 0xe2, 0x00, 0xca, 0xd4]),
      ]);
      assert.throws(
        () => decodeTextBuffer(lateNulGbk, { allowLegacyEncoding: true }),
        /Binary file cannot be read as text/,
      );

      // 7. UTF-16 LE BOM still requires decodeUtf16: true
      const utf16Path = path.join(root, "utf16.txt");
      await fs.writeFile(
        utf16Path,
        Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from("hello\r\n", "utf16le")]),
      );
      await assert.rejects(
        () => readTextFile(utf16Path, undefined, { allowLegacyEncoding: true }),
        /UTF-16 encoded file is not supported/,
      );
      const utf16Data = await readTextFile(utf16Path, undefined, {
        decodeUtf16: true,
        allowLegacyEncoding: true,
      });
      assert.equal(utf16Data.encoding, "utf-16le");
      assert.equal(utf16Data.content, "hello\r\n");
    } finally {
      await fs.rm(root, { recursive: true, force: true });
    }
  });
});

import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  computeWaterFillBudgets,
  fitSectionsToBudget,
  fitSectionsToByteBudget,
  formatCompactCommandOutput,
  formatCompactCommandOutputWithMeta,
  formatExitFailureLabel,
  normalizeTerminalOutput,
  prepareCompactCommandOutput,
} from "../src/utils/output-filter.js";

describe("output-filter", () => {
  it("computeWaterFillBudgets allocates exact water-filling shares across edge cases", () => {
    assert.deepEqual(computeWaterFillBudgets([], 100), []);
    assert.deepEqual(computeWaterFillBudgets([10, 20], 0), [0, 0]);
    assert.deepEqual(computeWaterFillBudgets([10, 20], -5), [0, 0]);
    assert.deepEqual(computeWaterFillBudgets([10, 20], Number.NaN), [0, 0]);

    // Fits entirely: everyone gets exact requested size
    assert.deepEqual(computeWaterFillBudgets([15, 30, 45], 200), [15, 30, 45]);

    // Empty / tiny items donate 100% of unused share to large items
    assert.deepEqual(
      computeWaterFillBudgets([0, 0, 0, 0, 2000, 2000], 2000),
      [0, 0, 0, 0, 1000, 1000],
    );
    assert.deepEqual(
      computeWaterFillBudgets([10, 500, 10, 500], 420),
      [10, 200, 10, 200],
    );

    // Remainder distributes evenly (max - min <= 1) and never exceeds requested size
    const budgets = computeWaterFillBudgets([10, 20, 30, 100], 77);
    assert.equal(budgets[0], 10);
    assert.equal(budgets[1], 20);
    assert.equal(budgets.reduce((a, b) => a + b, 0), 77);
    assert.ok(budgets[2]! <= 30 && budgets[3]! <= 100);
    assert.ok(Math.abs(budgets[2]! - budgets[3]!) <= 1);

    // Sanitizes negative/NaN item sizes as 0
    assert.deepEqual(
      computeWaterFillBudgets([-5, Number.NaN, 100], 60),
      [0, 0, 60],
    );

    // fitSectionsToBudget & fitSectionsToByteBudget inherit water-filling cleanly
    const fitted = fitSectionsToBudget(["[]", "[]", "A".repeat(400), "B".repeat(400)], 500);
    assert.ok(fitted.length <= 500);
    assert.match(fitted, /A{180,}/);
    assert.match(fitted, /B{180,}/);

    const cjkFitted = fitSectionsToByteBudget(["ok", "中文测试数据".repeat(200)], 2000, 400);
    assert.ok(Buffer.byteLength(cjkFitted, "utf8") <= 400);
    assert.ok(cjkFitted.startsWith("ok\n\n"));

    // Dual-cap binding (mixed CJK + long ASCII + short trailing section) must NEVER erase trailing section
    const dualMixed = fitSectionsToByteBudget(
      ["中".repeat(2000), "A".repeat(5000), "## [PASS] tiny-3\nTINY_CMD3_SURVIVED"],
      5400,
      8800,
    );
    assert.ok(dualMixed.length <= 5400);
    assert.ok(Buffer.byteLength(dualMixed, "utf8") <= 8800);
    assert.match(dualMixed, /TINY_CMD3_SURVIVED/);
  });

  it("strips benign zero-error summaries while preserving zero-indexed entity and prefix failures", () => {
    const benignLines = [
      "0 errors",
      "0 failed",
      "errors: 0",
      "failed: 0",
      "0 failures",
      "0 warnings",
      "Found 0 errors.",
      "Tests run: 24, Failures: 0, Errors: 0, Skipped: 0",
      "0 error(s), 0 warning(s)",
    ];
    const log = [
      ...benignLines,
      ...Array.from({ length: 80 }, (_, i) => `neutral log line ${i} ${"x".repeat(40)}`),
      "REAL_ROOT_CAUSE: error TS2322: Type 'string' is not assignable to type 'number'.",
      ...Array.from({ length: 30 }, (_, i) => `aftermath detail ${i} ${"y".repeat(40)}`),
      "FINAL_TAIL_MARKER: Build exited with code 2",
    ].join("\n");

    const res = formatCompactCommandOutputWithMeta({
      stdout: log,
      stderr: "",
      exitCode: 2,
      timedOut: false,
      maxChars: 900,
    });

    assert.equal(res.truncated, true);
    assert.ok(res.text.length <= 900, `Expected <= 900 chars, got ${res.text.length}`);
    assert.doesNotMatch(res.text, /^0 errors/m);
    assert.doesNotMatch(res.text, /^errors: 0$/m);
    assert.doesNotMatch(res.text, /^failed: 0$/m);
    assert.match(res.text, /REAL_ROOT_CAUSE: error TS2322/);
    assert.match(res.text, /FINAL_TAIL_MARKER/);

    // Real failures containing 0 MUST still be recognized as error lines (never stripped)
    const realFailureLines = [
      "Worker 0 failed: exit code 1",
      "worker-0 failed: timeout",
      "worker #0 failed: crashed",
      "Step 0 failed while migrating DB",
      "Task 0 error: connection refused",
      "FAIL: 0/5 checks passed",
      "FAILED: 0 tests matched pattern",
      "FAILED: 0 (empty output)",
      "FAILED: 0 passed",
      "errors: 0.5% threshold breached",
      "failed: 0.25 ratio exceeded",
      "Failed: 0-byte artifact produced",
      "Failed: 0 retries left",
      'failed(0, "timeout")',
      "Error: 0 bytes written to socket",
      "Build completed with 0 errors, 1 failed",
    ];
    for (const failLine of realFailureLines) {
      const sample = [
        ...Array.from({ length: 50 }, (_, i) => `step ${i} ${"z".repeat(40)}`),
        failLine,
        ...Array.from({ length: 50 }, (_, i) => `trailing ${i} ${"w".repeat(40)}`),
        "END_MARKER",
      ].join("\n");
      const out = formatCompactCommandOutput({
        stdout: sample,
        stderr: "",
        exitCode: 1,
        timedOut: false,
        maxChars: 650,
      });
      assert.ok(
        out.includes(failLine),
        `Expected real failure line to be preserved as first root cause: ${failLine}\nGot:\n${out}`,
      );
      assert.match(out, /END_MARKER/);
    }
  });

  it("proactively folds green Vite/monorepo/test/compiler build runs even when <= maxChars, without expanding short runs", () => {
    const viteAndMonorepoLines = [
      "> @app/shared@1.0.0 build /repo/packages/shared",
      "> vite build",
      "",
      "vite v5.4.1 building for production...",
      "transforming...",
      "✓ 42 modules transformed.",
      "rendering chunks...",
      "computing gzip size...",
      "dist/index.js          12.34 kB │ gzip: 4.12 kB",
      "dist/assets/app.css     3.21 kB │ gzip: 1.05 kB",
      "✓ built in 1.23s",
      "Built dist/cli.mjs (48.2 KB)",
      "Tasks:    3 successful, 3 total",
      // Unknown line must stay verbatim
      "CUSTOM_DIAGNOSTIC_BANNER: schema checksum verified",
      // Test pass + Rust/Go/Gradle/Maven progress run (>= 4 lines)
      "✓ parses manifest (2ms)",
      "✔ loads workspace config (1ms)",
      "PASS test/unit.test.ts",
      "--- PASS: TestRouter (0.00s)",
      "ok\tgithub.com/org/repo/pkg\t0.14s",
      "test auth::verify_token ... ok",
      "Compiling serde v1.0.200",
      "Downloading crates ...",
      "> Task :core:compileKotlin UP-TO-DATE",
      "[INFO] Tests run: 12, Failures: 0, Errors: 0, Skipped: 0",
      // Short green run (< 4 lines) must NOT be folded
      "CUSTOM_BOUNDARY_LINE",
      "✓ tiny pass 1",
      "✓ tiny pass 2",
      "✓ tiny pass 3",
      // Final 15+ lines including the real TS failure
      ...Array.from({ length: 12 }, (_, i) => `context line ${i}`),
      "src/app.ts(18,7): error TS2345: Argument of type 'number' is not assignable to parameter of type 'string'.",
      "  18 |   greet(42);",
      "     |         ^^",
      "Found 1 error in src/app.ts:18",
    ];
    const combined = viteAndMonorepoLines.join("\n");
    assert.ok(combined.length < 4000, `Fixture should be <= 4000 chars, got ${combined.length}`);

    const meta = formatCompactCommandOutputWithMeta({
      stdout: combined,
      stderr: "",
      exitCode: 2,
      timedOut: false,
      maxChars: 4000,
    });

    assert.equal(meta.truncated, false);
    assert.equal(meta.rawLines, viteAndMonorepoLines.length);
    assert.equal(meta.rawChars, combined.length);
    assert.equal(meta.collapsedLines, 23);
    assert.match(
      meta.text,
      /\.\.\. \(collapsed 13 build\/pass lines; last: Tasks:\s+3 successful, 3 total\)/,
    );
    assert.match(
      meta.text,
      /\.\.\. \(collapsed 10 build\/pass lines; last: \[INFO\] Tests run: 12, Failures: 0, Errors: 0, Skipped: 0\)/,
    );
    assert.doesNotMatch(meta.text, /rendering chunks/);
    assert.doesNotMatch(meta.text, /Compiling serde/);
    assert.match(meta.text, /CUSTOM_DIAGNOSTIC_BANNER: schema checksum verified/);
    assert.match(meta.text, /✓ tiny pass 1\n✓ tiny pass 2\n✓ tiny pass 3/);
    assert.match(meta.text, /error TS2345/);

    // 4 tiny lines whose placeholder would be LONGER than the original run must NOT expand
    const tinyRun = [
      "PASS a",
      "PASS b",
      "PASS c",
      "PASS d",
      ...Array.from({ length: 16 }, (_, i) => `tail ${i}`),
    ];
    const tinyRes = formatCompactCommandOutputWithMeta({
      stdout: tinyRun.join("\n"),
      stderr: "",
      exitCode: 1,
      timedOut: false,
      maxChars: 4000,
    });
    assert.equal(tinyRes.collapsedLines, 0);
    assert.match(tinyRes.text, /PASS a\nPASS b\nPASS c\nPASS d/);
  });

  it("never folds [INFO] compiler/runtime/localized errors or warnings in parallel monorepo builds", () => {
    const lines = [
      "Scope: 4 of 4 workspace projects",
      "packages/pkg-a build$ tsc -b",
      "packages/pkg-a build: src/auth.ts(14,3): error TS2304: Cannot find name 'verifyJwt'.",
      "packages/pkg-a build: Failed",
      // pkg-b succeeds with a long green Vite build
      "packages/pkg-b build$ vite build",
      "packages/pkg-b build: vite v5.4.0 building for production...",
      "packages/pkg-b build: transforming...",
      "packages/pkg-b build: ✓ 28 modules transformed.",
      "packages/pkg-b build: rendering chunks...",
      "packages/pkg-b build: computing gzip size...",
      "packages/pkg-b build: dist/pkg-b.js  24.10 kB │ gzip: 7.40 kB",
      "packages/pkg-b build: ✓ built in 0.92s",
      "packages/pkg-b build: Done",
      "--- maven/compiler error verification phase ---",
      // Chinese javac/Maven [INFO] errors, Rust E0308, Unexpected, undefined, OOM, warnings MUST NEVER fold
      "[INFO] /repo/src/App.java:[14,12] 找不到符号",
      "[INFO] 符号: 方法 bar()",
      "[INFO] 位置: 类 App",
      "[INFO] 1 个错误",
      "[INFO] E0308: mismatched types",
      "[INFO] Unexpected token }",
      "[INFO] Cannot read properties of undefined",
      "[INFO] Process killed by signal SIGKILL (OOM)",
      "[INFO] Connection refused on port 5432",
      "[INFO] 2 warnings detected in deprecated API",
      // Trailing 15 lines
      ...Array.from({ length: 15 }, (_, i) => `packages/pkg-c summary line ${i}`),
    ];

    const meta = formatCompactCommandOutputWithMeta({
      stdout: lines.join("\n"),
      stderr: "",
      exitCode: 1,
      timedOut: false,
      maxChars: 4000,
    });

    assert.equal(meta.truncated, false);
    assert.equal(meta.collapsedLines, 9);
    assert.match(meta.text, /packages\/pkg-a build: src\/auth\.ts\(14,3\): error TS2304/);
    assert.match(
      meta.text,
      /\.\.\. \(collapsed 9 build\/pass lines; last: packages\/pkg-b build: Done\)/,
    );
    assert.match(meta.text, /找不到符号/);
    assert.match(meta.text, /符号: 方法 bar\(\)/);
    assert.match(meta.text, /E0308: mismatched types/);
    assert.match(meta.text, /Unexpected token/);
    assert.match(meta.text, /Cannot read properties of undefined/);
    assert.match(meta.text, /SIGKILL \(OOM\)/);
    assert.match(meta.text, /Connection refused/);
    assert.match(meta.text, /2 warnings detected/);
  });

  it("never folds any of the final 15 lines of failure output", () => {
    const fifteenGreen = Array.from({ length: 15 }, (_, i) => `✓ passing spec ${i + 1}`);
    const res15 = formatCompactCommandOutputWithMeta({
      stdout: fifteenGreen.join("\n"),
      stderr: "",
      exitCode: 1,
      timedOut: false,
      maxChars: 4000,
    });
    assert.equal(res15.collapsedLines, 0);
    assert.equal(res15.text, fifteenGreen.join("\n"));

    const twentyFiveGreen = Array.from({ length: 25 }, (_, i) => `✓ passing spec ${i + 1}`);
    const res25 = formatCompactCommandOutputWithMeta({
      stdout: twentyFiveGreen.join("\n"),
      stderr: "",
      exitCode: 1,
      timedOut: false,
      maxChars: 4000,
    });
    assert.equal(res25.collapsedLines, 10);
    assert.match(
      res25.text,
      /\.\.\. \(collapsed 10 build\/pass lines; last: ✓ passing spec 10\)/,
    );
    for (let i = 11; i <= 25; i++) {
      assert.match(res25.text, new RegExp(`✓ passing spec ${i}(?:\\n|$)`));
    }
  });

  it("uses head-root + tail-priority compaction with [truncated: marker and surrogate safety", () => {
    const lines = [
      ...Array.from({ length: 20 }, (_, i) => `dist/assets/chunk-${i}.js   10.${i} kB │ gzip: 3.1 kB`),
      "src/core.ts(10,1): error TS2304: FIRST_ROOT_CAUSE_MISSING_SYMBOL",
      "  10 | export const broken = FIRST_ROOT_CAUSE_MISSING_SYMBOL;",
      ...Array.from(
        { length: 80 },
        (_, i) => `src/cascade-${i}.ts(${i + 1},5): error TS2322: cascade failure padding ${"x".repeat(35)}`,
      ),
      "src/final.ts(99,9): error TS2345: FINAL_TAIL_FAILURE_MARKER",
      "Found 82 errors in 82 files.",
    ];

    const maxChars = 1000;
    const meta = formatCompactCommandOutputWithMeta({
      stdout: lines.join("\n"),
      stderr: "",
      exitCode: 2,
      timedOut: false,
      maxChars,
    });

    assert.equal(meta.truncated, true);
    assert.equal(meta.collapsedLines, 20);
    assert.ok(meta.text.length <= maxChars, `Expected <= ${maxChars}, got ${meta.text.length}`);
    assert.match(meta.text, /FIRST_ROOT_CAUSE_MISSING_SYMBOL/);
    assert.match(meta.text, /FINAL_TAIL_FAILURE_MARKER/);
    assert.match(meta.text, /Found 82 errors in 82 files\./);
    assert.match(meta.text, /\[truncated: \d+ lines omitted\]/);

    const emojiLog = [
      `Error: ${"🚀".repeat(200)} FIRST_EMOJI_ERR`,
      ...Array.from({ length: 40 }, (_, i) => `Error: middle ${i} ${"🔥".repeat(40)}`),
      `Error: ${"💥".repeat(120)} TAIL_EMOJI_END`,
    ].join("\n");
    const emojiMeta = formatCompactCommandOutputWithMeta({
      stdout: emojiLog,
      stderr: "",
      exitCode: 1,
      timedOut: false,
      maxChars: 350,
    });
    assert.equal(emojiMeta.truncated, true);
    assert.ok(emojiMeta.text.length <= 350);
    assert.match(emojiMeta.text, /TAIL_EMOJI_END/);
    assert.equal(
      /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/.test(emojiMeta.text),
      false,
    );
  });

  it("reports accurate metadata across pass, spawn error, timeout (head-tail), and tiny maxChars", () => {
    const passMeta = formatCompactCommandOutputWithMeta({
      stdout: "line 1\nAll 42 tests passed\n",
      stderr: "",
      exitCode: 0,
      timedOut: false,
      maxChars: 500,
    });
    assert.equal(passMeta.text, "All 42 tests passed");
    assert.equal(passMeta.collapsedLines, 0);
    assert.equal(passMeta.truncated, false);
    assert.equal(passMeta.rawLines, 2);
    assert.equal(passMeta.rawChars, "line 1\nAll 42 tests passed".length);

    // Tiny maxChars on empty exit 0 respects limit
    assert.equal(
      formatCompactCommandOutput({
        stdout: "",
        stderr: "",
        exitCode: 0,
        timedOut: false,
        maxChars: 1,
      }),
      "O",
    );

    const errMeta = formatCompactCommandOutputWithMeta({
      stdout: "",
      stderr: "",
      exitCode: null,
      timedOut: false,
      error: "ENOENT",
      maxChars: 500,
    });
    assert.equal(errMeta.text, "spawn error: ENOENT");
    assert.equal(errMeta.truncated, false);

    // Timeout preserves TIMED OUT header AND final hang-point tail even when 20 lines > maxChars
    const timeoutMeta = formatCompactCommandOutputWithMeta({
      stdout: Array.from(
        { length: 30 },
        (_, i) => `tick ${i} ${"p".repeat(60)}${i === 29 ? " HANG_POINT_TAIL" : ""}`,
      ).join("\n"),
      stderr: "",
      exitCode: null,
      timedOut: true,
      maxChars: 420,
    });
    assert.equal(timeoutMeta.collapsedLines, 0);
    assert.equal(timeoutMeta.truncated, true);
    assert.ok(timeoutMeta.text.length <= 420);
    assert.match(timeoutMeta.text, /^TIMED OUT\n/);
    assert.match(timeoutMeta.text, /HANG_POINT_TAIL/);
  });

  it("handles oversized single-line errors and donates unused tail budget when followed by short trailing lines", () => {
    const singleLine = `Error: ${"a".repeat(450)} REAL_CAUSE_AT_END`;
    const resSingle = formatCompactCommandOutputWithMeta({
      stdout: singleLine,
      stderr: "",
      exitCode: 1,
      timedOut: false,
      maxChars: 300,
    });
    assert.equal(resSingle.truncated, true);
    assert.ok(resSingle.text.length <= 300 && resSingle.text.length >= 260, `got ${resSingle.text.length}`);
    assert.match(resSingle.text, /^Error: a+/);
    assert.match(resSingle.text, /\[truncated: folded \d+ chars\]/);
    assert.match(resSingle.text, /REAL_CAUSE_AT_END$/);

    // Oversized first error line followed by a short trailing line must NOT waste 70% of budget
    const withShortTail = `${`Error: ${"a".repeat(1200)} REAL_CAUSE_AT_END`}\nnpm ERR! code 1`;
    const resShortTail = formatCompactCommandOutputWithMeta({
      stdout: withShortTail,
      stderr: "",
      exitCode: 1,
      timedOut: false,
      maxChars: 900,
    });
    assert.equal(resShortTail.truncated, true);
    assert.ok(resShortTail.text.length <= 900 && resShortTail.text.length >= 820, `got ${resShortTail.text.length}`);
    assert.match(resShortTail.text, /^Error: a+/);
    assert.match(resShortTail.text, /REAL_CAUSE_AT_END/);
    assert.match(resShortTail.text, /npm ERR! code 1$/);

    // Two consecutive oversized error lines (both > maxChars) preserve BOTH first head AND second tail
    const twoGiants = [
      `Error: FIRST_GIANT_HEAD ${"a".repeat(600)}`,
      `Error: ${"b".repeat(600)} SECOND_GIANT_TAIL`,
    ].join("\n");
    const resTwoGiants = formatCompactCommandOutputWithMeta({
      stdout: twoGiants,
      stderr: "",
      exitCode: 1,
      timedOut: false,
      maxChars: 300,
    });
    assert.equal(resTwoGiants.truncated, true);
    assert.ok(resTwoGiants.text.length <= 300);
    assert.match(resTwoGiants.text, /FIRST_GIANT_HEAD/);
    assert.match(resTwoGiants.text, /SECOND_GIANT_TAIL/);
    assert.match(resTwoGiants.text, /\[truncated:/);

    // Same oversized error line preceded by 50 neutral lines
    const withPrefix = [
      ...Array.from({ length: 50 }, (_, i) => `neutral step ${i}`),
      singleLine,
    ].join("\n");
    const resPrefixed = formatCompactCommandOutputWithMeta({
      stdout: withPrefix,
      stderr: "",
      exitCode: 1,
      timedOut: false,
      maxChars: 300,
    });
    assert.equal(resPrefixed.truncated, true);
    assert.ok(resPrefixed.text.length <= 300);
    assert.match(resPrefixed.text, /\[truncated: 50 lines omitted\]/);
    assert.match(resPrefixed.text, /Error: a+/);
    assert.match(resPrefixed.text, /REAL_CAUSE_AT_END$/);

    // Surrogate safety when splitting an emoji-heavy single oversized error line
    const emojiSingle = `Error: ${"🚀".repeat(250)} END_ROCKET`;
    const resEmoji = formatCompactCommandOutput({
      stdout: emojiSingle,
      stderr: "",
      exitCode: 1,
      timedOut: false,
      maxChars: 240,
    });
    assert.ok(resEmoji.length <= 240);
    assert.match(resEmoji, /END_ROCKET$/);
    assert.equal(
      /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/.test(resEmoji),
      false,
    );
  });

  it("stays linear-time (no quadratic ReDoS) on adversarial 60K-char inputs", () => {
    const adversarialLines = [
      `asset ${"a".repeat(60_000)}`,
      `Tests${" ".repeat(60_000)}X`,
      `Tests ${"1".repeat(60_000)}X`,
      `built ${"(".repeat(25_000)}${" ".repeat(25_000)}X`,
      `${"⎯".repeat(50_000)}x`,
      ...Array.from({ length: 16 }, (_, i) => `tail line ${i}`),
    ];

    const start = performance.now();
    const res = formatCompactCommandOutputWithMeta({
      stdout: adversarialLines.join("\n"),
      stderr: "",
      exitCode: 1,
      timedOut: false,
      maxChars: 1000,
    });
    const elapsedMs = performance.now() - start;

    assert.ok(elapsedMs < 500, `Expected linear-time < 500ms on adversarial input, took ${elapsedMs.toFixed(1)}ms`);
    assert.ok(res.text.length <= 1000);
    assert.match(res.text, /tail line 15/);
  });

  it("folds passing test lines containing error-domain words without hiding actual mid-suite failures, and drops ANSI-erased spinner lines", () => {
    const spinnerRaw =
      "⠋ Transforming (12/140)...\r\x1B[2K\n⠙ Bundling chunks...\r\x1B[K\n⠹ Resolving...\r\x1B[2K✓ Built client\n\nReal error: boom";
    assert.equal(normalizeTerminalOutput(spinnerRaw), "✓ Built client\n\nReal error: boom");

    const suiteLines = [
      ...Array.from(
        { length: 40 },
        (_, i) =>
          `✔ test #${i + 1}: handles invalid error, undefined input, not found, and timeout cleanly (1.2ms)`,
      ),
      "✖ ACTUAL_FAILING_TEST_AT_MIDPOINT (4.8ms)",
      "  AssertionError [ERR_ASSERTION]: Expected status 200 but received 500",
      ...Array.from(
        { length: 30 },
        (_, i) => `      at Layer.handle (/repo/src/router/frame_${i}.ts:${i + 10}:15)`,
      ),
      "ℹ tests 41",
      "ℹ pass 40",
      "ℹ fail 1",
    ];
    const meta = formatCompactCommandOutputWithMeta({
      stdout: suiteLines.join("\n"),
      stderr: "",
      exitCode: 1,
      timedOut: false,
      maxChars: 950,
    });
    assert.equal(meta.collapsedLines, 40);
    assert.match(meta.text, /collapsed 40 build\/pass lines/);
    assert.match(meta.text, /ACTUAL_FAILING_TEST_AT_MIDPOINT/);
    assert.match(meta.text, /AssertionError \[ERR_ASSERTION\]/);
    assert.match(meta.text, /ℹ fail 1/);
  });

  it("formats fatal signal names and shell 128+N exit diagnostics cleanly", () => {
    assert.equal(formatExitFailureLabel(null, "SIGKILL"), "SIGKILL - possible OOM");
    assert.equal(formatExitFailureLabel(null, "SIGSEGV"), "SIGSEGV - segmentation fault");
    assert.equal(formatExitFailureLabel(null, "SIGABRT"), "SIGABRT - process aborted");
    assert.equal(formatExitFailureLabel(null, "SIGTERM"), "SIGTERM");
    assert.equal(formatExitFailureLabel(null, "SIGBUS"), "SIGBUS");

    assert.equal(formatExitFailureLabel(137, null), "exit 137 / SIGKILL - possible OOM");
    assert.equal(formatExitFailureLabel(139, null), "exit 139 / SIGSEGV - segmentation fault");
    assert.equal(formatExitFailureLabel(134, null), "exit 134 / SIGABRT - process aborted");
    assert.equal(formatExitFailureLabel(0xc0000005, null), "exit 0xC0000005 / STATUS_ACCESS_VIOLATION");
    assert.equal(formatExitFailureLabel(-1073741819, null), "exit 0xC0000005 / STATUS_ACCESS_VIOLATION");
    assert.equal(formatExitFailureLabel(0xc00000fd, null), "exit 0xC00000FD / STATUS_STACK_OVERFLOW");
    assert.equal(formatExitFailureLabel(0xc0000409, null), "exit 0xC0000409 / STATUS_STACK_BUFFER_OVERRUN");
    assert.equal(formatExitFailureLabel(1, null), "exit 1");
    assert.equal(formatExitFailureLabel(null, null), "exit err");

    const sigkillEmpty = prepareCompactCommandOutput({
      stdout: "",
      stderr: "",
      exitCode: null,
      signal: "SIGKILL",
      timedOut: false,
    });
    assert.equal(sigkillEmpty.kind, "fail-empty");
    assert.equal(sigkillEmpty.bodyText, "Terminated by SIGKILL - possible OOM");

    const sigsegvEmpty = prepareCompactCommandOutput({
      stdout: "",
      stderr: "",
      exitCode: null,
      signal: "SIGSEGV",
      timedOut: false,
    });
    assert.equal(sigsegvEmpty.bodyText, "Terminated by SIGSEGV - segmentation fault");

    const exit137Empty = prepareCompactCommandOutput({
      stdout: "",
      stderr: "",
      exitCode: 137,
      signal: null,
      timedOut: false,
    });
    assert.equal(exit137Empty.bodyText, "Terminated (exit 137 / SIGKILL - possible OOM)");

    const exit139Empty = prepareCompactCommandOutput({
      stdout: "",
      stderr: "",
      exitCode: 139,
      signal: null,
      timedOut: false,
    });
    assert.equal(exit139Empty.bodyText, "Terminated (exit 139 / SIGSEGV - segmentation fault)");

    const exit134Empty = prepareCompactCommandOutput({
      stdout: "",
      stderr: "",
      exitCode: 134,
      signal: null,
      timedOut: false,
    });
    assert.equal(exit134Empty.bodyText, "Terminated (exit 134 / SIGABRT - process aborted)");

    const ntstatusEmpty = prepareCompactCommandOutput({
      stdout: "",
      stderr: "",
      exitCode: 0xc0000005,
      signal: null,
      timedOut: false,
    });
    assert.equal(ntstatusEmpty.bodyText, "Terminated (exit 0xC0000005 / STATUS_ACCESS_VIOLATION)");

    const unknownEmpty = prepareCompactCommandOutput({
      stdout: "",
      stderr: "",
      exitCode: null,
      timedOut: false,
    });
    assert.equal(unknownEmpty.bodyText, "Exited with code unknown");
  });

  it("preserves TAP, node --test, and Jest failing test headers without error keywords while ignoring mid-line false positives", () => {
    const filler = (n: number, prefix = "") =>
      Array.from({ length: n }, (_, i) => `${prefix}neutral log line #${i + 1}: payload state`);
    const compact = (lines: string[]) =>
      formatCompactCommandOutputWithMeta({
        stdout: lines.join("\n"),
        stderr: "",
        exitCode: 1,
        timedOut: false,
        maxChars: 750,
      }).text;

    const cases = [
      {
        lead: Array.from({ length: 12 }, (_, i) => `ok ${i + 1} - pass #${i + 1}`),
        body: ["not ok 13 - computes cart discount", "  ---", "  location: '/repo/test/cart.test.ts:42:3'"],
        tail: ["# fail 1"],
        expect: [/not ok 13 - computes cart discount/, /cart\.test\.ts:42:3/],
      },
      {
        lead: Array.from({ length: 10 }, (_, i) => `  ✔ pass #${i + 1} (0.4ms)`),
        body: ["  ✖ calculates shipping total (3.2ms)", "    expected: 25", "    actual: 30"],
        tail: ["ℹ fail 1"],
        expect: [/✖ calculates shipping total/, /expected: 25/],
      },
      {
        lead: Array.from({ length: 10 }, (_, i) => `  ✓ pass #${i + 1} (1 ms)`),
        body: ["  ✕ applies promo code (5 ms)", "    Expected: 20", "    Received: 25"],
        tail: ["Tests: 1 failed, 10 passed, 11 total"],
        expect: [/✕ applies promo code/],
      },
      {
        lead: Array.from({ length: 10 }, (_, i) => `@app/web:test: ✔ ok #${i + 1} (1ms)`),
        body: ["@app/web:test: not ok 11 - validates checkout", "@app/web:test:   expected: true"],
        tail: ["@app/web:test: # fail 1"],
        expect: [/@app\/web:test: not ok 11 - validates checkout/],
      },
    ];
    for (const c of cases) {
      const out = compact([...c.lead, ...c.body, ...filler(40), ...c.tail]);
      for (const re of c.expect) assert.match(out, re);
    }

    const hijackOut = formatCompactCommandOutputWithMeta({
      stdout: [
        "PASS src/a.test.ts",
        "  ● Console",
        "●  (SSG)      prerendered as static HTML",
        "● (Static)   prerendered as static content",
        "● (Dynamic)  server-rendered on demand",
        "● (ISR)      incremental static regeneration",
        "status check: not ok yet (retrying)",
        "viewport dims: × 1080",
        "viewport 1920 × 1080",
        "status was not ok yet (not okay)",
        "• Packages in scope: 4",
        ...filler(20),
        "  ● Cart › applies tax rate",
        "    Expected: 10",
        "    Received: 9",
        ...filler(40),
        "Test Suites: 1 failed, 1 total",
      ].join("\n"),
      stderr: "",
      exitCode: 1,
      timedOut: false,
      maxChars: 650,
    }).text;
    assert.match(hijackOut, /● Cart › applies tax rate/);
    for (const noise of [/● Console/, /\(SSG\)/, /status check: not ok/, /viewport dims: × 1080/, /1920 × 1080/]) {
      assert.doesNotMatch(hijackOut, noise);
    }

    const crossFoldMeta = formatCompactCommandOutputWithMeta({
      stdout: [
        ...Array.from({ length: 5 }, (_, i) => `PASS src/a${i}.test.ts ✕ note`),
        ...filler(16),
      ].join("\n"),
      stderr: "",
      exitCode: 1,
      timedOut: false,
      maxChars: 2000,
    });
    assert.equal(crossFoldMeta.collapsedLines, 0);
    assert.match(crossFoldMeta.text, /PASS src\/a0\.test\.ts ✕ note/);
  });

  it("folds pytest dot and verbose parametrized passing lines and preserves generalized root-cause headers", () => {
    // 1. Verbose PASSED lines (including spaced & nested `[...]` params and domain words) fold cleanly,
    //    while failures or lines containing PASSED outside the verdict remain untouched
    const verboseMeta = formatCompactCommandOutputWithMeta({
      stdout: [
        "tests/test_api.py::test_parse[hello world] PASSED [ 10%]",
        "tests/test_api.py::TestSuite::test_ok[a b c] PASSED [ 20%]",
        "C:\\repo\\tests\\test_a.py::TestCls::test_ok[a b] PASSED [ 25%]",
        "tests/test_error_handling.py::test_timeout[items=[1, 2]] PASSED [ 30%]",
        "tests/test_ok.py::test_basic PASSED [ 40%]",
        "tests/test_api.py::test_parse[hello world] FAILED - expected PASSED",
        "FAILED tests/test_api.py::test_parse[bad] - AssertionError: PASSED",
        ...Array.from({ length: 16 }, (_, i) => `trailing summary context ${i}`),
      ].join("\n"),
      stderr: "",
      exitCode: 1,
      timedOut: false,
      maxChars: 2000,
    });
    assert.equal(verboseMeta.collapsedLines, 5);
    assert.match(verboseMeta.text, /test_parse\[hello world\] FAILED - expected PASSED/);
    assert.match(verboseMeta.text, /FAILED tests\/test_api\.py::test_parse\[bad\]/);

    // 2. Dot-progress files with 1-2+ dots and domain-word filenames (e.g. test_error_*.py) fold cleanly,
    //    while mixed/failed dot markers (..F., .E) are never folded
    const dotMeta = formatCompactCommandOutputWithMeta({
      stdout: [
        "tests/test_a.py . [ 10%]",
        "tests/test_b.py .. [ 20%]",
        "tests/test_error_handling.py .... [ 50%]",
        "tests/test_timeout_retry.py .. [ 75%]",
        "tests/test_mixed.py ..F. [ 85%]",
        "tests/test_err.py .E [ 95%]",
        ...Array.from({ length: 16 }, (_, i) => `dot summary tail ${i}`),
      ].join("\n"),
      stderr: "",
      exitCode: 1,
      timedOut: false,
      maxChars: 2000,
    });
    assert.equal(dotMeta.collapsedLines, 4);
    assert.doesNotMatch(dotMeta.text, /test_error_handling\.py \.\.\.\./);
    assert.match(dotMeta.text, /test_mixed\.py \.\.F\./);
    assert.match(dotMeta.text, /test_err\.py \.E/);

    // 3. Tight budget keeps generalized pytest root-cause headers (assert, builtin, bare Error/Exception/ExceptionGroup, dotted, custom *Error/*Exception)
    for (const rootLine of [
      "E       assert 1 == 2",
      "E   Exception: boom",
      "E   Error: failed",
      "E   ExceptionGroup: multiple failures",
      "E   FileNotFoundError: missing.json",
      "E   pydantic.ValidationError: 1 validation issue",
      "E   CustomDomainError: bad state",
    ]) {
      const tightRoot = formatCompactCommandOutputWithMeta({
        stdout: [
          ...Array.from({ length: 10 }, (_, i) => `tests/test_ok.py::test_ok_${i} PASSED [ 10%]`),
          ...Array.from({ length: 15 }, (_, i) => `unmatched setup detail ${i}`),
          "    def test_case():",
          rootLine,
          ...Array.from({ length: 60 }, (_, i) => `cascade traceback detail ${i} ${"z".repeat(30)}`),
          "FAILED tests/test_auth.py::test_token - assertion summary",
        ].join("\n"),
        stderr: "",
        exitCode: 1,
        timedOut: false,
        maxChars: 900,
      });
      assert.equal(tightRoot.truncated, true);
      assert.ok(tightRoot.text.includes(rootLine), `Missing root-cause line: ${rootLine}\n${tightRoot.text}`);
      assert.match(tightRoot.text, /FAILED tests\/test_auth\.py::test_token/);
    }

    // 4. Lowercase prose (`e  assert`) and non-exception `E   ...` detail lines are NOT promoted as root-cause headers
    for (const nonRoot of [
      "e   assert lowercase prose should not capture block",
      "E   my_error_var = 1",
      "E   +  where x = 42",
    ]) {
      const nonRootRes = formatCompactCommandOutputWithMeta({
        stdout: [
          ...Array.from({ length: 12 }, (_, i) => `setup detail ${i} ${"s".repeat(30)}`),
          nonRoot,
          ...Array.from({ length: 15 }, (_, i) => `filler line ${i} ${"x".repeat(40)}`),
          "E   ValueError: real uppercase pytest error",
          ...Array.from({ length: 20 }, (_, i) => `tail line ${i}`),
        ].join("\n"),
        stderr: "",
        exitCode: 1,
        timedOut: false,
        maxChars: 550,
      });
      assert.ok(!nonRootRes.text.includes(nonRoot), `Unexpectedly promoted non-root line: ${nonRoot}\n${nonRootRes.text}`);
      assert.match(nonRootRes.text, /E\s+ValueError: real uppercase pytest error/);
    }
    // `E   error = 1` matches generic `\berror\b` (keeps only i-1..i+1), NOT root-cause header (which expands to i+8)
    const lowerErrorAssign = formatCompactCommandOutputWithMeta({
      stdout: [
        ...Array.from({ length: 12 }, (_, i) => `setup detail ${i} ${"s".repeat(20)}`),
        "E   error = 1",
        ...Array.from({ length: 12 }, (_, i) => `after_lower_err_${i} ${"n".repeat(25)}`),
        ...Array.from({ length: 40 }, (_, i) => `tail line ${i} ${"t".repeat(20)}`),
      ].join("\n"),
      stderr: "",
      exitCode: 1,
      timedOut: false,
      maxChars: 1200,
    });
    assert.ok(
      !lowerErrorAssign.text.includes("after_lower_err_5"),
      `Lowercase error assignment should not trigger +8 root-cause block:\n${lowerErrorAssign.text}`,
    );

    // 5. Adversarial unbalanced bracket & repeated `.py::` lines stay strictly linear-time
    for (const advLine of [
      `tests/test_adv.py::test_x[${"[a".repeat(15_000)} PASSED`,
      `${"a.py::".repeat(8_000)} FAIL`,
    ]) {
      const start = performance.now();
      const adv = formatCompactCommandOutputWithMeta({
        stdout: [
          advLine,
          ...Array.from({ length: 16 }, (_, i) => `adv tail ${i}`),
        ].join("\n"),
        stderr: "",
        exitCode: 1,
        timedOut: false,
        maxChars: 1000,
      });
      const elapsedMs = performance.now() - start;
      assert.ok(elapsedMs < 150, `Expected linear-time < 150ms, took ${elapsedMs.toFixed(1)}ms`);
      assert.equal(adv.collapsedLines, 0);
    }
  });

  it("extracts crisp 1-line pass summaries across runners, monorepo prefixes, Vitest 2/3, fast Mocha, and stays linear-time", () => {
    // 1. SGR / cursor-prefixed \x1B[K spinner cleanup (\r\x1B[0m\x1B[K) vs plain SGR overwrite
    const sgrSpinnerRaw =
      "\x1B[33m⠋ Compiling...\x1B[0m\r\x1B[0m\x1B[K\n" +
      "⠙ Linking...\r\x1B[?25h\x1B[1;32m\x1B[0K\n" +
      "progress 10%\r\x1B[0m\x1B[Kprogress 100%\n" +
      "keep-me\r\x1B[0m";
    assert.equal(normalizeTerminalOutput(sgrSpinnerRaw), "progress 100%\nkeep-me");

    // 2. node --test spec reporter: drops npm banners, individual checks, suites 0; keeps tests/pass/fail
    const nodeTestOut = [
      "> @app/core@1.0.0 test",
      "> node --test dist/*.test.mjs",
      "",
      "✔ handles 0 errors and ok payload (1.4ms)",
      "✔ parses passed token cleanly (0.6ms)",
      "ℹ tests 267",
      "ℹ suites 0",
      "ℹ pass 267",
      "ℹ fail 0",
      "ℹ cancelled 0",
      "ℹ skipped 0",
      "ℹ todo 0",
      "ℹ duration_ms 1423.456",
    ].join("\n");
    assert.equal(
      formatCompactCommandOutput({
        stdout: nodeTestOut,
        stderr: "",
        exitCode: 0,
        timedOut: false,
        maxChars: 500,
      }),
      "tests 267 | pass 267 | fail 0",
    );

    // node --test TAP reporter with non-zero skipped count
    const nodeTapOut = [
      "$ node --test --test-reporter=tap",
      "ok 1 - parses manifest",
      "# tests 12",
      "# suites 2",
      "# pass 10",
      "# fail 0",
      "# cancelled 0",
      "# skipped 2",
      "# todo 0",
      "# duration_ms 42.1",
    ].join("\n");
    assert.equal(
      formatCompactCommandOutput({
        stdout: nodeTapOut,
        stderr: "",
        exitCode: 0,
        timedOut: false,
        maxChars: 500,
      }),
      "tests 12 | pass 10 | fail 0 | skipped 2",
    );

    // 3. Vitest 2/3, Jest, Pytest (dot + verbose), Cargo test, Go test, Mocha (timed + fast un-timed), and build tools
    const runnerCases: Array<{ name: string; stdout: string; expected: RegExp; absent?: RegExp }> = [
      {
        name: "vitest-2-3-realistic",
        stdout: [
          "> web@1.0.0 test",
          "> vitest run",
          " ✓ test/auth.test.ts (12 tests) 45ms",
          " ✓ test/router.test.ts (30 tests) 112ms",
          " ✓ built.test.ts (2 tests) 4ms",
          " Test Files  2 passed (2)",
          "      Tests  42 passed (42)",
          "   Start at  10:15:22",
          "   Duration  1.84s (transform 120ms, setup 0ms, collect 300ms, tests 68ms, environment 0ms, prepare 210ms)",
        ].join("\n"),
        expected: /^Test Files  2 passed \(2\) \| Tests  42 passed \(42\)$/,
        absent: /Duration|auth\.test\.ts|built\.test\.ts|68ms/,
      },
      {
        name: "vitest-duration-decimal-seconds",
        stdout: [
          " ✓ test/perf.test.ts (1 test) 1.24s",
          " Test Files  1 passed (1)",
          "      Tests  1 passed (1)",
          "   Duration  2.50s (transform 120ms, setup 0ms, collect 300ms, tests 1.24s)",
        ].join("\n"),
        expected: /^Test Files  1 passed \(1\) \| Tests  1 passed \(1\)$/,
        absent: /Duration|1\.24s/,
      },
      {
        name: "jest",
        stdout: [
          "PASS src/test-passed.test.ts",
          "Test Suites: 3 passed, 3 total",
          "Tests:       42 passed, 42 total",
          "Snapshots:   0 total",
          "Time:        1.234 s",
          "Ran all test suites.",
        ].join("\n"),
        expected: /^Test Suites: 3 passed, 3 total \| Tests:\s+42 passed, 42 total$/,
        absent: /Ran all test suites|test-passed\.test\.ts/,
      },
      {
        name: "pytest-dot",
        stdout: [
          "tests/test-passed.py ....                                       [100%]",
          "============================== 42 passed in 1.2s ===============================",
        ].join("\n"),
        expected: /^42 passed in 1\.2s$/,
        absent: /test-passed\.py/,
      },
      {
        name: "pytest-verbose",
        stdout: [
          "tests/test_api.py::test_login PASSED [ 50%]",
          "tests/test_api.py::test_logout PASSED [100%]",
          "============================== 2 passed in 0.12s ===============================",
        ].join("\n"),
        expected: /^2 passed in 0\.12s$/,
        absent: /test_api\.py/,
      },
      {
        name: "cargo test",
        stdout: [
          "   Compiling app v0.1.0 (/repo)",
          "running 42 tests",
          "test auth::ok_case ... ok",
          "test result: ok. 42 passed; 0 failed; 0 ignored; 0 measured; 0 filtered out; finished in 0.12s",
        ].join("\n"),
        expected: /^test result: ok\. 42 passed; 0 failed/,
        absent: /ok_case|running 42 tests/,
      },
      {
        name: "go test",
        stdout: [
          "=== RUN   TestRouter",
          "--- PASS: TestRouter (0.00s)",
          "--- PASS: TestRouter/returns-passed-response (0.00s)",
          "PASS",
          "ok  \tgithub.com/org/repo/pkg\t0.12s",
        ].join("\n"),
        expected: /^ok\s+github\.com\/org\/repo\/pkg\s+0\.12s$/,
        absent: /TestRouter/,
      },
      {
        name: "mocha-timed",
        stdout: [
          "  ✓ handles errors cleanly (2ms)",
          "  42 passing (156ms)",
        ].join("\n"),
        expected: /^42 passing \(156ms\)$/,
        absent: /handles errors cleanly/,
      },
      {
        name: "mocha-fast-untimed",
        stdout: [
          "  AuthService",
          "    ✓ validates passed status",
          "    ✓ handles 0 errors cleanly",
          "    ✔ parses ok payload",
          "  3 passing (12ms)",
        ].join("\n"),
        expected: /^3 passing \(12ms\)$/,
        absent: /validates passed status|handles 0 errors|parses ok payload/,
      },
      {
        name: "checkmark-real-summaries-preserved",
        stdout: [
          "Bundling assets...",
          "✓ Build succeeded",
        ].join("\n"),
        expected: /^✓ Build succeeded$/,
      },
      {
        name: "checkmark-all-tests-passed-preserved",
        stdout: [
          "Running integration suite...",
          "✔ All tests passed",
        ].join("\n"),
        expected: /^✔ All tests passed$/,
      },
      {
        name: "checkmark-built-dist-preserved",
        stdout: [
          "Bundling...",
          "✓ Built dist/app.mjs (40.2 KB)",
          "Done.",
        ].join("\n"),
        expected: /^✓ Built dist\/app\.mjs \(40\.2 KB\)$/,
        absent: /Done\./,
      },
      {
        name: "succeeded",
        stdout: [
          "> app@1.0.0 build",
          "> custom-bundler",
          "Bundling assets...",
          "Build succeeded in 0.8s",
        ].join("\n"),
        expected: /^Build succeeded in 0\.8s$/,
        absent: /app@1\.0\.0/,
      },
      {
        name: "esbuild",
        stdout: [
          "> app@1.0.0 build",
          "> node scripts/build.mjs",
          "Built dist/mcp-server.mjs (402.3 KB)",
        ].join("\n"),
        expected: /^Built dist\/mcp-server\.mjs \(402\.3 KB\)$/,
        absent: /app@1\.0\.0/,
      },
      {
        name: "standalone-timing-duration-not-matched",
        stdout: [
          "All 10 tests passed",
          "Timing breakdown: transform 120ms, tests 68ms, setup 0ms",
        ].join("\n"),
        expected: /^All 10 tests passed$/,
        absent: /68ms/,
      },
      {
        name: "non-monorepo-two-word-colon-label-preserved",
        stdout: [
          "Scanning workspace...",
          "Total tests: 42",
          "Done.",
        ].join("\n"),
        expected: /^Total tests: 42$/,
        absent: /Done\./,
      },
    ];
    for (const c of runnerCases) {
      const out = formatCompactCommandOutput({
        stdout: c.stdout,
        stderr: "",
        exitCode: 0,
        timedOut: false,
        maxChars: 500,
      });
      assert.match(out, c.expected, `${c.name}: got ${JSON.stringify(out)}`);
      if (c.absent) {
        assert.doesNotMatch(out, c.absent, `${c.name}: unexpected noise in ${JSON.stringify(out)}`);
      }
      assert.ok(!out.includes("\n"), `${c.name}: expected 1 line, got ${JSON.stringify(out)}`);
    }

    // 4. Monorepo-prefixed pass summaries (all 5 @INK-Q repros + prefixed Vitest 2/3)
    const monorepoCases: Array<{ name: string; stdout: string; expected: string }> = [
      {
        name: "mono-go-ok-not-cache-bypass",
        stdout: [
          "api:test: ok  \tgithub.com/org/repo/pkg\t0.12s",
          "api:test: cache bypass, force executing abc123",
        ].join("\n"),
        expected: "api:test: ok  \tgithub.com/org/repo/pkg\t0.12s",
      },
      {
        name: "mono-mocha-no-individual-leak",
        stdout: [
          "api:test: ✔ validates passed payload (0.5ms)",
          "api:test: 42 passing (100ms)",
        ].join("\n"),
        expected: "api:test: 42 passing (100ms)",
      },
      {
        name: "mono-cargo-no-running-leak",
        stdout: [
          "api:test: running 42 tests",
          "api:test: test result: ok. 42 passed; 0 failed",
        ].join("\n"),
        expected: "api:test: test result: ok. 42 passed; 0 failed",
      },
      {
        name: "mono-pytest-no-progress-or-asymmetric-equals",
        stdout: [
          "api:test: tests/test-passed.py .... [100%]",
          "api:test: ===== 42 passed in 1.2s =====",
        ].join("\n"),
        expected: "api:test: 42 passed in 1.2s",
      },
      {
        name: "mono-esbuild-built-matches-inner",
        stdout: [
          "web:build: Built dist/app.mjs (40.2 KB)",
          "web:build: Done.",
        ].join("\n"),
        expected: "web:build: Built dist/app.mjs (40.2 KB)",
      },
      {
        name: "mono-vitest-2-3",
        stdout: [
          "web:test: > web@1.0.0 test",
          "web:test: ✓ test/auth.test.ts (12 tests) 45ms",
          "web:test: Test Files  2 passed (2)",
          "web:test: Tests  42 passed (42)",
          "web:test: Duration  1.84s (transform 120ms, setup 0ms, collect 300ms, tests 68ms)",
        ].join("\n"),
        expected: "web:test: Test Files  2 passed (2) | web:test: Tests  42 passed (42)",
      },
      {
        name: "mono-pnpm-path-prefix",
        stdout: [
          "packages/api test: tests/test-passed.py .... [100%]",
          "packages/api test: ===== 18 passed in 0.4s =====",
        ].join("\n"),
        expected: "packages/api test: 18 passed in 0.4s",
      },
      {
        name: "mono-multi-colon-task-prefix",
        stdout: [
          "api:test:unit: ✔ validates passed payload (0.5ms)",
          "api:test:unit: 42 passing (100ms)",
        ].join("\n"),
        expected: "api:test:unit: 42 passing (100ms)",
      },
    ];
    for (const mc of monorepoCases) {
      const out = formatCompactCommandOutput({
        stdout: mc.stdout,
        stderr: "",
        exitCode: 0,
        timedOut: false,
        maxChars: 500,
      });
      assert.equal(out, mc.expected, `${mc.name}: got ${JSON.stringify(out)}`);
    }

    // 5. Oversized pass summary remains strictly 1 line <= 320 chars
    const longPass = formatCompactCommandOutput({
      stdout: `PASS_SUMMARY: ${"x".repeat(450)} passed`,
      stderr: "",
      exitCode: 0,
      timedOut: false,
      maxChars: 500,
    });
    assert.ok(longPass.length <= 320);
    assert.ok(!longPass.includes("\n"));
    assert.ok(longPass.endsWith("..."));

    // 6. Adversarial 60K inputs stay strictly linear O(N)
    const advStart = performance.now();
    const sgrAdv = `spinner\r${"\x1B[0m".repeat(15_000)}done`;
    assert.equal(normalizeTerminalOutput(sgrAdv), "done");
    const summaryAdv = [
      "=".repeat(60_000) + "x",
      `tests${" ".repeat(60_000)}x`,
      `tests ${"1".repeat(60_000)}ms`,
      `${"a/".repeat(30_000)}x`,
      `✓ |${"a".repeat(60_000)}`,
      `✓ ${"a.ts".repeat(15_000)}x`,
      `${"a.py".repeat(15_000)}x`,
      "42 passed in 0.1s",
    ].join("\n");
    assert.equal(
      formatCompactCommandOutput({
        stdout: summaryAdv,
        stderr: "",
        exitCode: 0,
        timedOut: false,
        maxChars: 500,
      }),
      "42 passed in 0.1s",
    );
    const advElapsed = performance.now() - advStart;
    assert.ok(advElapsed < 300, `Expected linear-time < 300ms, took ${advElapsed.toFixed(1)}ms`);
  });

  it("surfaces hardened Exit-0 warning/skipped/0-test signals without false positives on test names or truncation loss", () => {
    // 1. Clean passing output adds 0 extra noise
    const clean = formatCompactCommandOutput({
      stdout: "✓ 42 tests passed in 1.2s\n0 warnings, 0 errors\n",
      stderr: "",
      exitCode: 0,
      timedOut: false,
      maxChars: 1000,
    });
    assert.doesNotMatch(clean, /WARNING:|skipped|warning\s*\(e\.g\./i);

    // 2. Zero-test false passes trigger explicit warning (pytest, node --test spec `ℹ tests 0`, and non-TTY TAP `# tests 0`)
    for (const [label, out] of [
      ["pytest", "collected 0 items\nno tests ran in 0.01s\n"],
      ["node-spec", "ℹ tests 0\nℹ suites 0\nℹ pass 0\nℹ fail 0\nℹ duration_ms 12.1\n"],
      ["node-tap", "# tests 0\n# suites 0\n# pass 0\n# fail 0\n# duration_ms 8.4\n"],
    ] as const) {
      const res = formatCompactCommandOutput({
        stdout: out,
        stderr: "",
        exitCode: 0,
        timedOut: false,
        maxChars: 1000,
      });
      assert.match(res, /\[WARNING: 0 tests ran!\]/, `${label}: got ${JSON.stringify(res)}`);
    }

    // 3. Hidden non-zero skipped count on an earlier line surfaces on compact Exit 0
    const hiddenSkip = formatCompactCommandOutput({
      stdout: [
        "Tests: 3 skipped, 12 passed",
        "Compiled 12 modules",
        "Built in 0.8s",
        "Done in 1.4s",
      ].join("\n"),
      stderr: "",
      exitCode: 0,
      timedOut: false,
      maxChars: 1000,
    });
    assert.equal(hiddenSkip, "Built in 0.8s | Done in 1.4s [3 skipped]");

    // 4. Compiler / linter warnings on Exit 0 surface count + sample
    const lintWarns = formatCompactCommandOutput({
      stdout: [
        "src/a.ts:12:5 warning TS6133: 'unusedA' is declared but its value is never read.",
        "src/b.ts:24:3 warning TS6133: 'unusedB' is declared but its value is never read.",
        "src/c.ts:30:1 warning: deprecated API usage",
        "Built in 0.85s",
      ].join("\n"),
      stderr: "",
      exitCode: 0,
      timedOut: false,
      maxChars: 1000,
    });
    assert.match(lintWarns, /Built in 0\.85s \[3 warnings \(e\.g\./);

    // 5. Passing test case names & test/suite headers (TAP `# Subtest:`, Node spec `▶`, Go `=== RUN/PAUSE/CONT`)
    //    containing "warning", "warning:", "skipped", or "0 tests" NEVER trigger false positives
    const benignTestNames = formatCompactCommandOutput({
      stdout: [
        "> app@1.0.0 test",
        "> node --test --test-name-pattern='warning:'",
        "▶ handles warning: broken json gracefully and >3 skipped entries",
        "# Subtest: handles >3 skipped entries and emits warning: noisy",
        "api:test: # Subtest: handles 4 skipped items cleanly",
        "=== RUN   TestSkipped3Warning",
        "=== PAUSE TestSkipped3Warning",
        "=== CONT  TestSkipped3Warning",
        "✔ emits warning for broken json (1.2ms)",
        "✔ emits warning: broken json payload (0.8ms)",
        "✔ handles 3 skipped tasks cleanly (0.9ms)",
        "✔ returns collected 0 items on empty filter (0.4ms)",
        "ok 1 - handles 3 skipped tasks without WARN: noise",
        "api:test: ✔ handles 2 skipped retries with warning: fallback",
        "ℹ tests 6",
        "ℹ suites 0",
        "ℹ pass 6",
        "ℹ fail 0",
        "ℹ cancelled 0",
        "ℹ skipped 0",
        "ℹ todo 0",
        "ℹ duration_ms 14.2",
      ].join("\n"),
      stderr: "",
      exitCode: 0,
      timedOut: false,
      maxChars: 1000,
    });
    assert.equal(benignTestNames, "tests 6 | pass 6 | fail 0");

    // 5b. Real TAP `# skipped 3` and compiler warning lines STILL surface even alongside `# Subtest:` / `▶` headers
    const tapHeadersWithRealSignals = formatCompactCommandOutput({
      stdout: [
        "# Subtest: handles >9 skipped entries with warning: noisy",
        "▶ suite mentioning 8 skipped tasks",
        "src/a.ts:12:5 warning TS6133: unused var",
        "ok 1 - passes",
        "# tests 5",
        "# pass 2",
        "# fail 0",
        "# skipped 3",
        "Built in 0.4s",
        "Done in 0.5s",
      ].join("\n"),
      stderr: "",
      exitCode: 0,
      timedOut: false,
      maxChars: 1000,
    });
    assert.match(tapHeadersWithRealSignals, /\[3 skipped; 1 warning \(e\.g\. src\/a\.ts:12:5 warning TS6133: unused var\)\]$/);

    // 6. Signal tags are preserved when compact PASS summary overflows 300 chars (never chopped off)
    const longZeroMeta = formatCompactCommandOutputWithMeta({
      stdout: [
        "# tests 0",
        `SUMMARY_LINE: ${"x".repeat(380)} finished`,
      ].join("\n"),
      stderr: "",
      exitCode: 0,
      timedOut: false,
      maxChars: 300,
    });
    assert.equal(longZeroMeta.truncated, true);
    assert.ok(longZeroMeta.text.length <= 300, `Exceeded 300 chars: ${longZeroMeta.text.length}`);
    assert.ok(!longZeroMeta.text.includes("\n"));
    assert.ok(
      longZeroMeta.text.endsWith("[WARNING: 0 tests ran!]"),
      `Signal tag was chopped off: ${JSON.stringify(longZeroMeta.text)}`,
    );

    const longWarnMeta = formatCompactCommandOutputWithMeta({
      stdout: [
        "src/a.ts:12:5 warning TS6133: unused var",
        "Compiled 12 modules",
        `BUILD_OK: ${"y".repeat(380)} built in 1.2s`,
      ].join("\n"),
      stderr: "",
      exitCode: 0,
      timedOut: false,
      maxChars: 300,
    });
    assert.equal(longWarnMeta.truncated, true);
    assert.ok(longWarnMeta.text.length <= 300);
    assert.match(longWarnMeta.text, /\[1 warning \(e\.g\. src\/a\.ts:12:5 warning TS6133: unused var\)\]$/);
  });
});

import assert from "node:assert/strict";
import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import { decodeStringifiedCommandSpec, runChecks } from "../src/tools/run-checks.js";
import { hydrateErrorContext } from "../src/utils/error-hydrate.js";
import {
  WATCH_MODE_TIMEOUT_HINT,
  buildEnrichedPath,
  buildNonInteractiveCheckEnv,
  buildPowerShellUtf8Command,
  buildSpawnEnv,
  decodeProcessOutput,
  detectWatchModeHint,
  execBinaryAsync,
  extractExplicitWindowsPowerShellInvocation,
  findBinaryInPathSync,
  formatPowerShellCommand,
  getBundledRipgrepCandidates,
  needsPowerShellOnWindows,
  parseWindowsCodePage,
  resetEnrichedPathCache,
  resetRipgrepCache,
  resetWindowsShellCache,
  resolveBundledRipgrepBinary,
  resolveExplicitWindowsPowerShellExecPath,
  resolveRipgrepBinary,
  resolveWindowsPowerShell,
  runShellCommandAsync,
  unwrapTrivialWindowsPowerShellCommand,
  withNonInteractiveGitEnv,
} from "../src/utils/exec-utils.js";
import {
  fitSectionsToByteBudget,
  sliceSafeCharsTail,
  sliceUtf8BytesTail,
  truncateHeadTailWithByteNotice,
  truncateHeadTailWithNotice,
  truncateWithByteNotice,
  truncateWithNotice,
} from "../src/utils/output-filter.js";

describe("run_checks", () => {
  const nodeBin = JSON.stringify(process.execPath);

  it("executes multiple commands concurrently and compacts passing output", async () => {
    const start = Date.now();
    const res = await runChecks({
      concurrency: 3,
      outputMode: "compact",
      commands: [
        {
          name: "c1",
          command: `${nodeBin} -e "setTimeout(() => console.log('line1\\nline2\\nAll 10 tests passed'), 180)"`,
        },
        {
          name: "c2",
          command: `${nodeBin} -e "setTimeout(() => console.log('Build done in 0.2s'), 180)"`,
        },
        {
          name: "c3",
          command: `${nodeBin} -e "setTimeout(() => console.log('0 errors'), 180)"`,
        },
      ],
    });
    const elapsed = Date.now() - start;

    assert.equal(res.isError, false);
    assert.match(res.text, /Checks: 3\/3 passed/);
    assert.match(res.text, /\[PASS \d+ms\] c1/);
    assert.match(res.text, /All 10 tests passed/);
    // Should clearly execute concurrently rather than 3 * 180ms = 540ms+ serially
    assert.ok(elapsed < 480, `Expected concurrent execution <480ms, got ${elapsed}ms`);
  });

  it("extracts error lines on failure and strips ANSI escape codes", async () => {
    const script = [
      "for (let i = 0; i < 40; i++) console.log('info step ' + i);",
      "console.error('\\x1b[31mError: TS2322 type mismatch at src/a.ts:12\\x1b[0m');",
      "console.log('progress 10%\\rprogress 100%');",
      "process.exitCode = 2;",
    ].join(" ");

    const res = await runChecks({
      outputMode: "compact",
      commands: [{ name: "typecheck", command: `${nodeBin} -e "${script}"` }],
    });

    assert.equal(res.isError, false);
    assert.match(res.text, /Checks: 0\/1 passed, 1 failed/);
    assert.match(res.text, /FAIL \(exit 2\)/);
    assert.match(res.text, /Error: TS2322 type mismatch/);
    assert.doesNotMatch(res.text, /\x1b\[31m/);
    assert.match(res.text, /progress 100%/);
  });

  it("enforces command timeouts cleanly", async () => {
    const res = await runChecks({
      timeoutSec: 1,
      commands: [
        {
          name: "hang",
          command: `${nodeBin} -e "setTimeout(() => console.log('never'), 10000)"`,
        },
      ],
    });

    assert.equal(res.isError, false);
    assert.match(res.text, /TIMEOUT/);
  });

  it("finishes within the shared call budget and reports commands that never started", async () => {
    const budgetMs = 2_000;
    const start = Date.now();
    const res = await runChecks(
      {
        concurrency: 1,
        timeoutSec: 5,
        commands: [
          { name: "quick", command: `${nodeBin} -e "setTimeout(() => console.log('ok'), 300)"` },
          { name: "hang", command: `${nodeBin} -e "setTimeout(() => {}, 10000)"` },
          { name: "late", command: `${nodeBin} -e "console.log('late')"` },
        ],
      },
      budgetMs,
    );
    const elapsed = Date.now() - start;

    assert.ok(elapsed < budgetMs + 1_000, `call took ${elapsed}ms`);
    assert.match(res.text, /^Checks: 1\/3 passed, 1 failed, 1 not run \(call time budget of 2s used up/);
    assert.match(res.text, /\[PASS \d+ms\] quick/);
    assert.match(res.text, /## \[TIMEOUT \d+ms\] hang/);
    assert.match(res.text, /## \[NOT RUN\] late/);
  });

  it("supports full output mode and rejects invalid inputs", async () => {
    const full = await runChecks({
      outputMode: "full",
      commands: [`${nodeBin} -e "console.log('alpha\\nbeta\\ngamma')"`],
    });
    assert.equal(full.isError, false);
    assert.match(full.text, /alpha\nbeta\ngamma/);

    const empty = await runChecks({ commands: [] });
    assert.equal(empty.isError, true);

    const badSubCwd = await runChecks({
      commands: [{ name: "badcwd", command: "echo hi", cwd: "/nonexistent-agy-fast-dir-12345" }],
    });
    assert.equal(badSubCwd.isError, true);
    assert.match(badSubCwd.text, /does not exist/);

    // Non-string commands[i].cwd returns a clean validation error; boolean timeoutSec falls back
    const nonStrSubCwd = await runChecks({
      commands: [{ name: "bad-type", command: `${nodeBin} -e "0"`, cwd: 123 as unknown as string }],
    });
    assert.equal(nonStrSubCwd.isError, true);
    assert.match(nonStrSubCwd.text, /commands\[0\]\.cwd must be a string/);

    const boolTimeout = await runChecks({
      timeoutSec: false as unknown as number,
      commands: [{ name: "bool-timeout", command: `${nodeBin} -e "setTimeout(() => console.log('ok'), 1150)"` }],
    });
    assert.equal(boolTimeout.isError, false);
    assert.match(boolTimeout.text, /1\/1 passed/);
  });

  it("captures npm ERR! lines and respects tight maxChars across multiple failures", async () => {
    const npmErrScript = [
      "for (let i = 0; i < 80; i++) console.log('verbose build step number ' + i + ' padding padding');",
      "console.error('npm ERR! code ELIFECYCLE');",
      "console.error('npm ERR! errno 1');",
      "for (let i = 0; i < 40; i++) console.log('trailing line ' + i + ' padding padding');",
      "process.exitCode = 1;",
    ].join(" ");

    const res = await runChecks({
      outputMode: "compact",
      maxChars: 1200,
      commands: [
        { name: "npm-fail-1", command: `${nodeBin} -e "${npmErrScript}"` },
        { name: "npm-fail-2", command: `${nodeBin} -e "console.error('FAIL_TWO_MARKER'); process.exit(1)"` },
      ],
    });
    assert.equal(res.isError, false);
    assert.ok(res.text.length <= 1200, `Exceeded maxChars: ${res.text.length}`);
    assert.match(res.text, /npm ERR! code ELIFECYCLE/);
    assert.match(res.text, /FAIL_TWO_MARKER/);
  });

  it("circuit-breaks corrupted commands (boolean/null) and accepts stringified JSON arrays", async () => {
    const bad = await runChecks({
      commands: [true, null] as unknown as never[],
    });
    assert.equal(bad.isError, true);
    assert.match(bad.text, /nested argument serialization corruption/i);
    assert.match(bad.text, /commands\[0\]: received boolean \(true\)/);
    assert.match(bad.text, /commands\[1\]: received null/);

    const ok = await runChecks({
      commands: JSON.stringify([{ name: "json-ok", command: `${nodeBin} -e "console.log('ok')"` }]) as unknown as never[],
    });
    assert.equal(ok.isError, false);
    assert.match(ok.text, /\[PASS/);
  });

  it("recovers stringified JSON command objects instead of running JSON text as shell", async () => {
    // Observed live: commands: ["{\n  \"name\": \"audit\",\n  \"command\": \"...\"\n}"] used to run the
    // JSON text through the shell (exit 127) and surface as an ordinary "0/1 passed" result.
    const recovered = await runChecks({
      commands: [
        JSON.stringify({ name: "json-obj", command: `${nodeBin} -e "console.log('recovered')"` }, null, 2),
      ],
    });
    assert.equal(recovered.isError, false);
    assert.match(recovered.text, /\[PASS[^\]]*\] json-obj/);
    assert.doesNotMatch(recovered.text, /127/);

    const noCommand = await runChecks({ commands: ['{"name": "lint", "cmd": "npm run lint"}'] });
    assert.equal(noCommand.isError, true);
    assert.match(noCommand.text, /nested argument serialization corruption/i);
    assert.match(noCommand.text, /without a 'command' string/);

    const truncated = await runChecks({ commands: ['{\n  "name": "audit",\n  "command": "python -c \\"import json'] });
    assert.equal(truncated.isError, true);
    assert.match(truncated.text, /truncated JSON object text/);
    assert.match(truncated.text, /Do NOT retry/);

    const malformed = await runChecks({ commands: ['{"name": "audit", "command": "echo hi",}'] });
    assert.equal(malformed.isError, true);
    assert.match(malformed.text, /nested argument serialization corruption/i);
    assert.match(malformed.text, /received malformed JSON object text/);
    assert.match(malformed.text, /Do NOT retry/);

    const nonStringName = await runChecks({
      commands: [
        JSON.stringify({ name: 123, command: `${nodeBin} -e "console.log('ok')"` }),
        { name: 456, command: `${nodeBin} -e "console.log('ok')"` } as unknown as {
          name: string;
          command: string;
        },
      ],
    });
    assert.equal(nonStringName.isError, false);
    assert.match(nonStringName.text, /\[PASS[^\]]*\] check-1/);
    assert.match(nonStringName.text, /\[PASS[^\]]*\] check-2/);
  });

  it("keeps shell group commands and plain strings as shell commands", () => {
    assert.deepEqual(decodeStringifiedCommandSpec("{ echo a; echo b; }"), { kind: "shell" });
    assert.deepEqual(decodeStringifiedCommandSpec('{ "echo" hi; }'), { kind: "shell" });
    assert.deepEqual(decodeStringifiedCommandSpec("npm test"), { kind: "shell" });
    assert.deepEqual(decodeStringifiedCommandSpec("{}"), {
      kind: "corrupted",
      detail: "received JSON object text without a 'command' string",
    });
    assert.deepEqual(decodeStringifiedCommandSpec('{"name": "audit", "command": "echo hi",}'), {
      kind: "corrupted",
      detail: "received malformed JSON object text",
    });
    assert.deepEqual(decodeStringifiedCommandSpec(' {"command": "npm test", "timeoutSec": 30} '), {
      kind: "spec",
      spec: { command: "npm test", timeoutSec: 30 },
    });
  });

  it("detects PowerShell syntax vs cross-platform commands and formats quoted executables", () => {
    assert.equal(
      needsPowerShellOnWindows('node "$env:USERPROFILE\\.gemini\\dist\\benchmark.mjs" --help'),
      true,
    );
    assert.equal(
      needsPowerShellOnWindows('node "$Env:USERPROFILE\\dist\\benchmark.mjs" --help'),
      true,
    );
    assert.equal(
      needsPowerShellOnWindows("echo $ENV:PATH; echo $LastExitCode"),
      true,
    );
    assert.equal(
      needsPowerShellOnWindows("Get-ChildItem src | Select-Object -First 5"),
      true,
    );
    assert.equal(
      needsPowerShellOnWindows("if (Test-Path dist) { Write-Output $LASTEXITCODE }"),
      true,
    );
    assert.equal(needsPowerShellOnWindows("$x = 1; echo $x"), true);
    assert.equal(needsPowerShellOnWindows("echo $(Get-Date)"), true);
    assert.equal(needsPowerShellOnWindows('@("a", "b") -join ","'), true);

    // Cross-platform CLI tools and quoted patterns must NOT false-positive as PowerShell
    assert.equal(needsPowerShellOnWindows("npm test"), false);
    assert.equal(needsPowerShellOnWindows("npm run test-unit"), false);
    assert.equal(needsPowerShellOnWindows("start-server-and-test dev 3000 test"), false);
    assert.equal(needsPowerShellOnWindows("copy-webpack-plugin --version"), false);
    assert.equal(needsPowerShellOnWindows("wait-on http://localhost:3000 && npm test"), false);
    assert.equal(needsPowerShellOnWindows("start-storybook -p 6006"), false);
    assert.equal(needsPowerShellOnWindows("copy-files src dist"), false);
    assert.equal(needsPowerShellOnWindows("npm run build && test-runner"), false);
    assert.equal(needsPowerShellOnWindows('git log --grep="(set-cookie)"'), false);
    assert.equal(needsPowerShellOnWindows('git log --grep="(Get-Item)"'), false);
    assert.equal(needsPowerShellOnWindows('rg "(get-user|set-user)" src/'), false);
    assert.equal(
      needsPowerShellOnWindows('node -e "console.log(JSON.stringify({ msg: \\"(get-id)\\" }))"'),
      false,
    );
    assert.equal(needsPowerShellOnWindows("echo '$env:PATH'"), false);
    assert.equal(needsPowerShellOnWindows('rg "\\$env:FOO" src/'), false);
    assert.equal(
      needsPowerShellOnWindows('"D:\\Program Files\\nodejs\\node.exe" -e "console.log(1)"'),
      false,
    );
    assert.equal(needsPowerShellOnWindows("echo %USERPROFILE%"), false);
    assert.equal(
      needsPowerShellOnWindows('pwsh -NoProfile -Command "Write-Output ok"'),
      false,
    );

    // Quoted executable invocation vs PowerShell string expressions
    assert.equal(
      formatPowerShellCommand('"$Env:USERPROFILE\\bin\\tool.exe" --version'),
      '& "$Env:USERPROFILE\\bin\\tool.exe" --version',
    );
    assert.equal(
      formatPowerShellCommand("'C:\\Tools\\my`tool.exe' --help"),
      "& 'C:\\Tools\\my`tool.exe' --help",
    );
    assert.equal(formatPowerShellCommand('"hello" | Out-Null'), '"hello" | Out-Null');
    assert.equal(formatPowerShellCommand('"$Env:FOO" -eq "bar"'), '"$Env:FOO" -eq "bar"');
    assert.equal(formatPowerShellCommand('"{0}" -f $Env:USERNAME'), '"{0}" -f $Env:USERNAME');
    assert.equal(formatPowerShellCommand('"$Env:PATH".Split(\';\')'), '"$Env:PATH".Split(\';\')');
    assert.equal(formatPowerShellCommand('"$Env:USERPROFILE"[0]'), '"$Env:USERPROFILE"[0]');
    assert.equal(formatPowerShellCommand('"$Env:FOO" > out.txt'), '"$Env:FOO" > out.txt');
    assert.equal(formatPowerShellCommand('"$Env:FOO" 2> err.txt'), '"$Env:FOO" 2> err.txt');
    assert.equal(formatPowerShellCommand('"$Env:FOO" * 3'), '"$Env:FOO" * 3');
    assert.equal(formatPowerShellCommand('"$Env:A", "$Env:B"'), '"$Env:A", "$Env:B"');
    assert.equal(formatPowerShellCommand("'it''s' + $Env:FOO"), "'it''s' + $Env:FOO");
    assert.equal(formatPowerShellCommand('"a""b" -eq $Env:FOO'), '"a""b" -eq $Env:FOO');
    assert.equal(
      formatPowerShellCommand('node "$env:USERPROFILE\\a.js"'),
      'node "$env:USERPROFILE\\a.js"',
    );
    assert.equal(
      formatPowerShellCommand('"$env:FOO"\nGet-Date'),
      '"$env:FOO"\nGet-Date',
    );
    assert.equal(
      formatPowerShellCommand('"$env:FOO" \nGet-Date'),
      '"$env:FOO" \nGet-Date',
    );
    assert.equal(
      formatPowerShellCommand('"$env:FOO"  \t\r\nGet-Date'),
      '"$env:FOO"  \t\r\nGet-Date',
    );
    assert.equal(needsPowerShellOnWindows('echo "C:\\\\" && Get-ChildItem'), true);
    assert.equal(needsPowerShellOnWindows('echo "foo``" && Get-ChildItem'), true);

    // UTF-8 prefix guards non-console hosts and avoids BOM
    const wrapped = buildPowerShellUtf8Command('Write-Output "ok"');
    assert.match(wrapped, /try \{ \[Console\]::OutputEncoding = \[System\.Text\.UTF8Encoding\]::new\(\$false\) \} catch \{\}/);
    assert.match(wrapped, /\$OutputEncoding = \[System\.Text\.UTF8Encoding\]::new\(\$false\)/);
    assert.ok(wrapped.endsWith('Write-Output "ok"'));
  });

  it("resolves pwsh -> powershell.exe -> null fallback chain and caches probe results", async () => {
    try {
      resetWindowsShellCache();
      const probed: string[] = [];
      const first = await resolveWindowsPowerShell(async (bin) => {
        probed.push(bin);
        return bin === "pwsh";
      });
      const cached = await resolveWindowsPowerShell(async (bin) => {
        probed.push(`unexpected-${bin}`);
        return false;
      });
      assert.equal(first, "pwsh");
      assert.equal(cached, "pwsh");
      assert.deepEqual(probed, ["pwsh"]);

      resetWindowsShellCache();
      const fallbackProbed: string[] = [];
      const second = await resolveWindowsPowerShell(async (bin) => {
        fallbackProbed.push(bin);
        return bin === "powershell.exe";
      });
      assert.equal(second, "powershell.exe");
      assert.deepEqual(fallbackProbed, ["pwsh", "powershell.exe"]);

      resetWindowsShellCache();
      const noneProbed: string[] = [];
      const third = await resolveWindowsPowerShell(async (bin) => {
        noneProbed.push(bin);
        return false;
      });
      assert.equal(third, null);
      assert.deepEqual(noneProbed, ["pwsh", "powershell.exe"]);
    } finally {
      resetWindowsShellCache();
    }
  });

  it("routes unquoted Windows ';' chaining to PowerShell while keeping cmd.exe and PS 5.1-incompatible chains intact", () => {
    const mustRouteToPowerShell = [
      "agent-reach --version 2>&1; agent-reach --help 2>&1",
      "git status; git diff --stat",
      "node -v ; npm -v ; python --version",
      'echo "a && b"; echo "c || d"',
      "echo 'a && b'; echo 'c || d'",
      'echo "a; b"; echo "c; d"',
      'echo "C:\\\\"; echo ok',
      "echo a | findstr a; echo b",
      "dir C:\\; dir D:\\",
      '& "C:\\bin\\a.exe" -v; & "C:\\bin\\b.exe" -v',
      'echo a | & "C:\\bin\\b.exe"; echo c',
      'git log -n 5 --format="%h %s"; git status',
      'echo "set FOO=bar"; echo baz',
      'echo "if errorlevel 1"; echo baz',
      'echo "2>nul"; echo baz',
      "npm run build && echo $LASTEXITCODE; echo done",
      "call-api --check; echo done",
      "rem-tool --version; rem-tool --help",
      "goto-def --check; echo done",
    ];
    for (const cmd of mustRouteToPowerShell) {
      assert.equal(
        needsPowerShellOnWindows(cmd),
        true,
        `Expected PowerShell routing for: ${cmd}`,
      );
    }

    const mustStayOnCmd = [
      // Quoted semicolons only
      `node -e "console.log('a; b')"`,
      "echo 'foo; bar'",
      // Compact non-whitespace semicolon parameters
      "java -cp a.jar;b.jar Main",
      'java -cp a.jar;"C:\\Program Files\\b.jar" Main',
      'java -cp "C:\\a.jar";b.jar Main',
      'java -cp "C:\\a.jar";"C:\\b.jar" Main',
      "msbuild /p:Configuration=Release;Platform=x64",
      "cmake -DCMAKE_PREFIX_PATH=C:\\a;C:\\b .",
      "foo --opt=a;b",
      // Explicit cmd.exe env vars and syntax
      "echo %USERPROFILE%; echo done",
      'echo "%USERPROFILE%"; echo done',
      "echo %ProgramFiles(x86)%; echo done",
      "set FOO=bar; echo baz",
      "@set FOO=bar; echo baz",
      'set "FOO=bar"; echo baz',
      '@set "FOO=bar"; echo baz',
      'echo ok; set "FOO=bar"',
      "set /a x=1; echo done",
      "setlocal; echo done",
      "if errorlevel 1 echo fail; echo done",
      "if not exist dist mkdir dist; echo done",
      "if defined NODE_ENV echo ok; echo done",
      'if /i "a"=="A" echo eq; echo done',
      'if "a"=="b" echo eq; echo done',
      'for /f "tokens=1" %i in (a.txt) do echo %i; echo done',
      "cd /d D:\\project; dir",
      "rem note; see docs",
      ":: note; see docs",
      "echo a 2>nul; echo b 2>nul",
      // Mixed unquoted ';' with PowerShell 5.1-incompatible chain operators
      "npm run build && npm test; echo done",
      "npm test || echo fail; echo done",
      "echo a & echo b; echo c",
      '"C:\\bin\\a.exe" & echo b; echo c',
      "echo a&echo b; echo c",
      // Escaped, trailing, or leading semicolons
      "find . -exec echo {} \\; -print",
      "echo foo^; bar",
      "echo foo`; bar",
      "git status;",
      "git status;   ",
      "git status;   \ngit diff",
      "; echo leading",
    ];
    for (const cmd of mustStayOnCmd) {
      assert.equal(
        needsPowerShellOnWindows(cmd),
        false,
        `Expected cmd.exe routing for: ${cmd}`,
      );
    }
  });

  it("decodes UTF-8, truncated UTF-8 tails, and legacy codepage buffers cleanly", () => {
    assert.equal(parseWindowsCodePage("Active code page: 936\r\n"), "gb18030");
    assert.equal(parseWindowsCodePage("Active code page: 866\r\n"), "ibm866");
    assert.equal(parseWindowsCodePage("Active code page: 874\r\n"), "windows-874");
    assert.equal(parseWindowsCodePage("Active code page: 1253\r\n"), "windows-1253");
    assert.equal(parseWindowsCodePage("Active code page: 1255\r\n"), "windows-1255");
    assert.equal(parseWindowsCodePage("Active code page: 1257\r\n"), "windows-1257");
    assert.equal(parseWindowsCodePage("Active code page: 1258\r\n"), "windows-1258");
    assert.equal(parseWindowsCodePage("Active code page: 65001\r\n"), null);
    assert.equal(parseWindowsCodePage("no digits here"), null);

    const utf8 = Buffer.from("中文 UTF-8 输出 OK", "utf8");
    assert.equal(decodeProcessOutput(utf8, false, "gb18030"), "中文 UTF-8 输出 OK");

    // Simulate maxOutputBytes cutting a 3-byte UTF-8 character mid-sequence
    const midCut = Buffer.concat([Buffer.from("中文", "utf8"), Buffer.from([0xe8, 0xbe])]);
    assert.equal(decodeProcessOutput(midCut, true, "gb18030"), "中文");

    // GBK bytes for "'x' 不是"
    const gbk = Buffer.from("27782720b2bbcac7", "hex");
    assert.equal(decodeProcessOutput(gbk, false, "gb18030"), "'x' 不是");

    // Multi-line pure GBK preserves line endings and decodes every line
    const multiGbk = Buffer.from("27782720b2bbcac70d0a27792720b2bbcac7", "hex");
    assert.equal(decodeProcessOutput(multiGbk, false, "gb18030"), "'x' 不是\r\n'y' 不是");

    // Mixed UTF-8 + GBK lines (e.g. chained `python && node` on Windows CP936)
    // must keep valid UTF-8 lines intact instead of turning the whole buffer into mojibake
    const mixed = Buffer.concat([
      Buffer.from("ℹ pass 11\r\n", "utf8"),
      Buffer.from("构建产物校验通过 → 404\n", "utf8"),
      Buffer.from("27782720b2bbcac70d0a", "hex"),
      Buffer.from("尾部 UTF-8 保留", "utf8"),
    ]);
    assert.equal(
      decodeProcessOutput(mixed, false, "gb18030"),
      "ℹ pass 11\r\n构建产物校验通过 → 404\n'x' 不是\r\n尾部 UTF-8 保留",
    );

    // Mixed GBK line followed by a UTF-8 final line truncated mid-character
    const mixedTrunc = Buffer.concat([
      Buffer.from("27782720b2bbcac70a", "hex"),
      Buffer.from("中文", "utf8"),
      Buffer.from([0xe8, 0xbe]),
    ]);
    assert.equal(decodeProcessOutput(mixedTrunc, true, "gb18030"), "'x' 不是\n中文");
  });

  it("folds oversized command output with Head-Tail preservation and UTF-8/surrogate safety", async () => {
    const loneSurrogateRe =
      /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/;

    // Direct unit checks on Head-Tail helpers (ASCII, CJK, 4-byte emoji)
    const lines = [
      "HEAD_ROOT_CAUSE: TypeError at src/app.ts:12",
      ...Array.from({ length: 80 }, (_, i) => `middle noise line ${i}: ${"x".repeat(40)}`),
      "TAIL_FINAL_SUMMARY: 1 failed, 42 passed (1.2s)",
    ];
    const bigText = lines.join("\n");
    const folded = truncateHeadTailWithNotice(bigText, 420);
    assert.ok(folded.length <= 420, `expected <=420 chars, got ${folded.length}`);
    assert.match(folded, /HEAD_ROOT_CAUSE/);
    assert.match(folded, /\[truncated: folded \d+ middle chars; total \d+ chars\]/);
    assert.match(folded, /TAIL_FINAL_SUMMARY/);

    const emojiText = "头部日志🚀\n" + "中间数据🔥测试".repeat(200) + "\n尾部汇总✅完成";
    const foldedBytes = truncateHeadTailWithByteNotice(emojiText, 260);
    assert.ok(
      Buffer.byteLength(foldedBytes, "utf8") <= 260,
      `expected <=260 UTF-8 bytes, got ${Buffer.byteLength(foldedBytes, "utf8")}`,
    );
    assert.match(foldedBytes, /头部日志/);
    assert.match(foldedBytes, /\[truncated: folded \d+ middle bytes; total \d+ bytes\]/);
    assert.match(foldedBytes, /尾部汇总✅完成/);
    assert.equal(loneSurrogateRe.test(foldedBytes), false);

    // Tail slicers never create lone UTF-16 surrogates
    assert.equal(loneSurrogateRe.test(sliceSafeCharsTail("a" + "🚀".repeat(20), 5)), false);
    assert.equal(loneSurrogateRe.test(sliceUtf8BytesTail("a" + "🚀".repeat(20), 6)), false);
    assert.ok(Buffer.byteLength(sliceUtf8BytesTail("中文🚀测试", 7), "utf8") <= 7);

    // fitSectionsToByteBudget in head-tail mode preserves head + tail under tight byte cap
    const fitted = fitSectionsToByteBudget([emojiText], 500, 260, "\n\n", "head-tail");
    assert.ok(Buffer.byteLength(fitted, "utf8") <= 260);
    assert.match(fitted, /头部日志/);
    assert.match(fitted, /尾部汇总✅完成/);

    // Multi-section fitSectionsToByteBudget where BOTH maxChars and maxBytes bind must preserve all section headers
    const multiMixed = fitSectionsToByteBudget(
      [
        "## [FAIL] check-1\n" + "a".repeat(4500),
        "## [FAIL] check-2\n" + "b".repeat(4500),
        "## [FAIL] check-3\n" + "中".repeat(450) + "c".repeat(6000),
      ],
      8000,
      8800,
      "\n\n",
      "head-tail",
    );
    assert.ok(multiMixed.length <= 8000);
    assert.ok(Buffer.byteLength(multiMixed, "utf8") <= 8800);
    assert.match(multiMixed, /## \[FAIL\] check-1/);
    assert.match(multiMixed, /## \[FAIL\] check-2/);
    assert.match(multiMixed, /## \[FAIL\] check-3/);

    // Tight budgets on huge inputs never produce 0-content notices
    const tinyCharTrunc = truncateWithNotice("a".repeat(1_000_000), 49);
    assert.ok(tinyCharTrunc.length <= 49);
    assert.ok(!tinyCharTrunc.startsWith("\n... [truncated: showed 0"));
    const tinyByteTrunc = truncateWithByteNotice("a".repeat(1_000_000), 56);
    assert.ok(Buffer.byteLength(tinyByteTrunc, "utf8") <= 56);
    assert.ok(!tinyByteTrunc.startsWith("\n... [truncated: showed 0"));

    // End-to-end run_checks compact + full modes preserve actual stdout/stderr head AND tail
    // (dynamic token construction ensures tokens never appear in the echoed `$ node -e ...` line)
    const script = [
      "const h = String.fromCharCode(70,73,82,83,84) + '_OUT_HEAD';",
      "const t = String.fromCharCode(84,65,73,76) + '_OUT_END';",
      "console.error(h + ': Error in module A');",
      "for (let i = 0; i < 60; i++) console.error('Error: duplicate noisy failure line ' + i + ' ' + 'z'.repeat(60));",
      "console.error(t + ': 61 errors found in suite');",
      "process.exitCode = 1;",
    ].join(" ");
    const compactRes = await runChecks({
      outputMode: "compact",
      maxChars: 900,
      commands: [{ name: "head-tail-compact", command: `${nodeBin} -e ${JSON.stringify(script)}` }],
    });
    assert.equal(compactRes.isError, false);
    assert.ok(compactRes.text.length <= 900);
    assert.match(compactRes.text, /FIRST_OUT_HEAD: Error in module A/);
    assert.match(compactRes.text, /\[truncated: \d+ lines omitted\]/);
    assert.match(compactRes.text, /TAIL_OUT_END: 61 errors found in suite/);

    const fullRes = await runChecks({
      outputMode: "full",
      maxChars: 900,
      commands: [{ name: "head-tail-full", command: `${nodeBin} -e ${JSON.stringify(script)}` }],
    });
    assert.equal(fullRes.isError, false);
    assert.ok(fullRes.text.length <= 900);
    assert.match(fullRes.text, /FIRST_OUT_HEAD: Error in module A/);
    assert.match(fullRes.text, /\[truncated: folded \d+ middle chars; total [3-9]\d{3,} chars\]/);
    assert.match(fullRes.text, /TAIL_OUT_END: 61 errors found in suite/);
  });

  it("water-fills unused budget in full mode (with head-tail) and uses 2-pass tiered PASS+FAIL pooling in compact mode", async () => {
    const richCmd = (tag: string) =>
      `${nodeBin} -e "for (let i = 0; i < 60; i++) console.log('${tag}_LINE_' + String(i).padStart(2, '0') + '_' + 'x'.repeat(30)); console.log('${tag}' + '_END_TAIL');"`;

    const fullWf = await runChecks({
      outputMode: "full",
      maxChars: 8000,
      concurrency: 4,
      commands: [
        { name: "empty-1", command: `${nodeBin} -e "console.log('[]')"` },
        { name: "empty-2", command: `${nodeBin} -e "console.log('[]')"` },
        { name: "empty-3", command: `${nodeBin} -e "console.log('[]')"` },
        { name: "empty-4", command: `${nodeBin} -e "console.log('[]')"` },
        { name: "rich-1", command: richCmd("RICH1") },
        { name: "rich-2", command: richCmd("RICH2") },
        { name: "rich-3", command: richCmd("RICH3") },
        { name: "rich-4", command: richCmd("RICH4") },
      ],
    });
    assert.equal(fullWf.isError, false);
    assert.ok(fullWf.text.length <= 8000);
    assert.ok(Buffer.byteLength(fullWf.text, "utf8") <= 8_800);
    for (const tag of ["RICH1", "RICH2", "RICH3", "RICH4"]) {
      const matches = fullWf.text.match(new RegExp(`${tag}_LINE_\\d{2}_`, "g")) ?? [];
      assert.ok(matches.length >= 30, `Expected >=30 lines for ${tag}, got ${matches.length}`);
      assert.match(fullWf.text, new RegExp(`${tag}_END_TAIL`));
    }

    // Compact mode: PASS + short FAIL donate unused space to long FAIL; dynamic tokens avoid command-echo false positives
    const longFailScript = [
      "console.log('> @app/web@1.0.0 build');",
      "console.log('> vite build');",
      "console.log('vite v5.4.0 building for production...');",
      "console.log('transforming...');",
      "console.log('✓ 40 modules transformed.');",
      "console.log('rendering chunks...');",
      "console.log('computing gzip size...');",
      "for (let i = 0; i < 15; i++) console.log('dist/assets/chunk-' + i + '.js   12.34 kB │ gzip: 4.12 kB');",
      "console.log('✓ built in 1.10s');",
      "console.error('src/root.ts(1,1): error TS2304: FIRST_' + 'LONG_FAIL_ROOT');",
      "for (let i = 0; i < 45; i++) console.error('src/mid-' + i + '.ts(10,2): error TS2322: cascade line ' + i + ' ' + 'a'.repeat(30));",
      "console.error('src/end.ts(99,5): error TS2345: FINAL_' + 'LONG_FAIL_TAIL');",
      "process.exitCode = 1;",
    ].join(" ");

    const compactWf = await runChecks({
      outputMode: "compact",
      maxChars: 2400,
      commands: [
        { name: "pass-verbose", command: `${nodeBin} -e "console.log('PASS_SUMMARY: ' + 'p'.repeat(420) + ' passed')"` },
        { name: "fail-short", command: `${nodeBin} -e "console.error('Error: SHORT_' + 'FAIL_ONLY'); process.exit(1)"` },
        { name: "fail-long", command: `${nodeBin} -e ${JSON.stringify(longFailScript)}` },
      ],
    });
    assert.equal(compactWf.isError, false);
    assert.ok(compactWf.text.length <= 2400);
    assert.match(compactWf.text, /Error: SHORT_FAIL_ONLY/);
    assert.match(compactWf.text, /FIRST_LONG_FAIL_ROOT/);
    assert.match(compactWf.text, /FINAL_LONG_FAIL_TAIL/);
    const longFailSection = compactWf.text.split("## [FAIL")[2] ?? "";
    assert.ok(longFailSection.length > 1400, `Expected water-filled fail-long > 1400 chars, got ${longFailSection.length}`);

    // Mixed ASCII neutral lines + dense CJK failure lines must converge and preserve CJK tail <= 8800 UTF-8 bytes
    const mixedCjkScript = [
      "for (let i = 0; i < 400; i++) console.log('ascii neutral build log ' + i + ' ' + 'a'.repeat(30));",
      "console.error('Error: 首个中文根因_' + 'CJK_ROOT');",
      "for (let i = 0; i < 120; i++) console.error('Error: 中文编译报错详情行_' + i + '_类型不匹配需要检查字段定义和接口约束');",
      "console.error('Error: 最终中文尾部_' + 'CJK_TAIL_FINAL');",
      "process.exitCode = 1;",
    ].join(" ");
    const cjkRes = await runChecks({
      outputMode: "compact",
      maxChars: 8000,
      commands: [{ name: "cjk-mixed", command: `${nodeBin} -e ${JSON.stringify(mixedCjkScript)}` }],
    });
    assert.equal(cjkRes.isError, false);
    assert.ok(Buffer.byteLength(cjkRes.text, "utf8") <= 8_800);
    assert.match(cjkRes.text, /首个中文根因_CJK_ROOT/);
    assert.match(cjkRes.text, /最终中文尾部_CJK_TAIL_FINAL/);
    assert.doesNotMatch(cjkRes.text, /\uFFFD/);

    // Long-named PASS-heavy batch at tight maxChars: 550 must NEVER starve the sole FAIL command
    const longNamePasses = Array.from({ length: 10 }, (_, i) => ({
      name: `very-long-workspace-package-check-name-${String(i).padStart(2, "0")}`,
      command: `${nodeBin} -e "console.log('ok')"`,
    }));
    const starveRes = await runChecks({
      outputMode: "compact",
      maxChars: 550,
      concurrency: 4,
      commands: [
        ...longNamePasses,
        {
          name: "sole-fail",
          command: `${nodeBin} -e "console.error('Error: MUST_SEE_' + 'FAIL_CAUSE'); process.exit(1)"`,
        },
      ],
    });
    assert.equal(starveRes.isError, false);
    assert.ok(starveRes.text.length <= 550);
    assert.match(starveRes.text, /MUST_SEE_FAIL_CAUSE/);

    // Multiple long [NOT RUN] commands must share capped budget so timed-out command still keeps its output
    const notRunStarve = await runChecks({
      outputMode: "compact",
      concurrency: 1,
      maxChars: 800,
      commands: [
        {
          name: "timeout-cmd",
          timeoutSec: 1,
          command: `${nodeBin} -e "console.error('HANG_' + 'ROOT_CAUSE'); setTimeout(() => {}, 5000)"`,
        },
        ...Array.from({ length: 5 }, (_, i) => ({
          name: `not-run-${i}`,
          command: `${nodeBin} -e "const huge = '${"x".repeat(300)}'; console.log(huge)"`,
        })),
      ],
    }, 1050);
    assert.equal(notRunStarve.isError, false);
    assert.ok(notRunStarve.text.length <= 800);
    assert.match(notRunStarve.text, /TIMED OUT/);
    assert.match(notRunStarve.text, /HANG_ROOT_CAUSE/);
    assert.match(notRunStarve.text, /\[NOT RUN\] not-run-0/);
  });

  it("transparently unwraps only safe Windows powershell -Command wrappers around allowlisted CLI binaries", () => {
    // Safe allowlisted single-command wrappers -> unwrapped
    assert.equal(
      unwrapTrivialWindowsPowerShellCommand('powershell -Command "git status --short"'),
      "git status --short",
    );
    assert.equal(
      unwrapTrivialWindowsPowerShellCommand('powershell.exe -NoProfile -NonInteractive -NoLogo -c "npm test"'),
      "npm test",
    );
    assert.equal(
      unwrapTrivialWindowsPowerShellCommand("pwsh -NoP -Command 'rg \"foo bar\" src'"),
      'rg "foo bar" src',
    );
    assert.equal(
      unwrapTrivialWindowsPowerShellCommand("powershell -NoProfile -Command git log -n 5 --oneline"),
      "git log -n 5 --oneline",
    );
    assert.equal(
      unwrapTrivialWindowsPowerShellCommand('pwsh.exe -c "pytest -q tests/test_auth.py"'),
      "pytest -q tests/test_auth.py",
    );
    assert.equal(
      unwrapTrivialWindowsPowerShellCommand('powershell -Command "go test ./..."'),
      "go test ./...",
    );

    // Unsafe aliases, cmdlets, pipes, env vars, quoting edge cases, or extra flags -> NEVER unwrapped
    const mustKeepOriginal = [
      'powershell -Command "del temp.txt"',
      'powershell -Command "rm -Recurse -Force build"',
      'powershell -Command "ls -la"',
      'powershell -Command "dir"',
      'powershell -Command "echo hello"',
      'powershell -Command "curl https://example.com"',
      'powershell -Command "Get-ChildItem | Select-Object -First 5"',
      'powershell -Command "git status | findstr M"',
      'powershell -Command "git status && npm test"',
      'powershell -Command "git status; npm test"',
      'powershell -Command "git status > out.txt"',
      'powershell -Command "git log -n 5 --format=%H"',
      `powershell -Command "git log -n 5 --format='%h %s'"`,
      'powershell -Command "node -e $env:FOO"',
      'powershell -Command "git status" && echo done',
      'powershell -ExecutionPolicy Bypass -Command "git status"',
      'powershell -File build.ps1',
      'powershell -EncodedCommand Z2l0IHN0YXR1cw==',
      'powershell -WorkingDirectory C:\\repo -Command "git status"',
      'powershell -Command "git.ps1 status"',
      'powershell -Command "./git status"',
      'powershell -Command "node -e \\"console.log(1)\\""',
      "powershell -Command 'rg \"foo\\\\\" src'",
      'powershell -Command "rg foo\\\\"',
      'powershell -Command "rg foo\\\\\\\\"',
      'powershell -Command "rg \u2018foo bar\u2019 src"',
      'powershell -Command "git log \u2013oneline"',
      'powershell -Command "git\u00a0status"',
      "git status --short",
    ];
    for (const cmd of mustKeepOriginal) {
      assert.equal(
        unwrapTrivialWindowsPowerShellCommand(cmd),
        cmd,
        `Must NOT unwrap: ${cmd}`,
      );
    }
  });

  if (process.platform === "win32") {
    it("executes PowerShell $env: variables, UTF-8 Unicode output, and cmdlets cleanly on Windows", async () => {
      const prev = process.env.AGY_FAST_PWSH_TEST;
      process.env.AGY_FAST_PWSH_TEST = "pwsh_env_expanded_ok";
      try {
        const res = await runChecks({
          outputMode: "full",
          commands: [
            {
              name: "win-ps-env",
              command: `${nodeBin} -e "console.log(process.argv[1])" "$Env:AGY_FAST_PWSH_TEST"`,
            },
            {
              name: "win-ps-unicode",
              command: 'Write-Output "✔ 🚀 $Env:AGY_FAST_PWSH_TEST"',
            },
            {
              name: "win-missing-cmd-encoding",
              command: "agy_fast_nonexistent_cmd_xyz --version",
            },
          ],
        });
        assert.equal(res.isError, false);
        assert.match(res.text, /Checks: 2\/3 passed, 1 failed/);
        assert.match(res.text, /✔ 🚀 pwsh_env_expanded_ok/);
        assert.doesNotMatch(res.text, /\uFFFD/);
      } finally {
        if (prev === undefined) {
          delete process.env.AGY_FAST_PWSH_TEST;
        } else {
          process.env.AGY_FAST_PWSH_TEST = prev;
        }
      }
    });

    it("executes unquoted ';'-chained commands end-to-end on Windows without cmd.exe swallowing trailing commands", async () => {
      const res = await runChecks({
        outputMode: "full",
        commands: [
          {
            name: "win-semicolon-chain",
            command: `node -e "console.log('SEMI_' + 'FIRST')" 2>&1; node -e "console.log('SEMI_' + 'SECOND')" 2>&1`,
          },
          {
            name: "win-semicolon-call-op",
            command: `& ${nodeBin} -e "console.log('CALL_' + 'ONE')" 2>&1; & ${nodeBin} -e "console.log('CALL_' + 'TWO')" 2>&1`,
          },
        ],
      });
      assert.equal(res.isError, false);
      assert.match(res.text, /Checks: 2\/2 passed/);
      assert.match(res.text, /SEMI_FIRST[\r\n]+SEMI_SECOND/);
      assert.match(res.text, /CALL_ONE[\r\n]+CALL_TWO/);
    });

    it("executes explicit powershell -Command scripts directly with -NoProfile and UTF-8 OutputEncoding on Windows", async () => {
      const res = await runChecks({
        outputMode: "full",
        commands: [
          {
            name: "explicit-ps-double-quoted",
            command:
              'powershell -Command "Write-Output \'✔ 🚀 中文\'; Get-Item package.json | Select-Object -ExpandProperty Name"',
          },
          {
            name: "explicit-ps-single-quoted-pipe",
            command:
              "powershell -Command 'Write-Output \"single-pipe-ok\" | ForEach-Object { $_ }'",
          },
        ],
      });
      assert.equal(res.isError, false);
      assert.match(res.text, /Checks: 2\/2 passed/);
      assert.match(res.text, /✔ 🚀 中文/);
      assert.match(res.text, /package\.json/);
      assert.match(res.text, /single-pipe-ok/);
      assert.doesNotMatch(res.text, /\uFFFD/);
      assert.doesNotMatch(res.text, /Set-PSReadLineOption/);
    });

    it("falls back cleanly without crashing when taskkill is unavailable on command timeout", async () => {
      const savedEnv = { ...process.env };
      const savedPath = process.env.PATH;
      const savedSystemRoot = process.env.SystemRoot;
      const savedWindir = process.env.WINDIR;
      try {
        // 1. Empty PATH with intact SystemRoot resolves System32\taskkill.exe directly
        process.env.PATH = "";
        const resWithSysRoot = await execBinaryAsync(
          process.execPath,
          ["-e", "setTimeout(() => {}, 10000)"],
          { cwd: process.cwd(), timeoutMs: 250, env: savedEnv },
        );
        assert.equal(resWithSysRoot.timedOut, true);
        assert.notEqual(resWithSysRoot.signal, "SIGKILL");
        assert.ok(resWithSysRoot.durationMs < 1400, `expected prompt termination, got ${resWithSysRoot.durationMs}ms`);

        // 2. Empty PATH + missing SystemRoot/WINDIR emits async spawn ENOENT, handled by error listener + fallbackKill
        delete process.env.SystemRoot;
        delete process.env.WINDIR;
        const resNoTaskkill = await execBinaryAsync(
          process.execPath,
          ["-e", "setTimeout(() => {}, 10000)"],
          { cwd: process.cwd(), timeoutMs: 250, env: savedEnv },
        );
        assert.equal(resNoTaskkill.timedOut, true);
        assert.notEqual(resNoTaskkill.signal, "SIGKILL");
        assert.ok(resNoTaskkill.durationMs < 1400, `expected fallbackKill before settle timer, got ${resNoTaskkill.durationMs}ms`);

        // 3. Invalid SystemRoot (nonexistent bin + invalid cwd) also emits async ENOENT handled by fallbackKill
        process.env.SystemRoot = path.join(os.tmpdir(), "agy-fast-nonexistent-sysroot");
        const resBadSysRoot = await execBinaryAsync(
          process.execPath,
          ["-e", "setTimeout(() => {}, 10000)"],
          { cwd: process.cwd(), timeoutMs: 250, env: savedEnv },
        );
        assert.equal(resBadSysRoot.timedOut, true);
        assert.notEqual(resBadSysRoot.signal, "SIGKILL");
        assert.ok(resBadSysRoot.durationMs < 1400, `expected fallbackKill before settle timer, got ${resBadSysRoot.durationMs}ms`);
      } finally {
        if (savedPath === undefined) delete process.env.PATH;
        else process.env.PATH = savedPath;
        if (savedSystemRoot === undefined) delete process.env.SystemRoot;
        else process.env.SystemRoot = savedSystemRoot;
        if (savedWindir === undefined) delete process.env.WINDIR;
        else process.env.WINDIR = savedWindir;
      }
    });
  }

  it("injects non-interactive git env defaults without overriding caller values", async () => {
    const base: NodeJS.ProcessEnv = { CUSTOM_VAR: "keep" };
    const defaulted = withNonInteractiveGitEnv(base);
    assert.equal(defaulted.CUSTOM_VAR, "keep");
    assert.equal(defaulted.GIT_TERMINAL_PROMPT, "0");
    assert.equal(defaulted.GCM_INTERACTIVE, "never");
    assert.equal(base.GIT_TERMINAL_PROMPT, undefined);
    assert.equal(base.GCM_INTERACTIVE, undefined);

    const overridden = withNonInteractiveGitEnv({
      GIT_TERMINAL_PROMPT: "1",
      GCM_INTERACTIVE: "always",
    });
    assert.equal(overridden.GIT_TERMINAL_PROMPT, "1");
    assert.equal(overridden.GCM_INTERACTIVE, "always");

    // Plain shallow-cloned env objects on Windows must respect case-insensitive caller keys
    const winLower = withNonInteractiveGitEnv(
      { git_terminal_prompt: "1", gcm_interactive: "auto" },
      "win32",
    );
    assert.equal(winLower.git_terminal_prompt, "1");
    assert.equal(winLower.gcm_interactive, "auto");
    assert.equal(winLower.GIT_TERMINAL_PROMPT, undefined);
    assert.equal(winLower.GCM_INTERACTIVE, undefined);

    const posixLower = withNonInteractiveGitEnv(
      { git_terminal_prompt: "1", gcm_interactive: "auto" },
      "linux",
    );
    assert.equal(posixLower.GIT_TERMINAL_PROMPT, "0");
    assert.equal(posixLower.GCM_INTERACTIVE, "never");

    const prevPrompt = process.env.GIT_TERMINAL_PROMPT;
    const prevGcm = process.env.GCM_INTERACTIVE;
    try {
      delete process.env.GIT_TERMINAL_PROMPT;
      delete process.env.GCM_INTERACTIVE;
      const defaultRes = await runChecks({
        outputMode: "full",
        commands: [
          {
            name: "git-env-default",
            command: `${nodeBin} -e "console.log(process.env.GIT_TERMINAL_PROMPT, process.env.GCM_INTERACTIVE)"`,
          },
        ],
      });
      assert.equal(defaultRes.isError, false);
      assert.match(defaultRes.text, /\b0 never\b/);

      process.env.GIT_TERMINAL_PROMPT = "1";
      process.env.GCM_INTERACTIVE = "auto";
      const overrideRes = await runChecks({
        outputMode: "full",
        commands: [
          {
            name: "git-env-override",
            command: `${nodeBin} -e "console.log(process.env.GIT_TERMINAL_PROMPT, process.env.GCM_INTERACTIVE)"`,
          },
        ],
      });
      assert.equal(overrideRes.isError, false);
      assert.match(overrideRes.text, /\b1 auto\b/);
    } finally {
      if (prevPrompt === undefined) delete process.env.GIT_TERMINAL_PROMPT;
      else process.env.GIT_TERMINAL_PROMPT = prevPrompt;
      if (prevGcm === undefined) delete process.env.GCM_INTERACTIVE;
      else process.env.GCM_INTERACTIVE = prevGcm;
    }
  });

  it("surfaces OOM/fatal exit codes and POSIX signal names in run_checks output", async () => {
    const compactRes = await runChecks({
      outputMode: "compact",
      commands: [
        {
          name: "oom-exit-137",
          command: `${nodeBin} -e "process.exit(137)"`,
        },
      ],
    });
    assert.equal(compactRes.isError, false);
    assert.match(compactRes.text, /FAIL \(exit 137 \/ SIGKILL - possible OOM\)/);
    assert.match(compactRes.text, /Terminated \(exit 137 \/ SIGKILL - possible OOM\)/);

    const fullRes = await runChecks({
      outputMode: "full",
      commands: [
        {
          name: "segv-exit-139",
          command: `${nodeBin} -e "process.exit(139)"`,
        },
      ],
    });
    assert.equal(fullRes.isError, false);
    assert.match(fullRes.text, /\[FAIL \(exit 139 \/ SIGSEGV - segmentation fault\)\]/);

    if (process.platform !== "win32") {
      const sigRes = await runChecks({
        outputMode: "compact",
        commands: [
          {
            name: "direct-sigkill",
            command: `exec ${nodeBin} -e "process.kill(process.pid, 'SIGKILL')"`,
          },
        ],
      });
      assert.equal(sigRes.isError, false);
      assert.match(sigRes.text, /FAIL \(SIGKILL - possible OOM\)/);
      assert.match(sigRes.text, /Terminated by SIGKILL - possible OOM/);
    }
  });

  it("appends a parseable 1-line Example JSON on validation errors", async () => {
    const emptyRes = await runChecks({ commands: [] });
    assert.equal(emptyRes.isError, true);
    const match = emptyRes.text.match(/\nExample: (\{.*\})$/);
    assert.ok(match, emptyRes.text);
    assert.ok(Array.isArray(JSON.parse(match[1]!).commands));

    const missingCmd = await runChecks({ commands: [{ command: "   " }] });
    assert.equal(missingCmd.isError, true);
    assert.match(missingCmd.text, /\nExample: \{"commands":/);
  });

  it("extracts standalone explicit Windows powershell/pwsh -Command wrappers while preserving outer chains and custom flags", () => {
    assert.deepEqual(
      extractExplicitWindowsPowerShellInvocation(
        'powershell -Command "Get-ChildItem | Select-Object -First 5"',
      ),
      {
        requestedBin: "powershell.exe",
        script: "Get-ChildItem | Select-Object -First 5",
      },
    );
    assert.deepEqual(
      extractExplicitWindowsPowerShellInvocation(
        "pwsh.exe -NoLogo -NoP -c 'git status; npm test'",
      ),
      {
        requestedBin: "pwsh",
        script: "git status; npm test",
      },
    );
    assert.deepEqual(
      extractExplicitWindowsPowerShellInvocation("powershell.exe -Command Get-Date"),
      {
        requestedBin: "powershell.exe",
        script: "Get-Date",
      },
    );

    const mustReturnNull = [
      'powershell -Command "git status" && echo done',
      'powershell -Command "Get-Date" | findstr 2026',
      'powershell -ExecutionPolicy Bypass -Command "git status"',
      "powershell -File build.ps1",
      "powershell -EncodedCommand Z2l0IHN0YXR1cw==",
      'powershell -WorkingDirectory C:\\repo -Command "git status"',
      'powershell -Command "echo %USERPROFILE%"',
      'powershell -Command "node -e \\"console.log(1)\\""',
      'powershell -Command "rg foo\\\\"',
      'powershell -Command "echo a\necho b"',
      'powershell -NoProfile\n-Command "Get-Date"',
      'powershell\r\n -Command "Get-Date"',
      "git status --short",
    ];
    for (const cmd of mustReturnNull) {
      assert.equal(
        extractExplicitWindowsPowerShellInvocation(cmd),
        null,
        `Expected null for: ${cmd}`,
      );
    }
  });

  it("deduplicates concurrent legacy powershell.exe path probes and caches null when absent", async () => {
    resetWindowsShellCache();
    try {
      await resolveWindowsPowerShell(async (bin) => bin === "pwsh");
      let legacyProbes = 0;
      const mockLegacyProbe = async (bin: "pwsh" | "powershell.exe") => {
        legacyProbes++;
        await new Promise((r) => setTimeout(r, 20));
        return bin === "powershell.exe"
          ? "C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe"
          : null;
      };
      const [first, second] = await Promise.all([
        resolveExplicitWindowsPowerShellExecPath("powershell.exe", mockLegacyProbe),
        resolveExplicitWindowsPowerShellExecPath("powershell.exe", mockLegacyProbe),
      ]);
      assert.equal(
        first,
        "C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe",
      );
      assert.equal(second, first);
      assert.equal(legacyProbes, 1);

      const cached = await resolveExplicitWindowsPowerShellExecPath(
        "powershell.exe",
        mockLegacyProbe,
      );
      assert.equal(cached, first);
      assert.equal(legacyProbes, 1);

      resetWindowsShellCache();
      await resolveWindowsPowerShell(async (bin) => bin === "pwsh");
      let absentProbes = 0;
      const mockAbsentProbe = async () => {
        absentProbes++;
        return null;
      };
      assert.equal(
        await resolveExplicitWindowsPowerShellExecPath("powershell.exe", mockAbsentProbe),
        null,
      );
      assert.equal(
        await resolveExplicitWindowsPowerShellExecPath("powershell.exe", mockAbsentProbe),
        null,
      );
      assert.equal(absentProbes, 1);
    } finally {
      resetWindowsShellCache();
    }
  });

  it("appends a compact-mode tip when outputMode='full' truncates while passing commands emit stdout", async () => {
    const nodeBin = JSON.stringify(process.execPath);
    const prevSpill = process.env.AGY_FAST_SPILL;
    process.env.AGY_FAST_SPILL = "off";
    try {
      const res = await runChecks({
        outputMode: "full",
        maxChars: 900,
        commands: [
          {
            name: "verbose-pass",
            command: `${nodeBin} -e "for (let i = 0; i < 80; i++) console.log('PASS_LOG_LINE_' + i + '_' + 'x'.repeat(20))"`,
          },
          {
            name: "short-fail",
            command: `${nodeBin} -e "console.error('REAL_FAILURE_CAUSE'); process.exit(1)"`,
          },
        ],
      });
      assert.equal(res.isError, false);
      assert.ok(res.text.length <= 900, `Expected <= 900 chars, got ${res.text.length}`);
      assert.match(res.text, /Tip: omit outputMode \(defaults to "compact"\)/);

      // Passing command emitting only ANSI escape codes (normalized to "(no output)") must NOT trigger fullModeTip
      const ansiOnlyRes = await runChecks({
        outputMode: "full",
        maxChars: 900,
        commands: [
          {
            name: "ansi-only-pass",
            command: `${nodeBin} -e "process.stdout.write('\\x1b[2K\\r\\x1b[0m')"`,
          },
          {
            name: "verbose-fail",
            command: `${nodeBin} -e "for (let i = 0; i < 80; i++) console.error('FAIL_LOG_LINE_' + i + '_' + 'y'.repeat(20)); process.exitCode = 1"`,
          },
        ],
      });
      assert.equal(ansiOnlyRes.isError, false);
      assert.doesNotMatch(ansiOnlyRes.text, /Tip: omit outputMode/);
    } finally {
      if (prevSpill === undefined) delete process.env.AGY_FAST_SPILL;
      else process.env.AGY_FAST_SPILL = prevSpill;
    }
  });

  it("extracts compact pass summaries, shrinks all-PASS overflow with spill footer, and enforces <= 8800B multibyte clamp", async () => {
    const loneSurrogateRe =
      /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/;
    const spillFooterRe =
      /\n\.\.\. \[Full output saved: (.+?) \([^)]+\); inspect with read_file\(StartLine, EndLine\) or batch_search\]$/;
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "agy-fast-run-checks-"));
    const cacheDir = path.join(tmpDir, "cache");
    const prevCacheDir = process.env.AGY_FAST_CACHE_DIR;
    const prevSpill = process.env.AGY_FAST_SPILL;
    const prevGeminiHome = process.env.GEMINI_HOME;
    process.env.AGY_FAST_CACHE_DIR = cacheDir;
    delete process.env.AGY_FAST_SPILL;
    delete process.env.GEMINI_HOME;
    try {
      // 1. End-to-end node --test + SGR spinner + npm banner in compact mode (non-truncated -> no spill)
      // Use temp .mjs fixtures so Windows cmd.exe never alters backslash escapes or non-ASCII argv literals.
      const nodeTestScriptPath = path.join(tmpDir, "node-test-sim.mjs");
      await fs.writeFile(
        nodeTestScriptPath,
        [
          "process.stdout.write('> my-pkg@1.0.0 test\\n> node --test\\n');",
          "process.stdout.write('⠋ Running...\\r\\x1B[0m\\x1B[K\\n');",
          "process.stdout.write('✔ handles 0 errors (1.1ms)\\n');",
          "process.stdout.write('ℹ tests 48\\nℹ suites 0\\nℹ pass 48\\nℹ fail 0\\nℹ cancelled 0\\nℹ skipped 0\\nℹ todo 0\\nℹ duration_ms 95.4\\n');",
        ].join("\n"),
        "utf8",
      );
      const passSummaryRes = await runChecks({
        outputMode: "compact",
        commands: [{ name: "unit-tests", command: `${nodeBin} ${JSON.stringify(nodeTestScriptPath)}` }],
      });
      assert.equal(passSummaryRes.isError, false);
      assert.match(passSummaryRes.text, /\[PASS \d+ms\] unit-tests.*tests 48 \| pass 48 \| fail 0/);
      assert.doesNotMatch(passSummaryRes.text, /suites 0|my-pkg@1\.0\.0|Running\.\.\./);
      assert.doesNotMatch(passSummaryRes.text, /Full output saved:/);

      // 2. All-PASS short-summary overflow: individual summaries fit (< 300 chars), ONLY shrinkPassBlocks shrinks them -> MUST still trigger spill footer
      const shortPassScriptPath = path.join(tmpDir, "short-pass.mjs");
      await fs.writeFile(
        shortPassScriptPath,
        [
          "console.log('RAW_PASS_DETAIL_' + process.argv[2]);",
          "console.log('42 passed in 0.5s');",
        ].join("\n"),
        "utf8",
      );
      const longArgPad = "arg_".repeat(180);
      const allPassSpillRes = await runChecks({
        outputMode: "compact",
        maxChars: 1500,
        concurrency: 4,
        commands: Array.from({ length: 12 }, (_, i) => ({
          name: `suite-${String(i + 1).padStart(2, "0")}`,
          command: `${nodeBin} ${JSON.stringify(shortPassScriptPath)} id_${i + 1} ${longArgPad}`,
        })),
      });
      assert.equal(allPassSpillRes.isError, false);
      assert.ok(allPassSpillRes.text.length <= 1500, `got ${allPassSpillRes.text.length} chars`);
      assert.ok(
        Buffer.byteLength(allPassSpillRes.text, "utf8") <= 8_800,
        `Expected <= 8800B, got ${Buffer.byteLength(allPassSpillRes.text, "utf8")}B`,
      );
      assert.doesNotMatch(allPassSpillRes.text, /\[truncated: folded \d+ middle/);
      for (let i = 1; i <= 12; i++) {
        assert.match(
          allPassSpillRes.text,
          new RegExp(`^- \\[PASS \\d+ms\\] suite-${String(i).padStart(2, "0")}: 42 passed in 0\\.5s$`, "m"),
        );
      }
      const allPassSpillMatch = spillFooterRe.exec(allPassSpillRes.text);
      assert.ok(
        allPassSpillMatch,
        `Expected Full output saved spill footer on all-PASS shrink overflow:\n${allPassSpillRes.text}`,
      );
      const allPassSpillContent = await fs.readFile(allPassSpillMatch[1]!, "utf8");
      assert.match(allPassSpillContent, /RAW_PASS_DETAIL_id_1/);
      assert.match(allPassSpillContent, /RAW_PASS_DETAIL_id_12/);

      // 3. All-PASS batch exceeding 8800 UTF-8 bytes with CJK/emoji + long commands shrinks cleanly to 1-line summaries + spill footer
      const cjkPassScriptPath = path.join(tmpDir, "cjk-pass.mjs");
      await fs.writeFile(
        cjkPassScriptPath,
        "console.log('构建校验通过: ' + '中文测试🚀'.repeat(40) + ' passed');\n",
        "utf8",
      );
      const cmdPad = "pad_".repeat(120);
      const allPassOverflow = await runChecks({
        outputMode: "compact",
        maxChars: 8000,
        concurrency: 4,
        commands: Array.from({ length: 12 }, (_, i) => ({
          name: `套件-${String(i + 1).padStart(2, "0")}`,
          command: `${nodeBin} ${JSON.stringify(cjkPassScriptPath)} ${cmdPad}`,
        })),
      });
      assert.equal(allPassOverflow.isError, false);
      assert.ok(allPassOverflow.text.length <= 8000);
      assert.ok(
        Buffer.byteLength(allPassOverflow.text, "utf8") <= 8_800,
        `Expected <= 8800B, got ${Buffer.byteLength(allPassOverflow.text, "utf8")}B`,
      );
      assert.doesNotMatch(allPassOverflow.text, /\[truncated: folded \d+ middle/);
      assert.equal(loneSurrogateRe.test(allPassOverflow.text), false);
      assert.doesNotMatch(allPassOverflow.text, /\uFFFD/);
      assert.match(allPassOverflow.text, spillFooterRe);
      for (let i = 1; i <= 12; i++) {
        assert.match(
          allPassOverflow.text,
          new RegExp(`^- \\[PASS \\d+ms\\] 套件-${String(i).padStart(2, "0")}`, "m"),
        );
      }

      // 4. Adversarial failure with dense 4-byte emoji tail respects hard <= 8800B UTF-8 clamp AND preserves spill footer
      const emojiFailScriptPath = path.join(tmpDir, "emoji-fail.mjs");
      await fs.writeFile(
        emojiFailScriptPath,
        [
          "for (let i = 0; i < 60; i++) console.log('ascii neutral log ' + i + ' ' + 'a'.repeat(40));",
          "console.error('Error: ' + '🚀'.repeat(4000) + ' TAIL_END');",
          "process.exitCode = 1;",
        ].join("\n"),
        "utf8",
      );
      const emojiFailRes = await runChecks({
        outputMode: "compact",
        maxChars: 8000,
        commands: [{ name: "emoji-fail", command: `${nodeBin} ${JSON.stringify(emojiFailScriptPath)}` }],
      });
      assert.equal(emojiFailRes.isError, false);
      assert.ok(emojiFailRes.text.length <= 8000);
      assert.ok(
        Buffer.byteLength(emojiFailRes.text, "utf8") <= 8_800,
        `Expected <= 8800B, got ${Buffer.byteLength(emojiFailRes.text, "utf8")}B`,
      );
      assert.equal(loneSurrogateRe.test(emojiFailRes.text), false);
      assert.doesNotMatch(emojiFailRes.text, /\uFFFD/);
      const emojiSpillMatch = spillFooterRe.exec(emojiFailRes.text);
      assert.ok(
        emojiSpillMatch,
        `Expected Full output saved spill footer on dense emoji failure:\n${emojiFailRes.text.slice(-300)}`,
      );
      const emojiSpillContent = await fs.readFile(emojiSpillMatch[1]!, "utf8");
      assert.match(emojiSpillContent, /TAIL_END/);
    } finally {
      if (prevCacheDir === undefined) delete process.env.AGY_FAST_CACHE_DIR;
      else process.env.AGY_FAST_CACHE_DIR = prevCacheDir;
      if (prevSpill === undefined) delete process.env.AGY_FAST_SPILL;
      else process.env.AGY_FAST_SPILL = prevSpill;
      if (prevGeminiHome === undefined) delete process.env.GEMINI_HOME;
      else process.env.GEMINI_HOME = prevGeminiHome;
      await fs.rm(tmpDir, { recursive: true, force: true });
    }
  });

  it("supports failFast in-flight cancellation, queued skip, all-pass, default compatibility, and AbortSignal", async () => {
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "agy-fast-fail-fast-"));
    const waitPidDead = async (pid: number, maxWaitMs = 1500): Promise<boolean> => {
      const deadline = Date.now() + maxWaitMs;
      while (Date.now() < deadline) {
        try {
          process.kill(pid, 0);
        } catch (err) {
          const code = (err as NodeJS.ErrnoException)?.code;
          if (code === "ESRCH") return true;
        }
        await new Promise((r) => setTimeout(r, 25));
      }
      return false;
    };

    try {
      // Reusable Windows-safe .mjs fixtures
      const slowScript = path.join(tmpDir, "slow.mjs");
      await fs.writeFile(
        slowScript,
        [
          'import fs from "node:fs";',
          "const [pidFile, doneFile] = process.argv.slice(2);",
          'if (pidFile) fs.writeFileSync(pidFile, String(process.pid), "utf8");',
          'console.error("NOISY_CANCELLED_STDERR_SHOULD_BE_SUPPRESSED");',
          "setTimeout(() => {",
          '  if (doneFile) fs.writeFileSync(doneFile, "RAN", "utf8");',
          "}, 15_000);",
        ].join("\n"),
        "utf8",
      );

      const waitThenFailScript = path.join(tmpDir, "wait-then-fail.mjs");
      await fs.writeFile(
        waitThenFailScript,
        [
          'import fs from "node:fs";',
          "const [pidFile, marker] = process.argv.slice(2);",
          "const deadline = Date.now() + 4_000;",
          "while (pidFile && !fs.existsSync(pidFile) && Date.now() < deadline) {",
          "  await new Promise((r) => setTimeout(r, 15));",
          "}",
          "console.error(marker || 'ROOT_CAUSE_FAIL_MARKER');",
          "process.exit(1);",
        ].join("\n"),
        "utf8",
      );

      const quickFailScript = path.join(tmpDir, "quick-fail.mjs");
      await fs.writeFile(
        quickFailScript,
        [
          "setTimeout(() => {",
          '  console.error("QUICK_FAIL_MARKER");',
          "  process.exit(1);",
          "}, 50);",
        ].join("\n"),
        "utf8",
      );

      const markerScript = path.join(tmpDir, "write-marker.mjs");
      await fs.writeFile(
        markerScript,
        [
          'import fs from "node:fs";',
          "const [markerFile] = process.argv.slice(2);",
          'fs.writeFileSync(markerFile, "EXECUTED", "utf8");',
          'console.log("MARKER_OK");',
        ].join("\n"),
        "utf8",
      );

      // 1. Concurrent in-flight abort (concurrency: 4)
      const slowPidFile = path.join(tmpDir, "slow-1.pid");
      const slowDoneFile = path.join(tmpDir, "slow-1.done");
      const start1 = Date.now();
      const abortRes = await runChecks({
        cwd: tmpDir,
        failFast: true,
        concurrency: 4,
        commands: [
          {
            name: "fast-fail",
            command: `${nodeBin} ${JSON.stringify(waitThenFailScript)} ${JSON.stringify(slowPidFile)} ROOT_CAUSE_FAIL_MARKER`,
          },
          {
            name: "slow-hang",
            command: `${nodeBin} ${JSON.stringify(slowScript)} ${JSON.stringify(slowPidFile)} ${JSON.stringify(slowDoneFile)}`,
          },
        ],
      });
      const elapsed1 = Date.now() - start1;

      assert.equal(abortRes.isError, false);
      assert.ok(elapsed1 < 3_000, `Expected failFast abort in <3000ms, got ${elapsed1}ms`);
      assert.match(
        abortRes.text,
        /^Checks: 0\/2 passed, 1 failed, 1 cancelled \(failFast\) \(wall: \d+ms\)/,
      );
      assert.match(abortRes.text, /## \[FAIL \(exit 1\) \d+ms\] fast-fail/);
      assert.match(abortRes.text, /ROOT_CAUSE_FAIL_MARKER/);
      assert.match(abortRes.text, /- \[CANCELLED \d+ms\] slow-hang .*: cancelled \(failFast\)/);
      assert.doesNotMatch(abortRes.text, /NOISY_CANCELLED_STDERR_SHOULD_BE_SUPPRESSED/);
      assert.equal(await fs.access(slowDoneFile).then(() => true, () => false), false);
      const slowPid = Number.parseInt((await fs.readFile(slowPidFile, "utf8")).trim(), 10);
      assert.ok(Number.isInteger(slowPid) && slowPid > 0, `Invalid pid: ${slowPid}`);
      assert.equal(await waitPidDead(slowPid), true, `Orphan child pid ${slowPid} still alive`);

      // 2. Queued command skip (concurrency: 1)
      const skipMarker1 = path.join(tmpDir, "skip-1.marker");
      const skipMarker2 = path.join(tmpDir, "skip-2.marker");
      const skipRes = await runChecks({
        cwd: tmpDir,
        failFast: true,
        concurrency: 1,
        commands: [
          { name: "first-fail", command: `${nodeBin} ${JSON.stringify(quickFailScript)}` },
          {
            name: "queued-1",
            command: `${nodeBin} ${JSON.stringify(markerScript)} ${JSON.stringify(skipMarker1)}`,
          },
          {
            name: "queued-2",
            command: `${nodeBin} ${JSON.stringify(markerScript)} ${JSON.stringify(skipMarker2)}`,
          },
        ],
      });
      assert.equal(skipRes.isError, false);
      assert.match(
        skipRes.text,
        /^Checks: 0\/3 passed, 1 failed, 2 skipped \(failFast\) \(wall: \d+ms\)/,
      );
      assert.match(skipRes.text, /QUICK_FAIL_MARKER/);
      assert.match(skipRes.text, /- \[SKIPPED\] queued-1 .*: skipped \(failFast\)/);
      assert.match(skipRes.text, /- \[SKIPPED\] queued-2 .*: skipped \(failFast\)/);
      assert.equal(await fs.access(skipMarker1).then(() => true, () => false), false);
      assert.equal(await fs.access(skipMarker2).then(() => true, () => false), false);

      // 2b. Mixed in-flight cancel + queued skip (concurrency: 2)
      const mixPidFile = path.join(tmpDir, "mix-slow.pid");
      const mixDoneFile = path.join(tmpDir, "mix-slow.done");
      const mixSkipMarker = path.join(tmpDir, "mix-skip.marker");
      const mixRes = await runChecks({
        cwd: tmpDir,
        failFast: true,
        concurrency: 2,
        commands: [
          {
            name: "mix-fail",
            command: `${nodeBin} ${JSON.stringify(waitThenFailScript)} ${JSON.stringify(mixPidFile)} MIX_FAIL_MARKER`,
          },
          {
            name: "mix-inflight",
            command: `${nodeBin} ${JSON.stringify(slowScript)} ${JSON.stringify(mixPidFile)} ${JSON.stringify(mixDoneFile)}`,
          },
          {
            name: "mix-queued",
            command: `${nodeBin} ${JSON.stringify(markerScript)} ${JSON.stringify(mixSkipMarker)}`,
          },
        ],
      });
      assert.equal(mixRes.isError, false);
      assert.match(
        mixRes.text,
        /^Checks: 0\/3 passed, 1 failed, 1 cancelled, 1 skipped \(failFast\) \(wall: \d+ms\)/,
      );
      assert.match(mixRes.text, /- \[CANCELLED \d+ms\] mix-inflight .*: cancelled \(failFast\)/);
      assert.match(mixRes.text, /- \[SKIPPED\] mix-queued .*: skipped \(failFast\)/);
      assert.equal(await fs.access(mixDoneFile).then(() => true, () => false), false);
      assert.equal(await fs.access(mixSkipMarker).then(() => true, () => false), false);
      const mixPid = Number.parseInt((await fs.readFile(mixPidFile, "utf8")).trim(), 10);
      assert.equal(await waitPidDead(mixPid), true, `Orphan mix pid ${mixPid} still alive`);

      // 3. All-PASS with failFast: true
      const passMarker1 = path.join(tmpDir, "pass-1.marker");
      const passMarker2 = path.join(tmpDir, "pass-2.marker");
      const allPassRes = await runChecks({
        cwd: tmpDir,
        failFast: true,
        commands: [
          {
            name: "ok-1",
            command: `${nodeBin} ${JSON.stringify(markerScript)} ${JSON.stringify(passMarker1)}`,
          },
          {
            name: "ok-2",
            command: `${nodeBin} ${JSON.stringify(markerScript)} ${JSON.stringify(passMarker2)}`,
          },
        ],
      });
      assert.equal(allPassRes.isError, false);
      assert.match(allPassRes.text, /^Checks: 2\/2 passed \(wall: \d+ms\)/);
      assert.doesNotMatch(allPassRes.text, /SKIPPED|CANCELLED|failFast/);
      assert.equal(await fs.access(passMarker1).then(() => true, () => false), true);
      assert.equal(await fs.access(passMarker2).then(() => true, () => false), true);

      // 4. Default failFast: false backwards compatibility
      const compatMarker = path.join(tmpDir, "compat.marker");
      const compatRes = await runChecks({
        cwd: tmpDir,
        concurrency: 1,
        commands: [
          { name: "fail-first", command: `${nodeBin} ${JSON.stringify(quickFailScript)}` },
          {
            name: "must-run",
            command: `${nodeBin} ${JSON.stringify(markerScript)} ${JSON.stringify(compatMarker)}`,
          },
        ],
      });
      assert.equal(compatRes.isError, false);
      assert.match(compatRes.text, /^Checks: 1\/2 passed, 1 failed \(wall: \d+ms\)/);
      assert.match(compatRes.text, /- \[PASS \d+ms\] must-run/);
      assert.equal(await fs.access(compatMarker).then(() => true, () => false), true);

      // 4b. outputMode: "full" + failFast & invalid failFast validation
      const fullFailFastRes = await runChecks({
        cwd: tmpDir,
        outputMode: "full",
        failFast: true,
        concurrency: 1,
        commands: [
          { name: "full-fail", command: `${nodeBin} ${JSON.stringify(quickFailScript)}` },
          {
            name: "full-skip",
            command: `${nodeBin} ${JSON.stringify(markerScript)} ${JSON.stringify(skipMarker1)}`,
          },
        ],
      });
      assert.equal(fullFailFastRes.isError, false);
      assert.match(fullFailFastRes.text, /## \[FAIL \(exit 1\)\] full-fail/);
      assert.match(fullFailFastRes.text, /- \[SKIPPED\] full-skip .*: skipped \(failFast\)/);
      assert.doesNotMatch(fullFailFastRes.text, /Tip: omit outputMode/);

      const badFailFast = await runChecks({
        cwd: tmpDir,
        failFast: "true" as unknown as boolean,
        commands: [{ name: "x", command: `${nodeBin} -e "0"` }],
      });
      assert.equal(badFailFast.isError, true);
      assert.match(badFailFast.text, /'failFast' must be a boolean/);

      // 4c. Tight maxChars + spill compatibility under failFast: skipped commands shrink without starving FAIL
      const verboseFailScript = path.join(tmpDir, "verbose-fail.mjs");
      await fs.writeFile(
        verboseFailScript,
        [
          "for (let i = 0; i < 60; i++) console.log('build log line ' + i + ' ' + 'x'.repeat(25));",
          'console.error("CRITICAL_FAILFAST_ERR_LINE");',
          "process.exitCode = 1;",
        ].join("\n"),
        "utf8",
      );
      const spillCacheDir = path.join(tmpDir, "ff-spill-cache");
      const prevCacheDir = process.env.AGY_FAST_CACHE_DIR;
      const prevSpill = process.env.AGY_FAST_SPILL;
      const prevGeminiHome = process.env.GEMINI_HOME;
      process.env.AGY_FAST_CACHE_DIR = spillCacheDir;
      delete process.env.AGY_FAST_SPILL;
      delete process.env.GEMINI_HOME;
      try {
        const longPad = "pad_".repeat(120);
        const tightRes = await runChecks({
          cwd: tmpDir,
          failFast: true,
          concurrency: 1,
          maxChars: 900,
          commands: [
            { name: "v-fail", command: `${nodeBin} ${JSON.stringify(verboseFailScript)}` },
            {
              name: "v-skip-1",
              command: `${nodeBin} ${JSON.stringify(markerScript)} ${JSON.stringify(skipMarker1)} ${longPad}`,
            },
            {
              name: "v-skip-2",
              command: `${nodeBin} ${JSON.stringify(markerScript)} ${JSON.stringify(skipMarker2)} ${longPad}`,
            },
          ],
        });
        assert.equal(tightRes.isError, false);
        assert.ok(tightRes.text.length <= 900, `Exceeded 900 chars: ${tightRes.text.length}`);
        assert.ok(Buffer.byteLength(tightRes.text, "utf8") <= 8_800);
        assert.match(tightRes.text, /CRITICAL_FAILFAST_ERR_LINE/);
        assert.match(tightRes.text, /- \[SKIPPED\] v-skip-1: skipped \(failFast\)/);
        const spillMatch =
          /\n\.\.\. \[Full output saved: (.+?) \([^)]+\); inspect with read_file\(StartLine, EndLine\) or batch_search\]$/.exec(
            tightRes.text,
          );
        assert.ok(spillMatch, `Expected spill footer:\n${tightRes.text}`);
        const spillBody = await fs.readFile(spillMatch[1]!, "utf8");
        assert.match(spillBody, /CRITICAL_FAILFAST_ERR_LINE/);
        assert.match(spillBody, /- \[SKIPPED\] v-skip-1 .*skipped \(failFast\)/);
      } finally {
        if (prevCacheDir === undefined) delete process.env.AGY_FAST_CACHE_DIR;
        else process.env.AGY_FAST_CACHE_DIR = prevCacheDir;
        if (prevSpill === undefined) delete process.env.AGY_FAST_SPILL;
        else process.env.AGY_FAST_SPILL = prevSpill;
        if (prevGeminiHome === undefined) delete process.env.GEMINI_HOME;
        else process.env.GEMINI_HOME = prevGeminiHome;
      }

      // 5. outputMode: "full" + failFast must collapse long [SKIPPED]/[CANCELLED] commands
      //    BEFORE water-fill budgeting so verbose [FAIL] diagnostics are not starved.
      const bigFailScript = path.join(tmpDir, "big-fail.mjs");
      await fs.writeFile(
        bigFailScript,
        'for (let i = 0; i < 160; i++) console.error(`BIG_FAIL_LINE_${String(i).padStart(3, "0")}: ${"z".repeat(45)}`); process.exitCode = 1;\n',
        "utf8",
      );
      const longArg = "x".repeat(900);
      const fullStarveRes = await runChecks({
        cwd: tmpDir,
        failFast: true,
        outputMode: "full",
        concurrency: 1,
        maxChars: 8_000,
        commands: [
          { name: "big-fail", command: `${nodeBin} ${JSON.stringify(bigFailScript)}` },
          ...Array.from({ length: 8 }, (_, i) => ({
            name: `skip-${i + 1}`,
            command: `${nodeBin} ${JSON.stringify(markerScript)} ${JSON.stringify(path.join(tmpDir, `s-${i}.m`))} ${longArg}`,
          })),
        ],
      });
      assert.equal(fullStarveRes.isError, false);
      assert.ok(fullStarveRes.text.length <= 8_000);
      assert.match(fullStarveRes.text, /- \[SKIPPED\] skip-1: skipped \(failFast\)/);
      // Without pre-water-fill collapsing, [FAIL] was starved to ~880 chars (only ~14 lines).
      // With collapsing, [FAIL] receives >6,000 chars of the 8,000-char budget.
      assert.ok(
        fullStarveRes.text.length >= 6_000,
        `Expected [FAIL] to use freed budget (>=6000 chars), got ${fullStarveRes.text.length}`,
      );
      assert.match(fullStarveRes.text, /BIG_FAIL_LINE_000/);
      assert.match(fullStarveRes.text, /BIG_FAIL_LINE_159/);

      // 6. Timeout-triggered failFast cancels slow peer and skips queued command
      const timeoutSleepScript = path.join(tmpDir, "timeout-sleep.mjs");
      const timeoutQueuedMarker = path.join(tmpDir, "timeout-queued.marker");
      await fs.writeFile(timeoutSleepScript, "setTimeout(() => {}, 15000);\n", "utf8");
      const tTimeoutStart = Date.now();
      const timeoutFailFastRes = await runChecks({
        cwd: tmpDir,
        failFast: true,
        concurrency: 2,
        commands: [
          {
            name: "cmd-timeout",
            command: `${nodeBin} ${JSON.stringify(timeoutSleepScript)}`,
            timeoutSec: 1,
          },
          {
            name: "peer-sleep",
            command: `${nodeBin} ${JSON.stringify(timeoutSleepScript)}`,
          },
          {
            name: "queued-after-timeout",
            command: `${nodeBin} ${JSON.stringify(markerScript)} ${JSON.stringify(timeoutQueuedMarker)}`,
          },
        ],
      });
      const timeoutWallMs = Date.now() - tTimeoutStart;
      assert.equal(timeoutFailFastRes.isError, false);
      assert.ok(timeoutWallMs < 6_000, `Expected timeout failFast <6000ms, got ${timeoutWallMs}ms`);
      assert.match(timeoutFailFastRes.text, /\[TIMEOUT/);
      assert.match(timeoutFailFastRes.text, /- \[CANCELLED \d+ms\] peer-sleep/);
      assert.match(timeoutFailFastRes.text, /- \[SKIPPED\] queued-after-timeout/);
      assert.equal(
        await fs.access(timeoutQueuedMarker).then(() => true, () => false),
        false,
        "Queued command after timeout failFast must not execute",
      );

      // 7. Simultaneous 4-way failure race under failFast: true stays clean with valid counts
      const simFailScript = path.join(tmpDir, "sim-fail.mjs");
      await fs.writeFile(
        simFailScript,
        'setTimeout(() => { console.error("SIM_BOOM"); process.exit(1); }, 60);\n',
        "utf8",
      );
      const simRes = await runChecks({
        cwd: tmpDir,
        failFast: true,
        concurrency: 4,
        commands: [
          { name: "f1", command: `${nodeBin} ${JSON.stringify(simFailScript)}` },
          { name: "f2", command: `${nodeBin} ${JSON.stringify(simFailScript)}` },
          { name: "f3", command: `${nodeBin} ${JSON.stringify(simFailScript)}` },
          { name: "f4", command: `${nodeBin} ${JSON.stringify(simFailScript)}` },
        ],
      });
      assert.equal(simRes.isError, false);
      assert.match(simRes.text, /^Checks: 0\/4 passed, [1-4] failed/);

      // 8. POSIX SIGTERM-ignoring grandchild with redirected stdio must still be SIGKILL'd
      //    after parent shell exits on SIGTERM (regression for finish() clearing sigkillTimer)
      if (process.platform !== "win32") {
        const gcPidFile = path.join(tmpDir, "grandchild.pid");
        const gcSpawnerScript = path.join(tmpDir, "gc-spawner.mjs");
        const gcChildScript = path.join(tmpDir, "gc-ignore-sigterm.mjs");
        await fs.writeFile(
          gcChildScript,
          "process.on('SIGTERM', () => {}); setTimeout(() => {}, 20000);\n",
          "utf8",
        );
        await fs.writeFile(
          gcSpawnerScript,
          [
            'import { spawn } from "node:child_process";',
            'import fs from "node:fs";',
            `const gc = spawn(process.execPath, [${JSON.stringify(gcChildScript)}], { stdio: "ignore" });`,
            `fs.writeFileSync(${JSON.stringify(gcPidFile)}, String(gc.pid), "utf8");`,
            'process.on("SIGTERM", () => process.exit(143));',
            "setTimeout(() => {}, 20000);",
          ].join("\n") + "\n",
          "utf8",
        );
        const failAfterGcScript = path.join(tmpDir, "fail-after-gc.mjs");
        await fs.writeFile(
          failAfterGcScript,
          [
            'import fs from "node:fs";',
            "const waitUntil = Date.now() + 3000;",
            `while (!fs.existsSync(${JSON.stringify(gcPidFile)}) && Date.now() < waitUntil) {`,
            "  await new Promise((r) => setTimeout(r, 20));",
            "}",
            "await new Promise((r) => setTimeout(r, 80));",
            'console.error("GC_TRIGGER_FAIL");',
            "process.exit(1);",
          ].join("\n") + "\n",
          "utf8",
        );

        const gcRes = await runChecks({
          cwd: tmpDir,
          failFast: true,
          concurrency: 2,
          commands: [
            { name: "trigger-fail", command: `${nodeBin} ${JSON.stringify(failAfterGcScript)}` },
            { name: "spawn-sigterm-immune-gc", command: `${nodeBin} ${JSON.stringify(gcSpawnerScript)}` },
          ],
        });
        assert.equal(gcRes.isError, false);
        assert.match(gcRes.text, /GC_TRIGGER_FAIL/);
        assert.match(gcRes.text, /- \[CANCELLED \d+ms\] spawn-sigterm-immune-gc/);
        const gcPid = Number((await fs.readFile(gcPidFile, "utf8")).trim());
        assert.ok(Number.isInteger(gcPid) && gcPid > 0, `Invalid grandchild PID: ${gcPid}`);
        // Wait past the 400ms POSIX SIGKILL timer for PGID -pid teardown
        let gcAlive = true;
        const killDeadline = Date.now() + 2_500;
        while (Date.now() < killDeadline) {
          try {
            process.kill(gcPid, 0);
            await new Promise((r) => setTimeout(r, 80));
          } catch {
            gcAlive = false;
            break;
          }
        }
        if (gcAlive) {
          try {
            process.kill(gcPid, "SIGKILL");
          } catch {
            // ignore
          }
        }
        assert.equal(
          gcAlive,
          false,
          `SIGTERM-ignoring grandchild PID ${gcPid} survived failFast abort`,
        );
      }

      // 9. Already-aborted AbortSignal unit test on runShellCommandAsync & execBinaryAsync (zero spawn)
      const noSpawnMarker = path.join(tmpDir, "no-spawn.marker");
      const preAborted = new AbortController();
      preAborted.abort();
      const preShellRes = await runShellCommandAsync(
        `${nodeBin} ${JSON.stringify(markerScript)} ${JSON.stringify(noSpawnMarker)}`,
        { cwd: tmpDir, timeoutMs: 5_000, signal: preAborted.signal },
      );
      assert.equal(preShellRes.aborted, true);
      assert.equal(preShellRes.exitCode, null);
      assert.equal(preShellRes.signal, null);
      assert.equal(preShellRes.timedOut, false);
      assert.equal(preShellRes.durationMs, 0);
      assert.equal(preShellRes.stdout, "");
      assert.equal(preShellRes.stderr, "");
      assert.equal(await fs.access(noSpawnMarker).then(() => true, () => false), false);

      const preBinRes = await execBinaryAsync(process.execPath, [markerScript, noSpawnMarker], {
        cwd: tmpDir,
        timeoutMs: 5_000,
        signal: preAborted.signal,
      });
      assert.equal(preBinRes.aborted, true);
      assert.equal(preBinRes.durationMs, 0);
      assert.equal(await fs.access(noSpawnMarker).then(() => true, () => false), false);
    } finally {
      await fs.rm(tmpDir, { recursive: true, force: true });
    }
  });

  it("caps and sanitizes long/multiline inline scripts in [PASS], [FAIL], and full mode without starving sibling failures", async () => {
    const prevSpill = process.env.AGY_FAST_SPILL;
    process.env.AGY_FAST_SPILL = "off";
    try {
      const inlinePassCmd =
        process.platform === "win32"
          ? `${nodeBin} -e "const payload = '${"z".repeat(1600)}'; console.log('INLINE_OK');"`
          : `${nodeBin} -e "\nconst payload = '${"z".repeat(1600)}';\nconsole.log('INLINE_OK');\n"`;
      const passRes = await runChecks({
        outputMode: "compact",
        maxChars: 4000,
        commands: [{ name: "inline-pass", command: inlinePassCmd }],
      });
      assert.equal(passRes.isError, false);
      const passLines = passRes.text.trim().split("\n");
      // Header + blank separator + 1 single-line PASS bullet
      assert.equal(passLines.length, 3, `Expected 1-line PASS bullet, got:\n${passRes.text}`);
      assert.ok(passLines[2]!.length < 350, `Expected compact PASS bullet < 350 chars, got ${passLines[2]!.length}`);
      assert.match(passLines[2]!, /INLINE_OK/);

      // Long failing inline script must cap its echoed command in pass1Block measurement so
      // it does NOT waste ~1,300+ chars of water-fill budget at a sibling failure's expense.
      const inlineFailCmd =
        process.platform === "win32"
          ? `${nodeBin} -e "const payload = '${"z".repeat(1600)}'; console.error('LONG_SCRIPT_ERR'); process.exit(1);"`
          : `${nodeBin} -e "\nconst payload = '${"z".repeat(1600)}';\nconsole.error('LONG_SCRIPT_ERR');\nprocess.exit(1);\n"`;
      const siblingFailCmd = `${nodeBin} -e "console.error('SIBLING_HEAD_MARKER'); for (let i = 0; i < 18; i++) console.error('SIBLING_LINE_' + i + '_' + 'k'.repeat(40)); console.error('SIBLING_TAIL_MARKER'); process.exitCode = 1;"`;

      const failRes = await runChecks({
        outputMode: "compact",
        maxChars: 1600,
        commands: [
          { name: "long-inline-fail", command: inlineFailCmd },
          { name: "sibling-fail", command: siblingFailCmd },
        ],
      });
      assert.equal(failRes.isError, false);
      assert.ok(failRes.text.length <= 1600, `Expected <= 1600 chars, got ${failRes.text.length}`);
      const failBlocks = failRes.text.split("\n\n");
      const longFailBlock = failBlocks.find((b) => b.includes("long-inline-fail")) ?? "";
      const siblingFailBlock = failBlocks.find((b) => b.includes("sibling-fail")) ?? "";
      const longFailCmdLine = longFailBlock.split("\n")[1] ?? "";
      assert.ok(
        longFailCmdLine.startsWith("$ ") && longFailCmdLine.length <= 290,
        `Expected capped single-line $ command <= 290 chars, got (${longFailCmdLine.length}): ${longFailCmdLine}`,
      );
      assert.match(longFailBlock, /LONG_SCRIPT_ERR/);
      assert.match(siblingFailBlock, /SIBLING_HEAD_MARKER/);
      assert.match(siblingFailBlock, /SIBLING_TAIL_MARKER/);
      assert.ok(
        siblingFailBlock.length >= 800,
        `Expected sibling failure to receive reclaimed water-fill budget (>= 800 chars), got ${siblingFailBlock.length}:\n${failRes.text}`,
      );

      // outputMode: "full" also bounds long inline command echoes
      const fullRes = await runChecks({
        outputMode: "full",
        maxChars: 4000,
        commands: [{ name: "inline-full", command: inlinePassCmd }],
      });
      assert.equal(fullRes.isError, false);
      const fullCmdLine = fullRes.text.split("\n\n")[1]?.split("\n")[1] ?? "";
      assert.ok(
        fullCmdLine.startsWith("$ ") && fullCmdLine.length <= 290,
        `Expected capped full-mode $ command <= 290 chars, got (${fullCmdLine.length}): ${fullCmdLine}`,
      );
      assert.match(fullRes.text, /INLINE_OK/);
    } finally {
      if (prevSpill === undefined) delete process.env.AGY_FAST_SPILL;
      else process.env.AGY_FAST_SPILL = prevSpill;
    }
  });

  it("preserves full $ command echo on concise compact failures and sanitizes/caps failFast CANCELLED/SKIPPED commands", async () => {
    const nodeBin = JSON.stringify(process.execPath);

    // 1. Concise compact failures with abundant budget must keep full $ command line (no premature chopping)
    const cmd1 = `${nodeBin} -e "process.exit(1)"`;
    const cmd2 = `${nodeBin} -e "console.error('src/index.ts(5,1): error TS2322: Type number not assignable'); process.exit(2)"`;
    const conciseRes = await runChecks({
      outputMode: "compact",
      maxChars: 8_000,
      commands: [
        { name: "exit-only", command: cmd1 },
        { name: "short-err", command: cmd2 },
      ],
    });
    assert.equal(conciseRes.isError, false);
    assert.ok(
      conciseRes.text.includes(`$ ${cmd1}`),
      `Expected full cmd1 echo in compact mode, got:\n${conciseRes.text}`,
    );
    assert.ok(
      conciseRes.text.includes(`$ ${cmd2}`),
      `Expected full cmd2 echo in compact mode, got:\n${conciseRes.text}`,
    );

    // 2. failFast [CANCELLED]/[SKIPPED] must flatten newlines, neutralize backticks, and cap to <= 120 chars
    const longMultilineCancel =
      process.platform === "win32"
        ? `${nodeBin} -e "/* ${"a".repeat(260)} \`backtick\` */ setTimeout(() => {}, 5000)"`
        : `${nodeBin} -e '/* ${"a".repeat(260)}\n\`backtick\` */\nsetTimeout(() => {}, 5000)'`;
    const longMultilineSkip =
      process.platform === "win32"
        ? `${nodeBin} -e "/* ${"b".repeat(260)} \`backtick\` */ console.log('skip')"`
        : `${nodeBin} -e '/* ${"b".repeat(260)}\n\`backtick\` */\nconsole.log("skip")'`;
    for (const mode of ["compact", "full"] as const) {
      const ffRes = await runChecks({
        outputMode: mode,
        failFast: true,
        concurrency: 2,
        commands: [
          { name: "boom", command: `${nodeBin} -e "setTimeout(() => { console.error('BOOM'); process.exit(1); }, 40)"` },
          { name: "slow-cancel", command: longMultilineCancel },
          { name: "queued-skip", command: longMultilineSkip },
        ],
      });
      assert.equal(ffRes.isError, false);
      const cancelLine = ffRes.text.split("\n").find((l) => l.startsWith("- [CANCELLED ")) ?? "";
      const skipLine = ffRes.text.split("\n").find((l) => l.startsWith("- [SKIPPED] ")) ?? "";
      assert.ok(cancelLine.length > 0 && cancelLine.length < 220, `Bad CANCELLED line (${mode}): ${cancelLine}`);
      assert.ok(skipLine.length > 0 && skipLine.length < 220, `Bad SKIPPED line (${mode}): ${skipLine}`);
      assert.equal((cancelLine.match(/`/g) ?? []).length, 2, `Unescaped backticks in CANCELLED (${mode}): ${cancelLine}`);
      assert.equal((skipLine.match(/`/g) ?? []).length, 2, `Unescaped backticks in SKIPPED (${mode}): ${skipLine}`);
      assert.match(cancelLine, /\.\.\.`\): cancelled \(failFast\)$/);
      assert.match(skipLine, /\.\.\.`\): skipped \(failFast\)$/);
    }
  });

  it("hydrates +-2 source lines for structured errors with security, sensitivity, traceback/severity priority, probe cap, and budget guards", async () => {
    const tmpRoot = await fs.mkdtemp(path.join(os.tmpdir(), "agy-fast-hydrate-"));
    const projDir = path.join(tmpRoot, "proj");
    const subPkgDir = path.join(projDir, "packages", "api");
    await fs.mkdir(path.join(projDir, "src"), { recursive: true });
    await fs.mkdir(path.join(subPkgDir, "src"), { recursive: true });
    try {
      await fs.writeFile(
        path.join(projDir, "src", "calc.ts"),
        [
          "export function compute(x: number) {",
          "  const step1 = x + 1;",
          "  const step2 = step1 * 2;",
          "  const broken: number = 'not-a-number';",
          "  const step3 = step2 + broken;",
          "  return step3;",
          "}",
        ].join("\n") + "\n",
        "utf8",
      );
      await fs.writeFile(
        path.join(projDir, "main.go"),
        [
          "package main",
          "import \"fmt\"",
          "func main() {",
          "  x := missingHelper()",
          "  fmt.Println(x)",
          "}",
        ].join("\n") + "\n",
        "utf8",
      );
      await fs.writeFile(
        path.join(projDir, "app.py"),
        [
          "def run():",
          "    a = 1",
          "    return a / 0",
          "    # after",
        ].join("\n") + "\n",
        "utf8",
      );
      for (let i = 1; i <= 5; i++) {
        await fs.writeFile(
          path.join(projDir, `frame${i}.py`),
          [
            `def fn_${i}():`,
            `    # frame_${i}_body`,
            `    return step_${i}()`,
          ].join("\n") + "\n",
          "utf8",
        );
      }
      await fs.writeFile(
        path.join(subPkgDir, "src", "handler.ts"),
        [
          "export function handle() {",
          "  const val = 'subpkg-line2';",
          "  return val;",
          "}",
        ].join("\n") + "\n",
        "utf8",
      );
      // Outside-cwd secret file + escaping symlink + binary file + in-cwd sensitive secret files
      const outsidePath = path.join(tmpRoot, "secret.ts");
      await fs.writeFile(outsidePath, "const SECRET_TOKEN = 'LEAKED_OUTSIDE';\n", "utf8");
      await fs.writeFile(
        path.join(projDir, "binary.bin"),
        Buffer.from([0x61, 0x00, 0x62, 0x0a]),
      );
      const sensitiveFixtures: Array<[string, string]> = [
        [".env", "API_KEY=SUPER_SECRET_ENV_1\n"],
        [".env.production", "DB_PASS=SUPER_SECRET_ENV_2\n"],
        ["server.pem", "-----BEGIN PRIVATE KEY-----\nSECRET_PEM\n"],
        ["tls.key", "SECRET_TLS_KEY\n"],
        ["bundle.p12", "SECRET_P12\n"],
        ["cert.pfx", "SECRET_PFX\n"],
        ["id_rsa", "SECRET_SSH_RSA\n"],
        ["id_ed25519_work", "SECRET_SSH_ED25519\n"],
        [".npmrc", "//registry.npmjs.org/:_authToken=SECRET_NPMRC\n"],
        [".netrc", "machine example.com password SECRET_NETRC\n"],
      ];
      for (const [name, content] of sensitiveFixtures) {
        await fs.writeFile(path.join(projDir, name), content, "utf8");
      }
      let symlinkCreated = false;
      let secretSymlinkCreated = false;
      try {
        await fs.symlink(outsidePath, path.join(projDir, "src", "escape-link.ts"));
        symlinkCreated = true;
      } catch {
        // Ignore symlink permission failures on restricted Windows environments
      }
      try {
        await fs.symlink(path.join(projDir, ".env"), path.join(projDir, "src", "harmless-alias.ts"));
        secretSymlinkCreated = true;
      } catch {
        // Ignore symlink permission failures on restricted Windows environments
      }

      // 1. tsc + go + subpkg cwd errors in run_checks compact mode hydrate +-2 source lines
      const res = await runChecks({
        cwd: projDir,
        outputMode: "compact",
        commands: [
          {
            name: "tsc-check",
            command: `${nodeBin} -e "console.error('src/calc.ts(4,9): error TS2322: Type string is not assignable to type number.'); process.exit(1)"`,
          },
          {
            name: "go-check",
            command: `${nodeBin} -e "console.error('main.go:4:8: error: undefined: missingHelper'); process.exit(1)"`,
          },
          {
            name: "subpkg-check",
            cwd: "packages/api",
            command: `${nodeBin} -e "console.error('src/handler.ts:2:9: error TS2304: bad ref'); process.exit(1)"`,
          },
        ],
      });
      assert.equal(res.isError, false);
      assert.ok(Buffer.byteLength(res.text, "utf8") <= 8_800);
      assert.match(res.text, /Source context:\n@ src\/calc\.ts:2-6/);
      assert.match(res.text, /  2:   const step1 = x \+ 1;/);
      assert.match(res.text, /> 4:   const broken: number = 'not-a-number';/);
      assert.match(res.text, /  6:   return step3;/);
      assert.match(res.text, /@ main\.go:2-6/);
      assert.match(res.text, /> 4:   x := missingHelper\(\)/);
      assert.match(res.text, /@ src\/handler\.ts:1-4/);
      assert.match(res.text, /> 2:   const val = 'subpkg-line2';/);

      // 2. Python traceback deduplication & innermost-first (bottom-up) leaf priority
      const pyHydrated = hydrateErrorContext(
        [
          "Traceback (most recent call last):",
          '  File "app.py", line 3, in run',
          '  File "app.py", line 3, in run',
          "ZeroDivisionError: division by zero",
        ].join("\n"),
        { cwd: projDir, maxExtraChars: 600 },
      );
      assert.ok(pyHydrated);
      assert.match(pyHydrated, /Source context:\n@ app\.py:1-4/);
      assert.match(pyHydrated, /> 3:     return a \/ 0/);
      assert.equal((pyHydrated.match(/@ app\.py:/g) ?? []).length, 1);

      const deepPyTraceback = [
        "Traceback (most recent call last):",
        '  File "frame1.py", line 3, in fn_1',
        "    return step_1()",
        '  File "frame2.py", line 3, in fn_2',
        "    return step_2()",
        '  File "frame3.py", line 3, in fn_3',
        "    return step_3()",
        '  File "frame4.py", line 3, in fn_4',
        "    return step_4()",
        '  File "frame5.py", line 3, in fn_5',
        "    return step_5()",
        "RuntimeError: leaf failure",
      ].join("\n");
      const leafPyHydrated = hydrateErrorContext(deepPyTraceback, {
        cwd: projDir,
        maxExtraChars: 1500,
      });
      assert.ok(leafPyHydrated);
      assert.match(leafPyHydrated, /Source context:\n@ frame5\.py:1-3/);
      assert.match(leafPyHydrated, /@ frame4\.py:1-3/);
      assert.match(leafPyHydrated, /@ frame3\.py:1-3/);
      assert.doesNotMatch(leafPyHydrated, /@ frame1\.py:/);
      assert.doesNotMatch(leafPyHydrated, /@ frame2\.py:/);

      // 3. Error-over-warning priority: warnings (W\d{3,4} / warning) never crowd out real errors
      const warnThenErr = [
        "frame1.py:1:1: W291 trailing whitespace",
        "frame2.py:2:1: W503 line break before binary operator",
        "frame3.py:3:1: warning: deprecated helper",
        "src/calc.ts(1,1): warning TS6133: unused var",
        "main.go:4:8: warning: unused return",
        "src/calc.ts(4,9): error TS2322: Type string is not assignable to type number.",
        "app.py:3:12: E999 ZeroDivisionError: boom",
        "main.go:4:8: error: undefined: missingHelper",
      ].join("\n");
      const prioritized = hydrateErrorContext(warnThenErr, {
        cwd: projDir,
        maxExtraChars: 2000,
      });
      assert.ok(prioritized);
      assert.match(prioritized, /@ src\/calc\.ts:2-6/);
      assert.match(prioritized, /@ app\.py:1-4/);
      assert.match(prioritized, /@ main\.go:2-6/);
      assert.doesNotMatch(prioritized, /@ frame1\.py:|@ frame2\.py:|@ frame3\.py:/);

      const fourSites = hydrateErrorContext(
        [
          "src/calc.ts(1,1): error TS1: a",
          "src/calc.ts(3,1): error TS2: b",
          "src/calc.ts(5,1): error TS3: c",
          "src/calc.ts(7,1): error TS4: d",
        ].join("\n"),
        { cwd: projDir, maxExtraChars: 2000 },
      );
      assert.ok(fourSites);
      assert.equal((fourSites.match(/@ src\/calc\.ts:/g) ?? []).length, 3);

      // Oversized (> 512 KiB) files are skipped safely
      await fs.writeFile(path.join(projDir, "huge.ts"), "const x = 1;\n".repeat(45_000), "utf8");
      assert.equal(
        hydrateErrorContext("huge.ts(1,1): error TS1: huge", {
          cwd: projDir,
          maxExtraChars: 1000,
        }),
        null,
      );

      // 4. Skip hydration when failure output already contains rendered source code frames
      const framedRes = await runChecks({
        cwd: projDir,
        outputMode: "compact",
        commands: [
          {
            name: "vitest-frame",
            command: `${nodeBin} -e "console.error('src/calc.ts:4:9: error TS2322: mismatch\\n  3 | const step2 = step1 * 2;\\n> 4 | const broken = 1;'); process.exit(1)"`,
          },
        ],
      });
      assert.equal(framedRes.isError, false);
      assert.doesNotMatch(framedRes.text, /Source context:/);
      assert.equal(
        hydrateErrorContext(
          "error[E0308]: mismatched\n --> src/calc.ts:4:9\n  |\n4 | const broken = 1;\n",
          { cwd: projDir, maxExtraChars: 500 },
        ),
        null,
      );

      // 5. Security: block outside-cwd paths, escaping symlinks, binary files, out-of-range lines,
      //    AND sensitive secret files even inside cwd (both direct and via symlink)
      const outsideAndSensitiveErr = [
        "../secret.ts:1:1: error: traversal attempt",
        `${outsidePath}:1:1: error: absolute outside`,
        ...(symlinkCreated ? ["src/escape-link.ts:1:1: error: symlink escape"] : []),
        ...(secretSymlinkCreated ? ["src/harmless-alias.ts:1:1: error: symlink to .env"] : []),
        ...sensitiveFixtures.map(([name]) => `${name}:1:1: error: coaxed secret`),
        "binary.bin:1:1: error: binary file",
        "src/calc.ts(999,1): error TS2304: out of bounds",
      ].join("\n");
      assert.equal(
        hydrateErrorContext(outsideAndSensitiveErr, { cwd: projDir, maxExtraChars: 2000 }),
        null,
      );
      const secRes = await runChecks({
        cwd: projDir,
        outputMode: "compact",
        commands: [
          {
            name: "sec-check",
            command: `${nodeBin} -e "console.error('../secret.ts:1:1: error: bad\\n.env:1:1: error: bad\\nserver.pem:1:1: error: bad'); process.exit(1)"`,
          },
        ],
      });
      assert.doesNotMatch(secRes.text, /LEAKED_OUTSIDE|SUPER_SECRET_ENV|SECRET_PEM/);
      assert.doesNotMatch(secRes.text, /Source context:/);

      // 6. Probe cap on 500 distinct bogus lines prevents syscall storms; cached duplicates don't exhaust budget
      const bogus500 = [
        ...Array.from({ length: 500 }, (_, i) => `missing/fake_${i}.ts(1,1): error TS2307: nope`),
        "src/calc.ts(4,9): error TS2322: trailing real error after 500 bogus probes",
      ].join("\n");
      const probeStart = performance.now();
      const probeCapped = hydrateErrorContext(bogus500, { cwd: projDir, maxExtraChars: 1000 });
      const probeElapsed = performance.now() - probeStart;
      assert.equal(probeCapped, null);
      assert.ok(probeElapsed < 150, `Expected probe cap to finish rapidly, took ${probeElapsed.toFixed(1)}ms`);

      const repeatedBogus500 = [
        ...Array.from({ length: 500 }, () => "missing/same_missing.ts(1,1): error TS2307: nope"),
        "src/calc.ts(4,9): error TS2322: real error after cached duplicate misses",
      ].join("\n");
      const afterCachedMiss = hydrateErrorContext(repeatedBogus500, {
        cwd: projDir,
        maxExtraChars: 1000,
      });
      assert.ok(afterCachedMiss);
      assert.match(afterCachedMiss, /@ src\/calc\.ts:2-6/);

      // 6b. Probe cap also bounds >30 distinct EXISTING files with out-of-range line numbers
      const outOfRangeDir = path.join(projDir, "oor");
      await fs.mkdir(outOfRangeDir, { recursive: true });
      for (let i = 0; i < 35; i++) {
        await fs.writeFile(path.join(outOfRangeDir, `f_${i}.ts`), `export const n = ${i};\n`, "utf8");
      }
      const existingOor35 = [
        ...Array.from({ length: 35 }, (_, i) => `oor/f_${i}.ts(999,1): error TS2304: out of bounds`),
        "src/calc.ts(4,9): error TS2322: trailing real error after 35 existing-file OOR probes",
      ].join("\n");
      assert.equal(
        hydrateErrorContext(existingOor35, { cwd: projDir, maxExtraChars: 1000 }),
        null,
      );
      // Repeated out-of-range references to a single cached existing file do not exhaust probe budget
      const repeatedExistingOor = [
        ...Array.from({ length: 50 }, (_, i) => `oor/f_0.ts(${100 + i},1): error TS2304: out of bounds`),
        "src/calc.ts(4,9): error TS2322: real error after repeated OOR on one cached file",
      ].join("\n");
      const afterCachedExistingOor = hydrateErrorContext(repeatedExistingOor, {
        cwd: projDir,
        maxExtraChars: 1000,
      });
      assert.ok(afterCachedExistingOor);
      assert.match(afterCachedExistingOor, /@ src\/calc\.ts:2-6/);

      // 7. Never exceed maxChars or 8800 UTF-8 bytes, zero eviction under tight budget,
      //    and spill re-render hydrates cleanly strictly inside leftover budget after spill footer
      assert.equal(
        hydrateErrorContext("src/calc.ts(4,9): error TS2322: bad", {
          cwd: projDir,
          maxExtraChars: 119,
        }),
        null,
      );
      const cjkFile = path.join(projDir, "src", "cjk.ts");
      await fs.writeFile(
        cjkFile,
        Array.from({ length: 10 }, (_, i) => `const 行_${i} = "${"中文测试🚀".repeat(50)}";`).join("\n") + "\n",
        "utf8",
      );
      const tightBudgetRes = await runChecks({
        cwd: projDir,
        outputMode: "compact",
        maxChars: 500,
        commands: [
          {
            name: "tight-err",
            command: `${nodeBin} -e "console.error('src/cjk.ts(5,1): error TS2322: ' + 'E'.repeat(210)); process.exit(1)"`,
          },
        ],
      });
      assert.equal(tightBudgetRes.isError, false);
      assert.ok(tightBudgetRes.text.length <= 500, `Exceeded 500 chars: ${tightBudgetRes.text.length}`);
      assert.ok(Buffer.byteLength(tightBudgetRes.text, "utf8") <= 8_800);
      assert.match(tightBudgetRes.text, /E{210}/);
      assert.doesNotMatch(tightBudgetRes.text, /truncated/);
      assert.doesNotMatch(tightBudgetRes.text, /Source context:/);

      // Spill + leftover-budget hydration: truncated PASS triggers spill while sibling FAIL still hydrates cleanly
      const spillCacheDir = path.join(tmpRoot, "hydrate-spill-cache");
      const prevCacheDir = process.env.AGY_FAST_CACHE_DIR;
      const prevSpill = process.env.AGY_FAST_SPILL;
      const prevGeminiHome = process.env.GEMINI_HOME;
      process.env.AGY_FAST_CACHE_DIR = spillCacheDir;
      delete process.env.AGY_FAST_SPILL;
      delete process.env.GEMINI_HOME;
      try {
        const spillAndHydrate = await runChecks({
          cwd: projDir,
          outputMode: "compact",
          maxChars: 1500,
          commands: [
            {
              name: "long-pass",
              command: `${nodeBin} -e "console.log('PASS_SUMMARY: ' + 'x'.repeat(380) + ' passed')"`,
            },
            {
              name: "short-fail",
              command: `${nodeBin} -e "console.error('src/calc.ts(4,9): error TS2322: bad'); process.exit(1)"`,
            },
          ],
        });
        assert.equal(spillAndHydrate.isError, false);
        assert.ok(spillAndHydrate.text.length <= 1500, `Exceeded 1500 chars: ${spillAndHydrate.text.length}`);
        assert.ok(Buffer.byteLength(spillAndHydrate.text, "utf8") <= 8_800);
        assert.match(spillAndHydrate.text, /Source context:\n@ src\/calc\.ts:2-6/);
        assert.match(spillAndHydrate.text, /Full output saved:/);
      } finally {
        if (prevCacheDir === undefined) delete process.env.AGY_FAST_CACHE_DIR;
        else process.env.AGY_FAST_CACHE_DIR = prevCacheDir;
        if (prevSpill === undefined) delete process.env.AGY_FAST_SPILL;
        else process.env.AGY_FAST_SPILL = prevSpill;
        if (prevGeminiHome === undefined) delete process.env.GEMINI_HOME;
        else process.env.GEMINI_HOME = prevGeminiHome;
      }

      // Long CJK/emoji lines capped <=160 chars & no lone surrogates
      const cjkHydrated = hydrateErrorContext("src/cjk.ts(5,1): error TS2322: bad", {
        cwd: projDir,
        maxExtraChars: 1200,
        maxExtraBytes: 1200,
      });
      assert.ok(cjkHydrated);
      assert.ok(cjkHydrated.length <= 1200);
      assert.ok(Buffer.byteLength(cjkHydrated, "utf8") <= 1200);
      const loneSurrogateRe =
        /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/;
      assert.equal(loneSurrogateRe.test(cjkHydrated), false);
    } finally {
      await fs.rm(tmpRoot, { recursive: true, force: true });
    }
  });

  it("preserves exit-0 signal tags and compact PASS spill contract when PASS stdout overflows 300 chars", async () => {
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "agy-fast-pass-signal-"));
    const cacheDir = path.join(tmpDir, "cache");
    const prevCacheDir = process.env.AGY_FAST_CACHE_DIR;
    const prevSpill = process.env.AGY_FAST_SPILL;
    const prevGeminiHome = process.env.GEMINI_HOME;
    process.env.AGY_FAST_CACHE_DIR = cacheDir;
    delete process.env.AGY_FAST_SPILL;
    delete process.env.GEMINI_HOME;
    try {
      const res = await runChecks({
        cwd: tmpDir,
        outputMode: "compact",
        commands: [
          {
            name: "zero-tests-long",
            command: `${nodeBin} -e "console.log('# tests 0\\n# pass 0\\n# fail 0\\nLONG_BANNER: ' + 'z'.repeat(360) + ' finished')"`,
          },
        ],
      });
      assert.equal(res.isError, false);
      assert.match(res.text, /\[WARNING: 0 tests ran!\]/);
      assert.match(res.text, /Full output saved:/);
    } finally {
      if (prevCacheDir === undefined) delete process.env.AGY_FAST_CACHE_DIR;
      else process.env.AGY_FAST_CACHE_DIR = prevCacheDir;
      if (prevSpill === undefined) delete process.env.AGY_FAST_SPILL;
      else process.env.AGY_FAST_SPILL = prevSpill;
      if (prevGeminiHome === undefined) delete process.env.GEMINI_HOME;
      else process.env.GEMINI_HOME = prevGeminiHome;
      await fs.rm(tmpDir, { recursive: true, force: true });
    }
  });

  it("resolves ripgrep binary directly without mutating caller-isolated child PATH", async () => {
    const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "agy-fast-rg-resolve-"));
    try {
      const pathDir = path.join(tmp, "path-bin");
      const ideRoot = path.join(tmp, "fake-ide");
      const fakeHome = path.join(tmp, "fake-home");
      const localBin = path.join(fakeHome, ".local", "bin");
      const minimalDir = path.join(tmp, "minimal-bin");
      await fs.mkdir(pathDir, { recursive: true });
      await fs.mkdir(localBin, { recursive: true });
      await fs.mkdir(minimalDir, { recursive: true });

      const rgName = process.platform === "win32" ? "rg.exe" : "rg";
      const pathRg = path.join(pathDir, rgName);
      const customRg = path.join(tmp, process.platform === "win32" ? "rg-14.exe" : "rg-14");
      const bundledRg = path.join(
        ideRoot,
        process.platform === "darwin" ? "Resources" : "resources",
        "app",
        "node_modules",
        "@vscode",
        "ripgrep",
        "bin",
        rgName,
      );
      await fs.mkdir(path.dirname(bundledRg), { recursive: true });
      for (const f of [pathRg, customRg, bundledRg]) {
        if (process.platform === "win32") {
          await fs.copyFile(process.execPath, f);
        } else {
          await fs.writeFile(f, "#!/bin/sh\necho 'ripgrep 14.0.0'\n", { mode: 0o755 });
        }
      }

      resetRipgrepCache();
      resetEnrichedPathCache();

      // 0. On macOS (darwin), Resources/ candidates MUST precede resources/ candidates per root
      const darwinCands = getBundledRipgrepCandidates(
        "darwin",
        { AGY_FAST_IDE_ROOT: "/tmp/fake-ide" },
        "/Users/tester",
      );
      const firstRootCands = darwinCands.filter((c) => c.startsWith("/tmp/fake-ide/"));
      assert.equal(firstRootCands.length, 4);
      assert.ok(firstRootCands[0]!.startsWith("/tmp/fake-ide/Resources/"));
      assert.ok(firstRootCands[1]!.startsWith("/tmp/fake-ide/Resources/"));
      assert.ok(firstRootCands[2]!.startsWith("/tmp/fake-ide/resources/"));
      assert.ok(firstRootCands[3]!.startsWith("/tmp/fake-ide/resources/"));
      const appRootCands = darwinCands.filter((c) =>
        c.startsWith("/Applications/Antigravity IDE.app/Contents/"),
      );
      assert.equal(appRootCands.length, 4);
      assert.ok(appRootCands[0]!.includes("/Contents/Resources/"));
      assert.ok(appRootCands[2]!.includes("/Contents/resources/"));

      // 1. AGY_FAST_RG_PATH overrides an rg already on PATH AND supports custom basenames (rg-14)
      assert.equal(
        resolveRipgrepBinary({ PATH: pathDir, AGY_FAST_RG_PATH: customRg, HOME: fakeHome, USERPROFILE: fakeHome }),
        path.resolve(customRg),
      );

      // 1b. Quoted PATH entries (common on Windows, e.g. `"C:\Program Files\rg"`) are stripped before lookup
      assert.equal(
        resolveRipgrepBinary({ PATH: `"${pathDir}"`, HOME: fakeHome, USERPROFILE: fakeHome }),
        pathRg,
      );

      // 2. Empty PATH="" preserves isolated pure-Node fallback when AGY_FAST_RG_PATH is unset
      assert.equal(
        resolveRipgrepBinary({ PATH: "", AGY_FAST_IDE_ROOT: ideRoot, HOME: fakeHome, USERPROFILE: fakeHome }),
        null,
      );

      // 3. Falls back to bundled IDE rg when PATH lacks rg, and respects AGY_FAST_DISABLE_BUNDLED_RG=1
      assert.equal(
        resolveBundledRipgrepBinary({
          AGY_FAST_IDE_ROOT: ideRoot,
          HOME: fakeHome,
          USERPROFILE: fakeHome,
        }),
        bundledRg,
      );
      assert.equal(
        resolveBundledRipgrepBinary({
          AGY_FAST_IDE_ROOT: ideRoot,
          AGY_FAST_DISABLE_BUNDLED_RG: "1",
          HOME: fakeHome,
          USERPROFILE: fakeHome,
        }),
        null,
      );
      const hasAmbientStdDirRg =
        findBinaryInPathSync(
          "rg",
          buildEnrichedPath({ PATH: minimalDir, HOME: fakeHome, USERPROFILE: fakeHome }),
        ) !== null;
      if (!hasAmbientStdDirRg) {
        assert.equal(
          resolveRipgrepBinary({
            PATH: minimalDir,
            AGY_FAST_IDE_ROOT: ideRoot,
            HOME: fakeHome,
            USERPROFILE: fakeHome,
          }),
          bundledRg,
        );
        assert.equal(
          resolveRipgrepBinary({
            PATH: minimalDir,
            AGY_FAST_IDE_ROOT: ideRoot,
            AGY_FAST_DISABLE_BUNDLED_RG: "1",
            HOME: fakeHome,
            USERPROFILE: fakeHome,
          }),
          null,
        );
      }

      // 4. buildEnrichedPath respects passed env.HOME and never leaks IDE bundle dir into global PATH
      const enriched = buildEnrichedPath({
        PATH: pathDir,
        HOME: fakeHome,
        USERPROFILE: fakeHome,
        AGY_FAST_IDE_ROOT: ideRoot,
      });
      assert.ok(!enriched.includes(path.dirname(bundledRg)), "IDE bundle dir must not leak into global PATH");
      if (process.platform !== "win32") {
        assert.ok(enriched.split(":").includes(localBin), "Expected passed env.HOME/.local/bin in enriched PATH");
      }

      // 5. Explicit caller options.env.PATH is NOT mutated by spawnAndCollect
      const isolatedPath = path.dirname(process.execPath);
      const childPathRes = await execBinaryAsync(
        process.execPath,
        ["-e", "console.log(process.env.PATH || process.env.Path || '')"],
        { cwd: tmp, timeoutMs: 3000, env: { PATH: isolatedPath } },
      );
      assert.equal(childPathRes.exitCode, 0);
      assert.equal(childPathRes.stdout.trim(), isolatedPath);

      // 6. withNonInteractiveGitEnv() with no args enriches GUI process.env PATH,
      //    while explicit isolated baseEnv is preserved untouched
      const savedPathEntries = Object.keys(process.env)
        .filter((k) => k.toUpperCase() === "PATH")
        .map((k) => [k, process.env[k]] as const);
      const prevHome = process.env.HOME;
      const prevUserProfile = process.env.USERPROFILE;
      const prevGitPrompt = process.env.GIT_TERMINAL_PROMPT;
      const prevGcmInteractive = process.env.GCM_INTERACTIVE;
      try {
        for (const [k] of savedPathEntries) delete process.env[k];
        delete process.env.GIT_TERMINAL_PROMPT;
        delete process.env.GCM_INTERACTIVE;
        process.env.PATH = minimalDir;
        process.env.HOME = fakeHome;
        process.env.USERPROFILE = fakeHome;
        resetEnrichedPathCache();

        const guiGitEnv = withNonInteractiveGitEnv();
        assert.equal(guiGitEnv.GIT_TERMINAL_PROMPT, "0");
        assert.equal(guiGitEnv.GCM_INTERACTIVE, "never");
        const delim = process.platform === "win32" ? ";" : ":";
        const guiPathParts = (guiGitEnv.PATH || guiGitEnv.Path || "").split(delim);
        assert.ok(
          guiPathParts.includes(path.dirname(process.execPath)),
          "Expected no-arg withNonInteractiveGitEnv() to enrich stripped GUI PATH via buildSpawnEnv",
        );
        if (process.platform !== "win32") {
          assert.ok(
            guiPathParts.includes(localBin),
            "Expected no-arg withNonInteractiveGitEnv() to include HOME/.local/bin",
          );
        }

        const isolatedEmptyEnv = withNonInteractiveGitEnv({ PATH: "" });
        assert.equal(isolatedEmptyEnv.PATH, "");
        assert.equal(isolatedEmptyEnv.GIT_TERMINAL_PROMPT, "0");
        assert.equal(isolatedEmptyEnv.GCM_INTERACTIVE, "never");

        const isolatedCustomEnv = withNonInteractiveGitEnv({
          PATH: minimalDir,
          HOME: fakeHome,
          USERPROFILE: fakeHome,
        });
        assert.equal(isolatedCustomEnv.PATH, minimalDir);
      } finally {
        for (const k of Object.keys(process.env)) {
          if (k.toUpperCase() === "PATH") delete process.env[k];
        }
        for (const [k, v] of savedPathEntries) {
          if (v !== undefined) process.env[k] = v;
        }
        if (prevHome === undefined) delete process.env.HOME;
        else process.env.HOME = prevHome;
        if (prevUserProfile === undefined) delete process.env.USERPROFILE;
        else process.env.USERPROFILE = prevUserProfile;
        if (prevGitPrompt === undefined) delete process.env.GIT_TERMINAL_PROMPT;
        else process.env.GIT_TERMINAL_PROMPT = prevGitPrompt;
        if (prevGcmInteractive === undefined) delete process.env.GCM_INTERACTIVE;
        else process.env.GCM_INTERACTIVE = prevGcmInteractive;
        resetEnrichedPathCache();
      }
    } finally {
      resetRipgrepCache();
      await fs.rm(tmp, { recursive: true, force: true });
    }
  });

  it("does not let Windows .cmd/.bat shims shadow rg.exe on PATH (shell: false safety)", async () => {
    const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "agy-fast-win-rg-shim-"));
    try {
      const shimDir = path.join(tmp, "shim-first");
      const exeDir = path.join(tmp, "exe-second");
      const comDir = path.join(tmp, "com-third");
      await fs.mkdir(shimDir, { recursive: true });
      await fs.mkdir(exeDir, { recursive: true });
      await fs.mkdir(comDir, { recursive: true });

      const rgCmd = path.join(shimDir, "rg.cmd");
      const rgBat = path.join(shimDir, "rg.bat");
      const rgExe = path.join(exeDir, "rg.exe");
      const rgCom = path.join(comDir, "rg.com");
      await fs.writeFile(rgCmd, "@echo off\r\n", "utf8");
      await fs.writeFile(rgBat, "@echo off\r\n", "utf8");
      await fs.writeFile(rgExe, "fake-exe", "utf8");
      await fs.writeFile(rgCom, "fake-com", "utf8");

      resetRipgrepCache();
      resetEnrichedPathCache();

      // Earlier rg.cmd / rg.bat MUST be skipped in favor of rg.exe later on PATH
      assert.equal(findBinaryInPathSync("rg", `${shimDir};${exeDir}`, "win32"), rgExe);
      assert.equal(
        resolveRipgrepBinary(
          {
            PATH: `${shimDir};${exeDir}`,
            AGY_FAST_DISABLE_BUNDLED_RG: "1",
            HOME: tmp,
            USERPROFILE: tmp,
          },
          "win32",
        ),
        rgExe,
      );

      // A directory containing only rg.cmd / rg.bat MUST NOT match under win32 shell:false lookup
      assert.equal(findBinaryInPathSync("rg", shimDir, "win32"), null);

      // Native .com executables remain allowed when no .exe precedes them
      assert.equal(findBinaryInPathSync("rg", `${shimDir};${comDir}`, "win32"), rgCom);
    } finally {
      resetRipgrepCache();
      await fs.rm(tmp, { recursive: true, force: true });
    }
  });

  it("prefers the last mixed-case PATH key and deduplicates Path/PATH in buildSpawnEnv on win32", async () => {
    const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "agy-fast-mixed-path-win32-"));
    try {
      const staleDir = path.join(tmp, "stale-bin");
      const activeDir = path.join(tmp, "active-bin");
      await fs.mkdir(staleDir, { recursive: true });
      await fs.mkdir(activeDir, { recursive: true });

      const staleRgExe = path.join(staleDir, "rg.exe");
      await fs.writeFile(staleRgExe, "fake-exe", "utf8");

      resetRipgrepCache();
      resetEnrichedPathCache();

      // On win32, single mixed-case "Path" is honored
      assert.equal(
        resolveRipgrepBinary(
          { Path: staleDir, AGY_FAST_DISABLE_BUNDLED_RG: "1", HOME: tmp, USERPROFILE: tmp },
          "win32",
        ),
        staleRgExe,
      );

      // Simulates `{ ...process.env, PATH: "" }` on Windows where `"Path"` precedes `"PATH"`
      const emptyOverrideEnv: NodeJS.ProcessEnv = {
        Path: staleDir,
        PATH: "",
        HOME: tmp,
        USERPROFILE: tmp,
      };
      assert.equal(buildEnrichedPath(emptyOverrideEnv, "win32"), "");
      assert.equal(resolveRipgrepBinary(emptyOverrideEnv, "win32"), null);

      const dedupedEmpty = buildSpawnEnv(emptyOverrideEnv, "win32");
      assert.deepEqual(
        Object.keys(dedupedEmpty).filter((k) => k.toUpperCase() === "PATH"),
        ["PATH"],
      );
      assert.equal(dedupedEmpty.PATH, "");
      assert.equal(dedupedEmpty.Path, undefined);

      // Non-empty later override drops stale earlier mixed-case key and enriches from the later value
      const activeOverrideEnv: NodeJS.ProcessEnv = {
        Path: staleDir,
        PATH: activeDir,
        HOME: tmp,
        USERPROFILE: tmp,
      };
      const dedupedActive = buildSpawnEnv(activeOverrideEnv, "win32");
      assert.deepEqual(
        Object.keys(dedupedActive).filter((k) => k.toUpperCase() === "PATH"),
        ["PATH"],
      );
      assert.equal(dedupedActive.Path, undefined);
      const activeParts = (dedupedActive.PATH ?? "").split(";");
      assert.equal(activeParts[0], activeDir);
      assert.ok(!activeParts.includes(staleDir), "Stale earlier Path entry must not survive deduplication");
    } finally {
      resetRipgrepCache();
      await fs.rm(tmp, { recursive: true, force: true });
    }
  });

  it("keeps exact PATH semantics and preserves unrelated Path/path keys on POSIX", async () => {
    const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "agy-fast-posix-path-"));
    try {
      const fakeHome = path.join(tmp, "home");
      const localBin = path.join(fakeHome, ".local", "bin");
      const customBin = path.join(tmp, "custom-rg-bin");
      await fs.mkdir(localBin, { recursive: true });
      await fs.mkdir(customBin, { recursive: true });

      const customRg = path.join(customBin, "rg");
      await fs.writeFile(customRg, "#!/bin/sh\necho 'ripgrep 14.0.0'\n", { mode: 0o755 });

      resetRipgrepCache();
      resetEnrichedPathCache();

      for (const posixPlatform of ["linux", "darwin"] as const) {
        // { PATH: "/usr/bin:/bin", Path: "/custom/app" } MUST keep "Path" intact and enrich "PATH" (not "Path")
        const mixedPosixEnv: NodeJS.ProcessEnv = {
          PATH: "/usr/bin:/bin",
          Path: "/custom/app",
          path: "/lower/app",
          HOME: fakeHome,
        };
        const spawned = buildSpawnEnv(mixedPosixEnv, posixPlatform);
        assert.equal(spawned.Path, "/custom/app", `POSIX (${posixPlatform}) must preserve unrelated Path key`);
        assert.equal(spawned.path, "/lower/app", `POSIX (${posixPlatform}) must preserve unrelated path key`);
        const pathStr = spawned.PATH ?? "";
        assert.ok(
          pathStr.startsWith("/usr/bin:/bin:"),
          `POSIX (${posixPlatform}) must preserve existing PATH prefix before enrichment`,
        );
        const hasPathEntry = (raw: string, entry: string): boolean =>
          raw === entry ||
          raw.startsWith(`${entry}:`) ||
          raw.endsWith(`:${entry}`) ||
          raw.includes(`:${entry}:`);
        assert.ok(
          hasPathEntry(pathStr, localBin),
          `POSIX (${posixPlatform}) must enrich exact PATH with HOME/.local/bin`,
        );
        assert.ok(
          !hasPathEntry(pathStr, "/custom/app"),
          `POSIX (${posixPlatform}) must not fold Path into PATH`,
        );

        // Explicit empty PATH="" with unrelated Path=/dir/with/rg keeps both intact and returns null for rg
        const emptyPosixEnv: NodeJS.ProcessEnv = {
          PATH: "",
          Path: customBin,
          AGY_FAST_DISABLE_BUNDLED_RG: "1",
          HOME: fakeHome,
        };
        assert.equal(buildEnrichedPath(emptyPosixEnv, posixPlatform), "");
        assert.equal(resolveRipgrepBinary(emptyPosixEnv, posixPlatform), null);
        const spawnedEmpty = buildSpawnEnv(emptyPosixEnv, posixPlatform);
        assert.equal(spawnedEmpty.PATH, "");
        assert.equal(spawnedEmpty.Path, customBin);

        // Env with only "Path" and no "PATH" must not read "Path" as PATH or inject PATH
        const onlyPathEnv: NodeJS.ProcessEnv = {
          Path: customBin,
          AGY_FAST_DISABLE_BUNDLED_RG: "1",
          HOME: fakeHome,
        };
        assert.equal(buildEnrichedPath(onlyPathEnv, posixPlatform), "");
        assert.equal(resolveRipgrepBinary(onlyPathEnv, posixPlatform), null);
        const spawnedOnlyPath = buildSpawnEnv(onlyPathEnv, posixPlatform);
        assert.equal(spawnedOnlyPath, onlyPathEnv);
        assert.equal(spawnedOnlyPath.Path, customBin);
        assert.equal(spawnedOnlyPath.PATH, undefined);
      }
    } finally {
      resetRipgrepCache();
      await fs.rm(tmp, { recursive: true, force: true });
    }
  });

  it("defaults CI=1 when unset, composes with buildSpawnEnv for GUI PATH enrichment, and preserves explicit CI overrides", async () => {
    const base: NodeJS.ProcessEnv = { CUSTOM_VAR: "keep" };
    const defaulted = buildNonInteractiveCheckEnv(base);
    assert.equal(defaulted.CUSTOM_VAR, "keep");
    assert.equal(defaulted.CI, "1");
    assert.equal(base.CI, undefined);

    assert.equal(buildNonInteractiveCheckEnv({ CI: undefined }).CI, "1");
    assert.equal(buildNonInteractiveCheckEnv({ CI: "" }).CI, "");
    assert.equal(buildNonInteractiveCheckEnv({ CI: "0" }).CI, "0");
    assert.equal(buildNonInteractiveCheckEnv({ CI: "false" }).CI, "false");
    assert.equal(buildNonInteractiveCheckEnv({ CI: "custom" }).CI, "custom");

    for (const platform of ["linux", "darwin", "win32"] as const) {
      assert.equal(buildNonInteractiveCheckEnv({ CI: "" }, platform).CI, "");
      assert.equal(buildNonInteractiveCheckEnv({ CI: "0" }, platform).CI, "0");
    }

    // POSIX is case-sensitive: lowercase `ci` must NOT suppress `CI=1`
    for (const posixPlatform of ["linux", "darwin"] as const) {
      const posixLower = buildNonInteractiveCheckEnv({ ci: "0" }, posixPlatform);
      assert.equal(posixLower.ci, "0");
      assert.equal(posixLower.CI, "1");
    }

    // Windows is case-insensitive: lowercase `ci` (including empty string) suppresses `CI=1`
    const winLowerZero = buildNonInteractiveCheckEnv({ ci: "0" }, "win32");
    assert.equal(winLowerZero.ci, "0");
    assert.equal(winLowerZero.CI, undefined);

    const winLowerEmpty = buildNonInteractiveCheckEnv({ ci: "" }, "win32");
    assert.equal(winLowerEmpty.ci, "");
    assert.equal(winLowerEmpty.CI, undefined);

    const winLowerUndef = buildNonInteractiveCheckEnv({ ci: undefined }, "win32");
    assert.equal(winLowerUndef.CI, "1");

    // Verify composition with buildSpawnEnv (#33/#159): no-arg / process.env calls set CI=1
    // AND still enrich stripped GUI PATH, while preserving explicit empty CI="" override.
    const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "agy-fast-check-env-path-"));
    const minimalDir = path.join(tmp, "minimal-bin");
    const fakeHome = path.join(tmp, "home");
    const localBin = path.join(fakeHome, ".local", "bin");
    await fs.mkdir(minimalDir, { recursive: true });
    await fs.mkdir(localBin, { recursive: true });

    const savedPathEntries = Object.keys(process.env)
      .filter((k) => k.toUpperCase() === "PATH")
      .map((k) => [k, process.env[k]] as const);
    const prevHome = process.env.HOME;
    const prevUserProfile = process.env.USERPROFILE;
    const prevCI = process.env.CI;
    try {
      for (const [k] of savedPathEntries) delete process.env[k];
      process.env.PATH = minimalDir;
      process.env.HOME = fakeHome;
      process.env.USERPROFILE = fakeHome;
      delete process.env.CI;
      resetEnrichedPathCache();

      const delim = process.platform === "win32" ? ";" : ":";
      const guiCheckEnv = buildNonInteractiveCheckEnv();
      assert.equal(guiCheckEnv.CI, "1");
      const guiPathParts = (guiCheckEnv.PATH || guiCheckEnv.Path || "").split(delim);
      assert.ok(
        guiPathParts.includes(path.dirname(process.execPath)),
        "Expected buildNonInteractiveCheckEnv() to enrich stripped GUI PATH via buildSpawnEnv",
      );
      if (process.platform !== "win32") {
        assert.ok(
          guiPathParts.includes(localBin),
          "Expected buildNonInteractiveCheckEnv() to include HOME/.local/bin",
        );
        try {
          if ((await fs.stat("/opt/homebrew/bin")).isDirectory()) {
            assert.ok(
              guiPathParts.includes("/opt/homebrew/bin"),
              "Expected buildNonInteractiveCheckEnv() to include /opt/homebrew/bin when present",
            );
          }
        } catch {
          // /opt/homebrew/bin not present on this host
        }
      }

      // Explicit empty CI="" is preserved AND PATH is still enriched
      process.env.CI = "";
      const emptyCiGuiEnv = buildNonInteractiveCheckEnv();
      assert.equal(emptyCiGuiEnv.CI, "");
      const emptyCiPathParts = (emptyCiGuiEnv.PATH || emptyCiGuiEnv.Path || "").split(delim);
      assert.ok(
        emptyCiPathParts.includes(path.dirname(process.execPath)),
        "Expected buildNonInteractiveCheckEnv() with CI='' to still enrich PATH",
      );
      if (process.platform !== "win32") {
        assert.ok(emptyCiPathParts.includes(localBin));
      }

      // Passing process.env explicitly also composes with buildSpawnEnv
      const explicitProcessEnv = buildNonInteractiveCheckEnv(process.env);
      assert.equal(explicitProcessEnv.CI, "");
      assert.ok(
        (explicitProcessEnv.PATH || explicitProcessEnv.Path || "")
          .split(delim)
          .includes(path.dirname(process.execPath)),
      );

      // Isolated custom baseEnv keeps PATH untouched while defaulting CI=1
      const isolatedEmpty = buildNonInteractiveCheckEnv({ PATH: "" });
      assert.equal(isolatedEmpty.PATH, "");
      assert.equal(isolatedEmpty.CI, "1");

      const isolatedCustom = buildNonInteractiveCheckEnv({
        PATH: minimalDir,
        HOME: fakeHome,
        USERPROFILE: fakeHome,
      });
      assert.equal(isolatedCustom.PATH, minimalDir);
      assert.equal(isolatedCustom.CI, "1");

      // End-to-end runChecks: default CI=1 + enriched PATH + explicit CI overrides
      delete process.env.CI;
      const defaultRes = await runChecks({
        outputMode: "full",
        commands: [
          {
            name: "ci-default",
            command: `${nodeBin} -e "console.log('CI=' + process.env.CI + '|HAS_NODE_DIR=' + (process.env.PATH || process.env.Path || '').includes(require('node:path').dirname(process.execPath)))"`,
          },
        ],
      });
      assert.equal(defaultRes.isError, false);
      assert.match(defaultRes.text, /CI=1\|HAS_NODE_DIR=true/);

      process.env.CI = "";
      const emptyRes = await runChecks({
        outputMode: "full",
        commands: [
          {
            name: "ci-empty",
            command: `${nodeBin} -e "console.log('CI=' + JSON.stringify(process.env.CI))"`,
          },
        ],
      });
      assert.equal(emptyRes.isError, false);
      assert.match(emptyRes.text, /CI=""/);

      process.env.CI = "custom";
      const explicitRes = await runChecks({
        outputMode: "full",
        commands: [
          {
            name: "ci-explicit",
            command: `${nodeBin} -e "console.log('CI=' + process.env.CI)"`,
          },
        ],
      });
      assert.equal(explicitRes.isError, false);
      assert.match(explicitRes.text, /CI=custom/);
    } finally {
      for (const k of Object.keys(process.env)) {
        if (k.toUpperCase() === "PATH") delete process.env[k];
      }
      for (const [k, v] of savedPathEntries) {
        if (v !== undefined) process.env[k] = v;
      }
      if (prevHome === undefined) delete process.env.HOME;
      else process.env.HOME = prevHome;
      if (prevUserProfile === undefined) delete process.env.USERPROFILE;
      else process.env.USERPROFILE = prevUserProfile;
      if (prevCI === undefined) delete process.env.CI;
      else process.env.CI = prevCI;
      resetEnrichedPathCache();
      await fs.rm(tmp, { recursive: true, force: true });
    }
  });

  it("detects watch/dev-server commands accurately without false positives and emits a timeout hint in compact and full modes", async () => {
    for (const watchCmd of [
      "vitest",
      "vitest && echo run",
      "npx vitest",
      "npx vitest src/a.test.ts",
      "pnpm exec vitest",
      "pnpm dlx vitest",
      "yarn vitest",
      "yarn dlx vitest",
      "bunx vitest",
      "bun x vitest",
      "npm exec -- vitest",
      "./node_modules/.bin/vitest",
      ".\\node_modules\\.bin\\vitest.cmd",
      "CI= vitest",
      "CI=0 vitest",
      "jest --watch",
      "jest --watchAll",
      "tsc -w",
      "tsc --watch",
      "esbuild src/index.ts --watch",
      "echo ok && tsc -w",
      "echo ok; vitest",
      "false || tsc -w",
      "vitest | cat",
      "echo ok\nvitest",
      "webpack --watch",
      "webpack -w",
      "webpack --watch-files src/",
      "rollup -w",
      "vite build -w",
      "swc src -d dist -w",
      "mocha -w",
      "sass -w src:dist",
      "tailwindcss -w",
      "vite dev",
      "next dev",
      "nuxt dev",
      "astro dev",
      "remix dev",
      "nodemon src/index.ts",
      "nodemon -V src/index.ts",
      "cargo watch -x test",
      "cargo +nightly watch -x test",
      "pytest-watch",
      "ptw",
      "tsx watch src/server.ts",
      `${nodeBin} script.js --watch`,
      // Windows PowerShell wrappers unwrapped before watch-mode detection
      'pwsh -c "tsc -w"',
      'powershell -Command "vitest"',
      'powershell.exe -NoProfile -Command "npx vitest"',
      'pwsh -NoLogo -NoProfile -NonInteractive -c "jest --watch"',
      'pwsh -c "vite dev"',
      `powershell -Command "$env:CI=''; vitest"`,
    ]) {
      assert.equal(
        detectWatchModeHint(watchCmd),
        WATCH_MODE_TIMEOUT_HINT,
        `expected watch hint for: ${watchCmd}`,
      );
    }

    for (const nonWatchCmd of [
      // Flags after `--` are positional arguments / search patterns, NOT watch flags
      "rg -- --watch src/",
      "git grep -- --watch",
      "vitest run -- --watch",
      "tsc -- -w",
      `${nodeBin} -e "setTimeout(()=>{}, 5000)" -- --watch`,
      // Vitest `--run` / `-v` disable watch mode even when `--watch` is present
      "vitest --watch --run",
      "vitest --run --watch",
      "vitest -v --watch",
      // PowerShell-wrapped non-watch commands must not produce false positives
      'pwsh -c "rg -- --watch src/"',
      'pwsh -c "vitest --watch --run"',
      'pwsh -c "tsc --noEmit"',
      'powershell -Command "Get-ChildItem | Select-Object -First 5"',
      // Jest -w is --maxWorkers, NOT --watch
      "jest -w 2",
      "jest --ci -w 50%",
      "npx jest -w 4",
      "yarn jest -w 2",
      // Shell operators isolate segments so `-w` on later non-watch tools does not leak
      "tsc --noEmit && git diff -w",
      "tsc --noEmit && rg -w foo src/",
      "tsc --noEmit; grep -w foo src/",
      // Negated / false values including quoted forms
      "tsc -w=false",
      "tsc -w=0",
      'tsc -w="false"',
      "tsc -w='0'",
      "tsc -w false",
      "vitest --watch=false",
      'vitest --watch="false"',
      "vitest --watch='false'",
      "vitest --watch=0",
      'vitest --watch="0"',
      "vitest --watch='0'",
      "vitest --watch false",
      "vitest --no-watch",
      "jest --watch=false",
      "jest --watchAll=false",
      'jest --watchAll="false"',
      "jest --no-watch",
      // `vitest` in arguments, paths, or script names (not command-head)
      "eslint vitest.config.ts",
      "tsc --noEmit vitest.config.ts",
      "cd /tmp/vitest-demo && cargo build",
      "npm run test:vitest",
      "pnpm run test:vitest",
      "yarn run test:vitest",
      'echo "vitest && tsc -w"',
      "echo 'vitest' && cargo test",
      // Non-watch vitest subcommands and flags
      "vitest typecheck",
      "vitest list",
      "vitest run",
      "vitest bench",
      "vitest related src/index.ts",
      "npx vitest --run",
      "pnpm exec vitest run",
      "./node_modules/.bin/vitest typecheck",
      "vitest -c vitest.config.ts run",
      "vitest --version",
      "vitest -v",
      "vitest --help",
      "vitest -h",
      // Other non-watch tools
      "prettier -w src/",
      "npm -w packages/a run build",
      "pnpm -w test",
      "npm test",
      "tsc --noEmit",
      "rg -w foo src/",
      `${nodeBin} -e "setTimeout(()=>{}, 5000)"`,
    ]) {
      assert.equal(
        detectWatchModeHint(nonWatchCmd),
        null,
        `expected no watch hint for: ${nonWatchCmd}`,
      );
    }

    const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "agy-fast-watch-hint-"));
    try {
      const hangScript = path.join(tmp, "hang.js");
      await fs.writeFile(hangScript, "setTimeout(() => {}, 5000);\n", "utf8");
      const hangScriptArg = JSON.stringify(hangScript);

      const compactRes = await runChecks(
        {
          outputMode: "compact",
          timeoutSec: 5,
          commands: [
            {
              name: "watch-hang",
              command: `${nodeBin} ${hangScriptArg} --watch`,
            },
          ],
        },
        400,
      );
      assert.equal(compactRes.isError, false);
      assert.match(compactRes.text, /TIMEOUT/);
      assert.ok(compactRes.text.includes(WATCH_MODE_TIMEOUT_HINT));

      const fullRes = await runChecks(
        {
          outputMode: "full",
          timeoutSec: 5,
          commands: [
            {
              name: "watch-hang-full",
              command: `${nodeBin} ${hangScriptArg} --watch`,
            },
          ],
        },
        400,
      );
      assert.equal(fullRes.isError, false);
      assert.match(fullRes.text, /TIMEOUT/);
      assert.ok(fullRes.text.includes(WATCH_MODE_TIMEOUT_HINT));

      const afterDoubleDashRes = await runChecks(
        {
          outputMode: "compact",
          timeoutSec: 5,
          commands: [
            {
              name: "after-double-dash",
              command: `${nodeBin} ${hangScriptArg} -- --watch`,
            },
          ],
        },
        400,
      );
      assert.equal(afterDoubleDashRes.isError, false);
      assert.match(afterDoubleDashRes.text, /TIMEOUT/);
      assert.ok(!afterDoubleDashRes.text.includes(WATCH_MODE_TIMEOUT_HINT));

      const normalRes = await runChecks(
        {
          outputMode: "compact",
          timeoutSec: 5,
          commands: [
            {
              name: "plain-hang",
              command: `${nodeBin} ${hangScriptArg}`,
            },
          ],
        },
        400,
      );
      assert.equal(normalRes.isError, false);
      assert.match(normalRes.text, /TIMEOUT/);
      assert.ok(!normalRes.text.includes(WATCH_MODE_TIMEOUT_HINT));
    } finally {
      await fs.rm(tmp, { recursive: true, force: true });
    }
  });
});

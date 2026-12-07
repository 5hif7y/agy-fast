import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, before, describe, it } from "node:test";
import {
  analyzePaths,
  analyzePathsByUsage,
  analyzeTranscriptSessions,
  classifySessionKind,
  collectTranscriptFiles,
  evaluateBenchmarkDiagnostics,
  filterStepsByTime,
  formatCompareMarkdown,
  formatDiagnosticsMarkdown,
  formatMetricsMarkdown,
  formatUsageSplitMarkdown,
  loadSessionsFromFiles,
  parseTranscriptJsonl,
  parseTranscriptJsonlFile,
  type BenchmarkMetrics,
  type SkippedTranscriptFile,
  type TranscriptStep,
} from "../src/benchmark-core.js";
import {
  discoverLocalBrainDirs,
  expandHomePath,
  formatAnalyzeZeroSessionHint,
  formatSkippedFilesWarning,
  formatSurfacesZeroSessionHint,
  getHomeDir,
  isPermissionDeniedSkipped,
  parsePositiveInt,
  parseTimeFilter,
  resolveSurfaceBrainDirs,
} from "../src/utils/benchmark-cli-helpers.js";

const BENCHMARK_CLI = path.resolve(process.cwd(), "dist", "benchmark.mjs");

describe("benchmark analyzer & CLI", () => {
  let tmpDir: string;

  before(async () => {
    tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "agy-fast-bench-"));
  });

  after(async () => {
    await fs.rm(tmpDir, { recursive: true, force: true });
  });

  it("computes accurate latency, fragmentation, shell search, and cache metrics", () => {
    const jsonl = [
      JSON.stringify({
        step_index: 0,
        type: "USER_INPUT",
        created_at: "2026-10-01T10:00:00Z",
      }),
      // Turn 1: single run_command (rg)
      JSON.stringify({
        step_index: 1,
        type: "PLANNER_RESPONSE",
        created_at: "2026-10-01T10:00:00Z",
        input_tokens: 20_000,
        cache_read_tokens: 0,
        output_tokens: 200,
        tool_calls: [{ name: "run_command", args: { CommandLine: "rg foo src/" } }],
      }),
      JSON.stringify({
        step_index: 2,
        type: "GENERIC",
        created_at: "2026-10-01T10:00:08Z",
      }),
      // Turn 2: consecutive single run_command (git status) -> 1 extra chain turn
      JSON.stringify({
        step_index: 3,
        type: "PLANNER_RESPONSE",
        created_at: "2026-10-01T10:00:10Z",
        input_tokens: 5_000,
        cache_read_tokens: 20_000,
        output_tokens: 150,
        tool_calls: [{ name: "run_command", args: { CommandLine: "git status" } }],
      }),
      JSON.stringify({
        step_index: 4,
        type: "GENERIC",
        created_at: "2026-10-01T10:00:17Z",
      }),
      // Turn 3: 3 edit_file calls on same file (2 redundant) with stream spread 10s + exec 5s
      JSON.stringify({
        step_index: 5,
        type: "PLANNER_RESPONSE",
        created_at: "2026-10-01T10:00:19Z",
        input_tokens: 10_000,
        cache_read_tokens: 150_000,
        output_tokens: 1000,
        tool_calls: [
          { name: "edit_file", args: { Path: "/repo/a.ts" } },
          { name: "edit_file", args: { Path: "/repo/a.ts" } },
          { name: "edit_file", args: { Path: "/repo/a.ts" } },
        ],
      }),
      JSON.stringify({
        step_index: 6,
        type: "GENERIC",
        created_at: "2026-10-01T10:00:25Z",
      }),
      JSON.stringify({
        step_index: 7,
        type: "GENERIC",
        created_at: "2026-10-01T10:00:35Z",
      }),
      // Turn 4: blocking ask_question (wait excluded from active time)
      JSON.stringify({
        step_index: 8,
        type: "PLANNER_RESPONSE",
        created_at: "2026-10-01T10:00:40Z",
        input_tokens: 5_000,
        cache_read_tokens: 155_000,
        output_tokens: 100,
        tool_calls: [{ name: "ask_question", args: {} }],
      }),
      JSON.stringify({
        step_index: 9,
        type: "GENERIC",
        created_at: "2026-10-01T10:05:40Z",
      }),
      // Turn 5: agy-fast batch_search after >60s gap
      JSON.stringify({
        step_index: 10,
        type: "PLANNER_RESPONSE",
        created_at: "2026-10-01T10:05:45Z",
        input_tokens: 10_000,
        cache_read_tokens: 160_000,
        output_tokens: 300,
        tool_calls: [{ name: "mcp_agy-fast_fast_batch_search", args: {} }],
      }),
      "not valid json line to ignore",
    ].join("\n");

    const steps = parseTranscriptJsonl(jsonl);
    const metrics = analyzeTranscriptSessions([steps]);

    assert.equal(metrics.sessions, 1);
    assert.equal(metrics.llmTurns, 5);
    assert.equal(metrics.totalToolCalls, 7);
    assert.equal(metrics.consecutiveSingleChainsExtraTurns, 1);
    assert.equal(metrics.editFileCalls, 3);
    assert.equal(metrics.redundantSameTurnEditFileCalls, 2);
    assert.equal(metrics.runCommandCalls, 2);
    assert.equal(metrics.readonlySearchRunCommandCalls, 2);
    assert.equal(metrics.agyFastToolCalls.batch_search, 1);
    // Turn 1: llm 8 + exec 2 = 10
    // Turn 2: llm 7 + exec 2 = 9
    // Turn 3: llm 6 + spread 10 + exec 5 = 21
    // Turn 4: excluded (ask_question)
    assert.equal(metrics.llmTimeSec, 21);
    assert.equal(metrics.streamWaitSec, 10);
    assert.equal(metrics.toolExecTimeSec, 9);
    assert.equal(metrics.activeTimeSec, 40);
    assert.ok(metrics.over150kContextRatio > 0.5);
    assert.ok(metrics.over60sGapRatio > 0);
  });

  it("runs CLI analyze and compare commands cleanly", async () => {
    const beforeFile = path.join(tmpDir, "before.jsonl");
    const afterFile = path.join(tmpDir, "after.jsonl");

    await fs.writeFile(
      beforeFile,
      [
        JSON.stringify({
          type: "PLANNER_RESPONSE",
          created_at: "2026-10-01T10:00:00Z",
          input_tokens: 10000,
          cache_read_tokens: 50000,
          output_tokens: 500,
          tool_calls: [{ name: "run_command", args: { CommandLine: "rg a" } }],
        }),
        JSON.stringify({ type: "GENERIC", created_at: "2026-10-01T10:00:10Z" }),
        JSON.stringify({
          type: "PLANNER_RESPONSE",
          created_at: "2026-10-01T10:00:15Z",
          input_tokens: 10000,
          cache_read_tokens: 50000,
          output_tokens: 500,
          tool_calls: [],
        }),
      ].join("\n"),
      "utf8",
    );

    await fs.writeFile(
      afterFile,
      [
        JSON.stringify({
          type: "PLANNER_RESPONSE",
          created_at: "2026-10-01T10:00:00Z",
          input_tokens: 10000,
          cache_read_tokens: 50000,
          output_tokens: 500,
          tool_calls: [{ name: "fast:batch_search", args: {} }],
        }),
        JSON.stringify({ type: "GENERIC", created_at: "2026-10-01T10:00:07Z" }),
        JSON.stringify({
          type: "PLANNER_RESPONSE",
          created_at: "2026-10-01T10:00:08Z",
          input_tokens: 10000,
          cache_read_tokens: 50000,
          output_tokens: 500,
          tool_calls: [],
        }),
      ].join("\n"),
      "utf8",
    );

    const analyzeJson = execFileSync(
      process.execPath,
      [BENCHMARK_CLI, "analyze", beforeFile, "--json"],
      { encoding: "utf8" },
    );
    const parsed = JSON.parse(analyzeJson);
    assert.equal(parsed.sessions, 1);
    assert.equal(parsed.activeTimeSec, 15);

    const compareMd = execFileSync(
      process.execPath,
      [BENCHMARK_CLI, "compare", "--before", beforeFile, "--after", afterFile],
      { encoding: "utf8" },
    );
    assert.match(compareMd, /# agy-fast A\/B Comparison/);
    assert.match(compareMd, /Active time \(s\) \| 15\.0 \| 8\.0 \| -46\.7%/);
  });

  it("recurses nested session dirs, recognizes slash/dot MCP tool names, and errors on missing explicit paths", async () => {
    const rootSessionDir = path.join(tmpDir, "nested-root");
    const subSessionDir = path.join(rootSessionDir, "child");
    await fs.mkdir(subSessionDir, { recursive: true });

    const turnLine = (toolName: string) =>
      JSON.stringify({
        type: "PLANNER_RESPONSE",
        created_at: "2026-10-01T10:00:00Z",
        output_tokens: 100,
        tool_calls: [{ name: toolName, args: {} }],
      });

    await fs.writeFile(
      path.join(rootSessionDir, "transcript.jsonl"),
      turnLine("fast/apply_edits") + "\n",
      "utf8",
    );
    await fs.writeFile(
      path.join(subSessionDir, "transcript.jsonl"),
      turnLine("fast.run_checks") + "\n",
      "utf8",
    );

    const outJson = execFileSync(
      process.execPath,
      [BENCHMARK_CLI, "analyze", rootSessionDir, "--json"],
      { encoding: "utf8" },
    );
    const parsed = JSON.parse(outJson);
    assert.equal(parsed.sessions, 2);
    assert.equal(parsed.agyFastToolCalls.apply_edits, 1);
    assert.equal(parsed.agyFastToolCalls.run_checks, 1);

    // Also recognize Antigravity lazy-loaded call_mcp_tool entries (including JSON-encoded ServerName/ToolName)
    const lazyMetrics = analyzeTranscriptSessions([
      [
        {
          type: "PLANNER_RESPONSE",
          created_at: "2026-10-01T10:00:00Z",
          output_tokens: 100,
          tool_calls: [
            {
              name: "call_mcp_tool",
              args: {
                ServerName: '"agy-fast_fast"',
                ToolName: '"batch_search"',
                Arguments: "{}",
              },
            },
            {
              name: "call_mcp_tool",
              args: {
                ServerName: '"agy-fast_fast"',
                ToolName: '"read_slices"',
                Arguments: "{}",
              },
            },
            {
              name: "call_mcp_tool",
              args: {
                ServerName: '"other_server"',
                ToolName: '"batch_search"',
                Arguments: "{}",
              },
            },
          ],
        },
      ],
    ]);
    assert.equal(lazyMetrics.agyFastToolCalls.batch_search, 1);
    assert.equal(lazyMetrics.agyFastToolCalls.read_slices, 1);

    assert.throws(() => {
      execFileSync(
        process.execPath,
        [BENCHMARK_CLI, "analyze", path.join(tmpDir, "does-not-exist.jsonl")],
        { stdio: "pipe" },
      );
    });
  });

  it("skips chunks/, swarm/board.jsonl, and scratch/results.jsonl in brain directories while preserving custom dirs", async () => {
    const brainDir = path.join(tmpDir, "brain");
    const sess1Logs = path.join(brainDir, "sess-1", ".system_generated", "logs");
    const sess1ChunksFull = path.join(sess1Logs, "chunks", "transcript_full");
    const sess1ChunksBasic = path.join(sess1Logs, "chunks", "transcript");
    const sess1Swarm = path.join(brainDir, "sess-1", ".system_generated", "swarm");
    const sess1Scratch = path.join(brainDir, "sess-1", "scratch", "run1");
    const sess2Logs = path.join(brainDir, "sess-2", ".system_generated", "logs");
    const sess2Chunks = path.join(sess2Logs, "chunks", "transcript");
    const orphanScratch = path.join(brainDir, "sess-orphan", "scratch");

    await Promise.all([
      fs.mkdir(sess1ChunksFull, { recursive: true }),
      fs.mkdir(sess1ChunksBasic, { recursive: true }),
      fs.mkdir(sess1Swarm, { recursive: true }),
      fs.mkdir(sess1Scratch, { recursive: true }),
      fs.mkdir(sess2Chunks, { recursive: true }),
      fs.mkdir(orphanScratch, { recursive: true }),
    ]);

    const plannerLine = (tok: number) =>
      JSON.stringify({
        type: "PLANNER_RESPONSE",
        created_at: "2026-10-01T10:00:00Z",
        output_tokens: tok,
        tool_calls: [],
      }) + "\n";

    // Session 1 has full, basic, chunks, board.jsonl, and scratch/results.jsonl
    await fs.writeFile(path.join(sess1Logs, "transcript_full.jsonl"), plannerLine(500), "utf8");
    await fs.writeFile(path.join(sess1Logs, "transcript.jsonl"), plannerLine(100), "utf8");
    await fs.writeFile(path.join(sess1ChunksFull, "00000000.jsonl"), plannerLine(500), "utf8");
    await fs.writeFile(path.join(sess1ChunksFull, "00000001.jsonl"), plannerLine(500), "utf8");
    await fs.writeFile(path.join(sess1ChunksBasic, "00000000.jsonl"), plannerLine(100), "utf8");
    await fs.writeFile(path.join(sess1Swarm, "board.jsonl"), plannerLine(999), "utf8");
    await fs.writeFile(path.join(sess1Scratch, "results.jsonl"), plannerLine(999), "utf8");

    // Session 2 only has transcript.jsonl + chunk duplicate
    await fs.writeFile(path.join(sess2Logs, "transcript.jsonl"), plannerLine(300), "utf8");
    await fs.writeFile(path.join(sess2Chunks, "00000000.jsonl"), plannerLine(300), "utf8");

    // Orphan brain dir without .system_generated
    await fs.writeFile(path.join(orphanScratch, "results.jsonl"), plannerLine(999), "utf8");

    const brainFiles = await collectTranscriptFiles([brainDir]);
    assert.deepEqual(brainFiles, [
      path.join(sess1Logs, "transcript_full.jsonl"),
      path.join(sess2Logs, "transcript.jsonl"),
    ]);

    const brainMetrics = await analyzePaths([brainDir]);
    assert.equal(brainMetrics.sessions, 2);
    assert.equal(brainMetrics.totalOutputTokens, 800);

    // Passing a single session dir (<id>/) also skips chunks/swarm/scratch
    const singleSessionFiles = await collectTranscriptFiles([
      path.join(brainDir, "sess-1"),
    ]);
    assert.deepEqual(singleSessionFiles, [
      path.join(sess1Logs, "transcript_full.jsonl"),
    ]);

    // Passing an orphan brain session dir directly still ignores non-transcript jsonl
    const orphanDirect = path.join(brainDir, "sess-orphan");
    await fs.writeFile(path.join(orphanDirect, "notes.jsonl"), plannerLine(999), "utf8");
    const orphanFiles = await collectTranscriptFiles([orphanDirect]);
    assert.deepEqual(orphanFiles, []);

    // Custom non-brain dir still collects custom *.jsonl files (including scratch/ and swarm/) while skipping chunks/
    const customDir = path.join(tmpDir, "custom-runs");
    await fs.mkdir(path.join(customDir, "chunks"), { recursive: true });
    await fs.mkdir(path.join(customDir, "scratch"), { recursive: true });
    await fs.mkdir(path.join(customDir, "swarm"), { recursive: true });
    await fs.writeFile(path.join(customDir, "run-a.jsonl"), plannerLine(50), "utf8");
    await fs.writeFile(path.join(customDir, "run-b.jsonl"), plannerLine(60), "utf8");
    await fs.writeFile(path.join(customDir, "scratch", "run-c.jsonl"), plannerLine(70), "utf8");
    await fs.writeFile(path.join(customDir, "swarm", "run-d.jsonl"), plannerLine(80), "utf8");
    await fs.writeFile(path.join(customDir, "chunks", "00000000.jsonl"), plannerLine(50), "utf8");

    const customFiles = await collectTranscriptFiles([customDir]);
    assert.deepEqual(customFiles, [
      path.join(customDir, "run-a.jsonl"),
      path.join(customDir, "run-b.jsonl"),
      path.join(customDir, "scratch", "run-c.jsonl"),
      path.join(customDir, "swarm", "run-d.jsonl"),
    ]);

    // Symlinked transcript files & session dirs are collected, deduplicated, and cycle-safe
    const symlinkDir = path.join(tmpDir, "symlink-runs");
    await fs.mkdir(symlinkDir, { recursive: true });
    try {
      await fs.symlink(
        path.join(sess1Logs, "transcript_full.jsonl"),
        path.join(symlinkDir, "s1-link.jsonl"),
      );
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      if (process.platform !== "win32" || (code !== "EPERM" && code !== "ENOTSUP")) {
        throw err;
      }
    }

    const dirLinkType = process.platform === "win32" ? "junction" : "dir";
    await fs.symlink(
      path.join(brainDir, "sess-1"),
      path.join(symlinkDir, "s1-dir-link"),
      dirLinkType,
    );
    await fs.symlink(
      path.join(brainDir, "sess-2"),
      path.join(symlinkDir, "s2-dir-link"),
      dirLinkType,
    );
    await fs.symlink(symlinkDir, path.join(symlinkDir, "self-loop"), dirLinkType);

    const symlinkFiles = await collectTranscriptFiles([symlinkDir]);
    assert.equal(symlinkFiles.length, 2);
    const symlinkMetrics = await analyzePaths([symlinkDir]);
    assert.equal(symlinkMetrics.sessions, 2);
    assert.equal(symlinkMetrics.totalOutputTokens, 800);
  });

  it("unwraps double-JSON-encoded args, supports call.arguments, and matches git -C and env-prefixed readonly commands", () => {
    const readonlyCmds = [
      // Double-JSON-encoded readonly commands (real transcript.jsonl format)
      { args: { CommandLine: JSON.stringify("ls -la /repo") } },
      { args: { CommandLine: JSON.stringify("git -C /repo status -s") } },
      { args: { CommandLine: JSON.stringify('git -C "/my repo" --no-pager diff --stat') } },
      { args: { CommandLine: JSON.stringify('HOME=/tmp LC_ALL=C grep -rn "foo" src/') } },
      { args: { CommandLine: JSON.stringify('FOO="bar baz" env LC_ALL=C rg -n "Map<String, Object>" src/') } },
      { args: { CommandLine: JSON.stringify("cd /repo && GIT_PAGER=cat git -C /other log -n 5") } },
      { args: { CommandLine: JSON.stringify("cd /repo; rg foo src/ || true") } },
      { args: { CommandLine: JSON.stringify('find . -name "*.ts" 2>/dev/null | sort | head -n 20') } },
      { args: { CommandLine: JSON.stringify("git branch --show-current && git remote -v && git tag --list") } },
      { args: { CommandLine: JSON.stringify("git branch --color=always") } },
      { args: { CommandLine: JSON.stringify("git branch --color --list") } },
      { args: { CommandLine: JSON.stringify("git branch --abbrev=8 --list") } },
      { args: { CommandLine: JSON.stringify("git branch --column=never") } },
      { args: { CommandLine: JSON.stringify("git tag --color --list") } },
      { args: { CommandLine: JSON.stringify("git tag --column=never") } },
      { args: { CommandLine: JSON.stringify("wc -l < src/index.ts") } },
      // call.arguments object and JSON-string fallbacks
      { arguments: { CommandLine: JSON.stringify("wc -l src/index.ts") } },
      { arguments: JSON.stringify({ CommandLine: "rg hello src/" }) },
      // Truncated double-JSON-encoded commands (including \uXXXX escapes) from transcript.jsonl
      { args: { CommandLine: '"grep -rn \\"pattern\\" src/ ...\n<truncated 400 bytes>' } },
      { args: { CommandLine: '"cd /repo \\u0026\\u0026 rg foo src/\n<truncated 120 bytes>' } },
    ];

    const nonReadonlyCmds = [
      // Heredoc, file redirects (with or without space), and in-place edits
      { args: { CommandLine: JSON.stringify("cat << 'EOF' > /tmp/out.py\nprint(1)\nEOF") } },
      { args: { CommandLine: JSON.stringify("rg foo src/ > out.txt") } },
      { args: { CommandLine: JSON.stringify("cat a>b") } },
      { args: { CommandLine: JSON.stringify("sed -i '' 's/a/b/' file.ts") } },
      { args: { CommandLine: JSON.stringify("sed -Ei 's/a/b/' file.ts") } },
      { args: { CommandLine: JSON.stringify("sed --in-place 's/a/b/' file.ts") } },
      { args: { CommandLine: JSON.stringify("awk -i inplace '{print}' file.ts") } },
      // Mutating git, find, and fd invocations
      { args: { CommandLine: JSON.stringify('git -C /repo commit -m "msg"') } },
      { args: { CommandLine: JSON.stringify("git -C /repo branch -D old") } },
      { args: { CommandLine: JSON.stringify("git branch -f main HEAD") } },
      { args: { CommandLine: JSON.stringify("git branch new-feature") } },
      { args: { CommandLine: JSON.stringify("git branch --color new-branch") } },
      { args: { CommandLine: JSON.stringify("git branch --column new-branch") } },
      { args: { CommandLine: JSON.stringify("git branch --abbrev new-branch") } },
      { args: { CommandLine: JSON.stringify("git branch --color -D --column target") } },
      { args: { CommandLine: JSON.stringify("git branch --merged -D old") } },
      { args: { CommandLine: JSON.stringify("git remote add origin https://example.com") } },
      { args: { CommandLine: JSON.stringify("git remote set-head origin main") } },
      { args: { CommandLine: JSON.stringify("git diff --output=patch.diff") } },
      { args: { CommandLine: JSON.stringify("git tag v1.0.0") } },
      { args: { CommandLine: JSON.stringify("git tag --color evil-tag") } },
      { args: { CommandLine: JSON.stringify("git tag --column evil-tag") } },
      { args: { CommandLine: JSON.stringify("git tag --color -d --column v0.2.2") } },
      { args: { CommandLine: JSON.stringify("find . -name '.DS_Store' -delete") } },
      { args: { CommandLine: JSON.stringify("find . -name '*.tmp' -exec rm {} +") } },
      // Chained, piped, and multi-line mutating commands
      { args: { CommandLine: JSON.stringify("git remote -v && git push --follow-tags origin main") } },
      { args: { CommandLine: JSON.stringify("cd /repo && git status --short && npm run verify") } },
      { args: { CommandLine: JSON.stringify("ls -la /tmp\nmkdir -p /tmp/out") } },
      { args: { CommandLine: JSON.stringify("cat file.txt | tee out.txt") } },
      { args: { CommandLine: JSON.stringify("find . -name '*.log' | xargs rm") } },
      { args: { CommandLine: JSON.stringify("ls && (pdflatex main.tex)") } },
      { args: { CommandLine: JSON.stringify("ls $(rm -rf /tmp/x)") } },
      // Non-search executables sharing prefix with search commands, and glue-only commands
      { args: { CommandLine: JSON.stringify("tree-sitter build") } },
      { args: { CommandLine: JSON.stringify("file-watcher --run") } },
      { args: { CommandLine: JSON.stringify("ls/run.sh") } },
      { args: { CommandLine: JSON.stringify("echo hello") } },
    ];

    const steps = parseTranscriptJsonl(
      [
        JSON.stringify({
          type: "PLANNER_RESPONSE",
          created_at: "2026-10-01T10:00:00Z",
          output_tokens: 200,
          tool_calls: [
            ...readonlyCmds.map((c) => ({ name: "run_command", ...c })),
            ...nonReadonlyCmds.map((c) => ({ name: "run_command", ...c })),
            // Double-JSON-encoded edit_file Path matching plain Path and arguments fallback
            { name: "edit_file", args: { Path: JSON.stringify("/repo/a.ts") } },
            { name: "edit_file", args: { Path: "/repo/a.ts" } },
            { name: "edit_file", arguments: { Path: JSON.stringify("/repo/a.ts") } },
            // Empty double-JSON-encoded paths must not falsely collide as redundant
            { name: "edit_file", args: { Path: JSON.stringify("") } },
            { name: "edit_file", args: { Path: JSON.stringify("") } },
          ],
        }),
      ].join("\n"),
    );

    const metrics = analyzeTranscriptSessions([steps]);
    assert.equal(metrics.runCommandCalls, readonlyCmds.length + nonReadonlyCmds.length);
    assert.equal(metrics.readonlySearchRunCommandCalls, readonlyCmds.length);
    assert.equal(metrics.editFileCalls, 5);
    assert.equal(metrics.redundantSameTurnEditFileCalls, 2);

    const readonlyOnly = analyzeTranscriptSessions([
      [{ type: "PLANNER_RESPONSE", tool_calls: readonlyCmds.map((c) => ({ name: "run_command", ...c })) }],
    ]);
    assert.equal(readonlyOnly.readonlySearchRunCommandCalls, readonlyCmds.length);
    const nonReadonlyOnly = analyzeTranscriptSessions([
      [{ type: "PLANNER_RESPONSE", tool_calls: nonReadonlyCmds.map((c) => ({ name: "run_command", ...c })) }],
    ]);
    assert.equal(nonReadonlyOnly.readonlySearchRunCommandCalls, 0);
  });

  it("supports --recent <N> to select the N most recently modified transcripts and rejects invalid CLI flags", async () => {
    const recentDir = path.join(tmpDir, "recent-sessions");
    await fs.mkdir(recentDir, { recursive: true });

    const makeTurn = (tokens: number) =>
      JSON.stringify({
        type: "PLANNER_RESPONSE",
        created_at: "2026-10-01T10:00:00Z",
        output_tokens: tokens,
        tool_calls: [],
      }) + "\n";

    const fOld = path.join(recentDir, "s1-old.jsonl");
    const fMid = path.join(recentDir, "s2-mid.jsonl");
    const fNew = path.join(recentDir, "s3-new.jsonl");
    const fEmpty = path.join(recentDir, "s4-empty.jsonl");

    await fs.writeFile(fOld, makeTurn(100), "utf8");
    await fs.writeFile(fMid, makeTurn(200), "utf8");
    await fs.writeFile(fNew, makeTurn(400), "utf8");
    await fs.writeFile(fEmpty, JSON.stringify({ type: "USER_INPUT" }) + "\n", "utf8");

    // Set distinct mtimes: old < mid < new < empty
    await fs.utimes(fOld, new Date("2026-10-01T01:00:00Z"), new Date("2026-10-01T01:00:00Z"));
    await fs.utimes(fMid, new Date("2026-10-01T02:00:00Z"), new Date("2026-10-01T02:00:00Z"));
    await fs.utimes(fNew, new Date("2026-10-01T03:00:00Z"), new Date("2026-10-01T03:00:00Z"));
    await fs.utimes(fEmpty, new Date("2026-10-01T04:00:00Z"), new Date("2026-10-01T04:00:00Z"));

    const recent2 = JSON.parse(
      execFileSync(
        process.execPath,
        [BENCHMARK_CLI, "analyze", recentDir, "--recent", "2", "--json"],
        { encoding: "utf8" },
      ),
    );
    assert.equal(recent2.sessions, 2);
    assert.equal(recent2.totalOutputTokens, 600); // s3-new (400) + s2-mid (200)

    const recent1 = JSON.parse(
      execFileSync(
        process.execPath,
        [BENCHMARK_CLI, "analyze", recentDir, "--recent=1", "--json"],
        { encoding: "utf8" },
      ),
    );
    assert.equal(recent1.sessions, 1);
    assert.equal(recent1.totalOutputTokens, 400); // s3-new only

    const recent10 = await analyzePaths([recentDir], { recent: 10 });
    assert.equal(recent10.sessions, 3);
    assert.equal(recent10.totalOutputTokens, 700);

    // Deterministic tie-breaking when two transcripts share identical mtimeMs
    const tieDir = path.join(tmpDir, "tie-sessions");
    await fs.mkdir(tieDir, { recursive: true });
    const tieA = path.join(tieDir, "a.jsonl");
    const tieB = path.join(tieDir, "b.jsonl");
    await fs.writeFile(tieA, makeTurn(111), "utf8");
    await fs.writeFile(tieB, makeTurn(222), "utf8");
    const sameDate = new Date("2026-10-01T05:00:00Z");
    await fs.utimes(tieA, sameDate, sameDate);
    await fs.utimes(tieB, sameDate, sameDate);
    const tieRes = await analyzePaths([tieDir], { recent: 1 });
    assert.equal(tieRes.sessions, 1);
    assert.equal(tieRes.totalOutputTokens, 111); // deterministic ascending path tie-break

    // compare supports --before=<path> and --after=<path>
    const cmpOut = JSON.parse(
      execFileSync(
        process.execPath,
        [BENCHMARK_CLI, "compare", `--before=${fOld}`, `--after=${fNew}`, "--json"],
        { encoding: "utf8" },
      ),
    );
    assert.equal(cmpOut.before.totalOutputTokens, 100);
    assert.equal(cmpOut.after.totalOutputTokens, 400);

    // --local with --recent on a fresh HOME without brain dirs returns 0 sessions cleanly
    const freshHome = path.join(tmpDir, "fresh-home");
    await fs.mkdir(freshHome, { recursive: true });
    const freshEnv: NodeJS.ProcessEnv = { ...process.env, HOME: freshHome, USERPROFILE: freshHome };
    delete freshEnv.GEMINI_HOME;
    delete freshEnv.ANTIGRAVITY_APP_DATA_DIR;
    const freshOut = JSON.parse(
      execFileSync(
        process.execPath,
        [BENCHMARK_CLI, "analyze", "--local", "--recent", "5", "--json"],
        {
          encoding: "utf8",
          env: freshEnv,
        },
      ),
    );
    assert.equal(freshOut.sessions, 0);

    await assert.rejects(() => analyzePaths([recentDir], { recent: 0 }), RangeError);
    await assert.rejects(() => analyzePaths([recentDir], { recent: 1e20 }), RangeError);

    for (const badArgs of [
      ["analyze", recentDir, "--recent"],
      ["analyze", recentDir, "--recent", "0"],
      ["analyze", recentDir, "--recent", "-2"],
      ["analyze", recentDir, "--recent", "abc"],
      ["analyze", recentDir, "--recent=1.5"],
      ["analyze", recentDir, "--since"],
      ["analyze", recentDir, "--since", "not-a-date"],
      ["analyze", recentDir, "--until", "12345"],
      ["analyze", recentDir, "--since", "2026-11-20T00:00:00Z", "--until", "2026-11-19T00:00:00Z"],
      ["analyze", recentDir, "--unknown-flag"],
      ["compare", "--before", "--after", fNew],
      ["compare", "--before", fOld, "--after", fNew, "--unknown"],
    ]) {
      assert.throws(() => {
        execFileSync(process.execPath, [BENCHMARK_CLI, ...badArgs], {
          stdio: "pipe",
        });
      });
    }
  });

  it("supports --since, --until, and --split-usage for resumed sessions and accurate snapshot detection", async () => {
    const splitDir = path.join(tmpDir, "split-usage-sessions");
    await fs.mkdir(splitDir, { recursive: true });

    // Resumed session: old pre-plugin steps (Oct 26) + post-plugin steps (Nov 19) using agy-fast
    // Also includes a GENERIC read_file output containing the literal string "[agy-fast startup snapshot]"
    // which must NOT be miscounted as a SessionStart hook injection.
    const resumedFile = path.join(splitDir, "resumed-fast.jsonl");
    await fs.writeFile(
      resumedFile,
      [
        JSON.stringify({
          type: "PLANNER_RESPONSE",
          created_at: "2026-10-26T10:00:00Z",
          output_tokens: 900,
          tool_calls: [{ name: "run_command", args: { CommandLine: "rg old src/" } }],
        }),
        JSON.stringify({
          type: "GENERIC",
          created_at: "2026-10-26T10:00:10Z",
          content: "old output",
        }),
        JSON.stringify({
          type: "PLANNER_RESPONSE",
          created_at: "2026-11-19T05:30:00Z",
          output_tokens: 400,
          tool_calls: [
            {
              name: "call_mcp_tool",
              args: {
                ServerName: '"agy-fast_fast"',
                ToolName: '"apply_edits"',
                Arguments: "{}",
              },
            },
          ],
        }),
        JSON.stringify({
          type: "GENERIC",
          created_at: "2026-11-19T05:30:06Z",
          content: "source code reading `[agy-fast startup snapshot]` literal",
        }),
        JSON.stringify({
          type: "PLANNER_RESPONSE",
          created_at: "2026-11-19T05:30:08Z",
          output_tokens: 200,
          tool_calls: [],
        }),
      ].join("\n") + "\n",
      "utf8",
    );

    // Post-plugin session that got SessionStart snapshot but made 0 agy-fast calls (e.g. /boost subagent)
    const snapOnlyFile = path.join(splitDir, "snapshot-no-fast.jsonl");
    await fs.writeFile(
      snapOnlyFile,
      [
        JSON.stringify({
          type: "SYSTEM_MESSAGE",
          created_at: "2026-11-19T05:05:00Z",
          content: "The following system message was injected by a SessionStart hook:\n[agy-fast startup snapshot] Workspace: /repo",
        }),
        JSON.stringify({
          type: "PLANNER_RESPONSE",
          created_at: "2026-11-19T05:05:02Z",
          output_tokens: 300,
          tool_calls: [
            { name: "edit_file", args: { Path: "/repo/a.ts" } },
            { name: "edit_file", args: { Path: "/repo/a.ts" } },
          ],
        }),
        JSON.stringify({
          type: "GENERIC",
          created_at: "2026-11-19T05:05:10Z",
        }),
        JSON.stringify({
          type: "PLANNER_RESPONSE",
          created_at: "2026-11-19T05:05:14Z",
          output_tokens: 100,
          tool_calls: [],
        }),
      ].join("\n") + "\n",
      "utf8",
    );

    // Pure old session completely before --since
    const oldOnlyFile = path.join(splitDir, "old-only.jsonl");
    await fs.writeFile(
      oldOnlyFile,
      JSON.stringify({
        type: "PLANNER_RESPONSE",
        created_at: "2026-10-20T08:00:00Z",
        output_tokens: 777,
        tool_calls: [],
      }) + "\n",
      "utf8",
    );

    const splitJson = JSON.parse(
      execFileSync(
        process.execPath,
        [
          BENCHMARK_CLI,
          "analyze",
          splitDir,
          "--since",
          "2026-11-19T05:00:00Z",
          "--until",
          "2026-11-19",
          "--split-usage",
          "--json",
        ],
        { encoding: "utf8" },
      ),
    );

    // old-only excluded, Oct 26 turn in resumed-fast excluded
    assert.equal(splitJson.overall.sessions, 2);
    assert.equal(splitJson.overall.sessionsWithAgyFast, 1);
    assert.equal(splitJson.overall.sessionsWithSnapshot, 1); // only snapOnlyFile, NOT GENERIC read_file
    assert.equal(splitJson.overall.totalOutputTokens, 1000); // 400+200 + 300+100
    assert.equal(splitJson.overall.readonlySearchRunCommandCalls, 0); // Oct 26 rg excluded

    assert.equal(splitJson.withAgyFast.sessions, 1);
    assert.equal(splitJson.withAgyFast.agyFastToolCalls.apply_edits, 1);
    assert.equal(splitJson.withAgyFast.sessionsWithSnapshot, 0);
    assert.equal(splitJson.withAgyFast.totalOutputTokens, 600);

    assert.equal(splitJson.withoutAgyFast.sessions, 1);
    assert.equal(splitJson.withoutAgyFast.sessionsWithSnapshot, 1);
    assert.equal(splitJson.withoutAgyFast.redundantSameTurnEditFileCalls, 1);
    assert.equal(splitJson.withoutAgyFast.totalOutputTokens, 400);

    const splitMd = execFileSync(
      process.execPath,
      [
        BENCHMARK_CLI,
        "analyze",
        splitDir,
        "--since=2026-11-19T05:00:00Z",
        "--split-usage",
      ],
      { encoding: "utf8" },
    );
    assert.match(splitMd, /# agy-fast Usage Split Benchmark/);
    assert.match(splitMd, /\| Sessions \| 2 \| 1 \| 1 \| - \|/);

    const directSplit = await analyzePathsByUsage([splitDir], {
      sinceMs: Date.parse("2026-11-19T05:00:00Z"),
      untilMs: Date.parse("2026-11-19T23:59:59Z"),
    });
    assert.equal(directSplit.withAgyFast.sessions, 1);
    assert.equal(directSplit.withoutAgyFast.sessions, 1);

    // Async idle wait (calls=0 followed by delayed SYSTEM_MESSAGE callback) must NOT be counted as llmTimeSec or >60s gap
    const asyncWaitSteps = parseTranscriptJsonl(
      [
        JSON.stringify({
          type: "PLANNER_RESPONSE",
          created_at: "2026-11-19T08:05:00Z",
          output_tokens: 200,
          tool_calls: [],
          content: "Waiting for background task...",
        }),
        JSON.stringify({
          type: "SYSTEM_MESSAGE",
          created_at: "2026-11-19T08:09:30Z",
          content: "Background task finished",
        }),
        JSON.stringify({
          type: "PLANNER_RESPONSE",
          created_at: "2026-11-19T08:09:30Z",
          output_tokens: 300,
          tool_calls: [{ name: "read_file", args: { Path: "/repo/a.ts" } }],
        }),
        JSON.stringify({
          type: "GENERIC",
          created_at: "2026-11-19T08:09:38Z",
        }),
        JSON.stringify({
          type: "PLANNER_RESPONSE",
          created_at: "2026-11-19T08:09:39Z",
          output_tokens: 100,
          tool_calls: [],
        }),
      ].join("\n"),
    );
    const asyncMetrics = analyzeTranscriptSessions([asyncWaitSteps]);
    assert.equal(asyncMetrics.llmTimeSec, 8); // NOT 278s (270s async sleep excluded)
    assert.equal(asyncMetrics.toolExecTimeSec, 1);
    assert.equal(asyncMetrics.over60sGapRatio, 0);

    // Health & multimodal diagnostics: MCP spills, internal truncations, errors, multi-MCP, multi-run_command, and >=180k multimodal turns
    const healthSteps = parseTranscriptJsonl(
      [
        JSON.stringify({
          type: "GENERIC",
          created_at: "2026-11-19T12:00:00Z",
          media: [{ mime_type: "image/png", uri: "file:///tmp/shot1.png" }],
          content: "image loaded",
        }),
        JSON.stringify({
          type: "PLANNER_RESPONSE",
          created_at: "2026-11-19T12:00:05Z",
          input_tokens: 10_000,
          cache_read_tokens: 185_000,
          output_tokens: 400,
          tool_calls: [
            { name: "call_mcp_tool", arguments: { ServerName: "agy-fast_fast", ToolName: "read_slices", Arguments: {} } },
            { name: "call_mcp_tool", arguments: { ServerName: "agy-fast_fast", ToolName: "batch_search", Arguments: {} } },
          ],
        }),
        JSON.stringify({
          type: "GENERIC",
          created_at: "2026-11-19T12:00:08Z",
          content: "The output was large and was saved to: file:///tmp/output.txt",
        }),
        JSON.stringify({
          type: "GENERIC",
          created_at: "2026-11-19T12:00:09Z",
          content: "## Query 1\n... [truncated: showed 4000 of 9000 bytes]",
        }),
        JSON.stringify({
          type: "PLANNER_RESPONSE",
          created_at: "2026-11-19T12:00:10Z",
          input_tokens: 5_000,
          cache_read_tokens: 195_000,
          output_tokens: 300,
          tool_calls: [
            { name: "run_command", arguments: { CommandLine: "echo a" } },
            { name: "run_command", arguments: { CommandLine: "echo b" } },
            { name: "call_mcp_tool", arguments: { ServerName: "agy-fast_fast", ToolName: "apply_edits", Arguments: {} } },
          ],
        }),
        JSON.stringify({ type: "GENERIC", created_at: "2026-11-19T12:00:11Z", content: "a" }),
        JSON.stringify({ type: "GENERIC", created_at: "2026-11-19T12:00:12Z", content: "b" }),
        JSON.stringify({
          type: "GENERIC",
          created_at: "2026-11-19T12:00:13Z",
          content: "Encountered error in step execution: Partial edit applied (1/2 file(s) written; 1 file(s) failed)",
        }),
      ].join("\n"),
    );
    const hm = analyzeTranscriptSessions([healthSteps]);
    assert.equal(hm.mcpSpillCalls, 1);
    assert.equal(hm.agyTruncatedCalls, 1);
    assert.equal(hm.agyErrorCalls, 1);
    assert.equal(hm.multiMcpTurns, 1);
    assert.equal(hm.multiRunCommandTurns, 1);
    assert.equal(hm.mediaLoadedCount, 1);
    assert.equal(hm.multimodalHighCtxTurns, 2);

    // Corrupted MCP argument tracking + swarm worker coverage tracking
    const corruptedSession = parseTranscriptJsonl(
      [
        JSON.stringify({
          type: "USER_INPUT",
          created_at: "2026-11-20T21:54:59Z",
          content: "<USER_REQUEST>fix bug</USER_REQUEST>",
        }),
        JSON.stringify({
          type: "PLANNER_RESPONSE",
          created_at: "2026-11-20T21:55:00Z",
          output_tokens: 9000,
          tool_calls: [
            {
              name: "call_mcp_tool",
              args: {
                ServerName: "agy-fast_fast",
                ToolName: "apply_edits",
                Arguments: { cwd: "/repo", edits: [false, true] },
              },
            },
          ],
        }),
        JSON.stringify({
          type: "GENERIC",
          created_at: "2026-11-20T21:56:10Z",
          status: "ERROR",
          content: "Encountered error in step execution: Validation failed (0 files modified)",
        }),
        JSON.stringify({
          type: "PLANNER_RESPONSE",
          created_at: "2026-11-20T21:56:12Z",
          output_tokens: 200,
          tool_calls: [],
        }),
      ].join("\n"),
    );
    const swarmWorkerSession = parseTranscriptJsonl(
      [
        JSON.stringify({
          type: "SYSTEM_MESSAGE",
          created_at: "2026-11-21T01:03:00Z",
          content: "[Message] @builder do work",
        }),
        JSON.stringify({
          type: "PLANNER_RESPONSE",
          created_at: "2026-11-21T01:03:05Z",
          output_tokens: 300,
          tool_calls: [{ name: "read_board", args: {} }],
        }),
        JSON.stringify({
          type: "GENERIC",
          created_at: "2026-11-21T01:03:06Z",
        }),
      ].join("\n"),
    );
    const cm = analyzeTranscriptSessions([corruptedSession, swarmWorkerSession]);
    assert.equal(cm.agyCorruptedArgCalls, 1);
    // An empty edits array is the lost-payload form seen on agy's Flash worker.
    const emptyEditsSession = parseTranscriptJsonl(
      [
        JSON.stringify({
          type: "PLANNER_RESPONSE",
          created_at: "2026-11-20T22:00:01Z",
          output_tokens: 3000,
          tool_calls: [
            {
              name: "call_mcp_tool",
              args: { ServerName: "agy-fast_fast", ToolName: "apply_edits", Arguments: { edits: [] } },
            },
          ],
        }),
      ].join("\n"),
    );
    assert.equal(analyzeTranscriptSessions([emptyEditsSession]).agyCorruptedArgCalls, 1);
    assert.equal(cm.agyCorruptedArgWastedSec, 72);
    assert.equal(cm.agyCorruptedArgWastedOutTokens, 9000);
    assert.equal(cm.swarmWorkerSessions, 1);
    assert.equal(cm.swarmWorkerSessionsWithAgyFast, 0);
  });

  it("discovers IDE/ACP --local brains, handles middle-truncated cmds, direct MCP arg corruption, git tag parity, and --since coordinator identity", async () => {
    // 1. --local discovers Antigravity IDE and ACP/T3 provider brains
    const multiHome = path.join(tmpDir, "multi-surface-home");
    const ideLogs = path.join(multiHome, ".gemini", "antigravity-ide", "brain", "ide-1", ".system_generated", "logs");
    const acpLogs = path.join(
      multiHome,
      ".t3",
      "userdata",
      "providers",
      "antigravity",
      "hash123",
      "antigravity-acp",
      "brain",
      "acp-1",
      ".system_generated",
      "logs",
    );
    const customGeminiHome = path.join(tmpDir, "custom-gemini-home");
    const customGeminiLogs = path.join(customGeminiHome, "antigravity-acp", "brain", "gh-1", ".system_generated", "logs");
    await fs.mkdir(ideLogs, { recursive: true });
    await fs.mkdir(acpLogs, { recursive: true });
    await fs.mkdir(customGeminiLogs, { recursive: true });
    const simpleTurn = (tok: number) =>
      JSON.stringify({ type: "PLANNER_RESPONSE", created_at: "2026-11-20T10:00:00Z", output_tokens: tok, tool_calls: [] }) + "\n";
    await fs.writeFile(path.join(ideLogs, "transcript.jsonl"), simpleTurn(150), "utf8");
    await fs.writeFile(path.join(acpLogs, "transcript.jsonl"), simpleTurn(250), "utf8");
    await fs.writeFile(path.join(customGeminiLogs, "transcript.jsonl"), simpleTurn(100), "utf8");

    const multiEnv: NodeJS.ProcessEnv = {
      ...process.env,
      HOME: multiHome,
      USERPROFILE: multiHome,
      GEMINI_HOME: customGeminiHome,
    };
    delete multiEnv.ANTIGRAVITY_APP_DATA_DIR;
    const localOut = JSON.parse(
      execFileSync(process.execPath, [BENCHMARK_CLI, "analyze", "--local", "--json"], {
        encoding: "utf8",
        env: multiEnv,
      }),
    );
    assert.equal(localOut.sessions, 3);
    assert.equal(localOut.totalOutputTokens, 500);

    // 2. Middle-truncated JSON CommandLine, git tag/branch parity, direct MCP corrupted args,
    //    distinct call_mcp_tool chaining, and `[truncated; showing ...` detection
    const edgeSteps = parseTranscriptJsonl(
      [
        JSON.stringify({
          type: "USER_INPUT",
          created_at: "2026-11-20T09:00:00Z",
          content: "<USER_REQUEST>audit repo</USER_REQUEST>",
        }),
        JSON.stringify({
          type: "PLANNER_RESPONSE",
          created_at: "2026-11-20T10:00:00Z",
          output_tokens: 100,
          tool_calls: [
            { name: "run_command", args: { CommandLine: '"rg foo src/\n<truncated 400 bytes>\n... bar/"' } },
            { name: "run_command", args: { CommandLine: JSON.stringify("git tag --contains HEAD") } },
            { name: "run_command", args: { CommandLine: JSON.stringify("git tag --merged main") } },
            { name: "run_command", args: { CommandLine: JSON.stringify("git tag -v v0.2.5") } },
            { name: "run_command", args: { CommandLine: JSON.stringify("git branch --merged main") } },
          ],
        }),
        JSON.stringify({
          type: "PLANNER_RESPONSE",
          created_at: "2026-11-20T10:00:05Z",
          output_tokens: 100,
          tool_calls: [
            { name: "call_mcp_tool", args: { ServerName: '"agy-fast_fast"', ToolName: '"read_slices"', Arguments: '{"slices":[{"path":"a.ts","ranges":true}]}' } },
          ],
        }),
        JSON.stringify({
          type: "GENERIC",
          created_at: "2026-11-20T10:00:06Z",
          content: "## Query 1\n... [truncated; showing 30 files]",
        }),
        JSON.stringify({
          type: "PLANNER_RESPONSE",
          created_at: "2026-11-20T10:00:08Z",
          output_tokens: 100,
          tool_calls: [
            { name: "call_mcp_tool", args: { ServerName: '"agy-fast_fast"', ToolName: '"apply_edits"', Arguments: "{}" } },
          ],
        }),
        JSON.stringify({
          type: "PLANNER_RESPONSE",
          created_at: "2026-11-20T10:00:10Z",
          output_tokens: 100,
          tool_calls: [
            { name: "mcp_agy-fast_fast_apply_edits", args: { edits: "[false, true]" } },
            { name: "read_board", args: {} },
          ],
        }),
      ].join("\n"),
    );

    const edgeMetrics = analyzeTranscriptSessions([edgeSteps]);
    assert.equal(edgeMetrics.readonlySearchRunCommandCalls, 5);
    assert.equal(edgeMetrics.agyCorruptedArgCalls, 2); // read_slices ranges:true + direct stringified edits:[false, true]
    assert.equal(edgeMetrics.agyTruncatedCalls, 0);
    assert.equal(edgeMetrics.agyMaxResultsCappedCalls, 1); // `[truncated; showing 30 files]`
    assert.equal(edgeMetrics.consecutiveSingleChainsExtraTurns, 0); // read_slices -> apply_edits are different tools

    // 3. --since slicing after coordinator's initial USER_INPUT must NOT misclassify coordinator as a swarm worker,
    //    and direct filterStepsByTime also preserves worker + startup-snapshot identity
    const coordFile = path.join(tmpDir, "resumed-coord.jsonl");
    await fs.writeFile(coordFile, edgeSteps.map((s) => JSON.stringify(s)).join("\n") + "\n", "utf8");
    const slicedCoord = await analyzePaths([coordFile], { sinceMs: Date.parse("2026-11-20T09:30:00Z") });
    assert.equal(slicedCoord.sessions, 1);
    assert.equal(slicedCoord.swarmWorkerSessions, 0);

    const workerSteps = parseTranscriptJsonl(
      [
        JSON.stringify({
          type: "SYSTEM_MESSAGE",
          created_at: "2026-11-20T09:00:00Z",
          content: "[agy-fast startup snapshot] Workspace: /tmp/repo",
        }),
        JSON.stringify({
          type: "PLANNER_RESPONSE",
          created_at: "2026-11-20T09:05:00Z",
          output_tokens: 50,
          tool_calls: [{ name: "read_board", args: {} }],
        }),
        JSON.stringify({
          type: "PLANNER_RESPONSE",
          created_at: "2026-11-20T10:00:00Z",
          output_tokens: 80,
          tool_calls: [{ name: "read_file", args: { Path: "/tmp/a.ts" } }],
        }),
      ].join("\n"),
    );
    const directSlicedWorker = filterStepsByTime(workerSteps, Date.parse("2026-11-20T09:30:00Z"));
    const directWorkerMetrics = analyzeTranscriptSessions([directSlicedWorker]);
    assert.equal(directWorkerMetrics.sessions, 1);
    assert.equal(directWorkerMetrics.swarmWorkerSessions, 1);
    assert.equal(directWorkerMetrics.sessionsWithSnapshot, 1);

    // 4. quick_outline accounting (eager + lazy + corrupted) and Head-Tail folded truncation detection
    const outlineSteps = parseTranscriptJsonl(
      [
        JSON.stringify({
          type: "PLANNER_RESPONSE",
          created_at: "2026-11-20T11:00:00Z",
          output_tokens: 120,
          tool_calls: [
            { name: "mcp_agy-fast_fast_quick_outline", args: { paths: ["src/a.ts", "src/b.ts"] } },
            { name: "call_mcp_tool", args: { ServerName: '"agy-fast_fast"', ToolName: '"quick_outline"', Arguments: '{"paths":false}' } },
          ],
        }),
        JSON.stringify({
          type: "GENERIC",
          created_at: "2026-11-20T11:00:02Z",
          content: "HEAD\n... [truncated: folded 1200 middle chars; total 2000 chars] ...\nTAIL",
        }),
        JSON.stringify({
          type: "GENERIC",
          created_at: "2026-11-20T11:00:02Z",
          status: "ERROR",
          content: "Encountered error in step execution: Validation failed",
        }),
      ].join("\n"),
    );
    const outlineMetrics = analyzeTranscriptSessions([outlineSteps]);
    assert.equal(outlineMetrics.agyFastToolCalls.quick_outline, 2);
    assert.equal(outlineMetrics.agyEagerCalls, 1);
    assert.equal(outlineMetrics.agyLazyCalls, 1);
    assert.equal(outlineMetrics.agyCorruptedArgCalls, 1);
    assert.equal(outlineMetrics.agyTruncatedCalls, 1);
    assert.equal(outlineMetrics.agyErrorCalls, 1);
    assert.equal(outlineMetrics.multiSameMcpTurns, 1);
    assert.equal(outlineMetrics.multiDiffMcpTurns, 0);
    assert.equal(outlineMetrics.multiMcpTurns, 1);
    assert.match(formatMetricsMarkdown(outlineMetrics), /outline:2/);
  });

  it("pairs out-of-order parallel tool results deterministically and prevents false spills/truncs/errors", () => {
    // 1. Out-of-order parallel GENERIC steps: planner 1227 with 4 calls finishes as [1231 (INVALID MCP), 1228, 1229, 1230]
    const outOfOrderSteps = parseTranscriptJsonl(
      [
        JSON.stringify({
          step_index: 1227,
          type: "PLANNER_RESPONSE",
          created_at: "2026-11-22T03:49:42Z",
          output_tokens: 200,
          tool_calls: [
            { name: "read_file", args: { Path: "/repo/a.ts" } },
            { name: "read_file", args: { Path: "/repo/b.ts" } },
            { name: "read_file", args: { Path: "/repo/c.ts" } },
            {
              name: "call_mcp_tool",
              args: { ServerName: '"agy-fast_fast"', ToolName: '"batch_search"', Arguments: "{}" },
            },
          ],
        }),
        JSON.stringify({
          step_index: 1231,
          type: "GENERIC",
          status: "INVALID",
          error: 'unknown tool: "call_mcp_tool" — check spelling',
          created_at: "2026-11-22T03:49:51Z",
          content:
            'Created At: 2026-11-22T11:49:51+08:00\nCompleted At: 2026-11-22T11:49:52+08:00\nError invalid tool call: unknown tool: "call_mcp_tool" — check spelling',
        }),
        JSON.stringify({
          step_index: 1228,
          type: "GENERIC",
          status: "DONE",
          created_at: "2026-11-22T03:49:50Z",
          content: "Showing lines 1-50 of 50\n1: export const a = 1;",
        }),
        JSON.stringify({
          step_index: 1229,
          type: "GENERIC",
          status: "DONE",
          created_at: "2026-11-22T03:49:50Z",
          content: "Showing lines 1-50 of 50\n1: export const b = 2;",
        }),
        JSON.stringify({
          step_index: 1230,
          type: "GENERIC",
          status: "DONE",
          created_at: "2026-11-22T03:49:50Z",
          content: "Showing lines 1-50 of 50\n1: export const c = 3;",
        }),
        JSON.stringify({
          step_index: 1232,
          type: "PLANNER_RESPONSE",
          created_at: "2026-11-22T03:49:53Z",
          output_tokens: 100,
          tool_calls: [],
        }),
      ].join("\n"),
    );

    const oooMetrics = analyzeTranscriptSessions([outOfOrderSteps]);
    assert.equal(oooMetrics.agyErrorCalls, 1);
    assert.equal(oooMetrics.agyUnpairedResultCalls, 0);
    assert.equal(oooMetrics.agyLazyCalls, 1);
    assert.equal(oooMetrics.agyEagerCalls, 0);
    // Min/max generic timestamps: min=03:49:50 (+8s llm), max=03:49:51 (+1s spread), nextPlanner=03:49:53 (+2s exec)
    assert.equal(oooMetrics.llmTimeSec, 8);
    assert.equal(oooMetrics.streamWaitSec, 1);
    assert.equal(oooMetrics.toolExecTimeSec, 2);
    assert.equal(oooMetrics.activeTimeSec, 11);

    // 2. Unpaired step_index must never silently misattribute another tool's result
    const unpairedSteps = parseTranscriptJsonl(
      [
        JSON.stringify({
          step_index: 50,
          type: "PLANNER_RESPONSE",
          created_at: "2026-11-22T04:00:00Z",
          output_tokens: 100,
          tool_calls: [
            { name: "read_file", args: { Path: "/repo/a.ts" } },
            { name: "mcp_agy-fast_fast_batch_search", args: { queries: [] } },
          ],
        }),
        // Only step_index 51 (read_file) exists; step_index 52 (batch_search) is missing!
        // Even though step 51 contains a spill banner, it must NOT be attributed to callIdx 1.
        JSON.stringify({
          step_index: 51,
          type: "GENERIC",
          status: "DONE",
          created_at: "2026-11-22T04:00:01Z",
          content: "The output was large and was saved to: file:///tmp/output.txt",
        }),
      ].join("\n"),
    );
    const unpairedMetrics = analyzeTranscriptSessions([unpairedSteps]);
    assert.equal(unpairedMetrics.mcpSpillCalls, 0);
    assert.equal(unpairedMetrics.agyErrorCalls, 0);
    assert.equal(unpairedMetrics.agyUnpairedResultCalls, 1);

    // 3. Explicit tool call ID pairing overrides JSONL append order
    const idPairedSteps = parseTranscriptJsonl(
      [
        JSON.stringify({
          type: "PLANNER_RESPONSE",
          created_at: "2026-11-22T04:05:00Z",
          output_tokens: 100,
          tool_calls: [
            { id: "call-read", name: "read_file", args: { Path: "/repo/a.ts" } },
            { id: "call-fast", name: "mcp_agy-fast_fast_batch_search", args: { queries: [] } },
          ],
        }),
        JSON.stringify({
          type: "GENERIC",
          tool_call_id: "call-fast",
          status: "DONE",
          created_at: "2026-11-22T04:05:02Z",
          content:
            "Created At: 2026-11-22T12:05:02+08:00\nCompleted At: 2026-11-22T12:05:02+08:00\nThe tool's output was truncated due to being too long. You can find the full output in a file at file:///tmp/steps/2/output.txt.\n\nHere is a preview...",
        }),
        JSON.stringify({
          type: "GENERIC",
          tool_call_id: "call-read",
          status: "DONE",
          created_at: "2026-11-22T04:05:01Z",
          content: "Showing lines 1-5 of 5\n1: ok",
        }),
      ].join("\n"),
    );
    const idPairedMetrics = analyzeTranscriptSessions([idPairedSteps]);
    assert.equal(idPairedMetrics.mcpSpillCalls, 1);
    assert.equal(idPairedMetrics.agyTruncatedCalls, 0);
    assert.equal(idPairedMetrics.agyUnpairedResultCalls, 0);

    // 4. Searching benchmark-core.ts source code & run_checks test names must produce 0 false spills/truncs/errors
    const noFalsePositivesSteps = parseTranscriptJsonl(
      [
        JSON.stringify({
          step_index: 10,
          type: "PLANNER_RESPONSE",
          created_at: "2026-11-22T04:10:00Z",
          output_tokens: 150,
          tool_calls: [
            { name: "mcp_agy-fast_fast_batch_search", args: { queries: [{ type: "regex", pattern: "truncated" }] } },
            { name: "mcp_agy-fast_fast_run_checks", args: { commands: [{ name: "test", command: "npm test" }] } },
          ],
        }),
        JSON.stringify({
          step_index: 11,
          type: "GENERIC",
          status: "DONE",
          created_at: "2026-11-22T04:10:01Z",
          content: [
            "Created At: 2026-11-22T12:10:01+08:00",
            "Completed At: 2026-11-22T12:10:02+08:00",
            "## Query 1 [text] The output was large and was saved to:",
            "src/benchmark-core.ts",
            '  1298:           resText.includes("The output was large and was saved to:") ||',
            '  1299:           (/output was truncated/i.test(resText) && resText.includes("output.txt"));',
            '  1303:           resText.includes("[truncated:") ||',
            '  1304:           resText.includes("[truncated at ") ||',
            '  1305:           resText.includes("[truncated; showing ")',
            '  1311:           resText.includes("Encountered error in step execution") ||',
            '  1312:           resText.includes("Partial edit applied") ||',
            '  1313:           resText.includes("Atomic edit aborted")',
          ].join("\n"),
        }),
        JSON.stringify({
          step_index: 12,
          type: "GENERIC",
          status: "DONE",
          created_at: "2026-11-22T04:10:02Z",
          content: [
            "Created At: 2026-11-22T12:10:02+08:00",
            "Completed At: 2026-11-22T12:10:03+08:00",
            "Checks: 1/1 passed (wall: 250ms)",
            "",
            "[PASS] test (240ms): ✔ handles [truncated: showed 10 of 20 bytes] and output was truncated -> output.txt",
          ].join("\n"),
        }),
      ].join("\n"),
    );
    const cleanMetrics = analyzeTranscriptSessions([noFalsePositivesSteps]);
    assert.equal(cleanMetrics.mcpSpillCalls, 0);
    assert.equal(cleanMetrics.agyTruncatedCalls, 0);
    assert.equal(cleanMetrics.agyMaxResultsCappedCalls, 0);
    assert.equal(cleanMetrics.agyErrorCalls, 0);
    assert.equal(cleanMetrics.agyVerifyFailedCalls, 0);
    // batch_search + run_checks in one turn is a valid diff-MCP turn, NOT a same-MCP leak
    assert.equal(cleanMetrics.multiSameMcpTurns, 0);
    assert.equal(cleanMetrics.multiDiffMcpTurns, 1);
    assert.equal(cleanMetrics.multiMcpTurns, 1);
    assert.equal(cleanMetrics.agyEagerCalls, 2);
    assert.equal(cleanMetrics.agyLazyCalls, 0);

    // 5. Split budget truncation vs maxResults caps, apply_edits Verify FAIL/TIMEOUT,
    //    same-MCP vs diff-MCP parallel turns, eager vs lazy dispatch, and markdown formatting
    const splitMetricsSteps = parseTranscriptJsonl(
      [
        // Turn 1: same-MCP parallel leak (2 eager batch_search calls: 1 budget-truncated, 1 maxResults-capped)
        JSON.stringify({
          step_index: 20,
          type: "PLANNER_RESPONSE",
          created_at: "2026-11-22T05:00:00Z",
          output_tokens: 200,
          tool_calls: [
            { name: "mcp_agy-fast_fast_batch_search", args: { queries: [{ type: "text", pattern: "a" }] } },
            { name: "mcp_agy-fast_fast_batch_search", args: { queries: [{ type: "text", pattern: "b" }] } },
          ],
        }),
        JSON.stringify({
          step_index: 21,
          type: "GENERIC",
          status: "DONE",
          created_at: "2026-11-22T05:00:01Z",
          content: "## Query 1\nfile.ts\n  1: a\n... [truncated: showed 4000 of 9000 bytes]",
        }),
        JSON.stringify({
          step_index: 22,
          type: "GENERIC",
          status: "DONE",
          created_at: "2026-11-22T05:00:01Z",
          content: "## Query 1\nfile.ts\n  1: b\n... [truncated at 40 matches]",
        }),
        // Turn 2: diff-MCP turn (lazy batch_search with showing-cap + eager apply_edits with Verify FAIL)
        JSON.stringify({
          step_index: 23,
          type: "PLANNER_RESPONSE",
          created_at: "2026-11-22T05:00:05Z",
          output_tokens: 200,
          tool_calls: [
            { name: "call_mcp_tool", args: { ServerName: '"agy-fast_fast"', ToolName: '"batch_search"', Arguments: "{}" } },
            { name: "mcp_agy-fast_fast_apply_edits", args: { edits: [{ path: "a.ts", hunks: [{ target: "a", replacement: "b" }] }] } },
          ],
        }),
        JSON.stringify({
          step_index: 24,
          type: "GENERIC",
          status: "DONE",
          created_at: "2026-11-22T05:00:06Z",
          content: "## Query 1\na.ts\n... [truncated; showing 40 files]",
        }),
        JSON.stringify({
          step_index: 25,
          type: "GENERIC",
          status: "DONE",
          created_at: "2026-11-22T05:00:07Z",
          content:
            "Created At: 2026-11-22T13:00:06+08:00\nCompleted At: 2026-11-22T13:00:07+08:00\nApplied edits to 1 file(s):\n- a.ts: updated (1 match), lines +0\n\nVerify [FAIL (exit 1) in 420ms] `npm run typecheck`:\nsrc/a.ts(1,1): error TS2322",
        }),
        // Turn 3: lazy apply_edits with Verify TIMEOUT
        JSON.stringify({
          step_index: 26,
          type: "PLANNER_RESPONSE",
          created_at: "2026-11-22T05:00:10Z",
          output_tokens: 150,
          tool_calls: [
            { name: "call_mcp_tool", args: { ServerName: '"agy-fast_fast"', ToolName: '"apply_edits"', Arguments: "{}" } },
          ],
        }),
        JSON.stringify({
          step_index: 27,
          type: "GENERIC",
          status: "DONE",
          created_at: "2026-11-22T05:00:12Z",
          content:
            "Applied edits to 1 file(s):\n- a.ts: updated (1 match), lines +0\n\nVerify [TIMEOUT in 60000ms] `npm test`:\nTIMED OUT",
        }),
        // Turn 4: eager apply_edits with Verify PASS (must NOT increment agyVerifyFailedCalls or agyErrorCalls)
        JSON.stringify({
          step_index: 28,
          type: "PLANNER_RESPONSE",
          created_at: "2026-11-22T05:00:15Z",
          output_tokens: 100,
          tool_calls: [
            { name: "mcp_agy-fast_fast_apply_edits", args: { edits: [{ path: "a.ts", hunks: [{ target: "b", replacement: "c" }] }] } },
          ],
        }),
        JSON.stringify({
          step_index: 29,
          type: "GENERIC",
          status: "DONE",
          created_at: "2026-11-22T05:00:16Z",
          content:
            "Applied edits to 1 file(s):\n- a.ts: updated (1 match), lines +0\n\nVerify [PASS in 180ms] `npm run typecheck`:\nOK",
        }),
      ].join("\n"),
    );

    const sm = analyzeTranscriptSessions([splitMetricsSteps]);
    assert.equal(sm.mcpSpillCalls, 0);
    assert.equal(sm.agyTruncatedCalls, 1);
    assert.equal(sm.agyMaxResultsCappedCalls, 2); // `[truncated at 40 matches]` + `[truncated; showing 40 files]`
    assert.equal(sm.agyErrorCalls, 0);
    assert.equal(sm.agyVerifyFailedCalls, 2); // Verify FAIL + Verify TIMEOUT
    assert.equal(sm.agyUnpairedResultCalls, 0);
    assert.equal(sm.multiSameMcpTurns, 1);
    assert.equal(sm.multiDiffMcpTurns, 1);
    assert.equal(sm.multiMcpTurns, 2);
    assert.equal(sm.agyEagerCalls, 4);
    assert.equal(sm.agyLazyCalls, 2);

    const md = formatMetricsMarkdown(sm);
    assert.match(md, /eager:4, lazy:2/);
    assert.match(
      md,
      /agy-fast health \(spills \/ budget-truncs \/ max-results \/ errs \/ verify-fails\) \| 0 \/ 1 \/ 2 \/ 0 \/ 2 \|/,
    );
    assert.match(
      md,
      /Parallel batching leaks \(same-MCP \(diff-MCP\) \/ multi-run_command\) \| 1 \(1\) \/ 0 \|/,
    );

    const cmpMd = formatCompareMarkdown(cleanMetrics, sm);
    assert.match(cmpMd, /agy-fast budget truncations \| 0 \| 1 \|/);
    assert.match(cmpMd, /agy-fast maxResults caps \| 0 \| 2 \|/);
    assert.match(cmpMd, /agy-fast verify failures \| 0 \| 2 \|/);
    assert.match(cmpMd, /agy-fast dispatch \(eager \/ lazy\) \| 2 \/ 0 \| 4 \/ 2 \|/);
    assert.match(cmpMd, /Parallel leaks \(same-MCP \(diff-MCP\) \/ multi-run_command\) \| 0 \(1\) \/ 0 \| 1 \(1\) \/ 0 \|/);

    const splitUsageMd = formatUsageSplitMarkdown({
      overall: sm,
      withAgyFast: sm,
      withoutAgyFast: analyzeTranscriptSessions([]),
    });
    assert.match(
      splitUsageMd,
      /agy-fast health \(spills \/ budget-truncs \/ max-results \/ errs \/ verify-fails\) \| 0 \/ 1 \/ 2 \/ 0 \/ 2 \| 0 \/ 0 \/ 0 \/ 0 \/ 0 \| 0 \/ 1 \/ 2 \/ 0 \/ 2 \|/,
    );
    assert.match(
      splitUsageMd,
      /Parallel leaks \(same-MCP \(diff-MCP\) \/ multi-run_command\) \| 1 \(1\) \/ 0 \| 0 \(0\) \/ 0 \| 1 \(1\) \/ 0 \|/,
    );
  });

  it("tracks --cli invocations inside run_command for Swarm workers without counting them as readonly shell leaks", () => {
    const swarmCliSteps = parseTranscriptJsonl(
      [
        JSON.stringify({
          step_index: 1,
          type: "SYSTEM_MESSAGE",
          created_at: "2026-11-23T08:50:00Z",
          content: "[Message] @worker audit src/",
        }),
        JSON.stringify({
          step_index: 2,
          type: "PLANNER_RESPONSE",
          created_at: "2026-11-23T08:50:02Z",
          output_tokens: 180,
          tool_calls: [
            { name: "read_board", args: {} },
            {
              name: "run_command",
              args: {
                CommandLine:
                  "node ~/.gemini/config/plugins/agy-fast/dist/mcp-server.mjs --cli outline src/a.ts src/b.ts",
              },
            },
          ],
        }),
        JSON.stringify({
          step_index: 3,
          type: "GENERIC",
          status: "DONE",
          created_at: "2026-11-23T08:50:03Z",
          content: '{"messages":[]}',
        }),
        JSON.stringify({
          step_index: 4,
          type: "GENERIC",
          status: "DONE",
          created_at: "2026-11-23T08:50:04Z",
          content: "## Outline: src/a.ts (10 lines)\nL1-L5 [function] alpha",
        }),
        JSON.stringify({
          step_index: 5,
          type: "PLANNER_RESPONSE",
          created_at: "2026-11-23T08:50:05Z",
          output_tokens: 120,
          tool_calls: [
            {
              name: "run_command",
              args: {
                CommandLine:
                  "node ~/.gemini/config/plugins/agy-fast/dist/mcp-server.mjs --cli search --text alpha",
              },
            },
          ],
        }),
        JSON.stringify({
          step_index: 6,
          type: "GENERIC",
          status: "DONE",
          created_at: "2026-11-23T08:50:06Z",
          content: "## Query 1 [text] alpha\nsrc/a.ts\n  1: export function alpha() {}",
        }),
      ].join("\n"),
    );

    const m = analyzeTranscriptSessions([swarmCliSteps]);
    assert.equal(m.sessionsWithAgyFast, 1);
    assert.equal(m.swarmWorkerSessions, 1);
    assert.equal(m.swarmWorkerSessionsWithAgyFast, 1);
    assert.equal(m.agyCliCalls, 2);
    assert.equal(m.agyFastToolCalls.quick_outline, 1);
    assert.equal(m.agyFastToolCalls.batch_search, 1);
    assert.equal(m.readonlySearchRunCommandCalls, 0);
    assert.equal(m.runCommandCalls, 0);
    assert.match(formatMetricsMarkdown(m), /cli:2/);
    assert.match(formatMetricsMarkdown(m), /Swarm worker coverage \| 1\/1 using agy-fast/);

    // Verify --cli false-positives (rg/echo), wrapped --cli error/verify-fail detection,
    // read_slices string-shorthand non-corruption, and Windows 2>NUL / PowerShell readonly detection
    const cliEdgeSteps = parseTranscriptJsonl(
      [
        JSON.stringify({
          step_index: 1,
          type: "PLANNER_RESPONSE",
          created_at: "2026-11-23T09:00:00Z",
          output_tokens: 200,
          tool_calls: [
            {
              name: "mcp_agy-fast_fast_read_slices",
              args: { slices: ["src/a.ts:1-20"] },
            },
            {
              name: "run_command",
              args: { CommandLine: 'rg "mcp-server.mjs --cli search" src/ 2>NUL' },
            },
            {
              name: "run_command",
              args: { CommandLine: "Select-String -Path src/*.ts -Pattern alpha 2>$null" },
            },
          ],
        }),
        JSON.stringify({ step_index: 2, type: "GENERIC", status: "DONE", created_at: "2026-11-23T09:00:01Z", content: "slice ok" }),
        JSON.stringify({ step_index: 3, type: "GENERIC", status: "DONE", created_at: "2026-11-23T09:00:02Z", content: "rg match" }),
        JSON.stringify({ step_index: 4, type: "GENERIC", status: "DONE", created_at: "2026-11-23T09:00:02Z", content: "sls match" }),
        JSON.stringify({
          step_index: 5,
          type: "PLANNER_RESPONSE",
          created_at: "2026-11-23T09:00:03Z",
          output_tokens: 150,
          tool_calls: [
            {
              name: "run_command",
              args: { CommandLine: "node dist/mcp-server.mjs --cli edit --json '{bad'" },
            },
            {
              name: "run_command",
              args: { CommandLine: "node dist/mcp-server.mjs --cli edit --verify 'npm test' --json '{}'" },
            },
          ],
        }),
        JSON.stringify({
          step_index: 6,
          type: "GENERIC",
          status: "DONE",
          created_at: "2026-11-23T09:00:04Z",
          content: "Created At: 2026-11-23T09:00:03Z\nCompleted At: 2026-11-23T09:00:04Z\nCommand exited with code 1.\n\nCommand output:\nError: Invalid JSON input for 'apply_edits'",
        }),
        JSON.stringify({
          step_index: 7,
          type: "GENERIC",
          status: "DONE",
          created_at: "2026-11-23T09:00:05Z",
          content: "Command exited with code 1.\n\nCommand output:\nApplied edits to 1 file(s):\n- a.ts: updated\n\nVerify [FAIL (exit 1) in 45ms] `npm test`:\nFAIL",
        }),
      ].join("\n"),
    );

    const em = analyzeTranscriptSessions([cliEdgeSteps]);
    assert.equal(em.agyCorruptedArgCalls, 0);
    assert.equal(em.agyCliCalls, 2); // rg "mcp-server.mjs --cli search" NOT miscounted as --cli!
    assert.equal(em.readonlySearchRunCommandCalls, 2); // 2>NUL and PowerShell Select-String 2>$null recognized!
    assert.equal(em.agyErrorCalls, 1);
    assert.equal(em.agyVerifyFailedCalls, 1);
    assert.equal(em.multiSameMcpTurns, 1); // 2 --cli edit calls in same turn tracked as duplicate batching leak!
    assert.match(
      formatCompareMarkdown(m, em),
      /agy-fast dispatch \(eager \/ lazy \/ cli\) \| 0 \/ 0 \/ 2 \| 1 \/ 0 \/ 2 \|/,
    );

    // Verify Error: inside Verify [FAIL] or Checks failure body does NOT misclassify as agyErrorCalls,
    // and quoted Windows/macOS plugin paths containing spaces are still recognized as --cli calls.
    const quotedAndBodyErrorSteps = parseTranscriptJsonl(
      [
        JSON.stringify({
          step_index: 1,
          type: "PLANNER_RESPONSE",
          created_at: "2026-11-23T09:10:00Z",
          output_tokens: 120,
          tool_calls: [
            {
              name: "run_command",
              args: {
                CommandLine:
                  'node "C:\\Users\\John Doe\\.gemini\\config\\plugins\\agy-fast\\dist\\mcp-server.mjs" --cli outline src/a.ts',
              },
            },
            {
              name: "run_command",
              args: {
                CommandLine:
                  "node dist/mcp-server.mjs --cli edit --verify 'npm test' --json '{}'",
              },
            },
            {
              name: "run_command",
              args: {
                CommandLine: 'node dist/mcp-server.mjs --cli check "npm test"',
              },
            },
          ],
        }),
        JSON.stringify({
          step_index: 2,
          type: "GENERIC",
          status: "DONE",
          created_at: "2026-11-23T09:10:01Z",
          content: "## Outline: src/a.ts (10 lines)\nL1-L3 [function] foo",
        }),
        JSON.stringify({
          step_index: 3,
          type: "GENERIC",
          status: "DONE",
          created_at: "2026-11-23T09:10:02Z",
          content:
            "Command exited with code 1.\n\nCommand output:\nApplied edits to 1 file(s):\n- a.ts: updated\n\nVerify [FAIL (exit 1) in 45ms] `npm test`:\nError: expect(1).toBe(2)",
        }),
        JSON.stringify({
          step_index: 4,
          type: "GENERIC",
          status: "DONE",
          created_at: "2026-11-23T09:10:03Z",
          content:
            "Command exited with code 1.\n\nCommand output:\nChecks: 0/1 passed, 1 failed (wall: 90ms)\n\n## [FAIL] test\nError: assertion failed",
        }),
      ].join("\n"),
    );
    const qm = analyzeTranscriptSessions([quotedAndBodyErrorSteps]);
    assert.equal(qm.agyCliCalls, 3);
    assert.equal(qm.agyFastToolCalls.quick_outline, 1);
    assert.equal(qm.agyVerifyFailedCalls, 1);
    assert.equal(qm.agyErrorCalls, 0);

    // Verify [ERROR in ...] (spawn failure) is counted as verify failure consistently with FAIL/TIMEOUT
    const verifyErrSteps = parseTranscriptJsonl(
      [
        JSON.stringify({
          step_index: 1,
          type: "PLANNER_RESPONSE",
          created_at: "2026-11-23T09:15:00Z",
          output_tokens: 90,
          tool_calls: [
            { name: "mcp_agy-fast_fast_apply_edits", args: { edits: [{ path: "a.ts", hunks: [{ target: "x", replacement: "y" }] }] } },
          ],
        }),
        JSON.stringify({
          step_index: 2,
          type: "GENERIC",
          status: "DONE",
          created_at: "2026-11-23T09:15:01Z",
          content: "Applied edits to 1 file(s):\n- a.ts: updated (1 match), lines +0\n\nVerify [ERROR in 5ms] `bad-bin`:\nspawn ENOENT",
        }),
      ].join("\n"),
    );
    const vem = analyzeTranscriptSessions([verifyErrSteps]);
    assert.equal(vem.agyVerifyFailedCalls, 1);
    assert.equal(vem.agyErrorCalls, 0);
  });

  it("attributes prompt cache misses across plan mode, model switch, error retries, gaps, async wakeups, compaction, dilution, and sustained collapse", () => {
    const steps = parseTranscriptJsonl(
      [
        // Turn 0: initial cold prompt (50k) -> NOT counted as a miss transition
        JSON.stringify({
          step_index: 1,
          type: "PLANNER_RESPONSE",
          created_at: "2026-11-23T10:00:00Z",
          model: "gemini-4-neon-xhigh",
          input_tokens: 50000,
          cache_read_tokens: 0,
          output_tokens: 200,
          tool_calls: [{ name: "read_file", args: { Path: "a.ts" } }],
        }),
        JSON.stringify({ step_index: 2, type: "GENERIC", status: "DONE", created_at: "2026-11-23T10:00:05Z", content: "ok" }),

        // Turn 1: healthy hit (95%) + calls enter_plan_mode
        JSON.stringify({
          step_index: 3,
          type: "PLANNER_RESPONSE",
          created_at: "2026-11-23T10:00:10Z",
          model: "gemini-4-neon-xhigh",
          input_tokens: 3000,
          cache_read_tokens: 50000,
          output_tokens: 150,
          tool_calls: [{ name: "enter_plan_mode", args: {} }],
        }),
        JSON.stringify({ step_index: 4, type: "GENERIC", status: "DONE", created_at: "2026-11-23T10:00:12Z", content: "Plan mode is on." }),
        JSON.stringify({ step_index: 5, type: "SYSTEM_MESSAGE", created_at: "2026-11-23T10:00:12Z", content: "[plan review] Plan mode is on: this turn runs on the planning model." }),

        // Turn 2: planModeSwitch miss (streak=1), then calls run_command that takes 90s
        JSON.stringify({
          step_index: 6,
          type: "PLANNER_RESPONSE",
          created_at: "2026-11-23T10:00:15Z",
          model: "gemini-4-neon-xhigh",
          input_tokens: 55000,
          cache_read_tokens: 0,
          output_tokens: 120,
          tool_calls: [{ name: "run_command", args: { CommandLine: "npm test" } }],
        }),
        JSON.stringify({ step_index: 7, type: "GENERIC", status: "DONE", created_at: "2026-11-23T10:01:45Z", content: "tests done" }),

        // Turn 3: activeSlowGap miss (90s active tool gap, streak=2), then ERROR_MESSAGE
        JSON.stringify({
          step_index: 8,
          type: "PLANNER_RESPONSE",
          created_at: "2026-11-23T10:01:45Z",
          model: "gemini-4-neon-xhigh",
          input_tokens: 60000,
          cache_read_tokens: 0,
          output_tokens: 100,
          tool_calls: [{ name: "read_file", args: { Path: "b.ts" } }],
        }),
        JSON.stringify({ step_index: 9, type: "ERROR_MESSAGE", created_at: "2026-11-23T10:04:00Z", content: "deadline exceeded" }),

        // Turn 4: errorRetry miss (takes precedence over >=60s gap, streak=3), ends turn idle
        JSON.stringify({
          step_index: 10,
          type: "PLANNER_RESPONSE",
          created_at: "2026-11-23T10:04:05Z",
          model: "gemini-4-neon-xhigh",
          input_tokens: 61000,
          cache_read_tokens: 0,
          output_tokens: 90,
          tool_calls: [],
        }),
        // Background task wakes up 15s later -> asyncWakeupFast (partial drop to system prompt 15k/63k, streak=4)
        JSON.stringify({ step_index: 11, type: "SYSTEM_MESSAGE", created_at: "2026-11-23T10:04:20Z", content: "[Message] sender=conv/task-1 done" }),
        JSON.stringify({
          step_index: 12,
          type: "PLANNER_RESPONSE",
          created_at: "2026-11-23T10:04:20Z",
          model: "gemini-4-neon-xhigh",
          input_tokens: 48000,
          cache_read_tokens: 15000,
          output_tokens: 80,
          tool_calls: [{ name: "read_file", args: { Path: "c.ts" } }],
        }),
        JSON.stringify({ step_index: 13, type: "GENERIC", status: "DONE", created_at: "2026-11-23T10:04:28Z", content: "ok" }),

        // Turn 6: recovery hit (97%) -> closes 4-turn sustained collapse run!
        JSON.stringify({
          step_index: 14,
          type: "PLANNER_RESPONSE",
          created_at: "2026-11-23T10:04:30Z",
          model: "gemini-4-neon-xhigh",
          input_tokens: 2000,
          cache_read_tokens: 63000,
          output_tokens: 80,
          tool_calls: [{ name: "read_file", args: { Path: "d.ts" } }],
        }),
        JSON.stringify({ step_index: 15, type: "GENERIC", status: "DONE", created_at: "2026-11-23T10:04:35Z", content: "ok" }),

        // Turn 7: fastReplicaOrPrefixMiss (10s active tool loop, unexplained drop to 0)
        JSON.stringify({
          step_index: 16,
          type: "PLANNER_RESPONSE",
          created_at: "2026-11-23T10:04:40Z",
          model: "gemini-4-neon-xhigh",
          input_tokens: 67000,
          cache_read_tokens: 0,
          output_tokens: 80,
          tool_calls: [{ name: "swarm_wait", args: { since: 1 } }],
        }),
        JSON.stringify({ step_index: 17, type: "GENERIC", status: "DONE", created_at: "2026-11-23T10:07:30Z", content: "woke up" }),

        // Turn 8: idleOrWaitGap (170s blocking swarm_wait)
        JSON.stringify({
          step_index: 18,
          type: "PLANNER_RESPONSE",
          created_at: "2026-11-23T10:07:30Z",
          model: "gemini-4-neon-xhigh",
          input_tokens: 69000,
          cache_read_tokens: 0,
          output_tokens: 80,
          tool_calls: [{ name: "read_file", args: { Path: "e.ts" } }],
        }),
        JSON.stringify({ step_index: 19, type: "GENERIC", status: "DONE", created_at: "2026-11-23T10:07:35Z", content: "ok" }),

        // Turn 9: compaction reset (69k -> 15k) -> NOT counted as non-compact miss, flushes streak (was 2, so not a >=3 run)
        JSON.stringify({
          step_index: 20,
          type: "PLANNER_RESPONSE",
          created_at: "2026-11-23T10:07:40Z",
          model: "gemini-4-neon-xhigh",
          input_tokens: 15000,
          cache_read_tokens: 0,
          output_tokens: 80,
          tool_calls: [{ name: "read_file", args: { Path: "huge.ts" } }],
        }),
        JSON.stringify({ step_index: 21, type: "GENERIC", status: "DONE", created_at: "2026-11-23T10:07:45Z", content: "huge" }),

        // Turn 10: context dilution (prev 15k fully cached -> 15k cache_read out of 60k total = 25% HR, 100% retained -> NOT a miss!)
        JSON.stringify({
          step_index: 22,
          type: "PLANNER_RESPONSE",
          created_at: "2026-11-23T10:07:48Z",
          model: "gemini-4-neon-xhigh",
          input_tokens: 45000,
          cache_read_tokens: 15000,
          output_tokens: 80,
          tool_calls: [{ name: "read_file", args: { Path: "f.ts" } }],
        }),
        JSON.stringify({ step_index: 23, type: "GENERIC", status: "DONE", created_at: "2026-11-23T10:07:52Z", content: "ok" }),

        // Turn 11: explicit modelSwitch miss
        JSON.stringify({
          step_index: 24,
          type: "PLANNER_RESPONSE",
          created_at: "2026-11-23T10:07:55Z",
          model: "gemini-4-carbon-high",
          input_tokens: 62000,
          cache_read_tokens: 0,
          output_tokens: 80,
          tool_calls: [],
        }),
      ].join("\n"),
    );

    const m = analyzeTranscriptSessions([steps]);
    const a = m.cacheMissAttribution;
    assert.equal(a.total, 7);
    assert.equal(a.planModeSwitch, 1);
    assert.equal(a.activeSlowGap, 1);
    assert.equal(a.errorRetry, 1);
    assert.equal(a.asyncWakeupFast, 1);
    assert.equal(a.fastReplicaOrPrefixMiss, 1);
    assert.equal(a.idleOrWaitGap, 1);
    assert.equal(a.modelSwitch, 1);
    assert.equal(a.compactionResets, 1);
    assert.equal(a.contextDilutionTurns, 1);
    assert.equal(a.sustainedCollapseRuns, 1);
    assert.equal(a.sustainedCollapseTurns, 4);
    assert.equal(a.maxConsecutiveMisses, 4);

    const md = formatMetricsMarkdown(m);
    assert.match(
      md,
      /Prompt Cache misses \(active>=60s \/ idle>=60s \/ plan \/ err \/ async<60s \/ fast-other\) \| 7 \(1 \/ 1 \/ 1 \/ 1 \/ 1 \/ 1; model:1, compact:1, dilute:1\) \|/,
    );
    assert.match(
      md,
      /Sustained cache collapse \(>=3 consecutive misses\) \| 1 runs \(4 turns, max streak: 4\) \|/,
    );

    const clean = analyzeTranscriptSessions([[]]);
    const cmpMd = formatCompareMarkdown(m, clean);
    assert.match(cmpMd, /Prompt Cache misses \(non-compact\) \| 7 \| 0 \| -100\.0% \|/);
    assert.match(cmpMd, /Sustained cache collapse \(>=3 misses\) \| 1 runs \(4t\) \| 0 runs \(0t\) \|/);

    const splitMd = formatUsageSplitMarkdown({
      overall: m,
      withoutAgyFast: m,
      withAgyFast: clean,
    });
    // When one split bucket has 0 sessions, deltas stay "-" (matching per-kind subtables).
    assert.match(splitMd, /Prompt Cache misses \(non-compact\) \| 7 \| 7 \| 0 \| - \|/);
    assert.match(splitMd, /LLM turns \/ 10 logical ops \| 12\.00 \| 12\.00 \| 0\.00 \| - \|/);
    assert.match(splitMd, /Sustained cache collapse \(>=3 misses\) \| 1 runs \(4t\) \| 1 runs \(4t\) \| 0 runs \(0t\) \|/);

    // When both buckets have >=1 session, delta computes normally.
    const cleanWithSession = { ...clean, sessions: 1 };
    const splitWithBoth = formatUsageSplitMarkdown({
      overall: m,
      withoutAgyFast: m,
      withAgyFast: cleanWithSession,
    });
    assert.match(splitWithBoth, /Prompt Cache misses \(non-compact\) \| 7 \| 7 \| 0 \| -100\.0% \|/);
  });

  it("streams transcript JSONL line-by-line with full parity to parseTranscriptJsonl", async () => {
    const streamDir = path.join(tmpDir, "stream-parity");
    await fs.mkdir(streamDir, { recursive: true });

    const lines = [
      // UTF-8 BOM on first line + CRLF
      "\uFEFF" +
        JSON.stringify({
          step_index: 0,
          type: "USER_INPUT",
          created_at: "2026-11-23T10:00:00Z",
        }),
      "   ",
      "{malformed json line without closing brace",
      "42",
      '"just a string"',
      "null",
      "[1, 2, 3]",
      "[]",
      JSON.stringify({
        step_index: 1,
        type: "PLANNER_RESPONSE",
        created_at: "2026-11-23T10:00:02Z",
        input_tokens: 1200,
        output_tokens: 80,
        tool_calls: [{ name: "mcp_agy-fast_fast_batch_search", args: { queries: [] } }],
      }),
      ...Array.from({ length: 120 }, (_, i) =>
        JSON.stringify({
          step_index: i + 2,
          type: "GENERIC",
          created_at: `2026-11-23T10:00:${String(3 + (i % 50)).padStart(2, "0")}Z`,
          content: `step payload ${i} with unicode 中文`,
        }),
      ),
      // Trailing line WITHOUT trailing newline
      JSON.stringify({
        step_index: 999,
        type: "PLANNER_RESPONSE",
        created_at: "2026-11-23T10:02:00Z",
        output_tokens: 50,
      }),
    ];
    // Mix CRLF and LF endings without trailing newline
    const rawContent = lines
      .map((line, i) => (i === lines.length - 1 ? line : `${line}${i % 2 === 0 ? "\r\n" : "\n"}`))
      .join("");
    const filePath = path.join(streamDir, "transcript.jsonl");
    await fs.writeFile(filePath, rawContent, "utf8");

    const fromString = parseTranscriptJsonl(rawContent);
    const fromStream = await parseTranscriptJsonlFile(filePath);
    assert.deepEqual(fromStream, fromString);
    assert.equal(fromStream.length, 123);
    assert.equal(fromStream[fromStream.length - 1]?.step_index, 999);

    // Rejects cleanly on unreadable targets (missing path and directory)
    await assert.rejects(
      () => parseTranscriptJsonlFile(path.join(streamDir, "does-not-exist.jsonl")),
    );
    await assert.rejects(() => parseTranscriptJsonlFile(streamDir));
  });

  it("loads sessions with bounded concurrency and reports unreadable/corrupted skipped files", async () => {
    const batchDir = path.join(tmpDir, "bounded-skip-suite");
    await fs.mkdir(batchDir, { recursive: true });

    const makeSessionJsonl = (id: number): string =>
      [
        JSON.stringify({
          step_index: 0,
          type: "USER_INPUT",
          created_at: `2026-11-23T11:${String(id).padStart(2, "0")}:00Z`,
        }),
        JSON.stringify({
          step_index: 1,
          type: "PLANNER_RESPONSE",
          created_at: `2026-11-23T11:${String(id).padStart(2, "0")}:02Z`,
          input_tokens: 1000,
          output_tokens: 60,
        }),
      ].join("\n") + "\n";

    // Create 18 valid sessions + 2 corrupted JSONL files + 1 empty JSONL file
    for (let i = 0; i < 18; i++) {
      const sub = path.join(batchDir, `s-${String(i).padStart(2, "0")}`);
      await fs.mkdir(sub, { recursive: true });
      await fs.writeFile(path.join(sub, "transcript.jsonl"), makeSessionJsonl(i), "utf8");
    }
    const corruptA = path.join(batchDir, "corrupt-a", "transcript.jsonl");
    const corruptB = path.join(batchDir, "corrupt-b", "transcript.jsonl");
    const emptyFile = path.join(batchDir, "empty-c", "transcript.jsonl");
    await fs.mkdir(path.dirname(corruptA), { recursive: true });
    await fs.mkdir(path.dirname(corruptB), { recursive: true });
    await fs.mkdir(path.dirname(emptyFile), { recursive: true });
    await fs.writeFile(corruptA, "{truncated json\nnot-json\n", "utf8");
    await fs.writeFile(corruptB, "<<<corrupted>>>", "utf8");
    await fs.writeFile(emptyFile, "   \n\n", "utf8");

    const skipped: SkippedTranscriptFile[] = [];
    const callbackSkipped: SkippedTranscriptFile[] = [];
    const metrics = await analyzePaths([batchDir], {
      concurrency: 4,
      skippedFiles: skipped,
      onSkippedFile: (item) => callbackSkipped.push(item),
    });

    assert.equal(metrics.sessions, 18);
    assert.equal(skipped.length, 2);
    assert.deepEqual(callbackSkipped, skipped);
    assert.ok(skipped.some((s) => s.path === corruptA && /corrupted JSONL/.test(s.reason)));
    assert.ok(skipped.some((s) => s.path === corruptB && /corrupted JSONL/.test(s.reason)));
    assert.ok(!skipped.some((s) => s.path === emptyFile));

    // Direct I/O errors (missing path + directory) are captured in skippedFiles cross-platform
    const validFile = path.join(batchDir, "s-00", "transcript.jsonl");
    const missingFile = path.join(batchDir, "missing-session.jsonl");
    const ioSkipped: SkippedTranscriptFile[] = [];
    const loaded = await loadSessionsFromFiles([validFile, missingFile, batchDir], {
      concurrency: 2,
      skippedFiles: ioSkipped,
    });
    assert.equal(loaded.length, 1);
    assert.equal(ioSkipped.length, 2);
    assert.equal(ioSkipped[0]?.path, missingFile);
    assert.equal(ioSkipped[1]?.path, batchDir);

    // Bounded recent waves stop cleanly after collecting N valid sessions even with corrupted files
    const recentSkipped: SkippedTranscriptFile[] = [];
    const recentSessions = await loadSessionsFromFiles(
      [
        corruptA,
        path.join(batchDir, "s-01", "transcript.jsonl"),
        path.join(batchDir, "s-02", "transcript.jsonl"),
        path.join(batchDir, "s-03", "transcript.jsonl"),
        path.join(batchDir, "s-04", "transcript.jsonl"),
      ],
      { recent: 3, concurrency: 2, skippedFiles: recentSkipped },
    );
    assert.equal(recentSessions.length, 3);
    assert.equal(recentSkipped.length, 1);
    assert.equal(recentSkipped[0]?.path, corruptA);

    // CLI emits skipped-file warnings to stderr without breaking --json stdout schema
    const cliRes = spawnSync(process.execPath, [BENCHMARK_CLI, "analyze", batchDir, "--json"], {
      encoding: "utf8",
    });
    assert.equal(cliRes.status, 0, cliRes.stderr);
    const parsedJson = JSON.parse(cliRes.stdout) as { sessions: number };
    assert.equal(parsedJson.sessions, 18);
    assert.match(cliRes.stderr, /Warning: skipped 2 unreadable\/corrupted transcript file\(s\)/);
    assert.ok(cliRes.stderr.includes("corrupt-a"));
    assert.ok(cliRes.stderr.includes("corrupt-b"));
  });

  it("tracks run_checks full-mode and single-command hygiene across MCP and --cli (Issue #59)", () => {
    const steps = parseTranscriptJsonl(
      [
        JSON.stringify({
          type: "USER_INPUT",
          created_at: "2026-11-26T01:00:00Z",
          content: "<USER_REQUEST>run checks</USER_REQUEST>",
        }),
        JSON.stringify({
          type: "PLANNER_RESPONSE",
          created_at: "2026-11-26T01:00:01Z",
          output_tokens: 200,
          tool_calls: [
            // 1. Eager MCP: full + 1 command (stringified host args)
            {
              name: "mcp_agy-fast_fast_run_checks",
              args: {
                commands: '[{"command":"npm test"}]',
                outputMode: '"full"',
              },
            },
            // 2. Lazy call_mcp_tool: default compact + 2 commands (double-encoded)
            {
              name: "call_mcp_tool",
              args: {
                ServerName: '"agy-fast_fast"',
                ToolName: '"run_checks"',
                Arguments: JSON.stringify({
                  commands: JSON.stringify([{ command: "npm run typecheck" }, { command: "npm test" }]),
                }),
              },
            },
            // 3. Eager MCP: corrupted commands + outputMode full (full counted, single-cmd NOT counted)
            {
              name: "mcp_agy-fast_fast_run_checks",
              args: {
                commands: [false],
                outputMode: "full",
              },
            },
            // 4. --cli via node mcp-server.mjs: --full + 1 cmd + 2>&1 redirect (must not count redirect as 2nd cmd)
            {
              name: "run_command",
              args: {
                CommandLine: 'node dist/mcp-server.mjs --cli check --full "npm test" 2>&1',
              },
            },
            // 5. --cli via portable agy-fast-mcp bin: --output-mode=compact overrides --json outputMode:full, 2 cmds
            {
              name: "run_command",
              args: {
                CommandLine:
                  'agy-fast-mcp --cli check --output-mode=compact --json \'{"commands":["npm run typecheck","npm test"],"outputMode":"full"}\'',
              },
            },
            // 6. --cli via agy-fast mcp bin: --json shorthand array (1 cmd) + --output-mode full
            {
              name: "run_command",
              args: {
                CommandLine:
                  'agy-fast mcp --cli check --output-mode full --json \'["npm test"]\'',
              },
            },
            // 7. --cli via node scripts/install.mjs mcp: --stdin (unknown cmd count -> not single-cmd)
            {
              name: "run_command",
              args: {
                CommandLine: "node scripts/install.mjs mcp --cli check --stdin <<'EOF'\n{}\nEOF",
              },
            },
            // 8. --cli check --full --compact (last flag wins -> compact) + 2 cmds via npx
            {
              name: "run_command",
              args: {
                CommandLine: 'npx --yes agy-fast-mcp --cli check --full --compact "npm run lint" "npm test"',
              },
            },
            // 9. env -u VAR + corrupted --json commands array must not count as single-cmd
            {
              name: "run_command",
              args: {
                CommandLine:
                  'env -u AGY_FAST_TOOLS node dist/mcp-server.mjs --cli check --json \'{"commands":[false]}\'',
              },
            },
            // Non-cli commands must NOT match as --cli
            {
              name: "run_command",
              args: { CommandLine: 'echo "agy-fast-mcp --cli check --full npm test"' },
            },
            {
              name: "run_command",
              args: { CommandLine: "agy-fast doctor" },
            },
          ],
        }),
      ].join("\n"),
    );

    const m = analyzeTranscriptSessions([steps]);
    assert.equal(m.agyFastToolCalls.run_checks, 9);
    assert.equal(m.agyEagerCalls, 2);
    assert.equal(m.agyLazyCalls, 1);
    assert.equal(m.agyCliCalls, 6);
    assert.equal(m.runCommandCalls, 2);
    assert.equal(m.agyCorruptedArgCalls, 1);
    // Full-mode calls: #1 (eager npm test -> check), #3 (eager corrupted w/ full -> unknown),
    // #4 (--full npm test -> check), #6 (--output-mode full npm test -> check) = 4 total (3 check, 0 info)
    assert.equal(m.runChecksFullModeCalls, 4);
    assert.equal(m.runChecksFullModeBuildTestCalls, 3);
    assert.equal(m.runChecksFullModeReadonlyCalls, 0);
    // Single-cmd calls: #1 (1), #4 (1 after 2>&1 strip), #6 (1 via json) = 3 (#9 corrupted [false] excluded)
    assert.equal(m.runChecksSingleCommandCalls, 3);
    // Logical ops for 9 run_checks: 1 + 2 + 1(corrupted) + 1 + 2 + 1 + 1(stdin) + 2 + 1(corrupted cli) = 12; plus 2 raw run_command = 14
    assert.equal(m.agyFastLogicalOps, 12);
    assert.equal(m.totalLogicalOps, 14);

    const md = formatMetricsMarkdown(m);
    assert.match(md, /run_checks hygiene \(full-mode \/ single-cmd\) \| 4\/9 \(44\.4%; check:3, info:0\) \/ 3\/9 \(33\.3%\) \|/);
    const cmpMd = formatCompareMarkdown(analyzeTranscriptSessions([]), m);
    assert.match(cmpMd, /run_checks hygiene \(full-mode \/ single-cmd\) \| - \| 4\/9 \(44\.4%; check:3, info:0\) \/ 3\/9 \(33\.3%\) \| - \|/);
    const splitMd = formatUsageSplitMarkdown({
      overall: m,
      withAgyFast: m,
      withoutAgyFast: analyzeTranscriptSessions([]),
    });
    assert.match(splitMd, /run_checks hygiene \(full-mode \/ single-cmd\) \| 4\/9 \(44\.4%; check:3, info:0\) \/ 3\/9 \(33\.3%\) \| - \| 4\/9 \(44\.4%; check:3, info:0\) \/ 3\/9 \(33\.3%\) \| - \|/);

    // Verify readonly diagnostic full-mode calls classify separately from build/test full-mode calls
    const mixedSteps = parseTranscriptJsonl(
      [
        JSON.stringify({
          type: "USER_INPUT",
          created_at: "2026-12-01T01:00:00Z",
          content: "<USER_REQUEST>inspect env</USER_REQUEST>",
        }),
        JSON.stringify({
          type: "PLANNER_RESPONSE",
          created_at: "2026-12-01T01:00:01Z",
          output_tokens: 150,
          tool_calls: [
            {
              name: "mcp_agy-fast_fast_run_checks",
              args: {
                outputMode: "full",
                commands: [{ command: "ls -la" }, { command: "git status --short" }],
              },
            },
            {
              name: "mcp_agy-fast_fast_run_checks",
              args: {
                outputMode: "full",
                commands: [{ command: "pnpm run build && pnpm run typecheck" }, { command: "git status" }],
              },
            },
            {
              name: "run_command",
              args: {
                CommandLine: 'node dist/mcp-server.mjs --cli check --full "sw_vers" "uname -a"',
              },
            },
          ],
        }),
      ].join("\n"),
    );
    const mixed = analyzeTranscriptSessions([mixedSteps]);
    assert.equal(mixed.runChecksFullModeCalls, 3);
    assert.equal(mixed.runChecksFullModeBuildTestCalls, 1);
    assert.equal(mixed.runChecksFullModeReadonlyCalls, 2);
    assert.match(
      formatMetricsMarkdown(mixed),
      /run_checks hygiene \(full-mode \/ single-cmd\) \| 3\/3 \(100\.0%; check:1, info:2\) \/ 0\/3 \(0\.0%\) \|/,
    );
  });

  it("splits multimodal media and >=180k turns between USER_INPUT and tool-loaded GENERIC media (Issue #59)", () => {
    // Session A: user pasted 2 screenshots, 0 agent tool images (Rule 3 fully obeyed)
    const userOnlySession = parseTranscriptJsonl(
      [
        JSON.stringify({
          type: "USER_INPUT",
          created_at: "2026-11-26T02:00:00Z",
          content: "<USER_REQUEST>check these screenshots</USER_REQUEST>",
          media: [
            { mime_type: "image/png", uri: "file:///tmp/u1.png" },
            { mime_type: "image/png", uri: "file:///tmp/u2.png" },
          ],
        }),
        JSON.stringify({
          type: "PLANNER_RESPONSE",
          created_at: "2026-11-26T02:00:05Z",
          input_tokens: 10_000,
          cache_read_tokens: 185_000,
          output_tokens: 150,
          tool_calls: [],
        }),
        JSON.stringify({
          type: "PLANNER_RESPONSE",
          created_at: "2026-11-26T02:00:10Z",
          input_tokens: 8_000,
          cache_read_tokens: 192_000,
          output_tokens: 120,
          tool_calls: [],
        }),
      ].join("\n"),
    );

    // Session B: starts with USER_INPUT screenshot -> 1 user-only high-ctx turn -> then agent loads image in GENERIC -> 1 tool high-ctx turn
    const mixedMediaSession = parseTranscriptJsonl(
      [
        JSON.stringify({
          type: "USER_INPUT",
          created_at: "2026-11-26T02:10:00Z",
          media: [{ mime_type: "image/png", uri: "file:///tmp/u3.png" }],
        }),
        JSON.stringify({
          type: "PLANNER_RESPONSE",
          created_at: "2026-11-26T02:10:02Z",
          input_tokens: 5_000,
          cache_read_tokens: 180_000,
          output_tokens: 100,
          tool_calls: [{ name: "read_file", args: { Path: "/tmp/debug.png" } }],
        }),
        JSON.stringify({
          type: "GENERIC",
          created_at: "2026-11-26T02:10:03Z",
          media: [{ mime_type: "image/png", uri: "file:///tmp/debug.png" }],
          content: "image bytes",
        }),
        JSON.stringify({
          type: "PLANNER_RESPONSE",
          created_at: "2026-11-26T02:10:08Z",
          input_tokens: 5_000,
          cache_read_tokens: 190_000,
          output_tokens: 100,
          tool_calls: [],
        }),
      ].join("\n"),
    );

    // Session C: planner-less session with USER_INPUT media must not inflate media counters
    const plannerlessMedia = parseTranscriptJsonl(
      JSON.stringify({
        type: "USER_INPUT",
        created_at: "2026-11-26T02:20:00Z",
        media: [{ mime_type: "image/png", uri: "file:///tmp/orphan.png" }],
      }),
    );

    const m = analyzeTranscriptSessions([userOnlySession, mixedMediaSession, plannerlessMedia]);
    assert.equal(m.sessions, 2);
    assert.equal(m.mainSessions, 2); // Session B media-only USER_INPUT still counts as main
    assert.equal(m.mediaLoadedCount, 4);
    assert.equal(m.userMediaCount, 3);
    assert.equal(m.toolMediaCount, 1);
    assert.equal(m.multimodalHighCtxTurns, 4);
    assert.equal(m.multimodalHighCtxUserOnlyTurns, 3);
    assert.equal(m.multimodalHighCtxToolTurns, 1);
    assert.equal(m.userMediaCount + m.toolMediaCount, m.mediaLoadedCount);
    assert.equal(m.multimodalHighCtxUserOnlyTurns + m.multimodalHighCtxToolTurns, m.multimodalHighCtxTurns);

    const md = formatMetricsMarkdown(m);
    assert.match(
      md,
      /Multimodal >=180k turns \(media loaded\) \| 4 \(tool:1, user-only:3; 4 media: user:3, tool:1\) \|/,
    );
    const cmpMd = formatCompareMarkdown(analyzeTranscriptSessions([userOnlySession]), m);
    assert.match(cmpMd, /Multimodal >=180k turns \| 2 \(tool:0, user:2; u2\/t0\) \| 4 \(tool:1, user:3; u3\/t1\) \| \+100\.0% \|/);
  });

  it("computes logical-op packing, classifies main/subagent/swarm sessions, and stratifies --split-usage (Issue #59)", async () => {
    const stratifyDir = path.join(tmpDir, "issue59-stratify");
    await fs.mkdir(stratifyDir, { recursive: true });

    // 1. Main session WITH agy-fast: packs multiple ops per call
    const mainWithFast = [
      JSON.stringify({
        type: "USER_INPUT",
        created_at: "2026-11-26T03:00:00Z",
        content: "<USER_REQUEST>refactor module</USER_REQUEST>",
      }),
      JSON.stringify({
        type: "PLANNER_RESPONSE",
        created_at: "2026-11-26T03:00:02Z",
        input_tokens: 20_000,
        cache_read_tokens: 180_000,
        output_tokens: 300,
        tool_calls: [
          // batch_search: 3 queries -> 3 ops
          {
            name: "mcp_agy-fast_fast_batch_search",
            args: {
              queries: JSON.stringify([
                { type: "text", pattern: "alpha" },
                { type: "regex", pattern: "beta" },
                { type: "git", pattern: "status --short" },
              ]),
            },
          },
          // quick_outline: 2 paths -> 2 ops
          {
            name: "mcp_agy-fast_fast_quick_outline",
            args: { paths: ["src/a.ts", "src/b.ts"] },
          },
        ],
      }),
      JSON.stringify({ type: "GENERIC", created_at: "2026-11-26T03:00:05Z", content: "ok" }),
      JSON.stringify({ type: "GENERIC", created_at: "2026-11-26T03:00:06Z", content: "ok" }),
      JSON.stringify({
        type: "PLANNER_RESPONSE",
        created_at: "2026-11-26T03:00:08Z",
        input_tokens: 10_000,
        cache_read_tokens: 200_000,
        output_tokens: 400,
        tool_calls: [
          // read_slices: 1 outline + 2 slice ranges + 2 lineRanges (Windows path) -> 5 ops
          {
            name: "mcp_agy-fast_fast_read_slices",
            args: {
              outlines: "src/c.ts",
              slices: [{ path: "src/a.ts", ranges: [[1, 20], [50, 70]] }],
              lineRanges: ["C:\\repo\\src\\b.ts:L10-L30,L40-L60"],
            },
          },
          // apply_edits: 3 hunks + 1 create + 1 verify -> 5 ops
          {
            name: "mcp_agy-fast_fast_apply_edits",
            args: {
              edits: [
                {
                  path: "src/a.ts",
                  hunks: [
                    { target: "a", replacement: "b" },
                    { target: "c", replacement: "d" },
                    { target: "e", replacement: "f" },
                  ],
                },
                { path: "src/new.ts", create: "export const x = 1;\n" },
              ],
              verify: '"npm run typecheck"',
            },
          },
          // apply_edits dryRun: true -> verify does NOT add +1 -> 1 op
          {
            name: "mcp_agy-fast_fast_apply_edits",
            args: {
              edits: [{ path: "src/b.ts", hunks: [{ target: "x", replacement: "y" }] }],
              dryRun: true,
              verify: "npm test",
            },
          },
        ],
      }),
      JSON.stringify({ type: "GENERIC", created_at: "2026-11-26T03:00:12Z", content: "ok" }),
      JSON.stringify({ type: "GENERIC", created_at: "2026-11-26T03:00:13Z", content: "ok" }),
      JSON.stringify({ type: "GENERIC", created_at: "2026-11-26T03:00:14Z", content: "ok" }),
      JSON.stringify({
        type: "PLANNER_RESPONSE",
        created_at: "2026-11-26T03:00:16Z",
        input_tokens: 5_000,
        cache_read_tokens: 210_000,
        output_tokens: 200,
        tool_calls: [],
      }),
    ];

    // 2. Main session WITHOUT agy-fast: 4 turns for 4 single built-in ops
    const mainWithoutFast = [
      JSON.stringify({
        type: "USER_INPUT",
        created_at: "2026-11-26T03:10:00Z",
        content: "<USER_REQUEST>inspect code</USER_REQUEST>",
      }),
      ...Array.from({ length: 4 }, (_, idx) => [
        JSON.stringify({
          type: "PLANNER_RESPONSE",
          created_at: `2026-11-26T03:10:${String(idx * 4 + 2).padStart(2, "0")}Z`,
          input_tokens: 15_000,
          cache_read_tokens: 185_000,
          output_tokens: 100,
          tool_calls: [{ name: "read_file", args: { Path: `/repo/f${idx}.ts` } }],
        }),
        JSON.stringify({
          type: "GENERIC",
          created_at: `2026-11-26T03:10:${String(idx * 4 + 4).padStart(2, "0")}Z`,
          content: "ok",
        }),
      ]).flat(),
    ];

    // 3. Research subagent WITHOUT agy-fast (short, low context, no USER_INPUT, SYSTEM_MESSAGE sender=parent + send_message)
    const researchSubagent = [
      JSON.stringify({
        type: "SYSTEM_MESSAGE",
        created_at: "2026-11-26T03:20:00Z",
        content:
          "[Message] timestamp=2026-11-26T03:20:00Z sender=parent-conv-uuid priority=MESSAGE_PRIORITY_HIGH content=Inspect src/",
      }),
      JSON.stringify({
        type: "PLANNER_RESPONSE",
        created_at: "2026-11-26T03:20:02Z",
        input_tokens: 5_000,
        cache_read_tokens: 15_000,
        output_tokens: 500,
        tool_calls: [
          { name: "read_file", args: { Path: "/repo/a.ts" } },
          { name: "send_message", args: { Recipient: "parent-conv-uuid", Message: "done" } },
        ],
      }),
      JSON.stringify({ type: "GENERIC", created_at: "2026-11-26T03:20:03Z", content: "ok" }),
      JSON.stringify({ type: "GENERIC", created_at: "2026-11-26T03:20:04Z", content: "sent" }),
    ];

    // 4. Swarm worker WITH --cli (no USER_INPUT, uses read_board + --cli search/outline/slice/edit)
    const swarmWorker = [
      JSON.stringify({
        type: "SYSTEM_MESSAGE",
        created_at: "2026-11-26T03:30:00Z",
        content: "[Message] timestamp=2026-11-26T03:30:00Z sender=coord-uuid content=@worker go",
      }),
      JSON.stringify({
        type: "PLANNER_RESPONSE",
        created_at: "2026-11-26T03:30:02Z",
        input_tokens: 8_000,
        cache_read_tokens: 20_000,
        output_tokens: 200,
        tool_calls: [
          { name: "read_board", args: {} },
          // --cli search: 2 queries -> 2 ops
          {
            name: "run_command",
            args: {
              CommandLine:
                'env FOO=1 node dist/mcp-server.mjs --cli search --path src --text foo --git "status --short"',
            },
          },
          // --cli slice: 1 outline + 2 lineRanges -> 3 ops
          {
            name: "run_command",
            args: {
              CommandLine: "agy-fast-mcp --cli slice --outline src/a.ts src/b.ts:1-20,30-50",
            },
          },
          // --cli edit: --stdin + --verify -> 2 ops
          {
            name: "run_command",
            args: {
              CommandLine:
                'agy-fast mcp --cli edit --best-effort --verify "npm run typecheck" --stdin',
            },
          },
        ],
      }),
      JSON.stringify({ type: "GENERIC", created_at: "2026-11-26T03:30:04Z", content: "{}" }),
      JSON.stringify({ type: "GENERIC", created_at: "2026-11-26T03:30:05Z", content: "ok" }),
      JSON.stringify({ type: "GENERIC", created_at: "2026-11-26T03:30:06Z", content: "ok" }),
      JSON.stringify({ type: "GENERIC", created_at: "2026-11-26T03:30:07Z", content: "ok" }),
    ];

    await fs.writeFile(path.join(stratifyDir, "main-with.jsonl"), mainWithFast.join("\n") + "\n", "utf8");
    await fs.writeFile(path.join(stratifyDir, "main-without.jsonl"), mainWithoutFast.join("\n") + "\n", "utf8");
    await fs.writeFile(path.join(stratifyDir, "subagent.jsonl"), researchSubagent.join("\n") + "\n", "utf8");
    await fs.writeFile(path.join(stratifyDir, "swarm.jsonl"), swarmWorker.join("\n") + "\n", "utf8");

    const split = await analyzePathsByUsage([stratifyDir]);
    assert.equal(split.overall.sessions, 4);
    assert.equal(split.overall.mainSessions, 2);
    assert.equal(split.overall.subagentSessions, 1);
    assert.equal(split.overall.swarmWorkerSessions, 1);

    // Main WITH agy-fast: 5 agy-fast calls packing 3 + 2 + 5 + 5 + 1 = 16 ops (3.20x avg) in 3 turns -> 1.88 turns/10 ops
    assert.ok(split.bySessionKind);
    assert.equal(split.bySessionKind.main.overall.sessions, 2);
    assert.equal(split.bySessionKind.main.withAgyFast.sessions, 1);
    assert.equal(split.bySessionKind.main.withoutAgyFast.sessions, 1);
    assert.equal(split.bySessionKind.main.withAgyFast.agyFastLogicalOps, 16);
    assert.equal(split.bySessionKind.main.withAgyFast.totalLogicalOps, 16);
    assert.equal(split.bySessionKind.main.withAgyFast.avgAgyFastPacking, 3.2);
    assert.equal(split.bySessionKind.main.withAgyFast.turnsPer10LogicalOps, 1.88);
    // Main WITHOUT agy-fast: 4 built-in calls (4 ops) in 4 turns -> 10.00 turns/10 ops
    assert.equal(split.bySessionKind.main.withoutAgyFast.totalLogicalOps, 4);
    assert.equal(split.bySessionKind.main.withoutAgyFast.turnsPer10LogicalOps, 10);

    // Subagent bucket: 1 session without agy-fast
    assert.equal(split.bySessionKind.subagent.overall.sessions, 1);
    assert.equal(split.bySessionKind.subagent.withoutAgyFast.sessions, 1);
    assert.equal(split.bySessionKind.subagent.withAgyFast.sessions, 0);

    // Swarm bucket: 1 session with 3 --cli calls (2 + 3 + 2 = 7 ops) + 1 read_board = 8 total ops
    assert.equal(split.bySessionKind.swarm.overall.sessions, 1);
    assert.equal(split.bySessionKind.swarm.withAgyFast.agyCliCalls, 3);
    assert.equal(split.bySessionKind.swarm.withAgyFast.agyFastLogicalOps, 7);
    assert.equal(split.bySessionKind.swarm.withAgyFast.totalLogicalOps, 8);

    // Verify markdown renders session types, logical ops, turns/10 ops, and per-kind stratified tables
    const md = formatUsageSplitMarkdown(split);
    assert.match(md, /\| Session types \(main \/ subagent \/ swarm\) \| 2 \/ 1 \/ 1 \| 1 \/ 1 \/ 0 \| 1 \/ 0 \/ 1 \| - \|/);
    assert.match(md, /\| Logical ops \(agy-fast avg packing\) \| 30 \(agy-fast: 23, 2\.88x avg\) \| 6 \| 24 \(agy-fast: 23, 2\.88x avg\) \| - \|/);
    assert.match(md, /## Main Sessions Only \(Apples-to-Apples\)/);
    assert.match(md, /\| LLM turns \/ 10 logical ops \| 3\.50 \| 10\.00 \| 1\.88 \| -81\.2% \|/);
    assert.match(md, /## Subagent Sessions Only/);
    assert.match(md, /## Swarm Worker Sessions Only/);
    // Single-sided subagent/swarm buckets must render "-" instead of misleading -100.0%/n/a deltas
    const subagentSection = md.slice(md.indexOf("## Subagent Sessions Only"), md.indexOf("## Swarm Worker Sessions Only"));
    assert.match(subagentSection, /\| Sessions \| 1 \| 1 \| 0 \| - \|/);
    assert.match(subagentSection, /\| LLM turns \/ 10 logical ops \| 5\.00 \| 5\.00 \| 0\.00 \| - \|/);
    const swarmSection = md.slice(md.indexOf("## Swarm Worker Sessions Only"));
    assert.match(swarmSection, /\| Sessions \| 1 \| 0 \| 1 \| - \|/);
    assert.match(swarmSection, /\| Logical ops \(agy-fast avg packing\) \| 8 \(agy-fast: 7, 2\.33x avg\) \| 0 \| 8 \(agy-fast: 7, 2\.33x avg\) \| - \|/);
    assert.match(swarmSection, /\| LLM turns \/ 10 logical ops \| 1\.25 \| 0\.00 \| 1\.25 \| - \|/);

    // Verify CLI --split-usage --json emits bySessionKind end-to-end
    const splitCliJson = JSON.parse(
      execFileSync(process.execPath, [BENCHMARK_CLI, "analyze", stratifyDir, "--split-usage", "--json"], {
        encoding: "utf8",
      }),
    );
    assert.equal(splitCliJson.overall.totalLogicalOps, 30);
    assert.equal(splitCliJson.bySessionKind.main.withAgyFast.avgAgyFastPacking, 3.2);
    assert.equal(splitCliJson.bySessionKind.subagent.withoutAgyFast.sessions, 1);
    assert.equal(splitCliJson.bySessionKind.swarm.withAgyFast.agyCliCalls, 3);

    // Verify --since slicing preserves main vs subagent classification
    const slicedSubagent = filterStepsByTime(
      parseTranscriptJsonl(researchSubagent.join("\n")),
      Date.parse("2026-11-26T03:20:01Z"),
    );
    assert.equal(classifySessionKind(slicedSubagent), "subagent");

    // Verify linear-time --cli tokenizer never backtracks on huge pathological command strings
    const pathologicalCmd = `FOO=1 ${"a ".repeat(20_000)}--cli check "${"x".repeat(10_000)}"`;
    const t0 = Date.now();
    const pathoMetrics = analyzeTranscriptSessions([
      [
        {
          type: "PLANNER_RESPONSE",
          created_at: "2026-11-26T03:35:00Z",
          output_tokens: 10,
          tool_calls: [{ name: "run_command", args: { CommandLine: pathologicalCmd } }],
        },
      ],
    ]);
    assert.ok(Date.now() - t0 < 500, "CLI tokenizer should stay linear on large inputs");
    assert.equal(pathoMetrics.agyCliCalls, 0);
    assert.equal(pathoMetrics.runCommandCalls, 1);

    // Background task notification (sender=.../task-1) without USER_INPUT must NOT misclassify as subagent
    const bgTaskOnly = parseTranscriptJsonl(
      [
        JSON.stringify({
          type: "SYSTEM_MESSAGE",
          created_at: "2026-11-26T03:40:00Z",
          content: "[Message] timestamp=2026-11-26T03:40:00Z sender=conv-1/task-1 content=done",
        }),
        JSON.stringify({
          type: "PLANNER_RESPONSE",
          created_at: "2026-11-26T03:40:02Z",
          output_tokens: 50,
          tool_calls: [],
        }),
      ].join("\n"),
    );
    assert.equal(classifySessionKind(bgTaskOnly), "main");
  });

  it("rejects JSON array lines as malformed JSONL and discovers all GEMINI_HOME brain surfaces", async () => {
    const regDir = path.join(tmpDir, "parser-and-gemini-home");
    await fs.mkdir(regDir, { recursive: true });

    const arrayOnlyFile = path.join(regDir, "arrays-only.jsonl");
    await fs.writeFile(arrayOnlyFile, "[]\n[1, 2, 3]\n", "utf8");
    const skipped: SkippedTranscriptFile[] = [];
    const loaded = await loadSessionsFromFiles([arrayOnlyFile], { skippedFiles: skipped });
    assert.equal(loaded.length, 0);
    assert.equal(skipped.length, 1);
    assert.match(skipped[0]!.reason, /corrupted JSONL \(0 valid steps, 2 malformed lines\)/);

    // GEMINI_HOME discovers antigravity, antigravity-acp, antigravity-cli, and antigravity-ide brains
    const isoHome = path.join(tmpDir, "iso-empty-home");
    const isoGemini = path.join(tmpDir, "iso-gemini-home");
    const surfaces = ["antigravity", "antigravity-acp", "antigravity-cli", "antigravity-ide"];
    for (const surface of surfaces) {
      const logDir = path.join(isoGemini, surface, "brain", `${surface}-1`, ".system_generated", "logs");
      await fs.mkdir(logDir, { recursive: true });
      await fs.writeFile(
        path.join(logDir, "transcript.jsonl"),
        JSON.stringify({
          type: "PLANNER_RESPONSE",
          created_at: "2026-11-26T04:00:00Z",
          output_tokens: 25,
          tool_calls: [],
        }) + "\n",
        "utf8",
      );
    }
    const isoEnv: NodeJS.ProcessEnv = {
      ...process.env,
      HOME: isoHome,
      USERPROFILE: isoHome,
      GEMINI_HOME: isoGemini,
    };
    delete isoEnv.ANTIGRAVITY_APP_DATA_DIR;
    const out = JSON.parse(
      execFileSync(process.execPath, [BENCHMARK_CLI, "analyze", "--local", "--json"], {
        encoding: "utf8",
        env: isoEnv,
      }),
    );
    assert.equal(out.sessions, 4);
    assert.equal(out.totalOutputTokens, 100);

    // --cli slice --symbol / positional path::sym ops counting and MCP symbols ops counting
    const sliceSymDir = path.join(tmpDir, "slice-symbol-ops");
    await fs.mkdir(sliceSymDir, { recursive: true });
    await fs.writeFile(
      path.join(sliceSymDir, "session.jsonl"),
      [
        JSON.stringify({
          type: "USER_INPUT",
          created_at: "2026-11-26T05:00:00Z",
          content: "<USER_REQUEST>Inspect symbols</USER_REQUEST>",
        }),
        JSON.stringify({
          type: "PLANNER_RESPONSE",
          created_at: "2026-11-26T05:00:01Z",
          input_tokens: 4_000,
          cache_read_tokens: 10_000,
          output_tokens: 150,
          tool_calls: [
            {
              name: "mcp_agy-fast_fast_read_slices",
              args: { symbols: ["src/a.ts::foo,bar"] },
            },
            {
              name: "run_command",
              args: {
                CommandLine:
                  "agy-fast-mcp --cli slice --symbol src/a.ts::foo,bar src/b.ts#baz lib.rs#Foo,Bar::baz \"src/c#/app.ts:1-2, 3-3\" src/c.ts:1-10",
              },
            },
          ],
        }),
        JSON.stringify({ type: "GENERIC", created_at: "2026-11-26T05:00:02Z", content: "ok" }),
        JSON.stringify({ type: "GENERIC", created_at: "2026-11-26T05:00:03Z", content: "ok" }),
      ].join("\n") + "\n",
      "utf8",
    );
    const symReport = await analyzePathsByUsage([sliceSymDir]);
    // MCP call packs 2 ops (foo, bar); CLI slice packs 2 (--symbol) + 1 (#baz) + 2 (lib.rs#Foo,Bar::baz) + 2 (spaced c# lineRanges) + 1 (lineRange) = 8 ops -> total 10
    assert.equal(symReport.overall.agyFastLogicalOps, 10);
    assert.equal(symReport.overall.agyCliCalls, 1);
    assert.equal(symReport.overall.agyFastToolCalls.read_slices, 2);
  });

  it("excludes leading update_focus/update_steps from inflating streamWaitSec and tracks >=300k context, long SSE, network disconnects, and --query/--paths CLI ops", () => {
    const session: TranscriptStep[] = [
      // Turn 1: update_focus (+5s) + single huge apply_edits (+95s), nextPlanner (+100s) -> llmSec=95s, streamWaitSec=0s, toolExec=5s, longSse60s=1
      {
        type: "PLANNER_RESPONSE",
        created_at: "2026-11-27T01:00:00Z",
        input_tokens: 10_000,
        cache_read_tokens: 310_000, // 320k >= 300k
        output_tokens: 8_000,
        tool_calls: [
          { id: "c1", name: "update_focus", args: { focus: "Editing" } },
          {
            id: "c2",
            name: "mcp_agy-fast_fast_apply_edits",
            args: { edits: [{ path: "a.ts", hunks: [{ target: "a", replacement: "b" }] }] },
          },
        ],
      },
      { type: "GENERIC", tool_call_id: "c1", created_at: "2026-11-27T01:00:05Z", content: "ok" },
      { type: "GENERIC", tool_call_id: "c2", created_at: "2026-11-27T01:01:35Z", content: "Applied edits to 1 file(s):" },
      // Turn 2: update_focus (+3s) + 2 edit_file (+10s, +135s), nextPlanner (+140s) -> llmSec=10s, streamWaitSec=125s, toolExec=5s, longSse60s=+1, longSse120s=1
      {
        type: "PLANNER_RESPONSE",
        created_at: "2026-11-27T01:01:40Z",
        input_tokens: 5_000,
        cache_read_tokens: 100_000, // 105k < 300k
        output_tokens: 9_000,
        tool_calls: [
          { id: "c3", name: "update_focus", args: { focus: "More edits" } },
          { id: "c4", name: "edit_file", args: { Path: "b.ts" } },
          { id: "c5", name: "edit_file", args: { Path: "b.ts" } },
        ],
      },
      { type: "GENERIC", tool_call_id: "c3", created_at: "2026-11-27T01:01:43Z", content: "ok" },
      { type: "GENERIC", tool_call_id: "c4", created_at: "2026-11-27T01:01:50Z", content: "ok" },
      { type: "GENERIC", tool_call_id: "c5", created_at: "2026-11-27T01:03:55Z", content: "ok" },
      // Network disconnect error between turns
      {
        type: "ERROR_MESSAGE",
        created_at: "2026-11-27T01:03:58Z",
        error: 'API error (attempt 1): stream reading error: unexpected EOF',
      },
      // Turn 3: --cli search using --query and --paths aliases (2 logical ops) + --cli check --file/--from-file (not miscounted as single shell cmd)
      {
        type: "PLANNER_RESPONSE",
        created_at: "2026-11-27T01:04:00Z",
        input_tokens: 4_000,
        cache_read_tokens: 50_000,
        output_tokens: 200,
        tool_calls: [
          {
            id: "c6",
            name: "run_command",
            args: {
              CommandLine:
                'node "/p/dist/mcp-server.mjs" --cli search --paths src --query foo -q bar',
            },
          },
          {
            id: "c7",
            name: "run_command",
            args: {
              CommandLine:
                'node "/p/dist/mcp-server.mjs" --cli check --compact --file .tmp/checks.json',
            },
          },
        ],
      },
      { type: "GENERIC", tool_call_id: "c6", created_at: "2026-11-27T01:04:05Z", content: "Command exited with code 0.\n\n## Query 1\n" },
      { type: "GENERIC", tool_call_id: "c7", created_at: "2026-11-27T01:04:05Z", content: "Checks: 2/2 passed\n" },
      // Turn 4: errored PLANNER_RESPONSE WITH non-zero ctxTok still counts as network disconnect
      {
        type: "PLANNER_RESPONSE",
        status: "ERROR",
        created_at: "2026-11-27T01:04:10Z",
        input_tokens: 2_000,
        cache_read_tokens: 40_000,
        output_tokens: 0,
        error: "write tcp: broken pipe",
      },
    ];

    const m = analyzeTranscriptSessions([session]);
    assert.equal(m.llmTimeSec, 110); // 95 + 10 + 5
    assert.equal(m.streamWaitSec, 125); // 0 (turn 1) + 125 (turn 2, c5-c4) + 0 (turn 3)
    assert.equal(m.toolExecTimeSec, 15); // 5 + 5 + 5 (turn 3 -> turn 4)
    assert.equal(m.over300kContextRatio, 1 / 4);
    assert.equal(m.longSse60sTurns, 2);
    assert.equal(m.longSse120sTurns, 1);
    assert.equal(m.networkErrorCount, 2);
    assert.equal(m.agyCliCalls, 2);
    assert.equal(m.runChecksSingleCommandCalls, 0);
    assert.equal(m.agyFastLogicalOps, 4); // 1 apply_edits hunk + 2 --cli search queries + 1 --cli check fallback

    const md = formatMetricsMarkdown(m);
    assert.match(md, /\| Turns >= 300k context \| 25\.0% \|/);
    assert.match(md, /\| Long SSE turns \(>=60s \/ >=120s\) \| 2 \/ 1 \|/);
    assert.match(md, /\| Network\/SSE disconnect errors \| 2 \|/);

    // Verify edge cases: empty error + content fallback ("stream interrupted"), non-network yaml EOF ignored,
    // ERROR_MESSAGE retry backoff not counted as long SSE, and compare/split markdown formatting
    const edgeSession: TranscriptStep[] = [
      {
        type: "PLANNER_RESPONSE",
        created_at: "2026-11-27T02:00:00Z",
        input_tokens: 1_000,
        output_tokens: 100,
      },
      {
        type: "ERROR_MESSAGE",
        created_at: "2026-11-27T02:00:10Z",
        error: "",
        content: "stream interrupted by proxy",
      },
      {
        type: "ERROR_MESSAGE",
        created_at: "2026-11-27T02:00:20Z",
        error: "yaml: unexpected EOF while parsing config",
      },
      {
        // +150s later after ERROR_MESSAGE retry backoff -> MUST NOT count as long SSE
        type: "PLANNER_RESPONSE",
        status: "ERROR",
        created_at: "2026-11-27T02:02:30Z",
        content: "http2: connection reset by peer",
      },
      {
        // Non-network error with network terms mentioned in model prose must NOT false-positive
        type: "PLANNER_RESPONSE",
        status: "ERROR",
        created_at: "2026-11-27T02:02:40Z",
        error: "429 Too Many Requests",
        content: "Fix broken pipe and ECONNRESET by setting keep-alive-idle",
      },
    ];
    const edgeMetrics = analyzeTranscriptSessions([edgeSession]);
    assert.equal(edgeMetrics.longSse60sTurns, 0);
    assert.equal(edgeMetrics.longSse120sTurns, 0);
    assert.equal(edgeMetrics.networkErrorCount, 2);

    const cmpMd = formatCompareMarkdown(m, edgeMetrics);
    assert.match(cmpMd, /\| Long SSE turns \(>=60s \/ >=120s\) \| 2 \/ 1 \| 0 \/ 0 \| -100\.0% \/ -100\.0% \|/);
    const splitMd = formatUsageSplitMarkdown({
      overall: m,
      withoutAgyFast: edgeMetrics,
      withAgyFast: m,
    });
    assert.match(splitMd, /\| Long SSE turns \(>=60s \/ >=120s\) \| 2 \/ 1 \| 0 \/ 0 \| 2 \/ 1 \| - \|/);
    assert.match(splitMd, /\| Network\/SSE disconnect errors \| 2 \| 2 \| 2 \| - \|/);
  });

  it("tracks Turn-1 baseline context, thinking-summary vs. hidden-thinking depth, solo UI turns, and compare --surfaces", async () => {
    const mainSess: TranscriptStep[] = [
      { type: "USER_INPUT", created_at: "2026-11-29T01:00:00Z", content: "audit" },
      {
        type: "PLANNER_RESPONSE",
        created_at: "2026-11-29T01:00:05Z",
        model: "gemini-4-neon-xhigh",
        input_tokens: 28_000,
        cache_read_tokens: 0,
        output_tokens: 500,
        thinking: "Checking codebase structure...",
        tool_calls: [{ id: "u1", name: "update_focus", args: { label: "Audit" } }],
      },
      { type: "GENERIC", tool_call_id: "u1", created_at: "2026-11-29T01:00:06Z", content: "OK" },
      {
        // Empty thinking summary YET high output_tokens vs tiny visible payload -> hidden thinking >= 200 tok
        type: "PLANNER_RESPONSE",
        created_at: "2026-11-29T01:00:12Z",
        model: "gemini-4-neon-xhigh",
        input_tokens: 1_000,
        cache_read_tokens: 28_000,
        output_tokens: 350,
        response: "Done.",
      },
    ];
    const m = analyzeTranscriptSessions([mainSess]);
    assert.equal(m.firstTurnContextMedianTokens, 28_000);
    assert.equal(m.firstTurnContextAvgTokens, 28_000);
    assert.equal(m.emptyThinkingSummaryRatio, 0.5);
    assert.equal(m.emptySummaryWithHiddenThinkingRatio, 1);
    assert.ok(m.estimatedThinkingMedianTokens >= 300);
    assert.equal(m.soloUiProgressTurns, 1);

    const md = formatMetricsMarkdown(m);
    assert.match(md, /Turn-1 main baseline context \(med \/ avg tokens\) \| 28,000 \/ 28,000/);
    assert.match(md, /Thinking visibility vs\. depth/);
    assert.match(md, /Solo UI-progress turns \(update_focus\/update_steps\) \| 1/);

    // CLI compare --surfaces integration test with isolated GEMINI_HOME
    const fakeGemini = await fs.mkdtemp(path.join(os.tmpdir(), "agy-fast-surfaces-"));
    try {
      const deskLogDir = path.join(
        fakeGemini,
        "antigravity",
        "brain",
        "d1",
        ".system_generated",
        "logs",
      );
      const cliLogDir = path.join(
        fakeGemini,
        "antigravity-cli",
        "brain",
        "c1",
        ".system_generated",
        "logs",
      );
      await fs.mkdir(deskLogDir, { recursive: true });
      await fs.mkdir(cliLogDir, { recursive: true });
      await fs.writeFile(
        path.join(deskLogDir, "transcript.jsonl"),
        mainSess.map((s) => JSON.stringify(s)).join("\n") + "\n",
        "utf8",
      );
      const cliSess: TranscriptStep[] = [
        { type: "USER_INPUT", created_at: "2026-11-29T01:00:00Z", content: "audit" },
        {
          type: "PLANNER_RESPONSE",
          created_at: "2026-11-29T01:00:05Z",
          model: "gemini-4-neon-xhigh",
          input_tokens: 16_000,
          cache_read_tokens: 0,
          output_tokens: 450,
          thinking: "Direct check",
          response: "OK",
        },
      ];
      await fs.writeFile(
        path.join(cliLogDir, "transcript.jsonl"),
        cliSess.map((s) => JSON.stringify(s)).join("\n") + "\n",
        "utf8",
      );

      const { execFileSync } = await import("node:child_process");
      const out = execFileSync(
        process.execPath,
        [path.resolve("dist/benchmark.mjs"), "compare", "--surfaces"],
        {
          env: { ...process.env, GEMINI_HOME: fakeGemini },
          encoding: "utf8",
        },
      );
      assert.match(out, /# Antigravity Surface Comparison \(Desktop 2\.0 vs CLI\)/);
      assert.match(out, /\| Metric \| Desktop 2\.0 \| CLI \| Change \|/);
      assert.match(out, /\| Turn-1 main baseline \(med tokens\) \| 28000 \| 16000 \|/);
    } finally {
      await fs.rm(fakeGemini, { recursive: true, force: true });
    }
  });

  it("aligns effectiveTps numerator with timed turns while preserving totalOutputTokens", () => {
    const steps: TranscriptStep[] = [
      // Turn 1: timed tool turn (100 tok, 10s LLM + 1s exec = 11s)
      { type: "PLANNER_RESPONSE", created_at: "2026-11-29T10:00:00Z", output_tokens: 100, tool_calls: [{ id: "t1", name: "read_file", args: { Path: "a.ts" } }] },
      { type: "GENERIC", tool_call_id: "t1", created_at: "2026-11-29T10:00:10Z", content: "ok" },
      // Turn 2: sub-second timed tool turn (50 tok, 0s delta -> still counts as timed)
      { type: "PLANNER_RESPONSE", created_at: "2026-11-29T10:00:11Z", output_tokens: 50, tool_calls: [{ id: "t2", name: "read_file", args: { Path: "b.ts" } }] },
      { type: "GENERIC", tool_call_id: "t2", created_at: "2026-11-29T10:00:11Z", content: "ok" },
      // Turn 3: blocking tool turn (300 tok, untimed -> excluded from effectiveTps)
      { type: "PLANNER_RESPONSE", created_at: "2026-11-29T10:00:11Z", output_tokens: 300, tool_calls: [{ id: "t3", name: "ask_question", args: {} }] },
      { type: "GENERIC", tool_call_id: "t3", created_at: "2026-11-29T10:03:00Z", content: "yes" },
      // Turn 4: orphaned tool call with no GENERIC result (400 tok, untimed -> excluded)
      { type: "PLANNER_RESPONSE", created_at: "2026-11-29T10:03:01Z", output_tokens: 400, tool_calls: [{ id: "t4", name: "read_file", args: { Path: "c.ts" } }] },
      // Turn 5: >600s clock-jump decode span (500 tok, untimed -> excluded)
      { type: "PLANNER_RESPONSE", created_at: "2026-11-29T10:03:05Z", output_tokens: 500, tool_calls: [{ id: "t5", name: "read_file", args: { Path: "d.ts" } }] },
      { type: "GENERIC", tool_call_id: "t5", created_at: "2026-11-29T10:20:00Z", content: "ok" },
      { type: "USER_INPUT", created_at: "2026-11-29T10:20:05Z", content: "continue" },
      // Turn 6: non-terminal pure text directly followed by Turn 7 (200 tok, 4s -> timed)
      { type: "PLANNER_RESPONSE", created_at: "2026-11-29T10:20:10Z", output_tokens: 200, tool_calls: [] },
      // Turn 7: final pure-text ending turn before EOF (2000 tok, untimed -> excluded)
      { type: "PLANNER_RESPONSE", created_at: "2026-11-29T10:20:14Z", output_tokens: 2000, tool_calls: [] },
    ];

    const m = analyzeTranscriptSessions([steps]);
    assert.equal(m.totalOutputTokens, 3550);
    assert.equal(m.activeTimeSec, 15);
    assert.equal(m.effectiveTps, Number((350 / 15).toFixed(2)));

    // Pure text-only Q&A session remains 0 activeTimeSec / 0 effectiveTps
    const qaOnly = analyzeTranscriptSessions([
      [
        { type: "USER_INPUT", created_at: "2026-11-29T10:00:00Z", content: "hi" },
        { type: "PLANNER_RESPONSE", created_at: "2026-11-29T10:00:05Z", output_tokens: 1200, tool_calls: [] },
      ],
    ]);
    assert.equal(qaOnly.totalOutputTokens, 1200);
    assert.equal(qaOnly.activeTimeSec, 0);
    assert.equal(qaOnly.effectiveTps, 0);
  });

  it("parses relative time windows, validates strict calendar dates, and rejects malformed inputs", () => {
    const fixedNow = Date.parse("2026-03-01T15:30:00.000Z");

    // Relative offsets (case-insensitive)
    assert.equal(parseTimeFilter("30m", { nowMs: fixedNow }), fixedNow - 30 * 60_000);
    assert.equal(parseTimeFilter("24H", { nowMs: fixedNow }), fixedNow - 24 * 3_600_000);
    assert.equal(parseTimeFilter("7d", { nowMs: fixedNow }), fixedNow - 7 * 86_400_000);
    assert.equal(parseTimeFilter("2W", { nowMs: fixedNow }), fixedNow - 14 * 86_400_000);
    assert.equal(parseTimeFilter("36500d", { nowMs: fixedNow }), fixedNow - 36_500 * 86_400_000);
    assert.equal(parseTimeFilter("now", { nowMs: fixedNow }), fixedNow);
    assert.equal(parseTimeFilter("NOW", { nowMs: fixedNow }), fixedNow);

    // Local day boundaries for today & yesterday (including month rollover)
    const nowDate = new Date(fixedNow);
    const expectedTodayStart = new Date(
      nowDate.getFullYear(),
      nowDate.getMonth(),
      nowDate.getDate(),
      0,
      0,
      0,
      0,
    ).getTime();
    const expectedTodayEnd = new Date(
      nowDate.getFullYear(),
      nowDate.getMonth(),
      nowDate.getDate(),
      23,
      59,
      59,
      999,
    ).getTime();
    const expectedYesterdayStart = new Date(
      nowDate.getFullYear(),
      nowDate.getMonth(),
      nowDate.getDate() - 1,
      0,
      0,
      0,
      0,
    ).getTime();
    const expectedYesterdayEnd = new Date(
      nowDate.getFullYear(),
      nowDate.getMonth(),
      nowDate.getDate() - 1,
      23,
      59,
      59,
      999,
    ).getTime();
    assert.equal(parseTimeFilter("today", { nowMs: fixedNow }), expectedTodayStart);
    assert.equal(
      parseTimeFilter("TODAY", { nowMs: fixedNow, endOfDayIfDateOnly: true }),
      expectedTodayEnd,
    );
    assert.equal(parseTimeFilter("yesterday", { nowMs: fixedNow }), expectedYesterdayStart);
    assert.equal(
      parseTimeFilter("Yesterday", { nowMs: fixedNow, endOfDayIfDateOnly: true }),
      expectedYesterdayEnd,
    );

    // Valid ISO-8601 dates & timestamps (including leap years)
    assert.equal(parseTimeFilter("2024-02-29"), Date.parse("2024-02-29T00:00:00.000Z"));
    assert.equal(
      parseTimeFilter("2024-02-29", { endOfDayIfDateOnly: true }),
      Date.parse("2024-02-29T23:59:59.999Z"),
    );
    assert.equal(parseTimeFilter("2000-02-29"), Date.parse("2000-02-29T00:00:00.000Z"));
    assert.equal(
      parseTimeFilter("2026-11-19T12:51:00+08:00"),
      Date.parse("2026-11-19T12:51:00+08:00"),
    );
    assert.equal(
      parseTimeFilter("2026-11-19 12:51:00.123456Z"),
      Date.parse("2026-11-19T12:51:00.123Z"),
    );
    assert.equal(
      parseTimeFilter("2026-11-19T12:51-0530"),
      Date.parse("2026-11-19T12:51:00-05:30"),
    );
    assert.equal(
      parseTimeFilter("2026-11-19 12:51:00"),
      Date.parse("2026-11-19T12:51:00"),
    );
    assert.equal(
      parseTimeFilter("2026-11-30 09:12:01 +08:00"),
      Date.parse("2026-11-30T09:12:01+08:00"),
    );
    assert.equal(
      parseTimeFilter("2026-11-30 09:12:01 +0800"),
      Date.parse("2026-11-30T09:12:01+08:00"),
    );
    assert.equal(
      parseTimeFilter("2026-11-30 09:12:01 Z"),
      Date.parse("2026-11-30T09:12:01Z"),
    );

    // Reject impossible calendar dates (must never silently roll over!) and invalid times/relative inputs
    for (const bad of [
      "2026-02-31",
      "2026-02-29",
      "2026-02-29T12:00:00Z",
      "1900-02-29",
      "2026-13-01",
      "2026-00-15",
      "2026-04-31",
      "2026-06-31",
      "2026-01-00",
      "2026-11-19T24:00:00Z",
      "2026-11-19T12:60:00Z",
      "2026-11-19T12:00:60Z",
      "2026-11-19T12:00:00+25:00",
      "2026-11-19T",
      "2026-11-19 garbage",
      "0m",
      "0h",
      "0d",
      "0w",
      "-7d",
      "36501d",
      "999999d",
      "7.5d",
      "7x",
      "tomorrow",
      "--json",
      "",
      "   ",
      "7d\n",
      "2026-11-19\0",
      `${"9".repeat(10_000)}d`,
    ]) {
      assert.equal(parseTimeFilter(bad, { nowMs: fixedNow }), null, `expected null for ${JSON.stringify(bad)}`);
    }

    assert.equal(parsePositiveInt("7", 3650), 7);
    assert.equal(parsePositiveInt("3650", 3650), 3650);
    assert.equal(parsePositiveInt("3651", 3650), null);
    assert.equal(parsePositiveInt("0", 3650), null);
    assert.equal(parsePositiveInt("-5", 3650), null);
    assert.equal(parsePositiveInt("--json", 3650), null);
  });

  it("handles Windows HOMEDRIVE+HOMEPATH, tilde expansion, antigravity-acp discovery, control-char rejection, and zero-session hints", async () => {
    // 1. getHomeDir Windows fallback chain: USERPROFILE -> HOMEDRIVE+HOMEPATH -> HOME
    assert.equal(
      getHomeDir({ USERPROFILE: "C:\\Users\\Alice", HOMEDRIVE: "D:", HOMEPATH: "\\Users\\Bob" }, "win32"),
      "C:\\Users\\Alice",
    );
    assert.equal(
      getHomeDir({ HOMEDRIVE: "D:", HOMEPATH: "\\Users\\Bob", HOME: "/fallback" }, "win32"),
      "D:\\Users\\Bob",
    );
    assert.equal(
      getHomeDir({ HOME: "E:\\Home" }, "win32"),
      "E:\\Home",
    );
    assert.equal(
      getHomeDir({ HOME: "/home/alice", USERPROFILE: "/other" }, "linux"),
      "/home/alice",
    );

    // 2. expandHomePath expands ~, ~/..., ~\... and rejects control chars
    assert.equal(expandHomePath("~", { HOME: "/home/alice" }, "linux"), "/home/alice");
    assert.equal(expandHomePath("~/alt-gemini", { HOME: "/home/alice" }, "linux"), "/home/alice/alt-gemini");
    assert.equal(
      expandHomePath("~\\alt-gemini", { HOMEDRIVE: "D:", HOMEPATH: "\\Users\\Bob" }, "win32"),
      "D:\\Users\\Bob\\alt-gemini",
    );
    assert.equal(expandHomePath("~other/dir", { HOME: "/home/alice" }, "linux"), "~other/dir");
    assert.equal(expandHomePath("/tmp/bad\npath", { HOME: "/home/alice" }, "linux"), null);
    assert.equal(expandHomePath("/tmp/bad\rpath", { HOME: "/home/alice" }, "linux"), null);
    assert.equal(expandHomePath("/tmp/bad\0path", { HOME: "/home/alice" }, "linux"), null);

    // 3. discoverLocalBrainDirs includes ~/.gemini/antigravity-acp/brain, expands tilde env vars, and ignores control-char env vars
    const discHome = path.join(tmpDir, "disc-home");
    const altGemini = path.join(discHome, "alt-gemini");
    const altAppData = path.join(discHome, "alt-appdata");
    const homeAcpBrain = path.join(discHome, ".gemini", "antigravity-acp", "brain");
    const altGeminiBrain = path.join(altGemini, "antigravity", "brain");
    const altAppDataBrain = path.join(altAppData, "brain");
    await Promise.all([
      fs.mkdir(homeAcpBrain, { recursive: true }),
      fs.mkdir(altGeminiBrain, { recursive: true }),
      fs.mkdir(altAppDataBrain, { recursive: true }),
    ]);

    const dirs = await discoverLocalBrainDirs({
      HOME: discHome,
      USERPROFILE: discHome,
      GEMINI_HOME: "~/alt-gemini",
      ANTIGRAVITY_APP_DATA_DIR: "~/alt-appdata",
    });
    assert.ok(dirs.includes(path.resolve(homeAcpBrain)));
    assert.ok(dirs.includes(path.resolve(altGeminiBrain)));
    assert.ok(dirs.includes(path.resolve(altAppDataBrain)));

    const safeDirs = await discoverLocalBrainDirs({
      HOME: discHome,
      USERPROFILE: discHome,
      GEMINI_HOME: `${altGemini}\ninjected`,
      ANTIGRAVITY_APP_DATA_DIR: `${altAppData}\0injected`,
    });
    assert.ok(!safeDirs.some((d) => d.includes("injected")));

    // 4. resolveSurfaceBrainDirs expands tilde, keeps GEMINI_HOME authoritative, and rejects control chars
    const surfTilde = resolveSurfaceBrainDirs({
      HOME: discHome,
      USERPROFILE: discHome,
      GEMINI_HOME: "~/alt-gemini",
    });
    assert.equal(surfTilde.fromGeminiHome, true);
    assert.equal(surfTilde.desktopBrain, path.resolve(altGemini, "antigravity", "brain"));
    assert.equal(surfTilde.cliBrain, path.resolve(altGemini, "antigravity-cli", "brain"));

    assert.throws(
      () => resolveSurfaceBrainDirs({ HOME: discHome, GEMINI_HOME: "/tmp/evil\npath" }),
      /control characters/i,
    );
    assert.throws(
      () => resolveSurfaceBrainDirs({ HOME: discHome, GEMINI_HOME: "\r\n" }),
      /control characters/i,
    );

    // 5. Pure zero-session hint formatters
    const localHint = formatAnalyzeZeroSessionHint({
      targets: ["/a", "/b", "/c", "/d"],
      isLocal: true,
      hasTimeFilter: true,
    });
    assert.match(localHint, /4 scanned local brain dir\(s\)/);
    assert.match(localHint, /Active time filter/);

    const surfHint = formatSurfacesZeroSessionHint({
      desktopBrain: "/iso/antigravity/brain",
      cliBrain: "/iso/antigravity-cli/brain",
      desktopSessions: 0,
      cliSessions: 2,
      hasTimeFilter: true,
      fromGeminiHome: true,
    });
    assert.ok(surfHint);
    assert.match(surfHint, /Desktop 2\.0 \(\/iso\/antigravity\/brain\)/);
    assert.doesNotMatch(surfHint, /CLI \(/);
    assert.match(surfHint, /Active time filter/);
    assert.match(surfHint, /GEMINI_HOME is explicitly set/);
    assert.equal(
      formatSurfacesZeroSessionHint({
        desktopBrain: "/d",
        cliBrain: "/c",
        desktopSessions: 1,
        cliSessions: 1,
        hasTimeFilter: false,
        fromGeminiHome: false,
      }),
      null,
    );
  });

  it("supports --days, relative --since/--until, tilde GEMINI_HOME, and pure-JSON zero-session stderr hints in CLI", async () => {
    const cliUxDir = path.join(tmpDir, "cli-ux-relative");
    const beforeDir = path.join(cliUxDir, "before");
    const afterDir = path.join(cliUxDir, "after");
    await Promise.all([
      fs.mkdir(beforeDir, { recursive: true }),
      fs.mkdir(afterDir, { recursive: true }),
    ]);

    const nowMs = Date.now();
    const recentIso = new Date(nowMs - 2 * 3_600_000).toISOString(); // 2h ago
    const oldIso = new Date(nowMs - 30 * 86_400_000).toISOString(); // 30d ago

    const makeSession = (iso: string, tokens: number) =>
      JSON.stringify({
        type: "PLANNER_RESPONSE",
        created_at: iso,
        output_tokens: tokens,
        tool_calls: [],
      }) + "\n";

    await fs.writeFile(path.join(beforeDir, "recent.jsonl"), makeSession(recentIso, 300), "utf8");
    await fs.writeFile(path.join(beforeDir, "old.jsonl"), makeSession(oldIso, 900), "utf8");
    await fs.writeFile(path.join(afterDir, "recent.jsonl"), makeSession(recentIso, 150), "utf8");
    await fs.writeFile(path.join(afterDir, "old.jsonl"), makeSession(oldIso, 800), "utf8");

    // --days 7 filters out the 30d-old session on analyze
    const daysRes = spawnSync(
      process.execPath,
      [BENCHMARK_CLI, "analyze", beforeDir, "--days", "7", "--json"],
      { encoding: "utf8" },
    );
    assert.equal(daysRes.status, 0, daysRes.stderr);
    const daysMetrics = JSON.parse(daysRes.stdout) as { sessions: number; totalOutputTokens: number };
    assert.equal(daysMetrics.sessions, 1);
    assert.equal(daysMetrics.totalOutputTokens, 300);

    // --since 24h --until now works identically
    const relRes = spawnSync(
      process.execPath,
      [BENCHMARK_CLI, "analyze", beforeDir, "--since", "24h", "--until", "now", "--json"],
      { encoding: "utf8" },
    );
    assert.equal(relRes.status, 0, relRes.stderr);
    assert.equal(JSON.parse(relRes.stdout).sessions, 1);

    // compare --before/--after supports --days=7
    const cmpDaysRes = spawnSync(
      process.execPath,
      [BENCHMARK_CLI, "compare", "--before", beforeDir, "--after", afterDir, "--days=7", "--json"],
      { encoding: "utf8" },
    );
    assert.equal(cmpDaysRes.status, 0, cmpDaysRes.stderr);
    const cmpDays = JSON.parse(cmpDaysRes.stdout) as {
      before: { sessions: number; totalOutputTokens: number };
      after: { sessions: number; totalOutputTokens: number };
    };
    assert.equal(cmpDays.before.sessions, 1);
    assert.equal(cmpDays.before.totalOutputTokens, 300);
    assert.equal(cmpDays.after.sessions, 1);
    assert.equal(cmpDays.after.totalOutputTokens, 150);

    // Leap-year date 2024-02-29 is accepted on CLI
    const leapRes = spawnSync(
      process.execPath,
      [BENCHMARK_CLI, "analyze", beforeDir, "--since", "2024-02-29", "--json"],
      { encoding: "utf8" },
    );
    assert.equal(leapRes.status, 0, leapRes.stderr);
    assert.equal(JSON.parse(leapRes.stdout).sessions, 2);

    // Zero-session analyze with time filter keeps --json stdout pure and writes hint to stderr
    const zeroSplitRes = spawnSync(
      process.execPath,
      [BENCHMARK_CLI, "analyze", beforeDir, "--until", "2020-01-01", "--split-usage", "--json"],
      { encoding: "utf8" },
    );
    assert.equal(zeroSplitRes.status, 0, zeroSplitRes.stderr);
    const zeroSplit = JSON.parse(zeroSplitRes.stdout) as { overall: { sessions: number } };
    assert.equal(zeroSplit.overall.sessions, 0);
    assert.match(zeroSplitRes.stderr, /Hint: no matching sessions found/);
    assert.match(zeroSplitRes.stderr, /Active time filter/);

    // --local discovers ~/.gemini/antigravity-acp/brain AND tilde GEMINI_HOME even from a different cwd
    const tildeHome = path.join(tmpDir, "tilde-cli-home");
    const otherCwd = path.join(tmpDir, "other-cwd");
    const acpHomeLogs = path.join(
      tildeHome,
      ".gemini",
      "antigravity-acp",
      "brain",
      "acp-direct",
      ".system_generated",
      "logs",
    );
    const tildeGeminiLogs = path.join(
      tildeHome,
      "alt-gemini",
      "antigravity",
      "brain",
      "tg-1",
      ".system_generated",
      "logs",
    );
    await Promise.all([
      fs.mkdir(otherCwd, { recursive: true }),
      fs.mkdir(acpHomeLogs, { recursive: true }),
      fs.mkdir(tildeGeminiLogs, { recursive: true }),
    ]);
    await fs.writeFile(path.join(acpHomeLogs, "transcript.jsonl"), makeSession(recentIso, 111), "utf8");
    await fs.writeFile(path.join(tildeGeminiLogs, "transcript.jsonl"), makeSession(recentIso, 222), "utf8");
    const tildeEnv: NodeJS.ProcessEnv = {
      ...process.env,
      HOME: tildeHome,
      USERPROFILE: tildeHome,
      GEMINI_HOME: "~/alt-gemini",
    };
    delete tildeEnv.ANTIGRAVITY_APP_DATA_DIR;
    const tildeLocalRes = spawnSync(
      process.execPath,
      [BENCHMARK_CLI, "analyze", "--local", "--json"],
      { cwd: otherCwd, env: tildeEnv, encoding: "utf8" },
    );
    assert.equal(tildeLocalRes.status, 0, tildeLocalRes.stderr);
    const tildeLocal = JSON.parse(tildeLocalRes.stdout) as {
      sessions: number;
      totalOutputTokens: number;
    };
    assert.equal(tildeLocal.sessions, 2);
    assert.equal(tildeLocal.totalOutputTokens, 333);

    // compare --surfaces with empty isolated GEMINI_HOME stays isolated (0 sessions), keeps --json pure, and hints on stderr
    const emptyIsoGemini = path.join(tmpDir, "empty-iso-surfaces");
    await fs.mkdir(emptyIsoGemini, { recursive: true });
    const isoSurfRes = spawnSync(
      process.execPath,
      [BENCHMARK_CLI, "compare", "--surfaces", "--days", "7", "--json"],
      {
        env: { ...process.env, HOME: tildeHome, USERPROFILE: tildeHome, GEMINI_HOME: emptyIsoGemini },
        encoding: "utf8",
      },
    );
    assert.equal(isoSurfRes.status, 0, isoSurfRes.stderr);
    const isoSurf = JSON.parse(isoSurfRes.stdout) as {
      desktop: { sessions: number };
      cli: { sessions: number };
    };
    assert.equal(isoSurf.desktop.sessions, 0);
    assert.equal(isoSurf.cli.sessions, 0);
    assert.match(isoSurfRes.stderr, /Hint: 0 matching sessions found for Desktop 2\.0/);
    assert.match(isoSurfRes.stderr, /GEMINI_HOME is explicitly set/);
    assert.match(isoSurfRes.stderr, /Active time filter/);

    // --help documents node dist/benchmark.mjs, --days, relative date examples, and compare --before/--after filters
    const helpRes = spawnSync(process.execPath, [BENCHMARK_CLI, "--help"], { encoding: "utf8" });
    assert.equal(helpRes.status, 0);
    assert.match(helpRes.stdout, /node dist\/benchmark\.mjs analyze/);
    assert.match(helpRes.stdout, /--days <N>/);
    assert.match(helpRes.stdout, /7d.*24h.*today.*yesterday/);
    assert.match(helpRes.stdout, /compare --before <path> --after <path>.*--days <N>/);

    // Validation errors for conflicting flags, bad calendar dates, flag-like values, and control-char GEMINI_HOME
    const errorCases: Array<{ args: string[]; expected: RegExp; env?: NodeJS.ProcessEnv }> = [
      {
        args: ["analyze", beforeDir, "--days", "7", "--since", "3d"],
        expected: /--days cannot be combined with --since/,
      },
      {
        args: ["analyze", beforeDir, "--since", "3d", "--days", "7"],
        expected: /--days cannot be combined with --since/,
      },
      {
        args: ["compare", "--before", beforeDir, "--after", afterDir, "--days", "7", "--since", "3d"],
        expected: /--days cannot be combined with --since/,
      },
      {
        args: ["analyze", beforeDir, "--since", "2026-02-31"],
        expected: /--since must be a valid/,
      },
      {
        args: ["analyze", beforeDir, "--since", "2026-02-29"],
        expected: /--since must be a valid/,
      },
      {
        args: ["analyze", beforeDir, "--until", "2026-04-31"],
        expected: /--until must be a valid/,
      },
      {
        args: ["analyze", beforeDir, "--since", "--json"],
        expected: /--since requires a value/,
      },
      {
        args: ["analyze", beforeDir, "--until", "--json"],
        expected: /--until requires a value/,
      },
      {
        args: ["analyze", beforeDir, "--days", "0"],
        expected: /--days must be a positive integer/,
      },
      {
        args: ["analyze", beforeDir, "--days", "-5"],
        expected: /--days must be a positive integer/,
      },
      {
        args: ["analyze", beforeDir, "--days", "abc"],
        expected: /--days must be a positive integer/,
      },
      {
        args: ["analyze", beforeDir, "--days", "3651"],
        expected: /--days must be a positive integer/,
      },
      {
        args: ["analyze", beforeDir, "--days", "--json"],
        expected: /--days must be a positive integer/,
      },
      {
        args: ["analyze", beforeDir, "--days", "7", "--until", "2020-01-01"],
        expected: /--days window starts after --until/,
      },
      {
        args: ["compare", "--surfaces"],
        expected: /control characters/i,
        env: { ...process.env, GEMINI_HOME: `${emptyIsoGemini}\nevil` },
      },
    ];
    for (const tc of errorCases) {
      const res = spawnSync(process.execPath, [BENCHMARK_CLI, ...tc.args], {
        env: tc.env ?? process.env,
        encoding: "utf8",
      });
      assert.notEqual(res.status, 0, `expected failure for ${tc.args.join(" ")}`);
      assert.match(res.stderr, tc.expected, `unexpected stderr for ${tc.args.join(" ")}: ${res.stderr}`);
    }
  });

  it("captures EACCES/EPERM on unreadable transcript files/dirs and emits sandbox hints on stderr without breaking --json stdout", async () => {
    // 1. Cross-platform unit tests for formatSkippedFilesWarning & isPermissionDeniedSkipped
    assert.equal(formatSkippedFilesWarning([]), null);

    const corruptOnly: SkippedTranscriptFile[] = [
      { path: "/brain/s1/transcript.jsonl", reason: "corrupted JSONL (0 valid steps, 1 malformed line)" },
    ];
    assert.equal(isPermissionDeniedSkipped(corruptOnly[0]!), false);
    const corruptWarning = formatSkippedFilesWarning(corruptOnly);
    assert.ok(corruptWarning);
    assert.match(corruptWarning, /Warning: skipped 1 unreadable\/corrupted transcript file\(s\):/);
    assert.doesNotMatch(corruptWarning, /permission denied|sandbox/i);

    const eaccesOnly: SkippedTranscriptFile[] = [
      {
        path: "/brain/s2/transcript.jsonl",
        reason: "EACCES: permission denied, open '/brain/s2/transcript.jsonl'",
        code: "EACCES",
      },
    ];
    assert.equal(isPermissionDeniedSkipped(eaccesOnly[0]!), true);
    const eaccesWarning = formatSkippedFilesWarning(eaccesOnly);
    assert.ok(eaccesWarning);
    assert.match(
      eaccesWarning,
      /Hint: 1 skipped path\(s\) blocked by permission denied \(EACCES\) — check agent\/OS sandbox read access to the brain directory or run outside sandbox\./,
    );

    const mixedPerms: SkippedTranscriptFile[] = [
      {
        path: "/brain/s2/transcript.jsonl",
        reason: "EACCES: permission denied",
        code: "EACCES",
      },
      {
        path: "/brain/s3",
        reason: "EPERM: operation not permitted, scandir '/brain/s3'",
      },
      {
        path: "/brain/s4/transcript.jsonl",
        reason: "ENOENT: no such file or directory",
        code: "ENOENT",
      },
    ];
    assert.equal(isPermissionDeniedSkipped(mixedPerms[1]!), true);
    assert.equal(isPermissionDeniedSkipped(mixedPerms[2]!), false);
    const mixedWarning = formatSkippedFilesWarning(mixedPerms);
    assert.ok(mixedWarning);
    assert.match(
      mixedWarning,
      /Hint: 2 skipped path\(s\) blocked by permission denied \(EACCES\/EPERM\) — check agent\/OS sandbox read access to the brain directory or run outside sandbox\./,
    );

    // 2. End-to-end POSIX permission-denied transcript file & directory checks
    const canTestChmod =
      process.platform !== "win32" &&
      typeof process.getuid === "function" &&
      process.getuid() !== 0;
    if (!canTestChmod) return;

    const permRoot = path.join(tmpDir, "eacces-sandbox-suite");
    const goodDir = path.join(permRoot, "s-good");
    const lockedFileDir = path.join(permRoot, "s-locked-file");
    const lockedSubDir = path.join(permRoot, "s-locked-dir");
    const goodFile = path.join(goodDir, "transcript.jsonl");
    const lockedFile = path.join(lockedFileDir, "transcript.jsonl");
    const nestedInLockedDir = path.join(lockedSubDir, "transcript.jsonl");

    await fs.mkdir(goodDir, { recursive: true });
    await fs.mkdir(lockedFileDir, { recursive: true });
    await fs.mkdir(lockedSubDir, { recursive: true });

    const validSession = [
      JSON.stringify({ step_index: 0, type: "USER_INPUT", created_at: "2026-12-01T10:00:00Z" }),
      JSON.stringify({
        step_index: 1,
        type: "PLANNER_RESPONSE",
        created_at: "2026-12-01T10:00:02Z",
        input_tokens: 1000,
        output_tokens: 50,
      }),
    ].join("\n") + "\n";

    await fs.writeFile(goodFile, validSession, "utf8");
    await fs.writeFile(lockedFile, validSession, "utf8");
    await fs.writeFile(nestedInLockedDir, validSession, "utf8");

    await fs.chmod(lockedFile, 0o000);
    await fs.chmod(lockedSubDir, 0o000);
    try {
      // API captures both unreadable file and unreadable subdir with EACCES code
      const skipped: SkippedTranscriptFile[] = [];
      const metrics = await analyzePaths([permRoot], { skippedFiles: skipped });
      assert.equal(metrics.sessions, 1);
      assert.equal(skipped.length, 2);
      assert.ok(
        skipped.some((s) => s.path === lockedFile && s.code === "EACCES"),
        `Expected locked file EACCES in ${JSON.stringify(skipped)}`,
      );
      assert.ok(
        skipped.some((s) => s.path === lockedSubDir && s.code === "EACCES"),
        `Expected locked dir EACCES in ${JSON.stringify(skipped)}`,
      );

      // CLI emits sandbox hint on stderr while preserving pure valid --json stdout
      const cliRes = spawnSync(process.execPath, [BENCHMARK_CLI, "analyze", permRoot, "--json"], {
        encoding: "utf8",
      });
      assert.equal(cliRes.status, 0, cliRes.stderr);
      const parsedJson = JSON.parse(cliRes.stdout) as { sessions: number };
      assert.equal(parsedJson.sessions, 1);
      assert.match(cliRes.stderr, /Warning: skipped 2 unreadable\/corrupted transcript file\(s\):/);
      assert.match(
        cliRes.stderr,
        /Hint: 2 skipped path\(s\) blocked by permission denied \(EACCES\) — check agent\/OS sandbox read access to the brain directory or run outside sandbox\./,
      );

      // Explicit target behind an unreadable parent reports permission denied (not "does not exist")
      const directDenied = spawnSync(
        process.execPath,
        [BENCHMARK_CLI, "analyze", nestedInLockedDir, "--json"],
        { encoding: "utf8" },
      );
      assert.notEqual(directDenied.status, 0);
      assert.equal(directDenied.stdout, "");
      assert.match(directDenied.stderr, /Error: permission denied \(EACCES\)/);
      assert.match(directDenied.stderr, /sandbox/i);
    } finally {
      await fs.chmod(lockedSubDir, 0o755).catch(() => {});
      await fs.chmod(lockedFile, 0o644).catch(() => {});
    }
  });

  it("evaluates dual-condition volume+rate actionable diagnostics without false-positive alerts (#171, Refs #169)", () => {
    const base: BenchmarkMetrics = analyzeTranscriptSessions([]);

    // 1. Converged healthy high-volume slice (20/137 = 14.6%) emits 0 warnings; low-volume (2/2 = 100%) emits 0 warnings
    assert.deepEqual(
      evaluateBenchmarkDiagnostics({
        ...base,
        sessions: 10,
        editFileCalls: 137,
        redundantSameTurnEditFileCalls: 20,
      }),
      [],
    );
    assert.deepEqual(
      evaluateBenchmarkDiagnostics({
        ...base,
        sessions: 2,
        editFileCalls: 2,
        redundantSameTurnEditFileCalls: 2,
      }),
      [],
    );
    // Boundary hit: 3/12 (25.0%) triggers redundant-edit-file
    const editHit = evaluateBenchmarkDiagnostics({
      ...base,
      sessions: 5,
      editFileCalls: 12,
      redundantSameTurnEditFileCalls: 3,
    });
    assert.deepEqual(editHit.map((d) => d.code), ["redundant-edit-file"]);

    // 2. run_checks readonly-info full-mode calls never trigger build-test overuse warning
    assert.deepEqual(
      evaluateBenchmarkDiagnostics({
        ...base,
        sessions: 5,
        agyFastToolCalls: { ...base.agyFastToolCalls, run_checks: 10 },
        runChecksFullModeCalls: 10,
        runChecksFullModeReadonlyCalls: 10,
        runChecksFullModeBuildTestCalls: 0,
      }),
      [],
    );
    // 4/10 build-test full-mode + 5/10 single-command triggers both run_checks warnings
    const rcHit = evaluateBenchmarkDiagnostics({
      ...base,
      sessions: 5,
      agyFastToolCalls: { ...base.agyFastToolCalls, run_checks: 10 },
      runChecksFullModeCalls: 4,
      runChecksFullModeBuildTestCalls: 4,
      runChecksSingleCommandCalls: 5,
    });
    assert.deepEqual(
      rcHit.map((d) => d.code),
      ["run-checks-full-overuse", "run-checks-single-cmd"],
    );

    // 3. Swarm coverage dual-condition boundary: 2 sessions (1/2 = 50% and 0/2) stay quiet; 1/3 triggers; 2/3 stays quiet
    assert.deepEqual(
      evaluateBenchmarkDiagnostics({
        ...base,
        swarmWorkerSessions: 2,
        swarmWorkerSessionsWithAgyFast: 0,
      }),
      [],
    );
    assert.deepEqual(
      evaluateBenchmarkDiagnostics({
        ...base,
        swarmWorkerSessions: 3,
        swarmWorkerSessionsWithAgyFast: 2,
      }),
      [],
    );
    const swarmHit = evaluateBenchmarkDiagnostics({
      ...base,
      swarmWorkerSessions: 3,
      swarmWorkerSessionsWithAgyFast: 1,
    });
    assert.deepEqual(swarmHit.map((d) => d.code), ["swarm-low-coverage"]);

    // 4. Markdown formatters omit Actionable Diagnostics when healthy and render it only when triggered
    const healthyMd = formatMetricsMarkdown({ ...base, sessions: 1, editFileCalls: 10, redundantSameTurnEditFileCalls: 1 });
    assert.doesNotMatch(healthyMd, /## Actionable Diagnostics/);
    assert.equal(formatDiagnosticsMarkdown([]), "");

    const noisyMetrics: BenchmarkMetrics = {
      ...base,
      sessions: 5,
      editFileCalls: 12,
      redundantSameTurnEditFileCalls: 3,
      swarmWorkerSessions: 4,
      swarmWorkerSessionsWithAgyFast: 1,
    };
    const noisyMd = formatMetricsMarkdown(noisyMetrics);
    assert.match(noisyMd, /## Actionable Diagnostics/);
    assert.match(noisyMd, /- \[warn\] Redundant same-turn edit_file calls: 3\/12 \(25\.0%\)/);
    assert.match(noisyMd, /- \[warn\] Swarm worker agy-fast coverage is 1\/4 \(25\.0%\)/);

    const healthySplitMd = formatUsageSplitMarkdown({
      overall: {
        ...base,
        sessions: 6,
        editFileCalls: 12,
        redundantSameTurnEditFileCalls: 3,
        swarmWorkerSessions: 4,
        swarmWorkerSessionsWithAgyFast: 3,
      },
      withAgyFast: {
        ...base,
        sessions: 4,
        editFileCalls: 10,
        redundantSameTurnEditFileCalls: 1,
        swarmWorkerSessions: 3,
        swarmWorkerSessionsWithAgyFast: 3,
      },
      withoutAgyFast: {
        ...base,
        sessions: 2,
        editFileCalls: 2,
        redundantSameTurnEditFileCalls: 2,
        swarmWorkerSessions: 1,
        swarmWorkerSessionsWithAgyFast: 0,
      },
    });
    assert.doesNotMatch(healthySplitMd, /## Actionable Diagnostics/);

    // In real usage splits, withAgyFast always has 100% swarm coverage inside its own bucket;
    // swarm-low-coverage must evaluate against `overall` while tool hygiene evaluates on `withAgyFast`.
    const realisticLowSwarmSplitMd = formatUsageSplitMarkdown({
      overall: {
        ...base,
        sessions: 5,
        editFileCalls: 10,
        redundantSameTurnEditFileCalls: 1,
        swarmWorkerSessions: 4,
        swarmWorkerSessionsWithAgyFast: 1,
      },
      withAgyFast: {
        ...base,
        sessions: 2,
        editFileCalls: 10,
        redundantSameTurnEditFileCalls: 1,
        swarmWorkerSessions: 1,
        swarmWorkerSessionsWithAgyFast: 1,
      },
      withoutAgyFast: {
        ...base,
        sessions: 3,
        swarmWorkerSessions: 3,
        swarmWorkerSessionsWithAgyFast: 0,
      },
    });
    assert.match(realisticLowSwarmSplitMd, /## Actionable Diagnostics/);
    assert.match(
      realisticLowSwarmSplitMd,
      /- \[warn\] Swarm worker agy-fast coverage is 1\/4 \(25\.0%\)/,
    );
    assert.doesNotMatch(realisticLowSwarmSplitMd, /- \[warn\] Redundant same-turn edit_file/);

    const noisySplitMd = formatUsageSplitMarkdown({
      overall: noisyMetrics,
      withAgyFast: noisyMetrics,
      withoutAgyFast: { ...base, sessions: 1 },
    });
    assert.match(noisySplitMd, /## Actionable Diagnostics/);
  });
});

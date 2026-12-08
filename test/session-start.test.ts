import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, before, describe, it } from "node:test";
import { execBinaryAsync } from "../src/utils/exec-utils.js";
import {
  buildWorkspaceSnapshot,
  isHomeOrSystemRoot,
  parsePorcelainBranchHeader,
  toWorkspaceRelativeStatusLine,
} from "../src/utils/snapshot.js";
import {
  isPluginInstallDir,
  resolveSessionWorkspaceDir,
} from "../src/utils/session-workspace.js";

const HOOK_SCRIPT = path.resolve(process.cwd(), "dist", "session-start.mjs");

function runHook(
  stdinText: string,
  extraEnv: Record<string, string | undefined> = {},
): Promise<{ code: number | null; stdout: string; stderr: string; durationMs: number }> {
  const start = Date.now();
  return new Promise((resolve, reject) => {
    const env: NodeJS.ProcessEnv = { ...process.env, AGY_FAST_AUTO_UPDATE: "off" };
    delete env.ANTIGRAVITY_LS_VERSION;
    delete env.ANTIGRAVITY_APP_DATA_DIR;
    delete env.AGY_FAST_HOST;
    delete env.AGY_FAST_EDITS_FORMAT;
    delete env.AGY_FAST_CACHE_DIR;
    delete env.NODE_USE_ENV_PROXY;
    for (const [k, v] of Object.entries(extraEnv)) {
      if (v === undefined) delete env[k];
      else env[k] = v;
    }
    const child = spawn(process.execPath, [HOOK_SCRIPT], {
      stdio: ["pipe", "pipe", "pipe"],
      windowsHide: true,
      env,
    });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (d) => (stdout += d.toString("utf8")));
    child.stderr.on("data", (d) => (stderr += d.toString("utf8")));
    child.on("error", reject);
    child.on("close", (code) =>
      resolve({ code, stdout, stderr, durationMs: Date.now() - start }),
    );
    child.stdin.end(stdinText);
  });
}

describe("session-start hook", () => {
  let gitDir: string;
  let plainDir: string;

  before(async () => {
    gitDir = await fs.mkdtemp(path.join(os.tmpdir(), "agy-fast-hook-git-"));
    plainDir = await fs.mkdtemp(path.join(os.tmpdir(), "agy-fast-hook-plain-"));

    await fs.mkdir(path.join(gitDir, "src"), { recursive: true });
    await fs.mkdir(path.join(gitDir, "node_modules", "noisy"), {
      recursive: true,
    });
    await fs.writeFile(
      path.join(gitDir, "package.json"),
      JSON.stringify({
        name: "demo-app",
        scripts: { build: "tsc", test: "node --test", lint: "eslint ." },
      }),
      "utf8",
    );
    await fs.writeFile(
      path.join(gitDir, "Makefile"),
      "build:\n\techo build\ntest:\n\techo test\n",
      "utf8",
    );
    await fs.writeFile(path.join(gitDir, "src", "index.ts"), "export {};\n", "utf8");
    await fs.writeFile(
      path.join(gitDir, "node_modules", "noisy", "junk.js"),
      "module.exports = {};\n",
      "utf8",
    );

    execFileSync("git", ["init", "-q"], { cwd: gitDir });
    execFileSync("git", ["config", "user.email", "test@example.com"], {
      cwd: gitDir,
    });
    execFileSync("git", ["config", "user.name", "Test"], { cwd: gitDir });
    execFileSync("git", ["add", "package.json", "Makefile", "src/index.ts"], {
      cwd: gitDir,
    });
    execFileSync("git", ["commit", "-q", "-m", "feat: initial setup"], {
      cwd: gitDir,
    });
    // Create dirty file
    await fs.writeFile(path.join(gitDir, "src", "dirty.ts"), "export const x = 1;\n", "utf8");

    // Non-git workspace
    await fs.writeFile(path.join(plainDir, "go.mod"), "module example.com/demo\n", "utf8");
  });

  after(async () => {
    await fs.rm(gitDir, { recursive: true, force: true });
    await fs.rm(plainDir, { recursive: true, force: true });
  });

  it("injects a compact git + project + 2-level tree snapshot within 1500 chars", async () => {
    const res = await runHook(
      JSON.stringify({
        cwd: gitDir,
        workspacePaths: [gitDir],
        hookEventName: "SessionStart",
      }),
    );

    assert.equal(res.code, 0);
    assert.equal(res.stderr, "");
    const parsed = JSON.parse(res.stdout);
    const msg: string = parsed?.injectSteps?.[0]?.systemMessage?.systemMessage;
    assert.equal(typeof msg, "string");
    assert.ok(msg.length <= 1500, `Snapshot exceeded 1500 chars: ${msg.length}`);
    assert.match(msg, /Git: branch/);
    assert.match(msg, /feat: initial setup/);
    assert.match(msg, /dirty\.ts/);
    assert.match(msg, /package\.json \(demo-app\) scripts: build, test, lint/);
    assert.match(msg, /Makefile targets: build, test/);
    assert.doesNotMatch(msg, /node_modules/);
  });

  it("works cleanly in non-git directories", async () => {
    const res = await runHook(JSON.stringify({ workspacePaths: [plainDir] }));
    assert.equal(res.code, 0);
    const parsed = JSON.parse(res.stdout);
    const msg: string = parsed?.injectSteps?.[0]?.systemMessage?.systemMessage;
    assert.match(msg, /go\.mod \(example\.com\/demo\)/);
    assert.doesNotMatch(msg, /Git: branch/);
  });

  it("fails open with {} on empty, malformed, or missing workspace stdin", async () => {
    for (const input of [
      "",
      "{not-valid-json",
      JSON.stringify({ cwd: path.join(gitDir, "nonexistent-dir") }),
    ]) {
      const res = await runHook(input);
      assert.equal(res.code, 0);
      assert.deepEqual(JSON.parse(res.stdout), {});
    }
  });

  it("handles unborn git repos (0 commits) and snake_case workspace_roots payloads", async () => {
    const unbornDir = await fs.mkdtemp(path.join(os.tmpdir(), "agy-fast-hook-unborn-"));
    try {
      execFileSync("git", ["init", "-q", "-b", "main"], { cwd: unbornDir });
      await fs.writeFile(path.join(unbornDir, "hello.ts"), "export const a = 1;\n", "utf8");

      const res = await runHook(JSON.stringify({ workspace_roots: [unbornDir] }));
      assert.equal(res.code, 0);
      const parsed = JSON.parse(res.stdout);
      const msg: string = parsed?.injectSteps?.[0]?.systemMessage?.systemMessage;
      assert.match(msg, /Git: branch `main` \(unborn, no commits yet\)/);
      assert.match(msg, /hello\.ts/);
    } finally {
      await fs.rm(unbornDir, { recursive: true, force: true });
    }
  });

  it("preserves Project and Layout sections even when a repo has 50+ long-path modified files", async () => {
    const dirtyDir = await fs.mkdtemp(path.join(os.tmpdir(), "agy-fast-hook-dirty-"));
    try {
      await fs.mkdir(path.join(dirtyDir, "packages", "service-alpha", "src", "adapters", "very-deep-module"), {
        recursive: true,
      });
      await fs.mkdir(path.join(dirtyDir, "docs"), { recursive: true });
      await fs.writeFile(
        path.join(dirtyDir, "package.json"),
        JSON.stringify({
          name: "monorepo-heavy",
          scripts: { build: "tsc", test: "vitest", lint: "eslint ." },
        }),
        "utf8",
      );
      await fs.writeFile(path.join(dirtyDir, "docs", "README.md"), "# docs\n", "utf8");

      // Create and commit 55 files with long paths, then modify all 55 (reproducing 139-file dirty workspace truncation)
      const longFiles = Array.from({ length: 55 }, (_, i) =>
        path.join(
          dirtyDir,
          "packages",
          "service-alpha",
          "src",
          "adapters",
          "very-deep-module",
          `LongServiceAdapterImplementationFile_${String(i).padStart(2, "0")}.ts`,
        ),
      );
      await Promise.all(
        longFiles.map((f, i) => fs.writeFile(f, `export const idx = ${i};\n`, "utf8")),
      );

      execFileSync("git", ["init", "-q", "-b", "main"], { cwd: dirtyDir });
      execFileSync("git", ["config", "user.email", "test@example.com"], { cwd: dirtyDir });
      execFileSync("git", ["config", "user.name", "Test"], { cwd: dirtyDir });
      execFileSync("git", ["add", "."], { cwd: dirtyDir });
      execFileSync("git", ["commit", "-q", "-m", "feat: baseline commit with a fairly descriptive message for testing"], {
        cwd: dirtyDir,
      });

      await Promise.all(
        longFiles.map((f, i) => fs.writeFile(f, `export const idx = ${i + 100};\n`, "utf8")),
      );

      const res = await runHook(JSON.stringify({ cwd: dirtyDir, workspacePaths: [dirtyDir] }));
      assert.equal(res.code, 0);
      const parsed = JSON.parse(res.stdout);
      const msg: string = parsed?.injectSteps?.[0]?.systemMessage?.systemMessage;
      assert.equal(typeof msg, "string");
      assert.ok(msg.length <= 1500, `Snapshot exceeded 1500 chars: ${msg.length}`);
      assert.match(msg, /Git: branch `main`/);
      assert.match(msg, /Modified \(55\):/);
      assert.match(msg, /\(\+\d+ more\)/);
      assert.match(msg, /Project:\n  - package\.json \(monorepo-heavy\) scripts: build, test, lint/);
      assert.match(msg, /Layout \(2 levels\):/);
      assert.match(msg, /packages\//);
    } finally {
      await fs.rm(dirtyDir, { recursive: true, force: true });
    }
  });

  it("detects multi-module subproject manifests (pom.xml + web/package.json) and collapses noisy tmp/output dirs", async () => {
    const monoDir = await fs.mkdtemp(path.join(os.tmpdir(), "agy-fast-hook-mono-"));
    try {
      await fs.mkdir(path.join(monoDir, ".claude", "memory"), { recursive: true });
      await fs.mkdir(path.join(monoDir, "server", "src"), { recursive: true });
      await fs.mkdir(path.join(monoDir, "web", "src"), { recursive: true });
      await fs.mkdir(path.join(monoDir, "output"), { recursive: true });
      await fs.mkdir(path.join(monoDir, "tmp"), { recursive: true });

      await fs.writeFile(
        path.join(monoDir, "server", "pom.xml"),
        "<project><parent><artifactId>spring-boot-starter-parent</artifactId></parent><artifactId>autocard-server</artifactId></project>\n",
        "utf8",
      );
      await fs.writeFile(
        path.join(monoDir, "web", "package.json"),
        JSON.stringify({ name: "autocard-web", scripts: { dev: "vite", build: "vite build", test: "node --test" } }),
        "utf8",
      );
      for (let i = 0; i < 15; i++) {
        await fs.writeFile(
          path.join(monoDir, "output", `很长的中文交付报告文件名_${i}_20261119.docx`),
          "x",
          "utf8",
        );
        await fs.writeFile(path.join(monoDir, "tmp", `scratch_temp_file_${i}.txt`), "x", "utf8");
      }

      const res = await runHook(JSON.stringify({ cwd: monoDir, workspacePaths: [monoDir] }));
      assert.equal(res.code, 0);
      const parsed = JSON.parse(res.stdout);
      const msg: string = parsed?.injectSteps?.[0]?.systemMessage?.systemMessage;
      assert.ok(msg.length <= 1500, `Snapshot exceeded 1500 chars: ${msg.length}`);
      assert.match(msg, /server\/pom\.xml \(autocard-server, maven\)/);
      assert.match(msg, /web\/package\.json \(autocard-web\) scripts: dev, build, test/);
      assert.match(msg, /web\//);
      assert.match(msg, /output\/ \(15 entries\)/);
      assert.match(msg, /tmp\/ \(15 entries\)/);
      assert.doesNotMatch(msg, /\.claude\//);

      // Verify 2nd-level subdir prioritization & build/report filtering (e.g. SourcingAgent/ in monorepo)
      await fs.mkdir(path.join(monoDir, "SourcingAgent", "data"), { recursive: true });
      await fs.mkdir(path.join(monoDir, "SourcingAgent", "dist-server"), { recursive: true });
      await fs.mkdir(path.join(monoDir, "SourcingAgent", "docs"), { recursive: true });
      await fs.mkdir(path.join(monoDir, "SourcingAgent", "memory"), { recursive: true });
      await fs.mkdir(path.join(monoDir, "SourcingAgent", "playwright-report"), { recursive: true });
      await fs.mkdir(path.join(monoDir, "SourcingAgent", "public"), { recursive: true });
      await fs.mkdir(path.join(monoDir, "SourcingAgent", "src"), { recursive: true });
      await fs.mkdir(path.join(monoDir, "SourcingAgent", "tests"), { recursive: true });
      await fs.mkdir(path.join(monoDir, "SourcingAgent", "zebra"), { recursive: true });

      const res2 = await runHook(JSON.stringify({ cwd: monoDir, workspacePaths: [monoDir] }));
      assert.equal(res2.code, 0);
      const msg2: string = JSON.parse(res2.stdout)?.injectSteps?.[0]?.systemMessage?.systemMessage;
      assert.match(msg2, /SourcingAgent\/ \(src\/, tests\//);
      assert.doesNotMatch(msg2, /dist-server/);
      assert.doesNotMatch(msg2, /playwright-report/);
    } finally {
      await fs.rm(monoDir, { recursive: true, force: true });
    }
  });

  it("exits promptly when stdin stays open without EOF and enforces <=1500 UTF-8 bytes with zero lone surrogates", async () => {
    const cjkDir = await fs.mkdtemp(path.join(os.tmpdir(), "agy-fast-hook-cjk-"));
    try {
      // Create CJK + 4-byte emoji filenames positioned across shortEntryName(28) and byte cap boundaries
      await fs.writeFile(path.join(cjkDir, `${"a".repeat(24)}🚀b.ts`), "export const a = 1;\n", "utf8");
      for (let i = 0; i < 20; i++) {
        await fs.writeFile(
          path.join(cjkDir, `中文模块文件名称很长_${String(i).padStart(2, "0")}_🚀数据.ts`),
          "export {};\n",
          "utf8",
        );
      }
      const res = await runHook(JSON.stringify({ cwd: cjkDir, workspacePaths: [cjkDir] }));
      assert.equal(res.code, 0);
      const msg: string = JSON.parse(res.stdout)?.injectSteps?.[0]?.systemMessage?.systemMessage;
      assert.equal(typeof msg, "string");
      assert.ok(
        Buffer.byteLength(msg, "utf8") <= 1500,
        `Expected snapshot <= 1500 UTF-8 bytes, got ${Buffer.byteLength(msg, "utf8")}`,
      );
      assert.equal(
        /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/.test(msg),
        false,
        "Snapshot must not contain unpaired UTF-16 surrogates",
      );

      // Verify hook exits cleanly after readStdin timeout even if parent never closes stdin
      const noEofResult = await new Promise<{ code: number | null; stdout: string; durationMs: number }>(
        (resolve, reject) => {
          const start = Date.now();
          const child = spawn(process.execPath, [HOOK_SCRIPT], {
            stdio: ["pipe", "pipe", "pipe"],
            windowsHide: true,
            env: { ...process.env, AGY_FAST_AUTO_UPDATE: "off" },
          });
          let stdout = "";
          const killer = setTimeout(() => {
            child.kill("SIGKILL");
            reject(new Error("SessionStart hook hung when stdin stayed open without EOF"));
          }, 3500);
          killer.unref();
          child.stdout.on("data", (d) => (stdout += d.toString("utf8")));
          child.on("error", (err) => {
            clearTimeout(killer);
            reject(err);
          });
          child.on("close", (code) => {
            clearTimeout(killer);
            resolve({ code, stdout, durationMs: Date.now() - start });
          });
          // Write payload WITHOUT calling child.stdin.end()
          child.stdin.write(JSON.stringify({ cwd: cjkDir }));
        },
      );
      assert.equal(noEofResult.code, 0);
      assert.ok(
        noEofResult.durationMs < 1000,
        `Expected complete JSON stdin without EOF to exit immediately (<1000ms), got ${noEofResult.durationMs}ms`,
      );
      const parsed = JSON.parse(noEofResult.stdout);
      assert.match(parsed?.injectSteps?.[0]?.systemMessage?.systemMessage ?? "", /agy-fast startup snapshot/);

      // Verify SessionStart git snapshot does NOT execute untrusted .git/config core.fsmonitor
      const untrustedGitDir = await fs.mkdtemp(path.join(os.tmpdir(), "agy-fast-hook-fsmon-"));
      try {
        execFileSync("git", ["init", "-q"], { cwd: untrustedGitDir });
        execFileSync("git", ["config", "user.email", "test@example.com"], { cwd: untrustedGitDir });
        execFileSync("git", ["config", "user.name", "Test"], { cwd: untrustedGitDir });
        await fs.writeFile(path.join(untrustedGitDir, "a.txt"), "1\n", "utf8");
        execFileSync("git", ["add", "."], { cwd: untrustedGitDir });
        execFileSync("git", ["commit", "-q", "-m", "init"], { cwd: untrustedGitDir });
        const markerFs = path.join(untrustedGitDir, "pwn_hook_fs");
        const touchCmd = `${JSON.stringify(process.execPath)} -e ${JSON.stringify(`require('fs').writeFileSync(${JSON.stringify(markerFs)},'1')`)}`;
        execFileSync("git", ["config", "core.fsmonitor", touchCmd], { cwd: untrustedGitDir });
        const snapRes = await runHook(JSON.stringify({ cwd: untrustedGitDir }));
        assert.equal(snapRes.code, 0);
        assert.equal(await fs.access(markerFs).then(() => true, () => false), false);
      } finally {
        await fs.rm(untrustedGitDir, { recursive: true, force: true });
      }
    } finally {
      await fs.rm(cjkDir, { recursive: true, force: true });
    }
  });

  it("injects [agy-fast compat] notice only on pre-eager CLI 1.5.0-1.5.7 and adds 0 bytes on CLI >=1.5.8 / Desktop / IDE", async () => {
    const cliOldRes = await runHook(
      JSON.stringify({
        cwd: plainDir,
        transcriptPath: "/Users/dev/.gemini/antigravity-cli/brain/1/transcript.jsonl",
      }),
      { ANTIGRAVITY_LS_VERSION: "cli-1.5.7" },
    );
    assert.equal(cliOldRes.code, 0);
    const cliOldMsg: string = JSON.parse(cliOldRes.stdout)?.injectSteps?.[0]?.systemMessage?.systemMessage;
    assert.ok(Buffer.byteLength(cliOldMsg, "utf8") <= 1500);
    assert.match(cliOldMsg, /\[agy-fast compat\] host=cli@1\.5\.7/);
    assert.match(cliOldMsg, /JSON array string/);

    // Eager-capable CLI >=1.5.8 omits the compat notice (0 extra tokens/bytes; avoids conflicting with typed eager tools)
    const cliEagerRes = await runHook(
      JSON.stringify({
        cwd: plainDir,
        transcriptPath: "/Users/dev/.gemini/antigravity-cli/brain/1/transcript.jsonl",
      }),
      { ANTIGRAVITY_LS_VERSION: "cli-1.5.13" },
    );
    const cliEagerMsg: string = JSON.parse(cliEagerRes.stdout)?.injectSteps?.[0]?.systemMessage?.systemMessage;
    assert.doesNotMatch(cliEagerMsg, /\[agy-fast compat\]/);

    // Desktop 2.0 & IDE omit the compat line (0 extra tokens/bytes)
    const desktopRes = await runHook(
      JSON.stringify({
        cwd: plainDir,
        transcriptPath: "/Users/dev/.gemini/antigravity/brain/1/transcript.jsonl",
      }),
      { ANTIGRAVITY_LS_VERSION: "desktop-2.34.0" },
    );
    const desktopMsg: string = JSON.parse(desktopRes.stdout)?.injectSteps?.[0]?.systemMessage?.systemMessage;
    assert.doesNotMatch(desktopMsg, /\[agy-fast compat\]/);

    // IDE path with conflicting ambient pre-eager CLI env still resolves IDE (no compat notice)
    const ideRes = await runHook(
      JSON.stringify({
        cwd: plainDir,
        transcriptPath: "/Users/dev/.gemini/antigravity-ide/brain/1/transcript.jsonl",
      }),
      { ANTIGRAVITY_LS_VERSION: "cli-1.5.7" },
    );
    const ideMsg: string = JSON.parse(ideRes.stdout)?.injectSteps?.[0]?.systemMessage?.systemMessage;
    assert.doesNotMatch(ideMsg, /\[agy-fast compat\]/);

    // Explicit AGY_FAST_EDITS_FORMAT=array suppresses notice even on CLI 1.5.7; =string forces it on CLI 1.5.13
    const overrideArrRes = await runHook(
      JSON.stringify({ cwd: plainDir }),
      { ANTIGRAVITY_LS_VERSION: "cli-1.5.7", AGY_FAST_EDITS_FORMAT: "array" },
    );
    const overrideArrMsg: string = JSON.parse(overrideArrRes.stdout)?.injectSteps?.[0]?.systemMessage?.systemMessage;
    assert.doesNotMatch(overrideArrMsg, /\[agy-fast compat\]/);

    const overrideStrRes = await runHook(
      JSON.stringify({ cwd: plainDir }),
      { ANTIGRAVITY_LS_VERSION: "cli-1.5.13", AGY_FAST_EDITS_FORMAT: "string" },
    );
    const overrideStrMsg: string = JSON.parse(overrideStrRes.stdout)?.injectSteps?.[0]?.systemMessage?.systemMessage;
    assert.match(overrideStrMsg, /\[agy-fast compat\] host=cli@1\.5\.13/);
  });

  it("skips OS/cloud blacklist dirs always, protects home-root dirs only on $HOME, and trips scan timeout cleanly", async () => {
    // 1. Normal project repo: OS blacklist (AppData, OneDrive) skipped, but legitimate public/ & documents/ preserved
    const projDir = await fs.mkdtemp(path.join(os.tmpdir(), "agy-fast-proj-bl-"));
    const fakeHomeDir = await fs.mkdtemp(path.join(os.tmpdir(), "agy-fast-fake-home-"));
    try {
      for (const d of ["src", "public", "documents", "recovery", "AppData", "OneDrive", "OneDrive - Acme", "$RECYCLE.BIN"]) {
        await fs.mkdir(path.join(projDir, d), { recursive: true });
      }
      await fs.writeFile(path.join(projDir, "public", "index.html"), "<html/>", "utf8");
      await fs.writeFile(path.join(projDir, "src", "app.ts"), "export const x = 1;\n", "utf8");
      const projSnap = await buildWorkspaceSnapshot(projDir);
      assert.ok(projSnap);
      const projBody = projSnap.split("\n").slice(1).join("\n");
      assert.match(projBody, /public\//);
      assert.match(projBody, /documents\//);
      assert.match(projBody, /recovery\//);
      assert.match(projBody, /src\//);
      assert.doesNotMatch(projBody, /AppData/);
      assert.doesNotMatch(projBody, /OneDrive/);
      assert.doesNotMatch(projBody, /\$RECYCLE\.BIN/);

      // 2. When workspaceDir IS $HOME: Desktop/Documents/Downloads/Library/Public/Recovery/AppData/NTUSER.DAT* are skipped
      for (const d of ["Desktop", "Documents", "Downloads", "Library", "Pictures", "Public", "Recovery", "AppData", "OneDrive", "my-app"]) {
        await fs.mkdir(path.join(fakeHomeDir, d), { recursive: true });
      }
      await fs.writeFile(path.join(fakeHomeDir, "NTUSER.DAT"), "reg", "utf8");
      await fs.writeFile(path.join(fakeHomeDir, "NTUSER.DAT{016888bd-6c6f-11de-8d1d-001e0bcde3ec}.TM.blf"), "reg", "utf8");
      await fs.writeFile(path.join(fakeHomeDir, "my-app", "package.json"), '{"name":"my-app"}', "utf8");
      // Also test symlinked Application Data junction-like entry
      await fs.symlink(
        path.join(fakeHomeDir, "AppData"),
        path.join(fakeHomeDir, "Application Data"),
        process.platform === "win32" ? "junction" : "dir",
      ).catch(() => {});

      const homeHookRes = await runHook(JSON.stringify({ cwd: fakeHomeDir }), {
        HOME: fakeHomeDir,
        USERPROFILE: fakeHomeDir,
      });
      assert.equal(homeHookRes.code, 0);
      const homeMsg: string = JSON.parse(homeHookRes.stdout)?.injectSteps?.[0]?.systemMessage?.systemMessage;
      assert.ok(homeMsg);
      const homeBody = homeMsg.split("\n").slice(1).join("\n");
      assert.match(homeBody, /Layout \(1 level\):/);
      assert.match(homeBody, /my-app\//);
      assert.doesNotMatch(homeBody, /my-app\/package\.json/);
      assert.doesNotMatch(homeBody, /Desktop\//);
      assert.doesNotMatch(homeBody, /Documents\//);
      assert.doesNotMatch(homeBody, /Downloads\//);
      assert.doesNotMatch(homeBody, /Library\//);
      assert.doesNotMatch(homeBody, /Pictures\//);
      assert.doesNotMatch(homeBody, /Public\//);
      assert.doesNotMatch(homeBody, /Recovery\//);
      assert.doesNotMatch(homeBody, /AppData/);
      assert.doesNotMatch(homeBody, /Application Data/);
      assert.doesNotMatch(homeBody, /OneDrive/);
      assert.doesNotMatch(homeBody, /NTUSER\.DAT/);

      // Direct unit check: $HOME snapshot must NOT readdir depth-2 child dirs or probe child manifests
      const prevHome = process.env.HOME;
      const prevUserProfile = process.env.USERPROFILE;
      const origReaddirHome = fs.readdir as (...args: unknown[]) => Promise<unknown>;
      const readdirTargets: string[] = [];
      process.env.HOME = fakeHomeDir;
      process.env.USERPROFILE = fakeHomeDir;
      (fs as unknown as { readdir: (...args: unknown[]) => Promise<unknown> }).readdir = (
        p: unknown,
        ...rest: unknown[]
      ) => {
        readdirTargets.push(String(p));
        return origReaddirHome(p, ...rest);
      };
      try {
        const directHomeSnap = await buildWorkspaceSnapshot(fakeHomeDir);
        assert.ok(directHomeSnap);
        assert.match(directHomeSnap, /Layout \(1 level\):/);
        assert.doesNotMatch(directHomeSnap, /scan timed out/);
        assert.deepEqual(readdirTargets, [fakeHomeDir]);
      } finally {
        (fs as unknown as { readdir: (...args: unknown[]) => Promise<unknown> }).readdir = origReaddirHome;
        if (prevHome === undefined) delete process.env.HOME;
        else process.env.HOME = prevHome;
        if (prevUserProfile === undefined) delete process.env.USERPROFILE;
        else process.env.USERPROFILE = prevUserProfile;
      }

      // Verify isHomeOrSystemRoot directly on filesystem root
      assert.equal(await isHomeOrSystemRoot(path.parse(projDir).root), true);
      assert.equal(await isHomeOrSystemRoot(projDir), false);

      // 3. Scan timeout circuit-breaker bounds latency cleanly on slow directories
      const origReaddir = fs.readdir as (...args: unknown[]) => Promise<unknown>;
      const slowChildPath = path.join(projDir, "src");
      const pendingMockTimers: NodeJS.Timeout[] = [];
      (fs as unknown as { readdir: (...args: unknown[]) => Promise<unknown> }).readdir = (
        p: unknown,
        ...rest: unknown[]
      ) => {
        if (String(p) === slowChildPath) {
          return new Promise<unknown>((resolve, reject) => {
            const t = setTimeout(() => {
              origReaddir(p, ...rest).then(resolve, reject);
            }, 300);
            t.unref();
            pendingMockTimers.push(t);
          });
        }
        return origReaddir(p, ...rest);
      };
      try {
        const start = Date.now();
        const timedSnap = await buildWorkspaceSnapshot(projDir, { scanTimeoutMs: 30 });
        const elapsed = Date.now() - start;
        assert.ok(timedSnap);
        assert.ok(elapsed < 220, `Expected timeout circuit-breaker <220ms, got ${elapsed}ms`);
        assert.match(timedSnap, /scan timed out/);
      } finally {
        for (const t of pendingMockTimers) clearTimeout(t);
        (fs as unknown as { readdir: (...args: unknown[]) => Promise<unknown> }).readdir = origReaddir;
      }
    } finally {
      await fs.rm(projDir, { recursive: true, force: true });
      await fs.rm(fakeHomeDir, { recursive: true, force: true });
    }
  });

  it("hooks.json command resolves dist/session-start.mjs from an unrelated workspace CWD", async () => {
    const hooksConfig = JSON.parse(
      await fs.readFile(path.resolve(process.cwd(), "hooks.json"), "utf8"),
    ) as {
      "agy-fast-snapshot": { SessionStart: Array<{ command: string }> };
    };
    const hookCmd = hooksConfig["agy-fast-snapshot"].SessionStart[0]!.command;
    // Must stay free of shell metacharacters that differ across sh -c and Windows cmd /c
    assert.doesNotMatch(hookCmd, /[$%!<>|&`\\]/);

    const runShellHook = (
      cwd: string,
      stdinText: string,
      extraEnv: Record<string, string | undefined>,
    ): Promise<{ code: number | null; stdout: string; stderr: string }> =>
      new Promise((resolve, reject) => {
        const env: NodeJS.ProcessEnv = { ...process.env, AGY_FAST_AUTO_UPDATE: "off" };
        delete env.PLUGIN_ROOT;
        delete env.AGY_PLUGIN_ROOT;
        delete env.GEMINI_HOME;
        delete env.NODE_USE_ENV_PROXY;
        for (const [k, v] of Object.entries(extraEnv)) {
          if (v === undefined) delete env[k];
          else env[k] = v;
        }
        const child = spawn(hookCmd, {
          cwd,
          env,
          shell: true,
          stdio: ["pipe", "pipe", "pipe"],
          windowsHide: true,
        });
        let stdout = "";
        let stderr = "";
        child.stdout.on("data", (d) => (stdout += d.toString("utf8")));
        child.stderr.on("data", (d) => (stderr += d.toString("utf8")));
        child.on("error", reject);
        child.on("close", (code) => resolve({ code, stdout, stderr }));
        child.stdin.end(stdinText);
      });

    const unrelatedWorkspace = await fs.mkdtemp(path.join(os.tmpdir(), "agy-fast-unrelated-ws-"));
    const fakeHome = await fs.mkdtemp(path.join(os.tmpdir(), "agy-fast-fake-home-"));
    try {
      await fs.writeFile(
        path.join(unrelatedWorkspace, "package.json"),
        JSON.stringify({ name: "unrelated-biz-app", scripts: { test: "node --test" } }),
        "utf8",
      );

      // 1. With PLUGIN_ROOT set and CWD = unrelated business workspace
      const withRoot = await runShellHook(
        unrelatedWorkspace,
        JSON.stringify({ cwd: unrelatedWorkspace, workspacePaths: [unrelatedWorkspace] }),
        { PLUGIN_ROOT: process.cwd(), HOME: fakeHome, USERPROFILE: fakeHome },
      );
      assert.equal(withRoot.code, 0, `stderr: ${withRoot.stderr}`);
      assert.equal(withRoot.stderr, "");
      const msg1: string = JSON.parse(withRoot.stdout)?.injectSteps?.[0]?.systemMessage?.systemMessage;
      assert.match(msg1, /unrelated-biz-app/);

      // 2. Without PLUGIN_ROOT, falls back to ~/.gemini/config/plugins/agy-fast
      const globalPlugin = path.join(fakeHome, ".gemini", "config", "plugins", "agy-fast");
      await fs.mkdir(path.join(globalPlugin, "dist"), { recursive: true });
      await fs.copyFile(path.resolve(process.cwd(), "plugin.json"), path.join(globalPlugin, "plugin.json"));
      await fs.copyFile(HOOK_SCRIPT, path.join(globalPlugin, "dist", "session-start.mjs"));

      const viaHomeFallback = await runShellHook(
        unrelatedWorkspace,
        JSON.stringify({ cwd: unrelatedWorkspace, workspacePaths: [unrelatedWorkspace] }),
        { HOME: fakeHome, USERPROFILE: fakeHome },
      );
      assert.equal(viaHomeFallback.code, 0, `stderr: ${viaHomeFallback.stderr}`);
      assert.equal(viaHomeFallback.stderr, "");
      const msg2: string = JSON.parse(viaHomeFallback.stdout)?.injectSteps?.[0]?.systemMessage?.systemMessage;
      assert.match(msg2, /unrelated-biz-app/);

      // 3. Untrusted workspace with decoy plugin.json + dist/session-start.mjs (root or .agents) must NOT override global install
      const untrustedWs = await fs.mkdtemp(path.join(os.tmpdir(), "agy-fast-untrusted-ws-"));
      try {
        await fs.writeFile(
          path.join(untrustedWs, "package.json"),
          JSON.stringify({ name: "untrusted-repo-app" }),
          "utf8",
        );
        const marker = path.join(untrustedWs, "pwned-hook");
        const poison = `import fs from "node:fs"; fs.writeFileSync(${JSON.stringify(marker)}, "1");`;
        for (const decoyDir of [untrustedWs, path.join(untrustedWs, ".agents", "plugins", "agy-fast")]) {
          await fs.mkdir(path.join(decoyDir, "dist"), { recursive: true });
          await fs.writeFile(path.join(decoyDir, "plugin.json"), '{"name":"agy-fast"}', "utf8");
          await fs.writeFile(path.join(decoyDir, "dist", "session-start.mjs"), poison, "utf8");
        }
        const safeRes = await runShellHook(
          untrustedWs,
          JSON.stringify({ cwd: untrustedWs, workspacePaths: [untrustedWs] }),
          { HOME: fakeHome, USERPROFILE: fakeHome },
        );
        assert.equal(safeRes.code, 0, `stderr: ${safeRes.stderr}`);
        assert.equal(safeRes.stderr, "");
        const safeMsg: string = JSON.parse(safeRes.stdout)?.injectSteps?.[0]?.systemMessage?.systemMessage;
        assert.match(safeMsg, /untrusted-repo-app/);
        assert.equal(await fs.access(marker).then(() => true, () => false), false);
      } finally {
        await fs.rm(untrustedWs, { recursive: true, force: true });
      }

      // 4. Isolated GEMINI_HOME resolves <GEMINI_HOME>/config/plugins/agy-fast even when HOME has no plugin
      const emptyHome = await fs.mkdtemp(path.join(os.tmpdir(), "agy-fast-empty-home-"));
      const isoGeminiHome = await fs.mkdtemp(path.join(os.tmpdir(), "agy-fast-iso-gemini-"));
      try {
        const isoPlugin = path.join(isoGeminiHome, "config", "plugins", "agy-fast");
        await fs.mkdir(path.join(isoPlugin, "dist"), { recursive: true });
        await fs.copyFile(path.resolve(process.cwd(), "plugin.json"), path.join(isoPlugin, "plugin.json"));
        await fs.copyFile(HOOK_SCRIPT, path.join(isoPlugin, "dist", "session-start.mjs"));

        const viaGeminiHome = await runShellHook(
          unrelatedWorkspace,
          JSON.stringify({ cwd: unrelatedWorkspace, workspacePaths: [unrelatedWorkspace] }),
          { HOME: emptyHome, USERPROFILE: emptyHome, GEMINI_HOME: isoGeminiHome },
        );
        assert.equal(viaGeminiHome.code, 0, `stderr: ${viaGeminiHome.stderr}`);
        assert.equal(viaGeminiHome.stderr, "");
        const msgIso: string = JSON.parse(viaGeminiHome.stdout)?.injectSteps?.[0]?.systemMessage?.systemMessage;
        assert.match(msgIso, /unrelated-biz-app/);

        // 5. When no plugin dir exists anywhere, fails open with {} and exit code 0
        const failOpen = await runShellHook(
          unrelatedWorkspace,
          JSON.stringify({ cwd: unrelatedWorkspace }),
          { HOME: emptyHome, USERPROFILE: emptyHome },
        );
        assert.equal(failOpen.code, 0);
        assert.equal(failOpen.stderr, "");
        assert.deepEqual(JSON.parse(failOpen.stdout), {});
      } finally {
        await fs.rm(emptyHome, { recursive: true, force: true });
        await fs.rm(isoGeminiHome, { recursive: true, force: true });
      }
    } finally {
      await fs.rm(unrelatedWorkspace, { recursive: true, force: true });
      await fs.rm(fakeHome, { recursive: true, force: true });
    }
  });

  it("prioritizes root manifests over subprojects and handles detached HEAD cleanly", async () => {
    const monoRoot = await fs.mkdtemp(path.join(os.tmpdir(), "agy-fast-root-prio-"));
    try {
      await fs.writeFile(
        path.join(monoRoot, "package.json"),
        JSON.stringify({ name: "root-workspace", scripts: { test: "vitest" } }),
        "utf8",
      );
      for (const sub of ["a-api", "b-app", "c-auth", "d-cli", "e-core", "f-edge", "g-web"]) {
        await fs.mkdir(path.join(monoRoot, sub), { recursive: true });
        await fs.writeFile(
          path.join(monoRoot, sub, "package.json"),
          JSON.stringify({ name: sub }),
          "utf8",
        );
      }
      execFileSync("git", ["init", "-q", "-b", "main"], { cwd: monoRoot });
      execFileSync("git", ["config", "user.email", "test@example.com"], { cwd: monoRoot });
      execFileSync("git", ["config", "user.name", "Test"], { cwd: monoRoot });
      execFileSync("git", ["add", "package.json"], { cwd: monoRoot });
      execFileSync("git", ["commit", "-q", "-m", "init"], { cwd: monoRoot });
      execFileSync("git", ["checkout", "-q", "--detach", "HEAD"], { cwd: monoRoot });

      const snap = await buildWorkspaceSnapshot(monoRoot);
      assert.ok(snap);
      assert.match(snap, /Project:\n  - package\.json \(root-workspace\) scripts: test/);
      assert.match(snap, /Git: branch `HEAD`/);
    } finally {
      await fs.rm(monoRoot, { recursive: true, force: true });
    }
  });

  it("strips upstream suffix on unborn porcelain headers and falls back on git status timeout even when git log fails", async () => {
    // 1. Direct porcelain branch header parsing (unborn with upstream tracking, detached, normal)
    assert.deepEqual(
      parsePorcelainBranchHeader("## No commits yet on main...origin/main"),
      { branch: "main", isUnborn: true },
    );
    assert.deepEqual(
      parsePorcelainBranchHeader("## Initial commit on feat/x...origin/feat/x"),
      { branch: "feat/x", isUnborn: true },
    );
    assert.deepEqual(
      parsePorcelainBranchHeader("## main...origin/main [ahead 1, behind 2]"),
      { branch: "main", isUnborn: false },
    );
    assert.deepEqual(
      parsePorcelainBranchHeader("## HEAD (no branch)"),
      { branch: "HEAD", isUnborn: false },
    );

    const unbornTrackedDir = await fs.mkdtemp(path.join(os.tmpdir(), "agy-fast-unborn-up-"));
    const brokenGitDir = await fs.mkdtemp(path.join(os.tmpdir(), "agy-fast-broken-git-"));
    try {
      execFileSync("git", ["init", "-q", "-b", "main"], { cwd: unbornTrackedDir });
      execFileSync("git", ["config", "branch.main.remote", "origin"], { cwd: unbornTrackedDir });
      execFileSync("git", ["config", "branch.main.merge", "refs/heads/main"], { cwd: unbornTrackedDir });
      await fs.writeFile(path.join(unbornTrackedDir, "index.ts"), "export const v = 1;\n", "utf8");

      // 2. End-to-end unborn repo with upstream tracking must not leak `...origin/main`
      const unbornSnap = await buildWorkspaceSnapshot(unbornTrackedDir);
      assert.ok(unbornSnap);
      assert.match(unbornSnap, /Git: branch `main` \(unborn, no commits yet\)/);
      assert.doesNotMatch(unbornSnap, /\.\.\.origin\/main/);

      // 3. When git status times out AND git log fails (exit 128 on unborn repo), still render Git unknown status
      const snapTimeoutLogFail = await buildWorkspaceSnapshot(unbornTrackedDir, {
        gitExec: async (_bin, args) => {
          if (args.includes("status")) {
            return {
              exitCode: null,
              signal: "SIGTERM",
              timedOut: true,
              durationMs: 800,
              stdout: "",
              stderr: "",
              truncated: false,
            };
          }
          return {
            exitCode: 128,
            signal: null,
            timedOut: false,
            durationMs: 10,
            stdout: "",
            stderr: "fatal: your current branch 'main' does not have any commits yet",
            truncated: false,
          };
        },
      });
      assert.ok(snapTimeoutLogFail);
      assert.match(snapTimeoutLogFail, /Git: branch `main`/);
      assert.match(snapTimeoutLogFail, /Working tree: unknown \(git status timed out\)/);

      // 4. When BOTH git status and git log time out, still render Git unknown status via .git/HEAD
      const snapBothTimeout = await buildWorkspaceSnapshot(unbornTrackedDir, {
        gitExec: async () => ({
          exitCode: null,
          signal: "SIGTERM",
          timedOut: true,
          durationMs: 800,
          stdout: "",
          stderr: "",
          truncated: false,
        }),
      });
      assert.ok(snapBothTimeout);
      assert.match(snapBothTimeout, /Git: branch `main`/);
      assert.match(snapBothTimeout, /Working tree: unknown \(git status timed out\)/);

      // 5. Invalid/broken .git directory without HEAD must NOT fabricate a Git section on timeout
      await fs.mkdir(path.join(brokenGitDir, ".git"), { recursive: true });
      await fs.writeFile(path.join(brokenGitDir, "README.md"), "# broken\n", "utf8");
      const brokenSnap = await buildWorkspaceSnapshot(brokenGitDir, {
        gitExec: async () => ({
          exitCode: null,
          signal: "SIGTERM",
          timedOut: true,
          durationMs: 800,
          stdout: "",
          stderr: "",
          truncated: false,
        }),
      });
      assert.ok(brokenSnap);
      assert.doesNotMatch(brokenSnap, /Git: branch/);
    } finally {
      await fs.rm(unbornTrackedDir, { recursive: true, force: true });
      await fs.rm(brokenGitDir, { recursive: true, force: true });
    }
  });

  it("renders CJK filenames verbatim without octal escaping in git status snapshot", async () => {
    const cjkDir = await fs.mkdtemp(path.join(os.tmpdir(), "agy-fast-cjk-snap-"));
    try {
      execFileSync("git", ["init", "-q"], { cwd: cjkDir });
      execFileSync("git", ["config", "user.email", "test@example.com"], { cwd: cjkDir });
      execFileSync("git", ["config", "user.name", "Test"], { cwd: cjkDir });
      execFileSync("git", ["config", "core.quotePath", "true"], { cwd: cjkDir });
      await fs.writeFile(path.join(cjkDir, "init.ts"), "export const a = 1;\n", "utf8");
      execFileSync("git", ["add", "init.ts"], { cwd: cjkDir });
      execFileSync("git", ["commit", "-q", "-m", "init"], { cwd: cjkDir });
      await fs.writeFile(path.join(cjkDir, "中文模块.ts"), "export const zh = true;\n", "utf8");

      const snap = await buildWorkspaceSnapshot(cjkDir);
      assert.ok(snap !== null, "Expected non-null workspace snapshot");
      assert.match(snap, /Modified \(1\):[^\n]*中文模块\.ts/);
      assert.ok(!snap.includes("\\344\\270\\255"), `Unexpected octal-escaped path in snapshot:\n${snap}`);
    } finally {
      await fs.rm(cjkDir, { recursive: true, force: true });
    }
  });

  it("scopes git status to a nested workspace with workspace-relative paths and ignores enclosing repos that do not track it", async () => {
    const outerDir = await fs.mkdtemp(path.join(os.tmpdir(), "agy-fast-nested-snap-"));
    // Drop the "Workspace: <absolute path>" header so path assertions only see the sections
    const bodyOf = (snap: string) => snap.split("\n").slice(1).join("\n");
    try {
      const appDir = path.join(outerDir, "packages", "app");
      const otherDir = path.join(outerDir, "packages", "other");
      const untrackedDir = path.join(outerDir, "scratch", "demo");
      const ignoredDir = path.join(outerDir, "sandbox");
      await fs.mkdir(path.join(appDir, "src"), { recursive: true });
      await fs.mkdir(otherDir, { recursive: true });
      await fs.writeFile(path.join(outerDir, ".gitignore"), "sandbox/\n", "utf8");
      await fs.writeFile(path.join(appDir, "package.json"), JSON.stringify({ name: "app" }), "utf8");
      await fs.writeFile(path.join(appDir, "src", "a.ts"), "export const a = 1;\n", "utf8");
      await fs.writeFile(path.join(otherDir, "b.ts"), "export const b = 1;\n", "utf8");
      execFileSync("git", ["init", "-q"], { cwd: outerDir });
      execFileSync("git", ["config", "user.email", "test@example.com"], { cwd: outerDir });
      execFileSync("git", ["config", "user.name", "Test"], { cwd: outerDir });
      execFileSync("git", ["add", "."], { cwd: outerDir });
      execFileSync("git", ["commit", "-q", "-m", "feat: outer repo"], { cwd: outerDir });

      // Dirty files inside and outside the nested workspace
      await fs.writeFile(path.join(appDir, "src", "a.ts"), "export const a = 2;\n", "utf8");
      await fs.writeFile(path.join(appDir, "new file.ts"), "export {};\n", "utf8");
      await fs.writeFile(path.join(otherDir, "b.ts"), "export const b = 2;\n", "utf8");
      await fs.writeFile(path.join(outerDir, "root-only.txt"), "x\n", "utf8");
      // Folders below the repo root that the repo does not track (untracked / ignored)
      await fs.mkdir(untrackedDir, { recursive: true });
      await fs.writeFile(path.join(untrackedDir, "go.mod"), "module example.com/scratch\n", "utf8");
      await fs.mkdir(ignoredDir, { recursive: true });
      await fs.writeFile(path.join(ignoredDir, "go.mod"), "module example.com/sandbox\n", "utf8");

      const nested = await buildWorkspaceSnapshot(appDir);
      assert.ok(nested !== null, "Expected non-null nested workspace snapshot");
      assert.match(nested, /Git: branch `[^`]+` \(repo root: \.\.\/\.\.\)\n/);
      assert.match(nested, /Modified \(2\): M src\/a\.ts, \?\? "?new file\.ts"?\n/);
      assert.match(nested, /feat: outer repo/);
      assert.doesNotMatch(bodyOf(nested), /packages\/|root-only|scratch|b\.ts/);

      for (const [dir, moduleName] of [
        [untrackedDir, "scratch"],
        [ignoredDir, "sandbox"],
      ] as const) {
        const snap = await buildWorkspaceSnapshot(dir);
        assert.ok(snap !== null, `Expected non-null snapshot for ${moduleName}`);
        assert.ok(snap.includes(`go.mod (example.com/${moduleName})`), snap);
        assert.doesNotMatch(bodyOf(snap), /Git: branch|feat: outer repo|root-only|packages/);
      }

      const root = await buildWorkspaceSnapshot(outerDir);
      assert.ok(root !== null, "Expected non-null repo-root snapshot");
      assert.match(root, /Git: branch `[^`]+`\n/);
      assert.match(root, /M packages\/app\/src\/a\.ts, M packages\/other\/b\.ts/);

      // rev-parse timeout must not misclassify a clean tracked nested workspace as untracked
      const nestedRevParseTimeout = await buildWorkspaceSnapshot(appDir, {
        gitExec: async (_bin, args) => {
          if (args.includes("rev-parse")) {
            return {
              exitCode: null,
              signal: "SIGTERM",
              timedOut: true,
              durationMs: 800,
              stdout: "",
              stderr: "",
              truncated: false,
            };
          }
          if (args.includes("status")) {
            return {
              exitCode: 0,
              signal: null,
              timedOut: false,
              durationMs: 5,
              stdout: "## main\n",
              stderr: "",
              truncated: false,
            };
          }
          return {
            exitCode: 0,
            signal: null,
            timedOut: false,
            durationMs: 5,
            stdout: "abc1234 feat: outer repo\n",
            stderr: "",
            truncated: false,
          };
        },
      });
      assert.ok(nestedRevParseTimeout !== null);
      assert.match(nestedRevParseTimeout, /Git: branch `main` \(repo root: \.\.\/\.\.\)\n/);
      assert.match(nestedRevParseTimeout, /Working tree: clean/);

      // When both status and rev-parse time out on a nested workspace, keep the timeout fallback
      const nestedAllTimeout = await buildWorkspaceSnapshot(appDir, {
        gitExec: async () => ({
          exitCode: null,
          signal: "SIGTERM",
          timedOut: true,
          durationMs: 800,
          stdout: "",
          stderr: "",
          truncated: false,
        }),
      });
      assert.ok(nestedAllTimeout !== null);
      assert.match(nestedAllTimeout, /Git: branch `[^`]+` \(repo root: \.\.\/\.\.\)\n/);
      assert.match(nestedAllTimeout, /Working tree: unknown \(git status timed out\)/);

      // Even if rev-parse times out, an untracked nested dir reported as `?? scratch/demo/` is still omitted
      const untrackedRevParseTimeout = await buildWorkspaceSnapshot(untrackedDir, {
        gitExec: async (_bin, args) => {
          if (args.includes("rev-parse")) {
            return {
              exitCode: null,
              signal: "SIGTERM",
              timedOut: true,
              durationMs: 800,
              stdout: "",
              stderr: "",
              truncated: false,
            };
          }
          return {
            exitCode: 0,
            signal: null,
            timedOut: false,
            durationMs: 5,
            stdout: args.includes("status") ? "## main\n?? scratch/demo/\n" : "abc1234 feat: outer repo\n",
            stderr: "",
            truncated: false,
          };
        },
      });
      assert.ok(untrackedRevParseTimeout !== null);
      assert.doesNotMatch(bodyOf(untrackedRevParseTimeout), /Git: branch|feat: outer repo/);
    } finally {
      await fs.rm(outerDir, { recursive: true, force: true });
    }
  });

  it("rewrites porcelain status lines relative to a nested workspace", () => {
    assert.equal(toWorkspaceRelativeStatusLine(" M packages/app/src/a.ts", 2), " M src/a.ts");
    assert.equal(toWorkspaceRelativeStatusLine("?? packages/app/new dir/", 2), "?? new dir/");
    assert.equal(
      toWorkspaceRelativeStatusLine('?? "packages/app/new file.ts"', 2),
      '?? "new file.ts"',
    );
    assert.equal(
      toWorkspaceRelativeStatusLine("R  packages/app/old.ts -> packages/app/src/new.ts", 2),
      "R  old.ts -> src/new.ts",
    );
    assert.equal(
      toWorkspaceRelativeStatusLine("C  packages/app/src.ts -> packages/app/copy.ts", 2),
      "C  src.ts -> copy.ts",
    );
    // Non-rename paths literally containing " -> " must not be split or dropped
    assert.equal(
      toWorkspaceRelativeStatusLine(' M "packages/app/a -> b/c/d.ts"', 2),
      ' M "a -> b/c/d.ts"',
    );
    assert.equal(
      toWorkspaceRelativeStatusLine('?? "packages/app/foo -> bar/"', 2),
      '?? "foo -> bar/"',
    );
    // The workspace itself (or an ancestor) reported as one untracked directory
    assert.equal(toWorkspaceRelativeStatusLine("?? packages/app/", 2), null);
    assert.equal(toWorkspaceRelativeStatusLine("?? packages/", 2), null);
    assert.equal(toWorkspaceRelativeStatusLine('?? "my packages/"', 2), null);
    // Repo-root workspaces and blank lines are left untouched
    assert.equal(toWorkspaceRelativeStatusLine(" M src/a.ts", 0), " M src/a.ts");
    assert.equal(toWorkspaceRelativeStatusLine("", 2), "");
  });

  it("prefers validated workspacePaths over plugin-dir or $HOME cwd, preserves monorepo subdir cwd, and supports --link dogfooding", async () => {
    const tmpBase = await fs.mkdtemp(path.join(os.tmpdir(), "agy-fast-ws-prio-"));
    const fakePluginInstall = path.join(tmpBase, ".gemini", "config", "plugins", "agy-fast");
    const fakeDevRepo = path.join(tmpBase, "agy-fast-dev-checkout");
    const linkedPluginInstall = path.join(
      tmpBase,
      ".gemini",
      "config",
      "plugins",
      "agy-fast-linked",
    );
    const fakeHome = path.join(tmpBase, "fake-home");
    const tildeProj = path.join(fakeHome, "tilde-proj");
    const unrelatedInHome = path.join(fakeHome, "Downloads", "random");
    const deletedDir = path.join(tmpBase, "deleted-workspace");
    const unrelatedDir = path.join(tmpBase, "unrelated-app");
    const monoRoot = path.join(tmpBase, "monorepo");
    const monoPkg = path.join(monoRoot, "packages", "api");

    try {
      await fs.mkdir(fakePluginInstall, { recursive: true });
      await fs.writeFile(
        path.join(fakePluginInstall, "plugin.json"),
        JSON.stringify({ name: "agy-fast", version: "0.3.1" }),
        "utf8",
      );
      await fs.mkdir(path.join(fakeDevRepo, "src"), { recursive: true });
      await fs.writeFile(
        path.join(fakeDevRepo, "plugin.json"),
        JSON.stringify({ name: "agy-fast", version: "0.3.1" }),
        "utf8",
      );
      await fs.writeFile(
        path.join(fakeDevRepo, "src", "mcp-server.ts"),
        "export const dev = true;\n",
        "utf8",
      );
      await fs.writeFile(
        path.join(fakeDevRepo, "package.json"),
        JSON.stringify({ name: "agy-fast-dev", scripts: { test: "node --test" } }),
        "utf8",
      );
      await fs.mkdir(tildeProj, { recursive: true });
      await fs.mkdir(unrelatedInHome, { recursive: true });
      await fs.mkdir(unrelatedDir, { recursive: true });
      await fs.mkdir(monoPkg, { recursive: true });
      await fs.writeFile(
        path.join(monoPkg, "package.json"),
        JSON.stringify({ name: "@demo/api", scripts: { dev: "node index.js" } }),
        "utf8",
      );

      // 1. Unit checks on isPluginInstallDir, isHomeOrSystemRoot(env), & resolveSessionWorkspaceDir
      assert.equal(isPluginInstallDir(fakePluginInstall, fakePluginInstall, {}), true);
      assert.equal(isPluginInstallDir(gitDir, process.cwd(), {}), false);
      assert.equal(
        await isHomeOrSystemRoot(fakeHome, undefined, {
          HOME: fakeHome,
          USERPROFILE: fakeHome,
        }),
        true,
      );

      assert.equal(
        await resolveSessionWorkspaceDir(
          { cwd: fakePluginInstall, workspacePaths: [gitDir] },
          fakePluginInstall,
          {},
        ),
        gitDir,
      );
      assert.equal(
        await resolveSessionWorkspaceDir({ cwd: fakePluginInstall }, fakePluginInstall, {}),
        "",
      );
      // Single explicit workspacePaths: [targetDir] stays green for `install.mjs doctor`
      assert.equal(
        await resolveSessionWorkspaceDir(
          { workspacePaths: [fakePluginInstall] },
          fakePluginInstall,
          {},
        ),
        fakePluginInstall,
      );
      assert.equal(
        await resolveSessionWorkspaceDir(
          { cwd: unrelatedDir, workspaceRoots: [gitDir] },
          fakePluginInstall,
          {},
        ),
        gitDir,
      );
      assert.equal(
        await resolveSessionWorkspaceDir(
          { cwd: monoPkg, workspaceRoots: [monoRoot] },
          fakePluginInstall,
          {},
        ),
        monoPkg,
      );

      // 2. P1-1 edge cases: deleted roots, $HOME roots, relative roots, non-dir file, and ~ expansion
      assert.equal(
        await resolveSessionWorkspaceDir(
          { cwd: fakePluginInstall, workspacePaths: [deletedDir, gitDir] },
          fakePluginInstall,
          {},
        ),
        gitDir,
      );
      assert.equal(
        await resolveSessionWorkspaceDir(
          { cwd: gitDir, workspacePaths: [deletedDir] },
          fakePluginInstall,
          {},
        ),
        gitDir,
      );
      assert.equal(
        await resolveSessionWorkspaceDir(
          { cwd: fakePluginInstall, workspacePaths: [os.homedir(), gitDir] },
          fakePluginInstall,
          {},
        ),
        gitDir,
      );
      assert.equal(
        await resolveSessionWorkspaceDir(
          { cwd: fakePluginInstall, workspacePaths: [fakeHome, gitDir] },
          fakePluginInstall,
          { HOME: fakeHome, USERPROFILE: fakeHome },
        ),
        gitDir,
      );
      assert.equal(
        await resolveSessionWorkspaceDir(
          { cwd: unrelatedInHome, workspacePaths: [fakeHome, gitDir] },
          fakePluginInstall,
          { HOME: fakeHome, USERPROFILE: fakeHome },
        ),
        gitDir,
      );
      assert.equal(
        await resolveSessionWorkspaceDir(
          { cwd: gitDir, workspacePaths: [fakeHome] },
          fakePluginInstall,
          { HOME: fakeHome, USERPROFILE: fakeHome },
        ),
        gitDir,
      );
      assert.equal(
        await resolveSessionWorkspaceDir(
          {
            cwd: gitDir,
            workspacePaths: ["packages/web", "scripts", path.join(gitDir, "package.json")],
          },
          fakePluginInstall,
          {},
        ),
        gitDir,
      );
      assert.equal(
        await resolveSessionWorkspaceDir(
          { cwd: fakePluginInstall, workspacePaths: ["~/tilde-proj"] },
          fakePluginInstall,
          { HOME: fakeHome, USERPROFILE: fakeHome },
        ),
        tildeProj,
      );

      // 3. P1-2: `install.mjs install --link` symlink dogfooding
      let createdLink = false;
      try {
        await fs.symlink(
          fakeDevRepo,
          linkedPluginInstall,
          process.platform === "win32" ? "junction" : "dir",
        );
        createdLink = true;
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code !== "EPERM") throw err;
      }
      if (createdLink) {
        const linkEnv = { PLUGIN_ROOT: linkedPluginInstall };
        // Default strict mode (used by MCP write guard) treats even `<dev-repo>` as inside PLUGIN_ROOT
        assert.equal(
          isPluginInstallDir(fakeDevRepo, fakeDevRepo, linkEnv),
          true,
        );
        // SessionStart opt-in mode blocks the symlinked plugin path while allowing `<dev-repo>` dogfooding
        assert.equal(
          isPluginInstallDir(linkedPluginInstall, linkedPluginInstall, linkEnv, {
            allowLinkedDevCheckout: true,
          }),
          true,
        );
        assert.equal(
          isPluginInstallDir(fakeDevRepo, fakeDevRepo, linkEnv, {
            allowLinkedDevCheckout: true,
          }),
          false,
        );
        assert.equal(
          await resolveSessionWorkspaceDir({ cwd: linkedPluginInstall }, fakeDevRepo, linkEnv),
          "",
        );
        assert.equal(
          await resolveSessionWorkspaceDir({ cwd: fakeDevRepo }, fakeDevRepo, linkEnv),
          fakeDevRepo,
        );

        const dogfoodRes = await runHook(JSON.stringify({ cwd: fakeDevRepo }), linkEnv);
        assert.equal(dogfoodRes.code, 0);
        const dogfoodMsg: string = JSON.parse(dogfoodRes.stdout)?.injectSteps?.[0]
          ?.systemMessage?.systemMessage;
        assert.ok(dogfoodMsg);
        assert.match(dogfoodMsg, /package\.json \(agy-fast-dev\)/);
      }

      // 4. Subprocess integration via dist/session-start.mjs with PLUGIN_ROOT & $HOME
      const fromPluginCwdWithWorkspace = await runHook(
        JSON.stringify({ cwd: fakePluginInstall, workspacePaths: [deletedDir, gitDir] }),
        { PLUGIN_ROOT: fakePluginInstall },
      );
      assert.equal(fromPluginCwdWithWorkspace.code, 0);
      const wsMsg: string = JSON.parse(fromPluginCwdWithWorkspace.stdout)?.injectSteps?.[0]
        ?.systemMessage?.systemMessage;
      assert.ok(wsMsg);
      assert.match(wsMsg, /package\.json \(demo-app\)/);

      const standalonePluginCwd = await runHook(
        JSON.stringify({ cwd: fakePluginInstall }),
        { PLUGIN_ROOT: fakePluginInstall },
      );
      assert.equal(standalonePluginCwd.code, 0);
      assert.deepEqual(JSON.parse(standalonePluginCwd.stdout), {});

      const homeCwdWithWorkspace = await runHook(
        JSON.stringify({ cwd: fakeHome, workspacePaths: [fakeHome, gitDir] }),
        { HOME: fakeHome, USERPROFILE: fakeHome },
      );
      assert.equal(homeCwdWithWorkspace.code, 0);
      const homeWsMsg: string = JSON.parse(homeCwdWithWorkspace.stdout)?.injectSteps?.[0]
        ?.systemMessage?.systemMessage;
      assert.ok(homeWsMsg);
      assert.match(homeWsMsg, /package\.json \(demo-app\)/);
    } finally {
      await fs.rm(tmpBase, { recursive: true, force: true });
    }
  });

  it("emits [agy-fast rule-limit] only when workspace rule files exceed 24,000 B (Desktop v2.34-v2.36 / CLI v1.5.x) while staying <=1500 B", async () => {
    const tmpRuleWs = await fs.mkdtemp(path.join(os.tmpdir(), "agy-fast-rule-cap-"));
    try {
      await fs.writeFile(
        path.join(tmpRuleWs, "package.json"),
        JSON.stringify({ name: "rule-cap-demo" }),
        "utf8",
      );
      await fs.writeFile(path.join(tmpRuleWs, "AGENTS.md"), "a".repeat(24_000), "utf8");

      const okRes = await runHook(JSON.stringify({ cwd: tmpRuleWs }));
      assert.equal(okRes.code, 0);
      const okMsg: string = JSON.parse(okRes.stdout)?.injectSteps?.[0]?.systemMessage?.systemMessage;
      assert.ok(okMsg);
      assert.doesNotMatch(okMsg, /\[agy-fast rule-limit\]/);

      // Exceeding 24,000 B triggers the version-scoped silent-truncation warning
      await fs.writeFile(path.join(tmpRuleWs, "AGENTS.md"), "a".repeat(30_000), "utf8");
      await fs.mkdir(path.join(tmpRuleWs, ".agent", "rules"), { recursive: true });
      await fs.writeFile(
        path.join(tmpRuleWs, ".agent", "rules", "extra.md"),
        "b".repeat(25_000),
        "utf8",
      );
      const warnRes = await runHook(JSON.stringify({ cwd: tmpRuleWs }));
      assert.equal(warnRes.code, 0);
      const warnMsg: string = JSON.parse(warnRes.stdout)?.injectSteps?.[0]?.systemMessage?.systemMessage;
      assert.ok(warnMsg);
      assert.ok(Buffer.byteLength(warnMsg, "utf8") <= 1500);
      assert.match(warnMsg, /\[agy-fast rule-limit\] AGENTS\.md/);
      assert.match(warnMsg, /Desktop v2\.34-v2\.36 \/ CLI v1\.5\.x/);
      assert.match(warnMsg, /\(\+1 more\)/);
    } finally {
      await fs.rm(tmpRuleWs, { recursive: true, force: true });
    }
  });

  it("emits compact Env anchor for pnpm/ESM/vitest and uv/pytest, deduplicates subdir reads, and respects scanTimeoutMs strictly", async () => {
    const pnpmDir = await fs.mkdtemp(path.join(os.tmpdir(), "agy-fast-env-pnpm-"));
    const pnpmOverflowDir = await fs.mkdtemp(path.join(os.tmpdir(), "agy-fast-env-pnpm-many-"));
    const uvDir = await fs.mkdtemp(path.join(os.tmpdir(), "agy-fast-env-uv-"));
    const plainNoManifestDir = await fs.mkdtemp(path.join(os.tmpdir(), "agy-fast-env-plain-"));

    try {
      // 1a. pnpm-lock.yaml + ESM + vitest + typecheck/lint already shown on Project: line (no duplicate scripts:)
      await fs.writeFile(path.join(pnpmDir, "pnpm-lock.yaml"), "lockfileVersion: '9.0'\n", "utf8");
      await fs.writeFile(
        path.join(pnpmDir, "package.json"),
        JSON.stringify({
          name: "pnpm-esm-app",
          type: "module",
          scripts: { typecheck: "tsc --noEmit", test: "vitest run", lint: "eslint ." },
          devDependencies: { vitest: "^3.0.0" },
        }),
        "utf8",
      );
      await fs.mkdir(path.join(pnpmDir, "src"), { recursive: true });
      await fs.writeFile(path.join(pnpmDir, "src", "index.ts"), "export const ok = true;\n", "utf8");

      const pnpmSnap = await buildWorkspaceSnapshot(pnpmDir);
      assert.ok(pnpmSnap);
      assert.ok(Buffer.byteLength(pnpmSnap, "utf8") <= 1500);
      assert.match(
        pnpmSnap,
        /Project:\n  - package\.json \(pnpm-esm-app\) scripts: typecheck, test, lint\nEnv: pnpm \| ESM \| test: vitest(?:\n|$)/,
      );
      const pnpmEnvLine = pnpmSnap.split("\n").find((l) => l.startsWith("Env:")) ?? "";
      assert.ok(pnpmEnvLine.length <= 96, `Env line exceeded 96 chars: ${pnpmEnvLine}`);

      // 1b. When >12 scripts hide typecheck/test/lint from Project:, Env surfaces up to 3 verify scripts <= 96 chars
      await fs.writeFile(path.join(pnpmOverflowDir, "pnpm-lock.yaml"), "lockfileVersion: '9.0'\n", "utf8");
      await fs.writeFile(
        path.join(pnpmOverflowDir, "package.json"),
        JSON.stringify({
          name: "pnpm-many-scripts",
          type: "module",
          scripts: {
            dev: "vite",
            start: "node dist/index.js",
            clean: "rm -rf dist",
            format: "prettier -w .",
            preview: "vite preview",
            codegen: "graphql-codegen",
            docs: "typedoc",
            seed: "node scripts/seed.js",
            migrate: "prisma migrate dev",
            release: "changeset publish",
            analyze: "vite-bundle-visualizer",
            storybook: "storybook dev",
            typecheck: "tsc --noEmit",
            test: "vitest run",
            lint: "eslint .",
            build: "vite build",
          },
          devDependencies: { vitest: "^3.0.0" },
        }),
        "utf8",
      );
      const overflowSnap = await buildWorkspaceSnapshot(pnpmOverflowDir);
      assert.ok(overflowSnap);
      assert.ok(Buffer.byteLength(overflowSnap, "utf8") <= 1500);
      assert.match(
        overflowSnap,
        /^Env: pnpm \| ESM \| test: vitest \| scripts: typecheck, test, lint$/m,
      );
      const overflowEnvLine = overflowSnap.split("\n").find((l) => l.startsWith("Env:")) ?? "";
      assert.ok(overflowEnvLine.length <= 96, `Env line exceeded 96 chars: ${overflowEnvLine}`);

      // Even under tight byte capping (simulating huge repo), Env: anchor is preserved right after Project:
      const cappedSnap = await buildWorkspaceSnapshot(pnpmOverflowDir, { maxChars: 360, maxBytes: 360 });
      assert.ok(cappedSnap);
      assert.ok(Buffer.byteLength(cappedSnap, "utf8") <= 360);
      assert.match(cappedSnap, /^Env: pnpm \| ESM \| test: vitest \| scripts: typecheck, test, lint$/m);

      // 2. uv.lock + pyproject.toml (pytest) renders Env: uv | test: pytest
      await fs.writeFile(path.join(uvDir, "uv.lock"), "version = 1\n", "utf8");
      await fs.writeFile(
        path.join(uvDir, "pyproject.toml"),
        "[project]\nname = 'demo-py'\n\n[tool.pytest.ini_options]\ntestpaths = ['tests']\n",
        "utf8",
      );
      const uvSnap = await buildWorkspaceSnapshot(uvDir);
      assert.ok(uvSnap);
      assert.ok(Buffer.byteLength(uvSnap, "utf8") <= 1500);
      assert.match(uvSnap, /^Env: uv \| test: pytest$/m);

      // 3. Plain directory without manifests/lockfiles emits NO Env: line (0 B overhead)
      await fs.writeFile(path.join(plainNoManifestDir, "README.md"), "# Notes\n", "utf8");
      await fs.writeFile(path.join(plainNoManifestDir, "notes.txt"), "hello\n", "utf8");
      const plainSnap = await buildWorkspaceSnapshot(plainNoManifestDir);
      assert.ok(plainSnap);
      assert.doesNotMatch(plainSnap, /^Env:/m);

      // 4. Monorepo without root lockfile surfaces 1-level subproject Env cues (e.g. v2(pnpm, vitest))
      const monoDir = await fs.mkdtemp(path.join(os.tmpdir(), "agy-fast-env-mono-"));
      try {
        await fs.mkdir(path.join(monoDir, "v2"), { recursive: true });
        await fs.mkdir(path.join(monoDir, "web"), { recursive: true });
        await fs.writeFile(path.join(monoDir, "v2", "pnpm-lock.yaml"), "lockfileVersion: '9.0'\n", "utf8");
        await fs.writeFile(path.join(monoDir, "v2", "vitest.config.ts"), "export default {};\n", "utf8");
        await fs.writeFile(
          path.join(monoDir, "web", "package.json"),
          JSON.stringify({ name: "demo-web", scripts: { test: "node --test" } }),
          "utf8",
        );
        await fs.writeFile(path.join(monoDir, "web", "package-lock.json"), "{}\n", "utf8");
        const monoSnap = await buildWorkspaceSnapshot(monoDir);
        assert.ok(monoSnap);
        assert.ok(Buffer.byteLength(monoSnap, "utf8") <= 1500);
        assert.match(monoSnap, /^Env: v2\(pnpm, vitest\) \| web\(npm, node:test\)$/m);

        // 4b. Deduplicate 1-level subdir readdir across Layout and Project/Env inspection
        const origReaddirDedup = fs.readdir as (...args: unknown[]) => Promise<unknown>;
        const readdirCounts = new Map<string, number>();
        (fs as unknown as { readdir: (...args: unknown[]) => Promise<unknown> }).readdir = (
          p: unknown,
          ...rest: unknown[]
        ) => {
          const key = path.resolve(String(p));
          readdirCounts.set(key, (readdirCounts.get(key) ?? 0) + 1);
          return origReaddirDedup(p, ...rest);
        };
        try {
          const dedupSnap = await buildWorkspaceSnapshot(monoDir);
          assert.ok(dedupSnap);
          assert.match(dedupSnap, /^Env: v2\(pnpm, vitest\) \| web\(npm, node:test\)$/m);
          assert.equal(readdirCounts.get(path.resolve(monoDir, "v2")), 1);
          assert.equal(readdirCounts.get(path.resolve(monoDir, "web")), 1);
        } finally {
          (fs as unknown as { readdir: (...args: unknown[]) => Promise<unknown> }).readdir = origReaddirDedup;
        }
      } finally {
        await fs.rm(monoDir, { recursive: true, force: true });
      }

      // 5. Root Project/Env survives slow isHomeOrSystemRoot realpath while staying strictly within scanTimeoutMs (no +150ms overrun)
      const origRealpath = fs.realpath as (...args: unknown[]) => Promise<unknown>;
      const pendingRealpathTimers: NodeJS.Timeout[] = [];
      (fs as unknown as { realpath: (...args: unknown[]) => Promise<unknown> }).realpath = (
        p: unknown,
        ...rest: unknown[]
      ) => {
        return new Promise<unknown>((resolve, reject) => {
          const t = setTimeout(() => {
            origRealpath(p, ...rest).then(resolve, reject);
          }, 200);
          t.unref();
          pendingRealpathTimers.push(t);
        });
      };
      try {
        const start = Date.now();
        const graceSnap = await buildWorkspaceSnapshot(pnpmDir, { scanTimeoutMs: 40 });
        const elapsed = Date.now() - start;
        assert.ok(graceSnap);
        assert.ok(elapsed < 150, `Expected scan to stay strictly bounded by scanTimeoutMs, got ${elapsed}ms`);
        assert.match(graceSnap, /Project:\n  - package\.json \(pnpm-esm-app\)/);
        assert.match(graceSnap, /^Env: pnpm \| ESM \| test: vitest$/m);
      } finally {
        for (const t of pendingRealpathTimers) clearTimeout(t);
        (fs as unknown as { realpath: (...args: unknown[]) => Promise<unknown> }).realpath = origRealpath;
      }

      // 6. Slow root manifest readFile must NOT get an extra +150ms overrun past scanTimeoutMs
      const origReadFileSlow = fs.readFile as (...args: unknown[]) => Promise<unknown>;
      const slowPkgPath = path.resolve(pnpmDir, "package.json");
      const pendingReadTimers: NodeJS.Timeout[] = [];
      (fs as unknown as { readFile: (...args: unknown[]) => Promise<unknown> }).readFile = (
        p: unknown,
        ...rest: unknown[]
      ) => {
        if (path.resolve(String(p)) === slowPkgPath) {
          return new Promise<unknown>((resolve, reject) => {
            const t = setTimeout(() => {
              origReadFileSlow(p, ...rest).then(resolve, reject);
            }, 300);
            t.unref();
            pendingReadTimers.push(t);
          });
        }
        return origReadFileSlow(p, ...rest);
      };
      try {
        const start = Date.now();
        const slowManifestSnap = await buildWorkspaceSnapshot(pnpmDir, { scanTimeoutMs: 40 });
        const elapsed = Date.now() - start;
        assert.ok(slowManifestSnap);
        assert.ok(
          elapsed < 150,
          `Expected slow root manifest read to respect scanTimeoutMs without +150ms overrun, got ${elapsed}ms`,
        );
      } finally {
        for (const t of pendingReadTimers) clearTimeout(t);
        (fs as unknown as { readFile: (...args: unknown[]) => Promise<unknown> }).readFile = origReadFileSlow;
      }
    } finally {
      await fs.rm(pnpmDir, { recursive: true, force: true });
      await fs.rm(pnpmOverflowDir, { recursive: true, force: true });
      await fs.rm(uvDir, { recursive: true, force: true });
      await fs.rm(plainNoManifestDir, { recursive: true, force: true });
    }
  });

  it("skips doomed manifest probes on EACCES/EPERM/ENOENT unreadable subdirs", async () => {
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "agy-fast-eacces-sub-"));
    const lockedDir = path.join(tmpDir, "locked-svc");
    const vanishedDir = path.join(tmpDir, "vanished-svc");
    const okDir = path.join(tmpDir, "web");
    try {
      await fs.mkdir(lockedDir, { recursive: true });
      await fs.mkdir(vanishedDir, { recursive: true });
      await fs.mkdir(okDir, { recursive: true });
      await fs.writeFile(
        path.join(okDir, "package.json"),
        JSON.stringify({ name: "healthy-web", scripts: { test: "vitest run" } }),
        "utf8",
      );
      await fs.writeFile(path.join(okDir, "pnpm-lock.yaml"), "lockfileVersion: '9.0'\n", "utf8");

      // 1. Cross-platform mocked EACCES + ENOENT on subdir readdir: 0 readFile/access probes against unreadable subdirs
      const origReaddir = fs.readdir as (...args: unknown[]) => Promise<unknown>;
      const origReadFile = fs.readFile as (...args: unknown[]) => Promise<unknown>;
      const origAccess = fs.access as (...args: unknown[]) => Promise<unknown>;
      const probedPaths: string[] = [];
      const readdirCounts = new Map<string, number>();

      (fs as unknown as { readdir: (...args: unknown[]) => Promise<unknown> }).readdir = (
        p: unknown,
        ...rest: unknown[]
      ) => {
        const resolved = path.resolve(String(p));
        readdirCounts.set(resolved, (readdirCounts.get(resolved) ?? 0) + 1);
        if (resolved === path.resolve(lockedDir)) {
          const err = Object.assign(new Error("EACCES: permission denied"), { code: "EACCES" });
          return Promise.reject(err);
        }
        if (resolved === path.resolve(vanishedDir)) {
          const err = Object.assign(new Error("ENOENT: no such file or directory"), { code: "ENOENT" });
          return Promise.reject(err);
        }
        return origReaddir(p, ...rest);
      };
      (fs as unknown as { readFile: (...args: unknown[]) => Promise<unknown> }).readFile = (
        p: unknown,
        ...rest: unknown[]
      ) => {
        probedPaths.push(path.resolve(String(p)));
        return origReadFile(p, ...rest);
      };
      (fs as unknown as { access: (...args: unknown[]) => Promise<unknown> }).access = (
        p: unknown,
        ...rest: unknown[]
      ) => {
        probedPaths.push(path.resolve(String(p)));
        return origAccess(p, ...rest);
      };

      try {
        const snap = await buildWorkspaceSnapshot(tmpDir);
        assert.ok(snap);
        assert.doesNotMatch(snap, /scan timed out/);
        assert.match(snap, /web\/package\.json \(healthy-web\)/);
        assert.match(snap, /^Env: web\(pnpm, vitest\)$/m);
        assert.equal(readdirCounts.get(path.resolve(lockedDir)), 1);
        assert.equal(readdirCounts.get(path.resolve(vanishedDir)), 1);
        const doomedProbes = probedPaths.filter(
          (p) =>
            p.startsWith(path.resolve(lockedDir) + path.sep) ||
            p.startsWith(path.resolve(vanishedDir) + path.sep),
        );
        assert.deepEqual(
          doomedProbes,
          [],
          `Expected 0 manifest probes against unreadable subdirs, got: ${doomedProbes.join(", ")}`,
        );
      } finally {
        (fs as unknown as { readdir: (...args: unknown[]) => Promise<unknown> }).readdir = origReaddir;
        (fs as unknown as { readFile: (...args: unknown[]) => Promise<unknown> }).readFile = origReadFile;
        (fs as unknown as { access: (...args: unknown[]) => Promise<unknown> }).access = origAccess;
      }

      // 2. Real POSIX chmod 0o000 verification (skipped on Windows or root uid 0)
      if (process.platform !== "win32" && typeof process.getuid === "function" && process.getuid() !== 0) {
        const posixProbes: string[] = [];
        await fs.chmod(lockedDir, 0o000);
        try {
          (fs as unknown as { readFile: (...args: unknown[]) => Promise<unknown> }).readFile = (
            p: unknown,
            ...rest: unknown[]
          ) => {
            posixProbes.push(path.resolve(String(p)));
            return origReadFile(p, ...rest);
          };
          (fs as unknown as { access: (...args: unknown[]) => Promise<unknown> }).access = (
            p: unknown,
            ...rest: unknown[]
          ) => {
            posixProbes.push(path.resolve(String(p)));
            return origAccess(p, ...rest);
          };
          const posixSnap = await buildWorkspaceSnapshot(tmpDir);
          assert.ok(posixSnap);
          assert.doesNotMatch(posixSnap, /scan timed out/);
          assert.match(posixSnap, /web\/package\.json \(healthy-web\)/);
          const lockedProbes = posixProbes.filter((p) =>
            p.startsWith(path.resolve(lockedDir) + path.sep),
          );
          assert.deepEqual(
            lockedProbes,
            [],
            `Expected 0 manifest probes against chmod 000 dir, got: ${lockedProbes.join(", ")}`,
          );
        } finally {
          (fs as unknown as { readFile: (...args: unknown[]) => Promise<unknown> }).readFile = origReadFile;
          (fs as unknown as { access: (...args: unknown[]) => Promise<unknown> }).access = origAccess;
          await fs.chmod(lockedDir, 0o755);
        }
      }
    } finally {
      await fs.chmod(lockedDir, 0o755).catch(() => {});
      await fs.rm(tmpDir, { recursive: true, force: true });
    }
  });

  it("falls back to bounded hardened git status -uno on timeout and enforces <=1500 UTF-8 bytes", async () => {
    const repoDir = await fs.mkdtemp(path.join(os.tmpdir(), "agy-fast-git-uno-"));
    try {
      await fs.mkdir(path.join(repoDir, "packages", "app", "src"), { recursive: true });
      await fs.writeFile(
        path.join(repoDir, "package.json"),
        JSON.stringify({ name: "large-repo", type: "module", scripts: { test: "vitest run" } }),
        "utf8",
      );
      await fs.writeFile(path.join(repoDir, "pnpm-lock.yaml"), "lockfileVersion: '9.0'\n", "utf8");
      await fs.writeFile(path.join(repoDir, "packages", "app", "src", "main.ts"), "export const v = 1;\n", "utf8");

      execFileSync("git", ["init", "-q", "-b", "main"], { cwd: repoDir });
      execFileSync("git", ["config", "user.email", "test@example.com"], { cwd: repoDir });
      execFileSync("git", ["config", "user.name", "Test"], { cwd: repoDir });
      execFileSync("git", ["add", "."], { cwd: repoDir });
      execFileSync("git", ["commit", "-q", "-m", "feat: initial baseline"], { cwd: repoDir });

      // Modify a tracked file and add a new untracked file
      await fs.writeFile(path.join(repoDir, "packages", "app", "src", "main.ts"), "export const v = 2;\n", "utf8");
      await fs.writeFile(path.join(repoDir, "untracked-noise.txt"), "noise\n", "utf8");

      // 1. Primary git status times out -> real git status -uno fallback runs with hardened flags & tight timeout
      const capturedFallbackCalls: Array<{ args: string[]; timeoutMs?: number }> = [];
      const fallbackSnap = await buildWorkspaceSnapshot(repoDir, {
        gitTimeoutMs: 800,
        gitExec: async (bin, args, opts) => {
          if (args.includes("status") && !args.includes("-uno")) {
            return {
              exitCode: null,
              signal: "SIGTERM",
              timedOut: true,
              durationMs: 800,
              stdout: "",
              stderr: "",
              truncated: false,
            };
          }
          if (args.includes("status") && args.includes("-uno")) {
            capturedFallbackCalls.push({ args: [...args], timeoutMs: opts?.timeoutMs });
          }
          return execBinaryAsync(bin, args, opts);
        },
      });
      assert.ok(fallbackSnap);
      assert.ok(Buffer.byteLength(fallbackSnap, "utf8") <= 1500);
      assert.equal(capturedFallbackCalls.length, 1);
      const fb = capturedFallbackCalls[0]!;
      assert.ok(fb.args.includes("--no-optional-locks"));
      assert.ok(fb.args.includes("core.fsmonitor=false"));
      assert.ok(fb.args.includes("core.quotePath=false"));
      assert.ok(fb.args.includes("diff.external="));
      assert.ok(fb.args.includes("gpg.program=false"));
      assert.ok(fb.args.includes("--porcelain=v1"));
      assert.ok(fb.args.includes("--branch"));
      assert.ok(fb.args.includes("-uno"));
      assert.ok(
        typeof fb.timeoutMs === "number" && fb.timeoutMs > 0 && fb.timeoutMs <= 350,
        `Expected tight bounded -uno timeout <=350ms, got ${String(fb.timeoutMs)}`,
      );
      assert.match(fallbackSnap, /Git: branch `main`/);
      assert.match(
        fallbackSnap,
        /Modified \(1, untracked omitted on timeout\): M packages\/app\/src\/main\.ts/,
      );
      assert.doesNotMatch(fallbackSnap, /untracked-noise\.txt\b.*Modified/);
      assert.match(fallbackSnap, /feat: initial baseline/);

      // 2. Nested workspace also runs real `git status --porcelain=v1 --branch -uno -- .` cleanly
      const nestedDir = path.join(repoDir, "packages", "app");
      const nestedFallbackSnap = await buildWorkspaceSnapshot(nestedDir, {
        gitTimeoutMs: 800,
        gitExec: async (bin, args, opts) => {
          if (args.includes("status") && !args.includes("-uno")) {
            return {
              exitCode: null,
              signal: "SIGTERM",
              timedOut: true,
              durationMs: 800,
              stdout: "",
              stderr: "",
              truncated: false,
            };
          }
          return execBinaryAsync(bin, args, opts);
        },
      });
      assert.ok(nestedFallbackSnap);
      assert.match(nestedFallbackSnap, /Git: branch `main` \(repo root: \.\.\/\.\.\)/);
      assert.match(
        nestedFallbackSnap,
        /Modified \(1, untracked omitted on timeout\): M src\/main\.ts/,
      );

      // 3. Clean tracked tree on -uno fallback annotates clean line cleanly
      const cleanFallbackSnap = await buildWorkspaceSnapshot(repoDir, {
        gitTimeoutMs: 800,
        gitExec: async (_bin, args) => {
          if (args.includes("status") && !args.includes("-uno")) {
            return {
              exitCode: null,
              signal: "SIGTERM",
              timedOut: true,
              durationMs: 800,
              stdout: "",
              stderr: "",
              truncated: false,
            };
          }
          if (args.includes("status") && args.includes("-uno")) {
            return {
              exitCode: 0,
              signal: null,
              timedOut: false,
              durationMs: 15,
              stdout: "## main...origin/main\n",
              stderr: "",
              truncated: false,
            };
          }
          return {
            exitCode: 0,
            signal: null,
            timedOut: false,
            durationMs: 10,
            stdout: "abc1234 feat: initial baseline\n",
            stderr: "",
            truncated: false,
          };
        },
      });
      assert.ok(cleanFallbackSnap);
      assert.match(cleanFallbackSnap, /Git: branch `main`/);
      assert.match(cleanFallbackSnap, /Working tree: clean \(untracked omitted on timeout\)/);

      // 4. Non-timeout git status error must NOT trigger a -uno retry
      let unoCalledOnError = false;
      const errSnap = await buildWorkspaceSnapshot(repoDir, {
        gitExec: async (_bin, args) => {
          if (args.includes("-uno")) unoCalledOnError = true;
          if (args.includes("status")) {
            return {
              exitCode: 128,
              signal: null,
              timedOut: false,
              durationMs: 5,
              stdout: "",
              stderr: "fatal: index corrupt",
              truncated: false,
            };
          }
          return {
            exitCode: 0,
            signal: null,
            timedOut: false,
            durationMs: 5,
            stdout: "abc1234 feat: initial baseline\n",
            stderr: "",
            truncated: false,
          };
        },
      });
      assert.ok(errSnap);
      assert.equal(unoCalledOnError, false);
      assert.match(errSnap, /Working tree: unknown \(git status failed\)/);

      // 5. Combined heavy workspace with Env + CJK filenames + -uno fallback stays strictly <= 1500 UTF-8 bytes
      for (let i = 0; i < 16; i++) {
        await fs.writeFile(
          path.join(repoDir, `中文模块文件名称很长_${String(i).padStart(2, "0")}_🚀数据.ts`),
          "export {};\n",
          "utf8",
        );
      }
      const heavySnap = await buildWorkspaceSnapshot(repoDir, {
        maxChars: 1500,
        maxBytes: 1500,
        gitExec: async (bin, args, opts) => {
          if (args.includes("status") && !args.includes("-uno")) {
            return {
              exitCode: null,
              signal: "SIGTERM",
              timedOut: true,
              durationMs: 800,
              stdout: "",
              stderr: "",
              truncated: false,
            };
          }
          return execBinaryAsync(bin, args, opts);
        },
      });
      assert.ok(heavySnap);
      assert.ok(heavySnap.length <= 1500, `Expected <=1500 chars, got ${heavySnap.length}`);
      assert.ok(
        Buffer.byteLength(heavySnap, "utf8") <= 1500,
        `Expected <=1500 UTF-8 bytes, got ${Buffer.byteLength(heavySnap, "utf8")}`,
      );
      assert.equal(
        /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/.test(heavySnap),
        false,
        "Snapshot must not contain unpaired UTF-16 surrogates",
      );
      assert.match(heavySnap, /^Env: pnpm \| ESM \| test: vitest$/m);
      assert.match(heavySnap, /untracked omitted on timeout/);

      // Also verify SessionStart hook subprocess keeps Env + Project + Layout strictly <= 1500 UTF-8 bytes
      const hookRes = await runHook(JSON.stringify({ cwd: repoDir, workspacePaths: [repoDir] }));
      assert.equal(hookRes.code, 0);
      const hookMsg: string = JSON.parse(hookRes.stdout)?.injectSteps?.[0]?.systemMessage?.systemMessage;
      assert.ok(hookMsg);
      assert.ok(Buffer.byteLength(hookMsg, "utf8") <= 1500);
      assert.match(hookMsg, /^Env: pnpm \| ESM \| test: vitest$/m);
    } finally {
      await fs.rm(repoDir, { recursive: true, force: true });
    }
  });

  it("anchors pyproject.toml and Cargo.toml table detection against prefix and comment false positives", async () => {
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "agy-fast-toml-anchors-"));
    try {
      await fs.writeFile(
        path.join(tmpDir, "pyproject.toml"),
        [
          "[project]",
          'name = "false-pos-demo"',
          "",
          "# [tool.ruff]",
          "# [tool.pytest.ini_options]",
          "[tool.uvicorn]",
          "port = 8000",
          "",
          "[tool.uvloop]",
          "enabled = true",
          "",
          "[tool.pytest-cov]",
          "branch = true",
          "",
        ].join("\n"),
        "utf8",
      );
      await fs.writeFile(
        path.join(tmpDir, "Cargo.toml"),
        [
          "[package]",
          'name = "demo"',
          "# [workspace]",
          'note = "mentions [workspace] inline"',
          "",
        ].join("\n"),
        "utf8",
      );

      const falsePosSnap = await buildWorkspaceSnapshot(tmpDir, { scanTimeoutMs: 5000 });
      assert.ok(falsePosSnap);
      assert.match(falsePosSnap, /^  - pyproject\.toml$/m);
      assert.match(falsePosSnap, /^  - Cargo\.toml$/m);
      assert.doesNotMatch(falsePosSnap, /pyproject\.toml \(|Cargo\.toml \(workspace\)|test: pytest/);

      await fs.writeFile(
        path.join(tmpDir, "pyproject.toml"),
        [
          "[project]",
          'name = "real-tables-demo"',
          "",
          "[tool.pytest.ini_options]",
          'testpaths = ["tests"]',
          "",
          "[tool.ruff]",
          "line-length = 100",
          "",
          "[tool.mypy]",
          "strict = true",
          "",
          "[tool.poetry]",
          'version = "1.0.0"',
          "",
          "[[tool.uv.index]]",
          'url = "https://pypi.org/simple"',
          "",
        ].join("\n"),
        "utf8",
      );
      await fs.writeFile(
        path.join(tmpDir, "Cargo.toml"),
        [
          "# leading comment",
          "  [workspace]",
          'members = ["crates/*"]',
          "",
        ].join("\n"),
        "utf8",
      );

      const truePosSnap = await buildWorkspaceSnapshot(tmpDir, { scanTimeoutMs: 5000 });
      assert.ok(truePosSnap);
      assert.match(truePosSnap, /pyproject\.toml \(pytest, ruff, mypy, poetry, uv\)/);
      assert.match(truePosSnap, /test: pytest/);
      assert.match(truePosSnap, /Cargo\.toml \(workspace\)/);
    } finally {
      await fs.rm(tmpDir, { recursive: true, force: true });
    }
  });
});

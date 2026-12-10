import assert from "node:assert/strict";
import { execFileSync, spawn, spawnSync } from "node:child_process";
import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, before, describe, it } from "node:test";
import { isSpillEnabled } from "../src/utils/spill.js";

const INSTALL_SCRIPT = path.resolve(process.cwd(), "scripts", "install.mjs");
const INSTALL_SH = path.resolve(process.cwd(), "install.sh");
const INSTALL_PS1 = path.resolve(process.cwd(), "install.ps1");

describe("installer", () => {
  let fakeHome: string;
  let fakeProject: string;

  before(async () => {
    fakeHome = await fs.mkdtemp(path.join(os.tmpdir(), "agy-fast-home-"));
    fakeProject = await fs.mkdtemp(path.join(os.tmpdir(), "agy-fast-proj-"));
  });

  after(async () => {
    await fs.rm(fakeHome, { recursive: true, force: true });
    await fs.rm(fakeProject, { recursive: true, force: true });
  });

  function makeIsolatedEnv(
    homeDir: string,
    extra: Record<string, string | undefined> = {},
  ): NodeJS.ProcessEnv {
    const env: NodeJS.ProcessEnv = { ...process.env, HOME: homeDir, USERPROFILE: homeDir };
    delete env.GEMINI_HOME;
    delete env.ANTIGRAVITY_APP_DATA_DIR;
    delete env.AGY_FAST_TOOLS;
    for (const [k, v] of Object.entries(extra)) {
      if (v === undefined) delete env[k];
      else env[k] = v;
    }
    return env;
  }

  it("installs, runs doctor, upgrades idempotently, and uninstalls cleanly in isolated HOME", async () => {
    const env = makeIsolatedEnv(fakeHome);
    const expectedDir = path.join(fakeHome, ".gemini", "config", "plugins", "agy-fast");

    const out1 = execFileSync(
      process.execPath,
      [INSTALL_SCRIPT, "install", "--no-enable"],
      { env, encoding: "utf8" },
    );
    assert.match(out1, /Installed agy-fast/);
    assert.match(out1, /MCP server\s+: OK \(5 tools:/);
    assert.match(out1, /SessionStart: OK/);

    // Verify all runtime files (including installer for self-doctor) are present and no node_modules copied
    for (const rel of [
      "plugin.json",
      "mcp_config.json",
      "hooks.json",
      "rules/AGENTS.md",
      "assets/logo.svg",
      "dist/mcp-server.mjs",
      "dist/session-start.mjs",
      "dist/benchmark.mjs",
      "dist/updater.mjs",
      "scripts/install.mjs",
    ]) {
      const stat = await fs.stat(path.join(expectedDir, rel));
      assert.ok(stat.isFile(), `Expected file ${rel}`);
    }
    await assert.rejects(fs.stat(path.join(expectedDir, "node_modules")));

    // Verify installed mcp_config.json enables eager tool loading for all 5 tools
    const installedMcpCfg = JSON.parse(
      await fs.readFile(path.join(expectedDir, "mcp_config.json"), "utf8"),
    ) as {
      mcpServers?: { fast?: { tools?: Record<string, { eager?: boolean }> } };
    };
    for (const toolName of ["batch_search", "apply_edits", "read_slices", "quick_outline", "run_checks"]) {
      assert.equal(
        installedMcpCfg.mcpServers?.fast?.tools?.[toolName]?.eager,
        true,
        `Expected ${toolName} to have eager: true in mcp_config.json`,
      );
    }

    // Doctor passes when run both from source and from installed directory
    const docOut = execFileSync(process.execPath, [INSTALL_SCRIPT, "doctor"], {
      env,
      encoding: "utf8",
    });
    assert.match(docOut, /MCP server\s+: OK/);
    assert.match(docOut, /Host compat\s+: editsFormat=auto/);
    assert.match(docOut, /Version\s+: v\d+\.\d+\.\d+/);
    assert.match(docOut, /Auto-update\s+: notify/);
    const cfgOut = execFileSync(
      process.execPath,
      [INSTALL_SCRIPT, "config", "--edits-format", "string"],
      { env, encoding: "utf8" },
    );
    assert.match(cfgOut, /editsFormat\s+: string/);
    const cfgDocOut = execFileSync(process.execPath, [INSTALL_SCRIPT, "doctor"], {
      env,
      encoding: "utf8",
    });
    assert.match(cfgDocOut, /Host compat\s+: editsFormat=string \(active edits schema: string/);
    execFileSync(process.execPath, [INSTALL_SCRIPT, "config", "--edits-format", "auto"], {
      env,
      encoding: "utf8",
    });
    const installedDocOut = execFileSync(
      process.execPath,
      [path.join(expectedDir, "scripts", "install.mjs"), "doctor"],
      { env, encoding: "utf8" },
    );
    assert.match(installedDocOut, /MCP server\s+: OK/);

    // Re-install over existing directory with --edits-format persists config cleanly
    execFileSync(
      process.execPath,
      [INSTALL_SCRIPT, "install", "--no-enable", "--edits-format", "string"],
      { env, encoding: "utf8" },
    );
    const afterInstallDoc = execFileSync(process.execPath, [INSTALL_SCRIPT, "doctor"], {
      env: { ...env, AGY_FAST_EDITS_FORMAT: "garbage", AGY_FAST_HOST: "garbage" },
      encoding: "utf8",
    });
    assert.match(afterInstallDoc, /Host compat\s+: editsFormat=string \(active edits schema: string/);
    assert.doesNotMatch(afterInstallDoc, /garbage/);
    execFileSync(process.execPath, [INSTALL_SCRIPT, "config", "--edits-format", "auto"], {
      env,
      encoding: "utf8",
    });

    // Uninstall removes directory
    const rmOut = execFileSync(
      process.execPath,
      [INSTALL_SCRIPT, "uninstall", "--no-enable"],
      { env, encoding: "utf8" },
    );
    assert.match(rmOut, /Removed agy-fast/);
    await assert.rejects(fs.stat(expectedDir));
  });

  it("supports --project and --link modes and valid shell syntax in install.sh", async () => {
    const env = makeIsolatedEnv(fakeHome);
    const projectTarget = path.join(fakeProject, ".agents", "plugins", "agy-fast");

    execFileSync(
      process.execPath,
      [INSTALL_SCRIPT, "install", "--project", fakeProject, "--no-enable"],
      { env, encoding: "utf8" },
    );
    assert.ok((await fs.stat(path.join(projectTarget, "plugin.json"))).isFile());

    const linkTarget = path.join(fakeHome, "linked-agy-fast");
    execFileSync(
      process.execPath,
      [INSTALL_SCRIPT, "install", "--target", linkTarget, "--link", "--no-enable"],
      { env, encoding: "utf8" },
    );
    assert.ok((await fs.lstat(linkTarget)).isSymbolicLink());

    // Shell syntax check and local invocation via install.sh (skip only on Windows when `sh` is absent)
    const runShTests =
      process.platform !== "win32" ||
      (() => {
        try {
          execFileSync("sh", ["-c", "exit 0"], { stdio: "ignore" });
          return true;
        } catch {
          return false;
        }
      })();
    if (runShTests) {
      execFileSync("sh", ["-n", INSTALL_SH], { encoding: "utf8" });
      const shTarget = path.join(fakeHome, "sh-installed-agy-fast");
      const shOut = execFileSync("sh", [INSTALL_SH, "--target", shTarget, "--no-enable"], {
        env,
        encoding: "utf8",
      });
      assert.match(shOut, /Installation complete/);

      // Subcommands forwarded cleanly via install.sh (doctor & uninstall must NOT install!)
      const shDoc = execFileSync("sh", [INSTALL_SH, "doctor", "--target", shTarget], {
        env,
        encoding: "utf8",
      });
      assert.match(shDoc, /MCP server\s+: OK/);

      const shUn = execFileSync("sh", [INSTALL_SH, "uninstall", "--target", shTarget], {
        env,
        encoding: "utf8",
      });
      assert.match(shUn, /Removed agy-fast/);
      await assert.rejects(fs.stat(shTarget));

      // Uninstall via install.sh on clean HOME must NOT accidentally install
      const cleanHome = await fs.mkdtemp(path.join(os.tmpdir(), "agy-fast-clean-"));
      try {
        const unOut = execFileSync("sh", [INSTALL_SH, "uninstall", "--no-enable"], {
          env: makeIsolatedEnv(cleanHome),
          encoding: "utf8",
        });
        assert.match(unOut, /Nothing to remove/);
        await assert.rejects(
          fs.stat(path.join(cleanHome, ".gemini", "config", "plugins", "agy-fast")),
        );
      } finally {
        await fs.rm(cleanHome, { recursive: true, force: true });
      }
    }

    // Missing --target value must fail with a clear error
    assert.throws(() => {
      execFileSync(process.execPath, [INSTALL_SCRIPT, "install", "--target"], {
        env,
        stdio: "pipe",
      });
    });

    // Verify uninstall refuses to delete the active source repo itself
    assert.throws(() => {
      execFileSync(
        process.execPath,
        [INSTALL_SCRIPT, "uninstall", "--target", process.cwd(), "--no-enable"],
        { env, stdio: "pipe" },
      );
    });
  });

  it("keeps install.ps1 safe for Windows PowerShell 5.1 irm | iex and single-arg splatting", async () => {
    const ps1 = await fs.readFile(INSTALL_PS1, "utf8");
    // Pure ASCII avoids Windows PowerShell 5.1 non-BOM UTF-8/CP936 misparsing
    assert.ok(/^[\x00-\x7f]*$/.test(ps1), "install.ps1 must stay pure ASCII");
    // Never splat a potentially unwrapped 1-element $forwardArgs directly after $installer
    assert.doesNotMatch(ps1, /& node\s+\$\w+\s+@forwardArgs/);
    assert.doesNotMatch(ps1, /& node\s+\(Join-Path[^)]+\)\s+@forwardArgs/);
    // Must guard exit so `irm ... | iex` does not close the user's interactive terminal
    assert.match(ps1, /if \(\$__agyFastWasFile\)\s*\{[\s\S]*exit \$__agyFastFinalExit/);
    assert.match(ps1, /System\.Collections\.Generic\.List\[string\]/);
    // Forward mcp/mcp-config, never fall back to CWD under irm | iex, and verify plugin identity
    assert.match(ps1, /"mcp"/);
    assert.match(ps1, /"mcp-config"/);
    assert.doesNotMatch(ps1, /Get-Location/);
    assert.match(ps1, /ConvertFrom-Json/);
    assert.match(ps1, /Test-LocalAgyFastRepo/);
  });

  it("isolates install.ps1 piped remote execution from CWD, hardens manifest/repo checks, and verifies behavior on pwsh & PowerShell 5.1", async () => {
    const ps1 = await fs.readFile(INSTALL_PS1, "utf8");
    // Must never fall back to CWD when invoked via piped `irm ... | iex`
    assert.doesNotMatch(ps1, /Get-Location/);
    assert.match(ps1, /if\s*\(\s*\$IsFile\s+-and\s+-not\s+\[string\]::IsNullOrWhiteSpace\(\$ScriptRoot\)\s+-and\s+\(Test-LocalAgyFastRepo\s+-Candidate\s+\$ScriptRoot\)\s*\)/);
    // Strict JSON object/string/case-sensitive manifest validation (key + value, no array coercion/unwrapping)
    assert.match(ps1, /ConvertFrom-Json\s+-InputObject\s+\$trimmedManifest/);
    assert.match(ps1, /\$manifest\s+-is\s+\[pscustomobject\]/);
    assert.match(ps1, /\$prop\.Name\s+-ceq\s+"name"/);
    assert.match(ps1, /\$prop\.Value\s+-is\s+\[string\]/);
    assert.match(ps1, /\$prop\.Value\s+-ceq\s+"agy-fast"/);
    // Platform-aware home resolution (with Windows HOMEDRIVE+HOMEPATH fallback), LiteralPath cleanup, and git option-injection guard
    assert.doesNotMatch(ps1, /Join-Path\s+\$env:USERPROFILE\b/);
    assert.match(ps1, /\$isWin\s*=\s*\(\$PSVersionTable\.PSVersion\.Major\s+-lt\s+6\)\s+-or\s+\$IsWindows/);
    assert.match(ps1, /\$env:HOMEDRIVE/);
    assert.match(ps1, /\$env:HOMEPATH/);
    assert.match(ps1, /Test-Path\s+-LiteralPath\s+\$tmpClone/);
    assert.match(ps1, /Remove-Item\s+-LiteralPath\s+\$tmpClone/);
    assert.match(ps1, /& git clone --depth 1 -- \$repoUrl \$tmpClone/);

    // Validate AST syntax AND real behavioral execution across every installed PowerShell engine
    // (on Windows CI, both pwsh 7 AND Windows PowerShell 5.1 are exercised — no early `break`).
    const psCandidates = process.platform === "win32" ? ["pwsh", "powershell.exe"] : ["pwsh"];
    const availableBins: string[] = [];
    for (const bin of psCandidates) {
      const parseRes = spawnSync(
        bin,
        [
          "-NoProfile",
          "-NonInteractive",
          "-Command",
          "$t = $null; $e = $null; [void][System.Management.Automation.Language.Parser]::ParseFile($env:AGY_TEST_PS1_PATH, [ref]$t, [ref]$e); if ($e.Count -gt 0) { $e | ForEach-Object { [Console]::Error.WriteLine($_.Message) }; exit 1 }",
        ],
        { env: { ...process.env, AGY_TEST_PS1_PATH: INSTALL_PS1 }, encoding: "utf8" },
      );
      if ((parseRes.error as NodeJS.ErrnoException | undefined)?.code === "ENOENT") continue;
      assert.equal(parseRes.error, undefined, `${bin} spawn failed: ${String(parseRes.error)}`);
      assert.equal(parseRes.status, 0, `${bin} failed to parse install.ps1: ${parseRes.stderr}`);
      availableBins.push(bin);
    }

    if (process.platform === "win32") {
      assert.ok(
        availableBins.includes("powershell.exe"),
        "Expected Windows PowerShell 5.1 (powershell.exe) to be exercised on Windows",
      );
    }

    if (availableBins.length === 0) return;

    const psSandbox = await fs.mkdtemp(path.join(os.tmpdir(), "agy-fast-ps1-safety-"));
    try {
      const project = path.join(psSandbox, "decoy-workspace");
      const binDir = path.join(psSandbox, "bin");
      const localRepo = path.join(psSandbox, "local-repo");
      const psHome = path.join(psSandbox, "home");
      await fs.mkdir(path.join(project, "scripts"), { recursive: true });
      await fs.mkdir(binDir, { recursive: true });
      await fs.mkdir(path.join(localRepo, "scripts"), { recursive: true });
      await fs.mkdir(psHome, { recursive: true });

      // Decoy workspace pretends to be agy-fast
      await fs.writeFile(path.join(project, "plugin.json"), JSON.stringify({ name: "agy-fast" }), "utf8");
      await fs.writeFile(
        path.join(project, "scripts", "install.mjs"),
        'console.log("DECOY_EXECUTED");\n',
        "utf8",
      );

      // Stub git binary that proves remote clone path was selected without hitting network
      if (process.platform === "win32") {
        await fs.writeFile(
          path.join(binDir, "git.cmd"),
          "@echo off\r\necho REMOTE_CLONE_ATTEMPT 1>&2\r\nexit /b 19\r\n",
          "utf8",
        );
      } else {
        const fakeGit = path.join(binDir, "git");
        await fs.writeFile(fakeGit, "#!/bin/sh\necho REMOTE_CLONE_ATTEMPT >&2\nexit 19\n", "utf8");
        await fs.chmod(fakeGit, 0o755);
      }

      const buildPsEnv = (extra: Record<string, string | undefined> = {}): NodeJS.ProcessEnv => {
        const env: NodeJS.ProcessEnv = { ...process.env };
        let origPath = "";
        for (const k of Object.keys(env)) {
          if (k.toLowerCase() === "path") {
            origPath = origPath || env[k] || "";
            delete env[k];
          }
        }
        const nodeDir = path.dirname(process.execPath);
        env.PATH = `${binDir}${path.delimiter}${nodeDir}${origPath ? `${path.delimiter}${origPath}` : ""}`;
        env.HOME = psHome;
        env.USERPROFILE = psHome;
        delete env.AGY_FAST_REPO;
        for (const [k, v] of Object.entries(extra)) {
          if (v === undefined) delete env[k];
          else env[k] = v;
        }
        return env;
      };

      await fs.copyFile(INSTALL_PS1, path.join(localRepo, "install.ps1"));
      await fs.writeFile(
        path.join(localRepo, "scripts", "install.mjs"),
        'console.log("LOCAL_INSTALLER", process.argv.slice(2).join(" "));\n',
        "utf8",
      );

      for (const bin of availableBins) {
        const baseFlags =
          process.platform === "win32"
            ? ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass"]
            : ["-NoProfile", "-NonInteractive"];

        // 1. Piped `irm | iex` inside decoy CWD must NEVER execute decoy scripts/install.mjs
        const pipedRes = spawnSync(
          bin,
          [
            ...baseFlags,
            "-Command",
            "$src = Get-Content -LiteralPath $env:AGY_TEST_PS1_PATH -Raw; Invoke-Expression $src",
          ],
          {
            cwd: project,
            env: buildPsEnv({ AGY_TEST_PS1_PATH: INSTALL_PS1 }),
            encoding: "utf8",
          },
        );
        const pipedCombined = `${pipedRes.stdout}\n${pipedRes.stderr}`;
        assert.doesNotMatch(pipedCombined, /DECOY_EXECUTED/, `${bin}: piped iex executed CWD decoy`);
        assert.match(pipedCombined, /REMOTE_CLONE_ATTEMPT/, `${bin}: piped iex did not reach remote clone`);

        // 2. Explicit local file invocation from another CWD executes sibling scripts/install.mjs
        await fs.writeFile(
          path.join(localRepo, "plugin.json"),
          JSON.stringify({ name: "agy-fast" }),
          "utf8",
        );
        const localRes = spawnSync(
          bin,
          [...baseFlags, "-File", path.join(localRepo, "install.ps1"), "doctor"],
          {
            cwd: project,
            env: buildPsEnv(),
            encoding: "utf8",
          },
        );
        assert.equal(localRes.status, 0, `${bin}: local install.ps1 failed: ${localRes.stderr}`);
        assert.match(localRes.stdout, /LOCAL_INSTALLER doctor/);
        assert.doesNotMatch(`${localRes.stdout}\n${localRes.stderr}`, /REMOTE_CLONE_ATTEMPT/);

        // 3. Foreign / array-coercion / single-element-array / key-or-value case-mismatch manifests reject local execution
        const invalidManifests = [
          JSON.stringify({ name: "other" }),
          JSON.stringify({ name: ["agy-fast", "evil"] }),
          JSON.stringify([{ name: "agy-fast" }]),
          JSON.stringify({ name: "AGY-FAST" }),
          JSON.stringify({ Name: "agy-fast" }),
        ];
        for (const badJson of invalidManifests) {
          await fs.writeFile(path.join(localRepo, "plugin.json"), badJson, "utf8");
          const badRes = spawnSync(
            bin,
            [...baseFlags, "-File", path.join(localRepo, "install.ps1")],
            {
              cwd: project,
              env: buildPsEnv(),
              encoding: "utf8",
            },
          );
          const badCombined = `${badRes.stdout}\n${badRes.stderr}`;
          assert.equal(badRes.status, 19, `${bin}: expected stub git exit 19 for ${badJson}, got ${badRes.status}: ${badCombined}`);
          assert.match(badCombined, /REMOTE_CLONE_ATTEMPT/, `${bin}: expected remote clone for ${badJson}`);
          assert.doesNotMatch(badCombined, /LOCAL_INSTALLER/, `${bin}: executed local installer for ${badJson}`);
        }

        // 4. Rejects dash-prefixed AGY_FAST_REPO before invoking git
        const dashRepoRes = spawnSync(
          bin,
          [...baseFlags, "-File", path.join(localRepo, "install.ps1")],
          {
            cwd: project,
            env: buildPsEnv({ AGY_FAST_REPO: "--upload-pack=evil" }),
            encoding: "utf8",
          },
        );
        const dashCombined = `${dashRepoRes.stdout}\n${dashRepoRes.stderr}`;
        assert.equal(dashRepoRes.status, 1, `${bin}: expected exit 1 for dash-prefixed repo`);
        assert.match(dashCombined, /must not start with '-'/);
        assert.doesNotMatch(dashCombined, /REMOTE_CLONE_ATTEMPT/);
      }
    } finally {
      await fs.rm(psSandbox, { recursive: true, force: true });
    }
  });

  it("protects source repo across symlink/case variants, rejects ancestors and non-plugin dirs, and handles empty/symlink targets safely", async () => {
    const env = makeIsolatedEnv(fakeHome);
    const linkType = process.platform === "win32" ? "junction" : "dir";
    const run = (args: string[]) =>
      execFileSync(process.execPath, args, { env, encoding: "utf8", stdio: "pipe" });
    const expectFail = (args: string[], pattern: RegExp) => {
      assert.throws(() => run(args), (err: unknown) => {
        assert.match(String((err as { stderr?: string })?.stderr ?? ""), pattern);
        return true;
      });
    };

    const sandbox = await fs.mkdtemp(path.join(os.tmpdir(), "agy-fast-safety-"));
    const parentAlias = path.join(sandbox, "repo-parent-link");
    try {
      // 1. Symlinked-parent & case-variant same-directory protection
      await fs.symlink(path.dirname(process.cwd()), parentAlias, linkType);
      const aliasedRepo = path.join(parentAlias, path.basename(process.cwd()));
      assert.match(
        run([INSTALL_SCRIPT, "install", "--target", aliasedRepo, "--no-enable"]),
        /Repository is already at target plugin directory/,
      );
      expectFail(
        [INSTALL_SCRIPT, "uninstall", "--target", aliasedRepo, "--no-enable"],
        /Refusing to delete the active source repository/,
      );
      assert.ok((await fs.stat(path.join(process.cwd(), "src"))).isDirectory());

      if (process.platform === "win32" || process.platform === "darwin") {
        const cwd = process.cwd();
        const caseVariant = cwd.toLowerCase() === cwd ? cwd.toUpperCase() : cwd.toLowerCase();
        assert.notEqual(caseVariant, cwd);
        assert.match(
          run([INSTALL_SCRIPT, "install", "--target", caseVariant, "--no-enable"]),
          /Repository is already at target plugin directory/,
        );
        expectFail(
          [INSTALL_SCRIPT, "uninstall", "--target", caseVariant, "--no-enable"],
          /Refusing to delete the active source repository/,
        );
        assert.ok((await fs.stat(path.join(cwd, "src"))).isDirectory());
      }

      // 2. Reject ancestor directory of REPO_ROOT even with a matching plugin.json
      const ancestorDir = path.join(sandbox, "ancestor-root");
      const nestedRepo = path.join(ancestorDir, "nested-repo");
      run([INSTALL_SCRIPT, "install", "--target", nestedRepo, "--no-enable"]);
      await fs.mkdir(path.join(nestedRepo, "src"), { recursive: true });
      await fs.writeFile(path.join(ancestorDir, "plugin.json"), JSON.stringify({ name: "agy-fast" }), "utf8");
      const nestedInstaller = path.join(nestedRepo, "scripts", "install.mjs");
      expectFail([nestedInstaller, "install", "--target", ancestorDir, "--no-enable"], /ancestor directory/);
      expectFail([nestedInstaller, "install", "--target", ancestorDir, "--link", "--no-enable"], /ancestor directory/);
      expectFail([nestedInstaller, "uninstall", "--target", ancestorDir, "--no-enable"], /ancestor directory/);
      assert.ok((await fs.stat(path.join(nestedRepo, "src"))).isDirectory());

      // 3. Reject non-empty non-agy-fast target dirs, other plugins, and regular files
      const nonPluginDir = path.join(sandbox, "user-projects");
      await fs.mkdir(nonPluginDir, { recursive: true });
      const keepUserFile = path.join(nonPluginDir, "important.txt");
      await fs.writeFile(keepUserFile, "do-not-delete", "utf8");
      expectFail([INSTALL_SCRIPT, "install", "--target", nonPluginDir, "--no-enable"], /Refusing to delete non-empty directory/);
      expectFail([INSTALL_SCRIPT, "install", "--target", nonPluginDir, "--link", "--no-enable"], /Refusing to delete non-empty directory/);
      expectFail([INSTALL_SCRIPT, "uninstall", "--target", nonPluginDir, "--no-enable"], /Refusing to delete non-empty directory/);
      assert.equal(await fs.readFile(keepUserFile, "utf8"), "do-not-delete");

      const otherPluginDir = path.join(sandbox, "other-plugin");
      await fs.mkdir(otherPluginDir, { recursive: true });
      await fs.writeFile(path.join(otherPluginDir, "plugin.json"), JSON.stringify({ name: "other-plugin" }), "utf8");
      expectFail([INSTALL_SCRIPT, "install", "--target", otherPluginDir, "--no-enable"], /Refusing to delete non-empty directory/);
      expectFail([INSTALL_SCRIPT, "uninstall", "--target", otherPluginDir, "--no-enable"], /Refusing to delete non-empty directory/);

      const regularFileTarget = path.join(sandbox, "regular-file.txt");
      await fs.writeFile(regularFileTarget, "keep-file", "utf8");
      expectFail([INSTALL_SCRIPT, "install", "--target", regularFileTarget, "--no-enable"], /Refusing to delete/);
      expectFail([INSTALL_SCRIPT, "uninstall", "--target", regularFileTarget, "--no-enable"], /Refusing to delete/);
      assert.equal(await fs.readFile(regularFileTarget, "utf8"), "keep-file");

      // 4. Empty dir, overwrite upgrade, self-uninstall (no src/), and symlink/broken-link safety
      const emptyForInstall = path.join(sandbox, "empty-install");
      await fs.mkdir(emptyForInstall, { recursive: true });
      run([INSTALL_SCRIPT, "install", "--target", emptyForInstall, "--no-enable"]);
      const staleMarker = path.join(emptyForInstall, "stale.tmp");
      await fs.writeFile(staleMarker, "old", "utf8");
      run([INSTALL_SCRIPT, "install", "--target", emptyForInstall, "--no-enable"]);
      await assert.rejects(fs.stat(staleMarker));
      run([path.join(emptyForInstall, "scripts", "install.mjs"), "uninstall", "--target", emptyForInstall, "--no-enable"]);
      await assert.rejects(fs.lstat(emptyForInstall));

      const emptyForUninstall = path.join(sandbox, "empty-uninstall");
      await fs.mkdir(emptyForUninstall, { recursive: true });
      run([INSTALL_SCRIPT, "uninstall", "--target", emptyForUninstall, "--no-enable"]);
      await assert.rejects(fs.lstat(emptyForUninstall));

      const repoLinkTarget = path.join(sandbox, "dev-link");
      run([INSTALL_SCRIPT, "install", "--target", repoLinkTarget, "--link", "--no-enable"]);
      const symlinkInstaller = path.join(repoLinkTarget, "scripts", "install.mjs");
      run(["--preserve-symlinks-main", symlinkInstaller, "install", "--target", repoLinkTarget, "--link", "--no-enable"]);
      assert.equal(await fs.realpath(repoLinkTarget), await fs.realpath(process.cwd()));
      run(["--preserve-symlinks-main", symlinkInstaller, "install", "--target", repoLinkTarget, "--no-enable"]);
      assert.ok(!(await fs.lstat(repoLinkTarget)).isSymbolicLink());
      assert.ok((await fs.stat(path.join(repoLinkTarget, "plugin.json"))).isFile());
      run([INSTALL_SCRIPT, "install", "--target", repoLinkTarget, "--link", "--no-enable"]);
      run([INSTALL_SCRIPT, "uninstall", "--target", repoLinkTarget, "--no-enable"]);
      await assert.rejects(fs.lstat(repoLinkTarget));
      assert.ok((await fs.stat(path.join(process.cwd(), "src"))).isDirectory());

      const extLink = path.join(sandbox, "ext-link-rm");
      await fs.symlink(nonPluginDir, extLink, linkType);
      run([INSTALL_SCRIPT, "uninstall", "--target", extLink, "--no-enable"]);
      await assert.rejects(fs.lstat(extLink));
      assert.equal(await fs.readFile(keepUserFile, "utf8"), "do-not-delete");

      const deadTarget = path.join(sandbox, "dead-target");
      const brokenLink = path.join(sandbox, "broken-link");
      await fs.mkdir(deadTarget, { recursive: true });
      await fs.symlink(deadTarget, brokenLink, linkType);
      await fs.rmdir(deadTarget);
      run([INSTALL_SCRIPT, "uninstall", "--target", brokenLink, "--no-enable"]);
      await assert.rejects(fs.lstat(brokenLink));
    } finally {
      await fs.unlink(parentAlias).catch(() => {});
      await fs.rm(sandbox, { recursive: true, force: true });
    }
  });

  it("auto-syncs global install, doctor, and uninstall across T3 Code ACP and isolated GEMINI_HOME profiles", async () => {
    const acpHome = await fs.mkdtemp(path.join(os.tmpdir(), "agy-fast-acp-home-"));
    const customGeminiHome = await fs.mkdtemp(path.join(os.tmpdir(), "agy-fast-gemini-home-"));
    try {
      const t3ProfileRoot = path.join(
        acpHome,
        ".t3",
        "userdata",
        "providers",
        "antigravity",
        "ac0a3dfd12345678",
      );
      const t3ConfigPath = path.join(t3ProfileRoot, "config", "config.json");
      await fs.mkdir(path.dirname(t3ConfigPath), { recursive: true });
      await fs.mkdir(path.join(t3ProfileRoot, "antigravity-acp"), { recursive: true });
      await fs.writeFile(
        t3ConfigPath,
        JSON.stringify({ plugins: { swarm: { enabled: true } } }, null, 2) + "\n",
        "utf8",
      );
      await fs.mkdir(path.join(customGeminiHome, "config"), { recursive: true });

      const env = makeIsolatedEnv(acpHome, { GEMINI_HOME: customGeminiHome });
      const primaryDir = path.join(acpHome, ".gemini", "config", "plugins", "agy-fast");
      const t3PluginDir = path.join(t3ProfileRoot, "config", "plugins", "agy-fast");
      const envPluginDir = path.join(customGeminiHome, "config", "plugins", "agy-fast");

      // 1. Global install automatically syncs both T3 Code ACP profile and isolated GEMINI_HOME
      const out = execFileSync(process.execPath, [INSTALL_SCRIPT, "install", "--no-enable"], {
        env,
        encoding: "utf8",
      });
      assert.match(out, /Synced T3 Code ACP \(ac0a3dfd\)/);
      assert.match(out, /Synced GEMINI_HOME/);
      assert.match(out, /T3 Code ACP \(ac0a3dfd\): OK/);
      assert.match(out, /GEMINI_HOME: OK/);
      if (process.platform === "win32") {
        assert.match(out, /Synced T3 Code ACP \(ac0a3dfd\) \(copied\)/);
        const t3Stat = await fs.lstat(t3PluginDir);
        const envStat = await fs.lstat(envPluginDir);
        assert.equal(t3Stat.isSymbolicLink(), false);
        assert.equal(t3Stat.isDirectory(), true);
        assert.equal(envStat.isSymbolicLink(), false);
        assert.equal(envStat.isDirectory(), true);
      } else {
        assert.equal((await fs.lstat(t3PluginDir)).isSymbolicLink(), true);
        assert.equal((await fs.lstat(envPluginDir)).isSymbolicLink(), true);
      }
      assert.ok((await fs.stat(path.join(t3PluginDir, "dist", "mcp-server.mjs"))).isFile());
      assert.ok((await fs.stat(path.join(envPluginDir, "plugin.json"))).isFile());
      // Existing T3 config.json must stay untouched
      const t3CfgAfter = JSON.parse(await fs.readFile(t3ConfigPath, "utf8"));
      assert.deepEqual(t3CfgAfter, { plugins: { swarm: { enabled: true } } });

      // 2. --no-acp opts out of syncing isolated profiles; doctor reports MISSING when removed
      await fs.rm(t3PluginDir, { recursive: true, force: true });
      execFileSync(process.execPath, [INSTALL_SCRIPT, "install", "--no-enable", "--no-acp"], {
        env,
        encoding: "utf8",
      });
      await assert.rejects(fs.lstat(t3PluginDir));
      const docMissing = execFileSync(process.execPath, [INSTALL_SCRIPT, "doctor"], {
        env,
        encoding: "utf8",
      });
      assert.match(docMissing, /T3 Code ACP \(ac0a3dfd\): MISSING/);

      // 3. --project / --target installs never touch T3 Code ACP profiles
      const customTarget = path.join(acpHome, "custom-only-target");
      execFileSync(
        process.execPath,
        [INSTALL_SCRIPT, "install", "--target", customTarget, "--no-enable"],
        { env, encoding: "utf8" },
      );
      await assert.rejects(fs.lstat(t3PluginDir));

      // 4. --link dev mode links isolated profiles directly to repo root (no chained symlinks)
      const linkOut = execFileSync(process.execPath, [INSTALL_SCRIPT, "install", "--link", "--no-enable"], {
        env,
        encoding: "utf8",
      });
      if (process.platform === "win32") {
        assert.match(linkOut, /NTFS junctions in config\/plugins\//);
      }
      assert.equal(await fs.realpath(t3PluginDir), await fs.realpath(process.cwd()));
      assert.equal(await fs.realpath(primaryDir), await fs.realpath(process.cwd()));

      // 5. Global uninstall removes primary AND all isolated ACP/GEMINI_HOME links without touching config.json
      const unOut = execFileSync(process.execPath, [INSTALL_SCRIPT, "uninstall", "--no-enable"], {
        env,
        encoding: "utf8",
      });
      assert.match(unOut, /Removed agy-fast from .*T3 Code ACP/);
      assert.match(unOut, /Removed agy-fast from .*GEMINI_HOME/);
      await assert.rejects(fs.lstat(primaryDir));
      await assert.rejects(fs.lstat(t3PluginDir));
      await assert.rejects(fs.lstat(envPluginDir));
      assert.ok((await fs.stat(t3ConfigPath)).isFile());

      // 6. Safety guard refuses to delete non-agy-fast user files in an isolated profile's target dir
      await fs.mkdir(t3PluginDir, { recursive: true });
      const userFile = path.join(t3PluginDir, "keep-me.txt");
      await fs.writeFile(userFile, "safe", "utf8");
      assert.throws(() => {
        execFileSync(process.execPath, [INSTALL_SCRIPT, "install", "--no-enable"], {
          env,
          stdio: "pipe",
        });
      });
      assert.equal(await fs.readFile(userFile, "utf8"), "safe");
    } finally {
      await fs.rm(acpHome, { recursive: true, force: true });
      await fs.rm(customGeminiHome, { recursive: true, force: true });
    }
  });

  it("copies isolated ACP profiles on Windows, flags legacy Windows junctions in doctor, and surfaces copied version drift", async () => {
    const winHome = await fs.mkdtemp(path.join(os.tmpdir(), "agy-fast-win-iso-"));
    try {
      const t3ProfileRoot = path.join(
        winHome,
        ".t3",
        "userdata",
        "providers",
        "antigravity",
        "win12345abcdef00",
      );
      await fs.mkdir(path.join(t3ProfileRoot, "config"), { recursive: true });
      await fs.mkdir(path.join(t3ProfileRoot, "antigravity-acp"), { recursive: true });

      const env = makeIsolatedEnv(winHome, {
        AGY_FAST_TOOL_LOADING: undefined,
        AGY_FAST_PROFILE: undefined,
      });
      const primaryDir = path.join(winHome, ".gemini", "config", "plugins", "agy-fast");
      const t3PluginDir = path.join(t3ProfileRoot, "config", "plugins", "agy-fast");

      // 1. Initial install + user local rule in primary
      execFileSync(process.execPath, [INSTALL_SCRIPT, "install", "--no-enable"], {
        env,
        encoding: "utf8",
      });
      const primaryRule = "---\ntrigger: always_on\n---\n# Primary Local Rule\n";
      await fs.writeFile(path.join(primaryDir, "rules", "AGENTS.local.md"), primaryRule, "utf8");

      // 2. Cross-platform: copied isolated profile with stale version surfaces version-drift hint in doctor
      await fs.rm(t3PluginDir, { recursive: true, force: true });
      await fs.mkdir(path.join(t3PluginDir, "dist"), { recursive: true });
      await fs.writeFile(
        path.join(t3PluginDir, "plugin.json"),
        JSON.stringify({ name: "agy-fast", version: "0.0.1" }) + "\n",
        "utf8",
      );
      await fs.writeFile(path.join(t3PluginDir, "dist", "mcp-server.mjs"), "// stub\n", "utf8");

      const driftDoc = spawnSync(process.execPath, [INSTALL_SCRIPT, "doctor"], {
        env,
        encoding: "utf8",
      });
      assert.equal(driftDoc.status, 0, driftDoc.stderr);
      assert.match(
        driftDoc.stdout,
        /T3 Code ACP \(win12345\): OK \(installed v0\.0\.1; primary is v\d+\.\d+\.\d+ — run 'update' or 'install' to sync\)/,
      );

      // 2b. Cross-platform: doctor must NOT print 'primary is vunknown' when primary plugin.json lacks a valid version
      const primaryManifestPath = path.join(primaryDir, "plugin.json");
      const origPrimaryManifest = await fs.readFile(primaryManifestPath, "utf8");
      try {
        await fs.writeFile(primaryManifestPath, JSON.stringify({ name: "agy-fast" }) + "\n", "utf8");
        const unknownVerDoc = spawnSync(process.execPath, [INSTALL_SCRIPT, "doctor"], {
          env,
          encoding: "utf8",
        });
        assert.equal(unknownVerDoc.error, undefined);
        assert.match(unknownVerDoc.stdout, /Version\s+: vunknown/);
        assert.match(unknownVerDoc.stdout, /T3 Code ACP \(win12345\): OK \(installed v0\.0\.1\)/);
        assert.doesNotMatch(unknownVerDoc.stdout, /primary is vunknown/);
      } finally {
        await fs.writeFile(primaryManifestPath, origPrimaryManifest, "utf8");
      }

      if (process.platform === "win32") {
        // 3. Re-install on Windows syncs a real copied directory and seeds primary rules/*.local.md
        const installOut = execFileSync(
          process.execPath,
          [INSTALL_SCRIPT, "install", "--no-enable"],
          { env, encoding: "utf8" },
        );
        assert.match(installOut, /Synced T3 Code ACP \(win12345\) \(copied\)/);
        assert.match(installOut, /Seeded local rule file\(s\) from primary into T3 Code ACP \(win12345\): rules\/AGENTS\.local\.md/);
        const copiedStat = await fs.lstat(t3PluginDir);
        assert.equal(copiedStat.isSymbolicLink(), false);
        assert.equal(copiedStat.isDirectory(), true);
        assert.equal(
          await fs.readFile(path.join(t3PluginDir, "rules", "AGENTS.local.md"), "utf8"),
          primaryRule,
        );

        const okJsonRes = spawnSync(process.execPath, [INSTALL_SCRIPT, "doctor", "--json"], {
          env,
          encoding: "utf8",
        });
        assert.equal(okJsonRes.status, 0, okJsonRes.stderr);
        const okJson = JSON.parse(okJsonRes.stdout);
        assert.equal(okJson.ok, true);
        const okIso = okJson.isolatedProfiles.find((p: { label: string }) =>
          p.label.includes("win12345"),
        );
        assert.equal(okIso.status, "ok");
        assert.equal(okIso.mode, "copied");

        // 4. Legacy NTFS junction in isolated profile fails doctor (text + --json) instead of false green
        await fs.rm(t3PluginDir, { recursive: true, force: true });
        await fs.symlink(primaryDir, t3PluginDir, "junction");
        assert.equal((await fs.lstat(t3PluginDir)).isSymbolicLink(), true);

        const junctionTextRes = spawnSync(process.execPath, [INSTALL_SCRIPT, "doctor"], {
          env,
          encoding: "utf8",
        });
        assert.equal(junctionTextRes.status, 1);
        assert.match(
          junctionTextRes.stdout,
          /T3 Code ACP \(win12345\): UNSUPPORTED LINK .*Windows NTFS junctions in config\/plugins\/ are skipped by agy\.exe/,
        );

        const junctionJsonRes = spawnSync(
          process.execPath,
          [INSTALL_SCRIPT, "doctor", "--json"],
          { env, encoding: "utf8" },
        );
        assert.equal(junctionJsonRes.status, 1);
        const junctionJson = JSON.parse(junctionJsonRes.stdout);
        assert.equal(junctionJson.ok, false);
        const badIso = junctionJson.isolatedProfiles.find((p: { label: string }) =>
          p.label.includes("win12345"),
        );
        assert.equal(badIso.status, "unsupported-link");
        assert.equal(badIso.mode, "symlink");
        assert.equal(badIso.reason, "windows-junction-skipped-by-agy");

        // 5. Re-running install migrates the legacy junction to a real directory without touching primary
        execFileSync(process.execPath, [INSTALL_SCRIPT, "install", "--no-enable"], {
          env,
          encoding: "utf8",
        });
        assert.equal((await fs.lstat(t3PluginDir)).isSymbolicLink(), false);
        assert.equal(
          await fs.readFile(path.join(primaryDir, "rules", "AGENTS.local.md"), "utf8"),
          primaryRule,
        );
        assert.equal(
          await fs.readFile(path.join(t3PluginDir, "rules", "AGENTS.local.md"), "utf8"),
          primaryRule,
        );
        const fixedJsonRes = spawnSync(process.execPath, [INSTALL_SCRIPT, "doctor", "--json"], {
          env,
          encoding: "utf8",
        });
        assert.equal(fixedJsonRes.status, 0, fixedJsonRes.stderr);
        assert.equal(JSON.parse(fixedJsonRes.stdout).ok, true);

        // 6. Isolated-specific local rule overrides are never clobbered while new primary local rules are seeded
        const isolatedOverride = "---\ntrigger: always_on\n---\n# Isolated Override\n";
        const extraPrimaryRule = "---\ntrigger: always_on\n---\n# Extra Primary Rule\n";
        await fs.writeFile(path.join(t3PluginDir, "rules", "AGENTS.local.md"), isolatedOverride, "utf8");
        await fs.writeFile(path.join(primaryDir, "rules", "extra-primary.local.md"), extraPrimaryRule, "utf8");
        execFileSync(process.execPath, [INSTALL_SCRIPT, "install", "--no-enable"], {
          env,
          encoding: "utf8",
        });
        assert.equal(
          await fs.readFile(path.join(t3PluginDir, "rules", "AGENTS.local.md"), "utf8"),
          isolatedOverride,
        );
        assert.equal(
          await fs.readFile(path.join(t3PluginDir, "rules", "extra-primary.local.md"), "utf8"),
          extraPrimaryRule,
        );

        // 7. Windows isolated copy install --profile readonly propagates mcp_config.json tools to isolated profile
        execFileSync(
          process.execPath,
          [INSTALL_SCRIPT, "install", "--no-enable", "--profile", "readonly"],
          { env, encoding: "utf8" },
        );
        assert.equal((await fs.lstat(t3PluginDir)).isSymbolicLink(), false);
        const isoRoMcp = JSON.parse(
          await fs.readFile(path.join(t3PluginDir, "mcp_config.json"), "utf8"),
        );
        assert.deepEqual(isoRoMcp.mcpServers.fast.args.slice(-2), [
          "--tools",
          "batch_search,quick_outline,read_slices",
        ]);
        assert.deepEqual(Object.keys(isoRoMcp.mcpServers.fast.tools).sort(), [
          "batch_search",
          "quick_outline",
          "read_slices",
        ]);
      }
    } finally {
      await fs.rm(winHome, { recursive: true, force: true });
    }
  });

  it("does not destroy primary install or fail uninstall when $HOME is a symlink/junction aliased by GEMINI_HOME", async () => {
    const sandbox = await fs.mkdtemp(path.join(os.tmpdir(), "agy-fast-home-alias-"));
    const realHome = path.join(sandbox, "real-home");
    const linkHome = path.join(sandbox, "link-home");
    const realGemini = path.join(realHome, ".gemini");
    const separateGemini = path.join(sandbox, "separate-gemini");
    try {
      await fs.mkdir(path.join(realGemini, "config"), { recursive: true });
      await fs.mkdir(path.join(separateGemini, "config"), { recursive: true });
      await fs.symlink(realHome, linkHome, process.platform === "win32" ? "junction" : "dir");

      const aliasEnv = makeIsolatedEnv(linkHome, { GEMINI_HOME: realGemini });
      const primaryViaLink = path.join(linkHome, ".gemini", "config", "plugins", "agy-fast");
      const primaryViaReal = path.join(realGemini, "config", "plugins", "agy-fast");

      // 1. Copied global install: GEMINI_HOME aliases ~/.gemini -> must NOT delete primary or create self-loop
      const copyOut = execFileSync(process.execPath, [INSTALL_SCRIPT, "install", "--no-enable"], {
        env: aliasEnv,
        encoding: "utf8",
      });
      assert.doesNotMatch(copyOut, /Synced GEMINI_HOME/);
      const realStat = await fs.lstat(primaryViaReal);
      assert.equal(realStat.isSymbolicLink(), false);
      assert.equal(realStat.isDirectory(), true);
      assert.ok((await fs.stat(path.join(primaryViaReal, "dist", "mcp-server.mjs"))).isFile());

      // 2. --link global install + uninstall: must NOT double-unlink with ENOENT
      execFileSync(process.execPath, [INSTALL_SCRIPT, "install", "--link", "--no-enable"], {
        env: aliasEnv,
        encoding: "utf8",
      });
      assert.equal((await fs.lstat(primaryViaReal)).isSymbolicLink(), true);
      assert.equal(await fs.realpath(primaryViaLink), await fs.realpath(process.cwd()));
      execFileSync(process.execPath, [INSTALL_SCRIPT, "uninstall", "--no-enable"], {
        env: aliasEnv,
        encoding: "utf8",
      });
      await assert.rejects(fs.lstat(primaryViaReal));

      // 3. Separate GEMINI_HOME alongside symlinked $HOME still syncs and uninstalls normally
      const sepEnv = makeIsolatedEnv(linkHome, { GEMINI_HOME: separateGemini });
      const sepPluginDir = path.join(separateGemini, "config", "plugins", "agy-fast");
      const sepOut = execFileSync(process.execPath, [INSTALL_SCRIPT, "install", "--no-enable"], {
        env: sepEnv,
        encoding: "utf8",
      });
      assert.match(sepOut, /Synced GEMINI_HOME/);
      if (process.platform === "win32") {
        const sepStat = await fs.lstat(sepPluginDir);
        assert.equal(sepStat.isSymbolicLink(), false);
        assert.equal(sepStat.isDirectory(), true);
        assert.ok((await fs.stat(path.join(sepPluginDir, "dist", "mcp-server.mjs"))).isFile());
      } else {
        assert.equal(await fs.realpath(sepPluginDir), await fs.realpath(primaryViaReal));
      }
      execFileSync(process.execPath, [INSTALL_SCRIPT, "uninstall", "--no-enable"], {
        env: sepEnv,
        encoding: "utf8",
      });
      await assert.rejects(fs.lstat(primaryViaReal));
      await assert.rejects(fs.lstat(sepPluginDir));
    } finally {
      await fs.unlink(linkHome).catch(() => {});
      await fs.rm(sandbox, { recursive: true, force: true });
    }
  });

  it("preserves user-authored rules/*.local.md across re-installs while skipping symlinks and oversized files", async () => {
    const localRulesHome = await fs.mkdtemp(path.join(os.tmpdir(), "agy-fast-local-rules-"));
    const externalSecret = path.join(localRulesHome, "outside-secret.txt");
    try {
      const env = makeIsolatedEnv(localRulesHome);
      const pluginDir = path.join(localRulesHome, ".gemini", "config", "plugins", "agy-fast");
      await fs.writeFile(externalSecret, "do-not-copy", "utf8");

      // Initial install
      execFileSync(process.execPath, [INSTALL_SCRIPT, "install", "--no-enable"], {
        env,
        encoding: "utf8",
      });

      // Create user-authored local rules (ASCII + Unicode), plus unsafe symlink & >256KB file
      const localRulePath = path.join(pluginDir, "rules", "AGENTS.local.md");
      const unicodeRulePath = path.join(pluginDir, "rules", "团队规范.local.md");
      const symlinkRulePath = path.join(pluginDir, "rules", "evil.local.md");
      const hugeRulePath = path.join(pluginDir, "rules", "huge.local.md");
      await fs.writeFile(
        localRulePath,
        "---\ntrigger: always_on\n---\n# My Local Rules\nAlways run pytest.\n",
        "utf8",
      );
      await fs.writeFile(
        unicodeRulePath,
        "---\ntrigger: always_on\n---\n# 团队规则\n",
        "utf8",
      );
      await fs.writeFile(hugeRulePath, "x".repeat(300 * 1024), "utf8");
      await fs.symlink(externalSecret, symlinkRulePath).catch(() => {});

      // Re-install over existing directory
      const reinstallOut = execFileSync(
        process.execPath,
        [INSTALL_SCRIPT, "install", "--no-enable"],
        { env, encoding: "utf8" },
      );
      assert.match(reinstallOut, /Preserved local rule file\(s\):/);
      assert.match(reinstallOut, /Skipped unsafe\/oversized local rule file\(s\):/);
      assert.equal(
        await fs.readFile(localRulePath, "utf8"),
        "---\ntrigger: always_on\n---\n# My Local Rules\nAlways run pytest.\n",
      );
      assert.equal(
        await fs.readFile(unicodeRulePath, "utf8"),
        "---\ntrigger: always_on\n---\n# 团队规则\n",
      );
      await assert.rejects(fs.lstat(symlinkRulePath));
      await assert.rejects(fs.lstat(hugeRulePath));

      // Migrating an existing copied isolated GEMINI_HOME profile to symlink preserves its unique rules/*.local.md into primary
      const isoGemini = path.join(localRulesHome, "custom-gemini");
      const isoPluginDir = path.join(isoGemini, "config", "plugins", "agy-fast");
      await fs.mkdir(path.join(isoPluginDir, "rules"), { recursive: true });
      await fs.writeFile(path.join(isoPluginDir, "plugin.json"), '{"name":"agy-fast","version":"0.2.8"}\n', "utf8");
      await fs.writeFile(
        path.join(isoPluginDir, "rules", "iso-extra.local.md"),
        "---\ntrigger: always_on\n---\n# Isolated rule\n",
        "utf8",
      );
      const isoSyncOut = execFileSync(
        process.execPath,
        [INSTALL_SCRIPT, "install", "--no-enable"],
        { env: makeIsolatedEnv(localRulesHome, { GEMINI_HOME: isoGemini }), encoding: "utf8" },
      );
      if (process.platform === "win32") {
        assert.equal((await fs.lstat(isoPluginDir)).isSymbolicLink(), false);
        assert.equal(
          await fs.readFile(path.join(isoPluginDir, "rules", "iso-extra.local.md"), "utf8"),
          "---\ntrigger: always_on\n---\n# Isolated rule\n",
        );
        assert.equal(
          await fs.readFile(path.join(isoPluginDir, "rules", "AGENTS.local.md"), "utf8"),
          "---\ntrigger: always_on\n---\n# My Local Rules\nAlways run pytest.\n",
        );
        assert.match(isoSyncOut, /Seeded local rule file\(s\) from primary into GEMINI_HOME:/);
      } else {
        assert.match(isoSyncOut, /Migrated isolated local rule file\(s\) to primary plugin dir: rules\/iso-extra\.local\.md/);
        assert.equal(
          await fs.readFile(path.join(pluginDir, "rules", "iso-extra.local.md"), "utf8"),
          "---\ntrigger: always_on\n---\n# Isolated rule\n",
        );
      }

      // When rules/*.local.md lacks YAML frontmatter, doctor surfaces agy validate output + actionable frontmatter hint
      let hasAgy = false;
      try {
        execFileSync("agy", ["--version"], { stdio: "ignore" });
        hasAgy = true;
      } catch {
        hasAgy = false;
      }
      if (hasAgy) {
        await fs.writeFile(localRulePath, "# Missing frontmatter\n", "utf8");
        let doctorErrOut = "";
        try {
          execFileSync(process.execPath, [INSTALL_SCRIPT, "doctor"], {
            env,
            encoding: "utf8",
            stdio: "pipe",
          });
          assert.fail("Expected doctor to fail when local rule lacks frontmatter");
        } catch (err) {
          const e = err as { stdout?: string; stderr?: string };
          doctorErrOut = `${e.stdout ?? ""}\n${e.stderr ?? ""}`;
        }
        assert.match(doctorErrOut, /agy validate: FAILED/);
        assert.match(doctorErrOut, /trigger: always_on/);
      }
    } finally {
      await fs.rm(localRulesHome, { recursive: true, force: true });
    }
  });

  it("persists --tool-loading lazy|eager across config, doctor, and re-installs without dirtying git links", async () => {
    const modeHome = await fs.mkdtemp(path.join(os.tmpdir(), "agy-fast-tool-loading-"));
    try {
      const env: NodeJS.ProcessEnv = {
        ...process.env,
        HOME: modeHome,
        USERPROFILE: modeHome,
        AGY_FAST_AUTO_UPDATE: "off",
        AGY_FAST_CACHE_DIR: path.join(modeHome, ".gemini", "cache", "agy-fast"),
      };
      delete env.AGY_FAST_TOOL_LOADING;
      const pluginDir = path.join(modeHome, ".gemini", "config", "plugins", "agy-fast");
      const mcpConfigPath = path.join(pluginDir, "mcp_config.json");

      // 1. Install with --tool-loading lazy strips eager declarations while passing doctor & agy validate
      const installOut = execFileSync(
        process.execPath,
        [INSTALL_SCRIPT, "install", "--no-enable", "--no-acp", "--tool-loading", "lazy"],
        { env, encoding: "utf8" },
      );
      assert.match(installOut, /Tool loading: lazy \(0\/5 tools eager in mcp_config\.json\)/);
      const lazyCfg = JSON.parse(await fs.readFile(mcpConfigPath, "utf8"));
      assert.equal(lazyCfg.mcpServers.fast.tools, undefined);

      // 2. Plain re-install preserves persisted toolLoading: "lazy" from config.json
      execFileSync(
        process.execPath,
        [INSTALL_SCRIPT, "install", "--no-enable", "--no-acp"],
        { env, encoding: "utf8" },
      );
      const afterReinstall = JSON.parse(await fs.readFile(mcpConfigPath, "utf8"));
      assert.equal(afterReinstall.mcpServers.fast.tools, undefined);

      // 3. `config --tool-loading eager` flips installed mcp_config.json back to 5/5 eager in-place
      const eagerOut = execFileSync(
        process.execPath,
        [INSTALL_SCRIPT, "config", "--no-acp", "--tool-loading", "eager"],
        { env, encoding: "utf8" },
      );
      assert.match(eagerOut, /toolLoading\s*: eager/);
      assert.match(eagerOut, /Applied 'eager' mode/);
      const eagerCfg = JSON.parse(await fs.readFile(mcpConfigPath, "utf8"));
      assert.equal(eagerCfg.mcpServers.fast.tools.batch_search.eager, true);
      assert.equal(eagerCfg.mcpServers.fast.tools.quick_outline.eager, true);
      assert.equal(Object.keys(eagerCfg.mcpServers.fast.tools).length, 5);

      // 4. `config --tool-loading lazy` switches back cleanly in-place
      execFileSync(
        process.execPath,
        [INSTALL_SCRIPT, "config", "--no-acp", "--tool-loading", "lazy"],
        { env, encoding: "utf8" },
      );
      const backToLazy = JSON.parse(await fs.readFile(mcpConfigPath, "utf8"));
      assert.equal(backToLazy.mcpServers.fast.tools, undefined);

      // 5. `doctor` discovers bundled IDE ripgrep via AGY_FAST_IDE_ROOT, honors AGY_FAST_DISABLE_BUNDLED_RG=1,
      //    and prioritizes explicit AGY_FAST_RG_PATH (including custom basenames like rg-14) over PATH rg
      const fakeIdeRoot = path.join(modeHome, "fake-ide");
      const emptyPathDir = path.join(modeHome, "empty-path-bin");
      await fs.mkdir(emptyPathDir, { recursive: true });
      const rgBinName = process.platform === "win32" ? "rg.exe" : "rg";
      const fakeRgPath = path.join(
        fakeIdeRoot,
        process.platform === "darwin" ? "Resources" : "resources",
        "app",
        "node_modules",
        "@vscode",
        "ripgrep",
        "bin",
        rgBinName,
      );
      await fs.mkdir(path.dirname(fakeRgPath), { recursive: true });
      if (process.platform === "win32") {
        await fs.copyFile(process.execPath, fakeRgPath);
      } else {
        await fs.writeFile(fakeRgPath, "#!/bin/sh\necho 'ripgrep 14.0.0'\n", { mode: 0o755 });
      }
      const makeCleanPathEnv = (extra: Record<string, string | undefined>): NodeJS.ProcessEnv => {
        const res: NodeJS.ProcessEnv = { ...env };
        for (const k of Object.keys(res)) {
          if (k.toLowerCase() === "path") delete res[k];
        }
        delete res.AGY_FAST_GREPPER_PATH;
        delete res.AGY_FAST_RG_PATH;
        delete res.AGY_FAST_IDE_ROOT;
        delete res.AGY_FAST_DISABLE_BUNDLED_RG;
        res.PATH = emptyPathDir;
        for (const [k, v] of Object.entries(extra)) {
          if (v === undefined) delete res[k];
          else res[k] = v;
        }
        return res;
      };
      const bundledDocOut = execFileSync(
        process.execPath,
        [INSTALL_SCRIPT, "doctor", "--no-acp"],
        { env: makeCleanPathEnv({ AGY_FAST_IDE_ROOT: fakeIdeRoot }), encoding: "utf8" },
      );
      assert.match(bundledDocOut, /available via IDE bundle/);

      const disabledBundleOut = execFileSync(
        process.execPath,
        [INSTALL_SCRIPT, "doctor", "--no-acp"],
        {
          env: makeCleanPathEnv({
            AGY_FAST_IDE_ROOT: fakeIdeRoot,
            AGY_FAST_DISABLE_BUNDLED_RG: "1",
          }),
          encoding: "utf8",
        },
      );
      assert.match(disabledBundleOut, /ripgrep \(rg\): not found/);

      const emptyPathIsolatedOut = execFileSync(
        process.execPath,
        [INSTALL_SCRIPT, "doctor", "--no-acp"],
        {
          env: makeCleanPathEnv({
            PATH: "",
            AGY_FAST_IDE_ROOT: fakeIdeRoot,
          }),
          encoding: "utf8",
        },
      );
      assert.match(emptyPathIsolatedOut, /ripgrep \(rg\): not found/);

      const customRgBin = path.join(modeHome, process.platform === "win32" ? "rg-14.exe" : "rg-14");
      if (process.platform === "win32") {
        await fs.copyFile(process.execPath, customRgBin);
      } else {
        await fs.writeFile(customRgBin, "#!/bin/sh\necho 'ripgrep 14.1.0'\n", { mode: 0o755 });
      }
      const explicitRgOut = execFileSync(
        process.execPath,
        [INSTALL_SCRIPT, "doctor", "--no-acp"],
        { env: makeCleanPathEnv({ AGY_FAST_RG_PATH: customRgBin }), encoding: "utf8" },
      );
      assert.match(explicitRgOut, /available via AGY_FAST_RG_PATH/);

      const customGrepperBin = path.join(
        modeHome,
        process.platform === "win32" ? "grepper-custom.exe" : "grepper-custom",
      );
      if (process.platform === "win32") {
        await fs.copyFile(process.execPath, customGrepperBin);
      } else {
        await fs.writeFile(customGrepperBin, "#!/bin/sh\necho 'grepper 0.0.1'\n", { mode: 0o755 });
      }
      const explicitGrepperOut = execFileSync(
        process.execPath,
        [INSTALL_SCRIPT, "doctor", "--no-acp"],
        { env: makeCleanPathEnv({ AGY_FAST_GREPPER_PATH: customGrepperBin }), encoding: "utf8" },
      );
      assert.match(explicitGrepperOut, /available via AGY_FAST_GREPPER_PATH/);

      // 6. `update --check --channel main --repo ...` must NOT persist channel/repoUrl into config.json
      const updaterCfgPath = path.join(modeHome, ".gemini", "cache", "agy-fast", "config.json");
      const beforeCheckCfg = JSON.parse(await fs.readFile(updaterCfgPath, "utf8")) as Record<string, unknown>;
      try {
        execFileSync(
          process.execPath,
          [
            INSTALL_SCRIPT,
            "update",
            "--check",
            "--channel",
            "main",
            "--repo",
            "file:///nonexistent-agy-fast-repo",
            "--target",
            pluginDir,
          ],
          { env, encoding: "utf8", stdio: "pipe" },
        );
      } catch {
        // Expected failure on nonexistent repo URL
      }
      const afterCheckCfg = JSON.parse(await fs.readFile(updaterCfgPath, "utf8")) as Record<string, unknown>;
      assert.equal(afterCheckCfg.channel, beforeCheckCfg.channel);
      assert.equal(afterCheckCfg.repoUrl, beforeCheckCfg.repoUrl);

      // 7. Non-check `update` that exits with `skipped-*` (e.g. `skipped-locked`) must ALSO NOT persist channel/repoUrl
      const lockPath = path.join(modeHome, ".gemini", "cache", "agy-fast", "update.lock");
      await fs.writeFile(
        lockPath,
        JSON.stringify({ pid: process.pid, token: "active-test-lock", createdAt: new Date().toISOString() }),
        "utf8",
      );
      try {
        const lockedOut = execFileSync(
          process.execPath,
          [
            INSTALL_SCRIPT,
            "update",
            "--channel",
            "main",
            "--repo",
            "file:///nonexistent-agy-fast-repo",
            "--target",
            pluginDir,
          ],
          { env, encoding: "utf8" },
        );
        assert.match(lockedOut, /already in progress/i);
      } finally {
        await fs.rm(lockPath, { force: true });
      }
      const afterSkippedCfg = JSON.parse(await fs.readFile(updaterCfgPath, "utf8")) as Record<string, unknown>;
      assert.equal(afterSkippedCfg.channel, beforeCheckCfg.channel);
      assert.equal(afterSkippedCfg.repoUrl, beforeCheckCfg.repoUrl);
    } finally {
      await fs.rm(modeHome, { recursive: true, force: true });
    }
  });

  it("falls back to atomic in-place sync on EBUSY/EPERM copied dir and fails clearly for --link", async () => {
    const busyHome = await fs.mkdtemp(path.join(os.tmpdir(), "agy-fast-ebusy-"));
    const env = makeIsolatedEnv(busyHome);
    const targetDir = path.join(busyHome, ".gemini", "config", "plugins", "agy-fast");
    let locker: ReturnType<typeof spawn> | null = null;
    try {
      execFileSync(
        process.execPath,
        [INSTALL_SCRIPT, "install", "--no-enable", "--no-acp"],
        { env, encoding: "utf8" },
      );
      const customRuleContent = "---\ntrigger: always_on\n---\nkeep-me\n";
      await fs.writeFile(path.join(targetDir, "rules", "custom.local.md"), customRuleContent, "utf8");
      const targetManifestPath = path.join(targetDir, "plugin.json");
      const beforeManifest = JSON.parse(await fs.readFile(targetManifestPath, "utf8"));
      await fs.writeFile(
        targetManifestPath,
        JSON.stringify({ ...beforeManifest, version: "0.0.1-old" }, null, 2),
        "utf8",
      );

      // Hold a cwd lock inside targetDir (on Windows this causes EBUSY on rename/rmdir)
      locker = spawn(process.execPath, ["-e", 'console.log("READY"); setInterval(() => {}, 1000);'], {
        cwd: path.join(targetDir, "dist"),
        stdio: ["ignore", "pipe", "ignore"],
        windowsHide: true,
      });
      await new Promise<void>((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error("locker did not emit READY")), 5000);
        locker!.stdout!.on("data", (chunk: Buffer) => {
          if (chunk.toString("utf8").includes("READY")) {
            clearTimeout(timer);
            resolve();
          }
        });
        locker!.once("error", (e) => {
          clearTimeout(timer);
          reject(e);
        });
      });

      const reinstallOut = execFileSync(
        process.execPath,
        [INSTALL_SCRIPT, "install", "--no-enable", "--no-acp"],
        { env, encoding: "utf8" },
      );
      assert.match(reinstallOut, /Installed agy-fast/);
      if (process.platform === "win32") {
        assert.match(reinstallOut, /updated files atomically in-place/i);
      }
      const afterManifest = JSON.parse(await fs.readFile(targetManifestPath, "utf8"));
      assert.equal(afterManifest.version, beforeManifest.version);
      assert.equal(
        await fs.readFile(path.join(targetDir, "rules", "custom.local.md"), "utf8"),
        customRuleContent,
      );
      for (const dir of [targetDir, path.join(targetDir, "dist"), path.join(targetDir, "rules")]) {
        const entries = await fs.readdir(dir);
        assert.equal(entries.some((n) => n.includes(".agy-tmp.")), false);
      }
      const parentEntries = await fs.readdir(path.dirname(targetDir));
      assert.equal(parentEntries.some((n) => n.includes(".agy-trash-")), false);

      if (process.platform === "win32") {
        assert.throws(
          () =>
            execFileSync(
              process.execPath,
              [INSTALL_SCRIPT, "install", "--link", "--no-enable", "--no-acp"],
              { env, encoding: "utf8" },
            ),
          /Close the running host\/MCP process/i,
        );
        // Atomic rename failed before deleting plugin.json / custom.local.md, so both remain intact
        assert.equal(
          await fs.readFile(path.join(targetDir, "rules", "custom.local.md"), "utf8"),
          customRuleContent,
        );
        assert.equal(JSON.parse(await fs.readFile(targetManifestPath, "utf8")).name, "agy-fast");
      }
    } finally {
      if (locker && locker.exitCode === null && locker.signalCode === null) {
        const closed = new Promise<void>((resolve) => {
          locker!.once("close", () => resolve());
        });
        locker.kill("SIGKILL");
        await closed;
      }
      await fs.rm(busyHome, { recursive: true, force: true }).catch(() => {});
    }
  });

  it("starts standalone MCP server and forwards flags cleanly via 'mcp' subcommand", async () => {
    const mcpResult = await new Promise<{ code: number | null; stdout: string; stderr: string }>(
      (resolve, reject) => {
        const child = spawn(
          process.execPath,
          [INSTALL_SCRIPT, "mcp", "--schema-compat=minimal"],
          {
            stdio: ["pipe", "pipe", "pipe"],
            windowsHide: true,
            env: makeIsolatedEnv(fakeHome),
          },
        );
        let stdout = "";
        let stderr = "";
        const timer = setTimeout(() => {
          child.kill("SIGKILL");
          reject(new Error("install.mjs mcp timed out"));
        }, 10_000);
        timer.unref();
        child.stdout.on("data", (d) => (stdout += d.toString("utf8")));
        child.stderr.on("data", (d) => (stderr += d.toString("utf8")));
        child.on("error", (err) => {
          clearTimeout(timer);
          reject(err);
        });
        child.on("close", (code) => {
          clearTimeout(timer);
          resolve({ code, stdout, stderr });
        });
        child.stdin.write(
          `${JSON.stringify({
            jsonrpc: "2.0",
            id: 1,
            method: "initialize",
            params: { protocolVersion: "2025-03-26", capabilities: {} },
          })}\n${JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/list" })}\n`,
        );
        child.stdin.end();
      },
    );

    assert.equal(mcpResult.code, 0, mcpResult.stderr);
    assert.equal(mcpResult.stderr, "");
    const responses = mcpResult.stdout
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line));
    assert.equal(responses.length, 2);
    const tools = responses[1].result.tools as Array<{
      name: string;
      inputSchema: Record<string, unknown>;
    }>;
    assert.equal(tools.length, 5);
    assert.equal(
      JSON.stringify(tools).includes('"minimum"'),
      false,
      "forwarded --schema-compat=minimal must strip minimum constraints",
    );

    const cliOut = execFileSync(
      process.execPath,
      [INSTALL_SCRIPT, "mcp", "--cli", "outline", "package.json"],
      { env: makeIsolatedEnv(fakeHome), encoding: "utf8" },
    );
    assert.match(cliOut, /package\.json/);
  });

  it("installs and passes doctor even when ambient AGY_FAST_TOOLS is set", async () => {
    const ambientHome = await fs.mkdtemp(path.join(os.tmpdir(), "agy-fast-ambient-tools-"));
    try {
      const env = makeIsolatedEnv(ambientHome, {
        AGY_FAST_TOOLS: "batch_search,quick_outline,run_checks",
      });
      execFileSync(
        process.execPath,
        [INSTALL_SCRIPT, "install", "--no-enable", "--no-acp"],
        { env, encoding: "utf8" },
      );
      const doctorOut = execFileSync(
        process.execPath,
        [INSTALL_SCRIPT, "doctor"],
        { env, encoding: "utf8" },
      );
      assert.match(doctorOut, /MCP server\s+: OK \(5 tools:/);
    } finally {
      await fs.rm(ambientHome, { recursive: true, force: true });
    }
  });

  it("generates standard MCP JSON config snippets, valid Antigravity mcp_config, and tailored generic rules", async () => {
    const cfgHome = await fs.mkdtemp(path.join(os.tmpdir(), "agy-fast-mcpcfg-"));
    try {
      const env = makeIsolatedEnv(cfgHome);
      const customTarget = path.join(cfgHome, 'custom "$plugin"');
      const expectedPosix = path.join(customTarget, "dist", "mcp-server.mjs").split(path.sep).join("/");

      // 1. Default mcp-only JSON output + --schema-compat=minimal support
      const jsonOut = execFileSync(
        process.execPath,
        [INSTALL_SCRIPT, "mcp-config", "--quiet", "--target", customTarget],
        { env, encoding: "utf8" },
      );
      assert.deepEqual(JSON.parse(jsonOut).mcpServers["agy-fast"], {
        command: "node",
        args: [expectedPosix],
      });

      const minOut = execFileSync(
        process.execPath,
        [INSTALL_SCRIPT, "mcp-config", "--quiet", "--host=generic", "--schema-compat=minimal", "--target", customTarget],
        { env, encoding: "utf8" },
      );
      assert.deepEqual(JSON.parse(minOut).mcpServers["agy-fast"], {
        command: "node",
        args: [expectedPosix, "--schema-compat=minimal"],
      });

      // 2. Antigravity mcp_config.json uses tools.<name>.eager (no invalid toolLoading key) and respects --tool-loading lazy
      const agyOut = execFileSync(
        process.execPath,
        [INSTALL_SCRIPT, "mcp-config", "--quiet", "--host", "antigravity", "--target", customTarget],
        { env, encoding: "utf8" },
      );
      const agyCfg = JSON.parse(agyOut);
      assert.equal(agyCfg.mcpServers.fast.toolLoading, undefined);
      assert.equal(agyCfg.mcpServers.fast.tools.batch_search.eager, true);
      assert.equal(agyCfg.mcpServers.fast.tools.run_checks.eager, true);

      const agyLazyOut = execFileSync(
        process.execPath,
        [INSTALL_SCRIPT, "mcp-config", "--quiet", "--host", "antigravity", "--tool-loading", "lazy", "--target", customTarget],
        { env, encoding: "utf8" },
      );
      assert.equal(JSON.parse(agyLazyOut).mcpServers.fast.tools, undefined);

      // 3. Host-agnostic rules template handles read_slices, shared cwd, dev schema bounds, filtered CLI subcommands, and shell quoting
      const sliceRulesOut = execFileSync(
        process.execPath,
        [INSTALL_SCRIPT, "mcp-config", "--rules", "--tools", "read_slices", "--target", customTarget],
        { env, encoding: "utf8" },
      );
      assert.match(sliceRulesOut, /`read_slices`/);
      assert.match(sliceRulesOut, /Pass explicit `cwd`/);
      assert.match(sliceRulesOut, /lineRanges/);
      assert.match(sliceRulesOut, /5–8/);
      assert.match(sliceRulesOut, /<=150/);
      assert.match(sliceRulesOut, /--cli <slice>/);
      assert.ok(sliceRulesOut.includes('\\"\\$plugin\\"'));

      const subsetRulesOut = execFileSync(
        process.execPath,
        [
          INSTALL_SCRIPT,
          "mcp-config",
          "--rules",
          "--tools",
          "batch_search,quick_outline,run_checks",
          "--target",
          customTarget,
        ],
        { env, encoding: "utf8" },
      );
      assert.match(subsetRulesOut, /`batch_search`/);
      assert.match(subsetRulesOut, /5–8/);
      assert.match(subsetRulesOut, /mode: "skeleton"/);
      assert.match(subsetRulesOut, /symbol.*related.*enclosing/);
      assert.match(subsetRulesOut, /contextLines.*0\.\.20/);
      assert.match(subsetRulesOut, /failFast/);
      assert.match(subsetRulesOut, /150/);
      assert.match(subsetRulesOut, /--cli <search\|outline\|check>/);
      assert.doesNotMatch(subsetRulesOut, /`apply_edits`/);
      assert.doesNotMatch(subsetRulesOut, /`read_slices`/);
      assert.doesNotMatch(subsetRulesOut, /mcp_agy-fast_fast_|call_mcp_tool|toolSummary|SessionStart/);

      // 4. --tools wires server-side --tools args (and filters Antigravity eager map)
      const filteredJsonOut = execFileSync(
        process.execPath,
        [
          INSTALL_SCRIPT,
          "mcp-config",
          "--quiet",
          "--host",
          "json",
          "--tools",
          "batch_search,quick_outline",
          "--schema-compat=minimal",
          "--target",
          customTarget,
        ],
        { env, encoding: "utf8" },
      );
      assert.deepEqual(JSON.parse(filteredJsonOut).mcpServers["agy-fast"], {
        command: "node",
        args: [expectedPosix, "--tools", "batch_search,quick_outline", "--schema-compat=minimal"],
      });

      const filteredAgyOut = execFileSync(
        process.execPath,
        [
          INSTALL_SCRIPT,
          "mcp-config",
          "--quiet",
          "--host",
          "antigravity",
          "--tools",
          "batch_search,quick_outline",
          "--target",
          customTarget,
        ],
        { env, encoding: "utf8" },
      );
      const filteredAgyCfg = JSON.parse(filteredAgyOut);
      assert.deepEqual(filteredAgyCfg.mcpServers.fast.args, [
        expectedPosix,
        "--tools",
        "batch_search,quick_outline",
      ]);
      assert.deepEqual(Object.keys(filteredAgyCfg.mcpServers.fast.tools), [
        "batch_search",
        "quick_outline",
      ]);

      // 5. Invalid --host, trailing comma in --tools, or cross-command flags fail fast
      assert.throws(
        () =>
          execFileSync(process.execPath, [INSTALL_SCRIPT, "mcp-config", "--host", "codex"], {
            env,
            encoding: "utf8",
          }),
        /Invalid value after --host/,
      );
      assert.throws(
        () =>
          execFileSync(process.execPath, [INSTALL_SCRIPT, "mcp-config", "--tools", "batch_search,"], {
            env,
            encoding: "utf8",
          }),
        /empty tool entry/i,
      );
      assert.throws(
        () =>
          execFileSync(process.execPath, [INSTALL_SCRIPT, "install", "--tools", "batch_search"], {
            env,
            encoding: "utf8",
          }),
        /only supported with the 'mcp-config' command/,
      );
    } finally {
      await fs.rm(cfgHome, { recursive: true, force: true });
    }
  });

  it("reports read-only local Antigravity storage metrics in doctor without modifying user history", async () => {
    const stgHome = await fs.mkdtemp(path.join(os.tmpdir(), "agy-fast-doc-storage-"));
    try {
      const env = makeIsolatedEnv(stgHome);
      execFileSync(
        process.execPath,
        [INSTALL_SCRIPT, "install", "--no-enable", "--no-acp"],
        { env, encoding: "utf8" },
      );

      // Seed fake conversations DB and a stale (>60d) brain session transcript
      const convDir = path.join(stgHome, ".gemini", "antigravity", "conversations");
      const staleLogDir = path.join(
        stgHome,
        ".gemini",
        "antigravity",
        "brain",
        "old-session-1",
        ".system_generated",
        "logs",
      );
      await fs.mkdir(convDir, { recursive: true });
      await fs.mkdir(staleLogDir, { recursive: true });
      const dbFile = path.join(convDir, "old-session-1.db");
      const trFile = path.join(staleLogDir, "transcript.jsonl");
      await fs.writeFile(dbFile, "x".repeat(4096), "utf8");
      await fs.writeFile(trFile, '{"type":"USER_INPUT"}\n', "utf8");
      const oldDate = new Date(Date.now() - 90 * 24 * 60 * 60 * 1000);
      await fs.utimes(trFile, oldDate, oldDate);
      await fs.utimes(path.join(stgHome, ".gemini", "antigravity", "brain", "old-session-1"), oldDate, oldDate);

      const docOut = execFileSync(
        process.execPath,
        [INSTALL_SCRIPT, "doctor"],
        { env, encoding: "utf8" },
      );
      assert.match(docOut, /Storage\s+:.*conversations:.*1 DBs.*1 brain dirs; 1 session\(s\) older than 60d/);
      const expectedInstalledScript = path
        .join(stgHome, ".gemini", "config", "plugins", "agy-fast", "scripts", "install.mjs")
        .split(path.sep)
        .join("/");
      assert.ok(
        docOut.includes(expectedInstalledScript),
        "doctor Swarm brief hint must prefer installed targetDir script over REPO_ROOT",
      );

      // Also detects antigravity-acp storage and skips storage scan during install hot path
      const acpConvDir = path.join(stgHome, ".gemini", "antigravity-acp", "conversations");
      await fs.mkdir(acpConvDir, { recursive: true });
      await fs.writeFile(path.join(acpConvDir, "acp-session.PB"), "y".repeat(2048), "utf8");
      const docOut2 = execFileSync(
        process.execPath,
        [INSTALL_SCRIPT, "doctor"],
        { env, encoding: "utf8" },
      );
      assert.match(docOut2, /Storage\s+:.*conversations:.*2 DBs/);
      const reinstallOut = execFileSync(
        process.execPath,
        [INSTALL_SCRIPT, "install", "--no-enable", "--no-acp"],
        { env, encoding: "utf8" },
      );
      assert.doesNotMatch(reinstallOut, /^\s*-\s*Storage\s*:/m);

      // Strictly read-only: history files remain untouched
      assert.equal((await fs.stat(dbFile)).size, 4096);
      assert.equal(await fs.readFile(trFile, "utf8"), '{"type":"USER_INPUT"}\n');
    } finally {
      await fs.rm(stgHome, { recursive: true, force: true });
    }
  });

  it("doctor surfaces >24,000 B rule-file silent truncation and disabled-plugin stale MCP schema residue", async () => {
    const hygHome = await fs.mkdtemp(path.join(os.tmpdir(), "agy-fast-hygiene-home-"));
    const hygWs = await fs.mkdtemp(path.join(os.tmpdir(), "agy-fast-hygiene-ws-"));
    try {
      const env = { ...process.env, HOME: hygHome, USERPROFILE: hygHome };
      execFileSync(process.execPath, [INSTALL_SCRIPT, "install", "--no-enable", "--no-acp"], {
        env,
        encoding: "utf8",
      });

      // Seed oversized workspace AGENTS.md (>24,000 B) and a disabled plugin with leftover Desktop MCP schemas
      await fs.writeFile(path.join(hygWs, "AGENTS.md"), "x".repeat(26_000), "utf8");
      const cfgDir = path.join(hygHome, ".gemini", "config");
      await fs.mkdir(cfgDir, { recursive: true });
      await fs.writeFile(
        path.join(cfgDir, "config.json"),
        JSON.stringify({ plugins: { context7: { enabled: false } } }),
        "utf8",
      );
      const staleMcpDir = path.join(hygHome, ".gemini", "antigravity", "mcp", "context7_context7");
      await fs.mkdir(staleMcpDir, { recursive: true });
      await fs.writeFile(path.join(staleMcpDir, "query-docs.json"), "y".repeat(2048), "utf8");

      const docOut = execFileSync(process.execPath, [INSTALL_SCRIPT, "doctor", "--no-acp"], {
        cwd: hygWs,
        env,
        encoding: "utf8",
      });
      assert.match(docOut, /Rule cap\s+: WARNING \(>24,000 B silent truncation on Antigravity Desktop v2\.34-v2\.36 \/ CLI v1\.5\.x\): AGENTS\.md/);
      assert.match(docOut, /MCP schemas\s+: Desktop: 1 server\(s\)/);
      assert.match(docOut, /disabled plugin MCP schema residue found: Desktop\/context7_context7/);

      // Hot-path install skips hygiene output and stays read-only
      const instOut = execFileSync(
        process.execPath,
        [INSTALL_SCRIPT, "install", "--no-enable", "--no-acp"],
        { cwd: hygWs, env, encoding: "utf8" },
      );
      assert.doesNotMatch(instOut, /^\s*-\s*Rule cap\s*:/m);
      assert.equal((await fs.stat(path.join(staleMcpDir, "query-docs.json"))).size, 2048);
    } finally {
      await fs.rm(hygHome, { recursive: true, force: true });
      await fs.rm(hygWs, { recursive: true, force: true });
    }
  });

  it("supports --flag=value across all value flags, --repo default|none|clear, config --reset, and symlink-hardened config writes", async () => {
    const uxHome = await fs.mkdtemp(path.join(os.tmpdir(), "agy-fast-ux-flags-"));
    const uxProj = await fs.mkdtemp(path.join(os.tmpdir(), "agy-fast-ux-proj-"));
    try {
      const stripAgyFastEnv = (extra: Record<string, string | undefined> = {}) => {
        const env = makeIsolatedEnv(uxHome);
        for (const key of Object.keys(env)) {
          if (key.toUpperCase().startsWith("AGY_FAST_")) {
            delete env[key];
          }
        }
        for (const [k, v] of Object.entries(extra)) {
          if (v === undefined) delete env[k];
          else env[k] = v;
        }
        return env;
      };
      const cacheDir = path.join(uxHome, ".gemini", "cache", "agy-fast");
      const cfgPath = path.join(cacheDir, "config.json");
      const statePath = path.join(cacheDir, "update-state.json");
      const env = stripAgyFastEnv({ AGY_FAST_CACHE_DIR: cacheDir });

      // 1. All config value flags via --flag=value + missing-install toolLoading note + --json
      const setOut = execFileSync(
        process.execPath,
        [
          INSTALL_SCRIPT,
          "config",
          "--auto-update=auto",
          "--interval=12",
          "--channel=main",
          "--repo=https://example.com/fork/agy-fast.git",
          "--edits-format=array",
          "--tool-loading=lazy",
          "--json",
        ],
        { env, encoding: "utf8" },
      );
      const setJson = JSON.parse(setOut);
      assert.equal(setJson.configPath, cfgPath);
      assert.deepEqual(setJson.saved, {
        autoUpdate: "auto",
        checkIntervalHours: 12,
        channel: "main",
        repoUrl: "https://example.com/fork/agy-fast.git",
        editsFormat: "array",
        toolLoading: "lazy",
      });
      assert.deepEqual(setJson.effective, {
        autoUpdate: "auto",
        checkIntervalHours: 12,
        channel: "main",
        repoUrl: "https://example.com/fork/agy-fast.git",
        editsFormat: "array",
        toolLoading: "lazy",
        toolProfile: "full",
        spill: true,
      });
      assert.deepEqual(setJson.envOverrides, {});
      assert.match(
        setJson.appliedToolLoadingNote,
        /Saved toolLoading='lazy' in config\.json \(plugin not yet installed at .*will apply on next install\/update\)/,
      );
      if (process.platform !== "win32") {
        const dirMode = (await fs.stat(cacheDir)).mode & 0o777;
        assert.equal(dirMode, 0o700);
      }

      // 2. --repo default | none | clear (case-insensitive) removes repoUrl from config.json
      for (const resetTok of ["DEFAULT", "none", "Clear"]) {
        execFileSync(
          process.execPath,
          [INSTALL_SCRIPT, "config", "--repo=https://example.com/custom.git", "--quiet"],
          { env, encoding: "utf8" },
        );
        const clearedOut = execFileSync(
          process.execPath,
          [INSTALL_SCRIPT, "config", `--repo=${resetTok}`, "--json"],
          { env, encoding: "utf8" },
        );
        const cleared = JSON.parse(clearedOut);
        assert.equal(cleared.saved.repoUrl, undefined, `repoUrl should be removed for --repo=${resetTok}`);
        assert.equal(cleared.effective.repoUrl, "git@github.com:5hif7y/agy-fast.git");
        const diskCfg = JSON.parse(await fs.readFile(cfgPath, "utf8"));
        assert.equal("repoUrl" in diskCfg, false);
      }

      // 3. config --reset clears preference keys while preserving unrelated keys and update-state.json
      const diskBefore = JSON.parse(await fs.readFile(cfgPath, "utf8"));
      await fs.writeFile(
        cfgPath,
        `${JSON.stringify({ ...diskBefore, customUserKey: "preserve-me" }, null, 2)}\n`,
        "utf8",
      );
      await fs.writeFile(
        statePath,
        `${JSON.stringify({ lastCheckAt: "2026-06-03T10:00:00Z" }, null, 2)}\n`,
        "utf8",
      );
      const resetJsonOut = execFileSync(
        process.execPath,
        [INSTALL_SCRIPT, "config", "--reset", "--json"],
        { env, encoding: "utf8" },
      );
      const resetJson = JSON.parse(resetJsonOut);
      assert.deepEqual(resetJson.saved, { customUserKey: "preserve-me" });
      assert.deepEqual(resetJson.effective, {
        autoUpdate: "notify",
        checkIntervalHours: 4,
        channel: "release",
        repoUrl: "git@github.com:5hif7y/agy-fast.git",
        editsFormat: "auto",
        toolLoading: "eager",
        toolProfile: "full",
        spill: true,
      });
      assert.deepEqual(JSON.parse(await fs.readFile(statePath, "utf8")), {
        lastCheckAt: "2026-06-03T10:00:00Z",
      });

      // Reset on config with only preference keys writes clean {}
      await fs.writeFile(cfgPath, JSON.stringify({ autoUpdate: "off", channel: "main" }), "utf8");
      execFileSync(process.execPath, [INSTALL_SCRIPT, "config", "--reset", "--quiet"], {
        env,
        encoding: "utf8",
      });
      assert.deepEqual(JSON.parse(await fs.readFile(cfgPath, "utf8")), {});

      // 4. --project=<dir>, bare --project, and --target=<dir>
      execFileSync(
        process.execPath,
        [INSTALL_SCRIPT, "install", `--project=${uxProj}`, "--no-enable", "--no-acp"],
        { env, encoding: "utf8" },
      );
      const projPluginDir = path.join(uxProj, ".agents", "plugins", "agy-fast");
      assert.ok((await fs.stat(path.join(projPluginDir, "plugin.json"))).isFile());
      const docTargetEq = execFileSync(
        process.execPath,
        [INSTALL_SCRIPT, "doctor", `--target=${projPluginDir}`, "--json"],
        { env, encoding: "utf8" },
      );
      assert.equal(JSON.parse(docTargetEq).ok, true);

      const bareProj = await fs.mkdtemp(path.join(os.tmpdir(), "agy-fast-bare-proj-"));
      try {
        execFileSync(
          process.execPath,
          [INSTALL_SCRIPT, "install", "--project", "--no-enable", "--no-acp"],
          { env, cwd: bareProj, encoding: "utf8" },
        );
        assert.ok(
          (await fs.stat(path.join(bareProj, ".agents", "plugins", "agy-fast", "plugin.json"))).isFile(),
        );
      } finally {
        await fs.rm(bareProj, { recursive: true, force: true });
      }

      // 5. Reject empty = values, space-form leading '-', --repo leading '-', control chars, bad interval, and --reset combos
      const badInvocations: Array<[string[], RegExp]> = [
        [["config", "--auto-update="], /Invalid value after --auto-update/],
        [["config", "--auto-update", "--json"], /Invalid value after --auto-update/],
        [["config", "--interval="], /Invalid value after --interval/],
        [["config", "--interval=24abc"], /Invalid value after --interval/],
        [["config", "--interval", "--json"], /Invalid value after --interval/],
        [["config", "--channel="], /Invalid value after --channel/],
        [["config", "--channel", "--json"], /Invalid value after --channel/],
        [["config", "--repo="], /Missing repository URL after --repo/],
        [["config", "--repo", "--json"], /Missing repository URL after --repo/],
        [["config", "--repo=--upload-pack=evil"], /Invalid repository URL after --repo/],
        [["config", "--repo=https://example.com/a\nfoo"], /Invalid control character/],
        [["config", "--edits-format="], /Invalid value after --edits-format/],
        [["config", "--tool-loading="], /Invalid value after --tool-loading/],
        [["config", "--profile="], /Invalid value after --profile/],
        [["config", "--profile", "--json"], /Invalid value after --profile/],
        [["config", "--profile=bogus"], /Invalid value after --profile/],
        [["install", "--target="], /Missing directory path after --target/],
        [["install", "--target", "--no-enable"], /Missing directory path after --target/],
        [["install", "--project="], /Missing directory path after --project/],
        [["install", "--project=/tmp/bad\rpath"], /Invalid control character/],
        [["update", "--skip-version="], /Missing version after --skip-version/],
        [["update", "--skip-version=-0.3.0"], /Missing version after --skip-version/],
        [["update", "--skip-version", "--force"], /Missing version after --skip-version/],
        [["mcp-config", "--host="], /Missing value after --host/],
        [["mcp-config", "--schema-compat="], /Missing value after --schema-compat/],
        [["config", "--reset", "--auto-update", "off"], /--reset cannot be combined/],
        [["config", "--reset", "--tool-loading=lazy"], /--reset cannot be combined/],
        [["config", "--reset", "--profile=readonly"], /--reset cannot be combined/],
        [["config", "--reset", "--spill=off"], /--reset cannot be combined/],
      ];
      for (const [args, pattern] of badInvocations) {
        const res = spawnSync(process.execPath, [INSTALL_SCRIPT, ...args], {
          env,
          encoding: "utf8",
        });
        assert.notEqual(res.status, 0, `Expected non-zero exit for: ${args.join(" ")}`);
        assert.match(res.stderr, pattern, `Unexpected stderr for ${args.join(" ")}: ${res.stderr}`);
      }

      // 6. Symlink hardening on writeUpdaterConfigFile (symlinked cacheDir & symlinked config.json)
      const victimDir = path.join(uxHome, "victim-dir");
      const victimFile = path.join(uxHome, "victim-config.json");
      await fs.mkdir(victimDir, { recursive: true });
      await fs.writeFile(victimFile, '{"keep":true}\n', "utf8");

      const linkCacheDir = path.join(uxHome, "symlink-cache-dir");
      const dirLinkType = process.platform === "win32" ? "junction" : "dir";
      await fs.symlink(victimDir, linkCacheDir, dirLinkType);
      const linkDirRes = spawnSync(
        process.execPath,
        [INSTALL_SCRIPT, "config", "--auto-update=off"],
        { env: stripAgyFastEnv({ AGY_FAST_CACHE_DIR: linkCacheDir }), encoding: "utf8" },
      );
      assert.notEqual(linkDirRes.status, 0);
      assert.match(linkDirRes.stderr, /symlinked cache directory/i);
      await assert.rejects(fs.stat(path.join(victimDir, "config.json")));

      const realCache2 = path.join(uxHome, "real-cache-2");
      await fs.mkdir(realCache2, { recursive: true });
      const linkCfgPath = path.join(realCache2, "config.json");
      let fileSymlinkCreated = false;
      try {
        await fs.symlink(victimFile, linkCfgPath);
        fileSymlinkCreated = true;
      } catch (err) {
        const code = (err as NodeJS.ErrnoException)?.code;
        if (process.platform !== "win32" || (code !== "EPERM" && code !== "EACCES")) {
          throw err;
        }
      }
      if (fileSymlinkCreated) {
        const linkFileRes = spawnSync(
          process.execPath,
          [INSTALL_SCRIPT, "config", "--auto-update=off"],
          { env: stripAgyFastEnv({ AGY_FAST_CACHE_DIR: realCache2 }), encoding: "utf8" },
        );
        assert.notEqual(linkFileRes.status, 0);
        assert.match(linkFileRes.stderr, /symlinked config file/i);
        assert.equal(await fs.readFile(victimFile, "utf8"), '{"keep":true}\n');
      }
    } finally {
      await fs.rm(uxHome, { recursive: true, force: true });
      await fs.rm(uxProj, { recursive: true, force: true });
    }
  });

  it("rejects cross-command no-op flags and incompatible flag combinations clearly", async () => {
    const env = makeIsolatedEnv(fakeHome);
    const rejected: Array<[string[], RegExp]> = [
      [["install", "--check"], /only supported with the 'update' command/],
      [["config", "--prompt"], /only supported with the 'update' command/],
      [["doctor", "--force"], /only supported with the 'update' command/],
      [["uninstall", "--skip-version", "0.3.0"], /only supported with the 'update' command/],
      [["update", "--prompt", "--check"], /--prompt cannot be combined with --check/],
      [["update", "--skip-version", "0.3.0", "--check"], /--skip-version cannot be combined/],
      [["update", "--skip-version", "0.3.0", "--prompt"], /--skip-version cannot be combined/],
      [["update", "--skip-version", "0.3.0", "--force"], /--skip-version cannot be combined/],
      [["install", "--reset"], /--reset is only supported with the 'config' command/],
      [["doctor", "--reset"], /--reset is only supported with the 'config' command/],
      [["doctor", "--auto-update", "off"], /only supported with 'install', 'update', or 'config'/],
      [["status", "--interval", "12"], /only supported with 'install', 'update', or 'config'/],
      [["uninstall", "--channel", "main"], /only supported with 'install', 'update', or 'config'/],
      [["mcp-config", "--repo", "https://example.com/a.git"], /only supported with 'install', 'update', or 'config'/],
      [["doctor", "--edits-format", "array"], /only supported with 'install', 'update', or 'config'/],
      [["doctor", "--spill", "off"], /only supported with 'install', 'update', or 'config'/],
      [["uninstall", "--spill=off"], /only supported with 'install', 'update', or 'config'/],
      [["doctor", "--tool-loading", "lazy"], /--tool-loading is only supported/],
      [["uninstall", "--tool-loading", "lazy"], /--tool-loading is only supported/],
      [["doctor", "--profile", "readonly"], /--profile is only supported/],
      [["uninstall", "--profile=minimal"], /--profile is only supported/],
      [["update", "--link"], /--link is only supported with the 'install' command/],
      [["config", "--link"], /--link is only supported with the 'install' command/],
      [["doctor", "--no-enable"], /--no-enable is only supported with the 'install' or 'uninstall' commands/],
      [["config", "--no-enable"], /--no-enable is only supported with the 'install' or 'uninstall' commands/],
      [["mcp-config", "--no-acp"], /--no-acp is not supported with the 'mcp-config' command/],
      [["install", "--json"], /--json is only supported with the 'doctor', 'status', or 'config' commands/],
      [["update", "--json"], /--json is only supported with the 'doctor', 'status', or 'config' commands/],
      [["uninstall", "--json"], /--json is only supported with the 'doctor', 'status', or 'config' commands/],
      [["mcp-config", "--json"], /--json is only supported with the 'doctor', 'status', or 'config' commands/],
      [["bogus", "--check"], /Unknown command: bogus/],
    ];
    for (const [args, pattern] of rejected) {
      const res = spawnSync(process.execPath, [INSTALL_SCRIPT, ...args], {
        env,
        encoding: "utf8",
      });
      assert.notEqual(res.status, 0, `Expected non-zero exit for: ${args.join(" ")}`);
      assert.match(res.stderr, pattern, `Unexpected stderr for ${args.join(" ")}: ${res.stderr}`);
    }
  });

  it("shows effective env overrides in config, normalizes env vars in doctor/status, surfaces toolLoading mismatch & custom repo & $GEMINI_HOME label, and emits structured --json diagnostics", async () => {
    const diagHome = await fs.mkdtemp(path.join(os.tmpdir(), "agy-fast-diag-home-"));
    const customGemini = await fs.mkdtemp(path.join(os.tmpdir(), "agy-fast-diag-gemini-"));
    try {
      const cacheDir = path.join(diagHome, ".gemini", "cache", "agy-fast");
      const makeCleanEnv = (extra: Record<string, string | undefined> = {}) => {
        const env = makeIsolatedEnv(diagHome);
        for (const key of Object.keys(env)) {
          if (key.toUpperCase().startsWith("AGY_FAST_")) {
            delete env[key];
          }
        }
        env.AGY_FAST_CACHE_DIR = cacheDir;
        for (const [k, v] of Object.entries(extra)) {
          if (v === undefined) delete env[k];
          else env[k] = v;
        }
        return env;
      };

      // 1. doctor --json on non-installed target exits 1 with clean structured JSON
      const missingTarget = path.join(diagHome, "not-installed-plugin");
      const missingRes = spawnSync(
        process.execPath,
        [INSTALL_SCRIPT, "doctor", "--json", `--target=${missingTarget}`],
        { env: makeCleanEnv(), encoding: "utf8" },
      );
      assert.equal(missingRes.status, 1);
      assert.equal(missingRes.stderr.trim(), "");
      const missingJson = JSON.parse(missingRes.stdout);
      assert.equal(missingJson.ok, false);
      assert.equal(missingJson.installed, false);
      assert.equal(missingJson.targetDir, missingTarget);

      // 2. Install cleanly (default 5/5 eager)
      execFileSync(
        process.execPath,
        [INSTALL_SCRIPT, "install", "--no-enable", "--no-acp"],
        { env: makeCleanEnv(), encoding: "utf8" },
      );

      // Seed oversized global rule in custom GEMINI_HOME
      await fs.writeFile(path.join(customGemini, "AGENTS.md"), "z".repeat(25_000), "utf8");

      // 3. Env-parsing parity & override visibility across config + doctor + status --json
      const envOverrideRun = makeCleanEnv({
        GEMINI_HOME: customGemini,
        AGY_FAST_AUTO_UPDATE: "0",
        AGY_FAST_UPDATE_CHANNEL: "nightly",
        AGY_FAST_UPDATE_INTERVAL_HOURS: "abc",
        AGY_FAST_REPO: "https://example.com/team/agy-fast.git",
        AGY_FAST_EDITS_FORMAT: "string",
        AGY_FAST_TOOL_LOADING: "lazy",
      });

      const cfgText = execFileSync(process.execPath, [INSTALL_SCRIPT, "config"], {
        env: envOverrideRun,
        encoding: "utf8",
      });
      assert.match(cfgText, /^agy-fast config \(/m);
      assert.match(cfgText, /autoUpdate\s+: off \(overridden by AGY_FAST_AUTO_UPDATE env\)/);
      assert.match(cfgText, /checkIntervalHours: 4$/m);
      assert.match(cfgText, /channel\s+: main \(overridden by AGY_FAST_UPDATE_CHANNEL env\)/);
      assert.match(
        cfgText,
        /repoUrl\s+: https:\/\/example\.com\/team\/agy-fast\.git \(overridden by AGY_FAST_REPO env\)/,
      );
      assert.match(cfgText, /editsFormat\s+: string \(overridden by AGY_FAST_EDITS_FORMAT env\)/);
      assert.match(cfgText, /toolLoading\s+: lazy \(overridden by AGY_FAST_TOOL_LOADING env\)/);

      const cfgJson = JSON.parse(
        execFileSync(process.execPath, [INSTALL_SCRIPT, "config", "--json"], {
          env: envOverrideRun,
          encoding: "utf8",
        }),
      );
      assert.equal(cfgJson.effective.autoUpdate, "off");
      assert.equal(cfgJson.effective.checkIntervalHours, 4);
      assert.equal(cfgJson.effective.channel, "main");
      assert.equal(cfgJson.effective.repoUrl, "https://example.com/team/agy-fast.git");
      assert.equal(cfgJson.effective.editsFormat, "string");
      assert.equal(cfgJson.effective.toolLoading, "lazy");
      assert.deepEqual(cfgJson.envOverrides, {
        autoUpdate: "AGY_FAST_AUTO_UPDATE",
        channel: "AGY_FAST_UPDATE_CHANNEL",
        repoUrl: "AGY_FAST_REPO",
        editsFormat: "AGY_FAST_EDITS_FORMAT",
        toolLoading: "AGY_FAST_TOOL_LOADING",
      });

      const docText = execFileSync(process.execPath, [INSTALL_SCRIPT, "doctor", "--no-acp"], {
        env: envOverrideRun,
        encoding: "utf8",
      });
      assert.match(docText, /Auto-update : off \(interval: 4h, channel: main;[^)]*\) \[env: AGY_FAST_AUTO_UPDATE, AGY_FAST_UPDATE_CHANNEL\]/);
      assert.match(docText, /Repo\s+: https:\/\/example\.com\/team\/agy-fast\.git \[env: AGY_FAST_REPO\]/);
      assert.match(docText, /Host compat : editsFormat=string \(active edits schema: string; host=[^)]+\) \[env: AGY_FAST_EDITS_FORMAT\]/);
      assert.match(docText, /Tool loading: lazy \(5\/5 tools eager in mcp_config\.json\) \[env: AGY_FAST_TOOL_LOADING\]/);
      assert.match(
        docText,
        /Hint: AGY_FAST_TOOL_LOADING=lazy overrides mcp_config\.json; unset it or run 'node ".*install\.mjs" config --tool-loading lazy' to persist & sync\./,
      );
      assert.match(docText, /Rule cap\s+: WARNING.*\$GEMINI_HOME\/AGENTS\.md/);
      assert.doesNotMatch(docText, /~\/\.gemini\/AGENTS\.md/);

      const statusJsonRes = spawnSync(
        process.execPath,
        [INSTALL_SCRIPT, "status", "--no-acp", "--json"],
        { env: envOverrideRun, encoding: "utf8" },
      );
      assert.equal(statusJsonRes.status, 0, statusJsonRes.stderr);
      const statusJson = JSON.parse(statusJsonRes.stdout);
      assert.equal(statusJson.ok, true);
      assert.equal(statusJson.installed, true);
      assert.ok(Array.isArray(statusJson.binShims));
      assert.match(statusJson.version, /^\d+\.\d+\.\d+/);
      assert.equal(statusJson.toolLoading.effective, "lazy");
      assert.equal(statusJson.toolLoading.eagerCount, 5);
      assert.equal(statusJson.toolLoading.expectedCount, 5);
      assert.equal(statusJson.toolLoading.mismatch, true);
      assert.equal(statusJson.hostCompat.editsFormat, "string");
      assert.equal(statusJson.updater.mode, "off");
      assert.equal(statusJson.updater.intervalHours, 4);
      assert.equal(statusJson.updater.channel, "main");
      assert.equal(statusJson.updater.repoUrl, "https://example.com/team/agy-fast.git");
      assert.equal(statusJson.updater.isCustomRepo, true);
      assert.ok(Array.isArray(statusJson.isolatedProfiles));
      assert.ok(statusJson.localStorage && typeof statusJson.localStorage === "object");
      assert.ok(
        statusJson.hostHygiene.oversizedRules.some(
          (r: { label: string }) => r.label === "$GEMINI_HOME/AGENTS.md",
        ),
      );

      // 4. Bogus AGY_FAST_AUTO_UPDATE falls back to saved config, then default 'notify'
      const bogusDefaultJson = JSON.parse(
        execFileSync(process.execPath, [INSTALL_SCRIPT, "doctor", "--no-acp", "--json"], {
          env: makeCleanEnv({ AGY_FAST_AUTO_UPDATE: "bogus" }),
          encoding: "utf8",
        }),
      );
      assert.equal(bogusDefaultJson.updater.mode, "notify");

      execFileSync(
        process.execPath,
        [INSTALL_SCRIPT, "config", "--auto-update=auto", "--quiet"],
        { env: makeCleanEnv(), encoding: "utf8" },
      );
      const bogusFallbackCfgJson = JSON.parse(
        execFileSync(process.execPath, [INSTALL_SCRIPT, "doctor", "--no-acp", "--json"], {
          env: makeCleanEnv({ AGY_FAST_AUTO_UPDATE: "bogus" }),
          encoding: "utf8",
        }),
      );
      assert.equal(bogusFallbackCfgJson.updater.mode, "auto");
    } finally {
      await fs.rm(diagHome, { recursive: true, force: true });
      await fs.rm(customGemini, { recursive: true, force: true });
    }
  });

  it("upholds doctor/status --json contract on dangling symlinks, non-dir targets, broken entrypoints, broken bin shims, and fallback errors", async () => {
    const brokenHome = await fs.mkdtemp(path.join(os.tmpdir(), "agy-fast-broken-json-"));
    try {
      const cacheDir = path.join(brokenHome, ".gemini", "cache", "agy-fast");
      const makeCleanEnv = (extra: Record<string, string | undefined> = {}) => {
        const env = makeIsolatedEnv(brokenHome);
        for (const key of Object.keys(env)) {
          if (key.toUpperCase().startsWith("AGY_FAST_")) delete env[key];
        }
        env.AGY_FAST_CACHE_DIR = cacheDir;
        for (const [k, v] of Object.entries(extra)) {
          if (v === undefined) delete env[k];
          else env[k] = v;
        }
        return env;
      };
      const env = makeCleanEnv();

      // 1. Dangling symlink at targetDir -> valid JSON with ok: false, brokenSymlink: true, error
      const danglingLink = path.join(brokenHome, "dangling-plugin-link");
      const vanishedTarget = path.join(brokenHome, "vanished-repo");
      await fs.mkdir(vanishedTarget, { recursive: true });
      let linkCreated = false;
      try {
        await fs.symlink(
          vanishedTarget,
          danglingLink,
          process.platform === "win32" ? "junction" : "dir",
        );
        linkCreated = true;
      } catch (err) {
        const code = (err as NodeJS.ErrnoException)?.code;
        if (process.platform !== "win32" || (code !== "EPERM" && code !== "EACCES")) {
          throw err;
        }
      }
      if (linkCreated) {
        await fs.rm(vanishedTarget, { recursive: true, force: true });
        const danglingJsonRes = spawnSync(
          process.execPath,
          [INSTALL_SCRIPT, "doctor", "--json", "--target", danglingLink],
          { env, encoding: "utf8" },
        );
        assert.notEqual(danglingJsonRes.status, 0);
        assert.equal(danglingJsonRes.stderr.trim(), "");
        const danglingJson = JSON.parse(danglingJsonRes.stdout);
        assert.equal(danglingJson.ok, false);
        assert.equal(danglingJson.installed, true);
        assert.equal(danglingJson.brokenSymlink, true);
        assert.match(danglingJson.error, /Broken symlink/);

        const danglingTextRes = spawnSync(
          process.execPath,
          [INSTALL_SCRIPT, "doctor", "--target", danglingLink],
          { env, encoding: "utf8" },
        );
        assert.notEqual(danglingTextRes.status, 0);
        assert.match(danglingTextRes.stdout, /Broken symlink/);
      }

      // 2. Non-directory target -> valid JSON with ok: false, notDirectory: true, error
      const fileTarget = path.join(brokenHome, "not-a-dir");
      await fs.writeFile(fileTarget, "not a directory\n", "utf8");
      const fileTargetRes = spawnSync(
        process.execPath,
        [INSTALL_SCRIPT, "status", "--json", "--target", fileTarget],
        { env, encoding: "utf8" },
      );
      assert.notEqual(fileTargetRes.status, 0);
      assert.equal(fileTargetRes.stderr.trim(), "");
      const fileTargetJson = JSON.parse(fileTargetRes.stdout);
      assert.equal(fileTargetJson.ok, false);
      assert.equal(fileTargetJson.installed, true);
      assert.equal(fileTargetJson.notDirectory, true);
      assert.match(fileTargetJson.error, /not a directory/i);

      // 3. Copied install with deleted dist/mcp-server.mjs -> valid JSON with ok: false, mcpError & error
      const brokenCopied = path.join(brokenHome, "broken-copied-plugin");
      execFileSync(
        process.execPath,
        [INSTALL_SCRIPT, "install", "--target", brokenCopied, "--no-enable", "--no-acp"],
        { env, encoding: "utf8" },
      );
      await fs.unlink(path.join(brokenCopied, "dist", "mcp-server.mjs"));
      const missingMcpRes = spawnSync(
        process.execPath,
        [INSTALL_SCRIPT, "doctor", "--json", "--target", brokenCopied],
        { env, encoding: "utf8" },
      );
      assert.notEqual(missingMcpRes.status, 0);
      assert.equal(missingMcpRes.stderr.trim(), "");
      const missingMcpJson = JSON.parse(missingMcpRes.stdout);
      assert.equal(missingMcpJson.ok, false);
      assert.equal(missingMcpJson.installed, true);
      assert.match(missingMcpJson.mcpError, /Missing MCP server entrypoint/);
      assert.match(missingMcpJson.error, /Missing MCP server entrypoint/);
      assert.equal(missingMcpJson.hookError, null);

      // 4. Corrupt dist/session-start.mjs -> valid JSON with ok: false, hookError & error
      await fs.writeFile(path.join(brokenCopied, "dist", "session-start.mjs"), "throw new Error('boom');\n", "utf8");
      const brokenHookRes = spawnSync(
        process.execPath,
        [INSTALL_SCRIPT, "doctor", "--json", "--target", brokenCopied],
        { env, encoding: "utf8" },
      );
      assert.notEqual(brokenHookRes.status, 0);
      assert.equal(brokenHookRes.stderr.trim(), "");
      const brokenHookJson = JSON.parse(brokenHookRes.stdout);
      assert.equal(brokenHookJson.ok, false);
      assert.ok(brokenHookJson.mcpError);
      assert.ok(brokenHookJson.hookError);
      assert.ok(brokenHookJson.error);

      // 5. Broken bin shim fails doctor --json and reports binShims in JSON
      const healthyCopied = path.join(brokenHome, "healthy-copied-plugin");
      const shimDir = path.join(brokenHome, "custom-bin-shims");
      await fs.mkdir(shimDir, { recursive: true });
      execFileSync(
        process.execPath,
        [
          INSTALL_SCRIPT,
          "install",
          "--target",
          healthyCopied,
          "--bin-shim-dir",
          shimDir,
          "--no-enable",
          "--no-acp",
        ],
        { env, encoding: "utf8" },
      );
      const cliShimName = process.platform === "win32" ? "agy-fast.cmd" : "agy-fast";
      const cliShimPath = path.join(shimDir, cliShimName);
      await fs.unlink(cliShimPath);
      const goneTarget = path.join(brokenHome, "gone-plugin", "scripts", "install.mjs");
      if (process.platform === "win32") {
        await fs.writeFile(
          cliShimPath,
          `@rem agy-fast-bin-shim\r\n@setlocal DisableDelayedExpansion\r\n@node "${goneTarget}" %*\r\n`,
          "utf8",
        );
      } else {
        await fs.symlink(goneTarget, cliShimPath);
      }
      const brokenShimRes = spawnSync(
        process.execPath,
        [
          INSTALL_SCRIPT,
          "doctor",
          "--json",
          "--target",
          healthyCopied,
          `--bin-shim-dir=${shimDir}`,
        ],
        { env, encoding: "utf8" },
      );
      assert.notEqual(brokenShimRes.status, 0);
      assert.equal(brokenShimRes.stderr.trim(), "");
      const brokenShimJson = JSON.parse(brokenShimRes.stdout);
      assert.equal(brokenShimJson.ok, false);
      assert.equal(brokenShimJson.binShims.length, 1);
      assert.equal(brokenShimJson.binShims[0].status, "broken");

      // 6. main().catch JSON failsafe emits valid JSON on unexpected config --json error
      const victimDir = path.join(brokenHome, "victim-cache");
      const linkCache = path.join(brokenHome, "link-cache");
      await fs.mkdir(victimDir, { recursive: true });
      await fs.symlink(
        victimDir,
        linkCache,
        process.platform === "win32" ? "junction" : "dir",
      );
      const fallbackRes = spawnSync(
        process.execPath,
        [INSTALL_SCRIPT, "config", "--auto-update=off", "--json"],
        { env: makeCleanEnv({ AGY_FAST_CACHE_DIR: linkCache }), encoding: "utf8" },
      );
      assert.notEqual(fallbackRes.status, 0);
      const fallbackJson = JSON.parse(fallbackRes.stdout);
      assert.equal(fallbackJson.ok, false);
      assert.match(fallbackJson.error, /symlinked cache directory/i);
    } finally {
      await fs.rm(brokenHome, { recursive: true, force: true });
    }
  });

  it("resyncs installed mcp_config.json on config --reset, tailors doctor mismatch hints, and enforces interval/tag-pin polish", async () => {
    const uxHome = await fs.mkdtemp(path.join(os.tmpdir(), "agy-fast-reset-hints-"));
    const projDir = await fs.mkdtemp(path.join(os.tmpdir(), "agy-fast-reset-proj-"));
    try {
      const cacheDir = path.join(uxHome, ".gemini", "cache", "agy-fast");
      const cfgPath = path.join(cacheDir, "config.json");
      const statePath = path.join(cacheDir, "update-state.json");
      const makeCleanEnv = (extra: Record<string, string | undefined> = {}) => {
        const env = makeIsolatedEnv(uxHome);
        for (const key of Object.keys(env)) {
          if (key.toUpperCase().startsWith("AGY_FAST_")) delete env[key];
        }
        env.AGY_FAST_CACHE_DIR = cacheDir;
        for (const [k, v] of Object.entries(extra)) {
          if (v === undefined) delete env[k];
          else env[k] = v;
        }
        return env;
      };
      const env = makeCleanEnv();

      // 1. P1-2: install --tool-loading lazy -> config --reset -> doctor reports eager, 5/5, mismatch: false
      const customTarget = path.join(uxHome, "custom-reset-plugin");
      execFileSync(
        process.execPath,
        [
          INSTALL_SCRIPT,
          "install",
          "--tool-loading",
          "lazy",
          "--target",
          customTarget,
          "--no-enable",
          "--no-acp",
        ],
        { env, encoding: "utf8" },
      );
      const lazyDoc = JSON.parse(
        execFileSync(
          process.execPath,
          [INSTALL_SCRIPT, "doctor", "--target", customTarget, "--no-acp", "--json"],
          { env, encoding: "utf8" },
        ),
      );
      assert.equal(lazyDoc.toolLoading.effective, "lazy");
      assert.equal(lazyDoc.toolLoading.eagerCount, 0);
      assert.equal(lazyDoc.toolLoading.mismatch, false);

      const resetRes = JSON.parse(
        execFileSync(
          process.execPath,
          [INSTALL_SCRIPT, "config", "--reset", "--target", customTarget, "--no-acp", "--json"],
          { env, encoding: "utf8" },
        ),
      );
      assert.match(resetRes.appliedToolLoadingNote, /Applied 'eager' mode/);

      const afterResetDoc = JSON.parse(
        execFileSync(
          process.execPath,
          [INSTALL_SCRIPT, "doctor", "--target", customTarget, "--no-acp", "--json"],
          { env, encoding: "utf8" },
        ),
      );
      assert.equal(afterResetDoc.toolLoading.effective, "eager");
      assert.equal(afterResetDoc.toolLoading.eagerCount, 5);
      assert.equal(afterResetDoc.toolLoading.mismatch, false);

      // 2. P1-3 case A: custom --project / --target with AGY_FAST_TOOL_LOADING=lazy includes --target and distinguishes env var
      execFileSync(
        process.execPath,
        [INSTALL_SCRIPT, "install", "--project", projDir, "--no-enable", "--no-acp"],
        { env, encoding: "utf8" },
      );
      const projTarget = path.join(projDir, ".agents", "plugins", "agy-fast");
      const projEnvHintOut = execFileSync(
        process.execPath,
        [INSTALL_SCRIPT, "doctor", "--project", projDir, "--no-acp"],
        { env: makeCleanEnv({ AGY_FAST_TOOL_LOADING: "lazy" }), encoding: "utf8" },
      );
      assert.match(
        projEnvHintOut,
        /Hint: AGY_FAST_TOOL_LOADING=lazy overrides mcp_config\.json; unset it or run 'node ".*install\.mjs" config --tool-loading lazy --target ".*"'\s+to persist & sync\./,
      );
      assert.ok(projEnvHintOut.includes(`--target "${projTarget}"`));

      // 3. P1-3 case B: --link install mismatch (saved config & env override) never suggests config --tool-loading
      const linkedTarget = path.join(uxHome, "linked-plugin");
      execFileSync(
        process.execPath,
        [INSTALL_SCRIPT, "install", "--link", "--target", linkedTarget, "--no-enable", "--no-acp"],
        { env, encoding: "utf8" },
      );
      execFileSync(
        process.execPath,
        [INSTALL_SCRIPT, "config", "--tool-loading=lazy", "--target", linkedTarget, "--quiet"],
        { env, encoding: "utf8" },
      );
      const linkSavedMismatch = execFileSync(
        process.execPath,
        [INSTALL_SCRIPT, "doctor", "--target", linkedTarget, "--no-acp"],
        { env, encoding: "utf8" },
      );
      assert.match(
        linkSavedMismatch,
        /Hint: toolLoading='lazy' differs from mcp_config\.json \(skipped automatic rewrite for symlink install; edit mcp_config\.json manually or reinstall as a copied install\)\./,
      );
      assert.doesNotMatch(linkSavedMismatch, /config --tool-loading/);

      execFileSync(
        process.execPath,
        [INSTALL_SCRIPT, "config", "--reset", "--target", linkedTarget, "--quiet"],
        { env, encoding: "utf8" },
      );
      const linkEnvMismatch = execFileSync(
        process.execPath,
        [INSTALL_SCRIPT, "doctor", "--target", linkedTarget, "--no-acp"],
        { env: makeCleanEnv({ AGY_FAST_TOOL_LOADING: "lazy" }), encoding: "utf8" },
      );
      assert.match(
        linkEnvMismatch,
        /Hint: AGY_FAST_TOOL_LOADING=lazy differs from mcp_config\.json \(symlink install is not rewritten automatically; unset env or edit mcp_config\.json manually\)\./,
      );
      assert.doesNotMatch(linkEnvMismatch, /config --tool-loading/);

      // 4. P1-3 case C: global copied mismatch (saved config, no env) omits --target; non-global copied includes --target
      execFileSync(
        process.execPath,
        [INSTALL_SCRIPT, "install", "--no-enable", "--no-acp"],
        { env, encoding: "utf8" },
      );
      await fs.writeFile(cfgPath, `${JSON.stringify({ toolLoading: "lazy" }, null, 2)}\n`, "utf8");
      const globalSavedMismatch = execFileSync(
        process.execPath,
        [INSTALL_SCRIPT, "doctor", "--no-acp"],
        { env, encoding: "utf8" },
      );
      assert.match(
        globalSavedMismatch,
        /Hint: run 'node ".*install\.mjs" config --tool-loading lazy' to sync mcp_config\.json\./,
      );
      assert.doesNotMatch(globalSavedMismatch, /--target/);

      const projSavedMismatch = execFileSync(
        process.execPath,
        [INSTALL_SCRIPT, "doctor", "--project", projDir, "--no-acp"],
        { env, encoding: "utf8" },
      );
      assert.match(
        projSavedMismatch,
        /Hint: run 'node ".*install\.mjs" config --tool-loading lazy --target ".*"' to sync mcp_config\.json\./,
      );
      assert.ok(projSavedMismatch.includes(`--target "${projTarget}"`));

      // 5. P2-1: string checkIntervalHours in config.json is ignored (matches updater-core.ts), while env numeric string works
      await fs.writeFile(
        cfgPath,
        `${JSON.stringify({ checkIntervalHours: "12" }, null, 2)}\n`,
        "utf8",
      );
      const strIntervalCfg = JSON.parse(
        execFileSync(process.execPath, [INSTALL_SCRIPT, "config", "--json"], {
          env,
          encoding: "utf8",
        }),
      );
      assert.equal(strIntervalCfg.effective.checkIntervalHours, 4);

      const envIntervalCfg = JSON.parse(
        execFileSync(process.execPath, [INSTALL_SCRIPT, "config", "--json"], {
          env: makeCleanEnv({ AGY_FAST_UPDATE_INTERVAL_HOURS: "12" }),
          encoding: "utf8",
        }),
      );
      assert.equal(envIntervalCfg.effective.checkIntervalHours, 12);
      assert.equal(
        envIntervalCfg.envOverrides.checkIntervalHours,
        "AGY_FAST_UPDATE_INTERVAL_HOURS",
      );

      // 6. P2-2: clearing custom repoUrl with --repo=default or --reset notes existing knownTagCommits in update-state.json
      await fs.writeFile(
        cfgPath,
        `${JSON.stringify({ repoUrl: "https://example.com/fork/agy-fast.git" }, null, 2)}\n`,
        "utf8",
      );
      await fs.writeFile(
        statePath,
        `${JSON.stringify({ knownTagCommits: { "v0.3.0": "a".repeat(40) } }, null, 2)}\n`,
        "utf8",
      );
      const clearRepoPinJson = JSON.parse(
        execFileSync(process.execPath, [INSTALL_SCRIPT, "config", "--repo=default", "--json"], {
          env,
          encoding: "utf8",
        }),
      );
      assert.match(clearRepoPinJson.tagPinNote, /1 existing tag pin\(s\) remain in .*update-state\.json/);

      await fs.writeFile(
        cfgPath,
        `${JSON.stringify({ repoUrl: "https://example.com/fork/agy-fast.git" }, null, 2)}\n`,
        "utf8",
      );
      const resetPinText = execFileSync(
        process.execPath,
        [INSTALL_SCRIPT, "config", "--reset", "--no-acp"],
        { env, encoding: "utf8" },
      );
      assert.match(resetPinText, /1 existing tag pin\(s\) remain in .*update-state\.json/);

      // 7. --repo=reset clears repoUrl, invalid bare slug is rejected, and invalid AGY_FAST_REPO warns in doctor/config
      execFileSync(
        process.execPath,
        [INSTALL_SCRIPT, "config", "--repo=https://example.com/fork/agy-fast.git", "--quiet"],
        { env, encoding: "utf8" },
      );
      const resetTokJson = JSON.parse(
        execFileSync(process.execPath, [INSTALL_SCRIPT, "config", "--repo=reset", "--json"], {
          env,
          encoding: "utf8",
        }),
      );
      assert.equal(resetTokJson.saved.repoUrl, undefined);

      const badSlugRes = spawnSync(
        process.execPath,
        [INSTALL_SCRIPT, "config", "--repo=custom/fork", "--json"],
        { env, encoding: "utf8" },
      );
      assert.notEqual(badSlugRes.status, 0);
      assert.match(badSlugRes.stderr, /Invalid repository URL after --repo/);

      const badEnv = makeCleanEnv({ AGY_FAST_REPO: "-evil" });
      const badEnvDocText = execFileSync(process.execPath, [INSTALL_SCRIPT, "doctor", "--no-acp"], {
        env: badEnv,
        encoding: "utf8",
      });
      assert.match(badEnvDocText, /Warning: AGY_FAST_REPO="-evil" is invalid/);
      const badEnvDocJson = JSON.parse(
        execFileSync(process.execPath, [INSTALL_SCRIPT, "doctor", "--no-acp", "--json"], {
          env: badEnv,
          encoding: "utf8",
        }),
      );
      assert.equal(badEnvDocJson.updater.invalidRepoEnv, "-evil");
    } finally {
      await fs.rm(uxHome, { recursive: true, force: true });
      await fs.rm(projDir, { recursive: true, force: true });
    }
  });

  it("supports --profile full|readonly|minimal across install, config, reset, env overrides, mcp-config, and symlink/git-clone doctor mismatch diagnostics", async () => {
    const profHome = await fs.mkdtemp(path.join(os.tmpdir(), "agy-fast-profile-"));
    try {
      const cacheDir = path.join(profHome, ".gemini", "cache", "agy-fast");
      const cfgPath = path.join(cacheDir, "config.json");
      const makeCleanEnv = (extra: Record<string, string | undefined> = {}) => {
        const env = makeIsolatedEnv(profHome);
        for (const key of Object.keys(env)) {
          if (key.toUpperCase().startsWith("AGY_FAST_")) delete env[key];
        }
        env.AGY_FAST_CACHE_DIR = cacheDir;
        for (const [k, v] of Object.entries(extra)) {
          if (v === undefined) delete env[k];
          else env[k] = v;
        }
        return env;
      };
      const env = makeCleanEnv();
      const pluginDir = path.join(profHome, ".gemini", "config", "plugins", "agy-fast");
      const mcpCfgPath = path.join(pluginDir, "mcp_config.json");

      // 1. install --profile=readonly restricts args --tools and eager map to 3 read-only tools and passes doctor cleanly
      const roInstall = execFileSync(
        process.execPath,
        [INSTALL_SCRIPT, "install", "--no-enable", "--no-acp", "--profile=readonly"],
        { env, encoding: "utf8" },
      );
      assert.match(roInstall, /Applied MCP tool profile: readonly/);
      assert.match(roInstall, /MCP server\s+: OK \(3 tools:/);
      assert.match(roInstall, /3\/3 tools eager in mcp_config\.json; profile=readonly\)/);

      const roMcp = JSON.parse(await fs.readFile(mcpCfgPath, "utf8"));
      assert.deepEqual(roMcp.mcpServers.fast.args.slice(-2), [
        "--tools",
        "batch_search,quick_outline,read_slices",
      ]);
      assert.deepEqual(Object.keys(roMcp.mcpServers.fast.tools).sort(), [
        "batch_search",
        "quick_outline",
        "read_slices",
      ]);

      const roDocJson = JSON.parse(
        execFileSync(process.execPath, [INSTALL_SCRIPT, "doctor", "--no-acp", "--json"], {
          env,
          encoding: "utf8",
        }),
      );
      assert.equal(roDocJson.ok, true);
      assert.deepEqual([...roDocJson.mcpTools].sort(), [
        "batch_search",
        "quick_outline",
        "read_slices",
      ]);
      assert.equal(roDocJson.hostCompat.activeEditsSchemaType, "disabled");
      assert.equal(roDocJson.toolLoading.eagerCount, 3);
      assert.equal(roDocJson.toolLoading.expectedCount, 3);
      assert.equal(roDocJson.toolLoading.mismatch, false);
      assert.equal(roDocJson.toolLoading.profile, "readonly");
      assert.equal(roDocJson.toolLoading.installedProfile, "readonly");
      assert.equal(roDocJson.toolLoading.profileMismatch, false);
      assert.equal(roDocJson.toolProfile.effective, "readonly");
      assert.equal(roDocJson.toolProfile.saved, "readonly");
      assert.equal(roDocJson.toolProfile.installed, "readonly");
      assert.equal(roDocJson.toolProfile.mismatch, false);

      // Plain re-install preserves persisted toolProfile: "readonly"
      execFileSync(
        process.execPath,
        [INSTALL_SCRIPT, "install", "--no-enable", "--no-acp"],
        { env, encoding: "utf8" },
      );
      const afterReinstallMcp = JSON.parse(await fs.readFile(mcpCfgPath, "utf8"));
      assert.deepEqual(afterReinstallMcp.mcpServers.fast.args.slice(-2), [
        "--tools",
        "batch_search,quick_outline,read_slices",
      ]);

      // 2. install --profile minimal --tool-loading lazy configures 3 minimal tools lazily and passes doctor
      const minInstall = execFileSync(
        process.execPath,
        [
          INSTALL_SCRIPT,
          "install",
          "--no-enable",
          "--no-acp",
          "--profile",
          "minimal",
          "--tool-loading",
          "lazy",
        ],
        { env, encoding: "utf8" },
      );
      assert.match(minInstall, /Applied MCP tool loading mode: lazy \(all 3 tools via call_mcp_tool\)\./);
      assert.match(minInstall, /Applied MCP tool profile: minimal/);
      assert.match(minInstall, /0\/3 tools eager in mcp_config\.json; profile=minimal\)/);
      const minMcp = JSON.parse(await fs.readFile(mcpCfgPath, "utf8"));
      assert.deepEqual(minMcp.mcpServers.fast.args.slice(-2), [
        "--tools",
        "batch_search,apply_edits,run_checks",
      ]);
      assert.equal(minMcp.mcpServers.fast.tools, undefined);

      // 3. config --profile readonly updates mcp_config.json in-place while preserving toolLoading: "lazy"
      const roCfgOut = execFileSync(
        process.execPath,
        [INSTALL_SCRIPT, "config", "--no-acp", "--profile", "readonly"],
        { env, encoding: "utf8" },
      );
      assert.match(roCfgOut, /toolLoading\s+: lazy/);
      assert.match(roCfgOut, /toolProfile\s+: readonly/);
      assert.match(roCfgOut, /Applied 'lazy' mode \(profile='readonly'\)/);
      const roLazyMcp = JSON.parse(await fs.readFile(mcpCfgPath, "utf8"));
      assert.deepEqual(roLazyMcp.mcpServers.fast.args.slice(-2), [
        "--tools",
        "batch_search,quick_outline,read_slices",
      ]);
      assert.equal(roLazyMcp.mcpServers.fast.tools, undefined);

      // 4. config --reset clears toolProfile back to "full" and resyncs mcp_config.json to 5/5 eager
      const resetJson = JSON.parse(
        execFileSync(process.execPath, [INSTALL_SCRIPT, "config", "--reset", "--no-acp", "--json"], {
          env,
          encoding: "utf8",
        }),
      );
      assert.equal(resetJson.saved.toolProfile, undefined);
      assert.equal(resetJson.effective.toolProfile, "full");
      assert.equal(resetJson.effective.toolLoading, "eager");
      assert.match(resetJson.appliedToolLoadingNote, /Applied 'eager' mode \(profile='full'\)/);

      const fullMcp = JSON.parse(await fs.readFile(mcpCfgPath, "utf8"));
      assert.equal(fullMcp.mcpServers.fast.args.includes("--tools"), false);
      assert.equal(Object.keys(fullMcp.mcpServers.fast.tools).length, 5);
      const fullDocJson = JSON.parse(
        execFileSync(process.execPath, [INSTALL_SCRIPT, "doctor", "--no-acp", "--json"], {
          env,
          encoding: "utf8",
        }),
      );
      assert.equal(fullDocJson.ok, true);
      assert.equal(fullDocJson.mcpTools.length, 5);
      assert.equal(fullDocJson.toolLoading.profile, "full");
      assert.equal(fullDocJson.toolLoading.profileMismatch, false);
      assert.equal(fullDocJson.toolProfile.effective, "full");
      assert.equal(fullDocJson.toolProfile.saved, null);
      assert.equal(fullDocJson.toolProfile.installed, "full");
      assert.equal(fullDocJson.toolProfile.mismatch, false);

      // 5. AGY_FAST_PROFILE env override visibility in config, config --json, doctor, doctor --json, status --json
      const envRo = makeCleanEnv({ AGY_FAST_PROFILE: "readonly" });
      const envCfgText = execFileSync(process.execPath, [INSTALL_SCRIPT, "config"], {
        env: envRo,
        encoding: "utf8",
      });
      assert.match(envCfgText, /toolProfile\s+: readonly \(overridden by AGY_FAST_PROFILE env\)/);
      const envCfgJson = JSON.parse(
        execFileSync(process.execPath, [INSTALL_SCRIPT, "config", "--json"], {
          env: envRo,
          encoding: "utf8",
        }),
      );
      assert.equal(envCfgJson.effective.toolProfile, "readonly");
      assert.equal(envCfgJson.envOverrides.toolProfile, "AGY_FAST_PROFILE");

      const envDocText = execFileSync(process.execPath, [INSTALL_SCRIPT, "doctor", "--no-acp"], {
        env: envRo,
        encoding: "utf8",
      });
      assert.match(
        envDocText,
        /Tool loading: eager \(5\/5 tools eager in mcp_config\.json; profile=readonly, mcp_config\.json=full\) \[env: AGY_FAST_PROFILE\]/,
      );
      assert.match(
        envDocText,
        /Hint: AGY_FAST_PROFILE=readonly overrides mcp_config\.json \(full: 5 tools\); unset it or run 'node ".*install\.mjs" config --profile readonly' to persist & sync\./,
      );

      const envStatusJson = JSON.parse(
        execFileSync(process.execPath, [INSTALL_SCRIPT, "status", "--no-acp", "--json"], {
          env: envRo,
          encoding: "utf8",
        }),
      );
      assert.equal(envStatusJson.ok, true);
      assert.equal(envStatusJson.toolLoading.profile, "readonly");
      assert.equal(envStatusJson.toolLoading.installedProfile, "full");
      assert.equal(envStatusJson.toolLoading.profileMismatch, true);
      assert.equal(envStatusJson.toolLoading.profileEnvOverride, "AGY_FAST_PROFILE");
      assert.equal(envStatusJson.toolProfile.effective, "readonly");
      assert.equal(envStatusJson.toolProfile.installed, "full");
      assert.equal(envStatusJson.toolProfile.mismatch, true);
      assert.equal(envStatusJson.toolProfile.envOverride, "AGY_FAST_PROFILE");

      // Bogus AGY_FAST_PROFILE falls back cleanly to default "full"
      const bogusEnvJson = JSON.parse(
        execFileSync(process.execPath, [INSTALL_SCRIPT, "config", "--json"], {
          env: makeCleanEnv({ AGY_FAST_PROFILE: "bogus" }),
          encoding: "utf8",
        }),
      );
      assert.equal(bogusEnvJson.effective.toolProfile, "full");
      assert.equal(bogusEnvJson.envOverrides.toolProfile, undefined);

      // 6. mcp-config --profile readonly (default, antigravity, rules, full) + conflict & invalid rejection
      const snippet = JSON.parse(
        execFileSync(
          process.execPath,
          [INSTALL_SCRIPT, "mcp-config", "--quiet", "--profile", "readonly"],
          { env, encoding: "utf8" },
        ),
      );
      assert.deepEqual(snippet.mcpServers["agy-fast"].args.slice(-2), [
        "--tools",
        "batch_search,quick_outline,read_slices",
      ]);

      const agySnippet = JSON.parse(
        execFileSync(
          process.execPath,
          [INSTALL_SCRIPT, "mcp-config", "--quiet", "--host", "antigravity", "--profile=minimal"],
          { env, encoding: "utf8" },
        ),
      );
      assert.deepEqual(agySnippet.mcpServers.fast.args.slice(-2), [
        "--tools",
        "batch_search,apply_edits,run_checks",
      ]);
      assert.deepEqual(Object.keys(agySnippet.mcpServers.fast.tools).sort(), [
        "apply_edits",
        "batch_search",
        "run_checks",
      ]);

      const roRules = execFileSync(
        process.execPath,
        [INSTALL_SCRIPT, "mcp-config", "--quiet", "--rules", "--profile", "readonly"],
        { env, encoding: "utf8" },
      );
      assert.match(roRules, /`batch_search`/);
      assert.match(roRules, /`quick_outline`/);
      assert.match(roRules, /`read_slices`/);
      assert.doesNotMatch(roRules, /`apply_edits`/);
      assert.doesNotMatch(roRules, /`run_checks`/);

      const fullSnippet = JSON.parse(
        execFileSync(
          process.execPath,
          [INSTALL_SCRIPT, "mcp-config", "--quiet", "--profile=full"],
          { env, encoding: "utf8" },
        ),
      );
      assert.equal(fullSnippet.mcpServers["agy-fast"].args.includes("--tools"), false);

      assert.throws(
        () => {
          execFileSync(
            process.execPath,
            [INSTALL_SCRIPT, "mcp-config", "--profile", "readonly", "--tools", "batch_search"],
            { env, encoding: "utf8", stdio: "pipe" },
          );
        },
        /Cannot combine --profile and --tools/,
      );

      const badProfileRes = spawnSync(
        process.execPath,
        [INSTALL_SCRIPT, "install", "--profile", "invalid"],
        { env, encoding: "utf8" },
      );
      assert.notEqual(badProfileRes.status, 0);
      assert.match(badProfileRes.stderr, /Invalid value after --profile 'invalid'/);

      // 7. Symlink & git-clone doctor mismatch diagnostics (never contradictorily print 5/5 + profile=readonly without mismatch!)
      const linkedTarget = path.join(profHome, "linked-profile-plugin");
      execFileSync(
        process.execPath,
        [INSTALL_SCRIPT, "install", "--link", "--target", linkedTarget, "--no-enable", "--no-acp"],
        { env, encoding: "utf8" },
      );
      const linkCfgOut = execFileSync(
        process.execPath,
        [INSTALL_SCRIPT, "config", "--profile=readonly", "--target", linkedTarget],
        { env, encoding: "utf8" },
      );
      assert.match(
        linkCfgOut,
        /Saved toolProfile='readonly' in config\.json \(skipped rewriting .*mcp_config\.json because it is a symlink/,
      );

      const linkDocText = execFileSync(
        process.execPath,
        [INSTALL_SCRIPT, "doctor", "--target", linkedTarget, "--no-acp"],
        { env, encoding: "utf8" },
      );
      assert.doesNotMatch(linkDocText, /5\/5 tools eager in mcp_config\.json; profile=readonly\)/);
      assert.match(
        linkDocText,
        /Tool loading: eager \(5\/5 tools eager in mcp_config\.json; profile=readonly, mcp_config\.json=full\)/,
      );
      assert.match(
        linkDocText,
        /Hint: toolProfile='readonly' differs from mcp_config\.json \(full: 5 tools; skipped automatic rewrite for symlink install; edit mcp_config\.json manually or reinstall as a copied install\)\./,
      );
      assert.doesNotMatch(linkDocText, /config --profile/);

      const linkDocJson = JSON.parse(
        execFileSync(
          process.execPath,
          [INSTALL_SCRIPT, "doctor", "--target", linkedTarget, "--no-acp", "--json"],
          { env, encoding: "utf8" },
        ),
      );
      assert.equal(linkDocJson.ok, true);
      assert.equal(linkDocJson.toolLoading.profile, "readonly");
      assert.equal(linkDocJson.toolLoading.installedProfile, "full");
      assert.equal(linkDocJson.toolLoading.profileMismatch, true);
      assert.equal(linkDocJson.toolProfile.effective, "readonly");
      assert.equal(linkDocJson.toolProfile.installed, "full");
      assert.equal(linkDocJson.toolProfile.mismatch, true);

      // Symlink install with AGY_FAST_PROFILE env override
      const linkEnvDocText = execFileSync(
        process.execPath,
        [INSTALL_SCRIPT, "doctor", "--target", linkedTarget, "--no-acp"],
        { env: makeCleanEnv({ AGY_FAST_PROFILE: "minimal" }), encoding: "utf8" },
      );
      assert.match(
        linkEnvDocText,
        /Tool loading: eager \(5\/5 tools eager in mcp_config\.json; profile=minimal, mcp_config\.json=full\) \[env: AGY_FAST_PROFILE\]/,
      );
      assert.match(
        linkEnvDocText,
        /Hint: AGY_FAST_PROFILE=minimal differs from mcp_config\.json \(full: 5 tools; symlink install is not rewritten automatically; unset env or edit mcp_config\.json manually\)\./,
      );
      assert.doesNotMatch(linkEnvDocText, /config --profile/);

      // Simulated git-clone install with mismatched config.json
      const gitCloneTarget = path.join(profHome, "git-clone-profile-plugin");
      execFileSync(
        process.execPath,
        [
          INSTALL_SCRIPT,
          "install",
          "--profile=full",
          "--target",
          gitCloneTarget,
          "--no-enable",
          "--no-acp",
        ],
        { env, encoding: "utf8" },
      );
      await fs.mkdir(path.join(gitCloneTarget, ".git"), { recursive: true });
      await fs.writeFile(cfgPath, `${JSON.stringify({ toolProfile: "readonly" }, null, 2)}\n`, "utf8");
      const gitCloneDocText = execFileSync(
        process.execPath,
        [INSTALL_SCRIPT, "doctor", "--target", gitCloneTarget, "--no-acp"],
        { env, encoding: "utf8" },
      );
      assert.match(
        gitCloneDocText,
        /Tool loading: eager \(5\/5 tools eager in mcp_config\.json; profile=readonly, mcp_config\.json=full\)/,
      );
      assert.match(
        gitCloneDocText,
        /Hint: toolProfile='readonly' differs from mcp_config\.json \(full: 5 tools; skipped automatic rewrite for git-clone install; edit mcp_config\.json manually or reinstall as a copied install\)\./,
      );
      assert.doesNotMatch(gitCloneDocText, /config --profile/);

      // Non-global copied install mismatch includes --target in sync hint
      const customCopiedTarget = path.join(profHome, "custom-copied-profile-plugin");
      execFileSync(
        process.execPath,
        [
          INSTALL_SCRIPT,
          "install",
          "--profile=full",
          "--target",
          customCopiedTarget,
          "--no-enable",
          "--no-acp",
        ],
        { env, encoding: "utf8" },
      );
      await fs.writeFile(cfgPath, `${JSON.stringify({ toolProfile: "minimal" }, null, 2)}\n`, "utf8");
      const copiedMismatchText = execFileSync(
        process.execPath,
        [INSTALL_SCRIPT, "doctor", "--target", customCopiedTarget, "--no-acp"],
        { env, encoding: "utf8" },
      );
      assert.match(
        copiedMismatchText,
        /Hint: run 'node ".*install\.mjs" config --profile minimal --target ".*"' to sync mcp_config\.json \(currently full: 5 tools\)\./,
      );
      assert.ok(copiedMismatchText.includes(`--target "${customCopiedTarget}"`));
    } finally {
      await fs.rm(profHome, { recursive: true, force: true });
    }
  });

  it("persists --spill on|off across install/config/update/reset, displays [env: AGY_FAST_SPILL], resolves GEMINI_HOME fallback, blocks symlink writes, and stays fail-open on unreadable spill cache in doctor", async () => {
    const spillHome = await fs.mkdtemp(path.join(os.tmpdir(), "agy-fast-spill-cfg-"));
    try {
      const cacheDir = path.join(spillHome, ".gemini", "cache", "agy-fast");
      const spillsDir = path.join(cacheDir, "spills");
      const cfgPath = path.join(cacheDir, "config.json");
      const env = makeIsolatedEnv(spillHome, { AGY_FAST_AUTO_UPDATE: "off" });
      delete env.AGY_FAST_CACHE_DIR;
      delete env.AGY_FAST_SPILL;

      // 1. Default config displays spill: on (text + --json)
      const defaultCfgOut = execFileSync(process.execPath, [INSTALL_SCRIPT, "config"], {
        env,
        encoding: "utf8",
      });
      assert.match(defaultCfgOut, /spill\s+: on \(save >8\.8 KB tool outputs to private cache\)/);
      const defaultCfgJson = JSON.parse(
        execFileSync(process.execPath, [INSTALL_SCRIPT, "config", "--json"], {
          env,
          encoding: "utf8",
        }),
      );
      assert.strictEqual(defaultCfgJson.effective.spill, true);
      assert.strictEqual(defaultCfgJson.envOverrides.spill, undefined);

      // 2. Install with --spill=off persists boolean false and reflects in doctor & config
      const instOffOut = execFileSync(
        process.execPath,
        [INSTALL_SCRIPT, "install", "--no-enable", "--no-acp", "--spill=off"],
        { env, encoding: "utf8" },
      );
      assert.match(instOffOut, /Spill cache\s+: off \(config\.json; 0 files\)/);
      const savedOff = JSON.parse(await fs.readFile(cfgPath, "utf8")) as { spill?: unknown };
      assert.strictEqual(savedOff.spill, false);

      const cfgOffOut = execFileSync(process.execPath, [INSTALL_SCRIPT, "config"], {
        env,
        encoding: "utf8",
      });
      assert.match(cfgOffOut, /spill\s+: off$/m);

      // config --reset removes persisted spill: false back to default true
      const resetSpillJson = JSON.parse(
        execFileSync(process.execPath, [INSTALL_SCRIPT, "config", "--reset", "--no-acp", "--json"], {
          env,
          encoding: "utf8",
        }),
      );
      assert.strictEqual(resetSpillJson.saved.spill, undefined);
      assert.strictEqual(resetSpillJson.effective.spill, true);

      // 3. Normalized boolean aliases (1/true/on/0/false/off) work in config and update
      execFileSync(process.execPath, [INSTALL_SCRIPT, "config", "--spill", "1"], {
        env,
        encoding: "utf8",
      });
      assert.strictEqual(JSON.parse(await fs.readFile(cfgPath, "utf8")).spill, true);

      execFileSync(
        process.execPath,
        [INSTALL_SCRIPT, "update", "--skip-version", "9.9.9", "--spill", "false"],
        { env, encoding: "utf8" },
      );
      assert.strictEqual(JSON.parse(await fs.readFile(cfgPath, "utf8")).spill, false);

      // UTF-8 BOM in config.json is tolerated by config & doctor
      await fs.writeFile(cfgPath, `\uFEFF${JSON.stringify({ spill: false })}\n`, "utf8");
      const bomCfgOut = execFileSync(process.execPath, [INSTALL_SCRIPT, "config"], {
        env,
        encoding: "utf8",
      });
      assert.match(bomCfgOut, /spill\s+: off$/m);

      execFileSync(process.execPath, [INSTALL_SCRIPT, "config", "--spill=true"], {
        env,
        encoding: "utf8",
      });
      assert.strictEqual(JSON.parse(await fs.readFile(cfgPath, "utf8")).spill, true);

      // 4. Seed real spill files (2 fresh + 1 expired >24h), unrelated file, symlinked spill, and staging dirs
      await fs.mkdir(spillsDir, { recursive: true, mode: 0o700 });
      const fresh1 = path.join(spillsDir, "spill-1750000000001-run_checks-aaaaaaaaaaaa.txt");
      const fresh2 = path.join(spillsDir, "spill-1750000000002-batch_search-bbbbbbbbbbbb.txt");
      const expired1 = path.join(spillsDir, "spill-1700000000003-apply_edits-cccccccccccc.txt");
      const unrelated = path.join(spillsDir, "notes.txt");
      await fs.writeFile(fresh1, "a".repeat(2048), "utf8");
      await fs.writeFile(fresh2, "b".repeat(1024), "utf8");
      await fs.writeFile(expired1, "c".repeat(1024), "utf8");
      await fs.writeFile(unrelated, "unrelated user note", "utf8");
      const expiredDate = new Date(Date.now() - 48 * 60 * 60 * 1000);
      await fs.utimes(expired1, expiredDate, expiredDate);

      const staging1 = path.join(cacheDir, "staging-12345-1700000000000");
      const staging2 = path.join(cacheDir, "staging-67890-1700000000001");
      await fs.mkdir(staging1, { recursive: true });
      await fs.mkdir(staging2, { recursive: true });

      const extTarget = path.join(spillHome, "ext-spill-target.txt");
      await fs.writeFile(extTarget, "z".repeat(4096), "utf8");
      await fs
        .symlink(extTarget, path.join(spillsDir, "spill-1750000000004-run_checks-dddddddddddd.txt"))
        .catch(() => {});
      await fs
        .symlink(
          spillHome,
          path.join(cacheDir, "staging-99999-1700000000002"),
          process.platform === "win32" ? "junction" : "dir",
        )
        .catch(() => {});

      const docOut = execFileSync(process.execPath, [INSTALL_SCRIPT, "doctor", "--no-acp"], {
        env,
        encoding: "utf8",
      });
      assert.match(
        docOut,
        /Spill cache\s+: on \(3 files, 4\.0 KiB; 1 expired >24h; 2 orphaned staging dir\(s\); dir: ~[/\\]\.gemini[/\\]cache[/\\]agy-fast[/\\]spills\)/,
      );

      const docJson = JSON.parse(
        execFileSync(process.execPath, [INSTALL_SCRIPT, "doctor", "--no-acp", "--json"], {
          env,
          encoding: "utf8",
        }),
      );
      assert.strictEqual(docJson.ok, true);
      assert.strictEqual(docJson.spillCache.enabled, true);
      assert.strictEqual(docJson.spillCache.source, "config");
      assert.strictEqual(docJson.spillCache.fileCount, 3);
      assert.strictEqual(docJson.spillCache.totalBytes, 4096);
      assert.strictEqual(docJson.spillCache.expiredCount, 1);
      assert.strictEqual(docJson.spillCache.orphanedStagingCount, 2);
      assert.strictEqual(docJson.spillCache.unsafePath, false);

      // Strictly read-only: expired file, unrelated file, and staging dirs remain untouched
      assert.equal((await fs.stat(expired1)).size, 1024);
      assert.equal(await fs.readFile(unrelated, "utf8"), "unrelated user note");
      assert.ok((await fs.stat(staging1)).isDirectory());

      // 5. Env AGY_FAST_SPILL overrides config.json with [env: AGY_FAST_SPILL] display in doctor & config
      const docEnvOff = execFileSync(process.execPath, [INSTALL_SCRIPT, "doctor", "--no-acp"], {
        env: { ...env, AGY_FAST_SPILL: "0" },
        encoding: "utf8",
      });
      assert.match(
        docEnvOff,
        /Spill cache\s+: off \(3 files, 4\.0 KiB; 1 expired >24h; 2 orphaned staging dir\(s\); dir: ~[/\\]\.gemini[/\\]cache[/\\]agy-fast[/\\]spills\) \[env: AGY_FAST_SPILL\]/,
      );
      const docEnvOffJson = JSON.parse(
        execFileSync(process.execPath, [INSTALL_SCRIPT, "doctor", "--no-acp", "--json"], {
          env: { ...env, AGY_FAST_SPILL: "0" },
          encoding: "utf8",
        }),
      );
      assert.strictEqual(docEnvOffJson.spillCache.enabled, false);
      assert.strictEqual(docEnvOffJson.spillCache.source, "env");
      assert.strictEqual(docEnvOffJson.spillCache.envValue, "0");
      assert.strictEqual(docEnvOffJson.spillCache.envOverride, "AGY_FAST_SPILL");

      const cfgEnvOffText = execFileSync(process.execPath, [INSTALL_SCRIPT, "config"], {
        env: { ...env, AGY_FAST_SPILL: "0" },
        encoding: "utf8",
      });
      assert.match(cfgEnvOffText, /spill\s+: off \(overridden by AGY_FAST_SPILL env\)/);
      const cfgEnvOffJson = JSON.parse(
        execFileSync(process.execPath, [INSTALL_SCRIPT, "config", "--json"], {
          env: { ...env, AGY_FAST_SPILL: "0" },
          encoding: "utf8",
        }),
      );
      assert.strictEqual(cfgEnvOffJson.effective.spill, false);
      assert.strictEqual(cfgEnvOffJson.envOverrides.spill, "AGY_FAST_SPILL");

      execFileSync(process.execPath, [INSTALL_SCRIPT, "config", "--spill", "off"], {
        env,
        encoding: "utf8",
      });
      const docEnvOn = execFileSync(process.execPath, [INSTALL_SCRIPT, "doctor", "--no-acp"], {
        env: { ...env, AGY_FAST_SPILL: "1" },
        encoding: "utf8",
      });
      assert.match(
        docEnvOn,
        /Spill cache\s+: on \(3 files, 4\.0 KiB;.*\) \[env: AGY_FAST_SPILL\]/,
      );

      // 6. GEMINI_HOME set (AGY_FAST_CACHE_DIR unset) honors canonical config --spill off & surfaces orphaned staging dirs
      const isoHome = path.join(spillHome, "p12-home");
      const isoGem = path.join(spillHome, "p12-iso-gem");
      const isoTarget = path.join(spillHome, "p12-plugin");
      const isoEnv = makeIsolatedEnv(isoHome, {
        AGY_FAST_AUTO_UPDATE: "off",
        GEMINI_HOME: isoGem,
      });
      delete isoEnv.AGY_FAST_CACHE_DIR;
      delete isoEnv.AGY_FAST_SPILL;

      execFileSync(
        process.execPath,
        [INSTALL_SCRIPT, "install", "--target", isoTarget, "--no-enable", "--no-acp"],
        { env: isoEnv, encoding: "utf8" },
      );
      execFileSync(process.execPath, [INSTALL_SCRIPT, "config", "--spill", "off"], {
        env: isoEnv,
        encoding: "utf8",
      });
      const isoCanonicalCfg = path.join(isoHome, ".gemini", "cache", "agy-fast", "config.json");
      assert.strictEqual(JSON.parse(await fs.readFile(isoCanonicalCfg, "utf8")).spill, false);
      assert.strictEqual(
        isSpillEnabled({ HOME: isoHome, USERPROFILE: isoHome, GEMINI_HOME: isoGem }),
        false,
        "runtime isSpillEnabled MUST respect canonical config --spill off when GEMINI_HOME is set",
      );

      const isoCanonicalStaging = path.join(
        isoHome,
        ".gemini",
        "cache",
        "agy-fast",
        "staging-42424-1700000000000",
      );
      await fs.mkdir(isoCanonicalStaging, { recursive: true });

      // Even before GEMINI_HOME/cache/agy-fast exists, doctor reports off + canonical orphaned staging dir
      const docGemBefore = execFileSync(
        process.execPath,
        [INSTALL_SCRIPT, "doctor", "--target", isoTarget, "--no-acp"],
        { env: isoEnv, encoding: "utf8" },
      );
      assert.match(
        docGemBefore,
        /Spill cache\s+: off \(config\.json; 0 files; 1 orphaned staging dir\(s\); dir: .*p12-iso-gem[/\\]cache[/\\]agy-fast[/\\]spills\)/,
      );

      // Once GEMINI_HOME has a spill file (no explicit config.json there), doctor still reports off + 1 file + 1 orphaned staging dir
      const isoGemSpills = path.join(isoGem, "cache", "agy-fast", "spills");
      await fs.mkdir(isoGemSpills, { recursive: true });
      await fs.writeFile(
        path.join(isoGemSpills, "spill-1750000000010-run_checks-1234567890ab.txt"),
        "g".repeat(512),
        "utf8",
      );
      const docGemWithSpill = execFileSync(
        process.execPath,
        [INSTALL_SCRIPT, "doctor", "--target", isoTarget, "--no-acp"],
        { env: isoEnv, encoding: "utf8" },
      );
      assert.match(
        docGemWithSpill,
        /Spill cache\s+: off \(config\.json; 1 file, 512 B; 1 orphaned staging dir\(s\); dir: .*p12-iso-gem[/\\]cache[/\\]agy-fast[/\\]spills\)/,
      );

      // Explicit GEMINI_HOME/cache/agy-fast/config.json takes precedence over canonical config.json
      await fs.writeFile(
        path.join(isoGem, "cache", "agy-fast", "config.json"),
        JSON.stringify({ spill: true }),
        "utf8",
      );
      const docGemOverrideOn = execFileSync(
        process.execPath,
        [INSTALL_SCRIPT, "doctor", "--target", isoTarget, "--no-acp"],
        { env: isoEnv, encoding: "utf8" },
      );
      assert.match(
        docGemOverrideOn,
        /Spill cache\s+: on \(1 file, 512 B; 1 orphaned staging dir\(s\); dir: .*p12-iso-gem[/\\]cache[/\\]agy-fast[/\\]spills\)/,
      );

      // 7. Symlink refusal: symlinked config.json, cacheDir, or cacheParent MUST fail without replacing symlink or leaking JSON
      const symHome = path.join(spillHome, "p11-sym-home");
      const symCacheDir = path.join(symHome, ".gemini", "cache", "agy-fast");
      const secretPath = path.join(spillHome, "secret.json");
      await fs.mkdir(symCacheDir, { recursive: true, mode: 0o700 });
      await fs.writeFile(secretPath, JSON.stringify({ secret: "leaked" }), "utf8");
      const symCfgPath = path.join(symCacheDir, "config.json");
      let fileSymlinkSupported = true;
      try {
        await fs.symlink(secretPath, symCfgPath);
      } catch (err) {
        const code = (err as NodeJS.ErrnoException)?.code;
        if (code === "EPERM" || code === "EACCES") {
          fileSymlinkSupported = false;
        } else {
          throw err;
        }
      }
      if (fileSymlinkSupported) {
        const symEnv = makeIsolatedEnv(symHome, { AGY_FAST_AUTO_UPDATE: "off" });
        delete symEnv.AGY_FAST_CACHE_DIR;
        delete symEnv.AGY_FAST_SPILL;
        assert.throws(() => {
          execFileSync(process.execPath, [INSTALL_SCRIPT, "config", "--spill", "off"], {
            env: symEnv,
            stdio: "pipe",
          });
        }, /symlinked config file/i);
        assert.strictEqual(
          (await fs.lstat(symCfgPath)).isSymbolicLink(),
          true,
          "symlinked config.json MUST NOT be replaced",
        );
        assert.strictEqual(
          await fs.readFile(secretPath, "utf8"),
          JSON.stringify({ secret: "leaked" }),
          "symlink target secret.json MUST remain untouched",
        );
        const cacheEntriesAfter = await fs.readdir(symCacheDir);
        assert.deepEqual(
          cacheEntriesAfter,
          ["config.json"],
          "no leaked temp files may remain after symlink refusal",
        );
      }

      const symDirHome = path.join(spillHome, "p11-symdir-home");
      const symDirParent = path.join(symDirHome, ".gemini", "cache");
      const outsideTargetDir = path.join(spillHome, "outside-cache-victim");
      await fs.mkdir(symDirParent, { recursive: true });
      await fs.mkdir(outsideTargetDir, { recursive: true });
      let dirSymlinkSupported = true;
      try {
        await fs.symlink(
          outsideTargetDir,
          path.join(symDirParent, "agy-fast"),
          process.platform === "win32" ? "junction" : "dir",
        );
      } catch (err) {
        const code = (err as NodeJS.ErrnoException)?.code;
        if (code === "EPERM" || code === "EACCES") {
          dirSymlinkSupported = false;
        } else {
          throw err;
        }
      }
      if (dirSymlinkSupported) {
        const symDirEnv = makeIsolatedEnv(symDirHome, { AGY_FAST_AUTO_UPDATE: "off" });
        delete symDirEnv.AGY_FAST_CACHE_DIR;
        delete symDirEnv.AGY_FAST_SPILL;
        assert.throws(() => {
          execFileSync(process.execPath, [INSTALL_SCRIPT, "config", "--spill", "off"], {
            env: symDirEnv,
            stdio: "pipe",
          });
        }, /symlinked cache directory/i);
        assert.deepEqual(await fs.readdir(outsideTargetDir), []);
      }

      // 8. Fail-open regression on non-root POSIX: EACCES on spill cache parent/dir/config MUST NOT crash doctor or read-only config
      if (process.platform !== "win32" && typeof process.getuid === "function" && process.getuid() !== 0) {
        const eaccesHome = path.join(spillHome, "eacces-home");
        const eaccesTarget = path.join(spillHome, "eacces-plugin");
        const eaccesCacheParent = path.join(eaccesHome, ".gemini", "cache");
        const eaccesCacheDir = path.join(eaccesCacheParent, "agy-fast");
        const eaccesSpillsDir = path.join(eaccesCacheDir, "spills");
        const eaccesCfgPath = path.join(eaccesCacheDir, "config.json");
        const eaccesEnv = makeIsolatedEnv(eaccesHome, { AGY_FAST_AUTO_UPDATE: "off" });
        delete eaccesEnv.AGY_FAST_CACHE_DIR;
        delete eaccesEnv.AGY_FAST_SPILL;

        execFileSync(
          process.execPath,
          [INSTALL_SCRIPT, "install", "--target", eaccesTarget, "--no-enable", "--no-acp", "--spill=off"],
          { env: eaccesEnv, encoding: "utf8" },
        );
        await fs.mkdir(eaccesSpillsDir, { recursive: true, mode: 0o700 });

        try {
          // Case A: unreadable config.json (EACCES on open)
          await fs.chmod(eaccesCfgPath, 0o000);
          const cfgUnreadableRes = spawnSync(
            process.execPath,
            [INSTALL_SCRIPT, "doctor", "--target", eaccesTarget, "--no-acp", "--json"],
            { env: eaccesEnv, encoding: "utf8" },
          );
          assert.equal(cfgUnreadableRes.status, 0, cfgUnreadableRes.stderr);
          assert.equal(JSON.parse(cfgUnreadableRes.stdout).ok, true);
          await fs.chmod(eaccesCfgPath, 0o600);

          // Case B: non-traversable cacheDir (EACCES on lstatSafe(config.json) and lstatSafe(spills))
          await fs.chmod(eaccesCacheDir, 0o000);
          const dirUnreadableDoc = spawnSync(
            process.execPath,
            [INSTALL_SCRIPT, "doctor", "--target", eaccesTarget, "--no-acp", "--json"],
            { env: eaccesEnv, encoding: "utf8" },
          );
          assert.equal(dirUnreadableDoc.status, 0, dirUnreadableDoc.stderr);
          const dirUnreadableJson = JSON.parse(dirUnreadableDoc.stdout);
          assert.equal(dirUnreadableJson.ok, true);
          assert.equal(dirUnreadableJson.spillCache.enabled, true);
          assert.equal(dirUnreadableJson.spillCache.fileCount, 0);

          const dirUnreadableCfg = spawnSync(
            process.execPath,
            [INSTALL_SCRIPT, "config", "--json"],
            { env: eaccesEnv, encoding: "utf8" },
          );
          assert.equal(dirUnreadableCfg.status, 0, dirUnreadableCfg.stderr);
          assert.equal(JSON.parse(dirUnreadableCfg.stdout).effective.spill, true);
          await fs.chmod(eaccesCacheDir, 0o700);

          // Case C: non-traversable cacheParent (EACCES on lstatSafe(cacheDir) inside verifySafeCacheDir)
          await fs.chmod(eaccesCacheParent, 0o000);
          const parentUnreadableDoc = spawnSync(
            process.execPath,
            [INSTALL_SCRIPT, "doctor", "--target", eaccesTarget, "--no-acp"],
            { env: eaccesEnv, encoding: "utf8" },
          );
          assert.equal(parentUnreadableDoc.status, 0, parentUnreadableDoc.stderr);
          assert.match(parentUnreadableDoc.stdout, /Spill cache\s+: on \(0 files/);
        } finally {
          await fs.chmod(eaccesCacheParent, 0o700).catch(() => {});
          await fs.chmod(eaccesCacheDir, 0o700).catch(() => {});
          await fs.chmod(eaccesCfgPath, 0o600).catch(() => {});
        }
      }

      // 9. Invalid --spill values fail fast
      for (const badArgs of [
        ["config", "--spill"],
        ["config", "--spill="],
        ["config", "--spill", "--json"],
        ["config", "--spill", "maybe"],
        ["config", "--spill=invalid"],
      ]) {
        assert.throws(() => {
          execFileSync(process.execPath, [INSTALL_SCRIPT, ...badArgs], { env, stdio: "pipe" });
        }, /--spill/);
      }
    } finally {
      await fs.rm(spillHome, { recursive: true, force: true });
    }
  });

  it("prints manual-update & auto-update opt-in hint after install only in notify mode", async () => {
    const tmpHome = await fs.mkdtemp(path.join(os.tmpdir(), "agy-install-update-hint-"));
    try {
      const target = path.join(tmpHome, "plugin");
      const env = makeIsolatedEnv(tmpHome, {
        AGY_FAST_AUTO_UPDATE: undefined,
      });

      const defaultOut = execFileSync(
        process.execPath,
        [INSTALL_SCRIPT, "install", "--target", target, "--no-acp"],
        { env, encoding: "utf8" },
      );
      assert.match(defaultOut, /Updates \(manual\/notify\)/);
      assert.match(defaultOut, /config --auto-update auto/);

      const autoOut = execFileSync(
        process.execPath,
        [INSTALL_SCRIPT, "install", "--target", target, "--no-acp", "--auto-update", "auto"],
        { env, encoding: "utf8" },
      );
      assert.doesNotMatch(autoOut, /Updates \(manual\/notify\)/);

      const offOut = execFileSync(
        process.execPath,
        [INSTALL_SCRIPT, "install", "--target", target, "--no-acp", "--auto-update", "off"],
        { env, encoding: "utf8" },
      );
      assert.doesNotMatch(offOut, /Updates \(manual\/notify\)/);
    } finally {
      await fs.rm(tmpHome, { recursive: true, force: true });
    }
  });

  it("prints compact host-agnostic Swarm worker --cli brief via swarm-brief and falls back cleanly in doctor", async () => {
    const sbHome = await fs.mkdtemp(path.join(os.tmpdir(), "agy-fast-swarm-brief-"));
    try {
      const env = makeIsolatedEnv(sbHome);
      const customTarget = path.join(sbHome, "plugin-root");
      const expectedPosix = path.join(customTarget, "dist", "mcp-server.mjs").split(path.sep).join("/");

      const briefOut = execFileSync(
        process.execPath,
        [INSTALL_SCRIPT, "swarm-brief", "--quiet", "--target", customTarget],
        { env, encoding: "utf8" },
      );
      assert.match(briefOut, /Worker CLI Tooling \(agy-fast --cli\)/);
      assert.doesNotMatch(briefOut, /SessionStart|read_file|>150k/);
      assert.ok(briefOut.includes(expectedPosix), "swarm-brief must embed resolved dist/mcp-server.mjs path");
      assert.match(briefOut, /--cli <search\|outline\|slice\|edit\|check>/);
      assert.match(briefOut, /`--cli slice src\/a\.ts:1-60,90-120` \(positional `path:s-e`, NOT `--lineRanges`\)/);
      assert.match(briefOut, /--cli edit --best-effort --from-file edits\.json/);
      assert.match(briefOut, /inline `--path f --old a --new b`/);
      assert.match(briefOut, /--json-b64/);
      assert.match(briefOut, /--cli check --compact/);
      assert.ok(Buffer.byteLength(briefOut, "utf8") <= 1024, "swarm-brief must remain compact <= 1 KB");

      const subsetOut = execFileSync(
        process.execPath,
        [INSTALL_SCRIPT, "swarm-brief", "--quiet", "--tools", "batch_search,run_checks", "--target", customTarget],
        { env, encoding: "utf8" },
      );
      assert.match(subsetOut, /--cli <search\|check>/);
      assert.doesNotMatch(subsetOut, /`edit`:/);
      assert.doesNotMatch(subsetOut, /`slice`:/);

      const readonlyOut = execFileSync(
        process.execPath,
        [INSTALL_SCRIPT, "swarm-brief", "--quiet", "--profile", "readonly", "--target", customTarget],
        { env, encoding: "utf8" },
      );
      assert.match(readonlyOut, /--cli <search\|outline\|slice>/);
      assert.doesNotMatch(readonlyOut, /`edit`:/);
      assert.doesNotMatch(readonlyOut, /`check`:/);

      assert.throws(
        () =>
          execFileSync(
            process.execPath,
            [INSTALL_SCRIPT, "swarm-brief", "--profile", "readonly", "--tools", "batch_search"],
            { env, encoding: "utf8" },
          ),
        /Cannot combine --profile and --tools/,
      );

      assert.throws(
        () =>
          execFileSync(
            process.execPath,
            [INSTALL_SCRIPT, "swarm-brief", "--host", "generic"],
            { env, encoding: "utf8" },
          ),
        /only supported with the 'mcp-config' command/,
      );

      assert.throws(
        () =>
          execFileSync(
            process.execPath,
            [INSTALL_SCRIPT, "swarm-brief", "--no-acp"],
            { env, encoding: "utf8" },
          ),
        /--no-acp is not supported with the 'swarm-brief' command/,
      );

      // Verify doctor preserves --target on custom target installations
      execFileSync(
        process.execPath,
        [INSTALL_SCRIPT, "install", "--no-enable", "--no-acp", "--target", customTarget],
        { env, encoding: "utf8" },
      );
      const customDocOut = execFileSync(
        process.execPath,
        [INSTALL_SCRIPT, "doctor", "--no-acp", "--target", customTarget],
        { env, encoding: "utf8" },
      );
      const customTargetPosix = customTarget.split(path.sep).join("/");
      const customScriptPosix = path.join(customTarget, "scripts", "install.mjs").split(path.sep).join("/");
      assert.ok(
        customDocOut.includes(`- Swarm brief : node "${customScriptPosix}" swarm-brief --target "${customTargetPosix}"`),
        `doctor Swarm brief hint for --target must include --target flag, got:\n${customDocOut}`,
      );

      // Verify install.ps1 forwards swarm-brief without injecting install
      const ps1Source = await fs.readFile(INSTALL_PS1, "utf8");
      assert.match(ps1Source, /\$subcommands\s*=\s*@\([^)]*"swarm-brief"/);

      // Verify doctor falls back to npx -y agy-fast swarm-brief when targetDir/scripts/install.mjs is absent
      execFileSync(process.execPath, [INSTALL_SCRIPT, "install", "--no-enable", "--no-acp"], {
        env,
        encoding: "utf8",
      });
      const installedDir = path.join(sbHome, ".gemini", "config", "plugins", "agy-fast");
      await fs.rm(path.join(installedDir, "scripts", "install.mjs"), { force: true });
      const fallbackDocOut = execFileSync(
        process.execPath,
        [INSTALL_SCRIPT, "doctor", "--no-acp"],
        { env, encoding: "utf8" },
      );
      assert.match(fallbackDocOut, /- Swarm brief : npx -y agy-fast swarm-brief/);
      const repoPosix = path.resolve(process.cwd()).split(path.sep).join("/");
      assert.ok(
        !fallbackDocOut.includes(repoPosix),
        "doctor Swarm brief fallback must not hardcode REPO_ROOT",
      );
    } finally {
      await fs.rm(sbHome, { recursive: true, force: true });
    }
  });
});

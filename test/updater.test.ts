import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import crypto from "node:crypto";
import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, before, describe, it } from "node:test";
import { pathToFileURL } from "node:url";
import {
  buildGithubCompareUrl,
  buildGithubReleaseUrl,
  clearSkippedVersion,
  compareSemver,
  consumeSnapshotUpdateNotice,
  detectInstallKind,
  detectTagHijack,
  extractGithubSlug,
  fetchLatestRemoteVersion,
  getHomeDir,
  getUpdaterPaths,
  parseSha256Sums,
  pickLatestSemverTag,
  readInstalledVersion,
  readUpdateState,
  resolveUpdaterSettings,
  runPluginUpdate,
  shouldTriggerBackgroundCheck,
  skipUpdateVersion,
  UPDATER_OPTIONAL_FILES,
  UPDATER_RUNTIME_FILES,
  validateRepoUrl,
  verifyStagedChecksums,
  verifyStagedPlugin,
  writeUpdateState,
} from "../src/utils/updater-core.js";

const REPO_ROOT = process.cwd();
const INSTALL_SCRIPT = path.join(REPO_ROOT, "scripts", "install.mjs");
const UPDATER_DIST = path.join(REPO_ROOT, "dist", "updater.mjs");

describe("updater optional files", () => {
  it("includes README.zh-TW.md in the optional updater file set", () => {
    assert.ok(UPDATER_OPTIONAL_FILES.includes("README.zh-TW.md"));
  });

  it("includes README.ja.md in the optional updater file set", () => {
    assert.ok(UPDATER_OPTIONAL_FILES.includes("README.ja.md"));
  });

  it("includes docs/TERMUX.md and sponsor SVGs in both installer and updater optional file sets", async () => {
    const installSrc = await fs.readFile(INSTALL_SCRIPT, "utf8");
    for (const rel of [
      "docs/TERMUX.md",
      "assets/sponsor-qoder-light.svg",
      "assets/sponsor-qoder-dark.svg",
    ] as const) {
      assert.ok(UPDATER_OPTIONAL_FILES.includes(rel), `UPDATER_OPTIONAL_FILES missing ${rel}`);
      assert.ok(installSrc.includes(`"${rel}"`), `scripts/install.mjs OPTIONAL_DOC_FILES missing ${rel}`);
    }
  });
});

function makeNoGitEnv(extra: NodeJS.ProcessEnv = {}): NodeJS.ProcessEnv {
  const cleaned: NodeJS.ProcessEnv = {};
  for (const [k, v] of Object.entries(process.env)) {
    if (k.toLowerCase() === "path") continue;
    cleaned[k] = v;
  }
  return { ...cleaned, PATH: "", ...extra };
}

function git(cwd: string, args: string[], env?: NodeJS.ProcessEnv): string {
  return execFileSync("git", args, {
    cwd,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
    ...(env ? { env } : {}),
  });
}

async function copyRuntimeFixture(dstDir: string, version: string, marker: string): Promise<void> {
  await fs.mkdir(dstDir, { recursive: true });
  for (const rel of [...UPDATER_RUNTIME_FILES, ".gitignore"]) {
    const src = path.join(REPO_ROOT, rel);
    const dst = path.join(dstDir, rel);
    await fs.mkdir(path.dirname(dst), { recursive: true });
    await fs.copyFile(src, dst);
  }
  const manifestPath = path.join(dstDir, "plugin.json");
  const manifest = JSON.parse(await fs.readFile(manifestPath, "utf8")) as Record<string, unknown>;
  manifest.version = version;
  await fs.writeFile(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`, "utf8");
  const rulesPath = path.join(dstDir, "rules", "AGENTS.md");
  const rules = await fs.readFile(rulesPath, "utf8");
  await fs.writeFile(rulesPath, `${rules}\n<!-- marker:${marker} -->\n`, "utf8");
}

function runSessionStartHook(
  hookPath: string,
  workspaceDir: string,
  env: NodeJS.ProcessEnv,
): Promise<{ code: number | null; stdout: string }> {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [hookPath], {
      stdio: ["pipe", "pipe", "pipe"],
      windowsHide: true,
      env,
    });
    let stdout = "";
    child.stdout.on("data", (d) => (stdout += d.toString("utf8")));
    child.on("error", reject);
    child.on("close", (code) => resolve({ code, stdout }));
    child.stdin.end(JSON.stringify({ cwd: workspaceDir }));
  });
}

describe("auto-updater", () => {
  let rootTmp: string;
  let originRepoDir: string;
  let originRepoUrl: string;
  let workRepoDir: string;

  before(async () => {
    rootTmp = await fs.mkdtemp(path.join(os.tmpdir(), "agy-fast-updater-"));
    originRepoDir = path.join(rootTmp, "origin.git");
    workRepoDir = path.join(rootTmp, "work");
    await fs.mkdir(originRepoDir, { recursive: true });
    await fs.mkdir(workRepoDir, { recursive: true });

    git(originRepoDir, ["init", "--bare"]);
    originRepoUrl = pathToFileURL(originRepoDir).href;

    git(workRepoDir, ["init", "-b", "main"]);
    git(workRepoDir, ["config", "user.email", "test@example.com"]);
    git(workRepoDir, ["config", "user.name", "Test"]);
    git(workRepoDir, ["remote", "add", "origin", originRepoUrl]);

    // Publish v0.2.0
    await copyRuntimeFixture(workRepoDir, "0.2.0", "release-0.2.0");
    git(workRepoDir, ["add", "."]);
    git(workRepoDir, ["commit", "-m", "release v0.2.0"]);
    git(workRepoDir, ["tag", "-a", "v0.2.0", "-m", "v0.2.0"]);

    // Publish v0.3.0
    await copyRuntimeFixture(workRepoDir, "0.3.0", "release-0.3.0");
    git(workRepoDir, ["add", "."]);
    git(workRepoDir, ["commit", "-m", "release v0.3.0"]);
    git(workRepoDir, ["tag", "-a", "v0.3.0", "-m", "v0.3.0"]);
    git(workRepoDir, ["push", "origin", "main", "--tags"]);
  });

  after(async () => {
    await fs.rm(rootTmp, { recursive: true, force: true });
  });

  it("parses semver tags accurately and skips prereleases", () => {
    assert.equal(compareSemver("0.10.0", "0.2.0"), 1);
    assert.equal(compareSemver("v0.2.0", "0.2.0"), 0);
    assert.equal(compareSemver("0.1.9", "0.2.0"), -1);

    const lsOut = [
      "111111 refs/tags/v0.1.0",
      "222222 refs/tags/v0.2.0",
      "333333 refs/tags/v0.2.0^{}",
      "444444 refs/tags/v0.10.0",
      "555555 refs/tags/v0.11.0-beta.1",
    ].join("\n");
    const best = pickLatestSemverTag(lsOut);
    assert.deepEqual(best, {
      tag: "v0.10.0",
      version: "0.10.0",
      commitSha: "444444",
    });

    const now = Date.now();
    assert.equal(
      shouldTriggerBackgroundCheck(
        { lastCheckAt: new Date(now - 60_000).toISOString() },
        now,
        4 * 3600 * 1000,
      ),
      false,
    );
    assert.equal(
      shouldTriggerBackgroundCheck(
        { lastCheckAt: new Date(now - 5 * 3600 * 1000).toISOString() },
        now,
        4 * 3600 * 1000,
      ),
      true,
    );
  });

  it("auto-updates a copied install atomically, emits one-shot SessionStart notice, and respects notify/off modes", async () => {
    const fakeHome = path.join(rootTmp, "home-copied");
    const pluginDir = path.join(fakeHome, ".gemini", "config", "plugins", "agy-fast");
    const cacheDir = path.join(fakeHome, ".gemini", "cache", "agy-fast");
    await copyRuntimeFixture(pluginDir, "0.2.0", "release-0.2.0");

    const envBase: NodeJS.ProcessEnv = {
      ...process.env,
      HOME: fakeHome,
      USERPROFILE: fakeHome,
      AGY_FAST_CACHE_DIR: cacheDir,
      AGY_FAST_REPO: originRepoUrl,
    };

    // 1. Disabled mode skips background checks completely
    const disabledRes = await runPluginUpdate({
      pluginDir,
      background: true,
      env: { ...envBase, AGY_FAST_AUTO_UPDATE: "off" },
    });
    assert.equal(disabledRes.status, "skipped-disabled");
    assert.equal(await readInstalledVersion(pluginDir), "0.2.0");

    // 1b. Default (unset AGY_FAST_AUTO_UPDATE and empty config.json) resolves to notify-only (no silent code overwrite)
    const defaultSettings = await resolveUpdaterSettings(envBase);
    assert.equal(defaultSettings.mode, "notify");
    const defaultBgRes = await runPluginUpdate({
      pluginDir,
      background: true,
      env: envBase,
    });
    assert.equal(defaultBgRes.status, "available");
    assert.equal(defaultBgRes.latestVersion, "0.3.0");
    assert.equal(await readInstalledVersion(pluginDir), "0.2.0");

    // 2. Notify mode reports available update without overwriting files
    const notifyRes = await runPluginUpdate({
      pluginDir,
      background: true,
      env: { ...envBase, AGY_FAST_AUTO_UPDATE: "notify" },
    });
    assert.equal(notifyRes.status, "available");
    assert.equal(notifyRes.latestVersion, "0.3.0");
    assert.equal(await readInstalledVersion(pluginDir), "0.2.0");
    const notifyNotice = await consumeSnapshotUpdateNotice(pluginDir, "0.2.0", envBase);
    assert.match(notifyNotice ?? "", /Update available: v0\.2\.0 -> v0\.3\.0/);
    // Second read does NOT spam again for the same version
    assert.equal(await consumeSnapshotUpdateNotice(pluginDir, "0.2.0", envBase), null);

    // 3. Auto mode validates staged MCP server and atomically upgrades to v0.3.0
    const autoRes = await runPluginUpdate({
      pluginDir,
      background: true,
      env: { ...envBase, AGY_FAST_AUTO_UPDATE: "auto" },
    });
    assert.equal(autoRes.status, "updated");
    assert.equal(autoRes.latestVersion, "0.3.0");
    assert.equal(await readInstalledVersion(pluginDir), "0.3.0");
    assert.match(
      await fs.readFile(path.join(pluginDir, "rules", "AGENTS.md"), "utf8"),
      /marker:release-0\.3\.0/,
    );

    // 4. Next SessionStart injects the one-shot auto-updated notice, then stops repeating it
    const hookEnv: NodeJS.ProcessEnv = {
      ...envBase,
      AGY_FAST_AUTO_UPDATE: "auto",
      AGY_FAST_UPDATE_INTERVAL_HOURS: "24",
    };
    const hook1 = await runSessionStartHook(
      path.join(pluginDir, "dist", "session-start.mjs"),
      REPO_ROOT,
      hookEnv,
    );
    assert.equal(hook1.code, 0);
    const msg1 = JSON.parse(hook1.stdout).injectSteps[0].systemMessage.systemMessage as string;
    assert.match(msg1, /Auto-updated v0\.2\.0 -> v0\.3\.0/);

    const hook2 = await runSessionStartHook(
      path.join(pluginDir, "dist", "session-start.mjs"),
      REPO_ROOT,
      hookEnv,
    );
    const msg2 = JSON.parse(hook2.stdout).injectSteps[0].systemMessage.systemMessage as string;
    assert.doesNotMatch(msg2, /Auto-updated v0\.2\.0 -> v0\.3\.0/);

    // 5. Re-running update now reports up-to-date
    const upToDate = await runPluginUpdate({
      pluginDir,
      env: { ...envBase, AGY_FAST_AUTO_UPDATE: "auto" },
    });
    assert.equal(upToDate.status, "up-to-date");
  });

  it("protects symlinks, dirty git clones, concurrent locks, and rejects broken staged releases", async () => {
    const fakeHome = path.join(rootTmp, "home-guards");
    const cacheDir = path.join(fakeHome, ".gemini", "cache", "agy-fast");
    const envBase: NodeJS.ProcessEnv = {
      ...process.env,
      HOME: fakeHome,
      USERPROFILE: fakeHome,
      AGY_FAST_CACHE_DIR: cacheDir,
      AGY_FAST_REPO: originRepoUrl,
      AGY_FAST_AUTO_UPDATE: "auto",
    };

    // 1. Symlink install is never overwritten
    const realTarget = path.join(rootTmp, "dev-real");
    await copyRuntimeFixture(realTarget, "0.2.0", "dev-0.2.0");
    const linkDir = path.join(fakeHome, ".gemini", "config", "plugins", "agy-fast");
    await fs.mkdir(path.dirname(linkDir), { recursive: true });
    await fs.symlink(realTarget, linkDir, process.platform === "win32" ? "junction" : "dir");
    const linkRes = await runPluginUpdate({ pluginDir: linkDir, background: true, env: envBase });
    assert.equal(linkRes.status, "available");
    assert.equal(linkRes.installKind, "symlink");
    assert.equal(await readInstalledVersion(realTarget), "0.2.0");

    // 2. Clean git-clone inside plugins/agy-fast auto-updates cleanly; dirty clone is protected
    const cloneHome = path.join(rootTmp, "home-gitclone");
    const cloneDir = path.join(cloneHome, ".gemini", "config", "plugins", "agy-fast");
    await fs.mkdir(path.dirname(cloneDir), { recursive: true });
    git(path.dirname(cloneDir), ["clone", "--branch", "v0.2.0", originRepoUrl, cloneDir]);
    const cloneEnv: NodeJS.ProcessEnv = {
      ...envBase,
      HOME: cloneHome,
      USERPROFILE: cloneHome,
      AGY_FAST_CACHE_DIR: path.join(cloneHome, ".gemini", "cache", "agy-fast"),
    };

    // Dirty tree -> notify only
    await fs.writeFile(path.join(cloneDir, "local-edit.txt"), "dirty", "utf8");
    const dirtyRes = await runPluginUpdate({ pluginDir: cloneDir, background: true, env: cloneEnv });
    assert.equal(dirtyRes.status, "available");
    assert.equal(dirtyRes.installKind, "git-dirty");
    assert.equal(await readInstalledVersion(cloneDir), "0.2.0");

    // Clean tree -> auto-updates git clone to v0.3.0
    await fs.rm(path.join(cloneDir, "local-edit.txt"));
    const cleanRes = await runPluginUpdate({ pluginDir: cloneDir, background: true, env: cloneEnv });
    assert.equal(cleanRes.status, "updated");
    assert.equal(cleanRes.installKind, "git-clone");
    assert.equal(await readInstalledVersion(cloneDir), "0.3.0");

    // 3. Active lock prevents concurrent duplicate updates
    const lockDir = path.join(rootTmp, "lock-cache");
    await fs.mkdir(lockDir, { recursive: true });
    await fs.writeFile(
      path.join(lockDir, "update.lock"),
      JSON.stringify({ pid: process.pid, createdAt: new Date().toISOString() }),
      "utf8",
    );
    const lockedRes = await runPluginUpdate({
      pluginDir: cloneDir,
      env: { ...cloneEnv, AGY_FAST_CACHE_DIR: lockDir },
    });
    assert.equal(lockedRes.status, "skipped-locked");

    // 4. Publish broken v0.4.0 (syntax error in dist/mcp-server.mjs) -> pre-swap smoke test rejects it and preserves v0.3.0
    await copyRuntimeFixture(workRepoDir, "0.4.0", "broken-0.4.0");
    await fs.writeFile(
      path.join(workRepoDir, "dist", "mcp-server.mjs"),
      "throw new Error('broken release');\n",
      "utf8",
    );
    git(workRepoDir, ["add", "."]);
    git(workRepoDir, ["commit", "-m", "broken v0.4.0"]);
    git(workRepoDir, ["tag", "-a", "v0.4.0", "-m", "v0.4.0"]);
    git(workRepoDir, ["push", "origin", "main", "--tags"]);

    const safeCopiedDir = path.join(rootTmp, "safe-copied");
    await copyRuntimeFixture(safeCopiedDir, "0.3.0", "release-0.3.0");
    const brokenRes = await runPluginUpdate({
      pluginDir: safeCopiedDir,
      env: {
        ...envBase,
        AGY_FAST_CACHE_DIR: path.join(rootTmp, "broken-cache"),
      },
    });
    assert.equal(brokenRes.status, "error");
    assert.match(brokenRes.message, /smoke check failed/i);
    assert.equal(await readInstalledVersion(safeCopiedDir), "0.3.0");

    // Remove broken v0.4.0 tag from origin so CLI test sees clean v0.3.0
    git(workRepoDir, ["push", "origin", ":refs/tags/v0.4.0"]);
    git(workRepoDir, ["tag", "-d", "v0.4.0"]);
  });

  it("supports 'scripts/install.mjs config' and 'scripts/install.mjs update --check / update'", async () => {
    const cliHome = path.join(rootTmp, "home-cli");
    const pluginDir = path.join(cliHome, ".gemini", "config", "plugins", "agy-fast");
    const cacheDir = path.join(cliHome, ".gemini", "cache", "agy-fast");
    await copyRuntimeFixture(pluginDir, "0.2.0", "release-0.2.0");

    const env: NodeJS.ProcessEnv = {
      ...process.env,
      HOME: cliHome,
      USERPROFILE: cliHome,
      AGY_FAST_CACHE_DIR: cacheDir,
    };
    delete env.GEMINI_HOME;
    delete env.ANTIGRAVITY_APP_DATA_DIR;

    const cfgOut = execFileSync(
      process.execPath,
      [INSTALL_SCRIPT, "config", "--auto-update", "notify", "--interval", "24", "--repo", originRepoUrl],
      { env, encoding: "utf8" },
    );
    assert.match(cfgOut, /autoUpdate\s+: notify/);
    assert.match(cfgOut, /checkIntervalHours: 24/);

    const checkOut = execFileSync(
      process.execPath,
      [INSTALL_SCRIPT, "update", "--check", "--target", pluginDir],
      { env, encoding: "utf8" },
    );
    assert.match(checkOut, /Update available: v0\.2\.0 -> v0\.3\.0/);
    assert.equal(await readInstalledVersion(pluginDir), "0.2.0");

    // Global update (without --target) also syncs any discovered T3 Code ACP profile
    const t3ProfileRoot = path.join(cliHome, ".t3", "userdata", "providers", "antigravity", "abcd1234");
    await fs.mkdir(path.join(t3ProfileRoot, "config"), { recursive: true });
    const t3PluginDir = path.join(t3ProfileRoot, "config", "plugins", "agy-fast");

    const applyOut = execFileSync(
      process.execPath,
      [INSTALL_SCRIPT, "update"],
      { env, encoding: "utf8" },
    );
    assert.match(applyOut, /Updated agy-fast v0\.2\.0 -> v0\.3\.0/);
    assert.match(applyOut, /Synced T3 Code ACP \(abcd1234\)/);
    assert.match(applyOut, /Version\s+: v0\.3\.0/);
    assert.equal(await readInstalledVersion(pluginDir), "0.3.0");
    assert.equal(await readInstalledVersion(t3PluginDir), "0.3.0");
  });

  it("prevents main-channel silent downgrades, keeps plugin.json last on swap failure, fetches git-clone from verified staging, protects dev-source, and reclaims dead-PID locks", async () => {
    // 1. Untagged repo at v0.2.0 on main must NOT silently downgrade v0.3.0 or redundantly overwrite v0.2.0
    const untaggedBare = path.join(rootTmp, "untagged-origin.git");
    const untaggedWork = path.join(rootTmp, "untagged-work");
    await fs.mkdir(untaggedBare, { recursive: true });
    await fs.mkdir(untaggedWork, { recursive: true });
    git(untaggedBare, ["init", "--bare"]);
    const untaggedUrl = pathToFileURL(untaggedBare).href;
    git(untaggedWork, ["init", "-b", "main"]);
    git(untaggedWork, ["config", "user.email", "test@example.com"]);
    git(untaggedWork, ["config", "user.name", "Test"]);
    git(untaggedWork, ["remote", "add", "origin", untaggedUrl]);
    await copyRuntimeFixture(untaggedWork, "0.2.0", "untagged-0.2.0");
    git(untaggedWork, ["add", "."]);
    git(untaggedWork, ["commit", "-m", "main v0.2.0"]);
    git(untaggedWork, ["push", "origin", "main"]);

    const downgradePlugin = path.join(rootTmp, "downgrade-guard", "plugins", "agy-fast");
    await copyRuntimeFixture(downgradePlugin, "0.3.0", "installed-0.3.0");
    const dgRes = await runPluginUpdate({
      pluginDir: downgradePlugin,
      channel: "main",
      repoUrl: untaggedUrl,
      env: { ...process.env, AGY_FAST_CACHE_DIR: path.join(rootTmp, "dg-cache") },
    });
    assert.equal(dgRes.status, "up-to-date");
    assert.equal(await readInstalledVersion(downgradePlugin), "0.3.0");
    assert.match(await fs.readFile(path.join(downgradePlugin, "rules", "AGENTS.md"), "utf8"), /marker:installed-0\.3\.0/);

    const sameVerPlugin = path.join(rootTmp, "samever-guard", "plugins", "agy-fast");
    await copyRuntimeFixture(sameVerPlugin, "0.2.0", "installed-0.2.0");
    const svRes = await runPluginUpdate({
      pluginDir: sameVerPlugin,
      channel: "main",
      repoUrl: untaggedUrl,
      env: { ...process.env, AGY_FAST_CACHE_DIR: path.join(rootTmp, "sv-cache") },
    });
    assert.equal(svRes.status, "up-to-date");
    assert.match(await fs.readFile(path.join(sameVerPlugin, "rules", "AGENTS.md"), "utf8"), /marker:installed-0\.2\.0/);

    // 2. syncRuntimeFilesAtomically writes plugin.json LAST so a failure on dist/mcp-server.mjs does not advance version or leak tmp files
    const partialPlugin = path.join(rootTmp, "partial-swap");
    await copyRuntimeFixture(partialPlugin, "0.2.0", "partial-0.2.0");
    const mcpDst = path.join(partialPlugin, "dist", "mcp-server.mjs");
    const origCopyFile = fs.copyFile;
    const origRename = fs.rename;
    fs.rename = (async (...args: Parameters<typeof origRename>) => {
      if (String(args[1]) === mcpDst) {
        const err = new Error("EBUSY") as NodeJS.ErrnoException;
        err.code = "EBUSY";
        throw err;
      }
      return origRename(...args);
    }) as typeof fs.rename;
    fs.copyFile = (async (...args: Parameters<typeof origCopyFile>) => {
      if (String(args[1]) === mcpDst) {
        const err = new Error("EBUSY") as NodeJS.ErrnoException;
        err.code = "EBUSY";
        throw err;
      }
      return origCopyFile(...args);
    }) as typeof fs.copyFile;
    try {
      const failRes = await runPluginUpdate({
        pluginDir: partialPlugin,
        repoUrl: originRepoUrl,
        env: { ...process.env, AGY_FAST_CACHE_DIR: path.join(rootTmp, "partial-cache") },
      });
      assert.equal(failRes.status, "error");
    } finally {
      fs.copyFile = origCopyFile;
      fs.rename = origRename;
    }
    assert.equal(await readInstalledVersion(partialPlugin), "0.2.0");
    assert.equal((await fs.readdir(path.join(partialPlugin, "dist"))).some((n) => n.includes(".agy-tmp.")), false);

    // 3. git-clone honors --repo override (fetching from verified stagingDir even if origin is broken)
    const overrideCloneDir = path.join(rootTmp, "override-home", ".gemini", "config", "plugins", "agy-fast");
    await fs.mkdir(path.dirname(overrideCloneDir), { recursive: true });
    git(path.dirname(overrideCloneDir), ["clone", "--branch", "v0.2.0", originRepoUrl, overrideCloneDir]);
    git(overrideCloneDir, ["remote", "set-url", "origin", "file:///nonexistent-agy-fast-origin.git"]);
    const overrideRes = await runPluginUpdate({
      pluginDir: overrideCloneDir,
      repoUrl: originRepoUrl,
      env: { ...process.env, AGY_FAST_CACHE_DIR: path.join(rootTmp, "override-cache") },
    });
    assert.equal(overrideRes.status, "updated");
    assert.equal(await readInstalledVersion(overrideCloneDir), "0.3.0");

    // 4. dev-source outside plugins/agy-fast stays notify-only even with force: true
    const devCheckout = path.join(rootTmp, "dev-checkout");
    git(rootTmp, ["clone", "--branch", "v0.2.0", originRepoUrl, devCheckout]);
    const devRes = await runPluginUpdate({
      pluginDir: devCheckout,
      force: true,
      repoUrl: originRepoUrl,
      env: { ...process.env, AGY_FAST_CACHE_DIR: path.join(rootTmp, "dev-cache") },
    });
    assert.equal(devRes.status, "available");
    assert.equal(devRes.installKind, "dev-source");
    assert.equal(await readInstalledVersion(devCheckout), "0.2.0");

    // 5. Stale lock held by a dead PID (< 10 min old) is reclaimed immediately
    const deadLockCache = path.join(rootTmp, "dead-lock-cache");
    await fs.mkdir(deadLockCache, { recursive: true });
    const deadChild = spawn(process.execPath, ["-e", "process.exit(0)"], { stdio: "ignore", windowsHide: true });
    const deadPid = deadChild.pid!;
    await new Promise<void>((resolve) => deadChild.on("close", () => resolve()));
    await fs.writeFile(
      path.join(deadLockCache, "update.lock"),
      JSON.stringify({ pid: deadPid, createdAt: new Date().toISOString() }),
      "utf8",
    );
    const reclaimedRes = await runPluginUpdate({
      pluginDir: overrideCloneDir,
      repoUrl: originRepoUrl,
      env: { ...process.env, AGY_FAST_CACHE_DIR: deadLockCache },
    });
    assert.equal(reclaimedRes.status, "up-to-date");

    // 6. User-authored rules/AGENTS.local.md survives BOTH copied auto-updates AND git-clone updates (no git-dirty!)
    const localCopiedDir = path.join(rootTmp, "local-copied-plugin");
    await copyRuntimeFixture(localCopiedDir, "0.2.0", "release-0.2.0");
    await fs.writeFile(
      path.join(localCopiedDir, "rules", "AGENTS.local.md"),
      "---\ntrigger: always_on\n---\n# Personal local rule\n",
      "utf8",
    );
    const copiedLocalRes = await runPluginUpdate({
      pluginDir: localCopiedDir,
      repoUrl: originRepoUrl,
      env: { ...process.env, AGY_FAST_CACHE_DIR: path.join(rootTmp, "local-copied-cache") },
    });
    assert.equal(copiedLocalRes.status, "updated");
    assert.equal(
      await fs.readFile(path.join(localCopiedDir, "rules", "AGENTS.local.md"), "utf8"),
      "---\ntrigger: always_on\n---\n# Personal local rule\n",
    );

    const localGitDir = path.join(rootTmp, "local-git-home", ".gemini", "config", "plugins", "agy-fast");
    await fs.mkdir(path.dirname(localGitDir), { recursive: true });
    git(path.dirname(localGitDir), ["clone", "--branch", "v0.2.0", originRepoUrl, localGitDir]);
    await fs.writeFile(
      path.join(localGitDir, "rules", "AGENTS.local.md"),
      "---\ntrigger: always_on\n---\n# Git clone local rule\n",
      "utf8",
    );
    const gitLocalRes = await runPluginUpdate({
      pluginDir: localGitDir,
      repoUrl: originRepoUrl,
      env: { ...process.env, AGY_FAST_CACHE_DIR: path.join(rootTmp, "local-git-cache") },
    });
    assert.equal(gitLocalRes.status, "updated");
    assert.equal(gitLocalRes.installKind, "git-clone");
    assert.equal(
      await fs.readFile(path.join(localGitDir, "rules", "AGENTS.local.md"), "utf8"),
      "---\ntrigger: always_on\n---\n# Git clone local rule\n",
    );

    // 7. Persisted toolLoading: "lazy" in config.json is preserved across copied auto-updates
    const lazyUpdateDir = path.join(rootTmp, "lazy-copied-plugin");
    const lazyCacheDir = path.join(rootTmp, "lazy-copied-cache");
    await copyRuntimeFixture(lazyUpdateDir, "0.2.0", "release-0.2.0");
    await fs.mkdir(lazyCacheDir, { recursive: true });
    await fs.writeFile(
      path.join(lazyCacheDir, "config.json"),
      JSON.stringify({ toolLoading: "lazy" }),
      "utf8",
    );
    const lazyUpdRes = await runPluginUpdate({
      pluginDir: lazyUpdateDir,
      repoUrl: originRepoUrl,
      env: { ...process.env, AGY_FAST_CACHE_DIR: lazyCacheDir },
    });
    assert.equal(lazyUpdRes.status, "updated");
    const updatedMcpCfg = JSON.parse(
      await fs.readFile(path.join(lazyUpdateDir, "mcp_config.json"), "utf8"),
    );
    assert.equal(updatedMcpCfg.mcpServers.fast.tools, undefined);

    // 8. Persisted toolProfile: "readonly" in config.json is preserved across copied auto-updates
    const profileUpdateDir = path.join(rootTmp, "profile-copied-plugin");
    const profileCacheDir = path.join(rootTmp, "profile-copied-cache");
    await copyRuntimeFixture(profileUpdateDir, "0.2.0", "release-0.2.0");
    await fs.mkdir(profileCacheDir, { recursive: true });
    await fs.writeFile(
      path.join(profileCacheDir, "config.json"),
      JSON.stringify({ toolProfile: "readonly" }),
      "utf8",
    );
    const profileSettings = await resolveUpdaterSettings({
      ...process.env,
      AGY_FAST_CACHE_DIR: profileCacheDir,
    });
    assert.equal(profileSettings.toolProfile, "readonly");
    const envOverrideSettings = await resolveUpdaterSettings({
      ...process.env,
      AGY_FAST_CACHE_DIR: profileCacheDir,
      AGY_FAST_PROFILE: "minimal",
    });
    assert.equal(envOverrideSettings.toolProfile, "minimal");

    const profileUpdRes = await runPluginUpdate({
      pluginDir: profileUpdateDir,
      repoUrl: originRepoUrl,
      env: { ...process.env, AGY_FAST_CACHE_DIR: profileCacheDir },
    });
    assert.equal(profileUpdRes.status, "updated");
    const updatedProfileMcpCfg = JSON.parse(
      await fs.readFile(path.join(profileUpdateDir, "mcp_config.json"), "utf8"),
    );
    assert.deepEqual(updatedProfileMcpCfg.mcpServers.fast.args.slice(-2), [
      "--tools",
      "batch_search,quick_outline,read_slices",
    ]);
    assert.deepEqual(Object.keys(updatedProfileMcpCfg.mcpServers.fast.tools).sort(), [
      "batch_search",
      "quick_outline",
      "read_slices",
    ]);
  });

  it("blocks git option injection in repoUrl, avoids release->main error fallback, and handles verifyStagedPlugin EPIPE/stderr", async () => {
    // 1. Option-like or control-char repoUrl values are rejected before spawning git
    for (const bad of ["--upload-pack=evil", "-c", "https://example.com\n--upload-pack=x", ""]) {
      assert.throws(() => validateRepoUrl(bad), /Invalid update repository URL/);
      await assert.rejects(
        () => fetchLatestRemoteVersion({ repoUrl: bad, channel: "release", timeoutMs: 2000 }),
        /Invalid update repository URL/,
      );
    }

    // 2. Transient/unreachable release remote throws immediately instead of falling through to main
    await assert.rejects(
      () =>
        fetchLatestRemoteVersion({
          repoUrl: pathToFileURL(path.join(rootTmp, "definitely-missing-repo.git")).href,
          channel: "release",
          timeoutMs: 3000,
        }),
    );

    // 3. verifyStagedPlugin survives immediate crash (EPIPE) and >128 KiB stderr without crashing or deadlocking
    const crashStage = path.join(rootTmp, "crash-stage");
    await copyRuntimeFixture(crashStage, "0.9.0", "crash");
    await fs.writeFile(path.join(crashStage, "dist", "mcp-server.mjs"), "process.exit(1);\n", "utf8");
    const crashCheck = await verifyStagedPlugin(crashStage);
    assert.equal(crashCheck.ok, false);

    const loudStage = path.join(rootTmp, "loud-stderr-stage");
    await copyRuntimeFixture(loudStage, "0.9.1", "loud");
    await fs.writeFile(
      path.join(loudStage, "dist", "mcp-server.mjs"),
      `process.stderr.write("E".repeat(160 * 1024));
import readline from "node:readline";
const rl = readline.createInterface({ input: process.stdin });
rl.on("line", (line) => {
  const msg = JSON.parse(line);
  if (msg.method === "initialize") process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: {} }) + "\\n");
  if (msg.method === "tools/list") process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { tools: [{ name: "a" }, { name: "b" }, { name: "c" }, { name: "d" }] } }) + "\\n");
});\n`,
      "utf8",
    );
    const loudCheck = await verifyStagedPlugin(loudStage);
    assert.equal(loudCheck.ok, true);

    // 4. verifyStagedPlugin succeeds even when ambient AGY_FAST_TOOLS is set in parent env
    const ambientStage = path.join(rootTmp, "ambient-tools-stage");
    await copyRuntimeFixture(ambientStage, "0.9.2", "ambient");
    const prevTools = process.env.AGY_FAST_TOOLS;
    process.env.AGY_FAST_TOOLS = "batch_search,quick_outline,run_checks";
    try {
      const ambientCheck = await verifyStagedPlugin(ambientStage);
      assert.equal(ambientCheck.ok, true, ambientCheck.reason);
    } finally {
      if (prevTools === undefined) delete process.env.AGY_FAST_TOOLS;
      else process.env.AGY_FAST_TOOLS = prevTools;
    }

    // 5. verifyStagedPlugin strips mixed/lowercase agy_fast_tools variants too (Windows env case-insensitivity)
    const savedToolsEntries = Object.entries(process.env).filter(
      ([k]) => k.toUpperCase() === "AGY_FAST_TOOLS",
    );
    for (const [k] of savedToolsEntries) delete process.env[k];
    process.env.agy_fast_tools = "batch_search,quick_outline,run_checks";
    try {
      const lowerAmbientCheck = await verifyStagedPlugin(ambientStage);
      assert.equal(lowerAmbientCheck.ok, true, lowerAmbientCheck.reason);
    } finally {
      for (const k of Object.keys(process.env)) {
        if (k.toUpperCase() === "AGY_FAST_TOOLS") delete process.env[k];
      }
      for (const [k, v] of savedToolsEntries) {
        if (v !== undefined) process.env[k] = v;
      }
    }
  });

  it("hardens GitHub API fallbacks (no release->main downgrade on error, sanitized html_url, cross-platform home dir)", async () => {
    // 1. GitHub slug extraction & release URL builder
    assert.equal(extractGithubSlug("https://github.com/INK-Q/agy-fast.git"), "INK-Q/agy-fast");
    assert.equal(extractGithubSlug("git@github.com:INK-Q/agy-fast.git"), "INK-Q/agy-fast");
    assert.equal(extractGithubSlug("https://evil.example/github.com/INK-Q/agy-fast.git"), null);
    assert.equal(extractGithubSlug("file:///tmp/origin.git"), null);
    assert.equal(
      buildGithubReleaseUrl("https://github.com/INK-Q/agy-fast.git", "v0.3.1"),
      "https://github.com/INK-Q/agy-fast/releases/tag/v0.3.1",
    );
    assert.equal(
      buildGithubReleaseUrl("https://github.com/INK-Q/agy-fast.git", "main", "1234567abcdef"),
      "https://github.com/INK-Q/agy-fast/commit/1234567abcdef",
    );
    assert.equal(buildGithubReleaseUrl("file:///tmp/origin.git", "v0.3.1"), undefined);

    // 2. Cross-platform getHomeDir (Windows USERPROFILE, HOMEDRIVE+HOMEPATH, macOS/Linux HOME)
    assert.equal(getHomeDir({ USERPROFILE: "C:\\Users\\Alice", HOME: "/home/ignored" }, "win32"), "C:\\Users\\Alice");
    assert.equal(getHomeDir({ HOMEDRIVE: "D:", HOMEPATH: "\\Users\\Bob" }, "win32"), "D:\\Users\\Bob");
    assert.equal(getHomeDir({ HOME: "/Users/carol", USERPROFILE: "C:\\ignored" }, "darwin"), "/Users/carol");
    assert.equal(getHomeDir({ HOME: "/home/dave", USERPROFILE: "C:\\ignored" }, "linux"), "/home/dave");

    const noGitEnv = makeNoGitEnv();
    const ghRepo = "https://github.com/INK-Q/agy-fast.git";

    // 3. No-git /releases/latest sanitizes untrusted html_url back to github.com
    const calls1: string[] = [];
    const relInfo = await fetchLatestRemoteVersion({
      repoUrl: ghRepo,
      channel: "release",
      env: noGitEnv,
      fetchFn: (async (url: string | URL) => {
        calls1.push(String(url));
        return new Response(
          JSON.stringify({
            tag_name: "v0.3.5",
            html_url: "https://evil.example/phish",
            published_at: "2026-06-01T00:00:00Z",
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }) as typeof fetch,
    });
    assert.equal(calls1.length, 1);
    assert.equal(relInfo.version, "0.3.5");
    assert.equal(relInfo.releaseUrl, "https://github.com/INK-Q/agy-fast/releases/tag/v0.3.5");
    assert.equal(relInfo.publishedAt, "2026-06-01T00:00:00Z");

    // 4. No-git /releases/latest 404 falls back to /tags?per_page=30 and picks highest stable semver
    const calls2: string[] = [];
    const tagsInfo = await fetchLatestRemoteVersion({
      repoUrl: ghRepo,
      channel: "release",
      env: noGitEnv,
      fetchFn: (async (url: string | URL) => {
        const u = String(url);
        calls2.push(u);
        if (u.endsWith("/releases/latest")) return new Response("Not Found", { status: 404 });
        return new Response(
          JSON.stringify([
            { name: "v0.2.0", commit: { sha: "aaa" } },
            { name: "v0.3.2-rc.1", commit: { sha: "bbb" } },
            { name: "v0.3.1", commit: { sha: "ccc" } },
          ]),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }) as typeof fetch,
    });
    assert.deepEqual(calls2, [
      "https://api.github.com/repos/INK-Q/agy-fast/releases/latest",
      "https://api.github.com/repos/INK-Q/agy-fast/tags?per_page=30",
    ]);
    assert.equal(tagsInfo.version, "0.3.1");
    assert.equal(tagsInfo.commitSha, "ccc");

    // 5. No-git confirmed untagged (/releases/latest 404 + /tags 200 []) falls back to /commits/main
    const calls3: string[] = [];
    const mainApiInfo = await fetchLatestRemoteVersion({
      repoUrl: ghRepo,
      channel: "release",
      env: noGitEnv,
      fetchFn: (async (url: string | URL) => {
        const u = String(url);
        calls3.push(u);
        if (u.endsWith("/releases/latest")) return new Response("Not Found", { status: 404 });
        if (u.includes("/tags?")) return new Response("[]", { status: 200 });
        return new Response(
          JSON.stringify({
            sha: "deadbeef1234567890",
            html_url: "https://github.com/INK-Q/agy-fast/commit/deadbeef1234567890",
            commit: { committer: { date: "2026-06-02T00:00:00Z" } },
          }),
          { status: 200 },
        );
      }) as typeof fetch,
    });
    assert.equal(calls3.length, 3);
    assert.equal(mainApiInfo.ref, "main");
    assert.equal(mainApiInfo.version, null);
    assert.equal(mainApiInfo.commitSha, "deadbeef1234567890");
    assert.equal(mainApiInfo.releaseUrl, "https://github.com/INK-Q/agy-fast/commit/deadbeef1234567890");

    // 6. P0-2: Rate limit (403), 5xx, or network error on /releases/latest throws IMMEDIATELY (never calls /tags or /commits/main)
    for (const status of [403, 500]) {
      const errCalls: string[] = [];
      await assert.rejects(
        () =>
          fetchLatestRemoteVersion({
            repoUrl: ghRepo,
            channel: "release",
            env: noGitEnv,
            fetchFn: (async (url: string | URL) => {
              errCalls.push(String(url));
              return new Response("error", { status });
            }) as typeof fetch,
          }),
        new RegExp(`HTTP ${status}`),
      );
      assert.equal(errCalls.length, 1);
    }

    const netErrCalls: string[] = [];
    await assert.rejects(
      () =>
        fetchLatestRemoteVersion({
          repoUrl: ghRepo,
          channel: "release",
          env: noGitEnv,
          fetchFn: (async (url: string | URL) => {
            netErrCalls.push(String(url));
            throw new Error("socket hang up");
          }) as typeof fetch,
        }),
      /socket hang up/,
    );
    assert.equal(netErrCalls.length, 1);

    // 7. P0-2: /releases/latest 404 + /tags 403 throws IMMEDIATELY (never calls /commits/main)
    const tagsErrCalls: string[] = [];
    await assert.rejects(
      () =>
        fetchLatestRemoteVersion({
          repoUrl: ghRepo,
          channel: "release",
          env: noGitEnv,
          fetchFn: (async (url: string | URL) => {
            const u = String(url);
            tagsErrCalls.push(u);
            if (u.endsWith("/releases/latest")) return new Response("Not Found", { status: 404 });
            return new Response("rate limited", { status: 403 });
          }) as typeof fetch,
        }),
      /HTTP 403/,
    );
    assert.equal(tagsErrCalls.length, 2);

    // 8. P0-2: Clean exit-0 git ls-remote on an untagged repo skips GitHub API completely
    const untaggedBare = path.join(rootTmp, "p0-untagged.git");
    const untaggedWork = path.join(rootTmp, "p0-untagged-work");
    await fs.mkdir(untaggedBare, { recursive: true });
    git(untaggedBare, ["init", "--bare"]);
    await fs.mkdir(untaggedWork, { recursive: true });
    git(untaggedWork, ["init", "-b", "main"]);
    git(untaggedWork, ["config", "user.email", "test@example.com"]);
    git(untaggedWork, ["config", "user.name", "Test"]);
    await copyRuntimeFixture(untaggedWork, "0.2.0", "untagged");
    git(untaggedWork, ["add", "."]);
    git(untaggedWork, ["commit", "-m", "init"]);
    git(untaggedWork, ["remote", "add", "origin", pathToFileURL(untaggedBare).href]);
    git(untaggedWork, ["push", "origin", "main"]);

    let fetchCount = 0;
    const gitUntaggedInfo = await fetchLatestRemoteVersion({
      repoUrl: pathToFileURL(untaggedBare).href,
      channel: "release",
      fetchFn: (async () => {
        fetchCount++;
        throw new Error("should not call fetch");
      }) as typeof fetch,
    });
    assert.equal(fetchCount, 0);
    assert.equal(gitUntaggedInfo.source, "git-main");
    assert.equal(gitUntaggedInfo.version, null);
  });

  it("supports skip/clear version, compact tailored notices, main-channel notify, and clears stale available* on post-clone up-to-date", async () => {
    const fakeHome = path.join(rootTmp, "home-skip-notices");
    const pluginDir = path.join(fakeHome, ".gemini", "config", "plugins", "agy-fast");
    const cacheDir = path.join(fakeHome, ".gemini", "cache", "agy-fast");
    await copyRuntimeFixture(pluginDir, "0.2.0", "release-0.2.0");

    const envBase: NodeJS.ProcessEnv = {
      ...process.env,
      HOME: fakeHome,
      USERPROFILE: fakeHome,
      AGY_FAST_CACHE_DIR: cacheDir,
      AGY_FAST_REPO: originRepoUrl,
    };

    // 1. Skip v0.3.0 -> suppresses notice AND prevents background auto-mode overwrite
    const skipped = await skipUpdateVersion("v0.3.0", envBase);
    assert.equal(skipped.version, "0.3.0");
    await assert.rejects(() => skipUpdateVersion("bad-ver", envBase), /Invalid version/);

    const bgSkipped = await runPluginUpdate({
      pluginDir,
      background: true,
      env: { ...envBase, AGY_FAST_AUTO_UPDATE: "auto" },
    });
    assert.equal(bgSkipped.status, "available");
    assert.equal(await readInstalledVersion(pluginDir), "0.2.0");
    assert.equal(await consumeSnapshotUpdateNotice(pluginDir, "0.2.0", envBase), null);

    // 2. Clear skip -> compact notice appears once (<= 280 bytes) with prompt & skip flags
    await clearSkippedVersion(envBase);
    await writeUpdateState(
      {
        availableVersion: "0.3.0",
        availableReason: "notify mode",
        availableInstallKind: "copied",
        availableReleaseUrl: "https://github.com/INK-Q/agy-fast/releases/tag/v0.3.0",
      },
      envBase,
    );
    const copiedNotice = await consumeSnapshotUpdateNotice(pluginDir, "0.2.0", envBase);
    assert.ok(copiedNotice);
    assert.match(copiedNotice, /Update available: v0\.2\.0 -> v0\.3\.0/);
    assert.match(copiedNotice, /update --prompt/);
    assert.match(copiedNotice, /--skip-version 0\.3\.0/);
    const expectedInstallerPath = path.join(pluginDir, "scripts", "install.mjs");
    const fixedOverheadBytes =
      Buffer.byteLength(copiedNotice, "utf8") -
      Buffer.byteLength(expectedInstallerPath, "utf8");
    assert.ok(
      fixedOverheadBytes <= 185,
      `Expected compact notice fixed overhead <= 185B, got ${fixedOverheadBytes}B: ${copiedNotice}`,
    );

    // 3. Symlink/dev-source notice gives tailored pull & build wording
    await writeUpdateState(
      {
        availableVersion: "0.3.1",
        availableReason: "linked dev install",
        availableInstallKind: "symlink",
        notifiedAvailableVersion: undefined,
      },
      envBase,
    );
    const linkNotice = await consumeSnapshotUpdateNotice(pluginDir, "0.2.0", envBase);
    assert.match(linkNotice ?? "", /Pull & build in repo/);
    assert.doesNotMatch(linkNotice ?? "", /update --prompt/);

    // 4. Main-channel commit notice fires once per commit
    await writeUpdateState(
      {
        availableVersion: undefined,
        availableRef: "main",
        availableCommit: "abcdef1234567890",
        availableInstallKind: "copied",
        availableReason: "notify mode",
        notifiedAvailableCommit: undefined,
      },
      envBase,
    );
    const mainNotice = await consumeSnapshotUpdateNotice(pluginDir, "0.2.0", envBase);
    assert.match(mainNotice ?? "", /Update available on main \(abcdef1\)/);
    assert.equal(await consumeSnapshotUpdateNotice(pluginDir, "0.2.0", envBase), null);

    // 5. P1-2: Post-clone main-channel up-to-date clears ALL stale available* fields
    const untaggedBare = path.join(rootTmp, "p1-2-untagged.git");
    const untaggedWork = path.join(rootTmp, "p1-2-untagged-work");
    await fs.mkdir(untaggedBare, { recursive: true });
    git(untaggedBare, ["init", "--bare"]);
    await fs.mkdir(untaggedWork, { recursive: true });
    git(untaggedWork, ["init", "-b", "main"]);
    git(untaggedWork, ["config", "user.email", "test@example.com"]);
    git(untaggedWork, ["config", "user.name", "Test"]);
    await copyRuntimeFixture(untaggedWork, "0.2.0", "untagged-0.2.0");
    git(untaggedWork, ["add", "."]);
    git(untaggedWork, ["commit", "-m", "v0.2.0"]);
    git(untaggedWork, ["remote", "add", "origin", pathToFileURL(untaggedBare).href]);
    git(untaggedWork, ["push", "origin", "main"]);

    const v3Plugin = path.join(rootTmp, "p1-2-v3-plugin");
    const v3Cache = path.join(rootTmp, "p1-2-v3-cache");
    await copyRuntimeFixture(v3Plugin, "0.3.0", "local-0.3.0");
    const v3Env: NodeJS.ProcessEnv = { ...envBase, AGY_FAST_CACHE_DIR: v3Cache };
    await writeUpdateState(
      {
        availableVersion: "0.4.0",
        availableRef: "main",
        availableCommit: "oldsha1234567",
        availableReleaseUrl: "https://github.com/INK-Q/agy-fast/commit/oldsha1234567",
        availableInstallKind: "copied",
        availableReason: "notify mode",
      },
      v3Env,
    );

    const postCloneUpToDate = await runPluginUpdate({
      pluginDir: v3Plugin,
      channel: "main",
      repoUrl: pathToFileURL(untaggedBare).href,
      env: v3Env,
    });
    assert.equal(postCloneUpToDate.status, "up-to-date");
    const clearedState = await readUpdateState(v3Env);
    assert.equal(clearedState.availableVersion, undefined);
    assert.equal(clearedState.availableRef, undefined);
    assert.equal(clearedState.availableCommit, undefined);
    assert.equal(clearedState.availableReleaseUrl, undefined);
    assert.equal(clearedState.availableInstallKind, undefined);
    assert.equal(clearedState.availableReason, undefined);
  });

  it("hardens updater CLI flags/JSON errors, prefers repoUpdater for --skip-version, syncs ACP/tool-loading on up-to-date --prompt, and renders doctor state accurately", async () => {
    const cliHome = path.join(rootTmp, "home-prompt-cli");
    const pluginDir = path.join(cliHome, ".gemini", "config", "plugins", "agy-fast");
    const cacheDir = path.join(cliHome, ".gemini", "cache", "agy-fast");
    await copyRuntimeFixture(pluginDir, "0.2.0", "release-0.2.0");

    const env: NodeJS.ProcessEnv = {
      ...process.env,
      HOME: cliHome,
      USERPROFILE: cliHome,
      AGY_FAST_CACHE_DIR: cacheDir,
      AGY_FAST_REPO: originRepoUrl,
    };
    delete env.GEMINI_HOME;
    delete env.ANTIGRAVITY_APP_DATA_DIR;
    delete env.AGY_FAST_TOOL_LOADING;
    delete env.AGY_FAST_PROFILE;

    // 1. P0-1 & P1-3: dist/updater.mjs rejects unknown flags, missing/flag-like values, and invalid semver with JSON error
    for (const badArgs of [
      ["--unknown-flag", "--json"],
      ["--skip-version", "--json"],
      ["--skip-version", "not-semver", "--json"],
    ]) {
      let exitCode = 0;
      let stdout = "";
      try {
        stdout = execFileSync(process.execPath, [UPDATER_DIST, ...badArgs], {
          env,
          encoding: "utf8",
          stdio: ["ignore", "pipe", "pipe"],
        });
      } catch (err: unknown) {
        const e = err as { status?: number; stdout?: string };
        exitCode = e.status ?? 1;
        stdout = e.stdout ?? "";
      }
      assert.notEqual(exitCode, 0, `Expected non-zero exit for ${badArgs.join(" ")}`);
      const parsed = JSON.parse(stdout.trim()) as { status?: string; error?: string };
      assert.equal(parsed.status, "error");
      assert.ok(parsed.error && parsed.error.length > 0);
    }

    // 2. P0-1: install.mjs update --skip-version prefers repoUpdater even when installed dist/updater.mjs is an old stub that would wrongly upgrade
    const legacyDir = path.join(rootTmp, "legacy-v030-install");
    const legacyCache = path.join(rootTmp, "legacy-v030-cache");
    await copyRuntimeFixture(legacyDir, "0.2.0", "legacy-0.2.0");
    await fs.writeFile(
      path.join(legacyDir, "dist", "updater.mjs"),
      `process.stdout.write(JSON.stringify({ status: "updated", currentVersion: "0.2.0", latestVersion: "9.9.9", message: "LEGACY UPGRADED!" }) + "\\n");\n`,
      "utf8",
    );
    const legacySkipOut = execFileSync(
      process.execPath,
      [INSTALL_SCRIPT, "update", "--skip-version", "0.3.0", "--target", legacyDir],
      { env: { ...env, AGY_FAST_CACHE_DIR: legacyCache }, encoding: "utf8" },
    );
    assert.match(legacySkipOut, /Skipped agy-fast v0\.3\.0/);
    assert.equal(await readInstalledVersion(legacyDir), "0.2.0");
    assert.equal((await readUpdateState({ ...env, AGY_FAST_CACHE_DIR: legacyCache })).skippedVersion, "0.3.0");

    // 3. Interactive update --prompt: decline (n), skip (s), clear skip, then accept (y)
    const declineOut = execFileSync(
      process.execPath,
      [INSTALL_SCRIPT, "update", "--prompt", "--target", pluginDir],
      { env, input: "n\n", encoding: "utf8" },
    );
    assert.match(declineOut, /Update declined/);
    assert.equal(await readInstalledVersion(pluginDir), "0.2.0");

    const skipPromptOut = execFileSync(
      process.execPath,
      [INSTALL_SCRIPT, "update", "--prompt", "--target", pluginDir],
      { env, input: "s\n", encoding: "utf8" },
    );
    assert.match(skipPromptOut, /Skipped agy-fast v0\.3\.0/);
    assert.equal((await readUpdateState(env)).skippedVersion, "0.3.0");
    assert.equal(await readInstalledVersion(pluginDir), "0.2.0");

    const clearOut = execFileSync(
      process.execPath,
      [INSTALL_SCRIPT, "update", "--skip-version", "none", "--target", pluginDir],
      { env, encoding: "utf8" },
    );
    assert.match(clearOut, /Cleared skipped/);
    assert.equal((await readUpdateState(env)).skippedVersion, undefined);

    const acceptOut = execFileSync(
      process.execPath,
      [INSTALL_SCRIPT, "update", "--prompt", "--target", pluginDir],
      { env, input: "y\n", encoding: "utf8" },
    );
    assert.match(acceptOut, /Updated agy-fast v0\.2\.0 -> v0\.3\.0/);
    assert.equal(await readInstalledVersion(pluginDir), "0.3.0");

    // 4. P1-1: update --prompt when already up-to-date STILL applies --tool-loading AND syncs T3 Code ACP isolated profile
    const t3ProfileRoot = path.join(cliHome, ".t3", "userdata", "providers", "antigravity", "sync1234");
    await fs.mkdir(path.join(t3ProfileRoot, "config"), { recursive: true });
    const t3PluginDir = path.join(t3ProfileRoot, "config", "plugins", "agy-fast");

    const upToDatePromptOut = execFileSync(
      process.execPath,
      [INSTALL_SCRIPT, "update", "--prompt", "--tool-loading", "lazy"],
      { env, encoding: "utf8" },
    );
    assert.match(upToDatePromptOut, /already up to date/);
    assert.match(upToDatePromptOut, /Synced T3 Code ACP \(sync1234\)/);
    const mcpCfgAfter = JSON.parse(
      await fs.readFile(path.join(pluginDir, "mcp_config.json"), "utf8"),
    );
    assert.equal(mcpCfgAfter.mcpServers.fast.tools, undefined);
    assert.equal(await readInstalledVersion(t3PluginDir), "0.3.0");

    if (process.platform === "win32") {
      assert.equal((await fs.lstat(t3PluginDir)).isSymbolicLink(), false);
      const t3McpCfgAfter = JSON.parse(
        await fs.readFile(path.join(t3PluginDir, "mcp_config.json"), "utf8"),
      );
      assert.equal(t3McpCfgAfter.mcpServers.fast.tools, undefined);

      // Up-to-date `update` on Windows migrates a legacy NTFS junction to a real copied directory
      // and seeds primary rules/*.local.md, then skips redundant re-copy once already synced.
      const primaryRule = "---\ntrigger: always_on\n---\n# Updater Local Rule\n";
      await fs.writeFile(path.join(pluginDir, "rules", "AGENTS.local.md"), primaryRule, "utf8");
      await fs.rm(t3PluginDir, { recursive: true, force: true });
      await fs.symlink(pluginDir, t3PluginDir, "junction");
      assert.equal((await fs.lstat(t3PluginDir)).isSymbolicLink(), true);

      const migrateOut = execFileSync(
        process.execPath,
        [INSTALL_SCRIPT, "update"],
        { env, encoding: "utf8" },
      );
      assert.match(migrateOut, /already up to date/);
      assert.match(migrateOut, /Synced T3 Code ACP \(sync1234\) \(copied\)/);
      assert.equal((await fs.lstat(t3PluginDir)).isSymbolicLink(), false);
      assert.equal(await readInstalledVersion(t3PluginDir), "0.3.0");
      assert.equal(
        await fs.readFile(path.join(t3PluginDir, "rules", "AGENTS.local.md"), "utf8"),
        primaryRule,
      );

      const noopOut = execFileSync(
        process.execPath,
        [INSTALL_SCRIPT, "update"],
        { env, encoding: "utf8" },
      );
      assert.match(noopOut, /already up to date/);
      assert.doesNotMatch(noopOut, /Synced T3 Code ACP/);

      // Up-to-date `update --profile minimal` on Windows must NOT be skipped by alreadySyncedCopy
      // and must propagate the minimal tool profile to isolated copies.
      const profileUpdateOut = execFileSync(
        process.execPath,
        [INSTALL_SCRIPT, "update", "--profile", "minimal"],
        { env, encoding: "utf8" },
      );
      assert.match(profileUpdateOut, /already up to date/);
      assert.match(profileUpdateOut, /Synced T3 Code ACP \(sync1234\) \(copied\)/);
      const primaryMinimalMcp = JSON.parse(
        await fs.readFile(path.join(pluginDir, "mcp_config.json"), "utf8"),
      );
      const t3MinimalMcp = JSON.parse(
        await fs.readFile(path.join(t3PluginDir, "mcp_config.json"), "utf8"),
      );
      assert.deepEqual(primaryMinimalMcp.mcpServers.fast.args.slice(-2), [
        "--tools",
        "batch_search,apply_edits,run_checks",
      ]);
      assert.deepEqual(t3MinimalMcp.mcpServers.fast.args.slice(-2), [
        "--tools",
        "batch_search,apply_edits,run_checks",
      ]);
      assert.equal(t3MinimalMcp.mcpServers.fast.tools, undefined);

      const profileNoopOut = execFileSync(
        process.execPath,
        [INSTALL_SCRIPT, "update"],
        { env, encoding: "utf8" },
      );
      assert.match(profileNoopOut, /already up to date/);
      assert.doesNotMatch(profileNoopOut, /Synced T3 Code ACP/);

      // Drifting isolated mcp_config.json is detected and healed on plain up-to-date `update`
      const driftedMcp = structuredClone(t3MinimalMcp);
      driftedMcp.mcpServers.fast.args = driftedMcp.mcpServers.fast.args.slice(0, -2);
      driftedMcp.mcpServers.fast.tools = { batch_search: { eager: true } };
      await fs.writeFile(
        path.join(t3PluginDir, "mcp_config.json"),
        `${JSON.stringify(driftedMcp, null, 2)}\n`,
        "utf8",
      );
      const healOut = execFileSync(
        process.execPath,
        [INSTALL_SCRIPT, "update"],
        { env, encoding: "utf8" },
      );
      assert.match(healOut, /already up to date/);
      assert.match(healOut, /Synced T3 Code ACP \(sync1234\) \(copied\)/);
      assert.equal(
        await fs.readFile(path.join(t3PluginDir, "mcp_config.json"), "utf8"),
        await fs.readFile(path.join(pluginDir, "mcp_config.json"), "utf8"),
      );

      // Incomplete primary install must fail before deleting a working isolated copy
      const primaryHooks = path.join(pluginDir, "hooks.json");
      const primaryHooksBak = path.join(pluginDir, "hooks.json.bak");
      await fs.rename(primaryHooks, primaryHooksBak);
      try {
        await fs.writeFile(
          path.join(t3PluginDir, "mcp_config.json"),
          `${JSON.stringify(driftedMcp, null, 2)}\n`,
          "utf8",
        );
        assert.throws(
          () => {
            execFileSync(process.execPath, [INSTALL_SCRIPT, "update"], {
              env,
              encoding: "utf8",
              stdio: "pipe",
            });
          },
          (err: unknown) => {
            const e = err as { stderr?: string; message?: string };
            assert.match(`${e.stderr ?? ""}\n${e.message ?? ""}`, /Missing required file: hooks\.json/);
            return true;
          },
        );
        assert.ok((await fs.stat(path.join(t3PluginDir, "dist", "mcp-server.mjs"))).isFile());
      } finally {
        await fs.rename(primaryHooksBak, primaryHooks);
      }
      execFileSync(process.execPath, [INSTALL_SCRIPT, "update"], { env, encoding: "utf8" });
    }

    // 5. P2: doctor hides stale availableVersion/skippedVersion <= installedVersion, shows active skip + lastCheckAt + lastError, and surfaces main-channel commit
    await writeUpdateState(
      {
        lastCheckAt: "2026-06-03T10:00:00Z",
        availableVersion: "0.3.0",
        skippedVersion: "0.3.0",
        lastError: undefined,
      },
      env,
    );
    const staleDoc = execFileSync(
      process.execPath,
      [INSTALL_SCRIPT, "doctor", "--target", pluginDir],
      { env, encoding: "utf8" },
    );
    assert.doesNotMatch(staleDoc, /update available: v0\.3\.0/);
    assert.doesNotMatch(staleDoc, /skipped: v0\.3\.0/);
    assert.match(staleDoc, /last check: 2026-06-03T10:00:00Z/);

    await writeUpdateState(
      {
        lastCheckAt: "2026-06-03T11:00:00Z",
        availableVersion: "0.4.0",
        skippedVersion: "0.4.0",
        lastError: "temporary timeout",
      },
      env,
    );
    const skippedDoc = execFileSync(
      process.execPath,
      [INSTALL_SCRIPT, "doctor", "--target", pluginDir],
      { env, encoding: "utf8" },
    );
    assert.match(skippedDoc, /skipped: v0\.4\.0/);
    assert.match(skippedDoc, /last check: 2026-06-03T11:00:00Z/);
    assert.match(skippedDoc, /last error: temporary timeout/);
    assert.doesNotMatch(skippedDoc, /update available: v0\.4\.0/);

    await writeUpdateState(
      {
        lastCheckAt: "2026-06-03T12:00:00Z",
        availableVersion: undefined,
        skippedVersion: undefined,
        availableRef: "main",
        availableCommit: "abcdef1234567890",
        availableReleaseUrl: "https://github.com/INK-Q/agy-fast/commit/abcdef1234567890",
        lastError: undefined,
      },
      env,
    );
    const mainDoc = execFileSync(
      process.execPath,
      [INSTALL_SCRIPT, "doctor", "--target", pluginDir],
      { env, encoding: "utf8" },
    );
    assert.match(mainDoc, /update available: main \(abcdef1\)/);
    assert.match(mainDoc, /Release: https:\/\/github\.com\/INK-Q\/agy-fast\/commit\/abcdef1234567890/);
  });

  it("treats copied installs inside plugins/agy-fast with src/ as copied instead of dev-source", async () => {
    const pluginWithSrc = path.join(rootTmp, "profile", "plugins", "agy-fast");
    await copyRuntimeFixture(pluginWithSrc, "0.2.0", "plugin-with-src");
    await fs.mkdir(path.join(pluginWithSrc, "src"), { recursive: true });
    await fs.writeFile(path.join(pluginWithSrc, "src", "dummy.ts"), "export {};\n", "utf8");
    assert.equal(await detectInstallKind(pluginWithSrc), "copied");

    const mixedCaseWithSrc = path.join(rootTmp, "profile-case", "Plugins", "AGY-FAST");
    await copyRuntimeFixture(mixedCaseWithSrc, "0.2.0", "mixed-case-with-src");
    await fs.mkdir(path.join(mixedCaseWithSrc, "src"), { recursive: true });
    await fs.writeFile(path.join(mixedCaseWithSrc, "src", "dummy.ts"), "export {};\n", "utf8");
    assert.equal(await detectInstallKind(mixedCaseWithSrc), "copied");

    const outsideWithSrc = path.join(rootTmp, "workspace", "agy-fast");
    await copyRuntimeFixture(outsideWithSrc, "0.2.0", "outside-with-src");
    await fs.mkdir(path.join(outsideWithSrc, "src"), { recursive: true });
    await fs.writeFile(path.join(outsideWithSrc, "src", "dummy.ts"), "export {};\n", "utf8");
    assert.equal(await detectInstallKind(outsideWithSrc), "dev-source");

    const linkedPluginDir = path.join(rootTmp, "profile-link", "plugins", "agy-fast");
    await fs.mkdir(path.dirname(linkedPluginDir), { recursive: true });
    await fs.symlink(outsideWithSrc, linkedPluginDir, process.platform === "win32" ? "junction" : "dir");
    assert.equal(await detectInstallKind(linkedPluginDir), "symlink");
  });

  it("isolates update-state and locks per pluginDir across primary, GEMINI_HOME, and --target installs without splitting config.json", async () => {
    const fakeHome = path.join(rootTmp, "home-multi-install");
    const primaryPluginDir = path.join(fakeHome, ".gemini", "config", "plugins", "agy-fast");
    const isoGeminiHome = path.join(rootTmp, "isolated-gemini-home");
    const isoPluginDir = path.join(isoGeminiHome, "config", "plugins", "agy-fast");
    const projectPluginDir = path.join(rootTmp, "proj-repo", ".agents", "plugins", "agy-fast");
    const sharedCacheDir = path.join(fakeHome, ".gemini", "cache", "agy-fast");

    await copyRuntimeFixture(primaryPluginDir, "0.2.0", "release-0.2.0");
    await copyRuntimeFixture(isoPluginDir, "0.2.0", "release-0.2.0");
    await copyRuntimeFixture(projectPluginDir, "0.2.0", "release-0.2.0");

    // Deliberately omit AGY_FAST_CACHE_DIR to exercise default multi-install cache isolation
    const envBase: NodeJS.ProcessEnv = {
      ...process.env,
      HOME: fakeHome,
      USERPROFILE: fakeHome,
      GEMINI_HOME: isoGeminiHome,
      AGY_FAST_REPO: originRepoUrl,
      AGY_FAST_AUTO_UPDATE: "auto",
    };
    delete envBase.AGY_FAST_CACHE_DIR;

    // 1. Primary install resolves to root update-state.json; non-default installs resolve to distinct installs/<hash>/ files; config.json stays shared
    const primaryPaths = getUpdaterPaths(envBase, primaryPluginDir);
    const isoPaths = getUpdaterPaths(envBase, isoPluginDir);
    const projPaths = getUpdaterPaths(envBase, projectPluginDir);
    assert.equal(primaryPaths.stateFile, path.join(sharedCacheDir, "update-state.json"));
    assert.equal(primaryPaths.configFile, isoPaths.configFile);
    assert.equal(isoPaths.configFile, projPaths.configFile);
    assert.notEqual(isoPaths.stateFile, primaryPaths.stateFile);
    assert.notEqual(projPaths.stateFile, primaryPaths.stateFile);
    assert.notEqual(isoPaths.stateFile, projPaths.stateFile);
    assert.notEqual(isoPaths.lockFile, primaryPaths.lockFile);

    // 2. Updating isolated GEMINI_HOME install must NOT mark primary as checked/notified or block primary auto-update
    const isoUpd = await runPluginUpdate({ pluginDir: isoPluginDir, background: true, env: envBase });
    assert.equal(isoUpd.status, "updated");
    assert.equal(await readInstalledVersion(isoPluginDir), "0.3.0");
    assert.equal(await readInstalledVersion(primaryPluginDir), "0.2.0");
    const primaryStateBefore = await readUpdateState(envBase, primaryPluginDir);
    assert.deepEqual(primaryStateBefore, {});
    assert.equal(shouldTriggerBackgroundCheck(primaryStateBefore, Date.now(), 24 * 3600 * 1000), true);

    // Active lock on isolated install must NOT block updating primary
    await fs.mkdir(path.dirname(isoPaths.lockFile), { recursive: true });
    await fs.writeFile(
      isoPaths.lockFile,
      JSON.stringify({ pid: process.pid, createdAt: new Date().toISOString() }),
      "utf8",
    );
    const primaryUpd = await runPluginUpdate({ pluginDir: primaryPluginDir, background: true, env: envBase });
    assert.equal(primaryUpd.status, "updated");
    assert.equal(await readInstalledVersion(primaryPluginDir), "0.3.0");
    await fs.rm(isoPaths.lockFile, { force: true });

    // Both isolated AND primary installs independently emit their own one-shot SessionStart auto-updated notice
    const isoHook1 = await runSessionStartHook(
      path.join(isoPluginDir, "dist", "session-start.mjs"),
      REPO_ROOT,
      { ...envBase, AGY_FAST_UPDATE_INTERVAL_HOURS: "24" },
    );
    assert.equal(isoHook1.code, 0);
    assert.match(
      JSON.parse(isoHook1.stdout).injectSteps[0].systemMessage.systemMessage as string,
      /Auto-updated v0\.2\.0 -> v0\.3\.0/,
    );
    const primaryHook1 = await runSessionStartHook(
      path.join(primaryPluginDir, "dist", "session-start.mjs"),
      REPO_ROOT,
      { ...envBase, AGY_FAST_UPDATE_INTERVAL_HOURS: "24" },
    );
    assert.equal(primaryHook1.code, 0);
    assert.match(
      JSON.parse(primaryHook1.stdout).injectSteps[0].systemMessage.systemMessage as string,
      /Auto-updated v0\.2\.0 -> v0\.3\.0/,
    );
    // Neither emits the notice a second time
    const primaryHook2 = await runSessionStartHook(
      path.join(primaryPluginDir, "dist", "session-start.mjs"),
      REPO_ROOT,
      { ...envBase, AGY_FAST_UPDATE_INTERVAL_HOURS: "24" },
    );
    assert.doesNotMatch(
      JSON.parse(primaryHook2.stdout).injectSteps[0].systemMessage.systemMessage as string,
      /Auto-updated v0\.2\.0 -> v0\.3\.0/,
    );

    // 3. Skipping v0.3.0 on project --target install via updater CLI/install.mjs only affects project install, and doctor --target reads its isolated state
    execFileSync(
      process.execPath,
      [INSTALL_SCRIPT, "update", "--skip-version", "0.3.0", "--target", projectPluginDir],
      { env: envBase, encoding: "utf8" },
    );
    assert.equal((await readUpdateState(envBase, projectPluginDir)).skippedVersion, "0.3.0");
    assert.equal((await readUpdateState(envBase, primaryPluginDir)).skippedVersion, undefined);
    const projDoctorOut = execFileSync(
      process.execPath,
      [INSTALL_SCRIPT, "doctor", "--target", projectPluginDir],
      { env: envBase, encoding: "utf8" },
    );
    assert.match(projDoctorOut, /skipped: v0\.3\.0/);
    const primaryDoctorOut = execFileSync(
      process.execPath,
      [INSTALL_SCRIPT, "doctor", "--target", primaryPluginDir],
      { env: envBase, encoding: "utf8" },
    );
    assert.doesNotMatch(primaryDoctorOut, /skipped: v0\.3\.0/);
    const isoDoctorOut = execFileSync(
      process.execPath,
      [INSTALL_SCRIPT, "doctor", "--target", isoPluginDir],
      { env: envBase, encoding: "utf8" },
    );
    assert.doesNotMatch(isoDoctorOut, /skipped: v0\.3\.0/);
    assert.doesNotMatch(isoDoctorOut, /not checked yet/);

    // 4. Symlinked isolated GEMINI_HOME profile pointing to primary shares primary's canonical stateFile
    const linkedGeminiPluginDir = path.join(rootTmp, "linked-gemini-home", "config", "plugins", "agy-fast");
    await fs.mkdir(path.dirname(linkedGeminiPluginDir), { recursive: true });
    await fs.symlink(
      primaryPluginDir,
      linkedGeminiPluginDir,
      process.platform === "win32" ? "junction" : "dir",
    );
    assert.equal(getUpdaterPaths(envBase, linkedGeminiPluginDir).stateFile, primaryPaths.stateFile);

    // 5. Symlinked parent directory with non-existent leaf resolves to the same state key as its canonical path
    const realParent = path.join(rootTmp, "real-parent-for-key");
    const linkParent = path.join(rootTmp, "link-parent-for-key");
    await fs.mkdir(realParent, { recursive: true });
    await fs.symlink(
      realParent,
      linkParent,
      process.platform === "win32" ? "junction" : "dir",
    );
    assert.equal(
      getUpdaterPaths(envBase, path.join(linkParent, "future-plugin")).stateFile,
      getUpdaterPaths(envBase, path.join(realParent, "future-plugin")).stateFile,
    );
  });

  it("defends against release tag hijacking, peels annotated tag commit SHAs, and verifies SHA256SUMS.txt", async () => {
    // 1. pickLatestSemverTag peels annotated ^{} tags to their true commit SHA and keeps tagObjectSha
    const peeled = pickLatestSemverTag(
      [
        "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa refs/tags/v0.2.0",
        "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb refs/tags/v0.2.0^{}",
      ].join("\n"),
    );
    assert.deepEqual(peeled, {
      tag: "v0.2.0",
      version: "0.2.0",
      commitSha: "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb",
      tagObjectSha: "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
    });
    const lightweight = pickLatestSemverTag(
      "cccccccccccccccccccccccccccccccccccccccc refs/tags/v0.2.1\n",
    );
    assert.deepEqual(lightweight, {
      tag: "v0.2.1",
      version: "0.2.1",
      commitSha: "cccccccccccccccccccccccccccccccccccccccc",
    });

    // 2. buildGithubCompareUrl formats compare diff links cleanly
    assert.equal(
      buildGithubCompareUrl("https://github.com/INK-Q/agy-fast.git", "0.3.2", "v0.3.3"),
      "https://github.com/INK-Q/agy-fast/compare/v0.3.2...v0.3.3",
    );
    assert.equal(
      buildGithubCompareUrl("https://github.com/INK-Q/agy-fast.git", "0.3.3", "v0.3.3"),
      undefined,
    );

    // 3. detectTagHijack unit checks (including pre-v0.3.4 unpeeled annotated tag migration)
    const shaA = "1111111111111111111111111111111111111111";
    const shaB = "2222222222222222222222222222222222222222";
    const tagObjA = "3333333333333333333333333333333333333333";
    const tagObjB = "4444444444444444444444444444444444444444";
    assert.equal(detectTagHijack({ knownTagCommits: { "v0.5.0": shaA } }, "v0.5.0", shaA), null);
    assert.match(
      detectTagHijack({ knownTagCommits: { "v0.5.0": shaA } }, "v0.5.0", shaB, tagObjA) ?? "",
      /possible tag hijack or force re-tag/i,
    );
    // Legacy v0.3.3 state (no knownTagCommits) containing unpeeled tag object SHA passes for the same tag
    assert.equal(
      detectTagHijack(
        { latestRef: "v0.5.0", lastAppliedVersion: "0.5.0", lastAppliedCommit: tagObjA },
        "v0.5.0",
        shaA,
        tagObjA,
      ),
      null,
    );
    assert.equal(
      detectTagHijack(
        { availableRef: "v0.5.0", availableCommit: tagObjA },
        "v0.5.0",
        shaA,
        tagObjA,
      ),
      null,
    );
    // Legacy v0.3.3 state still rejects a force re-tag pointing to a different tag object + commit
    assert.match(
      detectTagHijack(
        { latestRef: "v0.5.0", lastAppliedVersion: "0.5.0", lastAppliedCommit: tagObjA },
        "v0.5.0",
        shaB,
        tagObjB,
      ) ?? "",
      /possible tag hijack or force re-tag/i,
    );

    // 4. End-to-end live tag hijack (force re-tag) is refused even under force: true
    const hijackBare = path.join(rootTmp, "hijack-origin.git");
    const hijackWork = path.join(rootTmp, "hijack-work");
    await fs.mkdir(hijackBare, { recursive: true });
    await fs.mkdir(hijackWork, { recursive: true });
    git(hijackBare, ["init", "--bare"]);
    const hijackRepoUrl = pathToFileURL(hijackBare).href;

    git(hijackWork, ["init", "-b", "main"]);
    git(hijackWork, ["config", "user.email", "test@example.com"]);
    git(hijackWork, ["config", "user.name", "Test"]);
    git(hijackWork, ["remote", "add", "origin", hijackRepoUrl]);

    await copyRuntimeFixture(hijackWork, "0.5.0", "legit-0.5.0");
    git(hijackWork, ["add", "."]);
    git(hijackWork, ["commit", "-m", "release v0.5.0"]);
    git(hijackWork, ["tag", "-a", "v0.5.0", "-m", "v0.5.0"]);
    git(hijackWork, ["push", "origin", "main", "--tags"]);
    const legitCommit = git(hijackWork, ["rev-parse", "HEAD"]).trim();

    const targetPlugin = path.join(rootTmp, "hijack-home", ".gemini", "config", "plugins", "agy-fast");
    const targetCache = path.join(rootTmp, "hijack-home", ".gemini", "cache", "agy-fast");
    await copyRuntimeFixture(targetPlugin, "0.2.0", "installed-0.2.0");
    const hijackEnv: NodeJS.ProcessEnv = {
      ...process.env,
      HOME: path.join(rootTmp, "hijack-home"),
      USERPROFILE: path.join(rootTmp, "hijack-home"),
      AGY_FAST_CACHE_DIR: targetCache,
      AGY_FAST_REPO: hijackRepoUrl,
    };

    // First observation records pinned commit SHA for v0.5.0
    const check1 = await runPluginUpdate({
      pluginDir: targetPlugin,
      checkOnly: true,
      env: hijackEnv,
    });
    assert.equal(check1.status, "available");
    assert.equal(check1.commitSha, legitCommit);
    const pinnedState = await readUpdateState(hijackEnv, targetPlugin);
    assert.equal(pinnedState.knownTagCommits?.["v0.5.0"], legitCommit);

    // Build valid SHA256SUMS.txt for legit v0.5.0 before hijacking
    const sumLines = [
      "# agy-fast release checksums",
      "# tag: v0.5.0",
      `# commit: ${legitCommit}`,
    ];
    for (const rel of UPDATER_RUNTIME_FILES) {
      const digest = crypto
        .createHash("sha256")
        .update(await fs.readFile(path.join(hijackWork, rel)))
        .digest("hex");
      sumLines.push(`${digest}  ${rel}`);
    }
    const validSums = `${sumLines.join("\n")}\n`;

    // Verify parseSha256Sums & verifyStagedChecksums guards
    assert.throws(() => parseSha256Sums(`${"a".repeat(64)}  ../escape.js\n`), /Unsafe relative path/);
    const okSums = await verifyStagedChecksums(hijackWork, validSums, {
      tag: "v0.5.0",
      commitSha: legitCommit,
    });
    assert.equal(okSums.ok, true);
    assert.equal(okSums.verifiedCount, UPDATER_RUNTIME_FILES.length);

    const badCommitSums = await verifyStagedChecksums(hijackWork, validSums, {
      tag: "v0.5.0",
      commitSha: shaB,
    });
    assert.equal(badCommitSums.ok, false);
    assert.match(badCommitSums.reason ?? "", /commit mismatch/i);

    const missingFileSums = validSums
      .split("\n")
      .filter((l) => !l.endsWith("dist/mcp-server.mjs"))
      .join("\n");
    const missRes = await verifyStagedChecksums(hijackWork, missingFileSums, {
      tag: "v0.5.0",
      commitSha: legitCommit,
    });
    assert.equal(missRes.ok, false);
    assert.match(missRes.reason ?? "", /missing required runtime file: dist\/mcp-server\.mjs/i);

    const tamperedSums = validSums.replace(
      /^[0-9a-f]{64}  dist\/mcp-server\.mjs$/m,
      `${"0".repeat(64)}  dist/mcp-server.mjs`,
    );
    const tamperRes = await verifyStagedChecksums(hijackWork, tamperedSums, {
      tag: "v0.5.0",
      commitSha: legitCommit,
    });
    assert.equal(tamperRes.ok, false);
    assert.match(tamperRes.reason ?? "", /checksum mismatch for dist\/mcp-server\.mjs/i);

    // Live runPluginUpdate with tampered checksums refuses update; valid checksums succeeds
    const liveTamper = await runPluginUpdate({
      pluginDir: targetPlugin,
      env: hijackEnv,
      checksumsText: tamperedSums,
    });
    assert.equal(liveTamper.status, "error");
    assert.match(liveTamper.message, /checksum mismatch/i);
    assert.equal(await readInstalledVersion(targetPlugin), "0.2.0");

    // AGY_FAST_REQUIRE_CHECKSUMS=1 refuses when no GitHub release checksums asset is available
    const requireMissing = await runPluginUpdate({
      pluginDir: targetPlugin,
      env: { ...hijackEnv, AGY_FAST_REQUIRE_CHECKSUMS: "1" },
    });
    assert.equal(requireMissing.status, "error");
    assert.match(requireMissing.message, /AGY_FAST_REQUIRE_CHECKSUMS=1/);
    assert.equal(await readInstalledVersion(targetPlugin), "0.2.0");

    // AGY_FAST_REQUIRE_CHECKSUMS=1 and opts.checksumsText also enforce on channel: "main" and untagged release fallback
    const untaggedBare = path.join(rootTmp, "hijack-untagged-origin.git");
    const untaggedWork = path.join(rootTmp, "hijack-untagged-work");
    await fs.mkdir(untaggedBare, { recursive: true });
    await fs.mkdir(untaggedWork, { recursive: true });
    git(untaggedBare, ["init", "--bare"]);
    const untaggedRepoUrl = pathToFileURL(untaggedBare).href;

    git(untaggedWork, ["init", "-b", "main"]);
    git(untaggedWork, ["config", "user.email", "test@example.com"]);
    git(untaggedWork, ["config", "user.name", "Test"]);
    git(untaggedWork, ["remote", "add", "origin", untaggedRepoUrl]);
    await copyRuntimeFixture(untaggedWork, "0.5.0", "untagged-0.5.0");
    git(untaggedWork, ["add", "."]);
    git(untaggedWork, ["commit", "-m", "main without tags"]);
    git(untaggedWork, ["push", "origin", "main"]);
    const untaggedCommit = git(untaggedWork, ["rev-parse", "HEAD"]).trim();

    const untaggedHome = path.join(rootTmp, "hijack-untagged-home");
    const untaggedPlugin = path.join(untaggedHome, ".gemini", "config", "plugins", "agy-fast");
    await copyRuntimeFixture(untaggedPlugin, "0.2.0", "installed-0.2.0");
    const untaggedEnv: NodeJS.ProcessEnv = {
      ...hijackEnv,
      HOME: untaggedHome,
      USERPROFILE: untaggedHome,
      AGY_FAST_CACHE_DIR: path.join(untaggedHome, ".gemini", "cache", "agy-fast"),
      AGY_FAST_REPO: untaggedRepoUrl,
    };

    const untaggedMainSumLines = ["# agy-fast release checksums", `# commit: ${untaggedCommit}`];
    for (const rel of UPDATER_RUNTIME_FILES) {
      const digest = crypto
        .createHash("sha256")
        .update(await fs.readFile(path.join(untaggedWork, rel)))
        .digest("hex");
      untaggedMainSumLines.push(`${digest}  ${rel}`);
    }
    const mainValidSums = `${untaggedMainSumLines.join("\n")}\n`;
    const mainTamperedSums = mainValidSums.replace(
      /^[0-9a-f]{64}  dist\/mcp-server\.mjs$/m,
      `${"0".repeat(64)}  dist/mcp-server.mjs`,
    );

    const requireMain = await runPluginUpdate({
      pluginDir: untaggedPlugin,
      channel: "main",
      env: { ...untaggedEnv, AGY_FAST_REQUIRE_CHECKSUMS: "1" },
    });
    assert.equal(requireMain.status, "error");
    assert.match(requireMain.message, /AGY_FAST_REQUIRE_CHECKSUMS=1/);
    assert.equal(await readInstalledVersion(untaggedPlugin), "0.2.0");

    const requireUntaggedRelease = await runPluginUpdate({
      pluginDir: untaggedPlugin,
      channel: "release",
      env: { ...untaggedEnv, AGY_FAST_REQUIRE_CHECKSUMS: "1" },
    });
    assert.equal(requireUntaggedRelease.status, "error");
    assert.match(requireUntaggedRelease.message, /AGY_FAST_REQUIRE_CHECKSUMS=1/);
    assert.equal(await readInstalledVersion(untaggedPlugin), "0.2.0");

    const mainTampered = await runPluginUpdate({
      pluginDir: untaggedPlugin,
      channel: "main",
      env: untaggedEnv,
      checksumsText: mainTamperedSums,
    });
    assert.equal(mainTampered.status, "error");
    assert.match(mainTampered.message, /checksum mismatch/i);
    assert.equal(await readInstalledVersion(untaggedPlugin), "0.2.0");

    const mainVerified = await runPluginUpdate({
      pluginDir: untaggedPlugin,
      channel: "main",
      env: untaggedEnv,
      checksumsText: mainValidSums,
    });
    assert.equal(mainVerified.status, "updated");
    assert.equal(mainVerified.checksumVerified, true);
    assert.equal(await readInstalledVersion(untaggedPlugin), "0.5.0");

    // Valid checksums pass end-to-end even when host git config sets core.autocrlf=true (Windows default)
    const crlfHome = path.join(rootTmp, "hijack-valid-home");
    const validTargetPlugin = path.join(crlfHome, ".gemini", "config", "plugins", "agy-fast");
    const crlfGitConfig = path.join(crlfHome, ".gitconfig");
    await copyRuntimeFixture(validTargetPlugin, "0.2.0", "installed-0.2.0");
    await fs.writeFile(crlfGitConfig, "[safe]\n\tdirectory = *\n[core]\n\tautocrlf = true\n", "utf8");
    const crlfEnv: NodeJS.ProcessEnv = {
      ...hijackEnv,
      HOME: crlfHome,
      USERPROFILE: crlfHome,
      GIT_CONFIG_GLOBAL: crlfGitConfig,
      AGY_FAST_CACHE_DIR: path.join(crlfHome, ".gemini", "cache", "agy-fast"),
    };
    // Confirm a plain git clone under crlfEnv really converts LF -> CRLF, proving our -c override is exercised
    const controlClone = path.join(rootTmp, "crlf-control-clone");
    git(rootTmp, ["clone", "--depth", "1", "--branch", "v0.5.0", "--", hijackRepoUrl, controlClone], crlfEnv);
    const controlLicense = await fs.readFile(path.join(controlClone, "LICENSE"), "utf8");
    assert.ok(controlLicense.includes("\r\n"), "control clone with core.autocrlf=true should check out CRLF");

    // Also seed legacy pre-v0.3.4 availableCommit with unpeeled annotated tag object SHA to verify smooth migration
    const legitTagObjSha = git(hijackWork, ["rev-parse", "refs/tags/v0.5.0"]).trim();
    assert.notEqual(legitTagObjSha, legitCommit, "v0.5.0 fixture should be an annotated tag");
    await writeUpdateState(
      {
        availableRef: "v0.5.0",
        availableVersion: "0.5.0",
        availableCommit: legitTagObjSha,
      },
      crlfEnv,
      validTargetPlugin,
    );

    const validUpd = await runPluginUpdate({
      pluginDir: validTargetPlugin,
      env: crlfEnv,
      checksumsText: validSums,
    });
    assert.equal(validUpd.status, "updated");
    assert.equal(validUpd.checksumVerified, true);
    assert.match(validUpd.message, /SHA-256 verified/);
    assert.equal(await readInstalledVersion(validTargetPlugin), "0.5.0");
    const migratedState = await readUpdateState(crlfEnv, validTargetPlugin);
    assert.equal(migratedState.knownTagCommits?.["v0.5.0"], legitCommit);

    // Also verify legacy v0.3.3 already-applied state (unpeeled tag object SHA in lastAppliedCommit) migrates cleanly
    const legacyAppliedHome = path.join(rootTmp, "hijack-legacy-applied-home");
    const legacyAppliedPlugin = path.join(legacyAppliedHome, ".gemini", "config", "plugins", "agy-fast");
    await copyRuntimeFixture(legacyAppliedPlugin, "0.5.0", "installed-0.5.0");
    const legacyAppliedEnv: NodeJS.ProcessEnv = {
      ...hijackEnv,
      HOME: legacyAppliedHome,
      USERPROFILE: legacyAppliedHome,
      AGY_FAST_CACHE_DIR: path.join(legacyAppliedHome, ".gemini", "cache", "agy-fast"),
    };
    await writeUpdateState(
      {
        latestRef: "v0.5.0",
        lastAppliedVersion: "0.5.0",
        lastAppliedCommit: legitTagObjSha,
      },
      legacyAppliedEnv,
      legacyAppliedPlugin,
    );
    const legacyCheck = await runPluginUpdate({
      pluginDir: legacyAppliedPlugin,
      checkOnly: true,
      env: legacyAppliedEnv,
    });
    assert.equal(legacyCheck.status, "up-to-date");
    const legacyMigratedState = await readUpdateState(legacyAppliedEnv, legacyAppliedPlugin);
    assert.equal(legacyMigratedState.knownTagCommits?.["v0.5.0"], legitCommit);

    // Now force-move v0.5.0 to a new malicious commit -> updater refuses BOTH normal & force updates
    await fs.writeFile(path.join(hijackWork, "rules", "AGENTS.md"), "# hijacked rules\n", "utf8");
    git(hijackWork, ["add", "."]);
    git(hijackWork, ["commit", "-m", "hijacked commit"]);
    git(hijackWork, ["tag", "-fa", "v0.5.0", "-m", "hijacked v0.5.0"]);
    git(hijackWork, ["push", "-f", "origin", "refs/tags/v0.5.0"]);

    const hijackedCheck = await runPluginUpdate({
      pluginDir: targetPlugin,
      force: true,
      env: hijackEnv,
    });
    assert.equal(hijackedCheck.status, "error");
    assert.match(hijackedCheck.message, /possible tag hijack or force re-tag/i);
    assert.equal(await readInstalledVersion(targetPlugin), "0.2.0");
  });

  it("accepts --flag=value in dist/updater.mjs while strictly rejecting empty, leading-dash, and control-char values as JSON errors", async () => {
    const eqHome = path.join(rootTmp, "home-eq-flags");
    const pluginDir = path.join(eqHome, ".gemini", "config", "plugins", "agy-fast");
    const cacheDir = path.join(eqHome, ".gemini", "cache", "agy-fast");
    await copyRuntimeFixture(pluginDir, "0.2.0", "release-0.2.0");

    const env: NodeJS.ProcessEnv = {
      ...process.env,
      HOME: eqHome,
      USERPROFILE: eqHome,
      AGY_FAST_CACHE_DIR: cacheDir,
    };
    delete env.GEMINI_HOME;
    delete env.ANTIGRAVITY_APP_DATA_DIR;
    delete env.AGY_FAST_REPO;

    // 0. --help / -h prints updater usage and exits 0
    for (const helpFlag of ["--help", "-h"]) {
      const helpOut = execFileSync(process.execPath, [UPDATER_DIST, helpFlag], {
        env,
        encoding: "utf8",
      });
      assert.match(helpOut, /Usage: node dist\/updater\.mjs/);
      assert.match(helpOut, /--check/);
      assert.match(helpOut, /--repo <url>/);
    }

    // 1. Valid --flag=value across --plugin-dir, --channel, --repo, and --skip-version
    const checkOut = execFileSync(
      process.execPath,
      [
        UPDATER_DIST,
        "--check",
        "--json",
        `--plugin-dir=${pluginDir}`,
        "--channel=release",
        `--repo=${originRepoUrl}`,
      ],
      { env, encoding: "utf8" },
    );
    const checkParsed = JSON.parse(checkOut) as { status?: string; latestVersion?: string };
    assert.equal(checkParsed.status, "available");
    assert.equal(checkParsed.latestVersion, "0.3.0");

    const skipOut = execFileSync(
      process.execPath,
      [UPDATER_DIST, "--json", `--plugin-dir=${pluginDir}`, "--skip-version=0.3.0"],
      { env, encoding: "utf8" },
    );
    assert.equal(JSON.parse(skipOut).status, "skipped-version");
    assert.equal((await readUpdateState(env, pluginDir)).skippedVersion, "0.3.0");

    // 2. Reject empty, missing/leading-dash, control-char, and invalid values with JSON error envelope
    for (const badArgs of [
      ["--plugin-dir=", "--json"],
      ["--channel=", "--json"],
      ["--channel=bogus", "--json"],
      ["--repo=", "--json"],
      ["--repo=--upload-pack=evil", "--json"],
      ["--repo=custom/fork", "--json"],
      ["--repo=https://example.com/a\nfoo", "--json"],
      ["--skip-version=", "--json"],
      ["--skip-version=-0.3.0", "--json"],
      ["--plugin-dir", "--json"],
      ["--channel", "--json"],
      ["--repo", "--json"],
    ]) {
      let exitCode = 0;
      let stdout = "";
      try {
        stdout = execFileSync(process.execPath, [UPDATER_DIST, ...badArgs], {
          env,
          encoding: "utf8",
          stdio: ["ignore", "pipe", "pipe"],
        });
      } catch (err: unknown) {
        const e = err as { status?: number; stdout?: string };
        exitCode = e.status ?? 1;
        stdout = e.stdout ?? "";
      }
      assert.notEqual(exitCode, 0, `Expected non-zero exit for ${badArgs.join(" ")}`);
      const parsed = JSON.parse(stdout.trim()) as {
        status?: string;
        message?: string;
        error?: string;
      };
      assert.equal(parsed.status, "error");
      assert.ok(parsed.message && parsed.message.length > 0);
      assert.ok(parsed.error && parsed.error.length > 0);
    }
  });
});

import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";

const INSTALL_SCRIPT = path.resolve(process.cwd(), "scripts", "install.mjs");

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

async function setupInstalledHome(prefix: string): Promise<{
  homeDir: string;
  pluginDir: string;
  env: NodeJS.ProcessEnv;
}> {
  const homeDir = await fs.mkdtemp(path.join(os.tmpdir(), prefix));
  const env = makeIsolatedEnv(homeDir);
  execFileSync(process.execPath, [INSTALL_SCRIPT, "install", "--no-enable", "--no-acp"], {
    env,
    encoding: "utf8",
  });
  const pluginDir = path.join(homeDir, ".gemini", "config", "plugins", "agy-fast");
  return { homeDir, pluginDir, env };
}

describe("installer doctor local rules diagnostics", () => {
  it("omits Local rules output when no rules/*.local.md exists", async () => {
    const { homeDir, env } = await setupInstalledHome("agy-fast-local-empty-");
    try {
      const docOut = execFileSync(process.execPath, [INSTALL_SCRIPT, "doctor", "--no-acp"], {
        env,
        encoding: "utf8",
      });
      assert.doesNotMatch(docOut, /^\s*-\s*Local rules\s*:/m);
    } finally {
      await fs.rm(homeDir, { recursive: true, force: true });
    }
  });

  it("reports lean compliant rules/AGENTS.local.md (BOM + CRLF) without warnings and skips install hot path", async () => {
    const { homeDir, pluginDir, env } = await setupInstalledHome("agy-fast-local-lean-");
    try {
      const rulePath = path.join(pluginDir, "rules", "AGENTS.local.md");
      const content =
        "\uFEFF---\r\ntrigger: \"always_on\" # personal\r\n---\r\n# Local note\r\nUse targeted tests.\r\n";
      await fs.writeFile(rulePath, content, "utf8");

      const docOut = execFileSync(process.execPath, [INSTALL_SCRIPT, "doctor", "--no-acp"], {
        env,
        encoding: "utf8",
      });
      assert.match(
        docOut,
        /Local rules\s+: 1 file \(rules\/AGENTS\.local\.md: \d+ B, ~\d+ est\. tokens\/turn\)/,
      );
      assert.doesNotMatch(docOut, /missing frontmatter/);
      assert.doesNotMatch(docOut, /missing YAML frontmatter/);
      assert.doesNotMatch(docOut, /silent truncation cap/);
      assert.doesNotMatch(docOut, /active rules\/\*\.local\.md overrides add/);

      // Hot-path install skips hygiene diagnostics and leaves local rule untouched
      const instOut = execFileSync(
        process.execPath,
        [INSTALL_SCRIPT, "install", "--no-enable", "--no-acp"],
        { env, encoding: "utf8" },
      );
      assert.doesNotMatch(instOut, /^\s*-\s*Local rules\s*:/m);
      assert.equal(await fs.readFile(rulePath, "utf8"), content);
    } finally {
      await fs.rm(homeDir, { recursive: true, force: true });
    }
  });

  it("surfaces overhead Tip for heavy/CJK multi-file active local rules without failing doctor", async () => {
    const { homeDir, pluginDir, env } = await setupInstalledHome("agy-fast-local-heavy-");
    try {
      // ~800 CJK chars => ~1,200+ estimated tokens even under 4 KiB raw bytes
      const cjkRule = `---\ntrigger: always_on\n---\n# 中文本地覆盖规则\n${"禁止重复串行调用工具并保持完整上下文边界。".repeat(45)}\n`;
      const extraRule = "---\ntrigger: 'always_on'\n---\n# Extra\nKeep diffs small.\n";
      await fs.writeFile(path.join(pluginDir, "rules", "AGENTS.local.md"), cjkRule, "utf8");
      await fs.writeFile(path.join(pluginDir, "rules", "团队规范.local.md"), extraRule, "utf8");

      const docOut = execFileSync(process.execPath, [INSTALL_SCRIPT, "doctor", "--no-acp"], {
        env,
        encoding: "utf8",
      });
      assert.match(
        docOut,
        /Local rules\s+: 2 files \([^)]+est\. tokens\/turn: rules\/AGENTS\.local\.md \([^)]+\); rules\/团队规范\.local\.md \([^)]+\)\)/,
      );
      assert.match(
        docOut,
        /Tip: active rules\/\*\.local\.md overrides add ~\d+ est\. tokens \([^)]+\) every turn on top of rules\/AGENTS\.md/,
      );
    } finally {
      await fs.rm(homeDir, { recursive: true, force: true });
    }
  });

  it("distinguishes missing frontmatter warnings from intentional non-always_on triggers", async () => {
    const { homeDir, pluginDir } = await setupInstalledHome("agy-fast-local-frontmatter-");
    try {
      // Strip PATH to node's dir so agy CLI is absent and doctor still catches frontmatter errors proactively
      const noAgyEnv = makeIsolatedEnv(homeDir, {
        PATH: path.dirname(process.execPath),
      });
      await fs.writeFile(
        path.join(pluginDir, "rules", "AGENTS.local.md"),
        "# Missing frontmatter\ntrigger: always_on\n" + "x".repeat(5000),
        "utf8",
      );
      await fs.writeFile(
        path.join(pluginDir, "rules", "manual.local.md"),
        "---\ntrigger: manual\n---\n# Not always on\n" + "y".repeat(5000),
        "utf8",
      );

      const res = spawnSync(process.execPath, [INSTALL_SCRIPT, "doctor", "--no-acp"], {
        env: noAgyEnv,
        encoding: "utf8",
      });
      assert.equal(res.status, 0, res.stderr || res.stdout);
      assert.match(res.stdout, /rules\/AGENTS\.local\.md \([^)]+, missing frontmatter\)/);
      assert.match(res.stdout, /rules\/manual\.local\.md \([^)]+, trigger: manual\)/);
      assert.match(
        res.stdout,
        /Warning: missing YAML frontmatter \(`trigger: always_on`\) in rules\/AGENTS\.local\.md;/,
      );
      // Intentional trigger: manual validates cleanly and should not be flagged as missing frontmatter
      assert.doesNotMatch(
        res.stdout,
        /missing YAML frontmatter[^\n]*rules\/manual\.local\.md/,
      );
      // Non-always_on files should not trigger the active per-turn overhead Tip
      assert.doesNotMatch(res.stdout, /Tip: active rules\/\*\.local\.md overrides add/);
    } finally {
      await fs.rm(homeDir, { recursive: true, force: true });
    }
  });

  it("warns on >24,000 B silent truncation cap and notices 20,000-24,000 B near-cap local rules", async () => {
    const { homeDir, pluginDir } = await setupInstalledHome("agy-fast-local-cap-");
    try {
      const noAgyEnv = makeIsolatedEnv(homeDir, {
        PATH: path.dirname(process.execPath),
      });
      const rulePath = path.join(pluginDir, "rules", "AGENTS.local.md");

      // Near cap: 21,000 B
      const nearContent = `---\ntrigger: always_on\n---\n${"a".repeat(21_000)}\n`;
      await fs.writeFile(rulePath, nearContent, "utf8");
      const nearRes = spawnSync(process.execPath, [INSTALL_SCRIPT, "doctor", "--no-acp"], {
        env: noAgyEnv,
        encoding: "utf8",
      });
      assert.equal(nearRes.status, 0, nearRes.stderr || nearRes.stdout);
      assert.match(
        nearRes.stdout,
        /Notice: near 24,000 B rule cap \(Desktop v2\.34-v2\.36 \/ CLI v1\.5\.x\): rules\/AGENTS\.local\.md/,
      );

      // Oversized: >24,000 B
      const overContent = `---\ntrigger: always_on\n---\n${"b".repeat(26_000)}\n`;
      await fs.writeFile(rulePath, overContent, "utf8");
      const overRes = spawnSync(process.execPath, [INSTALL_SCRIPT, "doctor", "--no-acp"], {
        env: noAgyEnv,
        encoding: "utf8",
      });
      assert.equal(overRes.status, 0, overRes.stderr || overRes.stdout);
      assert.match(
        overRes.stdout,
        /Warning: >24,000 B silent truncation cap \(Desktop v2\.34-v2\.36 \/ CLI v1\.5\.x\): rules\/AGENTS\.local\.md \([^)]+truncated\)/,
      );
      // Strictly read-only: file content untouched
      assert.equal((await fs.stat(rulePath)).size, Buffer.byteLength(overContent, "utf8"));
    } finally {
      await fs.rm(homeDir, { recursive: true, force: true });
    }
  });

  it("safely skips >256 KB and symlinked local rule files without crashing", async () => {
    const { homeDir, pluginDir } = await setupInstalledHome("agy-fast-local-unsafe-");
    const secretFile = path.join(homeDir, "secret.txt");
    try {
      const noAgyEnv = makeIsolatedEnv(homeDir, {
        PATH: path.dirname(process.execPath),
      });
      await fs.writeFile(secretFile, "SECRET_DO_NOT_READ\n", "utf8");
      await fs.writeFile(
        path.join(pluginDir, "rules", "huge.local.md"),
        "x".repeat(300 * 1024),
        "utf8",
      );

      let symlinkCreated = false;
      try {
        await fs.symlink(secretFile, path.join(pluginDir, "rules", "evil.local.md"));
        symlinkCreated = true;
      } catch (err) {
        const code = (err as NodeJS.ErrnoException)?.code;
        if (code !== "EPERM" && code !== "EACCES") throw err;
      }

      const res = spawnSync(process.execPath, [INSTALL_SCRIPT, "doctor", "--no-acp"], {
        env: noAgyEnv,
        encoding: "utf8",
      });
      assert.equal(res.status, 0, res.stderr || res.stdout);
      assert.match(res.stdout, /Local rules\s+: 0 readable \(\d+ skipped:/);
      assert.match(res.stdout, /rules\/huge\.local\.md: exceeds 256KB limit/);
      if (symlinkCreated) {
        assert.match(res.stdout, /rules\/evil\.local\.md: symlink/);
      }
      assert.doesNotMatch(res.stdout, /SECRET_DO_NOT_READ/);
    } finally {
      await fs.rm(homeDir, { recursive: true, force: true });
    }
  });

  it("surfaces scan cap note for >32 local rules and +N more for >3 skipped entries", async () => {
    const { homeDir, pluginDir } = await setupInstalledHome("agy-fast-local-cap32-");
    try {
      const noAgyEnv = makeIsolatedEnv(homeDir, {
        PATH: path.dirname(process.execPath),
      });
      const rulesDir = path.join(pluginDir, "rules");
      for (let i = 1; i <= 34; i++) {
        const name = `r${String(i).padStart(2, "0")}.local.md`;
        await fs.writeFile(
          path.join(rulesDir, name),
          "---\ntrigger: always_on\n---\n# ok\n",
          "utf8",
        );
      }
      const capRes = spawnSync(process.execPath, [INSTALL_SCRIPT, "doctor", "--no-acp"], {
        env: noAgyEnv,
        encoding: "utf8",
      });
      assert.equal(capRes.status, 0, capRes.stderr || capRes.stdout);
      assert.match(capRes.stdout, /Local rules\s+: 32 files \([^\n]+; \+28 more; scan cap 32 reached\)/);

      // Replace with 4 oversized (>256KB) files to verify skipped +N more summary
      for (const f of await fs.readdir(rulesDir)) {
        if (f.endsWith(".local.md")) await fs.rm(path.join(rulesDir, f), { force: true });
      }
      for (let i = 1; i <= 4; i++) {
        await fs.writeFile(path.join(rulesDir, `s${i}.local.md`), "x".repeat(300 * 1024), "utf8");
      }
      const skipRes = spawnSync(process.execPath, [INSTALL_SCRIPT, "doctor", "--no-acp"], {
        env: noAgyEnv,
        encoding: "utf8",
      });
      assert.equal(skipRes.status, 0, skipRes.stderr || skipRes.stdout);
      assert.match(
        skipRes.stdout,
        /Local rules\s+: 0 readable \(4 skipped: rules\/s1\.local\.md: exceeds 256KB limit, rules\/s2\.local\.md: exceeds 256KB limit, rules\/s3\.local\.md: exceeds 256KB limit, \+1 more\)/,
      );
    } finally {
      await fs.rm(homeDir, { recursive: true, force: true });
    }
  });

  it("warns on invalid frontmatter trigger values in doctor text and --json even when agy CLI is absent", async () => {
    const { homeDir, pluginDir } = await setupInstalledHome("agy-fast-local-invalid-trigger-");
    try {
      const noAgyEnv = makeIsolatedEnv(homeDir, {
        PATH: path.dirname(process.execPath),
      });
      await fs.writeFile(
        path.join(pluginDir, "rules", "bad-trigger.local.md"),
        "---\ntrigger: bogus_mode\n---\n# Invalid trigger\n",
        "utf8",
      );

      const textRes = spawnSync(process.execPath, [INSTALL_SCRIPT, "doctor", "--no-acp"], {
        env: noAgyEnv,
        encoding: "utf8",
      });
      assert.equal(textRes.status, 0, textRes.stderr || textRes.stdout);
      assert.match(textRes.stdout, /rules\/bad-trigger\.local\.md:[^)]+, invalid trigger: bogus_mode\)/);
      assert.match(
        textRes.stdout,
        /Warning: invalid YAML frontmatter trigger in rules\/bad-trigger\.local\.md \(bogus_mode\)/,
      );

      const jsonRes = spawnSync(process.execPath, [INSTALL_SCRIPT, "doctor", "--no-acp", "--json"], {
        env: noAgyEnv,
        encoding: "utf8",
      });
      assert.equal(jsonRes.status, 0, jsonRes.stderr || jsonRes.stdout);
      const report = JSON.parse(jsonRes.stdout) as {
        localRules: {
          invalidTrigger: Array<{ name: string; trigger: string; hasInvalidTrigger: boolean }>;
          nonAlwaysOn: unknown[];
        };
      };
      assert.equal(report.localRules.invalidTrigger.length, 1);
      assert.equal(report.localRules.invalidTrigger[0]?.name, "bad-trigger.local.md");
      assert.equal(report.localRules.invalidTrigger[0]?.hasInvalidTrigger, true);
      assert.equal(report.localRules.nonAlwaysOn.length, 0);
    } finally {
      await fs.rm(homeDir, { recursive: true, force: true });
    }
  });
});

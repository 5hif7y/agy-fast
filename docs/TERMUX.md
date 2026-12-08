# Termux Compatibility Guide

Notes for running `agy-fast` in Termux on Android with Google Antigravity CLI (`agy`).

## 1. Prerequisites

Install Node.js and `ripgrep` via Termux packages:

```bash
pkg install nodejs ripgrep
```

When `rg` is available on `PATH`, `batch_search` uses it by default and falls back automatically to the pure-Node engine if `rg` is not installed or cannot be spawned. Set `AGY_FAST_SEARCH_ENGINE=node` to force the pure-Node engine (default: `auto`, which along with `rg` prefers `rg` and falls back to Node when unavailable).

## 2. Shell Command Execution (`run_checks`)

In Antigravity CLI on Termux, the built-in `run_command` tool can fail with `fork/exec .../agy.real: invalid argument`. Route non-interactive shell commands through `agy-fast`'s `run_checks` (`outputMode: "compact"`), keeping `timeoutSec <= 45` per command.

## 3. Running Local Dev Scripts Without `/usr/bin/env`

Termux does not provide `/usr/bin/env`, so npm bin shims with `#!/usr/bin/env node` may fail when invoked directly. Invoke scripts via `node` instead:

```bash
node ./node_modules/typescript/bin/tsc --noEmit
node scripts/build.mjs
node scripts/test.mjs
```

## 4. Preserving Local Rule Overrides

Place Termux-specific agent routing rules in `rules/AGENTS.local.md` (gitignored and preserved across plugin updates) with the YAML frontmatter required by Antigravity:

```markdown
---
trigger: always_on
---
```


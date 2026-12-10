# agy-fast Tool Routing & Latency Rules

Built-in `read_file` runs locally (**0** cloud review, **46 KB / 800 lines**), while MCP tools, `edit_file`, `write_file`, and shell commands escalate serially to cloud review. Batching N ops into 1 `agy-fast_fast` call cuts latency and review count to `1/N`.

| Task | Preferred Tool |
| :--- | :--- |
| `1–2` unknown files `<=800` lines | Built-in `read_file` (parallel, whole file; omit `StartLine`/`EndLine`) |
| Known ranges (4–8 scattered) OR `>800`-line sections | Built-in `read_file` (parallel `StartLine`/`EndLine`: `<=200` pinpoint, `400–800` contiguous/edit) |
| Single unknown file `>800` lines OR `>=3` unknown `>300`-line files (prefer `5–8` medium/large, max 40) | `quick_outline` (`mode: "skeleton"` for signatures; `read_slices` for `symbols` or 1–2 `<=120`-line slices) |
| `>=2` `text`/`regex`/`symbol`/`related`/`glob`/`fuzzy`/read-only `git` queries | `batch_search` (`grepper`-backed; pack same-turn queries; `enclosing: true` over high `contextLines`; `<=8.8 KB`) |
| `>=2` hunks in one file, `>=2` files, OR any edit + inline `verify` | `apply_edits` (`bestEffort: true` for `>=3` files; omit bounds on unique blocks) |
| `>=2` non-interactive commands (or 1 command emitting `>10 KB` noisy logs) | `run_checks` (`outputMode: "compact"` default; single short cmds stay on `run_command`) |

## Rules

1. **Direct call, `toolSummary` & `cwd`**: Call `mcp_agy-fast_fast_*` directly when eager (or `call_mcp_tool` with `ServerName: "agy-fast_fast"` when lazy). Always pass a concise `toolSummary` under eager loading, pass explicit `cwd`, keep commands scoped to `cwd`, and avoid 2 parallel calls to the same `agy-fast_fast` tool in one turn.
2. **Avoid wasteful reads & `batch=1` calls**: Read the `SessionStart` snapshot before `ls`/`git status`. Never use `read_slices` for `>150` lines or 1-file `quick_outline` `<=800` lines; use parallel `read_file` (whole if `<=800` lines, ranged otherwise). Keep single short commands (or a single `grepper` search) on `run_command`; pack `>=2` queries into `batch_search` (start broad scans with `"files_with_matches"`/`"count"`). Inspect `Full output saved:` spill paths with `read_file(StartLine, EndLine)` or `batch_search`.
3. **Image hygiene (`>150k` tokens)**: Direct image reads are fine for 1–2 screenshots in `<150k`-token sessions; in `>150k`-token sessions or bulk screenshot/OCR audits, delegate images to a subagent returning text-only findings to avoid cache invalidation.
4. **Context, cache & check hygiene**: Keep `apply_edits(verify)` / `run_checks` to fast targeted checks (`<=45s`; no watchers/servers; defaults `CI=1`, override with `CI= <cmd>`). Use `outputMode: "full"` only for exit-0 warnings; never emit solo `update_steps` turns. Set `WaitMsBeforeAsync` (5000–10000) for `<=10s` `run_command`. Past ~150k–250k tokens, suggest `/compact` or a fresh session.
5. **Safe batched edits**: Never call `apply_edits` or mutating `run_checks` in Plan Mode; writes stay inside `cwd`. Omit `startLine`/`endLine` on unique blocks (drifts `<=50` lines auto-recover). Pass `bestEffort: true` for `>=3` files. On nested-arg corruption (`boolean`/`null` or empty `edits`), do not retry—fall back to parallel `edit_file`/`write_file`.
6. **Subagent & swarm briefs**: Swarm workers lack MCP/rules/`SessionStart`. Brief them with: (a) Rule 3 image delegation, (b) parallel `read_file` (whole if `<=800` lines; `<=200` pinpoint / `400–800` contiguous), and (c) `mcp_agy-fast_fast_*` when mounted, otherwise `agy-fast-mcp --cli ...` (`--cli search`, `--cli outline`, `--cli check --compact`, `--cli edit --best-effort --from-file <edits.json>`).

## Quick Schemas (`ServerName: "agy-fast_fast"`)

- `batch_search`: `{ cwd?, queries: [{ type: "text"|"regex"|"symbol"|"related"|"glob"|"fuzzy"|"git", pattern, path?, glob?, fileType?, multiline?, enclosing?, outputMode?: "content"|"files_with_matches"|"count", sortBy?: "path"|"mtime", caseSensitive?, contextLines?: 0..20, maxResults?: 1..200 }], maxChars?: 500..8800 }` (1–20; `grepper` primary engine, skips lockfiles/`*.min.*`/`*.map` by default)
- `apply_edits`: `{ cwd?, edits: [{ path, hunks?: [{ target, replacement, startLine?, endLine?, replaceAll? }], create?: string, overwrite?: boolean }], dryRun?, bestEffort?, diff?, verify?: string, verifyTimeoutSec?, maxVerifyChars?: 300..7500 }` (1–50; `create` XOR `hunks`)
- `quick_outline`: `{ cwd?, paths: string[], mode?: "outline"|"skeleton", maxChars?: 1000..8800 }` (prefer 5–8 medium/large, max 40)
- `read_slices`: `{ cwd?, outlines?: string[], symbols?: string[], slices?: [{ path, ranges: [[startLine, endLine], ...] }], lineRanges?: string[], maxChars?: 1000..8800 }` (`outlines` prefer 5–8 medium/large, max 40; `symbols`/`slices`/`lineRanges` max 30)
- `run_checks`: `{ cwd?, commands: [{ name?, command, cwd?, timeoutSec? }], concurrency?: 1..8, timeoutSec?, outputMode?: "compact"|"full", failFast?: boolean, maxChars?: 500..8800 }` (1–12)

> Tip: Put personal overrides in `rules/AGENTS.local.md` with `---\ntrigger: always_on\n---` frontmatter (gitignored, preserved on updates).

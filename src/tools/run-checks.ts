import { promises as fs } from "node:fs";
import { performance } from "node:perf_hooks";
import {
  formatCorruptedArrayError,
  isPlainObject,
  parseMaybeJsonArray,
  TOOL_VALIDATION_EXAMPLES,
  withValidationExample,
  type CorruptedItem,
} from "../utils/arg-validation.js";
import { hydrateErrorContext } from "../utils/error-hydrate.js";
import {
  MCP_CALL_BUDGET_SEC,
  buildNonInteractiveCheckEnv,
  detectWatchModeHint,
  runShellCommandAsync,
  type ExecResult,
} from "../utils/exec-utils.js";
import { resolvePath } from "../utils/fs-utils.js";
import {
  DEFAULT_INLINE_MAX_BYTES,
  computeWaterFillBudgets,
  fitSectionsToByteBudget,
  formatExitFailureLabel,
  normalizeTerminalOutput,
  prepareCompactCommandOutput,
  renderPreparedCompactCommandOutput,
  sliceSafeChars,
  sliceUtf8Bytes,
  truncateHeadTailWithByteNotice,
  truncateHeadTailWithNotice,
  truncateWithByteNotice,
  truncateWithNotice,
  type PreparedCompactCommandOutput,
} from "../utils/output-filter.js";
import { reserveSpill } from "../utils/spill.js";

export interface CheckCommandSpec {
  name?: string;
  command: string;
  cwd?: string;
  timeoutSec?: number;
}

export interface RunChecksInput {
  cwd?: string;
  commands: Array<string | CheckCommandSpec>;
  concurrency?: number;
  timeoutSec?: number;
  outputMode?: "compact" | "full";
  maxChars?: number;
  failFast?: boolean;
}

interface NormalizedCommand {
  index: number;
  name: string;
  command: string;
  cwd: string;
  timeoutMs: number;
}

interface CheckRunOutcome {
  spec: NormalizedCommand;
  /** null when the call budget ran out or failFast skipped the command before it could start. */
  result: ExecResult | null;
  passed: boolean;
  skippedByFailFast?: boolean;
  cancelledByFailFast?: boolean;
}

async function mapWithConcurrency<T, R>(
  items: T[],
  concurrency: number,
  worker: (item: T) => Promise<R>,
): Promise<R[]> {
  const results = new Array<R>(items.length);
  let nextIdx = 0;

  async function runWorker(): Promise<void> {
    while (true) {
      const idx = nextIdx++;
      if (idx >= items.length) return;
      results[idx] = await worker(items[idx]!);
    }
  }

  const workerCount = Math.min(concurrency, items.length);
  await Promise.all(Array.from({ length: workerCount }, () => runWorker()));
  return results;
}

interface CompactPassEntry {
  index: number;
  compactHeader: string;
  body: string;
  signalTag?: string;
  fullBlock: string;
  truncated: boolean;
}

/**
 * Shrinks PASS blocks to clean 1-line summaries within char and UTF-8 byte
 * pools: drops echoed `(`command`)` tags first, then water-fills 1-line bodies.
 * Reports `truncated: true` whenever any PASS block is modified from `fullBlock`.
 */
function shrinkPassBlocks(
  passEntries: CompactPassEntry[],
  passPoolChars: number,
  passPoolBytes: number,
  blocks: string[],
): { passChars: number; passBytes: number; truncated: boolean } {
  const noCmds = passEntries.map((p) => `${p.compactHeader}: ${p.body}`);
  const totalNoCmdChars = noCmds.reduce((sum, s) => sum + s.length, 0);
  const totalNoCmdBytes = noCmds.reduce(
    (sum, s) => sum + Buffer.byteLength(s, "utf8"),
    0,
  );

  let passChars = 0;
  let passBytes = 0;
  let truncated = false;

  if (totalNoCmdChars <= passPoolChars && totalNoCmdBytes <= passPoolBytes) {
    const cmdOverheadChars = passEntries.map(
      (p, idx) => p.fullBlock.length - noCmds[idx]!.length,
    );
    const cmdOverheadBytes = passEntries.map(
      (p, idx) =>
        Buffer.byteLength(p.fullBlock, "utf8") -
        Buffer.byteLength(noCmds[idx]!, "utf8"),
    );
    const extraCharShares = computeWaterFillBudgets(
      cmdOverheadChars,
      passPoolChars - totalNoCmdChars,
    );
    const extraByteShares = computeWaterFillBudgets(
      cmdOverheadBytes,
      passPoolBytes - totalNoCmdBytes,
    );
    for (let idx = 0; idx < passEntries.length; idx++) {
      const p = passEntries[idx]!;
      const keepFull =
        cmdOverheadChars[idx]! <= (extraCharShares[idx] ?? 0) &&
        cmdOverheadBytes[idx]! <= (extraByteShares[idx] ?? 0);
      const chosen = keepFull ? p.fullBlock : noCmds[idx]!;
      if (chosen !== p.fullBlock) truncated = true;
      blocks[p.index] = chosen;
      passChars += chosen.length;
      passBytes += Buffer.byteLength(chosen, "utf8");
    }
    return { passChars, passBytes, truncated };
  }

  const passCharShares = computeWaterFillBudgets(
    noCmds.map((s) => s.length),
    passPoolChars,
  );
  const passByteShares = computeWaterFillBudgets(
    noCmds.map((s) => Buffer.byteLength(s, "utf8")),
    passPoolBytes,
  );

  for (let idx = 0; idx < passEntries.length; idx++) {
    const p = passEntries[idx]!;
    const noCmd = noCmds[idx]!;
    const shareChars = passCharShares[idx] ?? 0;
    const shareBytes = passByteShares[idx] ?? 0;
    let shrunk = noCmd;
    if (
      noCmd.length > shareChars ||
      Buffer.byteLength(noCmd, "utf8") > shareBytes
    ) {
      const hdrBytes = Buffer.byteLength(p.compactHeader, "utf8");
      const bodyCharsAvail = shareChars - p.compactHeader.length - 2;
      const bodyBytesAvail = shareBytes - hdrBytes - 2;
      if (bodyCharsAvail >= 8 && bodyBytesAvail >= 8) {
        const tag = p.signalTag;
        const tagBytes = tag ? Buffer.byteLength(tag, "utf8") : 0;
        const suffixWithSpace = tag ? ` ${tag}` : "";
        if (
          tag &&
          p.body.endsWith(suffixWithSpace) &&
          bodyCharsAvail >= tag.length + 12 &&
          bodyBytesAvail >= tagBytes + 12
        ) {
          const baseBody = p.body.slice(0, p.body.length - suffixWithSpace.length);
          const baseCharsAvail = bodyCharsAvail - suffixWithSpace.length;
          const baseBytesAvail = bodyBytesAvail - tagBytes - 1;
          const trimmedBase = sliceUtf8Bytes(
            sliceSafeChars(baseBody, baseCharsAvail - 3),
            baseBytesAvail - 3,
          );
          shrunk =
            trimmedBase.length > 0
              ? `${p.compactHeader}: ${trimmedBase}... ${tag}`
              : `${p.compactHeader}: ${tag}`;
        } else {
          const trimmedBody = sliceUtf8Bytes(
            sliceSafeChars(p.body, bodyCharsAvail - 3),
            bodyBytesAvail - 3,
          );
          shrunk =
            trimmedBody.length > 0
              ? `${p.compactHeader}: ${trimmedBody}...`
              : p.compactHeader;
        }
      } else if (
        p.compactHeader.length <= shareChars &&
        hdrBytes <= shareBytes
      ) {
        shrunk = p.compactHeader;
      } else {
        shrunk = sliceUtf8Bytes(
          sliceSafeChars(p.compactHeader, shareChars),
          shareBytes,
        );
      }
    }
    if (shrunk !== p.fullBlock) truncated = true;
    blocks[p.index] = shrunk;
    passChars += shrunk.length;
    passBytes += Buffer.byteLength(shrunk, "utf8");
  }
  return { passChars, passBytes, truncated };
}

type DecodedStringCommand =
  | { kind: "shell" }
  | { kind: "spec"; spec: CheckCommandSpec }
  | { kind: "corrupted"; detail: string };

// A JSON object key right after `{` (e.g. `{"name": ...`). Shell group commands
// (`{ echo a; }`, `{ "cmd" arg; }`) never put a quoted word directly before `:`.
const JSON_OBJECT_KEY_PREFIX = /^\{\s*"[^"\r\n]*"\s*:/;

/**
 * Some hosts double-encode nested command objects into JSON strings, e.g.
 * `commands: ["{\"name\":\"x\",\"command\":\"npm test\"}"]`. Running that text
 * through the shell fails with exit 127 and is reported as an ordinary check
 * failure. Recover a valid `{ command }` object; reject other JSON-object text
 * as serialization corruption; leave every other string as a shell command.
 */
export function decodeStringifiedCommandSpec(raw: string): DecodedStringCommand {
  const trimmed = raw.trim();
  if (!trimmed.startsWith("{") || !trimmed.endsWith("}")) {
    if (JSON_OBJECT_KEY_PREFIX.test(trimmed)) {
      return { kind: "corrupted", detail: "received truncated JSON object text" };
    }
    return { kind: "shell" };
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(trimmed);
  } catch {
    return JSON_OBJECT_KEY_PREFIX.test(trimmed)
      ? { kind: "corrupted", detail: "received malformed JSON object text" }
      : { kind: "shell" };
  }
  if (!isPlainObject(parsed)) {
    return { kind: "shell" };
  }
  if (typeof parsed.command === "string" && parsed.command.trim()) {
    return { kind: "spec", spec: parsed as unknown as CheckCommandSpec };
  }
  return { kind: "corrupted", detail: "received JSON object text without a 'command' string" };
}

export async function runChecks(
  input: RunChecksInput,
  budgetMs = MCP_CALL_BUDGET_SEC * 1000,
): Promise<{ text: string; isError: boolean }> {
  const parsedCommands = parseMaybeJsonArray(input?.commands);
  if (!parsedCommands.ok) {
    if (
      parsedCommands.kind === "corrupted_literal" ||
      (parsedCommands.kind === "wrong_type" &&
        (typeof input?.commands === "boolean" || input?.commands === null))
    ) {
      return {
        text: formatCorruptedArrayError({
          header: "Validation failed",
          toolName: "run_checks",
          items: [
            {
              label: "commands",
              value:
                parsedCommands.kind === "corrupted_literal" ? parsedCommands.value : input.commands,
              expected: "an array of command specs",
            },
          ],
          fallbackAdvice: "immediately fall back to a single compound run_command call.",
        }),
        isError: true,
      };
    }
    return {
      text: withValidationExample(
        "Error: 'commands' must be a non-empty array of check commands.",
        TOOL_VALIDATION_EXAMPLES.run_checks,
      ),
      isError: true,
    };
  }
  const rawCommands = parsedCommands.value;
  if (rawCommands.length === 0) {
    return {
      text: withValidationExample(
        "Error: 'commands' must be a non-empty array of check commands.",
        TOOL_VALIDATION_EXAMPLES.run_checks,
      ),
      isError: true,
    };
  }
  if (rawCommands.length > 12) {
    return {
      text: "Error: 'commands' supports at most 12 commands per call.",
      isError: true,
    };
  }

  const corruptedCommands: CorruptedItem[] = [];
  const decodedSpecs: Array<CheckCommandSpec | undefined> = [];
  for (let i = 0; i < rawCommands.length; i++) {
    const raw = rawCommands[i];
    if (typeof raw !== "string" && !isPlainObject(raw)) {
      corruptedCommands.push({
        label: `commands[${i}]`,
        value: raw,
        expected: "a command string or object ({ name?, command, cwd?, timeoutSec? })",
      });
      continue;
    }
    if (typeof raw === "string") {
      const decoded = decodeStringifiedCommandSpec(raw);
      if (decoded.kind === "corrupted") {
        corruptedCommands.push({
          label: `commands[${i}]`,
          value: raw,
          expected: `a command object (${decoded.detail}; refusing to run JSON text as a shell command)`,
        });
      } else if (decoded.kind === "spec") {
        decodedSpecs[i] = decoded.spec;
      }
    }
  }
  if (corruptedCommands.length > 0) {
    return {
      text: formatCorruptedArrayError({
        header: "Validation failed",
        toolName: "run_checks",
        items: corruptedCommands,
        fallbackAdvice: "immediately fall back to a single compound run_command call.",
      }),
      isError: true,
    };
  }

  const baseCwd = resolvePath(input.cwd || process.cwd());
  try {
    const st = await fs.stat(baseCwd);
    if (!st.isDirectory()) {
      return { text: `Error: cwd is not a directory: ${baseCwd}`, isError: true };
    }
  } catch {
    return { text: `Error: cwd does not exist: ${baseCwd}`, isError: true };
  }

  if (input.failFast !== undefined && typeof input.failFast !== "boolean") {
    return {
      text: "Error: 'failFast' must be a boolean.",
      isError: true,
    };
  }
  const failFast = input.failFast === true;

  const concurrency = clampInt(input.concurrency, 1, 8, 4);
  const defaultTimeoutSec = clampInt(input.timeoutSec, 1, MCP_CALL_BUDGET_SEC, 60);
  const outputMode = input.outputMode === "full" ? "full" : "compact";
  const maxChars = clampInt(input.maxChars, 500, DEFAULT_INLINE_MAX_BYTES, 8_000);
  const maxBytes = DEFAULT_INLINE_MAX_BYTES;

  const normalized: NormalizedCommand[] = [];
  for (let i = 0; i < rawCommands.length; i++) {
    const raw = rawCommands[i];
    const spec: CheckCommandSpec =
      decodedSpecs[i] ??
      (typeof raw === "string" ? { command: raw } : (raw as unknown as CheckCommandSpec));
    if (!spec || typeof spec.command !== "string" || !spec.command.trim()) {
      return {
        text: withValidationExample(
          `Error: commands[${i}] must contain a non-empty 'command' string.`,
          TOOL_VALIDATION_EXAMPLES.run_checks,
        ),
        isError: true,
      };
    }
    if (spec.cwd !== undefined && spec.cwd !== null && typeof spec.cwd !== "string") {
      return {
        text: `Error: commands[${i}].cwd must be a string path.`,
        isError: true,
      };
    }
    const trimmedSpecCwd = spec.cwd?.trim() || "";
    const cmdCwd = trimmedSpecCwd ? resolvePath(trimmedSpecCwd, baseCwd) : baseCwd;
    if (trimmedSpecCwd) {
      try {
        const st = await fs.stat(cmdCwd);
        if (!st.isDirectory()) {
          return {
            text: `Error: commands[${i}].cwd is not a directory: ${cmdCwd}`,
            isError: true,
          };
        }
      } catch {
        return {
          text: `Error: commands[${i}].cwd does not exist: ${cmdCwd}`,
          isError: true,
        };
      }
    }
    const cmdTimeoutSec = clampInt(
      spec.timeoutSec,
      1,
      MCP_CALL_BUDGET_SEC,
      defaultTimeoutSec,
    );
    normalized.push({
      index: i,
      name: (typeof spec.name === "string" ? spec.name.trim() : "") || `check-${i + 1}`,
      command: spec.command.trim(),
      cwd: cmdCwd,
      timeoutMs: cmdTimeoutSec * 1000,
    });
  }

  const safeBudgetMs =
    Number.isFinite(budgetMs) && budgetMs > 0
      ? Math.max(100, Math.trunc(budgetMs))
      : MCP_CALL_BUDGET_SEC * 1000;
  const wallStart = performance.now();
  const deadline = wallStart + safeBudgetMs;
  const abortController = failFast ? new AbortController() : null;
  const checkEnv = buildNonInteractiveCheckEnv();
  const outcomes = await mapWithConcurrency<NormalizedCommand, CheckRunOutcome>(
    normalized,
    concurrency,
    async (spec) => {
      if (abortController?.signal.aborted) {
        return { spec, result: null, passed: false, skippedByFailFast: true };
      }
      const remainingMs = deadline - performance.now();
      // exec-utils clamps timeouts to >=100ms plus kill grace; avoid starting doomed commands
      if (remainingMs < 100) return { spec, result: null, passed: false };
      const result = await runShellCommandAsync(spec.command, {
        cwd: spec.cwd,
        timeoutMs: Math.min(spec.timeoutMs, remainingMs),
        env: checkEnv,
        ...(abortController ? { signal: abortController.signal } : {}),
      });
      if (result.aborted) {
        return { spec, result, passed: false, cancelledByFailFast: true };
      }
      const passed = !result.error && !result.timedOut && result.exitCode === 0;
      if (!passed && abortController && !abortController.signal.aborted) {
        abortController.abort();
      }
      return { spec, result, passed };
    },
  );
  const wallMs = Math.round(performance.now() - wallStart);

  const passedCount = outcomes.filter((o) => o.passed).length;
  const skippedCount = outcomes.filter((o) => o.skippedByFailFast).length;
  const cancelledCount = outcomes.filter((o) => o.cancelledByFailFast).length;
  const notRunCount = outcomes.filter((o) => !o.result && !o.skippedByFailFast).length;
  const failedCount =
    outcomes.length - passedCount - skippedCount - cancelledCount - notRunCount;

  const counts = [`${passedCount}/${outcomes.length} passed`];
  if (failedCount > 0) counts.push(`${failedCount} failed`);
  if (cancelledCount > 0 && skippedCount > 0) {
    counts.push(`${cancelledCount} cancelled, ${skippedCount} skipped (failFast)`);
  } else if (cancelledCount > 0) {
    counts.push(`${cancelledCount} cancelled (failFast)`);
  } else if (skippedCount > 0) {
    counts.push(`${skippedCount} skipped (failFast)`);
  }
  if (notRunCount > 0) {
    counts.push(
      `${notRunCount} not run (call time budget of ${Math.round(safeBudgetMs / 1000)}s used up; run them in another call)`,
    );
  }
  const summaryHeader = `Checks: ${counts.join(", ")} (wall: ${wallMs}ms)`;

  const separator = "\n\n";
  const capCmdDisplay = (cmd: string, maxCmdChars: number, maxCmdBytes: number): string => {
    if (cmd.length <= maxCmdChars && Buffer.byteLength(cmd, "utf8") <= maxCmdBytes) {
      return cmd;
    }
    const charCap = Math.max(8, maxCmdChars - 3);
    const byteCap = Math.max(8, maxCmdBytes - 3);
    return `${sliceUtf8Bytes(sliceSafeChars(cmd, charCap), byteCap)}...`;
  };

  const flattenOneLineCmd = (cmd: string): string =>
    cmd.replace(/[\r\n\t]+/g, " ").trim();

  const sanitizeOneLineCmd = (cmd: string): string =>
    flattenOneLineCmd(cmd).replace(/`/g, "'");

  const MAX_CMD_ECHO_CHARS = 276;
  const MAX_CMD_ECHO_BYTES = 276;

  const formatNotRunBlock = (spec: NormalizedCommand, availChars: number): string => {
    const baseHeader = `## [NOT RUN] ${spec.name}`;
    const notRunBudgetTotal =
      failedCount > 0
        ? Math.min(availChars, Math.floor(availChars * 0.35))
        : availChars;
    const perNotRunShare = Math.floor(
      notRunBudgetTotal / Math.max(1, notRunCount),
    );
    const cmdRoom = perNotRunShare - baseHeader.length - 3; // "\n$ "
    if (cmdRoom < 16) {
      return baseHeader.length <= perNotRunShare || perNotRunShare < 16
        ? baseHeader
        : `${sliceSafeChars(baseHeader, perNotRunShare - 3)}...`;
    }
    const perNotRunCap = Math.min(180, cmdRoom);
    const shortCmd = capCmdDisplay(flattenOneLineCmd(spec.command), perNotRunCap, perNotRunCap);
    return `${baseHeader}\n$ ${shortCmd}`;
  };

  const formatCmdHeaderPrefix = (
    headerLine: string,
    cmd: string,
    blockCharShare: number,
    blockByteShare: number,
  ): string => {
    const singleLineCmd = flattenOneLineCmd(cmd);
    const fullPrefix = `${headerLine}\n$ ${singleLineCmd}\n`;
    const headerLineBytes = Buffer.byteLength(headerLine, "utf8");
    const fullPrefixBytes = Buffer.byteLength(fullPrefix, "utf8");
    const maxPrefixChars = Math.min(
      headerLine.length + 280,
      Math.max(headerLine.length + 24, Math.floor(blockCharShare * 0.35)),
    );
    const maxPrefixBytes = Math.min(
      headerLineBytes + 280,
      Math.max(headerLineBytes + 24, Math.floor(blockByteShare * 0.35)),
    );
    if (fullPrefix.length <= maxPrefixChars && fullPrefixBytes <= maxPrefixBytes) {
      return fullPrefix;
    }
    const remChars = blockCharShare - headerLine.length - 1;
    const remBytes = blockByteShare - headerLineBytes - 1;
    if (remChars < 48 || remBytes < 48) {
      return `${headerLine}\n`;
    }
    const maxCmdChars = Math.max(20, maxPrefixChars - headerLine.length - 4);
    const maxCmdBytes = Math.max(20, maxPrefixBytes - headerLineBytes - 4);
    const displayCmd = capCmdDisplay(singleLineCmd, maxCmdChars, maxCmdBytes);
    return `${headerLine}\n$ ${displayCmd}\n`;
  };

  const fullModeTip =
    '\nTip: omit outputMode (defaults to "compact") for pass/fail checks to preserve failure logs.';
  const fullModeTipBytes = Buffer.byteLength(fullModeTip, "utf8");
  const rawTotalOutputBytes = outcomes.reduce(
    (sum, o) =>
      sum +
      (o.result
        ? Buffer.byteLength(o.result.stdout, "utf8") +
          Buffer.byteLength(o.result.stderr, "utf8")
        : 0),
    0,
  );
  const allPassedCleanly =
    outcomes.length > 0 &&
    outcomes.every(
      (o) => o.passed && !o.skippedByFailFast && !o.cancelledByFailFast,
    );

  // Precompute normalized/prepared entries once so optional spill re-budgeting avoids redundant ANSI/folding passes.
  const fullPreparedEntries =
    outputMode === "full"
      ? outcomes.map(({ spec, result, passed, skippedByFailFast, cancelledByFailFast }) => {
          if (skippedByFailFast) {
            const headerLine = `- [SKIPPED] ${spec.name}`;
            const safeCmd = capCmdDisplay(sanitizeOneLineCmd(spec.command), 120, 120);
            const rawBody = "skipped (failFast)";
            const fullBlock = `${headerLine} (\`${safeCmd}\`): ${rawBody}`;
            return {
              notRun: false as const,
              isFailFastStop: true as const,
              spec,
              headerLine,
              fullPrefix: "",
              rawBody,
              fullBlock,
              charSize: fullBlock.length,
              byteSize: Buffer.byteLength(fullBlock, "utf8"),
            };
          }
          if (cancelledByFailFast && result) {
            const headerLine = `- [CANCELLED ${result.durationMs}ms] ${spec.name}`;
            const safeCmd = capCmdDisplay(sanitizeOneLineCmd(spec.command), 120, 120);
            const rawBody = "cancelled (failFast)";
            const fullBlock = `${headerLine} (\`${safeCmd}\`): ${rawBody}`;
            return {
              notRun: false as const,
              isFailFastStop: true as const,
              spec,
              headerLine,
              fullPrefix: "",
              rawBody,
              fullBlock,
              charSize: fullBlock.length,
              byteSize: Buffer.byteLength(fullBlock, "utf8"),
            };
          }
          if (!result) {
            return { notRun: true as const, spec };
          }
          const badge = result.error
            ? "ERROR"
            : result.timedOut
              ? "TIMEOUT"
              : passed
                ? "PASS"
                : `FAIL (${formatExitFailureLabel(result.exitCode, result.signal)})`;
          const headerLine = `## [${badge}] ${spec.name} (${result.durationMs}ms)`;
          const echoCmd = capCmdDisplay(
            flattenOneLineCmd(spec.command),
            MAX_CMD_ECHO_CHARS,
            MAX_CMD_ECHO_BYTES,
          );
          const fullPrefix = `${headerLine}\n$ ${echoCmd}\n`;
          const combined = [
            normalizeTerminalOutput(result.stdout),
            normalizeTerminalOutput(result.stderr),
          ]
            .filter(Boolean)
            .join("\n");
          const baseBody = result.error
            ? `spawn error: ${result.error}`
            : combined || "(no output)";
          const watchHint = result.timedOut ? detectWatchModeHint(spec.command) : null;
          const rawBody = watchHint ? `${baseBody}\n${watchHint}` : baseBody;
          const fullBlock = `${fullPrefix}${rawBody}`;
          return {
            notRun: false as const,
            isFailFastStop: false as const,
            spec,
            echoCmd,
            headerLine,
            fullPrefix,
            rawBody,
            fullBlock,
            charSize: fullBlock.length,
            byteSize: Buffer.byteLength(fullBlock, "utf8"),
          };
        })
      : null;

  const hasPassingOutputInFullMode =
    outputMode === "full" &&
    fullPreparedEntries !== null &&
    fullPreparedEntries.some(
      (entry, idx) =>
        Boolean(outcomes[idx]?.passed) &&
        !entry.notRun &&
        entry.rawBody !== "(no output)",
    );
  const cleanUsageTip = !allPassedCleanly
    ? null
    : outcomes.length === 1 && outputMode === "full" && hasPassingOutputInFullMode
      ? '\nTip: use run_command for 1 command or stdout probes; omit outputMode ("compact") for pass/fail checks.'
      : outcomes.length > 1 && outputMode === "full" && hasPassingOutputInFullMode
        ? '\nTip: omit outputMode (defaults to "compact") for pass/fail checks; reserve "full" for exit-0 warnings.'
        : outcomes.length === 1 && outputMode !== "full" && rawTotalOutputBytes <= 10_240
          ? '\nTip: for 1 lightweight command, prefer run_command; reserve run_checks for >=2 commands or >10KB noisy logs.'
          : null;
  const cleanTipBytes = cleanUsageTip ? Buffer.byteLength(cleanUsageTip, "utf8") : 0;

  interface CompactFailEntry {
    index: number;
    spec: NormalizedCommand;
    echoCmd: string;
    badgeLine: string;
    header: string;
    prepared: PreparedCompactCommandOutput;
    pass1Body: string;
    pass1Block: string;
    pass1Truncated: boolean;
  }

  let compactPassPrepared: CompactPassEntry[] | null = null;
  let compactFailPrepared: CompactFailEntry[] | null = null;
  if (outputMode !== "full") {
    compactPassPrepared = [];
    compactFailPrepared = [];
    for (let i = 0; i < outcomes.length; i++) {
      const { spec, result, passed, skippedByFailFast, cancelledByFailFast } = outcomes[i]!;
      if (skippedByFailFast) {
        const compactHeader = `- [SKIPPED] ${spec.name}`;
        const safeCmd = capCmdDisplay(sanitizeOneLineCmd(spec.command), 120, 120);
        const body = "skipped (failFast)";
        compactPassPrepared.push({
          index: i,
          compactHeader,
          body,
          fullBlock: `${compactHeader} (\`${safeCmd}\`): ${body}`,
          truncated: false,
        });
        continue;
      }
      if (cancelledByFailFast && result) {
        const compactHeader = `- [CANCELLED ${result.durationMs}ms] ${spec.name}`;
        const safeCmd = capCmdDisplay(sanitizeOneLineCmd(spec.command), 120, 120);
        const body = "cancelled (failFast)";
        compactPassPrepared.push({
          index: i,
          compactHeader,
          body,
          fullBlock: `${compactHeader} (\`${safeCmd}\`): ${body}`,
          truncated: false,
        });
        continue;
      }
      if (!result) continue;
      if (passed) {
        const preparedPass = prepareCompactCommandOutput({
          stdout: result.stdout,
          stderr: result.stderr,
          exitCode: result.exitCode,
          timedOut: result.timedOut,
          error: result.error,
        });
        const meta = renderPreparedCompactCommandOutput(preparedPass, 300);
        const compactHeader = `- [PASS ${result.durationMs}ms] ${spec.name}`;
        const safePassCmd = capCmdDisplay(sanitizeOneLineCmd(spec.command), 120, 120);
        const fullBlock = `${compactHeader} (\`${safePassCmd}\`): ${meta.text}`;
        const signalTag =
          preparedPass.passSignals && meta.text.endsWith(`[${preparedPass.passSignals}]`)
            ? `[${preparedPass.passSignals}]`
            : undefined;
        compactPassPrepared.push({
          index: i,
          compactHeader,
          body: meta.text,
          ...(signalTag ? { signalTag } : {}),
          fullBlock,
          truncated: meta.truncated,
        });
        continue;
      }

      const badge = result.error
        ? "ERROR"
        : result.timedOut
          ? "TIMEOUT"
          : `FAIL (${formatExitFailureLabel(result.exitCode, result.signal)})`;
      const badgeLine = `## [${badge} ${result.durationMs}ms] ${spec.name}`;
      const echoCmd = capCmdDisplay(
        flattenOneLineCmd(spec.command),
        MAX_CMD_ECHO_CHARS,
        MAX_CMD_ECHO_BYTES,
      );
      const header = `${badgeLine}\n$ ${echoCmd}\n`;

      // Prepare & fold ONCE per failing command to measure true folded size
      const rawPrepared = prepareCompactCommandOutput({
        stdout: result.stdout,
        stderr: result.stderr,
        exitCode: result.exitCode,
        signal: result.signal,
        timedOut: result.timedOut,
        error: result.error,
      });
      const watchHint = result.timedOut ? detectWatchModeHint(spec.command) : null;
      const prepared = watchHint
        ? { ...rawPrepared, bodyText: `${rawPrepared.bodyText}\n${watchHint}` }
        : rawPrepared;
      const pass1Ceiling = Math.max(maxChars, prepared.bodyText.length + 256);
      const pass1Meta = renderPreparedCompactCommandOutput(prepared, pass1Ceiling);
      compactFailPrepared.push({
        index: i,
        spec,
        echoCmd,
        badgeLine,
        header,
        prepared,
        pass1Body: pass1Meta.text,
        pass1Block: `${header}${pass1Meta.text}`,
        pass1Truncated: pass1Meta.truncated,
      });
    }
  }

  interface RenderedCheckOutput {
    text: string;
    truncated: boolean;
    bodyBudget: number;
    bodyByteBudget: number;
    hydrateState: {
      blocks: string[];
      failRendered: Array<{ entry: CompactFailEntry; body: string }>;
      targetMaxChars: number;
      targetMaxBytes: number;
    } | null;
  }

  const renderOutput = (
    targetMaxChars: number,
    targetMaxBytes: number,
  ): RenderedCheckOutput => {
    const bodyBudget = Math.max(0, targetMaxChars - summaryHeader.length - separator.length);
    const bodyByteBudget = Math.max(
      0,
      targetMaxBytes -
        Buffer.byteLength(summaryHeader, "utf8") -
        Buffer.byteLength(separator, "utf8"),
    );
    const totalSepChars = separator.length * Math.max(0, outcomes.length - 1);
    const totalSepBytes =
      Buffer.byteLength(separator, "utf8") * Math.max(0, outcomes.length - 1);
    const availChars = Math.max(0, bodyBudget - totalSepChars);
    const availBytes = Math.max(0, bodyByteBudget - totalSepBytes);

    let truncated = false;
    let fullModeTruncated = false;
    let blocks: string[];
    const failRendered: Array<{ entry: CompactFailEntry; body: string }> = [];

    if (outputMode === "full" && fullPreparedEntries) {
      // True water-filling in full mode (short/empty commands donate 100% of unused budget
      // to rich commands) combined with single-pass Head-Tail folding + header capping.
      const initialRawEntries = fullPreparedEntries.map((entry) => {
        if (entry.notRun) {
          const block = formatNotRunBlock(entry.spec, availChars);
          return {
            notRun: true as const,
            block,
            charSize: block.length,
            byteSize: Buffer.byteLength(block, "utf8"),
          };
        }
        return entry;
      });

      const initialRawChars = initialRawEntries.reduce((sum, e) => sum + e.charSize, 0);
      const initialRawBytes = initialRawEntries.reduce((sum, e) => sum + e.byteSize, 0);
      const needsFailFastCollapse =
        initialRawChars > availChars || initialRawBytes > availBytes;

      // Collapse verbose [SKIPPED]/[CANCELLED] command echoes BEFORE water-fill
      // budgeting when the batch overflows so they never starve [FAIL] diagnostics.
      const rawEntries = needsFailFastCollapse
        ? initialRawEntries.map((entry) => {
            if (!entry.notRun && entry.isFailFastStop) {
              const compactLine = `${entry.headerLine}: ${entry.rawBody}`;
              if (compactLine !== entry.fullBlock) {
                truncated = true;
              }
              return {
                ...entry,
                fullBlock: compactLine,
                charSize: compactLine.length,
                byteSize: Buffer.byteLength(compactLine, "utf8"),
              };
            }
            return entry;
          })
        : initialRawEntries;

      const totalRawFullChars = rawEntries.reduce((sum, e) => sum + e.charSize, 0);
      const totalRawFullBytes = rawEntries.reduce((sum, e) => sum + e.byteSize, 0);
      const willTruncateFull =
        totalRawFullChars > availChars || totalRawFullBytes > availBytes;
      const canReserveFullTip =
        willTruncateFull &&
        hasPassingOutputInFullMode &&
        bodyBudget >= 400 + fullModeTip.length &&
        bodyByteBudget >= 400 + fullModeTipBytes;
      const reserveTipChars = canReserveFullTip ? fullModeTip.length : 0;
      const reserveTipBytes = canReserveFullTip ? fullModeTipBytes : 0;

      const fullCharBudgets = computeWaterFillBudgets(
        rawEntries.map((e) => e.charSize),
        Math.max(0, availChars - reserveTipChars),
      );
      const fullByteBudgets = computeWaterFillBudgets(
        rawEntries.map((e) => e.byteSize),
        Math.max(0, availBytes - reserveTipBytes),
      );

      blocks = rawEntries.map((entry, idx) => {
        if (entry.notRun) return entry.block;
        const charShare = fullCharBudgets[idx] ?? 0;
        const byteShare = fullByteBudgets[idx] ?? 0;
        if (entry.charSize <= charShare && entry.byteSize <= byteShare) {
          return entry.fullBlock;
        }
        truncated = true;
        fullModeTruncated = true;
        if (entry.isFailFastStop) {
          const compactLine = `${entry.headerLine}: ${entry.rawBody}`;
          if (
            compactLine.length <= charShare &&
            Buffer.byteLength(compactLine, "utf8") <= byteShare
          ) {
            return compactLine;
          }
          return sliceUtf8Bytes(sliceSafeChars(compactLine, charShare), byteShare);
        }
        const prefix = formatCmdHeaderPrefix(
          entry.headerLine,
          entry.echoCmd,
          charShare,
          byteShare,
        );
        const allowedChars = Math.max(0, charShare - prefix.length);
        const allowedBytes = Math.max(
          0,
          byteShare - Buffer.byteLength(prefix, "utf8"),
        );
        let body = entry.rawBody;
        if (Buffer.byteLength(body, "utf8") > allowedBytes) {
          body = truncateHeadTailWithByteNotice(body, allowedBytes);
        }
        if (body.length > allowedChars) {
          body = truncateHeadTailWithNotice(body, allowedChars);
        }
        return `${prefix}${body}`;
      });
    } else {
      // Tiered budget pool + 2-pass water-filling (zero redundant ANSI/folding passes):
      // Fixed tier: PASS (concise 1-line summary <= 300 chars; yields budget if starving FAIL) + capped [NOT RUN]
      // Elastic tier: FAIL / ERROR / TIMEOUT commands water-fill the remaining char & UTF-8 byte budget
      blocks = new Array<string>(outcomes.length);
      const passEntries = compactPassPrepared ?? [];
      const failEntries = compactFailPrepared ?? [];
      let notRunChars = 0;
      let notRunBytes = 0;
      let passChars = 0;
      let passBytes = 0;

      for (let i = 0; i < outcomes.length; i++) {
        const { spec, result, skippedByFailFast } = outcomes[i]!;
        if (!result && !skippedByFailFast) {
          const block = formatNotRunBlock(spec, availChars);
          blocks[i] = block;
          notRunChars += block.length;
          notRunBytes += Buffer.byteLength(block, "utf8");
        }
      }

      for (const p of passEntries) {
        if (p.truncated) truncated = true;
        blocks[p.index] = p.fullBlock;
        passChars += p.fullBlock.length;
        passBytes += Buffer.byteLength(p.fullBlock, "utf8");
      }

      const availAfterNotRunChars = Math.max(0, availChars - notRunChars);
      const availAfterNotRunBytes = Math.max(0, availBytes - notRunBytes);

      if (failEntries.length > 0) {
        const rawFailPoolChars = Math.max(0, availAfterNotRunChars - passChars);
        const rawFailPoolBytes = Math.max(0, availAfterNotRunBytes - passBytes);

        // When verbose PASS summaries would starve FAIL output, shrink PASS summaries first
        // so FAIL blocks ALWAYS keep up to 60% of available pool (never starved by long PASS names).
        if (passEntries.length > 0) {
          const totalFailDemandChars = failEntries.reduce(
            (sum, f) => sum + f.pass1Block.length,
            0,
          );
          const totalFailDemandBytes = failEntries.reduce(
            (sum, f) => sum + Buffer.byteLength(f.pass1Block, "utf8"),
            0,
          );
          const maxFailCeilingChars = Math.floor(availAfterNotRunChars * 0.85);
          const maxFailCeilingBytes = Math.floor(availAfterNotRunBytes * 0.85);
          const failFloorChars = Math.min(
            maxFailCeilingChars,
            Math.max(
              failEntries.reduce(
                (sum, f) =>
                  sum + Math.min(f.header.length, 120) + Math.min(f.pass1Body.length, 160),
                0,
              ),
              Math.floor(availAfterNotRunChars * 0.6),
            ),
          );
          const failFloorBytes = Math.min(
            maxFailCeilingBytes,
            Math.max(
              failEntries.reduce(
                (sum, f) =>
                  sum +
                  Math.min(Buffer.byteLength(f.header, "utf8"), 120) +
                  Math.min(Buffer.byteLength(f.pass1Body, "utf8"), 160),
                0,
              ),
              Math.floor(availAfterNotRunBytes * 0.6),
            ),
          );
          const desiredFailChars = Math.min(totalFailDemandChars, failFloorChars);
          const desiredFailBytes = Math.min(totalFailDemandBytes, failFloorBytes);

          if (rawFailPoolChars < desiredFailChars || rawFailPoolBytes < desiredFailBytes) {
            const passPoolChars = Math.max(
              0,
              availAfterNotRunChars - Math.max(rawFailPoolChars, desiredFailChars),
            );
            const passPoolBytes = Math.max(
              0,
              availAfterNotRunBytes - Math.max(rawFailPoolBytes, desiredFailBytes),
            );
            const passShrink = shrinkPassBlocks(
              passEntries,
              passPoolChars,
              passPoolBytes,
              blocks,
            );
            passChars = passShrink.passChars;
            passBytes = passShrink.passBytes;
            if (passShrink.truncated) truncated = true;
          }
        }

        const failPoolChars = Math.max(0, availAfterNotRunChars - passChars);
        const failPoolBytes = Math.max(0, availAfterNotRunBytes - passBytes);

        const charBlockBudgets = computeWaterFillBudgets(
          failEntries.map((entry) => entry.pass1Block.length),
          failPoolChars,
        );
        const byteBlockBudgets = computeWaterFillBudgets(
          failEntries.map((entry) => Buffer.byteLength(entry.pass1Block, "utf8")),
          failPoolBytes,
        );

        for (let j = 0; j < failEntries.length; j++) {
          const entry = failEntries[j]!;
          if (entry.pass1Truncated) truncated = true;
          const blockCharBudget = charBlockBudgets[j] ?? 0;
          const blockByteBudget = byteBlockBudgets[j] ?? 0;
          if (
            entry.pass1Block.length <= blockCharBudget &&
            Buffer.byteLength(entry.pass1Block, "utf8") <= blockByteBudget
          ) {
            blocks[entry.index] = entry.pass1Block;
            failRendered.push({ entry, body: entry.pass1Body });
            continue;
          }
          const pass1BodyBytes = Buffer.byteLength(entry.pass1Body, "utf8");

          const effectiveHeader = formatCmdHeaderPrefix(
            entry.badgeLine,
            entry.echoCmd,
            blockCharBudget,
            blockByteBudget,
          );
          const headerChars = effectiveHeader.length;
          const headerBytes = Buffer.byteLength(effectiveHeader, "utf8");
          const allowedBodyChars = Math.max(0, blockCharBudget - headerChars);
          const allowedBodyBytes = Math.max(0, blockByteBudget - headerBytes);

          if (
            entry.pass1Body.length <= allowedBodyChars &&
            pass1BodyBytes <= allowedBodyBytes
          ) {
            blocks[entry.index] = `${effectiveHeader}${entry.pass1Body}`;
            failRendered.push({ entry, body: entry.pass1Body });
            continue;
          }

          truncated = true;
          const bytesPerChar = pass1BodyBytes / Math.max(1, entry.pass1Body.length);
          let targetChars = Math.min(
            allowedBodyChars,
            Math.floor(allowedBodyBytes / Math.max(1, bytesPerChar)),
          );
          let compactedBody =
            targetChars > 0
              ? renderPreparedCompactCommandOutput(entry.prepared, targetChars).text
              : "";

          // Converge char cap using actual compactedBody.length so dense CJK tails
          // converge in 1-2 iterations instead of stalling on diluted average density.
          for (let iter = 0; iter < 4 && targetChars > 1; iter++) {
            const curBytes = Buffer.byteLength(compactedBody, "utf8");
            if (curBytes <= allowedBodyBytes) break;
            const basisChars = Math.min(targetChars, compactedBody.length);
            if (basisChars <= 1) {
              targetChars = 1;
              compactedBody = renderPreparedCompactCommandOutput(entry.prepared, 1).text;
              break;
            }
            targetChars = Math.max(
              1,
              Math.min(
                basisChars - 1,
                Math.floor(basisChars * (allowedBodyBytes / curBytes) * 0.98),
              ),
            );
            compactedBody = renderPreparedCompactCommandOutput(
              entry.prepared,
              targetChars,
            ).text;
          }

          if (Buffer.byteLength(compactedBody, "utf8") > allowedBodyBytes) {
            compactedBody = truncateHeadTailWithByteNotice(
              compactedBody,
              allowedBodyBytes,
            );
          }
          if (compactedBody.length > allowedBodyChars) {
            compactedBody = truncateHeadTailWithNotice(
              compactedBody,
              allowedBodyChars,
            );
          }

          blocks[entry.index] = `${effectiveHeader}${compactedBody}`;
          failRendered.push({ entry, body: compactedBody });
        }
      } else if (
        passEntries.length > 0 &&
        (passChars > availAfterNotRunChars || passBytes > availAfterNotRunBytes)
      ) {
        const passShrink = shrinkPassBlocks(
          passEntries,
          availAfterNotRunChars,
          availAfterNotRunBytes,
          blocks,
        );
        passChars = passShrink.passChars;
        passBytes = passShrink.passBytes;
        if (passShrink.truncated) truncated = true;
      }
    }

    const appendFullTip =
      outputMode === "full" &&
      fullModeTruncated &&
      hasPassingOutputInFullMode &&
      bodyBudget >= 400 + fullModeTip.length &&
      bodyByteBudget >= 400 + fullModeTipBytes;
    const nonEmptyBlocks = blocks.filter((b) => b.length > 0);
    const rawJoined = nonEmptyBlocks.join(separator);
    const fittedBlocks = fitSectionsToByteBudget(
      nonEmptyBlocks,
      appendFullTip ? Math.max(0, bodyBudget - fullModeTip.length) : bodyBudget,
      appendFullTip
        ? Math.max(0, bodyByteBudget - fullModeTipBytes)
        : bodyByteBudget,
      separator,
      "head-tail",
    );
    if (fittedBlocks !== rawJoined) truncated = true;
    let assembled = `${summaryHeader}${separator}${fittedBlocks}`;
    if (
      appendFullTip &&
      assembled.length + fullModeTip.length <= targetMaxChars &&
      Buffer.byteLength(assembled, "utf8") + fullModeTipBytes <= targetMaxBytes
    ) {
      assembled = `${assembled}${fullModeTip}`;
    } else if (
      cleanUsageTip !== null &&
      !truncated &&
      bodyBudget >= 400 + cleanUsageTip.length &&
      bodyByteBudget >= 400 + cleanTipBytes &&
      assembled.length + cleanUsageTip.length <= targetMaxChars &&
      Buffer.byteLength(assembled, "utf8") + cleanTipBytes <= targetMaxBytes
    ) {
      assembled = `${assembled}${cleanUsageTip}`;
    }
    let text = truncateWithNotice(assembled, targetMaxChars);
    if (text !== assembled) truncated = true;
    const byteCapped = truncateWithByteNotice(text, targetMaxBytes);
    if (byteCapped !== text) truncated = true;
    text = byteCapped;
    if (text.length > targetMaxChars) {
      const charClamped = truncateWithNotice(text, targetMaxChars);
      if (charClamped !== text) truncated = true;
      text = charClamped;
    }
    if (Buffer.byteLength(text, "utf8") > targetMaxBytes) {
      const hardByteClamped = sliceUtf8Bytes(text, targetMaxBytes);
      if (hardByteClamped !== text) truncated = true;
      text = hardByteClamped;
    }
    return {
      text,
      truncated,
      bodyBudget,
      bodyByteBudget,
      hydrateState:
        outputMode !== "full" &&
        failRendered.length > 0 &&
        fittedBlocks === rawJoined &&
        text === assembled
          ? { blocks, failRendered, targetMaxChars, targetMaxBytes }
          : null,
    };
  };

  // Inline error-context hydration runs AT MOST ONCE on the final chosen render (never twice
  // during spill re-render), strictly using leftover budget >= 140 chars & >= 140 UTF-8 bytes
  // after all failure blocks and spill footers so diagnostics are never evicted.
  const applyErrorHydration = (rendered: RenderedCheckOutput): string => {
    const state = rendered.hydrateState;
    if (!state) return rendered.text;
    let remainingChars = state.targetMaxChars - rendered.text.length;
    let remainingBytes =
      state.targetMaxBytes - Buffer.byteLength(rendered.text, "utf8");
    if (remainingChars < 140 || remainingBytes < 140) return rendered.text;

    const blocksCopy = [...state.blocks];
    let anyHydrated = false;
    for (let k = 0; k < state.failRendered.length; k++) {
      if (remainingChars < 140 || remainingBytes < 140) break;
      const { entry, body } = state.failRendered[k]!;
      const remainingFails = state.failRendered.length - k;
      const charCap =
        remainingFails > 1
          ? Math.min(
              remainingChars - 1,
              Math.max(360, Math.floor((remainingChars - 1) / remainingFails)),
            )
          : remainingChars - 1;
      const byteCap =
        remainingFails > 1
          ? Math.min(
              remainingBytes - 1,
              Math.max(360, Math.floor((remainingBytes - 1) / remainingFails)),
            )
          : remainingBytes - 1;
      const hydrated = hydrateErrorContext(body, {
        cwd: entry.spec.cwd || baseCwd,
        maxExtraChars: charCap,
        maxExtraBytes: byteCap,
      });
      if (!hydrated) continue;
      const addChars = 1 + hydrated.length;
      const addBytes = 1 + Buffer.byteLength(hydrated, "utf8");
      if (addChars <= remainingChars && addBytes <= remainingBytes) {
        blocksCopy[entry.index] = `${blocksCopy[entry.index]}\n${hydrated}`;
        remainingChars -= addChars;
        remainingBytes -= addBytes;
        anyHydrated = true;
      }
    }

    if (!anyHydrated) return rendered.text;
    const candidate = `${summaryHeader}${separator}${blocksCopy.filter((b) => b.length > 0).join(separator)}`;
    if (
      candidate.length <= state.targetMaxChars &&
      Buffer.byteLength(candidate, "utf8") <= state.targetMaxBytes
    ) {
      return candidate;
    }
    return rendered.text;
  };

  const initial = renderOutput(maxChars, maxBytes);
  if (initial.truncated) {
    const spillContent = buildRunChecksSpillContent(summaryHeader, outcomes);
    const reservation = reserveSpill({
      tool: "run_checks",
      rawContent: spillContent,
      totalMaxChars: maxChars,
      totalMaxBytes: maxBytes,
      availableBodyChars: initial.bodyBudget,
      availableBodyBytes: initial.bodyByteBudget,
    });
    if (reservation) {
      const footer = reservation.commit();
      if (footer) {
        const reduced = renderOutput(
          maxChars - reservation.footerChars,
          maxBytes - reservation.footerBytes,
        );
        const hydratedReduced = applyErrorHydration(reduced);
        const withFooter = `${hydratedReduced}${footer}`;
        if (
          withFooter.length <= maxChars &&
          Buffer.byteLength(withFooter, "utf8") <= maxBytes
        ) {
          return { text: withFooter, isError: false };
        }
      }
    }
  }

  return { text: applyErrorHydration(initial), isError: false };
}

function buildRunChecksSpillContent(
  summaryHeader: string,
  outcomes: CheckRunOutcome[],
): string {
  const sections: string[] = [summaryHeader];
  for (const { spec, result, passed, skippedByFailFast, cancelledByFailFast } of outcomes) {
    if (skippedByFailFast) {
      sections.push(`- [SKIPPED] ${spec.name} (\`${spec.command}\`): skipped (failFast)`);
      continue;
    }
    if (cancelledByFailFast && result) {
      sections.push(
        `- [CANCELLED ${result.durationMs}ms] ${spec.name} (\`${spec.command}\`): cancelled (failFast)`,
      );
      continue;
    }
    if (!result) {
      sections.push(`## [NOT RUN] ${spec.name}\n$ ${spec.command}`);
      continue;
    }
    const badge = result.error
      ? "ERROR"
      : result.timedOut
        ? "TIMEOUT"
        : passed
          ? "PASS"
          : `FAIL (${formatExitFailureLabel(result.exitCode, result.signal)})`;
    const headerLine = `## [${badge} ${result.durationMs}ms] ${spec.name}\n$ ${spec.command}`;
    if (result.error) {
      sections.push(`${headerLine}\nspawn error: ${result.error}`);
      continue;
    }
    const out = normalizeTerminalOutput(result.stdout);
    const err = normalizeTerminalOutput(result.stderr);
    const combined = [out, err].filter(Boolean).join("\n");
    const body = result.timedOut
      ? combined
        ? `TIMED OUT\n${combined}`
        : "TIMED OUT (no output)"
      : combined || "(no output)";
    sections.push(`${headerLine}\n${body}`);
  }
  return `${sections.join("\n\n")}\n`;
}

function clampInt(val: unknown, min: number, max: number, fallback: number): number {
  if (typeof val !== "number" && typeof val !== "string") return fallback;
  if (typeof val === "string" && val.trim() === "") return fallback;
  const num = Number(val);
  if (!Number.isFinite(num)) return fallback;
  return Math.max(min, Math.min(max, Math.trunc(num)));
}

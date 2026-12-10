import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import { PassThrough } from "node:stream";
import { pathToFileURL } from "node:url";
import { after, before, describe, it } from "node:test";
import { MAX_FRAME_BYTES, McpStdioServer } from "../src/protocol/mcp.js";
import { createAgyFastServer } from "../src/mcp-server-core.js";
import {
  inferCwdFromAllAbsoluteToolArgs,
  isExplicitAbsoluteOrHomePath,
} from "../src/utils/mcp-cwd.js";

const MCP_SERVER_SCRIPT = path.resolve(process.cwd(), "dist", "mcp-server.mjs");

function buildCleanServerEnv(
  extraEnv: Record<string, string | undefined> = {},
): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env };
  delete env.ANTIGRAVITY_LS_VERSION;
  delete env.ANTIGRAVITY_APP_DATA_DIR;
  delete env.AGY_FAST_HOST;
  delete env.AGY_FAST_EDITS_FORMAT;
  delete env.AGY_FAST_SCHEMA_COMPAT;
  delete env.AGY_FAST_TOOLS;
  delete env.AGY_FAST_CACHE_DIR;
  delete env.PLUGIN_ROOT;
  delete env.AGY_PLUGIN_ROOT;
  delete env.NODE_USE_ENV_PROXY;
  for (const [k, v] of Object.entries(extraEnv)) {
    if (v === undefined) delete env[k];
    else env[k] = v;
  }
  return env;
}

function sendMessagesToServer(
  rawChunks: Array<string | Buffer>,
  extraEnv: Record<string, string | undefined> = {},
  extraArgs: string[] = [],
): Promise<{ code: number | null; stdout: string; stderr: string }> {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [MCP_SERVER_SCRIPT, ...extraArgs], {
      stdio: ["pipe", "pipe", "pipe"],
      windowsHide: true,
      env: buildCleanServerEnv(extraEnv),
    });
    let stdout = "";
    let stderr = "";
    const timer = setTimeout(() => {
      child.kill("SIGKILL");
      reject(new Error("MCP server test timed out"));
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

    (async () => {
      for (const chunk of rawChunks) {
        child.stdin.write(chunk);
        await new Promise((r) => setTimeout(r, 10));
      }
      child.stdin.end();
    })();
  });
}

function hasDisallowedSchemaKeyword(obj: unknown): boolean {
  if (!obj || typeof obj !== "object") return false;
  if (Array.isArray(obj)) return obj.some(hasDisallowedSchemaKeyword);
  for (const [k, v] of Object.entries(obj)) {
    if (k === "oneOf" || k === "anyOf" || k === "allOf") return true;
    if (hasDisallowedSchemaKeyword(v)) return true;
  }
  return false;
}

describe("MCP Stdio Server end-to-end", () => {
  let tmpDir: string;

  before(async () => {
    tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "agy-fast-mcp-"));
    await fs.writeFile(
      path.join(tmpDir, "demo.ts"),
      "export function greet(name: string) {\n  return `hi ${name}`;\n}\n",
      "utf8",
    );
  });

  after(async () => {
    await fs.rm(tmpDir, { recursive: true, force: true });
  });

  it("handles initialize, notifications, ping, tools/list, and all 5 tools over stdio", async () => {
    const msgs = [
      {
        jsonrpc: "2.0",
        id: 1,
        method: "initialize",
        params: {
          protocolVersion: "2025-03-26",
          capabilities: {},
          clientInfo: { name: "test", version: "1.0" },
        },
      },
      { jsonrpc: "2.0", method: "notifications/initialized" },
      { jsonrpc: "2.0", id: 2, method: "ping" },
      { jsonrpc: "2.0", id: 3, method: "tools/list" },
      {
        jsonrpc: "2.0",
        id: 4,
        method: "tools/call",
        params: {
          name: "batch_search",
          arguments: {
            cwd: tmpDir,
            queries: [{ type: "text", pattern: "greet" }],
          },
        },
      },
      {
        jsonrpc: "2.0",
        id: 5,
        method: "tools/call",
        params: {
          name: "read_slices",
          arguments: {
            cwd: tmpDir,
            outlines: ["demo.ts"],
            slices: [{ path: "demo.ts", ranges: [[1, 3]] }],
          },
        },
      },
      {
        jsonrpc: "2.0",
        id: 6,
        method: "tools/call",
        params: {
          name: "apply_edits",
          arguments: {
            cwd: tmpDir,
            edits: [
              {
                path: "demo.ts",
                hunks: [{ target: "hi ${name}", replacement: "hello ${name}" }],
              },
            ],
          },
        },
      },
      {
        jsonrpc: "2.0",
        id: 7,
        method: "tools/call",
        params: {
          name: "run_checks",
          arguments: {
            cwd: tmpDir,
            commands: [
              {
                name: "ok",
                command: `${JSON.stringify(process.execPath)} -e "console.log('ok')"`,
              },
            ],
          },
        },
      },
      {
        jsonrpc: "2.0",
        id: 8,
        method: "tools/call",
        params: {
          name: "quick_outline",
          arguments: {
            cwd: tmpDir,
            paths: ["demo.ts"],
          },
        },
      },
    ];

    const res = await sendMessagesToServer(
      msgs.map((m) => `${JSON.stringify(m)}\n`),
    );

    assert.equal(res.code, 0);
    assert.equal(res.stderr, "");

    const responses = res.stdout
      .trim()
      .split("\n")
      .map((l) => JSON.parse(l));
    // Notification must not emit a response -> 8 responses for ids 1..8
    assert.equal(responses.length, 8);

    const byId = new Map<number, Record<string, unknown>>(
      responses.map((r) => [r.id as number, r]),
    );

    const init = byId.get(1)?.result as {
      protocolVersion: string;
      serverInfo: { name: string };
    };
    assert.equal(init.protocolVersion, "2025-03-26");
    assert.equal(init.serverInfo.name, "agy-fast");

    assert.deepEqual(byId.get(2)?.result, {});

    const toolList = (
      byId.get(3)?.result as {
        tools: Array<{ name: string; inputSchema: unknown }>;
      }
    ).tools;
    assert.deepEqual(
      toolList.map((t) => t.name),
      ["batch_search", "apply_edits", "read_slices", "quick_outline", "run_checks"],
    );
    // Default (unknown/third-party host) uses token-saving native array schema
    const applySchema = toolList.find((t) => t.name === "apply_edits")?.inputSchema as {
      properties: { edits: { type: string } };
    };
    assert.equal(applySchema.properties.edits.type, "array");
    // Ensure schemas avoid oneOf/anyOf/allOf for maximum client compatibility
    for (const tool of toolList) {
      assert.equal(
        hasDisallowedSchemaKeyword(tool.inputSchema),
        false,
        `Tool ${tool.name} schema should not contain oneOf/anyOf/allOf`,
      );
    }

    const searchText = (
      byId.get(4)?.result as { content: Array<{ text: string }> }
    ).content[0]?.text;
    assert.match(searchText ?? "", /demo\.ts/);

    const sliceText = (
      byId.get(5)?.result as { content: Array<{ text: string }> }
    ).content[0]?.text;
    assert.match(sliceText ?? "", /\[function\] greet/);

    const editText = (
      byId.get(6)?.result as { content: Array<{ text: string }> }
    ).content[0]?.text;
    assert.match(editText ?? "", /Applied edits to 1 file/);
    assert.match(await fs.readFile(path.join(tmpDir, "demo.ts"), "utf8"), /hello \$\{name\}/);

    const checkText = (
      byId.get(7)?.result as { content: Array<{ text: string }> }
    ).content[0]?.text;
    assert.match(checkText ?? "", /Checks: 1\/1 passed/);

    const outlineText = (
      byId.get(8)?.result as { content: Array<{ text: string }> }
    ).content[0]?.text;
    assert.match(outlineText ?? "", /## Outline: demo\.ts/);
    assert.match(outlineText ?? "", /\[function\] greet/);
  });

  it("adapts apply_edits inputSchema dynamically by Antigravity surface/version and honors overrides", async () => {
    const probeSchema = async (
      clientInfo: { name: string; version: string },
      extraEnv: Record<string, string | undefined> = {},
    ) => {
      const res = await sendMessagesToServer(
        [
          JSON.stringify({
            jsonrpc: "2.0",
            id: 1,
            method: "initialize",
            params: { protocolVersion: "2025-03-26", capabilities: {}, clientInfo },
          }) + "\n",
          JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/list" }) + "\n",
        ],
        extraEnv,
      );
      assert.equal(res.code, 0);
      assert.equal(res.stderr, "");
      const lines = res.stdout.trim().split("\n").map((l) => JSON.parse(l));
      const tools = lines.find((l) => l.id === 2)?.result?.tools as Array<{
        name: string;
        inputSchema: { properties: { edits: { type: string } } };
      }>;
      for (const tool of tools) {
        assert.equal(hasDisallowedSchemaKeyword(tool.inputSchema), false);
      }
      return tools.find((t) => t.name === "apply_edits")!.inputSchema.properties.edits.type;
    };

    // Pre-eager Antigravity CLI 1.5.0-1.5.7 switches edits schema to "string" (via clientInfo or LS env)
    assert.equal(await probeSchema({ name: "antigravity-cli", version: "1.5.7" }), "string");
    assert.equal(
      await probeSchema({ name: "mcp-client", version: "1.0.0" }, { ANTIGRAVITY_LS_VERSION: "cli-1.5.6" }),
      "string",
    );
    assert.equal(
      await probeSchema({ name: "antigravity-cli", version: "1.5.7.4" }),
      "string",
    );

    // Eager-capable CLI >=1.5.8, Desktop 2.0, IDE, older CLI <1.5.0, and third-party clients keep token-saving "array" schema
    assert.equal(await probeSchema({ name: "antigravity-cli", version: "1.5.8" }), "array");
    assert.equal(await probeSchema({ name: "antigravity-cli", version: "1.5.13" }), "array");
    assert.equal(
      await probeSchema({ name: "mcp-client", version: "1.0.0" }, { ANTIGRAVITY_LS_VERSION: "cli-1.5.13" }),
      "array",
    );
    assert.equal(await probeSchema({ name: "Antigravity 2.0", version: "2.34.0" }), "array");
    assert.equal(await probeSchema({ name: "antigravity-ide", version: "2.7.0" }), "array");
    assert.equal(await probeSchema({ name: "antigravity-cli", version: "1.4.9" }), "array");
    // Third-party clients launched inside a pre-eager agy shell must NOT inherit ambient CLI LS version
    assert.equal(
      await probeSchema({ name: "claude-code", version: "1.5.7" }, { ANTIGRAVITY_LS_VERSION: "cli-1.5.7" }),
      "array",
    );
    assert.equal(
      await probeSchema({ name: "cursor", version: "0.49.0" }, { ANTIGRAVITY_LS_VERSION: "cli-1.5.7" }),
      "array",
    );

    // Explicit AGY_FAST_EDITS_FORMAT override works in both directions
    assert.equal(
      await probeSchema(
        { name: "antigravity-cli", version: "1.5.7" },
        { AGY_FAST_EDITS_FORMAT: "array" },
      ),
      "array",
    );
    assert.equal(
      await probeSchema(
        { name: "antigravity-cli", version: "1.5.13" },
        { AGY_FAST_EDITS_FORMAT: "string" },
      ),
      "string",
    );
    assert.equal(
      await probeSchema(
        { name: "antigravity-ide", version: "2.7.0" },
        { AGY_FAST_EDITS_FORMAT: "string" },
      ),
      "string",
    );
  });

  it("keeps every serialized tools/list entry <= 1280 UTF-8 bytes in both array and string modes", async () => {
    const MAX_TOOL_SCHEMA_BYTES = 1280;
    for (const mode of ["array", "string"] as const) {
      const res = await sendMessagesToServer(
        [
          JSON.stringify({
            jsonrpc: "2.0",
            id: 1,
            method: "initialize",
            params: {
              protocolVersion: "2025-03-26",
              capabilities: {},
              clientInfo: { name: "test", version: "1.0.0" },
            },
          }) + "\n",
          JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/list" }) + "\n",
        ],
        { AGY_FAST_EDITS_FORMAT: mode },
      );
      assert.equal(res.code, 0);
      assert.equal(res.stderr, "");
      const lines = res.stdout.trim().split("\n").map((l) => JSON.parse(l));
      const tools = lines.find((l) => l.id === 2)?.result?.tools as Array<{
        name: string;
        description: string;
        inputSchema: Record<string, unknown>;
      }>;
      assert.equal(tools.length, 5);
      for (const tool of tools) {
        const bytes = Buffer.byteLength(JSON.stringify(tool), "utf8");
        assert.ok(
          bytes <= MAX_TOOL_SCHEMA_BYTES,
          `tool ${tool.name} (${mode} mode) is ${bytes} UTF-8 bytes, exceeding ${MAX_TOOL_SCHEMA_BYTES}B budget`,
        );
      }
      const batchSearchTool = tools.find((t) => t.name === "batch_search")!;
      assert.match(batchSearchTool.description, /lockfiles/i);
      assert.match(batchSearchTool.description, /\*\.map/);
      const batchQueryProps = (
        batchSearchTool.inputSchema as {
          properties?: { queries?: { items?: { properties?: Record<string, unknown> } } };
        }
      ).properties?.queries?.items?.properties;
      assert.deepEqual(
        batchQueryProps?.contextLines,
        { type: "integer", minimum: 0, maximum: 20 },
        `batch_search (${mode} mode) must expose contextLines maximum 20 within <= 1280B budget`,
      );
      const applyTool = tools.find((t) => t.name === "apply_edits")!;
      assert.match(applyTool.description, /One edits entry per file/);
      assert.match(applyTool.description, /Omit line bounds for a unique target/);
      assert.match(applyTool.description, /CI=1/);
      assert.doesNotMatch(applyTool.description, /CI=0/);
      assert.deepEqual(
        (applyTool.inputSchema as { properties?: Record<string, unknown> }).properties?.diff,
        { type: "boolean" },
        `apply_edits (${mode} mode) must expose optional boolean 'diff' within <= 1280B budget`,
      );
      if (mode === "array") {
        assert.doesNotMatch(
          applyTool.description,
          /JSON array string/i,
          "array-mode apply_edits must not bait strict JSON Schema hosts into sending stringified edits",
        );
      }
      const runChecksTool = tools.find((t) => t.name === "run_checks")!;
      assert.match(runChecksTool.description, /1-line pass summary/i);
      assert.match(runChecksTool.description, /failFast/i);
      assert.match(runChecksTool.description, /CI=1/);
      assert.match(runChecksTool.description, /empty CI=/);
      assert.doesNotMatch(runChecksTool.description, /CI=0/);
      assert.doesNotMatch(runChecksTool.description, /hides pass logs/i);
      assert.deepEqual(
        (runChecksTool.inputSchema as { properties?: Record<string, unknown> }).properties
          ?.failFast,
        { type: "boolean" },
        `run_checks (${mode} mode) must expose optional boolean 'failFast' within <= 1280B budget`,
      );
      const quickOutlineTool = tools.find((t) => t.name === "quick_outline")!;
      assert.match(quickOutlineTool.description, /5-8/);
      assert.doesNotMatch(quickOutlineTool.description, /10-20/);
      assert.deepEqual(
        (quickOutlineTool.inputSchema as { properties?: Record<string, unknown> }).properties?.mode,
        { type: "string", enum: ["outline", "skeleton"] },
        `quick_outline (${mode} mode) must expose mode enum within <= 1280B budget`,
      );
      const readSlicesTool = tools.find((t) => t.name === "read_slices")!;
      assert.match(readSlicesTool.description, /5-8/);
      assert.doesNotMatch(readSlicesTool.description, /10-20/);
      assert.deepEqual(batchQueryProps?.enclosing, { type: "boolean" });
      assert.deepEqual(
        (batchQueryProps?.type as { enum?: string[] } | undefined)?.enum,
        ["text", "regex", "glob", "fuzzy", "git", "symbol", "related"],
      );
    }
  });

  it("resolves tool paths against the client's workspace root instead of its own cwd", async () => {
    const msgs = [
      {
        jsonrpc: "2.0",
        id: 1,
        method: "initialize",
        params: {
          protocolVersion: "2025-11-25",
          capabilities: { roots: { listChanged: true } },
          clientInfo: { name: "test", version: "1.0" },
        },
      },
      { jsonrpc: "2.0", method: "notifications/initialized" },
      // Sent before the roots answer: the call must wait for it.
      {
        jsonrpc: "2.0",
        id: 2,
        method: "tools/call",
        params: { name: "read_slices", arguments: { outlines: ["demo.ts"] } },
      },
      {
        jsonrpc: "2.0",
        id: "agy-fast-roots-1",
        result: { roots: [{ uri: pathToFileURL(tmpDir).href }] },
      },
    ];

    const res = await sendMessagesToServer(msgs.map((m) => `${JSON.stringify(m)}\n`));
    assert.equal(res.code, 0);
    assert.equal(res.stderr, "");
    const lines = res.stdout.trim().split("\n").map((l) => JSON.parse(l));
    assert.deepEqual(
      lines.find((l) => l.method === "roots/list"),
      { jsonrpc: "2.0", id: "agy-fast-roots-1", method: "roots/list" },
    );
    const call = lines.find((l) => l.id === 2);
    assert.equal(call.result.isError, false);
    assert.match(call.result.content[0].text, /greet/);
    // The roots answer is consumed, not treated as an invalid request.
    assert.equal(lines.filter((l) => l.error).length, 0);
    // initialize response is emitted before the server-initiated roots/list request.
    const initIdx = lines.findIndex((l) => l.id === 1);
    const rootsIdx = lines.findIndex((l) => l.method === "roots/list");
    assert.ok(initIdx !== -1 && rootsIdx !== -1 && initIdx < rootsIdx);

    // Startup handshake (initialize -> notifications/initialized -> tools/list) must be strictly
    // unidirectional (0 server-initiated roots/list frames) so it cannot wedge client Connect().
    const handshakeRes = await sendMessagesToServer(
      [
        {
          jsonrpc: "2.0",
          id: 1,
          method: "initialize",
          params: {
            protocolVersion: "2025-11-25",
            capabilities: { roots: { listChanged: true } },
            clientInfo: { name: "test", version: "1.0" },
          },
        },
        { jsonrpc: "2.0", method: "notifications/initialized" },
        { jsonrpc: "2.0", id: 2, method: "tools/list" },
        // Explicit absolute cwd also skips lazy roots/list completely
        {
          jsonrpc: "2.0",
          id: 3,
          method: "tools/call",
          params: { name: "read_slices", arguments: { cwd: tmpDir, outlines: ["demo.ts"] } },
        },
      ].map((m) => `${JSON.stringify(m)}\n`),
    );
    assert.equal(handshakeRes.code, 0);
    assert.equal(handshakeRes.stderr, "");
    const handshakeLines = handshakeRes.stdout.trim().split("\n").map((l) => JSON.parse(l));
    assert.equal(handshakeLines.filter((l) => l.method === "roots/list").length, 0);
    const hsCall = handshakeLines.find((l) => l.id === 3);
    assert.equal(hsCall?.result?.isError, false);
    assert.match(hsCall?.result?.content?.[0]?.text ?? "", /greet/);

    // Relative cwd resolves against the lazily fetched workspace root without mutating process.cwd().
    const subDir = path.join(tmpDir, "sub-root-check");
    await fs.mkdir(subDir, { recursive: true });
    await fs.writeFile(path.join(subDir, "nested.ts"), "export function nestedFn() { return 42; }\n", "utf8");
    const relRes = await sendMessagesToServer(
      [
        {
          jsonrpc: "2.0",
          id: 1,
          method: "initialize",
          params: {
            protocolVersion: "2025-11-25",
            capabilities: { roots: { listChanged: true } },
            clientInfo: { name: "test", version: "1.0" },
          },
        },
        { jsonrpc: "2.0", method: "notifications/initialized" },
        {
          jsonrpc: "2.0",
          id: 2,
          method: "tools/call",
          params: { name: "read_slices", arguments: { cwd: "sub-root-check", outlines: ["nested.ts"] } },
        },
        {
          jsonrpc: "2.0",
          id: "agy-fast-roots-1",
          result: { roots: [{ uri: "file:///nonexistent-agy-fast-root-xyz" }, { uri: pathToFileURL(tmpDir).href }] },
        },
        {
          jsonrpc: "2.0",
          id: 3,
          method: "tools/call",
          params: { name: "quick_outline", arguments: { cwd: "sub-root-check", paths: ["nested.ts"] } },
        },
      ].map((m) => `${JSON.stringify(m)}\n`),
    );
    assert.equal(relRes.code, 0);
    assert.equal(relRes.stderr, "");
    const relLines = relRes.stdout.trim().split("\n").map((l) => JSON.parse(l));
    assert.equal(relLines.filter((l) => l.method === "roots/list").length, 1);
    const relCall = relLines.find((l) => l.id === 2);
    assert.equal(relCall.result.isError, false);
    assert.match(relCall.result.content[0].text, /nestedFn/);
    const relQuickCall = relLines.find((l) => l.id === 3);
    assert.equal(relQuickCall.result.isError, false);
    assert.match(relQuickCall.result.content[0].text, /nestedFn/);

    // Overlapped list_changed + out-of-order replies + malformed roots + unanswered roots must never deadlock or crash
    const otherRoot = await fs.mkdtemp(path.join(os.tmpdir(), "agy-fast-root2-"));
    try {
      await fs.writeFile(path.join(otherRoot, "root2.ts"), "export function fromRoot2() { return 2; }\n", "utf8");
      const overlapRes = await sendMessagesToServer(
        [
          {
            jsonrpc: "2.0",
            id: 1,
            method: "initialize",
            params: { protocolVersion: "2025-11-25", capabilities: { roots: { listChanged: true } } },
          },
          { jsonrpc: "2.0", method: "notifications/initialized" },
          {
            jsonrpc: "2.0",
            id: 2,
            method: "tools/call",
            params: { name: "read_slices", arguments: { outlines: ["root2.ts"] } },
          },
          { jsonrpc: "2.0", method: "notifications/roots/list_changed" },
          {
            jsonrpc: "2.0",
            id: 3,
            method: "tools/call",
            params: { name: "read_slices", arguments: { outlines: ["root2.ts"] } },
          },
          // Newer roots-2 arrives first, stale roots-1 arrives later (must not revert root or emit -32600)
          {
            jsonrpc: "2.0",
            id: "agy-fast-roots-2",
            result: { roots: [{ uri: pathToFileURL(otherRoot).href }] },
          },
          {
            jsonrpc: "2.0",
            id: "agy-fast-roots-1",
            result: { roots: [{ uri: pathToFileURL(tmpDir).href }] },
          },
        ].map((m) => `${JSON.stringify(m)}\n`),
      );
      assert.equal(overlapRes.code, 0);
      assert.equal(overlapRes.stderr, "");
      const ovLines = overlapRes.stdout.trim().split("\n").map((l) => JSON.parse(l));
      assert.equal(ovLines.filter((l) => l.error).length, 0);
      const ovCall = ovLines.find((l) => l.id === 3);
      assert.equal(ovCall?.result?.isError, false);
      assert.match(ovCall?.result?.content?.[0]?.text ?? "", /fromRoot2/);

      // Malformed/nonexistent/null roots and unanswered roots on EOF must never crash or drop responses
      const badRootsRes = await sendMessagesToServer(
        [
          {
            jsonrpc: "2.0",
            id: 1,
            method: "initialize",
            params: { protocolVersion: "2025-11-25", capabilities: { roots: { listChanged: true } } },
          },
          { jsonrpc: "2.0", method: "notifications/initialized" },
          {
            jsonrpc: "2.0",
            id: 2,
            method: "tools/call",
            params: { name: "read_slices", arguments: { outlines: ["nonexistent-probe.ts"] } },
          },
          {
            jsonrpc: "2.0",
            id: "agy-fast-roots-1",
            result: { roots: [null, { uri: "file:not a valid url" }, { uri: "file:///nonexistent-agy-fast-99999" }] },
          },
          { jsonrpc: "2.0", method: "notifications/roots/list_changed" },
          // Deliberately leave lazy roots-2 unanswered before EOF on next call
          {
            jsonrpc: "2.0",
            id: 3,
            method: "tools/call",
            params: { name: "read_slices", arguments: { cwd: tmpDir, outlines: ["demo.ts"] } },
          },
        ].map((m) => `${JSON.stringify(m)}\n`),
      );
      assert.equal(badRootsRes.code, 0);
      assert.equal(badRootsRes.stderr, "");
      const badLines = badRootsRes.stdout.trim().split("\n").map((l) => JSON.parse(l));
      assert.equal(badLines.filter((l) => l.error).length, 0);
      const badCall = badLines.find((l) => l.id === 3);
      assert.equal(badCall?.result?.isError, false);
      assert.match(badCall?.result?.content?.[0]?.text ?? "", /greet/);

      // Batched [initialize, notifications/initialized] emits ONLY the initialize response (no eager roots/list);
      // lazy roots/list triggers on tools/call; "error": null and uppercase FILE: URI still apply roots; non-string cwd returns clean error.
      const batchRes = await sendMessagesToServer([
        JSON.stringify([
          {
            jsonrpc: "2.0",
            id: 1,
            method: "initialize",
            params: { protocolVersion: "2025-11-25", capabilities: { roots: {} } },
          },
          { jsonrpc: "2.0", method: "notifications/initialized" },
        ]) + "\n",
        JSON.stringify({
          jsonrpc: "2.0",
          id: 4,
          method: "tools/call",
          params: { name: "read_slices", arguments: { outlines: ["demo.ts"] } },
        }) + "\n",
        JSON.stringify({
          jsonrpc: "2.0",
          id: "agy-fast-roots-1",
          error: null,
          result: { roots: [{ uri: pathToFileURL(tmpDir).href.replace(/^file:/, "FILE:") }] },
        }) + "\n",
        JSON.stringify({
          jsonrpc: "2.0",
          id: 5,
          method: "tools/call",
          params: { name: "read_slices", arguments: { cwd: 123, outlines: ["demo.ts"] } },
        }) + "\n",
      ]);
      assert.equal(batchRes.code, 0);
      assert.equal(batchRes.stderr, "");
      const bLines = batchRes.stdout.trim().split("\n").map((l) => JSON.parse(l));
      const bInitIdx = bLines.findIndex((l) => Array.isArray(l) && l.length === 1 && l[0]?.id === 1);
      assert.notEqual(bInitIdx, -1);
      const bRootsLines = bLines.filter((l) => !Array.isArray(l) && l.method === "roots/list");
      assert.equal(bRootsLines.length, 1);
      const bRootsIdx = bLines.findIndex((l) => !Array.isArray(l) && l.method === "roots/list");
      const bCall4Idx = bLines.findIndex((l) => !Array.isArray(l) && l.id === 4);
      assert.ok(bRootsIdx > bInitIdx && bRootsIdx < bCall4Idx);
      const bCall4 = bLines[bCall4Idx];
      assert.equal(bCall4?.result?.isError, false);
      assert.match(bCall4?.result?.content?.[0]?.text ?? "", /greet/);
      const bCall5 = bLines.find((l) => !Array.isArray(l) && l.id === 5);
      assert.equal(bCall5?.result?.isError, true);
      assert.match(bCall5?.result?.content?.[0]?.text ?? "", /'cwd' must be a string/);

      // Mixed LF+CRLF (\n\r\n) Content-Length header separator must not hang or desync next frame
      const mp1 = JSON.stringify({ jsonrpc: "2.0", id: 10, method: "ping" });
      const mp2 = JSON.stringify({ jsonrpc: "2.0", id: 11, method: "ping" });
      const mixedSepRes = await sendMessagesToServer([
        `Content-Length: ${Buffer.byteLength(mp1, "utf8")}\n\r\n${mp1}` +
          `Content-Length: ${Buffer.byteLength(mp2, "utf8")}\r\n\r\n${mp2}`,
      ]);
      assert.equal(mixedSepRes.code, 0);
      const mixedBodies = [
        ...mixedSepRes.stdout.matchAll(/Content-Length: \d+\r\n\r\n(\{[^\n]*\})/g),
      ].map((m) => JSON.parse(m[1]!));
      assert.deepEqual(
        mixedBodies.map((b) => b.id).sort((a, b) => a - b),
        [10, 11],
      );

      // Interactive batch [initialize, notifications/initialized, tools/call] and
      // [notifications/roots/list_changed, tools/call] must flush roots/list immediately
      // (no 1500ms self-deadlock) and resolve tools/call in the updated workspace root.
      await new Promise<void>((resolve, reject) => {
        const child = spawn(process.execPath, [MCP_SERVER_SCRIPT], {
          stdio: ["pipe", "pipe", "pipe"],
          env: buildCleanServerEnv(),
          windowsHide: true,
        });
        let buf = "";
        let stderr = "";
        const responses: unknown[] = [];
        const startedAt = Date.now();
        let stage = 0;
        const killTimer = setTimeout(() => {
          child.kill("SIGKILL");
          reject(new Error("Interactive batch roots test timed out"));
        }, 5000);
        killTimer.unref();

        child.stderr.on("data", (d) => (stderr += d.toString("utf8")));
        child.stdout.on("data", (chunk) => {
          buf += chunk.toString("utf8");
          let nl: number;
          while ((nl = buf.indexOf("\n")) !== -1) {
            const line = buf.slice(0, nl).trim();
            buf = buf.slice(nl + 1);
            if (!line) continue;
            const msg = JSON.parse(line);
            if (!Array.isArray(msg) && msg.method === "roots/list") {
              const targetRoot = stage === 0 ? tmpDir : otherRoot;
              child.stdin.write(
                JSON.stringify({
                  jsonrpc: "2.0",
                  id: msg.id,
                  result: { roots: [{ uri: pathToFileURL(targetRoot).href }] },
                }) + "\n",
              );
              continue;
            }
            responses.push(msg);
            if (stage === 0) {
              stage = 1;
              child.stdin.write(
                JSON.stringify([
                  { jsonrpc: "2.0", method: "notifications/roots/list_changed" },
                  {
                    jsonrpc: "2.0",
                    id: 22,
                    method: "tools/call",
                    params: { name: "read_slices", arguments: { outlines: ["root2.ts"] } },
                  },
                ]) + "\n",
              );
            } else {
              child.stdin.end();
            }
          }
        });
        child.on("close", (code) => {
          clearTimeout(killTimer);
          try {
            const elapsed = Date.now() - startedAt;
            assert.equal(code, 0);
            assert.equal(stderr, "");
            assert.ok(elapsed < 1200, `Batch roots self-deadlocked (${elapsed}ms)`);
            assert.equal(responses.length, 2);
            const batch1 = responses[0] as Array<{ id: number; result?: { isError?: boolean; content?: Array<{ text: string }> } }>;
            const call21 = batch1.find((r) => r.id === 21);
            assert.equal(call21?.result?.isError, false);
            assert.match(call21?.result?.content?.[0]?.text ?? "", /greet/);
            const batch2 = responses[1] as Array<{ id: number; result?: { isError?: boolean; content?: Array<{ text: string }> } }>;
            const call22 = batch2.find((r) => r.id === 22);
            assert.equal(call22?.result?.isError, false);
            assert.match(call22?.result?.content?.[0]?.text ?? "", /fromRoot2/);
            resolve();
          } catch (err) {
            reject(err);
          }
        });
        child.stdin.write(
          JSON.stringify([
            {
              jsonrpc: "2.0",
              id: 20,
              method: "initialize",
              params: { protocolVersion: "2025-11-25", capabilities: { roots: { listChanged: true } } },
            },
            { jsonrpc: "2.0", method: "notifications/initialized" },
            {
              jsonrpc: "2.0",
              id: 21,
              method: "tools/call",
              params: { name: "read_slices", arguments: { outlines: ["demo.ts"] } },
            },
          ]) + "\n",
        );
      });

      // Trailing unterminated notifications/initialized right at EOF must not emit spurious roots/list
      const eofRes = await sendMessagesToServer([
        JSON.stringify({
          jsonrpc: "2.0",
          id: 30,
          method: "initialize",
          params: { protocolVersion: "2025-11-25", capabilities: { roots: {} } },
        }) + "\n",
        JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" }),
      ]);
      assert.equal(eofRes.code, 0);
      const eofLines = eofRes.stdout.trim().split("\n").map((l) => JSON.parse(l));
      assert.equal(eofLines.filter((l) => l.method === "roots/list").length, 0);
    } finally {
      await fs.rm(otherRoot, { recursive: true, force: true });
    }
  });

  it("handles JSON-RPC error codes, chunked UTF-8 input, and Content-Length framing", async () => {
    const brokenAndErrors = [
      "{malformed json\n",
      JSON.stringify({ jsonrpc: "2.0", id: 10, method: "no/such/method" }) + "\n",
      JSON.stringify({
        jsonrpc: "2.0",
        id: 11,
        method: "tools/call",
        params: { name: "missing_tool", arguments: {} },
      }) + "\n",
    ];
    // Split a single request mid-UTF8 byte across chunks
    const pingJson = Buffer.from(
      JSON.stringify({ jsonrpc: "2.0", id: "中文-12", method: "ping" }) + "\n",
      "utf8",
    );
    const part1 = pingJson.subarray(0, 20);
    const part2 = pingJson.subarray(20);

    const res = await sendMessagesToServer([...brokenAndErrors, part1, part2]);
    assert.equal(res.code, 0);
    const lines = res.stdout.trim().split("\n").map((l) => JSON.parse(l));
    assert.equal(lines.length, 4);
    assert.equal(lines[0].error.code, -32700);
    assert.equal(lines[1].error.code, -32601);
    assert.equal(lines[2].error.code, -32602);
    assert.equal(lines[3].id, "中文-12");
    assert.deepEqual(lines[3].result, {});

    // Test Content-Length framing (including preceding Content-Type header)
    const clBody = JSON.stringify({ jsonrpc: "2.0", id: 99, method: "ping" });
    const clFrame = `Content-Type: application/vscode-jsonrpc; charset=utf-8\r\nContent-Length: ${Buffer.byteLength(clBody, "utf8")}\r\n\r\n${clBody}`;
    const clRes = await sendMessagesToServer([clFrame]);
    assert.equal(clRes.code, 0);
    assert.match(clRes.stdout, /^Content-Length: \d+\r\n\r\n/);
    const jsonPart = clRes.stdout.split("\r\n\r\n")[1]!;
    assert.equal(JSON.parse(jsonPart).id, 99);
  });

  it("flushes large (>64KB) pipelined stdout responses completely on stdin EOF and enforces 8.8KB inline cap per tool call", async () => {
    const bigFile = path.join(tmpDir, "large.txt");
    const bigLines = Array.from(
      { length: 1200 },
      (_, i) => `line_${String(i + 1).padStart(4, "0")}: ${"abcdefghij".repeat(6)}`,
    );
    await fs.writeFile(bigFile, bigLines.join("\n"), "utf8");

    // Pipeline 10 calls totaling >75KB stdout while verifying each response stays <= 8,800 UTF-8 bytes even if caller passes maxChars: 80000
    const reqs = Array.from({ length: 10 }, (_, idx) =>
      JSON.stringify({
        jsonrpc: "2.0",
        id: 200 + idx,
        method: "tools/call",
        params: {
          name: "read_slices",
          arguments: {
            cwd: tmpDir,
            slices: [{ path: "large.txt", ranges: [[idx * 100 + 1, idx * 100 + 200]] }],
            maxChars: 80_000,
          },
        },
      }) + "\n",
    );

    const res = await sendMessagesToServer([reqs.join("")]);
    assert.equal(res.code, 0);
    assert.equal(res.stderr, "");
    assert.ok(res.stdout.length > 75_000, `Expected >75KB pipelined stdout, got ${res.stdout.length}`);
    const parsed = res.stdout
      .trim()
      .split("\n")
      .map(
        (l) =>
          JSON.parse(l) as {
            id: number;
            result: { content: Array<{ text: string }> };
          },
      );
    assert.equal(parsed.length, 10);
    const ids = parsed.map((p) => p.id).sort((a, b) => a - b);
    assert.deepEqual(ids, [200, 201, 202, 203, 204, 205, 206, 207, 208, 209]);
    for (const item of parsed) {
      const text = item.result.content[0]?.text ?? "";
      assert.ok(
        Buffer.byteLength(text, "utf8") <= 8_800,
        `Expected per-call inline cap <= 8800B, got ${Buffer.byteLength(text, "utf8")}`,
      );
      assert.match(text, /use parallel read_file/);
    }
  });

  it("handles pipelined LF+CRLF Content-Length frames, rejects empty {} requests, and surfaces non-object tool arguments", async () => {
    const p1 = JSON.stringify({ jsonrpc: "2.0", id: 1, method: "ping" });
    const p2 = JSON.stringify({ jsonrpc: "2.0", id: 2, method: "ping" });
    const mixedFrames =
      `Content-Length: ${Buffer.byteLength(p1, "utf8")}\n\n${p1}` +
      `Content-Length: ${Buffer.byteLength(p2, "utf8")}\r\n\r\n${p2}`;
    const clRes = await sendMessagesToServer([mixedFrames]);
    assert.equal(clRes.code, 0);
    const frameBodies = [...clRes.stdout.matchAll(/Content-Length: \d+\r\n\r\n(\{[^\n]*\})/g)].map(
      (m) => JSON.parse(m[1]!),
    );
    assert.deepEqual(
      frameBodies.map((b) => b.id).sort((a, b) => a - b),
      [1, 2],
    );

    const protoRes = await sendMessagesToServer([
      "{}\n",
      JSON.stringify({
        jsonrpc: "2.0",
        id: 301,
        method: "tools/call",
        params: { name: "batch_search", arguments: true },
      }) + "\n",
      JSON.stringify({
        jsonrpc: "2.0",
        id: 302,
        method: "tools/call",
        params: {
          name: "batch_search",
          arguments: JSON.stringify({ cwd: tmpDir, queries: [{ type: "text", pattern: "greet" }] }),
        },
      }) + "\n",
    ]);
    assert.equal(protoRes.code, 0);
    const lines = protoRes.stdout.trim().split("\n").map((l) => JSON.parse(l));
    assert.equal(lines.length, 3);
    assert.equal(lines[0].error.code, -32600);
    assert.equal(lines[1].id, 301);
    assert.equal(lines[1].error.code, -32602);
    assert.equal(lines[2].id, 302);
    assert.match(lines[2].result.content[0].text, /demo\.ts/);

    // Duplicate or overflowing Content-Length headers fail cleanly with -32600 instead of wedging
    const badClRes = await sendMessagesToServer([
      `Content-Type: application/json; content-length: 5\r\nContent-Length: ${Buffer.byteLength(p1, "utf8")}\r\n\r\n${p1}`,
      `Content-Length: 5\r\nContent-Length: 5\r\n\r\n`,
      `Content-Length: 99999999999999999999\r\n\r\n`,
    ]);
    assert.equal(badClRes.code, 0);
    const badFrameBodies = [...badClRes.stdout.matchAll(/Content-Length: \d+\r\n\r\n(\{[^\n]*\})/g)].map(
      (m) => JSON.parse(m[1]!),
    );
    assert.equal(badFrameBodies.length, 3);
    assert.equal(badFrameBodies.filter((b) => b.id === 1).length, 1);
    assert.equal(badFrameBodies.filter((b) => b.error?.code === -32600).length, 2);
  });

  it("refuses to silently fall back to PLUGIN_ROOT when cwd is omitted or relative without MCP roots/list (Issue #22)", async () => {
    const fakeRoot = await fs.mkdtemp(path.join(os.tmpdir(), "agy-fast-hub-cwd-"));
    const fakePluginDir = path.join(fakeRoot, ".gemini", "config", "plugins", "agy-fast");
    const realWorkspace = path.join(fakeRoot, "real-workspace");
    try {
      await fs.mkdir(path.join(fakePluginDir, "dist"), { recursive: true });
      await fs.mkdir(realWorkspace, { recursive: true });
      await fs.copyFile(path.resolve(process.cwd(), "plugin.json"), path.join(fakePluginDir, "plugin.json"));
      await fs.copyFile(MCP_SERVER_SCRIPT, path.join(fakePluginDir, "dist", "mcp-server.mjs"));
      await fs.writeFile(path.join(realWorkspace, "app.ts"), "export function hubApp() { return 1; }\n", "utf8");

      const runInPluginDir = (
        msgs: unknown[],
        extraEnv: Record<string, string | undefined> = {},
      ): Promise<{ code: number | null; stdout: string; stderr: string }> =>
        new Promise((resolve, reject) => {
          const child = spawn(
            process.execPath,
            [path.join(fakePluginDir, "dist", "mcp-server.mjs")],
            {
              cwd: fakePluginDir,
              stdio: ["pipe", "pipe", "pipe"],
              windowsHide: true,
              env: buildCleanServerEnv(extraEnv),
            },
          );
          let stdout = "";
          let stderr = "";
          child.stdout.on("data", (d) => (stdout += d.toString("utf8")));
          child.stderr.on("data", (d) => (stderr += d.toString("utf8")));
          child.on("error", reject);
          child.on("close", (code) => resolve({ code, stdout, stderr }));
          for (const m of msgs) {
            child.stdin.write(`${JSON.stringify(m)}\n`);
          }
          child.stdin.end();
        });

      // 1. Desktop 2.0 Hub without capabilities.roots: omitted/relative cwd MUST fail fast across all 5 tools,
      //    while explicit absolute cwd works normally (even when PLUGIN_ROOT env var is not set).
      const noRootsRes = await runInPluginDir([
        {
          jsonrpc: "2.0",
          id: 1,
          method: "initialize",
          params: { protocolVersion: "2025-11-25", capabilities: {}, clientInfo: { name: "hub", version: "2.34.0" } },
        },
        { jsonrpc: "2.0", method: "notifications/initialized" },
        { jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "batch_search", arguments: { queries: [{ type: "glob", pattern: "**/*" }] } } },
        { jsonrpc: "2.0", id: 3, method: "tools/call", params: { name: "run_checks", arguments: { commands: [{ command: "echo hi" }] } } },
        { jsonrpc: "2.0", id: 4, method: "tools/call", params: { name: "quick_outline", arguments: { paths: ["app.ts"] } } },
        { jsonrpc: "2.0", id: 5, method: "tools/call", params: { name: "read_slices", arguments: { cwd: "dist", outlines: ["mcp-server.mjs"] } } },
        { jsonrpc: "2.0", id: 6, method: "tools/call", params: { name: "apply_edits", arguments: { edits: [{ path: "rogue.txt", create: "nope" }] } } },
        { jsonrpc: "2.0", id: 7, method: "tools/call", params: { name: "quick_outline", arguments: { cwd: realWorkspace, paths: ["app.ts"] } } },
      ]);
      assert.equal(noRootsRes.code, 0);
      assert.equal(noRootsRes.stderr, "");
      const noRootsLines = noRootsRes.stdout.trim().split("\n").map((l) => JSON.parse(l));
      for (const id of [2, 3, 4, 6]) {
        const resp = noRootsLines.find((l) => l.id === id);
        assert.equal(resp?.result?.isError, true, `Expected fail-fast error for call id=${id}`);
        assert.match(resp?.result?.content?.[0]?.text ?? "", /'cwd' is required.*plugin directory/i);
      }
      const relResp = noRootsLines.find((l) => l.id === 5);
      assert.equal(relResp?.result?.isError, true);
      assert.match(relResp?.result?.content?.[0]?.text ?? "", /'cwd' must be an absolute workspace path/i);
      // Confirm rogue.txt was never created inside the plugin directory
      await assert.rejects(fs.access(path.join(fakePluginDir, "rogue.txt")));
      // Explicit absolute cwd works cleanly
      const explicitResp = noRootsLines.find((l) => l.id === 7);
      assert.equal(explicitResp?.result?.isError, false);
      assert.match(explicitResp?.result?.content?.[0]?.text ?? "", /hubApp/);

      // 2. Host that DOES provide MCP roots/list resolves omitted cwd against realWorkspace normally
      const withRootsRes = await runInPluginDir(
        [
          {
            jsonrpc: "2.0",
            id: 1,
            method: "initialize",
            params: { protocolVersion: "2025-11-25", capabilities: { roots: {} }, clientInfo: { name: "agy", version: "1.6.0" } },
          },
          { jsonrpc: "2.0", method: "notifications/initialized" },
          { jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "quick_outline", arguments: { paths: ["app.ts"] } } },
          { jsonrpc: "2.0", id: "agy-fast-roots-1", result: { roots: [{ uri: pathToFileURL(realWorkspace).href }] } },
        ],
        { PLUGIN_ROOT: fakePluginDir },
      );
      assert.equal(withRootsRes.code, 0);
      const withRootsLines = withRootsRes.stdout.trim().split("\n").map((l) => JSON.parse(l));
      const rootCall = withRootsLines.find((l) => l.id === 2);
      assert.equal(rootCall?.result?.isError, false);
      assert.match(rootCall?.result?.content?.[0]?.text ?? "", /hubApp/);

      // 3. Host with PLUGIN_ROOT env var set and empty roots: [] still fails fast
      const emptyRootsRes = await runInPluginDir(
        [
          {
            jsonrpc: "2.0",
            id: 1,
            method: "initialize",
            params: { protocolVersion: "2025-11-25", capabilities: { roots: {} }, clientInfo: { name: "hub", version: "2.34.0" } },
          },
          { jsonrpc: "2.0", method: "notifications/initialized" },
          { jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "batch_search", arguments: { queries: [{ type: "glob", pattern: "**/*" }] } } },
          { jsonrpc: "2.0", id: "agy-fast-roots-1", result: { roots: [] } },
        ],
        { PLUGIN_ROOT: fakePluginDir },
      );
      assert.equal(emptyRootsRes.code, 0);
      const emptyRootsLines = emptyRootsRes.stdout.trim().split("\n").map((l) => JSON.parse(l));
      const emptyRootCall = emptyRootsLines.find((l) => l.id === 2);
      assert.equal(emptyRootCall?.result?.isError, true);
      assert.match(emptyRootCall?.result?.content?.[0]?.text ?? "", /'cwd' is required.*plugin directory/i);

      // 4. `install.mjs install --link` (`PLUGIN_ROOT` symlinked to a dev checkout containing
      //    `src/mcp-server.ts`) still fails closed when omitted/relative cwd is passed without
      //    roots/list — both when spawned from the symlink AND when `process.cwd()` resolves
      //    to the physical `<dev-checkout>` path (POSIX getcwd behavior).
      const fakeDevCheckout = path.join(fakeRoot, "dev-checkout");
      const linkedPluginDir = path.join(fakeRoot, ".gemini", "config", "plugins", "agy-fast-linked");
      await fs.mkdir(path.join(fakeDevCheckout, "src"), { recursive: true });
      await fs.mkdir(path.join(fakeDevCheckout, "dist"), { recursive: true });
      await fs.copyFile(path.resolve(process.cwd(), "plugin.json"), path.join(fakeDevCheckout, "plugin.json"));
      await fs.writeFile(path.join(fakeDevCheckout, "src", "mcp-server.ts"), "export {};\n", "utf8");
      await fs.copyFile(MCP_SERVER_SCRIPT, path.join(fakeDevCheckout, "dist", "mcp-server.mjs"));
      let createdDevLink = false;
      try {
        await fs.symlink(
          fakeDevCheckout,
          linkedPluginDir,
          process.platform === "win32" ? "junction" : "dir",
        );
        createdDevLink = true;
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code !== "EPERM") throw err;
      }
      if (createdDevLink) {
        for (const spawnCwd of [linkedPluginDir, fakeDevCheckout]) {
          const linkRes = await new Promise<{ code: number | null; stdout: string; stderr: string }>(
            (resolve, reject) => {
              const child = spawn(
                process.execPath,
                [path.join(linkedPluginDir, "dist", "mcp-server.mjs")],
                {
                  cwd: spawnCwd,
                  stdio: ["pipe", "pipe", "pipe"],
                  windowsHide: true,
                  env: buildCleanServerEnv({ PLUGIN_ROOT: linkedPluginDir }),
                },
              );
              let stdout = "";
              let stderr = "";
              child.stdout.on("data", (d) => (stdout += d.toString("utf8")));
              child.stderr.on("data", (d) => (stderr += d.toString("utf8")));
              child.on("error", reject);
              child.on("close", (code) => resolve({ code, stdout, stderr }));
              for (const m of [
                {
                  jsonrpc: "2.0",
                  id: 1,
                  method: "initialize",
                  params: {
                    protocolVersion: "2025-11-25",
                    capabilities: {},
                    clientInfo: { name: "hub", version: "2.35.2" },
                  },
                },
                { jsonrpc: "2.0", method: "notifications/initialized" },
                {
                  jsonrpc: "2.0",
                  id: 2,
                  method: "tools/call",
                  params: {
                    name: "apply_edits",
                    arguments: {
                      dryRun: true,
                      edits: [{ path: "rogue.txt", create: "nope" }],
                    },
                  },
                },
                {
                  jsonrpc: "2.0",
                  id: 3,
                  method: "tools/call",
                  params: {
                    name: "apply_edits",
                    arguments: {
                      cwd: "src",
                      edits: [{ path: "rogue.txt", create: "nope" }],
                    },
                  },
                },
              ]) {
                child.stdin.write(`${JSON.stringify(m)}\n`);
              }
              child.stdin.end();
            },
          );
          assert.equal(linkRes.code, 0, `stderr (${spawnCwd}): ${linkRes.stderr}`);
          const linkLines = linkRes.stdout.trim().split("\n").map((l) => JSON.parse(l));
          const omittedResp = linkLines.find((l) => l.id === 2);
          assert.equal(omittedResp?.result?.isError, true, `Expected omitted cwd to fail for ${spawnCwd}`);
          assert.match(omittedResp?.result?.content?.[0]?.text ?? "", /'cwd' is required.*plugin directory/i);
          const relativeResp = linkLines.find((l) => l.id === 3);
          assert.equal(relativeResp?.result?.isError, true, `Expected relative cwd to fail for ${spawnCwd}`);
          assert.match(relativeResp?.result?.content?.[0]?.text ?? "", /'cwd' must be an absolute workspace path/i);
          await assert.rejects(fs.access(path.join(fakeDevCheckout, "rogue.txt")));
        }
      }

      // 5. Desktop 2.0 Hub WITHOUT roots/list succeeds when ALL target paths are absolute,
      //    including JSON-stringified arrays and apply_edits verify.cwd (treated as a dir, not dirname!).
      const absAppPath = path.join(realWorkspace, "app.ts");
      assert.equal(
        inferCwdFromAllAbsoluteToolArgs("apply_edits", {
          edits: [{ path: absAppPath, hunks: [] }],
          verify: { command: "echo ok", cwd: realWorkspace },
        }),
        realWorkspace,
      );
      assert.equal(
        inferCwdFromAllAbsoluteToolArgs("batch_search", {
          queries: JSON.stringify([{ type: "text", pattern: "hubApp", path: realWorkspace }]),
        }),
        realWorkspace,
      );
      assert.equal(
        inferCwdFromAllAbsoluteToolArgs("run_checks", {
          commands: JSON.stringify([{ command: "echo ok", cwd: realWorkspace }]),
        }),
        realWorkspace,
      );
      assert.equal(
        inferCwdFromAllAbsoluteToolArgs("read_slices", {
          lineRanges: JSON.stringify([`${absAppPath}:1-1`]),
        }),
        realWorkspace,
      );
      // Windows drive-relative paths (`/foo/bar`, `\foo\bar`) and server-only UNC (`\\server`, `\\server\`)
      // must NOT count as explicit absolute paths, while valid drive, UNC share, and device/extended paths do
      assert.equal(isExplicitAbsoluteOrHomePath("/foo/bar", "win32"), false);
      assert.equal(isExplicitAbsoluteOrHomePath("\\foo\\bar", "win32"), false);
      assert.equal(isExplicitAbsoluteOrHomePath("\\\\server", "win32"), false);
      assert.equal(isExplicitAbsoluteOrHomePath("\\\\server\\", "win32"), false);
      assert.equal(isExplicitAbsoluteOrHomePath("C:\\repo\\app.ts", "win32"), true);
      assert.equal(isExplicitAbsoluteOrHomePath("C:/repo/app.ts", "win32"), true);
      assert.equal(isExplicitAbsoluteOrHomePath("\\\\server\\share\\app.ts", "win32"), true);
      assert.equal(isExplicitAbsoluteOrHomePath("\\\\?\\C:\\repo\\app.ts", "win32"), true);
      assert.equal(isExplicitAbsoluteOrHomePath("\\\\.\\pipe\\test", "win32"), true);

      const allAbsHubRes = await runInPluginDir(
        [
          {
            jsonrpc: "2.0",
            id: 1,
            method: "initialize",
            params: { protocolVersion: "2025-11-25", capabilities: {}, clientInfo: { name: "hub", version: "2.34.0" } },
          },
          { jsonrpc: "2.0", method: "notifications/initialized" },
          { jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "quick_outline", arguments: { paths: [absAppPath] } } },
          { jsonrpc: "2.0", id: 3, method: "tools/call", params: { name: "read_slices", arguments: { lineRanges: [`${absAppPath}:1-1`] } } },
          { jsonrpc: "2.0", id: 4, method: "tools/call", params: { name: "batch_search", arguments: { queries: [{ type: "text", pattern: "hubApp", path: realWorkspace }] } } },
          { jsonrpc: "2.0", id: 5, method: "tools/call", params: { name: "apply_edits", arguments: { dryRun: true, edits: [{ path: absAppPath, hunks: [{ target: "return 1;", replacement: "return 2;" }] }] } } },
        ],
        { PLUGIN_ROOT: fakePluginDir },
      );
      assert.equal(allAbsHubRes.code, 0);
      const allAbsLines = allAbsHubRes.stdout.trim().split("\n").map((l) => JSON.parse(l));
      for (const id of [2, 3, 4, 5]) {
        const r = allAbsLines.find((l) => l.id === id);
        assert.equal(r?.result?.isError, false, `Expected all-absolute call id=${id} to succeed: ${r?.result?.content?.[0]?.text}`);
      }

      // 6. roots-capable host STILL requests roots/list on an all-absolute first call, AND
      //    dynamic `roots/list_changed` -> `roots: []` resets stale defaultCwd cleanly!
      const resetChild = spawn(
        process.execPath,
        [path.join(fakePluginDir, "dist", "mcp-server.mjs")],
        {
          cwd: fakePluginDir,
          stdio: ["pipe", "pipe", "pipe"],
          windowsHide: true,
          env: buildCleanServerEnv({ PLUGIN_ROOT: fakePluginDir }),
        },
      );
      const collectedReset: Array<Record<string, unknown>> = [];
      let resetBuf = "";
      let sawRootsRequestBeforeFirstCall = false;
      await new Promise<void>((resolve, reject) => {
        resetChild.on("error", reject);
        resetChild.on("close", () => resolve());
        resetChild.stdout.on("data", (d) => {
          resetBuf += d.toString("utf8");
          let nl = resetBuf.indexOf("\n");
          while (nl !== -1) {
            const line = resetBuf.slice(0, nl).trim();
            resetBuf = resetBuf.slice(nl + 1);
            if (line) {
              const msg = JSON.parse(line) as Record<string, unknown>;
              collectedReset.push(msg);
              if (msg.method === "roots/list" && msg.id === "agy-fast-roots-1") {
                sawRootsRequestBeforeFirstCall = true;
                resetChild.stdin.write(
                  `${JSON.stringify({ jsonrpc: "2.0", id: "agy-fast-roots-1", result: { roots: [{ uri: pathToFileURL(realWorkspace).href }] } })}\n`,
                );
              } else if (msg.id === 2) {
                resetChild.stdin.write(
                  `${JSON.stringify({ jsonrpc: "2.0", method: "notifications/roots/list_changed" })}\n`,
                );
                resetChild.stdin.write(
                  `${JSON.stringify({ jsonrpc: "2.0", id: 3, method: "tools/call", params: { name: "quick_outline", arguments: { paths: ["app.ts"] } } })}\n`,
                );
              } else if (msg.method === "roots/list" && msg.id === "agy-fast-roots-2") {
                resetChild.stdin.write(
                  `${JSON.stringify({ jsonrpc: "2.0", id: "agy-fast-roots-2", result: { roots: [] } })}\n`,
                );
              } else if (msg.id === 3) {
                resetChild.stdin.end();
              }
            }
            nl = resetBuf.indexOf("\n");
          }
        });
        resetChild.stdin.write(
          `${JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-11-25", capabilities: { roots: { listChanged: true } }, clientInfo: { name: "hub", version: "2.34.0" } } })}\n`,
        );
        resetChild.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" })}\n`);
        // Send an all-absolute first call to prove roots-capable hosts STILL fetch roots/list
        resetChild.stdin.write(
          `${JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "quick_outline", arguments: { paths: [absAppPath] } } })}\n`,
        );
      });
      assert.equal(sawRootsRequestBeforeFirstCall, true);
      const r2 = collectedReset.find((l) => l.id === 2) as { result?: { isError?: boolean } } | undefined;
      const r3 = collectedReset.find((l) => l.id === 3) as { result?: { isError?: boolean; content?: Array<{ text?: string }> } } | undefined;
      assert.equal(r2?.result?.isError, false);
      assert.equal(r3?.result?.isError, true);
      assert.match(r3?.result?.content?.[0]?.text ?? "", /'cwd' is required/);
    } finally {
      await fs.rm(fakeRoot, { recursive: true, force: true });
    }
  });

  it("refuses to fall back to the home directory or the filesystem root when cwd is omitted or relative without MCP roots/list", async () => {
    const fakeHome = await fs.mkdtemp(path.join(os.tmpdir(), "agy-fast-home-cwd-"));
    const project = path.join(fakeHome, "project");
    try {
      await fs.mkdir(project, { recursive: true });
      await fs.writeFile(path.join(project, "app.ts"), "export function homeApp() { return 1; }\n", "utf8");

      const runIn = (
        cwd: string,
        msgs: unknown[],
      ): Promise<{ code: number | null; stdout: string; stderr: string }> =>
        new Promise((resolve, reject) => {
          const child = spawn(process.execPath, [MCP_SERVER_SCRIPT], {
            cwd,
            stdio: ["pipe", "pipe", "pipe"],
            windowsHide: true,
            env: buildCleanServerEnv({ HOME: fakeHome, USERPROFILE: fakeHome }),
          });
          let stdout = "";
          let stderr = "";
          const timer = setTimeout(() => {
            child.kill("SIGKILL");
            reject(new Error("MCP server test timed out"));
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
          for (const m of msgs) {
            child.stdin.write(`${JSON.stringify(m)}\n`);
          }
          child.stdin.end();
        });
      const init = (name: string) => [
        {
          jsonrpc: "2.0",
          id: 1,
          method: "initialize",
          params: { protocolVersion: "2025-11-25", capabilities: {}, clientInfo: { name, version: "1.0.0" } },
        },
        { jsonrpc: "2.0", method: "notifications/initialized" },
      ];
      const parse = (stdout: string) => stdout.trim().split("\n").map((l) => JSON.parse(l));

      // 1. Started in the home directory: omitted/relative cwd fails fast, nothing is written,
      //    and an explicit absolute cwd still works.
      const homeRes = await runIn(fakeHome, [
        ...init("no-roots-host"),
        { jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "apply_edits", arguments: { edits: [{ path: "rogue.txt", create: "nope" }] } } },
        { jsonrpc: "2.0", id: 3, method: "tools/call", params: { name: "batch_search", arguments: { queries: [{ type: "glob", pattern: "**/*.ts" }] } } },
        { jsonrpc: "2.0", id: 4, method: "tools/call", params: { name: "run_checks", arguments: { commands: [{ command: "echo hi" }] } } },
        { jsonrpc: "2.0", id: 5, method: "tools/call", params: { name: "quick_outline", arguments: { cwd: "project", paths: ["app.ts"] } } },
        { jsonrpc: "2.0", id: 6, method: "tools/call", params: { name: "quick_outline", arguments: { cwd: project, paths: ["app.ts"] } } },
        { jsonrpc: "2.0", id: 7, method: "tools/call", params: { name: "read_slices", arguments: { outlines: ["project/app.ts"] } } },
        { jsonrpc: "2.0", id: 8, method: "tools/call", params: { name: "quick_outline", arguments: { cwd: "~", paths: ["project/app.ts"] } } },
        { jsonrpc: "2.0", id: 9, method: "tools/call", params: { name: "quick_outline", arguments: { cwd: fakeHome, paths: ["project/app.ts"] } } },
        { jsonrpc: "2.0", id: 10, method: "tools/call", params: { name: "quick_outline", arguments: { paths: [path.join(project, "app.ts")] } } },
      ]);
      assert.equal(homeRes.code, 0);
      assert.equal(homeRes.stderr, "");
      const homeLines = parse(homeRes.stdout);
      for (const id of [2, 3, 4, 7]) {
        const resp = homeLines.find((l) => l.id === id);
        assert.equal(resp?.result?.isError, true, `Expected fail-fast error for call id=${id}`);
        assert.match(resp?.result?.content?.[0]?.text ?? "", /'cwd' is required.*home directory/i);
      }
      const relResp = homeLines.find((l) => l.id === 5);
      assert.equal(relResp?.result?.isError, true);
      assert.match(relResp?.result?.content?.[0]?.text ?? "", /'cwd' must be an absolute workspace path.*home directory/i);
      await assert.rejects(fs.access(path.join(fakeHome, "rogue.txt")));
      for (const id of [6, 8, 9, 10]) {
        const explicitResp = homeLines.find((l) => l.id === id);
        assert.equal(explicitResp?.result?.isError, false, `Expected explicit/all-absolute call id=${id} to succeed`);
        assert.match(explicitResp?.result?.content?.[0]?.text ?? "", /homeApp/);
      }

      // 2. Started inside a project under the home directory: the process cwd is still used.
      const projectRes = await runIn(project, [
        ...init("no-roots-host"),
        { jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "quick_outline", arguments: { paths: ["app.ts"] } } },
      ]);
      assert.equal(projectRes.code, 0);
      assert.equal(projectRes.stderr, "");
      const projectResp = parse(projectRes.stdout).find((l) => l.id === 2);
      assert.equal(projectResp?.result?.isError, false);
      assert.match(projectResp?.result?.content?.[0]?.text ?? "", /homeApp/);

      // 3. Started in the home directory but the host reports roots: the root is used.
      const rootsRes = await runIn(fakeHome, [
        {
          jsonrpc: "2.0",
          id: 1,
          method: "initialize",
          params: { protocolVersion: "2025-11-25", capabilities: { roots: {} }, clientInfo: { name: "roots-host", version: "1.0.0" } },
        },
        { jsonrpc: "2.0", method: "notifications/initialized" },
        { jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "quick_outline", arguments: { paths: ["app.ts"] } } },
        { jsonrpc: "2.0", id: "agy-fast-roots-1", result: { roots: [{ uri: pathToFileURL(project).href }] } },
      ]);
      assert.equal(rootsRes.code, 0);
      assert.equal(rootsRes.stderr, "");
      const rootsResp = parse(rootsRes.stdout).find((l) => l.id === 2);
      assert.equal(rootsResp?.result?.isError, false);
      assert.match(rootsResp?.result?.content?.[0]?.text ?? "", /homeApp/);

      // 4. Started in the filesystem root: same fail-fast (calls that would be harmless if run).
      const fsRoot = path.parse(fakeHome).root;
      const rootRes = await runIn(fsRoot, [
        ...init("no-roots-host"),
        { jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "quick_outline", arguments: { paths: ["agy-fast-missing.ts"] } } },
        { jsonrpc: "2.0", id: 3, method: "tools/call", params: { name: "run_checks", arguments: { commands: [{ command: "echo hi" }] } } },
        { jsonrpc: "2.0", id: 4, method: "tools/call", params: { name: "quick_outline", arguments: { cwd: "agy-fast-missing-dir", paths: ["a.ts"] } } },
      ]);
      assert.equal(rootRes.code, 0);
      assert.equal(rootRes.stderr, "");
      const rootLines = parse(rootRes.stdout);
      for (const id of [2, 3]) {
        const resp = rootLines.find((l) => l.id === id);
        assert.equal(resp?.result?.isError, true, `Expected fail-fast error for call id=${id}`);
        assert.match(resp?.result?.content?.[0]?.text ?? "", /'cwd' is required.*filesystem root/i);
      }
      const rootRelResp = rootLines.find((l) => l.id === 4);
      assert.equal(rootRelResp?.result?.isError, true);
      assert.match(rootRelResp?.result?.content?.[0]?.text ?? "", /'cwd' must be an absolute workspace path.*filesystem root/i);
    } finally {
      await fs.rm(fakeHome, { recursive: true, force: true });
    }
  });

  it("enforces frame size cap on NDJSON stdio framing without OOM and resumes cleanly on the next valid line", async () => {
    assert.equal(MAX_FRAME_BYTES, 64 * 1024 * 1024);

    const runInMemory = async (
      maxFrameBytes: number,
      chunks: Array<string | Buffer>,
    ): Promise<Array<Record<string, unknown>>> => {
      const input = new PassThrough();
      const output = new PassThrough();
      const outChunks: Buffer[] = [];
      output.on("data", (d: Buffer) => outChunks.push(d));

      const server = new McpStdioServer({
        name: "test-cap",
        version: "0.0.1",
        maxFrameBytes,
      });

      const drained = new Promise<void>((resolve) => {
        server.listen(input, output, resolve);
      });

      for (const chunk of chunks) {
        input.write(chunk);
        await new Promise((r) => setImmediate(r));
      }
      input.end();
      await drained;

      const rawOut = Buffer.concat(outChunks).toString("utf8").trim();
      return rawOut ? rawOut.split("\n").map((line) => JSON.parse(line)) : [];
    };

    const ping = (id: number) => JSON.stringify({ jsonrpc: "2.0", id, method: "ping" });

    // 1. Chunked oversized NDJSON without newline emits -32600 immediately, discards continuation
    //    chunks without duplicate errors, and resumes cleanly on a chunk starting with \n
    const chunkedRes = await runInMemory(128, [
      `{"jsonrpc":"2.0","id":1,"params":"${"a".repeat(80)}`,
      `${"b".repeat(80)}`, // crosses 128 bytes with no \n -> triggers -32600 and discarding state
      `${"c".repeat(200)}`, // still discarding, must NOT emit a second error
      `\n${ping(2)}\n`, // leading \n closes discarded line; id=2 must succeed
    ]);
    assert.equal(chunkedRes.length, 2);
    assert.equal((chunkedRes[0]!.error as { code: number; message: string }).code, -32600);
    assert.match(
      (chunkedRes[0]!.error as { message: string }).message,
      /NDJSON message exceeds maximum allowed size/,
    );
    assert.equal(chunkedRes[1]!.id, 2);
    assert.deepEqual(chunkedRes[1]!.result, {});

    // 2. Single-chunk oversized NDJSON line (with \n) pipelined with a valid next request in the same chunk
    const pipelinedRes = await runInMemory(128, [
      `{"jsonrpc":"2.0","id":9,"data":"${"x".repeat(200)}"}\n${ping(3)}\n`,
    ]);
    assert.equal(pipelinedRes.length, 2);
    assert.equal((pipelinedRes[0]!.error as { code: number }).code, -32600);
    assert.equal(pipelinedRes[1]!.id, 3);
    assert.deepEqual(pipelinedRes[1]!.result, {});

    // 3. Oversized NDJSON terminated by EOF (no \n) emits exactly one -32600 and no spurious -32700
    const eofRes = await runInMemory(128, [`{"jsonrpc":"2.0","data":"${"z".repeat(200)}`]);
    assert.equal(eofRes.length, 1);
    assert.equal((eofRes[0]!.error as { code: number }).code, -32600);

    // 4. Exact boundary (LF and CRLF) succeeds, and multi-line chunks > maxFrameBytes total succeed when each line fits
    const exactPing = ping(4);
    const exactLimit = Buffer.byteLength(exactPing, "utf8");
    const boundaryRes = await runInMemory(exactLimit, [
      `${exactPing}\n${ping(5)}\r\n${ping(6)}\n`,
    ]);
    assert.deepEqual(
      boundaryRes.map((r) => r.id),
      [4, 5, 6],
    );

    // 5. Split CRLF right at the exact boundary (\r at end of chunk 1, \n at start of chunk 2) succeeds
    const crlfSplitRes = await runInMemory(exactLimit, [
      `${exactPing}\r`,
      `\n${ping(7)}\n`,
    ]);
    assert.deepEqual(
      crlfSplitRes.map((r) => r.id),
      [4, 7],
    );
  });

  it("supports --schema-compat=minimal and AGY_FAST_SCHEMA_COMPAT=minimal while preserving property names and runtime validation", async () => {
    const ALLOWED_MINIMAL_KEYWORDS = new Set([
      "type",
      "properties",
      "required",
      "additionalProperties",
      "items",
      "enum",
      "const",
      "description",
      "title",
      "default",
      "examples",
    ]);

    const assertStrictMinimalSubset = (node: unknown, pointer = "$"): void => {
      assert.ok(node && typeof node === "object" && !Array.isArray(node), `${pointer} must be an object`);
      for (const [key, val] of Object.entries(node as Record<string, unknown>)) {
        assert.ok(
          ALLOWED_MINIMAL_KEYWORDS.has(key),
          `unexpected JSON Schema keyword '${key}' at ${pointer}`,
        );
        if (key === "properties") {
          assert.ok(val && typeof val === "object" && !Array.isArray(val));
          for (const [propName, propSchema] of Object.entries(val as Record<string, unknown>)) {
            assertStrictMinimalSubset(propSchema, `${pointer}.properties.${propName}`);
          }
        } else if (key === "items") {
          assertStrictMinimalSubset(val, `${pointer}.items`);
        }
      }
    };

    const listTools = async (
      extraEnv: Record<string, string | undefined> = {},
      extraArgs: string[] = [],
    ) => {
      const res = await sendMessagesToServer(
        [
          JSON.stringify({
            jsonrpc: "2.0",
            id: 1,
            method: "initialize",
            params: {
              protocolVersion: "2025-03-26",
              capabilities: {},
              clientInfo: { name: "strict-subset-client", version: "1.0.0" },
            },
          }) + "\n",
          JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/list" }) + "\n",
        ],
        extraEnv,
        extraArgs,
      );
      assert.equal(res.code, 0, res.stderr);
      assert.equal(res.stderr, "");
      const lines = res.stdout.trim().split("\n").map((l) => JSON.parse(l));
      return lines.find((l) => l.id === 2)?.result?.tools as Array<{
        name: string;
        description: string;
        inputSchema: Record<string, unknown>;
      }>;
    };

    const standardTools = await listTools();
    const minimalCliTools = await listTools({}, ["--schema-compat=minimal"]);
    const minimalEnvTools = await listTools({ AGY_FAST_SCHEMA_COMPAT: "minimal" });
    // CLI flag overrides env var in both directions
    const cliOverrideStandard = await listTools(
      { AGY_FAST_SCHEMA_COMPAT: "minimal" },
      ["--schema-compat", "standard"],
    );
    // Unrecognized env var falls back safely to standard
    const invalidEnvFallback = await listTools({ AGY_FAST_SCHEMA_COMPAT: "bogus" });

    assert.deepEqual(minimalCliTools, minimalEnvTools);
    assert.deepEqual(cliOverrideStandard, standardTools);
    assert.deepEqual(invalidEnvFallback, standardTools);

    assert.equal(minimalCliTools.length, 5);
    for (let i = 0; i < minimalCliTools.length; i++) {
      const stdTool = standardTools[i]!;
      const minTool = minimalCliTools[i]!;
      assert.equal(minTool.name, stdTool.name);
      assert.equal(hasDisallowedSchemaKeyword(minTool.inputSchema), false);
      assertStrictMinimalSubset(minTool.inputSchema, minTool.name);
      const stdBytes = Buffer.byteLength(JSON.stringify(stdTool), "utf8");
      const minBytes = Buffer.byteLength(JSON.stringify(minTool), "utf8");
      assert.ok(minBytes <= 1280, `${minTool.name} minimal schema exceeds 1280B (${minBytes}B)`);
      assert.ok(
        minBytes < stdBytes,
        `${minTool.name} minimal schema (${minBytes}B) should be smaller than standard (${stdBytes}B)`,
      );
    }

    // Crucial regression guard: stripping JSON Schema 'pattern' keyword must NEVER
    // remove the tool property literally named 'pattern' in batch_search.queries.
    const batchSearchMin = minimalCliTools.find((t) => t.name === "batch_search")!;
    const queryItemProps = (
      (
        (batchSearchMin.inputSchema.properties as Record<string, unknown>)
          .queries as Record<string, unknown>
      ).items as Record<string, unknown>
    ).properties as Record<string, unknown>;
    assert.deepEqual(queryItemProps.pattern, { type: "string" });
    assert.deepEqual(queryItemProps.enclosing, { type: "boolean" });
    assert.deepEqual(
      (queryItemProps.type as { enum?: string[] }).enum,
      ["text", "regex", "glob", "fuzzy", "git", "symbol", "related"],
    );

    // Runtime validation remains intact even when minItems/minimum are stripped from schema
    const runtimeCheck = await sendMessagesToServer(
      [
        JSON.stringify({
          jsonrpc: "2.0",
          id: 1,
          method: "initialize",
          params: { protocolVersion: "2025-03-26", capabilities: {} },
        }) + "\n",
        JSON.stringify({
          jsonrpc: "2.0",
          id: 2,
          method: "tools/call",
          params: {
            name: "batch_search",
            arguments: { cwd: tmpDir, queries: [] },
          },
        }) + "\n",
      ],
      {},
      ["--schema-compat=minimal"],
    );
    assert.equal(runtimeCheck.code, 0);
    const callReply = runtimeCheck.stdout
      .trim()
      .split("\n")
      .map((l) => JSON.parse(l))
      .find((l) => l.id === 2);
    assert.equal(callReply.result.isError, true);

    // Invalid CLI flag values fail fast; --help prints usage and exits 0
    const badVal = await sendMessagesToServer([], {}, ["--schema-compat=invalid"]);
    assert.equal(badVal.code, 1);
    assert.match(badVal.stderr, /Invalid --schema-compat/);

    const missingVal = await sendMessagesToServer([], {}, ["--schema-compat"]);
    assert.equal(missingVal.code, 1);
    assert.match(missingVal.stderr, /Missing value for --schema-compat/);

    const unknownFlag = await sendMessagesToServer([], {}, ["--does-not-exist"]);
    assert.equal(unknownFlag.code, 1);
    assert.match(unknownFlag.stderr, /Unknown argument/);

    const helpRes = await sendMessagesToServer([], {}, ["--help"]);
    assert.equal(helpRes.code, 0);
    assert.match(helpRes.stdout, /--schema-compat/);
  });

  it("enforces zero runtime dependencies, bundle size budget, and portable bin packaging", async () => {
    const pkgPath = path.resolve(process.cwd(), "package.json");
    const pkg = JSON.parse(await fs.readFile(pkgPath, "utf8")) as {
      dependencies?: Record<string, string>;
      bin?: Record<string, string>;
      files?: string[];
    };

    assert.equal(
      Object.keys(pkg.dependencies ?? {}).length,
      0,
      "agy-fast must keep zero runtime dependencies",
    );
    assert.equal(pkg.bin?.["agy-fast"], "./scripts/install.mjs");
    assert.equal(pkg.bin?.["agy-fast-mcp"], "./dist/mcp-server.mjs");
    assert.ok(Array.isArray(pkg.files) && pkg.files.includes("dist/*.mjs"));
    assert.ok(Array.isArray(pkg.files) && pkg.files.includes("scripts/install.mjs"));

    const serverBuf = await fs.readFile(MCP_SERVER_SCRIPT);
    assert.ok(
      serverBuf.subarray(0, 32).toString("utf8").startsWith("#!/usr/bin/env node\n"),
      "dist/mcp-server.mjs must start with a node shebang for portable npx/bin execution",
    );
    // Keep readable unminified ESM output (`minify: false` in scripts/build.mjs)
    // while still guarding against accidental heavy dependency bloat.
    const MAX_MCP_BUNDLE_BYTES = 1024 * 1024;
    assert.ok(
      serverBuf.byteLength <= MAX_MCP_BUNDLE_BYTES,
      `dist/mcp-server.mjs is ${serverBuf.byteLength} bytes, exceeding ${MAX_MCP_BUNDLE_BYTES}-byte anti-bloat budget`,
    );
  });

  it("filters registered MCP tools via --tools and AGY_FAST_TOOLS and rejects invalid tool names", async () => {
    const runWithArgs = (
      cliArgs: string[],
      rawChunks: string[],
      extraEnv: Record<string, string | undefined> = {},
    ): Promise<{ code: number | null; stdout: string; stderr: string }> =>
      new Promise((resolve, reject) => {
        const child = spawn(process.execPath, [MCP_SERVER_SCRIPT, ...cliArgs], {
          stdio: ["pipe", "pipe", "pipe"],
          env: buildCleanServerEnv(extraEnv),
          windowsHide: true,
        });
        let stdout = "";
        let stderr = "";
        const timer = setTimeout(() => {
          child.kill("SIGKILL");
          reject(new Error(`runWithArgs timed out for args: ${cliArgs.join(" ")}`));
        }, 6_000);
        timer.unref();
        child.stdout.on("data", (d) => {
          stdout += d.toString("utf8");
        });
        child.stderr.on("data", (d) => {
          stderr += d.toString("utf8");
        });
        child.on("error", (err) => {
          clearTimeout(timer);
          reject(err);
        });
        child.on("close", (code) => {
          clearTimeout(timer);
          resolve({ code, stdout, stderr });
        });
        for (const chunk of rawChunks) child.stdin.write(chunk);
        child.stdin.end();
      });

    const listReq = [
      `${JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "initialize",
        params: { protocolVersion: "2024-11-05", capabilities: {}, clientInfo: { name: "codex", version: "1.0.0" } },
      })}\n`,
      `${JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" })}\n`,
      `${JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/list" })}\n`,
      `${JSON.stringify({ jsonrpc: "2.0", id: 3, method: "tools/call", params: { name: "apply_edits", arguments: { edits: [] } } })}\n`,
    ];

    // 1. --tools comma-separated subset exposes only selected tools and rejects excluded tool calls
    const subsetRes = await runWithArgs(["--tools", "batch_search,quick_outline,run_checks"], listReq);
    assert.equal(subsetRes.code, 0, subsetRes.stderr);
    const subsetLines = subsetRes.stdout.trim().split("\n").map((l) => JSON.parse(l) as Record<string, unknown>);
    const toolsList = ((subsetLines[1]!.result as { tools: Array<{ name: string }> }).tools).map((t) => t.name);
    assert.deepEqual(toolsList, ["batch_search", "quick_outline", "run_checks"]);
    const excludedCallErr = subsetLines[2]!.error as { code: number; message: string };
    assert.equal(excludedCallErr.code, -32602);
    assert.match(excludedCallErr.message, /Unknown tool/i);

    // 2. AGY_FAST_TOOLS env var fallback works and --tools=... overrides it
    const envRes = await runWithArgs([], listReq.slice(0, 3), { AGY_FAST_TOOLS: "quick_outline,run_checks" });
    assert.equal(envRes.code, 0, envRes.stderr);
    const envLines = envRes.stdout.trim().split("\n").map((l) => JSON.parse(l) as Record<string, unknown>);
    assert.deepEqual(
      ((envLines[1]!.result as { tools: Array<{ name: string }> }).tools).map((t) => t.name),
      ["quick_outline", "run_checks"],
    );

    const overrideRes = await runWithArgs(["--tools=batch_search"], listReq.slice(0, 3), { AGY_FAST_TOOLS: "run_checks" });
    assert.equal(overrideRes.code, 0, overrideRes.stderr);
    const overrideLines = overrideRes.stdout.trim().split("\n").map((l) => JSON.parse(l) as Record<string, unknown>);
    assert.deepEqual(
      ((overrideLines[1]!.result as { tools: Array<{ name: string }> }).tools).map((t) => t.name),
      ["batch_search"],
    );

    // 3. Invalid tool name, empty --tools, missing --tools value, duplicate invalid --tools, unknown flags, or extra args fail fast
    for (const badArgs of [
      ["--tools", "not_a_tool"],
      ["--tools="],
      ["--tools"],
      ["--tools", "bogus", "--tools", "batch_search"],
      ["--tool=batch_search"],
      ["--tools", "batch_search", "quick_outline"],
      ["--tools=batch_search", "--cli", "search", "foo"],
    ]) {
      const badRes = await runWithArgs(badArgs, []);
      assert.equal(badRes.code, 1, `Expected exit 1 for ${badArgs.join(" ")}`);
      assert.ok(badRes.stderr.length > 0);
    }

    // 4. --help succeeds even when AGY_FAST_TOOLS is invalid
    const helpRes = await runWithArgs(["--help"], [], { AGY_FAST_TOOLS: "bogus" });
    assert.equal(helpRes.code, 0, helpRes.stderr);
    assert.match(helpRes.stdout, /--tools/);

    // 5. Programmatic createAgyFastServer({ tools }) validates empty/unknown entries
    assert.throws(() => createAgyFastServer({ tools: [] }), /empty/i);
    assert.throws(() => createAgyFastServer({ tools: ["bogus" as never] }), /Unknown tool/i);
  });

  it("allows omitted cwd without roots/list when every target path is explicitly absolute, while still blocking relative paths and global scans", async () => {
    const fakeHome = await fs.mkdtemp(path.join(os.tmpdir(), "agy-fast-abs-target-"));
    const proj = path.join(fakeHome, "proj");
    try {
      await fs.mkdir(proj, { recursive: true });
      const appFile = path.join(proj, "app.ts");
      const editFile = path.join(proj, "edit.ts");
      await fs.writeFile(appFile, "export function absTargetFn() {\n  return 1;\n}\n", "utf8");
      await fs.writeFile(editFile, "export function editableFn() {\n  return 1;\n}\n", "utf8");

      const runInHome = (msgs: unknown[]): Promise<{ code: number | null; stdout: string; stderr: string }> =>
        new Promise((resolve, reject) => {
          const child = spawn(process.execPath, [MCP_SERVER_SCRIPT], {
            cwd: fakeHome,
            stdio: ["pipe", "pipe", "pipe"],
            windowsHide: true,
            env: buildCleanServerEnv({ HOME: fakeHome, USERPROFILE: fakeHome }),
          });
          let stdout = "";
          let stderr = "";
          const timer = setTimeout(() => {
            child.kill("SIGKILL");
            reject(new Error("MCP server test timed out"));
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
          for (const m of msgs) child.stdin.write(`${JSON.stringify(m)}\n`);
          child.stdin.end();
        });

      const res = await runInHome([
        {
          jsonrpc: "2.0",
          id: 1,
          method: "initialize",
          params: { protocolVersion: "2025-11-25", capabilities: {}, clientInfo: { name: "no-roots-host", version: "1.0.0" } },
        },
        { jsonrpc: "2.0", method: "notifications/initialized" },
        // Explicit absolute targets succeed even without cwd/roots (separate editFile avoids read/write concurrency race)
        { jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "quick_outline", arguments: { files: [appFile] } } },
        { jsonrpc: "2.0", id: 3, method: "tools/call", params: { name: "read_slices", arguments: { lineRanges: [`${appFile}:1-2, 3-3`], slices: [`${appFile}:1-1`] } } },
        { jsonrpc: "2.0", id: 4, method: "tools/call", params: { name: "batch_search", arguments: { queries: [{ type: "text", pattern: "absTargetFn", path: proj }] } } },
        { jsonrpc: "2.0", id: 5, method: "tools/call", params: { name: "apply_edits", arguments: { verify: "   ", edits: [{ path: editFile, hunks: [{ target: "return 1;", replacement: "return 2;" }] }] } } },
        { jsonrpc: "2.0", id: 6, method: "tools/call", params: { name: "run_checks", arguments: { commands: [{ command: `${JSON.stringify(process.execPath)} -e "console.log('ABS_OK')"`, cwd: proj }] } } },
        // Explicit absolute read_slices.symbols (shorthand & object form) also succeed without cwd/roots
        { jsonrpc: "2.0", id: 9, method: "tools/call", params: { name: "read_slices", arguments: { symbols: [`${appFile}::absTargetFn`] } } },
        { jsonrpc: "2.0", id: 10, method: "tools/call", params: { name: "read_slices", arguments: { symbols: [{ path: appFile, names: ["absTargetFn"] }] } } },
        // Mixed relative + absolute (including outlines + relative symbols), or apply_edits with string verify without cwd, MUST still fail fast
        { jsonrpc: "2.0", id: 7, method: "tools/call", params: { name: "quick_outline", arguments: { paths: [appFile, "rel.ts"] } } },
        { jsonrpc: "2.0", id: 8, method: "tools/call", params: { name: "apply_edits", arguments: { edits: [{ path: editFile, hunks: [{ target: "return 2;", replacement: "return 3;" }] }], verify: "echo hi" } } },
        { jsonrpc: "2.0", id: 11, method: "tools/call", params: { name: "read_slices", arguments: { outlines: [appFile], symbols: ["other.ts::beta"] } } },
        { jsonrpc: "2.0", id: 12, method: "tools/call", params: { name: "read_slices", arguments: { outlines: [appFile], symbols: [{ path: "other.ts", names: ["beta"] }] } } },
      ]);
      assert.equal(res.code, 0, res.stderr);
      const lines = res.stdout.trim().split("\n").map((l) => JSON.parse(l) as { id?: number; result?: { isError?: boolean; content?: Array<{ text?: string }> } });
      for (const id of [2, 3, 4, 5, 6, 9, 10]) {
        const r = lines.find((l) => l.id === id);
        assert.equal(r?.result?.isError, false, `Expected call id=${id} to succeed: ${r?.result?.content?.[0]?.text}`);
      }
      assert.match(lines.find((l) => l.id === 2)?.result?.content?.[0]?.text ?? "", /absTargetFn/);
      assert.match(lines.find((l) => l.id === 3)?.result?.content?.[0]?.text ?? "", /return 1;/);
      assert.match(lines.find((l) => l.id === 4)?.result?.content?.[0]?.text ?? "", /absTargetFn/);
      assert.match(lines.find((l) => l.id === 9)?.result?.content?.[0]?.text ?? "", /--- \[function\] absTargetFn/);
      assert.match(lines.find((l) => l.id === 10)?.result?.content?.[0]?.text ?? "", /--- \[function\] absTargetFn/);
      assert.match(await fs.readFile(editFile, "utf8"), /return 2;/);
      for (const id of [7, 8, 11, 12]) {
        const r = lines.find((l) => l.id === id);
        assert.equal(r?.result?.isError, true, `Expected call id=${id} to fail fast`);
        assert.match(r?.result?.content?.[0]?.text ?? "", /'cwd' is required/i);
      }
    } finally {
      await fs.rm(fakeHome, { recursive: true, force: true });
    }
  });

  it("infers repo/project root cwd for explicit absolute related.pattern without roots/list (Audit fix #4)", async () => {
    const fakeHome = await fs.mkdtemp(path.join(os.tmpdir(), "agy-fast-rel-infer-"));
    try {
      // Seed a stray package.json, decoy file, and direct $HOME target to verify upward walk
      // NEVER climbs into $HOME and direct $HOME related targets fail fast instead of scanning $HOME
      await fs.writeFile(path.join(fakeHome, "package.json"), '{"name":"home-decoy"}\n', "utf8");
      const strayHomeFile = path.join(fakeHome, "stray.ts");
      await fs.writeFile(strayHomeFile, "export const strayVal = 1;\n", "utf8");
      await fs.writeFile(
        path.join(fakeHome, "home_decoy.ts"),
        'import { leafFn } from "./loose/sub/leaf.js";\nimport { strayVal } from "./stray.js";\nexport const d = [leafFn, strayVal];\n',
        "utf8",
      );

      // 1. Git repository with nested target, ../ relative import, root test/, reverse importer, and git co-change
      const gitRepo = path.join(fakeHome, "git-repo");
      await fs.mkdir(path.join(gitRepo, "src", "core"), { recursive: true });
      await fs.mkdir(path.join(gitRepo, "src", "sub"), { recursive: true });
      await fs.mkdir(path.join(gitRepo, "test"), { recursive: true });
      const gitEngine = path.join(gitRepo, "src", "core", "engine.ts");
      await fs.writeFile(path.join(gitRepo, "src", "sub", "index.ts"), "export const s = 1;\n", "utf8");
      await fs.writeFile(
        gitEngine,
        'import { s } from "../sub";\nexport function runGitEngine() { return s; }\n',
        "utf8",
      );
      await fs.writeFile(
        path.join(gitRepo, "src", "app.ts"),
        'import { runGitEngine } from "./core/engine.js";\nexport const main = () => runGitEngine();\n',
        "utf8",
      );
      await fs.writeFile(
        path.join(gitRepo, "test", "engine.test.ts"),
        'import { runGitEngine } from "../src/core/engine.js";\nconsole.log(runGitEngine());\n',
        "utf8",
      );
      await fs.writeFile(path.join(gitRepo, "src", "config.ts"), "export const cfg = 1;\n", "utf8");
      execFileSync("git", ["init", "-q"], { cwd: gitRepo });
      execFileSync("git", ["config", "user.email", "test@example.com"], { cwd: gitRepo });
      execFileSync("git", ["config", "user.name", "Test User"], { cwd: gitRepo });
      execFileSync("git", ["config", "commit.gpgsign", "false"], { cwd: gitRepo });
      execFileSync("git", ["add", "."], { cwd: gitRepo });
      execFileSync("git", ["commit", "-q", "-m", "c1"], { cwd: gitRepo });
      await fs.appendFile(gitEngine, "// v2\n");
      await fs.appendFile(path.join(gitRepo, "src", "config.ts"), "// v2\n");
      execFileSync("git", ["add", "src/core/engine.ts", "src/config.ts"], { cwd: gitRepo });
      execFileSync("git", ["commit", "-q", "-m", "c2"], { cwd: gitRepo });

      // 2. Non-git project with package.json manifest fallback
      const pkgProj = path.join(fakeHome, "pkg-proj");
      await fs.mkdir(path.join(pkgProj, "src", "core"), { recursive: true });
      await fs.mkdir(path.join(pkgProj, "src", "sub"), { recursive: true });
      await fs.mkdir(path.join(pkgProj, "test"), { recursive: true });
      await fs.writeFile(path.join(pkgProj, "package.json"), '{"name":"pkg-proj"}\n', "utf8");
      const pkgEngine = path.join(pkgProj, "src", "core", "engine.ts");
      await fs.writeFile(path.join(pkgProj, "src", "sub", "index.ts"), "export const s = 2;\n", "utf8");
      await fs.writeFile(pkgEngine, 'import { s } from "../sub";\nexport const p = s;\n', "utf8");
      await fs.writeFile(path.join(pkgProj, "test", "engine.test.ts"), "export const t = true;\n", "utf8");

      // 3. Manifest-less nested folder inside fakeHome (must stop before fakeHome's stray package.json)
      const looseSub = path.join(fakeHome, "loose", "sub");
      await fs.mkdir(looseSub, { recursive: true });
      const leafFile = path.join(looseSub, "leaf.ts");
      await fs.writeFile(path.join(looseSub, "peer.ts"), "export const peer = 1;\n", "utf8");
      await fs.writeFile(leafFile, 'import { peer } from "./peer.js";\nexport function leafFn() { return peer; }\n', "utf8");

      const runInHome = (msgs: unknown[]): Promise<{ code: number | null; stdout: string; stderr: string }> =>
        new Promise((resolve, reject) => {
          const child = spawn(process.execPath, [MCP_SERVER_SCRIPT], {
            cwd: fakeHome,
            stdio: ["pipe", "pipe", "pipe"],
            windowsHide: true,
            env: buildCleanServerEnv({ HOME: fakeHome, USERPROFILE: fakeHome }),
          });
          let stdout = "";
          let stderr = "";
          const timer = setTimeout(() => {
            child.kill("SIGKILL");
            reject(new Error("MCP server test timed out"));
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
          for (const m of msgs) child.stdin.write(`${JSON.stringify(m)}\n`);
          child.stdin.end();
        });

      const res = await runInHome([
        {
          jsonrpc: "2.0",
          id: 1,
          method: "initialize",
          params: { protocolVersion: "2025-11-25", capabilities: {}, clientInfo: { name: "no-roots-host", version: "1.0.0" } },
        },
        { jsonrpc: "2.0", method: "notifications/initialized" },
        // 1. Absolute related.pattern inside git repo -> walks up to gitRepo root
        { jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "batch_search", arguments: { queries: [{ type: "related", pattern: gitEngine }] } } },
        // 2. Absolute related.pattern inside non-git package.json project -> walks up to pkgProj root
        { jsonrpc: "2.0", id: 3, method: "tools/call", params: { name: "batch_search", arguments: { queries: [{ type: "related", pattern: pkgEngine }] } } },
        // 3. Manifest-less folder inside $HOME (which has stray package.json) -> stays in loose/sub, never scans $HOME
        { jsonrpc: "2.0", id: 4, method: "tools/call", params: { name: "batch_search", arguments: { queries: [{ type: "related", pattern: leafFile }] } } },
        // 4. Relative related.pattern without cwd -> fails fast
        { jsonrpc: "2.0", id: 5, method: "tools/call", params: { name: "batch_search", arguments: { queries: [{ type: "related", pattern: "src/core/engine.ts" }] } } },
        // 5. Mixed absolute related + unscoped sibling text query -> fails fast
        { jsonrpc: "2.0", id: 6, method: "tools/call", params: { name: "batch_search", arguments: { queries: [{ type: "related", pattern: gitEngine }, { type: "text", pattern: "runGitEngine" }] } } },
        // 6. Explicit absolute related.pattern directly inside $HOME -> fails fast (must NOT scan $HOME)
        { jsonrpc: "2.0", id: 7, method: "tools/call", params: { name: "batch_search", arguments: { queries: [{ type: "related", pattern: strayHomeFile }] } } },
        // 7. Mixed explicit absolute workspace text query + direct $HOME related.pattern -> fails fast (no absTargets fallback)
        { jsonrpc: "2.0", id: 8, method: "tools/call", params: { name: "batch_search", arguments: { queries: [{ type: "text", pattern: "runGitEngine", path: gitEngine }, { type: "related", pattern: strayHomeFile }] } } },
      ]);
      assert.equal(res.code, 0, res.stderr);
      const lines = res.stdout.trim().split("\n").map((l) => JSON.parse(l) as { id?: number; result?: { isError?: boolean; content?: Array<{ text?: string }> } });

      // Verify git repo root inference
      const rGit = lines.find((l) => l.id === 2);
      assert.equal(rGit?.result?.isError, false, rGit?.result?.content?.[0]?.text);
      const tGit = rGit?.result?.content?.[0]?.text ?? "";
      assert.match(tGit, /Imports:\n  src\/sub\/index\.ts/);
      assert.match(tGit, /Imported by:\n[\s\S]*src\/app\.ts/);
      assert.match(tGit, /Imported by:\n[\s\S]*test\/engine\.test\.ts/);
      assert.match(tGit, /Tests:\n  test\/engine\.test\.ts/);
      assert.match(tGit, /Git co-change:\n[\s\S]*src\/config\.ts \(2\/2\)/);

      // Verify non-git manifest fallback root inference
      const rPkg = lines.find((l) => l.id === 3);
      assert.equal(rPkg?.result?.isError, false, rPkg?.result?.content?.[0]?.text);
      const tPkg = rPkg?.result?.content?.[0]?.text ?? "";
      assert.match(tPkg, /Imports:\n  src\/sub\/index\.ts/);
      assert.match(tPkg, /Tests:\n  test\/engine\.test\.ts/);

      // Verify upward walk stops before $HOME (does not pick up home_decoy.ts)
      const rLoose = lines.find((l) => l.id === 4);
      assert.equal(rLoose?.result?.isError, false, rLoose?.result?.content?.[0]?.text);
      const tLoose = rLoose?.result?.content?.[0]?.text ?? "";
      assert.match(tLoose, /Imports:\n  peer\.ts/);
      assert.doesNotMatch(tLoose, /home_decoy\.ts/);

      // Verify fail-fast on relative related.pattern, mixed unscoped sibling query, and direct $HOME related targets
      for (const id of [5, 6, 7, 8]) {
        const rErr = lines.find((l) => l.id === id);
        assert.equal(rErr?.result?.isError, true, `Expected call id=${id} to fail fast`);
        assert.match(rErr?.result?.content?.[0]?.text ?? "", /'cwd' is required/i);
      }
    } finally {
      await fs.rm(fakeHome, { recursive: true, force: true });
    }
  });

  it("handles nearestExistingDirSync, common existing ancestor for apply_edits, and multi-target fallback without roots/list", async () => {
    const fakeHome = await fs.mkdtemp(path.join(os.tmpdir(), "agy-fast-cwd-fallback-"));
    try {
      const repo = path.join(fakeHome, "repo");
      const otherRepo = path.join(fakeHome, "other-repo");
      const repoSrc = path.join(repo, "src");
      const repoSubA = path.join(repo, "sub-a");
      const repoSubB = path.join(repo, "sub-b");
      await fs.mkdir(repoSrc, { recursive: true });
      await fs.mkdir(repoSubA, { recursive: true });
      await fs.mkdir(repoSubB, { recursive: true });
      await fs.mkdir(otherRepo, { recursive: true });

      const repoFileB = path.join(repo, "b.ts");
      const subAFile = path.join(repoSubA, "a.ts");
      const subBFile = path.join(repoSubB, "b.ts");
      const srcTarget = path.join(repoSrc, "needle.ts");
      const otherRepoFile = path.join(otherRepo, "c.ts");
      await fs.writeFile(repoFileB, "export const bVal = 1;\n", "utf8");
      await fs.writeFile(subAFile, "export const subA = 1;\n", "utf8");
      await fs.writeFile(subBFile, "export const subB = 1;\n", "utf8");
      await fs.writeFile(srcTarget, "export function multiTargetNeedle() { return 42; }\n", "utf8");
      await fs.writeFile(otherRepoFile, "export const other = 1;\n", "utf8");

      const fakeEnv: NodeJS.ProcessEnv = { HOME: fakeHome, USERPROFILE: fakeHome };
      const newDirFileA = path.join(repo, "new-dir", "a.ts");
      const missingRepoSub = path.join(repo, "missing", "sub");
      const missingHomeSub = path.join(fakeHome, "missing", "sub");
      const missingRepoCheckDir = path.join(repo, "missing-check-dir");
      const missingHomeCheckDir = path.join(fakeHome, "missing-home-check-dir");
      const fsRoot = path.parse(fakeHome).root;
      const missingTopFile = path.join(fsRoot, "agy-fast-nonexistent-top-dir-99999", "a.ts");

      // Unit checks:
      // 1. apply_edits creating /repo/new-dir/a.ts while editing /repo/b.ts -> infers /repo
      assert.equal(
        inferCwdFromAllAbsoluteToolArgs(
          "apply_edits",
          {
            edits: [
              { path: newDirFileA, create: "export const a = 1;\n" },
              { path: repoFileB, hunks: [{ target: "bVal = 1;", replacement: "bVal = 2;" }] },
            ],
          },
          process.platform,
          fakeEnv,
        ),
        repo,
      );
      // 1b. apply_edits across sibling subdirs -> infers common existing ancestor /repo
      assert.equal(
        inferCwdFromAllAbsoluteToolArgs(
          "apply_edits",
          {
            edits: [
              { path: subAFile, hunks: [{ target: "subA = 1;", replacement: "subA = 2;" }] },
              { path: subBFile, hunks: [{ target: "subB = 1;", replacement: "subB = 2;" }] },
            ],
          },
          process.platform,
          fakeEnv,
        ),
        repo,
      );
      // 1c. apply_edits whose common existing ancestor is $HOME or filesystem root MUST refuse (return null)
      assert.equal(
        inferCwdFromAllAbsoluteToolArgs(
          "apply_edits",
          {
            edits: [
              { path: repoFileB, hunks: [] },
              { path: otherRepoFile, hunks: [] },
            ],
          },
          process.platform,
          fakeEnv,
        ),
        null,
      );
      assert.equal(
        inferCwdFromAllAbsoluteToolArgs(
          "apply_edits",
          { edits: [{ path: missingTopFile, create: "x" }] },
          process.platform,
          fakeEnv,
        ),
        null,
      );

      // 2. batch_search missing first path + valid second path
      assert.equal(
        inferCwdFromAllAbsoluteToolArgs(
          "batch_search",
          {
            queries: [
              { type: "text", pattern: "multiTargetNeedle", path: missingRepoSub },
              { type: "text", pattern: "multiTargetNeedle", path: repoSrc },
            ],
          },
          process.platform,
          fakeEnv,
        ),
        repo,
      );
      // 2b. When first missing path walks up to $HOME (non-workspace), multi-target fallback picks second path
      assert.equal(
        inferCwdFromAllAbsoluteToolArgs(
          "batch_search",
          {
            queries: [
              { type: "text", pattern: "multiTargetNeedle", path: missingHomeSub },
              { type: "text", pattern: "multiTargetNeedle", path: repoSrc },
            ],
          },
          process.platform,
          fakeEnv,
        ),
        repoSrc,
      );

      // 3. run_checks missing first commands[0].cwd walks up to existing dir or falls back to commands[1].cwd
      assert.equal(
        inferCwdFromAllAbsoluteToolArgs(
          "run_checks",
          {
            commands: [
              { command: "echo a", cwd: missingRepoCheckDir },
              { command: "echo b", cwd: repo },
            ],
          },
          process.platform,
          fakeEnv,
        ),
        repo,
      );
      assert.equal(
        inferCwdFromAllAbsoluteToolArgs(
          "run_checks",
          {
            commands: [
              { command: "echo a", cwd: missingHomeCheckDir },
              { command: "echo b", cwd: repo },
            ],
          },
          process.platform,
          fakeEnv,
        ),
        repo,
      );

      // End-to-end MCP checks started inside fakeHome without roots/list
      const runInHome = (msgs: unknown[]): Promise<{ code: number | null; stdout: string; stderr: string }> =>
        new Promise((resolve, reject) => {
          const child = spawn(process.execPath, [MCP_SERVER_SCRIPT], {
            cwd: fakeHome,
            stdio: ["pipe", "pipe", "pipe"],
            windowsHide: true,
            env: buildCleanServerEnv(fakeEnv),
          });
          let stdout = "";
          let stderr = "";
          const timer = setTimeout(() => {
            child.kill("SIGKILL");
            reject(new Error("MCP server test timed out"));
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
          for (const m of msgs) child.stdin.write(`${JSON.stringify(m)}\n`);
          child.stdin.end();
        });

      const res = await runInHome([
        {
          jsonrpc: "2.0",
          id: 1,
          method: "initialize",
          params: { protocolVersion: "2025-11-25", capabilities: {}, clientInfo: { name: "hub", version: "2.34.0" } },
        },
        { jsonrpc: "2.0", method: "notifications/initialized" },
        // Case 1: apply_edits creating /repo/new-dir/a.ts while editing /repo/b.ts
        {
          jsonrpc: "2.0",
          id: 2,
          method: "tools/call",
          params: {
            name: "apply_edits",
            arguments: {
              edits: [
                { path: newDirFileA, create: "export const createdA = 1;\n" },
                { path: repoFileB, hunks: [{ target: "bVal = 1;", replacement: "bVal = 2;" }] },
              ],
            },
          },
        },
        // Case 1b: apply_edits across sibling subdirs /repo/sub-a/a.ts & /repo/sub-b/b.ts
        {
          jsonrpc: "2.0",
          id: 3,
          method: "tools/call",
          params: {
            name: "apply_edits",
            arguments: {
              edits: [
                { path: subAFile, hunks: [{ target: "subA = 1;", replacement: "subA = 2;" }] },
                { path: subBFile, hunks: [{ target: "subB = 1;", replacement: "subB = 2;" }] },
              ],
            },
          },
        },
        // Case 1c: apply_edits spanning disjoint repos under $HOME -> refuses $HOME common ancestor
        {
          jsonrpc: "2.0",
          id: 4,
          method: "tools/call",
          params: {
            name: "apply_edits",
            arguments: {
              edits: [
                { path: repoFileB, hunks: [{ target: "bVal = 2;", replacement: "bVal = 3;" }] },
                { path: otherRepoFile, hunks: [{ target: "other = 1;", replacement: "other = 2;" }] },
              ],
            },
          },
        },
        // Case 2: batch_search with missing first path (/repo/missing/sub) and valid second path (/repo/src)
        {
          jsonrpc: "2.0",
          id: 5,
          method: "tools/call",
          params: {
            name: "batch_search",
            arguments: {
              queries: [
                { type: "text", pattern: "multiTargetNeedle", path: missingRepoSub },
                { type: "text", pattern: "multiTargetNeedle", path: repoSrc },
              ],
            },
          },
        },
        // Case 2b: batch_search with first path walking up to $HOME + valid second path
        {
          jsonrpc: "2.0",
          id: 6,
          method: "tools/call",
          params: {
            name: "batch_search",
            arguments: {
              queries: [
                { type: "text", pattern: "multiTargetNeedle", path: missingHomeSub },
                { type: "text", pattern: "multiTargetNeedle", path: repoSrc },
              ],
            },
          },
        },
        // Case 3: run_checks with missing first commands[0].cwd -> reaches per-command cwd error, not top-level cwd error
        {
          jsonrpc: "2.0",
          id: 7,
          method: "tools/call",
          params: {
            name: "run_checks",
            arguments: {
              commands: [
                { command: "echo bad", cwd: missingRepoCheckDir },
                { command: "echo ok", cwd: repo },
              ],
            },
          },
        },
        // Case 3b: run_checks with missing first commands[0].cwd under $HOME -> falls back to commands[1].cwd
        {
          jsonrpc: "2.0",
          id: 8,
          method: "tools/call",
          params: {
            name: "run_checks",
            arguments: {
              commands: [
                { command: "echo bad", cwd: missingHomeCheckDir },
                { command: "echo ok", cwd: repo },
              ],
            },
          },
        },
      ]);
      assert.equal(res.code, 0, res.stderr);
      const lines = res.stdout.trim().split("\n").map((l) => JSON.parse(l) as { id?: number; result?: { isError?: boolean; content?: Array<{ text?: string }> } });

      // Case 1 & 1b succeed and write expected contents
      assert.equal(lines.find((l) => l.id === 2)?.result?.isError, false, lines.find((l) => l.id === 2)?.result?.content?.[0]?.text);
      assert.match(await fs.readFile(newDirFileA, "utf8"), /createdA = 1/);
      assert.match(await fs.readFile(repoFileB, "utf8"), /bVal = 2/);

      assert.equal(lines.find((l) => l.id === 3)?.result?.isError, false, lines.find((l) => l.id === 3)?.result?.content?.[0]?.text);
      assert.match(await fs.readFile(subAFile, "utf8"), /subA = 2/);
      assert.match(await fs.readFile(subBFile, "utf8"), /subB = 2/);

      // Case 1c refuses $HOME common ancestor
      const rDisjoint = lines.find((l) => l.id === 4);
      assert.equal(rDisjoint?.result?.isError, true);
      assert.match(rDisjoint?.result?.content?.[0]?.text ?? "", /'cwd' is required/i);

      // Case 2 & 2b: Query 1 reports path-not-found, Query 2 finds multiTargetNeedle without rg spawn ENOENT
      for (const id of [5, 6]) {
        const rSearch = lines.find((l) => l.id === id);
        assert.equal(rSearch?.result?.isError, false, rSearch?.result?.content?.[0]?.text);
        const txt = rSearch?.result?.content?.[0]?.text ?? "";
        assert.match(txt, /Path does not exist/);
        assert.match(txt, /multiTargetNeedle/);
      }

      // Case 3 & 3b: run_checks reports specific commands[0].cwd error (not generic cwd error or "'cwd' is required")
      for (const id of [7, 8]) {
        const rCheck = lines.find((l) => l.id === id);
        assert.equal(rCheck?.result?.isError, true);
        assert.match(rCheck?.result?.content?.[0]?.text ?? "", /commands\[0\]\.cwd does not exist/);
      }
    } finally {
      await fs.rm(fakeHome, { recursive: true, force: true });
    }
  });

  it("refuses strict ancestors of $HOME and symlink escapes across $HOME in inferred cwd", async () => {
    const usersRoot = await fs.mkdtemp(path.join(os.tmpdir(), "agy-fast-users-root-"));
    try {
      const aliceHome = path.join(usersRoot, "alice");
      const aliceRepo = path.join(aliceHome, "repo");
      const bobHome = path.join(usersRoot, "bob");
      const bobSecret = path.join(bobHome, "secret");
      await fs.mkdir(aliceRepo, { recursive: true });
      await fs.mkdir(bobSecret, { recursive: true });

      const aliceFile = path.join(aliceRepo, "a.ts");
      const bobFile = path.join(bobSecret, "b.ts");
      const usersStray = path.join(usersRoot, "stray.ts");
      await fs.writeFile(aliceFile, "export const alice = 1;\n", "utf8");
      await fs.writeFile(bobFile, "export const bob = 1;\n", "utf8");
      await fs.writeFile(usersStray, "export const usersStray = 1;\n", "utf8");
      await fs.writeFile(path.join(usersRoot, "package.json"), '{"name":"users-decoy"}\n', "utf8");

      const aliceEnv: NodeJS.ProcessEnv = { HOME: aliceHome, USERPROFILE: aliceHome };

      // 1. Sibling user paths whose common ancestor is a strict ancestor of $HOME (usersRoot) MUST be rejected
      assert.equal(
        inferCwdFromAllAbsoluteToolArgs(
          "apply_edits",
          {
            edits: [
              { path: aliceFile, hunks: [] },
              { path: bobFile, hunks: [] },
            ],
          },
          process.platform,
          aliceEnv,
        ),
        null,
      );

      // 2. Nonexistent child directly under strict ancestor of $HOME (or ~/../...) MUST be rejected
      assert.equal(
        inferCwdFromAllAbsoluteToolArgs(
          "apply_edits",
          { edits: [{ path: path.join(usersRoot, "nonexistent", "a.ts"), create: "x" }] },
          process.platform,
          aliceEnv,
        ),
        null,
      );
      assert.equal(
        inferCwdFromAllAbsoluteToolArgs(
          "apply_edits",
          { edits: [{ path: "~/../nonexistent/a.ts", create: "x" }] },
          process.platform,
          aliceEnv,
        ),
        null,
      );

      // 3. batch_search `related` targeting a file directly in a strict ancestor of $HOME MUST fail closed
      assert.equal(
        inferCwdFromAllAbsoluteToolArgs(
          "batch_search",
          { queries: [{ type: "related", pattern: usersStray }] },
          process.platform,
          aliceEnv,
        ),
        null,
      );
      assert.equal(
        inferCwdFromAllAbsoluteToolArgs(
          "batch_search",
          { queries: [{ type: "related", pattern: "~/../stray.ts" }] },
          process.platform,
          aliceEnv,
        ),
        null,
      );

      // 4. Symlink escape across $HOME (/users/alice/repo/a.ts + /users/alice/escape-link/b.ts -> /users/bob/secret)
      //    MUST be rejected and never climb to usersRoot via canonicalized ancestor fallback
      const escapeLink = path.join(aliceHome, "escape-link");
      let createdEscapeLink = false;
      try {
        await fs.symlink(bobSecret, escapeLink, process.platform === "win32" ? "junction" : "dir");
        createdEscapeLink = true;
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code !== "EPERM") throw err;
      }
      if (createdEscapeLink) {
        const linkedBobFile = path.join(escapeLink, "b.ts");
        assert.equal(
          inferCwdFromAllAbsoluteToolArgs(
            "apply_edits",
            {
              edits: [
                { path: aliceFile, hunks: [{ target: "alice = 1;", replacement: "alice = 2;" }] },
                { path: linkedBobFile, hunks: [{ target: "bob = 1;", replacement: "bob = 2;" }] },
              ],
            },
            process.platform,
            aliceEnv,
          ),
          null,
        );

        // Live E2E check: started in aliceHome without roots/list, neither file is modified
        const e2eRes = await new Promise<{ code: number | null; stdout: string; stderr: string }>(
          (resolve, reject) => {
            const child = spawn(process.execPath, [MCP_SERVER_SCRIPT], {
              cwd: aliceHome,
              stdio: ["pipe", "pipe", "pipe"],
              windowsHide: true,
              env: buildCleanServerEnv(aliceEnv),
            });
            let stdout = "";
            let stderr = "";
            const timer = setTimeout(() => {
              child.kill("SIGKILL");
              reject(new Error("MCP server test timed out"));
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
            for (const m of [
              {
                jsonrpc: "2.0",
                id: 1,
                method: "initialize",
                params: { protocolVersion: "2025-11-25", capabilities: {}, clientInfo: { name: "hub", version: "2.34.0" } },
              },
              { jsonrpc: "2.0", method: "notifications/initialized" },
              {
                jsonrpc: "2.0",
                id: 2,
                method: "tools/call",
                params: {
                  name: "apply_edits",
                  arguments: {
                    edits: [
                      { path: aliceFile, hunks: [{ target: "alice = 1;", replacement: "alice = 2;" }] },
                      { path: linkedBobFile, hunks: [{ target: "bob = 1;", replacement: "bob = 2;" }] },
                    ],
                  },
                },
              },
              {
                jsonrpc: "2.0",
                id: 3,
                method: "tools/call",
                params: {
                  name: "apply_edits",
                  arguments: {
                    edits: [
                      { path: aliceFile, hunks: [{ target: "alice = 1;", replacement: "alice = 2;" }] },
                      { path: bobFile, hunks: [{ target: "bob = 1;", replacement: "bob = 2;" }] },
                    ],
                  },
                },
              },
            ]) {
              child.stdin.write(`${JSON.stringify(m)}\n`);
            }
            child.stdin.end();
          },
        );
        assert.equal(e2eRes.code, 0, e2eRes.stderr);
        const e2eLines = e2eRes.stdout
          .trim()
          .split("\n")
          .map((l) => JSON.parse(l) as { id?: number; result?: { isError?: boolean; content?: Array<{ text?: string }> } });
        for (const id of [2, 3]) {
          const resp = e2eLines.find((l) => l.id === id);
          assert.equal(resp?.result?.isError, true, `Expected call id=${id} to fail closed`);
          assert.match(resp?.result?.content?.[0]?.text ?? "", /'cwd' is required/i);
        }
        assert.match(await fs.readFile(aliceFile, "utf8"), /alice = 1;/);
        assert.match(await fs.readFile(bobFile, "utf8"), /bob = 1;/);
      }

      // 5. Legitimate descendant inside $HOME (like Windows CI temp dir under USERPROFILE) still succeeds
      assert.equal(
        inferCwdFromAllAbsoluteToolArgs(
          "apply_edits",
          { edits: [{ path: aliceFile, hunks: [] }] },
          process.platform,
          aliceEnv,
        ),
        aliceRepo,
      );
    } finally {
      await fs.rm(usersRoot, { recursive: true, force: true });
    }
  });

  it("terminates active detached run_checks child process groups on SIGTERM and documents failFast in rules/AGENTS.md", async () => {
    const agentsMd = await fs.readFile(path.resolve(process.cwd(), "rules", "AGENTS.md"), "utf8");
    assert.match(agentsMd, /- `run_checks`:[^\n]*failFast\?: boolean/);
    assert.match(agentsMd, /- `quick_outline`:[^\n]*mode\?: "outline"\|"skeleton"/);
    assert.match(agentsMd, /- `read_slices`:[^\n]*symbols\?: string\[\]/);
    assert.match(agentsMd, /5–8 medium\/large/);
    assert.doesNotMatch(agentsMd, /10[-–]20/);
    assert.match(agentsMd, /- `batch_search`:[^\n]*"symbol"\|"related"[^\n]*enclosing\?/);

    if (process.platform === "win32") return;

    const sigDir = await fs.mkdtemp(path.join(os.tmpdir(), "agy-fast-sigterm-"));
    const markerFile = path.join(sigDir, "orphan.marker");
    try {
      const child = spawn(process.execPath, [MCP_SERVER_SCRIPT], {
        cwd: sigDir,
        stdio: ["pipe", "pipe", "pipe"],
        env: buildCleanServerEnv(),
      });

      const exitPromise = new Promise<number | null>((resolve, reject) => {
        child.on("error", reject);
        child.on("close", (code) => resolve(code));
      });
      const initReady = new Promise<void>((resolve, reject) => {
        let buf = "";
        const timer = setTimeout(() => reject(new Error("Timed out waiting for initialize response")), 5000);
        const onData = (chunk: Buffer) => {
          buf += chunk.toString("utf8");
          if (buf.includes("\n")) {
            clearTimeout(timer);
            child.stdout.off("data", onData);
            resolve();
          }
        };
        child.stdout.on("data", onData);
      });

      child.stdin.write(
        `${JSON.stringify({
          jsonrpc: "2.0",
          id: 1,
          method: "initialize",
          params: { protocolVersion: "2025-11-25", capabilities: {}, clientInfo: { name: "test", version: "1.0.0" } },
        })}\n`,
      );
      await initReady;
      child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" })}\n`);
      child.stdin.write(
        `${JSON.stringify({
          jsonrpc: "2.0",
          id: 2,
          method: "tools/call",
          params: {
            name: "run_checks",
            arguments: {
              cwd: sigDir,
              commands: [
                {
                  name: "sleep-marker",
                  command: `sleep 0.5 && echo SURVIVED > ${JSON.stringify(markerFile)}`,
                },
              ],
            },
          },
        })}\n`,
      );

      await new Promise((r) => setTimeout(r, 150));
      child.kill("SIGTERM");
      const code = await exitPromise;
      assert.equal(code, 0);

      await new Promise((r) => setTimeout(r, 600));
      const markerExists = await fs.access(markerFile).then(() => true, () => false);
      assert.equal(markerExists, false, "Detached child process group survived MCP server SIGTERM");
    } finally {
      await fs.rm(sigDir, { recursive: true, force: true });
    }
  });

  it("separates whole-file <=800-line reads from ranged read_file guidance in rules/AGENTS.md (#152)", async () => {
    const agentsMd = await fs.readFile(path.resolve(process.cwd(), "rules", "AGENTS.md"), "utf8");

    // 1. Unknown <=800-line files must have their own whole-file row without <=200 slicing
    const wholeFileRow = agentsMd
      .split(/\r?\n/)
      .find((line) => line.startsWith("| `1–2` unknown files `<=800` lines |"));
    assert.ok(wholeFileRow, "Expected dedicated routing row for 1–2 unknown files <=800 lines");
    assert.match(wholeFileRow, /whole file; omit `StartLine`\/`EndLine`/);
    assert.doesNotMatch(wholeFileRow, /<=200/);

    // 2. Known ranges / >800-line contiguous reads must be in a separate row with pinpoint vs contiguous guidance
    const rangedRow = agentsMd
      .split(/\r?\n/)
      .find((line) => line.startsWith("| Known ranges") && line.includes("`>800`-line"));
    assert.ok(rangedRow, "Expected dedicated routing row for known ranges and >800-line sections");
    assert.match(rangedRow, /`<=200` pinpoint/);
    assert.match(rangedRow, /`400–800` contiguous/);

    // 3. Rule 2 and Rule 6 must not tell agents/subagents to slice <=800-line files to <=200 lines
    assert.match(agentsMd, /use parallel `read_file` \(whole if `<=800` lines, ranged otherwise\)/);
    const rule6Line = agentsMd.split(/\r?\n/).find((line) => line.startsWith("6. "));
    assert.ok(rule6Line, "Expected Rule 6 subagent & swarm worker brief line");
    assert.doesNotMatch(rule6Line, /parallel ranged `read_file` \(`<=200` lines\)/);
    assert.match(
      rule6Line,
      /parallel `read_file` \(whole if `<=800` lines; `<=200` pinpoint \/ `400–800` contiguous\)/,
    );
  });

  it("supports quick_outline mode='skeleton' over MCP stdio and keeps standard + minimal schemas <= 1280B", async () => {
    const MAX_TOOL_SCHEMA_BYTES = 1280;
    for (const compat of ["standard", "minimal"] as const) {
      const res = await sendMessagesToServer(
        [
          JSON.stringify({
            jsonrpc: "2.0",
            id: 1,
            method: "initialize",
            params: {
              protocolVersion: "2025-03-26",
              capabilities: {},
              clientInfo: { name: "test", version: "1.0.0" },
            },
          }) + "\n",
          JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/list" }) + "\n",
          JSON.stringify({
            jsonrpc: "2.0",
            id: 3,
            method: "tools/call",
            params: {
              name: "quick_outline",
              arguments: { cwd: tmpDir, paths: ["demo.ts"], mode: "skeleton" },
            },
          }) + "\n",
        ],
        {},
        [`--schema-compat=${compat}`],
      );
      assert.equal(res.code, 0, res.stderr);
      assert.equal(res.stderr, "");
      const lines = res.stdout.trim().split("\n").map((l) => JSON.parse(l));
      const tools = lines.find((l) => l.id === 2)?.result?.tools as Array<{
        name: string;
        description: string;
        inputSchema: { properties?: Record<string, unknown> };
      }>;
      for (const name of ["quick_outline", "read_slices"]) {
        const t = tools.find((tool) => tool.name === name)!;
        const bytes = Buffer.byteLength(JSON.stringify(t), "utf8");
        assert.ok(
          bytes <= MAX_TOOL_SCHEMA_BYTES,
          `${name} (${compat}) is ${bytes}B > ${MAX_TOOL_SCHEMA_BYTES}B`,
        );
      }
      const qo = tools.find((tool) => tool.name === "quick_outline")!;
      assert.deepEqual(qo.inputSchema.properties?.mode, {
        type: "string",
        enum: ["outline", "skeleton"],
      });
      const callText = lines.find((l) => l.id === 3)?.result?.content?.[0]?.text ?? "";
      assert.match(callText, /^## Skeleton: demo\.ts/);
      assert.match(callText, /export function greet\(name: string\) \{ \.\.\. \} \/\/ L1-L3/);
      assert.doesNotMatch(callText, /hello \$\{name\}/);
    }
  });

  it("steers run_checks tool description toward run_command for single/stdout calls and keeps schemas <= 1280B (#169)", async () => {
    const MAX_TOOL_SCHEMA_BYTES = 1280;
    for (const compat of ["standard", "minimal"] as const) {
      const res = await sendMessagesToServer(
        [
          JSON.stringify({
            jsonrpc: "2.0",
            id: 1,
            method: "initialize",
            params: {
              protocolVersion: "2025-03-26",
              capabilities: {},
              clientInfo: { name: "test", version: "1.0.0" },
            },
          }) + "\n",
          JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/list" }) + "\n",
        ],
        {},
        [`--schema-compat=${compat}`],
      );
      assert.equal(res.code, 0, res.stderr);
      const lines = res.stdout.trim().split("\n").map((l) => JSON.parse(l));
      const tools = lines.find((l) => l.id === 2)?.result?.tools as Array<{
        name: string;
        description: string;
      }>;
      const rc = tools.find((tool) => tool.name === "run_checks")!;
      const bytes = Buffer.byteLength(JSON.stringify(rc), "utf8");
      assert.ok(bytes <= MAX_TOOL_SCHEMA_BYTES, `run_checks (${compat}) is ${bytes}B > ${MAX_TOOL_SCHEMA_BYTES}B`);
      assert.match(rc.description, /for 1 command or stdout inspection, use run_command/);
      assert.match(rc.description, /use 'full' ONLY to inspect passing \(exit-0\) warnings/);
    }
  });
});

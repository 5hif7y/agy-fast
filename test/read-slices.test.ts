import assert from "node:assert/strict";
import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, before, describe, it } from "node:test";
import {
  extractSkeleton,
  extractSymbols,
  runQuickOutline,
  runReadSlices,
} from "../src/tools/read-slices.js";

describe("read_slices", () => {
  let tmpDir: string;

  before(async () => {
    tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "agy-fast-slices-"));

    await fs.writeFile(
      path.join(tmpDir, "sample.ts"),
      [
        "export interface Config {",
        "  port: number;",
        "}",
        "",
        "export class Server {",
        "  start() {",
        "    return '{not a brace close}';",
        "  }",
        "",
        "  async stop(force: boolean): Promise<void> {",
        "    if (force) {",
        "      return;",
        "    }",
        "  }",
        "}",
        "",
        "export const createApp = (cfg: Config) => {",
        "  return new Server();",
        "};",
      ].join("\n"),
      "utf8",
    );

    await fs.writeFile(
      path.join(tmpDir, "sample.py"),
      [
        "class Worker:",
        "    def run(self):",
        "        return 42",
        "",
        "async def helper():",
        "    return True",
      ].join("\n"),
      "utf8",
    );

    await fs.writeFile(
      path.join(tmpDir, "sample.go"),
      [
        "package main",
        "",
        "type Engine struct {",
        "  Name string",
        "}",
        "",
        "func (e *Engine) Start() {",
        "  println(e.Name)",
        "}",
      ].join("\n"),
      "utf8",
    );

    await fs.writeFile(
      path.join(tmpDir, "sample.rs"),
      [
        "pub struct Cache {",
        "  size: usize,",
        "}",
        "",
        "impl Cache {",
        "  pub fn new(size: usize) -> Self {",
        "    Self { size }",
        "  }",
        "}",
      ].join("\n"),
      "utf8",
    );

    await fs.writeFile(
      path.join(tmpDir, "README.md"),
      [
        "# Title",
        "Intro line.",
        "```bash",
        "# not a heading",
        "```",
        "## Usage",
        "Details here.",
      ].join("\n"),
      "utf8",
    );
  });

  after(async () => {
    await fs.rm(tmpDir, { recursive: true, force: true });
  });

  it("extracts accurate multi-language symbol outlines with line spans", async () => {
    const tsSyms = extractSymbols(
      "sample.ts",
      await fs.readFile(path.join(tmpDir, "sample.ts"), "utf8"),
    );
    assert.deepEqual(
      tsSyms.map((s) => `${s.kind}:${s.name}:${s.startLine}-${s.endLine}`),
      [
        "interface:Config:1-3",
        "class:Server:5-15",
        "method:start:6-8",
        "method:stop:10-14",
        "function:createApp:17-19",
      ],
    );

    const pySyms = extractSymbols(
      "sample.py",
      await fs.readFile(path.join(tmpDir, "sample.py"), "utf8"),
    );
    assert.deepEqual(
      pySyms.map((s) => `${s.kind}:${s.name}:${s.startLine}-${s.endLine}`),
      [
        "class:Worker:1-3",
        "method:run:2-3",
        "function:helper:5-6",
      ],
    );

    const goSyms = extractSymbols(
      "sample.go",
      await fs.readFile(path.join(tmpDir, "sample.go"), "utf8"),
    );
    assert.equal(goSyms.length, 2);
    assert.equal(goSyms[0]?.name, "Engine");
    assert.equal(goSyms[1]?.kind, "method");

    const rsSyms = extractSymbols(
      "sample.rs",
      await fs.readFile(path.join(tmpDir, "sample.rs"), "utf8"),
    );
    assert.ok(rsSyms.some((s) => s.kind === "struct" && s.name === "Cache"));
    assert.ok(rsSyms.some((s) => s.kind === "fn" && s.name === "new"));

    const mdSyms = extractSymbols(
      "README.md",
      await fs.readFile(path.join(tmpDir, "README.md"), "utf8"),
    );
    assert.deepEqual(
      mdSyms.map((s) => s.name),
      ["Title", "Usage"],
    );
  });

  it("returns combined outlines and multi-range slices with clamping and bounds handling", async () => {
    const res = await runReadSlices({
      cwd: tmpDir,
      outlines: ["sample.ts", "sample.py"],
      slices: [
        {
          path: "sample.ts",
          ranges: [
            [1, 3],
            [17, 50], // clamped to EOF (19)
            [99, 120], // out of bounds
          ],
        },
        {
          path: "missing.ts",
          ranges: [[1, 5]],
        },
      ],
    });

    assert.equal(res.isError, false);
    assert.match(res.text, /## Outline: sample\.ts \(19 lines\)/);
    assert.match(res.text, /L5-L15 \[class\] Server/);
    assert.match(res.text, /--- L1-L3 \(of 19\) ---/);
    assert.match(res.text, /1: export interface Config \{/);
    assert.match(res.text, /--- L17-L19 \(of 19\) ---/);
    assert.match(res.text, /out of bounds; file has 19 lines/);
    assert.match(res.text, /## Slice: missing\.ts\nERROR:/);
  });

  it("rejects empty requests", async () => {
    const res = await runReadSlices({ cwd: tmpDir });
    assert.equal(res.isError, true);
  });

  it("handles regex/comment braces, multiline TS methods, Java/C functions, Python docstrings, and 4-space JSON", async () => {
    const tsComplex = [
      "export class Multi {",
      "  async send(",
      "    payload: string,",
      "  ): Promise<void> {",
      "    const re = /\\{not_a_brace\\}/;",
      "    /* { block comment brace }",
      "       another line { */",
      "    return;",
      "  }",
      "}",
      "",
      "export const build = (",
      "  a: number,",
      "  b: number,",
      ") => {",
      "  return a + b;",
      "};",
    ].join("\n");
    const tsSyms = extractSymbols("complex.ts", tsComplex);
    assert.deepEqual(
      tsSyms.map((s) => `${s.kind}:${s.name}:${s.startLine}-${s.endLine}`),
      [
        "class:Multi:1-10",
        "method:send:2-9",
        "function:build:12-17",
      ],
    );

    const javaSyms = extractSymbols(
      "Service.java",
      [
        "public class Service {",
        "  public int add(int a, int b) {",
        "    return a + b;",
        "  }",
        "}",
      ].join("\n"),
    );
    assert.deepEqual(
      javaSyms.map((s) => `${s.kind}:${s.name}:${s.startLine}-${s.endLine}`),
      ["class:Service:1-5", "method:add:2-4"],
    );

    const cSyms = extractSymbols(
      "main.c",
      [
        "int main(int argc, char **argv) {",
        "  return 0;",
        "}",
        "static void helper(void) {",
        "}",
      ].join("\n"),
    );
    assert.deepEqual(
      cSyms.map((s) => `${s.kind}:${s.name}:${s.startLine}-${s.endLine}`),
      ["function:main:1-3", "function:helper:4-5"],
    );

    const pySyms = extractSymbols(
      "doc.py",
      [
        "def foo():",
        '    """',
        "Column 0 docstring line",
        '    """',
        "    return 1",
        "",
        "def bar():",
        "    return 2",
      ].join("\n"),
    );
    assert.deepEqual(
      pySyms.map((s) => `${s.kind}:${s.name}:${s.startLine}-${s.endLine}`),
      ["function:foo:1-5", "function:bar:7-8"],
    );

    const jsonSyms = extractSymbols(
      "pkg.json",
      [
        "{",
        '    "name": "demo",',
        '    "scripts": {',
        '        "test": "node --test"',
        "    }",
        "}",
      ].join("\n"),
    );
    assert.deepEqual(
      jsonSyms.map((s) => `${s.kind}:${s.name}`),
      ["key:name", "key:scripts"],
    );
  });

  it("ends Python symbols after multi-line signatures and includes decorators", () => {
    const pySyms = extractSymbols(
      "model.py",
      [
        "class Model:",
        "    def __init__(",
        "        self,",
        "        size: int,",
        "    ) -> None:",
        "        self.size = size",
        "        self.table = {",
        "    'k': 1,",
        "        }",
        "",
        "    @property",
        "    @functools.lru_cache(",
        "        maxsize=8,",
        "    )",
        "    def area(self) -> int:",
        "        return self.size \\",
        "* 2",
        "",
        "# --- helpers ---",
        "",
        "def build(",
        "    size: int,",
        "):",
        "    return Model(size)",
      ].join("\n"),
    );
    assert.deepEqual(
      pySyms.map((s) => `${s.kind}:${s.name}:${s.startLine}-${s.endLine}`),
      [
        "class:Model:1-17",
        "method:__init__:2-9",
        "method:area:11-17",
        "function:build:21-24",
      ],
    );

    // Comment between stacked decorators still preserves the full decorator range
    const commentBetweenDecos = extractSymbols(
      "decos.py",
      [
        "@outer",
        "# keep outer decorator attached",
        "@inner",
        "def run():",
        '    """',
        "# not a trailing comment",
        '    """',
        "    return 1",
      ].join("\n"),
    );
    assert.deepEqual(
      commentBetweenDecos.map((s) => `${s.kind}:${s.name}:${s.startLine}-${s.endLine}`),
      ["function:run:1-8"],
    );

    // Backslash continuation inside a quoted string must not split the function or emit fake symbols
    const quotedBackslash = extractSymbols(
      "str_cont.py",
      [
        "def f():",
        '    s = "hello \\',
        'def fake(): pass" + (',
        "        1",
        "    )",
        "    return s",
        "",
        "def g():",
        "    return 2",
      ].join("\n"),
    );
    assert.deepEqual(
      quotedBackslash.map((s) => `${s.kind}:${s.name}:${s.startLine}-${s.endLine}`),
      ["function:f:1-6", "function:g:8-9"],
    );

    // Python 3.12+ PEP 701 f-strings (same-quote reuse, multiline expr, quote fill format spec)
    const pep701 = extractSymbols(
      "pep701.py",
      [
        "def first(s):",
        '    a = f"{s.split("(")[0]}"',
        '    b = f"{s:\'>10}"',
        '    c = f"a {(',
        "        1 + 2",
        '    )} b"',
        "    return a, b, c",
        "",
        "def second():",
        "    return 2",
      ].join("\n"),
    );
    assert.deepEqual(
      pep701.map((s) => `${s.kind}:${s.name}:${s.startLine}-${s.endLine}`),
      ["function:first:1-7", "function:second:9-10"],
    );

    // Mid-edit unclosed bracket recovers on subsequent def/class (including decorator)
    const midEdit = extractSymbols(
      "midedit.py",
      [
        "def editing():",
        "    x = compute(a, b",
        "",
        "@decorator",
        "def intact_after():",
        "    return 1",
      ].join("\n"),
    );
    assert.deepEqual(
      midEdit.map((s) => `${s.kind}:${s.name}:${s.startLine}-${s.endLine}`),
      ["function:editing:1-2", "function:intact_after:4-6"],
    );
  });

  it("extracts Vue SFC blocks, CSS structure, TS no-semi types, multiline object-param functions, and Fastify routes", () => {
    const vueSyms = extractSymbols(
      "App.vue",
      [
        '<script setup lang="ts">',
        "interface NavItem { label: string }",
        "function toggleMenu() {",
        "  return true",
        "}",
        "</script>",
        "",
        "<template>",
        "  <header class=\"top-bar\">",
        "    <template #slotA>nested</template>",
        "  </header>",
        ...Array.from({ length: 32 }, (_, i) => `  <div>row ${i}</div>`),
        "  <!-- Modal Section -->",
        "  <ConfirmModal />",
        "</template>",
        "",
        "<style scoped>",
        "/* Layout */",
        "@media (max-width: 768px) {",
        "  .top-bar { display: none; }",
        "}",
        "</style>",
      ].join("\n"),
    );
    assert.ok(vueSyms.some((s) => s.kind === "script" && s.startLine === 1 && s.endLine === 6));
    assert.ok(vueSyms.some((s) => s.kind === "function" && s.name === "toggleMenu" && s.startLine === 3));
    assert.ok(vueSyms.some((s) => s.kind === "template" && s.startLine === 8 && s.endLine === 46));
    assert.ok(vueSyms.some((s) => s.kind === "style" && s.startLine === 48 && s.endLine === 53));
    assert.ok(vueSyms.some((s) => s.kind === "@media" && s.startLine === 50));

    const cssSyms = extractSymbols(
      "base.css",
      [
        "/* === Design Tokens === */",
        ":root {",
        "  --accent: #111;",
        "}",
        '[data-theme="dark"] {',
        "  --accent: #fff;",
        "}",
        "@keyframes fadeIn {",
        "  from { opacity: 0; }",
        "  to { opacity: 1; }",
        "}",
        "@media (max-width: 900px) {",
        "  .grid { display: block; }",
        "}",
      ].join("\n"),
    );
    assert.ok(cssSyms.some((s) => s.kind === "section" && s.name === "Design Tokens"));
    assert.ok(cssSyms.some((s) => s.kind === "tokens" && s.name === ":root" && s.endLine === 4));
    assert.ok(cssSyms.some((s) => s.kind === "tokens" && s.name.includes("data-theme") && s.endLine === 7));
    assert.ok(cssSyms.some((s) => s.kind === "@keyframes" && s.name === "fadeIn"));
    assert.ok(cssSyms.some((s) => s.kind === "@media"));

    const tsNoSemiSyms = extractSymbols(
      "runtime.ts",
      [
        "export type RuntimeMode = 'simulation' | 'live'",
        "",
        "export interface EnvConfig {",
        "  dbPath: string",
        "}",
        "",
        "export async function startServer(",
        "  options: { port: number; host?: string },",
        "): Promise<{ ok: boolean }> {",
        ...Array.from({ length: 42 }, (_, i) => `  const line${i} = ${i}`),
        "  app.get('/api/health', async () => {",
        "    return { ok: true }",
        "  })",
        "  return { ok: true }",
        "}",
      ].join("\n"),
    );
    const modeSym = tsNoSemiSyms.find((s) => s.name === "RuntimeMode");
    const fnSym = tsNoSemiSyms.find((s) => s.name === "startServer");
    const routeSym = tsNoSemiSyms.find((s) => s.kind === "route" && s.name === "GET /api/health");
    assert.ok(modeSym && modeSym.startLine === 1 && modeSym.endLine === 1, `Bad type span: ${JSON.stringify(modeSym)}`);
    assert.ok(fnSym && fnSym.startLine === 7 && fnSym.endLine === 56, `Bad fn span: ${JSON.stringify(fnSym)}`);
    assert.ok(routeSym && routeSym.startLine === 52 && routeSym.endLine === 54, `Bad route: ${JSON.stringify(routeSym)}`);
  });

  it("supports up to 40 outlines with multi-file fairness and hard-caps explicit maxChars <= 8800 UTF-8 bytes", async () => {
    const manyDir = path.join(tmpDir, "many-outlines");
    await fs.mkdir(manyDir, { recursive: true });
    const paths: string[] = [];
    for (let i = 0; i < 24; i++) {
      const rel = `many-outlines/f${i}.ts`;
      paths.push(rel);
      const body =
        i === 0
          ? [
              "export class HugeStore {",
              ...Array.from({ length: 60 }, (_, m) => `  method${m}() { return ${m}; }`),
              "}",
              "export function tailHelper() { return 1; }",
            ].join("\n")
          : `export function fn${i}() { return ${i}; }\n`;
      await fs.writeFile(path.join(tmpDir, rel), body, "utf8");
    }

    const outlineRes = await runReadSlices({ cwd: tmpDir, outlines: paths });
    assert.equal(outlineRes.isError, false);
    assert.ok(Buffer.byteLength(outlineRes.text, "utf8") <= 8_800);
    // Water-filling returns unused budget from the 23 tiny sibling files to f0.ts,
    // preserving all 60 methods + depth-0 tailHelper + fn23 without premature cuts
    assert.match(outlineRes.text, /method0/);
    assert.match(outlineRes.text, /method59/);
    assert.match(outlineRes.text, /tailHelper/);
    assert.match(outlineRes.text, /fn23/);
    assert.doesNotMatch(outlineRes.text, /omitted/);

    const tooMany = await runReadSlices({
      cwd: tmpDir,
      outlines: Array.from({ length: 41 }, () => paths[0]!),
    });
    assert.equal(tooMany.isError, true);
    assert.match(tooMany.text, /max 40 outlines/);

    // Explicit maxChars: 42000 must still stay <= 8800 bytes and surface read_file tip
    const bigSliceFile = path.join(tmpDir, "big-slice.ts");
    await fs.writeFile(
      bigSliceFile,
      Array.from({ length: 300 }, (_, i) => `export const row_${i} = "${"中文测试".repeat(10)}";`).join("\n"),
      "utf8",
    );
    const capped = await runReadSlices({
      cwd: tmpDir,
      slices: [{ path: "big-slice.ts", ranges: [[1, 300]] }],
      maxChars: 42_000,
    });
    assert.equal(capped.isError, false);
    assert.ok(
      Buffer.byteLength(capped.text, "utf8") <= 8_800,
      `Expected <= 8800B, got ${Buffer.byteLength(capped.text, "utf8")}`,
    );
    assert.match(capped.text, /use parallel read_file/);

    // Outlining >20 dense files stays <= 8800 bytes and surfaces batch-size tip when over budget
    const denseDir = path.join(tmpDir, "dense-outlines");
    await fs.mkdir(denseDir, { recursive: true });
    const densePaths: string[] = [];
    for (let i = 0; i < 30; i++) {
      const rel = `dense-outlines/module_${String(i).padStart(2, "0")}.ts`;
      densePaths.push(rel);
      const body = Array.from(
        { length: 25 },
        (_, k) => `export function handler_${i}_${k}_veryLongSymbolNameForBudgetTest() { return ${k}; }`,
      ).join("\n");
      await fs.writeFile(path.join(tmpDir, rel), body, "utf8");
    }
    const denseRes = await runReadSlices({ cwd: tmpDir, outlines: densePaths });
    assert.equal(denseRes.isError, false);
    assert.ok(
      Buffer.byteLength(denseRes.text, "utf8") <= 8_800,
      `Expected <= 8800B, got ${Buffer.byteLength(denseRes.text, "utf8")}`,
    );
    assert.match(denseRes.text, /module_29\.ts/);
    assert.match(denseRes.text, /more top-level symbols in L\d+-L25 omitted; use batch_search or read_file/);
    assert.match(
      denseRes.text,
      /\[truncated: 30\/30 files omitted symbols; budget reached — batch <=5-8 files or use mode="skeleton"\]/,
    );
  });

  it("extracts Godot GDScript (.gd) outlines across comments, triple strings, nested inner classes, multiline enums, and Windows BOM/CRLF", async () => {
    const gdLines = [
      "\uFEFF@tool",
      "class_name CharacterController extends CharacterBody2D",
      "## Base controller for playable characters.",
      "",
      "signal health_changed(current: int, maximum: int)",
      "signal combo_triggered(",
      "\tcombo_name: StringName,",
      "\thit_count: int,",
      ")",
      "",
      "enum MoveState { IDLE, RUN, AIR }",
      "",
      "enum DamageType {",
      "\tPHYSICAL = 0,",
      "\tMAGICAL = 1, # ignores { fake } braces in comment",
      "\tTRUE_DMG = 2,",
      "}",
      "",
      "enum {",
      "\tLAYER_WORLD = 1,",
      "\tLAYER_ACTOR = 2,",
      "}",
      "",
      'const SHADER_STUB := """',
      "class FakeShaderClass:",
      "\tfunc fake_func():",
      "\t\tpass",
      '"""',
      "",
      "const DOC_SINGLE := '''",
      "signal fake_signal",
      "enum FakeEnum { A, B }",
      "'''",
      "",
      "# func commented_out_func():",
      "# \tpass",
      "",
      "static func calc_mitigation(raw: float, armor: float) -> float:",
      "\treturn raw * (100.0 / (100.0 + armor))",
      "",
      "## Applies damage to this character.",
      '@rpc("any_peer", "call_local")',
      "func apply_damage(",
      "\tamount: int,",
      "\tkind: DamageType = DamageType.PHYSICAL,",
      ") -> void:",
      '\tvar note := """',
      "unindented multiline text inside function",
      '"""',
      "\tif amount > 0:",
      "\t\thealth_changed.emit(0, 100)",
      "",
      "class StateMachine:",
      "\tsignal state_entered(state_name: StringName)",
      "",
      "\tclass SubState:",
      "\t\tfunc tick(delta: float) -> void:",
      "\t\t\tpass",
      "",
      "\t## Transitions to target state.",
      "\tfunc transition_to(target: StringName) -> void:",
      "\t\tstate_entered.emit(target)",
    ];

    const gdContentCrlf = gdLines.join("\r\n");
    const gdSyms = extractSymbols("player.gd", gdContentCrlf);
    assert.deepEqual(
      gdSyms.map((s) => `${s.kind}:${s.name}:${s.startLine}-${s.endLine}:d${s.depth}`),
      [
        "class_name:CharacterController:2-2:d0",
        "signal:health_changed:5-5:d0",
        "signal:combo_triggered:6-9:d0",
        "enum:MoveState:11-11:d0",
        "enum:DamageType:13-17:d0",
        "enum:<anonymous>:19-22:d0",
        "function:calc_mitigation:38-39:d0",
        "function:apply_damage:43-51:d0",
        "class:StateMachine:53-62:d0",
        "signal:state_entered:54-54:d1",
        "class:SubState:56-58:d1",
        "method:tick:57-58:d2",
        "method:transition_to:61-62:d1",
      ],
    );

    // Also verify BOM on line 1 inline `@tool class_name` + 4-space indentation + runReadSlices formatting
    const spaceGdPath = path.join(tmpDir, "inventory.gd");
    await fs.writeFile(
      spaceGdPath,
      [
        "\uFEFF@tool class_name Inventory",
        "class Slot:",
        "    static func empty() -> Slot:",
        "        return Slot.new()",
        "",
        '@rpc("authority") func sync_slots() -> void:',
        "    pass",
      ].join("\r\n"),
      "utf8",
    );

    const sliceRes = await runReadSlices({
      cwd: tmpDir,
      outlines: ["inventory.gd"],
    });
    assert.equal(sliceRes.isError, false);
    assert.match(sliceRes.text, /L1 \[class_name\] Inventory/);
    assert.match(sliceRes.text, /L2-L4 \[class\] Slot/);
    assert.match(sliceRes.text, /  L3-L4 \[method\] empty/);
    assert.match(sliceRes.text, /L6-L7 \[function\] sync_slots/);
  });

  it("circuit-breaks corrupted outlines/slices arguments cleanly without throwing", async () => {
    const badOutlines = await runReadSlices({
      cwd: tmpDir,
      outlines: [true, null] as unknown as string[],
    });
    assert.equal(badOutlines.isError, true);
    assert.match(badOutlines.text, /nested argument serialization corruption/i);
    assert.match(badOutlines.text, /outlines\[0\]: received boolean \(true\)/);

    const badSlices = await runReadSlices({
      cwd: tmpDir,
      slices: [false] as unknown as never[],
    });
    assert.equal(badSlices.isError, true);
    assert.match(badSlices.text, /slices\[0\]: received boolean \(false\)/);
    assert.match(badSlices.text, /read_file/);

    const stringified = await runReadSlices({
      cwd: tmpDir,
      outlines: JSON.stringify(["inventory.gd"]) as unknown as string[],
    });
    assert.equal(stringified.isError, false);
    assert.match(stringified.text, /L1 \[class_name\] Inventory/);
  });

  it("handles JSX tags, TS template literals, Python multiline signatures, Rust lifetimes, Shell ${#var}, Go raw strings, non-finite maxChars, and lone surrogates", async () => {
    // 1. TSX closing </Tag> and self-closing /> must not enter regex mode and leak brace depth
    const tsxClose = extractSymbols(
      "App.tsx",
      [
        "export function A({ xs }: { xs: string[] }) {",
        "  return <ul>{xs.map((x) => <li>{x}</li>)}</ul>;",
        "}",
        "export function B() { return <div />; }",
      ].join("\n"),
    );
    assert.deepEqual(
      tsxClose.map((s) => `${s.name}:${s.startLine}-${s.endLine}`),
      ["A:1-3", "B:4-4"],
    );

    const tsxSelfClose = extractSymbols(
      "Icon.tsx",
      [
        "export function A() {",
        "  return <div>{ok && <Icon s={1} />}</div>;",
        "}",
        "export function B() { return null; }",
      ].join("\n"),
    );
    assert.deepEqual(
      tsxSelfClose.map((s) => `${s.name}:${s.startLine}-${s.endLine}`),
      ["A:1-3", "B:4-4"],
    );

    // JS/TS regex literals starting with `>` (e.g. `/>/g`, `/>}/`) must still enter regex mode
    for (const fname of ["escape.ts", "escape.tsx"]) {
      const gtRegex = extractSymbols(
        fname,
        [
          "export function escapeHtml(s: string) {",
          '  return s.replace(/>/g, "&gt;").replace(/{/g, "&#123;");',
          "}",
          "export function closeBraceRegex(s: string) {",
          "  return />}/.test(s);",
          "}",
          "export function after() { return 1; }",
        ].join("\n"),
      );
      assert.deepEqual(
        gtRegex.map((s) => `${s.name}:${s.startLine}-${s.endLine}`),
        ["escapeHtml:1-3", "closeBraceRegex:4-6", "after:7-7"],
      );
    }

    // 2. TS multiline backtick template must not emit fake symbols or swallow real classes below
    const tplSyms = extractSymbols(
      "tpl.ts",
      ["const s = `", "export class Fake {", "`;", "export class Real {", "  m() {}", "}"].join("\n"),
    );
    assert.deepEqual(
      tplSyms.map((s) => `${s.kind}:${s.name}:${s.startLine}-${s.endLine}`),
      ["class:Real:4-6", "method:m:5-5"],
    );

    // 3. Python multiline signatures & .pyi stubs
    const pyMulti = extractSymbols(
      "stub.pyi",
      ["def f(", "    a: int,", ") -> int:", "    return a"].join("\n"),
    );
    assert.deepEqual(
      pyMulti.map((s) => `${s.kind}:${s.name}:${s.startLine}-${s.endLine}`),
      ["function:f:1-4"],
    );

    // 4. Rust lifetimes, impl<T>, trait bounds, and block comments
    const rsSyms = extractSymbols(
      "lib.rs",
      [
        "/* pub fn commented_out() {} */",
        "pub struct View<'a> {",
        "  buf: &'a [u8],",
        "}",
        "impl<T> Cache<T> {",
        "  pub fn next<U: Clone + Send>() -> usize { 1 }",
        "}",
      ].join("\n"),
    );
    assert.deepEqual(
      rsSyms.map((s) => `${s.kind}:${s.name}:${s.startLine}-${s.endLine}`),
      ["struct:View<'a>:2-4", "impl:<T> Cache<T>:5-7", "fn:next<U: Clone + Send>:6-6"],
    );

    // 5. Shell parameter expansion with `#` inside `${...}`
    const shSyms = extractSymbols(
      "s.sh",
      ["f() {", "  local b=${1##*/}", "  local n=${#b}", '  echo "$b $n"', "}", "g() { :; }"].join("\n"),
    );
    assert.deepEqual(
      shSyms.map((s) => `${s.name}:${s.startLine}-${s.endLine}`),
      ["f:1-5", "g:6-6"],
    );

    // 6. Go raw backtick string ending in `\` & wrapped `interface{}` params & generic struct
    const goSyms = extractSymbols(
      "a.go",
      [
        "type Box[T any] struct {",
        "  Val T",
        "}",
        "func a() {",
        "  s := `dir\\`",
        "  _ = s",
        "}",
        "func c(",
        "  v interface{},",
        ") {",
        "  a()",
        "}",
      ].join("\n"),
    );
    assert.deepEqual(
      goSyms.map((s) => `${s.kind}:${s.name}:${s.startLine}-${s.endLine}`),
      ["struct:Box[T any]:1-3", "function:a:4-7", "function:c:8-12"],
    );

    // 7. Non-finite maxChars falls back cleanly instead of returning empty output, and single-line emoji truncation avoids lone surrogates
    const longEmoji = path.join(tmpDir, "long-emoji.md");
    await fs.writeFile(longEmoji, "a".repeat(938) + "🚀".repeat(50) + "\n", "utf8");
    const nanRes = await runReadSlices({
      cwd: tmpDir,
      outlines: ["sample.ts"],
      maxChars: "auto" as unknown as number,
    });
    assert.equal(nanRes.isError, false);
    assert.match(nanRes.text, /\[class\] Server/);

    const surrRes = await runReadSlices({
      cwd: tmpDir,
      slices: [{ path: "long-emoji.md", ranges: [[1, 1]] }],
      maxChars: 1000,
    });
    assert.equal(surrRes.isError, false);
    assert.equal(
      /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/.test(surrRes.text),
      false,
      "read_slices output must not contain lone UTF-16 surrogates",
    );
  });

  it("supports quick_outline flat paths API, forgiving aliases, and corrupted-arg circuit-breaking", async () => {
    const res = await runQuickOutline({
      cwd: tmpDir,
      paths: ["sample.ts"],
    });
    assert.equal(res.isError, false);
    assert.match(res.text, /## Outline: sample\.ts/);
    assert.match(res.text, /\[class\] Server/);

    // Stringified JSON array compatibility
    const strRes = await runQuickOutline({
      cwd: tmpDir,
      paths: '["sample.ts"]' as unknown as string[],
    });
    assert.equal(strRes.isError, false);
    assert.match(strRes.text, /\[class\] Server/);

    // Forgiving alias fallback (`outlines` / `files`) and `paths` precedence
    const aliasRes = await runQuickOutline({
      cwd: tmpDir,
      outlines: ["sample.ts"],
    } as unknown as Parameters<typeof runQuickOutline>[0]);
    assert.equal(aliasRes.isError, false);
    assert.match(aliasRes.text, /\[class\] Server/);

    const filesAliasRes = await runQuickOutline({
      cwd: tmpDir,
      files: ["sample.ts"],
    } as unknown as Parameters<typeof runQuickOutline>[0]);
    assert.equal(filesAliasRes.isError, false);
    assert.match(filesAliasRes.text, /\[class\] Server/);

    const precedenceRes = await runQuickOutline({
      cwd: tmpDir,
      paths: ["sample.ts"],
      outlines: ["nonexistent-ignored.ts"],
    } as unknown as Parameters<typeof runQuickOutline>[0]);
    assert.equal(precedenceRes.isError, false);
    assert.match(precedenceRes.text, /\[class\] Server/);

    // Corrupted payloads (including mixed invalid + corrupted arrays) ALWAYS trigger circuit-breaker advice
    for (const bad of [false, null, "false", "null", [true], [null], [false, ""], ["", false], [123, true], [null, 123]]) {
      const badRes = await runQuickOutline({
        cwd: tmpDir,
        paths: bad as unknown as string[],
      });
      assert.equal(badRes.isError, true);
      assert.match(badRes.text, /serialization corruption detected/i);
      assert.match(badRes.text, /quick_outline/);
    }

    // Empty / missing / non-array / blank / >40 paths return clean validation errors
    for (const invalid of [[], "", "{}", {}, [123], ["   "]]) {
      const invalidRes = await runQuickOutline({
        cwd: tmpDir,
        paths: invalid as unknown as string[],
      });
      assert.equal(invalidRes.isError, true);
      assert.doesNotMatch(invalidRes.text, /serialization corruption detected/i);
    }

    const missingRes = await runQuickOutline({ cwd: tmpDir });
    assert.equal(missingRes.isError, true);

    const tooManyRes = await runQuickOutline({
      cwd: tmpDir,
      paths: Array.from({ length: 41 }, (_, i) => `f${i}.ts`),
    });
    assert.equal(tooManyRes.isError, true);
    assert.match(tooManyRes.text, /max 40/);

    // quick_outline inherits HTML closed-range extraction and BFS water-filling
    const htmlQuickPath = path.join(tmpDir, "quick.html");
    await fs.writeFile(
      htmlQuickPath,
      [
        "<body>",
        '  <main><section id="hero"><Modal /></section></main>',
        "</body>",
      ].join("\n"),
      "utf8",
    );
    const htmlQuickRes = await runQuickOutline({ cwd: tmpDir, paths: ["quick.html"] });
    assert.equal(htmlQuickRes.isError, false);
    assert.match(htmlQuickRes.text, /\[block\] <body>/);
    assert.match(htmlQuickRes.text, /\[block\] <section #hero>/);
    assert.match(htmlQuickRes.text, /\[component\] <Modal>/);
  });

  it("extracts .html/.htm, Vue, and Svelte closed-range outlines safely across edge cases and linear-time DoS guards", async () => {
    const htmlDoc = [
      "<!DOCTYPE html>", // 1
      '<html lang="en">', // 2
      "  <head>", // 3
      "    <title>Compare <section> vs <main></title>", // 4 (RCDATA: must NOT emit phantom landmarks)
      '    <meta charset="utf-8">', // 5
      "    <style>", // 6
      "      /* === Theme Tokens === */", // 7
      "      :root { --accent: #09f; }", // 8
      "      @media (max-width: 768px) {", // 9
      "        body { font-size: 14px; }", // 10
      "      }", // 11
      "    </style>", // 12
      '    <script src="/vendor/bundle.js"></script>', // 13
      "  </head>", // 14
      "  <body>", // 15
      "    <!-- === Header === -->", // 16
      "    <!--> <!-- bang comment --!>", // 17 (HTML5 comment edge cases must not swallow body)
      '    <header class="flex"><nav role="navigation"><ul><li><img src="/a.png"><br></li></ul></nav></header>', // 18
      "    <!--", // 19
      '      <section id="commented-out"></section>', // 20
      "    -->", // 21
      '    <textarea><section id="inside-ta">x</section><script>var a=1;</textarea>', // 22 (RCDATA: no phantom or swallow)
      '    <div class="plain-wrapper"><div id="app"><main><section id="settings"><form id="prefs-form"></form></section></main></div></div>', // 23
      '    <div id="multi\nline">x</div>', // 24-25 (multiline id normalized to single line)
      "    <footer id=\"real-footer\">ok</footer>", // 26
      '    <script type="module">/* banner */', // 27 (opening-line code + col-0 template + mixed tabs)
      "      const sql = `SELECT *", // 28
      "FROM users`;", // 29
      "      function bootApp() {", // 30
      "\t\treturn sql;", // 31
      "      }", // 32
      "    </script>", // 33
      "  </body>", // 34
      "</html>", // 35
    ].join("\n");

    const htmlSyms = extractSymbols("index.html", htmlDoc);
    assert.deepEqual(extractSymbols("legacy.htm", htmlDoc), htmlSyms);
    assert.ok(htmlSyms.every((s) => s.depth >= 0 && s.depth <= 2 && s.endLine >= s.startLine));
    assert.ok(htmlSyms.every((s) => !s.name.includes("\n")));
    assert.ok(htmlSyms.some((s) => s.kind === "block" && s.name === "<head>" && s.startLine === 3 && s.endLine === 14));
    assert.ok(htmlSyms.some((s) => s.kind === "tokens" && s.name === ":root"));
    assert.ok(htmlSyms.some((s) => s.kind === "script" && s.name === '<script src="/vendor/bundle.js">'));
    assert.ok(htmlSyms.some((s) => s.kind === "section" && s.name === "Header" && s.startLine === 16));
    assert.ok(htmlSyms.some((s) => s.kind === "block" && s.name === "<header>" && s.startLine === 18));
    assert.ok(htmlSyms.some((s) => s.kind === "block" && s.name === "<footer #real-footer>"));
    assert.ok(htmlSyms.some((s) => s.kind === "block" && s.name === "<div #multi line>"));
    // Dedent fix: inline script with opening-line comment + col-0 template literal + tabs keeps bootApp()!
    assert.ok(htmlSyms.some((s) => s.kind === "function" && s.name === "bootApp" && s.startLine === 30 && s.endLine === 32));
    // Exclusions: RCDATA inner tags, commented-out tags, plain-class wrapper
    assert.ok(!htmlSyms.some((s) => s.name.includes("inside-ta") || s.name.includes("commented-out") || s.name.includes("plain-wrapper")));
    assert.equal(htmlSyms.filter((s) => s.name === "<section>").length, 0);

    // Standalone component landmarks (<Modal />, <Drawer />, <Panel />, <Tabs.Panel />) + Vue body mustache + <template v-if> filtering
    const vueDoc = [
      '<script setup lang="ts">',
      "  function save() { return true; }",
      "</script>",
      "<template>",
      "  <main>",
      "    <p>{{ a<section && items.some(x => x.ok) }}</p>",
      '    <template v-if="ready"><Modal /><Drawer /><Panel /><Tabs.Panel /></template>',
      "    <template #footer><footer id=\"slot-footer\">ok</footer></template>",
      "  </main>",
      "</template>",
    ].join("\n");
    const vueSyms = extractSymbols("App.vue", vueDoc);
    assert.ok(vueSyms.some((s) => s.kind === "function" && s.name === "save"));
    assert.ok(vueSyms.some((s) => s.kind === "template" && s.name === "<template>"));
    assert.ok(vueSyms.some((s) => s.kind === "template" && s.name === "<template #footer>"));
    assert.equal(vueSyms.filter((s) => s.name === "<template>").length, 1); // <template v-if> skipped!
    assert.ok(vueSyms.some((s) => s.kind === "component" && s.name === "<Modal>"));
    assert.ok(vueSyms.some((s) => s.kind === "component" && s.name === "<Drawer>"));
    assert.ok(vueSyms.some((s) => s.kind === "component" && s.name === "<Panel>"));
    assert.ok(vueSyms.some((s) => s.kind === "component" && s.name === "<Tabs.Panel>"));
    assert.equal(vueSyms.filter((s) => s.name === "<section>").length, 0);

    // Svelte body expressions `{@html '</div>'}` and `{#if x<script && y>0}` must NOT corrupt stack or swallow EOF
    const svelteDoc = [
      "<main>",
      '  <div id="content">',
      "    {@html '</div>'}",
      "    {#if x<script && y>0}",
      '      <section id="inside"><SettingsModal /></section>',
      "    {/if}",
      "  </div>",
      '  <footer id="after">done</footer>',
      "</main>",
    ].join("\n");
    const svelteSyms = extractSymbols("Safe.svelte", svelteDoc);
    assert.deepEqual(
      svelteSyms.map((s) => `${s.name}:${s.startLine}-${s.endLine}:d${s.depth}`),
      [
        "<main>:1-9:d0",
        "<div #content>:2-7:d1",
        "<section #inside>:5-5:d2",
        "<SettingsModal>:5-5:d2",
        "<footer #after>:8-8:d1",
      ],
    );

    // Processing instruction with apostrophe `<?php // don't ?>` must NOT swallow file
    const phpSyms = extractSymbols(
      "view.html",
      "<?php // don't swallow ?>\n<main><footer id=\"ok\">x</footer></main>",
    );
    assert.ok(phpSyms.some((s) => s.name === "<footer #ok>"));

    // Linear-time DoS guards: 20k stray closes, 10k unclosed <script src>, 50k `{` in tag, 3k `<div {`, 150k unclosed Svelte/Vue body braces
    const t0 = performance.now();
    extractSymbols("dos1.html", "<div>".repeat(20_000) + "</span>".repeat(20_000));
    extractSymbols("dos2.html", '<script src="x.js">\n'.repeat(10_000));
    extractSymbols("dos3.html", `<div ${"{".repeat(50_000)}>`);
    extractSymbols("dos4.html", "<div {".repeat(3_000) + "}".repeat(3_000));
    const svelteDos = extractSymbols("dos5.svelte", "{".repeat(150_000) + "<main>ok</main>");
    const vueDos = extractSymbols("dos6.vue", "{{".repeat(75_000) + "<main>ok</main>");
    const dosMs = performance.now() - t0;
    assert.ok(dosMs < 2000, `Expected linear-time DoS handling (<2000ms total), got ${dosMs.toFixed(1)}ms`);
    assert.ok(svelteDos.some((s) => s.name === "<main>"));
    assert.ok(vueDos.some((s) => s.name === "<main>"));
  });

  it("packs overflowing outlines breadth-first with exact L<min>-L<max> ranges even under tight budgets", async () => {
    const bfDir = path.join(tmpDir, "breadth-first");
    await fs.mkdir(bfDir, { recursive: true });

    // 1. Breadth-first: depth 0 survives before depth 1 backfills
    const classRel = "breadth-first/giant_class.ts";
    const classBody = [
      "export class GiantEngine {",
      ...Array.from({ length: 100 }, (_, i) => `  method_${String(i).padStart(3, "0")}() { return ${i}; }`),
      "}",
      "export function trailingInit() { return 1; }",
      "export function trailingSync() { return 2; }",
      "export function trailingShutdown() { return 3; }",
    ].join("\n");
    await fs.writeFile(path.join(tmpDir, classRel), classBody, "utf8");

    const res = await runReadSlices({ cwd: tmpDir, outlines: [classRel], maxChars: 1_200 });
    assert.equal(res.isError, false);
    assert.ok(res.text.length <= 1_200);
    assert.match(res.text, /\[class\] GiantEngine/);
    assert.match(res.text, /\[function\] trailingInit/);
    assert.match(res.text, /\[function\] trailingShutdown/);
    assert.match(res.text, /method_000\b/);
    assert.doesNotMatch(res.text, /method_099\b/);
    assert.match(res.text, /\n\.\.\. \(\+\d+ nested symbols omitted\)$/);

    // 2. Tight per-file budget (10 single-class files at maxChars: 1000) must preserve class symbol without raw double-truncation
    const tightDir = path.join(tmpDir, "tight-class-batch");
    await fs.mkdir(tightDir, { recursive: true });
    const tightPaths: string[] = [];
    for (let i = 0; i < 10; i++) {
      const rel = `tight-class-batch/engine_${i}.ts`;
      tightPaths.push(rel);
      const body = [
        `export class Engine_${i} {`,
        ...Array.from({ length: 50 }, (_, m) => `  run_${m}() { return ${m}; }`),
        "}",
      ].join("\n");
      await fs.writeFile(path.join(tmpDir, rel), body, "utf8");
    }
    const tightRes = await runReadSlices({ cwd: tmpDir, outlines: tightPaths, maxChars: 1_000 });
    assert.equal(tightRes.isError, false);
    assert.ok(tightRes.text.length <= 1_000);
    assert.match(tightRes.text, /\[class\] Engine_0/);
    assert.match(tightRes.text, /\[class\] Engine_9/);
    assert.doesNotMatch(tightRes.text, /\[truncated: showed \d+ of/);

    // 3. Giant top-level file (ASCII + CJK + ##-only Markdown) emits exact L<min>-L<max>
    const asciiRel = "breadth-first/many_funcs.ts";
    const asciiLines: string[] = [];
    for (let i = 0; i < 300; i++) {
      asciiLines.push(`export function computePipelineStage_${String(i).padStart(3, "0")}() {`, `  return ${i};`, "}");
    }
    await fs.writeFile(path.join(tmpDir, asciiRel), asciiLines.join("\n"), "utf8");
    const asciiRes = await runReadSlices({ cwd: tmpDir, outlines: [asciiRel] });
    assert.equal(asciiRes.isError, false);
    assert.ok(Buffer.byteLength(asciiRes.text, "utf8") <= 8_800);
    const asciiMatch = /\n\.\.\. \(\+(\d+) more top-level symbols in L(\d+)-L(\d+) omitted; use batch_search or read_file\)$/.exec(asciiRes.text);
    assert.ok(asciiMatch);
    assert.equal(Number(asciiMatch[2]), (300 - Number(asciiMatch[1])) * 3 + 1);
    assert.equal(Number(asciiMatch[3]), 900);

    const h2Rel = "breadth-first/h2_only.md";
    const h2Lines: string[] = [];
    for (let i = 0; i < 80; i++) {
      h2Lines.push(`## Section_${String(i).padStart(2, "0")}_LongHeadingForBudgetTest`, "Body.");
    }
    await fs.writeFile(path.join(tmpDir, h2Rel), h2Lines.join("\n"), "utf8");
    const h2Res = await runReadSlices({ cwd: tmpDir, outlines: [h2Rel], maxChars: 1_200 });
    assert.equal(h2Res.isError, false);
    assert.ok(h2Res.text.length <= 1_200);
    const h2Match = /\n\.\.\. \(\+(\d+) more top-level symbols in L(\d+)-L(\d+) omitted; use batch_search or read_file\)$/.exec(h2Res.text);
    assert.ok(h2Match);
    assert.equal(Number(h2Match[2]), (80 - Number(h2Match[1])) * 2 + 1);
    assert.equal(Number(h2Match[3]), 160);
  });

  it("supports flat lineRanges and string slice shorthand including multi-range and single-line specs", async () => {
    const fileRel = "shorthand/sample.ts";
    await fs.mkdir(path.join(tmpDir, "shorthand"), { recursive: true });
    await fs.writeFile(
      path.join(tmpDir, fileRel),
      [
        "const line1 = 'one';",
        "const line2 = 'two';",
        "const line3 = 'three';",
        "const line4 = 'four';",
        "const line5 = 'five';",
        "const line6 = 'six';",
      ].join("\n") + "\n",
      "utf8",
    );

    // 1. Flat lineRanges parameter with multi-range and single-line spec
    const res1 = await runReadSlices({
      cwd: tmpDir,
      lineRanges: [`${fileRel}:1-2,5-6`, `${fileRel}:4`],
    });
    assert.equal(res1.isError, false);
    assert.match(res1.text, /const line1 = 'one'/);
    assert.match(res1.text, /const line2 = 'two'/);
    assert.doesNotMatch(res1.text, /const line3 = 'three'/);
    assert.match(res1.text, /const line4 = 'four'/);
    assert.match(res1.text, /const line5 = 'five'/);
    assert.match(res1.text, /const line6 = 'six'/);

    // 2. Runtime string shorthand inside slices[] alongside object form
    const res2 = await runReadSlices({
      cwd: tmpDir,
      slices: [`${fileRel}:2-3`, { path: fileRel, ranges: [[6, 6]] }],
    });
    assert.equal(res2.isError, false);
    assert.match(res2.text, /const line2 = 'two'/);
    assert.match(res2.text, /const line3 = 'three'/);
    assert.match(res2.text, /const line6 = 'six'/);

    // 3. Windows drive-letter path splits on the last colon before ranges (hits ENOENT, not format error)
    const driveRes = await runReadSlices({
      cwd: tmpDir,
      lineRanges: ["C:\\nonexistent-agy-dir\\sample.ts:1-2"],
    });
    assert.equal(driveRes.isError, false);
    assert.match(driveRes.text, /ERROR:.*ENOENT|no such file/i);
    assert.doesNotMatch(driveRes.text, /path:start-end/);

    // 4. Missing line range returns clear shorthand format error
    const badSpec = await runReadSlices({
      cwd: tmpDir,
      lineRanges: ["src/missing-range.ts"],
    });
    assert.equal(badSpec.isError, true);
    assert.match(badSpec.text, /path:start-end/);

    // 5. Boolean/null corruption in lineRanges still trips corrupted-array circuit breaker
    const corrupted = await runReadSlices({
      cwd: tmpDir,
      lineRanges: [null as unknown as string],
    });
    assert.equal(corrupted.isError, true);
    assert.match(corrupted.text, /Validation failed/);
  });

  it("strips UTF-8 BOM cleanly on line-1 TS/JSON/YAML outlines and slices, decodes UTF-16 LE/BE, and keeps UTF-32 binary errors", async () => {
    const bomDir = path.join(tmpDir, "bom-utf16");
    await fs.mkdir(bomDir, { recursive: true });

    const utf8Bom = Buffer.from([0xef, 0xbb, 0xbf]);
    await fs.writeFile(
      path.join(bomDir, "bom.ts"),
      Buffer.concat([
        utf8Bom,
        Buffer.from("export function greet(name: string): string {\r\n  return name;\r\n}\r\n", "utf8"),
      ]),
    );
    await fs.writeFile(
      path.join(bomDir, "bom.json"),
      Buffer.concat([
        utf8Bom,
        Buffer.from('{\n  "service": "api",\n  "port": 3000\n}\n', "utf8"),
      ]),
    );
    await fs.writeFile(
      path.join(bomDir, "bom.yaml"),
      Buffer.concat([
        utf8Bom,
        Buffer.from("services:\n  web:\n    port: 8080\n", "utf8"),
      ]),
    );

    const bomRes = await runReadSlices({
      cwd: bomDir,
      outlines: ["bom.ts", "bom.json", "bom.yaml"],
      lineRanges: ["bom.ts:1-1", "bom.yaml:1-1"],
    });
    assert.equal(bomRes.isError, false);
    assert.match(bomRes.text, /L1-L3 \[function\] greet/);
    assert.match(bomRes.text, /\[key\] service/);
    assert.match(bomRes.text, /L1-L3 \[key\] services/);
    assert.ok(!bomRes.text.includes("\uFEFF"), "Slices must not leak invisible UTF-8 BOM");

    // BOM-marked UTF-16 LE and BE files are decoded for read-only outlines (writes still reject them)
    const utf16LeBuf = Buffer.concat([
      Buffer.from([0xff, 0xfe]),
      Buffer.from("export const ok = true;\r\n", "utf16le"),
    ]);
    const utf16BeText = Buffer.from("export const ok = true;\n", "utf16le");
    utf16BeText.swap16();
    const utf16BeBuf = Buffer.concat([Buffer.from([0xfe, 0xff]), utf16BeText]);
    // UTF-32 LE BOM (FF FE 00 00) must NOT be misclassified as UTF-16 LE
    const utf32LeBuf = Buffer.from([0xff, 0xfe, 0x00, 0x00, 0x41, 0x00, 0x00, 0x00]);

    await fs.writeFile(path.join(bomDir, "le.ps1"), utf16LeBuf);
    await fs.writeFile(path.join(bomDir, "be.rc"), utf16BeBuf);
    await fs.writeFile(path.join(bomDir, "u32.txt"), utf32LeBuf);

    const encRes = await runReadSlices({
      cwd: bomDir,
      outlines: ["le.ps1", "be.rc", "u32.txt"],
    });
    assert.equal(encRes.isError, false);
    assert.doesNotMatch(encRes.text, /UTF-16 encoded file is not supported/);
    assert.match(encRes.text, /## Outline: le\.ps1 \(2 lines\)/);
    assert.match(encRes.text, /## Outline: be\.rc \(2 lines\)/);
    assert.match(encRes.text, /u32\.txt\nERROR: Binary file cannot be read as text:/);
  });

  it("coerces bare single strings for paths/outlines/lineRanges, preserves corruption guards, and appends 1-line examples on validation errors", async () => {
    const bareDir = await fs.mkdtemp(path.join(os.tmpdir(), "agy-fast-bare-str-"));
    try {
      await fs.writeFile(
        path.join(bareDir, "app.ts"),
        "export function alpha() {\n  return 1;\n}\nexport function beta() {\n  return 2;\n}\n",
        "utf8",
      );

      // 1. Bare single-string coercion works for quick_outline.paths, read_slices.outlines, and read_slices.lineRanges
      const qoRes = await runQuickOutline({
        cwd: bareDir,
        paths: "app.ts" as unknown as string[],
      });
      assert.equal(qoRes.isError, false);
      assert.match(qoRes.text, /L1-L3 \[function\] alpha/);

      const rsOutlineRes = await runReadSlices({
        cwd: bareDir,
        outlines: "app.ts" as unknown as string[],
      });
      assert.equal(rsOutlineRes.isError, false);
      assert.match(rsOutlineRes.text, /L4-L6 \[function\] beta/);

      const rsRangeRes = await runReadSlices({
        cwd: bareDir,
        lineRanges: "app.ts:1-3,4-6" as unknown as string[],
      });
      assert.equal(rsRangeRes.isError, false);
      assert.match(rsRangeRes.text, /export function alpha/);
      assert.match(rsRangeRes.text, /export function beta/);

      // 2. Corrupted literals ("true"/"false"/"null") and malformed JSON fragments starting with "[" or "{" NEVER coerce
      for (const lit of ["true", "false", "null"]) {
        const qoLit = await runQuickOutline({ cwd: bareDir, paths: lit as unknown as string[] });
        assert.equal(qoLit.isError, true);
        assert.match(qoLit.text, /serialization corruption detected/i);

        const rsLit = await runReadSlices({ cwd: bareDir, lineRanges: lit as unknown as string[] });
        assert.equal(rsLit.isError, true);
        assert.match(rsLit.text, /serialization corruption detected/i);
      }

      for (const frag of ['["app.ts', '{"path":"app.ts"', "{}", ""]) {
        const qoFrag = await runQuickOutline({ cwd: bareDir, paths: frag as unknown as string[] });
        assert.equal(qoFrag.isError, true);
        assert.match(qoFrag.text, /\nExample: \{"paths":\["src\/app\.ts"\]\}/);

        const rsOutFrag = await runReadSlices({ cwd: bareDir, outlines: frag as unknown as string[] });
        assert.equal(rsOutFrag.isError, true);
        assert.match(rsOutFrag.text, /\nExample: \{"outlines":\["src\/app\.ts"\]/);

        const rsRangeFrag = await runReadSlices({ cwd: bareDir, lineRanges: frag as unknown as string[] });
        assert.equal(rsRangeFrag.isError, true);
        assert.match(rsRangeFrag.text, /\nExample: \{"lineRanges":\["src\/app\.ts:1-60"\]\}/);
      }

      // 3. Validation errors include parseable 1-line Example JSON
      const badRange = await runReadSlices({
        cwd: bareDir,
        lineRanges: "not-a-range" as unknown as string[],
      });
      assert.equal(badRange.isError, true);
      const rangeEx = badRange.text.match(/\nExample: (\{.*\})$/);
      assert.ok(rangeEx, badRange.text);
      assert.deepEqual(JSON.parse(rangeEx[1]!), { lineRanges: ["src/app.ts:1-60"] });

      const emptySlice = await runReadSlices({ cwd: bareDir });
      assert.equal(emptySlice.isError, true);
      const emptyEx = emptySlice.text.match(/\nExample: (\{.*\})$/);
      assert.ok(emptyEx, emptySlice.text);
      assert.ok(Array.isArray(JSON.parse(emptyEx[1]!).outlines));
    } finally {
      await fs.rm(bareDir, { recursive: true, force: true });
    }
  });

  it("extracts Python Flask/FastAPI route, dataclass, and fixture metadata safely across comments and string literals", async () => {
    const pyDir = await fs.mkdtemp(path.join(os.tmpdir(), "agy-fast-py-routes-"));
    try {
      await fs.writeFile(
        path.join(pyDir, "routes.py"),
        [
          "from dataclasses import dataclass",
          "import pytest",
          "",
          "@app.route('/api/items', methods=['GET', 'POST'])",
          "def list_items():",
          "    return []",
          "",
          "@app.route(",
          "    '/api/inline-comment',  # don't change (v1)",
          "    methods=('PUT', 'DELETE'),  # trailing )",
          ")  # after closing paren @dataclass",
          "def update_inline():",
          "    return True",
          "",
          "@app.route(rule='/api/rule', methods=['PATCH'])",
          "def patch_rule():",
          "    return {}",
          "",
          "@app.route(methods=['POST'], rule='/api/reordered')",
          "def reordered_rule():",
          "    return {}",
          "",
          "@router.post('/items', dependencies=[Depends(load(path='/wrong'))])",
          "async def create_item():",
          "    return {}",
          "",
          "@router.api_route(path='/v2/items', methods=['GET'])",
          "def get_v2():",
          "    return {}",
          "",
          "@dataclass(frozen=True)",
          "class ItemModel:",
          "    name: str",
          "",
          "@pytest.fixture(scope='module')",
          "def sample_item():",
          "    return ItemModel('ok')",
          "",
          "# @app.get('/ignored')",
          "@other  # not @dataclass",
          "@deprecated(\"use @app.get('/v2') and @pytest.fixture\")",
          "def plain():",
          "    return 42",
        ].join("\n") + "\n",
        "utf8",
      );

      const content = await fs.readFile(path.join(pyDir, "routes.py"), "utf8");
      const syms = extractSymbols("routes.py", content);
      const byName = new Map(syms.map((s) => [s.name, s]));
      assert.equal(byName.get("list_items")?.detail, "(route GET|POST /api/items)");
      assert.equal(byName.get("update_inline")?.detail, "(route PUT|DELETE /api/inline-comment)");
      assert.equal(byName.get("patch_rule")?.detail, "(route PATCH /api/rule)");
      assert.equal(byName.get("reordered_rule")?.detail, "(route POST /api/reordered)");
      assert.equal(byName.get("create_item")?.detail, "(route POST /items)");
      assert.equal(byName.get("get_v2")?.detail, "(route GET /v2/items)");
      assert.equal(byName.get("ItemModel")?.detail, "(@dataclass)");
      assert.equal(byName.get("sample_item")?.detail, "(@pytest.fixture)");
      assert.equal(byName.get("plain")?.detail, undefined);

      const outRes = await runReadSlices({ cwd: pyDir, outlines: ["routes.py"] });
      assert.equal(outRes.isError, false);
      assert.match(outRes.text, /\[function\] list_items \(route GET\|POST \/api\/items\)/);
      assert.match(outRes.text, /\[function\] update_inline \(route PUT\|DELETE \/api\/inline-comment\)/);
      assert.match(outRes.text, /\[function\] patch_rule \(route PATCH \/api\/rule\)/);
      assert.match(outRes.text, /\[function\] reordered_rule \(route POST \/api\/reordered\)/);
      assert.match(outRes.text, /\[function\] create_item \(route POST \/items\)/);
      assert.match(outRes.text, /\[function\] get_v2 \(route GET \/v2\/items\)/);
      assert.match(outRes.text, /\[class\] ItemModel \(@dataclass\)/);
      assert.match(outRes.text, /\[function\] sample_item \(@pytest\.fixture\)/);
      assert.match(outRes.text, /\[function\] plain\s*$/m);
    } finally {
      await fs.rm(pyDir, { recursive: true, force: true });
    }
  });

  it("rejects non-route mock/cache decorators, backslash-newline continuations, PEP 614 spoofing, and supports PEP 701 f-strings + route length cap", async () => {
    const pyDir = await fs.mkdtemp(path.join(os.tmpdir(), "agy-fast-py-routes-edge-"));
    try {
      const longPath = "/" + "segment/".repeat(20) + "tail";
      await fs.writeFile(
        path.join(pyDir, "edge_cases.py"),
        [
          "from unittest import mock",
          "import unittest.mock",
          "import pytest",
          "",
          '@mock.patch("my_app.services.send_email")',
          "def test_send_email(mock_send):",
          "    pass",
          "",
          '@unittest.mock.patch("app.db.connect")',
          "@pytest.fixture",
          "def db_fixture():",
          "    return None",
          "",
          '@mock.patch("/leading/slash/mock")',
          "@pytest.fixture(scope='function')",
          "def slash_mock_fixture():",
          "    return None",
          "",
          '@cache.get("user_profile_v1")',
          "def get_profile():",
          "    return {}",
          "",
          '@responses.get("https://api.example.com/v1/users")',
          "def test_users_stub():",
          "    pass",
          "",
          '@app.GET("/uppercase-method")',
          "def uppercase_non_route():",
          "    pass",
          "",
          '@app.get("/api/\\',
          'items")',
          "def continued_literal():",
          "    return []",
          "",
          "@my_table[",
          '    """',
          "@app.get('/spoofed')",
          '    """',
          "]",
          "def subscript_decorated():",
          "    return 1",
          "",
          '@app.get(summary=f"Items for {user["a)b"]}", path="/pep701-items")',
          "def pep701_route():",
          "    return []",
          "",
          `@app.get("${longPath}")`,
          "def long_route():",
          "    return []",
        ].join("\n") + "\n",
        "utf8",
      );

      const content = await fs.readFile(path.join(pyDir, "edge_cases.py"), "utf8");
      const syms = extractSymbols("edge_cases.py", content);
      const byName = new Map(syms.map((s) => [s.name, s]));

      // P1 #1: non-route decorators ignored & stacked @pytest.fixture preserved
      assert.equal(byName.get("test_send_email")?.detail, undefined);
      assert.equal(byName.get("db_fixture")?.detail, "(@pytest.fixture)");
      assert.equal(byName.get("slash_mock_fixture")?.detail, "(@pytest.fixture)");
      assert.equal(byName.get("get_profile")?.detail, undefined);
      assert.equal(byName.get("test_users_stub")?.detail, undefined);
      assert.equal(byName.get("uppercase_non_route")?.detail, undefined);

      // P1 #2: backslash-newline continuation rejected (no raw newline in detail)
      assert.equal(byName.get("continued_literal")?.detail, undefined);

      // P2 #1: PEP 614 subscript decorator containing triple-quoted spoofed route
      assert.equal(byName.get("subscript_decorated")?.detail, undefined);

      // P2 #2: PEP 701 same-quote f-string before path= + long route display cap
      assert.equal(byName.get("pep701_route")?.detail, "(route GET /pep701-items)");
      const longDetail = byName.get("long_route")?.detail;
      assert.ok(longDetail && longDetail.startsWith("(route GET /segment/"));
      assert.ok(longDetail.endsWith("...)"));
      assert.ok(longDetail.length <= 120);

      // Ensure every formatted outline line stays strictly single-line
      const outRes = await runReadSlices({ cwd: pyDir, outlines: ["edge_cases.py"] });
      assert.equal(outRes.isError, false);
      assert.doesNotMatch(outRes.text, /route PATCH/);
      assert.doesNotMatch(outRes.text, /spoofed/);
      assert.match(outRes.text, /\[function\] db_fixture \(@pytest\.fixture\)/);
      assert.match(outRes.text, /\[function\] pep701_route \(route GET \/pep701-items\)/);
    } finally {
      await fs.rm(pyDir, { recursive: true, force: true });
    }
  });

  it("reads BOM-marked UTF-16 LE/BE files (e.g. Windows PowerShell 5.1 `>` output) in outlines and slices", async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), "agy-fast-utf16-"));
    try {
      const py = "def 计算总价(items):\r\n    return sum(items)\r\n\r\nclass Order:\r\n    def total(self):\r\n        return 1\r\n";
      const le = Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from(py, "utf16le")]);
      const beBody = Buffer.from("alpha\r\nWARN: low memory\r\nomega\r\n", "utf16le").swap16();
      await fs.writeFile(path.join(dir, "u16le.py"), le);
      await fs.writeFile(path.join(dir, "build.log"), Buffer.concat([Buffer.from([0xfe, 0xff]), beBody]));

      const res = await runReadSlices({
        cwd: dir,
        outlines: ["u16le.py"],
        lineRanges: ["u16le.py:1-2", "build.log:2-2"],
      });
      assert.equal(res.isError, false);
      assert.doesNotMatch(res.text, /UTF-16 encoded file is not supported/);
      assert.match(res.text, /## Outline: u16le\.py \(7 lines\)/);
      assert.match(res.text, /L4-L6 \[class\] Order/);
      assert.match(res.text, /1: def 计算总价\(items\):/);
      assert.match(res.text, /2: WARN: low memory/);

      const outline = await runQuickOutline({ cwd: dir, paths: ["u16le.py"] });
      assert.match(outline.text, /\[method\] total/);

      // Only the file BOM is removed: a leading U+FEFF in the content itself survives.
      await fs.writeFile(
        path.join(dir, "feff.txt"),
        Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from("\uFEFFkeep\r\n", "utf16le")]),
      );
      // BOM-only file, odd payload length, lone surrogate, and BOM-prefixed binary (decoded NUL).
      await fs.writeFile(path.join(dir, "bom-only.txt"), Buffer.from([0xff, 0xfe]));
      await fs.writeFile(path.join(dir, "odd.txt"), Buffer.from([0xff, 0xfe, 0x41, 0x00, 0x42]));
      await fs.writeFile(path.join(dir, "lone.txt"), Buffer.from([0xff, 0xfe, 0x00, 0xd8, 0x41, 0x00]));
      await fs.writeFile(path.join(dir, "bin.dat"), Buffer.from([0xff, 0xfe, 0x41, 0x00, 0x00, 0x00, 0x42, 0x00]));
      const edge = await runReadSlices({
        cwd: dir,
        lineRanges: ["feff.txt:1-1", "bom-only.txt:1-1", "odd.txt:1-1", "lone.txt:1-1", "bin.dat:1-1"],
      });
      assert.match(edge.text, /1: \uFEFFkeep/);
      assert.match(edge.text, /## Slice: bom-only\.txt \(1 lines\)/);
      assert.match(edge.text, /odd\.txt\nERROR: Malformed UTF-16 file cannot be read as text: .*\[UTF-16 LE\]/);
      assert.match(edge.text, /lone\.txt\nERROR: Malformed UTF-16 file cannot be read as text: .*\[UTF-16 LE\]/);
      assert.match(edge.text, /bin\.dat\nERROR: Binary file cannot be read as text:/);
    } finally {
      await fs.rm(dir, { recursive: true, force: true });
    }
  });

  it("accurately outlines TS non-null division, nested generics & arrow methods, 4-backtick Markdown fences, Rust raw strings, 0-indent JSON, and quoted YAML keys", () => {
    // 1. TS postfix non-null assertion `arr[0]! / 2` before `{` must NOT enter regex mode and truncate endLine
    const tsNonNull = extractSymbols(
      "weights.ts",
      [
        "export function computeWeights(arr: number[]) {",
        "  if (arr[0]! / 2 > 1) {",
        "    return arr[0]!;",
        "  }",
        "  const extra = 42;",
        "  return extra;",
        "}",
      ].join("\n"),
    );
    assert.deepEqual(
      tsNonNull.map((s) => `${s.kind}:${s.name}:${s.startLine}-${s.endLine}`),
      ["function:computeWeights:1-7"],
    );

    // 2. TS nested generics (`Record<string, unknown>`), ES `#private` / `*generator` methods, and class arrow properties
    const tsGenerics = extractSymbols(
      "service.ts",
      [
        "export type Handler<T = Record<string, unknown>> = {",
        "  handle(input: T): void;",
        "};",
        "export class EventService {",
        "  async fetchAll<T = Array<string>>(url: string): Promise<T> {",
        "    return url as unknown as T;",
        "  }",
        "  private onMessage = async (payload: string) => {",
        "    return payload.trim();",
        "  };",
        "  #flushQueue() {",
        "    return true;",
        "  }",
        "}",
      ].join("\n"),
    );
    assert.deepEqual(
      tsGenerics.map((s) => `${s.kind}:${s.name}:${s.startLine}-${s.endLine}`),
      [
        "type:Handler:1-3",
        "class:EventService:4-14",
        "method:fetchAll:5-7",
        "method:onMessage:8-10",
        "method:#flushQueue:11-13",
      ],
    );

    // 3. CommonMark 4-backtick outer fence containing 3-backtick inner fence
    const mdNested = extractSymbols(
      "GUIDE.md",
      [
        "# Overview",
        "````markdown",
        "```bash",
        "# Fake Heading Inside Nested Code Fence",
        "```",
        "````",
        "## Real Section After Example",
        "Body line",
      ].join("\n"),
    );
    assert.deepEqual(
      mdNested.map((s) => `${s.kind}:${s.name}:${s.startLine}-${s.endLine}`),
      ["h1:Overview:1-8", "h2:Real Section After Example:7-8"],
    );

    // 4. Rust multiline raw string r#"..."# with unbalanced `{` and fake `fn`
    const rsRaw = extractSymbols(
      "shader.rs",
      [
        "pub fn build_shader() -> &'static str {",
        '    let wgsl = r#"',
        "fn vertex_main() {",
        '    "#;',
        "    wgsl",
        "}",
        "pub fn after_shader() {}",
      ].join("\n"),
    );
    assert.deepEqual(
      rsRaw.map((s) => `${s.kind}:${s.name}:${s.startLine}-${s.endLine}`),
      ["fn:build_shader:1-6", "fn:after_shader:7-7"],
    );

    // 5. GitHub Actions YAML quoted `"on":` + 0-indent JSON root keys + array-root JSON
    const ymlCi = extractSymbols(
      "ci.yml",
      [
        "name: CI",
        '"on":',
        "  push:",
        "    branches: [main, dev]",
        "jobs:",
        "  verify:",
        "    runs-on: ubuntu-latest",
      ].join("\n"),
    );
    assert.deepEqual(
      ymlCi.map((s) => `${s.kind}:${s.name}:${s.startLine}-${s.endLine}`),
      ["key:name:1-1", "key:on:2-4", "key:jobs:5-7"],
    );

    const zeroIndentJson = extractSymbols(
      "package.json",
      '{\n"name": "pkg",\n"scripts": {\n  "build": "tsc"\n}\n}',
    );
    assert.deepEqual(
      zeroIndentJson.map((s) => `${s.kind}:${s.name}:${s.startLine}-${s.endLine}`),
      ["key:name:2-2", "key:scripts:3-5"],
    );
    assert.deepEqual(extractSymbols("items.json", '[\n  { "id": 1 },\n  { "id": 2 }\n]'), []);
  });

  it("extracts SQL (.sql) DDL symbol outlines across comments, quoted/schema names, and $$ bodies", () => {
    const sqlDoc = [
      "-- Initial database migration", // 1
      "/* Block comment with fake statement:", // 2
      "   CREATE TABLE should_ignore (id int);", // 3
      "*/", // 4
      "BEGIN;", // 5
      "", // 6
      "CREATE SCHEMA IF NOT EXISTS analytics;", // 7
      "", // 8
      "CREATE SEQUENCE IF NOT EXISTS public.user_id_seq", // 9
      "  START WITH 1000;", // 10
      "", // 11
      "CREATE TYPE public.account_status AS ENUM (", // 12
      "  'pending',", // 13
      "  'active;verified'", // 14
      ");", // 15
      "", // 16
      "CREATE TEMP TABLE IF NOT EXISTS \"public\".\"users\" (", // 17
      "  id BIGINT PRIMARY KEY DEFAULT nextval('public.user_id_seq'), -- inline ; comment", // 18
      "  email TEXT NOT NULL,", // 19
      "  status public.account_status DEFAULT 'pending'", // 20
      ");", // 21
      "", // 22
      "CREATE UNIQUE INDEX CONCURRENTLY IF NOT EXISTS idx_users_email", // 23
      "  ON public.users (email);", // 24
      "", // 25
      "CREATE MATERIALIZED VIEW `analytics`.`active_users` AS", // 26
      "SELECT id, email", // 27
      "FROM public.users", // 28
      "WHERE status = 'active;verified';", // 29
      "", // 30
      "CREATE OR REPLACE FUNCTION public.normalize_email(raw_email TEXT)", // 31
      "RETURNS TEXT", // 32
      "LANGUAGE plpgsql", // 33
      "AS $$", // 34
      "DECLARE", // 35
      "  cleaned TEXT := lower(trim(raw_email));", // 36
      "BEGIN", // 37
      "  IF cleaned = '' THEN", // 38
      "    RETURN NULL;", // 39
      "  END IF;", // 40
      "  RETURN cleaned;", // 41
      "END;", // 42
      "$$;", // 43
      "", // 44
      "CREATE PROCEDURE analytics.refresh_views()", // 45
      "LANGUAGE plpgsql AS $proc$", // 46
      "BEGIN", // 47
      "  REFRESH MATERIALIZED VIEW analytics.active_users;", // 48
      "END;", // 49
      "$proc$;", // 50
      "", // 51
      "CREATE TRIGGER trg_users_normalize", // 52
      "  BEFORE INSERT ON public.users", // 53
      "  FOR EACH ROW EXECUTE FUNCTION public.normalize_email();", // 54
      "", // 55
      "ALTER TABLE IF EXISTS ONLY \"public\".\"users\"", // 56
      "  ADD COLUMN updated_at TIMESTAMPTZ DEFAULT NOW();", // 57
      "", // 58
      "COMMIT;", // 59
    ].join("\n");

    const syms = extractSymbols("001_init.sql", sqlDoc);
    assert.deepEqual(
      syms.map((s) => `${s.kind}:${s.name}:${s.startLine}-${s.endLine}`),
      [
        "schema:analytics:7-7",
        "sequence:public.user_id_seq:9-10",
        "type:public.account_status:12-15",
        "table:public.users:17-21",
        "index:idx_users_email:23-24",
        "view:analytics.active_users:26-29",
        "function:public.normalize_email:31-43",
        "procedure:analytics.refresh_views:45-50",
        "trigger:trg_users_normalize:52-54",
        "alter:public.users:56-57",
      ],
    );

    // SQLite / MySQL BEGIN ... END; compound trigger without $$
    const sqliteTrigger = [
      "CREATE TRIGGER audit_log_insert AFTER INSERT ON users",
      "BEGIN",
      "  INSERT INTO audit_log(user_id) VALUES (NEW.id);",
      "  UPDATE counters SET total = total + 1;",
      "END;",
    ].join("\n");
    assert.deepEqual(
      extractSymbols("trigger.sql", sqliteTrigger).map((s) => `${s.kind}:${s.name}:${s.startLine}-${s.endLine}`),
      ["trigger:audit_log_insert:1-5"],
    );
  });

  it("extracts Protocol Buffers (.proto) and GraphQL (.graphql/.gql) schema outlines", () => {
    const protoDoc = [
      'syntax = "proto3";', // 1
      "package acme.orders.v1;", // 2
      "", // 3
      "/* message FakeCommented { string id = 1; } */", // 4
      "message Order {", // 5
      "  enum Status {", // 6
      "    STATUS_UNSPECIFIED = 0;", // 7
      "    STATUS_PAID = 1;", // 8
      "  }", // 9
      "  oneof payment {", // 10
      "    string card_token = 2;", // 11
      "    string bank_iban = 3;", // 12
      "  }", // 13
      "  string message = 4; // field named message, not a declaration", // 14
      "}", // 15
      "", // 16
      "extend google.protobuf.FieldOptions {", // 17
      "  bool redacted = 50001;", // 18
      "}", // 19
      "", // 20
      "service OrderService {", // 21
      "  rpc GetOrder(GetOrderRequest) returns (GetOrderResponse);", // 22
      "  rpc CreateOrder(CreateOrderRequest) returns (CreateOrderResponse) {", // 23
      "    option (google.api.http) = {", // 24
      '      post: "/v1/orders"', // 25
      "    };", // 26
      "  }", // 27
      "}", // 28
    ].join("\n");

    const protoSyms = extractSymbols("orders.proto", protoDoc);
    assert.deepEqual(
      protoSyms.map((s) => `${s.kind}:${s.name}:${s.startLine}-${s.endLine}:d${s.depth}`),
      [
        "package:acme.orders.v1:2-2:d0",
        "message:Order:5-15:d0",
        "enum:Status:6-9:d1",
        "oneof:payment:10-13:d1",
        "extend:google.protobuf.FieldOptions:17-19:d0",
        "service:OrderService:21-28:d0",
        "rpc:GetOrder:22-22:d1",
        "rpc:CreateOrder:23-27:d1",
      ],
    );

    const gqlDoc = [
      '"""', // 1
      "Schema docs with fake type inside block string:", // 2
      "type FakeDocType { id: ID! }", // 3
      '"""', // 4
      "# Single-line comment: type IgnoredComment { id: ID! }", // 5
      "scalar DateTime", // 6
      "", // 7
      "directive @auth(", // 8
      "  requires: Role = ADMIN", // 9
      ") repeatable on OBJECT | FIELD_DEFINITION", // 10
      "", // 11
      "enum Role {", // 12
      "  ADMIN", // 13
      "  USER", // 14
      "}", // 15
      "", // 16
      "interface Node {", // 17
      "  id: ID!", // 18
      "}", // 19
      "", // 20
      "type User implements Node @auth(requires: USER) {", // 21
      '  """Field description containing { unbalanced brace"""', // 22
      "  id: ID! # inline comment { brace", // 23
      "  createdAt: DateTime!", // 24
      "}", // 25
      "", // 26
      "input CreateUserInput {", // 27
      "  email: String!", // 28
      "}", // 29
      "", // 30
      "union SearchResult =", // 31
      "  | User", // 32
      "  | Node", // 33
      "", // 34
      "schema {", // 35
      "  query: Query", // 36
      "  mutation: Mutation", // 37
      "}", // 38
      "", // 39
      "fragment UserFields on User {", // 40
      "  id", // 41
      "}", // 42
      "", // 43
      "query GetUser($id: ID!) {", // 44
      "  user(id: $id) { ...UserFields }", // 45
      "}", // 46
      "", // 47
      "mutation CreateUser($input: CreateUserInput!) {", // 48
      "  createUser(input: $input) { id }", // 49
      "}", // 50
      "", // 51
      "subscription OnUserCreated {", // 52
      "  userCreated { id }", // 53
      "}", // 54
    ].join("\n");

    const gqlSyms = extractSymbols("schema.graphql", gqlDoc);
    assert.deepEqual(extractSymbols("ops.gql", gqlDoc), gqlSyms);
    assert.deepEqual(
      gqlSyms.map((s) => `${s.kind}:${s.name}:${s.startLine}-${s.endLine}`),
      [
        "scalar:DateTime:6-6",
        "directive:@auth:8-10",
        "enum:Role:12-15",
        "interface:Node:17-19",
        "type:User:21-25",
        "input:CreateUserInput:27-29",
        "union:SearchResult:31-33",
        "schema:schema:35-38",
        "fragment:UserFields:40-42",
        "query:GetUser:44-46",
        "mutation:CreateUser:48-50",
        "subscription:OnUserCreated:52-54",
      ],
    );
  });

  it("extracts Terraform/HCL (.tf/.tfvars) and multi-stage Dockerfile/Containerfile outlines", () => {
    const tfDoc = [
      "terraform {", // 1
      '  required_version = ">= 1.6.0"', // 2
      "}", // 3
      "", // 4
      'provider "aws" {', // 5
      '  region = var.region', // 6
      "}", // 7
      "", // 8
      'variable "region" {', // 9
      "  type = string", // 10
      "}", // 11
      "", // 12
      "locals {", // 13
      '  common_tags = { env = "prod" }', // 14
      "}", // 15
      "", // 16
      'data "aws_ami" "ubuntu" {', // 17
      "  most_recent = true", // 18
      "}", // 19
      "", // 20
      'module "vpc" {', // 21
      '  source = "./modules/vpc"', // 22
      "}", // 23
      "", // 24
      'resource "aws_instance" "web" {', // 25
      "  ami = data.aws_ami.ubuntu.id", // 26
      "  user_data = <<-EOF", // 27
      "    #!/bin/bash", // 28
      '    echo "{ unbalanced brace inside heredoc"', // 29
      '    resource "fake" "ignored" {', // 30
      "  EOF", // 31
      "}", // 32
      "", // 33
      'output "instance_id" {', // 34
      "  value = aws_instance.web.id", // 35
      "}", // 36
    ].join("\n");

    assert.deepEqual(
      extractSymbols("main.tf", tfDoc).map((s) => `${s.kind}:${s.name}:${s.startLine}-${s.endLine}`),
      [
        "terraform:terraform:1-3",
        "provider:aws:5-7",
        "variable:region:9-11",
        "locals:locals:13-15",
        "data:aws_ami.ubuntu:17-19",
        "module:vpc:21-23",
        "resource:aws_instance.web:25-32",
        "output:instance_id:34-36",
      ],
    );

    const tfvarsDoc = [
      'region = "us-west-2"', // 1
      "subnets = [", // 2
      '  "10.0.1.0/24",', // 3
      '  "10.0.2.0/24",', // 4
      "]", // 5
      "tags = {", // 6
      '  owner = "platform"', // 7
      "}", // 8
      "bootstrap = <<EOF", // 9
      "echo 'hello { world'", // 10
      "EOF", // 11
    ].join("\n");

    assert.deepEqual(
      extractSymbols("prod.tfvars", tfvarsDoc).map((s) => `${s.kind}:${s.name}:${s.startLine}-${s.endLine}`),
      [
        "key:region:1-1",
        "key:subnets:2-5",
        "key:tags:6-8",
        "key:bootstrap:9-11",
      ],
    );

    const dockerDoc = [
      "# syntax=docker/dockerfile:1", // 1
      "ARG NODE_VERSION=22", // 2
      "", // 3
      "FROM --platform=$BUILDPLATFORM node:${NODE_VERSION}-alpine AS builder", // 4
      "WORKDIR /app", // 5
      "ARG NPM_TOKEN", // 6
      "RUN <<EOF", // 7
      "FROM fake_inside_heredoc", // 8
      "CMD ['ignored']", // 9
      "EOF", // 10
      "RUN npm ci && \\", // 11
      "    npm run build", // 12
      "", // 13
      "# Runtime stage", // 14
      "FROM node:${NODE_VERSION}-slim AS runner", // 15
      "WORKDIR /app", // 16
      "COPY --from=builder /app/dist ./dist", // 17
      'ENTRYPOINT ["node", "dist/mcp-server.mjs"]', // 18
      'CMD ["--stdio"]', // 19
    ].join("\n");

    const dockerSyms = extractSymbols("Dockerfile.prod", dockerDoc);
    assert.deepEqual(extractSymbols("app.dockerfile", dockerDoc), dockerSyms);
    assert.deepEqual(extractSymbols("Containerfile", dockerDoc), dockerSyms);
    assert.deepEqual(
      dockerSyms.map((s) => `${s.kind}:${s.name}:${s.startLine}-${s.endLine}:d${s.depth}`),
      [
        "arg:NODE_VERSION:2-2:d0",
        "stage:node:${NODE_VERSION}-alpine AS builder:4-12:d0",
        "arg:NPM_TOKEN:6-6:d1",
        "stage:node:${NODE_VERSION}-slim AS runner:15-19:d0",
        'entrypoint:["node", "dist/mcp-server.mjs"]:18-18:d1',
        'cmd:["--stdio"]:19-19:d1',
      ],
    );
  });

  it("extracts C/C++ (.c/.h/.cpp/.hpp/.cc/.cxx) and C# (.cs) outlines across #define macros, templates, and control flow", () => {
    const cppDoc = [
      "#pragma once", // 1
      "#define DECLARE_FAKE_TYPE(Name) \\", // 2
      "  class Name { \\", // 3
      "    void fake() {} \\", // 4
      "  }", // 5
      "", // 6
      "class ForwardOnly;", // 7 (forward decl skipped)
      "", // 8
      "namespace engine::core {", // 9
      "enum class State : int {", // 10
      "  Idle = 0,", // 11
      "  Running = 1,", // 12
      "};", // 13
      "", // 14
      "template <typename T>", // 15
      "class RingBuffer {", // 16
      "public:", // 17
      "  explicit RingBuffer(size_t cap) : cap_{cap} {", // 18
      "    if (cap == 0) {", // 19
      "      cap_ = 1;", // 20
      "    }", // 21
      "  }", // 22
      "", // 23
      "  ~RingBuffer() noexcept {", // 24
      "    clear();", // 25
      "  }", // 26
      "", // 27
      "  bool push(const T& item) {", // 28
      "    for (size_t i = 0; i < cap_; ++i) {", // 29
      '      const char* raw = R"(unbalanced { in C++ raw string)";', // 30
      "      (void)raw;", // 31
      "    }", // 32
      "    return true;", // 33
      "  }", // 34
      "private:", // 35
      "  size_t cap_;", // 36
      "};", // 37
      "}", // 38
      "", // 39
      "template <typename T>", // 40
      "constexpr T clamp_value(T v, T lo, T hi) {", // 41
      "  while (false) {}", // 42
      "  return v < lo ? lo : (v > hi ? hi : v);", // 43
      "}", // 44
    ].join("\n");

    const cppSyms = extractSymbols("ring_buffer.hpp", cppDoc);
    assert.deepEqual(extractSymbols("ring_buffer.cxx", cppDoc), cppSyms);
    assert.deepEqual(
      cppSyms.map((s) => `${s.kind}:${s.name}:${s.startLine}-${s.endLine}:d${s.depth}`),
      [
        "namespace:engine::core:9-38:d0",
        "enum:State:10-13:d1",
        "class:RingBuffer:15-37:d1",
        "method:RingBuffer:18-22:d2",
        "method:~RingBuffer:24-26:d2",
        "method:push:28-34:d2",
        "function:clamp_value:40-44:d0",
      ],
    );

    const cHeaderDoc = [
      "#ifndef STORAGE_H", // 1
      "#define STORAGE_H", // 2
      "typedef struct {", // 3
      "  int max_conns;", // 4
      "} storage_opts_t;", // 5
      "int storage_open(const storage_opts_t *opts);", // 6 (prototype skipped)
      "static inline int storage_is_valid(const storage_opts_t *opts) {", // 7
      "  switch (opts ? opts->max_conns : 0) {", // 8
      "    case 0: return 0;", // 9
      "    default: return 1;", // 10
      "  }", // 11
      "}", // 12
      "#endif", // 13
    ].join("\n");

    assert.deepEqual(
      extractSymbols("storage.h", cHeaderDoc).map((s) => `${s.kind}:${s.name}:${s.startLine}-${s.endLine}`),
      ["struct:storage_opts_t:3-5", "function:storage_is_valid:7-12"],
    );

    const csDoc = [
      "namespace Acme.Billing {", // 1
      "    public interface IBiller {", // 2
      "        Task<bool> ChargeAsync(decimal amount);", // 3
      "    }", // 4
      "", // 5
      "    public sealed record InvoiceDto(Guid Id, decimal Total);", // 6
      "", // 7
      "    public class StripeBiller : IBiller {", // 8
      "        public StripeBiller(HttpClient client) {", // 9
      '            var dir = @"C:\\temp\\";', // 10 (verbatim trailing backslash!)
      "        }", // 11
      "", // 12
      "        public async Task<bool> ChargeAsync(decimal amount) {", // 13
      "            try {", // 14
      "                if (amount <= 0) {", // 15
      "                    return false;", // 16
      "                }", // 17
      "            } catch (Exception) {", // 18
      "                return false;", // 19
      "            }", // 20
      "            return true;", // 21
      "        }", // 22
      "", // 23
      "        public string FormatAmount(decimal amount) => amount.ToString();", // 24
      "    }", // 25
      "}", // 26
    ].join("\n");

    assert.deepEqual(
      extractSymbols("StripeBiller.cs", csDoc).map((s) => `${s.kind}:${s.name}:${s.startLine}-${s.endLine}:d${s.depth}`),
      [
        "namespace:Acme.Billing:1-26:d0",
        "interface:IBiller:2-4:d1",
        "record:InvoiceDto:6-6:d1",
        "class:StripeBiller:8-25:d1",
        "method:StripeBiller:9-11:d2",
        "method:ChargeAsync:13-22:d2",
        "method:FormatAmount:24-24:d2",
      ],
    );
  });

  it("outlines TS/JS component/store/context wrappers and export default blocks with true multi-line endLine", () => {
    const reactAndStoreDoc = [
      "export const ThemeContext = createContext<ThemeState>({", // 1
      '  mode: "dark",', // 2
      "});", // 3
      "", // 4
      "export const PrimaryButton = React.memo(", // 5
      "  forwardRef<", // 6
      "    HTMLButtonElement,", // 7
      "    { label: string; onClick?: (ev: MouseEvent) => void }", // 8
      "  >(function PrimaryButton(props, ref) {", // 9
      "    return <button ref={ref}>{props.label}</button>;", // 10
      "  }),", // 11
      ");", // 12
      "", // 13
      "export const SearchInput = React.forwardRef<HTMLInputElement, InputProps>((props, ref) => {", // 14
      "  return <input ref={ref} {...props} />;", // 15
      "});", // 16
      "", // 17
      "export const VueWidget = defineComponent({", // 18
      '  name: "VueWidget",', // 19
      "  setup() {", // 20
      "    return {};", // 21
      "  },", // 22
      "});", // 23
      "", // 24
      'export const useCartStore = defineStore("cart", () => {', // 25
      "  const items: string[] = [];", // 26
      "  return { items };", // 27
      "});", // 28
    ].join("\n");

    assert.deepEqual(
      extractSymbols("components.tsx", reactAndStoreDoc).map(
        (s) => `${s.kind}:${s.name}:${s.startLine}-${s.endLine}`,
      ),
      [
        "const:ThemeContext:1-3",
        "component:PrimaryButton:5-12",
        "component:SearchInput:14-16",
        "component:VueWidget:18-23",
        "const:useCartStore:25-28",
      ],
    );

    const viteConfigDoc = [
      'import { defineConfig } from "vite";', // 1
      "", // 2
      "export default defineConfig({", // 3
      "  server: {", // 4
      "    port: 5173,", // 5
      "  },", // 6
      "});", // 7
    ].join("\n");
    assert.deepEqual(
      extractSymbols("vite.config.ts", viteConfigDoc).map(
        (s) => `${s.kind}:${s.name}:${s.startLine}-${s.endLine}`,
      ),
      ["export:default:3-7"],
    );

    const objDefaultDoc = [
      "export default {", // 1
      "  reactStrictMode: true,", // 2
      "  experimental: { typedRoutes: true },", // 3
      "} satisfies NextConfig;", // 4
    ].join("\n");
    assert.deepEqual(
      extractSymbols("next.config.ts", objDefaultDoc).map(
        (s) => `${s.kind}:${s.name}:${s.startLine}-${s.endLine}`,
      ),
      ["export:default:1-4"],
    );

    const fnDefaultDoc = [
      "export default async function (req: Request) {", // 1
      '  return new Response("ok");', // 2
      "}", // 3
    ].join("\n");
    assert.deepEqual(
      extractSymbols("route.ts", fnDefaultDoc).map(
        (s) => `${s.kind}:${s.name}:${s.startLine}-${s.endLine}`,
      ),
      ["function:default:1-3"],
    );
  });

  it("ignores </script> and </style> inside literals/comments in SFCs and outlines .astro components", () => {
    const vueLiteralClose = [
      '<script setup lang="ts">', // 1
      'const fakeStr = "</script>";', // 2
      "const fakeTpl = `<script>${1 + 1}</script>`;", // 3
      "// line comment mentioning </script>", // 4
      "/* block comment mentioning </script> */", // 5
      "function renderEmbed() {", // 6
      "  return fakeStr + fakeTpl;", // 7
      "}", // 8
      "</script>", // 9
      "", // 10
      "<template>", // 11
      '  <main><section id="embed-root"><EmbedModal /></section></main>', // 12
      "</template>", // 13
      "", // 14
      '<style scoped lang="scss">', // 15
      "/* comment with </style> */", // 16
      "// scss comment with </style>", // 17
      '.embed::after { content: "</style>"; background: url(https://example.com/a.svg); }', // 18
      "@media (max-width: 768px) {", // 19
      "  .embed { display: block; }", // 20
      "}", // 21
      "</style>", // 22
    ].join("\n");

    assert.deepEqual(
      extractSymbols("Embed.vue", vueLiteralClose).map(
        (s) => `${s.kind}:${s.name}:${s.startLine}-${s.endLine}:d${s.depth}`,
      ),
      [
        'script:<script setup lang="ts">:1-9:d0',
        "function:renderEmbed:6-8:d1",
        "template:<template>:11-13:d0",
        "block:<main>:12-12:d1",
        "block:<section #embed-root>:12-12:d2",
        "component:<EmbedModal>:12-12:d2",
        'style:<style scoped lang="scss">:15-22:d0',
        "@media:(max-width: 768px):19-21:d1",
      ],
    );

    const astroDoc = [
      "---", // 1
      "export interface Props {", // 2
      "  title: string;", // 3
      "}", // 4
      "const rule = `", // 5
      "---", // 6 (inside template literal — must NOT close frontmatter!)
      "`;", // 7
      "function buildHeading(title: string) {", // 8
      "  return title.toUpperCase();", // 9
      "}", // 10
      "---", // 11
      "", // 12
      "<main>", // 13
      '  <section id="hero">', // 14
      "    <SearchModal />", // 15
      "  </section>", // 16
      "</main>", // 17
      "", // 18
      "<script>", // 19
      '  const ignore = "</script>";', // 20
      "  function hydrateHero() {", // 21
      "    return ignore;", // 22
      "  }", // 23
      "</script>", // 24
      "", // 25
      "<style>", // 26
      "  :root { --hero-gap: 1rem; }", // 27
      "</style>", // 28
    ].join("\n");

    assert.deepEqual(
      extractSymbols("Hero.astro", astroDoc).map(
        (s) => `${s.kind}:${s.name}:${s.startLine}-${s.endLine}:d${s.depth}`,
      ),
      [
        "frontmatter:---:1-11:d0",
        "interface:Props:2-4:d1",
        "function:buildHeading:8-10:d1",
        "block:<main>:13-17:d0",
        "block:<section #hero>:14-16:d1",
        "component:<SearchModal>:15-15:d2",
        "script:<script>:19-24:d0",
        "function:hydrateHero:21-23:d1",
        "style:<style>:26-28:d0",
        "tokens::root:27-27:d1",
      ],
    );
  });

  it("extracts YAML depth-1 section children while skipping literal/folded block scalars", () => {
    const ghaDoc = [
      "name: Release", // 1
      '"on":', // 2
      "  push:", // 3
      "    branches: [main]", // 4
      "", // 5
      "jobs:", // 6
      "  build:", // 7
      "    runs-on: ubuntu-latest", // 8
      "    steps:", // 9
      "      - name: Run suite", // 10
      "        run: |", // 11
      '          echo "key: val"', // 12 (inside `|` — must NOT become a YAML symbol!)
      "          fake_sibling:", // 13
      "            nested: 1", // 14
      "  deploy:", // 15
      "    needs: build", // 16
      "    steps:", // 17
      "      - run: >-", // 18
      '          echo "another_key: ignored"', // 19
      "", // 20
      "notes: |-", // 21
      "  fake_section:", // 22
      "    item: true", // 23
    ].join("\n");

    assert.deepEqual(
      extractSymbols("release.yml", ghaDoc).map(
        (s) => `${s.kind}:${s.name}:${s.startLine}-${s.endLine}:d${s.depth}`,
      ),
      [
        "key:name:1-1:d0",
        "key:on:2-4:d0",
        "key:jobs:6-19:d0",
        "section:jobs.build:7-14:d1",
        "section:jobs.deploy:15-19:d1",
        "key:notes:21-23:d0",
      ],
    );

    const openApiDoc = [
      "openapi: 3.1.0", // 1
      "paths:", // 2
      "  /v1/users:", // 3
      "    get:", // 4
      "      summary: List users", // 5
      "  /v1/users/{id}:", // 6
      "    delete:", // 7
      "      summary: Delete user", // 8
    ].join("\n");

    assert.deepEqual(
      extractSymbols("openapi.yaml", openApiDoc).map(
        (s) => `${s.kind}:${s.name}:${s.startLine}-${s.endLine}:d${s.depth}`,
      ),
      [
        "key:openapi:1-1:d0",
        "key:paths:2-8:d0",
        "section:paths./v1/users:3-5:d1",
        "section:paths./v1/users/{id}:6-8:d1",
      ],
    );
  });

  it("supports Python PEP 695 type aliases, match blocks, decorator-aware methods, and triple-quoted f-string docstrings", () => {
    const pyDoc = [
      "type Scalar = int | float | str", // 1
      "", // 2
      "type Matrix[T: (int, float)] = (", // 3
      "    list[list[T]]", // 4
      ")", // 5
      "", // 6
      'type = "not_a_type_alias"', // 7 (soft-keyword assignment ignored)
      'match = "not_a_match_stmt"', // 8 (soft-keyword assignment ignored)
      "", // 9
      "class Repository[T]:", // 10
      '    """', // 11
      "    Docstring example that must be ignored:", // 12
      "    def fake_in_docstring():", // 13
      "        pass", // 14
      '    """', // 15
      "", // 16
      "    @classmethod", // 17
      '    def create(cls, prefix: str) -> "Repository[T]":', // 18
      '        msg = f"""{prefix.strip(\'"""\')}', // 19
      "def fake_in_triple_fstring():", // 20
      '    pass"""', // 21
      "        _ = msg", // 22
      "        return cls()", // 23
      "", // 24
      "    @staticmethod", // 25
      "    def normalize_key(key: str) -> str:", // 26
      "        return key.strip().lower()", // 27
      "", // 28
      "    @abstractmethod", // 29
      "    async def fetch(self, action: str) -> T | None:", // 30
      "        match action:", // 31
      '            case "get":', // 32
      "                return None", // 33
      "            case _:", // 34
      "                return None", // 35
      "", // 36
      "match sys_mode:", // 37
      '    case "cli":', // 38
      "        pass", // 39
    ].join("\n");

    assert.deepEqual(
      extractSymbols("repo.py", pyDoc).map(
        (s) => `${s.kind}:${s.name}:${s.startLine}-${s.endLine}:d${s.depth}`,
      ),
      [
        "type:Scalar:1-1:d0",
        "type:Matrix:3-5:d0",
        "class:Repository:10-35:d0",
        "method:create:17-23:d1",
        "method:normalize_key:25-27:d1",
        "method:fetch:29-35:d1",
        "match:action:31-35:d2",
        "match:sys_mode:37-39:d0",
      ],
    );
  });

  it("supports Go receiver method labels, grouped type (...) blocks, and Shell (.sh/.bash/.zsh) heredoc-safe outlines", () => {
    const goDoc = [
      "package transport", // 1
      "", // 2
      "type (", // 3
      "  // Config holds transport options", // 4
      "  Config struct {", // 5
      "    Addr string", // 6
      "    Inner struct {", // 7
      "      Timeout int", // 8
      "    }", // 9
      "  }", // 10
      "", // 11
      "  Codec interface {", // 12
      "    Encode(v any) ([]byte, error)", // 13
      "  }", // 14
      "", // 15
      "  Middleware func(", // 16
      "    next Codec,", // 17
      "  ) Codec", // 18
      ")", // 19
      "", // 20
      "func (c *Config) Validate() error {", // 21
      "  return nil", // 22
      "}", // 23
      "", // 24
      "func (*Config) Reset() {}", // 25
    ].join("\n");

    assert.deepEqual(
      extractSymbols("transport.go", goDoc).map(
        (s) => `${s.kind}:${s.name}:${s.startLine}-${s.endLine}`,
      ),
      [
        "struct:Config:5-10",
        "interface:Codec:12-14",
        "type:Middleware:16-18",
        "method:Config.Validate:21-23",
        "method:Config.Reset:25-25",
      ],
    );

    const shDoc = [
      "#!/usr/bin/env bash", // 1
      "# fake_comment_fn() { echo nope; }", // 2
      "", // 3
      "function log::info {", // 4
      '  echo "[INFO] $*"', // 5
      "}", // 6
      "", // 7
      "write_template()", // 8
      "{", // 9
      "  local mask=$(( 1 << shift_bits ))", // 10 (arithmetic << must NOT open heredoc!)
      "  cat <<- 'EOF' > /tmp/out.sh", // 11
      "fake_in_heredoc() {", // 12
      '  echo "{ unbalanced brace in heredoc"', // 13
      "}", // 14
      "  EOF", // 15
      "}", // 16
      "", // 17
      "cleanup_all() {", // 18
      "  rm -f /tmp/out.sh", // 19
      "}", // 20
    ].join("\n");

    const shSyms = extractSymbols("deploy.sh", shDoc);
    assert.deepEqual(extractSymbols("deploy.bash", shSyms.length ? shDoc : ""), shSyms);
    assert.deepEqual(extractSymbols("deploy.zsh", shDoc), shSyms);
    assert.deepEqual(
      shSyms.map((s) => `${s.kind}:${s.name}:${s.startLine}-${s.endLine}`),
      [
        "function:log::info:4-6",
        "function:write_template:8-16",
        "function:cleanup_all:18-20",
      ],
    );
  });

  it("stays linear-time on adversarial P0 ReDoS/quadratic inputs in C-like, SQL, JS/Vue/Astro regex & raw blocks", () => {
    const MAX_MS = 300;
    const measure = <T>(fn: () => T): { ms: number; result: T } => {
      const t0 = performance.now();
      const result = fn();
      return { ms: performance.now() - t0, result };
    };

    // P0-1: matchCLikeCallableHeader quadratic ReDoS & slice storms
    const clikeLongIdent = "a".repeat(60000) + "+()";
    const clike1 = measure(() => extractSymbols("adversarial.cpp", clikeLongIdent));
    assert.deepEqual(clike1.result, []);
    assert.ok(clike1.ms < MAX_MS, `P0-1 long ident took ${clike1.ms.toFixed(1)}ms (expected <${MAX_MS}ms)`);

    const clikeRepeatedMod = "public () ".repeat(6000);
    const clike2 = measure(() => extractSymbols("adversarial.cs", clikeRepeatedMod));
    assert.deepEqual(clike2.result, []);
    assert.ok(clike2.ms < MAX_MS, `P0-1 repeated modifier took ${clike2.ms.toFixed(1)}ms (expected <${MAX_MS}ms)`);

    // P0-2: extractSqlSymbols quadratic stall on 120KB single-line/minified SQL
    const sqlSelects = "SELECT 1; ".repeat(12000);
    const sql1 = measure(() => extractSymbols("minified.sql", sqlSelects));
    assert.deepEqual(sql1.result, []);
    assert.ok(sql1.ms < MAX_MS, `P0-2 minified SELECT SQL took ${sql1.ms.toFixed(1)}ms (expected <${MAX_MS}ms)`);

    const sqlMixed = "SELECT 1; ".repeat(6000) + "CREATE TABLE final_tbl (id INT);";
    const sql2 = measure(() => extractSymbols("mixed.sql", sqlMixed));
    assert.deepEqual(
      sql2.result.map((s) => `${s.kind}:${s.name}:${s.startLine}-${s.endLine}`),
      ["table:final_tbl:1-1"],
    );
    assert.ok(sql2.ms < MAX_MS, `P0-2 mixed minified SQL took ${sql2.ms.toFixed(1)}ms (expected <${MAX_MS}ms)`);

    // P0-4: hasClosingRegexSlashOnLine & findRawBlockCloseTag quadratic slowdown
    const unclosedRegexLine = "return /[".repeat(6600);
    const tsRegex = measure(() => extractSymbols("regex.ts", unclosedRegexLine));
    assert.deepEqual(tsRegex.result, []);
    assert.ok(tsRegex.ms < MAX_MS, `P0-4 TS unclosed regex took ${tsRegex.ms.toFixed(1)}ms (expected <${MAX_MS}ms)`);

    const closedBracketEnd = "return /[".repeat(6600) + "]";
    const tsRegexClosed = measure(() => extractSymbols("regex2.ts", closedBracketEnd));
    assert.deepEqual(tsRegexClosed.result, []);
    assert.ok(
      tsRegexClosed.ms < MAX_MS,
      `P0-4 TS bracket-closed regex took ${tsRegexClosed.ms.toFixed(1)}ms (expected <${MAX_MS}ms)`,
    );

    const vueRegex = `<script>\n${unclosedRegexLine}\n</script>\n<template><main /></template>`;
    const vueRegexRes = measure(() => extractSymbols("Regex.vue", vueRegex));
    assert.ok(vueRegexRes.result.some((s) => s.kind === "template"));
    assert.ok(vueRegexRes.ms < MAX_MS, `P0-4 Vue unclosed regex took ${vueRegexRes.ms.toFixed(1)}ms (expected <${MAX_MS}ms)`);

    const astroRegex = `---\n${unclosedRegexLine}\n---\n<main></main>`;
    const astroRegexRes = measure(() => extractSymbols("Regex.astro", astroRegex));
    assert.ok(astroRegexRes.result.some((s) => s.kind === "frontmatter"));
    assert.ok(astroRegexRes.result.some((s) => s.kind === "block" && s.name === "<main>"));
    assert.ok(astroRegexRes.ms < MAX_MS, `P0-4 Astro unclosed regex took ${astroRegexRes.ms.toFixed(1)}ms (expected <${MAX_MS}ms)`);

    const vueMinifiedScript = `<script>${"a/b+".repeat(50000)}</script><template><main /></template>`;
    const vueDivRes = measure(() => extractSymbols("Minified.vue", vueMinifiedScript));
    assert.deepEqual(
      vueDivRes.result.map((s) => `${s.kind}:${s.name}:${s.startLine}-${s.endLine}`),
      ["script:<script>:1-1", "template:<template>:1-1", "block:<main>:1-1"],
    );
    assert.ok(vueDivRes.ms < MAX_MS, `P0-4 Vue 200KB division script took ${vueDivRes.ms.toFixed(1)}ms (expected <${MAX_MS}ms)`);
  });

  it("handles P0-3 & P1-3 YAML unquoted apostrophes/braces in prose and map sequences without dropping keys or emitting bogus sections", () => {
    // P0-3: unquoted apostrophe in plain scalar must NOT latch multiQuote
    const yamlApostrophe = [
      "name: Don't panic",
      "jobs:",
      "  build:",
      "    runs-on: ubuntu",
    ].join("\n");
    assert.deepEqual(
      extractSymbols("ci.yml", yamlApostrophe).map(
        (s) => `${s.kind}:${s.name}:${s.startLine}-${s.endLine}`,
      ),
      ["key:name:1-1", "key:jobs:2-4"],
    );

    // P0-3: unquoted `{` / `[` in plain scalar prose must NOT increment flowDepth
    const yamlProseBrace = [
      "description: Use { for blocks",
      "jobs:",
      "  build:",
    ].join("\n");
    assert.deepEqual(
      extractSymbols("prose.yaml", yamlProseBrace).map(
        (s) => `${s.kind}:${s.name}:${s.startLine}-${s.endLine}`,
      ),
      ["key:description:1-1", "key:jobs:2-3"],
    );

    const yamlPossessiveBracket = [
      "note: User's [draft] spec",
      "services:",
      "  api:",
      "    image: node",
      "  db:",
      "    image: postgres",
    ].join("\n");
    assert.deepEqual(
      extractSymbols("compose.yml", yamlPossessiveBracket).map(
        (s) => `${s.kind}:${s.name}:${s.startLine}-${s.endLine}:d${s.depth}`,
      ),
      [
        "key:note:1-1:d0",
        "key:services:2-6:d0",
        "section:services.api:3-4:d1",
        "section:services.db:5-6:d1",
      ],
    );

    // Genuine multiline quotes & flow collections still skip nested keys
    const yamlGenuineMulti = [
      'title: "hello',
      "fake_in_quote: 1",
      '  world"',
      "flow: {",
      "  fake_in_flow: 2",
      "}",
      "real_after: ok",
    ].join("\n");
    assert.deepEqual(
      extractSymbols("multi.yml", yamlGenuineMulti).map(
        (s) => `${s.kind}:${s.name}:${s.startLine}-${s.endLine}`,
      ),
      ["key:title:1-3", "key:flow:4-6", "key:real_after:7-7"],
    );

    // P1-3: sequence of maps must NOT emit duplicate section children like `env.value`
    const yamlSeqMaps = [
      "env:",
      "  - name: FOO",
      "    value: bar",
      "  - name: BAZ",
      "    value: qux",
      "jobs:",
      "  build:",
      "    runs-on: ubuntu",
      "  test:",
      "    runs-on: ubuntu",
    ].join("\n");
    assert.deepEqual(
      extractSymbols("deploy.yml", yamlSeqMaps).map(
        (s) => `${s.kind}:${s.name}:${s.startLine}-${s.endLine}:d${s.depth}`,
      ),
      [
        "key:env:1-5:d0",
        "key:jobs:6-10:d0",
        "section:jobs.build:7-8:d1",
        "section:jobs.test:9-10:d1",
      ],
    );

    // 0-indent dash sequence under top-level key
    const yamlZeroDash = [
      "env:",
      "- name: A",
      "  value: 1",
      "- name: B",
      "  value: 2",
      "next: ok",
    ].join("\n");
    assert.deepEqual(
      extractSymbols("zero-dash.yml", yamlZeroDash).map(
        (s) => `${s.kind}:${s.name}:${s.startLine}-${s.endLine}`,
      ),
      ["key:env:1-5", "key:next:6-6"],
    );
  });

  it("handles P1-1 & P1-5 C-like regressions (Kotlin/Swift bodyless methods, generics, C# where, raw-col braces, inline attributes)", () => {
    // P1-1a: Kotlin interface bodyless methods + generic `fun <T>`
    const ktDoc = [
      "interface Greeter {", // 1
      "  fun hello(): String", // 2
      "  fun bye(name: String): Unit", // 3
      "}", // 4
      "class Impl : Greeter {", // 5
      "  override fun hello(): String {", // 6
      '    return "hi"', // 7
      "  }", // 8
      "}", // 9
      "fun <T> identity(x: T): T {", // 10
      "  return x", // 11
      "}", // 12
    ].join("\n");
    assert.deepEqual(
      extractSymbols("Greeter.kt", ktDoc).map(
        (s) => `${s.kind}:${s.name}:${s.startLine}-${s.endLine}:d${s.depth}`,
      ),
      [
        "interface:Greeter:1-4:d0",
        "method:hello:2-2:d1",
        "method:bye:3-3:d1",
        "class:Impl:5-9:d0",
        "method:hello:6-8:d1",
        "function:identity:10-12:d0",
      ],
    );

    // P1-1b: Swift protocol bodyless methods
    const swiftDoc = [
      "protocol Drawable {", // 1
      "  func draw()", // 2
      "  func area() -> Double", // 3
      "}", // 4
      "struct Point {", // 5
      "  func move(dx: Int) {", // 6
      "    return", // 7
      "  }", // 8
      "}", // 9
    ].join("\n");
    assert.deepEqual(
      extractSymbols("Drawable.swift", swiftDoc).map(
        (s) => `${s.kind}:${s.name}:${s.startLine}-${s.endLine}:d${s.depth}`,
      ),
      [
        "protocol:Drawable:1-4:d0",
        "method:draw:2-2:d1",
        "method:area:3-3:d1",
        "struct:Point:5-9:d0",
        "method:move:6-8:d1",
      ],
    );

    // P1-1c + P1-5: C# `where T : class` generic constraint + inline `[HttpGet]` attribute
    const csDoc = [
      "public class Controller {", // 1
      "  public void Foo<T>(T x) where T : class {", // 2
      "    return;", // 3
      "  }", // 4
      '  [HttpGet("/items")] public string Get() {', // 5
      '    return "ok";', // 6
      "  }", // 7
      "}", // 8
    ].join("\n");
    assert.deepEqual(
      extractSymbols("Controller.cs", csDoc).map(
        (s) => `${s.kind}:${s.name}:${s.startLine}-${s.endLine}:d${s.depth}`,
      ),
      [
        "class:Controller:1-8:d0",
        "method:Foo:2-4:d1",
        "method:Get:5-7:d1",
      ],
    );

    // P1-5: C++ default string arg `"{}"`, constructor `: a_{x} { if (x) {`, inline `[[nodiscard]]`, and `operator==`/`operator()`
    const cppDoc = [
      'void foo(const char* s = "{}") {', // 1
      "  (void)s;", // 2
      "}", // 3
      "class Box {", // 4
      "public:", // 5
      "  Box(int x) : a_{x} { if (x) {", // 6
      "    a_ = 0;", // 7
      "  } }", // 8
      "  bool operator==(const Box& other) const {", // 9
      "    return a_ == other.a_;", // 10
      "  }", // 11
      "  int operator()(int delta) const {", // 12
      "    return a_ + delta;", // 13
      "  }", // 14
      "  [[nodiscard]] int compute() const {", // 15
      "    return a_;", // 16
      "  }", // 17
      "};", // 18
    ].join("\n");
    assert.deepEqual(
      extractSymbols("box.cpp", cppDoc).map(
        (s) => `${s.kind}:${s.name}:${s.startLine}-${s.endLine}:d${s.depth}`,
      ),
      [
        "function:foo:1-3:d0",
        "class:Box:4-18:d0",
        "method:Box:6-8:d1",
        "method:operator==:9-11:d1",
        "method:operator():12-14:d1",
        "method:compute:15-17:d1",
      ],
    );

    // P1-5: Java single-line `@Override` inline annotation
    const javaDoc = [
      "public class Runner {", // 1
      "  @Override public void run() {", // 2
      "    return;", // 3
      "  }", // 4
      "}", // 5
    ].join("\n");
    assert.deepEqual(
      extractSymbols("Runner.java", javaDoc).map(
        (s) => `${s.kind}:${s.name}:${s.startLine}-${s.endLine}:d${s.depth}`,
      ),
      ["class:Runner:1-5:d0", "method:run:2-4:d1"],
    );
  });

  it("handles P1-2 TS bare *generator() class methods, P1-4 <style> url(//cdn), P1-6 SQL $/CASE-END, and P1-7 Dockerfile <<< / Terraform hyphenated heredocs", () => {
    // P1-2: TS bare `*generator()` class methods while still skipping JSDoc `* ` lines
    const tsGenDoc = [
      "export class Stream {", // 1
      "  /**", // 2
      "   * notAMethod() { return 0; }", // 3
      "   */", // 4
      "  *items() {", // 5
      "    yield 1;", // 6
      "  }", // 7
      "  * spacedGen<T>(x: T) {", // 8
      "    yield x;", // 9
      "  }", // 10
      "  async *chunks() {", // 11
      "    yield 2;", // 12
      "  }", // 13
      "}", // 14
    ].join("\n");
    assert.deepEqual(
      extractSymbols("stream.ts", tsGenDoc).map(
        (s) => `${s.kind}:${s.name}:${s.startLine}-${s.endLine}:d${s.depth}`,
      ),
      [
        "class:Stream:1-14:d0",
        "method:items:5-7:d1",
        "method:spacedGen:8-10:d1",
        "method:chunks:11-13:d1",
      ],
    );

    // P1-4: single-line <style> with protocol-relative `url(//cdn...)` must NOT swallow `</style>` & `<template>`
    const singleLineStyle =
      "<style>.a{background:url(//cdn.example.com/a.png)}</style><template><div>hi</div></template>";
    assert.deepEqual(
      extractSymbols("Banner.vue", singleLineStyle).map(
        (s) => `${s.kind}:${s.name}:${s.startLine}-${s.endLine}`,
      ),
      ["style:<style>:1-1", "template:<template>:1-1"],
    );
    assert.deepEqual(
      extractSymbols("banner.html", singleLineStyle).map(
        (s) => `${s.kind}:${s.name}:${s.startLine}-${s.endLine}`,
      ),
      ["style:<style>:1-1", "template:<template>:1-1"],
    );
    const scssUrlLine =
      '<style lang="scss">.a{background:url(//cdn.example.com/a.png)}</style><template><main /></template>';
    assert.deepEqual(
      extractSymbols("BannerScss.vue", scssUrlLine).map(
        (s) => `${s.kind}:${s.name}:${s.startLine}-${s.endLine}`,
      ),
      ['style:<style lang="scss">:1-1', "template:<template>:1-1", "block:<main>:1-1"],
    );

    // P1-6: SQL `$` inside identifiers & trigger `CASE ... END;`
    const sqlDollarAndCase = [
      "CREATE TABLE sys$audit$log (id INT);", // 1
      "CREATE TABLE next_tbl (id INT);", // 2
      "CREATE TRIGGER trg_audit AFTER INSERT ON orders", // 3
      "BEGIN", // 4
      "  UPDATE stats SET label = CASE WHEN NEW.total > 100 THEN 'big' ELSE 'small' END;", // 5
      "  INSERT INTO sys$audit$log VALUES (NEW.id);", // 6
      "END;", // 7
      "CREATE TRIGGER trg_end_case AFTER UPDATE ON orders", // 8
      "BEGIN", // 9
      "  CASE WHEN NEW.total > 0 THEN INSERT INTO a VALUES (1); END CASE;", // 10
      "  INSERT INTO b VALUES (2);", // 11
      "END;", // 12
      "CREATE TABLE after_triggers (id INT);", // 13
    ].join("\n");
    assert.deepEqual(
      extractSymbols("audit.sql", sqlDollarAndCase).map(
        (s) => `${s.kind}:${s.name}:${s.startLine}-${s.endLine}`,
      ),
      [
        "table:sys$audit$log:1-1",
        "table:next_tbl:2-2",
        "trigger:trg_audit:3-7",
        "trigger:trg_end_case:8-12",
        "table:after_triggers:13-13",
      ],
    );

    // P1-7a: Dockerfile `<<<` here-string (quoted and unquoted) must NOT swallow rest of Dockerfile
    const dockerHereString = [
      "FROM alpine:3.20 AS base", // 1
      "RUN bash -c 'cat <<<hello'", // 2
      "RUN cat <<<world", // 3
      "FROM alpine:3.20 AS final", // 4
      'CMD ["echo", "ok"]', // 5
    ].join("\n");
    assert.deepEqual(
      extractSymbols("Dockerfile", dockerHereString).map(
        (s) => `${s.kind}:${s.name}:${s.startLine}-${s.endLine}:d${s.depth}`,
      ),
      [
        "stage:alpine:3.20 AS base:1-3:d0",
        "stage:alpine:3.20 AS final:4-5:d0",
        'cmd:["echo", "ok"]:5-5:d1',
      ],
    );

    // P1-7b: Terraform hyphenated heredoc `<<-END-SCRIPT`
    const tfHyphenHeredoc = [
      'resource "null_resource" "init" {', // 1
      '  provisioner "local-exec" {', // 2
      "    command = <<-END-SCRIPT", // 3
      '      echo "unbalanced {"', // 4
      '      resource "fake" "ignored" {', // 5
      "    END-SCRIPT", // 6
      "  }", // 7
      "}", // 8
      'output "done" {', // 9
      "  value = true", // 10
      "}", // 11
    ].join("\n");
    assert.deepEqual(
      extractSymbols("hyphen.tf", tfHyphenHeredoc).map(
        (s) => `${s.kind}:${s.name}:${s.startLine}-${s.endLine}`,
      ),
      ["resource:null_resource.init:1-8", "output:done:9-11"],
    );
  });

  it("ignores Shell/HCL <<< here-strings without swallowing subsequent symbols and stays linear-time on long <<< / << lines", () => {
    // Shell quoted here-string inside a function must NOT open a bogus heredoc
    const shQuotedHereString = [
      'parse_json() { jq -r .name <<< "$payload"; }', // 1
      "deploy_app() { echo ok; }", // 2
    ].join("\n");
    assert.deepEqual(
      extractSymbols("deploy.sh", shQuotedHereString).map(
        (s) => `${s.kind}:${s.name}:${s.startLine}-${s.endLine}`,
      ),
      ["function:parse_json:1-1", "function:deploy_app:2-2"],
    );

    // Shell unquoted here-string (`<<<hello`) and `<<<<EOF` must NOT swallow subsequent functions
    const shUnquotedHereString = [
      "#!/usr/bin/env bash", // 1
      "cat <<<hello", // 2
      "cat <<<<EOF", // 3
      "run_checks() {", // 4
      '  grep foo <<< "$bar"', // 5
      "  echo done", // 6
      "}", // 7
      "cleanup() {", // 8
      "  rm -rf /tmp/demo", // 9
      "}", // 10
    ].join("\n");
    assert.deepEqual(
      extractSymbols("checks.sh", shUnquotedHereString).map(
        (s) => `${s.kind}:${s.name}:${s.startLine}-${s.endLine}`,
      ),
      ["function:run_checks:4-7", "function:cleanup:8-10"],
    );

    // HCL `<<<` sequences must NOT open a bogus heredoc and swallow subsequent blocks
    const hclTripleLt = [
      'locals {', // 1
      "  weird = <<<EOF", // 2
      "  also  = <<<<MARKER", // 3
      "}", // 4
      'resource "null_resource" "after" {', // 5
      "  triggers = {}", // 6
      "}", // 7
      'output "ok" {', // 8
      "  value = true", // 9
      "}", // 10
    ].join("\n");
    assert.deepEqual(
      extractSymbols("triple.tf", hclTripleLt).map(
        (s) => `${s.kind}:${s.name}:${s.startLine}-${s.endLine}`,
      ),
      ["locals:locals:1-4", "resource:null_resource.after:5-7", "output:ok:8-10"],
    );

    // Linear-time guard on long Shell and HCL lines with repeated `<<< ` / `<< `
    const MAX_MS = 300;
    const longShell = [
      `echo ${"<<< ".repeat(10000)}${"<< ".repeat(10000)}`, // 1
      "after_long() { echo ok; }", // 2
    ].join("\n");
    const t0 = performance.now();
    const longShellSyms = extractSymbols("long.sh", longShell);
    const shMs = performance.now() - t0;
    assert.deepEqual(
      longShellSyms.map((s) => `${s.kind}:${s.name}:${s.startLine}-${s.endLine}`),
      ["function:after_long:2-2"],
    );
    assert.ok(shMs < MAX_MS, `long Shell <<< / << line took ${shMs.toFixed(1)}ms (expected <${MAX_MS}ms)`);

    const longHcl = [
      `locals { x = ${"<<< ".repeat(10000)}${"<< ".repeat(10000)} }`, // 1
      'output "after_long" { value = 1 }', // 2
    ].join("\n");
    const t1 = performance.now();
    const longHclSyms = extractSymbols("long.tf", longHcl);
    const hclMs = performance.now() - t1;
    assert.deepEqual(
      longHclSyms.map((s) => `${s.kind}:${s.name}:${s.startLine}-${s.endLine}`),
      ["locals:locals:1-1", "output:after_long:2-2"],
    );
    assert.ok(hclMs < MAX_MS, `long HCL <<< / << line took ${hclMs.toFixed(1)}ms (expected <${MAX_MS}ms)`);
  });

  it("reads symbol bodies directly via symbols shorthand, object form, nested Python depth, and Rust :: normalization", async () => {
    const symDir = await fs.mkdtemp(path.join(os.tmpdir(), "agy-fast-symbols-"));
    try {
      await fs.writeFile(
        path.join(symDir, "service.py"),
        [
          "def health():",
          "    return 'ok'",
          "",
          "class ItemService:",
          "    def get(self, item_id):",
          "        return item_id",
          "",
          "class Outer:",
          "    @dataclass",
          "    class Inner:",
          "        def run(self):",
          "            return 99",
          "",
          "        def sibling(self):",
          "            return 100",
        ].join("\n") + "\n",
        "utf8",
      );

      await fs.writeFile(
        path.join(symDir, "multi.ts"),
        [
          "class A {",
          "  run() { return 1; }",
          "}",
          "class B {",
          "  run() { return 2; }",
          "}",
          "class C {",
          "  run() { return 3; }",
          "}",
          "class D {",
          "  run() { return 4; }",
          "}",
        ].join("\n") + "\n",
        "utf8",
      );

      await fs.writeFile(
        path.join(symDir, "lib.rs"),
        [
          "pub struct Foo;",
          "impl Foo {",
          "  pub fn bar(&self) -> usize { 1 }",
          "}",
          "impl<T> Boxed<T> {",
          "  pub fn get(&self) -> usize { 2 }",
          "}",
          "impl Display for Foo {",
          "  fn fmt(&self) -> usize { 3 }",
          "}",
          "mod utils {",
          "  pub fn helper() -> usize { 4 }",
          "}",
          "impl Display for Bar where Bar: Debug {",
          "  fn fmt(&self) -> usize { 5 }",
          "}",
          "impl<'a, T> Display for &'a mut Baz<T> where T: Copy {",
          "  fn fmt(&self) -> usize { 6 }",
          "}",
        ].join("\n") + "\n",
        "utf8",
      );

      await fs.mkdir(path.join(symDir, "src", "c#"), { recursive: true });
      await fs.writeFile(
        path.join(symDir, "src", "c#", "app.ts"),
        ["export function ping() {", "  return 1;", "}"].join("\n") + "\n",
        "utf8",
      );
      await fs.writeFile(
        path.join(symDir, "src", "file#2.ts"),
        ["export function beta() {", "  return 2;", "}"].join("\n") + "\n",
        "utf8",
      );

      // 1. Nested Python classes get monotonic depth (0 -> 1 -> 2), preserve decorator detail, and qualify Outer.Inner.run cleanly
      const pyText = await fs.readFile(path.join(symDir, "service.py"), "utf8");
      const pySyms = extractSymbols("service.py", pyText);
      const pyByName = new Map(pySyms.map((s) => [s.name, s]));
      assert.equal(pyByName.get("Outer")?.depth, 0);
      assert.equal(pyByName.get("Inner")?.depth, 1);
      assert.equal(pyByName.get("Inner")?.detail, "(@dataclass)");
      assert.equal(pyByName.get("run")?.depth, 2);
      assert.equal(pyByName.get("sibling")?.depth, 2);

      // 2. Shorthand multi-symbol, Class.method, and Outer.Inner.method qualification
      const multiSym = await runReadSlices({
        cwd: symDir,
        symbols: ["service.py::health,ItemService.get,Outer.Inner.run", "service.py#Inner.sibling"],
      });
      assert.equal(multiSym.isError, false);
      assert.match(multiSym.text, /## Symbols: service\.py/);
      assert.match(multiSym.text, /--- \[function\] health L1-L2/);
      assert.match(multiSym.text, /--- \[method\] ItemService\.get L5-L6/);
      assert.match(multiSym.text, /--- \[method\] Outer\.Inner\.run L11-L12/);
      assert.match(multiSym.text, /--- \[method\] Outer\.Inner\.sibling L14-L15/);

      // 3. Object form with case-insensitive fallback + NOT FOUND diagnostics
      const objRes = await runReadSlices({
        cwd: symDir,
        symbols: [{ path: "service.py", names: ["OUTER.INNER.RUN", "missing_fn"] }],
      });
      assert.equal(objRes.isError, false);
      assert.match(objRes.text, /--- \[method\] Outer\.Inner\.run L11-L12/);
      assert.match(objRes.text, /--- Symbol 'missing_fn' NOT FOUND ---/);
      assert.match(objRes.text, /Available symbols:.*health\(L1\).*Outer\.Inner\.run\(L11\)/);

      // 4. Rust :: container qualification works seamlessly for impl, impl<T>, trait impl, where-clause, &mut ref target, # + :: shorthand, and #-containing paths/basenames
      const rustSym = await runReadSlices({
        cwd: symDir,
        symbols: [
          "lib.rs::Foo::bar,Boxed::get,Foo::fmt,utils::helper,Bar::fmt,Baz::fmt",
          "lib.rs::Foo.bar",
          "lib.rs#Foo::bar,Bar::fmt",
          "src/c#/app.ts::ping",
          "src/file#2.ts::beta",
          "src/file#2.ts#beta",
        ],
      });
      assert.equal(rustSym.isError, false);
      assert.match(rustSym.text, /--- \[fn\] Foo\.bar L3-L3/);
      assert.match(rustSym.text, /--- \[fn\] Boxed\.get L6-L6/);
      assert.match(rustSym.text, /--- \[fn\] Foo\.fmt L9-L9/);
      assert.match(rustSym.text, /--- \[fn\] utils\.helper L12-L12/);
      assert.match(rustSym.text, /--- \[fn\] Bar\.fmt L15-L15/);
      assert.match(rustSym.text, /--- \[fn\] Baz\.fmt L18-L18/);
      assert.match(rustSym.text, /## Symbols: src\/c#\/app\.ts/);
      assert.match(rustSym.text, /--- \[function\] ping L1-L3/);
      assert.match(rustSym.text, /## Symbols: src\/file#2\.ts/);
      assert.match(rustSym.text, /--- \[function\] beta L1-L3/);

      // 5. Ambiguous unqualified hits cap at 3 blocks with omission counter
      const ambRes = await runReadSlices({
        cwd: symDir,
        symbols: ["multi.ts::run"],
      });
      assert.equal(ambRes.isError, false);
      assert.match(ambRes.text, /\.\.\. \(\+1 more matches for 'run'\)/);

      // 6. Bare single-string coercion for `symbols` and object `names`
      const bareSym = await runReadSlices({
        cwd: symDir,
        symbols: "service.py::health" as unknown as string[],
      });
      assert.equal(bareSym.isError, false);
      assert.match(bareSym.text, /--- \[function\] health L1-L2/);

      const bareObjNames = await runReadSlices({
        cwd: symDir,
        symbols: [{ path: "service.py", names: "health" as unknown as string[] }],
      });
      assert.equal(bareObjNames.isError, false);
      assert.match(bareObjNames.text, /--- \[function\] health L1-L2/);

      // 7. Windows drive path splits on first `::`
      const winSym = await runReadSlices({
        cwd: symDir,
        symbols: ["C:\\nonexistent-agy-dir\\sample.py::foo"],
      });
      assert.equal(winSym.isError, false);
      assert.match(winSym.text, /## Symbols:.*sample\.py\nERROR:/);

      // 8. Corrupted literals & malformed inputs preserve circuit breaker and example hint
      for (const lit of ["true", "false", "null"]) {
        const litRes = await runReadSlices({ cwd: symDir, symbols: lit as unknown as string[] });
        assert.equal(litRes.isError, true);
        assert.match(litRes.text, /serialization corruption detected/i);
      }
      const nestedNull = await runReadSlices({
        cwd: symDir,
        symbols: [{ path: "service.py", names: [null as unknown as string] }],
      });
      assert.equal(nestedNull.isError, true);
      assert.match(nestedNull.text, /serialization corruption detected/i);

      const badShorthand = await runReadSlices({
        cwd: symDir,
        symbols: ["service.py"],
      });
      assert.equal(badShorthand.isError, true);
      const exMatch = badShorthand.text.match(/\nExample: (\{.*\})$/);
      assert.ok(exMatch, badShorthand.text);
      assert.deepEqual(JSON.parse(exMatch[1]!), { symbols: ["src/app.ts::main,MyClass.run"] });

      // 9. Budget overflow triggers slice truncation tip and honors byte cap
      await fs.writeFile(
        path.join(symDir, "huge.py"),
        "def big():\n" + Array.from({ length: 80 }, (_, idx) => `    x_${idx} = "${"v".repeat(30)}"`).join("\n") + "\n",
        "utf8",
      );
      const capped = await runReadSlices({
        cwd: symDir,
        symbols: ["huge.py::big"],
        maxChars: 1000,
      });
      assert.equal(capped.isError, false);
      assert.match(capped.text, /use parallel read_file\(StartLine, EndLine\)/);
      assert.ok(Buffer.byteLength(capped.text, "utf8") <= 8800);
    } finally {
      await fs.rm(symDir, { recursive: true, force: true });
    }
  });

  it("decodes GB18030/GBK files read-only in quick_outline, read_slices, and symbols with [encoding: gb18030 (read-only)] headers", async () => {
    const gbkDir = await fs.mkdtemp(path.join(os.tmpdir(), "agy-fast-gbk-slices-"));
    try {
      // Exact GB18030 bytes: "中文" = D6 D0 CE C4, "测试" = B2 E2 CA D4, "计算" = BC C6 CB E3
      const gbkPy = Buffer.concat([
        Buffer.from("# ", "ascii"),
        Buffer.from([0xd6, 0xd0, 0xce, 0xc4, 0xb2, 0xe2, 0xca, 0xd4]), // 中文测试
        Buffer.from("\r\ndef calc_total(items):\r\n    # ", "ascii"),
        Buffer.from([0xbc, 0xc6, 0xcb, 0xe3]), // 计算
        Buffer.from("\r\n    return sum(items)\r\n\r\nclass Order:\r\n    def run(self):\r\n        return \"", "ascii"),
        Buffer.from([0xb2, 0xe2, 0xca, 0xd4]), // 测试
        Buffer.from("\"\r\n", "ascii"),
      ]);
      await fs.writeFile(path.join(gbkDir, "legacy.py"), gbkPy);
      await fs.writeFile(
        path.join(gbkDir, "modern.py"),
        "# UTF-8 测试\ndef greet():\n    return 'ok'\n",
        "utf8",
      );
      await fs.writeFile(
        path.join(gbkDir, "corrupt.bin"),
        Buffer.from([0x80, 0xff, 0x80, 0xff]),
      );

      // 1. quick_outline surfaces [encoding: gb18030 (read-only)] only for GB18030 files
      const outlineRes = await runQuickOutline({
        cwd: gbkDir,
        paths: ["legacy.py", "modern.py"],
      });
      assert.equal(outlineRes.isError, false);
      assert.match(
        outlineRes.text,
        /## Outline: legacy\.py \(\d+ lines\) \[encoding: gb18030 \(read-only\)\]/,
      );
      assert.match(outlineRes.text, /\[function\] calc_total/);
      assert.match(outlineRes.text, /\[class\] Order/);
      assert.match(outlineRes.text, /\[method\] run/);
      assert.match(outlineRes.text, /## Outline: modern\.py \(\d+ lines\)\n/);

      // 2. read_slices (outlines + lineRanges + symbols) decodes exact Chinese text with zero replacement chars
      const sliceRes = await runReadSlices({
        cwd: gbkDir,
        outlines: ["legacy.py"],
        lineRanges: ["legacy.py:1-4", "corrupt.bin:1-1"],
        symbols: ["legacy.py::calc_total"],
      });
      assert.equal(sliceRes.isError, false);
      assert.ok(!sliceRes.text.includes("\uFFFD"), `Unexpected mojibake:\n${sliceRes.text}`);
      assert.match(
        sliceRes.text,
        /## Slice: legacy\.py \(\d+ lines\) \[encoding: gb18030 \(read-only\)\]/,
      );
      assert.match(sliceRes.text, /1: # 中文测试/);
      assert.match(sliceRes.text, /3:     # 计算/);
      assert.match(
        sliceRes.text,
        /## Symbols: legacy\.py \(\d+ lines\) \[encoding: gb18030 \(read-only\)\]/,
      );
      assert.match(sliceRes.text, /--- \[function\] calc_total L2-L4/);
      // Non-UTF-8 / non-GB18030 corrupt bytes without NUL fail cleanly per file
      assert.match(
        sliceRes.text,
        /## Slice: corrupt\.bin\nERROR: File is not valid UTF-8 or gb18030/,
      );
    } finally {
      await fs.rm(gbkDir, { recursive: true, force: true });
    }
  });

  it("extracts signatures-only skeletons across TS, JS, Python, Go, Rust, Java/C++, and falls back cleanly on CSS/Markdown", () => {
    const tsSrc = [
      'import fs from "node:fs";',
      'import os from "node:os";',
      'import path from "node:path";',
      'import url from "node:url";',
      'import crypto from "node:crypto";',
      'import http from "node:http";',
      'import https from "node:https";',
      'import net from "node:net";',
      "",
      "export interface SmallCfg {",
      "  host: string;",
      "  port: number;",
      "}",
      "",
      "export interface BigCfg {",
      ...Array.from({ length: 18 }, (_, i) => `  field${i}: string;`),
      "}",
      "",
      'export const VERSION = "1.0.0";',
      "",
      "export const DEFAULTS = {",
      "  retries: 3,",
      "  timeout: 5000,",
      "};",
      "",
      "export class WorkerPool {",
      "  private readonly maxSize: number = 4;",
      "",
      "  /** Starts the pool. */",
      "  async start(force: boolean): Promise<void> {",
      "    if (force) {",
      "      console.log('starting');",
      "    }",
      "  }",
      "}",
      "",
      "// Computes a hash with multiline signature",
      "// across two comment lines.",
      "export async function computeHash(",
      "  input: { data: string },",
      "  algo: string,",
      "): Promise<{ digest: string }> {",
      "  const secret = 'hidden-body-impl';",
      "  return { digest: input.data + algo + secret };",
      "}",
    ].join("\n");

    const tsSkel = extractSkeleton("src/pool.ts", tsSrc);
    assert.match(tsSkel, /^## Skeleton: src\/pool\.ts \(\d+ lines\)/);
    assert.match(tsSkel, /import http from "node:http";/);
    assert.match(tsSkel, /\/\/ \.\.\. \(\+2 more imports\)/);
    assert.doesNotMatch(tsSkel, /import net from/);
    assert.match(tsSkel, /export interface SmallCfg \{\n  host: string;\n  port: number;\n\}/);
    assert.match(tsSkel, /export interface BigCfg \{/);
    assert.match(tsSkel, /  \/\/ \.\.\. \(L\d+-L\d+\)/);
    assert.doesNotMatch(tsSkel, /field17/);
    assert.match(tsSkel, /export const VERSION = "1\.0\.0";/);
    assert.match(tsSkel, /export const DEFAULTS = \{ \.\.\. \} \/\/ L\d+-L\d+/);
    assert.match(tsSkel, /export class WorkerPool \{/);
    assert.match(tsSkel, /private readonly maxSize: number = 4;/);
    assert.match(tsSkel, /\/\*\* Starts the pool\. \*\//);
    assert.match(tsSkel, /async start\(force: boolean\): Promise<void> \{ \.\.\. \} \/\/ L\d+-L\d+/);
    assert.doesNotMatch(tsSkel, /console\.log\('starting'\)/);
    assert.match(tsSkel, /\/\/ Computes a hash with multiline signature\n\/\/ across two comment lines\./);
    assert.match(
      tsSkel,
      /export async function computeHash\(\n  input: \{ data: string \},\n  algo: string,\n\): Promise<\{ digest: string \}> \{ \.\.\. \} \/\/ L\d+-L\d+/,
    );
    assert.doesNotMatch(tsSkel, /hidden-body-impl/);

    const jsSrc = [
      'const fs = require("node:fs");',
      "",
      "function loadConfig(file) {",
      "  const raw = fs.readFileSync(file, 'utf8');",
      "  return JSON.parse(raw);",
      "}",
    ].join("\n");
    const jsSkel = extractSkeleton("scripts/load.cjs", jsSrc);
    assert.match(jsSkel, /^## Skeleton: scripts\/load\.cjs/);
    assert.match(jsSkel, /const fs = require\("node:fs"\);/);
    assert.match(jsSkel, /function loadConfig\(file\) \{ \.\.\. \} \/\/ L3-L6/);
    assert.doesNotMatch(jsSkel, /readFileSync/);

    const pySrc = [
      '"""Module docstring',
      "import fake_from_docstring",
      '"""',
      "import os",
      "from typing import Optional",
      "",
      "type JobId = str",
      "",
      "@dataclass",
      "class Job:",
      "    name: str",
      "    retries: int = 3",
      "",
      "    # Execute the job.",
      "    def execute(",
      "        self,",
      "        timeout: Optional[int] = None,",
      "    ) -> bool:",
      "        secret_py = True",
      "        return secret_py",
      "",
      "# Helper function",
      "async def run_all(jobs: list[Job]) -> int:",
      "    total = len(jobs)",
      "    return total",
    ].join("\n");
    const pySkel = extractSkeleton("worker.py", pySrc);
    assert.match(pySkel, /^## Skeleton: worker\.py \(\d+ lines\)/);
    assert.match(pySkel, /import os\nfrom typing import Optional/);
    assert.doesNotMatch(pySkel, /fake_from_docstring/);
    assert.match(pySkel, /type JobId = str/);
    assert.match(pySkel, /@dataclass\nclass Job:/);
    assert.match(pySkel, /name: str/);
    assert.match(pySkel, /# Execute the job\./);
    assert.match(
      pySkel,
      /def execute\(\n        self,\n        timeout: Optional\[int\] = None,\n    \) -> bool: \.\.\. # L15-L20/,
    );
    assert.doesNotMatch(pySkel, /secret_py/);
    assert.match(pySkel, /async def run_all\(jobs: list\[Job\]\) -> int: \.\.\. # L23-L25/);
    assert.doesNotMatch(pySkel, /total = len/);

    const goSrc = [
      "package engine",
      "",
      "import (",
      '  "context"',
      '  "fmt"',
      ")",
      "",
      "type Engine struct {",
      "  Name string",
      "}",
      "",
      "// Start boots the engine.",
      "func (e *Engine) Start(ctx context.Context) error {",
      '  fmt.Println("hidden-go-body", e.Name)',
      "  return nil",
      "}",
    ].join("\n");
    const goSkel = extractSkeleton("engine.go", goSrc);
    assert.match(goSkel, /^## Skeleton: engine\.go \(\d+ lines\)/);
    assert.match(goSkel, /import "context"\nimport "fmt"/);
    assert.match(goSkel, /type Engine struct \{\n  Name string\n\}/);
    assert.match(
      goSkel,
      /\/\/ Start boots the engine\.\nfunc \(e \*Engine\) Start\(ctx context\.Context\) error \{ \.\.\. \} \/\/ L13-L16/,
    );
    assert.doesNotMatch(goSkel, /hidden-go-body/);

    const rsSrc = [
      "use std::collections::HashMap;",
      "",
      "pub struct Cache {",
      "  cap: usize,",
      "}",
      "",
      "pub trait Store {",
      "  fn get(&self, key: &str) -> Option<&str>;",
      "}",
      "",
      "impl Cache {",
      "  /// Creates a new cache.",
      "  pub fn new(cap: usize) -> Self {",
      '    let _raw = r#"use fake::inside_raw;"#;',
      "    Self { cap }",
      "  }",
      "}",
    ].join("\n");
    const rsSkel = extractSkeleton("cache.rs", rsSrc);
    assert.match(rsSkel, /^## Skeleton: cache\.rs/);
    assert.match(rsSkel, /use std::collections::HashMap;/);
    assert.doesNotMatch(rsSkel, /fake::inside_raw/);
    assert.match(rsSkel, /pub struct Cache \{\n  cap: usize,\n\}/);
    assert.match(rsSkel, /pub trait Store \{/);
    assert.match(rsSkel, /impl Cache \{/);
    assert.match(
      rsSkel,
      /\/\/\/ Creates a new cache\.\n  pub fn new\(cap: usize\) -> Self \{ \.\.\. \} \/\/ L13-L16/,
    );
    assert.doesNotMatch(rsSkel, /_raw/);

    const javaSrc = [
      "import java.util.List;",
      "",
      "public class BillingService {",
      "  private final int rate = 5;",
      "",
      "  public int total(List<Integer> items) {",
      "    int hiddenSum = 0;",
      "    return hiddenSum;",
      "  }",
      "}",
    ].join("\n");
    const javaSkel = extractSkeleton("BillingService.java", javaSrc);
    assert.match(javaSkel, /^## Skeleton: BillingService\.java/);
    assert.match(javaSkel, /import java\.util\.List;/);
    assert.match(javaSkel, /private final int rate = 5;/);
    assert.match(javaSkel, /public int total\(List<Integer> items\) \{ \.\.\. \} \/\/ L6-L9/);
    assert.doesNotMatch(javaSkel, /hiddenSum/);

    const cppSrc = [
      "#include <vector>",
      "",
      "namespace math {",
      "  int sum(const std::vector<int>& xs) {",
      "    int hiddenTotal = 0;",
      "    return hiddenTotal;",
      "  }",
      "}",
    ].join("\n");
    const cppSkel = extractSkeleton("math.cpp", cppSrc);
    assert.match(cppSkel, /^## Skeleton: math\.cpp/);
    assert.match(cppSkel, /#include <vector>/);
    assert.match(cppSkel, /namespace math \{/);
    assert.match(cppSkel, /int sum\(const std::vector<int>& xs\) \{ \.\.\. \} \/\/ L4-L7/);
    assert.doesNotMatch(cppSkel, /hiddenTotal/);

    // Non-code files (CSS, Markdown) & 0-symbol code files fall back cleanly to standard outline
    const cssFallback = extractSkeleton(
      "styles/app.css",
      [
        "/* === Theme Tokens === */",
        ":root {",
        "  --accent: #3b82f6;",
        "}",
        "@media (max-width: 768px) {",
        "  .nav { display: none; }",
        "}",
      ].join("\n"),
    );
    assert.match(cssFallback, /^## Outline: styles\/app\.css/);
    assert.match(cssFallback, /\[section\] Theme Tokens/);
    assert.match(cssFallback, /\[tokens\] :root/);
    assert.match(cssFallback, /\[@media\] \(max-width: 768px\)/);

    const mdFallback = extractSkeleton("README.md", "# Title\n\n## Usage\nBody text\n");
    assert.match(mdFallback, /^## Outline: README\.md/);
    assert.match(mdFallback, /\[h1\] Title/);

    const emptyCodeFallback = extractSkeleton("empty.ts", "// only comments\nconst x = 1;\n");
    assert.match(emptyCodeFallback, /^## Outline: empty\.ts/);
    assert.match(emptyCodeFallback, /\(no top-level symbols detected\)/);
  });

  it("never emits low-outline-density noise on default outline mode (Audit fix #1)", async () => {
    const sparseDir = await fs.mkdtemp(path.join(os.tmpdir(), "agy-fast-no-low-density-"));
    try {
      const sparseLines =
        [
          "export const BIG_TABLE = [",
          ...Array.from({ length: 260 }, (_, i) => `  { id: ${i}, key: "k_${i}" },`),
          "];",
        ].join("\n") + "\n";
      await fs.writeFile(path.join(sparseDir, "sparse.ts"), sparseLines, "utf8");

      const defaultRes = await runQuickOutline({ cwd: sparseDir, paths: ["sparse.ts"] });
      assert.equal(defaultRes.isError, false);
      assert.match(defaultRes.text, /^## Outline: sparse\.ts \(263 lines\)/);
      assert.doesNotMatch(defaultRes.text, /low outline density/i);

      const skelRes = await runQuickOutline({
        cwd: sparseDir,
        paths: ["sparse.ts"],
        mode: "skeleton",
      });
      assert.equal(skelRes.isError, false);
      assert.match(skelRes.text, /^## Skeleton: sparse\.ts/);
      assert.match(skelRes.text, /export const BIG_TABLE = \[ \.\.\. \] \/\/ L1-L262/);
      assert.doesNotMatch(skelRes.text, /low outline density/i);
    } finally {
      await fs.rm(sparseDir, { recursive: true, force: true });
    }
  });

  it("ignores brackets in strings, comments, and regexes when scanning exported consts in skeleton mode (Audit fix #2)", () => {
    const src = [
      'export const OPEN_BRACKET_STR = "["',
      "export const OPEN_BRACKET_SINGLE = '['",
      "export const OPEN_BRACKET_TMPL = `[`",
      "export const OPEN_BRACKET_COMMENT = 1 // [ unbalanced in line comment",
      "export const OPEN_BRACKET_BLOCK = /* [ unbalanced in block comment */ 2",
      "export const OPEN_BRACKET_REGEX = /\\[/g",
      "export const CHAR_CLASS_REGEX = /[[]/g",
      "",
      "export const TOKEN_ARRAY = [",
      '  "[",',
      "  '[',",
      "  `[`,",
      "  // [ ignored in comment",
      "  /* [ ignored in block comment */",
      "  /\\[/,",
      "  /[[]/,",
      '  "]",',
      '  "ok",',
      "];",
      "",
      "export const TYPED_MAP: Record<string, string[]> = {",
      '  brackets: ["["],',
      "};",
      "",
      "export function survivedAfterConst(x: number): number {",
      "  const hidden = x * 2;",
      "  return hidden;",
      "}",
      "",
      "export class SurvivedClass {",
      "  ping(): string {",
      '    return "pong";',
      "  }",
      "}",
    ].join("\n");

    const skel = extractSkeleton("src/tokens.ts", src);
    assert.match(skel, /export const OPEN_BRACKET_STR = "\["/);
    assert.match(skel, /export const TOKEN_ARRAY = \[ \.\.\. \] \/\/ L9-L19/);
    assert.match(skel, /export const TYPED_MAP: Record<string, string\[\]> = \{ \.\.\. \} \/\/ L21-L23/);
    assert.match(skel, /export function survivedAfterConst\(x: number\): number \{ \.\.\. \} \/\/ L25-L28/);
    assert.match(skel, /export class SurvivedClass \{/);
    assert.match(skel, /ping\(\): string \{ \.\.\. \} \/\/ L31-L33/);
    assert.doesNotMatch(skel, /const hidden = x \* 2/);
  });

  it("avoids ReDoS in class field scanning, preserves generic RHS const calls, and ignores trailing inline block comments as docs", () => {
    // (a) Pathological long field-like line with repeated modifiers/spaces must stay linear (< 50 ms)
    const adversarial = [
      "export class Adversarial {",
      `  ${"public ".repeat(1000)}a${" ".repeat(1000)}=`,
      `  ${"public ".repeat(35)}b${" ".repeat(35)}=`,
      "  private readonly ok: number = 1;",
      "  run(): void {",
      "    return;",
      "  }",
      "}",
    ].join("\n");
    const t0 = performance.now();
    const advSkel = extractSkeleton("src/adversarial.ts", adversarial);
    const elapsedMs = performance.now() - t0;
    assert.ok(elapsedMs < 50, `Expected linear skeleton scan (< 50ms), took ${elapsedMs.toFixed(2)}ms`);
    assert.match(advSkel, /export class Adversarial \{/);
    assert.match(advSkel, /private readonly ok: number = 1;/);
    assert.match(advSkel, /run\(\): void \{ \.\.\. \}/);

    // (b) Generic call on RHS of exported const must NOT collapse inside `<{ a: number }>`
    const genericConstSrc = [
      "export const FOO = makeConfig<{ a: number }>({",
      "  a: 1,",
      "});",
      "",
      "export const CASTED = <Record<string, number>>{",
      "  b: 2,",
      "};",
    ].join("\n");
    const genericSkel = extractSkeleton("src/generic-const.ts", genericConstSrc);
    assert.match(genericSkel, /export const FOO = makeConfig<\{ a: number \}>\(\{ \.\.\. \/\/ L1-L3/);
    assert.doesNotMatch(genericSkel, /makeConfig<\s*\{ \.\.\. \}/);
    assert.match(genericSkel, /export const CASTED = <Record<string, number>> \{ \.\.\. \} \/\/ L5-L7/);

    // (c) Code lines with trailing `/* ... */` comments must NOT be attached as preceding docs
    const trailingCommentSrc = [
      "const unrelated = 1; /* trailing comment */",
      "export function targetOne(): number {",
      "  return 1;",
      "}",
      "",
      "const alsoUnrelated = 2; /* trailing multiline",
      " * still trailing */",
      "export function targetTwo(): number {",
      "  return 2;",
      "}",
      "",
      "/* leading */ const middleCode = 3; /* trailing */",
      "export function targetThree(): number {",
      "  return 3;",
      "}",
      "",
      "/** Genuine JSDoc comment. */",
      "export function targetFour(): number {",
      "  return 4;",
      "}",
    ].join("\n");
    const docSkel = extractSkeleton("src/docs.ts", trailingCommentSrc);
    assert.doesNotMatch(docSkel, /const unrelated/);
    assert.doesNotMatch(docSkel, /const alsoUnrelated/);
    assert.doesNotMatch(docSkel, /const middleCode/);
    assert.match(docSkel, /export function targetOne\(\): number \{ \.\.\. \} \/\/ L2-L4/);
    assert.match(docSkel, /export function targetTwo\(\): number \{ \.\.\. \} \/\/ L8-L10/);
    assert.match(docSkel, /export function targetThree\(\): number \{ \.\.\. \} \/\/ L13-L15/);
    assert.match(
      docSkel,
      /\/\*\* Genuine JSDoc comment\. \*\/\nexport function targetFour\(\): number \{ \.\.\. \} \/\/ L18-L20/,
    );
  });

  it("degrades a single huge class or interface gracefully under tight maxChars instead of emitting 0 signatures (Audit fix #3)", async () => {
    const hugeDir = await fs.mkdtemp(path.join(os.tmpdir(), "agy-fast-huge-skel-"));
    try {
      const methods = Array.from(
        { length: 40 },
        (_, i) =>
          `  async executeAction_${String(i).padStart(2, "0")}(payload: Record<string, unknown>, retry: number): Promise<boolean> {\n    const internal = ${i};\n    return retry > internal;\n  }`,
      ).join("\n\n");
      const hugeClassSrc = [
        'import fs from "node:fs";',
        "",
        "/** Orchestrates many domain operations. */",
        "export class MegaOrchestrator {",
        "  private readonly version: number = 1;",
        "",
        methods,
        "}",
        "",
        "export function trailingHelper(): void {",
        "  console.log('tail');",
        "}",
      ].join("\n");
      await fs.writeFile(path.join(hugeDir, "mega-class.ts"), hugeClassSrc + "\n", "utf8");

      const singleClassOnlySrc = [
        "export class SoloGiant {",
        "  readonly tag: string = 'solo';",
        "",
        methods,
        "}",
      ].join("\n");
      await fs.writeFile(path.join(hugeDir, "solo-class.ts"), singleClassOnlySrc + "\n", "utf8");

      const hugeIfaceSrc = [
        "export interface GiantOptions {",
        ...Array.from(
          { length: 45 },
          (_, i) => `  optionField_${String(i).padStart(2, "0")}: Record<string, string | number | boolean>;`,
        ),
        "}",
      ].join("\n");
      await fs.writeFile(path.join(hugeDir, "giant-iface.ts"), hugeIfaceSrc + "\n", "utf8");

      // 1. Single huge class under tight maxChars=1000 MUST emit class header + partial member signatures (NOT 0 signatures!)
      const soloRes = await runQuickOutline({
        cwd: hugeDir,
        paths: ["solo-class.ts"],
        mode: "skeleton",
        maxChars: 1_000,
      });
      assert.equal(soloRes.isError, false);
      assert.ok(soloRes.text.length <= 1_000, `Exceeded 1000 chars: ${soloRes.text.length}`);
      assert.ok(Buffer.byteLength(soloRes.text, "utf8") <= 8_800);
      assert.match(soloRes.text, /export class SoloGiant \{/);
      assert.match(soloRes.text, /readonly tag: string = 'solo';/);
      assert.match(soloRes.text, /async executeAction_00\(/);
      assert.match(soloRes.text, /\.\.\. \(\+\d+ more members omitted\)/);
      assert.doesNotMatch(soloRes.text, /\(\+1 items omitted\)/);
      assert.doesNotMatch(soloRes.text, /\[truncated: showed \d+ of/);
      assert.doesNotMatch(soloRes.text, /batch <=5-8 files/);

      // 2. Imports + huge class + trailing function under maxChars=1000 emits imports, class header + partial methods, and outer omission footer
      const megaRes = await runQuickOutline({
        cwd: hugeDir,
        paths: ["mega-class.ts"],
        mode: "skeleton",
        maxChars: 1_000,
      });
      assert.equal(megaRes.isError, false);
      assert.ok(megaRes.text.length <= 1_000, `Exceeded 1000 chars: ${megaRes.text.length}`);
      assert.match(megaRes.text, /import fs from "node:fs";/);
      assert.match(megaRes.text, /export class MegaOrchestrator \{/);
      assert.match(megaRes.text, /async executeAction_00\(/);
      assert.match(megaRes.text, /\.\.\. \(\+\d+ more members omitted\)/);
      assert.match(megaRes.text, /\.\.\. \(\+1 more (?:skeleton )?items omitted/);

      // 3. Large interface under tight multi-file budget degrades to header + partial fields + accurate omitted count
      const ifaceRes = await runQuickOutline({
        cwd: hugeDir,
        paths: ["giant-iface.ts", "solo-class.ts"],
        mode: "skeleton",
        maxChars: 1_000,
      });
      assert.equal(ifaceRes.isError, false);
      assert.ok(ifaceRes.text.length <= 1_000, `Exceeded 1000 chars: ${ifaceRes.text.length}`);
      assert.match(ifaceRes.text, /export interface GiantOptions \{/);
      assert.match(ifaceRes.text, /optionField_00:/);
      assert.match(ifaceRes.text, /\.\.\. \(\+\d+ more members omitted\)/);
      assert.match(ifaceRes.text, /export class SoloGiant \{/);
      assert.match(ifaceRes.text, /\[truncated: 2\/2 files omitted symbols; budget reached/);
    } finally {
      await fs.rm(hugeDir, { recursive: true, force: true });
    }
  });

  it("emits compact Issue #135 truncation summary footer across outline/skeleton/CJK batches within <= 8800 UTF-8 bytes", async () => {
    const truncDir = await fs.mkdtemp(path.join(os.tmpdir(), "agy-fast-trunc-135-"));
    try {
      // Invalid mode validation
      const badMode = await runQuickOutline({
        cwd: truncDir,
        paths: ["small_0.ts"],
        mode: "invalid" as unknown as "outline",
      });
      assert.equal(badMode.isError, true);
      assert.match(badMode.text, /'mode' must be "outline" or "skeleton"/);

      // 1. Partial truncation: 6 small files + 4 large files -> exactly 4/10 files omitted symbols!
      const mixedPaths: string[] = [];
      for (let i = 0; i < 6; i++) {
        const rel = `small_${i}.ts`;
        mixedPaths.push(rel);
        await fs.writeFile(
          path.join(truncDir, rel),
          `export function tiny_${i}() { return ${i}; }\n`,
          "utf8",
        );
      }
      for (let i = 0; i < 4; i++) {
        const rel = `large_${i}.ts`;
        mixedPaths.push(rel);
        const body = Array.from(
          { length: 80 },
          (_, k) => `export function largeHandler_${i}_${k}_withDescriptiveIdentifier() { return ${k}; }`,
        ).join("\n");
        await fs.writeFile(path.join(truncDir, rel), body + "\n", "utf8");
      }

      const mixedRes = await runQuickOutline({ cwd: truncDir, paths: mixedPaths });
      assert.equal(mixedRes.isError, false);
      assert.ok(mixedRes.text.length <= 8_500);
      assert.ok(Buffer.byteLength(mixedRes.text, "utf8") <= 8_800);
      assert.match(
        mixedRes.text,
        /\[truncated: 4\/10 files omitted symbols; budget reached — batch <=5-8 files or use mode="skeleton"\]$/,
      );

      // Untruncated small batch must NOT emit [truncated: ...]
      const fitRes = await runQuickOutline({ cwd: truncDir, paths: mixedPaths.slice(0, 5) });
      assert.equal(fitRes.isError, false);
      assert.doesNotMatch(fitRes.text, /\[truncated:/);

      // 2. Heavy CJK + emoji filenames & symbol names stay strictly <= 8800 UTF-8 bytes with footer intact
      const cjkPaths: string[] = [];
      for (let i = 0; i < 15; i++) {
        const rel = `模块_${i}_🚀.ts`;
        cjkPaths.push(rel);
        const body = Array.from(
          { length: 30 },
          (_, k) =>
            `// 中文注释说明处理器函数功能_${i}_${k}_🎉\nexport function handler_${i}_${k}_中文标识(arg: string): string {\n  return arg + "🚀";\n}`,
        ).join("\n");
        await fs.writeFile(path.join(truncDir, rel), body + "\n", "utf8");
      }

      const cjkOutline = await runQuickOutline({
        cwd: truncDir,
        paths: cjkPaths,
        maxChars: 8_800,
      });
      assert.equal(cjkOutline.isError, false);
      assert.ok(cjkOutline.text.length <= 8_800, `Exceeded chars: ${cjkOutline.text.length}`);
      assert.ok(
        Buffer.byteLength(cjkOutline.text, "utf8") <= 8_800,
        `Exceeded 8800 UTF-8 bytes: ${Buffer.byteLength(cjkOutline.text, "utf8")}`,
      );
      assert.match(
        cjkOutline.text,
        /\[truncated: \d+\/15 files omitted symbols; budget reached — batch <=5-8 files or use mode="skeleton"\]$/,
      );

      const cjkSkel = await runQuickOutline({
        cwd: truncDir,
        paths: cjkPaths,
        mode: "skeleton",
        maxChars: 8_800,
      });
      assert.equal(cjkSkel.isError, false);
      assert.ok(cjkSkel.text.length <= 8_800, `Exceeded chars: ${cjkSkel.text.length}`);
      assert.ok(
        Buffer.byteLength(cjkSkel.text, "utf8") <= 8_800,
        `Exceeded 8800 UTF-8 bytes: ${Buffer.byteLength(cjkSkel.text, "utf8")}`,
      );
      assert.match(
        cjkSkel.text,
        /\[truncated: \d+\/15 files omitted symbols; budget reached — batch <=5-8 files or use read_file\/batch_search\]$/,
      );

      // 3. read_slices with mixed outlines + slices reports outline truncation only when outlines actually truncated
      await fs.writeFile(
        path.join(truncDir, "big_slice.ts"),
        Array.from({ length: 220 }, (_, i) => `export const line_${i} = "${"x".repeat(45)}";`).join("\n"),
        "utf8",
      );
      const fitOutlineOverSlice = await runReadSlices({
        cwd: truncDir,
        outlines: ["small_0.ts"],
        slices: [{ path: "big_slice.ts", ranges: [[1, 220]] }],
      });
      assert.equal(fitOutlineOverSlice.isError, false);
      assert.ok(Buffer.byteLength(fitOutlineOverSlice.text, "utf8") <= 8_800);
      assert.doesNotMatch(fitOutlineOverSlice.text, /\[truncated: \d+\/1 files omitted symbols/);
      assert.match(fitOutlineOverSlice.text, /use parallel read_file\(StartLine, EndLine\)/);

      const bothOver = await runReadSlices({
        cwd: truncDir,
        outlines: ["large_0.ts", "large_1.ts"],
        slices: [{ path: "big_slice.ts", ranges: [[1, 220]] }],
        maxChars: 2_000,
      });
      assert.equal(bothOver.isError, false);
      assert.ok(bothOver.text.length <= 2_000);
      assert.ok(Buffer.byteLength(bothOver.text, "utf8") <= 8_800);
      assert.match(bothOver.text, /\[truncated: 2\/2 files omitted symbols; budget reached\]/);
      assert.match(bothOver.text, /use parallel read_file\(StartLine, EndLine\)/);
    } finally {
      await fs.rm(truncDir, { recursive: true, force: true });
    }
  });
});

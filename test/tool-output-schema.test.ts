/**
 * Regression (2.1.1): OpenCode rejects a tool result that carries `output` when the tool declares no output schema:
 * "Tool result declared output without an output schema" (opencode core/src/tool/runtime.ts:51-52, `settle`). endpoints.ts
 * registered apex_tunnel, apex_webhook, apex_plan_panel, apex_daemon and apex_callback_* through a wrapper that returned
 * `{ output }` with no schema, so every call failed on a live server.
 *
 * 1. Dynamic: endpoints.ts `register` runs with a fake `ctx.tool.transform`; every tool it registers must declare an
 *    `output` schema (it always answers `{ output }`), checked the way `settle` does.
 * 2. Static: every `editor.add({ ... })` block in the repo whose `execute` returns `{ output }` must declare an `output:`
 *    schema key, so a new tool cannot repeat the mistake.
 * Run: bun test/tool-output-schema.test.ts
 */
import { mkdtempSync, readdirSync, readFileSync, rmSync, statSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { Effect } from "effect"

const APEX = new URL("..", import.meta.url).pathname.replace(/\/$/, "")
// No daemon registry: register() must not start the daemon.
const home = mkdtempSync(join(tmpdir(), "apex-tool-schema-"))
process.env.APEX_DAEMON_HOME = home
const endpoints = await import(`${APEX}/endpoints.ts`)

let passed = 0
let failed = 0
const check = (name: string, ok: boolean, detail?: unknown) => {
  if (ok) {
    passed++
    console.log(`  ✓ ${name}`)
  } else {
    failed++
    console.error(`  ✗ ${name}`, detail ?? "")
  }
}

/** OpenCode's rule (core/src/tool/runtime.ts:49-53): a result with `output` needs a declared output schema. */
function settleProblem(tool: { output?: unknown }, result: Record<string, unknown>): string | null {
  if (tool.output === undefined && "output" in result) return "Tool result declared output without an output schema"
  if (tool.output !== undefined && !("output" in result)) return "Tool did not return its declared output"
  return null
}

console.log("\n[endpoints.ts: every registered tool declares its output]")
{
  const tools: any[] = []
  const ctx: any = {
    location: { directory: home },
    tool: { transform: (fn: (editor: { add: (tool: unknown) => void }) => void) => Effect.sync(() => fn({ add: (tool) => tools.push(tool) })) },
  }
  await Effect.runPromise(Effect.scoped(endpoints.register(ctx, { version: "test", endpoint: null, automations: false })))
  const names = tools.map((tool) => tool.name)
  check("the module registers its tools", tools.length >= 8, names)
  for (const expected of ["apex_tunnel", "apex_webhook", "apex_plan_panel", "apex_daemon", "apex_callback_create", "apex_callback_list", "apex_callback_delete", "apex_callback_read"]) {
    check(`${expected} is registered`, names.includes(expected), names)
  }
  for (const tool of tools) {
    check(`${tool.name}: declares an output schema`, tool.output !== undefined && typeof tool.output === "object", tool.output)
    // The wrapper answers { output: <object> } for success and for failure alike.
    check(`${tool.name}: a { output } result passes OpenCode's check`, settleProblem(tool, { output: { ok: true } }) === null)
  }
  check("the check itself rejects a tool with no schema (the 2.1.0 bug)", settleProblem({}, { output: { ok: true } }) === "Tool result declared output without an output schema")
  check("the schema is the module's open object", JSON.stringify(endpoints.TOOL_OUTPUT_SCHEMA) === '{"type":"object","additionalProperties":true}')
}

console.log("\n[every editor.add tool block that returns { output } declares an output schema]")
{
  const files: string[] = []
  const walk = (dir: string) => {
    for (const name of readdirSync(dir)) {
      if (["node_modules", "test", "dist", ".git", "docs", "client"].includes(name)) continue
      const path = join(dir, name)
      if (statSync(path).isDirectory()) walk(path)
      else if (/\.ts$/.test(name)) files.push(path)
    }
  }
  walk(APEX)
  let blocks = 0
  const missing: string[] = []
  for (const file of files) {
    const text = readFileSync(file, "utf8")
    const start = /editor\.add\(\{/g
    let match: RegExpExecArray | null
    while ((match = start.exec(text))) {
      let i = match.index + match[0].length
      let depth = 1
      while (i < text.length && depth > 0) {
        const c = text[i++]
        if (c === "{") depth++
        else if (c === "}") depth--
      }
      const block = text.slice(match.index, i)
      const execute = block.slice(Math.max(block.indexOf("execute"), 0))
      if (!/\{\s*output\b/.test(execute) && !/Effect\.map\(\(output\) => \(\{ output \}\)\)/.test(execute)) continue
      blocks++
      // A schema is a property of the definition, at the start of a line: `output: {` or `output: SOME_SCHEMA,`.
      if (!/^\s+output:\s*[{A-Za-z_]/m.test(block)) missing.push(`${file.slice(APEX.length + 1)}:${text.slice(0, match.index).split("\n").length}`)
    }
  }
  check("tool blocks returning { output } were found (the scan sees tools)", blocks >= 20, blocks)
  check("none of them lacks an output schema", missing.length === 0, missing)
  // The endpoints.ts wrapper builds its definition with the shared schema.
  const wrapper = readFileSync(join(APEX, "endpoints.ts"), "utf8")
  check("endpoints.ts wrapper declares output: TOOL_OUTPUT_SCHEMA", /output:\s*TOOL_OUTPUT_SCHEMA/.test(wrapper))
}

rmSync(home, { recursive: true, force: true })
console.log(`\n${passed} ok, ${failed} fallos`)
process.exit(failed > 0 ? 1 : 0)

/**
 * The guard's report tool (apex_guard_report) costs schema tokens on every agent, so it is offered only when
 * the person wrote guard rules or the guard enforces (guard.ts reportToolVisible). With the bare default
 * (report mode, no rules) no tool schema goes to the model; the report is still recorded.
 * Run: bun test/guard-report-tool.test.ts
 */

const APEX = new URL("..", import.meta.url).pathname.replace(/\/$/, "")
const { Effect } = await import("effect")
const { register, reportToolVisible, createDefaultGuardConfig } = await import(`${APEX}/guard.ts`)

let passed = 0
let failed = 0
const check = (name: string, ok: boolean) => {
  if (ok) {
    passed++
    console.log(`  ✓ ${name}`)
  } else {
    failed++
    console.log(`  ✗ ${name}`)
  }
}

/** Mock of the plugin context: records the tools the guard adds. */
const added: string[] = []
const ctx = {
  location: { directory: "/proy" },
  permission: { hook: () => Effect.succeed(undefined) },
  tool: {
    transform: (fn: (editor: { add: (tool: { name: string }) => void }) => void) =>
      Effect.sync(() => fn({ add: (tool) => void added.push(tool.name) })),
  },
  command: { transform: () => Effect.succeed(undefined) },
} as never

/** Registers the guard and tells whether the report tool was offered. */
async function offersReportTool(config: Record<string, unknown>, userAgents?: Record<string, unknown>): Promise<boolean> {
  added.length = 0
  await Effect.runPromise(Effect.scoped(register(ctx, config, { userAgents })))
  return added.includes("apex_guard_report")
}

const bare = { ...createDefaultGuardConfig(), enabled: true }

console.log("## reportToolVisible")
{
  check("report mode, no rules: hidden", reportToolVisible({ mode: "report" }, {}) === false)
  check("report mode, rules written by the person: shown", reportToolVisible({ mode: "report" }, { build: [{ action: "shell", effect: "deny" }] }) === true)
  check("enforce, no rules: shown", reportToolVisible({ mode: "enforce" }, {}) === true)
}

console.log("## registration")
{
  check("bare default (report, no person rules): the tool is not registered", (await offersReportTool(bare, {})) === false)
  check(
    "person's rules: the tool is registered",
    (await offersReportTool(bare, { build: [{ action: "shell", effect: "deny", resource: "rm *" }] })) === true,
  )
  check("enforce with no person rules: the tool is registered", (await offersReportTool({ ...bare, mode: "enforce" }, {})) === true)
  check("no userAgents given (direct caller): falls back to the config's agents, shown", (await offersReportTool(bare)) === true)
}

console.log(`\n${passed} ok, ${failed} failed`)
if (failed) process.exit(1)

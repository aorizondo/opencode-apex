/**
 * /apex-guard: the guard report for the person (Spanish, sayHidden: a person-only message, no model call),
 * registered with the guard whatever its rules. The model tool apex_guard_report keeps its English text and is
 * offered only with the person's rules or enforce (guard-report-tool.test.ts).
 * Run: bun test/guard-command.test.ts
 */

const APEX = new URL("..", import.meta.url).pathname.replace(/\/$/, "")
const { mkdtempSync, rmSync } = await import("node:fs")
const { tmpdir } = await import("node:os")
const { join } = await import("node:path")
// Person-only messages are recorded under the state directory: a temporary one for the test.
const STATE = mkdtempSync(join(tmpdir(), "apex-guard-cmd-"))
process.env.XDG_STATE_HOME = STATE
const { Effect } = await import("effect")
import type * as EffectTypes from "effect"
const guard = await import(`${APEX}/guard.ts`)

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

interface Recorded {
  tools: Record<string, { name: string; execute: (input: unknown) => unknown }>
  commands: Record<string, { name: string; execute: (input: unknown) => unknown }>
  prompts: Array<Record<string, unknown>>
  hooks: Array<(event: unknown) => unknown>
}

/** Mock of the plugin context: records the tools, commands, prompts and permission hooks the guard uses. */
function mockCtx(): { ctx: never; rec: Recorded } {
  const rec: Recorded = { tools: {}, commands: {}, prompts: [], hooks: [] }
  const ctx = {
    location: { directory: "/proy" },
    permission: { hook: (_name: string, fn: (event: unknown) => unknown) => Effect.sync(() => void rec.hooks.push(fn)) },
    tool: {
      transform: (fn: (editor: { add: (tool: { name: string; execute: (input: unknown) => unknown }) => void }) => void) =>
        Effect.sync(() => fn({ add: (tool) => void (rec.tools[tool.name] = tool) })),
    },
    command: {
      transform: (fn: (editor: { add: (command: { name: string; execute: (input: unknown) => unknown }) => void }) => void) =>
        Effect.sync(() => fn({ add: (command) => void (rec.commands[command.name] = command) })),
    },
    session: {
      prompt: (input: Record<string, unknown>) => Effect.sync(() => void rec.prompts.push(input)),
    },
  }
  return { ctx: ctx as never, rec }
}

/** Runs a command as the host does: its execute returns an Effect. */
const runCommand = (rec: Recorded, input: unknown) => Effect.runPromise(rec.commands["apex-guard"]!.execute(input) as EffectTypes.Effect.Effect<unknown>)

/** Registers the guard, then feeds it decisions through its permission hook. */
async function guardWithDecisions(config: Record<string, unknown>, userAgents: Record<string, unknown> = {}) {
  const { ctx, rec } = mockCtx()
  await Effect.runPromise(Effect.scoped(guard.register(ctx, config, { userAgents })))
  const decide = (event: Record<string, unknown>) => Effect.runSync(rec.hooks[0]!(event) as EffectTypes.Effect.Effect<unknown>)
  decide({ sessionID: "ses_a", agent: "build", action: "write", resources: ["/proy/a.ts"], effect: "ask" })
  decide({ sessionID: "ses_a", agent: "build", action: "shell", resources: ["rm -rf x"], effect: "deny" })
  decide({ sessionID: "ses_a", agent: "explore", action: "read", resources: ["/proy/b.ts"], effect: "allow" })
  return rec
}

const bare = { ...guard.createDefaultGuardConfig(), enabled: true }

console.log("## the command exists with the bare default, and the model tool does not")
{
  const rec = await guardWithDecisions(bare, {})
  check("apex-guard is registered (the person can read the report)", "apex-guard" in rec.commands)
  check("apex_guard_report is not offered to the model", !("apex_guard_report" in rec.tools))
}

console.log("## the command answers the person in Spanish, through sayHidden, with no model call")
{
  const rec = await guardWithDecisions({ ...bare, mode: "report" }, {})
  const before = rec.prompts.length
  await runCommand(rec, { sessionID: "ses_a", prompt: { text: "/apex-guard" } })
  check("one person-only message", rec.prompts.length === before + 1)
  const msg = rec.prompts[rec.prompts.length - 1]!
  const text = String(msg.text)
  check("message is for the person: resume false, apexHidden flag", msg.resume === false && (msg.metadata as Record<string, unknown>)?.apexHidden === true)
  check("starts with [apex · guard] (the person-only prefix)", text.startsWith("[apex · guard]"))
  check("English labels: mode, decisions recorded, summary", text.includes("mode=report") && text.includes("decisions recorded") && text.includes("summary"))
  check("lists the recorded decisions", text.includes("build write") && text.includes("build shell") && text.includes("explore read"))
  check("report mode note in English", text.includes("the permission was not touched"))
  check("no tool call, no model: only the prompt went out", Object.keys(rec.tools).length === 0 && rec.prompts.every((p) => p.resume === false))
}

console.log("## filters: effect, agent, limit")
{
  const rec = await guardWithDecisions(bare, {})
  const run = async (text: string) => {
    await runCommand(rec, { sessionID: "ses_a", prompt: { text } })
    return String(rec.prompts[rec.prompts.length - 1]!.text)
  }
  const denied = await run("/apex-guard deny")
  check("deny: keeps the denied shell row", denied.includes("build shell"))
  check("deny: drops the allowed read row", !denied.includes("explore read"))
  const agent = await run("/apex-guard explore")
  check("agent: keeps that agent", agent.includes("explore read"))
  check("agent: drops the others", !agent.includes("build write"))
  const limited = await run("/apex-guard 1")
  check("limit: says how many it shows", limited.includes("last 1"))
}

console.log("## the model tool keeps its English text when it is offered")
{
  const rec = await guardWithDecisions({ ...bare, mode: "report" }, { build: [{ action: "shell", effect: "deny", resource: "rm *" }] })
  check("apex_guard_report offered with the person's rules", "apex_guard_report" in rec.tools)
  const out = Effect.runSync(rec.tools["apex_guard_report"]!.execute({}) as EffectTypes.Effect.Effect<{ output: { report: string } }>)
  check("tool text in English for the model", out.output.report.includes("apex.guard · mode=report") && out.output.report.includes("decisions recorded"))
}

console.log("## renderer, pure: tool and command wording, empty report")
{
  const core = await import(`${APEX}/core/guard.ts`)
  const empty = new core.GuardReport(500)
  const person = guard.renderGuardReport(bare, empty, {}, guard.REPORT_LABELS_PERSON)
  check("the command's report is in English with the apex tag", person.includes("[apex · guard] mode=") && person.includes("no decisions recorded yet"))
  const en = guard.renderGuardReport(bare, empty, {}, guard.REPORT_LABELS_EN)
  check("empty report in English", en.includes("no decisions recorded yet"))
  check("parse: numbers are the limit, effects, else the agent", JSON.stringify(guard.parseReportWords(["5", "deny", "build"])) === JSON.stringify({ limit: 5, effect: "deny", agent: "build" }))
}

rmSync(STATE, { recursive: true, force: true })
console.log(`\n${passed} ok, ${failed} failed`)
if (failed) process.exit(1)

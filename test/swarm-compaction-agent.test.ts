/**
 * swarm.compactionAgent: OpenCode's `compaction` agent runs on the `fast` tier unless the person set a model; off by default.
 * Run: bun test/swarm-compaction-agent.test.ts
 */

import { Effect, Fiber, Stream } from "effect"
import { mkdtempSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import type { Scope } from "effect"

const APEX = new URL("..", import.meta.url).pathname.replace(/\/$/, "")
const { register } = await import(`${APEX}/swarm.ts`)
const TMP = mkdtempSync(join(tmpdir(), "apex-swarm-compaction-"))

let passed = 0
let failed = 0
const check = (name: string, ok: boolean, detail?: unknown) => {
  if (ok) {
    passed++
    console.log(`  ✓ ${name}`)
  } else {
    failed++
    console.log(`  ✗ ${name}${detail === undefined ? "" : ` — ${JSON.stringify(detail)}`}`)
  }
}
const same = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b)

const catalogData = [
  { providerID: "p", id: "cheap", variants: [{ id: "low" }], capabilities: { tools: true, input: ["text"] }, cost: { input: 0, output: 0 } },
  { providerID: "p", id: "big", variants: [{ id: "high" }], capabilities: { tools: true, input: ["text"] }, cost: { input: 1, output: 1 } },
]

/** A swarm over a fake host; `agents` is the host's agent table (the compaction agent is built in, so it is there or not). */
const run = async (config: Record<string, unknown>, agents: Map<string, any>, wait = 100) => {
  let transform: any
  const editor = {
    list: () => [...agents.values()],
    get: (id: string) => agents.get(id),
    default: () => {},
    update: (id: string, fn: (agent: any) => void) => {
      const agent = agents.get(id) ?? { id, permissions: [] }
      fn(agent)
      agents.set(id, agent)
    },
    remove: (id: string) => void agents.delete(id),
  }
  const ctx: any = {
    agent: { transform: (fn: any) => Effect.sync(() => { transform = fn; fn(editor) }), reload: () => Effect.sync(() => transform(editor)) },
    permission: { hook: () => Effect.void },
    model: { list: () => Effect.succeed({ data: catalogData }) },
    skill: { transform: () => Effect.void },
    tool: { transform: () => Effect.void },
    command: { transform: () => Effect.void },
    event: { subscribe: () => Stream.empty },
    session: { hook: () => Effect.void },
  }
  // A live fiber, as the real plugin: the catalog loads from a forked task a couple of seconds after start.
  const fiber = Effect.runFork(
    Effect.scoped(
      Effect.andThen(
        register(ctx, { config: { ...config, stateFile: join(TMP, `${Math.random()}.json`) }, modules: { events: false, endpoints: false, guard: false, advisor: false } }) as Effect.Effect<void, never, Scope.Scope>,
        Effect.never,
      ),
    ),
  )
  await Bun.sleep(wait)
  await Effect.runPromise(Fiber.interrupt(fiber))
}
const table = (extra: Record<string, any> = {}) =>
  new Map<string, any>([["build", { id: "build", permissions: [] }], ["compaction", { id: "compaction", hidden: true, permissions: [] }], ...Object.entries(extra)])

console.log("swarm.compactionAgent")
{
  const agents = table()
  await run({ compactionAgent: true, tiers: { fast: "p/cheap#low" } }, agents)
  check("on: the compaction agent gets the fast tier's model", same(agents.get("compaction").model, { providerID: "p", id: "cheap", variant: "low" }), agents.get("compaction"))
  check("the swarm's own roles are unaffected", agents.get("explore")?.model?.id === "cheap")
}
{
  const agents = table()
  agents.get("compaction").model = { providerID: "p", id: "big", variant: "high" }
  await run({ compactionAgent: true, tiers: { fast: "p/cheap#low" } }, agents)
  check("a model the person set is kept", same(agents.get("compaction").model, { providerID: "p", id: "big", variant: "high" }), agents.get("compaction").model)
}
{
  const agents = table()
  await run({ tiers: { fast: "p/cheap#low" } }, agents)
  check("off by default: untouched", agents.get("compaction").model === undefined)
}
{
  const agents = new Map<string, any>([["build", { id: "build", permissions: [] }]])
  await run({ compactionAgent: true, tiers: { fast: "p/cheap#low" } }, agents)
  check("an agent the host does not have is not created", !agents.has("compaction"))
}

{
  const agents = table()
  await run({ compactionAgent: true, tiers: { fast: ["p/missing#low", "p/cheap#low"] } }, agents, 2800)
  check("once the catalog loads, a candidate that is not in it is replaced by the next one", same(agents.get("compaction").model, { providerID: "p", id: "cheap", variant: "low" }), agents.get("compaction").model)
}

console.log(`\n${passed} passed, ${failed} failed`)
process.exit(failed > 0 ? 1 : 0)

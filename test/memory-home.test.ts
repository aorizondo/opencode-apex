/**
 * Where memory lives (2.4.42): the one function that resolves `memory.store`, the serial value of a new install (2.5.0 flips one
 * constant), a 2.4.41 config unchanged, and OpenCode's home_memory flag on at the same time (one writer, one injection).
 */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { tmpdir } from "node:os"
import { Effect, Fiber } from "effect"
import type { Scope } from "effect"

const root = mkdtempSync(join(tmpdir(), "apex-home-"))
process.env.XDG_STATE_HOME = join(root, "state")
process.env.XDG_DATA_HOME = join(root, "data")
process.env.XDG_CONFIG_HOME = join(root, "config")
delete process.env.OPENCODE_FLAGS
const APEX = new URL("..", import.meta.url).pathname.replace(/\/$/, "")
const H = await import(`${APEX}/core/memory-home.ts`)
const S = await import(`${APEX}/core/memory-store.ts`)
const F = await import(`${APEX}/test/helpers/memory-fixture.ts`)
const HF = await import(`${APEX}/core/host-flags.ts`)
const CFG = await import(`${APEX}/core/config.ts`)
const MEMORY = await import(`${APEX}/memory.ts`)
const HOOK = await import(`${APEX}/core/wiki-recall-hook.ts`)

let failed = 0
const check = (name: string, ok: boolean, detail = "") => {
  if (ok) console.log(`  ✓ ${name}`)
  else {
    failed++
    console.log(`  ✗ ${name}${detail ? ` — ${detail}` : ""}`)
  }
}
const s = F.sides(root)
const none = { wikiDir: s.apex.wikiDir, skillsDir: s.apex.skillsDir }
const pointer = (store: "apex" | "opencode") => ({ v: 1, store, epoch: 1, at: 1, active: store === "apex" ? s.apex : s.opencode, via: "move" })

try {
  console.log("\n## The one function that decides the store")
  check("a pointer decides (the memory is where it was moved)", H.resolveMemoryStore({ explicit: undefined, pointer: pointer("opencode"), apex: none }).store === "opencode")
  const mismatch = H.resolveMemoryStore({ explicit: "apex", pointer: pointer("opencode"), apex: none })
  check("a config that disagrees with the pointer: the memory wins and the mismatch is reported", mismatch.store === "opencode" && mismatch.mismatch?.wanted === "apex" && mismatch.mismatch?.actual === "opencode")
  check("no pointer, a value written: that value (as in 2.4.41)", H.resolveMemoryStore({ explicit: "opencode", pointer: undefined, apex: none }).store === "opencode" && H.resolveMemoryStore({ explicit: "apex", pointer: undefined, apex: none }).source === "config")
  check("nothing written, nothing in apex: the serial value of a new install", H.resolveMemoryStore({ explicit: undefined, pointer: undefined, apex: none }).source === "serial")
  check("since 2.5.0-beta.6 a new install gets OpenCode's folder; nobody else changes", H.NEW_INSTALL_STORE === "opencode" && H.resolveMemoryStore({ explicit: undefined, pointer: undefined, apex: none }).store === "opencode")
  check("a written wiki folder or memory sync keeps apex with an empty folder (kept, not serial)", H.resolveMemoryStore({ explicit: undefined, pointer: undefined, apex: none, keepApex: true }).store === "apex" && H.resolveMemoryStore({ explicit: undefined, pointer: undefined, apex: none, keepApex: true }).source === "kept")
  check("…a value written as opencode still wins over that", H.resolveMemoryStore({ explicit: "opencode", pointer: undefined, apex: none, keepApex: true }).store === "opencode")
  check("…and a true new install (nothing written at all) still gets opencode", H.resolveMemoryStore({ explicit: undefined, pointer: undefined, apex: none, keepApex: false }).store === "opencode")
  check("keepsApexStore: wiki.dir, memory sync repo, or modules.memorySync true (global or merged), and nothing else", H.keepsApexStore({ merged: { advisor: { learn: { wiki: { dir: "/x" } } } }, global: {} }) && H.keepsApexStore({ merged: {}, global: { memorySync: { repo: "git@h:p" } } }) && H.keepsApexStore({ merged: { modules: { memorySync: true } }, global: {} }) && !H.keepsApexStore({ merged: { modules: { memorySync: false }, advisor: { learn: { recall: {} } } }, global: {} }) && !H.keepsApexStore({ merged: {}, global: {} }) && !H.keepsApexStore(undefined))
  check("a written value still wins over the constant", H.resolveMemoryStore({ explicit: "apex", pointer: undefined, apex: none }).store === "apex")
  F.put(join(s.apex.wikiDir, "entities", "User.md"), "# User\n\n## facts\n- something\n")
  check("…but never when apex already holds memory", H.resolveMemoryStore({ explicit: undefined, pointer: undefined, apex: none, newInstall: "opencode" }).store === "apex")
  check("…and never over a value the person wrote", H.resolveMemoryStore({ explicit: "apex", pointer: undefined, apex: { wikiDir: join(root, "empty"), skillsDir: join(root, "empty2") }, newInstall: "opencode" }).store === "apex")
  const skillOnly = { wikiDir: join(root, "w2"), skillsDir: join(root, "sk") }
  const emptyHome = { wikiDir: join(root, "w3"), skillsDir: join(root, "sk3") }
  const none1 = !H.hasApexMemory(emptyHome)
  F.put(join(emptyHome.wikiDir, "entities", "_index.md"), "# Wiki index\n")
  const none2 = !H.hasApexMemory(emptyHome)
  F.put(join(skillOnly.skillsDir, "learned-x", "SKILL.md"), "x")
  check("memory means entities, log, orders or learned skills (the generated index is not memory)", none1 && none2 && H.hasApexMemory(skillOnly) === true)
  check("explicitStore reads only a valid value from the merged or global config", H.explicitStore({ merged: { memory: { store: "opencode" } }, global: {} }) === "opencode" && H.explicitStore({ merged: { memory: { sources: [] } }, global: { memory: { store: "apex" } } }) === "apex" && H.explicitStore({ merged: {}, global: {} }) === undefined && H.explicitStore({ merged: { memory: { store: "x" } }, global: {} }) === undefined && H.explicitStore(undefined) === undefined)

  console.log("\n## A 2.4.41 config behaves the same")
  const parse = (memory: unknown) => CFG.apexConfigSchema.parse({ memory })
  check("the schema default is still apex and the key set is unchanged", parse(undefined).memory.store === "apex" && parse({ store: "opencode" }).memory.store === "opencode" && Object.keys(parse(undefined).memory).sort().join() === "import,sources,store")
  const cfg = { memory: { store: "opencode" as const }, advisor: { learn: { wiki: { dir: "/elsewhere" } } } }
  const oc = S.opencodeStore({ XDG_DATA_HOME: join(root, "d2"), XDG_CONFIG_HOME: join(root, "c2") }, root)
  const applied = S.applyMemoryStore(cfg, oc)
  check("store opencode with no pointer: the same override of the wiki dir as before", applied.config.advisor.learn.wiki.dir === oc.memoryDir && applied.store === oc)
  check("store apex: config untouched", S.applyMemoryStore({ memory: { store: "apex" } }, oc).store === undefined)
  check("no pointer file means no behaviour change in the guards (nothing is retired, nothing forwarded)", !H.isRetired(s.apex.wikiDir) && H.forwardPath("/a/b") === "/a/b" && H.liveDir(s.apex.wikiDir) === s.apex.wikiDir && (() => { H.assertWritable(s.apex.wikiDir); return true })())
  mkdirSync(join(root, "state", "opencode", "apex"), { recursive: true })
  writeFileSync(H.pointerFile(), "{ broken json")
  check("a broken pointer file is ignored (as if there were none)", H.readPointer() === undefined && !H.isRetired(s.apex.wikiDir))

  console.log("\n## OpenCode's home_memory on at the same time")
  const plan = (block: Record<string, unknown>, memoryStore: "apex" | "opencode") =>
    HF.planHostFlags({ hostVersion: "2.6.7", env: undefined, block, ownBlock: block, state: HF.EMPTY_STATE, modules: { memory: true, plan: true, compaction: true, credInject: true, swarm: true }, memoryStore })
  const lineOf = (p: { lines: { name: string; note?: string; status: string }[] }) => p.lines.find((l) => l.name === "home_memory")!
  check("flag unset: the manager proposes it off (apex does the job, also in OpenCode's folder)", plan({}, "opencode").changes.some((c: { name: string; value: unknown }) => c.name === "home_memory" && c.value === false))
  const on = lineOf(plan({ home_memory: true }, "opencode"))
  check("flag on by the person, store opencode: never overwritten, and the line says apex steps back", on.status === "yours-differs" && on.note?.includes("apex steps back") === true && !plan({ home_memory: true }, "opencode").changes.some((c: { name: string }) => c.name === "home_memory"))
  check("flag on, store apex: separate folders, no note", lineOf(plan({ home_memory: true }, "apex")).note === undefined)

  // One writer: the automatic writers read the flag (learn.ts, memory-import.ts); one injection: recall yields to it.
  const WIKI = join(root, "wiki-recall")
  F.put(join(WIKI, "entities", "User.md"), "# User\n\n## facts\n- Likes green tea in Lisbon ⟨src:user⟩\n")
  const hooks: Record<string, ((e: unknown) => unknown)[]> = {}
  const synthetic: unknown[] = []
  const ctx: any = {
    location: { directory: root },
    tool: { transform: (fn: (e: any) => void) => Effect.sync(() => fn({ add: () => undefined })) },
    session: {
      hook: (name: string, fn: (e: unknown) => unknown) => Effect.sync(() => void (hooks[name] ??= []).push(fn)),
      get: () => Effect.succeed({}),
      context: () => Effect.succeed([]),
      synthetic: (input: unknown) => Effect.sync(() => void synthetic.push(input)),
    },
    event: { subscribe: () => ({}) },
  }
  const turn = async (yieldTo: boolean, flags: string | undefined) => {
    if (flags === undefined) delete process.env.OPENCODE_FLAGS
    else process.env.OPENCODE_FLAGS = flags
    for (const k of Object.keys(hooks)) delete hooks[k]
    HOOK.resetRecallForTest()
    synthetic.length = 0
    const fiber = Effect.runFork(Effect.scoped(Effect.andThen(MEMORY.register(ctx, { wikiDir: WIKI, redact: (t: string) => ({ redacted: t, findings: [] }), recall: { enabled: true, maxItems: 3, maxChars: 1200, maxSessionChars: 8000, sessions: "root" }, ...(yieldTo ? { yieldToHomeMemory: true } : {}) }) as Effect.Effect<void, never, Scope.Scope>, Effect.never)))
    await Bun.sleep(30)
    for (const fn of hooks.prompt ?? []) await Effect.runPromise(fn({ sessionID: `ses_${Math.random().toString(36).slice(2)}`, messageID: "m", prompt: { text: "green tea Lisbon" }, metadata: {}, delivery: "steer" }) as Effect.Effect<unknown>)
    await Effect.runPromise(Fiber.interrupt(fiber))
    return synthetic.length
  }
  check("store opencode and home_memory on: apex injects nothing (OpenCode does)", (await turn(true, "home_memory")) === 0)
  check("store opencode, flag off: apex injects as always", (await turn(true, "-home_memory")) === 1)
  check("store apex (no yielding), flag on: apex injects (different folder)", (await turn(false, "home_memory")) === 1)
  delete process.env.OPENCODE_FLAGS
} finally {
  rmSync(root, { recursive: true, force: true })
}
if (failed) process.exit(1)
console.log("\nall passed")

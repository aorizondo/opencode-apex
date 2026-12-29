/**
 * A process that was open before a memory move (2.4.42) follows it in everything, in both directions: where learned skills are written,
 * pinned, loaded and promoted from, the librarian's folder, stepping back for OpenCode's `home_memory`, and the docs of memory sync.
 */
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { tmpdir } from "node:os"
import { Effect, Fiber, Stream } from "effect"

const root = mkdtempSync(join(tmpdir(), "apex-live-"))
process.env.XDG_STATE_HOME = join(root, "state")
process.env.XDG_DATA_HOME = join(root, "data")
process.env.XDG_CONFIG_HOME = join(root, "config")
process.env.APEX_DAEMON_HOME = join(root, "daemon")
delete process.env.OPENCODE_CONFIG_DIR
delete process.env.OPENCODE_FLAGS
const APEX = new URL("..", import.meta.url).pathname.replace(/\/$/, "")
const F = await import(`${APEX}/test/helpers/memory-fixture.ts`)
const M = await import(`${APEX}/core/memory-move.ts`)
const L = await import(`${APEX}/learn.ts`)
const LS = await import(`${APEX}/core/learn-store.ts`)
const U = await import(`${APEX}/core/learn-usage.ts`)
const LIB = await import(`${APEX}/core/learn-librarian.ts`)
const C = await import(`${APEX}/core/memory-sync-cycle.ts`)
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
const learn = join(root, "state", "opencode", "apex", "learn")
const NOW = Date.UTC(2026, 11, 23, 12, 0, 0)

/** A learn controller as a process that started with `started` has it. */
const controller = (started: "apex" | "opencode") =>
  L.createLearnController({
    settings: { enabled: true, afterIdleMinutes: 10, minUserTurns: 6, minToolCalls: 12 },
    dir: learn, now: () => NOW, schedule: () => 1, unschedule: () => {}, timers: new Map(), requests: new Map(),
    watched: async () => true, resolveRoot: async (sid: string) => sid, activity: async () => ({ text: "", fresh: false, signalText: "", counts: { userTurns: 0, toolCalls: 0 }, cursor: "m", pending: 0 }),
    saveCursor: () => {}, busy: () => false, promptLibrarian: async () => "lib", isAdvisor: () => false, isLibrarian: () => true, notify: async () => {}, reloadSkills: async () => {},
    redact: (t: string) => t, redactActive: true, parcel: { read: () => ({ forms: [] }), add: () => {}, settleLearn: () => undefined, openLearnForms: () => [] },
    form: { create: async () => "f", remote: async () => null }, directory: "/proj", server: () => "http://s:4096",
    wiki: { dir: started === "apex" ? s.apex.wikiDir : s.opencode.wikiDir, apply: false },
    ...(started === "opencode" ? { opencodeSkillsDir: s.opencode.skillsDir } : {}),
  })
const approve = async (c: ReturnType<typeof controller>, title: string): Promise<string> => {
  const id = `prop_${title}`
  LS.addProposals(learn, [{ id, rootID: "root_a", type: "skill", title, body: "steps", evidence: "«x»", status: "staged", flags: [], createdAt: NOW, updatedAt: NOW, staged: { action: "create" } }])
  try {
    return await c.approve("root_a", [id])
  } catch (error) {
    return String(error)
  }
}
const skill = (side: typeof s.apex, id: string): boolean => existsSync(join(side.skillsDir, id, "SKILL.md"))

const hooks: Record<string, ((e: unknown) => unknown)[]> = {}
const synthetic: unknown[] = []
const skillTransforms: ((e: unknown) => void)[] = []
const agentTransforms: ((e: unknown) => void)[] = []
const agent: Record<string, unknown> = {}
let reloads = 0
const runAgents = () => { for (const fn of agentTransforms) fn({ update: (_id: string, fn2: (a: unknown) => void) => fn2(agent), get: () => agent, list: () => [] }) }
const ctx: any = {
  location: { directory: root },
  agent: { transform: (fn: (e: unknown) => void) => Effect.sync(() => { agentTransforms.push(fn); runAgents() }), reload: () => Effect.sync(() => { reloads++; runAgents() }) },
  skill: { transform: (fn: (e: unknown) => void) => Effect.sync(() => void skillTransforms.push(fn)), reload: () => Effect.void },
  command: { transform: () => Effect.void },
  tool: { transform: (fn: (e: any) => void) => Effect.sync(() => fn({ add: () => undefined })), hook: () => Effect.void },
  session: {
    hook: (name: string, fn: (e: unknown) => unknown) => Effect.sync(() => void (hooks[name] ??= []).push(fn)),
    get: () => Effect.succeed({}), context: () => Effect.succeed([]), synthetic: (input: unknown) => Effect.sync(() => void synthetic.push(input)),
  },
  permission: { hook: () => Effect.void },
  event: { subscribe: () => Stream.empty },
}
/** Does a process that started with `started` inject recall on a prompt? */
const recalls = async (started: "apex" | "opencode", between: () => Promise<unknown>): Promise<boolean> => {
  for (const k of Object.keys(hooks)) delete hooks[k]
  HOOK.resetRecallForTest()
  synthetic.length = 0
  const wikiDir = started === "apex" ? s.apex.wikiDir : s.opencode.wikiDir
  const fiber = Effect.runFork(Effect.scoped(Effect.andThen(MEMORY.register(ctx, { wikiDir, redact: (t: string) => ({ redacted: t, findings: [] }), recall: { enabled: true, maxItems: 3, maxChars: 1200, maxSessionChars: 8000, sessions: "root" }, ...(started === "opencode" ? { yieldToHomeMemory: true } : {}) }) as never, Effect.never)) as never)
  await Bun.sleep(30)
  await between()
  for (const fn of hooks.prompt ?? []) await Effect.runPromise(fn({ sessionID: `ses_${Math.random().toString(36).slice(2)}`, messageID: "m", prompt: { text: "green tea Lisbon" }, metadata: {}, delivery: "steer" }) as never)
  await Effect.runPromise(Fiber.interrupt(fiber as never) as never)
  return synthetic.length > 0
}
const move = async (to: "apex" | "opencode") => {
  const out = await M.moveMemory({ from: to === "apex" ? s.opencode : s.apex, to: s[to], dryRun: false })
  if (!out.ok) throw new Error(out.problems.join())
}
const loaded = (): string[] => {
  const ids: string[] = []
  for (const fn of skillTransforms) fn({ add: (x: { id: string }) => ids.push(x.id), get: () => undefined })
  return ids
}

try {
  F.seed(s.apex)
  const oldApex = controller("apex")
  await Effect.runPromise(LIB.ensureLibrarianAgent(ctx, { wikiDir: s.apex.wikiDir }) as never)
  const wide = Effect.runFork(Effect.scoped(Effect.andThen(L.registerLearn(ctx, oldApex, { wikiDir: s.apex.wikiDir }) as never, Effect.never)) as never)
  await Bun.sleep(50)
  const deps = L.liveLearnDeps(ctx, { settings: { enabled: true }, location: root, busy: () => false, redact: (t: string) => t, redactActive: true, maxChars: 1000, rotateAfterPasses: 0 })
  process.env.OPENCODE_FLAGS = "home_memory"

  console.log("\n## Before the move")
  check("apex loads its learned skills", loaded().includes("learned-deploy"))
  check("home_memory on, memory in apex's folder: the writers go on", (await deps.writersBlocked?.()) !== true)

  console.log("\n## Moved to OpenCode's folder while the process is open")
  check("recall steps back from the next prompt on", (await recalls("apex", () => move("opencode"))) === false)
  check("the automatic writers step back", (await deps.writersBlocked?.()) === true)
  const said = await approve(oldApex, "fresh one")
  check("an approved skill goes to the folder the memory is in, marked as apex's", skill(s.opencode, "learned-fresh-one") && !skill(s.apex, "learned-fresh-one") && readFileSync(join(s.opencode.skillsDir, "learned-fresh-one", "SKILL.md"), "utf8").includes("apex: learned"), said)
  check("it can be pinned", (await oldApex.pin("learned-fresh-one", true)).includes("pinned"))
  check("promote does not put the old one over the live one", (await oldApex.promote("learned-deploy --force")).includes("itself"))
  check("the backup's skills are not loaded", loaded().length === 0, loaded().join())
  check("nor marked as unused", U.learnedSkillFiles(learn).length === 0)
  await LIB.followLibrarianWiki(ctx)
  check("the librarian is told the new folder, once", String(agent.system).includes(`${s.opencode.wikiDir}/`) && !String(agent.system).includes(`${s.apex.wikiDir}/`) && JSON.stringify(agent.permissions).includes(s.opencode.wikiDir) && !JSON.stringify(agent.permissions).includes(`${s.apex.wikiDir}`) && reloads === 1, `${reloads}`)
  await LIB.followLibrarianWiki(ctx)
  check("no reload when nothing moved", reloads === 1)
  check("sync: docs/ go along although the process started on apex's store", C.syncsDocs({ wikiDir: s.apex.wikiDir, stateDir: root, docsDir: join(root, "docs"), store: "apex" }) === true)

  console.log("\n## Moved back while a process that started on OpenCode's folder is open")
  const oldOpencode = controller("opencode")
  check("recall is back at once", (await recalls("opencode", () => move("apex"))) === true)
  const said2 = await approve(oldOpencode, "second one")
  check("an approved skill goes to apex's folder", skill(s.apex, "learned-second-one") && !skill(s.opencode, "learned-second-one"), said2)
  check("apex loads the learned skills again, each once", loaded().filter((x) => x === "learned-deploy").length >= 1 && new Set(loaded()).size * skillTransforms.length === loaded().length)
  check("the writers go on", (await deps.writersBlocked?.()) !== true)
  check("sync: docs/ stop", C.syncsDocs({ wikiDir: s.opencode.wikiDir, stateDir: root, docsDir: join(root, "docs"), store: "opencode" }) === false)
  await Effect.runPromise(Fiber.interrupt(wide as never) as never)

  console.log("\n## No move: as the config says")
  rmSync(join(root, "state", "opencode", "apex", "memory-store.json"))
  check("docs with apex's store: no; with opencode or unsaid: yes", !C.syncsDocs({ wikiDir: "/w", stateDir: "/s", docsDir: "/d", store: "apex" }) && C.syncsDocs({ wikiDir: "/w", stateDir: "/s", docsDir: "/d", store: "opencode" }) && C.syncsDocs({ wikiDir: "/w", stateDir: "/s", docsDir: "/d" }) && !C.syncsDocs({ wikiDir: "/w", stateDir: "/s", store: "opencode" }))
  mkdirSync(learn, { recursive: true })
  writeFileSync(join(learn, ".keep"), "")
  await approve(oldOpencode, "third one")
  check("a skill goes to the configured folder", skill(s.opencode, "learned-third-one"))
} finally {
  delete process.env.OPENCODE_FLAGS
  rmSync(root, { recursive: true, force: true })
}
if (failed) process.exit(1)
console.log("\nall passed")
process.exit(0)

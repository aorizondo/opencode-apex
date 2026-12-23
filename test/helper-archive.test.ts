/**
 * Helper sessions are archived BEFORE each prompt, and the prompt waits for it (core/quiet-sessions.ts `ensureArchived`),
 * as OpenCode's own home_memory does. Covers every path to a prompt: a new advisor session, a stored one (cold cache),
 * a cached one the person unarchived, the librarian, and the tools.run runner session; an archive failure never blocks the
 * work and is logged once. Fakes only; the helper folder goes to a throwaway TMPDIR.
 * Run: bun test/helper-archive.test.ts
 */
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { Effect } from "effect"

const ROOT = mkdtempSync(join(tmpdir(), "apex-helperarchive-"))
process.env.TMPDIR = ROOT

const { ensureArchived } = await import("../core/quiet-sessions.js")
const ADV = await import("../core/advisor-session.js")
const { advisorPromptFingerprint } = await import("../core/advisor-agent.js")
const LIB = await import("../core/learn-librarian.js")
const { liveLearnDeps } = await import("../learn.js")
const { makeToolsRunner } = await import("../core/tools-run.js")
const { helpersDirectory } = await import("../core/helper-dir.js")

let passed = 0
let failed = 0
const check = (name: string, ok: boolean, detail: unknown = "") => {
  if (ok) {
    passed++
    console.log(`  ✓ ${name}`)
  } else {
    failed++
    console.log(`  ✗ ${name} ${detail === "" ? "" : JSON.stringify(detail)}`)
  }
}

const warnings: string[] = []
const originalWarn = console.warn
console.warn = (...args: unknown[]) => void warnings.push(args.map(String).join(" "))
const takeWarnings = () => warnings.splice(0, warnings.length)

type Info = { id: string; agent?: string; metadata?: Record<string, unknown>; location?: { directory?: string }; parentID?: string; time: { archived?: number; idle?: number } }

/** A fake session API that records what happens, in order, and can delay or fail the archive call. */
function fakeSessions(options: { archiveDelayMs?: number; archiveFails?: boolean; getFails?: boolean } = {}) {
  const sessions: Record<string, Info> = {}
  const log: string[] = []
  const store: Record<string, unknown> = {}
  let seq = 0
  const ctx: any = {
    location: { directory: "/work/project" },
    agent: { get: () => Effect.fail(new Error("no agent in this stub")) },
    session: {
      get: ({ sessionID }: { sessionID: string }) => {
        const info = sessions[sessionID]
        return !info || options.getFails ? Effect.fail(new Error("gone")) : Effect.succeed(info)
      },
      create: (input: { agent?: string; metadata?: Record<string, unknown>; location?: { directory?: string } }) => {
        const id = `ses_fake_${++seq}`
        sessions[id] = { id, agent: input.agent, metadata: input.metadata, location: input.location, time: {} }
        log.push(`create ${id} in ${input.location?.directory ?? "(project)"}`)
        return Effect.succeed({ id })
      },
      update: (input: { sessionID: string; archived?: boolean }) =>
        Effect.promise(async () => {
          if (input.archived === undefined) return
          if (options.archiveDelayMs) await new Promise((resolve) => setTimeout(resolve, options.archiveDelayMs))
          if (options.archiveFails) {
            log.push(`archive ${input.sessionID} FAILED`)
            throw new Error("archive refused")
          }
          sessions[input.sessionID]!.time.archived = 1
          log.push(`archive ${input.sessionID}`)
        }),
      prompt: (input: { sessionID: string }) =>
        Effect.sync(() => {
          log.push(`prompt ${input.sessionID} (archived: ${sessions[input.sessionID]?.time.archived ? "yes" : "no"})`)
        }),
    },
    storage: {
      get: (key: string) => (key in store ? Effect.succeed(store[key]) : Effect.fail(new Error("none"))),
      set: (key: string, value: unknown) => {
        store[key] = value
        return Effect.succeed(undefined)
      },
    },
  }
  return { ctx, sessions, log, store }
}

console.log("[ensureArchived]")
{
  const f = fakeSessions()
  f.sessions["ses_a"] = { id: "ses_a", time: { archived: 5 } }
  f.sessions["ses_b"] = { id: "ses_b", time: {} }
  check("already archived: no call, true", (await ensureArchived(f.ctx, "ses_a")) === true && f.log.length === 0)
  check("not archived: archives it", (await ensureArchived(f.ctx, "ses_b")) === true && f.sessions["ses_b"]!.time.archived === 1)

  const slow = fakeSessions({ archiveDelayMs: 40 })
  slow.sessions["ses_s"] = { id: "ses_s", time: {} }
  await ensureArchived(slow.ctx, "ses_s")
  check("it waits for the archive to finish before returning", slow.log.join() === "archive ses_s", slow.log)

  const unreadable = fakeSessions({ getFails: true })
  unreadable.sessions["ses_u"] = { id: "ses_u", time: {} }
  await ensureArchived(unreadable.ctx, "ses_u")
  check("a session that cannot be read is still archived (idempotent)", unreadable.log.join() === "archive ses_u", unreadable.log)

  takeWarnings()
  const broken = fakeSessions({ archiveFails: true })
  broken.sessions["ses_x"] = { id: "ses_x", time: {} }
  const first = await ensureArchived(broken.ctx, "ses_x")
  const second = await ensureArchived(broken.ctx, "ses_x")
  const lines = takeWarnings().filter((line) => line.includes("could not archive"))
  check("a failure returns false and never throws", first === false && second === false)
  check("and is logged once, not on every prompt", lines.length === 1, lines)
}

console.log("\n[advisor: archived before the prompt, whatever path got the session]")
{
  const dir = helpersDirectory()
  const input = (sessionID: string) => ({ sessionID, action: "shell", resources: ["ls"], decisive: true, timeoutMs: 30, template: ADV.DEFAULT_ADVISOR_REQUEST_TEMPLATE })

  // 1. A new session.
  const a = fakeSessions({ archiveDelayMs: 25 })
  a.sessions["ses_work"] = { id: "ses_work", time: {} }
  await ADV.requestAdvisorDecision(a.ctx, input("ses_work"))
  const createdAt = a.log.findIndex((line) => line.startsWith("create "))
  const firstPrompt = a.log.findIndex((line) => line.startsWith("prompt "))
  check("new session: created in the shared helpers folder", a.log[createdAt]?.endsWith(`in ${dir}`) === true, a.log)
  check("new session: archived, then prompted, and the prompt saw it archived", firstPrompt > a.log.findIndex((line) => line.startsWith("archive ")) && a.log[firstPrompt]?.endsWith("(archived: yes)") === true, a.log)

  // 2. Cached: the person unarchives it between two requests; the next prompt archives it again first.
  const advisorID = a.log[createdAt]!.split(" ")[1]!
  a.sessions[advisorID]!.time.archived = undefined
  a.log.length = 0
  await ADV.requestAdvisorDecision(a.ctx, input("ses_work"))
  check("cached session unarchived by a person: archived again before the prompt", a.log.join(" | ") === `archive ${advisorID} | prompt ${advisorID} (archived: yes)`, a.log)

  // 3. Stored, cold cache (a restart): reused, and the prompt still waits for its archive.
  const b = fakeSessions({ archiveDelayMs: 25 })
  b.sessions["ses_work_b"] = { id: "ses_work_b", time: {} }
  b.sessions["ses_stored"] = { id: "ses_stored", agent: "apex-advisor", metadata: { apexAdvisorFor: "ses_work_b", apexAdvisorLocation: dir }, time: {} }
  b.store["apex:advisor:session:ses_work_b"] = { sessionID: "ses_stored", promptHash: advisorPromptFingerprint() }
  await ADV.requestAdvisorDecision(b.ctx, input("ses_work_b"))
  check("stored session reused: archived, waiting for it, then prompted", b.log.join(" | ") === "archive ses_stored | prompt ses_stored (archived: yes)", b.log)

  // 4. A stored session from the old folder is replaced by one in the shared folder; the old one is left as it was.
  const c = fakeSessions()
  c.sessions["ses_work_c"] = { id: "ses_work_c", time: {} }
  c.sessions["ses_old_folder"] = { id: "ses_old_folder", agent: "apex-advisor", metadata: { apexAdvisorFor: "ses_work_c", apexAdvisorLocation: "/tmp/opencode-apex-1000/advisor" }, time: { archived: 1 } }
  c.store["apex:advisor:session:ses_work_c"] = { sessionID: "ses_old_folder", promptHash: advisorPromptFingerprint() }
  await ADV.requestAdvisorDecision(c.ctx, input("ses_work_c"))
  check("a session of the old folder rotates to the shared folder", c.log.some((line) => line.startsWith("create ") && line.endsWith(`in ${dir}`)), c.log)
  check("and the old one is neither prompted nor touched", !c.log.some((line) => line.includes("ses_old_folder")), c.log)

  // 5. The archive fails: the helper still works.
  takeWarnings()
  const d = fakeSessions({ archiveFails: true })
  d.sessions["ses_work_d"] = { id: "ses_work_d", time: {} }
  await ADV.requestAdvisorDecision(d.ctx, input("ses_work_d"))
  await ADV.requestAdvisorDecision(d.ctx, input("ses_work_d"))
  check("archive failing: the prompt is still sent, every time", d.log.filter((line) => line.startsWith("prompt ")).length === 2, d.log)
  check("archive failing: one warning in total", takeWarnings().filter((line) => line.includes("could not archive")).length <= 1)
}

console.log("\n[librarian: archived when created, and before each pass]")
{
  const dir = helpersDirectory()
  LIB.recordLibrarianPrompt("LIB-ARCHIVE-TEST")
  const f = fakeSessions({ archiveDelayMs: 20 })
  const id = await LIB.getOrCreateLibrarianSession(f.ctx, dir)
  check("created in the shared folder and archived at once", f.log.join(" | ") === `create ${id} in ${dir} | archive ${id}`, f.log)

  const deps = liveLearnDeps(f.ctx, {
    settings: { enabled: true } as never,
    location: dir,
    busy: () => false,
    redact: (text: string) => text,
    redactActive: true,
    maxChars: 1000,
    rotateAfterPasses: 0,
    wiki: { dir: join(ROOT, "wiki"), apply: false },
  } as never)
  f.sessions[id]!.time.archived = undefined
  f.log.length = 0
  const used = await deps.promptLibrarian("review this", { pass: false, rotateAllowed: false } as never)
  check("a pass on a session a person unarchived: archive, wait, then prompt", used === id && f.log.join(" | ") === `archive ${id} | prompt ${id} (archived: yes)`, f.log)
}

console.log("\n[tools.run runner session: archived, never prompted]")
{
  const f = fakeSessions({ archiveDelayMs: 15 })
  const tool = { id: "echo", execute: () => Effect.succeed({ output: { ok: true }, content: "ok" }) }
  f.ctx.tool = { list: () => Effect.succeed([tool]) }
  const run = makeToolsRunner(f.ctx, { enabled: true, allow: ["*"], deny: [], timeoutMs: 1000, agent: "build" } as never)
  const out = await run({ tool: "echo" })
  check("the tool ran", out.ok === true, out)
  const archives = f.log.filter((line) => line.startsWith("archive "))
  check("the runner session was archived once, when created", archives.length === 1 && f.log[0]?.startsWith("create ") === true, f.log)
  check("it stays in the project folder (its tools run for that project)", f.log[0]?.endsWith("(project)") === true, f.log)

  // After a restart: the stored session is reused and archived if a person unarchived it.
  const id = Object.keys(f.sessions)[0]!
  f.sessions[id]!.time.archived = undefined
  f.log.length = 0
  const again = makeToolsRunner(f.ctx, { enabled: true, allow: ["*"], deny: [], timeoutMs: 1000, agent: "build" } as never)
  await again({ tool: "echo" })
  check("a reused runner session is archived again", f.log.join(" | ") === `archive ${id}`, f.log)
}

console.warn = originalWarn
rmSync(ROOT, { recursive: true, force: true })
console.log(`\n${passed} ok, ${failed} fallos`)
process.exit(failed > 0 ? 1 : 0)

/**
 * Quiet sessions (core/quiet-sessions.ts): the push hook skips the phone pushes of apex's helper sessions and of the
 * agents in notifications.quietAgents, never an attention one nor a person's session. quietPass marks and archives
 * only apex's own helper sessions, and never throws.
 * Run: bun test/quiet-sessions.test.ts
 */
import { Effect } from "effect"
import { readFileSync } from "node:fs"

const APEX = new URL("..", import.meta.url).pathname.replace(/\/$/, "")

const Q = await import(`${APEX}/core/quiet-sessions.ts`)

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

/** The config default (settings-schema.test.ts pins it) and a custom agent the person added to the list. */
const DEFAULT_QUIET = ["apex-advisor", "apex-librarian"]
const CUSTOM_QUIET = [...DEFAULT_QUIET, "pilot-quiet"]

/**
 * Sessions by id. The advisor's and the librarian's carry their metadata; `ses_work` is a person's session. The
 * facts cache is process-wide, so each case uses its own IDs.
 */
const SESSIONS: Record<string, { metadata?: Record<string, unknown>; agent?: string }> = {
  ses_adv: { metadata: { apexAdvisorFor: "ses_root" } },
  ses_lib: { metadata: { apexLibrarian: true } },
  ses_work: { metadata: {}, agent: "build" },
  ses_quiet: { agent: "pilot-quiet" },
  ses_quiet_default: { agent: "apex-advisor" },
  ses_empty: { agent: "pilot-quiet" },
  ses_cached: { agent: "pilot-quiet" },
  ses_work_quiet: { agent: "pilot-quiet" },
  ses_work_pass: { agent: "build" },
  ses_fail: { agent: "apex-advisor" },
  ses_lib_fail: { metadata: { apexLibrarian: true } },
}

/** Fake context: session.get (metadata, agent and idle time; counted per ID), the push hook (captured), server calls (recorded). */
function fakeCtx(options: { push?: boolean; getFails?: boolean } = {}) {
  const hooks: Array<(event: any) => Effect.Effect<void>> = []
  const calls: Array<{ path: string; method: string }> = []
  const gets: string[] = []
  const ctx: any = {
    session: {
      get: ({ sessionID }: { sessionID: string }) => {
        gets.push(sessionID)
        return options.getFails
          ? Effect.fail(new Error("gone"))
          : Effect.succeed({ id: sessionID, ...SESSIONS[sessionID], time: { idle: 1_000 } })
      },
    },
  }
  if (options.push !== false) {
    ctx.experimental = {
      push: {
        hook: (name: string, fn: (event: any) => Effect.Effect<void>) =>
          Effect.sync(() => {
            if (name === "send") hooks.push(fn)
            return { name }
          }),
      },
    }
  }
  const call = async (path: string, init: { method: string }) => {
    calls.push({ path, method: init.method })
    return true
  }
  return { ctx, hooks, calls, gets, call }
}

const push = (sessionID: string, attention = false) => ({
  id: `push_${sessionID}`,
  type: "turn",
  sessionID,
  directory: "/work",
  time: Date.now(),
  attention,
  data: {},
  title: "t",
  body: "b",
  skip: false,
})

/** Registers the hook with `quietAgents` and returns a runner that gives the event's `skip` after the hook. */
async function hookFor(f: ReturnType<typeof fakeCtx>, quietAgents: ReadonlyArray<string>) {
  await Effect.runPromise(Effect.scoped(Q.registerQuietPush(f.ctx, quietAgents)))
  return async (sessionID: string, attention = false) => {
    const event = push(sessionID, attention)
    await Effect.runPromise(f.hooks[0]!(event))
    return event.skip
  }
}

console.log("\n## Push hook: helper sessions skip, the person's do not")
{
  const f = fakeCtx()
  const run = await hookFor(f, CUSTOM_QUIET)
  check("one send hook registered", f.hooks.length === 1, f.hooks.length)
  check("advisor session (apexAdvisorFor): skipped", (await run("ses_adv")) === true)
  check("librarian session (apexLibrarian): skipped", (await run("ses_lib")) === true)
  check("person's session (agent build): kept", (await run("ses_work")) === false)
  check("attention notification from a helper session: kept (needs the person)", (await run("ses_adv", true)) === false)
}

console.log("\n## Push hook: agents in notifications.quietAgents skip, others do not")
{
  const f = fakeCtx()
  const run = await hookFor(f, CUSTOM_QUIET)
  check("agent in the list (pilot-quiet): skipped", (await run("ses_quiet")) === true)
  check("agent in the list, attention: kept (needs the person)", (await run("ses_work_quiet", true)) === false)
  check("agent not in the list (build): pushed", (await run("ses_work_pass")) === false)
  const defaults = fakeCtx()
  const runDefault = await hookFor(defaults, DEFAULT_QUIET)
  check("default list: apex-advisor agent skipped", (await runDefault("ses_quiet_default")) === true)
  check("default list: pilot-quiet not listed, pushed", (await runDefault("ses_empty")) === false)
}

console.log("\n## Push hook: an empty list keeps only apex's metadata rule")
{
  const f = fakeCtx()
  const run = await hookFor(f, [])
  check("apexAdvisorFor still skipped", (await run("ses_adv")) === true)
  check("apexLibrarian still skipped", (await run("ses_lib")) === true)
  check("agent pilot-quiet not listed: pushed", (await run("ses_empty")) === false)
}

console.log("\n## Push hook: the session lookup is cached")
{
  const f = fakeCtx()
  const run = await hookFor(f, CUSTOM_QUIET)
  check("first push: skipped", (await run("ses_cached")) === true)
  check("second push: skipped", (await run("ses_cached")) === true)
  check("session read once, cache holds", f.gets.filter((id) => id === "ses_cached").length === 1, f.gets)
}

console.log("\n## Push hook: a session lookup that fails lets the push through")
{
  const f = fakeCtx({ getFails: true })
  const run = await hookFor(f, CUSTOM_QUIET)
  let threw = false
  let skipped = true
  try {
    skipped = await run("ses_fail")
  } catch {
    threw = true
  }
  check("failed lookup of a listed agent: not skipped, no throw", !threw && skipped === false)
}

console.log("\n## Push hook: older OpenCode without experimental.push is a no-op")
{
  const f = fakeCtx({ push: false })
  let threw = false
  try {
    await Effect.runPromise(Effect.scoped(Q.registerQuietPush(f.ctx, CUSTOM_QUIET)))
  } catch {
    threw = true
  }
  check("registers nothing and does not throw", !threw && f.hooks.length === 0)
}

console.log("\n## Push hook: a person's session is never touched on the server")
{
  const f = fakeCtx()
  const run = await hookFor(f, CUSTOM_QUIET)
  await run("ses_quiet")
  await run("ses_work")
  check("the push hook makes no server call", f.calls.length === 0, f.calls)
}

console.log("\n## quietPass: view and archive after the pass, best-effort, apex's helpers only")
{
  const f = fakeCtx()
  await Q.quietPass(f.ctx, "ses_adv", f.call, true)
  check("view POST with the idle time", f.calls.some((c) => c.path === "/api/session/ses_adv/view" && c.method === "POST"), f.calls)
  check("archived with PATCH", f.calls.some((c) => c.path === "/api/session/ses_adv" && c.method === "PATCH"), f.calls)
  const off = fakeCtx()
  await Q.quietPass(off.ctx, "ses_lib", off.call, false)
  check("markRead off: no server call", off.calls.length === 0, off.calls)
  const broken = fakeCtx({ getFails: true })
  let threw = false
  try {
    await Q.quietPass(broken.ctx, "ses_lib_fail", broken.call, true)
  } catch {
    threw = true
  }
  check("session lookup fails: no throw, no call", !threw && broken.calls.length === 0, broken.calls)
  const person = fakeCtx()
  await Q.quietPass(person.ctx, "ses_work_pass", person.call, true)
  check("a person's session (agent build) is never marked or archived", person.calls.length === 0, person.calls)
  const listed = fakeCtx()
  await Q.quietPass(listed.ctx, "ses_quiet", listed.call, true)
  check("a session of a quiet agent is not archived by apex", listed.calls.length === 0, listed.calls)
}

console.log("\n## Wiring (source code)")
{
  const advisor = readFileSync(`${APEX}/advisor.ts`, "utf8")
  const index = readFileSync(`${APEX}/index.ts`, "utf8")
  check("advisor subscribes to execution.interrupted", advisor.includes(`"session.execution.interrupted"`))
  check("advisor no longer registers the push hook (index.ts does, once)", !advisor.includes("registerQuietPush("))
  check("index.ts registers the push hook with notifications.quietAgents", index.includes("registerQuietPush(ctx, validatedConfig.notifications.quietAgents)"))
  check("every advisor outcome ends the pass", (advisor.match(/await endAdvisorPass\(\)/g) ?? []).length >= 5, (advisor.match(/await endAdvisorPass\(\)/g) ?? []).length)
  check("librarian pass ends quiet", advisor.includes("if (isLibrarianSession(sessionID)) await quietPass("))
  const idle = readFileSync(`${APEX}/idle-compact.ts`, "utf8")
  check("idle-compact clears the dump wait on interrupted", idle.includes(`"session.execution.interrupted"`) && idle.includes("settleDumpWait(sessionID)"))
}

console.log(`\n${passed} ✓ · ${failed} ✗`)
if (failed > 0) process.exit(1)

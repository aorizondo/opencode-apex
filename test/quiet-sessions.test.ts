/**
 * Helper sessions (core/quiet-sessions.ts): the push hook skips the advisor's and the librarian's phone pushes,
 * never an attention one nor a person's session; quietPass marks the session read and archived, and never throws.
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

/** Sessions by id: the advisor's and the librarian's carry their metadata; "ses_work" is a person's session. */
const SESSIONS: Record<string, Record<string, unknown>> = {
  ses_adv: { apexAdvisorFor: "ses_root" },
  ses_lib: { apexLibrarian: true },
  ses_work: {},
}

/** Fake context: session.get (metadata and idle time), the push hook (captured), and the server calls (recorded). */
function fakeCtx(options: { push?: boolean; getFails?: boolean } = {}) {
  const hooks: Array<(event: any) => Effect.Effect<void>> = []
  const calls: Array<{ path: string; method: string }> = []
  const ctx: any = {
    session: {
      get: ({ sessionID }: { sessionID: string }) =>
        options.getFails
          ? Effect.fail(new Error("gone"))
          : Effect.succeed({ id: sessionID, metadata: SESSIONS[sessionID], time: { idle: 1_000 } }),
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
  return { ctx, hooks, calls, call }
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

console.log("\n## Push hook: helper sessions skip, the person's do not")
{
  const f = fakeCtx()
  await Effect.runPromise(Effect.scoped(Q.registerQuietPush(f.ctx)))
  check("one send hook registered", f.hooks.length === 1, f.hooks.length)
  const run = async (sessionID: string, attention = false) => {
    const event = push(sessionID, attention)
    await Effect.runPromise(f.hooks[0]!(event))
    return event.skip
  }
  check("advisor session (apexAdvisorFor): skipped", (await run("ses_adv")) === true)
  check("librarian session (apexLibrarian): skipped", (await run("ses_lib")) === true)
  check("person's session: kept", (await run("ses_work")) === false)
  check("attention notification from a helper session: kept (needs the person)", (await run("ses_adv", true)) === false)
}

console.log("\n## Push hook: older OpenCode without experimental.push is a no-op")
{
  const f = fakeCtx({ push: false })
  let threw = false
  try {
    await Effect.runPromise(Effect.scoped(Q.registerQuietPush(f.ctx)))
  } catch {
    threw = true
  }
  check("registers nothing and does not throw", !threw && f.hooks.length === 0)
}

console.log("\n## Push hook: a session lookup that fails keeps the notification")
{
  const f = fakeCtx({ getFails: true })
  await Effect.runPromise(Effect.scoped(Q.registerQuietPush(f.ctx)))
  const event = push("ses_adv")
  await Effect.runPromise(f.hooks[0]!(event))
  check("failed lookup: not skipped, no throw", event.skip === false)
}

console.log("\n## quietPass: view and archive after the pass, best-effort")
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
    await Q.quietPass(broken.ctx, "ses_lib", broken.call, true)
  } catch {
    threw = true
  }
  check("session lookup fails: no throw, no call", !threw && broken.calls.length === 0, broken.calls)
}

console.log("\n## Wiring (source code)")
{
  const advisor = readFileSync(`${APEX}/advisor.ts`, "utf8")
  check("advisor subscribes to execution.interrupted", advisor.includes(`"session.execution.interrupted"`))
  check("advisor registers the quiet push hook", advisor.includes("registerQuietPush(ctx)"))
  check("every advisor outcome ends the pass", (advisor.match(/await endAdvisorPass\(\)/g) ?? []).length >= 5, (advisor.match(/await endAdvisorPass\(\)/g) ?? []).length)
  check("librarian pass ends quiet", advisor.includes("if (isLibrarianSession(sessionID)) await quietPass("))
  const idle = readFileSync(`${APEX}/idle-compact.ts`, "utf8")
  check("idle-compact clears the dump wait on interrupted", idle.includes(`"session.execution.interrupted"`) && idle.includes("settleDumpWait(sessionID)"))
}

console.log(`\n${passed} ✓ · ${failed} ✗`)
if (failed > 0) process.exit(1)

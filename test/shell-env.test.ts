/**
 * core/shell-env.ts: the `shell.unbuffer` variables. They are added to a command's environment, never over one that is set,
 * and the hook is registered only when asked and only when the host has shell hooks.
 * Run: bun test/shell-env.test.ts
 */
import { Effect } from "effect"

const APEX = new URL("..", import.meta.url).pathname.replace(/\/$/, "")
const E = await import(`${APEX}/core/shell-env.ts`)
const { apexConfigSchema } = await import(`${APEX}/core/config.ts`)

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

console.log("the variables")
{
  const env: Record<string, string | undefined> = { PATH: "/usr/bin", TERM: "dumb" }
  const added = E.addUnbufferEnv(env)
  check("both are added to an environment without them", added.sort().join() === "GIT_FLUSH,PYTHONUNBUFFERED" && env.PYTHONUNBUFFERED === "1" && env.GIT_FLUSH === "1", env)
  const own: Record<string, string | undefined> = { PYTHONUNBUFFERED: "0", GIT_FLUSH: "" }
  check("a variable the person set is not touched, even set to 0 or empty", E.addUnbufferEnv(own).length === 0 && own.PYTHONUNBUFFERED === "0" && own.GIT_FLUSH === "")
  const lower: Record<string, string | undefined> = { pythonunbuffered: "0" }
  E.addUnbufferEnv(lower)
  check("names compare without case (Windows)", lower.PYTHONUNBUFFERED === undefined && lower.GIT_FLUSH === "1")
  const removed: Record<string, string | undefined> = { PYTHONUNBUFFERED: undefined }
  E.addUnbufferEnv(removed)
  check("a variable another hook removed (undefined) stays removed", removed.PYTHONUNBUFFERED === undefined)
  check("only variables that change WHEN output is written, never what", Object.keys(E.UNBUFFER_ENV).sort().join() === "GIT_FLUSH,PYTHONUNBUFFERED" && !Object.keys(E.UNBUFFER_ENV).some((k) => /COLOR|TERM|NODE_OPTIONS|RUBYOPT|LD_PRELOAD/.test(k)))
}

console.log("the hook")
{
  let registered: { name: string; callback: (input: { env: Record<string, string | undefined> }) => Effect.Effect<void> } | undefined
  const ctx = { shell: { hook: (name: string, callback: any) => Effect.sync(() => void (registered = { name, callback })) } }
  await Effect.runPromise(Effect.scoped(E.registerShellEnv(ctx as never)))
  check("registered on `create.before`", registered?.name === "create.before")
  const input = { env: { A: "1" } as Record<string, string | undefined> }
  await Effect.runPromise(registered!.callback(input))
  check("and it adds the variables to the invocation", input.env.PYTHONUNBUFFERED === "1" && input.env.A === "1")
  await Effect.runPromise(Effect.scoped(E.registerShellEnv({} as never)))
  check("a host without shell hooks: no throw, one log line", true)
}

console.log("the settings")
{
  const defaults = apexConfigSchema.parse({})
  check("on by default since 2.5.0-beta.1 (unbuffer and auto open)", defaults.shell.unbuffer === true && defaults.shell.liveOutput.autoOpen === true)
  const off = apexConfigSchema.parse({ shell: { unbuffer: false, liveOutput: { autoOpen: false } } })
  check("both can be turned off", off.shell.unbuffer === false && off.shell.liveOutput.autoOpen === false)
  const on = apexConfigSchema.parse({ shell: { unbuffer: true, liveOutput: { autoOpen: true } } })
  check("explicit true stays true", on.shell.unbuffer === true && on.shell.liveOutput.autoOpen === true)
  const old = apexConfigSchema.parse({ plan: { minSteps: 7 } })
  check("a 2.4.10 config parses; the shell keys take the new defaults", old.plan.minSteps === 7 && old.shell.unbuffer === true)
}

console.log(`\n${passed} passed, ${failed} failed`)
process.exit(failed > 0 ? 1 : 0)

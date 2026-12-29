/**
 * Host compatibility (core/compat.ts): apex 2.5 needs OpenCode 2.7.0 and later (one warning below it), and what a host lacks turns off only the
 * feature that needs it, with ONE log line. Capability detection (`hostHas`), version-free; module isolation
 * (`isolate`); the version floor (`compatibilityWarnings`); and the registrations
 * that look at the host (quiet pushes, extras MCP servers, the credential push probe, the automations MCP bridge)
 * against a fake ctx shaped like 2.6.0's and like an older one without those pieces. The published types of
 * @opencode/plugin are checked by scripts/typecheck-host-matrix.mjs.
 * Run: bun test/compat-host.test.ts
 */
import { Cause, Effect, Exit, Scope } from "effect"
import { compareVersions, compatibilityWarnings, featureOff, hostHas, isolate, MIN_HOST_VERSION } from "../core/compat.js"

const APEX = new URL("..", import.meta.url).pathname.replace(/\/$/, "")
const { registerQuietPush } = await import(`${APEX}/core/quiet-sessions.ts`)
const { register: registerExtras } = await import(`${APEX}/extras.ts`)
const { registerCredProbe } = await import(`${APEX}/ui.ts`)
const { apexConfigSchema } = await import(`${APEX}/core/config.ts`)
const { registerAutomationsBridge } = await import(`${APEX}/endpoints.ts`)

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

/** Log lines (pluginLog falls back to the console when no plugin context was captured, as here). */
const lines: string[] = []
const originalWarn = console.warn
console.warn = (...args: unknown[]) => void lines.push(args.map(String).join(" "))
const take = () => lines.splice(0, lines.length)

/** Runs an effect that needs a scope and returns its exit. */
const run = <A>(effect: Effect.Effect<A, never, Scope.Scope>) => Effect.runPromiseExit(Effect.scoped(effect))

console.log("[hostHas: by capability, never throws]")
{
  const ctx = { experimental: { push: { hook: () => undefined } }, mcp: { transform: () => undefined }, session: { form: null }, tool: 3 }
  check("a nested function is found", hostHas(ctx, "experimental.push.hook"))
  check("a missing last step", !hostHas({ experimental: { push: {} } }, "experimental.push.hook"))
  check("a missing middle step does not throw", !hostHas({ experimental: {} }, "experimental.push.hook"))
  check("a null step", !hostHas(ctx, "session.form.list"))
  check("a non-function value", !hostHas(ctx, "tool"))
  check("undefined ctx", !hostHas(undefined, "mcp.transform"))
  check("a top-level function", hostHas({ mcp: { transform: () => undefined } }, "mcp.transform"))
}

console.log("\n[versions]")
{
  check("2.6.0 < 2.6.4", compareVersions("2.6.0", "2.6.4") === -1)
  check("2.6.10 > 2.6.4 (numeric)", compareVersions("2.6.10", "2.6.4") === 1)
  check("a pre-release suffix is ignored", compareVersions("2.6.4-beta.1", "2.6.4") === 0)
  check("unreadable: undefined", compareVersions("dev", "2.6.4") === undefined && compareVersions(undefined, "2.6.4") === undefined)
}

console.log("\n[version floor: apex 2.5 needs OpenCode 2.7.0]")
{
  const floor = (v: string | undefined) => compatibilityWarnings(v, APEX).filter((w) => w.includes("not supported"))
  check("the floor is 2.7.0", MIN_HOST_VERSION === "2.7.0")
  check("2.6.7 gets one 'not supported' warning", floor("2.6.7").length === 1 && floor("2.6.7")[0]!.includes("needs OpenCode 2.7.0 or newer"), floor("2.6.7"))
  check("2.7.0 gets none", floor("2.7.0").length === 0)
  check("a newer host gets none", floor("2.8.1").length === 0)
  check("an unreadable version gets none", floor(undefined).length === 0 && floor("dev").length === 0)
}

console.log("\n[isolate: one failing feature does not stop the others]")
{
  take()
  const order: string[] = []
  const program: Effect.Effect<{ value: number; fallback: number }> = Effect.gen(function* () {
    yield* isolate("feature A", Effect.sync(() => void order.push("A")))
    yield* isolate("feature B", Effect.sync(() => { throw new Error("ctx.nope is not a function") }))
    const value = yield* isolate("feature C", Effect.succeed(42), 0)
    const fallback = yield* isolate("feature D", Effect.die(new Error("boom")), -1)
    yield* isolate("feature B", Effect.die(new Error("again")))
    order.push("after")
    return { value, fallback }
  })
  const exit = await Effect.runPromiseExit(program)
  check("the program completes", Exit.isSuccess(exit), exit)
  const result = Exit.isSuccess(exit) ? exit.value : undefined
  check("a success keeps its value", result?.value === 42)
  check("a failure returns the fallback", result?.fallback === -1)
  check("what ran after the failure still ran", order.join(",") === "A,after", order)
  const out = take()
  check("one line per feature (B failed twice, logged once)", out.filter((l) => l.includes("feature B is off")).length === 1 && out.length === 2, out)
  check("the line names the feature and the cause", out.some((l) => l.includes("feature B is off") && l.includes("ctx.nope is not a function")), out)

  const interrupted = await Effect.runPromiseExit(isolate("feature E", Effect.interrupt))
  check("an interruption is not swallowed", Exit.isFailure(interrupted) && Cause.hasInterruptsOnly(interrupted.cause), interrupted)
  check("and logs nothing", take().length === 0)
}

console.log("\n[featureOff: once per feature and process]")
{
  take()
  featureOff("thing X", "no ctx.x")
  featureOff("thing X", "no ctx.x")
  featureOff("thing Y", "no ctx.y")
  const out = take()
  check("two features, two lines", out.length === 2 && out[0]?.includes("thing X is off: no ctx.x") === true, out)
}

console.log("\n[a 2.6.0-shaped ctx: everything present]")
{
  take()
  const hooks: string[] = []
  const ctx: any = {
    app: { version: "2.6.0" },
    location: { directory: "/work/p" },
    experimental: { push: { hook: (name: string) => Effect.sync(() => void hooks.push(name)) } },
    mcp: { transform: () => Effect.void },
  }
  const exits = [
    await run(registerQuietPush(ctx, ["pilot"])),
    await run(registerCredProbe(ctx, new Map())),
  ]
  check("both register without error", exits.every((e) => Exit.isSuccess(e)), exits)
  check("both took a push `send` hook", hooks.join(",") === "send,send", hooks)
  check("no line logged", take().length === 0)
}

console.log("\n[a host without those pieces: each feature off, one line, no exception]")
{
  take()
  const ctx: any = { app: { version: "2.0.0" }, location: { directory: "/work/p" } }
  const exits = [
    await run(registerQuietPush(ctx, [])),
    await run(registerCredProbe(ctx, new Map())),
    await run(registerExtras(ctx, { extras: apexConfigSchema.parse({ extras: { mcp: { "ast-grep-edit": { type: "local", command: ["x"] } } } }).extras })),
    await run(registerAutomationsBridge(ctx, () => ({ baseUrl: "http://127.0.0.1:1", auth: { username: "opencode" } }) as any)),
  ]
  check("none throws", exits.every((e) => Exit.isSuccess(e)), exits.map((e) => (Exit.isFailure(e) ? String(Cause.pretty(e.cause)) : "ok")))
  const out = take()
  check("quiet pushes off, with its reason", out.some((l) => l.includes("quiet pushes") && l.includes("ctx.experimental.push")), out)
  check("the credential push probe off", out.some((l) => l.includes("credential push probe")), out)
  check("extras MCP servers off, naming what was not added", out.some((l) => l.includes("extras MCP servers") && l.includes("ctx.mcp.transform")), out)
  check("the automations MCP bridge off", out.some((l) => l.includes("automations MCP bridge")), out)
  // A second registration (another location of the same process) adds no new lines.
  await run(registerQuietPush(ctx, []))
  check("a second registration is silent", take().length === 0)
}

console.warn = originalWarn
console.log(`\n${passed} ok, ${failed} fallos`)
process.exit(failed > 0 ? 1 : 0)

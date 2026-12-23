/**
 * What must work with `modules.redact` off (2.4.3): markers in tool arguments are still restored (a marker the model
 * copies from history, or from an earlier run with the module on), no hook rewrites messages, restore.toolInput=false
 * is respected, and the text apex injects into the model's context (memory recall, plan recite, advisor) still goes
 * through an engine instead of being skipped for "no redaction engine". With no engine at all, nothing is injected.
 * Run: bun test/redact-off-module.test.ts
 */
import { mkdtempSync, readFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { Effect, Stream } from "effect"
import type { Scope } from "effect"

const TMP = mkdtempSync(join(tmpdir(), "apex-redact-off-"))
process.env.XDG_STATE_HOME = join(TMP, "state")

const APEX = new URL("..", import.meta.url).pathname.replace(/\/$/, "")
const redactMod = await import(`${APEX}/redact.ts`)
const { register, createDefaultRedactConfig } = redactMod
const { createRedactEngine } = await import(`${APEX}/core/redact.ts`)
const { resolveKey } = await import(`${APEX}/core/crypto.ts`)
const { register: registerMemory } = await import(`${APEX}/memory.ts`)
const { recallRuntime, configureRecall } = await import(`${APEX}/core/wiki-recall-hook.ts`)

let passed = 0
let failed = 0
const check = (name: string, ok: boolean, detail?: unknown) => {
  if (ok) {
    passed++
    console.log(`  ✓ ${name}`)
  } else {
    failed++
    console.log(`  ✗ ${name}`, detail ?? "")
  }
}

type Hook = (event: any) => Effect.Effect<unknown>
const makeCtx = () => {
  const toolHooks: Record<string, Hook[]> = {}
  const sessionHooks: Record<string, Hook[]> = {}
  const ctx: any = {
    location: { directory: TMP },
    tool: {
      hook: (name: string, fn: Hook) => Effect.sync(() => void (toolHooks[name] ??= []).push(fn)),
      transform: () => Effect.void,
    },
    session: { hook: (name: string, fn: Hook) => Effect.sync(() => void (sessionHooks[name] ??= []).push(fn)) },
    event: { subscribe: () => Stream.empty },
  }
  return { ctx, toolHooks, sessionHooks }
}
const run = (effect: Effect.Effect<void, never, Scope.Scope>) => Effect.runPromise(Effect.scoped(effect))

const KEY_SPEC = "made-up-key-material-for-tests"
const TOKEN = `ghp_${"a1B2c3D4e5".repeat(3)}abcdef`
const key = resolveKey(KEY_SPEC).key
const marker = createRedactEngine({
  patterns: [{ name: "github-pat", regex: /ghp_[A-Za-z0-9]{36}/, confidence: "high", source: "apex" }],
  allowlist: [], prefix: "[SECRET:", suffix: "]", key, mode: "strict",
}).redactText(`x ${TOKEN}`).slice(2)

console.log("[module off: restore only]")
{
  const { ctx, toolHooks, sessionHooks } = makeCtx()
  await run(register(ctx, { ...createDefaultRedactConfig(), key: KEY_SPEC, enabled: false }))
  check("no hook rewrites messages (no session hooks at all)", Object.keys(sessionHooks).length === 0, Object.keys(sessionHooks))
  check("a tool hook is registered", (toolHooks["execute.before"] ?? []).length === 1)
  const hook = toolHooks["execute.before"]![0]!
  const event = { input: { path: `/tmp/${marker}`, nested: [marker] } }
  await Effect.runPromise(hook(event))
  check("a marker in tool input is restored", JSON.stringify(event.input).includes(TOKEN) && !JSON.stringify(event.input).includes("[SECRET:"), event.input)
  const plain = { input: { path: "/home/x/file.txt" } }
  const same = plain.input
  await Effect.runPromise(hook(plain))
  check("no marker prefix: the input is untouched (same object)", plain.input === same)
  const fake = { input: { path: "[SECRET:github-pat:AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA]" } }
  await Effect.runPromise(hook(fake))
  check("a marker we did not make stays as it is", fake.input.path.startsWith("[SECRET:"))
  await Effect.runPromise(hook({ input: undefined }))
  check("undefined input does not throw", true)
}

console.log("[module off: restore.toolInput=false]")
{
  const { ctx, toolHooks } = makeCtx()
  await run(register(ctx, { ...createDefaultRedactConfig(), key: KEY_SPEC, enabled: false, restore: { toolInput: false } }))
  check("no tool hook", (toolHooks["execute.before"] ?? []).length === 0)
}

console.log("[module on: restore still works and respects the flag]")
{
  const { ctx, toolHooks, sessionHooks } = makeCtx()
  await run(register(ctx, { ...createDefaultRedactConfig(), key: KEY_SPEC, enabled: true }))
  check("module on registers the context hook", (sessionHooks.context ?? []).length === 1)
  const event = { input: { a: marker } }
  await Effect.runPromise(toolHooks["execute.before"]![0]!(event))
  check("restored", JSON.stringify(event.input).includes(TOKEN))
  const off = makeCtx()
  await run(register(off.ctx, { ...createDefaultRedactConfig(), key: KEY_SPEC, enabled: true, restore: { toolInput: false } }))
  check("toolInput=false: no tool hook", (off.toolHooks["execute.before"] ?? []).length === 0)
}

console.log("[outbound redactor: independent of the module]")
{
  const { ctx } = makeCtx()
  await run(register(ctx, { ...createDefaultRedactConfig(), key: KEY_SPEC, enabled: false, mode: "warn" }))
  const out = redactMod.outboundRedact?.(`Use ${TOKEN} to push.`) ?? ""
  check("module off: the token is masked", !out.includes(TOKEN) && out.includes("[SECRET:"), out)
  check("always strict, even with mode warn", !out.includes(TOKEN))
  const on = makeCtx()
  await run(register(on.ctx, { ...createDefaultRedactConfig(), key: KEY_SPEC, enabled: true }))
  check("module on: the token is masked", !(redactMod.outboundRedact?.(`Use ${TOKEN}`) ?? TOKEN).includes(TOKEN))
}

console.log("[memory recall uses it with the module off]")
{
  const { ctx } = makeCtx()
  await run(register(ctx, { ...createDefaultRedactConfig(), key: KEY_SPEC, enabled: false }))
  const memory = makeCtx()
  await run(registerMemory(memory.ctx, { wikiDir: join(TMP, "wiki"), recall: { enabled: true, maxItems: 3, maxChars: 1200, maxSessionChars: 8000, sessions: "root" } }))
  const redact = recallRuntime()?.redact
  const text = redact?.(`push with ${TOKEN}`)
  check("the recall runtime has a working redactor", typeof text === "string" && !text.includes(TOKEN) && text.includes("[SECRET:"), text)
  configureRecall(undefined)
}

console.log("[advisor wiring (source)]")
{
  const advisor = readFileSync(join(APEX, "advisor.ts"), "utf8")
  check("advisor reads outboundRedact, not redactHandler", advisor.includes("outboundRedact") && !advisor.includes("redactHandler"))
}

console.log(`\n${passed} ok, ${failed} fallos`)
if (failed > 0) process.exit(1)

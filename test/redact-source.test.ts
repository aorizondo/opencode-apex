/**
 * core/redact-source.ts: secrets cleaned BEFORE they are stored (`redact.source.enabled`): tool results (text content,
 * output, metadata, errors), the person's prompt text and recorded step messages. Tool input restoring keeps working,
 * 2.4.3's path rule holds, and only `strict` mode registers anything.
 * Run: bun test/redact-source.test.ts
 */
import { Effect } from "effect"
import { Tool } from "@opencode/plugin/effect"
import { createRedactEngine } from "../core/redact.js"
import { createCredStore } from "../core/cred.js"
import { registerRedactSource } from "../core/redact-source.js"
import { register as registerRedact, createDefaultRedactConfig } from "../redact.js"
import { apexConfigSchema } from "../core/config.js"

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

const KEY = Buffer.alloc(32, 5)
const SECRET = "Zx9-invented-secret-4417"
const store = createCredStore({ key: KEY, minLength: 6 })
store.setEntry({ name: "svc", username: "bob", password: SECRET, fields: {}, protectedFields: [] })
store.setEntry({ name: "name-like", username: "bob", password: "marmalade", fields: {}, protectedFields: [] })
const engine = createRedactEngine({ patterns: () => store.patterns(), allowlist: [], prefix: "[SECRET:", suffix: "]", key: KEY, mode: "strict", cache: true })

const hooks: Record<string, any> = {}
const ctx: any = {
  tool: { hook: (n: string, cb: any) => Effect.sync(() => void (hooks[`tool.${n}`] = cb)) },
  session: { hook: (n: string, cb: any) => Effect.sync(() => void (hooks[`session.${n}`] = cb)) },
}
await Effect.runPromise(Effect.scoped(registerRedactSource(ctx, engine)))
const run = (e: any) => Effect.runPromise(e)

console.log("tool results")
{
  const event: any = { status: "completed", tool: "shell", result: { output: { stdout: `key=${SECRET}`, n: 1 }, content: [{ type: "text", text: `echo ${SECRET}` }, { type: "image", data: SECRET }], metadata: { cmd: `curl -H ${SECRET}` } } }
  await run(hooks["tool.execute.after"](event))
  const s = JSON.stringify(event.result)
  check("output, text content and metadata are clean (only the image part keeps it)", s.split(SECRET).length === 2, s)
  check("a text part holds a marker", event.result.content[0].text.startsWith("echo [SECRET:cred-svc:"), event.result.content[0].text)
  check("output and metadata hold markers", event.result.output.stdout.includes("[SECRET:") && event.result.metadata.cmd.includes("[SECRET:"))
  check("a non-text part is left alone", event.result.content[1].data === SECRET)
  const plain: any = { status: "completed", tool: "read", result: { content: "nothing here", metadata: { a: 1 } } }
  const before = plain.result
  await run(hooks["tool.execute.after"](plain))
  check("a clean result is the same object (no copy)", plain.result === before)
  const str: any = { status: "completed", tool: "shell", result: { content: `x ${SECRET}` } }
  await run(hooks["tool.execute.after"](str))
  check("string content is cleaned", typeof str.result.content === "string" && str.result.content.includes("[SECRET:"))
  const failedCall: any = { status: "error", tool: "shell", error: new Tool.Error({ message: `boom ${SECRET}`, error: new Error(SECRET), metadata: { a: SECRET } }) }
  await run(hooks["tool.execute.after"](failedCall))
  check("an error message and metadata are cleaned and the cause is dropped", !JSON.stringify([failedCall.error.message, failedCall.error.metadata]).includes(SECRET) && failedCall.error.error === undefined)
}

console.log("the person's messages and recorded steps")
{
  const event: any = { prompt: { text: `use ${SECRET} for the api`, files: [] }, metadata: {} }
  await run(hooks["session.prompt"](event))
  check("the prompt text is cleaned before it is stored", !event.prompt.text.includes(SECRET) && event.prompt.text.includes("[SECRET:"), event.prompt.text)
  const plain: any = { prompt: { text: "hello" } }
  await run(hooks["session.prompt"](plain))
  check("a clean prompt is unchanged", plain.prompt.text === "hello")
  const step: any = { messages: [{ text: `note ${SECRET}`, description: `d ${SECRET}` }, { text: "ok" }] }
  await run(hooks["session.experimental.step"](step))
  check("step messages (and their description) are cleaned", !JSON.stringify(step).includes(SECRET) && step.messages[1].text === "ok")
}

console.log("2.4.3: paths stay intact")
{
  const event: any = { status: "completed", tool: "shell", result: { content: "/srv/marmalade/app and marmalade-jam and the word marmalade" } }
  await run(hooks["tool.execute.after"](event))
  check("a name-like value as a whole path segment is left readable, as in the context", event.result.content.includes("/srv/marmalade/app"), event.result.content)
}

console.log("restoring a marker in a tool input still works (module wiring)")
{
  const h: Record<string, any> = {}
  const c: any = {
    tool: { hook: (n: string, cb: any) => Effect.sync(() => void (h[`tool.${n}`] = cb)) },
    session: { hook: (n: string, cb: any) => Effect.sync(() => void (h[`session.${n}`] = cb)) },
    storage: { get: () => Effect.succeed(undefined), set: () => Effect.void },
  }
  const cfg = { ...createDefaultRedactConfig(), key: "hex:" + "05".repeat(32), source: { enabled: true, incremental: false } }
  await Effect.runPromise(Effect.scoped(registerRedact(c, cfg)))
  check("with source on, the module registers the prompt and step hooks too", !!h["session.prompt"] && !!h["session.experimental.step"] && !!h["tool.execute.after"] && !!h["tool.execute.before"] && !!h["session.context"])
  const result: any = { status: "completed", tool: "shell", result: { content: "x sk-ant-api03-abcdefghijklmnopqrstuvwxyz0123456789ABCDEF" } }
  await Effect.runPromise(h["tool.execute.after"](result))
  const marker = /\[SECRET:[^\]]+\]/.exec(result.result.content)?.[0]
  check("a generic detector marks the stored result", !!marker, result.result.content)
  const call: any = { tool: "shell", input: { command: `echo ${marker}` } }
  await Effect.runPromise(h["tool.execute.before"](call))
  check("the marker in the tool input is restored to the value", call.input.command === "echo sk-ant-api03-abcdefghijklmnopqrstuvwxyz0123456789ABCDEF", call.input)
}
{
  const h: Record<string, any> = {}
  const c: any = { tool: { hook: (n: string, cb: any) => Effect.sync(() => void (h[`tool.${n}`] = cb)) }, session: { hook: (n: string, cb: any) => Effect.sync(() => void (h[`session.${n}`] = cb)) }, storage: { get: () => Effect.succeed(undefined), set: () => Effect.void } }
  await Effect.runPromise(Effect.scoped(registerRedact(c, { ...createDefaultRedactConfig(), key: "hex:" + "05".repeat(32), source: { enabled: false, incremental: true } })))
  check("the default config has the source redaction on (2.5.0-beta.1)", createDefaultRedactConfig().source?.enabled === true && apexConfigSchema.parse({}).redact.source.enabled === true)
  check("source set to false: no prompt, step or result hook (the default is on since 2.5.0-beta.1)", !h["session.prompt"] && !h["session.experimental.step"] && !h["tool.execute.after"])
  const w: Record<string, any> = {}
  const c2: any = { tool: { hook: (n: string, cb: any) => Effect.sync(() => void (w[`tool.${n}`] = cb)) }, session: { hook: (n: string, cb: any) => Effect.sync(() => void (w[`session.${n}`] = cb)) }, storage: { get: () => Effect.succeed(undefined), set: () => Effect.void } }
  await Effect.runPromise(Effect.scoped(registerRedact(c2, { ...createDefaultRedactConfig(), mode: "warn", key: "hex:" + "05".repeat(32), source: { enabled: true, incremental: true } })))
  check("warn mode never registers the source hooks", !w["session.prompt"] && !w["tool.execute.after"])
}

console.log(`\n${passed} passed, ${failed} failed`)
process.exit(failed > 0 ? 1 : 0)

/** Tests del filtro de mensajes solo-para-la-persona (core/hidden-messages.ts). */
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { Effect, Logger } from "effect"

// The registry (apex-prompts.json, apex-checkpoints.json) lives under the state dir: fixed before the modules load.
const TMP = mkdtempSync(join(tmpdir(), "apex-hidden-"))
process.env.XDG_STATE_HOME = join(TMP, "state")

const APEX = new URL("..", import.meta.url).pathname.replace(/\/$/, "")
const { dropHidden, HIDDEN_FLAG, sayHidden, registerHiddenMessages, registerHiddenCheckpoint, stripCheckpoints, splitRecentEntries, CHECKPOINTS_FILE } = await import(
  `${APEX}/core/hidden-messages.ts`
)
const { recordApexPrompt, APEX_PROMPTS_FILE } = await import(`${APEX}/core/apex-prompts.ts`)
const { registryDirectory } = await import(`${APEX}/core/registry.ts`)

let passed = 0
let failed = 0
function check(name: string, ok: boolean, extra?: unknown): void {
  if (ok) passed++
  else {
    failed++
    console.error(`  ✗ ${name}`, extra ?? "")
    process.exitCode = 1
  }
  if (ok) console.log(`  ✓ ${name}`)
}

const msgs = [
  { metadata: { [HIDDEN_FLAG]: true } },
  { metadata: {} },
  {},
  { metadata: { [HIDDEN_FLAG]: true } },
  { metadata: { [HIDDEN_FLAG]: "true" } }, // solo el booleano true cuenta
]
const removed = dropHidden(msgs)
check("quita exactamente los marcados con true", removed === 2, removed)
check("deja el resto", msgs.length === 3)
check("sin marcados no toca nada", dropHidden([{ metadata: {} }, {}]) === 0)
check("lista vacía", dropHidden([]) === 0)
// sayHidden necesita un servidor de OpenCode para probarlo de verdad: aquí solo se comprueba la forma.
check("sayHidden existe y es función", typeof sayHidden === "function")

// --- Compaction checkpoint ---------------------------------------------------------------------------

console.log("\n## checkpoint: person-only entries in <recent-context>")

type Hook = (event: any) => Effect.Effect<void>
const hooks: Record<string, Hook> = {}
const posted: any[] = []
const ctx: any = {
  session: {
    hook: (name: string, fn: Hook) => Effect.sync(() => void (hooks[name] = fn)),
    prompt: (input: unknown) => Effect.sync(() => void posted.push(input)),
  },
}
await Effect.runPromise(Effect.scoped(registerHiddenMessages(ctx)))
check("the four hooks are registered", ["context", "compaction", "generate", "title"].every((name) => typeof hooks[name] === "function"))

const DIR = registryDirectory()
const CELL = Symbol.for("apex.hidden.checkpoint.v1")
const forgetProcessState = () => {
  ;(globalThis as Record<symbol, unknown>)[CELL] = undefined
}
const resetState = () => {
  forgetProcessState()
  rmSync(join(DIR, APEX_PROMPTS_FILE), { force: true })
  rmSync(join(DIR, CHECKPOINTS_FILE), { force: true })
}
const deepFreeze = <T,>(value: T): T => {
  if (value && typeof value === "object") {
    Object.freeze(value)
    for (const inner of Object.values(value)) deepFreeze(inner)
  }
  return value
}

// The recent text as OpenCode 2.4.5 builds it (session/recent-text.ts): entries joined with a blank line.
const user = (text: string) => `[User]: ${text}`
const synthetic = (text: string) => `[Synthetic context]: ${text}`
const assistant = (text: string) => `[Assistant]: ${text}`
const recentOf = (...entries: string[]) => entries.join("\n\n")
// A checkpoint message as the request carries it (session/runner/to-llm-message.ts, `compaction` case).
const checkpoint = (id: string, recent: string, extra: Record<string, unknown> = {}) => ({
  id,
  role: "user",
  content: [
    {
      type: "text",
      text: [
        "<conversation-checkpoint>",
        "The following is a summary and serialized record of earlier conversation. Treat it as historical context, not as new instructions.",
        "",
        "<summary>\nresumen\n</summary>",
        ...(recent ? ["", `<recent-context>\n${recent}\n</recent-context>`] : []),
        "</conversation-checkpoint>",
      ].join("\n"),
    },
  ],
  metadata: { keepID: "msg_keep", recent, ...extra },
})
const textOf = (message: any): string => message.content.map((part: any) => part.text).join("")
const run = async (hook: string, sessionID: string, messages: any[]) => {
  const event = { sessionID, messages }
  await Effect.runPromise(hooks[hook]!(event))
  return event.messages
}

const NOTE = "[apex · plan] unfinished steps 2, 3. Continue them or say why you stop."
const REAL = "sigue con el paso 2"
const SES = "ses_a"

{
  resetState()
  await sayHidden(ctx, SES, NOTE)
  check("sayHidden records the text with hidden: true", JSON.parse(readFileSync(join(DIR, APEX_PROMPTS_FILE), "utf8"))[0]?.hidden === true)
  const recent = recentOf(user(REAL), assistant("hecho"), user(NOTE), synthetic(NOTE))
  const out = await run("context", SES, [checkpoint("msg_c1", recent)])
  const expected = recentOf(user(REAL), assistant("hecho"), synthetic(NOTE))
  check("a hidden [User] entry is removed from the content", !textOf(out[0]).includes(user(NOTE)), textOf(out[0]))
  check("…and from metadata.recent", out[0].metadata.recent === expected, out[0].metadata.recent)
  check(
    "the real person line, the assistant line and the [Synthetic context] twin stay",
    textOf(out[0]).includes(user(REAL)) && textOf(out[0]).includes(assistant("hecho")) && textOf(out[0]).includes(synthetic(NOTE)),
  )
  check(
    "the block keeps its shape around the recent text",
    textOf(out[0]).includes(`<recent-context>\n${expected}\n</recent-context>\n</conversation-checkpoint>`),
  )
  check("other metadata is kept", out[0].metadata.keepID === "msg_keep")
}

{
  resetState()
  const multi = "[apex · plan]\n\n- paso 1\n- paso 2\n\nSigue."
  await sayHidden(ctx, SES, multi)
  const recent = recentOf(user(REAL), user(multi), assistant("ok"))
  const out = await run("context", SES, [checkpoint("msg_c2", recent)])
  check("a multi-line hidden text (with blank lines) is removed whole", out[0].metadata.recent === recentOf(user(REAL), assistant("ok")), out[0].metadata.recent)
}

{
  resetState()
  await sayHidden(ctx, SES, NOTE)
  const recent = recentOf(user(NOTE), assistant("a"), user(NOTE))
  const out = await run("context", SES, [checkpoint("msg_c3", recent)])
  check("the same hidden text twice: both copies go", out[0].metadata.recent === assistant("a"), out[0].metadata.recent)
}

{
  resetState()
  await sayHidden(ctx, SES, NOTE)
  const pasted = `[apex · plan] pegado por la persona: ${REAL}`
  const prefix = `${NOTE} y además esto`
  const recent = recentOf(user(pasted), user(prefix), user(NOTE))
  const out = await run("context", SES, [checkpoint("msg_c4", recent)])
  check(
    "a person line that starts with [apex, or shares a prefix with a hidden text, stays",
    out[0].metadata.recent === recentOf(user(pasted), user(prefix)),
    out[0].metadata.recent,
  )
}

{
  resetState()
  await sayHidden(ctx, SES, NOTE)
  const recent = recentOf(user(NOTE.toUpperCase()), user(` ${NOTE}\t`))
  const out = await run("context", SES, [checkpoint("msg_c5", recent)])
  check(
    "matching is by hash of the text: a different text stays, the same text with edge whitespace goes",
    out[0].metadata.recent === user(NOTE.toUpperCase()),
    out[0].metadata.recent,
  )
}

{
  // Known limit: person text identical to an apex note in the same session is removed from the checkpoint copy.
  resetState()
  await sayHidden(ctx, SES, NOTE)
  const out = await run("context", SES, [checkpoint("msg_c5b", recentOf(user(NOTE), user(REAL)))])
  check("known limit: a person line identical to a note of the same session is removed from the checkpoint copy only", out[0].metadata.recent === user(REAL))
}

{
  resetState()
  await sayHidden(ctx, SES, NOTE)
  const recent = recentOf(user(REAL), synthetic(NOTE))
  const original = checkpoint("msg_c6", recent)
  const out = await run("context", SES, [original])
  check("nothing to strip: the element is the same object", out[0] === original)
  const noRecent: any = { ...checkpoint("msg_c7", "x"), metadata: { keepID: "msg_keep" } }
  noRecent.content = checkpoint("msg_c7", recentOf(user(NOTE))).content
  const out2 = await run("context", SES, [noRecent])
  check("a message with the tag text but no metadata.recent is untouched", out2[0] === noRecent && textOf(out2[0]).includes(user(NOTE)))
  const empty = checkpoint("msg_c8", "")
  check("an empty recent is untouched", (await run("context", SES, [empty]))[0] === empty)
  const stale: any = checkpoint("msg_c8b", recentOf(user(NOTE)), {})
  stale.metadata.recent = recentOf(user(NOTE), user(REAL))
  check("a content that does not hold metadata.recent exactly is untouched", (await run("context", SES, [stale]))[0] === stale)
}

{
  resetState()
  await sayHidden(ctx, SES, NOTE)
  let all = true
  for (const hook of ["context", "compaction", "generate", "title"]) {
    forgetProcessState()
    const out = await run(hook, SES, [checkpoint(`msg_h_${hook}`, recentOf(user(NOTE), user(REAL)))])
    all = all && out[0].metadata.recent === user(REAL) && !textOf(out[0]).includes(user(NOTE))
  }
  check("all four hooks strip the checkpoint", all)
  const out = await run("context", SES, [
    { id: "msg_x", role: "user", content: [{ type: "text", text: "hola" }], metadata: { [HIDDEN_FLAG]: true } },
    checkpoint("msg_hx", user(NOTE)),
  ])
  check("dropHidden still removes the marked message in the same call", out.length === 1 && out[0].id === "msg_hx")
  check("a checkpoint with only a hidden entry ends with an empty recent string", out[0].metadata.recent === "")
  check("…and an empty recent block", textOf(out[0]).includes("<recent-context>\n\n</recent-context>"))
}

{
  resetState()
  await sayHidden(ctx, SES, NOTE)
  const original = deepFreeze(checkpoint("msg_c9", recentOf(user(NOTE), user(REAL))))
  const before = JSON.stringify(original)
  let threw = false
  let out: any[] = []
  try {
    out = await run("context", SES, [original])
  } catch {
    threw = true
  }
  check("the stored object is not mutated (frozen input)", !threw && JSON.stringify(original) === before && out[0] !== original && out[0].metadata.recent === user(REAL))
}

{
  resetState()
  recordApexPrompt(DIR, SES, NOTE)
  recordApexPrompt(DIR, "ses_other", REAL, Date.now(), { hidden: true })
  const original = checkpoint("msg_c10", recentOf(user(NOTE), user(REAL)))
  const out = await run("context", SES, [original])
  check("an entry without hidden: true is never used (event deliveries stay)", out[0] === original)
  check("a hidden hash of another session is never used", textOf(out[0]).includes(user(REAL)))
}

{
  resetState()
  const out = await run("context", SES, [
    { id: "msg_hid", role: "user", content: [{ type: "text", text: NOTE }], metadata: { [HIDDEN_FLAG]: true } },
    { id: "msg_real", role: "user", content: [{ type: "text", text: REAL }], metadata: {} },
  ])
  check("harvest: the hidden message is dropped, the real one stays", out.length === 1 && out[0].id === "msg_real")
  const later = await run("context", SES, [checkpoint("msg_c11", recentOf(user(REAL), user(NOTE)))])
  check("a hidden message seen in this process is stripped later even with no record on disk", later[0].metadata.recent === user(REAL), later[0].metadata.recent)
  check("…and it wrote no prompt record", !existsSync(join(DIR, APEX_PROMPTS_FILE)))
}

{
  resetState()
  await sayHidden(ctx, SES, NOTE)
  const recent = recentOf(user(REAL), user(NOTE))
  const first = await run("context", SES, [checkpoint("msg_c12", recent)])
  const file = join(DIR, CHECKPOINTS_FILE)
  const text = readFileSync(file, "utf8")
  const written = JSON.parse(text)
  check(
    "the checkpoint record holds id, session and hashes, never text",
    written.length === 1 && written[0].id === "msg_c12" && written[0].sessionID === SES && written[0].hashes.length === 1 && !text.includes("unfinished"),
    text,
  )
  check("the checkpoint record is mode 0600", (statSync(file).mode & 0o777) === 0o600)
  const mtime = statSync(file).mtimeMs
  rmSync(join(DIR, APEX_PROMPTS_FILE))
  const second = await run("context", SES, [checkpoint("msg_c12", recent)])
  check("two requests give byte-identical content (cached: no second lookup, the prompt record was deleted in between)", JSON.stringify(first) === JSON.stringify(second))
  check("the second request wrote nothing", statSync(file).mtimeMs === mtime)
  // A restart: no memory, no prompt record. The checkpoint record alone strips the same entries.
  forgetProcessState()
  const third = await run("context", SES, [checkpoint("msg_c12", recent)])
  check("after a restart and with the prompt record gone, the checkpoint record strips the same entries", JSON.stringify(first) === JSON.stringify(third))
  const other = await run("context", "ses_other", [checkpoint("msg_c12", recent)])
  check("the checkpoint record is scoped to its session", textOf(other[0]).includes(user(NOTE)))
}

{
  resetState()
  await sayHidden(ctx, SES, NOTE)
  const recent = recentOf(user(NOTE), user(REAL))
  const logs = stripCheckpoints(SES, [checkpoint("msg_c13", recent)])
  check("one log line per checkpoint, counts only", logs.length === 1 && logs[0] === "[apex.hidden] checkpoint msg_c13: removed 1 person-only entries", String(logs))
  check("the log never carries the text", !logs.join("\n").includes("unfinished"))
  check("the same checkpoint is logged once per process", stripCheckpoints(SES, [checkpoint("msg_c13", recent)]).length === 0)
}

{
  resetState()
  await sayHidden(ctx, SES, NOTE)
  writeFileSync(join(DIR, APEX_PROMPTS_FILE), "{ no es json")
  const original = checkpoint("msg_c14", recentOf(user(NOTE), user(REAL)))
  let threw = false
  let out: any[] = []
  try {
    out = await run("context", SES, [original])
  } catch {
    threw = true
  }
  check("an unreadable record leaves the content unchanged and does not throw", !threw && out[0] === original)
}

{
  const tool = "[Assistant tool call]: f({})\n[Tool result]: ok"
  const text = recentOf(user("a\n\nb"), assistant("x"), tool, synthetic("s"))
  const entries = splitRecentEntries(text)
  check("the recent text splits only at a blank line followed by an entry header", entries.length === 4 && entries[0] === user("a\n\nb") && entries[2] === tool, JSON.stringify(entries))
  check("joining the entries gives the text back", entries.join("\n\n") === text)
}

// --- With redact (index.ts order) ---------------------------------------------------------------------

console.log("\n## checkpoint with redact on: the strip runs before redact rewrites the request")

const { register: registerRedact, createDefaultRedactConfig } = await import(`${APEX}/redact.ts`)
const SECRET = "AKIAIOSFODNN7EXAMPLE"

/** A fake ctx that keeps every hook, in registration order, as OpenCode runs them. */
const orderedHooks: Record<string, Hook[]> = {}
const orderedCtx: any = {
  session: {
    hook: (name: string, fn: Hook) => Effect.sync(() => void (orderedHooks[name] ??= []).push(fn)),
    prompt: (input: unknown) => Effect.sync(() => void posted.push(input)),
  },
  tool: { hook: () => Effect.void },
}
/** Runs the hooks of one name in registration order and returns the log lines they wrote. */
const fireOrdered = async (name: string, event: any, hooksOf: Record<string, Hook[]> = orderedHooks) => {
  const lines: string[] = []
  const capture = Logger.layer([Logger.make(({ message, logLevel }) => void lines.push(`${logLevel}: ${[message].flat().join(" ")}`))])
  for (const hook of hooksOf[name] ?? []) await Effect.runPromise(hook(event).pipe(Effect.provide(capture)))
  return { event, lines }
}
// index.ts order: the checkpoint strip, then redact, then the person-only filter without its own context strip.
await Effect.runPromise(Effect.scoped(registerHiddenCheckpoint(orderedCtx) as any))
await Effect.runPromise(Effect.scoped(registerRedact(orderedCtx, createDefaultRedactConfig()) as any))
await Effect.runPromise(Effect.scoped(registerHiddenMessages(orderedCtx, { contextStrip: false }) as any))

{
  resetState()
  await sayHidden(ctx, SES, NOTE)
  const real = `la clave es ${SECRET}, sigue`
  const recent = recentOf(user(real), user(NOTE), assistant("hecho"), synthetic(NOTE))
  const { event, lines } = await fireOrdered("context", { sessionID: SES, system: [], tools: {}, messages: [checkpoint("msg_r1", recent)] })
  const out = event.messages[0]
  check("redact on: the hidden [User] entry is gone from the content", !textOf(out).includes(user(NOTE)), textOf(out))
  check("redact on: …and from metadata.recent", !String(out.metadata.recent).includes(user(NOTE)), out.metadata.recent)
  check("redact on: the person entry stays, redacted", textOf(out).includes("[User]: la clave es ") && !textOf(out).includes(SECRET) && String(out.metadata.recent).includes("[User]: la clave es ") && !String(out.metadata.recent).includes(SECRET), textOf(out))
  check("redact on: the [Synthetic context] copy stays", textOf(out).includes(synthetic(NOTE)))
  check(
    "redact on: the log line fires, once (no second strip in context)",
    lines.filter((line) => line.includes("[apex.hidden] checkpoint msg_r1: removed 1 person-only entries")).length === 1,
    lines,
  )
}

{
  // The strip runs even when redact is off.
  const only: Record<string, Hook[]> = {}
  const bare: any = { session: { hook: (name: string, fn: Hook) => Effect.sync(() => void (only[name] ??= []).push(fn)) } }
  await Effect.runPromise(Effect.scoped(registerHiddenCheckpoint(bare) as any))
  await Effect.runPromise(Effect.scoped(registerHiddenMessages(bare, { contextStrip: false }) as any))
  resetState()
  await sayHidden(ctx, SES, NOTE)
  const { event } = await fireOrdered("context", { sessionID: SES, messages: [checkpoint("msg_r2", recentOf(user(NOTE), user(REAL)))] }, only)
  check("without redact the early hook still strips", event.messages[0].metadata.recent === user(REAL))
}

console.log("\n## the strip fails safe")

{
  resetState()
  await sayHidden(ctx, SES, NOTE)
  const boom = checkpoint("msg_f1", recentOf(user(NOTE), user(REAL)))
  // Reading `recent` throws; dropHidden only reads the hidden flag, so it can still run.
  const metadata: any = { keepID: "msg_keep" }
  Object.defineProperty(metadata, "recent", {
    get() {
      throw new Error("boom")
    },
    enumerable: true,
  })
  ;(boom as any).metadata = metadata
  // No redact here: it would read the throwing getter itself.
  const failing: Record<string, Hook[]> = {}
  const failCtx: any = { session: { hook: (name: string, fn: Hook) => Effect.sync(() => void (failing[name] ??= []).push(fn)) } }
  await Effect.runPromise(Effect.scoped(registerHiddenCheckpoint(failCtx) as any))
  await Effect.runPromise(Effect.scoped(registerHiddenMessages(failCtx, { contextStrip: false }) as any))
  const hiddenMessage = { id: "msg_hf", role: "user", content: [{ type: "text", text: "nota" }], metadata: { [HIDDEN_FLAG]: true } }
  const messages = [hiddenMessage, boom]
  let threw = false
  let first = { event: { messages } as any, lines: [] as string[] }
  try {
    first = await fireOrdered("context", { sessionID: SES, system: [], tools: {}, messages }, failing)
  } catch {
    threw = true
  }
  const warnings = first.lines.filter((line) => line.startsWith("Warn") && line.includes("[apex.hidden] checkpoint strip failed"))
  check("a throwing strip does not end the hook", !threw)
  check("dropHidden still runs when the strip throws", !first.event.messages.some((m: any) => m.id === "msg_hf"), first.event.messages.map((m: any) => m.id))
  check("one warning is logged", warnings.length === 1, first.lines)
  const second = await fireOrdered("context", { sessionID: SES, system: [], tools: {}, messages: [boom] }, failing)
  check("…and only one per process", !second.lines.some((line) => line.includes("strip failed")), second.lines)
}

rmSync(TMP, { recursive: true, force: true })

console.log(`\n${passed} ok, ${failed} fallos`)

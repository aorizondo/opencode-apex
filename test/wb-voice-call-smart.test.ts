/**
 * 2.4.37: the call's butler made smarter — one natural yes settles a held order (decided by code), hang-up heard
 * through a mangled transcript, no refusals of what a session could try, model changes read back, short answers, and a voice
 * model whose conversation stays short with a filler that does not talk over the butler. Invented data only.
 * Run: bun test/wb-voice-call-smart.test.ts
 */
import { createButler, type ButlerServer } from "../core/voice-call-butler.js"
import { createCallManager, FRAME_BYTES, type CallAudio, type CallDeps, type SocketHandlers } from "../daemon/call"
import { BUTLER_NOTE, butlerPrompt, editDistance, hangUpOf, isNo, isYes, REFUSAL, reviewQuestion, shortSay } from "../core/voice/butler.js"
import type { CallTarget } from "../core/voice/call-config"

let pass = 0
let fail = 0
const check = (name: string, ok: boolean, extra?: unknown) => {
  if (ok) pass++
  else {
    fail++
    console.log(`  ✗ ${name}`, extra ?? "")
  }
}

console.log("yes and no")
for (const w of ["Sí", "sí, la confirmo", "Lo confirmo.", "dale", "procede", "Procede.", "ok", "adelante", "vale", "claro que sí", "yes please", "go ahead", "proceed", "confirmed", "por supuesto", "venga", "sii"]) check(`yes: ${w}`, isYes(w))
for (const w of ["no", "no lo confirmo", "no procedas", "espera", "¿qué es eso?", "sigue", "siguiente", "sin", "", "ni idea", "mira en mi correo si tengo alguna contraseña caducada", "si quieres otra cosa dímelo", "¿sí?"]) check(`not a yes: ${w}`, !isYes(w))
for (const w of ["Sei", "se", "ci", "bale", "dali"]) check(`after a question, a mishearing of yes: ${w}`, isYes(w, true) && !isYes(w))
for (const w of ["no", "sin", "ver", "borra", "algo así", "mensajes"]) check(`after a question, still not a yes: ${w}`, !isYes(w, true))
check("no is no", isNo("no, déjalo") && isNo("espera") && !isNo("sí, dale"))
check("editDistance", editDistance("welga", "cuelga") === 2 && editDistance("a", "a") === 0)

console.log("hanging up")
for (const w of ["Cuelga la llamada", "cuelga", "Welga. La llamada.", "colga la llamada", "colgar", "hasta luego", "Adiós", "hang up", "corta la llamada", "huelga la llamada", "bye", "ya, cuelga por favor", "termina la llamada"]) check(`sure: ${w}`, hangUpOf(w) === "sure", hangUpOf(w))
for (const w of ["cuál de la llamada", "¿cómo que la llamada?", "la llamada"]) check(`maybe: ${w}`, hangUpOf(w) === "maybe", hangUpOf(w))
for (const w of ["revisa la huelga de transportes que hubo ayer en el repositorio de datos", "pasa los tests de la api", "¿qué hora es?", "borra la carpeta de backups", "hola", ""]) check(`not hang-up: ${w}`, hangUpOf(w) === null, hangUpOf(w))

/** A server whose model answers what the test queued. */
function rig(replies: Array<string | null>, over: Partial<ButlerServer> = {}) {
  const log: string[] = []
  const prompts: string[] = []
  let messages: unknown[] = []
  let clock = 0
  const server: ButlerServer = {
    open: async () => "butler",
    prompt: async (_id, text) => {
      prompts.push(text)
      const reply = replies.shift()
      messages = [{ type: "user", text }, ...(reply ? [{ type: "assistant", content: [{ type: "text", text: reply }] }, { type: "idle" }] : [])]
      return true
    },
    messages: async (id) => (id === "butler" ? messages : [{ type: "user", text: "seguimos con la tienda" }]),
    info: async (id) => (id === "nope" ? null : { title: `T ${id}`, directory: "/" }),
    permissions: async () => [],
    questions: async () => [],
    allow: async () => true,
    answer: async () => true,
    create: async () => "new1",
    setModel: async (s, m) => (log.push(`model:${s}:${m}`), true),
    models: async (q) => ["acp/haiku", "acp/opus"].filter((m) => m.includes(q)),
    sessions: async () => [],
    stop: async () => true,
    active: async () => new Set<string>(),
    remove: async () => undefined,
    ...over,
  }
  const butler = createButler({ server, now: () => clock, sleep: async (ms) => void (clock += ms) }, { sessionID: "ses_1", directory: "/" }, "es")
  return { butler, log, prompts }
}
const OPEN = '{"say":""}'
const sent = (out: { sent: readonly unknown[] } | null): number => out?.sent.length ?? -1

console.log("a held order that only reads: one yes, decided by code")
{
  // The words carry "credenciales" (a risk by words), though the order only reads what the person asked for.
  const READ = '{"say":"Se lo pido a una sesión.","do":[{"type":"send","text":"Revisa mis mensajes sin leer; si falta alguna credencial dímelo"}]}'
  const ASK = '{"say":"Eso toca credenciales. ¿Lo confirmas?"}'
  const reviews: Array<{ asked?: readonly string[]; yes?: boolean }> = []
  const review = async (_s: string, o: { asked?: readonly string[]; yes?: boolean }) => (reviews.push(o), { ok: false, reason: "reads private data" })
  for (const yes of ["Lo confirmo.", "Sí, la confirmo", "dale", "procede", "Adelante"]) {
    reviews.length = 0
    const r = rig([OPEN, READ, ASK], { review })
    const first = await r.butler.turn("avísame de mis mensajes sin leer", "")
    check("held with one question", sent(first) === 0 && first?.say.includes("¿Lo confirmas?") === true, first)
    check("the advisor was told what the person asked, in their words", reviews[0]?.asked?.[0] === "avísame de mis mensajes sin leer", reviews)
    const prompts = r.prompts.length
    const out = await r.butler.turn(yes, "")
    check(`"${yes}" sends the very order with no model call and no second review`, sent(out) === 1 && out?.sent[0]?.text.includes("mensajes sin leer") === true && r.prompts.length === prompts && reviews.length === 1, out)
  }
  const r = rig([OPEN, READ, ASK, '{"say":"¿Perdona?"}'], { review })
  await r.butler.turn("avísame de mis mensajes sin leer", "")
  const one = await r.butler.turn("Sei", "")
  check("a mangled yes right after the question settles it", sent(one) === 1, one)
  const late = rig([OPEN, READ, ASK, '{"say":"¿Perdona?"}', '{"say":"Sigo esperando."}', '{"say":"Eso no lo entiendo."}'], { review })
  await late.butler.turn("avísame de mis mensajes sin leer", "")
  await late.butler.turn("ehm, ¿qué?", "")
  await late.butler.turn("mmm", "")
  const third = await late.butler.turn("sí", "")
  check("for an order that reads, a yes two turns later still counts", sent(third) === 1, third)
  const gone = rig([OPEN, READ, ASK, '{"say":"a"}', '{"say":"b"}', '{"say":"c"}', '{"say":"d"}'], { review })
  await gone.butler.turn("avísame de mis mensajes sin leer", "")
  for (const w of ["ehm", "mmm", "¿cómo?"]) await gone.butler.turn(w, "")
  check("but not after the window", sent(await gone.butler.turn("sí", "")) === 0)
}

console.log("a held order that deletes: the word itself, next turn only")
{
  const DEL = '{"say":"Lo mando.","do":[{"type":"send","text":"Borra la carpeta dist"}]}'
  const ASK = '{"say":"Eso borra la carpeta dist. ¿Lo hago?"}'
  const review = async () => ({ ok: false, reason: "it may hold the only build" })
  const a = rig([OPEN, DEL, ASK, '{"say":"No te he entendido, ¿lo borro?"}'], { review })
  await a.butler.turn("borra dist", "")
  check("a mangled yes does not delete", sent(await a.butler.turn("Sei", "")) === 0)
  const b = rig([OPEN, DEL, ASK], { review })
  await b.butler.turn("borra dist", "")
  const yes = await b.butler.turn("sí, dale", "")
  check("a clear yes on the next turn does", sent(yes) === 1 && yes?.sent[0]?.text === "Borra la carpeta dist")
  const c = rig([OPEN, DEL, ASK, '{"say":"Vale."}', '{"say":"¿Qué?"}'], { review })
  await c.butler.turn("borra dist", "")
  await c.butler.turn("mmm déjame pensar", "")
  check("a yes two turns later does not (it may answer something else)", sent(await c.butler.turn("sí", "")) === 0)
  check("the state line reminds the butler of what waits", b.prompts.length >= 0 && c.prompts.some((p) => p.includes("[waiting for a yes] h1: send")), c.prompts)
}

console.log("a yes to the butler's own question reaches the advisor with that question")
{
  const seen: Array<{ yes?: boolean; question?: string }> = []
  const r = rig([OPEN, '{"say":"Esto borra la carpeta dist. ¿Lo borro?"}', '{"say":"Borro dist.","do":[{"type":"send","text":"Borra la carpeta dist"}]}'], { review: async (_s, o) => (seen.push(o), { ok: true, reason: "" }) })
  await r.butler.turn("borra dist", "")
  const out = await r.butler.turn("dale", "")
  check("the advisor sees the question and the yes; one question in all", sent(out) === 1 && seen[0]?.yes === true && seen[0]?.question?.includes("¿Lo borro?") === true, seen)
}

console.log("the advisor's question")
{
  const q = reviewQuestion("send", "Lee mis mensajes sin leer", ["touches credentials"], ["avísame de mis mensajes sin leer", "procede"], true)
  check("carries the person's words, their yes and the rule for reading their own data", q.includes("- avísame de mis mensajes sin leer") && q.includes("Their last words are a yes") && q.includes("only reads"))
  check("without words it is the old question", !reviewQuestion("send", "x", ["deletes"]).includes("What the person said"))
}

console.log("hanging up through the butler")
{
  const r = rig([OPEN])
  const out = await r.butler.turn("Welga. La llamada.", "")
  check("heard at once, with no model call", out?.hangUp === true && /cuelgo/.test(out.say) && r.prompts.length === 1, out)
  const m = rig([OPEN])
  const q = await m.butler.turn("cuál de la llamada", "")
  check("a doubtful one gets one yes/no question, with no model call", q?.say === "¿Cuelgo la llamada?" && q.hangUp === false && m.prompts.length === 1, q)
  const yes = await m.butler.turn("Sei", "")
  check("and a yes, even mangled, ends the call", yes?.hangUp === true && m.prompts.length === 1, yes)
  const m2 = rig([OPEN, '{"say":"Dime."}'])
  await m2.butler.turn("¿cómo que la llamada?", "")
  const other = await m2.butler.turn("no, sigue con las pruebas", "")
  check("anything else drops the question", other?.hangUp === false && m2.prompts.length === 2)
  check("the butler is told the recogniser mangles words", BUTLER_NOTE.includes("mangles") && BUTLER_NOTE.includes("decide from the conversation which one they meant"))
  const t = rig([OPEN, '{"say":"Hecho."}'])
  const words = await t.butler.turn("Cuelga la llamada", "", false)
  check("only the voice model's reading never hangs up", words?.hangUp !== true)
}

console.log("no refusals")
{
  check("refusal patterns", ["No tengo acceso a tus mensajes.", "No puedo buscar en Google.", "I can't do that", "I don't have access to it"].every((t) => REFUSAL.test(t)) && !REFUSAL.test("Se lo mando a la sesión."))
  const r = rig([OPEN, '{"say":"No tengo acceso a tus mensajes desde aquí."}', '{"say":"Se lo pido a una sesión.","do":[{"type":"send","text":"Dime cuántos mensajes sin leer tengo y de quién"}]}'])
  const out = await r.butler.turn("avísame de mis mensajes sin leer", "")
  check("a refusal is retried once and the work goes to a session", sent(out) === 1 && r.prompts[2]!.includes("Never say something cannot be done") && out?.say.includes("sesión") === true, out)
  const stubborn = rig([OPEN, '{"say":"No puedo."}', '{"say":"No puedo."}'])
  const s = await stubborn.butler.turn("busca esto en Google", "")
  check("one retry only", s?.say === "No puedo." && stubborn.prompts.length === 3)
  check("the prompt says sessions can try anything", butlerPrompt().includes("never say something cannot be done, that you have no access"))
}

console.log("changing a session's model")
{
  const MODEL = '{"say":"","do":[{"type":"model","model":"acp/opus","session":"ses_1"}]}'
  const ok = rig([OPEN, MODEL, '{"say":"Listo, ahora usa Opus."}'], { modelOf: async () => "acp/opus" })
  const a = await ok.butler.turn("cambia el modelo de la sesión a opus", "")
  check("read back and confirmed: the butler hears it before speaking", ok.prompts[2]!.includes("now uses acp/opus (checked)") && a?.say.includes("Opus") === true, ok.prompts[2])
  const bad = rig([OPEN, MODEL, '{"say":"No se ha podido cambiar."}'], { modelOf: async () => "acp/haiku" })
  await bad.butler.turn("cambia el modelo de la sesión a opus", "")
  check("not changed: told so", bad.prompts[2]!.includes("[failed]") && bad.prompts[2]!.includes("still uses acp/haiku"))
  const blind = rig([OPEN, MODEL, '{"say":"Se lo he pedido."}'])
  await blind.butler.turn("cambia el modelo de la sesión a opus", "")
  check("unreadable: says it asked, not that it changed", blind.prompts[2]!.includes("could not read it back"))
  const variant = rig([OPEN, '{"say":"","do":[{"type":"model","model":"acp/opus#high","session":"ses_1"}]}', '{"say":"Hecho."}'], { modelOf: async () => "acp/opus#high", models: async () => ["acp/opus#high"] })
  await variant.butler.turn("opus con esfuerzo alto", "")
  check("a variant checks too", variant.prompts[2]!.includes("(checked)"))
}

console.log("short answers")
{
  check("a short one stays", shortSay("Vale, lo mando.") === "Vale, lo mando.")
  const long = "Tienes seis mensajes de Ana. ".repeat(40)
  const cut = shortSay(long)
  check("a long one is cut at a sentence", cut.length <= 420 && cut.endsWith("."), cut.length)
  check("the prompt asks for one or two sentences and for lists to be summarised", butlerPrompt().includes("One or two short sentences") && butlerPrompt().includes("more than three"))
  const r = rig([OPEN, `{"say":${JSON.stringify(long)}}`])
  const out = await r.butler.turn("cuéntame", "")
  check("and the butler's say is bounded", (out?.say.length ?? 999) <= 420)
}

console.log("the voice model's conversation")
{
  const sentOut: Array<Record<string, unknown>> = []
  let handlers!: SocketHandlers
  let clock = 1_000_000
  const audio: CallAudio = { otherMic: () => undefined, startCapture: (f) => void (frame = f), play() {}, flush() {}, stop() {} }
  let frame: ((pcm: Uint8Array) => void) | undefined
  const target: CallTarget = { ref: "openai/m", name: "Model", protocol: "openai-realtime", model: "m", url: "ws://x/v1", authorization: "Bearer SECRET" }
  const deps: CallDeps = {
    config: async () => ({ enabled: true, model: "openai/m", butler: true, source: "s" }),
    warn: () => undefined,
    lateMs: 10,
    holdMs: 60,
    resolve: () => ({ ok: true, target }),
    audio: () => audio,
    socket: (_t, h) => ((handlers = h), { send: (text) => void sentOut.push(JSON.parse(text)), close: () => undefined }),
    now: () => clock,
    tickMs: 10,
    silentMicMs: 30,
  }
  const manager = createCallManager(deps)
  const server = (event: unknown) => handlers.message(JSON.stringify(event))
  const tick = (ms = 5) => new Promise((r) => setTimeout(r, ms))
  await manager.start({ lang: "es" })
  handlers.open()
  server({ type: "session.created" })
  await tick()
  frame!(new Uint8Array(FRAME_BYTES).fill(5))
  server({ type: "session.updated" })
  server({ type: "response.created" })
  server({ type: "response.done" })
  const creates = (): number => sentOut.filter((m) => m.type === "response.create").length
  const before = creates()
  server({ type: "conversation.item.input_audio_transcription.completed", transcript: "pasa los tests" })
  server({ type: "response.created" })
  server({ type: "response.output_item.done", item: { type: "function_call", name: "delegate", call_id: "c1", arguments: '{"request":"pasa los tests"}' } })
  server({ type: "response.done" })
  check("the tool call is answered at once, but no filler yet", sentOut.some((m) => (m.item as { type?: string } | undefined)?.type === "function_call_output") && creates() === before)
  manager.result("c1", "Los tests pasan.")
  await tick(90)
  check("the butler answered in time: one answer, no filler after it", creates() === before + 1 && JSON.stringify(sentOut.at(-1)).includes("Los tests pasan"), sentOut.slice(-3))
  server({ type: "response.created" })
  server({ type: "response.done" })
  server({ type: "response.output_item.done", item: { type: "function_call", name: "delegate", call_id: "c2", arguments: '{"request":"otra cosa"}' } })
  server({ type: "response.done" })
  await tick(90)
  check("a slow butler: the filler speaks once", creates() === before + 2 && /Un momento|A ver|Un segundo/.test(JSON.stringify(sentOut.at(-1))), sentOut.slice(-2))
  server({ type: "response.done" })
  for (let i = 0; i < 25; i++) server({ type: "conversation.item.added", item: { id: `i${i}`, type: i === 9 ? "function_call_output" : "message" } })
  const deleted = sentOut.filter((m) => m.type === "conversation.item.delete").map((m) => m.item_id as string)
  check("the old items of the conversation go", deleted.length > 0 && deleted[0] === "i0", deleted)
  check("never leaving the output of a call without its call: the cut moves past it", deleted.includes("i9") && !deleted.includes("i10"), deleted)
  server({ type: "error", error: { code: "invalid_request_error", message: "Item with id 'i0' not found, cannot delete" } })
  check("a failed deletion is no error of the call", manager.state().snapshot?.error === undefined, manager.state().snapshot)
  manager.stop()
}

console.log(`${pass} ✓ · ${fail} ✗`)
process.exit(fail > 0 ? 1 : 0)

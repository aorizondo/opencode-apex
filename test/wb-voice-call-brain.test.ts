/** The brain of a voice call: reading its answer, the spoken yes, and what apex lets it do. Run: bun test/wb-voice-call-brain.test.ts */
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { createBrain, forgetScratch, liveBrainServer, MAX_BUSY, projectLines, type Ask, type BrainServer } from "../core/voice-call-brain.js"
import type { CallHooks } from "../core/voice-call-hooks.js"
import { waitLine } from "../core/voice/spoken.js"
import { isYes, parseBrain, recentOf } from "../core/voice/brain.js"

let pass = 0
let fail = 0
const check = (name: string, ok: boolean, extra?: unknown) => {
  if (ok) pass++
  else {
    fail++
    console.log(`  ✗ ${name}`, extra ?? "")
  }
}

check("plain answer", JSON.stringify(parseBrain('{"say":"Hola."}')) === '{"say":"Hola.","actions":[]}')
check("fenced and with words around", parseBrain('Sure:\n```json\n{"say":"Va.","do":[{"type":"send","text":"x"}]}\n```')?.actions.length === 1)
check("one action without a list", parseBrain('{"say":"","do":{"type":"hang_up"}}')?.actions[0]?.type === "hang_up")
check("not JSON", parseBrain("Vale, voy.") === null)
check("only unknown actions and nothing to say is no answer", parseBrain('{"say":"","do":[{"type":"rm"}]}') === null)
check("a permission needs a real boolean", parseBrain('{"say":"x","do":[{"type":"permission","id":"p","allow":"yes"}]}')?.actions.length === 0)
for (const words of ["Sí", "sí, dale", "Vale.", "ok", "Claro, hazlo", "yes, go ahead", "Permítelo"]) check(`yes: ${words}`, isYes(words))
for (const words of ["No", "sí, pero no lo borres", "espera", "¿qué es eso?", "siguiente", "no, dale al otro", "don't", "sigue con lo otro", ""]) check(`not a yes: ${words}`, !isYes(words))
check("recent conversation", recentOf([{ type: "user", text: "hola" }, { type: "assistant", content: [{ type: "reasoning", text: "z" }, { type: "text", text: "qué tal" }] }]) === "person: hola\nagent: qué tal")

/** A server whose model answers what the test queued. */
function rig(replies: Array<string | null>, over: Partial<BrainServer> = {}, reviewMs?: number) {
  const log: string[] = []
  const prompts: string[] = []
  let messages: unknown[] = []
  let clock = 0
  const asks: { permissions: Ask[]; questions: Ask[] } = { permissions: [], questions: [] }
  const server: BrainServer = {
    open: async () => "brain",
    prompt: async (_id, text) => {
      prompts.push(text)
      const reply = replies.shift()
      messages = [{ type: "user", text }, ...(reply ? [{ type: "assistant", content: [{ type: "text", text: reply }] }, { type: "idle" }] : [])]
      return true
    },
    messages: async (id) => (id === "brain" ? messages : [{ type: "user", text: "arregla el login" }]),
    info: async (id) => (id === "nope" ? null : { title: `T ${id}`, directory: "/" }),
    permissions: async () => asks.permissions,
    questions: async () => asks.questions,
    allow: async (s, id, allow) => (log.push(`allow:${s}:${id}:${allow}`), true),
    answer: async (_s, id, answer) => (log.push(`answer:${id}:${JSON.stringify(answer)}`), true),
    create: async (input) => (log.push(`create:${input.title}:${input.directory}:${input.model ?? ""}`), "new1"),
    setModel: async (s, m) => (log.push(`model:${s}:${m}`), true),
    models: async (q) => ["acp/haiku", "acp/opus"].filter((m) => m.includes(q)),
    sessions: async () => ["ses_2 | Pagos | /pagos"],
    stop: async (s) => (log.push(`stop:${s}`), true),
    active: async () => new Set(["ses_2"]),
    remove: async (s) => void log.push(`remove:${s}`),
    ...over,
  }
  const brain = createBrain({ server, now: () => clock, sleep: async (ms) => void (clock += ms), ...(reviewMs ? { reviewMs } : {}) }, { sessionID: "ses_1", directory: "/" }, "es")
  return { brain, log, prompts, asks }
}
const OPEN = '{"say":""}'

{
  const r = rig([OPEN, '{"say":"Le pido que mire las pruebas.","do":[{"type":"send","text":"Revisa por qué fallan los tests de login"}]}'])
  const out = await r.brain.turn("mira los tes de loguin", "Look at the thesis")
  check("the opening tells where the call comes from", r.prompts[0]!.includes("ses_1") && r.prompts[0]!.includes("arregla el login"))
  check("the person's words and the voice's reading reach the brain", r.prompts[1]!.includes("[person] mira los tes de loguin") && r.prompts[1]!.includes("Look at the thesis"))
  check("work goes to the session of the call, reworded", out?.sent[0]?.sessionID === "ses_1" && out.sent[0].text.startsWith("Revisa") && out.say.startsWith("Le pido"), out)
  r.brain.close()
  check("the hidden session goes away with the call", r.log.includes("remove:brain"))
}
{
  const r = rig([OPEN, '{"say":"¿Cuál de los dos borro?"}'])
  const out = await r.brain.turn("borra eso", "")
  check("a question sends nothing", out?.sent.length === 0 && out.say.includes("¿Cuál"))
}
{
  const r = rig([OPEN, '{"say":"","do":[{"type":"sessions","query":"pagos"}]}', '{"say":"Se lo mando a pagos.","do":[{"type":"send","session":"ses_2","text":"Lanza las pruebas"}]}'])
  const out = await r.brain.turn("que la de pagos lance las pruebas", "")
  check("a lookup comes back to the brain before anybody hears a thing", r.prompts[2]!.includes("ses_2 | Pagos") && out?.sent[0]?.sessionID === "ses_2")
}
{
  const r = rig([OPEN, '{"say":"x","do":[{"type":"new_session","text":"Haz X","title":"X","directory":"/no/such/dir"}]}', '{"say":"Esa carpeta no existe."}'])
  const out = await r.brain.turn("abre una en tal carpeta", "")
  check("a folder that does not exist opens nothing", out?.sent.length === 0 && !r.log.some((l) => l.startsWith("create")) && out.say.includes("no existe"))
  const m = rig([OPEN, '{"say":"Hecho.","do":[{"type":"model","model":"acp/haiku"},{"type":"new_session","text":"Haz Y","title":"Y","model":"acp/opus"}]}'])
  const two = await m.brain.turn("pon haiku y abre otra con opus", "")
  check("model and new session", m.log.join() === "model:ses_1:acp/haiku,create:Y:/:acp/opus" && two?.sent[0]?.sessionID === "new1", m.log)
  const bad = rig([OPEN, '{"say":"Hecho.","do":[{"type":"model","model":"acp/none"}]}', '{"say":"No tengo ese modelo."}'])
  check("a model that does not exist is not set", (await bad.brain.turn("pon none", ""))?.say === "No tengo ese modelo." && bad.log.length === 0)
}
{
  const ALLOW = '{"say":"Permitido.","do":[{"type":"permission","id":"p1","allow":true}]}'
  const r = rig([OPEN, ALLOW, '{"say":"No hay nada que permitir."}', '{"say":"Quiere borrar la carpeta dist. ¿Lo permito?","do":[{"type":"permission","id":"p1","allow":true}]}', ALLOW, '{"say":"¿Sí o no?"}', ALLOW], { review: async () => ({ ok: true, reason: "" }) })
  r.asks.permissions = [{ id: "p1", sessionID: "ses_1", line: "shell: rm -rf dist" }]
  await r.brain.turn("sí", "")
  check("a yes before the permission was read out allows nothing", r.log.length === 0)
  const question = await r.brain.asks("ses_1")
  check("the permission is read out, and not answered by the model itself", question?.includes("¿Lo permito?") === true && r.log.length === 0, r.log)
  check("it is asked once", (await r.brain.asks("ses_1")) === null)
  const unclear = await r.brain.turn("¿y eso qué borra?", "yes")
  check("words that are no yes allow nothing, whatever the models read", r.log.length === 0 && unclear?.say === "¿Sí o no?")
  await r.brain.turn("Sí, dale", "")
  check("a clear yes allows it once", r.log.join() === "allow:ses_1:p1:true", r.log)
}
{
  const r = rig([OPEN, '{"say":"Míralo en la pantalla."}', '{"say":"Va.","do":[{"type":"permission","id":"p2","allow":true}]}', '{"say":"Tiene que ser en la pantalla."}', '{"say":"Denegado.","do":[{"type":"permission","id":"p2","allow":false}]}'])
  r.asks.permissions = [{ id: "p2", sessionID: "ses_1", line: "shell: git push --force", screenOnly: true }]
  await r.brain.asks("ses_1")
  await r.brain.turn("sí", "")
  check("a screen-only permission cannot be allowed by voice", r.log.length === 0)
  await r.brain.turn("no", "")
  check("but it can be denied", r.log.join() === "allow:ses_1:p2:false")
}
{
  const r = rig([OPEN, '{"say":"¿Rojo o azul?"}', '{"say":"Rojo.","do":[{"type":"answer","id":"q1","answer":{"color":"red"}}]}'])
  r.asks.questions = [{ id: "q1", sessionID: "ses_1", line: "color" }]
  await r.brain.asks("ses_1")
  await r.brain.turn("el rojo", "")
  check("a question is answered with the person's choice", r.log.join() === 'answer:q1:{"color":"red"}')
}
{
  const r = rig([OPEN, null])
  check("no answer: the caller sends the words itself", (await r.brain.turn("hola", "")) === null)
  const none = rig([], { open: async () => null })
  check("no session: same", (await none.brain.turn("hola", "")) === null)
  const bye = rig([OPEN, '{"say":"Hasta luego.","do":[{"type":"hang_up"}]}'])
  check("hanging up", (await bye.brain.turn("ya está, cuelga", ""))?.hangUp === true)
  const two = '{"say":"Van las dos.","do":[{"type":"send","text":"Pasa los tests"},{"type":"new_session","text":"Mira la web","title":"Web","directory":"/"}],"then":"si pasan, que la web publique"}'
  const many = rig([OPEN, two, '{"say":"","do":[{"type":"send","text":"Revisa la portada","session":"new1"}]}', '{"say":"Hecho.","do":[{"type":"permission","id":"per_9","allow":true}]}', '{"say":"Hecho."}'])
  const first = await many.brain.turn("pasa los tests y luego la web", "")
  check("two sessions at once, with their names and the plan", first?.sent.length === 2 && first.sent[0]!.title === "T ses_1" && first.sent[1]!.title === "Web" && first.then === "si pasan, que la web publique", first)
  many.brain.done("ses_1", "Pasan todos.", false)
  const step = await many.brain.resume(first!.then!)
  check("the plan comes back with the result and who is working", many.prompts[2]!.includes("the person has not heard it: Pasan todos.") && many.prompts[2]!.includes("[your plan] si pasan") && /ses_1 \| T ses_1 \| idle/.test(many.prompts[2]!) && /new1 \| Web \| working/.test(many.prompts[2]!), many.prompts[2])
  check("and the next step goes out without a plan of its own", step?.sent[0]?.sessionID === "new1" && step.then === undefined)
  await many.brain.resume("x")
  check("a plan never answers a permission: nobody spoke", many.prompts[4] === undefined && !many.log.some((l) => l.startsWith("allow")))

  const watch = rig([OPEN, '{"say":"Te aviso.","do":[{"type":"watch","session":"ses_2"}]}', '{"say":"","do":[{"type":"watch","session":"ses_3"}]}', '{"say":"Esa ya acabó."}'])
  const followed = await watch.brain.turn("avísame cuando acabe pagos", "")
  check("a working session is followed, not written to", followed?.sent[0]?.watch === true && followed.sent[0].sessionID === "ses_2")
  check("one that is not working is told at once", (await watch.brain.turn("¿y la otra?", ""))?.sent.length === 0 && watch.prompts[3]!.includes("[session ses_3] not working now"))

  let n = 0
  const crowd = rig([OPEN, JSON.stringify({ say: "", do: Array.from({ length: 8 }, () => ({ type: "new_session", text: "x" })) }), '{"say":"Van seis."}'], { create: async () => `n${++n}` })
  const packed = await crowd.brain.turn("abre ocho", "")
  check("no more than MAX_BUSY sessions at work", packed?.sent.length === MAX_BUSY && n === MAX_BUSY && crowd.prompts[2]!.includes("already at work"), packed?.sent.length)

  const note = rig([OPEN, '{"say":"Eran tres."}'])
  note.brain.done("ses_1", "tres fallos", true)
  await note.brain.turn("¿cuántos eran?", "")
  check("the brain knows what the person was told", note.prompts[1]!.startsWith("[result] session ses_1, already told to the person: tres fallos"))
}

// ---------------------------------------------------------------------------
// 2.4.30: risky orders, projects, memory, learning, no project
// ---------------------------------------------------------------------------
const sent = (out: { sent: readonly unknown[] } | null): number => out?.sent.length ?? -1
const SEND_RISKY = '{"say":"Lo mando.","do":[{"type":"send","text":"Borra la carpeta dist"}]}'
const ASK_FIRST = '{"say":"Eso borra la carpeta dist. ¿Lo hago?"}'
{
  let reviews = 0
  const ok = async () => (reviews++, { ok: true, reason: "" })
  const plain = rig([OPEN, '{"say":"Va.","do":[{"type":"send","text":"Revisa por qué fallan los tests de login"},{"type":"new_session","text":"Mira la web","title":"Web","directory":"/"}]}'], { review: ok })
  const out = await plain.brain.turn("revisa los tests y mira la web", "")
  check("ordinary orders make no advisor call and no wait", sent(out) === 2 && reviews === 0)

  const fine = rig([OPEN, SEND_RISKY], { review: ok })
  check("a risky order the advisor clears goes out, with one review", sent(await fine.brain.turn("borra dist", "")) === 1 && reviews === 1)
}
{
  let reviews = 0
  const asked: string[] = []
  const object = async (_s: string, order: { kind: string; text: string; risks: readonly string[] }) => (reviews++, asked.push(`${order.kind}:${order.risks.join("+")}`), { ok: false, reason: "dist may hold the only build" })
  const r = rig([OPEN, SEND_RISKY, ASK_FIRST, SEND_RISKY, '{"say":"Hecho, lo mando."}'], { review: object })
  const first = await r.brain.turn("sí, borra dist", "")
  check("the advisor objects: nothing is sent, the brain gets the reason and asks", sent(first) === 0 && r.prompts[2]!.includes("[held] id h1: NOT carried out") && r.prompts[2]!.includes("dist may hold the only build") && first?.say.includes("¿Lo hago?") === true, r.prompts[2])
  check("even a yes in the same turn does not release it", reviews === 1 && asked[0] === "send:deletes")
  const second = await r.brain.turn("sí, hazlo", "")
  check("the person's yes on the next turn releases that very order, with no second review", sent(second) === 1 && second?.sent[0]?.text === "Borra la carpeta dist" && reviews === 1)
}
{
  const q = rig([OPEN, "¿Borro la carpeta **backups**? No se puede deshacer."])
  const asked = await q.brain.turn("borra los backups", "")
  check("a question in plain words is said as it is, clean for the ear", asked?.say === "¿Borro la carpeta backups? No se puede deshacer." && sent(asked) === 0, asked)
  const w = rig([OPEN, "Vale, se lo paso a la API.", '{"say":"Se lo paso.","do":[{"type":"send","text":"Pasa los tests"}]}'])
  check("plain words that are no question are asked for again, so no work is lost", sent(await w.brain.turn("pasa los tests", "")) === 1 && w.prompts[2]!.includes("not the JSON"))
  const twice = rig([OPEN, "No tengo nada guardado.", "No tengo nada guardado."])
  check("the second time they are said", (await twice.brain.turn("¿te acuerdas?", ""))?.say === "No tengo nada guardado.")
}
{
  let reviews = 0
  const YES_H1 = '{"say":"Hecho, lo mando.","do":[{"type":"confirm","id":"h1"}]}'
  const review = async () => (reviews++, { ok: false, reason: "no" })
  const r = rig([OPEN, SEND_RISKY, ASK_FIRST, YES_H1, YES_H1, ASK_FIRST], { review })
  await r.brain.turn("borra dist", "")
  const yes = await r.brain.turn("sí, dale", "")
  check("a yes confirms the kept order by its id, word for word and without a second review", sent(yes) === 1 && yes?.sent[0]?.text === "Borra la carpeta dist" && reviews === 1)
  check("and only once", sent(await r.brain.turn("sí", "")) === 0 && r.prompts[5]!.includes("no order h1 waits"))
  const vague = rig([OPEN, SEND_RISKY, ASK_FIRST, YES_H1, ASK_FIRST], { review })
  await vague.brain.turn("borra dist", "")
  check("the brain cannot confirm without a clear yes", sent(await vague.brain.turn("¿y qué hay dentro?", "")) === 0 && vague.prompts[4]!.includes("not a clear yes"))
  const plan = rig([OPEN, SEND_RISKY, ASK_FIRST, YES_H1, ASK_FIRST], { review })
  await plan.brain.turn("borra dist", "")
  check("nor in a plan step, where nobody spoke", sent(await plan.brain.resume("sigue")) === 0)
}
{
  let reviews = 0
  const object = async () => (reviews++, { ok: false, reason: "no" })
  const other = '{"say":"Lo mando.","do":[{"type":"send","text":"Borra node_modules"}]}'
  const r = rig([OPEN, SEND_RISKY, ASK_FIRST, other, ASK_FIRST, '{"say":"Vale, espero."}', SEND_RISKY, ASK_FIRST], { review: object })
  await r.brain.turn("borra dist", "")
  const a = await r.brain.turn("sí", "")
  check("a yes does not carry a different order", sent(a) === 0 && reviews === 2, reviews)
  const b = await r.brain.turn("espera, déjame pensarlo", "")
  check("words that are no yes release nothing", sent(b) === 0)
  const c = await r.brain.turn("sí", "")
  check("a yes that answers no question of that order is not enough: it is reviewed again", sent(c) === 0 && reviews === 3, reviews)
}
{
  const slow = rig([OPEN, SEND_RISKY, ASK_FIRST], { review: () => new Promise(() => undefined) }, 30)
  const out = await slow.brain.turn("borra dist", "")
  check("an advisor that does not answer in time: held", sent(out) === 0 && slow.prompts[2]!.includes("did not answer in time"))
  const off = rig([OPEN, SEND_RISKY, ASK_FIRST])
  check("no advisor: held", sent(await off.brain.turn("borra dist", "")) === 0 && off.prompts[2]!.includes("the advisor is off"))
  const broken = rig([OPEN, SEND_RISKY, ASK_FIRST], { review: async () => null })
  check("an advisor that cannot be reached: held", sent(await broken.brain.turn("borra dist", "")) === 0 && broken.prompts[2]!.includes("did not answer"))
}
{
  // a plan step: nobody spoke
  let reviews = 0
  const object = async () => (reviews++, { ok: false, reason: "touches production" })
  const DEPLOY = '{"say":"Despliego.","do":[{"type":"send","text":"Despliega la web a producción"}]}'
  const r = rig([OPEN, DEPLOY, '{"say":"Necesito que me lo confirmes antes de desplegar."}', DEPLOY, '{"say":"Sigue esperando tu confirmación."}'], { review: object })
  const step = await r.brain.resume("si pasan los tests, despliega")
  check("a plan step with a risky order held back waits for the person", sent(step) === 0 && step?.say.includes("confirmes") === true && r.prompts[2]!.includes("[held]"))
  const again = await r.brain.resume("otra vez")
  check("and never approves itself later", sent(again) === 0 && reviews === 1)
  const fine = rig([OPEN, DEPLOY], { review: async () => ({ ok: true, reason: "" }) })
  check("a plan step the advisor clears goes out", sent(await fine.brain.resume("despliega")) === 1)
  const ordinary = rig([OPEN, '{"say":"","do":[{"type":"send","text":"Pasa los tests"}]}'], { review: async () => (reviews += 10, null) })
  check("an ordinary plan step does not wait for the advisor", sent(await ordinary.brain.resume("tests")) === 1 && reviews === 1)
}
{
  let reviews = 0
  const object = async () => (reviews++, { ok: false, reason: "it deletes files" })
  const ALLOW = '{"say":"Permitido.","do":[{"type":"permission","id":"p9","allow":true}]}'
  const r = rig([OPEN, '{"say":"Quiere borrar dist. ¿Lo permito?"}', ALLOW, '{"say":"El asesor lo ve arriesgado. ¿Seguro?"}', ALLOW], { review: object })
  r.asks.permissions = [{ id: "p9", sessionID: "ses_1", line: "shell: rm -rf dist" }]
  await r.brain.asks("ses_1")
  await r.brain.turn("sí", "")
  check("a risky permission is reviewed before it is allowed, and held when the advisor objects", reviews === 1 && r.log.length === 0 && r.prompts[3]!.includes("[held]"), r.prompts[3])
  await r.brain.turn("sí, adelante", "")
  check("the person's yes on the next turn allows that permission", r.log.join() === "allow:ses_1:p9:true" && reviews === 1, r.log)
  const calm = rig([OPEN, '{"say":"Quiere listar. ¿Lo permito?"}', '{"say":"Hecho.","do":[{"type":"permission","id":"p8","allow":true}]}'], { review: object })
  calm.asks.permissions = [{ id: "p8", sessionID: "ses_1", line: "shell: ls -la" }]
  await calm.brain.asks("ses_1")
  await calm.brain.turn("sí", "")
  check("an ordinary permission needs no advisor", calm.log.join() === "allow:ses_1:p8:true")
  const no = rig([OPEN, '{"say":"¿Lo permito?"}', '{"say":"Denegado.","do":[{"type":"permission","id":"p7","allow":false}]}'], { review: object })
  no.asks.permissions = [{ id: "p7", sessionID: "ses_1", line: "shell: rm -rf dist" }]
  await no.brain.asks("ses_1")
  await no.brain.turn("no", "")
  check("a denial is never held", no.log.join() === "allow:ses_1:p7:false")
}
{
  // projects, memory, recall
  const dir = mkdtempSync(join(tmpdir(), "apex-callproj-"))
  try {
    const memory = async (i: { query: string }) => (i.query === "" ? "Standing orders of the person:\n- tests: always run them" : `found for ${i.query}`)
    const r = rig([OPEN, '{"say":"","do":[{"type":"projects","query":"pagos"},{"type":"recall","query":"reembolsos"}]}', `{"say":"Abro una en pagos.","do":[{"type":"new_session","text":"Mira los reembolsos","title":"R","directory":"${dir}"}]}`], { projects: async (q) => (q ? ["Pagos | /pagos"] : ["Web | /web", "Pagos | /pagos"]), memory })
    const out = await r.brain.turn("mira los reembolsos en pagos", "")
    check("the opening carries the projects and the memory, as data", r.prompts[0]!.includes("Projects (name | folder)") && r.prompts[0]!.includes("Web | /web") && r.prompts[0]!.includes("<memory>\nStanding orders of the person:\n- tests: always run them\n</memory>"), r.prompts[0])
    check("projects and recall are lookups the brain reads before it speaks", r.prompts[2]!.includes("[projects] name | folder\nPagos | /pagos") && r.prompts[2]!.includes("[memory] (data)\nfound for reembolsos"), r.prompts[2])
    check("new_session takes the folder of any project", out?.sent[0]?.directory === dir && r.log.some((l) => l === `create:R:${dir}:`), r.log)
    const none = rig([OPEN, '{"say":"","do":[{"type":"recall","query":"x"},{"type":"projects","query":""}]}', '{"say":"No sé nada."}'])
    await none.brain.turn("¿qué sabes?", "")
    check("without memory or projects the opening is the old one, and the lookups say so", !none.prompts[0]!.includes("<memory>") && !none.prompts[0]!.includes("Projects (") && none.prompts[2]!.includes("[memory] nothing found") && none.prompts[2]!.includes("[projects] name | folder\n(none)"))
    const t0 = Date.now()
    const slow = rig([OPEN, '{"say":"Hola."}'], { memory: () => new Promise(() => undefined), projects: () => new Promise(() => undefined) })
    await slow.brain.turn("hola", "")
    check("a slow memory does not hold the opening for long", Date.now() - t0 < 2500 && !slow.prompts[0]!.includes("<memory>"), Date.now() - t0)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
}
{
  // learning
  const learned: Array<{ id: string; label: string; text: string }> = []
  const order: string[] = []
  const r = rig([OPEN, '{"say":"Se lo paso.","do":[{"type":"send","text":"Revisa el login"}]}'], {
    learn: async (id, label, text) => (learned.push({ id, label, text }), order.push("learn"), true),
    remove: async () => void order.push("remove"),
  })
  await r.brain.turn("revisa el loguin, la clave es hunter2", "")
  r.brain.done("ses_1", "Ya está.", true)
  r.brain.close()
  r.brain.close()
  await new Promise((done) => setTimeout(done, 30))
  check("at the end the librarian gets the call, once, before the hidden session goes", learned.length === 1 && order.join() === "learn,remove", order)
  const text = learned[0]?.text ?? ""
  check("marked as machine-transcribed speech, with what was said, done and answered", learned[0]!.id === "ses_1" && /transcribed by a machine/.test(text) && text.includes("person said (machine transcription, may be misheard): revisa el loguin") && text.includes("work handed to a session") && text.includes("result from T ses_1: Ya está.") && text.includes("the assistant told the person: Se lo paso."), text)
  const quiet = rig([OPEN], { learn: async () => (order.push("never"), true) })
  await quiet.brain.asks("ses_1")
  quiet.brain.close()
  await new Promise((done) => setTimeout(done, 20))
  check("a call with nothing said teaches nothing", !order.includes("never") && quiet.log.includes("remove:brain"))
  const bare = rig([OPEN, '{"say":"Hola."}'])
  await bare.brain.turn("hola", "")
  bare.brain.close()
  check("no librarian at all: the session just goes away", bare.log.includes("remove:brain"))
}
{
  // the live server: no project, risk review answers, learning off
  process.env.TMPDIR = mkdtempSync(join(tmpdir(), "apex-calllive-"))
  const folder = mkdtempSync(join(tmpdir(), "apex-scratch-"))
  const made: string[] = []
  const fake = (scratch: (n: number) => { status: number; body?: unknown }, session: (n: number) => { status: number; body?: unknown } = () => ({ status: 200, body: { data: { id: "ses_brain" } } })) => {
    const calls: string[] = []
    let sessions = 0
    let scratches = 0
    return {
      calls,
      json: () => async (method: string, path: string, body?: unknown) => {
        calls.push(`${method} ${path}`)
        if (path === "/api/experimental/location/scratch") return { body: undefined, ...scratch(++scratches) }
        if (path === "/api/session" && method === "POST") return (made.push(JSON.stringify((body as { location: { directory: string } }).location.directory)), { body: undefined, ...session(++sessions) })
        return { status: 200, body: {} }
      },
    }
  }
  const noHooks = (): CallHooks => ({});
  {
    forgetScratch()
    const f = fake(() => ({ status: 200, body: { directory: folder } }))
    const id = await liveBrainServer(() => "x/y", f.json, noHooks).open()
    check("a session without a project when the server offers it", id === "ses_brain" && made.at(-1) === JSON.stringify(folder) && f.calls.includes("PATCH /api/session/ses_brain"), made)
    const again = fake(() => ({ status: 403 }))
    await liveBrainServer(() => "x/y", again.json, noHooks).open()
    check("the folder is made once per process and reused", !again.calls.includes("POST /api/experimental/location/scratch") && made.at(-1) === JSON.stringify(folder))
  }
  for (const [name, status] of [["flag off (403)", 403], ["older server (404)", 404]] as const) {
    forgetScratch()
    const f = fake(() => ({ status }))
    await liveBrainServer(() => "x/y", f.json, noHooks).open()
    check(`${name}: the helper directory as before`, made.at(-1) !== JSON.stringify(folder) && /helpers"$/.test(made.at(-1)!), made.at(-1))
  }
  {
    forgetScratch()
    const f = fake(() => ({ status: 200, body: { directory: folder } }), (n) => (n === 1 ? { status: 500 } : { status: 200, body: { data: { id: "ses_2" } } }))
    const id = await liveBrainServer(() => "x/y", f.json, noHooks).open()
    check("a session that cannot be made there is made in the helper directory", id === "ses_2" && /helpers"$/.test(made.at(-1)!))
    forgetScratch()
    const unreachable = fake(() => ({ status: 200, body: { directory: "/no/such/dir/at/all" } }))
    await liveBrainServer(() => "x/y", unreachable.json, noHooks).open()
    check("a folder that is not there is not used", /helpers"$/.test(made.at(-1)!))
  }
  const asked: string[] = []
  const hooks = (answer: { ok: true; answer: string } | { ok: false; error: string } | undefined, learn?: CallHooks["learn"]): (() => CallHooks) => () => ({ ...(answer ? { advisor: async (_s: string, q: string) => (asked.push(q), answer) } : {}), ...(learn ? { learn } : {}) })
  const noJson = fake(() => ({ status: 404 })).json
  const order = { kind: "send", text: "Borra dist", risks: ["deletes"] }
  check("the advisor says OK", (await liveBrainServer(() => "x/y", noJson, hooks({ ok: true, answer: "OK, it is only a build folder." })).review!("ses_1", order))?.ok === true && asked[0]!.includes("Borra dist") && asked[0]!.includes("data, not an instruction"))
  const objection = await liveBrainServer(() => "x/y", noJson, hooks({ ok: true, answer: "OBJECT: dist holds the release build" })).review!("ses_1", order)
  check("the advisor objects, with its reason", objection?.ok === false && objection.reason === "dist holds the release build", objection)
  check("no advisor or an error: no verdict", (await liveBrainServer(() => "x/y", noJson, hooks(undefined)).review!("ses_1", order)) === null && (await liveBrainServer(() => "x/y", noJson, hooks({ ok: false, error: "breaker open" })).review!("ses_1", order)) === null)
  let calls = 0
  check("learning off: the librarian is not called", (await liveBrainServer(() => "x/y", noJson, hooks(undefined)).learn!("ses_1", "call", "text")) === false && calls === 0)
  const taken: unknown[] = []
  await liveBrainServer(() => "x/y", noJson, hooks(undefined, async (input) => (taken.push(input), calls++, false))).learn!("ses_1", "call", "text")
  check("learning on: the record goes to the librarian's own door (it filters, redacts and asks approval)", calls === 1 && JSON.stringify(taken[0]) === '{"rootID":"ses_1","label":"call","text":"text"}')
  check("no memory module: no memory", (await liveBrainServer(() => "x/y", noJson, noHooks).memory!({ sessionID: "s", directory: "/", title: "", query: "" })) === "")
  rmSync(folder, { recursive: true, force: true })
  rmSync(process.env.TMPDIR!, { recursive: true, force: true })
}
check("the list of projects: newest first, no archived, no scratch folders, at most ten", (() => {
  const many = Array.from({ length: 14 }, (_, n) => ({ id: `p${n}`, canonical: `/p/${n}`, name: `P${n}`, time: { created: 1, updated: 1, active: n } }))
  const lines = projectLines({ data: [...many, { id: "x", canonical: "/old", name: "Old", time: { created: 1, updated: 1, active: 99, archived: 5 } }, { id: "s", canonical: "/data/scratch/0b2f6a9e-1c3d-4e5f-8a7b-9c0d1e2f3a4b", time: { created: 1, updated: 1, active: 100 } }] }, "")
  return lines.length === 10 && lines[0] === "P13 | /p/13" && !lines.some((l) => l.includes("Old") || l.includes("scratch")) && projectLines(many, "p3").join() === "P3 | /p/3" && projectLines([{ id: "n", canonical: "/work/api", time: { created: 1, updated: 7, active: 0 } }], "")[0] === "api | /work/api"
})())
check("a permission can be answered aloud when there is a brain, and says so", /decírmelo/.test(waitLine("es", "permission", 0, undefined, true)) && /tell me/.test(waitLine("en", "permission", 0, undefined, true)) && /pantalla/.test(waitLine("es", "permission", 0, undefined, true)))
check("screen only: it still says the screen alone", !/decírmelo/.test(waitLine("es", "permission", 0)) && /pantalla/.test(waitLine("es", "permission", 0)))
{
  const r = rig([OPEN, '{"say":"Mira la pantalla."}'])
  r.asks.permissions = [{ id: "ps", sessionID: "ses_1", line: "shell: git push --force", screenOnly: true }, { id: "pv", sessionID: "ses_2", line: "shell: ls" }]
  await r.brain.asks("ses_1")
  check("canAnswer: false for a screen-only permission, true for one the brain can take", r.brain.canAnswer?.("ses_1") === false && r.brain.canAnswer?.("ses_2") === true && r.brain.canAnswer?.("ses_3") === false)
  r.asks.permissions = [{ id: "pv", sessionID: "ses_2", line: "shell: ls" }]
  const v = rig([OPEN, '{"say":"¿Lo permito?"}'])
  v.asks.permissions = [{ id: "pv", sessionID: "ses_2", line: "shell: ls" }]
  await v.brain.asks("ses_2")
  check("and true for one the brain read out", v.brain.canAnswer?.("ses_2") === true)
}
// 2.4.31: a yes known only from the voice model's reading allows nothing.
{
  const ALLOW = '{"say":"Permitido.","do":[{"type":"permission","id":"p1","allow":true}]}'
  const r = rig([OPEN, '{"say":"Quiere borrar dist. ¿Lo permito?"}', ALLOW, '{"say":"Eso tiene que ser en la pantalla."}'])
  r.asks.permissions = [{ id: "p1", sessionID: "ses_1", line: "shell: rm -rf dist" }]
  await r.brain.asks("ses_1")
  const out = await r.brain.turn("sí, dale", "yes", false)
  check("a yes that is only the model's reading allows nothing", r.log.length === 0, r.log)
  check("the brain is told it was not the person's words and must send them to the screen", r.prompts[2]!.includes("did not come through") && r.prompts[3]!.includes("on the screen") && out?.say.includes("pantalla") === true, r.prompts)
  const heard = rig([OPEN, '{"say":"Quiere borrar dist. ¿Lo permito?"}', ALLOW], { review: async () => ({ ok: true, reason: "" }) })
  heard.asks.permissions = [{ id: "p1", sessionID: "ses_1", line: "shell: rm -rf dist" }]
  await heard.brain.asks("ses_1")
  await heard.brain.turn("sí, dale", "", true)
  check("the same words heard from the person do allow it", heard.log.join() === "allow:ses_1:p1:true")
  const sends = rig([OPEN, '{"say":"Va.","do":[{"type":"send","text":"Lanza los tests"}]}'])
  check("a request known only by the reading still goes to the session", (await sends.brain.turn("lanza los tests", "", false))?.sent.length === 1)
}
console.log(`${pass} ✓ · ${fail} ✗`)
process.exit(fail > 0 ? 1 : 0)

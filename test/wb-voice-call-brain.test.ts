/** The brain of a voice call: reading its answer, the spoken yes, and what apex lets it do. Run: bun test/wb-voice-call-brain.test.ts */
import { createBrain, MAX_BUSY, type Ask, type BrainServer } from "../core/voice-call-brain.js"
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
function rig(replies: Array<string | null>, over: Partial<BrainServer> = {}) {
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
  const brain = createBrain({ server, now: () => clock, sleep: async (ms) => void (clock += ms) }, { sessionID: "ses_1", directory: "/" }, "es")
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
  const r = rig([OPEN, ALLOW, '{"say":"No hay nada que permitir."}', '{"say":"Quiere borrar la carpeta dist. ¿Lo permito?","do":[{"type":"permission","id":"p1","allow":true}]}', ALLOW, '{"say":"¿Sí o no?"}', ALLOW])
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
  const many = rig([OPEN, two, '{"say":"","do":[{"type":"send","text":"Publica","session":"new1"}]}', '{"say":"Hecho.","do":[{"type":"permission","id":"per_9","allow":true}]}', '{"say":"Hecho."}'])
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
// 2.4.31: a yes known only from the voice model's reading allows nothing.
{
  const ALLOW = '{"say":"Permitido.","do":[{"type":"permission","id":"p1","allow":true}]}'
  const r = rig([OPEN, '{"say":"Quiere borrar dist. ¿Lo permito?"}', ALLOW, '{"say":"Eso tiene que ser en la pantalla."}'])
  r.asks.permissions = [{ id: "p1", sessionID: "ses_1", line: "shell: rm -rf dist" }]
  await r.brain.asks("ses_1")
  const out = await r.brain.turn("sí, dale", "yes", false)
  check("a yes that is only the model's reading allows nothing", r.log.length === 0, r.log)
  check("the brain is told it was not the person's words and must send them to the screen", r.prompts[2]!.includes("did not come through") && r.prompts[3]!.includes("on the screen") && out?.say.includes("pantalla") === true, r.prompts)
  const heard = rig([OPEN, '{"say":"Quiere borrar dist. ¿Lo permito?"}', ALLOW])
  heard.asks.permissions = [{ id: "p1", sessionID: "ses_1", line: "shell: rm -rf dist" }]
  await heard.brain.asks("ses_1")
  await heard.brain.turn("sí, dale", "", true)
  check("the same words heard from the person do allow it", heard.log.join() === "allow:ses_1:p1:true")
  const sends = rig([OPEN, '{"say":"Va.","do":[{"type":"send","text":"Lanza los tests"}]}'])
  check("a request known only by the reading still goes to the session", (await sends.brain.turn("lanza los tests", "", false))?.sent.length === 1)
}
console.log(`${pass} ✓ · ${fail} ✗`)
process.exit(fail > 0 ? 1 : 0)

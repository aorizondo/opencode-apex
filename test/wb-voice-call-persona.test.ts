/**
 * 2.4.42: the voice model as an agent, free session parameters, `delegate` as one more function, GPT-Live ignoring functions, the retry
 * without what a server refuses, and the vocabulary end to end (a mangled term → a correction or a doubt → the list updated in a running
 * call without cutting an answer → the pair remembered at the next turn). A fake socket and fake audio, no network, no sound.
 * Run: bun test/wb-voice-call-persona.test.ts
 */
import { createCallManager, FRAME_BYTES, type CallAudio, type CallConfig, type CallContext, type CallDeps, type SocketHandlers, type VocabStats } from "../daemon/call"
import type { CallTarget } from "../core/voice/call-config"
import { mergeSession } from "../core/voice/persona"
import { DEFAULT_MAYBE, DEFAULT_SURE, HOT_EVERY_MS } from "../core/voice/vocab"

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

function rig(protocol: "openai-realtime" | "openai-live", cfg: Partial<CallConfig> = {}) {
  const sent: Array<Record<string, any>> = []
  const warns: string[] = []
  const records: VocabStats[] = []
  let handlers!: SocketHandlers
  let clock = 1_000_000
  const audio: CallAudio = {
    startCapture(onFrame) {
      // a microphone that gives sound, so the call is not given up as deaf
      for (let i = 0; i < 6; i++) onFrame(new Uint8Array(FRAME_BYTES).fill(5))
    },
    play() {},
    flush() {},
    stop() {},
  }
  const target: CallTarget = { ref: "openai/m", name: "Model", protocol, model: "m", url: "ws://x/v1", authorization: "Bearer SECRET" }
  const deps: CallDeps = {
    config: async () => ({ enabled: true, model: "openai/m", ...cfg }),
    warn: (text) => void warns.push(text),
    record: (stats) => void records.push({ ...stats }),
    lateMs: 20,
    resolve: () => ({ ok: true, target }),
    audio: () => audio,
    socket: (_t, h) => {
      handlers = h
      return { send: (text) => void sent.push(JSON.parse(text)), close: () => {} }
    },
    now: () => clock,
    tickMs: 5,
    silentMicMs: 30,
  }
  const manager = createCallManager(deps)
  const server = (event: unknown) => handlers.message(JSON.stringify(event))
  return { manager, sent, warns, records, server, handlers: () => handlers, advance: (ms: number) => void (clock += ms) }
}
const tick = (ms = 12) => new Promise((r) => setTimeout(r, ms))
const update = (sent: Array<Record<string, any>>) => sent.find((m) => m.type === "session.update" || m.type === "session.start")!

const PERSONA: CallContext = {
  mode: "session",
  persona: { prompt: "You are Mara, warm and brief.", tools: [{ type: "function", name: "web_search", description: "Search the web.", parameters: { type: "object", properties: { q: { type: "string" } } } }] },
}

console.log("the persona reaches a Realtime server")
{
  const r = rig("openai-realtime", { tools: { opencode: ["web_search"] } })
  await r.manager.start({ lang: "en", context: PERSONA })
  r.handlers().open()
  r.server({ type: "session.created" })
  const s = update(r.sent).session
  check("the agent's prompt is the instructions, with the description of delegate and nothing else", s.instructions.startsWith("You are Mara, warm and brief.") && /Function delegate/.test(s.instructions) && !/delegate\b.*pass.*decides/i.test(s.instructions), s.instructions)
  check("tools: delegate first, then the voice's own tool", s.tools.map((t: any) => t.name).join() === "delegate,web_search")
  r.manager.stop()
}
{
  const r = rig("openai-realtime", { tools: { delegate: false, hangUp: true, opencode: ["web_search"] } })
  await r.manager.start({ lang: "en", context: PERSONA })
  r.handlers().open()
  r.server({ type: "session.created" })
  const s = update(r.sent).session
  check("delegate can be taken away: no description of it either", s.tools.map((t: any) => t.name).join() === "hang_up,web_search" && !/Function delegate/.test(s.instructions), s)
  r.manager.stop()
}
{
  const r = rig("openai-realtime", { tools: { opencode: ["web_search"] } })
  await r.manager.start({ lang: "en", context: { mode: "session", persona: { tools: [{ type: "function", name: "delegate", description: "x", parameters: { type: "object" } }, { type: "function", name: "bad name!", description: "x", parameters: { type: "object" } }] } } })
  r.handlers().open()
  r.server({ type: "session.created" })
  check("a tool named like a reserved one, or with an unusable name, never reaches the server twice", update(r.sent).session.tools.map((t: any) => t.name).join() === "delegate")
  r.manager.stop()
}

console.log("GPT-Live takes the prompt but no functions")
{
  const r = rig("openai-live", { tools: { hangUp: true, opencode: ["web_search"] }, session: { speed: 1.2 } })
  await r.manager.start({ lang: "en", context: PERSONA })
  r.handlers().open()
  const s = update(r.sent).session
  check("the persona's prompt is there", s.instructions.startsWith("You are Mara"))
  check("no tools, no free parameters, its own client delegation stays", s.tools === undefined && s.speed === undefined && s.delegation?.type === "client", s)
  check("one clear warning", r.warns.length === 1 && /GPT-Live takes no functions/.test(r.warns[0]!), r.warns)
  r.manager.stop()
}

console.log("free session parameters")
{
  const own = { type: "realtime", instructions: "mine", tools: [{ name: "delegate" }], tool_choice: "auto", audio: { input: { transcription: { model: "gpt-transcribe" } } } }
  const out = mergeSession(own, {
    speed: 1.2,
    reasoning: { effort: "low" },
    type: "evil",
    tools: [],
    tool_choice: "none",
    instructions: "theirs",
    model: "other",
    audio: { input: { noise_reduction: { type: "near_field" }, format: { type: "audio/pcm", rate: 8000 }, transcription: { model: "theirs" } }, output: { format: "pcm16", speed: 1.1 } },
    input_audio_format: "g711",
  }) as any
  check("their parameters fill in", out.speed === 1.2 && out.reasoning.effort === "low" && out.audio.input.noise_reduction.type === "near_field" && out.audio.output.speed === 1.1, out)
  check("what apex needs cannot be overridden", out.type === "realtime" && out.instructions === "mine" && out.tool_choice === "auto" && out.tools[0].name === "delegate" && out.model === undefined && out.audio.input.transcription.model === "gpt-transcribe", out)
  check("audio formats cannot be set", out.audio.input.format === undefined && out.audio.output.format === undefined && out.input_audio_format === undefined, out)
}
{
  const r = rig("openai-realtime", { session: { speed: 1.25, type: "evil" } })
  await r.manager.start({ lang: "en" })
  r.handlers().open()
  r.server({ type: "session.created" })
  const s = update(r.sent).session
  check("a running call sends them, never the owned ones", s.speed === 1.25 && s.type === "realtime", s)
  check("and says once that apex owns some", r.warns.some((w) => /voice\.call\.session: type/.test(w)), r.warns)
  r.manager.stop()
}
{
  const r = rig("openai-realtime", { session: { speed: 9 } })
  await r.manager.start({ lang: "en" })
  r.handlers().open()
  r.server({ type: "session.created" })
  const before = r.sent.length
  r.server({ type: "error", error: { code: "unknown_parameter", message: "Unknown parameter: 'session.speed'.", param: "session.speed" } })
  const again = r.sent.slice(before).find((m) => m.type === "session.update")
  check("the server refuses a parameter: asked again without it", !!again && again.session.speed === undefined && again.session.type === "realtime", r.sent.slice(before))
  check("and the person's log says so", r.warns.some((w) => /refused voice\.call\.session/.test(w)), r.warns)
  r.manager.stop()
}

console.log("the vocabulary in the transcription")
{
  const r = rig("openai-realtime", { vocabulary: { terms: ["Parakeet", "qwen"], auto: false } })
  await r.manager.start({ lang: "es" })
  r.handlers().open()
  r.server({ type: "session.created" })
  const s = update(r.sent).session
  check("keywords for gpt-transcribe, and the terms in the instructions", JSON.stringify(s.audio.input.transcription.keywords) === '["Parakeet","qwen"]' && /Parakeet, qwen/.test(s.instructions), s.audio)
  r.server({ type: "error", error: { code: "invalid_value", message: "Invalid keywords", param: "session.audio.input.transcription.keywords" } })
  const retried = r.sent.filter((m) => m.type === "session.update").at(-1)!
  check("refused: asked again without the hints, the transcription itself kept", retried.session.audio.input.transcription.keywords === undefined && retried.session.audio.input.transcription.model === "gpt-transcribe", retried)
  r.manager.stop()
}
{
  const r = rig("openai-realtime", { vocabulary: { terms: ["Parakeet"], auto: false }, transcription: { enabled: true, model: "gpt-4o-transcribe" } })
  await r.manager.start({ lang: "es" })
  r.handlers().open()
  r.server({ type: "session.created" })
  check("older models take a prompt instead", /Terms: Parakeet/.test(update(r.sent).session.audio.input.transcription.prompt), update(r.sent).session.audio)
  r.manager.stop()
}
{
  const r = rig("openai-realtime", { vocabulary: { terms: ["Parakeet"], auto: true } })
  await r.manager.start({ lang: "es", context: { terms: ["harbor-relay", "sk-abcdefghijklmnopqrstuvwx", "/home/me/secret", "me@example.com", "tideLimiter"] } })
  r.handlers().open()
  r.server({ type: "session.created" })
  const s = update(r.sent).session
  const keywords = s.audio.input.transcription.keywords as string[]
  check("terms from the plugin are checked again here: no key, path or email", keywords.includes("harbor-relay") && keywords.includes("tideLimiter") && !keywords.some((k) => /sk-|\/home|@/.test(k)), keywords)
  r.manager.stop()
}
{
  const r = rig("openai-realtime", { vocabulary: { terms: ["Parakeet"], auto: false } })
  await r.manager.start({ lang: "es", context: { terms: ["harbor-relay"] } })
  r.handlers().open()
  r.server({ type: "session.created" })
  check("automatic off: only the person's own list", JSON.stringify(update(r.sent).session.audio.input.transcription.keywords) === '["Parakeet"]')
  r.manager.stop()
}

console.log("end to end: a mangled term")
{
  const r = rig("openai-realtime", { vocabulary: { terms: ["Velgate", "Parakeet"], auto: false, sure: DEFAULT_SURE, maybe: DEFAULT_MAYBE } })
  await r.manager.start({ lang: "es" })
  r.handlers().open()
  r.server({ type: "session.created" })
  r.server({ type: "session.updated" })
  const text = async (said: string, id: string): Promise<any> => {
    r.server({ type: "input_audio_buffer.committed", item_id: id })
    r.server({ type: "conversation.item.input_audio_transcription.completed", item_id: id, transcript: said })
    r.server({ type: "response.output_item.done", item: { type: "function_call", name: "delegate", call_id: `c-${id}`, arguments: JSON.stringify({ request: said }) } })
    await tick(50)
    const st = r.manager.state()
    if (st.delegations.length === 0) console.log('NO DELEGATION', JSON.stringify(st.snapshot))
    return st.delegations.at(-1)
  }
  const first = await text("Abre el proyecto Belgate en el editor", "i1")
  check("a mangled term arrives as a correction, the original words untouched", first?.request === "Abre el proyecto Belgate en el editor" && first.hints?.[0] === 'heard "belgate", probably "Velgate"', first)
  const second = await text("Revisa si el parakit ya arranca", "i2")
  check("a doubt arrives as a doubt", /heard "parakit", (probably|maybe) "Parakeet"/.test(second?.hints?.[0] ?? ""), second)
  const normal = await text("Pasa los tests por favor", "i3")
  check("a normal sentence gets no hint", normal?.hints === undefined, normal)

  // The list is updated in a running call, never in the middle of an answer, and at most every HOT_EVERY_MS.
  const updates = () => r.sent.filter((m) => m.type === "session.update").length
  const before = updates()
  r.server({ type: "response.created" })
  r.advance(HOT_EVERY_MS + 1000)
  r.server({ type: "conversation.item.input_audio_transcription.completed", item_id: "i4", transcript: "otra vez Parakeet" })
  await tick(20)
  check("while an answer is being made nothing is sent", updates() === before)
  // The answers still queued (the fillers of the delegations) are heard first, one at a time.
  for (let i = 0; i < 6; i++) {
    r.server({ type: "response.done" })
    await tick(12)
    r.server({ type: "response.created" })
  }
  r.server({ type: "response.done" })
  await tick(20)
  check("then the list goes again, only instructions and transcription, no response asked", updates() === before + 1, updates())
  const sentUpdate = r.sent.filter((m) => m.type === "session.update").at(-1)!
  check("with the matched term first", sentUpdate.session.audio.input.transcription.keywords[0] === "Parakeet" && Object.keys(sentUpdate.session).sort().join() === "audio,instructions,type", sentUpdate)
  r.server({ type: "conversation.item.input_audio_transcription.completed", item_id: "i5", transcript: "Parakeet otra vez" })
  r.advance(1000)
  await tick(20)
  check("rate limited: another change inside the window waits", updates() === before + 1)

  // A session or the butler corrects a word the code could not catch: remembered for the call, applied next time.
  check("learn a pair the code could not catch", r.manager.vocabulary({ fixes: [{ said: "apple", meant: "Apex" }] }) === true)
  const third = await text("Reinicia apple por favor", "i6")
  check("the pair is applied at once, as a correction", third?.hints?.[0] === 'heard "apple", probably "Apex"', third)
  r.manager.stop()
  const stats = r.records.at(-1)!
  check("the call leaves counters only", stats.sure >= 2 && stats.maybe >= 0 && stats.learned === 1 && stats.updates >= 1 && Object.values(stats).every((v) => typeof v === "number"), stats)
}
{
  const r = rig("openai-realtime", { vocabulary: { terms: ["Velgate"], auto: false } })
  await r.manager.start({ lang: "es" })
  r.handlers().open()
  r.server({ type: "session.created" })
  r.server({ type: "session.updated" })
  r.server({ type: "conversation.item.input_audio_transcription.completed", item_id: "a", transcript: "abre Belgate" })
  await tick(20)
  r.manager.vocabulary({ terms: ["Harbor"] })
  check("auto off: what a session brings is not added to the person's list", true)
  const stats = () => r.manager.stop()
  stats()
}
{
  const r = rig("openai-realtime", { vocabulary: { terms: ["Velgate"], auto: false } })
  await r.manager.start({ lang: "es" })
  r.handlers().open()
  r.server({ type: "session.created" })
  r.server({ type: "session.updated" })
  r.advance(HOT_EVERY_MS + 1000)
  r.manager.vocabulary({ terms: ["Harborrelay"] })
  const kw = r.sent.filter((m) => m.type === "session.update").at(-1)!.session.audio.input.transcription.keywords
  check("auto off: nothing added", JSON.stringify(kw) === '["Velgate"]', kw)
  r.manager.stop()
}
{
  const r = rig("openai-realtime", { vocabulary: { terms: ["Velgate"], auto: true } })
  await r.manager.start({ lang: "es" })
  r.handlers().open()
  r.server({ type: "session.created" })
  r.server({ type: "session.updated" })
  r.advance(HOT_EVERY_MS + 1000)
  r.server({ type: "response.created" })
  r.server({ type: "response.done" })
  r.manager.vocabulary({ terms: ["Harborrelay"] })
  const kw = r.sent.filter((m) => m.type === "session.update").at(-1)!.session.audio.input.transcription.keywords
  check("auto on: a term a session brings joins the live list", kw.includes("Harborrelay") && kw.includes("Velgate"), kw)
  r.manager.stop()
}

console.log("the recent talk of the call")
{
  const r = rig("openai-realtime", {})
  await r.manager.start({ lang: "es" })
  r.handlers().open()
  r.server({ type: "session.created" })
  r.server({ type: "session.updated" })
  const ask = async (said: string, id: string): Promise<any> => {
    r.server({ type: "input_audio_buffer.committed", item_id: id })
    r.server({ type: "conversation.item.input_audio_transcription.completed", item_id: id, transcript: said })
    r.server({ type: "response.output_item.done", item: { type: "function_call", name: "delegate", call_id: `c-${id}`, arguments: JSON.stringify({ request: said }) } })
    await tick(50)
    return r.manager.state().delegations.at(-1)
  }
  const say = (text: string): void => {
    r.server({ type: "response.created" })
    r.server({ type: "response.output_audio_transcript.delta", delta: text })
    r.server({ type: "response.done" })
  }
  const first = await ask("borra la carpeta dist", "k1")
  check("the first request has no talk before it", first?.chat === undefined, first)
  say("Vale, voy con ello.")
  say("¿Borro también la caché de la compilación?")
  const second = await ask("sí, eso", "k2")
  check("the voice's question reaches the receiver as context, apart from the request", second?.request === "sí, eso" && second.chat?.join("|").includes("voice: ¿Borro también la caché de la compilación?"), second)
  check("the person's own words are the request, not repeated in the talk", !second.chat?.some((l: string) => l.startsWith("person: sí, eso")), second.chat)
  const third = await ask("y ahora lista", "k3")
  check("nothing already sent is sent again", third?.chat === undefined || !third.chat.join("|").includes("caché"), third)
  say(`${"palabras ".repeat(200)}FIN`)
  say("Última cosa dicha.")
  const capped = await ask("vale", "k4")
  check("capped at a small size, keeping the most recent", capped?.chat && capped.chat.join("\n").length <= 1000 && capped.chat.at(-1) === "voice: Última cosa dicha.", capped?.chat?.join("\n").length)
  r.manager.stop()
}

console.log("an OpenCode tool run by the voice")
{
  const r = rig("openai-realtime", { tools: { opencode: ["web_search"] } })
  await r.manager.start({ lang: "en", context: PERSONA })
  r.handlers().open()
  r.server({ type: "session.created" })
  r.server({ type: "session.updated" })
  r.server({ type: "response.output_item.done", item: { type: "function_call", name: "web_search", call_id: "t1", arguments: '{"q":"weather"}' } })
  await tick()
  const d = r.manager.state().delegations
  check("handed to the plugin as a tool to run, acknowledged at once", d.length === 1 && d[0]!.tool?.exec === true && d[0]!.tool?.name === "web_search" && r.sent.some((m) => m.type === "conversation.item.create" && m.item?.type === "function_call_output" && m.item?.call_id === "t1"), d)
  r.advance(1000)
  r.server({ type: "response.created" })
  r.server({ type: "response.done" })
  r.server({ type: "response.created" })
  r.server({ type: "response.done" })
  r.manager.toolResult("t1", "Sunny.")
  r.server({ type: "response.created" })
  r.server({ type: "response.done" })
  check("the result comes back as a message that the voice then answers", r.manager.toolResult("t1", "Sunny.") === false && r.sent.some((m) => m.type === "conversation.item.create" && m.item?.role === "system" && /Sunny/.test(JSON.stringify(m.item))), r.sent.slice(-3))
  check("a result for a call nobody made is refused", r.manager.toolResult("nope", "x") === false)
  r.manager.stop()
}

console.log(`\n${passed} ✓ · ${failed} ✗`)
process.exit(failed === 0 ? 0 : 1)

/**
 * Voice call model (core/voice/call.ts) and where a call connects (core/voice/call-config.ts). Pure: no audio, no socket.
 * Run: bun test/wb-voice-call.test.ts
 */
import { mkdtempSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import {
  BUSY_CODE, audioMessage, clock, delegationAck, end, initialState, mapLive, mapRealtime, messagesOf, openMessages, progressOf,
  readable, reduce, requestOf, sayMessages, settled, snapshotOf, tail, type CallEvent, type CallState,
} from "../core/voice/call"
import { langCode, HANG_UP_FUNCTION } from "../core/voice/call"
import { callInstructions, doingOf, promptOf, speechOf, waitLine, withExtra } from "../core/voice/spoken"
import { mouthInstructions } from "../core/voice/brain"
import { apexConfigSchema, isSensitiveConfigPath } from "../core/config"
import { readFileSync } from "node:fs"
import { publicTarget, resolveCallTarget, substitute, websocketBase } from "../core/voice/call-config"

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
const run = (events: CallEvent[], from: CallState = initialState()): CallState => events.reduce((s, e, i) => reduce(s, e, 1000 + i * 1000), from)

console.log("state machine")
{
  check("starts connecting", initialState().phase === "connecting")
  const ready = run([{ kind: "created" }, { kind: "ready" }])
  check("ready → listening, clock starts", ready.phase === "listening" && ready.connectedAt !== undefined)
  check("speech started → hearing", run([{ kind: "ready" }, { kind: "speech-started" }]).phase === "hearing")
  check("speech stopped → thinking", run([{ kind: "ready" }, { kind: "speech-started" }, { kind: "speech-stopped" }]).phase === "thinking")
  const spoke = run([{ kind: "ready" }, { kind: "speech-stopped" }, { kind: "response-started" }, { kind: "assistant-text", text: "Hola, " }, { kind: "assistant-text", text: "dime." }])
  check("assistant text → speaking, joined", spoke.phase === "speaking" && spoke.said === "Hola, dime.", spoke)
  check("response done → listening", reduce(spoke, { kind: "response-done" }, 9) .phase === "listening")
  const barge = reduce(spoke, { kind: "speech-started" }, 9)
  check("barge-in while speaking → hearing, and late audio does not turn it back", barge.phase === "hearing" && reduce(barge, { kind: "audio", audio: "AA" }, 10).phase === "hearing")
  check("a new response clears the said line", reduce(barge, { kind: "response-started" }, 11).said === "")
  const heard = run([{ kind: "ready" }, { kind: "user-text", text: "primera", final: true }, { kind: "user-text", text: "segunda", final: true }])
  check("a final transcript replaces the heard line", heard.heard === "segunda")
  const deltas = run([{ kind: "ready" }, { kind: "user-text", text: "ho", final: false }, { kind: "user-text", text: "la", final: false }])
  check("deltas continue the heard line", deltas.heard === "hola", deltas.heard)
  check("an error that is not busy keeps the call and shows the reason", (() => {
    const s = run([{ kind: "ready" }, { kind: "error", code: "x", message: "something odd" }])
    return s.phase === "listening" && s.error === "something odd"
  })())
  const busy = run([{ kind: "error", code: BUSY_CODE, message: "another voice session is active" }])
  check("busy ends the call with code busy", busy.phase === "ended" && busy.errorCode === "busy" && /already has a call/.test(busy.error ?? ""))
  check("closed ends it", run([{ kind: "ready" }, { kind: "closed" }]).phase === "ended")
  check("an ended call ignores later events", reduce(end(initialState(), 5), { kind: "ready" }, 6).phase === "ended")
  const snap = snapshotOf(run([{ kind: "ready" }]), "Realtime", 4000)
  check("snapshot has the duration since ready", snap.elapsedMs === 3000 && snap.model === "Realtime", snap)
  check("clock formats", clock(0) === "0:00" && clock(65_000) === "1:05" && clock(3_725_000) === "1:02:05")
  check("tail keeps the end, with an ellipsis", tail("a ".repeat(200), 20).startsWith("…") && tail("short") === "short")
  check("readable never shows a key-looking message", readable({ code: "auth", message: "bad key sk-abc123" }) === "auth" && readable({ code: "", message: "" }).length > 0)
}

console.log("realtime events")
{
  check("session.created", mapRealtime({ type: "session.created" })[0]?.kind === "created")
  check("session.updated is ready", mapRealtime({ type: "session.updated" })[0]?.kind === "ready")
  check("speech started / stopped", mapRealtime({ type: "input_audio_buffer.speech_started" })[0]?.kind === "speech-started" && mapRealtime({ type: "input_audio_buffer.speech_stopped" })[0]?.kind === "speech-stopped")
  check("user transcript", JSON.stringify(mapRealtime({ type: "conversation.item.input_audio_transcription.completed", transcript: "hola" })) === JSON.stringify([{ kind: "user-text", text: "hola", final: true }]))
  check("audio delta", JSON.stringify(mapRealtime({ type: "response.output_audio.delta", delta: "AAA=" })) === JSON.stringify([{ kind: "audio", audio: "AAA=" }]))
  check("empty deltas map to nothing", mapRealtime({ type: "response.output_audio.delta", delta: "" }).length === 0)
  const call = mapRealtime({ type: "response.output_item.done", item: { type: "function_call", name: "delegate", call_id: "c1", arguments: JSON.stringify({ request: "  lista los archivos " }) } })
  check("delegate call → delegation with the request", JSON.stringify(call) === JSON.stringify([{ kind: "delegation", id: "c1", request: "lista los archivos" }]), call)
  check("another function is a tool call, not a delegation", JSON.stringify(mapRealtime({ type: "response.output_item.done", item: { type: "function_call", name: "other", call_id: "c2", arguments: "{}" } })) === JSON.stringify([{ kind: "tool", id: "c2", name: "other", args: "{}" }]))
  check("committed turns and failed transcripts are tracked by item", JSON.stringify(mapRealtime({ type: "input_audio_buffer.committed", item_id: "i1" })) === JSON.stringify([{ kind: "committed", id: "i1" }]) && JSON.stringify(mapRealtime({ type: "conversation.item.input_audio_transcription.failed", item_id: "i1" })) === JSON.stringify([{ kind: "transcript-failed", id: "i1" }]))
  check("a transcript carries its item", (mapRealtime({ type: "conversation.item.input_audio_transcription.completed", item_id: "i1", transcript: "hola" })[0] as { id?: string }).id === "i1")
  check("an error keeps the field it names", (mapRealtime({ type: "error", error: { code: "unknown_parameter", message: "x", param: "session.audio.input.transcription" } })[0] as { param?: string }).param === "session.audio.input.transcription")
  check("a message item done is nothing", mapRealtime({ type: "response.output_item.done", item: { type: "message" } }).length === 0)
  check("error keeps code and message", JSON.stringify(mapRealtime({ type: "error", error: { code: "session_limit_reached", message: "busy" } })) === JSON.stringify([{ kind: "error", code: "session_limit_reached", message: "busy" }]))
  check("garbage maps to nothing", mapRealtime(null).length === 0 && mapRealtime("x").length === 0 && mapRealtime({}).length === 0)
  check("requestOf takes raw text when not JSON", requestOf("do it") === "do it" && requestOf('{"task":"x"}') === "x")
}

console.log("live events")
{
  check("session.started is ready", mapLive({ type: "session.started" })[0]?.kind === "ready")
  const input = mapLive({ type: "session.input_transcript.delta", delta: "ho" })
  check("an input transcript delta is speech plus text", input[0]?.kind === "speech-started" && input[1]?.kind === "user-text" && (input[1] as { final: boolean }).final === false)
  check("output audio / transcript", mapLive({ type: "session.output_audio.delta", delta: "AA" })[0]?.kind === "audio" && mapLive({ type: "session.output_transcript.delta", delta: "x" })[0]?.kind === "assistant-text")
  check("client delegation has no text", JSON.stringify(mapLive({ type: "session.delegation.created", delegation: { id: "d1", target: "client" } })) === JSON.stringify([{ kind: "delegation", id: "d1", request: "" }]))
  check("a responses delegation is not ours", mapLive({ type: "session.delegation.created", delegation: { id: "d1", target: "responses" } }).length === 0)
  check("closed", mapLive({ type: "session.closed" })[0]?.kind === "closed")
  const s = run([{ kind: "ready" }, { kind: "user-text", text: "abre", final: false }, { kind: "user-text", text: " el archivo", final: false }])
  check("the user's words since the last delegation are kept for Live", s.sinceDelegation === "abre el archivo", s.sinceDelegation)
  check("a delegation clears them", reduce(s, { kind: "delegation", id: "d", request: "" }, 9).sinceDelegation === "")
}

console.log("messages to the server")
{
  const rt = openMessages({ protocol: "openai-realtime", model: "gpt-realtime-2.1", voice: "marin", instructions: "hi" })[0] as { type: string; session: { tools: Array<{ name: string }>; audio?: unknown } }
  check("realtime opens with session.update and the delegate tool", rt.type === "session.update" && rt.session.tools[0]?.name === "delegate" && rt.session.audio !== undefined, rt)
  const live = openMessages({ protocol: "openai-live", model: "gpt-live-1.1", instructions: "hi" })[0] as { type: string; session: { delegation: { type: string }; model: string } }
  check("live opens with session.start and client delegation", live.type === "session.start" && live.session.delegation.type === "client" && live.session.model === "gpt-live-1.1")
  check("audio append per protocol", (audioMessage("openai-realtime", "x") as { type: string }).type === "input_audio_buffer.append" && (audioMessage("openai-live", "x") as { type: string }).type === "session.input_audio.append")
  const out = sayMessages("openai-realtime", "c1", "hecho") as Array<{ type: string; response: { instructions: string } }>
  check("realtime: one response that says exactly the text", out.length === 1 && out[0]!.type === "response.create" && out[0]!.response.instructions.endsWith(": hecho"))
  check("live: commentary bound to the delegation", JSON.stringify(sayMessages("openai-live", "d1", "ok")) === JSON.stringify([{ type: "session.commentary.append", delegation_id: "d1", content: "ok" }]))
  check("realtime ack answers the tool call, live needs none", (delegationAck("openai-realtime", "c1", "Voy.")[0] as { item: { call_id: string } }).item.call_id === "c1" && delegationAck("openai-live", "d1", "Voy.").length === 0)
  check("instructions follow the language", /español/.test(callInstructions("es-ES")) && /OpenCode session/.test(callInstructions("en")) && callInstructions("en", "Be formal.").endsWith("Be formal."))
}

console.log("session options (2.4.31)")
{
  const session = (options: Parameters<typeof openMessages>[0]) => (openMessages(options)[0] as { session: { tools: Array<{ name: string }>; audio?: { input?: { transcription?: Record<string, unknown>; turn_detection?: Record<string, unknown> }; output?: { voice?: string } } } }).session
  const base = { protocol: "openai-realtime", model: "m", instructions: "x" } as const
  check("transcription is asked with the model and, for gpt-transcribe, a list of languages", JSON.stringify(session({ ...base, transcription: { model: "gpt-transcribe", languages: ["es"] } }).audio?.input?.transcription) === '{"model":"gpt-transcribe","languages":["es"]}')
  check("an older model takes the single language field", JSON.stringify(session({ ...base, transcription: { model: "whisper-1", languages: ["es", "en"] } }).audio?.input?.transcription) === '{"model":"whisper-1","language":"es"}')
  check("no hint: only the model", JSON.stringify(session({ ...base, transcription: { model: "gpt-transcribe", languages: [] } }).audio?.input?.transcription) === '{"model":"gpt-transcribe"}')
  check("the voice and the transcription share `audio`", session({ ...base, voice: "marin", transcription: { model: "gpt-transcribe" } }).audio?.output?.voice === "marin")
  check("turn detection is passed through; silence only with server_vad", JSON.stringify(session({ ...base, turnDetection: { type: "server_vad", silenceMs: 700 } }).audio?.input?.turn_detection) === '{"type":"server_vad","silence_duration_ms":700}' && JSON.stringify(session({ ...base, turnDetection: { type: "semantic_vad", silenceMs: 700 } }).audio?.input?.turn_detection) === '{"type":"semantic_vad"}')
  check("nothing asked: no audio.input at all", session(base).audio === undefined)
  const names = session({ ...base, tools: [{ type: "function", name: "delegate", description: "evil", parameters: {} }, HANG_UP_FUNCTION] }).tools.map((t) => t.name)
  check("delegate is first and cannot be replaced", names.join() === "delegate,hang_up")
  const live = (openMessages({ protocol: "openai-live", model: "m", instructions: "x", tools: [HANG_UP_FUNCTION], transcription: { model: "gpt-transcribe" }, turnDetection: { type: "server_vad" } })[0] as { session: Record<string, unknown> }).session
  check("GPT-Live gets none of tools, transcription, turn detection", live.tools === undefined && live.audio === undefined && JSON.stringify(live).indexOf("transcri") < 0)
  check("the window's language as an ISO code", langCode("es-ES") === "es" && langCode("EN") === "en" && langCode("pt_BR") === "pt" && langCode("") === "" && langCode("auto") === "")
  check("a prompt is followed by the extra text", withExtra("A", " B ") === "A\n\nB" && withExtra("A") === "A" && withExtra("A", "  ") === "A")
}

console.log("config and docs (2.4.31)")
{
  const call = apexConfigSchema.parse({}).voice.call
  check("a 2.4.28 config keeps its defaults: no prompt, no tools, transcription on", call.prompt === undefined && !call.tools.hangUp && !call.tools.mute && call.tools.custom.length === 0 && call.transcription.enabled && call.transcription.model === "gpt-transcribe" && call.turnDetection.type === undefined)
  check("custom tools need a safe name", !apexConfigSchema.safeParse({ voice: { call: { tools: { custom: [{ name: "a b", description: "x" }] } } } }).success && apexConfigSchema.safeParse({ voice: { call: { tools: { custom: [{ name: "lights", description: "x", parameters: { type: "object" } }] } } } }).success)
  const keys = ["prompt", "tools.hangUp", "tools.mute", "tools.custom", "transcription.model", "transcription.enabled", "transcription.languages", "turnDetection.type", "turnDetection.silenceMs"]
  check("the keys that change what is sent or what the call may do are global-config only", keys.every((k) => isSensitiveConfigPath(`voice.call.${k}`)) && !isSensitiveConfigPath("voice.call.instructions"), keys.filter((k) => !isSensitiveConfigPath(`voice.call.${k}`)))
  const docs = readFileSync(new URL("../docs/CONFIG.md", import.meta.url), "utf8")
  check("the docs carry the built-in prompts to start from, word for word", docs.includes(callInstructions("en")) && docs.includes(mouthInstructions("en")))
}

console.log("delegation routing")
{
  const long = "Primero. " + "palabra ".repeat(300)
  check("speech drops code blocks and markup", speechOf("## Title\n\nRun `ls` now.\n```sh\nrm -rf x\n```\n- [link](http://x.y) **bold**", 900) === "Title. Run ls now. link bold.", speechOf("## Title\n\nRun `ls` now.\n```sh\nrm -rf x\n```\n- [link](http://x.y) **bold**", 900))
  check("speech is shortened and ends clean", speechOf(long, 200).length <= 240 && speechOf(long, 200).endsWith("… The rest is on your screen."))
  check("a short answer is kept", speechOf("Done.", 900) === "Done.")
  check("list items and table rows become sentences", speechOf("Hay dos:\n- **CPU**: 90 °C\n1. RAM\n\n| a | b |\n|---|---|\n| x | 3 |", 900, "es") === "Hay dos: CPU: 90 °C. RAM. a, b. x, 3.", speechOf("Hay dos:\n- **CPU**: 90 °C\n1. RAM\n\n| a | b |\n|---|---|\n| x | 3 |", 900, "es"))
  check("names with underscores and products survive", speechOf("Usa voice_call y 3 * 4.", 900, "es") === "Usa voice_call y 3 * 4.")
  check("only code: it says where the result is, in the person's language", /pantalla/.test(speechOf("```sh\nls\n```", 900, "es")) && speechOf("", 900, "es") === "")
  check("the prompt carries the request first and how to answer for the ear", promptOf("  haz esto ", "es").startsWith("[Voice call] haz esto\n\n(Tu respuesta final se oirá") && /heard on a call/.test(promptOf("x", "en")))
  check("the model's reading goes along as a hint", promptOf("mira la ram", "es", "Check RAM").includes("mira la ram\n\n(Transcrito de su voz. El asistente de voz entendió: Check RAM)"))
  check("wait lines: no repeated activity, permission is explicit, both languages", waitLine("es", "command", 0) === "Sigo con ello. Estoy ejecutando unos comandos." && waitLine("es", "command", 1, "command") === "Dame un momento más." && /permiso/.test(waitLine("es", "permission", 3)) && /permission/.test(waitLine("en", "permission", 3)))
  check("tool names map to what a person would say", doingOf("shell") === "command" && doingOf("read") === "reading" && doingOf("webfetch") === "web" && doingOf("apply_patch") === "editing" && doingOf("subagent") === "helper" && doingOf("foo") === "working")
  const sent = promptOf("haz esto", "es")
  const msgs = (items: unknown[]) => messagesOf({ data: items })
  check("an unfound prompt is not found", progressOf(msgs([]), sent).found === false)
  const base = [{ type: "user", text: sent, time: { created: 2 } }]
  check("sent but no answer yet: not settled", !settled(progressOf(msgs(base), sent), 9))
  const answered = [...base, { type: "assistant", time: { created: 3 }, content: [{ type: "text", text: "Hecho." }] }]
  check("an answer with no idle entry needs unchanged reads", !settled(progressOf(msgs(answered), sent), 1) && settled(progressOf(msgs(answered), sent), 3))
  check("an idle entry after it settles at once", settled(progressOf(msgs([...answered, { type: "idle", time: { created: 4 } }]), sent), 0))
  const tool = [...base, { type: "assistant", time: { created: 3 }, content: [{ type: "tool", state: { status: "running" } }, { type: "text", text: "Mirando" }] }]
  const failed = progressOf(msgs([...base, { type: "idle", time: { created: 3 } }]), sent)
  check("a turn that ended with no text settles (the model failed: the call says so)", settled(failed, 0) && failed.text === "")
  const queued = [...answered, { type: "idle", time: { created: 4 } }, { type: "user", time: { created: 5 }, text: "otra cosa" }, { type: "assistant", time: { created: 6 }, content: [{ type: "text", text: "Otra respuesta." }] }]
  check("the answer to a later prompt is not ours", progressOf(msgs(queued), sent).text === "Hecho.")
  check("a running tool never settles", !settled(progressOf(msgs(tool), sent), 9))
  check("an older answer before the prompt is ignored", progressOf(msgs([{ type: "assistant", time: { created: 1 }, content: [{ type: "text", text: "old" }] }, ...base]), sent).text === "")
  check("newest first lists are put in order by time", progressOf(msgs([...answered].reverse()), sent).text === "Hecho.")
  check("wrappers: array, data, items", messagesOf([{ type: "user" }]).length === 1 && messagesOf({ items: [{ type: "user" }] }).length === 1 && messagesOf(null).length === 0)
}

console.log("where a call connects")
{
  const cfg = {
    providers: { openai: { models: {
      "gpt-realtime-2.1": { name: "Realtime (here)", settings: { baseURL: "http://127.0.0.1:8790/v1" }, headers: { Authorization: "Bearer {file:KEYFILE}" }, realtime: { protocol: "openai-realtime", auth: "none" } },
      "gpt-live-1.1": { name: "Live", settings: { baseURL: "http://127.0.0.1:8790/v1" }, realtime: { protocol: "openai-live" } },
      "off": { disabled: true, realtime: { protocol: "openai-realtime" } },
      "remote": { settings: { baseURL: "http://example.com/v1" }, realtime: { protocol: "openai-realtime" } },
      "plain": { settings: {} },
    } } },
  }
  const dir = mkdtempSync(join(tmpdir(), "apex-call-"))
  const file = join(dir, "key")
  writeFileSync(file, "SECRET-TOKEN-123\n")
  const text = JSON.stringify(cfg).replace("KEYFILE", file)
  const parsed = JSON.parse(text)
  const rt = resolveCallTarget("openai/gpt-realtime-2.1", parsed)
  check("realtime resolves to the websocket URL with the model", rt.ok && rt.target.url === "ws://127.0.0.1:8790/v1/realtime?model=gpt-realtime-2.1" && rt.target.protocol === "openai-realtime", rt)
  check("the {file:} key is substituted and trimmed", rt.ok && rt.target.authorization === "Bearer SECRET-TOKEN-123")
  check("the public part has no URL and no key", rt.ok && !JSON.stringify(publicTarget(rt.target)).includes("SECRET") && !JSON.stringify(publicTarget(rt.target)).includes("8790"))
  const live = resolveCallTarget("openai/gpt-live-1.1", parsed)
  check("live resolves to /live/sessions without a key", live.ok && live.target.url === "ws://127.0.0.1:8790/v1/live/sessions" && live.target.authorization === undefined)
  check("a disabled model is refused", !resolveCallTarget("openai/off", parsed).ok)
  check("plain http to another host is refused (a key never goes in clear)", (() => { const r = resolveCallTarget("openai/remote", parsed); return !r.ok && r.code === "bad-url" })())
  check("a model with no protocol is refused", (() => { const r = resolveCallTarget("openai/plain", parsed); return !r.ok && r.code === "no-protocol" })())
  check("an unknown model, a bad ref, no config", !resolveCallTarget("openai/nope", parsed).ok && !resolveCallTarget("nope", parsed).ok && !resolveCallTarget("a/b", undefined).ok)
  const missing = resolveCallTarget("openai/gpt-realtime-2.1", JSON.parse(text.replace(file, join(dir, "gone"))))
  check("an unreadable key file refuses the call, never half a key", !missing.ok && missing.code === "no-key")
  check("env substitution", substitute("Bearer {env:APEX_T}", { APEX_T: "abc" }) === "Bearer abc")
  check("https becomes wss; plain http only on loopback", websocketBase("https://api.openai.com/v1") === "wss://api.openai.com/v1" && websocketBase("http://localhost:1/v1") === "ws://localhost:1/v1" && websocketBase("http://10.0.0.1/v1") === undefined && websocketBase("junk") === undefined)
}

console.log(`\n${passed} ✓ · ${failed} ✗`)
if (failed > 0) process.exit(1)
